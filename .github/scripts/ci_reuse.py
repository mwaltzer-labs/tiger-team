"""Turn off the switches of a push to main that a green pull request run already proved.

Prints "<switch>=false" for each proved switch and nothing for the rest, so a
lookup that fails or finds no proof leaves the full run in place.

A pull request run proves a switch when all of these are true:

  - it is a successful ci.yml run of the last seven days;
  - it checked out the same file tree as HEAD. That is the tree of the merge
    that it tested, not of the pull request head;
  - only documentation differs between its base and the deployed commit. The
    lint ratchet and the choice of jobs compare with the base, and a full run
    here compares with the deployed commit;
  - every exact required job and matrix shard of the switch ended with success.
    A partial matrix (for example, `e2e (apply)` alone) proves only its own
    per-shard switch (`e2e_apply`) and never proves the full `e2e` matrix. A
    scoped `verify` run (where addon or uploader checks were excluded) never
    proves full `verify` on main.

The `check` job of each run records the tree, the base, and the verify mode in
the name of a step.

GitHub's own run records are the only source; no job can upload a proof.
Needs GH_TOKEN and GITHUB_REPOSITORY.
"""

import datetime
import os
import re
import subprocess
import sys

from ci_scope import E2E_SHARDS, changed_paths, classify, option
from last_deployed import api

DAYS = 7
PROOF = re.compile(r"Proof: tree ([0-9a-f]+), base ([0-9a-f]+)(?:, verify (full|scoped))?")

TEST_MATRIX_JOBS = tuple(f"test ({part})" for part in ("1/3", "2/3", "3/3", "rest"))
VERIFY_MATRIX_JOBS = tuple(f"verify ({shard})" for shard in ("0", "1", "2"))


def git(*args):
    return subprocess.run(["git", *args], stdout=subprocess.PIPE, text=True, check=True).stdout.strip()


def only_docs_differ(deployed, base):
    # classify() turns every switch on for an empty list, so an unreadable diff is not a proof.
    return deployed == base or not any(classify(changed_paths(deployed, base)).values())


def exact_job_passed(jobs, name):
    results = [job["conclusion"] for job in jobs if job["name"] == name]
    return bool(results) and set(results) == {"success"}


def proved_switches(jobs, tree, deployed):
    steps = [step["name"] for job in jobs if job["name"] == "check" for step in job["steps"]]
    proof = next(filter(None, map(PROOF.fullmatch, steps)), None)
    if not proof or proof.group(1) != tree or not only_docs_differ(deployed, proof.group(2)):
        return []
    verify_mode = proof.group(3) or "full"

    proved = []
    build_contracts_ok = exact_job_passed(jobs, "build") or exact_job_passed(jobs, "build (contracts)")
    check_ok = (
        exact_job_passed(jobs, "lint")
        and exact_job_passed(jobs, "typecheck")
        and all(exact_job_passed(jobs, name) for name in TEST_MATRIX_JOBS)
        and build_contracts_ok
    )
    if check_ok:
        proved.append("check")

    addon_ok = exact_job_passed(jobs, "addon")
    if addon_ok:
        proved.append("addon")

    uploader_build_ok = exact_job_passed(jobs, "build-uploader") or exact_job_passed(jobs, "build (uploader)")
    if uploader_build_ok:
        proved.append("uploader_build")

    verify_ok = (
        verify_mode == "full"
        and addon_ok
        and uploader_build_ok
        and all(exact_job_passed(jobs, name) for name in VERIFY_MATRIX_JOBS)
    )
    if verify_ok:
        proved.append("verify")

    if exact_job_passed(jobs, "models"):
        proved.append("models")

    if exact_job_passed(jobs, "uploader-macos"):
        proved.append("uploader_macos")

    if exact_job_passed(jobs, "nix"):
        proved.append("nix")

    proved_shards = []
    for shard in E2E_SHARDS:
        if exact_job_passed(jobs, f"e2e ({shard})"):
            proved_shards.append(shard)
            proved.append(f"e2e_{shard}")
    if len(proved_shards) == len(E2E_SHARDS):
        proved.append("e2e")

    return proved


def find(repo, deployed):
    if not deployed:
        return None, []
    tree = git("rev-parse", "HEAD^{tree}")
    since = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=DAYS)).strftime("%Y-%m-%d")
    query = f"event=pull_request&status=success&created=%3E%3D{since}&per_page=100"
    for run in api(f"repos/{repo}/actions/workflows/ci.yml/runs?{query}")["workflow_runs"]:
        # An up-to-date head has the tree of its merge. This only saves lookups; the step name is the proof.
        if not run["head_commit"] or run["head_commit"]["tree_id"] != tree:
            continue
        page = api(f"repos/{repo}/actions/runs/{run['id']}/jobs?per_page=100")
        if page["total_count"] > len(page["jobs"]):
            continue
        proved = proved_switches(page["jobs"], tree, deployed)
        if proved:
            return run["id"], proved
    return None, []


if __name__ == "__main__":
    try:
        run, proved = find(os.environ["GITHUB_REPOSITORY"], option("--deployed"))
    except Exception as error:  # Any fault here must mean the full run, not a failed design job.
        print(f"::warning::The search for a green pull request run failed: {error}", file=sys.stderr)
        run, proved = None, []
    if run is None:
        print("No green pull request run of these files; every job runs.", file=sys.stderr)
    else:
        print(f"Run {run} already passed these files: {', '.join(proved)}", file=sys.stderr)
    for switch in proved:
        print(f"{switch}=false")
