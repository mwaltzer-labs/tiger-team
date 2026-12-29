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
        if [ "$fault" = cancel ]; then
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
