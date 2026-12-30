local MODULE = "addon/TigerQuartermaster/Calendar.lua"

local function equal(actual, expected, label)
    assert(actual == expected, (label and label .. ": " or "") .. tostring(actual) .. " ~= " .. tostring(expected))
end

local function test(name, run)
    local ok, err = pcall(run)
    if not ok then error(name .. ": " .. tostring(err), 0) end
    print("PASS " .. name)
end

local function fresh() return assert(dofile(MODULE)) end

local Client = dofile("addon/TigerQuartermaster/ClientAdapter.lua")

local EVENT = "abcdef0123456789"
local BINDING = string.rep("a", 32)
local INSTALL = "valid-install-owner"

local function linked_db(binding)
    return {install_id = INSTALL, orders = {v = 1, opt_in = true, binding_id = binding or BINDING, queue = {}}}
end

local function event(change)
    local row = {
        id = EVENT, version = 3, kind = "dungeon", title = "Deadmines", notes = "Bring food", starts_at = 2000, ends_at = 9000,
        signup_closes_at = 2000, day = "2026-12-10", time_zone = "America/Chicago", status = "published", held = false, capacity = 5,
        mine_organizer = false, can_edit = false, can_cancel = false,
        options = {
            {id = "tank", label = "Tank", capacity = 1, allowed = true, confirmed_count = 1, waiting_count = 1, confirmed = {"Ana||bel"}, waiting = {"Bo"}},
            {id = "dps", label = "DPS", capacity = 3, allowed = false, confirmed_count = 0, waiting_count = 0, confirmed = {}, waiting = {}},
        },
    }
    for key, value in pairs(change or {}) do row[key] = value end
    return row
end

local function data(events, change)
    local raw = {
        schema = 1, revision = "k1-" .. string.rep("a", 64), generated_at = 1000,
        viewer = {can_manage = false, can_create = {"dungeon", "battleground"}},
        away = {{id = "tok1", from = "2026-12-10", to = "2026-12-11", reason = "work"}},
        events = events or {event()}, receipts = {},
    }
    for key, value in pairs(change or {}) do raw[key] = value end
    return raw
end

test("a missing global, another schema or garbage gives an empty calendar and no error", function()
    local Calendar = fresh()
    for _, raw in ipairs({false, 7, "text", {}, {schema = 2}, {schema = 1, events = 5, away = "x", receipts = 3, viewer = 4}}) do
        Calendar.load(raw ~= false and raw or nil)
        equal(#Calendar.events(), 0)
        equal(#Calendar.receipts(), 0)
        equal(Calendar.find(EVENT), nil)
    end
    assert(Calendar.load(data()))
    equal(#Calendar.events(), 1)
    equal(Calendar.revision(), "k1-" .. string.rep("a", 64))
    equal(Calendar.generated_at(), 1000)
end)

test("a bad entry is dropped and the others stay, and the data comes out in time order", function()
    local Calendar = fresh()
    local bad = {
        event({id = "SHORT"}), event({kind = "party"}), event({title = "Dead|cffff0000mines"}), event({title = "Dead\nmines"}),
        event({version = 0}), event({status = "gone"}), event({options = {}}), event({starts_at = "soon"}),
        event({id = "1111111111111111", options = {{id = "tank", label = "Single | pipe", capacity = 1}}}),
    }
    local rows = {event({id = "2222222222222222", starts_at = 5000}), event({id = "3333333333333333", starts_at = 3000})}
    for _, row in ipairs(bad) do rows[#rows + 1] = row end
    Calendar.load(data(rows))
    equal(#Calendar.events(), 2)
    equal(Calendar.events()[1].id, "3333333333333333")
    equal(Calendar.events()[2].id, "2222222222222222")
end)

test("an event is optional only when the file says true", function()
    local Calendar = fresh()
    Calendar.load(data({event({id = "1111111111111111", kind = "raid", optional = true}), event({id = "2222222222222222", kind = "raid", optional = "yes"}), event({id = "3333333333333333"})}))
    equal(Calendar.find("1111111111111111").optional, true)
    equal(Calendar.find("2222222222222222").optional, nil)
    equal(Calendar.find("3333333333333333").optional, nil, "an older file has no field")
end)

test("an event is unofficial only when the file says true", function()
    local Calendar = fresh()
    Calendar.load(data({event({id = "1111111111111111", kind = "raid", unofficial = true}), event({id = "2222222222222222", kind = "raid", unofficial = "yes"}), event({id = "3333333333333333"})}))
    equal(Calendar.find("1111111111111111").unofficial, true)
    equal(Calendar.find("2222222222222222").unofficial, nil)
    equal(Calendar.find("3333333333333333").unofficial, nil, "an older file has no field")
end)

test("a name with a single pipe is dropped, a doubled pipe shows as one, and the roster keeps its counts", function()
    local Calendar = fresh()
    local row = event()
    row.options[1].confirmed = {"Ana||bel", "Bad|name", "Cy"}
    row.options[1].confirmed_count = 9
    Calendar.load(data({row}))
    local tank = Calendar.option(Calendar.find(EVENT), "tank")
    equal(#tank.confirmed, 2)
    equal(tank.confirmed[1], "Ana||bel")
    equal(tank.confirmed_count, 9, "the true count stays")
    equal(Calendar.option(Calendar.find(EVENT), "dps").allowed, false)
end)

test("the viewer, the away notices and the mine marker are checked", function()
    local Calendar = fresh()
    local row = event({mine = {option = "tank", status = "waiting"}, can_edit = true})
    local raw = data({row}, {viewer = {can_manage = true, can_create = {"raid", "nonsense"}}})
    raw.away[#raw.away + 1] = {id = "tok2", from = "2026-02-31", to = "2026-03-01", reason = "work"}
    raw.away[#raw.away + 1] = {id = "tok3", from = "2026-03-01", to = "2026-03-02", reason = "party"}
    Calendar.load(raw)
    equal(Calendar.viewer().can_manage, true)
    assert(Calendar.may_create("raid"))
    assert(not Calendar.may_create("nonsense"))
    assert(not Calendar.may_create("dungeon"))
    equal(#Calendar.away(), 1)
    equal(Calendar.find(EVENT).mine.status, "waiting")
    equal(Calendar.find(EVENT).can_edit, true)
end)

test("a signup is open by the game clock too", function()
    local Calendar = fresh()
    Calendar.load(data())
    local e = Calendar.find(EVENT)
    assert(Calendar.signup_open(e, 1999))
    assert(not Calendar.signup_open(e, 2000), "the cutoff has passed in the game")
    assert(Calendar.signup_open(e, 0), "without a real clock the server decides")
    Calendar.load(data({event({held = true})}))
    assert(not Calendar.signup_open(Calendar.find(EVENT), 1))
    Calendar.load(data({event({status = "draft"})}))
    assert(not Calendar.signup_open(Calendar.find(EVENT), 1))
end)

test("a command is queued only for a linked account, with an id of its link and the fields of its op", function()
    local Calendar = fresh()
    local db = {install_id = INSTALL}
    local command, reason = Calendar.queue(db, {op = "signup", event_id = EVENT, option = "tank"})
    equal(command, nil)
    equal(reason, "not_linked")
    db = linked_db()
    command = assert(Calendar.queue(db, {op = "signup", event_id = EVENT, option = "tank", member_id = "123456789012345678", rank = "officer"}))
    equal(command.op, "signup")
    equal(command.member_id, nil, "the member is never in a command")
    equal(command.rank, nil)
    assert(command.id:match("^cmd%-" .. BINDING .. "%-1%-%x+$"))
    equal(db.calendar.binding_id, BINDING)
    equal(db.calendar.v, 1)
    equal(#db.calendar.queue, 1)
    local second = assert(Calendar.queue(db, {op = "away", from = "2026-12-10", to = "2026-12-12", reason = "travel"}))
    assert(second.id ~= command.id)
    equal(Calendar.pending_count(db), 2)
end)

test("every op is checked as the installer checks it", function()
    local Calendar = fresh()
    local db = linked_db()
    local good = {
        {op = "signup", event_id = EVENT, option = "tank"}, {op = "withdraw", event_id = EVENT},
        {op = "away", from = "2026-12-10", to = "2026-12-12", reason = "travel"}, {op = "away_remove", notice_id = "tok1"},
        {op = "create", kind = "raid", title = "Karazhan", date = "2026-12-20", time = "19:30", raid_size = 10},
        {op = "edit", event_id = EVENT, version = 3, title = "New", capacity = 0}, {op = "reschedule", event_id = EVENT, version = 3, date = "2026-12-20", time = "20:00"},
        {op = "cancel", event_id = EVENT, version = 3},
    }
    for _, spec in ipairs(good) do
        local command, reason = Calendar.queue(db, spec)
        assert(command, spec.op .. ": " .. tostring(reason))
    end
    for _, spec in ipairs({
        {op = "create", kind = "raid", title = "Barrow Dens", date = "2026-12-20", time = "19:30", raid_size = 10, optional = true},
        {op = "edit", event_id = EVENT, version = 3, optional = false},
    }) do
        local command, reason = Calendar.queue(linked_db(), spec)
        assert(command, spec.op .. ": " .. tostring(reason))
        equal(command.optional, spec.optional)
    end
    local bad = {
        {op = "nuke"}, {op = "signup", event_id = "short", option = "tank"}, {op = "signup", event_id = EVENT, option = ""},
        {op = "signup", event_id = EVENT, option = "a\nb"}, {op = "away", from = "2026-02-30", to = "2026-03-01", reason = "work"},
        {op = "away", from = "2026-12-10", to = "2026-12-12", reason = "party"},
        {op = "create", kind = "raid", title = "K", date = "2026-12-20", time = "25:00"},
        {op = "create", kind = "dungeon", title = "K", date = "2026-12-20", time = "19:00", raid_size = 10},
        {op = "create", kind = "raid", title = "K", date = "2026-12-20", time = "19:00", raid_size = 15},
        {op = "create", kind = "raid", title = "K", date = "2026-12-20", time = "19:00", capacity = 5},
        {op = "create", kind = "dungeon", title = "   ", date = "2026-12-20", time = "19:00"},
        {op = "edit", event_id = EVENT, version = 3}, {op = "edit", event_id = EVENT, version = 3, capacity = 501},
        {op = "edit", event_id = EVENT, version = "3", title = "x"}, {op = "cancel", event_id = EVENT},
        {op = "cancel", event_id = EVENT, version = 1.5},
        {op = "create", kind = "dungeon", title = "K", date = "2026-12-20", time = "19:00", optional = true},
        {op = "create", kind = "raid", title = "K", date = "2026-12-20", time = "19:00", optional = "yes"},
        {op = "edit", event_id = EVENT, version = 3, optional = "no"},
    }
    for index, spec in ipairs(bad) do
        local fresh_db = linked_db()
        local command, reason = Calendar.queue(fresh_db, spec)
        assert(not command and reason == "invalid_command", "bad spec " .. index .. " was queued")
        equal(Calendar.pending_count(fresh_db), 0)
    end
end)

test("a change that waits for the same subject is refused, and the queue is bounded", function()
    local Calendar = fresh()
    local db = linked_db()
    assert(Calendar.queue(db, {op = "signup", event_id = EVENT, option = "tank"}))
    local again, reason = Calendar.queue(db, {op = "signup", event_id = EVENT, option = "dps"})
    equal(again, nil)
    equal(reason, "pending")
    assert(Calendar.queue(db, {op = "withdraw", event_id = EVENT}), "another op for the same event is its own change")
    for n = 1, Calendar.MAX_QUEUE - 2 do
        assert(Calendar.queue(db, {op = "create", kind = "dungeon", title = "Run " .. n, date = "2026-12-20", time = "19:00"}))
    end
    local full, why = Calendar.queue(db, {op = "cancel", event_id = EVENT, version = 3})
    equal(full, nil)
    equal(why, "queue_full")
end)

test("a new link drops the commands of the old link", function()
    local Calendar = fresh()
    local db = linked_db()
    local command = assert(Calendar.queue(db, {op = "withdraw", event_id = EVENT}))
    db.orders.binding_id = string.rep("b", 32)
    assert(Calendar.sync_binding(db))
    equal(#db.calendar.queue, 0)
    equal(db.calendar.binding_id, string.rep("b", 32))
    local next_command = assert(Calendar.queue(db, {op = "withdraw", event_id = EVENT}))
    assert(next_command.id ~= command.id and next_command.id:find(string.rep("b", 32), 1, true))
    db.orders = nil
    assert(Calendar.sync_binding(db))
    equal(db.calendar.binding_id, nil)
    local none, reason = Calendar.queue(db, {op = "withdraw", event_id = EVENT})
    equal(none, nil)
    equal(reason, "not_linked")
end)

local function receipt(command, change)
    local row = {command_id = command.id, op = command.op, subject = (dofile(MODULE)).subject(command), outcome = "applied",
        reason = "", message = "You are in the group as Tank.", result = "confirmed", event_id = EVENT, at = 1500}
    for key, value in pairs(change or {}) do row[key] = value end
    return row
end

test("a receipt of the same command settles it and shows its result", function()
    local Calendar = fresh()
    local db = linked_db()
    local signup = assert(Calendar.queue(db, {op = "signup", event_id = EVENT, option = "tank"}))
    local withdraw = assert(Calendar.queue(db, {op = "away", from = "2026-12-10", to = "2026-12-11", reason = "work"}))
    Calendar.load(data(nil, {receipts = {receipt(signup)}}))
    equal(Calendar.apply_receipts(db, 1600), 1)
    equal(#db.calendar.queue, 1)
    equal(db.calendar.queue[1].id, withdraw.id)
    local results = Calendar.results(db)
    equal(#results, 1)
    equal(results[1].outcome, "applied")
    equal(Calendar.result_text(results[1]), "You are in the group as Tank.")
    -- The same file again changes nothing.
    equal(Calendar.apply_receipts(db, 1700), 0)
    equal(#Calendar.results(db), 1)
    assert(Calendar.dismiss(db, signup.id))
    equal(#Calendar.results(db), 0)
end)

test("OK on the newest result also removes the older results", function()
    local Calendar = fresh()
    local db = linked_db()
    db.calendar = {results = {{id = "a", at = 1}, {id = "b", at = 2}, {id = "c", at = 3}}}
    assert(Calendar.dismiss(db, "c"))
    equal(#Calendar.results(db), 0, "no older result comes back")
end)

test("a refusal shows its reason, and a receipt with other values is not the command that waits", function()
    local Calendar = fresh()
    local db = linked_db()
    local signup = assert(Calendar.queue(db, {op = "signup", event_id = EVENT, option = "tank"}))
    local cancel = assert(Calendar.queue(db, {op = "cancel", event_id = EVENT, version = 3}))
    Calendar.load(data(nil, {receipts = {
        receipt(signup, {outcome = "refused", reason = "conflict", message = "Signups are closed.", result = ""}),
        receipt(cancel, {op = "withdraw"}),
    }}))
    equal(Calendar.apply_receipts(db, 1600), 2)
    equal(#db.calendar.queue, 0)
    local results = Calendar.results(db)
    equal(results[2].outcome, "refused")
    equal(Calendar.result_text(results[2]), "Not done. Signups are closed.")
    equal(results[1].outcome, "unconfirmed")
    equal(results[1].reason, "command_changed")
    assert(Calendar.result_text(results[1]):find("altered before it was sent", 1, true))
end)

test("a receipt of a command that is not queued, or with a bad field, changes nothing", function()
    local Calendar = fresh()
    local db = linked_db()
    local signup = assert(Calendar.queue(db, {op = "signup", event_id = EVENT, option = "tank"}))
    local stranger = receipt({id = "cmd-someone-else-1", op = "signup", event_id = EVENT})
    Calendar.load(data(nil, {receipts = {stranger, receipt(signup, {outcome = "maybe"}), receipt(signup, {message = "a | b"}), receipt(signup, {command_id = "x"})}}))
    equal(#Calendar.receipts(), 1)
    equal(Calendar.apply_receipts(db, 1600), 0)
    equal(#db.calendar.queue, 1)
end)

test("the results stay bounded", function()
    local Calendar = fresh()
    local db = linked_db()
    local rows = {}
    for n = 1, 30 do
        local command = assert(Calendar.queue(db, {op = "create", kind = "dungeon", title = "Run", date = "2026-12-20", time = "19:00"}))
        rows[#rows + 1] = receipt(command, {outcome = "applied"})
        if #rows == 7 then
            Calendar.load(data(nil, {receipts = rows}))
            Calendar.apply_receipts(db, 1600)
            rows = {}
        end
    end
    assert(#Calendar.results(db) <= Calendar.MAX_RESULTS)
end)

local function client(blocked, reloads)
    local calls = {reloads = 0}
    return {
        orders_reload_reason = function() return blocked.value and "combat" or nil end,
        reload_ui = function() calls.reloads = calls.reloads + 1; return reloads ~= false end,
    }, calls
end

test("a reload needs a click after combat ends", function()
    local Calendar = fresh()
    local db = linked_db()
    assert(Calendar.queue(db, {op = "withdraw", event_id = EVENT}))
    local blocked = {value = true}
    local Client, calls = client(blocked)
    local state = {}
    equal(Calendar.request_reload(state, Client, {}), "waiting")
    equal(calls.reloads, 0, "never in combat")
    equal(state.calendar_reload_pending, true)
    equal(Calendar.combat_ended(state, db, Client, {}), "waiting", "still in combat")
    equal(calls.reloads, 0)
    blocked.value = false
    equal(Calendar.combat_ended(state, db, Client, {}), "ready")
    equal(calls.reloads, 0)
    equal(Calendar.request_reload(state, Client, {}), "reloading")
    equal(calls.reloads, 1)
    equal(state.calendar_reload_pending, false)
    equal(Calendar.combat_ended(state, db, Client, {}), nil, "nothing waits any more")
    equal(calls.reloads, 1)
    equal(Calendar.request_reload({}, Client, {}), "reloading")
    local failing = client({value = false}, false)
    equal(Calendar.request_reload({}, failing, {}), "failed")
end)

test("the time to live of the resume starts when combat ends and the reload runs", function()
    local Calendar = fresh()
    local db = linked_db()
    assert(Calendar.queue(db, {op = "withdraw", event_id = EVENT}))
    Calendar.set_resume(db, EVENT, 100)
    local Client = client({value = false})
    Client.now = function() return 190 end
    equal(Calendar.request_reload({}, Client, {}, db.calendar.resume), "reloading")
    equal(Calendar.take_resume(db, 200).event_id, EVENT, "a fight of 90 seconds keeps the resume")
end)

test("a pending reload with an empty queue does not reload", function()
    local Calendar = fresh()
    local db = linked_db()
    local blocked = {value = false}
    local Client, calls = client(blocked)
    local state = {calendar_reload_pending = true}
    equal(Calendar.combat_ended(state, db, Client, {}), nil)
    equal(calls.reloads, 0)
    equal(state.calendar_reload_pending, false)
end)

test("a damaged outbox in the save never raises an error", function()
    local Calendar = fresh()
    for _, db in ipairs({{calendar = 5}, {calendar = {queue = 5, results = "x"}}, {calendar = {queue = {5, "x", {}}}}}) do
        db.install_id = INSTALL
        db.orders = {v = 1, opt_in = true, binding_id = BINDING, queue = {}}
        assert(Calendar.queue(db, {op = "withdraw", event_id = EVENT}) ~= nil or true)
        Calendar.pending_for(db, EVENT)
        Calendar.results(db)
        Calendar.apply_receipts(db, 1)
    end
    equal(Calendar.pending_count(nil), 0)
    equal(#Calendar.results(nil), 0)
end)

test("the file that the Go writer makes loads in full, and its receipts settle the queued commands", function()
    local Calendar = fresh()
    _G.TigerQuartermasterCalendar = nil
    dofile("addon/test/fixtures/CalendarData.sample.lua")
    assert(type(TigerQuartermasterCalendar) == "table")
    assert(Calendar.load(TigerQuartermasterCalendar))
    equal(#Calendar.events(), 1)
    equal(#Calendar.away(), 1)
    equal(#Calendar.receipts(), 2)
    equal(Calendar.generated_at(), 1795651400)
    local e = Calendar.find("abcdef0123456789")
    equal(e.title, "Deadmines")
    equal(e.mine.option, "tank")
    equal(e.day, "2026-11-24")
    equal(Calendar.option(e, "tank").confirmed[1], "Ana||bel")
    equal(Calendar.receipts()[1].command_id, "cmd-cancel-0001")
    -- A queued command with the id of a receipt settles with the same op and subject.
    local db = linked_db()
    db.calendar = {v = 1, binding_id = BINDING, results = {}, queue = {
        {id = "cmd-signup-0001", op = "signup", event_id = "abcdef0123456789", option = "tank"},
        {id = "cmd-cancel-0001", op = "cancel", event_id = "abcdef0123456789", version = 3},
    }}
    equal(Calendar.apply_receipts(db, 1795651500), 2)
    equal(#db.calendar.queue, 0)
    local results = Calendar.results(db)
    equal(results[1].result, "waiting")
    equal(results[2].outcome, "refused")
    equal(Calendar.result_text(results[2]), "Not done. Only the run organizer or a current officer can change this run.")
    _G.TigerQuartermasterCalendar = nil
end)

test("the reload fails closed: a client with no combat check, or a failing one, counts as in combat", function()
    local function call(api) return Client.reload_blocked(api) end
    equal(call({}), true, "no InCombatLockdown")
    equal(call({InCombatLockdown = function() error("boom") end}), true, "InCombatLockdown fails")
    equal(call({InCombatLockdown = function() return true end}), true, "in combat")
    equal(call({InCombatLockdown = function() return false end}), false, "out of combat")
    equal(call({InCombatLockdown = function() return false end, UnitAffectingCombat = function() return true end}), true,
        "the unit check blocks too")
    equal(call({InCombatLockdown = function() return false end, UnitAffectingCombat = function(unit) return unit ~= "player" end}), false)
    equal(call({InCombatLockdown = function() return nil end}), false, "a nil answer is out of combat")
end)

test("a create takes a length of 15 to 1440 minutes, and the command carries it", function()
    local Calendar = fresh()
    local db = linked_db()
    local made = assert(Calendar.queue(db, {op = "create", kind = "dungeon", title = "Run", date = "2026-12-20", time = "19:00", duration_minutes = 90}))
    equal(made.duration_minutes, 90)
    for _, bad in ipairs({14, 1441, 90.5, "90", 0, -5}) do
        local command, why = Calendar.queue(db, {op = "create", kind = "dungeon", title = "Run", date = "2026-12-20", time = "19:00", duration_minutes = bad})
        equal(command, nil, tostring(bad))
        equal(why, "invalid_command")
    end
    equal(assert(Calendar.queue(db, {op = "create", kind = "dungeon", title = "Run", date = "2026-12-20", time = "19:00", duration_minutes = 15})).duration_minutes, 15)
    equal(assert(Calendar.queue(db, {op = "create", kind = "dungeon", title = "Run", date = "2026-12-20", time = "19:00", duration_minutes = 1440})).duration_minutes, 1440)
    equal(assert(Calendar.queue(db, {op = "create", kind = "dungeon", title = "Run", date = "2026-12-20", time = "19:00"})).duration_minutes, nil)
end)

test("roster rows, the clock of the event and the coverage of the list are read, and a file without them still works", function()
    local Calendar = fresh()
    local row = event({local_date = "2026-12-10", local_time = "19:30"})
    row.options[1].confirmed = {"Ana||bel", "Bo"}
    row.options[1].confirmed_rows = {
        {name = "Ana||bel", seq = 4, class = "warrior", seat = "melee"}, {name = "Bo", seq = 9, class = "", seat = ""},
        {name = "Bad|pipe", seq = 1, class = "mage", seat = "ranged"}, {name = "Cy", seq = 0, class = "mage", seat = ""},
        {name = "Dee", seq = 3, class = "Mage", seat = "tank"},
        {name = "Eve", seq = 5, class = "rogue", seat = "melee", group = 3}, {name = "Fay", seq = 6, class = "mage", seat = "ranged", group = 9},
        {name = "Gus", seq = 7, class = "mage", seat = "ranged", group = 1.5},
        {name = "Hal", seq = 8, class = "mage", seat = "ranged", character = "Hal X"},
        {name = "Ivy", seq = 10, class = "mage", seat = "ranged", character = "Ivy|r X"},
        {name = "Jo", seq = 11, class = "mage", seat = "ranged", character = ""},
    }
    Calendar.load(data({row}, {covers_from = "2026-12-01", covers_to = "2027-02-01", more = true}))
    local loaded = Calendar.events()[1]
    local d, t = Calendar.clock(loaded)
    equal(d, "2026-12-10")
    equal(t, "19:30")
    local rows = Calendar.rows(loaded.options[1], "confirmed")
    equal(#rows, 9, "a row with a single pipe, or with no signup number, is dropped")
    equal(rows[1].name, "Ana||bel")
    equal(rows[1].seq, 4)
    equal(rows[1].class, "warrior")
    equal(rows[1].seat, "melee")
    equal(rows[2].seat, "")
    equal(rows[3].name, "Dee")
    equal(rows[3].class, "", "a class key is lowercase letters only")
    equal(rows[3].seat, "", "a seat is melee or ranged")
    equal(rows[1].group, nil, "a row with no group has none")
    equal(rows[4].group, 3, "a planned group 1 to 8 is kept")
    equal(rows[5].group, nil, "a group above 8 is dropped")
    equal(rows[6].group, nil, "a group must be a whole number")
    equal(rows[1].character, nil, "a row with no character has none")
    equal(rows[7].character, "Hal X", "the game name of the character is kept")
    equal(rows[8].name, "Ivy"); equal(rows[8].character, nil, "a character with a single pipe is dropped, the row stays")
    equal(rows[9].character, nil, "an empty character is none")
    local coverage = Calendar.coverage()
    equal(coverage.from, "2026-12-01")
    equal(coverage.to, "2027-02-01")
    equal(coverage.more, true)
    -- A file of an older writer has no rows, no clock and no coverage. The names still show.
    Calendar.load(data())
    local plain = Calendar.events()[1]
    local pd, pt = Calendar.clock(plain)
    equal(pd, nil)
    equal(pt, nil)
    local names = Calendar.rows(plain.options[1], "confirmed")
    equal(#names, 1)
    equal(names[1].name, "Ana||bel")
    equal(names[1].seq, nil)
    equal(names[1].class, "")
    equal(#Calendar.rows(plain.options[1], "waiting"), 1)
    equal(#Calendar.rows(plain.options[2], "confirmed"), 0)
    equal(#Calendar.rows(nil, "confirmed"), 0)
    equal(#Calendar.rows(plain.options[1], "other"), 0)
    local none = Calendar.coverage()
    equal(none.from, nil)
    equal(none.to, nil)
    equal(none.more, false)
    Calendar.load(data(nil, {covers_from = "2027-02-01", covers_to = "2026-12-01"}))
    equal(Calendar.coverage().from, nil, "coverage that runs backwards is dropped")
    Calendar.load(data(nil, {covers_from = "2026-13-01", covers_to = "2026-12-01"}))
    equal(Calendar.coverage().to, nil)
end)

test("a snapshot holds 80 events and no more", function()
    local Calendar = fresh()
    equal(Calendar.MAX_EVENTS, 80)
    local rows = {}
    for index = 1, 85 do rows[index] = event({id = string.format("%016x", index), starts_at = 2000 + index, ends_at = 9000 + index}) end
    Calendar.load(data(rows))
    equal(#Calendar.events(), 80)
    equal(Calendar.events()[80].id, string.format("%016x", 80))
end)

test("the Go golden file carries the rows, the clock and the coverage", function()
    local Calendar = fresh()
    _G.TigerQuartermasterCalendar = nil
    dofile("addon/test/fixtures/CalendarData.sample.lua")
    assert(Calendar.load(TigerQuartermasterCalendar))
    local e = Calendar.find("abcdef0123456789")
    local d, t = Calendar.clock(e)
    equal(d, "2026-11-24")
    equal(t, "18:00")
    local row = Calendar.rows(Calendar.option(e, "tank"), "confirmed")[1]
    equal(row.name, "Ana||bel")
    equal(row.seq, 1)
    equal(row.class, "warrior")
    equal(row.seat, "melee")
    equal(Calendar.rows(Calendar.option(e, "tank"), "waiting")[1].seq, 2)
    local coverage = Calendar.coverage()
    equal(coverage.from, "2026-11-01")
    equal(coverage.to, "2027-01-25")
    equal(coverage.more, false)
    equal(Calendar.newer({schema = 1, seq = 1795651400000}), false, "the file carries the seq of the installer")
    equal(Calendar.newer({schema = 1, seq = 1795651400001}), true)
    _G.TigerQuartermasterCalendar = nil
end)

test("calendar dates handle leap years, month boundaries and full weeks", function()
    local Calendar = fresh()
    equal(Calendar.add_days("2024-02-28", 1), "2024-02-29")
    equal(Calendar.add_days("2024-03-01", -1), "2024-02-29")
    equal(Calendar.add_days("2025-02-28", 1), "2025-03-01")
    equal(Calendar.days_between("2024-02-28", "2024-03-01"), 2)
    equal(Calendar.weekday("2026-12-06"), 0)
    equal(Calendar.month_add("2026-12", 1), "2027-01")
    local grid = Calendar.month_grid("2026-12")
    equal(#grid, 35)
    equal(grid[1], "2026-11-29")
    equal(grid[#grid], "2027-01-02")
    equal(#Calendar.month_grid("2026-05"), 42)
    equal(Calendar.month_grid("2026-13"), nil)
end)

test("month cells place events and reserve a line for overflow", function()
    local UI = dofile("addon/TigerQuartermaster/UI.lua")
    local events = {{day = "2026-11-29"}, {day = "2026-12-01"}, {day = "2026-12-01"}, {day = "2026-12-01"}}
    local cells = UI.calendar_cells("2026-12", events, function(e) return e.day end, 2)
    equal(cells[1].day, "2026-11-29")
    equal(cells[1].events[1], events[1])
    equal(cells[3].shown, 2)
    equal(cells[3].more, 1)
    equal(cells[4].shown, 0)
end)

test("roster class colors and icons fall back to plain names", function()
    local UI = dofile("addon/TigerQuartermaster/UI.lua")
    local option = {label = "Tank", confirmed_count = 1, waiting_count = 1, confirmed = {"Ana"}, waiting = {"Bo"},
        confirmed_rows = {{name = "Ana", class = "warrior"}}, waiting_rows = {{name = "Bo", class = "unknown"}}}
    local api = {RAID_CLASS_COLORS = {WARRIOR = {r = 1, g = 0.5, b = 0}}, CLASS_ICON_TCOORDS = {WARRIOR = {0, 0.25, 0, 0.25}}}
    local lines = UI.calendar_roster_lines({options = {option}}, api)
    assert(lines[2][1]:find("|cffff8000Ana|r", 1, true))
    assert(lines[2][1]:find("UI-CHARACTERCREATE-CLASSES", 1, true))
    assert(lines[5][1]:find("Bo", 1, true))
    equal(Client.class_color({}, "WARRIOR"), nil)
    equal(Client.class_icon({}, "WARRIOR"), "")
end)

test("roster grid keeps every name in three columns", function()
    local UI = dofile("addon/TigerQuartermaster/UI.lua")
    local names = {}
    for i = 1, 25 do names[i] = "Player" .. i end
    local lines = UI.calendar_roster_lines({options = {{label = "DPS", confirmed_count = 25, waiting_count = 0, confirmed = names}}}, {})
    equal(#lines, 10)
    equal(lines[2][1], "Player1")
    equal(lines[2][3], "Player3")
    equal(lines[10][1], "Player25")
end)

test("guild time rejects past starts across daylight saving changes", function()
    local Calendar = fresh()
    equal(Calendar.selectable_time("2026-12-06", "19:00", "2026-12-06", "19:00"), false)
    equal(Calendar.selectable_time("2026-12-06", "19:15", "2026-12-06", "19:00"), true)
    equal(Calendar.selectable_time("2026-12-07", "00:00", "2026-12-06", "23:59"), true)
    local next_day, next_clock = Calendar.next_slot("2026-12-06", "19:07")
    equal(next_day, "2026-12-06")
    equal(next_clock, "19:15")
    next_day, next_clock = Calendar.next_slot("2026-12-06", "23:59")
    equal(next_day, "2026-12-07")
    equal(next_clock, "00:00")
    local day, clock = Calendar.guild_now(os.date, 1772956800)
    equal(day, "2026-03-08")
    equal(clock, "03:00")
    day, clock = Calendar.guild_now(os.date, 1793516400)
    equal(day, "2026-11-01")
    equal(clock, "01:00")
end)

test("picker dates reject past or invalid days and times use quarter hours", function()
    local Calendar = fresh()
    equal(Calendar.selectable_date("2026-12-05", "2026-12-06"), false)
    equal(Calendar.selectable_date("2026-12-06", "2026-12-06"), true)
    equal(Calendar.selectable_date("2026-02-30", "2026-01-01"), false)
    equal(Calendar.picker_time(12, 0, false), "00:00")
    equal(Calendar.picker_time(12, 45, true), "12:45")
    equal(Calendar.picker_time(7, 15, true), "19:15")
    equal(Calendar.picker_time(7, 10, true), nil)
    equal(Calendar.picker_time(7, 0, nil), nil)
end)


test("calendar text clamp and roster width", function()
    local UI = dofile("addon/TigerQuartermaster/UI.lua")
    local function fits(s) return #s <= 8 end
    equal(UI.calendar_clamp_text("short", fits), "short")
    equal(UI.calendar_clamp_text("long text here", fits), "long ...")
    equal(UI.calendar_clamp_text("éééé", function(s) return #s <= 7 end), "éé...")
    equal(UI.calendar_roster_columns(299, 100), 2)
    equal(UI.calendar_roster_columns(300, 100), 3)
end)

test("a courier slot is taken only when its seq is higher than the seq that is loaded", function()
    local Calendar = fresh()
    equal(Calendar.newer(data(nil, {seq = 5})), true, "any seq beats an empty calendar")
    Calendar.load(data(nil, {seq = 1795651400000}))
    equal(Calendar.newer(data(nil, {seq = 1795651400000})), false, "the same seq")
    equal(Calendar.newer(data(nil, {seq = 1795651399999})), false, "an older seq")
    local nextFile = data(nil, {seq = 1795651400001, generated_at = 900})
    equal(Calendar.newer(nextFile), true, "a higher sequence wins even after the clock moves back")
    Calendar.load(nextFile)
    equal(Calendar.generated_at(), 900)
    equal(Calendar.newer(data(nil, {seq = 1795651400000, generated_at = 1001})), false)
    equal(Calendar.newer(data(nil, {seq = 9007199254740991})), true)
    equal(Calendar.newer(data(nil, {seq = 9007199254740992})), false)
    equal(Calendar.newer(data(nil, {seq = 1.5})), false, "a seq that is not a whole number")
    equal(Calendar.newer(data(nil, {seq = 1795651400001, schema = 2})), false, "another schema never replaces the calendar")
    equal(Calendar.newer(nil), false)
end)

test("the poll reads slots 1 to 5 at fixed times, waits in combat, and ends on done, missing or Check again", function()
    local Calendar = fresh()
    local poll = Calendar.poll_new()
    local function tick(clock, pending, blocked) return Calendar.poll_step(poll, "tick", clock, pending, blocked) end
    equal(tick(0, 1), nil)
    equal(tick(0.9, 1), nil, "not due yet")
    equal(tick(1, 1), 1)
    equal(tick(1.5, 1), nil, "slot 2 is due at 2.5 seconds")
    equal(tick(3, 1, true), nil, "combat uses no slot")
    equal(poll.kind, "combat")
    equal(tick(3, 1), 2, "the late read follows after combat")
    equal(tick(3.5, 1), nil, "reads are one second apart")
    equal(tick(5, 1), 3)
    equal(tick(10, 1), 4)
    equal(tick(20, 1), 5)
    equal(tick(21, 1), nil)
    equal(poll.kind, "used_up")
    equal(Calendar.can_check(poll, 1), true)
    equal(Calendar.can_check(poll, 0), false, "nothing waits")
    equal(Calendar.poll_step(poll, "check"), Calendar.CHECK_SLOT)
    equal(Calendar.poll_step(poll, "check"), nil, "Check again is used once")
    equal(poll.kind, "gave_up")
    equal(Calendar.poll_notice(poll, 1), "No response from the Tiger app. Check that it is running, then type /reload.")
    equal(Calendar.poll_notice(poll, 0), nil)
    local other = Calendar.poll_new()
    Calendar.poll_step(other, "missing")
    equal(other.kind, "missing")
    equal(Calendar.poll_step(other, "tick", 1, 0, false), nil)
    equal(other.kind, "done", "nothing waits")
end)

test("the resume of the Events page is kept for 60 seconds, once", function()
    local Calendar = fresh()
    local db = linked_db()
    Calendar.set_resume(db, EVENT, 1000)
    local resume = Calendar.take_resume(db, 1060)
    equal(resume.event_id, EVENT)
    equal(Calendar.take_resume(db, 1060), nil, "taken once")
    Calendar.set_resume(db, EVENT, 1000)
    equal(Calendar.take_resume(db, 1061), nil, "too late")
    equal(db.calendar.resume, nil, "an old resume is not kept")
end)

test("strategy rows: a tall row shows while it crosses the viewport, a last heading shows", function()
    local UI = dofile("addon/TigerQuartermaster/UI.lua")
    local function row(top, bottom, heading)
        local r = {top = top, bottom = bottom, heading = heading}
        r.frame = {Show = function() r.shown = true end, Hide = function() r.shown = false end}
        return r
    end
    local rows = {row(0, 20, true), row(24, 224), row(228, 248), row(252, 272, true)}
    UI.strategy_show_full_rows(rows, 0, 120)
    equal(rows[2].shown, true, "tall row crosses the top of the viewport")
    equal(rows[1].shown, true, "heading above a shown row")
    equal(rows[3].shown, false, "row below the viewport")
    equal(rows[4].shown, false, "heading outside the viewport")
    UI.strategy_show_full_rows(rows, 100, 120)
    equal(rows[2].shown, true, "tall row still crosses the viewport")
    UI.strategy_show_full_rows(rows, 230, 120)
    equal(rows[2].shown, false, "tall row left the viewport")
    equal(rows[3].shown, false, "row cut at the top")
    equal(rows[4].shown, true, "last heading shows with no row after it")
    equal(rows[1].shown, false)
end)

test("a queued Calendar reload waits until the player leaves the raid and instance", function()
    local Calendar = fresh()
    local db = linked_db()
    assert(Calendar.queue(db, {op = "withdraw", event_id = EVENT}))
    local state, raid, instance, combat, reloads = {}, true, true, true, 0
    local api = {
        IsInRaid = function() return raid end,
        IsInInstance = function() return instance end,
        InCombatLockdown = function() return combat end,
        ReloadUI = function() reloads = reloads + 1 end,
    }
    equal(Calendar.request_reload(state, Client, api), "waiting")
    combat = false
    equal(Calendar.combat_ended(state, db, Client, api), "waiting", "combat ended inside the raid")
    raid = false
    equal(Calendar.combat_ended(state, db, Client, api), "waiting", "the player is still in the instance")
    equal(reloads, 0)
    instance = false
    equal(Calendar.combat_ended(state, db, Client, api), "ready")
    equal(reloads, 0)
    equal(Calendar.request_reload(state, Client, api), "reloading")
    equal(reloads, 1)
end)

test("a replayed moved receipt clears the pending move, keeps the later time, and does not repeat the notification", function()
    local Calendar = fresh()
    local db = linked_db()
    local moveA = {id = "cmd-first-move", op = "reschedule", event_id = EVENT, version = 3, date = "2026-09-19", time = "20:30"}
    db.calendar = {v = 1, binding_id = BINDING, results = {}, queue = {moveA}}

    local blocked, why = Calendar.queue(db, {op = "reschedule", event_id = EVENT, version = 5, date = "2026-09-19", time = "22:00"})
    equal(blocked, nil, "second reschedule waits while move A is pending")
    equal(why, "pending")

    local moveB = event({
        version = 5, starts_at = 1789871400, ends_at = 1789878600, signup_closes_at = 1789871400,
        day = "2026-09-19", local_date = "2026-09-19", local_time = "21:30",
    })
    local snapB = data({moveB}, {seq = 100, generated_at = 1789261215, revision = "k1-" .. string.rep("2", 64)})
    assert(Calendar.newer(snapB), "snapshot B is newer than empty state")
    assert(Calendar.load(snapB))
    equal(Calendar.apply_receipts(db, 1789261215), 0, "snapshot B without receipt leaves move A pending")
    equal(Calendar.pending_count(db), 1)
    equal(#Calendar.pending_for(db, EVENT), 1)
    equal(#Calendar.results(db), 0)

    local poll = Calendar.poll_new()
    equal(Calendar.poll_step(poll, "tick", 0, Calendar.pending_count(db), false), nil, "first tick records poll origin")
    equal(Calendar.poll_step(poll, "tick", 1, Calendar.pending_count(db), false), 1, "slot 1 due after 1 second")
    local reload_state = {calendar_reload_pending = true}
    local mock_client, calls = client({value = false})

    local settled_receipt = receipt(moveA, {
        outcome = "applied", reason = "", result = "moved",
        message = "The new time is saved.", event_id = EVENT, at = 1789261220,
    })
    local snapSettled = data({moveB}, {seq = 101, generated_at = 1789261220, revision = "k1-" .. string.rep("2", 64), receipts = {settled_receipt}})
    assert(Calendar.newer(snapSettled), "settled snapshot has higher seq")
    assert(Calendar.load(snapSettled))
    equal(Calendar.apply_receipts(db, 1789261221), 1, "replayed moved receipt settles move A")
    equal(Calendar.pending_count(db), 0)
    equal(#Calendar.pending_for(db, EVENT), 0)

    local shown = Calendar.find(EVENT)
    local shown_date, shown_time = Calendar.clock(shown)
    equal(shown.version, 5, "later version stays")
    equal(shown_date, "2026-09-19", "later date stays")
    equal(shown_time, "21:30", "later time stays")
    equal(shown.starts_at, 1789871400, "later start timestamp stays")

    local results = Calendar.results(db)
    equal(#results, 1)
    equal(results[1].id, "cmd-first-move")
    equal(results[1].op, "reschedule")
    equal(results[1].outcome, "applied")
    equal(results[1].result, "moved")
    equal(Calendar.result_text(results[1]), "The new time is saved.")

    equal(Calendar.poll_step(poll, "tick", 2.5, Calendar.pending_count(db), false), nil)
    equal(poll.kind, "done", "poll stops after pending move clears")
    equal(Calendar.poll_notice(poll, Calendar.pending_count(db)), nil)
    equal(Calendar.combat_ended(reload_state, db, mock_client, {}), nil, "cleared queue does not prompt reload")
    equal(calls.reloads, 0)
    equal(reload_state.calendar_reload_pending, false)

    equal(Calendar.newer(snapSettled), false, "same seq is ignored")
    equal(Calendar.newer(snapB), false, "older seq is ignored")
    assert(Calendar.load(snapSettled))
    equal(Calendar.apply_receipts(db, 1789261230), 0, "reapplying settled receipt does nothing")
    equal(#Calendar.results(db), 1, "notification is not duplicated")

    assert(Calendar.dismiss(db, "cmd-first-move"))
    equal(#Calendar.results(db), 0)
    local Reloaded = fresh()
    assert(Reloaded.load(snapSettled))
    equal(Reloaded.apply_receipts(db, 1789261240), 0, "dismissed receipt does not settle again after reload")
    equal(#Reloaded.results(db), 0, "dismissed notification does not return")

    local moveC = assert(Reloaded.queue(db, {op = "reschedule", event_id = EVENT, version = 5, date = "2026-09-19", time = "22:00"}))
    equal(Reloaded.apply_receipts(db, 1789261250), 0, "old receipt must not clear a later pending move")
    equal(Reloaded.pending_count(db), 1)
    equal(Reloaded.pending_for(db, EVENT)[1].id, moveC.id)
    equal(#Reloaded.results(db), 0)
end)

test("a moved receipt with the wrong op or subject does not apply to a pending move", function()
    for _, mismatch in ipairs({{op = "edit"}, {subject = "1111111111111111"}}) do
        local Calendar = fresh()
        local db = linked_db()
        local moveA = {id = "cmd-first-move", op = "reschedule", event_id = EVENT, version = 3, date = "2026-09-19", time = "20:30"}
        db.calendar = {v = 1, binding_id = BINDING, results = {}, queue = {moveA}}
        local bad = receipt(moveA, {outcome = "applied", result = "moved", message = "The new time is saved."})
        for key, value in pairs(mismatch) do bad[key] = value end
        assert(Calendar.load(data(nil, {seq = 102, receipts = {bad}})))
        equal(Calendar.apply_receipts(db, 1789261260), 1)
        equal(Calendar.pending_count(db), 0)
        local results = Calendar.results(db)
        equal(#results, 1)
        equal(results[1].outcome, "unconfirmed")
        equal(results[1].reason, "command_changed")
        equal(results[1].result, "")
    end
end)
