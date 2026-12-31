-- Host-side manifest gate. No client build probe or runtime compatibility claim.
local root = assert(arg[1], "addon folder required")
local file = assert(io.open(root .. "/TigerQuartermaster.toc", "r"))
local manifest = file:read("*a")
file:close()
assert(not manifest:find("@", 1, true), "manifest must not contain template tokens")
local headers, files = {}, {}
for line in manifest:gmatch("[^\r\n]+") do
    local key, value = line:match("^## ([%w]+): (.+)$")
    if key then
        assert(not headers[key], "duplicate manifest field: " .. key)
        headers[key] = value
    elseif line:match("%.lua$") then
        assert(line:match("^%w+%.lua$") or line:match("^Libs\\[%w%-%.]+\\[%w%-%.]+%.lua$"), "unsafe load-order path")
        files[#files + 1] = line
        local code = assert(io.open(root .. "/" .. line:gsub("\\", "/"), "r"), "missing load-order file: " .. line)
        code:close()
    else
        assert(line:match("^%s*$"), "unexpected manifest line")
    end
end
-- Corroborated installed manifests: MW Timeline, MW Affliction, BigWigs,
-- and the camelot-only EllesmereUI Forever Essentials variant. See API-EVIDENCE.md.
assert(headers.Interface == "16001", "unsupported Forever interface")
assert(headers.AllowLoadGameType == "camelot", "unsupported game flavor")
assert(headers.IconTexture == "Interface\\AddOns\\TigerQuartermaster\\Media\\crest", "incorrect icon texture")
local crest = assert(io.open(root .. "/Media/crest.tga", "rb"), "missing crest texture")
crest:close()
for _, spec in ipairs({
    {"bar", 256, 32},
    {"grain", 128, 128},
    {"glow", 64, 64},
    {"crest256", 128, 128},
}) do
    local tfile = assert(io.open(root .. "/Media/" .. spec[1] .. ".tga", "rb"), "missing texture: " .. spec[1])
    local tdata = tfile:read("*a")
    tfile:close()
    local w, h = spec[2], spec[3]
    local header = string.char(0, 0, 2) .. string.rep(string.char(0), 9)
        .. string.char(w % 256, math.floor(w / 256), h % 256, math.floor(h / 256), 32, 40)
    assert(#tdata == 18 + w * h * 4 and tdata:sub(1, 18) == header,
        string.format("expected a %d x %d 32-bit RGBA TGA: %s", w, h, spec[1]))
end
local icons = {}
for _, name in ipairs({"gear", "lock", "unlock", "loot", "standings", "history", "passport", "records", "overview", "strategy", "checks", "groups", "recap", "professions", "workorders", "events", "directory", "guide", "settings", "timer", "pullcheck", "clear", "move", "resize", "land", "close"}) do
    local file = assert(io.open(root .. "/Media/" .. name .. ".tga", "rb"), "missing icon: " .. name)
    local data = file:read("*a")
    file:close()
    local header = string.char(0, 0, 2) .. string.rep(string.char(0), 9) .. string.char(32, 0, 32, 0, 32, 40)
    assert(#data == 18 + 32 * 32 * 4 and data:sub(1, 18) == header, "expected a 32 x 32 RGBA icon: " .. name)
    local clear, solid = false, false
    for i = 22, #data, 4 do
        clear = clear or data:byte(i) == 0
        solid = solid or data:byte(i) == 255
    end
    assert(clear and solid, "icon needs a transparent background and a visible shape: " .. name)
    assert(not icons[data], "duplicate icon: " .. name)
    icons[data] = true
end
local Rule = dofile(root .. "/Rule.lua")
assert(Rule.is_update_version(headers.Version), "incorrect package version")
assert(headers.SavedVariables == "TigerQuartermasterDB", "incorrect saved-variable declaration")
assert(headers.Title == "Tiger Team", "incorrect addon title")
assert(
    table.concat(files, ",") == "Libs\\LibStub\\LibStub.lua,Libs\\CallbackHandler-1.0\\CallbackHandler-1.0.lua,Libs\\LibDataBroker-1.1\\LibDataBroker-1.1.lua,Libs\\LibDBIcon-1.0\\LibDBIcon-1.0.lua,Rule.lua,Crafts.lua,Talents.lua,Gear.lua,WorkOrders.lua,Calendar.lua,Ledger.lua,Strategy.lua,Totems.lua,Store.lua,SyncBus.lua,Demo.lua,ClientAdapter.lua,GuideData.lua,UI.lua,RaidTools.lua,Courier.lua,GuildOps.lua,MemberPages.lua,RaidPages.lua,OrderChecks.lua,HubPages.lua,Data.lua,CraftsData.lua,StrategyData.lua,CalendarData.lua,RecapData.lua,LedgerData.lua,MarketData.lua,CoachData.lua,NewsData.lua,BountyData.lua,GuildBankData.lua,LockoutData.lua,Main.lua",
    "incorrect load order"
)
local store_file = assert(io.open(root .. "/Store.lua", "r"))
local store_src = store_file:read("*a")
store_file:close()
assert(store_src:match("\nStore%.DB_SCHEMA = 2%s*\n"), "Store.lua must declare SavedVariables schema 2")
assert(store_src:match("\nStore%.DATA_SCHEMA = 3%s*\n"), "Store.lua must declare Data.lua schema 3")
assert(store_src:match('\nStore%.ADDON_VERSION = "([%d.]+)"%s*\n') == headers.Version, "Store.lua version must match TOC")

local client_file = assert(io.open(root .. "/ClientAdapter.lua", "r"))
local client_src = client_file:read("*a")
client_file:close()
assert(client_src:match('\nClient%.ADDON_VERSION = "([%d.]+)"%s*\n') == headers.Version, "ClientAdapter.lua version must match TOC")

local ui = dofile(root .. "/UI.lua")
local notes = ui.WHATS_NEW
assert(notes and Rule.is_update_version(notes.version) and not Rule.is_newer_version(notes.version, headers.Version),
    "What's new cannot be newer than the addon version")
assert(type(notes.headline) == "string" and notes.headline:find("%S") and type(notes.sections) == "table" and #notes.sections > 0,
    "What's new needs a headline and release notes")
local history = ui.RELEASE_NOTES
assert(type(history) == "table" and history[1] == notes, "What's new must be the newest of the release notes")
for index, entry in ipairs(history) do
    assert(index == 1 or Rule.is_newer_version(history[index - 1].version, entry.version),
        "release notes must go from the newest to the oldest version without repeats: " .. entry.version)
    assert(type(entry.headline) == "string" and entry.headline:find("%S") and type(entry.sections) == "table" and #entry.sections > 0
        and type(entry.tips) == "table", "each release needs a headline, notes and tips: " .. entry.version)
    local lines = 0
    for _, section in ipairs(entry.sections) do
        assert(type(section.title) == "string" and #section.bullets > 0, "each section needs a title and lines: " .. entry.version)
        lines = lines + #section.bullets
    end
    assert(lines <= ui.NEWS_MAX_BULLETS, "release " .. entry.version .. " has more lines than the popup can show")
end

if arg[2] == "--downloads" then
    local bus = assert(dofile(root .. "/SyncBus.lua"))
    -- Keep the first release that accepts receipts as the minimum for later releases.
    local first = headers.Version
    for _, entry in ipairs(history) do
        if Rule.is_newer_version(entry.version, "0.14.18") then first = entry.version end
    end
    assert(bus.RECEIPT_VERSION == first, "Receipt support starts at " .. bus.RECEIPT_VERSION .. ", found " .. first)
end

print("PASS manifest: TigerQuartermaster.toc, interface 16001, camelot, v" .. headers.Version .. ", Data schema 3, SavedVariables schema 2, TigerQuartermasterDB, and load order")
for _, face in ipairs({"QuartermasterSans-Regular", "QuartermasterSans-SemiBold", "QuartermasterSansCondensed-Medium", "QuartermasterSansCondensed-Bold"}) do
    local font = assert(io.open(root .. "/Media/" .. face .. ".ttf", "rb"), face)
    assert(font:read(4) == string.char(0, 1, 0, 0))
    font:close()
end
