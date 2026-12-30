import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest import mock

import ci_protected_paths
import ci_reuse
import ci_shards
from ci_check import E2E_SHARDS, JOBS, evaluate_judge, problems, scope_contract_errors

SCRIPTS = Path(__file__).resolve().parent
ROOT = SCRIPTS.parents[1]
WORKFLOW = (ROOT / ".github/workflows/ci.yml").read_text()


def needs(results=None, **scope):
    switches = {
        "check": "true",
        "verify": "true",
        "addon": "true",
        "uploader_build": "true",
        "e2e": "true",
        "e2e_shards": json.dumps(list(E2E_SHARDS), separators=(",", ":")),
        "e2e_mentions": "true",
        "e2e_guild": "true",
        "e2e_apply": "true",
        "e2e_adoption": "true",
        "nix": "true",
        "models": "true",
        "uploader_macos": "true",
        **scope,
    }
    if "verify" not in scope and "check" in scope:
        switches["verify"] = switches["check"]
    if "e2e_shards" not in scope and switches["e2e"] == "false":
        switches["e2e_shards"] = "[]"
        for shard in E2E_SHARDS:
            switches.setdefault(f"e2e_{shard}", "false")
            if f"e2e_{shard}" not in scope:
                switches[f"e2e_{shard}"] = "false"
    done = {job: {"result": "success"} for job in JOBS}
    done["design"]["outputs"] = switches
    for name, switch in JOBS.items():
        if switch and switches[switch] == "false":
            done[name]["result"] = "skipped"
    for name, result in (results or {}).items():
        done[name]["result"] = result
    return done


class CheckTableTests(unittest.TestCase):
    def test_a_full_run_that_passed_passes(self):
        self.assertEqual(problems(needs()), [])
        self.assertEqual(scope_contract_errors(needs()), [])

    def test_a_docs_only_run_passes(self):
        done = needs(
            check="false",
            addon="false",
            uploader_build="false",
            e2e="false",
            nix="false",
            models="false",
            uploader_macos="false",
        )
        self.assertEqual(problems(done), [])
        self.assertEqual(scope_contract_errors(done), [])

    def test_each_job_fails_the_check_on_each_bad_result(self):
        for job in JOBS:
            for result in ("failure", "cancelled", "skipped", ""):
                with self.subTest(job=job, result=result):
                    self.assertEqual(problems(needs({job: result})), [job])

    def test_a_missing_job_fails_the_check(self):
        for job in JOBS:
            with self.subTest(job=job):
                done = needs()
                done.pop(job)
                self.assertIn(job, problems(done))

    def test_a_job_that_the_scope_skips_must_be_skipped(self):
        self.assertEqual(problems(needs(addon="false")), [])
        self.assertEqual(problems(needs({"addon": "success"}, addon="false")), ["addon"])
        self.assertEqual(problems(needs({"nix": "failure"}, nix="false")), ["nix"])
        self.assertEqual(problems(needs(uploader_build="false")), [])
        self.assertEqual(problems(needs({"build-uploader": "success"}, uploader_build="false")), ["build-uploader"])
        self.assertEqual(problems(needs({"build-uploader": "skipped"}, uploader_build="true")), ["build-uploader"])

    def test_the_macos_uploader_job_follows_its_own_scope(self):
        self.assertEqual(problems(needs({"uploader-macos": "failure"})), ["uploader-macos"])
        self.assertEqual(problems(needs({"uploader-macos": "skipped"})), ["uploader-macos"])
        self.assertEqual(problems(needs({"uploader-macos": "skipped"}, uploader_macos="false")), [])
        self.assertEqual(problems(needs({"uploader-macos": "success"}, uploader_macos="false")), ["uploader-macos"])
        self.assertEqual(problems(needs(addon="false")), [])

    def test_a_missing_scope_means_every_job_must_run(self):
        done = needs({"design": "failure"})
        done["design"]["outputs"] = {}
        done["lint"]["result"] = "skipped"
        self.assertEqual(problems(done), ["design", "lint"])

    def test_docs_must_pass_even_for_a_docs_only_run(self):
        done = needs({"docs": "failure"}, check="false", addon="false", uploader_build="false", e2e="false", nix="false")
        self.assertEqual(problems(done), ["docs"])

    def test_a_run_without_the_stage_passes_only_with_the_stage_skipped(self):
        self.assertEqual(problems(needs({"e2e": "skipped"}, e2e="false")), [])
        self.assertEqual(problems(needs({"e2e": "failure"}, e2e="false")), ["e2e"])
        self.assertEqual(problems(needs({"e2e": "success"}, e2e="false")), ["e2e"])

    def test_a_normal_run_fails_the_check_when_the_stage_fails_or_is_skipped(self):
        self.assertEqual(problems(needs({"e2e": "failure"})), ["e2e"])
        self.assertEqual(problems(needs({"e2e": "skipped"})), ["e2e"])
        self.assertEqual(problems(needs({"e2e": "cancelled"})), ["e2e"])

    def test_one_failure_does_not_hide_another(self):
        self.assertEqual(problems(needs({"e2e": "failure", "verify": "skipped"})), ["verify", "e2e"])

    def test_e2e_scope_contract_rejects_empty_mismatched_and_unknown_shards(self):
        empty_when_enabled = needs(e2e="true", e2e_shards="[]", e2e_mentions="false", e2e_guild="false", e2e_apply="false", e2e_adoption="false")
        self.assertTrue(scope_contract_errors(empty_when_enabled))

        nonempty_when_disabled = needs(e2e="false", e2e_shards='["apply"]', e2e_apply="true")
        self.assertTrue(scope_contract_errors(nonempty_when_disabled))

        mismatch = needs(e2e="true", e2e_shards='["apply"]', e2e_mentions="true", e2e_guild="false", e2e_apply="true", e2e_adoption="false")
        self.assertTrue(scope_contract_errors(mismatch))

        unknown = needs(e2e="true", e2e_shards='["bogus"]')
        self.assertTrue(scope_contract_errors(unknown))

        invalid_json = needs(e2e="true", e2e_shards="{not-json")
        self.assertTrue(scope_contract_errors(invalid_json))

        pr_verify_skip = needs(check="true", verify="false")
        self.assertTrue(scope_contract_errors(pr_verify_skip, event_name="pull_request"))
        self.assertEqual(scope_contract_errors(pr_verify_skip, event_name="push"), [])

    def test_e2e_scope_contract_rejects_incomplete_e2e_metadata(self):
        for e2e_flag in ("false", "true"):
            shard_switches = {f"e2e_{shard}": e2e_flag for shard in E2E_SHARDS}
            for bad_shards in ("", "null", "{}", "123", '"apply"'):
                with self.subTest(e2e=e2e_flag, e2e_shards=bad_shards):
                    done = needs(e2e=e2e_flag, e2e_shards=bad_shards, **shard_switches)
                    self.assertTrue(
                        scope_contract_errors(done),
                        f"expected error for e2e={e2e_flag} e2e_shards={bad_shards!r}",
                    )
            with self.subTest(e2e=e2e_flag, e2e_shards="missing"):
                done = needs(e2e=e2e_flag)
                done["design"]["outputs"].pop("e2e_shards")
                self.assertTrue(
                    scope_contract_errors(done),
                    f"expected error for e2e={e2e_flag} missing e2e_shards",
                )
            for shard in E2E_SHARDS:
                key = f"e2e_{shard}"
                with self.subTest(e2e=e2e_flag, missing_switch=key):
                    done = needs(e2e=e2e_flag)
                    done["design"]["outputs"].pop(key)
                    self.assertTrue(
                        scope_contract_errors(done),
                        f"expected error when {key} is missing with e2e={e2e_flag}",
                    )
                for bad_value in ("", "yes"):
                    with self.subTest(e2e=e2e_flag, switch=key, value=bad_value):
                        done = needs(e2e=e2e_flag, **{key: bad_value})
                        self.assertTrue(
                            scope_contract_errors(done),
                            f"expected error when {key}={bad_value!r} with e2e={e2e_flag}",
                        )


class CommandLineTests(unittest.TestCase):
    def run_check(self, done):
        env = {**os.environ, "NEEDS": json.dumps(done)}
        return subprocess.run([sys.executable, "-I", str(SCRIPTS / "ci_check.py")], env=env,
                              capture_output=True, text=True)

    def test_exit_status_follows_the_table_and_scope_contract(self):
        self.assertEqual(self.run_check(needs()).returncode, 0)
        failed = self.run_check(needs({"verify": "skipped"}))
        self.assertEqual(failed.returncode, 1)
        self.assertIn("verify", failed.stderr)

        uploader_skip = self.run_check(needs({"build-uploader": "skipped"}))
        self.assertEqual(uploader_skip.returncode, 1)
        self.assertIn("build-uploader", uploader_skip.stderr)

        empty_e2e = self.run_check(needs(e2e="true", e2e_shards="[]", e2e_mentions="false", e2e_guild="false", e2e_apply="false", e2e_adoption="false"))
        self.assertEqual(empty_e2e.returncode, 1)
        self.assertIn("e2e_shards is empty", empty_e2e.stderr)

        all_false_shards = {f"e2e_{shard}": "false" for shard in E2E_SHARDS}
        for label, done in (
            ("empty e2e_shards", needs(e2e="false", e2e_shards="", **all_false_shards)),
            ("null e2e_shards", needs(e2e="false", e2e_shards="null", **all_false_shards)),
            ("missing e2e_apply", (lambda d: (d["design"]["outputs"].pop("e2e_apply"), d)[1])(needs(e2e="false"))),
            ("missing e2e_guild when enabled", (lambda d: (d["design"]["outputs"].pop("e2e_guild"), d)[1])(needs(e2e="true"))),
        ):
            with self.subTest(case=label):
                proc = self.run_check(done)
                self.assertEqual(proc.returncode, 1, f"{label} unexpectedly passed: {proc.stdout}")


def job_text(name):
    start = WORKFLOW.index(f"\n  {name}:\n")
    end = re.search(r"\n  [\w-]+:\n", WORKFLOW[start + 1:])
    return WORKFLOW[start:] if end is None else WORKFLOW[start:start + 1 + end.start()]


class WorkflowTests(unittest.TestCase):
    def test_check_waits_for_every_job_in_the_table(self):
        needed = job_text("check").split("needs:", 1)[1].split("\n", 1)[0]
        self.assertEqual(set(needed.strip(" []").split(", ")), set(JOBS))
        for job in JOBS:
            self.assertIn(f"\n  {job}:\n", WORKFLOW)

    def test_the_macos_uploader_job_runs_the_pinned_go_tests_on_the_hosted_runner(self):
        macos = job_text("uploader-macos")
        self.assertIn("\n    needs: design\n", macos)
        self.assertIn("if: needs.design.outputs.uploader_macos == 'true'", macos)
        self.assertIn("runs-on: macos-15", macos)
        self.assertIn("persist-credentials: false", macos)
        self.assertIn("sh .github/scripts/install-go.sh", macos)
        self.assertIn("go -C tools/qm-uploader vet ./...", macos)
        self.assertIn("go -C tools/qm-uploader test ./...", macos)
        self.assertNotIn("secrets.", macos)

    def test_the_uploader_build_job_is_scoped_independently_of_check(self):
        uploader = job_text("build-uploader")
        self.assertIn("\n    needs: design\n", uploader)
        self.assertIn("if: needs.design.outputs.uploader_build == 'true'", uploader)
        self.assertIn("go -C tools/qm-uploader vet ./...", uploader)
        self.assertIn("go -C tools/qm-uploader test ./...", uploader)
        self.assertIn('sh addon/build-downloads.sh "$RUNNER_TEMP/downloads"', uploader)

    def test_the_go_installer_pins_a_checksum_for_each_platform(self):
        script = (SCRIPTS / "install-go.sh").read_text()
        self.assertIn("1.27.4", script)
        for platform in ("linux-amd64", "darwin-arm64"):
            self.assertRegex(script, rf"platform={platform}\n\s+sha256=[0-9a-f]{{64}}")
        self.assertIn("shasum -a 256 -c", script)
        self.assertIn("GOTOOLCHAIN=local", script)

    def test_a_push_is_scoped_and_linted_against_the_last_deployment(self):
        design = job_text("design")
        self.assertIn("mode+=(--push)", design)
        self.assertIn("python3 .github/scripts/last_deployed.py", design)
        self.assertIn("deployments: read", design)
        self.assertIn("steps.deployed.outputs.sha", design)
        lint = job_text("lint")
        self.assertIn("PUSH_BEFORE_SHA: ${{ needs.design.outputs.deployed }}", lint)
        self.assertNotIn("github.event.before", WORKFLOW)

    def test_dependabot_and_fork_pull_requests_skip_the_stage_job(self):
        design = job_text("design")
        self.assertIn("github.actor == 'dependabot[bot]'", design)
        self.assertIn("github.event.pull_request.user.login == 'dependabot[bot]'", design)
        self.assertIn("github.event.pull_request.head.repo.full_name != github.repository", design)
        self.assertIn("mode+=(--no-stage)", design)

    def test_the_stage_job_uses_dynamic_shard_matrix_and_uploads_reports(self):
        e2e = job_text("e2e")
        self.assertIn("\n    if: needs.design.outputs.e2e == 'true'\n", e2e)
        self.assertIn("shard: ${{ fromJSON(needs.design.outputs.e2e_shards) }}", e2e)
        self.assertNotIn("secrets.", e2e.split("\n    steps:", 1)[0])
        self.assertIn("e2e-shard-${{ matrix.shard }}", e2e)
        design = job_text("design")
        self.assertIn("e2e: ${{ steps.resolve.outputs.e2e }}", design)
        self.assertIn("e2e_shards: ${{ steps.resolve.outputs.e2e_shards }}", design)

    def test_the_models_job_runs_only_when_the_scope_asks_for_it(self):
        self.assertIn("\n    if: needs.design.outputs.models == 'true'\n", job_text("models"))
        self.assertIn("models: ${{ steps.reuse.outputs.models || steps.scope.outputs.models }}", job_text("design"))
        self.assertEqual(problems(needs(models="false")), [])
        self.assertEqual(problems(needs({"models": "failure"})), ["models"])

    def test_the_docs_job_runs_every_script_test(self):
        self.assertIn("run node --test scripts/*.test.ts", job_text("docs"))

    def test_verify_is_a_blocking_nix_job_with_explicit_addon_and_uploader_scope(self):
        verify = job_text("verify")
        self.assertIn("if: needs.design.outputs.verify == 'true'", verify)
        self.assertIn("ubuntu-24.04", verify)
        self.assertIn("nix develop --command npm run setup", verify)
        self.assertIn("flags=(--jobs 2 --skip-covered)", verify)
        self.assertIn('verify/run.sh "${flags[@]}" "${families[@]}"', verify)
        self.assertIn("VERIFY_ADDON_SCOPE: ${{ needs.design.outputs.verify_addon_scope }}", verify)
        self.assertIn("VERIFY_UPLOADER_SCOPE: ${{ needs.design.outputs.verify_uploader_scope }}", verify)
        self.assertIn("--skip-addon-scope", verify)
        self.assertIn("--skip-uploader-scope", verify)
        self.assertIn("--uploader-job", verify)
        self.assertIn("select-families", verify)
        self.assertIn("--report", verify)
        self.assertIn("--shard", verify)
        self.assertIn("actions/upload-artifact@", verify)
        self.assertIn("verify-shard-${{ matrix.shard }}", verify)
        self.assertIn("verify/*.verify.json", verify)
        self.assertNotIn("continue-on-error", verify)

    def test_check_downloads_and_grades_verify_and_e2e_shard_reports(self):
        check = job_text("check")
        self.assertIn("actions/download-artifact@", check)
        self.assertIn("pattern: verify-shard-*", check)
        self.assertIn("pattern: e2e-shard-*", check)
        self.assertIn("--allow-covered-skips", check)
        self.assertIn('--expected-sha "$HEAD_SHA"', check)
        self.assertIn("../.trusted-judge/.github/scripts/ci_shards.py", check)
        self.assertIn(".github/scripts/ci_shards.py", check)
        self.assertIn("E2E_SHARDS_JSON: ${{ needs.design.outputs.e2e_shards }}", check)

    def test_the_verify_shards_cover_exact_expected_families_in_full_and_scoped_modes(self):
        verify = job_text("verify")
        shards = json.loads(re.search(r"shard: (\[.+\])", verify).group(1))
        self.assertEqual(shards, list(range(len(shards))))
        self.assertIn("SHARD: ${{ matrix.shard }}", verify)
        self.assertIn("SHARDS: ${{ strategy.job-total }}", verify)
        select = textwrap.dedent(verify[verify.index("          families=()"):verify.index("          status=0")])
        all_specs = sorted(path.name.removesuffix(".verify.json") for path in (ROOT / "verify").glob("*.verify.json"))

        # Full mode (addon=job, uploader=job): every family covered once, heavy families split.
        chosen_full = []
        for shard in shards:
            env = {
                **os.environ,
                "SHARD": str(shard),
                "SHARDS": str(len(shards)),
                "VERIFY_ADDON_SCOPE": "job",
                "VERIFY_UPLOADER_SCOPE": "job",
            }
            done = subprocess.run(["bash", "-euc", select + 'printf "%s\\n" "${families[@]}"'], cwd=ROOT, env=env, check=True, capture_output=True, text=True)
            families = done.stdout.split()
            chosen_full += families
            heavy = {"quartermaster-qa", "quartermaster-performance", "addon-crafts"}
            self.assertEqual(len(heavy.intersection(families)), 1, families)
        self.assertEqual(sorted(chosen_full), all_specs)

        # Scoped mode (CSS/site/bot PR: addon=skip, uploader=skip): addon-only families excluded,
        # bot-side families (including addon-report) preserved, zero addon/check.sh or Lua/Go checks.
        chosen_scoped = []
        for shard in shards:
            env = {
                **os.environ,
                "SHARD": str(shard),
                "SHARDS": str(len(shards)),
                "VERIFY_ADDON_SCOPE": "skip",
                "VERIFY_UPLOADER_SCOPE": "skip",
            }
            done = subprocess.run(["bash", "-euc", select + 'printf "%s\\n" "${families[@]}"'], cwd=ROOT, env=env, check=True, capture_output=True, text=True)
            families = done.stdout.split()
            chosen_scoped += families
            plan = subprocess.run(
                ["bash", "verify/run.sh", "--dry-run", "--skip-covered", "--skip-addon-scope", "--skip-uploader-scope", *families],
                cwd=ROOT, check=True, capture_output=True, text=True,
            )
            kept = [line for line in plan.stdout.splitlines() if line.startswith("Check:")]
            for forbidden in ("addon/check.sh", "lua addon/test/", "luac -p addon/", "luacheck ", "go -C tools/qm-uploader", "go test -C tools/qm-uploader"):
                self.assertFalse(any(forbidden in line for line in kept), f"unexpected {forbidden!r} in scoped verify shard {shard}: {kept}")
        expected_scoped = sorted(ci_shards.select_verify_families(all_specs, include_addon_only=False))
        self.assertEqual(sorted(chosen_scoped), expected_scoped)
        self.assertIn("addon-report", chosen_scoped)
        self.assertIn("events", chosen_scoped)

    def test_the_nightly_run_runs_every_verify_check_and_fails_the_run(self):
        nightly = (ROOT / ".github/workflows/quartermaster-qa.yml").read_text()
        job = nightly[nightly.index("\n  verify:\n"):]
        self.assertIn("schedule:", nightly)
        self.assertIn("runs-on: ubuntu-24.04", job)
        self.assertIn('verify/run.sh --jobs 2 "${families[@]}"', job)
        self.assertNotIn("--skip-covered", job)
        self.assertNotIn("continue-on-error", job)

    def test_every_job_that_the_verify_skip_relies_on_still_runs_the_command(self):
        runs = {
            "lint": ("npm run lint -- --base-ref", "python3 -m unittest discover -s .github/scripts"),
            "typecheck": ("npm run typecheck", "npm run typecheck --workspace @tiger/site", "npm run typecheck --workspace @tiger/agent"),
            "test": ("npm test", "npm run test:effect", "npm run test:tear", "npm run check:specs", "npm test --workspace @tiger/agent", "npm test --workspace @tiger/site"),
            "models": ("bash verify/run.sh lifecycle-models",),
            "build": ("npm run build", "npm run build:site", "sh tools/coherence/check.sh"),
            "build-uploader": ("go -C tools/qm-uploader vet ./...", "go -C tools/qm-uploader test ./..."),
            "addon": ("sh addon/check.sh",),
            "docs": ("npm run check:docs",),
        }
        for job, commands in runs.items():
            for command in commands:
                self.assertIn(command, job_text(job), f"{job} no longer runs {command}")

    def test_the_unit_test_shards_cover_every_file(self):
        test = job_text("test")
        parts = re.search(r"part: \[(.+)\]", test).group(1).replace('"', "").split(", ")
        shards = [part for part in parts if part != "rest"]
        self.assertEqual(shards, [f"{index}/{len(shards)}" for index in range(1, len(shards) + 1)])
        self.assertIn("rest", parts)
        self.assertIn("TEST_SHARD: ${{ matrix.part }}", test)
        self.assertIn("${TEST_SHARD:+--test-shard=$TEST_SHARD}", json.loads((ROOT / "package.json").read_text())["scripts"]["test"])

    def test_check_runs_the_table_script_and_passes_the_scope_on(self):
        check = job_text("check")
        design = job_text("design")
        self.assertIn("ref: ${{ github.event.pull_request.base.sha }}", check)
        self.assertIn("path: .trusted-judge", check)
        self.assertIn("sparse-checkout: .github/scripts", check)
        self.assertIn("python3 -I ../.trusted-judge/.github/scripts/ci_check.py", check)
        self.assertIn("python3 -I .github/scripts/ci_check.py", check)
        self.assertIn("ref: ${{ github.event.pull_request.base.sha }}", design)
        self.assertIn("path: .trusted-judge", design)
        self.assertIn('scope_script="../.trusted-judge/.github/scripts/ci_scope.py"', design)
        self.assertIn("\n      deploy: ${{ needs.design.outputs.deploy }}\n", check)
        self.assertIn("\n      deploy: ${{ steps.scope.outputs.check }}\n", design, "a reused check must not stop the deploy")

    def test_workflow_guards_build_uploader_result_even_against_legacy_base_judge(self):
        check = job_text("check")
        marker = "      - name: Require build-uploader to match uploader_build scope\n"
        self.assertIn(marker, check)
        step = check.split(marker, 1)[1].split("\n      - name: ", 1)[0]
        self.assertNotIn("\n        if:", step)
        self.assertNotIn("continue-on-error:", step)
        self.assertIn("UPLOADER_BUILD: ${{ needs.design.outputs.uploader_build }}", step)
        self.assertIn("UPLOADER_RESULT: ${{ needs.build-uploader.result }}", step)
        self.assertIn("\n        run: |\n", step)
        script = textwrap.dedent(step.split("\n        run: |\n", 1)[1])

        # Prove the legacy base judge (whose JOBS lacks build-uploader) passes on bad build-uploader results.
        legacy_jobs = {k: v for k, v in JOBS.items() if k != "build-uploader"}
        with tempfile.TemporaryDirectory() as tmp:
            legacy_judge = Path(tmp) / "ci_check.py"
            legacy_judge.write_text(
                "import json, os, sys\n"
                f"JOBS = {legacy_jobs!r}\n"
                "needs = json.loads(os.environ['NEEDS'])\n"
                "scope = needs.get('design', {}).get('outputs', {})\n"
                "bad = [j for j, s in JOBS.items() if (needs.get(j, {}).get('result') or 'missing') != ('skipped' if s and scope.get(s) == 'false' else 'success')]\n"
                "if bad: sys.exit(1)\n",
                encoding="utf-8",
            )
            for bad_result in ("failure", "skipped", "cancelled", ""):
                done = needs({"build-uploader": bad_result}, uploader_build="true")
                if bad_result == "":
                    done.pop("build-uploader")
                legacy_run = subprocess.run(
                    [sys.executable, "-I", str(legacy_judge)],
                    env={**os.environ, "NEEDS": json.dumps(done)},
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(legacy_run.returncode, 0, "legacy base judge unexpectedly caught build-uploader")

        # Execute the real workflow guard script across every valid and invalid state.
        def run_guard(uploader_build, uploader_result):
            env = {**os.environ, "UPLOADER_BUILD": uploader_build, "UPLOADER_RESULT": uploader_result}
            return subprocess.run(["bash", "-c", script], env=env, capture_output=True, text=True)

        self.assertEqual(run_guard("true", "success").returncode, 0)
        for bad_result in ("failure", "skipped", "cancelled", ""):
            with self.subTest(uploader_build="true", uploader_result=bad_result):
                proc = run_guard("true", bad_result)
                self.assertNotEqual(proc.returncode, 0, f"expected failure for uploader_build=true result={bad_result!r}")

        self.assertEqual(run_guard("false", "skipped").returncode, 0)
        for bad_result in ("success", "failure", "cancelled", ""):
            with self.subTest(uploader_build="false", uploader_result=bad_result):
                proc = run_guard("false", bad_result)
                self.assertNotEqual(proc.returncode, 0, f"expected failure for uploader_build=false result={bad_result!r}")

        for bad_scope in ("", "invalid"):
            for res in ("success", "skipped"):
                with self.subTest(uploader_build=bad_scope, uploader_result=res):
                    proc = run_guard(bad_scope, res)
                    self.assertNotEqual(proc.returncode, 0, f"expected fail-closed error for uploader_build={bad_scope!r}")

    def test_deploy_needs_only_the_check(self):
        deploy = job_text("deploy")
        self.assertIn("\n    needs: check\n", deploy)
        self.assertIn("\n    if: ${{ !cancelled() && ", deploy, "a skipped job before the check must not skip the deploy")
        self.assertIn("needs.check.result == 'success'", deploy)
        self.assertIn("needs.check.outputs.deploy == 'true'", deploy)
        self.assertNotIn("needs.design", deploy)
        self.assertNotIn("needs.e2e", deploy)

    def test_workflows_and_actionlint_have_zero_blacksmith_references(self):
        workflows = sorted((ROOT / ".github/workflows").glob("*.yml"))
        self.assertEqual(
            [path.name for path in workflows],
            ["ci.yml", "deploy.yml", "maintenance.yml", "quartermaster-qa.yml"],
        )
        pinned_checkout = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1"
        for path in (*workflows, ROOT / ".github/actionlint.yaml"):
            text = path.read_text(encoding="utf-8")
            lowered = text.lower()
            with self.subTest(path=path.name):
                self.assertNotIn("blacksmith", lowered, f"blacksmith reference remains in {path.name}")
                self.assertNotIn("useblacksmith", lowered, f"useblacksmith reference remains in {path.name}")
        for path in workflows:
            text = path.read_text(encoding="utf-8")
            runners = re.findall(r"^\s+runs-on:\s*(\S+)\s*$", text, flags=re.MULTILINE)
            self.assertTrue(runners, f"expected runs-on entries in {path.name}")
            for runner in runners:
                self.assertIn(runner, {"ubuntu-24.04", "macos-15"}, f"unexpected runner {runner!r} in {path.name}")
            checkouts = re.findall(r"uses:\s*(\S*checkout@\S+)", text)
            self.assertTrue(checkouts, f"expected checkout steps in {path.name}")
            for checkout in checkouts:
                self.assertEqual(checkout, pinned_checkout, f"unexpected checkout pin {checkout!r} in {path.name}")

    def test_ci_triggers_on_ready_for_review_and_skips_draft_pull_requests(self):
        header = WORKFLOW.split("\njobs:\n", 1)[0]
        match = re.search(r"pull_request:\s*\n\s+types:\s*\[([^\]]+)\]", header)
        self.assertIsNotNone(match, "ci.yml pull_request trigger must declare explicit activity types")
        pr_types = {item.strip() for item in match.group(1).split(",") if item.strip()}
        self.assertEqual(pr_types, {"opened", "synchronize", "reopened", "ready_for_review"})

        # Every job between design and check must depend on design without a status-check override,
        # so skipping design on a Draft PR skips every downstream job automatically.
        for job in JOBS:
            if job == "design":
                continue
            block = job_text(job)
            job_head = block.split("\n    steps:", 1)[0]
            with self.subTest(downstream_job=job):
                self.assertIn("\n    needs: design\n", job_head)
                for override in ("always()", "failure()", "cancelled()"):
                    self.assertNotIn(override, job_head)

        def extract_if(name):
            head = job_text(name).split("\n    steps:", 1)[0]
            found = re.search(r"^    if:\s*(.+)$", head, flags=re.MULTILINE)
            return found.group(1).strip() if found else None

        def eval_gha_if(expr, ctx, needs_ok=True, cancelled=False):
            if expr is None:
                return needs_ok and not cancelled
            text = expr.strip()
            if text.startswith("${{") and text.endswith("}}"):
                text = text[3:-2].strip()
            tokens = re.findall(r"\|\||&&|==|!=|[()!]|'[^']*'|[A-Za-z_][\w.-]*", text)
            pos = 0
            saw_status_fn = False

            def peek():
                return tokens[pos] if pos < len(tokens) else None

            def take(expected=None):
                nonlocal pos
                tok = peek()
                if expected is not None and tok != expected:
                    raise AssertionError(f"expected {expected!r}, got {tok!r} in {expr!r}")
                pos += 1
                return tok

            def lookup(path):
                cur = ctx
                for part in path.split("."):
                    cur = cur.get(part) if isinstance(cur, dict) else None
                return cur

            def parse_or():
                left = parse_and()
                while peek() == "||":
                    take("||")
                    right = parse_and()
                    left = bool(left) or bool(right)
                return left

            def parse_and():
                left = parse_not()
                while peek() == "&&":
                    take("&&")
                    right = parse_not()
                    left = bool(left) and bool(right)
                return left

            def parse_not():
                if peek() == "!":
                    take("!")
                    return not bool(parse_not())
                return parse_cmp()

            def parse_cmp():
                left = parse_atom()
                if peek() in ("==", "!="):
                    op = take()
                    right = parse_atom()
                    return (left == right) if op == "==" else (left != right)
                return left

            def parse_atom():
                nonlocal saw_status_fn
                tok = peek()
                if tok == "(":
                    take("(")
                    val = parse_or()
                    take(")")
                    return val
                if tok is None:
                    raise AssertionError(f"unexpected end of expression: {expr!r}")
                take()
                if tok.startswith("'") and tok.endswith("'"):
                    return tok[1:-1]
                if tok == "true":
                    return True
                if tok == "false":
                    return False
                if peek() == "(":
                    take("(")
                    take(")")
                    if tok == "cancelled":
                        saw_status_fn = True
                        return cancelled
                    if tok == "always":
                        saw_status_fn = True
                        return True
                    if tok == "success":
                        saw_status_fn = True
                        return needs_ok and not cancelled
                    if tok == "failure":
                        saw_status_fn = True
                        return (not needs_ok) and not cancelled
                    raise AssertionError(f"unsupported function {tok}() in {expr!r}")
                return lookup(tok)

            result = bool(parse_or())
            self.assertEqual(pos, len(tokens), f"unparsed tokens in {expr!r}: {tokens[pos:]}")
            if not saw_status_fn:
                result = needs_ok and not cancelled and result
            return result

        design_if = extract_if("design")
        check_if = extract_if("check")
        deploy_if = extract_if("deploy")
        self.assertIsNotNone(design_if, "design job must gate Draft PRs")
        self.assertIsNotNone(check_if, "check job must gate Draft PRs")

        # Draft PR: zero jobs run (design, check, and deploy all skip).
        draft_ctx = {"github": {"event_name": "pull_request", "event": {"pull_request": {"draft": True}}}}
        self.assertFalse(eval_gha_if(design_if, draft_ctx))
        self.assertFalse(eval_gha_if(check_if, draft_ctx, needs_ok=False))
        self.assertFalse(eval_gha_if(deploy_if, {**draft_ctx, "needs": {"check": {"result": "skipped", "outputs": {"deploy": ""}}}}, needs_ok=False))

        # Non-draft PR (including ready_for_review): design and check run, and deliberate job failures still fail check.
        ready_ctx = {"github": {"event_name": "pull_request", "event": {"pull_request": {"draft": False}}}}
        self.assertTrue(eval_gha_if(design_if, ready_ctx))
        self.assertTrue(eval_gha_if(check_if, ready_ctx, needs_ok=True))
        self.assertTrue(eval_gha_if(check_if, ready_ctx, needs_ok=False))
        self.assertFalse(eval_gha_if(check_if, ready_ctx, needs_ok=False, cancelled=True))
        self.assertFalse(eval_gha_if(deploy_if, {**ready_ctx, "needs": {"check": {"result": "success", "outputs": {"deploy": "true"}}}}, needs_ok=True))

        # Push to main: design and check run (including after a failure or reused skip), and deploy runs only after green check.
        push_ctx = {"github": {"event_name": "push", "ref": "refs/heads/main", "event": {}}}
        self.assertTrue(eval_gha_if(design_if, push_ctx))
        self.assertTrue(eval_gha_if(check_if, push_ctx, needs_ok=True))
        self.assertTrue(eval_gha_if(check_if, push_ctx, needs_ok=False))
        self.assertTrue(eval_gha_if(deploy_if, {**push_ctx, "needs": {"check": {"result": "success", "outputs": {"deploy": "true"}}}}, needs_ok=True))
        self.assertFalse(eval_gha_if(deploy_if, {**push_ctx, "needs": {"check": {"result": "failure", "outputs": {"deploy": "true"}}}}, needs_ok=False))

        # Confirm a deliberate job failure on non-draft PR or push still exits 1 in ci_check.py.
        for event_name, bad_job in (("pull_request", "test"), ("pull_request", "design"), ("push", "lint")):
            with self.subTest(event_name=event_name, bad_job=bad_job):
                env = {**os.environ, "NEEDS": json.dumps(needs({bad_job: "failure"})), "GITHUB_EVENT_NAME": event_name}
                proc = subprocess.run([sys.executable, "-I", str(SCRIPTS / "ci_check.py")], env=env, capture_output=True, text=True)
                self.assertEqual(proc.returncode, 1)
                self.assertIn(bad_job, proc.stderr)


class LifecycleCheckerTests(unittest.TestCase):
    def test_only_the_approved_zero_zero_releases_are_pinned_and_proposed(self):
        pinned = json.loads((ROOT / "package.json").read_text())["devDependencies"]["tla"]
        entry = json.loads((ROOT / "package-lock.json").read_text())["packages"]["node_modules/tla"]
        locked = entry["version"]
        self.assertEqual(entry["resolved"], f"https://registry.npmjs.org/tla/-/tla-{locked}.tgz")
        for version in (pinned, locked):
            self.assertRegex(version, r"^0\.0\.\d+$")
        self.assertEqual(pinned, locked)
        dependabot = (ROOT / ".github/dependabot.yml").read_text()
        self.assertIn('- dependency-name: "tla"\n        versions: [">0.0.21"]', dependabot)


class ReuseTests(unittest.TestCase):
    MATRIX = {
        "test": ["test (1/3)", "test (2/3)", "test (3/3)", "test (rest)"],
        "e2e": [f"e2e ({shard})" for shard in E2E_SHARDS],
        "verify": ["verify (0)", "verify (1)", "verify (2)"],
    }

    def jobs(self, results=None, proof="tree a1, base b1, verify full", exclude=()):
        done = [{"name": "check", "conclusion": "success", "steps": [{"name": "Set up job"}, {"name": f"Proof: {proof}"}]}]
        for job in JOBS:
            for name in self.MATRIX.get(job, [job]):
                if name in exclude:
                    continue
                done.append({"name": name, "conclusion": "success"})
        for job in done:
            job["conclusion"] = (results or {}).get(job["name"], job["conclusion"])
        return done

    def find(self, jobs=None, runs=(), tree="a1", deployed="b1", paths=(), total=None):
        jobs = self.jobs() if jobs is None else jobs

        def api(path):
            if "/workflows/ci.yml/runs?" in path:
                self.assertIn("event=pull_request&status=success", path)
                return {"workflow_runs": [*runs, {"id": 7, "head_commit": {"tree_id": tree}}]}
            self.assertIn("/runs/7/jobs", path)
            return {"total_count": len(jobs) if total is None else total, "jobs": jobs}

        with (mock.patch.object(ci_reuse, "api", api), mock.patch.object(ci_reuse, "git", lambda *args: "a1"),
              mock.patch.object(ci_reuse, "changed_paths", lambda base, head: list(paths) if (base, head) == (deployed, "b1") else [])):
            return ci_reuse.find("o/r", deployed)

    def test_a_green_full_run_of_the_same_files_proves_every_switch_and_shard(self):
        run, proved = self.find()
        expected = {
            "check", "addon", "uploader_build", "verify", "models", "uploader_macos", "nix",
            "e2e", "e2e_mentions", "e2e_guild", "e2e_apply", "e2e_adoption",
        }
        self.assertEqual((run, set(proved)), (7, expected))

    def test_skipped_draft_run_proves_nothing_while_ready_for_review_pr_run_is_reused(self):
        draft_jobs = [{"name": "check", "conclusion": "skipped", "steps": []}]
        for job in JOBS:
            for name in self.MATRIX.get(job, [job]):
                draft_jobs.append({"name": name, "conclusion": "skipped"})
        self.assertEqual(ci_reuse.proved_switches(draft_jobs, "a1", "b1"), [])
        self.assertEqual(self.find(draft_jobs), (None, []))

        # A ready_for_review run is recorded by GitHub under event=pull_request and status=success.
        run, proved = self.find()
        self.assertEqual(run, 7)
        self.assertIn("check", proved)

    def test_partial_e2e_matrix_never_proves_full_e2e_or_missing_shards(self):
        # e2e (apply) alone must NEVER falsely prove full `e2e` or the other 3 shards.
        only_apply = self.jobs(exclude=("e2e (mentions)", "e2e (guild)", "e2e (adoption)"))
        _, proved = self.find(only_apply)
        self.assertIn("e2e_apply", proved)
        for missing in ("e2e", "e2e_mentions", "e2e_guild", "e2e_adoption"):
            self.assertNotIn(missing, proved)

        # Three bot shards without adoption prove only the three bot shards, never full `e2e` or `e2e_adoption`.
        bot_only = self.jobs(exclude=("e2e (adoption)",))
        _, proved_bot = self.find(bot_only)
        for ok in ("e2e_mentions", "e2e_guild", "e2e_apply"):
            self.assertIn(ok, proved_bot)
        self.assertNotIn("e2e", proved_bot)
        self.assertNotIn("e2e_adoption", proved_bot)

        # Adoption alone proves only `e2e_adoption`.
        only_adoption = self.jobs(exclude=("e2e (mentions)", "e2e (guild)", "e2e (apply)"))
        _, proved_adoption = self.find(only_adoption)
        self.assertIn("e2e_adoption", proved_adoption)
        for missing in ("e2e", "e2e_mentions", "e2e_guild", "e2e_apply"):
            self.assertNotIn(missing, proved_adoption)

    def test_partial_test_or_verify_matrix_never_proves_its_switch(self):
        missing_test_shard = self.jobs(exclude=("test (2/3)",))
        self.assertNotIn("check", self.find(missing_test_shard)[1])

        missing_verify_shard = self.jobs(exclude=("verify (2)",))
        self.assertNotIn("verify", self.find(missing_verify_shard)[1])

    def test_scoped_verify_or_skipped_addon_or_uploader_never_proves_full_verify(self):
        scoped = self.jobs(proof="tree a1, base b1, verify scoped", exclude=("addon", "build-uploader"))
        _, proved = self.find(scoped)
        self.assertIn("check", proved)
        self.assertNotIn("verify", proved)
        self.assertNotIn("addon", proved)
        self.assertNotIn("uploader_build", proved)

        # Even if Proof claims full, missing addon or build-uploader prevents verify reuse (fail-closed).
        missing_addon = self.jobs(proof="tree a1, base b1, verify full", exclude=("addon",))
        self.assertNotIn("verify", self.find(missing_addon)[1])

        missing_uploader = self.jobs(proof="tree a1, base b1, verify full", exclude=("build-uploader",))
        self.assertNotIn("verify", self.find(missing_uploader)[1])
        self.assertNotIn("uploader_build", self.find(missing_uploader)[1])

    def test_a_switch_with_a_job_that_did_not_pass_runs_again(self):
        cases = (
            ("e2e (guild)", ("e2e", "e2e_guild")),
            ("addon", ("addon", "verify")),
            ("build-uploader", ("uploader_build", "verify")),
            ("uploader-macos", ("uploader_macos",)),
            ("test (rest)", ("check",)),
            ("verify (1)", ("verify",)),
            ("nix", ("nix",)),
            ("models", ("models",)),
        )
        for job, switches_blocked in cases:
            for result in ("skipped", "failure", "cancelled", None):
                with self.subTest(job=job, result=result):
                    jobs = [{**entry, "conclusion": result} if entry["name"] == job else entry for entry in self.jobs()]
                    proved = self.find(jobs)[1]
                    for switch in switches_blocked:
                        self.assertNotIn(switch, proved)

    def test_a_missing_job_is_not_proved(self):
        self.assertNotIn("uploader_macos", self.find(self.jobs(exclude=("uploader-macos",)))[1])

    def test_other_files_or_missing_deployed_or_a_cut_list_prove_nothing(self):
        for case in ({"tree": "a2"}, {"deployed": ""}, {"total": 150}):
            with self.subTest(case=case):
                self.assertEqual(self.find(**case), (None, []))

    def test_the_tested_tree_counts_and_not_the_tree_of_the_pull_request_head(self):
        for proof in ("tree a2, base b1, verify full", "tree , base b1, verify full", "tree a1, base "):
            with self.subTest(proof=proof):
                self.assertEqual(self.find(self.jobs(proof=proof)), (None, []))

    def test_only_documentation_may_differ_between_the_base_and_production(self):
        self.assertEqual(self.find(deployed="c1", paths=["docs/recovery.md"])[0], 7)
        self.assertEqual(self.find(deployed="c1", paths=["docs/recovery.md", "apps/bot/src/index.ts"]), (None, []))
        self.assertEqual(self.find(deployed="c1", paths=[]), (None, []), "an unreadable diff is not a proof")

    def test_an_unknown_base_is_not_a_proof_in_real_git(self):
        head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True).stdout.strip()
        self.assertTrue(ci_reuse.only_docs_differ(head, head))
        self.assertFalse(ci_reuse.only_docs_differ(head, "f" * 40))

    def test_a_run_without_its_head_commit_does_not_hide_a_proof(self):
        self.assertEqual(self.find(runs=[{"id": 6, "head_commit": None}])[0], 7)

    def test_a_failed_lookup_keeps_the_full_run(self):
        for case, body in (("gh fails", "#!/bin/sh\nexit 1\n"), ("gh gives another shape", "#!/bin/sh\necho '{\"workflow_runs\": [7]}'\n"), ("gh cannot start", "#!/no/such/shell\n")):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmp:
                stub = Path(tmp) / "gh"
                stub.write_text(body)
                stub.chmod(stub.stat().st_mode | stat.S_IXUSR)
                env = {**os.environ, "PATH": f"{tmp}{os.pathsep}{os.environ['PATH']}", "GITHUB_REPOSITORY": "o/r"}
                done = subprocess.run([sys.executable, str(SCRIPTS / "ci_reuse.py"), "--deployed", "b1"],
                                      cwd=ROOT, env=env, capture_output=True, text=True)
                self.assertEqual((done.returncode, done.stdout), (0, ""))
                self.assertIn("search for a green pull request run failed", done.stderr)

    def test_only_a_push_reuses_results_and_each_run_records_its_tree_base_and_verify_mode(self):
        design = job_text("design")
        self.assertIn("if: github.event_name == 'push' && steps.scope.outputs.check == 'true'\n        id: reuse\n", design)
        self.assertIn("      actions: read\n", design)
        name = re.search(r'- name: "(Proof: .*)"\n', job_text("check"))[1]
        for value, text in (
            ("needs.design.outputs.tree", "a1"),
            ("github.event.pull_request.base.sha", "b1"),
            ("needs.design.outputs.verify_mode", "full"),
        ):
            name = name.replace(f"${{{{ {value} }}}}", text)
        self.assertEqual(ci_reuse.PROOF.fullmatch(name).groups(), ("a1", "b1", "full"))
        self.assertIn("      tree: ${{ steps.scope.outputs.tree }}\n", design)
        for direct in ("check", "addon", "nix", "models", "uploader_macos"):
            self.assertIn(f"      {direct}: ${{{{ steps.reuse.outputs.{direct} || steps.scope.outputs.{direct} }}}}\n", design)
        for resolved in ("uploader_build", "verify", "e2e", "e2e_shards", "e2e_mentions", "e2e_guild", "e2e_apply", "e2e_adoption"):
            self.assertIn(f"      {resolved}: ${{{{ steps.resolve.outputs.{resolved} }}}}\n", design)


class LastDeployedTests(unittest.TestCase):
    def run_stub(self, script):
        with tempfile.TemporaryDirectory() as tmp:
            stub = Path(tmp) / "gh"
            stub.write_text(script)
            stub.chmod(stub.stat().st_mode | stat.S_IXUSR)
            env = {**os.environ, "PATH": f"{tmp}{os.pathsep}{os.environ['PATH']}", "GITHUB_REPOSITORY": "o/r"}
            return subprocess.run([sys.executable, "-I", str(SCRIPTS / "last_deployed.py")], env=env,
                                  capture_output=True, text=True)

    def run_lookup(self, deployments, statuses):
        return self.run_stub(
            "#!/bin/sh\n"
            'case "$2" in\n'
            f"  *statuses*) echo '{json.dumps(statuses)}' ;;\n"
            f"  *) echo '{json.dumps(deployments)}' ;;\n"
            "esac\n"
        )

    def test_no_deployment_gives_no_commit_and_no_error(self):
        done = self.run_lookup([], [])
        self.assertEqual((done.returncode, done.stdout), (0, ""))
        self.assertIn("No successful production deployment", done.stderr)

    def test_a_deployment_without_success_gives_no_commit(self):
        for statuses in ([{"state": "failure"}], []):
            done = self.run_lookup([{"id": 1, "sha": "a1"}], statuses)
            self.assertEqual((done.returncode, done.stdout), (0, ""))

    def test_a_failed_lookup_gives_no_commit_and_no_error(self):
        done = self.run_stub("#!/bin/sh\nexit 1\n")
        self.assertEqual((done.returncode, done.stdout), (0, ""))
        self.assertIn("lookup failed", done.stderr)

    def test_a_successful_deployment_gives_its_commit(self):
        done = self.run_lookup([{"id": 1, "sha": "a1"}], [{"state": "success"}])
        self.assertEqual((done.returncode, done.stdout), (0, "a1\n"))


class ProtectedPathsPolicyTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.git("init", "-q")

    def git(self, *args):
        return subprocess.run(
            ["git", "-c", "user.name=ci", "-c", "user.email=ci@example.invalid", *args],
            cwd=self.directory.name,
            capture_output=True,
            check=True,
            text=True,
        ).stdout.strip()

    def commit_file(self, path, content="x\n"):
        file = Path(self.directory.name, path)
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content)
        self.git("add", "-A")
        self.git("commit", "-q", "-m", f"add {path}")
        return self.git("rev-parse", "HEAD")

    def delete_file(self, path):
        Path(self.directory.name, path).unlink()
        self.git("add", "-A")
        self.git("commit", "-q", "-m", f"delete {path}")
        return self.git("rev-parse", "HEAD")

    def test_protected_check_paths_are_detected(self):
        protected = [
            ".github/workflows/ci.yml",
            ".github/scripts/ci_check.py",
            "oxlint.config.ts",
            "tsconfig.json",
            "tsconfig.base.json",
            "apps/bot/tsconfig.json",
            "verify/tsconfig.lifecycle-models.json",
            "tools/oxlint/tiger/rules.ts",
            "tools/architecture/check.ts",
            "tools/lifecycle-models/run.ts",
            "tools/infra-contract/check.ts",
            "tools/conformance/src/conformance.ts",
            "verify/ci-performance.verify.json",
            "scripts/check-docs.ts",
            "scripts/quick.ts",
            "scripts/install-hooks.ts",
        ]
        for path in protected:
            with self.subTest(path=path):
                self.assertTrue(ci_protected_paths.is_protected_path(path))
        for path in ("apps/bot/src/index.ts", "README.md", "docs/recovery.md", "apps/site/src/page.ts"):
            with self.subTest(path=path):
                self.assertFalse(ci_protected_paths.is_protected_path(path))

    def test_deleted_test_files_are_flagged_while_modified_tests_are_not(self):
        deleted = [
            "apps/bot/test/example.test.ts",
            "apps/bot/test/stage.e2e.ts",
            "addon/test/store.test.lua",
            "tools/qm-uploader/internal/installer/lock_test.go",
            ".github/scripts/test_ci_check.py",
            "apps/bot/Interactions.spec.md",
            "spec/ReminderCancel.spock",
            "spec/lifecycle/job.tla.ts",
        ]
        entries = [ci_protected_paths.DiffEntry("D", path) for path in deleted]
        report = ci_protected_paths.evaluate(entries, head_sha="a" * 40)
        self.assertTrue(report.flagged)
        self.assertEqual(set(report.deleted_tests), set(deleted))
        self.assertIn("check", report.required_switches)

        modified_only = [ci_protected_paths.DiffEntry("M", "apps/bot/test/example.test.ts")]
        report_mod = ci_protected_paths.evaluate(modified_only, head_sha="a" * 40)
        self.assertFalse(report_mod.flagged)
        self.assertEqual(report_mod.deleted_tests, ())

    def test_sha_bound_approval_requires_matching_hex_prefix(self):
        head = "0123456789abcdef0123456789abcdef01234567"
        self.assertEqual(
            ci_protected_paths.check_sha_approval(head, labels=["protected-approved:0123456"]),
            (True, "label:protected-approved:0123456"),
        )
        self.assertEqual(
            ci_protected_paths.check_sha_approval(head, approval_sha=head),
            (True, f"env:{head}"),
        )
        for bad in ("protected-approved:012345", "protected-approved:deadbeef", "protected-approved:zzzzzzz", "other"):
            with self.subTest(label=bad):
                self.assertEqual(ci_protected_paths.check_sha_approval(head, labels=[bad]), (False, ""))

    def test_protected_changes_cannot_silently_skip_required_switches(self):
        base = self.commit_file("apps/bot/src/index.ts")
        self.commit_file(".github/workflows/ci.yml")
        done = needs(check="false", addon="false", nix="false")
        failed, report, violations = evaluate_judge(done, base_sha=base, head_sha=self.git("rev-parse", "HEAD"), cwd=self.directory.name)
        self.assertEqual(failed, [])
        self.assertTrue(report.flagged)
        self.assertEqual(report.protected_paths, (".github/workflows/ci.yml",))
        self.assertEqual(len(violations), 3)
        for switch in ("check", "addon", "nix"):
            self.assertTrue(any(f"'{switch}'" in item for item in violations))

    def test_deleted_test_file_blocks_skipped_check_and_reports_summary_via_cli(self):
        self.commit_file("apps/bot/test/example.test.ts")
        base = self.git("rev-parse", "HEAD")
        head = self.delete_file("apps/bot/test/example.test.ts")
        summary_file = Path(self.directory.name, "summary.md")

        def run_cli(done, extra_env=None):
            env = {
                **os.environ,
                "NEEDS": json.dumps(done),
                "BASE_SHA": base,
                "HEAD_SHA": head,
                "GITHUB_EVENT_NAME": "pull_request",
                "GITHUB_STEP_SUMMARY": str(summary_file),
                **(extra_env or {}),
            }
            return subprocess.run(
                [sys.executable, "-I", str(SCRIPTS / "ci_check.py")],
                cwd=self.directory.name,
                env=env,
                capture_output=True,
                text=True,
            )

        passed = run_cli(needs())
        self.assertEqual(passed.returncode, 0)
        self.assertIn("Protected Check-Path Policy", passed.stdout)
        self.assertIn("apps/bot/test/example.test.ts", passed.stdout)
        self.assertIn("::warning::Protected check paths or deleted tests detected", passed.stdout)
        self.assertIn("apps/bot/test/example.test.ts", summary_file.read_text())

        deliberate_fail = run_cli(needs({"test": "failure"}))
        self.assertEqual(deliberate_fail.returncode, 1)
        self.assertIn("test", deliberate_fail.stderr)

        skipped_check = run_cli(needs(check="false"))
        self.assertEqual(skipped_check.returncode, 1)
        self.assertIn("required scope switch 'check'", skipped_check.stderr)

        missing_approval = run_cli(needs(), {"REQUIRE_PROTECTED_APPROVAL": "true"})
        self.assertEqual(missing_approval.returncode, 1)
        self.assertIn("requires SHA-bound approval", missing_approval.stderr)

        approved = run_cli(
            needs(),
            {
                "REQUIRE_PROTECTED_APPROVAL": "true",
                "PR_LABELS": json.dumps([f"protected-approved:{head[:12]}"]),
            },
        )
        self.assertEqual(approved.returncode, 0)

    def test_unreadable_base_sha_fails_closed(self):
        self.commit_file("README.md")
        failed, report, violations = evaluate_judge(
            needs(),
            base_sha="0" * 40,
            head_sha=self.git("rev-parse", "HEAD"),
            cwd=self.directory.name,
        )
        self.assertEqual(failed, [])
        self.assertIsNone(report)
        self.assertEqual(len(violations), 1)
        self.assertIn("could not read git diff", violations[0])

    def test_push_event_allows_reused_switches_even_when_protected_paths_changed(self):
        base = self.commit_file("apps/bot/src/index.ts")
        head = self.commit_file("verify/ci-performance.verify.json")
        done = needs(check="false")
        failed, report, violations = evaluate_judge(
            done,
            base_sha=base,
            head_sha=head,
            event_name="push",
            cwd=self.directory.name,
        )
        self.assertEqual(failed, [])
        self.assertTrue(report.flagged)
        self.assertEqual(violations, [])


if __name__ == "__main__":
    unittest.main()
