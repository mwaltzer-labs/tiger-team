#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/.."

# Each long suite runs beside the short source checks unless ADDON_CHECK_JOBS=1
# requests sequential execution. The package check runs both ZIP clients in its
# own temporary directory. The other suites only read the source checkout.
if [ -z "${ADDON_CHECK_JOBS+x}" ]; then
    jobs=auto
else
    jobs=$ADDON_CHECK_JOBS
fi
case "$jobs" in
    auto)
        parallel=true
        max_jobs=6
        ;;
    1)
        parallel=false
        max_jobs=1
        ;;
    [1-9]|[1-9][0-9]|[1-9][0-9][0-9])
        parallel=true
        max_jobs=$jobs
        ;;
    *)
        printf 'ADDON_CHECK_JOBS must be a positive integer (1-999) without leading zeros or auto (got: %s)\n' "$jobs" >&2
        exit 2
        ;;
esac

failed=0
run() {
    "$@" || {
        status=$?
        if [ "$parallel" != true ] && [ "${GITHUB_ACTIONS:-}" != true ]; then exit "$status"; fi
        if [ "${GITHUB_ACTIONS:-}" = true ]; then
            printf '::error::Failed (%s) %s\n' "$status" "$*" >&2
        else
            printf 'Failed (%s) %s\n' "$status" "$*" >&2
        fi
        failed=1
    }
}

package_checks() {
    run sh addon/test/package.test.sh
}
raid_simulation() {
    run lua addon/test/qa/run.lua 713941 120
    run sh addon/test/qa-controls.sh
}
# The client suite also runs the seeded "sim:" cases for drags, layouts and Sure? buttons (seed 713941).
client_suite() {
    run lua addon/test/client.test.lua addon/TigerQuartermaster
}
# Seeded stress cases (seed 713941): reloads, late chunks, clocks, huge values, and the "sim:" cases for
# late joiners over a reload and for an unsynced or corrupt Data.lua.
stress_suite() {
    run lua addon/test/stress.test.lua addon/TigerQuartermaster
}
# The loot sim: the oracle, the bot and this addon must give the same results.
loot_simulation() {
    run npm run test:loot
}

suites='package_checks raid_simulation client_suite stress_suite loot_simulation'
pids=
running=0
pending_suites=

launch_suite() {
    ( "$1"; exit "$failed" ) </dev/null >"$logs/$1" 2>&1 &
    pids="$pids $!"
    running=$((running + 1))
}

reap_one() {
    set -- $pids
    first_pid=$1
    wait "$first_pid" || failed=1
    shift
    pids="$*"
    running=$((running - 1))
}

descendants_of() {
    parent=$1
    children=$(ps -e -o pid= -o ppid= 2>/dev/null | awk -v p="$parent" '$2 == p { print $1 }') || return 0
    for child in $children; do
        descendants_of "$child"
        printf '%s\n' "$child"
    done
}

signal_workers() {
    worker_sig=$1
    for pid in $pids; do
        if ! kill "-$worker_sig" "-$pid" 2>/dev/null; then
            for child in $(descendants_of "$pid"); do
                kill "-$worker_sig" "$child" 2>/dev/null || true
            done
            kill "-$worker_sig" "$pid" 2>/dev/null || true
        fi
    done
}

cancel_workers() {
    cancel_sig=$1
    trap '' HUP INT TERM
    signal_workers TERM
    waited=0
    while [ "$waited" -lt 20 ]; do
        alive=false
        for pid in $pids; do
            if kill -0 "$pid" 2>/dev/null || kill -0 "-$pid" 2>/dev/null; then
                alive=true
                break
            fi
        done
        if [ "$alive" = false ]; then break; fi
        sleep 0.05
        waited=$((waited + 1))
    done
    signal_workers KILL
    for pid in $pids; do
        wait "$pid" 2>/dev/null || true
    done
    rm -rf "$logs"
    trap - EXIT HUP INT TERM
    case "$cancel_sig" in
        HUP) exit 129 ;;
        INT) exit 130 ;;
        TERM) exit 143 ;;
        *) exit 1 ;;
    esac
}

if [ "$parallel" = true ]; then
    logs=$(mktemp -d)
    trap 'rm -rf "$logs"' EXIT
    trap 'cancel_workers HUP' HUP
    trap 'cancel_workers INT' INT
    trap 'cancel_workers TERM' TERM
    bg_slots=$((max_jobs - 1))
    for suite in $suites; do
        if [ "$running" -lt "$bg_slots" ]; then
            launch_suite "$suite"
        else
            pending_suites="$pending_suites $suite"
        fi
    done
fi

for file in addon/check.sh addon/test/check-orchestration.test.sh addon/test/client-filter.test.sh addon/package.sh addon/test/package.test.sh addon/test/qa-mutations.sh addon/test/qa-controls.sh addon/test/qa/nightly.test.sh .github/scripts/qa-step.sh addon/test/legendary-save.test.sh addon/test/*-roundtrip.test.sh; do
    run sh -n "$file"
done
run sh addon/test/check-orchestration.test.sh
run sh addon/test/client-filter.test.sh
run luac -p addon/TigerQuartermaster/*.lua addon/TigerQuartermaster/Libs/*/*.lua addon/test/*.lua addon/test/qa/*.lua
if [ -f .luacheckrc ] && luacheck_bin=$(command -v luacheck 2>/dev/null); then
    run "$luacheck_bin" --no-cache --config .luacheckrc addon/TigerQuartermaster
fi
run lua addon/test/manifest.test.lua addon/TigerQuartermaster
run lua addon/test/restricted-values.test.lua addon/TigerQuartermaster
run lua addon/test/companion.test.lua
run lua addon/test/highlight.test.lua
run lua addon/test/qa-live.test.lua
run lua addon/test/qa-pending-delivery.test.lua
run sh addon/test/qa-mutations.sh
run lua addon/test/legendary.test.lua
run sh addon/test/legendary-save.test.sh
run sh addon/test/legendary-vectors-roundtrip.test.sh
run lua addon/test/rule.test.lua
run lua addon/test/store.test.lua
run lua addon/test/crafts.test.lua
run lua addon/test/talents.test.lua
run lua addon/test/gear.test.lua
run lua addon/test/workorders.test.lua
run lua addon/test/calendar.test.lua
run lua addon/test/ledger.test.lua
run lua addon/test/strategy.test.lua
run lua addon/test/strategyedit.test.lua
run lua addon/test/raidtools.test.lua
run lua addon/test/totems.test.lua
run lua addon/test/ordergossip.test.lua addon/TigerQuartermaster
run lua addon/test/syncbus.test.lua --old-reader
run lua addon/test/design-source.test.lua
run node scripts/build-loot-guide.ts --check

if [ "$parallel" != true ]; then
    for suite in $suites; do "$suite"; done
else
    for suite in $pending_suites; do
        while [ "$running" -ge "$max_jobs" ]; do
            reap_one
        done
        launch_suite "$suite"
    done
    while [ "$running" -gt 0 ]; do
        reap_one
    done
    for suite in $suites; do
        if [ "${GITHUB_ACTIONS:-}" = true ]; then
            echo "::group::$suite"
            cat "$logs/$suite"
            echo "::endgroup::"
        else
            echo "== $suite =="
            cat "$logs/$suite"
        fi
    done
    trap - HUP INT TERM
fi
exit "$failed"
