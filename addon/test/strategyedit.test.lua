-- Strategy edit in a raid: the parser, the wire message, and the controller of a lead and of a raider.
local function equal(actual, expected, label)
    assert(actual == expected, (label and label .. ": " or "") .. tostring(actual) .. " ~= " .. tostring(expected))
end
local function test(name, run)
    local ok, err = pcall(run)
    if not ok then error(name .. ": " .. tostring(err), 0) end
    print("PASS " .. name)
end
local function fresh() return assert(dofile("addon/TigerQuartermaster/Strategy.lua")) end

local ID = {boss = "Kael'thas", night = "wednesday"}
local GOOD = table.concat({
    "SUMMARY: Kill adds | then the boss.",
    "## Phase 1",
    "- {skull} tanks the boss",
    "- Plain line.",
    "## Phase 2",
    "- Spread out.",
    "CD: Pull | Brindle | Heroism | after the add",
    "CD: Phase 2 | Alder | Aura Mastery",
    "BUFF: Fortitude",
    "CONSUMABLE: Flask of Titans",
    "RESIST: fire 120",
    "DURABILITY: 80",
}, "\n")

local function refused(text, expected, label)
    local S = fresh()
    local strategy, err = S.parse_edit(text, ID)
    equal(strategy, nil, (label or text) .. " is refused")
    assert(err and err:find(expected, 1, true), (label or text) .. ": the error was " .. tostring(err))
    return err
end

test("good text gives the strategy, and the edit text reads back the same", function()
    local S = fresh()
    local strategy, err = S.parse_edit(GOOD, ID)
    assert(strategy, err)
    equal(strategy.summary, "Kill adds | then the boss.")
    equal(#strategy.phases, 2)
    equal(strategy.phases[2].name, "Phase 2")
    equal(strategy.cooldowns[2].when, "Phase 2")
    equal(strategy.phases[1].lines[1], "{skull} tanks the boss")
    equal(strategy.cooldowns[1].note, "after the add")
    equal(strategy.cooldowns[2].note, nil)
    equal(strategy.pull_check.resistances[1].school, "fire")
    equal(strategy.pull_check.resistances[1].min, 120)
    equal(strategy.pull_check.min_durability_pct, 80)
    equal(S.to_edit_text(strategy), GOOD)
    -- Blank lines, CRLF, and white space at the ends of a line do not matter.
    local again = S.parse_edit("\r\n  " .. GOOD:gsub("\n", "\r\n") .. "  \r\n\r\n", ID)
    equal(S.to_edit_text(again), GOOD)
end)

test("item and spell links keep check IDs through edit text and drop formatting in the reader", function()
    local S = fresh()
    local edit = assert(S.parse_box("## Pull\n- Use |Hspell:42:0|h[Shield]|h\nCONSUMABLE: |cffaabbcc|Hitem:123:0:0|h[Flask]|h|r\nBUFF: |Hspell:42|h[Shield]|h", ID))
    equal(edit.phases[1].lines[1], "Use Shield")
    local recovered = assert(S.parse_edit(S.to_edit_text(edit), ID))
    local item = S.make_edit_item(recovered, nil, ID.night, "boss", 1, "Lead")
    equal(item.pull_check.consumables[1], "Flask")
    equal(item.pull_check.consumable_ids[1].item_id, 123)
    equal(item.pull_check.links["BUFF:Shield"], "spell:42")
    assert(not S.to_edit_text(edit, true):find("item:", 1, true))
    assert(not S.parse_box("## Pull\n- |Hother:1|h[Bad]|h", ID))
end)

test("named colors on item and spell links leave only the name and check ID", function()
    local S = fresh()
    local edit = assert(S.parse_box("## Pull\n- Go\nCONSUMABLE: |cnIQ4:|Hitem:123:0|h[Flask]|h|r\nBUFF: |cnHEAL:|Hspell:42|h[Shield]|h|r", ID))
    equal(edit.pull_check.links["CONSUMABLE:Flask"], "item:123")
    equal(edit.pull_check.links["BUFF:Shield"], "spell:42")
    assert(not S.parse_box("## Pull\n- |cnBAD|x:|Hitem:123|h[Flask]|h|r", ID))
    assert(not S.parse_box("## Pull\n- |cnIQ4:|Hitem:123|h[Flask]|h|r|x", ID))
end)

test("each line error says the line and what to do", function()
    refused("- a line first\n## Phase", "Line 1: put a ## phase name above the first - line.")
    refused("## P\n- a\nSUMMARY: a\nSUMMARY: b", "Line 4: use SUMMARY: only once.")
    refused("## P\n- a\nCD: Pull | Brindle", "Line 3: write CD: when | player | ability | note")
    refused("## P\n- a\nCD: a | b | c | d | e", "Line 3: write CD:")
    refused("## P\n- a\nRESIST: Fire 120", "Line 3: write RESIST: fire 120.")
    refused("## P\n- a\nRESIST: holy 120", "Line 3: the school must be")
    refused("## P\n- a\nRESIST: fire 0", "Line 3: the resistance must be from 1 to 500.")
    refused("## P\n- a\nRESIST: fire 501", "Line 3: the resistance must be from 1 to 500.")
    refused("## P\n- a\nDURABILITY: eighty", "Line 3: write DURABILITY: 80.")
    refused("## P\n- a\nDURABILITY: 101", "Line 3: the durability must be from 1 to 100.")
    refused("## P\n- a\nDURABILITY: 0", "Line 3: the durability must be from 1 to 100.")
    refused("## P\n- a\nnonsense", "Line 3: start a line with ##, -, SUMMARY:")
    refused("## P\n-no space", "Line 2: start a line with")
    refused("", "Add at least one phase")
    refused("SUMMARY: only a summary", "Add at least one phase")
    refused("## P", "Line 1: the phase \"P\" has no lines")
    refused("## P\n- a\n## Q", "Line 3: the phase \"Q\" has no lines")
    refused("## \n- a", "start a line with")
    refused("## P\n- ", "start a line with")
    refused("## P\n- a\nBUFF:", "Line 3: The buff is empty.")
    refused("## P\n- a\nSUMMARY:", "Line 3: The summary is empty.")
    refused("## P\n- a\nCD: a | | c", "Line 3: The player is empty.")
end)

test("the limits are the limits of the bot", function()
    local S = fresh()
    local function ok(text, label) local s, err = S.parse_edit(text, ID); assert(s, (label or "") .. tostring(err)) end
    ok("## " .. ("a"):rep(60) .. "\n- " .. ("b"):rep(200), "the longest names pass")
    refused("## " .. ("a"):rep(61) .. "\n- b", "Line 1: The phase name has 61 characters. The limit is 60.")
    refused("## P\n- " .. ("b"):rep(201), "Line 2: The line has 201 characters. The limit is 200.")
    ok("SUMMARY: " .. ("s"):rep(400) .. "\n## P\n- a")
    refused("SUMMARY: " .. ("s"):rep(401) .. "\n## P\n- a", "The summary has 401 characters. The limit is 400.")
    ok("## P\n- a\nCD: " .. ("w"):rep(60) .. " | Thalindrasse/Morwennalyn | " .. ("a"):rep(60) .. " | " .. ("n"):rep(120))
    ok("## P\n- a\nCD: w | " .. ("界"):rep(24) .. " | a")
    refused("## P\n- a\nCD: " .. ("w"):rep(61) .. " | p | a", "The cooldown time has 61 characters. The limit is 60.")
    refused("## P\n- a\nCD: w | Sablethornes/Bramblewoven | a", "The player has 25 characters. The limit is 24.")
    refused("## P\n- a\nCD: w | " .. ("界"):rep(25) .. " | a", "The player has 25 characters. The limit is 24.")
    refused("## P\n- a\nCD: w | p | " .. ("a"):rep(61), "The ability has 61 characters. The limit is 60.")
    refused("## P\n- a\nCD: w | p | a | " .. ("n"):rep(121), "The note has 121 characters. The limit is 120.")
    refused("## P\n- a\nBUFF: " .. ("b"):rep(81), "The buff has 81 characters. The limit is 80.")
    refused("## P\n- a\nCONSUMABLE: " .. ("b"):rep(81), "The consumable has 81 characters. The limit is 80.")
    -- Counts: 8 phases, 12 lines in a phase, 40 cooldowns, 20 items in each list, 5 resistances.
    local phases = {}
    for i = 1, 8 do phases[#phases + 1] = "## P" .. i .. "\n- a" end
    ok(table.concat(phases, "\n"))
    refused(table.concat(phases, "\n") .. "\n## P9\n- a", "Line 17: a strategy can have 8 phases at most.")
    local lines = {"## P"}
    for i = 1, 12 do lines[#lines + 1] = "- line " .. i end
    ok(table.concat(lines, "\n"))
    lines[#lines + 1] = "- line 13"
    refused(table.concat(lines, "\n"), "Line 14: a phase can have 12 lines at most.")
    local cds = {"## P", "- a"}
    for i = 1, 40 do cds[#cds + 1] = "CD: t | p | a" .. i end
    ok(table.concat(cds, "\n"))
    cds[#cds + 1] = "CD: t | p | a41"
    refused(table.concat(cds, "\n"), "a strategy can have 40 cooldowns at most.")
    local buffs = {"## P", "- a"}
    for i = 1, 20 do buffs[#buffs + 1] = "BUFF: b" .. i end
    ok(table.concat(buffs, "\n"))
    buffs[#buffs + 1] = "BUFF: b21"
    refused(table.concat(buffs, "\n"), "the pull check can have 20 buffs at most.")
    local resists = {"## P", "- a"}
    for _, school in ipairs({"fire", "frost", "nature", "shadow", "arcane"}) do resists[#resists + 1] = "RESIST: " .. school .. " 100" end
    ok(table.concat(resists, "\n"))
    resists[#resists + 1] = "RESIST: fire 100"
    refused(table.concat(resists, "\n"), "the pull check can have 5 resistances at most.")
end)

test("the edit text is 4,000 characters at most, and the Discord text 3,500", function()
    local S = fresh()
    -- 4,001 characters is too long, whatever the content.
    refused("## P\n- a\n" .. ("x"):rep(4000), "characters. The limit is 4000.")
    -- About 3,650 characters of lines: the edit text fits, the Discord text does not.
    local lines = {"## P"}
    for i = 1, 12 do lines[#lines + 1] = "- " .. ("z"):rep(190) end
    lines[#lines + 1] = "## Q"
    for _ = 1, 7 do lines[#lines + 1] = "- " .. ("y"):rep(190) end
    local text = table.concat(lines, "\n")
    assert(S.char_count(text) <= 4000)
    refused(text, "in Discord. The limit is 3500. Shorten it.")
    -- Four-byte characters count twice, as JavaScript counts them.
    equal(S.char_count("a\240\159\146\128b"), 4)
    equal(S.char_count("\194\183"), 1)
end)

test("the Discord length counts the header, the markers and the pull check as the bot does", function()
    local S = fresh()
    local strategy = assert(S.parse_edit("SUMMARY: {skull}{star}\n## P\n- {moon} x\nCD: a | b | c | {cross}\nBUFF: B\nRESIST: fire 5\nDURABILITY: 9", ID))
    -- Computed with renderBossStrategy of packages/core/src/boss-strategy.ts.
    equal(S.rendered_length(strategy), 149)
    equal(S.char_count(S.to_edit_text(strategy)), 99)
    local second = assert(S.parse_edit("SUMMARY: {circle}{diamond}{triangle}{square}\n## P\n- {moon}{cross}{skull}\n- \195\169\240\159\152\128", ID))
    equal(S.rendered_length(second), 56)
    equal(S.char_count(S.to_edit_text(second)), 78)
end)

test("a pipe typed in the edit box arrives as || and is a single | in the text", function()
    local S = fresh()
    local box = "SUMMARY: a||b\n## P\n- one||two\nCD: now || Brindle || Heroism"
    local plain = assert(S.unescape_box(box))
    equal(plain, "SUMMARY: a|b\n## P\n- one|two\nCD: now | Brindle | Heroism")
    local strategy = assert(S.parse_box(box, ID))
    equal(strategy.summary, "a|b")
    equal(strategy.phases[1].lines[1], "one|two")
    equal(strategy.cooldowns[1].ability, "Heroism")
    equal(S.box_text("a|b"), "a||b")
    -- A pipe in a cooldown cell is a split, as in Discord.
    local _, err = S.parse_box("## P\n- a\nCD: a || b || c || d || e", ID)
    assert(err:find("write CD:", 1, true), err)
end)

test("a color, picture or malformed link code never passes", function()
    local S = fresh()
    for _, bad in ipairs({"|cffff0000red|r", "|TInterface\\Icons\\x:16|t", "|Hitem:bad:0|h[x]|h", "a|b", "a|||b", "|", "x |n y"}) do
        local plain, err = S.unescape_box("## P\n- " .. bad)
        equal(plain, nil, bad)
        assert(err:find("single | sign", 1, true), err)
    end
    -- A doubled pipe in front of "c" is text, never a color.
    local strategy = assert(S.parse_box("## P\n- ||cffff0000red||r", ID))
    equal(strategy.phases[1].lines[1], "|cffff0000red|r")
    -- The stored text has the sign doubled again, so the game shows it and never reads it as a code.
    local item = S.make_edit_item(strategy, nil, "wednesday", "kael'thas", 5, "Lead")
    equal(item.phases[1].lines[1], "||cffff0000red||r")
    -- Control characters and broken UTF-8 never pass.
    equal(S.unescape_box("## P\n- a\1b"), nil)
    -- A tab passes, as in the bot. Other control characters do not.
    equal(S.unescape_box("## P\n- a\tb"), "## P\n- a\tb")
    equal(S.unescape_box("## P\n- a\255b"), nil)
    equal(S.parse_edit("## P\n- a\226\128\168b", ID), nil, "a line break sign")
end)

test("a stored item gives the edit text back, with the pipes undoubled", function()
    local S = fresh()
    local item = {id = 5, night = "wednesday", boss = "Kael'thas", boss_key = "kael'thas", summary = "a||b",
        phases = {{name = "P||1", lines = {"x||y"}}}, cooldowns = {{when = "t", player = "p", ability = "a", note = "n"}},
        pull_check = {buffs = {"B"}, consumables = {}, resistances = {{school = "fire", min = 3}}, min_durability_pct = 7}}
    local text = S.item_edit_text(item)
    equal(text, "SUMMARY: a|b\n## P|1\n- x|y\nCD: t | p | a | n\nBUFF: B\nRESIST: fire 3\nDURABILITY: 7")
    equal(S.box_text(text):find("CD: t || p", 1, true) ~= nil, true)
    -- Edit box in, edit box out: no change.
    local strategy = assert(S.parse_box(S.box_text(text), {boss = "Kael'thas", night = "wednesday"}))
    equal(S.to_edit_text(strategy), text)
end)

local function parts_of(text)
    local bodies, err = fresh().encode_edit("wednesday", "kael'thas", 5, 123456, text)
    assert(bodies, err)
    return bodies
end

test("the parts fit 255 bytes with the prefix, and they join back to the text", function()
    local S = fresh()
    local text = GOOD .. "\nBUFF: a|b%c\r\n" .. ("\195\169"):rep(300)
    local bodies = parts_of(text)
    assert(#bodies > 3)
    for i, body in ipairs(bodies) do
        assert(#body + #"TigerQMST" + 1 <= 255, "part " .. i .. " is " .. #body)
        assert(body:match("^E1|%d+|%a+|%d+|%d+/%d+|[^|]+|[^|]+$"), "one separator form")
    end
    local asm = S.new_assembler()
    local status, edit
    for i, body in ipairs(bodies) do
        status, edit = S.add_edit_part(asm, "Lead", body, 10)
        equal(status, i == #bodies and "done" or "partial")
    end
    equal(edit.text, text)
    equal(edit.night, "wednesday")
    equal(edit.boss_key, "kael'thas")
    equal(edit.base_id, 5)
    -- A repeat of a finished edit does nothing.
    equal((S.add_edit_part(asm, "Lead", bodies[1], 11)), "ignore")
end)

test("parts in any order give the text; a missing part never completes; time runs out", function()
    local S = fresh()
    local text = GOOD .. "\n" .. table.concat({"BUFF: one", "BUFF: two", "BUFF: three"}, "\n") .. ("\nCONSUMABLE: " .. ("c"):rep(70)):rep(8)
    local bodies = parts_of(text)
    assert(#bodies >= 4, #bodies)
    local asm = S.new_assembler()
    local order = {}
    for i = #bodies, 1, -1 do order[#order + 1] = i end
    local last
    for n, i in ipairs(order) do
        local status, edit = S.add_edit_part(asm, "Lead", bodies[i], 5)
        if n < #order then equal(status, "partial") else last = edit end
    end
    equal(last.text, text)
    -- One part is missing.
    asm = S.new_assembler()
    for i = 1, #bodies - 1 do equal((S.add_edit_part(asm, "Lead", bodies[i], 5)), "partial") end
    equal(asm.open.lead ~= nil, true)
    S.prune_assembler(asm, 5 + S.EDIT_IDLE_SECONDS - 1)
    equal(asm.open.lead ~= nil, true, "still open before the idle time")
    S.prune_assembler(asm, 5 + S.EDIT_IDLE_SECONDS + 1)
    equal(asm.open.lead, nil, "dropped after the idle time")
    -- The last part after the time-out starts a new edit, which does not complete.
    equal((S.add_edit_part(asm, "Lead", bodies[#bodies], 100)), "partial")
end)

test("a part that does not fit the form, or does not match the edit, is dropped", function()
    local S = fresh()
    local bodies = parts_of(GOOD .. ("\nBUFF: " .. ("b"):rep(70)):rep(6))
    assert(#bodies >= 2)
    local asm = S.new_assembler()
    equal((S.add_edit_part(asm, "Lead", "E1|1|wednesday|5|1/2|kael'thas", 1)), "ignore", "no text part")
    equal((S.add_edit_part(asm, "Lead", "E2|1|wednesday|5|1/2|kael'thas|abc", 1)), "ignore", "another version")
    equal((S.add_edit_part(asm, "Lead", "E1|01|wednesday|5|1/2|kael'thas|abc", 1)), "ignore", "leading zero")
    equal((S.add_edit_part(asm, "Lead", "E1|1|friday|5|1/2|kael'thas|abc", 1)), "ignore", "bad night")
    equal((S.add_edit_part(asm, "Lead", "E1|1|wednesday|5|3/2|kael'thas|abc", 1)), "ignore", "part above total")
    equal((S.add_edit_part(asm, "Lead", "E1|1|wednesday|5|1/65|kael'thas|abc", 1)), "ignore", "too many parts")
    equal((S.add_edit_part(asm, "Lead", "E1|1|wednesday|5|1/2|kael'thas|a%zzb", 1)), "ignore", "bad escape")
    equal((S.add_edit_part(asm, "Lead", "E1|1|wednesday|5|1/2|kael'thas|a\1b", 1)), "ignore", "control character")
    equal((S.add_edit_part(asm, "Lead", 5, 1)), "ignore", "not a string")
    -- Two parts of one edit that disagree on the boss drop the edit.
    equal((S.add_edit_part(asm, "Lead", "E1|7|wednesday|5|1/2|kael'thas|abc", 1)), "partial")
    equal((S.add_edit_part(asm, "Lead", "E1|7|wednesday|5|2/2|other|def", 1)), "drop")
    equal(asm.open.lead, nil)
    -- The same part with other text drops it too.
    equal((S.add_edit_part(asm, "Lead", "E1|8|wednesday|5|1/2|kael'thas|abc", 1)), "partial")
    equal((S.add_edit_part(asm, "Lead", "E1|8|wednesday|5|1/2|kael'thas|xyz", 1)), "drop")
    -- An edit that is too long to send is refused when it is made.
    local long = {}
    for i = 1, 70 do long[i] = ("q"):rep(230) end
    local none, why = S.encode_edit("wednesday", "kael'thas", 5, 9, table.concat(long, "\n"))
    equal(none, nil)
    equal(why, "too_long")
    equal((S.encode_edit("wednesday", "kael'|thas", 5, 9, "x")), nil, "a boss key with a pipe")
    equal((S.encode_edit("friday", "kael'thas", 5, 9, "x")), nil)
end)

-- The controller. Each client has its own copy of the Strategy module and its own fake game.
local ROSTER = {{name = "Lead", rank = 2, class = "WARRIOR"}, {name = "Assist", rank = 1, class = "PRIEST"},
    {name = "Bee", rank = 0, class = "DRUID"}, {name = "Cat", rank = 0, class = "MAGE"}}

local function data(id, pull_check)
    return {
        schema = 1, revision = "s1-" .. ("a"):rep(64),
        nights = {{key = "wednesday", label = "Wednesday"}, {key = "sunday", label = "Sunday"}}, my_nights = {},
        strategies = {{
            id = id or 5, night = "wednesday", boss = "Kael'thas", boss_key = "kael'thas", summary = "Kill adds.",
            phases = {{name = "Phase 1", lines = {"Face away."}}}, cooldowns = {},
            pull_check = pull_check or {buffs = {}, consumables = {}, resistances = {}}, confirmed_at = "2026-12-05T18:00:00.000Z",
        }},
    }
end

local function make_client(name, opts)
    opts = opts or {}
    local S = fresh()
    S.load(data(opts.local_id, opts.pull_check))
    local ns = {Strategy = S}
    local RaidTools = assert(loadfile("addon/TigerQuartermaster/RaidTools.lua"))("TigerQuartermaster", ns)
    local c = {sent = {}, msgs = {}, events = {}, applied = {}, clock = 100, opts = opts, S = S, enabled = {}, tools = RaidTools}
    c.api = {
        GetTime = function() return c.clock end,
        UnitName = function() return name end,
        IsInRaid = function() return opts.in_raid ~= false end,
        IsInGuild = function() return true end,
        GetGuildInfo = function() return "Tiger Team" end,
        GetNumGroupMembers = function() return #ROSTER end,
        GetRaidRosterInfo = function(i)
            local m = ROSTER[i]
            return m.name, m.rank, 1, 60, m.class, m.class, "Zone", true
        end,
        InCombatLockdown = function() return false end,
        C_ChatInfo = {
            SendAddonMessage = function(prefix, body, channel, target)
                if c.opts.refuse and c.opts.refuse > 0 then c.opts.refuse = c.opts.refuse - 1 return 3 end
                c.sent[#c.sent + 1] = {prefix = prefix, body = body, channel = channel, target = target, at = c.clock}
                return 0
            end,
            InChatMessagingLockdown = function() return c.opts.lockdown == true end,
        },
    }
    local ctx = {
        prefs = function() return {} end,
        enabled = function(n) return c.enabled[n] ~= false end,
        demo = function() return opts.demo == true end,
        nights = function() return {} end, bosses = function() return {} end, find = S.find,
        night_label = function() return "" end, current_pick = function() return nil end, show_boss = function() end,
        message = function(text) c.msgs[#c.msgs + 1] = text end,
        error = function(where, err) error(where .. ": " .. tostring(err), 0) end,
        open_checks = function() end, demo_roster = function() return {} end,
        player_class = function() return "WARRIOR" end,
        module_names_off = function() return {} end,
        module_label = function(n) return n end,
        has_target = function() return false end,
        apply_strategy_edit = function(item, source) c.applied[#c.applied + 1] = item; c.kept = source; S.set_edit(item) end,
        record_strategy_edit = function(fields) c.events[#c.events + 1] = fields end,
    }
    c.rt = RaidTools.install(c.api, ctx)
    return c
end

local function drain(c)
    for _ = 1, 400 do
        if not c.rt.edit_out then break end
        c.rt:on_tick()
        c.clock = c.clock + 0.1
    end
end

local function box_of(c) return c.S.box_text(GOOD) end

test("optional check IDs stay within one edit and expire without blocking E1", function()
    local S = fresh()
    local first = "I1|123456|wednesday|5|boss|C1:item:123"
    local text = "## Pull\n- Go\nCONSUMABLE: Flask"
    local body = S.encode_edit("wednesday", "boss", 5, 123456, text)[1]
    local function receive(message, sender, now)
        local asm = S.new_assembler()
        S.add_edit_part(asm, sender, message, 0)
        local status, edit = S.add_edit_part(asm, "Lead", body, now or 1)
        equal(status, "done")
        equal(edit.text, text)
        return edit.ids
    end
    equal(receive(first, "Lead").C1, "item:123")
    equal(receive(first, "Assist"), nil)
    equal(receive(first, "Lead", 31), nil)
    for _, change in ipairs({{"123456", "123457"}, {"wednesday", "sunday"}, {"boss", "other"}, {"|5|", "|6|"},
        {"item:123", "item:0"}, {"C1", "C21"}, {"item", "other"}}) do
        equal(receive(first:gsub(change[1], change[2]), "Lead"), nil)
    end
end)

test("all forty linked checks fit the message limit and survive reload", function()
    local lead, bee = make_client("Lead"), make_client("Bee")
    local lines = {"## Pull", "- Go"}
    for i = 1, 20 do
        lines[#lines + 1] = "BUFF: Buff " .. i .. " [spell:2147483647]"
        lines[#lines + 1] = "CONSUMABLE: Flask " .. i .. " [item:" .. (1000000000 + i) .. "]"
    end
    assert(lead.rt:save_strategy_edit(lead.S.find("wednesday", "kael'thas"), table.concat(lines, "\n")))
    drain(lead)
    for _, sent in ipairs(lead.sent) do
        assert(#sent.body + #"TigerQMT" + 1 <= 255)
        bee.rt:on_message(sent.body, "RAID", "Lead")
    end
    local check = assert(bee.S.rebuild_edit(bee.kept)).pull_check
    for i = 1, 20 do
        equal(check.links["BUFF:Buff " .. i], "spell:2147483647")
        equal(check.links["CONSUMABLE:Flask " .. i], "item:" .. (1000000000 + i))
    end
end)

test("plain E1 readers get check names and current clients keep optional IDs", function()
    local lead, old, current = make_client("Lead"), make_client("Bee"), make_client("Bee")
    local plain = "## Pull\n- Go\nBUFF: Shield\nCONSUMABLE: Greater Fire Protection Potion"
    local linked = "## Pull\n- Go\nBUFF: Shield [spell:42]\nCONSUMABLE: Greater Fire Protection Potion [item:123]"
    assert(lead.rt:save_strategy_edit(lead.S.find("wednesday", "kael'thas"), linked))
    drain(lead)
    local asm, text = old.S.new_assembler()
    for _, sent in ipairs(lead.sent) do
        assert(#sent.body + #"TigerQMT" + 1 <= 255)
        if sent.body:sub(1, 3) == "E1|" then
            local status, edit = old.S.add_edit_part(asm, "Lead", sent.body, 0)
            if status == "done" then text = edit.text end
            old.rt:on_message(sent.body, "RAID", "Lead")
        end
        current.rt:on_message(sent.body, "RAID", "Lead")
    end
    equal(text, plain, "legacy check lines")
    equal(lead.events[1].text, plain)
    equal(old.applied[1].pull_check.consumables[1], "Greater Fire Protection Potion")
    local check = current.applied[1].pull_check
    equal(check.links["BUFF:Shield"], "spell:42")
    equal(check.consumable_ids[1].item_id, 123)
    equal(current.kept.text, linked)
    local plain_id = old.tools.rules_for(old.applied[1]).id
    equal(plain_id, 3254328123, "plain E1 ID from c598f630")
    local rules = lead.tools.rules_for(lead.applied[1])
    equal(rules.id, plain_id, "lead with links")
    equal(current.tools.rules_for(current.applied[1]).id, plain_id, "reader with links")
    old.api.GetInventoryItemDurability = function() return 90, 100 end
    old.rt:on_check_message(lead.tools.encode_query("1234", rules), "RAID", "Lead")
    local answer = assert(lead.tools.decode_answer(old.sent[1].body))
    equal(answer.dur, 90)
    equal(lead.tools.judge(rules, answer).unscored, nil, "plain reader returns a verdict")
end)

test("controller: a lead's Save shows the edit, sends paced parts, and writes one outbox event", function()
    local lead = make_client("Lead")
    local item = lead.S.find("wednesday", "kael'thas")
    local ok, edited = lead.rt:save_strategy_edit(item, box_of(lead))
    equal(ok, true, tostring(edited))
    equal(#lead.sent, 0, "nothing is sent in the Save call itself")
    equal(#lead.events, 1)
    equal(lead.events[1].night, "wednesday")
    equal(lead.events[1].boss_key, "kael'thas")
    equal(lead.events[1].strategy_id, 5)
    equal(lead.events[1].text, GOOD)
    local shown = lead.S.find("wednesday", "kael'thas")
    equal(shown.edited, true)
    equal(shown.edited_by, "Lead")
    equal(shown.id, 5)
    equal(shown.summary, "Kill adds || then the boss.", "stored text has the pipe doubled")
    -- One part for each tick of 0.35 s, never two at the same time.
    lead.rt:on_tick()
    equal(#lead.sent, 1)
    lead.rt:on_tick()
    equal(#lead.sent, 1, "the second part waits")
    lead.clock = lead.clock + 0.4
    lead.rt:on_tick()
    equal(#lead.sent, 2)
    drain(lead)
    assert(#lead.sent >= 2)
    local total = tonumber(lead.sent[1].body:match("|%d+/(%d+)|"))
    equal(#lead.sent, total, "every part was sent once")
    for i = 2, #lead.sent do assert(lead.sent[i].at - lead.sent[i - 1].at >= 0.34, "paced") end
    for _, sent in ipairs(lead.sent) do
        equal(sent.prefix, "TigerQMT")
        equal(sent.channel, "RAID")
        assert(#sent.body + #"TigerQMT" + 1 <= 255)
    end
    equal(#lead.events, 1, "still one event")
    equal(lead.rt.edit_out, nil)
end)

test("controller: a raider gets the edit from a lead on RAID, in any order, and shows it as an edit", function()
    local lead = make_client("Lead")
    lead.rt:save_strategy_edit(lead.S.find("wednesday", "kael'thas"), box_of(lead))
    drain(lead)
    local bee = make_client("Bee")
    for i = #lead.sent, 1, -1 do
        bee.rt:on_message(lead.sent[i].body, "RAID", "Lead")
        if i > 1 then equal(bee.S.find("wednesday", "kael'thas").edited, nil, "not before the last part") end
    end
    local shown = bee.S.find("wednesday", "kael'thas")
    equal(shown.edited, true)
    equal(shown.edited_by, "Lead")
    equal(shown.summary, "Kill adds || then the boss.")
    equal(shown.phases[2].name, "Phase 2")
    equal(#bee.sent, 0, "a raider sends nothing")
    equal(#bee.events, 0, "a raider writes no outbox event")
    assert(bee.msgs[#bee.msgs]:find("Lead edited Kael'thas. The edit is not confirmed.", 1, true))
    -- A newer confirmed strategy (a higher ID) replaces the edit.
    bee.S.load(data(6))
    equal(bee.S.find("wednesday", "kael'thas").edited, nil)
    equal(bee.S.find("wednesday", "kael'thas").id, 6)
    -- An equal ID keeps the edit.
    local again = make_client("Bee")
    for _, sent in ipairs(lead.sent) do again.rt:on_message(sent.body, "RAID", "Assist") end
    equal(again.S.find("wednesday", "kael'thas").edited, true, "an assistant is a lead")
    again.S.load(data(5))
    equal(again.S.find("wednesday", "kael'thas").edited, true)
end)

test("controller: a raider refuses a non-lead, a whisper, a wrong switch, and a newer copy", function()
    local lead = make_client("Lead")
    lead.rt:save_strategy_edit(lead.S.find("wednesday", "kael'thas"), box_of(lead))
    drain(lead)
    local function played(client, channel, sender)
        for _, sent in ipairs(lead.sent) do client.rt:on_message(sent.body, channel or "RAID", sender or "Lead") end
        return client.S.find("wednesday", "kael'thas").edited
    end
    equal(played(make_client("Bee"), "RAID", "Cat"), nil, "a raider is not a lead")
    equal(played(make_client("Bee"), "WHISPER", "Lead"), nil, "a whisper")
    equal(played(make_client("Bee"), "PARTY", "Lead"), nil, "another channel")
    equal(played(make_client("Bee", {in_raid = false}), "RAID", "Lead"), nil, "not in a raid")
    local off = make_client("Bee")
    off.enabled.strategy = false
    equal(played(off), nil, "Boss strategy is off")
    equal(played(make_client("Bee", {local_id = 9})), nil, "this PC has a newer strategy")
    equal(played(make_client("Bee", {local_id = 3})), true, "this PC has an older strategy")
    -- The lead's own echo is ignored.
    local echo = make_client("Lead")
    for _, sent in ipairs(lead.sent) do echo.rt:on_message(sent.body, "RAID", "Lead") end
    equal(echo.S.find("wednesday", "kael'thas").edited, nil)
    -- A text that the parser refuses is dropped.
    local bad = make_client("Bee")
    local bodies = assert(bad.S.encode_edit("wednesday", "kael'thas", 5, 424242, "## P\n- a\nRESIST: holy 5\n"))
    for _, body in ipairs(bodies) do bad.rt:on_message(body, "RAID", "Lead") end
    equal(bad.S.find("wednesday", "kael'thas").edited, nil, "the text has a bad line")
    -- A color code in a sent text is plain text on the raider's PC: the stored sign is doubled.
    local color = make_client("Bee")
    bodies = assert(color.S.encode_edit("wednesday", "kael'thas", 5, 424243, "## P\n- |cffff0000red|r\n"))
    for _, body in ipairs(bodies) do color.rt:on_message(body, "RAID", "Lead") end
    equal(color.S.find("wednesday", "kael'thas").phases[1].lines[1], "||cffff0000red||r")
    local missing = make_client("Bee")
    for i = 1, #lead.sent - 1 do missing.rt:on_message(lead.sent[i].body, "RAID", "Lead") end
    equal(missing.S.find("wednesday", "kael'thas").edited, nil, "a part is missing")
    missing.clock = missing.clock + 40
    missing.rt:on_tick()
    equal(missing.rt.edit_asm.open.lead, nil, "the open edit times out")
end)

test("controller: only a lead saves, and only with the switch on and a good text", function()
    local bee = make_client("Bee")
    local item = bee.S.find("wednesday", "kael'thas")
    local ok, err = bee.rt:save_strategy_edit(item, box_of(bee))
    equal(ok, false)
    assert(err:find("Only the raid lead and assistants", 1, true), err)
    equal(#bee.events, 0)
    equal(#bee.applied, 0)
    local lead = make_client("Lead")
    lead.enabled.strategy = false
    ok, err = lead.rt:save_strategy_edit(lead.S.find("wednesday", "kael'thas"), box_of(lead))
    equal(ok, false)
    assert(err:find("Boss strategy is off", 1, true), err)
    lead.enabled.strategy = nil
    ok, err = lead.rt:save_strategy_edit(lead.S.find("wednesday", "kael'thas"), "## P\n- a\nRESIST: holy 5")
    equal(ok, false)
    assert(err:find("Line 3", 1, true), err)
    ok, err = lead.rt:save_strategy_edit(lead.S.find("wednesday", "kael'thas"), "## P\n- |cffff0000red|r")
    equal(ok, false)
    assert(err:find("single | sign", 1, true), err)
    equal(#lead.events, 0)
    equal(#lead.applied, 0)
    equal(lead.rt.edit_out, nil)
    equal(lead.S.find("wednesday", "kael'thas").edited, nil)
end)

test("controller: the queue waits in a chat lockdown and backs off when the game refuses a part", function()
    local lead = make_client("Lead", {lockdown = true})
    lead.rt:save_strategy_edit(lead.S.find("wednesday", "kael'thas"), box_of(lead))
    for _ = 1, 20 do lead.rt:on_tick(); lead.clock = lead.clock + 1 end
    equal(#lead.sent, 0, "no send in a lockdown")
    equal(lead.rt.edit_out ~= nil, true, "the queue waits")
    lead.opts.lockdown = false
    lead.opts.refuse = 2
    lead.rt:on_tick()
    equal(#lead.sent, 0, "the game refused the first try")
    lead.rt:on_tick()
    equal(#lead.sent, 0, "back off")
    lead.clock = lead.clock + 1.6
    lead.rt:on_tick()
    equal(#lead.sent, 0, "refused again")
    lead.clock = lead.clock + 1.6
    drain(lead)
    equal(lead.rt.edit_out, nil)
    equal(lead.sent[1].body:match("|(%d+)/") , "1", "the first part goes first")
    equal(#lead.events, 1)
    -- A lockdown that starts in the middle stops the queue; a long stop ends it with a message.
    local mid = make_client("Lead")
    mid.rt:save_strategy_edit(mid.S.find("wednesday", "kael'thas"), box_of(mid))
    mid.rt:on_tick()
    mid.opts.lockdown = true
    for _ = 1, 40 do mid.clock = mid.clock + 1; mid.rt:on_tick() end
    equal(mid.rt.edit_out, nil)
    assert(mid.msgs[#mid.msgs]:find("did not get the whole edit", 1, true), mid.msgs[#mid.msgs])
end)

test("controller: the demo works on this PC only, with no send and no outbox event", function()
    local demo = make_client("Bee", {demo = true})
    local ok, edited = demo.rt:save_strategy_edit(demo.S.find("wednesday", "kael'thas"), box_of(demo))
    equal(ok, true, tostring(edited))
    equal(#demo.applied, 1)
    equal(demo.S.find("wednesday", "kael'thas").edited, true)
    equal(demo.rt.edit_out, nil)
    for _ = 1, 10 do demo.rt:on_tick(); demo.clock = demo.clock + 1 end
    equal(#demo.sent, 0)
    equal(#demo.events, 0)
    -- The demo reads no edit from the raid either.
    local lead = make_client("Lead")
    lead.rt:save_strategy_edit(lead.S.find("wednesday", "kael'thas"), box_of(lead))
    drain(lead)
    local other = make_client("Cat", {demo = true})
    for _, sent in ipairs(lead.sent) do other.rt:on_message(sent.body, "RAID", "Lead") end
    equal(other.S.find("wednesday", "kael'thas").edited, nil)
end)

test("controller: a kept edit comes back after a reload on the lead and on a raider, until a newer confirmed copy", function()
    local lead = make_client("Lead")
    local ok = lead.rt:save_strategy_edit(lead.S.find("wednesday", "kael'thas"), box_of(lead))
    equal(ok, true)
    drain(lead)
    local raider = make_client("Bee")
    for _, sent in ipairs(lead.sent) do raider.rt:on_message(sent.body, "RAID", "Lead") end
    for _, c in ipairs({lead, raider}) do
        equal(type(c.kept), "table", "the source is given to keep")
        equal(c.kept.editor, "Lead")
        -- A reload: a new module with the same data, then the kept source.
        local S = fresh()
        S.load(data())
        equal(S.find("wednesday", "kael'thas").edited, nil)
        local item = S.rebuild_edit(c.kept)
        equal(type(item), "table", "the kept edit rebuilds")
        S.set_edit(item)
        local shown = S.find("wednesday", "kael'thas")
        equal(shown.edited, true)
        equal(shown.edited_by, "Lead")
        equal(S.item_edit_text(shown), S.item_edit_text(c.S.find("wednesday", "kael'thas")))
        -- A newer confirmed copy makes the kept edit old.
        local newer = fresh()
        newer.load(data(6))
        equal(newer.rebuild_edit(c.kept), nil)
    end
    -- A bad source never rebuilds.
    local S = fresh()
    S.load(data())
    equal(S.rebuild_edit(nil), nil)
    equal(S.rebuild_edit({night = "friday", boss_key = "kael'thas", base_id = 5, text = "x", editor = "Lead"}), nil)
    equal(S.rebuild_edit({night = "wednesday", boss_key = "kael'thas", base_id = 5, text = 7, editor = "Lead"}), nil)
end)

test("suggest: a { sign lists raid markers, filtered by prefix, with their icons", function()
    local S = fresh()
    local all = S.suggest("- Tank {", {})
    equal(all.kind, "marker")
    equal(all.prefix_start, 8)
    equal(#all.items, 8)
    equal(all.items[1].label, "skull")
    equal(all.items[1].marker, 8)
    local some = S.suggest("- {TRI", {})
    equal(#some.items, 1)
    equal(some.items[1].insert, "{triangle}")
    equal(#S.suggest("{s", {}).items, 3, "skull, square, star")
    equal(#S.suggest("{zzz", {}).items, 0)
    equal(S.suggest("- Tank {skull} done", {}), nil, "a closed marker gives no list")
end)

test("suggest: an @ sign lists the roster and the names in the text, with no more than 8", function()
    local S = fresh()
    local r = S.suggest("- @al", {"Alder Stone", "Blair Oak", "alfred"}, "CD: Pull || Alma || Heroism")
    equal(r.kind, "player")
    equal(r.prefix_start, 3)
    local labels = {}
    for _, item in ipairs(r.items) do labels[#labels + 1] = item.insert end
    equal(table.concat(labels, ","), "Alder Stone,alfred,Alma")
    local many = {}
    for i = 1, 20 do many[i] = "Name" .. string.format("%02d", i) end
    equal(#S.suggest("@N", many).items, 8)
    equal(S.suggest("mail@al", {"Alder"}), nil, "an @ inside a word is not a mention")
    equal(S.suggest("- @Alder Stone", {"Alder"}), nil, "a space ends the mention")
end)

test("suggest: a / at the start of a line lists the line types", function()
    local S = fresh()
    local r = S.suggest("## Phase 1\n/", {})
    equal(r.kind, "line")
    equal(r.prefix_start, 12)
    equal(#r.items, 8)
    local cd = S.suggest("/c", {})
    equal(#cd.items, 2, "cd and consumable")
    -- A template inserts only the start of the line. The order of the parts is a hint, not text to delete.
    local cd_item = S.suggest("/cd", {}).items[1]
    equal(cd_item.insert, "CD: ")
    equal(cd_item.fields, "when | player | ability | note (the note is optional)")
    equal(cd_item.hint, cd_item.fields)
    equal(S.suggest("/d", {}).items[1].insert, "DURABILITY: ")
    for _, kind in ipairs(S.LINE_TYPES) do
        assert(not kind.insert:find("when", 1, true) and not kind.insert:find("fire 120", 1, true) and not kind.insert:find("80", 1, true),
            kind.key .. ": the template has no sample text to delete")
    end
    equal(S.suggest("- a / b", {}), nil, "a / inside a line is plain text")
    equal(S.suggest("plain", {}), nil)
end)

test("suggest: accepting replaces the typed part, doubles a | sign, and puts the cursor after it", function()
    local S = fresh()
    local text = "- Tank {tri here"
    local before = text:sub(1, 11)
    local r = S.suggest(before, {})
    local new_text, cursor = S.apply_suggestion(text, 11, r, r.items[1])
    equal(new_text, "- Tank {triangle} here")
    equal(cursor, 17)
    local cd_text = "/cd"
    local c = S.suggest(cd_text, {})
    local out = S.apply_suggestion(cd_text, 3, c, c.items[1])
    equal(out, "CD: ")
    equal(S.unescape_box(out), "CD: ")
    local who = "- @Ald"
    local p = S.suggest(who, {"Alder"})
    equal((S.apply_suggestion(who, 6, p, p.items[1])), "- Alder")
end)

test("role filter: words match at word limits, in any case, and a player name of the role counts", function()
    local S = fresh()
    equal(S.line_for_role("Tanks swap at 3 stacks", "tank", {}), true)
    equal(S.line_for_role("Alder Stone picks up adds", "tank", {["alder stone"] = "tank"}), true)
    equal(S.line_for_role("Mages sheep {moon}", "tank", {}), false)
    equal(S.line_for_role("Tankard for all", "tank", {}), false)
    equal(S.line_for_role("TAUNT on the add", "tank", {}), true)
    equal(S.line_for_role("Healers spread out", "healer", {}), true)
    equal(S.line_for_role("Decurse group 3", "healer", {}), true)
    equal(S.line_for_role("Tanks swap", "healer", {}), false)
    equal(S.line_for_role("Alder Stone picks up adds", "healer", {["alder stone"] = "tank"}), false, "a name of another role")
    equal(S.line_for_role("Alder Stonehenge", "tank", {["alder stone"] = "tank"}), false, "a name ends at a word limit")
    equal(S.line_for_role(nil, "tank", {}), false)
    local cd = {when = "Pull", player = "Alder Stone", ability = "Shield Wall"}
    equal(S.cooldown_for_role(cd, "tank", {["alder stone"] = "tank"}, {}), true, "the player has the role")
    equal(S.cooldown_for_role(cd, "tank", {}, {["shield wall"] = "tank"}), true, "the ability has the role")
    equal(S.cooldown_for_role(cd, "healer", {["alder stone"] = "tank"}, {["shield wall"] = "tank"}), false)
end)

test("tool bar: a line goes below the cursor line, with the next phase number", function()
    local S = fresh()
    local text, cursor = S.insert_line("## Phase 1: Pull\n- a\n- b", 19, "line")
    equal(text, "## Phase 1: Pull\n- a\n- \n- b")
    equal(cursor, #"## Phase 1: Pull\n- a\n- ", "the cursor is at the end of the new line")
    text, cursor = S.insert_line("## Phase 1: Pull\n- a\n## Phase 2: Add", 3, "phase")
    equal(text, "## Phase 1: Pull\n## Phase 3: \n- a\n## Phase 2: Add", "two phase lines: the next is 3")
    equal(cursor, #"## Phase 1: Pull\n## Phase 3: ")
    text, cursor = S.insert_line("", 0, "phase")
    equal(text, "## Phase 1: ")
    equal(cursor, 12)
    text = S.insert_line("- a", 0, "durability")
    equal(text, "- a\nDURABILITY: ")
    equal(select(1, S.insert_line("- a", 0, "nothing")), "- a", "an unknown key changes nothing")
end)

test("tool bar: an inserted cooldown line reads with no pipe error", function()
    local S = fresh()
    local text, cursor = S.insert_line("## Phase 1: Pull\n- Tank the boss", 5, "cd")
    equal(text, "## Phase 1: Pull\nCD: \n- Tank the boss")
    local typed = "## Phase 1: Pull\nCD: Pull || Brindle || Heroism\n- Tank the boss"
    local strategy, err = S.parse_box(typed, ID)
    assert(strategy, err)
    equal(strategy.cooldowns[1].player, "Brindle")
    local doubled = S.box_text("a | b")
    equal(doubled, "a || b")
    -- A line type with a pipe is doubled in the box.
    local saved = S.LINE_TYPES[1].insert
    S.LINE_TYPES[1].insert = "x|"
    equal(select(1, S.insert_line("a", 0, "phase")), "a\n## Phase 1: ", "a phase uses its own number text")
    S.LINE_TYPES[1].insert = saved
    local piped
    for _, kind in ipairs(S.LINE_TYPES) do if kind.key == "line" then kind.insert = "- |"; piped = kind end end
    equal(select(1, S.insert_line("a", 0, "line")), "a\n- ||", "each | sign is doubled for the box")
    piped.insert = "- "
    equal(cursor, #"## Phase 1: Pull\nCD: ")
end)

test("tool bar: move up and down keep the cursor on the line, and the ends do nothing", function()
    local S = fresh()
    local text, cursor = S.move_line("a\nb\nc", 2, -1)
    equal(text, "b\na\nc")
    equal(cursor, 0, "the cursor is on line 1")
    equal(select(1, S.move_line("a\nb\nc", 0, -1)), "a\nb\nc", "move up on line 1")
    equal(select(2, S.move_line("a\nb\nc", 0, -1)), 0)
    text, cursor = S.move_line("a\nb\nc", 1, 1)
    equal(text, "b\na\nc")
    equal(cursor, 3, "the same column on line 2")
    equal(select(1, S.move_line("a\nb\nc", 4, 1)), "a\nb\nc", "move down on the last line")
    text, cursor = S.move_line("long line\nx", 5, 1)
    equal(text, "x\nlong line")
    equal(cursor, 7, "the cursor stays on the moved line, at the same column")
end)

test("tool bar: delete removes the cursor line and puts the cursor at the start of the next", function()
    local S = fresh()
    local text, cursor = S.delete_line("a\nb\nc", 2)
    equal(text, "a\nc")
    equal(cursor, 2)
    text, cursor = S.delete_line("a\nb", 2)
    equal(text, "a", "the last line goes")
    equal(cursor, 1)
    text, cursor = S.delete_line("only", 2)
    equal(text, "")
    equal(cursor, 0)
    equal(select(1, S.delete_line("a\nb\nc", 0)), "b\nc")
end)

local function id_data(consumables, ids)
    local raw = data()
    raw.strategies[1].pull_check = {buffs = {}, consumables = consumables, consumable_ids = ids, resistances = {}}
    return raw
end

local function edit_with(S, consumable_lines)
    local base = S.find("wednesday", "kael'thas")
    local plain = assert(S.parse_edit("## P\n- x\n" .. consumable_lines, ID))
    return S.make_edit_item(plain, base, "wednesday", "kael'thas", base.id, "Lead")
end

test("an edit keeps the IDs of the names it keeps, and a renamed consumable gets none", function()
    local S = fresh()
    S.load(id_data({"Flask", "Elixir"}, {{name = "Flask", item_id = 11, aura_spell_id = 21}, {name = "Elixir", item_id = 12}}))
    local item = edit_with(S, "CONSUMABLE: Elixir\nCONSUMABLE: Flask of Power")
    equal(#item.pull_check.consumable_ids, 1)
    equal(item.pull_check.consumable_ids[1].name, "Elixir")
    equal(item.pull_check.consumable_ids[1].item_id, 12)
    equal(item.pull_check.consumable_ids[1].aura_spell_id, nil)
    -- The edit text has no ID, and a text that still names Flask keeps its aura ID.
    equal(S.item_edit_text(item):find("12", 1, true), nil)
    local same = edit_with(S, "CONSUMABLE: Flask")
    equal(same.pull_check.consumable_ids[1].aura_spell_id, 21)
    -- A removed consumable drops its IDs. IDs come from the confirmed base, never from an earlier edit.
    local none = edit_with(S, "BUFF: Fortitude")
    equal(#none.pull_check.consumable_ids, 0)
    S.set_edit(item)
    local again = edit_with(S, "CONSUMABLE: Elixir")
    equal(again.pull_check.consumable_ids[1].item_id, 12)
end)

test("an edit of a pipe name matches the stored name, and an edit without a base has no IDs", function()
    local S = fresh()
    S.load(id_data({"Mix||A"}, {{name = "Mix||A", item_id = 31}}))
    local item = edit_with(S, "CONSUMABLE: Mix|A")
    equal(item.pull_check.consumables[1], "Mix||A")
    equal(item.pull_check.consumable_ids[1].item_id, 31)
    local plain = assert(S.parse_edit("## P\n- x\nCONSUMABLE: Mix|A", ID))
    equal(#S.make_edit_item(plain, nil, "wednesday", "kael'thas", 5, "Lead").pull_check.consumable_ids, 0)
end)

test("a rebuilt edit takes the IDs of the confirmed copy and drops them for a name that changed", function()
    local S = fresh()
    S.load(id_data({"Flask"}, {{name = "Flask", item_id = 11}}))
    local source = {night = "wednesday", boss_key = "kael'thas", base_id = 5, text = "## P\n- x\nCONSUMABLE: Flask\nCONSUMABLE: Food", editor = "Lead"}
    local item = assert(S.rebuild_edit(source))
    equal(#item.pull_check.consumable_ids, 1)
    equal(item.pull_check.consumable_ids[1].item_id, 11)
    -- The same confirmed ID with data from an older installer that had no IDs.
    local old = fresh()
    old.load(id_data({"Flask"}, nil))
    equal(#assert(old.rebuild_edit(source)).pull_check.consumable_ids, 0)
end)

local FLASK_CHECK = {buffs = {}, consumables = {"Flask"}, consumable_ids = {{name = "Flask", item_id = 11, aura_spell_id = 21}}, resistances = {}}
local NO_FLASK = "## P\n- x"
local WITH_FLASK = "## P\n- x\nCONSUMABLE: Flask"

test("linked consumables keep the plain pull check ID of the confirmed item", function()
    local c = make_client("Lead", {pull_check = FLASK_CHECK})
    local plain = c.tools.rules_for(edit_with(c.S, "CONSUMABLE: Flask"))
    equal(plain.id, 3784234916, "plain E1 ID with confirmed IDs from c598f630")
    local linked = c.tools.rules_for(edit_with(c.S, "CONSUMABLE: Flask [item:123]"))
    equal(linked.consumable_ids[1].item_id, 123)
    equal(linked.id, plain.id)
end)

test("controller: removing then restoring a verified consumable in raid edits keeps the confirmed IDs", function()
    local lead = make_client("Lead", {pull_check = FLASK_CHECK})
    local ok, err = lead.rt:save_strategy_edit(lead.S.find("wednesday", "kael'thas"), NO_FLASK)
    equal(ok, true, tostring(err))
    equal(#lead.S.find("wednesday", "kael'thas").pull_check.consumable_ids, 0)
    ok, err = lead.rt:save_strategy_edit(lead.S.find("wednesday", "kael'thas"), WITH_FLASK)
    equal(ok, true, tostring(err))
    local ids = lead.S.find("wednesday", "kael'thas").pull_check.consumable_ids
    equal(#ids, 1, "the restored Flask has its ID again")
    equal(ids[1].item_id, 11)
    equal(ids[1].aura_spell_id, 21)
end)

test("controller: an edit from an older confirmed copy takes no IDs from it, live or rebuilt", function()
    local lead = make_client("Lead", {pull_check = FLASK_CHECK})
    lead.rt:save_strategy_edit(lead.S.find("wednesday", "kael'thas"), WITH_FLASK)
    drain(lead)
    -- The raider only has the older confirmed copy (ID 4). The edit starts from ID 5.
    local bee = make_client("Bee", {local_id = 4, pull_check = FLASK_CHECK})
    for _, sent in ipairs(lead.sent) do bee.rt:on_message(sent.body, "RAID", "Lead") end
    local shown = bee.S.find("wednesday", "kael'thas")
    equal(shown.edited, true)
    equal(#shown.pull_check.consumable_ids, 0, "live edit")
    local S = fresh()
    S.load(data(4, FLASK_CHECK))
    equal(#assert(S.rebuild_edit(lead.kept)).pull_check.consumable_ids, 0, "rebuilt edit")
end)

print("strategy edit tests passed")
