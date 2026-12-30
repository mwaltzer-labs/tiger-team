"""Gate for the `check` job: every job must end the way its scope switch says.

Reads the `needs` context as JSON from the NEEDS variable. A job must succeed,
unless its switch is "false": then it must be skipped. Each switch comes from
the `design` job. A job whose result is missing, empty, failed or cancelled
fails the check, and so does a skip that the scope did not ask for.

Also validates the E2E shard selection contract (`e2e_shards` and per-shard
`e2e_<shard>` outputs) and, when BASE_SHA is provided on a pull request,
evaluates the protected check-path policy from the trusted sibling module
`ci_protected_paths.py`.
"""

import importlib.util
import json
import os
from pathlib import Path
import sys

E2E_SHARDS = ("mentions", "guild", "apply", "adoption")

JOBS = {
    "design": None,
    "docs": None,
    "lint": "check",
    "typecheck": "check",
    "test": "check",
    "models": "models",
    "build": "check",
    "build-uploader": "uploader_build",
    "verify": "verify",
    "addon": "addon",
    "uploader-macos": "uploader_macos",
    "nix": "nix",
    "e2e": "e2e",
}


def _load_policy_module():
    path = Path(__file__).resolve().with_name("ci_protected_paths.py")
    spec = importlib.util.spec_from_file_location("ci_protected_paths", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def _switch_value(scope, switch):
    if switch == "verify" and "verify" not in scope:
        return scope.get("check")
    return scope.get(switch)


def table(needs):
    scope = needs.get("design", {}).get("outputs", {})
    for job, switch in JOBS.items():
        want = "skipped" if switch and _switch_value(scope, switch) == "false" else "success"
        yield job, needs.get(job, {}).get("result", "") or "missing", want


def problems(needs):
    return [job for job, got, want in table(needs) if got != want]


def scope_contract_errors(needs, event_name="pull_request"):
    design = needs.get("design", {})
    if design.get("result") != "success":
        return []
    scope = design.get("outputs", {})
    if not isinstance(scope, dict):
        return ["design outputs must be a JSON object"]

    errors = []
    if event_name != "push" and scope.get("check") == "true" and scope.get("verify") == "false":
        errors.append("verify cannot be skipped when check is enabled on pull_request")

    e2e_flag = scope.get("e2e")
    if e2e_flag not in ("true", "false"):
        errors.append(f"e2e must be 'true' or 'false' (got {e2e_flag!r})")

    raw_shards = scope.get("e2e_shards")
    parsed_shards = None
    if not isinstance(raw_shards, str) or not raw_shards.strip():
        errors.append("e2e_shards must be a JSON array of shard names")
    else:
        try:
            decoded = json.loads(raw_shards)
        except json.JSONDecodeError:
            errors.append(f"invalid e2e_shards JSON: {raw_shards!r}")
        else:
            if not isinstance(decoded, list) or not all(isinstance(item, str) for item in decoded):
                errors.append("e2e_shards must be a JSON array of shard names")
            else:
                unknown = sorted(set(decoded) - set(E2E_SHARDS))
                if unknown:
                    errors.append(f"unknown e2e_shards entries: {', '.join(unknown)}")
                if len(set(decoded)) != len(decoded):
                    errors.append("e2e_shards contains duplicate entries")
                parsed_shards = decoded

    per_shard = {}
    for shard in E2E_SHARDS:
        key = f"e2e_{shard}"
        value = scope.get(key)
        if value not in ("true", "false"):
            errors.append(f"{key} must be 'true' or 'false' (got {value!r})")
        else:
            per_shard[shard] = value

    if parsed_shards is not None:
        if e2e_flag == "false" and parsed_shards:
            errors.append(f"e2e is false but e2e_shards is non-empty: {', '.join(parsed_shards)}")
        elif e2e_flag == "true" and not parsed_shards:
            errors.append("e2e is enabled but e2e_shards is empty")
        selected = set(parsed_shards)
        for shard, value in per_shard.items():
            expected = "true" if shard in selected else "false"
            if value != expected:
                errors.append(f"e2e_{shard}={value} disagrees with e2e_shards (expected {expected})")
    elif len(per_shard) == len(E2E_SHARDS):
        if e2e_flag == "false" and any(value == "true" for value in per_shard.values()):
            errors.append("e2e is false but a per-shard e2e switch is true")
        elif e2e_flag == "true" and not any(value == "true" for value in per_shard.values()):
            errors.append("e2e is true but all per-shard e2e switches are false")

    return errors


def parse_labels(raw):
    if not raw:
        return ()
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return ()
    if isinstance(parsed, list):
        return tuple(item for item in parsed if isinstance(item, str))
    return ()


def evaluate_judge(
    needs,
    base_sha="",
    head_sha="",
    labels=(),
    approval_sha="",
    require_approval=False,
    event_name="pull_request",
    cwd=None,
):
    failed_jobs = problems(needs)
    violations = scope_contract_errors(needs, event_name=event_name)
    if not base_sha:
        return failed_jobs, None, violations
    policy = _load_policy_module()
    entries = policy.diff_entries(base_sha, "HEAD", cwd=cwd)
    if entries is None:
        return failed_jobs, None, [*violations, f"could not read git diff against base commit {base_sha}"]
    report = policy.evaluate(entries, head_sha=head_sha, labels=labels, approval_sha=approval_sha)
    if event_name == "push":
        return failed_jobs, report, violations
    scope = needs.get("design", {}).get("outputs", {})
    violations.extend(policy.policy_violations(report, scope, require_approval=require_approval))
    return failed_jobs, report, violations


if __name__ == "__main__":
    needs = json.loads(os.environ["NEEDS"])
    for job, got, want in table(needs):
        print(f"{job}={got} (expected {want})")
    failed, report, violations = evaluate_judge(
        needs,
        base_sha=os.environ.get("BASE_SHA", "").strip(),
        head_sha=os.environ.get("HEAD_SHA", "").strip(),
        labels=parse_labels(os.environ.get("PR_LABELS", "")),
        approval_sha=os.environ.get("PROTECTED_APPROVAL_SHA", "").strip(),
        require_approval=os.environ.get("REQUIRE_PROTECTED_APPROVAL", "").strip().lower() == "true",
        event_name=os.environ.get("GITHUB_EVENT_NAME", "pull_request").strip() or "pull_request",
    )
    if report is not None and report.flagged:
        policy = _load_policy_module()
        summary = policy.format_summary(report)
        print(summary)
        summary_path = os.environ.get("GITHUB_STEP_SUMMARY", "").strip()
        if summary_path:
            with open(summary_path, "a", encoding="utf-8") as handle:
                handle.write(summary + "\n")
        if not report.approved:
            print(
                "::warning::Protected check paths or deleted tests detected; "
                "requires cross-family verification or SHA-bound approval."
            )
    errors = []
    if failed:
        errors.append(f"Not as expected: {', '.join(failed)}")
    errors.extend(violations)
    if errors:
        sys.exit(f"::error::{'; '.join(errors)}")
