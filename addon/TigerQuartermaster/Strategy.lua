local _, ns = ...

-- Boss strategies of the guild. The member installer writes them to StrategyData.lua
-- (global TigerQuartermasterStrategies). This module checks that data and gives it out.
-- It never raises an error: a missing global, another schema or a bad entry gives less
-- data, not a failure. The data is optional, so an installer that never wrote it works.
-- No UI and no game API belong here.
local Strategy = {}
local type, pairs, ipairs, math_floor, math_min = type, pairs, ipairs, math.floor, math.min
local sbyte, sfind, slower, ssub, tconcat = string.byte, string.find, string.lower, string.sub, table.concat

Strategy.SCHEMA = 1
Strategy.MAX_STRATEGIES = 100

-- Byte limits, the same as the installer. The server counts characters: one character can
-- use up to 4 bytes in UTF-8, and the server doubles each "|" sign.
local MAX = {
    revision = 80, label = 160, boss = 640, summary = 1600, phase = 240, line = 800, when = 240, player = 96,
    ability = 240, note = 480, item = 320, confirmed = 64,
    phases = 8, lines = 12, cooldowns = 40, items = 20,
}

local night_keys = {wednesday = true, sunday = true}
local schools = {fire = true, frost = true, nature = true, shadow = true, arcane = true}

local function integer(value, min, max)
    return type(value) == "number" and value >= min and value <= max and value == math_floor(value)
end

-- A text has no control character, and each "|" sign is doubled, so it shows as one sign
-- and never starts a color, texture, link or hidden-text code.
local function text(value, max)
    if type(value) ~= "string" or #value > max or value:find("%c") then return nil end
    if value:gsub("||", ""):find("|", 1, true) then return nil end
    return value
end

local function text_list(value, max_items, max)
    local out = {}
    if type(value) ~= "table" then return out end
    for i = 1, math_min(#value, max_items) do
        local item = text(value[i], max)
        if item and item ~= "" then out[#out + 1] = item end
    end
    return out
end

local function phase_list(value)
    local out = {}
    if type(value) ~= "table" then return out end
    for i = 1, math.min(#value, MAX.phases) do
        local row = value[i]
        local name = type(row) == "table" and text(row.name, MAX.phase)
        local lines = type(row) == "table" and text_list(row.lines, MAX.lines, MAX.line)
        if name and name ~= "" and #lines > 0 then out[#out + 1] = {name = name, lines = lines} end
    end
    return out
end

local function cooldown_list(value)
    local out = {}
    if type(value) ~= "table" then return out end
    for i = 1, math.min(#value, MAX.cooldowns) do
        local row = value[i]
        if type(row) == "table" then
            local when, player, ability = text(row.when, MAX.when), text(row.player, MAX.player), text(row.ability, MAX.ability)
            local note = row.note ~= nil and text(row.note, MAX.note) or nil
            if when and player and ability and when ~= "" and player ~= "" and ability ~= "" and (row.note == nil or note) then
                out[#out + 1] = {when = when, player = player, ability = ability, note = note}
            end
        end
    end
    return out
end

local function game_id(value) return integer(value, 1, 2147483647) end

-- The game IDs of the consumables: a list of {name, item_id, aura_spell_id}. A row stays when its name is one of the
-- names exactly, the name occurs once in the list, and its IDs are valid. Names are in the stored form (doubled "|").
local function consumable_ids(value, names)
    local out = {}
    if type(value) ~= "table" then return out end
    local known, count = {}, {}
    for _, name in ipairs(names) do known[name] = true end
    local rows = math.min(#value, MAX.items)
    for i = 1, rows do
        local row = value[i]
        if type(row) == "table" and type(row.name) == "string" then count[row.name] = (count[row.name] or 0) + 1 end
    end
    for i = 1, rows do
        local row = value[i]
        if type(row) == "table" and known[row.name] and count[row.name] == 1 and game_id(row.item_id)
            and (row.aura_spell_id == nil or game_id(row.aura_spell_id)) then
            out[#out + 1] = {name = row.name, item_id = row.item_id, aura_spell_id = row.aura_spell_id}
        end
    end
    return out
end

local function pull_check(value)
    local check = type(value) == "table" and value or {}
    local consumables = text_list(check.consumables, MAX.items, MAX.item)
    local resistances = {}
    if type(check.resistances) == "table" then
        for i = 1, math.min(#check.resistances, 5) do
            local row = check.resistances[i]
            if type(row) == "table" and schools[row.school] and integer(row.min, 1, 500) then
                resistances[#resistances + 1] = {school = row.school, min = row.min}
            end
        end
    end
    return {
        buffs = text_list(check.buffs, MAX.items, MAX.item),
        consumables = consumables,
        consumable_ids = consumable_ids(check.consumable_ids, consumables),
        resistances = resistances,
        min_durability_pct = integer(check.min_durability_pct, 1, 100) and check.min_durability_pct or nil,
    }
end

local function one_strategy(row)
    if type(row) ~= "table" or not integer(row.id, 1, 2147483647) or not night_keys[row.night] then return nil end
    local boss, boss_key = text(row.boss, MAX.boss), text(row.boss_key, MAX.boss)
    if not boss or boss == "" or not boss_key or boss_key == "" then return nil end
    local summary = row.summary ~= nil and text(row.summary, MAX.summary) or nil
    if row.summary ~= nil and not summary then return nil end
    local phases = phase_list(row.phases)
    if #phases == 0 then return nil end
    return {
        id = row.id, night = row.night, boss = boss, boss_key = boss_key, summary = summary, phases = phases,
        cooldowns = cooldown_list(row.cooldowns), pull_check = pull_check(row.pull_check),
        confirmed_at = text(row.confirmed_at, MAX.confirmed) or "",
    }
end

local EMPTY = {revision = nil, nights = {}, my_nights = {}, strategies = {}, by_night = {}}

local state = EMPTY
local loaded = false

local function group_by_night(strategies)
    table.sort(strategies, function(a, b)
        if a.night ~= b.night then return a.night < b.night end
        return a.boss_key < b.boss_key
    end)
    local by_night = {}
    for _, item in ipairs(strategies) do
        by_night[item.night] = by_night[item.night] or {}
        table.insert(by_night[item.night], item)
    end
    return by_night
end

-- The checked data of a raw table, or nil when the table is not usable.
local function build(raw)
    if type(raw) ~= "table" or raw.schema ~= Strategy.SCHEMA then return nil end
    local revision = text(raw.revision, MAX.revision)
    if not revision or revision == "" then return nil end

    local nights, seen = {}, {}
    if type(raw.nights) == "table" then
        for i = 1, math.min(#raw.nights, 2) do
            local row = raw.nights[i]
            local label = type(row) == "table" and text(row.label, MAX.label)
            if label and label ~= "" and night_keys[row.key] and not seen[row.key] then
                seen[row.key] = true
                nights[#nights + 1] = {key = row.key, label = label}
            end
        end
    end

    local mine, mine_seen = {}, {}
    if type(raw.my_nights) == "table" then
        for i = 1, math.min(#raw.my_nights, 2) do
            local key = raw.my_nights[i]
            if night_keys[key] and not mine_seen[key] then
                mine_seen[key] = true
                mine[#mine + 1] = key
            end
        end
    end

    local strategies, ids = {}, {}
    if type(raw.strategies) == "table" then
        for i = 1, math.min(#raw.strategies, Strategy.MAX_STRATEGIES) do
            local item = one_strategy(raw.strategies[i])
            local slot = item and item.night .. "\t" .. item.boss_key
            if item and not ids[slot] then
                ids[slot] = true
                strategies[#strategies + 1] = item
            end
        end
    end
    local by_night = group_by_night(strategies)

    return {revision = revision, nights = nights, my_nights = mine, strategies = strategies, by_night = by_night}
end

-- Check a raw table and make it the current data. Returns true when the table was usable.
-- A table that is not usable leaves no data (the addon then shows no strategies).
-- A second result gives the error of a build that threw. The optional handler sees it before the stack unwinds.
function Strategy.load(raw, handler)
    local ok, result = xpcall(function() return build(raw) end, handler or function(err) return err end)
    loaded = true
    state = ok and result or EMPTY
    return state ~= EMPTY, (not ok) and result or nil
end

-- The data is read from the global at the first use, so the load order of the files does not matter.
local function current()
    if not loaded then Strategy.load(rawget(_G, "TigerQuartermasterStrategies")) end
    return state
end

-- Edits made in a raid. An edit replaces the confirmed strategy of its night and boss, until
-- a confirmed strategy with a higher ID arrives. It is never confirmed. Main.lua keeps the text in the
-- saved data and gives it back after a reload (Strategy.rebuild_edit).
local edits = {}
local merged, merged_for

local function slot_of(night, boss_key) return night .. "\t" .. boss_key end

-- The data with the edits on top. A new load of the data drops each edit that it makes old.
local function effective()
    local data = current()
    if next(edits) == nil then return data end
    if merged and merged_for == data then return merged end
    local strategies, used = {}, {}
    for _, item in ipairs(data.strategies) do
        local slot = slot_of(item.night, item.boss_key)
        local edit = edits[slot]
        if edit and item.id > edit.id then
            edits[slot] = nil
            edit = nil
        end
        used[slot] = true
        strategies[#strategies + 1] = edit or item
    end
    for slot, edit in pairs(edits) do
        if not used[slot] then strategies[#strategies + 1] = edit end
    end
    local by_night = group_by_night(strategies)
    merged_for = data
    merged = {revision = data.revision, nights = data.nights, my_nights = data.my_nights, strategies = strategies, by_night = by_night}
    if next(edits) == nil then merged = nil; return data end
    return merged
end

-- The raid nights of the guild: a list of {key, label}. Empty without data.
function Strategy.nights() return current().nights end

-- The night keys of this member. Empty means unknown: show every night.
function Strategy.my_nights() return current().my_nights end

-- The strategies of one night, or of every night when night is nil. Read only. Ordered by boss key.
-- An edit made in a raid shows in place of the confirmed strategy (item.edited is true).
function Strategy.list(night)
    local data = effective()
    if night == nil then return data.strategies end
    return data.by_night[night] or {}
end

-- The strategy of one night and boss key (see Strategy.boss_key), or nil.
function Strategy.find(night, boss_key)
    for _, item in ipairs(Strategy.list(night)) do
        if item.boss_key == boss_key then return item end
    end
    return nil
end

-- The confirmed strategy of one night and boss key, with no edit on it, or nil.
function Strategy.find_confirmed(night, boss_key)
    for _, item in ipairs(current().by_night[night] or {}) do
        if item.boss_key == boss_key then return item end
    end
    return nil
end

-- The confirmed strategy that an edit starts from: the one with exactly base_id, or nil. Never an earlier edit,
-- and never an older confirmed copy.
function Strategy.confirmed_base(night, boss_key, base_id)
    local confirmed = Strategy.find_confirmed(night, boss_key)
    return confirmed and confirmed.id == base_id and confirmed or nil
end

-- The revision of the data that is loaded, or nil without data.
function Strategy.revision() return current().revision end

-- The same key as the server (packages/core/src/boss-strategy.ts, bossKey): curly quotes become
-- "'", white space is trimmed and made one space, and letters are lower case. Lower case covers
-- ASCII and the Latin-1 capitals. A name in another script keeps its case.
local unicode_spaces = {
    "\194\160", "\225\154\128", "\226\128\128", "\226\128\129", "\226\128\130", "\226\128\131", "\226\128\132",
    "\226\128\133", "\226\128\134", "\226\128\135", "\226\128\136", "\226\128\137", "\226\128\138",
    "\226\128\168", "\226\128\169", "\226\128\175", "\226\129\159", "\227\128\128", "\239\187\191",
}

function Strategy.boss_key(name)
    if type(name) ~= "string" then return "" end
    local key = name:gsub("\226\128\152", "'"):gsub("\226\128\153", "'")
    for _, space in ipairs(unicode_spaces) do key = key:gsub(space, " ") end
    key = key:gsub("%s+", " "):gsub("^ ", ""):gsub(" $", "")
    key = key:gsub("\195([\128-\158])", function(byte)
        if byte == "\151" then return nil end
        return "\195" .. string.char(byte:byte() + 32)
    end)
    return key:lower()
end

local markers = {star = 1, circle = 2, diamond = 3, triangle = 4, moon = 5, square = 6, cross = 7, skull = 8}
local MARKER_TEX = {}
for k, v in pairs(markers) do
    MARKER_TEX[k] = "|TInterface\\TargetingFrame\\UI-RaidTargetingIcon_" .. v .. ":14:14:0:-3|t"
end

local WORD_BYTE = {}
for b = 0, 255 do
    if b >= 128 or b == 95 or (b >= 48 and b <= 57) or (b >= 65 and b <= 90) or (b >= 97 and b <= 122) then
        WORD_BYTE[b] = true
    end
end

-- Index the names once for the page. A longer name takes precedence at the same position.
function Strategy.name_index(own_name, roster)
    local index = {_ct = {}, _co = {}}
    local function add(name, own, color)
        if type(name) ~= "string" or name == "" or sfind(name, "|", 1, true) then return end
        local lower = slower(name)
        local first = sbyte(lower)
        local bucket = index[first]
        if not bucket then bucket = {}; index[first] = bucket end
        local nlen = #name
        local entry = {name = name, len = nlen, lower = lower, own = own}
        if type(color) == "string" and color:match("^%x%x%x%x%x%x$") then
            entry.colored = "|cff" .. color .. name .. "|r"
        end
        local pos = #bucket + 1
        while pos > 1 and bucket[pos - 1].len < nlen do pos = pos - 1 end
        table.insert(bucket, pos, entry)
    end
    add(own_name, true)
    if roster then
        for i = 1, #roster do
            local row = roster[i]
            add(row.name, false, row.color)
        end
    end
    return index
end

-- Copy unchanged text in spans. Keep the escaped pipes in the source.
function Strategy.render_indexed(value, index)
    local source = type(value) == "string" and value or ""
    local ct = index._ct
    if not ct then
        ct = {}
        index._ct, index._co = ct, {}
    end
    local cached = ct[source]
    if cached ~= nil then return cached, index._co[source] end
    local lower = slower(source)
    local len = #source
    local out, own, pos, start = nil, false, 1, 1
    while pos <= len do
        local bucket = index[sbyte(lower, pos)]
        local replacement, last
        if bucket and not WORD_BYTE[sbyte(source, pos - 1)] then
            for i = 1, #bucket do
                local row = bucket[i]
                local finish = pos + (row.len or #row.name) - 1
                if not WORD_BYTE[sbyte(source, finish + 1)] and ssub(lower, pos, finish) == row.lower then
                    last = finish
                    if row.own then
                        replacement = "|cffffd100" .. ssub(source, pos, last) .. "|r"
                        own = true
                    else
                        replacement = row.colored
                    end
                    break
                end
            end
        end
        if not last and sbyte(source, pos) == 123 then -- {
            local _, finish, token = sfind(source, "^%{([%a]+)%}", pos)
            local tex = token and MARKER_TEX[token]
            if tex then
                replacement = tex
                last = finish
            end
        end
        if replacement then
            if not out then out = {} end
            if start < pos then out[#out + 1] = ssub(source, start, pos - 1) end
            out[#out + 1] = replacement
            start = last + 1
        end
        pos = (last or pos) + 1
    end
    local res = source
    if out then
        out[#out + 1] = ssub(source, start)
        res = tconcat(out)
    end
    ct[source], index._co[source] = res, own
    return res, own
end

function Strategy.render_line(value, own_name, roster)
    return Strategy.render_indexed(value, Strategy.name_index(own_name, roster))
end

function Strategy.ordered_nights(nights, mine)
    local preferred, out = {}, {}
    for _, key in ipairs(mine or {}) do preferred[key] = true end
    for _, night in ipairs(nights or {}) do if preferred[night.key] then out[#out + 1] = night end end
    for _, night in ipairs(nights or {}) do if not preferred[night.key] then out[#out + 1] = night end end
    return out
end

-- The raid message contains an identity, never strategy text. The last separator
-- is used because a validated boss key can contain doubled pipe characters.
function Strategy.encode_pick(night, boss_key, id)
    if not night_keys[night] or type(boss_key) ~= "string" or boss_key == ""
        or #boss_key > MAX.boss or boss_key:find("%c") or not integer(id, 1, 2147483647) then return nil end
    if boss_key:gsub("||", ""):find("|", 1, true) then return nil end
    local message = "S1|" .. night .. "|" .. boss_key .. "|" .. tostring(id)
    if #message + #"TigerQMST" + 1 > 255 then return nil end
    return message
end

function Strategy.decode_pick(message)
    if type(message) ~= "string" or #message + #"TigerQMST" + 1 > 255 then return nil end
    local night, boss_key, id_text = message:match("^S1|([^|]+)|(.+)|(%d+)$")
    local id = tonumber(id_text)
    if not id or Strategy.encode_pick(night, boss_key, id) ~= message then return nil end
    return {night = night, boss_key = boss_key, id = id}
end

function Strategy.accept_pick(message, sender, ranks)
    if type(sender) ~= "string" or type(ranks) ~= "table" then return nil end
    local name = sender:match("^[^-]+")
    local rank = name and ranks[name:lower()]
    if rank ~= 1 and rank ~= 2 then return nil end
    return Strategy.decode_pick(message)
end

function Strategy.pick_available(pick, local_strategy)
    return type(pick) == "table" and type(local_strategy) == "table"
        and pick.night == local_strategy.night and pick.boss_key == local_strategy.boss_key
        and type(pick.id) == "number" and type(local_strategy.id) == "number"
        and local_strategy.id >= pick.id
end

-- ---------------------------------------------------------------------------------------------
-- Edit in a raid. A raid lead edits a strategy as text. The text has the format of
-- strategyToEditText and parseStrategyEditText in packages/core/src/boss-strategy.ts, and this
-- code keeps the same limits, so the addon refuses what the bot refuses.
-- ---------------------------------------------------------------------------------------------

-- The limits of the bot. Counts are in characters, as JavaScript counts them (UTF-16 units).
Strategy.EDIT_LIMITS = {
    chars = 4000, rendered = 3500, phases = 8, lines = 12, cooldowns = 40, items = 20, resistances = 5,
    summary = 400, phase = 60, line = 200, when = 60, player = 24, ability = 60, note = 120, item = 80, boss = 80,
}
local L = Strategy.EDIT_LIMITS

-- The count of characters in a text, as JavaScript counts them: a 4-byte character counts 2.
local function ulen(value)
    local count = 0
    for i = 1, #value do
        local byte = value:byte(i)
        if byte < 0x80 or byte >= 0xC0 then count = count + (byte >= 0xF0 and 2 or 1) end
    end
    return count
end
Strategy.char_count = ulen

local function valid_utf8(value)
    local i, n = 1, #value
    while i <= n do
        local byte = value:byte(i)
        local len
        if byte < 0x80 then len = 1
        elseif byte >= 0xC2 and byte <= 0xDF then len = 2
        elseif byte >= 0xE0 and byte <= 0xEF then len = 3
        elseif byte >= 0xF0 and byte <= 0xF4 then len = 4
        else return false end
        for j = 1, len - 1 do
            local next_byte = value:byte(i + j)
            if not next_byte or next_byte < 0x80 or next_byte > 0xBF then return false end
        end
        i = i + len
    end
    return true
end

local function has_control(value, allow_breaks)
    for i = 1, #value do
        local byte = value:byte(i)
        -- A tab (9) passes: the bot accepts it in a line.
        if (byte < 32 and byte ~= 9 and not (allow_breaks and (byte == 10 or byte == 13))) or byte == 127 then return true end
    end
    return false
end

-- The same trim as JavaScript: white space and the Unicode spaces at both ends.
local function trim(value)
    local changed = true
    while changed do
        changed = false
        local out = value:gsub("^%s+", ""):gsub("%s+$", "")
        for _, space in ipairs(unicode_spaces) do
            if out:sub(1, #space) == space then out = out:sub(#space + 1) end
            if #out >= #space and out:sub(-#space) == space then out = out:sub(1, #out - #space) end
        end
        if out ~= value then value, changed = out, true end
    end
    return value
end

-- The edit box of the game shows "||" for each "|" sign that a person types. This gives the
-- plain text. A single "|" is a color, picture or link code, and it never passes.
function Strategy.unescape_box(box_text)
    if type(box_text) ~= "string" then return nil, "The text is not valid." end
    if #box_text > L.chars * 4 + 64 then return nil, "The text is too long. The limit is " .. L.chars .. " characters." end
    if not valid_utf8(box_text) then return nil, "Remove unsupported characters from the text." end
    if has_control(box_text, true) then return nil, "Remove control characters from the text." end
    local function link(kind, digits, tail, name)
        if (kind ~= "item" and kind ~= "spell") or not game_id(tonumber(digits))
            or (tail ~= "" and tail:sub(1, 1) ~= ":") then return nil end
        return name .. "\2" .. kind .. ":" .. digits .. "\3"
    end
    local pattern = "|H(%a+):(%d+)([^|\r\n]*)|h%[([^|%[%]\r\n]+)%]|h"
    box_text = box_text:gsub("|c%x%x%x%x%x%x%x%x" .. pattern .. "|r", link)
        :gsub("|cn[^:|\r\n]+:" .. pattern .. "|r", link):gsub(pattern, link)
    box_text = box_text:gsub("[^\r\n]+", function(line)
        if line:match("^%s*CONSUMABLE:") or line:match("^%s*BUFF:") then
            line = line:gsub("\2([%a:0-9]+)\3%s*$", " [%1]")
        end
        return (line:gsub("\2[^\3]+\3", ""))
    end)
    local marked = box_text:gsub("||", "\1")
    if marked:find("|", 1, true) then
        return nil, "The text has a color, picture or link code (a single | sign). Remove it."
    end
    return (marked:gsub("\1", "|"))
end

-- The text for the edit box: each "|" sign is doubled, as the game does.
function Strategy.box_text(plain)
    return (tostring(plain):gsub("|", "||"))
end

local line_break_signs = {"\226\128\168", "\226\128\169"}

-- One text field. The bot trims it, and needs 1 or more characters, one line, and a limit.
local function field(value, max, label, row)
    local out = trim(value)
    local where = "Line " .. row .. ": "
    if out == "" then return nil, where .. label .. " is empty." end
    if has_control(out) or out:find(line_break_signs[1], 1, true) or out:find(line_break_signs[2], 1, true) then
        return nil, where .. label .. " has a control character or a line break."
    end
    local count = ulen(out)
    if count > max then return nil, where .. label .. " has " .. count .. " characters. The limit is " .. max .. "." end
    return out
end

local marker_length = {star = 1, circle = 2, diamond = 2, triangle = 2, moon = 1, square = 2, cross = 1, skull = 2}

-- The raid marker names in a text count as the symbols that the bot shows.
local function with_markers(value)
    return (value:gsub("%{([a-z]+)%}", function(name)
        local len = marker_length[name]
        return len and string.rep("x", len) or nil
    end))
end

local function capitalized(word) return word:sub(1, 1):upper() .. word:sub(2) end

-- The length of the Discord text of a plain strategy, as the bot counts it.
function Strategy.rendered_length(strategy)
    local lines = {"**" .. strategy.boss .. "** \194\183 " .. capitalized(strategy.night)}
    if strategy.summary then lines[#lines + 1] = "*" .. with_markers(strategy.summary) .. "*" end
    for _, phase in ipairs(strategy.phases) do
        lines[#lines + 1] = ""
        lines[#lines + 1] = "**" .. phase.name .. "**"
        for _, line in ipairs(phase.lines) do lines[#lines + 1] = "- " .. with_markers(line) end
    end
    if #strategy.cooldowns > 0 then
        lines[#lines + 1] = ""
        lines[#lines + 1] = "**Cooldowns**"
        for _, cd in ipairs(strategy.cooldowns) do
            lines[#lines + 1] = "- " .. cd.when .. ": " .. cd.player .. ", " .. cd.ability .. (cd.note and (" (" .. with_markers(cd.note) .. ")") or "")
        end
    end
    local check, rows = strategy.pull_check, {}
    if #check.buffs > 0 then rows[#rows + 1] = "Buffs: " .. table.concat(check.buffs, ", ") end
    if #check.consumables > 0 then rows[#rows + 1] = "Consumables: " .. table.concat(check.consumables, ", ") end
    if #check.resistances > 0 then
        local parts = {}
        for _, row in ipairs(check.resistances) do parts[#parts + 1] = capitalized(row.school) .. " " .. row.min end
        rows[#rows + 1] = "Resistances: " .. table.concat(parts, ", ")
    end
    if check.min_durability_pct then rows[#rows + 1] = "Durability: " .. check.min_durability_pct .. "% or better" end
    if #rows > 0 then
        lines[#lines + 1] = ""
        lines[#lines + 1] = "**Pull check**"
        for _, row in ipairs(rows) do lines[#lines + 1] = "- " .. row end
    end
    return ulen(table.concat(lines, "\n"))
end

-- The edit text of a plain strategy (strategyToEditText).
function Strategy.to_edit_text(strategy, plain)
    local out = {}
    if strategy.summary then out[#out + 1] = "SUMMARY: " .. strategy.summary end
    for _, phase in ipairs(strategy.phases) do
        out[#out + 1] = "## " .. phase.name
        for _, line in ipairs(phase.lines) do out[#out + 1] = "- " .. line end
    end
    for _, cd in ipairs(strategy.cooldowns) do
        out[#out + 1] = "CD: " .. cd.when .. " | " .. cd.player .. " | " .. cd.ability .. (cd.note and (" | " .. cd.note) or "")
    end
    local check = strategy.pull_check
    local function check_line(tag, value)
        local id = not plain and check.links and check.links[tag .. value]
        out[#out + 1] = tag .. " " .. value .. (id and " [" .. id .. "]" or "")
    end
    for _, buff in ipairs(check.buffs) do check_line("BUFF:", buff) end
    for _, item in ipairs(check.consumables) do check_line("CONSUMABLE:", item) end
    for _, row in ipairs(check.resistances) do out[#out + 1] = "RESIST: " .. row.school .. " " .. row.min end
    if check.min_durability_pct then out[#out + 1] = "DURABILITY: " .. check.min_durability_pct end
    return table.concat(out, "\n")
end

local function undouble(value) return (value:gsub("||", "|")) end

local function strategy_text(item, convert)
    local phases, cooldowns, check = {}, {}, item.pull_check or {}
    for _, phase in ipairs(item.phases or {}) do
        local lines = {}
        for _, line in ipairs(phase.lines or {}) do lines[#lines + 1] = convert(line) end
        phases[#phases + 1] = {name = convert(phase.name), lines = lines}
    end
    for _, cd in ipairs(item.cooldowns or {}) do
        cooldowns[#cooldowns + 1] = {when = convert(cd.when), player = convert(cd.player), ability = convert(cd.ability),
            note = cd.note and convert(cd.note) or nil}
    end
    local function convert_list(list)
        local out = {}
        for _, value in ipairs(list or {}) do out[#out + 1] = convert(value) end
        return out
    end
    local resistances = {}
    for _, row in ipairs(check.resistances or {}) do resistances[#resistances + 1] = {school = row.school, min = row.min} end
    return {
        summary = item.summary and convert(item.summary) or nil,
        phases = phases, cooldowns = cooldowns,
        pull_check = {buffs = convert_list(check.buffs), consumables = convert_list(check.consumables), resistances = resistances,
            min_durability_pct = check.min_durability_pct},
    }
end

-- The plain strategy of a stored item. The stored text has each "|" sign doubled.
function Strategy.item_plain(item)
    local plain = strategy_text(item, undouble)
    plain.pull_check.links = item.pull_check and item.pull_check.links
    plain.boss, plain.night = undouble(item.boss or ""), item.night
    return plain
end

-- The plain edit text of a stored item.
function Strategy.item_edit_text(item)
    return Strategy.to_edit_text(Strategy.item_plain(item))
end

local function tag_error(row, message) return nil, "Line " .. row .. ": " .. message end

-- Reads plain edit text (parseStrategyEditText). identity is {boss, night}, plain text.
-- Returns the plain strategy, or nil and one short sentence for the person.
function Strategy.parse_edit(text, identity)
    if type(text) ~= "string" or type(identity) ~= "table" or not night_keys[identity.night] then
        return nil, "The text is not valid."
    end
    if not valid_utf8(text) then return nil, "Remove unsupported characters from the text." end
    if has_control(text, true) then return nil, "Remove control characters from the text." end
    if text:find("\r", 1, true) and text:gsub("\r\n", ""):find("\r", 1, true) then
        return nil, "Remove control characters from the text."
    end
    local count = ulen(text)
    if count > L.chars then return nil, "The text has " .. count .. " characters. The limit is " .. L.chars .. ". Shorten it." end

    local strategy = {
        boss = identity.boss, night = identity.night, phases = {}, cooldowns = {},
        pull_check = {buffs = {}, consumables = {}, resistances = {}},
    }
    local function check_field(tag, raw, label, number)
        local name, kind, digits = raw:match("^(.-)%s+%[(%a+):(%d+)%]%s*$")
        if (kind ~= "item" and kind ~= "spell") or not game_id(tonumber(digits)) then
            return field(raw, L.item, label, number)
        end
        local value, err = field(name, L.item, label, number)
        if not value then return nil, err end
        local check = strategy.pull_check
        check.links = check.links or {}
        check.links[tag .. value] = kind .. ":" .. tonumber(digits)
        return value
    end
    local row_of = {}
    local value, err
    local row = 0
    for raw in (text:gsub("\r\n", "\n") .. "\n"):gmatch("([^\n]*)\n") do
        row = row + 1
        local line = trim(raw)
        if line ~= "" then
            local phase = strategy.phases[#strategy.phases]
            if line:sub(1, 3) == "## " then
                value, err = field(line:sub(4), L.phase, "The phase name", row)
                if not value then return nil, err end
                strategy.phases[#strategy.phases + 1] = {name = value, lines = {}}
                row_of[#strategy.phases] = row
            elseif line:sub(1, 2) == "- " then
                if not phase then return tag_error(row, "put a ## phase name above the first - line.") end
                value, err = field(line:sub(3), L.line, "The line", row)
                if not value then return nil, err end
                if #phase.lines >= L.lines then
                    return tag_error(row, "a phase can have " .. L.lines .. " lines at most. Move this line to a new ## phase.")
                end
                phase.lines[#phase.lines + 1] = value
            elseif line:sub(1, 8) == "SUMMARY:" then
                if strategy.summary ~= nil then return tag_error(row, "use SUMMARY: only once.") end
                value, err = field(line:sub(9), L.summary, "The summary", row)
                if not value then return nil, err end
                strategy.summary = value
            elseif line:sub(1, 3) == "CD:" then
                local parts, start = {}, 1
                local body = line:sub(4)
                while true do
                    local at = body:find("|", start, true)
                    if not at then parts[#parts + 1] = trim(body:sub(start)); break end
                    parts[#parts + 1] = trim(body:sub(start, at - 1))
                    start = at + 1
                end
                if #parts < 3 or #parts > 4 then
                    return tag_error(row, "write CD: when | player | ability | note (the note is optional).")
                end
                local when, player, ability, note
                when, err = field(parts[1], L.when, "The cooldown time", row)
                if not when then return nil, err end
                player, err = field(parts[2], L.player, "The player", row)
                if not player then return nil, err end
                if #player > MAX.player then return tag_error(row, "The name is more than " .. MAX.player .. " bytes. Use a shorter name.") end
                ability, err = field(parts[3], L.ability, "The ability", row)
                if not ability then return nil, err end
                if parts[4] and parts[4] ~= "" then
                    note, err = field(parts[4], L.note, "The note", row)
                    if not note then return nil, err end
                end
                if #strategy.cooldowns >= L.cooldowns then
                    return tag_error(row, "a strategy can have " .. L.cooldowns .. " cooldowns at most.")
                end
                strategy.cooldowns[#strategy.cooldowns + 1] = {when = when, player = player, ability = ability, note = note}
            elseif line:sub(1, 5) == "BUFF:" then
                value, err = check_field("BUFF:", line:sub(6), "The buff", row)
                if not value then return nil, err end
                if #strategy.pull_check.buffs >= L.items then return tag_error(row, "the pull check can have " .. L.items .. " buffs at most.") end
                table.insert(strategy.pull_check.buffs, value)
            elseif line:sub(1, 11) == "CONSUMABLE:" then
                value, err = check_field("CONSUMABLE:", line:sub(12), "The consumable", row)
                if not value then return nil, err end
                if #strategy.pull_check.consumables >= L.items then return tag_error(row, "the pull check can have " .. L.items .. " consumables at most.") end
                table.insert(strategy.pull_check.consumables, value)
            elseif line:sub(1, 7) == "RESIST:" then
                local school, number = line:sub(8):match("^%s*([a-z]+)%s+(%d%d?%d?)%s*$")
                if not school then return tag_error(row, "write RESIST: fire 120.") end
                if not schools[school] then return tag_error(row, "the school must be fire, frost, nature, shadow or arcane.") end
                local min = tonumber(number)
                if min < 1 or min > 500 then return tag_error(row, "the resistance must be from 1 to 500.") end
                if #strategy.pull_check.resistances >= L.resistances then return tag_error(row, "the pull check can have " .. L.resistances .. " resistances at most.") end
                table.insert(strategy.pull_check.resistances, {school = school, min = min})
            elseif line:sub(1, 11) == "DURABILITY:" then
                local number = line:sub(12):match("^%s*(%d%d?%d?)%s*$")
                if not number then return tag_error(row, "write DURABILITY: 80.") end
                local min = tonumber(number)
                if min < 1 or min > 100 then return tag_error(row, "the durability must be from 1 to 100.") end
                strategy.pull_check.min_durability_pct = min
            else
                return tag_error(row, "start a line with ##, -, SUMMARY:, CD:, BUFF:, CONSUMABLE:, RESIST: or DURABILITY:.")
            end
        end
    end

    if #strategy.phases == 0 then return nil, "Add at least one phase. Start it with ## and a name." end
    if #strategy.phases > L.phases then
        return nil, "Line " .. row_of[L.phases + 1] .. ": a strategy can have " .. L.phases .. " phases at most."
    end
    for index, phase in ipairs(strategy.phases) do
        if #phase.lines == 0 then
            return nil, "Line " .. row_of[index] .. ": the phase \"" .. phase.name .. "\" has no lines. Add a - line under it."
        end
    end
    local rendered = Strategy.rendered_length(strategy)
    if rendered > L.rendered then
        return nil, "The text is " .. rendered .. " characters in Discord. The limit is " .. L.rendered .. ". Shorten it."
    end
    local edit = ulen(Strategy.to_edit_text(strategy))
    if edit > L.chars then
        return nil, "The edit text is " .. edit .. " characters. The limit is " .. L.chars .. ". Shorten it."
    end
    return strategy
end

-- Reads the text of the edit box (see unescape_box), then parse_edit.
function Strategy.parse_box(box_text, identity)
    local plain, err = Strategy.unescape_box(box_text)
    if not plain then return nil, err end
    return Strategy.parse_edit(plain, identity)
end

local function double(value) return (value:gsub("|", "||")) end

-- The IDs of the base item for the names that the edit still has. An edit never writes IDs, so a renamed consumable
-- has none, and an old ID never passes to a new name.
local function kept_ids(base, names)
    local out, wanted = {}, {}
    for _, name in ipairs(names) do wanted[name] = true end
    for _, row in ipairs(base and base.pull_check and base.pull_check.consumable_ids or {}) do
        if wanted[row.name] then out[#out + 1] = {name = row.name, item_id = row.item_id, aura_spell_id = row.aura_spell_id} end
    end
    return out
end

-- The stored form of a plain strategy: each "|" sign doubled, as the downloaded data has it.
-- base is the confirmed item that the edit starts from (or nil).
function Strategy.make_edit_item(strategy, base, night, boss_key, base_id, editor)
    local item = strategy_text(strategy, double)
    item.id, item.night, item.boss_key = base_id, night, boss_key
    item.boss = base and base.boss or double(strategy.boss)
    local check = item.pull_check
    check.links = strategy.pull_check.links
    check.consumable_ids = kept_ids(base, check.consumables)
    -- A reader that gets only E1 keeps the confirmed IDs for these names.
    if check.links then check.plain_consumable_ids = kept_ids(base, check.consumables) end
    for _, name in ipairs(check.consumables) do
        local link = check.links and check.links["CONSUMABLE:" .. undouble(name)]
        if link then
            local id = tonumber(link:match(":(%d+)$"))
            local row
            for _, entry in ipairs(check.consumable_ids) do if entry.name == name then row = entry end end
            if not row then
                row = {name = name}
                check.consumable_ids[#check.consumable_ids + 1] = row
            end
            if link:match("^spell:") then row.aura_spell_id = id
            elseif row.item_id ~= id then row.item_id, row.aura_spell_id = id, nil end
        end
    end
    item.confirmed_at = base and base.confirmed_at or ""
    item.edited, item.edited_by = true, editor
    return item
end

-- Put an edit on top of the confirmed strategy. item.id is the ID of the strategy that it starts from.
function Strategy.set_edit(item)
    if type(item) ~= "table" or not night_keys[item.night] or type(item.boss_key) ~= "string" or not integer(item.id, 1, 2147483647) then
        return false
    end
    edits[slot_of(item.night, item.boss_key)] = item
    merged = nil
    return true
end

-- Makes the item of a kept edit again after a reload. source is {night, boss_key, base_id, text, editor}.
-- Returns nil when the source is not valid, or when a newer confirmed strategy makes it old.
function Strategy.rebuild_edit(source)
    if type(source) ~= "table" or not night_keys[source.night] or not Strategy.edit_key_ok(source.boss_key)
        or not integer(source.base_id, 1, 2147483647) or type(source.text) ~= "string" or type(source.editor) ~= "string" then
        return nil
    end
    local confirmed = Strategy.find_confirmed(source.night, source.boss_key)
    if confirmed and confirmed.id > source.base_id then return nil end
    local boss = confirmed and Strategy.item_plain(confirmed).boss or source.boss_key
    local strategy = Strategy.parse_edit(source.text, {boss = boss, night = source.night})
    if not strategy then return nil end
    return Strategy.make_edit_item(strategy, Strategy.confirmed_base(source.night, source.boss_key, source.base_id),
        source.night, source.boss_key, source.base_id, source.editor)
end

function Strategy.clear_edits()
    edits = {}
    merged = nil
end

-- A boss key that the live edit can carry: no "|" sign (it is doubled in stored text), no control character.
function Strategy.edit_key_ok(boss_key)
    return type(boss_key) == "string" and boss_key ~= "" and #boss_key <= L.boss and not boss_key:find("[|%c]") and true or false
end

-- The wire message of an edit (prefix TigerQMT, body E1). Each part fits 255 bytes with the prefix.
--   E1|<edit id>|<night>|<base id>|<part>/<parts>|<boss key>|<text part>
-- The text part has "%", "|", CR and LF written as %25, %7C, %0D and %0A.
Strategy.EDIT_MAX_PARTS = 64
Strategy.EDIT_IDLE_SECONDS = 30
Strategy.EDIT_TOTAL_SECONDS = 150
-- E1 parts use the Raid Tools prefix TigerQMT (8 bytes).
local WIRE_ROOM = 255 - #"TigerQMT" - 1

local function wire_escape(value)
    return (value:gsub("[%%|\r\n]", function(c) return string.format("%%%02X", c:byte()) end))
end

local function wire_valid(chunk)
    if chunk == "" or chunk:find("|", 1, true) or has_control(chunk) then return false end
    local rest = chunk:gsub("%%%x%x", "")
    return not rest:find("%", 1, true) and not chunk:find("%%%l") and not chunk:find("%%%x%l")
end

local function wire_unescape(chunk)
    return (chunk:gsub("%%(%x%x)", function(hex) return string.char(tonumber(hex, 16)) end))
end

local function link_header(edit_id, night, base_id, boss_key)
    return "I1|" .. edit_id .. "|" .. night .. "|" .. base_id .. "|" .. boss_key .. "|"
end

-- Older clients read only E1. Send the optional IDs first so E1 never waits for them.
local function encode_links(bodies, header, check)
    if not check or not check.links then return end
    local body = header
    local function append(list, tag, names)
        for index, name in ipairs(names) do
            local link = check.links[tag .. name]
            if link then
                local entry = list .. index .. ":" .. link
                if #body + 1 + #entry > WIRE_ROOM then
                    bodies[#bodies + 1] = body
                    body = header
                end
                body = body .. (body == header and "" or ",") .. entry
            end
        end
    end
    append("B", "BUFF:", check.buffs)
    append("C", "CONSUMABLE:", check.consumables)
    if body ~= header then bodies[#bodies + 1] = body end
end

-- Returns the list of bodies, or nil and a reason.
function Strategy.encode_edit(night, boss_key, base_id, edit_id, text, check)
    if not night_keys[night] or not Strategy.edit_key_ok(boss_key) or not integer(base_id, 1, 2147483647)
        or not integer(edit_id, 1, 999999999) or type(text) ~= "string" or text == "" then return nil, "invalid" end
    local escaped = wire_escape(text)
    local header = function(index, total)
        return "E1|" .. edit_id .. "|" .. night .. "|" .. base_id .. "|" .. index .. "/" .. total .. "|" .. boss_key .. "|"
    end
    local room = WIRE_ROOM - #header(Strategy.EDIT_MAX_PARTS, Strategy.EDIT_MAX_PARTS)
    if room < 40 then return nil, "invalid" end
    local chunks, pos = {}, 1
    while pos <= #escaped do
        local take = escaped:sub(pos, pos + room - 1)
        if #take == room then
            -- Never cut inside a %XX code.
            if take:sub(-1) == "%" then take = take:sub(1, -2)
            elseif take:sub(-2, -2) == "%" then take = take:sub(1, -3) end
        end
        chunks[#chunks + 1] = take
        pos = pos + #take
    end
    if #chunks > Strategy.EDIT_MAX_PARTS then return nil, "too_long" end
    local bodies = {}
    encode_links(bodies, link_header(edit_id, night, base_id, boss_key), check)
    for index, chunk in ipairs(chunks) do bodies[#bodies + 1] = header(index, #chunks) .. chunk end
    return bodies
end

local function canonical_number(text, min, max)
    local value = tonumber(text)
    if not value or tostring(value) ~= text or value ~= math.floor(value) or value < min or value > max then return nil end
    return value
end

-- One part of the wire message, or nil.
function Strategy.decode_edit_part(body)
    if type(body) ~= "string" or #body + #"TigerQMT" + 1 > 255 then return nil end
    local edit, night, base, index, total, boss_key, chunk = body:match("^E1|(%d+)|(%a+)|(%d+)|(%d+)/(%d+)|([^|]+)|([^|]+)$")
    if not edit then return nil end
    local edit_id = canonical_number(edit, 1, 999999999)
    local base_id = canonical_number(base, 1, 2147483647)
    local part, parts = canonical_number(index, 1, Strategy.EDIT_MAX_PARTS), canonical_number(total, 1, Strategy.EDIT_MAX_PARTS)
    if not edit_id or not base_id or not part or not parts or part > parts or not night_keys[night]
        or not Strategy.edit_key_ok(boss_key) or not wire_valid(chunk) then return nil end
    return {edit_id = edit_id, night = night, base_id = base_id, index = part, total = parts, boss_key = boss_key, chunk = chunk}
end

-- Collects the parts of the edits. Each sender has one open edit; a newer one replaces it.
function Strategy.new_assembler() return {open = {}, done = {}, links = {}} end -- done: sender -> set of applied edit ids

function Strategy.prune_assembler(assembler, now)
    for key, pending in pairs(assembler.links) do
        if now - pending.first > Strategy.EDIT_IDLE_SECONDS then assembler.links[key] = nil end
    end
    for key, session in pairs(assembler.open) do
        if now - session.last > Strategy.EDIT_IDLE_SECONDS or now - session.first > Strategy.EDIT_TOTAL_SECONDS then
            assembler.open[key] = nil
        end
    end
end

local function collect_links(assembler, key, body, now)
    if #body > WIRE_ROOM then return "ignore" end
    local header, entries = body:match("^(I1|%d+|%a+|%d+|[^|]+|)([^|]+)$")
    if not header then return "ignore" end
    local pending = assembler.links[key]
    if not pending or pending.header ~= header then pending = {header = header, first = now, ids = {}} end
    local ids = {}
    for entry in (entries .. ","):gmatch("([^,]*),") do
        local list, index, kind, digits = entry:match("^([BC])(%d+):(%a+):(%d+)$")
        if not list or not canonical_number(index, 1, L.items) or (kind ~= "item" and kind ~= "spell")
            or not canonical_number(digits, 1, 2147483647) then return "ignore" end
        ids[list .. index] = kind .. ":" .. digits
    end
    for slot, link in pairs(ids) do pending.ids[slot] = link end
    assembler.links[key] = pending
    return "partial"
end

function Strategy.apply_check_links(strategy, ids)
    local check, links = strategy.pull_check, {}
    for slot, link in pairs(ids) do
        local buff = slot:sub(1, 1) == "B"
        local name = (buff and check.buffs or check.consumables)[tonumber(slot:sub(2))]
        if name then links[(buff and "BUFF:" or "CONSUMABLE:") .. name] = link end
    end
    check.links = links
    local text = Strategy.to_edit_text(strategy)
    if ulen(text) <= L.chars then return text end
    check.links = nil
end

-- Takes one part. Returns "ignore", "partial", "drop" or "done". "done" gives the whole edit:
-- {edit_id, night, boss_key, base_id, text}. The text is not parsed here.
function Strategy.add_edit_part(assembler, sender, body, now)
    local key = tostring(sender):lower()
    Strategy.prune_assembler(assembler, now)
    if type(body) == "string" and body:sub(1, 3) == "I1|" then return collect_links(assembler, key, body, now) end
    local part = Strategy.decode_edit_part(body)
    if not part then return "ignore" end
    if assembler.done[key] and assembler.done[key][part.edit_id] then return "ignore" end
    local session = assembler.open[key]
    if session and session.edit_id ~= part.edit_id then session = nil end
    if not session then
        session = {edit_id = part.edit_id, night = part.night, boss_key = part.boss_key, base_id = part.base_id,
            total = part.total, first = now, last = now, parts = {}, count = 0}
        assembler.open[key] = session
    end
    if session.night ~= part.night or session.boss_key ~= part.boss_key or session.base_id ~= part.base_id or session.total ~= part.total then
        assembler.open[key] = nil
        return "drop"
    end
    local known = session.parts[part.index]
    if known then
        if known ~= part.chunk then assembler.open[key] = nil; return "drop" end
        return "ignore"
    end
    session.parts[part.index] = part.chunk
    session.count = session.count + 1
    session.last = now
    if session.count < session.total then return "partial" end
    assembler.open[key] = nil
    assembler.done[key] = assembler.done[key] or {}
    assembler.done[key][session.edit_id] = true
    local pieces = {}
    for index = 1, session.total do pieces[index] = session.parts[index] end
    local pending = assembler.links[key]
    local header = link_header(session.edit_id, session.night, session.base_id, session.boss_key)
    local ids
    if pending and pending.header == header then
        ids, assembler.links[key] = pending.ids, nil
    end
    return "done", {edit_id = session.edit_id, night = session.night, boss_key = session.boss_key, base_id = session.base_id,
        text = wire_unescape(table.concat(pieces)), ids = ids}
end

-- Editor help: what to suggest while a lead types. This is pure text work, with no game API.
-- The marker names, in the order that the list shows them.
Strategy.MARKER_ORDER = {"skull", "cross", "square", "moon", "triangle", "diamond", "circle", "star"}
Strategy.SUGGEST_MAX = 8

-- The line types after a "/" at the start of a line. insert is only the start of the line, so there is
-- no text to delete by hand. fields (optional) is the order of the parts, shown as a hint.
Strategy.LINE_TYPES = {
    {key = "phase", label = "Phase", insert = "## ", fields = "phase name"},
    {key = "line", label = "Line", insert = "- "},
    {key = "summary", label = "Summary", insert = "SUMMARY: "},
    {key = "cd", label = "Cooldown", insert = "CD: ", fields = "when | player | ability | note (the note is optional)"},
    {key = "buff", label = "Buff", insert = "BUFF: "},
    {key = "consumable", label = "Consumable", insert = "CONSUMABLE: "},
    {key = "resist", label = "Resistance", insert = "RESIST: ", fields = "school and number, for example fire 120"},
    {key = "durability", label = "Durability", insert = "DURABILITY: ", fields = "a percent, for example 80"},
}

-- Player names that the strategy text already has: the player column of each CD line.
local function names_in_text(text)
    local names = {}
    for raw in (tostring(text or ""):gsub("||", "|") .. "\n"):gmatch("([^\n]*)\n") do
        local who = raw:match("^%s*CD:[^|]*|%s*([^|]-)%s*|")
        if who and who ~= "" then names[#names + 1] = who end
    end
    return names
end

-- text_before_cursor is the text of the box up to the cursor. roster_names is a list of
-- names. all_text is the whole text of the box (optional). Returns nil when nothing applies.
-- Else returns {kind, prefix_start, prefix, items}. prefix_start is the byte position of the
-- "{", "@" or "/" sign. Each item has label and insert. A marker item also has marker (1-8).
function Strategy.suggest(text_before_cursor, roster_names, all_text)
    local before = type(text_before_cursor) == "string" and text_before_cursor or ""
    local max = Strategy.SUGGEST_MAX
    local brace = before:match("{([%a]*)$")
    if brace then
        local items, want = {}, brace:lower()
        for _, name in ipairs(Strategy.MARKER_ORDER) do
            if name:sub(1, #want) == want then
                items[#items + 1] = {label = name, insert = "{" .. name .. "}", marker = markers[name]}
            end
        end
        return {kind = "marker", prefix_start = #before - #brace, prefix = brace, items = items}
    end
    local at = before:match("@([^%s@{}|]*)$")
    if at then
        local start = #before - #at
        local prior = before:sub(start - 1, start - 1)
        if prior == "" or not prior:match("[%w]") then
            local seen, pool = {}, {}
            for _, list in ipairs({roster_names or {}, names_in_text(all_text or before)}) do
                for _, name in ipairs(list) do
                    if type(name) == "string" and name ~= "" and not name:find("|", 1, true) and not seen[name:lower()] then
                        seen[name:lower()] = true
                        pool[#pool + 1] = name
                    end
                end
            end
            table.sort(pool, function(a, b) return a:lower() < b:lower() end)
            local items, want = {}, at:lower()
            for _, name in ipairs(pool) do
                if name:sub(1, #want):lower() == want then
                    items[#items + 1] = {label = name, insert = name}
                    if #items >= max then break end
                end
            end
            return {kind = "player", prefix_start = start, prefix = at, items = items}
        end
    end
    local line = before:match("([^\n]*)$")
    local slash = line:match("^/([%a]*)$")
    if slash then
        local items, want = {}, slash:lower()
        for _, kind in ipairs(Strategy.LINE_TYPES) do
            if kind.key:sub(1, #want) == want then
                items[#items + 1] = {label = kind.label, insert = kind.insert, fields = kind.fields, hint = kind.fields or kind.insert}
            end
        end
        return {kind = "line", prefix_start = #before - #line + 1, prefix = slash, items = items}
    end
    return nil
end

-- The cursor of an edit box counts characters. This gives the byte length of the first n of them.
function Strategy.char_bytes(text, n)
    local pos, count = 1, 0
    while count < n and pos <= #text do
        local byte = text:byte(pos)
        pos = pos + (byte >= 240 and 4 or byte >= 224 and 3 or byte >= 192 and 2 or 1)
        count = count + 1
    end
    return math.min(pos - 1, #text)
end

-- Counts the characters in the first `bytes` bytes of the text.
function Strategy.byte_chars(text, bytes)
    local count = 0
    for i = 1, math.min(bytes, #text) do
        local byte = text:byte(i)
        if byte < 128 or byte >= 192 then count = count + 1 end
    end
    return count
end

-- The new text and the new cursor (in characters) after a suggestion is accepted. The
-- suggestion replaces the text from prefix_start to the cursor. insert is plain; each "|" is doubled.
function Strategy.apply_suggestion(text, cursor_chars, suggestion, item)
    local cut = Strategy.char_bytes(text, cursor_chars)
    local insert = Strategy.box_text(item.insert)
    local head = text:sub(1, suggestion.prefix_start - 1) .. insert
    return head .. text:sub(cut + 1), Strategy.byte_chars(head, #head)
end

-- Which lines a role reads. The words are matched at word limits, in any case. A line also counts
-- when it names a player of that role. roles is {[lower name] = "tank" | "healer" | "dps"}.
Strategy.ROLE_WORDS = {
    tank = {"tank", "tanks", "taunt", "taunts", "mt", "ot"},
    healer = {"healer", "healers", "heal", "heals", "healing", "dispel", "dispels", "decurse", "cleanse"},
}

local function has_word(lower, word)
    local from = 1
    while true do
        local first, last = sfind(lower, word, from, true)
        if not first then return false end
        if not WORD_BYTE[sbyte(lower, first - 1)] and not WORD_BYTE[sbyte(lower, last + 1)] then return true end
        from = first + 1
    end
end

local function names_role(lower, role, roles)
    if not roles then return false end
    for name, value in pairs(roles) do
        if value == role and type(name) == "string" and name ~= "" and has_word(lower, slower(name)) then return true end
    end
    return false
end

function Strategy.line_for_role(text, role, roles)
    if type(text) ~= "string" then return false end
    local lower = slower(text)
    local words = Strategy.ROLE_WORDS[role]
    if words then
        for i = 1, #words do
            if has_word(lower, words[i]) then return true end
        end
    end
    return names_role(lower, role, roles)
end

-- A cooldown row (when, player, ability, note). ability_roles is {[lower ability name] = role}.
function Strategy.cooldown_for_role(cd, role, roles, ability_roles)
    if type(cd) ~= "table" then return false end
    if type(cd.player) == "string" and (roles or {})[cd.player:lower()] == role then return true end
    return type(cd.ability) == "string" and (ability_roles or {})[cd.ability:lower()] == role
end

-- The editor tool bar works on the text of the edit box, so each "|" sign is already doubled.
local function box_lines(text)
    local out = {}
    for line in ((text or "") .. "\n"):gmatch("([^\n]*)\n") do out[#out + 1] = line end
    return out
end

local function chars_of(value) return Strategy.byte_chars(value, #value) end

local function line_at(text, cursor_chars)
    local before = text:sub(1, Strategy.char_bytes(text, cursor_chars))
    local index = 1
    for _ in before:gmatch("\n") do index = index + 1 end
    return index, chars_of(before:match("([^\n]*)$"))
end

local function cursor_of(lines, index, col)
    local at = col
    for i = 1, index - 1 do at = at + chars_of(lines[i]) + 1 end
    return at
end

-- The text that a toolbar button adds. A phase gets the next number.
function Strategy.insert_text(text, key)
    for _, kind in ipairs(Strategy.LINE_TYPES) do
        if kind.key == key then
            if key == "phase" then
                local count = 0
                for _, line in ipairs(box_lines(text)) do if line:sub(1, 3) == "## " then count = count + 1 end end
                return "## Phase " .. (count + 1) .. ": ", kind
            end
            return kind.insert, kind
        end
    end
end

-- A new line below the cursor line. The cursor goes to the end of the new line.
function Strategy.insert_line(text, cursor_chars, key)
    text = type(text) == "string" and text or ""
    local insert, kind = Strategy.insert_text(text, key)
    if not insert then return text, cursor_chars end
    local lines = box_lines(text)
    local index = line_at(text, cursor_chars)
    local new = Strategy.box_text(insert)
    if text == "" then return new, chars_of(new), kind end
    table.insert(lines, index + 1, new)
    return table.concat(lines, "\n"), cursor_of(lines, index + 1, chars_of(new)), kind
end

function Strategy.move_line(text, cursor_chars, delta)
    text = type(text) == "string" and text or ""
    local lines = box_lines(text)
    local index, col = line_at(text, cursor_chars)
    local target = index + delta
    if target < 1 or target > #lines then return text, cursor_chars end
    lines[index], lines[target] = lines[target], lines[index]
    return table.concat(lines, "\n"), cursor_of(lines, target, math.min(col, chars_of(lines[target])))
end

function Strategy.delete_line(text, cursor_chars)
    text = type(text) == "string" and text or ""
    local lines = box_lines(text)
    local index = line_at(text, cursor_chars)
    if #lines <= 1 then return "", 0 end
    table.remove(lines, index)
    if index > #lines then return table.concat(lines, "\n"), cursor_of(lines, #lines, chars_of(lines[#lines])) end
    return table.concat(lines, "\n"), cursor_of(lines, index, 0)
end

if type(ns) == "table" then ns.Strategy = Strategy end
return Strategy
