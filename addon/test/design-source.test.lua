-- G1 checks the files that draw addon windows. Native item quality
-- and the shared token table own the only literal palettes.
-- Also enforce zero colored left borders and four-size type hygiene across UI, RaidTools and HubPages.
local function violations(line)
    local reasons = {}
    local function reject(reason) reasons[#reasons + 1] = reason end
    if line:find("Client%.rgb%s*%(") or line:find("|[cC]%x%x%x%x%x%x%x%x") then reject("literal colour") end
    if line:find('%f[%w]SetFont%f[%W]') or line:find('%f[%w]SetFontSize%f[%W]')
        or line:find('SetFontObject') or line:find('SetTextHeight') or line:find('fontSize%s*=%s*%d')
        or line:find('font_?size%s*=%s*%d') or line:find('font_px%s*=%s*%d')
        or line:find('apply_strategy_font%([^)]-,%s*%d') or line:find('set_font_px%(%s*%d')
        or line:find('set_row_font%([^)]-,%s*%d') or line:find('apply_font%([^)]-,%s*%d') then
        reject("local font adjustment")
    end
    if line:find("and%s+[01]%.%d+%s+or.-,%s*[%w_.]+%s+and%s+[01]%.%d+") then
        reject("conditional colour channels")
    end
    -- Zero colored left borders: make_line(..., "left", ...) must use neutral stone tokens only.
    if line:find('make_line%([^)]*"left"') then
        if not (line:find("C%.bevel") or line:find("C%.line") or line:find("C%.stroke") or line:find("C%.rule") or line:find("C%.edge")) then
            reject("colored left border")
        end
    end
    -- Crops, clamp insets and scroll positions are geometry. Ignore integer
    -- counter initializers. Colour calls with integer channels still count.
    if not (line:find("SetTexCoord") or line:find("SetClampRectInsets") or line:find("update_scrollbar")
        or line:find("boss_scroll, self.detail_scroll = nights") or line:match("^%s*local [a-z_, ]+ = [nil, 0]+$")) then
        local number = "(%d*%.?%d+)"
        for a, b, c in line:gmatch("%f[%d.]" .. number .. "%s*,%s*" .. number .. "%s*,%s*" .. number .. "%f[^%d.]") do
            if tonumber(a) <= 1 and tonumber(b) <= 1 and tonumber(c) <= 1 then
                reject("literal colour channels")
                break
            end
        end
    end
    return reasons
end

for _, example in ipairs({'Client.method(fs, "SetFont", path, 15)', 'fs:SetFont(path, size)',
        'Client.safe_text_color(fs, 1, 0, 0)', 'local tone = {.2, 0.1, 1}', 'label = "|cff123456"',
        'local font_size = 17', 'view:set_font_px(17)', 'Client.apply_strategy_font(api, fs, name, false, 17)',
        'set_bg_color(bg, on and 0.2 or 0.3, on and 0.3 or 0.4, b)', 'Client.apply_font(fs, 15)',
        'K.make_line(frame, "left", 2, C.brand, "OVERLAY")'}) do
    assert(#violations(example) > 0, example)
end

local client = dofile("addon/TigerQuartermaster/ClientAdapter.lua")
assert(client.color_code({179.999999 / 255, 0, 1}) == "|cffb400ff", "round each text colour channel")

local failures = 0
for _, file in ipairs({"UI.lua", "RaidTools.lua", "HubPages.lua", "MemberPages.lua", "RaidPages.lua", "GuildOps.lua"}) do
    local tokens, number, count = false, 0, 0
    for raw in io.lines("addon/TigerQuartermaster/" .. file) do
        number = number + 1
        local line = raw:gsub("%-%-.*$", "")
        if file == "UI.lua" and (line == "local T = {" or line == "local QUALITY_COLORS = {") then tokens = true end
        if not tokens then
            for _, reason in ipairs(violations(line)) do
                count = count + 1
                if count <= 4 then print(file .. ":" .. number .. ": " .. reason) end
            end
        end
        if line == "}" then tokens = false end
    end
    assert(not tokens, "unclosed token table")
    print(file .. " G1 violations: " .. count)
    failures = failures + count
end
assert(failures == 0, "Use colour and font tokens from UI.kit")

-- Enforce the four-size type scale (11, 12, 16, 24) in UI.lua's token table.
local allowed_sizes = {[11] = true, [12] = true, [16] = true, [24] = true}
local in_type = false
for raw in io.lines("addon/TigerQuartermaster/UI.lua") do
    local line = raw:gsub("%-%-.*$", "")
    if line:find("^%s*type%s*=%s*{") then in_type = true
    elseif in_type and line:find("^%s*},") then in_type = false
    elseif in_type then
        local sz = line:match("size%s*=%s*(%d+)")
        if sz then assert(allowed_sizes[tonumber(sz)], "Disallowed font size in T.type: " .. sz) end
    end
end
print("Type scale check: 4 sizes (11, 12, 16, 24) OK")

-- Pass 2C: Enforce player-facing non-jargon copy across UI, page, status, and guide files.
local banned_jargon = {
    {pat = "SavedVariables", label = "SavedVariables"},
    {pat = "%f[%w_]Data%.lua", label = "Data.lua"},
    {pat = "CraftsData%.lua", label = "CraftsData.lua"},
    {pat = "[Cc]ompanion", label = "companion"},
    {pat = "Sync data is not valid", label = "Sync data is not valid"},
    {pat = "version mismatch", label = "version mismatch"},
    {pat = "next sync", label = "next sync"},
    {pat = "after a sync", label = "after a sync"},
    {pat = "first loot sync", label = "first loot sync"},
    {pat = "server rejected", label = "server rejected"},
    {pat = "server refused", label = "server refused"},
    {pat = "in this client", label = "in this client"},
}
local function jargon_hits(line)
    local out = {}
    if line:find("dofile%s*%(") then return out end
    for str in line:gmatch('"([^"]*)"') do
        if not str:find("WTF/Account/<ACCOUNT>/SavedVariables/", 1, true) then
            for _, rule in ipairs(banned_jargon) do
                if str:find(rule.pat) then
                    out[#out + 1] = rule.label .. ": " .. str
                end
            end
        end
    end
    return out
end
for _, sample in ipairs({
    'msg = "Check the companion link."',
    'msg = "Real SavedVariables stay untouched."',
    'msg = "Missing ledger turns in Data.lua."',
    'msg = "Sync data is not valid (bad)."',
    'msg = "Prices arrive with the next sync."',
    'msg = "The server rejected this request."',
    'msg = "Unavailable in this client."',
}) do
    assert(#jargon_hits(sample) > 0, "jargon scanner must catch: " .. sample)
end

local jargon_files = {
    "UI.lua", "RaidTools.lua", "HubPages.lua", "MemberPages.lua", "RaidPages.lua",
    "GuildOps.lua", "Store.lua", "Calendar.lua", "Courier.lua", "Demo.lua", "Main.lua", "GuideData.lua",
}
local jargon_count = 0
for _, file in ipairs(jargon_files) do
    local n = 0
    for raw in io.lines("addon/TigerQuartermaster/" .. file) do
        n = n + 1
        local code = raw:gsub("%-%-.*$", "")
        for _, hit in ipairs(jargon_hits(code)) do
            jargon_count = jargon_count + 1
            if jargon_count <= 8 then print(file .. ":" .. n .. ": player-facing jargon -> " .. hit) end
        end
    end
end
assert(jargon_count == 0, jargon_count .. " player-facing jargon violations found")
print("Player-facing jargon scan: 0 violations across " .. #jargon_files .. " files OK")
