#!/usr/bin/env sh
set -eu
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM

# The schema gate: a copy of the files that package.sh reads, with the addon's
# Store.DATA_SCHEMA set to the bot's state schema, then to another number.
bot_schema=$(sed -n 's/^export const ADDON_STATE_SCHEMA = \([0-9][0-9]*\);$/\1/p' apps/bot/src/domain/addon-sync.ts)
[ -n "$bot_schema" ]
copy="$stage/schema-copy"
mkdir -p "$copy/addon/test" "$copy/apps/bot/src/domain"
cp -R addon/TigerQuartermaster "$copy/addon/"
cp addon/package.sh addon/README.md "$copy/addon/"
cp addon/test/manifest.test.lua "$copy/addon/test/"
cp apps/bot/src/domain/addon-sync.ts "$copy/apps/bot/src/domain/"
for schema in "$bot_schema" "$((bot_schema + 1))"; do
    sed "s/^Store\.DATA_SCHEMA = [0-9][0-9]*$/Store.DATA_SCHEMA = $schema/" addon/TigerQuartermaster/Store.lua > "$copy/addon/TigerQuartermaster/Store.lua"
    if [ "$schema" = "$bot_schema" ]; then
        sh "$copy/addon/package.sh" "$stage/schema-same" > /dev/null
    elif sh "$copy/addon/package.sh" "$stage/schema-other" > "$stage/schema-refusal" 2>&1; then
        printf '%s\n' 'An addon with another data schema than the bot was packaged.' >&2
        exit 1
    else
        grep -F "declares data schema $schema" "$stage/schema-refusal" > /dev/null
        [ ! -e "$stage/schema-other" ] || [ -z "$(ls "$stage/schema-other")" ]
    fi
done

version=$(sed -n 's/^Client\.ADDON_VERSION = "\([0-9.]*\)"$/\1/p' addon/TigerQuartermaster/ClientAdapter.lua)
[ -n "$version" ]
name=TigerQuartermaster-$version.zip
sh addon/package.sh "$stage/first"
TZ=Pacific/Honolulu sh addon/package.sh "$stage/second with space"
cmp "$stage/first/$name" "$stage/second with space/$name"
# A rebuild must replace the archive, not keep an obsolete entry.
touch "$stage/stale.txt"
(cd "$stage" && zip -q "$stage/first/$name" stale.txt)
sh addon/package.sh "$stage/first"
cmp "$stage/first/$name" "$stage/second with space/$name"
unzip -q "$stage/first/$name" -d "$stage/unpacked"
folder="$stage/unpacked/TigerQuartermaster"
cmp addon/TigerQuartermaster/TigerQuartermaster.toc "$folder/TigerQuartermaster.toc"
lua addon/test/manifest.test.lua "$folder"
for file in CraftsData.lua StrategyData.lua CalendarData.lua RecapData.lua LedgerData.lua Totems.lua Courier.lua GuildOps.lua MemberPages.lua RaidPages.lua OrderChecks.lua HubPages.lua; do
    cmp "addon/TigerQuartermaster/$file" "$folder/$file"
done
for file in CraftsData.lua StrategyData.lua CalendarData.lua MarketData.lua CoachData.lua NewsData.lua BountyData.lua GuildBankData.lua LockoutData.lua; do
    if grep -Ev '^[[:space:]]*(--.*)?$' "$folder/$file"; then
        printf '%s must contain comments only.\n' "$file" >&2
        exit 1
    fi
done
for lib in LibStub/LibStub CallbackHandler-1.0/CallbackHandler-1.0 LibDataBroker-1.1/LibDataBroker-1.1 LibDBIcon-1.0/LibDBIcon-1.0; do
    cmp "addon/TigerQuartermaster/Libs/$lib.lua" "$folder/Libs/$lib.lua"
done
[ "$(unzip -Z -1 "$stage/first/$name" | wc -l | tr -d ' ')" = 105 ]
if grep -RFn '@INTERFACE@' "$folder"; then
    printf '%s\n' 'A template token reached the installable package.' >&2
    exit 1
fi
if grep -En 'AcceptTrade|InitiateTrade|PickupContainerItem|io\.|os\.|loadstring' "$folder"/*.lua "$folder"/Libs/*/*.lua; then
    printf '%s\n' 'Forbidden trade, reload, chat, file or code-evaluation API in package.' >&2
    exit 1
fi
# The Legendary offer and pass replies use only a targeted game whisper.
if grep -En 'SendChatMessage' "$folder/ClientAdapter.lua" | grep -v 'local send = (api.C_ChatInfo and api.C_ChatInfo.SendChatMessage) or api.SendChatMessage$'; then
    printf '%s\n' 'Game chat must use a guarded adapter function.' >&2
    exit 1
fi
# Guard client APIs in the package and in a negative-control copy.
guard_client_apis() {
    for lua_file in "$1"/*.lua; do
        base=$(basename "$lua_file")
        if [ "$base" != "ClientAdapter.lua" ] && grep -En 'SendChatMessage|SendAddonMessage|RegisterAddonMessagePrefix|GiveMasterLoot|GetMasterLootCandidate|SetLootMethod|GetNumSkillLines|GetTradeSkillInfo|GetCraftInfo|C_TradeSkillUI|GetGuildRosterInfo|ReloadUI|InviteUnit|ConvertToRaid|SetRaidSubgroup|SwapRaidSubgroup|PromoteToAssistant|AcceptGroup' "$lua_file"; then
            printf 'Guarded game API outside ClientAdapter.lua: %s\n' "$base" >&2
            return 1
        fi
    done
}
guard_client_apis "$folder"
guard_copy="$stage/guard-copy"
cp -R "$folder" "$guard_copy"
printf '%s\n' 'ReloadUI()' >> "$guard_copy/Rule.lua"
if guard_client_apis "$guard_copy" > /dev/null 2>&1; then
    printf '%s\n' 'The reload guard did not reject another file.' >&2
    exit 1
fi
# Only the shared send action and the Recap button can call the reload wrapper.
reload_sites() {
    for lua_file in "$1"/*.lua; do
        printf '%s:%s\n' "$(basename "$lua_file")" "$(grep -c 'Client\.reload_ui(' "$lua_file")"
    done | grep -v ':0$' | tr '\n' ' '
}
export LC_ALL=C
expected_sites='Calendar.lua:1 ClientAdapter.lua:1 RaidTools.lua:1 '
[ "$(grep -c 'ReloadUI' "$folder/ClientAdapter.lua")" = 2 ]
[ "$(reload_sites "$folder")" = "$expected_sites" ]
printf '%s\n' 'Client.reload_ui(api)' >> "$guard_copy/Rule.lua"
if [ "$(reload_sites "$guard_copy")" = "$expected_sites" ]; then
    printf '%s\n' 'The reload call-site check did not see a new caller.' >&2
    exit 1
fi
lua addon/test/client.test.lua "$folder" local
sh addon/package.sh "$stage/release" --release
unzip -q "$stage/release/$name" -d "$stage/unpacked-release"
lua addon/test/client.test.lua "$stage/unpacked-release/TigerQuartermaster" release
QM_QA_ROOT="$stage/unpacked-release/TigerQuartermaster" lua addon/test/qa-live.test.lua
# An installer must not supply or override a package's supported client metadata.
if sh addon/package.sh "$stage/rejected" 12345; then
    printf '%s\n' 'An interface override was accepted.' >&2
    exit 1
fi
[ ! -e "$stage/rejected" ]
mkdir -p "$stage/invalid/Media"
for asset in addon/TigerQuartermaster/Media/*.tga addon/TigerQuartermaster/Media/*.ttf addon/TigerQuartermaster/Media/*.txt; do
    cmp "$asset" "$folder/Media/${asset##*/}"
    cp "$asset" "$stage/invalid/Media/"
done
cp "$folder"/*.lua "$stage/invalid/"
cp -R "$folder/Libs" "$stage/invalid/Libs"
cp "$folder/TigerQuartermaster.toc" "$stage/invalid/"
printf '%s\n' 'return { WHATS_NEW = { version = "99.0.0" } }' > "$stage/invalid/UI.lua"
if lua addon/test/manifest.test.lua "$stage/invalid" > "$stage/refusal" 2>&1; then
    printf '%s\n' 'The manifest accepted release notes from a newer version.' >&2
    exit 1
fi
grep -F "What's new cannot be newer than the addon version" "$stage/refusal" > /dev/null
cp "$folder/UI.lua" "$stage/invalid/"
for change in placeholder interface flavor; do
    lua - "$folder/TigerQuartermaster.toc" "$stage/invalid/TigerQuartermaster.toc" "$change" <<'LUA'
local source = assert(io.open(arg[1], "r"))
local value = source:read("*a")
source:close()
if arg[3] == "placeholder" then value = value:gsub("16001", "@INTERFACE@")
elseif arg[3] == "interface" then value = value:gsub("16001", "120105")
else value = value:gsub("camelot", "standard") end
local output = assert(io.open(arg[2], "w"))
output:write(value)
output:close()
LUA
    if lua addon/test/manifest.test.lua "$stage/invalid" > "$stage/refusal" 2>&1; then
        printf 'Invalid manifest was accepted: %s\n' "$change" >&2
        exit 1
    fi
    case "$change" in
        placeholder) grep -F 'manifest must not contain template tokens' "$stage/refusal" > /dev/null ;;
        interface) grep -F 'unsupported Forever interface' "$stage/refusal" > /dev/null ;;
        flavor) grep -F 'unsupported game flavor' "$stage/refusal" > /dev/null ;;
    esac
done
printf '%s\n' 'PASS package: schema gate, deterministic TigerQuartermaster ZIP, manifest, safety checks, client tests, and flavor/interface gates'
