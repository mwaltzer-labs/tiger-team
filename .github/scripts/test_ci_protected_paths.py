import unittest

import ci_protected_paths


class ProtectedPathsRegressionTests(unittest.TestCase):
    def test_lifecycle_table_coverage_test_is_a_protected_path(self):
        path = "apps/bot/test/lifecycle-table-coverage.test.ts"
        self.assertTrue(ci_protected_paths.is_protected_path(path))

    def test_in_place_modification_of_lifecycle_table_coverage_test_is_flagged(self):
        path = "apps/bot/test/lifecycle-table-coverage.test.ts"
        head_sha = "a" * 40
        report = ci_protected_paths.evaluate([ci_protected_paths.DiffEntry("M", path)], head_sha=head_sha)
        self.assertTrue(report.flagged)
        self.assertEqual(report.protected_paths, (path,))
        self.assertEqual(report.deleted_tests, ())
        self.assertIn("check", report.required_switches)

        skip_violations = ci_protected_paths.policy_violations(report, {"check": "false"})
        self.assertTrue(any("'check'" in item for item in skip_violations))

        approval_violations = ci_protected_paths.policy_violations(report, {"check": "true"}, require_approval=True)
        self.assertTrue(any("SHA-bound approval" in item for item in approval_violations))

        approved_report = ci_protected_paths.evaluate(
            [ci_protected_paths.DiffEntry("M", path)],
            head_sha=head_sha,
            labels=[f"protected-approved:{head_sha[:12]}"],
        )
        self.assertEqual(
            ci_protected_paths.policy_violations(approved_report, {"check": "true"}, require_approval=True),
            [],
        )

    def test_public_hygiene_gate_and_tests_are_protected_paths(self):
        for path in ("scripts/public-hygiene.ts", "scripts/public-hygiene.test.ts"):
            self.assertTrue(ci_protected_paths.is_protected_path(path))
            head_sha = "c" * 40
            report = ci_protected_paths.evaluate([ci_protected_paths.DiffEntry("M", path)], head_sha=head_sha)
            self.assertTrue(report.flagged)
            self.assertEqual(report.protected_paths, (path,))
            self.assertIn("check", report.required_switches)

    def test_counted_node_test_runner_is_a_protected_ci_control_path(self):
        path = ".github/scripts/run-counted-node-test.mjs"
        self.assertTrue(ci_protected_paths.is_protected_path(path))
        report = ci_protected_paths.evaluate([ci_protected_paths.DiffEntry("M", path)], head_sha="d" * 40)
        self.assertTrue(report.flagged)
        self.assertEqual(report.protected_paths, (path,))
        self.assertEqual(report.required_switches, ("check", "addon", "nix"))

    def test_ordinary_test_modification_remains_unflagged(self):
        report = ci_protected_paths.evaluate(
            [ci_protected_paths.DiffEntry("M", "apps/bot/test/example.test.ts")],
            head_sha="b" * 40,
        )
        self.assertFalse(report.flagged)
        self.assertEqual(report.protected_paths, ())


if __name__ == "__main__":
    unittest.main()
