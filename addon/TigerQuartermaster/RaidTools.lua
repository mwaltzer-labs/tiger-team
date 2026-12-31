-- Raid Tools: raid timers (pull, break, custom, fight) and the Lead bar.
-- The protocol and the timer state are plain functions, so tests can run them without a
-- game client. Every game call goes through ClientAdapter.
local _, ns = ...
local Client = (type(ns) == "table" and ns.ClientAdapter)
    or assert(dofile("addon/TigerQuartermaster/ClientAdapter.lua"))
local Strategy = (type(ns) == "table" and ns.Strategy)
    or assert(dofile("addon/TigerQuartermaster/Strategy.lua"))

local Totems = (type(ns) == "table" and ns.Totems)
    or assert(dofile("addon/TigerQuartermaster/Totems.lua"))

local Rule = (type(ns) == "table" and ns.Rule) or assert(dofile("addon/TigerQuartermaster/Rule.lua"))
local ui = (type(ns) == "table" and ns.UI) or assert(dofile("addon/TigerQuartermaster/UI.lua"))
local C, CODE = ui.kit.C, ui.kit.codes
local EMPTY_LIST = {}
local RTC = {}
RTC.roster_status_keys = {"fix", "none", "look", "ready"}
RTC.cmp_group_number = function(a, b) return a.number < b.number end
local RaidTools = {}

RaidTools.PREFIX = "TigerQMT"
RaidTools.MAX_CUSTOM = 3
RaidTools.PULL_LENGTHS = {5, 10, 15, 20}
RaidTools.SEND_GAP = 1
-- Kill order first: skull, cross, square, moon, triangle, diamond, circle, star.
RaidTools.MARKERS = {
    {index = 8, name = "Skull"}, {index = 7, name = "Cross"}, {index = 6, name = "Square"}, {index = 5, name = "Moon"},
    {index = 4, name = "Triangle"}, {index = 3, name = "Diamond"}, {index = 2, name = "Circle"}, {index = 1, name = "Star"},
}

local SEP = "   "

-- Sets a widget value only when it differs from the last one that was set. The last value lives in obj[key].
local function put(obj, key, value, widget, method)
    if obj[key] == value then return end
    obj[key] = value
    Client.method(widget, method, value)
end
local LIMITS = {pull = {3, 30}, ["break"] = {60, 1800}, timer = {5, 1800}}

-- A timer name is one short line of plain words. No "|", so it never starts an escape code.
function RaidTools.clean_name(value)
    if type(value) ~= "string" then return nil end
    local name = value:gsub("^%s+", ""):gsub("%s+$", ""):gsub("%s+", " ")
    if name == "" or #name > 24 or not name:match("^[%w][%w %-'%.!%?:]*$") then return nil end
    return name
end

-- "90", "90s", "1:30", "5m" and "2m30s" are seconds.
function RaidTools.parse_time(value)
    if type(value) ~= "string" then return nil end
    local text = value:lower()
    local m, s = text:match("^(%d+):(%d%d)$")
    if m then return tonumber(m) * 60 + tonumber(s) end
    local mm, ss = text:match("^(%d+)m(%d+)s?$")
    if mm then return tonumber(mm) * 60 + tonumber(ss) end
    local only_m = text:match("^(%d+)m$")
    if only_m then return tonumber(only_m) * 60 end
    local only_s = text:match("^(%d+)s?$")
    if only_s then return tonumber(only_s) end
    return nil
end

local function in_limit(kind, secs)
    local limit = LIMITS[kind]
    return limit and type(secs) == "number" and secs == math.floor(secs) and secs >= limit[1] and secs <= limit[2]
end

-- Messages: T1|pull|10, T1|pullx, T1|break|300, T1|breakx, T1|timer|90|Buff up, T1|timerx|Buff up.
function RaidTools.encode(kind, secs, name)
    local body
    if kind == "pull" or kind == "break" then
        if not in_limit(kind, secs) then return nil end
        body = "T1|" .. kind .. "|" .. secs
    elseif kind == "pullx" or kind == "breakx" then
        body = "T1|" .. kind
    elseif kind == "timer" then
        local clean = RaidTools.clean_name(name)
        if not clean or not in_limit("timer", secs) then return nil end
        body = "T1|timer|" .. secs .. "|" .. clean
    elseif kind == "timerx" then
        local clean = RaidTools.clean_name(name)
        if not clean then return nil end
        body = "T1|timerx|" .. clean
    end
    if body and #body + #RaidTools.PREFIX + 1 <= 255 then return body end
    return nil
end

function RaidTools.decode(message)
    if type(message) ~= "string" or #message > 120 then return nil end
    local kind, rest = message:match("^T1|(%a+)(.*)$")
    if not kind then return nil end
    local out
    if (kind == "pull" or kind == "break") and rest:match("^|%d+$") then
        out = {kind = kind, secs = tonumber(rest:sub(2))}
    elseif (kind == "pullx" or kind == "breakx") and rest == "" then
        out = {kind = kind}
    elseif kind == "timer" then
        local secs, name = rest:match("^|(%d+)|(.+)$")
        if secs then out = {kind = kind, secs = tonumber(secs), name = name} end
    elseif kind == "timerx" then
        local name = rest:match("^|(.+)$")
        if name then out = {kind = kind, name = name} end
    end
    -- Only the exact form passes: the message must encode back to itself.
    if out and RaidTools.encode(out.kind, out.secs, out.name) == message then return out end
    return nil
end

-- Only the raid leader (rank 2) or an assistant (rank 1) may start a raid timer.
-- member_realms and self_realm are optional. With them, a player from another realm with the
-- same name as a lead does not pass.
function RaidTools.sender_is_lead(sender, member_ranks, member_realms, self_realm)
    if type(sender) ~= "string" or type(member_ranks) ~= "table" then return false end
    -- The roster keys are lower case, with no realm.
    local short = (sender:match("^([^%-]+)") or sender):lower():gsub("^%s+", ""):gsub("%s+$", "")
    local realm = sender:match("%-([^%s%-]+)%s*$")
    if realm and type(member_realms) == "table" then
        local want = member_realms[short] or self_realm
        local norm = function(v) return (tostring(v):gsub("[%s%-']", ""):lower()) end
        if want and norm(want) ~= norm(realm) then return false end
    end
    local rank = member_ranks[short] or member_ranks[sender]
    return rank == 1 or rank == 2
end

function RaidTools.new_state()
    return {pull = nil, ["break"] = nil, custom = {}, fight = nil, flash = nil}
end

-- Applies a start or a stop. Gives an event for the caller to show, or nil.
function RaidTools.apply(st, msg, now)
    if msg.kind == "pull" then
        st.pull = {ends = now + msg.secs, len = msg.secs}
        st.flash = nil
        return {kind = "pull_start", secs = msg.secs}
    elseif msg.kind == "pullx" then
        if not st.pull then return nil end
        st.pull = nil
        st.flash = {text = "Pull cancelled.", fail = true, ends = now + 2}
        return {kind = "pull_cancel"}
    elseif msg.kind == "break" then
        st["break"] = {ends = now + msg.secs, len = msg.secs}
        return {kind = "break_start", secs = msg.secs}
    elseif msg.kind == "breakx" then
        st["break"] = nil
        return {kind = "break_cancel"}
    elseif msg.kind == "timer" then
        for i, row in ipairs(st.custom) do
            if row.name:lower() == msg.name:lower() then table.remove(st.custom, i); break end
        end
        if #st.custom >= RaidTools.MAX_CUSTOM then return {kind = "timer_full"} end
        st.custom[#st.custom + 1] = {name = msg.name, ends = now + msg.secs, len = msg.secs, own = msg.own}
        return {kind = "timer_start", name = msg.name}
    elseif msg.kind == "timerx" then
        for i, row in ipairs(st.custom) do
            if row.name:lower() == msg.name:lower() then table.remove(st.custom, i); return {kind = "timer_cancel"} end
        end
    end
    return nil
end

-- Moves the clock. Gives the timers that ended, so the caller can play a sound.
function RaidTools.tick(st, now)
    local ended = {}
    if st.pull and now >= st.pull.ends then
        st.pull = nil
        st.flash = {text = "Pull!", ends = now + 1.5}
        ended[#ended + 1] = {kind = "pull"}
    end
    if st["break"] and now >= st["break"].ends then
        st["break"] = nil
        st.flash = {text = "Break is over.", ends = now + 5}
        ended[#ended + 1] = {kind = "break"}
    end
    for i = #st.custom, 1, -1 do
        local row = st.custom[i]
        if now >= row.ends then
            table.remove(st.custom, i)
            st.flash = {text = row.name .. ": time is up.", ends = now + 3}
            ended[#ended + 1] = {kind = "timer", name = row.name}
        end
    end
    if st.flash and now >= st.flash.ends then st.flash = nil end
    if st.fight and st.fight.stopped and now >= st.fight.stopped + 5 then st.fight = nil end
    return ended
end

function RaidTools.active(st)
    return st.pull ~= nil or st.flash ~= nil or st["break"] ~= nil or #st.custom > 0 or st.fight ~= nil
end

RTC.clock_cache = {}
do
    local cc = RTC.clock_cache
    for s = 0, 600 do cc[s] = string.format("%d:%02d", math.floor(s / 60), s % 60) end
end

function RaidTools.clock(secs)
    secs = math.max(0, math.floor(secs + 0.5))
    return RTC.clock_cache[secs] or string.format("%d:%02d", math.floor(secs / 60), secs % 60)
end

local function cmp_custom_ends(a, b) return a.ends < b.ends end
local TIMER_CUSTOM_BUF = {}

-- Rows of the Timers frame, in the order: break, custom timers by time left, fight.
local function fill_timer_rows(rows, st, now)
    local n = 0
    if st["break"] then
        n = n + 1
        local r = rows[n]; if not r then r = {}; rows[n] = r end
        r.name, r.left, r.len, r.up = "Break", st["break"].ends - now, st["break"].len, nil
    end
    local cn = #st.custom
    if cn > 0 then
        for i = 1, cn do TIMER_CUSTOM_BUF[i] = st.custom[i] end
        for i = cn + 1, #TIMER_CUSTOM_BUF do TIMER_CUSTOM_BUF[i] = nil end
        table.sort(TIMER_CUSTOM_BUF, cmp_custom_ends)
        for i = 1, cn do
            local row = TIMER_CUSTOM_BUF[i]
            n = n + 1
            local r = rows[n]; if not r then r = {}; rows[n] = r end
            r.name, r.left, r.len, r.up = row.name, row.ends - now, row.len, nil
        end
    end
    if st.fight then
        n = n + 1
        local r = rows[n]; if not r then r = {}; rows[n] = r end
        r.name, r.up, r.left, r.len = "Fight", (st.fight.stopped or now) - st.fight.start, nil, nil
    end
    for i = n + 1, #rows do rows[i] = nil end
    return rows, n
end

function RaidTools.rows(st, now)
    return (fill_timer_rows({}, st, now))
end

----------------------------------------------------------------------------------------------
-- Pull check
----------------------------------------------------------------------------------------------

RaidTools.CHECK_WAIT = 5
RaidTools.BASE_DURABILITY = 60
-- A group buff also counts for its single-target version.
local BUFF_ALIASES = {
    ["greater blessing of sanctuary"] = "blessing of sanctuary",
}

-- Wowhead Forever item and aura data. The client can have an empty item cache after a reload.
local CONSUMABLES = {}
for _, item in ipairs({
    {"Flask of the Titans", 13510, 17626, "Flask of the Titans"},
    {"Flask of Distilled Wisdom", 13511, 17627, "Distilled Wisdom"},
    {"Flask of Supreme Power", 13512, 17628, "Supreme Power"},
    {"Flask of Chromatic Resistance", 13513, 17629, "Chromatic Resistance"},
    {"Flask of Petrification", 13506, 17624, "Petrification"},
    {"Greater Fire Protection Potion", 13457, 17543, "Fire Protection"},
    {"Greater Frost Protection Potion", 13456, 17544, "Frost Protection"},
    {"Greater Nature Protection Potion", 13458, 17546, "Nature Protection"},
    {"Greater Shadow Protection Potion", 13459, 17548, "Shadow Protection"},
    {"Greater Holy Protection Potion", 13460, 17545, "Holy Protection"},
    {"Greater Arcane Protection Potion", 13461, 17549, "Arcane Protection"},
    {"Fire Protection Potion", 6049, 7233, "Fire Protection"},
    {"Frost Protection Potion", 6050, 7239, "Frost Protection"},
    {"Nature Protection Potion", 6052, 7254, "Nature Protection"},
    {"Shadow Protection Potion", 6048, 7242, "Shadow Protection"},
    {"Holy Protection Potion", 6051, 7245, "Holy Protection"},
    {"Elixir of the Mongoose", 13452, 17538, "Elixir of the Mongoose"},
    {"Greater Arcane Elixir", 13454, 17539, "Greater Arcane Elixir"},
    {"Elixir of Brute Force", 13453, 17537, "Elixir of Brute Force"},
    {"Elixir of Greater Agility", 9187, 11334, "Greater Agility"},
    {"Elixir of Greater Strength", 9206, 11405, "Greater Strength"},
    {"Elixir of Greater Intellect", 9179, 11396, "Greater Intellect"},
    {"Arcane Elixir", 9155, 11390, "Arcane Elixir"},
    {"Elixir of Frost Power", 17708, 21920, "Frost Power"},
    {"Elixir of Fire Power", 6373, 7844, "Fire Power"},
    {"Elixir of Holy Power", 21546, 1310077, "Holy Power"},
    {"Mageblood Elixir", 20007, 24363, "Mana Regeneration"},
    {"Greater Stoneshield Potion", 13455, 17540, "Greater Stoneshield"},
    {"Lesser Stoneshield Potion", 4623, 4941, "Stoneshield"},
    {"Free Action Potion", 5634, 6615, "Free Action"},
    {"Living Action Potion", 20008, 24364, "Living Free Action"},
    {"Limited Invulnerability Potion", 3387, 3169, "Invulnerability"},
    {"Mighty Rage Potion", 13442, 17528, "Mighty Rage"},
}) do
    local kind = item[1]:match("^Flask of") and "flask" or item[1]:find("Elixir") and "elixir"
    CONSUMABLES[item[1]:lower()] = {name = item[1], item_id = item[2], spell_id = item[3], aura = item[4]:lower(), kind = kind}
end
-- Ranks of a potion share an aura name. The name proves the potion only when no other potion has it.
local AURA_USERS = {}
for _, known in pairs(CONSUMABLES) do AURA_USERS[known.aura] = (AURA_USERS[known.aura] or 0) + 1 end

-- Local edits keep the database ID. Bind the ordered checks to the reply as well, without sending item counts.
-- IDs above the confirmed strategy range identify edited plans or plans with synced game IDs.
local function check_id(item, check)
    local ids = check.plain_consumable_ids or check.consumable_ids or {}
    if not item.edited and not ids[1] then return item.id end
    local fields = {"v1", item.id, check.min_durability_pct or RaidTools.BASE_DURABILITY}
    for _, buff in ipairs(check.buffs or {}) do fields[#fields + 1] = "b" .. buff end
    for _, name in ipairs(check.consumables or {}) do fields[#fields + 1] = "c" .. name end
    for _, entry in ipairs(ids) do
        fields[#fields + 1] = "i" .. entry.name .. ":" .. (entry.item_id or 0) .. ":" .. (entry.aura_spell_id or 0)
    end
    for _, res in ipairs(check.resistances or {}) do fields[#fields + 1] = "r" .. res.school .. res.min end
    local text, hash = table.concat(fields, "\0"), 0
    for i = 1, #text do hash = (hash * 257 + text:byte(i)) % 2147483647 end
    return 2147483648 + hash
end

-- The rules of a strategy, or the base rule (durability only) with no boss.
function RaidTools.rules_for(item)
    local check = type(item) == "table" and type(item.pull_check) == "table" and item.pull_check or nil
    if not check then return {buffs = {}, consumables = {}, resistances = {}, durability = RaidTools.BASE_DURABILITY, base = true} end
    return {
        buffs = check.buffs or {}, links = check.links, consumables = check.consumables or {}, consumable_ids = check.consumable_ids,
        resistances = check.resistances or {}, durability = check.min_durability_pct or RaidTools.BASE_DURABILITY,
        id = check_id(item, check), strategy_id = item.id, boss = item.boss, night = item.night, boss_key = item.boss_key,
    }
end

-- The rules for the pick of the raid lead. No pick is the basic check. A pick without a copy of its strategy on
-- this PC (none, or a different version) has no rules: the basic check would say "ready" for a plan that is unknown.
function RaidTools.rules_for_pick(pick, item)
    if type(pick) ~= "table" then return RaidTools.rules_for(nil) end
    local behind = type(pick.id) == "number" and type(item) == "table" and item.id ~= pick.id
    if type(item) ~= "table" or behind then
        return {missing = true, buffs = {}, consumables = {}, resistances = {}, durability = RaidTools.BASE_DURABILITY,
            id = pick.id, night = pick.night, boss_key = pick.boss_key, boss = pick.boss_key}
    end
    return RaidTools.rules_for(item)
end

-- The strategy of a check: the same text means the same rules.
function RaidTools.rules_key(rules)
    return (rules.missing and "missing:" or "") .. (rules.night or "-") .. "|" .. (rules.boss_key or "-") .. "|" .. (rules.id or 0)
end

local function has_buff(rule, names)
    local want = rule:lower()
    want = BUFF_ALIASES[want] or want
    for _, name in ipairs(names) do
        local have = name:lower()
        if (BUFF_ALIASES[have] or have) == want then return true end
    end
    return false
end

local function has_consumable(item, facts, ids)
    -- The strategy reader validates the IDs. Look up the exact name because the list can be partial or reordered.
    for _, entry in ipairs(ids or {}) do
        if entry.name == item then
            if entry.item_id and facts.item_count and (facts.item_count(entry.item_id) or 0) > 0 then return true end
            local spell = entry.aura_spell_id
            if not spell then
                local known = CONSUMABLES[item:lower()]
                if known and known.item_id == entry.item_id then spell = known.spell_id end
            end
            if not spell and facts.item_spell then
                local _, id = facts.item_spell(entry.item_id)
                spell = id
            end
            if spell then
                for _, id in pairs(facts.buff_ids or {}) do
                    if id == spell then return true end
                end
            end
            return false
        end
    end
    local want = item:lower()
    local known = CONSUMABLES[want]
    local item_id, spell_id, aura
    if known then
        item_id, spell_id, aura = known.item_id, known.spell_id, known.aura
    else
        if facts.item_id then item_id = facts.item_id(item) end
        if facts.item_spell then
            local name
            name, spell_id = facts.item_spell(item_id or item)
            aura = name and name:lower()
            -- The eating aura does not identify the food buff.
            if aura == "food" or aura == "nutritious food" or aura == "well fed" then aura, spell_id = nil, nil end
        end
    end
    for i, name in ipairs(facts.buffs or {}) do
        local id = facts.buff_ids and facts.buff_ids[i]
        local have = name:lower()
        if spell_id and spell_id == id then return true end
        if have == want and (not spell_id or not id) then return true end
        -- Known potions: the spell ID proves the rank. The name alone counts only for an aura of one potion.
        if have == aura and not (spell_id and id) and (not known or AURA_USERS[aura] == 1) then return true end
    end
    if not facts.item_count then return false end
    if known then return (facts.item_count(item_id) or 0) > 0 end
    if item_id and (facts.item_count(item_id) or 0) > 0 then return true end
    return (facts.item_count(item) or 0) > 0
end

-- Warlock weapon stones by enchant ID and Demonic Sacrifice buffs by spell ID, from game build 1.60.1.71619.
local STONE_ENCHANTS = {[8059] = "Spellstone", [8060] = "Spellstone", [8061] = "Spellstone",
    [1803] = "Firestone", [1823] = "Firestone", [1824] = "Firestone", [1825] = "Firestone"}
local SACRIFICE_BUFFS = {[18789] = true, [18790] = true, [18791] = true, [18792] = true}
-- The C2 flags of a main-hand stone. The off hand uses twice the value.
local STONE_FLAGS, SACRIFICE_FLAG = {Spellstone = 1, Firestone = 4}, 16

function RaidTools.kit_facts(facts)
    local weapons = facts.weapons or {}
    local function minutes(hand)
        if hand then return math.min(999, math.max(0, hand.minutes)) end
    end
    local function stone(hand) return hand and STONE_ENCHANTS[hand.id] end
    local kit = {version = Client.ADDON_VERSION, flask_id = 0, flask = false, elixirs = 0, food = false,
        main = minutes(weapons.main), off = minutes(weapons.off), main_stone = stone(weapons.main), off_stone = stone(weapons.off)}
    for _, id in pairs(facts.buff_ids or {}) do
        if SACRIFICE_BUFFS[id] then kit.sacrifice = true end
    end
    local active = {buffs = facts.buffs, buff_ids = facts.buff_ids}
    for name, known in pairs(CONSUMABLES) do
        if known.kind and has_consumable(name, active) then
            if known.kind == "flask" then
                kit.flask = true
                for i in ipairs(facts.buffs or {}) do
                    if facts.buff_ids and facts.buff_ids[i] == known.spell_id then
                        if kit.flask_id == 0 then kit.flask_id = known.spell_id
                        elseif kit.flask_id ~= known.spell_id then kit.flask_id = nil end
                    end
                end
            else kit.elixirs = math.min(9, kit.elixirs + 1) end
        end
    end
    for _, name in ipairs(facts.buffs or {}) do
        if name:lower() == "well fed" then kit.food = true end
    end
    kit.flask_id = kit.flask_id or 0
    return kit
end

function RaidTools.decode_kit(body)
    if type(body) ~= "string" or #body + #RaidTools.PREFIX + 1 > 255 then return nil end
    local nonce, version, flask, elixirs, food, main, off = (body .. "|"):match(
        "^C2|a|(%d%d%d%d)|([^|]+)|([01])|(%d)|([01])|([^|]+)|([^|]+)|")
    if not nonce or (version ~= "local" and not Rule.is_update_version(version)) then return nil end
    for _, value in ipairs({main, off}) do
        if value ~= "-" and not value:match("^%d%d?%d?$") then return nil end
    end
    local id, extra = body:match("^C2|a|[^|]+|[^|]+|[^|]+|[^|]+|[^|]+|[^|]+|[^|]+|([^|]*)|?([^|]*)")
    if id and (#id > 7 or not id:match("^%d+$")) then return nil end
    local effects = extra and extra:match("^%d%d?$") and tonumber(extra) or 0
    if effects > 31 then effects = 0 end
    local function stone(minutes, factor)
        local found
        for name, flag in pairs(STONE_FLAGS) do
            if math.floor(effects / (flag * factor)) % 2 == 1 then
                if found then return nil end
                found = name
            end
        end
        return minutes and found or nil
    end
    main, off = tonumber(main), tonumber(off)
    return {version = version, flask_id = tonumber(id), flask = flask == "1", elixirs = tonumber(elixirs), food = food == "1",
        main = main, off = off, main_stone = stone(main, 1), off_stone = stone(off, 2),
        sacrifice = effects >= SACRIFICE_FLAG or nil}, nonce
end

function RaidTools.encode_kit(nonce, kit)
    local body = table.concat({"C2", "a", nonce, kit.version, kit.flask and 1 or 0, kit.elixirs,
        kit.food and 1 or 0, kit.main or "-", kit.off or "-", kit.flask_id or 0}, "|")
    local effects = (STONE_FLAGS[kit.main_stone] or 0) + 2 * (STONE_FLAGS[kit.off_stone] or 0) + (kit.sacrifice and SACRIFICE_FLAG or 0)
    if effects > 0 then body = body .. "|" .. effects end
    if RaidTools.decode_kit(body) then return body end
end

function RaidTools.evaluate(rules, facts)
    local out = {bmask = "", cmask = "", res = {}, dur = facts.durability, lines = {}, fix = 0}
    for _, buff in ipairs(rules.buffs) do
        local link = rules.links and rules.links["BUFF:" .. buff]
        local spell = link and tonumber(link:match("^spell:(%d+)$"))
        local ok = has_buff(buff, facts.buffs or {})
        if spell then
            for _, id in pairs(facts.buff_ids or {}) do if id == spell then ok = true end end
        end
        out.bmask = out.bmask .. (ok and "1" or "0")
        out.lines[#out.lines + 1] = {ok = ok, label = buff, value = ok and "" or "Missing"}
        if not ok then out.fix = out.fix + 1 end
    end
    for _, item in ipairs(rules.consumables) do
        local ok = has_consumable(item, facts, rules.consumable_ids)
        out.cmask = out.cmask .. (ok and "1" or "0")
        out.lines[#out.lines + 1] = {ok = ok, label = item, value = ok and "" or "Missing"}
        if not ok then out.fix = out.fix + 1 end
    end
    for _, r in ipairs(rules.resistances) do
        local value = facts.resistance and facts.resistance(r.school) or nil
        out.res[#out.res + 1] = value or 0
        local ok = type(value) == "number" and value >= r.min
        local school = r.school:sub(1, 1):upper() .. r.school:sub(2)
        out.lines[#out.lines + 1] = {ok = ok, label = school .. " resistance", value = ok and tostring(value) or ((value or 0) .. ", need " .. r.min)}
        if not ok then out.fix = out.fix + 1 end
    end
    if facts.durability then
        local ok = facts.durability >= rules.durability
        out.lines[#out.lines + 1] = {ok = ok, label = "Durability", value = facts.durability .. "%" .. (ok and "" or (", need " .. rules.durability .. "%"))}
        if not ok then out.fix = out.fix + 1 end
    else
        out.lines[#out.lines + 1] = {ok = false, label = "Durability", value = "Unknown"}
        out.fix = out.fix + 1
    end
    return out
end

local function key_ok(value) return type(value) == "string" and value ~= "" and #value <= 80 and not value:find("[|%c]") end

-- Query: C1|q|<nonce>|<night or ->|<boss key or ->|<strategy id>
function RaidTools.encode_query(nonce, rules)
    local night, key, id = rules.night or "-", rules.boss_key or "-", rules.id or 0
    if not tostring(nonce):match("^%d%d%d%d$") or not key_ok(night) or type(key) ~= "string" or key == "" or key:gsub("||", ""):find("[|%c]") then return nil end
    local body = "C1|q|" .. nonce .. "|" .. night .. "|" .. key .. "|" .. id
    if #body + #RaidTools.PREFIX + 1 > 255 then return nil end
    return body
end

function RaidTools.decode_query(body)
    if type(body) ~= "string" then return nil end
    local nonce, night, key, id = body:match("^C1|q|(%d%d%d%d)|([^|]+)|(.+)|(%d+)$")
    if not nonce or RaidTools.encode_query(nonce, {night = night, boss_key = key, id = tonumber(id)}) ~= body then return nil end
    return {nonce = nonce, night = night ~= "-" and night or nil, boss_key = key ~= "-" and key or nil, id = tonumber(id)}
end

-- Answer: C1|a|<nonce>|<strategy id>|<durability or ->|<buff mask or ->|<consumable mask or ->|<resists or ->
function RaidTools.encode_answer(nonce, id, result)
    local values = {}
    for i, v in ipairs(result.res) do values[i] = math.max(0, math.floor(v)) end
    local res = #values > 0 and table.concat(values, ",") or "-"
    local body = "C1|a|" .. nonce .. "|" .. (id or 0) .. "|" .. (result.dur or "-") .. "|" .. (result.bmask ~= "" and result.bmask or "-")
        .. "|" .. (result.cmask ~= "" and result.cmask or "-") .. "|" .. res
    if #body + #RaidTools.PREFIX + 1 > 255 then return nil end
    return body
end

-- Each part is "-" for none, or its exact form. A part of another form makes the whole answer unreadable.
function RaidTools.decode_answer(body)
    if type(body) ~= "string" or #body > 240 then return nil end
    local nonce, id, dur, bmask, cmask, res = body:match("^C1|a|(%d%d%d%d)|(%d+)|([^|]+)|([^|]+)|([^|]+)|([^|]+)$")
    if not nonce then return nil end
    local pct
    if dur ~= "-" then
        pct = dur:match("^%d+$") and tonumber(dur)
        if not pct or pct > 100 then return nil end
    end
    for _, mask in ipairs({bmask, cmask}) do
        if mask ~= "-" and not mask:match("^[01]+$") then return nil end
    end
    local values = {}
    if res ~= "-" then
        for v in (res .. ","):gmatch("([^,]*),") do
            if not v:match("^%d+$") or #v > 3 then return nil end
            values[#values + 1] = tonumber(v)
        end
    end
    return {nonce = nonce, id = tonumber(id), dur = pct, bmask = bmask ~= "-" and bmask or "",
        cmask = cmask ~= "-" and cmask or "", res = values}
end

-- Why an answer cannot be scored with these rules, or nil. The masks follow the rules of the strategy of the sender:
-- with another strategy or another count they would give a wrong verdict.
local function unscored_reason(rules, answer)
    if (rules.id or 0) ~= answer.id then return "Other copy", "Their copy of the strategy is older or newer than yours." end
    if #answer.bmask ~= #rules.buffs or #answer.cmask ~= #rules.consumables or #answer.res ~= #rules.resistances then
        return "Bad answer", "Their answer does not match the boss rules. Run the check again."
    end
    if answer.dur == nil then return "Unknown", "No durability reading." end
end

-- A table row from an answer, judged by the lead's own rules.
function RaidTools.judge(rules, answer)
    -- missing: one key for each failed check, to count across players. problems: the same checks with the value, for one player.
    local row = {fix = 0, missing = {}, problems = {}, tips = {}, items = {}, buff_count = #rules.buffs, requirements = {}}
    row.old = rules.id and answer.id ~= rules.id
    local text, note = unscored_reason(rules, answer)
    if text then
        row.unscored, row.res, row.dur = {text = text, note = note}, {}, "--"
        return row
    end
    local function judge_items(items, mask)
        for i, item in ipairs(items) do
            local ok = mask:sub(i, i) == "1"
            row.items[#row.items + 1] = ok
            if not ok then row.fix = row.fix + 1; row.missing[#row.missing + 1] = item; row.problems[#row.problems + 1] = item end
            row.tips[#row.tips + 1] = {ok = ok, text = item .. (ok and ": ok" or ": missing")}
        end
    end
    judge_items(rules.buffs, answer.bmask)
    judge_items(rules.consumables, answer.cmask)
    row.res = {}
    for i, r in ipairs(rules.resistances) do
        local value = answer.res[i] or 0
        local ok = value >= r.min
        local school = r.school:sub(1, 1):upper() .. r.school:sub(2)
        if not ok then
            row.fix = row.fix + 1
            row.missing[#row.missing + 1] = school .. " res"
            row.requirements[school .. " res"] = school .. " " .. value
            row.problems[#row.problems + 1] = school .. " res " .. value
        end
        row.res[i] = {text = value .. "/" .. r.min, value = value, fail = not ok}
        row.tips[#row.tips + 1] = {ok = ok, text = school .. " resistance " .. value .. (ok and ": ok" or (": needs " .. r.min))}
    end
    row.dur = answer.dur .. "%"
    row.dur_pct = answer.dur
    row.dur_fail = answer.dur < rules.durability
    row.dur_warn = (not row.dur_fail) and answer.dur <= rules.durability + 10
    if row.dur_fail then
        row.fix = row.fix + 1; row.missing[#row.missing + 1] = "Durability"; row.problems[#row.problems + 1] = "Durability " .. row.dur
    end
    row.tips[#row.tips + 1] = {ok = not row.dur_fail,
        text = "Durability " .. answer.dur .. "%" .. (row.dur_fail and (": needs " .. rules.durability .. "%") or ": ok")}
    return row
end

function RaidTools.check_block(check, now, blocked, old)
    -- The 5 s of a check for another boss do not block. A running ready check always does: it has the game answers.
    local left = (check and not old) and (check.ends - now) or 0
    local rc = check and check.ready_check
    if rc and not rc.finished then left = math.max(left, rc.started + RaidTools.READY_CHECK_WAIT - now) end
    if left > 0 then return "running", "A check is running. Wait " .. math.max(1, math.ceil(left)) .. " s." end
    if blocked == true then return "messages", "The game blocks addon messages now." end
end

-- A ready check of the game: the lead's window waits this long for the answers. The game ends it after 30 seconds.
RaidTools.READY_CHECK_WAIT = 40

function RaidTools.addon_state(own_version, presence_version, legacy_version, check_version)
    for _, version in ipairs({check_version or false, presence_version or false}) do
        if version == "local" or Rule.is_update_version(version) then
            return {kind = Rule.is_newer_version(own_version, version) and "old" or "current", version = version}
        end
    end
    if legacy_version then
        return {kind = "legacy", version = Rule.is_update_version(legacy_version) and legacy_version or nil}
    end
    return {kind = "unknown"}
end

local function silent_text(addon)
    if not addon or addon.kind == "unknown" then
        return "No addon seen", "This player sent no addon message in this session. The addon is missing, off, or very old."
    end
    if addon.kind == "current" then
        return "No answer (addon " .. addon.version .. ")", "Their addon is current but sent no answer. Pull check can be off in their Settings."
    end
    return "Addon too old" .. (addon.version and (" (" .. addon.version .. ")") or ""), "Ask the player to update the addon."
end

-- A row has the own check of the player (state) and, in a ready check, the answer of the game popup. This sets what
-- the window shows for each row: shown_state ("ready", "fix" or "none"), shown_text and rc_note (a line for the tip).
-- A ready check run shows "Ready" only for a player who clicked ready and has nothing to fix. A button run shows "Checks pass".
function RaidTools.update_shown(check, now_t, offline)
    local rc = check and check.ready_check
    local pull_waiting = check ~= nil and (now_t or 0) < (check.ends or 0)
    for _, r in ipairs(check and check.rows or {}) do
        local state, text, note = r.state
        local answer = rc and rc.answers[r.name]
        r.game_ready, r.silent = answer, nil
        if r.offline or (offline and offline[r.name]) then
            state, text = "none", "Offline"
        elseif rc and answer == false then
            state, text, note = "fix", "Not ready", "Declined the ready check."
        elseif check.game_only and answer then
            state, text = "ready", "Ready"
        elseif rc and answer == nil and state ~= "fix" and (not rc.finished or state ~= "none" or check.game_only) then
            state = "none"
            text = rc.finished and "No answer" or "Waiting"
            note = rc.finished and "Did not answer the ready check." or "Has not answered the ready check yet."
        elseif state == "none" and r.unscored then text, note = r.unscored.text, r.unscored.note
        elseif state == "fix" then
            -- A problem that the own check found shows even when the game answer is still open. A player who clicked
            -- ready with a problem says so.
            text = (answer and "Ready, " or "") .. (r.missing_text or "")
            if rc and answer == nil then note = rc.finished and "Did not answer the ready check." or "Has not answered the ready check yet." end
        elseif state == "ready" then text = rc and "Ready" or "Checks pass"
        elseif pull_waiting then text = "Waiting"
        else
            r.silent = true
            text, note = silent_text(r.addon)
            if answer then text = "Ready, " .. text end
        end
        r.shown_state, r.shown_text, r.rc_note = state, text, note
    end
end

-- A player who goes offline loses the answer of this run: the old pass, items and durability say nothing about
-- the player who comes back. The row waits for a fresh answer.
function RaidTools.forget_answer(row)
    local keep = {name = row.name, colored_name = row.colored_name, class = row.class}
    for key in pairs(row) do row[key] = nil end
    for key, value in pairs(keep) do row[key] = value end
    row.state = "none"
end

-- The counts of the shown states of a check.
function RaidTools.shown_counts(check, now_t)
    RaidTools.update_shown(check, now_t)
    local ready, fix, none = 0, 0, 0
    for _, r in ipairs(check and check.rows or {}) do
        if r.shown_state == "ready" then ready = ready + 1 elseif r.shown_state == "fix" then fix = fix + 1 else none = none + 1 end
    end
    return ready, fix, none
end

-- True while the window waits for answers: the pull check wait, and the ready check until it ends.
function RaidTools.check_waiting(check, now_t)
    if not check then return false end
    local rc = check.ready_check
    return now_t < (check.ends or 0) or (rc ~= nil and not rc.finished)
end

-- What the pull check looked at, as one short line.
function RaidTools.checked_text(rules, game_only)
    if game_only then return "The addon check did not start. Game answers only." end
    local limit = (rules and rules.durability or RaidTools.BASE_DURABILITY) .. "%."
    local items = {}
    for _, name in ipairs(rules and rules.buffs or {}) do items[#items + 1] = name end
    for _, name in ipairs(rules and rules.consumables or {}) do items[#items + 1] = name end
    for _, r in ipairs(rules and rules.resistances or {}) do
        if type(r) == "table" and type(r.school) == "string" then items[#items + 1] = r.school .. " resist" end
    end
    if #items == 0 then
        local reason = rules and rules.base and "No boss selected." or "This boss has no rules."
        return reason .. " Pass rule: durability " .. limit
    end
    local text, used = "Rules: ", 0
    for i, item in ipairs(items) do
        if i > 1 and #text + #item > 56 then break end
        text = text .. (i > 1 and ", " or "") .. item
        used = i
    end
    if used < #items then text = text .. " +" .. (#items - used) end
    return text .. ", durability " .. limit
end

local function default_row_before(a, b)
    local sa, sb = a.shown_state or a.state, b.shown_state or b.state
    local ra = sa == "fix" and 0 or sa == "none" and 1 or 2
    local rb = sb == "fix" and 0 or sb == "none" and 1 or 2
    if ra ~= rb then return ra < rb end
    if sa == "none" and (not a.offline) ~= (not b.offline) then return not a.offline end
    if sa == "fix" and (a.fix or 0) ~= (b.fix or 0) then return (a.fix or 0) > (b.fix or 0) end
    return (a.name or "") < (b.name or "")
end

function RaidTools.sort_rows(rows)
    table.sort(rows, default_row_before)
    return rows
end

local function weapon_minutes(kit)
    if kit.main and kit.off then return math.min(kit.main, kit.off) end
    return kit.main or kit.off
end

-- The game counts whole minutes, so an active buff with 0 has less than one minute left.
local function minutes_text(minutes) return minutes == 0 and "<1" or minutes end

local function flask_name(kit)
    if kit and kit.flask and kit.flask_id then
        for _, known in pairs(CONSUMABLES) do
            if known.kind == "flask" and known.spell_id == kit.flask_id then return known.name end
        end
    end
end

function RaidTools.problem_list(check, now, all)
    RaidTools.update_shown(check, now)
    local view = {rows = {}, failed = 0, waiting = 0, warnings = 0, passed = 0, total = #check.rows}
    local required = {}
    for _, key in ipairs({"buffs", "consumables"}) do
        for _, name in ipairs(check.rules and check.rules[key] or {}) do required[name:lower()] = true end
    end
    for _, r in ipairs(check.rows) do
        local lines, fail = {}, 0
        local kit = not check.game_only and r.kit
        local answer = ""
        if check.ready_check then
            if r.game_ready == true then answer = "Ready"
            elseif r.game_ready == false then answer = "Not ready"; fail = 1
            else answer = check.ready_check.finished and "No answer" or "Waiting" end
        end
        if not check.game_only then
            for _, missing in ipairs(r.missing or {}) do
                fail = fail + 1
                local line = missing == "Durability" and r.dur and "Durability " .. r.dur or r.requirements and r.requirements[missing]
                lines[#lines + 1] = line or missing
                local rule = CONSUMABLES[missing:lower()]
                if rule and rule.kind == "flask" and kit and kit.flask then
                    local active = flask_name(kit)
                    local has = active and active ~= rule.name and active or "Different flask"
                    lines[#lines + 1] = CODE.ink .. has .. "|r"
                end
            end
        end
        local offline = r.offline or r.shown_text == "Offline"
        local unknown = offline or r.shown_state == "none" or (not check.game_only and r.state == "none")
        if unknown then
            local why = offline and "Offline" or (r.shown_text or "No answer"):gsub("^Ready, ", "")
            if why ~= answer then lines[#lines + 1] = why end
        end
        local warnings = {}
        if kit then
            if kit.food == false and not required["well fed"] and not required.food then
                warnings[#warnings + 1] = "No food"
            end
            local minutes = weapon_minutes(kit)
            if not minutes then
                if not required["weapon buff"] then warnings[#warnings + 1] = "No weapon buff" end
            elseif minutes <= 10 then warnings[#warnings + 1] = "Weapon buff " .. minutes_text(minutes) .. "m" end
        end
        for _, warning in ipairs(warnings) do lines[#lines + 1] = CODE.warn .. warning .. "|r" end
        local group = fail > 0 and 1 or unknown and 2 or #warnings > 0 and 3 or 4
        local category = ({"failed", "waiting", "warnings", "passed"})[group]
        view[category] = view[category] + 1
        if all or group ~= 4 then
            local text = table.concat(lines, "\n")
            if group == 4 then text = "Passed" end
            view.rows[#view.rows + 1] = {data = r, answer = answer, text = text, group = group,
                warnings = warnings, offline = offline == true, fail = fail, count = math.max(1, #lines)}
        end
    end
    table.sort(view.rows, function(a, b)
        if a.group ~= b.group then return a.group < b.group end
        if a.fail ~= b.fail then return a.fail > b.fail end
        if a.group == 2 and a.offline ~= b.offline then return b.offline end
        return a.data.name < b.data.name
    end)
    local totals = {}
    for _, part in ipairs({{"ready", view.passed}, {"fix", view.failed}, {"look", view.warnings}, {"none", view.waiting}}) do
        if part[2] > 0 then totals[#totals + 1] = RaidTools.READY_ICONS[part[1]] .. " " .. part[2] end
    end
    view.totals = table.concat(totals, "    ")
    view.note = (RaidTools.check_waiting(check, now) or view.total == 0) and "Waiting for answers"
        or #view.rows == 0 and "No problems" or ""
    return view
end

-- Sort key for a pull check column header. Item headers order missing (0), ok (1), no answer (2).
function RaidTools.check_sort_value(row, key, rules)
    if type(row) ~= "table" or type(key) ~= "string" then return nil end
    if key == "name" then return row.name or "" end
    local kit = row.kit
    if key == "elixirs" then return kit and kit.elixirs or -1 end
    if key == "fl" then return kit and (kit.flask and 10 or kit.elixirs) or -1 end
    if key == "fd" then return kit and (kit.food and 1 or 0) or -1 end
    if key == "wpn" then return kit and (weapon_minutes(kit) or -1) or -2 end
    local bi = key:match("^b(%d+)$")
    if bi then
        if row.state == "none" then return 2 end
        local ok = row.items and row.items[tonumber(bi)]
        if ok == false then return 0 elseif ok == true then return 1 else return 2 end
    end
    local ci = key:match("^c(%d+)$")
    if ci then
        if row.state == "none" then return 2 end
        local offset = (rules and #(rules.buffs or {})) or row.buff_count or 0
        local ok = row.items and row.items[offset + tonumber(ci)]
        if ok == false then return 0 elseif ok == true then return 1 else return 2 end
    end
    if key == "dur" then
        if row.state == "none" then return 999 end
        return row.dur_pct or tonumber((row.dur or ""):match("%d+")) or 999
    end
    local ri = key:match("^resist(%d+)$")
    if ri then
        if row.state == "none" then return 999999 end
        local cell = row.res and row.res[tonumber(ri)]
        return cell and (cell.value or tonumber((cell.text or ""):match("^%d+"))) or 999999
    end
    return nil
end

----------------------------------------------------------------------------------------------
-- Roles, readiness and the cards of the Overview page. Plain values only, so tests call them
-- without frames.
----------------------------------------------------------------------------------------------

local MUTED = CODE.mut
local function muted(text) return MUTED .. text .. "|r" end
-- One fact, one slot: a muted uppercase label, then its value. A count is the number alone, in the count color.
local COUNT = CODE.ink
local function fact(label, value) return MUTED .. label .. "|r " .. value end
local function count_fact(label, n) return fact(label, COUNT .. n .. "|r") end
-- A row of facts in a card: {facts = {{label, value, value_width}, ...}}. The card draws each one with make_fact.
local function count_slot(label, n) return {label, COUNT .. n .. "|r", 28} end
local function fact_row(list) return {facts = list} end
local function count_text(n, one, many) return n .. " " .. (n == 1 and one or many) end

RaidTools.ROLES = {"tank", "healer", "dps"}
RaidTools.ROLE_NAMES = {tank = "Tank", healer = "Healer", dps = "DPS"}
RaidTools.ROLE_OVERRIDE_SECONDS = 18 * 3600
local GAME_ROLES = {TANK = "tank", HEALER = "healer", DAMAGER = "dps"}
local DPS_CLASSES = {ROGUE = true, MAGE = true, WARLOCK = true, HUNTER = true}
local function lower_key(name) return type(name) == "string" and name:lower() or "" end

function RaidTools.normalize_role(text)
    if type(text) ~= "string" then return nil end
    local role = text:lower():gsub("^%s+", ""):gsub("%s+$", "")
    return RaidTools.ROLE_NAMES[role] and role or nil
end

-- The role of a player, from the first source that gives one. The order of this table is the rank.
-- sources: {overrides = {[lower name] = role}, roster = {[lower name] = role}}.
RaidTools.ROLE_SOURCES = {
    {key = "override", tip = "Set by a raid lead. Click to change.",
        find = function(m, s) return RaidTools.normalize_role(s.overrides and s.overrides[lower_key(m.name)]) end},
    {key = "maintank", tip = "Main tank in the game. Click to change.",
        find = function(m) return m.role == "MAINTANK" and "tank" or nil end},
    {key = "game", tip = "Role set in the game. Click to change.",
        find = function(m) return GAME_ROLES[m.group_role] end},
    {key = "signup", tip = "From the sign-up. Click to change.",
        find = function(m) return m.signup_role end},
    {key = "roster", tip = "From the guild roster. Click to change.",
        find = function(m, s) return RaidTools.normalize_role(s.roster and s.roster[lower_key(m.name)]) end},
    {key = "class", tip = "From the class. Click to change.",
        find = function(m) return DPS_CLASSES[m.class] and "dps" or nil end},
}
RaidTools.ROLE_SOURCE_TIPS = {}
for _, source in ipairs(RaidTools.ROLE_SOURCES) do RaidTools.ROLE_SOURCE_TIPS[source.key] = source.tip end
RaidTools.ROLE_NO_TIP = "Click to set a role."

function RaidTools.role_of(member, sources)
    sources = sources or {}
    for _, source in ipairs(RaidTools.ROLE_SOURCES) do
        local role = source.find(member, sources)
        if role then return role, source.key end
    end
    return nil, nil
end

function RaidTools.role_counts(members, sources)
    local counts = {tank = 0, healer = 0, dps = 0, none = 0, total = 0}
    for _, m in ipairs(members or {}) do
        local role = RaidTools.role_of(m, sources)
        counts[role or "none"] = counts[role or "none"] + 1
        counts.total = counts.total + 1
    end
    return counts
end

-- The overrides that are still valid. An old one is removed from the store.
function RaidTools.live_overrides(store, wall_now)
    local out = {}
    for name, entry in pairs(store or {}) do
        local role = type(entry) == "table" and RaidTools.normalize_role(entry.role) or nil
        local at = type(entry) == "table" and tonumber(entry.at) or nil
        if role and at and wall_now - at < RaidTools.ROLE_OVERRIDE_SECONDS then out[name] = role else store[name] = nil end
    end
    return out
end

-- Inline icons. Not verified in game: the file names and the coordinates. The first set that loads is used.
RaidTools.ROLE_ICON_SETS = {
    {path = "Interface\\LFGFrame\\UI-LFG-ICON-PORTRAITROLES", tex = 64,
        tank = {0, 19, 22, 41}, healer = {20, 39, 1, 20}, dps = {20, 39, 22, 41}},
    {path = "Interface\\LFGFrame\\UI-LFG-ICON-ROLES", tex = 256,
        tank = {0, 67, 67, 134}, healer = {67, 134, 0, 67}, dps = {67, 134, 67, 134}},
    {icons = true, tex = 64, crop = {5, 59, 5, 59},
        tank = "Interface\\Icons\\Ability_Defend", healer = "Interface\\Icons\\Spell_Holy_Heal",
        dps = "Interface\\Icons\\Ability_MeleeDamage"},
}
local ROLE_LETTERS = {tank = "T", healer = "H", dps = "D"}
local active_icon_set

-- loads(path) is true when the client finds the file. It returns the set in use, or nil for letters.
function RaidTools.choose_icon_set(loads)
    active_icon_set = nil
    for _, set in ipairs(RaidTools.ROLE_ICON_SETS) do
        if loads(set.path or set.tank) then active_icon_set = set; break end
    end
    return active_icon_set
end

function RaidTools.assignment_icon(role, size, drop)
    if not ROLE_LETTERS[role] then return muted("?") end
    local d = type(drop) == "number" and drop or Client.icon_drop(drop, 2.5)
    if type(ns) == "table" and ns.UI then
        return string.format([[|TInterface\AddOns\TigerQuartermaster\Media\%s:%d:%d:0:%d|t]], role, size or 14, size or 14, d)
    end
    return RaidTools.role_icon(role, size, d)
end

function RaidTools.role_icon(role, size, drop)
    if not ROLE_LETTERS[role] then return muted("?") end
    local d = type(drop) == "number" and drop or Client.icon_drop(drop, 2.5)
    if type(ns) == "table" and ns.UI then return RaidTools.assignment_icon(role, size, d) end
    local set = active_icon_set
    if not set then return ROLE_LETTERS[role] end
    size = size or 14
    local c = set.icons and set.crop or set[role]
    return string.format("|T%s:%d:%d:0:%d:%d:%d:%d:%d:%d:%d|t", set.icons and set[role] or set.path, size, size, d, set.tex, set.tex,
        c[1], c[2], c[3], c[4])
end

-- Which view the Overview page shows.
RaidTools.VIEWS = {{key = "raid", label = "Raid"}, {key = "tank", label = "Tanks"}, {key = "healer", label = "Healers"}, {key = "me", label = "Me"}}
local AUTO_VIEW = {tank = "tank", healer = "healer"}
function RaidTools.auto_view(is_lead, own_role)
    if is_lead then return "raid" end
    return AUTO_VIEW[own_role] or "me"
end
function RaidTools.pick_view(saved, is_lead, own_role)
    for _, view in ipairs(RaidTools.VIEWS) do
        if view.key == saved and (view.key ~= "raid" or is_lead) then return saved end
    end
    return RaidTools.auto_view(is_lead, own_role)
end

function RaidTools.overview_counts_text(counts)
    local parts = {count_text(counts.total, "player", "players")}
    for _, role in ipairs(RaidTools.ROLES) do parts[#parts + 1] = RaidTools.role_icon(role, 14) .. " " .. (counts[role] or 0) end
    return table.concat(parts, SEP)
end

----------------------------------------------------------------------------------------------
-- Buff coverage. The Groups page shows the raid buffs and the class buffs in one row, and the
-- party buffs on each group. Plain values only, so tests call the builder without frames.
----------------------------------------------------------------------------------------------

-- scope "raid": the buff reaches the whole raid. "class": a Paladin class buff. "party": it reaches only the group of the giver.
-- auras: the names that UnitBuff can give. The first name is the buff; the others are older or single-target names.
-- talent: only a talented player (or a pet) has the buff. The class alone does not prove it, so a giver counts only when
-- the aura is seen, or when the spec is known (spec: a word of the spec name; needs: the words for the tooltip).
-- blessing: the buff uses the blessing slot of a Paladin. Salvation does not (it is no blessing in WoW Forever).
-- Check in a raid: Windfury Totem and Grace of Air Totem (the site says party, the wiki says raid), and Mana Spring,
-- Mana Tide and Healing Stream ("group members" can mean party or raid). One edit of scope changes the page.
local ICON_DIR = "Interface\\Icons\\"
local CLASS_WORDS = {PRIEST = "Priest", MAGE = "Mage", DRUID = "Druid", SHAMAN = "Shaman", PALADIN = "Paladin", HUNTER = "Hunter",
    WARRIOR = "Warrior", WARLOCK = "Warlock"}
local ONE_TOTEM = "One totem per element."
local ONE_AURA = "One aura at a time for each Paladin."
local ONE_BLESSING = "Each Paladin gives one blessing."

local function buff(scope, key, name, icon, class, effect, extra)
    local b = extra or {}
    b.scope, b.key, b.name, b.icon, b.class, b.effect = scope, key, name, ICON_DIR .. icon, class, effect
    b.auras = {name}
    for _, alias in ipairs(b.alias or {}) do b.auras[#b.auras + 1] = alias end
    return b
end

RaidTools.BUFFS = {
    buff("raid", "fortitude", "Prayer of Fortitude", "Spell_Holy_PrayerOfFortitude", "PRIEST", "+ Stamina", {alias = {"Power Word: Fortitude"}}),
    buff("raid", "spirit", "Prayer of Spirit", "Spell_Holy_PrayerOfSpirit", "PRIEST", "+ Spirit", {alias = {"Divine Spirit"}}),
    buff("raid", "shadowprot", "Prayer of Shadow Protection", "Spell_Holy_PrayerOfShadowProtection", "PRIEST", "+ Shadow resistance", {alias = {"Shadow Protection"}}),
    buff("raid", "brilliance", "Arcane Brilliance", "Spell_Holy_ArcaneIntellect", "MAGE", "+ Intellect", {alias = {"Arcane Intellect"}}),
    buff("raid", "wild", "Gift of the Wild", "Spell_Nature_Regeneration", "DRUID", "+ Armor, stats and resistances", {alias = {"Mark of the Wild"}}),
    buff("raid", "firetotem", "Fire Resistance Totem", "Spell_FireResistanceTotem_01", "SHAMAN", "+ Fire resistance", {alias = {"Fire Resistance"}, note = ONE_TOTEM}),
    buff("raid", "frosttotem", "Frost Resistance Totem", "Spell_FrostResistanceTotem_01", "SHAMAN", "+ Frost resistance", {alias = {"Frost Resistance"}, note = ONE_TOTEM}),
    buff("raid", "naturetotem", "Nature Resistance Totem", "Spell_Nature_NatureResistanceTotem", "SHAMAN", "+ Nature resistance", {alias = {"Nature Resistance"}, note = ONE_TOTEM}),
    buff("raid", "fireaura", "Fire Resistance Aura", "Spell_Fire_SealOfFire", "PALADIN", "+ Fire resistance", {note = ONE_AURA}),
    buff("raid", "frostaura", "Frost Resistance Aura", "Spell_Frost_WizardMark", "PALADIN", "+ Frost resistance", {note = ONE_AURA}),
    buff("raid", "shadowaura", "Shadow Resistance Aura", "Spell_Shadow_SealOfKings", "PALADIN", "+ Shadow resistance", {note = ONE_AURA}),
    buff("raid", "aspectwild", "Aspect of the Wild", "Spell_Nature_ProtectionformNature", "HUNTER", "+ Nature resistance", {note = "One aspect at a time for each Hunter."}),
    buff("raid", "valor", "Valor of Azeroth", "Ability_Warrior_InnerRage", "WARRIOR", "+ Crit and attack power"),
    buff("class", "might", "Greater Blessing of Might", "Spell_Holy_GreaterBlessingofKings", "PALADIN", "+ Attack power", {alias = {"Blessing of Might"}, blessing = true, note = ONE_BLESSING}),
    buff("class", "wisdom", "Greater Blessing of Wisdom", "Spell_Holy_GreaterBlessingofWisdom", "PALADIN", "+ Mana regeneration", {alias = {"Blessing of Wisdom"}, blessing = true, note = ONE_BLESSING}),
    buff("class", "kings", "Greater Blessing of Kings", "Spell_Magic_GreaterBlessingofKings", "PALADIN", "+ 10% all stats", {alias = {"Blessing of Kings"}, blessing = true, note = ONE_BLESSING}),
    buff("class", "light", "Greater Blessing of Light", "Spell_Holy_GreaterBlessingofLight", "PALADIN", "+ Healing received", {alias = {"Blessing of Light"}, blessing = true, note = ONE_BLESSING}),
    -- The icon of the new Salvation spell is not verified in game.
    buff("class", "salvation", "Salvation", "Spell_Holy_GreaterBlessingofSalvation", "PALADIN", "Lower threat.",
        {alias = {"Mass Salvation", "Blessing of Salvation", "Greater Blessing of Salvation"}, blessing = false,
         note = "Salvation is not a blessing. It does not use the blessing slot of a Paladin."}),
    buff("party", "windfury", "Windfury Totem", "Spell_Nature_Windfury", "SHAMAN", "Extra melee attacks.", {note = ONE_TOTEM}),
    buff("party", "graceofair", "Grace of Air Totem", "Spell_Nature_InvisibilityTotem", "SHAMAN", "+ Agility", {alias = {"Grace of Air"}, note = ONE_TOTEM}),
    buff("party", "strengthofearth", "Strength of Earth Totem", "Spell_Nature_EarthBindTotem", "SHAMAN", "+ Strength", {alias = {"Strength of Earth"}, note = ONE_TOTEM}),
    buff("party", "manaspring", "Mana Spring Totem", "Spell_Nature_ManaRegenTotem", "SHAMAN", "+ Mana regeneration", {alias = {"Mana Spring"}, note = ONE_TOTEM}),
    buff("party", "manatide", "Mana Tide Totem", "Spell_Frost_SummonWaterElemental", "SHAMAN", "Restores mana.", {alias = {"Mana Tide"}, talent = true, spec = "restoration", note = ONE_TOTEM}),
    buff("party", "stoneskin", "Stoneskin Totem", "Spell_Nature_StoneSkinTotem", "SHAMAN", "Lower physical damage taken.", {alias = {"Stoneskin"}, note = ONE_TOTEM}),
    buff("party", "windwall", "Windwall Totem", "Spell_Nature_EarthBind", "SHAMAN", "Lower ranged damage taken.", {alias = {"Windwall"}, note = ONE_TOTEM}),
    buff("party", "flametongue", "Flametongue Totem", "Spell_Nature_GuardianWard", "SHAMAN", "Fire damage on melee hits.", {note = ONE_TOTEM}),
    buff("party", "healingstream", "Healing Stream Totem", "INV_Spear_04", "SHAMAN", "Heals the group.", {alias = {"Healing Stream"}, note = ONE_TOTEM}),
    buff("party", "devotion", "Devotion Aura", "Spell_Holy_DevotionAura", "PALADIN", "+ Armor", {note = ONE_AURA}),
    buff("party", "retribution", "Retribution Aura", "Spell_Holy_AuraOfLight", "PALADIN", "Holy damage to attackers.", {note = ONE_AURA}),
    buff("party", "concentration", "Concentration Aura", "Spell_Holy_MindSooth", "PALADIN", "Lower spell pushback.", {note = ONE_AURA}),
    buff("party", "horn", "Horn of Lordaeron", "INV_Misc_Horn_03", "PALADIN", "+ Strength and Agility", {note = "Does not stack with Blessing of Might."}),
    buff("party", "battleshout", "Battle Shout", "Ability_Warrior_BattleShout", "WARRIOR", "+ Attack power"),
    buff("party", "commandingshout", "Commanding Shout", "Ability_Warrior_RallyingCry", "WARRIOR", "+ Health"),
    buff("party", "leaderofthepack", "Leader of the Pack", "Spell_Nature_UnyeildingStamina", "DRUID", "+ Crit",
        {talent = true, spec = "feral", note = "Does not stack with Moonkin Aura."}),
    buff("party", "moonkin", "Moonkin Aura", "Spell_Nature_MoonGlow", "DRUID", "+ Spell crit",
        {talent = true, spec = "balance", note = "Does not stack with Leader of the Pack."}),
    buff("party", "trueshot", "Trueshot Aura", "Ability_TrueShot", "HUNTER", "+ Ranged attack power", {talent = true, spec = "marksman"}),
    -- The Imp is not known from the roster. The buff counts only when it is seen.
    buff("party", "bloodpact", "Blood Pact", "Spell_Shadow_BloodBoil", "WARLOCK", "+ Stamina", {talent = true, needs = "a Warlock with an Imp"}),
}
RaidTools.BUFF_BY_KEY = {}
for _, b in ipairs(RaidTools.BUFFS) do RaidTools.BUFF_BY_KEY[b.key] = b end
for _, key in ipairs({"fortitude", "wild", "brilliance", "spirit", "shadowprot", "kings", "might", "wisdom", "light"}) do
    local group = RaidTools.BUFF_BY_KEY[key]
    BUFF_ALIASES[group.name:lower()] = group.alias[1]:lower()
end
for _, alias in ipairs(RaidTools.BUFF_BY_KEY.salvation.alias) do BUFF_ALIASES[alias:lower()] = "salvation" end

local PARTY_PRIORITY = {
    "windfury", "battleshout", "strengthofearth", "graceofair", "manaspring", "trueshot",
    "leaderofthepack", "moonkin", "devotion", "bloodpact", "manatide", "stoneskin",
    "windwall", "flametongue", "healingstream", "retribution", "concentration", "horn", "commandingshout",
}
local PARTY_FAMILY = {
    strengthofearth = "earth", stoneskin = "earth", windfury = "air", graceofair = "air", windwall = "air",
    manaspring = "water", manatide = "water", healingstream = "water", flametongue = "fire",
    devotion = "aura", retribution = "aura", concentration = "aura",
}
local party_rank = {}
for i, key in ipairs(PARTY_PRIORITY) do party_rank[key] = i end

local function buff_needs(b)
    if b.needs then return b.needs end
    return (b.talent and "a talented " or "a ") .. (CLASS_WORDS[b.class] or "player")
end

-- True when the member can give the buff now. A talent buff needs a known spec.
local function buff_giver(m, b, specs)
    if m.online == false or m.class ~= b.class then return false end
    if not b.talent then return true end
    local spec = m.spec or (specs and specs[lower_key(m.name)])
    return b.spec ~= nil and type(spec) == "string" and string.find(string.lower(spec), b.spec, 1, true) ~= nil
end

-- True or false for a member that was scanned; nil for a member with no scan.
local function buff_seen(auras, m, b)
    local set = auras and auras[m.key or m.name]
    if not set then return nil end
    local ba = b.auras
    for i = 1, #ba do if set[ba[i]] then return true end end
    return false
end

-- How many of the members have the buff, how many were scanned, and who can give it.
local function buff_tally(list, b, auras, specs, into)
    local e = into or {buff = b, have = 0, total = 0, givers = {}}
    e.buff, e.have, e.total = b, 0, 0
    local givers = e.givers
    local gn = 0
    for i = 1, #list do
        local m = list[i]
        local seen = buff_seen(auras, m, b)
        if seen ~= nil then
            e.total = e.total + 1
            if seen then e.have = e.have + 1 end
        end
        if buff_giver(m, b, specs) then
            gn = gn + 1
            givers[gn] = m.name
        end
    end
    for i = gn + 1, #givers do givers[i] = nil end
    return e
end

-- members: {name, class, subgroup, online, spec, key}. auras: {[key or name] = {[aura name] = true}}, scanned members only.
-- specs: {[lower name] = spec name}, optional. Gives
--   raid = one entry for each raid or class buff: state "up" (someone has it), "ready" (a giver is here, nobody has it),
--          "none" (no giver here);
--   groups[g] = the party buffs of group g, only those with a giver in the group or the aura on a member. "up" first.
--   paladins = how many Paladins are here.
local RAID_BUFF_ORDER = {none = 0, ready = 1, up = 2}

RTC.raid_buffs, RTC.party_buffs = {}, {}
do
    local rb, pb = RTC.raid_buffs, RTC.party_buffs
    for i = 1, #RaidTools.BUFFS do
        local b = RaidTools.BUFFS[i]
        if b.scope == "party" then pb[#pb + 1] = b else rb[#rb + 1] = b end
    end
end
function RTC.cmp_raid_buff(a, b)
    local ra, rb = RAID_BUFF_ORDER[a.state] or 9, RAID_BUFF_ORDER[b.state] or 9
    if ra ~= rb then return ra < rb end
    return a.order < b.order
end
function RTC.cmp_party_rank(a, b)
    return party_rank[a.buff.key] < party_rank[b.buff.key]
end
function RTC.cmp_party_entry(a, b)
    if a.state ~= b.state then return a.state == "up" end
    return party_rank[a.buff.key] < party_rank[b.buff.key]
end

function RaidTools.buff_coverage(members, auras, specs, scratch)
    members = members or EMPTY_LIST
    local raid_buffs, party_buffs = RTC.raid_buffs, RTC.party_buffs
    local out, by_group, used_groups
    if scratch then
        out = scratch.out
        if not out then
            out = {raid = {}, groups = {}, paladins = 0, missing = 0}
            scratch.out = out
            scratch.by_group = {}
            scratch.used_groups = {}
            scratch.raid_pool = {}
            scratch.party_pool = {}
            scratch.fam_pool = {}
            scratch.group_entries = {}
        end
        out.paladins, out.missing = 0, 0
        by_group = scratch.by_group
        used_groups = scratch.used_groups
        for i = 1, #used_groups do
            local g = used_groups[i]
            local gl = by_group[g]
            for j = 1, #gl do gl[j] = nil end
            used_groups[i] = nil
        end
        for g in pairs(out.groups) do out.groups[g] = nil end
    else
        out = {raid = {}, groups = {}, paladins = 0, missing = 0}
        by_group = {}
    end
    local ug_n = 0
    for i = 1, #members do
        local m = members[i]
        if m.class == "PALADIN" and m.online ~= false then out.paladins = out.paladins + 1 end
        local g = m.subgroup or 1
        local gl = by_group[g]
        if not gl then
            gl = {}
            by_group[g] = gl
        end
        if scratch and #gl == 0 then
            ug_n = ug_n + 1
            used_groups[ug_n] = g
        end
        gl[#gl + 1] = m
    end
    local out_raid = out.raid
    local n_rb = #raid_buffs
    for i = 1, n_rb do
        local b = raid_buffs[i]
        local slot
        if scratch then
            slot = scratch.raid_pool[i]
            if not slot then slot = {buff = b, have = 0, total = 0, givers = {}}; scratch.raid_pool[i] = slot end
        end
        local e = buff_tally(members, b, auras, specs, slot)
        e.state = e.have > 0 and "up" or (#e.givers > 0 and "ready" or "none")
        e.order = i
        if e.state == "none" then out.missing = out.missing + 1 end
        out_raid[i] = e
    end
    for i = n_rb + 1, #out_raid do out_raid[i] = nil end
    table.sort(out_raid, RTC.cmp_raid_buff)
    local n_pb = #party_buffs
    local function process_group(g, list)
        local entries, families
        if scratch then
            entries = scratch.group_entries[g]
            if not entries then entries = {}; scratch.group_entries[g] = entries else for j = 1, #entries do entries[j] = nil end end
            families = scratch.fam_pool[g]
            if not families then families = {}; scratch.fam_pool[g] = families else
                for _, fl in pairs(families) do for j = 1, #fl do fl[j] = nil end end
            end
        else
            entries, families = {}, {}
        end
        local en = 0
        local pp = scratch and scratch.party_pool[g] or nil
        if scratch and not pp then pp = {}; scratch.party_pool[g] = pp end
        for i = 1, n_pb do
            local b = party_buffs[i]
            local slot
            if pp then
                slot = pp[i]
                if not slot then slot = {buff = b, have = 0, total = 0, givers = {}}; pp[i] = slot end
                slot.family = nil
            end
            local e = buff_tally(list, b, auras, specs, slot)
            e.state = e.have > 0 and "up" or (#e.givers > 0 and "ready" or "none")
            local family = PARTY_FAMILY[b.key]
            if family then
                local fl = families[family]
                if not fl then fl = {}; families[family] = fl end
                fl[#fl + 1] = e
            elseif e.state ~= "none" then
                en = en + 1
                entries[en] = e
            end
        end
        for _, fl in pairs(families) do
            if #fl > 0 then
                table.sort(fl, RTC.cmp_party_rank)
                local selected
                for j = 1, #fl do
                    local e = fl[j]
                    if e.state == "up" then selected = e; break end
                    if not selected and e.state == "ready" then selected = e end
                end
                if selected then
                    selected.family = fl
                    en = en + 1
                    entries[en] = selected
                end
            end
        end
        table.sort(entries, RTC.cmp_party_entry)
        out.groups[g] = entries
    end
    if scratch then
        for i = 1, ug_n do
            local g = used_groups[i]
            process_group(g, by_group[g])
        end
    else
        for g, list in pairs(by_group) do
            process_group(g, list)
        end
    end
    return out
end

-- The aura names that only party buffs use. Their live state is about the groups of now, not about a plan.
local PARTY_ONLY_AURA = {}
do
    local raid_use = {}
    for _, b in ipairs(RaidTools.BUFFS) do
        if b.scope ~= "party" then for _, name in ipairs(b.auras) do raid_use[name] = true end end
    end
    for _, b in ipairs(RaidTools.BUFFS) do
        if b.scope == "party" then for _, name in ipairs(b.auras) do if not raid_use[name] then PARTY_ONLY_AURA[name] = true end end end
    end
end

-- ----- Planned raid groups
-- The plan comes from the confirmed sign-ups of a raid event (CalendarData.lua, confirmed_rows with name, class, seat
-- and an optional saved group). It is only a plan: the game moves nobody until the lead clicks Apply layout.
RaidTools.GROUP_COUNT, RaidTools.GROUP_SIZE = 8, 5
local PLAN_ORDER = {tank = 1, healer = 2, melee = 3, ranged = 4}
-- The seat of a DPS with no seat in the sign-up, and the guess for a class with no role at all. The lead can change both.
local DPS_SEAT = {warrior = "melee", rogue = "melee", paladin = "melee", druid = "melee", shaman = "melee",
    hunter = "ranged", mage = "ranged", warlock = "ranged", priest = "ranged"}
local CLASS_ROLE = {warrior = "melee", rogue = "melee", paladin = "healer", druid = "healer", priest = "healer",
    shaman = "ranged", hunter = "ranged", mage = "ranged", warlock = "ranged"}

-- One key for a name in the plan and in the raid: lower case, with no realm. A "|" is doubled in CalendarData.lua.
local function plan_key(name)
    return ((tostring(name or ""):gsub("||", "|"):gsub("%-.*$", "")):lower())
end
RaidTools.plan_key = plan_key

local function valid_group(g)
    return type(g) == "number" and g == math.floor(g) and g >= 1 and g <= RaidTools.GROUP_COUNT
end

-- The raid events that a plan can use, the soonest first: not cancelled, and not over when `now` is given.
function RaidTools.planned_events(events, now)
    local list = {}
    for _, e in ipairs(events or {}) do
        if type(e) == "table" and e.kind == "raid" and e.status ~= "cancelled" and (not now or now <= 0 or (e.ends_at or 0) >= now) then
            list[#list + 1] = e
        end
    end
    table.sort(list, function(a, b)
        if (a.starts_at or 0) ~= (b.starts_at or 0) then return (a.starts_at or 0) < (b.starts_at or 0) end
        return tostring(a.id) < tostring(b.id)
    end)
    return list
end

-- The plan role of a sign-up: tank, healer, melee or ranged. The sign-up role comes first, then the seat, then the
-- roles that Raid Tools knows (`sources`, see RaidTools.role_of), then the class.
local function plan_role(row, sources)
    if row.option == "tank" or row.option == "healer" then return row.option end
    if row.seat == "melee" or row.seat == "ranged" then return row.seat end
    local role = RaidTools.role_of({name = row.name, class = row.class:upper()}, sources)
    if role == "tank" or role == "healer" then return role end
    if role == "dps" then return DPS_SEAT[row.class] or "ranged" end
    return CLASS_ROLE[row.class] or "ranged"
end

local function plan_rows(event, sources)
    local rows, seen = {}, {}
    for _, option in ipairs(event.options or {}) do
        local list = option.confirmed_rows
        if type(list) ~= "table" or #list == 0 then
            list = {}
            for _, name in ipairs(option.confirmed or {}) do list[#list + 1] = {name = name, class = "", seat = ""} end
        end
        for _, row in ipairs(list) do
            -- The linked character is the game name: invites and moves match only that. A sign-up with no linked character
            -- shows its Discord name. Its key starts with "|", which no game name holds, so it matches nobody in the raid.
            -- The name keeps the doubled "|" of CalendarData.lua, so it is safe in any text.
            local linked = type(row.character) == "string" and row.character ~= ""
            local who = tostring(linked and row.character or row.name or "")
            local key = linked and plan_key(who) or (who ~= "" and "|" .. who:lower() or "")
            if key ~= "" and not seen[key] then
                seen[key] = true
                local plain = {name = who, key = key, linked = linked, class = row.class or "", seat = row.seat or "",
                    group = valid_group(row.group) and row.group or nil, option = option.id, seq = row.seq or 0}
                plain.role = plan_role(plain, sources)
                rows[#rows + 1] = plain
            end
        end
    end
    table.sort(rows, function(a, b)
        if a.role ~= b.role then return PLAN_ORDER[a.role] < PLAN_ORDER[b.role] end
        if a.seq ~= b.seq then return a.seq < b.seq end
        return a.name < b.name
    end)
    return rows
end

-- The planned groups of one raid event. events: Calendar.events(). prefs: the saved settings of this PC (a table, or a
-- function that gives it); a local edit is prefs.planned_groups[event id] = {[row.key] = group}. raid_id: the
-- event to plan, or nil for the next one. opts: {now, sources} (the time, and the sources of RaidTools.role_of).
-- Gives nil when there is no raid event. Otherwise:
--   event, rows (all confirmed sign-ups), groups[1..8] (the rows of each group, 5 at most, in role order),
--   group_of[row.key] = group, overflow (rows that fit in no group), edited_locally.
-- A saved group (1 to 8) puts the player there. A player with none goes into the first group with room, in the order
-- tank, healer, melee, ranged. A group never mixes melee and ranged players that are placed by this fill.
function RaidTools.build_planned_groups(events, prefs, raid_id, opts)
    opts = opts or {}
    if type(prefs) == "function" then prefs = prefs() end
    -- Only a raid that can still be planned: a chosen raid that ended or was cancelled gives way to the next one.
    local open = RaidTools.planned_events(events, opts.now)
    local event
    if raid_id then
        for _, e in ipairs(open) do if e.id == raid_id then event = e end end
    end
    -- The default is the soonest guild raid. A member raid group is chosen on purpose, and is the default only when no guild raid is left.
    for _, e in ipairs(open) do if not event and not e.unofficial then event = e end end
    event = event or open[1]
    if not event then return nil end
    local rows = plan_rows(event, opts.sources or {})
    local edits = type(prefs) == "table" and type(prefs.planned_groups) == "table" and prefs.planned_groups[event.id] or nil
    if type(edits) ~= "table" then edits = {} end
    local plan = {event = event, rows = rows, groups = {}, group_of = {}, overflow = {}, edited_locally = false}
    for g = 1, RaidTools.GROUP_COUNT do plan.groups[g] = {} end
    local function place(row, g)
        local list = plan.groups[g]
        if #list >= RaidTools.GROUP_SIZE then return false end
        list[#list + 1] = row
        row.planned_group = g
        plan.group_of[row.key] = g
        return true
    end
    -- The local edits are placed first: a saved group of another sign-up must not take the room that an edit needs.
    local pending, rest = {}, {}
    for _, row in ipairs(rows) do
        if valid_group(edits[row.key]) and place(row, edits[row.key]) then
            plan.edited_locally = true
        else
            rest[#rest + 1] = row
        end
    end
    for _, row in ipairs(rest) do
        if not (valid_group(row.group) and place(row, row.group)) then pending[#pending + 1] = row end
    end
    local function holds(list, role) for _, m in ipairs(list) do if m.role == role then return true end end return false end
    for _, row in ipairs(pending) do
        local other = row.role == "melee" and "ranged" or (row.role == "ranged" and "melee" or nil)
        -- Each player starts at group 1: an earlier melee or ranged player must not close the groups below it.
        local g = 1
        while g <= RaidTools.GROUP_COUNT and (#plan.groups[g] >= RaidTools.GROUP_SIZE or (other and holds(plan.groups[g], other))) do
            g = g + 1
        end
        if g > RaidTools.GROUP_COUNT or not place(row, g) then plan.overflow[#plan.overflow + 1] = row end
    end
    for _, list in ipairs(plan.groups) do
        table.sort(list, function(a, b)
            if a.role ~= b.role then return PLAN_ORDER[a.role] < PLAN_ORDER[b.role] end
            if a.seq ~= b.seq then return a.seq < b.seq end
            return a.name < b.name
        end)
    end
    return plan
end

-- The new local plan after a click: swap two planned players (`other`), or move one to a group with room. Gives the full
-- map {[row.key] = group} to keep, or nil and "missing", "full" or "same" (the click changes nothing).
-- `name` and `other` are a row key or a game name.
function RaidTools.plan_edit(plan, name, other, group)
    local map = {}
    for key, g in pairs(plan and plan.group_of or {}) do map[key] = g end
    local key = map[name] and name or plan_key(name)
    if not map[key] then return nil, "missing" end
    if other then
        local other_key = map[other] and other or plan_key(other)
        if not map[other_key] then return nil, "missing" end
        if map[key] == map[other_key] then return nil, "same" end
        map[key], map[other_key] = map[other_key], map[key]
    else
        if not valid_group(group) then return nil, "missing" end
        if map[key] == group then return nil, "same" end
        if #plan.groups[group] >= RaidTools.GROUP_SIZE then return nil, "full" end
        map[key] = group
    end
    return map
end

-- Saved group layouts. A layout is {name, groups = {[plan key] = group 1..8}, at = time}. The list is newest first.
RaidTools.MAX_LAYOUTS, RaidTools.LAYOUT_NAME_MAX = 10, 24

-- A clean name: no "|" or control characters, no space at the ends, at most 24 characters. Gives "" for an empty name.
function RaidTools.layout_name(text)
    local name = tostring(text or ""):gsub("[|%c]", ""):gsub("^%s+", ""):gsub("%s+$", "")
    local count, cut = 0, #name
    for pos in name:gmatch("()[\1-\127\194-\244][\128-\191]*") do
        count = count + 1
        if count > RaidTools.LAYOUT_NAME_MAX then cut = pos - 1 break end
    end
    return (name:sub(1, cut):gsub("%s+$", ""))
end

-- A layout from the raid (a list of {name, subgroup}) or from a plan (it has group_of). Gives nil when nobody is in a group
-- or the name is empty.
function RaidTools.make_layout(name, source, at)
    name = RaidTools.layout_name(name)
    local groups = {}
    if type(source) == "table" and type(source.group_of) == "table" then
        for key, g in pairs(source.group_of) do if valid_group(g) then groups[key] = g end end
    else
        for _, m in ipairs(source or {}) do
            local key = plan_key(m.name)
            local g = m.subgroup or 1
            if key ~= "" and valid_group(g) then groups[key] = g end
        end
    end
    if name == "" or next(groups) == nil then return nil end
    return {name = name, groups = groups, at = at or 0}
end

-- Puts the layout first in the list. A layout with the same name (not case sensitive) is replaced. Gives true, or nil and
-- "full" when the list holds 10 other layouts.
function RaidTools.save_layout(list, layout)
    local same = layout.name:lower()
    for i, old in ipairs(list) do
        if old.name:lower() == same then table.remove(list, i) break end
    end
    if #list >= RaidTools.MAX_LAYOUTS then return nil, "full" end
    table.insert(list, 1, layout)
    return true
end

-- Takes the layout with this name out of the list. Gives true when there was one.
function RaidTools.delete_layout(list, name)
    local same = tostring(name):lower()
    for i, old in ipairs(list) do
        if old.name:lower() == same then table.remove(list, i) return true end
    end
    return false
end

-- The local plan edits of a layout: the sign-ups of the plan that the layout knows, each in its saved group. A group holds 5:
-- the others of a full group stay out and are placed by the fill. Gives the map {[row.key] = group} and how many it holds.
function RaidTools.layout_edits(plan, layout)
    local map, count, size = {}, 0, {}
    for _, row in ipairs(plan and plan.rows or {}) do
        local key = row.key
        local g = layout.groups[key]
        if valid_group(g) and (size[g] or 0) < RaidTools.GROUP_SIZE then
            map[key], size[g], count = g, (size[g] or 0) + 1, count + 1
        end
    end
    return map, count
end

-- The planned players as the raid members that buff_coverage and the group boxes read. subgroup = the planned group.
function RaidTools.planned_members(plan)
    local list = {}
    for g, rows in ipairs(plan and plan.groups or {}) do
        for _, row in ipairs(rows) do
            list[#list + 1] = {name = row.name, key = row.key, class = row.class ~= "" and row.class:upper() or nil, subgroup = g,
                signup_role = row.role == "melee" and "dps" or (row.role == "ranged" and "dps" or row.role)}
        end
    end
    return list
end

-- Mark each raid member that is not in the planned group (m.planned_group = the planned group). Gives how many.
function RaidTools.plan_diff(members, plan)
    local off = 0
    for _, m in ipairs(members or {}) do
        local g = plan and plan.group_of[plan_key(m.name)] or nil
        if g and m.subgroup and g ~= m.subgroup then
            m.planned_group = g
            off = off + 1
        else
            m.planned_group = nil
        end
    end
    return off
end

-- The moves that put the raid in the plan: {kind = "set", index, group, name} or {kind = "swap", index, other, name,
-- other_name}. A group with room takes a player with a set. A full group swaps: the player that is not where the plan
-- wants goes the other way. A player that is in the planned group never moves again, so the list always ends.
function RaidTools.layout_moves(members, plan)
    local seats, count = {}, {}
    for _, m in ipairs(members or {}) do
        local g = m.subgroup or 1
        seats[#seats + 1] = {index = m.index, name = m.name, group = g, want = plan and plan.group_of[plan_key(m.name)] or nil}
        count[g] = (count[g] or 0) + 1
    end
    local ops = {}
    -- A player that wants a full group with nobody to swap with is blocked: the others still move.
    for _ = 1, #seats * 3 do
        local open, full
        for _, s in ipairs(seats) do
            if s.want and s.want ~= s.group and not s.blocked then
                if (count[s.want] or 0) < RaidTools.GROUP_SIZE then open = s; break end
                full = full or s
            end
        end
        if open then
            ops[#ops + 1] = {kind = "set", index = open.index, group = open.want, name = open.name}
            count[open.group], count[open.want] = count[open.group] - 1, (count[open.want] or 0) + 1
            open.group = open.want
        elseif full then
            local partner
            for _, s in ipairs(seats) do
                if s ~= full and s.group == full.want and s.want ~= s.group then
                    if s.want == full.group then partner = s; break end
                    partner = partner or s
                end
            end
            if partner then
                ops[#ops + 1] = {kind = "swap", index = full.index, other = partner.index, name = full.name, other_name = partner.name}
                full.group, partner.group = partner.group, full.group
            else
                full.blocked = true
            end
        else
            break
        end
    end
    return ops
end

-- How many sign-ups have no linked character, so no invite and no move.
function RaidTools.unlinked_count(plan)
    local count = 0
    for _, row in ipairs(plan and plan.rows or {}) do if not row.linked then count = count + 1 end end
    return count
end

-- The confirmed sign-ups with a linked character that are not in the group yet (and are not you), for the Invite confirmed button.
-- members: the raid. party: the names of the other players of a party.
function RaidTools.plan_invites(plan, members, self_name, party)
    local here = {[plan_key(self_name)] = true}
    for _, m in ipairs(members or {}) do here[plan_key(m.name)] = true end
    for _, name in ipairs(party or {}) do here[plan_key(name)] = true end
    local names = {}
    for _, row in ipairs(plan and plan.rows or {}) do
        if row.linked and not here[row.key] and not row.name:find("[|%c]") then names[#names + 1] = row.name end
    end
    return names
end

-- The tooltip of a buff entry: a title and short lines. where is "raid" or "group".
function RaidTools.buff_tip(e, where, paladins)
    local b = e.buff
    local count = e.total == 0 and "No buff data yet." or (e.have .. "/" .. e.total .. " have it.")
    local from = #e.givers > 0 and ("From " .. RaidTools.name_list(e.givers) .. ".")
        or ("Needs " .. buff_needs(b) .. (where == "group" and " in this group." or "."))
    local lines = {b.effect, count .. " " .. from}
    if b.note then lines[#lines + 1] = b.note end
    if e.family and #e.family > 1 then
        local others = {}
        for _, member in ipairs(e.family) do
            if member ~= e then
                others[#others + 1] = (member.buff.name:gsub(" Totem$", "")) .. (member.state == "up" and " (up)" or "")
            end
        end
        lines[#lines + 1] = "Same slot: " .. table.concat(others, ", ") .. "."
    end
    if b.blessing and where == "raid" and (paladins or 0) > 0 then lines[#lines + 1] = "Paladins here: " .. paladins .. "." end
    return b.name, lines
end

-- The count of each state of a pull check, and the names to show. Names go to at most four in the text.
function RaidTools.readiness_summary(check, now_t, offline)
    local out = {ready = 0, fix = 0, none = 0, clock = check and check.clock or nil, missing = {}}
    if not check then return out end
    out.word = check.ready_check and "ready" or "pass"
    RaidTools.update_shown(check, now_t, offline)
    local by_name = {}
    for _, row in ipairs(check.rows or {}) do
        local shown = row.shown_state
        if shown == "ready" then out.ready = out.ready + 1
        elseif shown == "fix" then
            out.fix = out.fix + 1
            for _, name in ipairs(row.missing or {}) do
                local entry = by_name[name]
                if not entry then
                    entry = {name = name, count = 0, order = #out.missing + 1}
                    by_name[name] = entry
                    out.missing[#out.missing + 1] = entry
                end
                entry.count = entry.count + 1
            end
        else
            out.none = out.none + 1
        end
    end
    table.sort(out.missing, function(a, b)
        if a.count ~= b.count then return a.count > b.count end
        return a.order < b.order
    end)
    return out
end

-- "A, B, C, D and 3 more"
function RaidTools.name_list(names, max)
    max = max or 4
    local shown = {}
    for i = 1, math.min(#names, max) do shown[i] = names[i] end
    local text = table.concat(shown, ", ")
    if #names > max then text = text .. " and " .. (#names - max) .. " more" end
    return text
end

-- The readiness of the player, for the card of the Me view and the raider page. The state is Ready or Not ready.
-- Each line of the pull check is {ok, label, value}. The gear is one more line: gear.ok is false only for a problem,
-- and gear.warn is true for a warning that does not block.
function RaidTools.my_readiness(result, gear)
    if result == nil then
        -- The shown strategy is not on this PC: the gear is known, the rules are not.
        return {ok = false, unknown = true, title = "Strategy not on this PC", lines = {},
            gear = {ok = (gear and gear.fix or 0) == 0, label = "Gear", value = (gear and gear.fix or 0) > 0 and count_text(gear.fix, "problem", "problems") or "No problems"}}
    end
    local problems, warnings = gear and gear.fix or 0, gear and gear.look or 0
    local parts = {}
    if problems > 0 then parts[#parts + 1] = count_text(problems, "problem", "problems") end
    if warnings > 0 then parts[#parts + 1] = count_text(warnings, "warning", "warnings") end
    local lines, failed = {}, 0
    for _, line in ipairs(result.lines or {}) do
        lines[#lines + 1] = {ok = line.ok, label = line.label, value = line.value}
        if not line.ok then failed = failed + 1 end
    end
    local ok = failed == 0 and problems == 0
    return {ok = ok, title = ok and "Ready to pull" or "Not ready", lines = lines,
        gear = {ok = problems == 0, warn = problems == 0 and warnings > 0, label = "Gear", value = #parts > 0 and table.concat(parts, ", ") or "No problems"}}
end

local function plain_phase(name) return (tostring(name):match("^([^:]+)") or tostring(name)) end
local function has_player(text, player)
    if type(player) ~= "string" or player == "" then return false end
    local lower, want, from = text:lower(), player:lower(), 1
    while true do
        local first, last = lower:find(want, from, true)
        if not first then return false end
        local before, after = lower:sub(first - 1, first - 1), lower:sub(last + 1, last + 1)
        if not before:match("[%w_]") and not after:match("[%w_]") then return true end
        from = first + 1
    end
end

-- The lines of a strategy for one player: phase lines that name the player, and the cooldowns of the player.
function RaidTools.my_lines(item, player)
    local out = {}
    if type(item) ~= "table" then return out end
    for _, phase in ipairs(item.phases or {}) do
        for _, line in ipairs(phase.lines or {}) do
            if has_player(line, player) then out[#out + 1] = {phase = plain_phase(phase.name), text = line} end
        end
    end
    local next_free = true
    for _, cd in ipairs(item.cooldowns or {}) do
        if lower_key(cd.player) == lower_key(player) then
            out[#out + 1] = {when = cd.when, ability = cd.ability, next = next_free}
            next_free = false
        end
    end
    return out
end

-- The lines of a strategy for a role. roles is {[lower name] = role}.
function RaidTools.role_lines(item, role, roles)
    local out = {}
    if type(item) ~= "table" then return out end
    local ability_roles = {}
    for _, a in ipairs(RaidTools.ABILITIES) do if a.role then ability_roles[a.name:lower()] = a.role end end
    for _, phase in ipairs(item.phases or {}) do
        for _, line in ipairs(phase.lines or {}) do
            if Strategy.line_for_role(line, role, roles) then out[#out + 1] = {phase = plain_phase(phase.name), text = line} end
        end
    end
    for _, cd in ipairs(item.cooldowns or {}) do
        if Strategy.cooldown_for_role(cd, role, roles, ability_roles) then out[#out + 1] = {when = cd.when, ability = cd.ability, player = cd.player, next = false} end
    end
    return out
end

local HEALER_LOW = 30
-- The healer mana card. entries: {name, class, colored, pct, state = "ok" | "dead" | "offline"}.
-- The average counts the living healers and rounds to the nearest whole percent.
function RaidTools.healer_summary(entries, by_class)
    local alive, away = {}, {}
    for _, e in ipairs(entries) do
        if e.state == "ok" and type(e.pct) == "number" then alive[#alive + 1] = e else away[#away + 1] = e end
    end
    table.sort(alive, function(a, b) if a.pct ~= b.pct then return a.pct < b.pct end return a.name < b.name end)
    table.sort(away, function(a, b) return a.name < b.name end)
    local sum = 0
    for _, e in ipairs(alive) do sum = sum + e.pct end
    local rows = {}
    for _, e in ipairs(alive) do rows[#rows + 1] = e end
    for _, e in ipairs(away) do rows[#rows + 1] = e end
    return {rows = rows, alive = #alive, avg = #alive > 0 and math.floor(sum / #alive + 0.5) or nil,
        low = alive[1] and {name = alive[1].name, pct = alive[1].pct} or nil, by_class = by_class and true or false}
end
RaidTools.HEALER_LOW = HEALER_LOW

-- Cards. card = {key, title, target, right, lines, actions = {{key, label, primary, menu, disabled, tip}}}.
local function ready_icon(ok) return ok and RaidTools.READY_ICONS.ready or RaidTools.READY_ICONS.fix end
local CARD = {LINE = 20, HEAD = 28, PAD = 10, BUTTON = 28, BUTTON_TOP = 26, MIN = 68}

function RaidTools.card_height(card)
    if card.height then return card.height end
    local hero = card.hero_value and 24 or 0
    local buttons = #(card.actions or {})
    return math.max(CARD.HEAD + hero + CARD.LINE * #card.lines + CARD.PAD, CARD.BUTTON_TOP + CARD.BUTTON * buttons + CARD.PAD, CARD.MIN)
end

-- Each card has a pool of 7 font strings: up to 6 lines and the "+ N more." line.
local CARD_LINES, CHECK_LINES = 7, 12

-- card.foot is an optional last line. It stays below the "+ N more." line and is never cut.
local function compose(card)
    local lines = {}
    for i, line in ipairs(card.base) do lines[i] = line end
    if card.more and card.more.n > 0 then lines[#lines + 1] = muted(card.more.text(card.more.n)) end
    if card.foot then lines[#lines + 1] = card.foot end
    card.lines = lines
end

-- Cards stack with 8 px between them. The card with the most lines gives up its last line first, and
-- the "+ N more." line counts it. card.more = {n, text(n)} is set by the builder when it left lines out.
function RaidTools.layout_cards(cards, budget, line_capacity)
    for _, c in ipairs(cards) do
        c.base = {}
        for i, line in ipairs(c.lines) do c.base[i] = line end
        local room = (line_capacity or CARD_LINES) - (c.foot and 1 or 0)
        local limit = (c.more and c.more.n > 0) and room - 1 or room
        if #c.base > limit then
            local over = #c.base - (room - 1)
            for _ = 1, over do table.remove(c.base) end
            c.more = c.more or {n = 0, text = function(n) return "+ " .. n .. " more." end}
            c.more.n = c.more.n + over
        end
        compose(c)
    end
    local function total()
        local sum = 0
        for _, c in ipairs(cards) do sum = sum + RaidTools.card_height(c) end
        return sum + 8 * math.max(0, #cards - 1)
    end
    while total() > budget do
        local widest
        for _, c in ipairs(cards) do
            if #c.base > 2 and not c.height and (not widest or #c.lines > #widest.lines) then widest = c end
        end
        if not widest then break end
        table.remove(widest.base)
        widest.more = widest.more or {n = 0, text = function(n) return "+ " .. n .. " more." end}
        widest.more.n = widest.more.n + 1
        compose(widest)
    end
    return cards
end

-- Fallback icons for consumable rules when the item lookup gives nil. Not verified in game.
RaidTools.RULE_ICONS = {
    {match = "healthstone", icon = ICON_DIR .. "INV_Stone_04"},
    {match = "weapon buff", icon = ICON_DIR .. "INV_Potion_33"},
    {match = "flask", icon = ICON_DIR .. "INV_Potion_41"},
    {match = "protection potion", icon = ICON_DIR .. "INV_Potion_23"},
    {match = "potion", icon = ICON_DIR .. "INV_Potion_54"},
    {match = "elixir", icon = ICON_DIR .. "INV_Potion_32"},
    {match = "well fed", icon = ICON_DIR .. "INV_Misc_Food_15"},
    {match = "food", icon = ICON_DIR .. "INV_Misc_Food_15"},
}

-- Matches a buff rule against RaidTools.BUFFS: exact name or alias first, then contains.
local function match_buff(name)
    if type(name) ~= "string" then return nil end
    local want = name:lower():gsub("^%s+", ""):gsub("%s+$", "")
    if want == "" then return nil end
    for _, b in ipairs(RaidTools.BUFFS) do
        for _, a in ipairs(b.auras) do
            if a:lower() == want then return b end
        end
    end
    for _, b in ipairs(RaidTools.BUFFS) do
        for _, a in ipairs(b.auras) do
            if a:lower():find(want, 1, true) then return b end
        end
    end
    for _, b in ipairs(RaidTools.BUFFS) do
        for _, a in ipairs(b.auras) do
            if want:find(a:lower(), 1, true) then return b end
        end
    end
    return nil
end

-- Icon path for a pull check rule, or nil when none resolves.
function RaidTools.rule_icon(kind, name, lookup, loads)
    if type(name) ~= "string" or name == "" then return nil end
    if kind == "buff" then
        local b = match_buff(name)
        return b and b.icon or nil
    end
    if kind == "cons" then
        if type(lookup) == "function" then
            local icon = lookup(name)
            if icon and icon ~= "" and icon ~= ICON_DIR .. "INV_Misc_QuestionMark" then return icon end
        end
        local lower = name:lower()
        for _, e in ipairs(RaidTools.RULE_ICONS) do
            if lower:find(e.match, 1, true) then
                if not loads or loads(e.icon) then return e.icon end
                return nil
            end
        end
    end
    return nil
end

function RaidTools.check_summary(rules, rows, members, specs)
    rules = rules or {buffs = {}, consumables = {}, resistances = {}, durability = RaidTools.BASE_DURABILITY}
    rows = rows or {}
    members = members or {}
    local answered_rows = {}
    for _, r in ipairs(rows) do
        if r and r.state ~= "none" then answered_rows[#answered_rows + 1] = r end
    end
    local out = {answered = #answered_rows, items = {}, res = {}}
    local function add_item(kind, i, name, givers, needs)
        local idx = #out.items + 1
        local names, known = {}, 0
        for _, row in ipairs(answered_rows) do
            local value = row.items and row.items[idx]
            if value ~= nil then known = known + 1 end
            if value == false then names[#names + 1] = row.name end
        end
        out.items[idx] = {kind = kind, index = i, name = name, missing = #names, names = names,
            known = known, givers = givers, needs = needs}
    end
    for i, name in ipairs(rules.buffs or {}) do
        local b = match_buff(name)
        local givers, needs = nil, nil
        if b then
            givers = {}
            needs = buff_needs(b)
            for _, m in ipairs(members) do
                if buff_giver(m, b, specs) then givers[#givers + 1] = m.name end
            end
        end
        add_item("buff", i, name, givers, needs)
    end
    for i, name in ipairs(rules.consumables or {}) do
        add_item("cons", i, name)
    end
    for i, r in ipairs(rules.resistances or {}) do
        local school = r.school:sub(1, 1):upper() .. r.school:sub(2)
        local names, known = {}, 0
        for _, row in ipairs(answered_rows) do
            if row.res and row.res[i] then known = known + 1 end
            if row.res and row.res[i] and row.res[i].fail then names[#names + 1] = row.name end
        end
        out.res[i] = {kind = "res", index = i, school = school, min = r.min, name = school .. " resistance", missing = #names, names = names, known = known}
    end
    local dur_names, dur_known = {}, 0
    for _, row in ipairs(answered_rows) do
        if row.dur and row.dur ~= "--" then dur_known = dur_known + 1 end
        if row.dur_fail then dur_names[#dur_names + 1] = row.name end
    end
    out.dur = {kind = "dur", min = rules.durability or RaidTools.BASE_DURABILITY, name = "durability", missing = #dur_names, names = dur_names, known = dur_known}
    return out
end

-- Tooltip lines for a pull check column header. Each line is {text, tone}.
function RaidTools.header_tip(spec, summary, rules)
    if not spec or spec.key == "icon" then return nil end
    local answered = summary and summary.answered or 0
    local function add_result(lines, entry, item)
        local known = entry and (entry.known or answered) or 0
        if answered == 0 or known == 0 then
            lines[#lines + 1] = {text = "No answers yet.", tone = "muted"}
        elseif entry.missing > 0 then
            local verb = entry.missing == 1 and " is below it." or " are below it."
            if item then verb = entry.missing == 1 and " does not have it." or " do not have it." end
            lines[#lines + 1] = {text = entry.missing .. " of " .. count_text(known, "player", "players") .. verb, tone = "fail"}
            lines[#lines + 1] = {text = (item and "Missing: " or "Below: ") .. RaidTools.name_list(entry.names, 8), tone = "body"}
        else
            local verb = known == 1 and " passes." or " pass."
            if item then verb = known == 1 and " has it." or " have it." end
            lines[#lines + 1] = {text = (known == 1 and "1 player" or "All " .. known .. " players") .. verb, tone = "ok"}
        end
    end
    if spec.key == "name" then
        return "Player", {{text = "Click to sort.", tone = "muted"}}
    end
    if spec.kind == "buff" or spec.kind == "cons" then
        local item = summary and summary.items and summary.items[spec.item_index]
        local lines = {{text = spec.kind == "buff" and "Buff" or "Consumable", tone = "muted"}}
        add_result(lines, item, true)
        if spec.kind == "buff" and item and item.givers ~= nil then
            if #item.givers > 0 then
                lines[#lines + 1] = {text = RaidTools.name_list(item.givers, 4) .. " can give this.", tone = "body"}
            else
                lines[#lines + 1] = {text = "Nobody in the raid can give this. It needs " .. (item.needs or "a player") .. ".", tone = "body"}
            end
        elseif spec.kind == "cons" then
            lines[#lines + 1] = {text = "A buff with this name or the item in the bags passes.", tone = "body"}
        end
        lines[#lines + 1] = {text = "Click to sort.", tone = "muted"}
        return spec.rule, lines
    end
    if spec.key == "dur" then
        local min = (rules and rules.durability) or RaidTools.BASE_DURABILITY
        local dur = summary and summary.dur
        local lines = {{text = "Minimum: " .. min .. "%.", tone = "body"}}
        add_result(lines, dur)
        lines[#lines + 1] = {text = "Click to sort.", tone = "muted"}
        return "Durability", lines
    end
    if spec.key:match("^resist%d") then
        local r = rules and rules.resistances and rules.resistances[spec.index]
        local school = r and (r.school:sub(1, 1):upper() .. r.school:sub(2)) or spec.label
        local res = summary and summary.res and summary.res[spec.index]
        local lines = {{text = "Minimum: " .. (r and r.min or 0) .. ".", tone = "body"}}
        add_result(lines, res)
        lines[#lines + 1] = {text = "Click to sort.", tone = "muted"}
        return school .. " resistance", lines
    end
    if spec.key == "more" then
        local hidden = spec.hidden or {}
        local lines = {}
        for _, hitem in ipairs(hidden) do
            local item = summary and summary.items and summary.items[hitem.item_index]
            if answered == 0 or not item then
                lines[#lines + 1] = {text = hitem.rule, tone = "body"}
            else
                lines[#lines + 1] = {text = hitem.rule .. ": " .. item.missing .. " missing", tone = item.missing > 0 and "fail" or "muted"}
            end
        end
        return count_text(#hidden, "more rule", "more rules"), lines
    end
    return nil
end

local function weapon_text(kit)
    local hands = {}
    local function add(hand, minutes, stone)
        if minutes then hands[#hands + 1] = hand .. (stone and " " .. stone or "") .. " " .. minutes_text(minutes) .. " min" end
    end
    add("main hand", kit.main, kit.main_stone)
    add("off hand", kit.off, kit.off_stone)
    return #hands > 0 and table.concat(hands, ", ") or "none"
end

-- Tooltip lines for one pull check row: status, failed checks first, then passed checks.
function RaidTools.row_tip(r, warnings)
    if not r then return nil end
    local shown = r.shown_state or r.state
    local lines = {}
    if shown == "none" then
        lines[1] = {text = r.rc_note or r.shown_text or "No reply. The player may be offline. Their addon may be disabled or out of date.", tone = "muted"}
    elseif shown == "fix" then
        lines[#lines + 1] = {text = r.game_ready and "Clicked ready. Check the items below." or "Not ready", tone = "fail"}
        if r.rc_note then lines[#lines + 1] = {text = r.rc_note, tone = "body"} end
    else
        lines[#lines + 1] = {text = r.shown_text or "Ready", tone = "ok"}
    end
    if r.old and r.unscored and r.rc_note ~= r.unscored.note then
        lines[#lines + 1] = {text = r.unscored.note, tone = "warn"}
    end
    for _, entry in ipairs(r.tips or {}) do
        if type(entry) == "table" and not entry.ok then
            lines[#lines + 1] = {text = entry.text, tone = "fail"}
        end
    end
    for _, entry in ipairs(r.tips or {}) do
        if type(entry) == "table" and entry.ok then
            lines[#lines + 1] = {text = entry.text, tone = "muted"}
        elseif type(entry) == "string" then
            lines[#lines + 1] = {text = entry, tone = "body"}
        end
    end
    for _, warning in ipairs(warnings or {}) do
        lines[#lines + 1] = {text = warning .. " (optional)", tone = "warn"}
    end
    local kit = r.kit
    if kit then
        lines[#lines + 1] = {text = "Active effects", tone = "title"}
        lines[#lines + 1] = {text = "Flask: " .. (flask_name(kit) or (kit.flask and "yes" or "no")), tone = "body"}
        lines[#lines + 1] = {text = "Elixirs: " .. kit.elixirs, tone = "body"}
        lines[#lines + 1] = {text = "Food: " .. (kit.food and "yes" or "no"), tone = "body"}
        lines[#lines + 1] = {text = "Weapon buff: " .. weapon_text(kit), tone = "body"}
        if kit.sacrifice then lines[#lines + 1] = {text = "Demonic Sacrifice: active", tone = "body"} end
    end
    local version = kit and kit.version or r.addon and r.addon.version
    if version then lines[#lines + 1] = {text = "Addon " .. version, tone = "muted"} end
    return r.name, lines
end

local function night_date(item)
    return item and type(item.confirmed_at) == "string" and item.confirmed_at:match("^(%d%d%d%d%-%d%d%-%d%d)") or nil
end

local function boss_card(input)
    local card = {key = "boss", title = "Boss", target = "strategy", lines = {}, actions = {}, summary = true}
    local item = input.item
    if not item and input.has_strategies == false then
        card.lines = {"No strategies yet.", muted("Add one in #raid-strategies.")}
        card.summary = false
        return card
    end
    local disabled, tip = input.in_combat, input.in_combat and "Wait for combat to end." or nil
    if not item then
        card.summary = false
        card.lines = {"No boss selected.", muted("Choose a boss to show its strategy to the raid.")}
        card.actions = {{key = "choose_boss", label = "Choose a boss", primary = true, menu = true, disabled = disabled, tip = tip}}
        return card
    end
    local date = night_date(item)
    local sent = input.shown_at
    card.lines = {item.boss .. "  " .. muted(input.night_label or ""),
        (sent and (CODE.ok .. "Sent to the raid" .. (sent ~= "" and (" " .. sent) or "") .. "|r") or muted("Not sent to the raid yet")),
        muted(count_text(#(item.phases or {}), "phase", "phases") .. SEP .. count_text(#(item.cooldowns or {}), "cooldown", "cooldowns") .. SEP
            .. (item.edited and "Edited in raid, not confirmed" or (date and ("Confirmed " .. date) or "Not confirmed")))}
    card.actions = {
        {key = "show_boss", label = sent and "Send again" or "Send to the raid", primary = true, disabled = disabled, tip = tip},
        {key = "change_boss", label = "Change boss", menu = true, disabled = disabled, tip = tip},
    }
    return card
end

-- A row of two columns: left (icon and name, or the ability) and right (the values). All rows of a list use one font.
local function two_col(left, right) return {left = left, right = right} end

RaidTools.OLD_RESULT_TEXT = CODE.warn .. "This result is out of date. Run the pull check again.|r"

local FAIL = CODE.fail
local function readiness_card(input)
    local card = {key = "readiness", title = "Raid readiness", target = "checks", lines = {}, actions = {}, summary = true}
    if not input.in_raid and not input.demo then
        card.summary = false
        card.lines = {"Not in a raid.", muted("Join or start a raid group to run a pull check.")}
        return card
    end
    local R = RaidTools.READY_ICONS
    local extras = {}
    if (input.offline or 0) > 0 then extras[#extras + 1] = count_slot("Offline", input.offline) end
    if (input.bres_ready or 0) > 0 then extras[#extras + 1] = count_slot("Battle res", input.bres_ready) end
    if #extras > 0 then card.foot = fact_row(extras) end
    local block_key, block_text = RaidTools.check_block(input.check, input.now or 0, input.messages_blocked, input.old_result)
    local run = {key = "run_check", label = "Run pull check", primary = true, disabled = block_key ~= nil, tip = block_key ~= "running" and block_text or nil}
    if block_key == "running" then
        run.label = (input.now or 0) < input.check.ends and ("Checking... " .. math.max(1, math.ceil(input.check.ends - input.now)) .. " s") or "Ready check..."
    end
    card.actions = {run}
    if not input.check then
        card.lines = {R.none .. "  No pull check yet."}
        return card
    end
    if input.old_result then
        card.lines = {RaidTools.OLD_RESULT_TEXT}
        return card
    end
    local s = RaidTools.readiness_summary(input.check, input.now or 0, input.offline_names)
    card.right = fact("Last run", s.clock or "")
    card.hero_value = tostring(s.ready) .. "/" .. tostring(s.ready + s.fix + s.none)
    card.hero_label = s.word
    local word = s.word
    if s.fix == 0 and s.none == 0 and s.ready > 0 then
        card.lines[1] = R.ready .. " All " .. s.ready .. " " .. word
    else
        -- The icons say pass, not ready and no answer, so the time of the run has its place on the same line.
        local parts = {R.ready .. " " .. s.ready}
        if s.fix > 0 then parts[#parts + 1] = R.fix .. " " .. s.fix end
        if s.none > 0 then parts[#parts + 1] = R.none .. " " .. s.none end
        card.lines[1] = table.concat(parts, "  ")
    end
    -- The roster under the card shows each player, so the card names only the item that most players miss.
    local top = s.missing[1]
    if top then card.lines[#card.lines + 1] = muted("Most missing") .. "  " .. FAIL .. top.name .. "|r " .. top.count end
    return card
end

local function pull_card(input)
    local card = {key = "pull", title = "Last pull", target = "recap", lines = {}, actions = {}, summary = true}
    local list = input.pulls or {}
    local last = list[#list]
    if not last then
        card.summary = false
        card.lines = {muted("The recap starts by itself at the first boss pull.")}
        return card
    end
    local R = RaidTools.READY_ICONS
    local state = RaidTools.pull_state(last, input.live_id == last.id and 0 or nil)
    local icon = state == "kill" and R.ready or state == "wipe" and R.fix or R.none
    local what = state == "kill" and "Kill" or state == "wipe" and (last.boss_pct and ("Wipe at " .. last.boss_pct .. "%") or "Wipe") or "Live"
    card.lines[1] = icon .. " #" .. last.number .. " " .. last.boss .. "   " .. what .. "   "
        .. (last.duration and RaidTools.clock(last.duration) or "...")
    card.right = muted(last.clock or "")
    local signals = RaidTools.pull_signals(last, list)
    for i = 1, math.min(2, #signals) do card.lines[#card.lines + 1] = signals[i] end
    local pulls_n, kills = 0, 0
    for _, p in ipairs(list) do
        if not input.today or p.date == input.today then
            pulls_n = pulls_n + 1
            if p.result == "kill" then kills = kills + 1 end
        end
    end
    card.lines[#card.lines + 1] = fact_row({count_slot("Pulls", pulls_n), count_slot("Kills", kills)})
    return card
end

local function line_text(row, render)
    if row.when then
        return two_col(muted(row.when), (row.player and row.player .. "  " or "") .. row.ability .. (row.next and "  " .. CODE.warn .. "Next|r" or ""))
    end
    return two_col(muted(row.phase), render and render(row.text) or row.text)
end

-- A card of the lines of the shown strategy for one view.
local FILTER_NAMES = {tank = "Tank lines", healer = "Healer lines", me = "My lines"}
local LINES_EMPTY = {tank = "No tank lines for this boss.", healer = "No healer lines for this boss.", me = "No lines name you for this boss."}
RaidTools.VIEW_FILTERS = {tank = "tank", healer = "healer", me = "mine"}
local function lines_card(input)
    local view = input.view
    local card = {key = "lines", title = FILTER_NAMES[view], target = "strategy", lines = {}, actions = {}}
    local item = input.item
    if not item then
        -- The lead has the button, so the sentence does not send the lead to somebody else.
        card.lines = {muted(input.lead and "No boss selected." or "No boss selected. A raid lead chooses the boss.")}
        if input.lead then card.actions = {{key = "choose_boss", label = "Choose a boss", primary = true, menu = true}} end
        return card
    end
    card.title = card.title .. SEP .. item.boss
    local rows = input.lines or {}
    if #rows == 0 then
        card.lines = {muted(LINES_EMPTY[view])}
        return card
    end
    for i, row in ipairs(rows) do card.lines[i] = line_text(row, input.render) end
    card.actions = {{key = "show_screen", label = "Show on my screen", filter = RaidTools.VIEW_FILTERS[view],
        tip = "Opens the Strategy window with the filter " .. FILTER_NAMES[view] .. "."}}
    return card
end

-- The pull check row of each player by name, when the last result is not old. Else nothing: no mark.
local function last_check_rows(input)
    local by_name = {}
    if input.check and not input.old_result then
        for _, r in ipairs(input.check.rows or {}) do by_name[r.name] = r end
    end
    return by_name
end

-- The icon and the first problem of a player in a role list. Ready, or no row: the role icon stays, and there is no text.
local function check_mark(row, role_icon)
    local shown = row and (row.shown_state or row.state)
    if not row or shown == "ready" then return role_icon end
    if shown == "none" then return RaidTools.READY_ICONS.none end
    if row.game_ready == false then return RaidTools.READY_ICONS.fix, FAIL .. "Not ready|r" end
    local list = row.problems or row.missing or {}
    return RaidTools.READY_ICONS.fix, FAIL .. (list[1] or "Not ready") .. (#list > 1 and (" +" .. (#list - 1)) or "") .. "|r"
end

-- The players of the Tanks and Healers views, in groups of rows:
-- {title, right, target, cols, empty, rows = {{name, away, mark, problem, main_tank, pct, low, cds, check}}}.
-- A cooldown is {key, state = "ready" | "active" | "cooldown", text}.
RaidTools.PEOPLE = {HEAD = 32, ROW = 24, MAX = 9}
local AWAY = {dead = "Dead", offline = "Offline"}
local function people_group(input, list, role, group)
    local checked, rows = last_check_rows(input), {}
    for i = 1, math.min(#list, RaidTools.PEOPLE.MAX) do
        local e = list[i]
        local row = {name = e.colored or e.name, away = AWAY[e.state], main_tank = e.main_tank, cds = e.cds or {}, mark = role and RaidTools.role_icon(role, 14) or ""}
        if row.away then row.name, row.cds = muted(e.name), {}
        else
            row.check = checked[e.name]
            row.mark, row.problem = check_mark(row.check, row.mark)
            row.pct, row.low = e.pct, e.pct and e.pct < RaidTools.HEALER_LOW or false
        end
        rows[i] = row
    end
    group.rows = rows
    if #list > #rows then group.right = (group.right and group.right .. SEP or "") .. "+ " .. (#list - #rows) .. " more" end
    return group
end

function RaidTools.role_people(input)
    if input.view == "tank" then
        local tanks = input.tanks or {}
        return {people_group(input, tanks, "tank", {title = "Tanks", target = input.lead and "groups" or nil, empty = #tanks == 0 and "No tanks assigned. A raid lead can assign tanks in Groups." or nil})}
    elseif input.view == "healer" then
        local h = input.healers or {}
        local rows = h.rows or {}
        local empty = not input.in_raid and not input.demo and "No healer mana to show. You are not in a raid."
            or #rows == 0 and "No healers assigned. A raid lead can assign healers in Groups." or nil
        local groups = {people_group(input, empty and {} or rows, "healer", {title = "Healer mana" .. (h.by_class and " (by class)" or ""), empty = empty,
            right = not empty and (h.avg and ("Average " .. h.avg .. "%") or "No healer is alive") or nil})}
        if not empty and #(h.helpers or {}) > 0 then groups[2] = people_group(input, h.helpers, nil, {title = "Cooldowns", cols = 2}) end
        return groups
    end
    return {}
end

function RaidTools.people_height(groups)
    local P, sum = RaidTools.PEOPLE, 0
    for _, g in ipairs(groups) do sum = sum + P.HEAD + P.ROW * math.max(1, math.ceil(#g.rows / (g.cols or 1))) + 8 end
    return sum
end

-- The lines of the readiness of the player, for the card of the Me view and the page of a raider: the state,
-- the failed checks (3 at most), the gear, then the passed checks. Returns the line of the gear. The Me card adds
-- more_hint (" Open Checks.") to its "+ N more." line, because that line leads to the page of the checks.
local function mine_rows(card, mine, more_hint)
    local function row(ok, label, value, color)
        return two_col(ready_icon(ok) .. " " .. label:gsub("^Power Word: ", ""), value ~= "" and ((color or "") .. value .. (color and "|r" or "")) or "")
    end
    card.lines[1] = (mine.unknown and RaidTools.READY_ICONS.none or ready_icon(mine.ok)) .. "  " .. mine.title
    local failed, passed = {}, {}
    for _, line in ipairs(mine.lines) do table.insert(line.ok and passed or failed, line) end
    for i = 1, math.min(#failed, 3) do card.lines[#card.lines + 1] = row(false, failed[i].label, failed[i].value, FAIL) end
    local gear = mine.gear
    card.lines[#card.lines + 1] = row(gear.ok, gear.label, gear.value, (not gear.ok and FAIL) or (gear.warn and CODE.warn) or nil)
    local gear_line = #card.lines
    if mine.kit then
        local k = mine.kit
        -- No value means that the effect is absent. These effects are optional, so absent is not a warning.
        local function info(label, value)
            card.lines[#card.lines + 1] = value and row(true, label, value, CODE.ink)
                or two_col(RaidTools.READY_ICONS.none .. " " .. label, muted("None"))
        end
        local weapon = weapon_text(k)
        info("Flask", k.flask and "Yes" or k.elixirs > 0 and k.elixirs .. " elixirs" or nil)
        info("Food", k.food and "Yes" or nil)
        info("Weapon buff", weapon ~= "none" and weapon:gsub("^%l", string.upper) or nil)
        if k.sacrifice then info("Demonic Sacrifice", "Active") end
    end
    for _, line in ipairs(passed) do card.lines[#card.lines + 1] = row(true, line.label, line.value) end
    card.more = {n = math.max(0, #failed - 3), text = function(n) return "+ " .. n .. " more." .. (more_hint or "") end}
    return gear_line
end

local function me_card(input)
    local card = {key = "me", title = "My readiness", target = "checks", lines = {}, actions = {{key = "my_gear", label = "My gear"}}, summary = true}
    mine_rows(card, input.mine, " Open Checks.")
    return card
end

-- The members by group for the roster of the Overview. `check` is the last pull check, or nil.
function RaidTools.roster_groups(members, sources, check, now, colored)
    local found = {}
    if check then
        local rows = RaidTools.problem_list(check, now, true).rows
        for i = 1, #rows do
            local entry = rows[i]
            found[entry.data.name] = entry
        end
    end
    local by_number, groups = {}, {}
    local status_keys = RTC.roster_status_keys
    for i = 1, #members do
        local m = members[i]
        local number = m.subgroup or 1
        local group = by_number[number]
        if not group then
            group = {number = number}
            by_number[number], groups[#groups + 1] = group, group
        end
        local entry, role = found[m.name], RaidTools.role_of(m, sources)
        group[#group + 1] = {name = colored(m.name, m.class), raw_name = m.name, class = m.class, role = role,
            offline = m.online == false, row = entry and entry.data, warnings = entry and entry.warnings,
            status_key = entry and status_keys[entry.group] or nil,
            icon = entry and RaidTools.GROUP_ICONS[entry.group] or role and role ~= "dps" and RaidTools.role_icon(role, 14) or ""}
    end
    table.sort(groups, RTC.cmp_group_number)
    return groups
end

RaidTools.RAID_CARD_H = 118
RaidTools.OVERVIEW = {TOP = 32, COL = 278, GAP = 8, W = 564, END = 564, TILE_H = 54, TILES = 6, TILES_TOTEMS = 4}
-- The cards of a view, and for the Tanks, Healers and Me views the place of each part from the top of the page: card.rect,
-- parts.people (y), parts.gear (y and the number of tiles) and parts.pulls (y).
function RaidTools.overview_cards(input)
    if input.view == nil or input.view == "raid" then
        -- The cards of the Raid view stand around the roster, so each one is short.
        local cards = {boss_card(input), readiness_card(input), pull_card(input)}
        for _, card in ipairs(cards) do RaidTools.layout_cards({card}, RaidTools.RAID_CARD_H, 26) end
        return cards, {}
    end
    local O, parts = RaidTools.OVERVIEW, {}
    local lines, pull = lines_card(input), pull_card(input)
    RaidTools.layout_cards({pull}, RaidTools.RAID_CARD_H, 26)
    local right, y = O.COL + O.GAP, O.TOP
    if input.view == "me" then
        if input.welcome then
            parts.welcome = {y = y, h = 96}
            y = y + 96 + O.GAP
        end
        local me = me_card(input)
        RaidTools.layout_cards({me}, 188, 26)
        local h = math.max(RaidTools.card_height(me), RaidTools.card_height(pull))
        me.rect, pull.rect = {x = 0, y = y, w = O.COL, h = h}, {x = right, y = y, w = O.COL, h = h}
        y = y + h + O.GAP
        local tiles = math.min(input.gear_problems or 0, (input.below or input.welcome) and O.TILES_TOTEMS or O.TILES)
        if tiles > 0 then
            parts.gear = {y = y, tiles = tiles}
            y = y + RaidTools.PEOPLE.HEAD + math.ceil(tiles / 2) * O.TILE_H + O.GAP
        end
        RaidTools.layout_cards({lines}, math.max(64, O.END - y - (input.below or 0)), 26)
        lines.rect = {x = 0, y = y, w = O.W, h = RaidTools.card_height(lines)}
        parts.below = y + lines.rect.h + O.GAP
        return {me, pull, lines}, parts
    end
    parts.groups = RaidTools.role_people(input)
    parts.people, y = y, y + RaidTools.people_height(parts.groups)
    -- The last pull gives its place to the lines of the boss when a long list of players leaves too little.
    local pulls_fit = O.END - y >= 108 + O.GAP + RaidTools.RAID_CARD_H
    RaidTools.layout_cards({lines}, O.END - y - (pulls_fit and O.GAP + RaidTools.RAID_CARD_H or 0), 26)
    lines.rect = {x = 0, y = y, w = O.W, h = RaidTools.card_height(lines)}
    if not pulls_fit then return {lines}, parts end
    y = y + lines.rect.h + O.GAP
    pull.rect, parts.pulls = {x = 0, y = y, w = O.COL, h = RaidTools.RAID_CARD_H}, y
    return {lines, pull}, parts
end

-- The cards of the page of a raider in Checks: the readiness now, then the lines of the player.
function RaidTools.checks_cards(input)
    local first = {key = "ready_now", title = "My readiness", right = (input.item and input.item.boss or "Basic check") .. ((input.clock or "") ~= "" and (SEP .. input.clock) or ""),
        lines = {}, actions = {}, summary = true}
    -- The My gear tab is the 80 px above this card, so the gear line opens it: no second button for the same page.
    first.link = {line = mine_rows(first, input.mine), key = "my_gear", tip = "Open My gear"}
    if type(input.lead_check) == "string" and input.lead_check ~= "" then first.foot = muted(input.lead_check) end
    local second = {key = "your_lines", title = "My lines" .. (input.item and (SEP .. input.item.boss) or ""), lines = {}, actions = {}}
    if not input.item then
        second.lines = {muted("No boss selected. A raid lead chooses the boss.")}
        if input.strategy_on and input.has_strategies then second.actions = {{key = "open_strategy", label = "Read the strategy"}} end
    else
        local rows = input.lines or {}
        if #rows == 0 then second.lines = {muted("No lines name you for this boss.")}
        else
            for i = 1, math.min(#rows, 4) do second.lines[i] = line_text(rows[i], input.render) end
            if #rows > 4 then second.more = {n = #rows - 4, text = function(n) return "+ " .. n .. " more." end} end
        end
        if input.strategy_on then second.actions = {{key = "open_strategy", label = "Open strategy"}} end
    end
    return RaidTools.layout_cards({first, second}, input.budget or 456, CHECK_LINES)
end

-- The empty state of the Recap page: one card of 84 px.
function RaidTools.recap_empty_card(input)
    local card = {key = "recap_empty", title = "No pulls yet tonight", height = 84, lines = {"The recap starts by itself at the first boss pull.",
        muted("It saves each pull on this PC.")}, actions = {}}
    if input.offer_auto_log then
        card.actions[#card.actions + 1] = {
            key = "enable_auto_log",
            label = "Auto-log",
            primary = true,
            tip = "Turns on the combat log in raid zones, so the fight recap is complete.",
        }
    end
    if input.lead then
        card.actions[#card.actions + 1] = {key = "choose_boss", label = "Choose a boss", primary = #card.actions == 0, menu = true}
    elseif input.strategy_on and input.has_strategies then
        card.actions[#card.actions + 1] = {key = "open_strategy", label = "Read the strategy"}
    end
    if input.can_demo and #card.actions < 2 then
        card.actions[#card.actions + 1] = {key = "demo_recap", label = "Preview sample recap", primary = #card.actions == 0}
    end
    return RaidTools.layout_cards({card}, card.height)[1]
end

function RaidTools.prune_unlogged_pulls(api, list)
    if type(list) ~= "table" then return end
    local recap_data = type(api) == "table" and api.TigerQuartermasterRecapData or nil
    for i = #list, 1, -1 do
        local p = list[i]
        if type(p) == "table" and p.log_on == false and not RaidTools.match_recap(p, recap_data) then
            table.remove(list, i)
        end
    end
end

----------------------------------------------------------------------------------------------
-- Frames
----------------------------------------------------------------------------------------------

local function kit() return type(ns) == "table" and ns.UI and ns.UI.kit or nil end

local POINTS = {CENTER = true, TOP = true, BOTTOM = true, LEFT = true, RIGHT = true,
    TOPLEFT = true, TOPRIGHT = true, BOTTOMLEFT = true, BOTTOMRIGHT = true}
-- The first place of each moved frame. The Lead bar sits at the top of the screen, where the standard
-- interface is empty and no action bar draws over it. The Timers frame is below the Lead bar.
RaidTools.DEFAULT_POINTS = {lead_bar = {"TOP", 0, -96}, timers = {"TOP", 0, -176}}
-- The first heights of the two notices above the bottom right. A notice is 34 px high, and its name stands 3 px above it in a 12 px line,
-- so the Last pull notice has to sit 8 px above the name of the Pull check notice.
RaidTools.NOTICE_Y = {check = 160, pull = 218}
local function apply_saved_point(api, frame, saved, default_point, dx, dy)
    Client.method(frame, "ClearAllPoints")
    if not saved and frame.tq_dock then
        Client.method(frame, "SetPoint", "TOPLEFT", frame.tq_dock, "TOPRIGHT", 12, 0)
        return
    end
    local point = type(saved) == "table" and POINTS[saved.point] and saved.point or default_point
    local rel = type(saved) == "table" and POINTS[saved.rel] and saved.rel or point
    local x = type(saved) == "table" and tonumber(saved.x) or dx
    local y = type(saved) == "table" and tonumber(saved.y) or dy
    Client.method(frame, "SetPoint", point, api.UIParent, rel, x, y)
end

local function save_point(frame, prefs, key)
    local point, _, rel, x, y = Client.method(frame, "GetPoint")
    if not point then return end
    prefs[key] = {point = point, rel = rel, x = Client.snap_pixel(frame, x or 0), y = Client.snap_pixel(frame, y or 0)}
end

----------------------------------------------------------------------------------------------
-- Edit mode: sparse grid, panel plates with coordinates, alignment guides, and arrow-key nudge.
----------------------------------------------------------------------------------------------

RaidTools.GRID_SIZES = {8, 16, 32}
local EDIT = {
    on = false, combat = false, movers = {}, demo_unlocked = {}, selected = nil, guides = nil,
    HUD_LOCK_LIST = {"timers_frame", "cooldowns_frame", "my_totems_frame", "lead_bar_frame"},
    HUD_LOCK_KEYS = {timers_frame = true, cooldowns_frame = true, my_totems_frame = true, lead_bar_frame = true},
}
local function combat_locked(api)
    return EDIT.combat == true or Client.in_combat(api)
end
function EDIT.key_unlocked(key, prefs_fn, demo_fn, default_unlocked)
    if demo_fn and demo_fn() and EDIT.demo_unlocked[key] ~= nil then
        return EDIT.demo_unlocked[key] == true
    end
    local locks = prefs_fn().frame_unlocked
    if type(locks) == "table" and locks[key] ~= nil then
        return locks[key] == true
    end
    return default_unlocked == true
end
function EDIT.set_key_unlocked(key, prefs_fn, demo_fn, is_unlocked)
    if demo_fn and demo_fn() then
        EDIT.demo_unlocked[key] = is_unlocked == true
    else
        local p = prefs_fn()
        if type(p.frame_unlocked) ~= "table" then p.frame_unlocked = {} end
        p.frame_unlocked[key] = is_unlocked == true
    end
end
local function edit_prefs(prefs)
    if type(prefs.edit_mode) ~= "table" then prefs.edit_mode = {grid = 16, snap = true} end
    local e = prefs.edit_mode
    local ok = false
    for _, g in ipairs(RaidTools.GRID_SIZES) do if e.grid == g then ok = true end end
    if not ok then e.grid = 16 end
    if e.snap == nil then e.snap = true end
    return e
end

-- The top left corner goes to the nearest grid point. The grid starts at the screen center.
function RaidTools.snap_offset(value, grid)
    return math.floor(value / grid + 0.5) * grid
end

local function horizontal_anchor(point)
    return point:find("LEFT") and 0 or point:find("RIGHT") and 1 or 0.5
end

-- The grid starts at the screen center in UIParent units.
local function snap_frame(api, frame, grid, handle)
    local parent = api.UIParent
    local pw, ph = Client.method(parent, "GetWidth"), Client.method(parent, "GetHeight")
    local left, top = Client.method(frame, "GetLeft"), Client.method(frame, "GetTop")
    if not (pw and ph and left and top) then return end
    local scale = Client.method(frame, "GetScale") or 1
    local x = RaidTools.snap_offset(left * scale - pw / 2, grid) / scale
    local y = RaidTools.snap_offset(top * scale - ph / 2, grid) / scale
    if handle then x = x + horizontal_anchor(handle) * Client.method(frame, "GetWidth") end
    Client.method(frame, "ClearAllPoints")
    Client.method(frame, "SetPoint", handle or "TOPLEFT", parent, "CENTER", x, y)
end

local function update_plate_coords(m)
    if not m or not m.coords or not m.frame then return end
    local _, _, _, x, y = Client.method(m.moving_plate or m.frame, "GetPoint")
    if type(x) == "number" and type(y) == "number" then
        Client.method(m.coords, "SetText", string.format("%d, %d", math.floor(x + 0.5), math.floor(y + 0.5)))
    end
end

local function hide_align_guides()
    if not EDIT.guides then return end
    if EDIT.guides.v then Client.method(EDIT.guides.v, "Hide") end
    if EDIT.guides.h then Client.method(EDIT.guides.h, "Hide") end
end

local ALIGN_A, ALIGN_B = {}, {}

local function update_align_guides(api, active_m)
    if not EDIT.guides or not active_m or not active_m.frame then hide_align_guides(); return end
    local l1, t1 = Client.method(active_m.frame, "GetLeft"), Client.method(active_m.frame, "GetTop")
    local w1, h1 = Client.method(active_m.frame, "GetWidth"), Client.method(active_m.frame, "GetHeight")
    if not (l1 and t1 and w1 and h1) then hide_align_guides(); return end
    local r1, b1, cx1, cy1 = l1 + w1, t1 - h1, l1 + w1 / 2, t1 - h1 / 2
    local best_x, best_y
    for _, other in ipairs(EDIT.movers) do
        if other ~= active_m and other.frame and Client.method(other.frame, "IsShown") then
            local l2, t2 = Client.method(other.frame, "GetLeft"), Client.method(other.frame, "GetTop")
            local w2, h2 = Client.method(other.frame, "GetWidth"), Client.method(other.frame, "GetHeight")
            if l2 and t2 and w2 and h2 then
                local r2, b2, cx2, cy2 = l2 + w2, t2 - h2, l2 + w2 / 2, t2 - h2 / 2
                ALIGN_A[1], ALIGN_A[2], ALIGN_A[3] = l1, cx1, r1
                ALIGN_B[1], ALIGN_B[2], ALIGN_B[3] = l2, cx2, r2
                for i = 1, 3 do
                    for j = 1, 3 do
                        if math.abs(ALIGN_A[i] - ALIGN_B[j]) <= 2 then best_x = ALIGN_B[j]; break end
                    end
                    if best_x then break end
                end
                ALIGN_A[1], ALIGN_A[2], ALIGN_A[3] = t1, cy1, b1
                ALIGN_B[1], ALIGN_B[2], ALIGN_B[3] = t2, cy2, b2
                for i = 1, 3 do
                    for j = 1, 3 do
                        if math.abs(ALIGN_A[i] - ALIGN_B[j]) <= 2 then best_y = ALIGN_B[j]; break end
                    end
                    if best_y then break end
                end
            end
        end
    end
    local pw, ph = Client.method(api.UIParent, "GetWidth") or 0, Client.method(api.UIParent, "GetHeight") or 0
    if best_x and EDIT.guides.v then
        Client.method(EDIT.guides.v, "ClearAllPoints")
        Client.method(EDIT.guides.v, "SetPoint", "TOPLEFT", api.UIParent, "BOTTOMLEFT", best_x, ph)
        Client.method(EDIT.guides.v, "SetPoint", "BOTTOMLEFT", api.UIParent, "BOTTOMLEFT", best_x, 0)
        Client.method(EDIT.guides.v, "Show")
    elseif EDIT.guides.v then
        Client.method(EDIT.guides.v, "Hide")
    end
    if best_y and EDIT.guides.h then
        Client.method(EDIT.guides.h, "ClearAllPoints")
        Client.method(EDIT.guides.h, "SetPoint", "BOTTOMLEFT", api.UIParent, "BOTTOMLEFT", 0, best_y)
        Client.method(EDIT.guides.h, "SetPoint", "BOTTOMRIGHT", api.UIParent, "BOTTOMLEFT", pw, best_y)
        Client.method(EDIT.guides.h, "Show")
    elseif EDIT.guides.h then
        Client.method(EDIT.guides.h, "Hide")
    end
end

local function paint_mover_plate(m)
    local K = kit()
    if not m or not m.plate_border or not K then return end
    local hot = m == EDIT.selected or m.plate_hovered or m.plate_dragging
    K.set_border_color(m.plate_border, unpack(hot and C.brand or C.controlEdge))
    if m.coords then
        local show_coords = m == EDIT.selected or m.plate_dragging
        Client.method(m.coords, show_coords and "Show" or "Hide")
        if show_coords then update_plate_coords(m) end
    end
end

local function select_mover(m)
    local prev = EDIT.selected
    EDIT.selected = m
    if prev and prev ~= m then paint_mover_plate(prev) end
    if m then paint_mover_plate(m) end
end

local function nudge_mover(api, key)
    if not EDIT.on or combat_locked(api) then return false end
    local m = EDIT.selected
    if not m or not m.frame then return false end
    local dx, dy = 0, 0
    if key == "LEFT" then dx = -1
    elseif key == "RIGHT" then dx = 1
    elseif key == "UP" then dy = 1
    elseif key == "DOWN" then dy = -1
    else return false end
    local step = Client.shift_down(api) and edit_prefs(m.prefs()).grid or Client.px(m.frame, 1)
    local point, rel_to, rel, x, y = Client.method(m.frame, "GetPoint")
    point = point or m.point or "CENTER"
    rel = rel or point
    local nx = (x or 0) + dx * step
    local ny = (y or 0) + dy * step
    Client.method(m.frame, "ClearAllPoints")
    Client.method(m.frame, "SetPoint", point, rel_to or api.UIParent, rel, nx, ny)
    if m.demo and m.demo() then
        m.demo_moved = true
    else
        save_point(m.frame, m.prefs(), m.key)
    end
    update_plate_coords(m)
    return true
end

local function anchor_plate(m, plate)
    Client.method(plate, "ClearAllPoints")
    if m.handle then Client.method(plate, "SetPoint", m.handle, m.frame, m.handle, 0, 0)
    else Client.method(plate, "SetAllPoints", m.frame) end
end

local function stop_moving(api, m)
    local plate = m.moving_plate
    Client.method(plate or m.frame, "StopMovingOrSizing")
    if not plate then return end
    m.moving_plate = nil
    local point, relative, rel, x, y = Client.method(plate, "GetPoint")
    if point and relative ~= m.frame then
        local handle = m.handle or "TOPLEFT"
        local plate_scale = Client.method(plate, "GetEffectiveScale") or Client.method(plate, "GetScale") or 1
        local frame_scale = Client.method(m.frame, "GetEffectiveScale") or Client.method(m.frame, "GetScale") or 1
        local ratio = plate_scale / frame_scale
        local left, top = Client.method(plate, "GetLeft"), Client.method(plate, "GetTop")
        local width = m.handle and Client.method(plate, "GetWidth") or Client.method(m.frame, "GetWidth") / ratio
        if left and top then
            rel, x, y = "BOTTOMLEFT", left, top
        else
            -- The client can choose a different anchor when the drag stops.
            local height = m.handle and Client.method(plate, "GetHeight") or Client.method(m.frame, "GetHeight") / ratio
            x = x - horizontal_anchor(point) * width
            y = y + (point:find("TOP") and 0 or point:find("BOTTOM") and height or height / 2)
        end
        x = x + horizontal_anchor(handle) * width
        Client.method(m.frame, "ClearAllPoints")
        Client.method(m.frame, "SetPoint", handle, api.UIParent, rel, x * ratio, y * ratio)
    end
    anchor_plate(m, plate)
end

local function finish_drag(api, m)
    stop_moving(api, m)
    local prefs = m.prefs()
    local e = edit_prefs(prefs)
    if EDIT.on and e.snap and not Client.shift_down(api) then snap_frame(api, m.frame, e.grid, m.handle) end
    if m.demo and m.demo() then
        m.demo_moved = true
    elseif m.on_save then
        m.on_save()
    else
        save_point(m.frame, prefs, m.key)
    end
end

local function defer_combat_drag(mover)
    mover.dragging = false
    mover.plate_dragging = false
    if mover.frame and mover.frame.qmRoot then mover.frame.qmRoot.dragging = nil end
    mover.pending_stop = true
    if mover.demo and mover.demo() then
        mover.demo_moved = true
    else
        mover.pending_save = true
    end
end

local function flush_pending_combat_moves(api)
    if Client.in_combat(api) then return false end
    EDIT.combat = false
    for _, mover in ipairs(EDIT.movers) do
        if mover.pending_stop then
            Client.method(mover.frame, "StopMovingOrSizing")
            mover.pending_stop = nil
            mover.dragging = false
            mover.plate_dragging = false
            if mover.frame and mover.frame.qmRoot then mover.frame.qmRoot.dragging = nil end
        end
        if mover.pending_restore then
            apply_saved_point(api, mover.frame, mover.prefs()[mover.key], mover.point, mover.x, mover.y)
            mover.demo_moved = nil
            mover.pending_restore = nil
            mover.pending_save = nil
        elseif mover.pending_save then
            if mover.on_save then mover.on_save() else save_point(mover.frame, mover.prefs(), mover.key) end
            mover.pending_save = nil
        end
    end
    return true
end

-- Build a mover plate lazily on UIParent so it never becomes a child of a protected frame or allocates at login.
local function ensure_mover_plate(api, m)
    if m.plate then return m.plate end
    local K = kit()
    if not m.frame or not K then return nil end
    local plate = Client.create_frame(api, "Frame", nil, api.UIParent)
    if not plate then return nil end
    -- Claim and Loot Master use the same default position. Keep both handles in reach.
    m.handle = ({claim_frame = "TOPLEFT", loot_master_frame = "TOPRIGHT", chain_offer_frame = "TOP"})[m.key]
    if m.handle then Client.method(plate, "SetSize", 104, 28) end
    if m.loot then Client.method(plate, "SetMovable", true) end
    anchor_plate(m, plate)
    -- Above the hub and the other frames, so the name and the drag area are never hidden.
    Client.method(plate, "SetFrameStrata", "FULLSCREEN_DIALOG")
    Client.method(plate, "SetFrameLevel", (Client.method(m.frame, "GetFrameLevel") or 1) + 30)
    local tint = Client.safe_color_texture(plate, "BACKGROUND", Client.channels(C.panel, 0.85))
    Client.method(tint, "SetAllPoints", plate)
    local plate_border = K.add_border(plate, unpack(C.controlEdge))
    local name = K.make_font(api, plate, "GameFontNormal", "LEFT")
    Client.apply_font(name, K.tokens.type.section)
    Client.method(name, "SetPoint", "TOPLEFT", plate, "TOPLEFT", 8, -6)
    Client.safe_text_color(name, unpack(C.ink))
    Client.method(name, "SetText", m.label)
    local coords = K.make_font(api, plate, "GameFontHighlightSmall", "CENTER")
    Client.apply_font(coords, K.tokens.type.small)
    Client.method(coords, "SetPoint", "TOP", plate, "BOTTOM", 0, -2)
    Client.safe_text_color(coords, unpack(C.dim))
    Client.method(coords, "Hide")
    Client.method(plate, "EnableMouse", true)
    Client.method(plate, "RegisterForDrag", "LeftButton")
    Client.method(plate, "SetScript", "OnMouseDown", function()
        if not combat_locked(api) then select_mover(m) end
    end)
    Client.method(plate, "SetScript", "OnEnter", function()
        m.plate_hovered = true
        paint_mover_plate(m)
    end)
    Client.method(plate, "SetScript", "OnLeave", function()
        m.plate_hovered = false
        paint_mover_plate(m)
    end)
    Client.method(plate, "SetScript", "OnDragStart", function()
        if not combat_locked(api) then
            m.plate_dragging = true
            if m.demo and m.demo() then m.demo_moved = true end
            select_mover(m)
            -- The game cannot move a hidden loot window. Keep its offer closed.
            if m.loot and not Client.method(m.frame, "IsShown") then m.moving_plate = plate end
            Client.method(m.moving_plate or m.frame, "StartMoving")
        end
    end)
    Client.method(plate, "SetScript", "OnDragStop", function()
        local was_dragging = m.plate_dragging
        m.plate_dragging = false
        if m.key == "lead_bar_frame" and combat_locked(api) then
            if was_dragging then defer_combat_drag(m) end
        elseif was_dragging then
            finish_drag(api, m)
        end
        hide_align_guides()
        paint_mover_plate(m)
    end)
    Client.method(plate, "SetScript", "OnUpdate", function()
        if m.plate_dragging then
            update_plate_coords(m)
            update_align_guides(api, m)
        end
    end)
    Client.method(plate, "Hide")
    m.plate = plate
    m.plate_border = plate_border
    m.plate_name = name
    m.coords = coords
    return plate
end

-- A mover: a name plate over the frame in edit mode. It takes the drag for the whole frame.
local function register_mover(api, frame, label, key, prefs_fn, default_point, dx, dy, demo, on_drag, opts)
    if not frame or not kit() then return end
    opts = opts or {}
    local m = {frame = frame, label = label, plate = nil, key = key, prefs = prefs_fn,
        point = default_point, x = dx, y = dy, demo = demo,
        docked = opts.docked == true, own_scale = opts.own_scale == true, own_lock = opts.own_lock == true,
        on_save = opts.on_save, on_reset = opts.on_reset, plate_visible = opts.plate_visible}
    EDIT.movers[#EDIT.movers + 1] = m
    if not m.docked and not m.own_scale and prefs_fn().raid_scale and ns.UI then
        Client.method(frame, "SetScale", ns.UI.raid_window_scale(api, prefs_fn()))
    end
    if m.own_lock then
        m.unlocked = opts.unlocked or function() return false end
        m.update_icon = function() end
        return m
    end
    -- A window can open before the player uses Move frames for the first time.
    Client.method(frame, "EnableMouse", true)
    local button = Client.create_frame(api, "Button", nil, frame)
    Client.method(button, "SetSize", 20, 20)
    -- Uniform top-right inside corner on every movable window.
    Client.method(button, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -4, -4)
    Client.method(button, "SetFrameLevel", (Client.method(frame, "GetFrameLevel") or 1) + 5)
    Client.method(button, "EnableMouse", true)
    local function unlocked()
        return EDIT.key_unlocked(m.key, prefs_fn, demo, m.loot == true)
    end
    local K = kit()
    local icon = K.make_icon(button, "lock", 16)
    button.tq_mover_lock = true
    local hovered = false
    local last_moving, last_hovered, last_combat
    local function update_icon()
        local moving = unlocked()
        local combat = m.key == "lead_bar_frame" and combat_locked(api)
        if moving ~= last_moving then
            Client.method(icon, "SetTexture", "Interface\\AddOns\\TigerQuartermaster\\Media\\" .. (moving and "unlock" or "lock"))
            if m.on_lock_changed then m.on_lock_changed(moving) end
        end
        local r, g, b = Client.channels(C.mut)
        if moving then r, g, b = Client.channels(C.brandHover)
        elseif hovered then r, g, b = Client.channels(C.ink) end
        local dim = combat and 0.4 or 1
        if moving ~= last_moving or hovered ~= last_hovered or combat ~= last_combat then
            Client.method(icon, "SetVertexColor", r * dim, g * dim, b * dim, 1)
        end
        last_moving, last_hovered, last_combat = moving, hovered, combat
    end
    local function set_unlocked(is_unlocked)
        EDIT.set_key_unlocked(m.key, prefs_fn, demo, is_unlocked)
        update_icon()
    end
    Client.method(button, "Show")
    Client.method(button, "SetScript", "OnClick", function()
        if m.key == "lead_bar_frame" and combat_locked(api) then return end
        set_unlocked(not unlocked())
        Client.hide_item_tooltip(api)
    end)
    Client.method(button, "SetScript", "OnEnter", function(self)
        hovered = true
        update_icon()
        local tip = api.GameTooltip
        if not tip then return end
        Client.method(tip, "SetOwner", self, "ANCHOR_RIGHT")
        Client.method(tip, "SetText", unlocked() and "Lock " .. m.label or "Unlock " .. m.label)
        Client.method(tip, "AddLine", "Click to change. Drag the window when unlocked.", Client.channels(C.white, true))
        Client.method(tip, "Show")
    end)
    Client.method(button, "SetScript", "OnLeave", function() hovered = false; update_icon(); Client.hide_item_tooltip(api) end)
    update_icon()
    m.lock_button = button
    m.update_icon = update_icon
    m.unlocked = unlocked
    m.set_unlocked = set_unlocked
    Client.method(frame, "SetScript", "OnDragStart", function()
        if not unlocked() or m.key == "lead_bar_frame" and combat_locked(api) then return end
        if on_drag then on_drag() end
        m.dragging = true
        if demo and demo() then m.demo_moved = true end
        if frame.qmRoot then frame.qmRoot.dragging = true end
        Client.method(frame, "StartMoving")
    end)
    Client.method(frame, "SetScript", "OnDragStop", function()
        if not m.dragging then return end
        if m.key == "lead_bar_frame" and combat_locked(api) then
            defer_combat_drag(m)
            return
        end
        m.dragging = false
        if frame.qmRoot then frame.qmRoot.dragging = nil end
        if demo and demo() then
            Client.method(frame, "StopMovingOrSizing")
            m.demo_moved = true
        else
            finish_drag(api, m)
        end
    end)
    return m
end

local function create_edit_grid(api, ctx)
    local K = kit()
    local grid = Client.create_frame(api, "Frame", "TigerQuartermasterEditGrid", api.UIParent)
    if not grid or not K then return nil end
    Client.method(grid, "SetAllPoints", api.UIParent)
    -- Under every Raid Tools frame, over the world.
    Client.method(grid, "SetFrameStrata", "BACKGROUND")
    local dim = Client.safe_color_texture(grid, "BACKGROUND", Client.channels(C.black, 0.45))
    Client.method(dim, "SetAllPoints", grid)
    local guide_v = K.make_line(grid, "v", 1, C.glow, "OVERLAY", 0.85)
    local guide_h = K.make_line(grid, "h", 1, C.glow, "OVERLAY", 0.85)
    if guide_v then Client.method(guide_v, "Hide") end
    if guide_h then Client.method(guide_h, "Hide") end
    EDIT.guides = {v = guide_v, h = guide_h}
    local function set_propagate_keyboard(target, propagate)
        if type(target) ~= "table" and type(target) ~= "userdata" then return false end
        if type(target.SetPropagateKeyboardInput) ~= "function" then
            if type(target.EnableKeyboard) == "function" then pcall(target.EnableKeyboard, target, false) end
            return false
        end
        local ok = pcall(target.SetPropagateKeyboardInput, target, propagate)
        if not ok then
            if type(target.EnableKeyboard) == "function" then pcall(target.EnableKeyboard, target, false) end
            return false
        end
        return true
    end
    -- Arrow-key 1px nudging (strictly outside combat; fails closed if propagation API is absent or throws).
    Client.method(grid, "SetScript", "OnKeyDown", function(self, key)
        if combat_locked(api) or not EDIT.on or not Client.is_active(api) then
            Client.method(self, "EnableKeyboard", false)
            set_propagate_keyboard(self, true)
            return
        end
        if key == "UP" or key == "DOWN" or key == "LEFT" or key == "RIGHT" then
            if not set_propagate_keyboard(self, false) then return end
            nudge_mover(api, key)
        else
            set_propagate_keyboard(self, true)
        end
    end)
    Client.method(grid, "SetScript", "OnHide", function(self)
        Client.method(self, "EnableKeyboard", false)
        set_propagate_keyboard(self, true)
    end)
    local lines = {}
    local view = {frame = grid}
    function view:draw(size)
        for _, l in ipairs(lines) do Client.method(l, "Hide") end
        local w = Client.method(api.UIParent, "GetWidth") or 0
        local h = Client.method(api.UIParent, "GetHeight") or 0
        local px = Client.px(grid, 1)
        local n = 0
        local function line(vertical, offset, center)
            n = n + 1
            local l = lines[n]
            if not l then
                l = Client.safe_color_texture(grid, "ARTWORK", Client.channels(C.white, 0.06))
                if l and l.SetSnapToPixelGrid then Client.method(l, "SetSnapToPixelGrid", true) end
                if l and l.SetTexelSnappingBias then Client.method(l, "SetTexelSnappingBias", 0) end
                lines[n] = l
            end
            if center then K.set_bg_color(l, Client.channels(C.brand, 0.60)) else K.set_bg_color(l, Client.channels(C.white, 0.06)) end
            Client.method(l, "ClearAllPoints")
            if vertical then
                Client.method(l, "SetSize", px, h)
                Client.method(l, "SetPoint", "TOP", grid, "TOP", offset, 0)
            else
                Client.method(l, "SetSize", w, px)
                Client.method(l, "SetPoint", "LEFT", grid, "LEFT", 0, offset)
            end
            Client.method(l, "Show")
        end
        line(true, 0, true)
        line(false, 0, true)
        -- Draw every 4th grid line cleanly; snap still uses the full grid step.
        local step = size * 4
        for o = step, w / 2, step do line(true, o) line(true, -o) end
        for o = step, h / 2, step do line(false, o) line(false, -o) end
    end
    -- The tool bar at the top of the screen: title 16, single hint, Grid, Snap, Reset, orange Done at far right.
    local bar = Client.create_frame(api, "Frame", nil, api.UIParent)
    Client.method(bar, "SetSize", 668, 40)
    Client.method(bar, "SetPoint", "TOP", api.UIParent, "TOP", 0, -24)
    Client.method(bar, "SetFrameStrata", "FULLSCREEN_DIALOG")
    Client.method(bar, "EnableMouse", true)
    K.make_surface(bar)
    local title = K.make_font(api, bar, "GameFontNormalLarge", "LEFT")
    Client.apply_font(title, K.tokens.type.title)
    Client.method(title, "SetPoint", "LEFT", bar, "LEFT", 12, 0)
    Client.method(title, "SetText", "Edit mode")
    local hint = K.make_font(api, bar, "GameFontDisableSmall", "LEFT")
    Client.method(hint, "SetPoint", "LEFT", title, "RIGHT", 12, 0)
    Client.method(hint, "SetWidth", 296)
    Client.method(hint, "SetWordWrap", false)
    Client.method(hint, "SetText", "Drag or arrow keys to move. Hold Shift for free placement.")
    local size_btn, snap_btn
    local done = K.make_button(api, bar, 56, 24, "Done", nil, function() ctx.done() end)
    Client.method(done.button, "SetPoint", "RIGHT", bar, "RIGHT", -8, 0)
    K.set_primary(done)
    local reset = K.make_button(api, bar, 56, 24, "Reset", nil)
    K.make_confirm(api, reset, function() ctx.reset() end)
    Client.method(reset.button, "SetPoint", "RIGHT", done.button, "LEFT", -4, 0)
    snap_btn = K.make_button(api, bar, 56, 24, "Snap", nil, function()
        local e = edit_prefs(ctx.prefs())
        e.snap = not e.snap
        view:render()
    end)
    Client.method(snap_btn.button, "SetPoint", "RIGHT", reset.button, "LEFT", -4, 0)
    size_btn = K.make_button(api, bar, 70, 24, "Grid 16", nil, function()
        local e = edit_prefs(ctx.prefs())
        for i, g in ipairs(RaidTools.GRID_SIZES) do
            if g == e.grid then e.grid = RaidTools.GRID_SIZES[i % #RaidTools.GRID_SIZES + 1] break end
        end
        view:render()
    end)
    Client.method(size_btn.button, "SetPoint", "RIGHT", snap_btn.button, "LEFT", -4, 0)
    view.bar = bar
    function view:render()
        local e = edit_prefs(ctx.prefs())
        Client.method(size_btn.label, "SetText", "Grid " .. e.grid)
        K.style_choice_button(snap_btn, "main", e.snap)
        self:draw(e.grid)
    end
    function view:show(on)
        Client.method(grid, on and "Show" or "Hide")
        Client.method(bar, on and "Show" or "Hide")
        if on and not combat_locked(api) then
            if type(grid.SetPropagateKeyboardInput) == "function" then
                Client.method(grid, "EnableKeyboard", true)
                set_propagate_keyboard(grid, true)
            else
                Client.method(grid, "EnableKeyboard", false)
            end
            self:render()
        else
            Client.method(grid, "EnableKeyboard", false)
            set_propagate_keyboard(grid, true)
            hide_align_guides()
        end
    end
    view:show(false)
    return view
end

-- Shared hover gear icon for passive HUD frames (left-click routes to Settings -> Windows & HUD).
EDIT.make_gear = function(api, parent, x, y, on_click, tip_title, tip_body)
    local K = kit()
    local gear = Client.create_frame(api, "Button", nil, parent)
    gear.tq_hud_gear = true
    Client.method(gear, "SetSize", 20, 20)
    Client.method(gear, "SetPoint", "TOPRIGHT", parent, "TOPRIGHT", x, y)
    Client.method(gear, "SetFrameLevel", (Client.method(parent, "GetFrameLevel") or 1) + 5)
    Client.method(gear, "EnableMouse", true)
    Client.method(gear, "RegisterForClicks", "LeftButtonUp", "RightButtonUp")
    local icon = K.make_icon(gear, "settings", 16)
    Client.method(icon, "SetVertexColor", unpack(C.mut))
    Client.method(gear, "SetScript", "OnClick", function(_, button)
        if on_click then on_click(button) end
    end)
    Client.method(gear, "SetScript", "OnEnter", function(self)
        Client.method(icon, "SetVertexColor", unpack(C.ink))
        Client.strategy_tooltip(api, self, tip_title or "Window settings", tip_body or "Open opacity, font, and layout settings.")
    end)
    Client.method(gear, "SetScript", "OnLeave", function()
        Client.method(icon, "SetVertexColor", unpack(C.mut))
        Client.hide_item_tooltip(api)
    end)
    return gear, icon
end

-- The Timers frame: 24u pull clock over a 6u shared bar, then 22u shared bars with name left and time right inside.
local function create_timers(api, ctx)
    local K = kit()
    local frame = Client.create_frame(api, "Frame", "TigerQuartermasterTimers", api.UIParent)
    if not frame or not K then return nil end
    local prefs = ctx.prefs()
    Client.method(frame, "SetSize", 240, 52)
    Client.method(frame, "SetFrameStrata", "HIGH")
    Client.method(frame, "SetClampedToScreen", true)
    Client.method(frame, "SetMovable", true)
    Client.method(frame, "RegisterForDrag", "LeftButton")
    local first = RaidTools.DEFAULT_POINTS.timers
    apply_saved_point(api, frame, prefs.timers_frame, first[1], first[2], first[3])
    local mover = register_mover(api, frame, "Raid timers", "timers_frame", ctx.prefs, first[1], first[2], first[3], ctx.demo)
    local view = {frame = frame, locked = true, mover = mover}
    local gear = EDIT.make_gear(api, frame, -26, -4, function()
        if ctx.open_window_settings then ctx.open_window_settings("timers") end
    end)
    view.gear = gear
    local timer_hover = {}
    local function update_timer_lock(animate)
        local over = next(timer_hover) ~= nil
            or Client.method(frame, "IsMouseOver") == true
            or (mover and mover.lock_button and Client.method(mover.lock_button, "IsMouseOver") == true)
            or Client.method(gear, "IsMouseOver") == true
        local show_lock = not view.locked or over
        local lock_btn = mover and mover.lock_button
        if lock_btn then
            local was = Client.method(lock_btn, "IsShown") == true
            if show_lock then
                if not was then Client.method(lock_btn, "Show") end
                if animate and not was then Client.play_fade_in(api, lock_btn, 0.08)
                else Client.method(lock_btn, "SetAlpha", 1) end
            elseif was then
                Client.method(lock_btn, "Hide")
            end
        end
        if gear then
            local was = Client.method(gear, "IsShown") == true
            if show_lock then
                if not was then Client.method(gear, "Show") end
                if animate and not was then Client.play_fade_in(api, gear, 0.08)
                else Client.method(gear, "SetAlpha", 1) end
            elseif was then
                Client.method(gear, "Hide")
            end
        end
    end
    for _, widget in ipairs({frame, mover and mover.lock_button, gear}) do
        if widget then
            Client.method(widget, "HookScript", "OnEnter", function(self) timer_hover[self] = true; update_timer_lock(true) end)
            Client.method(widget, "HookScript", "OnLeave", function(self) timer_hover[self] = nil; update_timer_lock(false) end)
        end
    end
    Client.method(frame, "HookScript", "OnHide", function() for k in pairs(timer_hover) do timer_hover[k] = nil end end)
    K.make_passive(api, frame)
    local BAR = 224
    local pull_text = K.make_font(api, frame, "GameFontNormalLarge", "CENTER")
    Client.method(pull_text, "SetPoint", "TOP", frame, "TOP", 0, -6)
    Client.method(pull_text, "SetWidth", 228)
    Client.apply_font(pull_text, K.tokens.type.clock)
    Client.apply_hud_shadow(pull_text, false)
    local pull_bar = K.make_bar(api, frame, BAR, 6)
    Client.method(pull_bar.frame, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 8, -36)
    local rows = {}
    for i = 1, 5 do
        local sb = K.make_bar(api, frame, BAR, 22)
        local name = K.make_font(api, sb.frame, "GameFontNormal", "LEFT")
        Client.apply_font(name, K.tokens.type.section)
        Client.apply_hud_shadow(name, false)
        Client.method(name, "SetPoint", "LEFT", sb.frame, "LEFT", 8, 0)
        Client.method(name, "SetWidth", 154)
        Client.method(name, "SetWordWrap", false)
        local time = K.make_font(api, sb.frame, "GameFontNormal", "RIGHT")
        Client.apply_font(time, K.tokens.type.section)
        Client.apply_hud_shadow(time, false)
        Client.method(time, "SetPoint", "RIGHT", sb.frame, "RIGHT", -8, 0)
        Client.method(time, "SetWidth", 52)
        Client.method(sb.frame, "Hide")
        rows[i] = {bar = sb, name = name, time = time, shown = false}
    end
    Client.method(pull_text, "Hide"); Client.method(pull_bar.frame, "Hide")

    local function timer_unlocked()
        return (mover and mover.unlocked and mover.unlocked()) or EDIT.on == true
    end
    function view:apply_style()
        local ui = (ctx.hud_prefs and ctx.hud_prefs()) or ctx.prefs()
        local pct = K.effective_hud_bg(ui, "timers")
        local unlocked = timer_unlocked()
        local a = K.set_surface_alpha(frame, pct, unlocked)
        pull_bar:set_track_alpha(a)
        local face = K.effective_hud_font(api, ui)
        local ol = K.hud_outline_active(ui, pct)
        Client.apply_hud_font(api, pull_text, K.tokens.type.clock, face, ol)
        for i = 1, #rows do
            rows[i].bar:set_track_alpha(a)
            Client.apply_hud_font(api, rows[i].name, K.tokens.type.section, face, ol)
            Client.apply_hud_font(api, rows[i].time, K.tokens.type.section, face, ol)
        end
    end
    function view:sync_lock()
        self.locked = not timer_unlocked()
        Client.method(frame, "EnableMouse", true)
        self:apply_style()
        update_timer_lock(false)
    end
    if mover then mover.on_lock_changed = function() view:sync_lock() end end
    view:sync_lock()

    function view:set_locked(value)
        if mover and mover.set_unlocked then mover.set_unlocked(not value) end
        self:sync_lock()
    end

    local rows_buf = {}
    local last_pull_shown, last_pull_text, last_pull_fail, last_track_shown, last_pull_sec = false, nil, nil, false, nil
    local last_height, last_frame_shown = nil, false

    function view:render(st, now)
        local top
        local pull_shown = (st.pull or st.flash) ~= nil
        if pull_shown then
            local text
            local ratio, fail, left_sec = 0
            if st.pull then
                local left = math.max(0, st.pull.ends - now)
                left_sec = math.max(1, math.ceil(left))
                text = "Pull in " .. left_sec
                ratio = math.max(0, math.min(1, left / st.pull.len))
                fail = left <= 5
            else
                text, fail = st.flash.text, st.flash.fail == true
            end
            if last_pull_text ~= text then
                last_pull_text = text
                Client.method(pull_text, "SetText", text)
            end
            if last_pull_fail ~= fail then
                last_pull_fail = fail
                Client.safe_text_color(pull_text, unpack(fail and C.fail or C.ink))
            end
            if st.pull and left_sec and left_sec <= 5 and last_pull_sec ~= left_sec then
                last_pull_sec = left_sec
                Client.play_clock_pulse(api, pull_text)
            elseif not st.pull or (left_sec and left_sec > 5) then
                last_pull_sec = left_sec
            end
            if not last_pull_shown then
                last_pull_shown = true
                Client.method(pull_text, "Show")
            end
            if st.pull then
                if not last_track_shown then
                    last_track_shown = true
                    Client.method(pull_bar.frame, "Show")
                end
                local tone = K.loot_tone(st.pull.ends - now)
                pull_bar:set_color(Client.channels(tone, 0.90))
                pull_bar:set_fill_shown(true)
                pull_bar:set_ratio(ratio)
                top = 48
            else
                if last_track_shown then
                    last_track_shown = false
                    Client.method(pull_bar.frame, "Hide")
                end
                top = 38
            end
        else
            if last_pull_shown then
                last_pull_shown = false
                Client.method(pull_text, "Hide")
            end
            if last_track_shown then
                last_track_shown = false
                Client.method(pull_bar.frame, "Hide")
            end
            last_pull_sec = nil
            top = 8
        end
        local list, list_n = fill_timer_rows(rows_buf, st, now)
        for i = 1, #rows do
            local row = rows[i]
            local item = i <= list_n and list[i] or nil
            if item then
                local y = -(top + (i - 1) * 24)
                local is_up = item.up ~= nil
                if row.last_y ~= y then
                    row.last_y = y
                    Client.method(row.bar.frame, "ClearAllPoints")
                    Client.method(row.bar.frame, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 8, y)
                end
                if row.last_name ~= item.name then
                    row.last_name = item.name
                    Client.method(row.name, "SetText", item.name)
                end
                if is_up then
                    local sec = math.max(0, math.floor(item.up + 0.5))
                    if row.last_sec ~= sec then
                        row.last_sec = sec
                        Client.method(row.time, "SetText", RaidTools.clock(sec))
                    end
                    row.bar:set_fill_shown(false)
                    row.bar:set_ratio(0)
                else
                    local sec = math.max(0, math.floor(item.left + 0.5))
                    if row.last_sec ~= sec then
                        row.last_sec = sec
                        Client.method(row.time, "SetText", RaidTools.clock(sec))
                    end
                    local ratio = math.max(0, math.min(1, item.left / item.len))
                    local tone = K.loot_tone(item.left)
                    row.bar:set_color(Client.channels(tone, K.tokens.alpha.barTimer))
                    row.bar:set_fill_shown(true)
                    row.bar:set_ratio(ratio)
                end
                if not row.shown then
                    row.shown = true
                    Client.method(row.bar.frame, "Show")
                end
            elseif row.shown then
                row.shown = false
                Client.method(row.bar.frame, "Hide")
            end
        end
        local active = RaidTools.active(st)
        local height = math.max(active and 36 or 40, top + list_n * 24 + (list_n > 0 and 8 or 0))
        if last_height ~= height then
            last_height = height
            Client.method(frame, "SetHeight", height)
        end
        local show_frame = active or not self.locked
        if last_frame_shown ~= show_frame then
            last_frame_shown = show_frame
            Client.method(frame, show_frame and "Show" or "Hide")
        end
    end

    Client.method(frame, "Hide")
    return view
end

local TIP_TONES = {
    title = C.ink,
    body = C.ink,
    muted = C.mut,
    fail = C.fail,
    ok = C.ok,
    warn = C.warn,
}

-- anchor is "ANCHOR_TOP" unless given. The sub-tabs pass "ANCHOR_BOTTOM": a tip above them would cover the main tabs.
local function tooltip(api, owner, title, line, anchor)
    local tip = api.GameTooltip
    if type(tip) ~= "table" or type(tip.SetOwner) ~= "function" then return end
    pcall(tip.SetOwner, tip, owner, anchor or "ANCHOR_TOP")
    pcall(tip.ClearLines, tip)
    pcall(tip.AddLine, tip, title, Client.channels(C.ink))
    -- One line, or a list of lines (plain strings or {text, tone}).
    for _, item in ipairs(type(line) == "table" and line or {line}) do
        if type(item) == "table" then
            local c = TIP_TONES[item.tone] or TIP_TONES.body
            pcall(tip.AddLine, tip, item.text, c[1], c[2], c[3], true)
        else
            pcall(tip.AddLine, tip, item, Client.channels(C.mut, true))
        end
    end
    pcall(tip.Show, tip)
end

-- The rows of the boss menu: the Lead bar, the pull check and the BOSS card use the same rows.
-- ctx: nights(), bosses(night), current_pick(). actions: show_boss(item).
function RaidTools.boss_menu_rows(ctx, actions)
    local rows, any = {}, false
    local pick = ctx.current_pick()
    for _, night in ipairs(ctx.nights()) do
        local items = ctx.bosses(night.key)
        if #items > 0 then
            rows[#rows + 1] = {text = night.label, header = true}
            for _, item in ipairs(items) do
                any = true
                rows[#rows + 1] = {text = item.boss, active = pick and pick.night == item.night and pick.boss_key == item.boss_key,
                    action = function() actions.show_boss(item) end}
            end
        end
    end
    if not any then return {{text = "No strategies yet", header = true}, {text = "Add one in #raid-strategies"}} end
    return rows
end

-- A button of 148 x 24 on a card, or of any size: label, primary or plain border, a caret for a menu, a
-- tooltip, and a disabled state with the reason as the tooltip.
local function set_card_button(api, b, action)
    b._action = action
    if b._cb_label ~= action.label then
        b._cb_label = action.label
        Client.method(b.label, "SetText", action.label)
    end
    local boss_menu = action.key == "choose_boss" or action.key == "change_boss"
    if b._cb_boss ~= boss_menu then
        b._cb_boss = boss_menu
        local K = kit()
        Client.method(b.label, "ClearAllPoints")
        Client.method(b.label, "SetPoint", boss_menu and "LEFT" or "CENTER", b.button, boss_menu and "LEFT" or "CENTER", boss_menu and 8 or 0, K.label_drop(b.label, true))
        Client.method(b.label, "SetJustifyH", boss_menu and "LEFT" or "CENTER")
        Client.method(b.label, "SetWidth", boss_menu and 128 or 148)
    end
    local is_primary = action.primary == true and not action.menu
    if b._cb_primary ~= is_primary then
        b._cb_primary = is_primary
        local K = kit()
        if is_primary then K.set_primary(b) else K.style_choice_button(b, "action", false) end
    end
    local is_dis = action.disabled == true
    if b._cb_dis ~= is_dis then
        b._cb_dis = is_dis
        Client.method(b.button, is_dis and "Disable" or "Enable")
        Client.method(b.button, "SetAlpha", is_dis and 0.45 or 1)
    end
    local is_menu = action.menu == true
    if b.caret and b._cb_menu ~= is_menu then
        b._cb_menu = is_menu
        Client.method(b.caret, is_menu and "Show" or "Hide")
    end
    if not b._cb_scripts then
        b._cb_scripts = true
        Client.method(b.button, "SetScript", "OnEnter", function(self)
            local act = b._action
            if act and act.tip then tooltip(api, self, act.label, act.tip) end
        end)
        Client.method(b.button, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    end
end

-- The two columns of a row: the label column is 112 px wide, the value column starts 8 px after it. A mana bar sits at
-- the start of the value column, and its percent follows it.
RaidTools.CARD_LEFT_W = 112
RaidTools.CARD_VALUE_X = RaidTools.CARD_LEFT_W + 8
local function card_line_y(l) return -34 - (l - 1) * 20 end

-- A pool of cards. Each card has a title, an optional right text, up to 7 lines and up to 2 buttons. A click
-- on the body goes to hooks.open(target). A click on a button goes to hooks.action(card, action, frame).
local function create_card_pool(api, parent, count, hooks, overview)
    local K = kit()
    local pool = {cards = {}}
    for i = 1, count do
        local b = K.make_button(api, parent, K.PAGE.W, 68, "", nil, nil)
        K.style_choice_button(b, "row", false)
        K.make_well(b.button)
        K.set_bg_color(b.hover, Client.channels(C.white, 0))
        Client.method(b.label, "Hide")
        local card = {frame = b.button, button = b, lines = {}, buttons = {}}
        card.title = K.make_font(api, b.button, "GameFontNormal", "LEFT")
        Client.method(card.title, "SetPoint", "TOPLEFT", b.button, "TOPLEFT", 8, -8)
        Client.method(card.title, "SetWordWrap", false)
        Client.safe_text_color(card.title, unpack(C.ink))
        card.right = K.make_font(api, b.button, "GameFontDisableSmall", "RIGHT")
        Client.method(card.right, "SetWidth", 220)
        Client.method(card.right, "SetWordWrap", false)
        card.go = K.make_caret(b.button, 10)
        if card.go then
            Client.method(card.go, "SetPoint", "TOPRIGHT", b.button, "TOPRIGHT", -8, -11)
            Client.method(card.go, "SetRotation", math.pi / 2)
        end
        Client.method(b.button, "SetScript", "OnClick", function()
            if card.spec and card.spec.target then hooks.open(card.spec.target) end
        end)
        Client.method(b.button, "SetScript", "OnEnter", function()
            if not (card.spec and card.spec.target) then return end
            if card.go then K.set_caret_color(card.go, Client.channels(C.ink)) end
        end)
        Client.method(b.button, "SetScript", "OnLeave", function()
            if card.go then K.set_caret_color(card.go, Client.channels(C.mut)) end
        end)
        -- Every line uses the small font. Only the first line of a card with a status can use the large font (or 24u hero figure).
        card.values = {}
        card.large = K.make_font(api, b.button, "GameFontHighlight", "LEFT")
        Client.method(card.large, "SetPoint", "TOPLEFT", b.button, "TOPLEFT", 8, card_line_y(1))
        Client.method(card.large, "SetWordWrap", false)
        card.hero = K.make_hero_figure(api, b.button, "")
        Client.method(card.hero.frame, "SetPoint", "TOPLEFT", b.button, "TOPLEFT", 8, -28)
        Client.method(card.hero.frame, "Hide")
        for l = 1, (overview and 26 or hooks.line_capacity or CARD_LINES) do
            local fs = K.make_font(api, b.button, "GameFontHighlightSmall", "LEFT")
            Client.method(fs, "SetPoint", "TOPLEFT", b.button, "TOPLEFT", 8, card_line_y(l))
            Client.method(fs, "SetWordWrap", false)
            card.lines[l] = fs
            local value = K.make_font(api, b.button, "GameFontHighlightSmall", "LEFT")
            Client.method(value, "SetWordWrap", false)
            card.values[l] = value
        end
        -- One row of facts at most: up to 4 slots of make_fact, 95 px apart.
        card.facts = {}
        for slot = 1, 4 do
            local name, value = K.make_fact(api, b.button, "", 8 + (slot - 1) * 95, 0, 28)
            Client.method(name, "Hide"); Client.method(value, "Hide")
            card.facts[slot] = {name = name, value = value}
        end
        for j = 1, 2 do
            local btn = K.make_button(api, b.button, 148, 24, "", nil, function()
                Client.hide_item_tooltip(api)
                hooks.action(card.spec, card.spec.actions[j], card.buttons[j].button)
            end)
            Client.method(btn.button, "SetPoint", "TOPRIGHT", b.button, "TOPRIGHT", -8, -26 - (j - 1) * 28)
            Client.method(btn.button, "SetMotionScriptsWhileDisabled", true)
            btn.caret = K.make_caret(btn.button, 10)
            if btn.caret then Client.method(btn.caret, "SetPoint", "RIGHT", btn.button, "RIGHT", -7, 0) end
            card.buttons[j] = btn
        end
        -- A line that opens another page: a transparent button over the line.
        card.link = K.make_button(api, b.button, 380, 18, "", nil, function()
            Client.hide_item_tooltip(api)
            if card.spec and card.spec.link then hooks.action(card.spec, {key = card.spec.link.key}, card.link.button) end
        end)
        Client.method(card.link.label, "Hide")
        K.set_bg_color(card.link.bg, Client.channels(C.black, 0))
        K.set_border_color(card.link.border, Client.channels(C.black, 0))
        Client.method(card.link.button, "SetScript", "OnEnter", function(self)
            if card.spec and card.spec.link and card.spec.link.tip then tooltip(api, self, card.spec.link.tip, nil) end
        end)
        Client.method(card.link.button, "Hide")
        Client.method(b.button, "Hide")
        pool.cards[i] = card
    end
    -- Stacks the cards from y, 8 px apart. It returns the y after the last card.
    function pool:render(specs, y)
        for i = 1, #self.cards do
            local card = self.cards[i]
            local spec = specs[i]
            card.spec = spec
            if not spec then
                if card._shown ~= false then
                    card._shown = false
                    Client.method(card.frame, "Hide")
                end
            else
                local height = RaidTools.card_height(spec)
                local rect = overview and spec.rect
                local card_width = rect and rect.w or K.PAGE.W
                if rect then height = rect.h end
                local cx = rect and rect.x or 0
                local cy = -(rect and rect.y or y)
                if card._cw ~= card_width or card._ch ~= height then
                    card._cw, card._ch = card_width, height
                    Client.method(card.frame, "SetSize", card_width, height)
                end
                if card._cx ~= cx or card._cy ~= cy then
                    card._cx, card._cy = cx, cy
                    Client.method(card.frame, "ClearAllPoints")
                    Client.method(card.frame, "SetPoint", "TOPLEFT", parent, "TOPLEFT", cx, cy)
                end
                y = y + height + 8
                if card._title ~= spec.title then
                    card._title = spec.title
                    Client.method(card.title, "SetText", spec.title)
                end
                local n_actions = spec.actions and #spec.actions or 0
                local has_target = spec.target ~= nil
                if card._has_target ~= has_target then
                    card._has_target = has_target
                    K.set_bg_color(card.button.hover, Client.channels(C.white, has_target and K.tokens.alpha.hover or 0))
                end
                local go_shown = has_target and (not overview or n_actions == 0)
                if card.go and card._go_shown ~= go_shown then
                    card._go_shown = go_shown
                    Client.method(card.go, go_shown and "Show" or "Hide")
                end
                local right_txt = spec.right or ""
                if card._right ~= right_txt then
                    card._right = right_txt
                    Client.method(card.right, "SetText", right_txt)
                end
                local width = (overview and card_width or (n_actions > 0 and K.PAGE.W - 176 or K.PAGE.W - 26)) - 16
                if overview then
                    local title_w = n_actions > 1 and 78 or card_width - 182
                    if card._title_w ~= title_w then
                        card._title_w = title_w
                        Client.method(card.title, "SetWidth", title_w)
                    end
                    if card._right_w ~= 100 then
                        card._right_w = 100
                        Client.method(card.right, "SetWidth", 100)
                    end
                    -- Buttons take the title row. Without them, the text stands there and stays clear of a long first line.
                    local buttons = n_actions > 0
                    local rx, ry = buttons and -8 or -22, buttons and card_line_y(1) or -10
                    if card._rx ~= rx or card._ry ~= ry then
                        card._rx, card._ry = rx, ry
                        Client.method(card.right, "ClearAllPoints")
                        Client.method(card.right, "SetPoint", "TOPRIGHT", card.frame, "TOPRIGHT", rx, ry)
                    end
                else
                    local rx = spec.target and -22 or -8
                    if card._rx ~= rx or card._ry ~= -10 then
                        card._rx, card._ry = rx, -10
                        Client.method(card.right, "ClearAllPoints")
                        Client.method(card.right, "SetPoint", "TOPRIGHT", card.frame, "TOPRIGHT", rx, -10)
                    end
                end
                local has_hero = spec.hero_value ~= nil
                if card._has_hero ~= has_hero then
                    card._has_hero = has_hero
                    Client.method(card.hero.frame, has_hero and "Show" or "Hide")
                    for l = 1, #card.lines do
                        local fs = card.lines[l]
                        local line_y = card_line_y(l) - (has_hero and 24 or 0)
                        Client.method(fs, "ClearAllPoints")
                        Client.method(fs, "SetPoint", "TOPLEFT", card.frame, "TOPLEFT", 8, line_y)
                        if l == 1 then
                            Client.method(card.large, "ClearAllPoints")
                            Client.method(card.large, "SetPoint", "TOPLEFT", card.frame, "TOPLEFT", 8, line_y)
                        end
                    end
                end
                if has_hero then
                    local hl = spec.hero_label or ""
                    if card._hero_v ~= spec.hero_value then
                        card._hero_v = spec.hero_value
                        Client.method(card.hero.value, "SetText", spec.hero_value)
                    end
                    if card._hero_l ~= hl then
                        card._hero_l = hl
                        Client.method(card.hero.label, "SetText", hl)
                    end
                end
                local line_width = math.max(10, width)
                local val_w = math.max(10, line_width - RaidTools.CARD_VALUE_X)
                local value_x = RaidTools.CARD_VALUE_X + 8
                local hero_shift = has_hero and 24 or 0
                local fact_l, fact_row_spec
                local clines, cvals = card.lines, card.values
                local l_w, l_t, v_y, v_w, v_t = card._lw, card._lt, card._vy, card._vw, card._vt
                if not l_w then
                    l_w, l_t, v_y, v_w, v_t = {}, {}, {}, {}, {}
                    card._lw, card._lt, card._vy, card._vw, card._vt = l_w, l_t, v_y, v_w, v_t
                end
                for l = 1, #clines do
                    local fs = clines[l]
                    local line = spec.lines[l]
                    local row = type(line) == "table" and line or nil
                    if row and row.facts then fact_l, fact_row_spec = l, row.facts end
                    local big = l == 1 and spec.summary == true and not row
                    local text = row and (row.left or "") or line or ""
                    local lw = row and RaidTools.CARD_LEFT_W or line_width
                    local lt = big and "" or text
                    if l_w[l] ~= lw then l_w[l] = lw; Client.method(fs, "SetWidth", lw) end
                    if l_t[l] ~= lt then l_t[l] = lt; Client.method(fs, "SetText", lt) end
                    if l == 1 then
                        local bt = big and text or ""
                        if card._big_w ~= line_width then card._big_w = line_width; Client.method(card.large, "SetWidth", line_width) end
                        if card._big_t ~= bt then card._big_t = bt; Client.method(card.large, "SetText", bt) end
                    end
                    local value = cvals[l]
                    local line_y = card_line_y(l) - hero_shift
                    if v_y[l] ~= line_y then
                        v_y[l] = line_y
                        Client.method(value, "ClearAllPoints")
                        Client.method(value, "SetPoint", "TOPLEFT", card.frame, "TOPLEFT", value_x, line_y)
                    end
                    if v_w[l] ~= val_w then v_w[l] = val_w; Client.method(value, "SetWidth", val_w) end
                    local rt_val = row and row.right or ""
                    if v_t[l] ~= rt_val then v_t[l] = rt_val; Client.method(value, "SetText", rt_val) end
                end
                for slot = 1, #card.facts do
                    local f = card.facts[slot]
                    local spec_f = fact_row_spec and fact_row_spec[slot]
                    local f_shown = spec_f ~= nil
                    if spec_f then
                        local fy = card_line_y(fact_l) - hero_shift
                        if f._fy ~= fy then
                            f._fy = fy
                            Client.method(f.name, "ClearAllPoints")
                            Client.method(f.name, "SetPoint", "TOPLEFT", card.frame, "TOPLEFT", 8 + (slot - 1) * 95, fy)
                        end
                        if f._fn ~= spec_f[1] then f._fn = spec_f[1]; Client.method(f.name, "SetText", spec_f[1]) end
                        local fw = spec_f[3] or 28
                        if f._fw ~= fw then f._fw = fw; Client.method(f.value, "SetWidth", fw) end
                        if f._fv ~= spec_f[2] then f._fv = spec_f[2]; Client.method(f.value, "SetText", spec_f[2]) end
                    end
                    if f._shown ~= f_shown then
                        f._shown = f_shown
                        Client.method(f.name, f_shown and "Show" or "Hide")
                        Client.method(f.value, f_shown and "Show" or "Hide")
                    end
                end
                for j = 1, #card.buttons do
                    local btn = card.buttons[j]
                    local action = spec.actions and spec.actions[j]
                    local b_shown = action ~= nil
                    if btn._shown ~= b_shown then
                        btn._shown = b_shown
                        Client.method(btn.button, b_shown and "Show" or "Hide")
                    end
                    if action then
                        if overview then
                            local first_w = 82
                            local bw = n_actions == 1 and 140 or j == 1 and first_w or 108
                            local bx = -8 - (j - 1) * (first_w + 4)
                            if btn._bw ~= bw then
                                btn._bw = bw
                                Client.method(btn.button, "SetSize", bw, 24)
                            end
                            if btn._bx ~= bx then
                                btn._bx = bx
                                Client.method(btn.button, "ClearAllPoints")
                                Client.method(btn.button, "SetPoint", "TOPRIGHT", card.frame, "TOPRIGHT", bx, -6)
                            end
                        end
                        set_card_button(api, btn, action)
                    end
                end
                local link = spec.link
                local l_shown = link ~= nil
                if card._link_shown ~= l_shown then
                    card._link_shown = l_shown
                    Client.method(card.link.button, l_shown and "Show" or "Hide")
                end
                if link then
                    local ly = card_line_y(link.line) - hero_shift + 2
                    if card._link_y ~= ly then
                        card._link_y = ly
                        Client.method(card.link.button, "ClearAllPoints")
                        Client.method(card.link.button, "SetPoint", "TOPLEFT", card.frame, "TOPLEFT", 0, ly)
                    end
                end
                if card._shown ~= true then
                    card._shown = true
                    Client.method(card.frame, "Show")
                end
            end
        end
        return y
    end
    return pool
end

-- The Lead bar: boss menu, pull, timers, ready check, and the eight markers.
local function create_lead_bar(api, ctx, actions)
    local K = kit()
    local frame = Client.create_frame(api, "Frame", "TigerQuartermasterLeadBar", api.UIParent)
    if not frame or not K then return nil end
    -- Two flush columns: the boss over the target markers, and the pull over three equal actions.
    local PAD, GAP, BTN_H = 6, 4, 24
    local BOSS_W, ACTION_W, CARET_W = 252, 40, 24
    local ROW2 = PAD + BTN_H + GAP
    Client.method(frame, "SetSize", 400, ROW2 + BTN_H + PAD)
    -- Above the action bars of the game and of other addons, below its own menu (DIALOG).
    Client.method(frame, "SetFrameStrata", "HIGH")
    Client.method(frame, "SetClampedToScreen", true)
    Client.method(frame, "SetMovable", true)
    Client.method(frame, "RegisterForDrag", "LeftButton")
    local first = RaidTools.DEFAULT_POINTS.lead_bar
    apply_saved_point(api, frame, ctx.prefs().lead_bar_frame, first[1], first[2], first[3])
    local mover = register_mover(api, frame, "Lead bar", "lead_bar_frame", ctx.prefs, first[1], first[2], first[3], ctx.demo)
    local view = {frame = frame, locked = true, mover = mover}
    -- E1 passive HUD ground; no 24u hub shadow on a combat HUD bar.
    K.make_panel_surface(frame, 0.90)
    -- Gear button sits below the lock inside the existing 24px right margin, never shifting secure marker anchors.
    local gear = EDIT.make_gear(api, frame, -4, -34, function()
        if ctx.open_window_settings then ctx.open_window_settings("lead_bar") end
    end)
    Client.method(gear, "Hide")
    view.gear = gear
    view._gear_shown = false
    local menu = ctx.menu or kit().menu(api)
    view.menu = menu
    -- Buttons keep the neutral label color of the hub. Only the Pull button is highlighted.
    local function control(label, w, on_click, tip_title, tip_line)
        local function enter(self)
            if Client.method(self, "IsEnabled") == false and self.qmReason then
                tooltip(api, self, tip_title, self.qmReason)
            else
                local line
                if type(tip_line) == "function" then line = tip_line() else line = tip_line end
                if line ~= false then tooltip(api, self, tip_title, line) else Client.hide_item_tooltip(api) end
            end
        end
        -- After a click, an open tooltip shows the new state (for example "Stops the countdown.").
        local click = on_click
        if tip_title and on_click then
            click = function(self, ...)
                on_click(self, ...)
                if Client.method(self, "IsMouseOver") then enter(self) end
            end
        end
        local b = K.make_button(api, frame, w, BTN_H, label, nil, click)
        Client.method(b.button, "SetMotionScriptsWhileDisabled", true)
        if tip_title then
            Client.method(b.button, "SetScript", "OnEnter", enter)
            Client.method(b.button, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
        end
        return b
    end

    -- Row 1
    local boss = control("", BOSS_W, nil, "Show a boss to the raid", function()
        if view.long_boss then return {view.boss_name, "Use the mouse wheel to read the name."} end
        return view.night or "Choose a raid strategy."
    end)
    Client.apply_font(boss.label, K.tokens.type.section)
    Client.method(boss.label, "ClearAllPoints")
    Client.method(boss.label, "SetPoint", "LEFT", boss.button, "LEFT", 8, K.label_drop(boss.label, true))
    Client.method(boss.label, "SetWidth", BOSS_W - 34)
    Client.method(boss.label, "SetJustifyH", "LEFT")
    Client.method(boss.label, "SetWordWrap", false)
    local boss_arrow = K.make_caret(boss.button, 10)
    Client.method(boss_arrow, "SetPoint", "RIGHT", boss.button, "RIGHT", -7, 0)
    Client.method(boss.button, "SetScript", "OnClick", function(self)
        menu:toggle(self, RaidTools.boss_menu_rows(ctx, actions), math.max(200, Client.method(self, "GetWidth") or 0))
    end)

    local pull = control("Pull 10", 104, function()
        if view.pressed == nil or view.pressed == view.pull_running then actions.pull() end
        view.pressed = nil
    end, "Pull countdown",
        function()
            if (ctx.pull_running and ctx.pull_running()) or view.pull_running then return "Stops the countdown." end
            return "Starts a " .. ctx.pull_length() .. " second countdown for the raid."
        end)
    K.set_primary(pull)
    -- During a countdown the button is dark, and its orange fill runs out behind the label.
    local track = Client.safe_color_texture(pull.button, "BORDER", Client.channels(C.brand, 0.45))
    Client.method(track, "SetHeight", BTN_H)
    Client.method(track, "SetPoint", "BOTTOMLEFT", pull.button, "BOTTOMLEFT", 0, 0)
    Client.method(pull.button, "SetScript", "OnMouseDown", function() view.pressed = view.pull_running end)
    local pull_len = control("", CARET_W, function(self)
        local rows = {}
        for _, secs in ipairs(RaidTools.PULL_LENGTHS) do
            rows[#rows + 1] = {text = secs .. " seconds", active = ctx.pull_length() == secs, action = function() actions.set_pull_length(secs) end}
        end
        menu:toggle(self, rows, 110)
    end, "Countdown length")
    local pull_len_caret = K.make_caret(pull_len.button, 10)
    Client.method(pull_len_caret, "SetPoint", "CENTER", pull_len.button, "CENTER", 0, 0)
    local timer = control("", ACTION_W, function(self)
        local rows = {
            {text = "Break 5 min", action = function() actions.break_timer(300) end},
            {text = "Break 10 min", action = function() actions.break_timer(600) end},
            {text = "Custom: type /qm timer 1:30 Name", hint = true},
            {text = "Stop all timers", action = function() actions.stop_all() end},
        }
        menu:toggle(self, rows, 230, "RIGHT")
    end, "Raid timers", "Break timers and custom timers for the whole raid.")

    -- Row 2
    local ready = control("", ACTION_W, function() actions.ready_check() end, "Ready check", "Start a raid ready check.")
    local pull_check = control("", ACTION_W, function()
        Client.hide_item_tooltip(api)
        actions.run_check({hub = ctx.hub_open()})
    end, "Pull check",
        function()
            local key, why = RaidTools.check_block(ctx.check(), ctx.now(), Client.chat_lockdown(api), ctx.check_old())
            if key == "running" then return false end
            return why or "Each addon checks buffs, consumables, resistances and durability for the shown boss."
        end)
    local function action_icon(control, name, path)
        control.button.qmAction = name
        local icon = Client.safe_icon_texture(control.button, "ARTWORK")
        if not icon or Client.method(icon, "SetTexture", path) == false then
            Client.method(control.label, "SetText", name)
            control.fallback = math.ceil(Client.method(control.label, "GetUnboundedStringWidth") or #name * 8) + 16
            Client.method(control.button, "SetWidth", control.fallback)
            return
        end
        Client.method(icon, "SetSize", 16, 16)
        Client.method(icon, "SetPoint", "CENTER", control.button, "CENTER", 0, 0)
        if path:find("TigerQuartermaster", 1, true) then Client.method(icon, "SetVertexColor", unpack(C.ink)) end
        return icon
    end
    local timer_icon = action_icon(timer, "Raid timers", "Interface\\AddOns\\TigerQuartermaster\\Media\\timer")
    local ready_icon = action_icon(ready, "Ready check", "Interface\\AddOns\\TigerQuartermaster\\Media\\ready")
    local check_icon = action_icon(pull_check, "Pull check", "Interface\\AddOns\\TigerQuartermaster\\Media\\pullcheck")
    -- Reserve the label space once, before the secure buttons get their anchors.
    for _, night in ipairs(ctx.nights() or {}) do
        for _, item in ipairs(ctx.bosses(night.key) or {}) do
            Client.method(boss.label, "SetText", item.boss)
            BOSS_W = math.max(BOSS_W, math.ceil(Client.method(boss.label, "GetUnboundedStringWidth") or 0) + 34)
        end
    end
    Client.method(boss.label, "SetText", "Choose boss")
    for _, action in ipairs({ready, pull_check, timer}) do ACTION_W = math.max(ACTION_W, action.fallback or 0) end
    local RIGHT_X = PAD + BOSS_W + 8
    local RIGHT_W = 3 * ACTION_W + 2 * GAP
    Client.method(frame, "SetWidth", RIGHT_X + RIGHT_W + PAD + 24)
    local function place(b, x, y, w)
        Client.method(b.button, "SetPoint", "TOPLEFT", frame, "TOPLEFT", x, -y)
        Client.method(b.button, "SetWidth", w)
    end
    place(boss, PAD, PAD, BOSS_W)
    Client.method(boss.label, "SetWidth", BOSS_W - 34)
    place(pull, RIGHT_X, PAD, RIGHT_W - CARET_W)
    place(pull_len, RIGHT_X + RIGHT_W - CARET_W, PAD, CARET_W)
    for i, action in ipairs({ready, pull_check, timer}) do place(action, RIGHT_X + (i - 1) * (ACTION_W + GAP), ROW2, ACTION_W) end
    -- A longer name can arrive after the protected anchors are fixed.
    -- Scroll the label by whole UTF-8 characters. Keep the full name in the menu.
    local available = BOSS_W - 34
    local function overflow()
        local width = Client.method(boss.label, "GetUnboundedStringWidth")
        return width and width > available or Client.method(boss.label, "IsTruncated")
    end
    Client.method(boss.button, "EnableMouseWheel", true)
    Client.method(boss.button, "SetScript", "OnMouseWheel", function(_, delta)
        if not view.long_boss then return end
        local name, pos = view.boss_name, view.boss_start
        for _ = 1, 4 do
            if delta < 0 then
                if not overflow() then break end
                pos = name:find("[^\128-\191]", pos + 1) or pos
            else
                if pos == 1 then break end
                repeat pos = pos - 1 until pos == 1 or not name:find("^[\128-\191]", pos)
            end
            Client.method(boss.label, "SetText", name:sub(pos))
        end
        view.boss_start = pos
    end)
    -- Secure buttons of the game, because the client blocks raid markers from addon code.
    -- Draw one connected control strip behind the 9 marker cells with crisp 1px black gaps between them.
    local marker_strip = Client.safe_color_texture(frame, "BORDER", unpack(C.control))
    if marker_strip then
        Client.method(marker_strip, "SetPoint", "TOPLEFT", frame, "TOPLEFT", PAD, -ROW2)
        Client.method(marker_strip, "SetSize", BOSS_W, BTN_H)
    end
    local markers = {}
    local MARK_W = BOSS_W / (#RaidTools.MARKERS + 1)
    for slot = 1, #RaidTools.MARKERS do
        local gap = K.make_line(frame, "v", 1, C.stroke, "ARTWORK")
        if gap then
            Client.method(gap, "SetPoint", "TOPLEFT", frame, "TOPLEFT", PAD + slot * MARK_W, -ROW2)
            Client.method(gap, "SetHeight", BTN_H)
        end
    end
    local function marker_button(index, slot, title, icon_path, tip_line)
        local b = Client.create_marker_button(api, frame, index)
        if not b then return end
        local icon, glyph
        Client.method(b, "SetSize", MARK_W, BTN_H)
        Client.method(b, "SetPoint", "TOPLEFT", frame, "TOPLEFT", PAD + (slot - 1) * MARK_W, -ROW2)
        if icon_path then
            icon = Client.safe_icon_texture(b, "OVERLAY")
            Client.method(icon, "SetTexture", icon_path)
            Client.method(icon, "SetSize", 20, 20)
            Client.method(icon, "SetPoint", "CENTER", b, "CENTER", 0, 0)
        else
            glyph = K.make_icon(b, "clear", 16)
        end
        local hover = Client.safe_color_texture(b, "HIGHLIGHT", Client.channels(C.white, K.tokens.alpha.hover))
        Client.method(hover, "SetAllPoints", b)
        Client.method(b, "HookScript", "OnEnter", function(self)
            if glyph then Client.method(glyph, "SetVertexColor", unpack(K.CLOSE_HOVER)) end
            tooltip(api, self, title, ctx.has_target() and (tip_line or "Click to mark your target.")
                or "Select a target first.")
        end)
        Client.method(b, "HookScript", "OnLeave", function()
            if glyph then Client.method(glyph, "SetVertexColor", unpack(K.CLOSE_REST)) end
            Client.hide_item_tooltip(api)
        end)
        markers[#markers + 1] = {button = b, icon = icon, glyph = glyph}
        if view._hook_marker_hover then view._hook_marker_hover(b) end
    end
    function view:ensure_markers()
        if #markers > 0 or combat_locked(api) then return end
        for i, marker in ipairs(RaidTools.MARKERS) do
            marker_button(marker.index, i, marker.name, "Interface\\TargetingFrame\\UI-RaidTargetingIcon_" .. marker.index)
        end
        marker_button(0, #RaidTools.MARKERS + 1, "Clear target marker", nil, "Clear the marker on your current target.")
        view._quiet, view._last_target = nil, nil
    end
    view:ensure_markers()

    local function bar_unlocked()
        return (mover and mover.unlocked and mover.unlocked()) or EDIT.on == true
    end
    function view:apply_style()
        local ui = (ctx.hud_prefs and ctx.hud_prefs()) or ctx.prefs()
        local pct = K.effective_hud_bg(ui, "lead_bar")
        K.set_surface_alpha(frame, pct, bar_unlocked())
        local face = K.effective_hud_font(api, ui)
        local ol = K.hud_outline_active(ui, pct)
        Client.apply_hud_font(api, boss.label, K.tokens.type.section, face, ol)
        Client.apply_hud_font(api, pull.label, K.tokens.type.action, face, ol)
        for _, control in ipairs({ready, pull_check, timer}) do
            Client.apply_hud_font(api, control.label, K.tokens.type.action, face, ol)
        end
    end

    function view:sync_lock()
        self.locked = not bar_unlocked()
        self:apply_style()
        if self.refresh_quiet then self:refresh_quiet() end
        if not combat_locked(api) and not self._mouse_enabled then
            self._mouse_enabled = true
            Client.method(frame, "EnableMouse", true)
        end
    end

    function view:set_locked(value)
        if mover and mover.set_unlocked then mover.set_unlocked(not value) end
        self:sync_lock()
    end

    -- Dim only child regions of secure marker buttons so combat never calls a method on SecureActionButtonTemplate.
    local function set_marker_alpha(m, alpha)
        if m.icon then Client.method(m.icon, "SetAlpha", alpha) end
        if m.glyph then
            if type(m.glyph.SetAlpha) == "function" then Client.method(m.glyph, "SetAlpha", alpha) end
            if m.glyph.lines then
                for _, line in ipairs(m.glyph.lines) do Client.method(line, "SetAlpha", alpha) end
            end
            if m.glyph.text then Client.method(m.glyph.text, "SetAlpha", alpha) end
        end
    end

    local function set_region_alpha(control, alpha)
        if control.label then Client.method(control.label, "SetAlpha", alpha) end
        if control.bg then Client.method(control.bg, "SetAlpha", alpha) end
    end

    local hover_set = {}
    local bar_controls = {boss, pull, pull_len, ready, pull_check, timer}
    local function mouse_over_bar()
        if next(hover_set) ~= nil then return true end
        if Client.method(frame, "IsMouseOver") == true then return true end
        if Client.method(gear, "IsMouseOver") == true then return true end
        if mover and mover.lock_button and Client.method(mover.lock_button, "IsMouseOver") == true then return true end
        for i = 1, #bar_controls do
            if Client.method(bar_controls[i].button, "IsMouseOver") == true then return true end
        end
        for i = 1, #markers do
            if Client.method(markers[i].button, "IsMouseOver") == true then return true end
        end
        return false
    end

    local function apply_quiet_state(quiet, target)
        if view._quiet == quiet and view._last_target == target then return end
        view._quiet = quiet
        view._last_target = target
        local region_alpha = quiet and 0.60 or 1
        for i = 1, #bar_controls do
            set_region_alpha(bar_controls[i], region_alpha)
        end
        if boss_arrow then Client.method(boss_arrow, "SetAlpha", region_alpha) end
        if pull_len_caret then Client.method(pull_len_caret, "SetAlpha", region_alpha) end
        if ready_icon then Client.method(ready_icon, "SetAlpha", region_alpha) end
        if check_icon then Client.method(check_icon, "SetAlpha", region_alpha) end
        if timer_icon then Client.method(timer_icon, "SetAlpha", region_alpha) end
        local marker_alpha = target and 1 or (quiet and 0.45 * 0.60 or 0.45)
        for i = 1, #markers do set_marker_alpha(markers[i], marker_alpha) end
    end
    function view:refresh_quiet()
        local target = ctx.has_target() == true
        local over = mouse_over_bar()
        local menu_open = menu and menu.frame and Client.method(menu.frame, "IsShown") == true
        local unlocked = bar_unlocked()
        local show_gear = unlocked or over
        if show_gear ~= self._gear_shown then
            self._gear_shown = show_gear
            Client.method(gear, show_gear and "Show" or "Hide")
        end
        local quiet = (not unlocked) and not target and not self._last_has_timer and not over and not menu_open
        apply_quiet_state(quiet, target)
    end
    local function hook_hover(widget)
        Client.method(widget, "HookScript", "OnEnter", function(self)
            hover_set[self] = true
            view:refresh_quiet()
        end)
        Client.method(widget, "HookScript", "OnLeave", function(self)
            hover_set[self] = nil
            view:refresh_quiet()
        end)
    end
    hook_hover(frame)
    hook_hover(gear)
    if mover and mover.lock_button then hook_hover(mover.lock_button) end
    if mover then mover.on_lock_changed = function() view:sync_lock() end end
    Client.method(frame, "HookScript", "OnHide", function()
        for k in pairs(hover_set) do hover_set[k] = nil end
    end)
    for i = 1, #bar_controls do hook_hover(bar_controls[i].button) end
    for i = 1, #markers do hook_hover(markers[i].button) end
    view.is_quiet = function() return view._quiet == true end
    view._hook_marker_hover = hook_hover
    view:sync_lock()

    function view:render(st, now)
        local pick = ctx.current_pick()
        local item = pick and ctx.find(pick.night, pick.boss_key)
        local name = item and item.boss or "Choose boss"
        if name ~= view.boss_name then
            view.boss_name, view.boss_start = name, 1
            Client.method(boss.label, "SetText", name)
            view.long_boss = overflow()
        end
        view.night = item and ctx.night_label(item.night)
        local in_combat = combat_locked(api)
        local blocked = Client.chat_lockdown(api)
        if view.blocked ~= blocked then
            view.blocked = blocked
            for _, control in ipairs({boss, pull, pull_check}) do
                control.button.qmReason = blocked and "The game blocks addon messages now." or nil
                Client.method(control.button, blocked and "Disable" or "Enable")
                Client.method(control.button, "SetAlpha", blocked and 0.45 or 1)
            end
        end
        local running = st.pull ~= nil
        if view.pull_running ~= running then
            if running then K.style_choice_button(pull, "tab", true) else K.set_primary(pull) end
        end
        view.pull_running = running
        if st.pull then
            local left = math.max(0, st.pull.ends - now)
            Client.method(pull.label, "SetText", "Cancel " .. math.ceil(left))
            Client.method(track, "SetWidth", math.max(1, (Client.method(pull.button, "GetWidth") or RIGHT_W) * left / st.pull.len))
            Client.method(track, "Show")
            if not in_combat then
                Client.method(pull.button, "SetWidth", RIGHT_W)
                Client.method(pull_len.button, "Hide")
            end
        else
            Client.method(track, "Hide")
            Client.method(pull.label, "SetText", "Pull " .. ctx.pull_length())
            if not in_combat then
                Client.method(pull.button, "SetWidth", RIGHT_W - CARET_W)
                Client.method(pull_len.button, "Show")
            end
        end
        -- Keep the stale check visible until the next check.
        local function mark(b, on)
            if on then K.set_border_color(b.border, Client.channels(C.brand, 0.95)) else K.set_border_color(b.border, unpack(C.edge)) end
        end
        mark(pull_check, ctx.check_old())
        if not in_combat then
            Client.method(pull_check.button, ctx.enabled("pull_check") and "Show" or "Hide")
        end
        local checking = ctx.check() and now < ctx.check().ends
        Client.method(check_icon, checking and "Hide" or "Show")
        Client.method(pull_check.label, "SetText", checking and tostring(math.max(1, math.ceil(ctx.check().ends - now))) or (check_icon and "" or "Pull check"))
        local cooling = st.ready_until and now < st.ready_until or false
        Client.method(ready_icon, cooling and "Hide" or "Show")
        Client.method(ready.label, "SetText", cooling and tostring(math.ceil(st.ready_until - now)) or (ready_icon and "" or "Ready check"))
        if view._last_ready_cooling ~= cooling then
            view._last_ready_cooling = cooling
            Client.method(ready.button, cooling and "Disable" or "Enable")
        end
        local has_timer = running or st["break"] ~= nil or #(st.custom or {}) > 0 or checking
        self._last_has_timer = has_timer
        self:refresh_quiet()
    end

    Client.method(frame, "Hide")
    return view
end

----------------------------------------------------------------------------------------------
-- Gear check
----------------------------------------------------------------------------------------------

RaidTools.GEAR_WAIT = 8
RaidTools.POPUP_STAY = 20
RaidTools.LOW_DURABILITY = 40
-- Shirt and tabard are left out.
RaidTools.GEAR_SLOTS = {
    {slot = 1, name = "Head"}, {slot = 2, name = "Neck"}, {slot = 3, name = "Shoulder"}, {slot = 15, name = "Back"},
    {slot = 5, name = "Chest"}, {slot = 9, name = "Wrist"}, {slot = 10, name = "Hands"}, {slot = 6, name = "Waist"},
    {slot = 7, name = "Legs"}, {slot = 8, name = "Feet"}, {slot = 11, name = "Finger"}, {slot = 12, name = "Finger"},
    {slot = 13, name = "Trinket"}, {slot = 14, name = "Trinket"}, {slot = 16, name = "Main hand"}, {slot = 17, name = "Off hand"},
    {slot = 18, name = "Ranged"},
}
local SLOT_NAMES, SLOT_ORDER = {}, {}
for i, s in ipairs(RaidTools.GEAR_SLOTS) do
    SLOT_NAMES[s.slot], SLOT_ORDER[s.slot] = s.name, i
end
local function gear_slot_less(a, b)
    return (SLOT_ORDER[a.slot] or 99) < (SLOT_ORDER[b.slot] or 99)
end
local ALWAYS_ENCHANT = {[1] = true, [15] = true, [5] = true, [9] = true, [10] = true, [7] = true, [8] = true, [16] = true}
local NEVER_EMPTY = {[1] = true, [2] = true, [3] = true, [15] = true, [5] = true, [9] = true, [10] = true, [6] = true, [7] = true,
    [8] = true, [11] = true, [12] = true, [13] = true, [14] = true, [16] = true}

-- Neck, shoulders, rings and trinkets do not count. Shoulders take only a small resistance enchant
-- from Argent Dawn in this game version, so a missing one is no fault. An off hand takes one when it is
-- a shield or a weapon; a ranged weapon when it is a bow, gun or crossbow (not a wand, thrown
-- weapon or relic).
function RaidTools.can_enchant(row)
    if not row.item_id then return false end
    if ALWAYS_ENCHANT[row.slot] then return true end
    if row.slot == 17 then
        return row.equip_loc == "INVTYPE_SHIELD" or row.equip_loc == "INVTYPE_WEAPON" or row.equip_loc == "INVTYPE_WEAPONOFFHAND"
    end
    if row.slot == 18 then
        if row.equip_loc == "INVTYPE_RANGED" then return true end
        return row.equip_loc == "INVTYPE_RANGEDRIGHT" and row.subclass_id ~= 19
    end
    return false
end

-- Adds .flags to each row and gives the summary. A flag is {level = "fix" or "look", text}.
function RaidTools.gear_flags(rows)
    local low = RaidTools.LOW_DURABILITY
    local summary = {fix = 0, look = 0, lines = {}, missing = {}}
    for _, row in ipairs(rows) do
        local flags = {}
        local name = SLOT_NAMES[row.slot] or ("Slot " .. row.slot)
        if not row.item_id then
            if NEVER_EMPTY[row.slot] then flags[#flags + 1] = {level = "fix", urgency = 3, text = "Empty slot", long = name .. ": the slot is empty."} end
        else
            if RaidTools.can_enchant(row) and (row.enchant_id or 0) == 0 then
                -- Head and legs enchants need reputation or rare items, so they are a "look".
                local level = (row.slot == 1 or row.slot == 7) and "look" or "fix"
                flags[#flags + 1] = {level = level, urgency = level == "fix" and 4 or 5, text = "No enchant", long = name .. ": no enchant."}
                summary.missing[name] = (summary.missing[name] or 0) + 1
            end
            if row.durability == 0 then
                flags[#flags + 1] = {level = "fix", urgency = 1, durability = 0, text = "Broken", long = name .. ": broken."}
            elseif row.durability and row.durability < low then
                flags[#flags + 1] = {level = "look", urgency = 2, durability = row.durability, text = "Dur. " .. row.durability .. "%", long = name .. ": durability " .. row.durability .. "%."}
            end
        end
        row.flags = flags
        for _, f in ipairs(flags) do
            summary[f.level] = summary[f.level] + 1
            summary.lines[#summary.lines + 1] = {level = f.level, urgency = f.urgency, durability = f.durability, text = f.long, order = #summary.lines}
        end
    end
    -- Broken or low durability first, then empty slot, then enchant, then slot order.
    table.sort(summary.lines, function(a, b)
        if a.urgency ~= b.urgency then return a.urgency < b.urgency end
        if a.durability and b.durability and a.durability ~= b.durability then return a.durability < b.durability end
        return a.order < b.order
    end)
    return summary
end

-- Average item level of the equipped items. A two-handed weapon counts two times.
function RaidTools.item_level(rows)
    local sum, n = 0, 0
    for _, row in ipairs(rows) do
        if row.level and row.level > 0 then
            local weight = (row.slot == 16 and row.equip_loc == "INVTYPE_2HWEAPON") and 2 or 1
            sum, n = sum + row.level * weight, n + weight
        end
    end
    if n == 0 then return nil end
    return math.floor(sum / n * 10 + 0.5) / 10
end

-- Answer in two parts, because 17 slots do not fit in one message:
-- G1|a|<nonce>|<part>|<CLASS>|<slot>.<item>.<enchant>[.<durability>],...  and in part 2 also w.<id>.<min>.<id>.<min>
function RaidTools.encode_gear(nonce, class, rows, buffs)
    local parts = {{}, {}}
    for i, row in ipairs(rows) do
        local entry = row.slot .. "." .. (row.item_id or 0) .. "." .. (row.enchant_id or 0)
        if row.durability and row.durability < 100 then entry = entry .. "." .. row.durability end
        table.insert(parts[i <= 9 and 1 or 2], entry)
    end
    buffs = buffs or {}
    local m, o = buffs.main or {id = 0, minutes = 0}, buffs.off or {id = 0, minutes = 0}
    table.insert(parts[2], "w." .. m.id .. "." .. m.minutes .. "." .. o.id .. "." .. o.minutes)
    local out = {}
    local safe_class = type(class) == "string" and class:match("^%u+$") or "UNKNOWN"
    for p = 1, 2 do
        local body = "G1|a|" .. nonce .. "|" .. p .. "|" .. safe_class .. "|" .. table.concat(parts[p], ",")
        if #body + #RaidTools.PREFIX + 1 > 255 then return nil end
        out[p] = body
    end
    return out
end

function RaidTools.decode_gear(body)
    if type(body) ~= "string" or #body > 250 then return nil end
    local nonce, part, class, list = body:match("^G1|a|(%d%d%d%d)|([12])|(%u+)|([%d%.,w]+)$")
    if not nonce then return nil end
    local out = {nonce = nonce, part = tonumber(part), class = class, slots = {}}
    for entry in list:gmatch("[^,]+") do
        local a, b, c, d = entry:match("^w%.(%d+)%.(%d+)%.(%d+)%.(%d+)$")
        if a then
            out.buffs = {main = {id = tonumber(a), minutes = tonumber(b)}, off = {id = tonumber(c), minutes = tonumber(d)}}
        else
            local slot, item, ench, dur = entry:match("^(%d+)%.(%d+)%.(%d+)%.?(%d*)$")
            if not slot or not SLOT_NAMES[tonumber(slot)] then return nil end
            out.slots[#out.slots + 1] = {slot = tonumber(slot), item_id = tonumber(item) ~= 0 and tonumber(item) or nil,
                enchant_id = tonumber(ench), durability = dur ~= "" and tonumber(dur) or 100}
        end
    end
    return out
end

----------------------------------------------------------------------------------------------
-- Fight recap
----------------------------------------------------------------------------------------------

RaidTools.RECAP_MAX = 80
RaidTools.CHECK_RECENT = 600
-- A reload that was asked for with Reload for full log opens the Recap again if it comes within 10 minutes.
RaidTools.REOPEN_TTL = 600

-- A death report: R1|d|<pull key>|<seconds into the pull>[|<ready 1/0>[|<ready items>]].
-- The pull key is the encounter ID and the difficulty, so every PC in the raid makes the same key.
-- ready is the own survival check of the dead player: 1 or 0, or nothing when the player has none.
-- items is an optional list of up to 3 ready defense/potion names (comma-separated, no pipes).
function RaidTools.encode_death(key, secs, ready, items)
    if type(key) ~= "string" or not key:match("^%d+:%d+$") then return nil end
    local body = "R1|d|" .. key .. "|" .. math.max(0, math.floor(secs or 0)) .. (type(ready) == "boolean" and (ready and "|1" or "|0") or "")
    if ready == true and type(items) == "table" and #items > 0 then
        local clean = {}
        for _, item in ipairs(items) do
            if type(item) == "string" and item ~= "" and not item:find("[|%c,]") and #clean < 3 then
                clean[#clean + 1] = item:sub(1, 24)
            end
        end
        if #clean > 0 then
            local with_items = body .. "|" .. table.concat(clean, ",")
            if #with_items + #RaidTools.PREFIX + 1 <= 255 then body = with_items end
        end
    end
    return body
end

-- The same key on every PC for one encounter. A report is used only while that pull runs.
function RaidTools.pull_key(encounter_id, difficulty)
    return tostring(math.floor(tonumber(encounter_id) or 0)) .. ":" .. tostring(math.floor(tonumber(difficulty) or 0))
end

function RaidTools.decode_death(body)
    if type(body) ~= "string" then return nil end
    local key, secs, ready, raw_items = body:match("^R1|d|(%d+:%d+)|(%d+)|(1)|([^|%c]+)$")
    if not key then key, secs, ready = body:match("^R1|d|(%d+:%d+)|(%d+)|([01])$") end
    if not key then key, secs = body:match("^R1|d|(%d+:%d+)|(%d+)$") end
    if not key then return nil end
    local flag, ready_items
    if ready then flag = ready == "1" end
    if raw_items and flag == true then
        ready_items = {}
        for item in raw_items:gmatch("[^,]+") do
            local trimmed = item:gsub("^%s+", ""):gsub("%s+$", "")
            if trimmed ~= "" and #ready_items < 3 then ready_items[#ready_items + 1] = trimmed end
        end
        if #ready_items == 0 then ready_items = nil end
    end
    return {key = key, secs = tonumber(secs), ready = flag, ready_items = ready_items}
end

-- Per boss: pulls, kills, the best (shortest) kill.
function RaidTools.boss_stats(pulls)
    local by, order = {}, {}
    for _, p in ipairs(pulls) do
        local b = by[p.boss]
        if not b then b = {boss = p.boss, pulls = 0, kills = 0, results = {}}; by[p.boss] = b; order[#order + 1] = b end
        b.pulls = b.pulls + 1
        b.results[b.pulls] = p.result
        if p.result == "kill" then
            b.kills = b.kills + 1
            if p.duration and (not b.best or p.duration < b.best) then b.best = p.duration end
        end
        if p.result == "wipe" and type(p.boss_pct) == "number" and (not b.best_pct or p.boss_pct < b.best_pct) then b.best_pct = p.boss_pct end
        if p.first_death and (not b.first) then b.first = {} end
        if p.first_death then table.insert(b.first, {pull = p.number, secs = p.first_death.secs, name = p.first_death.name}) end
    end
    return order
end

----------------------------------------------------------------------------------------------
-- Fight recap, live data of a pull. Pure helpers; the controller reads the game and calls them.
----------------------------------------------------------------------------------------------

RaidTools.RECAP_LIST_MAX = 40
RaidTools.RECAP_SNAPSHOT_MAX = 12
RaidTools.RECAP_POLL = 0.5
RaidTools.HEALER_CLASSES = {PRIEST = true, PALADIN = true, DRUID = true, SHAMAN = true}
RaidTools.RAID_CD_GROUPS = {{key = "bres", label = "Battle res"}, {key = "def", label = "Defensives"}, {key = "util", label = "Utility"}}

-- Health as a whole percent. A boss that lives never shows 0, and never more than 100.
function RaidTools.health_pct(cur, max)
    if type(cur) ~= "number" or type(max) ~= "number" or max <= 0 then return nil end
    if cur <= 0 then return 0 end
    return math.min(100, math.max(1, math.floor(cur * 100 / max + 0.5)))
end

-- The lowest boss health of the wipes of one boss. Nil when no wipe has a value.
-- skip is a pull to leave out (the pull that is shown), so a new best is not compared with itself.
function RaidTools.best_wipe(pulls, boss, skip)
    local best
    for _, p in ipairs(pulls or {}) do
        if p ~= skip and p.boss == boss and p.result == "wipe" and type(p.boss_pct) == "number" and (not best or p.boss_pct < best.boss_pct) then
            best = p
        end
    end
    return best and best.boss_pct, best and best.number
end

function RaidTools.best_pct(pulls, boss, skip)
    return (RaidTools.best_wipe(pulls, boss, skip))
end

-- The enrage time of a strategy in seconds. The game gives no enrage time, so a lead writes it in the
-- strategy: the first summary, phase name, phase line or cooldown "when" with the word enrage or
-- berserk and a time m:ss ("Enrage 10:00", "berserk at 8:30").
function RaidTools.parse_enrage(item)
    if type(item) ~= "table" then return nil end
    local function secs_of(text)
        if type(text) ~= "string" then return nil end
        local lower = text:lower()
        -- The time after the word: "Tank swap at 2:00, enrage at 10:00" gives 10:00.
        local m, s = lower:match("enrage%D-(%d+):(%d%d)")
        if not m then m, s = lower:match("berserk%D-(%d+):(%d%d)") end
        if not m or tonumber(s) > 59 then return nil end
        return tonumber(m) * 60 + tonumber(s)
    end
    local found = secs_of(item.summary)
    if found then return found end
    for _, phase in ipairs(item.phases or {}) do
        found = secs_of(phase.name)
        if found then return found end
        for _, line in ipairs(phase.lines or {}) do
            found = secs_of(line)
            if found then return found end
        end
    end
    for _, cd in ipairs(item.cooldowns or {}) do
        found = secs_of(cd.when)
        if found then return found end
    end
    return nil
end

-- One line about the enrage time of a saved pull. Nil without an enrage time.
function RaidTools.enrage_line(p)
    if type(p.enrage) ~= "number" then return nil end
    local head = "Enrage " .. RaidTools.clock(p.enrage)
    if not p.duration then return head end
    local left = p.enrage - p.duration
    if p.result == "kill" then
        return head .. (left >= 0 and (", killed " .. RaidTools.clock(left) .. " before enrage") or (", killed " .. RaidTools.clock(-left) .. " after enrage"))
    end
    return head .. (left >= 0 and (", " .. RaidTools.clock(left) .. " left at the wipe") or ", the wipe came after enrage")
end

-- The kill time of a pull minus the best earlier kill of the same boss. Nil when there is none.
function RaidTools.kill_diff(pulls, p)
    if not p or p.result ~= "kill" or not p.duration then return nil end
    local best
    for _, q in ipairs(pulls or {}) do
        if q ~= p and q.boss == p.boss and q.result == "kill" and q.duration and (not best or q.duration < best) then best = q.duration end
    end
    return best and (p.duration - best) or nil
end

function RaidTools.kill_text(p)
    if p.result ~= "kill" then return nil end
    if p.first_kill then return "First kill of this boss" end
    local d = p.kill_diff
    if type(d) ~= "number" then return nil end
    if d > 0 then return RaidTools.clock(d) .. " slower than the best kill" end
    if d < 0 then return RaidTools.clock(-d) .. " faster than the previous best" end
    return "Same time as the best kill"
end

-- Healers: the players with the healer role, or when nobody has it, the classes that can heal.
-- members: {name, class, role}. It returns the list and true when the list is by class.
function RaidTools.pick_healers(members)
    local by_role, by_class = {}, {}
    for _, m in ipairs(members or {}) do
        if m.role == "HEALER" then by_role[#by_role + 1] = m
        elseif RaidTools.HEALER_CLASSES[m.class] then by_class[#by_class + 1] = m end
    end
    if #by_role > 0 then return by_role, false end
    return by_class, true
end

-- A mana snapshot. entries: {name, pct}. Nil when there is no entry.
RaidTools.RECAP_MANA_MAX = 15

function RaidTools.mana_snapshot(label, secs, entries, by_class)
    local list, sum = {}, 0
    for _, e in ipairs(entries or {}) do
        if #list >= RaidTools.RECAP_MANA_MAX then break end
        list[#list + 1] = {name = e.name, pct = e.pct}
        sum = sum + e.pct
    end
    if #list == 0 then return nil end
    return {label = label, secs = secs, avg = math.floor(sum / #list + 0.5), healers = list, by_class = by_class and true or false}
end

function RaidTools.mana_line(s)
    local low
    for _, h in ipairs(s.healers or {}) do if not low or h.pct < low.pct then low = h end end
    return s.label .. " " .. RaidTools.clock(s.secs or 0) .. "  avg " .. s.avg .. "%" .. (low and #s.healers > 1 and ("  low " .. low.name .. " " .. low.pct .. "%") or "")
end

-- Who is not ready at the pull. is_dead(member) and in_range(member) are optional game reads. Each
-- player is in one list: offline, dead, not here (other zone), out of range.
function RaidTools.not_ready(members, self_name, is_dead, in_range)
    local out = {offline = {}, dead = {}, away = {}, range = {}}
    local self_zone
    for _, m in ipairs(members or {}) do if m.name == self_name then self_zone = m.zone end end
    local function add(list, name) if #list < RaidTools.RECAP_LIST_MAX then list[#list + 1] = name end end
    for _, m in ipairs(members or {}) do
        if m.name ~= self_name then
            if m.online == false then add(out.offline, m.name)
            elseif m.dead or (is_dead and is_dead(m)) then add(out.dead, m.name)
            elseif type(self_zone) == "string" and self_zone ~= "" and type(m.zone) == "string" and m.zone ~= "" and m.zone ~= self_zone then add(out.away, m.name)
            elseif in_range and in_range(m) == false then add(out.range, m.name) end
        end
    end
    return out
end

function RaidTools.not_ready_count(nr)
    if type(nr) ~= "table" then return 0 end
    return #(nr.offline or {}) + #(nr.dead or {}) + #(nr.away or {}) + #(nr.range or {})
end

-- The boss target changed to a player who is not a tank. state: {last, first}. tanks: set of names;
-- when it is empty, the first player that the boss targets is the tank. It returns the name or nil.
function RaidTools.aggro_step(state, target, tanks, is_member)
    if type(target) ~= "string" then return nil end
    if state.first == nil and is_member(target) then state.first = target end
    local changed = target ~= state.last
    state.last = target
    if not changed or not is_member(target) then return nil end
    if next(tanks) ~= nil then
        if tanks[target] then return nil end
    elseif target == state.first then
        return nil
    end
    return target
end

function RaidTools.cooldown_counts(rows, t)
    local out = {bres = 0, def = 0, util = 0, tank = 0, healer = 0, total = 0}
    for _, row in pairs(rows or {}) do
        local a = RaidTools.ABILITY_BY_KEY[row.key]
        if a and a.role and RaidTools.bar_state(row, t) == "ready" then
            out[a.group] = out[a.group] + 1
            out[a.role] = out[a.role] + 1
            out.total = out.total + 1
        end
    end
    return out
end

function RaidTools.is_raid_cooldown(key)
    local a = RaidTools.ABILITY_BY_KEY[key]
    return a ~= nil and (a.group == "bres" or a.group == "def" or a.group == "util")
end

-- The first death of a pull as text, and the player that the boss was on most often.
local function aggro_top(aggro)
    local counts, top, top_n = {}, nil, 0
    for _, a in ipairs(aggro or {}) do
        counts[a.name] = (counts[a.name] or 0) + 1
        if counts[a.name] > top_n then top, top_n = a.name, counts[a.name] end
    end
    return top, top_n
end

-- One or two chat lines for the lead after a pull.
function RaidTools.chat_summary(p, pulls)
    local head = (p.result == "kill" and "Kill " or "Wipe ") .. (p.duration and RaidTools.clock(p.duration) or "--")
    if p.result == "wipe" and p.boss_pct then
        head = head .. " at " .. p.boss_pct .. "%"
        local best = RaidTools.best_pct(pulls, p.boss, p)
        if best and p.boss_pct < best then head = head .. " (new best)"
        elseif best then head = head .. " (best " .. best .. "%)" end
    elseif p.result == "kill" then
        local text = RaidTools.kill_text(p)
        if text then head = head .. " (" .. text:lower() .. ")" end
    end
    local n = #(p.deaths or {})
    local parts = {head .. ".", n == 0 and "No deaths." or (n .. (n == 1 and " death" or " deaths") .. (p.first_death and (", first: " .. p.first_death.name .. " " .. RaidTools.clock(p.first_death.secs)) or "") .. ".")}
    local nr = RaidTools.not_ready_count(p.not_ready)
    if nr > 0 then parts[#parts + 1] = "Not ready: " .. nr .. "." end
    local top, top_n = aggro_top(p.aggro)
    if top then parts[#parts + 1] = "Boss on " .. top .. " " .. top_n .. "x." end
    return table.concat(parts, " ")
end

-- Facts about one pull, in plain words. No blame. At most RECAP_SIGNAL_MAX lines, always in this order:
-- first death, death cluster, boss off the tanks, healer mana, unused cooldowns, pull check, enrage or best kill.
RaidTools.RECAP_SIGNAL_MAX = 4
RaidTools.CLUSTER_DEATHS = 4
RaidTools.CLUSTER_SECS = 10

-- The most deaths inside CLUSTER_SECS: count and start time. Nil below CLUSTER_DEATHS.
local function death_cluster(deaths)
    local sorted = {}
    for _, d in ipairs(deaths) do sorted[#sorted + 1] = d end
    table.sort(sorted, function(a, b) return a.secs < b.secs end)
    local best_n, best_at, from = 0, nil, 1
    for i = 1, #sorted do
        while sorted[i].secs - sorted[from].secs > RaidTools.CLUSTER_SECS do from = from + 1 end
        if i - from + 1 > best_n then best_n, best_at = i - from + 1, sorted[from].secs end
    end
    if best_n >= RaidTools.CLUSTER_DEATHS then return best_n, best_at end
end

function RaidTools.pull_signals(p, pulls)
    local out = {}
    local function add(text) if #out < RaidTools.RECAP_SIGNAL_MAX then out[#out + 1] = text end end
    local deaths = p.deaths or {}
    local first = p.first_death or deaths[1]
    if first then
        local role = first.role and RaidTools.ROLE_NAMES[first.role]
        add("First death: " .. first.name .. (role and (", " .. role:lower()) or "") .. " at " .. RaidTools.clock(first.secs)
            .. ".")
    end
    local n, at = death_cluster(deaths)
    if n then add(n .. " deaths in " .. RaidTools.CLUSTER_SECS .. " s, from " .. RaidTools.clock(at) .. ".") end
    local aggro = p.aggro or {}
    if #aggro > 0 then
        add("Boss went to a non-tank " .. count_text(#aggro, "time", "times") .. ". First: " .. aggro[1].name .. " at " .. RaidTools.clock(aggro[1].secs) .. ".")
    end
    local mana = p.mana and p.mana[#p.mana]
    if mana then
        local low
        for _, h in ipairs(mana.healers or {}) do if not low or h.pct < low.pct then low = h end end
        if mana.avg < RaidTools.HEALER_LOW then add("Healer mana at the end: " .. mana.avg .. "%.")
        elseif low and low.pct < RaidTools.HEALER_LOW then add("Healer mana at the end: " .. low.name .. " " .. low.pct .. "%.") end
    end
    if p.result == "wipe" and p.cds then
        local used, parts = {}, {}
        for _, u in ipairs(p.cds.used or {}) do used[u.group] = (used[u.group] or 0) + 1 end
        for _, g in ipairs(RaidTools.RAID_CD_GROUPS) do
            local left = ((p.cds.ready or {})[g.key] or 0) - (used[g.key] or 0)
            if left > 0 then parts[#parts + 1] = g.label .. " " .. left end
        end
        if #parts > 0 then add("Ready but not used: " .. table.concat(parts, ", ") .. ".") end
    end
    local check = p.check
    if check and (check.fix or 0) + (check.none or 0) > 0 then
        local parts = {}
        if (check.fix or 0) > 0 then parts[#parts + 1] = check.fix .. " not ready" end
        if (check.none or 0) > 0 then parts[#parts + 1] = check.none .. " no answer" end
        add("Pull check before the pull: " .. table.concat(parts, ", ") .. ".")
    end
    local tail
    if p.result == "kill" then
        local diff = p.kill_diff
        if diff == nil and not p.first_kill then diff = RaidTools.kill_diff(pulls, p) end
        tail = RaidTools.kill_text({result = "kill", first_kill = p.first_kill, kill_diff = diff})
        if tail then tail = tail .. "." end
    end
    tail = tail or RaidTools.enrage_line(p)
    if tail then add(tail:sub(-1) == "." and tail or (tail .. ".")) end
    return out
end

-- The header of the detail panel: title, result word, one meta line. Plain text; the panel adds color.
-- live_secs is the time of a pull that still runs.
function RaidTools.detail_head(p, pulls, live_secs)
    local head = {title = p.boss, pull = "Pull " .. p.number, tone = RaidTools.pull_state(p, live_secs)}
    head.word = RaidTools.pull_result_word(p, live_secs)
    local n = #(p.deaths or {})
    head.started = "started " .. (p.clock or "--")
    local parts = {RaidTools.clock(p.duration or live_secs or 0), n == 0 and "no deaths" or count_text(n, "death", "deaths")}
    if p.result == "wipe" then
        local best, number = RaidTools.best_wipe(pulls, p.boss, p)
        if best then
            parts[#parts + 1] = p.boss_pct and p.boss_pct < best and "new best" or ("best " .. best .. "% (#" .. number .. ")")
        elseif p.boss_pct then
            parts[#parts + 1] = "new best"
        end
    end
    head.meta = table.concat(parts, ", ")
    return head
end

-- "kill", "wipe" or "live". A pull with no result is live only while it runs (live_secs is set for it).
-- An old pull that never got its end reads as a wipe.
function RaidTools.pull_state(p, live_secs)
    if p.result == "kill" or p.result == "wipe" then return p.result end
    return live_secs ~= nil and "live" or "wipe"
end

-- The seconds of the last thing the addon saw in a pull: a death, a boss target change, a raid
-- cooldown or a mana read. A pull that the addon closes late ends at this time and not at the time of now.
function RaidTools.last_event_secs(p)
    local last = 0
    for _, list in ipairs({p.deaths or {}, p.aggro or {}, p.cds and p.cds.used or {}, p.mana or {}}) do
        for _, e in ipairs(list) do
            if type(e.secs) == "number" and e.secs > last then last = e.secs end
        end
    end
    return last
end

-- The result of a pull in one word and a number: "Wipe 31%", "Kill", "Live 1:24".
function RaidTools.pull_result_word(p, live_secs)
    local state = RaidTools.pull_state(p, live_secs)
    if state == "kill" then return "Kill" end
    if state == "wipe" then return p.boss_pct and ("Wipe " .. p.boss_pct .. "%") or "Wipe" end
    return "Live " .. RaidTools.clock(live_secs)
end

-- How far the raid got: 1 for a kill, boss health taken for a wipe. Nil when it is not known.
function RaidTools.pull_progress(p)
    if p.result == "kill" then return 1 end
    if p.result == "wipe" and type(p.boss_pct) == "number" then return math.max(0, math.min(1, (100 - p.boss_pct) / 100)) end
    return nil
end

-- Line 2 of a row of the pull list: the result word, the deaths and the start time.
function RaidTools.pull_row_parts(p, live_secs)
    local n = #(p.deaths or {})
    return {word = RaidTools.pull_result_word(p, live_secs), tone = RaidTools.pull_state(p, live_secs),
        deaths = n == 0 and "no deaths" or count_text(n, "death", "deaths"), clock = p.clock or "", progress = RaidTools.pull_progress(p)}
end

RaidTools.LIST_ROW_H = 43
RaidTools.LIST_HEADER_H = 16

-- The rows of the pull list, newest first, with a date header above the pulls of each day. filter is
-- all, wipe or kill. scope is "tonight" (the pulls of today) or "all". today is "YYYY-MM-DD" or nil; with no date, tonight shows all.
-- boss is an optional exact boss name filter.
function RaidTools.pull_items(pulls, filter, scope, today, boss)
    local items, last = {}, nil
    for i = #pulls, 1, -1 do
        local p = pulls[i]
        local keep = (filter == nil or filter == "all" or p.result == filter)
            and not (scope == "tonight" and today and p.date ~= today)
            and (boss == nil or boss == "all" or p.boss == boss)
        if keep then
            local day = p.date or ""
            if day ~= last then
                last = day
                items[#items + 1] = {kind = "header", h = RaidTools.LIST_HEADER_H,
                    text = p.date and (p.date == today and "Tonight" or p.date_label or p.date) or "Earlier"}
            end
            items[#items + 1] = {kind = "pull", h = RaidTools.LIST_ROW_H, pull = p}
        end
    end
    return items
end

-- Which items show in a box of avail px when the list is scrolled by scroll items. It returns the scroll that
-- fits (the last items fill the box) and the index of the last item that shows.
function RaidTools.list_window(items, scroll, avail)
    local used, first_full = 0, #items + 1
    for i = #items, 1, -1 do
        used = used + items[i].h
        if used > avail then break end
        first_full = i
    end
    scroll = math.max(0, math.min(scroll or 0, first_full - 1))
    local y, last = 0, scroll
    for i = scroll + 1, #items do
        if y + items[i].h > avail then break end
        y = y + items[i].h
        last = i
    end
    return scroll, last
end

RaidTools.STRIP_W = 380
RaidTools.STRIP_MAX = {deaths = 40, bres = 12}

-- The marks of the time strip of a pull. Each mark is an x position in 0..width-2. duration is the length of the
-- strip in seconds. Deaths and battle res go on the same lane.
-- death_roles carries {x, role} for each early death so the UI can draw role icons above the strip.
function RaidTools.strip_marks(p, duration, width)
    width = width or RaidTools.STRIP_W
    local out = {deaths = {}, bres = {}, dim = {}, death_roles = {}}
    local last = 0
    for _, d in ipairs(p.deaths or {}) do last = math.max(last, d.secs or 0) end
    for _, r in ipairs(p.bres or {}) do last = math.max(last, r.secs or 0) end
    local total = math.max(duration or 0, last, 1)
    local function x_of(secs) return math.max(0, math.min(width - 2, math.floor((secs or 0) / total * (width - 2)))) end
    -- The marks after the fall are dim, and so is a Divine Intervention.
    local early, early_idx = {}, {}
    for idx, d in ipairs(RaidTools.death_stages(p.deaths, p.raid_size, p.wipe_called).early) do
        early[d] = true
        if idx <= RaidTools.EARLY_BLOCKS then early_idx[d] = idx end
    end
    out.death_tips, out.bres_tips = {}, {}
    for _, d in ipairs(p.deaths or {}) do
        if #out.deaths < RaidTools.STRIP_MAX.deaths then
            local x = x_of(d.secs)
            out.deaths[#out.deaths + 1] = x
            out.dim[#out.deaths] = not early[d]
            if early[d] and d.role and #out.death_roles < 8 then
                out.death_roles[#out.death_roles + 1] = {x = x, role = d.role}
            end
            if #out.death_tips < 12 then
                out.death_tips[#out.death_tips + 1] = {
                    x = x, secs = d.secs, name = d.name, role = d.role,
                    boss_pct = d.boss_pct, ready = d.ready, ready_items = d.ready_items,
                    late = not early[d], index = early_idx[d], death = d,
                }
            end
        end
    end
    for _, r in ipairs(p.bres or {}) do
        if #out.bres < RaidTools.STRIP_MAX.bres then
            local x = x_of(r.secs)
            out.bres[#out.bres + 1] = x
            if #out.bres_tips < 8 then out.bres_tips[#out.bres_tips + 1] = {x = x, secs = r.secs, text = r.text} end
        end
    end
    return out
end

-- The text of the notice after a pull: "Wipe 4:12 at 31%. First death 0:48. Click for the recap."
function RaidTools.pull_notice_text(p)
    local head = (p.result == "kill" and "Kill " or "Wipe ") .. (p.duration and RaidTools.clock(p.duration) or "--")
    if p.result == "wipe" and p.boss_pct then head = head .. " at " .. p.boss_pct .. "%" end
    local first = p.first_death or (p.deaths or {})[1]
    return head .. ". " .. (first and ("First death " .. RaidTools.clock(first.secs) .. ".") or "No deaths.") .. " Click for the recap."
end

-- The pull check is old when a pull ended after it started.
function RaidTools.check_is_old(check, last_pull_end)
    return check ~= nil and type(last_pull_end) == "number" and last_pull_end >= (check.started or 0)
end

----------------------------------------------------------------------------------------------
-- Fight recap, two layers. Layer 1 is what the addon sees live, with no reload. Layer 2 is the combat
-- log breakdown that a reload loads from RecapData.lua. Both layers show the same labels at the same height.
----------------------------------------------------------------------------------------------

RaidTools.DEBUFF_NOISE = {["Weakened Soul"] = true, Forbearance = true, ["Recently Bandaged"] = true}
RaidTools.HP_KEEP, RaidTools.HP_SPAN = 12, 5
RaidTools.BURST_DROP, RaidTools.BURST_SECS = 40, 1.0
RaidTools.LOW_PCT, RaidTools.LOW_SECS = 35, 2.0
RaidTools.EARLY_MIN, RaidTools.FALL_SECS, RaidTools.EARLY_BLOCKS = 3, 10, 5
RaidTools.DIVINT_SECS = 10
-- A reload gives a log start time that can differ from the saved one by a few seconds.
RaidTools.RECAP_MATCH_START, RaidTools.RECAP_MATCH_FIRST = 15, 3
RaidTools.ITEM_COOLDOWN = 120
RaidTools.SURVIVAL_ITEMS = {"Master Healthstone", "Major Healthstone", "Greater Healthstone", "Healthstone", "Lesser Healthstone",
    "Minor Healthstone", "Major Healing Potion", "Super Healing Potion"}
RaidTools.SURVIVAL_ITEM_SET = {}
for _, name in ipairs(RaidTools.SURVIVAL_ITEMS) do RaidTools.SURVIVAL_ITEM_SET[name] = true end
RaidTools.SURVIVAL_SPELLS = {
    WARRIOR = {"Shield Wall", "Last Stand"}, PALADIN = {"Divine Shield", "Blessing of Protection", "Lay on Hands"},
    PRIEST = {"Desperate Prayer", "Fade"}, DRUID = {"Barkskin", "Frenzied Regeneration"}, ROGUE = {"Evasion", "Vanish", "Cloak of Shadows"},
    MAGE = {"Ice Block"}, HUNTER = {"Deterrence", "Feign Death"}, WARLOCK = {"Death Coil", "Shadow Ward"}, SHAMAN = {"Stoneclaw Totem"},
}

-- Neutralize untrusted WoW escape pipes and control characters before adding trusted markup.
function RaidTools.plain_text(value)
    return (tostring(value or ""):gsub("[%c]", ""):gsub("|", "||"))
end

-- First name only for display (strips -Realm and trailing surname words), preserving UTF-8 accents.
function RaidTools.short_name(name)
    local s = tostring(name or ""):gsub("^%s+", ""):gsub("%s+$", "")
    local base = s:match("^([^%s%-]+)") or s
    return base
end

-- Short display name for survival consumables so multi-item lists stay compact.
function RaidTools.short_survival_name(name)
    local s = tostring(name or "")
    if s:find("Healthstone", 1, true) then return "Healthstone" end
    if s:find("Healing Potion", 1, true) then return "Healing Potion" end
    return s
end

-- UTF-8 code-point safe truncation: never splits a multi-byte UTF-8 sequence. Uses ASCII "...".
function RaidTools.utf8_fit(text, max)
    text = tostring(text or "")
    if not max or max <= 0 then return "" end
    local len, i, n = #text, 1, 0
    local starts = {}
    while i <= len do
        local b = text:byte(i)
        local step = 1
        if b >= 240 then step = 4
        elseif b >= 224 then step = 3
        elseif b >= 192 then step = 2 end
        if i + step - 1 > len then break end
        n = n + 1
        starts[n] = i
        i = i + step
    end
    if n <= max then return text end
    if max <= 3 then return string.rep(".", max) end
    local cut = starts[max - 2] - 1
    return text:sub(1, cut) .. "..."
end

local function fit(text, max) return RaidTools.utf8_fit(text, max) end

local function seconds_text(x) return string.format("%.1f", x) end

-- Keep the last seconds of health of one player: at most HP_KEEP samples inside HP_SPAN seconds.
function RaidTools.hp_push(list, t, pct, pool)
    local keep, span = RaidTools.HP_KEEP, RaidTools.HP_SPAN
    local n = #list
    local drop = 0
    while drop < n and (n - drop >= keep or t - list[drop + 1].t > span) do
        drop = drop + 1
    end
    local slot
    if drop > 0 then
        slot = list[1]
        if pool then
            local pn = #pool
            for i = 2, drop do
                pn = pn + 1
                pool[pn] = list[i]
            end
        end
        local remain = n - drop
        for i = 1, remain do list[i] = list[i + drop] end
        for i = remain + 1, n do list[i] = nil end
        n = remain
    elseif pool and #pool > 0 then
        local pn = #pool
        slot = pool[pn]
        pool[pn] = nil
    else
        slot = {}
    end
    slot.t, slot.pct = t, pct
    list[n + 1] = slot
end

-- The cause of a death from the health samples that end in the death (last sample is 0%). It gives
-- {kind, text}: burst (40% or more to 0% in 1 s), low (under 35% for 2 s) or drop. Nil with no earlier sample.
function RaidTools.classify_death(hist)
    if not hist then return nil end
    local last = hist[#hist]
    if not last or #hist < 2 then return nil end
    local td, eps = last.t, 0.001
    local peak, peak_t
    for i = #hist - 1, 1, -1 do
        local s = hist[i]
        if td - s.t > RaidTools.BURST_SECS + eps then break end
        if not peak or s.pct > peak then peak, peak_t = s.pct, s.t end
    end
    if peak and peak >= RaidTools.BURST_DROP then
        return {kind = "burst", text = "burst " .. peak .. "% > 0% in " .. seconds_text(td - peak_t) .. " s"}
    end
    local run_t
    for i = #hist, 1, -1 do
        if hist[i].pct >= RaidTools.LOW_PCT then break end
        run_t = hist[i].t
    end
    if run_t and td - run_t >= RaidTools.LOW_SECS - eps then
        return {kind = "low", text = "low, under " .. RaidTools.LOW_PCT .. "% for " .. seconds_text(td - run_t) .. " s"}
    end
    local top, top_t
    for i = #hist - 1, 1, -1 do
        if not top or hist[i].pct > top then top, top_t = hist[i].pct, hist[i].t end
    end
    if not top or top <= 0 then return nil end
    return {kind = "drop", text = "drop " .. top .. "% > 0% in " .. seconds_text(td - top_t) .. " s"}
end

local debuff_seen_scratch = {}
local debuff_tmp_scratch = {}
RTC.debuff_stacks = {}
for i = 2, 99 do RTC.debuff_stacks[i] = " x" .. i end

-- Harmful auras as short texts ("Name" or "Name x3"), without the noise that every raid has. At most max.
function RaidTools.debuff_texts(list, max, prev, reuse)
    local lim = max or 3
    if not list or #list == 0 then
        if prev then
            if #prev == 0 then return prev end
            if reuse then
                for i = #prev, 1, -1 do prev[i] = nil end
                return prev
            end
        end
        return {}
    end
    local n = 0
    local stacks_cache = RTC.debuff_stacks
    for i = 1, #list do
        local d = list[i]
        local name = d and d.name
        if type(name) == "string" and not RaidTools.DEBUFF_NOISE[name] and not debuff_seen_scratch[name] and n < lim then
            debuff_seen_scratch[name] = true
            n = n + 1
            local stacks = d.stacks or 1
            debuff_tmp_scratch[n] = stacks > 1 and (name .. (stacks_cache[stacks] or (" x" .. stacks))) or name
        end
    end
    for k in pairs(debuff_seen_scratch) do debuff_seen_scratch[k] = nil end
    if n == 0 then
        if prev then
            if #prev == 0 then return prev end
            if reuse then
                for i = #prev, 1, -1 do prev[i] = nil end
                return prev
            end
        end
        return {}
    end
    if prev and #prev == n then
        local same = true
        for i = 1, n do
            if prev[i] ~= debuff_tmp_scratch[i] then same = false; break end
        end
        if same then
            for i = 1, n do debuff_tmp_scratch[i] = nil end
            return prev
        end
    end
    if reuse and prev then
        local old_n = #prev
        for i = 1, n do
            prev[i] = debuff_tmp_scratch[i]
            debuff_tmp_scratch[i] = nil
        end
        for i = n + 1, old_n do prev[i] = nil end
        return prev
    end
    local out = {}
    for i = 1, n do
        out[i] = debuff_tmp_scratch[i]
        debuff_tmp_scratch[i] = nil
    end
    return out
end

local function debuff_base(text) return (text:gsub(" x%d+$", "")) end

-- Short numbers: 840, 2.1k, 12.4k, 124k, 1m, 1.2m. Promotes rounded 1000k to 1m.
function RaidTools.short_amount(n)
    n = tonumber(n) or 0
    local function one(v, unit)
        local text = v >= 100 and string.format("%d", math.floor(v + 0.5)) or string.format("%.1f", v)
        return text:gsub("%.0$", "") .. unit
    end
    if n >= 999500 then return one(n / 1000000, "m") end
    if n >= 1000 then return one(n / 1000, "k") end
    return string.format("%d", math.floor(n + 0.5))
end

-- The deaths of a pull in stages. early: the deaths before the raid fell (at least the first 3). fall: from the
-- first 10 s with max(4, 20% of the raid) deaths. after: deaths after the wipe was called. other: Divine Intervention,
-- which is no real death. fall_at is the time that the raid fell, with fall_n the deaths in those 10 s.
function RaidTools.death_stages(deaths, raid_size, wipe_called)
    local out = {early = {}, fall = {}, after = {}, other = {}}
    local counted = {}
    for _, d in ipairs(deaths or {}) do
        if d.divint then out.other[#out.other + 1] = d else counted[#counted + 1] = d end
    end
    table.sort(counted, function(a, b) return a.secs < b.secs end)
    local need = math.max(4, math.ceil(0.20 * (raid_size or 20)))
    local fall_i
    for i = 1, #counted do
        local n = 0
        for j = i, #counted do
            if counted[j].secs - counted[i].secs <= RaidTools.FALL_SECS then n = n + 1 else break end
        end
        if n >= need then fall_i, out.fall_at, out.fall_n = i, counted[i].secs, n; break end
    end
    local early_n = fall_i and math.max(RaidTools.EARLY_MIN, fall_i - 1) or #counted
    for i, d in ipairs(counted) do
        if i <= early_n then out.early[#out.early + 1] = d
        elseif wipe_called and d.secs > wipe_called then out.after[#out.after + 1] = d
        else out.fall[#out.fall + 1] = d end
    end
    return out
end

-- RecapData.lua writes every "t" in milliseconds from the start of the pull. The addon works in seconds.
function RaidTools.log_secs(ms) return (tonumber(ms) or 0) / 1000 end

-- A text of the log, or nil when it is missing or empty.
local function text_of(v) return type(v) == "string" and v ~= "" and v or nil end

-- The number of interrupts or dispels of the log: {count, by, events}.
local function action_count(a)
    if type(a) ~= "table" then return 0 end
    return tonumber(a.count) or #(a.events or {})
end

-- The saved log of one pull: schema 1 data with the same encounter key, a start time near the saved one, and
-- a death of the first-death player within 3 s of that death in the pull. Nil when nothing fits.
function RaidTools.match_recap(p, data)
    if type(p) ~= "table" or type(data) ~= "table" or data.schema ~= 1 or type(data.pulls) ~= "table" then return nil end
    if type(p.key) ~= "string" or type(p.started_at) ~= "number" then return nil end
    local first = p.first_death
    local best, best_gap
    for _, e in ipairs(data.pulls) do
        if type(e) == "table" and type(e.started_at) == "number" and e.encounter_id and e.difficulty
            and RaidTools.pull_key(e.encounter_id, e.difficulty) == p.key then
            local gap = math.abs(e.started_at - p.started_at)
            local deaths = type(e.deaths) == "table" and e.deaths or {}
            local aligned = false
            if first then
                -- Any death of that player: a Divine Intervention can come before it in the log.
                for _, d in ipairs(deaths) do
                    if type(d) == "table" and type(d.t) == "number" and type(d.name) == "string" and type(first.name) == "string"
                        and d.name:lower() == first.name:lower() and math.abs(RaidTools.log_secs(d.t) - first.secs) <= RaidTools.RECAP_MATCH_FIRST then
                        aligned = true
                        break
                    end
                end
            else aligned = deaths[1] == nil end
            if gap <= RaidTools.RECAP_MATCH_START and aligned and (not best_gap or gap < best_gap) then best, best_gap = e, gap end
        end
    end
    return best
end

-- The log entry of one saved death: same name, within 3 s.
function RaidTools.l2_death(l2, d)
    local best, best_gap
    for _, e in ipairs(l2 and l2.deaths or {}) do
        if type(e.name) == "string" and e.name:lower() == d.name:lower() and type(e.t) == "number" then
            local gap = math.abs(RaidTools.log_secs(e.t) - d.secs)
            if gap <= RaidTools.RECAP_MATCH_FIRST and (not best_gap or gap < best_gap) then best, best_gap = e, gap end
        end
    end
    return best
end

-- Cells of one line of the detail pane: {x, w, text, align}. A line is a string (one cell) or {cells, alpha, toggle, bg, fill, eff, flag}.
local function cell(x, w, text, align) return {x = x, w = w, text = text, align = align} end

local function death_name(d, max)
    local short = ns and ns.UI and ns.UI.player_name(d.name) or RaidTools.short_name(d.name)
    return RaidTools.role_icon(d.role, 12) .. " " .. fit(RaidTools.plain_text(short), max)
end

-- Short pace label from Layer 1 cause ("Fast 0.5s", "Slow 2.5s", "Drop 1.8s"). Preserved even when Layer 2 loads.
local function pace_text(d)
    if type(d.cause) == "string" then
        local secs = d.cause:match("in ([%d%.]+)%s*s") or d.cause:match("for ([%d%.]+)%s*s")
        if d.kind == "burst" then return secs and ("Fast " .. secs .. "s") or "Fast" end
        if d.kind == "low" then return secs and ("Slow " .. secs .. "s") or "Slow" end
        if d.kind == "drop" then return secs and ("Drop " .. secs .. "s") or "Drop" end
    end
    if d.kind == "burst" then return "Fast" end
    if d.kind == "low" then return "Slow" end
    return ""
end

-- Fit a spell + amount independently so long spell names never clip the damage amount.
local function cause_fit(d, e, max_chars)
    if e and text_of(e.spell) then
        local spell = RaidTools.plain_text(e.spell)
        if e.amount and e.amount > 0 then
            local amt = " " .. RaidTools.short_amount(e.amount)
            return fit(spell, math.max(6, max_chars - #amt)) .. amt
        end
        return fit(spell, max_chars)
    end
    if d.kind == "burst" and type(d.cause) == "string" then
        local pct = d.cause:match("(%d+%%)")
        if pct then return pct .. " to 0%" end
    end
    if d.kind == "low" then return "Under " .. RaidTools.LOW_PCT .. "%" end
    return fit(RaidTools.plain_text(d.cause or "Died"), max_chars)
end

-- Survivable assessment for a death with ready defensives/potions.
local function save_assessment(d, e)
    if d.kind == "burst" then return "Too fast to react" end
    if e and type(e.overkill) == "number" and e.overkill > 0 then
        if e.overkill <= 1800 then return "Survivable" end
        return "Overkill too high"
    end
    return "Survivable"
end

-- Deterministic one-line verdict for the top of the Fight Recap. Zero middle dots, first name only.
function RaidTools.recap_verdict(p, _pulls, l2)
    local deaths = p.deaths or {}
    local st = RaidTools.death_stages(deaths, p.raid_size, p.wipe_called)
    local early = st.early
    if p.result == "kill" then
        if #deaths == 0 then return "Clean kill. No deaths." end
        local first = early[1] or deaths[1]
        local e = l2 and first and RaidTools.l2_death(l2, first)
        local who = first and RaidTools.short_name(first.name) or "Someone"
        local cause = e and text_of(e.spell) and (" to " .. RaidTools.plain_text(e.spell)) or ""
        local boss_note = first and first.boss_pct and (", boss at " .. first.boss_pct .. "%") or ""
        if #deaths == 1 then return "One death (" .. who .. cause .. boss_note .. ")." end
        return #deaths .. " deaths. First was " .. who .. " at " .. RaidTools.clock(first.secs) .. "."
    end
    local first = early[1]
    if not first then return "Wipe with no deaths recorded." end
    local fell = st.fall_at and (" The raid fell at " .. RaidTools.clock(st.fall_at) .. ".") or ""
    -- Check shared debuff and shared spell/kind across early deaths.
    local deb_name, deb_n = nil, 0
    if #early >= 2 then
        local counts = {}
        for _, d in ipairs(early) do
            local own = {}
            for _, text in ipairs(d.debuffs or {}) do
                local base = debuff_base(text)
                if not own[base] then own[base] = true; counts[base] = (counts[base] or 0) + 1 end
            end
        end
        for name, n in pairs(counts) do
            if n >= 2 and (n > deb_n or (n == deb_n and name < deb_name)) then deb_name, deb_n = name, n end
        end
    end
    local cause_label, cause_n = nil, 1
    if #early >= 2 then
        if l2 then
            local spells = {}
            for _, d in ipairs(early) do
                local e = RaidTools.l2_death(l2, d)
                if e and text_of(e.spell) then
                    spells[e.spell] = (spells[e.spell] or 0) + 1
                    if spells[e.spell] > cause_n then cause_label, cause_n = RaidTools.plain_text(e.spell), spells[e.spell] end
                end
            end
        end
        if not cause_label then
            local kinds = {}
            for _, d in ipairs(early) do
                if d.kind then
                    kinds[d.kind] = (kinds[d.kind] or 0) + 1
                    if kinds[d.kind] > cause_n then
                        cause_label = d.kind == "burst" and "Burst" or d.kind == "low" and "Low health" or "Health drop"
                        cause_n = kinds[d.kind]
                    end
                end
            end
        end
    end
    if cause_label and cause_n >= 2 then
        local deb_part = ""
        if deb_name then
            deb_part = ". " .. deb_n .. " of the first " .. #early .. " had " .. RaidTools.plain_text(deb_name)
        end
        return cause_label .. " killed " .. cause_n .. " of the first " .. #early .. deb_part .. "." .. fell
    end
    local who = RaidTools.short_name(first.name)
    local e1 = l2 and RaidTools.l2_death(l2, first)
    if first.role == "tank" then
        local ready_note = first.kind ~= "burst" and first.ready == true and " with a defense ready" or ""
        if e1 and text_of(e1.spell) then
            return RaidTools.plain_text(e1.spell) .. " killed tank " .. who .. " at " .. RaidTools.clock(first.secs) .. ready_note .. "." .. fell
        end
        return "Tank " .. who .. " died first at " .. RaidTools.clock(first.secs) .. ready_note .. "." .. fell
    end
    if deb_name then
        return RaidTools.plain_text(deb_name) .. " was on " .. deb_n .. " of the first " .. #early .. " deaths." .. fell
    end
    local how = e1 and text_of(e1.spell) and (" to " .. RaidTools.plain_text(e1.spell)) or ""
    return who .. " died first at " .. RaidTools.clock(first.secs) .. how .. "." .. fell
end

-- The EARLY DEATHS section: quiet column header, 1-line early rows with boss %, cause, pace, and + / - toggle.
local function death_lines(p, l2, open, add)
    local deaths = p.deaths or {}
    if #deaths == 0 then add(MUTED .. "No deaths recorded.|r"); return end
    local st = RaidTools.death_stages(deaths, p.raid_size, p.wipe_called)
    local any_pace = false
    for i = 1, math.min(#st.early, RaidTools.EARLY_BLOCKS) do any_pace = any_pace or pace_text(st.early[i]) ~= "" end
    add({cells = {cell(10, 32, MUTED .. "Time|r"), cell(44, 28, MUTED .. "Boss|r"), cell(76, 98, MUTED .. "Player|r"),
        cell(178, 128, MUTED .. "Cause|r"), cell(310, 56, any_pace and (MUTED .. "Pace|r") or "", "RIGHT")}})
    local unused = {}
    for i, d in ipairs(st.early) do
        if i > RaidTools.EARLY_BLOCKS then
            local more = #st.early - RaidTools.EARLY_BLOCKS
            add(MUTED .. "+" .. more .. (more == 1 and " more early death|r" or " more early deaths|r"))
            break
        end
        local e = l2 and RaidTools.l2_death(l2, d)
        local pace = pace_text(d)
        local pace_col = d.kind == "burst" and (CODE.fail .. pace .. "|r") or (MUTED .. pace .. "|r")
        local boss_txt = d.boss_pct and (MUTED .. d.boss_pct .. "%|r") or ""
        local head = {
            toggle = i,
            expanded = open[i] == true,
            cells = {
                cell(10, 32, MUTED .. RaidTools.clock(d.secs) .. "|r"),
                cell(44, 28, boss_txt),
                cell(76, 98, death_name(d, 11)),
                cell(178, 128, cause_fit(d, e, 52)),
                cell(310, 56, pace_col, "RIGHT"),
                cell(372, 14, (open[i] and CODE.accent .. "-|r" or CODE.mut .. "+|r"), "CENTER"),
            },
        }
        add(head)
        if d.kind ~= "burst" and d.ready == true then unused[#unused + 1] = d end
        if open[i] then
            local facts = {}
            if #(d.debuffs or {}) > 0 then facts[#facts + 1] = "Debuff " .. fit(RaidTools.plain_text(table.concat(d.debuffs, ", ")), 22) end
            if e and e.overkill and e.overkill > 0 then facts[#facts + 1] = "Overkill " .. RaidTools.short_amount(e.overkill) end
            if e and type(e.last_5s) == "number" and e.last_5s > 0 then facts[#facts + 1] = "Last 5s " .. RaidTools.short_amount(e.last_5s) end
            if not e and d.cast then facts[#facts + 1] = "Cast " .. fit(RaidTools.plain_text(d.cast), 18) end
            if #facts > 0 then add({cells = {cell(20, 364, MUTED .. table.concat(facts, "   ") .. "|r")}}) end
            if d.ready == true then
                local items = (type(d.ready_items) == "table" and #d.ready_items > 0) and table.concat(d.ready_items, ", ") or "Defense or potion"
                local assess = save_assessment(d, e)
                local tone = d.kind == "burst" and MUTED or ""
                local close = d.kind == "burst" and "|r" or ""
                add({cells = {cell(20, 240, tone .. "Ready: " .. fit(RaidTools.plain_text(items), 32) .. close),
                    cell(264, 120, MUTED .. assess .. "|r", "RIGHT")}})
            end
            if e and type(e.trail) == "table" and #e.trail > 0 then
                local max_amt = 1
                for k = 1, math.min(3, #e.trail) do max_amt = math.max(max_amt, tonumber(e.trail[k].amount) or 0) end
                for k = 1, math.min(3, #e.trail) do
                    local hit = e.trail[k]
                    local dt = RaidTools.log_secs((tonumber(hit.t) or tonumber(e.t) or 0) - (tonumber(e.t) or 0))
                    local is_heal = hit.kind == "heal"
                    local amt = tonumber(hit.amount) or 0
                    local ratio = math.max(0.08, math.min(1, amt / max_amt))
                    add({
                        bg = is_heal and "heal" or "dmg",
                        fill = ratio,
                        cells = {
                            cell(20, 44, MUTED .. string.format("%.1fs", dt) .. "|r"),
                            cell(68, 250, fit(RaidTools.plain_text(text_of(hit.spell) or "?"), 64)),
                            cell(322, 60, (is_heal and "+" or "") .. RaidTools.short_amount(amt), "RIGHT"),
                        },
                    })
                end
            end
        end
    end
    if #unused > 0 then
        local parts = {}
        for _, d in ipairs(unused) do
            local items = (type(d.ready_items) == "table" and #d.ready_items > 0) and (" (" .. table.concat(d.ready_items, ", ") .. ")") or ""
            parts[#parts + 1] = RaidTools.short_name(d.name) .. items
        end
        add({cells = {cell(10, 376, MUTED .. "Unused: " .. fit(RaidTools.plain_text(table.concat(parts, "; ")), 94) .. "|r")}})
    end
    local rest = {}
    for _, list in ipairs({st.fall, st.after, st.other}) do for _, d in ipairs(list) do rest[#rest + 1] = d end end
    table.sort(rest, function(a, b) return a.secs < b.secs end)
    if #rest > 0 then
        local label = st.fall_at and ("Raid fell at " .. RaidTools.clock(st.fall_at)) or "Later deaths"
        local count_lbl = #rest .. (#rest == 1 and " more death" or " more deaths")
        add({
            toggle = "late",
            expanded = open["late"] == true,
            cells = {
                cell(10, 210, MUTED .. label .. "|r"),
                cell(224, 144, MUTED .. count_lbl .. "|r", "RIGHT"),
                cell(372, 14, (open["late"] and CODE.accent .. "-|r" or CODE.mut .. "+|r"), "CENTER"),
            },
        })
        if open["late"] then
            for i, d in ipairs(rest) do
                if i > 12 then add({cells = {cell(10, 376, MUTED .. "+" .. (#rest - 12) .. " more|r")}, alpha = 0.6}); break end
                local e = l2 and RaidTools.l2_death(l2, d)
                local cause = d.divint and "Divine Intervention" or cause_fit(d, e, 24)
                local boss_txt = d.boss_pct and (MUTED .. d.boss_pct .. "%|r") or ""
                add({cells = {cell(10, 32, RaidTools.clock(d.secs)), cell(44, 28, boss_txt), cell(76, 98, death_name(d, 11)), cell(178, 190, cause)}, alpha = 0.6})
            end
        end
    end
end

-- VS BEST PULL: the fastest kill of the boss, else the wipe with the lowest boss health.
local function best_pull(p, pulls)
    local kill, wipe
    for _, q in ipairs(pulls or {}) do
        if q ~= p and q.boss == p.boss and (not p.number or not q.number or q.number < p.number) then
            if q.result == "kill" and q.duration and (not kill or q.duration < kill.duration) then kill = q end
            if q.result == "wipe" and type(q.boss_pct) == "number" and (not wipe or q.boss_pct < wipe.boss_pct) then wipe = q end
        end
    end
    return kill or wipe
end

local WORSE, BETTER = CODE.warn, CODE.ok

local function sum_of(list, key)
    local n = 0
    for _, e in ipairs(list or {}) do n = n + (e[key] or 0) end
    return n
end

-- Rows {metric, this, best, delta} with the delta already colored. Numbers of the log show when both pulls have a log.
function RaidTools.vs_best_rows(p, pulls, l2, l2_best)
    local best = best_pull(p, pulls)
    if not best then return nil end
    local rows = {}
    local function row(metric, this, other, show, lower_better)
        if this == nil or other == nil then return end
        local delta = this - other
        local sign = delta > 0 and "+" or delta < 0 and "-" or ""
        local text = delta == 0 and (MUTED .. "Same|r") or (sign .. show(math.abs(delta)))
        if delta ~= 0 and lower_better ~= nil then
            text = ((delta < 0) == lower_better and BETTER or WORSE) .. text .. "|r"
        elseif delta ~= 0 then
            text = MUTED .. text .. "|r"
        end
        rows[#rows + 1] = {metric = metric, this = show(this), best = show(other), delta = text}
    end
    local pct_of = function(n) return n .. "%" end
    local both_kills = p.result == "kill" and best.result == "kill"
    row("Time", p.duration, best.duration, RaidTools.clock, both_kills and true or nil)
    if p.result == "wipe" then row("Boss health", p.boss_pct, best.result == "kill" and 0 or best.boss_pct, pct_of, true) end
    row("Deaths", #(p.deaths or {}), #(best.deaths or {}), tostring, true)
    row("Early deaths", #RaidTools.death_stages(p.deaths, p.raid_size, p.wipe_called).early,
        #RaidTools.death_stages(best.deaths, best.raid_size, best.wipe_called).early, tostring, true)
    if l2 and l2_best then
        row("Damage taken", sum_of(l2.taken, "total"), sum_of(l2_best.taken, "total"), RaidTools.short_amount, true)
        row("Healing", sum_of(l2.healing, "total"), sum_of(l2_best.healing, "total"), RaidTools.short_amount, false)
        row("Interrupts", action_count(l2.interrupts), action_count(l2_best.interrupts), tostring, false)
        row("Dispels", action_count(l2.dispels), action_count(l2_best.dispels), tostring, false)
    end
    return rows, best
end

local function sorted_by(list, key, max)
    local out = {}
    for _, e in ipairs(list or {}) do if type(e) == "table" then out[#out + 1] = e end end
    table.sort(out, function(a, b) return (a[key] or 0) > (b[key] or 0) end)
    while #out > max do table.remove(out) end
    return out
end

local LIVE_CD_ROLE = {}
local LOG_CD_KIND = {
    ["shield wall"] = "def", ["last stand"] = "def", ["challenging shout"] = "def", ["challenging roar"] = "def",
    ["tranquility"] = "heal", ["divine hymn"] = "heal", ["lay on hands"] = "heal", ["pain suppression"] = "heal", ["guardian spirit"] = "heal",
    ["innervate"] = "util", ["mana tide totem"] = "util", ["hymn of hope"] = "util", ["power infusion"] = "util", ["divine intervention"] = "util",
}

local function log_cd_kind(c)
    if c.kind and c.kind ~= "cd" then return c.kind end
    return type(c.spell) == "string" and LOG_CD_KIND[c.spell:lower()] or c.kind
end

-- Detect cooldown overlaps within 8s in a cooldown list.
local function find_cd_overlaps(cds)
    local overlaps = {}
    local list = {}
    for _, c in ipairs(cds or {}) do
        if type(c) == "table" and c.kind ~= "bres" and type(c.t) == "number" then list[#list + 1] = c end
    end
    table.sort(list, function(a, b) return a.t < b.t end)
    for i = 2, #list do
        local gap = RaidTools.log_secs(list[i].t - list[i - 1].t)
        if gap <= 8 then
            overlaps[#overlaps + 1] = {t = RaidTools.log_secs(list[i].t), a = list[i - 1], b = list[i], gap = gap}
        end
    end
    return overlaps
end

-- Collapsible Breakdown section row helper. flag = true draws the 6px red alert square.
local function breakdown_row(add, open, key, label, primary, secondary, flag, body_fn)
    local is_open = open[key] == true
    local v_x = flag and 128 or 118
    local v_w = flag and 126 or 136
    add({
        toggle = key,
        expanded = is_open,
        flag = flag,
        cells = {
            cell(10, 104, MUTED .. label .. "|r"),
            cell(v_x, v_w, primary:find("|c", 1, true) and primary or fit(primary, 54)),
            cell(258, 110, MUTED .. fit(secondary or "", 20) .. "|r", "RIGHT"),
            cell(372, 14, (is_open and CODE.accent .. "-|r" or CODE.mut .. "+|r"), "CENTER"),
        },
    })
    if is_open and body_fn then body_fn() end
end

-- The muted line of a pull with no log detail: why there is none. Nil for a pull that has no log state.
-- The uploader app writes RecapData.lua while the log grows, and the game reads it at load: that is a reload.
function RaidTools.log_note(p, auto_log, reloaded)
    if p.log_on == false then
        return auto_log and "No combat log for this pull." or "No combat log for this pull. Turn on auto-logging."
    end
    if p.log_on == true then
        return reloaded and "No matching pull in the log. Check that the uploader is running." or "Let the uploader process the log, then type /reload."
    end
end

-- The lines of the scroll part of the detail pane: verdict, EARLY DEATHS, and collapsible BREAKDOWN / role focus.
-- opts: view, l2 (the log of this pull), l2_of(pull), open (table of open death indices and section keys), self_name, roles.
function RaidTools.recap_lines(p, pulls, opts)
    opts = opts or {}
    local view = opts.view or "raid"
    local l2 = opts.l2
    local open = opts.open or {}
    local lines = {}
    local function add(x) lines[#lines + 1] = x end
    local function cap(text) add(""); add(CODE.ink .. text .. "|r") end

    -- Roles map from roster and deaths.
    local roles = {}
    for name, info in pairs(opts.roles or {}) do if type(info) == "table" then roles[name] = info.role end end
    for _, d in ipairs(p.deaths or {}) do if d.role then roles[d.name] = d.role end end
    local function who(name, max)
        local short = ns and ns.UI and ns.UI.player_name(name) or RaidTools.short_name(name)
        return RaidTools.role_icon(roles[name] or roles[short], 12) .. " " .. fit(RaidTools.plain_text(short), max)
    end
    local function mine(list)
        if view ~= "me" then return list end
        local self_key = RaidTools.plan_key(opts.self_name)
        if self_key == "" then return {} end
        local out = {}
        for _, e in ipairs(list) do
            if RaidTools.plan_key(e.name) == self_key then out[#out + 1] = e end
        end
        return out
    end

    -- 1. Show the player's recorded result before the raid summary.
    if view == "me" then
        cap("Your result")
        local found = false
        for _, kind in ipairs({{key = "damage", label = "Damage"}, {key = "healing", label = "Healing"}}) do
            for _, row in ipairs(mine(l2 and l2[kind.key] or {})) do
                add(kind.label .. ": " .. RaidTools.short_amount(row.total))
                found = true
            end
        end
        if not found then add(MUTED .. "No personal result in this log.|r") end
        cap("Raid summary")
    end
    add(RaidTools.recap_verdict(p, pulls, l2))
    local enrage = RaidTools.enrage_line(p)
    if enrage then add(MUTED .. enrage .. "|r") end
    if not l2 and opts.log_note then add(MUTED .. opts.log_note .. "|r") end

    -- 2. Early deaths + Unused + Raid fell.
    local st = RaidTools.death_stages(p.deaths or {}, p.raid_size, p.wipe_called)
    local function sec_deaths()
        cap(#(p.deaths or {}) == 0 and "Deaths" or #st.early == 1 and "Death" or "Early deaths")
        death_lines(p, l2, open, add)
    end

    -- Shared section builders.
    local function sec_best()
        local rows, best = RaidTools.vs_best_rows(p, pulls, l2, opts.l2_of and opts.l2_of(best_pull(p, pulls)) or nil)
        if not rows or #rows == 0 then return end
        local primary = rows[1].metric .. " " .. rows[1].this
        for _, r in ipairs(rows) do
            if r.metric == "Damage taken" then primary = r.delta .. " damage taken"; break end
            if r.metric == "Early deaths" then primary = r.delta .. " early deaths" end
        end
        local best_tag = "#" .. best.number .. " " .. (best.result == "kill" and ("kill " .. RaidTools.clock(best.duration or 0)) or ("wipe " .. (best.boss_pct or "?") .. "%"))
        breakdown_row(add, open, "s:best", "Previous best", primary, best_tag, false, function()
            add({cells = {cell(20, 146, MUTED .. "Comparison|r"), cell(170, 64, MUTED .. "This|r", "RIGHT"), cell(238, 64, MUTED .. "Best|r", "RIGHT"), cell(306, 76, MUTED .. "Change|r", "RIGHT")}})
            for _, r in ipairs(rows) do
                add({cells = {cell(20, 146, r.metric), cell(170, 64, r.this, "RIGHT"), cell(238, 64, r.best, "RIGHT"), cell(306, 76, r.delta, "RIGHT")}})
            end
        end)
    end

    local function sec_cooldowns(role_filter)
        local res = p.bres or {}
        local cd = p.cds
        local raw_log = l2 and l2.cooldowns or {}
        local function keep_kind(k)
            if not role_filter then return true end
            if role_filter == "healer" then return k == "heal" or k == "util" or k == "bres" end
            return k == "def"
        end
        local log_cds, live_used = {}, {}
        for _, c in ipairs(raw_log) do if keep_kind(log_cd_kind(c)) then log_cds[#log_cds + 1] = c end end
        for _, u in ipairs(cd and cd.used or {}) do
            local role = LIVE_CD_ROLE[u.ability]
            if not role_filter or role == role_filter or (not role and keep_kind(u.group)) then
                live_used[#live_used + 1] = u
            end
        end
        local used_n = #log_cds > 0 and #log_cds or #live_used
        local total_n
        if role_filter == "healer" then
            local r = cd and cd.ready or {}
            total_n = math.max(r.healer or ((r.util or 0) + (r.bres or 0)), used_n)
        elseif role_filter == "tank" then
            local r = cd and cd.ready or {}
            total_n = math.max(r.tank or r.def or 0, used_n)
        else
            total_n = cd and math.max(cd.total or 0, used_n) or used_n
        end
        local unused_n = cd and math.max(0, total_n - used_n) or 0
        local primary
        if role_filter == "healer" then
            primary = used_n > 0 and (used_n .. (used_n == 1 and " healer CD" or " healer CDs")) or "No healer CDs used"
        elseif role_filter == "tank" then
            primary = used_n > 0 and (used_n .. (used_n == 1 and " defensive used" or " defensives used")) or "No defensives used"
        else
            primary = cd and (used_n .. " of " .. total_n .. " used") or ("Battle res " .. (#res > 0 and (#res .. " used") or "none"))
        end
        local secondary
        if role_filter == "healer" then
            local overlaps = find_cd_overlaps(raw_log)
            secondary = (p.result == "wipe" and unused_n > 0) and (unused_n .. " unused")
                or (#overlaps > 0 and (#overlaps .. (#overlaps == 1 and " overlap" or " overlaps")) or "No overlaps")
        elseif role_filter == "tank" then
            secondary = (p.result == "wipe" and unused_n > 0) and (unused_n .. " unused") or (total_n > 0 and (total_n .. " ready at pull") or "")
        else
            secondary = not cd and (#log_cds > 0 and (#log_cds .. " in log") or "Cooldown bars off")
                or (p.result == "wipe" and unused_n > 0 and (unused_n .. " unused") or (#res > 0 and (#res .. " battle res") or "No battle res needed"))
        end
        local flag = p.result == "wipe" and cd ~= nil and total_n > 0 and used_n == 0
        breakdown_row(add, open, "s:cd", "Cooldowns", primary, secondary, flag, function()
            if not cd and #log_cds == 0 then
                add({cells = {cell(20, 360, MUTED .. "Battle res: " .. (#res > 0 and (#res .. " used") or "None") .. "|r")}})
                for _, r in ipairs(res) do add({cells = {cell(20, 42, RaidTools.clock(r.secs)), cell(66, 314, RaidTools.plain_text(r.text))}}) end
                return
            end
            if cd and not role_filter then
                local ready_parts = {}
                for _, g in ipairs(RaidTools.RAID_CD_GROUPS) do
                    if (cd.ready or {})[g.key] then ready_parts[#ready_parts + 1] = g.label .. " " .. cd.ready[g.key] end
                end
                if #ready_parts > 0 then add({cells = {cell(20, 360, MUTED .. "Ready at pull: " .. table.concat(ready_parts, ", ") .. "|r")}}) end
            end
            if #log_cds > 0 then
                for i = 1, math.min(8, #log_cds) do
                    local c = log_cds[i]
                    add({cells = {cell(20, 42, RaidTools.clock(RaidTools.log_secs(c.t))), cell(66, 110, RaidTools.short_name(c.who)), cell(180, 200, RaidTools.plain_text(c.spell))}})
                end
            elseif #live_used > 0 then
                for _, u in ipairs(live_used) do
                    add({cells = {cell(66, 110, RaidTools.short_name(u.name)), cell(180, 200, RaidTools.plain_text(u.ability))}})
                end
            else
                add({cells = {cell(20, 360, role_filter == "healer" and "No healer or mana cooldown was used."
                    or role_filter == "tank" and "No tank defensive was used." or "No raid cooldown was used.")}})
            end
        end)
    end

    local function sec_mana(label)
        local snaps = p.mana or {}
        local sustain = l2 and l2.sustain or {}
        if #snaps == 0 and #sustain == 0 then return end
        local last = snaps[#snaps]
        local low
        for _, h in ipairs(last and last.healers or {}) do if not low or h.pct < low.pct then low = h end end
        local flag = (last and last.avg < RaidTools.HEALER_LOW) or (low and low.pct < RaidTools.HEALER_LOW) or false
        local primary = low and (RaidTools.short_name(low.name) .. " " .. low.pct .. "%") or (last and ("Average " .. last.avg .. "%") or (#sustain .. " potions/runes"))
        local secondary = last and (#sustain > 0 and (#sustain .. (#sustain == 1 and " potion/rune" or " potions/runes")) or ("Average " .. last.avg .. "%")) or ""
        breakdown_row(add, open, "s:mana", label or "Healer mana", primary, secondary, flag, function()
            for _, s in ipairs(snaps) do add({cells = {cell(20, 360, RaidTools.mana_line(s))}}) end
            if #sustain > 0 then
                add({cells = {cell(20, 360, MUTED .. "Potions and runes|r")}})
                for i = 1, math.min(8, #sustain) do
                    local su = sustain[i]
                    add({cells = {cell(20, 42, RaidTools.clock(RaidTools.log_secs(su.t))), cell(66, 110, RaidTools.short_name(su.who)), cell(180, 200, RaidTools.plain_text(su.spell))}})
                end
            end
        end)
    end

    local function sec_aggro()
        local aggro = p.aggro or {}
        if #aggro == 0 then return end
        local names, seen = {}, {}
        for _, a in ipairs(aggro) do
            local s = RaidTools.short_name(a.name)
            if not seen[s] and #names < 2 then seen[s] = true; names[#names + 1] = s end
        end
        breakdown_row(add, open, "s:aggro", "Aggro swaps", #aggro .. " non-tank", table.concat(names, ", "), false, function()
            if p.tank_guess then add({cells = {cell(20, 360, MUTED .. "No main tank set; " .. RaidTools.short_name(p.tank_guess) .. " treated as tank.|r")}}) end
            for i = 1, math.min(8, #aggro) do
                local a = aggro[i]
                add({cells = {cell(20, 42, RaidTools.clock(a.secs)), cell(66, 314, "Boss on " .. RaidTools.short_name(a.name))}})
            end
        end)
    end

    local function sec_taken()
        if not l2 then return end
        local list = sorted_by(l2.taken, "total", 6)
        if #list == 0 then return end
        local sum = sum_of(l2.taken, "total")
        local top = list[1]
        local top_pct = sum > 0 and math.floor((top.total or 0) * 100 / sum + 0.5) or 0
        breakdown_row(add, open, "l:taken", "Damage taken", RaidTools.short_amount(sum), fit(RaidTools.plain_text(top.spell), 14) .. " " .. top_pct .. "%", false, function()
            local max_t = math.max(top.total or 1, 1)
            for _, t in ipairs(list) do
                local pct = sum > 0 and (math.floor((t.total or 0) * 100 / sum + 0.5) .. "%") or ""
                add({
                    bg = "dmg",
                    fill = math.max(0.05, (t.total or 0) / max_t),
                    cells = {
                        cell(20, 180, fit(RaidTools.plain_text(t.spell), 58)),
                        cell(204, 62, RaidTools.short_amount(t.total), "RIGHT"),
                        cell(270, 46, pct, "RIGHT"),
                        cell(320, 62, MUTED .. count_text(t.hits or 0, "hit", "hits") .. "|r", "RIGHT"),
                    },
                })
            end
        end)
    end

    local function sec_interrupts()
        if not l2 then return end
        local ints = type(l2.interrupts) == "table" and l2.interrupts or nil
        local count = action_count(ints)
        local missed = ints and tonumber(ints.missed) or 0
        if count == 0 and missed == 0 then return end
        local total = count + missed
        local primary = missed > 0 and (missed .. " of " .. total .. " missed") or (count .. (count == 1 and " interrupt" or " interrupts"))
        local top_by = ints and ints.by and ints.by[1]
        local secondary = missed > 0 and (ints.missed_events and ints.missed_events[1] and fit(RaidTools.plain_text(ints.missed_events[1].spell), 18) or "Missed casts")
            or (top_by and (RaidTools.short_name(top_by.name) .. " " .. top_by.n) or "None missed")
        breakdown_row(add, open, "l:int", "Interrupts", primary, secondary, missed > 0, function()
            if missed > 0 and type(ints.missed_events) == "table" then
                add({cells = {cell(20, 360, MUTED .. "Missed|r")}})
                for i = 1, math.min(6, #ints.missed_events) do
                    local m = ints.missed_events[i]
                    add({bg = "dmg", fill = 1, cells = {cell(20, 42, RaidTools.clock(RaidTools.log_secs(m.t))), cell(66, 200, fit(RaidTools.plain_text(m.spell), 60)), cell(270, 112, MUTED .. "Not stopped|r", "RIGHT")}})
                end
            end
            if count > 0 then
                local parts = {}
                for _, c in ipairs(ints.by or {}) do if #parts < 4 then parts[#parts + 1] = RaidTools.short_name(c.name) .. " " .. c.n end end
                if #parts > 0 then add({cells = {cell(20, 360, MUTED .. table.concat(parts, ", ") .. "|r")}}) end
                for i = 1, math.min(6, #(ints.events or {})) do
                    local e = ints.events[i]
                    add({cells = {cell(20, 42, RaidTools.clock(RaidTools.log_secs(e.t))), cell(66, 114, who(e.who or "?", 12)), cell(184, 198, MUTED .. fit(RaidTools.plain_text(text_of(e.extra) or text_of(e.spell) or ""), 56) .. "|r")}})
                end
            end
        end)
    end

    local function sec_dispels(label)
        if not l2 then return end
        local disp = type(l2.dispels) == "table" and l2.dispels or nil
        local count = action_count(disp)
        if count == 0 then return end
        local avg_ms = disp and tonumber(disp.avg_delay_ms) or 0
        local primary = count .. (count == 1 and " dispel" or " dispels")
        local top_by = disp and disp.by and disp.by[1]
        local secondary = avg_ms > 0 and ("Average " .. seconds_text(avg_ms / 1000) .. "s delay") or (top_by and (RaidTools.short_name(top_by.name) .. " " .. top_by.n) or "")
        breakdown_row(add, open, "l:disp", label or "Dispels", primary, secondary, avg_ms >= 3000, function()
            local parts = {}
            for _, c in ipairs(disp.by or {}) do
                if #parts < 4 then
                    local d_txt = c.avg_delay_ms and c.avg_delay_ms > 0 and (" (" .. seconds_text(c.avg_delay_ms / 1000) .. "s)") or ""
                    parts[#parts + 1] = RaidTools.short_name(c.name) .. " " .. c.n .. d_txt
                end
            end
            if #parts > 0 then add({cells = {cell(20, 360, MUTED .. table.concat(parts, ", ") .. "|r")}}) end
            for i = 1, math.min(6, #(disp.events or {})) do
                local e = disp.events[i]
                local d_txt = e.delay_ms and e.delay_ms > 0 and (seconds_text(e.delay_ms / 1000) .. "s") or ""
                add({cells = {cell(20, 42, RaidTools.clock(RaidTools.log_secs(e.t))), cell(66, 108, who(e.who or "?", 11)), cell(178, 146, MUTED .. fit(RaidTools.plain_text(text_of(e.extra) or text_of(e.spell) or ""), 52) .. "|r"), cell(328, 54, MUTED .. d_txt .. "|r", "RIGHT")}})
            end
        end)
    end

    local function sec_hits()
        if not l2 then return end
        local all = {}
        for _, pl in ipairs(l2.players or {}) do
            for _, h in ipairs(type(pl) == "table" and pl.hits or {}) do
                if type(h) == "table" and h.amount then all[#all + 1] = {t = h.t or 0, spell = h.spell, amount = h.amount, name = pl.name} end
            end
        end
        if #all == 0 then return end
        table.sort(all, function(a, b) if a.amount ~= b.amount then return a.amount > b.amount end return a.t < b.t end)
        local top = all[1]
        breakdown_row(add, open, "l:hits", "Heaviest hits", fit(RaidTools.plain_text(text_of(top.spell) or "?"), 16) .. " " .. RaidTools.short_amount(top.amount), "On " .. RaidTools.short_name(top.name), false, function()
            for i = 1, math.min(5, #all) do
                local h = all[i]
                add({cells = {cell(20, 42, RaidTools.clock(RaidTools.log_secs(h.t))), cell(66, 152, fit(RaidTools.plain_text(text_of(h.spell) or "?"), 54)), cell(222, 58, RaidTools.short_amount(h.amount), "RIGHT"), cell(284, 98, MUTED .. fit(RaidTools.short_name(h.name), 12) .. "|r", "RIGHT")}})
            end
        end)
    end

    local function sec_healing()
        if not l2 then return end
        local list = sorted_by(mine(l2.healing or {}), "total", 6)
        if #list == 0 then return end
        local sum = tonumber(l2.raid_healing) or 0
        if sum <= 0 then sum = sum_of(l2.healing, "total") end
        local oh_sum, oh_n = 0, 0
        for _, h in ipairs(list) do if h.over_pct then oh_sum = oh_sum + h.over_pct; oh_n = oh_n + 1 end end
        local avg_oh = oh_n > 0 and math.floor(oh_sum / oh_n + 0.5) or 0
        breakdown_row(add, open, "l:heal", "Healing", RaidTools.short_amount(sum), avg_oh .. "% overheal", false, function()
            add({cells = {cell(20, 128, MUTED .. "Name|r"), cell(152, 62, MUTED .. "Healing|r", "RIGHT"), cell(218, 52, MUTED .. "HPS|r", "RIGHT"), cell(274, 52, MUTED .. "Overheal|r", "RIGHT"), cell(330, 52, MUTED .. "Share|r", "RIGHT")}})
            local max_total = 1
            local function raw_of(h)
                return (h.over_pct and h.over_pct < 100) and ((h.total or 0) * 100 / (100 - h.over_pct)) or (h.total or 0)
            end
            for _, h in ipairs(list) do max_total = math.max(max_total, raw_of(h)) end
            for _, h in ipairs(list) do
                local eff = (h.total or 0) / max_total
                add({
                    bg = "bar",
                    fill = math.max(0.05, math.min(1, raw_of(h) / max_total)),
                    eff = math.max(0.04, math.min(1, eff)),
                    cells = {
                        cell(20, 128, who(h.name, 12)),
                        cell(152, 62, RaidTools.short_amount(h.total), "RIGHT"),
                        cell(218, 52, RaidTools.short_amount(h.hps), "RIGHT"),
                        cell(274, 52, h.over_pct and (h.over_pct .. "%") or "--", "RIGHT"),
                        cell(330, 52, sum > 0 and (math.floor((h.total or 0) * 100 / sum + 0.5) .. "%") or "--", "RIGHT"),
                    },
                })
            end
            add({cells = {cell(20, 360, MUTED .. "Solid: effective healing. Faint: overheal.|r")}})
        end)
    end

    local function sec_damage()
        if not l2 then return end
        local list = sorted_by(mine(l2.damage or {}), "total", 8)
        if #list == 0 then return end
        local sum = tonumber(l2.raid_damage) or 0
        if sum <= 0 then sum = sum_of(l2.damage, "total") end
        local dur = math.max(RaidTools.log_secs(l2.duration_ms or 0), p.duration or 1, 1)
        local raid_dps = RaidTools.short_amount(sum / dur)
        breakdown_row(add, open, "l:dmg", "Damage", RaidTools.short_amount(sum), raid_dps .. " raid DPS", false, function()
            add({cells = {cell(20, 152, MUTED .. "Name|r"), cell(176, 68, MUTED .. "Damage|r", "RIGHT"), cell(248, 64, MUTED .. "DPS|r", "RIGHT"), cell(316, 66, MUTED .. "Share|r", "RIGHT")}})
            local max_d = math.max(list[1].total or 1, 1)
            for _, e in ipairs(list) do
                add({
                    bg = "dmg",
                    fill = math.max(0.05, (e.total or 0) / max_d),
                    cells = {
                        cell(20, 152, who(e.name, 12)),
                        cell(176, 68, RaidTools.short_amount(e.total), "RIGHT"),
                        cell(248, 64, RaidTools.short_amount(e.dps), "RIGHT"),
                        cell(316, 66, sum > 0 and (math.floor((e.total or 0) * 100 / sum + 0.5) .. "%") or "--", "RIGHT"),
                    },
                })
            end
        end)
    end

    -- Healer-focus sections.
    local function sec_cd_overlap()
        local overlaps = find_cd_overlaps(l2 and l2.cooldowns or {})
        if #overlaps == 0 then return end
        local first = overlaps[1]
        breakdown_row(add, open, "h:overlap", "Cooldown overlap", #overlaps .. (#overlaps == 1 and " overlap" or " overlaps"),
            RaidTools.short_name(first.a.who) .. " and " .. RaidTools.short_name(first.b.who), true, function()
            for _, ov in ipairs(overlaps) do
                add({cells = {cell(20, 42, RaidTools.clock(ov.t)), cell(66, 224, fit(RaidTools.plain_text(ov.a.spell .. " + " .. ov.b.spell), 62)), cell(294, 88, MUTED .. seconds_text(ov.gap) .. "s apart|r", "RIGHT")}})
            end
        end)
    end

    local function sec_heal_gaps()
        if not l2 then return end
        local gaps = {}
        for _, d in ipairs(st.early) do
            local e = RaidTools.l2_death(l2, d)
            if e and type(e.heal_gap_ms) == "number" and e.heal_gap_ms >= 1500 then
                gaps[#gaps + 1] = {secs = d.secs, name = d.name, role = d.role, gap = e.heal_gap_ms / 1000}
            end
        end
        if #gaps == 0 then return end
        table.sort(gaps, function(a, b) return a.gap > b.gap end)
        local worst = gaps[1]
        breakdown_row(add, open, "h:gaps", "Heal gaps", RaidTools.short_name(worst.name) .. " " .. seconds_text(worst.gap) .. "s no heal", "Before death", worst.gap >= 2.0, function()
            for _, g in ipairs(gaps) do
                add({cells = {cell(20, 42, RaidTools.clock(g.secs)), cell(66, 120, who(g.name, 12)), cell(190, 192, seconds_text(g.gap) .. "s without a heal", "RIGHT")}})
            end
        end)
    end

    -- Tank-focus sections.
    local function sec_tank_spikes()
        local spikes = l2 and l2.tank_spikes or {}
        if #spikes == 0 then return end
        local crits, crushes = 0, 0
        for _, s in ipairs(spikes) do if s.kind == "crit" then crits = crits + 1 else crushes = crushes + 1 end end
        local primary = crits .. (crits == 1 and " crit, " or " crits, ") .. crushes .. (crushes == 1 and " crush" or " crushes")
        local first = spikes[1]
        breakdown_row(add, open, "t:spikes", "Tank spikes", primary, RaidTools.short_name(first.target) .. " " .. RaidTools.short_amount(first.amount), true, function()
            for i = 1, math.min(6, #spikes) do
                local s = spikes[i]
                add({bg = "dmg", fill = 1, cells = {cell(20, 42, RaidTools.clock(RaidTools.log_secs(s.t))), cell(66, 110, RaidTools.short_name(s.target)), cell(180, 72, RaidTools.short_amount(s.amount), "RIGHT"), cell(256, 126, MUTED .. (s.kind == "crit" and "Critical hit" or "Crushing blow") .. "|r", "RIGHT")}})
            end
        end)
    end

    local function sec_parries()
        local parries = l2 and l2.parries or {}
        if #parries == 0 then return end
        local fast = 0
        for _, pe in ipairs(parries) do if pe.fast_swing_ms and pe.fast_swing_ms > 0 then fast = fast + 1 end end
        local primary = #parries .. (#parries == 1 and " boss parry" or " boss parries")
        local secondary = fast > 0 and (fast .. (fast == 1 and " fast swing" or " fast swings")) or RaidTools.short_name(parries[1].who)
        breakdown_row(add, open, "t:parry", "Parry haste", primary, secondary, fast > 0, function()
            for i = 1, math.min(6, #parries) do
                local pe = parries[i]
                local note = pe.fast_swing_ms and pe.fast_swing_ms > 0 and ("Swing " .. seconds_text(pe.fast_swing_ms / 1000) .. "s later") or "Attacked from front"
                add({cells = {cell(20, 42, RaidTools.clock(RaidTools.log_secs(pe.t))), cell(66, 120, RaidTools.short_name(pe.who)), cell(190, 192, MUTED .. note .. "|r", "RIGHT")}})
            end
        end)
    end

    -- 3. Breakdown / Role Focus. The focus of a healer or a tank comes first: it is the reason to open that view.
    if view == "healer" then
        cap("Healer focus")
        sec_mana("Mana and recovery")
        sec_cd_overlap()
        sec_cooldowns("healer")
        sec_dispels("Dispel delay")
        sec_heal_gaps()
        sec_healing()
        sec_taken()
        sec_deaths()
    elseif view == "tank" then
        cap("Tank focus")
        sec_tank_spikes()
        sec_parries()
        sec_cooldowns("tank")
        sec_aggro()
        sec_taken()
        sec_hits()
        sec_interrupts()
        sec_deaths()
    else
        sec_deaths()
        cap("Breakdown")
        sec_best()
        sec_cooldowns()
        sec_mana("Healer mana")
        sec_aggro()
        sec_taken()
        sec_interrupts()
        sec_dispels("Dispels")
        sec_hits()
        sec_healing()
        sec_damage()
    end

    -- Indent the details below an open row.
    local inside = false
    for _, line in ipairs(lines) do
        if type(line) == "table" and line.toggle then
            inside = line.expanded
        elseif inside and type(line) == "table" and line.cells[1].x >= 20 then
            line.sub = true
        else
            inside = false
        end
    end

    if not l2 and p.log_on == false then
        add("")
        add(MUTED .. "Combat log was off for this pull.|r")
    end

    return lines
end

----------------------------------------------------------------------------------------------
-- Cooldown bars
----------------------------------------------------------------------------------------------

-- This client gives addons no combat log, so each addon reports its own casts. The cooldown
-- here is a fallback; the reporting addon sends the real time left from the game.
RaidTools.ABILITIES = {
    {key = "rebirth", name = "Rebirth", id = 20484, class = "DRUID", group = "bres", cd = 1800, role = "healer", friendly_target = true},
    {key = "soulstone", name = "Soulstone Resurrection", short = "Soulstone", id = 20707, class = "WARLOCK", group = "bres", cd = 1800, role = "healer", friendly_target = true},
    {key = "reincarnation", name = "Reincarnation", id = 20608, class = "SHAMAN", group = "bres", cd = 3600, role = "healer"},
    {key = "shieldwall", name = "Shield Wall", id = 871, class = "WARRIOR", group = "def", cd = 1800, dur = 10, role = "tank"},
    {key = "laststand", name = "Last Stand", id = 12975, class = "WARRIOR", group = "def", cd = 600, dur = 20, role = "tank"},
    {key = "cshout", name = "Challenging Shout", short = "Chall. Shout", id = 1161, class = "WARRIOR", group = "def", cd = 600, dur = 6, role = "tank"},
    {key = "croar", name = "Challenging Roar", short = "Chall. Roar", id = 5209, class = "DRUID", group = "def", cd = 600, dur = 6, role = "tank"},
    {key = "layonhands", name = "Lay on Hands", id = 633, class = "PALADIN", group = "def", cd = 3600, role = "healer", friendly_target = true},
    {key = "bop", name = "Blessing of Protection", short = "Protection", id = 1022, class = "PALADIN", group = "def", cd = 300, dur = 10, role = "healer", friendly_target = true},
    {key = "divint", name = "Divine Intervention", short = "Intervention", id = 19752, class = "PALADIN", group = "def", cd = 3600, role = "healer", friendly_target = true},
    {key = "innervate", name = "Innervate", id = 29166, class = "DRUID", group = "util", cd = 360, dur = 20, role = "healer", friendly_target = true},
    {key = "tranq", name = "Tranquility", id = 740, class = "DRUID", group = "util", cd = 300, dur = 10, role = "healer"},
    {key = "pi", name = "Power Infusion", id = 10060, class = "PRIEST", group = "util", cd = 180, dur = 15, role = "healer", friendly_target = true},
    {key = "fearward", name = "Fear Ward", id = 6346, class = "PRIEST", group = "util", cd = 30, role = "healer", friendly_target = true},
    {key = "manatide", name = "Mana Tide Totem", short = "Mana Tide", id = 16190, class = "SHAMAN", group = "util", cd = 300, dur = 12, role = "healer"},
    {key = "kick", name = "Kick", id = 1766, class = "ROGUE", group = "int", cd = 10},
    {key = "pummel", name = "Pummel", id = 6552, class = "WARRIOR", group = "int", cd = 10},
    {key = "shieldbash", name = "Shield Bash", id = 72, class = "WARRIOR", group = "int", cd = 12},
    {key = "counterspell", name = "Counterspell", id = 2139, class = "MAGE", group = "int", cd = 24},
    {key = "earthshock", name = "Earth Shock", id = 8042, class = "SHAMAN", group = "int", cd = 6},
}
RaidTools.CD_GROUPS = {{key = "bres", label = "Battle res"}, {key = "def", label = "Defensives"},
    {key = "util", label = "Utility"}, {key = "int", label = "Interrupts"}}
local ABILITY_BY_KEY, ABILITY_BY_NAME = {}, {}
for _, a in ipairs(RaidTools.ABILITIES) do
    ABILITY_BY_KEY[a.key] = a
    ABILITY_BY_NAME[a.name:lower()] = a
    LIVE_CD_ROLE[a.short or a.name] = a.role
end
RaidTools.ABILITY_BY_KEY = ABILITY_BY_KEY

-- Rows that show without a report: each druid's Rebirth and Innervate, each warlock's soulstone.
local CLASS_DEFAULTS = {DRUID = {"rebirth", "innervate"}, WARLOCK = {"soulstone"}}
-- One cast: K1|<ability>|<seconds left>|<target or ->. A state report: K2|<ability>.<seconds left>,...
function RaidTools.encode_cast(key, left, target)
    if not ABILITY_BY_KEY[key] then return nil end
    local t = (type(target) == "string" and target ~= "" and not target:find("[|%c,]") and #target <= 48) and target or "-"
    return "K1|" .. key .. "|" .. math.max(0, math.floor(left or 0)) .. "|" .. t
end

function RaidTools.decode_cast(body)
    if type(body) ~= "string" or #body > 120 then return nil end
    local key, left, target = body:match("^K1|([%a]+)|(%d+)|([^|]+)$")
    if not key or not ABILITY_BY_KEY[key] then return nil end
    return {key = key, left = tonumber(left), target = target ~= "-" and target or nil}
end

function RaidTools.encode_state(states)
    local parts = {}
    for _, st in ipairs(states) do
        if ABILITY_BY_KEY[st.key] then parts[#parts + 1] = st.key .. "." .. math.max(0, math.floor(st.left or 0)) end
    end
    if #parts == 0 then return nil end
    local body = "K2|" .. table.concat(parts, ",")
    if #body + #RaidTools.PREFIX + 1 > 255 then return nil end
    return body
end

function RaidTools.decode_state(body)
    if type(body) ~= "string" or #body > 250 then return nil end
    local list = body:match("^K2|([%a%d%.,]+)$")
    if not list then return nil end
    local out = {}
    for key, left in list:gmatch("(%a+)%.(%d+)") do
        if ABILITY_BY_KEY[key] then out[#out + 1] = {key = key, left = tonumber(left)} end
    end
    return #out > 0 and out or nil
end

-- The state of one bar at a time. row: {key, at, left, reported, dead, offline}.
local SEC_TEXT = {}
for i = 1, 60 do SEC_TEXT[i] = i .. " s" end

function RaidTools.bar_state(row, now_t)
    local a = ABILITY_BY_KEY[row.key]
    if row.offline then return "offline", 0, "" end
    if not row.reported then return "unknown", 0, "?" end
    local since = now_t - (row.at or now_t)
    local left = (row.left or 0) - since
    local total = row.cd or a.cd
    if a.dur and row.left and row.left > 0 and since < a.dur and (row.left >= total - 2) then
        local active_left = a.dur - since
        local sec = math.ceil(active_left)
        return "active", active_left / a.dur, SEC_TEXT[sec] or (sec .. " s")
    end
    if left > 0 then
        local text
        if left >= 60 then
            text = RaidTools.clock(left)
        else
            local sec = math.ceil(left)
            text = SEC_TEXT[sec] or (sec .. " s")
        end
        return "cooldown", 1 - left / math.max(total, left), text
    end
    return "ready", 1, ""
end

----------------------------------------------------------------------------------------------
-- Addon check
----------------------------------------------------------------------------------------------

RaidTools.ADDON_WAIT = 5

function RaidTools.version_less(a, b)
    local function parts(v)
        local x, y, z = tostring(v or ""):match("^(%d+)%.(%d+)%.(%d+)$")
        return tonumber(x) or 0, tonumber(y) or 0, tonumber(z) or 0
    end
    local a1, a2, a3 = parts(a)
    local b1, b2, b3 = parts(b)
    if a1 ~= b1 then return a1 < b1 end
    if a2 ~= b2 then return a2 < b2 end
    return a3 < b3
end

-- Query: V1|q|<nonce>|<night or ->|<boss key or ->|<id>   Answer: V1|a|<nonce>|<version>|<strategy id>|<modules off or ->
function RaidTools.encode_addon_answer(nonce, version, strategy_id, off)
    if not tostring(version):match("^%d+%.%d+%.%d+$") then return nil end
    local list = #off > 0 and table.concat(off, ".") or "-"
    local body = "V1|a|" .. nonce .. "|" .. version .. "|" .. (strategy_id or 0) .. "|" .. list
    if #body + #RaidTools.PREFIX + 1 > 255 then return nil end
    return body
end

function RaidTools.decode_addon_answer(body)
    if type(body) ~= "string" or #body > 240 then return nil end
    local nonce, version, id, off = body:match("^V1|a|(%d%d%d%d)|(%d+%.%d+%.%d+)|(%d+)|([%a_%.%-]+)$")
    if not nonce then return nil end
    local list = {}
    if off ~= "-" then for name in off:gmatch("[%a_]+") do list[#list + 1] = name end end
    return {nonce = nonce, version = version, strategy_id = tonumber(id), off = list}
end

-- Status of one row in the Addons table: icon kind, Strategy display text, and sort rank.
function RaidTools.addon_row_status(row, newest, waiting)
    local strategy_text, strategy_bad = "", false
    if row.strategy == "old copy" then
        strategy_text, strategy_bad = CODE.warn .. "old copy|r", true
    elseif row.strategy == "missing" then
        strategy_text, strategy_bad = CODE.fail .. "missing|r", true
    elseif row.strategy == "up to date" then
        strategy_text = "up to date"
    end
    if not row.version then
        return {icon = waiting and "waiting" or "none", strategy_text = "", rank = 0, old = false}
    end
    local old = newest ~= nil and RaidTools.version_less(row.version, newest) == true
    local mod_off = type(row.off_text) == "string" and row.off_text ~= ""
    if old then return {icon = "look", strategy_text = strategy_text, rank = 1, old = true} end
    if strategy_bad or mod_off then return {icon = "look", strategy_text = strategy_text, rank = 2, old = false} end
    return {icon = "ready", strategy_text = strategy_text, rank = 3, old = false}
end

-- Filter the bars only. The raid and the recap still need every cast.
function RaidTools.cooldown_visible(prefs, ability)
    if ability.group == "int" and prefs.cd_interrupts ~= true then return false end
    return type(prefs.cd_hidden) ~= "table" or prefs.cd_hidden[ability.key] ~= true
end

function RaidTools.toggle_cooldown(prefs, ability)
    if type(prefs.cd_hidden) ~= "table" then prefs.cd_hidden = {} end
    local hidden = prefs.cd_hidden
    if ability.group == "int" and prefs.cd_interrupts ~= true then
        -- Selecting one interrupt for the first time must not enable all five.
        for _, other in ipairs(RaidTools.ABILITIES) do
            if other.group == "int" then hidden[other.key] = true end
        end
        prefs.cd_interrupts = true
    end
    if hidden[ability.key] == true then hidden[ability.key] = nil else hidden[ability.key] = true end
    if ability.group == "int" then
        for _, other in ipairs(RaidTools.ABILITIES) do
            if other.group == "int" and not hidden[other.key] then return end
        end
        prefs.cd_interrupts = false
        for _, other in ipairs(RaidTools.ABILITIES) do
            if other.group == "int" then hidden[other.key] = nil end
        end
    end
end

local function create_my_totems(api, ctx)
    local K = kit()
    local frame = Client.create_frame(api, "Frame", "TigerQuartermasterTotems", api.UIParent)
    if not frame or not K then return nil end
    local saved = type(ctx.prefs().my_totems_size) == "table" and ctx.prefs().my_totems_size or {}
    local function size(w, h)
        return math.max(180, math.min(420, math.floor((tonumber(w) or 220) + 0.5))),
            math.max(110, math.min(300, math.floor((tonumber(h) or 126) + 0.5)))
    end
    Client.method(frame, "SetSize", size(saved.w, saved.h))
    K.register(api, frame, "totems", true)
    Client.method(frame, "SetClampedToScreen", true)
    Client.method(frame, "SetMovable", true)
    Client.method(frame, "SetResizable", false)
    if type(frame.SetResizeBounds) == "function" then
        Client.method(frame, "SetResizeBounds", 180, 110, 420, 300)
    else
        Client.method(frame, "SetMinResize", 180, 110)
        Client.method(frame, "SetMaxResize", 420, 300)
    end
    Client.method(frame, "RegisterForDrag", "LeftButton")
    apply_saved_point(api, frame, ctx.prefs().my_totems_frame, "RIGHT", -510, 40)
    local mover = register_mover(api, frame, "Totems", "my_totems_frame", ctx.prefs, "RIGHT", -510, 40, ctx.demo)
    local _, title = K.make_passive(api, frame, "Your totems")
    local gear = EDIT.make_gear(api, frame, -26, -4, function()
        if ctx.open_window_settings then ctx.open_window_settings("totems") end
    end)
    Client.method(gear, "Hide")
    local shared = K.make_font(api, frame, "GameFontDisableSmall", "LEFT")
    Client.method(shared, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 8, -30)
    Client.method(shared, "SetPoint", "RIGHT", frame, "RIGHT", -8, 0)
    Client.method(shared, "SetWordWrap", false)
    -- One row for each element of the own totems, or for each shaman of the raid with one icon for each totem.
    local TOP, ROW, ICON = 44, 20, 16
    local rows = {}
    for i = 1, 8 do
        local row = Client.create_frame(api, "Frame", nil, frame)
        Client.method(row, "SetHeight", ROW)
        Client.method(row, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 8, -TOP - (i - 1) * ROW)
        Client.method(row, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -8, -TOP - (i - 1) * ROW)
        local label = K.make_font(api, row, "GameFontDisableSmall", "LEFT")
        Client.method(label, "SetPoint", "LEFT", row, "LEFT", 0, K.label_drop(label))
        local name = K.make_font(api, row, "GameFontHighlight", "LEFT")
        Client.method(name, "SetWordWrap", false)
        local icons = {}
        for slot = 1, #Totems.ELEMENTS do
            local icon = Client.safe_icon_texture(row, "ARTWORK")
            Client.method(icon, "SetSize", ICON, ICON)
            icons[slot] = icon
        end
        local item = {frame = row, label = label, name = name, icons = icons}
        Client.method(row, "SetScript", "OnEnter", function(self) if item.tip then tooltip(api, self, item.tip[1], item.tip[2]) end end)
        Client.method(row, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
        rows[i] = item
    end
    local raid_view, row_count, total, shared_text = false, 4, 0, ""
    local function default_size() return 220, math.max(110, TOP + 2 + ROW * row_count) end
    -- The raid list is never taller than its rows, also with an old saved size.
    local function apply_size()
        local saved_size = ctx.prefs().my_totems_size
        local w, h = default_size()
        if type(saved_size) == "table" then
            local limit = h
            w, h = size(saved_size.w, saved_size.h)
            if raid_view then h = math.min(h, limit) end
        end
        Client.method(frame, "SetSize", w, h)
    end
    local function layout()
        local h = Client.method(frame, "GetHeight") or 126
        local shown = math.min(row_count, math.max(1, math.floor((h - TOP) / ROW)))
        local extra = total - shown
        Client.method(shared, "SetText", extra > 0 and ("+" .. extra .. " more in Groups  " .. shared_text) or shared_text)
        for i, row in ipairs(rows) do Client.method(row.frame, i <= shown and "Show" or "Hide") end
    end
    Client.method(frame, "SetScript", "OnSizeChanged", layout)
    layout()
    local grip = Client.create_frame(api, "Button", nil, frame)
    Client.method(grip, "SetSize", 14, 14)
    Client.method(grip, "SetPoint", "BOTTOMRIGHT", frame, "BOTTOMRIGHT", -1, 1)
    Client.method(grip, "SetFrameLevel", (Client.method(frame, "GetFrameLevel") or 1) + 10)
    K.make_icon(grip, "resize", 16)
    local function totems_unlocked()
        return (mover and mover.unlocked and mover.unlocked()) or EDIT.on == true
    end
    local resizing = false
    Client.method(grip, "SetScript", "OnMouseDown", function(_, button)
        if not totems_unlocked() then return end
        if button == "RightButton" then
            if not ctx.demo() then ctx.prefs().my_totems_size = nil end
            Client.method(frame, "SetSize", default_size())
            layout()
        elseif button == "LeftButton" then
            resizing = true
            Client.method(frame, "StartSizing", "BOTTOMRIGHT")
        end
    end)
    Client.method(grip, "SetScript", "OnMouseUp", function(_, button)
        if button ~= "LeftButton" or not resizing then return end
        resizing = false
        Client.method(frame, "StopMovingOrSizing")
        local w, h = size(Client.method(frame, "GetWidth"), Client.method(frame, "GetHeight"))
        if not ctx.demo() then ctx.prefs().my_totems_size = {w = w, h = h} end
        Client.method(frame, "SetSize", w, raid_view and math.min(h, select(2, default_size())) or h)
        layout()
    end)
    Client.method(grip, "SetScript", "OnEnter", function(self) tooltip(api, self, "Resize totem window", "Drag to adjust width and height.\nRight-click to reset to default size.") end)
    Client.method(grip, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    local view = {frame = frame, grip = grip, mover = mover, gear = gear, locked = true}
    local totem_hover = {}
    local function update_totem_gear()
        local over = next(totem_hover) ~= nil
            or Client.method(frame, "IsMouseOver") == true
            or Client.method(gear, "IsMouseOver") == true
            or (mover and mover.lock_button and Client.method(mover.lock_button, "IsMouseOver") == true)
        local unlocked = totems_unlocked()
        local show_gear = unlocked or over
        if show_gear ~= view._gear_shown then
            view._gear_shown = show_gear
            Client.method(gear, show_gear and "Show" or "Hide")
        end
    end
    for _, widget in ipairs({frame, gear, mover and mover.lock_button}) do
        if widget then
            Client.method(widget, "HookScript", "OnEnter", function(self) totem_hover[self] = true; update_totem_gear() end)
            Client.method(widget, "HookScript", "OnLeave", function(self) totem_hover[self] = nil; update_totem_gear() end)
        end
    end
    Client.method(frame, "HookScript", "OnHide", function() for k in pairs(totem_hover) do totem_hover[k] = nil end end)
    function view:apply_style()
        local ui = (ctx.hud_prefs and ctx.hud_prefs()) or ctx.prefs()
        local pct = K.effective_hud_bg(ui, "totems")
        K.set_surface_alpha(frame, pct, totems_unlocked())
        local face = K.effective_hud_font(api, ui)
        local ol = K.hud_outline_active(ui, pct)
        Client.apply_hud_font(api, title, K.tokens.type.title, face, ol)
        Client.apply_hud_font(api, shared, K.tokens.type.small, face, ol)
        for i = 1, #rows do
            Client.apply_hud_font(api, rows[i].label, K.tokens.type.small, face, ol)
            Client.apply_hud_font(api, rows[i].name, K.tokens.type.body, face, ol)
        end
    end
    function view:sync_lock()
        local moving = totems_unlocked()
        self.locked = not moving
        Client.method(frame, "SetResizable", moving)
        if not moving and resizing then
            resizing = false
            Client.method(frame, "StopMovingOrSizing")
        end
        Client.method(grip, moving and "Show" or "Hide")
        update_totem_gear()
        self:apply_style()
    end
    mover.on_lock_changed = function() view:sync_lock() end
    view:sync_lock()
    function view:restore_size() apply_size(); layout() end
    function view:reset_size()
        if not ctx.demo() then ctx.prefs().my_totems_size = nil end
        Client.method(frame, "SetSize", default_size())
        layout()
    end
    function view:set_locked(value)
        if mover and mover.set_unlocked then mover.set_unlocked(not value) end
        self:sync_lock()
    end
    function view:render(own, publisher, visible, raid_rows)
        local next_raid = raid_rows ~= nil
        total = next_raid and #raid_rows or 4
        local count = math.min(8, total)
        shared_text = publisher and ("Shared by " .. publisher) or ""
        if raid_view ~= next_raid or row_count ~= count then
            raid_view, row_count = next_raid, count
            apply_size()
        end
        layout()
        Client.method(title, "SetText", raid_view and "Raid totems" or "Your totems")
        local picks = {}
        for _, row in ipairs(own) do picks[row.element] = Totems.totem(row.element, row.key) end
        for i, row in ipairs(rows) do
            local item
            if raid_view then item = raid_rows[i] else item = Totems.ELEMENTS[i] end
            row.tip = item and raid_view and {item.name, item.text} or nil
            Client.method(row.frame, "EnableMouse", row.tip ~= nil)
            if item then
                local pick = not raid_view and picks[item.key]
                Client.method(row.label, "SetText", raid_view and item.label or item.name)
                Client.method(row.name, "SetText", raid_view and item.name or pick and pick.name:gsub(" Totem$", "") or "None")
                K.paint(row.name, raid_view and K.tokens.class.SHAMAN or pick and C.ink or C.mut)
                Client.method(row.name, "ClearAllPoints")
                Client.method(row.name, "SetPoint", "LEFT", row.frame, "LEFT", raid_view and 24 or 68, K.label_drop(row.name))
                Client.method(row.name, "SetPoint", "RIGHT", row.frame, "RIGHT", raid_view and -4 * (ICON + 2) - 4 or 0, K.label_drop(row.name))
                for slot, icon in ipairs(row.icons) do
                    local shown
                    if raid_view then shown = item.picks[slot] else shown = slot == 1 and pick end
                    if shown then Client.method(icon, "SetTexture", shown.icon) end
                    Client.method(icon, "ClearAllPoints")
                    if raid_view then Client.method(icon, "SetPoint", "RIGHT", row.frame, "RIGHT", -(4 - slot) * (ICON + 2), 0)
                    else Client.method(icon, "SetPoint", "LEFT", row.frame, "LEFT", 42, 0) end
                    Client.method(icon, shown and "Show" or "Hide")
                end
            end
        end
        Client.method(frame, visible and "Show" or "Hide")
        if mover.plate then Client.method(mover.plate, visible and EDIT.on and "Show" or "Hide") end
    end
    Client.method(frame, "Hide")
    return view
end

local function create_cooldowns(api, ctx)
    local K = kit()
    local frame = Client.create_frame(api, "Frame", "TigerQuartermasterCooldowns", api.UIParent)
    if not frame or not K then return nil end
    local saved_sz = type(ctx.prefs().cooldowns_size) == "table" and ctx.prefs().cooldowns_size or nil
    local init_w = saved_sz and tonumber(saved_sz.w) or 220
    init_w = math.max(180, math.min(420, math.floor(init_w + 0.5)))
    local init_h = saved_sz and tonumber(saved_sz.h) or nil
    if init_h then init_h = math.max(90, math.min(680, math.floor(init_h + 0.5))) end
    Client.method(frame, "SetSize", init_w, init_h or 40)
    K.register(api, frame, "cooldowns", true)
    Client.method(frame, "SetClampedToScreen", true)
    Client.method(frame, "SetMovable", true)
    Client.method(frame, "SetResizable", false)
    if type(frame.SetResizeBounds) == "function" then
        Client.method(frame, "SetResizeBounds", 180, 90, 420, 680)
    else
        Client.method(frame, "SetMinResize", 180, 90)
        Client.method(frame, "SetMaxResize", 420, 680)
    end
    Client.method(frame, "RegisterForDrag", "LeftButton")
    apply_saved_point(api, frame, ctx.prefs().cooldowns_frame, "RIGHT", -280, 40)
    local mover = register_mover(api, frame, "Cooldowns", "cooldowns_frame", ctx.prefs, "RIGHT", -280, 40, ctx.demo)
    local view = {frame = frame, locked = true, width = init_w, max_h = init_h, scroll = 0}
    Client.method(frame, "SetScript", "OnMouseWheel", function(_, delta)
        if not view.max_scroll or view.max_scroll == 0 then return end
        view.scroll = math.max(0, math.min(view.max_scroll, view.scroll + (delta > 0 and -1 or 1)))
        if view.last_groups then view:render(view.last_groups, view.last_visible) end
    end)
    local grip = Client.create_frame(api, "Button", nil, frame)
    Client.method(grip, "SetSize", 14, 14)
    Client.method(grip, "SetPoint", "BOTTOMRIGHT", frame, "BOTTOMRIGHT", -1, 1)
    Client.method(grip, "SetFrameLevel", (Client.method(frame, "GetFrameLevel") or 1) + 10)
    Client.method(grip, "EnableMouse", true)
    K.make_icon(grip, "resize", 16)
    local function cd_unlocked()
        return (mover and mover.unlocked and mover.unlocked()) or EDIT.on == true
    end
    Client.method(grip, "SetScript", "OnMouseDown", function(_, button)
        if not cd_unlocked() then return end
        if button == "RightButton" then
            view.width, view.max_h, view.scroll = 220, nil, 0
            view._fw, view._fh = nil, nil
            if not ctx.demo() then ctx.prefs().cooldowns_size = nil end
            Client.method(frame, "SetWidth", 220)
            if view.last_groups then view:render(view.last_groups, view.last_visible) end
            return
        end
        if button ~= "LeftButton" then return end
        view.resizing = true
        Client.method(frame, "StartSizing", "BOTTOMRIGHT")
    end)
    Client.method(grip, "SetScript", "OnMouseUp", function(_, button)
        if button ~= "LeftButton" or not view.resizing then return end
        view.resizing = nil
        Client.method(frame, "StopMovingOrSizing")
        local w = math.max(180, math.min(420, math.floor((Client.method(frame, "GetWidth") or 220) + 0.5)))
        local h = math.max(90, math.min(680, math.floor((Client.method(frame, "GetHeight") or 180) + 0.5)))
        view.width, view.max_h = w, h
        view._fw, view._fh = w, h
        if not ctx.demo() then ctx.prefs().cooldowns_size = {w = w, h = h} end
        Client.method(frame, "SetSize", w, h)
        if view.last_groups then view:render(view.last_groups, view.last_visible) end
    end)
    Client.method(grip, "SetScript", "OnEnter", function(self)
        tooltip(api, self, "Resize Cooldowns", "Drag to adjust width and height.\nRight-click to reset to default size.")
    end)
    Client.method(grip, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    view.grip = grip
    local _, title_fs, title_rule = K.make_passive(api, frame, "Raid cooldowns")
    view.title_fs, view.title_rule, view.mover = title_fs, title_rule, mover
    local labels, bars = {}, {}
    local cd_hover = {}
    local function cd_is_hovered()
        if next(cd_hover) ~= nil then return true end
        if Client.method(frame, "IsMouseOver") == true then return true end
        if view.gear and Client.method(view.gear, "IsMouseOver") == true then return true end
        if mover.lock_button and Client.method(mover.lock_button, "IsMouseOver") == true then return true end
        return false
    end
    local function update_cd_controls(animate)
        local show_ctrl = not view.locked or cd_is_hovered()
        local changed = view._cd_ctrl_shown ~= show_ctrl
        view._cd_ctrl_shown = show_ctrl
        local lock_btn = mover.lock_button
        if view.gear then
            local was = Client.method(view.gear, "IsShown") == true
            if show_ctrl then
                if not was then Client.method(view.gear, "Show") end
                if animate and not was then Client.play_fade_in(api, view.gear, 0.08)
                else Client.method(view.gear, "SetAlpha", 1) end
            elseif was then
                Client.method(view.gear, "Hide")
            end
        end
        if lock_btn then
            local was = Client.method(lock_btn, "IsShown") == true
            if show_ctrl then
                if not was then Client.method(lock_btn, "Show") end
                if animate and not was then Client.play_fade_in(api, lock_btn, 0.08)
                else Client.method(lock_btn, "SetAlpha", 1) end
            elseif was then
                Client.method(lock_btn, "Hide")
            end
        end
        if changed and view.last_groups and labels[1] then
            local right_x = (view.locked and show_ctrl) and -48 or -8
            if labels[1]._rx ~= right_x and labels[1]._y then
                labels[1]._rx = right_x
                Client.method(labels[1].right, "ClearAllPoints")
                Client.method(labels[1].right, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", right_x, -labels[1]._y)
            end
        end
    end
    local function hook_cd_hover(widget)
        if not widget then return end
        Client.method(widget, "HookScript", "OnEnter", function(self)
            cd_hover[self] = true
            update_cd_controls(true)
        end)
        Client.method(widget, "HookScript", "OnLeave", function(self)
            cd_hover[self] = nil
            update_cd_controls(false)
        end)
    end
    Client.method(frame, "HookScript", "OnHide", function()
        for k in pairs(cd_hover) do cd_hover[k] = nil end
    end)
    local gear = EDIT.make_gear(api, frame, -26, -4, function(button)
        if button == "RightButton" then
            if ctx.choose then ctx.choose() end
        elseif ctx.open_window_settings then
            ctx.open_window_settings("cooldowns")
        elseif ctx.choose then
            ctx.choose()
        end
    end, "Window settings", "Left-click for opacity and layout.\nRight-click to choose spells.")
    view.gear = gear
    view.update_controls = update_cd_controls
    hook_cd_hover(frame)
    hook_cd_hover(gear)
    hook_cd_hover(mover.lock_button)
    mover.on_lock_changed = function()
        if view.sync_lock then view:sync_lock() end
    end
    for i = 1, 4 do
        local fs = K.make_font(api, frame, "GameFontNormalSmall", "LEFT")
        Client.method(fs, "SetWidth", 140)
        Client.safe_text_color(fs, unpack(C.dim))
        Client.apply_hud_shadow(fs, false)
        local right = K.make_font(api, frame, "GameFontDisableSmall", "RIGHT")
        Client.method(right, "SetWidth", 70)
        Client.safe_text_color(right, unpack(C.dim))
        Client.apply_hud_shadow(right, false)
        labels[i] = {text = fs, right = right}
    end
    local MAX_BARS = 32
    local function ensure_bar(i)
        if bars[i] then return bars[i] end
        if i > MAX_BARS then return nil end
        local sb = K.make_bar(api, frame, 212, 20)
        local bar = sb.frame
        Client.method(bar, "EnableMouse", true)
        Client.method(bar, "EnableMouseWheel", true)
        Client.method(bar, "RegisterForDrag", "LeftButton")
        for _, event in ipairs({"OnDragStart", "OnDragStop", "OnMouseWheel"}) do
            Client.method(bar, "SetScript", event, function(_, ...)
                local handler = Client.method(frame, "GetScript", event)
                if handler then handler(frame, ...) end
            end)
        end
        Client.method(bar, "SetScript", "OnEnter", function(self)
            cd_hover[self] = true
            update_cd_controls(true)
            if self.tq_tooltip then tooltip(api, self, self.tq_tooltip) end
        end)
        Client.method(bar, "SetScript", "OnLeave", function(self)
            cd_hover[self] = nil
            update_cd_controls(false)
            Client.hide_item_tooltip(api)
        end)
        local icon_box = Client.create_frame(api, "Frame", nil, bar)
        Client.method(icon_box, "SetSize", 18, 18)
        Client.method(icon_box, "SetPoint", "LEFT", bar, "LEFT", 1, 0)
        local icon_border = K.add_border(icon_box, unpack(C.stroke))
        local icon = Client.safe_icon_texture(icon_box, "ARTWORK")
        Client.method(icon, "SetPoint", "TOPLEFT", icon_box, "TOPLEFT", 1, -1)
        Client.method(icon, "SetPoint", "BOTTOMRIGHT", icon_box, "BOTTOMRIGHT", -1, 1)
        local name = K.make_font(api, bar, "GameFontHighlight", "LEFT")
        Client.apply_font(name, K.tokens.type.body)
        Client.apply_hud_shadow(name, false)
        Client.method(name, "SetPoint", "LEFT", bar, "LEFT", 22, K.label_drop(name))
        Client.method(name, "SetWidth", 132)
        Client.method(name, "SetWordWrap", false)
        local detail = K.make_font(api, bar, "GameFontHighlight", "LEFT")
        Client.apply_font(detail, K.tokens.type.body)
        Client.apply_hud_shadow(detail, false)
        Client.method(detail, "SetPoint", "LEFT", name, "RIGHT", 4, 0)
        Client.method(detail, "SetWordWrap", false)
        local state = K.make_font(api, bar, "GameFontHighlight", "RIGHT")
        Client.apply_font(state, K.tokens.type.body)
        Client.apply_hud_shadow(state, false)
        Client.method(state, "SetPoint", "RIGHT", bar, "RIGHT", -4, K.label_drop(state))
        Client.method(state, "SetWidth", 56)
        bars[i] = {frame = bar, sb = sb, fill = sb.fill, icon = icon, icon_border = icon_border, name = name, detail = detail, state = state}
        if view._style_a ~= nil then
            sb:set_track_alpha(view._style_a)
            Client.apply_hud_font(api, name, K.tokens.type.body, view._style_face, view._style_ol)
            Client.apply_hud_font(api, detail, K.tokens.type.body, view._style_face, view._style_ol)
            Client.apply_hud_font(api, state, K.tokens.type.body, view._style_face, view._style_ol)
        end
        return bars[i]
    end

    function view:apply_style()
        local ui = (ctx.hud_prefs and ctx.hud_prefs()) or ctx.prefs()
        local pct = K.effective_hud_bg(ui, "cooldowns")
        local a = K.set_surface_alpha(frame, pct, cd_unlocked())
        local face = K.effective_hud_font(api, ui)
        local ol = K.hud_outline_active(ui, pct)
        self._style_a, self._style_face, self._style_ol = a, face, ol
        if title_fs then Client.apply_hud_font(api, title_fs, K.tokens.type.title, face, ol) end
        for i = 1, #labels do
            Client.apply_hud_font(api, labels[i].text, K.tokens.type.small, face, ol)
            Client.apply_hud_font(api, labels[i].right, K.tokens.type.small, face, ol)
        end
        for i = 1, #bars do
            local b = bars[i]
            if b then
                b.sb:set_track_alpha(a)
                Client.apply_hud_font(api, b.name, K.tokens.type.body, face, ol)
                Client.apply_hud_font(api, b.detail, K.tokens.type.body, face, ol)
                Client.apply_hud_font(api, b.state, K.tokens.type.body, face, ol)
            end
        end
    end

    function view:reset_size()
        self.width, self.max_h, self.scroll = 220, nil, 0
        self._fw, self._fh = nil, nil
        if not ctx.demo() then ctx.prefs().cooldowns_size = nil end
        Client.method(frame, "SetWidth", 220)
        if self.last_groups then self:render(self.last_groups, self.last_visible) end
    end

    function view:sync_lock()
        local moving = cd_unlocked()
        self.locked = not moving
        Client.method(frame, "SetResizable", moving)
        if not moving and self.resizing then
            self.resizing = nil
            Client.method(frame, "StopMovingOrSizing")
        end
        Client.method(frame, "EnableMouse", true)
        Client.method(grip, moving and "Show" or "Hide")
        self.grip_visible = moving
        -- Hide "Raid cooldowns" title when locked (keep group labels visible).
        if title_fs then Client.method(title_fs, moving and "Show" or "Hide") end
        if title_rule then Client.method(title_rule, moving and "Show" or "Hide") end
        self:apply_style()
        update_cd_controls(false)
        if self.last_groups then self:render(self.last_groups, self.last_visible) end
    end

    function view:set_locked(value)
        if mover and mover.set_unlocked then mover.set_unlocked(not value) end
        self:sync_lock()
    end
    view:sync_lock()

    -- groups: {{label, right, rows = {{icon, name, class, state, ratio, text, own_next}}}}
    local flat_kind, flat_a, flat_b = {}, {}, {}
    function view:render(groups, visible)
        self.last_groups, self.last_visible = groups, visible
        local cur_w = self.width or 220
        local bar_w = math.max(160, cur_w - 8)
        local label_w = math.max(90, cur_w - 82)
        local flat_n = 0
        if groups then
            for gi = 1, #groups do
                local g = groups[gi]
                local grows = g and g.rows
                if grows and #grows > 0 then
                    flat_n = flat_n + 1
                    flat_kind[flat_n] = "head"
                    flat_a[flat_n] = g.label
                    flat_b[flat_n] = g.right or ""
                    for ri = 1, #grows do
                        flat_n = flat_n + 1
                        flat_kind[flat_n] = "row"
                        flat_a[flat_n] = grows[ri]
                        flat_b[flat_n] = nil
                    end
                end
            end
        end
        local top_y = self.locked and 6 or K.PASSIVE_TOP
        local limit_h = self.max_h or (self.grip_visible and K.tokens.panel.moving[2] or K.tokens.panel.cooldown[2])
        local available = limit_h - top_y - (self.grip_visible and 14 or 4)
        self.max_scroll = flat_n
        for idx = flat_n, 1, -1 do
            available = available - (flat_kind[idx] == "head" and 16 or 21)
            if available < 0 then break end
            self.max_scroll = idx - 1
        end
        self.scroll = math.max(0, math.min(self.max_scroll, self.scroll))
        local y, li, bi = top_y, 1, 1
        for idx = 1 + self.scroll, flat_n do
            local kind = flat_kind[idx]
            local need = kind == "head" and 16 or 21
            if y + need + (self.grip_visible and 14 or 4) > limit_h then break end
            if kind == "head" then
                local label = labels[li]
                if label then
                    li = li + 1
                    put(label, "_w", label_w, label.text, "SetWidth")
                    local right_x = (li == 2 and self.locked and self._cd_ctrl_shown) and -48 or -8
                    if label._y ~= y or label._rx ~= right_x then
                        label._y, label._rx = y, right_x
                        Client.method(label.text, "ClearAllPoints"); Client.method(label.text, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 8, -y)
                        Client.method(label.right, "ClearAllPoints"); Client.method(label.right, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", right_x, -y)
                    end
                    local lt, rt_txt = flat_a[idx], flat_b[idx]
                    put(label, "_text", lt, label.text, "SetText")
                    put(label, "_right", rt_txt, label.right, "SetText")
                    if label._shown ~= true then
                        label._shown = true
                        Client.method(label.text, "Show"); Client.method(label.right, "Show")
                    end
                end
                y = y + 16
            else
                local b = ensure_bar(bi)
                if not b then break end
                bi = bi + 1
                local r = flat_a[idx]
                put(b, "_wheel", self.max_scroll > 0, b.frame, "EnableMouseWheel")
                b.frame.tq_tooltip = r.tooltip or r.name
                if b._w ~= bar_w then
                    b._w = bar_w
                    b.sb:set_size(bar_w, 20)
                end
                local state_w = r.own_next and 56 or (bar_w < 200 and 30 or 40)
                local avail = bar_w - 29 - state_w
                local name_w = math.min(84, math.floor(avail * 0.43))
                local detail = r.detail or ""
                if b._detail_measure_text ~= detail then
                    b._detail_measure_text = detail
                    Client.method(b.detail, "SetText", detail)
                    if r.has_target then
                        local measured = Client.method(b.detail, "GetUnboundedStringWidth")
                        if not measured then
                            Client.method(b.detail, "SetWidth", bar_w)
                            b._detail_w = nil
                            measured = Client.method(b.detail, "GetStringWidth")
                        end
                        b._detail_measure = math.ceil(measured or 0)
                    end
                end
                if r.has_target then name_w = math.min(name_w, math.max(18, avail - 4 - b._detail_measure)) end
                put(b, "_name_w", name_w, b.name, "SetWidth")
                put(b, "_detail_w", math.max(1, avail - name_w - 4), b.detail, "SetWidth")
                put(b, "_state_w", state_w, b.state, "SetWidth")
                if b._y ~= y then
                    b._y = y
                    Client.method(b.frame, "ClearAllPoints")
                    Client.method(b.frame, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 4, -y)
                end
                local icon_path = r.icon or "Interface\\Icons\\INV_Misc_QuestionMark"
                put(b, "_icon", icon_path, b.icon, "SetTexture")
                put(b, "_name", K.player_name(r.name), b.name, "SetText")
                put(b, "_text", r.text, b.state, "SetText")
                local ratio = math.max(0, math.min(1, r.ratio or 0))
                local st_key = r.state or "unknown"
                local fill_shown = not (st_key == "unknown" or st_key == "offline")
                local r_class = r.class or false
                if b._st_key ~= st_key or b._r_class ~= r_class then
                    b._st_key, b._r_class = st_key, r_class
                    if st_key == "ready" then
                        local cc = (r.class and K.tokens.class[r.class]) or C.ok
                        b.sb:set_color(Client.channels(cc, K.tokens.alpha.barReady))
                        K.paint(b.name, C.ink)
                        K.set_border_color(b.icon_border, unpack(C.stroke))
                        Client.method(b.icon, "SetDesaturated", false)
                        Client.method(b.icon, "SetAlpha", 1)
                    elseif st_key == "active" then
                        b.sb:set_color(Client.channels(C.glow, K.tokens.alpha.barActive))
                        K.paint(b.name, C.ink)
                        K.set_border_color(b.icon_border, unpack(C.glow))
                        Client.method(b.icon, "SetDesaturated", false)
                        Client.method(b.icon, "SetAlpha", 1)
                    elseif st_key == "cooldown" then
                        b.sb:set_color(Client.channels(C.track, 1))
                        K.paint(b.name, C.dim)
                        K.set_border_color(b.icon_border, unpack(C.stroke))
                        Client.method(b.icon, "SetDesaturated", true)
                        Client.method(b.icon, "SetAlpha", 0.75)
                    else
                        K.paint(b.name, C.dim)
                        K.set_border_color(b.icon_border, unpack(C.stroke))
                        Client.method(b.icon, "SetDesaturated", true)
                        Client.method(b.icon, "SetAlpha", 0.45)
                    end
                end
                b.sb:set_fill_shown(fill_shown)
                b.sb:set_ratio(st_key == "ready" and 1 or ratio)
                local own_next = r.own_next == true
                if b._own_next ~= own_next or b._next_st ~= st_key then
                    b._own_next, b._next_st = own_next, st_key
                    if own_next then
                        Client.apply_font(b.state, K.tokens.type.section)
                        Client.apply_hud_shadow(b.state, false)
                        K.paint(b.state, C.ink)
                    else
                        Client.apply_font(b.state, K.tokens.type.body)
                        Client.apply_hud_shadow(b.state, false)
                        K.paint(b.state, (st_key == "unknown" or st_key == "offline") and C.dim or C.ink)
                    end
                end
                if b._shown ~= true then
                    b._shown = true
                    Client.method(b.frame, "Show")
                end
                y = y + 21
            end
        end
        for i = li, #labels do
            if labels[i]._shown ~= false then
                labels[i]._shown = false
                Client.method(labels[i].text, "Hide"); Client.method(labels[i].right, "Hide")
            end
        end
        for i = bi, #bars do
            if bars[i]._shown ~= false then
                bars[i]._shown = false
                Client.method(bars[i].frame, "Hide")
            end
        end
        local empty = flat_n == 0
        if not self.resizing then
            local target_h = self.max_h or math.min(limit_h, y + (self.grip_visible and 14 or 4))
            put(self, "_fw", cur_w, frame, "SetWidth")
            put(self, "_fh", target_h, frame, "SetHeight")
        end
        local fshown = (visible and not empty) or not self.locked
        if self._fshown ~= fshown then
            self._fshown = fshown
            Client.method(frame, fshown and "Show" or "Hide")
        end
    end
    view._fshown = false
    Client.method(frame, "Hide")
    return view
end

local icon_drop_cache = {}
local function icons_for_drop(drop)
    local c = icon_drop_cache[drop]
    if c then return c end
    local ready = string.format("|TInterface\\AddOns\\TigerQuartermaster\\Media\\ready:14:14:0:%d|t", drop)
    local fix = string.format("|TInterface\\AddOns\\TigerQuartermaster\\Media\\fix:14:14:0:%d|t", drop)
    local none = string.format("|TInterface\\AddOns\\TigerQuartermaster\\Media\\none:14:14:0:%d|t", drop)
    local look = string.format("|TInterface\\AddOns\\TigerQuartermaster\\Media\\look:14:14:0:%d|t", drop)
    local flag_fix = string.format("|TInterface\\AddOns\\TigerQuartermaster\\Media\\fix:12:12:0:%d|t", drop)
    local flag_look = CODE.warn .. "!|r"
    c = {
        ready = ready, fix = fix, none = none, look = look,
        groups = {fix, none, look, ready},
        flag = {fix = flag_fix, look = flag_look},
        addon = {ready = ready, look = flag_look, waiting = none, none = fix},
        lead = string.format(" |TInterface\\AddOns\\TigerQuartermaster\\Media\\lead:12:12:0:%d|t", drop),
        assist = string.format(" |TInterface\\AddOns\\TigerQuartermaster\\Media\\assist:12:12:0:%d|t", drop),
    }
    icon_drop_cache[drop] = c
    return c
end
local READY_ICONS = icons_for_drop(Client.icon_drop(nil, 2.5))
local GROUP_ICONS = READY_ICONS.groups
RaidTools.READY_ICONS, RaidTools.GROUP_ICONS = READY_ICONS, GROUP_ICONS

-- A small bar that shows one line for 12 seconds. The pull check notice and the last pull notice use it.
-- A click opens only the current notice before its deadline.
RaidTools.NOTICE_SECONDS = 12
local NOTICE_GREEN, NOTICE_RED = C.ok, C.fail
local function create_notice(api, ctx, spec)
    local K = kit()
    local frame = Client.create_frame(api, "Button", spec.name, api.UIParent)
    if not frame or not K then return nil end
    Client.method(frame, "SetSize", 340, 34)
    Client.method(frame, "SetFrameStrata", "HIGH")
    Client.method(frame, "SetClampedToScreen", true)
    Client.method(frame, "SetMovable", true)
    apply_saved_point(api, frame, ctx.prefs()[spec.pref], spec.point, spec.x, spec.y)
    local dragged = false
    register_mover(api, frame, spec.label, spec.pref, ctx.prefs, spec.point, spec.x, spec.y, ctx.demo, function() dragged = true end)
    Client.method(frame, "EnableMouse", true)
    Client.method(frame, "RegisterForClicks", "LeftButtonUp")
    Client.method(frame, "RegisterForDrag", "LeftButton")
    K.make_surface(frame)
    local rule = K.make_cut(frame, C.ok)
    Client.method(rule, "SetPoint", "BOTTOMLEFT", frame, "BOTTOMLEFT", 10, 4)
    Client.method(rule, "SetWidth", 320)
    local text = K.make_font(api, frame, "GameFontHighlight", "LEFT")
    Client.method(text, "SetPoint", "LEFT", frame, "LEFT", 10, 1)
    Client.method(text, "SetWidth", 300)
    local notice = {frame = frame}
    Client.method(frame, "SetScript", "OnClick", function()
        if dragged then dragged = false return end
        if not notice.until_t or ctx.now() >= notice.until_t then return end
        Client.method(frame, "Hide")
        notice.until_t = nil
        ctx.click(notice)
    end)
    function notice:post(line, color, now)
        Client.method(rule, "SetVertexColor", color[1], color[2], color[3], 1)
        Client.method(text, "SetText", line)
        self.until_t = now + RaidTools.NOTICE_SECONDS
        Client.method(frame, "Show")
    end
    function notice:tick(now)
        if self.until_t and now >= self.until_t then self.until_t = nil; Client.method(frame, "Hide") end
    end
    Client.method(frame, "Hide")
    return notice
end

-- The raider's notice after a pull check: green when ready, red with the count of problems.
function RaidTools.check_notice_text(result, frame)
    local ic = icons_for_drop(Client.icon_drop(frame, 2.5))
    if result.fix == 0 then return ic.ready .. "  Pull check: you are ready." end
    return ic.fix .. "  Not ready. " .. count_text(result.fix, "problem", "problems") .. ". Click to see."
end

-- Quality colors come from the single shared T.quality table in UI.lua.
local function quality_hex(q)
    local K = kit()
    if K and K.quality_hex then return K.quality_hex(q) end
    return nil
end

-- 17 slot rows: Slot, Item, Lvl, Enchant (and flags). Row height 15.
local function create_slot_table(api, parent, x, y, w, row_h)
    local K = kit()
    local box = Client.create_frame(api, "Frame", nil, parent)
    Client.method(box, "SetPoint", "TOPLEFT", parent, "TOPLEFT", x, -y)
    Client.method(box, "SetSize", w, 24 + 17 * row_h)
    K.make_well(box)
    local cols = {{"Slot", 72}, {"Item", math.floor((w - 72 - 40) * 0.50)}, {"Level", 40}}
    cols[4] = {"Enchant", w - 72 - cols[2][2] - 40 - 12}
    local cx = 8
    for _, c in ipairs(cols) do
        local fs = K.make_font(api, box, "GameFontDisableSmall", "LEFT")
        Client.method(fs, "SetPoint", "TOPLEFT", box, "TOPLEFT", cx, -5)
        Client.method(fs, "SetWidth", c[2])
        Client.method(fs, "SetText", c[1])
        c.x = cx
        cx = cx + c[2]
    end
    local rows = {}
    for i = 1, 17 do
        local row = Client.create_frame(api, "Frame", nil, box)
        Client.method(row, "SetSize", w - 4, row_h)
        Client.method(row, "SetPoint", "TOPLEFT", box, "TOPLEFT", 2, -24 - (i - 1) * row_h)
        Client.method(row, "EnableMouse", true)
        local stripe = Client.safe_color_texture(row, "BACKGROUND", Client.channels(C.white, i % 2 == 0 and 0.025 or 0))
        Client.method(stripe, "SetAllPoints", row)
        local cells = {}
        for c, spec in ipairs(cols) do
            local fs = K.make_font(api, row, "GameFontHighlightSmall", "LEFT")
            Client.method(fs, "SetPoint", "LEFT", row, "LEFT", spec.x - 2, 0)
            Client.method(fs, "SetWidth", c == #cols and (w - 4) - (spec.x - 2) - 2 or spec[2] - 4)
            Client.method(fs, "SetWordWrap", false)
            cells[c] = fs
        end
        local entry = {frame = row, cells = cells}
        Client.method(row, "SetScript", "OnEnter", function(self)
            local ref = entry._item_ref
            if ref then Client.show_item_tooltip(api, self, ref) end
        end)
        Client.method(row, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
        rows[i] = entry
    end
    local tbl = {box = box}
    -- entries: {slot, item_id, link, name, color, level, enchant_text, enchant_muted, flags, buff}
    function tbl:render(entries)
        local flag_icon = icons_for_drop(Client.icon_drop(box, 2.5)).flag
        for i, row in ipairs(rows) do
            local e = entries[i]
            if e then
                Client.method(row.cells[1], "SetText", CODE.mut .. (SLOT_NAMES[e.slot] or "") .. "|r")
                local name = e.item_id and (e.name and ("|c" .. (e.color or "ffffffff") .. e.name .. "|r") or CODE.mut .. "Loading...|r")
                    or CODE.mut .. "(empty)|r"
                Client.method(row.cells[2], "SetText", name)
                Client.method(row.cells[3], "SetText", e.level and tostring(e.level) or "")
                local parts = {}
                for _, f in ipairs(e.flags or {}) do
                    parts[#parts + 1] = flag_icon[f.level] .. " " .. (f.level == "fix" and CODE.fail or CODE.warn) .. f.text .. "|r"
                end
                local ench = e.enchant_text and ((e.enchant_muted and CODE.mut or CODE.ok) .. e.enchant_text .. "|r") or nil
                if ench then parts[#parts + 1] = ench end
                -- The minutes do not fit next to the enchant text.
                if e.buff then parts[#parts + 1] = CODE.info .. e.buff:gsub(" %(%d+ min%)", "") .. "|r" end
                Client.method(row.cells[4], "SetText", table.concat(parts, "  "))
                row._item_ref = e.link or e.item_id
                Client.method(row.frame, "Show")
            else
                row._item_ref = nil
                Client.method(row.frame, "Hide")
            end
        end
    end
    return tbl
end

-- My gear: one tile for each slot in two columns, the slots with a problem first. The border of the icon has the state.
function RaidTools.create_gear_tiles(api, parent, y, inset)
    local K = kit()
    local pad = inset or 0
    local TILE_W, TILE_H = math.floor((K.PAGE.W - pad * 2 - K.PAGE.GAP) / 2), 54
    local tiles = {}
    for i = 1, 17 do
        local tile = Client.create_frame(api, "Frame", nil, parent)
        Client.method(tile, "SetSize", TILE_W, TILE_H)
        Client.method(tile, "SetPoint", "TOPLEFT", parent, "TOPLEFT", pad + (i - 1) % 2 * (TILE_W + K.PAGE.GAP), -y - math.floor((i - 1) / 2) * TILE_H)
        Client.method(tile, "EnableMouse", true)
        local box = Client.create_frame(api, "Frame", nil, tile)
        Client.method(box, "SetPoint", "LEFT", tile, "LEFT", 0, 0)
        Client.method(box, "SetSize", 38, 38)
        local fill = Client.safe_color_texture(box, "BACKGROUND", unpack(C.head))
        Client.method(fill, "SetAllPoints", box)
        local icon = Client.safe_icon_texture(box, "ARTWORK")
        Client.method(icon, "SetPoint", "TOPLEFT", box, "TOPLEFT", 1, -1)
        Client.method(icon, "SetPoint", "BOTTOMRIGHT", box, "BOTTOMRIGHT", -1, 1)
        local entry = {frame = tile, icon = icon, border = K.add_border(box, unpack(C.rule))}
        local function text(point, x, dy, w, align)
            local fs = K.make_font(api, tile, "GameFontHighlightSmall", align)
            Client.method(fs, "SetPoint", point, tile, point, x, dy)
            Client.method(fs, "SetWidth", w)
            Client.method(fs, "SetWordWrap", false)
            return fs
        end
        entry.name = text("TOPLEFT", 48, -11, TILE_W - 84, "LEFT")
        entry.level = text("TOPRIGHT", 0, -11, 30, "RIGHT")
        entry.note = text("TOPLEFT", 48, -29, TILE_W - 48, "LEFT")
        Client.method(tile, "SetScript", "OnEnter", function(self)
            if entry.ref then Client.show_item_tooltip(api, self, entry.ref) end
        end)
        Client.method(tile, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
        tiles[i] = entry
    end
    local view = {tiles = tiles}
    -- Problems first, then warnings. limit is the most tiles to show.
    function view:render(entries, limit)
        local order, rank = {}, {}
        for i, e in ipairs(entries) do
            order[i], rank[e] = e, i + (e.item_id and 100 or 200)
            for _, f in ipairs(e.flags or {}) do rank[e] = math.min(rank[e], i + (f.level == "fix" and 0 or 50)) end
        end
        table.sort(order, function(a, b) return rank[a] < rank[b] end)
        for i, tile in ipairs(tiles) do
            local e = i <= (limit or #tiles) and order[i] or nil
            Client.method(tile.frame, e and "Show" or "Hide")
            tile.ref = e and (e.link or e.item_id)
            if e then
                Client.method(tile.icon, "SetTexture", e.item_id and Client.get_item_icon(api, e.item_id, e.name) or nil)
                Client.method(tile.icon, e.item_id and "Show" or "Hide")
                K.set_border_color(tile.border, unpack(rank[e] < 50 and C.fail or rank[e] < 100 and C.warn or C.rule))
                Client.method(tile.name, "SetText", e.item_id and (e.name and ("|c" .. (e.color or "ffffffff") .. e.name .. "|r") or CODE.mut .. "Loading...|r")
                    or CODE.mut .. "Empty|r")
                Client.method(tile.level, "SetText", e.level and tostring(e.level) or "")
                local parts = {CODE.mut .. (SLOT_NAMES[e.slot] or "") .. "|r"}
                for _, f in ipairs(e.flags or {}) do parts[#parts + 1] = (f.level == "fix" and CODE.fail or CODE.warn) .. f.text .. "|r" end
                if e.enchant_text then parts[#parts + 1] = (e.enchant_muted and CODE.mut or CODE.ok) .. e.enchant_text .. "|r" end
                if e.buff then parts[#parts + 1] = CODE.info .. e.buff:gsub(" %(%d+ min%)", "") .. "|r" end
                Client.method(tile.note, "SetText", table.concat(parts, "  "))
            end
        end
    end
    return view
end

-- Recap panel in the hub: pulls on the left, the selected pull on the right; or boss stats.
local TONE_COLOR = {kill = CODE.ok, wipe = CODE.fail, live = CODE.warn}
local HEAD_H, LIST_HEAD, STRIP_Y, LINE_STEP = 138, 34, 80, 18
local HEAD_BTN_H = 18 -- the buttons of the pull header end above the result row
local LIST_FILTERS = {{"all", "All pulls"}, {"wipe", "Wipes"}, {"kill", "Kills"}}
local LIST_SCOPES = {{"tonight", "Tonight"}, {"all", "All saved"}}
local BOSS_ROW_H, BOSS_ROWS, BOSS_BARS, BOSS_MARKS = 24, 10, 30, 14

local function create_recap_panel(api, parent, ctx)
    local K = kit()
    local panel = Client.create_frame(api, "Frame", nil, parent)
    Client.method(panel, "SetPoint", "TOPLEFT", parent, "TOPLEFT", K.PAGE.X, -K.PAGE.TOP)
    Client.method(panel, "SetPoint", "BOTTOMRIGHT", parent, "BOTTOMRIGHT", -16, K.PAGE.BOTTOM)
    Client.method(panel, "SetFrameLevel", (Client.method(parent, "GetFrameLevel") or 1) + 2)
    local view = {panel = panel, tab = "pulls", filter = "all", scroll = 0, dscroll = 0, open = {}}
    local BOX_Y = K.PAGE.HEAD_UP
    local BOX_H = K.PAGE.BOX_END - BOX_Y
    local BOX_BELOW = BOX_Y + 28 -- a tall panel keeps the boxes 28 px above its bottom edge, where the hint stands
    function view:select_tab(key)
        if key == "pulls" or key == "bosses" then
            view.tab = key
            view:render()
        end
    end
    local summary = K.make_font(api, panel, "GameFontHighlight", "RIGHT")
    Client.method(summary, "SetPoint", "RIGHT", panel, "TOPRIGHT", -K.PAGE.HEAD_RIGHT, K.PAGE.TOP - K.PAGE.HEAD_MID)
    -- Show the latest pull first. Date headers use 16 px. Pulls use 40 px.
    local list = Client.create_frame(api, "Frame", nil, panel)
    Client.method(list, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -BOX_Y)
    Client.method(list, "SetSize", 156, BOX_H)
    Client.method(list, "SetFrameLevel", (Client.method(panel, "GetFrameLevel") or 1) + 2)
    K.make_well(list)
    local list_rule = K.make_line(list, "h", 1, C.rule, "ARTWORK", 0.86)
    if list_rule then
        Client.method(list_rule, "SetPoint", "TOPLEFT", list, "TOPLEFT", 1, -LIST_HEAD)
        Client.method(list_rule, "SetWidth", 154)
    end
    -- One control for what the list shows. Its menu has the two choices: which pulls, and from when.
    local function pick(field, value)
        view[field] = value
        view.pick, view.scroll, view.dscroll = nil, 0, 0
        view:render()
    end
    local show = K.make_dropdown_trigger(api, list, 0, 4, 152, 24, "", function()
        local rows = {}
        for _, group in ipairs({{"Show", "filter", LIST_FILTERS}, {"From", "scope", LIST_SCOPES}}) do
            rows[#rows + 1] = {text = group[1], header = true}
            for _, spec in ipairs(group[3]) do
                rows[#rows + 1] = {text = spec[2], active = view[group[2]] == spec[1] or group[2] == "scope" and view.shown_scope == spec[1],
                    action = function() pick(group[2], spec[1]) end}
            end
        end
        ctx.menu():toggle(view.show.button, rows, 152)
    end)
    view.show = show
    local rows = {}
    for i = 1, 18 do
        local b = K.make_button(api, list, 144, 40, "", "GameFontHighlightSmall", nil)
        Client.method(b.button, "SetFrameLevel", (Client.method(list, "GetFrameLevel") or 1) + 2)
        K.add_hover(b)
        Client.method(b.button, "SetScript", "OnClick", function()
            if not b.pull_id then return end
            view.pick = b.pull_id; view.dscroll = 0; view:render()
        end)
        Client.method(b.label, "ClearAllPoints")
        Client.method(b.label, "SetPoint", "TOPLEFT", b.button, "TOPLEFT", 6, -7)
        -- The label takes the width of the row. The name is not cut by the addon.
        Client.method(b.label, "SetWidth", 132)
        Client.method(b.label, "SetJustifyH", "LEFT")
        Client.method(b.label, "SetWordWrap", false)
        local line2 = K.make_font(api, b.button, "GameFontHighlightSmall", "LEFT")
        Client.method(line2, "SetPoint", "TOPLEFT", b.button, "TOPLEFT", 6, -23)
        Client.method(line2, "SetWidth", 130)
        Client.method(line2, "SetWordWrap", false)
        b.line2 = line2
        rows[i] = b
    end
    local heads = {}
    for i = 1, 12 do
        heads[i] = K.make_font(api, list, "GameFontDisableSmall", "LEFT")
        Client.method(heads[i], "SetWidth", 136)
        Client.method(heads[i], "SetWordWrap", false)
    end
    local list_bar = K.make_scrollbar(api, list, LIST_HEAD + 2, BOX_H - LIST_HEAD - 4)
    Client.method(list, "EnableMouseWheel", true)
    Client.method(list, "SetScript", "OnMouseWheel", function(_, delta)
        view.scroll = math.max(0, view.scroll + (delta > 0 and -1 or 1)); view:render()
    end)

    -- The header stays in place while the detail rows scroll.
    local detail = Client.create_frame(api, "Frame", nil, panel)
    Client.method(detail, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 164, -BOX_Y)
    Client.method(detail, "SetSize", 400, BOX_H)
    K.make_well(detail)
    view.detail = detail
    local reload = K.make_button(api, detail, 150, HEAD_BTN_H, "", "GameFontHighlightSmall", function() view:reload_for_log() end)
    Client.method(reload.button, "SetPoint", "TOPRIGHT", detail, "TOPRIGHT", -130, -6)
    Client.method(reload.button, "SetMotionScriptsWhileDisabled", true)
    local reload_note = K.make_reload_note(api, detail, "right", true)
    -- The caution stands at the right edge: under the button it would cover the result row.
    Client.method(reload_note.frame, "SetPoint", "TOPRIGHT", detail, "TOPRIGHT", -10, -30)
    local reload_status = K.make_font(api, detail, "GameFontDisableSmall", "RIGHT")
    Client.method(reload_status, "SetPoint", "TOPRIGHT", detail, "TOPRIGHT", -32, -115)
    Client.method(reload_status, "SetWidth", 140)
    Client.method(reload_status, "SetWordWrap", false)
    local auto_log_btn = K.make_button(api, detail, 70, HEAD_BTN_H, "Auto-log", "GameFontHighlightSmall", function()
        ctx.enable_auto_log(); view:render()
    end)
    Client.method(auto_log_btn.button, "SetPoint", "TOPRIGHT", detail, "TOPRIGHT", -130, -6)
    Client.method(auto_log_btn.button, "Hide")
    local strategy_btn = K.make_button(api, detail, 112, HEAD_BTN_H, "", "GameFontHighlightSmall", function() view:open_strategy() end)
    Client.method(strategy_btn.button, "SetPoint", "TOPRIGHT", detail, "TOPRIGHT", -10, -6)
    Client.method(strategy_btn.button, "SetMotionScriptsWhileDisabled", true)

    local head_line = K.make_line(detail, "h", 1, C.bevel, "ARTWORK", 0.86)
    if head_line then
        Client.method(head_line, "SetPoint", "TOPLEFT", detail, "TOPLEFT", 1, -(HEAD_H + 1))
        Client.method(head_line, "SetPoint", "TOPRIGHT", detail, "TOPRIGHT", -1, -(HEAD_H + 1))
    end
    local title = K.make_font(api, detail, "GameFontNormal", "LEFT")
    Client.method(title, "SetPoint", "TOPLEFT", detail, "TOPLEFT", 10, -8)
    Client.method(title, "SetWidth", 116)
    Client.method(title, "SetWordWrap", false)
    Client.safe_text_color(title, K.C.title[1], K.C.title[2], K.C.title[3])
    local result = K.make_font(api, detail, "GameFontNormalLarge", "LEFT")
    Client.apply_font(result, K.tokens.type.figure)
    Client.method(result, "SetPoint", "TOPLEFT", detail, "TOPLEFT", 10, -24)
    Client.method(result, "SetWordWrap", false)
    local meta = K.make_font(api, detail, "GameFontHighlightSmall", "LEFT")
    Client.method(meta, "SetPoint", "TOPLEFT", detail, "TOPLEFT", 10, -52)
    Client.method(meta, "SetWidth", 380)
    Client.method(meta, "SetWordWrap", false)
    local view_btns = {}
    local VIEW_SPECS = {{"raid", "Raid", 52}, {"healer", "Healer", 60}, {"tank", "Tank", 52}, {"me", "Me", 44}}
    for _, spec in ipairs(VIEW_SPECS) do
        local vb = K.make_segment_button(api, detail, spec[3], spec[2], function()
            ctx.pick_view(spec[1]); view.dscroll = 0; view:render()
        end)
        view_btns[spec[1]] = {btn = vb, w = spec[3], key = spec[1]}
    end
    local strip = Client.create_frame(api, "Frame", nil, detail)
    Client.method(strip, "SetPoint", "TOPLEFT", detail, "TOPLEFT", 10, -STRIP_Y)
    Client.method(strip, "SetSize", RaidTools.STRIP_W, 22)
    local strip_bg = Client.safe_color_texture(strip, "BACKGROUND", unpack(C.head))
    Client.method(strip_bg, "SetAllPoints", strip)
    K.add_border(strip, unpack(C.rule))
    local strip_start = K.make_font(api, strip, "GameFontDisableSmall", "LEFT")
    Client.method(strip_start, "SetPoint", "BOTTOMLEFT", strip, "BOTTOMLEFT", 2, 2)
    Client.method(strip_start, "SetText", "0:00")
    Client.safe_text_color(strip_start, unpack(C.mut))
    local strip_end = K.make_font(api, strip, "GameFontDisableSmall", "RIGHT")
    Client.method(strip_end, "SetPoint", "BOTTOMRIGHT", strip, "BOTTOMRIGHT", -2, 2)
    Client.safe_text_color(strip_end, unpack(C.mut))
    local lane = K.make_line(strip, "h", 1, C.control, "BORDER")
    if lane then
        Client.method(lane, "SetPoint", "TOPLEFT", strip, "TOPLEFT", 0, -11)
        Client.method(lane, "SetWidth", RaidTools.STRIP_W)
    end
    local function mark_pool(count, layer, color, h, y)
        local pool = {}
        for i = 1, count do
            local t = K.make_line(strip, "v", 2, color, layer)
            if t then
                Client.method(t, "SetHeight", h)
                Client.method(t, "Hide")
            end
            pool[i] = {tex = t, y = y}
        end
        return pool
    end
    local death_marks = mark_pool(RaidTools.STRIP_MAX.deaths, "ARTWORK", C.fail, 9, 1)
    local bres_marks = mark_pool(RaidTools.STRIP_MAX.bres, "OVERLAY", C.ok, 9, 1)
    local death_role_labels = {}
    for i = 1, 8 do
        death_role_labels[i] = K.make_font(api, detail, "GameFontHighlightSmall", "LEFT")
        Client.method(death_role_labels[i], "Hide")
    end
    local function toggle(key)
        if not key or not view.pick then return end
        local open = view.open[view.pick] or {}
        open[key] = not open[key] or nil
        view.open[view.pick] = open
        view:render()
    end
    local function strip_button(w, h, color, alpha)
        local hb = Client.create_frame(api, "Button", nil, detail)
        Client.method(hb, "SetSize", w, h)
        Client.method(hb, "EnableMouse", true)
        local hbg = Client.safe_color_texture(hb, "HIGHLIGHT", Client.channels(color, alpha))
        if hbg then Client.method(hbg, "SetAllPoints", hb) end
        local slot = {button = hb}
        Client.method(hb, "SetScript", "OnEnter", function(self)
            if slot.tip_head then tooltip(api, self, slot.tip_head, slot.tip_body) end
        end)
        Client.method(hb, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
        Client.method(hb, "Hide")
        return slot
    end
    local death_hits, bres_hits = {}, {}
    for i = 1, 12 do
        local slot = strip_button(14, 30, C.white, 0.14)
        Client.method(slot.button, "RegisterForClicks", "LeftButtonUp")
        Client.method(slot.button, "SetScript", "OnClick", function() toggle(slot.toggle_key) end)
        death_hits[i] = slot
    end
    for i = 1, 8 do
        local slot = strip_button(10, 14, C.ok, 0.22)
        -- Put the battle res button above a nearby death.
        Client.method(slot.button, "SetFrameLevel", (Client.method(detail, "GetFrameLevel") or 1) + 2)
        bres_hits[i] = slot
    end
    local legend = K.make_button(api, detail, 16, 16, "", "GameFontDisableSmall", nil)
    local legend_icon = Client.safe_icon_texture(legend.button, "OVERLAY")
    Client.method(legend_icon, "SetTexture", "Interface\\AddOns\\TigerQuartermaster\\Media\\info")
    Client.method(legend_icon, "SetDesaturated", true)
    Client.method(legend_icon, "SetVertexColor", unpack(C.mut))
    Client.method(legend_icon, "SetSize", 12, 12)
    Client.method(legend_icon, "SetPoint", "CENTER", legend.button, "CENTER", 0, 0)
    Client.method(legend.button, "SetPoint", "TOPRIGHT", detail, "TOPRIGHT", -10, -113)
    K.set_bg_color(legend.bg, Client.channels(C.panel, 0.85))
    K.set_border_color(legend.border, Client.channels(C.rule, 0.70))
    Client.method(legend.button, "SetScript", "OnEnter", function(self)
        tooltip(api, self, "Timeline", "Red tick: death (hover or click for details)\nGreen tick: battle res")
    end)
    Client.method(legend.button, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    local function place(pool, xs, dim)
        for i, m in ipairs(pool) do
            if xs[i] then
                Client.method(m.tex, "ClearAllPoints")
                Client.method(m.tex, "SetPoint", "TOPLEFT", strip, "TOPLEFT", xs[i], -m.y)
                Client.method(m.tex, "SetAlpha", dim and dim[i] and 0.40 or 1)
                Client.method(m.tex, "Show")
            else
                Client.method(m.tex, "Hide")
            end
        end
    end
    local function draw_strip(p, secs, l2)
        Client.method(strip_end, "SetText", RaidTools.clock(secs or 0))
        local marks = RaidTools.strip_marks(p, secs, RaidTools.STRIP_W)
        place(death_marks, marks.deaths, marks.dim)
        place(bres_marks, marks.bres)
        -- Role icons of deaths that are near in time go side by side: no icon covers another.
        local icon_x = {}
        for i, dr in ipairs(marks.death_roles or {}) do
            icon_x[i] = math.max(8, 10 + dr.x - 5, (icon_x[i - 1] or -12) + 12)
        end
        for i = #icon_x, 1, -1 do icon_x[i] = math.min(icon_x[i], (icon_x[i + 1] or 392) - 12) end
        for i, rl in ipairs(death_role_labels) do
            local dr = marks.death_roles and marks.death_roles[i]
            if dr then
                Client.method(rl, "ClearAllPoints")
                Client.method(rl, "SetPoint", "TOPLEFT", detail, "TOPLEFT", icon_x[i], 12 - STRIP_Y)
                Client.method(rl, "SetText", RaidTools.role_icon(dr.role, 11, detail))
                Client.method(rl, "Show")
            else
                Client.method(rl, "Hide")
            end
        end
        local hit_x = {}
        for i, death in ipairs(marks.death_tips or {}) do
            hit_x[i] = math.max(4 + death.x, (hit_x[i - 1] or -10) + 14)
        end
        for i = #hit_x, 1, -1 do hit_x[i] = math.min(hit_x[i], (hit_x[i + 1] or 396) - 14) end
        for i, slot in ipairs(death_hits) do
            local dt = marks.death_tips and marks.death_tips[i]
            if dt then
                Client.method(slot.button, "ClearAllPoints")
                Client.method(slot.button, "SetPoint", "TOPLEFT", detail, "TOPLEFT", hit_x[i], 13 - STRIP_Y)
                local e = l2 and dt.death and RaidTools.l2_death(l2, dt.death)
                local role_lbl = dt.role and (" (" .. dt.role:sub(1, 1):upper() .. dt.role:sub(2) .. ")") or ""
                slot.tip_head = RaidTools.clock(dt.secs) .. "  " .. RaidTools.short_name(dt.name) .. role_lbl
                local sub = {}
                local cause = e and text_of(e.spell) and (RaidTools.plain_text(e.spell) .. (e.amount and (" " .. RaidTools.short_amount(e.amount)) or ""))
                    or (dt.death and text_of(dt.death.cause) and RaidTools.plain_text(dt.death.cause)) or "Died"
                sub[#sub + 1] = cause
                if dt.boss_pct then sub[#sub + 1] = "Boss at " .. dt.boss_pct .. "%" end
                if dt.ready == true then
                    local items = (type(dt.ready_items) == "table" and #dt.ready_items > 0) and table.concat(dt.ready_items, ", ") or "Defense or potion"
                    sub[#sub + 1] = "Ready: " .. RaidTools.plain_text(items)
                end
                if dt.late then sub[#sub + 1] = "After raid fell" elseif dt.index then sub[#sub + 1] = "Click to toggle details" end
                slot.tip_body = table.concat(sub, "\n")
                slot.toggle_key = dt.late and "late" or dt.index
                Client.method(slot.button, "Show")
            else
                slot.tip_head, slot.tip_body, slot.toggle_key = nil, nil, nil
                Client.method(slot.button, "Hide")
            end
        end
        for i, slot in ipairs(bres_hits) do
            local bt = marks.bres_tips and marks.bres_tips[i]
            if bt then
                Client.method(slot.button, "ClearAllPoints")
                Client.method(slot.button, "SetPoint", "TOPLEFT", detail, "TOPLEFT", math.max(4, math.min(10 + bt.x - 4, 384)), 1 - STRIP_Y)
                slot.tip_head = RaidTools.clock(bt.secs) .. "  Battle res"
                slot.tip_body = RaidTools.plain_text(bt.text or "")
                Client.method(slot.button, "Show")
            else
                slot.tip_head, slot.tip_body = nil, nil
                Client.method(slot.button, "Hide")
            end
        end
    end
    -- A line of the detail has up to 6 cells, optional shaded bg/fill/eff bars, an optional shading (open rows and
    -- their sub-rows), an optional 6px red flag, and an optional toggle button. The band of a line starts 2 px above its
    -- text, so the text sits in the middle of the band.
    local MAX_DLINES = 44
    local dlines = {}
    local function ensure_dline(i)
        if dlines[i] then return dlines[i] end
        if i > MAX_DLINES then return nil end
        local y = HEAD_H + 6 + (i - 1) * LINE_STEP
        local band = y - 2
        local bg = Client.safe_color_texture(detail, "BACKGROUND", Client.channels(C.white, 0))
        Client.method(bg, "SetSize", 370, 15)
        Client.method(bg, "Hide")
        local bar = Client.safe_color_texture(detail, "BORDER", Client.channels(C.white, 0))
        Client.method(bar, "SetPoint", "TOPLEFT", detail, "TOPLEFT", 16, -band)
        Client.method(bar, "SetSize", 1, 15)
        Client.method(bar, "Hide")
        local eff = Client.safe_color_texture(detail, "ARTWORK", Client.channels(C.ok, K.tokens.alpha.eff))
        Client.method(eff, "SetPoint", "TOPLEFT", detail, "TOPLEFT", 16, -band)
        Client.method(eff, "SetSize", 1, 15)
        Client.method(eff, "Hide")
        local flag = Client.safe_color_texture(detail, "OVERLAY", unpack(C.fail))
        Client.method(flag, "SetPoint", "TOPLEFT", detail, "TOPLEFT", 118, -(y + 3))
        Client.method(flag, "SetSize", 6, 6)
        Client.method(flag, "Hide")
        local cells = {}
        for c = 1, 6 do
            local fs = K.make_font(api, detail, "GameFontHighlightSmall", "LEFT")
            Client.method(fs, "SetWordWrap", false)
            cells[c] = fs
        end
        local btn = Client.create_frame(api, "Button", nil, detail)
        Client.method(btn, "SetSize", 376, 16)
        Client.method(btn, "SetPoint", "TOPLEFT", detail, "TOPLEFT", 10, -(band - 1))
        Client.method(btn, "EnableMouse", true)
        Client.method(btn, "RegisterForClicks", "LeftButtonUp")
        local hov = Client.safe_color_texture(btn, "HIGHLIGHT", Client.channels(C.white, K.tokens.alpha.hover))
        if hov then Client.method(hov, "SetAllPoints", btn) end
        local caret = K.make_caret(btn, 10)
        Client.method(caret, "SetPoint", "RIGHT", btn, "RIGHT", 0, 0)
        K.set_caret_color(caret, Client.channels(C.edge))
        Client.method(btn, "SetScript", "OnEnter", function() K.set_caret_color(caret, Client.channels(C.ink)) end)
        Client.method(btn, "SetScript", "OnLeave", function() K.set_caret_color(caret, Client.channels(C.edge)) end)
        local row = {cells = cells, button = btn, caret = caret, bg = bg, bar = bar, eff = eff, flag = flag, y = y}
        -- The shade of a line: x 16 for a bar line, x 7 for the head of an open row (left of the text).
        function row.shade(x, r, g, b, a)
            Client.method(bg, "ClearAllPoints")
            Client.method(bg, "SetPoint", "TOPLEFT", detail, "TOPLEFT", x, -band)
            Client.method(bg, "SetWidth", 386 - x)
            K.set_bg_color(bg, r, g, b, a)
            Client.method(bg, "Show")
        end
        Client.method(btn, "SetScript", "OnClick", function() toggle(row.toggle_key) end)
        Client.method(btn, "Hide")
        dlines[i] = row
        return row
    end
    local function draw_lines(lines, visible_n)
        local show_n = math.min(visible_n, MAX_DLINES, math.max(0, #lines - view.dscroll))
        local limit = math.max(show_n, #dlines)
        for i = 1, limit do
            local line = i <= show_n and lines[i + view.dscroll] or nil
            local row = line and ensure_dline(i) or dlines[i]
            if row then
                if type(line) == "string" then line = {cells = {{x = 10, w = 376, text = line}}} end
                local tint = line and (line.bg == "dmg" and C.fail or line.bg == "heal" and C.ok)
                if tint then
                    -- A faint track and a clear fill: the length of the bar must read at a glance.
                    row.shade(16, tint[1], tint[2], tint[3], 0.06)
                    K.set_bg_color(row.bar, tint[1], tint[2], tint[3], 0.22)
                    Client.method(row.bar, "SetWidth", math.max(1, math.floor(370 * (line.fill or 1) + 0.5)))
                    Client.method(row.bar, "Show")
                    Client.method(row.eff, "Hide")
                elseif line and line.bg == "bar" then
                    Client.method(row.bg, "Hide")
                    K.set_bg_color(row.bar, Client.channels(C.white, 0.06))
                    Client.method(row.bar, "SetWidth", math.max(1, math.floor(370 * (line.fill or 0) + 0.5)))
                    Client.method(row.bar, "Show")
                    if line.eff then
                        Client.method(row.eff, "SetWidth", math.max(1, math.floor(370 * line.eff + 0.5)))
                        Client.method(row.eff, "Show")
                    else
                        Client.method(row.eff, "Hide")
                    end
                elseif line and line.expanded then
                    row.shade(7, Client.channels(C.brand, K.tokens.alpha.tint))
                    Client.method(row.bar, "Hide")
                    Client.method(row.eff, "Hide")
                else
                    Client.method(row.bg, "Hide")
                    Client.method(row.bar, "Hide")
                    Client.method(row.eff, "Hide")
                end
                Client.method(row.flag, (line and line.flag) and "Show" or "Hide")
                for c, fs in ipairs(row.cells) do
                    local spec = line and line.cells[c]
                    if spec then
                        Client.method(fs, "ClearAllPoints")
                        Client.method(fs, "SetPoint", "TOPLEFT", detail, "TOPLEFT", spec.x, -row.y)
                        Client.method(fs, "SetWidth", spec.w)
                        Client.method(fs, "SetJustifyH", spec.align or "LEFT")
                        Client.method(fs, "SetAlpha", line.alpha or 1)
                        Client.method(fs, "SetText", line.toggle and spec.x == 372 and "" or spec.text)
                        Client.method(fs, "Show")
                    else
                        Client.method(fs, "SetText", "")
                        Client.method(fs, "Hide")
                    end
                end
                if line and line.toggle then
                    row.toggle_key = line.toggle
                    Client.method(row.caret, "SetRotation", line.expanded and 0 or math.pi / 2)
                    Client.method(row.button, "Show")
                else
                    row.toggle_key = nil
                    Client.method(row.button, "Hide")
                end
            end
        end
    end
    local detail_bar = K.make_scrollbar(api, detail, HEAD_H + 4, BOX_H - HEAD_H - 8)
    Client.method(detail, "EnableMouseWheel", true)
    Client.method(detail, "SetScript", "OnMouseWheel", function(_, delta)
        local cached = view.cached_lines
        local vis = view.visible_n or 1
        if cached then
            local next_scroll = math.max(0, math.min(math.max(0, #cached - vis), (view.dscroll or 0) + (delta > 0 and -3 or 3)))
            if next_scroll == (view.dscroll or 0) then return end
            view.dscroll = next_scroll
            draw_lines(cached, vis)
            K.update_scrollbar(detail_bar, view.dscroll, vis, #cached, HEAD_H + 4, (view.last_box_h or BOX_H) - HEAD_H - 8)
            return
        end
        view.dscroll = math.max(0, (view.dscroll or 0) + (delta > 0 and -3 or 3)); view:render()
    end)

    -- Bosses: the table of bosses (click one), then the pulls of that boss as bars and its first deaths.
    local bosses = Client.create_frame(api, "Frame", nil, panel)
    Client.method(bosses, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -BOX_Y)
    Client.method(bosses, "SetSize", K.PAGE.W, BOX_H)
    local bbg = Client.safe_color_texture(bosses, "BACKGROUND", unpack(C.panel))
    Client.method(bbg, "SetAllPoints", bosses)
    K.make_well(bosses)
    -- Each table line has five cells; a text line uses only the first, at full width.
    local bcols = {{8, 168}, {336, 44}, {386, 44}, {436, 62}, {502, 62}}
    local function cell_line(font, y, cols, parent)
        local cells = {cols = cols or bcols}
        for c, spec in ipairs(cells.cols) do
            local fs = K.make_font(api, parent or bosses, font, "LEFT")
            Client.method(fs, "SetPoint", "TOPLEFT", parent or bosses, "TOPLEFT", spec[1], -y)
            Client.method(fs, "SetWidth", spec[2])
            Client.method(fs, "SetWordWrap", false)
            cells[c] = fs
        end
        return cells
    end
    local function set_cells(cells, a, b, c, d, e)
        Client.method(cells[1], "SetWidth", (b or c or d or e) and cells.cols[1][2] or K.PAGE.W)
        for k, v in ipairs({a or "", b or "", c or "", d or "", e or ""}) do if cells[k] then Client.method(cells[k], "SetText", v) end end
    end
    local table_lines, boss_buttons = {}, {}
    for i = 1, BOSS_ROWS + 1 do
        table_lines[i] = cell_line(i == 1 and "GameFontDisableSmall" or "GameFontHighlightSmall", (i == 1 and 8 or 11) + (i - 1) * BOSS_ROW_H)
        if i == 1 then for _, fs in ipairs(table_lines[1]) do K.paint(fs, K.C.muted) end end
    end
    for i = 1, BOSS_ROWS do
        local btn = Client.create_frame(api, "Button", nil, bosses)
        Client.method(btn, "SetSize", K.PAGE.W, BOSS_ROW_H)
        Client.method(btn, "SetPoint", "TOPLEFT", bosses, "TOPLEFT", 0, -(5 + i * BOSS_ROW_H))
        Client.method(btn, "EnableMouse", true)
        Client.method(btn, "RegisterForClicks", "LeftButtonUp")
        -- The fill is on the frame of the text, under it. The button is above the text and holds only the hover.
        local sel = Client.safe_color_texture(bosses, "BORDER", unpack(C.sel))
        Client.method(sel, "SetAllPoints", btn)
        local hover = Client.safe_color_texture(btn, "HIGHLIGHT", unpack(C.rowHover))
        Client.method(hover, "SetAllPoints", btn)
        Client.method(sel, "Hide")
        local entry = {button = btn, sel = sel, hover = hover, marks = {}}
        for m = 1, BOSS_MARKS do
            local mark = Client.safe_color_texture(bosses, "ARTWORK", unpack(C.ok))
            Client.method(mark, "SetSize", 7, 12)
            Client.method(mark, "SetPoint", "LEFT", btn, "LEFT", 182 + (m - 1) * 10, 0)
            entry.marks[m] = mark
        end
        Client.method(btn, "SetScript", "OnClick", function()
            if entry._boss then view.boss_pick = entry._boss; view:render() end
        end)
        boss_buttons[i] = entry
    end
    local lower = Client.create_frame(api, "Frame", nil, bosses)
    Client.method(lower, "SetSize", K.PAGE.W, 200)
    Client.method(lower, "Show")
    K.make_well(lower)
    local boss_title = K.make_font(api, lower, "GameFontNormal", "LEFT")
    Client.method(boss_title, "SetPoint", "TOPLEFT", lower, "TOPLEFT", 8, -8)
    Client.safe_text_color(boss_title, unpack(C.ink))
    local BARS_Y, BARS_H = 34, 90
    local draw_bars = RaidTools.create_bars(api, lower, {width = K.PAGE.W - 16, height = BARS_H, max = BOSS_BARS, step = 40,
        label = function(p) return p.result == "kill" and p.duration and RaidTools.clock(p.duration) or p.boss_pct and p.boss_pct .. "%" or "" end,
        open = function(p) view:show_pull(p) end})
    local first_top = BARS_Y + BARS_H + 30
    -- The first deaths stand in two columns.
    local MAX_FIRST_LINES = 30
    local first_head = K.make_font(api, lower, "GameFontDisableSmall", "LEFT")
    Client.method(first_head, "SetPoint", "TOPLEFT", lower, "TOPLEFT", 8, -first_top)
    K.paint(first_head, K.C.muted)
    local first_lines = {}
    local function ensure_first_line(i)
        if not first_lines[i] then
            local x = 8 + (i - 1) % 2 * (K.PAGE.COLUMNS[2][1] + K.PAGE.GAP - 8)
            first_lines[i] = cell_line("GameFontHighlightSmall", first_top + 20 + math.floor((i - 1) / 2) * 18, {{x, 30}, {x + 34, 40}, {x + 78, 184}}, lower)
        end
        return first_lines[i]
    end
    Client.method(bosses, "EnableMouseWheel", true)
    Client.method(bosses, "SetScript", "OnMouseWheel", function(_, delta)
        view.bscroll = math.max(0, (view.bscroll or 0) + (delta > 0 and -1 or 1)); view:render()
    end)

    -- With no pull, one card replaces the page.
    view.empty = create_card_pool(api, panel, 1, {open = function() end, action = ctx.card_action})
    local full_page = {list, detail, bosses, summary}

    local function render_bosses(pulls)
        local stats = RaidTools.boss_stats(pulls)
        -- The boss that was clicked; else the boss of the last pull.
        local pick, pick_idx, newest, newest_idx
        for idx, b in ipairs(stats) do
            if b.boss == view.boss_pick then pick, pick_idx = b, idx end
            if b.boss == pulls[#pulls].boss then newest, newest_idx = b, idx end
        end
        pick = pick or newest
        local active_idx = pick_idx or newest_idx or #stats
        local max_scroll = math.max(0, #stats - BOSS_ROWS)
        if view.bscroll == nil then
            view.bscroll = math.max(0, math.min(max_scroll, active_idx - BOSS_ROWS))
        else
            view.bscroll = math.max(0, math.min(max_scroll, view.bscroll))
        end
        local from = 1 + view.bscroll
        -- The pulls start below the last visible boss.
        local lower_y = 8 + (math.min(#stats, BOSS_ROWS) + 1) * BOSS_ROW_H + 12
        Client.method(lower, "SetPoint", "TOPLEFT", bosses, "TOPLEFT", 0, -lower_y)
        set_cells(table_lines[1], "Boss", "Pulls", "Kills", "Best kill", "Best wipe")
        for i = 1, BOSS_ROWS do
            local b = stats[from + i - 1]
            local line, btn = table_lines[i + 1], boss_buttons[i]
            if b then
                set_cells(line, b.boss, tostring(b.pulls), tostring(b.kills), b.best and RaidTools.clock(b.best) or "--", b.best_pct and (b.best_pct .. "%") or "--")
                btn._boss = b.boss
                local is_pick = b == pick
                Client.method(btn.button, "Show")
                Client.method(btn.sel, is_pick and "Show" or "Hide")
                if btn.hover then
                    K.set_bg_color(btn.hover, Client.channels(C.white, is_pick and 0 or K.tokens.alpha.hover))
                    Client.method(btn.hover, is_pick and "Hide" or "Show")
                end
                for m, mark in ipairs(btn.marks) do
                    local result = b.results[math.max(0, #b.results - BOSS_MARKS) + m]
                    Client.method(mark, result and "Show" or "Hide")
                    if result then K.set_bg_color(mark, unpack(result == "kill" and C.ok or C.warn)) end
                end
            else
                btn._boss = nil
                set_cells(line)
                Client.method(btn.sel, "Hide")
                for _, mark in ipairs(btn.marks) do Client.method(mark, "Hide") end
                Client.method(btn.button, "Hide")
            end
        end
        local boss_pulls = {}
        for _, p in ipairs(pulls) do if pick and p.boss == pick.boss then boss_pulls[#boss_pulls + 1] = p end end
        Client.method(boss_title, "SetText", pick and pick.boss or "")
        draw_bars(boss_pulls, 8, BARS_Y)
        local first = pick and pick.first or {}
        local lower_h = math.max(160, (view.last_box_h or BOX_H) - lower_y)
        Client.method(lower, "SetHeight", lower_h)
        local fit = 2 * math.max(1, math.floor(((view.last_box_h or BOX_H) - lower_y - first_top - 20) / 18))
        local shown = math.min(#first, fit, MAX_FIRST_LINES)
        -- The newest deaths stay when not all of them fit.
        Client.method(first_head, "SetText", #first > 0 and "First deaths" .. (#first > shown and "  + " .. (#first - shown) .. " more" or "") or "")
        for i = 1, math.max(shown, #first_lines) do
            local f = i <= shown and first[#first - shown + i]
            if f then set_cells(ensure_first_line(i), MUTED .. "#" .. f.pull .. "|r", RaidTools.clock(f.secs), f.name)
            else set_cells(first_lines[i]) end
        end
    end

    -- The filters open to all pulls, or they could hide this one.
    function view:show_pull(p)
        local today = ctx.today()
        view.pick, view.tab, view.filter, view.scroll, view.dscroll = p.id, "pulls", "all", 0, 0
        view.scope = (today and p.date == today) and "tonight" or "all"
        view:render()
        if ctx.on_strip_change then ctx.on_strip_change() end
    end
    function view:reload_for_log()
        local p = view.pick and ctx.pull_by_id(view.pick)
        if p then ctx.reload(p, view.pick) end
    end
    function view:open_strategy()
        local p = view.pick and ctx.pull_by_id(view.pick)
        if p then ctx.open_strategy(p) end
    end
    -- The band: the full log button (or why there is none) and the strategy button of the shown pull.
    local function render_band(p)
        local state = p and ctx.band(p, view.reloaded == p.id) or {}
        if state.reload then
            set_card_button(api, reload, {label = state.reload.label, primary = true})
            Client.safe_text_color(reload.label, unpack(C.warn))
        end
        Client.method(reload.button, state.reload and "Show" or "Hide")
        Client.method(reload_note.frame, state.reload and "Show" or "Hide")
        Client.method(reload_status, "SetText", state.status and (MUTED .. state.status .. "|r") or "")
        for _, button in ipairs({reload.button, auto_log_btn.button}) do
            Client.method(button, "ClearAllPoints")
            Client.method(button, "SetPoint", "TOPRIGHT", detail, "TOPRIGHT", state.strategy and -130 or -10, -6)
        end
        if state.enable_log then set_card_button(api, auto_log_btn, state.enable_log) end
        Client.method(auto_log_btn.button, state.enable_log and "Show" or "Hide")
        local extra = state.reload and 150 or state.enable_log and 70
        -- The name stops 4 px before the button left of Edit strategy, else it takes the free width.
        local title_w = extra and 386 - (state.strategy and 130 or 10) - extra or state.strategy and 260 or 380
        Client.method(title, "SetWidth", title_w)
        if state.strategy then set_card_button(api, strategy_btn, state.strategy) end
        Client.method(strategy_btn.button, state.strategy and "Show" or "Hide")
    end
    function view:render()
        local ph = Client.method(panel, "GetHeight")
        local cur_box_h = math.max(BOX_H, (type(ph) == "number" and ph > 120) and math.floor(ph - BOX_BELOW) or BOX_H)
        if cur_box_h ~= view.last_box_h then
            view.last_box_h = cur_box_h
            Client.method(list, "SetHeight", cur_box_h)
            Client.method(detail, "SetHeight", cur_box_h)
            Client.method(bosses, "SetHeight", cur_box_h)
        end
        local visible_n = math.max(1, math.min(MAX_DLINES, math.floor((cur_box_h - HEAD_H - 8) / LINE_STEP)))
        view.visible_n = visible_n
        local pulls = ctx.pulls()
        local none = #pulls == 0
        view.is_empty = none
        if ctx.on_empty then ctx.on_empty(none) end
        for _, part in ipairs(full_page) do Client.method(part, none and "Hide" or "Show") end
        if none then
            render_band(nil)
            view.empty:render({ctx.empty_card()}, K.PAGE.HEAD_UP)
            return
        end
        view.empty:render({}, 0)
        local today = ctx.today()
        local scope = view.scope
        if not scope then
            scope = "all"
            for _, p in ipairs(pulls) do if today and p.date == today then scope = "tonight" end end
        end
        view.shown_scope = scope
        for _, spec in ipairs(LIST_FILTERS) do
            if spec[1] == view.filter then
                Client.method(show.label, "SetText", spec[2] .. (scope == "tonight" and " tonight" or ""))
            end
        end
        local kills = 0
        for _, p in ipairs(pulls) do if p.result == "kill" then kills = kills + 1 end end
        Client.method(summary, "SetText", count_fact("Pulls", #pulls) .. SEP .. count_fact("Kills", kills))
        Client.method(list, view.tab == "pulls" and "Show" or "Hide")
        Client.method(detail, view.tab == "pulls" and "Show" or "Hide")
        Client.method(bosses, view.tab == "bosses" and "Show" or "Hide")
        if view.tab == "bosses" then
            render_band(nil)
            render_bosses(pulls)
            return
        end
        local items = RaidTools.pull_items(pulls, view.filter, scope, today)
        local last
        view.scroll, last = RaidTools.list_window(items, view.scroll, cur_box_h - LIST_HEAD - 4)
        local picked, first_pull
        for _, item in ipairs(items) do
            if item.kind == "pull" then
                first_pull = first_pull or item.pull.id
                if item.pull.id == view.pick then picked = true end
            end
        end
        if not picked then view.pick = first_pull end
        local y, row_i, head_i = LIST_HEAD + 2, 0, 0
        for i = view.scroll + 1, last do
            local item = items[i]
            if item.kind == "header" then
                head_i = head_i + 1
                local h = heads[head_i]
                if h then
                    Client.method(h, "ClearAllPoints")
                    Client.method(h, "SetPoint", "TOPLEFT", list, "TOPLEFT", 8, -(y + 3))
                    Client.method(h, "SetText", item.text)
                    Client.method(h, "Show")
                end
            else
                row_i = row_i + 1
                local b, p = rows[row_i], item.pull
                if b then
                    local parts = RaidTools.pull_row_parts(p, ctx.live_secs(p))
                    local res_col = p.result == "kill" and TONE_COLOR.kill or ""
                    local res_end = p.result == "kill" and "|r" or ""
                    Client.method(b.label, "SetText", "#" .. p.number .. " " .. RaidTools.plain_text(p.boss))
                    Client.method(b.line2, "SetText", res_col .. parts.word .. res_end .. MUTED .. "  " .. parts.deaths .. "|r")
                    Client.method(b.button, "ClearAllPoints")
                    Client.method(b.button, "SetPoint", "TOPLEFT", list, "TOPLEFT", 2, -y)
                    b.pull_id = p.id
                    K.style_menu_item(b, p.id == view.pick, false)
                    Client.method(b.button, "Enable")
                    Client.method(b.button, "Show")
                end
            end
            y = y + item.h
        end
        for i = row_i + 1, #rows do rows[i].pull_id = nil; Client.method(rows[i].button, "Hide") end
        for i = head_i + 1, #heads do Client.method(heads[i], "Hide") end
        K.update_scrollbar(list_bar, view.scroll, last - view.scroll, #items, LIST_HEAD + 2, cur_box_h - LIST_HEAD - 4)
        local p = view.pick and ctx.pull_by_id(view.pick)
        local lines
        if p then
            local live = ctx.live_secs(p)
            local head = RaidTools.detail_head(p, pulls, live)
            Client.method(title, "SetText", head.title)
            Client.method(result, "SetText", MUTED .. head.pull .. "|r  " .. TONE_COLOR[head.tone] .. head.word .. "|r")
            Client.method(meta, "SetText", MUTED .. head.meta .. ", " .. head.started .. "|r")
            local cur_v, can_raid = ctx.view() or "raid", ctx.can_raid_view()
            local lx = 10
            for i = 1, #VIEW_SPECS do
                local key = VIEW_SPECS[i][1]
                local entry = view_btns[key]
                local show_v = (key ~= "raid") or can_raid
                Client.method(entry.btn.button, show_v and "Show" or "Hide")
                if show_v then
                    Client.method(entry.btn.button, "ClearAllPoints")
                    Client.method(entry.btn.button, "SetPoint", "TOPLEFT", detail, "TOPLEFT", lx, -110)
                    K.style_choice_button(entry.btn, "segment", cur_v == key)
                    lx = lx + entry.w
                end
            end
            local l2 = ctx.layer2(p)
            draw_strip(p, p.duration or live, l2)
            Client.method(strip, "Show")
            Client.method(legend.button, "Show")
            -- With a log, the first early death opens its trail by itself.
            if l2 and view.open[p.id] == nil then view.open[p.id] = {[1] = true} end
            lines = RaidTools.recap_lines(p, pulls, {view = ctx.view(), l2 = l2, l2_of = ctx.layer2, open = view.open[p.id],
                log_note = (not l2 and live == nil) and ctx.log_note(p, view.reloaded == p.id) or nil,
                self_name = ctx.self_name(), roles = ctx.roles()})
        else
            Client.method(title, "SetText", "")
            Client.method(result, "SetText", "")
            Client.method(meta, "SetText", "")
            Client.method(strip, "Hide")
            Client.method(legend.button, "Hide")
            for _, rl in ipairs(death_role_labels) do Client.method(rl, "Hide") end
            for _, slot in ipairs(death_hits) do slot.tip_head, slot.tip_body, slot.toggle_key = nil, nil, nil; Client.method(slot.button, "Hide") end
            for _, slot in ipairs(bres_hits) do slot.tip_head, slot.tip_body = nil, nil; Client.method(slot.button, "Hide") end
            for _, entry in pairs(view_btns) do Client.method(entry.btn.button, "Hide") end
            local msg = "No pull selected."
            if view.filter ~= "all" then
                msg = "No " .. (view.filter == "kill" and "kills" or "wipes") .. (scope == "tonight" and " tonight." or " saved.")
            elseif scope == "tonight" then
                msg = "No pulls tonight. Choose All saved."
            end
            lines = {MUTED .. msg .. "|r"}
        end
        view.cached_lines = lines
        view.dscroll = math.max(0, math.min(view.dscroll or 0, #lines - visible_n))
        draw_lines(lines, visible_n)
        K.update_scrollbar(detail_bar, view.dscroll, visible_n, #lines, HEAD_H + 4, cur_box_h - HEAD_H - 8)
        render_band(p)
    end
    Client.method(panel, "SetScript", "OnSizeChanged", function()
        if not Client.method(panel, "IsShown") then return end
        local ph = Client.method(panel, "GetHeight")
        local next_h = math.max(BOX_H, (type(ph) == "number" and ph > 120) and math.floor(ph - BOX_BELOW) or BOX_H)
        if not view.last_box_h or math.abs(next_h - view.last_box_h) >= 8 then view:render() end
    end)
    Client.method(panel, "Hide")
    return view
end

-- Raid groups panel: eight boxes of five. Drag a player onto another player (swap) or onto an
-- empty row or a box (move). A click on a player, then on a target, does the same. Invite tools below.
-- The buff icons of the Groups page: one raid row under the boxes, and a strip of small icons at the foot of each box.
-- Four group columns of 126 with 20 between them fill the page of 564.
local RAID_ICON, GROUP_BOX_W, GROUP_GAP = 20, 126, 20
-- A buff icon in one of three states: "up" (bright), "ready" (dim, accent outline), "none" (gray with a red wash and a red border).
local function create_buff_icon(api, parent, size)
    local K = kit()
    local frame = Client.create_frame(api, "Frame", nil, parent)
    Client.method(frame, "SetSize", size, size)
    Client.method(frame, "EnableMouse", true)
    local icon = Client.safe_icon_texture(frame, "ARTWORK")
    Client.method(icon, "SetAllPoints", frame)
    -- A short line below the icon: red for no giver in the raid, orange for a buff that somebody here can cast.
    local mark = K.make_line(frame, "h", 1, C.fail, "OVERLAY")
    if mark then
        Client.method(mark, "SetPoint", "TOP", frame, "BOTTOM", 0, -3)
        Client.method(mark, "SetWidth", 10)
    end
    local b = {frame = frame, icon = icon, mark = mark}
    Client.method(frame, "SetScript", "OnEnter", function(self)
        if not b._entry then return end
        local title, lines = RaidTools.buff_tip(b._entry, b._where, b._paladins)
        tooltip(api, self, title, lines)
    end)
    Client.method(frame, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    return b
end
local BUFF_LOOK = {
    up = {alpha = 0.9, gray = false},
    ready = {alpha = 0.6, gray = false, mark = C.brand},
    none = {alpha = 0.5, gray = true, mark = C.fail},
}
-- Shows the entry (from RaidTools.buff_coverage) in the icon. The tooltip is made when the mouse comes in.
local function set_buff_icon(_api, b, entry, where, paladins)
    local icon_path = entry.buff.icon
    local st = entry.state
    if b._bi_tex ~= icon_path then
        b._bi_tex = icon_path
        Client.method(b.icon, "SetTexture", icon_path)
    end
    if b._bi_state ~= st then
        b._bi_state = st
        local K = kit()
        local look = BUFF_LOOK[st]
        Client.method(b.icon, "SetDesaturated", look.gray)
        Client.method(b.icon, "SetAlpha", look.alpha)
        Client.method(b.mark, look.mark and "Show" or "Hide")
        if look.mark then K.set_bg_color(b.mark, unpack(look.mark)) end
    end
    b._entry, b._where, b._paladins = entry, where, paladins
end

local function create_groups_panel(api, parent, ctx, actions)
    local K = kit()
    local panel = Client.create_frame(api, "Frame", nil, parent)
    Client.method(panel, "SetPoint", "TOPLEFT", parent, "TOPLEFT", K.PAGE.X, -K.PAGE.TOP)
    Client.method(panel, "SetPoint", "BOTTOMRIGHT", parent, "BOTTOMRIGHT", -16, K.PAGE.BOTTOM)
    Client.method(panel, "SetFrameLevel", (Client.method(parent, "GetFrameLevel") or 1) + 2)
    local view = {panel = panel, mode = "now"}
    local function pick_mode(mode)
        view.mode, view.pick = mode, nil
        view:close_layouts()
        actions.groups_changed()
    end
    function view:select_mode(mode)
        if mode == "now" or mode == "planned" or mode == "totems" then pick_mode(mode) end
    end
    local HEAD_X = 228
    -- The page from the top: tabs, raid buffs, two rows of four groups, one line for a hint with its action, and the invites.
    local BUFFS_Y, BOXES_Y, SEAT_H, BOX_H = 42, 86, 28, 170
    local FOOT_Y = BOXES_Y + 2 * BOX_H + 28
    local head = K.make_font(api, panel, "GameFontHighlightSmall", "LEFT")
    K.paint(head, C.mut)
    Client.method(head, "SetWidth", K.PAGE.W - HEAD_X - K.PAGE.HEAD_RIGHT)
    Client.method(head, "SetWordWrap", false)
    local warn = K.make_font(api, panel, "GameFontHighlightSmall", "LEFT")
    K.paint(warn, C.mut)
    Client.method(warn, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -FOOT_Y - 4)
    Client.method(warn, "SetWidth", K.PAGE.W)
    Client.method(warn, "SetWordWrap", false)
    -- Apply layout (Now) and Reset plan (Planned) share the right end of the last line. Next raid is at the right of the top row.
    local apply = K.make_button(api, panel, 104, 24, "Apply layout", nil, function() actions.apply_layout() end)
    K.set_primary(apply)
    K.paint(apply.label, C.base)
    local reset = K.make_button(api, panel, 104, 24, "Reset plan", nil)
    -- A change of raid cancels the reset.
    K.make_confirm(api, reset, function() actions.reset_plan() end, {key = function() return actions.plan_key() end})
    Client.method(reset.button, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", 0, -FOOT_Y)
    local cycle = K.make_flat_button(api, panel, 72, 24, "Next raid", function() actions.next_plan() end, "RIGHT")
    Client.method(cycle.button, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", -K.PAGE.HEAD_RIGHT, K.PAGE.HEAD_ACTION_OFF)
    view.apply, view.reset, view.cycle = apply, reset, cycle
    -- Layouts: top row, left of Next raid (6 px between them). It stays on both tabs. Its menu holds Save current layout, and
    -- on Planned the saved layouts, each with an x that deletes it.
    local LAYOUT_BTN_W, MENU_W, ROW_H = 72, 204, 24
    local layouts_btn = K.make_flat_button(api, panel, LAYOUT_BTN_W, 24, "Layouts", function() view:toggle_layouts() end, "RIGHT")
    Client.method(layouts_btn.label, "SetPoint", "RIGHT", layouts_btn.button, "RIGHT", -14, K.label_drop(layouts_btn.label))
    Client.method(K.make_caret(layouts_btn.button, 10), "SetPoint", "RIGHT", layouts_btn.button, "RIGHT", 0, 0)
    Client.method(layouts_btn.button, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", -K.PAGE.HEAD_RIGHT, K.PAGE.HEAD_ACTION_OFF)
    Client.method(layouts_btn.button, "HookScript", "OnEnter", function(self)
        tooltip(api, self, "Layouts", "Save the groups by name and load them again.")
    end)
    Client.method(layouts_btn.button, "HookScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    view.layouts_btn = layouts_btn
    local menu = Client.create_frame(api, "Frame", nil, panel)
    Client.method(menu, "SetPoint", "TOPRIGHT", layouts_btn.button, "BOTTOMRIGHT", 0, -6)
    Client.method(menu, "SetSize", MENU_W, 30)
    Client.method(menu, "SetFrameLevel", (Client.method(panel, "GetFrameLevel") or 1) + 7)
    Client.method(menu, "EnableMouse", true)
    local menu_bg = Client.safe_color_texture(menu, "BACKGROUND", Client.channels(C.dark, 0.99))
    if menu_bg then Client.method(menu_bg, "SetAllPoints", menu) end
    K.add_border(menu, Client.channels(C.line, 0.98, 1))
    Client.method(menu, "Hide")
    local function menu_item(w, x, y, text)
        return K.make_menu_option(api, menu, w, ROW_H - 1, x, y, text, nil, nil)
    end
    local save_item = menu_item(MENU_W - 8, 4, 4, "Save current layout...")
    local layout_rows = {}
    for i = 1, RaidTools.MAX_LAYOUTS do
        local load = menu_item(MENU_W - 8 - 22, 4, 4 + ROW_H * i)
        local del = K.make_button(api, menu, 20, ROW_H - 1, "x", "GameFontNormalSmall", nil)
        K.add_menu_hover(del)
        Client.method(del.button, "SetPoint", "TOPRIGHT", menu, "TOPRIGHT", -4, -(4 + ROW_H * i))
        layout_rows[i] = {load = load, del = del}
        Client.method(load.button, "SetScript", "OnClick", function()
            local entry = load.entry
            view:close_layouts()
            if entry then actions.load_layout(entry.name) end
        end)
        K.make_confirm(api, del, function()
            if load.entry then actions.delete_layout(load.entry.name) end
            view:refresh_layouts()
        end, {right = true, key = function() return load.entry and load.entry.name end})
    end
    -- The name step: a title, the input, and Save and Cancel. It takes the place of the list.
    local name_title = K.make_font(api, menu, "GameFontDisableSmall", "LEFT")
    Client.method(name_title, "SetPoint", "TOPLEFT", menu, "TOPLEFT", 8, -7)
    Client.method(name_title, "SetText", "Name of the layout")
    local name_box = Client.create_search_box(api, menu)
    local function save_name()
        local text = name_box and Client.method(name_box, "GetText") or actions.layout_default_name()
        if actions.save_layout(text) then view:close_layouts() end
    end
    if name_box then
        Client.method(name_box, "SetSize", MENU_W - 8, K.PAGE.ACTION_H)
        Client.method(name_box, "SetPoint", "TOPLEFT", menu, "TOPLEFT", 4, -22)
        Client.method(name_box, "SetMaxLetters", RaidTools.LAYOUT_NAME_MAX)
        local fill = Client.safe_color_texture(name_box, "BACKGROUND", Client.channels(C.dark, 0.99))
        if fill then Client.method(fill, "SetAllPoints", name_box) end
        K.add_border(name_box, unpack(C.controlEdge))
        Client.method(name_box, "SetScript", "OnEnterPressed", function() save_name() end)
        Client.method(name_box, "SetScript", "OnEscapePressed", function(self)
            Client.method(self, "ClearFocus")
            view:close_layouts()
        end)
    end
    local name_save = menu_item((MENU_W - 12) / 2, 4, 50, "Save")
    local name_cancel = menu_item((MENU_W - 12) / 2, 8 + (MENU_W - 12) / 2, 50, "Cancel")
    Client.method(name_save.button, "SetScript", "OnClick", save_name)
    Client.method(name_cancel.button, "SetScript", "OnClick", function() view:close_layouts() end)
    local name_parts = {name_title, name_save.button, name_cancel.button, name_box}
    view.layout_name_box, view.layout_rows = name_box, layout_rows
    Client.method(save_item.button, "SetScript", "OnClick", function()
        view.layouts_step = "name"
        if name_box then Client.method(name_box, "SetText", actions.layout_default_name()) end
        view:refresh_layouts()
        if name_box then Client.method(name_box, "SetFocus") end
    end)
    function view:close_layouts()
        view.layouts_open, view.layouts_step = false, nil
        if name_box then Client.method(name_box, "ClearFocus") end
        Client.method(menu, "Hide")
    end
    K.dismissible(api, menu, function() view:close_layouts() end, true)
    Client.method(panel, "SetScript", "OnHide", function() view:close_layouts() view:cancel_drag() end)
    function view:toggle_layouts()
        if view.layouts_open then view:close_layouts() return end
        view.layouts_open, view.layouts_step = true, nil
        view:refresh_layouts()
    end
    -- Shows the step that is open: the list (Save, and on Planned the saved layouts) or the name step.
    function view:refresh_layouts()
        if not view.layouts_open then return end
        local naming = view.layouts_step == "name"
        local list = view.mode == "planned" and actions.layouts() or {}
        Client.method(save_item.button, naming and "Hide" or "Show")
        for i, row in ipairs(layout_rows) do
            local entry = not naming and list[i] or nil
            row.load.entry = entry
            Client.method(row.load.button, entry and "Show" or "Hide")
            Client.method(row.del.button, entry and "Show" or "Hide")
            row.del.confirm.refresh()
            if entry then
                Client.method(row.load.label, "SetText", entry.name)
                K.style_menu_item(row.load, false, false)
                K.style_menu_item(row.del, false, false)
            end
        end
        for _, part in ipairs(name_parts) do Client.method(part, naming and "Show" or "Hide") end
        Client.method(menu, "SetHeight", naming and 80 or (8 + ROW_H * (1 + #list)))
        Client.method(menu, "Show")
    end
    local boxes = {}
    for g = 1, 8 do
        local col, line = (g - 1) % 4, math.floor((g - 1) / 4)
        local box = Client.create_frame(api, "Frame", nil, panel)
        Client.method(box, "SetSize", GROUP_BOX_W, BOX_H)
        Client.method(box, "SetPoint", "TOPLEFT", panel, "TOPLEFT", col * (GROUP_BOX_W + GROUP_GAP), -BOXES_Y - line * (BOX_H + 16))
        -- The line under the title is the party buff coverage of the group. The names of the buffs are in the tooltip.
        local entry = {box = box, buffs = {}}
        local top = Client.create_frame(api, "Frame", nil, box)
        Client.method(top, "SetPoint", "TOPLEFT", box, "TOPLEFT", 0, 0)
        Client.method(top, "SetSize", GROUP_BOX_W, 26)
        Client.method(top, "EnableMouse", true)
        local title = K.make_font(api, top, "GameFontNormalSmall", "LEFT")
        Client.method(title, "SetPoint", "TOPLEFT", top, "TOPLEFT", 0, -2)
        Client.method(title, "SetText", "Group " .. g)
        K.paint(title, C.mut)
        local rule = K.make_line(top, "h", 1, C.white, "ARTWORK", 0.09)
        if rule then
            Client.method(rule, "SetPoint", "TOPLEFT", top, "TOPLEFT", 0, -22)
            Client.method(rule, "SetWidth", GROUP_BOX_W)
        end
        local cover = K.make_line(top, "h", 1, C.white, "OVERLAY", 0.42)
        if cover then
            Client.method(cover, "SetPoint", "TOPLEFT", top, "TOPLEFT", 0, -22)
        end
        Client.method(top, "SetScript", "OnEnter", function(self)
            local up, lines = 0, {}
            for _, e in ipairs(entry.buffs) do
                if e.state == "up" then up = up + 1 end
                lines[#lines + 1] = e.buff.name .. "  " .. CODE.mut .. e.have .. "/" .. e.total .. "|r"
            end
            tooltip(api, self, "Party buffs " .. up .. "/" .. #entry.buffs, #lines > 0 and lines or "No giver in this group.")
        end)
        Client.method(top, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
        local rows = {}
        for r = 1, 5 do
            local b = K.make_button(api, box, GROUP_BOX_W, SEAT_H, "", "GameFontHighlight", nil)
            K.add_hover(b, 0.05)
            K.set_bg_color(b.bg, unpack(C.base))
            b.tint = Client.safe_color_texture(b.button, "BORDER", Client.channels(C.control, 0))
            if b.tint then Client.method(b.tint, "SetAllPoints", b.button) end
            b.class_bar = Client.safe_color_texture(b.button, "ARTWORK", Client.channels(C.base, 0))
            if b.class_bar then
                Client.method(b.class_bar, "SetPoint", "TOPLEFT", b.button, "TOPLEFT", 1, -1)
                Client.method(b.class_bar, "SetPoint", "BOTTOMLEFT", b.button, "BOTTOMLEFT", 1, 1)
                Client.method(b.class_bar, "SetWidth", 3)
                if type(b.class_bar.SetSnapToPixelGrid) == "function" then Client.method(b.class_bar, "SetSnapToPixelGrid", true) end
                if type(b.class_bar.SetTexelSnappingBias) == "function" then Client.method(b.class_bar, "SetTexelSnappingBias", 0) end
                Client.method(b.class_bar, "Hide")
            end
            Client.method(b.button, "SetPoint", "TOPLEFT", box, "TOPLEFT", 0, -28 - (r - 1) * SEAT_H)
            K.set_border_color(b.border, unpack(C.stroke))
            Client.method(b.label, "ClearAllPoints")
            Client.apply_font(b.label, K.tokens.type.body)
            K.paint(b.label, C.white)
            Client.method(b.label, "SetPoint", "LEFT", b.button, "LEFT", 8, K.label_drop(b.label))
            Client.method(b.label, "SetWidth", 92)
            Client.method(b.label, "SetJustifyH", "LEFT")
            Client.method(b.label, "SetWordWrap", false)
            -- An empty seat sits on dark base ground with a faint line.
            b.empty = K.make_line(b.button, "h", 1, C.white, "ARTWORK", 0.16)
            if b.empty then
                Client.method(b.empty, "SetPoint", "LEFT", b.button, "LEFT", 8, 0)
                Client.method(b.empty, "SetWidth", 8)
            end
            local role = K.make_button(api, b.button, 24, 24, "", "GameFontHighlightSmall", nil)
            Client.method(role.button, "SetPoint", "RIGHT", b.button, "RIGHT", 0, 0)
            K.set_bg_color(role.bg, Client.channels(C.black, 0))
            K.set_border_color(role.border, Client.channels(C.black, 0))
            Client.method(role.button, "SetMotionScriptsWhileDisabled", true)
            -- No role: a muted "?" in the same 14 px box as an icon.
            local unknown = K.make_font(api, role.button, "GameFontHighlight", "CENTER")
            Client.method(unknown, "SetPoint", "CENTER", role.button, "CENTER", 0, K.label_drop(unknown))
            Client.method(unknown, "SetWidth", 14)
            Client.method(unknown, "SetText", RaidTools.role_icon(nil))
            b.unknown = unknown
            b.target = K.make_font(api, b.button, "GameFontDisableSmall", "RIGHT")
            Client.method(b.target, "SetPoint", "RIGHT", role.button, "LEFT", 0, K.label_drop(b.target))
            Client.safe_text_color(b.target, unpack(C.ink))
            b.role = role
            -- Most of the raid is damage, so that mark shows only under the mouse. The click still sets the role.
            function b:show_role(over)
                local m = self._member
                Client.method(role.label, "SetAlpha", (over or not m or m.tq_role ~= "dps") and 1 or 0)
            end
            b._group = g
            Client.method(role.button, "SetScript", "OnClick", function()
                if b.dragged then return end
                if b._member then actions.role_click(b._member, role.button) end
            end)
            Client.method(b.button, "SetScript", "OnEnter", function(self)
                local m = b._member
                if not m or view.drag then return end
                b:show_role(true)
                tooltip(api, self, m.name, m.class and m.class:sub(1, 1) .. m.class:sub(2):lower() or nil)
            end)
            Client.method(b.button, "SetScript", "OnLeave", function() b:show_role(false); Client.hide_item_tooltip(api) end)
            Client.method(role.button, "SetScript", "OnEnter", function(self)
                local m = b._member
                if not m then return end
                b:show_role(true)
                local title = m.tq_role and RaidTools.ROLE_NAMES[m.tq_role] or "No role"
                tooltip(api, self, title, RaidTools.ROLE_SOURCE_TIPS[m.tq_role_source] or RaidTools.ROLE_NO_TIP)
            end)
            Client.method(role.button, "SetScript", "OnLeave", function() b:show_role(false); Client.hide_item_tooltip(api) end)
            Client.method(b.button, "SetScript", "OnClick", function() if not b.dragged then actions.group_click(b._member, b._group) end end)
            -- The whole row drags, the role icon too. A press that does not move stays a click.
            for _, drag_button in ipairs({b.button, role.button}) do
                Client.method(drag_button, "RegisterForDrag", "LeftButton")
                Client.method(drag_button, "SetScript", "OnMouseDown", function() b.dragged = nil end)
                Client.method(drag_button, "SetScript", "OnDragStart", function()
                    b.dragged = true
                    view:drag_start(b)
                end)
                Client.method(drag_button, "SetScript", "OnDragStop", function() view:drag_stop() end)
            end
            rows[r] = b
        end
        entry.rows, entry.title, entry.cover, entry.top = rows, title, cover, top
        boxes[g] = entry
    end
    local function set_shown(obj, key, widget, on)
        local flag = on == true
        if obj[key] ~= flag then
            obj[key] = flag
            Client.method(widget, flag and "Show" or "Hide")
        end
    end
    -- Drag and drop. The dragged row shows as picked, a name follows the cursor, and the row or group under it lights up.
    -- Online cells sit on dark C.base with 30% Blizzard RAID_CLASS_COLORS tint and a 100% solid 3px left bar.
    -- Offline cells stay untinted on C.control; empty, picked, and drag-target cells hide the bar.
    local function row_style(b)
        local m = b._member
        local picked = view.pick and m and view.pick.name == m.name and view.pick.key == m.key
        local target = view.pick and (m or b._group ~= view.pick.subgroup) and not Client.in_combat(api)
        local hover_off = picked == true
        if b.hover and b._hover_off ~= hover_off then
            b._hover_off = hover_off
            K.set_bg_color(b.hover, Client.channels(C.white, hover_off and 0 or 0.05))
            Client.method(b.hover, hover_off and "Hide" or "Show")
        end
        if picked then
            K.set_bg_color(b.bg, unpack(C.sel))
            K.set_border_color(b.border, unpack(C.controlEdge))
            if b.tint then K.set_bg_color(b.tint, Client.channels(C.control, 0)) end
            set_shown(b, "_bar_s", b.class_bar, false)
        elseif target then
            K.set_bg_color(b.bg, unpack(C.lift))
            K.set_border_color(b.border, unpack(C.stroke))
            if b.tint then K.set_bg_color(b.tint, Client.channels(C.control, 0)) end
            set_shown(b, "_bar_s", b.class_bar, false)
        else
            local offline = m and m.online == false
            local class_c = m and not offline and m.class and K.raid_class_color(api, m.class) or nil
            K.set_bg_color(b.bg, unpack(offline and C.control or C.base))
            K.set_border_color(b.border, unpack(C.stroke))
            if b.tint then
                if class_c then K.set_bg_color(b.tint, Client.channels(class_c, K.tokens.alpha.classTint))
                else K.set_bg_color(b.tint, Client.channels(C.control, 0)) end
            end
            if b.class_bar then
                if class_c then K.set_bg_color(b.class_bar, Client.channels(class_c, 1)) end
                set_shown(b, "_bar_s", b.class_bar, class_c ~= nil)
            end
        end
    end
    local function unpaint_hot(hot)
        if not hot then return end
        if hot.row then row_style(hot.row) end
        if hot.box then K.paint(hot.box.title, C.mut) end
    end
    local function paint_hot(hot)
        if hot.row then
            K.set_bg_color(hot.row.bg, unpack(C.sel))
            set_shown(hot.row, "_bar_s", hot.row.class_bar, false)
            if hot.row.hover then
                hot.row._hover_off = true
                K.set_bg_color(hot.row.hover, Client.channels(C.white, 0))
                Client.method(hot.row.hover, "Hide")
            end
        elseif hot.box then K.paint(hot.box.title, C.selInk) end
    end
    -- The row, or else the box, under the cursor: member (nil for an empty row), group, and what to light up.
    function view:drop_target()
        for g, box in ipairs(boxes) do
            if Client.mouse_over(box.box) then
                for _, b in ipairs(box.rows) do
                    if Client.mouse_over(b.button) then return b._member, g, {row = b} end
                end
                return nil, g, {box = box}
            end
        end
        return nil, nil, nil
    end
    local function make_ghost()
        local ghost = Client.create_frame(api, "Frame", nil, api.UIParent)
        if not ghost then return nil end
        Client.method(ghost, "SetSize", 120, 18)
        Client.method(ghost, "SetFrameStrata", "TOOLTIP")
        local gbg = Client.safe_color_texture(ghost, "BACKGROUND", Client.channels(C.control, 0.95))
        Client.method(gbg, "SetAllPoints", ghost)
        K.add_border(ghost, Client.channels(C.brand, 0.95, 1))
        local label = K.make_font(api, ghost, "GameFontHighlightSmall", "LEFT")
        Client.method(label, "SetPoint", "LEFT", ghost, "LEFT", 6, 0)
        Client.method(label, "SetWidth", 110)
        Client.method(label, "SetWordWrap", false)
        Client.method(ghost, "Hide")
        return {frame = ghost, label = label}
    end
    function view:drag_start(b)
        if not b._member or view.drag then return end
        -- The row can show another player after the draw in drag_begin. The player is the one under the cursor now.
        local member = b._member
        if not actions.drag_begin(member) then return end
        view.drag = {member = member, group = b._group}
        K.drag = view
        view.ghost = view.ghost or make_ghost()
        local ghost = view.ghost
        if ghost then
            Client.method(ghost.label, "SetText", K.player_name(member.name))
            Client.method(ghost.frame, "Show")
            local function follow()
                local x, y = Client.cursor_position(api, ghost.frame)
                if x then
                    Client.method(ghost.frame, "ClearAllPoints")
                    Client.method(ghost.frame, "SetPoint", "TOPLEFT", api.UIParent, "BOTTOMLEFT", x + 12, y - 4)
                end
            end
            Client.method(ghost.frame, "SetScript", "OnUpdate", function()
                follow()
                local drag = view.drag
                if not drag then return end
                local member, _, hot = view:drop_target()
                if hot and hot.row and member and member.name == drag.member.name and member.key == drag.member.key then hot = nil end
                local same = (hot and hot.row) == (drag.hot and drag.hot.row) and (hot and hot.box) == (drag.hot and drag.hot.box)
                if same then return end
                unpaint_hot(drag.hot)
                drag.hot = hot
                if hot then paint_hot(hot) end
            end)
            follow()
        end
    end
    -- Ends a drag with no move: the ghost and its OnUpdate stop, the picked player is dropped.
    function view:cancel_drag()
        local drag = view.drag
        if not drag then return end
        if K.drag == view then K.drag = nil end
        view.drag, view.pick = nil, nil
        if view.ghost then
            Client.method(view.ghost.frame, "SetScript", "OnUpdate", nil)
            Client.method(view.ghost.frame, "Hide")
        end
        unpaint_hot(drag.hot)
    end
    function view:drag_stop()
        local drag = view.drag
        if not drag then return end
        local member, group = view:drop_target()
        view:cancel_drag()
        actions.drag_drop(drag.member, drag.group, member, group)
    end
    -- The raid row: missing buffs first, then ready, then up. The count stands at the right.
    local raid_card = Client.create_frame(api, "Frame", nil, panel)
    Client.method(raid_card, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -BUFFS_Y)
    Client.method(raid_card, "SetSize", K.PAGE.W, 24)
    local raid_icons = {}
    for _, b in ipairs(RaidTools.BUFFS) do
        if b.scope ~= "party" then
            raid_icons[#raid_icons + 1] = create_buff_icon(api, raid_card, RAID_ICON)
        end
    end
    view.raid_icons = raid_icons
    local raid_count = K.make_font(api, raid_card, "GameFontHighlight", "RIGHT")
    Client.method(raid_count, "SetPoint", "TOPRIGHT", raid_card, "TOPRIGHT", 0, -2)
    Client.method(raid_count, "SetWidth", 78)
    Client.method(raid_count, "SetWordWrap", false)
    K.paint(raid_count, C.ink)
    view.raid_count = raid_count
    -- The invites stand under the groups.
    local PAGE_W, H, GAP, PAD = K.PAGE.W, 24, 8, 8
    local W = PAGE_W - PAD * 2
    local PRIMARY_H, PRIMARY_W = K.PAGE.ACTION_H, 164
    local ROW1_Y = -8
    local ROW2_Y = ROW1_Y - PRIMARY_H - 8
    local SEC_H = -(ROW2_Y - H - 8)
    local INVITE_W, ASSIST_W, TOOL_W = 86, 84, 164
    local section = Client.create_frame(api, "Frame", nil, panel)
    Client.method(section, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -FOOT_Y - 32)
    Client.method(section, "SetSize", PAGE_W, SEC_H)
    K.make_well(section)
    view.section, view.section_h = section, SEC_H
    local invite_box = Client.create_search_box(api, section)
    if invite_box then
        Client.method(invite_box, "SetPoint", "TOPLEFT", section, "TOPLEFT", PAD, ROW2_Y)
        Client.method(invite_box, "SetSize", W - INVITE_W - ASSIST_W - GAP * 2, H)
        Client.method(invite_box, "SetMaxLetters", 200)
        local fill = Client.safe_color_texture(invite_box, "BACKGROUND", Client.channels(C.dark, 0.98))
        if fill then Client.method(fill, "SetAllPoints", invite_box) end
        K.add_border(invite_box, unpack(C.controlEdge))
        Client.method(invite_box, "SetScript", "OnEnterPressed", function(self)
            actions.invite_names(Client.method(self, "GetText") or "")
            Client.method(self, "SetText", "")
            Client.method(self, "ClearFocus")
        end)
        Client.method(invite_box, "SetScript", "OnEscapePressed", function(self) Client.method(self, "ClearFocus") end)
    end
    view.name_box = invite_box
    view.boxes = boxes
    -- The hint is placeholder text in the empty name box.
    local name_hint = K.make_font(api, invite_box or section, "GameFontDisableSmall", "LEFT")
    Client.method(name_hint, "SetPoint", "LEFT", invite_box or section, "LEFT", 8, 0)
    Client.method(name_hint, "SetWidth", W - INVITE_W - ASSIST_W - GAP * 2 - 16)
    Client.method(name_hint, "SetWordWrap", false)
    Client.method(name_hint, "SetText", "Names")
    Client.safe_text_color(name_hint, unpack(C.mut))
    view.hint = name_hint
    if invite_box then
        Client.method(invite_box, "SetScript", "OnTextChanged", function(self)
            Client.method(name_hint, (Client.method(self, "GetText") or "") == "" and "Show" or "Hide")
        end)
    end
    local tools = {}
    local function tool(label, point, x, y, w, fn)
        local b = K.make_button(api, section, w, H, label, nil, fn)
        Client.method(b.button, "SetPoint", point, section, point, x, y)
        tools[#tools + 1] = b
        return b
    end
    local promote = tool("Give assist", "TOPLEFT", PAGE_W - PAD - ASSIST_W, ROW2_Y, ASSIST_W, function()
        if invite_box then actions.promote_names(Client.method(invite_box, "GetText") or ""); Client.method(invite_box, "SetText", "") end
    end)
    local invite = tool("Invite", "TOPLEFT", PAGE_W - PAD - ASSIST_W - GAP - INVITE_W, ROW2_Y, INVITE_W, function()
        if invite_box then actions.invite_names(Client.method(invite_box, "GetText") or ""); Client.method(invite_box, "SetText", "") end
    end)
    -- A setting that is on or off is a check box, not a button that shows its state.
    local whisper = K.make_check(api, section, "Auto-invite on \"inv\"", function() actions.toggle_whisper_invite() end)
    Client.method(whisper.button, "SetSize", TOOL_W, K.PAGE.ACTION_H)
    Client.method(whisper.button, "SetPoint", "TOPLEFT", section, "TOPLEFT", PAGE_W - PAD - TOOL_W, ROW1_Y)
    tools[#tools + 1] = whisper
    Client.method(whisper.button, "SetScript", "OnEnter", function(self)
        tooltip(api, self, "Auto-invite on whisper", "Automatically invites guild members who whisper 'inv' or 'invite'.")
    end)
    Client.method(whisper.button, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    local signups = K.make_button(api, section, 84, PRIMARY_H, "Sign-ups", nil, ctx.open_calendar)
    Client.method(signups.button, "SetPoint", "TOPLEFT", section, "TOPLEFT", PAD, ROW1_Y)
    local make_raid = tool("Create raid", "TOPLEFT", PAD, ROW1_Y, INVITE_W, function() actions.make_raid() end)
    Client.method(make_raid.button, "SetHeight", PRIMARY_H)
    -- The main action of the page: invites the confirmed sign-ups of the planned raid who are not in the raid. It makes the
    -- group a raid when needed (actions.invite_confirmed).
    local invite_confirmed = K.make_button(api, section, PRIMARY_W, PRIMARY_H, "Invite sign-ups", nil, function() actions.invite_confirmed() end)
    Client.method(invite_confirmed.button, "SetPoint", "TOPLEFT", section, "TOPLEFT", PAD, ROW1_Y)
    Client.method(invite_confirmed.button, "SetMotionScriptsWhileDisabled", true)
    Client.method(invite_confirmed.button, "SetScript", "OnEnter", function(self)
        local pending = view.invite_pending or {}
        if #pending == 0 then
            tooltip(api, self, "Confirmed sign-ups", "Invites the confirmed sign-ups of the planned raid. Everyone confirmed is already in the group.")
        else
            local names = {}
            for i = 1, math.min(12, #pending) do names[i] = K.player_name(pending[i]) end
            local body = table.concat(names, ", ") .. (#pending > 12 and (" +" .. (#pending - 12) .. " more") or "")
            tooltip(api, self, "Invite " .. count_text(#pending, "sign-up", "sign-ups"), "Invites the confirmed sign-ups of the planned raid and makes the group a raid.\n" .. body)
        end
    end)
    Client.method(invite_confirmed.button, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    view.invite, view.promote, view.whisper, view.make_raid, view.invite_confirmed = invite, promote, whisper, make_raid, invite_confirmed
    local TOTEM_HEIGHT = K.PAGE.H - K.PAGE.HEAD_UP
    local totem_panel = Client.create_frame(api, "Frame", nil, panel)
    Client.method(totem_panel, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -K.PAGE.HEAD_UP)
    Client.method(totem_panel, "SetSize", PAGE_W, TOTEM_HEIGHT)
    Client.method(totem_panel, "SetFrameLevel", (Client.method(panel, "GetFrameLevel") or 1) + 3)
    Client.method(totem_panel, "EnableMouse", true)
    local tbg = Client.safe_color_texture(totem_panel, "BACKGROUND", unpack(C.dark))
    Client.method(tbg, "SetAllPoints", totem_panel)
    local status_line = K.make_font(api, totem_panel, "GameFontHighlightSmall", "LEFT")
    Client.method(status_line, "SetPoint", "LEFT", totem_panel, "TOPLEFT", PAD, -24)
    Client.method(status_line, "SetWordWrap", false)
    local COL_GAP, FIRST_Y = 4, 76
    local NAME_X = 24
    local first_x = 100
    local CELL_W = (PAGE_W - 10 - first_x - 3 * COL_GAP) / 4
    local trows, offset = {}, 0
    local elements = Totems and Totems.ELEMENTS or {}
    local labels = {"Shaman", "Earth", "Fire", "Water", "Air"}
    for i, label in ipairs(labels) do
        local fs = K.make_font(api, totem_panel, "GameFontNormalSmall", "LEFT")
        if i == 1 then
            Client.method(fs, "SetPoint", "TOPLEFT", totem_panel, "TOPLEFT", NAME_X, -52)
        else
            Client.method(fs, "SetPoint", "TOPLEFT", totem_panel, "TOPLEFT", first_x + (i - 2) * (CELL_W + COL_GAP) + 8, -52)
        end
        Client.method(fs, "SetText", label)
        Client.safe_text_color(fs, unpack(C.mut))
    end
    local function redraw() actions.groups_changed() end
    local function totem_text(option, name, frame)
        return "|T" .. option.icon .. ":14:14:0:" .. Client.icon_drop(frame, 2.5) .. ":64:64:5:59:5:59|t " .. name
    end
    local share = K.make_button(api, panel, 120, H, "Share with the raid", nil, function()
        if ctx.totems() then ctx.totems():share(); redraw() end
    end)
    Client.method(share.button, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", -K.PAGE.HEAD_RIGHT, K.PAGE.HEAD_ACTION_OFF)
    local load = K.make_button(api, panel, 100, H, "Load shared", nil, function()
        if ctx.totems() then ctx.totems():load_shared(); redraw() end
    end)
    Client.method(load.button, "SetPoint", "RIGHT", share.button, "LEFT", -GAP, 0)
    local TOTEM_ROWS = math.floor((TOTEM_HEIGHT - FIRST_Y) / 28)
    local totem_scroll = K.make_scrollbar(api, totem_panel, FIRST_Y, TOTEM_ROWS * 28)
    for i = 1, TOTEM_ROWS do
        local y = -FIRST_Y - (i - 1) * 28
        local row = {cells = {}}
        row.group = K.make_font(api, totem_panel, "GameFontHighlightSmall", "LEFT")
        Client.method(row.group, "SetPoint", "LEFT", totem_panel, "TOPLEFT", PAD, y - H / 2)
        Client.method(row.group, "SetWidth", 28)
        Client.safe_text_color(row.group, unpack(C.mut))
        row.name = K.make_font(api, totem_panel, "GameFontHighlightSmall", "LEFT")
        Client.method(row.name, "SetPoint", "LEFT", totem_panel, "TOPLEFT", NAME_X, y - H / 2)
        Client.method(row.name, "SetWidth", first_x - NAME_X - 4)
        Client.method(row.name, "SetWordWrap", false)
        for j, element in ipairs(elements) do
            local cell = K.make_dropdown_trigger(api, totem_panel, first_x + (j - 1) * (CELL_W + COL_GAP), -y, CELL_W, H, "", nil)
            Client.apply_font(cell.label, K.tokens.type.small)
            Client.method(cell.label, "SetPoint", "LEFT", cell.button, "LEFT", 6, K.label_drop(cell.label))
            Client.method(cell.label, "SetWidth", CELL_W - 24)
            Client.method(cell.button, "SetMotionScriptsWhileDisabled", true)
            Client.method(cell.button, "SetScript", "OnClick", function(self)
                local controller = ctx.totems()
                if not controller or not row.data or not controller:state().can_edit then return end
                local id = row.data.id
                local function choose(key)
                    if ctx.totems() ~= controller or not row.data or row.data.id ~= id then return end
                    controller:set(id, element.key, key)
                    redraw()
                end
                local selected = row.data.picks[element.key]
                local items = {{text = "None", active = not selected, action = function() choose(nil) end}}
                for _, option in ipairs(Totems.totems(element.key)) do
                    items[#items + 1] = {text = totem_text(option, option.name, totem_panel), active = selected == option.key, action = function() choose(option.key) end}
                end
                if ctx.menu() then ctx.menu():toggle(self, items, CELL_W) end
            end)
            Client.method(cell.button, "SetScript", "OnEnter", function(self)
                if cell.duplicate then tooltip(api, self, "Same totem twice", "This totem is assigned twice in this group.")
                elseif cell.full then tooltip(api, self, cell.full) end
            end)
            Client.method(cell.button, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
            row.cells[j] = cell
        end
        trows[i] = row
    end
    Client.method(totem_panel, "EnableMouseWheel", true)
    Client.method(totem_panel, "SetScript", "OnMouseWheel", function(_, delta)
        offset = math.max(0, math.min(math.max(0, (view.totem_count or 0) - #trows), offset + (delta > 0 and -2 or 2)))
        redraw()
    end)
    function view:render_totems()
        local controller = ctx.totems()
        local state = controller and controller:state() or {groups = {}}
        local list = {}
        for _, group in ipairs(state.groups) do
            local counts = {}
            for _, shaman in ipairs(group.shamans) do
                for _, element in ipairs(elements) do
                    local key = shaman.picks[element.key]
                    if key then counts[element.key .. ":" .. key] = (counts[element.key .. ":" .. key] or 0) + 1 end
                end
            end
            for _, shaman in ipairs(group.shamans) do list[#list + 1] = {shaman = shaman, counts = counts} end
        end
        view.totem_count = #list
        offset = math.min(offset, math.max(0, #list - #trows))
        local status = not controller and "Totems are unavailable." or not state.in_raid and "Join a raid to plan totems."
            or #list == 0 and "No shamans in the raid." or state.sending and "Sharing with the raid..."
            or state.send_failed and "Could not share totems. Try again."
            or state.dirty and "Changes not shared." or state.shared_by and ("Shared by " .. state.shared_by .. ".") or "No plan shared yet."
        Client.method(status_line, "SetText", status)
        Client.method(status_line, "SetWidth", state.can_edit and W - 120 - 100 - 2 * GAP or W)
        Client.method(share.button, state.can_edit and "Show" or "Hide")
        Client.method(share.label, "SetText", state.shared_by and "Share again" or "Share with the raid")
        Client.method(share.button, state.sending and "Disable" or "Enable")
        Client.method(load.button, state.can_edit and state.dirty and state.shared_by and "Show" or "Hide")
        for i, row in ipairs(trows) do
            local entry = list[i + offset]
            row.data = entry and entry.shaman or nil
            local online = entry and entry.shaman.online ~= false
            Client.method(row.group, "SetText", entry and ("G" .. entry.shaman.subgroup) or "")
            Client.method(row.group, "SetAlpha", 1)
            Client.method(row.name, "SetText", entry and K.player_name(entry.shaman.name) or "")
            Client.safe_text_color(row.name, unpack(online and C.ink or C.mut))
            Client.method(row.name, "SetAlpha", 1)
            for j, cell in ipairs(row.cells) do
                Client.method(cell.button, entry and "Show" or "Hide")
                if entry then
                    local element = elements[j]
                    local key = entry.shaman.picks[element.key]
                    local chosen = key and Totems.totem(element.key, key)
                    cell.full = chosen and chosen.name
                    cell.duplicate = key and (entry.counts[element.key .. ":" .. key] or 0) > 1
                    Client.method(cell.label, "SetText", chosen and totem_text(chosen, (chosen.name:gsub(" Totem$", "")), totem_panel) or "None")
                    Client.safe_text_color(cell.label, unpack(cell.duplicate and C.fail or (online and chosen and C.ink) or C.mut))
                    Client.method(cell.button, state.can_edit and "Enable" or "Disable")
                    Client.method(cell.arrow, state.can_edit and "Show" or "Hide")
                    Client.method(cell.bg, state.can_edit and "Show" or "Hide")
                    for _, edge in pairs(cell.border or {}) do Client.method(edge, state.can_edit and "Show" or "Hide") end
                    Client.method(cell.button, "SetAlpha", 1)
                end
            end
        end
        K.update_scrollbar(totem_scroll, offset, #trows, #list, FIRST_Y, #trows * 28)
    end
    local function set_enabled(obj, key, widget, on)
        local flag = on == true
        if obj[key] ~= flag then
            obj[key] = flag
            Client.method(widget, flag and "Enable" or "Disable")
        end
    end
    function view:render()
        local data = ctx.groups()
        local in_combat = Client.in_combat(api) == true
        local totems_only = data.totems_only == true
        if totems_only then view.mode = "totems" end
        local planned = (not totems_only) and data.mode == "planned"
        local totems = view.mode == "totems"
        set_shown(view, "_sec_s", section, not totems)
        set_shown(view, "_warn_s", warn, not totems)
        local choices = planned and (data.plan_choices or 0) > 1
        -- Apply layout shows on both tabs, with the same combat and lead checks. On Planned it stands left of Reset plan.
        local show_apply = (data.off or 0) > 0 and data.can_move == true
        local show_reset = planned and data.plan ~= nil and data.plan.edited_locally == true
        local head_x = math.max(176, (ctx.strip_right and ctx.strip_right() or 0) + 8)
        local head_w = K.PAGE.W - head_x - K.PAGE.HEAD_RIGHT - LAYOUT_BTN_W - 6 - (choices and 84 or 0)
        local show_head = not totems and head_w >= 32
        set_shown(view, "_head_s", head, show_head)
        if view._head_x ~= head_x then
            view._head_x = head_x
            Client.method(head, "ClearAllPoints")
            Client.method(head, "SetPoint", "LEFT", panel, "TOPLEFT", head_x, K.PAGE.TOP - K.PAGE.HEAD_MID)
        end
        put(view, "_head_t", show_head and data.title or "", head, "SetText")
        put(view, "_head_w", math.max(1, head_w), head, "SetWidth")
        put(view, "_warn_t", in_combat and CODE.fail .. "In combat. Groups unlock after the fight.|r" or (data.hint or ""), warn, "SetText")
        put(view, "_warn_w", (show_apply and show_reset) and K.PAGE.W - 224 or (show_apply or show_reset) and K.PAGE.W - 112 or K.PAGE.W, warn, "SetWidth")
        local apply_x = show_reset and -112 or 0
        if view._apply_x ~= apply_x then
            view._apply_x = apply_x
            Client.method(apply.button, "ClearAllPoints")
            Client.method(apply.button, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", apply_x, -FOOT_Y)
        end
        set_shown(view, "_apply_s", apply.button, (not totems) and show_apply)
        set_enabled(view, "_apply_e", apply.button, not in_combat)
        put(view, "_apply_a", in_combat and 0.45 or 1, apply.button, "SetAlpha")
        set_shown(view, "_reset_s", reset.button, (not totems) and show_reset)
        set_shown(view, "_cycle_s", cycle.button, (not totems) and choices)
        local lay_x = -K.PAGE.HEAD_RIGHT - (choices and 84 or 0)
        if view._lay_x ~= lay_x then
            view._lay_x = lay_x
            Client.method(layouts_btn.button, "ClearAllPoints")
            Client.method(layouts_btn.button, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", lay_x, K.PAGE.HEAD_ACTION_OFF)
        end
        view:refresh_layouts()
        local cover = data.coverage or {raid = EMPTY_LIST, groups = EMPTY_LIST, paladins = 0}
        local cover_raid = cover.raid
        local up = 0
        for i = 1, #cover_raid do if cover_raid[i].state == "up" then up = up + 1 end end
        set_shown(view, "_rc_s", raid_card, not totems)
        local raid_icons = view.raid_icons
        for i = 1, #raid_icons do
            local icon = raid_icons[i]
            local entry = cover_raid[i]
            set_shown(icon, "_s", icon.frame, entry ~= nil)
            if entry then
                local ix = (i - 1) * (RAID_ICON + 6)
                if icon._ix ~= ix then
                    icon._ix = ix
                    Client.method(icon.frame, "ClearAllPoints")
                    Client.method(icon.frame, "SetPoint", "TOPLEFT", raid_card, "TOPLEFT", ix, 0)
                end
                set_buff_icon(api, icon, entry, "raid", cover.paladins)
            end
        end
        put(view, "_rc_t", #cover_raid == 0 and "" or up .. CODE.mut .. "/" .. #cover_raid .. "|r", raid_count, "SetText")
        for g = 1, #boxes do
            local box = boxes[g]
            set_shown(box, "_s", box.box, not totems)
            local members = data.groups[g] or EMPTY_LIST
            put(box, "_a", 1, box.box, "SetAlpha")
            -- The party buffs of this group. They follow the members at once when the lead moves a player.
            local bbuffs = cover.groups[g] or EMPTY_LIST
            box.buffs = bbuffs
            local held = 0
            for j = 1, #bbuffs do if bbuffs[j].state == "up" then held = held + 1 end end
            set_shown(box, "_cs", box.cover, held > 0)
            put(box, "_cw", math.max(1, GROUP_BOX_W * held / math.max(1, #bbuffs)), box.cover, "SetWidth")
            local brows = box.rows
            for r = 1, #brows do
                local b = brows[r]
                local m = members[r]
                b._member = m
                set_shown(b, "_rs", b.role.button, m ~= nil and not in_combat)
                set_shown(b, "_es", b.empty, m == nil)
                if b._role_shown ~= false then b:show_role(false) end
                if m then
                    put(b, "_role", m.tq_role and RaidTools.assignment_icon(m.tq_role, 14, b.role.button) or "", b.role.label, "SetText")
                    set_shown(b, "_us", b.unknown, not m.tq_role)
                    set_enabled(b, "_re", b.role.button, not in_combat)
                    local display = K.player_name(m.name)
                    -- Online: white ink on a class-tinted cell. Offline: dimmed ink on an untinted cell at full alpha for AAA contrast on hover.
                    local name = m.online == false and (CODE.dim .. display .. "|r") or display
                    if m.rank == 2 then name = name .. icons_for_drop(Client.icon_drop(b.button, 2.5)).lead
                    elseif m.rank == 1 then name = name .. icons_for_drop(Client.icon_drop(b.button, 2.5)).assist end
                    local off_plan = not planned and m.planned_group ~= nil
                    put(b, "_target", off_plan and ("to " .. m.planned_group) or "", b.target, "SetText")
                    put(b, "_lw", off_plan and 66 or 92, b.label, "SetWidth")
                    put(b, "_name", name, b.label, "SetText")
                    row_style(b)
                    put(b, "_ba", 1, b.button, "SetAlpha")
                else
                    put(b, "_name", "", b.label, "SetText")
                    put(b, "_target", "", b.target, "SetText")
                    row_style(b)
                    put(b, "_ba", 1, b.button, "SetAlpha")
                end
            end
        end
        if view.drag then view.drag.hot = nil end
        local w_on = ctx.prefs().whisper_invite == true
        if view._whisper ~= w_on then view._whisper = w_on; K.set_check(whisper, w_on) end
        for j = 1, #tools do
            local b = tools[j]
            set_enabled(b, "_te", b.button, not in_combat)
            put(b, "_ta", in_combat and 0.45 or 1, b.button, "SetAlpha")
        end
        set_shown(view, "_mr_s", make_raid.button, data.party == true)
        view.invite_pending = data.invite_pending or EMPTY_LIST
        local pending_n = #view.invite_pending
        local can_inv = data.can_invite == true
        set_shown(view, "_ic_s", invite_confirmed.button, can_inv)
        if can_inv then
            local done = (data.unlinked or 0) > 0 and (data.unlinked .. " not linked") or "All sign-ups in the raid"
            put(view, "_ic_t", pending_n > 0 and ("Invite sign-ups (" .. pending_n .. ")") or done, invite_confirmed.label, "SetText")
            local can_click = (not in_combat) and pending_n > 0
            if view._ic_click ~= can_click then
                view._ic_click = can_click
                if can_click then
                    K.set_bg_color(invite_confirmed.bg, Client.channels(C.control, 0.98))
                    K.set_primary(invite_confirmed)
                else
                    K.set_bg_color(invite_confirmed.bg, Client.channels(C.control, 0.96))
                    K.style_choice_button(invite_confirmed, "main", false)
                end
                Client.method(invite_confirmed.button, can_click and "Enable" or "Disable")
                Client.method(invite_confirmed.button, "SetAlpha", can_click and 1 or 0.55)
            end
        end
        local signups_x = PAD + (can_inv and PRIMARY_W + GAP or 0)
        if view._su_x ~= signups_x then
            view._su_x = signups_x
            Client.method(signups.button, "ClearAllPoints")
            Client.method(signups.button, "SetPoint", "TOPLEFT", section, "TOPLEFT", signups_x, ROW1_Y)
            Client.method(make_raid.button, "ClearAllPoints")
            Client.method(make_raid.button, "SetPoint", "TOPLEFT", section, "TOPLEFT", signups_x + 84 + GAP, ROW1_Y)
        end
        set_shown(view, "_tp_s", totem_panel, totems)
        set_shown(view, "_sh_s", share.button, false)
        set_shown(view, "_ld_s", load.button, false)
        set_shown(view, "_lb_s", layouts_btn.button, not totems)
        if totems then
            view._sh_s, view._ld_s = nil, nil
            view:render_totems()
        end
    end
    Client.method(panel, "Hide")
    return view
end

-- Overview raid cells: 24u height, dark C.base + 30% Blizzard RAID_CLASS_COLORS tint, 100% solid 3px left bar, 1px stroke border, crisp white online names.
function RaidTools.create_roster(api, parent)
    local K = kit()
    local COLS, ROW, HEAD, GAP = 4, 24, 20, 12
    local cell_w = (K.PAGE.W - (COLS - 1) * GAP) / COLS
    local heads, cells = {}, {}
    local function head(i)
        if heads[i] then return heads[i] end
        local fs = K.make_font(api, parent, "GameFontDisableSmall", "LEFT")
        K.paint(fs, K.C.muted)
        local rule = K.make_line(parent, "h", 1, C.bevel, "ARTWORK")
        if rule then
            Client.method(rule, "SetPoint", "TOPLEFT", fs, "BOTTOMLEFT", 0, -3)
            Client.method(rule, "SetWidth", cell_w)
        end
        heads[i] = {label = fs, rule = rule}
        return heads[i]
    end
    local function cell(i)
        if cells[i] then return cells[i] end
        local frame = Client.create_frame(api, "Frame", nil, parent)
        Client.method(frame, "SetSize", cell_w, ROW)
        Client.method(frame, "EnableMouse", true)
        local bg = Client.safe_color_texture(frame, "BACKGROUND", unpack(C.base))
        if bg then Client.method(bg, "SetAllPoints", frame) end
        local tint = Client.safe_color_texture(frame, "BORDER", Client.channels(C.control, 0))
        if tint then Client.method(tint, "SetAllPoints", frame) end
        local border = K.add_border(frame, unpack(C.stroke))
        local class_bar = Client.safe_color_texture(frame, "ARTWORK", Client.channels(C.base, 0))
        if class_bar then
            Client.method(class_bar, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 1, -1)
            Client.method(class_bar, "SetPoint", "BOTTOMLEFT", frame, "BOTTOMLEFT", 1, 1)
            Client.method(class_bar, "SetWidth", 3)
            if type(class_bar.SetSnapToPixelGrid) == "function" then Client.method(class_bar, "SetSnapToPixelGrid", true) end
            if type(class_bar.SetTexelSnappingBias) == "function" then Client.method(class_bar, "SetTexelSnappingBias", 0) end
            Client.method(class_bar, "Hide")
        end
        local role_tex = Client.safe_icon_texture(frame, "ARTWORK")
        if role_tex then
            Client.method(role_tex, "SetSize", 14, 14)
            Client.method(role_tex, "SetPoint", "LEFT", frame, "LEFT", 8, 0)
            Client.method(role_tex, "Hide")
        end
        local name = K.make_font(api, frame, "GameFontHighlight", "LEFT")
        Client.method(name, "SetPoint", "LEFT", frame, "LEFT", 25, K.label_drop(name))
        Client.method(name, "SetWidth", cell_w - 44)
        Client.method(name, "SetWordWrap", false)
        K.paint(name, C.white)
        local status_tex = Client.safe_icon_texture(frame, "ARTWORK")
        if status_tex then
            Client.method(status_tex, "SetSize", 14, 14)
            Client.method(status_tex, "SetPoint", "RIGHT", frame, "RIGHT", -4, 0)
            Client.method(status_tex, "Hide")
        end
        local icon = K.make_font(api, frame, "GameFontHighlightSmall", "LEFT")
        Client.method(icon, "SetPoint", "LEFT", frame, "LEFT", 8, 0)
        Client.method(icon, "Hide")
        local entry = {frame = frame, bg = bg, tint = tint, border = border, class_bar = class_bar, role_tex = role_tex, status_tex = status_tex, icon = icon, name = name}
        Client.method(frame, "SetScript", "OnEnter", function(self)
            local title, lines = RaidTools.row_tip(entry.row, entry.warnings)
            if title then tooltip(api, self, title, lines, "ANCHOR_RIGHT") end
        end)
        Client.method(frame, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
        cells[i] = entry
        return entry
    end
    -- Draws the groups from y and returns the y after them.
    return function(groups, y)
        local n, shown, tallest = 0, 0, 0
        for g, group in ipairs(groups) do
            local col = (g - 1) % COLS
            if col == 0 and g > 1 then y, tallest = y + tallest, 0 end
            local x, h = col * (cell_w + GAP), head(g)
            Client.method(h.label, "ClearAllPoints")
            Client.method(h.label, "SetPoint", "TOPLEFT", parent, "TOPLEFT", x, -y - 2)
            Client.method(h.label, "SetText", "Group " .. group.number)
            Client.method(h.label, "Show")
            if h.rule then Client.method(h.rule, "Show") end
            shown = g
            for i, member in ipairs(group) do
                n = n + 1
                local c = cell(n)
                c.row, c.warnings = member.row, member.warnings
                local cell_y = -y - HEAD - (i - 1) * ROW
                if c.x ~= x or c.y ~= cell_y then
                    c.x, c.y = x, cell_y
                    Client.method(c.frame, "ClearAllPoints")
                    Client.method(c.frame, "SetPoint", "TOPLEFT", parent, "TOPLEFT", x, cell_y)
                end
                local offline = member.offline == true
                local class_c = (not offline) and member.class and K.raid_class_color(api, member.class) or nil
                if c.tint then
                    if class_c then
                        K.set_bg_color(c.tint, Client.channels(class_c, K.tokens.alpha.classTint))
                    else
                        K.set_bg_color(c.tint, Client.channels(C.control, 0))
                    end
                end
                if c.class_bar then
                    local bar_on = class_c ~= nil
                    if bar_on then K.set_bg_color(c.class_bar, Client.channels(class_c, 1)) end
                    if c._bar_s ~= bar_on then
                        c._bar_s = bar_on
                        Client.method(c.class_bar, bar_on and "Show" or "Hide")
                    end
                end
                local role_key = member.role and (member.role == "tank" or member.role == "healer" or member.role == "dps") and member.role or ""
                if c.role_tex and c._role ~= role_key then
                    c._role = role_key
                    if role_key ~= "" then
                        Client.method(c.role_tex, "SetTexture", "Interface\\AddOns\\TigerQuartermaster\\Media\\" .. role_key)
                        Client.method(c.role_tex, "Show")
                    else
                        Client.method(c.role_tex, "Hide")
                    end
                end
                local status_key = member.status_key or ""
                if c.status_tex and c._status ~= status_key then
                    c._status = status_key
                    if status_key ~= "" then
                        Client.method(c.status_tex, "SetTexture", "Interface\\AddOns\\TigerQuartermaster\\Media\\" .. status_key)
                        Client.method(c.status_tex, "Show")
                    else
                        Client.method(c.status_tex, "Hide")
                    end
                end
                if c._off ~= offline then
                    c._off = offline
                    if c.bg then K.set_bg_color(c.bg, unpack(offline and C.control or C.base)) end
                    K.paint(c.name, offline and C.dim or C.white)
                end
                local display = member.raw_name and K.player_name(member.raw_name) or member.name
                put(c, "_name", display, c.name, "SetText")
                put(c, "_alpha", 1, c.frame, "SetAlpha")
                if c._shown ~= true then
                    c._shown = true
                    Client.method(c.frame, "Show")
                end
            end
            tallest = math.max(tallest, HEAD + #group * ROW + 6)
        end
        for i = shown + 1, #heads do
            Client.method(heads[i].label, "Hide")
            if heads[i].rule then Client.method(heads[i].rule, "Hide") end
        end
        for i = n + 1, #cells do
            if cells[i]._shown ~= false then
                cells[i]._shown = false
                Client.method(cells[i].frame, "Hide")
            end
        end
        return y + tallest
    end
end

-- The groups of players from RaidTools.role_people: a mark, the name, the mana or the first problem, and an icon for each
-- cooldown. A ready cooldown has its full color; a used one is gray with the time left.
function RaidTools.create_people(api, parent, open)
    local K = kit()
    local P, W, SLOT, SLOTS = RaidTools.PEOPLE, K.PAGE.W, 54, 3
    local heads, rows = {}, {}
    local function text(frame, x, w, align)
        local fs = K.make_font(api, frame, "GameFontHighlightSmall", align)
        Client.method(fs, "SetPoint", "LEFT", frame, "LEFT", x, 0)
        Client.method(fs, "SetWidth", w)
        Client.method(fs, "SetWordWrap", false)
        return fs
    end
    local function head(i)
        if heads[i] then return heads[i] end
        local frame = Client.create_frame(api, "Button", nil, parent)
        Client.method(frame, "SetSize", W, P.HEAD)
        K.make_well(frame)
        local title = K.make_font(api, frame, "GameFontNormal", "LEFT")
        Client.method(title, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 8, -8)
        Client.safe_text_color(title, unpack(C.ink))
        local right = K.make_font(api, frame, "GameFontDisableSmall", "RIGHT")
        local caret = K.make_caret(frame, 10)
        if caret then
            Client.method(caret, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -8, -11)
            Client.method(caret, "SetRotation", math.pi / 2)
        end
        local empty = K.make_font(api, frame, "GameFontDisableSmall", "LEFT")
        Client.method(empty, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 8, -P.HEAD - 4)
        local h = {frame = frame, title = title, right = right, caret = caret, empty = empty}
        Client.method(frame, "SetScript", "OnClick", function() if h.target then open(h.target) end end)
        Client.method(frame, "SetScript", "OnEnter", function() if caret then K.set_caret_color(caret, Client.channels(C.ink)) end end)
        Client.method(frame, "SetScript", "OnLeave", function() if caret then K.set_caret_color(caret, Client.channels(C.mut)) end end)
        heads[i] = h
        return h
    end
    local function row(i)
        if rows[i] then return rows[i] end
        local frame = Client.create_frame(api, "Frame", nil, parent)
        Client.method(frame, "EnableMouse", true)
        local r = {frame = frame, mark = text(frame, 0, 20, "LEFT"), name = text(frame, 20, 110, "LEFT"), note = text(frame, 134, 250, "LEFT"),
            pct = text(frame, 342, 40, "LEFT"), cds = {}}
        r.back = Client.safe_color_texture(frame, "ARTWORK", unpack(C.control))
        Client.method(r.back, "SetPoint", "LEFT", frame, "LEFT", 134, 0)
        Client.method(r.back, "SetSize", 200, 8)
        r.fill = Client.safe_color_texture(frame, "OVERLAY", unpack(C.info))
        Client.method(r.fill, "SetPoint", "LEFT", r.back, "LEFT", 0, 0)
        for slot = 1, SLOTS do
            local box = Client.create_frame(api, "Frame", nil, frame)
            Client.method(box, "SetSize", SLOT, P.ROW)
            Client.method(box, "SetPoint", "RIGHT", frame, "RIGHT", -(SLOTS - slot) * SLOT, 0)
            Client.method(box, "EnableMouse", true)
            local icon = Client.safe_icon_texture(box, "ARTWORK")
            Client.method(icon, "SetSize", 18, 18)
            Client.method(icon, "SetPoint", "LEFT", box, "LEFT", 0, 0)
            local cd = {frame = box, icon = icon, time = text(box, 21, SLOT - 21, "LEFT")}
            Client.method(box, "SetScript", "OnEnter", function(self)
                tooltip(api, self, cd.ability.name, cd.state == "ready" and "Ready" or cd.state == "active" and "Active" or "Ready in " .. cd.left)
            end)
            Client.method(box, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
            r.cds[slot] = cd
        end
        Client.method(frame, "SetScript", "OnEnter", function(self)
            local title, lines = RaidTools.row_tip(r.check)
            if title then tooltip(api, self, title, lines, "ANCHOR_RIGHT") end
        end)
        Client.method(frame, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
        rows[i] = r
        return r
    end
    local function draw_row(r, p, narrow)
        r.check = p.check
        Client.method(r.mark, "SetText", p.mark)
        Client.method(r.name, "SetText", p.name)
        -- In a narrow row the cooldown icons stand in the place of this text. The mark and the tooltip have the problem.
        Client.method(r.note, "SetWidth", narrow and 144 or 250)
        Client.method(r.note, "SetText", p.away and muted(p.away) or not p.pct and not (narrow and #p.cds > 0) and (p.problem or p.main_tank and muted("Main tank")) or "")
        Client.method(r.pct, "SetText", p.pct and ((p.low and CODE.fail or "") .. p.pct .. "%" .. (p.low and "|r" or "")) or "")
        Client.method(r.back, p.pct and "Show" or "Hide")
        Client.method(r.fill, p.pct and p.pct > 0 and "Show" or "Hide")
        if p.pct and p.pct > 0 then
            Client.method(r.fill, "SetSize", 2 * p.pct, 8)
            K.set_bg_color(r.fill, unpack(p.low and C.fail or C.info))
        end
        for slot, cd in ipairs(r.cds) do
            local spec = p.cds[slot]
            Client.method(cd.frame, spec and "Show" or "Hide")
            if spec then
                cd.ability, cd.state, cd.left = RaidTools.ABILITY_BY_KEY[spec.key], spec.state, spec.text
                local used = spec.state == "cooldown"
                Client.method(cd.icon, "SetTexture", Client.spell_icon(api, cd.ability.id))
                Client.method(cd.icon, "SetDesaturated", used)
                Client.method(cd.icon, "SetAlpha", used and 0.5 or 1)
                Client.method(cd.time, "SetText", used and muted(#spec.text > 4 and spec.text:match("^%d+") .. "m" or spec.text) or spec.state == "active" and CODE.accent .. spec.text .. "|r" or "")
            end
        end
    end
    return function(groups, y)
        local n = 0
        for g, group in ipairs(groups) do
            local h, cols = head(g), group.cols or 1
            local inner_w = W - 16
            local width = (inner_w - (cols - 1) * K.PAGE.GAP) / cols
            local group_h = RaidTools.people_height({group})
            h.target = group.target
            Client.method(h.frame, "ClearAllPoints")
            Client.method(h.frame, "SetPoint", "TOPLEFT", parent, "TOPLEFT", 0, -y)
            Client.method(h.frame, "SetSize", W, math.max(P.HEAD, group_h - 4))
            Client.method(h.title, "SetText", group.title)
            Client.method(h.right, "ClearAllPoints")
            Client.method(h.right, "SetPoint", "TOPRIGHT", h.frame, "TOPRIGHT", group.target and -22 or -8, -10)
            Client.method(h.right, "SetText", group.right or "")
            Client.method(h.empty, "SetText", group.empty or "")
            if h.caret then Client.method(h.caret, group.target and "Show" or "Hide") end
            Client.method(h.frame, "Show")
            local h_level = Client.method(h.frame, "GetFrameLevel") or 1
            for i, p in ipairs(group.rows) do
                n = n + 1
                local r = row(n)
                Client.method(r.frame, "SetFrameLevel", h_level + 2)
                Client.method(r.frame, "SetSize", width, P.ROW)
                Client.method(r.frame, "ClearAllPoints")
                Client.method(r.frame, "SetPoint", "TOPLEFT", parent, "TOPLEFT", 8 + (i - 1) % cols * (width + K.PAGE.GAP), -y - P.HEAD - math.floor((i - 1) / cols) * P.ROW)
                Client.method(r.name, "SetWidth", cols > 1 and 92 or 110)
                draw_row(r, p, cols > 1)
                Client.method(r.frame, "Show")
            end
            y = y + group_h
        end
        for i = #groups + 1, #heads do Client.method(heads[i].frame, "Hide") end
        for i = n + 1, #rows do Client.method(rows[i].frame, "Hide") end
    end
end

-- Pulls as bars, oldest at the left: a kill is full and green, a wipe shows how far the boss got.
-- spec: {width, height, max, step, label(pull), open(pull)}. The bars get narrower when all of them do not fit.
function RaidTools.create_bars(api, parent, spec)
    local K = kit()
    local bars = {}
    local function bar(i)
        if bars[i] then return bars[i] end
        local button = Client.create_frame(api, "Button", nil, parent)
        local track = Client.safe_color_texture(button, "BACKGROUND", unpack(C.head))
        Client.method(track, "SetPoint", "TOPLEFT", button, "TOPLEFT", 0, 0)
        local fill = Client.safe_color_texture(button, "ARTWORK", unpack(C.ok))
        Client.method(fill, "SetPoint", "BOTTOMLEFT", track, "BOTTOMLEFT", 0, 0)
        local hover = Client.safe_color_texture(button, "HIGHLIGHT", unpack(C.rowHover))
        Client.method(hover, "SetAllPoints", track)
        local label = K.make_font(api, button, "GameFontDisableSmall", "CENTER")
        Client.method(label, "SetPoint", "TOP", track, "BOTTOM", 0, -4)
        local b = {button = button, track = track, fill = fill, label = label}
        Client.method(button, "SetScript", "OnClick", function() Client.hide_item_tooltip(api); spec.open(b.pull) end)
        Client.method(button, "SetScript", "OnEnter", function(self)
            local p = b.pull
            local death = p.first_death
            tooltip(api, self, "#" .. p.number .. " " .. RaidTools.plain_text(p.boss), {RaidTools.pull_row_parts(p).word
                .. (p.duration and SEP .. RaidTools.clock(p.duration) or ""), death and ("First death: " .. death.name .. SEP .. RaidTools.clock(death.secs)) or nil})
        end)
        Client.method(button, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
        bars[i] = b
        return b
    end
    return function(pulls, x, y)
        local n = math.min(#pulls, spec.max)
        local step = math.min(spec.step, math.floor(spec.width / math.max(1, n)))
        for i = 1, math.max(n, #bars) do
            local p = i <= n and pulls[#pulls - n + i] or nil
            local b = p and bar(i) or bars[i]
            b.pull = p
            Client.method(b.button, p and "Show" or "Hide")
            if p then
                local kill = p.result == "kill"
                local taken = kill and 1 or (100 - (tonumber(p.boss_pct) or 100)) / 100
                Client.method(b.button, "ClearAllPoints")
                Client.method(b.button, "SetPoint", "TOPLEFT", parent, "TOPLEFT", x + (i - 1) * step, -y)
                Client.method(b.button, "SetSize", step, spec.height + 18)
                Client.method(b.track, "SetSize", step - 5, spec.height)
                Client.method(b.fill, "SetSize", step - 5, math.max(2, spec.height * taken))
                K.set_bg_color(b.fill, unpack(kill and C.ok or C.warn))
                Client.method(b.label, "SetText", step == spec.step and spec.label(p) or "")
            end
        end
    end
end

function RaidTools.create_pull_bars(api, parent, open)
    local K = kit()
    local W = K.PAGE.COLUMNS[2][1]
    local frame = Client.create_frame(api, "Frame", nil, parent)
    Client.method(frame, "SetSize", W, RaidTools.RAID_CARD_H)
    K.make_well(frame)
    local title = K.make_font(api, frame, "GameFontNormal", "LEFT")
    Client.method(title, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 8, -8)
    Client.method(title, "SetText", "Pulls")
    Client.safe_text_color(title, unpack(C.ink))
    local draw = RaidTools.create_bars(api, frame, {width = W - 16, height = 62, max = 12, step = 23, open = function() open("recap") end,
        label = function(p) return tostring(p.number) end})
    return function(pulls, y)
        Client.method(frame, "ClearAllPoints")
        Client.method(frame, "SetPoint", "TOPLEFT", parent, "TOPLEFT", W + K.PAGE.GAP, -y)
        Client.method(frame, #pulls > 0 and "Show" or "Hide")
        draw(pulls, 8, 30)
    end
end

-- Each card on the raid page opens a tab.
-- ctx: overview() gives {view, chips = {{key, label, active}}, counts_text, cards}; pick_view(key); open(tab);
-- card_action(card, action, frame).
local function create_overview(api, parent, ctx)
    local K = kit()
    local panel = Client.create_frame(api, "Frame", nil, parent)
    Client.method(panel, "SetPoint", "TOPLEFT", parent, "TOPLEFT", K.PAGE.X, -K.PAGE.TOP)
    Client.method(panel, "SetPoint", "BOTTOMRIGHT", parent, "BOTTOMRIGHT", -16, K.PAGE.BOTTOM)
    Client.method(panel, "SetFrameLevel", (Client.method(parent, "GetFrameLevel") or 1) + 2)
    local view = {panel = panel}
    local counts = K.make_font(api, panel, "GameFontHighlightSmall", "RIGHT")
    Client.method(counts, "SetPoint", "RIGHT", panel, "TOPRIGHT", -K.PAGE.HEAD_RIGHT, K.PAGE.TOP - K.PAGE.HEAD_MID)
    Client.method(counts, "SetWidth", 260)
    view.counts = counts
    view.pool = create_card_pool(api, panel, 4, {open = ctx.open, action = ctx.card_action}, view)
    view.draw_roster = RaidTools.create_roster(api, panel)
    view.draw_pulls = RaidTools.create_pull_bars(api, panel, function(tab) ctx.open(tab) end)
    view.draw_people = RaidTools.create_people(api, panel, function(tab) ctx.open(tab) end)
    local gear = Client.create_frame(api, "Frame", nil, panel)
    Client.method(gear, "SetSize", K.PAGE.W, K.PAGE.LIST_ROW_H)
    K.make_well(gear)
    local gear_title = K.make_font(api, gear, "GameFontNormal", "LEFT")
    Client.method(gear_title, "SetPoint", "TOPLEFT", gear, "TOPLEFT", 8, -8)
    Client.method(gear_title, "SetText", "Gear to fix")
    Client.safe_text_color(gear_title, unpack(C.ink))
    view.gear_tiles = RaidTools.create_gear_tiles(api, gear, RaidTools.PEOPLE.HEAD - 6, 8)

    -- First raid checklist shown at the top of Overview -> Me until Dismiss (reopenable from Guide).
    local welcome_box = Client.create_frame(api, "Frame", nil, panel)
    Client.method(welcome_box, "SetSize", K.PAGE.W, 96)
    Client.method(welcome_box, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -K.PAGE.BODY)
    K.make_panel_surface(welcome_box)
    local welcome_title = K.make_font(api, welcome_box, "GameFontNormal", "LEFT")
    Client.apply_font(welcome_title, K.tokens.type.section)
    Client.method(welcome_title, "SetPoint", "TOPLEFT", welcome_box, "TOPLEFT", 12, -8)
    Client.method(welcome_title, "SetWidth", 220)
    Client.method(welcome_title, "SetText", "First raid checklist")
    Client.safe_text_color(welcome_title, unpack(C.ink))
    local welcome_dismiss = K.make_flat_button(api, welcome_box, 48, 20, "Dismiss", function()
        if ctx.welcome_action then ctx.welcome_action("dismiss") end
    end, "RIGHT")
    local dismiss_w = Client.method(welcome_dismiss.label, "GetUnboundedStringWidth")
        or Client.method(welcome_dismiss.label, "GetStringWidth")
    if type(dismiss_w) ~= "number" or dismiss_w <= 0 then dismiss_w = #"Dismiss" * 6 end
    Client.method(welcome_dismiss.button, "SetWidth", math.ceil(dismiss_w) + 4)
    Client.method(welcome_dismiss.button, "SetPoint", "TOPRIGHT", welcome_box, "TOPRIGHT", -12, -4)
    local welcome_steps = {}
    local step_defs = {
        {label = "1. Link Tiger app", action = nil},
        {label = "2. Share crafts", btn = "Professions", action = "open_crafts"},
        {label = "3. Check boss assignment", btn = "Strategy", action = "open_strategy"},
        {label = "4. Try a loot claim", btn = "Demo", action = "demo_raider"},
    }
    for i, def in ipairs(step_defs) do
        local col = (i - 1) % 2
        local row_i = math.floor((i - 1) / 2)
        local sx = 12 + col * 276
        local sy = 34 + row_i * 32
        local lbl = K.make_font(api, welcome_box, "GameFontHighlightSmall", "LEFT")
        Client.method(lbl, "SetPoint", "TOPLEFT", welcome_box, "TOPLEFT", sx, -(sy + 2))
        Client.method(lbl, "SetWidth", 172)
        Client.method(lbl, "SetText", def.label)
        Client.safe_text_color(lbl, unpack(C.dim))
        local btn
        if def.btn then
            btn = K.make_button(api, welcome_box, 86, K.PAGE.ACTION_H, def.btn, nil, function()
                if ctx.welcome_action then ctx.welcome_action(def.action) end
            end)
            Client.method(btn.button, "SetPoint", "TOPLEFT", welcome_box, "TOPLEFT", sx + 178, -(sy - 5))
        end
        welcome_steps[i] = {label = lbl, btn = btn}
    end
    Client.method(welcome_box, "Hide")
    view.welcome_box = welcome_box
    view.welcome_dismiss = welcome_dismiss

    function view:render()
        local d = ctx.overview()
        Client.method(counts, "SetText", d.counts_text or "")
        view.view = d.view
        local parts, bottom = d.parts, nil
        local show_welcome = parts.welcome ~= nil
        Client.method(welcome_box, show_welcome and "Show" or "Hide")
        if show_welcome then
            Client.method(welcome_box, "ClearAllPoints")
            Client.method(welcome_box, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -parts.welcome.y)
            local linked = d.welcome and d.welcome.linked == true
            Client.method(welcome_steps[1].label, "SetText", linked and "1. Tiger app linked" or "1. Link Tiger app")
            Client.safe_text_color(welcome_steps[1].label, unpack(linked and C.ok or C.warn))
        end
        if d.view == "raid" then
            local h, boss, ready, pull = RaidTools.RAID_CARD_H, d.cards[1], d.cards[2], d.cards[3]
            local top = math.max(RaidTools.card_height(boss), RaidTools.card_height(ready))
            local W = K.PAGE.COLUMNS[2][1]
            boss.rect = {x = 0, y = K.PAGE.BODY, w = W, h = top}
            ready.rect = {x = W + K.PAGE.GAP, y = K.PAGE.BODY, w = W, h = top}
            bottom = view.draw_roster(d.roster or {}, K.PAGE.BODY + top + K.PAGE.GAP)
            pull.rect = {x = 0, y = bottom, w = W, h = h}
        else
            view.draw_roster({}, 0)
        end
        view.draw_pulls((bottom or parts.pulls) and d.pulls or {}, bottom or parts.pulls or 0)
        view.draw_people(parts.groups or {}, parts.people or 0)
        Client.method(gear, parts.gear and "Show" or "Hide")
        if parts.gear then
            Client.method(gear, "ClearAllPoints")
            Client.method(gear, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -parts.gear.y)
            local shown_tiles = math.min(#(d.gear or {}), parts.gear.tiles or 0)
            local tile_rows = math.ceil(shown_tiles / 2)
            Client.method(gear, "SetHeight", math.max(K.PAGE.LIST_ROW_H, RaidTools.PEOPLE.HEAD - 6 + tile_rows * 54 + 8))
            view.gear_tiles:render(d.gear, parts.gear.tiles)
        end
        view.pool:render(d.cards, K.PAGE.BODY)
    end
    Client.method(panel, "Hide")
    return view
end

-- Both lead views use the same filters, totals and rows.
function RaidTools.check_columns(rules, resolve)
    resolve = resolve or RaidTools.rule_icon
    local cols = {{key = "name", label = "Player", w = 116}, {key = "reply", label = "Reply", w = 68}}
    local hidden, index = {}, 0
    local function add_rules(kind, names)
        for i, name in ipairs(names or {}) do
            index = index + 1
            local col = {key = kind:sub(1, 1) .. i, rule = name, label = name, w = 24,
                kind = kind, index = i, item_index = index, icon = resolve(kind, name)}
            if index <= 13 then cols[#cols + 1] = col else hidden[#hidden + 1] = col end
        end
    end
    add_rules("buff", rules.buffs)
    add_rules("cons", rules.consumables)
    for _, spec in ipairs({{"fl", "Flask", 36}, {"elixirs", "Elixirs", 36}, {"fd", "Food", 36}, {"wpn", "Weapon buff", 54}}) do
        cols[#cols + 1] = {key = spec[1], label = spec[2], w = spec[3], icon = resolve("cons", spec[2])}
    end
    cols[#cols + 1] = {key = "dur", label = "Durability", w = 68}
    for i, res in ipairs(rules.resistances or {}) do
        if i > 2 then break end
        local school = res.school:sub(1, 1):upper() .. res.school:sub(2)
        cols[#cols + 1] = {key = "resist" .. i, index = i, w = 48, short = school, label = school .. " resistance"}
    end
    cols[#cols + 1] = {key = "addon", label = "Addon", w = 60}
    if #hidden > 0 then cols[#cols + 1] = {key = "more", label = "More rules", hidden = hidden, w = 24} end
    return cols
end

function RaidTools.check_value(row, col, answer)
    local key, kit = col.key, row.kit
    if key == "name" then return row.colored_name or row.name end
    if key == "reply" then
        if answer == "Ready" then return "" end
        if answer == "Not ready" then return "No" end
        if answer and answer ~= "" then return answer end
        if row.shown_state == "none" or row.state == "none" then return row.offline and "Offline" or "No answer" end
        return row.shown_state == "fix" and "Not ready" or "Ready"
    end
    if key == "addon" then
        local version = row.addon and row.addon.version or kit and kit.version
        return version and version ~= Client.ADDON_VERSION and version or ""
    end
    if row.state == "none" then return "" end
    if key == "dur" then return row.dur_pct and row.dur_pct .. "%" or row.dur or "" end
    if col.kind then
        local ok = row.items and row.items[col.item_index]
        return ok == nil and "?" or "", ok == false
    end
    if col.hidden then
        local n = 0
        for _, other in ipairs(col.hidden) do
            if row.items and row.items[other.item_index] == false then n = n + 1 end
        end
        return tostring(n)
    end
    if col.index then
        local cell = row.res and row.res[col.index]
        return cell and tostring(cell.value or cell.text) or ""
    end
    if not kit then return "" end
    if key == "elixirs" then return tostring(kit.elixirs or 0) end
    if key == "wpn" then
        local min = weapon_minutes(kit)
        if min == 0 then return "<1m" end
        return min and RaidTools.clock(min * 60) or "--"
    end
    if key == "fl" then return kit.flask == nil and "?" or "", kit.flask == false end
    if key == "fd" then return kit.food == nil and "?" or "", kit.food == false end
    return ""
end

-- The rules of a check with no boss: durability only.
function RaidTools.durability_only(rules)
    return rules and rules.base and #(rules.buffs or {}) == 0 and #(rules.consumables or {}) == 0 and #(rules.resistances or {}) == 0
end

function RaidTools.durability_anvil(pct, drop)
    return string.format("|TInterface\\AddOns\\TigerQuartermaster\\Media\\blacksmithing:14:14:0:%d:64:64:0:64:0:64:255:154:140|t %s", drop, pct)
end

-- Replace "Durability 42%" lines with the red anvil icon in floating Ready/Pull check popups.
function RaidTools.popup_problem_text(text, drop)
    local d = type(drop) == "number" and drop or Client.icon_drop(drop, 2.5)
    local out = {}
    for line in tostring(text or ""):gmatch("[^\n]+") do
        local pct = line:match("^Durability (%d+%%)$")
        out[#out + 1] = pct and RaidTools.durability_anvil(pct, d) or line
    end
    return table.concat(out, "\n")
end

-- The problems of a player on one line: an icon for each missing buff and consumable, then the rest.
-- Low durability is an anvil in the fail color and its value. The row tooltip has the words.
function RaidTools.problem_line(entry, rules, resolve, drop)
    local d = type(drop) == "number" and drop or Client.icon_drop(drop, 2.5)
    local kinds, icons, words = {}, {}, {}
    for _, name in ipairs(rules.buffs or {}) do kinds[name] = "buff" end
    for _, name in ipairs(rules.consumables or {}) do kinds[name] = "cons" end
    if entry.answer ~= "" and entry.answer ~= "Ready" then words[1] = entry.answer end
    for line in entry.text:gmatch("[^\n]+") do
        local icon = kinds[line] and (resolve or RaidTools.rule_icon)(kinds[line], line)
        local pct = line:match("^Durability (%d+%%)$")
        if icon then
            icons[#icons + 1] = "|T" .. icon .. ":16:16:0:" .. d .. ":64:64:5:59:5:59|t"
        elseif pct then
            words[#words + 1] = RaidTools.durability_anvil(pct, d)
        else
            words[#words + 1] = line
        end
    end
    return table.concat(icons, " ") .. (#icons > 0 and #words > 0 and SEP or "") .. table.concat(words, SEP)
end

local function problem_rows(api, frame, width, top, detail, redraw, ctx)
    local K = kit()
    local pad = detail and 8 or 12
    local view = {frame = frame, rows = {}, buttons = {}, filter = "problems", scroll = 0}
    local well
    if detail then
        well = Client.create_frame(api, "Frame", nil, frame)
        Client.method(well, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 0, -32)
        Client.method(well, "SetSize", width, K.PAGE.BOX_END - 64)
        K.make_well(well)
        view.well = well
    end
    local body = Client.create_frame(api, "Frame", nil, frame)
    Client.method(body, "SetAllPoints", frame)
    if well then Client.method(body, "SetFrameLevel", (Client.method(well, "GetFrameLevel") or 1) + 2) end
    local counts = K.make_font(api, body, "GameFontHighlightSmall", "LEFT")
    -- The hub has the counts between the boss and the filters, on one row.
    Client.method(counts, "SetPoint", "TOPLEFT", frame, "TOPLEFT", detail and 186 or pad, detail and -9 or -top - 7)
    local note = K.make_font(api, body, "GameFontDisableSmall", "LEFT")
    Client.method(note, "SetPoint", "LEFT", counts, "RIGHT", 16, 0)
    local range = K.make_font(api, body, "GameFontDisableSmall", "RIGHT")
    Client.method(range, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -12, -top - 7)
    local start = detail and 40 or top + 30
    local bar = K.make_scrollbar(api, body, start, 400)
    local right = detail and 0 or 58
    for _, label in ipairs({"All", "Problems"}) do
        local key = label:lower()
        local function pick()
            view.filter, view.scroll, view.order = key, 0, nil
            redraw()
        end
        local button
        if detail then
            button = K.add_hover(K.make_button(api, frame, key == "all" and 40 or 70, 24, label, "GameFontHighlightSmall", pick))
        else button = K.make_view_tab(api, frame, label, pick) end
        Client.method(button.button, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -right, detail and -4 or -6)
        view.buttons[key] = button
        right = right + (Client.method(button.button, "GetWidth") or 80) + (detail and 4 or 0)
    end
    view.filter_btn = view.buttons.problems
    function view:select(check, visible)
        if self.check ~= check then
            self.filter, self.scroll, self.order, self.check = "problems", 0, nil, check
            self.page, self.sort = 1, nil
        end
        if self.filter == "detail" then self.filter = "all" end
        Client.method(body, "Show")
        if detail then
            Client.method(self.buttons.all.button, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", 0, -4)
            Client.method(self.buttons.problems.button, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -44, -4)
        end
        for key, btn in pairs(self.buttons) do
            Client.method(btn.button, visible and "Show" or "Hide")
            K.style_choice_button(btn, detail and "tab" or "segment", key == self.filter)
        end
    end
    local function wheel(_, delta)
        if delta < 0 and view.at_end then return end
        view.scroll = math.max(0, view.scroll + (delta > 0 and -1 or 1))
        redraw()
    end
    if not detail then
        Client.method(frame, "EnableMouseWheel", true)
        Client.method(frame, "SetScript", "OnMouseWheel", wheel)
    end
    local function make_row()
        local zone = Client.create_frame(api, "Frame", nil, body)
        Client.method(zone, "SetWidth", width - 24)
        Client.method(zone, "EnableMouse", true)
        Client.method(zone, "EnableMouseWheel", true)
        Client.method(zone, "SetScript", "OnMouseWheel", wheel)
        local row = {frame = zone}
        local split = detail and 160 or 142
        for _, key in ipairs({"name", "answer", "needs"}) do
            local fs = K.make_font(api, zone, key == "answer" and "GameFontDisableSmall" or detail and "GameFontHighlightSmall" or "GameFontHighlight", "LEFT")
            Client.method(fs, "SetWidth", key == "needs" and width - 24 - split or split - 8)
            Client.method(fs, "SetWordWrap", true)
            if key == "answer" then Client.method(fs, "SetPoint", "TOPLEFT", row.name, "BOTTOMLEFT", 0, -2)
            else Client.method(fs, "SetPoint", "TOPLEFT", zone, "TOPLEFT", key == "needs" and split or 0, -5) end
            row[key] = fs
        end
        function row:show_tip()
            local name, lines = RaidTools.row_tip(self.data, self.warnings)
            if name then tooltip(api, zone, name, lines, "ANCHOR_RIGHT") end
        end
        Client.method(zone, "SetScript", "OnEnter", function()
            view.hover = row
            row:show_tip()
        end)
        Client.method(zone, "SetScript", "OnLeave", function()
            view.hover = nil
            Client.hide_item_tooltip(api)
        end)
        view.rows[#view.rows + 1] = row
        return row
    end
    view.headers = {}
    local function pager(text, delta, x)
        local btn = K.make_button(api, body, detail and 24 or 74, 24, text, nil, function()
            view.page = view.page + delta
            redraw()
        end)
        Client.method(btn.button, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", x, detail and -4 or -top)
        return btn.button
    end
    -- The pages of a wide table. In the hub the buttons stand left of the two filters.
    local prev, next_page = pager(detail and "<" or "Previous", -1, detail and -148 or -92), pager(detail and ">" or "Next", 1, detail and -120 or -14)
    function view:columns(check, available, y)
        local rules = check.rules or {}
        local specs = RaidTools.check_columns(rules, ctx and ctx.rule_icon)
        -- Keep a crisp horizontal header when all labels fit; rotate only narrow iconless rules.
        local head_h = detail and 22 or 28
        if not detail then
            for _, col in ipairs(specs) do
                if not col.icon and (#col.label * 6 + 8) > col.w then
                    head_h = math.max(head_h, #col.label > 10 and 128 or 72)
                end
            end
        end
        local summary = RaidTools.check_summary(rules, check.rows, ctx and ctx.members and ctx.members(), ctx and ctx.specs and ctx.specs())
        local page, x = 1, 0
        for i, col in ipairs(specs) do
            local h = self.headers[i]
            if not h then
                h = K.make_column_header(api, body)
                self.headers[i] = h
                function h:show_help()
                    local title, lines = RaidTools.header_tip(self.col, self.summary, self.rules)
                    tooltip(api, self.button, title or self.col.label, lines, "ANCHOR_BOTTOM")
                end
            end
            h.col, h.summary, h.rules = col, summary, rules
            local function sort()
                if col.hidden then return end
                self.sort = {key = col.key, desc = self.sort and self.sort.key == col.key and not self.sort.desc or false}
                self.scroll, self.order = 0, nil
                redraw()
            end
            col.w = h:bind({owner = check, id = col.key, revision = col.label, text = detail and col.short or col.label, icon = col.icon,
                width = col.w, height = head_h, action = sort, selected = self.sort and self.sort.key == col.key})
            if i > 3 and x + col.w > available then page, x = page + 1, specs[2].x + specs[2].w end
            col.x, col.page = x, i > 2 and page or 0
            x = x + col.w
        end
        self.page, self.pages = math.max(1, math.min(self.page or 1, page)), page
        Client.method(prev, self.page > 1 and "Show" or "Hide")
        Client.method(next_page, self.page < page and "Show" or "Hide")
        local visible = {}
        for i, h in ipairs(self.headers) do
            local col = specs[i]
            if col and (col.page == 0 or col.page == self.page) then
                visible[#visible + 1] = col
                Client.method(h.button, "ClearAllPoints")
                Client.method(h.button, "SetPoint", "TOPLEFT", frame, "TOPLEFT", (detail and 8 or 12) + col.x, -y)
            else h:release() end
        end
        return visible, head_h
    end

    function view:draw(check, now_t, limit)
        local grid = self.filter ~= "problems" and not check.game_only
        local list = RaidTools.problem_list(check, now_t, self.filter ~= "problems")
        local area = detail and width - 18 or K.tokens.width.all - 24
        -- The window is as wide as its columns.
        local function set_width(w)
            if detail then return end
            if Client.method(frame, "GetWidth") ~= w then
                local screen = Client.method(api.UIParent, "GetWidth") or 1080
                Client.method(frame, "SetScale", math.min(ns.UI.raid_window_scale(api), (screen - 24) / w))
                if ns.UI and ns.UI.refresh_borders then ns.UI.refresh_borders() end
                Client.method(frame, "SetWidth", w)
            end
        end
        local rules = check.rules or {}
        local offset = detail and 40 or top + 24
        local columns, head_h
        if grid then
            columns, head_h = self:columns(check, area, offset)
            local last = columns[#columns]
            if not detail then area = math.max(width - 24, last.x + last.w + 16) end
            set_width(area + 24)
            offset = offset + head_h
            if self.sort then
                local key = self.sort.key
                local function value(entry)
                    return RaidTools.check_sort_value(entry.data, key, check.rules)
                        or RaidTools.check_value(entry.data, {key = key}, entry.answer)
                end
                table.sort(list.rows, function(a, b)
                    local x, y = value(a), value(b)
                    if x == y then return a.data.name < b.data.name end
                    if self.sort.desc then return x > y end
                    return x < y
                end)
            end
        else
            set_width(width)
            offset = start
            for _, h in ipairs(self.headers) do h:release() end
            Client.method(prev, "Hide")
            Client.method(next_page, "Hide")
        end
        Client.method(counts, grid and not detail and "Hide" or "Show")
        Client.method(note, grid and "Hide" or "Show")
        Client.method(range, "ClearAllPoints")
        Client.method(range, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", grid and self.pages > 1 and -190 or -12, grid and -top - 10 or -top - 7)
        Client.method(counts, "SetText", list.totals)
        -- In the hub the button already says "Checking".
        Client.method(note, "SetText", detail and list.note ~= "No problems" and "" or list.note)
        -- Hold the order of the names that still match the filter.
        local order = self.order
        if self.hover and order then
            table.sort(list.rows, function(a, b)
                local x, y = order[a.data.name] or 100, order[b.data.name] or 100
                if x == y then return a.data.name < b.data.name end
                return x < y
            end)
        else
            self.order = {}
            for i, entry in ipairs(list.rows) do self.order[entry.data.name] = i end
        end
        local n, used, shown = #list.rows, 0, 0
        local grid_h = detail and 20 or 26
        local fit = grid and math.max(1, math.floor((detail and limit + 48 - offset or math.min(limit, 14 * 26)) / grid_h)) or 1
        self.scroll = math.min(self.scroll, math.max(0, n - fit))
        local row_drop = Client.icon_drop(frame, 2.5)
        local group_icons = icons_for_drop(row_drop).groups
        for i = self.scroll + 1, n do
            if grid and shown == fit then break end
            local entry = list.rows[i]
            local r = entry.data
            local row = self.rows[shown + 1] or make_row()
            row.data, row.warnings = r, entry.warnings
            Client.method(row.name, "SetText", group_icons[entry.group] .. "  " .. (r.colored_name or r.name))
            Client.method(row.answer, "SetText", detail and "" or entry.answer == "Not ready" and FAIL .. entry.answer .. "|r" or entry.answer)
            Client.method(row.needs, "SetText", detail and RaidTools.problem_line(entry, rules, ctx and ctx.rule_icon, row_drop) or RaidTools.popup_problem_text(entry.text, row_drop))
            if entry.group == 1 then Client.safe_text_color(row.needs, unpack(C.fail))
            else Client.safe_text_color(row.needs, unpack(C.ink)) end
            local left = (Client.method(row.name, "GetStringHeight") or 15) + (not detail and entry.answer ~= "" and 16 or 0)
            local height = (detail and 4 or 12) + math.max(left, Client.method(row.needs, "GetStringHeight") or 15 * (detail and 1 or entry.count), 20)
            for _, fs in ipairs({row.name, row.answer, row.needs}) do Client.method(fs, grid and "Hide" or "Show") end
            row.cells = row.cells or {}
            row.missing = row.missing or {}
            for _, mark in pairs(row.missing) do Client.method(mark, "Hide") end
            if grid then
                height = grid_h
                for j, col in ipairs(columns) do
                    local fs = row.cells[j] or K.make_font(api, row.frame, "GameFontHighlightSmall", "CENTER")
                    row.cells[j] = fs
                    Client.method(fs, "ClearAllPoints")
                    Client.method(fs, "SetPoint", "LEFT", row.frame, "LEFT", col.x, K.label_drop(fs))
                    Client.method(fs, "SetWidth", col.w)
                    Client.method(fs, "SetJustifyH", j == 1 and "LEFT" or "CENTER")
                    local value, missing = RaidTools.check_value(r, col, entry.answer)
                    local absent = r.state == "none" and j >= 3
                    if absent and j == 3 then
                        Client.method(fs, "SetWidth", area - col.x)
                        value = "No report"
                    elseif missing then
                        local mark = row.missing[j] or K.make_line(row.frame, "h", 2, K.C.fail, "ARTWORK")
                        row.missing[j] = mark
                        if mark then
                            Client.method(mark, "SetWidth", 10)
                            Client.method(mark, "SetPoint", "CENTER", fs, "CENTER", 0, 0)
                            Client.method(mark, "Show")
                        end
                    end
                    Client.method(fs, "SetText", value)
                    local fail = col.key == "dur" and r.dur_fail or col.key == "reply" and entry.answer == "Not ready"
                    K.paint(fs, (absent or value == "?") and K.C.mut or fail and K.C.fail or col.key == "dur" and r.dur_warn and K.C.warn or K.C.ink)
                    Client.method(fs, absent and j > 3 and "Hide" or "Show")
                end
            elseif shown > 0 and used + height > limit then break end
            for j = (columns and #columns or 0) + 1, #row.cells do Client.method(row.cells[j], "Hide") end
            Client.method(row.frame, "SetWidth", grid and area or width - 24)
            Client.method(row.frame, "ClearAllPoints")
            Client.method(row.frame, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad, -offset - used)
            Client.method(row.frame, "SetHeight", height)
            Client.method(row.frame, "Show")
            if row == self.hover then row:show_tip() end
            used, shown = used + height, shown + 1
        end
        for i = shown + 1, #self.rows do
            self.rows[i].data = nil
            Client.method(self.rows[i].frame, "Hide")
        end
        self.at_end = self.scroll + shown >= n
        K.update_scrollbar(bar, self.scroll, shown, n, offset, used)
        Client.method(range, "SetText", not detail and n > shown and string.format("%d-%d of %d", self.scroll + 1, self.scroll + shown, n) or "")
        return offset + used + 8
    end
    return view
end

-- A small on-screen window with the pull check of the raid. It opens by itself.
local function create_check_popup(api, ctx)
    local K = kit()
    local frame = Client.create_frame(api, "Frame", "TigerQuartermasterPullCheck", api.UIParent)
    if not frame or not K then return nil end
    local POP_W = K.tokens.width.check
    Client.method(frame, "SetSize", POP_W, 60)
    Client.method(frame, "SetScale", ns.UI.raid_window_scale(api))
    K.register(api, frame, "check")
    Client.method(frame, "SetClampedToScreen", true)
    Client.method(frame, "SetMovable", true)
    Client.method(frame, "EnableMouse", true)
    Client.method(frame, "RegisterForDrag", "LeftButton")
    local mover = register_mover(api, frame, "Pull check", "check_popup_frame", ctx.prefs, "TOPRIGHT", -12, -180, ctx.demo)
    apply_saved_point(api, frame, ctx.prefs().check_popup_frame, mover.point, mover.x, mover.y)
    local view
    local title, close = K.make_head(api, frame, "Pull check", function()
        if view.check then view.check.popup_closed = true end
        Client.method(frame, "Hide")
    end, 20, true)
    view = problem_rows(api, frame, POP_W, K.HEAD_H + 4, false, function()
        view:render(view.check, view.last_t)
    end, ctx)
    view.close = close
    K.dismissible(api, frame, function()
        if view.check then view.check.popup_closed = true end
        Client.method(frame, "Hide")
    end, false, function() return not EDIT.on end)
    function view:render(check, now_t)
        if not check or (not EDIT.on and not ctx.is_lead_view()) then Client.method(frame, "Hide") return end
        local opening = self.check ~= check
        local key = check.ready_check and "ready_check_frame" or "check_popup_frame"
        if mover.key ~= key then
            mover.key, mover.label = key, check.ready_check and "Ready check" or "Pull check"
            mover.y = check.ready_check and -12 or -180
            mover.update_icon()
            apply_saved_point(api, frame, ctx.prefs()[key], mover.point, mover.x, mover.y)
        end
        self:select(check, not EDIT.on)
        self.last_t = now_t
        if ctx.prefs().check_popup == false and not EDIT.on then
            Client.method(frame, "Hide")
            return
        end
        -- The check is over: the window shows the result for a few seconds, then closes by itself.
        -- A ready check keeps it open until the game ends that check.
        if not RaidTools.check_waiting(check, now_t) then
            check.close_at = check.close_at or (now_t + RaidTools.POPUP_STAY)
            if now_t >= check.close_at and not EDIT.on and not Client.method(frame, "IsMouseOver") then
                check.popup_closed = true
                Client.method(frame, "Hide")
                return
            end
        end
        Client.method(title, "SetText", check.ready_check and "Ready check" or "Pull check")
        Client.method(close.button, EDIT.on and "Hide" or "Show")
        Client.method(frame, "SetHeight", self:draw(check, now_t, self.filter == "all" and 420 or 400))
        Client.method(frame, "Show")
        if opening then frame.qmRoot.front() end
    end
    Client.method(frame, "Hide")
    return view
end

-- Checks panel in the hub: the lead's table, or the raider's own card.
local function create_checks_panel(api, parent, ctx, actions)
    local K = kit()
    local panel = Client.create_frame(api, "Frame", nil, parent)
    Client.method(panel, "SetPoint", "TOPLEFT", parent, "TOPLEFT", K.PAGE.X, -K.PAGE.TOP)
    Client.method(panel, "SetPoint", "BOTTOMRIGHT", parent, "BOTTOMRIGHT", -16, K.PAGE.BOTTOM)
    Client.method(panel, "SetFrameLevel", (Client.method(parent, "GetFrameLevel") or 1) + 2)
    local view = {panel = panel, scroll = 0, sort = nil, tab = "pull", lead_tab = nil, gear_scroll = 0, addons_scroll = 0, demo_ran = {}}
    local function visible_rows(height, header, row_height)
        return math.floor((height - header) / row_height)
    end
    function view:select_tab(key)
        if key == "pull" or key == "gear" or key == "mine" or key == "addons" then
            view.tab = key
            if ctx.is_lead_view() then view.lead_tab = key end
            view:render()
        end
    end
    -- Run is at the right of the tabs. The boss menu starts the next row, and the filters of the results end it.
    local ACTION_W = 164
    local boss = K.make_button(api, panel, ACTION_W, 24, "", nil, function(self)
        ctx.menu():toggle(self, RaidTools.boss_menu_rows(ctx, actions), 200)
    end)
    Client.method(boss.button, "SetMotionScriptsWhileDisabled", true)
    Client.method(boss.label, "ClearAllPoints")
    Client.method(boss.label, "SetPoint", "LEFT", boss.button, "LEFT", 8, K.label_drop(boss.label, true))
    Client.method(boss.label, "SetWidth", ACTION_W - 34)
    Client.method(boss.label, "SetJustifyH", "LEFT")
    Client.method(boss.label, "SetWordWrap", false)
    local boss_caret = K.make_caret(boss.button, 10)
    if boss_caret then Client.method(boss_caret, "SetPoint", "RIGHT", boss.button, "RIGHT", -7, 0) end
    Client.method(boss.button, "SetScript", "OnEnter", function(self)
        tooltip(api, self, "Boss for the pull check", Client.chat_lockdown(api) and "The game blocks addon messages now."
            or {"Shows the strategy of this boss to the raid. The pull check then uses the rules of this boss.",
                view.boss_base and "Choose a boss for the full check." or nil})
    end)
    Client.method(boss.button, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    local run = K.make_button(api, panel, 128, 24, "Run pull check", nil, function()
        Client.hide_item_tooltip(api)
        actions.run_check({hub = true})
    end)
    Client.method(run.button, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", -K.PAGE.HEAD_RIGHT, K.PAGE.HEAD_ACTION_OFF)
    view.run, view.boss = run, boss
    K.set_primary(run)
    Client.method(run.button, "SetMotionScriptsWhileDisabled", true)
    Client.method(run.button, "SetScript", "OnEnter", function(self)
        if Client.method(self, "IsEnabled") == false then
            local key, why = RaidTools.check_block(ctx.check(), ctx.now(), Client.chat_lockdown(api), ctx.check_old())
            if key and key ~= "running" then tooltip(api, self, "Run pull check", why) end
        end
    end)
    Client.method(run.button, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    local counter = K.make_font(api, panel, "GameFontHighlightSmall", "LEFT")
    Client.method(counter, "SetPoint", "TOPLEFT", panel, "TOPLEFT", ACTION_W + 12, -41)
    Client.method(counter, "SetWidth", 380)

    -- Table
    local box = Client.create_frame(api, "Frame", nil, panel)
    local BOX_TOP = 72
    local BOX_FULL, BOX_COMPACT = K.PAGE.BOX_END - BOX_TOP, 84
    Client.method(box, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -BOX_TOP)
    Client.method(box, "SetSize", K.PAGE.W, BOX_FULL)
    view.box = box
    K.make_well(box)
    view.preview = {}
    local player_heading = K.make_font(api, box, "GameFontDisableSmall", "LEFT")
    Client.method(player_heading, "SetPoint", "TOPLEFT", box, "TOPLEFT", 8, -8)
    Client.method(player_heading, "SetText", "Player")
    local durability_heading = K.make_font(api, box, "GameFontDisableSmall", "RIGHT")
    Client.method(durability_heading, "SetPoint", "TOPRIGHT", box, "TOPRIGHT", -8, -8)
    Client.method(durability_heading, "SetText", "Durability")
    local empty = K.make_font(api, box, "GameFontDisableSmall", "CENTER")
    Client.method(empty, "SetPoint", "CENTER", box, "CENTER", 0, -10)
    Client.method(empty, "SetWidth", 500)
    local footer = K.make_font(api, panel, "GameFontDisableSmall", "LEFT")
    Client.method(footer, "SetWidth", K.PAGE.W - 144)
    Client.method(footer, "SetWordWrap", false)
    -- The time of the last run is its own slot at the right edge of the line.
    local last_run = K.make_font(api, panel, "GameFontDisableSmall", "RIGHT")
    Client.method(last_run, "SetWidth", 136)
    Client.method(last_run, "SetWordWrap", false)
    Client.method(last_run, "SetPoint", "TOPLEFT", footer, "TOPRIGHT", 8, 0)
    -- The hint line sits 8 px above the footer line of the hub; under a compact table it follows the table.
    local function place_footer()
        Client.method(footer, "ClearAllPoints")
        Client.method(footer, "SetPoint", "BOTTOMLEFT", panel, "BOTTOMLEFT", 0, K.PAGE.FOOT)
    end
    place_footer()
    view.footer = footer

    -- The page of a raider: two cards, made by RaidTools.checks_cards.
    local raider = create_card_pool(api, panel, 2, {open = function() end, action = ctx.card_action, line_capacity = CHECK_LINES})
    view.raider = raider

    -- My gear page
    local mine = Client.create_frame(api, "Frame", nil, panel)
    Client.method(mine, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -K.PAGE.BODY)
    Client.method(mine, "SetSize", K.PAGE.W, 370)
    local mine_title = K.make_font(api, mine, "GameFontNormal", "LEFT")
    Client.method(mine_title, "SetPoint", "TOPLEFT", mine, "TOPLEFT", 0, -4)
    Client.method(mine_title, "SetWidth", 400)
    local ilvl = K.make_font(api, mine, "GameFontHighlight", "RIGHT")
    Client.method(ilvl, "SetPoint", "TOPRIGHT", mine, "TOPRIGHT", 0, -4)
    Client.method(ilvl, "SetWidth", 150)
    local mine_tiles = RaidTools.create_gear_tiles(api, mine, 26)

    -- Gear check page (leads): player list on the left, slot detail on the right.
    local gear = Client.create_frame(api, "Frame", nil, panel)
    Client.method(gear, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -K.PAGE.BODY)
    Client.method(gear, "SetSize", K.PAGE.W, 370)
    local gear_summary = K.make_font(api, gear, "GameFontHighlightSmall", "LEFT")
    Client.method(gear_summary, "SetPoint", "TOPLEFT", gear, "TOPLEFT", 0, -4)
    Client.method(gear_summary, "SetWidth", K.PAGE.W)
    local gear_missing = K.make_font(api, gear, "GameFontHighlightSmall", "LEFT")
    Client.method(gear_missing, "SetPoint", "TOPLEFT", gear, "TOPLEFT", 0, -20)
    Client.method(gear_missing, "SetWidth", K.PAGE.W)
    Client.method(gear_missing, "SetWordWrap", false)
    local gear_top, GEAR_ROW = 40, K.PAGE.ROW_H
    local list_box = Client.create_frame(api, "Frame", nil, gear)
    Client.method(list_box, "SetPoint", "TOPLEFT", gear, "TOPLEFT", 0, -gear_top)
    Client.method(list_box, "SetSize", K.PAGE.COLUMNS[1][1], 24 + 17 * GEAR_ROW)
    K.make_well(list_box)
    local list_head = K.make_font(api, list_box, "GameFontDisableSmall", "LEFT")
    Client.method(list_head, "SetPoint", "TOPLEFT", list_box, "TOPLEFT", 8, -4)
    Client.method(list_head, "SetText", "Player")
    Client.method(list_head, "SetWidth", 100)
    Client.method(list_head, "SetWordWrap", false)
    K.paint(list_head, K.C.muted)
    local list_head_flags = K.make_font(api, list_box, "GameFontDisableSmall", "RIGHT")
    Client.method(list_head_flags, "SetPoint", "TOPRIGHT", list_box, "TOPRIGHT", -8, -4)
    Client.method(list_head_flags, "SetWidth", 64)
    Client.method(list_head_flags, "SetText", "Problems")
    K.paint(list_head_flags, K.C.muted)
    local GEAR_FULL = K.PAGE.BOX_END - K.PAGE.BODY - gear_top
    local MAX_GEAR_ROWS = math.floor((GEAR_FULL - 24) / GEAR_ROW)
    local gear_bar = K.make_scrollbar(api, list_box, 24, GEAR_FULL - 24)
    local list_rows = {}
    local function ensure_gear_row(i)
        if list_rows[i] then return list_rows[i] end
        if i > MAX_GEAR_ROWS then return nil end
        local b = K.make_button(api, list_box, K.PAGE.COLUMNS[1][1] - 12, GEAR_ROW, "", "GameFontHighlightSmall", nil)
        K.add_hover(b)
        Client.method(b.button, "SetPoint", "TOPLEFT", list_box, "TOPLEFT", 2, -24 - (i - 1) * GEAR_ROW)
        K.set_border_color(b.border, Client.channels(C.black, 0))
        Client.method(b.label, "ClearAllPoints")
        Client.method(b.label, "SetPoint", "LEFT", b.button, "LEFT", 6, 0)
        Client.method(b.label, "SetWidth", K.PAGE.COLUMNS[1][1] - 56)
        Client.method(b.label, "SetJustifyH", "LEFT")
        local count = K.make_font(api, b.button, "GameFontHighlightSmall", "RIGHT")
        Client.method(count, "SetPoint", "RIGHT", b.button, "RIGHT", -6, 0)
        Client.method(count, "SetWidth", 30)
        b.count = count
        Client.method(b.button, "SetScript", "OnClick", function()
            if b._gear_name then view.gear_pick = b._gear_name; view:render() end
        end)
        list_rows[i] = b
        return b
    end
    Client.method(list_box, "EnableMouseWheel", true)
    Client.method(list_box, "SetScript", "OnMouseWheel", function(_, delta)
        view.gear_scroll = math.max(0, view.gear_scroll + (delta > 0 and -3 or 3)); view:render()
    end)
    local detail_title = K.make_font(api, gear, "GameFontHighlightSmall", "LEFT")
    Client.method(detail_title, "SetPoint", "TOPLEFT", gear, "TOPLEFT", K.PAGE.COLUMNS[1][1] + K.PAGE.GAP + 6, -(gear_top + 4))
    Client.method(detail_title, "SetWidth", K.PAGE.COLUMNS[1][2] - 12)
    local detail_table = create_slot_table(api, gear, K.PAGE.COLUMNS[1][1] + K.PAGE.GAP, gear_top + 20, K.PAGE.COLUMNS[1][2], GEAR_ROW)
    local gear_empty_box = Client.create_frame(api, "Frame", nil, gear)
    Client.method(gear_empty_box, "SetPoint", "TOPLEFT", gear, "TOPLEFT", 0, -24)
    Client.method(gear_empty_box, "SetSize", K.PAGE.W, BOX_COMPACT)
    K.make_well(gear_empty_box)
    for _, h in ipairs({{"Player", 8, 114}, {"Problems", 124, 64}, {"Slot", 192, 62}, {"Item", 254, 139}, {"Level", 393, 30}, {"Enchant", 423, 125}}) do
        local fs = K.make_font(api, gear_empty_box, "GameFontDisableSmall", "LEFT")
        Client.method(fs, "SetPoint", "TOPLEFT", gear_empty_box, "TOPLEFT", h[2], -5)
        Client.method(fs, "SetWidth", h[3])
        Client.method(fs, "SetText", h[1])
        K.paint(fs, K.C.muted)
    end
    local gear_empty = K.make_font(api, gear_empty_box, "GameFontDisableSmall", "CENTER")
    Client.method(gear_empty, "SetPoint", "CENTER", gear_empty_box, "CENTER", 0, -10)
    Client.method(gear_empty, "SetWidth", 500)
    local gear_footer = K.make_font(api, gear, "GameFontDisableSmall", "LEFT")
    Client.method(gear_footer, "SetPoint", "BOTTOMLEFT", panel, "BOTTOMLEFT", 0, K.PAGE.FOOT)
    Client.method(gear_footer, "SetWidth", K.PAGE.W)
    Client.method(gear_footer, "SetText", "Each raider's addon reports items, enchants and durability.")
    view.gear_empty_box = gear_empty_box
    local run_gear = K.make_button(api, panel, 128, 24, "Run gear check", nil, function() actions.run_gear() end)
    Client.method(run_gear.button, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", -K.PAGE.HEAD_RIGHT, K.PAGE.HEAD_ACTION_OFF)
    K.set_primary(run_gear)
    -- Addons page (leads)
    local addons = Client.create_frame(api, "Frame", nil, panel)
    Client.method(addons, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -30)
    Client.method(addons, "SetSize", K.PAGE.W, 370)
    local addons_summary = K.make_font(api, addons, "GameFontHighlightSmall", "LEFT")
    Client.method(addons_summary, "SetPoint", "TOPLEFT", addons, "TOPLEFT", 0, -4)
    Client.method(addons_summary, "SetWidth", K.PAGE.W)
    local ADDONS_FULL = K.PAGE.BOX_END - 30 - 24
    local addons_box = Client.create_frame(api, "Frame", nil, addons)
    Client.method(addons_box, "SetPoint", "TOPLEFT", addons, "TOPLEFT", 0, -24)
    Client.method(addons_box, "SetSize", K.PAGE.W, ADDONS_FULL)
    view.addons_box = addons_box
    K.make_well(addons_box)
    local ahdr = Client.safe_color_texture(addons_box, "BORDER", unpack(C.rail))
    Client.method(ahdr, "SetPoint", "TOPLEFT", addons_box, "TOPLEFT", 1, -1)
    Client.method(ahdr, "SetSize", K.PAGE.W - 2, 20)
    local acols = {{"", 22}, {"Player", 200}, {"Tiger Team", 90}, {"Strategy", 90}, {"Tools turned off", K.PAGE.W - 418}}
    local ax = 8
    for _, c in ipairs(acols) do
        local fs = K.make_font(api, addons_box, "GameFontDisableSmall", "LEFT")
        Client.method(fs, "SetPoint", "TOPLEFT", addons_box, "TOPLEFT", ax, -5)
        Client.method(fs, "SetWidth", c[2])
        Client.method(fs, "SetText", c[1])
        c.x = ax
        ax = ax + c[2]
    end
    local addons_empty = K.make_font(api, addons_box, "GameFontDisableSmall", "CENTER")
    Client.method(addons_empty, "SetPoint", "CENTER", addons_box, "CENTER", 0, -10)
    Client.method(addons_empty, "SetWidth", 500)
    local addons_footer = K.make_font(api, addons, "GameFontDisableSmall", "LEFT")
    Client.method(addons_footer, "SetPoint", "BOTTOMLEFT", panel, "BOTTOMLEFT", 0, K.PAGE.FOOT)
    Client.method(addons_footer, "SetWidth", K.PAGE.W)
    Client.method(addons_footer, "SetText", "Each raider's addon reports its version, strategy and tools turned off.")
    local MAX_ADDON_ROWS = math.floor((ADDONS_FULL - 22) / 20)
    local addons_bar = K.make_scrollbar(api, addons_box, 22, ADDONS_FULL - 22)
    local addon_rows = {}
    local function ensure_addon_row(i)
        if addon_rows[i] then return addon_rows[i] end
        if i > MAX_ADDON_ROWS then return nil end
        local row = Client.create_frame(api, "Frame", nil, addons_box)
        Client.method(row, "SetSize", K.PAGE.W - 12, 20)
        Client.method(row, "SetPoint", "TOPLEFT", addons_box, "TOPLEFT", 2, -22 - (i - 1) * 20)
        local stripe = Client.safe_color_texture(row, "BACKGROUND", Client.channels(C.white, i % 2 == 0 and 0.025 or 0))
        Client.method(stripe, "SetAllPoints", row)
        local cells = {}
        for c, spec in ipairs(acols) do
            local fs = K.make_font(api, row, "GameFontHighlightSmall", "LEFT")
            Client.method(fs, "SetPoint", "LEFT", row, "LEFT", spec.x - 2, 0)
            Client.method(fs, "SetWidth", spec[2] - 4)
            Client.method(fs, "SetWordWrap", false)
            cells[c] = fs
        end
        addon_rows[i] = {frame = row, cells = cells}
        return addon_rows[i]
    end
    Client.method(addons_box, "EnableMouseWheel", true)
    Client.method(addons_box, "SetScript", "OnMouseWheel", function(_, delta)
        view.addons_scroll = math.max(0, view.addons_scroll + (delta > 0 and -3 or 3)); view:render()
    end)
    local run_addons = K.make_button(api, panel, 128, 24, "Check again", nil, function() actions.run_addons() end)
    Client.method(run_addons.button, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", -K.PAGE.HEAD_RIGHT, K.PAGE.HEAD_ACTION_OFF)
    K.set_primary(run_addons)

    local function render_addons()
        local ic = icons_for_drop(Client.icon_drop(panel, 2.5))
        local a = ctx.addon_check()
        local now_t = ctx.now()
        local waiting = a and now_t < a.ends
        Client.method(run_addons.label, "SetText", waiting and ("Checking... " .. math.max(1, math.ceil(a.ends - now_t)) .. " s") or (a and "Check again" or "Run addon check"))
        Client.method(run_addons.button, (Client.chat_lockdown(api) or waiting) and "Disable" or "Enable")
        local fit = visible_rows(ADDONS_FULL, 22, 20)
        Client.method(addons_box, "SetHeight", a and (22 + fit * 20) or BOX_COMPACT)
        if not a then
            Client.method(addons_summary, "SetText", "")
            Client.method(addons_empty, "SetText", "Run an addon check to see versions and modules.")
            Client.method(addons_empty, "Show")
            Client.method(addons_footer, "Show")
            K.update_scrollbar(addons_bar, 0, 0, 0, 22, 0)
            for _, row in ipairs(addon_rows) do Client.method(row.frame, "Hide") end
            return
        end
        Client.method(addons_empty, "Hide")
        Client.method(addons_footer, "Hide")
        local list = a.rows or {}
        local newest, current, old_n, none = nil, 0, 0, 0
        for _, r in ipairs(list) do if r.version and (not newest or RaidTools.version_less(newest, r.version)) then newest = r.version end end
        for _, r in ipairs(list) do
            if not r.version then none = none + 1
            elseif RaidTools.version_less(r.version, newest) then old_n = old_n + 1 else current = current + 1 end
        end
        table.sort(list, function(x, y)
            local rx = RaidTools.addon_row_status(x, newest, waiting).rank
            local ry = RaidTools.addon_row_status(y, newest, waiting).rank
            if rx ~= ry then return rx < ry end
            return x.name < y.name
        end)
        local ver = newest or Client.ADDON_VERSION
        Client.method(addons_summary, "SetText", #list .. " in the raid" .. SEP
            .. (current > 0 and CODE.ok or CODE.mut) .. current .. " on " .. ver .. "|r" .. SEP
            .. (old_n > 0 and CODE.warn or "") .. old_n .. " old" .. (old_n > 0 and "|r" or "") .. SEP
            .. ((not waiting and none > 0) and (CODE.fail .. none .. " no answer|r") or (none .. " no answer")))
        view.addons_scroll = math.min(view.addons_scroll, math.max(0, #list - fit))
        local show_addons = math.min(fit, MAX_ADDON_ROWS, math.max(0, #list - view.addons_scroll))
        K.update_scrollbar(addons_bar, view.addons_scroll, fit, #list, 22, fit * 20)
        for i = 1, math.max(show_addons, #addon_rows) do
            local r = i <= show_addons and list[i + view.addons_scroll] or nil
            local row = r and ensure_addon_row(i) or addon_rows[i]
            if row then
                if r then
                    local st = RaidTools.addon_row_status(r, newest, waiting)
                    Client.method(row.cells[1], "SetText", ic.addon[st.icon] or ic.none)
                    Client.method(row.cells[2], "SetText", r.version and (r.colored_name or r.name) or (CODE.mut .. K.player_name(r.name) .. "|r"))
                    Client.method(row.cells[3], "SetText", r.version and (st.old and (CODE.warn .. r.version .. "|r") or r.version) or "")
                    Client.method(row.cells[4], "SetText", st.strategy_text)
                    Client.method(row.cells[5], "SetText", r.off_text or "")
                    Client.method(row.frame, "Show")
                else
                    Client.method(row.frame, "Hide")
                end
            end
        end
    end

    local function render_mine()
        local ic = icons_for_drop(Client.icon_drop(panel, 2.5))
        local rows, summary = ctx.own_gear()
        local fix_n, look_n = summary.fix, summary.look
        Client.method(mine_title, "SetText", fix_n + look_n == 0 and (ic.ready .. "  Your gear is ready.")
            or (ic.flag.fix .. " " .. count_text(fix_n, "problem", "problems") .. SEP .. ic.flag.look .. " " .. count_text(look_n, "warning", "warnings")))
        local level = RaidTools.item_level(rows)
        Client.method(ilvl, "SetText", level and fact("Item level", level) or "")
        mine_tiles:render(rows)
    end

    local function render_gear()
        local ic = icons_for_drop(Client.icon_drop(panel, 2.5))
        local g = ctx.gear()
        local now_t = ctx.now()
        local waiting = g and now_t < g.ends
        Client.method(run_gear.label, "SetText", waiting and ("Checking... " .. math.max(1, math.ceil(g.ends - now_t)) .. " s") or "Run gear check")
        Client.method(run_gear.button, (Client.chat_lockdown(api) or waiting) and "Disable" or "Enable")
        if not g then
            Client.method(gear_empty, "SetText", "Run a gear check to see equipment and enchants.")
            Client.method(gear_empty_box, "Show")
            Client.method(gear_footer, "Show")
            for _, part in ipairs({list_box, detail_table.box, detail_title}) do Client.method(part, "Hide") end
            Client.method(gear_summary, "SetText", "")
            Client.method(gear_missing, "SetText", "")
            return
        end
        Client.method(gear_empty_box, "Hide")
        Client.method(gear_footer, "Hide")
        Client.method(list_box, "Show"); Client.method(detail_table.box, "Show")
        local list = ctx.gear_rows()
        local answered, flagged, levels, ln = 0, 0, 0, 0
        local missing = {}
        for _, r in ipairs(list) do
            if r.answered then
                answered = answered + 1
                if r.fix > 0 then flagged = flagged + 1 end
                if r.ilvl then levels, ln = levels + r.ilvl, ln + 1 end
                for slot, n in pairs(r.summary.missing) do missing[slot] = (missing[slot] or 0) + n end
            end
        end
        Client.method(gear_summary, "SetText", answered .. " of " .. #list .. " answered" .. SEP .. flagged .. " with gear problems"
            .. (ln > 0 and (SEP .. "Raid average item level " .. (math.floor(levels / ln * 10 + 0.5) / 10)) or ""))
        local parts = {}
        for slot, n in pairs(missing) do parts[#parts + 1] = {slot = slot, n = n} end
        table.sort(parts, function(a, b) if a.n ~= b.n then return a.n > b.n end return a.slot < b.slot end)
        local words = {}
        for _, p in ipairs(parts) do words[#words + 1] = p.slot .. " " .. p.n end
        Client.method(gear_missing, "SetText", #words > 0 and (CODE.fail .. "Missing enchants:|r  " .. table.concat(words, SEP))
            or (ic.ready .. "  No missing enchants."))
        local fit = visible_rows(GEAR_FULL, 24, GEAR_ROW)
        Client.method(list_box, "SetHeight", 24 + fit * GEAR_ROW)
        Client.method(detail_table.box, "SetHeight", 24 + fit * GEAR_ROW - 20)
        view.gear_scroll = math.min(view.gear_scroll, math.max(0, #list - fit))
        if not view.gear_pick or not g.by_name[view.gear_pick] then view.gear_pick = list[1] and list[1].name end
        local show_gear = math.min(fit, MAX_GEAR_ROWS, math.max(0, #list - view.gear_scroll))
        K.update_scrollbar(gear_bar, view.gear_scroll, fit, #list, 24, fit * GEAR_ROW)
        for i = 1, math.max(show_gear, #list_rows) do
            local r = i <= show_gear and list[i + view.gear_scroll] or nil
            local b = r and ensure_gear_row(i) or list_rows[i]
            if b then
                if r then
                    local icon = not r.answered and ic.none
                        or (r.fix > 0 and ic.fix) or (r.look > 0 and ic.flag.look) or ic.ready
                    Client.method(b.label, "SetText", icon .. " " .. (r.colored_name or r.name))
                    Client.method(b.count, "SetText", r.answered and tostring(r.fix + r.look) or "--")
                    K.style_menu_item(b, r.name == view.gear_pick, false)
                    b._gear_name = r.name
                    Client.method(b.button, "Show")
                else
                    b._gear_name = nil
                    Client.method(b.button, "Hide")
                end
            end
        end
        local pick = g.by_name[view.gear_pick]
        Client.method(detail_title, "Show")
        if pick and pick.answered then
            detail_table:render(pick.entries)
            Client.method(detail_table.box, "Show")
            local flags = pick.fix + pick.look
            Client.method(detail_title, "SetText", (pick.colored_name or pick.name)
                .. (pick.ilvl and (SEP .. "Item level " .. pick.ilvl) or "")
                .. SEP .. (flags == 0 and CODE.ok .. "No problems|r" or (count_text(pick.fix, "problem", "problems") .. ", " .. count_text(pick.look, "warning", "warnings"))))
        else
            detail_table:render({})
            Client.method(detail_title, "SetText", pick and ((pick.colored_name or pick.name) .. "  " .. CODE.mut .. (waiting and "Waiting..." or "No reply. The player may be offline. Their addon may be disabled or out of date.") .. "|r") or "")
        end
    end

    local RESULTS_Y = 32
    local simple = Client.create_frame(api, "Frame", nil, panel)
    -- The results stand under the row of the boss button.
    Client.method(simple, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -RESULTS_Y)
    Client.method(simple, "SetPoint", "BOTTOMRIGHT", panel, "BOTTOMRIGHT", 0, 0)
    local problems = problem_rows(api, simple, K.PAGE.W, 33, true, function() view:render() end, ctx)
    view.problems = problems
    function view:render()
        local lead = ctx.is_lead_view()
        local shown = {pull = ctx.enabled("pull_check"), gear = lead and ctx.enabled("gear_check"), mine = ctx.enabled("gear_check"),
            addons = lead}
        if lead and view.was_lead == false and not view.lead_tab and shown.pull then
            view.tab = "pull"
        end
        view.was_lead = lead
        if not shown[view.tab] then view.tab = shown.pull and "pull" or "mine" end
        -- The demo starts each check by itself one time, so its page opens with answers.
        if ctx.demo() and lead and view.tab ~= "mine" and not view.demo_ran[view.tab] and not Client.chat_lockdown(api) then
            view.demo_ran[view.tab] = true
            local start = {pull = not ctx.check() and actions.run_check, gear = not ctx.gear() and actions.run_gear,
                addons = not ctx.addon_check() and actions.run_addons}
            if start[view.tab] then start[view.tab]({hub = true}) return end
        end
        Client.method(simple, "Hide")
        local pull_parts = {counter, box, footer, boss.button}
        Client.method(mine, view.tab == "mine" and "Show" or "Hide")
        Client.method(gear, view.tab == "gear" and "Show" or "Hide")
        Client.method(run_gear.button, view.tab == "gear" and "Show" or "Hide")
        Client.method(addons, view.tab == "addons" and "Show" or "Hide")
        Client.method(run_addons.button, view.tab == "addons" and "Show" or "Hide")
        if view.tab ~= "pull" then
            for _, part in ipairs(pull_parts) do Client.method(part, "Hide") end
            Client.method(last_run, "SetText", "") -- the time belongs to the pull check only
            raider:render({}, 0)
            Client.method(run.button, "Hide")
            if view.tab == "mine" then render_mine() elseif view.tab == "addons" then render_addons() else render_gear() end
            return
        end
        Client.method(boss.button, lead and "Show" or "Hide"); Client.method(counter, "Show"); Client.method(footer, "Show")
        local check = ctx.check()
        local rules = check and check.rules or ctx.current_rules()
        local now_t = ctx.now()
        local waiting = check and now_t < check.ends
        if check then RaidTools.update_shown(check, now_t) end
        local blocked = Client.chat_lockdown(api)
        Client.method(boss.button, "ClearAllPoints")
        Client.method(boss.button, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -36)
        local chosen = ctx.current_rules()
        Client.method(boss.label, "SetText", chosen.base and "Choose a boss" or ((chosen.boss or "") .. SEP .. ctx.night_label(chosen.night)))
        K.style_choice_button(boss, "main", false)
        Client.method(boss.button, blocked and "Disable" or "Enable")
        Client.method(boss.button, "SetAlpha", blocked and 0.45 or 1)
        Client.method(run.button, lead and "Show" or "Hide")
        Client.method(run.label, "SetText", waiting and ("Checking... " .. math.max(1, math.ceil(check.ends - now_t)) .. " s") or "Run pull check")
        Client.method(run.button, RaidTools.check_block(check, now_t, blocked, ctx.check_old()) and "Disable" or "Enable")
        Client.method(box, lead and "Show" or "Hide")
        if not lead then
            Client.method(counter, "SetText", "")
            Client.method(empty, "Hide")
            Client.method(footer, "Hide")
            raider:render(ctx.raider_cards(), 30)
            return
        end
        raider:render({}, 0)
        if check and not ctx.check_old() then
            Client.method(simple, "Show")
            problems:select(check, true)
            for _, part in ipairs({box, counter, footer, last_run}) do Client.method(part, "Hide") end
            problems:draw(check, now_t, K.PAGE.BOX_END - RESULTS_Y - 48)
            return
        end
        Client.method(last_run, "Show")
        local col_x, n = 110, 0
        for _, col in ipairs(RaidTools.check_columns(chosen, ctx.rule_icon)) do
            if col.kind then
                n = n + 1
                local h = view.preview[n] or K.make_column_header(api, box)
                view.preview[n] = h
                local w = h:bind({owner = box, id = col.key, revision = col.label, text = col.label,
                    icon = col.icon, width = 32, height = 36})
                Client.method(h.button, "ClearAllPoints")
                Client.method(h.button, "SetPoint", "TOPLEFT", box, "TOPLEFT", col_x, -1)
                col_x = col_x + w
            end
        end
        for i = n + 1, #view.preview do view.preview[i]:release() end
        Client.method(box, "SetHeight", BOX_COMPACT)
        Client.method(empty, "SetPoint", "CENTER", box, "CENTER", 0, -16)
        place_footer(not check)
        if not check then
            Client.method(empty, "SetText", "Run a pull check to see who is ready.")
            Client.method(empty, "Show")
            Client.method(counter, "SetText", chosen.base and RaidTools.checked_text(chosen) or "")
            Client.method(footer, "SetText", "Edit the boss post in #raid-strategies to set the pull check.")
            Client.method(last_run, "SetText", "")
            view.boss_base = chosen.base
        else
            Client.method(empty, "Hide")
            Client.method(counter, "SetText", "")
            view.boss_base = rules.base
            Client.method(footer, "SetText", RaidTools.OLD_RESULT_TEXT .. "  "
                .. (ctx.demo() and "  Demo: the answers are made up." or ""))
            Client.method(last_run, "SetText", fact("Last run", check.clock or ""))
        end
    end
    Client.method(panel, "SetScript", "OnSizeChanged", function()
        if Client.method(panel, "IsShown") then view:render() end
    end)
    Client.method(panel, "Hide")
    return view
end

-- The demo uses the same answers for each name.
local DEMO_CHECK_PROFILES = {
    ["Alder Stone"] = {b = {true, true, true}, c = {true, true}, res_off = 32, dur = 96,
        kit = {version = Client.ADDON_VERSION, flask = true, elixirs = 0, food = true, main = 45}},
    ["Drew Vale"]   = {b = {true, true, true}, c = {true, true}, res_off = 18, dur_off = 8,
        kit = {version = Client.ADDON_VERSION, elixirs = 2, food = true, main = 45, off = 8}},
    ["Casey Reed"]  = {b = {true, false, true}, c = {true, true}, res_off = 12, dur_off = -6,
        kit = {version = Client.ADDON_VERSION, flask = true, elixirs = 0, main = 12}},
    ["Erin Moss"]   = {b = {true, false, true}, c = {false, true}, res_off = -18, dur = 42,
        kit = {version = Client.ADDON_VERSION, elixirs = 0, food = true}},
    ["Zed"]         = {b = {false, false, true}, c = {true, false}, res_off = 24, dur = 94,
        kit = false},
    ["Fern Ash"]    = {b = {true, true, true}, c = {false, true}, res_off = 10, dur_off = -12,
        kit = {version = Client.ADDON_VERSION, elixirs = 2, food = true, main = 45, off = 12}},
    ["Pine Marsh"]  = {b = {true, false, true}, c = {true, true}, res_off = 20, dur = 95},
    ["Moss Vale"]   = {b = {true, false, true}, c = {true, true}, res_off = 20, dur = 92},
    ["Rook Dale"]   = {b = {true, true, false}, c = {true, true}, res_off = 14, dur = 90},
    ["Reed Holt"]   = {b = {true, true, true}, c = {true, true}, res_off = 30, dur = 97},
    ["Brook Hale"]  = {b = {true, true, true}, c = {true, true}, res_off = 16, dur = 93},
    ["Cove Ember"]  = {b = {true, true, false}, c = {true, true}, res_off = 22, dur = 91},
    ["Blair Oak"]   = {addon = {kind = "unknown"}},
    ["Dusk Fen"]    = {addon = {kind = "old", version = "0.9.4"}},
    ["Ash Root"]    = {addon = {kind = "legacy", version = "0.5.0"}},
    ["Birch Hill"]  = {addon = {kind = "current", version = Client.ADDON_VERSION}},
}

function RaidTools.demo_answers(check, rules, now_t)
    local queue = {}
    local min_dur = rules.durability or RaidTools.BASE_DURABILITY
    for i, row in ipairs(check.rows) do
        if row.state == "none" then
            local profile = DEMO_CHECK_PROFILES[row.name]
            local h = 0
            for c = 1, #row.name do h = (h * 31 + row.name:byte(c)) % 997 end
            if profile and profile.addon then
                row.addon = profile.addon
            else
                local bmask, cmask, res = "", "", {}
                for b = 1, #rules.buffs do
                    local ok = profile and profile.b and profile.b[b]
                    if ok == nil then ok = (h + b) % 5 ~= 0 end
                    bmask = bmask .. (ok and "1" or "0")
                end
                for c = 1, #rules.consumables do
                    local ok = profile and profile.c and profile.c[c]
                    if ok == nil then ok = (h + c) % 4 ~= 0 end
                    cmask = cmask .. (ok and "1" or "0")
                end
                for _, r in ipairs(rules.resistances) do
                    local off = profile and profile.res_off or ((h % 3 == 0) and -18 or (h % 40))
                    res[#res + 1] = math.max(0, r.min + off)
                end
                local dur
                if profile and profile.dur then
                    dur = profile.dur
                elseif profile and profile.dur_off then
                    dur = math.max(10, math.min(100, min_dur + profile.dur_off))
                else
                    dur = (h % 6 == 1) and 42 or (70 + h % 30)
                end
                local kit = profile and profile.kit
                if kit == nil then
                    kit = {version = Client.ADDON_VERSION, flask = h % 3 ~= 0, elixirs = 0, food = h % 5 ~= 0, main = 45}
                end
                queue[#queue + 1] = {at = now_t + 0.3 + (i % 8) * 0.25, name = row.name, kit = kit or nil,
                    answer = {nonce = check.nonce, id = rules.id or 0, dur = dur, bmask = bmask, cmask = cmask, res = res}}
            end
        end
    end
    return queue
end

-- Made-up answers of the game popup for the demo. One member declines, two never answer, the rest click ready.
-- The last entry ends the ready check, 30 seconds after the start.
function RaidTools.demo_confirms(check, now_t)
    local queue = {}
    for i, row in ipairs(check.rows) do
        if row.name ~= "Blair Oak" and row.name ~= "Dusk Fen" then
            queue[#queue + 1] = {at = now_t + 1 + (i % 9) * 1.5, name = row.name, confirm = row.name ~= "Zed"}
        end
    end
    queue[#queue + 1] = {at = now_t + 30, finish = true}
    return queue
end

-- Made-up gear answers for the demo: the player's own items with some enchants and repairs missing.
function RaidTools.demo_gear(g, own_raw, now_t)
    local queue = {}
    for i, row in ipairs(g.rows) do
        if row.answered == false then
            local h = 0
            for c = 1, #row.name do h = (h * 31 + row.name:byte(c)) % 997 end
            if h % 7 ~= 3 then
                local raw = {}
                for j, slot in ipairs(own_raw) do
                    local copy = {slot = slot.slot, item_id = slot.item_id, enchant_id = slot.enchant_id, durability = slot.durability}
                    if copy.item_id and (h + j) % 4 == 0 then copy.enchant_id = 0 end
                    if copy.item_id and (h + j) % 11 == 0 then copy.durability = 22 end
                    if (h + j) % 17 == 0 and copy.slot ~= 16 then copy.item_id, copy.enchant_id = nil, 0 end
                    raw[#raw + 1] = copy
                end
                queue[#queue + 1] = {at = now_t + 0.4 + (i % 8) * 0.3, name = row.name, raw = raw}
            end
        end
    end
    return queue
end

----------------------------------------------------------------------------------------------
-- Controller
----------------------------------------------------------------------------------------------

-- ctx: prefs(), enabled(name), demo(), roster_info(), nights(), bosses(night), find(night, key),
-- night_label(key), current_pick(), show_boss(item), message(text), calendar_events() (the raid events of the guild calendar).
function RaidTools.install(api, ctx)
    EDIT.on = false
    EDIT.combat = false
    EDIT.movers = {}
    EDIT.demo_unlocked = {}
    local rt = {state = RaidTools.new_state(), last_send = nil, check = nil, own = nil, answered = {}}
    local function now() return Client.monotonic(api) or 0 end
    local function prefs() return ctx.prefs() end
    local function pull_length()
        local value = tonumber(ctx.demo() and rt.demo_pull_length or prefs().pull_length)
        for _, secs in ipairs(RaidTools.PULL_LENGTHS) do if secs == value then return value end end
        return 10
    end
    local roster_cache, roster_at, roles_cache
    local roster_ver = 0
    -- The rows of the pull check follow the online state of the roster. Offline players lose their answer.
    local function sync_check_online(raid)
        local check = rt.check
        if not check or ctx.demo() then return end
        local online = {}
        for _, m in ipairs(raid or {}) do online[m.name] = m.online ~= false end
        for _, row in ipairs(check.rows) do
            local offline = not online[row.name]
            if offline and not row.offline then RaidTools.forget_answer(row) end
            row.offline = offline
        end
    end
    local function read_roster()
        local t = now()
        if not roster_cache or roster_at ~= t then
            roster_cache, roster_at = {Client.read_roster(api)}, t
            sync_check_online(roster_cache[1] and roster_cache[2] or {})
        end
        return roster_cache[1], roster_cache[2], roster_cache[3]
    end
    rt.clear_plan_cache = function() rt._plan_cache = nil end
    rt.clear_roster_cache = function()
        roster_cache, roles_cache = nil, nil
        rt._sources_cache, rt._plan_cache = nil, nil
        if ctx.clear_roster_values then ctx.clear_roster_values() end
        Client.invalidate_roster(api)
        roster_ver = roster_ver + 1
        rt._tick_dirty = true
    end
    local function info() local _, _, i = read_roster(); return i end
    local function lead_sender(sender)
        local i = info()
        return RaidTools.sender_is_lead(sender, i.member_ranks, i.member_realms, i.self_realm)
    end
    -- One answer for each query. Keys expire, so a later check with the same nonce gets an answer.
    local function answered_recently(nonce, sender)
        local at = rt.answered[tostring(sender) .. ":" .. nonce]
        return at ~= nil and now() - at < 60
    end
    local function mark_answered(nonce, sender)
        local t = now()
        for k, at in pairs(rt.answered) do if t - at >= 60 then rt.answered[k] = nil end end
        rt.answered[tostring(sender) .. ":" .. nonce] = t
    end
    local function is_lead()
        local i = info()
        return i.in_raid and (i.self_rank == 1 or i.self_rank == 2)
    end
    -- Who can invite: a raid lead or assist in a raid, the party leader in a party, and anyone who is alone.
    local function can_invite_players()
        if info().in_raid then return is_lead() == true end
        if Client.in_group(api) then return Client.group_leader(api) ~= false end
        return true
    end

    -- The demo never reads or sends live role changes.
    rt.demo_overrides = {}
    local role_version = 0
    local function role_store()
        local p = prefs()
        if type(p.role_overrides) ~= "table" then p.role_overrides = {} end
        return p.role_overrides
    end
    local function role_sources()
        local demo = ctx.demo() == true
        local store = demo and rt.demo_overrides or role_store()
        local roster_roles = ctx.roster_roles and ctx.roster_roles() or EMPTY_LIST
        local wall_now = Client.now(api)
        local sc = rt._sources_cache
        if sc and sc.demo == demo and sc.store == store and sc.version == role_version
            and sc.roster == roster_roles and wall_now < sc.expire_at
            and (sc.had_overrides or next(store) == nil)
        then
            return sc.value
        end
        local overrides = next(store) == nil and EMPTY_LIST or RaidTools.live_overrides(store, wall_now)
        local expire_at = math.huge
        local had_overrides = false
        for _, entry in pairs(store) do
            had_overrides = true
            local at = type(entry) == "table" and tonumber(entry.at) or nil
            if at then
                local exp = at + RaidTools.ROLE_OVERRIDE_SECONDS
                if exp < expire_at then expire_at = exp end
            end
        end
        local value = {overrides = overrides, roster = roster_roles}
        rt._sources_cache = {demo = demo, store = store, version = role_version, roster = roster_roles,
            expire_at = expire_at, had_overrides = had_overrides, value = value}
        return value
    end
    -- The demo raid: roles from the game, the class and the roster. Moss Vale has no role (a druid with no data).
    local DEMO_RAID = {
        {"Alder Stone", "WARRIOR", 2, role = "MAINTANK"}, {"Blair Oak", "ROGUE", 1}, {"Casey Reed", "HUNTER"},
        {"Drew Vale", "PALADIN", group_role = "HEALER"}, {"Erin Moss", "ROGUE"}, {"Fern Ash", "DRUID", group_role = "TANK"},
        {"Moss Vale", "DRUID"}, {"Rook Dale", "WARLOCK"}, {"Pine Marsh", "SHAMAN", group_role = "HEALER"},
        {"Zed", "MAGE"}, {"Reed Holt", "HUNTER"}, {"Dusk Fen", "PRIEST", group_role = "HEALER"},
        {"Brook Hale", "SHAMAN", group_role = "DAMAGER", group = 4}, {"Cove Ember", "SHAMAN", group_role = "DAMAGER", group = 4},
        {"Ash Root", "ROGUE", group = 5}, {"Birch Hill", "MAGE", group = 5}, {"Clay Pond", "HUNTER", group = 5}, {"Fog Lake", "HUNTER", group = 5},
        {"Fir Bay", "MAGE", group = 6}, {"Cloud Peak", "ROGUE", group = 6}, {"Ash Sky", "MAGE", group = 6}, {"Sage Glen", "WARLOCK", group = 6},
    }
    local function demo_members()
        if not rt.demo_groups then
            rt.demo_groups = {}
            for i, n in ipairs(DEMO_RAID) do
                rt.demo_groups[#rt.demo_groups + 1] = {name = n[1], class = n[2], rank = n[3] or 0, subgroup = n.group or math.floor((i - 1) / 5) + 1,
                    online = n[1] ~= "Dusk Fen", index = i, role = n.role, group_role = n.group_role}
            end
        end
        return rt.demo_groups
    end
    local function role_members()
        if ctx.demo() then return demo_members() end
        local in_raid, raid = read_roster()
        return in_raid and raid or EMPTY_LIST
    end
    -- {[name] = {role, source}} for each member. It is made once for each roster/role state.
    function rt:roles()
        local demo = ctx.demo() == true
        local members = role_members()
        local sources = role_sources()
        if roles_cache and roles_cache.version == role_version and roles_cache.demo == demo
            and roles_cache.roster_ver == roster_ver and roles_cache.members == members
            and roles_cache.sources == sources
        then
            return roles_cache.value
        end
        local value = {}
        for i = 1, #members do
            local m = members[i]
            local role, source = RaidTools.role_of(m, sources)
            value[m.name] = {role = role, source = source}
            m.tq_role, m.tq_role_source = role, source
        end
        roles_cache = {version = role_version, demo = demo, roster_ver = roster_ver,
            members = members, sources = sources, value = value}
        return value
    end
    -- {[lower name] = role}, for the filters of the strategy.
    function rt:role_map()
        local map = {}
        for name, r in pairs(self:roles()) do if r.role then map[name:lower()] = r.role end end
        return map
    end
    local function own_role()
        local me = info().self_name
        local known = me and rt:roles()[me]
        if known then return known.role end
        if not me or ctx.demo() then return nil end
        return (RaidTools.role_of({name = me, class = ctx.player_class(), group_role = Client.unit_group_role(api, "player")}, role_sources()))
    end

    -- Sends a timer to the raid, or runs it only on this PC in demo mode.
    local function broadcast(kind, secs, name, force)
        if not ctx.enabled("timers") then
            ctx.message("Raid timers are off. Turn them on in Settings, Raid Tools.")
            return false
        end
        local msg = {kind = kind, secs = secs, name = name}
        if ctx.demo() then
            local event = RaidTools.apply(rt.state, msg, now())
            if event and event.kind == "timer_full" then ctx.message("Three timers are running. Stop one first.") end
            if kind == "pull" then rt.demo_fight = true end
            return true
        end
        if not is_lead() then
            ctx.message("Only the raid lead and assistants can start a raid timer.")
            return false
        end
        local body = RaidTools.encode(kind, secs, name)
        if not body then return false end
        if Client.chat_lockdown(api) then
            ctx.message("The game blocks addon messages now. Try again after combat.")
            return false
        end
        local t = now()
        if not force and rt.last_send and t - rt.last_send < RaidTools.SEND_GAP then
            ctx.message("Wait a second before you send another timer.")
            return false
        end
        rt.last_send = t
        if not Client.send_raid_tools_message(api, body) then
            ctx.message("Could not send the timer to the raid. Try again.")
            return false
        end
        -- Our own message comes back from the server too; apply it now so the bar reacts at once.
        RaidTools.apply(rt.state, msg, t)
        rt.own_echo = {body = body, until_t = t + 3}
        return true
    end

    local function clock_text() return Client.clock_text(api) end
    local function current_rules()
        local pick = ctx.current_pick()
        return RaidTools.rules_for_pick(pick, pick and ctx.find(pick.night, pick.boss_key))
    end
    local function own_facts()
        local buffs, buff_ids = Client.unit_buffs(api, "player")
        return {buffs = buffs, buff_ids = buff_ids, weapons = Client.weapon_buffs(api), item_count = function(item) return Client.item_count(api, item) end,
            item_id = function(name) return Client.item_id(api, name) end, item_spell = function(item) return Client.item_spell(api, item) end,
            durability = Client.lowest_durability(api), resistance = function(school) return Client.resistance(api, school) end}
    end
    local function colored(name, class)
        if kit() then name = kit().player_name(name) end
        local color = class and Client.class_color(api, class)
        return color and ("|cff" .. color .. name .. "|r") or name
    end
    local function row_from_answer(rules, name, class, answer)
        local judged = RaidTools.judge(rules, answer)
        judged.name, judged.colored_name = name, colored(name, class)
        judged.state = judged.unscored and "none" or (judged.fix > 0 and "fix" or "ready")
        judged.missing_text = table.concat(judged.problems, ", ")
        return judged
    end
    local ensure_cooldowns, ensure_my_totems, ensure_check_popup, ensure_notice, ensure_pull_notice
    local function own_result(rules, now_t)
        local facts = own_facts()
        local result = RaidTools.evaluate(rules, facts)
        result.kit = RaidTools.kit_facts(facts)
        rt.own = {result = result, boss = rules.boss, clock = clock_text(), plan = RaidTools.rules_key(rules)}
        if ctx.enabled("pull_check") then
            local notice = ensure_notice and ensure_notice() or rt.notice
            if notice then
                notice:post(RaidTools.check_notice_text(result), result.fix == 0 and NOTICE_GREEN or NOTICE_RED, now_t)
            end
        end
        return result
    end

    -- Cooldown bars state: rows by "player|ability".
    rt.cds, rt.cd_out, rt.cd_targets, rt.cd_pending = {}, {}, {}, {}
    local function cd_row(player, class, key)
        local id = player .. "|" .. key
        local row = rt.cds[id]
        if not row then
            row = {player = player, class = class, key = key}
            rt.cds[id] = row
        end
        row.class = row.class or class
        return row
    end
    local function queue_send(body)
        if not body or ctx.demo() then return end
        rt.cd_out[#rt.cd_out + 1] = body
    end
    local own_known = {}
    local function refresh_own_known()
        own_known = {}
        for _, a in ipairs(RaidTools.ABILITIES) do
            local id = Client.known_spell(api, a.name)
            if id then own_known[a.key] = id end
        end
    end
    local function own_states()
        local out = {}
        for key, id in pairs(own_known) do out[#out + 1] = {key = key, left = Client.spell_cooldown_left(api, id) or 0} end
        table.sort(out, function(a, b) return a.key < b.key end)
        return out
    end
    -- A state report has no target. Keep the last cast only until its cooldown ends.
    local function sync_cooldown(row, t, left)
        if left <= 0 or (row.reported and ((row.left or 0) <= t - (row.at or t)
            or left > (row.left or 0) - (t - (row.at or t)) + 2)) then row.target = nil end
        row.reported, row.at, row.left = true, t, left
    end
    local function report_state(force)
        local t = now()
        if not force and rt.cd_last_report and t - rt.cd_last_report < 20 then return end
        rt.cd_last_report = t
        local me = info().self_name
        for _, st in ipairs(own_states()) do
            local row = cd_row(me, ctx.player_class(), st.key)
            sync_cooldown(row, t, st.left)
        end
        if info().in_raid then queue_send(RaidTools.encode_state(own_states())) end
    end

    local function shown_item()
        local pick = ctx.current_pick()
        return pick and ctx.find(pick.night, pick.boss_key)
    end
    -- Fight recap: saved pulls in prefs().recap (this PC only).
    local function recap_store()
        local p = prefs()
        if type(p.recap) ~= "table" then p.recap = {pulls = {}, next = 1} end
        return p.recap
    end
    local function pulls()
        if ctx.demo() then return rt:demo_pull_list() end
        local list = recap_store().pulls
        RaidTools.prune_unlogged_pulls(api, list)
        return list
    end
    local function pull_by_id(id)
        for _, p in ipairs(pulls()) do if p.id == id then return p end end
    end
    local RAID_UNITS, RAID_TARGET_UNITS = {}, {}
    for i = 1, 40 do
        RAID_UNITS[i] = "raid" .. i
        RAID_TARGET_UNITS[i] = "raid" .. i .. "target"
    end
    local function raid_unit(m) return RAID_UNITS[m.index] or ("raid" .. m.index) end
    -- UNIT_AURA of the raid units, heard only while the Groups page shows or a pull is live. An aura read of a player
    -- repeats only when an event says that the auras changed, or after AURA_MAX_AGE seconds as a guard against a missed
    -- event. Without the event frame, or while it is off, each read is a new scan.
    local AURA_MAX_AGE = 5
    local aura_at, aura_seq, aura_all, aura_on = {player = 0}, 0, 0, false
    for i = 1, 40 do aura_at[RAID_UNITS[i]] = 0 end
    -- The stamp of a unit changes with each UNIT_AURA of it. The own player also gets "player". Nil: the unit is not tracked.
    local function aura_stamp(unit, own)
        local stamp = aura_at[unit]
        if stamp == nil then return nil end
        if own and aura_at.player > stamp then stamp = aura_at.player end
        return stamp > aura_all and stamp or aura_all
    end
    local aura_frame = Client.create_frame(api, "Frame", nil, api.UIParent)
    if aura_frame and type(aura_frame.RegisterEvent) == "function" then
        local bound = Client.bind_raid_events(api, aura_frame, function(_, _, unit)
            aura_seq = aura_seq + 1
            -- A unit that the game hides gives no name: every unit is then changed.
            if not Client.readable_string(api, unit) then aura_all = aura_seq
            elseif aura_at[unit] then aura_at[unit] = aura_seq end
        end)
        if not bound then aura_frame = nil end
    else
        aura_frame = nil
    end
    local function set_aura_watch(on)
        if not aura_frame or on == aura_on then return end
        if on then
            if not Client.register_event(aura_frame, "UNIT_AURA") then
                aura_frame = nil
                return
            end
        else
            Client.method(aura_frame, "UnregisterEvent", "UNIT_AURA")
        end
        aura_on = on
        -- Changes while the events were off are unknown.
        if on then aura_seq = aura_seq + 1; aura_all = aura_seq end
    end
    local function pull_secs(t) return math.floor((t or now()) - (rt.live_start or now())) end
    -- Healer mana now: one entry for each healer who is online and alive.
    local function mana_snapshot(label, secs)
        local p = rt.live_pull
        if not p or #(p.mana or {}) >= RaidTools.RECAP_SNAPSHOT_MAX then return end
        local _, members = read_roster()
        local roles = rt:roles()
        local list = {}
        for _, m in ipairs(members or {}) do
            list[#list + 1] = {name = m.name, class = m.class, online = m.online, dead = m.dead, index = m.index,
                role = roles[m.name] and roles[m.name].role == "healer" and "HEALER" or nil}
        end
        local healers, by_class = RaidTools.pick_healers(list)
        local entries = {}
        for _, h in ipairs(healers) do
            if h.online ~= false and not h.dead and Client.unit_dead(api, raid_unit(h)) ~= true then
                local cur, max = Client.unit_amounts(api, raid_unit(h), 0)
                local pct = RaidTools.health_pct(cur, max)
                if pct then entries[#entries + 1] = {name = h.name, pct = pct} end
            end
        end
        local snap = RaidTools.mana_snapshot(label, secs, entries, by_class)
        if snap then
            p.mana = p.mana or {}
            p.mana[#p.mana + 1] = snap
        end
    end
    local function start_pull(boss, encounter_id, difficulty)
        if ctx.demo() or Client.combat_logging(api) ~= true then return end
        local store = recap_store()
        local t = now()
        local date, date_label = Client.date_stamp(api)
        local p = {id = store.next, number = store.next, boss = boss or "Boss", clock = clock_text(), date = date, date_label = date_label,
            result = "live", deaths = {}, bres = {}, key = RaidTools.pull_key(encounter_id, difficulty), aggro = {}}
        -- The start time and the combat log state let a reload match the saved log (RecapData.lua) to this pull.
        local unix = Client.now(api)
        p.started_at = unix > 0 and unix or nil
        p.log_on = Client.combat_logging(api) == true
        -- Counts of a pull check from the last 10 minutes. No names.
        if rt.check and not rt:check_is_old() and t - (rt.check.started or 0) <= RaidTools.CHECK_RECENT then
            local s = RaidTools.readiness_summary(rt.check, t)
            p.check = {ready = s.ready, fix = s.fix, none = s.none}
        end
        store.next = store.next + 1
        table.insert(store.pulls, p)
        while #store.pulls > RaidTools.RECAP_MAX do table.remove(store.pulls, 1) end
        rt.live_pull, rt.live_start = p, t
        -- Live data of this pull. It is dropped when the pull ends.
        local live = {polled = t, alive = {}, aggro = {}, cd_seen = {}, scan_at = 0,
            hist = {}, _hp_lists = {}, _hp_pools = {},
            debuffs = {}, _debuff_buf = {}, aura_unit = {}, aura_stamp = {}, aura_at = {}, divint = {},
            in_raid = Client.in_raid_instance(api) == true}
        rt.live = live
        local _, members, i = read_roster()
        members = members or EMPTY_LIST
        local roles = rt:roles()
        local names, tanks = {}, {}
        live._members, live._info, live._roles, live._roster_ver = members, i, roles, roster_ver
        live._role_ver, live._role_sources = role_version, role_sources()
        live._names, live._tanks = names, tanks
        live._in_raid_fn = function(n) return names[n] end
        p.raid_size = #members
        local hp_keep = RaidTools.HP_KEEP
        local hist = live.hist
        for j = 1, #members do
            local m = members[j]
            local mname = m.name
            local dead = m.dead or Client.unit_dead(api, raid_unit(m)) == true
            live.alive[mname] = (m.online ~= false) and not dead
            local pool = {}
            for k = 1, hp_keep do pool[k] = {t = 0, pct = 0} end
            live._hp_pools[mname] = pool
            local hlist = {false, false, false, false, false, false, false, false, false, false, false, false}
            for k = 1, 12 do hlist[k] = nil end
            live._hp_lists[mname] = hlist
            hist[mname] = false
            names[mname] = true
            if roles[mname] and roles[mname].role == "tank" then tanks[mname] = true end
            local dbuf = {false, false, false}
            dbuf[1], dbuf[2], dbuf[3] = nil, nil, nil
            live._debuff_buf[mname] = dbuf
            live.aura_unit[mname], live.aura_stamp[mname], live.aura_at[mname] = "", -1, -999
        end
        for j = 1, #members do hist[members[j].name] = nil end
        p.not_ready = RaidTools.not_ready(members, i and i.self_name,
            function(m) return Client.unit_dead(api, raid_unit(m)) == true end,
            function(m) return Client.unit_in_range(api, raid_unit(m)) end)
        if ctx.enabled("cooldowns") then
            local counts = RaidTools.cooldown_counts(rt.cds, t)
            p.cds = {ready = {bres = counts.bres, def = counts.def, util = counts.util,
                tank = counts.tank, healer = counts.healer}, total = counts.total, used = {}}
        end
        -- The strategy that is shown gives the enrage time. A strategy of another boss gives none.
        local item = shown_item()
        local item_boss = item and type(item.boss) == "string" and item.boss:lower() or ""
        local name = p.boss:lower()
        if item and (item_boss == "" or item_boss:find(name, 1, true) or name:find(item_boss, 1, true)) then
            p.enrage = RaidTools.parse_enrage(item)
        end
    end
    -- late: the game sent no ENCOUNTER_END. The pull is a wipe and it ends at the last thing that this client
    -- saw in it, so a pull that closes late does not grow.
    local function end_pull(success, late)
        local p = rt.live_pull
        if not p then return end
        local live = rt.live
        if late then
            p.duration = math.min(RaidTools.last_event_secs(p), pull_secs())
            p.late = true
            success = false
        else
            p.duration = math.floor(now() - (rt.live_start or now()))
            if ctx.enabled("recap") then mana_snapshot("End", p.duration) end
        end
        p.result = success and "kill" or "wipe"
        if success then p.wipe_called = nil end
        rt.last_pull_end = now()
        if success then
            local diff = RaidTools.kill_diff(recap_store().pulls, p)
            p.kill_diff, p.first_kill = diff, diff == nil
        elseif live and live.boss_pct then
            p.boss_pct = live.boss_pct
        end
        rt.live_pull, rt.live = nil, nil
        return p
    end
    -- A raid cooldown used in this pull. Each player and ability counts once.
    local function note_cd_used(player, key)
        local p, live = rt.live_pull, rt.live
        if not p or not live or not p.cds or not RaidTools.is_raid_cooldown(key) then return end
        local id = player .. "|" .. key
        if live.cd_seen[id] or #p.cds.used >= RaidTools.RECAP_LIST_MAX then return end
        live.cd_seen[id] = true
        local a = ABILITY_BY_KEY[key]
        p.cds.used[#p.cds.used + 1] = {name = player, ability = a.short or a.name, group = a.group, secs = pull_secs()}
    end
    local function death_role(name)
        local known = rt:roles()[name]
        if known then return known.role end
        if name == info().self_name then return own_role() end
    end
    -- The first death that is a real one: a Divine Intervention is not.
    local function refresh_first_death(p)
        p.first_death = nil
        for _, d in ipairs(p.deaths) do
            if not d.divint then p.first_death = {name = d.name, secs = d.secs, role = d.role}; return end
        end
    end
    -- The player of a Divine Intervention dies by the own spell. The spell and the death come in either order.
    local function note_divint(name)
        local p, live = rt.live_pull, rt.live
        if not p or not live then return end
        local secs = pull_secs()
        live.divint[name] = secs
        for _, d in ipairs(p.deaths) do
            if d.name == name and math.abs(d.secs - secs) <= RaidTools.DIVINT_SECS then d.divint = true end
        end
        refresh_first_death(p)
    end
    -- A death, with what the live reads say about it: the cause from the health of the last seconds, the
    -- harmful auras, the boss cast and the boss health. ready is the survival check of that player (see on_message).
    local function add_death(name, class, secs, ready, ready_items)
        local p, live = rt.live_pull, rt.live
        if not p or #p.deaths >= 40 then return end
        if live then live.alive[name] = false end
        for _, d in ipairs(p.deaths) do
            if d.name == name and math.abs(d.secs - secs) < 3 then
                if d.ready == nil then d.ready = ready end
                if d.ready_items == nil and ready_items then d.ready_items = ready_items end
                return
            end
        end
        local d = {name = name, secs = secs, colored = colored(name, class), role = death_role(name), ready = ready, ready_items = ready_items}
        local hist = live and live.hist[name]
        if hist then
            local n = #hist
            if n > 0 then
                if hist[n].pct > 0 then RaidTools.hp_push(hist, now() - (rt.live_start or now()), 0, live._hp_pools and live._hp_pools[name]) end
                local c = RaidTools.classify_death(hist)
                if c then d.kind, d.cause = c.kind, c.text end
            end
            local pool = live._hp_pools and live._hp_pools[name]
            if pool then
                local pn = #pool
                for j = 1, #hist do
                    pn = pn + 1
                    pool[pn] = hist[j]
                    hist[j] = nil
                end
                if live._hp_lists then live._hp_lists[name] = hist end
            end
            live.hist[name] = nil
        end
        if live then
            if live.debuffs[name] and #live.debuffs[name] > 0 then
                d.debuffs = live.debuffs[name]
                if live._debuff_buf and live._debuff_buf[name] == d.debuffs then live._debuff_buf[name] = nil end
            end
            live.debuffs[name] = nil
            if live.boss_read then d.cast, d.boss_pct = live.boss_cast, live.boss_now end
            if live.divint[name] and math.abs(live.divint[name] - secs) <= RaidTools.DIVINT_SECS then d.divint = true end
        end
        p.deaths[#p.deaths + 1] = d
        table.sort(p.deaths, function(a, b) return a.secs < b.secs end)
        refresh_first_death(p)
    end
    -- Can this player stay alive on a personal tool now? Returns (ready, items).
    -- true + list of short names: a defensive, a Healthstone or a potion is ready.
    -- false: the player has some and they are not ready. nil: the player has none, or the game cannot tell.
    local function survival_ready()
        local have, items, seen = false, {}, {}
        for _, name in ipairs(RaidTools.SURVIVAL_SPELLS[ctx.player_class()] or {}) do
            local id = Client.known_spell(api, name)
            local left = id and Client.spell_cooldown_left(api, id)
            if left then
                have = true
                if left <= 0 and not seen[name] and #items < 3 then
                    seen[name] = true
                    items[#items + 1] = name
                end
            end
        end
        local item_ready = now() - (rt.survival_used_at or -RaidTools.ITEM_COOLDOWN) >= RaidTools.ITEM_COOLDOWN
        for _, name in ipairs(RaidTools.SURVIVAL_ITEMS) do
            local n = Client.item_count(api, name)
            if n and n > 0 then
                have = true
                local short = RaidTools.short_survival_name(name)
                if item_ready and not seen[short] and #items < 3 then
                    seen[short] = true
                    items[#items + 1] = short
                end
            end
        end
        if #items > 0 then return true, items end
        if have then return false, nil end
        return nil, nil
    end

    -- The boss unit: a target with the encounter name. Else a "worldboss" target; after the first find,
    -- only a target with that same name (fallback_name), so a fight with more than one boss reads one boss.
    local function find_boss_unit(p, members, fallback_name)
        if Client.unit_name(api, "target", true) == p.boss then return "target", false end
        for j = 1, #members do
            local u = RAID_TARGET_UNITS[members[j].index] or (raid_unit(members[j]) .. "target")
            if Client.unit_name(api, u, true) == p.boss then return u, false end
        end
        if Client.unit_classification(api, "target") == "worldboss"
            and (not fallback_name or Client.unit_name(api, "target", true) == fallback_name) then
            return "target", true
        end
        for j = 1, #members do
            local u = RAID_TARGET_UNITS[members[j].index] or (raid_unit(members[j]) .. "target")
            if Client.unit_classification(api, u) == "worldboss"
                and (not fallback_name or Client.unit_name(api, u, true) == fallback_name) then
                return u, true
            end
        end
    end
    local debuff_scratch = {}
    -- The harmful auras of an injured player for the death recap: the last read stays while no UNIT_AURA of the
    -- player came, the player is in the same unit, and the read is young.
    local function injured_debuffs(live, t_rel, m)
        local unit = raid_unit(m)
        local mname = m.name
        local stamp = aura_on and aura_stamp(unit, live._info ~= nil and mname == live._info.self_name) or nil
        local last = live.debuffs[mname]
        if last and stamp and live.aura_unit[mname] == unit and live.aura_stamp[mname] == stamp and t_rel - (live.aura_at[mname] or 0) < AURA_MAX_AGE then
            return last
        end
        live.aura_unit[mname], live.aura_stamp[mname], live.aura_at[mname] = unit, stamp, t_rel
        local dst = last or (live._debuff_buf and live._debuff_buf[mname]) or nil
        return RaidTools.debuff_texts(Client.unit_debuffs(api, unit, 16, debuff_scratch, 3, RaidTools.DEBUFF_NOISE), 3, dst, true)
    end
    -- One look at the raid during a live pull, at most every RECAP_POLL seconds: deaths of everyone,
    -- boss health, and who the boss attacks.
    local function poll_sample(live, t_rel, m, dead)
        local pct = dead and 0 or Client.unit_health_pct(api, raid_unit(m))
        if pct == nil then return end
        local mname = m.name
        local hist = live.hist[mname]
        if not hist then
            hist = live._hp_lists and live._hp_lists[mname]
            if hist then
                live._hp_lists[mname] = nil
            else
                hist = {}
            end
            live.hist[mname] = hist
        end
        RaidTools.hp_push(hist, t_rel, pct, live._hp_pools and live._hp_pools[mname])
        if pct >= 100 then
            live.debuffs[mname] = nil
            live.aura_unit[mname] = ""
        elseif not dead then
            live.debuffs[mname] = injured_debuffs(live, t_rel, m)
        end
    end
    local function poll_pull(t)
        local p, live = rt.live_pull, rt.live
        if not p or not live or t - live.polled < RaidTools.RECAP_POLL then return end
        live.polled = t
        local sources_now = role_sources()
        if live._roster_ver ~= roster_ver or live._role_ver ~= role_version or live._role_sources ~= sources_now or not live._members then
            local _, members, i = read_roster()
            local roles_now = rt:roles()
            live._members = members or EMPTY_LIST
            live._info = i
            live._roles = roles_now
            live._roster_ver = roster_ver
            live._role_ver = role_version
            live._role_sources = sources_now
            local names = live._names; if not names then names = {}; live._names = names else for k in pairs(names) do names[k] = nil end end
            local tanks = live._tanks; if not tanks then tanks = {}; live._tanks = tanks else for k in pairs(tanks) do tanks[k] = nil end end
            for j = 1, #live._members do
                local m = live._members[j]
                local mname = m.name
                names[mname] = true
                if roles_now[mname] and roles_now[mname].role == "tank" then tanks[mname] = true end
            end
        end
        local members, i, names, tanks = live._members, live._info, live._names, live._tanks
        local in_raid_fn = live._in_raid_fn
        if not in_raid_fn then in_raid_fn = function(n) return names[n] end; live._in_raid_fn = in_raid_fn end
        local secs = pull_secs(t)
        local t_rel = t - (rt.live_start or t)
        -- The boss is read first, so a death of this poll gets the boss cast and health of this poll.
        local unit = live.boss_unit
        if unit then
            -- The same boss by name. A fallback boss keeps the name it had when it was found, so the
            -- reads never move to a second boss of a fight with more than one.
            local still = Client.unit_name(api, unit, true) == (live.boss_fallback and live.boss_name or p.boss)
            if not still then unit = nil; live.boss_unit = nil; live.boss_target_unit = nil end
        end
        if not unit and t >= live.scan_at then
            live.scan_at = t + 1
            unit, live.boss_fallback = find_boss_unit(p, members, live.boss_name)
            live.boss_unit = unit
            live.boss_target_unit = unit and (unit .. "target") or nil
            if unit and live.boss_fallback then live.boss_name = live.boss_name or Client.unit_name(api, unit, true) end
        end
        if unit then
            local pct = RaidTools.health_pct(Client.unit_amounts(api, unit))
            -- The lowest value: a boss that resets at a wipe reads 100% before ENCOUNTER_END.
            if pct then live.boss_pct = math.min(live.boss_pct or 100, pct) end
            live.boss_now = pct
            live.boss_cast, live.boss_read = Client.boss_cast(api, unit)
        else
            live.boss_read = false
        end
        local alive_n = 0
        for j = 1, #members do
            local m = members[j]
            local mname = m.name
            if m.online ~= false then
                if mname == i.self_name then
                    -- The own death comes from PLAYER_DEAD. A dead player gives no health samples.
                    local dead = Client.unit_dead(api, raid_unit(m))
                    if dead == true then live.alive[mname] = false
                    else
                        if dead == false then live.alive[mname] = true end
                        poll_sample(live, t_rel, m, false)
                    end
                else
                    local dead = Client.unit_dead(api, raid_unit(m))
                    if dead then
                        if live.alive[mname] then poll_sample(live, t_rel, m, true); add_death(mname, m.class, secs) end
                    elseif dead == false then
                        poll_sample(live, t_rel, m, false)
                    end
                    if dead ~= nil then live.alive[mname] = not dead end
                end
            end
            -- An offline player may come back in this unit with other auras and no UNIT_AURA heard while away.
            if m.online == false then
                live.debuffs[mname], live.aura_unit[mname], live.aura_stamp[mname], live.aura_at[mname] = nil, nil, nil, nil
            end
            if live.alive[mname] and m.online ~= false then alive_n = alive_n + 1 end
        end
        -- Nearly everyone is dead: the wipe is called. Deaths after this time are the end of the pull.
        if p.wipe_called == nil and #members >= 5 and alive_n <= math.max(1, math.floor(0.1 * #members)) and #p.deaths > 0 then
            p.wipe_called = secs
        end
        if not unit then return end
        local target_u = live.boss_target_unit or (unit .. "target")
        local who = RaidTools.aggro_step(live.aggro, Client.unit_name(api, target_u), tanks, in_raid_fn)
        if next(tanks) == nil and live.aggro.first then p.tank_guess = live.aggro.first end
        if who and #p.aggro < RaidTools.RECAP_LIST_MAX then
            p.aggro[#p.aggro + 1] = {secs = secs, name = who}
        end
    end
    -- Buffs of the members: {[name] = {[aura name] = true}}. The game is read at most once each second, and only
    -- when the Groups page asks for it. A member with no entry was not scanned (offline). A member is read again
    -- only when a UNIT_AURA of the unit came (see aura_stamp), else after AURA_MAX_AGE seconds. buff_ver counts
    -- each change of the table.
    local buff_value, buff_meta, buff_at, buff_pass, buff_ver = {}, {}, nil, 0, 0
    local buff_scan = {}
    local function same_set(a, b)
        for k in pairs(a) do if not b[k] then return false end end
        for k in pairs(b) do if not a[k] then return false end end
        return true
    end
    -- The demo raid auras stay with the player. Dusk Fen is the only priest and is offline, so Spirit and Shadow
    -- Protection are gray, and Fortitude is still up. Gift of the Wild is not up, but two Druids can give it.
    -- The party buffs follow the groups: each member of a group has a party buff when a member of that group can give it.
    local DEMO_BUFFS = {}
    local function demo_buffs(names, auras) for _, name in ipairs(names) do DEMO_BUFFS[name] = auras end end
    demo_buffs({"Alder Stone", "Blair Oak", "Casey Reed", "Drew Vale", "Erin Moss"},
        {"Prayer of Fortitude", "Arcane Brilliance", "Battle Shout", "Devotion Aura", "Greater Blessing of Kings"})
    demo_buffs({"Fern Ash", "Moss Vale", "Pine Marsh"},
        {"Prayer of Fortitude", "Arcane Brilliance", "Windfury Totem", "Leader of the Pack", "Greater Blessing of Might"})
    demo_buffs({"Rook Dale", "Zed"}, {"Arcane Brilliance", "Windfury Totem", "Leader of the Pack"})
    demo_buffs({"Reed Holt"}, {"Prayer of Fortitude", "Arcane Brilliance"})
    function rt:buff_auras(members)
        if ctx.demo() then
            local value = {}
            local specs = ctx.roster_specs and ctx.roster_specs() or nil
            local party_buffs = {}
            for _, b in ipairs(RaidTools.BUFFS) do if b.scope == "party" then party_buffs[#party_buffs + 1] = b end end
            local givers = {}
            for _, m in ipairs(members) do
                local g = m.subgroup or 1
                givers[g] = givers[g] or {}
                for _, b in ipairs(party_buffs) do
                    if not givers[g][b] and buff_giver(m, b, specs) then givers[g][b] = true end
                end
            end
            for _, m in ipairs(members) do
                if m.online ~= false then
                    local set = {}
                    for _, aura in ipairs(DEMO_BUFFS[m.name] or {}) do
                        if not PARTY_ONLY_AURA[aura] then set[aura] = true end
                    end
                    for _, b in ipairs(party_buffs) do
                        if givers[m.subgroup or 1][b] then set[b.auras[1]] = true end
                    end
                    value[m.name] = set
                end
            end
            return value
        end
        local t = now()
        if buff_at and t - buff_at < 1 then return buff_value end
        buff_at = t
        buff_pass = buff_pass + 1
        local self_name = info().self_name
        for _, m in ipairs(members) do
            if m.online ~= false and m.index then
                local unit = raid_unit(m)
                local meta = buff_meta[m.name]
                if not meta then meta = {}; buff_meta[m.name] = meta end
                meta.pass = buff_pass
                local stamp = aura_on and aura_stamp(unit, m.name == self_name) or nil
                local old = buff_value[m.name]
                if not (old and stamp and meta.unit == unit and meta.stamp == stamp and t - meta.at < AURA_MAX_AGE) then
                    Client.unit_buffs(api, unit, buff_scan)
                    if not old or not same_set(old, buff_scan) then
                        buff_value[m.name], buff_scan = buff_scan, {}
                        buff_ver = buff_ver + 1
                    else
                        for name in pairs(buff_scan) do buff_scan[name] = nil end
                    end
                    meta.unit, meta.stamp, meta.at = unit, stamp, t
                end
            end
        end
        for name in pairs(buff_value) do
            if buff_meta[name].pass ~= buff_pass then buff_value[name], buff_meta[name] = nil, nil; buff_ver = buff_ver + 1 end
        end
        return buff_value
    end

    -- Planned groups. The plan comes from the guild calendar (ctx.calendar_events). The demo has one raid night of its own, and
    -- its edits stay in memory.
    rt.demo_plan = {planned_groups = {}}
    local function demo_events()
        if not rt.demo_event_list then
            local options = {tank = {}, healer = {}, dps = {}}
            for i, n in ipairs(DEMO_RAID) do
                local key = (n.role == "MAINTANK" or n.group_role == "TANK") and "tank" or (n.group_role == "HEALER" and "healer" or "dps")
                table.insert(options[key], {name = n[1], character = n[1], seq = i, class = n[2]:lower(), seat = ""})
            end
            rt.demo_event_list = {{id = "demo", kind = "raid", status = "published", title = "Demo raid night", starts_at = 1, ends_at = 2,
                local_date = "2026-12-10", local_time = "19:00", options = {{id = "tank", confirmed_rows = options.tank},
                    {id = "healer", confirmed_rows = options.healer}, {id = "dps", confirmed_rows = options.dps}}}}
        end
        return rt.demo_event_list
    end
    local function calendar_events()
        if ctx.demo() then return demo_events() end
        return ctx.calendar_events and ctx.calendar_events() or {}
    end

    -- What the Groups page shows, without the page: the roster, the roles, the buffs, the combat state, the plan and its
    -- clock. The page reads the buffs and the roster again every 2 seconds, but it draws again only when this changes.
    -- The last read is kept in a list, so a read allocates nothing.
    local groups_sig, groups_sig_n, groups_sig_prev, groups_sig_same = {}, 0, 0, true
    local function sig_put(value)
        groups_sig_n = groups_sig_n + 1
        if groups_sig[groups_sig_n] ~= value then groups_sig[groups_sig_n] = value; groups_sig_same = false end
    end
    local function groups_changed()
        groups_sig_n, groups_sig_same = 0, true
        local demo = ctx.demo()
        sig_put(demo); sig_put(Client.in_combat(api)); sig_put(role_version); sig_put(roster_ver); sig_put(rt.planned_id)
        sig_put(calendar_events()); sig_put(math.floor(Client.now(api) / 60))
        local members = role_members()
        local roles = rt:roles()
        -- A party has no raid roster, so a change of the party leader shows only here.
        sig_put(not demo and can_invite_players())
        sig_put(#members)
        for _, m in ipairs(members) do
            local known = roles[m.name]
            sig_put(m.name); sig_put(m.subgroup); sig_put(m.online); sig_put(m.rank); sig_put(known and known.role)
        end
        if not demo then
            sig_put(Client.in_group(api))
            if #members > 0 then rt:buff_auras(members); sig_put(buff_ver) end
        end
        if groups_sig_n ~= groups_sig_prev then
            for i = groups_sig_n + 1, groups_sig_prev do groups_sig[i] = nil end
            groups_sig_prev, groups_sig_same = groups_sig_n, false
        end
        return not groups_sig_same
    end
    local function plan_prefs() return ctx.demo() and rt.demo_plan or prefs() end
    -- The plan of the chosen raid (or the next one) and how many raids can be planned.
    local function planned_plan()
        local demo = ctx.demo() == true
        local events = calendar_events()
        local at = not demo and Client.now(api) or nil
        local p = plan_prefs()
        local pg = type(p) == "table" and type(p.planned_groups) == "table" and p.planned_groups or nil
        local sources = role_sources()
        local pc = rt._plan_cache
        if pc and pc.demo == demo and pc.events == events and pc.events_n == #events
            and pc.pg == pg and pc.planned_id == rt.planned_id and pc.plan_ver == (rt._plan_ver or 0)
            and pc.sources == sources
            and (not pc.event_id or (pg and pg[pc.event_id] or nil) == pc.event_edits)
            and (at == nil or (at >= pc.valid_from and at <= pc.valid_until))
        then
            return pc.plan, pc.choices
        end
        local open = RaidTools.planned_events(events, at)
        local plan = RaidTools.build_planned_groups(events, p, rt.planned_id, {now = at, sources = sources})
        local valid_from, valid_until = -math.huge, math.huge
        if at and at > 0 then
            for i = 1, #events do
                local e = events[i]
                if type(e) == "table" and e.kind == "raid" and e.status ~= "cancelled" then
                    local ea = e.ends_at or 0
                    if ea >= at then
                        if ea < valid_until then valid_until = ea end
                    elseif ea + 1 > valid_from then
                        valid_from = ea + 1
                    end
                end
            end
        end
        local eid = plan and plan.event and plan.event.id or nil
        rt._plan_cache = {
            demo = demo, events = events, events_n = #events, pg = pg,
            planned_id = rt.planned_id, plan_ver = rt._plan_ver or 0, sources = sources,
            event_id = eid, event_edits = eid and pg and pg[eid] or nil,
            valid_from = valid_from, valid_until = valid_until,
            plan = plan, choices = #open,
        }
        return plan, #open
    end
    local function plan_view(data, plan, live)
        data.groups, data.coverage = {}, nil
        if not plan then
            data.title = "No raid sign-ups to plan from."
            data.hint = "A raid in the guild calendar with confirmed sign-ups makes the plan."
            return
        end
        local sources = role_sources()
        local list = RaidTools.planned_members(plan)
        for _, m in ipairs(list) do
            m.tq_role, m.tq_role_source = RaidTools.role_of(m, sources)
            data.groups[m.subgroup] = data.groups[m.subgroup] or {}
            table.insert(data.groups[m.subgroup], m)
        end
        data.counts = RaidTools.role_counts(list, sources)
        local e = plan.event
        local when = ""
        if e.local_date then
            local months = {"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"}
            local _, m, d = tostring(e.local_date):match("^(%d+)-(%d+)-(%d+)$")
            local mname = m and months[tonumber(m)]
            when = mname and (mname .. " " .. tonumber(d)) or tostring(e.local_date)
            if e.local_time and e.local_time ~= "" then when = when .. " " .. e.local_time end
        end
        local capacity = 0
        for _, option in ipairs(e.options or {}) do
            if type(option.capacity) ~= "number" then capacity = nil; break end
            capacity = capacity + option.capacity
        end
        local raid_plan = e.kind == "raid" and e.unofficial == false and e.optional == false and capacity == 40
        data.title = e.title .. (when ~= "" and ("  " .. CODE.mut .. when .. "|r") or "")
            .. (raid_plan and "  " .. CODE.mut .. "Plan: Onyx + Amber|r" or "")
        -- The raid buffs come from the auras that the players have now. The party buffs come from the groups of the plan: the
        -- party auras that the players have now belong to the groups of now, so they are left out.
        local live_auras, by_key, auras = rt:buff_auras(live), {}, {}
        for _, m in ipairs(live) do by_key[RaidTools.plan_key(m.name)] = m end
        for _, m in ipairs(list) do
            local here = by_key[m.key]
            if here and live_auras[here.name] then
                local kept = {}
                for aura in pairs(live_auras[here.name]) do if not PARTY_ONLY_AURA[aura] then kept[aura] = true end end
                auras[m.key] = kept
            end
        end
        data.coverage = RaidTools.buff_coverage(list, auras, ctx.roster_specs and ctx.roster_specs() or nil)
        -- A loaded layout keeps its name here until the plan changes by hand (the saved map is then a new table).
        local loaded = rt.loaded_layout
        local stored = type(plan_prefs().planned_groups) == "table" and plan_prefs().planned_groups[plan.event.id] or nil
        local label = (loaded and stored == loaded.map and plan.edited_locally) and ("Layout: " .. loaded.name .. ".") or "Local changes saved."
        local note = plan.edited_locally and (CODE.accent .. label .. "|r Click Apply layout in Now to move players.") or "Pre-raid layout from confirmed sign-ups."
        if #plan.overflow > 0 then note = note .. "  " .. CODE.fail .. #plan.overflow .. " sign-ups do not fit in 8 groups.|r" end
        local unlinked = RaidTools.unlinked_count(plan)
        if unlinked > 0 then note = note .. "  " .. CODE.fail .. unlinked .. " with no linked character.|r" end
        data.hint = note
    end

    -- Raid groups and invites.
    local function group_data()
        local data = {groups = {}, title = "", party = false}
        local members = role_members()
        if ctx.demo() then
            data.title = "Demo raid"
        else
            local in_raid = read_roster()
            data.totems_only = in_raid and not is_lead()
            data.party = not in_raid and Client.in_group(api)
            data.title = in_raid and "Raid" or "Join or start the raid group to arrange groups."
        end
        rt:roles()
        local sources = role_sources()
        data.counts = RaidTools.role_counts(members, sources)
        if #members > 0 then
            data.title = ""
        end
        for _, m in ipairs(members) do
            local g = m.subgroup or 1
            data.groups[g] = data.groups[g] or {}
            table.insert(data.groups[g], m)
        end
        if #members > 0 then
            rt._cov_buf = rt._cov_buf or {}
            data.coverage = RaidTools.buff_coverage(members, rt:buff_auras(members), ctx.roster_specs and ctx.roster_specs() or nil, rt._cov_buf)
        end
        local plan, choices = planned_plan()
        data.plan, data.plan_choices = plan, choices
        data.mode = rt.groups and rt.groups.mode == "planned" and "planned" or "now"
        data.off = RaidTools.plan_diff(members, plan)
        data.can_move = ctx.demo() or is_lead() == true
        data.can_invite = plan ~= nil and #plan.rows > 0 and (ctx.demo() or can_invite_players())
        data.invite_pending = data.can_invite and RaidTools.plan_invites(plan, members, info().self_name) or {}
        data.unlinked = RaidTools.unlinked_count(plan)
        if data.mode == "planned" then
            plan_view(data, plan, members)
        elseif data.off > 0 then
            data.hint = data.off .. (data.off == 1 and " player is" or " players are") .. " not in their planned group."
        end
        return data
    end

    rt.group_data = group_data
    local function open_checks(tab)
        rt.pending_checks_tab = tab and (tab == "mine_or_pull" and "pull" or tab) or nil
        ctx.open_checks()
    end
    local slot_ids = {}
    for _, g in ipairs(RaidTools.GEAR_SLOTS) do slot_ids[#slot_ids + 1] = g.slot end
    local function own_gear()
        local rows = Client.read_gear(api, slot_ids)
        local buffs = Client.weapon_buffs(api)
        for _, row in ipairs(rows) do
            local qhex = row.quality and quality_hex(row.quality)
            if qhex then row.color = "ff" .. qhex end
            if row.enchant_name then row.enchant_text = row.enchant_name
            elseif (row.enchant_id or 0) > 0 then row.enchant_text, row.enchant_muted = "Enchant #" .. row.enchant_id, true end
            if (row.slot == 16 or row.slot == 17) and row.item_id then
                local b = row.slot == 16 and buffs.main or buffs.off
                row.buff = row.weapon_buff or (b and ("Weapon buff (" .. b.minutes .. " min)")) or nil
            end
        end
        local summary = RaidTools.gear_flags(rows)
        return rows, summary, buffs
    end
    -- The readiness of this player for the shown boss. With no copy of its strategy there is no verdict on the rules.
    local function own_readiness(with_kit, gear)
        local rules = current_rules()
        if not gear then gear = select(2, own_gear()) end
        local facts = own_facts()
        local mine = RaidTools.my_readiness(not rules.missing and RaidTools.evaluate(rules, facts) or nil, gear)
        if with_kit then mine.kit = RaidTools.kit_facts(facts) end
        return mine
    end
    -- The table rows of a reply, judged with this PC's item data. Item data can arrive later.
    local function gear_entries(raw, buffs)
        local entries = {}
        for _, slot in ipairs(raw) do
            local e = {slot = slot.slot, item_id = slot.item_id, enchant_id = slot.enchant_id, durability = slot.durability}
            if e.item_id then
                local b = Client.item_basics(api, e.item_id)
                e.name, e.level, e.equip_loc, e.subclass_id = b.name, b.level, b.equip_loc, b.subclass_id
                local qhex = b.quality and quality_hex(b.quality)
                e.color = qhex and ("ff" .. qhex) or nil
                e.link = b.link
                if (e.enchant_id or 0) > 0 then
                    e.enchant_text = Client.enchant_name(api, e.item_id, e.enchant_id)
                    if not e.enchant_text then e.enchant_text, e.enchant_muted = "Enchant #" .. e.enchant_id, true end
                end
                local wb = buffs and (e.slot == 16 and buffs.main or e.slot == 17 and buffs.off) or nil
                if wb and wb.id > 0 then e.buff = "Weapon buff (" .. wb.minutes .. " min)" end
            end
            entries[#entries + 1] = e
        end
        local summary = RaidTools.gear_flags(entries)
        return entries, summary
    end
    local function finish_gear_row(row)
        row.entries, row.summary = gear_entries(row.raw, row.buffs)
        row.fix, row.look = row.summary.fix, row.summary.look
        row.ilvl = RaidTools.item_level(row.entries)
    end
    local function gear_rows()
        local g = rt.gear
        if not g then return {} end
        -- A complete reply does not change. Refresh item details on arrival and
        -- once a second in case the client did not send an item event.
        local t = Client.monotonic(api)
        local refresh = not t or not g.refresh_at or t >= g.refresh_at
        if refresh and t then g.refresh_at = t + 1 end
        for _, r in ipairs(g.rows) do
            if r.answered and (refresh or not r.entries) then finish_gear_row(r) end
        end
        table.sort(g.rows, function(a, b)
            if a.answered ~= b.answered then return a.answered end
            if a.answered then
                if a.fix ~= b.fix then return a.fix > b.fix end
                if a.look ~= b.look then return a.look > b.look end
            end
            return a.name < b.name
        end)
        return g.rows
    end

    local actions = {}
    function actions.show_boss(item) ctx.show_boss(item) end
    function actions.groups_changed() rt:render_groups() end
    -- Keeps the local plan of the raid event: {[row.key] = group}.
    local function store_plan(plan, map)
        local store = plan_prefs()
        if type(store.planned_groups) ~= "table" then store.planned_groups = {} end
        -- A plan of a raid that is not in the calendar any more is not kept.
        local known = {}
        for _, e in ipairs(calendar_events()) do known[e.id] = true end
        for id in pairs(store.planned_groups) do if not known[id] then store.planned_groups[id] = nil end end
        store.planned_groups[plan.event.id] = map
        rt.layout = nil
        rt._plan_ver = (rt._plan_ver or 0) + 1
    end
    -- Planned view: a click changes the plan only. The plan is kept on this PC for the raid event.
    function actions.planned_click(member, group)
        local view = rt.groups
        local pick = view.pick
        if not pick then
            if member then view.pick = member end
            rt:render_groups()
            return
        end
        view.pick = nil
        if member and member.key == pick.key then rt:render_groups() return end
        local plan = planned_plan()
        local map, why = RaidTools.plan_edit(plan, pick.key, member and member.key, group)
        if not map then
            if why == "full" then ctx.message("Group " .. group .. " is full. Move one player out first.") end
            rt:render_groups()
            return
        end
        store_plan(plan, map)
        rt:render_groups()
    end
    function actions.plan_key()
        local plan = planned_plan()
        return plan and plan.event.id or nil
    end
    function actions.reset_plan()
        local plan = planned_plan()
        local store = plan_prefs()
        if plan and type(store.planned_groups) == "table" then store.planned_groups[plan.event.id] = nil end
        rt.layout = nil
        rt._plan_ver = (rt._plan_ver or 0) + 1
        if rt.groups then rt.groups.pick = nil end
        rt:render_groups()
    end
    -- The next raid event in the list, and back to the first one after the last.
    function actions.next_plan()
        local plan = planned_plan()
        local list = RaidTools.planned_events(calendar_events(), not ctx.demo() and Client.now(api) or nil)
        if not plan or #list < 2 then return end
        local at = 0
        for i, e in ipairs(list) do if e.id == plan.event.id then at = i end end
        rt.planned_id = list[at % #list + 1].id
        rt.layout = nil
        if rt.groups then rt.groups.pick = nil end
        if rt.groups and rt.groups.reset then rt.groups.reset.confirm.refresh() end
        if rt.groups and rt.groups.close_layouts then rt.groups:close_layouts() end
        rt:render_groups()
    end
    -- Moves the raid into the plan: a set for a group with room, a swap for a full group. Not in combat.
    -- The game takes a move after a round trip, so a move that needs the room that an earlier move makes waits for the next
    -- roster update. Each step reads the raid again, so a step never repeats a move that the game already did.
    local function layout_stop(message)
        rt.layout = nil
        if message then ctx.message(message) end
        rt.clear_roster_cache()
        rt:render_groups()
    end
    local function layout_done_text(moved)
        return "Moved " .. count_text(moved, "player", "players") .. " to the planned groups."
    end
    -- One batch: the moves that do not need an earlier move of the same batch. Gives the expected groups, or nil when the game refuses a move.
    local function layout_batch(members, ops, layout)
        local room, touched, expect, by_index = {}, {}, {}, {}
        for _, m in ipairs(members) do
            room[m.subgroup or 1] = (room[m.subgroup or 1] or 0) + 1
            by_index[m.index] = m
        end
        for _, op in ipairs(ops) do
            if touched[op.index] or (op.other and touched[op.other]) then break end
            if op.kind == "set" then
                if (room[op.group] or 0) >= RaidTools.GROUP_SIZE then break end
                if not Client.set_subgroup(api, op.index, op.group) then return nil end
                room[op.group] = (room[op.group] or 0) + 1
                expect[op.index] = op.group
                layout.moved[op.name] = true
            else
                if not Client.swap_subgroup(api, op.index, op.other) then return nil end
                expect[op.index], expect[op.other] = by_index[op.other].subgroup or 1, by_index[op.index].subgroup or 1
                layout.moved[op.name], layout.moved[op.other_name] = true, true
            end
            touched[op.index] = true
            if op.other then touched[op.other] = true end
        end
        return expect
    end
    local function layout_run()
        local layout = rt.layout
        for _ = 1, 25 do
            if not layout or rt.layout ~= layout then return end
            local moved = 0
            for _ in pairs(layout.moved) do moved = moved + 1 end
            if Client.in_combat(api) then return layout_stop("Apply layout stopped: combat started. " .. layout_done_text(moved)) end
            if not is_lead() then return layout_stop("Apply layout stopped: you are not raid lead or assist now. " .. layout_done_text(moved)) end
            rt.clear_roster_cache()
            local members = role_members()
            if layout.expect then
                local at = {}
                for _, m in ipairs(members) do at[m.index] = m.subgroup or 1 end
                for index, group in pairs(layout.expect) do
                    if at[index] ~= group then
                        if now() >= layout.give_up then return layout_stop("The game did not finish the moves. " .. layout_done_text(moved) .. " Click Apply layout again.") end
                        return
                    end
                end
                layout.expect = nil
            end
            local plan = planned_plan()
            local ops = plan and RaidTools.layout_moves(members, plan) or {}
            if #ops == 0 then return layout_stop(layout_done_text(moved)) end
            local expect = layout_batch(members, ops, layout)
            if not expect then return layout_stop("The game refused a move. Try again after combat.") end
            layout.expect, layout.give_up = expect, now() + 3
        end
    end
    rt.layout_run = layout_run
    function actions.apply_layout()
        if Client.in_combat(api) then ctx.message("Wait for combat to end.") return end
        local demo = ctx.demo()
        if not demo and not is_lead() then ctx.message("You need raid lead or assist to move players.") return end
        local plan = planned_plan()
        if not plan then ctx.message("There are no sign-ups to plan from.") return end
        local members = role_members()
        local ops = RaidTools.layout_moves(members, plan)
        if #ops == 0 then ctx.message("Everyone is in the planned group.") return end
        if not demo then
            rt.layout = {moved = {}}
            layout_run()
            return
        end
        local moved = {}
        for _, op in ipairs(ops) do
            local a, b
            for _, m in ipairs(members) do
                if m.index == op.index then a = m elseif op.other and m.index == op.other then b = m end
            end
            if op.kind == "set" then a.subgroup = op.group else a.subgroup, b.subgroup = b.subgroup, a.subgroup end
            moved[op.name] = true
            if op.other_name then moved[op.other_name] = true end
        end
        local count = 0
        for _ in pairs(moved) do count = count + 1 end
        ctx.message("Demo: moved " .. count_text(count, "player", "players") .. " to the planned groups.")
        rt.clear_roster_cache()
        rt:render_groups()
    end

    -- Saved layouts: 10 at most, kept on this PC (prefs.group_layouts). The demo keeps its own in memory.
    local function layout_list(create)
        local store
        if ctx.demo() then
            rt.demo_layouts = rt.demo_layouts or {}
            store = rt.demo_layouts
        else
            local ui = prefs()
            if type(ui.group_layouts) ~= "table" then
                if not create then return {} end
                ui.group_layouts = {}
            end
            store = ui.group_layouts
        end
        for i = #store, 1, -1 do
            local e = store[i]
            if type(e) ~= "table" or type(e.name) ~= "string" or type(e.groups) ~= "table" then table.remove(store, i) end
        end
        return store
    end
    local function planned_tab() return rt.groups ~= nil and rt.groups.mode == "planned" end
    function actions.layouts() return layout_list(false) end
    -- The name that the Save box starts with: the raid title on Planned, else "Layout <n>".
    function actions.layout_default_name()
        local plan = planned_tab() and planned_plan() or nil
        if plan then
            local name = RaidTools.layout_name(plan.event.title)
            if name ~= "" then return name end
        end
        return "Layout " .. (#layout_list(false) + 1)
    end
    -- Saves the groups of the tab: the plan on Planned, the raid now (the demo groups in the demo) on Now. Gives true when it saved.
    function actions.save_layout(text)
        local name = RaidTools.layout_name(text)
        if name == "" then ctx.message("Type a name for the layout.") return false end
        local source
        if planned_tab() then source = planned_plan() else source = role_members() end
        local layout = RaidTools.make_layout(name, source, Client.now(api))
        if not layout then ctx.message("No players are in groups, so there is nothing to save.") return false end
        local ok = RaidTools.save_layout(layout_list(true), layout)
        if not ok then ctx.message("You can keep " .. RaidTools.MAX_LAYOUTS .. " layouts. Delete one first.") return false end
        ctx.message("Saved layout " .. layout.name .. ".")
        return true
    end
    function actions.delete_layout(name)
        if RaidTools.delete_layout(layout_list(false), name) then ctx.message("Deleted layout " .. name .. ".") end
    end
    -- Writes the layout as the local plan of the raid. The players move only with Apply layout. Planned tab only.
    function actions.load_layout(name)
        local layout
        for _, e in ipairs(layout_list(false)) do if e.name == name then layout = e end end
        local plan = layout and planned_tab() and planned_plan() or nil
        if not plan then return end
        local map, count = RaidTools.layout_edits(plan, layout)
        if count == 0 then ctx.message("Nobody in " .. layout.name .. " signed up for this raid.") return end
        store_plan(plan, map)
        rt.loaded_layout = {map = map, name = layout.name}
        if rt.groups then rt.groups.pick = nil end
        ctx.message("Loaded " .. layout.name .. ": " .. count_text(count, "player", "players") .. " placed.")
        rt:render_groups()
    end
    -- Invites the confirmed sign-ups of the planned raid who are not in the raid. A party becomes a raid first.
    function actions.invite_confirmed()
        if Client.in_combat(api) then ctx.message("Wait for combat to end.") return end
        local demo = ctx.demo()
        local i = info()
        if not demo and not can_invite_players() then
            ctx.message(i.in_raid and "You need raid lead or assist to invite players." or "Only the party leader can invite players.")
            return
        end
        local plan = planned_plan()
        if not plan or #plan.rows == 0 then ctx.message("There are no confirmed sign-ups to invite.") return end
        local party = not demo and not i.in_raid and Client.in_group(api)
        local names = RaidTools.plan_invites(plan, role_members(), i.self_name, party and Client.party_names(api) or nil)
        if #names == 0 then
            local unlinked = RaidTools.unlinked_count(plan)
            ctx.message(unlinked > 0 and (count_text(unlinked, "sign-up has", "sign-ups have") .. " no linked character. Invite by name.")
                or "Everyone who signed up is already in the raid.")
            return
        end
        -- A second click before the group is a raid must not queue the same players again.
        if not demo and rt.pending_invites and #rt.pending_invites > 0 then
            local waiting, fresh = {}, {}
            for _, p in ipairs(rt.pending_invites) do waiting[RaidTools.plan_key(p.name)] = true end
            for _, name in ipairs(names) do if not waiting[RaidTools.plan_key(name)] then fresh[#fresh + 1] = name end end
            if #fresh == 0 then ctx.message("These players are already in the invite queue.") return end
            names = fresh
        end
        if demo then ctx.message("Demo: would invite " .. #names .. (#names == 1 and " player." or " players.")) return end
        local convert = not i.in_raid and prefs().auto_convert_raid ~= false
        -- A party holds 5 players. More invites need a raid, and the raid exists only after the game has converted the group.
        local direct, queued = names, {}
        if convert and party then
            direct, queued = {}, names
            Client.convert_to_raid(api)
        elseif convert and #names > 4 then
            direct, queued = {}, {}
            for index, name in ipairs(names) do table.insert(index <= 4 and direct or queued, name) end
        end
        local n = 0
        for _, name in ipairs(direct) do if Client.invite(api, name) then n = n + 1 end end
        -- A lead who is alone has no party to convert yet. The group becomes a raid when the first invitee joins (rt:on_tick).
        if convert and not party and n > 0 then rt.convert_until = now() + 120 end
        rt.pending_invites = rt.pending_invites or {}
        for _, name in ipairs(queued) do
            rt.pending_invites[#rt.pending_invites + 1] = {name = name, at = now() + 0.5, give_up = now() + 60, convert = true}
        end
        local text = "Invited " .. n .. (n == 1 and " player." or " players.") .. (n < #direct and (" " .. (#direct - n) .. " could not be invited.") or "")
        if #queued > 0 then
            text = (n > 0 and text .. " " or "") .. "Waiting for the raid to form before inviting " .. count_text(#queued, "player", "players") .. "."
        end
        ctx.message(text)
        rt.clear_roster_cache()
        rt:render_groups()
    end
    function actions.group_click(member, group)
        if rt.groups and rt.groups.mode == "planned" then return actions.planned_click(member, group) end
        if Client.in_combat(api) then ctx.message("Wait for combat to end.") return end
        local view = rt.groups
        if not view then return end
        local pick = view.pick
        if not pick then
            if member then view.pick = member end
            rt:render_groups()
            return
        end
        view.pick = nil
        if member and member.name == pick.name then rt:render_groups() return end
        if not ctx.demo() and not is_lead() then ctx.message("You need raid lead or assist to move players.") rt:render_groups() return end
        -- A raid index goes stale when the roster changes. The move looks up each player by name now.
        local function current(name)
            for _, m in ipairs(select(2, read_roster()) or {}) do if m.name == name then return m end end
        end
        if not ctx.demo() then rt.clear_roster_cache() end
        if member then
            if ctx.demo() then pick.subgroup, member.subgroup = member.subgroup, pick.subgroup
            else
                local a, b = current(pick.name), current(member.name)
                if not a or not b then ctx.message("That player left the raid.")
                elseif not Client.swap_subgroup(api, a.index, b.index) then ctx.message("The game refused the move. Try again after combat.") end
            end
        else
            local count = 0
            for _, m in ipairs(ctx.demo() and rt.demo_groups or select(2, read_roster()) or {}) do if m.subgroup == group then count = count + 1 end end
            local now_member = not ctx.demo() and current(pick.name) or nil
            if not ctx.demo() and not now_member then ctx.message("That player left the raid.")
            elseif count >= 5 then ctx.message("Group " .. group .. " is full. Move one player out first.")
            elseif ctx.demo() then pick.subgroup = group
            elseif not Client.set_subgroup(api, now_member.index, group) then ctx.message("The game refused the move. Try again after combat.") end
        end
        rt:render_groups()
    end
    -- Drag and drop uses the click paths above: a drag start picks the player, a drop is the second click.
    function actions.drag_begin(member)
        local view = rt.groups
        if not view then return false end
        if view.mode ~= "planned" and Client.in_combat(api) then ctx.message("Wait for combat to end.") return false end
        view.pick = member
        rt:render_groups()
        return true
    end
    -- The target is the row under the cursor (member, or nil for an empty row) in its group. No group means nothing: cancel.
    function actions.drag_drop(pick, from_group, member, group)
        local view = rt.groups
        if not view then return end
        view.pick = nil
        if not group or (not member and group == from_group) then rt:render_groups() return end
        view.pick = pick
        actions.group_click(member, group)
        view.pick = nil
    end
    local function apply_names(text, action)
        local n = 0
        for raw in tostring(text):gmatch("[^,;]+") do
            local name = raw:gsub("^%s+", ""):gsub("%s+$", "")
            if name ~= "" and not name:find("[|%c]") and action(api, name) then n = n + 1 end
        end
        return n
    end
    function actions.invite_names(text)
        if Client.in_combat(api) then ctx.message("Wait for combat to end.") return end
        local n = apply_names(text, function(api, name) return ctx.demo() or Client.invite(api, name) end)
        if n > 0 then ctx.message((ctx.demo() and "Demo: would invite " or "Invited ") .. n .. (n == 1 and " player." or " players.")) end
    end
    function actions.make_raid()
        if ctx.demo() then ctx.message("Demo: the party would become a raid.") return end
        if not Client.convert_to_raid(api) then ctx.message("Only the party leader can make a raid.") end
        rt:render_groups()
    end
    function actions.toggle_whisper_invite()
        if ctx.demo() then ctx.message("The demo does not change your settings.") return end
        prefs().whisper_invite = not prefs().whisper_invite
        ctx.message(prefs().whisper_invite and "Guild members who whisper \"inv\" get an invite." or "Whisper invites are off.")
        rt:render_groups()
    end
    function actions.promote_names(text)
        if ctx.demo() then ctx.message("Demo: these players would get assist.") return end
        if info().self_rank ~= 2 then ctx.message("Only the raid leader can give assist.") return end
        local n = apply_names(text, Client.promote_assistant)
        ctx.message("Gave assist to " .. n .. (n == 1 and " player." or " players."))
    end
    function rt:role_target(value, by_id)
        local in_raid, members, roster = read_roster()
        if not in_raid then return end
        local seen, found, identity = {}, nil, nil
        for _, member in ipairs(members) do
            local id = Totems.identity(member.name, member.realm, roster.self_realm)
            local key = lower_key(member.name)
            seen[key] = (seen[key] or 0) + 1
            if (by_id and id == value) or (not by_id and key == lower_key(value)) then
                found, identity = member.name, id
            end
        end
        if found and seen[lower_key(found)] == 1 then return found, identity end
    end

    function rt:apply_role(name, clean)
        local store = ctx.demo() and rt.demo_overrides or role_store()
        store[lower_key(name)] = clean and {role = clean, at = Client.now(api)} or nil
        role_version, roles_cache = role_version + 1, nil
        rt._sources_cache, rt._plan_cache = nil, nil
        self._tick_dirty, self.overview_at = true, nil
        self:render_groups()
        self:render()
        if ctx.roles_changed then ctx.roles_changed() end
    end

    function actions.set_role(name, role)
        if Client.in_combat(api) then ctx.message("Wait for combat to end.") return false end
        if not ctx.demo() and not is_lead() then ctx.message("Only the raid lead and assistants can set a role.") return false end
        local clean = RaidTools.normalize_role(role)
        if not ctx.demo() and ctx.enabled("groups") then
            local _, id = rt:role_target(name, false)
            if id and not Client.send_raid_tools_message(api, "O1|" .. id .. "|" .. (clean or "auto")) then
                ctx.message("Role saved here. The raid did not get the change.")
            end
        end
        rt:apply_role(name, clean)
        return true
    end
    local AUTO_WORDS = {tank = "tank", healer = "healer", dps = "DPS"}
    function actions.role_click(member, anchor)
        if Client.in_combat(api) then ctx.message("Wait for combat to end.") return end
        if not ctx.demo() and not is_lead() then ctx.message("Only the raid lead and assistants can set a role.") return end
        local sources = role_sources()
        local current = sources.overrides[lower_key(member.name)]
        sources.overrides = {}
        local auto = RaidTools.role_of(member, sources)
        local rows = {{text = "Role of " .. member.name, header = true}}
        for _, role in ipairs(RaidTools.ROLES) do
            rows[#rows + 1] = {text = RaidTools.ROLE_NAMES[role], active = current == role, action = function() actions.set_role(member.name, role) end}
        end
        rows[#rows + 1] = {text = "Automatic: " .. (auto and AUTO_WORDS[auto] or "no role"), active = current == nil,
            action = function() actions.set_role(member.name, nil) end}
        if rt.menu then rt.menu:toggle(anchor, rows, 190) end
    end
    function actions.run_addons()
        if Client.chat_lockdown(api) then ctx.message("The game blocks addon messages now.") return end
        local t = now()
        if rt.addons and t < rt.addons.ends then return end
        local nonce = string.format("%04d", math.random(0, 9999))
        local rules = current_rules()
        -- Answers are compared with the boss of this check, also when the lead picks another boss before they come.
        local a = {nonce = nonce, ends = t + RaidTools.ADDON_WAIT, rows = {}, by_name = {}, rules = {base = rules.base, id = rules.strategy_id or rules.id}}
        local demo = ctx.demo()
        if not demo and not is_lead() then ctx.message("Only the raid lead and assistants can run an addon check.") return end
        local members = role_members()
        if not demo then
            local query = RaidTools.encode_query(nonce, rules)
            if not query or not Client.send_raid_tools_message(api, "V1" .. query:sub(3)) then ctx.message("Could not start the addon check. Try again.") return end
        end
        local me = ctx.demo() and "Alder Stone" or info().self_name
        for _, m in ipairs(members) do
            local row = {name = m.name, colored_name = colored(m.name, m.class)}
            a.rows[#a.rows + 1] = row
            a.by_name[m.name] = row
        end
        if me and not a.by_name[me] then
            local row = {name = me, colored_name = colored(me, ctx.player_class())}
            a.rows[#a.rows + 1] = row
            a.by_name[me] = row
        end
        local mine = a.by_name[me]
        if mine then
            mine.version = Client.ADDON_VERSION
            mine.strategy = rules.base and "--" or (rules.missing and "missing") or "up to date"
            local off = {}
            for _, name in ipairs(ctx.module_names_off()) do off[#off + 1] = ctx.module_label(name) end
            mine.off_text = #off > 0 and table.concat(off, ", ") or ""
        end
        if ctx.demo() then
            local i = 0
            a.demo_queue = {}
            for _, row in ipairs(a.rows) do
                if row ~= mine then
                    i = i + 1
                    if i % 5 ~= 2 then
                        a.demo_queue[#a.demo_queue + 1] = {at = t + 0.3 + i * 0.2, name = row.name,
                            version = i % 4 == 1 and "0.9.4" or Client.ADDON_VERSION, strategy = rules.base and "--" or (i % 3 == 0 and "old copy" or "up to date"),
                            off = i % 6 == 3 and "Raid timers" or ""}
                    end
                end
            end
        end
        rt.addons = a
        open_checks("addons")
        rt:render()
    end
    function actions.run_gear()
        if not ctx.enabled("gear_check") then ctx.message("Gear check is off. Turn it on in Settings, Raid Tools.") return end
        if Client.chat_lockdown(api) then ctx.message("The game blocks addon messages now.") return end
        local t = now()
        if rt.gear and t < rt.gear.ends then return end
        local nonce = string.format("%04d", math.random(0, 9999))
        local g = {nonce = nonce, ends = t + RaidTools.GEAR_WAIT, rows = {}, by_name = {}}
        local demo = ctx.demo()
        if not demo and not is_lead() then ctx.message("Only the raid lead and assistants can start a gear check.") return end
        local members = role_members()
        if not demo then
            if not Client.send_raid_tools_message(api, "G1|q|" .. nonce) then ctx.message("Could not start the gear check. Try again.") return end
        end
        local me = ctx.demo() and "Alder Stone" or info().self_name
        for _, m in ipairs(members) do
            if m.name ~= me then
                local row = {name = m.name, colored_name = colored(m.name, m.class), class = m.class, answered = false, raw = {}, parts = {}}
                g.rows[#g.rows + 1] = row
                g.by_name[m.name] = row
            end
        end
        if me then
            local rows, _, buffs = own_gear()
            local raw = {}
            for _, r in ipairs(rows) do raw[#raw + 1] = {slot = r.slot, item_id = r.item_id, enchant_id = r.enchant_id, durability = r.durability or 100} end
            local row = {name = me, colored_name = colored(me, ctx.demo() and "WARRIOR" or ctx.player_class()), answered = true, raw = raw, buffs = buffs, parts = {true, true}}
            g.rows[#g.rows + 1] = row
            g.by_name[me] = row
            if ctx.demo() then g.demo_queue = RaidTools.demo_gear(g, raw, t) end
        end
        rt.gear = g
        open_checks("gear")
        rt:render()
    end
    -- Some clients clear the game answers when the ready check ends, and one event can be missed. Read the status of
    -- each online raid member who is a row of the window. A status that is missing, hidden or still waiting changes
    -- nothing, so a known answer stays.
    local function read_ready_answers(check)
        local rc = check.ready_check
        if ctx.demo() or type(api.GetReadyCheckStatus) ~= "function" then return false end
        local _, members = read_roster()
        local changed = false
        for _, m in ipairs(members or {}) do
            if m.online ~= false and check.by_name[m.name] then
                local answer = Client.ready_answer(api, raid_unit(m))
                if answer ~= nil and rc.answers[m.name] ~= answer then rc.answers[m.name], changed = answer, true end
            end
        end
        return changed
    end
    function actions.run_check(opts)
        if not ctx.enabled("pull_check") then ctx.message("Pull check is off. Turn it on in Settings, Raid Tools.") return end
        local t = now()
        local why_key, why = RaidTools.check_block(rt.check, t, Client.chat_lockdown(api), rt:check_is_old())
        -- The ready check of the game takes over a running check: the game answers have no other place.
        if why_key == "running" and opts and opts.ready_check then
            why_key, why = RaidTools.check_block(nil, t, Client.chat_lockdown(api))
        end
        if why_key == "messages" then ctx.message(why) end
        if why_key then return end
        local rules = current_rules()
        if rules.missing then ctx.message("The shown strategy is not on this PC yet. Update the addon, then run the check.") return end
        rt.check_nonce = ((rt.check_nonce or math.random(0, 9999)) + 1) % 10000
        local nonce = string.format("%04d", rt.check_nonce)
        local check = {nonce = nonce, rules = rules, started = t, ends = t + RaidTools.CHECK_WAIT, rows = {}, by_name = {}, clock = clock_text()}
        -- A ready check run also keeps the answers of the game popup. The lead who started it is ready.
        if opts and opts.ready_check then check.ready_check = {answers = {}, started = t, finished = false} end
        local demo = ctx.demo()
        if not demo and not is_lead() then ctx.message("Only the raid lead and assistants can start a pull check.") return end
        local members = role_members()
        if not demo then
            local body = RaidTools.encode_query(nonce, rules)
            if not body or not Client.send_raid_tools_message(api, body) then
                -- The game ready check runs on its own. Its answers stay without the addon query.
                if not check.ready_check then ctx.message("Could not start the pull check. Try again.") return end
                check.game_only = true
                ctx.message("The pull check could not start. Game answers are still available.")
            end
        end
        local self_name = ctx.demo() and "Alder Stone" or info().self_name
        for _, m in ipairs(members) do
            if m.name ~= self_name then
                local row = {name = m.name, colored_name = colored(m.name, m.class), class = m.class, state = "none"}
                if not demo then row.offline = m.online == false end
                check.rows[#check.rows + 1] = row
                check.by_name[m.name] = row
            end
        end
        -- The lead's own row comes from this PC at once.
        local result = own_result(rules, t)
        if ctx.demo() then result.dur = 96 end
        local own_answer = RaidTools.decode_answer(RaidTools.encode_answer(nonce, rules.id, result) or "")
        if self_name and check.game_only then
            local row = {name = self_name, state = "none"}
            check.rows[#check.rows + 1], check.by_name[self_name] = row, row
        elseif own_answer and self_name then
            local row = row_from_answer(rules, self_name, ctx.demo() and "WARRIOR" or ctx.player_class(), own_answer)
            local own_kit = ctx.demo() and DEMO_CHECK_PROFILES[self_name].kit or result.kit
            row.kit = RaidTools.decode_kit(RaidTools.encode_kit(nonce, own_kit))
            check.rows[#check.rows + 1] = row
            check.by_name[self_name] = row
        end
        if check.ready_check and self_name then check.ready_check.answers[self_name] = true end
        if ctx.demo() then
            check.demo_queue = RaidTools.demo_answers(check, rules, t)
            if check.ready_check then
                for _, q in ipairs(RaidTools.demo_confirms(check, t)) do check.demo_queue[#check.demo_queue + 1] = q end
            end
        end
        RaidTools.update_shown(check, t)
        rt.check = check
        -- A manual pull check uses the hub table when the hub is open.
        local hub_open = ctx.hub_open ~= nil and ctx.hub_open() == true
        local popup = ensure_check_popup and ensure_check_popup() or rt.check_popup
        if popup and (check.ready_check or not hub_open) and prefs().check_popup ~= false then popup:render(check, t) end
        if opts and opts.hub then open_checks("pull") end
        rt:render()
    end
    function actions.pull()
        if rt.state.pull then broadcast("pullx") else broadcast("pull", pull_length()) end
        rt:render()
    end
    function actions.set_pull_length(secs)
        -- The demo shows the choice for this session only.
        if ctx.demo() then rt.demo_pull_length = secs else prefs().pull_length = secs end
        rt:render()
    end
    function actions.break_timer(secs) broadcast("break", secs) end
    function actions.stop_all()
        local raid_names = {}
        for i = #rt.state.custom, 1, -1 do
            local row = rt.state.custom[i]
            if row.own then table.remove(rt.state.custom, i) else table.insert(raid_names, 1, row.name) end
        end
        rt.state.fight = nil
        local raid_running = rt.state.pull or rt.state["break"] or #raid_names > 0
        if raid_running and not ctx.demo() and not is_lead() then
            ctx.message("Your own timers are stopped. Only the raid lead and assistants can stop raid timers.")
            return
        end
        if rt.state.pull then broadcast("pullx", nil, nil, true) end
        if rt.state["break"] then broadcast("breakx", nil, nil, true) end
        for _, name in ipairs(raid_names) do broadcast("timerx", nil, name, true) end
    end
    function actions.ready_check()
        if ctx.demo() then
            rt.state.ready_until = now() + 35
            if ctx.enabled("pull_check") and prefs().check_on_ready ~= false then actions.run_check({ready_check = true}) end
            rt:render()
            return
        end
        if not is_lead() then ctx.message("You need raid lead or assist for a ready check.") return end
        if Client.do_ready_check(api) then
            rt.state.ready_until = now() + 35
            rt:render()
        end
    end

    rt.actions = actions
    rt.menu = kit() and kit().menu(api)
    local bar_ctx = {
        menu = rt.menu, prefs = prefs, demo = ctx.demo, nights = ctx.nights, bosses = ctx.bosses, find = ctx.find,
        night_label = ctx.night_label, current_pick = ctx.current_pick, pull_length = pull_length,
        pull_running = function() return rt.state.pull ~= nil end,
        has_target = function() return Client.unit_exists(api, "target") end,
        enabled = ctx.enabled, check = function() return rt.check end, now = now,
        check_old = function() return rt:check_is_old() end,
        hub_open = function() return ctx.hub_open ~= nil and ctx.hub_open() == true end,
    }
    local hud_prefs = ctx.cooldown_prefs or prefs
    bar_ctx.hud_prefs = hud_prefs
    bar_ctx.open_window_settings = ctx.open_window_settings
    rt.timers = create_timers(api, {prefs = prefs, hud_prefs = hud_prefs, demo = ctx.demo, open_window_settings = ctx.open_window_settings})
    rt.bar = create_lead_bar(api, bar_ctx, actions)

    ensure_cooldowns = function()
        if not rt.cooldowns then
            rt.cooldowns = create_cooldowns(api, {prefs = prefs, hud_prefs = hud_prefs, demo = ctx.demo, choose = ctx.choose_cooldowns, open_window_settings = ctx.open_window_settings})
        end
        return rt.cooldowns
    end
    ensure_my_totems = function()
        if not rt.my_totems then
            rt.my_totems = create_my_totems(api, {prefs = prefs, hud_prefs = hud_prefs, demo = ctx.demo, open_window_settings = ctx.open_window_settings})
        end
        return rt.my_totems
    end
    ensure_check_popup = function()
        if not rt.check_popup then rt.check_popup = create_check_popup(api, {prefs = prefs, demo = ctx.demo, is_lead_view = function() return ctx.demo() or is_lead() end}) end
        return rt.check_popup
    end
    ensure_notice = function()
        if not rt.notice then
            rt.notice = create_notice(api, {prefs = prefs, demo = ctx.demo, now = now, click = function() open_checks("mine_or_pull") end},
                {name = "TigerQuartermasterCheckNotice", pref = "notice_frame", label = "Pull check notice", point = "BOTTOMRIGHT", x = -24, y = RaidTools.NOTICE_Y.check})
        end
        return rt.notice
    end
    ensure_pull_notice = function()
        if not rt.pull_notice then
            rt.pull_notice = create_notice(api, {prefs = prefs, demo = ctx.demo, now = now, click = function(n) rt:open_pull(n.pull_id) end},
                {name = "TigerQuartermasterPullNotice", pref = "pull_notice_frame", label = "Last pull notice", point = "BOTTOMRIGHT", x = -24, y = RaidTools.NOTICE_Y.pull})
        end
        return rt.pull_notice
    end
    local DEMO_CD_CASTS = {
        {"Alder Stone", "WARRIOR", "shieldwall", 1800},
        {"Fern Ash", "DRUID", "innervate", 360, "Drew Vale"},
        {"Blair Oak", "ROGUE", "kick", 10},
        {"Zed", "MAGE", "counterspell", 24},
        {"Drew Vale", "PALADIN", "bop", 300, "Blair Oak"},
    }
    -- Demo: made-up bars, and a made-up cast every few seconds.
    function rt:demo_cooldowns(t)
        if not self.cd_demo_roster then
            self.cds = {}
            self.cd_demo_roster = {
                {name = "Fern Ash", class = "DRUID"}, {name = "Moss Vale", class = "DRUID"}, {name = "Rook Dale", class = "WARLOCK"},
                {name = "Alder Stone", class = "WARRIOR"}, {name = "Drew Vale", class = "PALADIN"}, {name = "Pine Marsh", class = "SHAMAN"},
                {name = "Blair Oak", class = "ROGUE"}, {name = "Zed", class = "MAGE"},
            }
            local function set(player, class, key, left, target)
                local row = cd_row(player, class, key)
                row.reported, row.at, row.left, row.target = true, t, left, target
            end
            set("Fern Ash", "DRUID", "rebirth", 0); set("Moss Vale", "DRUID", "rebirth", 760, "Blair Oak")
            set("Rook Dale", "WARLOCK", "soulstone", 1440, "Alder Stone"); set("Pine Marsh", "SHAMAN", "reincarnation", 0)
            set("Alder Stone", "WARRIOR", "shieldwall", 0); set("Alder Stone", "WARRIOR", "laststand", 210)
            set("Drew Vale", "PALADIN", "layonhands", 0); set("Drew Vale", "PALADIN", "bop", 95, "Alder Stone")
            set("Fern Ash", "DRUID", "innervate", 0); set("Moss Vale", "DRUID", "innervate", 300, "Fern Ash"); set("Pine Marsh", "SHAMAN", "manatide", 0)
            set("Blair Oak", "ROGUE", "kick", 0); set("Zed", "MAGE", "counterspell", 12)
            for key in pairs(own_known) do set(info().self_name or "You", ctx.player_class(), key, 0) end
            self.cd_demo_next = t + 4
            self.cd_demo_step = 0
            self._cd_dirty = true
        end
        if t >= (self.cd_demo_next or 0) then
            self.cd_demo_step = (self.cd_demo_step or 0) + 1
            local c = DEMO_CD_CASTS[(self.cd_demo_step - 1) % #DEMO_CD_CASTS + 1]
            local row = cd_row(c[1], c[2], c[3])
            row.reported, row.at, row.left, row.target = true, t, c[4], c[5]
            self.cd_demo_next = t + 6
            self._cd_dirty = true
        end
    end
    RaidTools.choose_icon_set(function(path) return Client.texture_loads(api, path) end)
    local verified_rule_icons = {}
    local function lookup_item_icon(name) return Client.get_item_icon(api, nil, name) end
    local function rule_icon_loads(path)
        local loaded = verified_rule_icons[path]
        if loaded == nil then
            loaded = Client.texture_loads(api, path) == true
            verified_rule_icons[path] = loaded
        end
        return loaded
    end
    local panel_ctx = {
        menu = function() return rt.menu end, nights = ctx.nights, bosses = ctx.bosses, current_pick = ctx.current_pick,
        raider_cards = function() return rt:raider_cards() end,
        card_action = function(...) return rt.card_action(...) end,
        check = function() return rt.check end, check_old = function() return rt:check_is_old() end,
        is_lead_view = function() return ctx.demo() or is_lead() end,
        current_rules = current_rules, night_label = ctx.night_label, now = now, demo = ctx.demo,
        own_gear = function() local rows, summary = own_gear(); return rows, summary end, enabled = ctx.enabled,
        gear = function() return rt.gear end, gear_rows = gear_rows, addon_check = function() return rt.addons end,
        members = role_members, specs = function() return ctx.roster_specs and ctx.roster_specs() or nil end,
        rule_icon = function(kind, name) return RaidTools.rule_icon(kind, name, lookup_item_icon, rule_icon_loads) end,
    }
    -- The hub calls this when it builds its main frame.
    function rt:attach(parent)
        ensure_check_popup()
        if self.checks then return self.checks.panel end
        self.checks = create_checks_panel(api, parent, panel_ctx, actions)
        return self.checks and self.checks.panel
    end
    function rt:render_checks()
        if self.checks then
            if self.pending_checks_tab then
                self.checks.tab = self.pending_checks_tab
                self.pending_checks_tab = nil
                -- The asked-for tab wins over the default for a new lead.
                self.checks.was_lead = nil
            elseif (ctx.demo() or is_lead()) and ctx.enabled("pull_check") then
                self.checks.tab = self.checks.lead_tab or "pull"
            end
            self.checks:render()
        end
    end
    -- Auto combat log: on in a raid instance, off when the player leaves. Only logging that
    -- this addon turned on is turned off.
    function rt:update_logging()
        if ctx.demo() then return end
        local inside, zone = Client.in_raid_instance(api)
        local logging = Client.combat_logging(api)
        if logging == nil then return end
        if prefs().auto_combat_log ~= true then
            if logging and prefs().combat_log_by_addon and Client.set_combat_logging(api, false) then
                prefs().combat_log_by_addon = nil
                ctx.message("Combat log is off.")
            end
            return
        end
        if inside and not logging then
            if Client.set_combat_logging(api, true) then
                prefs().combat_log_by_addon = true
                ctx.message("Combat log is on" .. (zone and zone ~= "" and (" (" .. zone .. ")") or "") .. ".")
            end
        elseif not inside and logging and prefs().combat_log_by_addon then
            if Client.set_combat_logging(api, false) then
                prefs().combat_log_by_addon = nil
                ctx.message("Combat log is off.")
            end
        end
    end
    -- Rows of the tank and healer cards. The healer mana is read at most once for each second.
    local function demo_mana(name)
        local h = 0
        for c = 1, #name do h = (h * 31 + name:byte(c)) % 997 end
        return 20 + h % 70
    end
    -- The cooldowns of a player that a role view shows: {key, state, text}.
    function rt:player_cds(name, role, t)
        local out = {}
        for _, a in ipairs(RaidTools.ABILITIES) do
            local row = a.role == role and self.cds[name .. "|" .. a.key]
            if row then
                local state, _, text = RaidTools.bar_state(row, t)
                if state ~= "unknown" and state ~= "offline" then out[#out + 1] = {key = a.key, state = state, text = text} end
            end
        end
        return out
    end
    function rt:tank_rows(t)
        local roles, rows = self:roles(), {}
        for _, m in ipairs(role_members()) do
            local r = roles[m.name]
            if r and r.role == "tank" then
                local dead = m.dead or (not ctx.demo() and Client.unit_dead(api, raid_unit(m)) == true)
                local state = m.online == false and "offline" or dead and "dead" or "ok"
                rows[#rows + 1] = {name = m.name, class = m.class, colored = colored(m.name, m.class), main_tank = m.role == "MAINTANK",
                    state = state, cds = self:player_cds(m.name, "tank", t)}
            end
        end
        table.sort(rows, function(a, b)
            if a.main_tank ~= b.main_tank then return a.main_tank end
            return a.name < b.name
        end)
        return rows
    end
    function rt:healer_rows(t)
        local cached = self.healer_cache
        if cached and cached.demo == ctx.demo() and t - cached.at < 1 then return cached.value end
        local roles, list = self:roles(), {}
        for _, m in ipairs(role_members()) do
            local r = roles[m.name]
            list[#list + 1] = {name = m.name, class = m.class, online = m.online, dead = m.dead, index = m.index,
                role = r and r.role == "healer" and "HEALER" or nil}
        end
        local healers, by_class = RaidTools.pick_healers(list)
        local entries = {}
        for _, h in ipairs(healers) do
            local state, pct = "ok", nil
            if h.online == false then state = "offline"
            elseif h.dead or (not ctx.demo() and Client.unit_dead(api, raid_unit(h)) == true) then state = "dead"
            elseif ctx.demo() then pct = demo_mana(h.name)
            else pct = RaidTools.health_pct(Client.unit_amounts(api, raid_unit(h), 0)) end
            if state ~= "ok" or pct then entries[#entries + 1] = {name = h.name, class = h.class, colored = colored(h.name, h.class), pct = pct, state = state,
                cds = self:player_cds(h.name, "healer", t)} end
        end
        local value = RaidTools.healer_summary(entries, by_class)
        -- The other players with a cooldown that helps the healers, such as a Rebirth or an Innervate.
        value.helpers = {}
        local is_healer = {}
        for _, h in ipairs(healers) do is_healer[h.name] = true end
        for _, m in ipairs(list) do
            local cds = not is_healer[m.name] and m.online ~= false and not m.dead and self:player_cds(m.name, "healer", t) or {}
            if #cds > 0 then value.helpers[#value.helpers + 1] = {name = m.name, colored = colored(m.name, m.class), state = "ok", cds = cds} end
        end
        table.sort(value.helpers, function(a, b) return a.name < b.name end)
        self.healer_cache = {at = t, demo = ctx.demo(), value = value}
        return value
    end

    -- The views of the Overview page. A saved choice stays on this PC; the demo keeps its choice in memory.
    local function view_state()
        if not ctx.demo() then rt.demo_view = nil end
        local lead = ctx.demo() or is_lead() == true
        local own = own_role()
        local saved
        if ctx.demo() then saved = rt.demo_view else saved = prefs().raid_view end
        return RaidTools.pick_view(saved, lead, own), RaidTools.auto_view(lead, own), lead
    end
    function rt:current_view() return (view_state()) end
    function rt:pick_view(key)
        local _, auto, lead = view_state()
        if key == "raid" and not lead then return end
        local value = key ~= auto and key or nil
        if ctx.demo() then rt.demo_view = value else prefs().raid_view = value end
        self.overview_at = nil
        self:render()
    end
    local function render_markers(text)
        return (Strategy.render_line(text, info().self_name or ""))
    end
    local function has_strategies()
        for _, night in ipairs(ctx.nights() or {}) do if #ctx.bosses(night.key) > 0 then return true end end
        return false
    end
    local function overview_data()
        local view, auto, lead = view_state()
        local t = now()
        local item = shown_item()
        local members = role_members()
        local counts = RaidTools.role_counts(members, role_sources())
        local offline, offline_names = 0, {}
        for _, m in ipairs(members) do
            if m.online == false then offline = offline + 1; offline_names[m.name] = true end
        end
        local bres = 0
        for _, row in pairs(rt.cds) do
            if ABILITY_BY_KEY[row.key].group == "bres" and RaidTools.bar_state(row, t) == "ready" then bres = bres + 1 end
        end
        local in_raid = info().in_raid == true
        local me = info().self_name or ""
        local input = {view = view, lead = lead, in_raid = in_raid, demo = ctx.demo(), in_combat = Client.in_combat(api), messages_blocked = Client.chat_lockdown(api), item = item,
            night_label = item and ctx.night_label(item.night) or nil, shown_at = ctx.shown_at and ctx.shown_at(item), check = rt.check, now = t, pulls = pulls(), live_id = rt.live_pull and rt.live_pull.id,
            old_result = rt:check_is_old(), today = (Client.date_stamp(api)),
            counts = counts, offline = offline, offline_names = offline_names, self_name = me, bres_ready = bres, has_strategies = has_strategies(), render = render_markers}
        local welcome = ctx.welcome and ctx.welcome() or nil
        if view == "me" and welcome and welcome.show then
            input.welcome = true
        end
        local gear, gear_summary
        if view == "me" then
            gear, gear_summary = own_gear()
            input.gear_problems = 0
            for _, row in ipairs(gear) do if #(row.flags or {}) > 0 then input.gear_problems = input.gear_problems + 1 end end
        end
        if view == "raid" or view == "me" then input.mine = own_readiness(false, gear_summary) end
        if view == "tank" then input.tanks = rt:tank_rows(t) end
        if view == "healer" then input.healers = rt:healer_rows(t) end
        if view == "tank" or view == "healer" then input.lines = RaidTools.role_lines(item, view, rt:role_map())
        elseif view == "me" then input.lines = RaidTools.my_lines(item, me) end
        local chips = {}
        for _, spec in ipairs(RaidTools.VIEWS) do
            if spec.key ~= "raid" or lead then chips[#chips + 1] = {key = spec.key, label = spec.label, active = spec.key == view} end
        end
        local totems = rt:active_totems()
        local own = totems and totems:mine() or {}
        local cards, parts
        if view == "me" and #own > 0 and Totems then
            local picks, names = {}, {}
            for _, row in ipairs(own) do picks[row.element] = row.name:gsub(" Totem$", "") end
            for _, element in ipairs(Totems.ELEMENTS) do names[#names + 1] = element.name .. ": " .. (picks[element.key] or "None") end
            input.below = 90
            cards, parts = RaidTools.overview_cards(input)
            local state = totems:state()
            cards[#cards + 1] = {title = "Your totems", right = "Shared by " .. (state.shared_by or ""), lines = {names[1] .. "   " .. names[2], names[3] .. "   " .. names[4]}, actions = {}, height = 82,
                rect = {x = 0, y = parts.below, w = RaidTools.OVERVIEW.W, h = 82}}
        else
            cards, parts = RaidTools.overview_cards(input)
        end
        local roster, today = nil, {}
        if view == "raid" then roster = RaidTools.roster_groups(members, role_sources(), not input.old_result and rt.check or nil, t, colored) end
        for _, p in ipairs(input.pulls or {}) do if p.date == input.today then today[#today + 1] = p end end
        return {view = view, auto = auto, chips = chips, cards = cards, parts = parts, gear = gear, roster = roster, pulls = today, welcome = welcome,
            counts_text = (in_raid or ctx.demo()) and RaidTools.overview_counts_text(counts) or ""}
    end
    rt.overview_data = overview_data

    local CARD_ACTIONS = {
        run_check = function() actions.run_check() end,
        show_boss = function()
            local item = shown_item()
            if item then actions.show_boss(item) end
        end,
        choose_boss = function(_, frame)
            if rt.menu then rt.menu:toggle(frame, RaidTools.boss_menu_rows(bar_ctx, actions), 200) end
        end,
        my_gear = function() open_checks("mine") end,
        show_screen = function(action) if ctx.show_filter then ctx.show_filter(action.filter) end end,
        open_strategy = function() if rt.open_tab then rt.open_tab("strategy") end end,
        demo_recap = function() if ctx.open_recap_demo then ctx.open_recap_demo() end end,
        enable_auto_log = function()
            prefs().auto_combat_log = true
            rt:update_logging()
            ctx.message("Auto combat log is on for raid zones.")
            rt:render_recap()
        end,
    }
    CARD_ACTIONS.change_boss = CARD_ACTIONS.choose_boss
    function rt.card_action(_, action, frame)
        local run = action and CARD_ACTIONS[action.key]
        if run then run(action, frame) end
    end

    -- The page of a raider in Checks: the readiness now, refreshed at most once for each second.
    function rt:raider_cards()
        local t, cached, plan = now(), self.raider_cache, RaidTools.rules_key(current_rules())
        if cached and cached.demo == ctx.demo() and cached.own == self.own and cached.plan == plan and t - cached.at < 1 then return cached.value end
        local item = shown_item()
        local value = RaidTools.checks_cards({mine = own_readiness(true), item = item, clock = clock_text(),
            lines = RaidTools.my_lines(item, info().self_name or ""), render = render_markers, strategy_on = ctx.enabled("strategy"),
            has_strategies = has_strategies(), lead_check = self:raider_footer()})
        self.raider_cache = {at = t, demo = ctx.demo(), own = self.own, plan = plan, value = value}
        return value
    end
    function rt:raider_footer()
        local own = self.own
        if not own then return "The raid lead has not run a pull check yet." end
        if own.plan ~= RaidTools.rules_key(current_rules()) then return "The raid lead has not run a pull check for this boss yet." end
        return "Last pull check by the raid lead: " .. (own.clock or "") .. SEP .. (own.result.fix == 0 and "Checks pass" or count_text(own.result.fix, "problem", "problems"))
    end
    local function recap_empty()
        return RaidTools.recap_empty_card({
            lead = ctx.demo() or (info().in_raid == true and is_lead() == true),
            strategy_on = ctx.enabled("strategy"),
            has_strategies = has_strategies(),
            can_demo = not ctx.demo() and ctx.open_recap_demo ~= nil,
            offer_auto_log = not ctx.demo() and prefs().auto_combat_log ~= true and Client.combat_logging(api) ~= true,
        })
    end
    -- Set below. Declared here so the Move button reaches it (a later "local" is not seen by this code).
    local lock_all
    function rt:set_open_tab(open) self.open_tab = open end
    function rt:attach_overview(parent)
        if not self.overview then
            self.overview = create_overview(api, parent, {open = self.open_tab, overview = overview_data, card_action = rt.card_action,
                pick_view = function(key) rt:pick_view(key) end,
                welcome_action = ctx.welcome_action})
        end
        return self.overview and self.overview.panel
    end
    function rt:render_overview()
        if self.overview then self.overview:render() end
    end
    function rt:overview_tabs()
        local view, _, lead = view_state()
        local out = {}
        for _, spec in ipairs(RaidTools.VIEWS) do
            if spec.key ~= "raid" or lead then
                out[#out + 1] = {key = spec.key, label = spec.label}
            end
        end
        return out, view
    end
    function rt:attach_groups(parent)
        if self.groups then return self.groups.panel end
        self.groups = create_groups_panel(api, parent, {groups = group_data, open_calendar = ctx.open_calendar, prefs = prefs,
            totems = function() return rt:active_totems() end, menu = function() return rt.menu end,
            strip_right = ctx.strip_right}, actions)
        return self.groups and self.groups.panel
    end
    function rt:groups_tabs(available)
        if not available or not ctx.enabled("groups") then return {}, nil end
        local data = group_data()
        if data.totems_only then
            return {{key = "totems", label = "Totems"}}, "totems"
        end
        local active = (self.groups and self.groups.mode) or "now"
        return {
            {key = "now", label = "Now"},
            {key = "planned", label = "Planned"},
            {key = "totems", label = "Totems"},
        }, active
    end
    function rt:render_groups()
        if not ctx.demo() then self.demo_groups = nil end
        if self.groups and Client.method(self.groups.panel, "IsShown") then
            self.groups:render()
            groups_changed()
        end
    end
    -- The log of a pull, from RecapData.lua (or synthetic Layer 2 fixtures in demo mode).
    local function layer2(p)
        local found = RaidTools.match_recap(p, api.TigerQuartermasterRecapData)
        if found then return found end
        if ctx.demo() then return RaidTools.match_recap(p, rt:demo_recap_data()) end
        return nil
    end
    local function lead_view() return ctx.demo() or (info().in_raid == true and is_lead() == true) end
    -- The strategy of the boss of a pull: the same name, else a name that holds the other.
    local function strategy_for(boss)
        local want = tostring(boss):lower()
        local found
        for _, night in ipairs(ctx.nights() or {}) do
            for _, item in ipairs(ctx.bosses(night.key)) do
                local name = type(item.boss) == "string" and item.boss:lower() or ""
                if name == want then return item end
                if not found and name ~= "" and (name:find(want, 1, true) or want:find(name, 1, true)) then found = item end
            end
        end
        return found
    end
    -- Hide log actions during a pull or combat. Strategy access follows the module and raid role.
    local function recap_band(p, reloaded)
        local state = {}
        if rt.live_pull == nil and not Client.reload_blocked(api) then
            if layer2(p) then state.status = "Full log loaded"
            elseif p.log_on == true and not reloaded and not ctx.demo() then state.reload = {label = "Reload for full log"}
            elseif p.log_on == false then
                state.status = "Combat log was off"
                if prefs().auto_combat_log ~= true and not ctx.demo() then
                    state.enable_log = {label = "Auto-log", tip = "Turns on the combat log in raid zones, so the fight recap is complete."}
                end
            else state.status = "No full log for this pull" end
        end
        if ctx.enabled("strategy") then
            local lead = lead_view()
            local missing = strategy_for(p.boss) == nil
            state.strategy = {label = lead and "Edit strategy" or "Open strategy", disabled = missing,
                tip = missing and ("No strategy for " .. tostring(p.boss) .. " yet.") or (lead and "Open the strategy of this boss with the editor." or "Read the strategy of this boss.")}
        end
        return state
    end
    -- A click on Reload for full log. The pull that is shown is saved, so the reload opens the Recap at that pull.
    function rt:reload_for_log(pick)
        if Client.reload_blocked(api) then ctx.message("Wait for combat to end.") return false end
        if self.live_pull then return false end
        prefs().recap_reopen = {id = pick, at = Client.now(api)}
        if not Client.reload_ui(api) then
            prefs().recap_reopen = nil
            ctx.message("The game did not reload. Type /reload to load the full log.")
            return false
        end
        return true
    end
    -- After a reload: open the Recap at the saved pull, once, when the player is out of combat.
    function rt:queue_recap_reopen()
        local want = prefs().recap_reopen
        if want == nil then return end
        prefs().recap_reopen = nil
        local unix = Client.now(api)
        if type(want) == "table" and type(want.id) == "number" and not (unix > 0 and unix - (tonumber(want.at) or 0) > RaidTools.REOPEN_TTL) then
            self.reopen = {id = want.id, at = now() + 2}
        end
    end
    function rt:attach_recap(parent)
        if self.recap then return self.recap.panel end
        self.recap = create_recap_panel(api, parent, {pulls = pulls, pull_by_id = pull_by_id, demo = ctx.demo, menu = function() return rt.menu end,
            view = function() return rt:current_view() end,
            pick_view = function(key) rt:pick_view(key) end,
            can_raid_view = function() return lead_view() == true end,
            empty_card = recap_empty, card_action = rt.card_action, today = function() return (Client.date_stamp(api)) end,
            on_empty = ctx.on_recap_empty, on_strip_change = ctx.on_strip_change,
            live_secs = function(p) if rt.live_pull == p then return pull_secs() end end,
            layer2 = layer2, band = recap_band,
            log_note = function(p, reloaded)
                if not ctx.demo() then return RaidTools.log_note(p, prefs().auto_combat_log == true, reloaded) end
            end, self_name = function() return info().self_name end, roles = function() return rt:roles() end,
            reload = function(_, pick) rt:reload_for_log(pick) end,
            enable_auto_log = function()
                prefs().auto_combat_log = true
                rt:update_logging()
                ctx.message("Auto combat log is on for raid zones.")
            end,
            open_strategy = function(p)
                local item = strategy_for(p.boss)
                if item and ctx.open_strategy_boss then ctx.open_strategy_boss(item, lead_view() == true) end
            end})
        return self.recap and self.recap.panel
    end
    function rt:recap_tabs(live)
        if not ctx.enabled("recap") then return {}, nil end
        local list = pulls()
        if #list > 0 then
            return {
                {key = "pulls", label = "Pulls"},
                {key = "bosses", label = "Bosses"},
            }, (self.recap and self.recap.tab) or "pulls"
        elseif live then
            return {{key = "pulls", label = "Pulls"}}, "pulls"
        end
        return {}, nil
    end
    function rt:checks_tabs()
        local pc = ctx.enabled("pull_check")
        local gc = ctx.enabled("gear_check")
        if not pc and not gc then return {}, nil end
        local lead = lead_view()
        local out, shown = {}, {}
        if pc then
            out[#out + 1] = {key = "pull", label = lead and "Pull check" or "My readiness"}
            shown.pull = true
        end
        if lead and gc then
            out[#out + 1] = {key = "gear", label = "Gear check"}
            shown.gear = true
        end
        if gc then
            out[#out + 1] = {key = "mine", label = "My gear"}
            shown.mine = true
        end
        if lead then
            out[#out + 1] = {key = "addons", label = "Addons"}
            shown.addons = true
        end
        local active = self.pending_checks_tab or (self.checks and self.checks.tab) or (pc and "pull" or "mine")
        if not shown[active] then active = pc and "pull" or "mine" end
        return out, active
    end
    -- Demo pulls for the Recap tab and the Overview card (Layer 1 + matching Layer 2 fixtures).
    function rt:demo_pull_list()
        if not self.demo_pulls then
            self.demo_pulls = {
                {id = 1, number = 1, key = "1084:9", started_at = 1795651500, log_on = true, raid_size = 10, wipe_called = 166,
                    boss = "Bandalar", clock = "20:05", result = "wipe", duration = 192, deaths = {
                        {name = "Zed", secs = 48, role = "tank", boss_pct = 74, ready = true, ready_items = {"Shield Wall", "Healthstone"}},
                        {name = "Blair Oak", secs = 75, role = "dps", boss_pct = 58, ready = false},
                        {name = "Dusk Fen", secs = 114, role = "healer", boss_pct = 42, ready = true, ready_items = {"Healing Potion"}},
                        {name = "Casey Reed", secs = 166, role = "dps", boss_pct = 33, late = true},
                        {name = "Erin Moss", secs = 172, role = "dps", boss_pct = 32, late = true},
                        {name = "Fern Ash", secs = 180, role = "healer", boss_pct = 31, late = true},
                    }, bres = {{secs = 62, text = "Fern Ash > Zed"}},
                    boss_pct = 31, enrage = 600, 
                    not_ready = {offline = {"Dusk Fen"}, dead = {}, away = {"Moss Vale"}, range = {"Rook Dale"}},
                    mana = {{label = "End", secs = 192, avg = 41, by_class = false, healers = {{name = "Fern Ash", pct = 55}, {name = "Dusk Fen", pct = 27}}}},
                    aggro = {{secs = 45, name = "Zed"}, {secs = 118, name = "Blair Oak"}},
                    cds = {ready = {bres = 2, def = 3, util = 2}, total = 7, used = {{name = "Fern Ash", ability = "Rebirth", group = "bres"},
                        {name = "Alder Stone", ability = "Shield Wall", group = "def"}}}},
                {id = 2, number = 2, key = "1084:9", started_at = 1795652040, log_on = true, raid_size = 10,
                    boss = "Bandalar", clock = "20:14", result = "kill", duration = 245, deaths = {{name = "Casey Reed", secs = 130, role = "dps", boss_pct = 44}}, bres = {},
                    enrage = 600, first_kill = true,
                    not_ready = {offline = {}, dead = {}, away = {}, range = {}},
                    mana = {{label = "End", secs = 245, avg = 60, by_class = true, healers = {{name = "Fern Ash", pct = 70}, {name = "Pine Marsh", pct = 50}}}},
                    aggro = {{secs = 200, name = "Zed"}},
                    cds = {ready = {bres = 2, def = 3, util = 2}, total = 7, used = {{name = "Fern Ash", ability = "Innervate", group = "util"}}}},
                {id = 3, number = 3, key = "1085:9", started_at = 1795653060, log_on = true, raid_size = 10,
                    boss = "Deepscar Matriarch", clock = "20:31", result = "wipe", duration = 63, deaths = {
                        {name = "Alder Stone", secs = 21, role = "tank", boss_pct = 84, ready = true, ready_items = {"Last Stand"}},
                        {name = "Drew Vale", secs = 40, role = "healer", boss_pct = 72},
                        {name = "Erin Moss", secs = 41, role = "dps", boss_pct = 70}}, bres = {{secs = 30, text = "Soulstone: Alder Stone"}},
                    boss_pct = 64, not_ready = {offline = {}, dead = {"Zed"}, away = {}, range = {}},
                    aggro = {{secs = 12, name = "Erin Moss"}, {secs = 30, name = "Drew Vale"}, {secs = 50, name = "Erin Moss"}},
                    cds = {ready = {bres = 1, def = 2, util = 1}, total = 4, used = {}}},
                {id = 4, number = 4, key = "1084:9", started_at = 1795653840, log_on = true, raid_size = 10,
                    boss = "Bandalar", clock = "20:44", result = "kill", duration = 237, deaths = {}, bres = {},
                    enrage = 600, kill_diff = -8, 
                    not_ready = {offline = {}, dead = {}, away = {}, range = {}},
                    aggro = {}, cds = {ready = {bres = 2, def = 3, util = 2}, total = 7, used = {{name = "Fern Ash", ability = "Innervate", group = "util"},
                        {name = "Alder Stone", ability = "Last Stand", group = "def"}, {name = "Pine Marsh", ability = "Mana Tide", group = "util"}}}},
            }
            local date, date_label = Client.date_stamp(api)
            self.demo_pulls[1].check = {ready = 9, fix = 2, none = 1}
            for _, p in ipairs(self.demo_pulls) do
                p.date, p.date_label = date, date_label
                if p.deaths[1] then p.first_death = {name = p.deaths[1].name, secs = p.deaths[1].secs} end
            end
        end
        return self.demo_pulls
    end
    function rt:demo_recap_data()
        if not self.demo_recap then
            self.demo_recap = {
                schema = 1,
                generated_at = 1795654000,
                pulls = {
                    {
                        boss = "Bandalar", encounter_id = 1084, difficulty = 9, group_size = 10,
                        result = "wipe", started_at = 1795651500, duration_ms = 192000,
                        raid_damage = 1480000, raid_healing = 640000,
                        deaths = {
                            {t = 48200, name = "Zed", spell = "Magma Cleave", source = "Bandalar", amount = 5400, overkill = 420, last_5s = 14200, heal_gap_ms = 2400, trail = {
                                {t = 43800, kind = "damage", spell = "Melee", source = "Bandalar", amount = 2900, over = 0},
                                {t = 45200, kind = "heal", spell = "Greater Heal", source = "Dusk Fen", amount = 3200, over = 0},
                                {t = 46400, kind = "damage", spell = "Scorch Aura", source = "Bandalar", amount = 1800, over = 0},
                                {t = 47400, kind = "damage", spell = "Melee", source = "Bandalar", amount = 4100, over = 0},
                                {t = 48200, kind = "damage", spell = "Magma Cleave", source = "Bandalar", amount = 5400, over = 420},
                            }},
                            {t = 75100, name = "Blair Oak", spell = "Ash Volley", source = "Bandalar", amount = 4600, overkill = 310, last_5s = 9800, heal_gap_ms = 3900, trail = {
                                {t = 71100, kind = "heal", spell = "Rejuvenation", source = "Fern Ash", amount = 980, over = 0},
                                {t = 73200, kind = "damage", spell = "Scorch Aura", source = "Bandalar", amount = 2100, over = 0},
                                {t = 74400, kind = "damage", spell = "Melee", source = "Bandalar", amount = 3100, over = 0},
                                {t = 75100, kind = "damage", spell = "Ash Volley", source = "Bandalar", amount = 4600, over = 310},
                            }},
                            {t = 114300, name = "Dusk Fen", spell = "Scorch Aura", source = "Bandalar", amount = 3200, overkill = 180, last_5s = 7400, heal_gap_ms = 3100, trail = {
                                {t = 110800, kind = "damage", spell = "Scorch Aura", source = "Bandalar", amount = 2100, over = 0},
                                {t = 112600, kind = "damage", spell = "Scorch Aura", source = "Bandalar", amount = 2100, over = 0},
                                {t = 114300, kind = "damage", spell = "Scorch Aura", source = "Bandalar", amount = 3200, over = 180},
                            }},
                        },
                        taken = {
                            {spell = "Scorch Aura", source = "Bandalar", total = 248000, hits = 92, max = 3400, targets = 10},
                            {spell = "Magma Cleave", source = "Bandalar", total = 162000, hits = 28, max = 6100, targets = 4},
                            {spell = "Ash Volley", source = "Bandalar", total = 118000, hits = 30, max = 4600, targets = 10},
                            {spell = "Melee", source = "Bandalar", total = 96000, hits = 34, max = 4300, targets = 3},
                        },
                        players = {
                            {name = "Alder Stone", taken = 184000, hits = {{t = 47400, spell = "Magma Cleave", source = "Bandalar", amount = 6100}}},
                            {name = "Zed", taken = 122000, hits = {{t = 48200, spell = "Magma Cleave", source = "Bandalar", amount = 5400}}},
                            {name = "Blair Oak", taken = 78000, hits = {{t = 75100, spell = "Ash Volley", source = "Bandalar", amount = 4600}}},
                        },
                        interrupts = {
                            count = 6, missed = 3,
                            by = {{name = "Blair Oak", n = 3}, {name = "Alder Stone", n = 2}, {name = "Erin Moss", n = 1}},
                            events = {
                                {t = 18000, who = "Blair Oak", spell = "Kick", target = "Bandalar", extra = "Ash Volley"},
                                {t = 36000, who = "Alder Stone", spell = "Shield Bash", target = "Bandalar", extra = "Ash Volley"},
                                {t = 54000, who = "Blair Oak", spell = "Kick", target = "Bandalar", extra = "Ash Volley"},
                                {t = 92000, who = "Erin Moss", spell = "Kick", target = "Bandalar", extra = "Ash Volley"},
                                {t = 128000, who = "Alder Stone", spell = "Shield Bash", target = "Bandalar", extra = "Ash Volley"},
                                {t = 148000, who = "Blair Oak", spell = "Kick", target = "Bandalar", extra = "Ash Volley"},
                            },
                            missed_events = {
                                {t = 74000, spell = "Ash Volley", source = "Bandalar"},
                                {t = 110000, spell = "Ash Volley", source = "Bandalar"},
                                {t = 164000, spell = "Ash Volley", source = "Bandalar"},
                            },
                        },
                        dispels = {
                            count = 4, avg_delay_ms = 2100, max_delay_ms = 3800,
                            by = {
                                {name = "Dusk Fen", n = 2, avg_delay_ms = 2600, max_delay_ms = 3800},
                                {name = "Fern Ash", n = 2, avg_delay_ms = 1600, max_delay_ms = 2100},
                            },
                            events = {
                                {t = 32000, who = "Fern Ash", spell = "Remove Curse", target = "Alder Stone", extra = "Cinder Mark", delay_ms = 1100},
                                {t = 68000, who = "Dusk Fen", spell = "Dispel Magic", target = "Blair Oak", extra = "Cinder Mark", delay_ms = 3800},
                                {t = 104000, who = "Fern Ash", spell = "Remove Curse", target = "Zed", extra = "Cinder Mark", delay_ms = 2100},
                                {t = 138000, who = "Dusk Fen", spell = "Dispel Magic", target = "Casey Reed", extra = "Cinder Mark", delay_ms = 1400},
                            },
                        },
                        healing = {
                            {name = "Fern Ash", total = 264000, hps = 1375, over_pct = 24},
                            {name = "Dusk Fen", total = 212000, hps = 1104, over_pct = 38},
                            {name = "Pine Marsh", total = 164000, hps = 854, over_pct = 19},
                        },
                        damage = {
                            {name = "Casey Reed", total = 342000, dps = 1781},
                            {name = "Blair Oak", total = 298000, dps = 1552},
                            {name = "Erin Moss", total = 276000, dps = 1437},
                            {name = "Rook Dale", total = 254000, dps = 1322},
                        },
                        cooldowns = {
                            {t = 52000, who = "Alder Stone", spell = "Shield Wall", kind = "def"},
                            {t = 62000, who = "Fern Ash", spell = "Rebirth", kind = "bres"},
                            {t = 88000, who = "Fern Ash", spell = "Tranquility", kind = "heal"},
                            {t = 91000, who = "Pine Marsh", spell = "Mana Tide Totem", kind = "heal"},
                        },
                        sustain = {
                            {t = 84000, who = "Fern Ash", spell = "Super Mana Potion"},
                            {t = 122000, who = "Pine Marsh", spell = "Dark Rune"},
                        },
                        tank_spikes = {
                            {t = 47400, target = "Zed", source = "Bandalar", amount = 4100, kind = "crush"},
                            {t = 102000, target = "Alder Stone", source = "Bandalar", amount = 4300, kind = "crit"},
                        },
                        parries = {
                            {t = 47000, who = "Blair Oak", target = "Bandalar", fast_swing_ms = 420},
                            {t = 101500, who = "Erin Moss", target = "Bandalar", fast_swing_ms = 510},
                        },
                    },
                    {
                        boss = "Bandalar", encounter_id = 1084, difficulty = 9, group_size = 10,
                        result = "kill", started_at = 1795652040, duration_ms = 245000,
                        raid_damage = 1960000, raid_healing = 790000,
                        deaths = {
                            {t = 130400, name = "Casey Reed", spell = "Scorch Aura", source = "Bandalar", amount = 3100, overkill = 200, last_5s = 6800, heal_gap_ms = 2200, trail = {
                                {t = 128100, kind = "damage", spell = "Scorch Aura", source = "Bandalar", amount = 2200, over = 0},
                                {t = 130400, kind = "damage", spell = "Scorch Aura", source = "Bandalar", amount = 3100, over = 200},
                            }},
                        },
                        taken = {
                            {spell = "Scorch Aura", source = "Bandalar", total = 264000, hits = 98, max = 3200, targets = 10},
                            {spell = "Magma Cleave", source = "Bandalar", total = 148000, hits = 26, max = 5200, targets = 3},
                        },
                        players = {
                            {name = "Alder Stone", taken = 210000, hits = {{t = 88000, spell = "Magma Cleave", source = "Bandalar", amount = 5200}}},
                        },
                        interrupts = {count = 9, missed = 0, by = {{name = "Blair Oak", n = 5}, {name = "Alder Stone", n = 4}}, events = {}, missed_events = {}},
                        dispels = {count = 5, avg_delay_ms = 1200, max_delay_ms = 1900, by = {{name = "Fern Ash", n = 3, avg_delay_ms = 1100, max_delay_ms = 1600}, {name = "Pine Marsh", n = 2, avg_delay_ms = 1400, max_delay_ms = 1900}}, events = {}},
                        healing = {
                            {name = "Fern Ash", total = 340000, hps = 1388, over_pct = 21},
                            {name = "Pine Marsh", total = 270000, hps = 1102, over_pct = 18},
                        },
                        damage = {
                            {name = "Blair Oak", total = 448000, dps = 1829},
                            {name = "Casey Reed", total = 402000, dps = 1641},
                            {name = "Erin Moss", total = 388000, dps = 1584},
                        },
                        cooldowns = {{t = 145000, who = "Fern Ash", spell = "Innervate", kind = "util"}},
                        sustain = {{t = 112000, who = "Fern Ash", spell = "Super Mana Potion"}, {t = 168000, who = "Pine Marsh", spell = "Super Mana Potion"}},
                    },
                    {
                        boss = "Deepscar Matriarch", encounter_id = 1085, difficulty = 9, group_size = 10,
                        result = "wipe", started_at = 1795653060, duration_ms = 63000,
                        raid_damage = 540000, raid_healing = 210000,
                        deaths = {
                            {t = 21200, name = "Alder Stone", spell = "Venom Crush", source = "Deepscar Matriarch", amount = 6200, overkill = 940, last_5s = 13800, heal_gap_ms = 2800, trail = {
                                {t = 17400, kind = "damage", spell = "Melee", source = "Deepscar Matriarch", amount = 3400, over = 0},
                                {t = 19800, kind = "damage", spell = "Melee", source = "Deepscar Matriarch", amount = 4200, over = 0},
                                {t = 21200, kind = "damage", spell = "Venom Crush", source = "Deepscar Matriarch", amount = 6200, over = 940},
                            }},
                            {t = 40100, name = "Drew Vale", spell = "Acid Spray", source = "Deepscar Matriarch", amount = 4100, overkill = 520, last_5s = 8200, heal_gap_ms = 3400, trail = {
                                {t = 37800, kind = "damage", spell = "Acid Spray", source = "Deepscar Matriarch", amount = 4100, over = 0},
                                {t = 40100, kind = "damage", spell = "Acid Spray", source = "Deepscar Matriarch", amount = 4100, over = 520},
                            }},
                            {t = 41300, name = "Erin Moss", spell = "Melee", source = "Deepscar Matriarch", amount = 4900, overkill = 1100, last_5s = 9000, heal_gap_ms = 2600, trail = {
                                {t = 39900, kind = "damage", spell = "Acid Spray", source = "Deepscar Matriarch", amount = 4100, over = 0},
                                {t = 41300, kind = "damage", spell = "Melee", source = "Deepscar Matriarch", amount = 4900, over = 1100},
                            }},
                        },
                        taken = {
                            {spell = "Acid Spray", source = "Deepscar Matriarch", total = 112000, hits = 32, max = 4300, targets = 10},
                            {spell = "Venom Crush", source = "Deepscar Matriarch", total = 68000, hits = 12, max = 6200, targets = 2},
                        },
                        players = {
                            {name = "Alder Stone", taken = 86000, hits = {{t = 21200, spell = "Venom Crush", source = "Deepscar Matriarch", amount = 6200}}},
                            {name = "Erin Moss", taken = 34000, hits = {{t = 41300, spell = "Melee", source = "Deepscar Matriarch", amount = 4900}}},
                        },
                        interrupts = {
                            count = 2, missed = 2,
                            by = {{name = "Blair Oak", n = 2}},
                            events = {{t = 14000, who = "Blair Oak", spell = "Kick", target = "Deepscar Matriarch", extra = "Venom Bolt"}},
                            missed_events = {{t = 29000, spell = "Venom Bolt", source = "Deepscar Matriarch"}, {t = 46000, spell = "Venom Bolt", source = "Deepscar Matriarch"}},
                        },
                        dispels = {
                            count = 2, avg_delay_ms = 2900, max_delay_ms = 4100,
                            by = {{name = "Drew Vale", n = 2, avg_delay_ms = 2900, max_delay_ms = 4100}},
                            events = {{t = 26000, who = "Drew Vale", spell = "Cleanse", target = "Alder Stone", extra = "Brood Poison", delay_ms = 4100}},
                        },
                        healing = {
                            {name = "Fern Ash", total = 112000, hps = 1777, over_pct = 26},
                            {name = "Drew Vale", total = 98000, hps = 1555, over_pct = 31},
                        },
                        damage = {
                            {name = "Casey Reed", total = 148000, dps = 2349},
                            {name = "Blair Oak", total = 132000, dps = 2095},
                        },
                        cooldowns = {},
                        tank_spikes = {{t = 21200, target = "Alder Stone", source = "Deepscar Matriarch", amount = 6200, kind = "crush"}},
                        parries = {{t = 19400, who = "Erin Moss", target = "Deepscar Matriarch", fast_swing_ms = 440}},
                    },
                    {
                        boss = "Bandalar", encounter_id = 1084, difficulty = 9, group_size = 10,
                        result = "kill", started_at = 1795653840, duration_ms = 237000,
                        raid_damage = 2010000, raid_healing = 740000,
                        deaths = {},
                        taken = {
                            {spell = "Scorch Aura", source = "Bandalar", total = 238000, hits = 94, max = 3000, targets = 10},
                            {spell = "Magma Cleave", source = "Bandalar", total = 134000, hits = 24, max = 4900, targets = 2},
                        },
                        players = {
                            {name = "Alder Stone", taken = 192000, hits = {{t = 94000, spell = "Magma Cleave", source = "Bandalar", amount = 4900}}},
                        },
                        interrupts = {count = 10, missed = 0, by = {{name = "Blair Oak", n = 6}, {name = "Alder Stone", n = 4}}, events = {}, missed_events = {}},
                        dispels = {count = 6, avg_delay_ms = 1050, max_delay_ms = 1600, by = {{name = "Fern Ash", n = 4, avg_delay_ms = 980, max_delay_ms = 1400}, {name = "Pine Marsh", n = 2, avg_delay_ms = 1190, max_delay_ms = 1600}}, events = {}},
                        healing = {
                            {name = "Fern Ash", total = 328000, hps = 1384, over_pct = 18},
                            {name = "Pine Marsh", total = 264000, hps = 1114, over_pct = 16},
                        },
                        damage = {
                            {name = "Casey Reed", total = 462000, dps = 1949},
                            {name = "Blair Oak", total = 438000, dps = 1848},
                            {name = "Erin Moss", total = 404000, dps = 1705},
                        },
                        cooldowns = {
                            {t = 128000, who = "Alder Stone", spell = "Last Stand", kind = "def"},
                            {t = 142000, who = "Fern Ash", spell = "Innervate", kind = "util"},
                            {t = 156000, who = "Pine Marsh", spell = "Mana Tide Totem", kind = "heal"},
                        },
                        sustain = {{t = 110000, who = "Fern Ash", spell = "Super Mana Potion"}, {t = 162000, who = "Pine Marsh", spell = "Dark Rune"}},
                    },
                },
            }
        end
        return self.demo_recap
    end
    function rt:render_recap()
        if not ctx.demo() then self.demo_pulls = nil; self.demo_recap = nil end
        if self.recap then self.recap:render() end
    end

    lock_all = function(value)
        if ctx.set_all_locked then ctx.set_all_locked(value) else rt:set_locked(value) end
    end
    rt.lock_all = lock_all
    function rt:side_mover(frame, label, key)
        Client.method(frame, "SetMovable", true)
        Client.method(frame, "RegisterForDrag", "LeftButton")
        register_mover(api, frame, label, key, prefs, "CENTER", 0, 0, ctx.demo, nil, {docked = true})
        apply_saved_point(api, frame, prefs()[key], "CENTER", 0, 0)
    end
    function rt:strategy_mover(strategy_view)
        if not strategy_view or not strategy_view.frame then return nil end
        return register_mover(api, strategy_view.frame, "Boss strategy", "strategy_frame", prefs, "LEFT", 24, 60, ctx.demo, nil, {
            own_scale = true,
            own_lock = true,
            unlocked = function() return not strategy_view.locked end,
            on_save = strategy_view.save_position,
            on_reset = function() strategy_view:reset_position(false) end,
            plate_visible = function() return ctx.enabled("strategy") end,
        })
    end
    function rt:loot_mover(frame, label, key)
        local point, _, _, x, y = Client.method(frame, "GetPoint")
        local mover = register_mover(api, frame, label, key, prefs, point, x, y, ctx.demo)
        if mover then
            mover.loot = true
            mover.update_icon()
            apply_saved_point(api, frame, prefs()[key], point, x, y)
        end
        return mover
    end
    function rt:scale_frames(scale)
        if combat_locked(api) then return false end
        for _, m in ipairs(EDIT.movers) do
            if not m.docked and not m.own_scale then
                Client.method(m.frame, "SetScale", scale)
            end
        end
        ns.UI.refresh_borders()
        if not ctx.demo() then self.pending_scale_restore = nil end
        return true
    end
    function rt:flush_pending_scale()
        if not self.pending_scale_restore or ctx.demo() or combat_locked(api) then return false end
        if ns.UI and self:scale_frames(ns.UI.raid_window_scale(api, prefs())) then
            self.pending_scale_restore = nil
            return true
        end
        return false
    end
    function rt:apply_hud_style()
        if self.timers and self.timers.apply_style then self.timers:apply_style() end
        if self.cooldowns and self.cooldowns.apply_style then self.cooldowns:apply_style() end
        if self.my_totems and self.my_totems.apply_style then self.my_totems:apply_style() end
        if self.bar and self.bar.apply_style then self.bar:apply_style() end
    end
    function rt:sync_hud_locks()
        if self.timers and self.timers.sync_lock then self.timers:sync_lock() end
        if self.cooldowns and self.cooldowns.sync_lock then self.cooldowns:sync_lock() end
        if self.my_totems and self.my_totems.sync_lock then self.my_totems:sync_lock() end
        if self.bar and self.bar.sync_lock then self.bar:sync_lock() end
    end
    function rt:reset_cooldowns_size()
        if not ctx.demo() then prefs().cooldowns_size = nil end
        if self.cooldowns and self.cooldowns.reset_size then self.cooldowns:reset_size() end
    end
    function rt:reset_totems_size()
        if not ctx.demo() then prefs().my_totems_size = nil end
        if self.my_totems and self.my_totems.reset_size then self.my_totems:reset_size() end
    end
    function rt:any_hud_unlocked()
        if EDIT.on then return true end
        for _, key in ipairs(EDIT.HUD_LOCK_LIST) do
            if EDIT.key_unlocked(key, prefs, ctx.demo, false) then return true end
        end
        return false
    end
    function rt:set_hud_locks(locked)
        local combat_skipped = false
        if locked and EDIT.on then self:set_edit_mode(false) end
        for _, key in ipairs(EDIT.HUD_LOCK_LIST) do
            if key == "lead_bar_frame" and combat_locked(api) then
                combat_skipped = true
            else
                EDIT.set_key_unlocked(key, prefs, ctx.demo, not locked)
            end
        end
        for _, m in ipairs(EDIT.movers) do
            if EDIT.HUD_LOCK_KEYS[m.key] and not (m.key == "lead_bar_frame" and combat_skipped) then
                m.update_icon()
            end
        end
        self:sync_hud_locks()
        return combat_skipped
    end
    function rt:reset_frames(reset_sizes)
        if combat_locked(api) then ctx.message("Wait for combat to end.") return end
        if not ctx.demo() then
            for _, key in ipairs({"mail_panel", "trade_panel", "claim_frame", "standings_frame", "loot_master_frame", "chain_offer_frame", "check_popup_frame", "ready_check_frame",
                "notice_frame", "pull_notice_frame", "lead_bar_frame", "timers_frame", "cooldowns_frame", "my_totems_frame"}) do
                prefs()[key] = nil
            end
        end
        for _, m in ipairs(EDIT.movers) do
            if m.on_reset then
                m.on_reset()
            else
                if ctx.demo() then m.demo_moved = true else prefs()[m.key] = nil end
                apply_saved_point(api, m.frame, nil, m.point, m.x, m.y)
            end
        end
        if reset_sizes then
            self:reset_cooldowns_size()
            self:reset_totems_size()
        end
        ctx.message("Raid windows are back in their default positions.")
    end
    local function totems_edit_eligible()
        if not ctx.enabled("groups") or prefs().show_totem_box == false then return false end
        local demo = ctx.demo()
        local shaman = (demo and ctx.demo_kind and ctx.demo_kind() == "raider") or (not demo and ctx.player_class() == "SHAMAN")
        local totems = rt:active_totems()
        local st = totems and totems:state() or nil
        return st ~= nil and st.in_raid == true and (shaman or st.can_edit == true)
    end
    function rt:is_editing() return EDIT.on == true end
    function rt:selected_mover() return EDIT.selected end
    function rt:nudge_selected(key) return nudge_mover(api, key) end
    function rt:set_edit_mode(on)
        if on and combat_locked(api) then ctx.message("Wait for combat to end.") return end
        EDIT.on = on
        if not on then
            select_mover(nil)
            hide_align_guides()
        end
        local totems_ok = on and totems_edit_eligible()
        if on then
            if ctx.prepare_loot then ctx.prepare_loot() end
            ensure_cooldowns()
            if totems_ok then ensure_my_totems() end
            ensure_check_popup()
            ensure_notice()
            ensure_pull_notice()
        end
        if on and not self.edit_grid then
            self.edit_grid = create_edit_grid(api, {
                prefs = prefs,
                done = function() lock_all(true) end,
                reset = function() self:reset_frames() end,
            })
        end
        if self.edit_grid then self.edit_grid:show(on) end
        for _, m in ipairs(EDIT.movers) do
            local show_plate = on
            if show_plate and m.key == "my_totems_frame" then
                show_plate = totems_ok
            elseif show_plate and m.plate_visible then
                show_plate = m.plate_visible() == true
            end
            if show_plate then
                local plate = ensure_mover_plate(api, m)
                if plate then Client.method(plate, "Show") end
            elseif m.plate then
                Client.method(m.plate, "Hide")
            end
        end
        self:sync_hud_locks()
        -- Frames that show only now and then are visible while you place them.
        if self.check_popup then
            if self.check_popup.close then Client.method(self.check_popup.close.button, on and "Hide" or "Show") end
            if on then Client.method(self.check_popup.frame, "Show")
            elseif not (self.check and not self.check.popup_closed) then Client.method(self.check_popup.frame, "Hide") end
        end
        for _, notice in ipairs({self.notice or false, self.pull_notice or false}) do
            if notice then
                if on then Client.method(notice.frame, "Show")
                elseif not notice.until_t then Client.method(notice.frame, "Hide") end
            end
        end
    end

    function rt:exit_edit_mode()
        if not EDIT.on and not (self.edit_grid and Client.method(self.edit_grid.frame, "IsShown")) then return end
        self:set_edit_mode(false)
    end

    function rt:on_combat_start()
        local can_stop = Client.before_lockdown(api)
        for _, mover in ipairs(EDIT.movers) do
            if mover.dragging or mover.plate_dragging then
                if can_stop or mover.key ~= "lead_bar_frame" then
                    mover.dragging, mover.plate_dragging = false, false
                    if mover.frame and mover.frame.qmRoot then mover.frame.qmRoot.dragging = nil end
                    stop_moving(api, mover)
                    if mover.demo and mover.demo() then mover.demo_moved = true
                    else save_point(mover.frame, mover.prefs(), mover.key) end
                else
                    defer_combat_drag(mover)
                end
            end
        end
        EDIT.combat = true
        for _, mover in ipairs(EDIT.movers) do mover.update_icon() end
    end

    function rt:on_combat_end()
        if not flush_pending_combat_moves(api) then return false end
        for _, mover in ipairs(EDIT.movers) do mover.update_icon() end
        self:flush_pending_scale()
        return true
    end

    function rt:restore_movers()
        for k in pairs(EDIT.demo_unlocked) do EDIT.demo_unlocked[k] = nil end
        if EDIT.on then self:set_edit_mode(false) end
        if self.my_totems then self.my_totems:restore_size() end
        for _, mover in ipairs(EDIT.movers) do
            mover.update_icon()
            local active_drag = mover.dragging or mover.plate_dragging or mover.pending_stop
            if mover.demo_moved or active_drag then
                if mover.key == "lead_bar_frame" and combat_locked(api) then
                    if mover.dragging or mover.plate_dragging then defer_combat_drag(mover) end
                    mover.pending_restore = true
                else
                    if active_drag then
                        mover.dragging = false
                        mover.plate_dragging = false
                        mover.pending_stop = nil
                        if mover.frame and mover.frame.qmRoot then mover.frame.qmRoot.dragging = nil end
                        stop_moving(api, mover)
                    end
                    if not mover.on_save then
                        apply_saved_point(api, mover.frame, mover.prefs()[mover.key], mover.point, mover.x, mover.y)
                    end
                    mover.demo_moved = nil
                    mover.pending_restore = nil
                    mover.pending_save = nil
                end
            end
        end
        self:sync_hud_locks()
    end

    function rt:set_locked(value)
        self:set_edit_mode(not value)
        self:sync_hud_locks()
        self:render()
    end

    function rt:bar_visible()
        if not ctx.enabled("lead_bar") then return false end
        -- Edit mode shows the bar to everyone, so there is something to move.
        if EDIT.on then return true end
        if ctx.demo() then return true end
        return is_lead()
    end

    local function cmp_cd_row(x, y)
        if x.own_next ~= y.own_next then return x.own_next end
        if x.sort ~= y.sort then return x.sort < y.sort end
        if x.sort == 2 and x.left ~= y.left then return x.left < y.left end
        return x.player < y.player
    end

    local CD_GROUP_INDEX = {}
    for gi, g in ipairs(RaidTools.CD_GROUPS) do CD_GROUP_INDEX[g.key] = gi end
    local spell_icon_cache = {}
    local function cached_spell_icon(id)
        if not id then return nil end
        local icon = spell_icon_cache[id]
        if icon == nil then
            icon = Client.spell_icon(api, id)
            if icon ~= nil then spell_icon_cache[id] = icon end
        end
        return icon
    end

    local READY_COUNT_TEXT = {}
    local function ready_count_label(n)
        local txt = READY_COUNT_TEXT[n]
        if not txt then
            txt = n .. " ready"
            READY_COUNT_TEXT[n] = txt
        end
        return txt
    end
    local cd_groups_buf, cd_ready_counts, cd_row_counts, cd_roster_buf = {}, {}, {}, {}
    for gi, g in ipairs(RaidTools.CD_GROUPS) do
        cd_groups_buf[gi] = {label = g.label, right = nil, rows = {}}
        cd_ready_counts[gi] = 0
        cd_row_counts[gi] = 0
    end

    local cooldown_prefs = ctx.cooldown_prefs or prefs
    function rt:cooldown_groups(t, sync_roster)
        local is_demo = ctx.demo()
        local me
        if sync_roster ~= false or self._cd_roster_demo ~= is_demo or self._cd_roster_ver ~= roster_ver or self._cd_self_name == nil then
            me = is_demo and Client.player_name(api) or info().self_name
            self._cd_self_name = me or false
            self._cd_self_lower = type(me) == "string" and me:lower() or nil
            self._cd_roster_demo = is_demo
            self._cd_roster_ver = roster_ver
            for k in pairs(cd_roster_buf) do cd_roster_buf[k] = nil end
            local online
            if is_demo then
                for _, m in ipairs(rt.cd_demo_roster or EMPTY_LIST) do cd_roster_buf[m.name] = m.class end
            else
                local _, raid, ri = read_roster()
                for _, m in ipairs(raid or EMPTY_LIST) do cd_roster_buf[m.name] = m.class end
                online = ri.member_online or EMPTY_LIST
                for id, row in pairs(rt.cds) do
                    if row.player ~= me and not cd_roster_buf[row.player] then
                        rt.cds[id] = nil
                    else
                        if not row._player_lower then row._player_lower = row.player:lower() end
                        row.offline = online[row._player_lower] == false
                    end
                end
            end
            for name, class in pairs(cd_roster_buf) do
                for _, key in ipairs(CLASS_DEFAULTS[class] or EMPTY_LIST) do
                    local row = cd_row(name, class, key)
                    if online and row then
                        if not row._player_lower then row._player_lower = name:lower() end
                        row.offline = online[row._player_lower] == false
                    end
                end
            end
        else
            me = self._cd_self_name or nil
        end
        -- The player's own assigned cooldowns from the shown strategy, in order: the first one not used is NEXT.
        local next_key
        local me_lower = self._cd_self_lower
        if me_lower then
            local item = shown_item()
            local cds = item and item.cooldowns
            if cds then
                local used = rt.used_this_pull
                for i = 1, #cds do
                    local cd = cds[i]
                    if cd.player:lower() == me_lower then
                        local a = ABILITY_BY_NAME[cd.ability:lower()]
                        if a and not (used and used[a.key]) then next_key = a.key; break end
                    end
                end
            end
        end
        local display = cooldown_prefs()
        local group_n = #RaidTools.CD_GROUPS
        for gi = 1, group_n do
            cd_groups_buf[gi].right = nil
            cd_ready_counts[gi] = 0
            cd_row_counts[gi] = 0
        end
        for _, row in pairs(rt.cds) do
            local a = ABILITY_BY_KEY[row.key]
            local gi = a and CD_GROUP_INDEX[a.group]
            if gi and RaidTools.cooldown_visible(display, a) then
                local state, ratio, text = RaidTools.bar_state(row, t)
                if state == "ready" then cd_ready_counts[gi] = cd_ready_counts[gi] + 1 end
                local own = row.player == me
                if state == "ready" then row.target = nil end
                local caster = own and "You" or row.player
                local has_target = a.friendly_target and row.target and (state == "active" or state == "cooldown")
                local detail = has_target and (CODE.dim .. ">|r " .. row.target)
                    or (CODE.dim .. (a.short or a.name) .. "|r")
                local own_next = own and next_key == row.key
                if own_next then text = (state == "ready" and "Next" or ("Next " .. text)) end
                local v = row._view
                if not v then v = {}; row._view = v end
                v.icon = cached_spell_icon(a.id)
                v.class = row.class
                v.name = caster
                v.detail = detail
                v.has_target = has_target and true or false
                local tip_suffix = state == "unknown" and " — No Quartermaster report yet"
                    or state == "offline" and " — Offline" or ""
                v.tooltip = row.player .. "  " .. a.name .. (has_target and (" on " .. row.target) or "") .. tip_suffix
                v.state = state
                v.ratio = ratio
                v.text = text
                v.own_next = own_next
                v.sort = state == "active" and 0 or state == "ready" and 1 or state == "cooldown" and 2 or 3
                v.left = row.left and (row.left - (t - (row.at or t))) or 0
                v.player = row.player
                local n = cd_row_counts[gi] + 1
                cd_row_counts[gi] = n
                cd_groups_buf[gi].rows[n] = v
            end
        end
        for gi = 1, group_n do
            local rows = cd_groups_buf[gi].rows
            local n = cd_row_counts[gi]
            for j = n + 1, #rows do rows[j] = nil end
            if n > 1 then table.sort(rows, cmp_cd_row) end
            if RaidTools.CD_GROUPS[gi].key == "bres" and n > 0 then
                cd_groups_buf[gi].right = ready_count_label(cd_ready_counts[gi])
            end
        end
        return cd_groups_buf
    end

    local function has_active_cd(cds, t)
        for _, row in pairs(cds) do
            if row.left and row.left > 0 and (row.left - (t - (row.at or t))) > 0 then
                return true
            end
        end
        return false
    end

    local function panel_visible(panel)
        local vis = Client.method(panel, "IsVisible")
        if vis == nil then vis = Client.method(panel, "IsShown") end
        return vis == true
    end

    function rt:render(tick_mode, reply_only)
        local dirty_pull, dirty_gear, dirty_addons = self._dirty_pull, self._dirty_gear, self._dirty_addons
        self.check_reply_pending = nil
        self._dirty_pull, self._dirty_gear, self._dirty_addons = nil, nil, nil
        local t = now()
        local active = RaidTools.active(self.state)
        local demo = ctx.demo()
        if self.cooldowns or type(api.CreateFrame) == "function" then
            local cd_enabled = ctx.enabled("cooldowns")
            local cd_in_raid
            if demo then
                cd_in_raid = true
            elseif tick_mode and not self._tick_dirty and self._last_in_raid ~= nil and self._cd_last_ver == roster_ver and self._cd_last_demo == false then
                cd_in_raid = self._last_in_raid
            else
                cd_in_raid = info().in_raid == true
            end
            local cd_on = cd_enabled and cd_in_raid
            if cd_on and not self.cooldowns then ensure_cooldowns() end
            if self.cooldowns then
                local cd_busy = has_active_cd(self.cds, t)
                local cd_int = cooldown_prefs().cd_interrupts == true
                local sec = math.floor(t)
                local cd_changed = not tick_mode or self._tick_dirty or self._cd_dirty
                    or self._cd_last_on ~= cd_on
                    or self._cd_last_demo ~= demo
                    or self._cd_last_ver ~= roster_ver
                    or self._cd_last_int ~= cd_int
                    or (self._cd_was_busy and not cd_busy)
                    or (cd_busy and self._cd_last_sec ~= sec)
                if cd_changed then
                    local sync_roster = (not tick_mode) or self._cd_last_ver ~= roster_ver or self._cd_last_demo ~= demo
                    if not demo then self._last_in_raid = cd_in_raid end
                    self._cd_last_on = cd_on
                    self._cd_last_demo = demo
                    self._cd_last_ver = roster_ver
                    self._cd_last_int = cd_int
                    self._cd_was_busy = cd_busy
                    self._cd_last_sec = sec
                    self._cd_dirty = false
                    self.cooldowns:render(cd_on and self:cooldown_groups(t, sync_roster) or EMPTY_LIST, cd_on)
                end
            end
        end
        if not tick_mode or self._tick_dirty then
            local shaman = (demo and ctx.demo_kind and ctx.demo_kind() == "raider") or (not demo and ctx.player_class() == "SHAMAN")
            local totems = self:active_totems()
            local state = totems and prefs().show_totem_box ~= false and (totems.live or EDIT.on) and totems:state() or nil
            local eligible = state and state.in_raid and (shaman or state.can_edit)
            local own = eligible and shaman and totems:mine() or {}
            local raid_rows = eligible and not shaman and {} or nil
            if raid_rows then
                for _, group in ipairs(state.groups) do
                    for _, row in ipairs(group.shamans) do
                        local picks, names = {}, {}
                        for slot, element in ipairs(Totems.ELEMENTS) do
                            local key = row.shared and row.shared[element.key]
                            local pick = key and Totems.totem(element.key, key)
                            if pick then picks[slot] = pick; names[#names + 1] = pick.name:gsub(" Totem$", "") end
                        end
                        if #names > 0 then raid_rows[#raid_rows + 1] = {label = "G" .. group.subgroup, name = row.name, picks = picks, text = table.concat(names, "\n")} end
                    end
                end
            end
            local visible = eligible and (#own > 0 or (raid_rows and #raid_rows > 0) or EDIT.on)
            local publisher = visible and state.shared_by or nil
            local signature = tostring(visible) .. ":" .. tostring(publisher) .. ":" .. tostring(shaman) .. ":" .. tostring(EDIT.on)
            for _, row in ipairs(own) do signature = signature .. ":" .. row.element .. ":" .. row.name end
            for _, row in ipairs(raid_rows or {}) do signature = signature .. ":" .. row.label .. ":" .. row.name .. ":" .. row.text end
            if signature ~= self._my_totems_signature then
                self._my_totems_signature = signature
                if visible and not self.my_totems then ensure_my_totems() end
                if self.my_totems then
                    if visible and EDIT.on then ensure_mover_plate(api, self.my_totems.mover) end
                    self.my_totems:render(own, publisher, visible, raid_rows)
                end
            end
        end
        local checks_vis = self.checks and panel_visible(self.checks.panel) or false
        if checks_vis then
            local tab = self.checks.tab
            local tab_dirty = (tab == "pull" and dirty_pull)
                or (tab == "gear" and dirty_gear)
                or (tab == "addons" and dirty_addons)
            local tab_active = (tab == "pull" and self.check and not self.check.sorted)
                or (tab == "gear" and self.gear and t < self.gear.ends + 1)
                or (tab == "addons" and self.addons and t < self.addons.ends + 1)
            if (not tick_mode and (not reply_only or tab_dirty))
                or self._tick_dirty or not self._checks_vis
                or tab_dirty or tab_active
            then
                self.checks:render()
            end
        end
        self._checks_vis = checks_vis
        local recap_vis = self.recap and panel_visible(self.recap.panel) or false
        if recap_vis then
            if not tick_mode or self._tick_dirty or not self._recap_vis or self.live_pull ~= nil then
                self:render_recap()
            end
        end
        self._recap_vis = recap_vis
        local overview_vis = self.overview and panel_visible(self.overview.panel) or false
        if overview_vis and (not self._overview_vis or not self.overview_at or t - self.overview_at > 1) then
            self.overview_at = t
            self.overview:render()
        end
        self._overview_vis = overview_vis
        if self.timers then
            local timers_on = ctx.enabled("timers")
            local st = self.state
            local subsec_timer = st.pull ~= nil or st.flash ~= nil or st["break"] ~= nil or #st.custom > 0
            local tsec = math.floor(t)
            local timer_due = not tick_mode or self._tick_dirty or subsec_timer
                or (active and self._timers_last_sec ~= tsec)
                or (not active and not self._timers_idle)
                or self._timers_last_on ~= timers_on
            if timer_due then
                self._timers_last_on = timers_on
                self._timers_idle = not active
                self._timers_last_sec = tsec
                if timers_on then self.timers:render(st, t) else Client.method(self.timers.frame, "Hide") end
            end
        end
        if self.bar then
            local in_combat = combat_locked(api)
            local bar_active = self.state.pull ~= nil or self.state["break"] ~= nil or self.state.ready_until ~= nil
            -- The bar holds secure marker buttons, so it only shows or hides out of combat.
            if in_combat then
                if Client.method(self.bar.frame, "IsShown") then
                    if not tick_mode or self._tick_dirty or bar_active or not self._bar_idle or self._bar_last_combat ~= true then
                        self.bar:render(self.state, t)
                        self._bar_idle = not bar_active
                        self._bar_last_combat = true
                    else
                        if self.bar.refresh_quiet then self.bar:refresh_quiet() end
                    end
                end
            else
                local bar_on = ctx.enabled("lead_bar")
                local edit_on = EDIT.on == true
                local vis
                if tick_mode and not self._tick_dirty and self._bar_last_vis ~= nil
                    and self._bar_last_ver == roster_ver and self._bar_last_demo == demo
                    and self._bar_last_combat == false and self._bar_last_on == bar_on
                    and self._bar_last_edit == edit_on
                then
                    vis = self._bar_last_vis
                else
                    vis = self:bar_visible()
                end
                if not tick_mode or self._tick_dirty or active or not self._bar_idle or self._bar_last_vis ~= vis
                    or self._bar_last_combat ~= false or self._bar_last_ver ~= roster_ver or self._bar_last_demo ~= demo
                    or self._bar_last_on ~= bar_on or self._bar_last_edit ~= edit_on
                then
                    self._bar_last_vis = vis
                    self._bar_last_combat = false
                    self._bar_last_ver = roster_ver
                    self._bar_last_demo = demo
                    self._bar_last_on = bar_on
                    self._bar_last_edit = edit_on
                    self._bar_idle = not active
                    local was_shown = Client.method(self.bar.frame, "IsShown") == true
                    if vis then
                        self.bar:render(self.state, t)
                        if not was_shown then Client.method(self.bar.frame, "Show") end
                    else
                        if was_shown then Client.method(self.bar.frame, "Hide") end
                        if self.bar.menu then self.bar.menu:hide() end
                    end
                elseif vis and Client.method(self.bar.frame, "IsShown") then
                    if self.bar.refresh_quiet then self.bar:refresh_quiet() end
                end
            end
        end
        self._tick_dirty = false
        self._cd_dirty = false
    end

    -- Strategy edit in a raid (addon/SYNC.md, "Strategy edit message"). A lead saves an edit: this PC
    -- shows it at once, the parts go to the raid in a paced queue, and one outbox event tells the bot.
    rt.edit_asm = Strategy.new_assembler()
    rt.edit_out = nil
    local function edit_id()
        local id
        repeat id = math.random(100000, 999999) until id ~= rt.last_edit_id
        rt.last_edit_id = id
        return id
    end

    -- item is the strategy that the editor shows. box_text is the text of the edit box.
    -- Returns true and the new item, or false and one short sentence.
    function rt:save_strategy_edit(item, box_text)
        if not ctx.enabled("strategy") then
            return false, "Boss strategy is off. Turn it on in Settings, Raid Tools."
        end
        if type(item) ~= "table" or type(item.boss_key) ~= "string" then return false, "No boss is selected." end
        local demo = ctx.demo()
        if not demo then
            if not is_lead() then return false, "Only the raid lead and assistants can edit a strategy." end
            if not Strategy.edit_key_ok(item.boss_key) then
                return false, "This boss name has a | sign. Edit this strategy in Discord."
            end
        end
        local boss = Strategy.item_plain(item).boss
        local strategy, err = Strategy.parse_box(box_text, {boss = boss, night = item.night})
        if not strategy then return false, err end
        local text = Strategy.to_edit_text(strategy)
        local bodies, plain
        if not demo then
            plain = Strategy.to_edit_text(strategy, true)
            bodies, err = Strategy.encode_edit(item.night, item.boss_key, item.id, edit_id(), plain, strategy.pull_check)
            if not bodies then
                return false, err == "too_long" and "The text is too long to send to the raid. Shorten it." or "The edit cannot be sent."
            end
        end
        local editor = info().self_name or ""
        local base = Strategy.confirmed_base(item.night, item.boss_key, item.id)
        local edited = Strategy.make_edit_item(strategy, base, item.night, item.boss_key, item.id, editor)
        ctx.apply_strategy_edit(edited, {night = item.night, boss_key = item.boss_key, base_id = item.id, text = text, editor = editor})
        if demo then return true, edited end
        local t = now()
        rt.edit_out = {bodies = bodies, index = 1, next_at = t, fails = 0, boss = item.boss, started = t}
        if ctx.record_strategy_edit then
            ctx.record_strategy_edit({night = item.night, boss_key = item.boss_key, strategy_id = item.id, text = plain})
        end
        ctx.message("Strategy saved. It is not confirmed. The raid gets it now, and the bot makes a draft for #raid-strategies.")
        return true, edited
    end

    -- Shaman totem plans (Totems.lua). The Groups page reads and edits them through rt.totems. They follow the
    -- Raid groups module. Only the RAID channel of the Raid Tools prefix carries them.
    rt.totems = Totems.new({
        roster = read_roster, prefs = prefs,
        send = function(body) return Client.send_raid_tools_message(api, body) end,
        locked = function() return Client.chat_lockdown(api) end,
        now = now,
        clock = function() return Client.now(api) end,
    })

    -- The demo has its own controller over the demo raid, so a solo player can try every Totems control. A share only loops back
    -- here and no game call is made. Blair Oak, an assistant, has shared the sample plan: it arrives by the real message path.
    -- /qm demo is the lead. /qm demo raider is the shaman Pine Marsh, who can read the shared plan. rt:reset_demo drops it all.
    local function new_demo_totems(kind)
        local plan = {
            ["Pine Marsh"] = {earth = "strengthofearth", water = "manaspring", air = "windfury"},
            ["Brook Hale"] = {earth = "stoneskin", fire = "searing", water = "healingstream", air = "graceofair"},
            ["Cove Ember"] = {earth = "tremor", fire = "flametongue", water = "manatide", air = "windwall"},
        }
        local ids = {}
        for name, picks in pairs(plan) do ids[Totems.identity(name, nil, "")] = picks end
        local self_name = kind == "raider" and "Pine Marsh" or "Alder Stone"
        local controller = Totems.new({
            roster = function() return true, demo_members(), {self_name = self_name, self_realm = ""} end,
            send = function() return true end,
            locked = function() return false end,
            now = now,
            clock = function() return Client.now(api) end,
        })
        for _, body in ipairs(assert(Totems.encode(1, ids))) do controller:on_message(body, "RAID", "Blair Oak") end
        return controller
    end

    -- The controller that the Groups page and the Me card use: the demo one in a demo, else the live one. Nil with the module off.
    function rt:active_totems()
        if not ctx.enabled("groups") then return nil end
        if not ctx.demo() then return rt.totems end
        local kind = ctx.demo_kind and ctx.demo_kind() == "raider" and "raider" or "lead"
        if not self.demo_totems or self.demo_totems.kind ~= kind then
            self.demo_totems = {kind = kind, controller = new_demo_totems(kind)}
        end
        return self.demo_totems.controller
    end

    -- The demo ends: the sample totems, a share that waits, and the moved players of the demo raid are gone.
    function rt:reset_demo()
        if self.checks then self.checks.demo_ran = {} end
        self.demo_pull_length = nil
        self._tick_dirty = true
        self.demo_totems, self.demo_groups = nil, nil
    end

    local function on_totem_message(body, channel, sender)
        if not ctx.enabled("groups") then return false end
        local got = rt.totems:on_message(body, channel, sender)
        if not got then return false end
        local own = {}
        for _, row in ipairs(got.mine) do own[#own + 1] = row.element_name .. ": " .. row.name end
        if got.mine_changed and #own > 0 then ctx.message(got.from .. " shared the totem plan. Your totems: " .. table.concat(own, ", ") .. ".") end
        if got.kept_draft then ctx.message(got.from .. " shared a totem plan. Your own plan stays. Use Load shared to take theirs.") end
        return true
    end

    -- The queue of parts. One part at a time. It waits in a chat lockdown, and backs off when the game refuses a part.
    local function drain_edit_out(t)
        local q = rt.edit_out
        if not q then return end
        if not ctx.enabled("strategy") or ctx.demo() or not is_lead() then rt.edit_out = nil return end
        if t - (q.last_ok or q.started or t) > Strategy.EDIT_IDLE_SECONDS - 5 then
            rt.edit_out = nil
            ctx.message("The raid did not get the whole edit. Press Save again when the fight is over.")
            return
        end
        if Client.chat_lockdown(api) or t < q.next_at then return end
        if Client.send_raid_tools_message(api, q.bodies[q.index]) then
            q.last_ok, q.fails, q.next_at = t, 0, t + 0.35
            q.index = q.index + 1
            if q.index > #q.bodies then rt.edit_out = nil end
        else
            q.fails = q.fails + 1
            q.next_at = t + 1.5
            if q.fails >= 8 then
                rt.edit_out = nil
                ctx.message("Could not send the edit to the raid. Press Save again.")
            end
        end
    end

    function rt:on_strategy_edit(body, channel, sender)
        if not ctx.enabled("strategy") or channel ~= "RAID" or type(sender) ~= "string" then return end
        local short = sender:match("^([^%-]+)") or sender
        if short == info().self_name or not info().in_raid or not lead_sender(sender) then return end
        local status, edit = Strategy.add_edit_part(rt.edit_asm, short, body, now())
        if status ~= "done" then return end
        local confirmed = Strategy.find_confirmed(edit.night, edit.boss_key)
        -- A copy that is newer than the start of the edit stays as it is.
        if confirmed and confirmed.id > edit.base_id then return end
        local boss = confirmed and Strategy.item_plain(confirmed).boss or edit.boss_key
        local strategy = Strategy.parse_edit(edit.text, {boss = boss, night = edit.night})
        if not strategy then return end
        if edit.ids then edit.text = Strategy.apply_check_links(strategy, edit.ids) or edit.text end
        local base = Strategy.confirmed_base(edit.night, edit.boss_key, edit.base_id)
        local item = Strategy.make_edit_item(strategy, base, edit.night, edit.boss_key, edit.base_id, short)
        ctx.apply_strategy_edit(item, {night = edit.night, boss_key = edit.boss_key, base_id = edit.base_id, text = edit.text, editor = short})
        ctx.message(short .. " edited " .. Strategy.item_plain(item).boss .. ". The edit is not confirmed.")
    end

    function rt:on_message(body, channel, sender)
        if ctx.demo() then return end
        if type(body) == "string" and body:match("^C[12]|") then return self:on_check_message(body, channel, sender) end
        if type(body) == "string" and body:sub(1, 3) == "G1|" then return self:on_gear_message(body, channel, sender) end
        if type(body) == "string" and body:sub(1, 3) == "V1|" then return self:on_addon_message(body, channel, sender) end
        if type(body) == "string" and body:match("^[EI]1|") then return self:on_strategy_edit(body, channel, sender) end
        if type(body) == "string" and body:sub(1, 3) == "O1|" then
            if channel ~= "RAID" or not ctx.enabled("groups") or not lead_sender(sender) then return end
            local id, role = body:match("^O1|([^|]+)|([a-z]+)$")
            if role ~= "auto" and role ~= "tank" and role ~= "healer" and role ~= "dps" then return end
            local name = self:role_target(id, true)
            if name then self:apply_role(name, RaidTools.normalize_role(role)) end
            return
        end
        if type(body) == "string" and (body == "A0" or body:sub(1, 3) == "A1|") then
            if on_totem_message(body, channel, sender) then self._tick_dirty = true end
            return
        end
        if type(body) == "string" and body:sub(1, 3) == "R1|" then
            local d = RaidTools.decode_death(body)
            local short = type(sender) == "string" and (sender:match("^([^%-]+)") or sender) or nil
            if d and channel == "RAID" and ctx.enabled("recap") and self.live_pull and d.key == self.live_pull.key and short
                and d.secs <= now() - (self.live_start or now()) + 5 then
                local class
                local _, raid = read_roster()
                for _, m in ipairs(raid or {}) do if m.name == short then class = m.class end end
                -- A report from another PC: its survival check shows only to a lead. A raider sees the own one.
                if class then
                    local ready, ready_items
                    if is_lead() == true then ready, ready_items = d.ready, d.ready_items end
                    add_death(short, class, d.secs, ready, ready_items)
                    self:render()
                end
            end
            return
        end
        if type(body) == "string" and (body:sub(1, 3) == "K1|" or body:sub(1, 3) == "K2|") then
            if not ctx.enabled("cooldowns") or channel ~= "RAID" then return end
            local short = type(sender) == "string" and (sender:match("^([^%-]+)") or sender) or nil
            if not short or short == info().self_name then return end
            local _, raid = read_roster()
            local class
            for _, m in ipairs(raid or {}) do if m.name == short then class = m.class end end
            if not class then return end
            local t = now()
            local cast = RaidTools.decode_cast(body)
            if cast then
                local row = cd_row(short, class, cast.key)
                row.reported, row.at, row.left, row.target = true, t, cast.left, cast.target
                local a = ABILITY_BY_KEY[cast.key]
                local p = self.live_pull
                local seen_key = short .. ":" .. cast.key
                if p and ctx.enabled("recap") and a.group == "bres" and a.class == class and cast.left > 60
                    and #p.bres < 40 and not (self.bres_seen and self.bres_seen[seen_key]) then
                    self.bres_seen = self.bres_seen or {}
                    self.bres_seen[seen_key] = true
                    table.insert(p.bres, {secs = t - (self.live_start or t),
                        text = (cast.key == "soulstone" and "Soulstone: " or (short .. " > ")) .. (cast.target or "?")})
                end
                if p and ctx.enabled("recap") then
                    note_cd_used(short, cast.key)
                    if cast.key == "divint" then note_divint(short) end
                end
            else
                for _, st in ipairs(RaidTools.decode_state(body) or {}) do
                    local row = cd_row(short, class, st.key)
                    sync_cooldown(row, t, st.left)
                end
            end
            self._cd_dirty = true
            self:render(true)
            return
        end
        if channel ~= "RAID" and channel ~= "PARTY" then return end
        local msg = RaidTools.decode(body)
        if not msg or not lead_sender(sender) then return end
        if not ctx.enabled("timers") then return end
        local self_name = info().self_name
        local short = type(sender) == "string" and (sender:match("^([^%-]+)") or sender)
        if short == self_name and self.own_echo and self.own_echo.body == body and now() < self.own_echo.until_t then
            self.own_echo = nil
            return
        end
        RaidTools.apply(self.state, msg, now())
        self:render()
    end

    -- A lead asks: this addon checks itself and answers by whisper. A lead gets answers.
    function rt:on_check_message(body, channel, sender)
        if not ctx.enabled("pull_check") then return end
        local short = type(sender) == "string" and (sender:match("^([^%-]+)") or sender) or nil
        local me = info().self_name
        local query = RaidTools.decode_query(body)
        if query then
            if channel ~= "RAID" or short == me or answered_recently(query.nonce, short) then return end
            if not lead_sender(sender) then return end
            local item = query.boss_key and ctx.find(query.night, query.boss_key)
            local rules = RaidTools.rules_for(item)
            rules.missing = (rules.id or 0) ~= query.id
            -- No copy of the strategy: no verdict for it. The id of this PC's copy tells the lead why.
            local result = rules.missing and {res = {}, bmask = "", cmask = ""} or own_result(rules, now())
            local answer = RaidTools.encode_answer(query.nonce, rules.id, result)
            -- A whisper that failed leaves the nonce free for the next try of the lead.
            if answer and Client.send_raid_tools_message(api, answer, sender) then
                mark_answered(query.nonce, short)
                local body2 = RaidTools.encode_kit(query.nonce, result.kit or RaidTools.kit_facts(own_facts()))
                if body2 then Client.send_raid_tools_message(api, body2, sender) end
            end
            self:render()
            return
        end
        local check = self.check
        if channel ~= "WHISPER" or not check or check.game_only or self:check_is_old() or not RaidTools.check_waiting(check, now()) then return end
        local row = check.by_name[short]
        if not row or row.offline then return end
        local kit, nonce = RaidTools.decode_kit(body)
        if kit then
            if nonce == check.nonce then
                row.kit = kit
                row.addon = RaidTools.addon_state(Client.ADDON_VERSION, nil, nil, kit.version)
                self.check_reply_pending = true
                self.check_reply_seq = (self.check_reply_seq or 0) + 1
                self._dirty_pull = true
            end
            return
        end
        local answer = RaidTools.decode_answer(body)
        if not answer or answer.nonce ~= check.nonce or row.state ~= "none" then return end
        local judged = row_from_answer(check.rules, row.name, row.class, answer)
        row.unscored, row.old = nil, nil
        for k, v in pairs(judged) do row[k] = v end
        self.check_reply_pending = true
        self.check_reply_seq = (self.check_reply_seq or 0) + 1
        self._dirty_pull = true
    end

    -- The addon check works even when every Raid Tools module is off, so a lead can see that.
    function rt:on_addon_message(body, channel, sender)
        local short = type(sender) == "string" and (sender:match("^([^%-]+)") or sender) or nil
        local me = info().self_name
        local query = RaidTools.decode_query("C1" .. body:sub(3))
        if query and body:sub(1, 5) == "V1|q|" then
            if channel ~= "RAID" or short == me or answered_recently("v" .. query.nonce, short) then return end
            if not lead_sender(sender) then return end
            local item = query.boss_key and ctx.find(query.night, query.boss_key)
            local off = {}
            for _, name in ipairs(ctx.module_names_off()) do off[#off + 1] = name end
            local answer = RaidTools.encode_addon_answer(query.nonce, Client.ADDON_VERSION, item and item.id or 0, off)
            if answer and Client.send_raid_tools_message(api, answer, sender) then mark_answered("v" .. query.nonce, short) end
            return
        end
        local answer = RaidTools.decode_addon_answer(body)
        local a = self.addons
        if not answer or channel ~= "WHISPER" or not a or answer.nonce ~= a.nonce then return end
        local row = a.by_name[short]
        if not row or row.version then return end
        local rules = a.rules or current_rules()
        row.version = answer.version
        row.strategy = rules.base and "--" or (answer.strategy_id == 0 and "missing")
            or (rules.id and answer.strategy_id < rules.id and "old copy") or "up to date"
        local labels = {}
        for _, name in ipairs(answer.off) do labels[#labels + 1] = ctx.module_label(name) end
        row.off_text = table.concat(labels, ", ")
        self.check_reply_pending = true
        self.check_reply_seq = (self.check_reply_seq or 0) + 1
        self._dirty_addons = true
    end

    function rt:on_gear_message(body, channel, sender)
        if not ctx.enabled("gear_check") then return end
        local short = type(sender) == "string" and (sender:match("^([^%-]+)") or sender) or nil
        local me = info().self_name
        local nonce = body:match("^G1|q|(%d%d%d%d)$")
        if nonce then
            if channel ~= "RAID" or short == me or answered_recently("g" .. nonce, short) then return end
            if not lead_sender(sender) then return end
            local rows, _, buffs = own_gear()
            local parts = RaidTools.encode_gear(nonce, ctx.player_class(), rows, buffs)
            if parts then
                local first = Client.send_raid_tools_message(api, parts[1], sender)
                local second = Client.send_raid_tools_message(api, parts[2], sender)
                if first and second then mark_answered("g" .. nonce, short) end
            end
            return
        end
        local answer = RaidTools.decode_gear(body)
        local g = self.gear
        if not answer or channel ~= "WHISPER" or not g or answer.nonce ~= g.nonce then return end
        local row = g.by_name[short]
        if not row or row.parts[answer.part] then return end
        row.parts[answer.part] = true
        for _, slot in ipairs(answer.slots) do row.raw[#row.raw + 1] = slot end
        if answer.buffs then row.buffs = answer.buffs end
        table.sort(row.raw, gear_slot_less)
        row.answered = row.parts[1] and row.parts[2] or false
        self.check_reply_pending = true
        self.check_reply_seq = (self.check_reply_seq or 0) + 1
        self._dirty_gear = true
    end

    -- A member's own timer, only on this PC.
    function rt:own_timer(secs, name)
        if not ctx.enabled("timers") then ctx.message("Raid timers are off. Turn them on in Settings, Raid Tools.") return end
        local event = RaidTools.apply(self.state, {kind = "timer", secs = secs, name = name, own = true}, now())
        if event and event.kind == "timer_full" then ctx.message("Three timers are running. Stop one first.") end
        self:render()
    end

    function rt:command(cmd)
        local word, rest = cmd:match("^(%S+)%s*(.*)$")
        word = word and word:lower()
        rest = rest or ""
        local lower_rest = rest:lower()
        if word == "pull" then
            if not ctx.enabled("timers") then ctx.message("Raid timers are off. Turn them on in Settings, Raid Tools.") return true end
            if lower_rest == "stop" or lower_rest == "cancel" then broadcast("pullx") self:render() return true end
            local secs = rest == "" and pull_length() or tonumber(rest)
            if not secs or not in_limit("pull", secs) then ctx.message("Use /qm pull, /qm pull 10 (3 to 30 seconds), or /qm pull stop.") return true end
            broadcast("pull", secs)
            self:render()
            return true
        elseif word == "break" then
            local minutes = tonumber(rest)
            if lower_rest == "stop" then broadcast("breakx") self:render() return true end
            if not minutes or minutes < 1 or minutes > 30 or minutes ~= math.floor(minutes) then
                ctx.message("Use /qm break 5 (1 to 30 minutes), or /qm break stop.") return true
            end
            broadcast("break", minutes * 60)
            self:render()
            return true
        elseif word == "timer" then
            local me, spec = rest:match("^([Mm][Ee])%s+(.*)$")
            local time_text, name = (spec or rest):match("^(%S+)%s+(.+)$")
            local secs = RaidTools.parse_time(time_text)
            local clean = RaidTools.clean_name(name)
            if lower_rest:match("^stop%s+") then
                local stop_name = RaidTools.clean_name(name)
                local own_row
                for _, row in ipairs(self.state.custom) do
                    if row.own and stop_name and row.name:lower() == stop_name:lower() then own_row = row end
                end
                if own_row then RaidTools.apply(self.state, {kind = "timerx", name = own_row.name}, now())
                elseif stop_name then broadcast("timerx", nil, stop_name) end
                self:render()
                return true
            end
            if not secs or not clean or secs < 5 or secs > 1800 then
                ctx.message("Use /qm timer 1:30 Buff up, or /qm timer me 2m Soulstone (5 s to 30 min, name up to 24 letters).")
                return true
            end
            if me then self:own_timer(secs, clean) else broadcast("timer", secs, clean) end
            self:render()
            return true
        elseif word == "pullcheck" or word == "check" then
            actions.run_check()
            return true
        elseif word == "gearcheck" then
            actions.run_gear()
            return true
        elseif word == "lastpull" then
            if lower_rest ~= "on" and lower_rest ~= "off" then
                ctx.message("Use /qm lastpull on or /qm lastpull off. The notice after a pull is " .. (self:last_pull_notice_on() and "on." or "off."))
                return true
            end
            prefs().last_pull_notice = lower_rest == "on"
            ctx.message("The notice after a pull is " .. lower_rest .. ".")
            return true
        elseif word == "addoncheck" then
            actions.run_addons()
            return true
        elseif word == "stop" then
            actions.stop_all()
            self:render()
            return true
        end
        return false
    end

    function rt:on_event(event, ...)
        if event == "CHAT_MSG_ADDON" then
            local prefix, body, channel, sender = ...
            if prefix ~= RaidTools.PREFIX then return end
            if type(body) == "string" and (body:sub(1, 3) == "K1|" or body:sub(1, 3) == "K2|") then
                self:on_message(body, channel, sender)
                return
            end
            self._tick_dirty = true
            self:on_message(body, channel, sender)
            if not self.check_reply_pending then self:render() end
            return
        elseif event == "UNIT_SPELLCAST_SENT" then
            local unit, target, guid, spell_id = ...
            if Client.readable_string(api, unit) and unit == "player" and Client.readable_number(api, spell_id) then
                if not Client.readable_string(api, target) then target = nil end
                if not Client.readable_string(api, guid) then guid = nil end
                self.cd_targets[spell_id] = {target = target, guid = guid, at = now()}
            end
            return
        elseif event == "UNIT_SPELLCAST_FAILED" or event == "UNIT_SPELLCAST_INTERRUPTED" then
            local unit, guid, spell_id = ...
            if not (Client.readable_string(api, unit) and unit == "player" and Client.readable_number(api, spell_id)) then return end
            Client.site("cooldown_target")
            local sent = self.cd_targets[spell_id]
            if sent and sent.guid and Client.readable_string(api, guid) and sent.guid == guid then self.cd_targets[spell_id] = nil end
            Client.site(nil)
            return
        elseif event == "UNIT_SPELLCAST_SUCCEEDED" then
            local unit, guid, spell_id = ...
            if not (Client.readable_string(api, unit) and unit == "player" and Client.readable_number(api, spell_id)) then return end
            Client.site("cooldown_target")
            local sent = self.cd_targets[spell_id]
            self.cd_targets[spell_id] = nil
            local target = sent and sent.guid and Client.readable_string(api, guid) and sent.guid == guid and now() - sent.at <= 30 and sent.target or nil
            if type(target) ~= "string" or target == "" or target:find("[|%c,]") or #target > 48 then target = nil end
            Client.site(nil)
            local name = Client.spell_name(api, spell_id)
            -- A Healthstone or a potion has a cooldown that the recap checks at the own death.
            if name and RaidTools.SURVIVAL_ITEM_SET[name] then self.survival_used_at = now() end
            if not ctx.enabled("cooldowns") then return end
            local a = name and ABILITY_BY_NAME[name:lower()]
            if not a then return end
            self._cd_dirty = true
            -- The game sets the cooldown a moment after the cast.
            self.cd_pending[#self.cd_pending + 1] = {key = a.key, id = spell_id, at = now() + 0.3, target = target}
            self.used_this_pull = self.used_this_pull or {}
            self.used_this_pull[a.key] = true
            if ctx.enabled("recap") then
                note_cd_used(info().self_name or "You", a.key)
                if a.key == "divint" then note_divint(info().self_name or "You") end
            end
            self:render(true)
            return
        elseif event == "UNIT_AURA" or event == "UNIT_INVENTORY_CHANGED" then
            local unit = ...
            if not Client.readable_string(api, unit) or unit ~= "player" then return end
            self.raider_cache = nil
            if self.checks and panel_visible(self.checks.panel) then self.checks:render() end
            return
        elseif event == "PLAYER_EQUIPMENT_CHANGED" or event == "GET_ITEM_INFO_RECEIVED" or event == "UPDATE_INVENTORY_DURABILITY" then
            self.raider_cache = nil
            if self.checks and panel_visible(self.checks.panel) then self.checks:render() end
            return
        elseif event == "PLAYER_TARGET_CHANGED" then
            if self.bar and Client.method(self.bar.frame, "IsShown") then self.bar:render(self.state, now()) end
            return
        end
        self._tick_dirty = true
        local entering_combat = event == "PLAYER_REGEN_DISABLED"
        if entering_combat then
            self:on_combat_start()
            if self.bar and self.bar.menu then self.bar.menu:hide() end
            if EDIT.on then
                lock_all(true)
                ctx.message("Edit mode closed for combat.")
            end
        elseif event == "PLAYER_REGEN_ENABLED" then
            self:on_combat_end()
        end
        if event == "GROUP_ROSTER_UPDATE" or event == "PLAYER_REGEN_ENABLED" then rt.clear_roster_cache() end
        if event == "SPELLS_CHANGED" or event == "PLAYER_LOGIN" then
            refresh_own_known()
            if event == "PLAYER_LOGIN" then
                if ctx.enabled("groups") then self.totems.refresh() end
                self:queue_recap_reopen()
            end
        elseif event == "PLAYER_REGEN_ENABLED" or event == "GROUP_ROSTER_UPDATE" then
            if event == "PLAYER_REGEN_ENABLED" and self.bar and self.bar.ensure_markers then self.bar:ensure_markers() end
            if self.layout and self.layout_run then self.layout_run() end
            self:render_groups()
            if event == "GROUP_ROSTER_UPDATE" then
                rt.totems.refresh()
                if self.check then
                    role_members()
                    self:render_checks()
                end
            end
            if ctx.enabled("cooldowns") and info().in_raid then report_state(event == "GROUP_ROSTER_UPDATE") end
        elseif event == "CHAT_MSG_WHISPER" then
            local text, sender = ...
            if ctx.enabled("groups") and prefs().whisper_invite and Client.readable_string(api, text) and text:lower():match("^%s*inv%s*$") then
                local short = Client.readable_string(api, sender) and (sender:match("^([^%-]+)") or sender) or nil
                if short and Client.is_guild_member(api, short) and not Client.in_combat(api) then
                    if Client.in_group(api) and not info().in_raid and Client.party_size(api) >= 5 then
                        Client.convert_to_raid(api)
                        self.pending_invites = self.pending_invites or {}
                        self.pending_invites[#self.pending_invites + 1] = {name = short, at = now() + 0.5, give_up = now() + 5}
                    else
                        Client.invite(api, short)
                    end
                end
            end
        elseif event == "PARTY_INVITE_REQUEST" then
            local inviter = ...
            local short = Client.readable_string(api, inviter) and (inviter:match("^([^%-]+)") or inviter) or nil
            if ctx.enabled("groups") and prefs().accept_guild_invites and short and Client.is_guild_member(api, short)
                and not Client.in_group(api) and not Client.in_combat(api) and Client.accept_group(api) then
                ctx.message("You joined the group of " .. short .. ".")
            end
        elseif event == "ZONE_CHANGED_NEW_AREA" or event == "PLAYER_ENTERING_WORLD" then
            self:update_logging()
            -- A raid wipe sends the players out of the instance as ghosts, often before ENCOUNTER_END reaches
            -- this client. A pull that started in a raid instance and is still open outside of it is a wipe.
            local live = self.live
            local raid_pull = self.live_pull and live and live.in_raid
            if (raid_pull or self.encounter_in_raid) and not Client.in_raid_instance(api) then
                if raid_pull then self:announce_pull(end_pull(false, true)) end
                self.encounter_in_raid = nil
                self.encounter = nil
                if self.state.fight then self.state.fight.stopped = now() end
            end
        elseif event == "READY_CHECK" then
            local initiator = ...
            local short = Client.readable_string(api, initiator) and (initiator:match("^([^%-]+)") or initiator) or nil
            if short == info().self_name and is_lead() and ctx.enabled("pull_check") and prefs().check_on_ready ~= false then
                actions.run_check({ready_check = true})
            end
        elseif event == "READY_CHECK_CONFIRM" then
            -- The answer of a player in the game popup. Only the window of a ready check keeps it.
            local rc = self.check and self.check.ready_check
            if rc and not rc.finished then
                local name, answer = Client.ready_confirm(api, ...)
                -- Only a name that is a row of this window counts. A part of a two-word name is not a player.
                if name and self.check.by_name[name] then
                    rc.answers[name] = answer
                    self:render()
                end
            end
        elseif event == "READY_CHECK_FINISHED" then
            local rc = self.check and self.check.ready_check
            if rc and not rc.finished then
                read_ready_answers(self.check)
                rc.finished = true
                self:render()
            end
        elseif event == "PLAYER_DEAD" then
            if ctx.enabled("recap") and self.live_pull then
                local secs = now() - (self.live_start or now())
                local ready, ready_items = survival_ready()
                self.personal_death = {name = Client.player_name(api), start = self.live_pull.started_at, ready = ready, items = ready_items}
                add_death(info().self_name or "You", ctx.player_class(), secs, ready, ready_items)
                if info().in_raid then queue_send(RaidTools.encode_death(self.live_pull.key, secs)) end
            end
        elseif event == "ENCOUNTER_START" then
            local encounter_id, name, difficulty = ...
            if not ctx.demo() then
                -- Any earlier open pull never got its end: close it as a wipe and seal all prior pulls so a new encounter never rewrites them.
                end_pull(false, true)
                local list = recap_store().pulls
                for i = 1, #list do
                    local p = list[i]
                    if p.result ~= "kill" and p.result ~= "wipe" then
                        p.result = "wipe"
                        p.duration = RaidTools.last_event_secs(p)
                    end
                    p.late = nil
                end
                if ctx.enabled("recap") then
                    start_pull(type(name) == "string" and name or nil, encounter_id, difficulty)
                end
            end
            self.pending_notice = nil
            if self.pull_notice then self.pull_notice.until_t = nil; Client.method(self.pull_notice.frame, "Hide") end
            self.used_this_pull = {}
            self.bres_seen = {}
            self.encounter = true
            self.encounter_in_raid = Client.in_raid_instance(api)
            if ctx.enabled("timers") and prefs().show_fight_time ~= false then self.state.fight = {start = now()} end
        elseif event == "ENCOUNTER_END" then
            local encounter_id, _, difficulty, _, success = ...
            local won = success == 1 or success == true
            if self.live_pull then self:announce_pull(end_pull(won))
            elseif won then self:settle_late_pull(encounter_id, difficulty) end
            self.encounter = nil
            self.encounter_in_raid = nil
            if self.state.fight then self.state.fight.stopped = now() end
        end
        self:render()
        if entering_combat then EDIT.combat = false end
    end

    -- The chat line and the notice of a pull that ended. They run once, because the pull is closed.
    function rt:announce_pull(ended)
        if not ended or not ctx.enabled("recap") then return end
        if is_lead() then ctx.message(RaidTools.chat_summary(ended, recap_store().pulls)) end
        if self:last_pull_notice_on() then
            ensure_pull_notice()
            self.pending_notice = {id = ended.id, text = RaidTools.pull_notice_text(ended), ok = ended.result == "kill"}
        end
    end
    -- A saved pull with no result is not the pull of now, because a reload or a disconnect lost the live state.
    -- It was a wipe. It ends at the last thing that was saved in it.
    function rt:close_old_pulls()
        if ctx.demo() then return end
        local list = recap_store().pulls
        RaidTools.prune_unlogged_pulls(api, list)
        for _, p in ipairs(list) do
            if p ~= self.live_pull and p.result ~= "kill" and p.result ~= "wipe" then
                p.result = "wipe"
                p.duration = RaidTools.last_event_secs(p)
                p.late = true
            end
        end
    end

    -- A pull that this addon closed early (a reload, or a release out of the instance) was a kill after all.
    -- The newest such pull of the same boss, from the last 15 minutes, gets the kill. No second chat line.
    function rt:settle_late_pull(encounter_id, difficulty)
        if ctx.demo() then return end
        local key, unix = RaidTools.pull_key(encounter_id, difficulty), Client.now(api)
        local pulls = recap_store().pulls
        for i = #pulls, 1, -1 do
            local p = pulls[i]
            if p.late and p.key == key and p.started_at and unix - p.started_at <= 900 then
                p.result, p.late, p.boss_pct, p.wipe_called = "kill", nil, nil, nil
                local diff = RaidTools.kill_diff(pulls, p)
                p.kill_diff, p.first_kill = diff, diff == nil
                return p
            end
        end
    end

    -- The notice after a pull. On by default for a lead, and each member can turn it on or off: /qm lastpull on|off.
    function rt:last_pull_notice_on()
        local value = prefs().last_pull_notice
        if value ~= nil then return value == true end
        return is_lead() == true
    end
    -- The notice is passive. Only a click opens the hub.
    function rt:flush_pull_notice(t)
        local pending = self.pending_notice
        if not pending then return end
        self.pending_notice = nil
        local notice = ensure_pull_notice()
        if not notice then return end
        notice.pull_id = pending.id
        notice:post(pending.text, pending.ok and NOTICE_GREEN or NOTICE_RED, t or now())
    end
    -- The pull check is old when a pull ended after it started, or when another boss or strategy revision is shown now.
    function rt:check_is_old()
        local check = self.check
        if check and not check.retired and RaidTools.rules_key(check.rules or RaidTools.rules_for(nil)) ~= RaidTools.rules_key(current_rules()) then
            check.retired = true
        end
        return (check and check.retired == true) or RaidTools.check_is_old(check, self.last_pull_end)
    end
    -- Open the Recap tab at one pull.
    function rt:open_pull(id)
        -- The tabs exist only after the hub opened once; the Main hook works before that.
        if self.open_tab then self.open_tab("recap") elseif ctx.open_recap then ctx.open_recap() end
        local view = self.recap
        local p = id and pull_by_id(id)
        if view and p then view:show_pull(p) end
    end

    local function drain_demo(state, t, apply)
        local queue = state.demo_queue
        for i = #queue, 1, -1 do
            local q = queue[i]
            if t >= q.at then
                table.remove(queue, i)
                apply(state.by_name[q.name], q)
            end
        end
    end

    function rt:on_tick()
        local t = now()
        -- The buffs change without a roster event. The Groups page reads them again every 2 seconds while it shows,
        -- and draws again when a read changed. The Totems tab draws every time: its state has no read here.
        local groups_shown = self.groups ~= nil and panel_visible(self.groups.panel)
        set_aura_watch(groups_shown or (self.live_pull ~= nil and ctx.enabled("recap")))
        if groups_shown and (not self.groups_at or t - self.groups_at >= 2) then
            self.groups_at = t
            if self.groups.mode == "totems" or groups_changed() then self:render_groups() end
        end
        if self.layout and self.layout_run then self.layout_run() end
        if self.convert_until then
            if t >= self.convert_until or info().in_raid or prefs().auto_convert_raid == false then
                self.convert_until = nil
            elseif Client.party_size(api) >= 2 and t - (self.convert_at or -10) >= 2 then
                self.convert_until, self.convert_at = nil, t
                Client.convert_to_raid(api)
            end
        end
        if self.pending_invites and #self.pending_invites > 0 then
            -- A queued invite from Invite confirmed needs a raid. Once someone joined the party, the group becomes a raid.
            if not info().in_raid and t - (self.convert_at or -10) >= 2 and Client.party_size(api) >= 2 and prefs().auto_convert_raid ~= false then
                for _, p in ipairs(self.pending_invites) do
                    if p.convert then self.convert_at = t; Client.convert_to_raid(api); break end
                end
            end
            local waiting = {}
            for _, p in ipairs(self.pending_invites) do
                if t >= p.at and info().in_raid and not Client.in_combat(api) then
                    Client.invite(api, p.name)
                elseif t >= p.give_up then
                    ctx.message("Could not invite " .. p.name .. ". The group did not change to a raid.")
                else
                    waiting[#waiting + 1] = p
                end
            end
            self.pending_invites = waiting
        end
        local check = self.check
        if check and check.demo_queue then
            drain_demo(check, t, function(row, q)
                if q.finish then
                    if check.ready_check then check.ready_check.finished = true end
                    self._tick_dirty = true
                elseif q.confirm ~= nil then
                    if check.ready_check then check.ready_check.answers[q.name] = q.confirm end
                    self._tick_dirty = true
                elseif row and row.state == "none" then
                    row.kit = q.kit
                    local judged = row_from_answer(check.rules, row.name, row.class, q.answer)
                    for k, v in pairs(judged) do row[k] = v end
                    self._tick_dirty = true
                end
            end)
        end
        local rc = check and check.ready_check
        if rc and not rc.finished and (t >= (rc.next_read or 0) or t >= rc.started + RaidTools.READY_CHECK_WAIT) then
            rc.next_read = t + 1
            local changed = read_ready_answers(check)
            -- The game ended the check, but this addon did not see the end.
            if t >= rc.started + RaidTools.READY_CHECK_WAIT then rc.finished = true end
            if changed or rc.finished then self._tick_dirty = true end
        end
        if check and not check.sorted then
            if not ctx.demo() and t >= check.ends then
                for _, row in ipairs(check.rows) do
                    local presence, legacy
                    if ctx.addon_seen then presence, legacy = ctx.addon_seen(row.name) end
                    local last = self.addons and self.addons.by_name[row.name]
                    row.addon = RaidTools.addon_state(Client.ADDON_VERSION, presence, legacy, row.kit and row.kit.version or last and last.version)
                end
            end
            RaidTools.update_shown(check, t)
            RaidTools.sort_rows(check.rows)
            if t >= check.ends and not (rc and not rc.finished) then
                check.sorted = true
                self._tick_dirty = true
            end
        end
        if self.state.ready_until and t >= self.state.ready_until then
            self.state.ready_until = nil
            self._tick_dirty = true
        end
        if self.check_popup and Client.method(self.check_popup.frame, "IsShown") then
            local hub_open = ctx.hub_open ~= nil and ctx.hub_open() == true
            if ((hub_open and not (check and check.ready_check)) or self:check_is_old()) and not EDIT.on then Client.method(self.check_popup.frame, "Hide")
            elseif check and ctx.enabled("pull_check") and not check.popup_closed then self.check_popup:render(check, t)
            elseif not EDIT.on then Client.method(self.check_popup.frame, "Hide") end
        end
        if self.notice then self.notice:tick(t) end
        if self.pull_notice then self.pull_notice:tick(t) end
        self:flush_pull_notice(t)
        local reopen = self.reopen
        if reopen and t >= reopen.at and not Client.in_combat(api) then
            self.reopen = nil
            if pull_by_id(reopen.id) then
                self:open_pull(reopen.id)
                if self.recap then
                    self.recap.reloaded = reopen.id
                    self.recap:render()
                end
            end
        end
        for i = #self.cd_pending, 1, -1 do
            local p = self.cd_pending[i]
            if t >= p.at then
                table.remove(self.cd_pending, i)
                local left = Client.spell_cooldown_left(api, p.id) or ABILITY_BY_KEY[p.key].cd
                local row = cd_row(info().self_name, ctx.player_class(), p.key)
                row.reported, row.at, row.left, row.target, row.cd = true, t, left, p.target, math.max(left, 1)
                self._cd_dirty = true
                if info().in_raid then queue_send(RaidTools.encode_cast(p.key, left, p.target)) end
            end
        end
        if not ctx.enabled("cooldowns") and #self.cd_out > 0 then
            -- Cooldown reports wait no longer when the module is off. Death reports stay.
            local keep = {}
            for _, body in ipairs(self.cd_out) do if body:sub(1, 1) ~= "K" then keep[#keep + 1] = body end end
            self.cd_out = keep
        end
        if self.live_pull and ctx.enabled("recap") then poll_pull(t) end
        Strategy.prune_assembler(self.edit_asm, t)
        drain_edit_out(t)
        local totems = self:active_totems()
        if totems then
            local before = totems.live
            totems:tick(t)
            if before ~= totems.live then self._tick_dirty = true end
        end
        if #self.cd_out > 0 and not Client.chat_lockdown(api) and (not self.cd_sent_at or t - self.cd_sent_at > 0.25) then
            self.cd_sent_at = t
            Client.send_raid_tools_message(api, table.remove(self.cd_out, 1))
        end
        if ctx.demo() and ctx.enabled("cooldowns") then self:demo_cooldowns(t) end
        if self.addons and self.addons.demo_queue then
            drain_demo(self.addons, t, function(row, q)
                if row then row.version, row.strategy, row.off_text = q.version, q.strategy, q.off; self._tick_dirty = true end
            end)
        end
        if self.gear and self.gear.demo_queue then
            drain_demo(self.gear, t, function(row, q)
                if row then row.raw, row.parts, row.answered = q.raw, {true, true}, true; self._tick_dirty = true end
            end)
        end
        if RaidTools.active(self.state) then
            local ended = RaidTools.tick(self.state, t)
            for _, e in ipairs(ended) do
                self._tick_dirty = true
                if (e.kind == "break" or e.kind == "timer") and ctx.enabled("timers") then Client.play_sound(api, "ready") end
                if e.kind == "pull" and ctx.demo() and self.demo_fight then
                    self.demo_fight = nil
                    if prefs().show_fight_time ~= false then self.state.fight = {start = t} end
                end
            end
            if self.state.fight and ctx.demo() and not self.state.fight.stopped and t - self.state.fight.start > 20 then
                self.state.fight.stopped = t
                self._tick_dirty = true
            end
        end
        self:render(true)
    end

    -- Own event frame and ticker, so Main.lua needs only a few hooks.
    local events = Client.create_frame(api, "Frame", nil, api.UIParent)
    if events then
        local unit_events = {
            UNIT_AURA = true,
            UNIT_INVENTORY_CHANGED = true,
            UNIT_SPELLCAST_SENT = true,
            UNIT_SPELLCAST_SUCCEEDED = true,
            UNIT_SPELLCAST_FAILED = true,
            UNIT_SPELLCAST_INTERRUPTED = true,
        }
        local has_unit_reg = type(events.RegisterUnitEvent) == "function"
        for _, ev in ipairs({"CHAT_MSG_ADDON", "GROUP_ROSTER_UPDATE", "PLAYER_REGEN_DISABLED", "PLAYER_REGEN_ENABLED",
            "PLAYER_TARGET_CHANGED", "ENCOUNTER_START", "ENCOUNTER_END", "PLAYER_EQUIPMENT_CHANGED", "GET_ITEM_INFO_RECEIVED",
            "UNIT_AURA", "UNIT_INVENTORY_CHANGED", "UPDATE_INVENTORY_DURABILITY", "UNIT_SPELLCAST_SENT", "UNIT_SPELLCAST_SUCCEEDED", "UNIT_SPELLCAST_FAILED", "UNIT_SPELLCAST_INTERRUPTED",
            "SPELLS_CHANGED", "PLAYER_LOGIN", "PLAYER_DEAD", "CHAT_MSG_WHISPER", "PARTY_INVITE_REQUEST", "ZONE_CHANGED_NEW_AREA", "PLAYER_ENTERING_WORLD", "READY_CHECK",
            "READY_CHECK_CONFIRM", "READY_CHECK_FINISHED"}) do
            if unit_events[ev] and has_unit_reg then
                Client.method(events, "RegisterUnitEvent", ev, "player")
            else
                Client.method(events, "RegisterEvent", ev)
            end
        end
        local acc, next_tick = 0, 0.1
        local reply_cd, last_reply_seq = 0, 0
        Client.bind_raid_events(api, events, function(_, event, ...)
            if event == "CHAT_MSG_ADDON" then
                if (...) ~= RaidTools.PREFIX then return end
            elseif unit_events[event] then
                local unit = ...
                if not Client.readable_string(api, unit) or unit ~= "player" then return end
            elseif event == "GET_ITEM_INFO_RECEIVED" or event == "UPDATE_INVENTORY_DURABILITY" then
                if event == "GET_ITEM_INFO_RECEIVED" and rt.gear then rt.gear.refresh_at = nil end
                if not rt.raider_cache and not (rt.checks and panel_visible(rt.checks.panel)) then return end
            elseif event == "PLAYER_TARGET_CHANGED" then
                if not (rt.bar and Client.method(rt.bar.frame, "IsShown")) then return end
            end
            next_tick = 0.1
            if ctx.transition and (event == "ENCOUNTER_START" or event == "ENCOUNTER_END" or event == "UNIT_SPELLCAST_SENT") then
                ctx.transition(event)
            end
            local ok, err = Client.xcall(rt.on_event, rt, event, ...)
            if not ok and ctx.error then ctx.error("raid_tools_event", err, event) end
        end, function(ev)
            if ev == "PLAYER_REGEN_DISABLED" then
                rt:on_combat_start()
                if rt.bar and rt.bar.menu then rt.bar.menu:hide() end
                rt:exit_edit_mode()
            elseif ev == "PLAYER_REGEN_ENABLED" then
                rt:on_combat_end()
            end
        end)
        Client.method(events, "SetScript", "OnUpdate", function(_, elapsed)
            -- Leading-edge draw for check replies, then debounce bursts to 10 Hz or flush on the first quiet frame.
            local dt = elapsed or 0
            acc = acc + dt
            if reply_cd > 0 then reply_cd = reply_cd - dt end
            if acc < next_tick then
                if rt.check_reply_pending then
                    local seq = rt.check_reply_seq or 0
                    if reply_cd <= 0 or seq == last_reply_seq then
                        reply_cd = 0.1
                        last_reply_seq = seq
                        rt:render(false, true)
                    else
                        last_reply_seq = seq
                    end
                end
                return
            end
            if acc < 0.5 and not rt.check_reply_pending then
                local st = rt.state
                local busy = st.pull ~= nil or st.flash ~= nil or st["break"] ~= nil or #st.custom > 0
                    or #rt.cd_pending > 0 or #rt.cd_out > 0 or rt.edit_out ~= nil
                    or (rt.pending_invites and #rt.pending_invites > 0) or (rt.check and not rt.check.sorted)
                    or (rt.notice and rt.notice.until_t) or (rt.pull_notice and rt.pull_notice.until_t) or rt.pending_notice
                    or (rt.gear and now() < rt.gear.ends + 1) or (rt.addons and now() < rt.addons.ends + 1)
                if not busy then
                    next_tick = 0.5
                    return
                end
            end
            acc = 0
            next_tick = 0.1
            if rt.check_reply_pending then
                reply_cd = 0.1
                last_reply_seq = rt.check_reply_seq or 0
            end
            local ok, err = Client.xcall(rt.on_tick, rt)
            if not ok and ctx.error then ctx.error("raid_tools_tick", err) end
        end)
    end
    rt.events = events
    refresh_own_known()
    rt:set_locked(true)
    rt:queue_recap_reopen()
    rt:close_old_pulls()
    return rt
end

if type(ns) == "table" then ns.RaidTools = RaidTools end
return RaidTools
