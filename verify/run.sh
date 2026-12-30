#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# Run from the project Nix shell: nix develop --command bash verify/run.sh [--dry-run] [--skip-covered] [--addon-job|--skip-addon-scope] [--uploader-job|--skip-uploader-scope] [--jobs N] [--report PATH] [--shard LABEL] [--command-timeout SECONDS] [family ...]
exec python3 - "$@" <<'PY'
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from fnmatch import fnmatchcase
from functools import cache
from glob import glob
from pathlib import Path

DEFAULT_JOBS = min(4, max(1, os.cpu_count() or 1))
USAGE = "usage: verify/run.sh [--dry-run] [--skip-covered] [--addon-job|--skip-addon-scope] [--uploader-job|--skip-uploader-scope] [--jobs N] [--report PATH] [--shard LABEL] [--command-timeout SECONDS] [family ...]"

ADDON_ROOT_ARG = "addon/TigerQuartermaster"
ADDON_ROOT_TESTS = frozenset({
    "addon/test/client.test.lua",
    "addon/test/manifest.test.lua",
    "addon/test/ordergossip.test.lua",
    "addon/test/restricted-values.test.lua",
    "addon/test/stress.test.lua",
})
ADDON_SHELL_CHECKS = frozenset({
    "addon/check.sh",
    "addon/test/qa-controls.sh",
    "addon/test/qa-mutations.sh",
})
FORBIDDEN_ENV = ("UPDATE_RELEASE_SUM", "GOFLAGS")
FORBIDDEN_CHECK_ENV = ("UPDATE_RELEASE_SUM", "GOFLAGS", "GOENV")


class Terminated(BaseException):
    def __init__(self, signum):
        super().__init__(signum)
        self.signum = signum


def handle_termination(signum, _frame):
    raise Terminated(signum)

# Checks that change no repository file (shell tests write only to mktemp).
# A focused run skips a repeat of one that passed and may run consecutive
# read-only checks concurrently until a command outside these lists runs.
EXACT_ROOT_REUSABLE = frozenset({
    ("npm", "run", "check:docs"),
    ("npm", "run", "check:public-hygiene"),
    ("npm", "run", "check:resolved"),
    ("npm", "run", "typecheck"),
    ("node", "tools/infra-contract/check.ts"),
    ("node", "scripts/build-loot-guide.ts", "--check"),
    ("luacheck", "--no-cache", "--config", ".luacheckrc", "addon/TigerQuartermaster"),
    ("bash", "-euo", "pipefail", "-c", "git ls-files -z '*.sh' | xargs -0 shellcheck --severity=error"),
    ("sh", "-c", 'test -z "$(gofmt -l tools/qm-uploader/internal tools/qm-uploader/cmd)"'),
})

PREFIX_ROOT_REUSABLE = (
    (("npm", "run", "lint", "--"), {"--deny-warnings"}),
    (("npm", "run", "lint"), set()),
    (("node", "tools/architecture/check.ts"), {"--json"}),
    (("bash", "verify/run.sh", "--dry-run"), set()),
    (("lua", "addon/test/qa/run.lua"), {"--profile", "--stop-at", "--sim-only", "--no-shrink", "--perf-only", "--perf-runs"}),
)

PREFIX_ANY_CWD_REUSABLE = (
    (("node", "--test"), {"--test-name-pattern", "--experimental-strip-types"}),
    (("node", "node_modules/typescript-compiler/bin/tsc", "--noEmit"), {"--project", "-p"}),
    (("luac", "-p"), set()),
    (("go", "test"), {"-C", "--C", "-run", "--run", "-test.run", "--test.run", "-skip", "--skip", "-test.skip", "--test.skip", "-parallel", "-count", "-json", "--json", "-test.json", "--test.json"}),
    (("go", "vet"), {"-C", "--C"}),
    (("actionlint",), {"-config-file"}),
    (("shellcheck",), {"--severity", "-S", "-x", "-e"}),
    (("python3", "-m", "unittest"), {"-s", "-p"}),
    (("sh", "-n"), set()),
)

WRAPPERS = frozenset({"env", "bash", "sh", "dash", "zsh", "npm", "npx", "pnpm", "yarn", "timeout", "nix", "command", "nice", "nohup"})
NODE_TEST_RE = re.compile(r"(?:^|[\s'\"`(/;&|])node['\"`]?(?:\s+[^\n;&|]*?)?\s--test(?=$|[\s'\"`;&|])")
GO_TEST_RE = re.compile(r"(?:^|[\s'\"`(/;&|])go['\"`]?(?:\s+(?:--?C(?:=\S+|\s+\S+)))?\s+test(?=$|[\s'\"`;&|])")
VITEST_RE = re.compile(r"(?:^|[\s'\"`(/;&|])vitest(?:\.[cm]?js)?(?=$|[\s'\"`;&|])")

# Node exits 0 and emits a file-level test:pass (no entryFile, name is the
# relative or absolute file path) when a filtered node --test run matches zero
# tests, so the text summary still shows "tests 1". Count only real test cases
# through the shared reporter module in .github/scripts/run-counted-node-test.mjs.
TEST_COUNTER_URL = (Path.cwd() / ".github" / "scripts" / "run-counted-node-test.mjs").resolve().as_uri()


@cache
def node_value_flags():
    try:
        help_text = subprocess.check_output(["node", "--help"], text=True, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.CalledProcessError):
        return frozenset()
    flags = set()
    for line in help_text.splitlines():
        match = re.match(r"^\s{2}((?:-[A-Za-z]|--[a-z0-9-]+)(?:,\s*(?:-[A-Za-z]|--[a-z0-9-]+))*)(=|\s+\[\.\.\.\])", line)
        if not match:
            continue
        for part in match.group(1).split(","):
            flags.add(part.strip())
    # Node lists this boolean flag on the same help line as --experimental-config-file=....
    flags.discard("--experimental-default-config-file")
    return frozenset(flags)


def parse_node_test(command):
    if not command or os.path.basename(command[0]) != "node" or "--test" not in command[1:]:
        return None
    has_test = False
    reporters = 0
    destinations = 0
    has_concurrency = False
    i = 1
    while i < len(command):
        arg = command[i]
        if arg in ("--", "-") or not arg.startswith("-"):
            break
        raw_flag, sep, _ = arg.partition("=")
        # Node treats underscores as hyphens in long CLI option names.
        flag = f"--{raw_flag[2:].replace('_', '-')}" if raw_flag.startswith("--") else raw_flag
        if flag == "--test" and not sep:
            has_test = True
        elif flag == "--test-reporter":
            reporters += 1
        elif flag == "--test-reporter-destination":
            destinations += 1
        elif flag == "--test-concurrency":
            has_concurrency = True
        if (
            not sep
            and flag not in ("--test", "--test-only")
            and i + 1 < len(command)
            and not command[i + 1].startswith("-")
            and flag in node_value_flags()
        ):
            i += 2
        else:
            i += 1
    return (reporters, destinations, has_concurrency) if has_test else None


def with_test_counter(command, count_path, reporters, destinations, concurrency=None):
    extra = [f"--test-reporter={TEST_COUNTER_URL}", f"--test-reporter-destination={count_path}"]
    if concurrency is not None:
        extra.append(f"--test-concurrency={concurrency}")
    if reporters == 0 and destinations == 0:
        extra = ["--test-reporter=spec", "--test-reporter-destination=stdout", *extra]
    elif destinations == 0:
        extra.extend(["--test-reporter-destination=stdout"] * reporters)
    return [command[0], *extra, *command[1:]]


def check_node_test_count(family, shown, count_path):
    try:
        counts = json.loads(Path(count_path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return f"check failed in family {family}: could not read test count: {shown}"
    passed = counts.get("passed") if isinstance(counts, dict) else None
    if not isinstance(counts, dict) or counts.get("sawSummary") is not True or type(passed) is not int:
        return f"check failed in family {family}: could not read test count: {shown}"
    if passed == 0:
        details = []
        if counts.get("skipped"):
            details.append(f"{counts['skipped']} skipped")
        if counts.get("todo"):
            details.append(f"{counts['todo']} todo")
        suffix = f" ({', '.join(details)})" if details else ""
        return f"check failed in family {family}: ran 0 passing tests{suffix}: {shown}"
    return None


def resolve_commit_sha():
    try:
        result = subprocess.run(["git", "rev-parse", "HEAD"], capture_output=True, text=True)
    except OSError:
        result = None
    if result is not None and result.returncode == 0 and result.stdout.strip():
        sha = result.stdout.strip()
        try:
            dirty = subprocess.run(
                ["git", "status", "--porcelain", "--untracked-files=normal"],
                capture_output=True,
                text=True,
            )
        except OSError:
            return f"{sha}-dirty"
        if dirty.returncode != 0 or dirty.stdout.strip():
            return f"{sha}-dirty"
        return sha
    return os.environ.get("GITHUB_SHA", "").strip()


class ReportTracker:
    def __init__(self, path, shard, expected_families, plan):
        self.path = path
        self.shard = shard
        self.expected_families = list(expected_families)
        self.remaining = {family: 0 for family in self.expected_families}
        for family, _, _, _ in plan:
            if family in self.remaining:
                self.remaining[family] += 1
        self.completed = []
        self.skipped = []
        self.failed = []
        self.started = time.monotonic()

    def mark_covered_families_skipped(self):
        for family in self.expected_families:
            if self.remaining[family] == 0 and family not in self.skipped:
                self.skipped.append(family)

    def record_pass(self, family):
        if family not in self.remaining:
            return
        self.remaining[family] -= 1
        if self.remaining[family] == 0 and family not in self.failed and family not in self.completed:
            self.completed.append(family)

    def record_fail(self, family):
        if family not in self.failed:
            self.failed.append(family)

    def write(self, status):
        if self.path is None:
            return
        payload = {
            "commit_sha": resolve_commit_sha(),
            "shard": self.shard,
            "expected_families": self.expected_families,
            "completed_families": self.completed,
            "skipped_families": self.skipped,
            "failed_families": self.failed,
            "duration_ms": int((time.monotonic() - self.started) * 1000),
            "status": status,
        }
        target = Path(self.path)
        target.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_path = tempfile.mkstemp(prefix=".verify-report-", suffix=".json", dir=str(target.parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(payload, handle, indent=2)
                handle.write("\n")
            os.replace(tmp_path, target)
        except BaseException:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise


def run_node_tests(family, argv, run_env, cwd, shown, reporters, destinations, command_timeout, tracker):
    fd, count_path = tempfile.mkstemp(prefix="verify-count-", suffix=".json")
    os.close(fd)
    cmd = with_test_counter(argv, count_path, reporters, destinations)
    try:
        try:
            status, timed_out = run_foreground(cmd, cwd, run_env, command_timeout)
        except OSError as error:
            tracker.record_fail(family)
            tracker.write("failed")
            stop(f"check failed in family {family}: {shown}: {error.strerror}", 1)
        if timed_out:
            tracker.record_fail(family)
            tracker.write("timed_out")
            stop(f"check timed out in family {family} after {command_timeout}s: {shown}", 124)
        if status != 0:
            tracker.record_fail(family)
            tracker.write("failed")
            stop(f"check failed in family {family} with exit status {status}: {shown}", 1)
        error = check_node_test_count(family, shown, count_path)
    finally:
        try:
            os.unlink(count_path)
        except OSError:
            pass
    if error is not None:
        tracker.record_fail(family)
        tracker.write("failed")
        stop(error, 1)
    tracker.record_pass(family)


def read_json(path):
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


@cache
def package_script(base_dir, workspace, name):
    base = Path(base_dir)
    target = read_json(base / "package.json")
    if target is None:
        return None
    if workspace:
        direct = base / workspace / "package.json"
        candidates = [direct]
        for pattern in target.get("workspaces", []) if isinstance(target.get("workspaces"), list) else []:
            if isinstance(pattern, str):
                candidates.extend(sorted(p / "package.json" for p in base.glob(pattern) if p.is_dir()))
        target = next((d for c in candidates if (d := read_json(c)) and (d.get("name") == workspace or c == direct)), None)
    scripts = target.get("scripts") if isinstance(target, dict) else None
    value = scripts.get(name) if isinstance(scripts, dict) else None
    return value if isinstance(value, str) else None


def hidden_test_runner(argv, cwd):
    program = os.path.basename(argv[0])
    if program in WRAPPERS:
        joined = " ".join(argv)
        if NODE_TEST_RE.search(joined):
            return "node --test"
        if GO_TEST_RE.search(joined) and parse_go_command(argv) is None:
            return "go test"
        if VITEST_RE.search(joined) and parse_vitest_run(argv) is None:
            return "vitest"
    if program not in ("npm", "pnpm", "yarn"):
        return None
    workspace = None
    pos = []
    it = iter(argv[1:])
    for arg in it:
        if arg == "--":
            break
        if arg in ("-w", "--workspace"):
            workspace = next(it, None)
        elif arg.startswith("--workspace="):
            workspace = arg.partition("=")[2]
        elif arg in ("--prefix", "-C"):
            next(it, None)
        elif not arg.startswith("-"):
            pos.append(arg)
    if pos[:1] in (["test"], ["t"], ["tst"]):
        name = "test"
    elif len(pos) >= 2 and pos[0] in ("run", "run-script"):
        name = pos[1]
    else:
        return None
    script = package_script(cwd or ".", workspace, name)
    if (script is None and name == "test") or (script is not None and bool(NODE_TEST_RE.search(script))):
        return "node --test"
    if script is not None and bool(GO_TEST_RE.search(script)):
        return "go test"
    if script is not None and bool(VITEST_RE.search(script)) and parse_vitest_run(argv) is None:
        return "vitest"
    return None


def unwrap_addon_wrapper(argv):
    timeout_s = None
    inner = argv
    if len(inner) >= 3 and inner[0] == "timeout" and inner[1].isdigit() and int(inner[1]) > 0:
        timeout_s = int(inner[1])
        inner = inner[2:]
    if len(inner) >= 5 and inner[:3] == ("nix", "develop", ".#addon") and inner[3] in ("--command", "-c"):
        inner = inner[4:]
    return inner, timeout_s


AGENT_TYPES_CHECK = ("npm", "run", "types", "--workspace", "@tiger/agent")
AGENT_TYPES_IMMUNE_PROGRAMS = frozenset({"actionlint", "lua", "luac", "luacheck", "go", "shellcheck"})


def canonical_argv(argv, cwd=None):
    if cwd is None and argv == ("lua", "addon/test/client.test.lua"):
        return ("lua", "addon/test/client.test.lua", ADDON_ROOT_ARG)
    if parse_node_test(argv) is not None:
        out = [argv[0]]
        i = 1
        while i < len(argv):
            arg = argv[i]
            if arg in ("--", "-") or not arg.startswith("-"):
                out.extend(argv[i:])
                break
            raw_flag, sep, val = arg.partition("=")
            flag = f"--{raw_flag[2:].replace('_', '-')}" if raw_flag.startswith("--") else raw_flag
            if flag in ("--test-name-pattern", "--test-skip-pattern"):
                if sep:
                    out.append(f"{flag}={val}")
                    i += 1
                elif i + 1 < len(argv) and not argv[i + 1].startswith("-"):
                    out.append(f"{flag}={argv[i + 1]}")
                    i += 2
                else:
                    out.append(arg)
                    i += 1
            elif (
                not sep
                and flag not in ("--test", "--test-only")
                and i + 1 < len(argv)
                and not argv[i + 1].startswith("-")
                and flag in node_value_flags()
            ):
                out.append(arg)
                out.append(argv[i + 1])
                i += 2
            else:
                out.append(arg)
                i += 1
        return tuple(out)
    return argv


def unaffected_by_agent_types(key):
    argv, _, cwd = key
    if not argv:
        return False
    program = os.path.basename(argv[0])
    if program in AGENT_TYPES_IMMUNE_PROGRAMS:
        return True
    if argv[:2] == ("sh", "-n") or argv == ("sh", "-c", 'test -z "$(gofmt -l tools/qm-uploader/internal tools/qm-uploader/cmd)"'):
        return True
    if argv == ("bash", "-euo", "pipefail", "-c", "git ls-files -z '*.sh' | xargs -0 shellcheck --severity=error"):
        return True
    if cwd is None and parse_node_test(argv) is not None:
        files = test_files(argv[1:], cwd)
        return bool(files) and all(file == "apps/bot/test/core/data.test.ts" for file in files)
    return False


def invalidate_passed(passed, argv, cwd):
    if cwd is None and argv == AGENT_TYPES_CHECK:
        for key in [k for k in passed if not unaffected_by_agent_types(k)]:
            passed.pop(key, None)
        return
    passed.clear()


def timeout_covered(previous, current):
    return current is None or (previous is not None and previous <= current)


def record_timeout(table, key, current):
    if key not in table or (current is not None and (table[key] is None or current < table[key])):
        table[key] = current


def flags_allowed(argv, prefix, flags):
    return all(arg.partition("=")[0] in flags for arg in argv[len(prefix):] if arg.startswith("-"))


def reusable(argv, env, cwd):
    if any(k in ("NODE_OPTIONS", *FORBIDDEN_CHECK_ENV) for k, _ in env):
        return False
    if cwd is None:
        if argv in EXACT_ROOT_REUSABLE:
            return True
        if len(argv) == 2 and argv[0] in ("lua", "sh") and ".." not in Path(argv[1]).parts:
            if fnmatchcase(argv[1], f"addon/test/*.test.{argv[0]}"):
                return True
        if len(argv) == 2 and argv[0] == "sh" and argv[1] in ADDON_SHELL_CHECKS:
            return True
        if len(argv) == 3 and argv[0] == "lua" and argv[1] in ADDON_ROOT_TESTS and argv[2] == ADDON_ROOT_ARG:
            return True
        if (
            len(argv) == 5
            and argv[0] == "lua"
            and argv[1] == "addon/test/client.test.lua"
            and argv[2] == ADDON_ROOT_ARG
            and argv[3] in ("filter", "--coherence")
            and bool(argv[4])
        ):
            return True
        for prefix, flags in PREFIX_ROOT_REUSABLE:
            if argv[:len(prefix)] == prefix:
                return flags_allowed(argv, prefix, flags)
    if len(argv) >= 4 and argv[0] == "go" and argv[1] in ("-C", "--C") and not argv[2].startswith("-") and argv[3] in ("test", "vet"):
        normalized = ("go", argv[3], *argv[4:])
    elif len(argv) >= 3 and argv[0] == "go" and argv[1].startswith(("-C=", "--C=")) and argv[2] in ("test", "vet"):
        normalized = ("go", argv[2], *argv[3:])
    else:
        normalized = argv
    for prefix, flags in PREFIX_ANY_CWD_REUSABLE:
        if normalized[:len(prefix)] == prefix:
            return flags_allowed(normalized, prefix, flags)
    return False

# --skip-covered leaves out a check that another CI job already runs on the same
# commit, so the CI verify job runs only what no other job runs. The addon
# checks count as covered only with --addon-job, which CI passes when it runs
# the addon job. The nightly run has no such flag and runs every check.
CI_COMMANDS = frozenset({
    ("npm", "run", "build"),
    ("npm", "run", "build:site"),
    ("npm", "run", "build", "--workspace", "@tiger/agent"),
    ("npm", "run", "check:docs"),
    ("npm", "run", "check:specs"),
    ("npm", "run", "test:effect"),
    ("npm", "run", "test:tear"),
    ("npm", "run", "typecheck"),
    ("npm", "run", "typecheck:effect"),
    ("npm", "run", "typecheck", "--workspace", "@tiger/agent"),
    ("npm", "run", "typecheck", "--workspace", "@tiger/site"),
    ("node", "node_modules/typescript-compiler/bin/tsc", "--noEmit", "-p", "packages/core/tsconfig.build.json"),
    ("node", "node_modules/typescript-compiler/bin/tsc", "--noEmit", "--project", "packages/core/tsconfig.build.json"),
    ("sh", "tools/coherence/check.sh"),
    ("sh", "addon/test/crafts-roundtrip.test.sh"),
    ("sh", "addon/test/work-orders-roundtrip.test.sh"),
    ("sh", "addon/test/ledger-roundtrip.test.sh"),
    ("sh", "addon/test/gear-roundtrip.test.sh"),
    ("sh", "addon/test/diagnostics-roundtrip.test.sh"),
})
ADDON_CHECK = ("sh", "addon/check.sh")
CI_FAMILIES = frozenset({"lifecycle-models"})
CI_LEGENDARY_FILES = ("apps/bot/test/core/legendary-data.test.ts", "apps/bot/test/core/legendary-rollover.test.ts")
CI_EXTRA_TEST_GLOBS = (
    "apps/agent/test/*.test.ts",
    "apps/site/src/lib/*.test.ts",
    "scripts/*.test.ts",
    "tools/oxlint/tiger/*.test.ts",
    "tools/oxlint/anti-slop/**/*.test.ts",
)
NODE_TEST_FILTER_FLAGS = frozenset({"--test-name-pattern", "--test-skip-pattern", "--test-only"})
NODE_TEST_VALUE_FLAGS = frozenset({"--test-name-pattern", "--test-skip-pattern", "--test-reporter", "--test-reporter-destination"})
VITEST_PREFIX = ("node", "node_modules/vitest/vitest.mjs", "run", "--config", "tools/vitest.effect.config.ts")


def glob_regex(pattern):
    out = ""
    i = 0
    while i < len(pattern):
        if pattern.startswith("**/", i):
            out += "(?:.*/)?"
            i += 3
        elif pattern.startswith("**", i):
            out += ".*"
            i += 2
        elif pattern[i] == "*":
            out += "[^/]*"
            i += 1
        else:
            out += re.escape(pattern[i])
            i += 1
    return re.compile(out + r"\Z")


def matches_any(path, patterns):
    return any(glob_regex(pattern).match(path) for pattern in patterns)


@cache
def ci_node_test_globs():
    scripts = (read_json(Path("package.json")) or {}).get("scripts", {})
    return tuple(re.findall(r"[\w./*-]+\.test\.ts", scripts.get("test", ""))) + CI_EXTRA_TEST_GLOBS


@cache
def ci_vitest_globs():
    try:
        text = Path("tools/vitest.effect.config.ts").read_text(encoding="utf-8")
    except OSError:
        return ()
    return tuple(re.findall(r'"([^"]+\.effect\.test\.ts)"', text))


@cache
def ci_addon_commands():
    commands = set()
    try:
        lines = Path("addon/check.sh").read_text(encoding="utf-8").splitlines()
    except OSError:
        return frozenset()
    for line in lines:
        words = shlex.split(line, comments=True)
        if len(words) > 1 and words[0] == "run" and not any("$" in word or "*" in word for word in words):
            commands.add(canonical_argv(tuple(words[1:])))
    return frozenset(commands)


def under(cwd, path):
    return os.path.normpath(os.path.join(cwd or "", path))


def test_files(argv, cwd):
    files = []
    skip = False
    for arg in argv:
        if skip:
            skip = False
        elif arg in NODE_TEST_VALUE_FLAGS:
            skip = True
        elif not arg.startswith("-"):
            files.append(under(cwd, arg))
    return files


def existing_files(files):
    found = [[file] if os.path.exists(file) else sorted(glob(file, recursive=True)) for file in files]
    return [match for group in found for match in group] if all(found) else []


def filters_tests(argv):
    return any(arg.partition("=")[0].replace("_", "-") in NODE_TEST_FILTER_FLAGS for arg in argv)


def path_is_ignored_by_lint(paths):
    for path in paths:
        parts = Path(path).parts
        if ".." in parts or "node_modules" in parts or "dist" in parts or ".wrangler" in parts:
            return True
    try:
        result = subprocess.run(
            ["git", "check-ignore", "-q", "--", *paths],
            capture_output=True,
            text=True,
        )
    except OSError:
        return False
    return result.returncode == 0


def covered_npm_lint(argv):
    if argv[:3] != ("npm", "run", "lint"):
        return False
    if len(argv) == 3:
        return True
    if argv[3] != "--":
        return False
    flags = [arg for arg in argv[4:] if arg.startswith("-")]
    if not all(flag == "--deny-warnings" for flag in flags):
        return False
    targets = [arg for arg in argv[4:] if not arg.startswith("-")]
    if not targets:
        return True
    resolved = existing_files(targets)
    return bool(resolved) and not path_is_ignored_by_lint(resolved)


def covered_legendary_save(argv, env):
    return (
        env == (("QM_LEGENDARY_SERIALIZATION", "1"),)
        and argv[:3] == ("node", "--test", "--test-name-pattern=Lua saves reach")
        and argv[3:] == CI_LEGENDARY_FILES
    )


def covered_unittest_discover(argv):
    if argv[:6] != ("python3", "-m", "unittest", "discover", "-s", ".github/scripts"):
        return False
    rest = argv[6:]
    if len(rest) == 2 and rest[0] in ("-p", "--pattern"):
        pattern = rest[1]
    elif len(rest) == 1 and rest[0].startswith(("-p=", "--pattern=")):
        pattern = rest[0].partition("=")[2]
    else:
        return False
    if not pattern or "/" in pattern or "\\" in pattern:
        return False
    if not (pattern.startswith("test_") and pattern.endswith(".py")):
        return False
    scripts_dir = Path(".github/scripts")
    if not scripts_dir.is_dir():
        return False
    return any(
        entry.is_file()
        and fnmatchcase(entry.name, pattern)
        and fnmatchcase(entry.name, "test_*.py")
        for entry in scripts_dir.iterdir()
    )


GO_TEST_FUNC_RE = re.compile(
    r"^func\s+(?:Test(?!Main\s*\()(?:[^a-z\s(]\w*)?|Fuzz(?:[^a-z\s(]\w*)?)\s*\(",
    re.MULTILINE,
)


def _go_test_file_has_test_func(path):
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return False
    return bool(GO_TEST_FUNC_RE.search(text))


def covered_go_target(subcmd, target):
    if target == "./...":
        return True
    if target != "." and not target.startswith("./"):
        return False
    recursive = target.endswith("/...")
    rel = target[:-4] if recursive else target
    if not rel or os.path.isabs(rel):
        return False
    base = Path("tools/qm-uploader").resolve()
    candidate = (base / rel).resolve()
    if candidate != base and base not in candidate.parents:
        return False
    if not candidate.is_dir():
        return False
    if subcmd == "test":
        test_files_iter = candidate.rglob("*_test.go") if recursive else candidate.glob("*_test.go")
        return any(_go_test_file_has_test_func(path) for path in test_files_iter)
    return True


def covered_go_uploader(argv):
    parsed = parse_go_command(argv)
    if parsed is None:
        return False
    subcmd, go_dir, args = parsed
    if go_dir is None or os.path.isabs(go_dir) or os.path.normpath(go_dir) != "tools/qm-uploader":
        return False
    targets = []
    i = 0
    while i < len(args):
        arg = args[i]
        if subcmd == "test" and arg == "-count=1":
            i += 1
            continue
        if subcmd == "test" and arg == "-count" and i + 1 < len(args) and args[i + 1] == "1":
            i += 2
            continue
        if arg.startswith("-"):
            return False
        targets.append(arg)
        i += 1
    return all(covered_go_target(subcmd, target) for target in (targets or ["."]))


def covered_vitest(argv, cwd):
    if argv[:5] != VITEST_PREFIX:
        return False
    rest = argv[5:]
    if not rest or any(arg.startswith("-") for arg in rest):
        return False
    files = existing_files([under(cwd, arg) for arg in rest])
    return bool(files) and all(matches_any(file, ci_vitest_globs()) for file in files)


GO_CROSS_ENV_KEYS = frozenset({"GOOS", "GOARCH"})


def is_addon_scoped_check(argv, env, cwd):
    if cwd is not None or env:
        return False
    if argv == ADDON_CHECK or argv in ci_addon_commands():
        return True
    if len(argv) >= 2 and argv[0] == "lua" and argv[1].startswith("addon/test/") and ".." not in Path(argv[1]).parts:
        return True
    if len(argv) >= 3 and argv[:2] == ("luac", "-p") and all(
        arg.startswith("addon/") and ".." not in Path(arg).parts for arg in argv[2:]
    ):
        return True
    if argv == ("luacheck", "--no-cache", "--config", ".luacheckrc", "addon/TigerQuartermaster"):
        return True
    if len(argv) == 2 and argv[0] == "sh" and argv[1].startswith("addon/test/") and ".." not in Path(argv[1]).parts:
        return True
    return False


def is_uploader_scoped_check(argv, env, cwd):
    if cwd is not None:
        return False
    if any(key not in GO_CROSS_ENV_KEYS for key, _ in env):
        return False
    if not env and argv == ("sh", "-c", 'test -z "$(gofmt -l tools/qm-uploader/internal tools/qm-uploader/cmd)"'):
        return True
    parsed = parse_go_command(argv)
    if parsed is None:
        return False
    _, go_dir, _ = parsed
    return go_dir is not None and not os.path.isabs(go_dir) and os.path.normpath(go_dir) == "tools/qm-uploader"


def covered_by_ci(
    family,
    argv,
    env,
    cwd,
    addon_job,
    skip_addon_scope=False,
    uploader_job=False,
    skip_uploader_scope=False,
):
    if family in CI_FAMILIES:
        return True
    if skip_addon_scope and is_addon_scoped_check(argv, env, cwd):
        return True
    if skip_uploader_scope and is_uploader_scoped_check(argv, env, cwd):
        return True
    if env:
        return cwd is None and covered_legendary_save(argv, env)
    if cwd is None:
        if argv in CI_COMMANDS:
            return True
        if addon_job and (argv == ADDON_CHECK or argv in ci_addon_commands()):
            return True
        if covered_npm_lint(argv):
            return True
        if covered_unittest_discover(argv):
            return True
        if uploader_job and covered_go_uploader(argv):
            return True
    if covered_vitest(argv, cwd):
        return True
    if parse_node_test(argv) is not None:
        files = existing_files(test_files(argv[1:], cwd))
        return bool(files) and not filters_tests(argv) and all(matches_any(file, ci_node_test_globs()) for file in files)
    return False


def valid_argv(argv):
    return (isinstance(argv, list) and argv
            and all(isinstance(arg, str) and "\0" not in arg for arg in argv)
            and bool(argv[0].strip()))


def parse_check(raw):
    if isinstance(raw, list):
        return (tuple(raw), (), None) if valid_argv(raw) else None
    if not isinstance(raw, dict) or not set(raw) <= {"argv", "env", "cwd"}:
        return None
    argv = raw.get("argv")
    env = raw.get("env", {})
    cwd = raw.get("cwd")
    if not valid_argv(argv):
        return None
    if not (
        isinstance(env, dict)
        and all(isinstance(k, str) and isinstance(v, str) and k and "\0" not in k and "=" not in k and "\0" not in v for k, v in env.items())
    ):
        return None
    if cwd is not None and not (isinstance(cwd, str) and cwd.strip() and "\0" not in cwd):
        return None
    return (tuple(argv), tuple(sorted(env.items())), cwd)


def format_check(argv, env, cwd):
    text = " ".join([*(f"{k}={v}" for k, v in env), *argv])
    return f"({cwd}) {text}" if cwd else text


def stop(message, status):
    print(f"verify/run.sh: {message}", file=sys.stderr)
    sys.exit(status)


def check_environment():
    for name in FORBIDDEN_ENV:
        if name in os.environ:
            stop(f"refusing to start because {name} is set in the environment; unset {name} and retry", 2)
    if shutil.which("go") is not None:
        try:
            result = subprocess.run(["go", "env", "GOFLAGS"], text=True, capture_output=True)
        except OSError as error:
            stop(f"refusing to start because go env GOFLAGS could not run: {error.strerror}", 2)
        if result.returncode != 0:
            stop(f"refusing to start because go env GOFLAGS failed with exit status {result.returncode}", 2)
        goflags = result.stdout.strip()
        if goflags:
            stop(f"refusing to start because go env GOFLAGS is not empty ({goflags}); clear GOFLAGS in your Go env config", 2)


def reject_duplicate_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key {key!r}")
        result[key] = value
    return result


def load(family, path):
    try:
        spec = json.loads(path.read_text(), object_pairs_hook=reject_duplicate_keys)
    except ValueError as error:
        stop(f"{path} is not valid JSON: {error}", 2)
    raw_checks = spec.get("checks") if isinstance(spec, dict) else None
    if not (isinstance(raw_checks, list) and raw_checks and spec.get("family") == family):
        stop(f'{path} needs "family": "{family}" and a non-empty "checks" list of commands', 2)
    checks = []
    for raw in raw_checks:
        check = parse_check(raw)
        if check is None:
            stop(f'{path} needs command lists or {{argv, env, cwd}} objects in "checks"', 2)
        hidden = hidden_test_runner(check[0], check[2])
        if hidden is not None:
            direct = "node" if hidden == "node --test" else hidden
            stop(f'{path} hides {hidden} behind a wrapper; use a direct {direct} check with optional env and cwd: {format_check(*check)}', 2)
        for name, _ in check[1]:
            if name in FORBIDDEN_CHECK_ENV:
                stop(f"{path} sets forbidden environment variable {name}: {format_check(*check)}", 2)
        checks.append(check)
    return checks


GO_BOOL_TRUE = frozenset({"1", "t", "T", "true", "TRUE", "True"})
GO_TEST_JSON_FLAGS = frozenset({"-json", "--json", "-test.json", "--test.json"})
GO_TEST_LIST_FLAGS = frozenset({"-list", "--list", "-test.list", "--test.list"})
GO_TEST_BINARY_LIST_FLAGS = frozenset({"-test.list", "--test.list"})
_GO_TEST_BINARY_VALUE_NAMES = (
    "run", "skip", "bench", "benchtime", "count", "cpu", "fuzz", "fuzztime",
    "fuzzminimizetime", "list", "parallel", "timeout", "shuffle",
    "blockprofile", "blockprofilerate", "coverprofile", "cpuprofile",
    "memprofile", "memprofilerate", "mutexprofile", "mutexprofilefraction",
    "outputdir", "trace", "gocoverdir", "fuzzcachedir", "testlogfile",
)
_GO_TEST_DRIVER_VALUE_NAMES = (
    "exec", "o", "vet", "covermode", "coverpkg",
)
_GO_TEST_VALUE_NAMES = _GO_TEST_BINARY_VALUE_NAMES + _GO_TEST_DRIVER_VALUE_NAMES
_GO_BUILD_VALUE_NAMES = (
    "C", "p", "asmflags", "buildmode", "buildvcs", "compiler", "gccgoflags",
    "gcflags", "installsuffix", "ldflags", "mod", "modfile", "overlay", "pgo",
    "pkgdir", "tags", "toolexec", "workfile",
)
GO_TEST_BINARY_VALUE_FLAGS = frozenset(
    {f"-test.{n}" for n in _GO_TEST_BINARY_VALUE_NAMES}
    | {f"--test.{n}" for n in _GO_TEST_BINARY_VALUE_NAMES}
)
GO_TEST_VALUE_FLAGS = frozenset(
    {f"-{n}" for n in _GO_TEST_VALUE_NAMES}
    | {f"--{n}" for n in _GO_TEST_VALUE_NAMES}
    | {f"-test.{n}" for n in _GO_TEST_VALUE_NAMES}
    | {f"--test.{n}" for n in _GO_TEST_VALUE_NAMES}
    | {f"-{n}" for n in _GO_BUILD_VALUE_NAMES}
    | {f"--{n}" for n in _GO_BUILD_VALUE_NAMES}
)
GO_NO_TESTS_MARKERS = ("[no tests to run]", "testing: warning: no tests to run", "[no test files]")


def _iter_go_test_flags(args, include_args=False):
    i = 0
    in_args = False
    while i < len(args):
        arg = args[i]
        if arg == "--":
            break
        if not in_args and arg in ("-args", "--args"):
            if not include_args:
                break
            in_args = True
            i += 1
            continue
        if not arg.startswith("-") or arg == "-":
            if in_args:
                break
            i += 1
            continue
        flag, sep, val = arg.partition("=")
        value_flags = GO_TEST_BINARY_VALUE_FLAGS if in_args else GO_TEST_VALUE_FLAGS
        if not sep and flag in value_flags and i + 1 < len(args):
            yield (flag, sep, args[i + 1], in_args)
            i += 2
        else:
            yield (flag, sep, val, in_args)
            i += 1


def parse_go_command(argv):
    inner, _ = unwrap_addon_wrapper(tuple(argv))
    if not inner or os.path.basename(inner[0]) != "go":
        return None
    i = 1
    go_dir = None
    if i + 1 < len(inner) and inner[i] in ("-C", "--C"):
        go_dir = inner[i + 1]
        i += 2
    elif i < len(inner) and inner[i].startswith(("-C=", "--C=")):
        go_dir = inner[i].partition("=")[2]
        i += 1
    if i >= len(inner) or inner[i] not in ("test", "vet"):
        return None
    subcmd = inner[i]
    rest = inner[i + 1:]
    args = []
    j = 0
    while j < len(rest):
        arg = rest[j]
        if arg == "--" or (subcmd == "test" and arg in ("-args", "--args")):
            args.extend(rest[j:])
            break
        if go_dir is None and arg in ("-C", "--C") and j + 1 < len(rest):
            go_dir = rest[j + 1]
            j += 2
            continue
        if go_dir is None and arg.startswith(("-C=", "--C=")):
            go_dir = arg.partition("=")[2]
            j += 1
            continue
        flag, sep, _ = arg.partition("=")
        if subcmd == "test" and not sep and flag in GO_TEST_VALUE_FLAGS and j + 1 < len(rest):
            args.append(arg)
            args.append(rest[j + 1])
            j += 2
            continue
        args.append(arg)
        j += 1
    return (subcmd, go_dir, tuple(args))


def is_go_test_exec(argv):
    parsed = parse_go_command(argv)
    if parsed is None or parsed[0] != "test":
        return False
    compile_only = False
    for flag, sep, val, _ in _iter_go_test_flags(parsed[2]):
        if flag in ("-c", "--c"):
            compile_only = True if not sep else (val in GO_BOOL_TRUE)
    return not compile_only


def is_go_test_json(argv):
    parsed = parse_go_command(argv)
    if parsed is None or parsed[0] != "test":
        return False
    json_mode = False
    for flag, sep, val, _ in _iter_go_test_flags(parsed[2]):
        if flag in GO_TEST_JSON_FLAGS:
            json_mode = True if not sep else (val in GO_BOOL_TRUE)
    return json_mode


def is_go_test_list(argv):
    parsed = parse_go_command(argv)
    if parsed is None or parsed[0] != "test":
        return False
    list_mode = False
    for flag, sep, val, in_args in _iter_go_test_flags(parsed[2], include_args=True):
        list_flags = GO_TEST_BINARY_LIST_FLAGS if in_args else GO_TEST_LIST_FLAGS
        if flag in list_flags:
            list_mode = bool(val)
    return list_mode


def check_go_test_output(family, shown, out_path, err_path, is_json=False, is_list=False):
    if is_list:
        return f"check failed in family {family}: go test -list lists tests without executing them: {shown}"
    try:
        out_text = Path(out_path).read_text(encoding="utf-8", errors="replace")
    except OSError:
        out_text = ""
    try:
        err_text = Path(err_path).read_text(encoding="utf-8", errors="replace")
    except OSError:
        err_text = ""
    if is_json:
        outputs = [err_text]
        for line in out_text.splitlines():
            stripped = line.strip()
            if not stripped:
                continue
            try:
                record = json.loads(stripped)
            except ValueError:
                outputs.append(stripped)
                continue
            if not isinstance(record, dict):
                continue
            if record.get("Action") == "pass" and isinstance(record.get("Test"), str) and record["Test"]:
                return None
            if isinstance(record.get("Output"), str):
                outputs.append(record["Output"])
        combined = "\n".join(outputs)
        found_marker = next((m for m in GO_NO_TESTS_MARKERS if m in combined), None)
        detail = found_marker or "0 passing tests in -json output"
        return f"check failed in family {family}: go test matched no tests ({detail}): {shown}"
    text = f"{out_text}\n{err_text}"
    found_marker = next((m for m in GO_NO_TESTS_MARKERS if m in text), None)
    if found_marker is None:
        return None
    lines = text.splitlines()
    ok_lines = [
        line for line in lines
        if re.match(r"^ok\s+\S+", line)
        and "[no tests to run]" not in line
        and "[no test files]" not in line
    ]
    warn_count = sum(1 for line in lines if "testing: warning: no tests to run" in line)
    has_verbose_pass = any(re.match(r"^\s*--- PASS:", line) for line in lines)
    if has_verbose_pass or len(ok_lines) > warn_count:
        return None
    return f"check failed in family {family}: go test matched no tests ({found_marker}): {shown}"


VITEST_META_FLAGS = frozenset({"-v", "--version", "-h", "--help"})
VITEST_NON_TEST_SUBCOMMANDS = frozenset({"list", "bench", "init"})
VITEST_VALUE_FLAGS = frozenset({
    "-r", "--root", "-c", "--config", "-t", "--testNamePattern", "--dir",
    "--reporter", "--outputFile", "--mode", "--pool", "--environment", "--shard",
    "--testTimeout", "--hookTimeout", "--bail", "--retry", "--repeats", "--diff",
    "--exclude", "-p", "--project", "--slowTestThreshold", "--teardownTimeout",
    "--maxWorkers", "--maxConcurrency", "--vmMemoryLimit", "--execArgv",
})


def _analyze_vitest_args(argv_tuple, start_idx, needs_dash=False):
    reporters = []
    bare_output_spans = []
    bare_output_file = None
    json_output_file = None
    vitest_root = None
    insert_idx = len(argv_tuple)
    saw_first_positional = False
    i = start_idx
    while i < len(argv_tuple):
        arg = argv_tuple[i]
        if arg == "--":
            insert_idx = i
            break
        if arg in VITEST_META_FLAGS:
            return None
        flag, sep, val = arg.partition("=")
        if flag == "--reporter":
            if sep:
                if val:
                    reporters.append(val)
                i += 1
            elif i + 1 < len(argv_tuple):
                reporters.append(argv_tuple[i + 1])
                i += 2
            else:
                i += 1
            continue
        if flag == "--outputFile":
            if sep:
                bare_output_spans.append((i, i + 1))
                bare_output_file = val
                i += 1
            elif i + 1 < len(argv_tuple):
                bare_output_spans.append((i, i + 2))
                bare_output_file = argv_tuple[i + 1]
                i += 2
            else:
                i += 1
            continue
        if flag == "--outputFile.json":
            if sep:
                json_output_file = val
                i += 1
            elif i + 1 < len(argv_tuple):
                json_output_file = argv_tuple[i + 1]
                i += 2
            else:
                i += 1
            continue
        if flag.startswith("--outputFile."):
            i += 1 if sep else (2 if i + 1 < len(argv_tuple) else 1)
            continue
        if flag in ("-r", "--root"):
            if sep:
                vitest_root = val
                i += 1
            elif i + 1 < len(argv_tuple):
                vitest_root = argv_tuple[i + 1]
                i += 2
            else:
                i += 1
            continue
        if arg.startswith("-"):
            if not sep and flag in VITEST_VALUE_FLAGS and i + 1 < len(argv_tuple):
                i += 2
            else:
                i += 1
            continue
        if not saw_first_positional:
            saw_first_positional = True
            if arg in VITEST_NON_TEST_SUBCOMMANDS:
                return None
        i += 1
    return {
        "needs_dash": needs_dash,
        "insert_idx": insert_idx,
        "reporters": reporters,
        "bare_output_spans": bare_output_spans,
        "bare_output_file": bare_output_file,
        "json_output_file": json_output_file,
        "vitest_root": vitest_root,
    }


NPX_VALUE_FLAGS = frozenset({
    "-p", "--package", "-c", "--call", "-w", "--workspace",
    "--prefix", "--cache", "--registry", "--userconfig",
})


def parse_vitest_run(argv):
    argv_tuple = tuple(argv)
    inner, _ = unwrap_addon_wrapper(argv_tuple)
    if not inner:
        return None
    offset = len(argv_tuple) - len(inner)
    prog = os.path.basename(inner[0])
    if prog == "node":
        i = 1
        while i < len(inner):
            arg = inner[i]
            if arg in ("--", "-"):
                return None
            if not arg.startswith("-"):
                script = os.path.basename(arg)
                if script in ("vitest.mjs", "vitest.js", "vitest.cjs", "vitest"):
                    return _analyze_vitest_args(argv_tuple, offset + i + 1)
                return None
            raw_flag, sep, _ = arg.partition("=")
            flag = f"--{raw_flag[2:].replace('_', '-')}" if raw_flag.startswith("--") else raw_flag
            if not sep and i + 1 < len(inner) and not inner[i + 1].startswith("-") and flag in node_value_flags():
                i += 2
            else:
                i += 1
        return None
    if prog == "vitest":
        return _analyze_vitest_args(argv_tuple, offset + 1)
    if prog == "npx":
        i = 1
        while i < len(inner):
            arg = inner[i]
            if arg == "--":
                i += 1
                if i < len(inner) and os.path.basename(inner[i]) == "vitest":
                    return _analyze_vitest_args(argv_tuple, offset + i + 1)
                return None
            if arg.startswith("-"):
                flag, sep, _ = arg.partition("=")
                if flag in ("-c", "--call"):
                    return None
                if not sep and flag in NPX_VALUE_FLAGS and i + 1 < len(inner):
                    i += 2
                else:
                    i += 1
                continue
            if os.path.basename(arg) == "vitest":
                return _analyze_vitest_args(argv_tuple, offset + i + 1)
            return None
        return None
    if prog == "npm" and len(inner) >= 2 and inner[1] in ("exec", "x"):
        i = 2
        while i < len(inner):
            arg = inner[i]
            if arg == "--":
                i += 1
                if i < len(inner) and os.path.basename(inner[i]) == "vitest":
                    return _analyze_vitest_args(argv_tuple, offset + i + 1)
                return None
            if arg.startswith("-"):
                flag, sep, _ = arg.partition("=")
                if flag in ("-c", "--call"):
                    return None
                if not sep and flag in NPX_VALUE_FLAGS and i + 1 < len(inner):
                    i += 2
                else:
                    i += 1
                continue
            return None
        return None
    if prog == "npm" and len(inner) >= 3 and inner[1] == "run" and inner[2] == "test:effect":
        if "--" in inner[3:]:
            dash_idx = offset + inner.index("--", 3)
            return _analyze_vitest_args(argv_tuple, dash_idx + 1)
        return _analyze_vitest_args(argv_tuple, len(argv_tuple), needs_dash=True)
    return None


ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
VITEST_JSON_WRITTEN_RE = re.compile(r"^JSON report written to (.+)$")


def _extract_vitest_written_report(out_path, cwd):
    try:
        text = Path(out_path).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    found = None
    for raw_line in text.splitlines():
        line = ANSI_ESCAPE_RE.sub("", raw_line).strip()
        match = VITEST_JSON_WRITTEN_RE.match(line)
        if match:
            found = match.group(1).strip()
    if not found:
        return None
    if os.path.isabs(found):
        return found
    return str(Path(cwd or ".") / found)


def prepare_vitest_command(argv, vitest_info, cwd):
    reporters = vitest_info["reporters"]
    has_reporter = bool(reporters)
    has_json = "json" in reporters
    bare_output_file = vitest_info["bare_output_file"]
    json_output_file = vitest_info["json_output_file"]
    insert_idx = vitest_info["insert_idx"]

    if json_output_file is not None:
        extra = []
        if not has_reporter:
            extra.append("--reporter=verbose")
        if not has_json:
            extra.append("--reporter=json")
        cmd = [*argv[:insert_idx], *extra, *argv[insert_idx:]] if extra else list(argv)
        return (cmd, json_output_file, False)

    if bare_output_file is not None and has_json:
        return (list(argv), bare_output_file, False)

    fd, temp_report = tempfile.mkstemp(prefix="verify-vitest-", suffix=".json")
    os.close(fd)

    if bare_output_file is not None:
        rewritten = []
        spans = vitest_info["bare_output_spans"]
        span_starts = {start: end for start, end in spans}
        target_reporters = list(dict.fromkeys(reporters)) if reporters else ["verbose"]
        i = 0
        while i < len(argv):
            if i in span_starts:
                for rep in target_reporters:
                    rewritten.append(f"--outputFile.{rep}={bare_output_file}")
                i = span_starts[i]
                continue
            rewritten.append(argv[i])
            i += 1
        delta = len(rewritten) - len(argv)
        new_insert = insert_idx + delta
        extra = ["--reporter=json", f"--outputFile.json={temp_report}"]
        if not has_reporter:
            extra = ["--reporter=verbose", *extra]
        cmd = [*rewritten[:new_insert], *extra, *rewritten[new_insert:]]
        return (cmd, temp_report, True)

    extra = [f"--outputFile.json={temp_report}"]
    if not has_json:
        extra = ["--reporter=json", *extra]
    if not has_reporter:
        extra = ["--reporter=verbose", *extra]
    if vitest_info["needs_dash"]:
        return ([*argv, "--", *extra], temp_report, True)
    return ([*argv[:insert_idx], *extra, *argv[insert_idx:]], temp_report, True)


def check_vitest_report(family, shown, report_path):
    try:
        data = json.loads(Path(report_path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return f"check failed in family {family}: could not read vitest test count: {shown}"
    passed = data.get("numPassedTests") if isinstance(data, dict) else None
    if not isinstance(data, dict) or type(passed) is not int:
        return f"check failed in family {family}: could not read vitest test count: {shown}"
    if passed == 0:
        details = []
        pending = data.get("numPendingTests")
        todo = data.get("numTodoTests")
        if isinstance(pending, int) and pending > 0:
            details.append(f"{pending} skipped")
        if isinstance(todo, int) and todo > 0:
            details.append(f"{todo} todo")
        suffix = f" ({', '.join(details)})" if details else ""
        return f"check failed in family {family}: vitest ran 0 passing tests{suffix}: {shown}"
    return None


def run_vitest_tests(family, argv, run_env, cwd, shown, vitest_info, command_timeout, tracker):
    cmd, report_target, own_report = prepare_vitest_command(argv, vitest_info, cwd)
    tmp_dir = None if own_report else tempfile.mkdtemp(prefix="verify-vitest-out-")
    try:
        if own_report:
            try:
                status, timed_out = run_foreground(cmd, cwd, run_env, command_timeout)
            except OSError as error:
                tracker.record_fail(family)
                tracker.write("failed")
                stop(f"check failed in family {family}: {shown}: {error.strerror}", 1)
            if timed_out:
                tracker.record_fail(family)
                tracker.write("timed_out")
                stop(f"check timed out in family {family} after {command_timeout}s: {shown}", 124)
            if status != 0:
                tracker.record_fail(family)
                tracker.write("failed")
                stop(f"check failed in family {family} with exit status {status}: {shown}", 1)
            error = check_vitest_report(family, shown, report_target)
        else:
            out_path = os.path.join(tmp_dir, "out")
            err_path = os.path.join(tmp_dir, "err")
            try:
                with open(out_path, "wb") as out_f, open(err_path, "wb") as err_f:
                    status, timed_out = run_foreground(cmd, cwd, run_env, command_timeout, stdout=out_f, stderr=err_f)
            except OSError as error:
                tracker.record_fail(family)
                tracker.write("failed")
                stop(f"check failed in family {family}: {shown}: {error.strerror}", 1)
            copy_stream(out_path, sys.stdout.buffer)
            copy_stream(err_path, sys.stderr.buffer)
            if timed_out:
                tracker.record_fail(family)
                tracker.write("timed_out")
                stop(f"check timed out in family {family} after {command_timeout}s: {shown}", 124)
            if status != 0:
                tracker.record_fail(family)
                tracker.write("failed")
                stop(f"check failed in family {family} with exit status {status}: {shown}", 1)
            written_path = _extract_vitest_written_report(out_path, cwd)
            if written_path is None:
                error = f"check failed in family {family}: could not read vitest test count: {shown}"
            else:
                error = check_vitest_report(family, shown, written_path)
    finally:
        if own_report:
            try:
                os.unlink(report_target)
            except OSError:
                pass
        if tmp_dir is not None:
            shutil.rmtree(tmp_dir, ignore_errors=True)
    if error is not None:
        tracker.record_fail(family)
        tracker.write("failed")
        stop(error, 1)
    tracker.record_pass(family)


def run_foreground(cmd, cwd, run_env, command_timeout=None, stdout=None, stderr=None):
    proc = None
    try:
        proc = subprocess.Popen(cmd, cwd=cwd, env=run_env, stdout=stdout, stderr=stderr, start_new_session=True)
        try:
            return proc.wait(timeout=command_timeout), False
        except subprocess.TimeoutExpired:
            reap_active({0: {"proc": proc, "pgid": proc.pid, "signaled": False}})
            return 124, True
    except BaseException:
        if proc is not None:
            reap_active({0: {"proc": proc, "pgid": proc.pid, "signaled": False}})
        raise


def run_serial_check(family, argv, env, cwd, shown, command_timeout, tracker):
    print("Check:", shown, flush=True)
    run_env = {**os.environ, **dict(env)} if env else None
    node_test = parse_node_test(argv)
    if node_test is not None:
        run_node_tests(family, argv, run_env, cwd, shown, node_test[0], node_test[1], command_timeout, tracker)
        return
    vitest_run = parse_vitest_run(argv)
    if vitest_run is not None:
        run_vitest_tests(family, argv, run_env, cwd, shown, vitest_run, command_timeout, tracker)
        return
    if is_go_test_exec(argv):
        go_json = is_go_test_json(argv)
        go_list = is_go_test_list(argv)
        tmp_dir = tempfile.mkdtemp(prefix="verify-go-")
        out_path = os.path.join(tmp_dir, "out")
        err_path = os.path.join(tmp_dir, "err")
        error = None
        try:
            try:
                with open(out_path, "wb") as out_f, open(err_path, "wb") as err_f:
                    status, timed_out = run_foreground(argv, cwd, run_env, command_timeout, stdout=out_f, stderr=err_f)
            except OSError as os_error:
                tracker.record_fail(family)
                tracker.write("failed")
                stop(f"check failed in family {family}: {shown}: {os_error.strerror}", 1)
            copy_stream(out_path, sys.stdout.buffer)
            copy_stream(err_path, sys.stderr.buffer)
            if timed_out:
                tracker.record_fail(family)
                tracker.write("timed_out")
                stop(f"check timed out in family {family} after {command_timeout}s: {shown}", 124)
            if status != 0:
                tracker.record_fail(family)
                tracker.write("failed")
                stop(f"check failed in family {family} with exit status {status}: {shown}", 1)
            error = check_go_test_output(family, shown, out_path, err_path, is_json=go_json, is_list=go_list)
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)
        if error is not None:
            tracker.record_fail(family)
            tracker.write("failed")
            stop(error, 1)
        tracker.record_pass(family)
        return
    try:
        status, timed_out = run_foreground(argv, cwd, run_env, command_timeout)
    except OSError as error:
        tracker.record_fail(family)
        tracker.write("failed")
        stop(f"check failed in family {family}: {shown}: {error.strerror}", 1)
    if timed_out:
        tracker.record_fail(family)
        tracker.write("timed_out")
        stop(f"check timed out in family {family} after {command_timeout}s: {shown}", 124)
    if status != 0:
        tracker.record_fail(family)
        tracker.write("failed")
        stop(f"check failed in family {family} with exit status {status}: {shown}", 1)
    tracker.record_pass(family)


def signal_process_group(pgid, sig):
    try:
        os.killpg(pgid, sig)
    except OSError:
        pass


def copy_stream(path, target):
    try:
        with open(path, "rb") as src:
            shutil.copyfileobj(src, target, 65536)
        target.flush()
    except OSError:
        pass


def group_alive(pgid):
    try:
        os.killpg(pgid, 0)
        return True
    except OSError:
        return False


def reap_active(active):
    if not active:
        return
    prev_term = signal.signal(signal.SIGTERM, signal.SIG_IGN)
    prev_int = signal.signal(signal.SIGINT, signal.SIG_IGN)
    try:
        for state in active.values():
            if not state["signaled"]:
                signal_process_group(state["pgid"], signal.SIGTERM)
                state["signaled"] = True
        deadline = time.monotonic() + 2.0
        remaining = dict(active)
        reaped = set()
        while remaining and time.monotonic() < deadline:
            finished = []
            for idx, state in remaining.items():
                if idx not in reaped:
                    try:
                        pid, wait_status = os.waitpid(state["proc"].pid, os.WNOHANG)
                    except ChildProcessError:
                        state["proc"].returncode = -signal.SIGTERM
                        reaped.add(idx)
                    else:
                        if pid != 0:
                            state["proc"].returncode = os.waitstatus_to_exitcode(wait_status)
                            reaped.add(idx)
                if idx in reaped and not group_alive(state["pgid"]):
                    finished.append(idx)
            for idx in finished:
                del remaining[idx]
            if remaining:
                time.sleep(0.02)
        for idx, state in remaining.items():
            signal_process_group(state["pgid"], signal.SIGKILL)
            if idx not in reaped:
                try:
                    _, wait_status = os.waitpid(state["proc"].pid, 0)
                    state["proc"].returncode = os.waitstatus_to_exitcode(wait_status)
                except ChildProcessError:
                    state["proc"].returncode = -signal.SIGKILL
        active.clear()
    finally:
        signal.signal(signal.SIGTERM, prev_term)
        signal.signal(signal.SIGINT, prev_int)


def run_read_only_segment(segment, jobs, command_timeout, tracker):
    runnable = sum(1 for _, _, reuse, _ in segment if not reuse)
    if jobs <= 1 or runnable <= 1:
        for family, (argv, env, cwd), reuse, shown in segment:
            if reuse:
                print("Reuse:", shown, flush=True)
                tracker.record_pass(family)
            else:
                run_serial_check(family, argv, env, cwd, shown, command_timeout, tracker)
        return

    node_concurrency = max(1, (os.cpu_count() or 1) // jobs)
    tmp_dir = tempfile.mkdtemp(prefix="verify-run-")
    active = {}
    pid_to_idx = {}
    done = {}
    first_fail = None
    next_launch = 0
    next_flush = 0

    def cancel_after(limit):
        for idx, state in active.items():
            if idx > limit and not state["signaled"]:
                signal_process_group(state["pgid"], signal.SIGTERM)
                state["signaled"] = True

    try:
        while next_flush < len(segment):
            while len(active) < jobs and next_launch < len(segment) and (first_fail is None or next_launch < first_fail):
                idx = next_launch
                next_launch += 1
                family, (argv, env, cwd), reuse, shown = segment[idx]
                if reuse:
                    continue
                out_path = os.path.join(tmp_dir, f"{idx}.out")
                err_path = os.path.join(tmp_dir, f"{idx}.err")
                count_path = None
                run_env = {**os.environ, **dict(env)} if env else None
                node_test = parse_node_test(argv)
                if node_test is not None:
                    count_path = os.path.join(tmp_dir, f"{idx}.count.json")
                    concurrency = None if node_test[2] else node_concurrency
                    cmd = with_test_counter(argv, count_path, node_test[0], node_test[1], concurrency)
                else:
                    cmd = argv
                proc = None
                try:
                    try:
                        with open(out_path, "wb") as out_f, open(err_path, "wb") as err_f:
                            proc = subprocess.Popen(cmd, cwd=cwd, env=run_env, stdout=out_f, stderr=err_f, start_new_session=True)
                    except OSError as error:
                        done[idx] = (out_path, err_path, f"check failed in family {family}: {shown}: {error.strerror}", 1, "failed")
                        first_fail = idx if first_fail is None else min(first_fail, idx)
                        cancel_after(first_fail)
                        continue
                    active[idx] = {
                        "proc": proc,
                        "pgid": proc.pid,
                        "out_path": out_path,
                        "err_path": err_path,
                        "count_path": count_path,
                        "go_test_exec": is_go_test_exec(argv),
                        "go_test_json": is_go_test_json(argv),
                        "go_test_list": is_go_test_list(argv),
                        "family": family,
                        "shown": shown,
                        "deadline": None if command_timeout is None else time.monotonic() + command_timeout,
                        "signaled": False,
                    }
                    pid_to_idx[proc.pid] = idx
                except BaseException:
                    if proc is not None and idx not in active:
                        active[idx] = {"proc": proc, "pgid": proc.pid, "signaled": False}
                    raise

            while next_flush < len(segment):
                family, _, reuse, shown = segment[next_flush]
                if reuse:
                    print("Reuse:", shown, flush=True)
                    tracker.record_pass(family)
                    next_flush += 1
                    continue
                if next_flush not in done:
                    break
                out_path, err_path, error, exit_code, report_status = done.pop(next_flush)
                print("Check:", shown, flush=True)
                copy_stream(out_path, sys.stdout.buffer)
                copy_stream(err_path, sys.stderr.buffer)
                for path in (out_path, err_path):
                    try:
                        os.unlink(path)
                    except OSError:
                        pass
                if error is not None:
                    reap_active(active)
                    tracker.record_fail(family)
                    tracker.write(report_status)
                    stop(error, exit_code)
                tracker.record_pass(family)
                next_flush += 1

            if next_flush >= len(segment):
                break

            if command_timeout is None:
                pid, wait_status = os.waitpid(-1, 0)
            else:
                pid = 0
                wait_status = 0
                timed_out_idx = None
                while True:
                    now = time.monotonic()
                    for active_idx, active_state in active.items():
                        if active_state["deadline"] is not None and now >= active_state["deadline"]:
                            timed_out_idx = active_idx
                            break
                    if timed_out_idx is not None:
                        break
                    pid, wait_status = os.waitpid(-1, os.WNOHANG)
                    if pid != 0:
                        break
                    time.sleep(0.02)
                if timed_out_idx is not None:
                    state = active.pop(timed_out_idx)
                    pid_to_idx.pop(state["proc"].pid, None)
                    reap_active({timed_out_idx: state})
                    error = f"check timed out in family {state['family']} after {command_timeout}s: {state['shown']}"
                    done[timed_out_idx] = (state["out_path"], state["err_path"], error, 124, "timed_out")
                    first_fail = timed_out_idx if first_fail is None else min(first_fail, timed_out_idx)
                    cancel_after(first_fail)
                    continue
            idx = pid_to_idx.pop(pid, None)
            if idx is None or idx not in active:
                continue
            state = active.pop(idx)
            status = os.waitstatus_to_exitcode(wait_status)
            state["proc"].returncode = status
            error = None
            exit_code = 1
            report_status = "failed"
            if status != 0:
                error = f"check failed in family {state['family']} with exit status {status}: {state['shown']}"
            elif state["count_path"] is not None:
                error = check_node_test_count(state["family"], state["shown"], state["count_path"])
            elif state["go_test_exec"]:
                error = check_go_test_output(
                    state["family"],
                    state["shown"],
                    state["out_path"],
                    state["err_path"],
                    is_json=state["go_test_json"],
                    is_list=state["go_test_list"],
                )
            done[idx] = (state["out_path"], state["err_path"], error, exit_code, report_status)
            if error is not None:
                first_fail = idx if first_fail is None else min(first_fail, idx)
                cancel_after(first_fail)
    finally:
        reap_active(active)
        shutil.rmtree(tmp_dir, ignore_errors=True)


args = sys.argv[1:]
dry_run = False
skip_covered = False
addon_job = False
skip_addon_scope = False
uploader_job = False
skip_uploader_scope = False
jobs = None
report_path = None
shard_label = os.environ.get("VERIFY_SHARD") or "1/1"
command_timeout = None
raw_families = []
i = 0
while i < len(args):
    arg = args[i]
    if arg == "--dry-run":
        dry_run = True
    elif arg == "--skip-covered":
        skip_covered = True
    elif arg == "--addon-job":
        addon_job = True
    elif arg == "--skip-addon-scope":
        skip_addon_scope = True
    elif arg == "--uploader-job":
        uploader_job = True
    elif arg == "--skip-uploader-scope":
        skip_uploader_scope = True
    elif arg == "--jobs" or arg.startswith("--jobs="):
        if "=" in arg:
            raw_jobs = arg.partition("=")[2]
        elif i + 1 < len(args):
            i += 1
            raw_jobs = args[i]
        else:
            raw_jobs = ""
        if not raw_jobs.isdigit() or int(raw_jobs) < 1:
            stop(f"--jobs requires a positive integer\n{USAGE}", 2)
        jobs = int(raw_jobs)
    elif arg == "--report" or arg.startswith("--report="):
        if "=" in arg:
            raw_report = arg.partition("=")[2]
        elif i + 1 < len(args):
            i += 1
            raw_report = args[i]
        else:
            raw_report = ""
        if not raw_report.strip() or "\0" in raw_report:
            stop(f"--report requires a file path\n{USAGE}", 2)
        report_path = raw_report
    elif arg == "--shard" or arg.startswith("--shard="):
        if "=" in arg:
            raw_shard = arg.partition("=")[2]
        elif i + 1 < len(args):
            i += 1
            raw_shard = args[i]
        else:
            raw_shard = ""
        if not raw_shard.strip() or "\0" in raw_shard:
            stop(f"--shard requires a non-empty label\n{USAGE}", 2)
        shard_label = raw_shard
    elif arg == "--command-timeout" or arg.startswith("--command-timeout="):
        if "=" in arg:
            raw_timeout = arg.partition("=")[2]
        elif i + 1 < len(args):
            i += 1
            raw_timeout = args[i]
        else:
            raw_timeout = ""
        if not raw_timeout.isdigit() or int(raw_timeout) < 1:
            stop(f"--command-timeout requires a positive integer\n{USAGE}", 2)
        command_timeout = int(raw_timeout)
    elif arg.startswith("-"):
        stop(f"unknown option {arg}\n{USAGE}", 2)
    else:
        raw_families.append(arg)
    i += 1

families = list(dict.fromkeys(raw_families))
if jobs is None:
    jobs = DEFAULT_JOBS if families else 1

if addon_job and skip_addon_scope:
    stop(f"--addon-job and --skip-addon-scope are mutually exclusive\n{USAGE}", 2)
if uploader_job and skip_uploader_scope:
    stop(f"--uploader-job and --skip-uploader-scope are mutually exclusive\n{USAGE}", 2)
if (skip_addon_scope or skip_uploader_scope) and not skip_covered:
    stop(f"--skip-addon-scope and --skip-uploader-scope require --skip-covered\n{USAGE}", 2)

signal.signal(signal.SIGTERM, handle_termination)
signal.signal(signal.SIGINT, handle_termination)

tracker = None
try:
    check_environment()

    specs = {p.name.removesuffix(".verify.json"): p for p in sorted(Path("verify").glob("*.verify.json"))}
    unknown = [f for f in families if f not in specs]
    if unknown:
        stop(f"unknown family {', '.join(unknown)} (no verify/<family>.verify.json)\n{USAGE}", 2)
    if not specs:
        stop("no verify/*.verify.json specs", 2)

    expected_families = families or list(specs)
    plan = []
    passed = {}
    covered = []
    for family in expected_families:
        for check in load(family, specs[family]):
            argv, env, cwd = check
            inner_argv, timeout_s = unwrap_addon_wrapper(argv) if cwd is None else (argv, None)
            canon_argv = canonical_argv(inner_argv, cwd)
            if skip_covered and covered_by_ci(
                family,
                canon_argv,
                env,
                cwd,
                addon_job,
                skip_addon_scope=skip_addon_scope,
                uploader_job=uploader_job,
                skip_uploader_scope=skip_uploader_scope,
            ):
                covered.append(check)
                continue
            ro = reusable(canon_argv, env, cwd)
            key = (canon_argv, env, cwd)
            reuse = bool(families and ro and key in passed and timeout_covered(passed[key], timeout_s))
            plan.append((family, check, reuse, ro))
            if reuse:
                continue
            if ro:
                record_timeout(passed, key, timeout_s)
            else:
                invalidate_passed(passed, canon_argv, cwd)

    tracker = ReportTracker(report_path, shard_label, expected_families, plan)

    for check in covered:
        print("Covered:", format_check(*check), flush=True)

    if dry_run:
        for _, check, reuse, _ in plan:
            print("Reuse:" if reuse else "Check:", format_check(*check), flush=True)
        tracker.write("dry_run")
        sys.exit(0)

    tracker.mark_covered_families_skipped()

    segment = []
    for family, check, reuse, ro in plan:
        shown = format_check(*check)
        if ro or reuse:
            segment.append((family, check, reuse, shown))
            continue
        if segment:
            run_read_only_segment(segment, jobs, command_timeout, tracker)
            segment = []
        run_serial_check(family, *check, shown, command_timeout, tracker)

    if segment:
        run_read_only_segment(segment, jobs, command_timeout, tracker)

    tracker.write("skipped" if (not tracker.completed and tracker.skipped) else "passed")
except Terminated as error:
    if tracker is not None:
        tracker.write("interrupted")
    stop(f"interrupted by signal {error.signum}", 128 + error.signum)
PY
