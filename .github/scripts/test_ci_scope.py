import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from ci_scope import EXACT, NAMES, classify, switches

SCRIPT = Path(__file__).with_name("ci_scope.py")

GENERATED_DOC_RE = re.compile(
    r"(?:<!--\s*Generated\s+(?:by|from)\b.*?Do not edit|Generated\s+(?:by|from)\b[^\n]*>\s*(docs/[A-Za-z0-9._/-]+\.md)[^\n]*Do not edit)",
    re.DOTALL,
)

DOC_FILE_CHECK_RE = re.compile(
    r"""(?:
        new\s+URL\s*\(\s*["'](?![a-zA-Z][a-zA-Z0-9+.-]*://)[^"']*?(docs/[A-Za-z0-9._/-]+\.md)["']
        | (?:readFileSync|readFile)\s*\(\s*["'](?![a-zA-Z][a-zA-Z0-9+.-]*://)(?:\.?\.?/)*(docs/[A-Za-z0-9._/-]+\.md)["']
        | (?:path\.)?(?:join|resolve)\s*\([^)\n]*?["'](?![a-zA-Z][a-zA-Z0-9+.-]*://)(?:\.?\.?/)*(docs/[A-Za-z0-9._/-]+\.md)["']
        | >\s*(docs/[A-Za-z0-9._/-]+\.md)\b
    )""",
    re.VERBOSE,
)

META_DOC_TEST_EXCLUDES = {
    "scripts/check-docs.ts",
    "scripts/check-docs.test.ts",
    "scripts/test-affected.ts",
    "scripts/test-affected.test.ts",
    "packages/core/test/vcs-command-policy.test.ts",
}


def discover_checked_docs(root):
    docs_dir = root / "docs"
    found = set()

    for doc_file in sorted(docs_dir.rglob("*.md")):
        rel = doc_file.relative_to(root).as_posix()
        text = doc_file.read_text(encoding="utf-8")
        if GENERATED_DOC_RE.search(text):
            found.add(rel)

    scan_roots = (
        root / "apps",
        root / "packages",
        root / "scripts",
        root / "tools",
    )
    for scan_root in scan_roots:
        if not scan_root.exists():
            continue
        for source in sorted(scan_root.rglob("*.ts")):
            if "node_modules" in source.parts or "dist" in source.parts:
                continue
            rel = source.relative_to(root).as_posix()
            if rel in META_DOC_TEST_EXCLUDES:
                continue
            is_test_or_script = (
                ".test." in source.name
                or ".spec." in source.name
                or rel.startswith("scripts/")
                or rel.startswith("tools/")
            )
            if not is_test_or_script:
                continue
            text = source.read_text(encoding="utf-8")
            for match in DOC_FILE_CHECK_RE.finditer(text):
                doc_path = next((group for group in match.groups() if group), None)
                if doc_path and (root / doc_path).is_file():
                    found.add(doc_path)

    return sorted(found)


def missing_checked_docs_from_exact(checked_docs, exact_rules):
    return sorted(
        doc for doc in checked_docs
        if doc not in exact_rules or not exact_rules[doc].get("check", False)
    )


def result(check=False, addon=False, e2e=False, nix=False):
    return {"check": check, "addon": addon, "e2e": e2e, "nix": nix}


FULL = result(True, True, True, True)
NO_NIX = result(True, True, True, False)


class ScopeTests(unittest.TestCase):
    def test_documentation_needs_no_run(self):
        for paths in (["README.md"], ["docs/setup.md", "docs/images/a.png"],
                      ["AGENTS.md", "CLAUDE.md", "LICENSE", ".github/SECURITY.md"],
                      ["README.md", "docs/recovery.md"], ["SPEC.md"]):
            with self.subTest(paths=paths):
                self.assertEqual(classify(paths), result())

    def test_a_file_that_only_looks_like_documentation_is_not(self):
        for path in ["docs", "documents/a.md", "apps/bot/docs/a.md", "README.md.bak", "readme.md", "docs.md", "apps/bot/SPEC.md", "VISION.md", "debt.md", "vision.md", "DEBT.md"]:
            with self.subTest(path=path):
                self.assertTrue(classify([path])["check"])

    def test_site_keeps_checks_without_bot_stage_addon_or_nix(self):
        self.assertEqual(classify(["apps/site/src/content/site-copy.md", "README.md"]),
                         result(check=True))
        self.assertEqual(classify(["apps/site/public/downloads/x.zip"]), result(check=True))

    def test_spock_specs_run_checks_without_bot_stage_addon_or_nix(self):
        self.assertEqual(classify(["spec/ReminderCancel.spock"]), result(check=True))
        self.assertEqual(classify(["spec/README.md"]), result(check=True))

    def test_lifecycle_models_select_check_scope(self):
        self.assertEqual(classify(["packages/core/src/lifecycle/table.ts"]), result(check=True, addon=True, e2e=True))
        self.assertEqual(classify(["spec/lifecycle/job.tla.ts"]), result(check=True))
        self.assertEqual(classify(["spec/lifecycle/README.md"]), result(check=True))
        self.assertEqual(classify(["tools/lifecycle-models/run.ts"]), result(check=True))
        self.assertEqual(classify(["tools/lifecycle-models/run.test.ts"]), result(check=True))
        self.assertEqual(classify(["tools/lifecycle-models/mutations.json"]), result(check=True))
        self.assertEqual(classify(["verify/lifecycle-models.verify.json"]), result(check=True))
        self.assertEqual(classify(["verify/tsconfig.lifecycle-models.json"]), result(check=True))
        self.assertEqual(classify(["docs/lifecycles.md"]), result())

    def test_conformance_runs_checks_without_bot_stage_addon_or_nix(self):
        self.assertEqual(classify(["tools/conformance/src/conformance.ts"]), result(check=True))
        self.assertEqual(classify(["tools/conformance/vectors/verdict-lattice.v1.json"]), result(check=True))

    def test_coherence_runs_the_build_without_a_bot_stage(self):
        for path in [".agents/hooks.json", ".claude/settings.json", ".codex/hooks.json",
                     "coherence.config.json", "tools/coherence/check.sh", "tools/coherence/package-lock.json",
                     "tools/coherence/related.mjs", "tools/coherence/hooks.test.sh",
                     "addon/QA.spec.md", "addon/coherence.config.json",
                     "apps/bot/coherence.config.json", "apps/bot/Interactions.spec.md",
                     "apps/bot/src/domain/RaidRecords.spec.md",
                     "packages/core/coherence.config.json",
                     "packages/core/src/discord/Discord.spec.md",
                     "verify/coherence.verify.json"]:
            with self.subTest(path=path):
                self.assertEqual(classify([path]), result(check=True))
                self.assertEqual(classify([path, "apps/bot/src/domain/addon-diagnostics.ts"]), NO_NIX)

    def test_addon_and_uploader_skip_the_bot_stage(self):
        for paths in (["addon/TigerQuartermaster/Store.lua"], ["addon/check.sh", "docs/addon.md"],
                      ["tools/qm-uploader/main.go"], ["tools/qm-uploader/internal/x.go", "addon/GUIDE.md", "README.md"]):
            with self.subTest(paths=paths):
                self.assertEqual(classify(paths), result(check=True, addon=True))

    def test_each_addon_round_trip_runs_once_in_ci(self):
        root = SCRIPT.resolve().parents[2]
        workflow = (root / ".github/workflows/ci.yml").read_text()
        contracts = workflow.split("name: Build the JavaScript, check the round trips and Coherence", 1)[1].split('exit "$fail"', 1)[0]
        commands = [line.strip() for line in contracts.splitlines() if not line.lstrip().startswith("#")]
        self.assertIn(' sh addon/check.sh\n', workflow)
        addon = [line.strip() for line in (root / "addon/check.sh").read_text().splitlines()]
        scripts = sorted(root.glob("addon/test/*-roundtrip.test.sh"))
        self.assertTrue(scripts)
        for script in scripts:
            path = script.relative_to(root).as_posix()
            with self.subTest(path=path):
                self.assertEqual(classify([path]), result(check=True, addon=True))
                self.assertEqual(commands.count(f"run sh {path}") + addon.count(f"run sh {path}"), 1)

    def test_flake_changes_run_nix_and_the_addon_but_not_the_bot_stage(self):
        self.assertEqual(classify(["flake.nix"]), result(check=True, addon=True, nix=True))
        self.assertEqual(classify(["flake.nix", "docs/nix.md"]), result(check=True, addon=True, nix=True))
        self.assertEqual(classify([".luacheckrc"]), result(check=True, addon=True, nix=True))

    def test_environment_files_run_nix_without_addon_or_bot_stage(self):
        self.assertEqual(classify([".envrc"]), result(check=True, nix=True))
        self.assertEqual(classify([".envrc", "README.md"]), result(check=True, nix=True))

    def test_flake_lock_pins_node_so_everything_runs(self):
        self.assertEqual(classify(["flake.lock"]), FULL)
        self.assertEqual(classify(["flake.lock", "README.md"]), FULL)

    def test_ci_files_run_every_job_and_nix(self):
        for path in [".github/workflows/ci.yml", ".github/workflows/deploy.yml", ".github/workflows/new.yml",
                     ".github/actionlint.yaml", ".github/scripts/ci_scope.py", ".github/scripts/install-go.sh"]:
            with self.subTest(path=path):
                self.assertEqual(classify([path]), FULL)
                self.assertEqual(classify(["apps/site/src/page.ts", path]), FULL)

    def test_effect_vitest_config_runs_checks_without_bot_stage_addon_or_nix(self):
        self.assertEqual(classify(["tools/vitest.effect.config.ts"]), result(check=True))
        self.assertEqual(classify(["tools/vitest.effect.config.ts", "docs/bot-stores.md"]), result(check=True))

    def test_bot_and_app_code_run_the_bot_stage_without_addon_or_nix(self):
        for path in ["apps/bot/src/index.ts", "apps/bot/test/stage.e2e.ts", "apps/bot/test/effect/stores.effect.test.ts", "apps/bot/alchemy.run.ts",
                     "packages/ui/src/apply.ts", "apps/agent/src/main.ts", "apps/relay/src/main.ts"]:
            with self.subTest(path=path):
                self.assertEqual(classify([path]), result(check=True, e2e=True))

    def test_shared_core_and_dependencies_also_run_the_addon_sim(self):
        for path in ["packages/core/src/api.ts", "apps/bot/src/stores/addon-sync-store.ts", "apps/bot/src/domain/addon-diagnostics.ts",
                     "apps/bot/test/core/sim/differential.test.ts",
                     "package.json", "package-lock.json"]:
            with self.subTest(path=path):
                self.assertEqual(classify([path]), result(check=True, addon=True, e2e=True))

    def test_the_generated_loot_guide_is_checked_by_the_addon_job(self):
        self.assertEqual(classify(["docs/discord-loot-guide-pin.md"]), result(check=True, addon=True))
        self.assertEqual(classify(["scripts/build-loot-guide.ts"]), result(check=True, addon=True))
        self.assertEqual(classify(["apps/bot/src/loot-guide-data.ts"]), result(check=True, addon=True, e2e=True))
        self.assertEqual(classify(["apps/bot/src/loot-guide-data.tsx"]), result(check=True, e2e=True))

    def test_root_tsconfig_runs_worker_e2e(self):
        self.assertEqual(classify(["tsconfig.json"]), result(check=True, e2e=True))
        self.assertEqual(classify(["tsconfig.json", "README.md"]), result(check=True, e2e=True))
        self.assertEqual(classify(["tsconfig.json"], push=True), FULL)

    def test_check_verify_and_tooling_paths_run_checks_without_bot_stage_addon_or_nix(self):
        for path in [
            "oxlint.config.ts",
            ".github/dependabot.yml",
            ".github/reviewed-install-scripts.txt",
            "scripts/check-docs.ts",
            "scripts/garden-check.ts",
            "scripts/public-hygiene.ts",
            "scripts/test-affected.ts",
            "scripts/safe-worktree-cleanup.sh",
            "tools/oxlint/tiger/ratchet.ts",
            "tools/oxlint/anti-slop/index.ts",
            "tools/architecture/check.ts",
            "tools/infra-contract/check.ts",
            "tools/capabilities/capabilities.ts",
            "verify/run.sh",
            "verify/ci-performance.verify.json",
            "verify/tsconfig.events.json",
            ".opencode/plugins/coherence.ts",
            ".pi/extensions/vcs-command-policy.ts",
            "packages/capability/src/to-toolkit.ts",
        ]:
            with self.subTest(path=path):
                self.assertEqual(classify([path]), result(check=True))
                self.assertEqual(classify([path, "README.md"]), result(check=True))
                self.assertEqual(classify([path, "apps/bot/src/index.ts"]), result(check=True, e2e=True))
                self.assertEqual(classify([path], push=True), FULL)

    def test_tracked_check_and_verify_files_do_not_fall_through_to_e2e(self):
        root = SCRIPT.resolve().parents[2]
        tracked = subprocess.check_output(
            ["git", "-C", str(root), "ls-files"],
            text=True,
        ).splitlines()
        check_only_prefixes = (
            "tools/oxlint/",
            "tools/architecture/",
            "tools/infra-contract/",
            "tools/capabilities/",
            "verify/",
            ".opencode/",
            ".pi/",
            "packages/capability/",
        )
        check_only_files = [
            path for path in tracked
            if path.startswith(check_only_prefixes)
            or (path.startswith("scripts/") and path != "scripts/build-loot-guide.ts")
            or path in ("oxlint.config.ts", ".github/dependabot.yml", ".github/reviewed-install-scripts.txt")
        ]
        self.assertGreater(len(check_only_files), 400)
        for path in check_only_files:
            with self.subTest(path=path):
                self.assertEqual(classify([path]), result(check=True))

    def test_the_generated_agent_tool_access_reference_runs_check(self):
        self.assertEqual(classify(["docs/agent-tool-access.md"]), result(check=True))
        self.assertEqual(classify(["docs/agent-tool-access.md", "README.md"]), result(check=True))
        self.assertEqual(classify(["docs/agent-tool-access.md"], push=True), FULL)

    def test_checked_and_generated_docs_are_registered_in_exact(self):
        root = SCRIPT.resolve().parents[2]
        checked_docs = discover_checked_docs(root)
        self.assertIn("docs/discord-loot-guide-pin.md", checked_docs)
        self.assertIn("docs/agent-tool-access.md", checked_docs)
        self.assertIn("docs/garden.md", checked_docs)
        self.assertIn("docs/legendary-chains-design.md", checked_docs)
        self.assertEqual(
            missing_checked_docs_from_exact(checked_docs, EXACT),
            [],
            "every generated or test-checked doc under docs/ must be in ci_scope.EXACT with check=True",
        )
        for doc in checked_docs:
            with self.subTest(doc=doc):
                self.assertTrue(classify([doc])["check"])

    def test_removing_a_checked_doc_from_exact_fails_completeness_check(self):
        root = SCRIPT.resolve().parents[2]
        checked_docs = discover_checked_docs(root)
        for doc in ("docs/discord-loot-guide-pin.md", "docs/agent-tool-access.md", "docs/garden.md", "docs/legendary-chains-design.md"):
            with self.subTest(removed=doc):
                reduced = {k: v for k, v in EXACT.items() if k != doc}
                self.assertIn(doc, missing_checked_docs_from_exact(checked_docs, reduced))
            with self.subTest(disabled=doc):
                disabled = {**EXACT, doc: switches(check=False)}
                self.assertIn(doc, missing_checked_docs_from_exact(checked_docs, disabled))

    def test_discover_checked_docs_matches_direct_and_joined_reads_and_ignores_external_urls(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ("direct.md", "joined.md", "external.md"):
                doc = root / "docs" / name
                doc.parent.mkdir(parents=True, exist_ok=True)
                doc.write_text("# Doc\n", encoding="utf-8")
            test_file = root / "apps/bot/test/sample.test.ts"
            test_file.parent.mkdir(parents=True, exist_ok=True)
            test_file.write_text(
                "\n".join([
                    'const a = readFileSync("docs/direct.md", "utf8");',
                    'const b = readFileSync(join(root, "docs/joined.md"), "utf8");',
                    'const c = new URL("https://example.invalid/docs/external.md");',
                ]),
                encoding="utf-8",
            )
            self.assertEqual(discover_checked_docs(root), ["docs/direct.md", "docs/joined.md"])

    def test_unknown_paths_run_the_full_check_but_not_nix(self):
        for path in ["new-tool.conf", "file\nname", "CONTRIBUTING.md", "LICENSE.md",
                     ".github/CODEOWNERS", ".gitignore", "apps/new-app/src/a.ts", "apps/sitefoo/a.ts",
                     "addons/x.lua", "tools/other/main.go", "packages/new-pkg/src/a.ts", "./README.md", "src/a.ts"]:
            with self.subTest(path=path):
                self.assertEqual(classify([path]), NO_NIX)
                self.assertEqual(classify(["README.md", path]), NO_NIX)
                self.assertEqual(classify(["apps/site/src/page.ts", path]), NO_NIX)

    def test_mixed_paths_add_up(self):
        self.assertEqual(classify(["addon/check.sh", "apps/site/src/a.ts"]), result(check=True, addon=True))
        self.assertEqual(classify(["addon/check.sh", "apps/bot/src/a.ts"]), result(check=True, addon=True, e2e=True))
        self.assertEqual(classify(["flake.nix", "apps/bot/src/a.ts"]), result(check=True, addon=True, e2e=True, nix=True))
        self.assertEqual(classify([".envrc", "apps/site/src/a.ts"]), result(check=True, nix=True))
        self.assertEqual(classify(["tools/qm-uploader/main.go", ".envrc"]), result(check=True, addon=True, nix=True))
        self.assertEqual(classify(["packages/ui/src/a.ts", "apps/agent/src/a.ts"]), result(check=True, e2e=True))

    def test_the_order_of_paths_does_not_matter(self):
        paths = ["README.md", "addon/check.sh", ".envrc", "apps/bot/src/a.ts", "apps/site/src/a.ts"]
        self.assertEqual(classify(paths), classify(list(reversed(paths))))
        self.assertEqual(classify(paths), result(check=True, addon=True, e2e=True, nix=True))

    def test_missing_diff_needs_everything(self):
        self.assertEqual(classify([]), FULL)

    def test_result_has_exactly_the_four_switches(self):
        self.assertEqual(tuple(classify(["README.md"])), NAMES)


class PushTests(unittest.TestCase):
    def test_any_code_change_runs_everything(self):
        for paths in (["apps/site/src/page.ts"], ["addon/check.sh"], ["new-tool.conf"], ["README.md", "apps/agent/src/a.ts"],
                      ["docs/discord-loot-guide-pin.md"], ["verify/coherence.verify.json"]):
            with self.subTest(paths=paths):
                self.assertEqual(classify(paths, push=True), FULL)


class CommandLineTests(unittest.TestCase):
    def run_scope(self, stdin=b"", *args):
        done = subprocess.run([sys.executable, "-I", str(SCRIPT), *args], input=stdin,
                              capture_output=True, check=True)
        return done.stdout.decode()

    def test_prints_four_lowercase_lines_in_order(self):
        out = self.run_scope(b"addon/check.sh\0README.md\0")
        self.assertEqual(out, "check=true\naddon=true\ne2e=false\nnix=false\n")

    def test_names_with_newlines_are_one_path(self):
        out = self.run_scope(b"docs/a.md\0file\nname\0")
        self.assertEqual(out, "check=true\naddon=true\ne2e=true\nnix=false\n")

    def test_empty_input_and_full_run_everything(self):
        everything = "check=true\naddon=true\ne2e=true\nnix=true\n"
        self.assertEqual(self.run_scope(b""), everything)
        self.assertEqual(self.run_scope(b"README.md\0", "--full"), everything + "agent_eval=true\nmodels=true\nuploader_macos=false\n")

    def test_push_turns_every_switch_on_for_code_and_none_for_docs(self):
        everything = "check=true\naddon=true\ne2e=true\nnix=true\n"
        self.assertEqual(self.run_scope(b"apps/site/src/a.ts\0", "--push"), everything)
        self.assertEqual(self.run_scope(b"docs/a.md\0", "--push"), "check=false\naddon=false\ne2e=false\nnix=false\n")
        self.assertEqual(self.run_scope(b"SPEC.md\0LICENSE\0", "--push"), "check=false\naddon=false\ne2e=false\nnix=false\n")

    def test_documentation_only_prints_all_false(self):
        self.assertEqual(self.run_scope(b"docs/a.md\0LICENSE\0"), "check=false\naddon=false\ne2e=false\nnix=false\n")

    def test_no_stage_turns_only_the_stage_off(self):
        self.assertEqual(self.run_scope(b"package-lock.json\0", "--no-stage"), "check=true\naddon=true\ne2e=false\nnix=false\n")
        self.assertEqual(self.run_scope(b"", "--full", "--no-stage"), "check=true\naddon=true\ne2e=false\nnix=true\nagent_eval=true\nmodels=true\nuploader_macos=false\n")


class BaseTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.git("init", "-q")

    def git(self, *args):
        return subprocess.run(["git", "-c", "user.name=ci", "-c", "user.email=ci@example.invalid", *args],
                              cwd=self.directory.name, capture_output=True, check=True, text=True).stdout.strip()

    def push(self, path):
        file = Path(self.directory.name, path)
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(file.read_text() + "x" if file.exists() else "x")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", path)
        return self.git("rev-parse", "HEAD")

    def scope(self, base, *args):
        done = subprocess.run([sys.executable, "-I", str(SCRIPT), *args, "--base", base], cwd=self.directory.name,
                              capture_output=True, check=True, text=True)
        return dict(line.split("=") for line in done.stdout.split())

    def test_capability_change_requires_agent_eval(self):
        deployed = self.push("apps/bot/src/a.ts")
        self.push("apps/bot/src/capabilities/away-draft.ts")
        self.assertEqual(self.scope(deployed, "--push")["agent_eval"], "true")

    def test_cartridge_and_capability_package_changes_require_agent_eval(self):
        self.push("apps/bot/src/a.ts")
        for path in (
            "apps/bot/src/cartridges/member-gear/definition.ts",
            "apps/bot/src/cartridges.ts",
            "apps/bot/src/cartridges-runtime.ts",
            "packages/capability/src/contract.ts",
        ):
            with self.subTest(path=path):
                before = self.git("rev-parse", "HEAD")
                self.push(path)
                self.assertEqual(self.scope(before)["agent_eval"], "true")
                self.assertEqual(self.scope(before, "--push")["agent_eval"], "true")

    def test_docs_after_a_failed_code_push_still_check_the_code(self):
        deployed = self.push("apps/bot/src/a.ts")
        self.push("apps/agent/src/b.ts")
        self.push("docs/note.md")
        self.assertEqual(self.scope(deployed, "--push"), {"check": "true", "addon": "true", "e2e": "true", "nix": "true", "agent_eval": "true", "models": "false", "uploader_macos": "false"})

    def test_unrelated_code_after_a_failed_agent_push_still_evaluates_the_agent(self):
        deployed = self.push("apps/bot/src/a.ts")
        self.push("apps/agent/src/b.ts")
        self.push("apps/site/src/c.ts")
        self.assertEqual(self.scope(deployed, "--push")["agent_eval"], "true")

    def test_docs_alone_when_production_is_current_run_nothing(self):
        self.push("apps/bot/src/a.ts")
        deployed = self.push("apps/bot/src/b.ts")
        self.push("docs/note.md")
        self.assertEqual(self.scope(deployed, "--push"), {"check": "false", "addon": "false", "e2e": "false", "nix": "false", "agent_eval": "false", "models": "false", "uploader_macos": "false"})

    def test_only_a_change_to_what_the_models_read_runs_the_models(self):
        base = self.push("apps/bot/src/a.ts")
        self.push("packages/core/src/api.ts")
        self.assertEqual(self.scope(base, "--push")["models"], "false")
        for path in ("packages/core/src/lifecycle/job.ts", "spec/lifecycle/job.tla.ts", "tools/lifecycle-models/run.ts",
                     "verify/lifecycle-models.verify.json", "package-lock.json"):
            with self.subTest(path=path):
                before = self.git("rev-parse", "HEAD")
                self.push(path)
                self.assertEqual(self.scope(before)["models"], "true")

    def test_hosted_macos_uploader_is_skipped(self):
        self.push("README.md")
        for path in ("tools/qm-uploader/main.go", ".github/scripts/install-go.sh", ".github/scripts/install-rcodesign.sh",
                     "apps/bot/src/stores/foo.ts", "oxlint.config.ts", "addon/TigerQuartermaster/Store.lua",
                     ".github/workflows/ci.yml"):
            with self.subTest(path=path):
                before = self.git("rev-parse", "HEAD")
                self.push(path)
                self.assertEqual(self.scope(before)["uploader_macos"], "false")
                self.assertEqual(self.scope(before, "--push")["uploader_macos"], "false")

    def test_an_unknown_base_needs_everything(self):
        self.push("docs/note.md")
        self.assertEqual(self.scope("0" * 40, "--push")["e2e"], "true")
        self.assertEqual(self.scope("0" * 40, "--push")["models"], "true")
        self.assertEqual(self.scope("0" * 40, "--push")["uploader_macos"], "false")


if __name__ == "__main__":
    unittest.main()
