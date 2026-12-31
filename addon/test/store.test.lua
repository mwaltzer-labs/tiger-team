local Rule = assert(dofile("addon/TigerQuartermaster/Rule.lua"))
local Store = assert(dofile("addon/TigerQuartermaster/Store.lua"))
local Crafts = assert(dofile("addon/TigerQuartermaster/Crafts.lua"))
local SyncBus = assert(dofile("addon/TigerQuartermaster/SyncBus.lua"))
local Demo = assert(dofile("addon/TigerQuartermaster/Demo.lua"))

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

test("remove retired raid settings and samples twice", function()
    local db = Store.init(nil, nil).db
    db.modules = {reminders = true, timers = false}
    db.ui.rem_sound, db.ui.rem_lead, db.ui.reminders_frame = true, 5, {}
    db.ui.frame_unlocked = {reminders_frame = true, timers_frame = true}
    local pull = {id = 3, duration = 160, phases = {}, mana = {
        {label = "Start"}, {label = "Phase 2"}, {label = "Phase 12"}, {label = "End"}}}
    db.ui.recap = {pulls = {pull}}
    for _ = 1, 2 do
        db = Store.init(db, nil).db
        equal(db.modules.reminders, nil)
        equal(db.modules.timers, false)
        equal(db.ui.rem_lead, nil); equal(db.ui.rem_sound, nil)
        equal(db.ui.reminders_frame, nil)
        equal(db.ui.frame_unlocked.reminders_frame, nil)
        assert(db.ui.frame_unlocked.timers_frame)
        equal(pull.phases, nil); equal(pull.duration, 160)
        equal(#pull.mana, 2); equal(pull.mana[2].label, "End")
    end
end)

test("claim retry keeps the saved diagnostic category", function()
    equal(Store.diagnostic_site("claim_retry"), "combat_bar")
    equal(Store.diagnostic_site("claim_view"), "claim_view")
end)

test("received awards keep offline winners and claimants offline", function()
    local st = Store.init(nil, nil)
    st.authorized_writer = "Lead"
    Store.on_roster_update(st, {{name = "Alex", online = false}, {name = "Blair", online = true}}, 100, true)
    assert(Store.on_remote_award(st, {slot_key = "a", order = 1, winner = "Alex",
        claimants = {{name = "Alex", claim = "main", included = true}}}, "Lead"))
    assert(Store.on_remote_award(st, {slot_key = "b", order = 2, winner = "Blair"}, "Lead"))
    equal(Store.active_open_item(st).winner, "Blair")
    equal(st.night_by_slot.a.ui_claimants[1].online, false)
end)

test("received awards explain a tie by turn", function()
    local st = Store.init(nil, nil)
    st.authorized_writer = "Lead"
    assert(Store.on_remote_award(st, {slot_key = "a", order = 1, winner = "Alex", ledger = "ordinary", contested = true,
        claimants = {
            {name = "Alex", claim = "main", included = true, reason = "Wins: equal credit, earlier turn."},
            {name = "Blair", claim = "main", included = true, reason = "Equal credit, later turn."},
        }}, "Lead"))
    equal(st.night_by_slot.a.short_reason, "Main spec, next turn.")
end)

test("digest finds the gap", function()
    local s = Store.init(nil, nil)
    s.authorized_writer = "Alder Stone"
    local msg = {slot_key = "a", revision = 2, order = 1, winner = "Blair Oak"}
    assert(Store.on_remote_award(s, msg, "Alder Stone"))
    msg.revision, msg.winner = 1, "Casey Reed"
    Store.on_remote_award(s, msg, "Alder Stone")
    equal(s.night_by_slot.a.winner, "Blair Oak")
    local entries = {{key = Store.repair_key("a"), revision = 2, given = false},
        {key = Store.repair_key("b"), revision = 1}, {key = Store.repair_key("c"), revision = 2}}
    msg.slot_key, msg.order = "c", 3
    Store.on_remote_award(s, msg, "Alder Stone")
    local missing = Store.digest_gaps(s, entries)
    equal(#missing, 2)
    equal(missing[1], entries[2].key)
    equal(missing[2], entries[3].key)
end)

test("the writer clock orders opens and the first local close starts result time", function()
    for _, offset in ipairs({-900, 900}) do
        local st = Store.init(nil, nil)
        st.authorized_writer = "Alder Stone"
        local open = {batch_id = "b", opened_at = 1000 + offset, items = {{slot_key = "a"}}}
        assert(Store.on_remote_open(st, open, "Alder Stone", 1000))
        local close = {batch_id = "b", closed_at = 1030 + offset}
        assert(Store.on_remote_close(st, close, "Alder Stone", 1030))
        equal(st.raider_window.closed_at, 1030)
        assert(Store.on_remote_close(st, close, "Alder Stone", 1040))
        assert(not Store.on_remote_open(st, open, "Alder Stone", 1041))
        Store.save_results(st)
        st.raider_window = nil
        assert(Store.results_view(st, 1629))
        assert(not Store.results_view(st, 1630))
    end
end)

test("no receipt is not sent", function()
    local items = {{slot_key = "a"}, {slot_key = "b"}}
    local rw = {batch_id = "b", status = "open", writer = "alder stone", choices = {a = "main", b = "pass"},
        all_items = items, visible_items = items}
    local st = {raider_window = rw, authorized_writer = "Alder Stone", addon_presence = {}}
    Store.note_claim_sent(st, "a", "Alder Stone", "main", 1)
    equal(Store.raider_status(st, 5, {slot_key = "a"}).kind, "sent")
    st.addon_presence[rw.writer] = {version = "1.0.0"}
    equal(Store.raider_status(st, 5, {slot_key = "a"}).kind, "unconfirmed")
    local msg = {batch_id = "b", choices = "mp"}
    assert(not Store.on_receipt(st, msg, "Blair Oak"))
    assert(not Store.on_receipt(st, {batch_id = "x", choices = "mp"}, "Alder Stone"))
    assert(Store.on_receipt(st, msg, "Alder Stone"))
    Store.choose_raider_claim(st, "a", "offspec")
    Store.on_receipt(st, msg, "Alder Stone")
    equal(Store.raider_status(st, 6, {slot_key = "b"}).kind, "received")
    equal(Store.raider_status(st, 6, {slot_key = "a"}).kind, "sending")
    Store.on_remote_close(st, {batch_id = "b"}, "Alder Stone", 7)
    equal(Store.raider_status(st, 7, {slot_key = "a"}).kind, "lost")
end)

test("resumed window has the remaining time and receipt restores choices", function()
    local st = assert(Store.init(nil, nil))
    st.authorized_writer = "Alder Stone"
    local msg = {batch_id = "b", opened_at = 100, items = {{slot_key = "1"}, {slot_key = "2"}, {slot_key = "3"}}}
    assert(Store.on_remote_open(st, msg, "Alder Stone", 118))
    local rw = st.raider_window
    equal(rw.closes_at, 130)
    assert(Store.on_receipt(st, {batch_id = "b", choices = "mp-"}, "Alder Stone"))
    equal(rw.choices["1"], "main")
    equal(rw.choices["2"], "pass")
    equal(rw.choices["3"], nil)
    equal(Store.raider_status(st, 118, {slot_key = "1"}).kind, "received")
end)

local RAID_START = 1795651200
local RAID_END = 1795658400 -- 120 minutes

local function from_alex(rx, chunks)
    local decoded
    for _, chunk in ipairs(chunks) do
        assert(not decoded, "message ended before the last chunk")
        decoded = SyncBus.receive(rx, "Alex", chunk)
    end
    return assert(decoded, "missing message from Alex")
end

local function index_by_name(rows)
    local out = {}
    for _, row in ipairs(rows) do out[row.name] = row end
    return out
end

local function events_of(store, kind, slot)
    local out = {}
    for _, ev in ipairs(store.db.outbox) do
        if ev.kind == kind and ev.slot_key == slot then out[#out + 1] = ev end
    end
    return out
end

local function sample_data(acked_map)
    return {
        schema = 2,
        generated_at = RAID_START - 600,
        acked = acked_map or {},
        guild = "Tiger Team",
        raid = { id = 512, title = "Wednesday raid", starts_at = RAID_START, ends_at = RAID_END },
        characters = {
            { name = "Alex", member = "Alex", member_id = "m-alex", class = "WARRIOR", role = "tank", spec = "Protection", qualified = true, main = true },
            { name = "Blair", member = "Blair", member_id = "m-blair", class = "ROGUE", role = "dps", spec = "Combat", qualified = true, main = true },
            { name = "Casey", member = "Casey", member_id = "m-casey", class = "HUNTER", role = "dps", spec = "Marksmanship", qualified = true, main = true },
            { name = "AltAlex", member = "Alex", member_id = "m-alex", class = "MAGE", role = "dps", spec = "Frost", qualified = true, main = false },
        },
        prized = { "Band of Accuria", "Striker's Mark" },
        season = { id = 3, ledger_revision = 57 },
        ledgers = {
            ordinary = {
                { name = "Alex", credit = "0", turn = 1 },
                { name = "Blair", credit = "0", turn = 2 },
                { name = "Casey", credit = "0", turn = 3 },
            },
            prized = {
                { name = "Alex", credit = "0", turn = 1 },
                { name = "Blair", credit = "0", turn = 2 },
                { name = "Casey", credit = "0", turn = 3 },
            },
            offspec = {
                { name = "Alex", credit = "0", turn = 1 },
                { name = "Blair", credit = "0", turn = 2 },
                { name = "Casey", credit = "0", turn = 3 },
            },
        },
        awards = {
            { slot_key = "earlier:1", winner = nil, state = "delivered" },
        },
        notes = { "1 name in the group has no character: Bob" },
    }
end

local function reload_writer(db, dt)
    local st = assert(Store.init(db, sample_data(), {now = RAID_START + dt}))
    Store.set_role(st, "deciding", "Alder Stone", true)
    Store.on_roster_update(st, {{name = "Alder Stone", online = true}}, RAID_START + dt, true)
    return st
end

test("a blocked open survives reload without a new saved field", function()
    local st = reload_writer(nil, 0)
    Store.on_loot_opened(st, "Boss", {{slot_key = "boss:1", item_id = 17063, name = "Band of Accuria", quality = 4}}, RAID_START)
    Store.open_sent(st, false, RAID_START)
    local saved = st.db.open_claims
    equal(saved.sent, false)
    equal(saved.opened_at, RAID_START)
    equal(saved.closes_at, nil)
    local resumed = reload_writer(st.db, 18)
    assert(Store.resume_claims(resumed, RAID_START + 18))
    Store.open_sent(resumed, false, RAID_START + 18)
    assert(not Store.close_claim_window(resumed, "manual", RAID_START + 29))
    assert(not Store.close_claim_window(resumed, "timer", RAID_START + 30))
    assert(Store.close_claim_window(resumed, "manual", RAID_START + 30))
end)

test("loot master reload keeps the end time", function()
    local s = reload_writer(nil, 0)
    Store.on_loot_opened(s, "Boss", {{slot_key = "boss:1", item_id = 17063, name = "Band of Accuria", quality = 4}}, RAID_START)
    Store.open_sent(s, true, RAID_START)
    local early = reload_writer(s.db, 18)
    local open = Store.resume_claims(early, RAID_START + 18)
    equal(open.opened_at, RAID_START)
    equal(early.claim_window.sent, true)
    equal(early.claim_window.closes_at, RAID_START + 30)
    local late = reload_writer(early.db, 40)
    local _, closed = Store.resume_claims(late, RAID_START + 40)
    assert(closed and late.claim_window.status == "closed")
    equal(late.active_batch[1].status, "no_claims")
end)

local function deciding_store(data, names, offline)
    local st = assert(Store.init(nil, data))
    Store.set_role(st, "deciding", "Alex", true)
    local roster = {}
    for i, name in ipairs(names) do roster[i] = {name = name, online = name ~= offline} end
    Store.on_roster_update(st, roster, RAID_START, true)
    return st
end

local function raid_context(name, rank, looter, online, ranks)
    return {
        in_raid = true, self_name = name, self_rank = rank, member_ranks = ranks,
        master_looter = looter, master_looter_online = online,
        raid_leader = "Alex", raid_leader_online = online,
    }
end

local function remote_claim(st, sender, batch, slot, choice, reason, now)
    return Store.on_remote_claim(st, {
        kind = "claim", batch_id = batch, slot_key = slot, choice = choice, reason = reason,
    }, sender, now)
end

local function submit_claims_and_close(st, batch_id, slot_claims_list, now, closed_by)
    local last_close = nil
    for _, c in ipairs(slot_claims_list) do
        if c.lm then
            local ok, cr = Store.set_lm_claim(st, c.slot_key, c.claim, c.reason or "", c.at or now)
            assert(ok, "set_lm_claim failed")
            if cr then last_close = cr end
        elseif c.proxy then
            local res = assert(Store.set_proxy_claim(st, c.slot_key, c.name, c.claim, c.at or now))
            if res.close_result then last_close = res.close_result end
        else
            local ok, cr = Store.on_remote_claim(st, {
                kind = "claim",
                batch_id = batch_id,
                slot_key = c.slot_key,
                choice = c.claim,
                reason = c.reason or "",
            }, c.name, c.at or now)
            assert(ok, "on_remote_claim failed")
            if cr then last_close = cr end
        end
    end
    if last_close then return last_close end
    return Store.close_claim_window(st, closed_by or "manual", now + 1)
end

test("Contract (a): outbox seq, per-install acked map pruning, install_id stability, and cap", function()
    local st = assert(Store.init(nil, sample_data({}), { seed_time = 1000, max_outbox = 5 }))
    assert(#st.db.install_id >= 16)
    local id = st.db.install_id
    equal(st.night_by_slot["earlier:1"].status, "no_claims")

    Store.push_event(st, "roster", { members = {} }, 100)
    Store.push_event(st, "claims", { slot_key = "b:1", entries = {} }, 101)
    Store.push_event(st, "award", { slot_key = "b:1", name = "Item 1" }, 102)
    Store.push_event(st, "roster", { members = {} }, 103)
    Store.push_event(st, "given", { name = "Item 1", to = "Alex", how = "trade" }, 104)
    Store.push_event(st, "roster", { members = {} }, 105)

    -- Rule 24: never drop an unacknowledged event, even past max_outbox.
    equal(#st.db.outbox, 6)
    equal(st.db.outbox[1].seq, 1)
    equal(st.db.outbox[1].kind, "roster")

    Store.push_event(st, "award", { slot_key = "b:2", name = "Item 2" }, 106)
    Store.push_event(st, "handoff", { from = "Alex", to = "Blair" }, 107)
    Store.push_event(st, "given", { name = "Item 2", to = "Blair", how = "trade" }, 108)
    equal(#st.db.outbox, 9)

    -- Another install's acked value MUST NOT prune this install's outbox.
    local other_only = assert(Store.init(st.db, sample_data({ ["other_install_123456"] = 999 }), { seed_time = 2000 }))
    equal(other_only.db.acked_seq, 0)
    equal(#other_only.db.outbox, 9)

    -- Legacy scalar acked_seq field in Data.lua MUST be ignored.
    local legacy = sample_data({})
    legacy.acked_seq = 999
    local legacy_reloaded = assert(Store.init(st.db, legacy, { seed_time = 2000 }))
    equal(legacy_reloaded.db.acked_seq, 0)
    equal(#legacy_reloaded.db.outbox, 9)

    -- Only this install_id's entry in Data.lua.acked acknowledges seq <= 5; Rule 24 keeps acked events for 30 days.
    local ack_time = 2000
    local reloaded = assert(Store.init(st.db, sample_data({ [id] = 5, ["other_install_123456"] = 999 }), { now = ack_time, seed_time = ack_time, max_outbox = 5 }))
    equal(reloaded.db.install_id, id)
    equal(reloaded.db.acked_seq, 5)
    equal(Store.unacked_outbox_count(reloaded.db), 4) -- seq 6, 7, 8, 9 are unacked
    equal(#reloaded.db.outbox, 9, "acked events younger than 30 days must stay even above cap")
    equal(reloaded.db.next_seq, 10)

    -- After 30 days post-ack, seq <= 5 are pruned while unacked seq 6, 7, 8, 9 survive.
    local pruned_reload = assert(Store.init(
        reloaded.db,
        sample_data({ [id] = 5, ["other_install_123456"] = 999 }),
        { now = ack_time + Store.OUTBOX_RETENTION_SECONDS, seed_time = ack_time, max_outbox = 5 }
    ))
    equal(#pruned_reload.db.outbox, 4) -- seq 6, 7, 8, 9 survive
    equal(pruned_reload.db.outbox[1].seq, 6)
    equal(pruned_reload.db.next_seq, 10)
end)

test("three modes: raider mode writes no roster or loot_seen outbox events", function()
    local raider = assert(Store.init(nil, nil))
    equal(raider.mode, "raider")
    Store.sync_role(raider, raid_context("Casey", 0, "Alex", true), RAID_START)
    equal(raider.mode, "raider")
    local ev = Store.on_roster_update(raider, { { name = "Alex", online = true }, { name = "Casey", online = true } }, RAID_START + 10, true)
    equal(ev, nil)
    local r = Store.on_loot_opened(raider, "Ragnaros", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "rag:1" },
    }, RAID_START + 15)
    equal(r.new_count, 0)
    equal(r.loot_event, nil)
    local tick_ev = Store.tick(raider, RAID_START + 400)
    equal(tick_ev, nil)
    equal(#raider.db.outbox, 0)

    -- Stand-in officer has valid Data.lua and another player is ML.
    local standin = assert(Store.init(nil, sample_data({})))
    Store.sync_role(standin, raid_context("Blair", 1, "Alex", true), RAID_START)
    equal(standin.mode, "standin")
    local standin_roster = Store.on_roster_update(standin, { { name = "Alex", online = true }, { name = "Blair", online = true } }, RAID_START + 10, true)
    assert(standin_roster and standin_roster.kind == "roster")
end)

test("roster debounce, 5-minute attendance slots (online only), and raid award window", function()
    local st = assert(Store.init(nil, sample_data({}), { roster_debounce = 3 }))
    Store.set_role(st, "deciding", "Alex", true)
    local roster = {
        { name = "Alex-Forever", class = "WARRIOR", online = true, zone = "MC" },
        { name = "Blair", class = "ROGUE", online = false, zone = "MC" },
        { name = "Bob", class = "MAGE", online = true, zone = "MC" },
    }
    for _, at in ipairs({RAID_START - 1801, RAID_START - 1800, RAID_END + 3600, RAID_END + 3601}) do
        local writer = deciding_store(sample_data({}), {"Alex"})
        writer.db.outbox[1].at = at
        local replay = assert(Store.init(writer.db, sample_data({})))
        equal(replay.last_emitted_roster_at, at ~= RAID_START - 1801 and at or nil)
    end

    local ev1 = Store.on_roster_update(st, roster, RAID_START + 10)
    assert(ev1 and ev1.kind == "roster")
    equal(ev1.members[1].name, "Alex")

    equal(Store.on_roster_update(st, roster, RAID_START + 11), nil)
    equal(Store.on_roster_update(st, roster, RAID_START + 12), nil)
    equal(#st.db.outbox, 1)

    local ev2 = Store.tick(st, RAID_START + 13)
    assert(ev2 and ev2.kind == "roster")
    equal(#st.db.outbox, 2)

    for slot = 1, 21 do
        local ev = Store.tick(st, RAID_START + slot * 300 + 20)
        assert(ev and ev.kind == "roster")
    end
    local rows, matched, unmatched, threshold = Store.attendance_rows(st)
    equal(matched, 2)
    equal(unmatched, 1)
    equal(threshold, 110)
    equal(rows[1].name, "Bob")
    equal(rows[1].minutes, 110)
    equal(rows[1].present, true)
    local by_name = index_by_name(rows)
    equal(by_name.Alex.minutes, 110)
    equal(by_name.Blair.minutes, 0) -- Contract (f): attendance counts online minutes only.
end)

test("loot dedup, quality/prized filter, 30 s claim window, timeout pass, and claims outbox fields", function()
    local data = sample_data({})
    data.awards = {}
    local st = deciding_store(data, {"Alex", "Blair", "Casey"})

    local items = {
        { item_id = 100, name = "Grey Trash", quality = 0, slot_key = "c1:1" },
        { item_id = 101, name = "Blue Ring", quality = 3, slot_key = "c1:2" },
        { item_id = 17063, name = "Band of Accuria", quality = 3, slot_key = "c1:3", multi_slot = true },
        { item_id = 19137, name = "Onslaught Girdle", quality = 4, slot_key = "c1:4", multi_slot = false },
    }
    local res1 = Store.on_loot_opened(st, "Ragnaros", items, RAID_START + 10)
    equal(res1.new_count, 2)
    equal(res1.loot_event.kind, "loot_seen")
    equal(#res1.loot_event.items, 2)
    assert(res1.open_msg ~= nil)
    equal(res1.open_msg.batch_id, "c1")
    equal(res1.open_msg.window_sec, 30)
    equal(#res1.open_msg.items, 2)
    equal(st.night_by_slot["c1:3"].status, "collecting")
    equal(st.night_by_slot["c1:4"].status, "collecting")

    -- Reopen same corpse before close does not duplicate loot_seen.
    local before_count = #st.db.outbox
    local res2 = Store.on_loot_opened(st, "Ragnaros", items, RAID_START + 12)
    equal(res2.new_count, 0)
    equal(res2.reopened, true)
    equal(#st.db.outbox, before_count)

    -- Alex claims main on c1:3; Blair sends unusable pass on c1:4; Casey never answers.
    assert(Store.set_lm_claim(st, "c1:3", "main", "", RAID_START + 15))
    assert(remote_claim(st, "Blair", "c1", "c1:3", "main", "", RAID_START + 16))
    assert(remote_claim(st, "Blair", "c1", "c1:4", "pass", "unusable", RAID_START + 16))

    -- Tick at +39 s does not close; tick at +40 s (opened_at + 30) closes by timer.
    local _, close_early = Store.tick(st, RAID_START + 39)
    equal(close_early, nil)
    local _, close_res = Store.tick(st, RAID_START + 40)
    assert(close_res ~= nil)
    equal(close_res.closed_by, "timer")
    equal(close_res.close_msg.batch_id, "c1")
    equal(#close_res.claims_events, 2)

    -- Inspect claims outbox event for c1:3 (exact SYNC.md field names).
    local c3 = close_res.claims_events[1]
    equal(c3.kind, "claims")
    equal(c3.slot_key, "c1:3")
    equal(c3.batch_id, "c1")
    equal(c3.item_id, 17063)
    equal(c3.name, "Band of Accuria")
    equal(c3.opened_at, RAID_START + 10)
    equal(c3.closed_at, RAID_START + 40)
    equal(c3.closed_by, "timer")
    equal(c3.multi_slot, true)
    equal(#c3.entries, 3) -- Alex (lm_self), Blair (addon), Casey (timeout)
    local by_name = index_by_name(c3.entries)
    equal(by_name.Alex.claim, "main")
    equal(by_name.Alex.source, "lm_self")
    equal(by_name.Alex.reason, "")
    equal(by_name.Blair.claim, "main")
    equal(by_name.Blair.source, "addon")
    equal(by_name.Casey.claim, "pass")
    equal(by_name.Casey.source, "timeout")

    -- Inspect claims event for c1:4: Blair's unusable entry is OMITTED from outbox!
    local c4 = close_res.claims_events[2]
    equal(c4.slot_key, "c1:4")
    equal(c4.multi_slot, false)
    for _, e in ipairs(c4.entries) do
        assert(e.name ~= "Blair", "unusable entry must be omitted from outbox claims")
    end

    -- Prized c1:3 is active (order 1); ordinary c1:4 is on a different ledger so it resolves immediately (Rule 6).
    equal(st.night_by_slot["c1:3"].status, "give_to")
    equal(st.night_by_slot["c1:3"].winner, "Alex")
    equal(st.night_by_slot["c1:4"].status, "no_claims")
end)

test("a receipt uses the matched raid character", function()
    local data = sample_data()
    data.characters[2].name = "Blair Oak"
    local st = assert(Store.init(nil, data))
    Store.set_role(st, "deciding", "Alex", true)
    Store.on_roster_update(st, {{name = "Alex", online = true}, {name = "Blair", online = true}}, RAID_START, true)
    Store.on_loot_opened(st, "Boss", {
        {item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "b:1"},
    }, RAID_START + 10)
    assert(Store.on_remote_claim(st, {batch_id = "b", slot_key = "b:1", choice = "main"}, "Blair-Forever", RAID_START + 11))
    equal(Store.receipt(st, "Blair-Forever").choices, "m")
end)

test("change of choice overwrites single entry, late L after C dropped, spoofed/alt sender refused", function()
    local data = sample_data({})
    data.awards = {}
    local st = deciding_store(data, {"Alex", "Blair", "Casey", "AltAlex"})

    Store.on_loot_opened(st, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "b:1" },
    }, RAID_START + 10)

    -- Spoofed / outside-raid sender refused.
    local ok_outsider, err_outsider = remote_claim(st, "RandomStranger", "b", "b:1", "main", "", RAID_START + 11)
    equal(ok_outsider, false)
    equal(err_outsider, "sender_not_eligible")

    -- Alt in raid roster refused as non-main.
    local ok_alt, err_alt = remote_claim(st, "AltAlex", "b", "b:1", "main", "", RAID_START + 12)
    equal(ok_alt, false)
    equal(err_alt, "sender_not_eligible")

    -- Blair clicks Need, then changes to Offspec, then changes to Pass (single entry kept).
    assert(Store.on_remote_claim(st, { kind = "claim", batch_id = "b", slot_key = "b:1", choice = "main", reason = "" }, "Blair-Forever", RAID_START + 13))
    assert(Store.on_remote_claim(st, { kind = "claim", batch_id = "b", slot_key = "b:1", choice = "offspec", reason = "" }, "Blair", RAID_START + 14))
    assert(Store.on_remote_claim(st, { kind = "claim", batch_id = "b", slot_key = "b:1", choice = "pass", reason = "" }, "Blair", RAID_START + 15))
    assert(Store.set_lm_claim(st, "b:1", "offspec", "", RAID_START + 16))

    local closed = assert(Store.close_claim_window(st, "manual", RAID_START + 20))
    equal(#closed.claims_events[1].entries, 3) -- Alex (lm_self), Blair (single latest), Casey (timeout)
    equal(st.night_by_slot["b:1"].winner, "Alex") -- Blair changed to pass

    -- Late L after C is dropped.
    local ok_late, err_late = remote_claim(st, "Blair", "b", "b:1", "main", "", RAID_START + 25)
    equal(ok_late, false)
    equal(err_late, "window_closed")
end)

test("early close via P presence, never closes early when an online main lacks addon", function()
    local data = sample_data({})
    data.awards = {}
    local st = deciding_store(data, {"Alex", "Blair", "Casey"})

    -- Only Blair has sent P; Casey has no addon yet.
    Store.on_remote_presence(st, { addon_version = "0.5.0", has_data = false }, "Blair", RAID_START + 1)
    Store.on_loot_opened(st, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "ec:1" },
    }, RAID_START + 10)

    local sum1 = Store.claim_window_summary(st, RAID_START + 11)
    equal(sum1.waiting_for, 2) -- Alex + Blair (Casey has no addon -> not in waiting_for)
    equal(sum1.without_addon_count, 1)
    equal(sum1.without_addon[1].name, "Casey")

    -- Alex and Blair answer: window MUST NOT close early because online Casey lacks addon.
    local _, c1 = Store.set_lm_claim(st, "ec:1", "main", "", RAID_START + 12)
    equal(c1, nil)
    local _, c2 = Store.on_remote_claim(st, { kind = "claim", batch_id = "ec", slot_key = "ec:1", choice = "pass", reason = "" }, "Blair", RAID_START + 13)
    equal(c2, nil)
    equal(st.claim_window.status, "open")

    -- Casey installs/sends P and answers -> now all online mains have addon and answered -> closes immediately!
    Store.on_remote_presence(st, { addon_version = "0.5.0", has_data = false }, "Casey", RAID_START + 14)
    local _, c3 = Store.on_remote_claim(st, { kind = "claim", batch_id = "ec", slot_key = "ec:1", choice = "pass", reason = "" }, "Casey", RAID_START + 15)
    assert(c3 ~= nil, "expected immediate early close")
    equal(c3.closed_by, "all_answered")
    equal(st.claim_window.status, "closed")
    equal(st.night_by_slot["ec:1"].winner, "Alex")
end)

test("Contract (f): offline player can win, lm_proxy works for disconnected player, and offline not in Waiting for N", function()
    local data = sample_data({})
    data.awards = {}
    local st = deciding_store(data, {"Alex", "Blair", "Casey"}, "Casey")

    Store.on_remote_presence(st, { addon_version = "0.5.0", has_data = false }, "Blair", RAID_START + 1)
    Store.on_loot_opened(st, "Ragnaros", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "off:1" },
    }, RAID_START + 10)

    -- Waiting for N counts ONLY online members with addon (Alex and Blair = 2, NOT offline Casey).
    local sum = Store.claim_window_summary(st, RAID_START + 11)
    equal(sum.waiting_for, 2)
    equal(sum.without_addon_count, 0) -- Casey is offline so not in online without_addon
    equal(#sum.proxy_candidates, 1) -- Casey IS available as a proxy candidate!
    equal(sum.proxy_candidates[1].name, "Casey")
    equal(sum.proxy_candidates[1].online, false)

    -- Blair claims main before disconnecting.
    assert(Store.on_remote_claim(st, { kind = "claim", batch_id = "off", slot_key = "off:1", choice = "main", reason = "" }, "Blair", RAID_START + 12))
    -- Blair disconnects mid-window!
    Store.on_roster_update(st, {
        { name = "Alex", online = true },
        { name = "Blair", online = false },
        { name = "Casey", online = false },
    }, RAID_START + 13, true)

    -- Alex passes -> all online members with addon answered -> closes early!
    local _, close_res = Store.set_lm_claim(st, "off:1", "pass", "", RAID_START + 14)
    assert(close_res ~= nil)
    equal(close_res.closed_by, "all_answered")
    -- Blair's claim before disconnect COUNTS and Blair wins even though offline!
    local rec = st.night_by_slot["off:1"]
    equal(rec.winner, "Blair")
    equal(rec.winner_online, false)
    equal(rec.status, "give_to")

    -- Roster update while Blair stays offline does NOT reassign away from Blair.
    local _, recomputed = Store.on_roster_update(st, {
        { name = "Alex", online = true },
        { name = "Blair", online = false },
        { name = "Casey", online = false },
    }, RAID_START + 20, true)
    equal(#recomputed, 0)
    equal(rec.winner, "Blair")

    -- Rule 13: post-close lm_proxy is refused so claims stay blind.
    local proxy_res, proxy_err = Store.set_proxy_claim(st, "off:1", "Casey", "main", RAID_START + 22)
    equal(proxy_res, nil)
    equal(proxy_err, "window_closed")
    equal(rec.winner, "Blair")
    equal(rec.contested, false)

    -- Blair reconnects -> winner_online becomes true without losing the award.
    Store.on_roster_update(st, {
        { name = "Alex", online = true },
        { name = "Blair", online = true },
        { name = "Casey", online = false },
    }, RAID_START + 30, true)
    equal(rec.winner, "Blair")
    equal(rec.winner_online, true)
end)

test("given updates local ledger/revision, pass toggle writes frozen new award, wrong recipient does not debit", function()
    local st = assert(Store.init(nil, sample_data({})))
    Store.set_role(st, "deciding", "Alex", true)
    Store.on_roster_update(st, { { name = "Alex", online = true }, { name = "Blair", online = true } }, RAID_START, true)
    equal(st.local_ledger_revision, 57)

    Store.on_loot_opened(st, "Boss 1", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "b1:1" },
    }, RAID_START + 10)
    local c1 = submit_claims_and_close(st, "b1", {
        { slot_key = "b1:1", lm = true, claim = "main" },
        { slot_key = "b1:1", name = "Blair", claim = "main" },
    }, RAID_START + 12)
    equal(c1.awards_to_send[1].winner, "Alex")
    equal(c1.awards_to_send[1].season_id, 3)
    equal(c1.awards_to_send[1].ledger_revision, 57)

    local g1 = Store.on_item_given(st, { item_id = 17063, name = "Band of Accuria", to = "Alex", how = "master_loot" }, RAID_START + 15)
    equal(g1.event.slot_key, "b1:1")
    equal(g1.matched_award.status, "given")
    equal(Rule.credit_text(st.confirmed_ledgers.prized.by_key.alex.credit), "-1/2")
    equal(Rule.credit_text(st.confirmed_ledgers.prized.by_key.blair.credit), "+1/2")
    equal(st.confirmed_ledgers.prized.by_key.alex.turn, 4)
    equal(st.local_ledger_revision, 59)
    local ledger = dofile("addon/TigerQuartermaster/Ledger.lua")
    local base = ledger.load({schema = 1, season = {name = "Sample"}, ledgers = st.data.ledgers})
    local live = ledger.live(base, st.night_awards)
    for _, row in ipairs(live.ledgers.prized.rows) do
        local officer = st.confirmed_ledgers.prized.by_key[row.name:lower()]
        equal(Rule.compare_credit(Rule.parse_credit(row.credit), officer.credit), 0)
        for _, other in ipairs(live.ledgers.prized.rows) do
            equal(row.turn < other.turn, officer.turn < st.confirmed_ledgers.prized.by_key[other.name:lower()].turn)
        end
    end

    -- Boss 2 drops Striker's Mark: Blair leads (+1/2 vs -1/2).
    Store.on_loot_opened(st, "Boss 2", {
        { item_id = 17069, name = "Striker's Mark", quality = 4, slot_key = "b2:1" },
    }, RAID_START + 20)
    local c2 = submit_claims_and_close(st, "b2", {
        { slot_key = "b2:1", lm = true, claim = "main" },
        { slot_key = "b2:1", name = "Blair", claim = "main" },
    }, RAID_START + 21)
    local first_b2 = c2.awards_to_send[1]
    equal(first_b2.winner, "Blair")
    equal(first_b2.ledger_revision, 57)

    -- Pass toggle appends a new revised claims event and a new frozen award event with higher seqs.
    local before = #st.db.outbox
    local pass_awards = assert(Store.toggle_pass(st, "b2:1", "Blair", RAID_START + 24, "already-owned"))
    equal(#st.db.outbox, before + 2)
    equal(st.db.outbox[before + 1].kind, "claims")
    equal(st.db.outbox[before + 1].revision, 2)
    equal(st.db.outbox[before + 2].kind, "award")
    equal(first_b2.winner, "Blair")
    equal(pass_awards[1].winner, "Alex")
    assert(st.db.outbox[before + 1].seq < pass_awards[1].seq)
    assert(pass_awards[1].seq > first_b2.seq)

    local unpass = assert(Store.toggle_pass(st, "b2:1", "Blair", RAID_START + 25))
    equal(unpass[1].winner, "Blair")

    -- Wrong recipient -> warning state, no ledger change.
    local g2 = Store.on_item_given(st, { item_id = 17069, name = "Striker's Mark", to = "Casey", how = "trade" }, RAID_START + 28)
    equal(g2.matched_award.status, "wrong_recipient")
    equal(st.local_ledger_revision, 59)
end)

test("stand-in follows via TigerQM A/G messages and takes over with current ledger and revision", function()
    local lm = assert(Store.init(nil, sample_data({}), { seed_time = 11 }))
    Store.set_role(lm, "deciding", "Alex", true)
    Store.on_roster_update(lm, { { name = "Alex", online = true }, { name = "Blair", online = true } }, RAID_START, true)

    local standin = assert(Store.init(nil, sample_data({}), { seed_time = 22 }))
    Store.set_role(standin, "following", "Alex", true)
    Store.on_roster_update(standin, { { name = "Alex", online = true }, { name = "Blair", online = true } }, RAID_START, true)
    local rx = SyncBus.new_receiver()

    Store.on_loot_opened(lm, "Boss 1", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "b1:1" },
    }, RAID_START + 10)
    local c1 = submit_claims_and_close(lm, "b1", {
        { slot_key = "b1:1", lm = true, claim = "main" },
        { slot_key = "b1:1", name = "Blair", claim = "main" },
    }, RAID_START + 12)
    assert(Store.on_remote_award(standin, from_alex(rx, SyncBus.encode_award(c1.awards_to_send[1], "m1")), "Alex"))
    equal(standin.night_by_slot["b1:1"].winner, "Alex")

    local g1 = Store.on_item_given(lm, { item_id = 17063, name = "Band of Accuria", to = "Alex", how = "master_loot" }, RAID_START + 15)
    assert(Store.on_remote_given(standin, from_alex(rx, SyncBus.encode_given(g1.event, "m2")), "Alex"))
    equal(standin.night_by_slot["b1:1"].status, "given")
    equal(Rule.credit_text(standin.confirmed_ledgers.prized.by_key.blair.credit), "+1/2")
    equal(standin.local_ledger_revision, 59)

    Store.set_role(standin, "deciding", "Blair", true)
    Store.on_loot_opened(standin, "Boss 2", {
        { item_id = 17069, name = "Striker's Mark", quality = 4, slot_key = "b2:1" },
    }, RAID_START + 50)
    local c2 = submit_claims_and_close(standin, "b2", {
        { slot_key = "b2:1", lm = true, claim = "main" },
        { slot_key = "b2:1", name = "Alex", claim = "main" },
    }, RAID_START + 52)
    equal(c2.awards_to_send[1].winner, "Blair")
    equal(c2.awards_to_send[1].order, 3)
end)

test("two-copies rule: single-slot copy 2 excludes winner, multi_slot copy 2 keeps main+main", function()
    local data = sample_data({})
    data.awards = {}
    data.prized = {}
    local st = assert(Store.init(nil, data))
    Store.set_role(st, "deciding", "Alex", true)
    Store.on_roster_update(st, { { name = "Alex", online = true }, { name = "Blair", online = true } }, RAID_START, true)

    -- Single-slot item drops twice in one boss batch.
    Store.on_loot_opened(st, "Boss 1", {
        { item_id = 19137, name = "Onslaught Girdle", quality = 4, slot_key = "boss1:1", multi_slot = false },
        { item_id = 19137, name = "Onslaught Girdle", quality = 4, slot_key = "boss1:2", multi_slot = false },
    }, RAID_START + 10)
    submit_claims_and_close(st, "boss1", {
        { slot_key = "boss1:1", lm = true, claim = "main" },
        { slot_key = "boss1:1", name = "Blair", claim = "main" },
        { slot_key = "boss1:2", lm = true, claim = "main" },
        { slot_key = "boss1:2", name = "Blair", claim = "main" },
    }, RAID_START + 12)

    local first = st.night_by_slot["boss1:1"].order == 1 and st.night_by_slot["boss1:1"] or st.night_by_slot["boss1:2"]
    local second = first.slot_key == "boss1:1" and st.night_by_slot["boss1:2"] or st.night_by_slot["boss1:1"]
    equal(first.winner, "Alex")
    equal(second.status, "waiting")

    -- Deliver copy 1 to Alex -> copy 2 excludes Alex with already won copy in batch -> Blair wins uncontested!
    assert(Store.on_item_given(st, {
        item_id = 19137, name = "Onslaught Girdle", to = "Alex", how = "master_loot", slot_key = first.slot_key,
    }, RAID_START + 15))
    equal(second.winner, "Blair")
    equal(second.contested, false)
    equal(index_by_name(second.claimants).Alex.reason, Rule.ALREADY_WON_REASON)

    -- Multi-slot item (ring/1H weapon) drops twice in one boss batch: Alex wins both copies when claiming main on both!
    local st2 = assert(Store.init(nil, data))
    Store.set_role(st2, "deciding", "Alex", true)
    Store.on_roster_update(st2, { { name = "Alex", online = true } }, RAID_START, true)
    Store.on_loot_opened(st2, "Boss 2", {
        { item_id = 20001, name = "Dagger of Speed", quality = 4, slot_key = "twins:1", multi_slot = true },
        { item_id = 20001, name = "Dagger of Speed", quality = 4, slot_key = "twins:2", multi_slot = true },
    }, RAID_START + 20)
    submit_claims_and_close(st2, "twins", {
        { slot_key = "twins:1", lm = true, claim = "main" },
        { slot_key = "twins:2", lm = true, claim = "main" },
    }, RAID_START + 22)
    local k1 = st2.night_by_slot["twins:1"].order == 1 and "twins:1" or "twins:2"
    local k2 = k1 == "twins:1" and "twins:2" or "twins:1"
    local g1 = Store.on_item_given(st2, { item_id = 20001, name = "Dagger of Speed", to = "Alex", how = "master_loot", slot_key = k1 }, RAID_START + 24)
    equal(g1.duplicate, false)
    equal(st2.night_by_slot[k2].winner, "Alex")
    -- Second copy delivered 1 second later must NOT be dropped as duplicate.
    local g2 = Store.on_item_given(st2, { item_id = 20001, name = "Dagger of Speed", to = "Alex", how = "master_loot", slot_key = k2 }, RAID_START + 25)
    equal(g2.duplicate, false)
    equal(st2.night_by_slot[k2].status, "given")
end)

test("Contract (c) and (d): (at, seq) replay, roster -> claims -> award order, and automatic ML-change handoff", function()
    local data = sample_data({})
    data.awards = {}
    local st = assert(Store.init(nil, data, { roster_debounce = 10 }))
    Store.set_role(st, "deciding", "Alex", true)
    Store.on_roster_update(st, { { name = "Alex", online = true } }, RAID_START)
    -- Blair joins 1 s later (debounced).
    equal(Store.on_roster_update(st, { { name = "Alex", online = true }, { name = "Blair", online = true } }, RAID_START + 1), nil)

    Store.on_loot_opened(st, "Ragnaros", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "r:1" },
    }, RAID_START + 2)
    submit_claims_and_close(st, "r", {
        { slot_key = "r:1", lm = true, claim = "main" },
        { slot_key = "r:1", name = "Blair", claim = "main" },
    }, RAID_START + 3)

    local last_roster_seq, claims_seq, award_seq = 0, 0, 0
    for _, ev in ipairs(st.db.outbox) do
        if ev.kind == "roster" then last_roster_seq = ev.seq
        elseif ev.kind == "claims" then claims_seq = ev.seq
        elseif ev.kind == "award" then award_seq = ev.seq end
    end
    assert(last_roster_seq < claims_seq and claims_seq < award_seq, "must write roster -> claims -> award in order")

    -- Contract (c): reload with out-of-order outbox array replays by (at, seq).
    local db_reordered = {
        schema = 2,
        install_id = st.db.install_id,
        next_seq = st.db.next_seq + 1,
        acked_seq = 0,
        outbox = {
            -- Given arrives later in timestamp (at = +20) even if placed first in array!
            { seq = 99, kind = "given", at = RAID_START + 20, item_id = 17063, name = "Band of Accuria", to = "Alex", how = "master_loot", slot_key = "r:1" },
            st.db.outbox[award_seq],
            st.db.outbox[claims_seq],
        },
        ui = st.db.ui,
    }
    local reloaded = assert(Store.init(db_reordered, data))
    equal(reloaded.night_by_slot["r:1"].status, "given")
    equal(Rule.credit_text(reloaded.confirmed_ledgers.prized.by_key.alex.credit), "-1/2")

    -- Contract (d): in-game ML change from Alex to officer Blair records a handoff event automatically.
    local blair = assert(Store.init(nil, data))
    local h0 = Store.sync_role(blair, raid_context("Blair", 1, "Alex", true, { alex = 2, blair = 1, casey = 0 }), RAID_START)
    equal(h0, nil)
    equal(blair.authorized_writer, "Alex")

    local auto_handoff = Store.sync_role(blair, raid_context("Blair", 1, "Blair", true, { alex = 2, blair = 1, casey = 0 }), RAID_START + 30)
    assert(auto_handoff ~= nil and auto_handoff.kind == "handoff")
    equal(auto_handoff.from, "Alex")
    equal(auto_handoff.to, "Blair")
    equal(blair.authorized_writer, "Blair")

    -- Follower accepts handoff ONLY from current writer to an officer.
    local follower = assert(Store.init(nil, data))
    Store.sync_role(follower, raid_context("Casey", 0, "Alex", true, { alex = 2, blair = 1, casey = 0 }), RAID_START)
    -- Wrong "from" rejected.
    equal(Store.on_remote_handoff(follower, { kind = "handoff", from = "Wrong", to = "Blair", at = RAID_START + 30 }, "Blair"), false)
    -- Non-officer "to" rejected.
    equal(Store.on_remote_handoff(follower, { kind = "handoff", from = "Alex", to = "Casey", at = RAID_START + 30 }, "Casey"), false)
    -- Valid officer handoff from Alex -> Blair accepted.
    equal(Store.on_remote_handoff(follower, auto_handoff, "Blair"), true)
    equal(follower.authorized_writer, "Blair")
end)

test("delayed handoff replay cannot restore a former writer across clocks or return transfers", function()
    local SyncBus = assert(dofile("addon/TigerQuartermaster/SyncBus.lua"))
    local data = {
        characters = {
            { name = "Alex", raid_rank = true },
            { name = "Blair", raid_rank = true },
            { name = "Casey", raid_rank = true },
        },
        ledgers = {},
        prized = {},
    }
    local follower = assert(Store.init(nil, data))
    Store.sync_role(follower, raid_context("Casey", 0, "Alex", true, { alex = 2, blair = 1, casey = 0 }), RAID_START)
    equal(follower.authorized_writer, "Alex")

    -- Alex -> Blair at 130, Blair -> Alex at 140, replay Alex -> Blair at 130 must be rejected.
    local h_ab_130 = { kind = "handoff", from = "Alex", to = "Blair", at = RAID_START + 130 }
    local h_ba_140 = { kind = "handoff", from = "Blair", to = "Alex", at = RAID_START + 140 }
    equal(Store.on_remote_handoff(follower, h_ab_130, "Blair"), true)
    equal(follower.authorized_writer, "Blair")
    equal(Store.on_remote_handoff(follower, h_ba_140, "Alex"), true)
    equal(follower.authorized_writer, "Alex")
    equal(Store.on_remote_handoff(follower, h_ab_130, "Blair"), false)
    equal(follower.authorized_writer, "Alex")

    -- Different client clocks: Blair's clock is ahead (200), Alex's clock is behind (150).
    local h_ab_200 = { kind = "handoff", from = "Alex", to = "Blair", at = RAID_START + 200 }
    local h_ba_150 = { kind = "handoff", from = "Blair", to = "Alex", at = RAID_START + 150 }
    equal(Store.on_remote_handoff(follower, h_ab_200, "Blair"), true)
    equal(follower.authorized_writer, "Blair")
    equal(Store.on_remote_handoff(follower, h_ba_150, "Alex"), true)
    equal(follower.authorized_writer, "Alex")
    equal(Store.on_remote_handoff(follower, h_ab_200, "Blair"), false)
    equal(follower.authorized_writer, "Alex")

    -- Legitimate second Alex -> Blair transfer with a newer timestamp is accepted.
    local h_ab_210 = { kind = "handoff", from = "Alex", to = "Blair", at = RAID_START + 210 }
    equal(Store.on_remote_handoff(follower, h_ab_210, "Blair"), true)
    equal(follower.authorized_writer, "Blair")

    -- Legitimate second transfer at the same timestamp with a new SyncBus msg_id is accepted; replaying it is rejected.
    local rx = SyncBus.new_receiver()
    local function wire_handoff(ev, msg_id)
        local chunks = SyncBus.encode_handoff(ev, msg_id)
        return assert(SyncBus.receive(rx, ev.to, chunks[1]))
    end
    local w_ba_215 = wire_handoff({ from = "Blair", to = "Alex", at = RAID_START + 215 }, "alex:3")
    equal(Store.on_remote_handoff(follower, w_ba_215, "Alex"), true)
    equal(follower.authorized_writer, "Alex")
    local w_ab_210_new = wire_handoff({ from = "Alex", to = "Blair", at = RAID_START + 210 }, "blair:2")
    equal(Store.on_remote_handoff(follower, w_ab_210_new, "Blair"), true)
    equal(follower.authorized_writer, "Blair")
    local w_ba_216 = wire_handoff({ from = "Blair", to = "Alex", at = RAID_START + 216 }, "alex:4")
    equal(Store.on_remote_handoff(follower, w_ba_216, "Alex"), true)
    equal(follower.authorized_writer, "Alex")
    equal(Store.on_remote_handoff(follower, w_ab_210_new, "Blair"), false)
    equal(follower.authorized_writer, "Alex")
end)

test("claim windows preserve per-writer close history, reset deadline across writers, and isolate unknown timestamps", function()
    local data = {
        characters = {
            { name = "Alex", raid_rank = true },
            { name = "Blair", raid_rank = true },
            { name = "Casey", raid_rank = true },
        },
        ledgers = {},
        prized = {},
    }
    local items = { { slot_key = "boss:1", item_id = 19019, name = "Thunderfury", quality = 5, prized = true } }

    -- 1. Return handoff cannot restore Alex's expired claim window after Blair opened and closed the same batch.
    local raider = assert(Store.init(nil, data))
    Store.sync_role(raider, raid_context("Casey", 0, "Alex", true, { alex = 2, blair = 1, casey = 0 }), RAID_START)
    equal(Store.on_remote_open(raider, { kind = "open", batch_id = "b1", boss = "Boss", window_sec = 30, opened_at = 100, items = items }, "Alex", 100), true)
    equal(Store.on_remote_close(raider, { kind = "close", batch_id = "b1", closed_at = 120 }, "Alex", 120), true)
    equal(Store.on_remote_handoff(raider, { kind = "handoff", from = "Alex", to = "Blair", at = 50 }, "Blair"), true)
    equal(Store.on_remote_open(raider, { kind = "open", batch_id = "b1", boss = "Boss", window_sec = 30, opened_at = 50, items = items }, "Blair", 125), true)
    equal(Store.on_remote_close(raider, { kind = "close", batch_id = "b1", closed_at = 60 }, "Blair", 126), true)
    equal(Store.on_remote_handoff(raider, { kind = "handoff", from = "Blair", to = "Alex", at = 130 }, "Alex"), true)
    local ok_expired, err_expired = Store.on_remote_open(raider, { kind = "open", batch_id = "b1", boss = "Boss", window_sec = 30, opened_at = 100, items = items }, "Alex", 131)
    equal(ok_expired, false)
    equal(err_expired, "closed")

    -- 2. New writer opening with the same timestamp does not inherit hidden state or old deadline, but preserves choices.
    local raider2 = assert(Store.init(nil, data))
    Store.sync_role(raider2, raid_context("Casey", 0, "Alex", true, { alex = 2, blair = 1, casey = 0 }), RAID_START)
    equal(Store.on_remote_open(raider2, { kind = "open", batch_id = "b2", boss = "Boss", window_sec = 30, opened_at = 100, items = items }, "Alex", 100), true)
    raider2.raider_window.choices["boss:1"] = "main"
    raider2.raider_window.hidden = true
    equal(Store.on_remote_handoff(raider2, { kind = "handoff", from = "Alex", to = "Blair", at = 129 }, "Blair"), true)
    equal(Store.on_remote_open(raider2, { kind = "open", batch_id = "b2", boss = "Boss", window_sec = 30, opened_at = 100, items = items }, "Blair", 129), true)
    equal(raider2.raider_window.writer, "blair")
    equal(raider2.raider_window.hidden, false)
    equal(raider2.raider_window.closes_at, 139)
    equal(raider2.raider_window.choices["boss:1"], "main")

    -- 3. Unknown/zero timestamps cannot replace a timestamped open or poison closed_batches with local clock.
    local raider3 = assert(Store.init(nil, data))
    Store.sync_role(raider3, raid_context("Casey", 0, "Alex", true, { alex = 2, blair = 1, casey = 0 }), RAID_START)
    equal(Store.on_remote_open(raider3, { kind = "open", batch_id = "b3", boss = "Boss", window_sec = 30, opened_at = 100, items = items }, "Alex", 100), true)
    local ok_zero_open, err_zero_open = Store.on_remote_open(raider3, { kind = "open", batch_id = "b3", boss = "Boss", window_sec = 30, opened_at = 0, items = items }, "Alex", 105)
    equal(ok_zero_open, false)
    equal(err_zero_open, "older_open")
    equal(raider3.raider_window.writer_time, 100)
    equal(Store.on_remote_close(raider3, { kind = "close", batch_id = "b3", closed_at = 0 }, "Alex", 200), true)
    equal(raider3.raider_window.status, "closed")
    equal(Store.on_remote_open(raider3, { kind = "open", batch_id = "b3", boss = "Boss", window_sec = 30, opened_at = 110, items = items }, "Alex", 205), true)
    equal(raider3.raider_window.writer_time, 110)
end)

test("the current boss list shows winners to all raiders and accepts choices only for usable items", function()
    local raider = assert(Store.init(nil, nil))
    Store.sync_role(raider, raid_context("Casey", 0, "Alex", true), RAID_START)

    local open_msg = {
        kind = "open",
        batch_id = "rag",
        boss = "Ragnaros",
        window_sec = 30,
        opened_at = RAID_START + 10,
        items = {
            { slot_key = "rag:1", item_id = 19137, name = "Onslaught Girdle", quality = 4, prized = false }, -- Plate -> unusable for Hunter
            { slot_key = "rag:2", item_id = 17069, name = "Striker's Mark", quality = 4, prized = true },   -- Bow -> usable for Hunter
        },
    }
    -- O from non-writer refused.
    local ok_bad, err_bad = Store.on_remote_open(raider, open_msg, "Blair", RAID_START + 10)
    equal(ok_bad, false)
    equal(err_bad, "unauthorized_sender")
    equal(raider.raider_window, nil)

    -- O from authorized writer Alex accepted.
    assert(Store.on_remote_open(raider, open_msg, "Alex", RAID_START + 10))
    equal(raider.raider_window.status, "waiting_info")

    -- Item info not yet cached at +10.5 s -> waits up to 1.5 s.
    local eval_wait = Store.evaluate_raider_items(raider, "HUNTER", function() return nil end, RAID_START + 10.5)
    equal(eval_wait.ready, false)
    equal(eval_wait.show_popup, false)

    -- Both items show. Only the bow accepts a choice.
    local eval_ok = Store.evaluate_raider_items(raider, "HUNTER", function(id)
        if id == 19137 then return { class_id = 4, subclass_id = 4, equip_loc = "INVTYPE_WAIST", icon = "belt" } end
        if id == 17069 then return { class_id = 2, subclass_id = 2, equip_loc = "INVTYPE_RANGED", icon = "bow" } end
        return nil
    end, RAID_START + 11)
    equal(eval_ok.ready, true)
    equal(eval_ok.show_popup, true)
    equal(#eval_ok.claims_to_send, 1)
    equal(eval_ok.claims_to_send[1].slot_key, "rag:1")
    equal(eval_ok.claims_to_send[1].choice, "pass")
    equal(eval_ok.claims_to_send[1].reason, "unusable")
    equal(#raider.raider_window.all_items, 2)
    equal(#raider.raider_window.visible_items, 1)
    equal(raider.raider_window.visible_items[1].slot_key, "rag:2")
    equal(Store.choose_raider_claim(raider, "rag:1", "main"), nil)

    -- Raider clicks Need, then changes to Offspec; Hide & Reopen work while open.
    local l1 = assert(Store.choose_raider_claim(raider, "rag:2", "main"))
    equal(l1.choice, "main")
    equal(raider.raider_window.choices["rag:2"], "main")
    local l2 = assert(Store.choose_raider_claim(raider, "rag:2", "offspec"))
    equal(l2.choice, "offspec")
    equal(raider.raider_window.choices["rag:2"], "offspec")
    equal(Store.hide_raider_window(raider), true)
    equal(raider.raider_window.hidden, true)
    equal(Store.reopen_raider_window(raider), true)
    equal(raider.raider_window.hidden, false)

    -- C from non-writer refused; C from Alex closes and locks choices.
    equal(Store.on_remote_close(raider, { kind = "close", batch_id = "rag", closed_at = RAID_START + 25 }, "Blair", RAID_START + 25), false)
    equal(raider.raider_window.status, "open")
    equal(Store.on_remote_close(raider, { kind = "close", batch_id = "rag", closed_at = RAID_START + 25 }, "Alex", RAID_START + 25), true)
    equal(raider.raider_window.status, "closed")
    equal(raider.raider_window.hidden, false)
    assert(Store.on_remote_award(raider, { batch_id = "rag", slot_key = "rag:1", winner = "Alex", revision = 2 }, "Alex"))
    equal(raider.raider_window.all_items[1].result.winner, "Alex")
    assert(Store.on_remote_award(raider, { batch_id = "rag", slot_key = "rag:1", winner = "Blair", revision = 1 }, "Alex"))
    equal(raider.raider_window.all_items[1].result.winner, "Alex")
    assert(Store.on_remote_award(raider, { batch_id = "rag", slot_key = "rag:1", winner = "Casey" }, "Alex"))
    equal(raider.raider_window.all_items[1].result.winner, "Casey", "a new decision replaces a correction")
    assert(Store.hide_raider_window(raider))
    Store.on_remote_close(raider, { batch_id = "rag", closed_at = RAID_START + 25 }, "Alex", RAID_START + 25)
    equal(raider.raider_window.hidden, true)
    equal(Store.reopen_raider_window(raider), false, "dismissed results stay closed")
    local l_after, err_after = Store.choose_raider_claim(raider, "rag:2", "pass")
    equal(l_after, nil)
    equal(err_after, "window_closed")

    -- All-unusable batch shows the list and sends unusable passes for all items.
    assert(Store.on_remote_open(raider, {
        kind = "open", batch_id = "plate", boss = "Boss", window_sec = 30, opened_at = RAID_START + 50,
        items = { { slot_key = "plate:1", item_id = 19137, name = "Onslaught Girdle", quality = 4, prized = false } },
    }, "Alex", RAID_START + 50))
    local eval_none = Store.evaluate_raider_items(raider, "MAGE", function()
        return { class_id = 4, subclass_id = 4, equip_loc = "INVTYPE_WAIST" }
    end, RAID_START + 50.5)
    equal(eval_none.ready, true)
    equal(eval_none.show_popup, true)
    equal(#eval_none.claims_to_send, 1)
    equal(raider.raider_window.status, "filtered_all")

    assert(Store.on_remote_award(raider, { batch_id = "rag", slot_key = "rag:1", winner = "Blair" }, "Alex"))
    equal(raider.raider_window.all_items[1].result, nil, "old award does not alter new list")

    -- Unknown item info after 1.5 s fails open and shows the item.
    assert(Store.on_remote_open(raider, {
        kind = "open", batch_id = "unk", boss = "Boss", window_sec = 30, opened_at = RAID_START + 90,
        items = { { slot_key = "unk:1", item_id = 99999, name = "Mystery Drop", quality = 4, prized = false } },
    }, "Alex", RAID_START + 90))
    local eval_failopen = Store.evaluate_raider_items(raider, "MAGE", function() return nil end, RAID_START + 91.6)
    equal(eval_failopen.ready, true)
    equal(eval_failopen.show_popup, true)
    equal(#raider.raider_window.visible_items, 1)
end)

test("new-version notice from P presence fires once for newer semver", function()
    local st = assert(Store.init(nil, nil, { addon_version = "0.5.0" }))
    local session = Store.new_version_session("0.5.0")
    local r1 = Store.on_remote_presence(st, { addon_version = "0.5.0", has_data = false }, "Alex", RAID_START, session)
    equal(r1.update_notice, false)
    local r2 = Store.on_remote_presence(st, { addon_version = "0.5.1", has_data = true }, "Blair", RAID_START + 1, session)
    equal(r2.update_notice, true)
    equal(session.newer_version, "0.5.1")
    -- Second newer presence does NOT repeat chat notice.
    local r3 = Store.on_remote_presence(st, { addon_version = "0.6.0", has_data = false }, "Casey", RAID_START + 2, session)
    equal(r3.update_notice, false)
    equal(session.newer_version, "0.6.0")
end)

test("note_newer_version keeps the highest newer version and prints the notice once", function()
    local session = Store.new_version_session("0.6.0")
    equal(Store.note_newer_version(session, "0.6.0"), false)
    equal(Store.note_newer_version(session, "0.5.9"), false)
    equal(Store.note_newer_version(session, "bad"), false)
    equal(Store.note_newer_version(session, nil), false)
    equal(session.newer_version, nil)
    equal(Store.note_newer_version(session, "0.6.1"), true)
    equal(session.newer_version, "0.6.1")
    equal(Store.note_newer_version(session, "0.7.0"), false, "the notice prints once")
    equal(session.newer_version, "0.7.0")
    equal(Store.note_newer_version(session, "0.6.5"), false)
    equal(session.newer_version, "0.7.0", "a lower newer version does not replace the highest")
    equal(Store.note_newer_version(session, "0.10.0"), false)
    equal(session.newer_version, "0.10.0", "0.10.0 is more than 0.9.0 and 0.7.0")
    equal(Store.note_newer_version(session, "0.9.0"), false)
    equal(session.newer_version, "0.10.0")
end)

test("note_newer_version accepts only a plain version of three numbers, so text cannot reach the notice", function()
    local session = Store.new_version_session("0.6.0")
    for _, bad in ipairs({
        "0.7.0 free text",
        "0.7.0\nfree text",
        "0.7.0-beta",
        "v0.7.0",
        " 0.7.0",
        "0.7.0 ",
        "0.7",
        "12345.0.0",
        "0.12345.0",
        "0.0.12345",
        "|cffff0000red|r",
        "",
        {},
        42,
    }) do
        equal(Store.note_newer_version(session, bad), false, "a bad version is nothing: " .. tostring(bad))
    end
    equal(session.newer_version, nil)
    equal(session.notice_shown, false, "a bad version does not use up the notice")
    equal(Store.note_newer_version(session, "0.7.0"), true)
    equal(session.newer_version, "0.7.0")
end)

test("a presence with free text after the version is recorded but gives no notice and no newer version", function()
    local st = assert(Store.init(nil, nil, { addon_version = "0.5.0" }))
    local session = Store.new_version_session("0.5.0")
    local res = Store.on_remote_presence(st, { addon_version = "0.9.0 click tigerteam.example", has_data = true }, "Blair", RAID_START, session)
    assert(res, "the presence is still handled")
    equal(res.update_notice, false)
    equal(session.newer_version, nil)
    assert(st.addon_presence["blair"], "the presence is still recorded")
    equal(st.addon_presence["blair"].version, "", "the text is not kept")
    local none = Store.on_remote_presence(st, { has_data = false }, "Casey", RAID_START + 1, session)
    assert(none, "a presence with no version is still handled")
    equal(none.update_notice, false)
end)

test("on_version_message asks for a reply once per sender to an older hello, and only a sent reply uses it up", function()
    local session = Store.new_version_session("0.6.0")
    local same = Store.on_version_message(session, "0.6.0", "Alex-Forever", true)
    equal(same.reply, false, "the same version needs no reply")
    local first = Store.on_version_message(session, "0.5.0", "Alex-Forever", true)
    equal(first.reply, true)
    equal(first.update_notice, false)
    local failed = Store.on_version_message(session, "0.5.0", "Alex-Forever", true)
    equal(failed.reply, true, "a reply that was not sent is asked for again")
    Store.mark_version_replied(session, "Alex-Forever")
    local again = Store.on_version_message(session, "0.4.0", "alex", true)
    equal(again.reply, false, "one reply per sender per session")
    local other = Store.on_version_message(session, "0.5.0", "Blair", true)
    equal(other.reply, true)
    local from_reply = Store.on_version_message(session, "0.5.0", "Casey", false)
    equal(from_reply.reply, false, "a reply never starts another reply")
    local newer = Store.on_version_message(session, "0.7.0", "Dana", true)
    equal(newer.reply, false, "a newer hello needs no reply")
    equal(newer.update_notice, true)
    equal(session.newer_version, "0.7.0")
    local bad = Store.on_version_message(session, "bad", "Erin", true)
    equal(bad.reply, false)
    equal(bad.update_notice, false)
    local text = Store.on_version_message(session, "0.5.0 free text", "Fay", true)
    equal(text.reply, false, "a version with text gets no reply")
end)

test("presence and version messages share one notice and one newer_version", function()
    local st = assert(Store.init(nil, nil, { addon_version = "0.6.0" }))
    local session = Store.new_version_session("0.6.0")
    local v = Store.on_version_message(session, "0.6.1", "Alex", true)
    equal(v.update_notice, true)
    local p = Store.on_remote_presence(st, { addon_version = "0.6.2", has_data = false }, "Blair", RAID_START, session)
    equal(p.update_notice, false, "the presence path does not print the notice a second time")
    equal(session.newer_version, "0.6.2")
end)

test("missing/wrong-schema/invalid Data.lua blocks awards on deciding ML while recording events", function()
    local st_missing = assert(Store.init(nil, nil))
    equal(st_missing.sync_status, "not_synced")
    Store.set_role(st_missing, "deciding", "Alex", true)
    local ev = Store.on_roster_update(st_missing, { { name = "Alex", online = true } }, RAID_START, true)
    assert(ev and ev.kind == "roster")

    local st_bad = assert(Store.init(nil, { schema = 99 }))
    equal(st_bad.sync_status, "schema_mismatch")
    Store.set_role(st_bad, "deciding", "Alex", true)
    local r = Store.on_loot_opened(st_bad, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "x:1" },
    }, RAID_START + 10)
    equal(r.new_count, 1)
    equal(r.loot_event.kind, "loot_seen")
    equal(r.open_msg, nil)

    local bad = sample_data({})
    bad.ledgers.prized[1].credit = "1/0"
    local st_invalid = assert(Store.init(nil, bad))
    equal(st_invalid.sync_status, "invalid_data")
    equal(st_invalid.data_invalid, true)
    Store.set_role(st_invalid, "deciding", "Alex", true)
    local r_inv = Store.on_loot_opened(st_invalid, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "bad:1" },
    }, RAID_START + 10)
    equal(r_inv.open_msg, nil)
    equal(#r_inv.awards_to_send, 0)

    local bad_db, err = Store.init({ schema = 99 }, nil)
    equal(bad_db, nil)
    equal(err, "invalid_saved_db")
end)

test("Demo.build (schema 2 LM demo) and Demo.build_raider (raider claim popup demo)", function()
    local demo = Demo.build(RAID_START + 100)
    equal(demo.data.schema, 2)
    equal(demo.data.plans, nil)
    local st = assert(Store.init(nil, demo.data))
    Store.set_role(st, "demo", "Alder Stone", true)
    Store.on_roster_update(st, demo.roster, RAID_START + 100, true)
    for _, p in ipairs(demo.simulated_presence) do
        Store.on_remote_presence(st, { addon_version = p.addon_version, has_data = p.has_data }, p.sender, RAID_START + 100)
    end
    local r = Store.on_loot_opened(st, demo.boss, demo.items, RAID_START + 105)
    equal(r.new_count, 3)
    local sum = Store.claim_window_summary(st, RAID_START + 106)
    equal(sum.without_addon_count, 1) -- Drew Vale has no addon in demo

    -- Apply simulated raider claims and LM self claim, then close.
    for _, sc in ipairs(demo.simulated_claims) do
        assert(Store.on_remote_claim(st, {
            kind = "claim", batch_id = r.open_msg.batch_id, slot_key = sc.slot_key,
            choice = sc.choice, reason = sc.reason or "",
        }, sc.sender, RAID_START + 105 + sc.delay))
    end
    assert(Store.set_lm_claim(st, "demo-ragnaros:1", "main", "", RAID_START + 108))
    local closed = assert(Store.close_claim_window(st, "manual", RAID_START + 115))
    equal(#closed.claims_events, 3)
    equal(st.night_by_slot["demo-ragnaros:1"].winner, "Blair Oak")

    local rdemo = Demo.build_raider(RAID_START + 200, "HUNTER")
    equal(rdemo.open_msg.kind, "open")
    equal(#rdemo.open_msg.items, 3)
end)

test("Rule 13: proxy claims work only inside 30 s window and are refused after close", function()
    equal(Store.post_close_proxy_candidates, nil, "post_close_proxy_candidates must be removed")
    local st = assert(Store.init(nil, sample_data({})))
    Store.set_role(st, "deciding", "Alex", true)
    Store.on_roster_update(st, {
        { name = "Alex", online = true },
        { name = "Blair", online = true },
        { name = "Casey", online = false },
    }, RAID_START, true)

    Store.on_loot_opened(st, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "r13:1" },
    }, RAID_START + 10)

    -- Proxy claim inside the 30 s window works for both no-addon Blair and offline Casey.
    local r1 = assert(Store.set_proxy_claim(st, "r13:1", "Blair", "main", RAID_START + 12))
    equal(r1.mode, "collecting")
    local r2 = assert(Store.set_proxy_claim(st, "r13:1", "Casey", "offspec", RAID_START + 13))
    equal(r2.mode, "collecting")

    Store.close_claim_window(st, "manual", RAID_START + 20)
    equal(st.night_by_slot["r13:1"].winner, "Blair")

    -- After close, proxy claim is refused so claims stay blind.
    local r3, err3 = Store.set_proxy_claim(st, "r13:1", "Casey", "main", RAID_START + 22)
    equal(r3, nil)
    equal(err3, "window_closed")
    equal(st.night_by_slot["r13:1"].winner, "Blair")
end)

test("Rule 13: proxy claim never replaces an addon claim and stays inside 30 s window", function()
    local st = deciding_store(sample_data({}), {"Alex", "Blair", "Casey"})

    local r = Store.on_loot_opened(st, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "r13p:1" },
    }, RAID_START + 10)

    -- Blair sends a real addon Need claim; Casey has no addon.
    assert(remote_claim(st, "Blair", r.open_msg.batch_id, "r13p:1", "main", "", RAID_START + 12))

    -- Loot master proxy cannot overwrite Blair's addon claim.
    local bad_proxy, bad_err = Store.set_proxy_claim(st, "r13p:1", "Blair", "offspec", RAID_START + 15)
    equal(bad_proxy, nil)
    equal(bad_err, "addon_claim_exists")

    -- Even if Blair disconnects after clicking, proxy still cannot replace Blair's addon claim.
    Store.on_roster_update(st, {
        { name = "Alex", online = true },
        { name = "Blair", online = false },
        { name = "Casey", online = true },
    }, RAID_START + 16, true)
    local bad_offline_proxy, bad_offline_err = Store.set_proxy_claim(st, "r13p:1", "Blair", "pass", RAID_START + 17)
    equal(bad_offline_proxy, nil)
    equal(bad_offline_err, "addon_claim_exists")

    -- Proxy works for Casey (no addon) inside the 30 s window, and can update that proxy choice before close.
    local ok_p1 = assert(Store.set_proxy_claim(st, "r13p:1", "Casey", "offspec", RAID_START + 18))
    equal(ok_p1.mode, "collecting")
    local ok_p2 = assert(Store.set_proxy_claim(st, "r13p:1", "Casey", "main", RAID_START + 19))
    equal(ok_p2.mode, "collecting")

    -- Proxy at or after closes_at (RAID_START + 40) is refused even before tick closes the window.
    local late_p, late_err = Store.set_proxy_claim(st, "r13p:1", "Casey", "pass", RAID_START + 40)
    equal(late_p, nil)
    equal(late_err, "window_closed")

    -- Close window: Blair's Need and Casey's proxy Need both count (contested).
    Store.close_claim_window(st, "timer", RAID_START + 40)
    local rec = st.night_by_slot["r13p:1"]
    equal(rec.winner, "Blair")
    equal(rec.contested, true)
end)

test("Rule 14: after close only factual pass before delivery is allowed; Need cannot change to Offspec", function()
    local st = deciding_store(sample_data({}), {"Alex", "Blair"})

    local r = Store.on_loot_opened(st, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "r14:1" },
    }, RAID_START + 10)
    submit_claims_and_close(st, r.open_msg.batch_id, {
        { slot_key = "r14:1", name = "Alex", claim = "main", lm = true, at = RAID_START + 11 },
        { slot_key = "r14:1", name = "Blair", claim = "main", at = RAID_START + 12 },
    }, RAID_START + 15)
    equal(st.night_by_slot["r14:1"].winner, "Alex")

    -- Post-close attempt to change Need to Offspec via L, LM self claim, or proxy is refused.
    local ok_l, err_l = remote_claim(st, "Alex", r.open_msg.batch_id, "r14:1", "offspec", "", RAID_START + 16)
    equal(ok_l, false)
    equal(err_l, "window_closed")
    local ok_lm, err_lm = Store.set_lm_claim(st, "r14:1", "offspec", "", RAID_START + 16)
    equal(ok_lm, false)
    equal(err_lm, "window_closed")
    local ok_p, err_p = Store.set_proxy_claim(st, "r14:1", "Alex", "offspec", RAID_START + 16)
    equal(ok_p, nil)
    equal(err_p, "window_closed")

    -- Factual pass before delivery IS allowed and advances winner to Blair.
    local pass_awards = assert(Store.toggle_pass(st, "r14:1", "Alex", RAID_START + 18, "breaks-set-bonus"))
    equal(#pass_awards, 1)
    equal(st.night_by_slot["r14:1"].winner, "Blair")

    -- Rules 14, 21, and 24: outbox keeps original claims record and appends a numbered revision with the reason.
    local claims_evs = events_of(st, "claims", "r14:1")
    equal(#claims_evs, 2, "original and revised claims records must both stay in outbox")
    equal(claims_evs[1].revision, 1)
    equal(claims_evs[2].revision, 2)
    assert(claims_evs[1].seq < claims_evs[2].seq)
    assert(claims_evs[2].seq < pass_awards[1].seq)
    local orig_alex = index_by_name(claims_evs[1].entries).Alex
    local rev_alex = index_by_name(claims_evs[2].entries).Alex
    equal(orig_alex.claim, "main", "original claims record must not mutate")
    equal(rev_alex.claim, "pass")
    equal(rev_alex.source, "lm_self")
    equal(rev_alex.reason, "breaks-set-bonus")
    equal(rev_alex.at, RAID_START + 18)

    -- Passing a member who never claimed is refused.
    local bad_pass, bad_pass_err = Store.toggle_pass(st, "r14:1", "Casey", RAID_START + 19, "already-owned")
    equal(bad_pass, nil)
    equal(bad_pass_err, "not_a_claimant")

    -- Once delivered, even toggle_pass is refused.
    Store.on_item_given(st, { item_id = 17063, name = "Band of Accuria", to = "Blair", how = "master_loot", slot_key = "r14:1" }, RAID_START + 20)
    local after_deliv, err_deliv = Store.toggle_pass(st, "r14:1", "Alex", RAID_START + 21, "already-owned")
    equal(after_deliv, nil)
    equal(err_deliv, "award_already_delivered")
end)

test("Rule 14: Pass cannot change to Need after the claim window closes", function()
    local st = deciding_store(sample_data({}), {"Alex", "Blair", "Casey"})

    local r = Store.on_loot_opened(st, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "r14p:1" },
    }, RAID_START + 10)
    -- Alex chooses Pass, Blair chooses Need, and Casey times out as Pass.
    submit_claims_and_close(st, r.open_msg.batch_id, {
        { slot_key = "r14p:1", name = "Alex", claim = "pass", lm = true, at = RAID_START + 11 },
        { slot_key = "r14p:1", name = "Blair", claim = "main", at = RAID_START + 12 },
    }, RAID_START + 40)

    local rec = st.night_by_slot["r14p:1"]
    equal(rec.winner, "Blair")
    equal(rec.contested, false)
    local outbox_after_close = #st.db.outbox

    -- Explicit Pass (Alex) cannot change to Need after close through any store entry point.
    local ok_lm, err_lm = Store.set_lm_claim(st, "r14p:1", "main", "", RAID_START + 41)
    equal(ok_lm, false)
    equal(err_lm, "window_closed")
    local ok_l, err_l = remote_claim(st, "Alex", r.open_msg.batch_id, "r14p:1", "main", "", RAID_START + 41)
    equal(ok_l, false)
    equal(err_l, "window_closed")
    local ok_p, err_p = Store.set_proxy_claim(st, "r14p:1", "Alex", "main", RAID_START + 41)
    equal(ok_p, nil)
    equal(err_p, "window_closed")
    local ok_tp, err_tp = Store.toggle_pass(st, "r14p:1", "Alex", RAID_START + 41, "already-owned")
    equal(ok_tp, nil)
    equal(err_tp, "not_a_claimant")

    -- Timeout Pass (Casey) also cannot change to Need after close.
    local ok_cl, err_cl = remote_claim(st, "Casey", r.open_msg.batch_id, "r14p:1", "main", "", RAID_START + 42)
    equal(ok_cl, false)
    equal(err_cl, "window_closed")
    local ok_cp, err_cp = Store.set_proxy_claim(st, "r14p:1", "Casey", "main", RAID_START + 42)
    equal(ok_cp, nil)
    equal(err_cp, "window_closed")
    local ok_ctp, err_ctp = Store.toggle_pass(st, "r14p:1", "Casey", RAID_START + 42, "already-owned")
    equal(ok_ctp, nil)
    equal(err_ctp, "not_a_claimant")

    -- Award and outbox stay unchanged.
    equal(st.night_by_slot["r14p:1"].winner, "Blair")
    equal(st.night_by_slot["r14p:1"].contested, false)
    equal(#st.db.outbox, outbox_after_close)
end)

test("Rule 2: Store multi_slot drops copy-2 Offspec after win and copy 3 excludes two winners", function()
    local st = deciding_store(sample_data({}), {"Alex", "Blair", "Casey"})

    -- 3 copies of multi_slot ring in one batch:
    -- Copy 1: Alex + Blair + Casey Need -> Alex wins (turn 1).
    -- Copy 2: Alex Offspec (dropped!) + Blair Need -> Blair wins uncontested!
    -- Copy 3: Alex Need + Blair Need + Casey Need -> Alex & Blair excluded, Casey wins!
    local r = Store.on_loot_opened(st, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "r2:1", multi_slot = true },
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "r2:2", multi_slot = true },
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "r2:3", multi_slot = true },
    }, RAID_START + 10)
    local ordered = { st.active_batch[1].slot_key, st.active_batch[2].slot_key, st.active_batch[3].slot_key }
    submit_claims_and_close(st, r.open_msg.batch_id, {
        { slot_key = ordered[1], name = "Alex", claim = "main", lm = true, at = RAID_START + 11 },
        { slot_key = ordered[1], name = "Blair", claim = "main", at = RAID_START + 11 },
        { slot_key = ordered[1], name = "Casey", claim = "main", at = RAID_START + 11 },
        { slot_key = ordered[2], name = "Alex", claim = "offspec", lm = true, at = RAID_START + 12 },
        { slot_key = ordered[2], name = "Blair", claim = "main", at = RAID_START + 12 },
        { slot_key = ordered[3], name = "Alex", claim = "main", lm = true, at = RAID_START + 13 },
        { slot_key = ordered[3], name = "Blair", claim = "main", at = RAID_START + 13 },
        { slot_key = ordered[3], name = "Casey", claim = "main", at = RAID_START + 13 },
    }, RAID_START + 15)

    equal(st.night_by_slot[ordered[1]].winner, "Alex")
    equal(st.night_by_slot[ordered[2]].status, "waiting")
    equal(st.night_by_slot[ordered[3]].status, "waiting")

    -- Deliver copy 1 to Alex -> copy 2 activates; Alex's Offspec is dropped with ALREADY_WON_REASON.
    Store.on_item_given(st, { item_id = 17063, name = "Band of Accuria", to = "Alex", how = "master_loot", slot_key = ordered[1] }, RAID_START + 20)
    local rec2 = st.night_by_slot[ordered[2]]
    equal(rec2.winner, "Blair")
    equal(rec2.contested, false)
    local by2 = index_by_name(rec2.claimants)
    equal(by2.Alex.reason, Rule.ALREADY_WON_REASON)

    -- Deliver copy 2 to Blair -> copy 3 activates; BOTH Alex and Blair are excluded, Casey wins.
    Store.on_item_given(st, { item_id = 17063, name = "Band of Accuria", to = "Blair", how = "master_loot", slot_key = ordered[2] }, RAID_START + 25)
    local rec3 = st.night_by_slot[ordered[3]]
    equal(rec3.winner, "Casey")
    equal(rec3.contested, false)
    local by3 = index_by_name(rec3.claimants)
    equal(by3.Alex.reason, Rule.ALREADY_WON_REASON)
    equal(by3.Blair.reason, Rule.ALREADY_WON_REASON)
end)

test("Rule 3: winner who leaves raid group before delivery replays to next claimant with zero credit change", function()
    local st = deciding_store(sample_data({}), {"Alex", "Blair", "Casey"})

    local r = Store.on_loot_opened(st, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "r3:1" },
    }, RAID_START + 10)
    submit_claims_and_close(st, r.open_msg.batch_id, {
        { slot_key = "r3:1", name = "Blair", claim = "main", at = RAID_START + 11 },
        { slot_key = "r3:1", name = "Casey", claim = "main", at = RAID_START + 12 },
    }, RAID_START + 15)
    equal(st.night_by_slot["r3:1"].winner, "Blair")
    equal(st.night_by_slot["r3:1"].contested, true)

    -- Blair leaves the raid group before delivery -> replays to Casey uncontested, zero credit change for Blair.
    local _, recomputed = Store.on_roster_update(st, {
        { name = "Alex", online = true },
        { name = "Casey", online = true },
    }, RAID_START + 20, true)
    equal(#recomputed, 1)
    local rec = st.night_by_slot["r3:1"]
    equal(rec.winner, "Casey")
    equal(rec.contested, false)
    local by_name = index_by_name(rec.claimants)
    equal(by_name.Blair.included, false)
    equal(by_name.Blair.reason, Rule.LEFT_GROUP_REASON)

    -- Deliver to Casey -> Blair's prized credit stays 0.
    Store.on_item_given(st, { item_id = 17063, name = "Band of Accuria", to = "Casey", how = "master_loot", slot_key = "r3:1" }, RAID_START + 25)
    equal(Rule.credit_text(st.confirmed_ledgers.prized.by_key.blair.credit), "0")
    equal(Rule.credit_text(st.confirmed_ledgers.prized.by_key.casey.credit), "0")
end)

test("Rule 4: offline winner waits while in raid; reassign_offline_winner and end_raid_reassign_offline replay without them", function()
    local st = deciding_store(sample_data({}), {"Alex", "Blair", "Casey"}, "Blair")

    local r = Store.on_loot_opened(st, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "r4:1" },
    }, RAID_START + 10)
    submit_claims_and_close(st, r.open_msg.batch_id, {
        { slot_key = "r4:1", name = "Blair", claim = "main", proxy = true, at = RAID_START + 11 },
        { slot_key = "r4:1", name = "Casey", claim = "main", at = RAID_START + 12 },
    }, RAID_START + 15)
    equal(st.night_by_slot["r4:1"].winner, "Blair")
    equal(st.night_by_slot["r4:1"].winner_online, false)

    local awards_end, count_end = Store.end_raid_reassign_offline(st, RAID_START + 500)
    equal(count_end, 1)
    equal(#awards_end, 1)
    local rec = st.night_by_slot["r4:1"]
    equal(rec.winner, "Casey")
    equal(rec.contested, false)
    local by_name = index_by_name(rec.claimants)
    equal(by_name.Blair.included, false)
    equal(by_name.Blair.reason, Rule.OFFLINE_RAID_END_REASON)

    -- Casey is online so calling reassign_offline_winner now returns winner_is_online.
    local fail_r, fail_err = Store.reassign_offline_winner(st, "r4:1", RAID_START + 505)
    equal(fail_r, nil)
    equal(fail_err, "winner_is_online")

    -- Deliver to Casey -> Blair has zero credit change.
    Store.on_item_given(st, { item_id = 17063, name = "Band of Accuria", to = "Casey", how = "master_loot", slot_key = "r4:1" }, RAID_START + 510)
    equal(Rule.credit_text(st.confirmed_ledgers.prized.by_key.blair.credit), "0")
end)

test("Rule 9: player who joins raid after boss kill cannot claim that boss's loot", function()
    local st = deciding_store(sample_data({}), {"Alex", "Blair"})

    local r = Store.on_loot_opened(st, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "r9:1" },
    }, RAID_START + 10)

    -- Casey joins the raid AFTER the boss kill while the 30 s window is still open.
    Store.on_roster_update(st, {
        { name = "Alex", online = true },
        { name = "Blair", online = true },
        { name = "Casey", online = true },
    }, RAID_START + 12, true)

    -- Casey's remote claim L is refused with joined_after_kill.
    local ok_c, err_c = remote_claim(st, "Casey", r.open_msg.batch_id, "r9:1", "main", "", RAID_START + 13)
    equal(ok_c, false)
    equal(err_c, "joined_after_kill")

    -- Proxy claim for late-joining Casey is also refused with joined_after_kill.
    local pr_c, pr_err = Store.set_proxy_claim(st, "r9:1", "Casey", "main", RAID_START + 14)
    equal(pr_c, nil)
    equal(pr_err, "joined_after_kill")

    -- Blair (present at kill) claims and wins cleanly.
    assert(remote_claim(st, "Blair", r.open_msg.batch_id, "r9:1", "main", "", RAID_START + 15))
    Store.close_claim_window(st, "manual", RAID_START + 20)
    equal(st.night_by_slot["r9:1"].winner, "Blair")
end)

test("Rule 11: guest claims are excluded with reason and never block members or win unclaimed", function()
    local data = sample_data({})
    data.characters[#data.characters + 1] = {
        name = "GuestMage", member = "GuestMage", class = "MAGE",
        qualified = false, main = true, guest = true,
    }
    local st = deciding_store(data, {"Alex", "Blair", "GuestMage"})

    local r = Store.on_loot_opened(st, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "r11:1" },
        { item_id = 19137, name = "Onslaught Girdle", quality = 4, slot_key = "r11:2" },
    }, RAID_START + 10)

    -- GuestMage claims both items -> excluded with guest_excluded, not stored in claims_by_slot.
    local ok1, err1 = remote_claim(st, "GuestMage", r.open_msg.batch_id, "r11:1", "main", "", RAID_START + 11)
    equal(ok1, false)
    equal(err1, "guest_excluded")
    equal(st.claim_window.claims_by_slot["r11:1"]["guestmage"], nil)

    local ok2, err2 = remote_claim(st, "GuestMage", r.open_msg.batch_id, "r11:2", "main", "", RAID_START + 11)
    equal(ok2, false)
    equal(err2, "guest_excluded")

    -- Blair claims item 1; nobody else claims item 2.
    assert(remote_claim(st, "Blair", r.open_msg.batch_id, "r11:1", "main", "", RAID_START + 12))
    Store.close_claim_window(st, "manual", RAID_START + 20)

    -- Item 1: Blair wins uncontested (guest never blocks), GuestMage listed with exclusion reason.
    local rec1 = st.night_by_slot["r11:1"]
    equal(rec1.winner, "Blair")
    equal(rec1.contested, false)
    local by1 = index_by_name(rec1.claimants)
    equal(by1.GuestMage.included, false)
    equal(by1.GuestMage.reason, Rule.GUEST_EXCLUDED_REASON)

    -- Item 2: GuestMage was the only claimant -> item is unclaimed (guest never wins).
    local rec2 = st.night_by_slot["r11:2"]
    equal(rec2.status, "no_claims")
    equal(rec2.winner, nil)
    equal(rec2.claimants[1].name, "GuestMage")
    equal(rec2.claimants[1].reason, Rule.GUEST_EXCLUDED_REASON)
end)

test("Rule E: the claims event keeps the click of a sender that Data.lua does not list, marked as a guest, and a reload keeps it out of the counted claims", function()
    local data = sample_data({})
    local st = assert(Store.init(nil, data))
    Store.set_role(st, "deciding", "Alex", true)
    local roster = { { name = "Alex", online = true }, { name = "Blair", online = true }, { name = "LateJoiner", online = true } }
    Store.on_roster_update(st, roster, RAID_START, true)
    local r = Store.on_loot_opened(st, "Boss", { { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "re:1" } }, RAID_START + 10)
    -- LateJoiner joined after the download: Data.lua has no character for the name.
    equal(select(2, Store.on_remote_claim(st, { kind = "claim", batch_id = r.open_msg.batch_id, slot_key = "re:1", choice = "main", reason = "" }, "LateJoiner", RAID_START + 11)), "guest_excluded")
    assert(Store.on_remote_claim(st, { kind = "claim", batch_id = r.open_msg.batch_id, slot_key = "re:1", choice = "main", reason = "" }, "Blair", RAID_START + 12))
    Store.close_claim_window(st, "manual", RAID_START + 20)

    local function guests_of(ev)
        local out = {}
        for _, entry in ipairs(ev.entries) do
            if entry.guest == true then out[#out + 1] = entry.name end
        end
        return out
    end

    local events = events_of(st, "claims", "re:1")
    equal(#events, 1)
    equal(#guests_of(events[1]), 1)
    equal(guests_of(events[1])[1], "LateJoiner")
    equal(events[1].entries[#events[1].entries].guest, true, "the guest entry is marked")
    for _, entry in ipairs(st.slot_claims["re:1"].entries) do
        equal(entry.name ~= "LateJoiner", true, "the addon never counts the guest click")
    end
    equal(st.night_by_slot["re:1"].winner, "Blair")

    -- A factual pass writes a new claims event. It keeps the guest entry too.
    assert(Store.toggle_pass(st, "re:1", "Blair", RAID_START + 30, "already-owned"))
    local after = events_of(st, "claims", "re:1")
    equal(#after, 2)
    equal(guests_of(after[2])[1], "LateJoiner")

    -- A reload rebuilds the state from the outbox: the guest stays out of the counted claims and in the evidence.
    local reloaded = assert(Store.init(st.db, data))
    for _, entry in ipairs(reloaded.slot_claims["re:1"].entries) do
        equal(entry.guest, nil)
        equal(entry.name ~= "LateJoiner", true)
    end
    equal(reloaded.slot_guest_claims["re:1"][1].name, "LateJoiner")
end)

test("Rule 15: overtime loot after raid.ends_at uses normal rules and credit while attendance stops at ends_at", function()
    local st = assert(Store.init(nil, sample_data({})))
    Store.set_role(st, "deciding", "Alex", true)
    local roster = {
        { name = "Alex", online = true },
        { name = "Blair", online = true },
    }
    -- Record 2 slots inside scheduled raid window -> 10 minutes.
    Store.on_roster_update(st, roster, RAID_START + 10, true)
    Store.tick(st, RAID_START + 310)
    -- Record ticks AFTER scheduled raid.ends_at -> attendance minutes MUST NOT increase.
    Store.tick(st, RAID_END + 60)
    Store.tick(st, RAID_END + 360)
    Store.tick(st, RAID_END + 7200)
    local rows = Store.attendance_rows(st)
    for _, row in ipairs(rows) do
        equal(row.minutes, 10, "attendance minutes must stop at raid.ends_at")
    end

    -- Overtime loot 2 hours after raid.ends_at uses normal rules, normal credit, and survives reload.
    local ot = RAID_END + 7200
    local r = Store.on_loot_opened(st, "Overtime Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "ot:1" },
    }, ot)
    submit_claims_and_close(st, r.open_msg.batch_id, {
        { slot_key = "ot:1", name = "Alex", claim = "main", lm = true, at = ot + 2 },
        { slot_key = "ot:1", name = "Blair", claim = "main", at = ot + 3 },
    }, ot + 10)
    equal(st.night_by_slot["ot:1"].winner, "Alex")
    equal(st.night_by_slot["ot:1"].contested, true)

    Store.on_item_given(st, { item_id = 17063, name = "Band of Accuria", to = "Alex", how = "master_loot", slot_key = "ot:1" }, ot + 15)
    equal(Rule.credit_text(st.confirmed_ledgers.prized.by_key.alex.credit), "-1/2")
    equal(Rule.credit_text(st.confirmed_ledgers.prized.by_key.blair.credit), "+1/2")

    -- Reload restores overtime award and ledger credit.
    local reloaded = assert(Store.init(st.db, sample_data({})))
    equal(reloaded.night_by_slot["ot:1"].status, "given")
    equal(Rule.credit_text(reloaded.confirmed_ledgers.prized.by_key.alex.credit), "-1/2")
end)

test("Rule 17: Take over loot requires online officer in raid group; raider accepts C from new writer after handoff", function()
    local data = sample_data({})
    -- Officer Blair is NOT online in the raid group -> take_over refused.
    local blair = assert(Store.init(nil, data))
    Store.on_roster_update(blair, {
        { name = "Alex", online = false },
        { name = "Blair", online = false },
        { name = "Casey", online = true },
    }, RAID_START, true)
    Store.sync_role(blair, raid_context("Blair", 1, "Alex", false, { alex = 2, blair = 1, casey = 0 }), RAID_START)
    equal(blair.can_take_over, false, "offline officer must not get can_take_over")
    local ev_fail, err_fail = Store.take_over(blair, "Blair", RAID_START + 5)
    equal(ev_fail, nil)
    equal(err_fail, "officer_not_online_in_raid")

    -- Blair comes online in the raid group -> can_take_over becomes true and take_over succeeds.
    Store.on_roster_update(blair, {
        { name = "Alex", online = false },
        { name = "Blair", online = true },
        { name = "Casey", online = true },
    }, RAID_START + 10, true)
    Store.sync_role(blair, raid_context("Blair", 1, "Alex", false, { alex = 2, blair = 1, casey = 0 }), RAID_START + 10)
    equal(blair.can_take_over, true)
    local handoff_ev = assert(Store.take_over(blair, "Blair", RAID_START + 12))
    equal(handoff_ev.to, "Blair")
    equal(handoff_ev.from, "Alex")

    -- Raider Casey has open claim window from Alex; refuses handoff if Blair is offline, accepts when online, then accepts C from Blair.
    local raider = assert(Store.init(nil, nil))
    Store.on_roster_update(raider, {
        { name = "Alex", online = true },
        { name = "Blair", online = false },
        { name = "Casey", online = true },
    }, RAID_START, true)
    Store.sync_role(raider, raid_context("Casey", 0, "Alex", true, { alex = 2, blair = 1, casey = 0 }), RAID_START)
    assert(Store.on_remote_open(raider, {
        kind = "open", batch_id = "h17", boss = "Boss", window_sec = 30, opened_at = RAID_START + 2,
        items = { { slot_key = "h17:1", item_id = 17063, name = "Band of Accuria", quality = 4, prized = true } },
    }, "Alex", RAID_START + 2))
    -- Handoff rejected while Blair is offline on raider's roster.
    equal(Store.on_remote_handoff(raider, handoff_ev, "Blair"), false)

    -- Blair is online in raid on raider's roster; Alex disconnects -> valid handoff accepted -> C from Blair closes window.
    Store.on_roster_update(raider, {
        { name = "Alex", online = false },
        { name = "Blair", online = true },
        { name = "Casey", online = true },
    }, RAID_START + 11, true)
    Store.sync_role(raider, raid_context("Casey", 0, "Alex", false, { alex = 2, blair = 1, casey = 0 }), RAID_START + 11)
    equal(Store.on_remote_handoff(raider, handoff_ev, "Blair"), true)
    equal(raider.authorized_writer, "Blair")
    equal(Store.on_remote_close(raider, { kind = "close", batch_id = "h17", closed_at = RAID_START + 15 }, "Blair", RAID_START + 15), true)
    equal(raider.raider_window.status, "closed")
end)

local function four_player_data()
    local data = sample_data({})
    data.characters[#data.characters + 1] = {
        name = "Devon", member = "Devon", member_id = "m-devon", class = "MAGE",
        role = "dps", spec = "Frost", qualified = true, main = true,
    }
    for _, kind in ipairs({"ordinary", "prized", "offspec"}) do
        local rows = data.ledgers[kind]
        rows[#rows + 1] = { name = "Devon", credit = "0", turn = 4 }
    end
    return data
end

test("Rule 6: pending delivery does not stop next boss; only same-ledger shared-claimant items wait", function()
    local data = four_player_data()
    data.prized = { "Band of Accuria", "Striker's Mark", "Cauterizing Band" }

    local st = deciding_store(data, {"Alex", "Blair", "Casey", "Devon"}, "Blair")

    -- Boss 1: prized item claimed by offline Blair (proxy) and Casey -> Blair wins and stays pending.
    local r1 = Store.on_loot_opened(st, "Boss 1", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "b1:1" },
    }, RAID_START + 10)
    submit_claims_and_close(st, r1.open_msg.batch_id, {
        { slot_key = "b1:1", name = "Blair", claim = "main", proxy = true, at = RAID_START + 11 },
        { slot_key = "b1:1", name = "Casey", claim = "main", at = RAID_START + 12 },
    }, RAID_START + 15)
    equal(st.night_by_slot["b1:1"].status, "give_to")
    equal(st.night_by_slot["b1:1"].winner, "Blair")
    equal(st.night_by_slot["b1:1"].winner_online, false)

    -- Boss 2 opens while Boss 1 is STILL pending:
    -- b2:1 (ordinary) claimed by Casey & Devon -> DIFFERENT ledger -> decides immediately!
    -- b2:2 (prized) claimed by Alex & Devon -> SAME ledger, DISJOINT claimants from {Blair, Casey} -> decides immediately!
    -- b2:3 (prized) claimed by Casey & Devon -> SAME ledger, SHARES Casey with b1:1 -> WAITS!
    local r2 = Store.on_loot_opened(st, "Boss 2", {
        { item_id = 19137, name = "Onslaught Girdle", quality = 4, slot_key = "b2:1" },
        { item_id = 17069, name = "Striker's Mark", quality = 4, slot_key = "b2:2" },
        { item_id = 19140, name = "Cauterizing Band", quality = 4, slot_key = "b2:3" },
    }, RAID_START + 100)
    submit_claims_and_close(st, r2.open_msg.batch_id, {
        { slot_key = "b2:1", name = "Casey", claim = "main", at = RAID_START + 101 },
        { slot_key = "b2:1", name = "Devon", claim = "main", at = RAID_START + 102 },
        { slot_key = "b2:2", name = "Alex", claim = "main", lm = true, at = RAID_START + 103 },
        { slot_key = "b2:2", name = "Devon", claim = "main", at = RAID_START + 104 },
        { slot_key = "b2:3", name = "Casey", claim = "main", at = RAID_START + 105 },
        { slot_key = "b2:3", name = "Devon", claim = "main", at = RAID_START + 106 },
    }, RAID_START + 110)

    equal(st.night_by_slot["b2:1"].status, "give_to", "different-ledger item must not wait on Boss 1")
    equal(st.night_by_slot["b2:1"].winner, "Casey")
    equal(st.night_by_slot["b2:2"].status, "give_to", "disjoint-claimant prized item must not wait on Boss 1")
    equal(st.night_by_slot["b2:2"].winner, "Alex")
    equal(st.night_by_slot["b2:3"].status, "waiting", "same-ledger shared-claimant item must wait on Boss 1")
    equal(Store.is_active_item(st, "b2:1"), true)
    equal(Store.is_active_item(st, "b2:2"), true)
    equal(Store.is_active_item(st, "b2:3"), false)

    -- Deliver b2:1 and b2:2 immediately while b1:1 is still pending -> ledgers update right away!
    Store.on_item_given(st, { item_id = 19137, name = "Onslaught Girdle", to = "Casey", how = "master_loot", slot_key = "b2:1" }, RAID_START + 115)
    Store.on_item_given(st, { item_id = 17069, name = "Striker's Mark", to = "Alex", how = "master_loot", slot_key = "b2:2" }, RAID_START + 116)
    equal(Rule.credit_text(st.confirmed_ledgers.ordinary.by_key.casey.credit), "-1/2")
    equal(Rule.credit_text(st.confirmed_ledgers.prized.by_key.alex.credit), "-1/2")
    equal(Rule.credit_text(st.confirmed_ledgers.prized.by_key.devon.credit), "+1/2")
    equal(st.night_by_slot["b2:3"].status, "waiting", "b2:3 still waits on b1:1")

    -- Once Blair reconnects and receives b1:1, b2:3 unblocks and uses updated prized credit!
    Store.on_roster_update(st, {
        { name = "Alex", online = true },
        { name = "Blair", online = true },
        { name = "Casey", online = true },
        { name = "Devon", online = true },
    }, RAID_START + 130, true)
    Store.on_item_given(st, { item_id = 17063, name = "Band of Accuria", to = "Blair", how = "master_loot", slot_key = "b1:1" }, RAID_START + 135)
    equal(st.night_by_slot["b2:3"].status, "give_to", "b2:3 unblocks once b1:1 is delivered")
    -- Both Casey (+1/2 from b1:1) and Devon (+1/2 from b2:2) have 1/2 prized credit; Casey turn 3 < Devon turn 4 -> Casey wins!
    equal(st.night_by_slot["b2:3"].winner, "Casey")
end)

test("Rule 24: single prune function keeps acked events younger than 30 days and prunes older than 30 days", function()
    local DAY = 86400
    local T0 = RAID_START + 1000
    local st = assert(Store.init(nil, sample_data({}), { now = T0, seed_time = T0 }))
    local id = st.db.install_id

    -- Push 3 events: seq 1 (award), seq 2 (given), seq 3 (roster).
    Store.push_event(st, "award", { slot_key = "old:1", name = "Band of Accuria", winner = "Alex", ledger = "prized" }, T0 + 1)
    Store.push_event(st, "given", { slot_key = "old:1", name = "Band of Accuria", to = "Alex", how = "master_loot" }, T0 + 2)
    Store.push_event(st, "roster", { members = { { name = "Alex", online = true } } }, T0 + 3)
    equal(#st.db.outbox, 3)

    -- Even 60 days later, unacked events MUST NOT be pruned.
    local pruned_unacked = Store.prune_outbox(st.db, T0 + 60 * DAY)
    equal(pruned_unacked, 0, "unacked events must never be pruned")
    equal(#st.db.outbox, 3)

    -- Acknowledge seq 1 at T_ACK1: seq 1 is recorded as acked at T_ACK1 and stays for 30 days.
    local T_ACK1 = T0 + 500
    local r1 = assert(Store.init(st.db, sample_data({ [id] = 1 }), { now = T_ACK1, seed_time = T_ACK1 }))
    equal(r1.db.acked_seq, 1)
    equal(r1.db.acked_at[1], T_ACK1)
    equal(#r1.db.outbox, 3, "acked event younger than 30 days must stay in outbox")
    equal(Store.unacked_outbox_count(r1.db), 2)
    -- Retained acked award event (seq 1) must NOT be replayed onto night_by_slot.
    equal(r1.night_by_slot["old:1"], nil, "retained acked event must not be replayed on top of Data.lua")

    -- 29 days, 23:59:59 after T_ACK1: seq 1 is still younger than 30 days -> stays!
    -- Also acknowledge seq 2 at T_ACK2 (10 days after T_ACK1).
    local T_ACK2 = T_ACK1 + 10 * DAY
    local r2 = assert(Store.init(r1.db, sample_data({ [id] = 2 }), { now = T_ACK2, seed_time = T_ACK2 }))
    equal(r2.db.acked_seq, 2)
    equal(r2.db.acked_at[1], T_ACK1)
    equal(r2.db.acked_at[2], T_ACK2)
    equal(#r2.db.outbox, 3)

    local just_before = Store.prune_outbox(r2.db, T_ACK1 + 30 * DAY - 1)
    equal(just_before, 0, "acked event 1 second shy of 30 days must stay")
    equal(#r2.db.outbox, 3)

    -- 30 days + 1 second after T_ACK1 (20 days after T_ACK2):
    -- seq 1 (> 30 days since ack) is pruned; seq 2 (< 30 days since ack) and seq 3 (unacked) stay!
    local pruned_one = Store.prune_outbox(r2.db, T_ACK1 + 30 * DAY + 1)
    equal(pruned_one, 1, "only acked event older than 30 days should be pruned")
    equal(#r2.db.outbox, 2)
    equal(r2.db.outbox[1].seq, 2)
    equal(r2.db.outbox[2].seq, 3)
    equal(r2.db.acked_at[1], nil, "acked_at for pruned seq should be cleaned up")
    equal(r2.db.acked_at[2], T_ACK2)

    -- 31 days after T_ACK2: seq 2 is now older than 30 days -> pruned; unacked seq 3 stays!
    local r3 = assert(Store.init(r2.db, sample_data({ [id] = 2 }), { now = T_ACK2 + 31 * DAY, seed_time = T_ACK2 }))
    equal(#r3.db.outbox, 1)
    equal(r3.db.outbox[1].seq, 3, "unacked event must still survive after 30+ days")
    equal(r3.db.next_seq, 4)
end)

test("Rule 24: Data.lua optional records reader tolerates absent, empty, malformed, array, and categorized tables", function()
    -- 1. Absent records field: ignored cleanly.
    local d_absent = sample_data({})
    d_absent.records = nil
    local st_absent = assert(Store.init(nil, d_absent))
    equal(st_absent.sync_status, "synced")
    equal(#st_absent.records, 0)
    equal(st_absent.records_raw, nil)

    -- 2. Empty records table: ignored cleanly.
    local d_empty = sample_data({})
    d_empty.records = {}
    local st_empty = assert(Store.init(nil, d_empty))
    equal(st_empty.sync_status, "synced")
    equal(#st_empty.records, 0)

    -- 3. Non-table / unexpected records value: tolerated without breaking sync.
    local d_weird = sample_data({})
    d_weird.records = "not-a-table"
    local st_weird = assert(Store.init(nil, d_weird))
    equal(st_weird.sync_status, "synced")
    equal(#st_weird.records, 0)

    -- 4. Flat array sample table with varied future bot fields and plain strings.
    local d_arr = sample_data({})
    d_arr.records = {
        { kind = "incident", member = "Alex", summary = "Late to first pull", date = "2026-11-18" },
        { type = "bench_mark", player = "Blair", note = "Sat on Ragnaros", at = RAID_START },
        { category = "correction", character = "Casey", reason = "Fixed ordinary credit +1/2" },
        { kind = "note", code = "C-12", delta = 1 },
        "Manual officer note",
        {}, -- empty entry ignored
    }
    local st_arr = assert(Store.init(nil, d_arr))
    equal(st_arr.sync_status, "synced")
    equal(#st_arr.records, 5)
    equal(st_arr.records[1].category, "Incident")
    equal(st_arr.records[1].display_line, "[Incident] Alex: Late to first pull")
    equal(st_arr.records[1].when_text, "2026-11-18")
    equal(st_arr.records[2].category, "Bench")
    equal(st_arr.records[2].display_line, "[Bench] Blair: Sat on Ragnaros")
    equal(st_arr.records[3].category, "Correction")
    equal(st_arr.records[3].display_line, "[Correction] Casey: Fixed ordinary credit +1/2")
    equal(st_arr.records[4].display_line, "[Note] No details")
    equal(st_arr.records[5].display_line, "Manual officer note")

    -- 5. Categorized map sample table (incidents, bench_marks, corrections, extra key).
    local d_map = sample_data({})
    d_map.records = {
        incidents = {
            { member = "Alex", summary = "Pulled trash early", date = "2026-11-19" },
        },
        bench_marks = {
            { player = "Blair", note = "Bench credit on Onyxia" },
        },
        corrections = {
            { character = "Casey", reason = "Undo wrong trade" },
        },
        audit_notes = {
            "Verified D1 backup",
        },
    }
    local st_map = assert(Store.init(nil, d_map))
    equal(st_map.sync_status, "synced")
    equal(#st_map.records, 4)
    equal(st_map.records[1].display_line, "[Incident] Alex: Pulled trash early")
    equal(st_map.records[2].display_line, "[Bench] Blair: Bench credit on Onyxia")
    equal(st_map.records[3].display_line, "[Correction] Casey: Undo wrong trade")
    equal(st_map.records[4].display_line, "[Audit notes] Verified D1 backup")
    -- Deep-copied read-only raw copy does not alias Data.lua.
    st_map.records[1].raw.summary = "mutated"
    equal(d_map.records.incidents[1].summary, "Pulled trash early")
end)

test("Rules 8, 28, 29: late wrong delivery after confirmation keeps first booking and writes contradiction event", function()
    local data = sample_data({})
    data.awards = {}
    local st = deciding_store(data, {"Alex", "Blair"})

    local r = Store.on_loot_opened(st, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "wd:1" },
    }, RAID_START + 10)
    submit_claims_and_close(st, r.open_msg.batch_id, {
        { slot_key = "wd:1", name = "Alex", claim = "main", lm = true, at = RAID_START + 11 },
        { slot_key = "wd:1", name = "Blair", claim = "main", at = RAID_START + 12 },
    }, RAID_START + 15)

    -- Confirm delivery to winner Alex.
    local g1 = Store.on_item_given(st, {
        item_id = 17063, name = "Band of Accuria", to = "Alex", how = "trade", slot_key = "wd:1",
    }, RAID_START + 20)
    equal(g1.duplicate, false)
    equal(st.night_by_slot["wd:1"].status, "given")
    equal(Rule.credit_text(st.confirmed_ledgers.prized.by_key.alex.credit), "-1/2")
    local rev_after_first = st.local_ledger_revision

    -- True duplicate (same slot, same recipient Alex) stays a duplicate and writes nothing.
    local outbox_before_dup = #st.db.outbox
    local g_dup = Store.on_item_given(st, {
        item_id = 17063, name = "Band of Accuria", to = "Alex", how = "trade", slot_key = "wd:1",
    }, RAID_START + 22)
    equal(g_dup.duplicate, true)
    equal(#st.db.outbox, outbox_before_dup)

    -- Later contradictory delivery (same slot, different recipient Blair):
    -- NOT discarded as a duplicate; keeps first booking and writes given event for the bot.
    local g_contra = Store.on_item_given(st, {
        item_id = 17063, name = "Band of Accuria", to = "Blair", how = "trade", slot_key = "wd:1",
    }, RAID_START + 30)
    equal(g_contra.duplicate, false)
    equal(g_contra.contradiction, true)
    assert(g_contra.event ~= nil and g_contra.event.kind == "given")
    equal(g_contra.event.slot_key, "wd:1")
    equal(g_contra.event.to, "Blair")
    equal(#st.db.outbox, outbox_before_dup + 1)

    -- First booking stays unchanged.
    equal(st.night_by_slot["wd:1"].status, "given")
    equal(st.night_by_slot["wd:1"].actual_recipient, "Alex")
    equal(Rule.credit_text(st.confirmed_ledgers.prized.by_key.alex.credit), "-1/2")
    equal(st.local_ledger_revision, rev_after_first)
    equal(#st.contradictions, 1)
    equal(st.contradictions[1].expected, "Alex")
    equal(st.contradictions[1].actual, "Blair")

    -- Reload from SavedVariables keeps first booking and restores contradiction record.
    local reloaded = assert(Store.init(st.db, data))
    equal(reloaded.night_by_slot["wd:1"].status, "given")
    equal(reloaded.night_by_slot["wd:1"].actual_recipient, "Alex")
    equal(Rule.credit_text(reloaded.confirmed_ledgers.prized.by_key.alex.credit), "-1/2")
    equal(#reloaded.contradictions, 1)
    equal(reloaded.contradictions[1].actual, "Blair")
end)

test("Rule 24: outbox cap never drops unacked events and prunes only acked events past 30 days", function()
    local DAY = 86400
    local T0 = RAID_START + 2000
    local st = assert(Store.init(nil, sample_data({}), { now = T0, seed_time = T0, max_outbox = 3 }))
    local id = st.db.install_id

    Store.push_event(st, "roster", { members = {} }, T0 + 1)
    Store.push_event(st, "loot_seen", { boss = "Boss", items = {} }, T0 + 2)
    Store.push_event(st, "given", { name = "Item", to = "Alex", how = "trade" }, T0 + 3)
    Store.push_event(st, "roster", { members = {} }, T0 + 4)
    Store.push_event(st, "claims", { slot_key = "b:1", entries = {} }, T0 + 5)

    equal(#st.db.outbox, 5, "unacked events must never be dropped under cap pressure")
    for i = 1, 5 do
        equal(st.db.outbox[i].seq, i)
    end

    -- Acknowledge through seq 2 at T0 + 10: all 5 stay on the same day.
    local synced = assert(Store.init(st.db, sample_data({ [id] = 2 }), { now = T0 + 10, max_outbox = 3 }))
    Store.prune_outbox(synced.db, T0 + 10)
    equal(#synced.db.outbox, 5)
    for i = 1, 5 do
        equal(synced.db.outbox[i].seq, i)
    end

    -- Pushing an event 30 days after ack prunes expired acked seq 1 and 2 under cap while keeping unacked 3, 4, 5, 6.
    Store.push_event(synced, "roster", { members = {} }, T0 + 10 + 30 * DAY)
    equal(#synced.db.outbox, 4)
    equal(synced.db.outbox[1].seq, 3)
    equal(synced.db.outbox[2].seq, 4)
    equal(synced.db.outbox[3].seq, 5)
    equal(synced.db.outbox[4].seq, 6)
end)

test("Rules 22 and 30: optional run with no matching raid package opens no policy claim window", function()
    -- 1. Bot sends raid = nil for an optional run.
    local opt_data = sample_data({})
    opt_data.raid = nil
    opt_data.awards = {}
    local st = assert(Store.init(nil, opt_data, { now = RAID_START + 10 }))
    Store.set_role(st, "deciding", "Alex", true)
    equal(Store.has_policy_raid(st, RAID_START + 10), false)

    local roster_ev = Store.on_roster_update(st, {
        { name = "Alex", online = true },
        { name = "Blair", online = true },
    }, RAID_START + 10, true)
    equal(roster_ev, nil, "optional run must not write policy roster outbox events")

    local open_res = Store.on_loot_opened(st, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "opt:1" },
    }, RAID_START + 20)
    equal(open_res.new_count, 0)
    equal(open_res.optional_run, true)
    equal(open_res.open_msg, nil)
    equal(open_res.loot_event, nil)
    equal(st.claim_window, nil)
    equal(st.night_by_slot["opt:1"], nil)

    local given_res = Store.on_item_given(st, {
        item_id = 17063, name = "Band of Accuria", to = "Alex", how = "trade", slot_key = "opt:1",
    }, RAID_START + 30)
    equal(given_res.optional_run, true)
    equal(given_res.event, nil)
    equal(#st.db.outbox, 0)

    -- Stand-in officer cannot take over loot in an optional run.
    local standin = assert(Store.init(nil, opt_data, { now = RAID_START + 10 }))
    Store.on_roster_update(standin, {
        { name = "Alex", online = false },
        { name = "Blair", online = true },
    }, RAID_START + 10, true)
    Store.sync_role(standin, raid_context("Blair", 1, "Alex", false, { alex = 2, blair = 1 }), RAID_START + 15)
    equal(standin.can_take_over, false)
    local h_ev, h_err = Store.take_over(standin, "Blair", RAID_START + 15)
    equal(h_ev, nil)
    equal(h_err, "no_policy_raid")

    -- 2. Stale or future raid package outside the raid window also opens no policy claim window.
    local stale_st = assert(Store.init(nil, sample_data({}), { now = RAID_END + Store.RAID_DEADLINE_AFTER + 60 }))
    Store.set_role(stale_st, "deciding", "Alex", true)
    equal(Store.has_policy_raid(stale_st, RAID_START - Store.AWARD_WINDOW_BEFORE - 1), false)
    equal(Store.has_policy_raid(stale_st, RAID_END + Store.RAID_DEADLINE_AFTER + 1), false)
    local stale_open = Store.on_loot_opened(stale_st, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "stale:1" },
    }, RAID_END + Store.RAID_DEADLINE_AFTER + 60)
    equal(stale_open.optional_run, true)
    equal(stale_open.open_msg, nil)
    equal(stale_st.claim_window, nil)
end)

test("Rule 31: unlisted Legendary is prized first on prized ledger, unlisted Epic is ordinary, and reload preserves Legendary quality", function()
    local data = sample_data({})
    data.prized = {}
    data.awards = {}
    data.raid = { id = 1, title = "Wednesday raid", starts_at = RAID_START, ends_at = RAID_END }
    data.season = { id = 1, ledger_revision = 57 }
    data.characters = {
        { name = "Casey", member = "Casey", class = "PRIEST", main = true, role = "healer", spec = "Holy", qualified = false },
        { name = "Alex", member = "Alex", class = "WARRIOR", main = true, role = "tank", spec = "Protection", qualified = true },
        { name = "Blair", member = "Blair", class = "ROGUE", main = true, role = "dps", spec = "Combat", qualified = true },
    }
    data.ledgers = {
        ordinary = {
            { name = "Casey", credit = "0", turn = 1 },
            { name = "Alex", credit = "0", turn = 2 },
            { name = "Blair", credit = "0", turn = 3 },
        },
        prized = {
            { name = "Casey", credit = "0", turn = 1 },
            { name = "Alex", credit = "0", turn = 2 },
            { name = "Blair", credit = "0", turn = 3 },
        },
        offspec = {
            { name = "Casey", credit = "0", turn = 1 },
            { name = "Alex", credit = "0", turn = 2 },
            { name = "Blair", credit = "0", turn = 3 },
        },
    }
    local st = assert(Store.init(nil, data, { now = RAID_START + 10 }))
    Store.set_role(st, "deciding", "Alex", true)
    Store.on_roster_update(st, {
        { name = "Alex", online = true },
        { name = "Blair", online = true },
        { name = "Casey", online = true },
    }, RAID_START + 10, true)

    -- For seed 1:57:Ragnaros, :1 has a higher FNV-1a key than :3, so :1 goes first only because quality 5 is prized.
    local leg_slot = "Creature-0-4372-409-11502-0000:1"
    local epic_slot = "Creature-0-4372-409-11502-0000:3"
    local open_res = Store.on_loot_opened(st, "Ragnaros", {
        { item_id = 50101, name = "Unknown Beta Epic", quality = 4, slot_key = epic_slot },
        { item_id = 50102, name = "Unknown Beta Legendary", quality = 5, slot_key = leg_slot },
    }, RAID_START + 20)

    equal(open_res.new_count, 2)
    equal(open_res.loot_event.kind, "loot_seen")
    local seen_q = {}
    for _, it in ipairs(open_res.loot_event.items) do
        seen_q[it.slot_key] = it.quality
    end
    equal(seen_q[leg_slot], 5, "loot_seen must keep quality 5")
    equal(seen_q[epic_slot], 4, "loot_seen must keep quality 4")

    equal(st.night_by_slot[leg_slot].prized, true, "unlisted Legendary must be prized")
    equal(st.night_by_slot[epic_slot].prized, false, "unlisted Epic must be ordinary")
    equal(st.night_by_slot[leg_slot].order, 1, "unlisted Legendary must take order 1")
    equal(st.night_by_slot[epic_slot].order, 2, "unlisted Epic must take order 2")

    equal(open_res.open_msg.items[1].slot_key, leg_slot, "O message must place Legendary first")
    equal(open_res.open_msg.items[1].prized, true, "O message must mark Legendary prized")
    equal(open_res.open_msg.items[1].quality, 5)
    equal(open_res.open_msg.items[2].slot_key, epic_slot)
    equal(open_res.open_msg.items[2].prized, false, "O message must mark unlisted Epic ordinary")

    local summary = Store.claim_window_summary(st, RAID_START + 21)
    equal(summary.items[1].slot_key, leg_slot)
    equal(summary.items[1].prized, true, "LM summary must mark Legendary prized")
    equal(summary.items[2].prized, false, "LM summary must mark unlisted Epic ordinary")

    -- Both qualified Alex (turn 2) and recruit Casey (turn 1) claim Need on both items.
    assert(Store.set_lm_claim(st, leg_slot, "main", "", RAID_START + 22))
    assert(Store.set_lm_claim(st, epic_slot, "main", "", RAID_START + 22))
    assert(Store.on_remote_claim(st, { kind = "claim", batch_id = open_res.open_msg.batch_id, slot_key = leg_slot, choice = "main", reason = "" }, "Casey", RAID_START + 23))
    assert(Store.on_remote_claim(st, { kind = "claim", batch_id = open_res.open_msg.batch_id, slot_key = epic_slot, choice = "main", reason = "" }, "Casey", RAID_START + 23))

    local close_res = Store.close_claim_window(st, "manual", RAID_START + 25)
    assert(close_res ~= nil)

    -- Unlisted Legendary uses prized ledger: qualified Alex beats recruit Casey (uncontested in qualified main).
    local leg_rec = st.night_by_slot[leg_slot]
    equal(leg_rec.ledger, "prized", "unlisted Legendary must use prized ledger")
    equal(leg_rec.selected_group, "qualified main")
    equal(leg_rec.winner, "Alex")

    -- Unlisted Epic uses ordinary ledger: recruit Casey (turn 1) beats qualified Alex (turn 2) on equal credit.
    local epic_rec = st.night_by_slot[epic_slot]
    equal(epic_rec.ledger, "ordinary", "unlisted Epic must use ordinary ledger")
    equal(epic_rec.selected_group, "main")
    equal(epic_rec.winner, "Casey")

    -- Reload from SavedVariables before delivery and mark Alex as factual pass:
    -- Legendary quality from loot_seen outbox must persist so Casey still wins on the prized ledger.
    local reloaded = assert(Store.init(st.db, data, { now = RAID_START + 30 }))
    Store.set_role(reloaded, "deciding", "Alex", true)
    Store.on_roster_update(reloaded, {
        { name = "Alex", online = true },
        { name = "Blair", online = true },
        { name = "Casey", online = true },
    }, RAID_START + 30, true)
    equal(reloaded.night_by_slot[leg_slot].quality, 5, "reloaded Legendary must keep quality 5 from loot_seen")
    equal(reloaded.night_by_slot[leg_slot].prized, true, "reloaded Legendary must stay prized")
    reloaded.active_batch = { reloaded.night_by_slot[leg_slot] }
    local ok_pass = Store.toggle_pass(reloaded, leg_slot, "Alex", RAID_START + 31, "already-owned")
    assert(ok_pass)
    equal(reloaded.night_by_slot[leg_slot].ledger, "prized", "factual pass after reload must keep prized ledger")
    equal(reloaded.night_by_slot[leg_slot].selected_group, "recruit main")
    equal(reloaded.night_by_slot[leg_slot].winner, "Casey")
end)


test("saved batch order gives identical awards and turns for two confirmation orders", function()
    local function build_data()
        local data = four_player_data()
        data.awards = {}
        data.prized = { "Band of Accuria", "Striker's Mark", "Cauterizing Band" }
        return data
    end

    local function run_order(confirm_later_first)
        local data = build_data()
        local st = deciding_store(data, {"Alex", "Blair", "Casey", "Devon"})

        local r1 = Store.on_loot_opened(st, "Ragnaros", {
            { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "rag:1" },
            { item_id = 17069, name = "Striker's Mark", quality = 4, slot_key = "rag:2" },
        }, RAID_START + 10)
        local first_slot = r1.open_msg.items[1].slot_key
        local second_slot = r1.open_msg.items[2].slot_key
        local first_item = st.night_by_slot[first_slot]
        local second_item = st.night_by_slot[second_slot]
        assert(first_item.order < second_item.order, "first_slot must come before second_slot in saved order")

        submit_claims_and_close(st, r1.open_msg.batch_id, {
            { slot_key = first_slot, name = "Alex", claim = "main", lm = true, at = RAID_START + 12 },
            { slot_key = first_slot, name = "Blair", claim = "main", at = RAID_START + 13 },
            { slot_key = second_slot, name = "Casey", claim = "main", at = RAID_START + 14 },
            { slot_key = second_slot, name = "Devon", claim = "main", at = RAID_START + 15 },
        }, RAID_START + 20)

        -- Both independent prized items decide at once while neither is confirmed yet (Rule 6).
        equal(first_item.status, "give_to")
        equal(first_item.winner, "Alex")
        equal(second_item.status, "give_to")
        equal(second_item.winner, "Casey")

        -- Open a later prized item that shares Blair with first_slot; Rule 6 must hold it.
        local r2 = Store.on_loot_opened(st, "Majordomo", {
            { item_id = 19140, name = "Cauterizing Band", quality = 4, slot_key = "domo:1" },
        }, RAID_START + 30)
        submit_claims_and_close(st, r2.open_msg.batch_id, {
            { slot_key = "domo:1", name = "Blair", claim = "main", at = RAID_START + 32 },
        }, RAID_START + 35)
        equal(st.night_by_slot["domo:1"].status, "waiting", "shared claimant item must wait for first_slot")

        if confirm_later_first then
            Store.on_item_given(st, {
                item_id = second_item.item_id, name = second_item.name, to = "Casey", how = "trade", slot_key = second_slot,
            }, RAID_START + 40)
            -- Pending first_slot must see only deliveries before it in saved order.
            local pending_alex = assert(index_by_name(first_item.claimants).Alex)
            equal(pending_alex.turn_after, 5, "pending earlier award must keep turn 5 after later confirmation")
            equal(st.night_by_slot["domo:1"].status, "waiting", "shared claimant item must keep waiting")

            Store.on_item_given(st, {
                item_id = first_item.item_id, name = first_item.name, to = "Alex", how = "trade", slot_key = first_slot,
            }, RAID_START + 50)
        else
            Store.on_item_given(st, {
                item_id = first_item.item_id, name = first_item.name, to = "Alex", how = "trade", slot_key = first_slot,
            }, RAID_START + 40)
            Store.on_item_given(st, {
                item_id = second_item.item_id, name = second_item.name, to = "Casey", how = "trade", slot_key = second_slot,
            }, RAID_START + 50)
        end

        equal(st.night_by_slot["domo:1"].status, "give_to", "shared claimant item must unblock after first_slot delivery")
        equal(st.night_by_slot["domo:1"].winner, "Blair")

        local reloaded = assert(Store.init(st.db, data))
        return st, reloaded, first_slot, second_slot
    end

    local st_saved, rel_saved, first_slot, second_slot = run_order(false)
    local st_rev, rel_rev = run_order(true)

    local function check_result(st, label)
        local r_first = st.night_by_slot[first_slot]
        local r_second = st.night_by_slot[second_slot]
        local first = index_by_name(r_first.claimants)
        local second = index_by_name(r_second.claimants)
        local alex = assert(first.Alex)
        local blair = assert(first.Blair)
        local casey = assert(second.Casey)
        local devon = assert(second.Devon)

        equal(alex.credit_before, "0/1", label .. " first Alex credit_before")
        equal(alex.credit_after, "-1/2", label .. " first Alex credit_after")
        equal(alex.turn_before, 1, label .. " first Alex turn_before")
        equal(alex.turn_after, 5, label .. " first Alex turn_after")
        equal(blair.credit_after, "1/2", label .. " first Blair credit_after")
        equal(blair.turn_after, 2, label .. " first Blair turn_after")

        equal(casey.credit_before, "0/1", label .. " second Casey credit_before")
        equal(casey.credit_after, "-1/2", label .. " second Casey credit_after")
        equal(casey.turn_before, 3, label .. " second Casey turn_before")
        equal(casey.turn_after, 6, label .. " second Casey turn_after")
        equal(devon.credit_after, "1/2", label .. " second Devon credit_after")
        equal(devon.turn_after, 4, label .. " second Devon turn_after")

        equal(Rule.credit_text(st.confirmed_ledgers.prized.by_key.alex.credit), "-1/2", label .. " ledger Alex credit")
        equal(st.confirmed_ledgers.prized.by_key.alex.turn, 5, label .. " ledger Alex turn")
        equal(Rule.credit_text(st.confirmed_ledgers.prized.by_key.casey.credit), "-1/2", label .. " ledger Casey credit")
        equal(st.confirmed_ledgers.prized.by_key.casey.turn, 6, label .. " ledger Casey turn")
        equal(st.confirmed_ledgers.prized.next_turn, 7, label .. " ledger next_turn")
    end

    check_result(st_saved, "saved")
    check_result(st_rev, "reverse")
    check_result(rel_saved, "saved-reload")
    check_result(rel_rev, "reverse-reload")
end)

test("a delivery that books earlier in the saved order appends a corrected award event for the later award", function()
    local function run_order(confirm_later_first)
        local data = four_player_data()
        data.awards = {}
        local st = deciding_store(data, {"Alex", "Blair", "Casey", "Devon"})
        local opened = Store.on_loot_opened(st, "Ragnaros", {
            { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "rag:1" },
            { item_id = 17069, name = "Striker's Mark", quality = 4, slot_key = "rag:2" },
        }, RAID_START + 10)
        local first_slot = opened.open_msg.items[1].slot_key
        local second_slot = opened.open_msg.items[2].slot_key
        submit_claims_and_close(st, opened.open_msg.batch_id, {
            { slot_key = first_slot, name = "Alex", claim = "main", lm = true, at = RAID_START + 12 },
            { slot_key = first_slot, name = "Blair", claim = "main", at = RAID_START + 13 },
            { slot_key = second_slot, name = "Casey", claim = "main", at = RAID_START + 14 },
            { slot_key = second_slot, name = "Devon", claim = "main", at = RAID_START + 15 },
        }, RAID_START + 20)

        local function give(slot, to, at)
            local rec = st.night_by_slot[slot]
            Store.on_item_given(st, { item_id = rec.item_id, name = rec.name, to = to, how = "trade", slot_key = slot }, at)
        end
        if confirm_later_first then
            give(second_slot, "Casey", RAID_START + 40)
            give(first_slot, "Alex", RAID_START + 50)
        else
            give(first_slot, "Alex", RAID_START + 40)
            give(second_slot, "Casey", RAID_START + 50)
        end
        return st, first_slot, second_slot
    end

    local function corrections_of(st, slot)
        local list = {}
        for _, ev in ipairs(events_of(st, "award", slot)) do
            if ev.revision ~= nil then list[#list + 1] = ev end
        end
        return list
    end

    -- Delivered in the saved order: the later award is decided again after the first delivery, as a new decision. Nothing is corrected.
    local st, first_slot, second_slot = run_order(false)
    equal(#corrections_of(st, second_slot), 0, "saved order delivery sends no correction")
    equal(#corrections_of(st, first_slot), 0, "saved order delivery sends no correction for the first item")

    -- Delivered in reverse order: the later award was delivered before its numbers moved, so it is corrected.
    local rev, rfirst, rsecond = run_order(true)
    local second = events_of(rev, "award", rsecond)
    equal(#second, 2, "the reverse delivery corrects the later award once")
    equal(second[1].revision, nil, "the decision has no revision")
    equal(index_by_name(second[1].claimants).Casey.turn_after, 5, "the decision used the turns before the earlier item booked")
    equal(second[2].revision, 2, "the correction has revision 2")
    equal(index_by_name(second[2].claimants).Casey.turn_after, 6, "the correction has the turn in the saved order")
    equal(second[2].winner, second[1].winner, "the correction keeps the winner")
    equal(second[2].ledger, second[1].ledger, "the correction keeps the ledger")
    equal(second[2].selected_group, second[1].selected_group, "the correction keeps the group")
    assert(second[2].seq > second[1].seq, "the correction has a higher seq")
    equal(#events_of(rev, "award", rfirst), 1, "the earlier award is not corrected")

    local reloaded = assert(Store.init(rev.db, rev.data))
    Store.on_roster_update(reloaded, {
        { name = "Alex", online = true }, { name = "Blair", online = true },
        { name = "Casey", online = true }, { name = "Devon", online = true },
    }, RAID_START + 60, true)
    equal(#events_of(reloaded, "award", rsecond), 2, "a reload sends no second correction")
end)

test("a new loot writer after a handoff corrects an award that the old writer sent, with the next revision", function()
    local function make_data()
        local data = four_player_data()
        data.awards = {}
        return data
    end
    local names = {
        { name = "Alex", online = true }, { name = "Blair", online = true },
        { name = "Casey", online = true }, { name = "Devon", online = true },
    }
    local lm = assert(Store.init(nil, make_data(), { seed_time = 11 }))
    Store.set_role(lm, "deciding", "Alex", true)
    Store.on_roster_update(lm, names, RAID_START, true)
    local follower = assert(Store.init(nil, make_data(), { seed_time = 22 }))
    Store.set_role(follower, "following", "Alex", true)
    Store.on_roster_update(follower, names, RAID_START, true)

    local opened = Store.on_loot_opened(lm, "Ragnaros", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "rag:1" },
        { item_id = 17069, name = "Striker's Mark", quality = 4, slot_key = "rag:2" },
    }, RAID_START + 10)
    local first_slot = opened.open_msg.items[1].slot_key
    local second_slot = opened.open_msg.items[2].slot_key
    local closed = submit_claims_and_close(lm, opened.open_msg.batch_id, {
        { slot_key = first_slot, name = "Alex", claim = "main", lm = true, at = RAID_START + 12 },
        { slot_key = first_slot, name = "Blair", claim = "main", at = RAID_START + 13 },
        { slot_key = second_slot, name = "Casey", claim = "main", at = RAID_START + 14 },
        { slot_key = second_slot, name = "Devon", claim = "main", at = RAID_START + 15 },
    }, RAID_START + 20)

    local rx = SyncBus.new_receiver()
    local sent = 0
    for _, ev in ipairs(closed.awards_to_send) do
        sent = sent + 1
        assert(Store.on_remote_award(follower, from_alex(rx, SyncBus.encode_award(ev, "m" .. sent)), "Alex"))
    end

    -- The old writer gives the later item first, and the follower sees the delivery.
    local given = Store.on_item_given(lm, { item_id = 17069, name = "Striker's Mark", to = "Casey", how = "trade", slot_key = second_slot }, RAID_START + 40)
    assert(Store.on_remote_given(follower, from_alex(rx, SyncBus.encode_given(given.event, "g1")), "Alex"))
    equal(follower.night_by_slot[second_slot].status, "given")

    -- Blair takes over loot and gives the earlier item. It books before the later award, so the later award needs a correction.
    Store.set_role(follower, "deciding", "Blair", true)
    Store.on_item_given(follower, { item_id = 17063, name = "Band of Accuria", to = "Alex", how = "trade", slot_key = first_slot }, RAID_START + 50)

    local awards = events_of(follower, "award", second_slot)
    equal(#awards, 1, "the new writer sends one correction for the later award")
    equal(awards[1].revision, 2, "the correction has the next revision after the decision of the old writer")
    equal(awards[1].winner, closed.awards_to_send[2].winner)
    local rec = follower.night_by_slot[second_slot]
    equal(rec.award_revision, 2, "the follower counts on from the revision of the last award that it saw")
end)

test("a remote claim and the loot master's own claim after closes_at are refused when the tick has not closed the window yet", function()
    local st = deciding_store(sample_data({}), {"Alex", "Blair"})

    Store.on_loot_opened(st, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "late:1" },
    }, RAID_START + 10)
    local closes_at = st.claim_window.closes_at
    equal(st.claim_window.status, "open")

    local claim = { kind = "claim", batch_id = st.claim_window.batch_id, slot_key = "late:1", choice = "main", reason = "" }
    local ok_remote, err_remote = Store.on_remote_claim(st, claim, "Blair", closes_at)
    equal(ok_remote, false, "a claim at closes_at is late")
    equal(err_remote, "window_closed")
    local ok_self, err_self = Store.set_lm_claim(st, "late:1", "main", "", closes_at + 1)
    equal(ok_self, false, "the loot master's own late claim is refused")
    equal(err_self, "window_closed")

    -- One second before the close both claims still count.
    assert(Store.on_remote_claim(st, claim, "Blair", closes_at - 1))
    assert(Store.set_lm_claim(st, "late:1", "offspec", "", closes_at - 1))
end)

test("claim privacy: the claim target is the authorized writer, never this client, and the open choices go to a writer that has not got them", function()
    local raider = assert(Store.init(nil, nil))
    Store.sync_role(raider, raid_context("Casey", 0, "Alex", true, { alex = 2, blair = 1, casey = 0 }), RAID_START)
    equal(Store.claim_target(raider), "Alex", "the target is the current writer")

    local open_msg = { kind = "open", batch_id = "rag", boss = "Ragnaros", window_sec = 30, opened_at = RAID_START + 10,
        items = { { slot_key = "rag:1", item_id = 17069, name = "Striker's Mark", quality = 4, prized = true } } }
    assert(Store.on_remote_open(raider, open_msg, "Alex", RAID_START + 10))
    Store.evaluate_raider_items(raider, "HUNTER", function() return { class_id = 2, subclass_id = 2, equip_loc = "INVTYPE_RANGED" } end, RAID_START + 11)
    local claim = assert(Store.choose_raider_claim(raider, "rag:1", "main"))
    equal(claim.choice, "main")

    equal(#Store.claims_for_writer(raider, "Alex"), 1, "nothing is marked as sent yet")
    Store.note_claim_sent(raider, "rag:1", "Alex", "main")
    equal(#Store.claims_for_writer(raider, "Alex"), 0, "the writer has it")
    Store.choose_raider_claim(raider, "rag:1", "pass")
    equal(Store.claims_for_writer(raider, "Alex")[1].choice, "pass", "a choice that changed after the send is due again")
    Store.choose_raider_claim(raider, "rag:1", "main")
    equal(#Store.claims_for_writer(raider, "Alex"), 0, "the same choice again is not due")
    equal(#Store.claims_for_writer(raider, "Alex", true), 1, "all = true sends it again (a handoff)")
    equal(#Store.claims_for_writer(raider, "Blair"), 1, "a new writer has not got it")

    -- A repeat of the open from the same writer keeps the record of what was sent.
    assert(Store.on_remote_open(raider, open_msg, "Alex", RAID_START + 12))
    equal(raider.raider_window.claims_sent["rag:1"].to, "alex")
    equal(raider.raider_window.choices["rag:1"], "main", "the choice stays through the repeat")
    Store.evaluate_raider_items(raider, "HUNTER", function() return { class_id = 2, subclass_id = 2, equip_loc = "INVTYPE_RANGED" } end, RAID_START + 13)
    equal(raider.raider_window.status, "open")

    -- The handoff moves the target; the closed window sends nothing.
    equal(Store.on_remote_handoff(raider, { kind = "handoff", from = "Alex", to = "Blair", at = RAID_START + 30 }, "Blair"), true)
    equal(Store.claim_target(raider), "Blair", "after the handoff the target is the new writer")
    equal(#Store.claims_for_writer(raider, "Blair"), 1, "the new writer gets the open choice")
    raider.raider_window.status = "closed"
    equal(#Store.claims_for_writer(raider, "Blair", true), 0, "a closed window has nothing to send")

    open_msg.batch_id = "next-boss"
    open_msg.opened_at = RAID_START - 5
    assert(Store.on_remote_open(raider, open_msg, "Blair", RAID_START + 31), "the new writer has a slower clock")

    local writer = assert(Store.init(nil, nil))
    Store.sync_role(writer, { in_raid = true, self_name = "Alex", self_rank = 2, master_looter = "Alex", master_looter_online = true, raid_leader = "Alex", raid_leader_online = true }, RAID_START)
    equal(Store.claim_target(writer), nil, "the writer sends no claim to itself")
end)

test("claim privacy: the automatic Pass for an item that this class cannot use goes to a new writer too, in a window that shows other items or none", function()
    local raider = assert(Store.init(nil, nil))
    Store.sync_role(raider, raid_context("Casey", 0, "Alex", true, { alex = 2, blair = 1, casey = 0 }), RAID_START)
    local open_msg = { kind = "open", batch_id = "rag", boss = "Ragnaros", window_sec = 30, opened_at = RAID_START + 10,
        items = {
            { slot_key = "rag:1", item_id = 17069, name = "Striker's Mark", quality = 4, prized = true },
            { slot_key = "rag:2", item_id = 17070, name = "Staff", quality = 4, prized = false },
        } }
    assert(Store.on_remote_open(raider, open_msg, "Alex", RAID_START + 10))
    local lookup = function(item_id)
        if item_id == 17069 then return { class_id = 2, subclass_id = 2, equip_loc = "INVTYPE_RANGED" } end
        return { class_id = 4, subclass_id = 4, equip_loc = "INVTYPE_WAIST" }
    end
    local evaluated = Store.evaluate_raider_items(raider, "HUNTER", lookup, RAID_START + 11)
    equal(#evaluated.claims_to_send, 1, "one automatic Pass for the item that the class cannot use")
    equal(evaluated.claims_to_send[1].reason, "unusable")
    local passed_slot = evaluated.claims_to_send[1].slot_key
    Store.note_claim_sent(raider, passed_slot, "Alex", "pass")
    local usable_slot = passed_slot == "rag:1" and "rag:2" or "rag:1"
    Store.choose_raider_claim(raider, usable_slot, "main")

    equal(#Store.claims_for_writer(raider, "Alex"), 1, "the old writer has the automatic Pass and gets only the open choice")

    -- A new writer has none of them: the manual choice and the automatic Pass both go to it.
    local pending = Store.claims_for_writer(raider, "Blair")
    equal(#pending, 2, "the new writer gets the choice and the automatic Pass")
    local by_slot = {}
    for _, claim in ipairs(pending) do by_slot[claim.slot_key] = claim end
    equal(by_slot[usable_slot].choice, "main")
    equal(by_slot[passed_slot].choice, "pass")
    equal(by_slot[passed_slot].reason, "unusable")
    -- Blair has no window yet, so a send to Blair is not recorded: the open of Blair sends the choices again.
    equal(Store.on_remote_handoff(raider, { kind = "handoff", from = "Alex", to = "Blair", at = RAID_START + 15 }, "Blair"), true)
    Store.note_claim_sent(raider, passed_slot, "Blair", "pass")
    Store.note_claim_sent(raider, usable_slot, "Blair", "main")
    equal(#Store.claims_for_writer(raider, "Blair"), 2, "a send before the window of the new writer opens is not recorded")

    -- The new writer opens the same batch: it gets both once, and the automatic Pass is not lost with the open.
    assert(Store.on_remote_open(raider, open_msg, "Blair", RAID_START + 20))
    Store.evaluate_raider_items(raider, "HUNTER", lookup, RAID_START + 21)
    equal(#Store.claims_for_writer(raider, "Blair"), 2, "the open of the new writer finds both due")
    Store.note_claim_sent(raider, passed_slot, "Blair", "pass")
    Store.note_claim_sent(raider, usable_slot, "Blair", "main")
    equal(#Store.claims_for_writer(raider, "Blair"), 0, "sent once to each writer")
    equal(#Store.claims_for_writer(raider, "Alex"), 2, "a writer that did not get the record again would get both")

    -- A window with no item that this class can use shows nothing, and its writer still gets every automatic Pass.
    local only = assert(Store.init(nil, nil))
    Store.sync_role(only, { in_raid = true, self_name = "Casey", self_rank = 0, master_looter = "Alex", master_looter_online = true, raid_leader = "Alex", raid_leader_online = true, member_ranks = { alex = 2, casey = 0 } }, RAID_START)
    assert(Store.on_remote_open(only, { kind = "open", batch_id = "only", boss = "Boss", window_sec = 30, opened_at = RAID_START + 10,
        items = { { slot_key = "only:1", item_id = 17070, name = "Staff", quality = 4, prized = false } } }, "Alex", RAID_START + 10))
    local filtered = Store.evaluate_raider_items(only, "HUNTER", lookup, RAID_START + 11)
    equal(#filtered.claims_to_send, 1)
    equal(only.raider_window.status, "filtered_all")
    equal(#Store.claims_for_writer(only, "Blair"), 1, "the automatic Pass of a window with no visible item goes to a new writer")
    local _, _, closed = Store.tick(only, only.raider_window.closes_at)
    equal(closed, true, "a spectator window also closes on time")
    equal(#Store.claims_for_writer(only, "Blair"), 0, "a closed window sends no automatic Pass")
end)

test("N2: a raider with an old addon is a proxy candidate marked old, and the proxy claim for that raider counts", function()
    local data = sample_data({})
    data.awards = {}
    local st = assert(Store.init(nil, data))
    Store.set_role(st, "deciding", "Alex", true)
    Store.on_roster_update(st, { { name = "Alex", online = true }, { name = "Blair", online = true }, { name = "Casey", online = true } }, RAID_START, true)
    Store.on_remote_presence(st, { addon_version = "0.5.0", has_data = false }, "Casey", RAID_START + 1)
    equal(Store.on_remote_legacy(st, { kind = "legacy", tag = "P", addon_version = "0.4.2" }, "Blair", RAID_START + 2), true)
    Store.on_loot_opened(st, "Ragnaros", { { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "old:1" } }, RAID_START + 10)

    local sum = Store.claim_window_summary(st, RAID_START + 11)
    equal(sum.without_addon_count, 1, "the old addon is no current addon")
    equal(sum.proxy_candidates[1].name, "Blair")
    equal(sum.proxy_candidates[1].old_addon, true, "and it is marked, so the loot master knows why")
    equal(sum.waiting_for, 2, "the loot master does not wait for a raider who cannot answer")

    local result = assert(Store.set_proxy_claim(st, "old:1", "Blair", "main", RAID_START + 12))
    equal(result.mode, "collecting")
    equal(st.claim_window.claims_by_slot["old:1"]["blair"].source, "lm_proxy")
    equal(Store.on_remote_legacy(st, { kind = "legacy", tag = "P", addon_version = "0.4.2" }, "", RAID_START + 13), false, "a presence with no sender is nothing")
end)

test("Rule 12: an item that Data.lua maps to a closed season changes no local ledger, holds no later item and is not a won copy", function()
    local data = sample_data({})
    -- The open season is 3. Band of Accuria belongs to the closed season 2, and Striker's Mark to the open season.
    data.item_seasons = { { item_id = 17063, season_id = 2 }, { item_id = 17069, season_id = 3 } }
    local st = assert(Store.init(nil, data))
    Store.set_role(st, "deciding", "Alex", true)
    Store.on_roster_update(st, { { name = "Alex", online = true }, { name = "Blair", online = true } }, RAID_START, true)

    Store.on_loot_opened(st, "Boss 1", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "b1:1" },
    }, RAID_START + 10)
    local closed = submit_claims_and_close(st, "b1", {
        { slot_key = "b1:1", lm = true, claim = "main" }, { slot_key = "b1:1", name = "Blair", claim = "main" },
    }, RAID_START + 12)
    -- Item 3b: the addon treats the item as the bot does. It names no winner and directs no delivery: the officers record it by hand.
    equal(closed.awards_to_send[1].winner, nil, "no winner for an item of a closed season")
    equal(closed.awards_to_send[1].ledger, nil)
    equal(st.night_by_slot["b1:1"].status, "no_claims", "no give_to: the loot master is not asked to give it")
    equal(st.night_by_slot["b1:1"].unclaimed, false, "and it is not shown as unclaimed")

    Store.on_item_given(st, { item_id = 17063, name = "Band of Accuria", to = "Alex", how = "master_loot" }, RAID_START + 15)
    equal(st.night_by_slot["b1:1"].status, "no_claims", "a delivery of it is no wrong recipient")
    equal(Rule.credit_text(st.confirmed_ledgers.prized.by_key.alex.credit), "0", "the closed season item changes no credit")
    equal(Rule.credit_text(st.confirmed_ledgers.prized.by_key.blair.credit), "0")
    equal(st.confirmed_ledgers.prized.by_key.alex.turn, 1, "and no turn")
    equal(st.local_ledger_revision, 57, "and no revision")

    -- The next item is decided from the ledgers as they are: Alex still leads, from the revision of Data.lua.
    Store.on_loot_opened(st, "Boss 2", {
        { item_id = 17069, name = "Striker's Mark", quality = 4, slot_key = "b2:1" },
    }, RAID_START + 20)
    local open = submit_claims_and_close(st, "b2", {
        { slot_key = "b2:1", lm = true, claim = "main" }, { slot_key = "b2:1", name = "Blair", claim = "main" },
    }, RAID_START + 21)
    equal(open.awards_to_send[1].winner, "Alex")
    equal(open.awards_to_send[1].ledger_revision, 57)

    -- The item of the open season books.
    Store.on_item_given(st, { item_id = 17069, name = "Striker's Mark", to = "Alex", how = "master_loot" }, RAID_START + 25)
    equal(st.local_ledger_revision, 59)
end)

test("Item 3a: an item that Data.lua maps to a closed season by name only is a closed-season item too", function()
    local data = sample_data({})
    data.item_seasons = { { name = "Band of Accuria", season_id = 2 } }
    local ok = Rule.validate_data(data)
    equal(ok, true, "a mapping by name is valid")
    local st = assert(Store.init(nil, data))
    Store.set_role(st, "deciding", "Alex", true)
    Store.on_roster_update(st, { { name = "Alex", online = true }, { name = "Blair", online = true } }, RAID_START, true)
    Store.on_loot_opened(st, "Boss 1", { { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "b1:1" } }, RAID_START + 10)
    local closed = submit_claims_and_close(st, "b1", {
        { slot_key = "b1:1", lm = true, claim = "main" }, { slot_key = "b1:1", name = "Blair", claim = "main" },
    }, RAID_START + 12)
    equal(closed.awards_to_send[1].winner, nil, "no winner")
    Store.on_item_given(st, { item_id = 17063, name = "Band of Accuria", to = "Alex", how = "master_loot" }, RAID_START + 15)
    equal(st.local_ledger_revision, 57, "and no booking")
    equal(Rule.credit_text(st.confirmed_ledgers.prized.by_key.alex.credit), "0")
end)

-- Item 3b: a closed-season award has no winner and no delivery on every client: a follower and a reloaded writer treat it as the writer did.
local function closed_season_writer(data)
    local lm = assert(Store.init(nil, data, { seed_time = 11 }))
    Store.set_role(lm, "deciding", "Alex", true)
    Store.on_roster_update(lm, { { name = "Alex", online = true }, { name = "Blair", online = true } }, RAID_START, true)
    Store.on_loot_opened(lm, "Boss 1", { { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "b1:1" } }, RAID_START + 10)
    local closed = submit_claims_and_close(lm, "b1", {
        { slot_key = "b1:1", lm = true, claim = "main" }, { slot_key = "b1:1", name = "Blair", claim = "main" },
    }, RAID_START + 12)
    return lm, closed
end

test("Item 3b: a follower shows a closed-season award as the writer does and a delivery of it is no wrong recipient, also with a Data.lua that has no mapping", function()
    local data = sample_data({})
    data.item_seasons = { { item_id = 17063, season_id = 2 } }
    local lm, closed = closed_season_writer(data)
    equal(lm.night_by_slot["b1:1"].closed_season, true, "the writer marks the item")

    local with_mapping = sample_data({})
    with_mapping.item_seasons = { { item_id = 17063, season_id = 2 } }
    local followers = {}
    for label, follower_data in pairs({ stale = sample_data({}), mapped = with_mapping }) do
        local follower = assert(Store.init(nil, follower_data, { seed_time = 22 }))
        Store.set_role(follower, "following", "Alex", true)
        Store.on_roster_update(follower, { { name = "Alex", online = true }, { name = "Blair", online = true } }, RAID_START, true)
        local rx = SyncBus.new_receiver()
        assert(Store.on_remote_award(follower, from_alex(rx, SyncBus.encode_award(closed.awards_to_send[1], "m1", lm.night_by_slot["b1:1"].closed_season == true)), "Alex"))
        local rec = follower.night_by_slot["b1:1"]
        equal(rec.status, "no_claims", label .. ": no winner and no give_to")
        equal(rec.unclaimed, false, label .. ": not shown as unclaimed")
        equal(rec.closed_season, true, label .. ": marked as a closed-season item")
        followers[label] = { follower = follower, rx = rx }
    end

    local given = Store.on_item_given(lm, { item_id = 17063, name = "Band of Accuria", to = "Alex", how = "master_loot", slot_key = "b1:1" }, RAID_START + 15)
    for label, entry in pairs(followers) do
        Store.on_remote_given(entry.follower, from_alex(entry.rx, SyncBus.encode_given(given.event, "g-" .. label)), "Alex")
        equal(entry.follower.night_by_slot["b1:1"].status, "no_claims", label .. ": the writer's delivery is no wrong recipient")
    end
end)

test("Item 3b: a writer that reloads its saved file shows a delivered closed-season item as before, not as a wrong recipient", function()
    local data = sample_data({})
    data.item_seasons = { { item_id = 17063, season_id = 2 } }
    local lm = closed_season_writer(data)
    Store.on_item_given(lm, { item_id = 17063, name = "Band of Accuria", to = "Alex", how = "master_loot", slot_key = "b1:1" }, RAID_START + 15)
    equal(lm.night_by_slot["b1:1"].status, "no_claims")

    local reloaded = assert(Store.init(lm.db, data))
    local rec = reloaded.night_by_slot["b1:1"]
    equal(rec.status, "no_claims", "a reload keeps the closed-season status")
    equal(rec.closed_season, true)
    equal(rec.actual_recipient, "Alex", "the delivery is still known")
    equal(rec.unclaimed, false)
end)

test("Rule 12: a Data.lua with a wrong item_seasons list is invalid", function()
    for _, bad in ipairs({ "x", { { item_id = 0, season_id = 2 } }, { { item_id = 17063 } }, { { item_id = 17063, season_id = "2" } }, { { name = "", season_id = 2 } }, { { name = 5, season_id = 2 } }, { { season_id = 2 } } }) do
        local data = sample_data({})
        data.item_seasons = bad
        local ok, err = Rule.validate_data(data)
        equal(ok, false)
        equal(err, "invalid_item_seasons")
    end
end)

local function craft_store(data)
    local state = assert(Store.init(nil, data or sample_data(), {now = RAID_START}))
    local crafts = Crafts.new_session(state.db.crafts, "Alex", "Forever", 0, RAID_START)
    Crafts.set_roster(crafts, {key = "forever:tiger team", name = "Tiger Team", officer = true,
        members = {["alex-forever"] = {name = "Alex-Forever", officer = true},
            ["blair-forever"] = {name = "Blair-Forever", officer = false}}}, RAID_START)
    return state, crafts
end

test("craft migration keeps old records and ignores a malformed download", function()
    local raw = sample_data()
    raw.crafts = {v = 1, dictionary = false, rows = true}
    local db = {schema = 2, install_id = "previous-install-123456", outbox = {{kind = "roster", seq = 1, at = RAID_START}}}
    local state = assert(Store.init(db, raw, {now = RAID_START}))
    equal(state.sync_status, "synced")
    equal(state.craft_download, nil)
    equal(state.db.next_seq, 2)
    equal(state.db.outbox[1].kind, "roster")
    equal(state.db.crafts.v, 1)
    assert(next(state.db.crafts.own) == nil and next(state.db.crafts.guilds) == nil and next(state.db.crafts.pending) == nil)
end)

test("retained receipts do not block a guild scan and pending loot keeps its space", function()
    local state, crafts = craft_store()
    for i = 1, state.max_outbox - 64 do
        Store.push_event(state, "roster", {members = {}}, RAID_START)
    end
    equal(Store.queue_guild_roster(state, crafts, RAID_START), false)
    state.db.acked_seq = state.db.next_seq - 1
    equal(Store.queue_guild_roster(state, crafts, RAID_START), true)
    equal(#state.db.outbox, state.max_outbox - 63)
end)

test("an officer queues a roster without known levels as names only, once, and again only after a change or six hours", function()
    local state, crafts = craft_store()
    local now = RAID_START
    equal(Store.queue_guild_roster(state, crafts, now), true)
    local event = state.db.outbox[#state.db.outbox]
    equal(event.kind, "guild_roster")
    equal(event.guild, "Tiger Team")
    equal(event.count, 2)
    equal(table.concat(event.names, ","), "Alex,Blair")
    equal(event.raid_id, nil)
    equal(Store.queue_guild_roster(state, crafts, now + 1), false, "an unacknowledged event waits")
    state.db.acked_seq = event.seq
    equal(Store.queue_guild_roster(state, crafts, now + 60), false, "the same roster is not sent again")
    crafts.roster.members["casey-forever"] = {name = "Casey-Forever", officer = false}
    equal(Store.queue_guild_roster(state, crafts, now + 60), false, "a change waits ten minutes")
    equal(Store.queue_guild_roster(state, crafts, now + 700), true)
    state.db.acked_seq = state.db.outbox[#state.db.outbox].seq
    equal(Store.queue_guild_roster(state, crafts, now + 700 + 6 * 3600), true, "the same roster repeats after six hours")
end)

test("the guild roster carries levels in name order, drops bad ones to 0 and omits the array when none is known", function()
    local state, crafts = craft_store()
    equal(Store.queue_guild_roster(state, crafts, RAID_START), true)
    local plain = state.db.outbox[#state.db.outbox]
    equal(plain.levels, nil, "no level known: no array")
    equal(plain.count, 2)

    local second_state, second = craft_store()
    local m = second.roster.members
    m["alex-forever"].level = 60
    m["blair-forever"].level = 61
    m["casey-forever"] = {name = "Casey-Forever", officer = false, level = 7}
    m["drew-forever"] = {name = "Drew-Forever", officer = false, level = 12.5}
    m["eli-forever"] = {name = "Eli-Forever", officer = false, level = "60"}
    m["fay-forever"] = {name = "Fay-Forever", officer = false}
    m["gus-forever"] = {name = "Gus-Forever", officer = false, level = 0 / 0}
    m["hal-forever"] = {name = "Hal-Forever", officer = false, level = 1}
    equal(Store.queue_guild_roster(second_state, second, RAID_START), true)
    local event = second_state.db.outbox[#second_state.db.outbox]
    equal(table.concat(event.names, ","), "Alex,Blair,Casey,Drew,Eli,Fay,Gus,Hal")
    equal(table.concat(event.levels, ","), "60,0,7,0,0,0,0,1")
    equal(event.count, #event.levels)

    second_state.db.acked_seq = event.seq
    m["casey-forever"].level = 8
    equal(Store.queue_guild_roster(second_state, second, RAID_START + 60), false, "a level change waits ten minutes")
    equal(Store.queue_guild_roster(second_state, second, RAID_START + 700), true)
    equal(second_state.db.outbox[#second_state.db.outbox].levels[3], 8)
end)

test("a roster that reloads keeps its session and carries the new levels", function()
    local _, crafts = craft_store()
    crafts.download_complete = true
    local function roster(level)
        return {key = "forever:tiger team", name = "Tiger Team", officer = true,
            members = {["alex-forever"] = {name = "Alex-Forever", officer = true, level = level},
                ["blair-forever"] = {name = "Blair-Forever", officer = false, level = 40}}}
    end
    Crafts.set_roster(crafts, roster(59), RAID_START)
    equal(crafts.roster.members["alex-forever"].level, 59)
    crafts.download_complete = true
    Crafts.set_roster(crafts, roster(60), RAID_START + 30)
    equal(crafts.roster.members["alex-forever"].level, 60)
    equal(crafts.download_complete, true, "a level change is not a roster change")
end)

test("the guild roster is not queued for a raider, an unsynced addon, another guild or an empty roster", function()
    local state, crafts = craft_store()
    crafts.roster.officer = false
    equal(Store.queue_guild_roster(state, crafts, RAID_START), false)
    crafts.roster.officer = true
    crafts.roster.name = "Other Guild"
    equal(Store.queue_guild_roster(state, crafts, RAID_START), false)
    crafts.roster.name = "Tiger Team"
    crafts.roster.members = {}
    equal(Store.queue_guild_roster(state, crafts, RAID_START), false)
    crafts.roster = nil
    equal(Store.queue_guild_roster(state, crafts, RAID_START), false)
    local unsynced = assert(Store.init(nil, nil, {now = RAID_START}))
    local _, session = craft_store()
    equal(Store.queue_guild_roster(unsynced, session, RAID_START), false)
    equal(#state.db.outbox, 0)
end)

test("an officer queues one sequence for an owner scan, including after restart or acknowledgement", function()
    local state, crafts = craft_store()
    local now = RAID_START
    local event = assert(Crafts.observation({op = "rank", profession = "mining", skill = 225, max_skill = 300}, "Blair-Forever", now))
    assert(Crafts.merge(crafts.cache, "blair-forever", event, "owner"))
    equal(Store.defer_craft(state, crafts, event, "officer", now), false)
    equal(Store.defer_craft(state, crafts, event, "download", now), false)
    assert(Store.defer_craft(state, crafts, event, "owner", now))
    equal(Store.flush_crafts(state, crafts, now), 1)
    equal(state.db.outbox[1].character, "Blair")
    equal(state.db.outbox[1].hash, "1cb4ec8b")
    equal(state.db.outbox[1].seq, 1)
    state.db.acked_seq = 1
    state = assert(Store.init(state.db, sample_data(), {now = now + 1}))
    Store.defer_craft(state, crafts, event, "owner", now + 1)
    equal(Store.flush_crafts(state, crafts, now + 1), 0)
    equal(#state.db.outbox, 1)
    equal(state.db.next_seq, 2)
end)

test("downloaded rank and book cutoffs suppress stale owner events", function()
    local data = sample_data()
    data.crafts = {v = 1, complete = false, dictionary = {}, rows = {
        {"Blair Vale", "mining", 225, 300, RAID_START, "1cb4ec8b", 0, "", 0, "-"},
        {"Blair Vale", "tailoring", 0, 0, 0, "", 0, "", RAID_START + 1, "-"},
    }}
    local state, crafts = craft_store(data)
    assert(state.craft_download)
    local rank = assert(Crafts.observation({op = "rank", profession = "mining", skill = 225, max_skill = 300}, "Blair-Forever", RAID_START))
    local book = assert(Crafts.observation({op = "book", profession = "tailoring", recipes = {}}, "Blair-Forever", RAID_START))
    for _, event in ipairs({rank, book}) do
        assert(Crafts.merge(crafts.cache, "blair-forever", event, "owner"))
        assert(Store.defer_craft(state, crafts, event, "owner", RAID_START))
    end
    equal(Store.flush_crafts(state, crafts, RAID_START + 2), 0)
    equal(Store.deferred_crafts(state), 0)
end)

test("outbox backpressure defers craft scans without losing loot or allocating sequence gaps", function()
    local state, crafts = craft_store()
    local now = RAID_START
    for i = 1, 386 do Store.push_event(state, "roster", {members = {}}, now) end
    local event = assert(Crafts.observation({op = "rank", profession = "mining", skill = 225, max_skill = 300}, crafts.name, now))
    local _, shared = Crafts.record_scan(crafts, event)
    assert(shared)
    assert(Store.defer_craft(state, crafts, event, "self", now))
    equal(Store.flush_crafts(state, crafts, now), 0)
    equal(Store.deferred_crafts(state), 1)
    equal(state.db.next_seq, 387)
    Store.push_event(state, "given", {name = "Test item", to = "Alex"}, now)
    equal(state.db.outbox[387].seq, 387)
    for i = 1, 386 do equal(state.db.outbox[i].kind, "roster") end
    Crafts.set_sharing(crafts, false, now + 1)
    local _, private = Crafts.record_scan(crafts, assert(Crafts.observation({op = "book", profession = "tailoring",
        recipes = {{recipe_name = "Private cloth"}}}, crafts.name, now + 2)))
    equal(private, nil)
    equal(Store.flush_crafts(state, crafts, now + 3), 0)
    equal(Store.deferred_crafts(state), 0)
    equal(#Crafts.search(crafts, "Private cloth", nil, now + 3), 1)
    equal(crafts.cache[crafts.key].tailoring, nil)
end)

test("craft admission limits both unacknowledged count and bytes", function()
    for _, large in ipairs({false, true}) do
        local state, crafts = craft_store()
        local recipes = {}
        if large then
            for i = 1, 240 do recipes[i] = {recipe_name = string.rep("É", 60), recipe_id = i, item_name = string.rep("x", 120)} end
        end
        for i = 1, 68 do
            local name = "Crafter" .. i .. "-Forever"
            local owner = name:lower()
            crafts.roster.members[owner] = {name = name, officer = false}
            local ev = assert(Crafts.observation({op = "book", profession = "tailoring", recipes = recipes}, name, RAID_START))
            assert(Crafts.merge(crafts.cache, owner, ev, "owner"))
            assert(Store.defer_craft(state, crafts, ev, "owner", RAID_START))
        end
        local admitted = Store.flush_crafts(state, crafts, RAID_START)
        local bytes = 0
        for _, ev in ipairs(state.db.outbox) do bytes = bytes + Crafts.event_bytes(ev) end
        assert(bytes <= 1024 * 1024)
        if large then assert(admitted > 1 and admitted < 64) else equal(admitted, 64) end
        equal(Store.deferred_crafts(state), 68 - admitted)
        equal(state.db.next_seq, admitted + 1)
    end
end)

test("two fresh installs in the same second never share an install id", function()
    local seen = {}
    for i = 1, 50 do
        local st = assert(Store.init(nil, sample_data({}), { seed_time = RAID_START }))
        assert(not seen[st.db.install_id], "same-second install id repeated")
        seen[st.db.install_id] = true
    end
    local a = assert(Store.init(nil, sample_data({}), { seed_time = RAID_START, install_entropy = 1 }))
    local b = assert(Store.init(nil, sample_data({}), { seed_time = RAID_START, install_entropy = 2 }))
    assert(a.db.install_id ~= b.db.install_id)
    assert(#a.db.install_id >= 16)
end)

test("raid events carry the raid_id and package_id of the package; other events do not", function()
    local data = sample_data({})
    data.package_id = "p512-3"
    local st = assert(Store.init(nil, data, { now = RAID_START, seed_time = RAID_START }))
    local roster = Store.push_event(st, "roster", { members = { { name = "Alex" } } }, RAID_START)
    equal(roster.raid_id, 512)
    equal(roster.package_id, "p512-3")
    local crafts = Store.push_event(st, "crafts", { op = "rank" }, RAID_START)
    equal(crafts.raid_id, nil)
    equal(crafts.package_id, nil)
    local bare = assert(Store.init(nil, nil, { now = RAID_START, seed_time = RAID_START }))
    equal(Store.push_event(bare, "roster", { members = {} }, RAID_START).raid_id, nil)
end)

test("a Data.lua with no package_id leaves the raid events unbound: the raid id alone is not trusted", function()
    local st = assert(Store.init(nil, sample_data({}), { now = RAID_START, seed_time = RAID_START }))
    local roster = Store.push_event(st, "roster", { members = { { name = "Alex" } } }, RAID_START)
    equal(roster.raid_id, nil)
    equal(roster.package_id, nil)
end)

test("a reload does not recover the events of another raid", function()
    local data = sample_data({})
    data.package_id = "p512-3"
    local st = assert(Store.init(nil, data, { now = RAID_START, seed_time = RAID_START }))
    local other = Store.push_event(st, "handoff", { to = "Blair" }, RAID_START + 60)
    other.raid_id = 777
    local own = Store.push_event(st, "handoff", { to = "Casey" }, RAID_START + 120)
    local legacy = Store.push_event(st, "roster", { members = { { name = "Alex" } } }, RAID_START + 180)
    legacy.raid_id = nil
    local reloaded = assert(Store.init(st.db, data, { now = RAID_START + 200, seed_time = RAID_START }))
    equal(own.raid_id, 512)
    equal(reloaded.last_handoff.to, "Casey")
    assert(reloaded.last_emitted_roster_sig ~= nil, "an older event with no raid_id still replays")
    local only_other = assert(Store.init({ schema = 2, install_id = st.db.install_id, next_seq = 3, acked_seq = 0, acked_at = {}, outbox = { other } }, data, { now = RAID_START + 200 }))
    equal(only_other.last_handoff, nil)
end)

test("the fallback loot scope names the install and the raid", function()
    local a = assert(Store.init(nil, sample_data({}), { seed_time = RAID_START, install_entropy = 1 }))
    local b = assert(Store.init(nil, sample_data({}), { seed_time = RAID_START, install_entropy = 2 }))
    assert(Store.loot_scope(a) ~= Store.loot_scope(b))
    assert(Store.loot_scope(a):find("-512", 1, true))
    equal(Store.loot_scope(nil), nil)
end)

local function unclaimed_trade_state(extra)
    local data = sample_data({})
    data.item_seasons = { { item_id = 19137, season_id = 2 } }
    for i = 1, #(extra or {}) do data.awards[#data.awards + 1] = extra[i] end
    local st = assert(Store.init(nil, data))
    Store.set_role(st, "deciding", "Alex", true)
    Store.on_roster_update(st, {
        { name = "Alex", online = true }, { name = "casey", online = true }, { name = "Blair", online = true },
        { name = "Stranger", online = true }, { name = "AltAlex", online = true }, { name = "Blair", online = true },
    }, RAID_START, true)
    -- Three copies of one item: the first two have no claims, the third goes to Blair.
    Store.on_loot_opened(st, "Boss", {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "tr:1" },
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "tr:2" },
        { item_id = 19137, name = "Onslaught Girdle", quality = 4, slot_key = "tr:3" },
    }, RAID_START + 10)
    Store.close_claim_window(st, "manual", RAID_START + 20)
    return st
end

test("loot master view covers idle, takeover, collecting, give, custody, trade and no action", function()
    local now = RAID_START + 25
    local state = assert(Store.init(nil, sample_data({})))
    equal(Store.loot_master_view(state, now).phase, "idle")
    state.can_take_over = true
    equal(Store.loot_master_view(state, now).phase, "takeover")
    local st = unclaimed_trade_state()
    local view = Store.loot_master_view(st, now)
    equal(view.phase, "decided")
    equal(view.items[1].action.kind, "trade")
    equal(view.items[3].action.kind, "none")
    local rec = st.active_batch[1]
    rec.status, rec.winner = "give_to", "Blair"
    equal(Store.loot_master_view(st, now).items[1].action.kind, "give")
    rec.winner_online = false
    assert(Store.loot_master_view(st, now).items[1].can_reassign)
    st.chain_by_key[rec.slot_key] = {custody = false}
    local hold_action = Store.loot_master_view(st, now).items[1].action
    equal(hold_action.kind, "custody"); equal(hold_action.label, "Hold item")
    st.chain_by_key[rec.slot_key] = {custody = true}
    local action = Store.loot_master_view(st, now).items[1].action
    equal(action.kind, "custody"); equal(action.label, "Held"); equal(action.enabled, false)
    rec.short_reason = "Main spec, next turn."
    rec.ui_claimants = {
        {name = "Blair", is_winner = true, included = true, credit_text = "+0.50", turn = 1},
        {name = "Casey", excluded = true, reason = "already won copy in batch"},
        {name = "Drew", included = false, reason = "Equal credit, later turn."},
    }
    local mapped_view = Store.loot_master_view(st, now)
    equal(mapped_view.items[1].reason, "Winner: Main spec, lower Queue #.")
    equal(mapped_view.details.claimants[2].meta, "Already won a copy from this drop.")
    equal(mapped_view.details.claimants[3].meta, "Equal credit, higher Queue #.")
    local demo = Demo.build(now)
    local lm = assert(Store.init(nil, demo.data))
    Store.set_role(lm, "demo", demo.self_name, true)
    Store.on_roster_update(lm, demo.roster, now, true)
    Store.on_loot_opened(lm, demo.boss, demo.items, now)
    Store.set_lm_claim(lm, demo.items[1].slot_key, "main", "", now)
    local claims = Store.loot_master_view(lm, now)
    equal(claims.phase, "collecting")
    equal(claims.items[1].need, 1); equal(claims.items[1].offspec, 0)
    equal(claims.items[1].own_choice, "main")
    equal(claims.window_sec, 30)
end)

test("a loot observation on a bank copy keeps it available for a trade note after reload", function()
    local st = unclaimed_trade_state()
    Store.on_item_given(st, {slot_key = "tr:1", item_id = 17063, name = "Band of Accuria", to = "Casey", how = "loot_message"}, RAID_START + 25)
    equal(st.night_by_slot["tr:1"].status, "no_claims")
    assert(Store.record_unclaimed_trade(st, "tr:1", "Blair", RAID_START + 30))
    local copy = Store.init(st.db, sample_data({})).night_by_slot["tr:1"]
    equal(copy.actual_recipient, "Casey")
    equal(copy.reported_to, "Blair")
    equal(copy.status, "no_claims")
end)

test("an officer note for an unclaimed trade changes nothing but reported_to and one event", function()
    local st = unclaimed_trade_state()
    equal(st.night_by_slot["tr:1"].status, "no_claims")
    local recipients = Store.trade_recipients(st, "tr:1")
    equal(table.concat(recipients, ","), "Alex,AltAlex,Blair,Casey,Stranger")
    equal(#Store.trade_recipients(st, "tr:3"), 0, "a copy of a closed season is not eligible")
    equal(#Store.trade_recipients(st, "missing:1"), 0)
    local before = #st.db.outbox
    local ledgers = Rule.credit_text(st.confirmed_ledgers.ordinary.by_key.blair.credit)

    equal(Store.record_unclaimed_trade(st, "tr:1", "Outside", RAID_START + 30), nil, "not in the roster")
    equal(Store.record_unclaimed_trade(st, "tr:1", "", RAID_START + 30), nil, "empty name")
    equal(Store.record_unclaimed_trade(st, "tr:3", "Blair", RAID_START + 30), nil)
    equal(#st.db.outbox, before)

    local ev = assert(Store.record_unclaimed_trade(st, "tr:1", "blair", RAID_START + 30))
    equal(ev.kind, "given"); equal(ev.how, "manual_unclaimed"); equal(ev.to, "Blair"); equal(ev.slot_key, "tr:1")
    equal(ev.item_id, 17063); equal(ev.name, "Band of Accuria")
    equal(#st.db.outbox, before + 1)
    local rec = st.night_by_slot["tr:1"]
    equal(rec.reported_to, "Blair"); equal(rec.status, "no_claims"); equal(rec.actual_recipient, nil)
    equal(rec.winner, nil); equal(rec.ledger, nil)
    equal(st.delivered_slots["tr:1"], nil, "a note is no delivery")
    equal(Rule.credit_text(st.confirmed_ledgers.ordinary.by_key.blair.credit), ledgers)
    equal(#Store.trade_recipients(st, "tr:1"), 0, "one note per copy")
    equal(Store.record_unclaimed_trade(st, "tr:1", "Casey", RAID_START + 31), nil)
    equal(#st.db.outbox, before + 1)

    -- An identical copy keeps its own note.
    equal(table.concat(Store.trade_recipients(st, "tr:2"), ","), "Alex,AltAlex,Blair,Casey,Stranger")
    assert(Store.record_unclaimed_trade(st, "tr:2", "Casey", RAID_START + 32))
    equal(st.night_by_slot["tr:1"].reported_to, "Blair")
    equal(st.night_by_slot["tr:2"].reported_to, "Casey")

    local reloaded = assert(Store.init(st.db, sample_data({})))
    equal(reloaded.night_by_slot["tr:1"].reported_to, "Blair")
    equal(reloaded.night_by_slot["tr:2"].reported_to, "Casey")
    equal(reloaded.night_by_slot["tr:1"].status, "no_claims")
    equal(reloaded.night_by_slot["tr:1"].actual_recipient, nil)
    equal(reloaded.delivered_slots["tr:1"], nil)
end)

test("only the deciding writer of a policy raid records an unclaimed trade", function()
    local follower = unclaimed_trade_state()
    Store.set_role(follower, "following", "Blair", false)
    equal(#Store.trade_recipients(follower, "tr:1"), 0)
    equal(Store.record_unclaimed_trade(follower, "tr:1", "Casey", RAID_START + 30), nil)

    local late = unclaimed_trade_state()
    equal(Store.record_unclaimed_trade(late, "tr:1", "Casey", RAID_END + Store.RAID_DEADLINE_AFTER + 1), nil, "outside the raid window")

    local optional = unclaimed_trade_state()
    optional.data.raid.optional = true
    equal(#Store.trade_recipients(optional, "tr:1"), 0)

    local demo = assert(Store.init(nil, sample_data({})))
    Store.set_role(demo, "demo", "Alex", true)
    equal(Store.record_unclaimed_trade(demo, "tr:1", "Casey", RAID_START + 30), nil)
end)

test("a synced reported_to and a prior observation keep an unclaimed copy a note", function()
    local st = unclaimed_trade_state({
        { slot_key = "tr:1", item_id = 17063, name = "Band of Accuria", boss = "Boss", state = "delivered", given_to = "Casey", reported_to = "Blair" },
        { slot_key = "tr:2", item_id = 17063, name = "Band of Accuria", boss = "Boss", state = "delivered", given_to = "Casey" },
    })
    local first, second = st.night_by_slot["tr:1"], st.night_by_slot["tr:2"]
    equal(first.reported_to, "Blair"); equal(first.actual_recipient, "Casey")
    equal(#Store.trade_recipients(st, "tr:1"), 0, "the bot already has a note")
    equal(second.reported_to, nil)
    assert(Store.record_unclaimed_trade(st, "tr:2", "Blair", RAID_START + 30))
    equal(second.reported_to, "Blair"); equal(second.actual_recipient, "Casey", "the observation stays")
    equal(second.status, "no_claims")
end)

local function trade_reload(st, extra_characters)
    local data = sample_data({})
    data.item_seasons = { { item_id = 19137, season_id = 2 } }
    for _, ch in ipairs(extra_characters or {}) do data.characters[#data.characters + 1] = ch end
    return assert(Store.init(st.db, data))
end

test("two recipients of an unclaimed item cause no delivery conflict on the writer, follower or replay", function()
    local st = unclaimed_trade_state()
    local first = { slot_key = "tr:1", item_id = 17063, name = "Band of Accuria", to = "Casey", how = "master_loot" }
    local second = { slot_key = "tr:1", item_id = 17063, name = "Band of Accuria", to = "Blair", how = "trade" }
    assert(Store.on_item_given(st, first, RAID_START + 21))
    local later = assert(Store.on_item_given(st, second, RAID_START + 22))
    equal(later.contradiction, nil)
    equal(#st.contradictions, 0)
    equal(st.night_by_slot["tr:1"].actual_recipient, "Casey")
    Store.push_event(st, "given", second, RAID_START + 23)
    local replay = trade_reload(st)
    equal(#replay.contradictions, 0)
    equal(replay.night_by_slot["tr:1"].status, "no_claims")
    local follower = unclaimed_trade_state()
    Store.set_role(follower, "following", "Alex", true)
    assert(Store.on_remote_given(follower, first, "Alex"))
    Store.on_remote_given(follower, second, "Alex")
    equal(#follower.contradictions, 0)
    equal(follower.night_by_slot["tr:1"].actual_recipient, "Casey")
end)

local function trade_note(st, slot_key, item_id, to, at)
    return Store.push_event(st, "given", { item_id = item_id, name = "Band of Accuria", to = to, how = "manual_unclaimed", slot_key = slot_key }, at)
end

test("a trade note must follow the latest decision in time and sequence", function()
    local st = unclaimed_trade_state()
    for i, at in ipairs({ 30, 50 }) do
        local key = "tr:" .. i
        trade_note(st, key, 17063, "Blair", RAID_START + at)
        Store.push_event(st, "award", { slot_key = key, order = i, item_id = 17063, name = "Band of Accuria" }, RAID_START + 40)
        equal(trade_reload(st).night_by_slot[key].reported_to, nil)
        trade_note(st, key, 17063, "Casey", RAID_START + 60)
        equal(trade_reload(st).night_by_slot[key].reported_to, "Casey")
    end
end)

test("a replayed trade note needs its award first and the same item, a known member and an exact slot", function()
    local st = unclaimed_trade_state()
    -- Before the award exists, for another item, for a stranger, for a guest, for a slot that is not there, for a slot with a winner or a closed season.
    trade_note(st, "tr:1", 17063, "Blair", RAID_START + 1)
    trade_note(st, "tr:2", 19137, "Blair", RAID_START + 30)
    trade_note(st, "tr:2", 17063, "Stranger", RAID_START + 31)
    trade_note(st, "tr:2", 17063, "Visitor", RAID_START + 32)
    trade_note(st, "missing:1", 17063, "Blair", RAID_START + 33)
    trade_note(st, "tr:3", 19137, "Blair", RAID_START + 34)
    local re = trade_reload(st, { { name = "Visitor", member = "Visitor", class = "MAGE", role = "dps", guest = true } })
    equal(re.night_by_slot["tr:1"].reported_to, nil, "the award did not exist yet")
    equal(re.night_by_slot["tr:2"].reported_to, nil, "no valid note")
    equal(re.night_by_slot["tr:3"].reported_to, nil, "closed season")
    equal(re.night_by_slot["missing:1"], nil)
end)

test("an invalid trade note does not use up the copy for the first valid note", function()
    local st = unclaimed_trade_state()
    trade_note(st, "tr:1", 17063, "Stranger", RAID_START + 30)
    trade_note(st, "tr:1", 19137, "Casey", RAID_START + 31)
    trade_note(st, "tr:1", 17063, "casey", RAID_START + 32)
    trade_note(st, "tr:1", 17063, "Blair", RAID_START + 33)
    equal(trade_reload(st).night_by_slot["tr:1"].reported_to, "Casey")
end)

test("a pending assignment without a character stays assigned on reload", function()
    local data = sample_data({})
    data.awards[#data.awards + 1] = { slot_key = "w:1", item_id = 17063, name = "Band of Accuria", assigned = true, state = "pending" }
    local st = assert(Store.init(nil, data))
    equal(st.night_by_slot["w:1"].status, "assigned")
    equal(st.night_by_slot["w:1"].unclaimed, false)
end)

test("a replayed trade note leaves a copy with a winner, a ledger or an assignment alone", function()
    local data = sample_data({})
    data.awards[#data.awards + 1] = { slot_key = "w:1", item_id = 17063, name = "Band of Accuria", winner = "Blair", state = "pending", ledger = "prized" }
    data.awards[#data.awards + 1] = { slot_key = "w:2", item_id = 17063, name = "Band of Accuria", winner = "Blair", assigned = true, state = "delivered" }
    local st = assert(Store.init(nil, data))
    trade_note(st, "w:1", 17063, "Casey", RAID_START + 30)
    trade_note(st, "w:2", 17063, "Casey", RAID_START + 31)
    local re = assert(Store.init(st.db, data))
    equal(re.night_by_slot["w:1"].reported_to, nil)
    equal(re.night_by_slot["w:2"].reported_to, nil)
end)

test("Data.lua keeps reported_to only on an unclaimed copy of the open season", function()
    local st = unclaimed_trade_state({
        { slot_key = "d:1", item_id = 17063, name = "Band of Accuria", boss = "Boss", state = "undelivered", reported_to = "Blair" },
        { slot_key = "d:2", item_id = 17063, name = "Band of Accuria", boss = "Boss", state = "conflict", given_to = "Casey", reported_to = "Blair" },
        { slot_key = "d:3", item_id = 19137, name = "Onslaught Girdle", boss = "Boss", state = "unclaimed", reported_to = "Blair" },
        { slot_key = "d:4", item_id = 17063, name = "Band of Accuria", boss = "Boss", state = "unclaimed", reported_to = "Blair" },
    })
    equal(st.night_by_slot["d:1"].reported_to, nil, "a pending delivery is not unclaimed")
    equal(st.night_by_slot["d:2"].reported_to, nil, "a conflict is not unclaimed")
    equal(st.night_by_slot["d:3"].closed_season, true)
    equal(st.night_by_slot["d:3"].reported_to, nil, "a closed season is by hand")
    equal(st.night_by_slot["d:4"].reported_to, "Blair")
end)

test("a claimed award that replaces an unclaimed copy in replay drops the stale reported_to", function()
    local data = sample_data({})
    data.awards[#data.awards + 1] = { slot_key = "r:1", item_id = 17063, name = "Band of Accuria", boss = "Boss", state = "unclaimed", reported_to = "Blair" }
    local st = assert(Store.init(nil, data))
    Store.set_role(st, "deciding", "Alex", true)
    equal(st.night_by_slot["r:1"].reported_to, "Blair")
    Store.push_event(st, "award", { slot_key = "r:1", item_id = 17063, name = "Band of Accuria", boss = "Boss", winner = "Casey", ledger = "prized", revision = 2 }, RAID_START + 40)
    local re = assert(Store.init(st.db, data))
    equal(re.night_by_slot["r:1"].winner, "Casey")
    equal(re.night_by_slot["r:1"].reported_to, nil)
end)

test("a remote award with a winner, an assignment or a closed season drops reported_to; a remote note is no delivery", function()
    local function follower()
        local data = sample_data({})
        for _, key in ipairs({ "f:1", "f:2", "f:3", "f:4" }) do
            data.awards[#data.awards + 1] = { slot_key = key, item_id = 17063, name = "Band of Accuria", boss = "Boss", state = "unclaimed", reported_to = "Blair" }
        end
        local st = assert(Store.init(nil, data))
        Store.set_role(st, "following", "Alex", true)
        return st
    end
    local st = follower()
    local base = { item_id = 17063, name = "Band of Accuria", boss = "Boss" }
    local function award(slot_key, extra)
        local msg = { slot_key = slot_key, item_id = base.item_id, name = base.name, boss = base.boss }
        for k, v in pairs(extra) do msg[k] = v end
        return msg
    end
    assert(Store.on_remote_award(st, award("f:1", { winner = "Casey", ledger = "prized", revision = 2 }), "Alex"))
    assert(Store.on_remote_award(st, award("f:2", { winner = "Casey", assigned = true }), "Alex"))
    assert(Store.on_remote_award(st, award("f:3", { closed_season = true }), "Alex"))
    assert(Store.on_remote_award(st, award("f:4", { revision = 2 }), "Alex"))
    equal(st.night_by_slot["f:1"].reported_to, nil)
    equal(st.night_by_slot["f:2"].reported_to, nil)
    equal(st.night_by_slot["f:3"].reported_to, nil)
    equal(st.night_by_slot["f:4"].reported_to, "Blair", "still unclaimed")

    local f2 = follower()
    assert(Store.on_remote_award(f2, award("f:1", {}), "Alex"))
    equal(f2.night_by_slot["f:1"].reported_to, nil)
    local taken = Store.on_remote_given(f2, { item_id = 17063, name = "Band of Accuria", to = "Blair", slot_key = "f:4", how = "manual_unclaimed" }, "Alex")
    equal(taken, false)
    equal(f2.night_by_slot["f:4"].actual_recipient, nil)
    equal(f2.delivered_slots["f:4"], nil)
    equal(f2.night_by_slot["f:4"].reported_to, "Blair")
end)

test("a trade note is dropped when a factual pass is undone and a claim wins the copy", function()
    local st = deciding_store(sample_data({}), {"Alex", "Blair", "Casey"})
    Store.on_loot_opened(st, "Boss", { { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "p:1" } }, RAID_START + 10)
    submit_claims_and_close(st, "p", {
        { slot_key = "p:1", lm = true, claim = "pass" },
        { slot_key = "p:1", name = "Blair", claim = "main" },
    }, RAID_START + 12)
    assert(Store.toggle_pass(st, "p:1", "Blair", RAID_START + 14, "already-owned"))
    equal(st.night_by_slot["p:1"].status, "no_claims")
    assert(Store.record_unclaimed_trade(st, "p:1", "Casey", RAID_START + 16))
    equal(st.night_by_slot["p:1"].reported_to, "Casey")
    assert(Store.toggle_pass(st, "p:1", "Blair", RAID_START + 18))
    equal(st.night_by_slot["p:1"].winner, "Blair")
    equal(st.night_by_slot["p:1"].reported_to, nil)
end)

test("Store.init clears prior guild_sync permission and discards legacy v1 talents", function()
    local st = assert(Store.init({
        schema = Store.DB_SCHEMA,
        install_id = "valid-install-guildsync",
        guild_sync = {v = 1, guild = "Tiger Team", members = {["alder-forever"] = true}},
        talents = {v = 1, own = {["alder-forever"] = {character = "Alder-Forever", class = "paladin", scanned_at = RAID_START}}},
    }, nil))
    equal(st.db.guild_sync, nil, "cached guild_sync is cleared on load")
    equal(st.db.talents.v, 2, "talents version upgrades to 2")
    equal(next(st.db.talents.own), nil, "legacy v1 talents are discarded")
end)

test("Store.sync_guild_membership stores exact intersection and clears on invalid roster", function()
    local db = {
        crafts = {
            v = 1,
            own = {
                ["alder-forever"] = {share_crafts = true},
                ["birch-forever"] = {share_crafts = false},
                ["cedar-forever"] = {share_crafts = true},
                ["Alder-Forever"] = {share_crafts = true},
                ["alder-other"] = {share_crafts = true},
                ["bad-entry-forever"] = true,
                [7] = {share_crafts = true},
            },
        },
        talents = {
            v = 2,
            own = {
                ["oak-forever"] = {character = "Oak-Forever"},
                ["departed-forever"] = {character = "Departed-Forever"},
                ["false-forever"] = {character = "False-Forever"},
            },
        },
    }
    local roster = {
        name = "Tiger Team",
        members = {
            ["alder-forever"] = {name = "Alder-Forever", online = true},
            ["birch-forever"] = {name = "Birch-Forever", online = false},
            ["oak-forever"] = {name = "Oak-Forever", online = false},
            ["blair-forever"] = {name = "Blair-Forever", online = true},
            ["bad-entry-forever"] = {name = "Bad-Entry-Forever", online = false},
            ["false-forever"] = false,
            ["solo-forever"] = {name = "Solo-Forever", online = true},
        },
    }
    local synced = assert(Store.sync_guild_membership(db, roster, "solo-forever"))
    equal(synced.v, 1)
    equal(synced.guild, "Tiger Team")
    equal(synced.members["solo-forever"], true, "current player is included")
    equal(synced.members["alder-forever"], true, "own craft key is included")
    equal(synced.members["birch-forever"], true, "offline own craft key is included even with sharing off")
    equal(synced.members["oak-forever"], true, "offline own v2 talent key is included")
    equal(synced.members["blair-forever"], nil, "non-account guildmate is excluded")
    equal(synced.members["cedar-forever"], nil, "other-guild alt is excluded")
    equal(synced.members["departed-forever"], nil, "departed talent key is excluded")
    equal(synced.members["Alder-Forever"], nil, "case mismatch is excluded")
    equal(synced.members["alder-other"], nil, "realm mismatch is excluded")
    equal(synced.members["bad-entry-forever"], nil, "non-table own entry is excluded")
    equal(synced.members["false-forever"], nil, "false roster entry is excluded")
    equal(synced.members[7], nil, "non-string key is excluded")

    db.talents = {v = 1, own = {["oak-forever"] = {character = "Oak-Forever"}}}
    local without_v1 = assert(Store.sync_guild_membership(db, roster, "alder-forever"))
    equal(without_v1.members["oak-forever"], nil, "legacy v1 talent key is not authorized")

    local invalid = {
        {nil, "alder-forever"},
        {{name = "Other Guild", members = roster.members}, "alder-forever"},
        {{name = "tiger team", members = roster.members}, "alder-forever"},
        {roster, "absent-forever"},
        {roster, "false-forever"},
        {roster, ""},
        {roster, nil},
    }
    for _, case in ipairs(invalid) do
        db.guild_sync = {v = 1, guild = "Tiger Team", members = {["alder-forever"] = true}}
        equal(Store.sync_guild_membership(db, case[1], case[2]), nil)
        equal(db.guild_sync, nil)
    end
end)

local BAND = { item_id = 17063, name = "Band of Accuria" }
local GIRDLE = { item_id = 19137, name = "Onslaught Girdle" }
local function of_item(item, fields)
    fields.item_id, fields.name = item.item_id, item.name
    return fields
end
local function following_alex()
    local st = assert(Store.init(nil, sample_data({})))
    Store.set_role(st, "following", "Alex", true)
    return st
end

test("T3097: replay keeps an undelivered decision", function()
    local data = sample_data({})
    data.awards[#data.awards + 1] = of_item(BAND, { slot_key = "u:1", boss = "Boss", winner = "Blair", ledger = "prized", state = "undelivered" })
    local st = assert(Store.init(nil, data))
    Store.set_role(st, "deciding", "Alex", true)
    Store.push_event(st, "award", of_item(BAND, { slot_key = "u:1", boss = "Boss", winner = "Casey", ledger = "prized" }), RAID_START + 40)
    local re = assert(Store.init(st.db, data))
    equal(re.night_by_slot["u:1"].status, "undelivered", "a local award does not reopen the slot")
    equal(re.night_by_slot["u:1"].winner, "Blair")
    Store.push_event(re, "given", of_item(BAND, { slot_key = "u:1", to = "Blair", how = "trade" }), RAID_START + 50)
    local again = assert(Store.init(re.db, data))
    equal(again.night_by_slot["u:1"].status, "undelivered", "a local delivery does not reopen the slot")
end)

test("T3098: a delivery of another item does not settle a slot", function()
    local st = deciding_store(sample_data({}), { "Alex", "Blair", "Casey" })
    Store.on_loot_opened(st, "Boss", { of_item(BAND, { quality = 4, slot_key = "p:1" }) }, RAID_START + 10)
    submit_claims_and_close(st, "p", {
        { slot_key = "p:1", lm = true, claim = "pass" },
        { slot_key = "p:1", name = "Blair", claim = "main" },
    }, RAID_START + 12)
    local res = assert(Store.on_item_given(st, of_item(GIRDLE, { slot_key = "p:1", to = "Blair", how = "trade" }), RAID_START + 20))
    equal(st.delivered_slots["p:1"], nil)
    equal(st.night_by_slot["p:1"].status, "give_to")
    equal(res.event.slot_key, nil, "the observation does not name the wrong slot")
    assert(Store.on_item_given(st, of_item(BAND, { slot_key = "p:1", to = "Blair", how = "trade" }), RAID_START + 21))
    equal(st.night_by_slot["p:1"].status, "given")
end)

test("T3098: replay checks the item before it settles a slot, at once and when the award comes later", function()
    local data = sample_data({})
    data.awards[#data.awards + 1] = of_item(BAND, { slot_key = "w:1", boss = "Boss", winner = "Blair", ledger = "prized", state = "pending" })
    local st = assert(Store.init(nil, data))
    Store.set_role(st, "deciding", "Alex", true)
    Store.push_event(st, "given", of_item(GIRDLE, { slot_key = "w:1", to = "Blair", how = "trade" }), RAID_START + 40)
    Store.push_event(st, "given", of_item(GIRDLE, { slot_key = "late:1", to = "Blair", how = "trade" }), RAID_START + 41)
    Store.push_event(st, "award", of_item(BAND, { slot_key = "late:1", boss = "Boss", winner = "Blair", ledger = "prized" }), RAID_START + 42)
    Store.push_event(st, "given", of_item(BAND, { slot_key = "late:2", to = "Blair", how = "trade" }), RAID_START + 43)
    Store.push_event(st, "award", of_item(BAND, { slot_key = "late:2", boss = "Boss", winner = "Blair", ledger = "prized" }), RAID_START + 44)
    local re = assert(Store.init(st.db, data))
    equal(re.night_by_slot["w:1"].status, "give_to", "immediate replay")
    equal(re.delivered_slots["w:1"], nil)
    equal(re.night_by_slot["late:1"].status, "give_to", "deferred replay")
    equal(re.delivered_slots["late:1"], nil)
    equal(re.night_by_slot["late:2"].status, "given", "the right item still settles its slot")
    equal(re.delivered_slots["late:2"], true)
end)

test("T3098: a remote receipt of another item does not settle a slot", function()
    local st = following_alex()
    assert(Store.on_remote_award(st, of_item(BAND, { slot_key = "f:1", boss = "Boss", winner = "Blair", ledger = "prized" }), "Alex"))
    equal(Store.on_remote_given(st, of_item(GIRDLE, { slot_key = "f:1", to = "Blair" }), "Alex"), false)
    equal(st.delivered_slots["f:1"], nil)
    equal(st.night_by_slot["f:1"].status, "give_to")
end)

test("T3108: a second corpse does not replace a claim window that is not sent yet", function()
    local st = deciding_store(sample_data({}), { "Alex", "Blair", "Casey" })
    local second = { of_item(GIRDLE, { quality = 4, slot_key = "b:1" }) }
    Store.on_loot_opened(st, "First", { of_item(BAND, { quality = 4, slot_key = "a:1" }) }, RAID_START + 10)
    Store.open_sent(st, false, RAID_START + 10)
    local res = Store.on_loot_opened(st, "Second", second, RAID_START + 12)
    equal(st.claim_window.batch_id, "a")
    equal(st.db.open_claims.batch_id, "a", "the unsent window stays saved")
    equal(res.open_msg, nil)
    Store.open_sent(st, true, RAID_START + 14)
    local later = Store.on_loot_opened(st, "Second", second, RAID_START + 20)
    assert(later.prior_close, "the first window closes")
    equal(st.claim_window.batch_id, "b")
    assert(later.open_msg)
    assert(st.night_by_slot["a:1"].status ~= "collecting", "the first item has a result")
    local seen = 0
    for _, ev in ipairs(st.db.outbox) do
        if ev.kind == "loot_seen" and ev.items[1].slot_key == "b:1" then seen = seen + 1 end
    end
    equal(seen, 1, "the drop is recorded once")
end)

test("T3120: a later decision keeps the result of a delivered award", function()
    local st = following_alex()
    local function award(winner, extra)
        local msg = of_item(BAND, { slot_key = "f:1", boss = "Boss", winner = winner, ledger = "prized",
            claimants = { { name = winner, claim = "main", included = true } } })
        for k, v in pairs(extra or {}) do msg[k] = v end
        return msg
    end
    assert(Store.on_remote_award(st, award("Blair"), "Alex"))
    assert(Store.on_remote_given(st, of_item(BAND, { slot_key = "f:1", to = "Blair" }), "Alex"))
    local rec = st.night_by_slot["f:1"]
    assert(Store.on_remote_award(st, award("Casey"), "Alex"))
    equal(rec.winner, "Blair")
    equal(rec.claimants[1].name, "Blair")
    equal(rec.status, "given")
    assert(Store.on_remote_award(st, award("Blair", { revision = 2,
        claimants = { { name = "Blair", claim = "main", included = true, turn_after = 4 } } }), "Alex"))
    equal(rec.award_revision, 2, "a correction of the same result still arrives")
    equal(rec.claimants[1].turn_after, 4)
    assert(Store.on_remote_award(st, award("Blair"), "Alex"))
    equal(rec.award_revision, 2, "an older decision does not undo the correction")
    equal(rec.claimants[1].turn_after, 4)
end)

local function claimant(name, extra)
    local c = { name = name, claim = "main", included = true }
    for k, v in pairs(extra or {}) do c[k] = v end
    return c
end
-- A decision of this writer, as the addon saves it in the outbox.
local function band_award(slot_key, winner, fields)
    local ev = of_item(BAND, { slot_key = slot_key, boss = "Boss", winner = winner, ledger = "prized",
        claimants = { claimant(winner) } })
    for k, v in pairs(fields or {}) do ev[k] = v end
    return ev
end
-- Replays the events, in order, over the data.
local function replay(data, events)
    local st = assert(Store.init(nil, data))
    Store.set_role(st, "deciding", "Alex", true)
    for i, ev in ipairs(events) do Store.push_event(st, ev[1], ev[2], RAID_START + 40 + i) end
    return assert(Store.init(st.db, data))
end
local function band_given(slot_key, to)
    return { "given", of_item(BAND, { slot_key = slot_key, to = to, how = "trade" }) }
end

test("T3098: a delivery before its award stays the first booking", function()
    local re = replay(sample_data({}), { band_given("e:1", "Blair"), { "award", band_award("e:1", "Blair") }, band_given("e:1", "Casey") })
    equal(re.night_by_slot["e:1"].status, "given")
    equal(re.night_by_slot["e:1"].actual_recipient, "Blair")
    equal(re.delivered_recipients["e:1"], "Blair")
    equal(#re.contradictions, 1)
    equal(re.contradictions[1].actual, "Casey")

    re = replay(sample_data({}), { band_given("e:2", "Blair"), { "award", band_award("e:2", "Blair") }, { "award", band_award("e:2", "Casey") } })
    equal(re.night_by_slot["e:2"].winner, "Blair", "a later decision does not take a delivered item")
    equal(re.night_by_slot["e:2"].status, "given")
    equal(re.night_by_slot["e:2"].claimants[1].name, "Blair")
end)

test("T3098: a delivery of another item still waits for the award of its item", function()
    local re = replay(sample_data({}), {
        { "given", of_item(GIRDLE, { slot_key = "e:3", to = "Casey", how = "trade" }) },
        { "award", band_award("e:3", "Blair") },
        { "award", of_item(GIRDLE, { slot_key = "e:4", boss = "Boss", winner = "Casey", ledger = "prized" }) },
    })
    equal(re.night_by_slot["e:3"].status, "give_to")
    equal(re.night_by_slot["e:4"].status, "given", "the delivery settles the slot of its item")
end)

test("T3097: replay keeps the data of an undelivered decision and does not call it delivered", function()
    local data = sample_data({})
    data.awards[#data.awards + 1] = of_item(BAND, { slot_key = "u:2", boss = "Boss", winner = "Blair", ledger = "prized",
        state = "undelivered", order = 1, claimants = { claimant("Blair") }, passes = { "Alex" } })
    local later = band_award("u:2", "Blair", { boss = "Other boss", order = 7, selected_group = "recruit main",
        claimants = { claimant("Casey") }, passes = { "Drew" }, revision = 2 })
    local re = replay(data, { { "award", later }, band_given("u:2", "Blair") })
    local rec = re.night_by_slot["u:2"]
    equal(rec.status, "undelivered")
    equal(rec.boss, "Boss")
    equal(rec.order, 1)
    equal(rec.selected_group, nil)
    equal(rec.claimants[1].name, "Blair")
    equal(rec.passes[1], "Alex")
    equal(rec.award_emitted, nil)
    equal(rec.sent_numbers, nil)
    equal(re.delivered_slots["u:2"], nil)
    equal(re.delivered_recipients["u:2"], nil)
    local entries, replies = Store.night_digest(re, { [Store.repair_key("u:2")] = true })
    equal(#entries, 0)
    equal(#replies, 0, "no repair sends a delivery to a follower")
end)

test("T3097: replay keeps the data of a delivered award, and takes its correction", function()
    local first = band_award("c:1", "Blair", { claimants = { claimant("Blair", { turn_after = 1 }) } })
    local other = band_award("c:1", "Casey", { boss = "Other boss", claimants = { claimant("Casey") } })
    local re = replay(sample_data({}), { { "award", first }, band_given("c:1", "Blair"), { "award", other } })
    local rec = re.night_by_slot["c:1"]
    equal(rec.winner, "Blair")
    equal(rec.boss, "Boss")
    equal(rec.claimants[1].name, "Blair")

    local original = band_award("c:2", "Blair", { claimants = { claimant("Blair", { reason = "First." }) } })
    local correction = band_award("c:2", "Blair", { revision = 2, claimants = { claimant("Blair", { reason = "Corrected." }) } })
    re = replay(sample_data({}), { { "award", original }, band_given("c:2", "Blair"), { "award", correction } })
    rec = re.night_by_slot["c:2"]
    equal(rec.status, "given")
    equal(rec.claimants[1].reason, "Corrected.", "a reload keeps the correction")
    equal(Store.night_digest(re)[1], Store.repair_key("c:2") .. ".2.1")
end)

test("T3120: only a later revision of the same item changes a delivered award", function()
    local st = following_alex()
    local first = band_award("f:2", "Blair", { claimants = { claimant("Blair", { reason = "First." }) } })
    assert(Store.on_remote_award(st, first, "Alex"))
    assert(Store.on_remote_given(st, of_item(BAND, { slot_key = "f:2", to = "Blair" }), "Alex"))
    local rec = st.night_by_slot["f:2"]
    local function unchanged(msg)
        assert(Store.on_remote_award(st, msg, "Alex"))
        equal(rec.item_id, BAND.item_id)
        equal(rec.name, BAND.name)
        equal(rec.boss, "Boss")
        equal(rec.claimants[1].reason, "First.")
        equal(rec.passes[1], nil)
        equal(rec.award_revision, 1)
    end
    local changed = { boss = "Other boss", claimants = { claimant("Blair", { reason = "Changed." }) }, passes = { "Drew" } }
    unchanged(band_award("f:2", "Blair", changed))
    changed.revision = 1
    unchanged(band_award("f:2", "Blair", changed))
    changed.revision, changed.item_id, changed.name = 2, GIRDLE.item_id, GIRDLE.name
    unchanged(band_award("f:2", "Blair", changed))
end)

test("SavedVariables bounds cap chain_raids and chain_passes deterministically", function()
    local db = {
        schema = Store.DB_SCHEMA,
        chain_raids = {
            ["100"] = {snapshot_id = 1, copies = {}},
            ["101"] = {snapshot_id = 2, copies = {}},
            ["102"] = {snapshot_id = 3, copies = {}},
            ["103"] = {snapshot_id = 4, copies = {}},
            ["104"] = {snapshot_id = 5, copies = {}},
        },
        chain_passes = {},
        chain_pass_order = {},
    }
    for i = 1, 80 do
        local key = string.format("copy:%03d:AB12", i)
        db.chain_passes[key] = "confirmed"
        db.chain_pass_order[i] = key
    end
    local data = sample_data({})
    data.raid.id = 100
    local st = assert(Store.init(db, data))
    local raid_count = 0
    for _ in pairs(st.db.chain_raids) do raid_count = raid_count + 1 end
    equal(raid_count, Store.MAX_CHAIN_RAIDS)
    assert(st.db.chain_raids["100"] ~= nil, "active raid preserved")
    assert(st.db.chain_raids["103"] ~= nil and st.db.chain_raids["104"] ~= nil, "newest raids preserved")
    assert(st.db.chain_raids["101"] == nil and st.db.chain_raids["102"] == nil, "oldest non-active raids evicted")

    local pass_count = 0
    for _ in pairs(st.db.chain_passes) do pass_count = pass_count + 1 end
    equal(pass_count, Store.MAX_CHAIN_PASSES)
    equal(st.db.chain_passes["copy:001:AB12"], nil, "oldest pass evicted")
    equal(st.db.chain_passes["copy:016:AB12"], nil, "16th oldest pass evicted")
    equal(st.db.chain_passes["copy:017:AB12"], "confirmed", "17th pass retained")
    equal(st.db.chain_passes["copy:080:AB12"], "confirmed", "newest pass retained")
end)

test("HUD settings validation, scale clamping, and look 3 to 4 migration", function()
    local function load_ui(raw_ui)
        local db = { schema = Store.DB_SCHEMA, ui = raw_ui }
        return assert(Store.init(db, nil)).db.ui
    end

    -- Hub scale smoothly clamps [0.5, 2.5] into [0.80, 1.40] at 0.05 steps, and drops out-of-range / NaN.
    equal(load_ui({ scale = 1.50 }).scale, 1.4)
    equal(load_ui({ scale = 2.0 }).scale, 1.4)
    equal(load_ui({ scale = 0.70 }).scale, 0.8)
    equal(load_ui({ scale = 1.07 }).scale, 1.05)
    equal(load_ui({ scale = 0.40 }).scale, nil)
    equal(load_ui({ scale = 2.60 }).scale, nil)
    equal(load_ui({ scale = 0 / 0 }).scale, nil)

    -- HUD opacity defaults, clamping, per-window sanitization, font face, and outline mode.
    local fresh = load_ui({})
    equal(fresh.hud_bg, 75)
    equal(type(fresh.window_bg), "table")
    equal(next(fresh.window_bg), nil)
    equal(fresh.font_face, nil)
    equal(fresh.hud_outline, "auto")

    local sanitized = load_ui({
        hud_bg = 42,
        window_bg = { strategy = 105, cooldowns = -10, timers = 43, totems = "bad", bogus = 50, lead_bar = 0 },
        font_face = "Fonts\\ARIALN.TTF",
        hud_outline = "always",
    })
    equal(sanitized.hud_bg, 40)
    equal(sanitized.window_bg.strategy, 100)
    equal(sanitized.window_bg.cooldowns, 0)
    equal(sanitized.window_bg.timers, 45)
    equal(sanitized.window_bg.totems, nil)
    equal(sanitized.window_bg.bogus, nil)
    equal(sanitized.window_bg.lead_bar, 0)
    equal(sanitized.font_face, "Fonts\\ARIALN.TTF")
    equal(sanitized.hud_outline, "always")

    equal(load_ui({ font_face = "" }).font_face, nil)
    equal(load_ui({ hud_outline = "none" }).hud_outline, "none")
    equal(load_ui({ hud_outline = "thick" }).hud_outline, "auto")

    -- Strategy look 3 -> 4 migration: custom bg moves into window_bg.strategy; default 75 inherits hud_bg.
    local custom_v3 = load_ui({ strategy_frame = { look = 3, bg = 40, font_px = 12, scale = 1 } })
    equal(custom_v3.strategy_frame.look, 4)
    equal(custom_v3.window_bg.strategy, 40)
    equal(custom_v3.strategy_frame.bg, 40)

    local default_v3 = load_ui({ strategy_frame = { look = 3, bg = 75, font_px = 12, scale = 1 } })
    equal(default_v3.strategy_frame.look, 4)
    equal(default_v3.window_bg.strategy, nil)

    local legacy_v2_default = load_ui({ strategy_frame = { look = 2, bg = 45, font_px = 12, scale = 1 } })
    equal(legacy_v2_default.strategy_frame.look, 4)
    equal(legacy_v2_default.window_bg.strategy, nil)
    equal(legacy_v2_default.strategy_frame.bg, 75)

    local legacy_v2_custom = load_ui({ strategy_frame = { look = 2, bg = 0, font_px = 13, scale = 1 } })
    equal(legacy_v2_custom.strategy_frame.look, 4)
    equal(legacy_v2_custom.window_bg.strategy, 0)
    equal(legacy_v2_custom.strategy_frame.bg, 0)

    -- Already look 4 stays inherited even when global hud_bg differs from strategy_frame.bg.
    local already_v4 = load_ui({ hud_bg = 30, window_bg = {}, strategy_frame = { look = 4, bg = 75, font_px = 12, scale = 1 } })
    equal(already_v4.strategy_frame.look, 4)
    equal(already_v4.window_bg.strategy, nil)
end)

test("flight preferences default to true, persist false, validate flight_bar_pos, and sanitize news_read", function()
    local fresh = assert(Store.init(nil, nil))
    equal(fresh.db.ui.flight_news, true)
    equal(fresh.db.ui.flight_timer, true)
    equal(fresh.db.ui.flight_land_early, true)
    equal(fresh.db.ui.flight_bar_pos, nil)
    equal(fresh.db.news_read, nil)

    fresh.db.ui.flight_news = false
    fresh.db.ui.flight_timer = false
    fresh.db.ui.flight_land_early = false
    fresh.db.ui.flight_bar_pos = { point = "TOPLEFT", rel = "TOPLEFT", x = 120, y = -80 }
    fresh.db.news_read = { ["n-1"] = true, ["n-2"] = true, bad_val = "yes", [""] = true }
    local reloaded = assert(Store.init(fresh.db, nil))
    equal(reloaded.db.ui.flight_news, false)
    equal(reloaded.db.ui.flight_timer, false)
    equal(reloaded.db.ui.flight_land_early, false)
    equal(reloaded.db.ui.flight_bar_pos.point, "TOPLEFT")
    equal(reloaded.db.ui.flight_bar_pos.rel, "TOPLEFT")
    equal(reloaded.db.ui.flight_bar_pos.x, 120)
    equal(reloaded.db.ui.flight_bar_pos.y, -80)
    equal(reloaded.db.news_read["n-1"], true)
    equal(reloaded.db.news_read["n-2"], true)
    equal(reloaded.db.news_read.bad_val, nil)
    equal(reloaded.db.news_read[""], nil)

    -- Valid point with omitted rel normalizes rel = point.
    reloaded.db.ui.flight_bar_pos = { point = "TOP", x = -40, y = -160 }
    local norm_pos = assert(Store.init(reloaded.db, nil))
    equal(norm_pos.db.ui.flight_bar_pos.point, "TOP")
    equal(norm_pos.db.ui.flight_bar_pos.rel, "TOP")
    equal(norm_pos.db.ui.flight_bar_pos.x, -40)
    equal(norm_pos.db.ui.flight_bar_pos.y, -160)

    -- Invalid types and out-of-bounds/non-finite positions are sanitized cleanly.
    reloaded.db.ui.flight_news = "not-a-bool"
    reloaded.db.ui.flight_timer = 0
    reloaded.db.ui.flight_land_early = "nope"
    reloaded.db.ui.flight_bar_pos = { point = "INVALID", rel = "TOP", x = 0, y = 0 }
    reloaded.db.news_read = "corrupt"
    local sanitized = assert(Store.init(reloaded.db, nil))
    equal(sanitized.db.ui.flight_news, true)
    equal(sanitized.db.ui.flight_timer, true)
    equal(sanitized.db.ui.flight_land_early, true)
    equal(sanitized.db.ui.flight_bar_pos, nil)
    equal(sanitized.db.news_read, nil)

    for _, bad_pos in ipairs({
        { point = "TOP", rel = "BAD", x = 0, y = 0 },
        { point = "TOP", rel = "TOP", x = 0 / 0, y = 0 },
        { point = "TOP", rel = "TOP", x = math.huge, y = 0 },
        { point = "TOP", rel = "TOP", x = 0, y = -math.huge },
        { point = "TOP", rel = "TOP", x = 10001, y = 0 },
        { point = "TOP", rel = "TOP", x = 0, y = -10001 },
        "not-a-table",
    }) do
        sanitized.db.ui.flight_bar_pos = bad_pos
        local check_pos = assert(Store.init(sanitized.db, nil))
        equal(check_pos.db.ui.flight_bar_pos, nil)
    end
end)

test("flight_times validates 5..1800 integers, drops bad entries, and deterministically caps at 200", function()
    local fresh = assert(Store.init(nil, nil))
    equal(fresh.db.flight_times, nil)

    fresh.db.flight_times = {
        ["Kargath, Badlands>Flame Crest, Burning Steppes"] = 95,
        ["A>B"] = 5,
        ["C>D"] = 1800,
        ["TooShort>Dest"] = 4,
        ["TooLong>Dest"] = 1801,
        ["Float>Dest"] = 12.5,
        ["StringVal>Dest"] = "60",
        ["NoSeparator"] = 60,
        [">OnlyDest"] = 60,
        ["OnlyOrigin>"] = 60,
        [""] = 60,
    }
    local reloaded = assert(Store.init(fresh.db, nil))
    equal(reloaded.db.flight_times["Kargath, Badlands>Flame Crest, Burning Steppes"], 95)
    equal(reloaded.db.flight_times["A>B"], 5)
    equal(reloaded.db.flight_times["C>D"], 1800)
    equal(reloaded.db.flight_times["TooShort>Dest"], nil)
    equal(reloaded.db.flight_times["TooLong>Dest"], nil)
    equal(reloaded.db.flight_times["Float>Dest"], nil)
    equal(reloaded.db.flight_times["StringVal>Dest"], nil)
    equal(reloaded.db.flight_times["NoSeparator"], nil)
    equal(reloaded.db.flight_times[">OnlyDest"], nil)
    equal(reloaded.db.flight_times["OnlyOrigin>"], nil)
    equal(reloaded.db.flight_times[""], nil)

    -- Over-capacity map (205 valid entries) caps deterministically at 200.
    local big = {}
    for i = 1, 205 do
        big[string.format("Route%03d>Dest", i)] = 30 + (i % 100)
    end
    reloaded.db.flight_times = big
    local capped1 = assert(Store.init(reloaded.db, nil))
    local n1 = 0
    for _ in pairs(capped1.db.flight_times) do n1 = n1 + 1 end
    equal(n1, 200)
    equal(capped1.db.flight_times["Route001>Dest"], nil)
    equal(capped1.db.flight_times["Route006>Dest"], 36)
    equal(capped1.db.flight_times["Route205>Dest"], 35)

    -- Reloading again produces the exact same 200 entries.
    local capped2 = assert(Store.init(capped1.db, nil))
    local n2 = 0
    for k, v in pairs(capped2.db.flight_times) do
        n2 = n2 + 1
        equal(capped1.db.flight_times[k], v)
    end
    equal(n2, 200)

    -- Saving a new route preserves it even when its key sorts first, keeping count at 200.
    assert(Store.save_flight_time(capped2.db, "000Alpha>Omega", 77))
    equal(capped2.db.flight_times["000Alpha>Omega"], 77)
    local n3 = 0
    for _ in pairs(capped2.db.flight_times) do n3 = n3 + 1 end
    equal(n3, 200)
    equal(Store.save_flight_time(capped2.db, "000Alpha>Omega", 4), false)
    equal(Store.save_flight_time(capped2.db, "000Alpha>Omega", 1801), false)
    equal(capped2.db.flight_times["000Alpha>Omega"], 77)

    -- Corrupt non-table flight_times is cleared cleanly.
    capped2.db.flight_times = "corrupt"
    local clean = assert(Store.init(capped2.db, nil))
    equal(clean.db.flight_times, nil)
end)

test("flight_duration resolves learned routes first, then faction Dijkstra Classic seed graph, then nil", function()
    local db = {flight_times = {}}
    local sec, src = Store.flight_duration(db, "Undercity, Tirisfal", "Tarren Mill, Hillsbrad", "Horde")
    equal(sec, 140)
    equal(src, "seed")
    sec, src = Store.flight_duration(db, "Tarren Mill, Hillsbrad", "Undercity, Tirisfal", "Horde")
    equal(sec, 139)
    equal(src, "seed")
    sec, src = Store.flight_duration(db, "Kargath, Badlands", "Flame Crest, Burning Steppes", "Horde")
    equal(sec, 87)
    equal(src, "seed")
    sec, src = Store.flight_duration(db, "Orgrimmar, Durotar", "Crossroads, The Barrens", "Horde")
    equal(sec, 110)
    equal(src, "seed")
    sec, src = Store.flight_duration(db, "Stormwind, Elwynn", "Ironforge, Dun Morogh", "Alliance")
    equal(sec, 210)
    equal(src, "seed")

    -- Multi-hop shortest path across EK and Kalimdor (case/space insensitive, zone suffix stripped).
    local h_multi, h_src = Store.flight_duration(db, "  ORGRIMMAR, Durotar ", "Gadgetzan, Tanaris", "Horde")
    assert(type(h_multi) == "number" and h_multi > 200 and h_multi < 700, "Horde multi-hop Orgrimmar->Gadgetzan seeded")
    equal(h_src, "seed")
    local a_multi, a_src = Store.flight_duration(db, "Stormwind, Elwynn", "Light's Hope Chapel, Eastern Plaguelands", "Alliance")
    assert(type(a_multi) == "number" and a_multi > 300 and a_multi < 900, "Alliance multi-hop Stormwind->LHC seeded")
    equal(a_src, "seed")

    -- Faction isolation: explicit faction never crosses to opposite faction; nil faction falls back.
    local wrong_sec, wrong_src = Store.flight_duration(db, "Stormwind, Elwynn", "Ironforge, Dun Morogh", "Horde")
    equal(wrong_sec, nil)
    equal(wrong_src, nil)
    wrong_sec, wrong_src = Store.flight_duration(db, "Undercity, Tirisfal", "Tarren Mill, Hillsbrad", "Alliance")
    equal(wrong_sec, nil)
    equal(wrong_src, nil)
    local fb_sec, fb_src = Store.flight_duration(db, "Stormwind, Elwynn", "Ironforge, Dun Morogh", nil)
    equal(fb_sec, 210)
    equal(fb_src, "seed")
    fb_sec, fb_src = Store.flight_duration(db, "Undercity, Tirisfal", "Tarren Mill, Hillsbrad", nil)
    equal(fb_sec, 140)
    equal(fb_src, "seed")

    -- Disconnected continents, same-node, and unknown nodes return nil, nil.
    local dc_sec, dc_src = Store.flight_duration(db, "Orgrimmar, Durotar", "Undercity, Tirisfal", "Horde")
    equal(dc_sec, nil); equal(dc_src, nil)
    local same_sec, same_src = Store.flight_duration(db, "Orgrimmar, Durotar", "Orgrimmar, Durotar", "Horde")
    equal(same_sec, nil); equal(same_src, nil)
    local unk_sec, unk_src = Store.flight_duration(db, "Custom Keep, Nowhere", "Hidden Perch, Nowhere", "Horde")
    equal(unk_sec, nil); equal(unk_src, nil)

    -- Exact learned time overrides seed time; invalid learned time falls back to seed.
    db.flight_times["Kargath, Badlands>Flame Crest, Burning Steppes"] = 95
    sec, src = Store.flight_duration(db, "Kargath, Badlands", "Flame Crest, Burning Steppes", "Horde")
    equal(sec, 95)
    equal(src, "learned")
    db.flight_times["Kargath, Badlands>Flame Crest, Burning Steppes"] = 3
    sec, src = Store.flight_duration(db, "Kargath, Badlands", "Flame Crest, Burning Steppes", "Horde")
    equal(sec, 87)
    equal(src, "seed")
end)

test("flight_base_times validates 5..2200, normalizes speed_mult, uses directed asymmetric legs and legacy fallback", function()
    local fresh = assert(Store.init(nil, nil))
    equal(fresh.db.flight_base_times, nil)

    fresh.db.flight_base_times = {
        ["A>B"] = 5,
        ["C>D"] = 2200,
        ["Short>X"] = 4,
        ["Long>X"] = 2201,
        ["Float>X"] = 100.5,
    }
    local reloaded = assert(Store.init(fresh.db, nil))
    equal(reloaded.db.flight_base_times["A>B"], 5)
    equal(reloaded.db.flight_base_times["C>D"], 2200)
    equal(reloaded.db.flight_base_times["Short>X"], nil)
    equal(reloaded.db.flight_base_times["Long>X"], nil)
    equal(reloaded.db.flight_base_times["Float>X"], nil)

    -- Cap at 200 entries deterministically.
    local big = {}
    for i = 1, 205 do big[string.format("Base%03d>Dest", i)] = 60 + i end
    reloaded.db.flight_base_times = big
    local capped = assert(Store.init(reloaded.db, nil))
    local n = 0
    for _ in pairs(capped.db.flight_base_times) do n = n + 1 end
    equal(n, 200)

    -- save_flight_base_time normalizes elapsed * speed_mult rounded to nearest integer.
    assert(Store.save_flight_base_time(capped.db, "Undercity, Tirisfal>Tarren Mill, Hillsbrad", 100, 1.2))
    equal(capped.db.flight_base_times["Undercity, Tirisfal>Tarren Mill, Hillsbrad"], 120)

    -- Directed asymmetric Forever durations.
    local empty = {}
    equal(Store.flight_duration(empty, "Undercity, Tirisfal", "The Sepulcher, Silverpine Forest", "Horde"), 106)
    equal(Store.flight_duration(empty, "The Sepulcher, Silverpine Forest", "Undercity, Tirisfal", "Horde"), 111)
    equal(Store.flight_duration(empty, "Undercity, Tirisfal", "Tarren Mill, Hillsbrad", "Horde"), 140)
    equal(Store.flight_duration(empty, "Tarren Mill, Hillsbrad", "Undercity, Tirisfal", "Horde"), 139)
    equal(Store.flight_duration(empty, "Kargath, Badlands", "Flame Crest, Burning Steppes", "Horde"), 87)
    equal(Store.flight_duration(empty, "Flame Crest, Burning Steppes", "Kargath, Badlands", "Horde"), 100)
    equal(Store.flight_duration(empty, "Orgrimmar, Durotar", "Crossroads, The Barrens", "Horde"), 110)
    equal(Store.flight_duration(empty, "Crossroads, The Barrens", "Orgrimmar, Durotar", "Horde"), 142)

    -- Exact WoW-selected legs take precedence over Dijkstra (Undercity->Hammerfall direct 299s vs 140+118=258s via TM).
    local direct_legs = {{from = "Undercity, Tirisfal", to = "Hammerfall, Arathi"}}
    local leg_sec, leg_src = Store.flight_duration(empty, "Undercity, Tirisfal", "Hammerfall, Arathi", "Horde", direct_legs, 1.0)
    equal(leg_sec, 299)
    equal(leg_src, "seed")
    local leg_fast, leg_fast_src = Store.flight_duration(empty, "Undercity, Tirisfal", "Hammerfall, Arathi", "Horde", direct_legs, 1.2)
    equal(leg_fast, 249)
    equal(leg_fast_src, "seed")
    local dijk_sec = Store.flight_duration(empty, "Undercity, Tirisfal", "Hammerfall, Arathi", "Horde")
    equal(dijk_sec, 258)

    -- Precedence: flight_base_times / speed_mult > legacy flight_times > legs / speed_mult > Dijkstra / speed_mult.
    local db = {
        flight_times = {["Undercity, Tirisfal>Tarren Mill, Hillsbrad"] = 135},
        flight_base_times = {["Undercity, Tirisfal>Tarren Mill, Hillsbrad"] = 144},
    }
    local s1, src1 = Store.flight_duration(db, "Undercity, Tirisfal", "Tarren Mill, Hillsbrad", "Horde", nil, 1.2)
    equal(s1, 120)
    equal(src1, "learned")
    db.flight_base_times = nil
    local s2, src2 = Store.flight_duration(db, "Undercity, Tirisfal", "Tarren Mill, Hillsbrad", "Horde", nil, 1.2)
    equal(s2, 135)
    equal(src2, "learned")
end)

test("clean_active_flight validates local-only saved flight state and survives Store.init", function()
    local fresh = assert(Store.init(nil, nil))
    equal(fresh.db.active_flight, nil)
    equal(Store.clean_active_flight(nil), nil)
    equal(Store.clean_active_flight("corrupt"), nil)
    equal(Store.clean_active_flight({}), nil)

    local nan = 0 / 0
    local valid = Store.clean_active_flight({
        char_key = "oak-forever",
        key = "Undercity, Tirisfal>Hammerfall, Arathi",
        origin = "Undercity, Tirisfal",
        dest = "Hammerfall, Arathi",
        duration = 249,
        speed_mult = 1.2,
        started_at = 8000.5,
        started_epoch = 1795651700,
        early_landing = true,
        unknown_start = false,
        check_failed = false,
    })
    assert(type(valid) == "table", "valid active_flight accepted")
    equal(valid.char_key, "oak-forever")
    equal(valid.key, "Undercity, Tirisfal>Hammerfall, Arathi")
    equal(valid.origin, "Undercity, Tirisfal")
    equal(valid.dest, "Hammerfall, Arathi")
    equal(valid.duration, 249)
    equal(valid.speed_mult, 1.2)
    equal(valid.started_at, 8000.5)
    equal(valid.started_epoch, 1795651700)
    equal(valid.early_landing, true)
    equal(valid.unknown_start, false)
    equal(valid.check_failed, false)

    -- Persists across Store.init while corrupt optional fields sanitize cleanly.
    fresh.db.active_flight = valid
    local reloaded = assert(Store.init(fresh.db, nil))
    assert(type(reloaded.db.active_flight) == "table", "active_flight preserved across Store.init")
    equal(reloaded.db.active_flight.char_key, "oak-forever")
    equal(reloaded.db.active_flight.duration, 249)
    equal(reloaded.db.active_flight.early_landing, true)

    -- Reject missing/bad required fields.
    equal(Store.clean_active_flight({char_key = "", speed_mult = 1, started_at = 1, started_epoch = 100}), nil)
    equal(Store.clean_active_flight({char_key = string.rep("a", 81), speed_mult = 1, started_at = 1, started_epoch = 100}), nil)
    equal(Store.clean_active_flight({char_key = "oak-forever", speed_mult = 0, started_at = 1, started_epoch = 100}), nil)
    equal(Store.clean_active_flight({char_key = "oak-forever", speed_mult = nan, started_at = 1, started_epoch = 100}), nil)
    equal(Store.clean_active_flight({char_key = "oak-forever", speed_mult = 1, started_at = -1, started_epoch = 100}), nil)
    equal(Store.clean_active_flight({char_key = "oak-forever", speed_mult = 1, started_at = math.huge, started_epoch = 100}), nil)
    equal(Store.clean_active_flight({char_key = "oak-forever", speed_mult = 1, started_at = 1, started_epoch = 0}), nil)
    equal(Store.clean_active_flight({char_key = "oak-forever", speed_mult = 1, started_at = 1, started_epoch = nan}), nil)

    -- Minimal route-less record keeps valid core and drops bad optional duration.
    local minimal = Store.clean_active_flight({
        char_key = "oak-forever",
        duration = -5,
        speed_mult = 1.0,
        started_at = 0,
        started_epoch = 1795651700,
    })
    assert(type(minimal) == "table", "minimal record valid")
    equal(minimal.key, nil)
    equal(minimal.origin, nil)
    equal(minimal.dest, nil)
    equal(minimal.duration, nil)
    equal(minimal.early_landing, false)
    equal(minimal.unknown_start, false)
    equal(minimal.check_failed, false)

    -- Corrupt db.active_flight is dropped on Store.init.
    reloaded.db.active_flight = {char_key = "oak-forever", speed_mult = -1, started_at = 1, started_epoch = 100}
    local sanitized = assert(Store.init(reloaded.db, nil))
    equal(sanitized.db.active_flight, nil)
end)

test("clean_active_flight rejects mismatched route keys, half-routes, and non-boolean safety flags", function()
    local nan = 0 / 0
    equal(Store.flight_route_key("Undercity, Tirisfal", "Hammerfall, Arathi"), "Undercity, Tirisfal>Hammerfall, Arathi")
    equal(Store.flight_route_key("", "Hammerfall, Arathi"), nil)
    equal(Store.flight_route_key("Undercity, Tirisfal", ""), nil)
    equal(Store.flight_route_key("Undercity, Tirisfal", "Undercity, Tirisfal"), nil)

    local function base(overrides)
        local rec = {
            char_key = "oak-forever",
            key = "Undercity, Tirisfal>Hammerfall, Arathi",
            origin = "Undercity, Tirisfal",
            dest = "Hammerfall, Arathi",
            duration = 249,
            speed_mult = 1.2,
            started_at = 8001,
            started_epoch = 1795651700,
            early_landing = false,
            unknown_start = false,
            check_failed = false,
        }
        for k, v in pairs(overrides or {}) do
            if v == "__NIL__" then rec[k] = nil else rec[k] = v end
        end
        return rec
    end

    -- Mismatched, malformed, or incomplete route fields must reject the record.
    equal(Store.clean_active_flight(base({key = "Orgrimmar, Durotar>Crossroads, The Barrens"})), nil)
    equal(Store.clean_active_flight(base({key = "no-separator"})), nil)
    equal(Store.clean_active_flight(base({origin = "__NIL__", dest = "__NIL__"})), nil)
    equal(Store.clean_active_flight(base({origin = "__NIL__"})), nil)
    equal(Store.clean_active_flight(base({dest = "__NIL__"})), nil)
    equal(Store.clean_active_flight(base({key = "__NIL__", dest = "__NIL__"})), nil)
    equal(Store.clean_active_flight(base({key = "__NIL__", origin = "__NIL__"})), nil)
    equal(Store.clean_active_flight(base({key = "__NIL__"})), nil)
    equal(Store.clean_active_flight(base({origin = "Undercity, Tirisfal", dest = "Undercity, Tirisfal", key = "Undercity, Tirisfal>Undercity, Tirisfal"})), nil)

    -- Malformed non-boolean safety flags must reject the record instead of coercing to false.
    equal(Store.clean_active_flight(base({unknown_start = nan})), nil)
    equal(Store.clean_active_flight(base({early_landing = "yes"})), nil)
    equal(Store.clean_active_flight(base({check_failed = 1})), nil)
    equal(Store.clean_active_flight(base({unknown_start = {}})), nil)
    equal(Store.clean_active_flight(base({early_landing = 0})), nil)
    equal(Store.clean_active_flight(base({check_failed = "false"})), nil)
end)

print(string.format("%d store tests passed", count))
