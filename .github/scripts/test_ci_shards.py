import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent
ROOT = SCRIPTS.parents[1]
RUNNER = ROOT / "verify" / "run.sh"

if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import ci_shards  # noqa: E402


def make_report(
    *,
    commit_sha="a" * 40,
    shard="1/1",
    expected_families=("alpha",),
    completed_families=("alpha",),
    failed_families=(),
    duration_ms=42,
    status="passed",
):
    return {
        "commit_sha": commit_sha,
        "shard": shard,
        "expected_families": list(expected_families),
        "completed_families": list(completed_families),
        "failed_families": list(failed_families),
        "duration_ms": duration_ms,
        "status": status,
    }


class LptAllocatorTests(unittest.TestCase):
    def test_lpt_balances_skewed_timings_better_than_alphabetical_modulo(self):
        weights = {
            "a_slow": 100.0,
            "b_fast": 1.0,
            "c_slow": 100.0,
            "d_fast": 1.0,
            "e_med": 50.0,
            "f_med": 50.0,
        }
        items = sorted(weights)

        modulo_shards = [items[i::2] for i in range(2)]
        modulo_max = max(sum(weights[item] for item in shard) for shard in modulo_shards)

        lpt_shards = ci_shards.allocate_shards(items, 2, weights=weights)
        lpt_max = max(sum(weights[item] for item in shard) for shard in lpt_shards)

        self.assertEqual(len(lpt_shards), 2)
        self.assertLess(lpt_max, modulo_max)
        self.assertEqual(lpt_max, 151.0)
        self.assertEqual(modulo_max, 250.0)

    def test_every_item_assigned_exactly_once_and_deterministically(self):
        items = ["zeta", "alpha", "mu", "beta", "delta", "gamma", "epsilon"]
        weights = {"zeta": 12.0, "beta": 12.0}

        first = ci_shards.allocate_shards(items, 3, weights=weights)
        second = ci_shards.allocate_shards(list(reversed(items)), 3, weights=weights)

        self.assertEqual(first, second)
        flattened = [item for shard in first for item in shard]
        self.assertEqual(len(flattened), len(items))
        self.assertEqual(set(flattened), set(items))

    def test_unmeasured_items_use_equal_weight_and_name_tie_break(self):
        items = ["d", "b", "a", "c"]
        shards = ci_shards.allocate_shards(items, 2)
        self.assertEqual(shards, [["a", "c"], ["b", "d"]])

    def test_empty_items_returns_empty_shards(self):
        self.assertEqual(ci_shards.allocate_shards([], 3), [[], [], []])

    def test_preserves_exact_precision_for_large_integer_weights(self):
        big = 2**53
        weights = {
            "a_smaller": big,
            "b_larger": big + 1,
            "c_huge": 10**400,
            "d_huge_plus_one": 10**400 + 1,
        }
        shards = ci_shards.allocate_shards(list(weights), 2, weights=weights)
        # LPT must place d_huge_plus_one first, then c_huge, then b_larger on c_huge's shard, then a_smaller on d_huge_plus_one's shard.
        self.assertEqual(shards, [["d_huge_plus_one", "a_smaller"], ["c_huge", "b_larger"]])

    def test_rejects_invalid_inputs(self):
        with self.assertRaises(ValueError):
            ci_shards.allocate_shards(["a"], 0)
        with self.assertRaises(ValueError):
            ci_shards.allocate_shards(["a"], True)
        with self.assertRaises(ValueError):
            ci_shards.allocate_shards(["a", "a"], 2)
        with self.assertRaises(ValueError):
            ci_shards.allocate_shards(["a"], 2, weights={"a": -1.0})
        with self.assertRaises(ValueError):
            ci_shards.allocate_shards(["a"], 2, weights={"a": math.nan})
        with self.assertRaises(ValueError):
            ci_shards.allocate_shards(["a"], 2, weights={"a": math.inf})


class ReportGraderTests(unittest.TestCase):
    def test_complete_matching_reports_pass(self):
        sha = "1" * 40
        reports = [
            make_report(commit_sha=sha, shard="1/2", expected_families=["alpha", "beta"], completed_families=["alpha", "beta"]),
            make_report(commit_sha=sha, shard="2/2", expected_families=["gamma"], completed_families=["gamma"]),
        ]
        result = ci_shards.grade_shard_reports(reports, sha, ["alpha", "beta", "gamma"])
        self.assertTrue(result.ok, result.errors)
        self.assertEqual(result.errors, ())

    def test_rejects_missing_reports_and_missing_items(self):
        sha = "2" * 40
        empty = ci_shards.grade_shard_reports([], sha, ["alpha"])
        self.assertFalse(empty.ok)
        self.assertTrue(any("missing" in err for err in empty.errors))

        partial = ci_shards.grade_shard_reports(
            [make_report(commit_sha=sha, shard="1/2", expected_families=["alpha"], completed_families=["alpha"])],
            sha,
            ["alpha", "beta"],
        )
        self.assertFalse(partial.ok)
        self.assertTrue(any("beta" in err for err in partial.errors))

    def test_rejects_wrong_commit_sha(self):
        reports = [make_report(commit_sha="a" * 40, shard="1/1", expected_families=["alpha"], completed_families=["alpha"])]
        result = ci_shards.grade_shard_reports(reports, "b" * 40, ["alpha"])
        self.assertFalse(result.ok)
        self.assertTrue(any("commit_sha" in err for err in result.errors))

    def test_rejects_duplicate_shard_and_duplicate_item_reports(self):
        sha = "3" * 40
        dup_shard = [
            make_report(commit_sha=sha, shard="1/2", expected_families=["alpha"], completed_families=["alpha"]),
            make_report(commit_sha=sha, shard="1/2", expected_families=["beta"], completed_families=["beta"]),
        ]
        res_shard = ci_shards.grade_shard_reports(dup_shard, sha, ["alpha", "beta"])
        self.assertFalse(res_shard.ok)
        self.assertTrue(any("duplicate shard" in err for err in res_shard.errors))

        dup_item = [
            make_report(commit_sha=sha, shard="1/2", expected_families=["alpha"], completed_families=["alpha"]),
            make_report(commit_sha=sha, shard="2/2", expected_families=["alpha", "beta"], completed_families=["alpha", "beta"]),
        ]
        res_item = ci_shards.grade_shard_reports(dup_item, sha, ["alpha", "beta"])
        self.assertFalse(res_item.ok)
        self.assertTrue(any("duplicate item" in err for err in res_item.errors))

    def test_rejects_skipped_failed_timed_out_and_interrupted_reports(self):
        sha = "4" * 40
        for bad_status in ("skipped", "failed", "timed_out", "interrupted", "dry_run", "error"):
            with self.subTest(status=bad_status):
                report = make_report(commit_sha=sha, status=bad_status)
                res = ci_shards.grade_shard_reports([report], sha, ["alpha"])
                self.assertFalse(res.ok)
                self.assertTrue(any(bad_status in err for err in res.errors))

        failed_list = make_report(commit_sha=sha, status="passed", failed_families=["alpha"])
        res_failed = ci_shards.grade_shard_reports([failed_list], sha, ["alpha"])
        self.assertFalse(res_failed.ok)

    def test_rejects_truncated_reports(self):
        sha = "5" * 40
        missing_key = make_report(commit_sha=sha)
        del missing_key["duration_ms"]
        res_missing = ci_shards.grade_shard_reports([missing_key], sha, ["alpha"])
        self.assertFalse(res_missing.ok)

        incomplete_exec = make_report(
            commit_sha=sha,
            expected_families=["alpha", "beta"],
            completed_families=["alpha"],
        )
        res_incomplete = ci_shards.grade_shard_reports([incomplete_exec], sha, ["alpha", "beta"])
        self.assertFalse(res_incomplete.ok)

        res_non_dict = ci_shards.grade_shard_reports([None], sha, ["alpha"])
        self.assertFalse(res_non_dict.ok)

    def test_rejects_missing_shard_from_label_total_or_expected_shards(self):
        sha = "6" * 40
        # Only shard 1/2 reported, even though it covers the only expected item: 2/2 is missing.
        only_first = [make_report(commit_sha=sha, shard="1/2", expected_families=["alpha"], completed_families=["alpha"])]
        res_inferred = ci_shards.grade_shard_reports(only_first, sha, ["alpha"])
        self.assertFalse(res_inferred.ok)
        self.assertTrue(any("2/2" in err for err in res_inferred.errors), res_inferred.errors)

        # Explicit expected_shards overrides label inference or enforces custom shard names.
        single = [make_report(commit_sha=sha, shard="shard-a", expected_families=["alpha"], completed_families=["alpha"])]
        res_explicit = ci_shards.grade_shard_reports(single, sha, ["alpha"], expected_shards=["shard-a", "shard-b"])
        self.assertFalse(res_explicit.ok)
        self.assertTrue(any("shard-b" in err for err in res_explicit.errors), res_explicit.errors)

        res_explicit_ok = ci_shards.grade_shard_reports(single, sha, ["alpha"], expected_shards=["shard-a"])
        self.assertTrue(res_explicit_ok.ok, res_explicit_ok.errors)

    def test_load_report_rejects_nonstandard_json_constants(self):
        with tempfile.TemporaryDirectory(prefix="ci-shards-json-") as tmp:
            for constant in ("NaN", "Infinity", "-Infinity"):
                with self.subTest(constant=constant):
                    path = Path(tmp) / f"{constant}.json"
                    path.write_text(f'{{"duration_ms": {constant}}}', encoding="utf-8")
                    with self.assertRaises(ValueError):
                        ci_shards.load_report(path)

    def test_cli_runs_under_isolated_python(self):
        proc = subprocess.run(
            [sys.executable, "-I", str(SCRIPTS / "ci_shards.py"), "allocate", "--shards", "2", "a", "b", "c"],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        parsed = json.loads(proc.stdout)
        self.assertEqual(len(parsed), 2)
        self.assertEqual({item for shard in parsed for item in shard}, {"a", "b", "c"})

    def test_workflow_shard_allocation_fails_closed_on_allocator_error_or_empty_shard(self):
        for rel in (".github/workflows/ci.yml", ".github/workflows/quartermaster-qa.yml"):
            text = (ROOT / rel).read_text(encoding="utf-8")
            self.assertNotIn("done < <(", text, f"{rel} must not mask allocator exit status via process substitution")
            self.assertIn("shopt -s nullglob", text, f"{rel} must enable nullglob before verify/*.verify.json discovery")
            self.assertIn("alloc_json=$(python3 -I .github/scripts/ci_shards.py allocate", text)
            self.assertIn('if [ "${#families[@]}" -eq 0 ]; then', text)

        with tempfile.TemporaryDirectory(prefix="ci-shards-shell-") as tmp:
            work = Path(tmp)
            (work / "verify").mkdir()
            (work / ".github" / "scripts").mkdir(parents=True)
            marker = work / "runner-invoked"

            # Bad twin 0: empty verify/ directory must fail closed with nullglob instead of passing literal '*'.
            discover_script = (
                "set -euo pipefail\n"
                "shopt -s nullglob\n"
                "all_families=()\n"
                "for spec in verify/*.verify.json; do\n"
                '  spec=${spec#verify/}\n'
                '  all_families+=("${spec%.verify.json}")\n'
                "done\n"
                'if [ "${#all_families[@]}" -eq 0 ]; then exit 1; fi\n'
                f'touch "{marker}"\n'
            )
            empty_dir = subprocess.run(["bash", "-c", discover_script], cwd=work, capture_output=True, text=True)
            self.assertNotEqual(empty_dir.returncode, 0)
            self.assertFalse(marker.exists(), "verify runner must not run when verify/ has no specs")

            (work / "verify" / "alpha.verify.json").write_text('{"family":"alpha","checks":[["true"]]}\n', encoding="utf-8")

            # Bad twin 1: allocator exits non-zero; shell must abort before calling verify/run.sh.
            (work / ".github" / "scripts" / "ci_shards.py").write_text("import sys; sys.exit(2)\n", encoding="utf-8")
            script = (
                "set -euo pipefail\n"
                "families=()\n"
                "all_families=(alpha)\n"
                'alloc_json=$(python3 -I .github/scripts/ci_shards.py allocate --shards "$SHARDS" "${all_families[@]}")\n'
                "shard_lines=$(python3 -I -c 'import json, os, sys; print(\"\\n\".join(json.loads(sys.argv[1])[int(os.environ[\"SHARD\"])]))' \"$alloc_json\")\n"
                'while IFS= read -r family; do if [ -n "$family" ]; then families+=("$family"); fi; done <<< "$shard_lines"\n'
                'if [ "${#families[@]}" -eq 0 ]; then exit 1; fi\n'
                f'touch "{marker}"\n'
            )
            env = {**os.environ, "SHARD": "0", "SHARDS": "2"}
            failed = subprocess.run(["bash", "-c", script], cwd=work, env=env, capture_output=True, text=True)
            self.assertNotEqual(failed.returncode, 0)
            self.assertFalse(marker.exists(), "verify runner must not run when allocator fails")

            # Bad twin 2: allocator returns an empty shard list; shell must fail closed instead of running all families.
            (work / ".github" / "scripts" / "ci_shards.py").write_text('print("[[], []]")\n', encoding="utf-8")
            empty_shard = subprocess.run(["bash", "-c", script], cwd=work, env=env, capture_output=True, text=True)
            self.assertNotEqual(empty_shard.returncode, 0)
            self.assertFalse(marker.exists(), "verify runner must not run when shard receives zero families")


class VerifyRunnerReportAndTimeoutTests(unittest.TestCase):
    def make_repo(self, specs):
        root = Path(tempfile.mkdtemp(prefix="verify-shards-"))
        self.addCleanup(lambda: shutil.rmtree(root, ignore_errors=True))
        (root / "verify").mkdir()
        shutil.copy2(RUNNER, root / "verify" / "run.sh")
        for family, checks in specs.items():
            (root / "verify" / f"{family}.verify.json").write_text(
                json.dumps({"family": family, "checks": checks}),
                encoding="utf-8",
            )
        subprocess.run(["git", "init", "-q"], cwd=root, check=True)
        subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=root, check=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=root, check=True)
        subprocess.run(["git", "add", "."], cwd=root, check=True)
        subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=root, check=True)
        sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
        return root, sha

    def run_verify(self, root, *args):
        env = {k: v for k, v in os.environ.items() if k not in ("GITHUB_SHA", "VERIFY_SHARD", "NODE_TEST_CONTEXT")}
        return subprocess.run(
            ["bash", str(root / "verify" / "run.sh"), *args],
            cwd=root,
            env=env,
            capture_output=True,
            text=True,
        )

    def test_report_flag_emits_valid_sha_bound_json_and_grades_cleanly(self):
        root, sha = self.make_repo({
            "alpha": [[sys.executable, "-c", "print('ok alpha')"]],
            "beta": [[sys.executable, "-c", "print('ok beta')"]],
        })
        reports_dir = Path(tempfile.mkdtemp(prefix="verify-reports-"))
        self.addCleanup(lambda: shutil.rmtree(reports_dir, ignore_errors=True))
        report_1 = reports_dir / "shard-1.json"
        report_2 = reports_dir / "shard-2.json"

        r1 = self.run_verify(root, "--report", str(report_1), "--shard", "1/2", "alpha")
        self.assertEqual(r1.returncode, 0, r1.stderr)
        r2 = self.run_verify(root, "--report", str(report_2), "--shard", "2/2", "beta")
        self.assertEqual(r2.returncode, 0, r2.stderr)

        d1 = ci_shards.load_report(report_1)
        d2 = ci_shards.load_report(report_2)
        self.assertEqual(d1["commit_sha"], sha)
        self.assertEqual(d1["shard"], "1/2")
        self.assertEqual(d1["expected_families"], ["alpha"])
        self.assertEqual(d1["completed_families"], ["alpha"])
        self.assertEqual(d1["failed_families"], [])
        self.assertEqual(d1["status"], "passed")
        self.assertIsInstance(d1["duration_ms"], int)
        self.assertGreaterEqual(d1["duration_ms"], 0)

        graded = ci_shards.grade_shard_reports([d1, d2], sha, ["alpha", "beta"])
        self.assertTrue(graded.ok, graded.errors)

        stale = ci_shards.grade_shard_reports([d1, d2], "0" * 40, ["alpha", "beta"])
        self.assertFalse(stale.ok)

    def test_report_records_failed_family_on_check_failure(self):
        root, sha = self.make_repo({
            "alpha": [[sys.executable, "-c", "print('ok')"]],
            "broken": [[sys.executable, "-c", "import sys; sys.exit(3)"]],
        })
        report_path = root / "report.json"
        proc = self.run_verify(root, "--jobs", "1", "--report", str(report_path), "alpha", "broken")
        self.assertEqual(proc.returncode, 1)

        data = ci_shards.load_report(report_path)
        self.assertEqual(data["commit_sha"], sha)
        self.assertEqual(data["expected_families"], ["alpha", "broken"])
        self.assertEqual(data["completed_families"], ["alpha"])
        self.assertEqual(data["failed_families"], ["broken"])
        self.assertEqual(data["status"], "failed")
        self.assertFalse(ci_shards.grade_shard_reports([data], sha, ["alpha", "broken"]).ok)

    def test_command_timeout_kills_hung_command_cleanly(self):
        root, sha = self.make_repo({
            "hung": [[sys.executable, "-c", "import time; time.sleep(30)"]],
        })
        report_path = root / "timeout-report.json"
        started = time.monotonic()
        proc = self.run_verify(root, "--command-timeout", "1", "--report", str(report_path), "hung")
        elapsed = time.monotonic() - started

        self.assertEqual(proc.returncode, 124, proc.stderr)
        self.assertLess(elapsed, 10.0)
        self.assertIn("timed out", proc.stderr)

        data = ci_shards.load_report(report_path)
        self.assertEqual(data["commit_sha"], sha)
        self.assertEqual(data["expected_families"], ["hung"])
        self.assertEqual(data["completed_families"], [])
        self.assertEqual(data["failed_families"], ["hung"])
        self.assertEqual(data["status"], "timed_out")
        self.assertFalse(ci_shards.grade_shard_reports([data], sha, ["hung"]).ok)

    def test_command_timeout_kills_sigterm_ignoring_hung_command_cleanly(self):
        root, sha = self.make_repo({
            "hung_sigterm": [[
                sys.executable,
                "-c",
                "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(30)",
            ]],
        })
        report_path = root / "timeout-sigterm-report.json"
        started = time.monotonic()
        proc = self.run_verify(root, "--command-timeout", "1", "--report", str(report_path), "hung_sigterm")
        elapsed = time.monotonic() - started

        self.assertEqual(proc.returncode, 124, proc.stderr)
        self.assertLess(elapsed, 10.0)
        self.assertIn("timed out", proc.stderr)

        data = ci_shards.load_report(report_path)
        self.assertEqual(data["commit_sha"], sha)
        self.assertEqual(data["failed_families"], ["hung_sigterm"])
        self.assertEqual(data["status"], "timed_out")

    def test_immediate_exit_124_is_classified_as_failed_not_timed_out(self):
        root, sha = self.make_repo({
            "exit124": [[sys.executable, "-c", "import sys; sys.exit(124)"]],
        })
        report_path = root / "exit124-report.json"
        proc = self.run_verify(root, "--command-timeout", "10", "--report", str(report_path), "exit124")

        self.assertEqual(proc.returncode, 1, proc.stderr)
        self.assertNotIn("timed out", proc.stderr)

        data = ci_shards.load_report(report_path)
        self.assertEqual(data["commit_sha"], sha)
        self.assertEqual(data["expected_families"], ["exit124"])
        self.assertEqual(data["completed_families"], [])
        self.assertEqual(data["failed_families"], ["exit124"])
        self.assertEqual(data["status"], "failed")

    def test_skip_covered_records_skipped_families_not_completed(self):
        root, sha = self.make_repo({
            "covered_only": [["npm", "run", "check:docs"]],
        })
        report_path = root / "covered-report.json"
        proc = self.run_verify(root, "--skip-covered", "--report", str(report_path), "covered_only")
        self.assertEqual(proc.returncode, 0, proc.stderr)

        data = ci_shards.load_report(report_path)
        self.assertEqual(data["commit_sha"], sha)
        self.assertEqual(data["expected_families"], ["covered_only"])
        self.assertEqual(data["completed_families"], [])
        self.assertEqual(data["skipped_families"], ["covered_only"])
        self.assertEqual(data["failed_families"], [])
        self.assertEqual(data["status"], "skipped")
        self.assertFalse(ci_shards.grade_shard_reports([data], sha, ["covered_only"]).ok)

    def test_invalid_timeout_and_report_options_exit_2(self):
        root, _ = self.make_repo({"alpha": [[sys.executable, "-c", "print('ok')"]]})
        for bad_args in (
            ("--command-timeout", "0", "alpha"),
            ("--command-timeout", "-5", "alpha"),
            ("--command-timeout", "abc", "alpha"),
            ("--command-timeout",),
            ("--report",),
            ("--report=", "alpha"),
        ):
            with self.subTest(args=bad_args):
                proc = self.run_verify(root, *bad_args)
                self.assertEqual(proc.returncode, 2, proc.stderr)

    def test_dirty_git_tree_marks_report_commit_sha_as_dirty(self):
        root, sha = self.make_repo({"alpha": [[sys.executable, "-c", "print('ok')"]]})
        reports_dir = Path(tempfile.mkdtemp(prefix="verify-reports-"))
        self.addCleanup(lambda: shutil.rmtree(reports_dir, ignore_errors=True))

        (root / ".gitignore").write_text("ignored.tmp\n", encoding="utf-8")
        subprocess.run(["git", "add", ".gitignore"], cwd=root, check=True)
        subprocess.run(["git", "commit", "-q", "-m", "add gitignore"], cwd=root, check=True)
        sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()

        (root / "ignored.tmp").write_text("ignored\n", encoding="utf-8")
        clean_report = reports_dir / "clean-report.json"
        proc_clean = self.run_verify(root, "--report", str(clean_report), "alpha")
        self.assertEqual(proc_clean.returncode, 0, proc_clean.stderr)
        self.assertEqual(ci_shards.load_report(clean_report)["commit_sha"], sha)

        (root / "untracked.txt").write_text("untracked\n", encoding="utf-8")
        untracked_report = reports_dir / "untracked-report.json"
        proc_untracked = self.run_verify(root, "--report", str(untracked_report), "alpha")
        self.assertEqual(proc_untracked.returncode, 0, proc_untracked.stderr)
        untracked_data = ci_shards.load_report(untracked_report)
        self.assertEqual(untracked_data["commit_sha"], f"{sha}-dirty")
        self.assertFalse(ci_shards.grade_shard_reports([untracked_data], sha, ["alpha"]).ok)
        (root / "untracked.txt").unlink()

        (root / "verify" / "alpha.verify.json").write_text(
            json.dumps({"family": "alpha", "checks": [[sys.executable, "-c", "print('dirty')"]]}),
            encoding="utf-8",
        )
        report_path = reports_dir / "dirty-report.json"
        proc = self.run_verify(root, "--report", str(report_path), "alpha")
        self.assertEqual(proc.returncode, 0, proc.stderr)

        data = ci_shards.load_report(report_path)
        self.assertEqual(data["commit_sha"], f"{sha}-dirty")
        graded = ci_shards.grade_shard_reports([data], sha, ["alpha"])
        self.assertFalse(graded.ok)
        self.assertTrue(any("commit_sha" in err for err in graded.errors), graded.errors)

    def test_go_test_run_no_tests_to_run_fails_and_records_failed_report(self):
        root, sha = self.make_repo({
            "go_empty": [["go", "test", "-run", "^TestDoesNotExist$", "./..."]],
        })
        bin_dir = root / "bin"
        bin_dir.mkdir()
        stub = bin_dir / "go"
        stub.write_text(
            "#!/bin/sh\n"
            'if [ "$1" = "env" ] && [ "$2" = "GOFLAGS" ]; then exit 0; fi\n'
            'printf "ok  \\texample.com/pkg\\t0.001s [no tests to run]\\n"\n'
            "exit 0\n",
            encoding="utf-8",
        )
        stub.chmod(0o755)
        subprocess.run(["git", "add", "."], cwd=root, check=True)
        subprocess.run(["git", "commit", "-q", "-m", "add go stub"], cwd=root, check=True)
        sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()

        report_path = root / "go-empty-report.json"
        env = {
            **{k: v for k, v in os.environ.items() if k not in ("GITHUB_SHA", "VERIFY_SHARD", "NODE_TEST_CONTEXT")},
            "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
        }
        proc = subprocess.run(
            ["bash", str(root / "verify" / "run.sh"), "--report", str(report_path), "go_empty"],
            cwd=root,
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 1, proc.stderr)
        self.assertIn("[no tests to run]", proc.stderr)

        data = ci_shards.load_report(report_path)
        self.assertEqual(data["commit_sha"], sha)
        self.assertEqual(data["failed_families"], ["go_empty"])
        self.assertEqual(data["status"], "failed")

    def test_go_test_skip_and_no_test_files_fail_and_record_failed_report(self):
        root, sha = self.make_repo({
            "go_skip": [["go", "test", "-skip", ".", "./..."]],
            "go_no_files": [["go", "test", "./internal/empty"]],
        })
        bin_dir = root / "bin"
        bin_dir.mkdir()
        stub = bin_dir / "go"
        stub.write_text(
            "#!/bin/sh\n"
            'if [ "$1" = "env" ] && [ "$2" = "GOFLAGS" ]; then exit 0; fi\n'
            'case " $* " in\n'
            '  *" ./internal/empty "*) printf "?   \\texample.com/empty\\t[no test files]\\n" ;;\n'
            '  *) printf "ok  \\texample.com/pkg\\t0.001s [no tests to run]\\n" ;;\n'
            "esac\n"
            "exit 0\n",
            encoding="utf-8",
        )
        stub.chmod(0o755)
        subprocess.run(["git", "add", "."], cwd=root, check=True)
        subprocess.run(["git", "commit", "-q", "-m", "add go skip stub"], cwd=root, check=True)
        sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()

        env = {
            **{k: v for k, v in os.environ.items() if k not in ("GITHUB_SHA", "VERIFY_SHARD", "NODE_TEST_CONTEXT")},
            "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
        }
        reports_dir = Path(tempfile.mkdtemp(prefix="verify-reports-"))
        self.addCleanup(lambda: shutil.rmtree(reports_dir, ignore_errors=True))
        for family, marker in (("go_skip", "[no tests to run]"), ("go_no_files", "[no test files]")):
            report_path = reports_dir / f"{family}-report.json"
            proc = subprocess.run(
                ["bash", str(root / "verify" / "run.sh"), "--report", str(report_path), family],
                cwd=root,
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 1, proc.stderr)
            self.assertIn(marker, proc.stderr)
            data = ci_shards.load_report(report_path)
            self.assertEqual(data["commit_sha"], sha)
            self.assertEqual(data["failed_families"], [family])
            self.assertEqual(data["status"], "failed")

    def test_allow_covered_skips_accepts_exact_partition_and_rejects_overlap_missing_or_wrong_sha(self):
        sha = "7" * 40
        exact_reports = [
            {
                **make_report(
                    commit_sha=sha,
                    shard="1/2",
                    expected_families=["alpha", "beta"],
                    completed_families=["alpha"],
                    status="passed",
                ),
                "skipped_families": ["beta"],
            },
            {
                **make_report(
                    commit_sha=sha,
                    shard="2/2",
                    expected_families=["gamma"],
                    completed_families=[],
                    status="skipped",
                ),
                "skipped_families": ["gamma"],
            },
        ]
        self.assertFalse(ci_shards.grade_shard_reports(exact_reports, sha, ["alpha", "beta", "gamma"]).ok)
        ok_res = ci_shards.grade_shard_reports(
            exact_reports,
            sha,
            ["alpha", "beta", "gamma"],
            allow_covered_skips=True,
        )
        self.assertTrue(ok_res.ok, ok_res.errors)

        overlap_same_shard = [
            {
                **make_report(
                    commit_sha=sha,
                    shard="1/1",
                    expected_families=["alpha", "beta"],
                    completed_families=["alpha", "beta"],
                    status="passed",
                ),
                "skipped_families": ["beta"],
            },
        ]
        res_overlap = ci_shards.grade_shard_reports(
            overlap_same_shard,
            sha,
            ["alpha", "beta"],
            allow_covered_skips=True,
        )
        self.assertFalse(res_overlap.ok)
        self.assertTrue(any("overlap" in err for err in res_overlap.errors), res_overlap.errors)

        overlap_cross_shard = [
            {
                **make_report(
                    commit_sha=sha,
                    shard="1/2",
                    expected_families=["alpha"],
                    completed_families=["alpha"],
                    status="passed",
                ),
                "skipped_families": [],
            },
            {
                **make_report(
                    commit_sha=sha,
                    shard="2/2",
                    expected_families=["alpha", "beta"],
                    completed_families=[],
                    status="skipped",
                ),
                "skipped_families": ["alpha", "beta"],
            },
        ]
        res_cross = ci_shards.grade_shard_reports(
            overlap_cross_shard,
            sha,
            ["alpha", "beta"],
            allow_covered_skips=True,
        )
        self.assertFalse(res_cross.ok)
        self.assertTrue(any("duplicate item" in err for err in res_cross.errors), res_cross.errors)

        missing_family = [
            {
                **make_report(
                    commit_sha=sha,
                    shard="1/1",
                    expected_families=["alpha", "beta"],
                    completed_families=["alpha"],
                    status="passed",
                ),
                "skipped_families": [],
            },
        ]
        res_missing = ci_shards.grade_shard_reports(
            missing_family,
            sha,
            ["alpha", "beta"],
            allow_covered_skips=True,
        )
        self.assertFalse(res_missing.ok)
        self.assertTrue(any("beta" in err for err in res_missing.errors), res_missing.errors)

        res_wrong_sha = ci_shards.grade_shard_reports(
            exact_reports,
            "8" * 40,
            ["alpha", "beta", "gamma"],
            allow_covered_skips=True,
        )
        self.assertFalse(res_wrong_sha.ok)
        self.assertTrue(any("commit_sha" in err for err in res_wrong_sha.errors), res_wrong_sha.errors)

        with tempfile.TemporaryDirectory(prefix="ci-shards-cli-") as tmp:
            p1 = Path(tmp) / "s1.json"
            p2 = Path(tmp) / "s2.json"
            p1.write_text(json.dumps(exact_reports[0]), encoding="utf-8")
            p2.write_text(json.dumps(exact_reports[1]), encoding="utf-8")
            cli_ok = subprocess.run(
                [
                    sys.executable,
                    "-I",
                    str(SCRIPTS / "ci_shards.py"),
                    "grade",
                    "--allow-covered-skips",
                    "--expected-sha",
                    sha,
                    "--expected-shards",
                    "1/2",
                    "2/2",
                    "--expected-items",
                    "alpha",
                    "beta",
                    "gamma",
                    "--",
                    str(p1),
                    str(p2),
                ],
                capture_output=True,
                text=True,
            )
            self.assertEqual(cli_ok.returncode, 0, cli_ok.stderr)

    def test_select_verify_families_excludes_only_audited_addon_only_families_and_fails_closed(self):
        all_specs = sorted(p.name.removesuffix(".verify.json") for p in (ROOT / "verify").glob("*.verify.json"))
        self.assertEqual(ci_shards.select_verify_families(all_specs, include_addon_only=True), all_specs)

        scoped = ci_shards.select_verify_families(all_specs, include_addon_only=False)
        for excluded in ci_shards.ADDON_ONLY_VERIFY_FAMILIES:
            self.assertIn(excluded, all_specs, f"audited addon-only family {excluded!r} must exist in verify/")
            self.assertNotIn(excluded, scoped)
        # Bot-side and site verify families must NEVER be excluded when addon=false.
        for kept in ("addon-report", "events", "ci-performance", "architecture", "bot-command-discovery"):
            self.assertIn(kept, scoped)

        # Every excluded addon-only family must have zero non-addon/non-uploader checks left un-covered by lint/test.
        plan = subprocess.run(
            ["bash", str(RUNNER), "--dry-run", "--skip-covered", "--skip-addon-scope", "--skip-uploader-scope", *sorted(ci_shards.ADDON_ONLY_VERIFY_FAMILIES)],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=True,
        )
        kept_checks = [line for line in plan.stdout.splitlines() if line.startswith("Check:")]
        self.assertEqual(kept_checks, [], f"excluded addon-only families had unique non-addon checks: {kept_checks}")

        # Fail-closed on empty, duplicate, or all-excluded input.
        with self.assertRaises(ValueError):
            ci_shards.select_verify_families([], include_addon_only=True)
        with self.assertRaises(ValueError):
            ci_shards.select_verify_families(["alpha", "alpha"], include_addon_only=True)
        with self.assertRaises(ValueError):
            ci_shards.select_verify_families(sorted(ci_shards.ADDON_ONLY_VERIFY_FAMILIES), include_addon_only=False)

        cli_scoped = subprocess.run(
            [sys.executable, "-I", str(SCRIPTS / "ci_shards.py"), "select-families", "--exclude-addon-only", *all_specs],
            capture_output=True,
            text=True,
        )
        self.assertEqual(cli_scoped.returncode, 0, cli_scoped.stderr)
        self.assertEqual(cli_scoped.stdout.splitlines(), scoped)

        cli_empty = subprocess.run(
            [sys.executable, "-I", str(SCRIPTS / "ci_shards.py"), "select-families", "--exclude-addon-only", "quartermaster-qa"],
            capture_output=True,
            text=True,
        )
        self.assertEqual(cli_empty.returncode, 1)

    def test_e2e_shard_report_grading_rejects_missing_skipped_or_mismatched_shards(self):
        sha = "9" * 40
        expected = ["mentions", "guild", "apply"]
        complete = [
            make_report(commit_sha=sha, shard=name, expected_families=[name], completed_families=[name])
            for name in expected
        ]
        ok = ci_shards.grade_shard_reports(complete, sha, expected, expected_shards=expected)
        self.assertTrue(ok.ok, ok.errors)

        missing_one = complete[:2]
        res_missing = ci_shards.grade_shard_reports(missing_one, sha, expected, expected_shards=expected)
        self.assertFalse(res_missing.ok)
        self.assertTrue(any("apply" in err for err in res_missing.errors), res_missing.errors)

        skipped_one = [
            *complete[:2],
            make_report(commit_sha=sha, shard="apply", expected_families=["apply"], completed_families=[], status="skipped"),
        ]
        res_skipped = ci_shards.grade_shard_reports(skipped_one, sha, expected, expected_shards=expected)
        self.assertFalse(res_skipped.ok)

        wrong_sha = [
            *complete[:2],
            make_report(commit_sha="0" * 40, shard="apply", expected_families=["apply"], completed_families=["apply"]),
        ]
        res_sha = ci_shards.grade_shard_reports(wrong_sha, sha, expected, expected_shards=expected)
        self.assertFalse(res_sha.ok)
        self.assertTrue(any("commit_sha" in err for err in res_sha.errors), res_sha.errors)

    def test_e2e_shard_report_grading_rejects_swapped_shard_names(self):
        sha = "a" * 40
        expected = ["apply", "guild"]
        swapped = [
            make_report(commit_sha=sha, shard="apply", expected_families=["guild"], completed_families=["guild"]),
            make_report(commit_sha=sha, shard="guild", expected_families=["apply"], completed_families=["apply"]),
        ]
        res_swapped = ci_shards.grade_shard_reports(swapped, sha, expected, expected_shards=expected)
        self.assertFalse(res_swapped.ok, "swapped apply/guild shard reports must be rejected")

        skewed = [
            make_report(commit_sha=sha, shard="apply", expected_families=["apply", "guild"], completed_families=["apply", "guild"]),
            make_report(commit_sha=sha, shard="guild", expected_families=[], completed_families=[]),
        ]
        res_skewed = ci_shards.grade_shard_reports(skewed, sha, expected, expected_shards=expected)
        self.assertFalse(res_skewed.ok, "shard claiming another shard's E2E item must be rejected")

        with tempfile.TemporaryDirectory(prefix="ci-shards-e2e-swapped-") as tmp:
            p1 = Path(tmp) / "e2e-shard-apply.json"
            p2 = Path(tmp) / "e2e-shard-guild.json"
            p1.write_text(json.dumps(swapped[0]), encoding="utf-8")
            p2.write_text(json.dumps(swapped[1]), encoding="utf-8")

            for extra_flags in ((), ("--one-to-one",)):
                with self.subTest(flags=extra_flags):
                    proc = subprocess.run(
                        [
                            sys.executable,
                            "-I",
                            str(SCRIPTS / "ci_shards.py"),
                            "grade",
                            *extra_flags,
                            "--expected-sha",
                            sha,
                            "--expected-shards",
                            "apply",
                            "guild",
                            "--expected-items",
                            "apply",
                            "guild",
                            "--",
                            str(p1),
                            str(p2),
                        ],
                        capture_output=True,
                        text=True,
                    )
                    self.assertNotEqual(proc.returncode, 0, f"swapped reports exited 0 with flags={extra_flags}")

            # Verify valid 1:1 E2E reports pass both with and without --one-to-one.
            valid_1 = Path(tmp) / "valid-apply.json"
            valid_2 = Path(tmp) / "valid-guild.json"
            valid_1.write_text(json.dumps(make_report(commit_sha=sha, shard="apply", expected_families=["apply"], completed_families=["apply"])), encoding="utf-8")
            valid_2.write_text(json.dumps(make_report(commit_sha=sha, shard="guild", expected_families=["guild"], completed_families=["guild"])), encoding="utf-8")
            for extra_flags in ((), ("--one-to-one",)):
                with self.subTest(valid_flags=extra_flags):
                    proc = subprocess.run(
                        [
                            sys.executable,
                            "-I",
                            str(SCRIPTS / "ci_shards.py"),
                            "grade",
                            *extra_flags,
                            "--expected-sha",
                            sha,
                            "--expected-shards",
                            "apply",
                            "guild",
                            "--expected-items",
                            "apply",
                            "guild",
                            "--",
                            str(valid_1),
                            str(valid_2),
                        ],
                        capture_output=True,
                        text=True,
                    )
                    self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_workflow_e2e_grader_enforces_trusted_base_and_one_to_one_during_migration(self):
        workflow = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        marker = "      - name: Grade E2E shard reports\n"
        self.assertIn(marker, workflow)
        step = workflow.split(marker, 1)[1].split("\n      # ci_reuse.py reads", 1)[0]
        self.assertIn("working-directory: tiger-team", step)
        self.assertIn("HEAD_SHA: ${{ github.sha }}", step)
        self.assertIn("REPORT_DIR: ${{ runner.temp }}/e2e-shards", step)
        self.assertIn("E2E_SHARDS_JSON: ${{ needs.design.outputs.e2e_shards }}", step)
        self.assertIn("\n        run: |\n", step)
        step_script = textwrap.dedent(step.split("\n        run: |\n", 1)[1])

        # Legacy base grader matching origin/main before --one-to-one existed:
        # validates commit_sha, status, expected_shards, and expected_items as sets,
        # rejects unknown flags such as --one-to-one, and does NOT check expected_families == [shard].
        legacy_grader_src = textwrap.dedent("""\
            import argparse, json, sys
            from pathlib import Path

            parser = argparse.ArgumentParser()
            sub = parser.add_subparsers(dest="command", required=True)
            g = sub.add_parser("grade")
            g.add_argument("--expected-sha", required=True)
            g.add_argument("--expected-items", nargs="+", required=True)
            g.add_argument("--expected-shards", nargs="+")
            g.add_argument("--allow-covered-skips", action="store_true")
            g.add_argument("reports", nargs="+")
            ns = parser.parse_args()
            loaded = [json.loads(Path(p).read_text(encoding="utf-8")) for p in ns.reports]
            errors = []
            seen_shards = set()
            seen_items = set()
            for r in loaded:
                if r.get("commit_sha") != ns.expected_sha:
                    errors.append("commit_sha mismatch")
                if r.get("status") != "passed" or r.get("failed_families"):
                    errors.append("failed status")
                if set(r.get("expected_families", [])) != set(r.get("completed_families", [])):
                    errors.append("incomplete shard")
                seen_shards.add(r.get("shard"))
                seen_items.update(r.get("completed_families", []))
            if ns.expected_shards and seen_shards != set(ns.expected_shards):
                errors.append("shard mismatch")
            if seen_items != set(ns.expected_items):
                errors.append("item mismatch")
            if errors:
                for err in errors:
                    print(err, file=sys.stderr)
                sys.exit(1)
        """)

        sha = "b" * 40
        valid_reports = {
            "e2e-shard-apply.json": make_report(
                commit_sha=sha, shard="apply", expected_families=["apply"], completed_families=["apply"]
            ),
            "e2e-shard-guild.json": make_report(
                commit_sha=sha, shard="guild", expected_families=["guild"], completed_families=["guild"]
            ),
        }
        swapped_reports = {
            "e2e-shard-apply.json": make_report(
                commit_sha=sha, shard="apply", expected_families=["guild"], completed_families=["guild"]
            ),
            "e2e-shard-guild.json": make_report(
                commit_sha=sha, shard="guild", expected_families=["apply"], completed_families=["apply"]
            ),
        }
        wrong_sha_reports = {
            "e2e-shard-apply.json": make_report(
                commit_sha="0" * 40, shard="apply", expected_families=["apply"], completed_families=["apply"]
            ),
            "e2e-shard-guild.json": make_report(
                commit_sha=sha, shard="guild", expected_families=["guild"], completed_families=["guild"]
            ),
        }

        def run_step(
            *,
            event_name,
            candidate_src,
            trusted_src,
            reports,
            expected_shards=("apply", "guild"),
        ):
            with tempfile.TemporaryDirectory(prefix="e2e-grade-step-") as tmp:
                base = Path(tmp)
                repo = base / "tiger-team"
                (repo / ".github" / "scripts").mkdir(parents=True)
                (repo / ".github" / "scripts" / "ci_shards.py").write_text(candidate_src, encoding="utf-8")
                if trusted_src is not None:
                    trusted_dir = base / ".trusted-judge" / ".github" / "scripts"
                    trusted_dir.mkdir(parents=True)
                    (trusted_dir / "ci_shards.py").write_text(trusted_src, encoding="utf-8")
                report_dir = base / "reports"
                report_dir.mkdir()
                for filename, payload in reports.items():
                    (report_dir / filename).write_text(json.dumps(payload), encoding="utf-8")
                env = {
                    **os.environ,
                    "GITHUB_EVENT_NAME": event_name,
                    "HEAD_SHA": sha,
                    "REPORT_DIR": str(report_dir),
                    "E2E_SHARDS_JSON": json.dumps(list(expected_shards)),
                }
                return subprocess.run(
                    ["bash", "-c", step_script],
                    cwd=repo,
                    env=env,
                    capture_output=True,
                    text=True,
                )

        bypass_candidate = "import sys\nsys.exit(0)\n"
        current_grader_src = (SCRIPTS / "ci_shards.py").read_text(encoding="utf-8")

        # (a) Base grader failure ALWAYS fails the step on pull_request, even with a candidate that exits 0.
        failing_base_variants = {
            "base_exits_1_on_all": "import sys\nsys.exit(1)\n",
            "legacy_help_then_grade_fails": (
                "import sys\n"
                "if '--help' in sys.argv:\n"
                "    print('usage: ci_shards.py grade --expected-sha SHA')\n"
                "    sys.exit(0)\n"
                "sys.exit(1)\n"
            ),
            "modern_help_then_grade_fails": (
                "import sys\n"
                "if '--help' in sys.argv:\n"
                "    print('usage: ci_shards.py grade --one-to-one --expected-sha SHA')\n"
                "    sys.exit(0)\n"
                "sys.exit(1)\n"
            ),
        }
        for label, trusted_src in failing_base_variants.items():
            with self.subTest(failing_base=label):
                proc = run_step(
                    event_name="pull_request",
                    candidate_src=bypass_candidate,
                    trusted_src=trusted_src,
                    reports=valid_reports,
                )
                self.assertNotEqual(
                    proc.returncode,
                    0,
                    f"failing base grader {label} must fail the step instead of falling back to candidate",
                )

        with self.subTest(case="legacy_base_rejects_wrong_sha_despite_bypass_candidate"):
            proc = run_step(
                event_name="pull_request",
                candidate_src=bypass_candidate,
                trusted_src=legacy_grader_src,
                reports=wrong_sha_reports,
            )
            self.assertNotEqual(
                proc.returncode,
                0,
                "legacy trusted base grader must still reject wrong commit_sha even when candidate exits 0",
            )

        with self.subTest(case="missing_trusted_base_on_pr_fails_closed"):
            proc = run_step(
                event_name="pull_request",
                candidate_src=bypass_candidate,
                trusted_src=None,
                reports=valid_reports,
            )
            self.assertNotEqual(
                proc.returncode,
                0,
                "pull_request must fail closed if trusted base grader is absent",
            )

        # (b) Swapped apply/guild reports fail even against the legacy base grader (without --one-to-one).
        with self.subTest(case="swapped_reports_fail_against_legacy_base"):
            proc = run_step(
                event_name="pull_request",
                candidate_src=bypass_candidate,
                trusted_src=legacy_grader_src,
                reports=swapped_reports,
            )
            self.assertNotEqual(
                proc.returncode,
                0,
                "swapped apply/guild reports must fail even when base grader lacks --one-to-one",
            )

        with self.subTest(case="swapped_reports_fail_against_current_base"):
            proc = run_step(
                event_name="pull_request",
                candidate_src=bypass_candidate,
                trusted_src=current_grader_src,
                reports=swapped_reports,
            )
            self.assertNotEqual(proc.returncode, 0)

        # (c) Valid 1:1 E2E reports pass on pull_request (both legacy and modern base) and on push.
        with self.subTest(case="valid_reports_pass_with_legacy_base"):
            proc = run_step(
                event_name="pull_request",
                candidate_src=bypass_candidate,
                trusted_src=legacy_grader_src,
                reports=valid_reports,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)

        with self.subTest(case="valid_reports_pass_with_modern_base"):
            proc = run_step(
                event_name="pull_request",
                candidate_src=bypass_candidate,
                trusted_src=current_grader_src,
                reports=valid_reports,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)

        with self.subTest(case="push_runs_head_grader_directly"):
            ok_push = run_step(
                event_name="push",
                candidate_src=current_grader_src,
                trusted_src=None,
                reports=valid_reports,
            )
            self.assertEqual(ok_push.returncode, 0, ok_push.stderr)
            swapped_push = run_step(
                event_name="push",
                candidate_src=current_grader_src,
                trusted_src=None,
                reports=swapped_reports,
            )
            self.assertNotEqual(swapped_push.returncode, 0)


if __name__ == "__main__":
    unittest.main()
