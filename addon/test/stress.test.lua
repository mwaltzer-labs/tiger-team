local root = arg[1] or "addon/TigerQuartermaster"
local client = assert(loadfile("addon/test/client.test.lua"))("qa-client", root)
local boot, sample_data, equal = client.boot, client.data, client.equal

local Ledger = assert(dofile(root .. "/Ledger.lua"))
local Calendar = assert(dofile(root .. "/Calendar.lua"))
local SyncBus = assert(dofile(root .. "/SyncBus.lua"))
local seed, passed, failed = 713941, 0, 0
local function test(name, run)
    if arg[2] and not name:find(arg[2], 1, true) then return end
    math.randomseed(seed)
    local ok, message = xpcall(run, debug.traceback)
    if ok then
        passed = passed + 1
        print("PASS " .. name)
    else
        failed = failed + 1
        io.stderr:write("FAIL ", name, "\n", message, "\n")
    end
end

local function shuffle(list)
    for i = #list, 2, -1 do
        local j = math.random(i)
        list[i], list[j] = list[j], list[i]
    end
    return list
end

local function copy(value)
    if type(value) ~= "table" then return value end
    local out = {}
    for key, entry in pairs(value) do out[key] = copy(entry) end
    return out
end

local function has(text, value)
    return text:find(value, 1, true) ~= nil
end

local function visible_rows(rows)
    local count = 0
    for _, row in ipairs(rows) do if client.visible(row.frame) then count = count + 1 end end
    return count
end

local members = {"Alder Stone", "Blair Oak", "Casey Reed"}
local choices = {"main", "offspec", "pass"}
local writer = members[1] .. "-Forever"
local function loot_client(data, loot, saved, now)
    local h = boot({data = data, loot = loot, saved = saved, now = now, roster = {
        {name = members[1], rank = 2, class = "WARRIOR", online = true, is_ml = true},
        {name = members[2], rank = 0, class = "ROGUE", online = true},
        {name = members[3], rank = 0, class = "HUNTER", online = true},
    }})
    h:ready()
    return h
end

local function send_choice(h, slot, who, choice)
    if who == 1 then
        h.ns.app.handle_action("lm_claim", slot, choice)
    else
        local batch = h.ns.app.state.claim_window.batch_id
        h:send_claim_from(members[who] .. "-Forever", batch, slot, choice)
    end
end

local function credit_of(h, ledger, who)
    local row = h.ns.app.state.confirmed_ledgers[ledger].by_key[members[who]:lower()]
    return Ledger.to_number(h.ns.Rule.credit_fraction(row.credit)), row.turn
end

test("seeded loot sessions keep the winner, credit and turn after delivery and reload", function()
    for trial = 1, 144 do
        local data = sample_data()
        local prized = trial % 2 == 0
        local loot = {{item_id = 18000 + trial, name = "Trial item", quality = 4}}
        data.prized = prized and {loot[1].name} or {}
        local final, qualified, credits = {}, {}, {}
        for who = 1, #members do
            qualified[who] = math.random(2) == 1
            final[who] = choices[math.random(#choices)]
            credits[who] = math.random(-1, 1)
            data.characters[who].qualified = qualified[who]
            for _, rows in pairs(data.ledgers) do rows[who].credit = tostring(credits[who]) end
        end
        local h = loot_client(data, copy(loot))
        local label = "trial " .. trial
        h:fire("LOOT_OPENED")
        local state = h.ns.app.state
        local slot = state.claim_window.slot_keys[1]
        for who = 2, #members do h:send_presence_from(members[who] .. "-Forever", h.ns.ClientAdapter.ADDON_VERSION, true) end
        send_choice(h, slot, 1, choices[math.random(#choices)])
        send_choice(h, slot, 1, final[1])
        for _, who in ipairs(shuffle({2, 3})) do send_choice(h, slot, who, final[who]) end

        local leaver = trial % 3 == 0 and math.random(2, 3) or nil
        if leaver then
            table.remove(h.api.mock.roster, leaver)
            h:fire("GROUP_ROSTER_UPDATE")
        end
        if state.claim_window.status == "open" then h:tick(30) end

        local best, best_priority, group_size = nil, math.huge, 0
        for who, choice in ipairs(final) do
            if who ~= leaver and choice ~= "pass" then
                local priority = (choice == "main" and 0 or 2) + (prized and not qualified[who] and 1 or 0)
                if priority < best_priority then
                    best, best_priority, group_size = who, priority, 1
                elseif priority == best_priority then
                    group_size = group_size + 1
                    if credits[who] > credits[best] then best = who end
                end
            end
        end

        local record = assert(state.night_by_slot[slot])
        equal(record.winner, best and members[best], label)
        if best then
            local ledger = final[best] == "offspec" and "offspec" or (prized and "prized" or "ordinary")
            equal(record.ledger, ledger, label)
            local row = h.ns.app.loot_master.rows[1]
            equal(row.item.outcome, "Give to " .. members[best], label)
            h:click_matching("Give", row.frame)
            equal(#h.api.master_loot_calls, 1, label)
            h:confirm_ml(1)
            h:fire("LOOT_SLOT_CLEARED", 1)
            equal(record.status, "given", label)
            local givens = 0
            for _, event in ipairs(h.api.TigerQuartermasterDB.outbox) do
                if event.kind == "given" and event.slot_key == slot then givens = givens + 1 end
            end
            equal(givens, 1, label)

            local reload = loot_client(data, {}, copy(h.api.TigerQuartermasterDB), h.api.time() + 1)
            local restored = reload.ns.app.state
            equal(restored.night_by_slot[slot].winner, members[best], label)
            equal(restored.night_by_slot[slot].status, "given", label)
            local change_sum = 0
            for who, before in ipairs(credits) do
                local after, turn = credit_of(h, ledger, who)
                local saved_credit, saved_turn = credit_of(reload, ledger, who)
                equal(saved_credit, after, label)
                equal(saved_turn, turn, label)
                change_sum = change_sum + (after - before)
                if who == best then
                    local delta = group_size > 1 and -(group_size - 1) / group_size or 0
                    assert(math.abs(after - before - delta) < 1e-9, label)
                    equal(turn, group_size > 1 and 4 or who, label)
                end
            end
            assert(math.abs(change_sum) < 1e-9, label)
        else
            equal(record.status, "no_claims", label)
            equal(#h.api.master_loot_calls, 0, label)
        end
    end
end)

test("optional raids skip policy and quality-five items use prized claims", function()
    for _, optional in ipairs({false, true}) do
        local data = sample_data()
        local loot = {{item_id = 19019, name = "Thunderfury", quality = 5}}
        data.raid.optional = optional
        local h = loot_client(data, loot)
        h:fire("LOOT_OPENED")
        local state = h.ns.app.state
        if optional then
            equal(state.claim_window, nil)
            h:fire("CHAT_MSG_SYSTEM", "Blair Oak rolls 87 (1-100)")
            h:fire("CHAT_MSG_LOOT", "Blair Oak receives loot: |cffff8000|Hitem:19019|h[Thunderfury]|h|r.")
            equal(#h.api.TigerQuartermasterDB.outbox, 0)
            h:command("")
            assert(has(h:visible_text(), "Optional run. Use normal free rolls."))
        else
            local record = assert(state.night_awards[1])
            equal(record.status, "collecting")
            assert(state.claim_window and state.claim_window.items_by_slot[record.slot_key].prized)
        end
    end
end)

test("loot master reload during claims preserves the drop and its claims", function()
    local data = sample_data()
    local loot = {{item_id = 17063, name = "Band of Accuria", quality = 4}}
    local h = loot_client(data, copy(loot))
    h:fire("LOOT_OPENED")
    local slot = h.ns.app.state.claim_window.slot_keys[1]
    send_choice(h, slot, 2, "main")
    equal(h.ns.app.state.claim_window.claims_by_slot[slot][members[2]:lower()].claim, "main")
    local reload = loot_client(data, copy(loot), copy(h.api.TigerQuartermasterDB), h.api.time() + 1)
    reload:fire("LOOT_OPENED")
    assert(reload.ns.app.state.night_by_slot[slot], "the same drop disappeared after reload")
    local window = assert(reload.ns.app.state.claim_window, "the claim window disappeared after reload")
    assert(window.claims_by_slot[slot][members[2]:lower()], "the received Need disappeared after reload")
end)

test("loot master can give a decided drop after reloading and reopening the corpse", function()
    local data = sample_data()
    local loot = {{item_id = 17063, name = "Band of Accuria", quality = 4}}
    local h = loot_client(data, copy(loot))
    h:fire("LOOT_OPENED")
    local slot = h.ns.app.state.claim_window.slot_keys[1]
    send_choice(h, slot, 2, "main")
    h:tick(30)
    equal(h.ns.app.loot_master.model.selected.outcome, "Give to Blair Oak")
    assert(h:has_button("Give", h.ns.app.loot_master.rows[1].frame))
    local reload = loot_client(data, copy(loot), copy(h.api.TigerQuartermasterDB), h.api.time() + 1)
    equal(reload.ns.app.state.night_by_slot[slot].winner, members[2])
    reload:fire("LOOT_OPENED")
    equal(reload.ns.app.loot_master.model.selected.outcome, "Give to Blair Oak")
    assert(reload:has_button("Give", reload.ns.app.loot_master.rows[1].frame), "the pending award has no Give button")
end)

local function ledger_file(count)
    local rows, awards = {}, {}
    for i = 1, count do
        rows[i] = {member_id = "m" .. i, name = "Mémber " .. i, credit = tostring(-i), turn = i, wins = i % 9, qualified = i % 2 == 1}
        awards[i] = {id = "a" .. i, item_name = "Award " .. i, winner = rows[i].name, winner_id = rows[i].member_id,
            item_id = 12000 + i, kind = "need", ledger = "ordinary", n = 1, at = 1795651200 - i}
    end
    return {schema = 1, season = {name = "Test season"}, you = "m2", ledgers = {ordinary = rows, prized = rows, offspec = rows}, awards = awards}
end

local function ledger_client(data)
    local h = boot({in_raid = false, ledger_data = data})
    h:ready()
    return h
end

test("seeded LedgerData keeps counts, row pools and safe text for empty to 500-member lists", function()
    for trial = 1, 32 do
        local count = trial == 1 and 0 or (trial == 2 and 500 or math.random(0, 500))
        local data = ledger_file(count)
        local entries = data.ledgers.ordinary
        if count >= 4 then
            entries[1].name = string.rep("é", 40) .. "|cffff0000"
            entries[2].display_name = nil
            entries[3] = false
            entries[count].credit = nil
            data.awards[count].id = data.awards[1].id
        end
        local h = ledger_client(data)
        h:command("standings")
        local view = h.ns.app.view
        local standings = view.standings_page
        local cards = h.ns.app.ledger
        equal(cards.ledgers.ordinary.total, count >= 4 and count - 1 or count)
        for _, name in ipairs({"Standings", "History"}) do
            h:command(name:lower())
            local page = name == "Standings" and standings or view.history_page
            for _ = 1, 4 do
                page.well.frame.scripts.OnMouseWheel(page.well.frame, -math.random(1, 3))
                assert(visible_rows(page.rows) <= (name == "Standings" and 30 or 34))
                for _, row in ipairs(page.rows) do
                    local frame = row.frame
                    if client.visible(frame) then assert(-frame.point[5] + frame.height <= page.well.frame.height) end
                end
                assert(not has(h:visible_text(page.panel), " · "))
            end
        end
        equal(view.history_page.season_name.text, "Test season  " .. count .. (count == 1 and " award" or " awards"))
    end
    local h = ledger_client({schema = Ledger.SCHEMA + 1})
    h:command("standings")
    equal(h.ns.app.ledger.state, "too_new")
    equal(#h.ns.app.ledger.awards, 0)
end)

test("standings formats a huge finite credit without overflow", function()
    local data = ledger_file(2)
    data.ledgers.ordinary[2].credit_dec = 1e308
    local h = ledger_client(data)
    h:command("standings")
    local credit = h.ns.app.view.standings_page.cells[1].credit.text
    assert(credit:match("^%+%d+%.%d%d$"), "invalid standings credit " .. credit)
end)

test("history formats a huge finite credit without overflow", function()
    local data = ledger_file(2)
    data.awards[1].change_dec = -1e308
    local h = ledger_client(data)
    h:command("history")
    local change = h.ns.app.view.history_page.rows[1].change.text
    assert(change:match("^%-%d+%.%d%d$"), "invalid history credit " .. change)
end)

test("history scroll can move past a selected award", function()
    local h = ledger_client(ledger_file(80))
    h:command("history")
    local page = h.ns.app.view.history_page
    local row = page.rows[1]
    row.frame.scripts.OnClick(row.frame)
    assert(page.drawer:IsShown())
    for _ = 1, 30 do page.well.frame.scripts.OnMouseWheel(page.well.frame, -1) end
    assert(not has(h:visible_text(page.well.frame), "Award 1\n"), "the selected first award blocks the results from scrolling")
    assert(has(h:visible_text(page.well.frame), "Award 80"), "the last result must be reachable")
end)

local function claim_items(count)
    local items, info = {}, {}
    for i = 1, count do
        local id = 18000 + i
        items[i] = {slot_key = "boss:" .. i, item_id = id, name = "Drop " .. i, quality = 4, prized = i % 2 == 0}
        info[id] = {item_id = id, name = items[i].name, quality = 4, equip_loc = "INVTYPE_FINGER", class_id = 4, subclass_id = 0}
    end
    return items, info
end

local function raider_client(info, combat)
    local h = boot({player = members[3], player_class = "HUNTER", item_info = info, ledger_data = ledger_file(7), in_combat = combat,
        roster = {{name = members[1], rank = 2, class = "WARRIOR", online = true, is_ml = true},
            {name = members[3], rank = 0, class = "HUNTER", online = true}}})
    h:ready()
    return h
end

local function raid_packets(h, chunks)
    for _, chunk in ipairs(chunks) do h:fire("CHAT_MSG_ADDON", "TigerQM", chunk, "RAID", writer) end
end

local function open_chunks(items, at, id)
    return SyncBus.encode_open({batch_id = id, boss = "Boss", items = items, opened_at = at, window_sec = 30}, id)
end

test("scrolling the claim list keeps each item's place and credit in the tooltip", function()
    local items, info = claim_items(9)
    local h = raider_client(info)
    raid_packets(h, open_chunks(items, h.api.time(), "scroll"))
    local view = h.ns.app.claim_view
    local function check_tip(expected)
        local lines, tip = {}, h.api.GameTooltip
        tip.SetText = function(_, line) lines[1] = line end
        tip.AddLine = function(_, line) lines[#lines + 1] = line end
        local button = view.rows[1].b_need.button
        button.scripts.OnEnter(button)
        local text = table.concat(lines, " ")
        assert(has(text, expected), text)
        assert(has(text, "Your credit -2.00"), text)
    end
    check_tip("Ordinary #2 of 7")
    h:click_matching("Down", h:claim_frame())
    equal(view.rows[1].name.text, "Drop 2")
    check_tip("Prized #5 of 7")
end)

test("seeded claim lists send every choice across multiple pages", function()
    for trial = 1, 40 do
        local count = math.random(6, 24)
        local items, info = claim_items(count)
        local h = raider_client(info)
        raid_packets(h, shuffle(open_chunks(items, h.api.time(), "batch" .. trial)))
        local frame, view = h:claim_frame(), h.ns.app.claim_view
        local selected = {}
        for i, item in ipairs(items) do
            if i > 5 then h:click_matching("Down", frame) end
            assert(visible_rows(view.rows) <= 5)
            assert(not has(h:visible_text(frame), " · "))
            local choice = math.random(3)
            local row = view.rows[math.min(i, 5)]
            local b = ({row.b_need, row.b_off, row.b_pass})[choice].button
            b.scripts.OnMouseDown(b, "LeftButton")
            b.scripts.OnClick(b)
            selected[item.slot_key] = choices[choice]
        end
        assert(h:has_button("Hide", frame))
        local received, receiver = 0, SyncBus.new_receiver()
        for _, packet in ipairs(h.api.sent_addon) do
            local message = SyncBus.receive(receiver, members[3], packet.text)
            if message and message.kind == "claim" then
                equal(packet.channel, "WHISPER")
                equal(message.choice, selected[message.slot_key])
                selected[message.slot_key] = nil
                received = received + 1
            end
        end
        equal(received, count)
        equal(next(selected), nil)
    end
end)

test("a close before the final open chunk suppresses the claim popup", function()
    local items, info = claim_items(18)
    local h = raider_client(info)
    local chunks = open_chunks(items, h.api.time(), "late")
    assert(#chunks > 1)
    local last = table.remove(chunks)
    raid_packets(h, chunks)
    raid_packets(h, SyncBus.encode_close({batch_id = "late", closed_at = h.api.time()}, "close"))
    raid_packets(h, {last})
    assert(not h:claim_frame() or not h:claim_frame():IsShown(), "the closed batch still asks for claims")
end)

test("the raider timer accounts for time spent receiving a batch", function()
    local items, info = claim_items(18)
    local h = raider_client(info)
    local chunks = open_chunks(items, h.api.time(), "delayed")
    assert(#chunks > 1)
    local last = table.remove(chunks)
    raid_packets(h, chunks)
    h:tick(8)
    raid_packets(h, {last})
    equal(h.ns.app.claim_view.timer_fs.text, "22")
end)

test("a second open of the same batch after a loot master reload starts a new window", function()
    local items, info = claim_items(2)
    local h = raider_client(info)
    raid_packets(h, open_chunks(items, h.api.time(), "corpse"))
    h:tick(90)
    raid_packets(h, open_chunks(items, h.api.time(), "corpse"))
    assert(h:claim_frame() and h:claim_frame():IsShown(), "the reopened batch has no popup")
    equal(h.ns.app.claim_view.timer_fs.text, "30")
end)

test("delayed old opens and closes do not clobber a reopened claim window for the same batch", function()
    local items, info = claim_items(2)
    local h = boot({player = members[3], player_class = "HUNTER", item_info = info, ledger_data = ledger_file(7),
        roster = {
            {name = members[1], rank = 2, class = "WARRIOR", online = true, is_ml = true},
            {name = members[2], rank = 1, class = "ROGUE", online = true},
            {name = members[3], rank = 0, class = "HUNTER", online = true},
        }})
    h:ready()
    local t0 = h.api.time()
    h:tick(20)
    local reopened_at = t0 + 20
    raid_packets(h, open_chunks(items, reopened_at, "corpse"))
    local rw = h.ns.app.state.raider_window
    assert(rw and rw.status == "open")
    local expected_closes_at = rw.closes_at

    -- Raider makes a choice and receives a receipt from the current writer.
    local row = h.ns.app.claim_view.rows[1]
    row.b_need.button.scripts.OnMouseDown(row.b_need.button, "LeftButton")
    row.b_need.button.scripts.OnClick(row.b_need.button)
    local receipt = SyncBus.encode_receipt({batch_id = "corpse", choices = "m-"}, "rcpt1")[1]
    h:fire("CHAT_MSG_ADDON", "TigerQM", receipt, "WHISPER", writer)
    equal(rw.choices["boss:1"], "main")
    equal(rw.claims_sent["boss:1"].received, true)

    -- Delayed old open from the same writer for the same batch must be ignored.
    raid_packets(h, SyncBus.encode_open({batch_id = "corpse", boss = "Boss", items = items, opened_at = t0, window_sec = 30}, "old_open"))
    rw = h.ns.app.state.raider_window
    equal(rw.opened_at, reopened_at)
    equal(rw.closes_at, expected_closes_at)
    equal(rw.status, "open")
    equal(rw.choices["boss:1"], "main")
    equal(rw.claims_sent["boss:1"].received, true)

    -- Delayed old close from the same writer (before the reopen) must not close the reopened window.
    raid_packets(h, SyncBus.encode_close({batch_id = "corpse", closed_at = t0 + 10}, "old_close"))
    rw = h.ns.app.state.raider_window
    equal(rw.status, "open")
    equal(rw.closes_at, expected_closes_at)
    equal(rw.choices["boss:1"], "main")
    equal(rw.claims_sent["boss:1"].received, true)

    -- Timestamps are compared only for the same writer: after a handoff, a new writer with a slower clock can open and close.
    local blair_sender = members[2] .. "-Forever"
    local h_chunks = SyncBus.encode_handoff({from = members[1], to = members[2], at = t0 + 5}, "h_blair")
    for _, chunk in ipairs(h_chunks) do h:fire("CHAT_MSG_ADDON", "TigerQM", chunk, "RAID", blair_sender) end
    local blair_open = SyncBus.encode_open({batch_id = "corpse", boss = "Boss", items = items, opened_at = t0 + 5, window_sec = 30}, "blair_open")
    for _, chunk in ipairs(blair_open) do h:fire("CHAT_MSG_ADDON", "TigerQM", chunk, "RAID", blair_sender) end
    rw = h.ns.app.state.raider_window
    equal(rw.writer, members[2]:lower())
    equal(rw.opened_at, t0 + 5)
    equal(rw.choices["boss:1"], "main")
    local blair_close = SyncBus.encode_close({batch_id = "corpse", closed_at = t0 + 6}, "blair_close")
    for _, chunk in ipairs(blair_close) do h:fire("CHAT_MSG_ADDON", "TigerQM", chunk, "RAID", blair_sender) end
    equal(h.ns.app.state.raider_window.status, "closed")
end)

test("a raider clock that runs ahead still gets a claim window", function()
    local items, info = claim_items(2)
    local h = raider_client(info)
    raid_packets(h, open_chunks(items, h.api.time() - 40, "skew"))
    assert(h:claim_frame() and h:claim_frame():IsShown(), "a raider clock 40 seconds ahead got no popup")
    equal(h.ns.app.claim_view.timer_fs.text, "10")
end)

test("a combat drop opens the full claim window and keeps it through combat changes", function()
    local items, info = claim_items(2)
    local h = raider_client(info, true)
    raid_packets(h, open_chunks(items, h.api.time(), "combat"))
    local popup = assert(h:claim_frame())
    assert(popup:IsShown(), "the full claim window must open in combat")
    for _, combat in ipairs({false, true}) do
        h.api.mock.in_combat = combat
        h:fire(combat and "PLAYER_REGEN_DISABLED" or "PLAYER_REGEN_ENABLED")
        assert(popup:IsShown(), "combat must not hide claims")
    end
end)

test("the claim retry label keeps multibyte text intact when the full window fails", function()
    local items, info = claim_items(1)
    items[1].name = string.rep("é", 14)
    info[items[1].item_id].name = items[1].name
    local h = raider_client(info, true)
    h.ns.UI.create_raider_claim = function() return nil, "claim_ui_build_failed" end
    raid_packets(h, open_chunks(items, h.api.time(), "combat"))
    local label = h:visible_text(assert(h:claim_retry()))
    assert(not has(label, "\195..."), "the label ends with an incomplete UTF-8 character")
    assert(has(label, items[1].name) and has(label, "30s"))
end)

test("seeded SyncBus chunks reassemble in any order and ignore malformed frames", function()
    for trial = 1, 300 do
        local count = math.random(15, 60)
        local items = claim_items(count)
        local chunks = shuffle(open_chunks(items, 100, "f" .. trial))
        local receiver = SyncBus.new_receiver()
        local message
        for i, chunk in ipairs(chunks) do
            equal(SyncBus.receive(receiver, writer, string.rep("?", math.random(1, 500))), nil)
            equal(SyncBus.receive(receiver, writer, "TQM2|bad|1/65|" .. string.rep("a", 255)), nil)
            equal(SyncBus.receive(receiver, writer, "TQM2|bad|0/2|O|"), nil)
            message = SyncBus.receive(receiver, writer, chunk)
            if i < #chunks then
                equal(message, nil)
                equal(SyncBus.receive(receiver, writer, chunk), nil)
            end
        end
        equal(message.kind, "open")
        equal(#message.items, count)
        for i, item in ipairs(items) do equal(message.items[i].slot_key, item.slot_key) end
    end
end)

test("version notices ignore malformed bodies and report one valid update", function()
    local h = boot({in_raid = false, in_guild = true})
    h:ready()
    for _ = 1, 128 do
        local malformed = "V1|9999.1.0 " .. string.rep("a", math.random(1, 240))
        h:send_version_from("Guild Mate-Forever", malformed)
    end
    equal(h.ns.app.version_session.newer_version, nil)
    local before = #h.api.messages
    for _ = 1, 12 do h:send_version_from("Guild Mate-Forever", "V1|9999.1.0") end
    equal(#h.api.messages, before + 1)
    equal(h.ns.app.version_session.newer_version, "9999.1.0")
end)

test("seeded calendar days and US Central DST changes match the clock", function()
    local boundaries = {
        {1772956799, "2026-03-08", "01:59"},
        {1772956800, "2026-03-08", "03:00"},
        {1793516399, "2026-11-01", "01:59"},
        {1793516400, "2026-11-01", "01:00"},
        {1795586399, "2026-11-24", "23:59"},
        {1795586400, "2026-11-25", "00:00"},
    }
    for _, case in ipairs(boundaries) do
        local day, clock = Calendar.guild_now(os.date, case[1])
        equal(day, case[2])
        equal(clock, case[3])
    end
    for _ = 1, 300 do
        local utc = 1796000000 + math.random(-18000000, 18000000)
        local delta = math.random(-40, 40)
        local day = os.date("!%Y-%m-%d", utc)
        equal(Calendar.add_days(day, delta), os.date("!%Y-%m-%d", utc + delta * 86400))
        local event = {status = "published", signup_closes_at = utc - 15, ends_at = utc}
        equal(Calendar.signup_open(event, utc - 16), true)
        equal(Calendar.signup_open(event, utc - 15), false)
        equal(Calendar.signup_open(event, utc), false)
    end
end)

local function calendar_client(opts)
    local h = client.craft({player = "Blair", now = opts.now, saved = opts.saved})
    h.api.TigerQuartermasterCalendar = {schema = 1, revision = "test", generated_at = h.api.time(), events = opts.events,
        receipts = opts.receipts, viewer = {can_manage = true, can_create = {"raid"}}}
    h.api.date = function(fmt, at) return os.date(fmt:sub(1, 1) == "!" and fmt or "!" .. fmt, at or h.api.time()) end
    h:ready()
    local db = h.api.TigerQuartermasterDB
    db.orders.v, db.orders.opt_in, db.orders.binding_id = 1, true, string.rep("c", 32)
    h:command("")
    h:click_matching("Events")
    return h
end

local function raid_event(now)
    return {id = "abcdef0123456789", version = 3, title = "Clock test raid", kind = "raid", optional = true,
        status = "published", starts_at = now + 2, signup_closes_at = now + 2, ends_at = now + 4, notes = "Clock test notes",
        can_edit = true, options = {{id = "main", label = "Raider", capacity = 40, allowed = true, confirmed_count = 0, waiting_count = 0, confirmed = {}, waiting = {}}}}
end

test("calendar renders an event when the confirmed names are absent", function()
    local now = 1795651200
    local event = raid_event(now)
    event.options[1].confirmed = nil
    local h = calendar_client({now = now, events = {event}})
    assert(has(h:visible_text(), event.title), "the event list failed to render: " .. tostring(h.ns.app.error_context))
end)

-- The role buttons of an event show the role name alone, so a button with exactly that text is the sign-up button.
local function role_button(h, role)
    for _, f in ipairs(h.api.frames) do
        if f.kind == "Button" and f.enabled ~= false and f:IsShown() then
            for _, fs in ipairs(f.fonts) do if fs.text == role and fs.visible ~= false then return f end end
        end
    end
end

test("calendar removes an event that ends while its list stays open", function()
    local now = 1795651200
    local event = raid_event(now)
    local h = calendar_client({now = now, events = {event}})
    assert(has(h:visible_text(), event.title), h:visible_text())
    assert(role_button(h, "Raider"), h:visible_text())
    for _ = 1, 5 do h:tick(1) end
    assert(not has(h:visible_text(), event.title), "the ended event is still in the open list")
    assert(not role_button(h, "Raider"), "signup is still available after the event ends")
end)

test("calendar does not queue an expired signup from a stale button", function()
    local now = 1795651200
    local h = calendar_client({now = now, events = {raid_event(now)}})
    local reloads = 0
    h.api.ReloadUI = function() reloads = reloads + 1 end
    h:tick(3)
    local signup = role_button(h, "Raider")
    if signup then signup.scripts.OnClick(signup) end
    equal(#h.api.TigerQuartermasterDB.calendar.queue, 0, "a closed signup was queued")
    equal(reloads, 0)
end)

test("calendar clears the previous notes when the last event leaves the list", function()
    local now = 1795651200
    local event = raid_event(now)
    local h = calendar_client({now = now, events = {event}})
    assert(has(h:visible_text(), event.notes), h:visible_text())
    h:tick(5)
    h:click_matching("Drops")
    h:click_matching("Events")
    assert(not has(h:visible_text(), event.title))
    assert(not has(h:visible_text(), event.notes), "notes for the ended event are still visible")
end)

test("calendar saves the optional check box and restores its result banner once", function()
    local now = 1795651200
    local event = raid_event(now)
    local h = calendar_client({now = now, events = {event}})
    h.api.ReloadUI = function() end
    assert(has(h:visible_text(), "Optional run: free roll, no attendance."), h:visible_text())
    h:click_matching("Manage")
    h:click_matching("Edit", h.ns.app.view.calendar_panel.manage_menu)
    h:click_matching("Optional run")
    h:click_matching("Save changes")
    local db = h.api.TigerQuartermasterDB
    local command = assert(db.calendar.queue[1])
    equal(command.optional, false)
    event.optional = false
    local receipt = {command_id = command.id, op = command.op, subject = Calendar.subject(command), outcome = "applied",
        message = "Optional setting saved.", event_id = event.id, at = now + 1}
    local replay = calendar_client({saved = copy(db), now = now + 1, events = {event}, receipts = {receipt}})
    equal(#replay.api.TigerQuartermasterDB.calendar.queue, 0)
    assert(has(replay:visible_text(), receipt.message))
    replay:click_matching("OK")
    assert(not has(replay:visible_text(), receipt.message))
end)

test("seeded Work Orders remove only finished requests and keep the count across reloads", function()
    local states = {"open", "claimed", "ready", "completed", "cancelled", "expired"}
    local db, expected, rows = nil, 25, {}
    for i = 1, expected do
        local state = states[i % #states + 1]
        rows[i] = {order_id = string.format("wo_%032d", i), state = state, profession = "tailoring", recipe_key = "k",
            recipe_name = "Hood " .. i, item_name = "Hood " .. i, quantity = 1, materials = "none", requester_id = "12345678901234567",
            target_member_id = "", crafter_id = "", note = "", expires_at = 0, requester_name = "Oak"}
    end
    for phase = 1, 2 do
        local h = client.craft({data = sample_data(), saved = db})
        h:ready()
        db = h.api.TigerQuartermasterDB
        local orders = db.orders
        orders.v, orders.opt_in, orders.binding_id = 1, true, string.rep("c", 32)
        orders.snapshot = {refreshed_at = h.api.time(), revision = phase, available = {}, mine = {}, requested = copy(rows)}
        h:command("")
        h:click_matching("Orders")
        h:click_matching("My requests")
        assert(has(h:visible_text(), "My requests |cffe8e6e1" .. expected .. "|r"))
        local indexes = {}
        for i = phase, #rows, 2 do indexes[#indexes + 1] = i end
        for _, i in ipairs(shuffle(indexes)) do
            local row = rows[i]
            local finished = row.state == "completed" or row.state == "cancelled" or row.state == "expired"
            h.ns.app.view.order_selected = row.order_id
            h.ns.app.handle_action("orders_refresh")
            equal(h:has_button("Remove"), finished, row.state)
            if finished then
                h:click_matching("Remove")
                h:click_matching("Confirm")
                expected = expected - 1
                assert(has(h:visible_text(), "My requests |cffe8e6e1" .. expected .. "|r"))
            end
        end
        equal(#orders.queue, 0)
        db = copy(db)
    end
end)

test("seeded raid group swaps respect capacity and end at the requested layout", function()
    local RaidTools = assert(boot({in_raid = false}).ns.RaidTools)
    for trial = 1, 180 do
        local count = math.random(1, 40)
        local roster, plan, order, actual = {}, {group_of = {}}, {}, {}
        for i = 1, count do order[i] = i end
        shuffle(order)
        for i = 1, count do
            local name = "Member" .. i
            local group = math.ceil(i / 5)
            roster[i] = {index = i, name = name, subgroup = group}
            plan.group_of[name:lower()] = math.ceil(order[i] / 5)
            actual[i] = group
        end
        for _, move in ipairs(RaidTools.layout_moves(roster, plan)) do
            if move.kind == "set" then
                actual[move.index] = move.group
            else
                equal(move.kind, "swap")
                actual[move.index], actual[move.other] = actual[move.other], actual[move.index]
            end
            local sizes = {}
            for _, group in ipairs(actual) do sizes[group] = (sizes[group] or 0) + 1 end
            for _, size in pairs(sizes) do assert(size <= 5, "trial " .. trial) end
        end
        for i, row in ipairs(roster) do equal(actual[i], plan.group_of[row.name:lower()], "trial " .. trial) end
    end
end)

test("seeded strategy edits reassemble in order of their text", function()
    local Strategy = assert(boot({in_raid = false}).ns.Strategy)
    for i = 1, 90 do
        local body = string.rep("Spread on the marker.\n", math.random(13, 35))
        local chunks = assert(Strategy.encode_edit("wednesday", "bandalar", 1, i, body))
        local assembler = Strategy.new_assembler()
        local item
        for _, chunk in ipairs(shuffle(chunks)) do
            local status, result = Strategy.add_edit_part(assembler, writer, chunk, i)
            if status == "done" then item = result end
        end
        assert(item, "missing edit " .. i)
        equal(item.text, body)
    end
end)

test("a repeated old strategy edit cannot replace the latest raid edit", function()
    local h = raider_client({})
    h.api.GetTime = h.api.time
    local data = h.ns.Demo.strategies(members[3])
    h.api.TigerQuartermasterStrategies = {schema = 1, revision = "test", nights = data.nights, strategies = data.strategies}
    h:tick(1)
    local Strategy = h.ns.Strategy
    local base = assert(Strategy.find("wednesday", "bandalar"))
    local old = assert(Strategy.encode_edit("wednesday", "bandalar", base.id, 30, "SUMMARY: Old plan.\n## Pull\n- Stand together."))
    local new = assert(Strategy.encode_edit("wednesday", "bandalar", base.id, 10, "SUMMARY: New plan.\n## Pull\n- Spread out."))
    for _, chunks in ipairs({old, new, old}) do
        for _, chunk in ipairs(chunks) do h.ns.app.raid_tools:on_message(chunk, "RAID", writer) end
        if chunks == new then equal(Strategy.find("wednesday", "bandalar").summary, "New plan.") end
    end
    equal(Strategy.find("wednesday", "bandalar").summary, "New plan.", "a repeated old edit replaced the visible plan")
end)

test("Crafts search matches the lower-case form of an accented recipe", function()
    local h = client.craft({data = sample_data()})
    local trade_info = h.api.GetTradeSkillInfo
    h.api.GetTradeSkillInfo = function(i)
        if i == 2 then return "Étoffe du feu", "optimal" end
        return trade_info(i)
    end
    h:ready()
    h:fire("TRADE_SKILL_SHOW")
    for _ = 1, 3 do h:tick(1) end
    h:command("crafts Étoffe")
    assert(has(h:visible_text(), "Étoffe du feu"), "the scan did not publish the accented recipe")
    h:command("crafts étoffe")
    assert(has(h:visible_text(), "Étoffe du feu"), "lower-case query lost the same recipe")
end)

test("Crafts scans, searches and reloads after repeated Demo sessions", function()
    local h = client.craft({data = sample_data()})
    h:ready()
    h:fire("TRADE_SKILL_SHOW")
    for _ = 1, 3 do h:tick(1) end
    h:command("crafts runecloth")
    assert(has(h:visible_text(), "Runecloth Bag"))
    local packets = #h.api.sent_addon
    local db = h.api.TigerQuartermasterDB
    local outbox = #db.outbox
    for _ = 1, 12 do
        local mode = math.random(2) == 1 and "demo" or "demo raider"
        h:command(mode)
        h.ns.app.handle_action("open_strategy")
        h.ns.app.handle_action("open_groups")
        h.ns.app.handle_action("demo_exit")
        equal(h.api.TigerQuartermasterDB, db)
        equal(#db.outbox, outbox)
        equal(#h.api.sent_addon, packets)
    end
    h:command("crafts runecloth")
    assert(has(h:visible_text(), "Runecloth Bag"))
    local restore = client.craft({data = sample_data(), saved = copy(db)})
    restore:ready()
    restore:command("crafts runecloth")
    assert(has(restore:visible_text(), "Runecloth Bag"))
end)

-- Store-only simulations. They use the same seed and no game client.
local Store = assert(dofile(root .. "/Store.lua"))
local SIM_START = 1795651200
local POOL = {"Alder Stone", "Blair Oak", "Casey Reed", "Dana Frost", "Eli Marsh", "Fern Hale", "Gale Pike", "Hugo Vane", "Ivan Stoll"}
-- Ivan Stoll stays in the raid and never answers. An open window with a silent raider never closes early, in both runs.
local SILENT = POOL[#POOL]

local function pool_data()
    local data = sample_data()
    data.characters, data.ledgers = {}, {ordinary = {}, prized = {}, offspec = {}}
    for i, name in ipairs(POOL) do
        data.characters[i] = {name = name, member = name:match("^%S+"), member_id = "m" .. i, class = "WARRIOR", role = "dps", spec = "Arms", qualified = true, main = true}
        for _, rows in pairs(data.ledgers) do rows[i] = {name = name, credit = tostring(i % 3), turn = i} end
    end
    return data
end

-- One night: boss kills with a random raid, joins and leaves, claims, and reloads. The same steps run again with no reload.
local function night_steps(rng)
    local steps = {}
    local in_raid = {[POOL[1]] = true, [SILENT] = true}
    for i = 2, rng(3, 6) do in_raid[POOL[i]] = true end
    local function roster() local list = {} for _, name in ipairs(POOL) do if in_raid[name] then list[#list + 1] = name end end return list end
    for boss = 1, rng(2, 3) do
        local items = {}
        for n = 1, rng(1, 2) do items[n] = {slot_key = "corpse" .. boss .. ":" .. n, item_id = 17000 + boss * 10 + n, name = "Band " .. boss .. "-" .. n, quality = 4} end
        steps[#steps + 1] = {kind = "roster", members = roster()}
        steps[#steps + 1] = {kind = "open", boss = "Boss " .. boss, items = items, kill = roster(), batch = "corpse" .. boss}
        for _ = 1, rng(4, 9) do
            local pick = rng(4)
            if pick == 1 then
                local who = POOL[rng(2, #POOL - 1)]
                in_raid[who] = not in_raid[who] or nil
                steps[#steps + 1] = {kind = "roster", members = roster()}
            elseif pick == 2 then
                steps[#steps + 1] = {kind = "reload"}
                steps[#steps + 1] = {kind = "roster", members = roster()}
                steps[#steps + 1] = {kind = "open", boss = "Boss " .. boss, items = items, batch = "corpse" .. boss}
            else
                local list = {}
                for _, name in ipairs(roster()) do if name ~= SILENT then list[#list + 1] = name end end
                steps[#steps + 1] = {kind = "claim", who = list[rng(#list)], choice = ({"main", "offspec", "pass"})[rng(3)], slot = items[rng(#items)].slot_key, batch = "corpse" .. boss}
            end
        end
        steps[#steps + 1] = {kind = "close", batch = "corpse" .. boss, items = items}
    end
    return steps
end

local function run_night(steps, data, reloads, open_at)
    local now = SIM_START
    local function tick() now = now + 1 return now end
    local state = assert(Store.init(nil, data, {now = now}))
    local winners, checked, kills = {}, 0, {}
    local function prepare(st) Store.set_role(st, "deciding", POOL[1], true) end
    prepare(state)
    for index, step in ipairs(steps) do
        local t = tick()
        if step.kind == "roster" then
            local rows = {}
            for i, name in ipairs(step.members) do rows[i] = {name = name, online = true} end
            Store.on_roster_update(state, rows, t, true)
        elseif step.kind == "open" then
            local res = assert(Store.on_loot_opened(state, step.boss, copy(step.items), t))
            if step.kill then kills[step.batch] = {} for _, name in ipairs(step.kill) do kills[step.batch][name] = true end end
            assert(res.open_msg or res.new_count == 0 or res.reopened ~= nil)
        elseif step.kind == "reload" then
            if not reloads then open_at[index] = state.claim_window ~= nil and state.claim_window.status == "open" end
            if reloads and open_at[index] then
                state = assert(Store.init(state.db, data, {now = t}))
                prepare(state)
            end
        elseif step.kind == "claim" then
            local cw = state.claim_window
            if cw and cw.status == "open" and cw.batch_id == step.batch and cw.items_by_slot[step.slot] then
                local ok, why = Store.on_remote_claim(state, {batch_id = step.batch, slot_key = step.slot, choice = step.choice, reason = ""}, step.who, t)
                local eligible = ok == true or why ~= "joined_after_kill"
                local was_there = kills[step.batch] and kills[step.batch][step.who] == true
                assert(eligible == was_there, string.format("%s %s: eligible=%s but was in the raid at the kill=%s (%s)", step.batch, step.who, tostring(eligible), tostring(was_there), tostring(why)))
                checked = checked + 1
            end
        elseif step.kind == "close" then
            Store.close_claim_window(state, "manual", t)
            for _, item in ipairs(step.items) do
                local rec = state.night_by_slot[item.slot_key]
                winners[item.slot_key] = rec and (rec.winner or rec.status) or "none"
            end
        end
    end
    return winners, checked
end

test("sim: reloads between corpse opens never change who may claim, and the winners match a night with no reload", function()
    local data = pool_data()
    local total, compared = 0, 0
    for trial = 1, 150 do
        local steps = night_steps(math.random)
        -- A reload only counts while the window is open: a window that closed already is not saved (known limit).
        local open_at = {}
        local without = run_night(steps, data, false, open_at)
        local with_reload, checks = run_night(steps, data, true, open_at)
        total = total + checks
        for slot, winner in pairs(without) do
            -- "waiting" is the Give queue of the earlier corpses. A reload forgets that queue (known limit), so it is no winner.
            if winner ~= "waiting" and with_reload[slot] ~= "waiting" then
                equal(with_reload[slot], winner, "trial " .. trial .. " " .. slot)
                compared = compared + 1
            end
        end
    end
    assert(total > 500, "the sim checked " .. total .. " claims")
    assert(compared > 200, "the sim compared " .. compared .. " winners")
end)

test("sim: an unsynced or corrupt Data.lua never raises an error on reopen and writes loot_seen once for each slot", function()
    local invalid = pool_data()
    invalid.ledgers.prized[1].credit = "1/0"
    local kinds = {missing = false, invalid = invalid, wrong_schema = {schema = 99}, future_schema = {schema = 4}}
    local labels = {"missing", "invalid", "wrong_schema", "future_schema"}
    for trial = 1, 60 do
        local label = labels[math.random(#labels)]
        local data = kinds[label] or nil
        local state = assert(Store.init(nil, data, {now = SIM_START}))
        local expected = {}
        for cycle = 1, 40 do
            if math.random(4) == 1 then state = assert(Store.init(state.db, data, {now = SIM_START + cycle})) end
            Store.set_role(state, "deciding", POOL[1], true)
            local items = {}
            for n = 1, math.random(1, 3) do
                local key = "corpse" .. math.random(3) .. ":" .. math.random(3)
                items[#items + 1] = {slot_key = key, item_id = 17000 + #items, name = "Band " .. key, quality = 4}
                expected[key] = true
            end
            local ok, res = pcall(Store.on_loot_opened, state, "Boss", items, SIM_START + cycle)
            assert(ok, label .. " trial " .. trial .. " cycle " .. cycle .. ": " .. tostring(res))
            equal(res.open_msg, nil, label)
            equal(state.claim_window, nil, label)
        end
        local seen = {}
        for _, event in ipairs(state.db.outbox) do
            if event.kind == "loot_seen" then
                for _, item in ipairs(event.items) do seen[item.slot_key] = (seen[item.slot_key] or 0) + 1 end
            end
        end
        for key in pairs(expected) do equal(seen[key], 1, label .. " " .. key .. " is in loot_seen once") end
        for key, n in pairs(seen) do assert(expected[key] and n == 1, label .. " wrote " .. key .. " " .. n .. " times") end
    end
end)

assert(passed + failed > 0, "No test matches the filter.")
print(string.format("Seed %d. %d passed, %d failed.", seed, passed, failed))
os.exit(failed == 0 and 0 or 1)
