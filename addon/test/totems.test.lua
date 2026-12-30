-- Tests for Totems.lua: the wire, the sender checks, the stale-plan rules and the controller.
local Totems = assert(dofile("addon/TigerQuartermaster/Totems.lua"))

local count = 0
local function equal(a, b, msg)
    assert(a == b, (msg and (msg .. ": ") or "") .. tostring(a) .. " ~= " .. tostring(b))
end
local function test(name, fn)
    local ok, err = pcall(fn)
    if not ok then error(name .. ": " .. tostring(err), 0) end
    count = count + 1
    print("PASS " .. name)
end

-- A fake raid. The test edits c.members, c.in_raid and c.clock, and reads c.sent.
local function make(self_name, members)
    local c = {in_raid = true, members = members, sent = {}, clock = 1000, tick = 0, locked = false, accept = true, realm = "Forever"}
    c.deps = {
        roster = function() return c.in_raid, c.members, {self_name = self_name, self_realm = c.realm} end,
        send = function(body) if c.accept then c.sent[#c.sent + 1] = body end return c.accept end,
        locked = function() return c.locked end,
        now = function() return c.tick end,
        clock = function() return c.clock end,
    }
    c.t = Totems.new(c.deps)
    -- Sends every part and gives the bodies.
    c.flush = function()
        local from = #c.sent + 1
        for _ = 1, 400 do c.tick = c.tick + 1; c.t:tick(c.tick) end
        local out = {}
        for i = from, #c.sent do out[#out + 1] = c.sent[i] end
        return out
    end
    return c
end
local function raid()
    return {
        {name = "Lead", rank = 2, class = "WARRIOR", subgroup = 1},
        {name = "Assist", rank = 1, class = "PRIEST", subgroup = 1},
        {name = "Zed", rank = 0, class = "SHAMAN", subgroup = 2},
        {name = "Ann", rank = 0, class = "SHAMAN", subgroup = 2},
        {name = "Mo", rank = 0, class = "SHAMAN", subgroup = 1},
        {name = "Cat", rank = 0, class = "MAGE", subgroup = 3},
    }
end
local function id(name, realm) return Totems.identity(name, realm, "Forever") end

test("a plan encodes to one exact form and decodes back", function()
    local plan = {[id("Zed")] = {earth = "stoneskin", air = "windfury"}, [id("Ann")] = {fire = "searing", water = "manatide"}}
    local bodies = Totems.encode(5, plan)
    equal(#bodies, 1)
    equal(bodies[1], "A1|5|1/1|ann-forever:0330;zed-forever:1001")
    local part = Totems.decode(bodies[1])
    equal(part.rev, 5)
    equal(part.rows["zed-forever"].earth, "stoneskin")
    equal(part.rows["zed-forever"].air, "windfury")
    equal(part.rows["zed-forever"].fire, nil)
    equal(part.rows["ann-forever"].water, "manatide")
    equal(Totems.encode(6, {})[1], "A1|6|1/1|-", "an empty plan clears the raid plan")
    equal(Totems.decode("A1|6|1/1|-").rev, 6)
    equal(next(Totems.decode("A1|6|1/1|-").rows), nil)
end)

test("the decoder refuses every other form", function()
    local good = "A1|5|1/1|zed-forever:1001"
    assert(Totems.decode(good))
    for _, bad in ipairs({
        "S2|5|1/1|zed-forever:1001", "A1|05|1/1|zed-forever:1001", "A1|0|1/1|zed-forever:1001", "A1|5|2/1|zed-forever:1001",
        "A1|5|1/13|zed-forever:1001", "A1|5|0/1|zed-forever:1001", "A1|5|1/1|zed-forever:0000", "A1|5|1/1|zed-forever:9001",
        "A1|5|1/1|zed-forever:100", "A1|5|1/1|zed-forever:10010", "A1|5|1/1|zed-forever:1001;", "A1|5|1/1|;zed-forever:1001",
        "A1|5|1/1|zed-forever:1001;zed-forever:2001", "A1|5|1/1|zed:forever:1001", "A1|5|1/1|Zed|x:1001", "A1|5|1/1|zed-:1001",
        "A1|5|1/1|zed-a-b:1001", "A1|5|1/1|-x", "A1|5|2/2|-", "A1|5|1/1|", "A1|5|1/1|zed-forever:1001\1", "A1|5|1/1|ze d:1001",
        "A1|99999999999|1/1|-", 5, nil, string.rep("S", 300),
    }) do
        equal(Totems.decode(bad), nil, tostring(bad))
    end
    equal(Totems.encode(0, {}), nil)
    equal(Totems.encode(1.5, {}), nil)
    equal(Totems.encode(1, {["bad|id"] = {earth = "stoneskin"}}), nil, "a pipe in the identity")
    equal(Totems.encode(1, {[id("Zed")] = {earth = "windfury"}}), nil, "a totem of another element")
end)

test("a long plan goes out in parts of at most 246 bytes and joins again", function()
    local plan = {}
    for i = 1, 40 do plan[Totems.identity("Shaman" .. string.rep("x", 5) .. string.char(96 + (i % 26) + 1) .. i, "Longrealmname", "Forever")] = {earth = "tremor", water = "manaspring"} end
    local bodies = Totems.encode(9, plan)
    assert(#bodies > 1 and #bodies <= Totems.MAX_PARTS, "parts: " .. #bodies)
    local asm, result = Totems.new_assembler(), nil
    for i, body in ipairs(bodies) do
        assert(#body + #"TigerQMT" + 1 <= 255, "part " .. i .. " is too long")
        local status, plan_out = Totems.add_part(asm, "lead", body, 1)
        equal(status, i == #bodies and "done" or "partial")
        result = plan_out
    end
    local n = 0
    for row_id, row in pairs(result.rows) do n = n + 1; equal(row.earth, "tremor"); assert(plan[row_id]) end
    equal(n, 40)
    local too_many = {}
    for i = 1, 41 do too_many["a" .. i] = {earth = "tremor"} end
    equal(Totems.encode(9, too_many), nil, "41 rows")
end)

test("parts join in any order, once, and an old or equal revision never applies again", function()
    local plan = {}
    for i = 1, 20 do plan["shaman" .. string.rep("n", 12) .. i .. "-forever"] = {air = "grounding"} end
    local bodies = Totems.encode(7, plan)
    assert(#bodies >= 2)
    local asm = Totems.new_assembler()
    equal((Totems.add_part(asm, "lead", bodies[#bodies], 1)), "partial")
    equal((Totems.add_part(asm, "lead", bodies[#bodies], 2)), "ignore", "the same part twice")
    local status
    for i = 1, #bodies - 1 do status = Totems.add_part(asm, "lead", bodies[i], 3) end
    equal(status, "done")
    equal((Totems.add_part(asm, "lead", bodies[1], 4)), "ignore", "a replay")
    local older = Totems.encode(6, plan)
    equal((Totems.add_part(asm, "lead", older[1], 5)), "ignore", "an older revision")
    local newer = Totems.encode(8, {})
    equal((Totems.add_part(asm, "lead", newer[1], 6)), "done")
    -- Two senders do not mix.
    local a, b = Totems.encode(10, {["a-forever"] = {earth = "stoneskin"}}), Totems.encode(10, {["b-forever"] = {earth = "tremor"}})
    local _, from_a = Totems.add_part(asm, "x", a[1], 7)
    local _, from_b = Totems.add_part(asm, "y", b[1], 7)
    equal(from_a.rows["a-forever"].earth, "stoneskin")
    equal(from_b.rows["b-forever"].earth, "tremor")
end)

test("a part that disagrees with its plan drops it, and an idle plan expires", function()
    local plan = {}
    for i = 1, 20 do plan["shaman" .. string.rep("n", 12) .. i .. "-forever"] = {air = "grounding"} end
    local bodies = Totems.encode(7, plan)
    local asm = Totems.new_assembler()
    equal((Totems.add_part(asm, "lead", bodies[1], 1)), "partial")
    local total = #bodies
    local liar = "A1|7|2/" .. (total + 1) .. "|zed-forever:1001"
    equal((Totems.add_part(asm, "lead", liar, 2)), "drop", "another part count")
    equal((Totems.add_part(asm, "lead", bodies[1], 3)), "partial", "a new start after a drop")
    -- The same shaman in two parts is a bad plan.
    local twice = Totems.new_assembler()
    equal((Totems.add_part(twice, "lead", "A1|3|1/2|zed-forever:1001", 1)), "partial")
    equal((Totems.add_part(twice, "lead", "A1|3|2/2|zed-forever:2001", 1)), "drop")
    local idle = Totems.new_assembler()
    equal((Totems.add_part(idle, "lead", bodies[1], 1)), "partial")
    equal((Totems.add_part(idle, "lead", bodies[2], 1 + Totems.IDLE_SECONDS + 1)), "partial", "the old part expired, this is a new start")
    equal(idle.open.lead.count, 1)
end)

test("identities keep the realm", function()
    equal(Totems.identity("Zed", nil, "Forever"), "zed-forever")
    equal(Totems.identity("Zed", "Forever", "Forever"), "zed-forever")
    equal(Totems.identity("Zed", "Other Realm", "Forever"), "zed-otherrealm")
    equal(Totems.identity("Zed", nil, nil), "zed")
    equal(Totems.identity("Zed|x", nil, nil), nil)
    equal(Totems.identity("", nil, nil), nil)
    equal(Totems.sender_identity("Zed-Forever", "Forever"), "zed-forever")
    equal(Totems.sender_identity("Zed", "Forever"), "zed-forever")
    equal(Totems.sender_identity("Zed-OtherRealm", "Forever"), "zed-otherrealm")
    equal(Totems.sender_identity(nil, "Forever"), nil)
end)

test("a space in a name is dropped, so the made-up names of the demo raid travel on the wire", function()
    equal(Totems.identity("Pine Marsh", nil, nil), "pinemarsh")
    equal(Totems.identity(" Pine  Marsh ", nil, "Forever"), "pinemarsh-forever")
    equal(Totems.identity("Pine\tMarsh", nil, nil), nil, "another blank in a name is still refused")
    equal(Totems.sender_identity("Pine Marsh", ""), "pinemarsh")
    local plan = {[Totems.identity("Pine Marsh", nil, "")] = {earth = "stoneskin", air = "windfury"}}
    local bodies = assert(Totems.encode(7, plan))
    equal(bodies[1], "A1|7|1/1|pinemarsh:1001")
    equal(Totems.decode(bodies[1]).rows.pinemarsh.air, "windfury")
    equal(Totems.decode("A1|7|1/1|pine marsh:1001"), nil, "the wire still refuses a space")
end)

test("rows are the shamans of the raid by subgroup, with the realm kept apart", function()
    local c = make("Lead", raid())
    c.members[#c.members + 1] = {name = "Zed", realm = "Elsewhere", rank = 0, class = "SHAMAN", subgroup = 4}
    local view = c.t:state()
    equal(#view.groups, 3)
    equal(view.groups[1].subgroup, 1)
    equal(view.groups[1].shamans[1].name, "Mo")
    equal(view.groups[2].subgroup, 2)
    equal(view.groups[2].shamans[1].name, "Ann")
    equal(view.groups[2].shamans[2].name, "Zed")
    equal(view.groups[3].shamans[1].realm, "Elsewhere")
    assert(view.groups[2].shamans[2].id ~= view.groups[3].shamans[1].id, "two players named Zed are two rows")
    assert(view.can_edit)
    -- A non-shaman never has a row, so a plan row for one cannot show.
    local ok, err = c.t:set(id("Cat"), "earth", "stoneskin")
    equal(ok, false)
    equal(err, "That shaman is not in the raid.")
end)

test("a lead or an assistant sets, changes and clears one totem for each element", function()
    for _, who in ipairs({"Lead", "Assist"}) do
        local c = make(who, raid())
        local zed = id("Zed")
        assert(c.t:set(zed, "earth", "stoneskin"))
        assert(c.t:set(zed, "fire", "searing"))
        assert(c.t:set(zed, "water", "manaspring"))
        assert(c.t:set(zed, "air", "windfury"))
        assert(c.t:set(zed, "earth", "tremor"), "change")
        local row = c.t:state().groups[2].shamans[2]
        equal(row.picks.earth, "tremor")
        equal(row.picks.air, "windfury")
        assert(c.t:clear(zed, "air"))
        equal(c.t:state().groups[2].shamans[2].picks.air, nil)
        assert(c.t:set(zed, "fire", nil), "nil clears")
        equal(c.t:state().groups[2].shamans[2].picks.fire, nil)
        assert(c.t:clear(zed))
        equal(next(c.t:state().groups[2].shamans[2].picks), nil)
        assert(c.t:set(zed, "earth", "stoneskin") and c.t:clear_all())
        equal(next(c.t:state().groups[2].shamans[2].picks), nil)
    end
end)

test("a raider, a stranger and a party cannot set, and a bad totem or element is refused", function()
    local raider = make("Cat", raid())
    local ok, err = raider.t:set(id("Zed"), "earth", "stoneskin")
    equal(ok, false)
    equal(err, "Only the raid lead and assistants can set totems.")
    equal((raider.t:share()), false)
    equal((raider.t:clear_all()), false)
    equal((raider.t:state()).can_edit, false)
    local outsider = make("Nobody", raid())
    equal((outsider.t:set(id("Zed"), "earth", "stoneskin")), false)
    local lead = make("Lead", raid())
    lead.in_raid = false
    local _, not_raid = lead.t:set(id("Zed"), "earth", "stoneskin")
    equal(not_raid, "You are not in a raid.")
    lead.in_raid = true
    local _, wrong = lead.t:set(id("Zed"), "earth", "windfury")
    equal(wrong, "Choose a totem for Earth.")
    local _, element = lead.t:set(id("Zed"), "spirit", "windfury")
    equal(element, "Unknown element.")
    equal(next(lead.t:state().groups[2].shamans[2].picks), nil, "nothing changed")
end)

test("a queued share stops after demotion or a new plan from another lead", function()
    for _, demoted in ipairs({true, false}) do
        local c = make("Assist", raid())
        assert(c.t:set(id("Zed"), "earth", "stoneskin"))
        assert(c.t:share())
        if demoted then
            c.members[2].rank = 0
        else
            local body = Totems.encode(9, {[id("Zed")] = {earth = "tremor"}})[1]
            assert(c.t:on_message(body, "RAID", "Lead"))
        end
        c.flush()
        equal(#c.sent, 0)
        assert(not c.t:state().sending)
    end
end)

test("sharing sends the draft once, in order, and waits in a chat lockdown", function()
    local c = make("Lead", raid())
    assert(c.t:set(id("Zed"), "earth", "stoneskin"))
    assert(c.t:share())
    assert(c.t:state().sending)
    c.locked = true
    c.t:tick(c.tick + 1)
    equal(#c.sent, 0, "no message in a lockdown")
    c.locked = false
    local sent = c.flush()
    equal(#sent, 1)
    equal(sent[1], "A1|1000|1/1|zed-forever:1000")
    assert(not c.t:state().sending)
    assert(not c.t:state().dirty)
    -- The second share has a newer revision, also in the same second.
    assert(c.t:share())
    equal(c.flush()[1], "A1|1001|1/1|zed-forever:1000")
    -- A refused part is tried again, and the plan is dropped after eight refusals.
    c.accept = false
    assert(c.t:set(id("Zed"), "earth", "tremor"))
    assert(c.t:share())
    for _ = 1, 200 do c.tick = c.tick + 2; c.t:tick(c.tick) end
    assert(not c.t:state().sending, "gives up")
    equal(#c.sent, 2)
    assert(c.t:state().send_failed and c.t:state().dirty)
    equal(c.t.live.rev, 1001)
end)

test("a partial live share restarts with the original plan after a long demo", function()
    local c = make("Lead", raid())
    for i = 1, 20 do
        local name = "Shaman" .. i
        table.insert(c.members, {name = name, rank = 0, class = "SHAMAN", subgroup = 4})
        assert(c.t:set(id(name), "earth", "tremor"))
    end
    assert(c.t:share())
    c.t:tick(0)
    local first = Totems.decode(c.sent[1])
    assert(first.total > 1)
    c.t:pause_share(true)
    c.tick = 75
    c.t:tick(c.tick)
    equal(#c.sent, 1)
    c.t:pause_share(false)
    local parts = c.flush()
    local start = Totems.decode(parts[1])
    assert(start.rev > first.rev)
    equal(start.index, 1)
    equal(#parts, start.total)
    equal(c.t.live.rev, start.rev)
end)

test("a blocked first share times out and can be retried", function()
    local c = make("Lead", raid())
    c.locked = true
    assert(c.t:set(id("Zed"), "earth", "stoneskin") and c.t:share())
    c.flush()
    assert(c.t:state().send_failed and c.t:state().dirty)
    equal(c.t:state().shared_by, nil)
    c.locked = false
    assert(c.t:share())
    c.flush()
    assert(not c.t:state().send_failed)
    equal(c.t:state().shared_by, "Lead")
end)

test("a recipient sees the shared plan and the own totems, and cannot change it", function()
    local lead = make("Lead", raid())
    assert(lead.t:set(id("Zed"), "earth", "stoneskin") and lead.t:set(id("Zed"), "air", "windfury"))
    assert(lead.t:set(id("Ann"), "water", "manatide"))
    assert(lead.t:share())
    local bodies = lead.flush()
    local zed = make("Zed", raid())
    local got
    for _, body in ipairs(bodies) do got = zed.t:on_message(body, "RAID", "Lead-Forever") or got end
    assert(got, "applied")
    equal(got.from, "Lead")
    equal(#got.mine, 2)
    equal(got.mine[1].element, "earth")
    equal(got.mine[1].name, "Stoneskin Totem")
    equal(got.mine[2].element, "air")
    equal(got.mine[2].name, "Windfury Totem")
    local view = zed.t:state()
    equal(view.shared_by, "Lead")
    equal(view.can_edit, false)
    equal(#view.groups, 2)
    equal(#view.groups[2].shamans, 2)
    equal(view.groups[2].shamans[2].mine, true)
    equal((zed.t:set(id("Zed"), "earth", "tremor")), false)
    local picks = view.groups[2].shamans[2].picks
    equal(picks.earth, "stoneskin"); equal(picks.air, "windfury")
    equal(picks.fire, nil); equal(picks.water, nil)
    local cat = make("Cat", raid())
    for _, body in ipairs(bodies) do cat.t:on_message(body, "RAID", "Lead") end
    equal(#cat.t:mine(), 0, "a mage has no totems")
    equal(#cat.t:state().groups, 2, "a mage can read assignments")
end)

test("a leader transfer keeps the assistant's share, draft and pending reply", function()
    local members, db = raid(), {}
    local c = make("Assist", members)
    c.deps.prefs = function() return db end
    assert(c.t:set(id("Zed"), "earth", "stoneskin") and c.t:share())
    c.flush()
    assert(c.t:set(id("Zed"), "earth", "tremor"))
    c.t:on_message("A0", "RAID", "Zed")
    members[1].rank, members[6].rank = 0, 2
    c.t.refresh()
    equal(c.t:state().shared_by, "Assist")
    assert(c.t:state().dirty and c.t:state().sending)
    local reply = assert(Totems.decode(c.flush()[1]))
    equal(reply.rows[id("Zed")].earth, "stoneskin")
    local restored = Totems.new(c.deps)
    equal(restored:state().shared_by, "Assist")
    equal(restored.draft[id("Zed")].earth, "tremor")
    members[1].rank, members[6].rank = 2, 0
    equal(Totems.new(c.deps):state().shared_by, nil, "another leader on disk")
end)

test("a reload restores the draft separately and a late shaman gets only the published plan", function()
    local lead, shaman = make("Lead", raid()), make("Zed", raid())
    local db, other = {}, {}
    lead.deps.prefs = function() return db end
    shaman.deps.prefs = function() return other end
    assert(lead.t:set(id("Zed"), "earth", "stoneskin") and lead.t:share())
    lead.flush()
    assert(lead.t:set(id("Zed"), "earth", "tremor"))
    lead.t = Totems.new(lead.deps)
    assert(lead.t:state().dirty)
    equal(lead.t.draft[id("Zed")].earth, "tremor")
    shaman.t.refresh()
    equal(shaman.flush()[1], "A0")
    lead.t:on_message("A0", "RAID", "Zed-Forever")
    for _, body in ipairs(lead.flush()) do shaman.t:on_message(body, "RAID", "Lead") end
    equal(shaman.t:mine()[1].key, "stoneskin")
    shaman.t = Totems.new(shaman.deps)
    equal(shaman.t:mine()[1].key, "stoneskin")
    shaman.clock = shaman.clock + 43200
    equal(#Totems.new(shaman.deps):mine(), 0)
    equal(other.totem_plan, nil)
end)

test("only a lead or an assistant in the roster, on the RAID channel, can share a plan", function()
    local body = Totems.encode(5, {[id("Zed")] = {earth = "stoneskin"}})[1]
    local function try(who, sender, channel)
        local c = make(who, raid())
        local got = c.t:on_message(body, channel or "RAID", sender)
        return got ~= nil, c
    end
    assert((try("Zed", "Lead")))
    assert((try("Zed", "Assist-Forever")), "an assistant")
    assert(not (try("Zed", "Cat")), "a raider")
    assert(not (try("Zed", "Stranger")), "not in the raid")
    assert(not (try("Zed", "Lead-Otherrealm")), "same name, other realm")
    assert(not (try("Zed", "Lead", "WHISPER")), "whisper")
    assert(not (try("Zed", "Lead", "PARTY")), "party")
    assert(not (try("Zed", "Lead", "GUILD")), "guild")
    assert(not (try("Zed", nil)), "no sender")
    assert(not (try("Lead", "Lead")), "an echo of the own message")
    local c = make("Zed", raid())
    c.in_raid = false
    equal(c.t:on_message(body, "RAID", "Lead"), nil, "not in a raid")
    -- A lead of another realm is a lead only with that realm.
    local members = raid()
    members[#members + 1] = {name = "Boss", realm = "Elsewhere", rank = 2, class = "WARRIOR", subgroup = 1}
    local other = make("Zed", members)
    assert(other.t:on_message(body, "RAID", "Boss-Elsewhere"))
    local wrong = make("Zed", members)
    assert(not wrong.t:on_message(body, "RAID", "Boss-Forever"))
    assert(not wrong.t:on_message(body, "RAID", "Boss"))
    -- A bad body does nothing.
    local bad = make("Zed", raid())
    equal(bad.t:on_message("A1|5|1/1|zed-forever:9999", "RAID", "Lead"), nil)
    equal(bad.t:on_message("A1|5|1/1|zed-forever:1000;", "RAID", "Lead"), nil)
    equal(bad.t:state().shared_by, nil)
end)

test("a sender who is not a lead any more, or a lead who leaves, takes the plan away", function()
    local body = Totems.encode(5, {[id("Zed")] = {earth = "stoneskin"}})[1]
    local c = make("Zed", raid())
    assert(c.t:on_message(body, "RAID", "Assist"))
    equal(c.t:state().shared_by, "Assist")
    equal(#c.t:mine(), 1)
    c.members[2].rank = 0
    equal(c.t:state().shared_by, nil, "the assistant lost the rank")
    equal(#c.t:mine(), 0)
    c.members[2].rank = 1
    equal(c.t:state().shared_by, nil, "the plan does not come back")
    assert(c.t:on_message(Totems.encode(6, {[id("Zed")] = {earth = "tremor"}})[1], "RAID", "Assist"))
    table.remove(c.members, 2)
    equal(c.t:state().shared_by, nil, "the assistant left")
end)

test("a plan never survives a new group: leaving the raid, a leaving shaman, a moved shaman", function()
    local lead = make("Lead", raid())
    assert(lead.t:set(id("Zed"), "earth", "stoneskin") and lead.t:set(id("Ann"), "air", "windfury"))
    assert(lead.t:share())
    local bodies = lead.flush()
    local zed = make("Zed", raid())
    for _, body in ipairs(bodies) do zed.t:on_message(body, "RAID", "Lead") end
    equal(#zed.t:mine(), 1)
    -- The group of the shaman changes: the rows follow the live roster.
    zed.members[3].subgroup = 5
    local view = zed.t:state()
    equal(view.groups[3].subgroup, 5)
    equal(view.groups[3].shamans[1].name, "Zed")
    equal(view.groups[3].shamans[1].picks.earth, "stoneskin")
    -- Ann leaves: her row goes, also when she comes back.
    local function rows_by_name(c)
        local rows = {}
        for _, group in ipairs(c.t:state().groups) do for _, row in ipairs(group.shamans) do rows[row.name] = row end end
        return rows
    end
    equal(rows_by_name(lead).Ann.picks.air, "windfury")
    local ann = table.remove(lead.members, 4)
    equal(rows_by_name(lead).Ann, nil, "Ann left")
    table.insert(lead.members, 4, ann)
    equal(next(rows_by_name(lead).Ann.picks), nil, "Ann has no old totem when she comes back")
    -- The raid ends: nothing stays, also not in the draft of a lead.
    zed.in_raid = false
    equal(zed.t:state().in_raid, false)
    zed.in_raid = true
    equal(zed.t:state().shared_by, nil)
    equal(#zed.t:mine(), 0)
    lead.in_raid = false
    lead.t:refresh()
    lead.in_raid = true
    equal(lead.t:state().dirty, false)
    equal(lead.t:state().shared_by, nil)
    equal(next(lead.t:state().groups[2].shamans[2].picks), nil)
    -- A part of an old group's plan that arrives before the raid ended does not join a part of the next group.
    local plan = {}
    for i = 1, 20 do plan["shaman" .. string.rep("n", 12) .. i .. "-forever"] = {air = "grounding"} end
    plan[id("Zed")] = {earth = "stoneskin"}
    local parts = Totems.encode(9, plan)
    assert(#parts >= 2)
    local whole = make("Zed", raid())
    local applied
    for _, body in ipairs(parts) do applied = whole.t:on_message(body, "RAID", "Lead") or applied end
    assert(applied, "control: all parts in one raid apply")
    local split = make("Zed", raid())
    for i = 1, #parts - 1 do split.t:on_message(parts[i], "RAID", "Lead") end
    split.in_raid = false
    split.t:refresh()
    split.in_raid = true
    equal(split.t:on_message(parts[#parts], "RAID", "Lead"), nil, "the first parts are gone")
    equal(split.t:state().shared_by, nil)
end)

test("a lead keeps unshared work when another plan arrives, and Load shared takes the other plan", function()
    local body = Totems.encode(5, {[id("Zed")] = {earth = "tremor"}, [id("Mo")] = {water = "manatide"}})[1]
    local clean = make("Lead", raid())
    local got = clean.t:on_message(body, "RAID", "Assist")
    equal(got.kept_draft, false)
    equal(clean.t:state().groups[2].shamans[2].picks.earth, "tremor", "a clean draft follows the shared plan")
    assert(not clean.t:state().dirty)
    local busy = make("Lead", raid())
    assert(busy.t:set(id("Ann"), "fire", "magma"))
    local kept = busy.t:on_message(body, "RAID", "Assist")
    equal(kept.kept_draft, true)
    local view = busy.t:state()
    assert(view.dirty)
    equal(view.groups[2].shamans[1].picks.fire, "magma", "own draft")
    equal(view.groups[2].shamans[2].picks.earth, nil, "not the other plan")
    equal(view.groups[2].shamans[2].shared.earth, "tremor", "the shared plan is still there")
    assert(view.groups[2].shamans[2].changed)
    assert(busy.t:load_shared())
    view = busy.t:state()
    equal(view.groups[2].shamans[2].picks.earth, "tremor")
    equal(view.groups[2].shamans[1].picks.fire, nil, "the old draft is gone")
    assert(not view.dirty)
    -- Nothing to load, or a raider.
    local none = make("Lead", raid())
    local ok, err = none.t:load_shared()
    equal(ok, false)
    equal(err, "Nobody shared a totem plan.")
    equal((make("Cat", raid()).t:load_shared()), false)
end)

test("an empty share clears the plan of the raid, and a lead who clears a shaman shares that too", function()
    local lead = make("Lead", raid())
    assert(lead.t:set(id("Zed"), "earth", "stoneskin") and lead.t:share())
    local first = lead.flush()
    local zed = make("Zed", raid())
    zed.t:on_message(first[1], "RAID", "Lead")
    equal(#zed.t:mine(), 1)
    assert(lead.t:clear(id("Zed")))
    assert(lead.t:state().dirty)
    assert(lead.t:share())
    local second = lead.flush()
    equal(second[1], "A1|1001|1/1|-")
    assert(zed.t:on_message(second[1], "RAID", "Lead"))
    equal(#zed.t:mine(), 0)
    equal(zed.t:state().shared_by, "Lead", "an empty plan is still a shared plan")
end)

test("the totem tables are consistent", function()
    equal(#Totems.ELEMENTS, 4)
    local names = {}
    for i, element in ipairs(Totems.ELEMENTS) do names[i] = element.key end
    equal(table.concat(names, ","), "earth,fire,water,air")
    for _, element in ipairs(Totems.ELEMENTS) do
        local codes, keys = {}, {}
        for _, row in ipairs(Totems.totems(element.key)) do
            assert(row.code:match("^[1-9]$"), element.key .. " code")
            assert(not codes[row.code] and not keys[row.key], element.key .. " duplicate")
            codes[row.code], keys[row.key] = true, true
            assert(row.name:match(" Totem$"))
            equal(Totems.totem(element.key, row.key), row)
        end
    end
    equal(#Totems.totems("spirit"), 0)
    equal(Totems.totem("earth", "windfury"), nil)
end)

print(string.format("%d totem tests passed", count))
