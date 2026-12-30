import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from ci_scope import (
    ADOPTION_E2E_SHARDS,
    APPLY_E2E_SHARDS,
    BOT_E2E_SHARDS,
    E2E_SHARDS,
    EXACT,
    MENTIONS_E2E_SHARDS,
    NAMES,
    classify,
    switches,
)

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


def result(check=False, addon=False, uploader_build=False, e2e=False, nix=False, e2e_shards=None):
    return switches(
        check=check,
        addon=addon,
        uploader_build=uploader_build,
        e2e=e2e,
        nix=nix,
        e2e_shards=e2e_shards,
    )


FULL = result(check=True, addon=True, uploader_build=True, e2e=True, nix=True)
NO_NIX = result(check=True, addon=True, uploader_build=True, e2e=True, nix=False)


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

    def test_site_and_css_token_changes_run_checks_with_zero_e2e_addon_or_uploader(self):
        for path in (
            "apps/site/src/content/site-copy.md",
            "apps/site/public/downloads/x.zip",
            "packages/ui/src/styles.ts",
            "packages/ui/src/tokens.ts",
            "packages/ui/test/design-tokens.test.ts",
        ):
            with self.subTest(path=path):
                self.assertEqual(classify([path]), result(check=True))
                self.assertEqual(classify([path, "README.md"]), result(check=True))
                self.assertEqual(classify([path])["e2e_shards"], ())
                self.assertFalse(classify([path])["uploader_build"])
                self.assertFalse(classify([path])["addon"])
                self.assertEqual(classify([path], push=True), FULL)

    def test_spock_specs_run_checks_without_bot_stage_addon_or_nix(self):
        self.assertEqual(classify(["spec/ReminderCancel.spock"]), result(check=True))
        self.assertEqual(classify(["spec/README.md"]), result(check=True))

    def test_lifecycle_models_select_check_scope(self):
        self.assertEqual(classify(["packages/core/src/lifecycle/table.ts"]), NO_NIX)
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
                self.assertEqual(
                    classify([path, "apps/bot/src/domain/addon-diagnostics.ts"]),
                    result(check=True, addon=True, e2e_shards=BOT_E2E_SHARDS),
                )

    def test_addon_and_uploader_run_addon_and_uploader_build_without_e2e(self):
        for paths in (["addon/TigerQuartermaster/Store.lua"], ["addon/check.sh", "docs/addon.md"],
                      ["tools/qm-uploader/main.go"], ["tools/qm-uploader/internal/x.go", "addon/GUIDE.md", "README.md"]):
            with self.subTest(paths=paths):
                self.assertEqual(classify(paths), result(check=True, addon=True, uploader_build=True))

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
                self.assertEqual(classify([path]), result(check=True, addon=True, uploader_build=True))
                self.assertEqual(commands.count(f"run sh {path}") + addon.count(f"run sh {path}"), 1)

    def test_flake_changes_run_nix_and_the_addon_but_not_the_bot_stage(self):
        self.assertEqual(classify(["flake.nix"]), result(check=True, addon=True, uploader_build=True, nix=True))
        self.assertEqual(classify(["flake.nix", "docs/nix.md"]), result(check=True, addon=True, uploader_build=True, nix=True))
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

    def test_e2e_shards_are_scoped_per_area(self):
        for path in ("packages/ui/src/apply.ts", "packages/ui/src/apply-script.ts", "packages/ui/src/apply-types.ts",
                     "apps/bot/src/application.ts", "apps/bot/src/application-pages.ts", "apps/bot/src/apply-funnel.ts"):
            with self.subTest(apply_path=path):
                self.assertEqual(classify([path]), result(check=True, e2e_shards=APPLY_E2E_SHARDS))

        for path in ("apps/agent/src/main.ts", "apps/agent/scripts/check-pi-adoption.ts", "apps/agent/alchemy.run.ts"):
            with self.subTest(agent_path=path):
                self.assertEqual(classify([path]), result(check=True, e2e_shards=ADOPTION_E2E_SHARDS))

        for path in ("apps/relay/src/main.ts", "apps/relay/src/ingress.ts"):
            with self.subTest(relay_path=path):
                self.assertEqual(classify([path]), result(check=True, e2e_shards=MENTIONS_E2E_SHARDS))

        for path in ("apps/bot/src/index.ts", "apps/bot/test/stage.e2e.ts", "apps/bot/test/effect/stores.effect.test.ts",
                     "apps/bot/src/application-security.ts", "packages/ui/src/page.ts", "packages/ui/src/discord-cards.ts"):
            with self.subTest(bot_path=path):
                self.assertEqual(classify([path]), result(check=True, addon=True, e2e_shards=BOT_E2E_SHARDS))

        for path in ("apps/bot/alchemy.run.ts", "apps/bot/protect-production.ts", "apps/bot/stage-state.ts",
                     "apps/bot/sentry-env.ts", "apps/bot/test-stage.ts", "apps/bot/sentry-debug-id.ts",
                     "apps/bot/scripts/production-release.ts", "apps/bot/scripts/upload-sourcemaps.ts"):
            with self.subTest(shared_infra_path=path):
                self.assertEqual(classify([path]), result(check=True, e2e=True))

    def test_bot_helpers_imported_by_agent_infra_always_select_adoption(self):
        root = SCRIPT.resolve().parents[2]
        import_re = re.compile(r'from\s+["\']((?:\.\./)+bot/[^"\']+)["\']')
        checked = set()
        for source in [root / "apps/agent/alchemy.run.ts", *sorted((root / "apps/agent/scripts").glob("*.ts"))]:
            text = source.read_text(encoding="utf-8")
            for match in import_re.finditer(text):
                resolved = (source.parent / match.group(1)).resolve().relative_to(root).as_posix()
                checked.add(resolved)
        self.assertTrue(checked)
        for path in sorted(checked):
            with self.subTest(path=path):
                self.assertIn("adoption", classify([path])["e2e_shards"])

    def test_helpers_imported_by_loot_sim_always_select_addon(self):
        root = SCRIPT.resolve().parents[2]
        workspaces = {}
        for base in ("packages", "apps"):
            for pkg_json in sorted((root / base).glob("*/package.json")):
                data = json.loads(pkg_json.read_text(encoding="utf-8"))
                pkg_name = data.get("name")
                if pkg_name:
                    workspaces[pkg_name] = (pkg_json.parent, data.get("exports") or {})

        def strip_comments_and_templates(text):
            out = []
            i = 0
            n = len(text)
            while i < n:
                ch = text[i]
                nxt = text[i + 1] if i + 1 < n else ""
                if ch == "/" and nxt == "/":
                    i += 2
                    while i < n and text[i] != "\n":
                        i += 1
                elif ch == "/" and nxt == "*":
                    i += 2
                    while i + 1 < n and not (text[i] == "*" and text[i + 1] == "/"):
                        i += 1
                    i += 2
                    out.append(" ")
                elif ch in ("'", '"'):
                    quote = ch
                    start = i
                    i += 1
                    while i < n:
                        if text[i] == "\\":
                            i += 2
                            continue
                        if text[i] == quote:
                            i += 1
                            break
                        i += 1
                    out.append(text[start:i])
                elif ch == "`":
                    i += 1
                    depth = 0
                    out.append("``")
                    while i < n:
                        if text[i] == "\\":
                            i += 2
                            continue
                        if text[i] == "`" and depth == 0:
                            i += 1
                            break
                        if text[i] == "$" and i + 1 < n and text[i + 1] == "{":
                            depth += 1
                            i += 2
                            continue
                        if text[i] == "}" and depth > 0:
                            depth -= 1
                            i += 1
                            continue
                        i += 1
                else:
                    out.append(ch)
                    i += 1
            return "".join(out)

        import_stmt_re = re.compile(
            r"""(?m)^\s*import\s+(?:(type)\s+)?(?:(?P<clause>[^;'"`]+?)\s+from\s+)?["'](?P<spec>[^"']+)["']"""
        )
        export_stmt_re = re.compile(
            r"""(?m)^\s*export\s+(?:(type)\s+)?(?P<clause>\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+["'](?P<spec>[^"']+)["']"""
        )
        dynamic_import_re = re.compile(r"""\bimport\s*\(\s*["'](?P<spec>[^"']+)["']\s*\)""")

        def has_runtime_binding(clause):
            if clause is None:
                return True
            stripped = clause.strip()
            if not stripped:
                return True
            named = re.fullmatch(r"\{([^}]*)\}", stripped, re.DOTALL)
            if named:
                items = [part.strip() for part in named.group(1).split(",") if part.strip()]
                return any(not re.match(r"^type\s+", item) for item in items)
            return True

        def resolve_local_import(from_file, spec):
            if spec.startswith("."):
                base = (from_file.parent / spec).resolve()
                for candidate in (base, base.with_suffix(".ts"), base.with_suffix(".tsx"), base / "index.ts"):
                    if candidate.is_file():
                        return candidate
                self.fail(f"broken relative import {spec!r} in {from_file}")
            for pkg_name, (pkg_dir, exports) in workspaces.items():
                if spec == pkg_name or spec.startswith(f"{pkg_name}/"):
                    sub = "." if spec == pkg_name else f"./{spec[len(pkg_name) + 1:]}"
                    if sub in exports:
                        target = (pkg_dir / exports[sub]).resolve()
                        if target.is_file():
                            return target
                    for pattern, mapped in exports.items():
                        if "*" in pattern:
                            pre, post = pattern.split("*", 1)
                            if sub.startswith(pre) and sub.endswith(post):
                                matched = sub[len(pre):len(sub) - len(post) if post else None]
                                target = (pkg_dir / mapped.replace("*", matched)).resolve()
                                if target.is_file():
                                    return target
                    self.fail(f"unresolved workspace import {spec!r} in {from_file}")
            return None

        seeds = sorted((root / "apps/bot/test/core/sim").rglob("*.ts"))
        self.assertTrue(seeds)
        visited = {seed.resolve() for seed in seeds}
        queue = list(visited)
        while queue:
            current = queue.pop(0)
            cleaned = strip_comments_and_templates(current.read_text(encoding="utf-8"))
            specs = []
            for match in import_stmt_re.finditer(cleaned):
                if match.group(1) != "type" and has_runtime_binding(match.group("clause")):
                    specs.append(match.group("spec"))
            for match in export_stmt_re.finditer(cleaned):
                if match.group(1) != "type" and has_runtime_binding(match.group("clause")):
                    specs.append(match.group("spec"))
            for match in dynamic_import_re.finditer(cleaned):
                specs.append(match.group("spec"))
            for spec in specs:
                target = resolve_local_import(current, spec)
                if target is not None and target not in visited:
                    visited.add(target)
                    queue.append(target)

        reachable = sorted(path.relative_to(root).as_posix() for path in visited)
        self.assertIn("apps/bot/test/run-effect.ts", reachable)
        self.assertIn("apps/bot/src/operation-layer.ts", reachable)
        self.assertIn("packages/ui/src/data-report.ts", reachable)

        missing_addon = [path for path in reachable if not classify([path])["addon"]]
        self.assertEqual(
            missing_addon,
            [],
            f"{len(missing_addon)} of {len(reachable)} files transitively imported by loot sim have addon=False: {missing_addon[:10]}",
        )
        self.assertEqual(
            classify(["apps/bot/test/run-effect.ts"]),
            result(check=True, addon=True, e2e_shards=BOT_E2E_SHARDS),
        )

        # Unrelated CSS, site, agent, relay, and /apply paths must remain minimal (addon=False, uploader_build=False).
        for minimal_no_e2e in ("packages/ui/src/styles.ts", "packages/ui/src/tokens.ts", "apps/site/src/page.ts"):
            with self.subTest(minimal_no_e2e=minimal_no_e2e):
                self.assertEqual(classify([minimal_no_e2e]), result(check=True))
                self.assertNotIn(minimal_no_e2e, reachable)

        for minimal_scoped, expected_shards in (
            ("apps/agent/src/main.ts", ADOPTION_E2E_SHARDS),
            ("apps/relay/src/main.ts", MENTIONS_E2E_SHARDS),
            ("packages/ui/src/apply.ts", APPLY_E2E_SHARDS),
            ("apps/bot/src/application.ts", APPLY_E2E_SHARDS),
            ("apps/bot/src/application-pages.ts", APPLY_E2E_SHARDS),
            ("apps/bot/src/apply-funnel.ts", APPLY_E2E_SHARDS),
        ):
            with self.subTest(minimal_scoped=minimal_scoped):
                self.assertEqual(classify([minimal_scoped]), result(check=True, e2e_shards=expected_shards))
                self.assertNotIn(minimal_scoped, reachable)

    def test_shared_core_and_dependencies_run_addon_uploader_and_all_e2e_shards(self):
        for path in ("packages/core/src/api.ts", "packages/core/src/pi-bot.ts", "package.json", "package-lock.json"):
            with self.subTest(path=path):
                self.assertEqual(classify([path]), NO_NIX)

        for path in ("apps/bot/src/stores/addon-sync-store.ts", "apps/bot/src/domain/addon-diagnostics.ts",
                     "apps/bot/test/core/sim/differential.test.ts"):
            with self.subTest(path=path):
                self.assertEqual(classify([path]), result(check=True, addon=True, e2e_shards=BOT_E2E_SHARDS))

    def test_the_generated_loot_guide_is_checked_by_the_addon_job(self):
        self.assertEqual(classify(["docs/discord-loot-guide-pin.md"]), result(check=True, addon=True))
        self.assertEqual(classify(["scripts/build-loot-guide.ts"]), result(check=True, addon=True))
        self.assertEqual(classify(["apps/bot/src/loot-guide-data.ts"]), result(check=True, addon=True, e2e_shards=BOT_E2E_SHARDS))
        self.assertEqual(classify(["apps/bot/src/loot-guide-data.tsx"]), result(check=True, addon=True, e2e_shards=BOT_E2E_SHARDS))

    def test_root_tsconfig_runs_all_worker_e2e_shards(self):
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
                self.assertEqual(classify([path, "apps/bot/src/index.ts"]), result(check=True, addon=True, e2e_shards=BOT_E2E_SHARDS))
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
        self.assertEqual(classify(["addon/check.sh", "apps/site/src/a.ts"]), result(check=True, addon=True, uploader_build=True))
        self.assertEqual(classify(["addon/check.sh", "apps/bot/src/a.ts"]), result(check=True, addon=True, uploader_build=True, e2e_shards=BOT_E2E_SHARDS))
        self.assertEqual(classify(["flake.nix", "apps/bot/src/a.ts"]), result(check=True, addon=True, uploader_build=True, e2e_shards=BOT_E2E_SHARDS, nix=True))
        self.assertEqual(classify([".envrc", "apps/site/src/a.ts"]), result(check=True, nix=True))
        self.assertEqual(classify(["tools/qm-uploader/main.go", ".envrc"]), result(check=True, addon=True, uploader_build=True, nix=True))
        self.assertEqual(classify(["packages/ui/src/a.ts", "apps/agent/src/a.ts"]), result(check=True, addon=True, e2e=True))
        self.assertEqual(classify(["packages/ui/src/apply.ts", "apps/agent/src/a.ts"]), result(check=True, e2e_shards=("apply", "adoption")))
        self.assertEqual(classify(["packages/ui/src/styles.ts", "packages/ui/src/apply.ts"]), result(check=True, e2e_shards=APPLY_E2E_SHARDS))

    def test_the_order_of_paths_does_not_matter(self):
        paths = ["README.md", "addon/check.sh", ".envrc", "apps/bot/src/a.ts", "apps/site/src/a.ts"]
        self.assertEqual(classify(paths), classify(list(reversed(paths))))
        self.assertEqual(classify(paths), result(check=True, addon=True, uploader_build=True, e2e_shards=BOT_E2E_SHARDS, nix=True))

    def test_missing_diff_needs_everything(self):
        self.assertEqual(classify([]), FULL)

    def test_result_has_expected_switches_and_shards_keys(self):
        self.assertEqual(set(classify(["README.md"])), {*NAMES, "e2e_shards"})


class PushTests(unittest.TestCase):
    def test_any_code_change_runs_everything(self):
        for paths in (["apps/site/src/page.ts"], ["packages/ui/src/styles.ts"], ["addon/check.sh"],
                      ["new-tool.conf"], ["README.md", "apps/agent/src/a.ts"],
                      ["docs/discord-loot-guide-pin.md"], ["verify/coherence.verify.json"]):
            with self.subTest(paths=paths):
                self.assertEqual(classify(paths, push=True), FULL)


class CommandLineTests(unittest.TestCase):
    def run_scope(self, stdin=b"", *args):
        done = subprocess.run([sys.executable, "-I", str(SCRIPT), *args], input=stdin,
                              capture_output=True, check=True)
        return dict(line.split("=", 1) for line in done.stdout.decode().splitlines() if line)

    def test_css_only_diff_prints_zero_e2e_addon_and_uploader_build(self):
        out = self.run_scope(b"packages/ui/src/styles.ts\0")
        self.assertEqual(out, {
            "check": "true",
            "addon": "false",
            "uploader_build": "false",
            "e2e": "false",
            "e2e_shards": "[]",
            "e2e_mentions": "false",
            "e2e_guild": "false",
            "e2e_apply": "false",
            "e2e_adoption": "false",
            "nix": "false",
        })

    def test_agent_only_and_apply_only_and_bot_only_print_exact_e2e_shards(self):
        agent = self.run_scope(b"apps/agent/src/worker.ts\0")
        self.assertEqual(json.loads(agent["e2e_shards"]), ["adoption"])
        self.assertEqual((agent["e2e"], agent["e2e_adoption"], agent["e2e_mentions"], agent["uploader_build"], agent["addon"]), ("true", "true", "false", "false", "false"))

        apply = self.run_scope(b"packages/ui/src/apply.ts\0")
        self.assertEqual(json.loads(apply["e2e_shards"]), ["apply"])
        self.assertEqual((apply["e2e"], apply["e2e_apply"], apply["e2e_adoption"], apply["uploader_build"], apply["addon"]), ("true", "true", "false", "false", "false"))

        bot = self.run_scope(b"apps/bot/src/index.ts\0")
        self.assertEqual(json.loads(bot["e2e_shards"]), ["mentions", "guild", "apply"])
        self.assertEqual((bot["e2e"], bot["e2e_adoption"], bot["uploader_build"], bot["addon"]), ("true", "false", "false", "true"))

    def test_names_with_newlines_are_one_path(self):
        out = self.run_scope(b"docs/a.md\0file\nname\0")
        self.assertEqual(out["check"], "true")
        self.assertEqual(out["addon"], "true")
        self.assertEqual(out["uploader_build"], "true")
        self.assertEqual(json.loads(out["e2e_shards"]), list(E2E_SHARDS))
        self.assertEqual(out["nix"], "false")

    def test_empty_input_and_full_run_everything(self):
        empty = self.run_scope(b"")
        self.assertEqual(json.loads(empty["e2e_shards"]), list(E2E_SHARDS))
        self.assertEqual((empty["check"], empty["addon"], empty["uploader_build"], empty["e2e"], empty["nix"]), ("true", "true", "true", "true", "true"))

        full = self.run_scope(b"README.md\0", "--full")
        self.assertEqual(json.loads(full["e2e_shards"]), list(E2E_SHARDS))
        self.assertEqual((full["agent_eval"], full["models"], full["uploader_macos"], full["uploader_build"]), ("true", "true", "false", "true"))

    def test_push_turns_every_switch_on_for_code_and_none_for_docs(self):
        pushed = self.run_scope(b"packages/ui/src/styles.ts\0", "--push")
        self.assertEqual(json.loads(pushed["e2e_shards"]), list(E2E_SHARDS))
        self.assertEqual((pushed["check"], pushed["addon"], pushed["uploader_build"], pushed["e2e"], pushed["nix"]), ("true", "true", "true", "true", "true"))

        for payload in (b"docs/a.md\0", b"SPEC.md\0LICENSE\0"):
            docs = self.run_scope(payload, "--push")
            self.assertEqual(json.loads(docs["e2e_shards"]), [])
            self.assertEqual((docs["check"], docs["addon"], docs["uploader_build"], docs["e2e"], docs["nix"]), ("false", "false", "false", "false", "false"))

    def test_documentation_only_prints_all_false(self):
        docs = self.run_scope(b"docs/a.md\0LICENSE\0")
        self.assertEqual(json.loads(docs["e2e_shards"]), [])
        self.assertEqual((docs["check"], docs["addon"], docs["uploader_build"], docs["e2e"], docs["nix"]), ("false", "false", "false", "false", "false"))

    def test_no_stage_turns_only_the_stage_and_all_shards_off(self):
        out = self.run_scope(b"package-lock.json\0", "--no-stage")
        self.assertEqual((out["check"], out["addon"], out["uploader_build"], out["e2e"], out["nix"]), ("true", "true", "true", "false", "false"))
        self.assertEqual(out["e2e_shards"], "[]")
        for shard in E2E_SHARDS:
            self.assertEqual(out[f"e2e_{shard}"], "false")

        full = self.run_scope(b"", "--full", "--no-stage")
        self.assertEqual((full["check"], full["addon"], full["uploader_build"], full["e2e"], full["nix"]), ("true", "true", "true", "false", "true"))
        self.assertEqual(full["e2e_shards"], "[]")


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
        return dict(line.split("=", 1) for line in done.stdout.splitlines() if line)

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
        self.assertEqual(self.scope(deployed, "--push"), {
            "check": "true",
            "addon": "true",
            "uploader_build": "true",
            "e2e": "true",
            "e2e_shards": '["mentions","guild","apply","adoption"]',
            "e2e_mentions": "true",
            "e2e_guild": "true",
            "e2e_apply": "true",
            "e2e_adoption": "true",
            "nix": "true",
            "agent_eval": "true",
            "models": "false",
            "uploader_macos": "false",
        })

    def test_unrelated_code_after_a_failed_agent_push_still_evaluates_the_agent(self):
        deployed = self.push("apps/bot/src/a.ts")
        self.push("apps/agent/src/b.ts")
        self.push("apps/site/src/c.ts")
        self.assertEqual(self.scope(deployed, "--push")["agent_eval"], "true")

    def test_docs_alone_when_production_is_current_run_nothing(self):
        self.push("apps/bot/src/a.ts")
        deployed = self.push("apps/bot/src/b.ts")
        self.push("docs/note.md")
        self.assertEqual(self.scope(deployed, "--push"), {
            "check": "false",
            "addon": "false",
            "uploader_build": "false",
            "e2e": "false",
            "e2e_shards": "[]",
            "e2e_mentions": "false",
            "e2e_guild": "false",
            "e2e_apply": "false",
            "e2e_adoption": "false",
            "nix": "false",
            "agent_eval": "false",
            "models": "false",
            "uploader_macos": "false",
        })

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
        scoped = self.scope("0" * 40, "--push")
        self.assertEqual(scoped["e2e"], "true")
        self.assertEqual(json.loads(scoped["e2e_shards"]), list(E2E_SHARDS))
        self.assertEqual(scoped["uploader_build"], "true")
        self.assertEqual(scoped["models"], "true")
        self.assertEqual(scoped["uploader_macos"], "false")


if __name__ == "__main__":
    unittest.main()
