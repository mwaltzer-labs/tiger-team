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
    rm -f calls source-started package-started
    if [ -n "$4" ]; then
        PATH="$tmp/bin:$PATH" GITHUB_ACTIONS=$1 fault=$2 expect_parallel=$3 ADDON_CHECK_JOBS=$4 /bin/sh addon/check.sh > log 2>&1
    else
        env -u ADDON_CHECK_JOBS PATH="$tmp/bin:$PATH" GITHUB_ACTIONS=$1 fault=$2 expect_parallel=$3 /bin/sh addon/check.sh > log 2>&1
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
    run_checks false "$fault" true "" || result=$?
    if [ "$fault" = none ]; then [ "$result" = 0 ]; else [ "$result" = 1 ]; fi
    sort calls > actual
    diff -u expected actual
    for suite in package simulator client stress loot; do
        grep -q "$suite-output" log
    done
done

# Bounded ADDON_CHECK_JOBS=2 runs concurrently and runs every suite once.
run_checks false none true 2
sort calls > actual
diff -u expected actual

# Invalid ADDON_CHECK_JOBS fails closed with exit 2.
bad_status=0
run_checks false none false 0 || bad_status=$?
[ "$bad_status" = 2 ]

# CI mode preserves parallel execution, ::group:: output, and fail-closed faults.
for fault in none package source simulator client stress loot; do
    result=0
    run_checks true "$fault" true "" || result=$?
    if [ "$fault" = none ]; then [ "$result" = 0 ]; else [ "$result" = 1 ]; fi
    sort calls > actual
    diff -u expected actual
    for suite in package simulator client stress loot; do
        grep -q "$suite-output" log
    done
    grep -q "::group::package_checks" log
done
