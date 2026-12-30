"""Deterministic LPT shard allocation and commit-SHA-bound report grading.

Pure Python 3 standard library module, runnable under `python3 -I`.
"""

import argparse
from dataclasses import dataclass
from fractions import Fraction
import json
import math
from pathlib import Path
import re
import sys

REQUIRED_REPORT_KEYS = (
    "commit_sha",
    "shard",
    "expected_families",
    "completed_families",
    "failed_families",
    "duration_ms",
    "status",
)
SHARD_LABEL_RE = re.compile(r"^([1-9][0-9]*)/([1-9][0-9]*)$")

# Verify families whose checks are exclusively addon/Lua/Go-uploader checks or
# TypeScript/Python checks already covered by the `lint` and `test` CI jobs.
# Never include bot-only families such as `addon-report` here.
ADDON_ONLY_VERIFY_FAMILIES = frozenset({
    "addon-whats-new",
    "quartermaster-interface",
    "quartermaster-performance",
    "quartermaster-qa",
    "shaman-totems",
})


def select_verify_families(all_families, *, include_addon_only=True):
    """Return the ordered expected verify families for the active CI scope.

    Excludes only the audited `ADDON_ONLY_VERIFY_FAMILIES` set when
    `include_addon_only` is False, and fails closed on empty or duplicate input.
    """
    items = list(all_families)
    if not items or not all(isinstance(item, str) and item for item in items):
        raise ValueError("all_families must be a non-empty collection of non-empty strings")
    if len(set(items)) != len(items):
        raise ValueError("all_families contains duplicate entries")
    if include_addon_only:
        return items
    selected = [item for item in items if item not in ADDON_ONLY_VERIFY_FAMILIES]
    if not selected:
        raise ValueError("excluding addon-only families left zero verify families")
    return selected


@dataclass(frozen=True)
class GradeResult:
    ok: bool
    errors: tuple[str, ...]


def _is_valid_number(value):
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return True
    if isinstance(value, float):
        return math.isfinite(value)
    return False


def _reject_duplicate_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key {key!r}")
        result[key] = value
    return result


def _reject_json_constant(token):
    raise ValueError(f"invalid JSON constant {token!r}")


def allocate_shards(items, num_shards, weights=None, default_weight=1):
    """Assign items across `num_shards` using deterministic LPT scheduling.

    Heavier items are placed first; equal weights tie-break by item name.
    Each item is assigned to the shard with the smallest current load,
    breaking ties by item count and then shard index.
    """
    if isinstance(num_shards, bool) or not isinstance(num_shards, int) or num_shards < 1:
        raise ValueError("num_shards must be an integer >= 1")
    if not _is_valid_number(default_weight) or default_weight <= 0:
        raise ValueError("default_weight must be a finite number > 0")

    item_list = list(items)
    seen = set()
    for item in item_list:
        if not isinstance(item, str) or not item:
            raise ValueError("every item must be a non-empty string")
        if item in seen:
            raise ValueError(f"duplicate item {item!r}")
        seen.add(item)

    weight_map = {} if weights is None else dict(weights)
    default_exact = Fraction(default_weight)
    resolved = []
    for item in item_list:
        if item in weight_map:
            weight = weight_map[item]
            if not _is_valid_number(weight) or weight < 0:
                raise ValueError(f"invalid weight for {item!r}: {weight!r}")
            resolved.append((Fraction(weight), item))
        else:
            resolved.append((default_exact, item))

    resolved.sort(key=lambda pair: (-pair[0], pair[1]))

    shards = [[] for _ in range(num_shards)]
    loads = [Fraction(0)] * num_shards
    for weight, item in resolved:
        target = min(range(num_shards), key=lambda idx: (loads[idx], len(shards[idx]), idx))
        shards[target].append(item)
        loads[target] += weight

    return shards


def load_report(path):
    """Load a shard JSON report, rejecting duplicate keys, nonstandard constants, or malformed JSON."""
    raw = Path(path).read_text(encoding="utf-8")
    data = json.loads(raw, object_pairs_hook=_reject_duplicate_keys, parse_constant=_reject_json_constant)
    if not isinstance(data, dict):
        raise ValueError(f"report {path} must be a JSON object")
    return data


def _is_str_list(value):
    return isinstance(value, list) and all(isinstance(entry, str) and bool(entry) for entry in value)


def grade_shard_reports(
    reports,
    expected_sha,
    expected_items,
    expected_shards=None,
    allow_covered_skips=False,
    one_to_one=None,
):
    """Validate shard reports against an exact commit SHA and expected item set.

    Refuses missing reports, missing shards, missing or unexpected items,
    wrong commit_sha, duplicate shard or item reports, and failed, timed-out,
    or truncated reports. Skipped families are refused unless allow_covered_skips
    is True, in which case completed_families union skipped_families must form
    an exact disjoint partition of expected_families. When one_to_one is True
    (or when expected_shards equals expected_items and one_to_one is None),
    each report must list [shard] for both expected_families and completed_families.
    """
    errors = []

    if not isinstance(expected_sha, str) or not expected_sha.strip():
        errors.append("expected_sha must be a non-empty string")

    expected_list = list(expected_items)
    if not expected_list or not all(isinstance(item, str) and item for item in expected_list):
        errors.append("expected_items must be a non-empty collection of non-empty strings")
    expected_set = set(expected_list)
    if len(expected_set) != len(expected_list):
        errors.append("expected_items contains duplicate entries")

    expected_shard_set = None
    if expected_shards is not None:
        expected_shard_list = list(expected_shards)
        if not expected_shard_list or not all(isinstance(s, str) and s.strip() for s in expected_shard_list):
            errors.append("expected_shards must be a non-empty collection of non-empty strings")
        elif len(set(expected_shard_list)) != len(expected_shard_list):
            errors.append("expected_shards contains duplicate entries")
        else:
            expected_shard_set = set(expected_shard_list)

    if one_to_one is None:
        enforce_one_to_one = expected_shard_set is not None and expected_shard_set == expected_set
    else:
        enforce_one_to_one = bool(one_to_one)
        if enforce_one_to_one and expected_shard_set is not None and expected_shard_set != expected_set:
            errors.append("one_to_one grading requires expected_shards to match expected_items")

    report_list = list(reports)
    if not report_list:
        errors.append("missing shard reports")
        return GradeResult(ok=False, errors=tuple(errors))

    seen_shards = set()
    seen_items = {}

    for idx, report in enumerate(report_list):
        label = f"report[{idx}]"
        if not isinstance(report, dict):
            errors.append(f"{label}: truncated or invalid report (expected JSON object)")
            continue

        missing_keys = [key for key in REQUIRED_REPORT_KEYS if key not in report]
        if missing_keys:
            errors.append(f"{label}: truncated report missing keys: {', '.join(missing_keys)}")
            continue

        commit_sha = report["commit_sha"]
        shard = report["shard"]
        expected_families = report["expected_families"]
        completed_families = report["completed_families"]
        failed_families = report["failed_families"]
        skipped_families = report.get("skipped_families", [])
        duration_ms = report["duration_ms"]
        status = report["status"]

        if not isinstance(commit_sha, str) or not commit_sha.strip():
            errors.append(f"{label}: invalid commit_sha")
        elif commit_sha != expected_sha:
            errors.append(f"{label}: commit_sha mismatch (got {commit_sha!r}, expected {expected_sha!r})")

        if not isinstance(shard, str) or not shard.strip():
            errors.append(f"{label}: invalid shard identifier")
        else:
            label = f"shard {shard}"
            if shard in seen_shards:
                errors.append(f"{label}: duplicate shard report")
            seen_shards.add(shard)

        if not _is_str_list(expected_families):
            errors.append(f"{label}: invalid expected_families")
            continue
        if not _is_str_list(completed_families):
            errors.append(f"{label}: invalid completed_families")
            continue
        if not _is_str_list(failed_families):
            errors.append(f"{label}: invalid failed_families")
            continue
        if not _is_str_list(skipped_families):
            errors.append(f"{label}: invalid skipped_families")
            continue
        if isinstance(duration_ms, bool) or not isinstance(duration_ms, int) or duration_ms < 0:
            errors.append(f"{label}: invalid duration_ms")
        if not isinstance(status, str) or not status:
            errors.append(f"{label}: invalid status")
        elif allow_covered_skips:
            if completed_families:
                if status != "passed":
                    errors.append(f"{label}: status is {status!r} (expected 'passed')")
            elif skipped_families:
                if status not in ("passed", "skipped"):
                    errors.append(f"{label}: status is {status!r} (expected 'passed' or 'skipped')")
            elif status != "passed":
                errors.append(f"{label}: status is {status!r} (expected 'passed')")
        elif status != "passed":
            errors.append(f"{label}: status is {status!r} (expected 'passed')")

        if failed_families:
            errors.append(f"{label}: failed families present: {', '.join(failed_families)}")
        if not allow_covered_skips and skipped_families:
            errors.append(f"{label}: skipped families present: {', '.join(skipped_families)}")

        if len(set(expected_families)) != len(expected_families):
            errors.append(f"{label}: duplicate entries in expected_families")
        if len(set(completed_families)) != len(completed_families):
            errors.append(f"{label}: duplicate entries in completed_families")
        if allow_covered_skips:
            if len(set(skipped_families)) != len(skipped_families):
                errors.append(f"{label}: duplicate entries in skipped_families")
            overlap = sorted(set(completed_families) & set(skipped_families))
            if overlap:
                errors.append(f"{label}: overlap between completed_families and skipped_families: {', '.join(overlap)}")
            accounted = set(completed_families) | set(skipped_families)
            reported_items = list(dict.fromkeys([*completed_families, *skipped_families]))
        else:
            accounted = set(completed_families)
            reported_items = completed_families

        missing_in_shard = sorted(set(expected_families) - accounted)
        if missing_in_shard:
            errors.append(f"{label}: truncated execution, missing completed families: {', '.join(missing_in_shard)}")
        extra_in_shard = sorted(accounted - set(expected_families))
        if extra_in_shard:
            errors.append(f"{label}: unexpected completed families not in expected_families: {', '.join(extra_in_shard)}")

        if enforce_one_to_one and isinstance(shard, str) and shard.strip():
            if expected_families != [shard]:
                errors.append(f"{label}: expected_families {expected_families!r} must equal {[shard]!r}")
            if completed_families != [shard]:
                errors.append(f"{label}: completed_families {completed_families!r} must equal {[shard]!r}")

        for item in reported_items:
            if item in seen_items:
                errors.append(f"{label}: duplicate item report for {item!r} (already reported by {seen_items[item]})")
            else:
                seen_items[item] = label

    if expected_shard_set is not None:
        missing_shards = sorted(expected_shard_set - seen_shards)
        if missing_shards:
            errors.append(f"missing shard reports: {', '.join(missing_shards)}")
        unexpected_shards = sorted(seen_shards - expected_shard_set)
        if unexpected_shards:
            errors.append(f"unexpected shard reports: {', '.join(unexpected_shards)}")
    else:
        parsed_totals = set()
        for shard in sorted(seen_shards):
            match = SHARD_LABEL_RE.match(shard)
            if match is None:
                continue
            index = int(match.group(1))
            total = int(match.group(2))
            if index > total:
                errors.append(f"shard {shard}: invalid shard index exceeds total {total}")
            else:
                parsed_totals.add(total)
        if len(parsed_totals) > 1:
            errors.append(f"inconsistent shard totals: {', '.join(str(t) for t in sorted(parsed_totals))}")
        elif len(parsed_totals) == 1:
            total = next(iter(parsed_totals))
            inferred_expected = {f"{i}/{total}" for i in range(1, total + 1)}
            missing_shards = sorted(inferred_expected - seen_shards)
            if missing_shards:
                errors.append(f"missing shard reports: {', '.join(missing_shards)}")

    missing_items = sorted(expected_set - set(seen_items))
    if missing_items:
        errors.append(f"missing expected items: {', '.join(missing_items)}")

    unexpected_items = sorted(set(seen_items) - expected_set)
    if unexpected_items:
        errors.append(f"unexpected items reported: {', '.join(unexpected_items)}")

    return GradeResult(ok=not errors, errors=tuple(errors))


def _main(argv):
    parser = argparse.ArgumentParser(description="LPT shard allocator and shard report grader.")
    subparsers = parser.add_subparsers(dest="command", required=True)

    alloc = subparsers.add_parser("allocate", help="Allocate items across N shards using LPT.")
    alloc.add_argument("--shards", type=int, required=True, help="Number of shards (>= 1).")
    alloc.add_argument("--weights", help="Optional JSON file mapping item name to numeric weight.")
    alloc.add_argument("items", nargs="*", help="Items to allocate.")

    select = subparsers.add_parser("select-families", help="Select expected verify families for the active CI scope.")
    select.add_argument(
        "--exclude-addon-only",
        action="store_true",
        help="Exclude audited addon-only verify families when the addon scope switch is false.",
    )
    select.add_argument("items", nargs="+", help="All discovered verify family names.")

    grade = subparsers.add_parser("grade", help="Grade shard JSON reports against commit SHA and items.")
    grade.add_argument("--expected-sha", required=True, help="Expected git commit SHA.")
    grade.add_argument("--expected-items", nargs="+", required=True, help="Expected items across all shards.")
    grade.add_argument("--expected-shards", nargs="+", help="Optional explicit list of expected shard labels.")
    grade.add_argument(
        "--allow-covered-skips",
        action="store_true",
        help="Allow skipped_families when completed_families union skipped_families equals expected_families with zero overlap.",
    )
    grade.add_argument(
        "--one-to-one",
        action="store_true",
        help="Require each shard report's expected_families and completed_families to equal [shard].",
    )
    grade.add_argument("reports", nargs="+", help="Paths to shard report JSON files.")

    parsed = parser.parse_args(argv)
    if parsed.command == "allocate":
        weights = None
        if parsed.weights:
            weights = json.loads(
                Path(parsed.weights).read_text(encoding="utf-8"),
                object_pairs_hook=_reject_duplicate_keys,
                parse_constant=_reject_json_constant,
            )
        shards = allocate_shards(parsed.items, parsed.shards, weights=weights)
        print(json.dumps(shards, indent=2))
        return 0

    if parsed.command == "select-families":
        try:
            selected = select_verify_families(parsed.items, include_addon_only=not parsed.exclude_addon_only)
        except ValueError as error:
            print(f"ci_shards: {error}", file=sys.stderr)
            return 1
        for family in selected:
            print(family)
        return 0

    loaded = []
    load_errors = []
    for report_path in parsed.reports:
        try:
            loaded.append(load_report(report_path))
        except (OSError, ValueError) as error:
            load_errors.append(f"{report_path}: {error}")
    if load_errors:
        for err in load_errors:
            print(f"ci_shards: {err}", file=sys.stderr)
        return 1

    result = grade_shard_reports(
        loaded,
        parsed.expected_sha,
        parsed.expected_items,
        expected_shards=parsed.expected_shards,
        allow_covered_skips=parsed.allow_covered_skips,
        one_to_one=True if parsed.one_to_one else None,
    )
    if not result.ok:
        for err in result.errors:
            print(f"ci_shards: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(_main(sys.argv[1:]))
