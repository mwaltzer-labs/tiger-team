local count = 0
local function equal(actual, expected, label)
    assert(actual == expected, (label and label .. ": " or "") .. tostring(actual) .. " ~= " .. tostring(expected))
end
local function test(name, fn)
    local ok, err = pcall(fn)
    if not ok then error(name .. ": " .. tostring(err), 0) end
    count = count + 1
    print("PASS " .. name)
end

local RaidTools = dofile("addon/TigerQuartermaster/RaidTools.lua")

test("timer messages encode and decode only in the exact form", function()
    equal(RaidTools.encode("pull", 10), "T1|pull|10")
    equal(RaidTools.encode("pull", 2), nil, "pull below 3 s")
    equal(RaidTools.encode("pull", 31), nil, "pull above 30 s")
    equal(RaidTools.encode("break", 300), "T1|break|300")
    equal(RaidTools.encode("timer", 90, "Buff up"), "T1|timer|90|Buff up")
    equal(RaidTools.encode("timer", 90, "Bad|cffff0000"), nil, "a pipe never passes")
    equal(RaidTools.encode("timer", 90, string.rep("a", 25)), nil, "name too long")
    equal(RaidTools.decode("T1|pull|10").secs, 10)
    equal(RaidTools.decode("T1|pullx").kind, "pullx")
    equal(RaidTools.decode("T1|timer|90|Buff up").name, "Buff up")
    equal(RaidTools.decode("T1|pull|010"), nil, "leading zero is not the exact form")
    equal(RaidTools.decode("T1|pull|10|x"), nil)
    equal(RaidTools.decode("T1|timer|90|Bad|c"), nil)
    equal(RaidTools.decode("T2|pull|10"), nil)
    equal(RaidTools.decode(5), nil)
end)

test("time text parses to seconds", function()
    equal(RaidTools.parse_time("90"), 90)
    equal(RaidTools.parse_time("90s"), 90)
    equal(RaidTools.parse_time("1:30"), 90)
    equal(RaidTools.parse_time("5m"), 300)
    equal(RaidTools.parse_time("2m30s"), 150)
    equal(RaidTools.parse_time("soon"), nil)
end)

test("only the raid leader or an assistant can start a raid timer", function()
    local ranks = {["alder stone"] = 2, ["blair oak"] = 1, ["casey reed"] = 0}
    assert(RaidTools.sender_is_lead("Alder Stone-Forever", ranks))
    assert(RaidTools.sender_is_lead("Blair Oak", ranks))
    assert(not RaidTools.sender_is_lead("Casey Reed-Forever", ranks))
    assert(not RaidTools.sender_is_lead("Stranger", ranks))
    -- With realms: a same-name player from another realm does not pass.
    local realms = {["blair oak"] = "Elsewhere"}
    assert(RaidTools.sender_is_lead("Alder Stone-Forever", ranks, realms, "Forever"))
    assert(not RaidTools.sender_is_lead("Alder Stone-Elsewhere", ranks, realms, "Forever"))
    assert(RaidTools.sender_is_lead("Blair Oak-Elsewhere", ranks, realms, "Forever"))
    assert(not RaidTools.sender_is_lead("Blair Oak-Forever", ranks, realms, "Forever"))
    assert(RaidTools.sender_is_lead("Alder Stone", ranks, realms, "Forever"), "no realm in the sender")
end)

test("the pull countdown ends with Pull! and a cancel shows a line", function()
    local st = RaidTools.new_state()
    equal(RaidTools.apply(st, {kind = "pull", secs = 10}, 100).kind, "pull_start")
    assert(RaidTools.active(st))
    equal(#RaidTools.tick(st, 105), 0)
    local ended = RaidTools.tick(st, 110)
    equal(ended[1].kind, "pull")
    equal(st.flash.text, "Pull!")
    RaidTools.tick(st, 112)
    equal(st.flash, nil)
    assert(not RaidTools.active(st))
    RaidTools.apply(st, {kind = "pull", secs = 10}, 200)
    RaidTools.apply(st, {kind = "pullx"}, 202)
    equal(st.pull, nil)
    equal(st.flash.text, "Pull cancelled.")
end)

test("custom timers are at most three, sorted by time left, and a same name replaces", function()
    local st = RaidTools.new_state()
    RaidTools.apply(st, {kind = "timer", secs = 60, name = "A"}, 0)
    RaidTools.apply(st, {kind = "timer", secs = 30, name = "B"}, 0)
    RaidTools.apply(st, {kind = "timer", secs = 90, name = "C"}, 0)
    equal(RaidTools.apply(st, {kind = "timer", secs = 10, name = "D"}, 0).kind, "timer_full")
    RaidTools.apply(st, {kind = "timer", secs = 5, name = "a"}, 0)
    equal(#st.custom, 3)
    RaidTools.apply(st, {kind = "break", secs = 300}, 0)
    local rows = RaidTools.rows(st, 1)
    equal(rows[1].name, "Break")
    equal(rows[2].name, "a")
    equal(rows[3].name, "B")
    local ended = RaidTools.tick(st, 6)
    equal(ended[1].name, "a")
    equal(st.flash.text, "a: time is up.")
end)

test("the fight time counts up and hides 5 seconds after the end", function()
    local st = RaidTools.new_state()
    st.fight = {start = 10}
    local rows = RaidTools.rows(st, 72)
    equal(rows[1].name, "Fight")
    equal(RaidTools.clock(rows[1].up), "1:02")
    st.fight.stopped = 80
    RaidTools.tick(st, 84)
    assert(st.fight)
    RaidTools.tick(st, 85)
    equal(st.fight, nil)
end)

test("the pull check finds a bag item by ID and an active buff by spell ID or name", function()
    local rules = {buffs = {}, consumables = {"Flask of the Titans", "Flask of Supreme Power", "Flask of Distilled Wisdom",
        "Greater Fire Protection Potion", "Fire Protection Potion", "Test Elixir",
        "Flask of Chromatic Resistance"}, resistances = {}, durability = 60}
    local result = RaidTools.evaluate(rules, {
        buffs = {"Localized Supreme Power", "Distilled Wisdom", "Fire Protection", "Test Power", "Chromatic Resistance"},
        buff_ids = {[1] = 17628, [3] = 17543, [4] = 321, [5] = 999},
        item_count = function(item)
            assert(type(item) == "number", "Known items use only the item ID for bag counts.")
            return item == 13510 and 1 or 0
        end,
        item_id = function(item) return item == "Test Elixir" and 123 or nil end,
        item_spell = function(item) if item == 123 then return "Test Power", 321 end end,
    })
    equal(result.cmask, "1111010")
    equal(result.lines[5].label, "Fire Protection Potion")
    equal(result.lines[5].value, "Missing")
end)

test("the pull check judges buffs with group versions, bag items, resistances and durability", function()
    local rules = RaidTools.rules_for({id = 4, night = "wednesday", boss_key = "bandalar", boss = "Bandalar", pull_check = {
        buffs = {"Power Word: Fortitude", "Arcane Intellect"}, consumables = {"Flask of Supreme Power", "Shadow Protection Potion"},
        resistances = {{school = "shadow", min = 100}}, min_durability_pct = 80}})
    local result = RaidTools.evaluate(rules, {
        buffs = {"Prayer of Fortitude", "Flask of Supreme Power"},
        item_count = function(item) return item == 6048 and 2 or 0 end,
        durability = 64, resistance = function() return 90 end})
    equal(result.bmask, "10")
    equal(result.cmask, "11")
    equal(result.fix, 3, "Arcane Intellect, shadow resistance, durability")
    local body = RaidTools.encode_answer("0042", 4, result)
    equal(body, "C1|a|0042|4|64|10|11|90")
    local answer = RaidTools.decode_answer(body)
    local row = RaidTools.judge(rules, answer)
    equal(row.fix, 3)
    equal(row.buffs, nil)
    equal(row.cons, nil)
    equal(row.items[1], true)
    equal(row.items[2], false)
    equal(row.items[3], true)
    equal(row.items[4], true)
    equal(row.res[1].text, "90/100")
    assert(row.dur_fail)
    equal(table.concat(row.missing, ", "), "Arcane Intellect, Shadow res, Durability")
    equal(table.concat(row.problems, ", "), "Arcane Intellect, Shadow res 90, Durability 64%", "each problem names itself and its value")
    row.name, row.state = "Alder Stone", "fix"
    local view = RaidTools.problem_list({rows = {row}, rules = rules, ends = 10}, 11)
    equal(view.rows[1].text, "Arcane Intellect\nShadow 90\nDurability 64%")
    local _, tip = RaidTools.row_tip(row)
    assert(tip[3].text:find("Shadow resistance 90: needs 100", 1, true))
    local lines = result.lines
    equal(lines[1].label, "Power Word: Fortitude"); equal(lines[1].value, "", "a passed check has no value")
    equal(lines[2].label, "Arcane Intellect"); equal(lines[2].value, "Missing"); equal(lines[2].ok, false)
    equal(lines[5].label, "Shadow resistance"); equal(lines[5].value, "90, need 100")
    equal(lines[6].label, "Durability"); equal(lines[6].value, "64%, need 80%")
end)

test("the base check has durability only and the query carries the boss", function()
    local base = RaidTools.rules_for(nil)
    assert(base.base)
    equal(RaidTools.encode_query("0001", base), "C1|q|0001|-|-|0")
    local q = RaidTools.decode_query(RaidTools.encode_query("1234", {night = "sunday", boss_key = "deepscar matriarch", id = 9}))
    equal(q.boss_key, "deepscar matriarch")
    equal(q.id, 9)
    equal(RaidTools.encode_query("12", base), nil, "a nonce has 4 digits")
    equal(RaidTools.encode_query("1234", {night = "x|y", boss_key = "a", id = 1}), nil)
    equal(RaidTools.decode_answer("C1|a|1234|0|-|-|-|-").dur, nil)
end)

test("rows sort fix first by most missing, then no answer, then ready", function()
    local rows = RaidTools.sort_rows({
        {name = "A", state = "ready"}, {name = "B", state = "none"}, {name = "C", state = "fix", fix = 1}, {name = "D", state = "fix", fix = 3}})
    equal(rows[1].name, "D")
    equal(rows[2].name, "C")
    equal(rows[3].name, "B")
    equal(rows[4].name, "A")
end)

test("gear flags: missing enchants, empty slots, broken and worn items, and slots that take no enchant", function()
    local rows = {
        {slot = 1, item_id = 10, enchant_id = 0},
        {slot = 2, item_id = 11, enchant_id = 0},
        {slot = 5, item_id = 12, enchant_id = 0},
        {slot = 9, item_id = 13, enchant_id = 1883},
        {slot = 13},
        {slot = 16, item_id = 14, enchant_id = 1900, equip_loc = "INVTYPE_2HWEAPON", durability = 0},
        {slot = 17},
        {slot = 18, item_id = 15, enchant_id = 0, equip_loc = "INVTYPE_RANGEDRIGHT", subclass_id = 19},
        {slot = 8, item_id = 16, enchant_id = 911, durability = 30},
    }
    local summary = RaidTools.gear_flags(rows)
    equal(rows[1].flags[1].level, "look", "head enchants are a look")
    equal(#rows[2].flags, 0, "neck takes no enchant")
    equal(rows[3].flags[1].text, "No enchant")
    equal(#rows[4].flags, 0)
    equal(rows[5].flags[1].text, "Empty slot")
    equal(rows[6].flags[1].text, "Broken")
    equal(#rows[7].flags, 0, "an empty off hand is no flag")
    equal(#rows[8].flags, 0, "a wand takes no enchant")
    equal(rows[9].flags[1].text, "Dur. 30%")
    equal(summary.fix, 3)
    equal(summary.look, 2)
    equal(summary.lines[1].level, "fix")
    assert(summary.lines[1].text:find("broken", 1, true), "broken item comes first")
    assert(summary.lines[2].text:find("durability 30%", 1, true), "low durability comes second")
    assert(summary.lines[3].text:find("slot is empty", 1, true), "empty slot comes third")
    assert(summary.lines[4].text:find("Chest: no enchant", 1, true), "fix enchant comes fourth")
    assert(summary.lines[5].text:find("Head: no enchant", 1, true), "look enchant comes last")
    equal(summary.missing.Chest, 1)
    assert(RaidTools.can_enchant({slot = 17, item_id = 1, equip_loc = "INVTYPE_SHIELD"}))
    assert(not RaidTools.can_enchant({slot = 17, item_id = 1, equip_loc = "INVTYPE_HOLDABLE"}))
    assert(RaidTools.can_enchant({slot = 18, item_id = 1, equip_loc = "INVTYPE_RANGED"}))
end)

test("shoulders with no enchant give no warning, because the game sells only a small resistance enchant for them", function()
    local rows = {{slot = 3, item_id = 10, enchant_id = 0}, {slot = 7, item_id = 11, enchant_id = 0}, {slot = 3}}
    local summary = RaidTools.gear_flags(rows)
    equal(#rows[1].flags, 0)
    equal(summary.missing.Shoulder, nil)
    equal(summary.missing.Legs, 1, "legs still warn")
    equal(rows[3].flags[1].text, "Empty slot", "an empty shoulder slot still warns")
end)

test("gear answers fit in two messages and decode back", function()
    local rows = {}
    for i, g in ipairs(RaidTools.GEAR_SLOTS) do
        rows[i] = {slot = g.slot, item_id = 99999, enchant_id = 2564, durability = 55}
    end
    local parts = RaidTools.encode_gear("0420", "WARRIOR", rows, {main = {id = 1824, minutes = 75}})
    assert(parts and #parts[1] <= 245 and #parts[2] <= 245)
    local a, b = RaidTools.decode_gear(parts[1]), RaidTools.decode_gear(parts[2])
    equal(a.part, 1)
    equal(#a.slots + #b.slots, #RaidTools.GEAR_SLOTS)
    equal(b.buffs.main.id, 1824)
    equal(a.slots[1].durability, 55)
    equal(RaidTools.decode_gear("G1|a|0420|1|WARRIOR|99.1.1"), nil, "unknown slot")
    equal(RaidTools.decode_gear("G1|a|0420|1|warrior|1.1.1"), nil, "class must be the class file name")
    equal(RaidTools.item_level({{slot = 16, level = 60, equip_loc = "INVTYPE_2HWEAPON"}, {slot = 1, level = 30}}), 50)
end)

test("addon check answers carry the version, the strategy copy, and modules that are off", function()
    assert(RaidTools.version_less("0.9.4", "0.10.0"))
    assert(not RaidTools.version_less("0.10.0", "0.10.0"))
    assert(not RaidTools.version_less("1.0.0", "0.10.9"))
    local body = RaidTools.encode_addon_answer("0007", "0.10.0", 12, {"timers", "pull_check"})
    equal(body, "V1|a|0007|0.10.0|12|timers.pull_check")
    local a = RaidTools.decode_addon_answer(body)
    equal(a.strategy_id, 12)
    equal(a.off[2], "pull_check")
    equal(#RaidTools.decode_addon_answer("V1|a|0007|0.10.0|0|-").off, 0)
    equal(RaidTools.encode_addon_answer("0007", "dev", 0, {}), nil)
    equal(RaidTools.decode_addon_answer("V1|a|0007|0.10.0|0|bad|x"), nil)
end)

test("cooldown reports encode, decode, and give the bar state", function()
    equal(RaidTools.encode_cast("rebirth", 1799.6, "Alder Stone"), "K1|rebirth|1799|Alder Stone")
    equal(RaidTools.encode_cast("rebirth", 10, "Bad|name"), "K1|rebirth|10|-")
    equal(RaidTools.encode_cast("nope", 10), nil)
    local cast = RaidTools.decode_cast("K1|shieldwall|1800|-")
    equal(cast.key, "shieldwall")
    equal(cast.target, nil)
    equal(RaidTools.decode_cast("K1|unknown|5|-"), nil)
    local body = RaidTools.encode_state({{key = "rebirth", left = 0}, {key = "innervate", left = 120}})
    equal(body, "K2|rebirth.0,innervate.120")
    equal(#RaidTools.decode_state(body), 2)
    local row = {key = "shieldwall", reported = true, at = 100, left = 1800}
    equal(RaidTools.bar_state(row, 105), "active")
    equal(select(3, RaidTools.bar_state(row, 160)), "29:00")
    equal(select(3, RaidTools.bar_state({key = "kick", reported = true, at = 0, left = 8}, 2)), "6 s")
    equal(RaidTools.bar_state({key = "kick", reported = true, at = 0, left = 8}, 9), "ready")
    equal(select(3, RaidTools.bar_state({key = "rebirth"}, 0)), "?")
    equal(RaidTools.bar_state({key = "rebirth", reported = true, offline = true}, 0), "offline")
end)

test("retired alerts have no timer encoding or scheduler", function()
    equal(RaidTools.encode("phase", 2), nil)
    equal(RaidTools.decode("T1|phase|2"), nil)
end)

test("fight recap: death reports and boss stats", function()
    equal(RaidTools.encode_death("12345:3", 48.7), "R1|d|12345:3|48")
    equal(RaidTools.encode_death("bad key", 1), nil)
    equal(RaidTools.decode_death("R1|d|12345:3|48").secs, 48)
    equal(RaidTools.decode_death("R1|d|x|48"), nil)
    -- Two PCs with different saved pulls make the same key for one encounter.
    equal(RaidTools.pull_key(1084, 9), "1084:9")
    equal(RaidTools.pull_key(nil, nil), "0:0")
    equal(RaidTools.decode_death(RaidTools.encode_death(RaidTools.pull_key(1084, 9), 12)).key, "1084:9")
    local stats = RaidTools.boss_stats({
        {boss = "A", number = 1, result = "wipe", duration = 100, first_death = {name = "X", secs = 10}},
        {boss = "A", number = 2, result = "kill", duration = 300},
        {boss = "A", number = 3, result = "kill", duration = 250},
        {boss = "B", number = 4, result = "wipe"}})
    equal(stats[1].pulls, 3)
    equal(stats[1].kills, 2)
    equal(stats[1].best, 250)
    equal(stats[1].first[1].name, "X")
    equal(stats[2].best, nil)
end)


-- Controller tests: a small fake client records every addon message.
local ROSTER = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Assist", rank = 1, class = "PRIEST"},
    {name = "Bee", rank = 0, class = "DRUID"}, {name = "Cat", rank = 0, class = "MAGE"}}
local function make_client(name, opts)
    opts = opts or {}
    local c = {sent = {}, msgs = {}, prefs = opts.prefs or {}, enabled = opts.enabled or {}, clock = 100, opts = opts,
        roster = opts.roster or ROSTER, units = {}, calls = 0, moves = {}, invites = {}, converts = 0, lagged = {}}
    -- opts.lag: the game takes a move only when the test calls c.flush(), as after a round trip.
    local function take(move) if opts.lag then c.lagged[#c.lagged + 1] = move else move() end end
    c.flush = function() local list = c.lagged; c.lagged = {}; for _, move in ipairs(list) do move() end end
    c.api = {
        GetInventoryItemDurability = function() return 100, 100 end,
        GetTime = function() return c.clock end,
        LoggingCombat = function() return opts.logging ~= false end,
        UnitName = function(u)
            if u == nil or u == "player" then return name end
            local d = c.units[u]
            return d and d.name or nil
        end,
        -- opts.party: a party, not a raid (it becomes a raid when c.converted is set). opts.solo: alone until c.joined is set.
        IsInRaid = function() return opts.party ~= true or c.converted == true end,
        IsInGroup = function() return opts.solo ~= true or c.joined == true end,
        IsInGuild = function() return opts.in_guild ~= false end,
        GetGuildInfo = function() return opts.guild or "Tiger Team" end,
        UnitIsGroupLeader = function() return opts.leader ~= false end,
        SetRaidSubgroup = function(i, g) c.moves[#c.moves + 1] = {"set", i, g}; take(function() c.roster[i].subgroup = g end) end,
        SwapRaidSubgroup = function(a, b)
            c.moves[#c.moves + 1] = {"swap", a, b}
            take(function() c.roster[a].subgroup, c.roster[b].subgroup = c.roster[b].subgroup, c.roster[a].subgroup end)
        end,
        InviteUnit = function(name) c.invites[#c.invites + 1] = name; return true end,
        ConvertToRaid = function() c.converts = c.converts + 1 end,
        GetNumGroupMembers = function() return #c.roster end,
        GetRaidRosterInfo = function(i)
            local m = c.roster[i]
            local online = m.online ~= false
            return m.name, m.rank, m.subgroup or 1, 60, m.class, m.class, m.zone or "Zone", online, m.dead == true, m.role
        end,
        -- Unit data of the test: c.units[unit] = {name, hp, hp_max, dead, range, mana, mana_max, role, kind}.
        UnitIsDeadOrGhost = function(u) c.calls = c.calls + 1; local d = c.units[u]; return d and d.dead or false end,
        UnitInRange = function(u) c.calls = c.calls + 1; local d = c.units[u]; if d and d.range ~= nil then return d.range end return true end,
        UnitHealth = function(u) c.calls = c.calls + 1; local d = c.units[u]; return d and d.hp end,
        UnitHealthMax = function(u) local d = c.units[u]; return d and d.hp_max end,
        UnitPower = function(u) local d = c.units[u]; return d and d.mana end,
        UnitPowerMax = function(u) local d = c.units[u]; return d and d.mana and (d.mana_max or 100) end,
        UnitGroupRolesAssigned = function(u) local d = c.units[u]; return d and d.role or "NONE" end,
        UnitClassification = function(u) local d = c.units[u]; return d and d.kind or "normal" end,
        InCombatLockdown = function() return c.opts.combat == true end,
        date = opts.date and function(format)
            if format == "%Y-%m-%d" then return c.opts.date end
            if format == "%a %b %d" then return "Mon Dec 07" end
            return "21:48"
        end or nil,
        C_ChatInfo = {
            SendAddonMessage = function(prefix, body, channel, target)
                c.sent[#c.sent + 1] = {prefix = prefix, body = body, channel = channel, target = target}
                return true
            end,
            InChatMessagingLockdown = function() return c.opts.lockdown == true end,
        },
    }
    for k, v in pairs(opts.api_extra or {}) do c.api[k] = v end
    local ctx = {
        prefs = function() return c.prefs end,
        enabled = function(n) return c.enabled[n] ~= false end,
        demo = function() return c.opts.demo == true end,
        demo_kind = function() return c.opts.demo_kind end,
        nights = function() return {} end, bosses = function() return {} end,
        night_label = function() return "" end, show_boss = function() end,
        find = function() return opts.item end,
        current_pick = function() return opts.pick or (opts.item and {night = "n", boss_key = "k"} or nil) end,
        message = function(text) c.msgs[#c.msgs + 1] = text end,
        error = function(where, err) error(where .. ": " .. tostring(err), 0) end,
        open_checks = function() end, demo_roster = function() return {} end,
        player_class = function() return (name == "Bee") and "DRUID" or "WARRIOR" end,
        module_names_off = function() return {} end,
        module_label = opts.module_label or function(n) return n end,
        has_target = function() return false end,
        roster_roles = function() return opts.roster_roles or {} end,
        calendar_events = function() return c.events or {} end,
    }
    c.rt = RaidTools.install(c.api, ctx)
    return c
end
local function bodies(c, from)
    local list = {}
    for i = (from or 1), #c.sent do list[#list + 1] = c.sent[i].body end
    return list
end

test("flask identity extends C2 and leaves the C1 verdict intact", function()
    local kit = RaidTools.kit_facts({buffs = {"Distilled Wisdom"}, buff_ids = {17627}})
    equal(kit.flask_id, 17627)
    local wire = RaidTools.encode_kit("0421", kit)
    equal(RaidTools.decode_kit(wire).flask_id, 17627)
    local nine = wire:match("^(.*)|%d+$")
    assert(nine:match("^C2|a|%d%d%d%d|[^|]+|1|0|0|%-|%-$"))
    equal(RaidTools.decode_kit(nine).flask_id, nil)
    equal(RaidTools.kit_facts({buffs = {"Distilled Wisdom"}}).flask_id, 0)
    equal(RaidTools.kit_facts({buffs = {"Distilled Wisdom", "Supreme Power"}, buff_ids = {17627, 17628}}).flask_id, 0)
    -- The nine-field reader stops at the separator after the second weapon.
    equal((wire .. "|"):match("^C2|a|%d%d%d%d|[^|]+|[01]|%d|[01]|[^|]+|([^|]+)|"), "-")
    for _, id in ipairs({"", "a", "-1", "12345678"}) do equal(RaidTools.decode_kit(nine .. "|" .. id), nil) end
    local rules = {consumables = {"Flask of Supreme Power"}, buffs = {}, durability = 80, resistances = {}}
    local row = RaidTools.judge(rules, {dur = 62, cmask = "0", bmask = "", id = 0, res = {}})
    row.name, row.state, row.kit = "Casey Reed", "fix", kit
    local check = {rules = rules, rows = {row}, ends = 10, ready_check = {finished = true, answers = {["Casey Reed"] = true}}}
    local view = RaidTools.problem_list(check, 11)
    equal(view.failed, 1)
    equal(view.rows[1].answer, "Ready")
    assert(view.rows[1].text:match("^Flask of Supreme Power\n"))
    assert(view.rows[1].text:find("Flask of Distilled Wisdom", 1, true))
    assert(view.rows[1].text:find("\nDurability 62%\n", 1, true))
    assert(not view.rows[1].text:find("needs", 1, true))
    local _, tip = RaidTools.row_tip(row)
    assert(tip[3].text:find("62%: needs 80%", 1, true))
    for _, id in ipairs({0, 99999, 17628}) do
        kit.flask_id = id
        assert(RaidTools.problem_list(check, 11).rows[1].text:find("Different flask", 1, true))
    end
    row.fix, row.state, row.missing, row.problems, row.dur_fail = 0, "ready", {}, {}, false
    equal(RaidTools.problem_list(check, 11).warnings, 1)
    row.kit = nil
    equal(RaidTools.problem_list(check, 11).passed, 1)
    equal(#RaidTools.problem_list(check, 11).rows, 0)
    equal(RaidTools.problem_list(check, 11).note, "No problems")
    equal(RaidTools.problem_list(check, 9).note, "Waiting for answers")
    equal(RaidTools.problem_list({rows = {}, ends = 1}, 11).note, "Waiting for answers")
    check.ready_check = nil
    equal(RaidTools.problem_list(check, 11, true).rows[1].answer, "")
end)

test("C1 stays exact and a C2 whisper does not reach the timer state", function()
    local c1 = "C1|a|0421|0|97|-|-|-"
    equal(RaidTools.encode_answer("0421", 0, {dur = 97, bmask = "", cmask = "", res = {}}), c1)
    equal(RaidTools.decode_answer(c1).dur, 97)
    equal(RaidTools.decode_answer(c1 .. "|extra"), nil)
    local c2 = "C2|a|0421|0.14.19|1|0|1|45|-"
    equal(RaidTools.decode(c2), nil)
    local old = make_client("Lead")
    old.rt:on_message(c2, "WHISPER", "Bee")
    equal(old.rt.state.pull, nil)
    equal(#old.sent, 0)
end)

test("C2 validates the fields, ignores extensions and stays within the byte limit", function()
    local body = RaidTools.encode_kit("0421", {version = "0.14.19", flask = true, elixirs = 0, food = true, main = 45})
    equal(body, "C2|a|0421|0.14.19|1|0|1|45|-|0")
    local k, nonce = RaidTools.decode_kit(body .. "|more")
    equal(nonce, "0421"); equal(k.version, "0.14.19"); equal(k.flask, true); equal(k.elixirs, 0)
    equal(k.food, true); equal(k.main, 45); equal(k.off, nil)
    local max = RaidTools.encode_kit("9999", {version = "9999.9999.9999", elixirs = 9, main = 999, off = 999})
    assert(#max < 50)
    local full = max .. "|" .. string.rep("x", 255 - #RaidTools.PREFIX - 2 - #max)
    assert(RaidTools.decode_kit(full))
    equal(RaidTools.decode_kit(full .. "x"), nil)
    local fields = {"C2", "a", "0421", "local", "1", "2", "0", "0", "-"}
    equal(RaidTools.decode_kit(table.concat(fields, "|")).main, 0)
    for i, bad in ipairs({"C1", "q", "123", "1.2", "2", "10", "-", "1000", "1m"}) do
        local saved = fields[i]
        fields[i] = bad
        equal(RaidTools.decode_kit(table.concat(fields, "|")), nil, "bad field " .. i)
        fields[i] = saved
    end
end)

test("kit facts count active effects only", function()
    local k = RaidTools.kit_facts({buffs = {"Other", "wELL fED", "Elixir of the Mongoose", "Greater Arcane Elixir"},
        buff_ids = {17626}, weapons = {main = {minutes = 45}, off = {minutes = 8}}})
    assert(k.flask and k.food); equal(k.elixirs, 2)
    equal(RaidTools.check_sort_value({kit = k}, "wpn"), 8)
    assert(RaidTools.kit_facts({buffs = {"Supreme Power"}}).flask)
    assert(not RaidTools.kit_facts({buffs = {"Supreme Power"}, buff_ids = {999}}).flask)
    assert(not RaidTools.kit_facts({item_count = function() return 1 end}).flask)
end)

-- Warlock weapon stones and Demonic Sacrifice. Enchant and buff IDs come from game build 1.60.1.71619.
local function sacrifice_line(row)
    local _, tip = RaidTools.row_tip(row)
    for _, line in ipairs(tip) do
        if line.text == "Demonic Sacrifice: active" then return true end
    end
    return false
end
local function weapon_line(kit)
    local _, tip = RaidTools.row_tip({name = "Bee", state = "ready", kit = kit})
    for _, line in ipairs(tip) do
        if line.text:match("^Weapon buff: ") then return line.text end
    end
end
local function warnings_of(kit)
    local row = {name = "Bee", state = "ready", kit = kit}
    return table.concat(RaidTools.problem_list({rows = {row}, ends = 1}, 2, true).rows[1].warnings, ", ")
end

test("each Spellstone and Firestone enchant is a named weapon buff, also under one minute", function()
    for name, ids in pairs({Spellstone = {8059, 8060, 8061}, Firestone = {1803, 1823, 1824, 1825}}) do
        for _, id in ipairs(ids) do
            local kit = RaidTools.kit_facts({weapons = {main = {id = id, minutes = 45}}})
            equal(weapon_line(kit), "Weapon buff: main hand " .. name .. " 45 min", id)
        end
    end
    local short = RaidTools.kit_facts({buffs = {"Well Fed"}, weapons = {main = {id = 8060, minutes = 0}, off = {id = 1824, minutes = 45}}})
    equal(warnings_of(short), "Weapon buff <1m")
    equal(weapon_line(short), "Weapon buff: main hand Spellstone <1 min, off hand Firestone 45 min")
    equal(RaidTools.check_value({kit = short}, {key = "wpn"}), "<1m")
    equal(warnings_of(RaidTools.kit_facts({buffs = {"Well Fed"}})), "No weapon buff")
end)

test("C2 carries the stones and Demonic Sacrifice in one optional field", function()
    local function wire(facts) return RaidTools.encode_kit("0421", RaidTools.kit_facts(facts)) end
    local function hand(id) return {id = id, minutes = 5} end
    local nine = "C2|a|0421|local|0|0|0|"
    local version = RaidTools.kit_facts({}).version
    local head = "C2|a|0421|" .. version .. "|0|0|0|"
    for _, case in ipairs({{8059, nil, 1}, {nil, 8061, 2}, {1803, nil, 4}, {nil, 1825, 8}, {8060, 8060, 3}, {1823, 1823, 12},
        {8061, 1803, 9}, {1824, 8059, 6}}) do
        local weapons = {main = case[1] and hand(case[1]), off = case[2] and hand(case[2])}
        local body = wire({weapons = weapons})
        equal(body, head .. (case[1] and 5 or "-") .. "|" .. (case[2] and 5 or "-") .. "|0|" .. case[3])
        equal(weapon_line(RaidTools.decode_kit(body)), weapon_line(RaidTools.kit_facts({weapons = weapons})), case[3])
    end
    -- Other weapon buffs (Windfury 283, a rogue poison 603) and other classes send the message of older versions.
    equal(wire({weapons = {main = hand(283), off = hand(603)}}), head .. "5|5|0")
    equal(wire({}), head .. "-|-|0")
    equal(weapon_line(RaidTools.decode_kit(nine .. "5|-|0")), "Weapon buff: main hand 5 min")
    equal(weapon_line(RaidTools.decode_kit(nine .. "5|-")), "Weapon buff: main hand 5 min")
    -- A bad field, a stone on an empty hand or two stones on one hand name no stone. The reply still counts.
    for _, extra in ipairs({"", "x", "-1", "1.5", "0", "32", "100", "5", "2", "8"}) do
        local kit = RaidTools.decode_kit(nine .. "5|-|0|" .. extra)
        equal(weapon_line(kit), "Weapon buff: main hand 5 min", "extra " .. extra)
        assert(not sacrifice_line({name = "Bee", state = "ready", kit = kit}), "extra " .. extra)
    end
    equal(weapon_line(RaidTools.decode_kit(nine .. "5|5|0|13|more")), "Weapon buff: main hand 5 min, off hand Firestone 5 min")
    local empty = RaidTools.decode_kit(nine .. "-|-|0|17")
    equal(weapon_line(empty), "Weapon buff: none")
    assert(sacrifice_line({name = "Bee", state = "ready", kit = empty}))
end)

test("Demonic Sacrifice shows only when its buff is seen and is no weapon buff", function()
    for _, id in ipairs({18789, 18790, 18791, 18792}) do
        local kit = RaidTools.kit_facts({buffs = {"Well Fed", "Any name"}, buff_ids = {[2] = id}})
        local body = RaidTools.encode_kit("0421", kit)
        assert(body:match("|%-|%-|0|16$"), body)
        for _, seen in ipairs({kit, (RaidTools.decode_kit(body))}) do
            assert(sacrifice_line({name = "Bee", state = "ready", kit = seen}), id)
            equal(warnings_of(seen), "No weapon buff")
            local card = RaidTools.checks_cards({view = "me", mine = {title = "Ready", lines = {}, ok = true,
                gear = {ok = true, label = "Gear", value = ""}, kit = seen}, now = 1})[1]
            local text = {}
            for _, line in ipairs(card.lines) do
                if type(line) == "table" then text[#text + 1] = tostring(line.left) end
            end
            assert(table.concat(text, "\n"):find("Demonic Sacrifice", 1, true), "card " .. id)
        end
    end
    -- The cast spell and a name alone are no evidence.
    local kit = RaidTools.kit_facts({buffs = {"Demonic Sacrifice", "Fel Stamina"}, buff_ids = {18788}})
    assert(not sacrifice_line({name = "Bee", state = "ready", kit = kit}))
    assert(RaidTools.encode_kit("0421", kit):match("|%-|%-|0$"))
end)

test("views: my readiness kit rows line up, and an active effect never reads as a warning", function()
    local function rows_of(facts)
        local card = RaidTools.checks_cards({view = "me", mine = {title = "Ready", lines = {}, ok = true,
            gear = {ok = true, label = "Gear", value = ""}, kit = RaidTools.kit_facts(facts)}, now = 1})[1]
        local found = {}
        for i = 3, #card.lines do found[#found + 1] = card.lines[i].left .. " = " .. card.lines[i].right end
        return table.concat(found, "\n")
    end
    local icons, ink, mut = RaidTools.READY_ICONS, "|cffe8e6e1", "|cffb8b4ab"
    local function on(label, value) return icons.ready .. " " .. label .. " = " .. ink .. value .. "|r" end
    local function off(label) return icons.none .. " " .. label .. " = " .. mut .. "None|r" end
    equal(rows_of({buffs = {"Supreme Power", "Well Fed", "Touch of Shadow"}, buff_ids = {[3] = 18791},
        weapons = {main = {id = 8060, minutes = 25}}}), table.concat({on("Flask", "Yes"), on("Food", "Yes"),
        on("Weapon buff", "Main hand Spellstone 25 min"), on("Demonic Sacrifice", "Active")}, "\n"))
    equal(rows_of({}), table.concat({off("Flask"), off("Food"), off("Weapon buff")}, "\n"))
    equal(rows_of({buffs = {"Elixir of the Mongoose", "Greater Arcane Elixir"}}):match("^[^\n]+"), on("Flask", "2 elixirs"))
end)

test("controller: a Warlock reply brings the stone and the sacrifice to the lead", function()
    local lead, bee = make_client("Lead"), make_client("Bee")
    bee.api.GetWeaponEnchantInfo = function() return true, 30000, 0, 8061 end
    bee.api.C_UnitAuras = {GetAuraDataByIndex = function(_, i, filter)
        if filter == "HELPFUL" and i == 1 then return {name = "Touch of Fire", spellId = 18791} end
    end}
    lead.rt.actions.run_check()
    local check = lead.rt.check
    bee.rt:on_message(RaidTools.encode_query(check.nonce, check.rules), "RAID", "Lead")
    for _, body in ipairs(bodies(bee)) do lead.rt:on_message(body, "WHISPER", "Bee") end
    local row = check.by_name.Bee
    equal(weapon_line(row.kit), "Weapon buff: main hand Spellstone <1 min")
    assert(sacrifice_line(row))
end)

test("C2 checks sender, channel and nonce in either message order", function()
    local lead = make_client("Lead")
    lead.rt.actions.run_check()
    local check = lead.rt.check
    local row = check.by_name.Bee
    local body = "C2|a|" .. check.nonce .. "|local|0|0|0|-|-"
    lead.rt:on_message(body, "RAID", "Bee")
    lead.rt:on_message(body, "WHISPER", "Nobody")
    lead.rt:on_message(body:gsub(check.nonce, string.format("%04d", (tonumber(check.nonce) + 1) % 10000)), "WHISPER", "Bee")
    equal(row.kit, nil)
    lead.rt:on_message(body, "WHISPER", "Bee")
    equal(row.kit.version, "local"); equal(row.state, "none")
    lead.rt:on_message("C1|a|" .. check.nonce .. "|0|91|-|-|-", "WHISPER", "Bee")
    equal(row.state, "ready"); equal(row.kit.version, "local")
    lead.rt:on_message(body:gsub("local", "0.14.20"), "WHISPER", "Bee")
    equal(row.kit.version, "0.14.20"); equal(row.state, "ready")
    RaidTools.forget_answer(row)
    lead.clock = check.ends + 1
    lead.rt:on_message(body, "WHISPER", "Bee")
    equal(row.kit, nil)
end)

test("controller: a pull check query needs a lead, the raid channel, and a new nonce", function()
    local bee = make_client("Bee")
    local query = RaidTools.encode_query("1234", RaidTools.rules_for(nil))
    bee.rt:on_message(query, "RAID", "Cat")
    equal(#bee.sent, 0, "a raider cannot ask")
    bee.rt:on_message(query, "WHISPER", "Lead")
    equal(#bee.sent, 0, "a whisper query is ignored")
    bee.rt:on_message(query, "RAID", "Lead")
    equal(#bee.sent, 2, "the lead gets C1 and C2")
    equal(bee.sent[1].channel, "WHISPER")
    equal(bee.sent[1].target, "Lead")
    equal(bee.sent[2].target, "Lead")
    equal(bee.sent[2].channel, "WHISPER")
    assert(RaidTools.decode_kit(bee.sent[2].body))
    bee.rt:on_message(query, "RAID", "Lead")
    equal(#bee.sent, 2, "the same nonce is answered once")
    bee.clock = bee.clock + 61
    bee.rt:on_message(query, "RAID", "Lead")
    equal(#bee.sent, 4, "an old nonce expires")
    bee.enabled.pull_check = false
    bee.rt:on_message(RaidTools.encode_query("5678", RaidTools.rules_for(nil)), "RAID", "Lead")
    equal(#bee.sent, 4, "no answer with the module off")
end)

test("controller: raid timers come only from a lead and follow the switch", function()
    local bee = make_client("Bee")
    bee.rt:on_message("T1|pull|10", "RAID", "Cat")
    equal(bee.rt.state.pull, nil, "a raider cannot start a pull")
    bee.enabled.timers = false
    bee.rt:on_message("T1|pull|10", "RAID", "Lead")
    equal(bee.rt.state.pull, nil, "timers off")
    bee.enabled.timers = nil
    bee.rt:on_message("T1|pull|10", "RAID", "Lead")
    equal(bee.rt.state.pull.len, 10)
end)

test("controller: the lead's own echo is not applied twice; the demo sends nothing", function()
    local lead = make_client("Lead")
    equal(lead.rt:command("pull 10"), true)
    equal(#lead.sent, 1)
    equal(lead.sent[1].body, "T1|pull|10")
    local ends = lead.rt.state.pull.ends
    lead.clock = lead.clock + 1
    lead.rt:on_message("T1|pull|10", "RAID", "Lead")
    equal(lead.rt.state.pull.ends, ends, "echo suppressed")
    local demo = make_client("Lead", {demo = true})
    demo.rt:command("pull 10")
    demo.rt:command("break 5")
    equal(#demo.sent, 0, "demo sends no message")
    equal(demo.rt.state.pull.len, 10, "demo runs the timer on this PC")
end)

test("controller: a blocked stop keeps raid timers for a retry", function()
    local lead = make_client("Lead")
    lead.rt:command("timer 90 Buff up")
    lead.rt:own_timer(60, "Mine")
    lead.opts.lockdown = true
    lead.rt:command("stop")
    equal(#lead.rt.state.custom, 1)
    equal(lead.rt.state.custom[1].name, "Buff up")
    lead.opts.lockdown = false
    lead.rt:command("stop")
    equal(lead.sent[#lead.sent].body, "T1|timerx|Buff up")
    equal(#lead.rt.state.custom, 0)
end)

test("controller: mixed case timer Stop keeps the name", function()
    local lead = make_client("Lead")
    lead.rt:command("timer 90 Buff up")
    lead.clock = lead.clock + 2
    lead.rt:command("timer Stop Buff up")
    equal(lead.sent[#lead.sent].body, "T1|timerx|Buff up")
    equal(#lead.rt.state.custom, 0)
end)

test("controller: stop all stops pull, break and raid timers, and keeps own timers local", function()
    local lead = make_client("Lead")
    lead.rt:command("pull 10")
    lead.clock = lead.clock + 2
    lead.rt:command("break 5")
    lead.clock = lead.clock + 2
    lead.rt:command("timer 90 Buff up")
    lead.rt:own_timer(60, "Mine")
    local from = #lead.sent + 1
    lead.rt:command("stop")
    local sent = table.concat(bodies(lead, from), ",")
    equal(sent, "T1|pullx,T1|breakx,T1|timerx|Buff up")
    equal(lead.rt.state.pull, nil)
    equal(lead.rt.state["break"], nil)
    equal(#lead.rt.state.custom, 0)
    -- A raider stops only the own timer, and sends nothing.
    local bee = make_client("Bee")
    bee.rt:own_timer(60, "Mine")
    bee.rt:command("timer stop Mine")
    equal(#bee.rt.state.custom, 0)
    equal(#bee.sent, 0)
    bee.rt:on_message("T1|break|300", "RAID", "Lead")
    bee.rt:own_timer(60, "Mine")
    bee.rt:command("stop")
    equal(#bee.sent, 0)
    equal(bee.rt.state["break"] ~= nil, true, "the raid break goes on")
    equal(#bee.rt.state.custom, 0)
end)

test("controller: chat lockdown stops a send with a message", function()
    local lead = make_client("Lead", {lockdown = true})
    lead.rt:command("pull 10")
    equal(#lead.sent, 0)
    equal(lead.rt.state.pull, nil)
    equal(lead.msgs[#lead.msgs]:find("blocks addon messages", 1, true) ~= nil, true)
end)

test("controller: a death on another PC shows in the recap", function()
    local lead = make_client("Lead", {prefs = {recap = {pulls = {}, next = 1}}})
    local bee = make_client("Bee", {prefs = {recap = {pulls = {}, next = 7}}})
    lead.rt:on_event("ENCOUNTER_START", 1084, "Onyxia", 9, 40)
    bee.clock = bee.clock + 1
    bee.rt:on_event("ENCOUNTER_START", 1084, "Onyxia", 9, 40)
    bee.clock = bee.clock + 20
    lead.clock = lead.clock + 20
    bee.rt:on_event("PLAYER_DEAD")
    bee.rt:on_tick()
    local death
    for _, s in ipairs(bee.sent) do if s.body:sub(1, 3) == "R1|" then death = s.body end end
    equal(death ~= nil, true, "the death is sent")
    lead.rt:on_message(death, "RAID", "Bee")
    equal(#lead.rt.live_pull.deaths, 1)
    equal(lead.rt.live_pull.deaths[1].name, "Bee")
    -- Spam cannot grow the saved recap.
    for i = 1, 200 do lead.rt:on_message("K1|rebirth|1800|Cat", "RAID", "Bee") end
    for i = 1, 200 do lead.rt:on_message("K1|rebirth|1800|Cat", "RAID", "Cat") end
    equal(#lead.rt.live_pull.bres <= 1, true, "one battle res per player and ability, and only from a druid")
end)

test("edit mode snaps a frame corner to the grid from the screen center", function()
    equal(RaidTools.snap_offset(0, 16), 0)
    equal(RaidTools.snap_offset(7, 16), 0)
    equal(RaidTools.snap_offset(9, 16), 16)
    equal(RaidTools.snap_offset(-9, 16), -16)
    equal(RaidTools.snap_offset(-250, 32), -256)
end)


-- Live recap: boss health, phases, deaths, readiness, mana, aggro, cooldowns, enrage.
local function recap_client(name, opts)
    opts = opts or {}
    opts.prefs = opts.prefs or {recap = {pulls = {}, next = 1}}
    return make_client(name, opts)
end
local function start(c) c.rt:on_event("ENCOUNTER_START", 1084, "Onyxia", 9, 40) end
local function finish(c, success) c.rt:on_event("ENCOUNTER_END", 1084, "Onyxia", 9, 40, success and 1 or 0) end
local function step(c, secs) c.clock = c.clock + secs; c.rt:on_tick() end
local function pulls_of(c) return c.prefs.recap.pulls end
local function set_boss(c, hp, target)
    c.units.raid3target = {name = "Onyxia", hp = hp, hp_max = 100000}
    c.units.raid3targettarget = target and {name = target} or nil
end

test("recap helpers: health percent, best wipe percent and boss stats", function()
    equal(RaidTools.health_pct(3474, 3474), 100)
    equal(RaidTools.health_pct(1, 100000), 1, "a living boss never shows 0")
    equal(RaidTools.health_pct(0, 100), 0)
    equal(RaidTools.health_pct(230, 1000), 23)
    equal(RaidTools.health_pct(nil, 10), nil)
    equal(RaidTools.health_pct(5, 0), nil)
    local pulls = {{boss = "A", result = "wipe", boss_pct = 40}, {boss = "A", result = "wipe", boss_pct = 18},
        {boss = "A", result = "kill", boss_pct = 1}, {boss = "B", result = "wipe", boss_pct = 5}, {boss = "A", result = "wipe"}}
    equal(RaidTools.best_pct(pulls, "A"), 18)
    equal(RaidTools.best_pct(pulls, "C"), nil)
    local stats = RaidTools.boss_stats(pulls)
    equal(stats[1].best_pct, 18)
    equal(stats[2].best_pct, 5)
end)

test("recap helpers: enrage time comes from the strategy text", function()
    equal(RaidTools.parse_enrage({summary = "Enrage 10:00", phases = {}}), 600)
    equal(RaidTools.parse_enrage({phases = {{name = "P1", lines = {"Tank swap", "berserk at 8:30"}}}}), 510)
    equal(RaidTools.parse_enrage({phases = {{name = "P1", lines = {"x"}}}, cooldowns = {{when = "ENRAGE 7:15", player = "A", ability = "B"}}}), 435)
    equal(RaidTools.parse_enrage({summary = "Hard enrage soon", phases = {{name = "P1", lines = {"Berserk 9:00"}}}}), 540, "a text without a time is passed over")
    equal(RaidTools.parse_enrage({summary = "Kill it at 3:00", phases = {{name = "P1", lines = {"x"}}}}), nil)
    equal(RaidTools.parse_enrage({summary = "Enrage 10:99"}), nil)
    equal(RaidTools.parse_enrage(nil), nil)
    equal(RaidTools.enrage_line({enrage = 600, result = "wipe", duration = 465}), "Enrage 10:00, 2:15 left at the wipe")
    equal(RaidTools.enrage_line({enrage = 600, result = "kill", duration = 510}), "Enrage 10:00, killed 1:30 before enrage")
    equal(RaidTools.enrage_line({enrage = 600, result = "kill", duration = 620}), "Enrage 10:00, killed 0:20 after enrage")
    equal(RaidTools.enrage_line({enrage = 600, result = "live"}), "Enrage 10:00")
    equal(RaidTools.enrage_line({result = "wipe"}), nil)
end)

test("recap helpers: kill time against the best earlier kill", function()
    local a = {boss = "A", result = "kill", duration = 250}
    local b = {boss = "A", result = "kill", duration = 262}
    local c = {boss = "A", result = "kill", duration = 242}
    local w = {boss = "A", result = "wipe", duration = 100}
    equal(RaidTools.kill_diff({a}, a), nil, "first kill")
    equal(RaidTools.kill_diff({a, w, b}, b), 12)
    equal(RaidTools.kill_diff({a, b, c}, c), -8)
    equal(RaidTools.kill_diff({a, w}, w), nil)
    b.kill_diff = 12; c.kill_diff = -8; a.first_kill = true
    equal(RaidTools.kill_text(b), "0:12 slower than the best kill")
    equal(RaidTools.kill_text(c), "0:08 faster than the previous best")
    equal(RaidTools.kill_text(a), "First kill of this boss")
    equal(RaidTools.kill_text({result = "kill"}), nil, "an old pull")
    equal(RaidTools.kill_text(w), nil)
end)

test("recap helpers: healers by role, else by class", function()
    local members = {{name = "A", class = "PRIEST", role = "HEALER"}, {name = "B", class = "DRUID", role = "NONE"},
        {name = "C", class = "MAGE"}, {name = "D", class = "PALADIN", role = "HEALER"}}
    local list, by_class = RaidTools.pick_healers(members)
    equal(#list, 2); equal(list[1].name, "A"); equal(list[2].name, "D"); equal(by_class, false)
    members[1].role, members[4].role = "NONE", "NONE"
    list, by_class = RaidTools.pick_healers(members)
    equal(#list, 3); equal(by_class, true)
    local snap = RaidTools.mana_snapshot("End", 72, {{name = "A", pct = 90}, {name = "B", pct = 41}}, true)
    equal(snap.avg, 66); equal(snap.by_class, true)
    equal(RaidTools.mana_line(snap), "End 1:12  avg 66%  low B 41%")
    equal(RaidTools.mana_snapshot("End", 1, {}), nil)
    local many = {}
    for i = 1, 60 do many[i] = {name = "H" .. i, pct = 50} end
    equal(#RaidTools.mana_snapshot("End", 1, many).healers, RaidTools.RECAP_MANA_MAX, "cap")
end)

test("recap helpers: not ready lists and caps", function()
    local members = {{name = "Me", zone = "Hall", online = true}, {name = "Off", zone = "Hall", online = false},
        {name = "Dead", zone = "Hall", online = true, dead = true}, {name = "Ghost", zone = "Graveyard", online = true},
        {name = "Far", zone = "Elsewhere", online = true}, {name = "Out", zone = "Hall", online = true}, {name = "Fine", zone = "Hall", online = true}}
    local nr = RaidTools.not_ready(members, "Me", function(m) return m.name == "Ghost" end, function(m) if m.name == "Out" then return false end return true end)
    equal(table.concat(nr.offline, ","), "Off")
    equal(table.concat(nr.dead, ","), "Dead,Ghost")
    equal(table.concat(nr.away, ","), "Far")
    equal(table.concat(nr.range, ","), "Out")
    equal(RaidTools.not_ready_count(nr), 5)
    equal(RaidTools.not_ready_count({offline = {}, dead = {}, away = {}, range = {}}), 0)
    equal(RaidTools.not_ready_count(nil), 0)
    local big = {}
    for i = 1, 60 do big[i] = {name = "P" .. i, zone = "Hall", online = false} end
    equal(#RaidTools.not_ready(big, "Me").offline, 40, "cap 40")
end)

test("recap helpers: cooldown counts and aggro steps", function()
    local rows = {a = {key = "rebirth", reported = true, at = 0, left = 0}, b = {key = "shieldwall", reported = true, at = 0, left = 500},
        c = {key = "innervate", reported = true, at = 0, left = 0}, d = {key = "kick", reported = true, at = 0, left = 0}, e = {key = "soulstone"}}
    local counts = RaidTools.cooldown_counts(rows, 10)
    equal(counts.bres, 1); equal(counts.def, 0); equal(counts.util, 1); equal(counts.total, 2, "interrupts and unreported rows are not counted")
    rows.b.left = 0
    counts = RaidTools.cooldown_counts(rows, 10)
    equal(counts.tank, 1, "Shield Wall is ready")
    equal(counts.healer, 2)
    equal(counts.total, 3)
    local members = {Tank = true, Cat = true, Dog = true}
    local function member(n) return members[n] end
    local st = {}
    equal(RaidTools.aggro_step(st, "Cat", {Tank = true}, member), "Cat")
    equal(RaidTools.aggro_step(st, "Cat", {Tank = true}, member), nil, "no repeat")
    equal(RaidTools.aggro_step(st, "Tank", {Tank = true}, member), nil, "a tank is no loss")
    equal(RaidTools.aggro_step(st, "Wolf", {Tank = true}, member), nil, "a pet or add is no player")
    equal(RaidTools.aggro_step(st, nil, {Tank = true}, member), nil)
    local st2 = {}
    equal(RaidTools.aggro_step(st2, "Tank", {}, member), nil, "the first target is the tank")
    equal(RaidTools.aggro_step(st2, "Dog", {}, member), "Dog")
    equal(RaidTools.aggro_step(st2, "Tank", {}, member), nil)
end)

-- The text of the lines of the detail pane: a line with cells joins them with two spaces.
local function flat(lines)
    local out = {}
    for _, line in ipairs(lines) do
        if type(line) == "string" then out[#out + 1] = line
        else
            local parts = {}
            for _, c in ipairs(line.cells) do parts[#parts + 1] = c.text end
            out[#out + 1] = table.concat(parts, "  ")
        end
    end
    return out
end

test("recap helpers: chat summary and detail lines handle old pulls", function()
    local p = {boss = "Onyxia", number = 3, result = "wipe", duration = 161, boss_pct = 23, deaths = {{name = "Cat", secs = 41}, {name = "Bee", secs = 60}},
        first_death = {name = "Cat", secs = 41}, bres = {}, not_ready = {offline = {"A"}, dead = {}, away = {}, range = {"B"}},
        aggro = {{secs = 45, name = "Dog"}, {secs = 90, name = "Dog"}, {secs = 100, name = "Cat"}}}
    local text = RaidTools.chat_summary(p, {{boss = "Onyxia", result = "wipe", boss_pct = 18}, p})
    equal(text, "Wipe 2:41 at 23% (best 18%). 2 deaths, first: Cat 0:41. Not ready: 2. Boss on Dog 2x.")
    equal(RaidTools.chat_summary({boss = "X", result = "kill", duration = 100, deaths = {}, kill_diff = -8}, {}), "Kill 1:40 (0:08 faster than the previous best). No deaths.")
    local old = {boss = "Old", number = 1, result = "wipe", duration = 60, deaths = {{name = "Cat", secs = 5}}, bres = {{secs = 9, text = "x"}}}
    equal(RaidTools.detail_head(old, {old}).title, "Old")
    local lines = flat(RaidTools.recap_lines(old, {old}, {open = {["s:cd"] = true}}))
    local joined = table.concat(lines, "\n")
    equal(joined:find("PHASES", 1, true), nil, "no empty section for an old pull")
    assert(joined:find("Battle res", 1, true) and joined:find("Cat", 1, true), joined)
    equal(RaidTools.chat_summary(old, {old}), "Wipe 1:00. 1 death.")
end)

test("controller: boss health at the wipe, the best wipe, and the chat line for a lead", function()
    local lead = recap_client("Lead")
    start(lead)
    set_boss(lead, 90000)
    step(lead, 0.5)
    set_boss(lead, 23456)
    step(lead, 0.5)
    set_boss(lead, 5000)
    step(lead, 0.1)
    finish(lead, false)
    equal(pulls_of(lead)[1].boss_pct, 23, "the last value of a throttled read")
    equal(pulls_of(lead)[1].result, "wipe")
    equal(lead.msgs[#lead.msgs]:find("Wipe 0:01 at 23%", 1, true) ~= nil, true, lead.msgs[#lead.msgs])
    start(lead)
    set_boss(lead, 18000)
    step(lead, 0.5)
    finish(lead, false)
    equal(pulls_of(lead)[2].boss_pct, 18)
    equal(lead.msgs[#lead.msgs]:find("(new best)", 1, true) ~= nil, true, lead.msgs[#lead.msgs])
    equal(RaidTools.boss_stats(pulls_of(lead))[1].best_pct, 18)
    start(lead)
    set_boss(lead, 2000)
    step(lead, 0.5)
    finish(lead, true)
    equal(pulls_of(lead)[3].boss_pct, nil, "a kill has no wipe health")
    equal(pulls_of(lead)[3].first_kill, true)
    -- A raider is not a lead: no chat line.
    local bee = recap_client("Bee")
    start(bee)
    finish(bee, false)
    equal(#bee.msgs, 0)
end)

test("controller: a world boss is found by its class when no unit has its name", function()
    local lead = recap_client("Lead")
    start(lead)
    lead.units.raid4target = {name = "Another Name", hp = 400, hp_max = 1000, kind = "worldboss"}
    step(lead, 0.5)
    finish(lead, false)
    equal(pulls_of(lead)[1].boss_pct, 40)
end)

test("old phase messages and unknown tags do not change a live pull", function()
    local bee = recap_client("Bee")
    start(bee)
    bee.clock = bee.clock + 72
    bee.rt:on_message("T1|pull|10", "RAID", "Lead")
    local before = assert(bee.rt.state.pull)
    local draws = 0
    bee.rt.render = function() draws = draws + 1 end
    for _, body in ipairs({"T1|phase|2", "T1|phase|2", "T1|other|3", "T1|pull|bad"}) do
        bee.rt:on_message(body, "RAID", "Lead")
    end
    equal(bee.rt.state.pull, before)
    equal(bee.rt.state.phase, nil)
    equal(bee.rt.live_pull.phases, nil)
    equal(draws, 0)
end)

test("controller: deaths of everyone by polling, not those who were dead at the pull", function()
    local bee = recap_client("Bee")
    bee.units.raid4 = {dead = true}
    start(bee)
    step(bee, 0.5)
    equal(#bee.rt.live_pull.deaths, 0, "already dead at the pull")
    bee.units.raid2 = {dead = true}
    step(bee, 0.5)
    local deaths = bee.rt.live_pull.deaths
    equal(#deaths, 1)
    equal(deaths[1].name, "Assist")
    step(bee, 0.5)
    equal(#bee.rt.live_pull.deaths, 1, "one death, not one for each poll")
    -- The report of that player's own addon, a moment later, is the same death.
    bee.rt:on_message(RaidTools.encode_death(bee.rt.live_pull.key, 1), "RAID", "Assist")
    equal(#bee.rt.live_pull.deaths, 1)
    -- A raid resurrection and a second death count again.
    bee.units.raid2 = {dead = false}
    step(bee, 0.5)
    bee.clock = bee.clock + 10
    bee.units.raid2 = {dead = true}
    step(bee, 0.5)
    equal(#bee.rt.live_pull.deaths, 2)
    finish(bee, false)
end)

test("controller: who is not ready at the pull", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Assist", rank = 1, class = "PRIEST", online = false},
        {name = "Bee", rank = 0, class = "DRUID"}, {name = "Cat", rank = 0, class = "MAGE", zone = "Elsewhere"},
        {name = "Dog", rank = 0, class = "ROGUE"}, {name = "Elk", rank = 0, class = "HUNTER"}}
    local lead = recap_client("Lead", {roster = roster})
    lead.units.raid3 = {dead = true}
    lead.units.raid5 = {range = false}
    start(lead)
    local nr = lead.rt.live_pull.not_ready
    equal(table.concat(nr.offline, ","), "Assist")
    equal(table.concat(nr.dead, ","), "Bee")
    equal(table.concat(nr.away, ","), "Cat")
    equal(table.concat(nr.range, ","), "Dog")
    finish(lead, false)
    equal(lead.msgs[#lead.msgs]:find("Not ready: 4", 1, true) ~= nil, true, lead.msgs[#lead.msgs])
end)

test("controller: healer mana by role at the end only", function()
    local lead = recap_client("Lead")
    lead.units.raid2 = {role = "HEALER", mana = 50, mana_max = 100}
    lead.units.raid3 = {role = "NONE", mana = 10}
    start(lead)
    lead.clock = lead.clock + 30
    lead.units.raid2.mana = 20
    lead.clock = lead.clock + 30
    finish(lead, false)
    local mana = pulls_of(lead)[1].mana
    equal(#mana, 1); equal(mana[1].by_class, false)
    equal(mana[1].label, "End"); equal(mana[1].avg, 20)
    equal(#mana[1].healers, 1, "only the player with the healer role")
end)

test("controller: healer mana by class when nobody has the role; dead healers are skipped", function()
    local lead = recap_client("Lead")
    lead.units.raid2 = {mana = 80, mana_max = 100}
    lead.units.raid3 = {mana = 40, mana_max = 100}
    start(lead)
    lead.clock = lead.clock + 10
    lead.units.raid3.dead = true
    finish(lead, false)
    local mana = pulls_of(lead)[1].mana
    equal(#mana, 1)
    equal(mana[1].by_class, true)
    equal(mana[1].healers[1].name, "Assist")
    equal(#mana[1].healers, 1, "the dead druid is skipped")
    local text = table.concat(flat(RaidTools.recap_lines(pulls_of(lead)[1], pulls_of(lead), {open = {["s:mana"] = true}})), "\n")
    assert(text:find(RaidTools.mana_line(mana[1]), 1, true), text)
end)

test("controller: boss aggro with a main tank and with the first target as tank", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR", role = "MAINTANK"}, {name = "Assist", rank = 1, class = "PRIEST"},
        {name = "Bee", rank = 0, class = "DRUID"}, {name = "Cat", rank = 0, class = "MAGE"}}
    local lead = recap_client("Lead", {roster = roster})
    start(lead)
    for _, who in ipairs({"Lead", "Cat", "Cat", "Lead", "Assist", "Wolf", "Cat"}) do
        set_boss(lead, 50000, who)
        lead.clock = lead.clock + 10
        lead.rt:on_tick()
    end
    local aggro = lead.rt.live_pull.aggro
    equal(#aggro, 3)
    equal(aggro[1].name, "Cat"); equal(aggro[1].secs, 20)
    equal(aggro[2].name, "Assist")
    equal(aggro[3].name, "Cat")
    finish(lead, false)
    equal(lead.msgs[#lead.msgs]:find("Boss on Cat 2x", 1, true) ~= nil, true, lead.msgs[#lead.msgs])
    -- No main tank: the first player the boss targets is the tank.
    local bee = recap_client("Bee")
    start(bee)
    for _, who in ipairs({"Cat", "Assist", "Cat", "Lead", "Cat", "Lead"}) do
        set_boss(bee, 50000, who)
        step(bee, 0.5)
    end
    -- The boss goes back to the tank between two losses on Lead: both losses count.
    equal(#bee.rt.live_pull.aggro, 3)
    equal(bee.rt.live_pull.aggro[1].name, "Assist")
    equal(bee.rt.live_pull.aggro[2].name, "Lead")
    equal(bee.rt.live_pull.aggro[3].name, "Lead")
    finish(bee, false)
end)

test("controller: aggro list and death list stay at 40", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR", role = "MAINTANK"}, {name = "Assist", rank = 1, class = "PRIEST"},
        {name = "Bee", rank = 0, class = "DRUID"}, {name = "Cat", rank = 0, class = "MAGE"}}
    local lead = recap_client("Lead", {roster = roster})
    start(lead)
    for i = 1, 100 do
        set_boss(lead, 50000, i % 2 == 0 and "Cat" or "Assist")
        step(lead, 0.5)
    end
    equal(#lead.rt.live_pull.aggro, 40)
    finish(lead, false)
end)

test("controller: raid cooldowns ready at the pull and used in it", function()
    local lead = recap_client("Lead")
    lead.rt:on_message("K2|rebirth.0,innervate.0", "RAID", "Bee")
    lead.rt:on_message("K2|pummel.0", "RAID", "Assist")
    start(lead)
    local cds = lead.rt.live_pull.cds
    equal(cds.total, 2)
    equal(cds.ready.bres, 1); equal(cds.ready.util, 1); equal(cds.ready.def, 0)
    lead.clock = lead.clock + 30
    lead.rt:on_message("K1|rebirth|1800|Cat", "RAID", "Bee")
    lead.rt:on_message("K1|rebirth|1800|Cat", "RAID", "Bee")
    lead.rt:on_message("K1|kick|10|-", "RAID", "Bee")
    finish(lead, false)
    cds = pulls_of(lead)[1].cds
    equal(#cds.used, 1, "once for each player and ability; interrupts are not counted")
    equal(cds.used[1].name, "Bee"); equal(cds.used[1].ability, "Rebirth")
    local text = table.concat(flat(RaidTools.recap_lines(pulls_of(lead)[1], pulls_of(lead), {open = {["s:cd"] = true}})), "\n")
    assert(text:find("1 of 2 used", 1, true), text)
    assert(text:find("Bee  Rebirth", 1, true), text)
    -- With the cooldown module off the pull keeps no cooldown data.
    local off = recap_client("Lead", {enabled = {cooldowns = false}})
    start(off)
    equal(off.rt.live_pull.cds, nil)
    finish(off, false)
end)

test("recap: ready and used Paladin cooldowns belong to Healer focus", function()
    local function cooldown_row(pull, role)
        for _, row in ipairs(RaidTools.recap_lines(pull, {pull}, {view = role})) do
            if row.toggle == "s:cd" then return row end
        end
        error("missing cooldown row for " .. role)
    end
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Bee", rank = 0, class = "PALADIN"}}
    for _, cast in ipairs({false, true}) do
        local lead = recap_client("Lead", {roster = roster})
        lead.rt:on_message("K2|layonhands.0,bop.0,divint.0", "RAID", "Bee")
        start(lead)
        lead.clock = lead.clock + 30
        if cast then
            for _, key in ipairs({"layonhands", "bop", "divint"}) do
                lead.rt:on_message("K1|" .. key .. "|300|Lead", "RAID", "Bee")
            end
        end
        finish(lead, false)
        local pull = pulls_of(lead)[1]
        equal(pull.cds.ready.def, 3)
        equal(#pull.cds.used, cast and 3 or 0)
        local tank, healer = cooldown_row(pull, "tank"), cooldown_row(pull, "healer")
        equal(tank.cells[2].text, "No defensives used")
        equal(tank.flag, false, "no tank cooldown was ready")
        assert(not tank.cells[3].text:find("unused", 1, true))
        equal(healer.cells[2].text, cast and "3 healer CDs" or "No healer CDs used")
        equal(healer.flag, not cast)
        equal(healer.cells[3].text:find("3 unused", 1, true) ~= nil, not cast)
    end
    local old = {result = "wipe", deaths = {}, cds = {ready = {bres = 1, def = 2, util = 3}, used = {}}}
    assert(cooldown_row(old, "tank").cells[3].text:find("2 unused", 1, true))
    assert(cooldown_row(old, "healer").cells[3].text:find("4 unused", 1, true))
end)

test("controller: enrage time from the shown strategy, and the kill against the best", function()
    local item = {boss = "Onyxia", summary = "Enrage 10:00", phases = {{name = "Phase 1", lines = {"Tank"}}}, cooldowns = {}}
    local lead = recap_client("Lead", {item = item})
    start(lead)
    lead.clock = lead.clock + 465
    finish(lead, false)
    local p = pulls_of(lead)[1]
    equal(p.enrage, 600)
    equal(RaidTools.enrage_line(p), "Enrage 10:00, 2:15 left at the wipe")
    start(lead)
    lead.clock = lead.clock + 250
    finish(lead, true)
    equal(pulls_of(lead)[2].first_kill, true)
    start(lead)
    lead.clock = lead.clock + 262
    finish(lead, true)
    equal(pulls_of(lead)[3].kill_diff, 12)
    equal(lead.msgs[#lead.msgs]:find("(0:12 slower", 1, true) ~= nil, true, lead.msgs[#lead.msgs])
    local other = recap_client("Lead", {item = {boss = "Another Boss", summary = "Enrage 5:00", phases = {{name = "P", lines = {"x"}}}, cooldowns = {}}})
    start(other)
    equal(other.rt.live_pull.enrage, nil, "the strategy of another boss gives no enrage time")
    finish(other, false)
    local plain = recap_client("Lead", {item = {boss = "Onyxia", summary = "Kill it", phases = {{name = "P", lines = {"x"}}}, cooldowns = {}}})
    start(plain)
    equal(plain.rt.live_pull.enrage, nil)
    finish(plain, false)
end)

test("enrage time after the word and a new best", function()
    equal(RaidTools.parse_enrage({summary = "Tank swap at 2:00, enrage at 10:00", phases = {}}), 600)
    equal(RaidTools.parse_enrage({summary = "Swap 1:30 then berserk 8:00", phases = {}}), 480)
    local old = {boss = "Onyxia", result = "wipe", boss_pct = 18}
    local p = {boss = "Onyxia", number = 2, result = "wipe", duration = 60, boss_pct = 12, deaths = {}}
    equal(RaidTools.best_pct({old, p}, "Onyxia", p), 18, "the shown pull is left out")
    equal(RaidTools.chat_summary(p, {old, p}):find("(new best)", 1, true) ~= nil, true)
    assert(RaidTools.detail_head(p, {old, p}).meta:find("new best", 1, true))
end)

test("review fixes: a boss that resets to 100% before the end keeps the lowest value", function()
    local lead = recap_client("Lead")
    start(lead)
    set_boss(lead, 30000)
    step(lead, 0.5)
    set_boss(lead, 100000)
    step(lead, 0.5)
    finish(lead, false)
    equal(pulls_of(lead)[1].boss_pct, 30)
end)

test("review fixes: a fallback boss keeps its name in a fight with two bosses", function()
    local lead = recap_client("Lead")
    lead.rt:on_event("ENCOUNTER_START", 1, "Twin Emperors", 9, 40)
    lead.units.raid3target = {name = "Vek'lor", hp = 40000, hp_max = 100000, kind = "worldboss"}
    step(lead, 0.5)
    -- The target moves to the other emperor: no read from it.
    lead.units.raid3target = {name = "Vek'nilash", hp = 90000, hp_max = 100000, kind = "worldboss"}
    step(lead, 1.5)
    step(lead, 1.5)
    lead.rt:on_event("ENCOUNTER_END", 1, "Twin Emperors", 9, 40, 0)
    equal(pulls_of(lead)[1].boss_pct, 40)
end)

test("review fixes: a TANK role is a tank; with no tank the guess shows", function()
    local lead = recap_client("Lead")
    lead.units.raid2 = {role = "TANK"}
    start(lead)
    for _, who in ipairs({"Cat", "Assist", "Cat"}) do
        set_boss(lead, 50000, who)
        step(lead, 0.5)
    end
    equal(#lead.rt.live_pull.aggro, 2, "the first target is no tank when a TANK role exists")
    equal(lead.rt.live_pull.aggro[1].name, "Cat")
    equal(lead.rt.live_pull.tank_guess, nil)
    finish(lead, false)
    local bee = recap_client("Bee")
    start(bee)
    for _, who in ipairs({"Cat", "Assist"}) do
        set_boss(bee, 50000, who)
        step(bee, 0.5)
    end
    equal(bee.rt.live_pull.tank_guess, "Cat")
    finish(bee, false)
    local lines = RaidTools.recap_lines(pulls_of(bee)[1], pulls_of(bee), {open = {["s:aggro"] = true}})
    assert(table.concat(flat(lines), "\n"):find("Cat treated as tank", 1, true))
end)

test("review fixes: the recap turned off during a pull reads no mana at the end", function()
    local lead = recap_client("Lead")
    start(lead)
    step(lead, 0.5)
    lead.enabled.recap = false
    local before = lead.calls
    finish(lead, false)
    equal(lead.calls, before)
end)

test("controller: nothing is read during a pull with the recap off, and the demo reads nothing", function()
    local off = recap_client("Lead", {enabled = {recap = false}})
    set_boss(off, 50000, "Lead")
    local before = off.calls
    start(off)
    for _ = 1, 5 do step(off, 0.5) end
    finish(off, false)
    equal(off.calls, before, "no unit call")
    equal(#pulls_of(off), 0)
    equal(#off.msgs, 0)
    local demo = recap_client("Lead", {demo = true})
    start(demo)
    for _ = 1, 3 do step(demo, 0.5) end
    equal(demo.calls, 0)
end)

test("controller: the recap panel shows every new field, also in the demo", function()
    local demo = recap_client("Lead", {demo = true})
    -- The list is made on first use, so the Overview card also sees it before the Recap tab opens.
    local list = demo.rt:demo_pull_list()
    equal(#list, 4)
    equal(demo.rt:demo_pull_list(), list, "made once")
    local seen = {}
    for _, p in ipairs(list) do
        for _, key in ipairs({"boss_pct", "not_ready", "mana", "aggro", "cds", "enrage", "kill_diff", "first_kill"}) do
            if p[key] ~= nil then seen[key] = true end
        end
    end
    for _, key in ipairs({"boss_pct", "not_ready", "mana", "aggro", "cds", "enrage", "kill_diff", "first_kill"}) do
        equal(seen[key], true, key)
    end
    for _, p in ipairs(list) do
        local lines = RaidTools.recap_lines(p, list)
        equal(#lines >= 6, true)
    end
end)

-- Roles
test("roles: the first source that gives a role wins", function()
    local x = {name = "x", class = "DRUID", role = "MAINTANK"}
    local role, source = RaidTools.role_of(x, {roster = {x = "healer"}})
    equal(role, "tank"); equal(source, "maintank")
    role, source = RaidTools.role_of({name = "X", class = "DRUID", role = "MAINTANK", group_role = "HEALER"},
        {overrides = {x = "dps"}, roster = {x = "tank"}})
    equal(role, "dps"); equal(source, "override", "the override of the lead wins over the game and the roster")
    role, source = RaidTools.role_of({name = "x", class = "DRUID", group_role = "TANK"}, {roster = {x = "healer"}})
    equal(role, "tank"); equal(source, "game")
    equal(RaidTools.role_of({name = "x", class = "PRIEST", group_role = "HEALER"}, {}), "healer")
    equal(RaidTools.role_of({name = "x", class = "WARRIOR", group_role = "DAMAGER"}, {}), "dps")
    role, source = RaidTools.role_of({name = "x", class = "DRUID"}, {roster = {x = "healer"}})
    equal(role, "healer"); equal(source, "roster")
    equal(RaidTools.role_of({name = "x", class = "DRUID"}, {roster = {x = "bard"}}), nil, "a role that is not known is ignored")
    role, source = RaidTools.role_of({name = "x", class = "ROGUE"}, {})
    equal(role, "dps"); equal(source, "class")
    equal(RaidTools.role_of({name = "x", class = "DRUID"}, {}), nil, "a hybrid with no data has no role")
    equal(RaidTools.role_of({name = "x", class = "DRUID", group_role = "NONE", role = "MAINASSIST"}, {}), nil,
        "NONE and MAINASSIST give no role by themselves")
    equal(RaidTools.normalize_role("Healer"), "healer")
    equal(RaidTools.normalize_role(" DPS "), "dps")
    equal(RaidTools.normalize_role("x"), nil)
    equal(RaidTools.normalize_role(nil), nil)
end)

test("roles: an override older than 18 hours is ignored and removed", function()
    local store = {fresh = {role = "tank", at = 1000}, old = {role = "healer", at = 1000 - 18 * 3600}, bad = {role = "bard", at = 1000}, junk = 5}
    local live = RaidTools.live_overrides(store, 1000 + 60)
    equal(live.fresh, "tank")
    equal(live.old, nil)
    equal(store.old, nil, "the old one is removed from the saved table")
    equal(store.bad, nil)
    equal(store.junk, nil)
    equal(store.fresh.role, "tank")
end)

test("roles: the counts include players without a role", function()
    local members = {{name = "a", class = "WARRIOR", role = "MAINTANK"}, {name = "b", class = "WARRIOR", group_role = "TANK"},
        {name = "c", class = "PRIEST", group_role = "HEALER"}, {name = "d", class = "ROGUE"}, {name = "e", class = "MAGE"},
        {name = "f", class = "DRUID"}}
    local counts = RaidTools.role_counts(members, {})
    equal(counts.tank, 2); equal(counts.healer, 1); equal(counts.dps, 2); equal(counts.none, 1); equal(counts.total, 6)
end)

test("roles: the icon is an inline texture from the first set that loads, else a letter", function()
    RaidTools.choose_icon_set(function() return false end)
    equal(RaidTools.role_icon("tank", 14), "T")
    equal(RaidTools.role_icon("healer", 14), "H")
    equal(RaidTools.role_icon("dps", 14), "D")
    equal(RaidTools.role_icon(nil, 14), "|cffb8b4ab?|r", "no role is a muted question mark")
    local set = RaidTools.choose_icon_set(function() return true end)
    equal(set, RaidTools.ROLE_ICON_SETS[1])
    local tank = RaidTools.role_icon("tank", 14)
    assert(tank:find(":64:64:0:19:22:41", 1, true), tank)
    assert(tank:find("^|TInterface\\LFGFrame\\UI%-LFG%-ICON%-PORTRAITROLES:14:14:0:%-3"), tank)
    local second = RaidTools.choose_icon_set(function(path) return path:find("UI-LFG-ICON-ROLES", 1, true) ~= nil end)
    equal(second, RaidTools.ROLE_ICON_SETS[2], "the next set loads when the first does not")
    local last = RaidTools.choose_icon_set(function(path) return path:find("Ability_Defend", 1, true) ~= nil end)
    equal(last, RaidTools.ROLE_ICON_SETS[3])
    assert(RaidTools.role_icon("dps", 12):find(":64:64:5:59:5:59", 1, true), "a spell icon is cropped")
    RaidTools.choose_icon_set(function() return false end)
end)

local function group_client(name, opts)
    opts = opts or {}
    opts.roster = opts.roster or {{name = "Lead", rank = 2, class = "WARRIOR", role = "MAINTANK"}, {name = "Assist", rank = 1, class = "PRIEST"},
        {name = "Bee", rank = 0, class = "DRUID"}, {name = "Cat", rank = 0, class = "MAGE"}, {name = "Fern", rank = 0, class = "DRUID"}}
    local c = make_client(name, opts)
    c.units.raid2 = {role = "HEALER"}
    return c
end
local function find_row(data, name)
    for _, list in pairs(data.groups) do for _, m in ipairs(list) do if m.name == name then return m end end end
end

test("roles: the groups data has the role of each member and counts that add up", function()
    local lead = group_client("Lead")
    local data = lead.rt.group_data()
    equal(data.counts.tank, 1); equal(data.counts.healer, 1); equal(data.counts.dps, 1); equal(data.counts.none, 2); equal(data.counts.total, 5)
    equal(find_row(data, "Lead").tq_role, "tank"); equal(find_row(data, "Lead").tq_role_source, "maintank")
    equal(find_row(data, "Assist").tq_role_source, "game")
    equal(find_row(data, "Cat").tq_role_source, "class")
    equal(find_row(data, "Bee").tq_role, nil)
    equal(#data.groups[1], 5)
    equal(data.title, "", "Now header drops the redundant role-counts summary bar")
    local tidy = group_client("Lead", {roster = {{name = "A", rank = 2, class = "ROGUE"}, {name = "B", rank = 0, class = "MAGE"}}})
    equal(tidy.rt.group_data().title, "", "tidy Now header is also clean")
end)

test("roles: a lead sets a role and restores the automatic one; a raider is refused; the demo accepts", function()
    local lead = group_client("Lead")
    local ok = lead.rt.actions.set_role("Bee", "healer")
    equal(ok, true)
    local data = lead.rt.group_data()
    equal(find_row(data, "Bee").tq_role, "healer"); equal(find_row(data, "Bee").tq_role_source, "override")
    equal(data.counts.healer, 2); equal(data.counts.none, 1)
    equal(lead.prefs.role_overrides.bee.role, "healer", "saved on this PC under the lower name")
    lead.rt.actions.set_role("Bee", nil)
    data = lead.rt.group_data()
    equal(find_row(data, "Bee").tq_role, nil)
    equal(lead.prefs.role_overrides.bee, nil)
    equal(#lead.sent, 2)
    equal(lead.sent[1].body, "O1|bee|healer")
    equal(lead.sent[2].body, "O1|bee|auto")
    local bee = group_client("Bee")
    bee.rt:on_message(lead.sent[1].body, "RAID", "Cat")
    bee.rt:on_message(lead.sent[1].body, "WHISPER", "Lead")
    equal(bee.rt:role_map().bee, nil)
    bee.rt:on_message(lead.sent[1].body, "RAID", "Lead")
    equal(bee.rt:role_map().bee, "healer")
    bee.rt:on_message("O1|bee|invalid", "RAID", "Assist")
    equal(bee.rt:role_map().bee, "healer")
    bee.rt:on_message(lead.sent[2].body, "RAID", "Assist")
    equal(bee.rt:role_map().bee, nil)
    equal(bee.rt.actions.set_role("Fern", "tank"), false)
    equal(find_row(bee.rt.group_data(), "Fern").tq_role, nil, "no change")
    equal(bee.msgs[#bee.msgs], "Only the raid lead and assistants can set a role.")
    local demo = group_client("Bee", {demo = true})
    equal(demo.rt.actions.set_role("Moss Vale", "tank"), true)
    equal(find_row(demo.rt.group_data(), "Moss Vale").tq_role, "tank")
    equal(demo.prefs.role_overrides, nil, "the demo saves nothing")
    local fresh = group_client("Bee", {demo = true})
    local fresh_data = fresh.rt.group_data()
    equal(fresh_data.counts.none, 1, "the demo raid has one hybrid with no role")
    -- An old override does not count.
    local old = group_client("Lead", {prefs = {role_overrides = {bee = {role = "tank", at = -100000}}}})
    equal(find_row(old.rt.group_data(), "Bee").tq_role, nil)
    equal(old.prefs.role_overrides.bee, nil, "removed")
end)

test("roles: a role from the guild roster comes from the bot data", function()
    local c = group_client("Lead", {roster_roles = {bee = "healer"}})
    local bee = find_row(c.rt.group_data(), "Bee")
    equal(bee.tq_role, "healer"); equal(bee.tq_role_source, "roster")
end)

-- Role views
test("views: the automatic view follows the role, and a saved raid view is for a lead only", function()
    equal(RaidTools.auto_view(true, "tank"), "raid")
    equal(RaidTools.auto_view(false, "tank"), "tank")
    equal(RaidTools.auto_view(false, "healer"), "healer")
    equal(RaidTools.auto_view(false, nil), "me")
    equal(RaidTools.auto_view(false, "dps"), "me")
    equal(RaidTools.pick_view("raid", false, "healer"), "healer")
    equal(RaidTools.pick_view("raid", true, "healer"), "raid")
    equal(RaidTools.pick_view("me", true, "healer"), "me")
    equal(RaidTools.pick_view("bad", false, "tank"), "tank")
    equal(RaidTools.pick_view(nil, true, nil), "raid")
end)

test("views: the chips, and a click on the automatic chip clears the saved view", function()
    local lead = group_client("Lead")
    local d = lead.rt.overview_data()
    equal(#d.chips, 4, "a lead has four chips")
    equal(d.view, "raid")
    lead.rt:pick_view("healer")
    equal(lead.prefs.raid_view, "healer", "another chip saves its key")
    equal(lead.rt.overview_data().view, "healer")
    lead.rt:pick_view("raid")
    equal(lead.prefs.raid_view, nil, "the automatic chip clears it")
    local bee = group_client("Bee")
    d = bee.rt.overview_data()
    equal(#d.chips, 3, "a raider has no Raid chip")
    equal(d.view, "me")
    bee.rt:pick_view("raid")
    equal(bee.prefs.raid_view, nil, "a raider cannot pick the raid view")
    bee.rt:pick_view("tank")
    equal(bee.prefs.raid_view, "tank")
    local tank = group_client("Bee")
    tank.units.raid3 = {role = "TANK"}
    equal(tank.rt.overview_data().view, "tank", "a tank gets the tank view by itself")
    local demo = group_client("Lead", {demo = true})
    demo.rt:pick_view("me")
    equal(demo.prefs.raid_view, nil, "the demo does not change a saved choice")
    equal(demo.rt.overview_data().view, "me")
end)

test("views: healer mana is lowest first with the average, a dead healer is out of the average", function()
    local c = group_client("Lead")
    c.units.raid2 = {role = "HEALER", mana = 27, mana_max = 100}
    c.units.raid3 = {role = "HEALER", mana = 58, mana_max = 100}
    local h = c.rt:healer_rows(c.clock)
    equal(h.by_class, false)
    equal(h.avg, 43, "27 and 58 average 42.5, rounded to 43")
    equal(h.rows[1].name, "Assist"); equal(h.rows[1].pct, 27)
    equal(h.low.name, "Assist")
    local mana = RaidTools.role_people({view = "healer", healers = h, in_raid = true})[1]
    equal(mana.title, "Healer mana"); equal(mana.right, "Average 43%")
    local low_row, ok_row = mana.rows[1], mana.rows[2]
    assert(low_row.name:find("Assist", 1, true), "the lowest mana is first")
    equal(low_row.pct, 27); equal(low_row.low, true, "a low bar is red")
    equal(ok_row.pct, 58); equal(ok_row.low, false)
    local dead = group_client("Lead")
    dead.units.raid2 = {role = "HEALER", mana = 27, mana_max = 100}
    dead.units.raid3 = {role = "HEALER", mana = 58, mana_max = 100, dead = true}
    local hd = dead.rt:healer_rows(dead.clock)
    equal(hd.avg, 27, "a dead healer is not in the average")
    equal(hd.alive, 1)
    local by_class = group_client("Lead", {roster = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Pri", rank = 0, class = "PRIEST"}, {name = "Cat", rank = 0, class = "MAGE"}}})
    by_class.units.raid2 = {mana = 40, mana_max = 100}
    local hc = by_class.rt:healer_rows(by_class.clock)
    equal(hc.by_class, true)
    equal(RaidTools.role_people({view = "healer", healers = hc, in_raid = true})[1].title, "Healer mana (by class)")
    local many = {}
    for i = 1, 12 do many[i] = {name = "H" .. i, pct = 50 + i, state = "ok"} end
    local big = RaidTools.role_people({view = "healer", healers = RaidTools.healer_summary(many, false), in_raid = true})[1]
    equal(#big.rows, 9); assert(big.right:find("+ 3 more", 1, true), big.right)
    local none = RaidTools.role_people({view = "healer", healers = {rows = {}}, in_raid = false})[1]
    equal(none.empty, "No healer mana to show. You are not in a raid."); equal(#none.rows, 0)
end)

test("views: the tank card has one line for each tank and MT only for the main tank", function()
    local c = group_client("Lead")
    c.units.raid3 = {role = "TANK"}
    local rows = c.rt:tank_rows(c.clock)
    equal(#rows, 2)
    equal(rows[1].name, "Lead"); equal(rows[1].main_tank, true)
    equal(rows[2].name, "Bee"); equal(rows[2].main_tank, false)
    local group = RaidTools.role_people({view = "tank", tanks = rows, lead = true})[1]
    equal(group.title, "Tanks"); equal(group.target, "groups")
    equal(#group.rows, 2)
    equal(group.rows[1].main_tank, true); equal(group.rows[2].main_tank, false)
    local empty = RaidTools.role_people({view = "tank", tanks = {}})[1]
    equal(empty.empty, "No tanks assigned. A raid lead can assign tanks in Groups."); equal(empty.target, nil)
    local dead = RaidTools.role_people({view = "tank", tanks = {{name = "T", state = "dead", cds = {{key = "shieldwall"}}}, {name = "U", state = "offline", cds = {}}}})[1]
    equal(dead.rows[1].away, "Dead"); equal(dead.rows[2].away, "Offline")
    equal(dead.rows[1].name, "|cffb8b4abT|r", "a dead tank has a muted name"); equal(#dead.rows[1].cds, 0, "and no cooldowns")
end)

test("views: the tank and healer cooldowns come from the abilities with a role", function()
    local c = group_client("Lead")
    c.rt.cds["Lead|shieldwall"] = {player = "Lead", class = "WARRIOR", key = "shieldwall", reported = true, at = c.clock, left = 0}
    c.rt.cds["Bee|innervate"] = {player = "Bee", class = "DRUID", key = "innervate", reported = true, at = c.clock, left = 0}
    c.rt.cds["Fern|innervate"] = {player = "Fern", class = "DRUID", key = "innervate", reported = true, at = c.clock, left = 300}
    c.rt.cds["Fern|rebirth"] = {player = "Fern", class = "DRUID", key = "rebirth", reported = true, at = c.clock, left = 0}
    local wall = c.rt:tank_rows(c.clock)[1].cds[1]
    equal(wall.key, "shieldwall"); equal(wall.state, "ready")
    local fern = c.rt:player_cds("Fern", "healer", c.clock)
    equal(fern[1].key, "rebirth"); equal(fern[1].state, "ready")
    equal(fern[2].key, "innervate"); equal(fern[2].state, "cooldown"); equal(fern[2].text, "5:00")
    equal(#c.rt:player_cds("Lead", "healer", c.clock), 0, "a tank cooldown is not in the healer view")
    c.rt.healer_cache = nil
    local helpers = c.rt:healer_rows(c.clock).helpers
    for _, h in ipairs(helpers) do assert(#h.cds > 0, h.name .. " has a cooldown") end
end)

test("views: the recap puts the focus of each role first", function()
    local p = {boss = "B", number = 1, result = "wipe", duration = 60, deaths = {{name = "Cat", secs = 5}}, bres = {}, phases = {{n = 2, secs = 30}},
        not_ready = {offline = {}, dead = {}, away = {}, range = {}}, mana = {{label = "End", secs = 60, avg = 41, healers = {{name = "H", pct = 41}}}},
        aggro = {{secs = 5, name = "Cat"}}, cds = {ready = {bres = 1}, total = 2, used = {}}}
    local function body(view)
        return table.concat(flat(RaidTools.recap_lines(p, {p}, {view = view})), "\n")
    end
    local raid = body()
    equal(body("raid"), raid)
    assert(raid:find("Death.-Cooldowns.-Healer mana.-Aggro swaps"), raid)
    assert(body("me"):find("Raid summary.-Death.-Cooldowns.-Healer mana.-Aggro swaps"))
    assert(body("healer"):find("Mana and recovery.-Cooldowns.-Death"))
    assert(body("tank"):find("Cooldowns.-Aggro swaps.-Death"))
end)

test("views: the lines of a strategy for the player and for a role", function()
    local item = {boss = "Bandalar", phases = {{name = "Phase 1: Pull", lines = {"{skull} Alder tanks the boss", "Bee stands at {star}", "Mages sheep"}},
        {name = "Phase 2", lines = {"Healers spread out"}}},
        cooldowns = {{when = "Pull", player = "Bee", ability = "Innervate"}, {when = "0:20", player = "Alder", ability = "Shield Wall"},
            {when = "0:40", player = "Bee", ability = "Rebirth"}}}
    local mine = RaidTools.my_lines(item, "Bee")
    equal(#mine, 3)
    equal(mine[1].phase, "Phase 1"); equal(mine[1].text, "Bee stands at {star}")
    equal(mine[2].ability, "Innervate"); equal(mine[2].next, true)
    equal(mine[3].next, false, "only the first cooldown is next")
    equal(#RaidTools.my_lines(item, "Be"), 0, "a part of a name does not count")
    local tank = RaidTools.role_lines(item, "tank", {alder = "tank"})
    equal(#tank, 2)
    equal(tank[1].text, "{skull} Alder tanks the boss")
    equal(tank[2].ability, "Shield Wall", "a cooldown of a tank, or of a tank ability")
    local healer = RaidTools.role_lines(item, "healer", {})
    equal(healer[1].text, "Healers spread out")
    equal(healer[2].ability, "Innervate", "an ability with the healer role")
    local cards = RaidTools.overview_cards({view = "tank", item = item, lines = tank, tanks = {}, now = 1, pulls = {}})
    equal(cards[1].title, "Tank lines   Bandalar")
    equal(cards[1].actions[1].label, "Show on my screen")
    equal(cards[1].actions[1].tip, "Opens the Strategy window with the filter Tank lines.")
    equal(cards[1].actions[1].filter, "tank")
    local none = RaidTools.overview_cards({view = "me", item = item, lines = {}, mine = RaidTools.my_readiness({fix = 0, lines = {}}, {fix = 0, look = 0}), now = 1, pulls = {}})
    equal(none[3].lines[1], "|cffb8b4abNo lines name you for this boss.|r")
    local noboss = RaidTools.overview_cards({view = "healer", healers = {rows = {}}, lines = {}, in_raid = true, now = 1})
    equal(noboss[1].lines[1], "|cffb8b4abNo boss selected. A raid lead chooses the boss.|r", "an empty state is muted")
    equal(#noboss[1].actions, 0, "a raider has no button")
    for _, view in ipairs({"tank", "healer", "me"}) do
        local lead_cards = RaidTools.overview_cards({view = view, lead = true, lines = {}, healers = {rows = {}}, tanks = {}, in_raid = true, now = 1, pulls = {},
            mine = RaidTools.my_readiness({fix = 0, lines = {}}, {fix = 0, look = 0})})
        local lines_card
        for _, c in ipairs(lead_cards) do if c.key == "lines" then lines_card = c end end
        equal(lines_card.actions[1].label, "Choose a boss", view .. ": a lead can choose the boss here")
        equal(lines_card.actions[1].key, "choose_boss"); equal(lines_card.actions[1].menu, true)
        equal(lines_card.lines[1], "|cffb8b4abNo boss selected.|r", view .. ": the lead has the button, so no \"a raid lead chooses\"")
    end
    local many = {}
    for i = 1, 40 do many[i] = {phase = "Phase 1", text = "line " .. i} end
    local cards_long, parts = RaidTools.overview_cards({view = "healer", item = item, lines = many, healers = {rows = {}}, in_raid = true, now = 1})
    local long, pull = cards_long[1], cards_long[2]
    equal(long.lines[1].right, "line 1")
    assert(long.lines[#long.lines]:find("^|cffb8b4ab%+ %d+ more"), "the lines that do not fit are counted")
    equal(pull.rect.y, long.rect.y + long.rect.h + 8); equal(parts.pulls, pull.rect.y)
    assert(pull.rect.y + pull.rect.h <= RaidTools.OVERVIEW.END, "the page is full, not too long")
    local crowd = {rows = {}, helpers = {}}
    for i = 1, 10 do crowd.rows[i] = {name = "H" .. i, pct = 50, state = "ok"}; crowd.helpers[i] = {name = "D" .. i, state = "ok", cds = {{key = "rebirth", state = "ready", text = ""}}} end
    local tight = RaidTools.overview_cards({view = "healer", item = item, lines = many, healers = crowd, in_raid = true, now = 1})
    equal(#tight, 1, "a long list of players takes the place of the last pull")
    assert(tight[1].rect.y + tight[1].rect.h <= RaidTools.OVERVIEW.END)
end)

test("views: my readiness is Ready to pull or Not ready, with a row for each check and one for the gear", function()
    local function line(ok, label, value) return {ok = ok, label = label, value = value} end
    local m = RaidTools.my_readiness({lines = {line(false, "Flask", "Missing"), line(true, "Fortitude", "")}}, {fix = 0, look = 0})
    equal(m.title, "Not ready"); equal(m.ok, false)
    equal(m.gear.label, "Gear"); equal(m.gear.value, "No problems"); equal(m.gear.ok, true); equal(m.gear.warn, false)
    m = RaidTools.my_readiness({lines = {}}, {fix = 0, look = 0})
    equal(m.title, "Ready to pull"); equal(m.ok, true)
    m = RaidTools.my_readiness({lines = {}}, {fix = 0, look = 2})
    equal(m.title, "Ready to pull", "a warning does not block"); equal(m.gear.value, "2 warnings"); equal(m.gear.ok, true); equal(m.gear.warn, true)
    m = RaidTools.my_readiness({lines = {}}, {fix = 1, look = 1})
    equal(m.title, "Not ready", "a gear problem blocks"); equal(m.gear.value, "1 problem, 1 warning"); equal(m.gear.ok, false)
    m = RaidTools.my_readiness({lines = {line(false, "Durability", "42%, need 60%"), line(true, "Flask", "")}}, {fix = 6, look = 2})
    equal(m.gear.value, "6 problems, 2 warnings")
    equal(m.fix, nil, "the title is a state, not a count")
    local me = RaidTools.overview_cards({view = "me", mine = m, lines = {}, now = 1, pulls = {}})[1]
    local icons = RaidTools.READY_ICONS
    assert(me.lines[1]:find("Not ready", 1, true), me.lines[1])
    equal(#me.lines, 4, "the state, the failed check, the gear and the passed check")
    equal(me.lines[2].left, icons.fix .. " Durability"); equal(me.lines[2].right, "|cffff9a8c42%, need 60%|r")
    equal(me.lines[3].left, icons.fix .. " Gear"); equal(me.lines[3].right, "|cffff9a8c6 problems, 2 warnings|r")
    equal(me.lines[4].left, icons.ready .. " Flask"); equal(me.lines[4].right, "")
    equal(me.more.text(2), "+ 2 more. Open Checks.")
end)

test("pull check: each buff and consumable has a column in rule order", function()
    local function spec_keys(specs)
        local list = {}
        for _, c in ipairs(specs) do list[#list + 1] = c.key end
        return table.concat(list, ",")
    end
    local rules = RaidTools.rules_for({boss = "Bandalar", pull_check = {
        buffs = {"Power Word: Fortitude", "Mark of the Wild", "Arcane Intellect"},
        consumables = {"Flask", "Greater Shadow Protection Potion"},
        resistances = {{school = "shadow", min = 100}},
        min_durability_pct = 80,
    }})
    local specs = RaidTools.check_columns(rules)
    equal(spec_keys(specs), "name,reply,b1,b2,b3,c1,c2,fl,elixirs,fd,wpn,dur,resist1,addon")
    for i, name in ipairs({"Power Word: Fortitude", "Mark of the Wild", "Arcane Intellect", "Flask", "Greater Shadow Protection Potion"}) do
        local col = specs[i + 2]
        equal(col.kind, i <= 3 and "buff" or "cons")
        equal(col.index, i <= 3 and i or i - 3)
        equal(col.item_index, i); equal(col.rule, name); equal(col.label, name)
    end
    equal(specs[12].label, "Durability")
    equal(specs[13].label, "Shadow resistance")
    equal(spec_keys(RaidTools.check_columns(RaidTools.rules_for(nil))), "name,reply,fl,elixirs,fd,wpn,dur,addon")
end)

test("pull check: two resistances and nine rules fit in the wide grid", function()
    local heavy = RaidTools.rules_for({boss = "Boss", pull_check = {
        buffs = {"Power Word: Fortitude", "Mark of the Wild", "Arcane Intellect", "Divine Spirit", "Shadow Protection"},
        consumables = {"Flask", "Well Fed", "Elixir of the Mongoose", "Greater Shadow Protection Potion"},
        resistances = {{school = "shadow", min = 100}, {school = "fire", min = 150}},
        min_durability_pct = 80,
    }})
    local specs = RaidTools.check_columns(heavy)
    local width = 0
    for _, c in ipairs(specs) do
        width = width + c.w
        if c.kind then equal(c.w, 24) end
    end
    equal(specs[1].key, "name"); equal(specs[1].w, 116)
    assert(width <= 886)
end)

test("pull check: overflow keeps all rules after the first thirteen", function()
    local many = RaidTools.rules_for({boss = "Boss", pull_check = {
        buffs = {"B1", "B2", "B3", "B4", "B5", "B6", "B7", "B8"},
        consumables = {"C1", "C2", "C3", "C4", "C5"},
        resistances = {{school = "shadow", min = 100}, {school = "fire", min = 150}},
        min_durability_pct = 80,
    }})
    local wide = RaidTools.check_columns(many)
    equal(#wide, 23)
    for _, col in ipairs(wide) do assert(col.key ~= "more") end
    local crowded = {buffs = {}, consumables = many.consumables, resistances = many.resistances}
    for i = 1, 30 do crowded.buffs[i] = "Buff " .. i end
    local capped = RaidTools.check_columns(crowded)
    equal(#capped, 24)
    local more = capped[24]
    equal(more.key, "more"); equal(more.label, "More rules"); equal(more.w, 24)
    equal(#more.hidden, 22)
    equal(more.hidden[1].rule, "Buff 14")
    equal(more.hidden[18].rule, "C1")
    equal(more.hidden[22].rule, "C5")
end)

test("pull check: judge builds boolean items in buff then consumable order and structured tips", function()
    local rules = RaidTools.rules_for({boss = "Boss", pull_check = {
        buffs = {"Power Word: Fortitude", "Mark of the Wild"},
        consumables = {"Flask", "Well Fed"},
        resistances = {{school = "shadow", min = 100}},
        min_durability_pct = 80,
    }})
    local row = RaidTools.judge(rules, {id = 0, dur = 85, bmask = "10", cmask = "01", res = {110}})
    equal(#row.items, 4)
    equal(row.items[1], true)
    equal(row.items[2], false)
    equal(row.items[3], false)
    equal(row.items[4], true)
    equal(row.dur_fail, false)
    equal(row.dur_warn, true, "85% is within 10 points above 80%")
    equal(#row.tips, 6)
    equal(row.tips[1].ok, true); equal(row.tips[1].text, "Power Word: Fortitude: ok")
    equal(row.tips[2].ok, false); equal(row.tips[2].text, "Mark of the Wild: missing")
    equal(row.tips[3].ok, false); equal(row.tips[3].text, "Flask: missing")
    equal(row.tips[4].ok, true); equal(row.tips[4].text, "Well Fed: ok")
    equal(row.tips[5].ok, true)
    equal(row.tips[6].ok, true)
end)

local function pull_rules(boss)
    return RaidTools.rules_for({boss = boss, pull_check = {
        buffs = {"Power Word: Fortitude", "Mark of the Wild"},
        consumables = {"Flask"},
        resistances = {{school = "shadow", min = 100}},
        min_durability_pct = 80,
    }})
end

test("pull check: check_summary counts missing players across answered rows and ignores no-answer rows", function()
    local rules = pull_rules("Bandalar")
    local function make_row(name, bmask, cmask, dur, res)
        local r = RaidTools.judge(rules, {id = 0, dur = dur, bmask = bmask, cmask = cmask, res = {res}})
        r.name = name
        r.state = r.fix > 0 and "fix" or "ready"
        return r
    end
    local rows = {
        make_row("Alder", "11", "1", 95, 120),
        make_row("Casey", "10", "0", 70, 80),
        make_row("Zed", "00", "1", 85, 110),
        {name = "Blair", state = "none"},
    }
    local s = RaidTools.check_summary(rules, rows, {})
    equal(s.answered, 3)
    equal(s.items[1].missing, 1); equal(s.items[1].names[1], "Zed")
    equal(s.items[2].missing, 2); equal(table.concat(s.items[2].names, ","), "Casey,Zed")
    equal(s.items[3].missing, 1); equal(s.items[3].names[1], "Casey")
    equal(s.res[1].missing, 1); equal(s.res[1].names[1], "Casey")
    equal(s.dur.missing, 1); equal(s.dur.names[1], "Casey")
end)

test("pull check: each rule keeps its own count when several checks fail", function()
    local rules = pull_rules("Boss")
    local function make_row(name, bmask, cmask, dur, res)
        local r = RaidTools.judge(rules, {id = 0, dur = dur, bmask = bmask, cmask = cmask, res = {res}})
        r.name = name; r.state = r.fix > 0 and "fix" or "ready"
        return r
    end
    local function counts(rows)
        local s = RaidTools.check_summary(rules, rows, {})
        return table.concat({s.items[1].missing, s.items[2].missing, s.items[3].missing, s.res[1].missing, s.dur.missing}, ",")
    end
    equal(counts({make_row("A", "00", "0", 50, 40)}), "1,1,1,1,1")
    equal(counts({make_row("A", "11", "0", 50, 40)}), "0,0,1,1,1")
    equal(counts({make_row("A", "11", "1", 50, 40)}), "0,0,0,1,1")
    equal(counts({make_row("A", "11", "1", 50, 120)}), "0,0,0,0,1")
    equal(counts({make_row("A", "01", "0", 95, 120), make_row("B", "11", "0", 95, 120)}), "1,0,2,0,0")
    equal(counts({make_row("A", "11", "1", 95, 120)}), "0,0,0,0,0")
end)

test("pull check: givers lists online matching classes and leaves unknown buffs with nil givers", function()
    local rules = RaidTools.rules_for({boss = "Boss", pull_check = {
        buffs = {"Power Word: Fortitude", "Custom Blessing"},
        consumables = {}, resistances = {}, min_durability_pct = 80,
    }})
    local members = {
        {name = "Dusk Fen", class = "PRIEST", online = true},
        {name = "Sleepy", class = "PRIEST", online = false},
        {name = "Alder", class = "WARRIOR", online = true},
    }
    local s = RaidTools.check_summary(rules, {}, members)
    equal(#s.items[1].givers, 1)
    equal(s.items[1].givers[1], "Dusk Fen")
    equal(s.items[1].needs, "a Priest")
    equal(s.items[2].givers, nil)
    equal(s.items[2].needs, nil)
end)

test("full check uses 17 icons and separate equipment values", function()
    local rules = {buffs = {"Mark of the Wild", "Power Word: Fortitude", "Divine Spirit", "Shadow Protection",
        "Arcane Intellect", "Blessing of Kings", "Blessing of Wisdom", "Blessing of Salvation", "Blessing of Might", "Battle Shout"},
        consumables = {"Fire Protection Potion", "Major Mana Potion", "Healthstone"},
        resistances = {{school = "fire"}, {school = "shadow"}}}
    local specs = RaidTools.check_columns(rules)
    equal(#specs, 23)
    local icons = 0
    for _, col in ipairs(specs) do if col.icon then icons = icons + 1 end end
    equal(icons, 17)
    rules.consumables[4] = "Major Healing Potion"
    specs = RaidTools.check_columns(rules)
    equal(#specs, 24)
    equal(specs[24].hidden[1].rule, "Major Healing Potion")
    local row = {kit = {elixirs = 2, main = 8}, dur_pct = 42}
    equal(RaidTools.check_value(row, specs[17]), "2")
    equal(RaidTools.check_value(row, specs[19]), "8:00")
    equal(RaidTools.check_value(row, specs[20]), "42%")
end)

test("pull check: rule_icon resolves buff aliases, consumable lookup then keywords", function()
    equal(RaidTools.rule_icon("buff", "Power Word: Fortitude"), "Interface\\Icons\\Spell_Holy_PrayerOfFortitude")
    equal(RaidTools.rule_icon("buff", "Mark of the Wild"), "Interface\\Icons\\Spell_Nature_Regeneration")
    equal(RaidTools.rule_icon("buff", "Unknown Buff"), nil)
    equal(RaidTools.rule_icon("cons", "Flask of Supreme Power", function(n) return n == "Flask of Supreme Power" and "Interface\\Icons\\Custom_Flask" or nil end),
        "Interface\\Icons\\Custom_Flask")
    equal(RaidTools.rule_icon("cons", "Flask", function() return nil end), "Interface\\Icons\\INV_Potion_41")
    equal(RaidTools.rule_icon("cons", "Greater Shadow Protection Potion"), "Interface\\Icons\\INV_Potion_23")
    equal(RaidTools.rule_icon("cons", "Major Mana Potion"), "Interface\\Icons\\INV_Potion_54")
    equal(RaidTools.rule_icon("cons", "Elixir of the Mongoose"), "Interface\\Icons\\INV_Potion_32")
    equal(RaidTools.rule_icon("cons", "Well Fed"), "Interface\\Icons\\INV_Misc_Food_15")
    equal(RaidTools.rule_icon("cons", "Dark Rune"), nil)
    equal(RaidTools.rule_icon("cons", "Flask", nil, function() return false end), nil, "unloaded fallback icon returns nil")
end)

test("pull check: check_sort_value orders missing first, then ok, then no answer, and drops old keys", function()
    local rules = pull_rules("Boss")
    local miss = RaidTools.judge(rules, {id = 0, dur = 90, bmask = "10", cmask = "0", res = {110}})
    miss.name = "A"; miss.state = "fix"
    local have = RaidTools.judge(rules, {id = 0, dur = 95, bmask = "11", cmask = "1", res = {120}})
    have.name = "B"; have.state = "ready"
    local none = {name = "C", state = "none"}
    equal(RaidTools.check_sort_value(miss, "b2"), 0)
    equal(RaidTools.check_sort_value(have, "b2"), 1)
    equal(RaidTools.check_sort_value(none, "b2"), 2)
    equal(RaidTools.check_sort_value(miss, "c1"), 0)
    equal(RaidTools.check_sort_value(have, "c1"), 1)
    equal(RaidTools.check_sort_value(none, "c1"), 2)
    equal(RaidTools.check_sort_value(miss, "dur"), 90)
    equal(RaidTools.check_sort_value(miss, "resist1"), 110)
    equal(RaidTools.check_sort_value(miss, "buffs"), nil)
    equal(RaidTools.check_sort_value(miss, "cons"), nil)
    equal(RaidTools.check_sort_value(miss, "missing"), nil)
end)

test("pull check: header_tip and row_tip format item, durability, resistance, overflow, and row tooltips", function()
    local rules = pull_rules("Bandalar")
    local specs = RaidTools.check_columns(rules)
    local r1 = RaidTools.judge(rules, {id = 0, dur = 70, bmask = "10", cmask = "0", res = {80}})
    r1.name = "Erin"; r1.state = "fix"
    local r2 = RaidTools.judge(rules, {id = 0, dur = 95, bmask = "11", cmask = "1", res = {120}})
    r2.name = "Alder"; r2.state = "ready"
    local r3 = {name = "Blair", state = "none"}
    local members = {{name = "Fern Ash", class = "DRUID", online = true}}
    local summary = RaidTools.check_summary(rules, {r1, r2, r3}, members)

    local function texts(lines)
        local out = {}
        for _, l in ipairs(lines) do out[#out + 1] = l.text end
        return table.concat(out, "\n")
    end
    -- Buff header with giver
    local t, lines = RaidTools.header_tip(specs[4], summary, rules)
    equal(t, "Mark of the Wild")
    local txt = texts(lines)
    assert(txt:find("Buff", 1, true) and txt:find("1 of 2 players does not have it.", 1, true)
        and txt:find("Missing: Erin", 1, true) and txt:find("Fern Ash can give this.", 1, true)
        and txt:find("Click to sort.", 1, true), txt)
    -- Buff header with no giver (all have Fortitude)
    local ft, flines = RaidTools.header_tip(specs[3], summary, rules)
    equal(ft, "Power Word: Fortitude")
    assert(texts(flines):find("All 2 players have it.", 1, true)
        and texts(flines):find("Nobody in the raid can give this. It needs a Priest.", 1, true), texts(flines))
    -- Consumable header
    local ct, clines = RaidTools.header_tip(specs[5], summary, rules)
    equal(ct, "Flask")
    assert(texts(clines):find("Consumable", 1, true)
        and texts(clines):find("A buff with this name or the item in the bags passes.", 1, true), texts(clines))
    -- Durability and resistance headers
    local dt, dlines = RaidTools.header_tip(specs[10], summary, rules)
    equal(dt, "Durability")
    assert(texts(dlines):find("Minimum: 80%.", 1, true) and texts(dlines):find("1 of 2 players is below it.", 1, true), texts(dlines))
    local rt, rlines = RaidTools.header_tip(specs[11], summary, rules)
    equal(rt, "Shadow resistance")
    assert(texts(rlines):find("Minimum: 100.", 1, true) and texts(rlines):find("1 of 2 players is below it.", 1, true), texts(rlines))
    -- More header
    local mt, mlines = RaidTools.header_tip({key = "more", hidden = {{rule = "Flask", item_index = 3}}}, summary, rules)
    equal(mt, "1 more rule")
    equal(mlines[1].text, "Flask: 1 missing")
    -- Row tooltips: failed lines before passed lines, Ready for ready row, no reply for none row.
    local rt1, r1lines = RaidTools.row_tip(r1)
    equal(rt1, "Erin")
    equal(r1lines[1].text, "Not ready"); equal(r1lines[1].tone, "fail")
    equal(r1lines[2].tone, "fail"); equal(r1lines[6].tone, "muted")
    local rt2, r2lines = RaidTools.row_tip(r2)
    equal(rt2, "Alder"); equal(r2lines[1].text, "Ready"); equal(r2lines[1].tone, "ok")
    local rt3, r3lines = RaidTools.row_tip(r3)
    equal(rt3, "Blair"); equal(r3lines[1].text, "No reply. The player may be offline. Their addon may be disabled or out of date.")
end)

test("pull check: the boss menu has the same rows for every user, and an empty list says why", function()
    local picked
    local nights = {{key = "wednesday", label = "Wednesday"}, {key = "sunday", label = "Sunday"}}
    local bosses = {wednesday = {{boss = "Bandalar", night = "wednesday", boss_key = "bandalar"}}, sunday = {}}
    local ctx = {nights = function() return nights end, bosses = function(night) return bosses[night] end,
        current_pick = function() return {night = "wednesday", boss_key = "bandalar"} end}
    local rows = RaidTools.boss_menu_rows(ctx, {show_boss = function(item) picked = item.boss end})
    equal(#rows, 2)
    equal(rows[1].text, "Wednesday"); equal(rows[1].header, true)
    equal(rows[2].text, "Bandalar"); equal(rows[2].active, true)
    rows[2].action()
    equal(picked, "Bandalar")
    bosses.wednesday = {}
    rows = RaidTools.boss_menu_rows(ctx, {})
    equal(rows[1].text, "No strategies yet"); equal(rows[2].text, "Add one in #raid-strategies")
end)

local function readiness_check(rows, ends)
    return {rows = rows, ends = ends or 100, clock = "20:41"}
end
local function titles(cards) local t = {} for _, c in ipairs(cards) do t[#t + 1] = c.title end return table.concat(t, "|") end
-- A fact row has no text of its own: each slot is the label, then the value.
local function line_of(line)
    if type(line) == "table" and line.left then return line.left .. " | " .. (line.right or "") end
    if type(line) ~= "table" or not line.facts then return line end
    local out = {}
    for i, f in ipairs(line.facts) do out[i] = f[1] .. "|r " .. f[2] end
    return table.concat(out, "   ")
end
local function text_of(card)
    local out = {}
    for i, line in ipairs(card.lines) do out[i] = line_of(line) end
    return table.concat(out, "\n")
end

test("cards: the Raid view has BOSS, Raid readiness and Last pull, and no YOU card", function()
    local cards = RaidTools.overview_cards({view = "raid", lead = true, in_raid = true, now = 1, pulls = {}, counts = {total = 25}, has_strategies = true})
    equal(titles(cards), "Boss|Raid readiness|Last pull")
    equal(cards[1].target, "strategy"); equal(cards[2].target, "checks"); equal(cards[3].target, "recap")
    equal(#cards[1].actions, 1)
    equal(cards[1].actions[1].label, "Choose a boss"); equal(cards[1].actions[1].primary, true); equal(cards[1].actions[1].menu, true)
    assert(not (text_of(cards[1]) .. text_of(cards[2]) .. text_of(cards[3])):find("A raid lead shows a boss from the Lead bar.", 1, true))
    local none = RaidTools.overview_cards({view = "raid", lead = true, in_raid = true, now = 1, pulls = {}, has_strategies = false})[1]
    equal(none.lines[1], "No strategies yet."); equal(#none.actions, 0)
    local item = {boss = "Bandalar", night = "wednesday", phases = {{}, {}, {}}, cooldowns = {1, 2, 3, 4, 5, 6}, confirmed_at = "2026-12-01T20:00:00.000Z"}
    local shown = RaidTools.overview_cards({view = "raid", lead = true, in_raid = true, now = 1, pulls = {}, item = item, night_label = "Wednesday", phase = 2, has_strategies = true})[1]
    assert(shown.lines[1]:find("Bandalar", 1, true) and shown.lines[1]:find("Wednesday", 1, true))
    assert(shown.lines[3]:find("3 phases", 1, true) and shown.lines[3]:find("6 cooldowns", 1, true) and shown.lines[3]:find("Confirmed 2026-12-01", 1, true), shown.lines[3])
    assert(not table.concat(shown.lines):find("Now in phase", 1, true))
    equal(shown.actions[1].label, "Send to the raid"); equal(shown.actions[1].primary, true)
    equal(shown.actions[2].label, "Change boss"); equal(shown.actions[2].menu, true)
    assert(shown.lines[2]:find("Not sent to the raid yet", 1, true))
    local sent = RaidTools.overview_cards({view = "raid", lead = true, in_raid = true, item = item, has_strategies = true, shown_at = "20:41"})[1]
    assert(sent.lines[2]:find("Sent to the raid 20:41", 1, true)); equal(sent.actions[1].label, "Send again")
    item.edited = true
    shown = RaidTools.overview_cards({view = "raid", lead = true, in_raid = true, now = 1, pulls = {}, item = item, has_strategies = true})[1]
    assert(shown.lines[3]:find("Edited in raid, not confirmed", 1, true))
    local away = RaidTools.overview_cards({view = "raid", lead = true, in_raid = false, now = 1, pulls = {}})[2]
    equal(away.lines[1], "Not in a raid."); equal(#away.actions, 0)
end)

test("pull check: a row with no item results and no durability is unknown, not a pass", function()
    local rules = {buffs = {"Mark of the Wild"}, consumables = {}, resistances = {}, durability = 80}
    local rows = {{name = "Old", state = "fix", fix = 1, dur = "--"}}
    local summary = RaidTools.check_summary(rules, rows, {})
    equal(summary.items[1].missing, 0); equal(summary.items[1].known, 0); equal(summary.dur.known, 0)
    local specs = RaidTools.check_columns(rules)
    local item_spec, dur_spec
    for _, sp in ipairs(specs) do
        if sp.kind == "buff" then item_spec = sp end
        if sp.key == "dur" then dur_spec = sp end
    end
    local _, item_lines = RaidTools.header_tip(item_spec, summary, rules)
    local _, dur_lines = RaidTools.header_tip(dur_spec, summary, rules)
    local function has(lines, text) for _, l in ipairs(lines) do if l.text == text then return true end end return false end
    assert(has(item_lines, "No answers yet."), "item tip is unknown")
    assert(has(dur_lines, "No answers yet."), "durability tip is unknown")
end)

local FAIL = "|cffff9a8c"
local function raid_card(check, extra)
    local input = {view = "raid", lead = true, in_raid = true, now = 110, check = check, pulls = {}, counts = {total = 12}}
    for k, v in pairs(extra or {}) do input[k] = v end
    return RaidTools.overview_cards(input)[2]
end

test("cards: the readiness summary counts each missing item, most missing first", function()
    local rules = {buffs = {"Power Word: Fortitude", "Mark of the Wild"}, consumables = {}, resistances = {}, durability = 80}
    local check = readiness_check({
        {name = "A", state = "fix", fix = 1, missing = {"Power Word: Fortitude"}},
        {name = "B", state = "fix", fix = 2, missing = {"Mark of the Wild", "Durability"}, dur = "40%"},
        {name = "C", state = "fix", fix = 1, missing = {"Mark of the Wild"}},
        {name = "D", state = "ready"},
    })
    check.rules = rules
    local s = RaidTools.readiness_summary(check, 110)
    equal(#s.missing, 3)
    equal(s.missing[1].name, "Mark of the Wild"); equal(s.missing[1].count, 2)
    equal(s.missing[2].name, "Power Word: Fortitude"); equal(s.missing[2].count, 1)
    equal(s.missing[3].name, "Durability")
end)

test("cards: the readiness of the raid is one count line, the most missing item, then the facts", function()
    local rows = {}
    for i = 1, 5 do rows[#rows + 1] = {name = "R" .. i, state = "ready"} end
    rows[#rows + 1] = {name = "Blair Oak", state = "fix", fix = 1, missing = {"Fortitude"}, problems = {"Fortitude"}}
    rows[#rows + 1] = {name = "Zed", state = "fix", fix = 1, missing = {"Durability"}, problems = {"Durability 42%"}, dur = "42%"}
    rows[#rows + 1] = {name = "Dusk Fen", state = "none"}
    rows[#rows + 1] = {name = "Moss Vale", state = "none"}
    local check = readiness_check(rows)
    local s = RaidTools.readiness_summary(check, 110)
    equal(s.ready, 5); equal(s.fix, 2); equal(s.none, 2); equal(RaidTools.check_waiting(check, 110), false); equal(s.clock, "20:41")
    equal(RaidTools.check_waiting(check, 90), true)
    local icons = RaidTools.READY_ICONS
    local card = raid_card(check, {counts = {total = 9}, offline = 1, offline_names = {["Dusk Fen"] = true}, bres_ready = 2})
    equal(card.lines[1], icons.ready .. " 5  " .. icons.fix .. " 2  " .. icons.none .. " 2")
    equal(#card.lines, 3, "the count line, the most missing item and the facts")
    assert(card.lines[2]:find("Most missing", 1, true) and card.lines[2]:find(s.missing[1].name, 1, true), card.lines[2])
    local text = text_of(card)
    assert(not text:find("Blair Oak", 1, true) and not text:find("Players", 1, true), "the roster and the header have the names and the count: " .. text)
    assert(text:find("Offline|r |cffe8e6e11|r", 1, true) and text:find("Battle res|r |cffe8e6e12|r", 1, true), text)
    equal(#card.lines[#card.lines].facts, 2, "the facts are the foot")
    assert(card.right:find("Last run|r 20:41", 1, true), card.right)
    equal(card.actions[1].label, "Run pull check"); equal(card.actions[1].disabled, false)
    local combat = raid_card(check, {in_combat = true})
    equal(combat.actions[1].disabled, false)
    local blocked = raid_card(check, {messages_blocked = true})
    equal(blocked.actions[1].disabled, true); equal(blocked.actions[1].tip, "The game blocks addon messages now.")
    local before = raid_card(nil, {now = 1, counts = {total = 25}, offline = 1, bres_ready = 2})
    equal(before.lines[1], icons.none .. "  No pull check yet.")
    equal(#before.lines, 2); equal(#before.lines[2].facts, 2)
    assert(not line_of(before.lines[2]):find("YOU", 1, true))
    local many = {}
    for i = 1, 7 do many[i] = "P" .. i end
    equal(RaidTools.name_list(many, 4), "P1, P2, P3, P4 and 3 more")
    equal(RaidTools.name_list({"A", "B"}, 4), "A, B")
end)

test("the roster of the Overview shows each group with the state of the check, or the role without a check", function()
    local members = {{name = "Zed", class = "MAGE", subgroup = 2}, {name = "Alder", class = "WARRIOR", subgroup = 1, group_role = "TANK"}, {name = "Dusk Fen", class = "PRIEST", subgroup = 2, online = false}}
    local function plain(name) return name end
    local groups = RaidTools.roster_groups(members, {}, nil, 1, plain)
    equal(#groups, 2); equal(groups[1].number, 1); equal(groups[2].number, 2)
    equal(groups[1][1].name, "Alder"); equal(groups[2][1].name, "Zed"); equal(groups[2][2].offline, true)
    equal(groups[1][1].row, nil, "no check: no state")
    local check = readiness_check({{name = "Alder", state = "ready"}, {name = "Zed", state = "fix", fix = 1, missing = {"Flask"}}, {name = "Dusk Fen", state = "none"}})
    groups = RaidTools.roster_groups(members, {}, check, 110, plain)
    local icons = RaidTools.READY_ICONS
    equal(groups[1][1].icon, icons.ready); equal(groups[2][1].icon, icons.fix); equal(groups[2][2].icon, icons.none)
    equal(groups[2][1].row.name, "Zed", "the tooltip gets the row of the check")
end)

test("the demo check has a player with 4 problems, a tank who is not ready, and an offline player who does not answer", function()
    local rules = RaidTools.rules_for({id = 1, pull_check = {buffs = {"Power Word: Fortitude", "Mark of the Wild", "Arcane Intellect"},
        consumables = {"Flask", "Greater Shadow Protection Potion"}, resistances = {{school = "shadow", min = 100}}, min_durability_pct = 80}})
    local check = {nonce = "0001", rows = {}}
    for _, name in ipairs({"Erin Moss", "Fern Ash", "Dusk Fen", "Blair Oak"}) do check.rows[#check.rows + 1] = {name = name, state = "none"} end
    local by_name = {}
    for _, item in ipairs(RaidTools.demo_answers(check, rules, 0)) do by_name[item.name] = RaidTools.judge(rules, item.answer) end
    equal(by_name["Erin Moss"].fix, 4); equal(#by_name["Erin Moss"].problems, 4)
    equal(by_name["Fern Ash"].fix, 2)
    equal(by_name["Dusk Fen"], nil); equal(by_name["Blair Oak"], nil)
end)

test("cards: 25 players with 8 not ready keep the card short", function()
    local rules = {buffs = {"Flask of the Titans"}, consumables = {}, resistances = {}, durability = 60}
    local rows = {}
    for i = 1, 17 do rows[#rows + 1] = {name = "R" .. i, state = "ready"} end
    for i = 1, 8 do
        rows[#rows + 1] = {name = "F" .. i, state = "fix", fix = 1 + i % 2, missing = {"Flask of the Titans"}, problems = {"Flask of the Titans"}}
    end
    local check = readiness_check(rows)
    check.rules = rules
    local card = raid_card(check, {counts = {total = 25}, item = {boss = "Bandalar", pull_check = rules, phases = {}, cooldowns = {}}, night_label = "Wed",
        pulls = {{number = 1, boss = "Bandalar", result = "wipe", duration = 60, clock = "20:00"}}})
    equal(#card.lines, 2, "the count line and the most missing item")
    local cards = RaidTools.overview_cards({view = "raid", lead = true, in_raid = true, now = 110, check = check, pulls = {{number = 1, boss = "Bandalar", result = "wipe", duration = 60, clock = "20:00"}},
        counts = {total = 25}, item = {boss = "Bandalar", phases = {}, cooldowns = {}}, night_label = "Wed", shown_at = "20:00", phase = 1})
    for _, short in ipairs(cards) do assert(RaidTools.card_height(short) <= RaidTools.RAID_CARD_H, short.title) end
end)

test("an unreadable durability cannot give a ready result", function()
    local rules = RaidTools.rules_for(nil)
    local result = RaidTools.evaluate(rules, {})
    assert(not RaidTools.my_readiness(result).ok)
    local answer = RaidTools.decode_answer("C1|a|1234|0|-|-|-|-")
    assert(RaidTools.judge(rules, answer).unscored)
    local Client = dofile("addon/TigerQuartermaster/ClientAdapter.lua")
    equal(Client.lowest_durability({GetInventoryItemDurability = function(slot)
        if slot == 2 then error("unavailable") end
        return 100, 100
    end}), nil)
end)

test("cards: all ready is one line, a running check lists nobody who waits, and an old result lists nobody", function()
    local icons = RaidTools.READY_ICONS
    local all = readiness_check({{name = "A", state = "ready"}, {name = "B", state = "ready"}, {name = "C", state = "ready"}})
    local ready = raid_card(all)
    equal(ready.lines[1], icons.ready .. " All 3 pass"); equal(#ready.lines, 1)
    local mixed = readiness_check({{name = "A", state = "ready"}, {name = "Zed", state = "fix", fix = 1, missing = {"Flask"}, problems = {"Flask"}},
        {name = "Blair", state = "none"}})
    local running = raid_card(mixed, {now = 95})
    equal(running.lines[1], icons.ready .. " 1  " .. icons.fix .. " 1  " .. icons.none .. " 1")
    equal(#running.lines, 2, "the count line and the most missing item")
    assert(not text_of(running):find("Blair", 1, true) and not text_of(running):find("No answer", 1, true), text_of(running))
    equal(running.actions[1].label, "Checking... 5 s"); equal(running.actions[1].disabled, true); equal(running.actions[1].tip, nil, "no tooltip while check runs")
    local old = raid_card(mixed, {old_result = true})
    equal(#old.lines, 1)
    equal(old.lines[1], RaidTools.OLD_RESULT_TEXT)
    local offline = raid_card(all, {offline_names = {B = true}})
    assert(offline.lines[1]:find("|t 2", 1, true), offline.lines[1])
    equal(all.rows[2].state, "ready")
    assert(not text_of(old):find("Zed", 1, true), "an old result lists nobody")
    local none_yet = raid_card(readiness_check({{name = "A", state = "none"}}), {now = 95})
    assert(none_yet.lines[1]:find("|t 0", 1, true) and none_yet.lines[1]:find("|t 1", 1, true), none_yet.lines[1])
end)

test("cards: the Tanks and Healers rows show the state of the player after the last pull check", function()
    local icons = RaidTools.READY_ICONS
    local check = readiness_check({
        {name = "Alder", state = "fix", fix = 3, missing = {"a"}, problems = {"Durability 54%", "Flask", "Fire res 40"}},
        {name = "Fern", state = "ready"}, {name = "Pine", state = "none"},
        {name = "Drew", state = "fix", fix = 1, missing = {"a"}, problems = {"Flask"}}})
    local tanks = {{name = "Alder", state = "ok", main_tank = true, cds = {{label = "Shield Wall", text = "Ready"}}},
        {name = "Fern", state = "ok", cds = {}}, {name = "Pine", state = "ok", cds = {}}, {name = "Dead", state = "dead", cds = {}}}
    local rows = RaidTools.role_people({view = "tank", lead = true, now = 110, tanks = tanks, check = check})[1].rows
    equal(rows[1].mark, icons.fix); equal(rows[1].problem, FAIL .. "Durability 54% +2|r"); equal(#rows[1].cds, 1)
    assert(rows[2].mark ~= icons.fix and rows[2].mark ~= icons.ready, "a ready player has no mark")
    equal(rows[3].mark, icons.none); equal(rows[3].problem, nil, "no answer has an icon and no text")
    assert(rows[4].mark ~= icons.fix and rows[4].away == "Dead", "a dead player keeps the row")
    local old = RaidTools.role_people({view = "tank", lead = true, now = 110, tanks = tanks, check = check, old_result = true})[1].rows
    assert(old[1].mark ~= icons.fix and not old[1].problem, "an old result adds no mark")
    local healers = {rows = {{name = "Drew", state = "ok", pct = 80}, {name = "Pine", state = "ok", pct = 20}}, alive = 2, avg = 50}
    local mana = RaidTools.role_people({view = "healer", in_raid = true, now = 110, healers = healers, check = check})[1].rows
    equal(mana[1].mark, icons.fix); equal(mana[1].pct, 80); equal(mana[1].check.name, "Drew", "the tooltip has the problems")
    equal(mana[2].mark, icons.none); equal(mana[2].pct, 20)
end)

test("cards: the last pull, and the height of each card", function()
    local pull = {number = 3, boss = "Deepscar Matriarch", result = "wipe", boss_pct = 64, duration = 63, clock = "20:31",
        first_death = {name = "Alder Stone", secs = 21}, mana = {{label = "End", secs = 63, avg = 41, healers = {}}}}
    local pulls = {{number = 1, result = "kill"}, {number = 2, result = "wipe"}, pull, {number = 4, result = "kill"}}
    pulls[3], pulls[4] = pulls[4], pull
    local card = RaidTools.overview_cards({view = "raid", lead = true, in_raid = true, now = 1, pulls = pulls, counts = {total = 1}})[3]
    local text = text_of(card)
    assert(text:find("#3 Deepscar Matriarch", 1, true) and text:find("Wipe at 64%", 1, true) and text:find("1:03", 1, true), text)
    assert(text:find("First death: Alder Stone at 0:21.", 1, true), text)
    assert(not text:find("Healer mana", 1, true), "41% is above the low mark")
    assert(text:find("Pulls|r |cffe8e6e14|r", 1, true) and text:find("Kills|r |cffe8e6e12|r", 1, true), text)
    assert(card.right:find("20:31", 1, true), "the start time is at the right edge of the card")
    local bare = RaidTools.overview_cards({view = "raid", lead = true, in_raid = true, now = 1, pulls = {{number = 1, boss = "B", result = "kill", duration = 10}}, counts = {total = 1}})[3]
    equal(#bare.lines, 2, "the second line has parts only when the data exists")
    local empty = RaidTools.overview_cards({view = "raid", lead = true, in_raid = true, now = 1, pulls = {}, counts = {total = 1}})[3]
    equal(#empty.lines, 1)
    equal(RaidTools.card_height(empty), 68)
    equal(RaidTools.card_height({lines = {"a", "b"}, actions = {}}), 78)
    equal(RaidTools.card_height({lines = {"a", "b", "c", "d"}, actions = {{}, {}}}), 118)
    equal(RaidTools.card_height({lines = {"a"}, actions = {{}, {}}}), 92, "two buttons need 92 px")
    local cards = {{lines = {"a", "b"}, actions = {}}, {lines = {"a", "b", "c", "d"}, actions = {{}, {}}}}
    RaidTools.layout_cards(cards, 396)
    equal(RaidTools.card_height(cards[1]) + 8 + RaidTools.card_height(cards[2]), 78 + 8 + 118)
end)

test("cards: cards that do not fit give up lines and say how many", function()
    local function lines(n) local t = {} for i = 1, n do t[i] = "L" .. i end return t end
    local cards = {{key = "a", lines = lines(5), actions = {}}, {key = "b", lines = lines(5), actions = {}}, {key = "c", lines = lines(5), actions = {}}}
    RaidTools.layout_cards(cards, 396)
    local sum = 8 * 2
    for _, c in ipairs(cards) do sum = sum + RaidTools.card_height(c) end
    assert(sum <= 396, sum)
    local trimmed = 0
    for _, c in ipairs(cards) do if c.more then trimmed = trimmed + c.more.n; assert(c.lines[#c.lines]:find("more.", 1, true)) end end
    assert(trimmed > 0, "something was trimmed")
    equal(#cards[1].lines >= 3, true)
end)

test("cards: a card never has more lines than its 7 font strings", function()
    local function lines(n) local t = {} for i = 1, n do t[i] = "L" .. i end return t end
    local cards = {{key = "a", lines = lines(10), actions = {}, height = 400}}
    RaidTools.layout_cards(cards, 2000)
    equal(#cards[1].lines, 7, "6 lines and the more line")
    equal(cards[1].more.n, 4)
    assert(cards[1].lines[7]:find("+ 4 more.", 1, true), cards[1].lines[7])
    local exact = {{key = "b", lines = lines(7), actions = {}}}
    RaidTools.layout_cards(exact, 2000)
    equal(#exact[1].lines, 7, "7 lines fit with no more line")
    equal(exact[1].more, nil)
end)

test("cards: the raider page has the readiness now and the lines of the player", function()
    local function line(ok, label, value) return {ok = ok, label = label, value = value} end
    local mine = RaidTools.my_readiness({lines = {line(false, "Fortitude", "Missing"), line(false, "Durability", "42%, need 60%"), line(true, "Flask", "")}}, {fix = 0, look = 0})
    local item = {boss = "Bandalar"}
    local cards = RaidTools.checks_cards({mine = mine, item = item, clock = "20:41", lines = {{phase = "PHASE 1", text = "stand at {star}"}}, strategy_on = true})
    equal(cards[1].title, "My readiness"); equal(cards[1].right, "Bandalar   20:41")
    assert(#cards[1].lines >= 2, "at least two lines with a state icon")
    assert(cards[1].lines[1]:find("Not ready", 1, true) and cards[1].lines[1]:find("Media\\fix", 1, true))
    equal(cards[1].lines[2].right, FAIL .. "Missing|r"); assert(cards[1].lines[2].left:find("Fortitude", 1, true))
    equal(cards[1].lines[4].right, "No problems", "a gear row with no problem has no color")
    equal(#cards[1].actions, 0, "no My gear button: the My gear tab is above, and the gear line opens it")
    equal(cards[1].link.key, "my_gear"); assert(cards[1].lines[cards[1].link.line].left:find("Gear", 1, true), "the link is the gear row")
    equal(cards[2].title, "My lines   Bandalar"); equal(cards[2].actions[1].label, "Open strategy")
    local basic = RaidTools.checks_cards({mine = mine, lines = {}, strategy_on = true, has_strategies = true, lead_check = "The raid lead has not run a pull check yet."})
    equal(basic[1].title, "My readiness")
    assert(basic[1].lines[#basic[1].lines]:find("The raid lead has not run a pull check yet.", 1, true), "lead check note is the muted last line of the readiness card")
    assert(basic[1].lines[#basic[1].lines]:find("|cffb8b4ab", 1, true), "lead check note is muted")
    local many = {title = "Not ready", ok = false, gear = {ok = false, label = "Gear", value = "1 problem"}, lines = {}}
    for i = 1, 7 do many.lines[i] = {ok = false, label = "Check " .. i, value = "Missing"} end
    local full = RaidTools.checks_cards({mine = many, lines = {}, lead_check = "Last pull check by the raid lead: 19:09"})
    assert(full[1].lines[#full[1].lines]:find("Last pull check by the raid lead", 1, true), "a full card keeps the lead note as its last line")
    equal(full[1].lines[#full[1].lines - 1], "|cffb8b4ab+ 4 more.|r", "the cut check lines are counted above the note, with no pointer to the page it is on")
    assert(full[1].lines[5].left:find("Gear", 1, true), "three failed checks, then the gear row")
    equal(#basic[2].lines, 1); equal(basic[2].actions[1].label, "Read the strategy")
    assert(basic[2].lines[1]:find("No boss selected. A raid lead chooses the boss.", 1, true))
    equal(#RaidTools.checks_cards({mine = mine, strategy_on = true, has_strategies = false})[2].actions, 0)
    equal(#RaidTools.recap_empty_card({lead = false, strategy_on = true, has_strategies = false}).actions, 0)
    local off = RaidTools.checks_cards({mine = mine, lines = {}, strategy_on = false})
    equal(#off[2].actions, 0)
end)

test("cards: the empty recap is one card of 84 px, with the button for the person", function()
    local lead = RaidTools.recap_empty_card({lead = true, strategy_on = true})
    equal(lead.title, "No pulls yet tonight"); equal(RaidTools.card_height(lead), 84)
    equal(lead.actions[1].label, "Choose a boss"); equal(lead.actions[1].primary, true); equal(lead.actions[1].menu, true)
    equal(RaidTools.recap_empty_card({lead = false, strategy_on = true, has_strategies = true}).actions[1].label, "Read the strategy")
    equal(#RaidTools.recap_empty_card({lead = false, strategy_on = false}).actions, 0)
    equal(#lead.lines, 2)
end)

local function buff_members()
    return {
        {name = "Pria", class = "PRIEST", subgroup = 1},
        {name = "Shay", class = "SHAMAN", subgroup = 1},
        {name = "Wark", class = "WARRIOR", subgroup = 1},
        {name = "Pala", class = "PALADIN", subgroup = 2},
        {name = "Dru", class = "DRUID", subgroup = 2},
        {name = "Hunt", class = "HUNTER", subgroup = 2},
        {name = "Offy", class = "MAGE", subgroup = 2, online = false},
    }
end
local function group_keys(cover, g)
    local keys = {}
    for _, e in ipairs(cover.groups[g] or {}) do keys[e.buff.key] = e.state end
    return keys
end
local function raid_state(cover, key)
    for _, e in ipairs(cover.raid) do if e.buff.key == key then return e end end
end

test("buffs: a raid buff is up, ready (a giver is here) or none (no giver here)", function()
    local auras = {Pria = {["Prayer of Fortitude"] = true}, Shay = {["Prayer of Fortitude"] = true}, Wark = {}, Pala = {}, Dru = {}, Hunt = {}}
    local cover = RaidTools.buff_coverage(buff_members(), auras)
    local fort = raid_state(cover, "fortitude")
    equal(fort.state, "up"); equal(fort.have, 2); equal(fort.total, 6, "the offline mage was not scanned")
    equal(raid_state(cover, "wild").state, "ready", "a druid is here, nobody has Gift of the Wild")
    equal(raid_state(cover, "wild").givers[1], "Dru")
    equal(raid_state(cover, "brilliance").state, "none", "the only mage is offline, so no giver")
    equal(raid_state(cover, "firetotem").state, "ready", "a shaman gives the resistance totems")
    equal(raid_state(cover, "valor").state, "ready")
    for _, e in ipairs(cover.raid) do assert(e.buff.scope ~= "party", "no party buff in the raid row") end
    equal(#cover.raid, 18, "13 raid buffs and 5 class buffs")
end)

test("buffs: the raid row lists the raid buffs first and the Paladin buffs after them", function()
    local scopes = {}
    for _, e in ipairs(RaidTools.buff_coverage({}, {}).raid) do scopes[#scopes + 1] = e.buff.scope end
    local seen_class = false
    for _, scope in ipairs(scopes) do
        if scope == "class" then seen_class = true elseif seen_class then error("a raid buff after a class buff") end
    end
    assert(seen_class)
    equal(RaidTools.BUFF_BY_KEY.fortitude.icon, "Interface\\Icons\\Spell_Holy_PrayerOfFortitude")
end)

test("buffs: Salvation is no blessing, and its names are the new and the old ones", function()
    local salvation = RaidTools.BUFF_BY_KEY.salvation
    local rules = {buffs = salvation.auras, consumables = {}, resistances = {}, durability = 60}
    for _, aura in ipairs(salvation.auras) do
        equal(RaidTools.evaluate(rules, {buffs = {aura}}).bmask, "1111", aura)
    end
    equal(salvation.scope, "class"); equal(salvation.blessing, false)
    local names = {}
    for _, a in ipairs(salvation.auras) do names[a] = true end
    for _, a in ipairs({"Salvation", "Mass Salvation", "Blessing of Salvation", "Greater Blessing of Salvation"}) do assert(names[a], a) end
    local blessings = 0
    for _, b in ipairs(RaidTools.BUFFS) do if b.blessing then blessings = blessings + 1 end end
    equal(blessings, 4, "Might, Wisdom, Kings and Light use the blessing slot")
    local up = RaidTools.buff_coverage(buff_members(), {Pala = {["Mass Salvation"] = true}})
    equal(raid_state(up, "salvation").state, "up")
    local _, lines = RaidTools.buff_tip(raid_state(up, "salvation"), "raid", 1)
    local text = table.concat(lines, "\n")
    assert(text:find("not a blessing", 1, true) and not text:find("Paladins here", 1, true), text)
    local _, might = RaidTools.buff_tip(raid_state(up, "might"), "raid", 2)
    assert(table.concat(might, "\n"):find("Paladins here: 2.", 1, true))
end)

test("buffs: the party buffs of a group need a giver in the group or the aura on a member", function()
    local cover = RaidTools.buff_coverage(buff_members(), {Wark = {["Battle Shout"] = true}, Shay = {["Windfury Totem"] = true}})
    local one, two = group_keys(cover, 1), group_keys(cover, 2)
    equal(one.windfury, "up"); equal(one.battleshout, "up")
    equal(one.strengthofearth, "ready", "the earth family shows its highest priority ready totem")
    equal(one.stoneskin, nil, "the earth family uses one slot")
    equal(one.devotion, nil, "no Paladin in group 1")
    equal(two.windfury, nil, "no shaman in group 2")
    equal(two.devotion, "ready"); equal(two.horn, "ready")
    equal(two.battleshout, nil, "the Warrior is in group 1")
    assert(not cover.groups[1][1].buff.talent, "the icons that are up come first")
    local first_ready
    for i, e in ipairs(cover.groups[1]) do
        if e.state == "ready" then first_ready = first_ready or i elseif first_ready then error("up after ready") end
    end
    for _, g in pairs(cover.groups) do for _, e in ipairs(g) do equal(e.buff.scope, "party") end end
end)

test("buffs: families select an active buff and list their choices", function()
    local members = buff_members()
    members[4].subgroup = 1
    local cover = RaidTools.buff_coverage(members, {Shay = {["Stoneskin"] = true, ["Grace of Air"] = true}, Pala = {["Retribution Aura"] = true}})
    local keys = group_keys(cover, 1)
    equal(keys.stoneskin, "up"); equal(keys.strengthofearth, nil)
    equal(keys.graceofair, "up"); equal(keys.windfury, nil)
    equal(keys.retribution, "up"); equal(keys.devotion, nil)
    local entry = cover.groups[1][1]
    equal(entry.buff.key, "graceofair", "active buffs are ordered by priority")
    local _, lines = RaidTools.buff_tip(entry, "group")
    local text = table.concat(lines, "\n")
    assert(text:find("Same slot: Windfury", 1, true) and not text:find("Same slot: Grace", 1, true), text)
    assert(not text:find("can give", 1, true), text)
    equal(cover.groups[1][2].buff.key, "stoneskin")
    equal(cover.groups[1][3].buff.key, "retribution")
    equal(cover.groups[1][4].buff.key, "battleshout", "ready buffs follow active buffs")
end)

test("buffs: moving a player changes the buffs of both groups", function()
    local members = buff_members()
    local auras = {}
    local before = RaidTools.buff_coverage(members, auras)
    assert(group_keys(before, 1).windfury == "ready" and group_keys(before, 2).windfury == nil)
    members[2].subgroup = 2
    local after = RaidTools.buff_coverage(members, auras)
    equal(group_keys(after, 1).windfury, nil, "the shaman left group 1")
    equal(group_keys(after, 2).windfury, "ready", "the shaman is in group 2")
    equal(group_keys(after, 1).battleshout, "ready", "the Warrior stays")
end)

test("buffs: a talent buff needs the aura or a known spec, the class alone is not enough", function()
    local members = buff_members()
    local cover = RaidTools.buff_coverage(members, {})
    equal(group_keys(cover, 2).leaderofthepack, nil, "a Druid with no known spec does not show Leader of the Pack")
    equal(group_keys(cover, 2).trueshot, nil)
    equal(raid_state(cover, "wild").state, "ready", "a buff with no talent still counts the class")
    cover = RaidTools.buff_coverage(members, {Hunt = {["Trueshot Aura"] = true}})
    equal(group_keys(cover, 2).trueshot, "up", "the aura is seen")
    cover = RaidTools.buff_coverage(members, {}, {dru = "Feral Combat", hunt = "Beast Mastery", shay = "Restoration"})
    equal(group_keys(cover, 2).leaderofthepack, "ready", "the spec is known from the roster")
    equal(group_keys(cover, 2).moonkin, nil, "a feral Druid has no Moonkin Aura")
    equal(group_keys(cover, 2).trueshot, nil, "a Beast Mastery Hunter has no Trueshot Aura")
    equal(group_keys(cover, 1).manaspring, "ready")
    for _, entry in ipairs(cover.groups[1]) do
        if entry.buff.key == "manaspring" then
            local _, water = RaidTools.buff_tip(entry, "group")
            local text = table.concat(water, "\n")
            assert(text:find("Same slot: Mana Tide", 1, true) and not text:find("Mana Tide (up)", 1, true), text)
        end
    end
    local scanned = {}
    for _, m in ipairs(members) do scanned[m.name] = {} end
    cover = RaidTools.buff_coverage(members, scanned, {dru = "Feral Combat", hunt = "Beast Mastery", shay = "Restoration"})
    for _, entry in ipairs(cover.groups[1]) do
        if entry.buff.key == "manaspring" then
            local _, water = RaidTools.buff_tip(entry, "group")
            local t = table.concat(water, "\n"); assert(t:find("Same slot: ", 1, true) and t:find("Mana Tide", 1, true) and not t:find("Mana Tide (up)", 1, true), t)
        end
    end
    members[5].spec = "Balance"
    equal(group_keys(RaidTools.buff_coverage(members, {}), 2).moonkin, "ready", "a spec on the member counts too")
    local _, lines = RaidTools.buff_tip({buff = RaidTools.BUFF_BY_KEY.bloodpact, have = 0, total = 3, givers = {}}, "group")
    assert(table.concat(lines, "\n"):find("a Warlock with an Imp", 1, true))
end)

test("buffs: the tooltip names the effect, the count, who can give it and the exclusive note", function()
    local wind = {["Windfury Totem"] = true}
    local cover = RaidTools.buff_coverage(buff_members(), {Pria = {}, Shay = wind, Wark = wind, Pala = {}, Dru = {}, Hunt = {}})
    local e = cover.groups[1][1]
    equal(e.buff.key, "windfury")
    local title, lines = RaidTools.buff_tip(e, "group")
    equal(title, "Windfury Totem")
    equal(lines[1], "Extra melee attacks.")
    equal(lines[2], "2/3 have it. From Shay.")
    equal(lines[3], "One totem per element.")
    local _, none = RaidTools.buff_tip(raid_state(cover, "brilliance"), "raid")
    equal(none[2], "0/6 have it. Needs a Mage.")
    equal(none[3], nil)
    local _, empty = RaidTools.buff_tip(raid_state(RaidTools.buff_coverage({}, {}), "valor"), "raid")
    assert(empty[2]:find("^No buff data yet%."), empty[2])
end)

do
    -- The name of the Pull check notice must not touch the Last pull notice: 34 px frame, 3 px gap, 12 px name, 8 px clear.
    local Y = RaidTools.NOTICE_Y
    assert(Y.pull - Y.check >= 34 + 3 + 12 + 8, "the default frames of the two notices overlap in Move frames")
end

local TOTEM_ROSTER = function()
    return {{name = "Lead", rank = 2, class = "WARRIOR", subgroup = 1}, {name = "Assist", rank = 1, class = "PRIEST", subgroup = 1},
        {name = "Zed", rank = 0, class = "SHAMAN", subgroup = 2}, {name = "Cat", rank = 0, class = "MAGE", subgroup = 3}}
end

test("controller: a lead shares the totem plan on the RAID channel, and the shaman reads it", function()
    local lead = make_client("Lead", {roster = TOTEM_ROSTER()})
    local zed = make_client("Zed", {roster = TOTEM_ROSTER()})
    local zed_id = lead.rt.totems:state().groups[1].shamans[1].id
    assert(lead.rt.totems:set(zed_id, "earth", "stoneskin"))
    assert(lead.rt.totems:share())
    for _ = 1, 3 do lead.clock = lead.clock + 1; lead.rt:on_tick() end
    equal(#lead.sent, 1)
    equal(lead.sent[1].prefix, "TigerQMT")
    equal(lead.sent[1].channel, "RAID")
    equal(lead.sent[1].target, nil)
    zed.rt:on_event("CHAT_MSG_ADDON", "TigerQMT", lead.sent[1].body, "RAID", "Lead")
    equal(#zed.rt.totems:mine(), 1)
    assert(zed.msgs[#zed.msgs]:find("Lead shared the totem plan. Your totems: Earth: Stoneskin Totem.", 1, true), zed.msgs[#zed.msgs])
    local zed_msgs = #zed.msgs
    zed.rt:on_event("CHAT_MSG_ADDON", "TigerQMT", lead.sent[1].body, "RAID", "Lead")
    equal(#zed.msgs, zed_msgs, "the same revision never shows twice")
end)

test("controller: totem messages need a lead, the RAID channel and the Raid groups, invites and totems module", function()
    local body = "A1|5|1/1|zed-forever:1000"
    local function realm(c) c.api.GetNormalizedRealmName = function() return "Forever" end return c end
    local zed = realm(make_client("Zed", {roster = TOTEM_ROSTER()}))
    zed.rt:on_event("CHAT_MSG_ADDON", "TigerQMT", body, "RAID", "Cat")
    zed.rt:on_event("CHAT_MSG_ADDON", "TigerQMT", body, "WHISPER", "Lead")
    zed.rt:on_event("CHAT_MSG_ADDON", "TigerQMT", body, "RAID", "Zed")
    equal(#zed.rt.totems:mine(), 0)
    local off = realm(make_client("Zed", {roster = TOTEM_ROSTER(), enabled = {groups = false}}))
    off.rt:on_event("CHAT_MSG_ADDON", "TigerQMT", body, "RAID", "Lead")
    equal(#off.rt.totems:mine(), 0, "the module is off")
    local demo = realm(make_client("Zed", {roster = TOTEM_ROSTER(), demo = true}))
    demo.rt:on_event("CHAT_MSG_ADDON", "TigerQMT", body, "RAID", "Lead")
    equal(#demo.rt.totems:mine(), 0, "the demo takes no message")
    zed.rt:on_event("CHAT_MSG_ADDON", "TigerQMT", body, "RAID", "Assist")
    equal(#zed.rt.totems:mine(), 1, "an assistant")
    -- Leaving the raid ends the plan.
    zed.roster = {}
    zed.api.IsInRaid = function() return false end
    zed.rt:on_event("GROUP_ROSTER_UPDATE")
    equal(zed.rt.totems:state().shared_by, nil)
    zed.api.IsInRaid = function() return true end
    zed.roster = TOTEM_ROSTER()
    zed.rt:on_event("GROUP_ROSTER_UPDATE")
    equal(#zed.rt.totems:mine(), 0, "not back in the next raid")
end)

test("controller: a client that does not know its realm still matches a sender with a realm", function()
    local zed = make_client("Zed", {roster = TOTEM_ROSTER()})
    zed.rt:on_event("CHAT_MSG_ADDON", "TigerQMT", "A1|5|1/1|zed:1000", "RAID", "Assist-Forever")
    equal(#zed.rt.totems:mine(), 1)
end)

test("controller: a raider cannot share, and a chat lockdown holds the totem plan", function()
    local cat = make_client("Cat", {roster = TOTEM_ROSTER()})
    equal((cat.rt.totems:share()), false)
    local lead = make_client("Lead", {roster = TOTEM_ROSTER(), lockdown = true})
    assert(lead.rt.totems:set(lead.rt.totems:state().groups[1].shamans[1].id, "air", "windfury"))
    assert(lead.rt.totems:share())
    for _ = 1, 3 do lead.clock = lead.clock + 1; lead.rt:on_tick() end
    equal(#lead.sent, 0)
    lead.opts.lockdown = false
    lead.clock = lead.clock + 1
    lead.rt:on_tick()
    equal(#lead.sent, 1)
end)

-- The demo totems: a second controller over the demo raid. Nothing reaches the game, and the live one waits.
local function demo_rows(controller)
    local out = {}
    for _, group in ipairs(controller:state().groups) do
        for _, shaman in ipairs(group.shamans) do out[#out + 1] = "G" .. group.subgroup .. " " .. shaman.name end
    end
    return table.concat(out, ", ")
end
local function demo_ticks(c, n)
    for _ = 1, n or 3 do c.clock = c.clock + 1; c.rt:on_tick() end
end
local function demo_id(c, name)
    for _, group in ipairs(c.rt:active_totems():state().groups) do
        for _, shaman in ipairs(group.shamans) do if shaman.name == name then return shaman.id end end
    end
end

test("demo totems: the lead sees the sample plan and edits, shares, clears and shares again on this PC", function()
    local c = make_client("Lead", {roster = TOTEM_ROSTER(), demo = true})
    local demo = c.rt:active_totems()
    assert(demo ~= c.rt.totems, "the demo has its own controller")
    equal(demo_rows(demo), "G2 Pine Marsh, G4 Brook Hale, G4 Cove Ember")
    local state = demo:state()
    equal(state.can_edit, true)
    equal(state.shared_by, "Blair Oak", "the sample plan came from an assistant")
    equal(state.dirty, false)
    local picks = state.groups[2].shamans[1].picks
    local Totems = dofile("addon/TigerQuartermaster/Totems.lua")
    equal(Totems.totem("earth", picks.earth).name, "Stoneskin Totem")
    equal(Totems.totem("fire", picks.fire).name, "Searing Totem")
    equal(Totems.totem("water", picks.water).name, "Healing Stream Totem")
    equal(Totems.totem("air", picks.air).name, "Grace of Air Totem")
    -- A change shows as unshared, and Share loops back: the plan is now the shared plan of the lead, and no message is sent.
    local cove = demo_id(c, "Cove Ember")
    assert(demo:set(cove, "water", "poisoncleansing"))
    equal(demo:state().dirty, true)
    assert(demo:share())
    equal(demo:state().sending, true)
    demo_ticks(c)
    state = demo:state()
    equal(state.sending, false)
    equal(state.shared_by, "Alder Stone")
    equal(state.dirty, false)
    equal(#c.sent, 0, "the demo sends nothing to the game")
    equal(c.rt.totems:state().shared_by, nil, "the live controller saw nothing")
    -- Clear one cell, then everything, and share the empty plan.
    assert(demo:clear(cove, "water"))
    assert(demo:clear_all())
    equal(demo:state().dirty, true)
    assert(demo:share())
    demo_ticks(c)
    equal(demo:state().dirty, false)
    equal(next(demo:state().groups[1].shamans[1].shared), nil, "the shared plan is empty")
    -- Load shared brings back the shared plan after an edit. Sharing again works.
    assert(demo:set(cove, "air", "windwall"))
    assert(demo:load_shared())
    equal(demo:state().dirty, false)
    assert(demo:set(cove, "air", "windwall"))
    assert(demo:share())
    demo_ticks(c)
    equal(demo:state().shared_by, "Alder Stone")
    equal(#c.sent, 0)
end)

test("demo totems: a move of a shaman in the demo raid moves the row, and the plan stays", function()
    local c = make_client("Lead", {roster = TOTEM_ROSTER(), demo = true})
    local demo = c.rt:active_totems()
    local pine, cove
    for _, m in ipairs(c.rt.demo_groups) do
        if m.name == "Pine Marsh" then pine = m elseif m.name == "Cove Ember" then cove = m end
    end
    assert(pine and cove and pine.subgroup == 2 and cove.subgroup == 4)
    pine.subgroup, cove.subgroup = cove.subgroup, pine.subgroup
    equal(demo_rows(demo), "G2 Cove Ember, G4 Brook Hale, G4 Pine Marsh")
    equal(demo:state().groups[1].shamans[1].picks.fire, "flametongue", "Cove Ember keeps the totems")
    equal(demo:state().dirty, false, "a move is not a change of the plan")
end)

test("demo totems: /qm demo raider is the shaman Pine Marsh, who reads the shared plan and cannot edit", function()
    local c = make_client("Bee", {roster = ROSTER, demo = true, demo_kind = "raider"})
    local demo = c.rt:active_totems()
    local state = demo:state()
    equal(state.can_edit, false)
    equal(demo_rows(demo), "G2 Pine Marsh, G4 Brook Hale, G4 Cove Ember")
    equal(state.shared_by, "Blair Oak")
    local mine = demo:mine()
    equal(#mine, 3)
    equal(mine[1].name, "Strength of Earth Totem")
    equal(mine[2].name, "Mana Spring Totem")
    equal(mine[3].name, "Windfury Totem")
    local ok, why = demo:set(demo_id(c, "Pine Marsh"), "fire", "searing")
    equal(ok, false)
    equal(why, "Only the raid lead and assistants can set totems.")
    equal((demo:share()), false)
    -- A change of the demo kind starts a fresh controller.
    c.opts.demo_kind = nil
    assert(c.rt:active_totems() ~= demo)
    equal(c.rt:active_totems():state().can_edit, true)
end)

test("demo totems: the live plan and a waiting live share stay apart from the demo", function()
    local c = make_client("Lead", {roster = TOTEM_ROSTER()})
    local live = c.rt:active_totems()
    assert(live == c.rt.totems, "outside the demo the live controller is the one")
    assert(live:set(live:state().groups[1].shamans[1].id, "earth", "stoneskin"))
    assert(live:share())
    -- The demo starts while the live share waits. The live controller does not tick, and nothing is sent.
    c.opts.demo = true
    demo_ticks(c, 5)
    equal(#c.sent, 0, "a demo sends nothing, and a live part waits")
    equal(live:state().sending, true)
    local demo = c.rt:active_totems()
    assert(demo ~= live)
    assert(demo:set(demo_id(c, "Pine Marsh"), "fire", "magma"))
    assert(demo:share())
    -- The demo ends with a share on the way: the sample plan, the share and the moved players are gone.
    local pine
    for _, m in ipairs(c.rt.demo_groups) do if m.name == "Pine Marsh" then pine = m end end
    pine.subgroup = 3
    c.opts.demo = nil
    c.rt:reset_demo()
    assert(c.rt:active_totems() == live)
    demo_ticks(c)
    equal(#c.sent, 1, "the live share goes on after the demo, and only that one")
    assert(c.sent[1].body:find("^A1|"), c.sent[1].body)
    assert(not c.sent[1].body:find("pine", 1, true), "no demo name on the wire")
    c.opts.demo = true
    local again = c.rt:active_totems()
    assert(again ~= demo, "a new demo starts with a new controller")
    equal(again:state().sending, false, "the share of the first demo did not come back")
    equal(again:state().groups[1].shamans[1].subgroup, 2, "Pine Marsh is in the group of the sample again")
    demo_ticks(c)
    equal(#c.sent, 1)
end)

test("demo totems: the module off, and a message of the game, leave the demo plan alone", function()
    local c = make_client("Lead", {roster = TOTEM_ROSTER(), demo = true, enabled = {groups = false}})
    equal(c.rt:active_totems(), nil, "the Raid groups, invites and totems module is off")
    c.enabled.groups = nil
    local demo = c.rt:active_totems()
    local before = demo:state().shared_by
    c.rt:on_event("CHAT_MSG_ADDON", "TigerQMT", "A1|9|1/1|zed:1000", "RAID", "Assist")
    equal(demo:state().shared_by, before, "the demo takes no message of the game")
    equal(#c.rt.totems:mine(), 0)
end)

test("groups module label names Raid groups, invites and totems for Settings and Addon check", function()
    local Store = assert(dofile("addon/TigerQuartermaster/Store.lua"))
    local groups_module
    for _, m in ipairs(Store.MODULES) do
        if m.name == "groups" then groups_module = m break end
    end
    assert(groups_module, "groups module exists")
    equal(groups_module.label, "Raid groups, invites and totems")
    local short = (groups_module.label:match("^[^%(]+") or groups_module.label):gsub("%s+$", "")
    equal(short, "Raid groups, invites and totems")
    local lead = make_client("Lead", {
        roster = TOTEM_ROSTER(),
        module_label = function(name)
            for _, m in ipairs(Store.MODULES) do
                if m.name == name then return (m.label:match("^[^%(]+") or m.label):gsub("%s+$", "") end
            end
            return name
        end,
    })
    lead.rt.actions.run_addons()
    local nonce = assert(lead.rt.addons and lead.rt.addons.nonce)
    lead.rt:on_addon_message(RaidTools.encode_addon_answer(nonce, "0.14.16", 0, {"groups"}), "WHISPER", "Zed")
    equal(lead.rt.addons.by_name.Zed.off_text, "Raid groups, invites and totems")
end)

test("cards: rows have two columns and one font, and every empty state is muted", function()
    local lines = {{phase = "Phase 1", text = "Alder tanks"}, {when = "0:20", ability = "Shield Wall", player = "Alder"}}
    local card = RaidTools.overview_cards({view = "tank", item = {boss = "B"}, tanks = {}, lines = lines, now = 1, pulls = {}})[1]
    assert(not card.summary, "a list has no large first line")
    for i, line in ipairs(card.lines) do
        assert(type(line) == "table" and line.left and line.right ~= nil, "row " .. i .. " has a label and a value")
    end
    equal(card.lines[2].right, "Alder  Shield Wall", "a cooldown of a role names its player")
    assert(RaidTools.CARD_LEFT_W == 112 and RaidTools.CARD_VALUE_X == 120)
    equal(RaidTools.card_height(card), 28 + 20 * 2 + 10, "a row is as high as a line")
    local cards = {card, {key = "x", lines = {"a"}, actions = {}}}
    RaidTools.layout_cards(cards, 396)
    equal(#cards[1].lines, 2, "rows stay when the cards fit")
    local boss = RaidTools.overview_cards({view = "raid", lead = true, in_raid = true, now = 1, pulls = {}, has_strategies = true})[1]
    equal(boss.lines[1], "No boss selected."); equal(boss.lines[2], "|cffb8b4abChoose a boss to show its strategy to the raid.|r", "the fact is bright and the help is muted")
    local none = RaidTools.overview_cards({view = "raid", lead = true, in_raid = true, now = 1, pulls = {}})[3]
    equal(none.lines[1], "|cffb8b4abThe recap starts by itself at the first boss pull.|r")
    local item = {boss = "B", phases = {}, cooldowns = {}}
    local shown = RaidTools.overview_cards({view = "raid", lead = true, in_raid = true, now = 1, pulls = {}, item = item, has_strategies = true})[1]
    equal(shown.summary, true, "a boss gives a status line")
end)

test("cards: the Me view with shared totems ends on the page", function()
    local lines = {}
    for i = 1, 8 do lines[i] = {phase = "Phase 1", text = "line " .. i} end
    local fix = {}
    for i = 1, 9 do fix[i] = {ok = false, label = "Need " .. i, value = "0"} end
    local input = {view = "me", item = {boss = "B"}, lines = lines, now = 1, pulls = {}, gear_problems = 9,
        mine = RaidTools.my_readiness({fix = 9, lines = fix}, {fix = 9, look = 0})}
    local _, plain = RaidTools.overview_cards(input)
    equal(plain.gear.tiles, 6)
    input.below = 90
    local _, parts = RaidTools.overview_cards(input)
    equal(parts.gear.tiles, 4)
    assert(parts.below + 82 <= 584, "the totems card ends at " .. parts.below + 82)
end)

test("cards: the healer view lists the other players with a cooldown in two columns", function()
    local h = {rows = {{name = "H", pct = 50, state = "ok", cds = {}}}, alive = 1, avg = 50,
        helpers = {{name = "Fern", state = "ok", cds = {{key = "rebirth", state = "ready", text = ""}}}, {name = "Moss", state = "ok", cds = {{key = "innervate", state = "cooldown", text = "5:00"}}}}}
    local groups = RaidTools.role_people({view = "healer", healers = h, in_raid = true})
    equal(groups[2].title, "Cooldowns"); equal(groups[2].cols, 2); equal(#groups[2].rows, 2)
    equal(groups[2].rows[1].mark, "", "a helper has no healer icon")
    local P = RaidTools.PEOPLE
    equal(RaidTools.people_height(groups), 2 * (P.HEAD + P.ROW + 8), "two helpers share one row")
    h.helpers = {}
    equal(#RaidTools.role_people({view = "healer", healers = h, in_raid = true}), 1)
    local away = RaidTools.role_people({view = "healer", healers = {rows = {{name = "Off", state = "offline"}, {name = "Dd", state = "dead"}}, alive = 0}, in_raid = true})[1]
    equal(away.right, "No healer is alive")
    for i, word in ipairs({"Offline", "Dead"}) do
        equal(away.rows[i].away, word); equal(away.rows[i].pct, nil, "no bar for a healer who is away")
        assert(away.rows[i].name:find("|cffb8b4ab", 1, true), "a muted name")
    end
end)

test("addon check: row status flags old version, old strategy copy, missing strategy, or module off", function()
    local no_ans_wait = RaidTools.addon_row_status({name = "A"}, "0.10.0", true)
    equal(no_ans_wait.icon, "waiting"); equal(no_ans_wait.rank, 0)
    local no_ans_done = RaidTools.addon_row_status({name = "A"}, "0.10.0", false)
    equal(no_ans_done.icon, "none"); equal(no_ans_done.rank, 0)
    local old_ver = RaidTools.addon_row_status({name = "B", version = "0.9.4", strategy = "up to date", off_text = ""}, "0.10.0", false)
    equal(old_ver.icon, "look"); equal(old_ver.old, true); equal(old_ver.rank, 1); equal(old_ver.strategy_text, "up to date")
    local old_copy = RaidTools.addon_row_status({name = "C", version = "0.10.0", strategy = "old copy", off_text = ""}, "0.10.0", false)
    equal(old_copy.icon, "look"); equal(old_copy.old, false); equal(old_copy.rank, 2); equal(old_copy.strategy_text, "|cfff4c56aold copy|r")
    local mod_off = RaidTools.addon_row_status({name = "D", version = "0.10.0", strategy = "up to date", off_text = "Raid timers"}, "0.10.0", false)
    equal(mod_off.icon, "look"); equal(mod_off.rank, 2)
    local missing = RaidTools.addon_row_status({name = "E", version = "0.10.0", strategy = "missing", off_text = ""}, "0.10.0", false)
    equal(missing.icon, "look"); equal(missing.strategy_text, "|cffff9a8cmissing|r")
    local good = RaidTools.addon_row_status({name = "F", version = "0.10.0", strategy = "up to date", off_text = ""}, "0.10.0", false)
    equal(good.icon, "ready"); equal(good.rank, 3); equal(good.strategy_text, "up to date")
    local base = RaidTools.addon_row_status({name = "G", version = "0.10.0", strategy = "--", off_text = ""}, "0.10.0", false)
    equal(base.icon, "ready"); equal(base.strategy_text, "")
end)

test("buffs: raid buffs sort missing first, then ready, then up, and count missing", function()
    local auras = {Pria = {["Prayer of Fortitude"] = true}, Shay = {}, Wark = {}, Pala = {}, Dru = {}, Hunt = {}}
    local cover = RaidTools.buff_coverage(buff_members(), auras)
    equal(cover.missing, 1, "only Arcane Brilliance has no online giver")
    equal(cover.raid[1].buff.key, "brilliance", "missing buff sorts first")
    equal(cover.raid[1].state, "none")
    equal(cover.raid[#cover.raid].buff.key, "fortitude", "active buff sorts after missing and ready")
    equal(cover.raid[#cover.raid].state, "up")
    local members = buff_members()
    members[7].online = true
    local full = RaidTools.buff_coverage(members, auras)
    equal(full.missing, 0, "all classes online means 0 missing")
end)

test("gear flags: urgency sorts broken, then lowest durability, then empty slot, then enchant", function()
    local rows = {
        {slot = 5, item_id = 10, enchant_id = 0, durability = 100},
        {slot = 13},
        {slot = 7, item_id = 11, enchant_id = 100, durability = 38},
        {slot = 8, item_id = 12, enchant_id = 100, durability = 22},
        {slot = 16, item_id = 13, enchant_id = 100, durability = 0},
    }
    local summary = RaidTools.gear_flags(rows)
    assert(summary.lines[1].text:find("broken", 1, true), summary.lines[1].text)
    assert(summary.lines[2].text:find("22%", 1, true), summary.lines[2].text)
    assert(summary.lines[3].text:find("38%", 1, true), summary.lines[3].text)
    assert(summary.lines[4].text:find("slot is empty", 1, true), summary.lines[4].text)
    assert(summary.lines[5].text:find("Chest: no enchant", 1, true), summary.lines[5].text)
end)

test("boss stats: a boss with only kills has no best wipe percent", function()
    local stats = RaidTools.boss_stats({
        {boss = "Bandalar", number = 1, result = "kill", duration = 210, boss_pct = 0},
        {boss = "Deepscar", number = 2, result = "wipe", duration = 90, boss_pct = 44},
    })
    equal(stats[1].boss, "Bandalar"); equal(stats[1].kills, 1); equal(stats[1].best_pct, nil)
    equal(stats[2].boss, "Deepscar"); equal(stats[2].best_pct, 44)
end)


local function full_pull()
    return {id = 7, number = 7, boss = "Bandalar", result = "wipe", duration = 252, boss_pct = 31, clock = "21:48",
        deaths = {{name = "Zed", secs = 48, role = "dps"}, {name = "Cat", secs = 120}, {name = "Bee", secs = 124}, {name = "Dog", secs = 127}, {name = "Elk", secs = 129}},
        first_death = {name = "Zed", secs = 48, role = "dps"}, phases = {{n = 2, secs = 72}, {n = 3, secs = 140}},
        aggro = {{secs = 45, name = "Zed"}, {secs = 118, name = "Cat"}},
        mana = {{label = "End", secs = 252, avg = 24, healers = {{name = "Fern", pct = 30}, {name = "Pine", pct = 18}}}},
        cds = {ready = {bres = 2, def = 3, util = 1}, total = 6, used = {{name = "Fern", ability = "Rebirth", group = "bres"}}},
        check = {ready = 20, fix = 3, none = 2}, enrage = 600}
end

test("pull signals: a full pull gives the first four facts in a fixed order", function()
    local lines = RaidTools.pull_signals(full_pull(), {})
    equal(#lines, 4, "never more than four")
    equal(lines[1], "First death: Zed, dps at 0:48.")
    equal(lines[2], "4 deaths in 10 s, from 2:00.")
    equal(lines[3], "Boss went to a non-tank 2 times. First: Zed at 0:45.")
    equal(lines[4], "Healer mana at the end: 24%.")
end)

test("pull signals: each fact shows alone, with no names in the pull check line", function()
    local base = {boss = "B", number = 1, result = "wipe", duration = 100, deaths = {}}
    local function only(extra)
        local p = {}
        for k, v in pairs(base) do p[k] = v end
        for k, v in pairs(extra) do p[k] = v end
        return RaidTools.pull_signals(p, {})
    end
    equal(#only({}), 0, "no data gives no line")
    equal(only({first_death = {name = "Zed", secs = 48, role = "tank"}, phases = {{n = 2, secs = 30}}})[1], "First death: Zed, tank at 0:48.")
    equal(only({first_death = {name = "Old", secs = 5}})[1], "First death: Old at 0:05.", "an old pull has no role and no phase")
    equal(#only({deaths = {{name = "A", secs = 10}, {name = "B", secs = 15}, {name = "C", secs = 25}, {name = "D", secs = 30}}}), 1, "only the first death: three in 10 s are not a cluster")
    equal(only({deaths = {{name = "A", secs = 10}, {name = "B", secs = 12}, {name = "C", secs = 15}, {name = "D", secs = 20}}})[2], "4 deaths in 10 s, from 0:10.")
    equal(only({deaths = {{name = "A", secs = 10}, {name = "B", secs = 12}, {name = "C", secs = 15}, {name = "D", secs = 21}}})[2], nil, "the 10 s window is closed at 10 s")
    equal(only({aggro = {{secs = 9, name = "Cat"}}})[1], "Boss went to a non-tank 1 time. First: Cat at 0:09.")
    equal(only({mana = {{label = "End", secs = 9, avg = 29, healers = {{name = "H", pct = 29}}}}})[1], "Healer mana at the end: 29%.")
    equal(#only({mana = {{label = "End", secs = 9, avg = 30, healers = {{name = "H", pct = 30}}}}}), 0, "30% is not below the low mark")
    equal(only({mana = {{label = "End", secs = 9, avg = 60, healers = {{name = "H1", pct = 90}, {name = "H2", pct = 12}}}}})[1], "Healer mana at the end: H2 12%.")
    equal(only({cds = {ready = {bres = 2, def = 3, util = 0}, used = {{group = "bres"}, {group = "def"}}}})[1], "Ready but not used: Battle res 1, Defensives 2.")
    equal(#only({cds = {ready = {bres = 1}, used = {{group = "bres"}}}}), 0, "all used")
    equal(only({check = {ready = 20, fix = 3, none = 2}})[1], "Pull check before the pull: 3 not ready, 2 no answer.")
    equal(#only({check = {ready = 25, fix = 0, none = 0}}), 0)
    equal(only({enrage = 600})[1], "Enrage 10:00, 8:20 left at the wipe.")
end)

test("pull signals: a kill shows the kill time against the best kill, and not the unused cooldowns", function()
    local best = {boss = "B", number = 1, result = "kill", duration = 240}
    local kill = {boss = "B", number = 2, result = "kill", duration = 252, deaths = {}, cds = {ready = {bres = 2}, used = {}}}
    local lines = RaidTools.pull_signals(kill, {best, kill})
    equal(#lines, 1)
    equal(lines[1], "0:12 slower than the best kill.")
    equal(RaidTools.pull_signals({boss = "B", number = 1, result = "kill", duration = 90, first_kill = true, deaths = {}}, {})[1], "First kill of this boss.")
    equal(RaidTools.pull_signals({boss = "B", number = 3, result = "kill", duration = 200, kill_diff = -8, deaths = {}}, {})[1], "0:08 faster than the previous best.")
end)

test("overview card: the last pull shows the top two signals", function()
    local p = full_pull()
    local card = RaidTools.overview_cards({view = "raid", lead = true, in_raid = true, now = 1, pulls = {p}, counts = {total = 1}})[3]
    equal(card.lines[2], "First death: Zed, dps at 0:48.")
    equal(card.lines[3], "4 deaths in 10 s, from 2:00.")
    assert(line_of(card.lines[4]):find("Pulls|r |cffe8e6e11|r", 1, true), line_of(card.lines[4]))
    local old = {number = 1, boss = "B", result = "wipe", duration = 10, date = "2026-12-05"}
    local today = RaidTools.overview_cards({view = "raid", lead = true, in_raid = true, now = 1, pulls = {old, p}, today = "2026-12-07", counts = {total = 1}})[3]
    assert(line_of(today.lines[#today.lines]):find("Pulls|r |cffe8e6e10|r", 1, true), line_of(today.lines[#today.lines]))
end)

test("recap list: pulls group by date, newest first, with a header for each day", function()
    local pulls = {
        {id = 1, number = 1, boss = "A", result = "wipe", date = "2026-12-05", date_label = "Sat Dec 05"},
        {id = 2, number = 2, boss = "A", result = "kill", date = "2026-12-05", date_label = "Sat Dec 05"},
        {id = 3, number = 3, boss = "B", result = "wipe"},
        {id = 4, number = 4, boss = "B", result = "wipe", date = "2026-12-07", date_label = "Mon Dec 07"},
        {id = 5, number = 5, boss = "B", result = "kill", date = "2026-12-07", date_label = "Mon Dec 07"},
    }
    local items = RaidTools.pull_items(pulls, "all", "all", "2026-12-07")
    local function shape(list)
        local out = {}
        for _, item in ipairs(list) do out[#out + 1] = item.kind == "header" and ("H:" .. item.text) or ("P" .. item.pull.number) end
        return table.concat(out, ",")
    end
    equal(shape(items), "H:Tonight,P5,P4,H:Earlier,P3,H:Sat Dec 05,P2,P1")
    equal(items[1].h, 16, "a header is 16 px")
    equal(items[2].h, 43, "a pull row is 40 px and 3 px of space")
    equal(shape(RaidTools.pull_items(pulls, "all", "tonight", "2026-12-07")), "H:Tonight,P5,P4")
    equal(shape(RaidTools.pull_items(pulls, "wipe", "all", "2026-12-07")), "H:Tonight,P4,H:Earlier,P3,H:Sat Dec 05,P1")
    equal(shape(RaidTools.pull_items(pulls, "kill", "tonight", "2026-12-07")), "H:Tonight,P5")
    equal(shape(RaidTools.pull_items(pulls, "all", "all", "2026-12-07", "A")), "H:Sat Dec 05,P2,P1", "boss filter keeps only that boss")
    equal(shape(RaidTools.pull_items(pulls, "all", "tonight", nil)):find("P1", 1, true) ~= nil, true, "no date from the client: Tonight shows all")
    equal(shape(RaidTools.pull_items({}, "all", "tonight", "2026-12-07")), "")
end)

test("recap list: the window keeps the last rows in the box and the scroll stays inside", function()
    local items = RaidTools.pull_items({
        {id = 1, number = 1, boss = "A", result = "wipe", date = "2026-12-05"}, {id = 2, number = 2, boss = "A", result = "wipe", date = "2026-12-05"},
        {id = 3, number = 3, boss = "A", result = "wipe", date = "2026-12-07"}, {id = 4, number = 4, boss = "A", result = "wipe", date = "2026-12-07"}}, "all", "all", "2026-12-07")
    equal(#items, 6)
    local scroll, last = RaidTools.list_window(items, 0, 100)
    equal(scroll, 0); equal(last, 2, "a header (16) and a row (43) fit; a second row (43) does not")
    scroll, last = RaidTools.list_window(items, 99, 100)
    equal(last, 6, "scrolled to the end, the last item shows")
    equal(scroll, 4, "the last two rows fit (86 px); the header above them does not (102 px)")
end)

test("recap list: row text, result words and the progress bar", function()
    local wipe = RaidTools.pull_row_parts({number = 3, boss = "A", result = "wipe", boss_pct = 31, deaths = {{}, {}, {}}, clock = "21:48"})
    equal(wipe.word, "Wipe 31%"); equal(wipe.deaths, "3 deaths"); equal(wipe.clock, "21:48"); equal(wipe.tone, "wipe")
    equal(wipe.progress, 0.69)
    local kill = RaidTools.pull_row_parts({number = 4, boss = "A", result = "kill", deaths = {{}}, clock = "21:55"})
    equal(kill.word, "Kill"); equal(kill.deaths, "1 death"); equal(kill.progress, 1)
    local live = RaidTools.pull_row_parts({number = 5, boss = "A", result = "live", deaths = {}, clock = "22:01"}, 84)
    equal(live.word, "Live 1:24"); equal(live.deaths, "no deaths"); equal(live.progress, nil); equal(live.tone, "live")
    equal(RaidTools.pull_row_parts({number = 6, boss = "A", result = "wipe", deaths = {}}).word, "Wipe", "an old wipe has no percent")
end)

test("recap detail: the header has the title, the result word and one meta line", function()
    local old = {id = 1, number = 4, boss = "Bandalar", result = "wipe", boss_pct = 12}
    local p = full_pull()
    local head = RaidTools.detail_head(p, {old, p})
    equal(head.title, "Bandalar"); equal(head.pull, "Pull 7"); equal(head.word, "Wipe 31%"); equal(head.tone, "wipe")
    assert(head.meta:find("4:12", 1, true) and head.meta:find("5 deaths", 1, true)
        and head.meta:find("best 12% (#4)", 1, true), head.meta)
    equal(head.started, "started 21:48")
    assert(not head.meta:find("started", 1, true), head.meta)
    local best = RaidTools.detail_head({id = 8, number = 8, boss = "Bandalar", result = "wipe", boss_pct = 5, duration = 30, deaths = {}, clock = "22:00"}, {old})
    assert(best.meta:find("new best", 1, true) and best.meta:find("no deaths", 1, true), best.meta)
    local live = RaidTools.detail_head({id = 9, number = 9, boss = "Bandalar", result = "live", deaths = {}, clock = "22:10"}, {}, 84)
    equal(live.word, "Live 1:24"); assert(live.meta:find("1:24", 1, true), live.meta)
end)

test("recap detail: the scroll body starts with the verdict, then Early deaths and Breakdown", function()
    local p = full_pull()
    local body = RaidTools.recap_lines(p, {p}, {view = "raid"})
    local text = flat(body)
    assert(text[1]:find("Zed", 1, true), "verdict names first death: " .. tostring(text[1]))
    local all = table.concat(text, "\n")
    assert(all:find("Early deaths", 1, true) and all:find("Breakdown", 1, true), "the v11 sections follow")
    assert(not all:find("NOT READY", 1, true), "Not ready is removed from Recap")
    assert(not all:find("Pull 7", 1, true), "the title is in the pinned header, not in the body")
    assert(all:find("Enrage 10:00, 5:48 left at the wipe", 1, true), "the enrage line stays in the panel")
    local plain = RaidTools.recap_lines({boss = "B", number = 1, result = "wipe", deaths = {}}, {}, {view = "raid"})
    assert(plain[1]:find("Wipe with no deaths", 1, true), tostring(plain[1]))
end)

test("recap detail: time strip marks are inside the strip, capped, and carry early death roles", function()
    local marks = RaidTools.strip_marks(full_pull(), 252)
    equal(#marks.deaths, 5); equal(marks.phases, nil); equal(#marks.bres, 0)
    local max_x = RaidTools.STRIP_W - 2
    equal(marks.deaths[1], math.floor(48 / 252 * max_x))
    for _, x in ipairs(marks.deaths) do assert(x >= 0 and x <= max_x) end
    local many = {deaths = {}, bres = {}, phases = {}}
    for i = 1, 60 do many.deaths[i] = {secs = i}; many.bres[i] = {secs = i}; many.phases[i] = {n = i, secs = i} end
    local capped = RaidTools.strip_marks(many, 10)
    equal(#capped.deaths, 40); equal(#capped.bres, 12); equal(capped.phases, nil)
    for _, x in ipairs(capped.deaths) do assert(x <= max_x, "a death after the duration still lands inside") end
end)

test("bosses tab: a boss has one mark for each pull, oldest first", function()
    local stats = RaidTools.boss_stats({{number = 1, boss = "A", result = "wipe", boss_pct = 80}, {number = 2, boss = "B", result = "wipe"},
        {number = 3, boss = "A", result = "kill", duration = 60}})
    equal(table.concat(stats[1].results, ","), "wipe,kill"); equal(table.concat(stats[2].results, ","), "wipe")
end)

test("pull check: the problems of a player are one line, icons for buffs and consumables and words for the rest", function()
    local rules = {buffs = {"Mark of the Wild"}, consumables = {"Flask"}}
    local function icon(_, name) return name == "Flask" and "F" or nil end
    local line = RaidTools.problem_line({answer = "Not ready", text = "Mark of the Wild\nFlask\nDurability 42%"}, rules, icon)
    assert(line:find("^|TF:16:16"), "icons are first: " .. line)
    assert(line:find("Not ready   Mark of the Wild   |TInterface\\AddOns\\TigerQuartermaster\\Media\\blacksmithing:", 1, true),
        "a rule with no icon keeps its name: " .. line)
    equal(RaidTools.problem_line({answer = "Ready", text = "No food"}, rules, icon), "No food")
end)

test("pull check: the Problems view draws low durability as an anvil, and the words stay in the text and the tooltip", function()
    local rules = {base = true, durability = 80, buffs = {}, consumables = {}, resistances = {}}
    local row = RaidTools.judge(rules, RaidTools.decode_answer("C1|a|0042|0|42|-|-|-"))
    row.name, row.state = "Bee", "fix"
    local entry = RaidTools.problem_list({rows = {row}, rules = rules, ends = 10}, 11).rows[1]
    equal(RaidTools.problem_line(entry, rules, nil, -3),
        "|TInterface\\AddOns\\TigerQuartermaster\\Media\\blacksmithing:14:14:0:-3:64:64:0:64:0:64:255:154:140|t 42%")
    equal(RaidTools.popup_problem_text("Durability 42%\nNo weapon buff", -3),
        "|TInterface\\AddOns\\TigerQuartermaster\\Media\\blacksmithing:14:14:0:-3:64:64:0:64:0:64:255:154:140|t 42%\nNo weapon buff")
    equal(entry.text, "Durability 42%")
    local tip = {}
    for _, line in ipairs(select(2, RaidTools.row_tip(row))) do tip[#tip + 1] = line.text end
    assert(table.concat(tip, "\n"):find("Durability 42%: needs 80%", 1, true), table.concat(tip, "\n"))
end)

test("last pull notice: text for a wipe, a kill and a pull with no deaths", function()
    equal(RaidTools.pull_notice_text({result = "wipe", duration = 252, boss_pct = 31, first_death = {name = "Zed", secs = 48}, deaths = {{}}}),
        "Wipe 4:12 at 31%. First death 0:48. Click for the recap.")
    equal(RaidTools.pull_notice_text({result = "kill", duration = 252, deaths = {}}), "Kill 4:12. No deaths. Click for the recap.")
    equal(RaidTools.pull_notice_text({result = "wipe", duration = 63, deaths = {{name = "Cat", secs = 21}}}), "Wipe 1:03. First death 0:21. Click for the recap.")
end)

test("pull check window: show all problems and count ready players separately", function()
    local rows = {}
    for i = 1, 5 do rows[#rows + 1] = {name = "R" .. i, state = "ready"} end
    for i = 1, 3 do rows[#rows + 1] = {name = "F" .. i, state = "fix", missing = {"Food"}} end
    rows[#rows + 1] = {name = "N1", state = "none"}
    local list = RaidTools.problem_list({rows = rows, ends = 1}, 2)
    equal(#list.rows, 4); equal(list.passed, 5); equal(list.failed, 3); equal(list.waiting, 1)
    for _, r in ipairs(list.rows) do assert(r.data.state ~= "ready") end
    local many = {}
    for i = 1, 20 do
        many[i] = i % 2 == 0 and {name = "F" .. i, state = "fix", missing = {"Food"}} or {name = "N" .. i, state = "none"}
    end
    for i = 1, 3 do many[#many + 1] = {name = "R" .. i, state = "ready"} end
    list = RaidTools.problem_list({rows = many, ends = 1}, 2)
    equal(#list.rows, 20); equal(list.failed, 10); equal(list.waiting, 10); equal(list.passed, 3)
    equal(list.note, "")
end)
test("pull check is old when a pull ended after it started", function()
    equal(RaidTools.check_is_old(nil, 100), false)
    equal(RaidTools.check_is_old({started = 100}, nil), false, "no pull yet")
    equal(RaidTools.check_is_old({started = 100}, 90), false, "the check came after the pull")
    equal(RaidTools.check_is_old({started = 100}, 130), true)
    local card = RaidTools.overview_cards({view = "raid", lead = true, in_raid = true, now = 200, pulls = {}, counts = {total = 3},
        check = {rows = {{state = "ready", name = "A"}}, ends = 105, started = 100, clock = "21:00"}, old_result = true})[2]
    local seen
    for _, line in ipairs(card.lines) do if line == RaidTools.OLD_RESULT_TEXT then seen = true end end
    equal(seen, true, "the readiness card shows the amber line")
    equal(RaidTools.OLD_RESULT_TEXT, "|cfff4c56aThis result is out of date. Run the pull check again.|r")
end)

test("controller: a death saves the role, a cooldown saves its time, and the pull saves its date", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR", role = "MAINTANK"}, {name = "Assist", rank = 1, class = "PRIEST"},
        {name = "Bee", rank = 0, class = "DRUID"}, {name = "Cat", rank = 0, class = "MAGE"}}
    local lead = recap_client("Lead", {roster = roster, date = "2026-12-07"})
    lead.units.raid2 = {role = "HEALER"}
    lead.rt:on_message("K2|rebirth.0", "RAID", "Bee")
    start(lead)
    lead.clock = lead.clock + 20
    lead.units.raid2 = {role = "HEALER", dead = true}
    lead.rt:on_tick()
    lead.clock = lead.clock + 15
    lead.rt:on_message("K1|rebirth|1800|Cat", "RAID", "Bee")
    lead.rt:on_event("PLAYER_DEAD")
    local live = lead.rt.live_pull
    equal(live.date, "2026-12-07"); equal(live.date_label, "Mon Dec 07")
    equal(live.deaths[1].name, "Assist"); equal(live.deaths[1].role, "healer")
    equal(live.first_death.role, "healer")
    equal(live.deaths[2].name, "Lead"); equal(live.deaths[2].role, "tank", "the own death saves the own role")
    equal(live.cds.used[1].secs, 35, "the time of the cooldown in the pull")
    finish(lead, false)
    equal(pulls_of(lead)[1].deaths[1].role, "healer")
    local plain = recap_client("Lead")
    start(plain)
    equal(plain.rt.live_pull.date, nil, "a client with no date call saves no date")
    finish(plain, false)
end)

test("controller: a pull check from the last 10 minutes saves its counts, and no names", function()
    local lead = recap_client("Lead")
    lead.rt.actions.run_check()
    lead.clock = lead.clock + 30
    start(lead)
    local saved = lead.rt.live_pull.check
    equal(saved ~= nil, true)
    equal(saved.ready + saved.fix, 1, "the lead answers at once")
    equal(saved.none, 3, "the others have not answered")
    local count = 0
    for k in pairs(saved) do count = count + 1; assert(type(saved[k]) == "number", "counts only: " .. k) end
    equal(count, 3)
    finish(lead, false)
    local late = recap_client("Lead")
    late.rt.actions.run_check()
    late.clock = late.clock + 601
    start(late)
    equal(late.rt.live_pull.check, nil, "a check older than 10 minutes is not saved")
    finish(late, false)
    local none = recap_client("Lead")
    start(none)
    equal(none.rt.live_pull.check, nil, "no check, no counts")
    finish(none, false)
end)

local function pull_answer(c, who, dur)
    c.rt:on_check_message("C1|a|" .. c.rt.check.nonce .. "|0|" .. dur .. "|-|-|-", "WHISPER", who)
end
local function shown_of(c, name)
    RaidTools.update_shown(c.rt.check, c.clock)
    local r = c.rt.check.by_name[name]
    return r.shown_state, r.shown_text
end

test("pull check: addon evidence and silent rows respect priority and the wait", function()
    local function seen(p, legacy, v) return RaidTools.addon_state("0.14.18", p, legacy, v) end
    equal(seen("local").kind, "current")
    equal(seen("0.9.4", "0.5.0", "0.14.19").kind, "current")
    equal(seen("0.9.4", "0.5.0").kind, "old")
    equal(seen(nil, "").kind, "legacy")
    equal(seen().kind, "unknown")
    for _, entry in ipairs({
        {seen(), "No addon seen"}, {seen(nil, ""), "Addon too old"},
        {seen(nil, "0.5.0"), "Addon too old (0.5.0)"}, {seen("0.9.4"), "Addon too old (0.9.4)"},
        {seen("0.14.18"), "No answer (addon 0.14.18)"},
    }) do
        local row = {name = "Cloud", state = "none", addon = entry[1]}
        local check = {rows = {row}, ends = 5}
        RaidTools.update_shown(check, 4)
        equal(row.shown_text, "Waiting")
        RaidTools.update_shown(check, 5)
        equal(row.shown_text, entry[2])
        check.ready_check = {answers = {Cloud = true}, finished = true}
        RaidTools.update_shown(check, 6)
        equal(row.shown_text, "Ready, " .. entry[2])
    end
end)

test("pull check: failed durability keeps its percentage before and after Ready", function()
    local lead = recap_client("Lead", {roster = {{name = "Lead", rank = 2}, {name = "Bee", rank = 0}}})
    lead.rt:on_event("READY_CHECK", "Lead")
    pull_answer(lead, "Bee", 42)
    equal(select(2, shown_of(lead, "Bee")), "Durability 42%")
    lead.rt.check.ready_check.answers.Bee = true
    equal(select(2, shown_of(lead, "Bee")), "Ready, Durability 42%")
end)

test("controller: a ready check row needs the game answer and a clean own check", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Assist", rank = 1, class = "PRIEST"},
        {name = "Bee", rank = 0, class = "DRUID"}, {name = "Cat", rank = 0, class = "MAGE"},
        {name = "Dog", rank = 0, class = "ROGUE"}, {name = "Elk", rank = 0, class = "HUNTER"}}
    local lead = recap_client("Lead", {roster = roster})
    for i, m in ipairs(roster) do lead.units["raid" .. i] = {name = m.name} end
    lead.rt:on_event("READY_CHECK", "Assist")
    equal(lead.rt.check, nil, "a ready check of another player starts no window")
    lead.rt:on_event("READY_CHECK", "Lead")
    local check = lead.rt.check
    assert(check and check.ready_check and check.ready_check.finished == false, "the ready check starts the window")
    equal(check.ready_check.answers.Lead, true, "the lead who started it is ready")
    pull_answer(lead, "Assist", 100); pull_answer(lead, "Bee", 100); pull_answer(lead, "Cat", 30); pull_answer(lead, "Dog", 100)
    lead.clock = lead.clock + 10
    -- A clean own check is not a ready answer.
    local state, text = shown_of(lead, "Assist")
    equal(state, "none"); equal(text, "Waiting")
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid2", true)
    state, text = shown_of(lead, "Assist"); equal(state, "ready"); equal(text, "Ready")
    -- A decline wins over a clean own check.
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid3", false)
    state, text = shown_of(lead, "Bee"); equal(state, "fix"); equal(text, "Not ready")
    -- A problem of the own check still shows its fix text.
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid4", true)
    state, text = shown_of(lead, "Cat"); equal(state, "fix")
    assert(text ~= "Ready" and text ~= "Not ready" and text:find("Durability", 1, true), text)
    -- A player who clicked ready and sent no pull check answer is not shown as ready.
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid5", true)
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid6", true)
    state, text = shown_of(lead, "Elk"); equal(state, "none"); equal(text, "Ready, No addon seen")
    state, text = shown_of(lead, "Dog"); equal(state, "ready"); equal(text, "Ready")
    -- The header counts follow the shown states. The lead has no answer of the own check in this fake client.
    local ready, fix, none = RaidTools.shown_counts(check, lead.clock)
    equal(fix, 2); assert(ready >= 2 and ready + fix + none == 6, ready .. "/" .. fix .. "/" .. none)
    equal(RaidTools.check_waiting(check, lead.clock), true, "the window waits for the end of the ready check")
    -- No answer in the game popup, after the end of the ready check.
    lead.rt.check.ready_check.answers.Elk = nil
    state, text = shown_of(lead, "Elk"); equal(state, "none"); equal(text, "Waiting")
    lead.rt:on_event("READY_CHECK_FINISHED")
    equal(RaidTools.check_waiting(check, lead.clock), false)
    state, text = shown_of(lead, "Elk"); equal(state, "none"); equal(text, "No addon seen")
    local _, lines = RaidTools.row_tip(check.by_name.Bee)
    equal(lines[1].text, "Not ready"); equal(lines[2].text, "Declined the ready check.")
    -- An answer to a later ready check does not change this finished one.
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid3", true)
    state, text = shown_of(lead, "Bee"); equal(state, "fix"); equal(text, "Not ready")
end)

test("controller: a ready check that the addon never sees end closes its wait", function()
    local lead = recap_client("Lead")
    lead.rt:on_event("READY_CHECK", "Lead")
    lead.clock = lead.clock + RaidTools.READY_CHECK_WAIT - 1
    lead.rt:on_tick()
    equal(lead.rt.check.ready_check.finished, false)
    lead.clock = lead.clock + 2
    lead.rt:on_tick()
    equal(lead.rt.check.ready_check.finished, true)
    equal(lead.rt.check.sorted, true)
end)

test("controller: the pull check button says Checks pass, never Ready", function()
    local lead = recap_client("Lead")
    lead.units.raid2 = {name = "Assist"}
    lead.rt.actions.run_check()
    local check = lead.rt.check
    equal(check.ready_check, nil)
    pull_answer(lead, "Assist", 100); pull_answer(lead, "Bee", 20)
    lead.clock = lead.clock + 10
    local state, text = shown_of(lead, "Assist")
    equal(state, "ready"); equal(text, "Checks pass")
    state, text = shown_of(lead, "Bee"); equal(state, "fix"); assert(text:find("Durability", 1, true), text)
    state, text = shown_of(lead, "Cat"); equal(state, "none"); equal(text, "No addon seen")
    local _, lines = RaidTools.row_tip(check.by_name.Assist)
    equal(lines[1].text, "Checks pass")
    equal(RaidTools.readiness_summary(check, lead.clock).word, "pass")
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid2", false)
    equal(check.ready_check, nil, "a button run keeps no ready check answers")
    equal((shown_of(lead, "Assist")), "ready")
end)

test("pull check: the window says what was checked, and says so when only durability was", function()
    local rules = {buffs = {"Fortitude"}, consumables = {"Flask"}, resistances = {{school = "fire", min = 100}}, durability = 60}
    equal(RaidTools.checked_text(rules), "Rules: Fortitude, Flask, fire resist, durability 60%.")
    local long = {buffs = {"Power Word: Fortitude", "Mark of the Wild", "Arcane Intellect", "Blessing of Kings"},
        consumables = {"Flask of Supreme Power"}, resistances = {}, durability = 60}
    local text = RaidTools.checked_text(long)
    assert(#text <= 80 and text:find(" +", 1, true), text)
    equal(RaidTools.checked_text({buffs = {}, consumables = {}, resistances = {}, durability = 60}),
        "This boss has no rules. Pass rule: durability 60%.")
    equal(RaidTools.checked_text(RaidTools.rules_for({boss = "Bandalar", pull_check = {}})),
        "This boss has no rules. Pass rule: durability 60%.")
    equal(RaidTools.checked_text(RaidTools.rules_for(nil)), "No boss selected. Pass rule: durability 60%.")
end)

test("controller: the pull check is old after a pull, and a new check makes it new", function()
    local lead = recap_client("Lead")
    equal(lead.rt:check_is_old(), false, "no check")
    lead.rt.actions.run_check()
    lead.clock = lead.clock + 30
    equal(lead.rt:check_is_old(), false, "no pull yet")
    start(lead)
    lead.clock = lead.clock + 60
    finish(lead, false)
    equal(lead.rt:check_is_old(), true)
    lead.clock = lead.clock + 30
    lead.rt.actions.run_check()
    equal(lead.rt:check_is_old(), false, "a check after the pull is new")
end)

test("controller: the lead gets one notice for a pull even in combat", function()
    local lead = recap_client("Lead", {combat = true})
    equal(lead.rt:last_pull_notice_on(), true, "a lead has the notice by default")
    start(lead)
    set_boss(lead, 31000)
    step(lead, 0.5)
    lead.clock = lead.clock + 100
    finish(lead, false)
    local pending = lead.rt.pending_notice
    equal(pending ~= nil, true)
    equal(pending.text, "Wipe 1:40 at 31%. No deaths. Click for the recap.")
    equal(pending.id, pulls_of(lead)[1].id)
    lead.rt:on_tick()
    equal(lead.rt.pending_notice, nil, "the notice starts in combat")
    lead.opts.combat = false
    lead.rt:on_tick()
    equal(lead.rt.pending_notice, nil, "combat exit cannot repeat the notice")
    start(lead)
    finish(lead, true)
    lead.rt:on_event("ENCOUNTER_START", 1084, "Onyxia", 9, 40)
    equal(lead.rt.pending_notice, nil, "a new pull drops a notice that waits")
end)

test("controller: a raider has no notice by default, and /qm lastpull turns it on or off", function()
    local bee = recap_client("Bee")
    equal(bee.rt:last_pull_notice_on(), false)
    start(bee)
    finish(bee, false)
    equal(bee.rt.pending_notice, nil)
    equal(bee.rt:command("lastpull on"), true)
    equal(bee.prefs.last_pull_notice, true)
    equal(bee.rt:last_pull_notice_on(), true)
    start(bee)
    finish(bee, false)
    equal(bee.rt.pending_notice ~= nil, true)
    bee.rt:command("lastpull off")
    equal(bee.rt:last_pull_notice_on(), false)
    local lead = recap_client("Lead")
    lead.rt:command("lastpull off")
    start(lead)
    finish(lead, false)
    equal(lead.rt.pending_notice, nil, "a lead can turn it off")
    lead.rt:command("lastpull maybe")
    equal(lead.msgs[#lead.msgs]:find("/qm lastpull on", 1, true) ~= nil, true)
    local off = recap_client("Lead", {enabled = {recap = false}})
    start(off)
    finish(off, false)
    equal(off.rt.pending_notice, nil, "no recap, no notice")
end)

test("controller: the demo shows the new recap fields and opens a pull from the notice", function()
    local demo = recap_client("Lead", {demo = true})
    local list = demo.rt:demo_pull_list()
    for _, p in ipairs(list) do
        local signals = RaidTools.pull_signals(p, list)
        assert(#signals >= 1 and #signals <= 4, p.boss .. " has signals")
        local body = RaidTools.recap_lines(p, list, {view = "raid"})
        assert(#body >= 6)
    end
    local opened
    demo.rt.open_tab = function(tab) opened = tab end
    demo.rt:open_pull(3)
    equal(opened, "recap")
end)

test("pull check window: failed checks come before unanswered checks", function()
    local rows = {}
    for i = 1, 15 do rows[i] = {name = "None" .. i, state = "none"} end
    rows[16] = {name = "FixA", state = "fix", missing = {"Food"}}
    rows[17] = {name = "FixB", state = "fix", missing = {"Food"}}
    rows[18] = {name = "Ready1", state = "ready"}
    local out = RaidTools.problem_list({rows = rows, ends = 1}, 2)
    equal(#out.rows, 17)
    equal(out.rows[1].data.name, "FixA")
    equal(out.rows[2].data.name, "FixB")
    equal(out.rows[3].data.state, "none")
    equal(out.passed, 1); equal(out.waiting, 15)
end)
test("strip marks: zero or nil duration never divides by zero", function()
    local m0 = RaidTools.strip_marks({deaths = {{secs = 0}}, phases = {{n = 2, secs = 0}}, bres = {}}, 0)
    equal(m0.deaths[1], 0)
    local mn = RaidTools.strip_marks({deaths = {}, phases = {}, bres = {}}, nil)
    equal(#mn.deaths, 0)
end)

test("controller: a second pull does not reuse an old pull check even within 10 minutes", function()
    local lead = recap_client("Lead")
    lead.rt.check = {started = 100, clock = "21:00", rows = {{name = "Bee", state = "none"}}}
    lead.now = 120
    start(lead)
    equal(lead.prefs.recap.pulls[1].check.none, 1, "first pull captures fresh check")
    lead.now = 150
    finish(lead, false)
    equal(lead.rt:check_is_old(), true, "check is now old after pull 1")
    lead.now = 200
    start(lead)
    equal(lead.prefs.recap.pulls[2].check, nil, "second pull skips old check")
end)

local function hist_of(points)
    local list = {}
    for _, p in ipairs(points) do list[#list + 1] = {t = p[1], pct = p[2]} end
    return list
end

test("death cause: burst, low and drop come from the health of the last seconds", function()
    local burst = RaidTools.classify_death(hist_of({{0.5, 92}, {1.0, 0}}))
    equal(burst.kind, "burst"); equal(burst.text, "burst 92% > 0% in 0.5 s")
    equal(RaidTools.classify_death(hist_of({{0.5, 40}, {1.5, 0}})).kind, "burst", "40% in 1.0 s is a burst")
    equal(RaidTools.classify_death(hist_of({{0.0, 60}, {1.5, 39}, {2.0, 0}})).kind, "drop", "a drop of 60% in 2.0 s and 39% in the last second is no burst")
    local low = RaidTools.classify_death(hist_of({{0.5, 30}, {1.0, 30}, {1.5, 30}, {2.0, 30}, {2.5, 30}, {3.0, 30}, {3.5, 30}, {4.0, 30}, {4.5, 30}, {5.0, 0}}))
    equal(low.kind, "low"); equal(low.text, "low, under 35% for 4.5 s")
    equal(RaidTools.classify_death(hist_of({{3.0, 30}, {3.5, 30}, {4.0, 30}, {4.5, 30}, {5.0, 0}})).text, "low, under 35% for 2.0 s", "2.0 s is enough")
    local drop = RaidTools.classify_death(hist_of({{0.5, 80}, {1.0, 39}, {1.5, 36}, {2.0, 0}}))
    equal(drop.kind, "drop"); equal(drop.text, "drop 80% > 0% in 1.5 s")
    equal(RaidTools.classify_death(hist_of({{1.0, 0}})), nil, "one sample says nothing")
    equal(RaidTools.classify_death(nil), nil)
    equal(RaidTools.classify_death(hist_of({{0.5, 0}, {1.0, 0}})), nil, "no health to lose")
    local list = {}
    for i = 1, 30 do RaidTools.hp_push(list, i * 0.5, 100) end
    equal(#list, 11, "5 s of samples at most, and never more than 12")
    for i = 1, 12 do RaidTools.hp_push(list, 20 + i * 0.1, 50) end
    assert(#list <= RaidTools.HP_KEEP)
end)

test("debuffs: the noise of every raid is out, the rest is short, deduplicated and capped", function()
    local list = RaidTools.debuff_texts({{name = "Weakened Soul", stacks = 1}, {name = "Forbearance", stacks = 1}, {name = "Recently Bandaged", stacks = 1},
        {name = "Shadow Word: Pain", stacks = 3}, {name = "Shadow Word: Pain", stacks = 3}, {name = "Curse of Agony", stacks = 1},
        {name = "Mortal Strike", stacks = 1}, {name = "Fire Vulnerability", stacks = 1}})
    equal(table.concat(list, "|"), "Shadow Word: Pain x3|Curse of Agony|Mortal Strike")
    equal(#RaidTools.debuff_texts(nil), 0)
    equal(RaidTools.short_amount(840), "840"); equal(RaidTools.short_amount(2100), "2.1k"); equal(RaidTools.short_amount(12400), "12.4k")
    equal(RaidTools.short_amount(124000), "124k"); equal(RaidTools.short_amount(2000), "2k"); equal(RaidTools.short_amount(1200000), "1.2m")
    equal(RaidTools.short_amount(nil), "0")
end)

test("death stages: early deaths come before the fall, at least the first three, and Divine Intervention counts for none", function()
    local function deaths(list)
        local out = {}
        for i, secs in ipairs(list) do out[i] = {name = "P" .. i, secs = secs} end
        return out
    end
    local st = RaidTools.death_stages(deaths({10, 20, 30, 100, 102, 104, 106}), 10)
    equal(#st.early, 3); equal(#st.fall, 4); equal(st.fall_at, 100); equal(st.fall_n, 4)
    st = RaidTools.death_stages(deaths({10, 100, 101, 102, 103}), 10)
    equal(#st.early, 3, "the first three stay early even when the fall starts at the second death")
    equal(#st.fall, 2); equal(st.fall_at, 100)
    st = RaidTools.death_stages(deaths({10, 20, 30, 40, 100, 101, 102, 103}), 25)
    equal(st.fall_at, nil, "a raid of 25 needs 5 deaths in 10 s")
    equal(#st.early, 8, "no fall: every death is early")
    st = RaidTools.death_stages(deaths({10, 100, 101, 102, 103, 104}), 25)
    equal(st.fall_at, 100); equal(st.fall_n, 5)
    local d = deaths({10, 20, 30, 100, 101, 102, 103, 140, 150})
    st = RaidTools.death_stages(d, 10, 120)
    equal(#st.after, 2, "deaths after the wipe call"); equal(#st.fall, 4)
    d = deaths({10, 20, 30, 40})
    d[2].divint = true
    st = RaidTools.death_stages(d, 10)
    equal(#st.early, 3); equal(#st.other, 1); equal(st.other[1].name, "P2")
    st = RaidTools.death_stages({}, nil)
    equal(#st.early, 0); equal(st.fall_at, nil)
    -- A pull with four deaths in 10 s and a raid of 10 has a fall at the first of them.
    st = RaidTools.death_stages(deaths({5, 6, 7, 8}), 10)
    equal(st.fall_at, 5); equal(#st.early, 3)
end)

test("death messages carry the survival check as an optional 1 or 0", function()
    equal(RaidTools.encode_death("1084:9", 48, true), "R1|d|1084:9|48|1")
    equal(RaidTools.encode_death("1084:9", 48, false), "R1|d|1084:9|48|0")
    equal(RaidTools.encode_death("1084:9", 48, nil), "R1|d|1084:9|48")
    local on, off, none = RaidTools.decode_death("R1|d|1084:9|48|1"), RaidTools.decode_death("R1|d|1084:9|48|0"), RaidTools.decode_death("R1|d|1084:9|48")
    equal(on.ready, true); equal(off.ready, false); equal(none.ready, nil); equal(none.secs, 48)
    equal(RaidTools.decode_death("R1|d|1084:9|48|2"), nil)
    equal(RaidTools.decode_death("R1|d|1084:9|48|0|x"), nil)
    equal(RaidTools.decode_death("R1|d|1084:9|48|1|x|y"), nil)
end)

local function fact_pull()
    local function death(name, secs, kind, cause, extra)
        local d = {name = name, secs = secs, kind = kind, cause = cause, colored = name, role = "dps"}
        for k, v in pairs(extra or {}) do d[k] = v end
        return d
    end
    return {id = 7, number = 7, boss = "Bandalar", result = "wipe", duration = 252, boss_pct = 31, clock = "21:48", raid_size = 10,
        phases = {{n = 2, secs = 40}},
        deaths = {death("Zed", 48, "drop", "drop 80% > 0% in 1.5 s", {debuffs = {"Shadow Word: Pain x2"}, ready = true}),
            death("Cat", 60, "low", "low, under 35% for 4.5 s", {debuffs = {"Shadow Word: Pain"}, ready = false}),
            death("Bee", 75, "burst", "burst 92% > 0% in 0.5 s", {role = "tank", ready = true, debuffs = {"Mortal Strike"}}),
            death("Dog", 120, "burst", "burst 70% > 0% in 0.5 s"), death("Elk", 121, "burst", "burst 70% > 0% in 0.5 s"),
            death("Fox", 122, "burst", "burst 70% > 0% in 0.5 s"), death("Gnu", 123, "burst", "burst 70% > 0% in 0.5 s")},
        mana = {{label = "End", secs = 252, avg = 24, healers = {{name = "Fern", pct = 24}}}},
        cds = {ready = {bres = 1, def = 2, util = 0}, total = 3, used = {}}, check = {ready = 8, fix = 2, none = 0}}
end

test("recap verdict skips Divine Intervention and names the first death", function()
    local p = {boss = "B", number = 1, result = "wipe", duration = 60,
        deaths = {{name = "Pal", secs = 5, divint = true}, {name = "Aldo", secs = 10}}}
    local verdict = RaidTools.recap_verdict(p, {p})
    assert(verdict:find("Aldo", 1, true) and not verdict:find("Pal", 1, true), verdict)
end)
-- The data of RecapData.lua as the uploader writes it (schema 1): every "t" in milliseconds from the start of the pull.
local function log_for(p)
    return {schema = 1, generated_at = 6000, pulls = {{boss = "Bandalar", encounter_id = 1084, difficulty = 9, group_size = 10, result = "wipe",
        started_at = 5000, duration_ms = 252000, raid_damage = 400000, raid_healing = 200000,
        deaths = {
            {t = 48400, name = "Zed", spell = "Cleave", source = "Bandalar", amount = 12400, overkill = 1200, last_5s = 18400, trail = {
                {t = 46000, kind = "damage", spell = "Cleave", source = "Bandalar", amount = 2100, over = 0},
                {t = 47200, kind = "heal", spell = "Renew", source = "Fern", amount = 5600, over = 300},
                {t = 48300, kind = "damage", spell = "Shadow Bolt", source = "Bandalar", amount = 12400, over = 1200}}},
            {t = 60200, name = "Cat", spell = "Cleave", source = "Bandalar", amount = 8000, overkill = 0, last_5s = 8000, trail = {}},
            {t = 75000, name = "Bee", spell = "Cleave", source = "Bandalar", amount = 9000, overkill = 10, last_5s = 9000, trail = {}}},
        taken = {{spell = "Cleave", source = "Bandalar", total = 60000, hits = 14, max = 12400, targets = 6},
            {spell = "Shadow Bolt", source = "Bandalar", total = 30000, hits = 9, max = 12400, targets = 4}},
        players = {{name = "Zed", taken = 40000, hits = {{t = 48300, spell = "Shadow Bolt", source = "Bandalar", amount = 12400}, {t = 46000, spell = "Cleave", source = "Bandalar", amount = 2100}}},
            {name = "Cat", taken = 20000, hits = {{t = 60100, spell = "Cleave", source = "Bandalar", amount = 8000}}}},
        interrupts = {count = 2, by = {{name = "Zed", n = 1}, {name = "Cat", n = 1}}, events = {
            {t = 41000, who = "Zed", spell = "Pummel", target = "Bandalar", extra = "Shadow Bolt"},
            {t = 70000, who = "Cat", spell = "Kick", target = "Bandalar", extra = "Fireball"}}},
        dispels = {count = 1, by = {{name = "Fern", n = 1}}, events = {{t = 55000, who = "Fern", spell = "Remove Curse", target = "Zed", extra = "Curse of Agony"}}},
        healing = {{name = "Fern", total = 120000, hps = 476, over_pct = 32}},
        damage = {{name = "Zed", total = 250000, dps = 992}, {name = "Cat", total = 150000, dps = 595}},
        cooldowns = {{t = 31000, who = "Fern", spell = "Rebirth", kind = "bres"}}}}}
end

test("recap data: a pull matches by encounter key and start time, and a first death off by more than 3 s is stale", function()
    local p = fact_pull()
    p.key, p.started_at = "1084:9", 5002
    p.first_death = {name = "Zed", secs = 48}
    local data = log_for(p)
    equal(RaidTools.match_recap(p, data), data.pulls[1])
    p.key = "1084:8"
    equal(RaidTools.match_recap(p, data), nil, "another difficulty")
    p.key = "1084:9"
    p.started_at = 5016
    equal(RaidTools.match_recap(p, data), nil, "a start time more than 15 s away")
    p.started_at = 5010
    equal(RaidTools.match_recap(p, data), data.pulls[1], "10 s away is the same pull")
    p.first_death = {name = "Zed", secs = 51.4}
    equal(RaidTools.match_recap(p, data), data.pulls[1], "the first death 3 s away aligns")
    p.first_death = {name = "Zed", secs = 52}
    equal(RaidTools.match_recap(p, data), nil, "the first death 3.6 s away is the log of another pull")
    p.first_death = nil
    equal(RaidTools.match_recap(p, data), nil, "the pull has no death and the log has")
    -- A Divine Intervention is no first death: the first log death can be another player.
    p.first_death = {name = "Zed", secs = 48}
    local di = {schema = 1, pulls = {{encounter_id = 1084, difficulty = 9, started_at = 5000, deaths = {{t = 2000, name = "Pal"}, {t = 48400, name = "Zed"}}}}}
    equal(RaidTools.match_recap(p, di), di.pulls[1], "the first-death player is any death of the log")
    p.first_death = {name = "Pal", secs = 48}
    equal(RaidTools.match_recap(p, di), nil, "the same name but another time")
    local empty = {key = "1084:9", started_at = 5000, deaths = {}}
    equal(RaidTools.match_recap(empty, {schema = 1, pulls = {{encounter_id = 1084, difficulty = 9, started_at = 5001, deaths = {}}}}) ~= nil, true, "no deaths on both sides")
    equal(RaidTools.match_recap(empty, {schema = 1, pulls = {{encounter_id = 1084, difficulty = 9, started_at = 5001, deaths = {{t = 5000, name = "X"}}}}}), nil)
    equal(RaidTools.match_recap(empty, {schema = 2, pulls = data.pulls}), nil, "another schema")
    equal(RaidTools.match_recap(empty, nil), nil)
    equal(RaidTools.match_recap({key = "1084:9"}, data), nil, "a pull from before the start times")
    local two = {schema = 1, pulls = {{encounter_id = 1084, difficulty = 9, started_at = 4995, deaths = {}}, {encounter_id = 1084, difficulty = 9, started_at = 5001, deaths = {}}}}
    equal(RaidTools.match_recap(empty, two), two.pulls[2], "the nearest start time wins")
    equal(RaidTools.l2_death(data.pulls[1], {name = "zed", secs = 47}).spell, "Cleave", "a name in any case, within 3 s")
    equal(RaidTools.l2_death(data.pulls[1], {name = "Zed", secs = 40}), nil)
end)

test("recap: a log adds the spell to the same early death row", function()
    local p = fact_pull()
    local before = RaidTools.recap_lines(p, {p})
    local after = RaidTools.recap_lines(p, {p}, {l2 = log_for(p).pulls[1]})
    local row
    for i, line in ipairs(before) do
        if type(line) == "table" and line.toggle == 1 then row = i end
    end
    equal(after[row].toggle, 1)
    equal(before[row].cells[3].text, after[row].cells[3].text)
    assert(after[row].cells[4].text:find("Cleave 12.4k", 1, true))
end)
test("recap lines v11: early deaths show boss pct, pace, named ready items, red/green trail, and collapsed late deaths", function()
    local p = fact_pull()
    p.deaths[1].boss_pct = 62
    p.deaths[1].ready_items = {"Last Stand", "Healthstone"}
    p.key, p.started_at, p.first_death = "1084:9", 5000, {name = "Zed", secs = 48}
    local l2 = log_for(p).pulls[1]
    local closed = RaidTools.recap_lines(p, {p}, {view = "raid", l2 = l2, open = {}})
    local at
    for i, line in ipairs(closed) do if line == "|cffe8e6e1Early deaths|r" then at = i end end
    assert(at, "Early deaths heading")
    local hdr, first = closed[at + 1], closed[at + 2]
    assert(hdr.cells[2].text:find("Boss", 1, true) and hdr.cells[5].text:find("Pace", 1, true), "column header")
    equal(first.toggle, 1)
    assert(first.cells[1].text:find("0:48", 1, true))
    assert(first.cells[2].text:find("62%%"), "boss percent shown")
    assert(first.cells[4].text:find("Cleave 12.4k", 1, true))
    assert(first.cells[5].text:find("Drop 1.5s", 1, true), "pace preserved in Layer 2: " .. tostring(first.cells[5].text))
    assert(first.cells[6].text:find("+", 1, true))
    -- Opening death 1 shows facts, named ready items + Survivable, and red/green trail bars.
    local open = RaidTools.recap_lines(p, {p}, {view = "raid", l2 = l2, open = {[1] = true, late = true}})
    local joined = table.concat(flat(open), "\n")
    assert(joined:find("Ready: Last Stand, Healthstone", 1, true) and joined:find("Survivable", 1, true), joined)
    assert(joined:find("Unused: Zed (Last Stand, Healthstone)", 1, true), joined)
    assert(joined:find("Raid fell at 2:00", 1, true) and joined:find("4 more deaths", 1, true), joined)
    local has_dmg_bg, has_heal_bg = false, false
    for _, line in ipairs(open) do
        if type(line) == "table" and line.bg == "dmg" then has_dmg_bg = true end
        if type(line) == "table" and line.bg == "heal" then has_heal_bg = true end
    end
    assert(has_dmg_bg and has_heal_bg, "death trail uses light red and green backgrounds")
    -- The indented rows below the open death are sub-rows (the pane draws the accent rail there). A closed recap has none.
    local subs = 0
    for _, line in ipairs(open) do
        if type(line) == "table" and line.sub then
            subs = subs + 1
            assert(line.cells[1].x == 20 and not line.toggle, "a sub-row starts at x 20 and is no toggle")
        end
    end
    assert(subs >= 3, "the facts, Ready and trail rows are sub-rows: " .. subs)
    for _, line in ipairs(closed) do assert(type(line) ~= "table" or not line.sub, "no sub-row in a closed recap") end
    equal(first.cells[6].align, "CENTER", "the + and - toggles share one center")
    -- A colored takeaway of Best pull stays whole: the color codes do not count as text.
    local kill = {id = 6, number = 6, boss = p.boss, result = "kill", duration = 200, deaths = {}}
    local best_row
    for _, line in ipairs(RaidTools.recap_lines(p, {kill, p}, {view = "raid", open = {}})) do
        if type(line) == "table" and line.toggle == "s:best" then best_row = line end
    end
    assert(best_row and best_row.cells[2].text:find("early deaths", 1, true) and not best_row.cells[2].text:find("...", 1, true), best_row and best_row.cells[2].text)
    -- Divine Intervention is in late deaths, dimmed when expanded.
    local di = {boss = "B", number = 1, result = "wipe", duration = 100, deaths = {{name = "Pal", secs = 5, divint = true}, {name = "A", secs = 10}}}
    local dl = RaidTools.recap_lines(di, {di}, {view = "raid", open = {late = true}})
    local dim
    for _, line in ipairs(dl) do if type(line) == "table" and line.alpha == 0.6 then dim = line end end
    assert(dim and dim.cells[4].text == "Divine Intervention")
end)

test("recap lines v11: separated Interrupts (with missed) and Dispels (with delay), plus Healer and Tank focus views", function()
    local p = fact_pull()
    p.key, p.started_at, p.first_death = "1084:9", 5000, {name = "Zed", secs = 48}
    local l2 = log_for(p).pulls[1]
    l2.interrupts.missed = 2
    l2.interrupts.missed_events = {{t = 52000, spell = "Ash Volley", source = "Bandalar"}}
    l2.dispels.avg_delay_ms = 3400
    l2.dispels.max_delay_ms = 5100
    l2.sustain = {{t = 65000, who = "Fern", spell = "Mana Potion"}}
    l2.tank_spikes = {{t = 75000, target = "Zed", source = "Bandalar", amount = 4100, kind = "crush"}}
    l2.parries = {{t = 74600, who = "Blair", target = "Bandalar", fast_swing_ms = 400}}
    l2.deaths[1].heal_gap_ms = 2400

    local raid_lines = RaidTools.recap_lines(p, {p}, {view = "raid", l2 = l2, open = {["l:int"] = true, ["l:disp"] = true}})
    local raid_txt = table.concat(flat(raid_lines), "\n")
    assert(raid_txt:find("Interrupts", 1, true) and raid_txt:find("2 of 4 missed", 1, true) and raid_txt:find("Not stopped", 1, true), raid_txt)
    assert(raid_txt:find("Dispels", 1, true) and raid_txt:find("Average 3.4s delay", 1, true), raid_txt)
    assert(not raid_txt:find("STOPS", 1, true), "Stops label is removed")

    local healer_txt = table.concat(flat(RaidTools.recap_lines(p, {p}, {view = "healer", l2 = l2, open = {["s:mana"] = true, ["h:gaps"] = true}})), "\n")
    assert(healer_txt:find("Healer focus", 1, true) and healer_txt:find("Mana and recovery", 1, true) and healer_txt:find("Mana Potion", 1, true), healer_txt)
    assert(healer_txt:find("Dispel delay", 1, true) and healer_txt:find("Heal gaps", 1, true) and healer_txt:find("2.4s without a heal", 1, true), healer_txt)

    local tank_txt = table.concat(flat(RaidTools.recap_lines(p, {p}, {view = "tank", l2 = l2, open = {["t:spikes"] = true, ["t:parry"] = true}})), "\n")
    assert(tank_txt:find("Tank focus", 1, true) and tank_txt:find("Tank spikes", 1, true) and tank_txt:find("Crushing blow", 1, true), tank_txt)
    assert(tank_txt:find("Parry haste", 1, true) and tank_txt:find("Swing 0.4s later", 1, true), tank_txt)

    -- The focus of a role is above the deaths, so it is on screen without a scroll. The raid view keeps the deaths first.
    assert(healer_txt:find("Healer focus", 1, true) < healer_txt:find("Early deaths", 1, true), "healer focus first")
    assert(tank_txt:find("Tank focus", 1, true) < tank_txt:find("Early deaths", 1, true), "tank focus first")
    assert(raid_txt:find("Early deaths", 1, true) < raid_txt:find("Breakdown", 1, true), "raid view: deaths first")
end)

test("UTF-8 fit, short_name, plain_text, short_amount promotion, and R1 named ready items", function()
    equal(RaidTools.utf8_fit("WÉlodieÅrthas", 10), "WÉlodie...")
    equal(RaidTools.short_name("Blair Oak"), "Blair")
    equal(RaidTools.short_name("Årthas-Realm"), "Årthas")
    equal(RaidTools.plain_text("Bad|cffff0000name"), "Bad||cffff0000name")
    equal(RaidTools.short_amount(999500), "1m")
    local enc = RaidTools.encode_death("1084:9", 75, true, {"Last Stand", "Healthstone"})
    equal(enc, "R1|d|1084:9|75|1|Last Stand,Healthstone")
    local dec = RaidTools.decode_death(enc)
    equal(dec.ready, true); equal(dec.ready_items[1], "Last Stand"); equal(dec.ready_items[2], "Healthstone")
    local legacy = RaidTools.decode_death("R1|d|1084:9|75|1")
    equal(legacy.ready, true); equal(legacy.ready_items, nil)
end)

test("vs best pull: a table of this, best and a signed colored delta against the fastest kill, else the lowest wipe", function()
    local best = {id = 1, number = 1, boss = "Bandalar", result = "kill", duration = 200, deaths = {{name = "A", secs = 30}}}
    local slow = {id = 2, number = 2, boss = "Bandalar", result = "kill", duration = 240, deaths = {}}
    local wipe = fact_pull()
    local rows, target = RaidTools.vs_best_rows(wipe, {best, slow, wipe})
    equal(target, best, "the fastest kill")
    local by = {}
    for _, r in ipairs(rows) do by[r.metric] = r end
    equal(by["Boss health"].this, "31%"); equal(by["Boss health"].best, "0%"); equal(by["Boss health"].delta, "|cfff4c56a+31%|r", "more boss health left is worse")
    equal(by["Deaths"].this, "7"); equal(by["Deaths"].best, "1"); equal(by["Deaths"].delta, "|cfff4c56a+6|r")
    equal(by["Time"].delta, "|cffb8b4ab+0:52|r", "a wipe against a kill is no race: no color")
    equal(by["Early deaths"].this, "3")
    local faster = {id = 3, number = 3, boss = "Bandalar", result = "kill", duration = 190, deaths = {}}
    rows = RaidTools.vs_best_rows(faster, {best, slow, faster})
    equal(rows[1].metric, "Time"); equal(rows[1].delta, "|cffaad372-0:10|r", "a faster kill is green")
    equal(rows[2].delta, "|cffaad372-1|r", "one death less is green")
    local same = {id = 4, number = 4, boss = "Bandalar", result = "kill", duration = 200, deaths = {{name = "A", secs = 30}}}
    equal(RaidTools.vs_best_rows(same, {best, same})[1].delta, "|cffb8b4abSame|r")
    -- With no kill, the wipe with the lowest boss health is the best pull.
    local w1 = {id = 5, number = 5, boss = "Bandalar", result = "wipe", boss_pct = 40, duration = 100, deaths = {}}
    local w2 = {id = 6, number = 6, boss = "Bandalar", result = "wipe", boss_pct = 12, duration = 90, deaths = {}}
    local w3 = {id = 7, number = 7, boss = "Bandalar", result = "wipe", boss_pct = 25, duration = 130, deaths = {}}
    local _, chosen = RaidTools.vs_best_rows(w3, {w1, w2, w3})
    equal(chosen, w2)
    equal(RaidTools.vs_best_rows(w3, {w3}), nil, "nothing to compare")
    equal(RaidTools.vs_best_rows({id = 8, number = 8, boss = "Other", result = "wipe", deaths = {}}, {w1}), nil, "another boss")
    -- Numbers of the log show only when both pulls have a log.
    local a = {taken = {{spell = "X", total = 100000}}, healing = {{name = "H", total = 50000}}, interrupts = {count = 1}, dispels = {count = 0}}
    local b = {taken = {{spell = "X", total = 80000}}, healing = {{name = "H", total = 60000}}, interrupts = {count = 2}, dispels = {count = 0}}
    local with_log = RaidTools.vs_best_rows(wipe, {best, wipe}, a, b)
    local keyed = {}
    for _, r in ipairs(with_log) do keyed[r.metric] = r end
    equal(keyed["Damage taken"].this, "100k"); equal(keyed["Damage taken"].best, "80k"); equal(keyed["Damage taken"].delta, "|cfff4c56a+20k|r")
    equal(keyed["Healing"].delta, "|cfff4c56a-10k|r", "less healing is worse")
    equal(keyed["Interrupts"].delta, "|cfff4c56a-1|r")
    equal(keyed["Dispels"].delta, "|cffb8b4abSame|r")
    local no_best_log = RaidTools.vs_best_rows(wipe, {best, wipe}, a, nil)
    equal(#no_best_log, #with_log - 4, "no log of the best pull: no log rows")
    local header = flat(RaidTools.recap_lines(wipe, {best, wipe}, {view = "raid", l2 = {deaths = {}}, l2_of = function() return b end, open = {["s:best"] = true}}))
    local text = table.concat(header, "\n")
    assert(text:find("Previous best", 1, true) and text:find("#1 kill 3:20", 1, true), text)
    assert(text:find("Comparison", 1, true) and text:find("This", 1, true) and text:find("Change", 1, true), text)
end)

test("strip marks: deaths after the fall are dim", function()
    local p = fact_pull()
    local marks = RaidTools.strip_marks(p, 252)
    equal(#marks.deaths, 7)
    for i = 1, 3 do equal(marks.dim[i], false, "early death " .. i) end
    for i = 4, 7 do equal(marks.dim[i], true, "later death " .. i) end
    local plain = RaidTools.strip_marks({deaths = {{secs = 5}}}, 100)
    equal(plain.dim[1], false)
end)

-- Controller: the live reads
local function live_client(name, opts)
    local c = recap_client(name, opts)
    c.api.UnitExists = function(u) return c.units[u] ~= nil end
    c.api.UnitCastingInfo = function(u) local d = c.units[u]; return d and d.cast end
    c.api.C_UnitAuras = {GetAuraDataByIndex = function(u, i, filter)
        if filter ~= "HARMFUL" then return nil end
        local d = c.units[u]
        return d and d.debuffs and d.debuffs[i]
    end}
    return c
end
local function hp(c, unit, value, extra)
    local d = {hp = value, hp_max = 1000, dead = value == 0}
    for k, v in pairs(extra or {}) do d[k] = v end
    c.units[unit] = d
end

test("controller: a burst death keeps its cause, its debuffs without the noise, the boss cast and the boss health", function()
    local bee = live_client("Bee")
    start(bee)
    set_boss(bee, 50000)
    bee.units.raid3target.cast = "Shadow Flame"
    hp(bee, "raid2", 920, {debuffs = {{name = "Weakened Soul", applications = 1}, {name = "Shadow Word: Pain", applications = 2}, {name = "Recently Bandaged"}}})
    step(bee, 0.5)
    hp(bee, "raid2", 0)
    step(bee, 0.5)
    local d = bee.rt.live_pull.deaths[1]
    equal(d.name, "Assist")
    equal(d.kind, "burst"); equal(d.cause, "burst 92% > 0% in 0.5 s")
    equal(table.concat(d.debuffs, "|"), "Shadow Word: Pain x2", "Weakened Soul and Recently Bandaged are out")
    equal(d.cast, "Shadow Flame"); equal(d.boss_pct, 50)
    equal(bee.rt.live_pull.first_death.name, "Assist")
    finish(bee, false)
    equal(pulls_of(bee)[1].deaths[1].cause, "burst 92% > 0% in 0.5 s", "the cause is saved with the pull")
    equal(pulls_of(bee)[1].raid_size, 4)
end)

test("controller: a low death and a drop death are named by their health path", function()
    local bee = live_client("Bee")
    start(bee)
    hp(bee, "raid4", 300)
    for _ = 1, 9 do step(bee, 0.5) end
    hp(bee, "raid4", 0)
    step(bee, 0.5)
    equal(bee.rt.live_pull.deaths[1].name, "Cat")
    equal(bee.rt.live_pull.deaths[1].cause, "low, under 35% for 4.5 s"); equal(bee.rt.live_pull.deaths[1].kind, "low")
    bee.units.raid2 = nil
    bee.clock = bee.clock + 30
    hp(bee, "raid2", 800)
    step(bee, 0.5)
    hp(bee, "raid2", 390)
    step(bee, 0.5)
    hp(bee, "raid2", 360)
    step(bee, 0.5)
    hp(bee, "raid2", 0)
    step(bee, 0.5)
    local drop
    for _, d in ipairs(bee.rt.live_pull.deaths) do if d.name == "Assist" then drop = d end end
    equal(drop.kind, "drop"); equal(drop.cause, "drop 80% > 0% in 1.5 s")
    finish(bee, false)
end)

test("controller: no boss unit read means no boss cast and no boss health on the death", function()
    local bee = live_client("Bee")
    start(bee)
    hp(bee, "raid2", 900)
    step(bee, 0.5)
    hp(bee, "raid2", 0)
    step(bee, 0.5)
    local d = bee.rt.live_pull.deaths[1]
    equal(d.cast, nil); equal(d.boss_pct, nil)
    set_boss(bee, 40000)
    hp(bee, "raid4", 900)
    step(bee, 0.5)
    hp(bee, "raid4", 0)
    step(bee, 0.5)
    local read
    for _, x in ipairs(bee.rt.live_pull.deaths) do if x.name == "Cat" then read = x end end
    equal(read.cast, nil, "a boss that reads and does not cast has no cast"); equal(read.boss_pct, 40)
    finish(bee, false)
end)

test("controller: a player at 100% has no debuffs on a burst death, and a rezzed player starts a fresh history", function()
    local bee = live_client("Bee")
    start(bee)
    hp(bee, "raid2", 1000, {debuffs = {{name = "Old Curse"}}})
    step(bee, 0.5)
    hp(bee, "raid2", 0)
    step(bee, 0.5)
    equal(bee.rt.live_pull.deaths[1].debuffs, nil)
    equal(bee.rt.live_pull.deaths[1].cause, "burst 100% > 0% in 0.5 s")
    equal(bee.rt.live.hist["Assist"], nil, "the history of a dead player is dropped")
    finish(bee, false)
end)

test("controller: the own death marks the player dead, stops the 0% samples, and a rez starts clean", function()
    local bee = live_client("Bee")
    start(bee)
    hp(bee, "raid3", 900, {debuffs = {{name = "Curse of Doom"}}})
    step(bee, 0.5)
    equal(bee.rt.live.alive.Bee, true)
    equal(#bee.rt.live.debuffs.Bee, 1)
    hp(bee, "raid3", 0)
    bee.rt:on_event("PLAYER_DEAD")
    equal(bee.rt.live.alive.Bee, false, "the death marks the player")
    equal(bee.rt.live.debuffs.Bee, nil, "the auras of the dead player are dropped")
    equal(bee.rt.live_pull.deaths[1].name, "Bee")
    step(bee, 0.5)
    step(bee, 0.5)
    equal(bee.rt.live.alive.Bee, false, "a dead player stays dead in the poll")
    equal(bee.rt.live.hist.Bee, nil, "a dead player gives no 0% samples")
    -- A battle res: the poll reads a living player again, with a fresh history.
    hp(bee, "raid3", 500)
    step(bee, 0.5)
    equal(bee.rt.live.alive.Bee, true)
    equal(#bee.rt.live.hist.Bee, 1)
    equal(bee.rt.live.hist.Bee[1].pct, 50)
    equal(bee.rt.live.debuffs.Bee ~= nil and #bee.rt.live.debuffs.Bee or 0, 0, "the Curse of Doom is not carried over")
    finish(bee, false)
end)

test("Astra R4 #6: pairs(live.hist) yields sampled player names with no _rings key", function()
    local bee = live_client("Bee")
    start(bee)
    hp(bee, "raid1", 1000)
    hp(bee, "raid2", 850)
    hp(bee, "raid3", 700)
    step(bee, 0.5)

    local seen = {}
    local count_keys = 0
    for name, samples in pairs(bee.rt.live.hist) do
        assert(name ~= "_rings", "live.hist must never expose internal _rings key")
        seen[name] = samples
        count_keys = count_keys + 1
    end
    assert(count_keys >= 3, "pairs(live.hist) yields sampled players")
    assert(seen.Lead and #seen.Lead >= 1 and seen.Lead[1].pct == 100, "Lead history is yielded via pairs(live.hist)")
    assert(seen.Assist and #seen.Assist >= 1 and seen.Assist[1].pct == 85, "Assist history is yielded via pairs(live.hist)")
    assert(seen.Bee and #seen.Bee >= 1 and seen.Bee[1].pct == 70, "Bee history is yielded via pairs(live.hist)")

    hp(bee, "raid2", 0)
    step(bee, 0.5)
    equal(bee.rt.live.hist.Assist, nil, "dead player history is cleared")
    for name in pairs(bee.rt.live.hist) do
        assert(name ~= "Assist", "dead player is absent from pairs(live.hist)")
        assert(name ~= "_rings", "internal _rings stays absent after death")
    end
    finish(bee, false)
end)

test("controller: the dead own player does not count as alive for the wipe call", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "A", rank = 0, class = "MAGE"}, {name = "B", rank = 0, class = "MAGE"},
        {name = "C", rank = 0, class = "MAGE"}, {name = "D", rank = 0, class = "MAGE"}, {name = "Bee", rank = 0, class = "DRUID"}}
    local bee = live_client("Bee", {roster = roster})
    start(bee)
    for i = 1, 6 do hp(bee, "raid" .. i, 1000) end
    step(bee, 0.5)
    for i = 1, 4 do bee.units["raid" .. i] = {dead = true} end
    step(bee, 0.5)
    equal(bee.rt.live_pull.wipe_called, nil, "D and Bee are alive")
    bee.units.raid6 = {dead = true}
    bee.rt:on_event("PLAYER_DEAD")
    step(bee, 0.5)
    assert(bee.rt.live_pull.wipe_called, "only D is alive: the wipe is called")
    finish(bee, false)
end)

test("controller: a death of the first poll gets the boss cast and health of that poll", function()
    local bee = live_client("Bee")
    start(bee)
    set_boss(bee, 50000)
    bee.units.raid3target.cast = "Shadow Flame"
    bee.units.raid2 = {dead = true}
    step(bee, 0.5)
    local first = bee.rt.live_pull.deaths[1]
    equal(first.name, "Assist"); equal(first.cast, "Shadow Flame"); equal(first.boss_pct, 50)
    bee.units.raid3target.cast = "Fire Rain"
    bee.units.raid3target.hp = 40000
    bee.units.raid4 = {dead = true}
    step(bee, 0.5)
    local second
    for _, d in ipairs(bee.rt.live_pull.deaths) do if d.name == "Cat" then second = d end end
    equal(second.cast, "Fire Rain", "the cast of this poll, not of the poll before")
    equal(second.boss_pct, 40)
    finish(bee, false)
end)

test("controller: a click on Reload for full log waits when the game cannot say if the player is in combat", function()
    local bee = make_client("Bee", {prefs = {recap = {pulls = {}, next = 1}}})
    local reloads = 0
    bee.api.ReloadUI = function() reloads = reloads + 1 end
    bee.api.InCombatLockdown = nil
    equal(bee.rt:reload_for_log(3), false)
    equal(reloads, 0)
    equal(bee.prefs.recap_reopen, nil)
    equal(bee.msgs[#bee.msgs], "Wait for combat to end.")
    bee.api.InCombatLockdown = function() return false end
    equal(bee.rt:reload_for_log(3), true)
    equal(reloads, 1)
    equal(bee.prefs.recap_reopen.id, 3)
end)

test("controller: Divine Intervention is no death, in either order, and the first death skips it", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Pal", rank = 0, class = "PALADIN"}, {name = "Bee", rank = 0, class = "DRUID"},
        {name = "Cat", rank = 0, class = "MAGE"}}
    local lead = live_client("Lead", {roster = roster})
    start(lead)
    lead.units.raid2 = {dead = true}
    step(lead, 0.5)
    equal(#lead.rt.live_pull.deaths, 1)
    lead.rt:on_message("K1|divint|3600|Bee", "RAID", "Pal")
    equal(lead.rt.live_pull.deaths[1].divint, true, "the cast that comes after the death marks it")
    equal(lead.rt.live_pull.first_death, nil, "no real death yet")
    lead.units.raid3 = {dead = true}
    step(lead, 0.5)
    equal(lead.rt.live_pull.first_death.name, "Bee")
    local before = lead.rt.live_pull.deaths
    equal(#RaidTools.death_stages(before, 4).early, 1, "only the druid is early")
    -- The cast comes before the death.
    local second = live_client("Lead", {roster = roster})
    start(second)
    second.rt:on_message("K1|divint|3600|Bee", "RAID", "Pal")
    second.units.raid2 = {dead = true}
    step(second, 0.5)
    equal(second.rt.live_pull.deaths[1].divint, true)
    equal(second.rt.live_pull.first_death, nil)
    -- A death 20 s later of the same player is a real one.
    second.clock = second.clock + 20
    second.units.raid2 = {dead = false}
    step(second, 0.5)
    second.units.raid2 = {dead = true}
    step(second, 0.5)
    equal(second.rt.live_pull.deaths[2].divint, nil)
    finish(lead, false); finish(second, false)
end)

test("controller: the own survival check is ready, not ready, or nothing; and it shows only to a lead or to its owner", function()
    -- Bee is a druid: Barkskin is a personal defensive.
    local bee = live_client("Bee")
    local cooldown = {startTime = 0, duration = 0}
    bee.api.C_Spell = {GetSpellInfo = function() return {spellID = 22812} end, GetSpellCooldown = function() return cooldown end}
    start(bee)
    bee.clock = bee.clock + 20
    bee.rt:on_event("PLAYER_DEAD")
    equal(bee.rt.live_pull.deaths[1].ready, true, "a ready defensive")
    local sent
    bee.rt:on_tick()
    for _, s in ipairs(bee.sent) do if s.body:sub(1, 3) == "R1|" then sent = s.body end end
    equal(sent, RaidTools.encode_death(bee.rt.live_pull.key, 20), "the raid sees only the death time")
    equal(bee.rt.personal_death.items[1], "Barkskin", "the survival card stays local")
    -- A second death with the defensive on cooldown.
    bee.clock = bee.clock + 10
    cooldown.startTime, cooldown.duration = bee.clock - 5, 120
    bee.rt:on_event("PLAYER_DEAD")
    equal(bee.rt.live_pull.deaths[2].ready, false, "defensive on cooldown")
    -- Nothing to check: no flag at all.
    local none = live_client("Bee")
    start(none)
    none.clock = none.clock + 20
    none.rt:on_event("PLAYER_DEAD")
    equal(none.rt.live_pull.deaths[1].ready, nil)
    -- A potion or a Healthstone used a minute ago is on cooldown.
    local item = live_client("Bee")
    item.api.GetItemCount = function(name) return name == "Healthstone" and 2 or 0 end
    item.api.C_Spell = {GetSpellName = function() return "Healthstone" end}
    start(item)
    item.clock = item.clock + 20
    item.rt:on_event("PLAYER_DEAD")
    equal(item.rt.live_pull.deaths[1].ready, true, "a Healthstone in the bag")
    item.rt:on_event("UNIT_SPELLCAST_SUCCEEDED", "player", "x", 6262)
    item.clock = item.clock + 30
    item.rt:on_event("PLAYER_DEAD")
    equal(item.rt.live_pull.deaths[2].ready, false, "used 30 s ago")
    item.clock = item.clock + 200
    item.rt:on_event("PLAYER_DEAD")
    equal(item.rt.live_pull.deaths[3].ready, true, "the cooldown is over")
    -- A lead keeps the check of another player; a raider drops it.
    local lead = live_client("Lead")
    start(lead)
    lead.clock = lead.clock + 12
    lead.rt:on_message(RaidTools.encode_death(lead.rt.live_pull.key, 12, true), "RAID", "Bee")
    equal(lead.rt.live_pull.deaths[1].ready, true, "a lead sees ready on every row")
    local cat = live_client("Cat")
    start(cat)
    cat.clock = cat.clock + 12
    cat.rt:on_message(RaidTools.encode_death(cat.rt.live_pull.key, 12, true), "RAID", "Bee")
    equal(cat.rt.live_pull.deaths[1].name, "Bee")
    equal(cat.rt.live_pull.deaths[1].ready, nil, "a raider sees no check of another player")
    -- The poll sees the death first and the message later: the check still lands on the row of a lead.
    local late = live_client("Lead")
    start(late)
    late.units.raid3 = {dead = true}
    step(late, 0.5)
    equal(late.rt.live_pull.deaths[1].ready, nil, "late first")
    late.rt:on_message(RaidTools.encode_death(late.rt.live_pull.key, 1, false), "RAID", "Bee")
    equal(#late.rt.live_pull.deaths, 1); equal(late.rt.live_pull.deaths[1].ready, false, "late second")
    finish(bee, false); finish(none, false); finish(item, false); finish(lead, false); finish(cat, false); finish(late, false)
end)

test("controller: the raid fell, and a nearly dead raid marks the wipe call that ends the stages", function()
    local roster = {}
    for i = 1, 10 do roster[i] = {name = i == 1 and "Lead" or ("P" .. i), rank = i == 1 and 2 or 0, class = "WARRIOR"} end
    local lead = live_client("Lead", {roster = roster})
    start(lead)
    equal(lead.rt.live_pull.raid_size, 10)
    for i = 2, 5 do lead.units["raid" .. i] = {dead = true} end
    step(lead, 0.5)
    equal(lead.rt.live_pull.wipe_called, nil, "half of the raid is alive")
    for i = 6, 10 do lead.units["raid" .. i] = {dead = true} end
    lead.clock = lead.clock + 20
    lead.rt:on_tick()
    equal(lead.rt.live_pull.wipe_called ~= nil, true, "one player is alive")
    finish(lead, false)
    local p = pulls_of(lead)[1]
    local st = RaidTools.death_stages(p.deaths, p.raid_size, p.wipe_called)
    equal(#st.early, 3); equal(st.fall_at, 0)
    local kill = live_client("Lead", {roster = roster})
    start(kill)
    for i = 2, 10 do kill.units["raid" .. i] = {dead = true} end
    step(kill, 0.5)
    finish(kill, true)
    equal(pulls_of(kill)[1].wipe_called, nil, "a kill has no wipe call")
end)

test("controller: a pull saves its start time and the combat log state for the match with the log", function()
    local bee = recap_client("Bee")
    bee.api.time = function() return 1765000000 end
    bee.api.LoggingCombat = function() return true end
    start(bee)
    equal(bee.rt.live_pull.started_at, 1765000000)
    equal(bee.rt.live_pull.log_on, true)
    finish(bee, false)
    local no_clock = recap_client("Bee")
    no_clock.api.LoggingCombat = function() return true end
    start(no_clock)
    equal(no_clock.rt.live_pull.started_at, nil, "a client with no clock saves no start time")
    equal(no_clock.rt.live_pull.log_on, true)
    finish(no_clock, false)
end)

test("controller: ENCOUNTER_START with combat logging off creates zero pulls and leaves handlers safe", function()
    local off = recap_client("Bee")
    off.api.LoggingCombat = function() return false end
    start(off)
    equal(off.rt.live_pull, nil, "no live_pull when LoggingCombat() is false")
    equal(off.rt.live, nil, "no live table when LoggingCombat() is false")
    equal(#pulls_of(off), 0, "zero pulls recorded when combat log is off")
    step(off, 5)
    off.rt:on_event("PLAYER_DEAD")
    finish(off, false)
    equal(#pulls_of(off), 0, "ENCOUNTER_END after unlogged encounter keeps zero pulls")
    -- Nil LoggingCombat also skips recording cleanly.
    local absent = recap_client("Bee")
    absent.api.LoggingCombat = nil
    start(absent)
    equal(absent.rt.live_pull, nil)
    equal(#pulls_of(absent), 0)
    finish(absent, true)
    equal(#pulls_of(absent), 0)
end)

test("controller: legacy saved pulls with log_on == false and no Layer 2 log are pruned on load while matched logs stay", function()
    local matched_pull = {id = 1, number = 1, boss = "Onyxia", key = "1084:9", started_at = 5000, result = "wipe", duration = 60, log_on = false, deaths = {}, bres = {}}
    local unlogged_pull = {id = 2, number = 2, boss = "Hogger", key = "1085:1", started_at = 6000, result = "kill", duration = 20, log_on = false, deaths = {}, bres = {}}
    local logged_pull = {id = 3, number = 3, boss = "Lucifron", key = "663:9", started_at = 7000, result = "kill", duration = 90, log_on = true, deaths = {}, bres = {}}
    local c = recap_client("Lead", {
        prefs = {recap = {next = 4, pulls = {matched_pull, unlogged_pull, logged_pull}}},
        api_extra = {TigerQuartermasterRecapData = {schema = 1, pulls = {{encounter_id = 1084, difficulty = 9, started_at = 5002, deaths = {}}}}},
    })
    local kept = pulls_of(c)
    equal(#kept, 2, "unlogged pull without Layer 2 pruned; matched and logged pulls preserved")
    equal(kept[1].id, 1, "pull with matched Layer 2 log stays")
    equal(kept[2].id, 3, "pull with log_on == true stays")
    local empty_card = RaidTools.recap_empty_card({lead = false, strategy_on = false, offer_auto_log = true})
    equal(empty_card.actions[1].key, "enable_auto_log", "empty Recap card offers one-click Auto-log when combat log is off")
    equal(empty_card.actions[1].label, "Auto-log")
end)

test("controller: unlogged encounter does not corrupt a prior logged wipe via settle_late_pull while mid-fight reload still settles", function()
    local prior_wipe = {
        id = 1, number = 1, boss = "Onyxia", result = "live", deaths = {}, bres = {},
        key = RaidTools.pull_key(1084, 9), started_at = 1700000000 - 60, log_on = true,
    }
    local c = recap_client("Lead", {prefs = {recap = {next = 2, pulls = {prior_wipe}}}})
    c.api.time = function() return 1700000000 end
    equal(pulls_of(c)[1].result, "wipe", "loaded pull closes as a late wipe")

    -- Turn combat logging off and run a fresh Onyxia kill; it must not rewrite the prior logged wipe.
    local logging = false
    c.api.LoggingCombat = function() return logging end
    start(c)
    equal(c.rt.live_pull, nil, "unlogged pull creates no live_pull")
    finish(c, true)
    equal(#pulls_of(c), 1, "unlogged kill adds no pull")
    equal(pulls_of(c)[1].result, "wipe", "unlogged ENCOUNTER_END must not settle prior logged wipe as kill")
    equal(c.rt.encounter, nil, "encounter flag cleared after unlogged ENCOUNTER_END")

    -- Releasing out of the raid during an unlogged pull still must not corrupt the prior logged wipe on kill.
    c.inside = true
    c.api.IsInInstance = function() return c.inside, "raid" end
    start(c)
    c.rt:on_event("PLAYER_DEAD")
    c.rt:on_event("PLAYER_REGEN_ENABLED")
    c.inside = false
    c.rt:on_event("PLAYER_ENTERING_WORLD")
    finish(c, true)
    equal(pulls_of(c)[1].result, "wipe", "unlogged pull with spirit release must not corrupt prior logged wipe")

    -- Scenario 1 (reload during unlogged fight, then win): sealing prior pulls persists across reload.
    local saved1 = {recap = {next = 2, pulls = {{
        id = 1, number = 1, boss = "Onyxia", result = "live", deaths = {}, bres = {},
        key = RaidTools.pull_key(1084, 9), started_at = 1700000000 - 60, log_on = true,
    }}}}
    local s1a = recap_client("Lead", {prefs = saved1})
    s1a.api.time = function() return 1700000000 end
    s1a.api.LoggingCombat = function() return false end
    equal(pulls_of(s1a)[1].result, "wipe")
    start(s1a)
    -- Reload mid-fight with the same saved prefs table.
    local s1b = recap_client("Lead", {prefs = saved1})
    s1b.api.time = function() return 1700000030 end
    s1b.api.LoggingCombat = function() return false end
    finish(s1b, true)
    equal(#pulls_of(s1b), 1, "reload during unlogged win adds no pull")
    equal(pulls_of(s1b)[1].result, "wipe", "reload during unlogged Onyxia fight must not rewrite earlier wipe to kill")

    -- Scenario 2 (unrelated ENCOUNTER_END before unlogged Onyxia win): earlier wipe stays sealed.
    local s2 = recap_client("Lead", {prefs = {recap = {next = 2, pulls = {{
        id = 1, number = 1, boss = "Onyxia", result = "live", deaths = {}, bres = {},
        key = RaidTools.pull_key(1084, 9), started_at = 1700000000 - 60, log_on = true,
    }}}}})
    s2.api.time = function() return 1700000000 end
    s2.api.LoggingCombat = function() return false end
    start(s2)
    s2.rt:on_event("ENCOUNTER_END", 663, "Lucifron", 9, 40, 0)
    finish(s2, true)
    equal(#pulls_of(s2), 1, "unrelated ENCOUNTER_END + unlogged win adds no pull")
    equal(pulls_of(s2)[1].result, "wipe", "unrelated ENCOUNTER_END before unlogged Onyxia win must not rewrite earlier wipe to kill")

    -- Scenario 3 (disable Recap before next unlogged pull when previous pull has no end event): earlier pull closes as wipe and stays sealed.
    local s3 = recap_client("Lead")
    s3.api.time = function() return 1700000000 end
    s3.api.LoggingCombat = function() return true end
    start(s3)
    equal(#pulls_of(s3), 1)
    equal(pulls_of(s3)[1].result, "live")
    s3.enabled.recap = false
    s3.api.LoggingCombat = function() return false end
    start(s3)
    finish(s3, true)
    equal(#pulls_of(s3), 1, "disabled Recap next pull adds no pull")
    equal(pulls_of(s3)[1].result, "wipe", "disabling Recap before next unlogged pull must close previous pull as wipe and never settle it to kill")

    -- An unlogged pull that never received ENCOUNTER_END must not break late settlement of a later logged pull.
    c.inside = true
    start(c)
    logging = true
    start(c)
    assert(c.rt.live_pull ~= nil, "subsequent logged pull starts cleanly")
    step(c, 30)
    c.inside = false
    c.rt:on_event("PLAYER_ENTERING_WORLD")
    local logged_pull = pulls_of(c)[2]
    equal(logged_pull.result, "wipe", "logged pull closed late on spirit release")
    finish(c, true)
    equal(logged_pull.result, "kill", "later logged pull still settles late kill cleanly")
    equal(pulls_of(c)[1].result, "wipe", "earlier wipe remains untouched")

    -- Genuine mid-fight reload (no ENCOUNTER_START after load) still settles cleanly even if LoggingCombat() is off.
    local reload_pull = {
        id = 1, number = 1, boss = "Onyxia", result = "live", deaths = {}, bres = {},
        key = RaidTools.pull_key(1084, 9), started_at = 1700000000 - 60, log_on = true,
    }
    local rel = recap_client("Lead", {prefs = {recap = {next = 2, pulls = {reload_pull}}}})
    rel.api.time = function() return 1700000000 end
    rel.api.LoggingCombat = function() return false end
    equal(pulls_of(rel)[1].result, "wipe", "reloaded pull starts closed as late wipe")
    finish(rel, true)
    equal(pulls_of(rel)[1].result, "kill", "genuine mid-fight reload still settles to kill")
end)

-- ----- Planned raid groups
local function plan_event(list, extra)
    local options, order = {}, {}
    for _, row in ipairs(list) do
        local id = row.option or "dps"
        if not options[id] then options[id] = {id = id, confirmed_rows = {}}; order[#order + 1] = options[id] end
        table.insert(options[id].confirmed_rows, {name = row.name, seq = row.seq or (#options[id].confirmed_rows + 1), class = row.class or "",
            seat = row.seat or "", group = row.group,
            character = row.character or (not row.unlinked and row.name or nil)})
    end
    local event = {id = "aaaaaaaaaaaaaaaa", kind = "raid", status = "published", title = "Karazhan", starts_at = 1000, ends_at = 2000,
        local_date = "2026-12-10", local_time = "19:30", options = order}
    for k, v in pairs(extra or {}) do event[k] = v end
    return event
end
local function names_of(plan, g)
    local out = {}
    for _, row in ipairs(plan.groups[g]) do out[#out + 1] = row.name end
    return table.concat(out, ",")
end

test("planned groups: the next raid, a chosen raid and no raid", function()
    local a = plan_event({{name = "A", class = "mage", seat = "ranged"}}, {id = "aaaaaaaaaaaaaaaa", starts_at = 3000, ends_at = 4000})
    local b = plan_event({{name = "B", class = "mage", seat = "ranged"}}, {id = "bbbbbbbbbbbbbbbb", starts_at = 1000, ends_at = 2000})
    local cancelled = plan_event({{name = "C", class = "mage"}}, {id = "cccccccccccccccc", starts_at = 500, ends_at = 600, status = "cancelled"})
    local dungeon = plan_event({{name = "D", class = "mage"}}, {id = "dddddddddddddddd", starts_at = 400, ends_at = 450, kind = "dungeon"})
    local events = {a, b, cancelled, dungeon}
    equal(RaidTools.build_planned_groups(events, {}, nil).event.id, b.id, "the soonest raid that is not cancelled")
    equal(RaidTools.build_planned_groups(events, {}, a.id).event.id, a.id, "a chosen raid")
    equal(RaidTools.build_planned_groups(events, {}, "zzzzzzzzzzzzzzzz").event.id, b.id, "an unknown raid falls back to the next one")
    equal(RaidTools.build_planned_groups(events, {}, nil, {now = 2500}).event.id, a.id, "a raid that is over is skipped")
    equal(RaidTools.build_planned_groups({dungeon, cancelled}, {}, nil), nil, "no raid, no plan")
    equal(RaidTools.build_planned_groups({}, {}, nil), nil)
    equal(#RaidTools.planned_events(events, 2500), 1)
end)

test("planned groups: a member raid group is not the default raid, but it can be chosen and is the default when it is the only raid", function()
    local member = plan_event({{name = "M", class = "mage", seat = "ranged"}}, {id = "aaaaaaaaaaaaaaaa", starts_at = 1000, ends_at = 2000, unofficial = true})
    local guild = plan_event({{name = "G", class = "mage", seat = "ranged"}}, {id = "bbbbbbbbbbbbbbbb", starts_at = 3000, ends_at = 4000})
    local events = {member, guild}
    equal(RaidTools.build_planned_groups(events, {}, nil).event.id, guild.id, "the guild raid is the default, though the member group starts first")
    equal(RaidTools.build_planned_groups(events, {}, member.id).event.id, member.id, "a member raid group can still be chosen")
    equal(RaidTools.build_planned_groups({member}, {}, nil).event.id, member.id, "with no guild raid, the member group is what there is")
    equal(#RaidTools.planned_events(events), 2, "both stay in the list to choose from")
end)

test("planned groups: a saved group is kept, the rest fill in role order, and melee and ranged do not share a group", function()
    local rows = {
        {name = "Tankone", class = "warrior", option = "tank"}, {name = "Tanktwo", class = "druid", option = "tank"},
        {name = "Healone", class = "priest", option = "healer"}, {name = "Healtwo", class = "paladin", option = "healer"}, {name = "Healthree", class = "shaman", option = "healer"},
    }
    for i = 1, 6 do rows[#rows + 1] = {name = "Melee" .. i, class = i % 2 == 0 and "rogue" or "warrior", seat = "melee"} end
    for i = 1, 4 do rows[#rows + 1] = {name = "Range" .. i, class = "mage", seat = "ranged"} end
    rows[#rows + 1] = {name = "Saved", class = "hunter", seat = "ranged", group = 7}
    local plan = RaidTools.build_planned_groups({plan_event(rows)}, {}, nil)
    equal(plan.group_of.saved, 7, "a saved group puts the player there")
    equal(plan.edited_locally, false)
    equal(names_of(plan, 1), "Tankone,Tanktwo,Healone,Healtwo,Healthree", "tanks and healers first")
    equal(names_of(plan, 2), "Melee1,Melee2,Melee3,Melee4,Melee5")
    equal(names_of(plan, 3), "Melee6")
    equal(names_of(plan, 4), "Range1,Range2,Range3,Range4", "ranged start in a new group, not behind the melee")
    equal(names_of(plan, 7), "Saved")
    for g = 1, 8 do
        local melee, ranged = false, false
        for _, row in ipairs(plan.groups[g]) do
            melee = melee or row.role == "melee"
            ranged = ranged or row.role == "ranged"
        end
        assert(not (melee and ranged), "group " .. g .. " mixes melee and ranged")
        assert(#plan.groups[g] <= 5)
    end
    equal(#plan.overflow, 0)
    equal(#plan.rows, 16)
end)

test("planned groups: the role comes from the sign-up, the seat, the roster and then the class", function()
    local rows = {
        {name = "Bear", class = "druid", option = "tank"}, {name = "Cat", class = "druid", seat = "melee"}, {name = "Owl", class = "druid", seat = "ranged"},
        {name = "Priest", class = "priest"}, {name = "Roster", class = "paladin"}, {name = "Rogue", class = "rogue"}, {name = "Unknown", class = ""},
    }
    local plan = RaidTools.build_planned_groups({plan_event(rows)}, {}, nil, {sources = {roster = {roster = "tank"}}})
    local role = {}
    for _, row in ipairs(plan.rows) do role[row.name] = row.role end
    equal(role.Bear, "tank"); equal(role.Cat, "melee"); equal(role.Owl, "ranged"); equal(role.Priest, "healer")
    equal(role.Roster, "tank", "the roster says tank"); equal(role.Rogue, "melee", "a Rogue with no seat is melee"); equal(role.Unknown, "ranged")
    local names = plan_event({{name = "Plain"}}, {})
    names.options = {{id = "dps", confirmed = {"Old", "Older"}}}
    equal(#RaidTools.build_planned_groups({names}, {}, nil).rows, 2, "a file with names and no rows still plans")
end)

test("planned groups: a group holds five, the rest are listed as overflow, and a full saved group sends the player to the fill", function()
    local rows = {}
    for i = 1, 41 do rows[i] = {name = "P" .. i, class = "mage", seat = "ranged"} end
    local plan = RaidTools.build_planned_groups({plan_event(rows)}, {}, nil)
    equal(#plan.overflow, 1)
    for g = 1, 8 do equal(#plan.groups[g], 5) end
    local saved = {}
    for i = 1, 6 do saved[i] = {name = "S" .. i, class = "mage", seat = "ranged", group = 2} end
    plan = RaidTools.build_planned_groups({plan_event(saved)}, {}, nil)
    equal(#plan.groups[2], 5, "the sixth player of a saved group does not fit")
    equal(plan.group_of.s6, 1, "and goes to the first group with room")
end)

test("planned groups: local moves are kept on this PC, flag the plan, and Reset plan brings the saved plan back", function()
    local rows = {{name = "Ann", class = "warrior", option = "tank", group = 1}, {name = "Bob", class = "priest", option = "healer", group = 1},
        {name = "Cy", class = "mage", seat = "ranged", group = 2}}
    local event = plan_event(rows)
    local prefs = {}
    local plan = RaidTools.build_planned_groups({event}, prefs, nil)
    equal(plan.edited_locally, false)
    local map = assert(RaidTools.plan_edit(plan, "Ann", "Cy"))
    equal(map.ann, 2); equal(map.cy, 1); equal(map.bob, 1)
    prefs.planned_groups = {[event.id] = map}
    plan = RaidTools.build_planned_groups({event}, prefs, nil)
    equal(plan.edited_locally, true, "You changed the plan on this PC.")
    equal(plan.group_of.ann, 2); equal(plan.group_of.cy, 1)
    equal(names_of(plan, 1), "Bob,Cy")
    map = assert(RaidTools.plan_edit(plan, "Bob", nil, 5))
    equal(map.bob, 5)
    local none, why = RaidTools.plan_edit(plan, "Bob", nil, 9)
    equal(none, nil); equal(why, "missing")
    none, why = RaidTools.plan_edit(plan, "Nobody", nil, 3)
    equal(why, "missing")
    -- A full group refuses a move to an empty row.
    local full = {}
    for i = 1, 5 do full[i] = {name = "F" .. i, class = "mage", seat = "ranged", group = 3} end
    full[6] = {name = "Extra", class = "mage", seat = "ranged", group = 4}
    local fullplan = RaidTools.build_planned_groups({plan_event(full)}, {}, nil)
    none, why = RaidTools.plan_edit(fullplan, "Extra", nil, 3)
    equal(why, "full")
    -- Reset plan: the local entry goes, and the saved groups come back.
    prefs.planned_groups[event.id] = nil
    plan = RaidTools.build_planned_groups({event}, prefs, nil)
    equal(plan.edited_locally, false)
    equal(plan.group_of.ann, 1); equal(plan.group_of.cy, 2)
    -- A local plan for a player who left the sign-ups is ignored, and a new sign-up is placed.
    prefs.planned_groups[event.id] = {ann = 4, ghost = 4}
    event.options[1].confirmed_rows[#event.options[1].confirmed_rows + 1] = {name = "Newcomer", character = "Newcomer", seq = 9, class = "mage", seat = "ranged"}
    plan = RaidTools.build_planned_groups({event}, prefs, nil)
    equal(plan.group_of.ann, 4); equal(plan.group_of.ghost, nil); assert(plan.group_of.newcomer, "a new sign-up is placed")
end)

test("planned groups: the live raid is compared with the plan, and each out-of-place player shows its planned group", function()
    local plan = RaidTools.build_planned_groups({plan_event({{name = "Ann", group = 1}, {name = "Bob", group = 2}, {name = "Cy", group = 3}})}, {}, nil)
    local members = {{name = "Ann", subgroup = 1}, {name = "Bob-Forever", subgroup = 1}, {name = "Cy", subgroup = 3}, {name = "Stranger", subgroup = 4}}
    equal(RaidTools.plan_diff(members, plan), 1)
    equal(members[1].planned_group, nil); equal(members[2].planned_group, 2, "a realm in the name is ignored")
    equal(members[3].planned_group, nil); equal(members[4].planned_group, nil, "a player who did not sign up has no planned group")
    members[2].subgroup = 2
    equal(RaidTools.plan_diff(members, plan), 0)
    equal(members[2].planned_group, nil, "the mark goes when the player is in place")
    equal(RaidTools.plan_diff(members, nil), 0)
end)

local function simulate(members, ops)
    local at, byindex = {}, {}
    for _, m in ipairs(members) do at[m.index] = m.subgroup; byindex[m.index] = m end
    local function counts()
        local n = {}
        for _, g in pairs(at) do n[g] = (n[g] or 0) + 1 end
        return n
    end
    for _, op in ipairs(ops) do
        if op.kind == "set" then
            assert((counts()[op.group] or 0) < 5, "a set into a full group: " .. op.name)
            at[op.index] = op.group
        else
            at[op.index], at[op.other] = at[op.other], at[op.index]
        end
    end
    return at
end

test("apply layout: the moves use a free place when there is one, and a swap when the group is full", function()
    local rows = {{name = "A", group = 2}, {name = "B", group = 1}, {name = "C", group = 3}}
    local plan = RaidTools.build_planned_groups({plan_event(rows)}, {}, nil)
    local members = {{name = "A", index = 1, subgroup = 1}, {name = "B", index = 2, subgroup = 1}, {name = "C", index = 3, subgroup = 1}}
    local ops = RaidTools.layout_moves(members, plan)
    equal(#ops, 2)
    equal(ops[1].kind, "set"); equal(ops[1].index, 1); equal(ops[1].group, 2)
    equal(ops[2].kind, "set"); equal(ops[2].index, 3); equal(ops[2].group, 3)
    -- Two full groups: A and F trade places with one swap.
    members, rows = {}, {}
    for i = 1, 10 do
        local name = string.char(64 + i)
        members[i] = {name = name, index = i, subgroup = i <= 5 and 1 or 2}
        rows[i] = {name = name, group = members[i].subgroup}
    end
    rows[1].group, rows[6].group = 2, 1
    plan = RaidTools.build_planned_groups({plan_event(rows)}, {}, nil)
    ops = RaidTools.layout_moves(members, plan)
    equal(#ops, 1)
    equal(ops[1].kind, "swap"); equal(ops[1].index, 1); equal(ops[1].other, 6)
    -- A full target group with a player who is not in the plan: that player is swapped out.
    members[6].name = "Stranger"
    rows[6] = {name = "Z", group = 5}
    plan = RaidTools.build_planned_groups({plan_event(rows)}, {}, nil)
    ops = RaidTools.layout_moves(members, plan)
    local at = simulate(members, ops)
    equal(at[1], 2, "A is in group 2")
    equal(#RaidTools.layout_moves(members, nil), 0)
end)

test("apply layout: a longer cycle of full groups ends with every planned player in the planned group", function()
    local members, rows = {}, {}
    for i = 1, 15 do
        local name = "M" .. i
        members[i] = {name = name, index = i, subgroup = math.floor((i - 1) / 5) + 1}
    end
    -- Group 1 -> 2 -> 3 -> 1 for one player each, and two players that swap.
    local target = {}
    for i = 1, 15 do target[i] = members[i].subgroup end
    target[1], target[6], target[11] = 2, 3, 1
    target[2], target[3] = 1, 1
    target[7], target[12] = 3, 2
    for i = 1, 15 do rows[i] = {name = "M" .. i, group = target[i]} end
    local plan = RaidTools.build_planned_groups({plan_event(rows)}, {}, nil)
    for i = 1, 15 do equal(plan.group_of["m" .. i], target[i]) end
    local ops = RaidTools.layout_moves(members, plan)
    local at = simulate(members, ops)
    for i = 1, 15 do equal(at[i], target[i], "player " .. i) end
end)

local function plan_clients(name, plan_rows_list, roster, opts)
    opts = opts or {}
    opts.roster = roster
    local c = make_client(name, opts)
    c.events = {plan_event(plan_rows_list)}
    return c
end
local function ten()
    local roster = {}
    for i = 1, 10 do
        roster[i] = {name = string.char(64 + i), rank = i == 1 and 2 or 0, class = "MAGE", subgroup = i <= 5 and 1 or 2}
    end
    return roster
end

test("apply layout: the lead moves the raid into the plan, with sets and swaps, and it stops in combat", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Bee", rank = 0, class = "DRUID"}, {name = "Cat", rank = 0, class = "MAGE"},
        {name = "Fern", rank = 0, class = "DRUID"}}
    local rows = {{name = "Lead", group = 1}, {name = "Bee", group = 2}, {name = "Cat", group = 2}, {name = "Fern", group = 3}}
    local lead = plan_clients("Lead", rows, roster)
    local data = lead.rt.group_data()
    equal(data.off, 3, "three players are not in the planned group")
    equal(data.hint, "3 players are not in their planned group.")
    equal(data.can_move, true)
    lead.rt.actions.apply_layout()
    equal(#lead.moves, 3)
    equal(lead.moves[1][1], "set"); equal(lead.moves[1][2], 2); equal(lead.moves[1][3], 2)
    equal(lead.moves[3][2], 4); equal(lead.moves[3][3], 3)
    assert(lead.msgs[#lead.msgs]:find("Moved 3 players to the planned groups.", 1, true), lead.msgs[#lead.msgs])
    lead.clock = lead.clock + 1
    equal(lead.rt.group_data().off, 0)
    equal(lead.rt.group_data().hint, nil, "no status line when the raid is in place")
    lead.rt.actions.apply_layout()
    equal(#lead.moves, 3, "nothing more to move")
    assert(lead.msgs[#lead.msgs]:find("Everyone is in the planned group.", 1, true))
    -- A swap between two full groups.
    local full = ten()
    local list = {}
    for i, m in ipairs(full) do list[i] = {name = m.name, group = m.subgroup} end
    list[1].group, list[6].group = 2, 1
    local swapper = plan_clients("A", list, full)
    swapper.rt.actions.apply_layout()
    equal(#swapper.moves, 1)
    equal(swapper.msgs[#swapper.msgs], "Moved 2 players to the planned groups.")
    equal(swapper.moves[1][1], "swap"); equal(swapper.moves[1][2], 1); equal(swapper.moves[1][3], 6)
    -- In combat nothing moves, and a raider cannot apply.
    local fight = plan_clients("Lead", rows, roster, {combat = true})
    fight.rt.actions.apply_layout()
    equal(#fight.moves, 0)
    equal(fight.msgs[#fight.msgs], "Wait for combat to end.")
    local raider = plan_clients("Bee", rows, roster)
    raider.rt.actions.apply_layout()
    equal(#raider.moves, 0)
    equal(raider.msgs[#raider.msgs], "You need raid lead or assist to move players.")
end)

test("planned view: the guild plan appears only for an official non-optional 40-player raid", function()
    local lead = plan_clients("Lead", {{name = "Lead"}}, {{name = "Lead", rank = 2, class = "MAGE"}})
    lead.rt.groups = {mode = "planned"}
    local e = lead.events[1]
    e.unofficial, e.optional = false, false
    e.options[1].capacity = 40
    assert(lead.rt.group_data().title:find("Plan: Onyx + Amber", 1, true))
    for _, change in ipairs({{key = "optional", value = true}, {key = "unofficial", value = true}, {key = "capacity", value = 20}, {key = "capacity"}, {key = "optional"}, {key = "unofficial"}}) do
        e.unofficial, e.optional, e.options[1].capacity = false, false, 40
        if change.key == "capacity" then e.options[1].capacity = change.value else e[change.key] = change.value end
        assert(not lead.rt.group_data().title:find("Plan: Onyx + Amber", 1, true), change.key)
    end
end)

test("planned view: groups and buffs come from the plan, a move changes both groups, and nothing moves in the game", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Shay", rank = 0, class = "SHAMAN"}, {name = "Cat", rank = 0, class = "MAGE"}}
    local rows = {{name = "Lead", class = "warrior", seat = "melee", group = 1}, {name = "Shay", class = "shaman", seat = "melee", group = 1},
        {name = "Cat", class = "mage", seat = "ranged", group = 2}, {name = "Plan", class = "rogue", seat = "melee", group = 2}}
    local lead = plan_clients("Lead", rows, roster)
    lead.rt.groups = {mode = "planned"}
    local data = lead.rt.group_data()
    equal(data.mode, "planned")
    assert(data.title:find("Karazhan", 1, true) and data.title:find("Dec 10 19:30", 1, true) and not data.title:find("Planned", 1, true), data.title)
    equal(#data.groups[1], 2); equal(#data.groups[2], 2)
    equal(data.hint, "Pre-raid layout from confirmed sign-ups.")
    local function keys(g)
        local out = {}
        for _, e in ipairs(data.coverage.groups[g] or {}) do out[e.buff.key] = e.state end
        return out
    end
    equal(keys(1).windfury, "ready", "the Shaman is planned in group 1")
    equal(keys(2).windfury, nil)
    equal(data.groups[1][1].tq_role_source, "signup", "the role of a planned player")
    -- Move the Shaman to group 2 in the plan: the buff follows.
    local view = lead.rt.groups
    local shay
    for _, m in ipairs(data.groups[1]) do if m.name == "Shay" then shay = m end end
    lead.rt.actions.group_click(shay, 1)
    lead.rt.actions.group_click(nil, 2)
    lead.clock = lead.clock + 1
    data = lead.rt.group_data()
    equal(keys(1).windfury, nil, "the Shaman left group 1 in the plan")
    equal(keys(2).windfury, "ready")
    equal(data.plan.edited_locally, true)
    assert(data.hint:find("Local changes saved.", 1, true), data.hint)
    equal(#lead.moves, 0, "the plan never moves a player in the game")
    -- The live view is not changed by the plan.
    view.mode = "now"
    equal(lead.rt.group_data().groups[1][2].subgroup, 1)
    -- Reset plan.
    view.mode = "planned"
    lead.rt.actions.reset_plan()
    lead.clock = lead.clock + 1
    data = lead.rt.group_data()
    equal(data.plan.edited_locally, false)
    equal(data.plan.group_of.shay, 1)
    equal(lead.prefs.planned_groups[data.plan.event.id], nil)
    -- A click on a full group is refused with a line.
    local roster5 = {}
    local rows5 = {}
    for i = 1, 6 do roster5[i] = {name = "R" .. i, rank = i == 1 and 2 or 0, class = "MAGE"}; rows5[i] = {name = "R" .. i, class = "mage", seat = "ranged", group = i <= 5 and 1 or 2} end
    local crowd = plan_clients("R1", rows5, roster5)
    crowd.rt.groups = {mode = "planned"}
    local d = crowd.rt.group_data()
    crowd.rt.actions.group_click(d.groups[2][1], 2)
    crowd.rt.actions.group_click(nil, 1)
    equal(crowd.msgs[#crowd.msgs], "Group 1 is full. Move one player out first.")
    -- With no raid event the view says so and has no groups.
    local empty = plan_clients("Lead", rows, roster)
    empty.events = {}
    empty.rt.groups = {mode = "planned"}
    data = empty.rt.group_data()
    equal(data.title, "No raid sign-ups to plan from.")
    equal(next(data.groups), nil)
    equal(data.can_invite, false)
end)

test("planned view: the next raid button cycles through the raids", function()
    local lead = plan_clients("Lead", {{name = "Lead", class = "warrior"}}, {{name = "Lead", rank = 2, class = "WARRIOR"}})
    lead.events[2] = plan_event({{name = "Lead", class = "warrior"}}, {id = "bbbbbbbbbbbbbbbb", starts_at = 5000, ends_at = 6000, title = "Gruul"})
    lead.rt.groups = {mode = "planned"}
    local data = lead.rt.group_data()
    equal(data.plan_choices, 2); equal(data.plan.event.title, "Karazhan")
    lead.rt.actions.next_plan()
    equal(lead.rt.group_data().plan.event.title, "Gruul")
    lead.rt.actions.next_plan()
    equal(lead.rt.group_data().plan.event.title, "Karazhan")
end)

test("invite confirmed: only sign-ups that are not in the raid get an invite, a party becomes a raid first", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Assist", rank = 1, class = "PRIEST"}}
    local rows = {{name = "Lead", class = "warrior"}, {name = "Assist", class = "priest", option = "healer"}, {name = "Zed", class = "mage", seat = "ranged"},
        {name = "Yara", class = "warrior", option = "tank"}, {name = "Bad|name", class = "mage"}}
    local lead = plan_clients("Lead", rows, roster)
    equal(lead.rt.group_data().can_invite, true)
    lead.rt.actions.invite_confirmed()
    equal(table.concat(lead.invites, ","), "Yara,Zed", "tank first, then the rest, and no one who is in the raid")
    equal(lead.converts, 0, "a raid does not convert")
    equal(lead.msgs[#lead.msgs], "Invited 2 players.")
    lead.rt.actions.invite_confirmed()
    equal(#lead.invites, 4, "a second click invites again: the players are still not in")
    -- A raider cannot invite, and combat blocks.
    local raider = plan_clients("Assist", rows, roster)
    raider.roster[2].rank = 0
    raider.rt.clear_roster_cache()
    equal(raider.rt.group_data().can_invite, false)
    raider.rt.actions.invite_confirmed()
    equal(#raider.invites, 0)
    equal(raider.msgs[#raider.msgs], "You need raid lead or assist to invite players.")
    local fight = plan_clients("Lead", rows, roster, {combat = true})
    fight.rt.actions.invite_confirmed()
    equal(#fight.invites, 0)
    equal(fight.msgs[#fight.msgs], "Wait for combat to end.")
    -- Everyone is in: nothing to invite.
    local all = plan_clients("Lead", {{name = "Lead"}, {name = "Assist"}}, roster)
    all.rt.actions.invite_confirmed()
    equal(#all.invites, 0)
    equal(all.msgs[#all.msgs], "Everyone who signed up is already in the raid.")
    -- A party: it converts to a raid first, unless the switch is off.
    local party = plan_clients("Lead", rows, roster, {party = true})
    party.rt.actions.invite_confirmed()
    equal(party.converts, 1)
    equal(#party.invites, 0, "the invites wait for the raid")
    equal(#party.rt.pending_invites, 3, "in a party all the sign-ups but you wait for the invite")
    local manual = plan_clients("Lead", rows, roster, {party = true, prefs = {auto_convert_raid = false}})
    manual.rt.actions.invite_confirmed()
    equal(manual.converts, 0)
    equal(#manual.invites, 3)
end)

test("planned groups: the demo raid has a plan, its edits stay in memory, and the demo changes no setting", function()
    local demo = make_client("Lead", {demo = true})
    demo.rt.groups = {mode = "planned"}
    local data = demo.rt.group_data()
    assert(data.title:find("Demo raid night", 1, true), data.title)
    equal(data.plan_choices, 1)
    local g1 = data.groups[1][1]
    demo.rt.actions.group_click(g1, 1)
    demo.rt.actions.group_click(nil, 8)
    equal(next(demo.prefs), nil, "the demo writes nothing to the settings")
    demo.clock = demo.clock + 1
    equal(demo.rt.group_data().plan.group_of[RaidTools.plan_key(g1.name)], 8)
    demo.rt.groups.mode = "now"
    demo.rt.actions.apply_layout()
    assert(demo.msgs[#demo.msgs]:find("Demo: moved", 1, true), demo.msgs[#demo.msgs])
    equal(#demo.moves, 0, "the demo calls no game function")
    demo.rt.actions.invite_confirmed()
    equal(#demo.invites, 0)
end)

test("planned groups: a name with a doubled pipe keeps it doubled, so it never starts a color code, and it is never invited", function()
    local plan = RaidTools.build_planned_groups({plan_event({{name = "||cffff0000Evil||r", class = "mage", seat = "ranged"}, {name = "Ann", class = "mage", seat = "ranged"}})}, {}, nil)
    local found
    for _, row in ipairs(plan.rows) do if row.name == "||cffff0000Evil||r" then found = true end end
    assert(found, "the name is not unescaped")
    for _, m in ipairs(RaidTools.planned_members(plan)) do
        equal(m.name:gsub("||", ""):find("|", 1, true), nil, "every pipe of " .. m.name .. " is doubled")
    end
    equal(table.concat(RaidTools.plan_invites(plan, {}, "Lead"), ","), "Ann")
end)

test("planned groups: a ranged sign-up fills a free place in a lower group after a melee sign-up closed the groups above", function()
    local rows = {}
    for g = 1, 7 do rows[#rows + 1] = {name = "R" .. g, class = "mage", seat = "ranged", group = g} end
    rows[#rows + 1] = {name = "Mel", class = "warrior", seat = "melee"}
    for i = 1, 5 do rows[#rows + 1] = {name = "P" .. i, class = "mage", seat = "ranged"} end
    local plan = RaidTools.build_planned_groups({plan_event(rows)}, {}, nil)
    equal(#plan.overflow, 0, "nobody overflows while places are free")
    equal(plan.group_of.mel, 8, "the melee player takes the first group with no ranged player")
    equal(plan.group_of.p1, 1); equal(plan.group_of.p5, 2)
    for _, list in ipairs(plan.groups) do
        local melee, ranged = false, false
        for _, m in ipairs(list) do if m.role == "melee" then melee = true elseif m.role == "ranged" then ranged = true end end
        assert(not (melee and ranged), "a group never mixes melee and ranged")
    end
end)

test("planned groups: the game name of the character is the name of the plan, and the Discord name is display only", function()
    local rows = {{name = "Ana", character = "Ana X", class = "mage", group = 2}, {name = "Bo", unlinked = true, class = "rogue", seat = "melee", group = 2}}
    local plan = RaidTools.build_planned_groups({plan_event(rows)}, {}, nil, {sources = {overrides = {}, roster = {["ana x"] = "healer"}}})
    equal(plan.group_of["ana x"], 2, "the plan is keyed by the character")
    equal(plan.group_of.ana, nil)
    equal(plan.groups[2][2].name, "Bo", "no character: the Discord name shows")
    equal(plan.group_of.bo, nil, "and it matches nobody")
    equal(plan.rows[1].name, "Ana X")
    equal(plan.rows[1].role, "healer", "the roster knows the character, not the Discord name")
    local members = {{name = "Ana X", index = 1, subgroup = 1}, {name = "Bo", index = 2, subgroup = 1}}
    equal(RaidTools.plan_diff(members, plan), 1)
    equal(members[1].planned_group, 2)
    local ops = RaidTools.layout_moves(members, plan)
    equal(#ops, 1); equal(ops[1].name, "Ana X")
    equal(table.concat(RaidTools.plan_invites(plan, {{name = "Bo"}}, "Lead"), ","), "Ana X", "an invite asks for the character")
    equal(#RaidTools.plan_invites(plan, {{name = "Ana X"}}, "Lead"), 0)
    local lead = plan_clients("Lead", rows, {{name = "Lead", rank = 2, class = "WARRIOR"}})
    lead.rt.actions.invite_confirmed()
    equal(table.concat(lead.invites, ","), "Ana X", "InviteUnit gets the character name")
end)

test("T3047: a display alias is never invited or moved, and it hides no linked character", function()
    local rows = {{name = "Bo", unlinked = true, class = "rogue", seat = "melee", group = 2, seq = 1},
        {name = "Cy-Lee", unlinked = true, class = "mage", seq = 2}, {name = "Cy", unlinked = true, class = "mage", seq = 3},
        {name = "Other", character = "Cy", class = "mage", group = 3, seq = 4}}
    local plan = RaidTools.build_planned_groups({plan_event(rows)}, {}, nil)
    equal(#plan.rows, 4, "each sign-up stays in the plan")
    local members = {{name = "Bo", index = 1, subgroup = 1}, {name = "Cy", index = 2, subgroup = 1}}
    equal(RaidTools.plan_diff(members, plan), 1, "only the linked character is off plan")
    local ops = RaidTools.layout_moves(members, plan)
    equal(#ops, 1); equal(ops[1].name, "Cy"); equal(ops[1].group, 3)
    equal(table.concat(RaidTools.plan_invites(plan, {}, "Lead"), ","), "Cy", "only a linked character is invited")
    local lead = plan_clients("Lead", rows, {{name = "Lead", rank = 2, class = "WARRIOR"}})
    lead.rt.actions.invite_confirmed()
    equal(table.concat(lead.invites, ","), "Cy")
    local full = plan_clients("Lead", rows, {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Cy", rank = 0, class = "MAGE"}})
    full.rt.actions.invite_confirmed()
    equal(#full.invites, 0)
    assert(full.msgs[#full.msgs]:find("3 sign-ups have no linked character.", 1, true), full.msgs[#full.msgs])
    lead.rt.groups = {mode = "planned"}
    local shown
    for _, m in ipairs(lead.rt.group_data().groups[2] or {}) do if m.name == "Bo" then shown = m end end
    assert(shown, "the alias still shows in its group")
    lead.rt.actions.planned_click(shown)
    lead.rt.actions.planned_click(nil, 5)
    equal(lead.rt.group_data().groups[5][1].name, "Bo", "a local edit still moves the alias in the plan")
end)

test("T3047: a display alias does not take the buffs of the linked character with the same name", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR", subgroup = 1}, {name = "Cy", rank = 0, class = "MAGE", subgroup = 1}}
    local rows = {{name = "Cy", unlinked = true, class = "mage", group = 2, seq = 1},
        {name = "Other", character = "Cy", class = "mage", group = 3, seq = 2}}
    local lead = plan_clients("Lead", rows, roster)
    lead.api.C_UnitAuras = {GetAuraDataByIndex = function(unit, i, filter)
        if filter ~= "HELPFUL" or i > 1 then return nil end
        return {name = "Arcane Intellect"}
    end}
    lead.rt.groups = {mode = "planned"}
    local intellect
    for _, e in ipairs(lead.rt.group_data().coverage.raid) do if e.buff.key == "brilliance" then intellect = e end end
    equal(intellect.total, 1, "only the linked character was scanned")
    equal(intellect.have, 1)
end)

test("planned view: party buffs follow the planned groups, not the auras of the groups of now", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR", subgroup = 1}, {name = "Shay", rank = 0, class = "SHAMAN", subgroup = 1}}
    local rows = {{name = "Lead", class = "warrior", seat = "melee", group = 1}, {name = "Shay", class = "shaman", seat = "melee", group = 2}}
    local lead = plan_clients("Lead", rows, roster)
    lead.api.C_UnitAuras = {GetAuraDataByIndex = function(unit, i, filter)
        if filter ~= "HELPFUL" or i > 1 then return nil end
        return {name = "Windfury Totem"}
    end}
    lead.rt.groups = {mode = "planned"}
    local data = lead.rt.group_data()
    local function state(g)
        for _, e in ipairs(data.coverage.groups[g] or {}) do if e.buff.key == "windfury" then return e.state end end
    end
    equal(state(1), nil, "no Shaman in planned group 1: Windfury is not shown there, though the raid has it up now")
    equal(state(2), "ready", "the Shaman is planned in group 2, and nobody has the aura there yet")
    lead.rt.groups.mode = "now"
    equal(lead.rt.group_data().coverage.groups[1][1].state, "up", "Now still shows the live aura")
end)

test("apply layout: a blocked player does not stop the moves of the others", function()
    -- Two players have the name Dup (two realms): one plan place, group 2 is full, and the second Dup has nobody to swap with.
    local members, rows = {}, {}
    local function add(name, group, want)
        members[#members + 1] = {name = name, index = #members + 1, subgroup = group}
        if want then rows[#rows + 1] = {name = name, group = want, class = "mage", seat = "ranged"} end
    end
    add("Dup", 1, 2)
    add("Dup", 2, nil)
    for i = 1, 4 do add("S" .. i, 2, 2) end
    add("A", 1, 3)
    for i = 1, 3 do add("F" .. i, 1, 1) end
    add("B", 3, 1)
    for i = 1, 4 do add("G" .. i, 3, 3) end
    local plan = RaidTools.build_planned_groups({plan_event(rows)}, {}, nil)
    equal(plan.group_of.dup, 2)
    local ops = RaidTools.layout_moves(members, plan)
    local at = simulate(members, ops)
    equal(at[7], 3, "A reached group 3")
    equal(at[11], 1, "B reached group 1")
    equal(at[1], 1, "the blocked Dup stays")
    equal(#ops, 1)
end)

test("apply layout: a move that needs the room of an earlier move waits for the roster, and the count is by player", function()
    -- Group 2 is full. P wants group 3 (room), Q wants group 2: Q can only move after P left.
    local roster, rows = {{name = "Lead", rank = 2, class = "MAGE", subgroup = 1}}, {{name = "Lead", group = 1, class = "mage", seat = "ranged"}}
    local function add(name, group, want)
        roster[#roster + 1] = {name = name, rank = 0, class = "MAGE", subgroup = group}
        rows[#rows + 1] = {name = name, group = want, class = "mage", seat = "ranged"}
    end
    add("Q", 1, 2); add("P", 2, 3)
    for i = 1, 4 do add("S" .. i, 2, 2) end
    local lead = plan_clients("Lead", rows, roster, {lag = true})
    lead.rt.actions.apply_layout()
    equal(#lead.moves, 1, "only the move that needs no room is made in the first step")
    equal(lead.moves[1][1], "set"); equal(lead.moves[1][2], 3); equal(lead.moves[1][3], 3)
    lead.rt:on_event("GROUP_ROSTER_UPDATE")
    equal(#lead.moves, 1, "the game has not moved P yet: nothing is repeated")
    lead.flush()
    lead.rt:on_event("GROUP_ROSTER_UPDATE")
    equal(#lead.moves, 2, "the next step runs after the roster changed")
    equal(lead.moves[2][2], 2); equal(lead.moves[2][3], 2)
    lead.flush()
    lead.rt:on_event("GROUP_ROSTER_UPDATE")
    equal(lead.msgs[#lead.msgs], "Moved 2 players to the planned groups.")
    equal(lead.rt.layout, nil)
end)

test("apply layout: combat or a lost lead stops the steps that are left", function()
    local roster, rows = {{name = "Lead", rank = 2, class = "MAGE", subgroup = 1}}, {{name = "Lead", group = 1, class = "mage", seat = "ranged"}}
    local function add(name, group, want)
        roster[#roster + 1] = {name = name, rank = 0, class = "MAGE", subgroup = group}
        rows[#rows + 1] = {name = name, group = want, class = "mage", seat = "ranged"}
    end
    add("Q", 1, 2); add("P", 2, 3)
    for i = 1, 4 do add("S" .. i, 2, 2) end
    local lead = plan_clients("Lead", rows, roster, {lag = true})
    lead.rt.actions.apply_layout()
    equal(#lead.moves, 1)
    lead.flush()
    lead.opts.combat = true
    lead.rt:on_event("GROUP_ROSTER_UPDATE")
    equal(#lead.moves, 1, "no move in combat")
    equal(lead.rt.layout, nil, "the steps are dropped")
    assert(lead.msgs[#lead.msgs]:find("Apply layout stopped: combat started.", 1, true), lead.msgs[#lead.msgs])
    -- A game that does not follow: the steps end after a pause.
    lead.opts.combat = false
    local stuck = plan_clients("Lead", rows, roster, {lag = true})
    stuck.rt.actions.apply_layout()
    stuck.clock = stuck.clock + 4
    stuck.rt:on_tick()
    equal(stuck.rt.layout, nil)
    assert(stuck.msgs[#stuck.msgs]:find("The game did not finish the moves.", 1, true), stuck.msgs[#stuck.msgs])
end)

test("invite confirmed: a party waits for the raid before the invites, and a party member is not invited again", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Zed", rank = 0, class = "MAGE"}}
    local rows = {{name = "Lead", class = "warrior"}, {name = "Zed", class = "mage"}, {name = "Yara", class = "rogue"}, {name = "Cy", class = "mage"}}
    local party = plan_clients("Lead", rows, roster, {party = true})
    party.units.party1 = {name = "Zed"}
    party.rt.actions.invite_confirmed()
    equal(party.converts, 1, "the party converts first")
    equal(#party.invites, 0, "no invite in the frame of the conversion")
    party.clock = party.clock + 1
    party.rt:on_tick()
    equal(#party.invites, 0, "the group is not a raid yet")
    party.converted = true
    party.rt.clear_roster_cache()
    party.clock = party.clock + 1
    party.rt:on_tick()
    equal(table.concat(party.invites, ","), "Yara,Cy", "Zed is in the party: only the others are invited")
    equal(#party.rt.pending_invites, 0)
    -- A party that never becomes a raid ends with a line.
    local lost = plan_clients("Lead", rows, roster, {party = true})
    lost.rt.actions.invite_confirmed()
    lost.clock = lost.clock + 61
    lost.rt:on_tick()
    equal(#lost.invites, 0)
    assert(lost.msgs[#lost.msgs]:find("Could not invite", 1, true), lost.msgs[#lost.msgs])
end)

test("invite confirmed: only the party leader invites in a party", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Zed", rank = 0, class = "MAGE"}}
    local rows = {{name = "Lead", class = "warrior"}, {name = "Zed", class = "mage"}, {name = "Yara", class = "rogue"}}
    local member = plan_clients("Lead", rows, roster, {party = true, leader = false})
    equal(member.rt.group_data().can_invite, false, "no button for a party member")
    member.rt.actions.invite_confirmed()
    equal(#member.invites, 0); equal(member.converts, 0)
    equal(member.msgs[#member.msgs], "Only the party leader can invite players.")
    local leader = plan_clients("Lead", rows, roster, {party = true})
    equal(leader.rt.group_data().can_invite, true)
end)

test("invite confirmed: alone with more than 4 invites, 4 go out and the rest wait for the raid", function()
    local rows = {{name = "Lead", class = "warrior"}}
    for i = 1, 6 do rows[#rows + 1] = {name = "P" .. i, class = "mage", seat = "ranged"} end
    local solo = plan_clients("Lead", rows, {{name = "Lead", rank = 2, class = "WARRIOR"}}, {party = true, solo = true})
    solo.rt.actions.invite_confirmed()
    equal(table.concat(solo.invites, ","), "P1,P2,P3,P4", "a party holds 5")
    equal(#solo.rt.pending_invites, 2)
    equal(solo.converts, 0, "nobody is in the group yet")
    solo.clock = solo.clock + 3
    solo.rt:on_tick()
    equal(solo.converts, 0, "still alone")
    solo.joined = true
    solo.roster[2] = {name = "P1", rank = 0, class = "MAGE"}
    solo.clock = solo.clock + 3
    solo.rt:on_tick()
    equal(solo.converts, 1, "someone joined: the group becomes a raid")
    solo.converted = true
    solo.rt.clear_roster_cache()
    solo.clock = solo.clock + 3
    solo.rt:on_tick()
    equal(table.concat(solo.invites, ","), "P1,P2,P3,P4,P5,P6")
end)

test("planned groups: a chosen raid that ended or was cancelled gives way to the next raid", function()
    local a = plan_event({{name = "A", class = "mage"}}, {id = "aaaaaaaaaaaaaaaa", starts_at = 1000, ends_at = 2000})
    local b = plan_event({{name = "B", class = "mage"}}, {id = "bbbbbbbbbbbbbbbb", starts_at = 5000, ends_at = 6000})
    local c = plan_event({{name = "C", class = "mage"}}, {id = "cccccccccccccccc", starts_at = 7000, ends_at = 8000, status = "cancelled"})
    equal(RaidTools.build_planned_groups({a, b, c}, {}, "aaaaaaaaaaaaaaaa", {now = 1500}).event.id, "aaaaaaaaaaaaaaaa")
    equal(RaidTools.build_planned_groups({a, b, c}, {}, "aaaaaaaaaaaaaaaa", {now = 3000}).event.id, "bbbbbbbbbbbbbbbb", "the raid is over")
    equal(RaidTools.build_planned_groups({a, b, c}, {}, "cccccccccccccccc", {now = 3000}).event.id, "bbbbbbbbbbbbbbbb", "the raid is cancelled")
end)

test("planned groups: a click that changes nothing writes no local plan", function()
    local rows = {{name = "A", class = "mage", seat = "ranged", group = 1}, {name = "B", class = "mage", seat = "ranged", group = 1}}
    local plan = RaidTools.build_planned_groups({plan_event(rows)}, {}, nil)
    local map, why = RaidTools.plan_edit(plan, "A", "B", nil)
    equal(map, nil); equal(why, "same")
    map, why = RaidTools.plan_edit(plan, "A", nil, 1)
    equal(map, nil); equal(why, "same")
    assert(RaidTools.plan_edit(plan, "A", nil, 2), "a real move still gives a plan")
    local lead = plan_clients("Lead", {{name = "Lead", class = "warrior", seat = "melee", group = 1}, {name = "Bee", class = "druid", seat = "melee", group = 1}},
        {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Bee", rank = 0, class = "DRUID"}})
    lead.rt.groups = {mode = "planned"}
    local data = lead.rt.group_data()
    lead.rt.actions.group_click(data.groups[1][1], 1)
    lead.rt.actions.group_click(data.groups[1][2], 1)
    equal(lead.prefs.planned_groups, nil, "nothing is saved")
    equal(lead.rt.group_data().plan.edited_locally, false)
    lead.rt.actions.group_click(data.groups[1][1], 1)
    lead.rt.actions.group_click(nil, 1)
    equal(lead.prefs.planned_groups, nil, "the same group is no change either")
end)

test("recap separates a shared cause from a debuff on other players", function()
    local p = {result = "wipe", raid_size = 40, deaths = {}}
    local log = {deaths = {}}
    for i, spell in ipairs({"Fireball", "Fireball", "Frost", "Shadow"}) do
        local name = "Player" .. i
        p.deaths[i] = {name = name, secs = i * 20, debuffs = i > 2 and {"Curse of Doom"} or {}}
        log.deaths[i] = {name = name, t = i * 20000, spell = spell}
    end
    local verdict = RaidTools.recap_verdict(p, {p}, log)
    assert(verdict:find("Fireball killed 2 of the first 4", 1, true), verdict)
    assert(not verdict:find("both with", 1, true), verdict)
    assert(verdict:find("Curse of Doom", 1, true), verdict)
end)

test("recap: only visible early death rows offer details", function()
    local p = {raid_size = 40, deaths = {}}
    for i = 1, 6 do p.deaths[i] = {name = "Player" .. i, secs = i * 20} end
    local tips = RaidTools.strip_marks(p, 140).death_tips
    equal(tips[5].index, 5)
    equal(tips[6].late, false)
    equal(tips[6].index, nil)
end)

test("recap: tank and healer views include uploader cooldowns and consistent overlap status", function()
    local pull = {id = "p1", boss = "Gluth", number = 1, result = "kill", duration = 90, deaths = {}}
    -- Legacy kind = "cd" from older logs still maps into tank/healer views, and close casts show overlap count.
    local l2_legacy = {
        cooldowns = {
            {t = 20000, who = "Tank", spell = "Shield Wall", kind = "cd"},
            {t = 22000, who = "Shaman", spell = "Mana Tide Totem", kind = "cd"},
        },
    }
    local tank_legacy = table.concat(flat(RaidTools.recap_lines(pull, {pull}, {view = "tank", l2 = l2_legacy})), "\n")
    assert(tank_legacy:find("1 defensive used", 1, true), tank_legacy)
    assert(not tank_legacy:find("No defensives used", 1, true), tank_legacy)
    local healer_legacy = table.concat(flat(RaidTools.recap_lines(pull, {pull}, {view = "healer", l2 = l2_legacy})), "\n")
    assert(healer_legacy:find("1 healer CD", 1, true), healer_legacy)
    assert(healer_legacy:find("1 overlap", 1, true), healer_legacy)
    assert(not healer_legacy:find("No overlaps", 1, true), healer_legacy)

    -- New uploader kinds ("def", "util", "heal") also classify cleanly.
    local l2_typed = {
        cooldowns = {
            {t = 10000, who = "Tank", spell = "Shield Wall", kind = "def"},
            {t = 40000, who = "Shaman", spell = "Mana Tide Totem", kind = "util"},
        },
    }
    local tank_typed = table.concat(flat(RaidTools.recap_lines(pull, {pull}, {view = "tank", l2 = l2_typed})), "\n")
    assert(tank_typed:find("1 defensive used", 1, true), tank_typed)
    local healer_typed = table.concat(flat(RaidTools.recap_lines(pull, {pull}, {view = "healer", l2 = l2_typed})), "\n")
    assert(healer_typed:find("1 healer CD", 1, true), healer_typed)
    assert(healer_typed:find("No overlaps", 1, true), healer_typed)
    pull.cds = {ready = {def = 3}, used = {
        {name = "Paladin", ability = "Lay on Hands", group = "def"},
        {name = "Paladin", ability = "Protection", group = "def"},
        {name = "Paladin", ability = "Intervention", group = "def"},
    }}
    local tank = table.concat(flat(RaidTools.recap_lines(pull, {pull}, {view = "tank"})), "\n")
    local healer = table.concat(flat(RaidTools.recap_lines(pull, {pull}, {view = "healer"})), "\n")
    assert(tank:find("No defensives used", 1, true), tank)
    assert(healer:find("3 healer CDs", 1, true), healer)
end)

test("friendly cooldown targets follow casts and appear during active and cooldown states", function()
    local c = make_client("Bee", {in_raid = true})
    c.api.C_Spell = {GetSpellName = function(id) return id == 29166 and "Innervate" or nil end}
    c.rt:on_event("UNIT_SPELLCAST_SENT", "player", "Lead", "cast-1", 29166)
    c.rt:on_event("UNIT_SPELLCAST_SUCCEEDED", "player", "cast-1", 29166)
    c.clock = 101
    c.rt:on_tick()
    equal(c.rt.cds["Bee|innervate"].target, "Lead")
    local function view()
        for _, group in ipairs(c.rt:cooldown_groups(c.clock, true)) do
            for _, row in ipairs(group.rows) do
                if row.tooltip:find("Bee  Innervate", 1, true) then return row end
            end
        end
    end
    local row = view()
    equal(row.state, "active")
    assert(row.has_target and row.tooltip:find(" on Lead", 1, true))
    c.clock = 125
    row = view()
    equal(row.state, "cooldown")
    assert(row.has_target and row.detail:find("Lead", 1, true))
    c.rt:on_event("UNIT_SPELLCAST_SENT", "player", "Old", "cast-2", 29166)
    c.rt:on_event("UNIT_SPELLCAST_FAILED", "player", "cast-2", 29166)
    c.rt:on_event("UNIT_SPELLCAST_SUCCEEDED", "player", "cast-3", 29166)
    c.clock = 126
    c.rt:on_tick()
    equal(c.rt.cds["Bee|innervate"].target, nil)
    c.rt:on_event("UNIT_SPELLCAST_SENT", "player", "Wrong", "cast-4", 29166)
    c.rt:on_event("UNIT_SPELLCAST_SUCCEEDED", "player", "cast-5", 29166)
    c.clock = 127
    c.rt:on_tick()
    equal(c.rt.cds["Bee|innervate"].target, nil)
end)

test("remote cooldown targets use the cast report and clear on a new unknown cast", function()
    local c = make_client("Lead", {in_raid = true})
    c.rt:on_event("CHAT_MSG_ADDON", RaidTools.PREFIX, RaidTools.encode_cast("innervate", 360, "Lead"), "RAID", "Bee")
    local row = c.rt.cds["Bee|innervate"]
    equal(row.target, "Lead")
    local groups = c.rt:cooldown_groups(c.clock, true)
    local shown
    for _, group in ipairs(groups) do
        for _, view in ipairs(group.rows) do
            if view.tooltip:find("Bee  Innervate", 1, true) then shown = view end
        end
    end
    assert(shown and shown.has_target and shown.tooltip:find(" on Lead", 1, true))
    c.rt:on_event("CHAT_MSG_ADDON", RaidTools.PREFIX, RaidTools.encode_cast("innervate", 360), "RAID", "Bee")
    equal(row.target, nil)
    c.rt:on_event("CHAT_MSG_ADDON", RaidTools.PREFIX, RaidTools.encode_cast("kick", 10, "Enemy"), "RAID", "Bee")
    c.prefs.cd_interrupts = true
    groups = c.rt:cooldown_groups(c.clock, true)
    for _, group in ipairs(groups) do
        for _, view in ipairs(group.rows) do
            if view.tooltip:find("Bee  Kick", 1, true) then assert(not view.has_target) end
        end
    end
end)

test("cooldown rendering throttles to 1 Hz on tick mode and does not force 0.1s ticks", function()
    local c = make_client("Lead", {in_raid = true})
    c.clock = 100.0
    local cd_renders = 0
    c.rt.cooldowns = {
        render = function() cd_renders = cd_renders + 1 end,
    }
    c.rt.cds["Lead|rebirth"] = {player = "Lead", class = "DRUID", key = "rebirth", reported = true, at = 100.0, left = 30, cd = 1800}
    c.rt:render()
    equal(cd_renders, 1, "initial non-tick render updates cooldowns")
    -- Sub-second ticks within the same whole second skip cooldown re-renders.
    c.clock = 100.2
    c.rt:render(true)
    c.clock = 100.8
    c.rt:render(true)
    equal(cd_renders, 1, "same whole second skips cooldown render")
    -- Crossing into the next whole second renders once.
    c.clock = 101.0
    c.rt:render(true)
    equal(cd_renders, 2, "next whole second renders cooldowns")
    c.clock = 101.5
    c.rt:render(true)
    equal(cd_renders, 2, "second half of 101s skips render")
    -- Toggling interrupt display renders immediately even within the same second.
    c.prefs.cd_interrupts = true
    c.rt:render(true)
    equal(cd_renders, 3, "interrupt toggle renders immediately")
end)

test("demo cooldowns and K1 messages update only cooldowns, not recap, checks, timers, or lead bar", function()
    local c = make_client("Lead", {demo = true})
    c.clock = 200.0
    local counts = {cd = 0, recap = 0, checks = 0, timers = 0, bar = 0}
    c.rt.cooldowns = {render = function() counts.cd = counts.cd + 1 end}
    c.rt.recap = {panel = {IsVisible = function() return true end}, render = function() counts.recap = counts.recap + 1 end}
    c.rt.checks = {panel = {IsVisible = function() return true end}, render = function() counts.checks = counts.checks + 1 end}
    c.rt.timers = {frame = {Hide = function() end}, render = function() counts.timers = counts.timers + 1 end}
    c.rt.bar = {frame = {Show = function() end, Hide = function() end, IsShown = function() return true end}, render = function() counts.bar = counts.bar + 1 end}
    c.rt:render()
    equal(counts.recap, 1, "initial render draws recap")
    equal(counts.checks, 1, "initial render draws checks")
    equal(counts.timers, 1, "initial render draws timers")
    equal(counts.bar, 1, "initial render draws bar")
    -- Advance 20s of demo ticks (crosses initial setup + multiple 6s demo casts).
    for s = 1, 20 do
        c.clock = 200.0 + s
        c.rt:on_tick()
    end
    equal(counts.recap, 1, "demo cooldown ticks never re-render recap")
    equal(counts.checks, 1, "demo cooldown ticks never re-render checks")
    equal(counts.timers, 1, "demo cooldown ticks never re-render timers")
    equal(counts.bar, 1, "demo cooldown ticks never re-render lead bar")
    assert(counts.cd >= 20, "cooldowns still tick at 1 Hz: " .. tostring(counts.cd))

    -- Live raid K1 cast broadcast updates only cooldowns and renders once, not twice.
    local live = make_client("Lead", {in_raid = true})
    live.clock = 300.0
    local lcounts = {cd = 0, recap = 0, bar = 0}
    live.rt.cooldowns = {render = function() lcounts.cd = lcounts.cd + 1 end}
    live.rt.recap = {panel = {IsVisible = function() return true end}, render = function() lcounts.recap = lcounts.recap + 1 end}
    live.rt.bar = {frame = {Show = function() end, Hide = function() end, IsShown = function() return true end}, render = function() lcounts.bar = lcounts.bar + 1 end}
    live.rt:render()
    lcounts.cd, lcounts.recap, lcounts.bar = 0, 0, 0
    live.rt:on_event("CHAT_MSG_ADDON", RaidTools.PREFIX, RaidTools.encode_cast("rebirth", 1800), "RAID", "Bee")
    equal(lcounts.cd, 1, "K1 addon message renders cooldowns once")
    equal(lcounts.recap, 0, "K1 addon message does not re-render recap out of a live pull")
    equal(lcounts.bar, 0, "K1 addon message does not re-render lead bar")
end)

test("solo idle ticks cache false bar visibility and do not re-read raid roster every tick", function()
    local c = make_client("Solo", {solo = true, party = true, roster = {}})
    c.clock = 100.0
    local roster_reads = 0
    local orig_in_raid = c.api.IsInRaid
    c.api.IsInRaid = function() roster_reads = roster_reads + 1; return orig_in_raid() end
    c.rt.bar = {frame = {Show = function() end, Hide = function() end, IsShown = function() return false end}, render = function() end}
    c.rt:render()
    roster_reads = 0
    for s = 1, 20 do
        c.clock = 100.0 + s * 0.5
        c.rt:on_tick()
    end
    equal(roster_reads, 0, "idle solo ticks do not call Client.read_roster")
end)

test("PLAYER_REGEN_DISABLED never calls protected frame methods on the secure lead bar frame", function()
    local c = make_client("Lead", {in_raid = true})
    local calls = {}
    local function rec(name) return function() calls[#calls + 1] = name end end
    c.rt.bar = {
        frame = {
            Show = rec("Show"),
            Hide = rec("Hide"),
            IsShown = function() return true end,
            EnableMouse = rec("EnableMouse"),
            SetSize = rec("SetSize"),
            SetPoint = rec("SetPoint"),
            ClearAllPoints = rec("ClearAllPoints"),
            StartMoving = rec("StartMoving"),
            StopMovingOrSizing = rec("StopMovingOrSizing"),
        },
        render = function() end,
        set_locked = function() end,
    }
    -- Even before InCombatLockdown flips, PLAYER_REGEN_DISABLED must not call protected frame methods on the lead bar.
    c.opts.combat = false
    c.rt:on_event("PLAYER_REGEN_DISABLED")
    c.opts.combat = true
    c.rt:on_event("PLAYER_REGEN_DISABLED")
    equal(#calls, 0, "entering combat must not call protected methods on lead bar: " .. table.concat(calls, ", "))
end)

test("player-only unit events use RegisterUnitEvent when available so non-player events never enter Lua", function()
    local global_ev, unit_ev = {}, {}
    local api = {
        UIParent = {},
        CreateFrame = function()
            local f = {scripts = {}}
            function f:RegisterEvent(ev) global_ev[ev] = true end
            function f:RegisterUnitEvent(ev, unit) unit_ev[ev] = unit end
            function f:SetScript(k, fn) self.scripts[k] = fn end
            function f:Show() end
            function f:Hide() end
            function f:IsShown() return false end
            function f:GetFrameLevel() return 1 end
            function f:SetFrameLevel() end
            function f:SetPoint() end
            function f:ClearAllPoints() end
            function f:SetSize() end
            function f:SetWidth() end
            function f:SetHeight() end
            function f:SetClampedToScreen() end
            function f:SetMovable() end
            function f:EnableMouse() end
            function f:RegisterForDrag() end
            function f:SetScale() end
            function f:GetScale() return 1 end
            function f:CreateTexture()
                return {SetColorTexture = function() end, SetAllPoints = function() end, SetPoint = function() end,
                    SetSize = function() end, SetWidth = function() end, SetHeight = function() end,
                    SetTexture = function() end, Show = function() end, Hide = function() end, SetTexCoord = function() end}
            end
            function f:CreateFontString()
                return {SetFontObject = function() end, SetJustifyH = function() end, SetPoint = function() end,
                    SetWidth = function() end, SetWordWrap = function() end, SetText = function() end,
                    SetTextColor = function() end, Show = function() end, Hide = function() end, ClearAllPoints = function() end}
            end
            return f
        end,
        GetTime = function() return 100 end,
        time = function() return 1700000000 end,
        UnitName = function() return "Alder" end,
        UnitClass = function() return "Warrior", "WARRIOR" end,
        IsInRaid = function() return false end,
        IsInGroup = function() return false end,
        InCombatLockdown = function() return false end,
        GameFontNormal = {}, GameFontNormalSmall = {}, GameFontHighlightSmall = {}, GameFontDisableSmall = {},
    }
    local prefs = {}
    RaidTools.install(api, {
        prefs = function() return prefs end,
        enabled = function() return true end,
        demo = function() return false end,
        message = function() end,
        player_class = function() return "WARRIOR" end,
    })
    for _, ev in ipairs({"UNIT_AURA", "UNIT_INVENTORY_CHANGED", "UNIT_SPELLCAST_SENT", "UNIT_SPELLCAST_SUCCEEDED"}) do
        equal(unit_ev[ev], "player", ev .. " must use RegisterUnitEvent(..., 'player')")
        equal(global_ev[ev], nil, ev .. " must not register globally when RegisterUnitEvent exists")
    end
end)

-- ----- Saved group layouts

test("layouts: a name is cleaned, a layout comes from the raid or the plan, and the list keeps 10, newest first", function()
    equal(RaidTools.layout_name("  We|d core\n "), "Wed core")
    equal(RaidTools.layout_name(("x"):rep(40)), ("x"):rep(24))
    equal(RaidTools.layout_name(("\195\169"):rep(30)), ("\195\169"):rep(24), "a name is cut between letters, not inside one")
    equal(RaidTools.layout_name("|"), "")
    local members = {{name = "Bee-Realm", subgroup = 2}, {name = "Cat"}, {name = "Odd", subgroup = 9}}
    local raid = RaidTools.make_layout("Now", members, 5)
    equal(raid.groups.bee, 2); equal(raid.groups.cat, 1, "no group means group 1"); equal(raid.groups.odd, nil, "a bad group is left out"); equal(raid.at, 5)
    equal(RaidTools.make_layout("", {{name = "A"}}), nil, "no name, no layout")
    equal(RaidTools.make_layout("Empty", {}), nil, "no players, no layout")
    local plan = RaidTools.build_planned_groups({plan_event({{name = "Lead", class = "warrior", seat = "melee", group = 2}, {name = "Cat", class = "mage", seat = "ranged", group = 3}})}, {}, nil)
    local from_plan = RaidTools.make_layout("Plan", plan, 7)
    equal(from_plan.groups.lead, 2); equal(from_plan.groups.cat, 3)
    local list = {}
    assert(RaidTools.save_layout(list, RaidTools.make_layout("Wed core", members, 1)))
    assert(RaidTools.save_layout(list, RaidTools.make_layout("Sat", members, 2)))
    equal(list[1].name, "Sat", "the newest layout is first")
    assert(RaidTools.save_layout(list, RaidTools.make_layout("WED CORE", plan, 3)))
    equal(#list, 2, "the same name, not case sensitive, replaces the old layout")
    equal(list[1].name, "WED CORE"); equal(list[1].groups.lead, 2)
    for i = 3, 10 do assert(RaidTools.save_layout(list, RaidTools.make_layout("L" .. i, members, i))) end
    equal(#list, 10)
    local ok, why = RaidTools.save_layout(list, RaidTools.make_layout("One more", members, 11))
    equal(ok, nil); equal(why, "full"); equal(#list, 10, "the list is not changed")
    assert(RaidTools.save_layout(list, RaidTools.make_layout("sat", members, 12)), "a replace is allowed when the list is full")
    equal(#list, 10)
    equal(RaidTools.delete_layout(list, "SAT"), true); equal(#list, 9)
    equal(RaidTools.delete_layout(list, "SAT"), false)
end)

test("layouts: a layout puts the sign-ups of the plan in their groups, five at most in a group", function()
    local rows = {}
    for i = 1, 7 do rows[i] = {name = "P" .. i, class = "mage", seat = "ranged"} end
    local plan = RaidTools.build_planned_groups({plan_event(rows)}, {}, nil)
    local layout = {name = "Crowd", groups = {p1 = 2, p2 = 2, p3 = 2, p4 = 2, p5 = 2, p6 = 2, ghost = 3, p7 = 0}}
    local map, count = RaidTools.layout_edits(plan, layout)
    equal(count, 5, "group 2 holds 5; a player who is not a sign-up, and a bad group, are left out")
    local in_two = 0
    for _, g in pairs(map) do if g == 2 then in_two = in_two + 1 end end
    equal(in_two, 5); equal(map.ghost, nil); equal(map.p7, nil)
    local none = RaidTools.layout_edits(nil, layout)
    equal(next(none), nil, "no plan, no edits")
end)

test("layouts: a local edit keeps its place even when another sign-up has a saved group there", function()
    local rows = {{name = "Tank", class = "warrior", option = "tank", group = 2}}
    for i = 1, 5 do rows[#rows + 1] = {name = "M" .. i, class = "mage", seat = "ranged"} end
    local edits = {m1 = 2, m2 = 2, m3 = 2, m4 = 2, m5 = 2}
    local plan = RaidTools.build_planned_groups({plan_event(rows)}, {planned_groups = {aaaaaaaaaaaaaaaa = edits}}, nil)
    for key in pairs(edits) do equal(plan.group_of[key], 2, key .. " keeps the group of its edit") end
    assert(plan.group_of.tank and plan.group_of.tank ~= 2, "the saved group of the tank gives way: group 2 is full")
end)

test("layouts: save from Planned, replace by name, the limit of 10, load into the plan, and delete", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Bee", rank = 0, class = "DRUID"}, {name = "Cat", rank = 0, class = "MAGE"},
        {name = "Shay", rank = 0, class = "SHAMAN"}}
    local rows = {{name = "Lead", class = "warrior", seat = "melee", group = 1}, {name = "Bee", class = "druid", seat = "melee", group = 1},
        {name = "Cat", class = "mage", seat = "ranged", group = 2}, {name = "Shay", class = "shaman", seat = "melee", group = 2}}
    local lead = plan_clients("Lead", rows, roster)
    local act = lead.rt.actions
    lead.rt.groups = {mode = "planned"}
    equal(act.layout_default_name(), "Karazhan", "Planned starts with the raid title")
    equal(act.save_layout("Wed core"), true)
    equal(lead.msgs[#lead.msgs], "Saved layout Wed core.")
    equal(#lead.prefs.group_layouts, 1)
    equal(lead.prefs.group_layouts[1].groups.cat, 2, "the plan groups are saved")
    equal(type(lead.prefs.group_layouts[1].at), "number")
    equal(act.save_layout("  "), false); equal(lead.msgs[#lead.msgs], "Type a name for the layout.")
    -- Change the plan by hand, then save under the same name in other case: one layout, the new groups.
    local data = lead.rt.group_data()
    local cat
    for _, m in ipairs(data.groups[2]) do if m.name == "Cat" then cat = m end end
    act.group_click(cat, 2)
    act.group_click(nil, 4)
    lead.clock = lead.clock + 1
    equal(act.save_layout("WED CORE"), true)
    equal(#lead.prefs.group_layouts, 1); equal(lead.prefs.group_layouts[1].groups.cat, 4)
    -- Reset the plan, then load: the plan has the layout at once and the game is not touched.
    act.reset_plan()
    act.save_layout("Other")
    equal(act.layouts()[1].name, "Other", "newest first")
    act.load_layout("WED CORE")
    equal(lead.msgs[#lead.msgs], "Loaded WED CORE: 4 players placed.")
    lead.clock = lead.clock + 1
    data = lead.rt.group_data()
    equal(data.plan.group_of.cat, 4); equal(data.plan.group_of.lead, 1)
    equal(data.plan.edited_locally, true)
    assert(data.hint:find("Layout: WED CORE.", 1, true) and not data.hint:find("Local changes saved.", 1, true), data.hint)
    equal(#lead.moves, 0, "a load moves nobody in the game")
    -- A change by hand takes the name off the status line.
    act.group_click(cat, 4)
    act.group_click(nil, 5)
    lead.clock = lead.clock + 1
    data = lead.rt.group_data()
    equal(data.plan.group_of.cat, 5)
    assert(data.hint:find("Local changes saved.", 1, true), data.hint)
    -- Delete.
    act.delete_layout("Other")
    equal(#act.layouts(), 1); equal(act.layouts()[1].name, "WED CORE")
    equal(lead.msgs[#lead.msgs], "Deleted layout Other.")
    -- The limit.
    for i = 1, 9 do act.save_layout("Fill " .. i) end
    equal(#act.layouts(), 10)
    equal(act.save_layout("Eleven"), false)
    equal(lead.msgs[#lead.msgs], "You can keep 10 layouts. Delete one first.")
    equal(#act.layouts(), 10)
end)

test("layouts: a load places the sign-ups of the layout, the others fill the free places, and a full group sends the extra to the fill", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR"}}
    local rows = {{name = "Lead", class = "warrior", seat = "melee"}, {name = "Bee", class = "druid", seat = "melee"},
        {name = "Cat", class = "mage", seat = "ranged"}, {name = "Shay", class = "shaman", seat = "melee"}}
    for i = 1, 5 do rows[#rows + 1] = {name = "Mage" .. i, class = "mage", seat = "ranged"} end
    local lead = plan_clients("Lead", rows, roster)
    lead.rt.groups = {mode = "planned"}
    lead.prefs.group_layouts = {{name = "Wed core", at = 1, groups = {lead = 3, bee = 3, ghost = 3, cat = 4,
        mage1 = 3, mage2 = 3, mage3 = 3, mage4 = 3}}}
    lead.rt.actions.load_layout("Wed core")
    equal(lead.msgs[#lead.msgs], "Loaded Wed core: 6 players placed.", "ghost is not a sign-up, and group 3 holds 5")
    lead.clock = lead.clock + 1
    local plan = lead.rt.group_data().plan
    equal(plan.group_of.lead, 3); equal(plan.group_of.bee, 3); equal(plan.group_of.cat, 4)
    local in_three = 0
    for _, row in ipairs(plan.rows) do if plan.group_of[RaidTools.plan_key(row.name)] == 3 then in_three = in_three + 1 end end
    equal(in_three, 5, "group 3 is full")
    assert(plan.group_of.shay and plan.group_of.mage5, "the others are placed by the fill")
    equal(#plan.overflow, 0)
    -- A layout with nobody from this raid changes nothing.
    lead.prefs.group_layouts[2] = {name = "Strangers", at = 2, groups = {nobody = 1}}
    lead.rt.actions.load_layout("Strangers")
    equal(lead.msgs[#lead.msgs], "Nobody in Strangers signed up for this raid.")
    lead.clock = lead.clock + 1
    equal(lead.rt.group_data().plan.group_of.lead, 3, "the plan stays")
end)

test("layouts: save from Now keeps the live groups with the subs, a load works on Planned only, and the demo keeps layouts in memory", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR", subgroup = 1}, {name = "Bee", rank = 0, class = "DRUID", subgroup = 2},
        {name = "Sub", rank = 0, class = "MAGE", subgroup = 8}}
    local rows = {{name = "Lead", class = "warrior", seat = "melee"}, {name = "Bee", class = "druid", seat = "melee"}}
    local lead = plan_clients("Lead", rows, roster)
    local act = lead.rt.actions
    equal(act.layout_default_name(), "Layout 1", "Now starts with Layout <n>")
    equal(act.save_layout("Raid now"), true)
    local saved = lead.prefs.group_layouts[1].groups
    equal(saved.lead, 1); equal(saved.bee, 2); equal(saved.sub, 8, "a sub who did not sign up is saved too")
    equal(act.layout_default_name(), "Layout 2")
    act.load_layout("Raid now")
    equal(#lead.moves, 0, "Now has no load: nobody moves")
    equal(lead.rt.layout, nil)
    -- The demo.
    local demo = make_client("Lead", {demo = true})
    demo.rt.groups = {mode = "now"}
    equal(demo.rt.actions.save_layout("Demo now"), true)
    demo.rt.groups.mode = "planned"
    equal(demo.rt.actions.save_layout("Demo plan"), true)
    equal(#demo.rt.actions.layouts(), 2)
    equal(next(demo.prefs), nil, "the demo writes no layout to the settings")
    local real = make_client("Lead", {})
    equal(#real.rt.actions.layouts(), 0, "and a real client does not see them")
    equal(real.prefs.group_layouts, nil, "a read creates no setting")
    demo.rt.actions.load_layout("Demo plan")
    equal(next(demo.prefs), nil)
    demo.rt.actions.delete_layout("Demo now")
    equal(#demo.rt.actions.layouts(), 1)
end)

-- A pull that never gets ENCOUNTER_END: the wipe sends the players out of the instance before the game says it ended.
test("recap helpers: a pull with no result is live only while it runs, and it ends at its last event", function()
    local p = {boss = "A", number = 1, result = "live", deaths = {}, clock = "20:00"}
    equal(RaidTools.pull_state(p, 84), "live")
    equal(RaidTools.pull_state(p, 0), "live", "a pull of 0 seconds still runs")
    equal(RaidTools.pull_state(p, nil), "wipe", "no live time: the pull is not open now")
    equal(RaidTools.pull_state({result = "kill"}, 5), "kill")
    equal(RaidTools.pull_result_word(p, 84), "Live 1:24")
    equal(RaidTools.pull_result_word(p), "Wipe", "an old pull with no end reads as a wipe, not Live")
    equal(RaidTools.pull_row_parts(p).word, "Wipe")
    equal(RaidTools.pull_row_parts(p).tone, "wipe")
    equal(RaidTools.pull_row_parts(p, 84).tone, "live")
    local head = RaidTools.detail_head(p, {p})
    equal(head.word, "Wipe"); equal(head.tone, "wipe")
    equal(RaidTools.last_event_secs({}), 0)
    equal(RaidTools.last_event_secs({deaths = {{secs = 12}, {secs = 40}}}), 40)
    equal(RaidTools.last_event_secs({deaths = {{secs = 12}}, phases = {{n = 2, secs = 77}}, aggro = {{secs = 30}},
        cds = {used = {{secs = 55}}}, mana = {{secs = 60}}}), 60, "old phase times do not change the duration")
end)

test("controller: a new ENCOUNTER_START ends the open pull as a wipe at its last death, and posts nothing", function()
    local lead = recap_client("Lead")
    start(lead)
    step(lead, 40)
    lead.rt:on_event("PLAYER_DEAD")
    step(lead, 300)
    local msgs = #lead.msgs
    start(lead)
    local list = pulls_of(lead)
    equal(#list, 2)
    equal(list[1].result, "wipe")
    equal(list[1].duration, 40, "the time of the last death, not of now")
    equal(list[1].mana, nil, "no mana read after the fact")
    equal(list[2].result, "live")
    equal(lead.rt.live_pull, list[2])
    equal(#lead.msgs, msgs, "the old pull posts no chat line when the next pull starts")
    step(lead, 500)
    equal(list[1].duration, 40, "a closed pull does not grow")
    equal(RaidTools.pull_result_word(list[1], lead.rt.live_pull == list[1] and 1 or nil), "Wipe")
    finish(lead, true)
    equal(list[2].result, "kill", "the new pull ends as usual")
end)

test("controller: leaving the raid instance ends the open pull as a wipe, once", function()
    local lead = recap_client("Lead")
    lead.inside = true
    lead.api.IsInInstance = function() return lead.inside, "raid" end
    start(lead)
    step(lead, 40)
    lead.rt:on_event("PLAYER_DEAD")
    step(lead, 200)
    lead.rt:on_event("ZONE_CHANGED_NEW_AREA")
    equal(lead.rt.live_pull ~= nil, true, "inside the instance the pull stays open")
    lead.inside = false
    local msgs = #lead.msgs
    lead.rt:on_event("PLAYER_ENTERING_WORLD")
    local p = pulls_of(lead)[1]
    equal(lead.rt.live_pull, nil)
    equal(p.result, "wipe")
    equal(p.duration, 40, "the time of the last death, not of the walk to the graveyard")
    equal(#lead.msgs, msgs + 1, "the lead gets one chat line")
    equal(lead.msgs[#lead.msgs]:find("Wipe 0:40", 1, true) ~= nil, true, lead.msgs[#lead.msgs])
    lead.rt:on_event("ZONE_CHANGED_NEW_AREA")
    finish(lead, false)
    equal(#lead.msgs, msgs + 1, "a late ENCOUNTER_END adds nothing")
    equal(p.duration, 40)
    -- A pull that started outside of a raid instance (a world boss) is not closed by a zone change.
    local world = recap_client("Lead")
    world.api.IsInInstance = function() return false, "none" end
    start(world)
    world.rt:on_event("ZONE_CHANGED_NEW_AREA")
    equal(world.rt.live_pull ~= nil, true)
end)

test("controller: a kill after a late close turns the closed pull into a kill, with no second chat line", function()
    -- A release out of the instance closed the pull, then the raid killed the boss.
    local lead = recap_client("Lead")
    lead.inside = true
    lead.api.time = function() return 1700000000 end
    lead.api.IsInInstance = function() return lead.inside, "raid" end
    start(lead)
    step(lead, 40)
    lead.rt:on_event("PLAYER_DEAD")
    lead.inside = false
    lead.rt:on_event("PLAYER_ENTERING_WORLD")
    local p = pulls_of(lead)[1]
    equal(p.result, "wipe")
    local msgs = #lead.msgs
    finish(lead, true)
    equal(p.result, "kill"); equal(p.late, nil)
    equal(#lead.msgs, msgs, "no second chat line")
    -- A reload in the middle of a pull: the load closes it, and the kill still lands on it.
    local prefs = {recap = {next = 2, pulls = {{id = 1, number = 1, boss = "Onyxia", result = "live", deaths = {},
        key = RaidTools.pull_key(1084, 9), started_at = 1700000000 - 60}}}}
    local c = recap_client("Lead", {prefs = prefs})
    c.api.time = function() return 1700000000 end
    equal(pulls_of(c)[1].result, "wipe")
    finish(c, true)
    equal(pulls_of(c)[1].result, "kill")
    -- A pull of another boss, or one older than 15 minutes, stays a wipe.
    local old = {recap = {next = 3, pulls = {
        {id = 1, number = 1, boss = "Onyxia", result = "live", deaths = {}, key = RaidTools.pull_key(1084, 9), started_at = 1700000000 - 1000},
        {id = 2, number = 2, boss = "B", result = "live", deaths = {}, key = RaidTools.pull_key(1, 9), started_at = 1700000000 - 60}}}}
    local d = recap_client("Lead", {prefs = old})
    d.api.time = function() return 1700000000 end
    finish(d, true)
    equal(pulls_of(d)[1].result, "wipe"); equal(pulls_of(d)[2].result, "wipe")
end)

test("controller: at load a saved pull with no result is a wipe at its last event, and a kill stays", function()
    local prefs = {recap = {next = 5, pulls = {
        {id = 1, number = 1, boss = "A", result = "kill", duration = 200, deaths = {}},
        {id = 2, number = 2, boss = "A", result = "live", deaths = {{name = "Cat", secs = 31}, {name = "Bee", secs = 52}}},
        {id = 3, number = 3, boss = "A", deaths = {}},
        {id = 4, number = 4, boss = "A", result = "wipe", duration = 90, deaths = {}},
    }}}
    local c = recap_client("Lead", {prefs = prefs})
    local list = pulls_of(c)
    equal(list[1].result, "kill"); equal(list[1].duration, 200)
    equal(list[2].result, "wipe"); equal(list[2].duration, 52)
    equal(list[3].result, "wipe"); equal(list[3].duration, 0)
    equal(list[4].result, "wipe"); equal(list[4].duration, 90)
    equal(#c.msgs, 0, "the cleanup posts nothing")
    -- The demo keeps the real pulls as they are.
    local demo = recap_client("Lead", {demo = true, prefs = {recap = {next = 2, pulls = {{id = 1, number = 1, boss = "A", result = "live", deaths = {}}}}}})
    equal(demo.prefs.recap.pulls[1].result, "live")
end)

test("recap helpers: the log note says why a pull has no log detail", function()
    equal(RaidTools.log_note({log_on = false}, false), "No combat log for this pull. Turn on auto-logging.")
    equal(RaidTools.log_note({log_on = false}, true), "No combat log for this pull.", "auto-logging is on: no advice")
    equal(RaidTools.log_note({log_on = true}, false, false), "Let the uploader process the log, then type /reload.")
    equal(RaidTools.log_note({log_on = true}, false, true), "No matching pull in the log. Check that the uploader is running.")
    equal(RaidTools.log_note({}, false), nil, "an old pull has no log state")
    local p = {boss = "A", number = 1, result = "wipe", duration = 60, deaths = {}, bres = {}, log_on = false}
    local with = table.concat(flat(RaidTools.recap_lines(p, {p}, {view = "raid", log_note = RaidTools.log_note(p, false)})), "\n")
    equal(with:find("No combat log for this pull.", 1, true) ~= nil, true)
    local without = table.concat(flat(RaidTools.recap_lines(p, {p}, {view = "raid"})), "\n")
    equal(without:find("No combat log", 1, true), nil)
    local logged = table.concat(flat(RaidTools.recap_lines(p, {p}, {view = "raid", l2 = {deaths = {}}, log_note = "No combat log for this pull."})), "\n")
    equal(logged:find("No combat log", 1, true), nil, "a pull with a log shows no note")
    p.log_on = true
    local after = table.concat(flat(RaidTools.recap_lines(p, {p}, {log_note = RaidTools.log_note(p, false, true)})), "\n")
    assert(after:find("No matching pull", 1, true))
    assert(not after:find("Reload for full log", 1, true))
    p.log_on = nil
    assert(not table.concat(flat(RaidTools.recap_lines(p, {p})), "\n"):find("Reload for full log", 1, true))
end)


test("recap me shows personal results before the raid and reports missing data", function()
    local p = {boss = "B", number = 2, result = "wipe", duration = 60, deaths = {}}
    local log = {damage = {{name = "Other", total = 900}, {name = "Me", total = 123}}, healing = {}}
    local text = table.concat(flat(RaidTools.recap_lines(p, {p}, {view = "me", self_name = "Me", l2 = log})), "\n")
    assert(text:find("Your result", 1, true) < text:find("Raid summary", 1, true))
    assert(text:find("Damage: 123", 1, true))
    local missing = table.concat(flat(RaidTools.recap_lines(p, {p}, {view = "me", self_name = "Absent", l2 = log})), "\n")
    assert(missing:find("No personal result in this log.", 1, true))
    local names = {
        damage = {{name = "Alder Pine", total = 11}, {name = "Alder Stone", total = 100}},
        healing = {{name = "Alder Pine", total = 22}},
    }
    local mine = table.concat(flat(RaidTools.recap_lines(p, {p}, {view = "me", self_name = "Alder Stone-Forever", l2 = names})), "\n")
    assert(mine:find("Damage: 100", 1, true))
    assert(not mine:find("Damage: 11", 1, true) and not mine:find("Healing: 22", 1, true))
    local future = {boss = "B", number = 3, result = "kill", duration = 50, deaths = {}}
    equal(RaidTools.vs_best_rows(p, {p, future}), nil)
end)

test("unit_amounts and unit_health_pct reject secret, inaccessible, and non-finite health and power values", function()
    local Client = dofile("addon/TigerQuartermaster/ClientAdapter.lua")
    local api = {
        UnitHealth = function() return 460 end,
        UnitHealthMax = function() return 1000 end,
        UnitPower = function() return 600 end,
        UnitPowerMax = function() return 1000 end,
    }
    local cur, max = Client.unit_amounts(api, "raid1")
    equal(cur, 460); equal(max, 1000)
    equal(Client.unit_health_pct(api, "raid1"), 46)
    cur, max = Client.unit_amounts(api, "raid1", 0)
    equal(cur, 600); equal(max, 1000)

    api.issecretvalue = function(v) return v == 1000 end
    equal(Client.unit_amounts(api, "raid1"), nil, "secret health max")
    equal(Client.unit_health_pct(api, "raid1"), nil, "secret health max pct")
    equal(Client.unit_amounts(api, "raid1", 0), nil, "secret power max")

    api.issecretvalue = function(v) return v == 460 or v == 600 end
    equal(Client.unit_amounts(api, "raid1"), nil, "secret health cur")
    equal(Client.unit_health_pct(api, "raid1"), nil, "secret health cur pct")
    equal(Client.unit_amounts(api, "raid1", 0), nil, "secret power cur")

    api.issecretvalue = nil
    api.canaccessvalue = function(v) return v ~= 1000 end
    equal(Client.unit_amounts(api, "raid1"), nil, "inaccessible health max")
    equal(Client.unit_health_pct(api, "raid1"), nil, "inaccessible health max pct")
    equal(Client.unit_amounts(api, "raid1", 0), nil, "inaccessible power max")

    api.canaccessvalue = function(v) return v ~= 460 and v ~= 600 end
    equal(Client.unit_amounts(api, "raid1"), nil, "inaccessible health cur")
    equal(Client.unit_amounts(api, "raid1", 0), nil, "inaccessible power cur")

    api.canaccessvalue = function() error("access check failed") end
    equal(Client.unit_amounts(api, "raid1"), nil, "failing access check fails closed for health")
    equal(Client.unit_amounts(api, "raid1", 0), nil, "failing access check fails closed for power")
    api.canaccessvalue = nil
    api.issecretvalue = function() error("secret check failed") end
    equal(Client.unit_amounts(api, "raid1"), nil, "failing secret check fails closed for health")
    equal(Client.unit_amounts(api, "raid1", 0), nil, "failing secret check fails closed for power")
    api.issecretvalue = nil

    for _, bad in ipairs({0 / 0, math.huge, -math.huge}) do
        equal(Client.unit_amounts({UnitHealth = function() return bad end, UnitHealthMax = function() return 1000 end}, "raid1"), nil)
        equal(Client.unit_amounts({UnitHealth = function() return 460 end, UnitHealthMax = function() return bad end}, "raid1"), nil)
        equal(Client.unit_health_pct({UnitHealth = function() return 460 end, UnitHealthMax = function() return bad end}, "raid1"), nil)
        equal(Client.unit_amounts({UnitPower = function() return bad end, UnitPowerMax = function() return 1000 end}, "raid1", 0), nil)
        equal(Client.unit_amounts({UnitPower = function() return 600 end, UnitPowerMax = function() return bad end}, "raid1", 0), nil)
    end
    equal(Client.unit_amounts(nil, "raid1"), nil)

    local unit_api = {
        UnitExists = function() return true end,
        UnitName = function() return "Secret Boss" end,
        UnitIsDeadOrGhost = function() return true end,
        UnitInRange = function() return false end,
        UnitClassification = function() return "worldboss" end,
        UnitGroupRolesAssigned = function() return "TANK" end,
        UnitCastingInfo = function() return "Secret Cast" end,
        C_UnitAuras = {
            GetAuraDataByIndex = function(_, i, filter)
                if i == 1 then return {name = "Secret Aura", applications = 9, spellId = 999} end
                if i == 2 then return {name = filter == "HARMFUL" and "Mortal Strike" or "Fortitude", applications = 7, spellId = 777} end
            end,
        },
        C_Spell = {GetSpellCooldown = function() return {startTime = 50, duration = 60} end},
        issecretvalue = function(v)
            return v == "Secret Boss" or v == true or v == false or v == "worldboss" or v == "TANK"
                or v == "Secret Cast" or v == "Secret Aura" or v == 7 or v == 777 or v == 60
        end,
    }
    equal(Client.unit_exists(unit_api, "boss1"), false)
    equal(Client.unit_name(unit_api, "boss1", true), nil)
    equal(Client.unit_dead(unit_api, "raid1"), nil)
    equal(Client.unit_in_range(unit_api, "raid1"), nil)
    equal(Client.unit_classification(unit_api, "boss1"), nil)
    equal(Client.unit_group_role(unit_api, "raid1"), nil)
    local debuffs = Client.unit_debuffs(unit_api, "raid1")
    equal(#debuffs, 1); equal(debuffs[1].name, "Mortal Strike"); equal(debuffs[1].stacks, 1)
    local buffs, buff_ids = Client.unit_buffs(unit_api, "raid1")
    equal(#buffs, 1); equal(buffs[1], "Fortitude"); equal(buff_ids[1], nil)
    local names = {}
    Client.unit_buffs(unit_api, "raid1", names)
    equal(names.Fortitude, true)
    equal(names["Secret Aura"], nil)
    equal(Client.spell_cooldown_left(unit_api, 123), nil)
    unit_api.issecretvalue = function(v) return v == "Secret Cast" end
    local cast_name, read = Client.boss_cast(unit_api, "raid3target")
    equal(cast_name, nil); equal(read, true)
end)

test("recap polling, mana snapshots, and healer overview skip secret health and power without errors", function()
    local lead = recap_client("Lead")
    lead.units.raid1 = {hp = 460, hp_max = 1000}
    lead.units.raid2 = {role = "HEALER", hp = 800, hp_max = 1000, mana = 700, mana_max = 1000}
    lead.units.raid3 = {role = "HEALER", hp = 900, hp_max = 1000, mana = 400, mana_max = 800}
    lead.units.raid4 = {hp = 500, hp_max = 1000}
    set_boss(lead, 45000)

    lead.api.issecretvalue = function(v) return v == 1000 or v == 100000 end
    start(lead)
    step(lead, 0.5)
    equal(lead.rt.live.boss_pct, nil, "secret boss health is skipped")
    equal(lead.rt.live.hist.Lead, nil, "secret raid health is skipped")
    lead.clock = lead.clock + 10
    local overview = lead.rt:healer_rows(lead.clock)
    equal(#overview.rows, 1)
    equal(overview.rows[1].name, "Bee")
    equal(overview.avg, 50)

    lead.api.issecretvalue = nil
    lead.api.canaccessvalue = function(v) return v ~= 800 and v ~= 1000 and v ~= 100000 end
    lead.rt.healer_cache = nil
    local empty = lead.rt:healer_rows(lead.clock + 2)
    equal(#empty.rows, 0)
    equal(empty.avg, nil)
    lead.units.raid4.dead = true
    step(lead, 0.5)
    equal(#lead.rt.live_pull.deaths, 1, "death tracking continues while health values are inaccessible")
    equal(lead.rt.live_pull.deaths[1].name, "Cat")
    finish(lead, false)
    equal(pulls_of(lead)[1].boss_pct, nil)
    equal(#(pulls_of(lead)[1].mana or {}), 0, "skip inaccessible mana at the end")

    lead.api.canaccessvalue = nil
    lead.units.raid4.dead = false
    lead.rt.healer_cache = nil
    start(lead)
    step(lead, 0.5)
    finish(lead, false)
    equal(pulls_of(lead)[2].boss_pct, 45)
    equal(pulls_of(lead)[2].mana[1].avg, 60)
end)


-- Pull check reliability: a reply is scored only when it is for the same strategy, complete, in time and well formed.
local PROTECTION_RULES = {id = 5, night = "wednesday", boss_key = "bandalar", boss = "Bandalar",
    pull_check = {consumables = {"Greater Fire Protection Potion"}}}

test("pull check: an answer for another strategy id is not scored as ready", function()
    local rules = RaidTools.rules_for(PROTECTION_RULES)
    local row = RaidTools.judge(rules, RaidTools.decode_answer("C1|a|1234|4|98|-|1|-"))
    equal(row.old, true)
    assert(row.unscored, "the answer is not scored")
    equal(row.items[1], nil, "no verdict for the potion")
    equal(#row.missing, 0, "no gear is reported missing either")
    local same = RaidTools.judge(rules, RaidTools.decode_answer("C1|a|1234|5|98|-|1|-"))
    equal(same.unscored, nil)
    equal(same.items[1], true)
    equal(same.old, false)
end)

test("pull check: an answer with masks or resistances that do not fit the rules is not scored", function()
    local rules = RaidTools.rules_for({id = 3, pull_check = {buffs = {"Arcane Intellect", "Mark of the Wild"},
        consumables = {"Flask of the Titans"}, resistances = {{school = "fire", min = 100}}}})
    local function judged(body) return RaidTools.judge(rules, RaidTools.decode_answer(body)) end
    equal(judged("C1|a|1234|3|90|11|1|120").unscored, nil, "a complete answer is scored")
    assert(judged("C1|a|1234|3|90|1|1|120").unscored, "a short buff mask")
    assert(judged("C1|a|1234|3|90|-|1|120").unscored, "no buff mask")
    assert(judged("C1|a|1234|3|90|11|11|120").unscored, "a long consumable mask")
    assert(judged("C1|a|1234|3|90|11|-|120").unscored, "no consumable mask")
    assert(judged("C1|a|1234|3|90|11|1|-").unscored, "no resistance value")
    assert(judged("C1|a|1234|3|90|11|1|120,5").unscored, "an extra resistance value")
    local row = judged("C1|a|1234|3|90|1|1|120")
    equal(row.fix, 0); equal(#row.missing, 0); equal(#row.items, 0)
end)

test("pull check: a malformed answer does not decode", function()
    equal(RaidTools.decode_answer("C1|a|1234|0|5-5|-|-|-"), nil, "durability with a dash inside")
    equal(RaidTools.decode_answer("C1|a|1234|0|101|-|-|-"), nil, "durability above 100")
    equal(RaidTools.decode_answer("C1|a|1234|0|90|1-0|-|-"), nil, "a dash inside a mask")
    equal(RaidTools.decode_answer("C1|a|1234|0|90|-|0-|-"), nil)
    equal(RaidTools.decode_answer("C1|a|1234|0|90|-|-|1,,2"), nil, "an empty resistance value")
    equal(RaidTools.decode_answer("C1|a|1234|0|90|-|-|,"), nil)
    equal(RaidTools.decode_answer("C1|a|1234|0|90|-|-|99999"), nil, "a resistance that no player has")
    equal(RaidTools.decode_answer("C1|a|1234|0|0|-|-|-").dur, 0, "an empty durability is still a value")
    equal(RaidTools.decode_answer("C1|a|1234|3|90|11|1|120,5").res[2], 5)
end)

test("consumables: a shared aura name needs the spell ID of the rank", function()
    local rules = {buffs = {}, consumables = {"Greater Fire Protection Potion"}, resistances = {}, durability = 60}
    local function cmask(facts) return RaidTools.evaluate(rules, facts).cmask end
    equal(cmask({buffs = {"Fire Protection"}}), "0", "the name alone does not prove the greater rank")
    equal(cmask({buffs = {"Fire Protection"}, buff_ids = {}, item_count = function() return 0 end}), "0", "an unreadable ID is no proof")
    equal(cmask({buffs = {"Fire Protection"}, buff_ids = {[1] = 7233}}), "0", "the lesser rank is another spell")
    equal(cmask({buffs = {"Fire Protection"}, buff_ids = {[1] = 17543}}), "1", "the spell ID of the greater rank")
    equal(cmask({buffs = {"Fire Protection"}, item_count = function(id) return id == 13457 and 1 or 0 end}), "1", "the bag fallback stays")
    equal(cmask({buffs = {"Frost Protection"}, buff_ids = {[1] = 17543}}), "1", "the right spell ID counts under any name")
    equal(RaidTools.evaluate(rules, {durability = 100, buffs = {"Fire Protection"}}).fix, 1)
end)

test("consumables: an aura name that belongs to one potion needs no spell ID", function()
    local function cmask(name, facts) return RaidTools.evaluate({buffs = {}, consumables = {name}, resistances = {}, durability = 60}, facts).cmask end
    equal(cmask("Flask of Supreme Power", {buffs = {"Supreme Power"}}), "1")
    equal(cmask("Greater Arcane Protection Potion", {buffs = {"Arcane Protection"}}), "1")
    equal(cmask("Elixir of the Mongoose", {buffs = {"Elixir of the Mongoose"}}), "1")
    equal(cmask("Flask of Supreme Power", {buffs = {"Distilled Wisdom"}}), "0")
end)

local function lead_check_client(extra)
    local opts = extra or {}
    opts.item = opts.item or PROTECTION_RULES
    opts.pick = opts.pick or {night = "wednesday", boss_key = "bandalar", id = 5}
    local c = recap_client("Lead", opts)
    return c
end
local function send_answer(c, who, rest)
    c.rt:on_check_message("C1|a|" .. c.rt.check.nonce .. "|" .. rest, "WHISPER", who)
end

test("a boss change retires the run even when the lead selects the first boss again", function()
    local lead = lead_check_client()
    lead.rt.actions.run_check()
    local pick = lead.opts.pick
    lead.opts.pick = {night = "wednesday", boss_key = "bandalar", id = 9}
    assert(lead.rt:check_is_old())
    lead.opts.pick = pick
    assert(lead.rt:check_is_old(), "the old run cannot become current again")
end)

test("a player who is offline at the start of a check shows Offline, and a reconnect is no answer until a fresh reply", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Bee", rank = 0, class = "DRUID", online = false}}
    local lead = lead_check_client({roster = roster})
    lead.rt.actions.run_check()
    local state, text = shown_of(lead, "Bee")
    equal(state, "none"); equal(text, "Offline", "offline at the start")
    roster[2].online = true
    lead.rt:on_event("GROUP_ROSTER_UPDATE")
    state, text = shown_of(lead, "Bee")
    equal(state, "none"); assert(text ~= "Offline", "back online: " .. tostring(text))
    send_answer(lead, "Bee", "5|98|-|1|-")
    equal(shown_of(lead, "Bee"), "ready", "a fresh reply is scored")
end)

test("a disconnect clears the old answer, and a reconnect does not bring the pass back", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Bee", rank = 0, class = "DRUID"}}
    local lead = lead_check_client({roster = roster})
    lead.rt.actions.run_check()
    send_answer(lead, "Bee", "5|98|-|1|-")
    equal(shown_of(lead, "Bee"), "ready")
    roster[2].online = false
    lead.rt:on_event("GROUP_ROSTER_UPDATE")
    local row = lead.rt.check.by_name.Bee
    equal(row.state, "none", "the old answer is gone")
    equal(row.dur, nil); equal(row.items, nil)
    local _, text = shown_of(lead, "Bee")
    equal(text, "Offline")
    local summary = RaidTools.check_summary(lead.rt.check.rules, lead.rt.check.rows, {}, nil)
    equal(summary.answered, 1, "only the lead answered")
    roster[2].online = true
    lead.rt:on_event("GROUP_ROSTER_UPDATE")
    local state, back = shown_of(lead, "Bee")
    equal(state, "none", "the reconnect does not restore the pass"); assert(back ~= "Offline" and back ~= "Checks pass", tostring(back))
    equal(lead.rt.check.by_name.Bee.dur, nil)
    send_answer(lead, "Bee", "5|97|-|1|-")
    equal(shown_of(lead, "Bee"), "ready", "a fresh answer is scored")
    equal(lead.rt.check.by_name.Bee.dur, "97%")
end)

test("controller: a pull check reply for another strategy id leaves the row without an answer", function()
    local lead = lead_check_client()
    lead.rt.actions.run_check()
    send_answer(lead, "Bee", "4|98|-|1|-")
    local bee = lead.rt.check.by_name.Bee
    equal(bee.state, "none")
    local state, text = shown_of(lead, "Bee")
    equal(state, "none"); equal(text, "Other copy")
    equal(RaidTools.row_tip(bee), "Bee")
    local _, lines = RaidTools.row_tip(bee)
    equal(lines[1].text, "Their copy of the strategy is older or newer than yours.")
    for i = 2, #lines do assert(lines[i].text ~= lines[1].text, "duplicate strategy warning") end
    local s = RaidTools.readiness_summary(lead.rt.check, lead.clock)
    equal(s.ready, 0); equal(s.fix, 1, "only the lead, who has no potion in the bags")
    send_answer(lead, "Cat", "5|98|-|1|-")
    equal(lead.rt.check.by_name.Cat.state, "ready", "an answer for the same strategy is scored")
    send_answer(lead, "Bee", "5|98|-|0|-")
    equal(lead.rt.check.by_name.Bee.state, "fix", "a good answer replaces the unscored one")
end)

test("controller: an incomplete or malformed pull check reply is not a verdict", function()
    local lead = lead_check_client()
    lead.rt.actions.run_check()
    send_answer(lead, "Bee", "5|98|-|-|-")
    equal(lead.rt.check.by_name.Bee.state, "none", "no consumable mask")
    send_answer(lead, "Cat", "5|98|-|11|-")
    equal(lead.rt.check.by_name.Cat.state, "none", "a long consumable mask")
    send_answer(lead, "Assist", "5|9x|-|1|-")
    equal(lead.rt.check.by_name.Assist.state, "none", "a malformed durability")
end)

test("controller: a pull check reply after the wait or after the boss changed is not scored", function()
    local lead = lead_check_client()
    lead.rt.actions.run_check()
    lead.clock = lead.clock + RaidTools.CHECK_WAIT + 1
    send_answer(lead, "Bee", "5|98|-|1|-")
    equal(lead.rt.check.by_name.Bee.state, "none", "late")
    local fresh = lead_check_client()
    fresh.rt.actions.run_check()
    fresh.opts.pick = {night = "wednesday", boss_key = "other", id = 6}
    send_answer(fresh, "Bee", "5|98|-|1|-")
    equal(fresh.rt.check.by_name.Bee.state, "none", "the boss changed")
end)

test("controller: a new boss or strategy revision makes the earlier pull check and own result old", function()
    local lead = lead_check_client()
    lead.rt.actions.run_check()
    equal(lead.rt:check_is_old(), false)
    assert(lead.rt:raider_footer():find("Checks pass", 1, true) or lead.rt:raider_footer():find("problem", 1, true))
    lead.opts.item = {id = 7, night = "wednesday", boss_key = "bandalar", boss = "Bandalar", pull_check = PROTECTION_RULES.pull_check}
    lead.opts.pick = {night = "wednesday", boss_key = "bandalar", id = 7}
    equal(lead.rt:check_is_old(), true, "a new revision")
    equal(lead.rt:raider_footer(), "The raid lead has not run a pull check for this boss yet.")
    lead.clock = lead.clock + RaidTools.CHECK_WAIT + 1
    lead.rt.actions.run_check()
    equal(lead.rt:check_is_old(), false, "a new check is current")
    lead.opts.item = {id = 2, night = "sunday", boss_key = "matriarch", boss = "Matriarch", pull_check = {}}
    lead.opts.pick = {night = "sunday", boss_key = "matriarch", id = 2}
    equal(lead.rt:check_is_old(), true, "another boss")
    local same = lead_check_client()
    same.rt.actions.run_check()
    same.opts.pick = {night = "wednesday", boss_key = "bandalar", id = 5}
    equal(same.rt:check_is_old(), false, "the same pick keeps the check")
end)

test("controller: a shown strategy this PC does not have starts no pull check, and no pick keeps the basic check", function()
    local lead = lead_check_client({item = false})
    lead.opts.item = nil
    lead.rt.actions.run_check({ready_check = true})
    equal(lead.rt.check, nil, "no durability-only check for a strategy that is not here")
    equal(#lead.sent, 0)
    equal(lead.msgs[#lead.msgs], "The shown strategy is not on this PC yet. Update the addon, then run the check.")
    lead.opts.item = {id = 4, night = "wednesday", boss_key = "bandalar", boss = "Bandalar", pull_check = PROTECTION_RULES.pull_check}
    lead.msgs = {}
    lead.rt.actions.run_check()
    equal(lead.rt.check, nil, "a copy older than the shown pick is also missing")
    equal(#lead.msgs, 1)
    lead.opts.item = PROTECTION_RULES
    lead.rt.actions.run_check()
    assert(lead.rt.check, "the current copy runs")
    local plain = recap_client("Lead")
    plain.rt.actions.run_check()
    assert(plain.rt.check and plain.rt.check.rules.base, "no pick: the basic durability check")
    local cards = lead_check_client({item = false})
    cards.opts.item = nil
    local mine = cards.rt:raider_cards()
    assert(not (text_of(mine[1])):find("Ready to pull", 1, true), "a missing strategy is not Ready to pull")
    assert(text_of(mine[1]):find("Strategy not on this PC", 1, true))
end)

test("controller: a raider without the shown strategy answers with its own copy and no verdict", function()
    local bee = make_client("Bee")
    local query = RaidTools.encode_query("1234", RaidTools.rules_for(PROTECTION_RULES))
    bee.rt:on_message(query, "RAID", "Lead")
    equal(#bee.sent, 2)
    equal(bee.sent[1].body, "C1|a|1234|0|-|-|-|-", "the id of its own copy, and nothing to score")
    equal(bee.rt.own, nil, "no local result for a plan it does not have")
    local old = make_client("Bee", {item = {id = 4, night = "wednesday", boss_key = "bandalar", boss = "Bandalar", pull_check = PROTECTION_RULES.pull_check}})
    old.rt:on_message(query, "RAID", "Lead")
    equal(old.sent[1].body, "C1|a|1234|4|-|-|-|-")
    equal(old.rt.own, nil)
    local same = make_client("Bee", {item = PROTECTION_RULES})
    same.rt:on_message(query, "RAID", "Lead")
    assert(same.sent[1].body:find("^C1|a|1234|5|"), "a current copy gives its verdict")
    assert(same.rt.own)
end)

test("controller: in a ready check, a reply for another strategy is not Ready, and a clicked ready only shows no addon reply", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Bee", rank = 0, class = "DRUID"}, {name = "Cat", rank = 0, class = "MAGE"}}
    local lead = lead_check_client({roster = roster})
    for i, m in ipairs(roster) do lead.units["raid" .. i] = {name = m.name} end
    lead.rt:on_event("READY_CHECK", "Lead")
    assert(lead.rt.check and lead.rt.check.ready_check, "the ready check starts the window")
    send_answer(lead, "Bee", "4|98|-|1|-")
    send_answer(lead, "Cat", "5|98|-|1|-")
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid2", true)
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid3", true)
    lead.clock = lead.clock + 20
    local state, text = shown_of(lead, "Bee")
    equal(state, "none"); equal(text, "Other copy")
    state, text = shown_of(lead, "Cat")
    equal(state, "ready"); equal(text, "Ready")
    local s = RaidTools.readiness_summary(lead.rt.check, lead.clock)
    equal(s.ready, 1); equal(s.none, 1)
    lead.opts.pick = {night = "wednesday", boss_key = "bandalar", id = 6}
    lead.opts.item = nil
    equal(lead.rt:check_is_old(), true, "the boss data changed during the ready check")
    lead.rt:on_event("READY_CHECK", "Lead")
    assert(lead.rt.check.ready_check.started < lead.clock, "no new window for a strategy that is not here")
end)

test("live edits of one boss cannot score each other's potion masks", function()
    local function edit(potion)
        return {id = 5, edited = true, night = "wednesday", boss_key = "bandalar", boss = "Bandalar",
            pull_check = {consumables = {potion}}}
    end
    local fire = edit("Greater Fire Protection Potion")
    local nature = edit("Greater Nature Protection Potion")
    local rules = RaidTools.rules_for(fire)
    assert(RaidTools.rules_key(rules) ~= RaidTools.rules_key(RaidTools.rules_for(nature)))
    local query = RaidTools.encode_query("1234", rules)
    for _, other in ipairs({nature, PROTECTION_RULES, {id = 6, pull_check = nature.pull_check}}) do
        local bee = make_client("Bee", {item = other})
        bee.rt:on_message(query, "RAID", "Lead")
        equal(bee.rt.own, nil, "no green local verdict on a different copy")
        assert(RaidTools.judge(rules, RaidTools.decode_answer(bee.sent[1].body)).unscored)
    end
    local bee = make_client("Bee", {item = fire})
    bee.rt:on_message(query, "RAID", "Lead")
    assert(bee.rt.own)
    assert(not RaidTools.judge(rules, RaidTools.decode_answer(bee.sent[1].body)).unscored)
end)

test("the pull check accepts a long UTF-8 boss key with escaped pipes", function()
    local key = string.rep("á", 50) .. "||boss"
    local query = RaidTools.encode_query("1234", {night = "wednesday", boss_key = key, id = 1})
    equal(RaidTools.decode_query(query).boss_key, key)
    equal(RaidTools.decode_query("C1|q|1234|wednesday|one|two|1"), nil)
end)

test("an individual buff covers its group version and a similar item name cannot prove potion use", function()
    local rules = {buffs = {"Prayer of Fortitude"}, consumables = {"New Potion"}, resistances = {}, durability = 60}
    local result = RaidTools.evaluate(rules, {buffs = {"Power Word: Fortitude", "New Potion Poisoning"}})
    equal(result.bmask, "1")
    equal(result.cmask, "0")
    rules.consumable_ids = {{name = "New Potion", item_id = 808}}
    local aura = {buffs = {"Local aura"}, buff_ids = {909}, item_spell = function(id) if id == 808 then return "Local aura", 909 end end}
    equal(RaidTools.evaluate(rules, aura).cmask, "1")
end)

local RC_ROSTER = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Alder Stone", rank = 0, class = "PRIEST"},
    {name = "Bee", rank = 0, class = "DRUID"}, {name = "Cat", rank = 0, class = "MAGE"}}
local function rc_client(extra)
    local opts = extra or {}
    opts.roster = RC_ROSTER
    local c = lead_check_client(opts)
    for i, m in ipairs(RC_ROSTER) do c.units["raid" .. i] = {name = m.name} end
    return c
end

test("a ready check cannot bypass message restrictions when a manual check is running", function()
    local lead = rc_client()
    lead.rt.actions.run_check()
    local first = lead.rt.check
    lead.api.C_ChatInfo = {InChatMessagingLockdown = function() return true end}
    lead.rt.actions.run_check({ready_check = true})
    equal(lead.rt.check, first)
end)

test("ready check: a game ready check within 5 s of a manual pull check still keeps the game answers", function()
    local lead = rc_client()
    lead.rt.actions.run_check()
    lead.clock = lead.clock + 2
    lead.rt:on_event("READY_CHECK", "Lead")
    local check = lead.rt.check
    assert(check.ready_check, "the game ready check takes over the running pull check")
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid3", true)
    equal(check.ready_check.answers.Bee, true, "the game answer is kept")
end)

test("ready check: a manual pull check does not replace a running ready check", function()
    local lead = rc_client()
    lead.rt:on_event("READY_CHECK", "Lead")
    local check = lead.rt.check
    lead.clock = lead.clock + RaidTools.CHECK_WAIT + 5
    equal((RaidTools.check_block(check, lead.clock, false)), "running", "the ready check still waits for answers")
    lead.rt.actions.run_check()
    assert(lead.rt.check == check and check.ready_check, "the ready check window stays")
    lead.rt:on_event("READY_CHECK_FINISHED")
    equal(RaidTools.check_block(check, lead.clock, false), nil, "a finished ready check is not a block")
    lead.rt.actions.run_check()
    assert(lead.rt.check ~= check and lead.rt.check.ready_check == nil, "a manual pull check can run after it")
end)

test("pull check: a boss switch does not wait for the 5 s of the old check", function()
    local lead = lead_check_client()
    lead.rt.actions.run_check()
    local old = lead.rt.check
    lead.clock = lead.clock + 1
    equal((RaidTools.check_block(old, lead.clock, false)), "running", "the same boss is still blocked")
    lead.opts.item = {id = 2, night = "sunday", boss_key = "matriarch", boss = "Matriarch", pull_check = {}}
    lead.opts.pick = {night = "sunday", boss_key = "matriarch", id = 2}
    equal(lead.rt:check_is_old(), true)
    equal(RaidTools.check_block(old, lead.clock, false, true), nil, "the old check of another boss does not block")
    equal(RaidTools.check_block(old, lead.clock, true, true), "messages", "message restrictions still apply")
    lead.rt.actions.run_check()
    assert(lead.rt.check ~= old and lead.rt.check.nonce ~= old.nonce, "the new boss gets its own check at once")
end)

test("ready check: a waiting game answer does not hide a missing potion", function()
    local lead = rc_client()
    lead.rt:on_event("READY_CHECK", "Lead")
    send_answer(lead, "Bee", "5|98|-|0|-")
    lead.clock = lead.clock + 5
    local state, text = shown_of(lead, "Bee")
    equal(state, "fix", "the known problem shows while the game answer is open")
    assert(text ~= "Waiting" and text ~= "", text)
    local _, lines = RaidTools.row_tip(lead.rt.check.by_name.Bee)
    equal(lines[2].text, "Has not answered the ready check yet.")
    equal(select(2, RaidTools.shown_counts(lead.rt.check, lead.clock)), 2, "the lead and Bee are not ready")
    lead.rt:on_event("READY_CHECK_FINISHED")
    state = shown_of(lead, "Bee")
    equal(state, "fix", "still a problem after the end of the ready check")
    state, text = shown_of(lead, "Cat")
    equal(state, "none"); equal(text, "No addon seen")
end)

test("ready check: a unit name of two words matches the roster, and an unknown name is ignored", function()
    local lead = rc_client()
    local plain_name = lead.api.UnitName
    lead.api.UnitName = function(u)
        if u == "raid2" then return "Alder", "Stone" end
        if u == "raid4" then return "Zed", "Marsh" end
        return plain_name(u)
    end
    lead.rt:on_event("READY_CHECK", "Lead")
    local rc = lead.rt.check.ready_check
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid2", true)
    equal(rc.answers["Alder Stone"], true, "the full name is the roster name")
    equal(rc.answers.Alder, nil, "the first word alone is no player")
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid4", true)
    equal(rc.answers.Zed, nil, "a name that is not in the roster is ignored")
    equal(rc.answers["Zed Marsh"], nil)
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid3", false)
    equal(rc.answers.Bee, false, "a one-word name stays one word")
    lead.api.UnitName = function(u) if u == "raid2" then return "Alder" end return plain_name(u) end
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid2", false)
    equal(rc.answers.Alder, nil, "one word of a two-word name is no player")
    equal(rc.answers["Alder Stone"], true, "and the answer of the player stays")
end)

test("pull check: a whisper that fails does not use up the nonce", function()
    local bee = make_client("Bee")
    local ok = false
    local send = bee.api.C_ChatInfo.SendAddonMessage
    bee.api.C_ChatInfo.SendAddonMessage = function(...) if ok then return send(...) end return false end
    local query = RaidTools.encode_query("1234", RaidTools.rules_for(nil))
    bee.rt:on_message(query, "RAID", "Lead")
    equal(#bee.sent, 0, "the whisper failed")
    ok = true
    bee.rt:on_message(query, "RAID", "Lead")
    equal(#bee.sent, 2, "the same query is answered when it comes again")
    bee.rt:on_message(query, "RAID", "Lead")
    equal(#bee.sent, 2, "and only once after the answer was sent")
end)

test("pull bar: a pull and a length choice redraw the bar at once, and the demo length ends with the demo", function()
    local lead = make_client("Lead")
    local draws = 0
    lead.rt.render = function() draws = draws + 1 end
    lead.rt.actions.pull()
    equal(lead.rt.state.pull.len, 10)
    assert(draws >= 1, "a pull redraws the bar")
    lead.clock = lead.clock + 2
    local before = draws
    lead.rt.actions.pull()
    equal(lead.rt.state.pull, nil)
    assert(draws > before, "a cancel redraws the bar")
    before = draws
    lead.rt.actions.set_pull_length(20)
    equal(lead.prefs.pull_length, 20)
    assert(draws > before, "a length choice redraws the bar")

    local demo = make_client("Lead", {demo = true})
    local demo_draws = 0
    demo.rt.render = function() demo_draws = demo_draws + 1 end
    demo.rt.actions.set_pull_length(15)
    assert(demo_draws >= 1, "a demo length choice redraws the bar")
    equal(demo.prefs.pull_length, nil, "the demo does not change the saved choice")
    demo.rt.actions.pull()
    equal(demo.rt.state.pull.len, 15, "the demo shows the choice")
    demo.opts.demo = nil
    demo.rt:reset_demo()
    demo.rt.state.pull = nil
    demo.clock = demo.clock + 2
    demo.rt.actions.pull()
    equal(demo.rt.state.pull.len, 10, "the demo length is gone after the demo")
end)

test("ready check: an answer that is missing, unknown or hidden changes no row", function()
    local lead = rc_client()
    lead.rt:on_event("READY_CHECK", "Lead")
    local rc = lead.rt.check.ready_check
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid3")
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid3", "maybe")
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid3", 2)
    equal(rc.answers.Bee, nil, "no answer, or one the game does not define, is no decline")
    lead.api.issecretvalue = function(v) return v == "hidden" end
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid3", "hidden")
    equal(rc.answers.Bee, nil, "a hidden answer is skipped")
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid3", 1)
    equal(rc.answers.Bee, true)
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid3", 0)
    equal(rc.answers.Bee, false)
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid4", true)
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid4", nil)
    equal(rc.answers.Cat, true, "a later unknown answer keeps the known one")
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid4", false)
    equal(rc.answers.Cat, false)
end)

test("ready check: the addon reads the game status once a second and at the end, and keeps the answers it knows", function()
    local lead = rc_client()
    local status, reads = {}, 0
    lead.api.GetReadyCheckStatus = function(unit)
        reads = reads + 1
        if status[unit] == "boom" then error("no status") end
        return status[unit]
    end
    lead.rt:on_event("READY_CHECK", "Lead")
    local rc = lead.rt.check.ready_check
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid3", true)
    status.raid2, status.raid4 = "notready", "waiting"
    lead.rt:on_tick()
    equal(rc.answers["Alder Stone"], false, "a status read gives an answer without the event")
    equal(rc.answers.Bee, true, "a missing status keeps the known answer")
    equal(rc.answers.Cat, nil, "waiting is no answer")
    local first = reads
    assert(first > 0, "the first tick reads")
    lead.rt:on_tick()
    equal(reads, first, "one read each second")
    lead.clock = lead.clock + 1
    status.raid4 = "ready"
    lead.rt:on_tick()
    equal(rc.answers.Cat, true)
    -- A hidden value, a failing call and an unknown word change nothing.
    lead.clock = lead.clock + 1
    lead.api.issecretvalue = function(v) return v == "notready" end
    status.raid2, status.raid3, status.raid4 = "ready", "notready", "boom"
    lead.rt:on_tick()
    equal(rc.answers["Alder Stone"], true, "a visible status changes the answer")
    equal(rc.answers.Bee, true, "a hidden status keeps the answer")
    equal(rc.answers.Cat, true, "a failing read keeps the answer")
    lead.clock = lead.clock + 1
    status.raid4 = "sleeping"
    lead.rt:on_tick()
    equal(rc.answers.Cat, true, "an unknown word keeps the answer")
    -- The end reads once more, even before the next second.
    lead.api.issecretvalue = nil
    status.raid3 = "notready"
    lead.rt:on_event("READY_CHECK_FINISHED")
    equal(rc.finished, true)
    equal(rc.answers.Bee, false, "the last status is read at the end")
    local done = reads
    lead.clock = lead.clock + 5
    lead.rt:on_tick()
    equal(reads, done, "a finished check reads no more")
end)

test("ready check: the status read skips a player who is offline and a name that is not a row", function()
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Bee", rank = 0, class = "DRUID"},
        {name = "Cat", rank = 0, class = "MAGE"}}
    local lead = lead_check_client({roster = roster})
    for i, m in ipairs(roster) do lead.units["raid" .. i] = {name = m.name} end
    lead.api.GetReadyCheckStatus = function() return "ready" end
    lead.rt:on_event("READY_CHECK", "Lead")
    local rc = lead.rt.check.ready_check
    roster[2].online = false
    lead.rt:on_event("GROUP_ROSTER_UPDATE")
    lead.rt.check.by_name.Cat = nil
    lead.rt:on_tick()
    equal(rc.answers.Bee, nil, "an offline player gives no answer")
    equal(rc.answers.Cat, nil, "a name that is not a row is skipped")
    local state, text = shown_of(lead, "Bee")
    equal(state, "none"); equal(text, "Offline")
end)

test("ready check: the game ready check stays when the addon message fails, and a manual pull check still stops", function()
    local lead = rc_client()
    lead.api.C_ChatInfo.SendAddonMessage = function() return false end
    lead.rt:on_event("READY_CHECK", "Lead")
    local check = lead.rt.check
    assert(check and check.ready_check, "the game answers still have a window")
    lead.rt:on_event("READY_CHECK_CONFIRM", "raid3", true)
    equal(check.ready_check.answers.Bee, true)
    assert(lead.msgs[#lead.msgs]:find("Game answers are still available", 1, true), lead.msgs[#lead.msgs])
    lead.clock = lead.clock + 5
    local state, text = shown_of(lead, "Bee")
    equal(state, "ready"); equal(text, "Ready")
    local manual = rc_client()
    manual.api.C_ChatInfo.SendAddonMessage = function() return false end
    manual.rt.actions.run_check()
    equal(manual.rt.check, nil, "a manual pull check needs the message")
    equal(manual.msgs[#manual.msgs], "Could not start the pull check. Try again.")
end)

test("ready check: a decline shows before gear problems, and a clicked ready with gear problems says so", function()
    local function gear_row(name, extra)
        local r = {name = name, state = "fix", fix = 1, missing = {"Flask"}, problems = {"Flask"}, missing_text = "Flask"}
        for k, v in pairs(extra or {}) do r[k] = v end
        return r
    end
    local check = readiness_check({gear_row("Decline"), gear_row("Clicked"), gear_row("Waiting"), gear_row("Gone", {offline = true}),
        {name = "Fresh", state = "none", fix = 0, missing = {}, problems = {}, unscored = {text = "Other copy", note = "Another copy."}}})
    check.ready_check = {answers = {Decline = false, Clicked = true, Gone = false, Fresh = true}, started = 100, finished = false}
    RaidTools.update_shown(check, 110)
    local by = {}
    for _, r in ipairs(check.rows) do by[r.name] = r end
    equal(by.Decline.shown_state, "fix"); equal(by.Decline.shown_text, "Not ready")
    equal(by.Clicked.shown_state, "fix"); equal(by.Clicked.shown_text, "Ready, Flask")
    equal(by.Waiting.shown_state, "fix"); equal(by.Waiting.shown_text, "Flask")
    equal(by.Gone.shown_state, "none"); equal(by.Gone.shown_text, "Offline")
    equal(by.Fresh.shown_state, "none"); equal(by.Fresh.shown_text, "Other copy")
    local _, lines = RaidTools.row_tip(by.Decline)
    equal(lines[1].text, "Not ready"); equal(lines[2].text, "Declined the ready check.")
    _, lines = RaidTools.row_tip(by.Clicked)
    equal(lines[1].text, "Clicked ready. Check the items below.")
    _, lines = RaidTools.row_tip(by.Waiting)
    equal(lines[1].text, "Not ready"); equal(lines[2].text, "Has not answered the ready check yet.")
end)

test("boss target: a two-word player name is the roster name, and an NPC name stays raw", function()
    local Client = dofile("addon/TigerQuartermaster/ClientAdapter.lua")
    local roster = {{name = "Lead", rank = 2, class = "WARRIOR", role = "MAINTANK"}, {name = "Assist", rank = 1, class = "PRIEST"},
        {name = "Alder Stone", rank = 0, class = "PRIEST"}, {name = "Cat", rank = 0, class = "MAGE"}}
    local lead = recap_client("Lead", {roster = roster})
    local plain = lead.api.UnitName
    lead.api.UnitName = function(unit)
        if unit == "raid3targettarget" then return "Alder", "Stone" end
        return plain(unit)
    end
    start(lead)
    set_boss(lead, 50000, "Lead")
    set_boss(lead, 50000, "x")
    lead.clock = lead.clock + 10
    lead.rt:on_tick()
    local aggro = lead.rt.live_pull.aggro
    equal(#aggro, 1)
    equal(aggro[1].name, "Alder Stone")
    equal(Client.unit_name(lead.api, "raid3targettarget"), "Alder Stone")
    equal(Client.unit_name(lead.api, "raid3targettarget", true), "Alder", "an NPC name stays as the game gives it")
    equal(Client.unit_name({UnitName = function() return "Alder", "Stone", "x" end, GetRealmName = function() return "Realm" end}, "raid1"), "Alder", "a realm name is no second word")
end)

test("controller: live pull polling handles a nil roster list without crashing on EMPTY_LIST", function()
    local BaseClient = dofile("addon/TigerQuartermaster/ClientAdapter.lua")
    local wrapped_client = setmetatable({
        read_roster = function() return false, nil, {} end,
    }, {__index = BaseClient})
    local ns = {
        Rule = dofile("addon/TigerQuartermaster/Rule.lua"),
        ClientAdapter = wrapped_client,
        Strategy = dofile("addon/TigerQuartermaster/Strategy.lua"),
        Totems = dofile("addon/TigerQuartermaster/Totems.lua"),
        UI = dofile("addon/TigerQuartermaster/UI.lua"),
    }
    local RT = assert(loadfile("addon/TigerQuartermaster/RaidTools.lua"))("TigerQuartermaster", ns)
    local clock = 100
    local prefs = {recap = {pulls = {}, next = 1}}
    local api = {
        GetTime = function() return clock end,
        LoggingCombat = function() return true end,
        UnitName = function() return "Lead" end,
        UnitClass = function() return "Warrior", "WARRIOR" end,
    }
    local rt = RT.install(api, {
        prefs = function() return prefs end,
        enabled = function() return true end,
        demo = function() return false end,
        nights = function() return {} end,
        bosses = function() return {} end,
        night_label = function() return "" end,
        show_boss = function() end,
        find = function() return nil end,
        current_pick = function() return nil end,
        message = function() end,
        error = function(where, err) error(where .. ": " .. tostring(err), 0) end,
        open_checks = function() end,
        demo_roster = function() return {} end,
        player_class = function() return "WARRIOR" end,
        module_names_off = function() return {} end,
        module_label = function(n) return n end,
        has_target = function() return false end,
        roster_roles = function() return {} end,
        calendar_events = function() return {} end,
    })
    rt:on_event("ENCOUNTER_START", 1084, "Onyxia", 9, 40)
    clock = clock + 1
    rt:on_tick()
    equal(#rt.live._members, 0)
end)

test("cooldowns: tooltips explain unknown ? and offline states while ready keeps base text", function()
    local roster = {
        {name = "Lead", rank = 2, class = "WARRIOR", online = true},
        {name = "Blue Paw", rank = 0, class = "DRUID", online = true},
        {name = "Dusk Fen", rank = 0, class = "DRUID", online = false},
        {name = "Fern Ash", rank = 0, class = "DRUID", online = true},
    }
    local c = make_client("Lead", {roster = roster})
    -- Fern Ash reports ready Innervate; Blue Paw has no report (unknown); Dusk Fen is offline.
    c.rt:on_message("K2|innervate.0", "RAID", "Fern Ash")
    local found = {}
    for _, group in ipairs(c.rt:cooldown_groups(c.clock, true)) do
        for _, r in ipairs(group.rows or {}) do
            if r.tooltip and r.tooltip:find("Innervate", 1, true) then
                found[r.player] = r
            end
        end
    end
    assert(found["Blue Paw"], "unknown Innervate row present")
    equal(found["Blue Paw"].state, "unknown")
    equal(found["Blue Paw"].text, "?")
    equal(found["Blue Paw"].tooltip, "Blue Paw  Innervate — No Quartermaster report yet")

    assert(found["Dusk Fen"], "offline Innervate row present")
    equal(found["Dusk Fen"].state, "offline")
    equal(found["Dusk Fen"].tooltip, "Dusk Fen  Innervate — Offline")

    assert(found["Fern Ash"], "ready Innervate row present")
    equal(found["Fern Ash"].state, "ready")
    equal(found["Fern Ash"].tooltip, "Fern Ash  Innervate")
end)

test("overview_tabs exposes active native Overview tabs for leads and raiders", function()
    local lead = group_client("Lead")
    local ltabs, lactive = lead.rt:overview_tabs()
    equal(#ltabs, 4, "lead gets Raid, Tanks, Healers, Me")
    equal(ltabs[1].key, "raid")
    equal(ltabs[4].key, "me")
    equal(lactive, "raid")

    local bee = group_client("Bee")
    local rtabs, ractive = bee.rt:overview_tabs()
    equal(#rtabs, 3, "raider gets Tanks, Healers, Me without Raid")
    equal(rtabs[1].key, "tank")
    equal(rtabs[3].key, "me")
    equal(ractive, "me")
end)

print(string.format("%d raid tools tests passed", count))
