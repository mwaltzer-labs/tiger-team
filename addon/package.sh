#!/usr/bin/env sh
set -eu
export TZ=UTC LC_ALL=C
umask 022
cd "$(dirname "$0")/.."
if [ "$#" -lt 1 ] || [ "$#" -gt 2 ] || { [ "$#" -eq 2 ] && [ "$2" != "--release" ]; }; then
    printf '%s\n' 'Usage: sh addon/package.sh OUTPUT_DIR [--release]' >&2
    exit 2
fi
# The compatibility gate: the addon must read the data schema that the bot
# writes (Store.DATA_SCHEMA in Store.lua, ADDON_STATE_SCHEMA in addon-sync.ts). A ZIP
# with another schema is never made, so it cannot be published.
addon_schema=$(sed -n 's/^Store\.DATA_SCHEMA = \([0-9][0-9]*\)[[:space:]]*$/\1/p' addon/TigerQuartermaster/Store.lua)
bot_schema=$(sed -n 's/^export const ADDON_STATE_SCHEMA = \([0-9][0-9]*\);$/\1/p' apps/bot/src/domain/addon-sync.ts)
if [ -z "$addon_schema" ] || [ -z "$bot_schema" ]; then
    printf '%s\n' 'The data schema of the addon (Store.DATA_SCHEMA) or of the bot (ADDON_STATE_SCHEMA) cannot be read.' >&2
    exit 1
fi
if [ "$addon_schema" != "$bot_schema" ]; then
    printf 'The addon declares data schema %s, but the bot writes schema %s. Nothing was packaged.\n' "$addon_schema" "$bot_schema" >&2
    exit 1
fi
# Ship the complete source manifest.
# LUA names a Lua 5.1 interpreter when it is not "lua" (CI uses lua5.1).
"${LUA:-lua}" addon/test/manifest.test.lua addon/TigerQuartermaster

mkdir -p "$1"
output=$(cd "$1" && pwd)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM
folder="$stage/TigerQuartermaster"
mkdir "$folder"
release=${2:-}
set --
for file in Rule.lua Crafts.lua Talents.lua Gear.lua WorkOrders.lua Calendar.lua Ledger.lua Strategy.lua Totems.lua Store.lua SyncBus.lua Demo.lua ClientAdapter.lua GuideData.lua UI.lua RaidTools.lua Courier.lua GuildOps.lua MemberPages.lua RaidPages.lua OrderChecks.lua HubPages.lua Data.lua CraftsData.lua StrategyData.lua CalendarData.lua RecapData.lua LedgerData.lua MarketData.lua CoachData.lua NewsData.lua BountyData.lua GuildBankData.lua LockoutData.lua Main.lua TigerQuartermaster.toc; do
    cp "addon/TigerQuartermaster/$file" "$folder/$file"
    set -- "$@" "TigerQuartermaster/$file"
done
if [ "$release" = "--release" ]; then
    sed 's/^Client\.UPDATE_VERSION = nil$/Client.UPDATE_VERSION = Client.ADDON_VERSION/' \
        "addon/TigerQuartermaster/ClientAdapter.lua" > "$folder/ClientAdapter.lua"
    grep -Fx 'Client.UPDATE_VERSION = Client.ADDON_VERSION' "$folder/ClientAdapter.lua" > /dev/null
fi
# Strip comments and leading/trailing line whitespace from non-cmp-checked code
# modules while preserving exact line numbers, strings, and long strings.
"${LUA:-lua}" - "$folder" Rule.lua Crafts.lua Talents.lua Gear.lua WorkOrders.lua Calendar.lua Ledger.lua Strategy.lua Store.lua SyncBus.lua Demo.lua ClientAdapter.lua GuideData.lua UI.lua RaidTools.lua Main.lua <<'LUA'
local folder = arg[1]
local sbyte, sfind, ssub, srep, tconcat = string.byte, string.find, string.sub, string.rep, table.concat

local function strip_lua(src)
    local out, n = {}, 0
    local i, len = 1, #src
    local has_code = false
    local pending_ws = ""
    local function emit(tok)
        if pending_ws ~= "" then
            n = n + 1; out[n] = pending_ws
            pending_ws = ""
        end
        n = n + 1; out[n] = tok
        has_code = true
    end
    while i <= len do
        local b = sbyte(src, i)
        if b == 10 then -- \n
            pending_ws = ""
            n = n + 1; out[n] = "\n"
            has_code = false
            i = i + 1
        elseif b == 32 or b == 9 then -- space or tab
            local _, j = sfind(src, "^[ \t]+", i)
            if has_code then pending_ws = pending_ws .. ssub(src, i, j) end
            i = j + 1
        elseif b == 34 or b == 39 then -- " or '
            local j = i + 1
            while j <= len do
                local c = sbyte(src, j)
                if c == 92 then j = j + 2
                elseif c == b then j = j + 1; break
                else j = j + 1 end
            end
            emit(ssub(src, i, j - 1))
            i = j
        elseif b == 45 and sbyte(src, i + 1) == 45 then -- --
            local _, ls_end, eq = sfind(src, "^%[(=*)%[", i + 2)
            if ls_end then
                local close_s, close_e = sfind(src, "]" .. eq .. "]", ls_end + 1, true)
                local stop = close_e or len
                local _, nl = ssub(src, i, stop):gsub("\n", "")
                if nl > 0 then
                    pending_ws = ""
                    n = n + 1; out[n] = srep("\n", nl)
                    has_code = false
                elseif has_code and pending_ws == "" then
                    pending_ws = " "
                end
                i = stop + 1
            else
                local nl = sfind(src, "\n", i + 2, true)
                if nl then i = nl else i = len + 1 end
            end
        elseif b == 91 then -- [
            local _, ls_end, eq = sfind(src, "^%[(=*)%[", i)
            if ls_end then
                local close_s, close_e = sfind(src, "]" .. eq .. "]", ls_end + 1, true)
                local stop = close_e or len
                emit(ssub(src, i, stop))
                i = stop + 1
            else
                emit("[")
                i = i + 1
            end
        else
            local _, j = sfind(src, "^[^ \t\n\"'%-%[]+", i)
            if j then
                emit(ssub(src, i, j))
                i = j + 1
            else
                emit(ssub(src, i, i))
                i = i + 1
            end
        end
    end
    return tconcat(out)
end

for idx = 2, #arg do
    local name = arg[idx]
    local path = folder .. "/" .. name
    local f = assert(io.open(path, "rb"))
    local src = f:read("*a")
    f:close()
    local stripped = strip_lua(src)
    local _, orig_nl = src:gsub("\n", "")
    local _, new_nl = stripped:gsub("\n", "")
    assert(orig_nl == new_nl, name .. ": line count mismatch " .. orig_nl .. " vs " .. new_nl)
    assert(loadstring(stripped, "@" .. name))
    local w = assert(io.open(path, "wb"))
    w:write(stripped)
    w:close()
end
LUA
mkdir "$folder/Media"
for lib in LibStub/LibStub CallbackHandler-1.0/CallbackHandler-1.0 LibDataBroker-1.1/LibDataBroker-1.1 LibDBIcon-1.0/LibDBIcon-1.0; do
    mkdir -p "$folder/Libs/$(dirname "$lib")"
    cp "addon/TigerQuartermaster/Libs/$lib.lua" "$folder/Libs/$lib.lua"
done
cp addon/TigerQuartermaster/Libs/README.md "$folder/Libs/README.md"
for icon in fade crest crest256 bar grain glow caret gear lock unlock loot standings history passport records overview strategy checks groups recap professions workorders events directory guide settings timer pullcheck clear move resize land close tank healer dps shadow cut alchemy blacksmithing enchanting engineering herbalism leatherworking mining skinning tailoring cooking first_aid fishing ready fix none look info lead assist; do
    cp "addon/TigerQuartermaster/Media/$icon.tga" "$folder/Media/"
done
cp addon/TigerQuartermaster/Media/*.ttf addon/TigerQuartermaster/Media/OFL.txt addon/TigerQuartermaster/Media/Fonts.txt addon/TigerQuartermaster/Media/Icons.txt "$folder/Media/"
cp addon/README.md "$folder/INSTALL.md"
touch -t 200001010000.00 "$folder"/* "$folder"/Media/* "$folder"/Libs/*/*.lua "$folder/Libs/README.md"
(
    cd "$stage"
    zip -9 -X -q "$stage/package.zip" \
        "$@" \
        TigerQuartermaster/INSTALL.md \
        TigerQuartermaster/Media/*.tga TigerQuartermaster/Media/*.ttf TigerQuartermaster/Media/*.txt \
        TigerQuartermaster/Libs/README.md TigerQuartermaster/Libs/LibStub/LibStub.lua \
        TigerQuartermaster/Libs/CallbackHandler-1.0/CallbackHandler-1.0.lua \
        TigerQuartermaster/Libs/LibDataBroker-1.1/LibDataBroker-1.1.lua \
        TigerQuartermaster/Libs/LibDBIcon-1.0/LibDBIcon-1.0.lua
)
version=$(sed -n 's/^## Version: //p' "$folder/TigerQuartermaster.toc" | tr -d '\r')
archive="$output/TigerQuartermaster-$version.zip"
mv -f "$stage/package.zip" "$archive"
sha256sum "$archive"
