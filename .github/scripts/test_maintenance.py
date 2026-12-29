import io
import json
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

import maintenance


def write_file(root: Path, rel_path: str, content: str) -> Path:
    target = root / rel_path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    return target


def init_git_repo(root: Path) -> None:
    subprocess.run(["git", "init", "-q"], cwd=root, check=True)
    subprocess.run(["git", "config", "user.name", "Test Bot"], cwd=root, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=root, check=True)


def git_commit(root: Path, rel_path: str, content: str, subject: str) -> None:
    write_file(root, rel_path, content)
    subprocess.run(["git", "add", rel_path], cwd=root, check=True)
    subprocess.run(["git", "commit", "-q", "-m", subject], cwd=root, check=True)


class SuppressionAndBaselineTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def test_scans_all_supported_suppression_directives_and_ignores_fixtures(self) -> None:
        write_file(
            self.root,
            "apps/bot/src/sample.ts",
            "\n".join([
                "// oxlint-disable-next-line some-rule -- reason",
                "/* eslint-disable no-console */",
                "// @ts-ignore",
                "// @ts-expect-error -- narrow test",
                'const literal = "oxlint-disable @ts-ignore";',
            ]) + "\n",
        )
        write_file(self.root, "tools/qm-uploader/main.go", "package main\nfunc f() { _ = 1 //nolint:errcheck\n}\n")
        write_file(self.root, "scripts/helper.sh", "#!/bin/sh\n# shellcheck disable=SC2086\necho $1\n")
        write_file(
            self.root,
            "tools/oxlint/tiger/fixtures/example.ts",
            "// oxlint-disable-next-line fixture-only\n",
        )
        write_file(
            self.root,
            ".opencode/plugins/ignored.ts",
            "// oxlint-disable-next-line opencode-only\n",
        )
        write_file(
            self.root,
            "tools/oxlint/tiger/baseline.json",
            json.dumps({"version": 1, "rules": {"tiger-local/no-switch": {}}}),
        )

        report = maintenance.collect_suppressions(self.root)
        self.assertTrue(report.ok)
        self.assertEqual(
            [(hit.path, hit.kind) for hit in report.hits],
            [
                ("apps/bot/src/sample.ts", "oxlint-disable"),
                ("apps/bot/src/sample.ts", "eslint-disable"),
                ("apps/bot/src/sample.ts", "@ts-ignore"),
                ("apps/bot/src/sample.ts", "@ts-expect-error"),
                ("scripts/helper.sh", "shellcheck-disable"),
                ("tools/qm-uploader/main.go", "nolint"),
            ],
        )

    def test_flags_nonzero_and_stale_baseline_entries(self) -> None:
        write_file(self.root, "apps/bot/src/live.ts", "export const ok = true;\n")
        write_file(
            self.root,
            "tools/oxlint/tiger/baseline.json",
            json.dumps({
                "version": 1,
                "rules": {
                    "tiger-local/no-switch": {
                        "apps/bot/src/live.ts": 2,
                        "apps/bot/src/deleted.ts": 0,
                    },
                },
            }),
        )

        report = maintenance.collect_suppressions(self.root)
        self.assertFalse(report.ok)
        self.assertEqual(
            report.baseline_entries,
            (
                maintenance.BaselineEntry("tiger-local/no-switch", "apps/bot/src/deleted.ts", 0, True),
                maintenance.BaselineEntry("tiger-local/no-switch", "apps/bot/src/live.ts", 2, False),
            ),
        )


class HotspotDetectionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def test_detects_repeated_fix_and_revert_hotspots_from_synthetic_git_history(self) -> None:
        init_git_repo(self.root)
        git_commit(self.root, "apps/bot/src/a.ts", "export const v = 1;\n", "feat(bot): initial a")
        git_commit(self.root, "apps/bot/src/a.ts", "export const v = 2;\n", "fix(bot): handle edge case in a")
        git_commit(self.root, "apps/bot/src/a.ts", "export const v = 3;\n", 'Revert "fix(bot): handle edge case in a"')
        git_commit(self.root, "apps/bot/src/a.ts", "export const v = 4;\n", "fix(bot): re-apply a guard")
        git_commit(self.root, "apps/bot/src/b.ts", "export const b = 1;\n", "fix(bot): single fix on b")

        hotspots, scanned, error = maintenance.detect_hotspots(self.root, days=7, min_hits=2, limit=5)
        self.assertIsNone(error)
        self.assertEqual(scanned, 5)
        self.assertEqual(len(hotspots), 1)
        self.assertEqual(hotspots[0].path, "apps/bot/src/a.ts")
        self.assertEqual(hotspots[0].fix_commits, 2)
        self.assertEqual(hotspots[0].revert_commits, 1)
        self.assertEqual(hotspots[0].total_hits, 3)


class ReportAndExitCodeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        init_git_repo(self.root)
        write_file(
            self.root,
            "tools/oxlint/tiger/baseline.json",
            json.dumps({"version": 1, "rules": {"tiger-local/no-switch": {}}}),
        )
        git_commit(self.root, "apps/bot/src/index.ts", "export const x = 1;\n", "feat(bot): init")

    def test_exit_zero_and_writes_summary_when_all_checks_pass(self) -> None:
        summary_file = self.root / "summary.md"
        recorded_commands: list[tuple[str, tuple[str, ...]]] = []

        def passing_runner(name: str, command, cwd: Path) -> maintenance.CheckResult:
            recorded_commands.append((name, tuple(command)))
            return maintenance.CheckResult(name=name, ok=True, summary="ok", exit_code=0)

        with mock.patch.object(maintenance, "run_command_check", side_effect=passing_runner):
            with redirect_stdout(io.StringIO()):
                code = maintenance.main(["--repo-root", str(self.root), "--summary-file", str(summary_file)])

        self.assertEqual(code, 0)
        self.assertEqual(
            recorded_commands,
            [
                ("Garden checks", ("npm", "run", "garden:check")),
                ("Cartridge removal proofs", ("node", "--test", "apps/bot/test/cartridge-removal.test.ts")),
                ("Go vet", ("go", "-C", "tools/qm-uploader", "vet", "./...")),
            ],
        )
        summary = summary_file.read_text(encoding="utf-8")
        self.assertIn("# Daily maintenance report (PASS)", summary)
        self.assertIn("| Garden checks | PASS | ok |", summary)
        self.assertIn("| Cartridge removal proofs | PASS | ok |", summary)
        self.assertIn("| Go vet | PASS | ok |", summary)
        self.assertIn("| Baseline & allowlist | PASS | 0 non-zero counts, 0 stale entries |", summary)

    def test_exit_one_and_reports_details_when_a_check_fails(self) -> None:
        for failed_name, detail in (
            ("Garden checks", "apps/bot/src/bad.ts:1 [no-cycle] circular import"),
            ("Cartridge removal proofs", "not ok 1 - warcraftlogs cartridge removal"),
            ("Go vet", "tools/qm-uploader/main.go:10: vet error"),
        ):
            with self.subTest(failed_name=failed_name):
                summary_file = self.root / f"summary-{failed_name.lower().replace(' ', '-')}.md"

                def failing_runner(name: str, command, cwd: Path) -> maintenance.CheckResult:
                    if name == failed_name:
                        return maintenance.CheckResult(
                            name=name,
                            ok=False,
                            summary="exited with status 1",
                            details=(detail,),
                            exit_code=1,
                        )
                    return maintenance.CheckResult(name=name, ok=True, summary="ok", exit_code=0)

                with mock.patch.object(maintenance, "run_command_check", side_effect=failing_runner):
                    with redirect_stdout(io.StringIO()):
                        code = maintenance.main(["--repo-root", str(self.root), "--summary-file", str(summary_file)])

                self.assertEqual(code, 1)
                summary = summary_file.read_text(encoding="utf-8")
                self.assertIn("# Daily maintenance report (FAIL)", summary)
                self.assertIn(f"## {failed_name} failure", summary)
                self.assertIn(detail, summary)

    def test_preserves_full_failure_log_and_every_failed_check_name_when_output_exceeds_summary_cap(self) -> None:
        summary_file = self.root / "summary-long-failure.md"
        long_lines = ["[FAIL] docs (12ms)"] + [f"  detail line {idx}" for idx in range(1, 29)] + [
            "[FAIL] public-hygiene (8ms)",
            "  leaked token",
        ]
        long_output = "\n".join(long_lines) + "\n"

        real_run_command_check = maintenance.run_command_check

        def long_failing_runner(name: str, command, cwd: Path) -> maintenance.CheckResult:
            if name == "Garden checks":
                return real_run_command_check(
                    name,
                    [sys.executable, "-c", f"import sys; sys.stdout.write({long_output!r}); sys.exit(1)"],
                    cwd,
                )
            return maintenance.CheckResult(name=name, ok=True, summary="ok", exit_code=0)

        captured_stdout = io.StringIO()
        with mock.patch.object(maintenance, "run_command_check", side_effect=long_failing_runner):
            with redirect_stdout(captured_stdout):
                code = maintenance.main(["--repo-root", str(self.root), "--summary-file", str(summary_file)])

        self.assertEqual(code, 1)
        job_log = captured_stdout.getvalue()
        self.assertIn("=== Garden checks full output ===", job_log)
        self.assertIn("  detail line 28", job_log)
        self.assertIn("[FAIL] public-hygiene (8ms)", job_log)
        self.assertIn("  leaked token", job_log)

        summary = summary_file.read_text(encoding="utf-8")
        self.assertIn("[FAIL] docs (12ms)", summary)
        self.assertIn("[FAIL] public-hygiene (8ms)", summary)
        self.assertIn("additional diagnostic line(s) omitted", summary)

    def test_exit_one_when_baseline_has_debt(self) -> None:
        summary_file = self.root / "summary-baseline.md"
        write_file(
            self.root,
            "tools/oxlint/tiger/baseline.json",
            json.dumps({"version": 1, "rules": {"tiger-local/no-switch": {"apps/bot/src/index.ts": 1}}}),
        )

        def passing_runner(name: str, command, cwd: Path) -> maintenance.CheckResult:
            return maintenance.CheckResult(name=name, ok=True, summary="ok", exit_code=0)

        with mock.patch.object(maintenance, "run_command_check", side_effect=passing_runner):
            with redirect_stdout(io.StringIO()):
                code = maintenance.main(["--repo-root", str(self.root), "--summary-file", str(summary_file)])

        self.assertEqual(code, 1)
        summary = summary_file.read_text(encoding="utf-8")
        self.assertIn("# Daily maintenance report (FAIL)", summary)
        self.assertIn("## Baseline & allowlist findings", summary)
        self.assertIn("count=1", summary)

    def test_maintenance_workflow_replaces_garden_workflow_with_caches(self) -> None:
        repo_root = Path(__file__).resolve().parents[2]
        self.assertFalse((repo_root / ".github/workflows/garden.yml").exists())
        workflow = (repo_root / ".github/workflows/maintenance.yml").read_text(encoding="utf-8")
        self.assertIn("actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9", workflow)
        self.assertIn("tools/coherence/node_modules", workflow)
        self.assertIn("python3 -I .github/scripts/maintenance.py", workflow)

    def test_script_runs_under_python_isolated_mode(self) -> None:
        script = Path(__file__).with_name("maintenance.py")
        completed = subprocess.run(
            [sys.executable, "-I", str(script), "--help"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(completed.returncode, 0)
        self.assertIn("--summary-file", completed.stdout)


if __name__ == "__main__":
    unittest.main()
