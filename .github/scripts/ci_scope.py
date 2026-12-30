"""Select CI work from changed paths. Unknown changes get the full check.

Five primary switches and an exact E2E shard list come out:

  check           lint, type check, unit tests, JS build, round trips, Coherence, verify
  addon           the addon tests and the loot sim (addon/check.sh)
  uploader_build  the Go uploader vet, tests, and release download bundle (build-uploader)
  e2e             whether any deployed Cloudflare E2E shard runs
  e2e_shards      JSON array of exact E2E shards from (mentions, guild, apply, adoption)
  e2e_<shard>     per-shard boolean matching e2e_shards
  nix             the flake check and the dev shells

Ordinary documentation changes turn every switch off. The generated loot guide
also runs the addon checks, and the generated agent tool access reference and
test-checked design docs run check. The doc lint (the `docs` job in ci.yml)
runs on every change, so it still guards them.

A missing diff, --full, or a path that no rule names turns on check, addon,
uploader_build, and all four E2E shards. Only a missing diff and --full also
turn on nix, because an unknown path cannot change the flake.

--push is for a push to main: any change that turns on one switch turns on all
switches and all four E2E shards, so the run before a deploy covers what an
earlier failed push or narrow PR skipped. A documentation-only change still
turns on none.

--base SHA reads the changed paths from `git diff SHA HEAD` and also prints
agent_eval, models (the lifecycle models) and uploader_macos (the Go uploader
job on the hosted macOS runner). --full prints all three as true (with
uploader_macos kept false while the hosted macOS runner is disabled). A push
passes the last commit that reached production, so a failed push cannot hide
its changes from a later one. A failed diff needs everything.

--no-stage turns e2e and all e2e shards off. A pull request from Dependabot or
a fork has no stage credential; the push to main runs the stage before any
deploy.
"""

import json
import subprocess
import sys

E2E_SHARDS = ("mentions", "guild", "apply", "adoption")
BOT_E2E_SHARDS = ("mentions", "guild", "apply")
APPLY_E2E_SHARDS = ("apply",)
ADOPTION_E2E_SHARDS = ("adoption",)
MENTIONS_E2E_SHARDS = ("mentions",)

NAMES = ("check", "addon", "uploader_build", "e2e", "nix")

DOCS = {
    "README.md", "AGENTS.md", "CLAUDE.md", ".github/SECURITY.md", "LICENSE",
    "SPEC.md",
}


def normalize_e2e_shards(shards):
    requested = set(shards)
    unknown = sorted(requested - set(E2E_SHARDS))
    if unknown:
        raise ValueError(f"Unknown E2E shard(s): {', '.join(unknown)}")
    return tuple(shard for shard in E2E_SHARDS if shard in requested)


def switches(check=False, addon=False, uploader_build=False, e2e=False, nix=False, e2e_shards=None):
    if e2e_shards is None:
        resolved = E2E_SHARDS if e2e else ()
    else:
        resolved = normalize_e2e_shards(e2e_shards)
        if e2e and not resolved:
            raise ValueError("e2e=True cannot be combined with an empty e2e_shards tuple")
    return {
        "check": bool(check),
        "addon": bool(addon),
        "uploader_build": bool(uploader_build),
        "e2e": bool(resolved),
        "e2e_shards": resolved,
        "nix": bool(nix),
    }


EXACT = {
    # The addon checks compare the generated guide with its source.
    "apps/bot/src/loot-guide-data.ts": switches(check=True, addon=True, e2e_shards=BOT_E2E_SHARDS),
    # Imported directly by apps/bot/test/core/sim/ (loot simulation in addon/check.sh).
    "apps/bot/test/run-effect.ts": switches(check=True, addon=True, e2e_shards=BOT_E2E_SHARDS),
    "docs/discord-loot-guide-pin.md": switches(check=True, addon=True),
    "scripts/build-loot-guide.ts": switches(check=True, addon=True),
    "docs/agent-tool-access.md": switches(check=True),
    "docs/garden.md": switches(check=True),
    "docs/legendary-chains-design.md": switches(check=True),
    ".agents/hooks.json": switches(check=True),
    ".claude/settings.json": switches(check=True),
    ".codex/hooks.json": switches(check=True),
    ".github/dependabot.yml": switches(check=True),
    ".github/reviewed-install-scripts.txt": switches(check=True),
    "oxlint.config.ts": switches(check=True),
    # apps/agent/tsconfig.json extends the root tsconfig and Wrangler emits Worker JS using its options.
    "tsconfig.json": switches(check=True, e2e=True),
    "tools/vitest.effect.config.ts": switches(check=True),
    # Proven CSS and design-token-only inputs: site build, CSS hash test, and Playwright screenshots cover them without Cloudflare stages.
    "packages/ui/src/styles.ts": switches(check=True),
    "packages/ui/src/tokens.ts": switches(check=True),
    "packages/ui/test/design-tokens.test.ts": switches(check=True),
    # Application form and /apply page rendering: tested by the apply shard.
    "packages/ui/src/apply.ts": switches(check=True, e2e_shards=APPLY_E2E_SHARDS),
    "packages/ui/src/apply-script.ts": switches(check=True, e2e_shards=APPLY_E2E_SHARDS),
    "packages/ui/src/apply-types.ts": switches(check=True, e2e_shards=APPLY_E2E_SHARDS),
    "packages/ui/test/apply.test.ts": switches(check=True, e2e_shards=APPLY_E2E_SHARDS),
    "packages/ui/test/apply-script.test.ts": switches(check=True, e2e_shards=APPLY_E2E_SHARDS),
    "apps/bot/src/application.ts": switches(check=True, e2e_shards=APPLY_E2E_SHARDS),
    "apps/bot/src/application-pages.ts": switches(check=True, e2e_shards=APPLY_E2E_SHARDS),
    "apps/bot/src/apply-funnel.ts": switches(check=True, e2e_shards=APPLY_E2E_SHARDS),
    # Shared bot/Pi infrastructure modules imported by apps/agent/alchemy.run.ts and apps/agent/scripts/.
    "apps/bot/alchemy.run.ts": switches(check=True, e2e=True),
    "apps/bot/protect-production.ts": switches(check=True, e2e=True),
    "apps/bot/stage-state.ts": switches(check=True, e2e=True),
    "apps/bot/sentry-env.ts": switches(check=True, e2e=True),
    "apps/bot/test-stage.ts": switches(check=True, e2e=True),
    "apps/bot/sentry-debug-id.ts": switches(check=True, e2e=True),
    "apps/bot/scripts/production-release.ts": switches(check=True, e2e=True),
    "apps/bot/scripts/upload-sourcemaps.ts": switches(check=True, e2e=True),
    # The dev shell and the pinned toolchain. Node comes from flake.lock, so
    # a new lock can change every job.
    "flake.nix": switches(check=True, addon=True, uploader_build=True, nix=True),
    ".luacheckrc": switches(check=True, addon=True, nix=True),
    "flake.lock": switches(check=True, addon=True, uploader_build=True, e2e=True, nix=True),
    ".envrc": switches(check=True, nix=True),
    # Dependencies and the Node version range reach every job.
    "package.json": switches(check=True, addon=True, uploader_build=True, e2e=True),
    "package-lock.json": switches(check=True, addon=True, uploader_build=True, e2e=True),
    ".github/actionlint.yaml": switches(check=True, addon=True, uploader_build=True, e2e=True, nix=True),
}

PREFIXES = (
    # CI itself: every job and the flake check.
    (".github/workflows/", switches(check=True, addon=True, uploader_build=True, e2e=True, nix=True)),
    (".github/scripts/", switches(check=True, addon=True, uploader_build=True, e2e=True, nix=True)),
    ("apps/site/", switches(check=True)),
    ("spec/", switches(check=True)),
    ("scripts/", switches(check=True)),
    ("verify/", switches(check=True)),
    (".opencode/", switches(check=True)),
    (".pi/", switches(check=True)),
    ("packages/capability/", switches(check=True)),
    ("tools/oxlint/", switches(check=True)),
    ("tools/architecture/", switches(check=True)),
    ("tools/infra-contract/", switches(check=True)),
    ("tools/capabilities/", switches(check=True)),
    ("tools/lifecycle-models/", switches(check=True)),
    ("tools/conformance/", switches(check=True)),
    ("tools/coherence/", switches(check=True)),
    ("addon/", switches(check=True, addon=True, uploader_build=True)),
    ("tools/qm-uploader/", switches(check=True, addon=True, uploader_build=True)),
    ("packages/core/", switches(check=True, addon=True, uploader_build=True, e2e=True)),
    ("packages/ui/", switches(check=True, e2e_shards=BOT_E2E_SHARDS)),
    ("apps/bot/src/stores/", switches(check=True, addon=True, e2e_shards=BOT_E2E_SHARDS)),
    ("apps/bot/src/domain/", switches(check=True, addon=True, e2e_shards=BOT_E2E_SHARDS)),
    ("apps/bot/test/core/", switches(check=True, addon=True, e2e_shards=BOT_E2E_SHARDS)),
    ("apps/bot/", switches(check=True, e2e_shards=BOT_E2E_SHARDS)),
    ("apps/agent/", switches(check=True, e2e_shards=ADOPTION_E2E_SHARDS)),
    ("apps/relay/", switches(check=True, e2e_shards=MENTIONS_E2E_SHARDS)),
)

UNKNOWN = switches(check=True, addon=True, uploader_build=True, e2e=True)

AGENT_PATHS = (
    "apps/agent/src", "apps/bot/skills", "apps/bot/src/capabilities", "apps/bot/src/cartridges",
    "apps/bot/src/cartridges.ts", "apps/bot/src/cartridges-runtime.ts", "apps/bot/src/agent-*.ts",
    "apps/bot/src/*-tools.ts", "apps/bot/src/game-lookup.ts", "apps/bot/src/web-research.ts",
    "apps/bot/src/system-skills-data.ts", "packages/capability", "packages/core/src/pi-bot.ts",
    "packages/core/src/pi-tools-client.ts",
)

# What the lifecycle models read: the modules, the models, their runner and its packages.
MODEL_PATHS = (
    "packages/core/src/lifecycle", "packages/core/package.json", "spec/lifecycle", "tools/lifecycle-models",
    "verify/lifecycle-models.verify.json", "verify/tsconfig.lifecycle-models.json", "package.json", "package-lock.json",
)


# What the hosted macOS runner tests: the Go programs and the installers it runs.
UPLOADER_MACOS_PATHS = ("tools/qm-uploader", ".github/scripts/install-go.sh", ".github/scripts/install-rcodesign.sh")


def is_docs(path):
    return path in DOCS or path.startswith("docs/")


def is_coherence(path):
    return path.endswith(".spec.md") or path == "coherence.config.json" or path.endswith("/coherence.config.json")


def rule_for(path):
    if path in EXACT:
        return EXACT[path]
    if is_coherence(path):
        return switches(check=True)
    for prefix, rule in PREFIXES:
        if path.startswith(prefix):
            return rule
    return UNKNOWN


def classify(paths, push=False):
    if not paths:
        return switches(check=True, addon=True, uploader_build=True, e2e=True, nix=True)
    check = False
    addon = False
    uploader_build = False
    nix = False
    shards = set()
    for path in paths:
        if path not in EXACT and not is_coherence(path) and is_docs(path):
            continue
        rule = rule_for(path)
        check = check or rule["check"]
        addon = addon or rule["addon"]
        uploader_build = uploader_build or rule["uploader_build"]
        nix = nix or rule["nix"]
        shards.update(rule["e2e_shards"])
    result = switches(
        check=check,
        addon=addon,
        uploader_build=uploader_build,
        nix=nix,
        e2e_shards=shards,
    )
    if push and any(result.values()):
        return switches(check=True, addon=True, uploader_build=True, e2e=True, nix=True)
    return result


def changed_paths(base, head="HEAD"):
    done = subprocess.run(["git", "diff", "--name-only", "--no-renames", "-z", base, head], stdout=subprocess.PIPE)
    if done.returncode:
        return []
    return [p.decode("utf-8", errors="surrogateescape") for p in done.stdout.split(b"\0") if p]


def changed(base, paths):
    return subprocess.run(["git", "diff", "--quiet", base, "HEAD", "--", *paths]).returncode != 0


def option(name):
    return sys.argv[sys.argv.index(name) + 1] if name in sys.argv else None


if __name__ == "__main__":
    base = option("--base")
    if "--full" in sys.argv:
        paths = []
    elif base is not None:
        paths = changed_paths(base)
    else:
        paths = [
            p.decode("utf-8", errors="surrogateescape")
            for p in sys.stdin.buffer.read().split(b"\0") if p
        ]
    result = classify(paths, push="--push" in sys.argv)
    if "--no-stage" in sys.argv:
        result["e2e"] = False
        result["e2e_shards"] = ()
    for name in NAMES:
        print(f"{name}={str(result[name]).lower()}")
    print(f"e2e_shards={json.dumps(list(result['e2e_shards']), separators=(',', ':'))}")
    selected_shards = set(result["e2e_shards"])
    for shard in E2E_SHARDS:
        print(f"e2e_{shard}={str(shard in selected_shards).lower()}")
    if base is not None:
        print(f"agent_eval={str(changed(base, AGENT_PATHS)).lower()}")
        print(f"models={str(changed(base, MODEL_PATHS)).lower()}")
        print("uploader_macos=false")
    elif "--full" in sys.argv:
        print("agent_eval=true")
        print("models=true")
        print("uploader_macos=false")
