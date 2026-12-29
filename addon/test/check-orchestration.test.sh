#!/usr/bin/env sh
# Use stand-ins so this test exercises the runner without starting another suite.
set -eu
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/addon" "$tmp/bin"
cp addon/check.sh "$tmp/addon/"
cd "$tmp"
cat > bin/stub <<'STUB'
#!/bin/sh
echo "${0##*/} $*" >> calls
case "$*" in
    addon/test/package.test.sh)
        echo package-output
        if [ "$fault" = cancel ] || [ "$fault" = ctrlc ]; then
            sleep 30 &
            child_pid=$!
            printf '%s %s\n' "$$" "$child_pid" > cancel-pids
            touch cancel-ready
            wait "$child_pid"
            exit 0
        fi
        if [ "$expect_parallel" = true ]; then
            touch package-started
            for i in $(seq 1 100); do
                [ -e source-started ] && break
                sleep 0.02
            done
            [ -e source-started ] || exit 5
        fi
        [ "$fault" != package ] || exit 7 ;;
    addon/test/qa/run.lua*) echo simulator-output; [ "$fault" != simulator ] || exit 9 ;;
    addon/test/client.test.lua*) echo client-output; [ "$fault" != client ] || exit 10 ;;
    addon/test/stress.test.lua*) echo stress-output; [ "$fault" != stress ] || exit 11 ;;
    "run test:loot") echo loot-output; [ "$fault" != loot ] || exit 12 ;;
    "scripts/build-loot-guide.ts --check")
        touch source-done ;;
    addon/test/manifest.test.lua*)
        touch source-started
        if [ "$fault" = ctrlc ]; then
            touch source-blocking
            sleep 30
            exit 0
        fi
        if [ "$expect_parallel" = true ]; then
            for i in $(seq 1 100); do
                [ -e package-started ] && break
                sleep 0.02
            done
            [ -e package-started ] || exit 6
        fi
        [ "$fault" != source ] || exit 8 ;;
esac
STUB
chmod +x bin/stub
for name in sh luac lua node npm; do ln -s stub "bin/$name"; done
run_checks() {
    rm -f calls source-started package-started source-done cancel-ready cancel-pids
    if [ "$4" = unset ]; then
        env -u ADDON_CHECK_JOBS PATH="$tmp/bin:$PATH" GITHUB_ACTIONS=$1 fault=$2 expect_parallel=$3 /bin/sh addon/check.sh > log 2>&1
    else
        PATH="$tmp/bin:$PATH" GITHUB_ACTIONS=$1 fault=$2 expect_parallel=$3 ADDON_CHECK_JOBS=$4 /bin/sh addon/check.sh > log 2>&1
    fi
}

# Explicit ADDON_CHECK_JOBS=1 runs sequentially.
run_checks false none false 1
sort calls > expected
[ "$(grep -Fxc 'sh addon/test/package.test.sh' expected)" = 1 ]
grep -Fqx "lua addon/test/qa-pending-delivery.test.lua" expected
grep -Fqx 'lua addon/test/syncbus.test.lua --old-reader' expected
grep -Fqx 'lua addon/test/design-source.test.lua' expected
grep -Fqx 'npm run test:loot' expected

# Default local execution runs in parallel and fails closed on every fault.
for fault in none package source simulator client stress loot; do
    result=0
    run_checks false "$fault" true unset || result=$?
    if [ "$fault" = none ]; then [ "$result" = 0 ]; else [ "$result" = 1 ]; fi
    sort calls > actual
    diff -u expected actual
    for suite in package simulator client stress loot; do
        grep -q "$suite-output" log
    done
done

# Explicit ADDON_CHECK_JOBS=auto and ADDON_CHECK_JOBS=2 run concurrently and run every suite once.
for valid_jobs in auto 2; do
    run_checks false none true "$valid_jobs"
    sort calls > actual
    diff -u expected actual
done

# Invalid ADDON_CHECK_JOBS values fail closed with exit 2.
for bad_jobs in "" 0 00 08 -1 abc 1000 999999999999999999999999999999999999; do
    bad_status=0
    run_checks false none false "$bad_jobs" || bad_status=$?
    [ "$bad_status" = 2 ]
done

# Cancelling addon/check.sh with SIGTERM returns 143 and terminates both worker subshells and their child processes.
rm -f calls source-started package-started source-done cancel-ready cancel-pids
PATH="$tmp/bin:$PATH" GITHUB_ACTIONS=false fault=cancel expect_parallel=false ADDON_CHECK_JOBS=2 /bin/sh addon/check.sh > log 2>&1 &
runner_pid=$!
for i in $(seq 1 200); do
    if [ -e cancel-ready ] && [ -e source-done ]; then break; fi
    sleep 0.02
done
[ -e cancel-ready ]
[ -e source-done ]
sleep 0.05
kill -TERM "$runner_pid"
cancel_status=0
wait "$runner_pid" || cancel_status=$?
[ "$cancel_status" = 143 ]
read -r worker_pid child_pid < cancel-pids
sleep 0.05
if kill -0 "$worker_pid" 2>/dev/null; then
    echo "worker process $worker_pid remained alive after SIGTERM" >&2
    exit 1
fi
if kill -0 "$child_pid" 2>/dev/null; then
    echo "child process $child_pid remained alive after SIGTERM" >&2
    exit 1
fi

# Interactive Ctrl-C in a bash pseudo-terminal during a foreground source check exits 130,
# stops later source checks, and terminates running background workers and descendants.
if command -v bash >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
    rm -f calls source-started source-blocking package-started source-done cancel-ready cancel-pids
    TMP_DIR="$tmp" python3 - <<'PY'
import os, pty, select, subprocess, sys, time

tmp = os.environ["TMP_DIR"]
master, slave = pty.openpty()
env = dict(os.environ)
env["PATH"] = f"{tmp}/bin:{env.get('PATH', '')}"
env["GITHUB_ACTIONS"] = "false"
env["fault"] = "ctrlc"
env["expect_parallel"] = "false"
env["ADDON_CHECK_JOBS"] = "2"

proc = subprocess.Popen(
    ["bash", "addon/check.sh"],
    cwd=tmp,
    env=env,
    stdin=slave,
    stdout=slave,
    stderr=slave,
    start_new_session=True,
    close_fds=True,
)
os.close(slave)

try:
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        if os.path.exists(os.path.join(tmp, "cancel-ready")) and os.path.exists(os.path.join(tmp, "source-blocking")):
            break
        time.sleep(0.02)
    else:
        proc.kill()
        sys.exit("timed out waiting for worker and foreground source check")

    time.sleep(0.05)
    os.write(master, b"\x03")

    wait_deadline = time.monotonic() + 5.0
    while time.monotonic() < wait_deadline:
        r, _, _ = select.select([master], [], [], 0.05)
        if r:
            try:
                os.read(master, 4096)
            except OSError:
                pass
        if proc.poll() is not None:
            break
    else:
        proc.kill()
        sys.exit("bash addon/check.sh did not exit after terminal Ctrl-C")

    if proc.returncode != 130:
        sys.exit(f"expected exit 130 on Ctrl-C, got {proc.returncode}")
    if os.path.exists(os.path.join(tmp, "source-done")):
        sys.exit("remaining source checks ran after terminal Ctrl-C")
    with open(os.path.join(tmp, "cancel-pids"), encoding="utf-8") as fh:
        worker_pid, child_pid = (int(tok) for tok in fh.read().split())
    time.sleep(0.05)
    for label, pid in (("worker", worker_pid), ("child", child_pid)):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            continue
        except PermissionError:
            pass
        sys.exit(f"{label} process {pid} remained alive after terminal Ctrl-C")
finally:
    os.close(master)
PY
fi

# CI mode preserves parallel execution, ::group:: output, and fail-closed faults.
for fault in none package source simulator client stress loot; do
    result=0
    run_checks true "$fault" true unset || result=$?
    if [ "$fault" = none ]; then [ "$result" = 0 ]; else [ "$result" = 1 ]; fi
    sort calls > actual
    diff -u expected actual
    for suite in package simulator client stress loot; do
        grep -q "$suite-output" log
    done
    grep -q "::group::package_checks" log
done
