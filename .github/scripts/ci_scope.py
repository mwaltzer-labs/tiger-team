"""Select CI work from changed paths. Unknown changes get the full check.

Four switches come out, each "true" or "false":

  check  lint, type check, unit tests, build (the whole check)
  addon  the addon tests and the loot sim (addon/check.sh)
  e2e    the deployed bot test on Cloudflare (the long job)
  nix    the flake check and the dev shells

Ordinary documentation changes turn all four off. The generated loot guide also runs the addon checks, and the generated agent tool access reference and test-checked Legendary chains design doc run check. The doc lint (the `docs` job in
ci.yml) runs on every change, so it still guards them.

A missing diff, --full, or a path that no rule names turns on check, addon
and e2e. Only a missing diff and --full also turn on nix, because an unknown
path cannot change the flake.

--push is for a push to main: any change that turns on one switch turns on all
four, so the run before a deploy covers what an earlier failed push skipped.
A documentation-only change still turns on none.

--base SHA reads the changed paths from `git diff SHA HEAD` and also prints
agent_eval, models (the lifecycle models) and uploader_macos (the Go uploader
job on the hosted macOS runner). --full prints all three as true. A push passes the last commit that
reached production, so a failed push cannot hide its changes from a later one.
A failed diff needs everything.

--no-stage turns e2e off. A pull request from Dependabot or a fork has no stage
credential; the push to main runs the stage before any deploy.
"""

import subprocess
import sys

NAMES = ("check", "addon", "e2e", "nix")

DOCS = {
    "README.md", "AGENTS.md", "CLAUDE.md", ".github/SECURITY.md", "LICENSE",
    "SPEC.md",
}


def switches(check=False, addon=False, e2e=False, nix=False):
    return {"check": check, "addon": addon, "e2e": e2e, "nix": nix}


EXACT = {
    # The addon checks compare the generated guide with its source.
    "apps/bot/src/loot-guide-data.ts": switches(check=True, addon=True, e2e=True),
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
    # The dev shell and the pinned toolchain. Node comes from flake.lock, so
    # a new lock can change every job.
    "flake.nix": switches(check=True, addon=True, nix=True),
    ".luacheckrc": switches(check=True, addon=True, nix=True),
    "flake.lock": switches(check=True, addon=True, e2e=True, nix=True),
    ".envrc": switches(check=True, nix=True),
    # Dependencies and the Node version range reach every job.
    "package.json": switches(check=True, addon=True, e2e=True),
    "package-lock.json": switches(check=True, addon=True, e2e=True),
    ".github/actionlint.yaml": switches(check=True, addon=True, e2e=True, nix=True),
}

PREFIXES = (
    # CI itself: every job and the flake check.
    (".github/workflows/", switches(check=True, addon=True, e2e=True, nix=True)),
    (".github/scripts/", switches(check=True, addon=True, e2e=True, nix=True)),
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
    ("addon/", switches(check=True, addon=True)),
    ("tools/qm-uploader/", switches(check=True, addon=True)),
    ("packages/core/", switches(check=True, addon=True, e2e=True)),
    ("packages/ui/", switches(check=True, e2e=True)),
    ("apps/bot/src/stores/", switches(check=True, addon=True, e2e=True)),
    ("apps/bot/src/domain/", switches(check=True, addon=True, e2e=True)),
    ("apps/bot/test/core/", switches(check=True, addon=True, e2e=True)),
    ("apps/bot/", switches(check=True, e2e=True)),
    ("apps/agent/", switches(check=True, e2e=True)),
    ("apps/relay/", switches(check=True, e2e=True)),
)

UNKNOWN = switches(check=True, addon=True, e2e=True)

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
        return switches(True, True, True, True)
    result = switches()
    for path in paths:
        if path not in EXACT and not is_coherence(path) and is_docs(path):
            continue
        for name, enabled in rule_for(path).items():
            result[name] = result[name] or enabled
    if push and any(result.values()):
        return switches(True, True, True, True)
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
    for name in NAMES:
        print(f"{name}={str(result[name]).lower()}")
    if base is not None:
        print(f"agent_eval={str(changed(base, AGENT_PATHS)).lower()}")
        print(f"models={str(changed(base, MODEL_PATHS)).lower()}")
        print("uploader_macos=false")
    elif "--full" in sys.argv:
        print("agent_eval=true")
        print("models=true")
        print("uploader_macos=false")
