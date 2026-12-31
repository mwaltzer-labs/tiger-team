-- Exercise the packaged modules through the same event frame as the game.
local H = dofile("addon/test/qa-client.lua")
local eq = H.equal
local start = 1795651200
local binding = string.rep("a", 32)
local function boot(officer, saved, setup)
    local opts = {saved = saved, now = start + 120, player = officer and "Oak" or "Alder", player_class = "WARLOCK",
        npc = "Birch", data = H.data(), in_raid = true,
        roster = {{name = "Oak", class = "WARLOCK", rank = 2, online = true, is_ml = true, zone = "Cave"},
            {name = "Alder", class = "WARRIOR", rank = 0, online = true, zone = "Town"}}}
    local h = H.craft(opts)
    local api = h.api
    local names = {"Oak", "Alder", "Blair", "Birch"}
    api.GetGuildRosterInfo = function(i) return names[i], "Guild", ({1, 2, 0, 2})[i], 60, nil, nil, nil, nil, true end
    api.TigerQuartermasterData.bench_nights_30d = {Birch = 1, Blair = 3}
    api.TigerQuartermasterLedgerData = {
        schema = 1, you = "m1", season = {name = "Test"}, ledgers = {ordinary = {
            {name = "Oak", member_id = "m1", credit_dec = 1, turn = 1}, {name = "Birch", member_id = "m2", credit_dec = 2, turn = 2}}},
        you_profile = {character = "Oak", spec = "Fire", active_spec = "Frost", character_id = 8, differs_from_me = true, version = "v1",
            missing_enchants = {{slot = 4, item_id = 42}}, crew = "Amber"},
        my_attendance = {credited_count = 4, required_count = 6, raids = {{title = "Cave", status = "bench", bench_minutes = 65}}},
        my_loot_incidents = {{item_name = "Stone", kind = "review"}}, main_alt = {{main = "Birch", character = "Elm", crew = "Onyx"}},
        profession_shortages = {{label = "Mining", mains = 1, characters = 2}}, prized_catalog = {{item_id = 42, name = "Stone"}},
        bis_lists = {{class = "Mage", spec = "Frost", slot = "Head", rank = 1, source = "Bear", item_id = 43, item_name = "Hat"}},
        worn_items = {["42"] = {"Birch"}}, boss_kills = {Bear = 11},
        awards = {{item_id = 42, winner = "Elm", at = 9}, {item_id = 42, winner = "Oak", at = 8}},
    }
    api.Enum = {TooltipDataType = {Item = 0}}
    api.TooltipDataProcessor = {AddTooltipPostCall = function(_, fn) api.item_tip = fn end}
    api.C_ChatInfo.InChatMessagingLockdown = function() return api.chat_locked end
    api.SendChatMessage = function(line, channel, _, to)
        assert(not api.mock.in_combat and not api.chat_locked)
        api.posted[#api.posted + 1] = {line, channel, to}
    end
    api.posted = {}
    api.InviteUnit = function(name) assert(not api.mock.in_combat); api.invited = name end
    api.SetRaidSubgroup = function(i, group) assert(not api.mock.in_combat); api.subgroup = {i, group} end
    api.TigerQuartermasterData.raid = {id = 512, title = "Onyx", starts_at = start, ends_at = start + 7200}
    if setup then setup(api) end
    h:ready()
    local s = assert(h.ns.app.guild_ops)
    s.pages_test = h.ns.MemberPages
    s.db.orders = {v = 1, opt_in = true, binding_id = binding, queue = {}}
    assert(s:roster())
    eq(s.officer, officer)
    return h, api, s, h.ns.ClientAdapter
end

local function page(s, name)
    local rows, actions = {}, {}
    local function add(a, b, caption, action)
        rows[#rows + 1] = a .. " " .. b
        if caption then actions[caption] = action end
    end
    s.pages_test[name](s, add)
    return table.concat(rows, "\n"), actions
end

local h, api, s, client = boot(true)
local db, bus, read = s.db, s.courier, h.ns.Courier.read
local function contains(str, part) assert(str:find(part, 1, true), part .. " missing in " .. str) end
local function action(name, caption)
    local _, actions = page(s, name)
    return assert(actions[caption], caption .. " missing")
end
local function secret(value) return value == "hidden" end
api.issecretvalue = secret
api.canaccessvalue = function(v) return v ~= 999 end

local loaded = {}
local envelope
api.C_AddOns = {IsAddOnLoaded = function(name) return loaded[name] end, LoadAddOn = function(name)
    assert(not api.mock.in_combat and not loaded[name])
    if not envelope then return false end
    loaded[name] = true
    if name:find("Recap") then api.TigerQuartermasterRecapSlot = envelope
    else api.TigerQuartermasterSync, envelope = envelope, nil end
    return true
end}
local function slot(seq, slices, receipts, hint, id)
    envelope = {schema = 1, seq = seq, next_slot = hint, slices = slices, binding_id = id or binding, receipts = receipts}
    return read(bus, "sync")
end
api.mock.in_combat = true
assert(not slot(1, {}) and not next(loaded))
api.mock.in_combat = false
assert(slot(2, {market = {items = {{item_id = 42, average_7d = 80, trend_pct = 4, savesByCrafting = 11}},
    disenchant = {{quality = "Rare", itemLevels = "40-50", weapon = 33}}},
    news = {news = {{title = "Patch", summary = "Update", classes = {"warlock"}}}},
    strategies = {duties = {{boss = "Bear", raid_id = 512, text = "Cover", position = "primary", macro = "/raid Ready."}}}}, {}, 4))
assert(loaded.TigerTeamSyncSlot1)
assert(not slot(1, {news = {}}) and loaded.TigerTeamSyncSlot4)
local news_rows = {}
s.pages_test.News(s, function(a, b, _, _, hl, _, meta) news_rows[#news_rows + 1] = {title = a, text = b, hl = hl, meta = meta} end)
eq(news_rows[1].title, "Patch")
assert(news_rows[1].meta and news_rows[1].meta.mine == true, "News class match sets meta.mine without middot title prefix")
contains(page(s, "Market"), "save 11c")
contains(page(s, "Market"), "Weapon 33c")
assert(action("Duties", "Mark ready")())
local ready = db.strategies.queue[1]
eq(ready.op, "mark_boss_ready")
eq(ready.raid_id, 512)
assert(not slot(3, {}, {[ready.id] = "applied"}, nil, "wrong"))
eq(#db.strategies.queue, 1)
assert(slot(4, {bounties = {runs = {{label = "Run", run_id = "r", my_role = "tank",
    participants = {{name = "Birch", role = "recruit"}, {name = "Outsider", role = "recruit"}}}}}}, {[ready.id] = "refused"}))
eq(#db.strategies.queue, 0)
eq(db.strategies.last_result, "refused")
assert(action("Bounties", "Invite run")())
eq(api.invited, "Birch")
for _, caption in ipairs({"Claim healer", "Complete run", "Clear goal"}) do assert(action("Bounties", caption)()) end
eq(db.bounties.queue[1].role, "healer")
eq(db.bounties.queue[2].op, "complete_run")
eq(db.bounties.queue[3].op, "clear_goal")
assert(action("Passport", "Update spec")())
eq(db.ledger.queue[1].character_id, 8)
eq(db.ledger.queue[1].spec, "Frost")
contains(page(s, "Passport"), "bench 65 min")
contains(page(s, "Passport"), "Stone")
contains(page(s, "Directory"), "Mining")
contains(page(s, "Catalog"), "Worn by Birch")
contains(page(s, "Catalog"), "No drops in 11 kills.")
contains(page(s, "Simulator"), "rank #2")
s.delta = 2
contains(page(s, "Simulator"), "rank #1")
eq(s.ledger.ledgers.ordinary[1].credit_dec, 1)
local tip = {AddLine = function(t, line) t.line = line end}
api.item_tip(tip, {id = 42})
contains(tip.line, "Last won by Birch")
tip.line, api.mock.in_combat = nil, true
api.item_tip(tip, {id = 42})
assert(not tip.line)
api.mock.in_combat = false
api.item_tip(tip, {id = 999})
assert(not tip.line)
for i = 1, 12 do slot(4 + i, {}) end
local n = 0
for _ in pairs(loaded) do n = n + 1 end
eq(n, 12)
print("PASS companion slots, receipts, market, duties, bounties, passport, credit preview and provenance")

api.UnitResistance = function(_, index) return 0, index * 10 end
local set = client.resistance_set(api)
eq(set.shadow, 50)
local gear = {own = {}}
assert(h.ns.Gear.record(gear, "oak", "Oak", {}, start, set))
assert(not h.ns.Gear.record(gear, "oak", "Oak", {}, start + 1, set))
eq(gear.own.oak.resistance_sets[1].fire, 20)
api.UnitResistance = function() return 0, 999 end
assert(not client.resistance_set(api))
api.GetNumSavedInstances = function() return 1 end
api.GetSavedInstanceInfo = function() return "Barrow Deeps", 42, 300, 1, true, false, nil, true, 20, nil, 1 end
api.GetSavedInstanceEncounterInfo = function() return "Bear", 1, true end
assert(s:locks(true))
local lock = db.lockouts.queue[1].lockouts[1]
eq(lock.killed_bosses[1], "Bear")
eq(lock.reset_at, api.time() + 300)
lock.character_name, lock.role = "Oak", "tank"
api.TigerQuartermasterLockoutData = {lockouts = {lock}}
contains(page(s, "Lockouts"), "Barrow Deeps #42")
api.GetSavedInstanceEncounterInfo = function() return "hidden", 1, true end
assert(not s:locks(true))
assert(s:locks(false))
eq(#db.lockouts.queue, 1)
eq(db.lockouts.queue[1].shared, false)
eq(#db.lockouts.queue[1].lockouts, 0)
api.C_Container = {GetContainerNumSlots = function(bag) return bag <= 0 and 2 or 0 end,
    GetContainerItemInfo = function(bag, i) return {itemID = i == 2 and 22 or bag < 0 and 11 or 13463, stackCount = 4} end}
s:bags(true)
s:bags(false)
eq(db.local_inventory.Oak.bank[11], 4)
local stock_ok, stock_err = s:stock()
assert(not db.guild_bank and not stock_ok and stock_err == "Open the guild bank first, then send stock.")
api.C_GuildBank = {IsGuildBankEnabled = function() return true end}
api.MAX_GUILDBANK_SLOTS_PER_TAB = nil
api.GetNumGuildBankTabs = function() return 2 end
api.GetGuildBankTabInfo = function(tab)
    if tab == 1 then return "Consumables", 1, true, true end
    return "Officer", 1, false, false
end
api.GetGuildBankItemInfo = function(tab, slot)
    if tab == 1 and slot == 1 then return 134800, 12, false, false end
    if tab == 1 and slot == 98 then return 134801, 20, false, false end
    if tab == 2 and slot == 1 then return 134802, 99, false, false end
    return nil, 0, false, false
end
api.GetGuildBankItemLink = function(tab, slot)
    if tab == 1 and slot == 1 then return "|cffffffff|Hitem:13512:0|h[Flask of Supreme Power]|h|r" end
    if tab == 1 and slot == 98 then return "|cffffffff|Hitem:20520:0|h[Dark Rune]|h|r" end
    if tab == 2 and slot == 1 then return "|cffffffff|Hitem:13468:0|h[Black Lotus]|h|r" end
end
api.QueryGuildBankTab = function() end
h:fire("GUILDBANKFRAME_OPENED")
h:fire("GUILDBANKBAGSLOTS_CHANGED")
assert(s:stock())
local stock = db.guild_bank.queue[1]
eq(#stock.reagents, 2)
eq(stock.reagents[1].item_id, 13512)
eq(stock.reagents[1].count, 12)
eq(stock.reagents[2].item_id, 20520)
eq(stock.reagents[2].count, 20)
assert(stock.designated and not stock.bank and not stock.local_inventory)
api.TigerQuartermasterGuildBankData = {banks = {{character = "Guild Bank", reagents = stock.reagents}}}
contains(page(s, "Bank"), "Guild bank")
assert(not page(s, "Settings"):find("Use as guild bank", 1, true))
local other, foreign, member = boot(false)
foreign.C_GuildBank = api.C_GuildBank
foreign.GetNumGuildBankTabs = api.GetNumGuildBankTabs
foreign.GetGuildBankTabInfo = api.GetGuildBankTabInfo
foreign.GetGuildBankItemInfo = api.GetGuildBankItemInfo
foreign.GetGuildBankItemLink = api.GetGuildBankItemLink
assert(not member:stock() and not member:bench("Birch") and not member.db.bench)
foreign.GetGuildInfo = function() return "Other" end
assert(not member:locks(true) and not member.db.lockouts)
assert(not other.ns.Store.is_confirmed_guild_roster(foreign, "Alder"))
print("PASS resistance sets, restricted reads, lockout withdrawal, local bags and guild bank vault stock")

api.TigerQuartermasterCoachData = {member_goals = {{character = "Oak", boss = "Bear", metric = "casts", state = "open"},
    {character = "Birch", boss = "Private", state = "open"}}, trends = {{character = "Oak", raid_id = 512, kills = 2, deaths = 1}}}
contains(page(s, "Coach"), "2 kills")
assert(not page(s, "Coach"):find("Private"))
envelope = {schema = 1, seq = 12, next_slot = 7, pull = {boss = "Bear", result = "wipe", started_at = start,
    causal_chain = {{t = 200, kind = "cc_break", spell = "Sleep", extra = "Hit"}, {t = 400, kind = "death", healer_mana_pct = {Birch = 20}}},
    survival = {{name = "Oak", extra_ground_ticks = 2, trail = {{t = 350, amount = 13, spell = "Fire"}}},
        {name = "Birch", extra_ground_ticks = 1, trail = {{t = 350, amount = 18, spell = "Private"}}}}}}
h:fire("ENCOUNTER_START")
h:fire("PLAYER_DEAD")
h:tick(4)
assert(not loaded.TigerTeamRecapSlot1)
h:fire("ENCOUNTER_END")
h:fire("PLAYER_REGEN_ENABLED")
h:tick(2)
assert(not loaded.TigerTeamRecapSlot1)
h:tick(1)
assert(loaded.TigerTeamRecapSlot1)
eq(bus.recap.next_slot, 7)
contains(page(s, "Autopsy"), "Birch 20%")
s.app.raid_tools.personal_death = {name = "Oak", start = start, items = {"Healthstone"}}
contains(page(s, "Survival"), "Healthstone")
contains(page(s, "Survival"), "Fire")
assert(not page(s, "Survival"):find("Private"))
eq(#api.posted, 0)
print("PASS delayed recap, causal chain and private survival and coaching cards")

api.C_Item = {GetItemCount = function(id) return id == 6265 and 7 or 0 end}
contains(page(s, "Summons"), "7 in bags")
contains(page(s, "Summons"), "Town")
local bench = page(s, "Bench")
assert(bench:find("Birch") < bench:find("Blair"))
assert(s:bench("Birch"))
api.advance_time(65)
assert(s:sub("Birch", "Alder"))
api.mock.roster[3] = {name = "Birch", rank = 0, class = "MAGE", online = true, zone = "Town"}
local read_raid = api.GetRaidRosterInfo
api.GetRaidRosterInfo = function(i)
    if i == 3 then return "Birch", 0, 2, 60, "Mage", "MAGE", "Town", true end
    return read_raid(i)
end
api.mock.in_combat = true
s:joined()
assert(not api.subgroup and not db.bench)
api.mock.in_combat = false
s:joined()
eq(api.subgroup[1], 3)
eq(api.subgroup[2], 1)
eq(db.bench.queue[1].character_name, "Birch")
assert(db.bench.queue[1].command_id and not db.bench.queue[1].id)
assert(db.standby.Alder and not db.standby.Birch)
contains(page(s, "Closeout"), "Log out to upload now")
local receipt = {[db.install_id] = {[db.bench.queue[1].command_id] = "applied"}}
h.ns.Courier.new(api, db, function() end, {bench_receipts = receipt})
eq(#db.bench.queue, 0)
print("PASS summons, fair bench order, sub-in, timed officer queue and closeout")

local order = {order_id = "wo_" .. string.rep("a", 32), state = "ready", recipe_name = "Bag", item_id = 22,
    quantity = 2, requester_name = "Birch", crafter_name = "Oak", recipe_id = 3}
db.orders.snapshot = {mine = {order}}
api.MailFrame = api.CreateFrame("Frame", nil, api.UIParent)
api.TradeFrame = api.CreateFrame("Frame", nil, api.UIParent)
api.SendMailNameEditBox = {SetText = function(box, v) box.value = v end}
api.SendMailSubjectEditBox = {SetText = api.SendMailNameEditBox.SetText}
api.SendMailCODButton = {checked = true, SetChecked = function(box, v) box.checked = v end, GetChecked = function(box) return box.checked end}
api.GetInboxNumItems = function() return 2 end
api.GetInboxHeaderInfo = function(i) return nil, nil, i == 1 and "Birch" or "Unknown", nil, 0, 240 end
api.GetSendMailItem = function(i) if i == 1 then return "Bag", 22, nil, 2 end end
api.GetTradePlayerItemInfo = function() return "Bag", 1, 2 end
api.mock.trade_items[1] = "|Hitem:22|h[Bag]|h"
h:fire("TRADE_SHOW")
h:fire("TRADE_TARGET_ITEM_CHANGED", 1)
contains(s.trade_panel.rows[1].text, "Ready 2/2")
h:fire("MAIL_SHOW")
h:fire("MAIL_SEND_INFO_UPDATE")
eq(#s.mail_panel.rows, 2)
contains(s.mail_panel.rows[1].title, "Do not pay mail 2")
contains(s.mail_panel.rows[1].text, "2s 40c")
eq(s.mail_panel.rows[2].caption, "Fill in")
assert(s.mail_panel.frame.height < 260, "mail panel fits content height: " .. tostring(s.mail_panel.frame.height))
local address = s.mail_panel.rows[2].action
assert(address())
eq(api.SendMailNameEditBox.value, "Birch")
eq(api.SendMailSubjectEditBox.value, "TQM " .. order.order_id)
assert(not api.SendMailCODButton.checked)
api.mock.in_combat = true
assert(not address())
api.mock.in_combat = false
order.requester_name = "Unknown"
assert(not address())
print("PASS active order trade check, C.O.D. warning, safe draft and recipient recheck")

local state = s.app.state
state.role, state.mode = "deciding", "loot_master"
local ev = {slot_key = "a", winner = "Birch", ledger = "ordinary", name = "Bag"}
api.chat_locked = true
s:award(ev)
eq(#api.posted, 0)
api.chat_locked = false
s:flush()
eq(#api.posted, 1)
eq(api.posted[1][2], "GUILD")
contains(api.posted[1][1], "[Onyx] Congrats, Birch! Bag (Need)")
s:award(ev)
h.ns.GuildOps.new(api, s.app, function() end, function() end):award(ev)
eq(#api.posted, 1)
ev.slot_key = "b"
for _, mode in ipairs({"demo_lm", "practice_loot", "live_test"}) do s.app.run_mode = mode; s:award(ev) end
s.app.run_mode = "live"
client.qa_start(api)
s:award(ev)
client.qa_reset()
db.guild_wins = false
s:award(ev)
db.guild_wins = true
api.chat_locked = true
s:award(ev)
api.chat_locked = false
api.mock.master_raid_id, api.mock.roster[1].is_ml = 2, false
s:flush()
s:award(ev)
api.mock.master_raid_id, api.mock.roster[1].is_ml = 1, true
ev.winner = "Alias"
s:award(ev)
eq(#api.posted, 1)
api.mock.in_combat = true
ev.winner, ev.ledger, state.data.raid.title = "Birch", "prized", "Amber"
s:award(ev)
eq(#api.posted, 1)
api.mock.in_combat = false
s:flush()
contains(api.posted[2][1], "[Amber]")
contains(api.posted[2][1], "Prized")
print("PASS live guild awards, tiers, roster, master, replay, demo, practice, QA, setting and combat gates")

local function open_folded(h_inst, view_name)
    local hit = assert(h_inst.ns.UI.ROUTE_BY_VIEW[view_name], "missing route for " .. tostring(view_name))
    return h_inst.ns.app.open_route(hit.page, hit.tab.key)
end

h:command("settings")
assert(h.ns.app.view.sidebar.passport and h.ns.app.view.sidebar.directory, "Passport and Directory rail rows exist")
assert(h.ns.app.view.sidebar.desk == nil, "Desk rail row is removed")
contains(h:visible_text(h:main_frame()), "Guild sharing")
contains(h:visible_text(h:main_frame()), "Announce loot wins")
h.ns.app.open_route("overview", "me")
contains(h:visible_text(h.ns.app.raid_tools.overview.panel), "First raid checklist")
open_folded(h, "Bounties")
action("Bounties", "Add goal")()
local box = assert(s.desk.box)
box:SetText("Cave")
box.scripts.OnEnterPressed(box)
eq(db.bounties.queue[4].goal, "Cave")
open_folded(h, "Duties")
action("Duties", "Copy")()
eq(box:GetText(), "/raid Ready.")
eq(#api.posted, 2)
print("PASS companion controls in the real hub")

-- Real advance widths from the shipped TTF files.
local ttf_cache = {}
local function measure_ttf_width(font_file, text, size)
    local font = ttf_cache[font_file]
    if not font then
        local f = assert(io.open("addon/TigerQuartermaster/Media/" .. font_file, "rb"), "open " .. font_file)
        local data = f:read("*a")
        f:close()
        local function u16(o) local a, b = data:byte(o, o + 1); return a * 256 + b end
        local function u32(o) local a, b, c, d = data:byte(o, o + 3); return ((a * 256 + b) * 256 + c) * 256 + d end
        local tables = {}
        for i = 0, u16(5) - 1 do
            local off = 13 + i * 16
            tables[data:sub(off, off + 3)] = u32(off + 8) + 1
        end
        local upem = u16(tables.head + 18)
        local num_hmetrics = u16(tables.hhea + 34)
        local cmap_off = tables.cmap
        local sub_off
        for i = 0, u16(cmap_off + 2) - 1 do
            local rec = cmap_off + 4 + i * 8
            local plat = u16(rec)
            local off = cmap_off + u32(rec + 4)
            if u16(off) == 4 and (plat == 3 or plat == 0) then sub_off = off; break end
        end
        assert(sub_off, "TTF cmap format 4 table present in " .. font_file)
        local seg_count = u16(sub_off + 6) / 2
        local end_off = sub_off + 14
        local start_off = end_off + seg_count * 2 + 2
        local delta_off = start_off + seg_count * 2
        local range_off = delta_off + seg_count * 2
        local hmtx_off = tables.hmtx
        local last_adv = u16(hmtx_off + (num_hmetrics - 1) * 4)
        local function gid(cp)
            for i = 0, seg_count - 1 do
                if cp <= u16(end_off + i * 2) then
                    local sc = u16(start_off + i * 2)
                    if cp < sc then return 0 end
                    local ro = u16(range_off + i * 2)
                    local d = u16(delta_off + i * 2)
                    if ro == 0 then return (cp + d) % 65536 end
                    local g = u16(range_off + i * 2 + ro + (cp - sc) * 2)
                    return g == 0 and 0 or (g + d) % 65536
                end
            end
            return 0
        end
        font = function(str, pt)
            local plain = tostring(str or ""):gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "")
            local total, i = 0, 1
            while i <= #plain do
                local b = plain:byte(i)
                local cp = b
                if b >= 192 and b < 224 then
                    cp = (b - 192) * 64 + (plain:byte(i + 1) - 128); i = i + 2
                elseif b >= 224 and b < 240 then
                    cp = ((b - 224) * 64 + (plain:byte(i + 1) - 128)) * 64 + (plain:byte(i + 2) - 128); i = i + 3
                else
                    i = i + 1
                end
                local g = gid(cp)
                total = total + (g < num_hmetrics and u16(hmtx_off + g * 4) or last_adv)
            end
            return total * pt / upem
        end
        ttf_cache[font_file] = font
    end
    return font(text, size)
end

local failed = 0
local function check(name, fn)
    local ok, err = pcall(fn)
    if not ok then failed = failed + 1 end
    print((ok and "PASS " or "FAIL ") .. name .. (ok and "" or " " .. tostring(err)))
end

check("Summons copies a target command without secure support", function()
    api.TargetUnit = function() api.targeted = true end
    s:hub(s.app.view, "Summons")
    h:click_matching("Copy target", s.desk.frame)
    assert(not api.targeted, "insecure TargetUnit")
    eq(box:GetText(), "/target Alder")
end)

check("Closeout copies the logout command", function()
    api.Logout = function() api.logged_out = true end
    s:hub(s.app.view, "Closeout")
    h:click_matching("Copy /logout", s.desk.frame)
    assert(not api.logged_out, "insecure Logout")
    eq(box:GetText(), "/logout")
    contains(page(s, "Closeout"), "Paste /logout in chat to upload tonight's records.")
end)

check("Summons binds a secure raid unit outside combat", function()
    local h, api, s = boot(true)
    local create, targets, violations = api.CreateFrame, {}, 0
    api.CreateFrame = function(kind, name, parent, template)
        local frame = create(kind, name, parent, template)
        if template == "SecureActionButtonTemplate" then
            if api.mock.in_combat then violations = violations + 1 end
            targets[#targets + 1] = frame
            function frame:SetAttribute(k, v)
                if api.mock.in_combat then violations = violations + 1 end
                self[k] = v
            end
        end
        return frame
    end
    api.RegisterStateDriver = function(frame, key, rule)
        if key == "visibility" then frame.driver = rule end
    end
    h:command("settings")
    s:hub(s.app.view, "Summons")
    local b = assert(targets[1], "no secure button")
    eq(b.type, "target")
    eq(b.unit, "raid2")
    contains(b.driver, "[combat] hide")
    api.mock.in_combat = true
    h:fire("PLAYER_REGEN_DISABLED")
    s.desk.render()
    eq(violations, 0)
    api.mock.in_combat = false
    h:fire("PLAYER_REGEN_ENABLED")
    s:hub(s.app.view, "Bench")
    assert(not b:IsVisible())
end)

check("25 trash fights and deaths leave the first recap for a boss", function()
    local h, api, s = boot(true)
    local loads = 0
    api.C_AddOns = {LoadAddOn = function(name)
        loads = loads + 1
        if name == "TigerTeamRecapSlot1" then api.TigerQuartermasterRecapSlot = envelope end
        return true
    end}
    for i = 1, 25 do
        h:fire("PLAYER_DEAD")
        h:fire("PLAYER_REGEN_ENABLED")
        h:tick(4)
    end
    eq(loads, 0)
    h:fire("ENCOUNTER_START")
    api.mock.in_combat = true
    h:fire("ENCOUNTER_END")
    h:tick(4)
    eq(loads, 0)
    api.mock.in_combat = false
    h:fire("PLAYER_REGEN_ENABLED")
    h:tick(3)
    eq(loads, 1)
    contains(page(s, "Autopsy"), "Birch 20%")
    contains(page(s, "Survival"), "Fire")
end)

check("empty and stale recap reads keep the writer position", function()
    local h, api, s = boot(true)
    local data, ring = nil, s.courier.recap
    ring.seq = 10
    api.C_AddOns = {LoadAddOn = function(name)
        if name == "TigerTeamRecapSlot1" then api.TigerQuartermasterRecapSlot = data end
        return true
    end}
    for _, old in ipairs({false, {schema = 1, seq = 10, pull = envelope.pull}}) do
        data = old or nil
        assert(not h.ns.Courier.read(s.courier, "recap"))
        eq(ring.next_slot, 1)
    end
    data = envelope
    assert(h.ns.Courier.read(s.courier, "recap"))
    eq(ring.next_slot, 7)
end)

check("bench timers span reload and finish at raid end", function()
    local h, api, s = boot(true)
    assert(s:bench("Birch"))
    api.advance_time(120)
    h:fire("PLAYER_LOGOUT")
    assert(s.db.standby.Birch and not s.db.bench, "timer stopped on reload")
    local next_h, next_api, next_s = boot(true, s.db)
    next_api.advance_time(300)
    contains(page(next_s, "Bench"), "Birch 5 min tonight")
    assert(next_s:bench("Birch", true))
    local span = next_s.db.bench.queue[1]
    eq(span.from_minute, 2)
    eq(span.to_minute, 7)
    assert(next_s:bench("Blair"))
    next_s:raid().ends_at = next_api.time() + 120
    next_h:tick(180)
    eq(next_s.db.bench.queue[2].to_minute, 9)
    assert(not next_s.db.standby.Blair)
end)

check("login with the next raid queues the old bench span once", function()
    local h, api, s = boot(true)
    assert(s:bench("Birch"))
    api.advance_time(120)
    h:fire("PLAYER_LOGOUT")
    assert(s.db.standby.Birch and not s.db.bench)
    local next_h, _, next_s = boot(true, s.db, function(api)
        api.advance_time(86400)
        api.TigerQuartermasterData.raid = {id = 513, starts_at = start + 86400, ends_at = start + 90000}
    end)
    next_h:tick(1)
    assert(not next_s.db.standby.Birch, "old timer still active")
    next_h:tick(1)
    local queue = next_s.db.bench.queue
    eq(#queue, 1)
    eq(queue[1].raid_id, 512)
    eq(queue[1].character_name, "Birch")
    eq(queue[1].from_minute, 2)
    eq(queue[1].to_minute, 120)
    assert(queue[1].command_id)
end)

check("a full bench queue preserves the old timer for retry", function()
    local h, api, s = boot(true)
    assert(s:bench("Birch"))
    for i = 1, 16 do assert(h.ns.Courier.push(s.db, "bench", {raid_id = i})) end
    s.app.state.data.raid = {id = 513, starts_at = start, ends_at = start + 3600}
    h:tick(1)
    assert(not s:bench("Birch"), "new timer replaced the old span")
    table.remove(s.db.bench.queue)
    h:tick(1)
    eq(s.db.bench.queue[16].raid_id, 512)
    eq(s.db.bench.queue[16].to_minute, 120)
    assert(s:bench("Birch"))
end)

check("world entry closes an expired timer at its saved end", function()
    local h, api, s = boot(true)
    assert(s:bench("Birch"))
    s:raid().ends_at = start + 10800
    api.advance_time(10800)
    h:fire("PLAYER_ENTERING_WORLD")
    eq(s.db.bench.queue[1].to_minute, 120)
    assert(not s.db.standby.Birch)
end)

local function sync_client(setup, saved)
    local slots, loaded = {}, {}
    local h, api, s = boot(true, saved, function(api)
        api.TigerQuartermasterNewsData = {seq = 17, news = {{title = "NEWEST"}}}
        api.TigerQuartermasterCalendar = {schema = 1, seq = 20, revision = "current"}
        if setup then setup(api) end
        api.C_AddOns = {
            IsAddOnLoaded = function(name) return loaded[name] end,
            LoadAddOn = function(name)
                if loaded[name] then return true end
                loaded[name] = true
                api.TigerQuartermasterSync = slots[name]
                return true
            end,
        }
    end)
    local function put(n, seq, slices, receipts, next_slot)
        slots["TigerTeamSyncSlot" .. n] = {binding_id = binding, schema = 1, seq = seq,
            slices = slices, receipts = receipts, next_slot = next_slot}
    end
    return h, api, s, put, loaded
end

local function news(title)
    return {news = {schema = 1, news = {{title = title, summary = "Update"}}}}
end

check("four Refresh clicks read four updates without loading the next placeholder", function()
    local h, api, s, put, loaded = sync_client()
    h:command("settings")
    s:hub(s.app.view, "News")
    for n = 1, 4 do
        local title = "V" .. n
        put(n, 99 + n, news(title), nil, n + 1)
        h:click_matching("Refresh", s.desk.frame)
        eq(api.TigerQuartermasterNewsData.news[1].title, title)
        contains(h:visible_text(s.desk.frame), title)
        assert(not loaded["TigerTeamSyncSlot" .. (n + 1)], "loaded slot " .. (n + 1) .. " after " .. title)
    end
end)

check("Refresh starts at slot 3 after login with V2 news", function()
    local h, api, s, put, loaded = sync_client(function(api)
        api.TigerQuartermasterCalendar = {seq = 50}
        api.TigerQuartermasterNewsData = {news = {"V2"}, sync_seq = 101, next_slot = 3}
    end)
    put(1, 100, news("V1"))
    put(2, 101, news("V2"))
    put(3, 102, news("V3"))
    h:command("settings")
    s:hub(s.app.view, "Market")
    h:click_matching("Refresh", s.desk.frame)
    assert(not loaded.TigerTeamSyncSlot1 and not loaded.TigerTeamSyncSlot2, "loaded a slot before slot 3")
    eq(api.TigerQuartermasterNewsData.news[1].title, "V3")
    eq(s.db.courier_seq, 102)
    eq(s.db.courier_next, 4)
end)

check("Refresh uses the latest login slot and keeps the saved sequence", function()
    local _, _, previous = boot(true)
    previous.db.courier_seq, previous.db.courier_next = 102, 5
    local h, api, s, put, loaded = sync_client(function(api)
        api.TigerQuartermasterCalendar = {sync_seq = 99, next_slot = 8}
        api.TigerQuartermasterStrategies = {sync_seq = 101, next_slot = 12}
    end, previous.db)
    put(12, 102, news("Stale"))
    put(1, 103, news("Current"), nil, 6)
    assert(h.ns.Courier.read(s.courier, "sync"))
    assert(loaded.TigerTeamSyncSlot12 and not loaded.TigerTeamSyncSlot5)
    eq(api.TigerQuartermasterNewsData.news[1].title, "Current")
    eq(s.db.courier_next, 6)
end)

check("Refresh skips older news when the latest login slot is invalid", function()
    local h, api, s, put = sync_client(function(api)
        api.TigerQuartermasterNewsData = {sync_seq = 101, next_slot = 13, news = {"V2"}}
    end)
    put(1, 100, news("V1"))
    put(2, 101, news("V2"))
    put(3, 102, news("V3"))
    assert(h.ns.Courier.read(s.courier, "sync"))
    eq(api.TigerQuartermasterNewsData.news[1].title, "V3")
end)

check("Refresh skips stale slots and protects login files", function()
    local h, api, s, put = sync_client()
    put(1, 18, {news = {news = {{title = "OLDEST"}}}})
    put(2, 20, {news = {news = {{title = "OLD"}}}})
    put(3, 21, {market = {items = {{item_id = 99}}}})
    assert(h.ns.Courier.read(s.courier, "sync"))
    eq(api.TigerQuartermasterNewsData.news[1].title, "NEWEST")
    eq(api.TigerQuartermasterMarketData.items[1].item_id, 99)
end)

check("Refresh stops at the first empty slot after stale data", function()
    local h, api, s, put, loaded = sync_client()
    put(1, 23, news("Latest"))
    put(2, 22, news("Earlier"))
    put(4, 24, news("Past the gap"))
    assert(h.ns.Courier.read(s.courier, "sync"))
    assert(not loaded.TigerTeamSyncSlot2)
    assert(not h.ns.Courier.read(s.courier, "sync"))
    eq(api.TigerQuartermasterNewsData.news[1].title, "Latest")
    eq(s.db.courier_seq, 23)
    assert(loaded.TigerTeamSyncSlot3 and not loaded.TigerTeamSyncSlot4)
end)

check("a newer envelope cannot replace a newer calendar", function()
    local h, _, s, put = sync_client()
    put(1, 25, {calendar = {schema = 1, seq = 19, revision = "old"}})
    assert(h.ns.Courier.read(s.courier, "sync"))
    eq(h.ns.Calendar.revision(), "current")
end)

check("Refresh shows new strategy items before the next tick", function()
    local h, _, s, put = sync_client()
    put(1, 25, {strategies = {schema = 1, revision = "fresh", strategies = {
        {id = 1, night = "sunday", boss = "Bear", boss_key = "bear", phases = {{name = "Pull", lines = {"Go"}}},
            pull_check = {consumables = {"Fresh flask"}}}}}})
    h:command("settings")
    s:hub(s.app.view, "Market")
    h:click_matching("Refresh", s.desk.frame)
    contains(h:visible_text(s.desk.frame), "Fresh flask")
end)

check("realm on stock and lockouts", function()
    eq(stock.realm, "Forever")
    eq(db.lockouts.queue[1].realm, "Forever")
    assert(h.ns.Courier.push(db, "lockouts", {character_name = "Oak", realm = "Other", shared = false, lockouts = {}}))
    eq(#db.lockouts.queue, 2)
end)

check("Desk pages use the guild roster cache", function()
    local h, api, s, client = boot(true)
    local original, reads = client.guild_roster, 0
    client.guild_roster = function(a) reads = reads + 1; return original(a) end
    h:command("settings")
    for _, name in ipairs({"Bench", "Closeout", "Autopsy", "Survival"}) do
        s:hub(s.app.view, name)
        for i = 1, 10 do api.advance_time(1); s:tick(api.time()) end
    end
    assert(reads <= 1, reads .. " guild roster scans")
end)

check("only empty queues can change links", function()
    local h, _, s = boot(true)
    local q = {v = 1, binding_id = "old", binding_epoch = 1, queue = {}, last_result = "refused"}
    s.db.bounties, s.db.orders.binding_epoch = q, 2
    assert(s:push("bounties", {op = "clear_goal"}))
    eq(s.db.bounties.binding_epoch, 2)
    assert(not s.db.bounties.last_result)
    s.db.orders.binding_epoch = 3
    assert(not s:push("bounties", {op = "clear_goal"}))
    eq(#s.db.bounties.queue, 1)
end)

check("bound lockout receipts and matching lists settle only the current change", function()
    local h, api, s, put = sync_client()
    local row = {character_name = "Oak", realm = "Forever", shared = true, lockouts = {lock}}
    assert(s:push("lockouts", row))
    local q = s.db.lockouts.queue
    put(1, 21, {lockouts = {lockouts = {}}})
    assert(h.ns.Courier.read(s.courier, "sync"))
    eq(#q, 1)
    put(2, 22, {lockouts = {lockouts = {lock}}})
    assert(h.ns.Courier.read(s.courier, "sync"))
    eq(#q, 0)
    assert(s:locks(false))
    local first = q[1].id
    assert(s:locks(false))
    put(3, 23, {}, {[first] = "applied"})
    assert(h.ns.Courier.read(s.courier, "sync"))
    eq(#q, 1)
    put(4, 24, {}, {[q[1].id] = "applied"})
    assert(h.ns.Courier.read(s.courier, "sync"))
    eq(#q, 0)
    eq(#h.ns.Store.queued_changes({lockouts = s.db.lockouts}), 0)
end)

local function award_client()
    local h, api, s = boot(true)
    local state = s.app.state
    state.role, state.mode = "deciding", "loot_master"
    local ev = {slot_key = "stone", winner = "Birch", ledger = "ordinary", name = "Stone", item_id = 42}
    state.night_awards, state.night_by_slot = {ev}, {stone = ev}
    s.app.handle_action = function(action, slot)
        if action == "reassign_offline" then api.reassigned = slot end
    end
    return api, s, ev
end

for _, mode in ipairs({"master", "leader", "takeover"}) do
    check("guild wins and Closeout for " .. mode, function()
        local api, s, ev = award_client()
        if mode == "leader" then
            api.mock.roster[1].is_ml, api.mock.master_raid_id, api.mock.loot_method = false, nil, "group"
        elseif mode == "takeover" then
            api.mock.roster[1].is_ml, api.mock.master_raid_id = false, 2
            s.app.state.handoff_writer, s.app.state.handoff_from, s.app.state.takeover_active = "Oak", "Alder", true
        end
        assert(s:roster())
        local _, actions = page(s, "Closeout")
        actions.Reassign()
        eq(api.reassigned, "stone")
        s:award(ev)
        eq(#api.posted, 1)
    end)
end

check("reassigning a win back announces each change once", function()
    local api, s, ev = award_client()
    s:award(ev)
    ev.winner = "Alder"
    s:award(ev)
    eq(#api.posted, 2)
    contains(api.posted[2][1], "Alder")
    ev.winner = "Birch"
    s:award(ev)
    s:award(ev)
    eq(#api.posted, 3)
    contains(api.posted[3][1], "Birch")
end)

check("a queued award uses the latest winner", function()
    local api, s, ev = award_client()
    api.chat_locked = true
    ev.slot_key, ev.winner = "next", "Birch"
    s:award(ev)
    ev.winner = "Alder"
    s:award(ev)
    api.chat_locked = false
    s:flush()
    eq(#api.posted, 1)
    contains(api.posted[1][1], "Alder")
end)

check("mail and trade use the raid window locks and save positions", function()
    for _, key in ipairs({"mail_panel", "trade_panel"}) do
        local panel, lock = s[key].frame
        for _, f in ipairs(api.frames) do if f.parent == panel and f.tq_mover_lock then lock = f end end
        assert(lock, "missing " .. key .. " lock")
        eq(lock.width, 20)
        eq(lock.height, 20)
        eq(lock.point[1], "TOPRIGHT")
        eq(lock.point[4], -4)
        eq(lock.point[5], -4)
        lock.scripts.OnEnter(lock)
        lock.scripts.OnClick(lock)
        assert(db.ui.frame_unlocked[key])
        panel.scripts.OnDragStart(panel)
        panel:SetPoint("CENTER", api.UIParent, "CENTER", 40, 60)
        panel.scripts.OnDragStop(panel)
        eq(db.ui[key].x, 40)
        eq(db.ui[key].y, 60)
    end
end)

check("Reset frames docks open mail and trade panels beside their windows", function()
    s.app.raid_tools:reset_frames()
    for key, parent in pairs({mail_panel = api.MailFrame, trade_panel = api.TradeFrame}) do
        local point = s[key].frame.point
        eq(point[1], "TOPLEFT")
        eq(point[2], parent)
        eq(point[3], "TOPRIGHT")
        eq(point[4], 12)
        eq(point[5], 0)
        assert(not db.ui[key])
    end
end)

check("Legendary whispers follow chat lockdown in combat", function()
    local h, api, _, client = boot(true)
    api.mock.in_combat = true
    local lines = {}
    api.SendChatMessage = function(line, channel) if channel == "WHISPER" then lines[#lines + 1] = line end end
    for _, line in ipairs({"Offer", "PASS"}) do assert(client.send_chain_whisper(api, line, "Alder")) end
    api.chat_locked = true
    assert(not client.send_chain_whisper(api, "PASS", "Alder"))
    eq(#lines, 2)
end)

check("Passport and Directory use the shared rail icon and spacing", function()
    local sb = h.ns.app.view.sidebar
    for _, key in ipairs({"passport", "directory"}) do
        local b = assert(sb[key], "missing sidebar row: " .. key)
        assert(b.icon, "missing icon: " .. key)
        eq(b.label.point[4], 32)
        eq(b.button.height, 24)
    end
    assert(sb.desk == nil, "Desk row removed")
end)

check("goal text is trimmed", function()
    s:hub(s.app.view, "Bounties")
    action("Bounties", "Add goal")()
    box:SetText("  Cave  ")
    box.scripts.OnEnterPressed(box)
    eq(db.bounties.queue[#db.bounties.queue].goal, "Cave")
end)

check("missing lockout roles", function()
    lock.role = nil
    contains(page(s, "Lockouts"), "(Unknown)")
end)

check("missing raid time", function()
    local _, _, s = boot(true)
    s:raid().starts_at = nil
    s.db.outbox = {{kind = "roster", raid_id = 512, at = start}}
    contains(page(s, "Closeout"), "Check the 60-minute roster")
end)

check("bench receipt from a realm-qualified raid lead", function()
    local h, api, s = boot(true)
    api.mock.roster[1].rank, api.mock.roster[2].rank = 1, 2
    h:fire("CHAT_MSG_ADDON", "TigerQMT", "B1|12:34", "WHISPER", "Alder-Forever")
    contains(table.concat(api.messages), "Bench timer active since 12:34")
end)

check("mail checks the sender realm", function()
    local h, api, s, client = boot(true)
    api.GetInboxNumItems = function() return 2 end
    api.GetInboxHeaderInfo = function(i) return nil, nil, i == 1 and "Birch-Forever" or "Birch-Other", nil, 0, 240 end
    local warnings = {}
    s:order_rows(true, function(title) warnings[#warnings + 1] = title end)
    eq(#warnings, 1)
    contains(warnings[1], "mail 2")
end)

check("legacy mail attachment counts use the link", function()
    local _, api, _, client = boot(true)
    api.GetSendMailItem = function(i) if i == 1 then return "Bag", 405, 3, 1 end end
    api.GetSendMailItemLink = function(i) if i == 1 then return "|Hitem:22|h[Bag]|h" end end
    eq(client.order_items(api, "mail")[22], 3)
end)

check("SavedVariables caps bound guild_win_receipts and local_inventory deterministically", function()
    local h, api, s = boot(true)
    local now = api.time()
    s.db.guild_win_receipts = {["legacy/slot"] = "Birch"}
    for i = 1, 220 do
        s.db.guild_win_receipts[string.format("511/slot:%03d", i)] = {winner = "Birch", at = now - 300 + i}
    end
    s.db.guild_win_receipts["500/expired"] = {winner = "Birch", at = now - (8 * 86400)}
    -- Trigger a new award flush to exercise receipt pruning while preserving the active raid slot.
    s:award({raid_id = 512, slot_key = "fresh:1", winner = "Birch", name = "Band of Accuria", ledger = "ordinary"})
    local rcount = 0
    for _ in pairs(s.db.guild_win_receipts) do rcount = rcount + 1 end
    eq(rcount, h.ns.GuildOps.MAX_WIN_RECEIPTS)
    assert(s.db.guild_win_receipts["512/fresh:1"] ~= nil, "active receipt preserved")
    assert(s.db.guild_win_receipts["500/expired"] == nil, "expired receipt pruned")
    assert(s.db.guild_win_receipts["legacy/slot"] == nil, "oldest receipt evicted")

    -- Populate local_inventory with 20 guild characters plus one removed character and verify deterministic cap.
    api.C_Container = {
        GetContainerNumSlots = function(bag) return bag == 0 and 1 or 0 end,
        GetContainerItemInfo = function() return {itemID = 10, stackCount = 1} end,
    }
    s.db.local_inventory = {Ghost = {bags = {[10] = 1}}}
    s.db.local_inventory_at = {Ghost = now}
    for i = 1, 20 do
        local name = string.format("Alt%02d", i)
        s.guild[name] = {name = name, online = false}
        s.db.local_inventory[name] = {bags = {[10] = i}}
        s.db.local_inventory_at[name] = now - 100 + i
    end
    s:bags(false)
    local icount = 0
    for _ in pairs(s.db.local_inventory) do icount = icount + 1 end
    eq(icount, h.ns.GuildOps.MAX_LOCAL_INVENTORY)
    assert(s.db.local_inventory.Oak ~= nil, "current character preserved")
    assert(s.db.local_inventory.Ghost == nil, "non-guild character pruned")
    assert(s.db.local_inventory.Alt01 == nil, "oldest character evicted")
    assert(s.db.local_inventory.Alt20 ~= nil, "newest character preserved")
end)

check("HubPages pixel-perfect formatting, typed layouts, stable rail labels and Closeout Give path", function()
    local h, api, s = boot(true)
    local UI = h.ns.UI
    eq(UI.format_money(1249900), "124g 99s")
    eq(UI.format_money(850000), "85g")
    eq(UI.format_money(33), "33c")
    eq(UI.format_duration(3264 * 60), "2 d 6 h")
    eq(UI.slot_name(8), "Feet")
    eq(UI.slot_name(7), "Legs")
    eq(UI.slot_name(9), "Wrist")

    -- Stable sidebar labels and no footer desk_bar across hub pages.
    h:command("settings")
    eq(h.ns.app.view.sidebar.passport.label.text, "Profile")
    eq(h.ns.app.view.sidebar.directory.label.text, "Directory")
    h.ns.app.handle_action("open_loot")
    eq(h.ns.app.view.sidebar.passport.label.text, "Profile")
    eq(h.ns.app.view.sidebar.loot.label.text, "Drops")
    assert(h.ns.app.view.desk_bar == nil, "footer desk_bar is removed in unified IA")

    -- Market gold/silver + Craft/Buy column.
    api.TigerQuartermasterMarketData = {items = {{item_id = 42, buyout = 1249900, craft_cost = 984500, trend_pct = 6, savesByCrafting = 265400}}}
    local mtxt = page(s, "Market")
    contains(mtxt, "124g 99s")
    contains(mtxt, "98g 45s")
    contains(mtxt, "Craft")

    -- Lockouts human duration formatting.
    api.TigerQuartermasterLockoutData = {lockouts = {{character_name = "Oak", role = "tank", instance_name = "Hyjal", lockout_id = 99, reset_at = api.time() + 3264 * 60, killed_bosses = {"Rage"}}}}
    contains(page(s, "Lockouts"), "2 d 6 h")

    -- Passport uses human slot names (never "slot 8") and puts spec mismatch first.
    s.ledger.you_profile.missing_enchants = {{slot = 8, item_id = 42}}
    local ptxt = page(s, "Passport")
    contains(ptxt, "Feet")
    assert(not ptxt:find("slot 8", 1, true), "Passport must not display raw slot 8")

    -- Simulator uses Ledger.LABELS (Ordinary/Prized/Offspec), never raw lowercase keys.
    local stxt = page(s, "Simulator")
    contains(stxt, "Ordinary")
    assert(not stxt:find("ordinary", 1, true), "Simulator must use Ledger.LABELS")

    -- Duties shows readable callout for primary and backup.
    api.TigerQuartermasterStrategies = {duties = {
        {boss = "Ragnaros", raid_id = 512, position = "primary", text = "Banish left Son."},
        {boss = "Golemagg", raid_id = 512, position = "backup", text = "Curse of Elements."},
    }}
    local dtxt = page(s, "Duties")
    contains(dtxt, "You are first on this job.")
    contains(dtxt, "You are the backup.")

    -- Closeout Give opens the existing Loot page Give step with that exact item selected (never idle).
    local ev = {slot_key = "give_slot_1", winner = "Birch", ledger = "ordinary", name = "Band of Accuria", item_id = 42, status = "give_to"}
    s.app.state.role = "deciding"
    s.app.state.mode = "loot_master"
    s.app.state.night_awards = {ev}
    s.app.state.night_by_slot = {give_slot_1 = ev}
    s.app.state.active_batch = {}
    s.app.state.delivered_slots = {}
    api.C_Container = {GetContainerNumSlots = function(b) return b == 0 and 1 or 0 end,
        GetContainerItemInfo = function() return {itemID = 42, stackCount = 1} end}
    open_folded(h, "Closeout")
    eq(h.ns.app.view.sub, "Closeout")
    eq(h.ns.app.view.active_page, "loot")
    h:click_matching("Give", s.desk.frame)
    eq(h.ns.app.view.sub, nil)
    eq(h.ns.app.view.active_page, "loot")
    eq(s.app.state.selected_slot_key, "give_slot_1")
    local lm_model = h.ns.Store.loot_master_view(s.app.state, api.time(), {})
    eq(lm_model.phase, "decided")
    eq(lm_model.selected and lm_model.selected.slot_key, "give_slot_1")
    eq(lm_model.selected and lm_model.selected.action and lm_model.selected.action.kind, "give")
end)

check("Astra #1, #5, #7: Summons combat scroll, UI_SCALE_CHANGED alignment, and opening folded tabs in combat", function()
    local h, api, s = boot(true)
    local create, targets, protected_calls = api.CreateFrame, {}, 0
    local hub_scale = 1
    api.CreateFrame = function(kind, name, parent, template)
        local frame = create(kind, name, parent, template)
        if template == "SecureActionButtonTemplate" then
            if api.mock.in_combat then protected_calls = protected_calls + 1 end
            targets[#targets + 1] = frame
            for _, m in ipairs({"Hide", "Show", "SetPoint", "ClearAllPoints", "SetScale", "SetSize", "SetAttribute"}) do
                local orig = frame[m]
                frame[m] = function(self, ...)
                    if api.mock.in_combat then protected_calls = protected_calls + 1 end
                    if m == "SetScale" then self._scale = ... end
                    if m == "SetAttribute" then local k, v = ...; self[k] = v; return end
                    if orig then return orig(self, ...) end
                end
            end
        end
        return frame
    end
    api.RegisterStateDriver = function(frame, key, rule)
        if key == "visibility" then frame.driver = rule end
    end
    h:command("settings")
    open_folded(h, "Summons")
    local b = assert(targets[1], "no secure target button")
    local btn1 = s.desk.slots[2].btn1.button
    btn1.GetCenter = function() return 400, 300 end
    btn1.GetEffectiveScale = function() return hub_scale end
    api.UIParent.GetEffectiveScale = function() return 1 end
    s.desk.align_targets()
    eq(b._scale, 1)

    -- Astra #5: UI_SCALE_CHANGED updates secure button scale to 0.8 out of combat.
    hub_scale = 0.8
    local hub = h:main_frame()
    if hub.scripts and hub.scripts.OnEvent then hub.scripts.OnEvent(hub, "UI_SCALE_CHANGED") end
    eq(b._scale, 0.8)

    -- Astra #1: Scrolling Summons in combat must make 0 protected calls.
    api.mock.in_combat = true
    h:fire("PLAYER_REGEN_DISABLED")
    if s.desk.frame.scripts and s.desk.frame.scripts.OnMouseWheel then
        s.desk.frame.scripts.OnMouseWheel(s.desk.frame, -1)
    end
    s.desk.render()
    if hub.scripts and hub.scripts.OnEvent then hub.scripts.OnEvent(hub, "UI_SCALE_CHANGED") end
    eq(protected_calls, 0)

    -- Astra #7: Opening folded host pages in combat must never leave the hub blank.
    h.ns.app.handle_action("open_loot")
    eq(h.ns.app.view.sub, nil)
    h.ns.app.handle_action("open_passport")
    eq(h.ns.app.view.sub, "Passport")
    assert(s.desk.frame:IsShown(), "Passport renders in combat")
    assert(s.desk.empty_card.frame:IsShown(), "Waiting for sync card renders in combat instead of blank hub")
    open_folded(h, "Summons")
    assert(s.desk.frame:IsShown(), "Summons renders in combat")
    assert(s.desk.empty_card.frame:IsShown(), "Combat roster notice renders instead of blank hub")
    eq(protected_calls, 0)
    api.mock.in_combat = false
end)

check("Astra #2: full 16-slot bench queue preserves unsent standby credit past 7 days + 1s", function()
    local h, api, s = boot(true)
    assert(s:bench("Birch"))
    api.advance_time(120)
    -- Fill all 16 bench queue slots.
    s.db.bench = {v = 1, queue = {}}
    for i = 1, 16 do
        s.db.bench.queue[i] = {command_id = "bench_fill_" .. i, character_name = "Blair", raid_id = 511, from_minute = 0, to_minute = 10}
    end
    local past_7d = s.db.standby.Birch.raid_end + h.ns.GuildOps.STANDBY_TTL + 1
    api.advance_time(past_7d - api.time())
    s:finish_bench(past_7d)
    assert(s.db.standby.Birch ~= nil, "standby timer with unqueued credit must survive full queue past 7 days")
    eq(#s.db.bench.queue, 16)
    -- Free one queue slot and confirm retry queues Birch's credit cleanly.
    table.remove(s.db.bench.queue, 1)
    s:finish_bench(past_7d)
    assert(s.db.standby.Birch == nil, "standby timer cleared once queued")
    eq(#s.db.bench.queue, 16)
    eq(s.db.bench.queue[16].character_name, "Birch")
end)

check("Astra #3 + Opus #6 + #35: Trade 5 reagents + 1 finished item, Mail 6 materials, C.O.D. padding and gold price", function()
    local h, api, s = boot(true)
    local reagents = {}
    for i = 1, 5 do
        reagents[i] = {item_id = 500 + i, name = "Reagent " .. i, count = i, quality = 2}
    end
    s.db.crafts = {reagents = {[77] = reagents}}
    local order = {order_id = "wo_" .. string.rep("b", 32), state = "ready", recipe_name = "Arcanite Reaper", item_id = 12784,
        quantity = 1, requester_name = "Oak", crafter_name = "Birch", recipe_id = 77}
    s.db.orders.snapshot = {requested = {order}}
    api.MailFrame = api.CreateFrame("Frame", nil, api.UIParent)
    api.TradeFrame = api.CreateFrame("Frame", nil, api.UIParent)
    api.GetUnitName = function(unit) return unit == "npc" and "Birch" or "Oak" end
    api.GetTradePlayerItemLink = function() return nil end
    api.GetTradeTargetItemLink = function(i) return i == 1 and "|Hitem:12784|h[Arcanite Reaper]|h" or nil end
    api.GetTradeTargetItemInfo = function(i) return i == 1 and "Arcanite Reaper", nil, 1 or nil end
    s:side(false, true)
    local tw = s.trade_panel.widgets[1]
    assert(tw.frame:IsShown(), "trade order widget shown")
    for j = 1, 5 do
        assert(tw.mats[j] and tw.mats[j].frame:IsShown(), "give reagent " .. j .. " shown")
        eq(tw.mats[j].label.text, "Reagent " .. j)
    end
    assert(tw.get_mats[1] and tw.get_mats[1].frame:IsShown(), "You get finished item must remain visible with 5+ reagents")
    eq(tw.get_mats[1].count.text, "1/1")

    -- Mail order with 6 reagents displays all 6 rows cleanly + C.O.D. warning has generous padding and gold price.
    reagents[6] = {item_id = 506, name = "Reagent 6", count = 6, quality = 3}
    api.GetInboxNumItems = function() return 1 end
    api.GetInboxHeaderInfo = function() return nil, nil, "VeryLongUnknownScammerSenderName-Other", nil, 0, 125000 end
    s:side(true, true)
    local cod_w = s.mail_panel.widgets[1]
    assert(cod_w.frame:IsShown(), "C.O.D. scam widget shown")
    eq(cod_w.h2.point[4], 12)
    assert(cod_w.h2.text:find(h.ns.ClientAdapter.color_code(h.ns.UI.kit.tokens.color.warn), 1, true), "C.O.D. price highlighted in gold")
    local mw = s.mail_panel.widgets[2]
    for j = 1, 6 do
        assert(mw.mats[j] and mw.mats[j].frame:IsShown(), "mail material " .. j .. " shown")
    end
end)

check("Astra #4 + Opus #4 + #34: Autopsy & Survival pick newest pull, header never clips, timeline z-order, CC break", function()
    local h, api, s = boot(true)
    local older = {boss = "Lucifron", result = "wipe", started_at = start - 600,
        causal_chain = {{t = 100, kind = "cc_break", spell = "Sheep"}},
        survival = {{name = "Oak", trail = {{t = 90, amount = 500, spell = "OldCurse"}}}}}
    local newer = {boss = "Sulfuron Harbinger", result = "wipe", started_at = start,
        causal_chain = {
            {t = 1000, kind = "cc_break", spell = "Polymorph"},
            {t = 2000, kind = "fast_swing", source = "Sulfuron"},
            {t = 3000, kind = "death", target = "Oak", healer_mana_pct = {Birch = 15}},
        },
        survival = {{name = "Oak", trail = {{t = 2900, amount = 1800, spell = "DarkMendingFail"}}}}}
    api.TigerQuartermasterRecapData = {schema = 1, pulls = {newer, older}}
    local atxt = page(s, "Autopsy")
    contains(atxt, "Sulfuron Harbinger")
    contains(atxt, "CC break")
    assert(not atxt:find("Lucifron", 1, true), "Autopsy must default to newest pull[1]")
    local stxt = page(s, "Survival")
    contains(stxt, "DarkMendingFail")
    assert(not stxt:find("OldCurse", 1, true), "Survival must show newest pull")

    open_folded(h, "Autopsy")
    local hero_slot = s.desk.slots[1]
    assert(hero_slot.status_word.point[4] >= hero_slot.hero.point[4] + (hero_slot.hero.w or 0) + 8,
        "Autopsy boss header must keep >= 8u gap before Wipe status")
    local tl_slot = s.desk.slots[2]
    local bar_lvl = tl_slot.bar.frame:GetFrameLevel() or 0
    for i = 1, 3 do
        assert((tl_slot.nodes[i].frame:GetFrameLevel() or 0) > bar_lvl, "Timeline node " .. i .. " above bar")
    end
end)

check("Astra #8: 201 awards in active raid keep all receipts with zero duplicate /g announcements", function()
    local h, api, s = boot(true)
    s.app.state.role = "deciding"
    s.app.state.mode = "loot_master"
    s.db.guild_win_receipts = {}
    for i = 1, 201 do
        s:award({raid_id = 512, slot_key = "active:" .. i, winner = "Birch", name = "Item " .. i, ledger = "ordinary"})
    end
    eq(#api.posted, 201)
    assert(s.db.guild_win_receipts["512/active:1"] ~= nil, "first active-raid receipt not evicted")
    assert(s.db.guild_win_receipts["512/active:201"] ~= nil, "201st active-raid receipt present")
    -- Re-trigger award #1 and assert zero duplicate announcement.
    s:award({raid_id = 512, slot_key = "active:1", winner = "Birch", name = "Item 1", ledger = "ordinary"})
    eq(#api.posted, 201)
end)

check("Astra #10: RaidTools.debuff_texts never shares a mutable empty table", function()
    local RT = h.ns.RaidTools
    local a = RT.debuff_texts({}, 3)
    eq(#a, 0)
    a[1] = "mutated"
    local b = RT.debuff_texts({}, 3)
    eq(#b, 0)
end)

check("Opus #1: all 240 ordered Desk page pairs have zero reset_slot style leakage", function()
    local names = {"Oak", "Alder", "Blair", "Birch"}
    local classes = {"WARLOCK", "WARRIOR", "PRIEST", "MAGE"}
    local function make_rich_desk()
        local hh, aapi, ss = boot(true, nil, function(a)
            a.GetGuildRosterInfo = function(i)
                return names[i], "Guild", ({1, 2, 0, 2})[i], 60, nil, nil, nil, nil, i ~= 3, nil, classes[i]
            end
            local orig_create = a.CreateFrame
            a.CreateFrame = function(...)
                local fr = orig_create(...)
                local orig_fs = fr.CreateFontString
                if orig_fs then
                    fr.CreateFontString = function(self, ...)
                        local fs = orig_fs(self, ...)
                        fs.wrap = false
                        fs.justify_v = "MIDDLE"
                        function fs:SetWordWrap(v) self.wrap = v == true end
                        function fs:SetJustifyV(v) self.justify_v = v end
                        return fs
                    end
                end
                return fr
            end
        end)
        -- Populate rich data for all 16 Desk pages (any serving officer renders Bank primary btn1).
        aapi.C_Item = {GetItemCount = function(id) return id == 6265 and 7 or 2 end}
        aapi.GetItemInfo = function(id)
            if id == 19019 then return "Thunderfury, Blessed Blade of the Windseeker", "|Hitem:19019|h[Thunderfury, Blessed Blade of the Windseeker]|h", 5, 80, 60, "Weapon", "Sword", 1, "", 135349 end
            return "Item " .. tostring(id), "|Hitem:" .. tostring(id) .. "|h[Item]|h", 4, 60, 60, "Armor", "Cloth", 1, "", 134400
        end
        ss.app.state.night_awards = {{slot_key = "c1", winner = "Birch", name = "Band of Accuria", item_id = 42, status = "give_to"}}
        ss.app.state.delivered_slots = {}
        assert(ss:bench("Birch"))
        aapi.TigerQuartermasterStrategies = {duties = {
            {boss = "Ragnaros", raid_id = 512, position = "primary", text = "Stand in melee range, watch for Wrath of Ragnaros knockback, banish the left Son immediately when submerge starts, and call out if your banish breaks early.", macro = "/raid Ready."},
        }}
        aapi.TigerQuartermasterRecapData = {schema = 1, pulls = {
            {boss = "Sulfuron Harbinger", result = "wipe", started_at = start,
                causal_chain = {{t = 1000, kind = "cc_break", spell = "Sheep"}, {t = 2000, kind = "death", target = "Oak", healer_mana_pct = {Birch = 25}}},
                survival = {{name = "Oak", extra_ground_ticks = 2, trail = {{t = 1900, amount = 1200, spell = "Fireball"}}}}},
        }}
        ss.ledger.you_profile.missing_enchants = {
            {slot = 8, item_id = 42}, {slot = 7, item_id = 43}, {slot = 9, item_id = 44}, {slot = 10, item_id = 45},
        }
        ss.ledger.my_attendance = {credited_count = 4, required_count = 6, raids = {
            {title = "Molten Core", status = "credited", bench_minutes = 0},
            {title = "Onyxia", status = "absent", bench_minutes = 0},
        }}
        ss.ledger.prized_catalog = {{item_id = 19019, name = "Thunderfury, Blessed Blade of the Windseeker"}}
        aapi.TigerQuartermasterBountyData = {my_goals = {"Hand of Justice"}, runs = {{label = "BRD", run_id = "r1", my_role = "dps",
            goals = {"Hand of Justice"}, participants = {{name = "Oak", role = "dps"}, {name = "Birch", role = "tank"}}}}}
        aapi.TigerQuartermasterCoachData = {member_goals = {{character = "Oak", boss = "Bear", metric = "casts", value_then = 10, checked_value = 14, target = 15, state = "open"}},
            trends = {{character = "Oak", raid_id = 512, kills = 3, deaths = 0, parse = 88, active_pct = 94}}}
        aapi.TigerQuartermasterMarketData = {items = {{item_id = 42, buyout = 11875000, craft_cost = 9845000, trend_pct = 12, savesByCrafting = 2030000}},
            disenchant = {{quality = "Epic", itemLevels = "61-65", armor = 400000, weapon = 500000}}}
        aapi.TigerQuartermasterGuildBankData = {banks = {{character = "Oak", reagents = {{item_id = 42, count = 12}}}}}
        aapi.TigerQuartermasterLockoutData = {lockouts = {{character_name = "Oak", role = "tank", instance_name = "Hyjal", lockout_id = 99, reset_at = aapi.time() + 3600, killed_bosses = {"Rage"}}}}
        aapi.TigerQuartermasterNewsData = {news = {{title = "Class change", summary = "Updated warlock notes.", classes = {"WARLOCK"}}}}
        return hh, aapi, ss
    end

    local pages = {
        "Closeout", "Bench", "Summons", "Duties", "Autopsy", "Survival",
        "Passport", "Simulator", "Catalog", "Bounties", "Coach",
        "Market", "Bank", "Lockouts", "Directory", "News",
    }

    local function snapshot_fs(fs)
        if not fs or not fs:IsShown() then return nil end
        local col = fs.color or {}
        local pt = fs.point or {}
        return table.concat({
            tostring(fs.font_path or ""), tostring(fs.font_size or ""), tostring(fs.font_flags or ""),
            tostring(fs.justify or ""), tostring(fs.justify_v or ""),
            tostring(fs.wrap == true),
            tostring(fs.w or ""),
            tostring(pt[1] or ""), tostring(pt[4] or ""), tostring(pt[5] or ""),
            tostring(col[1] or ""), tostring(col[2] or ""), tostring(col[3] or ""),
        }, "|")
    end
    local function snapshot_page(desk)
        local out = {}
        for i, slot in ipairs(desk.slots) do
            if slot.frame:IsShown() then
                local parts = {
                    "S" .. i,
                    tostring(slot.frame.width), tostring(slot.frame.height), tostring(slot.frame.alpha or 1),
                }
                for _, k in ipairs({"title", "body", "hero", "status_word", "right_fs", "tag", "step_fs"}) do
                    local sfs = snapshot_fs(slot[k])
                    if sfs then parts[#parts + 1] = k .. "=" .. sfs end
                end
                for j, c in ipairs(slot.cols) do
                    local sfs = snapshot_fs(c)
                    if sfs then parts[#parts + 1] = "c" .. j .. "=" .. sfs end
                end
                for j, b in ipairs(slot._btns) do
                    if b.button:IsShown() then
                        local lp = b.label.point or {}
                        parts[#parts + 1] = "b" .. j .. "=" .. tostring(b.button:IsEnabled()) .. "," .. tostring(b.button.alpha or 1)
                            .. "," .. tostring(b.button.width) .. "x" .. tostring(b.button.height)
                            .. ",lw=" .. tostring(b.label.w or "")
                            .. ",lp=" .. tostring(lp[1] or "") .. ":" .. tostring(lp[4] or "") .. ":" .. tostring(lp[5] or "")
                            .. ",lj=" .. tostring(b.label.justify or "") .. ":" .. tostring(b.label.justify_v or "")
                            .. ",wrap=" .. tostring(b.label.wrap == true)
                            .. ",caret=" .. tostring(b.caret and b.caret:IsShown() == true)
                            .. ",ch=" .. tostring(#(b.button.children or {}))
                    end
                end
                for j, c in ipairs(slot.cards) do
                    if c.frame:IsShown() then
                        parts[#parts + 1] = "card" .. j .. "=" .. tostring(c.frame.width) .. "x" .. tostring(c.frame.height)
                            .. "," .. tostring(c.diff.w) .. "," .. tostring(c.credit.w)
                    end
                end
                out[#out + 1] = table.concat(parts, ";")
            end
        end
        return table.concat(out, "\n")
    end

    -- Build each page's fresh baseline on a brand-new HubPages instance (not one shared viewport).
    local baseline = {}
    for _, p in ipairs(pages) do
        local fh, _, fs = make_rich_desk()
        open_folded(fh, p)
        local snap1 = snapshot_page(fs.desk)
        open_folded(fh, p)
        local snap2 = snapshot_page(fs.desk)
        eq(snap1, snap2, "Idempotent fresh render for " .. p)
        baseline[p] = snap1
    end

    -- Now verify ALL 240 ordered pairs (A -> B) on one shared viewport match the brand-new baseline!
    local h, _, s = make_rich_desk()
    local pairs_checked = 0
    for _, a in ipairs(pages) do
        for _, b in ipairs(pages) do
            if a ~= b then
                open_folded(h, a)
                open_folded(h, b)
                local actual = snapshot_page(s.desk)
                assert(actual == baseline[b], "Style leakage on pair " .. a .. " -> " .. b .. "\nExpected:\n" .. baseline[b] .. "\nActual:\n" .. actual)
                pairs_checked = pairs_checked + 1
            end
        end
    end
    eq(pairs_checked, 240)
end)

check("Opus #2, #3, #5, #7, #8-#16 and #26-#36: layout, contrast, quality, empty states, dropdown carets, and wording", function()
    local names = {"Oak", "Alder", "Blair", "Birch"}
    local classes = {"WARLOCK", "WARRIOR", "PRIEST", "MAGE"}
    local h, api, s = boot(true, nil, function(a)
        a.GetGuildRosterInfo = function(i)
            return names[i], "Guild", ({1, 2, 0, 2})[i], 60, nil, nil, nil, nil, i ~= 3, nil, classes[i]
        end
    end)
    local UI = h.ns.UI
    local C = UI.kit.tokens.color
    -- #10: ClientAdapter populates class on guild roster.
    eq(s.guild.Birch.class, "MAGE")
    eq(s.guild.Blair.class, "PRIEST")

    -- #2 & #36: Work Orders footer stays clean without desk_bar and sidebar label >= 68u when badge shows.
    h:command("settings")
    s.db.orders = {v = 1, opt_in = true, binding_id = binding, queue = {}}
    h.ns.app.handle_action("open_orders")
    local v = h.ns.app.view
    assert(v.desk_bar == nil, "desk_bar removed in unified IA")
    s.db.orders.snapshot = {available = {{order_id = "o1", recipe_name = "Flask", state = "open"}}}
    h.ns.app.handle_action("open_orders")
    local wo_btn
    for _, ch in ipairs(v.frame.children or {}) do
        if ch.qmDestination == "Orders" then wo_btn = ch; break end
    end
    assert(wo_btn and wo_btn.fonts and wo_btn.fonts[1] and wo_btn.fonts[1].w >= 68,
        "Work Orders sidebar label width >= 68 with badge")

    h.ns.app.handle_action("open_history")
    local hp = v.history_page
    eq(hp.season_name.point[5], h.ns.UI.PAGE.FOOT, "History season_name sits on canonical footer baseline")
    assert(h.ns.UI.BASE_HEIGHT - (h.ns.UI.PAGE.TITLED + h.ns.UI.PAGE.TITLED_H - hp.season_name.point[5]) >= 12,
        "History season_name keeps >= 12u bottom inset from hub bottom")

    -- #3 & #15 & #34: Passport attendance bars above card, missing enchants full width & all shown, no "Bench 0 min", capitalized status.
    s.ledger.you_profile.missing_enchants = {
        {slot = 8, item_id = 42}, {slot = 7, item_id = 43}, {slot = 9, item_id = 44}, {slot = 10, item_id = 45},
    }
    s.ledger.my_attendance = {credited_count = 4, required_count = 6, raids = {
        {title = "Molten Core", status = "credited", bench_minutes = 0},
        {title = "Onyxia", status = "absent", bench_minutes = 0},
    }}
    open_folded(h, "Passport")
    local pm_slot = s.desk.slots[2]
    assert((pm_slot.att_bar:GetFrameLevel() or 0) > (pm_slot.cards[1].frame:GetFrameLevel() or 0), "Attendance bars render above card")
    assert(pm_slot.cards[2].slot_labels and pm_slot.cards[2].slot_labels[1] and pm_slot.cards[2].slot_labels[1].w == 72, "Missing enchants uses 72u left slot column")
    assert(pm_slot.cards[2].diff.w >= 170 and (pm_slot.cards[2].diff.point[4] + pm_slot.cards[2].diff.w) >= 264, "Missing enchants two-column row spans full inner card width")
    assert(pm_slot.cards[2].extra:IsShown(), "All 4 missing enchants shown")
    local ptxt = page(s, "Passport")
    contains(ptxt, "Credited")
    contains(ptxt, "Absent")
    assert(not ptxt:lower():find("bench 0 min", 1, true), "Drop Bench 0 min")

    -- #5: 3-line Duty text never overlaps callout.
    api.TigerQuartermasterStrategies = {duties = {{
        boss = "Ragnaros", raid_id = 512, position = "primary",
        text = "Line one of a long raid assignment explaining positioning near the lava edge, line two explaining banish rotation and threat reset timing, and line three explaining submerge recovery.",
    }}}
    open_folded(h, "Duties")
    local duty_slot = s.desk.slots[2]
    local callout_y = -duty_slot.cols[1].point[5]
    assert(callout_y >= 28 + 3 * 14 + 6, "3-line Duty callout keeps >= 6u gap below body")

    -- #7: Text input bar reserves >= 68u so last row never overlaps input_bar.
    local many = {}
    for i = 1, 20 do many[i] = {item_id = 1000 + i, buyout = 11875000, craft_cost = 9845000, trend_pct = 5, savesByCrafting = 2030000} end
    api.TigerQuartermasterMarketData = {items = many}
    open_folded(h, "Market")
    -- #13: Market fills available height dynamically (> 14 slots).
    local shown_market = 0
    for _, sl in ipairs(s.desk.slots) do if sl.frame:IsShown() then shown_market = shown_market + 1 end end
    assert(shown_market > 14, "Market fills viewport beyond 14 slots, got " .. shown_market)
    -- #16: Market rebalanced Item (>= 178u) and Best price (>= 112u) columns.
    assert(s.desk.slots[3].cols[1].w >= 178, "Market item column >= 178u")
    assert(s.desk.slots[3].cols[7].w >= 112, "Market Craft/Buy column >= 112u")
    s:input("Test input", function() end)
    local max_bottom = 0
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() then
            local bottom = -sl.frame.point[5] + sl.frame.height
            if bottom > max_bottom then max_bottom = bottom end
        end
    end
    local body_h = UI.PAGE.BOX_END - UI.PAGE.HEAD_UP
    assert(max_bottom <= body_h - 68, "Last row ends cleanly above input_bar (" .. max_bottom .. " vs " .. (body_h - 68) .. ")")
    s.desk.input_bar:Hide()

    -- #9, #12, #14: Catalog Thunderfury legendary orange, wide winner column, empty search message, real caret.
    api.GetItemInfo = function(id)
        if id == 19019 then return "Thunderfury", "|Hitem:19019|h[Thunderfury]|h", 5, 80, 60, "Weapon", "Sword", 1, "", 135349 end
        return "Item " .. tostring(id), "|Hitem:" .. tostring(id) .. "|h[Item]|h", 2, 60, 60, "Consumable", "Potion", 1, "", 134400
    end
    s.ledger.prized_catalog = {{item_id = 19019, name = "Thunderfury"}}
    open_folded(h, "Catalog")
    local cat_ctrl = s.desk.slots[1]
    assert(cat_ctrl.btn4.caret and cat_ctrl.btn4.caret:IsShown(), "Catalog dropdown uses real caret texture")
    assert(not (cat_ctrl.btn4.label.text or ""):find(" v$", 1), "Catalog dropdown omits letter v")
    local cat_row = s.desk.slots[2]
    local q5 = UI.kit.quality_color(5)
    eq(cat_row.title.color[1], q5[1])
    assert(cat_row.title.w >= 255, "Catalog Thunderfury title widened when right side is clear")
    s.catalog_query = "zzzz_nomatch"
    s.desk.render()
    eq(s.desk.slots[2].title.text, "No items match your search.")
    eq(s.desk.slots[2].title.justify, "CENTER")
    s.catalog_query = nil

    -- #12 Bank empty search.
    s.bank_query = "zzzz_nomatch"
    open_folded(h, "Bank")
    eq(s.desk.slots[2].title.text, "No items match your search.")
    s.bank_query = nil

    -- #8 Closeout: no duplicate step numbers and no repeated winner/bag status.
    s.app.state.night_awards = {{slot_key = "c1", winner = "Birch", name = "Band of Accuria", item_id = 42, status = "give_to"}}
    open_folded(h, "Closeout")
    eq(s.desk.slots[2].title.text, "Give out loot")
    eq(s.desk.slots[3].title.text, "Band of Accuria")
    eq(s.desk.slots[3].body.text, "To Birch")

    -- #11 Summons unknown own zone.
    api.mock.roster[1].zone = ""
    h.ns.ClientAdapter.invalidate_roster(api)
    open_folded(h, "Summons")
    eq(s.desk.empty_card.title.text, "Your zone is unavailable.")
    api.mock.roster[1].zone = "Cave"
    h.ns.ClientAdapter.invalidate_roster(api)

    -- #10, #31, #32 Bench class color, contrast >= 4.5:1 on Offline, no duplicate time, left-aligned Add someone else.
    assert(s:bench("Birch"))
    open_folded(h, "Bench")
    local active_slot, offline_slot, quiet_slot
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() then
            if sl.title.text == "Birch" then active_slot = sl end
            if sl.title.text == "Blair" then offline_slot = sl end
            if sl.btn1.button:IsShown() and sl.btn1.label.text == "Add someone else" then quiet_slot = sl end
        end
    end
    assert(active_slot, "Active bench slot found")
    eq(active_slot.title.text, "Birch")
    eq(active_slot.title.color[1], UI.kit.class_color("MAGE")[1])
    assert(offline_slot, "Offline candidate slot found")
    eq(offline_slot.frame.alpha or 1, 1)
    eq(offline_slot.body.color[1], C.mut[1])
    assert(quiet_slot, "Add someone else link found")
    eq(quiet_slot.btn1.label.justify, "LEFT")

    -- #31 News "Your class" framed chip uses high-contrast C.selInk / C.ink (zero middot).
    api.TigerQuartermasterNewsData = {news = {{title = "Class note", summary = "Warlock info", classes = {"WARLOCK"}}}}
    open_folded(h, "News")
    assert(s.desk.slots[1].class_chip and s.desk.slots[1].class_chip.frame:IsShown(), "Your class chip is shown")
    eq(s.desk.slots[1].class_chip.label.text, "Your class")
    eq(s.desk.slots[1].class_chip.label.color[1], C.ink[1])
    assert(not s.desk.slots[1].tag:IsShown(), "undated News card hides right date tag")

    -- #28 Refresh button flush right (offset 0) with bottom clearance, #33 First raid checklist in Overview > Me.
    eq(s.desk.refresh_btn.button.point[4], 0)
    s.db.welcome_done = false
    h.ns.app.open_route("overview", "me")
    eq(h.ns.app.raid_tools.overview.welcome_box.height, 96)
    eq(h.ns.app.raid_tools.overview.welcome_dismiss.button.point[4], -12)
    eq(h.ns.app.raid_tools.overview.welcome_dismiss.button.point[5], -4)

    -- #34 Wording: "1 main" / "1 character", Coach "to" instead of "->", "Open" / "Met".
    s.ledger.profession_shortages = {{label = "Mining", mains = 1, characters = 1}}
    contains(page(s, "Directory"), "1 main · 1 character")
    api.TigerQuartermasterCoachData = {member_goals = {
        {character = "Oak", boss = "Bear", metric = "casts", value_then = 10, checked_value = 14, target = 15, state = "open"},
        {character = "Oak", boss = "Lucifron", metric = "casts", value_then = 10, checked_value = 16, target = 15, state = "met"},
    }}
    open_folded(h, "Coach")
    eq(s.desk.slots[2].cols[2].text, "10 to 14 (target 15)")
    eq(s.desk.slots[2].cols[3].text, "Open")
    eq(s.desk.slots[3].cols[3].text, "Met")

    -- #29 Groups cells flush with page edges (no -6 overhang).
    h.ns.app.handle_action("open_groups")
    local g1_row = h.ns.app.raid_tools.groups.boxes[1].rows[1]
    eq(g1_row.button.point[4], 0)
    eq(g1_row.button.width, 126)
end)

local function boot_measured(extra_setup)
    local names = {"Oak", "Alder", "Blair", "Birch"}
    local classes = {"WARLOCK", "WARRIOR", "PRIEST", "MAGE"}
    local hh, aapi, ss = boot(true, nil, function(a)
        if extra_setup then extra_setup(a) end
        a.GetGuildRosterInfo = function(i)
            return names[i], "Guild", ({1, 2, 0, 2})[i], 60, nil, nil, nil, nil, i ~= 3, nil, classes[i]
        end
        local orig_create = a.CreateFrame
        a.CreateFrame = function(...)
            local fr = orig_create(...)
            local orig_fs = fr.CreateFontString
            if orig_fs then
                fr.CreateFontString = function(self, ...)
                    local fs = orig_fs(self, ...)
                    fs.wrap = false
                    fs.justify_v = "MIDDLE"
                    function fs:SetWordWrap(v) self.wrap = v == true end
                    function fs:SetJustifyV(v) self.justify_v = v end
                    local function plain(v)
                        return tostring(v or ""):gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "")
                    end
                    local function char_w(f)
                        local sz = f.font_size or 12
                        if sz >= 20 then return 12.2 end
                        local bold = (f.weight and f.weight >= 600) or (f.font_path and f.font_path:find("Bold")) or f.font_flags == "THICKOUTLINE"
                        if sz <= 11 then return bold and 5.6 or 5.2 end
                        return bold and 6.2 or 5.8
                    end
                    function fs:GetUnboundedStringWidth()
                        return #plain(self.text) * char_w(self)
                    end
                    function fs:GetStringWidth()
                        local uw = self:GetUnboundedStringWidth()
                        return (self.w and self.w < uw) and self.w or uw
                    end
                    function fs:GetStringHeight()
                        local sz = self.font_size or 12
                        local line_h = sz <= 11 and 13 or (sz + 2)
                        local txt = plain(self.text)
                        if txt == "" then return 0 end
                        if not self.wrap or not self.w or self.w <= 0 then return line_h end
                        local cw = char_w(self)
                        local lines = 0
                        for seg in (txt .. "\n"):gmatch("([^\n]*)\n") do
                            if seg == "" then
                                lines = lines + 1
                            else
                                local used = 0
                                lines = lines + 1
                                for word in seg:gmatch("%S+") do
                                    local ww = #word * cw
                                    if used > 0 and used + cw + ww > self.w then
                                        lines = lines + 1
                                        used = ww
                                    else
                                        used = used > 0 and (used + cw + ww) or ww
                                    end
                                end
                            end
                        end
                        return lines * line_h
                    end
                    return fs
                end
            end
            return fr
        end
    end)
    aapi.GetItemInfo = function(id)
        if id == 19019 then return "Thunderfury, Blessed Blade of the Windseeker", "|Hitem:19019|h[Thunderfury, Blessed Blade of the Windseeker]|h", 5, 80, 60, "Weapon", "Sword", 1, "", 135349 end
        if id == 13458 then return "Greater Nature Protection Potion", "|Hitem:13458|h[Greater Nature Protection Potion]|h", 1, 60, 60, "Consumable", "Potion", 1, "", 134804 end
        if id == 43 then return "Crown of Destruction", "|Hitem:43|h[Crown of Destruction]|h", 4, 76, 60, "Armor", "Mail", 1, "", 133126 end
        if id == 44 then return "Lionheart Helm", "|Hitem:44|h[Lionheart Helm]|h", 3, 61, 60, "Armor", "Plate", 1, "", 133126 end
        if id == 45 then return "Flameguard Gauntlets", "|Hitem:45|h[Flameguard Gauntlets]|h", 4, 69, 60, "Armor", "Plate", 1, "", 133126 end
        if id == 46 then return "Chromatic Boots", "|Hitem:46|h[Chromatic Boots]|h", 4, 77, 60, "Armor", "Plate", 1, "", 133126 end
        if id == 47 then return "Cloak of Draconic Might", "|Hitem:47|h[Cloak of Draconic Might]|h", 4, 70, 60, "Armor", "Cloth", 1, "", 133126 end
        if id == 48 then return "Breastplate of Wrath", "|Hitem:48|h[Breastplate of Wrath]|h", 4, 76, 60, "Armor", "Plate", 1, "", 133126 end
        return "Band of Accuria", "|Hitem:42|h[Band of Accuria]|h", 4, 78, 60, "Armor", "Finger", 1, "", 133345
    end
    return hh, aapi, ss
end

check("Opus R2 #2: Simulator/Bounties to Market/Catalog never leak narrow button label widths", function()
    local h, api, s = boot_measured()
    api.TigerQuartermasterMarketData = {
        items = {{item_id = 13458, buyout = 11875000, craft_cost = 9845000, trend_pct = 12, savesByCrafting = 2030000}},
        disenchant = {{quality = "Epic", itemLevels = "61-65", armor = 400000, weapon = 500000}},
    }
    api.TigerQuartermasterBountyData = {my_goals = {"Hand of Justice"}, runs = {{label = "BRD", run_id = "r1", my_role = "dps",
        goals = {"Hand of Justice"}, participants = {{name = "Oak", role = "dps"}}}}}
    -- Simulator -> Market: "For this boss" (btn2) and "Disenchant" (btn3) must keep full bw - 8 label width.
    open_folded(h, "Simulator")
    open_folded(h, "Market")
    local s1 = s.desk.slots[1]
    assert(s1.btn2.label.w >= s1.btn2.button.width - 8, "Simulator -> Market btn2 label width leaked: " .. tostring(s1.btn2.label.w) .. " vs " .. tostring(s1.btn2.button.width - 8))
    assert(s1.btn3.label.w >= s1.btn3.button.width - 8, "Simulator -> Market btn3 label width leaked: " .. tostring(s1.btn3.label.w) .. " vs " .. tostring(s1.btn3.button.width - 8))
    -- Simulator -> Catalog: "For me" (btn2) must keep full bw - 8 label width.
    open_folded(h, "Simulator")
    open_folded(h, "Catalog")
    local c1 = s.desk.slots[1]
    assert(c1.btn2.label.w >= c1.btn2.button.width - 8, "Simulator -> Catalog btn2 label width leaked: " .. tostring(c1.btn2.label.w) .. " vs " .. tostring(c1.btn2.button.width - 8))
    -- Bounties -> Market: "For this boss" (btn2) must keep full bw - 8 label width.
    open_folded(h, "Bounties")
    open_folded(h, "Market")
    local m1 = s.desk.slots[1]
    assert(m1.btn2.label.w >= m1.btn2.button.width - 8, "Bounties -> Market btn2 label width leaked: " .. tostring(m1.btn2.label.w) .. " vs " .. tostring(m1.btn2.button.width - 8))
end)

check("Opus R2 #3: Catalog Thunderfury full name fits without truncation, keeps orange color, zero right overlap", function()
    local h, _, s = boot_measured()
    local K = h.ns.UI.kit
    s.ledger.prized_catalog = {
        {item_id = 19019, name = "Thunderfury, Blessed Blade of the Windseeker"},
        {item_id = 42, name = "Band of Accuria"},
    }
    s.ledger.bis_lists = {{class = "Warrior", spec = "Protection", slot = "One-Hand", rank = 1, source = "Bear", item_id = 42, item_name = "Band of Accuria"}}
    open_folded(h, "Catalog")
    local tf_row = s.desk.slots[2]
    local q5 = K.quality_color(5)
    eq(tf_row.title.color[1], q5[1])
    assert(tf_row.title.w >= 255, "Catalog Thunderfury title width must be >= 255, got " .. tostring(tf_row.title.w))
    assert(tf_row.title.w >= tf_row.title:GetUnboundedStringWidth(), "Thunderfury title fits without truncation")
    local acc_row = s.desk.slots[3]
    if acc_row.right_fs:IsShown() then
        local title_right = acc_row.title.point[4] + acc_row.title.w
        local lore_left = acc_row.right_fs.point[4]
        assert(title_right <= lore_left - 8, "Catalog title never overlaps lore (" .. title_right .. " vs " .. lore_left .. ")")
    end
end)

check("Opus R2 #4: Market Greater Nature Protection Potion fits with clean gutters and Best price fit", function()
    local h, api, s = boot_measured()
    local UI = h.ns.UI
    api.TigerQuartermasterMarketData = {
        items = {
            {item_id = 13458, buyout = 11875000, craft_cost = 9845000, trend_pct = 100, savesByCrafting = 2030000},
            {item_id = 13444, buyout = 999999900, craft_cost = 876544300, trend_pct = 112.5},
        },
        disenchant = {{quality = "Epic", itemLevels = "61-65", armor = 400000, weapon = 500000}},
    }
    open_folded(h, "Market")
    local hdr_row = s.desk.slots[2]
    local mkt_row = s.desk.slots[3]
    local hi_row = s.desk.slots[4]
    assert(mkt_row.cols[1].w >= 184, "Market item column >= 184, got " .. tostring(mkt_row.cols[1].w))
    assert(mkt_row.cols[2].w >= 29, "Market Bags column >= 29, got " .. tostring(mkt_row.cols[2].w))
    assert(mkt_row.cols[3].w >= 29, "Market Bank column >= 29, got " .. tostring(mkt_row.cols[3].w))
    assert(mkt_row.cols[4].w >= 60, "Market Buy column >= 60, got " .. tostring(mkt_row.cols[4].w))
    assert(mkt_row.cols[5].w >= 60, "Market Craft column >= 60, got " .. tostring(mkt_row.cols[5].w))
    assert(mkt_row.cols[6].w >= 41, "Market 7 days column >= 41, got " .. tostring(mkt_row.cols[6].w))
    assert(mkt_row.cols[7].w >= 112, "Market Best price column >= 112, got " .. tostring(mkt_row.cols[7].w))
    eq(mkt_row.cols[6].text, "+100%")
    eq(hi_row.cols[6].text, "+113%")
    eq(hi_row.cols[7].text, "Craft (save 12346g)")
    for ci = 1, 7 do
        eq(hdr_row.cols[ci].point[4], mkt_row.cols[ci].point[4])
        eq(hdr_row.cols[ci].w, mkt_row.cols[ci].w)
    end
    assert(mkt_row.icon.point[4] + mkt_row.icon.w <= mkt_row.cols[1].point[4] - 2,
        "Market icon keeps >= 2u clearance before Item column")
    for ci = 1, 6 do
        local left_end = mkt_row.cols[ci].point[4] + mkt_row.cols[ci].w
        local right_start = mkt_row.cols[ci + 1].point[4]
        assert(right_start - left_end >= 3, "Market gutter " .. ci .. " >= 3, got " .. (right_start - left_end))
    end
    assert(mkt_row.cols[7].point[4] + mkt_row.cols[7].w <= UI.PAGE.W - 10, "Market clears 4px scrollbar by >= 4u")
end)

check("Opus R2 #5: Unified tab strip x-position and width stay invariant across all tab selections", function()
    local h = boot_measured()
    local host_tabs = {
        {page = "loot", tabs = {"tonight", "catalog", "closeout"}},
        {page = "standings", tabs = {"standings", "simulator"}},
        {page = "passport", tabs = {"passport", "coach"}},
        {page = "overview", tabs = {"raid", "tank", "healer", "me", "market"}},
        {page = "checks", tabs = {"pull", "gear", "mine", "addons", "summons"}},
        {page = "groups", tabs = {"now", "planned", "totems", "bench"}},
        {page = "crafts", tabs = {"browse", "recipes", "crafters", "bank"}},
        {page = "directory", tabs = {"directory", "news"}},
    }
    for _, grp in ipairs(host_tabs) do
        local ref_geo = nil
        for _, key in ipairs(grp.tabs) do
            h.ns.app.open_route(grp.page, key)
            local strip = assert(h.ns.app.view.strip)
            local cur = {}
            for ti = 1, #grp.tabs do
                local tb = strip.buttons[ti]
                assert(tb.button:IsShown(), "tab " .. ti .. " shown on " .. grp.page .. "/" .. key)
                cur[ti] = tostring(tb.button.point[4]) .. ":" .. tostring(tb.button.width)
            end
            local sig = table.concat(cur, ",")
            if not ref_geo then ref_geo = sig else eq(sig, ref_geo, "Tab strip shifted on " .. grp.page .. "/" .. key) end
        end
    end
end)

check("Opus R2 #6: Refresh button bottom clearance >= 8u and right offset 0 flush with page column", function()
    local h, _, s = boot_measured()
    local UI = h.ns.UI
    open_folded(h, "Market")
    local rbtn = s.desk.refresh_btn.button
    eq(rbtn.point[4], 0, "Refresh button right edge flush with page column (offset 0)")
    local refresh_bottom_hub = UI.PAGE.TOP + (-rbtn.point[5]) + rbtn.height
    local refresh_clearance = UI.BASE_HEIGHT - refresh_bottom_hub
    assert(refresh_clearance >= 8, "Refresh button bottom clearance >= 8u, got " .. tostring(refresh_clearance))
end)

check("Opus R2 #7: Hero gap matches between 1-digit and multi-digit figures", function()
    local h, api, s = boot_measured()
    api.TigerQuartermasterStrategies = {duties = {
        {boss = "Lucifron", raid_id = 512, position = "primary", text = "Dispel curses quickly."},
    }}
    open_folded(h, "Duties")
    local h1 = s.desk.slots[1]
    local gap1 = h1.body.point[4] - (h1.hero.point[4] + h1.hero:GetUnboundedStringWidth())
    api.TigerQuartermasterStrategies = {duties = {}}
    for di = 1, 14 do
        api.TigerQuartermasterStrategies.duties[di] = {boss = "Boss " .. di, raid_id = 512, position = "primary", text = "Job " .. di}
    end
    open_folded(h, "Duties")
    local h2 = s.desk.slots[1]
    local gap2 = h2.body.point[4] - (h2.hero.point[4] + h2.hero:GetUnboundedStringWidth())
    assert(gap1 <= 14, "1-digit hero gap <= 14u, got " .. tostring(gap1))
    assert(math.abs(gap1 - gap2) <= 1.0, "1-digit vs multi-digit hero gap matches (" .. tostring(gap1) .. " vs " .. tostring(gap2) .. ")")
end)

check("Opus R2 #8: Passport 7 enchants use readable two-column + quality-pip layout, AAA text tones, 5u gap, and >= 12u card margin", function()
    local h, _, s = boot_measured()
    local K = h.ns.UI.kit
    local C = K.tokens.color
    local q3, q5 = K.quality_color(3), K.quality_color(5)
    local function lum(rgb)
        local function ch(c) return c <= 0.04045 and (c / 12.92) or (((c + 0.055) / 1.055) ^ 2.4) end
        return 0.2126 * ch(rgb[1]) + 0.7152 * ch(rgb[2]) + 0.0722 * ch(rgb[3])
    end
    local function cr(a, b)
        local l1, l2 = lum(a), lum(b)
        if l1 < l2 then l1, l2 = l2, l1 end
        return (l1 + 0.05) / (l2 + 0.05)
    end
    local function same_rgb(a, b, msg)
        assert(math.abs(a[1] - b[1]) < 0.01 and math.abs(a[2] - b[2]) < 0.01 and math.abs(a[3] - b[3]) < 0.01, msg)
    end
    s.ledger.you_profile.missing_enchants = {
        {slot = 1, item_id = 43},
        {slot = 5, item_id = 48},
        {slot = 7, item_id = 44},
        {slot = 16, item_id = 19019},
        {slot = 8, item_id = 46},
        {slot = 10, item_id = 45},
        {slot = 15, item_id = 47},
    }
    open_folded(h, "Passport")
    local lcard = s.desk.slots[2].cards[1]
    local rcard = s.desk.slots[2].cards[2]
    local item_fs = {rcard.diff, rcard.credit, rcard.extra}
    for _, extra_fs in ipairs(rcard.more or {}) do
        if extra_fs:IsShown() then item_fs[#item_fs + 1] = extra_fs end
    end
    eq(#item_fs, 7, "all 7 missing enchants render item names")
    assert(rcard.slot_labels and rcard.pips, "cards[2] pools slot_labels and quality pips")
    local expected_slots = {"Head", "Chest", "Legs", "Main hand", "Feet", "Hands", "Back"}
    for i = 1, 7 do
        local sfs = rcard.slot_labels[i]
        local pip = rcard.pips[i]
        local ifs = item_fs[i]
        assert(sfs and sfs:IsShown(), "slot label " .. i .. " shown")
        eq(sfs.text, expected_slots[i], "slot label " .. i .. " omits trailing colon")
        eq(sfs.w, 72, "slot label " .. i .. " width is 72u")
        eq(sfs.weight, 600, "slot label " .. i .. " uses SemiBold weight")
        same_rgb(sfs.color, C.ink, "slot label " .. i .. " uses C.ink")
        assert(cr(sfs.color, C.panel) >= 7.0, "slot label " .. i .. " meets WCAG AAA on C.panel")
        assert(sfs:GetUnboundedStringWidth() * 1.07 <= 72, "slot label " .. i .. " fits 72u at 1.07x mock width")
        assert(measure_ttf_width("QuartermasterSans-SemiBold.ttf", sfs.text, 11) * 1.07 <= 72, "slot label " .. i .. " fits 72u at 1.07x shipped TTF width")
        assert(pip and pip:IsShown(), "quality pip " .. i .. " shown")
        assert(pip.point[4] >= sfs.point[4] + 72 and pip.point[4] + pip.w <= ifs.point[4], "quality pip " .. i .. " sits cleanly between slot and item")
        assert(not (ifs.text or ""):find(":", 1, true), "item name " .. i .. " omits slot prefix")
        same_rgb(ifs.color, C.dim, "item name " .. i .. " uses high-contrast C.dim")
        assert(cr(ifs.color, C.panel) >= 7.0, "item name " .. i .. " meets WCAG AAA on C.panel")
    end
    same_rgb(rcard.pips[3].color, q3, "item 3 pip keeps Rare color")
    same_rgb(rcard.pips[4].color, q5, "item 4 Thunderfury pip keeps Legendary orange color")
    local step12 = (-item_fs[2].point[5]) - (-item_fs[1].point[5])
    eq(step12, 19, "single-line step 1->2 is 19u (14 + 5)")
    eq((-item_fs[3].point[5]) - (-item_fs[2].point[5]), step12, "uniform spacing lines 2->3")
    eq((-item_fs[4].point[5]) - (-item_fs[3].point[5]), step12, "uniform spacing lines 3->4")
    eq((-item_fs[5].point[5]) - (-item_fs[4].point[5]), 33, "wrapped 2-line Thunderfury step 4->5 is 33u (2*14 + 5)")
    eq((-item_fs[6].point[5]) - (-item_fs[5].point[5]), step12, "uniform spacing lines 5->6")
    eq((-item_fs[7].point[5]) - (-item_fs[6].point[5]), step12, "uniform spacing lines 6->7")
    eq(lcard.frame.height, rcard.frame.height, "Attendance and Enchants missing cards share exact height")
    local last_fs = item_fs[7]
    local last_bottom = (-last_fs.point[5]) + last_fs:GetStringHeight()
    local card_margin = rcard.frame.height - last_bottom
    assert(card_margin >= 12, "Passport card bottom margin >= 12u with 7 enchants + wrapped Thunderfury, got " .. tostring(card_margin))

    -- Pooled zero-allocation rerender and clean empty-state reset.
    local pooled_labels, pooled_pips = #rcard.slot_labels, #rcard.pips
    s.desk.render()
    eq(#rcard.slot_labels, pooled_labels, "rerender allocates zero new slot labels")
    eq(#rcard.pips, pooled_pips, "rerender allocates zero new quality pips")
    s.ledger.you_profile.missing_enchants = {}
    s.desk.render()
    eq(rcard.diff.text, "All slots enchanted", "empty enchants restores All slots enchanted")
    for i = 1, pooled_labels do assert(not rcard.slot_labels[i]:IsShown(), "slot label " .. i .. " hides when all enchanted") end
    for i = 1, pooled_pips do assert(not rcard.pips[i]:IsShown(), "quality pip " .. i .. " hides when all enchanted") end
end)

check("Opus R2 #9: Work Orders footer status and waiting share one baseline without desk_bar", function()
    local h, _, s = boot_measured()
    local UI = h.ns.UI
    h:command("settings")
    s.db.orders = {v = 1, opt_in = true, binding_id = binding, queue = {{op = "create", recipe = "Flask", quantity = 1}}}
    h.ns.app.handle_action("open_orders")
    local v = h.ns.app.view
    assert(v.desk_bar == nil, "desk_bar removed")
    local waiting_y = UI.PAGE.TOP + (-v._orders_waiting.point[5])
    local status_y = UI.PAGE.TOP + (-v._orders_status.point[5])
    eq(status_y, waiting_y, "Work Orders status and waiting share exact y (" .. status_y .. " vs " .. waiting_y .. ")")
end)

check("Opus R2 #10: Overview Me first raid checklist Dismiss vertically aligned with card title", function()
    local h, _, s = boot_measured()
    s.db.welcome_done = false
    h.ns.app.open_route("overview", "me")
    local ov = h.ns.app.raid_tools.overview
    local title_fs = ov.welcome_box.fonts[1]
    local title_center = (-title_fs.point[5]) + (title_fs.font_size or 12) / 2
    local dismiss_btn = ov.welcome_dismiss.button
    local dismiss_center = (-dismiss_btn.point[5]) + dismiss_btn.height / 2
    eq(dismiss_center, title_center, "Overview Me Dismiss centerline matches card title (" .. dismiss_center .. " vs " .. title_center .. ")")
end)

check("Opus R2 #11: Duties callout spacing stays consistent across short, medium, and long duties text", function()
    local h, api, s = boot_measured()
    api.TigerQuartermasterStrategies = {duties = {
        {boss = "Short Boss", raid_id = 512, position = "primary", text = "Keep boss faced away from the raid."},
        {boss = "Medium Boss", raid_id = 512, position = "backup", text = "Stand near the left pillar, dispel magic debuffs on the melee group, and move out immediately when the AoE mark appears on your frame."},
        {boss = "Long Boss", raid_id = 512, position = "primary", text = "Hold threat on the north add during phase one, rotate defensive cooldowns with the second tank every thirty seconds, kite to the east corner when stacks hit four, and call for an external cooldown on the transition."},
    }}
    open_folded(h, "Duties")
    local gaps = {}
    for di = 1, 3 do
        local ds = s.desk.slots[di + 1]
        local body_bottom = (-ds.body.point[5]) + ds.body:GetStringHeight()
        local callout_top = -ds.cols[1].point[5]
        gaps[di] = callout_top - body_bottom
        assert(gaps[di] >= 6 and gaps[di] <= 12, "Duty " .. di .. " callout gap clean (6..12), got " .. tostring(gaps[di]))
    end
    local variance = math.max(gaps[1], gaps[2], gaps[3]) - math.min(gaps[1], gaps[2], gaps[3])
    assert(variance <= 2, "Duty callout gap variance <= 2u across short/med/long, got " .. tostring(variance))
end)

check("Opus R2 #12: Pull check notice text stops cleanly left of the 20x20 top-right lock icon", function()
    local h = boot_measured()
    local rt = h.ns.app.raid_tools
    h.ns.app.handle_action("demo_toggle")
    rt.actions.run_check({})
    local notice_frame = h:find_frame("TigerQuartermasterCheckNotice")
    assert(notice_frame, "TigerQuartermasterCheckNotice created")
    local lock_btn
    for _, ch in ipairs(notice_frame.children or {}) do
        if ch.tq_mover_lock then lock_btn = ch; break end
    end
    assert(lock_btn, "Pull check notice lock button found")
    local notice_text = notice_frame.fonts[1]
    local text_right = (notice_text.point[4] or 0) + (notice_text.w or 0)
    local lock_left = notice_frame.width + (lock_btn.point[4] or -4) - (lock_btn.width or 20)
    assert(text_right <= lock_left - 4, "Pull check notice text stops left of lock icon (" .. text_right .. " vs lock_left " .. lock_left .. ")")
    assert(notice_frame.width - text_right >= 28, "Pull check notice right inset >= 28u, got " .. tostring(notice_frame.width - text_right))
    assert(notice_text.w >= 292, "Pull check notice text keeps full width >= 292u so message fits")
end)

check("Opus R3 #1: Catalog Thunderfury with wide winner names fits without truncation or overlap", function()
    local h, _, s = boot_measured()
    s.ledger.prized_catalog = {
        {item_id = 19019, name = "Thunderfury, Blessed Blade of the Windseeker"},
    }
    for _, winner in ipairs({"Bartholomewx", "Shadowmend", "Bloodhammer", "Emberwhisper"}) do
        s.drops[19019] = {count = 1, at = 1, winner = winner}
        open_folded(h, "Catalog")
        local tf_row = s.desk.slots[2]
        eq(tf_row.right_fs.text, "Dropped 1x · Last won by " .. winner, "Catalog lore matches winner " .. winner)
        assert(tf_row.title.w >= 243, "Catalog Thunderfury title_w >= 243 for " .. winner .. ", got " .. tostring(tf_row.title.w))
        assert(tf_row.title.w >= tf_row.title:GetUnboundedStringWidth(), "Thunderfury title fits without truncation for " .. winner)
        local title_right = tf_row.title.point[4] + tf_row.title.w
        local lore_left = tf_row.right_fs.point[4]
        assert(title_right <= lore_left - 8, "Thunderfury title never overlaps lore for " .. winner .. " (" .. title_right .. " vs " .. lore_left .. ")")
    end

    -- Exact proportional QuartermasterSans widths at 1.07x live: Thunderfury = 258.9u, Bartholomewx lore = 200.2u in 498u available.
    s.drops[19019] = {count = 1, at = 1, winner = "Bartholomewx"}
    open_folded(h, "Catalog")
    local tf_row = s.desk.slots[2]
    local orig_title_uw = tf_row.title.GetUnboundedStringWidth
    local orig_lore_uw = tf_row.right_fs.GetUnboundedStringWidth
    tf_row.title.GetUnboundedStringWidth = function() return 242.0 end
    tf_row.right_fs.GetUnboundedStringWidth = function() return 187.1 end
    s.desk.render()
    tf_row.title.GetUnboundedStringWidth = orig_title_uw
    tf_row.right_fs.GetUnboundedStringWidth = orig_lore_uw
    assert(tf_row.title.w >= 259, "Proportional Thunderfury title_w >= 259 (1.07x live), got " .. tostring(tf_row.title.w))
    assert(tf_row.right_fs.w >= 201, "Proportional Bartholomewx lore right_w >= 201 (1.07x live), got " .. tostring(tf_row.right_fs.w))
    local prop_title_right = tf_row.title.point[4] + tf_row.title.w
    local prop_lore_left = tf_row.right_fs.point[4]
    assert(prop_title_right <= prop_lore_left - 8, "Proportional Thunderfury title never overlaps lore (" .. prop_title_right .. " vs " .. prop_lore_left .. ")")
end)

check("Opus R3 #4: Loot status line hides immediately on first render when switching to folded tabs", function()
    local h = boot_measured()
    h:command("settings")
    -- Open Loot twice so loot_active is already true, then verify Loot -> Passport and Loot -> Catalog.
    h.ns.app.handle_action("open_loot")
    h.ns.app.handle_action("open_loot")
    local v = h.ns.app.view
    assert(v and v.footer_status, "footer_status FontString exists")
    assert(v.loot_active == true, "Loot page is active")
    assert(v.footer_status:IsShown(), "Loot status line is visible on Loot page")

    open_folded(h, "Passport")
    eq(v.sub, "Passport")
    assert(not v.footer_status:IsShown(), "Loot status line must hide on first render when switching Loot -> Passport")

    h.ns.app.handle_action("open_loot")
    assert(v.loot_active == true, "Loot page active again")
    assert(v.footer_status:IsShown(), "Loot status line must show on first render when switching Passport -> Loot")

    h.ns.app.handle_action("open_history")
    assert(v.history_open == true, "History page is open")
    assert(not v.footer_status:IsShown(), "Loot status line must hide on first render when switching Loot -> History")

    open_folded(h, "Catalog")
    eq(v.sub, "Catalog")
    assert(not v.footer_status:IsShown(), "Loot status line must remain hidden on Loot -> Catalog")
end)

check("Unified IA: every one of the 16 folded pages has exactly one canonical route in UI.ROUTES", function()
    local h = boot_measured()
    local UI = h.ns.UI
    local expected = {
        Catalog = {page = "loot", key = "catalog", word = "catalog", officer = false},
        Closeout = {page = "loot", key = "closeout", word = "closeout", officer = true},
        Simulator = {page = "standings", key = "simulator", word = "simulator", officer = false},
        Passport = {page = "passport", key = "passport", word = "profile", officer = false},
        Coach = {page = "passport", key = "coach", word = "coach", officer = false},
        Duties = {page = "strategy", key = "duties", word = "duties", officer = false},
        Summons = {page = "checks", key = "summons", word = "summons", officer = false},
        Bench = {page = "groups", key = "bench", word = "bench", officer = true},
        Autopsy = {page = "recap", key = "autopsy", word = "autopsy", officer = false},
        Survival = {page = "recap", key = "survival", word = "survival", officer = false},
        Market = {page = "overview", key = "market", word = "market", officer = false},
        Bank = {page = "crafts", key = "bank", word = "bank", officer = false},
        Lockouts = {page = "calendar", key = "lockouts", word = "lockouts", officer = false},
        Bounties = {page = "calendar", key = "bounties", word = "bounties", officer = false},
        Directory = {page = "directory", key = "directory", word = "directory", officer = false},
        News = {page = "directory", key = "news", word = nil, officer = false},
    }
    local counts = {}
    for _, route in ipairs(UI.ROUTES) do
        for _, tab in ipairs(route.tabs or {}) do
            if tab.view then
                counts[tab.view] = (counts[tab.view] or 0) + 1
                local want = assert(expected[tab.view], "unexpected folded view: " .. tab.view)
                eq(route.page, want.page, "host page for " .. tab.view)
                eq(tab.key, want.key, "tab key for " .. tab.view)
                eq(tab.word, want.word, "slash word for " .. tab.view)
                eq(tab.officer == true, want.officer, "officer flag for " .. tab.view)
            end
        end
    end
    local total = 0
    for view_name in pairs(expected) do
        eq(counts[view_name], 1, "folded page appears exactly once in UI.ROUTES: " .. view_name)
        assert(UI.ROUTE_BY_VIEW[view_name], "UI.ROUTE_BY_VIEW contains " .. view_name)
        total = total + 1
    end
    eq(total, 16)
    eq(UI.ROUTE_BY_WORD.stock and UI.ROUTE_BY_WORD.stock.tab.view, "Bank")
    eq(UI.ROUTE_BY_WORD.profile and UI.ROUTE_BY_WORD.profile.tab.view, "Passport")
    eq(UI.ROUTE_BY_WORD.passport, nil, "/qm passport retired from UI.ROUTE_BY_WORD")
    eq(UI.ROUTE_BY_WORD.news, nil, "/qm news must not be bound in UI.ROUTE_BY_WORD")
end)

check("Unified IA: officer rail <= 502, raider rail <= 474, 8u rail marks, and zero hub header overlap", function()
    local h, api, s = boot_measured()
    local UI = h.ns.UI
    local C = UI.kit.tokens.color
    -- Populate officer records, pending give-out item, unready duty, spec mismatch, and work orders.
    h.ns.app.state.records = {{id = "r1", kind = "incident", created_at = api.time(), text = "Note"}}
    h.ns.app.state.night_awards = {{slot_key = "g1", winner = "Birch", name = "Band of Accuria", item_id = 42, status = "give_to"}}
    h.ns.app.state.delivered_slots = {}
    api.TigerQuartermasterStrategies = {duties = {
        {boss = "Ragnaros", raid_id = 512, position = "primary", text = "Banish left Son."},
        {boss = "Golemagg", raid_id = 512, position = "backup", text = "Curse of Elements."},
    }}
    s.ledger.you_profile.spec = "Destruction"
    s.ledger.you_profile.active_spec = "Affliction"
    s.db.orders = {v = 1, opt_in = true, binding_id = binding, queue = {},
        snapshot = {available = {{order_id = "o1", recipe_name = "Flask", state = "open"}}}}
    h.ns.app.handle_action("open_loot")
    local v = h.ns.app.view
    assert(v.rail_bottom <= 502, "officer rail ends at <= 502, got " .. tostring(v.rail_bottom))
    eq(v.rail_bottom, 502, "exact officer rail bottom across four sections")
    local foot_rule_y = UI.BASE_HEIGHT - UI.RAIL_FOOT.rule_y
    assert(foot_rule_y - v.rail_bottom >= 10, "at least 10u clearance between rail bottom and footer hairline")
    local guide_top = UI.BASE_HEIGHT - v.sidebar.guide.button.point[5] - v.sidebar.guide.button.height
    eq(guide_top, 546, "Guide starts at y = 546")
    assert(guide_top - v.rail_bottom >= 12, "at least 12u clearance between rail bottom and Guide")

    -- Verify rail marks and 8u right inset (-UI.RAIL_ICON_INSET).
    local marks = v.rail_marks_ui
    assert(marks.loot.badge:IsShown(), "Drops rail mark shown for officer with pending give-out")
    eq(marks.loot.text.text, "1")
    eq(marks.loot.badge.point[4], -UI.RAIL_ICON_INSET)
    eq(marks.loot.text.color[1], C.warn[1])
    assert(marks.strategy.badge:IsShown(), "Strategy rail mark shown for unready duties")
    eq(marks.strategy.text.text, "2")
    eq(marks.strategy.badge.point[4], -UI.RAIL_ICON_INSET)
    eq(marks.strategy.text.color[1], C.warn[1])
    assert(marks.passport.dot:IsShown(), "Profile 6x6 warn dot shown when spec differs from profile")
    eq(marks.passport.dot.w, 6)
    eq(marks.passport.dot.h, 6)
    eq(marks.passport.dot.point[4], -UI.RAIL_ICON_INSET)
    assert(marks.orders.badge:IsShown(), "Work Orders mut count shown")
    eq(marks.orders.badge.point[4], -UI.RAIL_ICON_INSET)
    eq(marks.records, nil, "Records rail mark removed because Records is folded into Drops")

    -- Matching spec hides Profile dot.
    s.ledger.you_profile.active_spec = "Destruction"
    s.ledger.you_profile.differs_from_me = false
    h.ns.app.handle_action("open_loot")
    assert(not marks.passport.dot:IsShown(), "Profile dot hides when spec matches profile")

    -- Raider rail (no records, no groups) ends at <= 474 and hides Drops officer mark.
    local hr = boot(false)
    hr.ns.app.state.records = {}
    hr.ns.app.state.in_raid = false
    hr.api.mock.in_raid = false
    hr.api.IsInRaid = function() return false end
    hr.api.GetNumGroupMembers = function() return 0 end
    hr.ns.ClientAdapter.invalidate_roster(hr.api)
    hr.ns.app.handle_action("open_loot")
    local vr = hr.ns.app.view
    assert(vr.rail_bottom <= 474, "raider rail ends at <= 474, got " .. tostring(vr.rail_bottom))
    assert(not vr.rail_marks_ui.loot.badge:IsShown(), "Drops mark stays hidden for non-officers")

    -- Zero header overlap check across Professions (5 tabs + Online + Search) and Events (4 tabs + 3 buttons).
    h.ns.app.open_route("crafts", "recipes")
    local cp = v.crafts_panel
    local crafts_strip_right = v.strip_right
    local online_left = UI.PAGE.W + cp.online_btn.button.point[4] - cp.online_btn.button.width
    assert(crafts_strip_right + 4 <= online_left,
        string.format("Professions strip (%d) clears Online button (%d)", crafts_strip_right, online_left))

    -- M6: populate real TigerQuartermasterCalendar before h:ready() so Events header buttons actually show.
    local hc, apic, sc = boot_measured(function(a)
        a.TigerQuartermasterCalendar = {
            schema = 1, seq = 1795651400000, generated_at = a.time(),
            revision = "k1-0000000000000000000000000000000000000000000000000000000000000001",
            covers_from = "2026-11-01", covers_to = "2027-01-25",
            viewer = {can_create = {"raid", "dungeon", "battleground", "general"}, can_manage = true},
            events = {{
                id = "abcdef0123456789", title = "Molten Core", kind = "raid", status = "published",
                day = "2026-11-24", local_date = "2026-11-24", local_time = "18:00",
                time_zone = "America/Chicago", starts_at = start + 3600, ends_at = start + 10800,
                signup_closes_at = start + 1800, capacity = 40, version = 1,
                options = {{
                    id = "dps", label = "DPS", allowed = true, capacity = 25,
                    confirmed_count = 1, waiting_count = 0, confirmed = {"Oak"}, waiting = {},
                }},
            }},
        }
    end)
    hc.ns.app.open_route("calendar", "list")
    sc.db.calendar = sc.db.calendar or {v = 1, queue = {}}
    sc.db.calendar.queue = {{command_id = "cmd-test-0001", op = "away", from = "2026-12-10", to = "2026-12-11"}}
    hc.ns.app.calendar_poll = {kind = "used_up"}
    hc.ns.app.open_route("calendar", "list")
    local vc = hc.ns.app.view
    local cal = vc.calendar_panel
    assert(cal.new_event.button:IsShown(), "Events New event header button is visible")
    assert(cal.away.button:IsShown(), "Events Away days header button is visible")
    assert(cal.check.button:IsShown(), "Events Check again header button is visible")
    local cal_strip_right = vc.strip_right
    local leftmost_cal_btn = UI.PAGE.W
    for _, btn in ipairs({cal.new_event.button, cal.away.button, cal.check.button}) do
        if btn:IsShown() then
            local bx = UI.PAGE.W + btn.point[4] - btn.width
            if bx < leftmost_cal_btn then leftmost_cal_btn = bx end
        end
    end
    assert(cal_strip_right + 4 <= leftmost_cal_btn,
        string.format("Events strip (%d) clears right buttons (%d)", cal_strip_right, leftmost_cal_btn))

    -- Host right controls hide when a folded tab opens on Overview, Professions, and Events.
    h.ns.app.open_route("overview")
    assert(v.overview_panel and v.overview_panel:IsShown(), "Overview host panel shown before switching to Market")
    h.ns.app.open_route("overview", "market")
    assert(not v.overview_panel:IsShown(), "Overview host body and counts hide on Market")
    h.ns.app.open_route("crafts", "bank")
    assert(not cp.panel:IsShown(), "Professions host body and header controls hide on Bank")
    hc.ns.app.open_route("calendar", "bounties")
    assert(not cal.panel:IsShown(), "Events host body and header controls hide on Bounties")
end)

check("Unified IA: every new /qm word routes accurately, keeps /qm news and /qm strategy, refuses officer words for raiders", function()
    local h, api = boot_measured()
    h.ns.app.handle_action("open_loot")
    local v = h.ns.app.view
    local cases = {
        {"catalog", "loot", "Catalog"},
        {"closeout", "loot", "Closeout"},
        {"simulator", "standings", "Simulator"},
        {"profile", "passport", "Passport"},
        {"coach", "passport", "Coach"},
        {"duties", "strategy", "Duties"},
        {"summons", "checks", "Summons"},
        {"bench", "groups", "Bench"},
        {"autopsy", "recap", "Autopsy"},
        {"survival", "recap", "Survival"},
        {"market", "overview", "Market"},
        {"bank", "crafts", "Bank"},
        {"stock", "crafts", "Bank"},
        {"lockouts", "calendar", "Lockouts"},
        {"bounties", "calendar", "Bounties"},
        {"directory", "directory", "Directory"},
    }
    for _, c in ipairs(cases) do
        h:command(c[1])
        eq(v.active_page, c[2], "/qm " .. c[1] .. " activates host page " .. c[2])
        eq(v.sub, c[3], "/qm " .. c[1] .. " opens folded view " .. c[3])
        -- SavedVariables last_page saves host page only (never a folded view name).
        eq(h.ns.app.live_state.db.ui.last_page, c[2], "last_page saves host page for /qm " .. c[1])
    end

    -- /qm desk opens Overview -> Me.
    h:command("desk")
    eq(v.active_page, "overview", "/qm desk activates Overview")
    eq(v.sub, nil, "/qm desk clears folded sub")
    eq(h.ns.app.raid_tools:current_view(), "me", "/qm desk opens Overview > Me")

    -- /qm news opens patch notes popup (not Directory -> News).
    h.ns.app.handle_action("open_loot")
    h:command("news")
    assert(h.ns.app.news_popup and h.ns.app.news_popup:is_shown(), "/qm news opens patch notes")
    eq(v.sub, nil, "/qm news does not open Directory > News")

    -- /qm strategy toggles floating Strategy window (not Strategy -> Duties).
    h:command("strategy")
    eq(v.sub, nil, "/qm strategy does not open Duties")

    -- Officer words refused for raiders with one clear chat line.
    local hr, apir = boot(false)
    hr.ns.app.handle_action("open_loot")
    for _, word in ipairs({"closeout", "bench"}) do
        local before = #apir.messages
        hr:command(word)
        eq(hr.ns.app.view.sub, nil, "raider cannot open /qm " .. word)
        eq(#apir.messages, before + 1, "/qm " .. word .. " prints one chat line to raider")
        contains(apir.messages[#apir.messages], "officers and raid leads")
    end
end)

check("Unified IA: module-off resilience, officer rank loss, demo gating, Guide checklist reopen, and pager hide", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    app.handle_action("open_loot")
    local v = app.view

    -- Disable each Raid Tools module and verify every folded tab stays reachable and rail row stays shown.
    app.set_module("strategy", false)
    assert(v.sidebar.strategy.button:IsShown(), "Strategy rail row stays visible when module off because Duties works")
    assert(app.open_route("strategy"), "clicking Strategy opens Duties when Strategy module is off")
    eq(v.active_page, "strategy")
    eq(v.sub, "Duties")
    assert(not v.strip.frame:IsShown(), "single available tab hides strip and shows title")

    app.set_module("pull_check", false)
    app.set_module("gear_check", false)
    assert(v.sidebar.checks.button:IsShown(), "Checks rail row stays visible when modules off because Summons works")
    assert(app.open_route("checks"), "clicking Checks opens Summons when check modules are off")
    eq(v.active_page, "checks")
    eq(v.sub, "Summons")
    assert(not v.strip.frame:IsShown(), "single Summons tab hides strip and shows title")

    app.set_module("groups", false)
    assert(v.sidebar.groups.button:IsShown(), "Groups rail row stays visible for officer when module off because Bench works")
    assert(app.open_route("groups"), "clicking Groups opens Bench for officer when Groups module is off")
    eq(v.active_page, "groups")
    eq(v.sub, "Bench")
    assert(not v.strip.frame:IsShown(), "single Bench tab hides strip and shows title")

    app.set_module("recap", false)
    assert(v.sidebar.recap.button:IsShown(), "Recap rail row stays visible when module off because Autopsy & Survival work")
    assert(app.open_route("recap"), "clicking Recap opens Autopsy when Recap module is off")
    eq(v.active_page, "recap")
    eq(v.sub, "Autopsy")
    assert(v.strip.frame:IsShown(), "Autopsy + Survival shows 2-tab strip when Recap module is off")
    assert(app.open_route("recap", "survival"), "Survival remains reachable when Recap module is off")
    eq(v.sub, "Survival")

    -- Re-enable modules for subsequent checks.
    for _, m in ipairs({"strategy", "pull_check", "gear_check", "groups", "recap"}) do app.set_module(m, true) end

    -- Pager < / > hides when all rows fit on one page.
    api.TigerQuartermasterNewsData = {news = {{title = "Single item", summary = "Short note.", classes = {"WARLOCK"}}}}
    open_folded(h, "News")
    assert(not s.desk.prev_btn.button:IsShown(), "Prev button hides when all rows fit")
    assert(not s.desk.next_btn.button:IsShown(), "Next button hides when all rows fit")

    -- Officer rank lost while on Closeout falls back to Loot -> Tonight.
    open_folded(h, "Closeout")
    eq(v.active_page, "loot")
    eq(v.sub, "Closeout")
    local orig_roster = api.GetGuildRosterInfo
    api.GetGuildRosterInfo = function(i)
        local n, g, _, lvl, c1, c2, c3, c4, on, c5, cl = orig_roster(i)
        return n, g, 2, lvl, c1, c2, c3, c4, on, c5, cl
    end
    api.mock.roster[1].rank = 0
    h.ns.ClientAdapter.invalidate_roster(api)
    h:fire("GUILD_RANKS_UPDATE")
    eq(v.active_page, "loot", "losing officer rank on Closeout stays on Loot")
    eq(v.sub, nil, "losing officer rank on Closeout falls back to Tonight")
    api.GetGuildRosterInfo = orig_roster
    api.mock.roster[1].rank = 2
    h.ns.ClientAdapter.invalidate_roster(api)
    h:fire("GUILD_RANKS_UPDATE")

    -- Demo mode hides folded tabs and grays out Passport/Directory with exact tooltip.
    open_folded(h, "Passport")
    eq(v.active_page, "passport")
    h:command("demo")
    assert(not v.passport_open, "entering demo leaves Passport")
    eq(v.sub, nil, "entering demo clears folded sub")
    app.handle_action("open_loot")
    assert(v.active_page ~= "passport", "demo hub opens off Passport")
    assert(not v.sidebar.passport.button:IsEnabled(), "Passport rail row disabled in demo")
    assert(not v.sidebar.directory.button:IsEnabled(), "Directory rail row disabled in demo")
    local tip_lines = {}
    local tip = api.GameTooltip
    local orig_st, orig_al, orig_so = tip.SetText, tip.AddLine, tip.SetOwner
    tip.SetOwner = function() end
    tip.SetText = function(_, t) tip_lines[#tip_lines + 1] = t end
    tip.AddLine = function(_, t) tip_lines[#tip_lines + 1] = t end
    if v.sidebar.passport.button.scripts and v.sidebar.passport.button.scripts.OnEnter then
        v.sidebar.passport.button.scripts.OnEnter(v.sidebar.passport.button)
    end
    tip.SetText, tip.AddLine, tip.SetOwner = orig_st, orig_al, orig_so
    contains(table.concat(tip_lines, " "), "Exit demo or practice mode to use this feature.")
    h:command("demo off")
    assert(v.sidebar.passport.button:IsEnabled(), "Passport re-enables after demo")

    -- First raid checklist Dismiss + Guide "First raid checklist" topic reopens it in Overview > Me.
    s.db.welcome_done = false
    app.open_route("overview", "me")
    assert(app.raid_tools.overview.welcome_box:IsShown(), "First raid checklist shown on Overview > Me")
    app.raid_tools.overview.welcome_dismiss.button.scripts.OnClick(app.raid_tools.overview.welcome_dismiss.button)
    assert(s.db.welcome_done == true, "Dismiss sets welcome_done")
    assert(not app.raid_tools.overview.welcome_box:IsShown(), "Checklist hides after Dismiss")
    app.handle_action("open_guide")
    app.handle_action("select_guide_section", "raiders")
    local gp = v.guide_panel
    local found_topic
    for i, item in ipairs(gp.items or {}) do
        if item.id == "First raid checklist" then found_topic = i; break end
    end
    assert(found_topic, "Guide has First raid checklist topic")
    gp.select(found_topic)
    assert(gp.checklist_btn and gp.checklist_btn.button:IsShown(), "Show first raid checklist button visible in Guide")
    gp.checklist_btn.button.scripts.OnClick(gp.checklist_btn.button)
    eq(v.active_page, "overview")
    eq(app.raid_tools:current_view(), "me")
    assert(s.db.welcome_done == false, "Reopen clears welcome_done")
    assert(app.raid_tools.overview.welcome_box:IsShown(), "Checklist visible again in Overview > Me")
end)

check("Round 1 B1: Loot status line clears hub.strip tabs and 30 award rows at y = -580", function()
    local h, api = boot_measured()
    local UI = h.ns.UI
    local app = h.ns.app
    app.state.night_awards = {}
    for i = 1, 30 do
        app.state.night_awards[i] = {
            slot_key = "s" .. i, winner = "Birch", name = "Item " .. i,
            item_id = 42, quality = 4, ledger = "ordinary", status = "delivered",
        }
    end
    app.state.delivered_slots = {s1 = false}
    app.handle_action("open_loot")
    local v = app.view
    assert(v.strip.frame:IsShown(), "hub.strip is visible on live Loot page")
    assert(v.footer_status:IsShown(), "Loot status line is visible on Loot page")
    assert((v.footer_status.text or "") ~= "", "Loot status line has active text")

    local fp = v.footer_status.point
    local fx = fp[4] or 0
    local fy = -(fp[5] or 0)
    if fp[1] == "LEFT" then fy = fy - 6 end
    local fw = v.footer_status.w or 330
    local fh = 12
    for _, tb in ipairs(v.strip.buttons) do
        if tb.button:IsShown() then
            local tx = UI.PAGE.X + (tb.button.point[4] or 0)
            local ty = UI.PAGE.TOP
            local tw, th = tb.button.width, tb.button.height
            local overlaps = fx < tx + tw and fx + fw > tx and fy < ty + th and fy + fh > ty
            assert(not overlaps, string.format(
                "Loot status line (%.0f..%.0f, %.0f..%.0f) overlaps hub.strip tab %s (%.0f..%.0f, %.0f..%.0f)",
                fx, fx + fw, fy, fy + fh, tostring(tb.label.text), tx, tx + tw, ty, ty + th))
        end
    end
    eq(fp[1], "TOPLEFT", "Loot status line anchors TOPLEFT")
    eq(fp[4], UI.PAGE.X, "Loot status line aligns with content_x")
    eq(fp[5], -(UI.PAGE.TOP + UI.PAGE.BOX_END + UI.PAGE.FOOT), "Loot status line sits at y = -580")
    for _, row in ipairs(v.idle.rows) do
        if row.item:IsShown() then
            local ry = UI.PAGE.TITLED - (row.item.point[5] or 0)
            assert(ry + 18 <= fy, string.format("Loot award row bottom (%d) clears footer_status top (%d)", ry + 18, fy))
        end
    end
end)

check("Round 1 M5: Loot hides page title when hub.strip shows Tonight", function()
    local h, api = boot_measured()
    local app = h.ns.app
    app.state.night_awards = {{
        slot_key = "s1", winner = "Birch", name = "Band of Accuria",
        item_id = 42, quality = 4, ledger = "ordinary", status = "delivered",
    }}
    app.state.delivered_slots = {s1 = true}
    app.handle_action("open_loot")
    local v = app.view
    assert(v.strip.frame:IsShown(), "hub.strip is visible on live Loot page")
    local tonight_count = 0
    for _, f in ipairs(api.frames) do
        if f:IsVisible() then
            for _, fs in ipairs(f.fonts or {}) do
                if fs:IsShown() and fs.text == "Tonight" then tonight_count = tonight_count + 1 end
            end
        end
    end
    assert(tonight_count <= 2, "Loot page must not repeat Tonight three times when strip is shown, got " .. tostring(tonight_count))
    assert(v.empty_title and not v.empty_title:IsShown(), "Loot empty_title hides when hub.strip shows Tonight")
end)

check("Rail foot: Guide and Settings are one compact row under a hairline, clear of the version", function()
    local h = boot_measured()
    local UI, T = h.ns.UI, h.ns.UI.kit.tokens
    local C = T.color
    h.ns.app.handle_action("open_loot")
    local v = h.ns.app.view
    local guide, settings = v.sidebar.guide, v.sidebar.settings
    local g, s = guide.button, settings.button

    eq(g.point[1], "BOTTOMLEFT")
    eq(s.point[1], "BOTTOMLEFT")
    eq(g.point[5], s.point[5], "Guide and Settings share one bottom")
    for _, btn in ipairs({guide, settings}) do
        eq(btn.button.height, 22)
        assert(btn.button.height < UI.RAIL_ROW, "the foot row is lower than a page row")
        eq(btn.icon.w, 12)
        eq(btn.label.font_size, T.type.small.size)
        eq(btn.label.color[1], C.mut[1], "rest color")
        for _, face in ipairs({"QuartermasterSans-Regular.ttf", "QuartermasterSans-SemiBold.ttf"}) do
            local live = measure_ttf_width(face, btn.label.text, T.type.small.size) * 1.07
            assert(live <= btn.label.w, string.format("%s %s: %.1f clips in %.1f", btn.label.text, face, live, btn.label.w))
        end
        assert(btn.label.point[4] + btn.label.w <= btn.button.width, "the label box stays in its button")
    end
    eq(g.point[4], UI.RAIL_PAD)
    assert(g.point[4] + g.width + 4 <= s.point[4], "4u between Guide and Settings")
    eq(s.point[4] + s.width, UI.SIDEBAR_W - UI.RAIL_PAD, "the row ends at the rail padding")

    assert(v.version_fs.point[5] + v.version_fs.line_height <= g.point[5], "version text is below the row")
    assert(v.version_button.point[5] + v.version_button.height <= g.point[5], "version button is below the row")
    assert(v.exit_demo_btn.button.point[5] + v.exit_demo_btn.button.height <= g.point[5], "Exit demo is below the row")

    local rule
    for _, tex in ipairs(v.frame.textures) do
        if tex.h == 1 and tex.color and tex.color[1] == C.rule[1] and tex.point and tex.point[1] == "BOTTOMRIGHT"
            and tex.point[4] == UI.SIDEBAR_W - UI.RAIL_PAD then rule = tex end
    end
    assert(rule, "a hairline spans the rail above the foot row")
    assert(rule.point[5] >= g.point[5] + g.height + 4, "the hairline clears the row")

    g.scripts.OnEnter(g)
    eq(guide.label.color[1], C.ink[1], "hover brightens the label")
    g.scripts.OnLeave(g)
    eq(guide.label.color[1], C.mut[1])

    for _, page in ipairs({"guide", "settings"}) do
        h.ns.app.open_route(page)
        local btn = h.ns.app.view.sidebar[page]
        assert(btn.sel_bg:IsShown(), page .. " shows the selected fill")
        eq(btn.label.color[1], C.selInk[1])
        eq(btn.label.font_size, T.type.small.size, page .. " keeps the small type when selected")
        local edges = 0
        for _, tex in ipairs(btn.button.textures) do
            if tex.layer == "BORDER" and tex.color and tex.color[1] == C.brand[1] and (tex.color[4] or 1) == 1 then edges = edges + 1 end
        end
        eq(edges, 4, page .. " keeps the four-sided frame")
    end
end)

check("Round 1 M1: Every rail label fits at 1.07x live width with >= 2u clearance before rail marks", function()
    local h, api, s = boot_measured()
    local UI = h.ns.UI
    local app = h.ns.app
    local duties = {}
    for i = 1, 12 do duties[i] = {boss = "B" .. i, raid_id = 512, position = "primary", text = "Do job"} end
    api.TigerQuartermasterStrategies = {duties = duties}
    app.state.night_awards = {}
    for i = 1, 12 do app.state.night_awards[i] = {slot_key = "c" .. i, winner = "Birch", name = "Item " .. i, item_id = 42, status = "give_to"} end
    app.state.delivered_slots = {}
    app.state.records = {}
    for i = 1, 12 do app.state.records[i] = {kind = "incident", item = "Item " .. i, at = start + i} end
    local avail = {}
    for i = 1, 12 do avail[i] = {order_id = "o" .. i, recipe_name = "Flask " .. i, state = "open", quantity = 1} end
    s.db.orders = {v = 1, opt_in = true, binding_id = binding, queue = {}, snapshot = {available = avail}}
    s.ledger.you_profile.differs_from_me = true
    s.ledger.you_profile.active_spec = "Frost"

    for _, route in ipairs(UI.ROUTES) do
        app.open_route(route.page)
        local v = app.view
        local btn = v.sidebar[route.page]
        if btn.button:IsShown() then
            local live_w = btn.label:GetUnboundedStringWidth() * 1.07
            local box_w = btn.label.w or 0
            assert(live_w <= box_w, string.format(
                "rail label '%s' live width %.1fu clips inside %.1fu box",
                tostring(btn.label.text), live_w, box_w))
            local mark = v.rail_marks_ui[route.page]
            if mark then
                local mark_left
                if mark.badge and mark.badge:IsShown() then
                    local mw = mark.text:GetUnboundedStringWidth() * 1.07
                    mark_left = btn.button.width + (mark.badge.point[4] or -8) - mw
                elseif mark.dot and mark.dot:IsShown() then
                    mark_left = btn.button.width + (mark.dot.point[4] or -8) - (mark.dot.w or 6)
                end
                if mark_left then
                    local label_right = (btn.label.point[4] or 32) + live_w
                    assert(mark_left - label_right >= 2, string.format(
                        "rail label '%s' right (%.1f) leaves < 2u clearance before mark (%.1f)",
                        tostring(btn.label.text), label_right, mark_left))
                end
            end
        end
    end
end)

check("Round 1 S4: Selected rail row count badge meets 7.0:1 WCAG AAA contrast on C.sel", function()
    local h, _, s = boot_measured()
    local C = h.ns.UI.kit.C
    local app = h.ns.app
    app.state.records = {{kind = "incident", item = "Item 1", at = start + 1}}
    s.db.orders = {v = 1, opt_in = true, binding_id = binding, queue = {}, snapshot = {
        available = {
            {order_id = "o1", recipe_name = "Flask 1", state = "open", quantity = 1},
            {order_id = "o2", recipe_name = "Flask 2", state = "open", quantity = 1},
        },
    }}

    local function srgb_lum(rgb)
        local function chan(c) return c <= 0.04045 and (c / 12.92) or (((c + 0.055) / 1.055) ^ 2.4) end
        return 0.2126 * chan(rgb[1]) + 0.7152 * chan(rgb[2]) + 0.0722 * chan(rgb[3])
    end
    local function contrast_ratio(fg, bg)
        local l1, l2 = srgb_lum(fg), srgb_lum(bg)
        if l1 < l2 then l1, l2 = l2, l1 end
        return (l1 + 0.05) / (l2 + 0.05)
    end

    app.open_route("loot")
    app.open_route("orders")
    local orders_mark = app.view.rail_marks_ui.orders
    assert(orders_mark.badge:IsShown(), "Orders badge is visible when selected")
    local cr_orders = contrast_ratio(orders_mark.text.color, C.sel)
    assert(cr_orders >= 7.0, string.format("Selected Orders badge contrast %.2f:1 < 7.0:1 AAA", cr_orders))

    app.open_route("records")
    local drops_mark = app.view.rail_marks_ui.loot
    assert(drops_mark.badge:IsShown(), "Drops records badge is visible when selected")
    local cr_drops = contrast_ratio(drops_mark.text.color, C.sel)
    assert(cr_drops >= 7.0, string.format("Selected Drops records badge contrast %.2f:1 < 7.0:1 AAA", cr_drops))
end)

check("Round 1 S1: Catalog Thunderfury and 12-letter winner fit at 1.07x live width without clipping or overlap", function()
    local h, _, s = boot_measured()
    s.ledger.prized_catalog = {{item_id = 19019, name = "Thunderfury, Blessed Blade of the Windseeker"}}
    s.drops[19019] = {count = 1, at = 1, winner = "Bartholomewx"}
    open_folded(h, "Catalog")
    local tf_row = s.desk.slots[2]
    local lore_live = tf_row.right_fs:GetUnboundedStringWidth() * 1.07
    assert(tf_row.right_fs.w >= lore_live, string.format(
        "Catalog lore box (%.1f) clips '%s' at 1.07x live width (%.1f)", tf_row.right_fs.w, tf_row.right_fs.text, lore_live))
    assert(tf_row.title.point[4] + tf_row.title.w <= tf_row.right_fs.point[4] - 8, "Catalog title and lore keep >= 8u gap")

    -- Exact QuartermasterSans TTF widths at 1.0x (mock) and 1.07x (live).
    local orig_tuw, orig_luw = tf_row.title.GetUnboundedStringWidth, tf_row.right_fs.GetUnboundedStringWidth
    local plain_title, live_title = 242.0, 242.0 * 1.07
    local plain_lore = (#tf_row.right_fs.text <= 38) and 187.1 or 241.6
    local live_lore = plain_lore * 1.07
    tf_row.title.GetUnboundedStringWidth = function() return plain_title end
    tf_row.right_fs.GetUnboundedStringWidth = function() return plain_lore end
    s.desk.render()
    assert(tf_row.title.w >= live_title, string.format("1.0x-measured Thunderfury box (%.1f) clips at 1.07x live (%.1f)", tf_row.title.w, live_title))
    assert(tf_row.right_fs.w >= live_lore, string.format("1.0x-measured lore box (%.1f) clips at 1.07x live (%.1f)", tf_row.right_fs.w, live_lore))
    assert(tf_row.title.point[4] + tf_row.title.w <= tf_row.right_fs.point[4] - 8, "1.0x-measured gap >= 8u")

    tf_row.title.GetUnboundedStringWidth = function() return live_title end
    tf_row.right_fs.GetUnboundedStringWidth = function() return live_lore end
    s.desk.render()
    tf_row.title.GetUnboundedStringWidth, tf_row.right_fs.GetUnboundedStringWidth = orig_tuw, orig_luw
    assert(tf_row.title.w >= live_title, string.format("1.07x-live Thunderfury box (%.1f) clips at 1.07x live (%.1f)", tf_row.title.w, live_title))
    assert(tf_row.right_fs.w >= live_lore, string.format("1.07x-live lore box (%.1f) clips at 1.07x live (%.1f)", tf_row.right_fs.w, live_lore))
    assert(tf_row.title.point[4] + tf_row.title.w <= tf_row.right_fs.point[4] - 8, "1.07x-live gap >= 8u")
end)

check("Round 1 S2: Events Updated footer aligns with Work Orders at y = 580", function()
    local h, api, s = boot_measured(function(a)
        a.TigerQuartermasterCalendar = {
            schema = 1, seq = 1795651400000, generated_at = a.time() - 120,
            revision = "k1-0000000000000000000000000000000000000000000000000000000000000001",
            covers_from = "2026-11-01", covers_to = "2027-01-25",
            viewer = {can_create = {"raid"}, can_manage = true},
            events = {{
                id = "abcdef0123456789", title = "Molten Core", kind = "raid", status = "published",
                day = "2026-11-24", local_date = "2026-11-24", local_time = "18:00",
                time_zone = "America/Chicago", starts_at = start + 3600, ends_at = start + 10800,
                signup_closes_at = start + 1800, capacity = 40, version = 1,
                options = {{id = "dps", label = "DPS", allowed = true, capacity = 25, confirmed_count = 1, waiting_count = 0, confirmed = {"Oak"}, waiting = {}}},
            }},
        }
    end)
    local UI = h.ns.UI
    local app = h.ns.app
    app.open_route("calendar", "list")
    local cal_y = UI.PAGE.TOP - app.view.calendar_panel.fresh.point[5]
    s.db.orders = {v = 1, opt_in = true, binding_id = binding, queue = {}, snapshot = {refreshed_at = api.time() - 120, available = {}}}
    app.open_route("orders")
    local ord_y = UI.PAGE.TOP - app.view._orders_status.point[5]
    eq(cal_y, 580, "Events Updated footer sits at y = 580")
    eq(ord_y, 580, "Work Orders Updated footer sits at y = 580")
end)

check("Round 1 S3: Closeout Thunderfury row gives >= 260u item width with zero overlap", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    app.state.night_awards = {{
        slot_key = "tf1", winner = "Bartholomewx",
        name = "Thunderfury, Blessed Blade of the Windseeker", item_id = 19019, quality = 5, status = "give_to",
    }}
    app.state.delivered_slots = {}
    api.C_Container = {
        GetContainerNumSlots = function(b) return b == 0 and 1 or 0 end,
        GetContainerItemInfo = function() return {itemID = 19019, stackCount = 1} end,
    }
    open_folded(h, "Closeout")
    local close_row
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.title == "Thunderfury, Blessed Blade of the Windseeker" then
            close_row = sl; break
        end
    end
    assert(close_row, "Closeout Thunderfury row rendered")
    assert(close_row.title.w >= 260, "Closeout Thunderfury width >= 260u for 1.07x live width, got " .. tostring(close_row.title.w))
    local close_title_right = close_row.title.point[4] + close_row.title.w
    local close_tag_left = close_row.tag.point[4]
    local close_give_left = close_row.btn2.button.point[4]
    local close_reassign_left = close_row.btn1.button.point[4]
    assert(close_title_right <= close_tag_left - 4, "Closeout item title clears bag status tag")
    assert(close_tag_left + close_row.tag.w <= close_give_left - 4, "Closeout bag tag clears Give button")
    assert(close_give_left + close_row.btn2.button.width <= close_reassign_left - 4, "Closeout Give clears Reassign button")
    assert(close_row.tag.w >= 80, "Closeout bag tag fits 'Not in your bags' at 1.07x live width (79.8u)")
    assert(close_row.btn2.label.w >= 26, "Closeout Give fits label at 1.07x live width (24.9u)")
    assert(close_row.btn1.label.w >= 52, "Closeout Reassign fits label at 1.07x live width (50.4u)")
end)

check("Round 1 Autopsy: nil source does not drop spell, target, or extra fields", function()
    local h, api, s = boot_measured()
    api.TigerQuartermasterRecapData = {schema = 1, pulls = {{
        boss = "Sulfuron Harbinger", result = "wipe", started_at = start,
        causal_chain = {
            {t = 1000, kind = "cc_break", spell = "Polymorph"},
            {t = 2000, kind = "death", target = "Oak", extra = "overkill 400"},
        },
    }}}
    open_folded(h, "Autopsy")
    local beat_details = {}
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.kind == "beat" then
            beat_details[#beat_details + 1] = sl.body.text
        end
    end
    eq(#beat_details, 2, "Autopsy renders both beats")
    contains(beat_details[1], "Polymorph", "Autopsy keeps spell when source is nil")
    contains(beat_details[2], "Oak", "Autopsy keeps target when source is nil")
    contains(beat_details[2], "overkill 400", "Autopsy keeps extra when source is nil")
end)

check("Round 1 Astra M1: Folded pages opened in combat render after combat and fall back on in-combat rank loss", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local protected_violations = 0
    local orig_invite = api.InviteUnit
    api.InviteUnit = function(...)
        if api.mock.in_combat then protected_violations = protected_violations + 1 end
        return orig_invite(...)
    end
    local orig_subgroup = api.SetRaidSubgroup
    api.SetRaidSubgroup = function(...)
        if api.mock.in_combat then protected_violations = protected_violations + 1 end
        return orig_subgroup(...)
    end
    s.ledger.prized_catalog = {{item_id = 19019, name = "Thunderfury, Blessed Blade of the Windseeker"}}
    app.state.night_awards = {{slot_key = "c1", winner = "Birch", name = "Band of Accuria", item_id = 42, status = "give_to"}}
    app.state.delivered_slots = {}

    api.mock.in_combat = true
    h:fire("PLAYER_REGEN_DISABLED")
    assert(app.open_route("loot", "catalog"), "Catalog opens during combat")
    assert(s.desk.empty_card.frame:IsShown(), "Catalog shows roster wait card during combat")
    eq(protected_violations, 0, "no protected calls opening Catalog in combat")
    api.mock.in_combat = false
    h:fire("PLAYER_REGEN_ENABLED")
    assert(not s.desk.empty_card.frame:IsShown(), "Catalog wait card hides after combat ends")
    assert(s.desk.slots[2].frame:IsShown() and s.desk.slots[2].title.text == "Thunderfury, Blessed Blade of the Windseeker",
        "Catalog renders real items after PLAYER_REGEN_ENABLED")

    api.mock.in_combat = true
    h:fire("PLAYER_REGEN_DISABLED")
    assert(app.open_route("groups", "bench"), "Bench opens during combat for officer")
    assert(s.desk.empty_card.frame:IsShown(), "Bench shows roster wait card during combat")
    api.mock.in_combat = false
    h:fire("PLAYER_REGEN_ENABLED")
    assert(not s.desk.empty_card.frame:IsShown(), "Bench wait card hides after combat ends")
    assert(#s.desk.rows > 0, "Bench renders real content after PLAYER_REGEN_ENABLED")

    api.mock.in_combat = true
    h:fire("PLAYER_REGEN_DISABLED")
    assert(app.open_route("loot", "closeout"), "Closeout opens during combat")
    local orig_roster = api.GetGuildRosterInfo
    api.GetGuildRosterInfo = function(i)
        local n, g, _, lvl, c1, c2, c3, c4, on, c5, cl = orig_roster(i)
        return n, g, 2, lvl, c1, c2, c3, c4, on, c5, cl
    end
    api.mock.roster[1].rank = 0
    h.ns.ClientAdapter.invalidate_roster(api)
    h:fire("GUILD_RANKS_UPDATE")
    eq(protected_violations, 0, "zero protected calls on in-combat rank loss")
    api.mock.in_combat = false
    h:fire("PLAYER_REGEN_ENABLED")
    eq(app.view.active_page, "loot", "Closeout rank loss in combat stays on Loot")
    eq(app.view.sub, nil, "Closeout falls back to Tonight after leaving combat")
    assert(not app.view.rail_marks_ui.loot.badge:IsShown(), "Officer Loot badge hides after leaving combat")

    api.GetGuildRosterInfo = orig_roster
    api.mock.roster[1].rank = 2
    h.ns.ClientAdapter.invalidate_roster(api)
    h:fire("GUILD_RANKS_UPDATE")
    api.mock.in_combat = true
    h:fire("PLAYER_REGEN_DISABLED")
    assert(app.open_route("groups", "bench"), "Bench opens during combat before rank loss")
    api.GetGuildRosterInfo = function(i)
        local n, g, _, lvl, c1, c2, c3, c4, on, c5, cl = orig_roster(i)
        return n, g, 2, lvl, c1, c2, c3, c4, on, c5, cl
    end
    api.mock.roster[1].rank = 0
    h.ns.ClientAdapter.invalidate_roster(api)
    h:fire("GUILD_RANKS_UPDATE")
    api.mock.in_combat = false
    h:fire("PLAYER_REGEN_ENABLED")
    eq(app.view.sub, nil, "Bench falls back out of officer sub after leaving combat")
    eq(protected_violations, 0, "zero protected calls across entire combat lifecycle")
end)

check("Round 1 Astra M2: /qm practice from any folded page restores visible host panel without empty hub", function()
    local h = boot_measured()
    local app = h.ns.app
    local cases = {
        {"checks", "summons", "checks_panel"},
        {"groups", "bench", "groups_panel"},
        {"strategy", "duties", "strategy_panel"},
        {"recap", "autopsy", "recap_panel"},
    }
    for _, c in ipairs(cases) do
        assert(app.open_route(c[1], c[2]), "open folded " .. c[2])
        assert(app.view.sub_panel and app.view.sub_panel:IsShown(), c[2] .. " folded panel is shown")
        h:command("practice")
        eq(app.view.sub, nil, "/qm practice clears sub from " .. c[2])
        assert(not app.view.sub_panel:IsShown(), "/qm practice hides sub_panel from " .. c[2])
        local host_panel = app.view[c[3]]
        assert(host_panel and host_panel:IsShown(), "/qm practice restores visible " .. c[3] .. " (no empty hub)")
        h:command("practice off")
    end
end)

check("Round 1 Astra M3: Demoting guild officer on native Loot and Groups immediately hides officer tabs and Loot badge", function()
    local h, api = boot_measured()
    local app = h.ns.app
    api.mock.roster[1].rank = 0
    h.ns.ClientAdapter.invalidate_roster(api)
    app.state.night_awards = {{slot_key = "c1", winner = "Birch", name = "Band of Accuria", item_id = 42, status = "give_to"}}
    app.state.delivered_slots = {}

    local function strip_has(label)
        for _, tb in ipairs(app.view.strip.buttons) do
            if tb.button:IsShown() and tb.label.text == label then return true end
        end
        return false
    end
    local orig_roster = api.GetGuildRosterInfo
    local function set_oak_guild_rank(rank)
        api.GetGuildRosterInfo = function(i)
            local n, g, r, lvl, c1, c2, c3, c4, on, c5, cl = orig_roster(i)
            return n, g, i == 1 and rank or r, lvl, c1, c2, c3, c4, on, c5, cl
        end
    end

    app.open_route("loot")
    eq(app.view.sub, nil)
    assert(strip_has("Closeout"), "Closeout tab visible on native Loot for guild officer")
    assert(app.view.rail_marks_ui.loot.badge:IsShown(), "Loot officer badge visible before demotion")

    set_oak_guild_rank(2)
    h:fire("GUILD_RANKS_UPDATE")
    assert(h.ns.Store.is_confirmed_guild_roster(app.crafts.roster, app.crafts.key), "guild roster stays confirmed after demotion")
    assert(not strip_has("Closeout"), "Closeout tab disappears immediately on native Loot after demotion")
    assert(not app.view.rail_marks_ui.loot.badge:IsShown(), "Loot officer badge disappears immediately on native Loot after demotion")

    set_oak_guild_rank(1)
    h:fire("GUILD_RANKS_UPDATE")
    assert(h.ns.Store.is_confirmed_guild_roster(app.crafts.roster, app.crafts.key), "guild roster stays confirmed after promotion")
    app.open_route("groups")
    eq(app.view.sub, nil)
    assert(strip_has("Bench"), "Bench tab visible on native Groups for guild officer")
    assert(app.view.rail_marks_ui.loot.badge:IsShown(), "Loot officer badge visible on native Groups before demotion")

    set_oak_guild_rank(2)
    h:fire("GUILD_RANKS_UPDATE")
    assert(h.ns.Store.is_confirmed_guild_roster(app.crafts.roster, app.crafts.key), "guild roster stays confirmed after Groups demotion")
    assert(not strip_has("Bench"), "Bench tab disappears immediately on native Groups after demotion")
    assert(not app.view.rail_marks_ui.loot.badge:IsShown(), "Loot officer badge disappears immediately on native Groups after demotion")
end)

check("Round 1 Astra L4: Leaving Work Orders New order clears order_recipe_browse so Bank tab appears on Professions and /qm market opens Overview", function()
    local h = boot_measured()
    local app = h.ns.app
    local function strip_has(label)
        for _, tb in ipairs(app.view.strip.buttons) do
            if tb.button:IsShown() and tb.label.text == label then return true end
        end
        return false
    end

    app.open_route("loot")
    app.handle_action("open_orders")
    app.handle_action("orders_browse_recipes")
    assert(app.view.order_recipe_browse == true, "New order sets order_recipe_browse")
    assert(not strip_has("Bank"), "New order recipe picker hides Bank tab")

    app.handle_action("open_loot")
    assert(not app.view.order_recipe_browse, "Leaving New order to Loot clears order_recipe_browse")
    h:command("stock")
    eq(app.view.sub, "Bank")
    assert(strip_has("Bank") and not strip_has("Market"), "/qm stock shows Professions Bank tab without retired Market tab")

    app.handle_action("open_orders")
    app.handle_action("orders_browse_recipes")
    h:command("market")
    eq(app.view.active_page, "overview")
    eq(app.view.sub, "Market")
    assert(not app.view.order_recipe_browse, "/qm market clears order_recipe_browse")
    assert(strip_has("Market") and strip_has("Me"), "/qm market shows Overview unified strip with Market tab")
end)

check("Round 2 Opus N1: Loot Tonight clears Open claim window button with and without standing row", function()
    local h, api = boot_measured()
    local UI = h.ns.UI
    local app = h.ns.app
    app.state.mode = "raider"
    app.state.role = "following"
    app.state.night_awards = {}
    for i = 1, 8 do
        app.state.night_awards[i] = {
            slot_key = "s" .. i, winner = "Birch", name = "Band of Accuria " .. i,
            item_id = 42, quality = 4, ledger = "ordinary", status = "delivered",
        }
    end
    app.state.delivered_slots = {}
    app.state.raider_window = {
        status = "open", hidden = true, batch_id = "b1", closes_at = api.time() + 25,
        all_items = {{slot_key = "s9", item_id = 42, name = "Band of Accuria", quality = 4}},
        visible_items = {{slot_key = "s9", item_id = 42, name = "Band of Accuria", quality = 4}},
        choices = {},
    }

    local function find_reopen_btn()
        for _, f in ipairs(api.frames) do
            if f.parent == app.view.empty_panel and f.kind == "Button" then
                for _, fs in ipairs(f.fonts or {}) do
                    if fs.text == "Open claim window" then return f end
                end
            end
        end
    end
    local function rect_in_empty(f)
        local p = assert(f.point, "widget has anchor point")
        local w, ht = f.width or 0, f.height or 0
        if p[1] == "TOPLEFT" then
            local x = p[4] or 0
            local y = -(p[5] or 0)
            return x, y, x + w, y + ht
        elseif p[1] == "TOPRIGHT" then
            local rel = p[2]
            local rx = (rel == app.view.empty_panel) and UI.PAGE.W or select(1, rect_in_empty(rel))
            local ry = (rel == app.view.empty_panel) and 0 or select(2, rect_in_empty(rel))
            local right = rx + (p[4] or 0)
            local top = ry - (p[5] or 0)
            return right - w, top, right, top + ht
        end
        error("unexpected anchor " .. tostring(p[1]))
    end
    local function overlaps(a1, a2, a3, a4, b1, b2, b3, b4)
        return a1 < b3 and a3 > b1 and a2 < b4 and a4 > b2
    end

    local saved_ledgers = api.TigerQuartermasterLedgerData.ledgers
    api.TigerQuartermasterLedgerData.ledgers = {}
    app.ledger_raw = nil
    app.open_route("loot")
    local v = app.view
    local reopen = assert(find_reopen_btn(), "Open claim window button exists")
    assert(v.strip.frame:IsShown(), "hub.strip is shown so empty_title hides")
    assert(reopen:IsShown(), "Open claim window button is visible when claim window is hidden")
    assert(not v.idle.strip.button:IsShown(), "standing strip is hidden without standing row")
    local r1, r2, r3, r4 = rect_in_empty(reopen)
    for _, link in ipairs(v.idle.links) do
        assert(link.button:IsShown(), tostring(link.label.text) .. " link is visible")
        local l1, l2, l3, l4 = rect_in_empty(link.button)
        assert(not overlaps(r1, r2, r3, r4, l1, l2, l3, l4),
            string.format("Open claim window (%.0f..%.0f, %.0f..%.0f) overlaps %s (%.0f..%.0f, %.0f..%.0f)",
                r1, r3, r2, r4, tostring(link.label.text), l1, l3, l2, l4))
        assert(l2 - r4 >= 14, string.format(
            "Open claim window bottom (%.0f) must clear %s top (%.0f) by >= 14u without standing row",
            r4, tostring(link.label.text), l2))
    end
    eq(-(v.idle.scrollbar.track.point[5] or 0), -(v.idle.rows[1].item.point[5] or 0),
        "idle scrollbar top matches first award row without standing row")

    api.TigerQuartermasterLedgerData.ledgers = saved_ledgers
    app.ledger_raw = nil
    app.open_route("loot")
    assert(reopen:IsShown(), "Open claim window button stays visible with standing row")
    assert(v.idle.strip.button:IsShown(), "standing strip is visible with standing row")
    r1, r2, r3, r4 = rect_in_empty(reopen)
    local s1, s2, s3, s4 = rect_in_empty(v.idle.strip.button)
    assert(not overlaps(r1, r2, r3, r4, s1, s2, s3, s4),
        string.format("Open claim window (%.0f..%.0f, %.0f..%.0f) overlaps standing strip (%.0f..%.0f, %.0f..%.0f)",
            r1, r3, r2, r4, s1, s3, s2, s4))
    for _, link in ipairs(v.idle.links) do
        assert(link.button:IsShown(), tostring(link.label.text) .. " link is visible with standing row")
        local l1, l2, l3, l4 = rect_in_empty(link.button)
        assert(not overlaps(r1, r2, r3, r4, l1, l2, l3, l4),
            "Open claim window must not overlap " .. tostring(link.label.text) .. " with standing row")
        assert(not overlaps(s1, s2, s3, s4, l1, l2, l3, l4),
            "standing strip must not overlap " .. tostring(link.label.text))
        assert(l2 - r4 >= 14, string.format(
            "Open claim window bottom (%.0f) clears %s top (%.0f) by >= 14u with standing row",
            r4, tostring(link.label.text), l2))
    end
    eq(-(v.idle.scrollbar.track.point[5] or 0), -(v.idle.rows[1].item.point[5] or 0),
        "idle scrollbar top matches first award row with standing row")
end)

check("Round 2 Astra M3: Officer promotion/demotion via scheduled roster refresh and standalone RAID_ROSTER_UPDATE updates Loot and Groups", function()
    local h, api = boot_measured()
    local app = h.ns.app
    local orig_roster = api.GetGuildRosterInfo
    local oak_guild_rank = 1
    api.GetGuildRosterInfo = function(i)
        local n, g, r, lvl, c1, c2, c3, c4, on, c5, cl = orig_roster(i)
        return n, g, i == 1 and oak_guild_rank or r, lvl, c1, c2, c3, c4, on, c5, cl
    end
    app.state.night_awards = {{slot_key = "c1", winner = "Birch", name = "Band of Accuria", item_id = 42, status = "give_to"}}
    app.state.delivered_slots = {}

    local function strip_has(label)
        for _, tb in ipairs(app.view.strip.buttons) do
            if tb.button:IsShown() and tb.label.text == label then return true end
        end
        return false
    end

    for _, case in ipairs({{"loot", "Closeout"}, {"groups", "Bench"}}) do
        api.mock.roster[1].rank = 0
        oak_guild_rank = 2
        h.ns.ClientAdapter.invalidate_roster(api)
        h:fire("GUILD_RANKS_UPDATE")
        app.open_route(case[1])
        eq(app.view.sub, nil)
        assert(h.ns.Store.is_confirmed_guild_roster(app.crafts.roster, app.crafts.key), "confirmed non-officer roster on " .. case[1])
        assert(not strip_has(case[2]), case[2] .. " hidden for regular member on " .. case[1])
        assert(not app.view.rail_marks_ui.loot.badge:IsShown(), "Loot badge hidden for regular member on " .. case[1])

        oak_guild_rank = 1
        h:fire("GUILD_ROSTER_UPDATE")
        h:tick(31)
        h:fire("BAG_UPDATE_DELAYED")
        h:tick(1)
        h:fire("GUILD_RANKS_UPDATE")
        assert(h.ns.Store.is_confirmed_guild_roster(app.crafts.roster, app.crafts.key), "confirmed officer roster after promotion on " .. case[1])
        assert(strip_has(case[2]), case[2] .. " appears on " .. case[1] .. " after promotion sequence")
        assert(app.view.rail_marks_ui.loot.badge:IsShown(), "Loot badge appears on " .. case[1] .. " after promotion sequence")
    end

    for _, case in ipairs({{"loot", "Closeout"}, {"groups", "Bench"}}) do
        api.mock.roster[1].rank = 0
        oak_guild_rank = 1
        h.ns.ClientAdapter.invalidate_roster(api)
        h:fire("GUILD_RANKS_UPDATE")
        app.open_route(case[1])
        assert(strip_has(case[2]), case[2] .. " shown before scheduled-refresh demotion on " .. case[1])
        assert(app.view.rail_marks_ui.loot.badge:IsShown(), "Loot badge shown before scheduled-refresh demotion on " .. case[1])

        oak_guild_rank = 2
        h:fire("GUILD_ROSTER_UPDATE")
        h:tick(31)
        assert(h.ns.Store.is_confirmed_guild_roster(app.crafts.roster, app.crafts.key), "confirmed roster after scheduled-refresh demotion on " .. case[1])
        assert(not strip_has(case[2]), case[2] .. " disappears after scheduled roster refresh demotion on " .. case[1])
        assert(not app.view.rail_marks_ui.loot.badge:IsShown(), "Loot badge disappears after scheduled roster refresh demotion on " .. case[1])
    end

    oak_guild_rank = 2
    api.mock.roster[1].rank = 0
    h.ns.ClientAdapter.invalidate_roster(api)
    h:fire("GUILD_RANKS_UPDATE")
    for _, case in ipairs({{"loot", "Closeout"}, {"groups", "Bench"}}) do
        app.open_route(case[1])
        assert(not strip_has(case[2]), case[2] .. " hidden before RAID_ROSTER_UPDATE promotion on " .. case[1])
        assert(not app.view.rail_marks_ui.loot.badge:IsShown(), "Loot badge hidden before RAID_ROSTER_UPDATE promotion on " .. case[1])

        api.mock.roster[1].rank = 2
        h:fire("RAID_ROSTER_UPDATE")
        assert(strip_has(case[2]), case[2] .. " appears on standalone RAID_ROSTER_UPDATE raid-lead promotion on " .. case[1])
        assert(app.view.rail_marks_ui.loot.badge:IsShown(), "Loot badge appears on standalone RAID_ROSTER_UPDATE raid-lead promotion on " .. case[1])

        api.mock.roster[1].rank = 0
        h:fire("RAID_ROSTER_UPDATE")
        assert(not strip_has(case[2]), case[2] .. " disappears on standalone RAID_ROSTER_UPDATE raid-lead demotion on " .. case[1])
        assert(not app.view.rail_marks_ui.loot.badge:IsShown(), "Loot badge disappears on standalone RAID_ROSTER_UPDATE raid-lead demotion on " .. case[1])
    end
end)

check("Round 2 Astra Low: Short 1-item Loot collection and decision screens do not scroll into empty space", function()
    local h, api = boot_measured()
    local UI = h.ns.UI
    local app = h.ns.app
    local loot_scroll_h = UI.PAGE.TOP + UI.PAGE.BOX_END - UI.PAGE.TITLED

    api.mock.loot = {{
        slot = 1, item_id = 42, name = "Band of Accuria",
        link = "|cffa335ee|Hitem:42::::::::60:::::::|h[Band of Accuria]|h|r",
        quality = 4, icon = 133345, guid = "Creature-0-1:1",
    }}
    h:fire("LOOT_OPENED")
    app.handle_action("open_loot")
    local v = app.view
    assert(v.collect_panel and v.collect_panel:IsShown(), "1-item Loot collection screen is visible")
    local collect_scroll = v.collect_panel.parent
    eq(collect_scroll.height, loot_scroll_h + 2, "collection scroll viewport keeps 1u top/bottom border inset")
    assert(v.collect_panel.height <= collect_scroll.height, string.format(
        "1-item collection panel height (%d) exceeds viewport (%d), creating %du empty scroll",
        v.collect_panel.height, collect_scroll.height, v.collect_panel.height - collect_scroll.height))

    local summary = h.ns.Store.claim_window_summary(app.state, api.time())
    local sk = assert(summary and summary.items and summary.items[1] and summary.items[1].slot_key,
        "1-item claim window has slot_key")
    app.handle_action("lm_claim", sk, "main")
    h:tick(31)
    assert(v.loot_panel and v.loot_panel:IsShown(), "1-item Loot decision screen is visible")
    local loot_scroll = v.loot_panel.parent
    eq(loot_scroll.height, loot_scroll_h + 2, "decision scroll viewport keeps 1u top/bottom border inset")
    assert(v.loot_panel.height <= loot_scroll.height, string.format(
        "1-item decision panel height (%d) exceeds viewport (%d), creating %du empty scroll",
        v.loot_panel.height, loot_scroll.height, v.loot_panel.height - loot_scroll.height))
end)

check("Round 3 Astra perf: Unchanged RAID_ROSTER_UPDATE causes zero renders, UI ops, and protected combat calls", function()
    local ui_ops, renders, raid_scans, protected_violations = 0, 0, 0, 0
    local counting = false
    local wrapped = setmetatable({}, {__mode = "k"})
    local function wrap_fs(fs)
        if not fs or wrapped[fs] then return fs end
        wrapped[fs] = true
        for _, method in ipairs({"SetText", "SetPoint", "Show", "Hide"}) do
            local orig = fs[method]
            if type(orig) == "function" then
                fs[method] = function(...)
                    if counting then ui_ops = ui_ops + 1 end
                    return orig(...)
                end
            end
        end
        return fs
    end
    local function wrap_frame(fr)
        if not fr or wrapped[fr] then return fr end
        wrapped[fr] = true
        for _, method in ipairs({"Show", "Hide", "SetPoint", "SetText"}) do
            local orig = fr[method]
            if type(orig) == "function" then
                fr[method] = function(...)
                    if counting then ui_ops = ui_ops + 1 end
                    return orig(...)
                end
            end
        end
        for _, fs in ipairs(fr.fonts or {}) do wrap_fs(fs) end
        local orig_cfs = fr.CreateFontString
        if type(orig_cfs) == "function" then
            fr.CreateFontString = function(...)
                return wrap_fs(orig_cfs(...))
            end
        end
        return fr
    end

    local h, api = boot_measured()
    local app = h.ns.app
    local orig_guild_roster = api.GetGuildRosterInfo
    local oak_guild_rank = 1
    api.GetGuildRosterInfo = function(i)
        local n, g, r, lvl, c1, c2, c3, c4, on, c5, cl = orig_guild_roster(i)
        return n, g, i == 1 and oak_guild_rank or r, lvl, c1, c2, c3, c4, on, c5, cl
    end
    local orig_raid_info = api.GetRaidRosterInfo
    api.GetRaidRosterInfo = function(...)
        if counting then raid_scans = raid_scans + 1 end
        return orig_raid_info(...)
    end
    for _, name in ipairs({"InviteUnit", "SetRaidSubgroup", "SendChatMessage", "ReloadUI"}) do
        local orig = api[name]
        api[name] = function(...)
            if api.mock.in_combat then protected_violations = protected_violations + 1 end
            if type(orig) == "function" then return orig(...) end
        end
    end
    for _, fr in ipairs(api.frames) do wrap_frame(fr) end
    local orig_create = api.CreateFrame
    api.CreateFrame = function(...) return wrap_frame(orig_create(...)) end

    app.state.night_awards = {{slot_key = "c1", winner = "Birch", name = "Band of Accuria", item_id = 42, status = "give_to"}}
    app.state.delivered_slots = {}

    local function strip_has(label)
        for _, tb in ipairs(app.view.strip.buttons) do
            if tb.button:IsShown() and tb.label.text == label then return true end
        end
        return false
    end

    app.open_route("groups")
    local orig_render = app.view.render
    app.view.render = function(...)
        if counting then renders = renders + 1 end
        return orig_render(...)
    end
    assert(strip_has("Bench"), "Bench tab shown on Groups for guild officer")
    ui_ops, renders, raid_scans = 0, 0, 0
    counting = true
    for _ = 1, 20 do h:fire("RAID_ROSTER_UPDATE") end
    counting = false
    eq(renders, 0, "20 unchanged RAID_ROSTER_UPDATE events on Groups cause 0 full renders")
    eq(ui_ops, 0, "20 unchanged RAID_ROSTER_UPDATE events on Groups cause 0 UI operations")
    eq(raid_scans, 0, "20 unchanged RAID_ROSTER_UPDATE events for guild officer avoid raid roster scans")

    local leader = false
    api.UnitIsGroupLeader = function() return leader end
    oak_guild_rank = 2
    api.mock.roster[1].rank = 0
    h.ns.ClientAdapter.invalidate_roster(api)
    h:fire("GUILD_RANKS_UPDATE")
    app.open_route("groups")
    assert(not strip_has("Bench"), "Bench hidden for non-officer member on Groups")
    assert(not app.view.rail_marks_ui.loot.badge:IsShown(), "Loot badge hidden for non-officer member")

    ui_ops, renders, raid_scans = 0, 0, 0
    counting = true
    for _ = 1, 20 do h:fire("RAID_ROSTER_UPDATE") end
    counting = false
    eq(renders, 0, "20 unchanged RAID_ROSTER_UPDATE events for non-officer cause 0 full renders")
    eq(ui_ops, 0, "20 unchanged RAID_ROSTER_UPDATE events for non-officer cause 0 UI operations")
    eq(raid_scans, 0, "20 unchanged RAID_ROSTER_UPDATE events use UnitIsGroupLeader without scanning GetRaidRosterInfo")

    leader = true
    api.mock.roster[1].rank = 2
    ui_ops, renders, raid_scans = 0, 0, 0
    counting = true
    h:fire("RAID_ROSTER_UPDATE")
    counting = false
    eq(renders, 1, "standalone RAID_ROSTER_UPDATE raid-lead promotion renders once")
    assert(ui_ops > 0, "standalone RAID_ROSTER_UPDATE raid-lead promotion updates visible UI")
    assert(strip_has("Bench"), "Bench appears on standalone RAID_ROSTER_UPDATE promotion")
    assert(app.view.rail_marks_ui.loot.badge:IsShown(), "Loot badge appears on standalone RAID_ROSTER_UPDATE promotion")

    ui_ops, renders, raid_scans = 0, 0, 0
    counting = true
    for _ = 1, 20 do h:fire("RAID_ROSTER_UPDATE") end
    counting = false
    eq(renders, 0, "20 unchanged RAID_ROSTER_UPDATE events while promoted raid lead cause 0 full renders")
    eq(ui_ops, 0, "20 unchanged RAID_ROSTER_UPDATE events while promoted raid lead cause 0 UI operations")
    eq(raid_scans, 0, "20 unchanged RAID_ROSTER_UPDATE events while promoted raid lead avoid GetRaidRosterInfo scans")

    leader = false
    api.mock.roster[1].rank = 0
    ui_ops, renders, raid_scans = 0, 0, 0
    counting = true
    h:fire("RAID_ROSTER_UPDATE")
    counting = false
    eq(renders, 1, "standalone RAID_ROSTER_UPDATE raid-lead demotion renders once")
    assert(ui_ops > 0, "standalone RAID_ROSTER_UPDATE raid-lead demotion updates visible UI")
    assert(not strip_has("Bench"), "Bench disappears on standalone RAID_ROSTER_UPDATE demotion")
    assert(not app.view.rail_marks_ui.loot.badge:IsShown(), "Loot badge disappears on standalone RAID_ROSTER_UPDATE demotion")

    api.mock.in_combat = true
    h:fire("PLAYER_REGEN_DISABLED")
    ui_ops, renders, raid_scans, protected_violations = 0, 0, 0, 0
    counting = true
    for _ = 1, 20 do h:fire("RAID_ROSTER_UPDATE") end
    leader = true
    api.mock.roster[1].rank = 2
    h:fire("RAID_ROSTER_UPDATE")
    counting = false
    eq(protected_violations, 0, "zero protected calls during combat RAID_ROSTER_UPDATE")
    eq(renders, 0, "zero renders during combat RAID_ROSTER_UPDATE")
    eq(ui_ops, 0, "zero UI operations during combat RAID_ROSTER_UPDATE")
    eq(raid_scans, 0, "zero raid roster scans during combat RAID_ROSTER_UPDATE")

    api.mock.in_combat = false
    h:fire("PLAYER_REGEN_ENABLED")
    eq(protected_violations, 0, "zero protected violations across combat exit")
    assert(strip_has("Bench"), "deferred raid-lead promotion applies on PLAYER_REGEN_ENABLED")
    assert(app.view.rail_marks_ui.loot.badge:IsShown(), "deferred Loot badge applies on PLAYER_REGEN_ENABLED")
end)

check("Round 4 Astra #1: Queued work order skips unchanged RAID_ROSTER_UPDATE renders and still refreshes on send condition change", function()
    local ui_ops, renders, protected_violations = 0, 0, 0
    local counting = false
    local wrapped = setmetatable({}, {__mode = "k"})
    local function wrap_fs(fs)
        if not fs or wrapped[fs] then return fs end
        wrapped[fs] = true
        for _, method in ipairs({"SetText", "SetPoint", "Show", "Hide"}) do
            local orig = fs[method]
            if type(orig) == "function" then
                fs[method] = function(...)
                    if counting then ui_ops = ui_ops + 1 end
                    return orig(...)
                end
            end
        end
        return fs
    end
    local function wrap_frame(fr)
        if not fr or wrapped[fr] then return fr end
        wrapped[fr] = true
        for _, method in ipairs({"Show", "Hide", "SetPoint", "SetText", "Enable", "Disable"}) do
            local orig = fr[method]
            if type(orig) == "function" then
                fr[method] = function(...)
                    if counting then ui_ops = ui_ops + 1 end
                    return orig(...)
                end
            end
        end
        for _, fs in ipairs(fr.fonts or {}) do wrap_fs(fs) end
        local orig_cfs = fr.CreateFontString
        if type(orig_cfs) == "function" then
            fr.CreateFontString = function(...)
                return wrap_fs(orig_cfs(...))
            end
        end
        return fr
    end

    local h, api = boot_measured()
    local app = h.ns.app
    for _, name in ipairs({"InviteUnit", "SetRaidSubgroup", "SendChatMessage", "ReloadUI"}) do
        local orig = api[name]
        api[name] = function(...)
            if api.mock.in_combat then protected_violations = protected_violations + 1 end
            if type(orig) == "function" then return orig(...) end
        end
    end
    for _, fr in ipairs(api.frames) do wrap_frame(fr) end
    local orig_create = api.CreateFrame
    api.CreateFrame = function(...) return wrap_frame(orig_create(...)) end

    app.open_route("groups")
    app.handle_action("open_orders")
    app.handle_action("orders_queue", {op = "claim", order_id = "wo_" .. string.rep("1", 32)})
    app.open_route("groups")
    local orig_render = app.view.render
    app.view.render = function(...)
        if counting then renders = renders + 1 end
        return orig_render(...)
    end

    eq(app.orders_reload_pending, true, "work order queued with reload pending")
    local send = assert(app.send_button, "floating send prompt created")
    assert(send.button:IsShown() and not send.button:IsEnabled(), "send prompt disabled while in raid")
    assert(send.label.text:find("Leave the raid to send (1 to send)", 1, true), "send prompt shows raid block reason")

    ui_ops, renders = 0, 0
    counting = true
    for _ = 1, 5 do h:fire("RAID_ROSTER_UPDATE") end
    counting = false
    eq(renders, 0, "5 unchanged out-of-combat RAID_ROSTER_UPDATE events with queued order cause 0 full renders")
    eq(ui_ops, 0, "5 unchanged out-of-combat RAID_ROSTER_UPDATE events with queued order cause 0 UI ops")

    api.mock.in_combat = true
    h:fire("PLAYER_REGEN_DISABLED")
    ui_ops, renders, protected_violations = 0, 0, 0
    counting = true
    for _ = 1, 5 do h:fire("RAID_ROSTER_UPDATE") end
    counting = false
    eq(renders, 0, "5 unchanged combat RAID_ROSTER_UPDATE events with queued order cause 0 full renders")
    eq(ui_ops, 0, "5 unchanged combat RAID_ROSTER_UPDATE events with queued order cause 0 UI ops")
    eq(protected_violations, 0, "0 protected calls during combat RAID_ROSTER_UPDATE with queued order")

    api.mock.in_combat = false
    h:fire("PLAYER_REGEN_ENABLED")
    assert(not send.button:IsEnabled(), "send prompt stays disabled while still in raid after combat")

    api.mock.in_raid = false
    ui_ops, renders = 0, 0
    counting = true
    h:fire("RAID_ROSTER_UPDATE")
    counting = false
    eq(renders, 1, "leaving raid with queued order refreshes once on RAID_ROSTER_UPDATE")
    assert(ui_ops > 0, "leaving raid updates floating send prompt UI")
    assert(send.button:IsEnabled(), "send prompt enables when raid ends")
    assert(send.label.text:find("Reload and send (1 to send)", 1, true), "send prompt updates label to Reload and send")

    ui_ops, renders = 0, 0
    counting = true
    for _ = 1, 5 do h:fire("RAID_ROSTER_UPDATE") end
    counting = false
    eq(renders, 0, "5 unchanged ready-to-send RAID_ROSTER_UPDATE events cause 0 full renders")
    eq(ui_ops, 0, "5 unchanged ready-to-send RAID_ROSTER_UPDATE events cause 0 UI ops")

    api.mock.in_combat = true
    h:fire("PLAYER_REGEN_DISABLED")
    assert(not send.button:IsEnabled(), "entering combat disables send prompt")
    assert(send.label.text:find("Wait for combat to end (1 to send)", 1, true), "entering combat updates send prompt label")

    ui_ops, renders, protected_violations = 0, 0, 0
    counting = true
    for _ = 1, 5 do h:fire("RAID_ROSTER_UPDATE") end
    counting = false
    eq(renders, 0, "5 combat RAID_ROSTER_UPDATE events out of raid cause 0 full renders")
    eq(ui_ops, 0, "5 combat RAID_ROSTER_UPDATE events out of raid cause 0 UI ops")
    eq(protected_violations, 0, "0 protected calls during combat RAID_ROSTER_UPDATE out of raid")

    api.mock.in_combat = false
    h:fire("PLAYER_REGEN_ENABLED")
    assert(send.button:IsEnabled(), "leaving combat re-enables send prompt")
    assert(send.label.text:find("Reload and send (1 to send)", 1, true), "leaving combat restores Reload and send label")
end)

check("Round 4 Astra #2: Cross-realm same-name raid leader does not grant local player officer tabs when UnitIsGroupLeader is restricted", function()
    local h, api, ops = boot_measured(function(a)
        a.GetNormalizedRealmName = function() return "HomeRealm" end
        a.GetRealmName = function() return "Home Realm" end
    end)
    local Client = h.ns.ClientAdapter
    local app = h.ns.app
    local orig_guild_roster = api.GetGuildRosterInfo
    api.GetGuildRosterInfo = function(i)
        local n, g, r, lvl, c1, c2, c3, c4, on, c5, cl = orig_guild_roster(i)
        return n, g, i == 1 and 2 or r, lvl, c1, c2, c3, c4, on, c5, cl
    end
    app.state.night_awards = {{slot_key = "c1", winner = "Birch", name = "Band of Accuria", item_id = 42, status = "give_to"}}
    app.state.delivered_slots = {}

    local function strip_has(label)
        for _, tb in ipairs(app.view.strip.buttons) do
            if tb.button:IsShown() and tb.label.text == label then return true end
        end
        return false
    end

    api.UnitIsGroupLeader = nil
    api.mock.roster = {
        {name = "Oak-OtherRealm", class = "WARRIOR", rank = 2, online = true, zone = "Cave"},
        {name = "Oak", class = "WARLOCK", rank = 0, online = true, zone = "Cave"},
    }
    Client.invalidate_roster(api)
    h:fire("GUILD_RANKS_UPDATE")
    h:fire("RAID_ROSTER_UPDATE")

    eq(Client.is_raid_leader(api), false, "cross-realm same-name rank 2 does not match local player when UnitIsGroupLeader is nil")
    eq(ops:is_officer(), false, "Ops:is_officer stays false when only cross-realm same-name player is raid leader")
    assert(ops:roster(), "Ops:roster succeeds with cross-realm same-name raid leader")
    eq(ops.officer, false, "Ops:roster keeps officer false when only cross-realm same-name player is raid leader")
    eq(Client.can_view_groups(api, true), false, "can_view_groups stays false for local rank 0 when cross-realm namesake is rank 2")

    app.open_route("groups")
    assert(not strip_has("Bench"), "Bench officer tab hidden when cross-realm namesake is raid leader")
    assert(not app.view.rail_marks_ui.loot.badge:IsShown(), "Loot officer badge hidden when cross-realm namesake is raid leader")
    app.open_route("loot")
    assert(not strip_has("Closeout"), "Closeout officer tab hidden when cross-realm namesake is raid leader")

    api.issecretvalue = function(v) return v == "secret_leader" end
    api.UnitIsGroupLeader = function() return "secret_leader" end
    h:fire("RAID_ROSTER_UPDATE")
    eq(Client.is_raid_leader(api), false, "cross-realm same-name rank 2 does not match when UnitIsGroupLeader is restricted")
    eq(ops:is_officer(), false, "Ops:is_officer stays false when UnitIsGroupLeader is restricted")
    app.open_route("groups")
    assert(not strip_has("Bench"), "Bench officer tab stays hidden when UnitIsGroupLeader is restricted")

    api.mock.roster = {
        {name = "Oak-OtherRealm", class = "WARRIOR", rank = 0, online = true, zone = "Cave"},
        {name = "Oak", class = "WARLOCK", rank = 2, online = true, zone = "Cave"},
    }
    Client.invalidate_roster(api)
    h:fire("RAID_ROSTER_UPDATE")
    eq(Client.is_raid_leader(api), true, "bare local player name at rank 2 matches even after cross-realm namesake at rank 0")
    eq(ops:is_officer(), true, "Ops:is_officer returns true when bare local player is rank 2")
    assert(strip_has("Bench"), "Bench officer tab appears when local player is raid leader")

    api.mock.roster = {
        {name = "Oak-OtherRealm", class = "WARRIOR", rank = 0, online = true, zone = "Cave"},
        {name = "Oak-HomeRealm", class = "WARLOCK", rank = 2, online = true, zone = "Cave"},
    }
    Client.invalidate_roster(api)
    h:fire("RAID_ROSTER_UPDATE")
    eq(Client.is_raid_leader(api), true, "local player name with matching HomeRealm suffix at rank 2 returns true")
    eq(ops:is_officer(), true, "Ops:is_officer returns true for local player with HomeRealm suffix at rank 2")

    api.GetNormalizedRealmName = nil
    api.GetRealmName = function() return "Home Realm" end
    eq(Client.is_raid_leader(api), true, "normalized GetRealmName fallback matches Oak-HomeRealm")
    api.mock.roster = {
        {name = "Oak-OtherRealm", class = "WARRIOR", rank = 2, online = true, zone = "Cave"},
        {name = "Oak", class = "WARLOCK", rank = 0, online = true, zone = "Cave"},
    }
    eq(Client.is_raid_leader(api), false, "normalized GetRealmName fallback still rejects Oak-OtherRealm")
end)

check("Part A Astra: cross-realm same-name ML or RL never sets self_is_lm", function()
    local h, api = boot_measured(function(a)
        a.GetNormalizedRealmName = function() return "HomeRealm" end
        a.GetRealmName = function() return "Home Realm" end
    end)
    local Client = h.ns.ClientAdapter

    local function read_info(roster, leader_fn, loot_method)
        api.UnitIsGroupLeader = leader_fn
        api.mock.loot_method = loot_method or "master"
        api.mock.master_raid_id = nil
        api.mock.roster = roster
        Client.invalidate_roster(api)
        local ok, _, info = Client.read_roster(api)
        assert(ok and info, "read_roster succeeds")
        return info
    end

    api.issecretvalue = function(v) return v == "secret_leader" end
    for _, mode in ipairs({"nil", "secret"}) do
        local leader_fn = mode == "secret" and function() return "secret_leader" end or nil
        -- Cross-realm ML in both roster orders.
        local info1 = read_info({
            {name = "Oak-OtherRealm", class = "WARRIOR", rank = 0, online = true, is_ml = true, zone = "Cave"},
            {name = "Oak", class = "WARLOCK", rank = 0, online = true, is_ml = false, zone = "Cave"},
        }, leader_fn, "master")
        eq(info1.self_is_lm, false, "cross-realm ML first must not set self_is_lm")

        local info2 = read_info({
            {name = "Oak", class = "WARLOCK", rank = 0, online = true, is_ml = false, zone = "Cave"},
            {name = "Oak-OtherRealm", class = "WARRIOR", rank = 0, online = true, is_ml = true, zone = "Cave"},
        }, leader_fn, "master")
        eq(info2.self_is_lm, false, "cross-realm ML second must not set self_is_lm")

        -- Cross-realm RL fallback (no ML) in both roster orders.
        local info3 = read_info({
            {name = "Oak-OtherRealm", class = "WARRIOR", rank = 2, online = true, is_ml = false, zone = "Cave"},
            {name = "Oak", class = "WARLOCK", rank = 0, online = true, is_ml = false, zone = "Cave"},
        }, leader_fn, "group")
        eq(info3.self_is_lm, false, "cross-realm RL first must not set self_is_lm")

        local info4 = read_info({
            {name = "Oak", class = "WARLOCK", rank = 0, online = true, is_ml = false, zone = "Cave"},
            {name = "Oak-OtherRealm", class = "WARRIOR", rank = 2, online = true, is_ml = false, zone = "Cave"},
        }, leader_fn, "group")
        eq(info4.self_is_lm, false, "cross-realm RL second must not set self_is_lm")

        -- Local player bare name and HomeRealm suffix set self_is_lm true for both ML and RL fallback.
        local info5 = read_info({
            {name = "Oak-OtherRealm", class = "WARRIOR", rank = 0, online = true, is_ml = false, zone = "Cave"},
            {name = "Oak", class = "WARLOCK", rank = 0, online = true, is_ml = true, zone = "Cave"},
        }, leader_fn, "master")
        eq(info5.self_is_lm, true, "bare local ML sets self_is_lm")

        local info6 = read_info({
            {name = "Oak-OtherRealm", class = "WARRIOR", rank = 0, online = true, is_ml = false, zone = "Cave"},
            {name = "Oak-HomeRealm", class = "WARLOCK", rank = 0, online = true, is_ml = true, zone = "Cave"},
        }, leader_fn, "master")
        eq(info6.self_is_lm, true, "HomeRealm local ML sets self_is_lm")

        local info7 = read_info({
            {name = "Oak-OtherRealm", class = "WARRIOR", rank = 0, online = true, is_ml = false, zone = "Cave"},
            {name = "Oak-HomeRealm", class = "WARLOCK", rank = 2, online = true, is_ml = false, zone = "Cave"},
        }, leader_fn, "group")
        eq(info7.self_is_lm, true, "HomeRealm local RL fallback sets self_is_lm")
    end
end)

check("Astra R1 #1: cross-realm same-name ML or RL never grants deciding role or loot_master mode on GROUP_ROSTER_UPDATE + LOOT_OPENED", function()
    local function run_case(roster, loot_method, leader_fn, want_deciding, label)
        local h, api = boot_measured(function(a)
            a.GetNormalizedRealmName = function() return "HomeRealm" end
            a.GetRealmName = function() return "Home Realm" end
            a.UnitIsGroupLeader = leader_fn
            a.issecretvalue = function(v) return v == "secret_leader" end
            a.mock.in_raid = true
            a.mock.loot_method = loot_method
            a.mock.master_raid_id = nil
            a.mock.roster = roster
        end)
        local app = h.ns.app
        h.ns.ClientAdapter.invalidate_roster(api)
        h:fire("GROUP_ROSTER_UPDATE")
        if want_deciding then
            eq(app.state.role, "deciding", label .. " GROUP_ROSTER_UPDATE role")
            eq(app.state.mode, "loot_master", label .. " GROUP_ROSTER_UPDATE mode")
        else
            assert(app.state.role ~= "deciding", label .. " GROUP_ROSTER_UPDATE must not set role=deciding")
            assert(app.state.mode ~= "loot_master", label .. " GROUP_ROSTER_UPDATE must not set mode=loot_master")
        end
        api.mock.loot = {{
            slot = 1, item_id = 42, name = "Band of Accuria",
            link = "|cffa335ee|Hitem:42::::::::60:::::::|h[Band of Accuria]|h|r",
            quality = 4, icon = 133345, guid = "Creature-0-1:1",
        }}
        h:fire("LOOT_OPENED")
        if want_deciding then
            eq(app.state.role, "deciding", label .. " LOOT_OPENED role")
            eq(app.state.mode, "loot_master", label .. " LOOT_OPENED mode")
            assert(app.state.claim_window ~= nil, label .. " local LM opens claim window")
        else
            assert(app.state.role ~= "deciding", label .. " LOOT_OPENED must not set role=deciding")
            assert(app.state.mode ~= "loot_master", label .. " LOOT_OPENED must not set mode=loot_master")
            eq(app.state.claim_window, nil, label .. " cross-realm ML/RL must not open claim window")
        end
    end

    for _, mode in ipairs({"nil", "secret"}) do
        local leader_fn = mode == "secret" and function() return "secret_leader" end or nil
        run_case({
            {name = "Oak-OtherRealm", class = "WARRIOR", rank = 0, online = true, is_ml = true, zone = "Cave"},
            {name = "Oak", class = "WARLOCK", rank = 0, online = true, is_ml = false, zone = "Cave"},
        }, "master", leader_fn, false, "remote ML first (" .. mode .. ")")
        run_case({
            {name = "Oak", class = "WARLOCK", rank = 0, online = true, is_ml = false, zone = "Cave"},
            {name = "Oak-OtherRealm", class = "WARRIOR", rank = 0, online = true, is_ml = true, zone = "Cave"},
        }, "master", leader_fn, false, "remote ML second (" .. mode .. ")")
        run_case({
            {name = "Oak-OtherRealm", class = "WARRIOR", rank = 2, online = true, is_ml = false, zone = "Cave"},
            {name = "Oak", class = "WARLOCK", rank = 0, online = true, is_ml = false, zone = "Cave"},
        }, "group", leader_fn, false, "remote RL first (" .. mode .. ")")
        run_case({
            {name = "Oak", class = "WARLOCK", rank = 0, online = true, is_ml = false, zone = "Cave"},
            {name = "Oak-OtherRealm", class = "WARRIOR", rank = 2, online = true, is_ml = false, zone = "Cave"},
        }, "group", leader_fn, false, "remote RL second (" .. mode .. ")")
        run_case({
            {name = "Oak-OtherRealm", class = "WARRIOR", rank = 0, online = true, is_ml = false, zone = "Cave"},
            {name = "Oak-HomeRealm", class = "WARLOCK", rank = 0, online = true, is_ml = true, zone = "Cave"},
        }, "master", leader_fn, true, "local HomeRealm ML (" .. mode .. ")")
        run_case({
            {name = "Oak-OtherRealm", class = "WARRIOR", rank = 0, online = true, is_ml = false, zone = "Cave"},
            {name = "Oak-HomeRealm", class = "WARLOCK", rank = 2, online = true, is_ml = false, zone = "Cave"},
        }, "group", leader_fn, true, "local HomeRealm RL (" .. mode .. ")")
    end
end)

check("Opus #1: /qm news opens in DIALOG strata raised above the open hub while loot claims still block it", function()
    local h, api = boot_measured()
    local app = h.ns.app
    app.handle_action("open_loot")
    local hub = assert(app.view and app.view.frame, "hub frame open")
    assert(hub:IsShown(), "hub is visible")

    api.front = nil
    app.command("news")
    local news = assert(app.news_popup, "news popup created")
    assert(news:is_shown(), "news popup opens on /qm news")
    eq(news.frame:GetFrameStrata(), "DIALOG", "news popup uses DIALOG strata like hub")
    assert(news.frame:GetFrameLevel() > hub:GetFrameLevel() + 12,
        string.format("news popup level (%d) must sit above hub header level (%d)",
            news.frame:GetFrameLevel(), hub:GetFrameLevel() + 12))
    eq(api.front, news.frame, "news popup calls Raise() above hub")

    -- Open loot claims still block /qm news.
    app.loot_open = true
    app.command("news")
    assert(not news:is_shown(), "open loot claims still hide/block /qm news")
end)

check("Opus #2: Bank pager pins search/header, counts only data rows, and advances by full page", function()
    local h, api, s = boot_measured()
    local reagents = {}
    for i = 1, 50 do
        reagents[i] = {item_id = 5000 + i, count = i}
    end
    api.GetItemInfo = function(id)
        local n = string.format("Reagent %02d", (tonumber(id) or 5000) - 5000)
        return n, "|Hitem:" .. tostring(id) .. "|h[" .. n .. "]|h", 1, 60, 60, "Trade Goods", "", 1, "", 134400
    end
    api.TigerQuartermasterGuildBankData = {banks = {{character = "Banker", reagents = reagents}}}
    open_folded(h, "Bank")

    assert(s.desk.slots[1].search and s.desk.slots[1].search:IsShown(), "Bank page 1 shows search box in slot 1")
    eq(s.desk.slots[2].row.meta.kind, "section", "Bank page 1 shows column header in slot 2")
    eq(s.desk.status.text, "1 to 14 of 50", "Bank total excludes search and header rows")
    assert(not s.desk.prev_btn.button:IsEnabled(), "prev disabled on page 1")
    assert(s.desk.next_btn.button:IsEnabled(), "next enabled on page 1")

    -- Advance one page: full page of 14 data rows, search and header stay pinned.
    s.desk.next_btn.button.scripts.OnClick(s.desk.next_btn.button)
    eq(s.desk.status.text, "15 to 28 of 50", "next advances by one full page of data rows")
    assert(s.desk.slots[1].search and s.desk.slots[1].search:IsShown(), "search box stays visible on page 2")
    eq(s.desk.slots[2].row.meta.kind, "section", "column header stays visible on page 2")
    eq(s.desk.slots[3].row.title, "Reagent 15", "page 2 starts at item 15")

    -- Advance to last page and step cleanly back.
    s.desk.next_btn.button.scripts.OnClick(s.desk.next_btn.button)
    eq(s.desk.status.text, "29 to 42 of 50", "page 3 shows 29 to 42 of 50")
    s.desk.next_btn.button.scripts.OnClick(s.desk.next_btn.button)
    eq(s.desk.status.text, "43 to 50 of 50", "page 4 shows final 8 items")
    assert(not s.desk.next_btn.button:IsEnabled(), "next disabled on last page")
    s.desk.prev_btn.button.scripts.OnClick(s.desk.prev_btn.button)
    eq(s.desk.status.text, "29 to 42 of 50", "prev from short last page returns to full page 3")
end)

check("Astra R1 #2: shrinking Bank stock clamps offset to a valid page start and shows all available items", function()
    local h, api, s = boot_measured()
    local function make_reagents(n)
        local list = {}
        for i = 1, n do list[i] = {item_id = 5000 + i, count = i} end
        return list
    end
    api.GetItemInfo = function(id)
        local n = string.format("Reagent %02d", (tonumber(id) or 5000) - 5000)
        return n, "|Hitem:" .. tostring(id) .. "|h[" .. n .. "]|h", 1, 60, 60, "Trade Goods", "", 1, "", 134400
    end
    api.TigerQuartermasterGuildBankData = {banks = {{character = "Banker", reagents = make_reagents(50)}}}
    open_folded(h, "Bank")
    -- Advance to page 4 (43 to 50 of 50).
    for _ = 1, 3 do s.desk.next_btn.button.scripts.OnClick(s.desk.next_btn.button) end
    eq(s.desk.status.text, "43 to 50 of 50", "reached page 4 with 50 items")

    -- Shrink stock to 10 items and refresh: must clamp to page 1 start (offset 0) and display all 10 items (1 to 10 of 10).
    api.TigerQuartermasterGuildBankData = {banks = {{character = "Banker", reagents = make_reagents(10)}}}
    s.desk.render()
    eq(s.desk.offset, 0, "shrinking 50 -> 10 clamps offset to 0")
    eq(s.desk.shown_data, 10, "shrinking 50 -> 10 displays all 10 items")
    eq(s.desk.slots[3].row.title, "Reagent 01", "first displayed item is Reagent 01")
    eq(s.desk.slots[12].row.title, "Reagent 10", "tenth displayed item is Reagent 10")
    assert(not s.desk.prev_btn.button:IsShown() and not s.desk.next_btn.button:IsShown(), "pager hides on single page of 10")
    eq(s.desk.status.text, "", "status does not show stale 10 to 10 of 10 range")

    -- Shrink from page 4 (50 items) to 20 items: must clamp to page 2 start (offset 14) and show 15 to 20 of 20.
    api.TigerQuartermasterGuildBankData = {banks = {{character = "Banker", reagents = make_reagents(50)}}}
    open_folded(h, "Bank")
    for _ = 1, 3 do s.desk.next_btn.button.scripts.OnClick(s.desk.next_btn.button) end
    eq(s.desk.status.text, "43 to 50 of 50", "re-reached page 4 with 50 items")
    api.TigerQuartermasterGuildBankData = {banks = {{character = "Banker", reagents = make_reagents(20)}}}
    s.desk.render()
    eq(s.desk.offset, 14, "shrinking 50 -> 20 clamps offset to page 2 start (14)")
    eq(s.desk.shown_data, 6, "shrinking 50 -> 20 displays all 6 items on page 2")
    eq(s.desk.status.text, "15 to 20 of 20", "shrinking 50 -> 20 shows 15 to 20 of 20")
    eq(s.desk.slots[3].row.title, "Reagent 15", "page 2 starts at Reagent 15")
end)

check("Opus #3: Recap pull list rows clear the scrollbar track on the right", function()
    local h, api = boot_measured()
    local app = h.ns.app
    local pulls = {}
    for i = 1, 20 do
        pulls[i] = {id = i, number = i, boss = "Sulfuron Harbinger", clock = "20:00", date = "2026-12-29",
            date_label = "Tue Dec 29", result = "wipe", duration = 90, boss_pct = 25, deaths = {}, bres = {}}
    end
    api.TigerQuartermasterDB.ui.recap = {pulls = pulls, next = 21}
    app.handle_action("open_recap")
    app.raid_tools:render_recap()
    local panel = app.view.recap_panel
    local list_frame
    for _, f in ipairs(api.frames) do
        if f.parent == panel and f.kind == "Frame" and f.width == 156 then list_frame = f; break end
    end
    assert(list_frame, "Recap pull list frame found")
    local track
    for _, c in ipairs(list_frame.children or {}) do
        if c.kind == "Frame" and c.width == 4 and c.point and c.point[1] == "TOPRIGHT" then track = c; break end
    end
    assert(track and track:IsShown(), "Recap scrollbar track shown for 20 pulls")
    local track_left = list_frame.width + (track.point[4] or 0) - track.width
    local checked = 0
    for _, c in ipairs(list_frame.children or {}) do
        if c.kind == "Button" and c.height == 40 and c:IsShown() then
            checked = checked + 1
            local row_right = (c.point[4] or 0) + c.width
            assert(row_right < track_left,
                string.format("Recap row right (%d) must stay left of scrollbar (%d)", row_right, track_left))
            for _, fs in ipairs(c.fonts or {}) do
                assert((fs.point[4] or 0) + (fs.w or 0) <= c.width,
                    string.format("Recap row text (%d + %d) fits inside row width (%d)", fs.point[4] or 0, fs.w or 0, c.width))
            end
        end
    end
    assert(checked >= 5, "checked visible Recap pull rows")
end)

check("Opus #4: Autopsy empty state says No wipe report yet even when Recap has pulls", function()
    local h, api, s = boot_measured()
    api.TigerQuartermasterDB.ui.recap = {pulls = {{id = 1, number = 1, boss = "Lucifron", clock = "20:00", result = "wipe", duration = 60, log_on = true, deaths = {}, bres = {}}}, next = 2}
    api.TigerQuartermasterRecapData = nil
    open_folded(h, "Autopsy")
    assert(s.desk.empty_card.frame:IsShown(), "Autopsy shows empty state when no synced wipe report exists")
    eq(s.desk.empty_card.title.text, "No wipe report yet", "Autopsy empty title explains missing wipe report")
    assert(s.desk.empty_card.body.text:lower():find("guild data update", 1, true), "Autopsy empty body mentions guild data update")
    assert(not s.desk.empty_card.body.text:lower():find("companion", 1, true), "Autopsy empty body avoids companion jargon")
end)

check("Opus #5 & #8: Events list keeps full start time without truncation and stale Reload has clean clearance and alignment", function()
    local now = 1798588800
    local start_ts = now + 7200
    local h, api = boot_measured(function(a)
        a.mock.now = now
        a.time = function() return now end
        a.date = function(fmt, ts) return os.date("!" .. fmt, ts) end
        a.TigerQuartermasterCalendar = {
            schema = 1,
            seq = now * 1000,
            generated_at = now - 3600,
            revision = "k1-0000000000000000000000000000000000000000000000000000000000000001",
            covers_from = "2026-12-01",
            covers_to = "2027-01-31",
            viewer = {can_create = {"raid"}, can_manage = true},
            events = {
                {
                    id = "1111111111111111", kind = "raid", title = "Molten Core Optional", optional = true,
                    status = "published", starts_at = start_ts, ends_at = start_ts + 7200,
                    signup_closes_at = start_ts - 1800,
                    day = "2026-12-30", local_date = "2026-12-30", local_time = "21:00",
                    time_zone = "America/Chicago", capacity = 40, version = 1,
                    mine = {status = "waiting", option = "dps"},
                    options = {{id = "dps", label = "DPS", allowed = true, confirmed_count = 10, waiting_count = 1, capacity = 25, confirmed = {}, waiting = {"Oak"}}},
                },
                {
                    id = "2222222222222222", kind = "general", title = "Guild Meeting", optional = false,
                    status = "published", starts_at = start_ts + 86400, ends_at = start_ts + 90000,
                    signup_closes_at = start_ts + 84600,
                    day = "2026-12-31", local_date = "2026-12-31", local_time = "21:00",
                    time_zone = "America/Chicago", capacity = 40, version = 1,
                    mine = {status = "confirmed", option = "going"},
                    options = {{id = "going", label = "Going", allowed = true, confirmed_count = 12, waiting_count = 0, capacity = 40, confirmed = {"Oak"}, waiting = {}}},
                },
            },
        }
    end)
    local app = h.ns.app
    local UI = h.ns.UI
    app.open_route("calendar", "list")
    local cp = assert(app.view and app.view.calendar_panel, "calendar panel built")
    local row1 = cp.rows[1]
    assert(row1.button:IsShown(), "first calendar row shown")
    assert(not row1.kind.text:find("(optional)", 1, true), "narrow list row omits (optional)")
    assert(row1.meta.text:find(":%d%d"), "list row includes full clock time: " .. tostring(row1.meta.text))
    assert(not row1.meta.text:find("%.%.%."), "list row start time never ellipsizes")
    local kind_w = row1.kind:GetUnboundedStringWidth() * 1.07
    local meta_w = row1.meta:GetUnboundedStringWidth() * 1.07
    local ans_w = row1.answer:GetUnboundedStringWidth() * 1.07
    assert(8 + kind_w + 6 + meta_w + 4 + ans_w + 8 <= row1.button.width,
        string.format("Events row line 2 fits at 1.07x: %.1f > %d (%s / %s / %s)",
            8 + kind_w + 6 + meta_w + 4 + ans_w + 8, row1.button.width, row1.kind.text, row1.meta.text, row1.answer.text))
    assert(cp.meta.text:find("Optional run: free roll, no attendance.", 1, true), "detail view keeps optional note")

    -- Opus #8: stale Reload button clearance >= 10u from hub bottom and freshness centered on button.
    assert(cp.reload.button:IsShown(), "stale calendar shows Reload button")
    local reload_top_in_panel = -(cp.reload.button.point[5] or 0)
    local reload_bot_in_hub = UI.PAGE.TOP + reload_top_in_panel + cp.reload.button.height
    local bottom_clearance = UI.BASE_HEIGHT - reload_bot_in_hub
    assert(bottom_clearance >= 10, "Events Reload button bottom clearance >= 10u, got " .. tostring(bottom_clearance))
    local list_bottom_in_panel = -(cp.list.point[5] or 0) + cp.list.height
    eq(list_bottom_in_panel, UI.PAGE.BOX_END - 8, "Events list ends 8u higher when Reload button shows")
    local detail_bottom_in_panel = -(cp.detail.point[5] or 0) + cp.detail.height
    eq(detail_bottom_in_panel, UI.PAGE.BOX_END - 8, "Events detail ends 8u higher when Reload button shows")
    assert(cp.fresh.point and cp.fresh.point[1] == "RIGHT" and cp.fresh.point[3] == "LEFT",
        "freshness text anchors vertically centered (RIGHT->LEFT) beside reload row")
    eq(cp.fresh.point[5] or 0, 0, "freshness vertical center offset <= 1u from button center")
end)

check("Opus #6: Settings borders keep positive thickness >= 1u with pixel-grid snap and stay inside ScrollFrame clip bounds at 1.3x scale", function()
    local orig_phys = _G.GetPhysicalScreenSize
    _G.GetPhysicalScreenSize = function() return 2560, 1440 end
    local ok, err = pcall(function()
        local h, api = boot_measured(function(a)
            local orig_cf = a.CreateFrame
            a.CreateFrame = function(...)
                local fr = orig_cf(...)
                fr.GetEffectiveScale = function() return 1.3 end
                local orig_ct = fr.CreateTexture
                if orig_ct then
                    fr.CreateTexture = function(self, ...)
                        local t = orig_ct(self, ...)
                        function t:SetSnapToPixelGrid(v) self.snap_grid = v end
                        function t:SetTexelSnappingBias(v) self.snap_bias = v end
                        return t
                    end
                end
                return fr
            end
        end)
        local app = h.ns.app
        app.open_route("loot")
        app.handle_action("open_settings")
        local sp = assert(app.view and app.view.settings and app.view.settings.panel, "settings panel built")
        local scroll
        for _, c in ipairs(sp.children or {}) do
            if c.kind == "ScrollFrame" then scroll = c; break end
        end
        assert(scroll and scroll.children and scroll.children[1], "Settings ScrollFrame exists")
        local content = scroll.children[1]
        local scroll_left = scroll.point[4] or 0
        local br = scroll.points and scroll.points.BOTTOMRIGHT
        assert(br, "Settings ScrollFrame has BOTTOMRIGHT point")
        local clip_right_in_panel = h.ns.UI.PAGE.W + 16 + (br[4] or 0)

        local function check_four_edges(frame, label)
            local edges = {}
            for _, t in ipairs(frame.textures or {}) do
                if t.layer == "BORDER" and t.point then
                    local thick = t.w or t.h or 0
                    assert(thick >= 1, label .. " border thickness >= 1u at 1.3x/1440p, got " .. tostring(thick))
                    eq(t.snap_grid, true, label .. " edge calls SetSnapToPixelGrid(true)")
                    eq(t.snap_bias, 0, label .. " edge calls SetTexelSnappingBias(0)")
                    edges[#edges + 1] = t
                end
            end
            assert(#edges >= 4, label .. " has all 4 border edges, got " .. #edges)
        end

        local function find_by_label(root, text)
            local found
            local function walk(f)
                if found then return end
                for _, fs in ipairs(f.fonts or {}) do
                    if fs.text == text then found = f; return end
                end
                for _, c in ipairs(f.children or {}) do walk(c) end
            end
            walk(root)
            return found
        end

        -- Windows & HUD tab: check Move frames, right-side HUD appearance card, Strategy window card, and slider trench/readout borders.
        app.handle_action("settings_tab", "windows")
        local move_btn = assert(find_by_label(sp, "Move frames"), "Move frames button found in Settings")
        check_four_edges(move_btn, "Move frames")

        local appear_card = assert(find_by_label(sp, "HUD appearance"), "HUD appearance card found")
        check_four_edges(appear_card, "HUD appearance card")
        local page_main = content.children[1]
        local page_dx = (page_main and page_main.point and page_main.point[4]) or 0
        local card_left_in_scroll = page_dx + (appear_card.point[4] or 0)
        local card_right_in_panel = scroll_left + card_left_in_scroll + appear_card.width
        assert(card_left_in_scroll >= 1, "left/top cards inset from scroll clip left edge")
        assert(card_right_in_panel <= clip_right_in_panel - 1,
            string.format("HUD appearance card right (%d) sits strictly inside scroll clip right (%d)", card_right_in_panel, clip_right_in_panel))

        local strat_card = assert(find_by_label(sp, "Strategy window"), "Strategy window card found")
        check_four_edges(strat_card, "Strategy window card")
        local px_slider = assert(sp.sliders and sp.sliders.strategy_px, "Text size slider found")
        check_four_edges(px_slider.trench, "Text size slider trench")
        check_four_edges(px_slider.thumb, "Text size slider thumb")
        check_four_edges(px_slider.well, "Text size slider readout well")
    end)
    _G.GetPhysicalScreenSize = orig_phys
    if not ok then error(err, 0) end
end)

check("Opus #7: Page settings gear icon has Carved Stone box and no stray orange hover_line", function()
    local h, api = boot_measured()
    local app = h.ns.app
    local C = h.ns.UI.kit.tokens.color
    app.handle_action("open_recap")
    local mf = app.view.frame
    local cfg_btn
    for _, f in ipairs(api.frames) do
        if f.parent == mf and f.kind == "Button" and f.qmDestination == "Page settings" then
            cfg_btn = f; break
        end
    end
    assert(cfg_btn and cfg_btn:IsShown(), "Page settings gear button shown")
    eq(cfg_btn.width, 24, "Page settings gear button is 24u wide")
    eq(cfg_btn.height, 24, "Page settings gear button is 24u tall")
    if cfg_btn.scripts.OnEnter then cfg_btn.scripts.OnEnter(cfg_btn) end
    local border_edges = 0
    for _, t in ipairs(cfg_btn.textures or {}) do
        if t.layer == "BORDER" and t.color and t.color[1] == C.controlEdge[1] and (t.color[4] or 1) == 1 then
            border_edges = border_edges + 1
        end
        if t.layer == "HIGHLIGHT" and t.visible and t.color and (t.color[4] or 1) > 0 then
            local is_orange = math.abs(t.color[1] - C.brand[1]) < 0.01
                and math.abs(t.color[2] - C.brand[2]) < 0.01
                and math.abs(t.color[3] - C.brand[3]) < 0.01
            assert(not is_orange, "Page settings gear icon must not have any stray orange brand hover_line")
        end
    end
    eq(border_edges, 4, "Page settings gear button has 4 C.controlEdge border edges")
end)

check("Opus #9: Crafter profession button does not truncate Leatherworking 300 at 16 characters", function()
    local h, api = boot_measured()
    local app = h.ns.app
    local now = api.time()
    app.open_route("crafts")
    local crafts = assert(app.crafts, "crafts session initialized")
    crafts.own.scans[crafts.key] = {
        leatherworking = {
            rank = {character = "Oak", skill = 300, max_skill = 300, scanned_at = now - 60},
            book = {character = "Oak", scanned_at = now - 60, recipes = {{recipe_name = "Devilsaur Gauntlets", recipe_id = 19084}}},
        },
    }
    app.open_route("crafts", "crafters")
    local cp = assert(app.view.crafts_panel, "crafts panel built")
    local found = false
    for _, pill in ipairs(cp.crafter_prof_pills or {}) do
        if pill.button:IsShown() and pill.code == "leatherworking" then
            found = true
            eq(pill.label.text, "Leatherworking 300", "Leatherworking 300 not truncated at 16 chars")
        end
    end
    assert(found, "Leatherworking profession pill rendered")
end)

check("Opus Polish C1-C10: header icons, Professions alignment, Groups title, tab hover, button weights, empty top, Market ?, Closeout copy, Guide URL, History Boss column", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local UI = h.ns.UI
    local T = UI.kit.tokens

    -- C1: Page settings gear and hub close X center vertically in the 40u header (y = -8, center = 20).
    app.open_route("recap")
    local mf = app.view.frame
    local cfg_btn, close_btn
    for _, f in ipairs(api.frames) do
        if f.parent == mf and f.kind == "Button" then
            if f.qmDestination == "Page settings" then cfg_btn = f
            elseif f.width == 24 and f.height == 24 and f.point and f.point[1] == "TOPRIGHT" then close_btn = f end
        end
    end
    assert(cfg_btn and close_btn, "header gear and close buttons exist")
    eq(cfg_btn.point[5], -UI.PAGE.HEAD_ACTION_Y, "gear icon centered in 40u header at y = -8")
    eq(close_btn.point[5], -UI.PAGE.HEAD_ACTION_Y, "close X centered in 40u header at y = -8")

    -- C2: Professions Online aligns with search box (y = HEAD_ACTION_OFF = 4, hub y = 8..32) and Clear height is 24.
    app.handle_action("open_crafts")
    local cp = app.view.crafts_panel
    eq(cp.clear.button.height, 24, "Professions Clear button height matches 24u dropdowns")
    eq(cp.online_btn.button.point[5], UI.PAGE.HEAD_ACTION_OFF, "Professions Online toggle aligns with search box at y = 4")

    -- C3: Groups outside a raid (only Bench tab) displays Groups as header title.
    app.set_module("groups", false)
    app.open_route("groups")
    local header_fs
    for _, fs in ipairs(mf.fonts or {}) do
        if fs.point and fs.point[4] == UI.PAGE.X and fs.point[5] == -20 then header_fs = fs; break end
    end
    assert(header_fs, "hub header_section found")
    eq(header_fs.text, "Groups", "Groups route outside raid shows Groups title instead of Bench")
    app.set_module("groups", true)

    -- C4: Selected view tab hides grey hover underline so it never covers orange brand underline.
    local tab = UI.make_view_tab(api, mf, "Pulls", function() end)
    UI.kit.style_choice_button(tab, "segment", true)
    assert(tab.hover_under, "view tab stores hover_under")
    assert(not tab.hover_under:IsShown(), "selected view tab hides grey hover underline")
    UI.kit.style_choice_button(tab, "segment", false)
    assert(tab.hover_under:IsShown(), "unselected view tab shows grey hover underline")

    -- C5: Action buttons (My gear, Auto-log, Log out · Copy) keep bold action weight (>= 600).
    app.open_route("overview", "me")
    local my_gear_btn
    for _, card in ipairs(app.raid_tools.overview.pool.cards or {}) do
        for _, b in ipairs(card.buttons or {}) do
            if b.button:IsShown() and b.label.text == "My gear" then my_gear_btn = b end
        end
    end
    assert(my_gear_btn, "Overview My gear button visible")
    assert((my_gear_btn.label.weight or 0) >= T.type.action.weight,
        "My gear uses bold action weight, got " .. tostring(my_gear_btn.label.weight))
    api.TigerQuartermasterDB.ui.recap = {pulls = {{id = 1, number = 1, boss = "Lucifron", clock = "20:00", result = "wipe", duration = 60, log_on = false, deaths = {}, bres = {}}}, next = 2}
    app.live_state.db.ui = app.live_state.db.ui or {}
    app.live_state.db.ui.auto_combat_log = false
    app.open_route("recap")
    app.raid_tools:render_recap()
    local auto_log_btn
    for _, f in ipairs(api.frames) do
        if f.kind == "Button" and f:IsVisible() and f.fonts[1] and f.fonts[1].text == "Auto-log" then
            auto_log_btn = f; break
        end
    end
    assert(auto_log_btn, "Recap Auto-log button visible")
    assert((auto_log_btn.fonts[1].weight or 0) >= T.type.action.weight,
        "Auto-log uses bold action weight, got " .. tostring(auto_log_btn.fonts[1].weight))
    open_folded(h, "Closeout")
    local logout_btn
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.btn1.button:IsShown() and sl.btn1.label.text == "Copy /logout" then
            logout_btn = sl.btn1; break
        end
    end
    assert(logout_btn, "Closeout Copy /logout button visible")
    assert((logout_btn.label.weight or 0) >= T.type.action.weight,
        "Copy /logout uses bold action weight, got " .. tostring(logout_btn.label.weight))

    -- C6: Empty state card has no extra 24u top offset.
    eq(s.desk.empty_card.frame.point[5], 0, "empty state card sits at top y = 0")

    -- C7: Market Best price shows - (not Buy) when neither Buy nor Craft has a price.
    api.TigerQuartermasterMarketData = {
        items = {{item_id = 13458}},
        disenchant = {},
    }
    open_folded(h, "Market")
    local mkt_row
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.price then mkt_row = sl; break end
    end
    assert(mkt_row, "Market unknown-price row rendered")
    assert(mkt_row.cols[7].text ~= "Buy", "Market unknown price must not say Buy, got " .. tostring(mkt_row.cols[7].text))
    eq(mkt_row.cols[7].text, "-", "Market unknown price shows dash")

    -- C8: Closeout copy replaces flush SavedVariables.
    local close_txt = page(s, "Closeout")
    assert(not close_txt:find("flush SavedVariables", 1, true), "Closeout drops SavedVariables jargon")
    contains(close_txt, "Paste /logout in chat to upload tonight's records.")

    -- C9: Guide footer URL renders in muted grey (no orange brand color escape).
    app.handle_action("open_guide")
    local gp = app.view.guide_panel
    local footer_fs
    for _, fs in ipairs(gp.panel.fonts or {}) do
        if fs.text and fs.text:find("tigerteam.gg/loot-system", 1, true) then footer_fs = fs; break end
    end
    assert(footer_fs, "Guide footer URL exists")
    assert(not footer_fs.text:find("|cff", 1, true), "Guide footer URL has no orange color escape")
    eq(footer_fs.color[1], UI.kit.C.mut[1], "Guide footer URL painted muted grey")

    -- C10: History hides empty Boss column and gives its width to Item; keeps Boss when present.
    local base_awards = {
        {id = "a1", at = api.time() - 60, raid = "MC", boss = "", item_id = 42, item_name = "Band of Accuria", quality = 4, winner = "Oak", winner_class = "WARLOCK", kind = "ordinary", n = 1, change_dec = -1},
    }
    api.TigerQuartermasterLedgerData = {
        schema = 1, you = "m1", season = {name = "S1"},
        ledgers = {ordinary = {{name = "Oak", member_id = "m1", credit_dec = 1, turn = 1}}},
        awards = base_awards,
    }
    app.ledger = h.ns.Ledger.load(api.TigerQuartermasterLedgerData)
    app.handle_action("open_history")
    local hp = app.view.history_page
    assert(not hp.head[7]:IsShown(), "History hides Boss header when no rows have boss data")
    assert(hp.rows[1].item.w >= 260, "History widens Item column when Boss is hidden, got " .. tostring(hp.rows[1].item.w))
    base_awards[1].boss = "Lucifron"
    app.ledger = h.ns.Ledger.load(api.TigerQuartermasterLedgerData)
    app.handle_action("open_history")
    assert(hp.head[7]:IsShown(), "History shows Boss header when rows have boss data")
    eq(hp.rows[1].item.w, 136, "History restores standard Item width when Boss is shown")
end)

-- WCAG 2.1 relative luminance and contrast helpers for permanent Pass 2C and AAA guards.
local function srgb_lin(c)
    if c <= 0.04045 then return c / 12.92 end
    return ((c + 0.055) / 1.055) ^ 2.4
end
local function wcag_contrast(fg, bg)
    local l1 = 0.2126 * srgb_lin(fg[1]) + 0.7152 * srgb_lin(fg[2]) + 0.0722 * srgb_lin(fg[3])
    local l2 = 0.2126 * srgb_lin(bg[1]) + 0.7152 * srgb_lin(bg[2]) + 0.0722 * srgb_lin(bg[3])
    if l2 > l1 then l1, l2 = l2, l1 end
    return (l1 + 0.05) / (l2 + 0.05)
end
local function blend_rgb(base, over, a)
    return {base[1] * (1 - a) + over[1] * a, base[2] * (1 - a) + over[2] * a, base[3] * (1 - a) + over[3] * a}
end
local function rgb_near(actual, want, label)
    assert(actual and want, (label or "rgb") .. ": color table present")
    assert(math.abs(actual[1] - want[1]) < 0.01 and math.abs(actual[2] - want[2]) < 0.01 and math.abs(actual[3] - want[3]) < 0.01,
        string.format("%s: got (%.3f,%.3f,%.3f) want (%.3f,%.3f,%.3f)",
            label or "rgb", actual[1], actual[2], actual[3], want[1], want[2], want[3]))
end
local ttf_cache = {}
local function measure_ttf_width(font_file, text, size)
    local font = ttf_cache[font_file]
    if not font then
        local f = assert(io.open("addon/TigerQuartermaster/Media/" .. font_file, "rb"), "open " .. font_file)
        local data = f:read("*a")
        f:close()
        local function u16(o) local a, b = data:byte(o, o + 1); return a * 256 + b end
        local function u32(o) local a, b, c, d = data:byte(o, o + 3); return ((a * 256 + b) * 256 + c) * 256 + d end
        local tables = {}
        for i = 0, u16(5) - 1 do
            local off = 13 + i * 16
            tables[data:sub(off, off + 3)] = u32(off + 8) + 1
        end
        local upem = u16(tables.head + 18)
        local num_hmetrics = u16(tables.hhea + 34)
        local cmap_off = tables.cmap
        local sub_off
        for i = 0, u16(cmap_off + 2) - 1 do
            local rec = cmap_off + 4 + i * 8
            local plat = u16(rec)
            local off = cmap_off + u32(rec + 4)
            if u16(off) == 4 and (plat == 3 or plat == 0) then sub_off = off; break end
        end
        assert(sub_off, "TTF cmap format 4 table present in " .. font_file)
        local seg_count = u16(sub_off + 6) / 2
        local end_off = sub_off + 14
        local start_off = end_off + seg_count * 2 + 2
        local delta_off = start_off + seg_count * 2
        local range_off = delta_off + seg_count * 2
        local hmtx_off = tables.hmtx
        local last_adv = u16(hmtx_off + (num_hmetrics - 1) * 4)
        local function gid(cp)
            for i = 0, seg_count - 1 do
                if cp <= u16(end_off + i * 2) then
                    local sc = u16(start_off + i * 2)
                    if cp < sc then return 0 end
                    local ro = u16(range_off + i * 2)
                    local d = u16(delta_off + i * 2)
                    if ro == 0 then return (cp + d) % 65536 end
                    local g = u16(range_off + i * 2 + ro + (cp - sc) * 2)
                    return g == 0 and 0 or (g + d) % 65536
                end
            end
            return 0
        end
        font = function(str, pt)
            local plain = tostring(str or ""):gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "")
            local total, i = 0, 1
            while i <= #plain do
                local b = plain:byte(i)
                local cp = b
                if b >= 192 and b < 224 then
                    cp = (b - 192) * 64 + (plain:byte(i + 1) - 128); i = i + 2
                elseif b >= 224 and b < 240 then
                    cp = ((b - 224) * 64 + (plain:byte(i + 1) - 128)) * 64 + (plain:byte(i + 2) - 128); i = i + 3
                else
                    i = i + 1
                end
                local g = gid(cp)
                total = total + (g < num_hmetrics and u16(hmtx_off + g * 4) or last_adv)
            end
            return total * pt / upem
        end
        ttf_cache[font_file] = font
    end
    return font(text, size)
end

check("WCAG AAA: Carved Stone non-class tokens, fills, selected-row hover suppression, edit-box borders, and locked game class colors", function()
    local h, api = boot_measured()
    local app = h.ns.app
    local UI = h.ns.UI
    local C, T = UI.kit.C, UI.kit.tokens
    local hover = T.alpha.hover
    local function at_least(fg, bg, minimum, label)
        local ratio = wcag_contrast(fg, bg)
        assert(ratio >= minimum, string.format("%s is %.2f:1, below %.1f:1", label, ratio, minimum))
    end

    -- 1. General non-class UI text tokens and item qualities achieve >= 7.0:1 WCAG AAA on all flat and hover surfaces.
    local flat = {}
    for _, key in ipairs({"base", "rail", "panel", "head", "control", "lift", "sel", "ready"}) do flat[key] = C[key] end
    flat["base hover"] = blend_rgb(C.base, C.white, hover)
    flat["panel hover"] = blend_rgb(C.panel, C.white, hover)
    for name, bg in pairs(flat) do
        for _, key in ipairs({"ink", "selInk", "dim", "mut", "accent", "brandHover", "glow", "ok", "warn", "fail", "info", "uncommon", "epic"}) do
            at_least(C[key], bg, 7.0, "C." .. key .. " on " .. name)
        end
        for quality, color in pairs(T.quality) do
            at_least(color, bg, 7.0, "quality " .. quality .. " on " .. name)
        end
    end

    -- 2. Control hover, track, and dark text on primary/brand fills achieve >= 7.0:1 WCAG AAA.
    local control_hover = blend_rgb(C.control, C.white, hover)
    at_least(C.ink, control_hover, 7.0, "C.ink on control hover")
    at_least(C.dim, control_hover, 7.0, "C.dim on control hover")
    at_least(C.dim, C.track, 7.0, "C.dim on track")
    for _, key in ipairs({"brand", "brandHover", "ink", "fail"}) do
        at_least(C.dark, C[key], 7.0, "C.dark on C." .. key)
    end

    -- 3. Raid cells (30% Blizzard class tint over C.base with C.white), Cooldown bars (20%/25%), Loot timer bars (25%), warning/calendar/analysis/healing tints, passive panel (95%).
    assert(type(UI.raid_class_color) == "function", "UI.raid_class_color helper exists")
    for class, color in pairs(T.class) do
        local raid_c = assert(UI.raid_class_color(nil, class), "UI.raid_class_color fallback for " .. class)
        at_least(C.white, blend_rgb(C.base, raid_c, T.alpha.classTint), 7.0, "C.white on " .. class .. " 30% dark raid cell")
        at_least(C.ink, blend_rgb(C.panel, color, T.alpha.barReady), 7.0, "C.ink on " .. class .. " 20% cooldown bar")
    end
    at_least(C.ink, blend_rgb(C.panel, C.glow, T.alpha.barActive), 7.0, "C.ink on glow 25% active cooldown bar")
    for _, key in ipairs({"ok", "brandHover", "fail"}) do
        at_least(C.ink, blend_rgb(C.panel, C[key], T.alpha.barTimer), 7.0, "C.ink on " .. key .. " 25% loot timer bar")
    end
    at_least(C.fail, blend_rgb(C.panel, C.fail, T.alpha.tint), 7.0, "C.fail on 8% scam warning tint")
    at_least(C.mut, blend_rgb(C.panel, C.brand, T.alpha.tint), 7.0, "C.mut on 8% expanded analysis tint")
    for _, key in ipairs({"accent", "info", "epic", "mut"}) do
        local chip_bg = blend_rgb(C.panel, C[key], T.alpha.tint)
        at_least(C.ink, chip_bg, 7.0, "C.ink on " .. key .. " 8% calendar chip")
        at_least(C.dim, chip_bg, 7.0, "C.dim on " .. key .. " 8% calendar chip")
        at_least(C.mut, chip_bg, 7.0, "C.mut on " .. key .. " 8% calendar chip")
    end
    local heal_bg = blend_rgb(blend_rgb(C.panel, C.white, 0.06), C.ok, T.alpha.eff)
    at_least(C.dim, heal_bg, 7.0, "C.dim on healing row 6% + 6% eff fill")
    at_least(C.mut, blend_rgb(C.white, C.panel, T.alpha.passive), 7.0, "C.mut on 95% passive panel over white")

    -- 4. WCAG 1.4.11 >= 3.0:1 for edit-box borders, control outlines, and icons.
    for name, bg in pairs({base = C.base, rail = C.rail, panel = C.panel, control = C.control, lift = C.lift, sel = C.sel}) do
        at_least(C.controlEdge, bg, 3.0, "C.controlEdge on " .. name)
        at_least(C.edge, bg, 3.0, "C.edge on " .. name)
        at_least(C.brand, bg, 3.0, "C.brand on " .. name)
        at_least(C.mut, bg, 3.0, "C.mut icon on " .. name)
    end

    -- 5. All 9 WoW class colors remain strictly unchanged from game values.
    local locked_classes = {
        WARRIOR = "c69b6d", PALADIN = "f48cba", HUNTER = "aad372",
        ROGUE = "fff468", PRIEST = "ffffff", SHAMAN = "2f8fff",
        MAGE = "3fc7eb", WARLOCK = "8788ee", DRUID = "ff7c0a",
    }
    for cls, hex in pairs(locked_classes) do
        local col = assert(T.class[cls], "T.class." .. cls)
        local got = string.format("%02x%02x%02x", math.floor(col[1] * 255 + 0.5), math.floor(col[2] * 255 + 0.5), math.floor(col[3] * 255 + 0.5))
        eq(got, hex, "WoW class color " .. cls .. " must remain unchanged")
    end

    -- 6. Selected rows suppress HIGHLIGHT hover wash so hover never drops contrast on C.sel.
    app.handle_action("open_loot")
    app.handle_action("open_standings")
    local sp = app.view.standings_page
    assert(sp.rows[1].bg:IsShown(), "Standings own row shows C.sel background")
    assert(not sp.rows[1].hover:IsShown() or (sp.rows[1].hover.color and sp.rows[1].hover.color[4] == 0),
        "Selected/own Standings row suppresses hover wash")

    -- 7. Edit boxes use C.controlEdge (>= 3.0:1) resting borders.
    app.handle_action("open_history")
    local hp = app.view.history_page
    assert(hp.box, "History search EditBox exists")
    local saw_edge = false
    for _, t in ipairs(hp.box.textures or {}) do
        if t.layer == "BORDER" and t.color then
            saw_edge = true
            rgb_near(t.color, C.controlEdge, "History search EditBox border uses C.controlEdge")
        end
    end
    assert(saw_edge, "History search EditBox border inspected")
end)

check("Pass 2C A1-A12: WCAG AAA contrast, white Groups names on class fills, offline clarity, selected surfaces, and cooldown controls", function()
    local h, api = boot_measured()
    local app = h.ns.app
    local UI = h.ns.UI
    local Client = h.ns.ClientAdapter
    local C = UI.kit.C
    local T = UI.kit.tokens

    -- Core WCAG AAA >= 7.0:1 text contrast and >= 3:1 icon contrast proofs on actual tokens.
    assert(wcag_contrast(C.dim, C.sel) >= 7.0, string.format("C.dim on C.sel >= 7.0:1 (got %.2f)", wcag_contrast(C.dim, C.sel)))
    assert(wcag_contrast(C.mut, C.control) >= 7.0, string.format("C.mut on C.control >= 7.0:1 (got %.2f)", wcag_contrast(C.mut, C.control)))
    assert(wcag_contrast(C.mut, C.panel) >= 7.0, string.format("C.mut on C.panel >= 7.0:1 (got %.2f)", wcag_contrast(C.mut, C.panel)))
    assert(wcag_contrast(C.mut, C.well) >= 7.0, string.format("C.mut on C.well >= 7.0:1 (got %.2f)", wcag_contrast(C.mut, C.well)))
    assert(wcag_contrast(C.ink, C.sel) >= 7.0, string.format("C.ink on C.sel >= 7.0:1 (got %.2f)", wcag_contrast(C.ink, C.sel)))
    assert(wcag_contrast(C.mut, C.control) >= 3.0, "A12: C.mut icon on C.control >= 3.0:1")
    for _, cls in ipairs({"WARRIOR", "PALADIN", "HUNTER", "ROGUE", "PRIEST", "SHAMAN", "MAGE", "WARLOCK", "DRUID"}) do
        local cc = assert(UI.raid_class_color(nil, cls), "UI.raid_class_color(" .. cls .. ")")
        local bg = blend_rgb(C.base, cc, 0.30)
        local ratio = wcag_contrast(C.white, bg)
        assert(ratio >= 7.0, string.format("A1: C.white on %s 30%% dark raid cell >= 7.0:1 (got %.2f)", cls, ratio))
    end

    -- A1, A2, A3, A6: Groups online seat white C.ink (no |cff class code) + class tint, offline muted alpha 1 untinted, empty group alpha 1.
    local roster = {
        {name = "Oak", class = "SHAMAN", rank = 2, subgroup = 1, online = true, is_ml = true, zone = "MC"},
        {name = "Alder", class = "WARRIOR", rank = 0, subgroup = 1, online = false, zone = "Offline"},
        {name = "ShamOff", class = "SHAMAN", rank = 0, subgroup = 1, online = false, zone = "Offline"},
    }
    local hr = H.craft({now = start + 120, player = "Oak", player_class = "SHAMAN", in_raid = true, data = H.data(), roster = roster})
    hr.api.GetRaidRosterInfo = function(i)
        local r = roster[i]
        if not r then return nil end
        return r.name, r.rank, r.subgroup, 60, r.class, r.class, r.zone, r.online, false, nil, r.is_ml
    end
    hr:ready()
    local rapp = hr.ns.app
    rapp.handle_action("open_groups")
    local gp = rapp.raid_tools.groups
    local g1 = gp.boxes[1]
    local online_row, offline_row
    for _, r in ipairs(g1.rows) do
        if r._member and r._member.name == "Oak" then online_row = r end
        if r._member and r._member.name == "Alder" then offline_row = r end
    end
    assert(online_row and offline_row, "Groups online and offline seats rendered")
    local blizz_shaman = {0, 112 / 255, 222 / 255}
    assert(not (online_row.label.text or ""):find("|cff", 1, true), "A1: online Groups seat uses white C.white without |cff class escape: " .. tostring(online_row.label.text))
    assert((online_row.label.text or ""):find("Media\\lead", 1, true), "A1: online Groups lead seat keeps lead icon")
    rgb_near(online_row.label.color, C.white, "A1: online Groups seat label uses crisp white")
    rgb_near(online_row.bg.color, C.base, "A1: online Groups seat uses C.base dark ground")
    eq(online_row.button.alpha or 1, 1, "A1: online Groups seat alpha = 1")
    assert(online_row.tint and online_row.tint.visible and math.abs((online_row.tint.color[4] or 0) - 0.30) < 0.01, "A1: online Groups seat uses 30% class tint")
    rgb_near(online_row.tint.color, blizz_shaman, "A1: online Groups Shaman tint uses Blizzard #0070DE")
    assert(online_row.class_bar and online_row.class_bar:IsShown(), "A1: online Groups seat shows solid 3px left class_bar")
    eq(online_row.class_bar.w, 3, "A1: online Groups class_bar width is 3px")
    eq(online_row.class_bar.color[4] or 1, 1, "A1: online Groups class_bar is 100% solid")
    rgb_near(online_row.class_bar.color, blizz_shaman, "A1: online Groups Shaman class_bar uses Blizzard #0070DE")
    assert((online_row.label.point[4] or 0) >= 8, "A1: online Groups label clears 3px class_bar")
    local off_hex = assert((offline_row.label.text or ""):match("|cff(%x%x%x%x%x%x)"), "A2: offline Groups seat has explicit color escape")
    local off_rgb = {
        tonumber(off_hex:sub(1, 2), 16) / 255,
        tonumber(off_hex:sub(3, 4), 16) / 255,
        tonumber(off_hex:sub(5, 6), 16) / 255,
    }
    eq(offline_row.button.alpha or 1, 1, "A2: offline Groups seat keeps alpha = 1")
    rgb_near(offline_row.bg.color, C.control, "A2: offline Groups seat stays on C.control")
    assert(not offline_row.tint or not offline_row.tint.visible or (offline_row.tint.color[4] or 0) == 0, "A2: offline Groups seat drops class tint")
    assert(not (offline_row.class_bar and offline_row.class_bar:IsShown()), "A2: offline Groups seat hides class_bar")
    local empty_row = g1.rows[4]
    assert(empty_row and not empty_row._member and not (empty_row.class_bar and empty_row.class_bar:IsShown()), "A2: empty Groups seat hides class_bar")
    local idle_hover_a = (offline_row.hover and offline_row.hover:IsShown() and offline_row.hover.color and offline_row.hover.color[4]) or 0
    assert(idle_hover_a > 0, "A2: idle offline Groups seat keeps hover fill enabled")
    local off_idle_cr = wcag_contrast(off_rgb, offline_row.bg.color)
    local off_hover_cr = wcag_contrast(off_rgb, blend_rgb(offline_row.bg.color, C.white, idle_hover_a))
    local grp_issues = {}
    if off_idle_cr < 7.0 then grp_issues[#grp_issues + 1] = string.format("idle=%.2f:1", off_idle_cr) end
    if off_hover_cr < 7.0 then grp_issues[#grp_issues + 1] = string.format("hovered=%.2f:1", off_hover_cr) end

    offline_row.button.scripts.OnClick(offline_row.button)
    rgb_near(offline_row.bg.color, C.sel, "A2: selected offline Groups seat uses C.sel")
    local sel_hover_shown = offline_row.hover and offline_row.hover:IsShown()
    local sel_hover_a = (offline_row.hover and offline_row.hover.color and offline_row.hover.color[4]) or 0
    if sel_hover_shown or sel_hover_a ~= 0 then
        grp_issues[#grp_issues + 1] = string.format("selected_hover_active(shown=%s,alpha=%.2f)", tostring(sel_hover_shown), sel_hover_a)
    end
    local eff_sel_hover_a = sel_hover_shown and sel_hover_a or 0
    local off_sel_cr = wcag_contrast(off_rgb, blend_rgb(offline_row.bg.color, C.white, eff_sel_hover_a))
    if off_sel_cr < 7.0 then grp_issues[#grp_issues + 1] = string.format("selected=%.2f:1", off_sel_cr) end

    offline_row.button.scripts.OnClick(offline_row.button)
    assert(offline_row.hover and offline_row.hover:IsShown() and (offline_row.hover.color[4] or 0) > 0,
        "A2: deselected Groups seat restores hover wash")

    online_row.button.scripts.OnClick(online_row.button)
    assert(not (online_row.class_bar and online_row.class_bar:IsShown()), "A2: picked online Groups seat hides class_bar")
    if (online_row.hover and online_row.hover:IsShown()) or ((online_row.hover and online_row.hover.color and online_row.hover.color[4]) or 0) ~= 0 then
        grp_issues[#grp_issues + 1] = "selected_online_hover_active"
    end
    rgb_near(offline_row.bg.color, C.lift, "A2: unselected offline swap target uses C.lift")
    assert(not (offline_row.class_bar and offline_row.class_bar:IsShown()), "A2: drag-target Groups seat hides class_bar")
    local tgt_hover_a = (offline_row.hover and offline_row.hover:IsShown() and offline_row.hover.color and offline_row.hover.color[4]) or 0
    local off_tgt_hover_cr = wcag_contrast(off_rgb, blend_rgb(offline_row.bg.color, C.white, tgt_hover_a))
    if off_tgt_hover_cr < 7.0 then grp_issues[#grp_issues + 1] = string.format("target_hovered=%.2f:1", off_tgt_hover_cr) end
    online_row.button.scripts.OnClick(online_row.button)
    assert(online_row.hover and online_row.hover:IsShown() and (online_row.hover.color[4] or 0) > 0,
        "A2: deselected online Groups seat restores hover wash")
    assert(#grp_issues == 0, "A2: Groups seat hover/AAA violations: " .. table.concat(grp_issues, ", "))
    eq(off_hex, "c4c0b7", "A2: offline Groups seat uses C.dim escape")

    rgb_near(online_row.target.color, C.ink, "A3: Groups 'to N' target label uses C.ink")
    eq(gp.boxes[2].box.alpha or 1, 1, "A6: empty group box keeps alpha = 1")

    -- A4: Overview roster online cells use C.base + 30% Blizzard class tint + solid 3px class_bar + C.white; offline uses C.control + C.dim + hidden class_bar.
    rapp.open_route("overview", "raid")
    local ov = rapp.raid_tools.overview
    local found_ov_off, found_ov_on = false, false
    for _, f in ipairs(hr.api.frames) do
        if f.kind == "Frame" and f:IsVisible() and f.parent == ov.panel and f.fonts and f.fonts[1] then
            local txt = f.fonts[1].text or ""
            if txt:find("Alder", 1, true) then
                found_ov_off = true
                eq(f.alpha or 1, 1, "A4: Overview offline row keeps alpha = 1")
                rgb_near(f.fonts[1].color, C.dim, "A4: Overview offline row name uses C.dim")
                local saw_bg, saw_tint, saw_visible_bar = false, false, false
                for _, t in ipairs(f.textures or {}) do
                    if t.layer == "BACKGROUND" and t.all_points == f then
                        saw_bg = true
                        rgb_near(t.color, C.control, "A4: Overview offline row uses C.control ground")
                    elseif t.layer == "BORDER" and t.all_points == f then
                        saw_tint = true
                        eq(t.color and (t.color[4] or 0) or 0, 0, "A4: Overview offline row class tint alpha = 0")
                    elseif t.layer == "ARTWORK" and t.w == 3 and t:IsShown() then
                        saw_visible_bar = true
                    end
                end
                assert(saw_bg and saw_tint, "A4: Overview offline row bg and tint inspected")
                assert(not saw_visible_bar, "A4: Overview offline row hides class_bar")
            elseif txt:find("Oak", 1, true) then
                found_ov_on = true
                rgb_near(f.fonts[1].color, C.white, "A4: Overview online row name uses C.white")
                local saw_bg, saw_tint, saw_bar = false, false, false
                for _, t in ipairs(f.textures or {}) do
                    if t.layer == "BACKGROUND" and t.all_points == f then
                        saw_bg = true
                        rgb_near(t.color, C.base, "A4: Overview online row uses C.base ground")
                    elseif t.layer == "BORDER" and t.all_points == f then
                        saw_tint = true
                        assert(math.abs((t.color[4] or 0) - 0.30) < 0.01, "A4: Overview online row uses 30% class tint")
                        rgb_near(t.color, blizz_shaman, "A4: Overview online Shaman tint uses Blizzard #0070DE")
                    elseif t.layer == "ARTWORK" and t.w == 3 and t:IsShown() then
                        saw_bar = true
                        eq(t.color[4] or 1, 1, "A4: Overview online class_bar is 100% solid")
                        rgb_near(t.color, blizz_shaman, "A4: Overview online Shaman class_bar uses Blizzard #0070DE")
                    end
                end
                assert(saw_bg and saw_tint and saw_bar, "A4: Overview online row bg, 30% tint, and 3px class_bar inspected")
            end
        end
    end
    assert(found_ov_off and found_ov_on, "A4: Overview online and offline rows found and checked")

    -- A5: Totems offline Shaman uses alpha 1 and C.mut color.
    rapp.handle_action("open_groups")
    gp:select_mode("totems")
    local found_totem_off = false
    for _, f in ipairs(hr.api.frames) do
        if f.parent == gp.panel and f:IsVisible() then
            for _, fs in ipairs(f.fonts or {}) do
                if fs.text == "ShamOff" then
                    found_totem_off = true
                    eq(fs.alpha or 1, 1, "A5: Totems offline shaman name alpha = 1")
                    rgb_near(fs.color, C.mut, "A5: Totems offline shaman name color = C.mut")
                end
            end
        end
    end
    assert(found_totem_off, "A5: Totems offline shaman row rendered")

    -- A7: Selected Standings cells, Standings own row, History selected row, Loot idle own row use C.dim on C.sel.
    app.handle_action("open_loot")
    app.handle_action("open_standings")
    local sp = app.view.standings_page
    rgb_near(sp.cells[1].name_fs.color, C.dim, "A7: selected Standings cell title uses C.dim")
    rgb_near(sp.cells[1].credit_name.color, C.dim, "A7: selected Standings credit label uses C.dim")
    assert(sp.rows[1].name.text:find("|cffc4c0b7 (you)|r", 1, true), "A7: Standings own row (you) uses C.dim")
    app.state.night_awards = {{
        slot_key = "boss:1", item_id = 42, name = "Band of Accuria", quality = 4,
        winner = "Oak", ledger = "ordinary", status = "awarded", order = 1,
    }}
    app.handle_action("open_loot")
    assert(app.view.idle.rows[1] and app.view.idle.rows[1].bar:IsShown(), "A7: Loot idle own award bar is visible")
    eq(app.view.idle.rows[1].winner.text, "Oak|cffc4c0b7 (you)|r", "A7: Loot idle own row shows winner Oak and C.dim (you)")

    -- A8: Events calendar cell chip uses LP.CODE.dim (#c4c0b7) for clock.
    local ev_day = os.date("%Y-%m-%d", api.time() + 3600)
    assert(h.ns.Calendar.load({
        schema = 1, revision = "r1", seq = 1, generated_at = api.time(),
        events = {{
            id = "1000000000000001", version = 1, kind = "raid", title = "MC", status = "published",
            starts_at = api.time() + 3600, ends_at = api.time() + 7200, day = ev_day, capacity = 40,
            options = {{id = "dps", label = "DPS", allowed = true, confirmed_count = 1, waiting_count = 0, capacity = 25, confirmed = {}, waiting = {}}},
        }},
        viewer = {can_create = {"raid"}},
    }))
    app.handle_action("open_calendar")
    app.view.calendar_month = ev_day:sub(1, 7)
    app.handle_action("calendar_view", "month")
    local cp = app.view.calendar_panel
    local found_dim_clock = false
    for _, cell in ipairs(cp.days or {}) do
        if cell.button:IsShown() then
            for _, chip in ipairs(cell.chips or {}) do
                if chip.button:IsShown() and (chip.label.text or ""):find("|cffc4c0b7", 1, true) then found_dim_clock = true end
            end
        end
    end
    assert(found_dim_clock, "A8: Events calendar cell chip uses LP.CODE.dim for clock")

    -- A9: Loot claim buttons use middot + standout gold count (C.dim + C.glow) with AAA contrast and 1.07x TTF fit.
    local function mk_choice_btn()
        local b = UI.kit.make_button(api, app.view.frame, T.width.choice, 24, "", nil, function() end)
        b.receipt = b.button:CreateTexture(nil, "OVERLAY")
        return b
    end
    local claim_row = {b_need = mk_choice_btn(), b_off = mk_choice_btn(), b_pass = mk_choice_btn()}
    UI.paint_claim(claim_row, "main", false, 3, 2)
    eq(claim_row.b_need.label.text, "Need|cffc4c0b7 · |r|cffffb65c3|r", "A9: Need count uses middot + C.glow")
    eq(claim_row.b_off.label.text, "Offspec|cffc4c0b7 · |r|cffffb65c2|r", "A9: Offspec count uses middot + C.glow")
    eq(claim_row.b_pass.label.text, "Pass", "A9: Pass keeps plain label with no count")
    eq(claim_row.b_need.label.point[5], -0.5, "A9: paint_claim preserves -0.5u boxed label drop")
    UI.paint_claim(claim_row, "offspec", true, 0, 0)
    eq(claim_row.b_need.label.text, "Need", "A9: zero Need count hides numeral and middot")
    eq(claim_row.b_off.label.text, "Offspec", "A9: zero Offspec count hides numeral and middot")
    assert(wcag_contrast(C.dim, C.sel) >= 8.34 and wcag_contrast(C.dim, C.control) >= 8.72, "A9: middot C.dim clears >= 8.34:1 AAA on C.sel and C.control")
    assert(wcag_contrast(C.glow, C.sel) >= 8.73 and wcag_contrast(C.glow, C.control) >= 9.12, "A9: numeral C.glow clears >= 8.73:1 AAA on C.sel and C.control")
    local offspec12_w = measure_ttf_width("QuartermasterSans-SemiBold.ttf", "Offspec · 12", T.type.action.size) * 1.07
    assert(offspec12_w + 16 <= T.width.choice,
        string.format("A9: 'Offspec · 12' (%.2fu at 1.07x) + 16u receipt checkmark = %.2fu exceeds T.width.choice (%du)",
            offspec12_w, offspec12_w + 16, T.width.choice))

    -- A10 & A12: Cooldowns gear icon uses C.mut (>= 3:1) and own_next state uses C.ink bold.
    local cd = rapp.raid_tools.cooldowns
    assert(cd and cd.gear, "A12: Cooldowns gear button exists")
    rgb_near(cd.gear.textures[1].vertex, C.mut, "A12: Cooldowns gear icon uses C.mut at rest")
    cd:render({{label = "Rebirth", right = "1/1", rows = {{name = "Oak", class = "DRUID", state = "ready", ratio = 1, text = "Next", own_next = true}}}}, true)
    local next_fs
    for _, f in ipairs(hr.api.frames) do
        if f.parent == cd.frame and f:IsVisible() then
            for _, fs in ipairs(f.fonts or {}) do
                if fs.text == "Next" then next_fs = fs; break end
            end
        end
    end
    assert(next_fs, "A10: Cooldowns own_next state FontString rendered")
    rgb_near(next_fs.color, C.ink, "A10: Cooldowns own_next uses C.ink")
    assert((next_fs.weight or 0) >= T.type.section.weight, "A10: Cooldowns own_next uses bold weight")
end)

check("Pass 2C B1-B6: boxed button weight 600, monochrome empty icons, Records date/dedup, Market icon without item_id", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local UI = h.ns.UI
    local Client = h.ns.ClientAdapter
    local Store = h.ns.Store
    local T = UI.kit.tokens

    -- B1-B2: Boxed button kinds get weight 600 while segment/row keep body 400.
    app.handle_action("open_loot")
    local mf = app.view.frame
    for _, kind in ipairs({"primary", "secondary", "choice", "muted"}) do
        local b = UI.kit.make_button(api, mf, 90, 24, "Act", nil, function() end)
        UI.kit.style_choice_button(b, kind, false)
        assert((b.label.weight or 0) >= T.type.action.weight, "B1: style_choice_button(" .. kind .. ") weight >= 600, got " .. tostring(b.label.weight))
        UI.kit.style_choice_button(b, kind, true)
        assert((b.label.weight or 0) >= T.type.action.weight, "B1: selected style_choice_button(" .. kind .. ") weight >= 600")
    end
    for _, kind in ipairs({"segment", "row"}) do
        local b = UI.kit.make_button(api, mf, 90, 24, "Item", nil, function() end)
        UI.kit.style_choice_button(b, kind, false)
        eq(b.label.weight, T.type.body.weight, "B1: style_choice_button(" .. kind .. ") keeps body weight 400")
    end
    app.handle_action("open_groups")
    local gp = app.raid_tools.groups
    local found_grp_btns = 0
    for _, f in ipairs(api.frames) do
        if f.kind == "Button" and f.parent == gp.panel and f.fonts and f.fonts[1] then
            local txt = f.fonts[1].text or ""
            if txt == "Apply layout" or txt == "Reset plan" then
                found_grp_btns = found_grp_btns + 1
                assert((f.fonts[1].weight or 0) >= T.type.action.weight, "B2: Groups " .. txt .. " uses weight >= 600, got " .. tostring(f.fonts[1].weight))
            end
        end
    end
    assert(found_grp_btns >= 2, "B2: verified Groups Apply layout and Reset plan button weights")

    -- B3: Survival and Bounties empty icons use monochrome line icons (recap/groups), never colored role icons.
    api.TigerQuartermasterRecapData = nil
    open_folded(h, "Survival")
    assert(s.desk.empty_card.frame:IsShown(), "B3: Survival empty card shown")
    assert((s.desk.empty_card.icon.texture or ""):find("Media\\recap", 1, true), "B3: Survival empty icon uses Media\\recap, got " .. tostring(s.desk.empty_card.icon.texture))
    api.TigerQuartermasterBountyData = nil
    open_folded(h, "Bounties")
    assert(s.desk.empty_card.frame:IsShown(), "B3: Bounties empty card shown")
    assert((s.desk.empty_card.icon.texture or ""):find("Media\\groups", 1, true), "B3: Bounties empty icon uses Media\\groups, got " .. tostring(s.desk.empty_card.icon.texture))

    -- B4 & B5: Records note dedup, No details fallback, and entry.at date fallback in row + tooltip.
    local norm = Store.normalize_records({
        {kind = "loot", member = "Band of Accuria", summary = "Band of Accuria: Need won", at = start - 86400},
        {kind = "incident", foo = "bar", count = 3},
    })
    eq(#norm, 2, "B5: two records normalized")
    eq(norm[1].summary, "Need won", "B5: doubled subject prefix stripped from summary")
    eq(norm[1].display_line, "[Loot] Band of Accuria: Need won", "B5: display_line has single subject prefix")
    eq(norm[2].summary, "No details", "B5: unstructured table falls back to No details instead of key=value")

    app.live_state.records = norm
    app.handle_action("open_records")
    local rp = app.view.records_panel
    local expected_day = Client.format_day(api, start - 86400)
    assert(expected_day and expected_day ~= "", "B4: format_day produces non-empty date")
    eq(rp.rows[1].meta.text, expected_day, "B4: Records date cell falls back to Client.format_day(api, entry.at)")
    local tip_lines = {}
    api.GameTooltip.SetText = function(_, txt) tip_lines = {txt} end
    api.GameTooltip.AddLine = function(_, txt) tip_lines[#tip_lines + 1] = txt end
    rp.rows[1].frame.scripts.OnEnter(rp.rows[1].frame)
    eq(tip_lines[2], expected_day, "B4: Records tooltip falls back to Client.format_day(api, entry.at)")

    -- B6: Market price row draws icon even when item_id is absent (using item_name lookup / loot fallback).
    api.GetItemIcon = nil
    api.GetItemInfo = nil
    api.C_Item = nil
    api.TigerQuartermasterMarketData = {
        items = {{item_name = "Greater Nature Protection Potion", buy_copper = 50000, craft_copper = 42000, bags = 2}},
        disenchant = {},
    }
    open_folded(h, "Market")
    local mslot
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.price then mslot = sl; break end
    end
    assert(mslot, "B6: Market price row without item_id rendered")
    assert(mslot.icon:IsShown(), "B6: Market row icon is shown without item_id")
    assert((mslot.icon.texture or ""):find("Media\\loot", 1, true), "B6: Market row falls back to Media\\loot icon when client lookup returns nil")
end)

check("Pass 2C D1-D8: 1.07x live-width fit checks across Recap, Events, Orders, Pull Check, Market, Bounties, and Catalog", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local RT = h.ns.RaidTools
    local T = h.ns.UI.kit.tokens
    app.handle_action("open_loot")

    local function assert_fits_107(fs, box_w, label)
        local w = (fs.GetUnboundedStringWidth and fs:GetUnboundedStringWidth()) or fs:GetStringWidth() or 0
        assert(w * 1.07 <= box_w + 0.5,
            string.format("%s: 1.07x width %.1f exceeds box %.1f (text='%s')", label, w * 1.07, box_w, tostring(fs.text)))
    end

    -- D1: Empty Last pull copy in both Overview card and empty Recap card.
    local pull_card = RT.overview_cards({lead = true, view = "raid", recap_on = true, roster = {}, pulls = {}})
    local found_d1 = false
    for _, c in ipairs(pull_card) do
        if c.key == "pull" then
            for _, ln in ipairs(c.lines or {}) do
                local t = type(ln) == "table" and ln.text or tostring(ln)
                if t:find("The recap starts by itself at the first boss pull.", 1, true) then found_d1 = true end
            end
        end
    end
    assert(found_d1, "D1: Empty Last pull Overview card uses concise copy")
    local empty_recap = RT.recap_empty_card({lead = true})
    eq(empty_recap.lines[1], "The recap starts by itself at the first boss pull.", "D1: Empty Recap card uses concise copy")

    -- D2: Cancelled Stratholme in Events list fits CALENDAR_LIST_W - 80 at 1.07x.
    assert(h.ns.Calendar.load({
        schema = 1, revision = "r1", seq = 1, generated_at = api.time(),
        events = {{
            id = "2000000000000001", version = 1, kind = "dungeon", title = "Stratholme", status = "cancelled",
            starts_at = api.time() + 3600, ends_at = api.time() + 7200, day = os.date("!%Y-%m-%d", api.time() + 3600), capacity = 5,
            options = {{id = "dps", label = "DPS", allowed = true, confirmed_count = 0, waiting_count = 0, capacity = 5, confirmed = {}, waiting = {}}},
        }},
        viewer = {can_create = {"dungeon"}},
    }))
    app.handle_action("open_calendar")
    app.handle_action("calendar_view", "list")
    local ev_row = app.view.calendar_panel.rows[1]
    assert(ev_row and ev_row.button:IsShown(), "D2: Stratholme (Cancelled) row shown")
    assert_fits_107(ev_row.label, ev_row.label.w, "D2: Stratholme (Cancelled)")

    -- D3: Long Orders item name truncates BEFORE appending " x5" so quantity stays visible at 1.07x.
    app.live_state.db.orders = {
        v = 1, opt_in = true, binding_id = string.rep("a", 32),
        snapshot = {
            available = {{
                order_id = "ord-long", state = "open", profession = "alchemy",
                recipe_name = "Greater Nature Protection Potion of the Endless Horizon",
                quantity = 5, requester_name = "Oak", expires_at = api.time() + 7200,
            }},
            mine = {}, requested = {}, refreshed_at = api.time(),
        },
    }
    app.handle_action("open_orders")
    local ord_btn
    for _, f in ipairs(api.frames) do
        if f.kind == "Button" and f:IsVisible() and f.height == 56 and f.fonts and f.fonts[1] and (f.fonts[1].text or ""):find("x5", 1, true) then
            ord_btn = f; break
        end
    end
    assert(ord_btn, "D3: Orders row keeps ' x5' suffix on long recipe name")
    local ord_plain = (ord_btn.fonts[1].text or ""):gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "")
    assert(ord_plain:sub(-3) == " x5", "D3: Orders label ends with ' x5', got " .. ord_plain)
    assert_fits_107(ord_btn.fonts[1], ord_btn.fonts[1].w, "D3: Orders long item + x5")

    -- D4 & D5: Recap overheal copy and Pull check notice copy.
    local pull_notice = RT.check_notice_text({fix = 3}, app.view.frame)
    assert(pull_notice:find("Not ready. 3 problems. Click to see.", 1, true), "D5: Pull check notice uses compact copy: " .. tostring(pull_notice))
    assert(not pull_notice:find("Check problems", 1, true), "D5: Old 'Check problems' copy removed")

    -- D6: All 7 Market columns fit headers and wide-price fixtures at real TTF 1.07x scale with zero overlap.
    local prev_item_count = api.GetItemCount
    local prev_bank = api.TigerQuartermasterGuildBankData
    api.GetItemCount = function(id) return id == 13444 and 999 or 0 end
    api.TigerQuartermasterGuildBankData = {banks = {{character = "Banker", reagents = {{item_id = 13444, count = 999}}}}}
    api.TigerQuartermasterMarketData = {
        items = {
            {
                item_id = 13458, item_name = "Greater Nature Protection Potion",
                buyout = 11875000, craft_cost = 9845000, trend_pct = 250, savesByCrafting = 2030000,
            },
            {
                item_id = 13444,
                buyout = 999999900, craft_cost = 876544300, trend_pct = 112.5,
            },
            {
                item_id = 13445,
                buyout = 99999900, trend_pct = 100,
            },
            {
                item_id = 13446,
                buyout = 1999900, craft_cost = 1000000, trend_pct = 9.5, savesByCrafting = 999900,
            },
            {
                item_id = 13447,
                buyout = 1234565000, craft_cost = 1000004900, trend_pct = 5,
            },
        },
        disenchant = {},
    }
    open_folded(h, "Market")
    api.GetItemCount = prev_item_count
    api.TigerQuartermasterGuildBankData = prev_bank
    local mhdr, mslots = nil, {}
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta then
            if sl.row.meta.kind == "section" and sl.row.meta.cols and #sl.row.meta.cols == 7 then mhdr = sl end
            if sl.row.meta.price then mslots[#mslots + 1] = sl end
        end
    end
    assert(mhdr and #mslots == 5, "D6: Market header and all five wide-price rows rendered")
    local col_names = {"Item", "Bags", "Guild", "Buy", "Craft", "7 days", "Best price"}
    local ttf_issues = {}
    local function check_ttf_col(fs, label)
        local font_file = ((fs.weight or 400) >= 600) and "QuartermasterSans-SemiBold.ttf" or "QuartermasterSans-Regular.ttf"
        local w = measure_ttf_width(font_file, fs.text, fs.font_size or T.type.body.size)
        if w * 1.07 > fs.w then
            ttf_issues[#ttf_issues + 1] = string.format("%s ('%s'): %.2f > %.1f", label, tostring(fs.text), w * 1.07, fs.w)
        end
    end
    for ci = 1, 7 do
        check_ttf_col(mhdr.cols[ci], "header " .. col_names[ci])
    end
    for ri, sl in ipairs(mslots) do
        assert(sl.icon.point[4] + sl.icon.w <= sl.cols[1].point[4] - 2,
            "D6: row " .. ri .. " icon clears Item column by >= 2u")
        for ci = 1, 7 do
            eq(mhdr.cols[ci].point[4], sl.cols[ci].point[4], "D6: header and row " .. ri .. " col " .. ci .. " x aligned")
            eq(mhdr.cols[ci].w, sl.cols[ci].w, "D6: header and row " .. ri .. " col " .. ci .. " width aligned")
            check_ttf_col(sl.cols[ci], "row" .. ri .. " " .. col_names[ci])
        end
        for ci = 1, 6 do
            assert(sl.cols[ci + 1].point[4] - (sl.cols[ci].point[4] + sl.cols[ci].w) >= 3,
                "D6: Market row " .. ri .. " gutter " .. ci .. " >= 3u")
        end
        assert(sl.cols[7].point[4] + sl.cols[7].w <= h.ns.UI.PAGE.W - 4,
            "D6: Market row " .. ri .. " keeps >= 4u right margin inside " .. tostring(h.ns.UI.PAGE.W))
    end
    assert(#ttf_issues == 0, "D6: Market 1.07x real TTF overflow: " .. table.concat(ttf_issues, "; "))
    eq(mslots[1].cols[1].text, "Greater Nature Protection Potion", "D6: row 1 item text")
    eq(mslots[1].cols[1].weight, T.type.body.weight, "D6: Market name uses regular weight 400")
    eq(mslots[2].cols[2].text, "999", "D6: wide Bags count rendered")
    eq(mslots[2].cols[3].text, "999", "D6: wide Bank count rendered")
    eq(mslots[2].cols[4].text, "100000g", "D6: >= 10000g Buy price rounds to whole gold")
    eq(mslots[2].cols[5].text, "87654g", "D6: >= 10000g Craft price rounds to whole gold")
    eq(mslots[2].cols[6].text, "+113%", "D6: wide >= 10% 7 days trend rounds to whole percent")
    eq(mslots[2].cols[7].text, "Craft (save 12346g)", "D6: computed >= 100g savings rounds to whole gold")
    eq(mslots[3].cols[4].text, "9999g 99s", "D6: wide SemiBold Buy-win price below 10000g keeps silver")
    assert((mslots[3].cols[4].weight or 0) >= 600, "D6: Buy-win row uses SemiBold weight")
    eq(mslots[4].cols[6].text, "+9.5%", "D6: < 10% 7 days trend keeps tenth precision")
    eq(mslots[4].cols[7].text, "Craft (save 99g 99s)", "D6: exact < 100g savings keeps silver precision")
    eq(mslots[5].cols[4].text, "123457g", "D6: >= 100000g Buy price rounds to whole gold")
    eq(mslots[5].cols[5].text, "100000g", "D6: >= 100000g Craft price rounds to whole gold")
    eq(mslots[5].cols[7].text, "Craft (save 23456g)", "D6: computed >= 100g savings on 6-digit prices rounds to whole gold")

    -- D7: Long Bounty goals compact to first goal + "+2" and fit at 1.07x.
    api.TigerQuartermasterBountyData = {
        my_goals = {},
        runs = {{
            run_id = "b1", label = "Stratholme Live",
            goals = {
                "Righteous Orbs for guild bank",
                "Tier 0.5 dungeon quest chain",
                "Crusade patterns for raid",
            },
            participants = {},
        }},
    }
    open_folded(h, "Bounties")
    local bslot
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.kind == "bounty_card" then bslot = sl; break end
    end
    assert(bslot, "D7: Bounty card rendered")
    assert((bslot.body.text or ""):find("+2", 1, true), "D7: Long bounty goals compact with '+2', got " .. tostring(bslot.body.text))
    assert_fits_107(bslot.body, bslot.body.w, "D7: Compacted bounty goals")

    -- D8: Long Catalog source and Worn by lines compact with "+N" and fit at 1.07x while keeping full tooltip.
    api.TigerQuartermasterLedgerData.bis_lists = {{
        class = "Mage", spec = "Frost", slot = "Head", rank = 1,
        source = "Ragnaros, Onyxia, Nefarian, C'Thun",
        item_id = 43, item_name = "Mish'undare, Circlet of the Mind Flayer",
    }}
    api.TigerQuartermasterLedgerData.worn_items = {["43"] = {"Alder", "Birch", "Blair", "Cedar", "Thornmantle"}}
    app.ledger = h.ns.Ledger.load(api.TigerQuartermasterLedgerData)
    open_folded(h, "Catalog")
    local cslot
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.kind == "catalog_row" and sl.row.meta.item_id == 43 then cslot = sl; break end
    end
    assert(cslot, "D8: Catalog item rendered")
    assert((cslot.tag.text or ""):find("+4", 1, true), "D8: Catalog Worn by compacts with '+4', got " .. tostring(cslot.tag.text))
    assert_fits_107(cslot.tag, cslot.tag.w, "D8: Catalog Worn by tag")
    assert_fits_107(cslot.body, cslot.body.w, "D8: Catalog subtitle")
end)

check("Live Forever feedback: Blizzard RAID_CLASS_COLORS override + fallback on Overview/Groups and gold claim counts on hub collect rows", function()
    local blizz = {
        WARRIOR = {198 / 255, 155 / 255, 109 / 255},
        PALADIN = {244 / 255, 140 / 255, 186 / 255},
        HUNTER  = {170 / 255, 211 / 255, 114 / 255},
        ROGUE   = {255 / 255, 244 / 255, 104 / 255},
        PRIEST  = {1, 1, 1},
        SHAMAN  = {0, 112 / 255, 222 / 255},
        MAGE    = {63 / 255, 199 / 255, 235 / 255},
        WARLOCK = {135 / 255, 136 / 255, 238 / 255},
        DRUID   = {255 / 255, 124 / 255, 10 / 255},
    }
    local custom_shaman = {r = 0.12, g = 0.52, b = 0.96}
    local roster = {
        {name = "Oak", class = "SHAMAN", rank = 2, subgroup = 1, online = true, is_ml = true, zone = "MC"},
        {name = "Alder", class = "PRIEST", rank = 0, subgroup = 1, online = true, zone = "MC"},
        {name = "Birch", class = "WARRIOR", rank = 0, subgroup = 1, online = false, zone = "Offline"},
    }
    local h = H.craft({now = start + 120, player = "Oak", player_class = "SHAMAN", in_raid = true, data = H.data(), roster = roster})
    h.api.GetRaidRosterInfo = function(i)
        local r = roster[i]
        if not r then return nil end
        return r.name, r.rank, r.subgroup, 60, r.class, r.class, r.zone, r.online, false, nil, r.is_ml
    end
    h:ready()
    local app, UI = h.ns.app, h.ns.UI
    local K, C = UI.kit, UI.kit.C
    assert(type(K.raid_class_color) == "function", "K.raid_class_color exposed on UI.kit")

    -- Fallback exact Blizzard colors when api.RAID_CLASS_COLORS is absent.
    for cls, want in pairs(blizz) do
        rgb_near(K.raid_class_color({}, cls), want, "Blizzard fallback for " .. cls)
    end
    -- Live api.RAID_CLASS_COLORS override propagates to both Groups and Overview.
    h.api.RAID_CLASS_COLORS = {SHAMAN = custom_shaman}
    rgb_near(K.raid_class_color(h.api, "SHAMAN"), {0.12, 0.52, 0.96}, "live RAID_CLASS_COLORS override")

    app.handle_action("open_groups")
    local gp = app.raid_tools.groups
    local oak_grp, birch_grp
    for _, r in ipairs(gp.boxes[1].rows) do
        if r._member and r._member.name == "Oak" then oak_grp = r end
        if r._member and r._member.name == "Birch" then birch_grp = r end
    end
    assert(oak_grp and birch_grp, "Groups rows rendered")
    rgb_near(oak_grp.bg.color, C.base, "Groups online cell uses C.base")
    rgb_near(oak_grp.tint.color, {0.12, 0.52, 0.96}, "Groups online cell tint uses live RAID_CLASS_COLORS")
    assert(math.abs((oak_grp.tint.color[4] or 0) - 0.30) < 0.01, "Groups online cell tint alpha = 0.30")
    assert(oak_grp.class_bar and oak_grp.class_bar:IsShown(), "Groups online cell shows class_bar")
    rgb_near(oak_grp.class_bar.color, {0.12, 0.52, 0.96}, "Groups online class_bar uses live RAID_CLASS_COLORS")
    eq(oak_grp.class_bar.w, 3, "Groups class_bar width = 3")
    assert(not (birch_grp.class_bar and birch_grp.class_bar:IsShown()), "Groups offline cell hides class_bar")

    app.open_route("overview", "raid")
    local ov = app.raid_tools.overview
    local saw_ov_live = false
    for _, f in ipairs(h.api.frames) do
        if f.kind == "Frame" and f:IsVisible() and f.parent == ov.panel and f.fonts and f.fonts[1] and (f.fonts[1].text or ""):find("Oak", 1, true) then
            local tint_ok, bar_ok, role_ok = false, false, false
            for _, t in ipairs(f.textures or {}) do
                if t.layer == "BORDER" and t.all_points == f then
                    rgb_near(t.color, {0.12, 0.52, 0.96}, "Overview online tint uses live RAID_CLASS_COLORS")
                    assert(math.abs((t.color[4] or 0) - 0.30) < 0.01, "Overview online tint alpha = 0.30")
                    tint_ok = true
                elseif t.layer == "ARTWORK" and t.w == 3 and t:IsShown() then
                    rgb_near(t.color, {0.12, 0.52, 0.96}, "Overview online class_bar uses live RAID_CLASS_COLORS")
                    bar_ok = true
                elseif t.layer == "ARTWORK" and t.w == 14 and t.point and t.point[1] == "LEFT" then
                    assert((t.point[4] or 0) >= 8, "Overview role icon clears 3px left class_bar")
                    role_ok = true
                end
            end
            assert(tint_ok and bar_ok and role_ok, "Overview live override tint, class_bar, and role inset verified")
            saw_ov_live = true
        end
    end
    assert(saw_ov_live, "Overview live RAID_CLASS_COLORS row found")

    -- Loot master hub collect rows render middot + gold counts; non-claim tabs keep C.count (#e8e6e1).
    app.state.role = "deciding"
    app.handle_action("open_loot")
    app.view:render(app.state, {
        now = h.api.time(),
        claim_summary = {
            status = "open",
            remaining_sec = 25,
            waiting_for = 2,
            items = {
                {slot_key = "b:1", item_id = 42, name = "Band of Accuria", quality = 4, main_count = 3, offspec_count = 2},
                {slot_key = "b:2", item_id = 43, name = "Choker of the Fire Lord", quality = 4, main_count = 0, offspec_count = 0},
            },
        },
    })
    local saw_need3, saw_off2, saw_plain_need, saw_plain_off = false, false, false, false
    for _, f in ipairs(h.api.frames) do
        if f.kind == "Button" and f:IsVisible() and f.fonts and f.fonts[1] then
            local txt = f.fonts[1].text or ""
            if txt == "Need|cffc4c0b7 · |r|cffffb65c3|r" then saw_need3 = true end
            if txt == "Offspec|cffc4c0b7 · |r|cffffb65c2|r" then saw_off2 = true end
            if txt == "Need" then saw_plain_need = true end
            if txt == "Offspec" then saw_plain_off = true end
        end
    end
    assert(saw_need3 and saw_off2, "Loot hub collect row renders gold middot counts on Need and Offspec")
    assert(saw_plain_need and saw_plain_off, "Loot hub collect row omits count and middot when count is 0")
    -- Non-claim LP.counted labels (e.g. Professions) stay on LP.CODE.count (#e8e6e1), never gold #ffb65c.
    app.handle_action("open_crafts")
    for _, f in ipairs(h.api.frames) do
        if f.kind == "Button" and f:IsVisible() and f.fonts and f.fonts[1] then
            local txt = f.fonts[1].text or ""
            assert(not txt:find("|cffffb65c", 1, true), "Non-claim Professions button must not use claim gold count: " .. txt)
        end
    end
end)

check("Standings rules card: Carved Stone surface, AAA contrast, TTF bullet glyph, and 3/5-bullet fit", function()
    local function inspect_ttf(font_file)
        local f = assert(io.open("addon/TigerQuartermaster/Media/" .. font_file, "rb"), "open " .. font_file)
        local data = f:read("*a")
        f:close()
        local function u16(o) local a, b = data:byte(o, o + 1); return a * 256 + b end
        local function s16(o) local v = u16(o); return v >= 32768 and v - 65536 or v end
        local function u32(o) local a, b, c, d = data:byte(o, o + 3); return ((a * 256 + b) * 256 + c) * 256 + d end
        local tables = {}
        for i = 0, u16(5) - 1 do
            local off = 13 + i * 16
            tables[data:sub(off, off + 3)] = u32(off + 8) + 1
        end
        local upem = u16(tables.head + 18)
        local idx_fmt = s16(tables.head + 50)
        local num_hmetrics = u16(tables.hhea + 34)
        local cmap_off = tables.cmap
        local sub_off
        for i = 0, u16(cmap_off + 2) - 1 do
            local rec = cmap_off + 4 + i * 8
            local plat = u16(rec)
            local off = cmap_off + u32(rec + 4)
            if u16(off) == 4 and (plat == 3 or plat == 0) then sub_off = off; break end
        end
        assert(sub_off, "TTF cmap format 4 present in " .. font_file)
        local seg_count = u16(sub_off + 6) / 2
        local end_off = sub_off + 14
        local start_off = end_off + seg_count * 2 + 2
        local delta_off = start_off + seg_count * 2
        local range_off = delta_off + seg_count * 2
        local hmtx_off = tables.hmtx
        local last_adv = u16(hmtx_off + (num_hmetrics - 1) * 4)
        local function gid(cp)
            for i = 0, seg_count - 1 do
                if cp <= u16(end_off + i * 2) then
                    local sc = u16(start_off + i * 2)
                    if cp < sc then return 0 end
                    local ro = u16(range_off + i * 2)
                    local d = u16(delta_off + i * 2)
                    if ro == 0 then return (cp + d) % 65536 end
                    local g = u16(range_off + i * 2 + ro + (cp - sc) * 2)
                    return g == 0 and 0 or (g + d) % 65536
                end
            end
            return 0
        end
        local function glyf_contours(g)
            local loca_off = tables.loca
            local g_off, g_next
            if idx_fmt == 0 then
                g_off = u16(loca_off + g * 2) * 2
                g_next = u16(loca_off + (g + 1) * 2) * 2
            else
                g_off = u32(loca_off + g * 4)
                g_next = u32(loca_off + (g + 1) * 4)
            end
            if g_next <= g_off then return 0 end
            return s16(tables.glyf + g_off)
        end
        local function width(str, pt)
            local plain = tostring(str or ""):gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "")
            local total, i = 0, 1
            while i <= #plain do
                local b, cp = plain:byte(i), plain:byte(i)
                if b >= 192 and b < 224 then cp = (b - 192) * 64 + (plain:byte(i + 1) - 128); i = i + 2
                elseif b >= 224 and b < 240 then cp = ((b - 224) * 64 + (plain:byte(i + 1) - 128)) * 64 + (plain:byte(i + 2) - 128); i = i + 3
                else i = i + 1 end
                local g = gid(cp)
                total = total + (g < num_hmetrics and u16(hmtx_off + g * 4) or last_adv)
            end
            return total * pt / upem
        end
        return {gid = gid, contours = glyf_contours, width = width}
    end

    local regular = inspect_ttf("QuartermasterSans-Regular.ttf")
    local semibold = inspect_ttf("QuartermasterSans-SemiBold.ttf")
    for name, font in pairs({Regular = regular, SemiBold = semibold}) do
        local g = font.gid(0x2022)
        assert(g > 0, name .. " maps U+2022 bullet glyph")
        assert(font.contours(g) > 0, name .. " U+2022 bullet glyph has contours")
    end

    local h, api = boot_measured()
    local app = h.ns.app
    local UI = h.ns.UI
    local C, T = UI.kit.C, UI.kit.tokens

    api.TigerQuartermasterLedgerData.prized_items = 0
    api.TigerQuartermasterLedgerData.ledgers.prized = {
        {name = "Oak", member_id = "m1", credit_dec = 1, turn = 1, qualified = true},
        {name = "Birch", member_id = "m2", credit_dec = 0, turn = 2, qualified = false},
    }
    api.TigerQuartermasterLedgerData.ledgers.offspec = {
        {name = "Oak", member_id = "m1", credit_dec = 0, turn = 1, qualified = true},
    }
    app.ledger = h.ns.Ledger.load(api.TigerQuartermasterLedgerData)
    app.handle_action("open_loot")
    app.handle_action("open_standings")

    local page = assert(app.view.standings_page, "Standings page built")
    assert(page.rule and page.rule:IsShown(), "rules card shown")
    assert(page.rule_bg, "rules card background texture exists")
    rgb_near(page.rule_bg.color, C.panel, "rules card background uses C.panel")
    assert(page.rule_border, "rules card border exists")
    for _, side in ipairs({"top", "bot", "left", "right"}) do
        local edge = assert(page.rule_border[side], "rules card border has " .. side .. " edge")
        rgb_near(edge.color, C.bevel, "rules card " .. side .. " border uses C.bevel")
    end
    assert(page.rule_head and page.rule_head:IsShown(), "rules heading shown")
    eq(page.rule_head.text, "How loot works", "rules heading text")
    rgb_near(page.rule_head.color, C.accent, "rules heading uses C.accent")
    eq(page.rule_head.font_size, T.type.section.size, "rules heading uses T.type.section size")
    eq(page.rule_head.weight, T.type.section.weight, "rules heading uses T.type.section SemiBold weight")
    assert(semibold.width(page.rule_head.text, T.type.section.size) * 1.07 <= page.rule_head.w, "rules heading fits on one line at 1.07x TTF")
    assert(page.rule_line and page.rule_line:IsShown(), "rules divider hairline shown")
    rgb_near(page.rule_line.color, C.rule, "rules divider uses C.rule")

    assert(wcag_contrast(C.accent, C.panel) >= 7.0, "C.accent heading/bullet on C.panel >= 7.0:1 AAA")
    assert(wcag_contrast(C.ink, C.panel) >= 7.0, "C.ink lead-in on C.panel >= 7.0:1 AAA")
    assert(wcag_contrast(C.dim, C.panel) >= 7.0, "C.dim detail on C.panel >= 7.0:1 AAA")

    local function wrap_count_ttf(text, box_w)
        local plain = tostring(text or ""):gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "")
        local lines, cur = 0, ""
        for word in plain:gmatch("%S+") do
            local cand = cur == "" and word or (cur .. " " .. word)
            if cur ~= "" and regular.width(cand, T.type.small.size) * 1.07 > box_w then
                lines = lines + 1
                cur = word
            else
                cur = cand
            end
        end
        if cur ~= "" then lines = lines + 1 end
        return lines
    end

    local function verify_layout(ledger_name, expected_count)
        local before_frames = #api.frames
        local pick = ledger_name == "ordinary" and 1 or ledger_name == "prized" and 2 or 3
        page.cells[pick].button.scripts.OnClick(page.cells[pick].button)
        eq(#api.frames, before_frames, ledger_name .. ": switching ledger allocates zero frames")
        local shown = {}
        local content_bottom = 38
        for _, slot in ipairs(page.rule_slots) do
            if slot:IsShown() then
                shown[#shown + 1] = slot
                rgb_near(slot.color, C.dim, ledger_name .. " slot " .. #shown .. " uses C.dim")
                assert(slot.text:find("^|cfff2a44e• |r|cffe8e6e1[^:]+:|r "),
                    ledger_name .. " slot " .. #shown .. " formats accent bullet + ink lead-in: " .. tostring(slot.text))
                assert((slot.font_path or ""):find("QuartermasterSans%-Regular%.ttf$"),
                    ledger_name .. " slot " .. #shown .. " keeps QuartermasterSans font: " .. tostring(slot.font_path))
                assert(wrap_count_ttf(slot.text, slot.w) <= 2,
                    ledger_name .. " slot " .. #shown .. " wraps cleanly in <= 2 lines at 1.07x TTF: " .. tostring(slot.text))
                if #shown > 1 then content_bottom = content_bottom + 6 end
                content_bottom = content_bottom + slot:GetStringHeight()
            end
        end
        eq(#shown, expected_count, ledger_name .. " shows " .. expected_count .. " rule bullets")
        eq(page.rule.width, 184, ledger_name .. " card width is 184")
        assert(content_bottom + 8 <= page.rule.height,
            string.format("%s: bullets end at %.1f inside card height %.1f", ledger_name, content_bottom, page.rule.height))
        assert(224 + page.rule.height <= page.well.frame.height,
            string.format("%s: card bottom %d exceeds well height %d", ledger_name, 224 + page.rule.height, page.well.frame.height))
        return page.rule.height
    end

    local h_ord = verify_layout("ordinary", 3)
    local h_off = verify_layout("offspec", 3)
    local h_prized = verify_layout("prized", 5)
    eq(h_ord, h_off, "Ordinary and Offspec share 3-bullet card height")
    assert(h_prized > h_ord, "5-bullet Prized card grows taller than 3-bullet card")
end)
check("Recap pull header stands in three rows with no overlap in every log state", function()
    local h, api = boot_measured()
    local function pull(id, log_on)
        local p = {id = id, number = 100, boss = "Sulfuron Harbinger", clock = "20:31", result = "wipe", boss_pct = 100,
            duration = 63, log_on = log_on, bres = {}, deaths = {}}
        for i, role in ipairs({"tank", "healer", "damager"}) do p.deaths[i] = {name = "Zed" .. i, secs = i, role = role} end
        return p
    end
    local pulls = {pull(1, true), pull(2, true), pull(3, nil)}
    pulls[2].key = "1084:9"
    pulls[2].started_at = 5000
    api.TigerQuartermasterRecapData = {schema = 1, pulls = {{encounter_id = 1084, difficulty = 9, started_at = 5000, deaths = {}}}}
    api.TigerQuartermasterDB.ui.recap = {pulls = pulls, next = 4}
    local app = h.ns.app
    app.handle_action("open_recap")
    local recap = app.raid_tools.recap
    local detail = recap.detail

    local function anchor(point, w, ht)
        return point:find("LEFT") and 0 or point:find("RIGHT") and w or w / 2,
            point:find("TOP") and 0 or point:find("BOTTOM") and ht or ht / 2
    end
    local function rect(f, w, ht)
        if f == detail then return {x = 0, y = 0, w = detail.width, h = detail.height} end
        local p = assert(f.point, "anchored")
        local r = rect(p[2])
        w = w or f.width or f.w or f:GetUnboundedStringWidth()
        ht = ht or f.height or ((f.font_size or 12) >= 20 and 28 or 14)
        local rx, ry = anchor(p[3], r.w, r.h)
        local ox, oy = anchor(p[1], w, ht)
        return {x = r.x + rx - ox + (p[4] or 0), y = r.y + ry - oy - (p[5] or 0), w = w, h = ht}
    end
    local function font_with(str)
        for _, fs in ipairs(detail.fonts) do
            if fs.visible and (fs.text or ""):find(str, 1, true) then return fs end
        end
    end
    local function button(label)
        for _, f in ipairs(api.frames) do
            if f.parent == detail and f.kind == "Button" and f:IsShown() and f.fonts[1] and f.fonts[1].text == label then return f end
        end
    end
    local head_line
    for _, tex in ipairs(detail.textures) do
        if tex.point and tex.point[1] == "TOPRIGHT" and tex.point[4] == -1 and tex.point[5] < -50 then head_line = tex end
    end
    assert(head_line, "the header has a divider")

    local function check_state(state, id, secondary, module_on)
        app.set_module("strategy", module_on)
        recap.pick = id
        app.raid_tools:render_recap()
        local parts = {}
        local function add(name, r) parts[#parts + 1] = {name = name, r = r} return r end
        local function need(v, name) return (assert(v, state .. ": no " .. name)) end
        local title_fs = need(font_with("Sulfuron Harbinger"), "title")
        local result_fs = need(font_with("Pull 100"), "result")
        local meta_fs = need(font_with("started 20:31"), "meta")
        local title = add("title", rect(title_fs, title_fs.w, 16))
        local result = add("result", rect(result_fs))
        local meta = add("meta", rect(meta_fs))
        if module_on then add("strategy", rect(need(button("Edit strategy"), "strategy button"))) end
        if secondary then add(secondary, rect(need(button(secondary), secondary))) end
        if secondary == "Reload for full log" then
            local note
            for _, f in ipairs(api.frames) do
                if f.parent == detail and f:IsShown() and f.fonts[1] and f.fonts[1].text == "This reloads your UI." then note = f end
            end
            add("reload note", rect(need(note, "reload note")))
        end
        for _, label in ipairs({"Raid", "Healer", "Tank", "Me"}) do add(label .. " tab", rect(need(button(label), label))) end
        local roles = 0
        for _, fs in ipairs(detail.fonts) do
            local p = fs.point
            if fs.visible and (fs.text or "") ~= "" and p and p[5] <= -40 and p[5] > -80 and fs ~= meta_fs then
                roles = roles + 1
                add("role icon " .. roles, rect(fs, 11, 11))
            end
        end
        eq(roles, 3, state .. ": each early death has its role icon")
        local strip, legend
        for _, f in ipairs(api.frames) do
            if f.parent == detail and f:IsShown() then
                if f.width == 380 and f.height == 22 then strip = f end
                if f.width == 16 and f.height == 16 then legend = f end
            end
        end
        add("strip", rect(need(strip, "strip")))
        add("legend", rect(need(legend, "legend")))
        local status = font_with("Full log loaded") or font_with("No full log for this pull")
        if status then add("reload status", rect(status, status.w, 14)) end
        local line = add("divider", rect(head_line, 398, 1))

        for i, a in ipairs(parts) do
            assert(a.r.x >= 0 and a.r.x + a.r.w <= detail.width, state .. ": " .. a.name .. " is outside the panel")
            for j = i + 1, #parts do
                local b = parts[j]
                assert(not (a.r.x < b.r.x + b.r.w and b.r.x < a.r.x + a.r.w and a.r.y < b.r.y + b.r.h and b.r.y < a.r.y + a.r.h),
                    string.format("%s: %s (x %g..%g, y %g..%g) overlaps %s (x %g..%g, y %g..%g)", state,
                        a.name, a.r.x, a.r.x + a.r.w, a.r.y, a.r.y + a.r.h, b.name, b.r.x, b.r.x + b.r.w, b.r.y, b.r.y + b.r.h))
            end
        end
        assert(result.y >= title.y + title.h, state .. ": the result has its own row under the title")
        assert(meta.y >= result.y + result.h and meta.x == result.x, state .. ": the facts stand under the result")
        eq(meta.w, 380, state .. ": the facts line spans the panel")
        assert(meta_fs.text:find("1:03, 3 deaths, best 100% (#100), started 20:31", 1, true), state .. ": " .. meta_fs.text)
        local body = 0
        for _, fs in ipairs(detail.fonts) do
            local p = fs.point
            if fs.visible and (fs.text or "") ~= "" and p and p[2] == detail and p[1] == "TOPLEFT" and -p[5] > line.y then
                body = body + 1
                assert(-p[5] + 14 <= detail.height, state .. ": a body row is clipped")
            end
        end
        assert(body > 0, state .. ": the body starts under the divider")
        return title_fs.w
    end

    eq(check_state("log on", 1, "Reload for full log", true), 106, "the title stops before Reload")
    eq(check_state("full log loaded", 2, nil, true), 260, "full log loaded gives title the free width before strategy")
    eq(check_state("no log data", 3, nil, true), 260, "with one button the title has the free width")
    eq(check_state("strategy off, log on", 1, "Reload for full log", false), 226, "the title uses the room of the hidden button")
    eq(check_state("strategy off, no log data", 3, nil, false), 380, "with no button the title has the full row")
    app.set_module("strategy", true)
end)

check("Four-section rail (Me, Loot, Raid, Guild), Profile tabs, and folded Drops -> Records tab", function()
    local h, api = boot_measured()
    local UI = h.ns.UI
    local T = UI.kit.tokens
    local C = T.color
    local app = h.ns.app

    local function srgb_lum(rgb)
        local function chan(c) return c <= 0.04045 and (c / 12.92) or (((c + 0.055) / 1.055) ^ 2.4) end
        return 0.2126 * chan(rgb[1]) + 0.7152 * chan(rgb[2]) + 0.0722 * chan(rgb[3])
    end
    local function contrast_ratio(fg, bg)
        local l1, l2 = srgb_lum(fg), srgb_lum(bg)
        if l1 < l2 then l1, l2 = l2, l1 end
        return (l1 + 0.05) / (l2 + 0.05)
    end

    app.state.records = {}
    app.state.night_awards = {}
    app.state.delivered_slots = {}
    app.handle_action("open_loot")
    local v = app.view
    local sb = v.sidebar

    local expected_sections = {
        {key = "Me", field = "me_label", pages = {"passport"}},
        {key = "Loot", field = "loot_label", pages = {"loot", "standings", "history"}},
        {key = "Raid", field = "raid_label", pages = {"overview", "strategy", "checks", "groups", "recap"}},
        {key = "Guild", field = "guild_label", pages = {"crafts", "orders", "calendar", "directory"}},
    }
    local prev_bottom = 32 -- crest bottom
    local main_rows = 0
    for _, sec in ipairs(expected_sections) do
        local hdr = assert(sb[sec.field], "missing section header: " .. sec.field)
        assert(hdr:IsShown(), sec.key .. " header must be shown")
        eq(hdr.text, sec.key, sec.key .. " header text")
        eq(hdr.font_size, T.type.section.size, sec.key .. " header uses T.type.section size")
        eq(hdr.weight, T.type.section.weight, sec.key .. " header uses T.type.section weight")
        eq(hdr.color[1], C.mut[1], sec.key .. " header uses C.mut")
        assert(contrast_ratio(hdr.color, C.rail) >= 7.0, sec.key .. " header meets WCAG AAA on C.rail")
        eq(hdr.point[4], UI.RAIL_PAD + UI.RAIL_ICON_INSET, sec.key .. " header aligns with rail icons")
        local hy = -(hdr.point[5])
        assert(hy > prev_bottom, string.format("%s header (y=%d) sits below previous element (bottom=%d)", sec.key, hy, prev_bottom))
        prev_bottom = hy + UI.RAIL_HEAD_H
        for _, page in ipairs(sec.pages) do
            local btn = assert(sb[page], "missing rail button: " .. page)
            assert(btn.button:IsShown(), page .. " rail button must be shown")
            local by = -(btn.button.point[5])
            assert(by >= prev_bottom, string.format("%s button (y=%d) does not overlap previous element (bottom=%d)", page, by, prev_bottom))
            prev_bottom = by + btn.button.height
            main_rows = main_rows + 1
        end
    end
    eq(main_rows, 13, "rail has 13 main page rows")
    eq(sb.records, nil, "Records is not a standalone sidebar rail button")
    eq(v.records_btn, nil, "view.records_btn is removed")
    for _, f in ipairs(api.frames) do
        if f.parent == v.frame and f.kind == "Button" then
            assert(f.qmDestination ~= "Records", "no Records rail button in hub frame")
        end
    end
    local foot_rule_y = UI.BASE_HEIGHT - UI.RAIL_FOOT.rule_y
    assert(foot_rule_y - prev_bottom >= 10,
        string.format("Directory bottom (%d) clears footer hairline (%d) by >= 10u", prev_bottom, foot_rule_y))
    eq(v.rail_bottom, prev_bottom, "rail_bottom matches Directory bottom")

    eq(sb.passport.label.text, "Profile", "Profile label under Me")
    eq(sb.loot.label.text, "Drops", "Drops label under Loot")
    app.handle_action("open_loot")
    h:command("profile")
    eq(v.active_page, "passport", "/qm profile activates Profile")
    eq(v.sub, "Passport", "/qm profile opens Character view")
    local tab_labels = {}
    for _, tb in ipairs(v.strip.buttons) do
        if tb.button:IsShown() then tab_labels[#tab_labels + 1] = tb.label.text end
    end
    eq(table.concat(tab_labels, "|"), "Character|Coach", "/qm profile shows Character | Coach tabs")
    app.handle_action("open_loot")
    local before_passport_msgs = #api.messages
    h:command("passport")
    eq(v.active_page, "loot", "/qm passport is retired and does not open Profile")
    assert(#api.messages > before_passport_msgs and not api.messages[#api.messages]:find("passport", 1, true),
        "/qm usage help omits retired passport command")
    h:command("coach")
    eq(v.active_page, "passport", "/qm coach activates Profile")
    eq(v.sub, "Coach", "/qm coach opens Coach view")

    app.handle_action("open_loot")
    local function visible_strip_tabs()
        local out = {}
        for _, tb in ipairs(v.strip.buttons) do
            if tb.button:IsShown() then out[#out + 1] = tb end
        end
        return out
    end
    local function strip_labels()
        local out = {}
        for _, tb in ipairs(visible_strip_tabs()) do out[#out + 1] = tb.label.text end
        return table.concat(out, "|")
    end
    eq(strip_labels(), "Tonight|Catalog|Closeout", "Drops hides Records tab when records are empty")
    local msg_before = #api.messages
    h:command("records")
    eq(v.records_open, false, "/qm records stays closed when records are empty")
    assert(#api.messages > msg_before and api.messages[#api.messages]:find("No officer records yet.", 1, true),
        "/qm records prints calm notice when empty")

    local recs = {}
    for i = 1, 40 do
        recs[i] = {category = "Incident", subject = "Oak", summary = "Note " .. i, display_line = "[Incident] Oak: Note " .. i, at = start - i * 60}
    end
    app.state.records = recs
    app.state.role = "deciding"
    app.state.chain_walk = {ended = false}
    app.state.data = app.state.data or {}
    app.state.data.raid = {id = 512, title = "Molten Core"}
    app.handle_action("open_loot")
    eq(strip_labels(), "Tonight|Catalog|Closeout|Records (40)", "Drops shows all 4 tabs with count")
    assert(v.rail_marks_ui.loot.badge:IsShown(), "Drops rail badge shows records count when no undelivered awards exist")
    eq(v.rail_marks_ui.loot.text.text, "9+", "Drops rail badge caps 40 records at 9+")
    assert(contrast_ratio(v.rail_marks_ui.loot.text.color, C.sel) >= 7.0,
        "Selected Drops records badge meets WCAG AAA contrast on C.sel")

    -- Check 1.07x real TTF width of all 4 Drops tabs against End raid / header_cfg / Close controls.
    local tabs = visible_strip_tabs()
    eq(#tabs, 4, "4 Drops tabs visible")
    local measured_total = 0
    for _, tb in ipairs(tabs) do
        local live_w = measure_ttf_width("QuartermasterSans-SemiBold.ttf", tb.label.text, T.type.body.size) * 1.07
        assert(live_w <= tb.button.width, string.format("Drops tab '%s' 1.07x width %.1f exceeds button %.1f", tb.label.text, live_w, tb.button.width))
        measured_total = measured_total + math.ceil(live_w) + 20
    end
    local end_raid_left = UI.PAGE.W - 52 - 8 - v.end_raid_btn.button.width
    assert(v.strip_right + 8 <= end_raid_left,
        string.format("Drops 4-tab strip right (%d) clears End raid left (%d) by >= 8u", v.strip_right, end_raid_left))
    assert(measured_total + 8 <= end_raid_left,
        string.format("Drops 4-tab 1.07x total (%d) clears End raid left (%d) by >= 8u", measured_total, end_raid_left))

    app.handle_action("open_history")
    h:command("records")
    eq(v.active_page, "loot", "/qm records activates Drops in sidebar")
    eq(v.records_open, true, "/qm records sets records_open")
    eq(v.sub, nil, "/qm records keeps sub nil")
    assert(v.records_panel and v.records_panel.panel:IsShown(), "Records panel is visible")
    assert(not v.footer_status:IsShown(), "Loot status line stays hidden on Drops -> Records")
    local rp = v.records_panel
    assert(rp.rows[1].frame:IsShown(), "Records row 1 renders")
    assert((rp.rows[1].text.text or ""):find("Note 1", 1, true), "Records row 1 text matches")
    local strip_bottom = UI.PAGE.HEAD_TAB_Y + T.height.tab
    local filter_top = UI.PAGE.TITLED - (rp.filter.button.point[5] or 0)
    assert(filter_top >= strip_bottom + 8,
        string.format("Records filter bar top (%d) clears hub.strip bottom (%d) with zero overlap", filter_top, strip_bottom))

    -- Clicking Tonight tab returns to Drops -> Tonight; open_route("records") returns to Drops -> Records.
    tabs[1].button.scripts.OnClick(tabs[1].button)
    eq(v.active_page, "loot", "Tonight tab stays on Drops")
    eq(v.records_open, false, "Tonight tab leaves Records")
    assert(not rp.panel:IsShown(), "Records panel hides on Tonight")
    assert(app.open_route("records"), "open_route('records') routes to Drops -> Records")
    eq(v.active_page, "loot")
    eq(v.records_open, true)
    assert(rp.panel:IsShown(), "Records panel shows via open_route('records')")

    h:command("demo")
    for _, mod in ipairs({"strategy", "pull_check", "gear_check", "groups", "recap"}) do
        app.set_module(mod, false)
    end
    app.handle_action("open_loot")
    assert(not sb.raid_label:IsShown(), "Raid section header hides dynamically when zero Raid items are shown")
    assert(sb.me_label:IsShown() and sb.loot_label:IsShown() and sb.guild_label:IsShown(),
        "Other section headers stay shown")
    for _, mod in ipairs({"strategy", "pull_check", "gear_check", "groups", "recap"}) do
        app.set_module(mod, true)
    end
    h:command("demo off")
end)

check("Microcopy rewrite 1.07x real TTF width fit across buttons, confirm pairs, and settings toggles", function()
    local h, api = boot_measured()
    local UI = h.ns.UI
    local T = UI.kit.tokens
    h:command("settings")
    local sp = h.ns.app.view.settings.panel

    local button_specs = {
        {"Take over", 106},
        {"End raid", 106},
        {"Keep it", 106},
        {"Cancel order", 106},
        {"Release order", 106},
        {"Keep positions", 128},
        {"Reset positions", 128},
        {"Groups", 126},
        {"Choose cooldowns", 122},
        {"Try raider window", 127},
        {"Hold item", 84},
        {"Held", 68},
        {"Copy target", 96},
        {"Mark ready", 96},
        {"Invite run", 96},
    }
    for _, spec in ipairs(button_specs) do
        local live_w = measure_ttf_width("QuartermasterSans-SemiBold.ttf", spec[1], T.type.action.size) * 1.07
        assert(live_w <= spec[2] - 12,
            string.format("Button '%s' 1.07x width %.1f exceeds inner box %d", spec[1], live_w, spec[2] - 12))
    end

    local toggle_specs = {
        {"Auto-open boss strategy", 262 - 40},
        {"Show interrupts", 134 - 40},
        {"Show flight timer", 262 - 40},
        {"Show Land early button", 262 - 116},
        {"Offer WoW news", 262 - 40},
        {"Show last pull notice", 262 - 40},
        {"Pull check on ready check", 262 - 40},
    }
    for _, spec in ipairs(toggle_specs) do
        local live_w = measure_ttf_width("QuartermasterSans-Regular.ttf", spec[1], T.type.body.size) * 1.07
        assert(live_w <= spec[2],
            string.format("Toggle '%s' 1.07x width %.1f exceeds label width %d", spec[1], live_w, spec[2]))
    end

    h:click_matching("Raid Tools", sp)
    local found_int, found_groups = false, false
    for _, f in ipairs(api.frames) do
        if f.kind == "Button" and f:IsVisible() and f.fonts[1] then
            if f.fonts[1].text == "Show interrupts" then
                found_int = true
                assert(f.fonts[1].w >= 94, "Show interrupts label width >= 94, got " .. tostring(f.fonts[1].w))
            elseif f.fonts[1].text == "Groups" and f.parent and f.parent ~= h.ns.app.view.sidebar_frame then
                found_groups = true
            end
        end
    end
    assert(found_int, "Show interrupts toggle rendered in Raid Tools")
    assert(found_groups, "Groups action button rendered in Raid Tools")
end)

check("Astra fix #7: Slider trench and readout rest borders meet WCAG 1.4.11 >= 3.0:1 contrast and restore cleanly", function()
    local h = boot_measured()
    local UI = h.ns.UI
    local C = UI.kit.tokens.color
    local function srgb_lum(rgb)
        local function chan(c) return c <= 0.04045 and (c / 12.92) or (((c + 0.055) / 1.055) ^ 2.4) end
        return 0.2126 * chan(rgb[1]) + 0.7152 * chan(rgb[2]) + 0.0722 * chan(rgb[3])
    end
    local function contrast_ratio(fg, bg)
        local l1, l2 = srgb_lum(fg), srgb_lum(bg)
        if l1 < l2 then l1, l2 = l2, l1 end
        return (l1 + 0.05) / (l2 + 0.05)
    end

    h:command("settings")
    local sp = h.ns.app.view.settings.panel
    h:click_matching("Windows & HUD", sp)
    local expected = {
        "hub_scale", "raid_scale", "global_bg", "strategy_scale", "strategy_bg",
        "strategy_px", "cooldowns_bg", "timers_bg", "totems_bg", "lead_bar_bg",
    }
    for _, key in ipairs(expected) do
        local s = assert(sp.sliders[key], "missing slider: " .. key)
        local tb = assert(s.trench_border and s.trench_border.top and s.trench_border.top.color, key .. " trench border color")
        local wb = assert(s.well_border and s.well_border.top and s.well_border.top.color, key .. " well border color")
        assert(contrast_ratio(tb, C.panel) >= 3.0, string.format("%s trench rest border %.2f:1 < 3.0:1 on C.panel", key, contrast_ratio(tb, C.panel)))
        assert(contrast_ratio(tb, C.dark) >= 3.0, string.format("%s trench rest border %.2f:1 < 3.0:1 on C.dark", key, contrast_ratio(tb, C.dark)))
        assert(contrast_ratio(wb, C.panel) >= 3.0, string.format("%s well rest border %.2f:1 < 3.0:1 on C.panel", key, contrast_ratio(wb, C.panel)))
        assert(contrast_ratio(wb, C.dark) >= 3.0, string.format("%s well rest border %.2f:1 < 3.0:1 on C.dark", key, contrast_ratio(wb, C.dark)))

        -- Hover increases contrast to accent and leave restores rest border (>= 3.0:1).
        local rest_tb_cr = contrast_ratio(tb, C.panel)
        s.hit.scripts.OnEnter(s.hit)
        local hover_tb = s.trench_border.top.color
        assert(contrast_ratio(hover_tb, C.panel) > rest_tb_cr, key .. " trench hover border has higher contrast than rest")
        s.hit.scripts.OnLeave(s.hit)
        local after_tb = s.trench_border.top.color
        assert(contrast_ratio(after_tb, C.panel) >= 3.0 and after_tb[1] == C.edge[1], key .. " trench OnLeave restores C.edge")

        local rest_wb_cr = contrast_ratio(wb, C.panel)
        s.well.scripts.OnEnter(s.well)
        local hover_wb = s.well_border.top.color
        assert(contrast_ratio(hover_wb, C.panel) > rest_wb_cr, key .. " well hover border has higher contrast than rest")
        s.well.scripts.OnLeave(s.well)
        local after_wb = s.well_border.top.color
        assert(contrast_ratio(after_wb, C.panel) >= 3.0 and after_wb[1] == C.edge[1], key .. " well OnLeave restores C.edge")

        -- Drag end also restores trench border to C.edge.
        s.hit.scripts.OnMouseDown(s.hit, "LeftButton")
        s.hit.scripts.OnMouseUp(s.hit, "LeftButton")
        assert(s.trench_border.top.color[1] == C.edge[1], key .. " trench drag-end restores C.edge")
    end
end)

check("Directory News wraps long headlines clear of badges and opens an inline reader with Copy link and All news", function()
    local h, api, s = boot_measured()
    local UI = h.ns.UI
    local C = UI.kit.tokens.color
    local long_headline = "Major Warlock and Mage Shadow and Frost Tuning Arriving Before Molten Core Reset Next Tuesday"
    local long_body = table.concat({
        "Blizzard confirmed several spell scaling changes for Tuesday maintenance across raid encounters.",
        "Warlock Shadow Bolt threat multipliers drop slightly while Curse of Elements keeps its full raid uptime.",
        "Mage Frostbolt and Fireball coefficients stay balanced so both trees remain competitive in forty-player raids.",
        "Guild leads recommend checking resistance flasks and mana potions before Wednesday pulls begin.",
        "Additional hotfixes will roll out without a realm restart once raid telemetry finishes collecting.",
    }, " ")
    local fallback_summary = "Older news payload with no content or url field still reads cleanly."
    api.TigerQuartermasterNewsData = {news = {
        {
            id = "art-1",
            title = long_headline,
            summary = "Short summary of Tuesday class tuning.",
            content = long_body,
            url = "https://www.wowhead.com/news=99999",
            published_at = "2026-12-29T18:30:00Z",
            classes = {"warlock", "mage"},
        },
        {
            id = "art-2",
            title = "Legacy post without body or link",
            summary = fallback_summary,
            published_at = "2026-12-28T12:00:00Z",
            classes = {"warrior"},
        },
    }}

    open_folded(h, "News")
    local card1 = s.desk.slots[1]
    local card2 = s.desk.slots[2]
    assert(card1.frame:IsShown() and card2.frame:IsShown(), "both news cards shown")
    assert(card1.title.wrap == true, "news card headline wraps instead of clipping on 1 line")
    assert(card1.class_chip and card1.class_chip.frame:IsShown() and card1.class_chip.label.text == "Your class",
        "first card shows framed Your class chip")
    assert(card1.tag:IsShown() and card1.tag.text == "Dec 29",
        "first card shows clean date tag without middot: " .. tostring(card1.tag.text))
    local title_right = card1.title.point[4] + card1.title.w
    local chip_left = card1.class_chip.frame.point[4]
    local chip_right = chip_left + card1.class_chip.frame.width
    local tag_left = card1.tag.point[4]
    assert(title_right <= chip_left - 8, string.format("headline (%d) clears Your class chip (%d)", title_right, chip_left))
    assert(chip_right <= tag_left - 8, string.format("Your class chip (%d) clears date tag (%d) by 8u", chip_right, tag_left))
    local title_y = -card1.title.point[5]
    local body_y = -card1.body.point[5]
    assert(body_y >= title_y + 40, string.format("wrapped 2-line headline (%d) clears summary (%d)", title_y, body_y))
    assert(card1.frame.height > 68, "wrapped headline expands card height dynamically")
    assert(card1.card_btn and card1.card_btn:IsShown() and card1.card_btn.scripts.OnClick, "news card is clickable")
    assert(card2.tag:IsShown() and card2.tag.text == "Dec 28", "second card shows compact date badge")
    assert(not (card2.class_chip and card2.class_chip.frame:IsShown()), "non-matching card hides Your class chip")

    -- Click first card to open the inline Article Reader.
    card1.card_btn.scripts.OnClick(card1.card_btn)
    local bar = s.desk.slots[1]
    assert(bar.btn1.button:IsShown() and bar.btn1.label.text == "All news", "reader top bar shows All news")
    assert(bar.btn2.button:IsShown() and bar.btn2.label.text == "Copy link", "reader top bar shows Copy link for https url")

    local head = s.desk.slots[2]
    eq(head.title.text, long_headline)
    eq(head.title.color[1], C.ink[1])
    eq(head.body.text, "Dec 29", "reader header left shows clean date")
    eq(head.body.color[1], C.mut[1])
    assert(head.tag:IsShown() and head.tag.text == "Your class: Warlock, Mage",
        "reader header right shows class tags without middot: " .. tostring(head.tag.text))
    assert(head.body.point[4] + head.body.w <= head.tag.point[4] - 8, "reader header date clears right class tag")

    local reader_text = {}
    for i = 3, #s.desk.slots do
        local sl = s.desk.slots[i]
        if sl.frame:IsShown() and sl.body and sl.body:IsShown() then
            reader_text[#reader_text + 1] = sl.body.text
        end
    end
    local joined = table.concat(reader_text, " ")
    assert(joined:find("Shadow Bolt threat multipliers", 1, true), "reader renders full content body")
    assert(joined:find("raid telemetry finishes collecting", 1, true), "reader renders end of content body")

    -- Clicking Copy link populates the copy box with the article URL.
    bar.btn2.button.scripts.OnClick(bar.btn2.button)
    assert(s.desk.input_bar:IsShown(), "Copy link opens input bar")
    eq(s.desk.box:GetText(), "https://www.wowhead.com/news=99999")

    -- Long article scrolls smoothly while keeping All news and Copy link pinned and clear of input_bar.
    local max_bot = 0
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.frame.point then
            local bot = -sl.frame.point[5] + sl.frame.height
            if bot > max_bot then max_bot = bot end
        end
    end
    local body_h = UI.PAGE.H - UI.PAGE.ACTION_H - 6 - UI.PAGE.HEAD_UP
    assert(max_bot <= body_h - 68, "reader rows stay clear above open Copy link input bar")

    -- Clicking All news returns cleanly to the list and closes the copy bar.
    bar.btn1.button.scripts.OnClick(bar.btn1.button)
    assert(not s.desk.input_bar:IsShown(), "All news hides copy bar")
    assert(s.desk.slots[1].card_btn and s.desk.slots[1].card_btn:IsShown(), "All news returns to news card list")

    -- Click unread second article (now at slot 1 since art-1 moved to Read archive): falls back to summary and hides Copy link.
    s.desk.slots[1].card_btn.scripts.OnClick(s.desk.slots[1].card_btn)
    eq(s.desk.slots[1].btn1.label.text, "All news")
    assert(not s.desk.slots[1].btn2.button:IsShown(), "Copy link hidden when url is absent")
    eq(s.desk.slots[3].body.text, fallback_summary)

    -- Refreshing after selected article disappears falls back to the news list cleanly (all remaining read -> Read (1) auto-expanded, card at slot 2).
    api.TigerQuartermasterNewsData = {news = {api.TigerQuartermasterNewsData.news[1]}}
    s.desk.render()
    eq(s.desk.slots[1].row.meta.kind, "news_read_toggle", "all-read fallback shows auto-expanded Read (1) header")
    assert(s.desk.slots[2].card_btn and s.desk.slots[2].card_btn:IsShown(), "missing selected article falls back to list")

    -- Switching away from News resets selected article state.
    s.desk.slots[2].card_btn.scripts.OnClick(s.desk.slots[2].card_btn)
    eq(s.desk.slots[1].btn1.label.text, "All news")
    open_folded(h, "Directory")
    open_folded(h, "News")
    assert(s.desk.slots[1].card_btn and s.desk.slots[1].card_btn:IsShown(), "returning from another tab shows news list")
end)

check("HubPages purpose subtitles: WCAG AAA contrast, 1.07x real TTF fit, empty-state persistence, News reader fit, and zero row loss", function()
    local h, api, s = boot_measured()
    local UI = h.ns.UI
    local T = UI.kit.tokens
    local C = T.color

    local expected_subtitles = {
        Passport = "Your confirmed main's raid spec, 6-raid prized priority, enchants, and resistance gear.",
        Coach = "Your personal 28-day boss goals from Discord and recent raid trends.",
        Catalog = "Prized raid drops, class BiS rankings, season drop counts, and current guild owners.",
        Closeout = "End-of-raid officer checklist to finish loot delivery, stop bench timers, and upload records.",
        Simulator = "Preview how a credit change shifts your rank across Ordinary, Prized, and Offspec.",
        Duties = "Your personal boss assignments and raid macros from Discord #raid-strategies.",
        Summons = "Online guild raiders outside your current zone who still need a summon.",
        Bench = "Officer standby timers for 60-minute attendance credit, raid swaps, and 30-day bench rotation.",
        Autopsy = "Key turning points and ending healer mana from each analyzed boss pull.",
        Survival = "Your personal last five seconds before death, avoidable ticks, and unused defensives.",
        Market = "Auction House buyouts vs. reagent craft costs and disenchant values for raid prep.",
        Bank = "Shared guild bank stock plus your own characters' local bags and banks.",
        Lockouts = "Shared raid saves and open roles across guild characters this reset.",
        Bounties = "Dungeon and item goals matched with guildmates into five-player group runs.",
        Directory = "Confirmed mains, linked alts, raid crews, and guild profession gaps from Discord.",
        News = "WoW Forever class changes, server updates, and guild announcements.",
    }

    local view_names = {
        "Passport", "Coach", "Catalog", "Closeout", "Simulator", "Duties", "Summons", "Bench",
        "Autopsy", "Survival", "Market", "Bank", "Lockouts", "Bounties", "Directory", "News",
    }
    local many_mkt = {}
    for i = 1, 20 do
        many_mkt[i] = {item_id = 1000 + i, buyout = 11875000, craft_cost = 9845000, trend_pct = 5, savesByCrafting = 2030000}
    end
    api.TigerQuartermasterMarketData = {items = many_mkt}

    for _, view_name in ipairs(view_names) do
        open_folded(h, view_name)
        local sub = assert(s.desk.subtitle, "desk.subtitle exists on " .. view_name)
        assert(sub:IsShown(), view_name .. ": desk.subtitle is shown")
        eq(sub.text, expected_subtitles[view_name], view_name .. ": subtitle text")
        eq(sub.wrap, false, view_name .. ": subtitle disables word wrap")
        eq(sub.font_size, T.type.small.size, view_name .. ": subtitle uses T.type.small (11pt)")
        eq(sub.w, UI.PAGE.W, view_name .. ": subtitle width is 564u")
        eq(sub.point[4], 0, view_name .. ": subtitle x = 0")
        eq(sub.point[5], -35, view_name .. ": subtitle y = -35 (8u below title_cut at 26..27)")
        rgb_near(sub.color, C.mut, view_name .. ": subtitle uses C.mut")
        assert(wcag_contrast(sub.color, C.base) >= 8.5, view_name .. ": subtitle meets >= 8.5:1 WCAG AAA on C.base")
        local w107 = measure_ttf_width("QuartermasterSans-Regular.ttf", sub.text, T.type.small.size) * 1.07
        assert(w107 <= UI.PAGE.W, string.format("%s: subtitle 1.07x width %.2f exceeds %d", view_name, w107, UI.PAGE.W))
        eq(s.desk.body_h, 499, view_name .. ": desk.body_h is 499")
        local body_frame = s.desk.empty_card.frame.parent.parent
        eq(body_frame.point[5], -55, view_name .. ": body top sits at -55 below subtitle")
        eq(body_frame.height, 499, view_name .. ": body height is 499")
    end
    local frames_after_warmup = #api.frames
    for _, view_name in ipairs(view_names) do
        open_folded(h, view_name)
        s.desk.render()
    end
    eq(#api.frames, frames_after_warmup, "switching and re-rendering across all 16 subtitle views allocates zero frames")

    open_folded(h, "Market")
    local shown_mkt = 0
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() then shown_mkt = shown_mkt + 1 end
    end
    eq(shown_mkt, 16, "Market page 1 keeps 16 visible slots at BODY_H = 499")

    api.TigerQuartermasterMarketData = {items = {}, disenchant = {}}
    h.ns.Strategy.load({schema = 1, revision = "empty", nights = {}, my_nights = {}, strategies = {}})
    open_folded(h, "Market")
    assert(s.desk.subtitle:IsShown(), "empty Market keeps desk.subtitle shown")
    assert(s.desk.empty_card.frame:IsShown(), "empty Market shows empty_card")

    local bank_reagents = {}
    for i = 1, 50 do bank_reagents[i] = {item_id = 2000 + i, count = i} end
    api.TigerQuartermasterGuildBankData = {banks = {{character = "Banker", reagents = bank_reagents}}}
    s.db.local_inventory = {}
    open_folded(h, "Bank")
    eq(s.desk.subtitle.text, expected_subtitles.Bank)
    eq(s.desk.status.text, "1 to 14 of 50", "Bank keeps 14 clean data rows on page 1 at BODY_H = 499")

    api.TigerQuartermasterNewsData = {news = {{
        id = "n1",
        title = "Major Warlock and Mage Shadow and Frost Tuning Arriving Before Reset",
        summary = "Short summary of Tuesday class tuning.",
        content = table.concat({
            "Paragraph one explains warlock threat scaling across raid encounters.",
            "Paragraph two covers mage frostbolt and fireball balance in forty-player raids.",
            "Paragraph three notes resistance potions and mana preparation before pulls.",
            "Paragraph four details hotfix rollout without a realm restart.",
        }, "\n\n"),
        url = "https://www.wowhead.com/news=12345",
        published_at = "2026-12-30T12:00:00Z",
        classes = {"warlock"},
    }}}
    open_folded(h, "News")
    local sub_bottom_frame = 35 + T.type.small.line
    local body_top_frame = 55
    assert(35 - 27 >= 8, "subtitle clears title_cut bottom (27) by >= 8u")
    assert(sub_bottom_frame <= body_top_frame - 6, "subtitle line box clears body top by >= 6u (9u below 11pt em box)")
    local card = s.desk.slots[1]
    assert(card.frame:IsShown() and -card.frame.point[5] == 0, "first news_card starts at top of list_area (frame y = 55)")
    card.card_btn.scripts.OnClick(card.card_btn)
    local bar = s.desk.slots[1]
    local head = s.desk.slots[2]
    local para1 = s.desk.slots[3]
    assert(bar.frame:IsShown() and head.frame:IsShown() and para1.frame:IsShown(), "reader bar, head, and body visible")
    eq(-bar.frame.point[5], 0, "pinned news_bar sits at list_area y = 0 (frame y = 55, clear of subtitle y = 35..49)")
    assert(-head.frame.point[5] >= bar.frame.height, "news_head sits below pinned news_bar")
    assert(-para1.frame.point[5] >= -head.frame.point[5] + head.frame.height + 6, "news_body sits below news_head with 6u gap")
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.frame.point then
            assert(-sl.frame.point[5] + sl.frame.height <= s.desk.body_h, "News reader row fits inside BODY_H = 499")
        end
    end
    bar.btn2.button.scripts.OnClick(bar.btn2.button)
    assert(s.desk.input_bar:IsShown(), "Copy link opens input_bar")
    local input_top_frame = UI.PAGE.H - 32 - 54
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.frame.point then
            local bot_frame = body_top_frame + (-sl.frame.point[5]) + sl.frame.height
            assert(bot_frame <= input_top_frame - 12, "News reader row clears open input_bar by >= 12u")
        end
    end
end)

check("Market raid-list vs picked-boss header, filter button, and multi-boss consumable deduplication", function()
    local h, api, s = boot_measured()
    local T = h.ns.UI.kit.tokens

    h.ns.Strategy.load({
        schema = 1,
        revision = "mkt-dedupe",
        nights = {{key = "wednesday", label = "Wednesday"}},
        my_nights = {"wednesday"},
        strategies = {
            {
                id = 1, night = "wednesday", boss = "Anara Chillwind", boss_key = "anara",
                phases = {{name = "Pull", lines = {"Spread"}}},
                pull_check = {
                    consumables = {"Greater Fire Protection Potion", "Major Mana Potion", "Elixir of Fire Power"},
                    consumable_ids = {
                        {name = "Greater Fire Protection Potion", item_id = 13457},
                        {name = "Major Mana Potion", item_id = 13444},
                        {name = "Elixir of Fire Power", item_id = 6373},
                    },
                },
            },
            {
                id = 2, night = "wednesday", boss = "Sulfuron Harbinger", boss_key = "sulfuron",
                phases = {{name = "Pull", lines = {"Interrupt"}}},
                pull_check = {
                    consumables = {"Greater Fire Protection Potion", "Major Mana Potion", "Flask of Supreme Power"},
                    consumable_ids = {
                        {name = "Greater Fire Protection Potion", item_id = 13457},
                        {name = "Major Mana Potion", item_id = 13444},
                        {name = "Flask of Supreme Power", item_id = 13512},
                    },
                },
            },
        },
    })
    local prev_count = api.GetItemCount
    api.GetItemCount = function(id) return id == 13457 and 3 or 0 end
    api.TigerQuartermasterMarketData = {
        items = {
            {item_id = 13457, item_name = "Greater Fire Protection Potion", buyout = 50000},
            {item_id = 13444, item_name = "Major Mana Potion", buyout = 40000},
            {item_id = 6373, item_name = "Elixir of Fire Power", buyout = 20000},
            {item_id = 13512, item_name = "Flask of Supreme Power", buyout = 900000},
            {item_id = 20520, item_name = "Dark Rune", buyout = 80000},
        },
    }

    s.app.strategy_pick = nil
    s.market_mode = "boss"
    open_folded(h, "Market")
    local hero = s.desk.slots[1]
    eq(hero.hero.text, "1 of 4", "deduplicated in_bags_n of boss_total across all bosses")
    eq(hero.body.text, "raid consumables in your bags", "unpicked Market hero omits first boss name")
    assert(not hero.body.text:find("Anara Chillwind", 1, true), "must not attribute full raid list to first boss")
    eq(hero.btn2.label.text, "Raid list", "unpicked middle filter button says Raid list")
    local raid_list_w = measure_ttf_width("QuartermasterSans-SemiBold.ttf", "Raid list", T.type.action.size) * 1.07
    assert(raid_list_w <= hero.btn2.label.w, string.format("Raid list 1.07x width %.2f fits btn2 label %.1f", raid_list_w, hero.btn2.label.w))
    local price_rows = 0
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.price then
            price_rows = price_rows + 1
        end
    end
    eq(price_rows, 4, "Raid list mode renders 4 unique raid consumables with zero duplicates")

    s.app.strategy_pick = {night = "wednesday", boss_key = "sulfuron", id = 2}
    s.desk.render()
    eq(hero.hero.text, "1 of 3", "picked boss counts only Sulfuron Harbinger's 3 consumables")
    eq(hero.body.text, "in your bags for Sulfuron Harbinger", "picked boss hero names Sulfuron Harbinger")
    eq(hero.btn2.label.text, "For this boss", "picked middle filter button says For this boss")
    local boss_btn_w = measure_ttf_width("QuartermasterSans-SemiBold.ttf", "For this boss", T.type.action.size) * 1.07
    assert(boss_btn_w <= hero.btn2.label.w, string.format("For this boss 1.07x width %.2f fits btn2 label %.1f", boss_btn_w, hero.btn2.label.w))
    local picked_rows = 0
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.price then
            picked_rows = picked_rows + 1
        end
    end
    eq(picked_rows, 3, "For this boss mode renders Sulfuron Harbinger's 3 consumables")

    s.app.strategy_pick = nil
    s.market_mode = nil
    api.GetItemCount = prev_count
end)

check("Market Bank column shows dash when unsynced and sums guild bank counts in bold green when populated", function()
    local h, api, s = boot_measured()
    local T = h.ns.UI.kit.tokens
    local C = T.color

    api.TigerQuartermasterMarketData = {
        items = {
            {item_id = 13458, item_name = "Greater Nature Protection Potion", buyout = 11875000, craft_cost = 9845000, trend_pct = 12},
            {item_id = 13444, item_name = "Major Mana Potion", buyout = 45000, craft_cost = 52000, trend_pct = -4},
        },
        disenchant = {},
    }

    api.TigerQuartermasterGuildBankData = {banks = {}}
    open_folded(h, "Market")
    local hdr, r1, r2
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta then
            if sl.row.meta.kind == "section" then hdr = sl end
            if sl.row.meta.price then
                if not r1 then r1 = sl else r2 = sl end
            end
        end
    end
    assert(hdr and r1 and r2, "Market header and two price rows rendered")
    eq(hdr.cols[3].text, "Guild", "column 3 header is Guild")
    eq(hdr.cols[3].justify, "RIGHT", "Guild header is right-aligned")
    eq(r1.cols[3].text, "-", "unsynced guild bank renders dash")
    eq(r1.cols[3].justify, "RIGHT", "Guild value is right-aligned")
    eq(r1.cols[3].weight, T.type.body.weight, "unsynced dash uses regular weight")
    rgb_near(r1.cols[3].color, C.dim, "unsynced dash uses C.dim")
    contains(page(s, "Market"), "Guild -")

    api.TigerQuartermasterGuildBankData = {
        banks = {
            {character = "BankAltOne", reagents = {{item_id = 13458, count = 14}}},
            {character = "BankAltTwo", reagents = {{item_id = 13458, count = 26}}},
        },
    }
    s.desk.render()
    eq(r1.cols[3].text, "40", "sums 14 + 26 across guild bank entries")
    assert((r1.cols[3].weight or 0) >= 600, "positive Guild count uses bold SemiBold weight")
    rgb_near(r1.cols[3].color, C.ok, "positive Guild count uses C.ok green")
    eq(r2.cols[3].text, "0", "absent item with synced guild bank renders 0")
    eq(r2.cols[3].weight, T.type.body.weight, "zero Guild count uses regular weight")
    rgb_near(r2.cols[3].color, C.mut, "zero Guild count uses C.mut")
    contains(page(s, "Market"), "Guild 40")
    contains(page(s, "Market"), "Guild 0")
end)

check("Review #1: Market deduplication refreshes bags, price, quality from later boss item_id and avoids duplicate All rows", function()
    local h, api, s = boot_measured()
    h.ns.Strategy.load({
        schema = 1,
        revision = "mkt-late-id",
        nights = {{key = "wednesday", label = "Wednesday"}},
        my_nights = {"wednesday"},
        strategies = {
            {
                id = 1, night = "wednesday", boss = "Anara Chillwind", boss_key = "anara",
                phases = {{name = "Pull", lines = {"Spread"}}},
                pull_check = {
                    consumables = {"Major Mana Potion"},
                    consumable_ids = {},
                },
            },
            {
                id = 2, night = "wednesday", boss = "Sulfuron Harbinger", boss_key = "sulfuron",
                phases = {{name = "Pull", lines = {"Interrupt"}}},
                pull_check = {
                    consumables = {"Major Mana Potion"},
                    consumable_ids = {{name = "Major Mana Potion", item_id = 13444}},
                },
            },
        },
    })
    local prev_info, prev_instant, prev_count = api.GetItemInfo, api.GetItemInfoInstant, api.GetItemCount
    api.GetItemInfoInstant = function(ref)
        if ref == 13444 then return 13444, "Consumable", "Potion", "", 134851, 0, 1 end
        return nil
    end
    api.GetItemInfo = function(ref)
        if ref == 13444 then return "Major Mana Potion", "|Hitem:13444|h[Major Mana Potion]|h", 2, 55, 49, "Consumable", "Potion", 5, "", 134851 end
        return nil
    end
    api.GetItemCount = function(ref)
        return ref == 13444 and 7 or 0
    end
    api.TigerQuartermasterMarketData = {
        items = {{item_id = 13444, item_name = "Major Mana Potion", buyout = 50000}},
        disenchant = {},
    }
    s.app.strategy_pick = nil
    s.market_mode = "all"
    open_folded(h, "Market")
    local hero = s.desk.slots[1]
    eq(hero.hero.text, "1 of 1", "late boss item_id updates hero bag count to 1 of 1")
    local rows = {}
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.price then
            rows[#rows + 1] = sl
        end
    end
    eq(#rows, 1, "Market All mode renders exactly one Major Mana Potion row")
    eq(rows[1].cols[2].text, "7", "late boss item_id refreshes Bags count")
    eq(rows[1].cols[4].text, "5g", "late boss item_id refreshes Buy price")
    eq(rows[1].row.meta.quality, 2, "late boss item_id refreshes item quality")

    -- Neither boss has item_id: All mode still skips duplicate other_rows by case-insensitive item name.
    h.ns.Strategy.load({
        schema = 1,
        revision = "mkt-no-id",
        nights = {{key = "wednesday", label = "Wednesday"}},
        my_nights = {"wednesday"},
        strategies = {
            {
                id = 1, night = "wednesday", boss = "Anara Chillwind", boss_key = "anara",
                phases = {{name = "Pull", lines = {"Spread"}}},
                pull_check = {consumables = {"major mana potion"}, consumable_ids = {}},
            },
        },
    })
    api.TigerQuartermasterMarketData = {
        items = {
            {item_id = 13444, item_name = "Major Mana Potion", buyout = 50000},
            {item_id = 20520, item_name = "Dark Rune", buyout = 80000},
        },
        disenchant = {},
    }
    s.desk.render()
    local no_id_rows = {}
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.price then
            no_id_rows[#no_id_rows + 1] = sl
        end
    end
    eq(#no_id_rows, 2, "All mode skips duplicate feed item already present in boss_rows by name")

    api.GetItemInfo, api.GetItemInfoInstant, api.GetItemCount = prev_info, prev_instant, prev_count
    s.market_mode = nil
end)

check("Review #2: News article paragraphs and 6-card list never overflow BODY_H = 508 at 1.07x shipped TTF widths", function()
    local h, api, s = boot_measured()
    local T = h.ns.UI.kit.tokens

    -- Upgrade every FontString in this hub to measure real 1.07x shipped TTF wrapping heights.
    local function attach_ttf_measure(fs)
        if not fs or fs._ttf107_patched then return end
        fs._ttf107_patched = true
        local function face_for(f)
            local bold = (f.weight and f.weight >= 600) or (f.font_path and f.font_path:find("Bold"))
            return bold and "QuartermasterSans-SemiBold.ttf" or "QuartermasterSans-Regular.ttf"
        end
        function fs:GetUnboundedStringWidth()
            return measure_ttf_width(face_for(self), self.text or "", self.font_size or T.type.body.size) * 1.07
        end
        function fs:GetStringHeight()
            local sz = self.font_size or T.type.body.size
            local line_h = sz >= 16 and 20 or (sz <= 11 and 14 or 16)
            local txt = tostring(self.text or ""):gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "")
            if txt == "" then return 0 end
            if not self.wrap or not self.w or self.w <= 0 then return line_h end
            local face = face_for(self)
            local space_w = measure_ttf_width(face, " ", sz) * 1.07
            local lines = 0
            for seg in (txt .. "\n"):gmatch("([^\n]*)\n") do
                if seg == "" then
                    lines = lines + 1
                else
                    local used = 0
                    lines = lines + 1
                    for word in seg:gmatch("%S+") do
                        local ww = measure_ttf_width(face, word, sz) * 1.07
                        if used > 0 and used + space_w + ww > self.w then
                            lines = lines + 1
                            used = ww
                        else
                            used = used > 0 and (used + space_w + ww) or ww
                        end
                    end
                end
            end
            if self.max_lines and self.max_lines > 0 and lines > self.max_lines then lines = self.max_lines end
            return lines * line_h
        end
        local orig_max = fs.SetMaxLines
        function fs:SetMaxLines(n)
            self.max_lines = n
            if orig_max then orig_max(self, n) end
        end
    end
    local function patch_all_fonts()
        for _, fr in ipairs(api.frames) do
            for _, fs in ipairs(fr.fonts or {}) do attach_ttf_measure(fs) end
        end
    end

    local repro_body = ("WoW "):rep(80) .. ("Welcome to the World of Warcraft! "):rep(27) .. ("WoW "):rep(80):sub(1, -2)
    api.TigerQuartermasterNewsData = {news = {{
        id = "repro-wow",
        title = "Patch note",
        summary = "Short summary.",
        content = repro_body .. "\n\n" .. repro_body,
        url = "https://example.org/repro",
        published_at = "2026-12-29T18:30:00Z",
        classes = {"warlock"},
    }}}
    open_folded(h, "News")
    patch_all_fonts()
    s.desk.render()
    s.desk.slots[1].card_btn.scripts.OnClick(s.desk.slots[1].card_btn)
    patch_all_fonts()
    s.desk.render()

    local seen_rows = {}
    local page_count = 0
    while true do
        page_count = page_count + 1
        assert(page_count <= 20, "article pagination must terminate")
        for _, sl in ipairs(s.desk.slots) do
            if sl.frame:IsShown() and sl.frame.point then
                local bot = -sl.frame.point[5] + sl.frame.height
                assert(bot <= s.desk.body_h,
                    string.format("News article page %d slot ends at %d > %d", page_count, bot, s.desk.body_h))
                if sl.row and sl.row.meta and sl.row.meta.kind == "news_body" then
                    seen_rows[#seen_rows + 1] = sl.row.meta.text
                end
            end
        end
        if not (s.desk.next_btn.button:IsShown() and s.desk.next_btn.button:IsEnabled()) then break end
        s.desk.next_btn.button.scripts.OnClick(s.desk.next_btn.button)
        patch_all_fonts()
    end
    assert(page_count >= 2, "wide WoW repro article spans at least 2 pages at 1.07x TTF")
    local expected_bodies = 0
    for _, r in ipairs(s.desk.data_rows) do
        if r.meta and r.meta.kind == "news_body" then expected_bodies = expected_bodies + 1 end
    end
    eq(#seen_rows, expected_bodies, "article pagination preserves every paragraph without skipping or repeating")

    -- Step back to page 1 cleanly.
    while s.desk.prev_btn.button:IsShown() and s.desk.prev_btn.button:IsEnabled() do
        s.desk.prev_btn.button.scripts.OnClick(s.desk.prev_btn.button)
        for _, sl in ipairs(s.desk.slots) do
            if sl.frame:IsShown() and sl.frame.point then
                local bot = -sl.frame.point[5] + sl.frame.height
                assert(bot <= s.desk.body_h, string.format("News article back-page slot ends at %d > %d", bot, s.desk.body_h))
            end
        end
    end
    eq(s.desk.offset, 0, "Back paging returns to offset 0")

    -- 6-card News list reproduction.
    local six_cards = {}
    for ci = 1, 6 do
        six_cards[ci] = {
            id = "card-" .. ci,
            title = "WoW Weekly Raid Update " .. ci .. " for Guild Members",
            summary = ("WoW "):rep(34) .. "card " .. ci,
            published_at = "2026-12-2" .. tostring(ci) .. "T12:00:00Z",
            classes = {"warlock"},
        }
    end
    api.TigerQuartermasterNewsData = {news = six_cards}
    open_folded(h, "News")
    patch_all_fonts()
    s.desk.render()

    local seen_cards, card_pages = {}, 0
    while true do
        card_pages = card_pages + 1
        assert(card_pages <= 10, "6-card News list pagination must terminate")
        for _, sl in ipairs(s.desk.slots) do
            if sl.frame:IsShown() and sl.frame.point then
                local bot = -sl.frame.point[5] + sl.frame.height
                assert(bot <= s.desk.body_h,
                    string.format("6-card News list page %d slot ends at %d > %d", card_pages, bot, s.desk.body_h))
                if sl.row and sl.row.meta and sl.row.meta.kind == "news_card" then
                    seen_cards[#seen_cards + 1] = sl.row.meta.headline
                end
            end
        end
        if not (s.desk.next_btn.button:IsShown() and s.desk.next_btn.button:IsEnabled()) then break end
        s.desk.next_btn.button.scripts.OnClick(s.desk.next_btn.button)
        patch_all_fonts()
    end
    eq(#seen_cards, 6, "6-card News list displays all 6 cards across pages without skipping or repeating")
    while s.desk.prev_btn.button:IsShown() and s.desk.prev_btn.button:IsEnabled() do
        s.desk.prev_btn.button.scripts.OnClick(s.desk.prev_btn.button)
    end
    eq(s.desk.offset, 0, "6-card News list Back paging returns to offset 0")
end)

check("Review #3 & #6: News Copy link normalizes legacy doubled pipes, rejects invalid authorities, and counts UTF-8 codepoints", function()
    local h, api, s = boot_measured()
    local utf8_url = "https://example.org/" .. ("é"):rep(150)
    local overlong_utf8_url = "https://example.org/" .. ("é"):rep(281)
    api.TigerQuartermasterNewsData = {news = {
        {id = "p-enc", title = "Encoded pipe", summary = "s", content = "c", url = "https://example.org/a%7Cb"},
        {id = "p-dbl", title = "Legacy double pipe", summary = "s", content = "c", url = "https://example.org/a||b"},
        {id = "p-lone", title = "Lone pipe", summary = "s", content = "c", url = "https://example.org/a|b"},
        {id = "bad-q", title = "Query host", summary = "s", content = "c", url = "https://?"},
        {id = "bad-creds", title = "User pass host", summary = "s", content = "c", url = "https://user:pass@host"},
        {id = "bad-at", title = "Empty creds host", summary = "s", content = "c", url = "https://@host"},
        {id = "bad-dot", title = "Dot host", summary = "s", content = "c", url = "https://.."},
        {id = "utf8-ok", title = "UTF-8 170 codepoints", summary = "s", content = "c", url = utf8_url},
        {id = "utf8-long", title = "UTF-8 301 codepoints", summary = "s", content = "c", url = overlong_utf8_url},
    }}
    open_folded(h, "News")

    local function open_article(aid)
        s.news_selected_id = aid
        s.desk.offset = 0
        s.desk.render()
        return s.desk.slots[1]
    end

    local bar_enc = open_article("p-enc")
    assert(bar_enc.btn2.button:IsShown(), "percent-encoded pipe URL shows Copy link")
    bar_enc.btn2.button.scripts.OnClick(bar_enc.btn2.button)
    eq(s.desk.box:GetText(), "https://example.org/a%7Cb")

    local bar_dbl = open_article("p-dbl")
    assert(bar_dbl.btn2.button:IsShown(), "legacy doubled-pipe URL shows Copy link")
    bar_dbl.btn2.button.scripts.OnClick(bar_dbl.btn2.button)
    eq(s.desk.box:GetText(), "https://example.org/a%7Cb", "Copy link normalizes legacy || to %7C")

    for _, bad_id in ipairs({"p-lone", "bad-q", "bad-creds", "bad-at", "bad-dot", "utf8-long"}) do
        local bar = open_article(bad_id)
        assert(not bar.btn2.button:IsShown(), "Copy link must hide for invalid URL: " .. bad_id)
    end

    local bar_utf8 = open_article("utf8-ok")
    assert(bar_utf8.btn2.button:IsShown(), "170-codepoint UTF-8 URL (>300 bytes) shows Copy link")
    bar_utf8.btn2.button.scripts.OnClick(bar_utf8.btn2.button)
    eq(s.desk.box:GetText(), utf8_url)
end)

check("Review #4: All 7 Market columns fit Greater Shadow Protection Potion, 1600/100000 Bank counts, 123457g savings, and +1000% trend at 1.07x TTF", function()
    local h, api, s = boot_measured()
    local T = h.ns.UI.kit.tokens
    local prev_info, prev_count, prev_bank = api.GetItemInfo, api.GetItemCount, api.TigerQuartermasterGuildBankData
    api.GetItemInfo = function(id)
        if id == 13459 then return "Greater Shadow Protection Potion", "|Hitem:13459|h[Greater Shadow Protection Potion]|h", 1, 60, 60, "Consumable", "Potion", 5, "", 134804 end
        if id == 13461 then return "Greater Arcane Protection Potion", "|Hitem:13461|h[Greater Arcane Protection Potion]|h", 1, 60, 60, "Consumable", "Potion", 5, "", 134804 end
        if id == 13458 then return "Greater Nature Protection Potion", "|Hitem:13458|h[Greater Nature Protection Potion]|h", 1, 60, 60, "Consumable", "Potion", 5, "", 134804 end
        return prev_info(id)
    end
    api.GetItemCount = function(id)
        if id == 13459 then return 1600 end
        if id == 13461 then return 100000 end
        if id == 13458 then return 999 end
        return 0
    end
    api.TigerQuartermasterGuildBankData = {
        banks = {
            {character = "BankA", reagents = {{item_id = 13459, count = 1600}, {item_id = 13461, count = 100000}, {item_id = 13458, count = 500000}}},
            {character = "BankB", reagents = {{item_id = 13458, count = 500000}}},
        },
    }
    api.TigerQuartermasterMarketData = {
        items = {
            {item_id = 13459, buyout = 1234580000, craft_cost = 10000, savesByCrafting = 1234570000, trend_pct = 1000},
            {item_id = 13461, buyout = 99999900, craft_cost = 99000000, savesByCrafting = 999900, trend_pct = 999},
            {item_id = 13458, buyout = 12345688000, craft_cost = 10000, savesByCrafting = 12345678000, trend_pct = -1000},
        },
        disenchant = {},
    }
    s.app.strategy_pick = nil
    s.market_mode = "all"
    open_folded(h, "Market")

    local hdr, rows = nil, {}
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta then
            if sl.row.meta.kind == "section" and sl.row.meta.cols and #sl.row.meta.cols == 7 then hdr = sl end
            if sl.row.meta.price then rows[#rows + 1] = sl end
        end
    end
    assert(hdr and #rows == 3, "Market header and 3 extreme-value rows rendered")
    local col_names = {"Item", "Bags", "Guild", "Buy", "Craft", "7 days", "Best price"}
    local issues = {}
    local function check_col(fs, label)
        local face = ((fs.weight or 400) >= 600) and "QuartermasterSans-SemiBold.ttf" or "QuartermasterSans-Regular.ttf"
        local w107 = measure_ttf_width(face, fs.text, fs.font_size or T.type.body.size) * 1.07
        if w107 > fs.w then
            issues[#issues + 1] = string.format("%s ('%s'): %.2f > %.1f", label, tostring(fs.text), w107, fs.w)
        end
    end
    for ci = 1, 7 do check_col(hdr.cols[ci], "hdr " .. col_names[ci]) end
    for ri, sl in ipairs(rows) do
        assert(sl.icon.point[4] + sl.icon.w <= sl.cols[1].point[4] - 2, "icon clearance >= 2u")
        for ci = 1, 7 do
            eq(hdr.cols[ci].point[4], sl.cols[ci].point[4])
            eq(hdr.cols[ci].w, sl.cols[ci].w)
            check_col(sl.cols[ci], "r" .. ri .. " " .. col_names[ci])
        end
        for ci = 1, 6 do
            assert(sl.cols[ci + 1].point[4] - (sl.cols[ci].point[4] + sl.cols[ci].w) >= 3, "gutter " .. ci .. " >= 3u")
        end
        assert(sl.cols[7].point[4] + sl.cols[7].w <= h.ns.UI.PAGE.W - 4, "right margin >= 4u")
    end
    assert(#issues == 0, "Market 1.07x TTF overflow: " .. table.concat(issues, "; "))
    eq(rows[1].cols[1].text, "Greater Shadow Protection Potion")
    eq(rows[1].cols[2].text, "1.6k")
    eq(rows[1].cols[3].text, "1.6k")
    eq(rows[1].cols[6].text, ">999%")
    eq(rows[1].cols[7].text, "Craft (save 123kg)")
    eq(rows[2].cols[2].text, "100k")
    eq(rows[2].cols[3].text, "100k")
    eq(rows[2].cols[4].text, "9999g 99s")
    eq(rows[2].cols[7].text, "Craft (save 99g 99s)")
    eq(rows[3].cols[3].text, "1m")
    eq(rows[3].cols[7].text, "Craft (save 1mg)")
    contains(page(s, "Market"), "Guild 1600")
    contains(page(s, "Market"), "Guild 100000")

    api.GetItemInfo, api.GetItemCount, api.TigerQuartermasterGuildBankData = prev_info, prev_count, prev_bank
    s.market_mode = nil
end)

check("Review #5: Lua News paragraph splitting and headline truncation keep every UTF-8 sequence intact", function()
    local h, api, s = boot_measured()
    local function is_valid_utf8(str)
        local i, n = 1, #str
        while i <= n do
            local b = str:byte(i)
            if b < 128 then
                i = i + 1
            elseif b >= 194 and b <= 223 then
                local b2 = str:byte(i + 1)
                if not b2 or b2 < 128 or b2 >= 192 then return false, i end
                i = i + 2
            elseif b >= 224 and b <= 239 then
                local b2, b3 = str:byte(i + 1), str:byte(i + 2)
                if not b2 or not b3 or b2 < 128 or b2 >= 192 or b3 < 128 or b3 >= 192 then return false, i end
                i = i + 3
            elseif b >= 240 and b <= 244 then
                local b2, b3, b4 = str:byte(i + 1), str:byte(i + 2), str:byte(i + 3)
                if not b2 or not b3 or not b4 or b2 < 128 or b2 >= 192 or b3 < 128 or b3 >= 192 or b4 < 128 or b4 >= 192 then return false, i end
                i = i + 4
            else
                return false, i
            end
        end
        return true
    end

    local body_2byte = ("a"):rep(319) .. "ézzz"
    local body_4byte = ("b"):rep(318) .. "🐯zzz"
    local long_utf8_title = ("A"):rep(110) .. ("é"):rep(40)
    api.TigerQuartermasterNewsData = {news = {
        {id = "u-2b", title = long_utf8_title, summary = "Short.", content = body_2byte .. "\n" .. body_4byte, published_at = "2026-12-29T12:00:00Z"},
    }}
    open_folded(h, "News")
    local card_title = s.desk.slots[1].title.text
    local ok_t, pos_t = is_valid_utf8(card_title)
    assert(ok_t, "truncated news card headline has invalid UTF-8 at byte " .. tostring(pos_t))

    s.desk.slots[1].card_btn.scripts.OnClick(s.desk.slots[1].card_btn)
    local paras = {}
    for _, r in ipairs(s.desk.data_rows) do
        if r.meta and r.meta.kind == "news_body" then
            local ok_p, pos_p = is_valid_utf8(r.meta.text)
            assert(ok_p, "news_body paragraph has invalid UTF-8 at byte " .. tostring(pos_p))
            paras[#paras + 1] = r.meta.text
        end
    end
    local joined = table.concat(paras, "")
    assert(joined:find("ézzz", 1, true), "2-byte UTF-8 sequence 'ézzz' preserved intact across paragraph split")
    assert(joined:find("🐯zzz", 1, true), "4-byte UTF-8 sequence '🐯zzz' preserved intact across paragraph split")
end)

check("Review R2 #1 & #2: Mouse wheel clears stale page stack and valid_news_url accepts IPv6, IDN, and trailing-dot FQDNs", function()
    local h, api, s = boot_measured()
    local items = {}
    for i = 1, 20 do
        items[i] = {id = "n" .. i, title = "Article " .. i, summary = "Short summary " .. i, published_at = "2026-12-29T12:00:00Z"}
    end
    api.TigerQuartermasterNewsData = {news = items}
    open_folded(h, "News")
    eq(s.desk.offset, 0, "News opens at offset 0")
    local first_page_n = s.desk.shown_data
    assert(first_page_n >= 4, "News page 1 shows multiple cards")
    s.desk.next_btn.button.scripts.OnClick(s.desk.next_btn.button)
    eq(s.desk.offset, first_page_n, "Next advances to page 2")
    s.desk.frame.scripts.OnMouseWheel(s.desk.frame, -1)
    eq(s.desk.offset, first_page_n + 1, "Wheel down shifts offset by 1")
    s.desk.prev_btn.button.scripts.OnClick(s.desk.prev_btn.button)
    eq(s.desk.offset, 1, "Previous after wheel down lands on offset 1 without skipping item " .. (first_page_n + 1))

    local reagents = {}
    for i = 1, 40 do
        reagents[i] = {item_id = 1000 + i, count = i}
    end
    api.TigerQuartermasterGuildBankData = {banks = {{character = "Vault", reagents = reagents}}}
    open_folded(h, "Bank")
    eq(s.desk.offset, 0, "Bank opens at offset 0")
    s.desk.next_btn.button.scripts.OnClick(s.desk.next_btn.button)
    eq(s.desk.offset, 14, "Bank Next advances to row 15 (offset 14)")
    s.desk.frame.scripts.OnMouseWheel(s.desk.frame, -1)
    eq(s.desk.offset, 15, "Bank wheel down advances to row 16 (offset 15)")
    s.desk.prev_btn.button.scripts.OnClick(s.desk.prev_btn.button)
    eq(s.desk.offset, 1, "Bank Previous after wheel down lands on offset 1 (rows 2..15) without skipping row 15")

    local accepted = {
        "https://[2001:db8::1]/news",
        "https://[2001:db8::1]:8443/news",
        "https://café.example/news",
        "https://example.org./news",
    }
    local rejected = {
        "https://[bad]/news",
        "https://[1:2]/news",
        "https://[:::]/news",
        "https://example.org:/news",
        "https://example.org:0/news",
        "https://./news",
        "https://../news",
        "https://?",
        "https://user:pass@host/news",
    }
    local news_list = {}
    for i, u in ipairs(accepted) do
        news_list[#news_list + 1] = {id = "ok" .. i, title = "OK " .. i, summary = "Body", url = u, published_at = "2026-12-29T12:00:00Z"}
    end
    for i, u in ipairs(rejected) do
        news_list[#news_list + 1] = {id = "bad" .. i, title = "Bad " .. i, summary = "Body", url = u, published_at = "2026-12-29T12:00:00Z"}
    end
    api.TigerQuartermasterNewsData = {news = news_list}
    open_folded(h, "News")
    for i, u in ipairs(accepted) do
        s.news_selected_id = "ok" .. i
        s.desk.render()
        local copy_act
        for _, r in ipairs(s.desk.rows) do
            if r.meta and r.meta.kind == "news_bar" then copy_act = r.meta.copy_action end
        end
        assert(type(copy_act) == "function", "accepted URL shows Copy link: " .. u)
    end
    for i, u in ipairs(rejected) do
        s.news_selected_id = "bad" .. i
        s.desk.render()
        local copy_act
        for _, r in ipairs(s.desk.rows) do
            if r.meta and r.meta.kind == "news_bar" then copy_act = r.meta.copy_action end
        end
        assert(copy_act == nil, "rejected URL hides Copy link: " .. u)
    end
end)

check("Real Guild Bank vault scanning: multi-tab, 98-slot default, dedup, consumables in Market Bank column, and officer gate", function()
    local h, api, s = boot_measured()
    local queried = {}
    local vault = {
        [1] = {
            [1] = {id = 13512, count = 14}, -- Flask of Supreme Power (consumable)
            [2] = {id = 13512, count = 6},  -- second stack sums to 20
            [98] = {id = 20520, count = 40}, -- slot 98 (MAX_GUILDBANK_SLOTS_PER_TAB is nil on Forever 16001)
        },
        [2] = {
            [1] = {id = 99999, count = 50}, -- non-viewable tab must be skipped
        },
        [3] = {
            [5] = {id = 10646, count = 150000}, -- Goblin Sapper Charge, clamped to 100000
        },
    }
    api.C_GuildBank = {IsGuildBankEnabled = function() return true end}
    api.MAX_GUILDBANK_SLOTS_PER_TAB = nil
    api.Enum = {TooltipDataType = {Item = 0}, PlayerInteractionType = {GuildBanker = 10}}
    api.GetNumGuildBankTabs = function() return 3 end
    api.GetGuildBankTabInfo = function(tab)
        if tab == 2 then return "Officers Only", 1, false, false end
        return "Tab " .. tostring(tab), 1, true, true
    end
    api.QueryGuildBankTab = function(tab) queried[#queried + 1] = tab end
    api.GetGuildBankItemInfo = function(tab, slot)
        local cell = vault[tab] and vault[tab][slot]
        if cell then return 134800, cell.count, false, false end
        return nil, 0, false, false
    end
    api.GetGuildBankItemLink = function(tab, slot)
        local cell = vault[tab] and vault[tab][slot]
        if cell then return "|cffffffff|Hitem:" .. tostring(cell.id) .. ":0|h[Item]|h|r" end
    end

    -- Open via PLAYER_INTERACTION_MANAGER_FRAME_SHOW (GuildBanker == 10): queries viewable tabs sequentially (1 then 3).
    h:fire("PLAYER_INTERACTION_MANAGER_FRAME_SHOW", 10)
    eq(#queried, 1, "first viewable tab 1 queried on open")
    eq(queried[1], 1)
    assert(not s.db.guild_bank, "waits for viewable tabs to load before queuing")
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    eq(#queried, 2, "second viewable tab 3 queried after tab 1 completes (non-viewable tab 2 skipped)")
    eq(queried[2], 3)
    assert(not s.db.guild_bank, "waits for second viewable tab before queuing")
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    eq(#s.db.guild_bank.queue, 1, "initial guild bank scan queued once")
    local first_id = s.db.guild_bank.queue[1].id
    local regs = s.db.guild_bank.queue[1].reagents
    eq(#regs, 3, "non-viewable tab 2 skipped; 3 unique items scanned across tabs 1 and 3")
    eq(regs[1].item_id, 10646); eq(regs[1].count, 100000, "count clamped at 100000")
    eq(regs[2].item_id, 13512); eq(regs[2].count, 20, "stacks summed across slots")
    eq(regs[3].item_id, 20520); eq(regs[3].count, 40, "slot 98 read when MAX_GUILDBANK_SLOTS_PER_TAB is nil")

    -- Repeated GUILDBANKBAGSLOTS_CHANGED burst with identical vault does NOT rewrite or duplicate queue.
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    h:fire("GUILDBANK_UPDATE_TABS")
    eq(#s.db.guild_bank.queue, 1)
    eq(s.db.guild_bank.queue[1].id, first_id, "unchanged rescan deduped cleanly")

    -- Modifying vault updates snapshot in place (queue stays length 1 with fresh id).
    vault[1][1].count = 24
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    eq(#s.db.guild_bank.queue, 1, "updated scan replaces pending guild_bank row")
    assert(s.db.guild_bank.queue[1].id ~= first_id, "updated scan writes fresh command id")
    eq(s.db.guild_bank.queue[1].reagents[2].count, 30)

    -- Guild bank closes (GUILDBANKFRAME_CLOSED): manual Send stock uses cached session scan.
    h:fire("GUILDBANKFRAME_CLOSED")
    api.GetNumGuildBankTabs = function() return 0 end
    local ok_cached = s:stock()
    assert(ok_cached, "manual Send stock works from cached session scan after closing guild bank")

    -- Shared vault displays "Guild bank" in Bank and raid consumables in Market's Bank column.
    api.TigerQuartermasterGuildBankData = {banks = {{character = "Guild Bank", reagents = s.db.guild_bank.queue[1].reagents}}}
    local bank_txt = page(s, "Bank")
    contains(bank_txt, "Guild bank")
    assert(not bank_txt:find("Guild bank (Guild Bank)", 1, true) and not bank_txt:find("\194\183", 1, true),
        "Guild Bank renders cleanly as 'Guild bank' without middot")
    api.TigerQuartermasterMarketData = {
        items = {
            {item_id = 13512, item_name = "Flask of Supreme Power", buyout = 1500000},
            {item_id = 20520, item_name = "Dark Rune", buyout = 250000},
        },
        disenchant = {},
    }
    local market_txt = page(s, "Market")
    contains(market_txt, "Guild 30")
    contains(market_txt, "Guild 40")

    -- Cap at 300 distinct items when guild bank holds 320 unique IDs.
    local big = {}
    for i = 1, 320 do big[i] = {id = 50000 + i, count = i} end
    api.GetNumGuildBankTabs = function() return 4 end
    api.GetGuildBankTabInfo = function(tab) return "Tab " .. tab, 1, true, true end
    api.GetGuildBankItemInfo = function(tab, slot)
        local idx = (tab - 1) * 98 + slot
        if big[idx] then return 134800, big[idx].count, false, false end
        return nil, 0, false, false
    end
    api.GetGuildBankItemLink = function(tab, slot)
        local idx = (tab - 1) * 98 + slot
        if big[idx] then return "|cffffffff|Hitem:" .. tostring(big[idx].id) .. ":0|h[Item]|h|r" end
    end
    h:fire("GUILDBANKFRAME_OPENED")
    for _ = 1, 4 do h:fire("GUILDBANKBAGSLOTS_CHANGED") end
    assert(s:stock())
    eq(#s.db.guild_bank.queue[1].reagents, 300, "vault upload capped at 300 distinct items")
end)

check("Flight-path fallback news banner (flight_timer off): taxi detection, delayed C_Timer, Read news, Not now, unread tracking, Settings toggle, combat/landing hide, zero OnUpdate, 1.07x TTF fit", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local UI = h.ns.UI
    local T = UI.kit.tokens
    local on_taxi = false
    local pending_timers = {}
    s.db.ui.flight_timer = false
    api.UnitOnTaxi = function() return on_taxi end
    api.C_Timer = {
        After = function(delay, fn)
            pending_timers[#pending_timers + 1] = {delay = delay, fn = fn}
        end,
    }
    api.TigerQuartermasterNewsData = {
        news = {
            {id = "fn-1", title = "This Forgotten WoW Forever Enchant Is Dominating Molten Core Logs", summary = "Enchant notes.", content = "Detailed enchant breakdown.", published_at = "2026-12-29T18:00:00Z", classes = {"warlock"}},
            {id = "fn-2", title = "Second Weekly Patch Hotfix", summary = "Hotfix notes.", content = "Full hotfix body.", published_at = "2026-12-28T18:00:00Z", classes = {}},
        },
    }

    -- TAXIMAP_CLOSED before UnitOnTaxi flips schedules a 0.5s check; newer event supersedes older generation.
    h:fire("TAXIMAP_CLOSED")
    assert(not app.flight_news_banner, "no banner before UnitOnTaxi is true")
    eq(#pending_timers, 1, "one 0.5s C_Timer.After scheduled")
    eq(pending_timers[1].delay, 0.5)
    h:fire("PLAYER_CONTROL_LOST")
    eq(#pending_timers, 2, "newer flight event schedules a fresh generation timer")

    on_taxi = true
    pending_timers[1].fn()
    assert(not app.flight_news_banner, "superseded timer is ignored")
    pending_timers[2].fn()
    local banner = assert(app.flight_news_banner, "pooled flight banner created on taxi")
    assert(banner:is_shown(), "flight banner visible when on taxi with unread news")
    eq(banner.frame.height, 104, "flight banner height is 104u with 14u padding")
    eq(banner.frame.point[5], -150, "flight banner sits at y = -150 clear of top icons")
    eq(banner.title_fs.text, "WoW News")
    eq(banner.unread_fs.text, "2 unread", "top-right badge reports 2 unread articles")
    assert(not banner.sub_fs.text:find("2 unread", 1, true), "headline row omits redundant unread prefix")
    assert(banner.sub_fs.text:find("This Forgotten WoW Forever Enchant", 1, true), "headline row shows top unread article title")
    assert(not banner.frame.scripts or not banner.frame.scripts.OnUpdate, "banner has zero OnUpdate script")

    -- 1.07x real TTF width check on title, unread badge, subtitle, and both action buttons.
    local title_w107 = measure_ttf_width("QuartermasterSans-SemiBold.ttf", banner.title_fs.text, T.type.body.size) * 1.07
    assert(title_w107 <= 220, string.format("flight title 1.07x width %.1f exceeds 220", title_w107))
    local unread_w107 = measure_ttf_width("QuartermasterSans-Regular.ttf", banner.unread_fs.text, T.type.small.size) * 1.07
    assert(unread_w107 <= 116, string.format("flight unread badge 1.07x width %.1f exceeds 116", unread_w107))
    local sub_w107 = measure_ttf_width("QuartermasterSans-Regular.ttf", banner.sub_fs.text, T.type.small.size) * 1.07
    assert(sub_w107 <= 352, string.format("flight subtitle 1.07x width %.1f exceeds 352", sub_w107))
    local read_w107 = measure_ttf_width("QuartermasterSans-SemiBold.ttf", "Read news", T.type.action.size) * 1.07
    local not_now_w107 = measure_ttf_width("QuartermasterSans-SemiBold.ttf", "Not now", T.type.action.size) * 1.07
    assert(read_w107 <= 96 - 12, "Read news fits 96u button at 1.07x TTF")
    assert(not_now_w107 <= 84 - 12, "Not now fits 84u button at 1.07x TTF")

    -- Not now dismisses for current flight; repeat PLAYER_CONTROL_LOST mid-flight does not re-show.
    banner.dismiss_btn.button.scripts.OnClick(banner.dismiss_btn.button)
    assert(not banner:is_shown(), "Not now hides banner")
    h:fire("PLAYER_CONTROL_LOST")
    assert(not banner:is_shown(), "mid-flight repeat event stays quiet after dismissal")

    -- Landing resets flight_prompted; next flight reuses the exact same pooled frame (zero new frames!).
    local frames_before_flight2 = #api.frames
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    assert(banner:is_shown(), "second flight shows banner again while unread articles remain")
    eq(#api.frames, frames_before_flight2, "repeat flight reuses pooled banner with zero new frames")

    -- Combat hides banner immediately.
    api.mock.in_combat = true
    h:fire("PLAYER_REGEN_DISABLED")
    assert(not banner:is_shown(), "combat hides flight banner immediately")
    api.mock.in_combat = false

    -- Landing hides an open banner automatically.
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    assert(banner:is_shown(), "third flight shows banner")
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    assert(not banner:is_shown(), "landing hides flight banner")

    -- Read news hides banner and opens the standalone WoW News reader straight onto the top unread article WITHOUT opening the Hub!
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    assert(banner:is_shown())
    banner.read_btn.button.scripts.OnClick(banner.read_btn.button)
    assert(not banner:is_shown(), "Read news hides banner")
    assert(app.view == nil or not app.view:is_shown(), "Read news does NOT open or create the full Hub")
    local reader = assert(app.flight_news_reader, "standalone flight-path WoW News reader created")
    assert(reader:is_shown(), "standalone WoW News reader is visible")
    eq(reader.ctx.news_selected_id, "fn-1", "standalone reader opens directly onto top unread article fn-1")
    assert(s.db.news_read["fn-1"] == true, "opening top unread article in standalone reader marks fn-1 read")
    eq(reader.frame:GetFrameStrata(), "HIGH", "standalone reader uses HIGH strata below DIALOG loot claims")
    assert(not reader.frame.scripts or not reader.frame.scripts.OnUpdate, "standalone reader has zero OnUpdate script")

    -- Suppression check: while standalone reader is already open, another flight does not re-prompt!
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    assert(not banner:is_shown(), "flight prompt stays suppressed while standalone reader is open")

    -- Clicking All news switches to the News list inside the same standalone window; unread fn-2 moves to slot 1 and Read (1) sits in slot 2.
    reader.slots[1].btn1.button.scripts.OnClick(reader.slots[1].btn1.button)
    eq(reader.ctx.news_selected_id, nil, "All news returns to News list inside standalone reader")
    eq(reader.slots[1].row.meta.kind, "news_card", "standalone reader puts remaining unread card at slot 1")
    eq(reader.slots[2].row.meta.kind, "news_read_toggle", "standalone reader places collapsed Read (1) below unread cards")
    reader.slots[1].card_btn.scripts.OnClick(reader.slots[1].card_btn)
    eq(reader.ctx.news_selected_id, "fn-2", "clicking unread card opens fn-2 inside standalone reader")
    assert(s.db.news_read["fn-2"] == true, "opening article 2 in standalone reader marks fn-2 read")
    assert(app.view == nil or not app.view:is_shown(), "browsing inside standalone reader never opens the Hub")

    -- Combat hides the standalone reader immediately.
    api.mock.in_combat = true
    h:fire("PLAYER_REGEN_DISABLED")
    assert(not reader:is_shown(), "combat auto-hides standalone WoW News reader")
    api.mock.in_combat = false

    -- Once all articles are read, next flight stays quiet.
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    assert(not banner:is_shown(), "banner stays quiet once all articles are read")

    -- A new article syncing triggers the banner again with "1 unread" and reuses the pooled standalone reader with zero new frames!
    api.TigerQuartermasterNewsData = {
        news = {
            {id = "fn-3", title = "Brand New Raid Tuning Live", summary = "Fresh news.", content = "Fresh body.", url = "https://www.wowhead.com/news=3", published_at = "2026-12-30T18:00:00Z", classes = {}},
            {id = "fn-2", title = "Second Weekly Patch Hotfix", summary = "Hotfix notes.", content = "Full hotfix body.", published_at = "2026-12-28T18:00:00Z", classes = {}},
        },
    }
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    assert(banner:is_shown(), "new unread article re-enables flight prompt")
    eq(banner.unread_fs.text, "1 unread", "badge names 1 unread")
    assert(banner.sub_fs.text:find("Brand New Raid Tuning Live", 1, true),
        "headline names the fresh article without unread prefix")

    local frames_before_reopen = #api.frames
    banner.read_btn.button.scripts.OnClick(banner.read_btn.button)
    eq(#api.frames, frames_before_reopen, "reopening standalone reader on next flight allocates zero frames")
    assert(reader:is_shown(), "standalone reader reopened cleanly")
    eq(reader.ctx.news_selected_id, "fn-3", "standalone reader opens directly onto new unread article fn-3")
    assert(s.db.news_read["fn-3"] == true and s.db.news_read["fn-1"] == nil, "news_read marks fn-3 read and prunes dropped fn-1")
    -- Copy link opens inline copy box inside the standalone reader.
    reader.slots[1].btn2.button.scripts.OnClick(reader.slots[1].btn2.button)
    assert(reader.input_bar:IsShown(), "Copy link opens standalone reader copy box")
    eq(reader.box:GetText(), "https://www.wowhead.com/news=3")
    reader:hide()

    -- Settings -> General toggle disables flight prompt and hides open banner immediately.
    api.TigerQuartermasterNewsData.news[1] = {id = "fn-4", title = "Fourth Update", summary = "More.", content = "Body.", published_at = "2026-12-30T19:00:00Z", classes = {}}
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    assert(banner:is_shown(), "banner shown for unread fn-4")
    app.handle_action("toggle_flight_news")
    eq(s.db.ui.flight_news, false, "toggle_flight_news sets ui.flight_news = false")
    assert(not banner:is_shown(), "disabling Offer news on flight paths hides open banner")
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    assert(not banner:is_shown(), "disabled setting suppresses future flight prompts")
end)

check("Rich structured WoW News reader renders h2, h3, bullet, and body rows across 8000-char articles in both Hub and standalone windows", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local T = h.ns.UI.kit.tokens
    local C = T.color

    local long_bullet = ("Shadow Bolt scaling improves steadily across raid encounters with updated spell power coefficients. "):rep(4):sub(1, -2)
    local blocks = {
        {kind = "h2", text = "Hyjal Summit"},
        {kind = "h3", text = "Overall Damage 95th Percentile"},
        {kind = "li", text = "Warlocks lead overall boss DPS on Rage Winterchill."},
        {kind = "li", text = long_bullet},
        {kind = "p", text = "First paragraph summarizes the opening lockout tuning."},
    }
    for i = 1, 14 do
        blocks[#blocks + 1] = {kind = "h2", text = "Encounter Section " .. i}
        blocks[#blocks + 1] = {kind = "p", text = ("Encounter details for section " .. i .. " explain cooldown alignment, positioning, and consumable prep across all raid groups. "):rep(3):sub(1, -2)}
    end
    api.TigerQuartermasterNewsData = {news = {
        {
            id = "rich-blocks",
            title = "Hyjal Summit DPS Rankings — Week 1",
            summary = "Structured DPS breakdown.",
            content = "Plain fallback body.",
            blocks = blocks,
            url = "https://www.wowhead.com/news=777",
            published_at = "2026-12-30T18:00:00Z",
            classes = {"warlock"},
        },
        {
            id = "rich-md",
            title = "Markdown Fallback Article",
            summary = "Fallback summary.",
            content = "## Patch Highlights\n\n### Class Tuning\n\n- Improved threat scaling.\n\nRegular body line.",
            published_at = "2026-12-29T18:00:00Z",
            classes = {},
        },
    }}

    -- 1. Verify rich block typography in Hub Directory -> News.
    open_folded(h, "News")
    s.desk.slots[1].card_btn.scripts.OnClick(s.desk.slots[1].card_btn)
    local found_h2, found_h3, found_bullet, found_cont_bullet, found_body
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta then
            local k = sl.row.meta.kind
            if k == "news_h2" and not found_h2 then found_h2 = sl
            elseif k == "news_h3" and not found_h3 then found_h3 = sl
            elseif k == "news_bullet" and not sl.row.meta.cont and not found_bullet then found_bullet = sl
            elseif k == "news_bullet" and sl.row.meta.cont and not found_cont_bullet then found_cont_bullet = sl
            elseif k == "news_body" and not found_body then found_body = sl end
        end
    end
    assert(found_h2, "news_h2 row rendered")
    eq(found_h2.title.text, "Hyjal Summit")
    eq(found_h2.title.font_size, T.type.title.size, "news_h2 uses 16pt title size inside 4-size scale")
    rgb_near(found_h2.title.color, C.accent, "news_h2 uses C.accent amber")
    assert(wcag_contrast(found_h2.title.color, C.panel) >= 7.0, "news_h2 meets WCAG AAA on C.panel")
    assert(found_h2.div:IsShown(), "news_h2 shows subtle C.rule bottom hairline")

    assert(found_h3, "news_h3 row rendered")
    eq(found_h3.title.text, "Overall Damage 95th Percentile")
    eq(found_h3.title.font_size, T.type.body.size, "news_h3 uses 12pt body size")
    assert((found_h3.title.weight or 0) >= 600, "news_h3 uses SemiBold weight")
    rgb_near(found_h3.title.color, C.ink, "news_h3 uses C.ink")
    assert(not found_h3.div:IsShown(), "news_h3 hides hairline")

    assert(found_bullet, "news_bullet row rendered")
    eq(found_bullet.step_fs.text, "•", "news_bullet renders bullet dot")
    rgb_near(found_bullet.step_fs.color, C.accent, "bullet dot uses C.accent")
    eq(found_bullet.step_fs.point[4], 10, "bullet dot placed at x = 10")
    eq(found_bullet.body.point[4], 20, "bullet text indented to x = 20")
    eq(found_bullet.step_fs.point[5], found_bullet.body.point[5], "bullet dot aligns with first line of wrapped text")
    assert(found_cont_bullet, "long bullet >320 chars splits cleanly into continuation bullet row")
    assert(not found_cont_bullet.step_fs:IsShown(), "continuation bullet chunk omits duplicate bullet dot")
    eq(found_cont_bullet.body.point[4], 20, "continuation bullet chunk preserves x = 20 indent")

    assert(found_body, "news_body row rendered")
    eq(found_body.body.point[4], 12, "news_body aligned at x = 12")
    rgb_near(found_body.body.color, C.ink, "news_body uses C.ink")

    -- Page through the entire multi-page structured article in Hub with zero overflow.
    local hub_pages = 0
    while true do
        hub_pages = hub_pages + 1
        assert(hub_pages <= 20, "Hub structured article pagination must terminate")
        for _, sl in ipairs(s.desk.slots) do
            if sl.frame:IsShown() and sl.frame.point then
                assert(-sl.frame.point[5] + sl.frame.height <= s.desk.body_h, "Hub rich article row stays within BODY_H")
            end
        end
        if not (s.desk.next_btn.button:IsShown() and s.desk.next_btn.button:IsEnabled()) then break end
        s.desk.next_btn.button.scripts.OnClick(s.desk.next_btn.button)
    end
    assert(hub_pages >= 3, "full structured article spans multiple pages cleanly")

    -- 2. Verify markdown fallback (## / ### / - ) when item.blocks is absent (unread markdown article moves to slot 1 after rich-blocks is read).
    s.desk.slots[1].btn1.button.scripts.OnClick(s.desk.slots[1].btn1.button)
    s.desk.slots[1].card_btn.scripts.OnClick(s.desk.slots[1].card_btn)
    local md_kinds = {}
    for _, r in ipairs(s.desk.data_rows) do
        if r.meta and r.meta.kind ~= "news_head" then md_kinds[#md_kinds + 1] = r.meta.kind end
    end
    eq(table.concat(md_kinds, ","), "news_h2,news_h3,news_bullet,news_body", "markdown fallback parses ##, ###, -, and body")

    -- 3. Verify identical rich formatting & pagination inside standalone flight-path WoW News reader.
    app.view:hide()
    s.db.news_read = nil
    app.open_flight_news_reader()
    local reader = assert(app.flight_news_reader, "standalone reader opened")
    assert(not app.view:is_shown(), "standalone reader keeps Hub hidden")
    eq(reader.ctx.news_selected_id, "rich-blocks", "standalone reader opens top unread rich article")
    local reader_pages = 0
    while true do
        reader_pages = reader_pages + 1
        assert(reader_pages <= 20, "standalone rich article pagination must terminate")
        for _, sl in ipairs(reader.slots) do
            if sl.frame:IsShown() and sl.frame.point then
                assert(-sl.frame.point[5] + sl.frame.height <= reader.body_h, "standalone reader row stays within body_h")
            end
        end
        if not (reader.next_btn.button:IsShown() and reader.next_btn.button:IsEnabled()) then break end
        reader.next_btn.button.scripts.OnClick(reader.next_btn.button)
    end
    assert(reader_pages >= 3, "standalone reader paginates full multi-page article")
    -- Mouse wheel up and Copy link inside standalone reader keep clean clearance above input_bar.
    reader.frame.scripts.OnMouseWheel(reader.frame, 1)
    reader.slots[1].btn2.button.scripts.OnClick(reader.slots[1].btn2.button)
    assert(reader.input_bar:IsShown(), "Copy link opens input_bar in standalone reader")
    for _, sl in ipairs(reader.slots) do
        if sl.frame:IsShown() and sl.frame.point then
            assert(-sl.frame.point[5] + sl.frame.height <= reader.body_h - 64, "standalone reader rows clear open input_bar")
        end
    end
    reader:hide()
end)

check("Guild Bank completeness: partial tab reload, missing link, 0->2 tabs, empty vault, and unloaded manual refusal", function()
    local h, api, s = boot_measured()
    local queried = {}
    local tab_count = 0
    local vault = {
        [1] = {[1] = {id = 41, count = 9, link = true}},
        [2] = {[1] = {id = 42, count = 10, link = true}},
    }
    api.C_GuildBank = {IsGuildBankEnabled = function() return true end}
    api.MAX_GUILDBANK_SLOTS_PER_TAB = nil
    api.Enum = {TooltipDataType = {Item = 0}, PlayerInteractionType = {GuildBanker = 10}}
    api.GetNumGuildBankTabs = function() return tab_count end
    api.GetGuildBankTabInfo = function(tab) return "Tab " .. tostring(tab), 1, true, true end
    api.QueryGuildBankTab = function(tab) queried[#queried + 1] = tab end
    api.GetGuildBankItemInfo = function(tab, slot)
        local cell = vault[tab] and vault[tab][slot]
        if cell then return 134800, cell.count, false, false end
        return nil, 0, false, false
    end
    api.GetGuildBankItemLink = function(tab, slot)
        local cell = vault[tab] and vault[tab][slot]
        if cell and cell.link then
            return "|cffffffff|Hitem:" .. tostring(cell.id) .. ":" .. tostring(cell.suffix or 0) .. "|h[Item]|h|r"
        end
    end

    -- Open with 0 tabs loaded: does not auto-send, manual Send stock refuses while loading.
    h:fire("GUILDBANKFRAME_OPENED")
    eq(#queried, 0, "0 tabs at open sends no queries yet")
    assert(not s.db.guild_bank, "0 tabs at open queues nothing")
    local ok_loading, err_loading = s:stock()
    assert(not ok_loading and err_loading == "Wait for the guild bank tabs to finish loading.", "manual send refuses while tabs unloaded: " .. tostring(err_loading))

    -- Close before any complete scan: manual Send stock asks to open the bank first.
    h:fire("GUILDBANKFRAME_CLOSED")
    local ok_unopened, err_unopened = s:stock()
    assert(not ok_unopened and err_unopened == "Open the guild bank first, then send stock.", "manual send refuses after closing unloaded bank: " .. tostring(err_unopened))

    -- Reopen with 0 tabs, then GUILDBANK_UPDATE_TABS reveals 2 viewable tabs -> queries tab 1 first, then tab 2!
    h:fire("GUILDBANKFRAME_OPENED")
    tab_count = 2
    h:fire("GUILDBANK_UPDATE_TABS")
    eq(#queried, 1, "0->2 GUILDBANK_UPDATE_TABS starts by querying tab 1")
    eq(queried[1], 1)
    assert(not s.db.guild_bank, "still waiting for tab slot data after query")

    -- First GUILDBANKBAGSLOTS_CHANGED (only tab 1 loaded, tab 2 missing): queries tab 2, must wait and refuse manual send.
    local saved_tab2 = vault[2]
    vault[2] = {}
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    eq(#queried, 2, "tab 2 queried once tab 1 finishes loading")
    eq(queried[2], 2)
    assert(not s.db.guild_bank, "partial 1-of-2 tab load does not queue")
    local ok_half, err_half = s:stock()
    assert(not ok_half and err_half == "Wait for the guild bank tabs to finish loading.", "manual send refuses on 1-of-2 tabs")

    -- Second GUILDBANKBAGSLOTS_CHANGED with tab 2 loaded: completes vault with source="vault" and scanned_at.
    vault[2] = saved_tab2
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    assert(s.db.guild_bank and #s.db.guild_bank.queue == 1, "complete 2-tab scan queued")
    local complete_row = s.db.guild_bank.queue[1]
    eq(#complete_row.reagents, 2, "both tabs present in queue")
    eq(complete_row.reagents[1].item_id, 41); eq(complete_row.reagents[1].count, 9)
    eq(complete_row.reagents[2].item_id, 42); eq(complete_row.reagents[2].count, 10)
    eq(complete_row.source, "vault", "vault scan sets source=vault")
    assert(type(complete_row.scanned_at) == "number" and complete_row.scanned_at > 0, "vault scan sets positive scanned_at")
    local complete_id = complete_row.id

    -- Close via PLAYER_INTERACTION_MANAGER_FRAME_HIDE, reopen with only tab 1 loaded:
    -- even multiple edits on tab 1 while tab 2 is still unloaded must NOT exhaust tab 2 or overwrite 2-item vault!
    h:fire("PLAYER_INTERACTION_MANAGER_FRAME_HIDE", 10)
    queried = {}
    vault[2] = {}
    h:fire("PLAYER_INTERACTION_MANAGER_FRAME_SHOW", 10)
    eq(#queried, 1, "reopen queries tab 1 first")
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    eq(#queried, 2, "reopen advances to query tab 2 after tab 1")
    -- Duplicate no-op event AND tab 1 link-suffix change (same item ID & count) while tab 2 unloaded must NOT confirm tab 2!
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    vault[1][1].suffix = 7
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    vault[1][1].count = 8
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    vault[1][1].count = 9
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    eq(#s.db.guild_bank.queue[1].reagents, 2, "duplicate event, tab 1 link change, and count changes while tab 2 unloaded must not overwrite 2-item vault")
    eq(s.db.guild_bank.queue[1].id, complete_id, "partial reopen events keep previous command id")
    local ok_partial, err_partial = s:stock()
    assert(not ok_partial and err_partial == "Wait for the guild bank tabs to finish loading.", "manual send still refuses while tab 2 is unloaded")

    -- Second tab arrives with an occupied slot whose link is nil: complete == false -> must NOT overwrite.
    vault[2] = {[1] = {id = 42, count = 10, link = false}}
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    local counts_missing, is_complete = h.ns.ClientAdapter.guild_bank_counts(api)
    assert(counts_missing ~= nil and is_complete == false, "missing link marks guild_bank_counts incomplete")
    eq(#s.db.guild_bank.queue[1].reagents, 2, "missing item link must not overwrite 2-item vault")
    eq(s.db.guild_bank.queue[1].id, complete_id, "missing item link keeps previous command id")
    local ok_missing, err_missing = s:stock()
    assert(not ok_missing and err_missing == "Wait for the guild bank tabs to finish loading.", "manual send refuses when an occupied slot lacks a link")

    -- Link resolves -> scan completes cleanly; then a later missing link clears readiness so GET_ITEM_INFO_RECEIVED retries!
    vault[2] = {[1] = {id = 42, count = 10, link = true}}
    h:fire("GET_ITEM_INFO_RECEIVED", 42, true)
    eq(#s.db.guild_bank.queue[1].reagents, 2, "initial link resolution completes scan")
    vault[1][1] = {id = 41, count = 22, link = false}
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    eq(s.db.guild_bank.queue[1].reagents[1].count, 9, "subsequent missing link keeps previous complete count until resolved")
    vault[1][1] = {id = 41, count = 22, link = true}
    h:fire("GET_ITEM_INFO_RECEIVED", 41, true)
    eq(s.db.guild_bank.queue[1].reagents[1].count, 22, "GET_ITEM_INFO_RECEIVED retries after subsequent missing link clears readiness")

    -- Closing and reopening on a new visit with identical stock refreshes scanned_at (not suppressed by prior visit's fingerprint).
    local prev_time = api.time
    local t_now = 1795651200
    api.time = function() return t_now end
    h:fire("GUILDBANKFRAME_CLOSED")
    h:fire("GUILDBANKFRAME_OPENED")
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    eq(s.db.guild_bank.queue[1].scanned_at, 1795651200, "first visit records timestamp 1795651200")
    local visit1_id = s.db.guild_bank.queue[1].id
    h:fire("GUILDBANKFRAME_CLOSED")
    t_now = 1795651500
    h:fire("GUILDBANKFRAME_OPENED")
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    eq(s.db.guild_bank.queue[1].scanned_at, 1795651500, "new visit with identical stock updates queued scanned_at to 1795651500")
    assert(s.db.guild_bank.queue[1].id ~= visit1_id, "new visit writes fresh command id")
    api.time = prev_time

    -- Removing all items while open queues confirmed empty vault {}.
    vault[1], vault[2] = {}, {}
    h:fire("GUILDBANKBAGSLOTS_CHANGED")
    eq(#s.db.guild_bank.queue, 1, "empty vault replaces pending row")
    assert(s.db.guild_bank.queue[1].id ~= visit1_id, "confirmed empty vault writes fresh command id")
    eq(#s.db.guild_bank.queue[1].reagents, 0, "confirmed empty vault queues empty reagents")
    eq(s.db.guild_bank.queue[1].source, "vault", "confirmed empty vault keeps source=vault")
end)

check("Pending flight timer does not suppress the next flight prompt", function()
    local h, api = boot_measured()
    local app = h.ns.app
    local on_taxi = false
    local timers = {}
    api.UnitOnTaxi = function() return on_taxi end
    api.C_Timer = {
        After = function(delay, fn)
            timers[#timers + 1] = {delay = delay, fn = fn}
        end,
    }
    api.TigerQuartermasterNewsData = {
        news = {{id = "seq-1", title = "Flight Timer Repro News", summary = "Summary.", content = "Body.", published_at = "2026-12-30T18:00:00Z", classes = {}}},
    }

    -- Exact repro: TAXIMAP_CLOSED -> PLAYER_CONTROL_GAINED -> TAXIMAP_CLOSED -> PLAYER_CONTROL_LOST before timer 1 fires.
    h:fire("TAXIMAP_CLOSED")
    h:fire("PLAYER_CONTROL_GAINED")
    h:fire("TAXIMAP_CLOSED")
    h:fire("PLAYER_CONTROL_LOST")
    assert(#timers >= 2, "fresh timer scheduled for next flight attempt")
    -- Timer 1 expires before UnitOnTaxi flips true.
    timers[1].fn()
    assert(not app.flight_timer_bar or not app.flight_timer_bar:is_shown(), "stale timer 1 does not show flight timer bar before taxi")
    assert(not app.flight_news_banner or not app.flight_news_banner:is_shown(), "stale timer 1 does not show banner before taxi")
    -- UnitOnTaxi flips true after timer 1, then latest timer fires and shows Flight Timer bar cleanly (no duplicate banner).
    on_taxi = true
    timers[#timers].fn()
    assert(app.flight_timer_bar and app.flight_timer_bar:is_shown(), "latest flight timer shows Flight Timer bar cleanly")
    assert(not app.flight_news_banner or not app.flight_news_banner:is_shown(), "no duplicate banner when flight timer is on")
end)

check("Decoupled Flight Timer bar works standalone on every flight, updates unread live, obeys Settings toggles, saves/resets position, learns routes, and clears OnUpdate", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local UI = h.ns.UI
    local C = UI.kit.tokens.color
    local Client = h.ns.ClientAdapter

    local now_up = 1000
    local on_taxi = false
    local hook_counts = {TakeTaxiNode = 0, TaxiRequestEarlyLanding = 0}
    local hooked = {}
    api.GetTime = function() return now_up end
    api.UnitOnTaxi = function() return on_taxi end
    api.NumTaxiNodes = function() return 4 end
    api.TaxiNodeGetType = function(i)
        return ({[1] = "CURRENT", [2] = "REACHABLE", [3] = "DISTANT", [4] = "NONE"})[i]
    end
    api.TaxiNodeName = function(i)
        return ({[1] = "Kargath, Badlands", [2] = "Flame Crest, Burning Steppes", [3] = "Light's Hope Chapel, Eastern Plaguelands", [4] = "Unknown"})[i]
    end
    api.TakeTaxiNode = function(slot)
        if hooked.TakeTaxiNode then hooked.TakeTaxiNode(slot) end
    end
    api.TaxiRequestEarlyLanding = function()
        if hooked.TaxiRequestEarlyLanding then hooked.TaxiRequestEarlyLanding() end
    end
    api.hooksecurefunc = function(fn_name, cb)
        hook_counts[fn_name] = (hook_counts[fn_name] or 0) + 1
        hooked[fn_name] = cb
    end
    api.TigerQuartermasterNewsData = {
        news = {
            {id = "ft-1", title = "Flight Timer News Article", summary = "Summary one.", content = ("Paragraph text for flight reading. "):rep(25), published_at = "2026-12-29T18:00:00Z", classes = {}},
            {id = "ft-2", title = "Second Article Without Date", summary = "Summary two.", content = "Short body.", classes = {}},
        },
    }

    -- Open taxi map twice: hooks installed once only (no double-hook).
    h:fire("TAXIMAP_OPENED")
    h:fire("TAXIMAP_OPENED")
    eq(hook_counts.TakeTaxiNode, 1, "TakeTaxiNode hooked once")
    eq(hook_counts.TaxiRequestEarlyLanding, 1, "TaxiRequestEarlyLanding hooked once")

    -- Invalid / CURRENT / DISTANT / NONE clicks are ignored.
    api.TakeTaxiNode(1)
    assert(app.pending_flight == nil, "CURRENT node ignored")
    api.TakeTaxiNode(3)
    assert(app.pending_flight == nil, "DISTANT node ignored")
    api.TakeTaxiNode(4)
    assert(app.pending_flight == nil, "NONE node ignored")

    -- Failed TakeTaxiNode (e.g. not enough copper -> UnitOnTaxi stays false) never starts timer or corrupts flight_times.
    api.TakeTaxiNode(2)
    assert(app.pending_flight ~= nil, "valid REACHABLE node sets pending_flight")
    h:fire("TAXIMAP_CLOSED")
    assert(app.active_flight == nil, "failed TakeTaxiNode without UnitOnTaxi does not start active_flight")
    now_up = now_up + 20
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    eq(s.db.flight_times, nil, "failed click never writes flight_times")

    -- Real takeoff: TakeTaxiNode(2) (Kargath -> Flame Crest, seed = 87s) shows Flight Timer bar immediately (NO banner!).
    api.TakeTaxiNode(2)
    now_up = now_up + 1
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    assert(not app.flight_news_banner or not app.flight_news_banner:is_shown(), "no duplicate flight_news_banner when flight_timer is on")
    local fbar = assert(app.flight_timer_bar, "dedicated Flight Timer bar created on flight")
    assert(fbar:is_shown(), "Flight Timer bar shown immediately on flight")
    eq(fbar.origin_fs.text, "Kargath", "short origin strips zone")
    eq(fbar.dest_fs.text, "Flame Crest", "short destination strips zone")
    eq(fbar.timer_fs.text, "1:27", "seeded route starts countdown at 1:27")
    eq(fbar.timer_fs.color[1], C.brand[1], "seeded countdown uses C.brand")
    eq(fbar.news_btn.label.text, "WoW News (2)", "WoW News button displays unread count 2")
    assert(fbar.news_btn.primary == true, "WoW News button uses primary highlight when unread > 0")
    assert(fbar.frame.scripts and fbar.frame.scripts.OnUpdate, "60fps OnUpdate attached while flying")

    -- Clicking WoW News (2) opens focused standalone WoW News reader (no flight_strip, full 468u body_h) and updates count live!
    fbar.news_btn.button.scripts.OnClick(fbar.news_btn.button)
    local reader = assert(app.flight_news_reader, "standalone reader opened")
    assert(reader:is_shown(), "standalone reader visible")
    assert(reader.flight_strip == nil, "standalone reader has no duplicated flight_strip")
    local full_body_h = UI.FLIGHT_NEWS_READER_HEIGHT - (UI.HEAD_H + 8) - 44
    eq(reader.body_h, full_body_h, "standalone reader keeps full 468u body_h")
    eq(fbar.news_btn.label.text, "WoW News (1)", "opening first unread article updates Flight Timer bar count live to 1")
    assert(fbar.news_btn.primary == true, "WoW News (1) stays primary while 1 unread remains")

    -- Stepping to Next > article updates Flight Timer bar count live to 0 unread (quiet secondary WoW News button)!
    local next_b
    for _, b in ipairs(reader.slots[1]._btns) do
        if b.button:IsShown() and b.label.text == "Next >" then next_b = b; break end
    end
    assert(next_b, "Next > button present")
    next_b.button.scripts.OnClick(next_b.button)
    eq(fbar.news_btn.label.text, "WoW News", "reading last unread article updates button live to quiet WoW News")
    assert(not fbar.news_btn.primary, "0 unread switches WoW News button to quiet secondary Carved Stone style")

    -- Hub Directory -> News NEVER gets a flight strip!
    open_folded(h, "News")
    assert(s.desk.flight_strip == nil, "Hub desk never mounts a flight timer strip")
    app.view:hide()

    -- Tick forward 95 seconds while flying (exceeds 87s seed -> clamps at 0:00); landing learns real 95s!
    now_up = now_up + 95
    fbar.frame.scripts.OnUpdate(fbar.frame, 0.016)
    eq(fbar.timer_fs.text, "0:00", "seeded countdown clamps at 0:00 past estimate")

    -- Normal landing: hides Flight Timer bar, clears OnUpdate, keeps standalone reader open, saves 95s!
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    assert(reader:is_shown(), "standalone reader stays open on landing")
    assert(not fbar:is_shown(), "Flight Timer bar hidden on landing")
    eq(reader.body_h, full_body_h, "standalone reader keeps full body_h on landing")
    assert(not fbar.frame.scripts or not fbar.frame.scripts.OnUpdate, "OnUpdate cleared immediately on landing")
    local route_key = "Kargath, Badlands>Flame Crest, Burning Steppes"
    eq(s.db.flight_base_times[route_key], 95, "normal landing saves learned flight duration in flight_base_times")
    eq(api.TigerQuartermasterDB.flight_base_times[route_key], 95, "flight_base_times persisted via sync_saved_db")

    -- Second flight with 0 unread news: Flight Timer bar STILL shows automatically with quiet WoW News + Land early!
    reader:hide()
    local frames_before_f2 = #api.frames
    h:fire("TAXIMAP_OPENED")
    api.TakeTaxiNode(2)
    now_up = now_up + 1
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    eq(#api.frames, frames_before_f2, "repeat flight reuses pooled Flight Timer bar with zero new frames")
    assert(fbar:is_shown(), "Flight Timer bar shows automatically even with 0 unread news")
    eq(fbar.news_btn.label.text, "WoW News", "0 unread shows quiet WoW News button")
    assert(not fbar.news_btn.primary, "0 unread button is secondary")
    eq(fbar.timer_fs.text, "1:35", "known route starts countdown at 1:35")
    eq(fbar.timer_fs.color[1], C.brand[1], "known countdown uses C.brand")
    -- Clicking quiet WoW News at 0 unread opens standalone reader to the News list (news_selected_id == nil); clicking again toggles it closed!
    fbar.news_btn.button.scripts.OnClick(fbar.news_btn.button)
    assert(reader:is_shown(), "clicking quiet WoW News at 0 unread opens standalone reader")
    eq(reader.ctx.news_selected_id, nil, "0 unread opens News list directly")
    fbar.news_btn.button.scripts.OnClick(fbar.news_btn.button)
    assert(not reader:is_shown(), "clicking WoW News while reader open toggles reader closed")
    now_up = now_up + 45
    fbar.frame.scripts.OnUpdate(fbar.frame, 0.016)
    eq(fbar.timer_fs.text, "0:50", "countdown reaches 0:50 after 45s")
    assert(fbar.bar.ratio > 0.45 and fbar.bar.ratio < 0.50, "progress bar ratio tracks elapsed/duration")
    now_up = now_up + 60
    fbar.frame.scripts.OnUpdate(fbar.frame, 0.016)
    eq(fbar.timer_fs.text, "0:00", "countdown clamps at 0:00 when elapsed exceeds estimate")
    eq(fbar.bar.ratio, 1, "progress bar clamps at 1.0")

    -- Early landing request prevents overwriting saved route duration!
    api.TaxiRequestEarlyLanding()
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    eq(s.db.flight_base_times[route_key], 95, "early landing does not overwrite saved full duration")

    -- Combat auto-hide hides Flight Timer bar and clears OnUpdate immediately.
    h:fire("TAXIMAP_OPENED")
    api.TakeTaxiNode(2)
    now_up = now_up + 1
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    app.open_flight_news_reader()
    assert(fbar:is_shown() and fbar.frame.scripts and fbar.frame.scripts.OnUpdate, "Flight Timer bar OnUpdate active before combat")
    api.mock.in_combat = true
    h:fire("PLAYER_REGEN_DISABLED")
    assert(not reader:is_shown(), "combat hides standalone reader")
    assert(not fbar:is_shown(), "combat hides Flight Timer bar")
    assert(not fbar.frame.scripts or not fbar.frame.scripts.OnUpdate, "combat auto-hide clears Flight Timer bar OnUpdate")
    api.mock.in_combat = false
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")

    -- Mid-flight reload (UnitOnTaxi=true without TakeTaxiNode) shows "On a flight path" and never overwrites flight_base_times.
    now_up = now_up + 30
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    assert(fbar:is_shown(), "Flight Timer bar shown for unknown-start mid-flight")
    eq(fbar.dest_fs.text, "On a flight path", "unknown-start flight shows On a flight path")
    eq(fbar.timer_fs.color[1], C.mut[1], "unknown-start elapsed uses C.mut")
    now_up = now_up + 12
    fbar.frame.scripts.OnUpdate(fbar.frame, 0.016)
    eq(fbar.timer_fs.text, "0:12", "unknown-start elapsed ticks cleanly")
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    eq(s.db.flight_base_times[route_key], 95, "unknown-start landing leaves saved flight_base_times untouched")
    assert(Client.uptime(api) == now_up, "Client.uptime reads GetTime")
end)

check("Flight paths Settings toggles, compact 56u timer-only mode, drag-save flight_bar_pos, Reset positions, and 9+ unread cap", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local UI = h.ns.UI
    local T = UI.kit.tokens
    local on_taxi = true
    local many_news = {}
    for i = 1, 12 do
        many_news[i] = {id = "cap-" .. i, title = "Article " .. i, summary = "Summary " .. i, content = "Body " .. i, published_at = "2026-12-30T18:00:00Z", classes = {}}
    end
    api.UnitOnTaxi = function() return on_taxi end
    api.TaxiRequestEarlyLanding = function() end
    api.TigerQuartermasterNewsData = {news = many_news}

    -- Board with 12 unread -> WoW News (9+) fits 112u button at 1.07x shipped TTF width.
    h:fire("PLAYER_CONTROL_LOST")
    local fbar = assert(app.flight_timer_bar, "Flight Timer bar created")
    assert(fbar:is_shown())
    eq(fbar.frame.height, 94, "action row shown -> 94u height")
    eq(fbar.news_btn.label.text, "WoW News (9+)", ">9 unread displays WoW News (9+)")
    assert(measure_ttf_width("QuartermasterSans-SemiBold.ttf", "WoW News (9+)", T.type.action.size) * 1.07 <= 112 - 12,
        "WoW News (9+) fits 112u button at 1.07x shipped TTF width")
    eq(fbar.land_btn.button.width, 24, "Land early square icon button width is 24u")
    eq(fbar.land_btn.button.height, 24, "Land early square icon button height is 24u")
    eq(fbar.land_btn.label.text, "", "Land early square icon button uses empty label text")
    assert(fbar.land_btn.icon and type(fbar.land_btn.icon.texture) == "string" and fbar.land_btn.icon.texture:sub(-10) == "Media\\land",
        "Land early square icon button mounts Media\\land icon")

    -- Toggle Show Land early button OFF -> hides Land early immediately while keeping 94u for WoW News.
    api.TigerQuartermasterDB = nil
    app.handle_action("toggle_flight_land_early")
    eq(s.db.ui.flight_land_early, false, "toggle_flight_land_early persists false")
    eq(api.TigerQuartermasterDB.ui.flight_land_early, false, "flight_land_early synced to SavedVariables")
    assert(not fbar.land_btn.button:IsShown(), "Land early hidden immediately when toggled off")
    assert(fbar.news_btn.button:IsShown(), "WoW News stays visible")
    eq(fbar.frame.height, 94, "height stays 94u while WoW News button is shown")

    -- Toggle Offer WoW news OFF too -> hides WoW News AND shrinks Flight Timer bar cleanly to 56u timer-only mode!
    app.handle_action("toggle_flight_news")
    eq(s.db.ui.flight_news, false, "toggle_flight_news persists false")
    assert(not fbar.news_btn.button:IsShown(), "WoW News button hidden when toggled off")
    eq(fbar.frame.height, 56, "Flight Timer bar shrinks cleanly to 56u when both action buttons are hidden")

    -- Re-enable Offer WoW news -> expands back to 94u; toggle Show flight timer OFF -> hides bar & falls back to banner!
    app.handle_action("toggle_flight_news")
    eq(fbar.frame.height, 94, "re-enabling WoW News restores 94u height")
    assert(fbar.news_btn.button:IsShown(), "WoW News button restored")
    app.handle_action("toggle_flight_timer")
    eq(s.db.ui.flight_timer, false, "toggle_flight_timer persists false")
    eq(api.TigerQuartermasterDB.ui.flight_timer, false, "flight_timer synced to SavedVariables")
    assert(not fbar:is_shown(), "toggling flight_timer off hides Flight Timer bar immediately")
    assert(not fbar.frame.scripts or not fbar.frame.scripts.OnUpdate, "toggling flight_timer off clears OnUpdate")
    assert(app.flight_news_banner and app.flight_news_banner:is_shown(),
        "toggling flight_timer off mid-flight falls back to flight_news_banner when Offer WoW news is on and unread > 0")

    -- Both flight_timer and flight_news off -> nothing shown on flight!
    app.handle_action("toggle_flight_news")
    assert(not app.flight_news_banner:is_shown(), "disabling both flight_timer and flight_news hides banner")
    on_taxi = false; h:fire("PLAYER_CONTROL_GAINED")
    on_taxi = true; h:fire("PLAYER_CONTROL_LOST")
    assert(not fbar:is_shown() and not app.flight_news_banner:is_shown(), "both off shows nothing on next flight")

    -- Re-enable flight_timer + flight_land_early + flight_news -> bar shows again immediately!
    app.handle_action("toggle_flight_timer")
    app.handle_action("toggle_flight_land_early")
    app.handle_action("toggle_flight_news")
    assert(fbar:is_shown() and fbar.land_btn.button:IsShown() and fbar.news_btn.button:IsShown(), "re-enabling restores full 94u Flight Timer bar")

    -- Dragging saves ui.flight_bar_pos via sync_saved_db; a reloaded session restores it; Reset positions and /qm frames reset clear & re-center!
    fbar.frame.point = {"TOPLEFT", api.UIParent, "TOPLEFT", 210, -120}
    api.TigerQuartermasterDB = nil
    fbar.frame.scripts.OnDragStart(fbar.frame)
    fbar.frame.scripts.OnDragStop(fbar.frame)
    assert(s.db.ui.flight_bar_pos ~= nil, "OnDragStop saves ui.flight_bar_pos")
    eq(s.db.ui.flight_bar_pos.point, "TOPLEFT")
    eq(s.db.ui.flight_bar_pos.x, 210)
    eq(s.db.ui.flight_bar_pos.y, -120)
    assert(api.TigerQuartermasterDB and api.TigerQuartermasterDB.ui.flight_bar_pos.x == 210, "flight_bar_pos synced via sync_saved_db")

    -- Fresh session booting with saved ui.flight_bar_pos restores the dragged position on flight.
    local saved_pos = api.TigerQuartermasterDB.ui.flight_bar_pos
    local h_rel, api_rel = boot(true, {
        schema = 2,
        install_id = "flightposreload001",
        next_seq = 1,
        acked_seq = 0,
        outbox = {},
        ui = {flight_bar_pos = saved_pos},
    }, function(a)
        a.UnitOnTaxi = function() return true end
    end)
    h_rel:fire("PLAYER_CONTROL_LOST")
    local fbar_rel = assert(h_rel.ns.app.flight_timer_bar, "reloaded session creates Flight Timer bar")
    eq(fbar_rel.frame.point[1], "TOPLEFT", "reloaded session restores saved point")
    eq(fbar_rel.frame.point[4], 210, "reloaded session restores saved x")
    eq(fbar_rel.frame.point[5], -120, "reloaded session restores saved y")
    h_rel:command("frames reset")
    eq(h_rel.ns.app.live_state.db.ui.flight_bar_pos, nil, "/qm frames reset clears ui.flight_bar_pos")
    eq(fbar_rel.frame.point[1], "TOP", "/qm frames reset re-centers to TOP")
    eq(fbar_rel.frame.point[4], 0, "/qm frames reset re-centers x = 0")
    eq(fbar_rel.frame.point[5], -150, "/qm frames reset re-centers y = -150")
    fbar_rel.frame.point = {"TOPLEFT", api_rel.UIParent, "TOPLEFT", 180, -90}
    fbar_rel.frame.scripts.OnDragStop(fbar_rel.frame)
    eq(h_rel.ns.app.live_state.db.ui.flight_bar_pos.x, 180, "re-dragged before /qm reset")
    h_rel:command("reset")
    if h_rel.ns.app.reset_confirm then h_rel:command("reset confirm") end
    eq(h_rel.ns.app.live_state.db.ui.flight_bar_pos, nil, "/qm reset clears ui.flight_bar_pos")
    eq(fbar_rel.frame.point[1], "TOP", "/qm reset re-centers Flight Timer bar to TOP")
    eq(fbar_rel.frame.point[5], -150, "/qm reset re-centers Flight Timer bar to y = -150")

    -- Reset positions clears ui.flight_bar_pos and re-centers to TOP (0, -150).
    app.handle_action("reset_all_pos")
    eq(s.db.ui.flight_bar_pos, nil, "reset_all_pos clears ui.flight_bar_pos")
    eq(fbar.frame.point[1], "TOP", "reset_all_pos restores TOP anchor")
    eq(fbar.frame.point[4], 0, "reset_all_pos restores x = 0")
    eq(fbar.frame.point[5], -150, "reset_all_pos restores y = -150")

    -- Demo entry hides Flight Timer bar and clears OnUpdate immediately.
    h:command("demo")
    assert(not fbar:is_shown(), "entering demo hides Flight Timer bar")
    assert(not fbar.frame.scripts or not fbar.frame.scripts.OnUpdate, "entering demo clears Flight Timer bar OnUpdate")
    h:command("demo off")
    on_taxi = false; h:fire("PLAYER_CONTROL_GAINED")
end)

check("News read vs unread visual indicators render cleanly and persist db.news_read in both Hub and standalone reader", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local C = h.ns.UI.kit.tokens.color
    api.TigerQuartermasterNewsData = {
        news = {
            {id = "ru-1", title = "Unread Raid Tuning Notes", summary = "First summary.", content = "Body one.", published_at = "2026-12-29T18:00:00Z", classes = {}},
            {id = "ru-2", title = "Article Without Publish Date", summary = "Second summary.", content = "Body two.", classes = {}},
        },
    }

    -- Open Hub Directory -> News: both cards start unread with brand dot + C.ink headline clear of dot.
    open_folded(h, "News")
    local c1, c2 = s.desk.slots[1], s.desk.slots[2]
    assert(c1.unread_dot and c1.unread_dot:IsShown(), "unread card 1 shows brand indicator dot")
    assert(c1.title.point[4] >= 24, "unread headline offset clear of indicator dot")
    eq(c1.title.color[1], C.ink[1], "unread headline uses bright C.ink")
    eq(c1.tag.text, "Dec 29", "unread card 1 shows date tag")
    assert(c1.title.point[4] + c1.title.w <= c1.tag.point[4] - 4, "unread headline clears date tag")

    -- Click card 1 in Hub Directory -> News: marks read AND syncs api.TigerQuartermasterDB.
    api.TigerQuartermasterDB = nil
    c1.card_btn.scripts.OnClick(c1.card_btn)
    assert(api.TigerQuartermasterDB and api.TigerQuartermasterDB.news_read["ru-1"] == true, "Hub news card click persists db.news_read via sync_saved_db")

    -- Go back to list: ru-2 (unread) moves to slot 1, collapsed Read (1) sits in slot 2; expanding shows ru-1 as Read in slot 3.
    local frames_before = #api.frames
    s.desk.slots[1].btn1.button.scripts.OnClick(s.desk.slots[1].btn1.button)
    eq(#api.frames, frames_before, "toggling read state allocates zero frames")
    assert(s.desk.slots[1].unread_dot:IsShown(), "remaining unread card 2 moves to top")
    eq(s.desk.slots[2].row.meta.kind, "news_read_toggle", "collapsed Read (1) archive sits below unread cards")
    s.desk.slots[2].card_btn.scripts.OnClick(s.desk.slots[2].card_btn)
    assert(not s.desk.slots[3].unread_dot:IsShown(), "read card 1 hides unread dot")
    eq(s.desk.slots[3].title.point[4], 12, "read headline returns to left edge 12")
    eq(s.desk.slots[3].title.color[1], C.mut[1], "read headline softens to C.mut")
    eq(s.desk.slots[3].body.color[1], C.dim[1], "read summary stays C.dim")
    eq(s.desk.slots[3].tag.text, "Dec 29", "read card 1 renders clean date only without Read middot")
    eq(s.desk.slots[3].tag.color[1], C.mut[1], "read date tag uses C.mut")
    assert(s.desk.slots[3].title.point[4] + s.desk.slots[3].title.w <= s.desk.slots[3].tag.point[4] - 8, "read headline clears date tag")
    app.view:hide()

    -- Standalone reader: opens remaining unread ru-2, persists via sync_saved_db; All news auto-expands Read (2) with ru-2 in slot 3.
    api.TigerQuartermasterDB = nil
    app.open_flight_news_reader()
    local reader = assert(app.flight_news_reader)
    assert(api.TigerQuartermasterDB and api.TigerQuartermasterDB.news_read["ru-2"] == true, "standalone reader open persists db.news_read via sync_saved_db")
    reader.slots[1].btn1.button.scripts.OnClick(reader.slots[1].btn1.button)
    eq(reader.slots[1].row.meta.kind, "news_read_toggle", "all-read standalone list auto-expands Read (2)")
    assert(not reader.slots[3].unread_dot:IsShown(), "read card 2 hides unread dot in standalone reader")
    assert(not reader.slots[3].tag:IsShown(), "read card without date hides right tag cleanly")
    reader:hide()
end)

check("Long structured h2 and h3 headings split cleanly without overflowing across all 5 viewports at 1.07x shipped TTF widths", function()
    local function boot_ttf107()
        local names = {"Oak", "Alder", "Blair", "Birch"}
        local classes = {"WARLOCK", "WARRIOR", "PRIEST", "MAGE"}
        return boot(true, nil, function(a)
            a.GetGuildRosterInfo = function(i)
                return names[i], "Guild", ({1, 2, 0, 2})[i], 60, nil, nil, nil, nil, i ~= 3, nil, classes[i]
            end
            local orig_create = a.CreateFrame
            a.CreateFrame = function(...)
                local fr = orig_create(...)
                local orig_fs = fr.CreateFontString
                if orig_fs then
                    fr.CreateFontString = function(self, ...)
                        local fs = orig_fs(self, ...)
                        fs.wrap = false
                        fs.justify_v = "MIDDLE"
                        function fs:SetWordWrap(v) self.wrap = v == true end
                        function fs:SetJustifyV(v) self.justify_v = v end
                        local function plain(v)
                            return tostring(v or ""):gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "")
                        end
                        local function font_face(f)
                            local bold = (f.weight and f.weight >= 600)
                                or (f.font_path and f.font_path:find("Bold"))
                                or f.font_flags == "THICKOUTLINE"
                            return bold and "QuartermasterSans-SemiBold.ttf" or "QuartermasterSans-Regular.ttf"
                        end
                        local function width107(f, str)
                            return measure_ttf_width(font_face(f), str, f.font_size or 12) * 1.07
                        end
                        function fs:GetUnboundedStringWidth()
                            return width107(self, plain(self.text))
                        end
                        function fs:GetStringWidth()
                            local uw = self:GetUnboundedStringWidth()
                            return (self.w and self.w < uw) and self.w or uw
                        end
                        function fs:GetStringHeight()
                            local sz = self.font_size or 12
                            local line_h = sz >= 16 and 20 or (sz <= 11 and 14 or 16)
                            local txt = plain(self.text)
                            if txt == "" then return 0 end
                            if not self.wrap or not self.w or self.w <= 0 then return line_h end
                            local sp_w = width107(self, " ")
                            local lines = 0
                            for seg in (txt .. "\n"):gmatch("([^\n]*)\n") do
                                if seg == "" then
                                    lines = lines + 1
                                else
                                    local used = 0
                                    lines = lines + 1
                                    for word in seg:gmatch("%S+") do
                                        local ww = width107(self, word)
                                        if used > 0 and used + sp_w + ww > self.w then
                                            lines = lines + 1
                                            used = ww
                                        else
                                            used = used > 0 and (used + sp_w + ww) or ww
                                        end
                                        while used > self.w do
                                            lines = lines + 1
                                            used = used - self.w
                                        end
                                    end
                                end
                            end
                            return lines * line_h
                        end
                        return fs
                    end
                end
                return fr
            end
        end)
    end

    local h, api, s = boot_ttf107()
    local app = h.ns.app
    local on_taxi = false
    api.UnitOnTaxi = function() return on_taxi end

    local long_heading = ("Warcraft "):rep(210)
    local unbroken_heading = ("W"):rep(500)
    local pipe_and_utf8_heading = ("Warcraft — "):rep(14) .. "||" .. ("World "):rep(40)
    api.TigerQuartermasterNewsData = {
        news = {
            {
                id = "long-headings",
                title = "Long Structured Headings Overflow Regression",
                summary = "Tests long h2 and h3 heading splitting.",
                url = "https://www.wowhead.com/news=9001",
                published_at = "2026-12-30T18:00:00Z",
                classes = {},
                blocks = {
                    {kind = "h2", text = long_heading},
                    {kind = "h3", text = long_heading},
                    {kind = "h2", text = unbroken_heading},
                    {kind = "h3", text = unbroken_heading},
                    {kind = "h2", text = pipe_and_utf8_heading},
                    {kind = "p", text = "Closing paragraph."},
                },
            },
        },
    }

    local function assert_viewport_clean(label, vp, max_h)
        local function check_visible(step_tag)
            for si, sl in ipairs(vp.slots) do
                if sl.frame:IsShown() and sl.frame.point then
                    local bottom = (-sl.frame.point[5]) + sl.frame.height
                    assert(bottom <= max_h, string.format(
                        "%s [%s] slot %d bottom %.1f exceeds viewport height %d (kind=%s)",
                        label, step_tag, si, bottom, max_h,
                        tostring(sl.row and sl.row.meta and sl.row.meta.kind)))
                end
            end
        end
        check_visible("start")
        -- Mixed navigation: wheel down 1, page forward through entire article, wheel up 1, page back to start.
        vp.frame.scripts.OnMouseWheel(vp.frame, -1)
        check_visible("wheel_down_1")
        local steps = 0
        while vp.next_btn.button:IsShown() and vp.next_btn.button:IsEnabled() do
            steps = steps + 1
            assert(steps <= 60, label .. " forward paging must terminate")
            vp.next_btn.button.scripts.OnClick(vp.next_btn.button)
            check_visible("next_" .. steps)
            if steps % 3 == 0 then
                vp.frame.scripts.OnMouseWheel(vp.frame, 1)
                check_visible("wheel_up_mid_" .. steps)
                vp.frame.scripts.OnMouseWheel(vp.frame, -1)
                check_visible("wheel_down_mid_" .. steps)
            end
        end
        local back_steps = 0
        while vp.prev_btn.button:IsShown() and vp.prev_btn.button:IsEnabled() do
            back_steps = back_steps + 1
            assert(back_steps <= 60, label .. " backward paging must terminate")
            vp.prev_btn.button.scripts.OnClick(vp.prev_btn.button)
            check_visible("prev_" .. back_steps)
        end
    end

    -- Viewport 1: Hub (499)
    open_folded(h, "News")
    s.desk.slots[1].card_btn.scripts.OnClick(s.desk.slots[1].card_btn)
    eq(s.desk.body_h, 499, "Hub News body_h is 499")
    assert_viewport_clean("Hub (499)", s.desk, 499)

    -- Verify continuation heading metadata, pipe preservation, and UTF-8 validity.
    local h2_rows, h3_rows = {}, {}
    for _, r in ipairs(s.desk.data_rows) do
        local m = r.meta or {}
        if m.kind == "news_h2" then h2_rows[#h2_rows + 1] = m end
        if m.kind == "news_h3" then h3_rows[#h3_rows + 1] = m end
    end
    assert(#h2_rows > 3, "long h2 blocks split into multiple rows")
    assert(#h3_rows > 2, "long h3 blocks split into multiple rows")
    assert(h2_rows[1].cont ~= true and h2_rows[2].cont == true, "h2 continuation rows carry cont=true")
    assert(h2_rows[1].more == true, "first chunk of split h2 carries more=true")
    assert(h3_rows[1].cont ~= true and h3_rows[2].cont == true, "h3 continuation rows carry cont=true")
    for _, m in ipairs(h2_rows) do
        assert(not m.text:gsub("||", ""):find("|", 1, true), "h2 split preserves || pairs: " .. m.text)
    end
    -- Verify continuation h2 omits extra top gap and hides mid-heading hairline while final chunk shows hairline.
    local saw_h2_first, saw_h2_cont, saw_h2_last = false, false, false
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.kind == "news_h2" then
            if not sl.row.meta.cont and sl.row.meta.more then
                saw_h2_first = true
                assert(not sl.div:IsShown(), "first chunk of split h2 hides mid-heading hairline")
            elseif sl.row.meta.cont and sl.row.meta.more then
                saw_h2_cont = true
                eq(sl.title.point[5], -2, "continuation h2 omits extra top-section gap")
                assert(not sl.div:IsShown(), "middle chunk of split h2 hides mid-heading hairline")
            elseif sl.row.meta.cont and not sl.row.meta.more then
                saw_h2_last = true
                assert(sl.div:IsShown(), "final chunk of split h2 shows bottom hairline")
            end
        end
    end
    if not saw_h2_last then
        local scan = 0
        while not saw_h2_last and s.desk.next_btn.button:IsShown() and s.desk.next_btn.button:IsEnabled() do
            scan = scan + 1
            assert(scan <= 20)
            s.desk.next_btn.button.scripts.OnClick(s.desk.next_btn.button)
            for _, sl in ipairs(s.desk.slots) do
                if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.kind == "news_h2" then
                    if sl.row.meta.cont and sl.row.meta.more then
                        saw_h2_cont = true
                        eq(sl.title.point[5], -2, "continuation h2 omits extra top-section gap")
                        assert(not sl.div:IsShown(), "middle chunk of split h2 hides mid-heading hairline")
                    elseif sl.row.meta.cont and not sl.row.meta.more then
                        saw_h2_last = true
                        eq(sl.title.point[5], -2, "final continuation h2 omits extra top-section gap")
                        assert(sl.div:IsShown(), "final chunk of split h2 shows bottom hairline")
                    end
                end
            end
        end
        s.desk.offset = 0
        s.desk.render()
    end
    assert(saw_h2_first and saw_h2_cont and saw_h2_last, "verified first, continuation, and final split h2 chunks")

    -- Viewport 2: Hub + Copy link (avail <= 435, actual 427)
    s.desk.slots[1].btn2.button.scripts.OnClick(s.desk.slots[1].btn2.button)
    assert(s.desk.input_bar:IsShown(), "Hub Copy link box open")
    assert_viewport_clean("Hub + Copy link (435)", s.desk, 435)
    app.view:hide()

    -- Viewport 3: Standalone flight reader while flying stays full 468u (no embedded strip).
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    s.db.news_read = nil
    app.open_flight_news_reader()
    local reader = assert(app.flight_news_reader, "standalone flight reader open")
    eq(reader.body_h, 468, "Standalone flight reader keeps full body_h 468 while flying")
    assert_viewport_clean("Flight reader (468)", reader, 468)

    -- Viewport 4: Standalone flight reader + Copy link while flying (404)
    reader.slots[1].btn2.button.scripts.OnClick(reader.slots[1].btn2.button)
    assert(reader.input_bar:IsShown(), "Flight reader Copy link box open")
    assert_viewport_clean("Flight reader + Copy link (404)", reader, 404)

    -- Viewport 5: After landing + Copy link (404)
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    eq(reader.body_h, 468, "After landing reader body_h stays 468")
    assert(reader.input_bar:IsShown(), "Copy link box remains open after landing")
    assert_viewport_clean("After landing + Copy link (404)", reader, 404)
    reader:hide()
end)

check("TaxiRequestEarlyLanding before delayed 0.5s promotion preserves learned flight duration", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local now_up = 2000
    local on_taxi = false
    local timers = {}
    local hooked = {}
    local route_key = "Kargath, Badlands>Flame Crest, Burning Steppes"
    s.db.flight_times = {[route_key] = 150}
    api.GetTime = function() return now_up end
    api.UnitOnTaxi = function() return on_taxi end
    api.C_Timer = {After = function(delay, fn) timers[#timers + 1] = {delay = delay, fn = fn} end}
    api.NumTaxiNodes = function() return 2 end
    api.TaxiNodeGetType = function(i) return ({[1] = "CURRENT", [2] = "REACHABLE"})[i] end
    api.TaxiNodeName = function(i) return ({[1] = "Kargath, Badlands", [2] = "Flame Crest, Burning Steppes"})[i] end
    api.TakeTaxiNode = function(slot) if hooked.TakeTaxiNode then hooked.TakeTaxiNode(slot) end end
    api.TaxiRequestEarlyLanding = function() if hooked.TaxiRequestEarlyLanding then hooked.TaxiRequestEarlyLanding() end end
    api.hooksecurefunc = function(fn_name, cb) hooked[fn_name] = cb end

    h:fire("TAXIMAP_OPENED")
    api.TakeTaxiNode(2)
    h:fire("PLAYER_CONTROL_LOST")
    assert(app.active_flight == nil and app.pending_flight ~= nil, "flight stays pending while UnitOnTaxi is still false")
    assert(#timers >= 1, "delayed 0.5s promotion timer scheduled")

    -- UnitOnTaxi flips true and player requests early landing BEFORE the 0.5s timer fires.
    on_taxi = true
    api.TaxiRequestEarlyLanding()
    timers[#timers].fn()

    now_up = now_up + 32
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    eq(s.db.flight_times[route_key], 150, "early landing before delayed promotion must not overwrite 150s with 32s")
end)

check("Mid-flight login or reload on PLAYER_ENTERING_WORLD shows flight-news banner and respects all guards", function()
    local function boot_midflight(extra)
        extra = extra or {}
        local on_taxi = extra.on_taxi ~= false
        local hh, aapi, ss = boot(true, extra.saved, function(a)
            a.UnitOnTaxi = function() return on_taxi end
            a.TigerQuartermasterNewsData = {
                news = extra.news or {
                    {id = "mf-1", title = "Mid-Flight Reload Article", summary = "Summary.", content = "Body.", published_at = "2026-12-30T18:00:00Z", classes = {}},
                },
            }
        end)
        if extra.in_combat then aapi.mock.in_combat = true end
        hh:fire("PLAYER_ENTERING_WORLD")
        return hh, aapi, ss
    end

    -- Fresh session booting mid-flight shows Flight Timer bar immediately (even with 0 unread) without duplicate banner.
    local h1, _, s1 = boot_midflight()
    local app1 = h1.ns.app
    assert(app1.active_flight and app1.active_flight.unknown_start == true, "mid-flight PEW creates unknown_start active_flight")
    assert(app1.flight_timer_bar and app1.flight_timer_bar:is_shown(), "mid-flight PEW shows Flight Timer bar immediately")
    assert(not app1.flight_news_banner or not app1.flight_news_banner:is_shown(), "mid-flight PEW does not show duplicate banner")
    eq(app1.flight_timer_bar.dest_fs.text, "On a flight path")
    app1.flight_timer_bar.news_btn.button.scripts.OnClick(app1.flight_timer_bar.news_btn.button)
    assert(app1.flight_news_reader and app1.flight_news_reader:is_shown(), "clicking WoW News opens standalone reader")
    assert(app1.flight_news_reader.flight_strip == nil, "standalone reader has no baked-in flight strip")
    app1.flight_news_reader:hide()
    eq(s1.db.news_read["mf-1"], true)

    -- Fallback mode (flight_timer = false, flight_news = true): shows compact banner once per flight on PEW.
    local h_fb = boot_midflight({saved = {schema = 2, install_id = "mfguard00000000000", next_seq = 1, acked_seq = 0, outbox = {}, ui = {flight_timer = false, flight_news = true}}})
    assert(h_fb.ns.app.flight_news_banner and h_fb.ns.app.flight_news_banner:is_shown(), "mid-flight PEW fallback shows banner when flight_timer is off")
    h_fb.ns.app.flight_news_banner:hide()
    h_fb:fire("PLAYER_ENTERING_WORLD")
    assert(not h_fb.ns.app.flight_news_banner:is_shown(), "repeat PEW respects flight_prompted guard")

    -- Guard: ui.flight_news == false and ui.flight_timer == false suppresses both while still syncing active_flight.
    local h2 = boot_midflight({saved = {schema = 2, install_id = "mfguard00000000001", next_seq = 1, acked_seq = 0, outbox = {}, ui = {flight_timer = false, flight_news = false}}})
    assert(h2.ns.app.active_flight and h2.ns.app.active_flight.unknown_start == true, "disabled flight UI still tracks active_flight")
    assert(not h2.ns.app.flight_timer_bar or not h2.ns.app.flight_timer_bar:is_shown(), "disabled flight_timer suppresses bar")
    assert(not h2.ns.app.flight_news_banner or not h2.ns.app.flight_news_banner:is_shown(), "disabled flight_news suppresses PEW banner")

    -- Guard: combat suppresses both bar and banner while still syncing active_flight.
    local h3 = boot_midflight({in_combat = true})
    assert(h3.ns.app.active_flight and h3.ns.app.active_flight.unknown_start == true, "combat mid-flight still tracks active_flight")
    assert(not h3.ns.app.flight_timer_bar or not h3.ns.app.flight_timer_bar:is_shown(), "combat suppresses PEW Flight Timer bar")
    assert(not h3.ns.app.flight_news_banner or not h3.ns.app.flight_news_banner:is_shown(), "combat suppresses PEW banner")

    -- Guard: zero unread articles STILL shows Flight Timer bar by default, and suppresses fallback banner when timer is off.
    local h4 = boot_midflight({saved = {schema = 2, install_id = "mfguard00000000002", next_seq = 1, acked_seq = 0, outbox = {}, news_read = {["mf-1"] = true}}})
    assert(h4.ns.app.flight_timer_bar and h4.ns.app.flight_timer_bar:is_shown(), "zero unread still shows Flight Timer bar")
    assert(not h4.ns.app.flight_news_banner or not h4.ns.app.flight_news_banner:is_shown(), "zero unread suppresses PEW banner")
    local h5 = boot_midflight({saved = {schema = 2, install_id = "mfguard00000000003", next_seq = 1, acked_seq = 0, outbox = {}, ui = {flight_timer = false}, news_read = {["mf-1"] = true}}})
    assert(not h5.ns.app.flight_news_banner or not h5.ns.app.flight_news_banner:is_shown(), "zero unread suppresses fallback banner when timer off")
end)

check("Failed taxi map refresh clears stale app.taxi_map and pending_flight so reverse route is never saved", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local now_up = 3000
    local on_taxi = false
    local map_available = true
    local slots = {
        [1] = {name = "Kargath, Badlands", kind = "CURRENT"},
        [2] = {name = "Flame Crest, Burning Steppes", kind = "REACHABLE"},
    }
    local hooked = {}
    api.GetTime = function() return now_up end
    api.UnitOnTaxi = function() return on_taxi end
    api.NumTaxiNodes = function()
        if not map_available then return nil end
        return #slots
    end
    api.TaxiNodeGetType = function(i) return slots[i] and slots[i].kind or nil end
    api.TaxiNodeName = function(i) return slots[i] and slots[i].name or nil end
    api.TakeTaxiNode = function(slot) if hooked.TakeTaxiNode then hooked.TakeTaxiNode(slot) end end
    api.TaxiRequestEarlyLanding = function() if hooked.TaxiRequestEarlyLanding then hooked.TaxiRequestEarlyLanding() end end
    api.hooksecurefunc = function(fn_name, cb) hooked[fn_name] = cb end

    -- Initial map at Kargath captured cleanly.
    h:fire("TAXIMAP_OPENED")
    assert(app.taxi_map and app.taxi_map.origin == "Kargath, Badlands", "initial Kargath map captured")
    api.TakeTaxiNode(2)
    assert(app.pending_flight ~= nil, "stale pending_flight created before next map open")

    -- Return map at Flame Crest: slots reversed, but NumTaxiNodes() is unavailable.
    slots = {
        [1] = {name = "Kargath, Badlands", kind = "REACHABLE"},
        [2] = {name = "Flame Crest, Burning Steppes", kind = "CURRENT"},
    }
    map_available = false
    h:fire("TAXIMAP_OPENED")

    -- Click current slot 2, then reachable slot 1, and complete the 55s return flight.
    api.TakeTaxiNode(2)
    api.TakeTaxiNode(1)
    now_up = now_up + 1
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    now_up = now_up + 55
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    local reverse_saved = s.db.flight_times and s.db.flight_times["Kargath, Badlands>Flame Crest, Burning Steppes"] or nil
    eq(reverse_saved, nil, "failed return map refresh must not save 55s under reverse Kargath>Flame Crest route")
    eq(app.taxi_map, nil, "failed TAXIMAP_OPENED cleared stale app.taxi_map")
    eq(app.pending_flight, nil, "failed TAXIMAP_OPENED cleared stale app.pending_flight")

    -- Fallback safety: partial cached map without slot 3 must not pair live TaxiNodeName(3) with cached origin when live snapshot fails.
    app.taxi_map = {origin = "Kargath, Badlands", nodes = {[1] = {name = "Kargath, Badlands", kind = "CURRENT"}}}
    slots[3] = {name = "Booty Bay, Stranglethorn", kind = "REACHABLE"}
    map_available = false
    api.TakeTaxiNode(3)
    eq(app.pending_flight, nil, "TakeTaxiNode fallback refuses live node info without confirmed live origin")
end)

check("Live-test upgrade 1: Carved Stone 54u flight strip shows seed countdown in 16pt C.brand and gliding faction mount badge", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local UI = h.ns.UI
    local T = UI.kit.tokens
    local C = T.color
    local now_up = 5000
    local on_taxi = false
    local faction = "Horde"
    local hooked = {}
    local slots = {
        [1] = {name = "Undercity, Tirisfal", kind = "CURRENT"},
        [2] = {name = "Tarren Mill, Hillsbrad", kind = "REACHABLE"},
        [3] = {name = "Custom Keep, Nowhere", kind = "REACHABLE"},
    }
    api.GetTime = function() return now_up end
    api.UnitOnTaxi = function() return on_taxi end
    api.UnitFactionGroup = function() return faction end
    api.NumTaxiNodes = function() return #slots end
    api.TaxiNodeGetType = function(i) return slots[i] and slots[i].kind or nil end
    api.TaxiNodeName = function(i) return slots[i] and slots[i].name or nil end
    api.TakeTaxiNode = function(slot) if hooked.TakeTaxiNode then hooked.TakeTaxiNode(slot) end end
    api.TaxiRequestEarlyLanding = function() if hooked.TaxiRequestEarlyLanding then hooked.TaxiRequestEarlyLanding() end end
    api.hooksecurefunc = function(fn_name, cb) hooked[fn_name] = cb end
    api.TigerQuartermasterNewsData = {
        news = {{id = "badge-1", title = "Flight Badge Article", summary = "Summary.", content = "Body.", published_at = "2026-12-30T18:00:00Z", classes = {}}},
    }

    eq(UI.FLIGHT_TIMER_WIDTH, 380, "flight timer bar width is 380u")
    eq(UI.FLIGHT_TIMER_HEIGHT, 94, "flight timer bar full height is 94u")
    eq(UI.FLIGHT_TIMER_COMPACT_HEIGHT, 56, "flight timer bar compact height is 56u")

    -- Horde seeded flight (Undercity -> Tarren Mill = 140s): shows 2:20 in 16pt C.brand + Wyvern badge gliding smoothly.
    h:fire("TAXIMAP_OPENED")
    api.TakeTaxiNode(2)
    now_up = now_up + 1
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    local fbar = assert(app.flight_timer_bar, "Flight Timer bar open")
    assert(fbar.badge and fbar.badge:IsShown(), "faction mount badge visible on seeded flight")
    eq(fbar.badge.width, 20, "mount badge width 20")
    eq(fbar.badge.height, 20, "mount badge height 20")
    eq(fbar.badge_icon.texture, "Interface\\Icons\\Ability_Mount_Wyvern_01", "Horde shows Wyvern mount icon")
    eq(fbar.bar.width, 352, "progress track width is 352u")
    eq(fbar.bar.height, 6, "progress track height is 6u")
    eq(fbar.timer_fs.font_size, T.type.title.size, "known countdown uses 16pt token")
    eq(fbar.timer_fs.color[1], C.brand[1], "known countdown uses C.brand")
    eq(fbar.timer_fs.text, "2:20", "Undercity -> Tarren Mill starts at 2:20 seed countdown")

    -- Tick halfway (70s of 140s) with zero frame allocations and verify badge glides to midpoint.
    local frames_before = #api.frames
    now_up = now_up + 70
    fbar.frame.scripts.OnUpdate(fbar.frame, 0.016)
    eq(#api.frames, frames_before, "flight tick allocates zero frames")
    eq(fbar.timer_fs.text, "1:10", "countdown reaches 1:10 at midpoint")
    eq(fbar.badge.point[4], 0.5 * 352, "mount badge centered at midpoint of 352u track")

    -- Land after 120s -> learns 120s in flight_base_times; next flight as Alliance uses Gryphon icon and learned 2:00.
    now_up = now_up + 50
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    assert(not fbar.badge:IsShown(), "mount badge hides on landing")
    eq(s.db.flight_base_times["Undercity, Tirisfal>Tarren Mill, Hillsbrad"], 120, "landing learns exact 120s")

    faction = "Alliance"
    h:fire("TAXIMAP_OPENED")
    api.TakeTaxiNode(2)
    now_up = now_up + 1
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    eq(fbar.badge_icon.texture, "Interface\\Icons\\Ability_Mount_Gryphon_01", "Alliance shows Gryphon mount icon")
    eq(fbar.timer_fs.text, "2:00", "learned 120s overrides 140s seed")
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")

    -- Unseeded custom route hides mount badge and uses 12pt C.mut elapsed clock.
    h:fire("TAXIMAP_OPENED")
    api.TakeTaxiNode(3)
    now_up = now_up + 1
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    assert(not fbar.badge:IsShown(), "mount badge hidden when duration unknown")
    eq(fbar.timer_fs.font_size, T.type.body.size, "unknown duration uses 12pt body token")
    eq(fbar.timer_fs.color[1], C.mut[1], "unknown duration uses C.mut")
    eq(fbar.timer_fs.text, "0:00", "unknown route starts elapsed at 0:00")
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
end)

check("Live-test upgrade 2: Market pins filter hero and column header, mounts 4px draggable scrollbar on Hub and flight reader with zero idle OnUpdate", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local UI = h.ns.UI
    local C = UI.kit.tokens.color
    local many = {}
    for i = 1, 30 do
        many[i] = {item_id = 2000 + i, item_name = "Consumable " .. i, buyout = 11875000, craft_cost = 9845000, trend_pct = 5, savesByCrafting = 2030000}
    end
    api.TigerQuartermasterMarketData = {items = many}
    open_folded(h, "Market")
    local desk = assert(s.desk, "desk mounted")
    assert(desk.scrollbar and desk.scrollbar.track:IsShown(), "4px scrollbar shown when Market overflows")
    eq(desk.scrollbar.track.width, 4, "scrollbar width is 4u")
    eq(desk.scrollbar.track.point[1], "TOPRIGHT", "scrollbar anchored TOPRIGHT")
    eq(desk.scrollbar.track.point[4], -2, "scrollbar right inset is -2u")
    eq(#desk.pinned_rows, 2, "Market pins BOTH filter hero and column header")
    eq(#desk.data_rows, 30, "Market scrollable data_rows excludes pinned hero and header")
    assert(desk.slots[1].row.meta.kind == "hero" and desk.slots[2].row.meta.kind == "section", "top 2 slots hold pinned hero and column header")
    assert(desk.slots[3].frame.width <= UI.PAGE.W - 10, "scrollable rows clear 4px scrollbar by >= 4u")
    eq(desk.status.text, string.format("1 to %d of 30", desk.shown_data), "status reflects scrollable data rows")

    -- Scroll via scrollbar drag (attach OnUpdate only during drag, clear on mouse up), verifying hero + header remain pinned!
    local sb = desk.scrollbar
    local track = sb.track
    assert(not track.scripts or not track.scripts.OnUpdate, "scrollbar has zero idle OnUpdate")
    local cursor_y = 200
    api.GetCursorPosition = function() return 560, cursor_y end
    track.GetEffectiveScale = function() return 1 end
    track.GetTop = function() return 400 end
    -- Hover highlights thumb in C.brand; leave restores C.bevel.
    track.scripts.OnEnter(track)
    eq(sb.thumb._qm_bg_r, C.brand[1], "scrollbar thumb highlights C.brand on hover")
    track.scripts.OnLeave(track)
    eq(sb.thumb._qm_bg_r, C.bevel[1], "scrollbar thumb restores C.bevel on leave")
    -- MouseDown near bottom of track jumps offset and attaches drag OnUpdate.
    cursor_y = 400 - sb.track_h + 4
    track.scripts.OnMouseDown(track, "LeftButton")
    assert(track.scripts.OnUpdate ~= nil, "active drag attaches OnUpdate")
    assert(desk.offset > 0, "clicking/dragging scrollbar advances offset")
    assert(desk.slots[1].row.meta.kind == "hero" and desk.slots[2].row.meta.kind == "section", "hero and column header stay pinned after scroll")
    assert(desk.slots[3].row.meta.p_name ~= "Consumable 1", "scrollable rows advance underneath pinned headers")
    -- Drag back toward top via OnUpdate, then release mouse -> OnUpdate cleared to nil.
    cursor_y = 398
    track.scripts.OnUpdate(track, 0.05)
    eq(desk.offset, 0, "dragging thumb to top restores offset 0")
    track.scripts.OnMouseUp(track, "LeftButton")
    assert(track.scripts.OnUpdate == nil, "mouse up clears scrollbar drag OnUpdate")

    -- When rows fit on one page, scrollbar hides cleanly.
    api.TigerQuartermasterMarketData = {items = {many[1], many[2]}}
    desk.render()
    assert(not sb.track:IsShown(), "scrollbar hides when rows fit on one page")

    -- Standalone Flight News reader also mounts pooled 4px scrollbar on overflow and hides when fitting.
    local big_news = {}
    for i = 1, 15 do
        big_news[i] = {id = "sb-n-" .. i, title = "News Item " .. i, summary = "Summary text for item " .. i, content = "Body.", published_at = "2026-12-30T18:00:00Z", classes = {}}
    end
    api.TigerQuartermasterNewsData = {news = big_news}
    app.open_flight_news_reader()
    local reader = assert(app.flight_news_reader)
    reader.slots[1].btn1.button.scripts.OnClick(reader.slots[1].btn1.button)
    assert(reader.scrollbar and reader.scrollbar.track:IsShown(), "standalone flight news reader shows 4px scrollbar on overflow")
    assert(not reader.scrollbar.track.scripts or not reader.scrollbar.track.scripts.OnUpdate, "standalone reader scrollbar has zero idle OnUpdate")
    reader:hide()
end)

check("Live-test upgrade 3: Market lives under Raid -> Overview unified strip and Professions has 4 tabs", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local UI = h.ns.UI
    eq(UI.ROUTE_BY_VIEW.Market.page, "overview", "Market canonical host is overview")
    eq(UI.ROUTE_BY_WORD.market.page, "overview", "/qm market resolves to overview")
    local craft_tabs = {}
    for _, t in ipairs(UI.ROUTE_BY_PAGE.crafts.tabs) do craft_tabs[#craft_tabs + 1] = t.key end
    eq(table.concat(craft_tabs, ","), "browse,recipes,crafters,bank", "Professions trimmed to 4 tabs")

    app.open_route("overview")
    local v = app.view
    assert(v.strip.frame:IsShown(), "Overview renders unified header tab strip")
    local shown_labels = {}
    for _, tb in ipairs(v.strip.buttons) do
        if tb.button:IsShown() then shown_labels[#shown_labels + 1] = tb.label.text end
    end
    eq(shown_labels[#shown_labels], "Market", "Market appears as tab in Overview unified strip")
    assert(app.raid_tools.overview.chips == nil or next(app.raid_tools.overview.chips) == nil, "duplicate internal overview chips retired")

    -- Clicking Market via /qm market opens Overview -> Market and hides overview_panel (including counts).
    h:command("market")
    eq(v.active_page, "overview", "/qm market selects Overview in sidebar")
    eq(v.sub, "Market", "/qm market opens Market folded view")
    assert(not v.overview_panel:IsShown(), "Overview native panel and counts hide on Market tab")
    assert(s.desk.frame:IsShown(), "Market view visible in HubPages")
end)

check("Review #1: backward paging < measures unmeasured variable-height News cards at 1.07x TTF width without skipping rows", function()
    local function boot_ttf107_news()
        local names = {"Oak", "Alder", "Blair", "Birch"}
        local classes = {"WARLOCK", "WARRIOR", "PRIEST", "MAGE"}
        return boot(true, nil, function(a)
            a.GetGuildRosterInfo = function(i)
                return names[i], "Guild", ({1, 2, 0, 2})[i], 60, nil, nil, nil, nil, i ~= 3, nil, classes[i]
            end
            local orig_create = a.CreateFrame
            a.CreateFrame = function(...)
                local fr = orig_create(...)
                local orig_fs = fr.CreateFontString
                if orig_fs then
                    fr.CreateFontString = function(self, ...)
                        local fs = orig_fs(self, ...)
                        fs.wrap = false
                        fs.justify_v = "MIDDLE"
                        function fs:SetWordWrap(v) self.wrap = v == true end
                        function fs:SetJustifyV(v) self.justify_v = v end
                        local function plain(v)
                            return tostring(v or ""):gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "")
                        end
                        local function font_face(f)
                            local bold = (f.weight and f.weight >= 600)
                                or (f.font_path and f.font_path:find("Bold"))
                                or f.font_flags == "THICKOUTLINE"
                            return bold and "QuartermasterSans-SemiBold.ttf" or "QuartermasterSans-Regular.ttf"
                        end
                        local function width107(f, str)
                            return measure_ttf_width(font_face(f), str, f.font_size or 12) * 1.07
                        end
                        function fs:GetUnboundedStringWidth()
                            return width107(self, plain(self.text))
                        end
                        function fs:GetStringWidth()
                            local uw = self:GetUnboundedStringWidth()
                            return (self.w and self.w < uw) and self.w or uw
                        end
                        function fs:GetStringHeight()
                            local sz = self.font_size or 12
                            local line_h = sz >= 16 and 20 or (sz <= 11 and 14 or 16)
                            local txt = plain(self.text)
                            if txt == "" then return 0 end
                            if not self.wrap or not self.w or self.w <= 0 then return line_h end
                            local sp_w = width107(self, " ")
                            local lines = 0
                            for seg in (txt .. "\n"):gmatch("([^\n]*)\n") do
                                if seg == "" then
                                    lines = lines + 1
                                else
                                    local used = 0
                                    lines = lines + 1
                                    for word in seg:gmatch("%S+") do
                                        local ww = width107(self, word)
                                        if used > 0 and used + sp_w + ww > self.w then
                                            lines = lines + 1
                                            used = ww
                                        else
                                            used = used > 0 and (used + sp_w + ww) or ww
                                        end
                                        while used > self.w do
                                            lines = lines + 1
                                            used = used - self.w
                                        end
                                    end
                                end
                            end
                            return lines * line_h
                        end
                        return fs
                    end
                end
                return fr
            end
        end)
    end

    local h, api, s = boot_ttf107_news()
    local app = h.ns.app
    local articles = {}
    local summary = ("WoW "):rep(40)
    for i = 1, 30 do
        articles[i] = {
            id = "rev1-" .. i,
            title = "Note " .. i,
            summary = summary,
            content = "Body " .. i,
            published_at = "2026-12-30T18:00:00Z",
            classes = {},
        }
    end
    api.TigerQuartermasterNewsData = {news = articles}

    local function verify_drag_bottom_then_page_back(label, vp, max_h)
        local sb = assert(vp.scrollbar, label .. " has scrollbar")
        local track = sb.track
        assert(track:IsShown(), label .. " scrollbar shown for 30 variable-height news cards")
        local cursor_y = 400
        api.GetCursorPosition = function() return 560, cursor_y end
        track.GetEffectiveScale = function() return 1 end
        track.GetTop = function() return 400 end

        -- Drag scrollbar to the bottom.
        cursor_y = 400 - sb.track_h
        track.scripts.OnMouseDown(track, "LeftButton")
        if track.scripts.OnUpdate then track.scripts.OnUpdate(track, 0.05) end
        track.scripts.OnMouseUp(track, "LeftButton")

        local visited = {}
        local function record_and_check(step_tag)
            for si, sl in ipairs(vp.slots) do
                if sl.frame:IsShown() and sl.frame.point then
                    local bottom = (-sl.frame.point[5]) + sl.frame.height
                    assert(bottom <= max_h, string.format(
                        "%s [%s] slot %d bottom %.1f exceeds %d", label, step_tag, si, bottom, max_h))
                end
            end
            local first_row = vp.offset + 1
            local last_row = vp.offset + vp.shown_data
            for idx = first_row, last_row do visited[idx] = true end
            return first_row, last_row
        end

        local prev_first, prev_last = record_and_check("bottom")
        eq(prev_last, 30, label .. " drag to bottom reaches article 30")
        local frames_before = #api.frames
        local steps = 0
        while vp.offset > 0 do
            steps = steps + 1
            assert(steps <= 30, label .. " backward paging must terminate")
            assert(vp.prev_btn.button:IsShown() and vp.prev_btn.button:IsEnabled(), label .. " < button enabled")
            vp.prev_btn.button.scripts.OnClick(vp.prev_btn.button)
            local first_row, last_row = record_and_check("prev_" .. steps)
            assert(first_row < prev_first, string.format(
                "%s step %d did not move backward (%d -> %d)", label, steps, prev_first, first_row))
            assert(last_row >= prev_first - 1, string.format(
                "%s step %d skipped row(s): %d..%d -> %d..%d", label, steps, prev_first, prev_last, first_row, last_row))
            prev_first, prev_last = first_row, last_row
        end
        eq(#api.frames, frames_before, label .. " backward paging allocates zero frames")
        for idx = 1, 30 do
            assert(visited[idx], string.format("%s missed article %d during backward paging", label, idx))
        end
    end

    open_folded(h, "News")
    verify_drag_bottom_then_page_back("Hub News", s.desk, s.desk.body_h)
    app.view:hide()

    app.open_flight_news_reader()
    local reader = assert(app.flight_news_reader)
    reader.slots[1].btn1.button.scripts.OnClick(reader.slots[1].btn1.button)
    verify_drag_bottom_then_page_back("Standalone Flight News", reader, reader.body_h)
    reader:hide()
end)

check("Review #2: scrollbar drag stops synchronously on PLAYER_REGEN_DISABLED, combat OnUpdate, and lost OnMouseUp after OnLeave", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local many = {}
    for i = 1, 30 do
        many[i] = {item_id = 81000 + i, item_name = "Drag Item " .. i, buyout = 10000 * i, craft_cost = 9000 * i}
    end
    api.TigerQuartermasterMarketData = {items = many}
    open_folded(h, "Market")

    local desk = s.desk
    local sb = assert(desk.scrollbar)
    local track = sb.track
    local cursor_y = 300
    local left_down = true
    api.GetCursorPosition = function() return 560, cursor_y end
    api.IsMouseButtonDown = function(btn) return btn == "LeftButton" and left_down end
    track.GetEffectiveScale = function() return 1 end
    track.GetTop = function() return 400 end

    -- Case A: PLAYER_REGEN_DISABLED immediately stops drag and clears OnUpdate without waiting for OnUpdate.
    track.scripts.OnMouseDown(track, "LeftButton")
    assert(sb.dragging == true and track.scripts.OnUpdate ~= nil, "drag active before combat")
    api.mock.in_combat = true
    h:fire("PLAYER_REGEN_DISABLED")
    assert(sb.dragging == false, "PLAYER_REGEN_DISABLED synchronously clears dragging")
    assert(track.scripts.OnUpdate == nil, "PLAYER_REGEN_DISABLED synchronously clears OnUpdate")

    -- Starting a drag while in combat does not attach OnUpdate.
    track.scripts.OnMouseDown(track, "LeftButton")
    assert(sb.dragging == false and track.scripts.OnUpdate == nil, "drag refuses to start during combat")

    -- Case B: combat entering before OnUpdate cancels drag on next tick.
    api.mock.in_combat = false
    track.scripts.OnMouseDown(track, "LeftButton")
    assert(sb.dragging == true and track.scripts.OnUpdate ~= nil, "drag active out of combat")
    api.mock.in_combat = true
    track.scripts.OnUpdate(track, 0.05)
    assert(sb.dragging == false and track.scripts.OnUpdate == nil, "OnUpdate stops drag when combat is active")

    -- Case C: OnLeave followed by released LeftButton without OnMouseUp cancels stranded drag.
    api.mock.in_combat = false
    left_down = true
    track.scripts.OnMouseDown(track, "LeftButton")
    assert(sb.dragging == true and track.scripts.OnUpdate ~= nil, "drag active before OnLeave")
    track.scripts.OnLeave(track)
    left_down = false
    track.scripts.OnUpdate(track, 0.05)
    assert(sb.dragging == false and track.scripts.OnUpdate == nil, "released LeftButton after OnLeave cancels stranded drag")

    -- Case D: standalone flight reader scrollbar also stops drag on PLAYER_REGEN_DISABLED.
    local big_news = {}
    for i = 1, 20 do
        big_news[i] = {id = "drag-n-" .. i, title = "News " .. i, summary = "Summary " .. i, content = "Body.", published_at = "2026-12-30T18:00:00Z", classes = {}}
    end
    api.TigerQuartermasterNewsData = {news = big_news}
    left_down = true
    app.open_flight_news_reader()
    local reader = assert(app.flight_news_reader)
    reader.slots[1].btn1.button.scripts.OnClick(reader.slots[1].btn1.button)
    local rsb = assert(reader.scrollbar)
    rsb.track.GetEffectiveScale = function() return 1 end
    rsb.track.GetTop = function() return 400 end
    rsb.track.scripts.OnMouseDown(rsb.track, "LeftButton")
    assert(rsb.dragging == true and rsb.track.scripts.OnUpdate ~= nil, "reader drag active before combat")
    api.mock.in_combat = true
    h:fire("PLAYER_REGEN_DISABLED")
    assert(rsb.dragging == false and rsb.track.scripts.OnUpdate == nil, "PLAYER_REGEN_DISABLED stops reader drag")
end)

check("Review #3: Market filter buttons reset scroll offset, hide fitting scrollbar, and stop active drag", function()
    local h, api, s = boot_measured()
    local many, de = {}, {}
    for i = 1, 50 do
        many[i] = {item_id = 82000 + i, item_name = "Market Row " .. i, buyout = 5000 * i, craft_cost = 4000 * i}
    end
    for i = 1, 10 do
        de[i] = {quality = "Rare", itemLevels = tostring(40 + i) .. "-" .. tostring(41 + i), armor = 100 * i, weapon = 200 * i}
    end
    api.TigerQuartermasterMarketData = {items = many, disenchant = de}
    s.market_mode = "all"
    open_folded(h, "Market")

    local desk = s.desk
    for _ = 1, 6 do desk.frame.scripts.OnMouseWheel(desk.frame, -1) end
    eq(desk.offset, 6, "scrolled down 6 rows in All")

    -- Start an active scrollbar drag before clicking Disenchant.
    local sb = assert(desk.scrollbar)
    api.GetCursorPosition = function() return 560, 350 end
    sb.track.GetEffectiveScale = function() return 1 end
    sb.track.GetTop = function() return 400 end
    sb.track.scripts.OnMouseDown(sb.track, "LeftButton")
    assert(sb.dragging == true, "drag started before filter switch")

    -- Click Disenchant toggle in pinned hero slot.
    desk.slots[1].btn3.button.scripts.OnClick(desk.slots[1].btn3.button)
    eq(desk.offset, 0, "Disenchant filter resets offset to 0")
    eq(#desk.data_rows, 10, "Disenchant has 10 scrollable rows")
    eq(desk.shown_data, 10, "all 10 Disenchant rows visible on page 1")
    eq(desk.slots[3].row.title, "Disenchant: Rare 41-42", "first Disenchant row shown at top")
    assert(not sb.track:IsShown(), "scrollbar hidden when all 10 Disenchant rows fit")
    assert(sb.dragging == false and sb.track.scripts.OnUpdate == nil, "filter switch stops active drag")
    eq(desk.status.text, "", "status clears pagination range when all rows fit")

    -- With 20 Disenchant rows, scrolling in Disenchant and switching back to All also resets to row 1.
    for i = 11, 20 do
        de[i] = {quality = "Rare", itemLevels = tostring(40 + i) .. "-" .. tostring(41 + i), armor = 100 * i, weapon = 200 * i}
    end
    desk.render()
    for _ = 1, 4 do desk.frame.scripts.OnMouseWheel(desk.frame, -1) end
    eq(desk.offset, 4, "scrolled down 4 rows in Disenchant")
    desk.slots[1].btn1.button.scripts.OnClick(desk.slots[1].btn1.button)
    eq(desk.offset, 0, "switching back to All resets offset to 0")
    eq(desk.status.text, string.format("1 to %d of %d", desk.shown_data, #desk.data_rows), "All opens at row 1")
end)

check("Review #4: Market All pins Disenchant column header and counts only scrollable rows with disenchant-only data", function()
    local h, api, s = boot_measured()
    local de = {}
    for i = 1, 20 do
        de[i] = {quality = "Rare", itemLevels = tostring(20 + i) .. "-" .. tostring(21 + i), armor = 100 * i, weapon = 200 * i}
    end
    api.TigerQuartermasterStrategies = nil
    api.TigerQuartermasterMarketData = {items = {}, disenchant = de}
    s.market_mode = "all"
    open_folded(h, "Market")

    local desk = s.desk
    eq(#desk.data_rows, 20, "disenchant-only All counts 20 scrollable rows, not 21")
    eq(desk.slots[1].row.meta.kind, "hero", "slot 1 holds pinned hero")
    eq(desk.slots[2].row.meta.kind, "section", "slot 2 holds pinned Disenchant header")
    assert(desk.slots[2].row.meta.pinned == true, "Disenchant header marked pinned in disenchant-only All")
    eq(desk.slots[2].row.title, "Disenchant value", "pinned header is Disenchant value")
    eq(desk.status.text, string.format("1 to %d of 20", desk.shown_data), "status shows 1 to N of 20")

    desk.frame.scripts.OnMouseWheel(desk.frame, -1)
    eq(desk.offset, 1, "scrolled down 1 row")
    eq(desk.slots[1].row.meta.kind, "hero", "hero stays pinned after scroll")
    eq(desk.slots[2].row.meta.kind, "section", "Disenchant header stays pinned after scroll")
    eq(desk.slots[2].row.title, "Disenchant value", "Armor and Weapon header stays pinned after scroll")
    eq(desk.slots[3].row.title, "Disenchant: Rare 22-23", "row 2 moves to first scrollable slot")
    eq(desk.status.text, string.format("2 to %d of 20", 1 + desk.shown_data), "status stays out of 20 after scroll")
end)

check("UX Polish #1: Profile -> Character title-cases specs and hides unknown Active spec", function()
    local h, api, s = boot_measured()
    s.ledger.you_profile = {
        character = "Oak", character_id = 42, version = "v2",
        spec = "affliction", active_spec = nil, differs_from_me = false,
        missing_enchants = {},
    }
    open_folded(h, "Passport")
    eq(s.desk.slots[1].hero.text, "Affliction", "lowercase spec title-cased in hero figure")
    eq(s.desk.slots[1].body.text, "Oak", "unknown nil active_spec shows character name only without Active spec ?")
    local p_nil = page(s, "Passport")
    assert(not p_nil:find("Active spec", 1, true), "plain text omits Active spec when nil")

    s.ledger.you_profile.spec = "feral_dps"
    s.ledger.you_profile.active_spec = ""
    s.desk.render()
    eq(s.desk.slots[1].hero.text, "Feral Dps", "underscore slug spec title-cased")
    eq(s.desk.slots[1].body.text, "Oak", "empty active_spec shows character name only")

    s.ledger.you_profile.spec = "beast-mastery"
    s.ledger.you_profile.active_spec = "marksmanship"
    s.desk.render()
    eq(s.desk.slots[1].hero.text, "Beast Mastery", "hyphen slug spec title-cased")
    eq(s.desk.slots[1].body.text, "Oak (Marksmanship)", "present active_spec renders formatted spec label without middot")

    s.ledger.you_profile.spec = nil
    s.ledger.you_profile.active_spec = nil
    s.desk.render()
    eq(s.desk.slots[1].hero.text, "?", "nil spec falls back to ?")
    eq(s.desk.slots[1].body.text, "Oak", "nil spec + nil active_spec still hides Active spec ?")

    -- Mismatch alert formats both specs while keeping raw wire spec payload intact.
    s.ledger.you_profile.spec = "feral_dps"
    s.ledger.you_profile.active_spec = "beast-mastery"
    s.ledger.you_profile.differs_from_me = true
    assert(h.ns.Calendar.load({schema = 1, revision = "r0", seq = 1, generated_at = api.time(), events = {}, viewer = {can_create = {"raid"}}}))
    s.desk.render()
    eq(s.desk.slots[1].title.text, "You play Beast Mastery. Your profile says Feral Dps.", "mismatch alert headline title-cases both specs")
    eq(s.desk.slots[1].btn1.label.text, "Use Beast Mastery", "mismatch CTA title-cases active spec")
    s.desk.slots[1].btn1.button.scripts.OnClick(s.desk.slots[1].btn1.button)
    eq(s.db.ledger.queue[#s.db.ledger.queue].spec, "beast-mastery", "wire payload preserves raw active_spec slug")

    s.db.ledger = nil
    assert(h.ns.Calendar.load({schema = 1, revision = "r1", seq = 2, generated_at = api.time(), events = {{
        id = "1000000000000099", version = 1, kind = "raid", title = "MC", status = "published",
        starts_at = api.time() + 600, ends_at = api.time() + 7200, day = "2026-12-30", capacity = 40,
        options = {{id = "dps", label = "DPS", allowed = true, confirmed_count = 10, waiting_count = 0, capacity = 25, confirmed = {}, waiting = {}}},
    }}, viewer = {can_create = {"raid"}}}))
    s.desk.render()
    eq(s.desk.slots[1].title.text, "You play Beast Mastery. Your profile says Feral Dps.", "locked mismatch alert headline title-cases both specs")
    eq(s.desk.slots[1].row.title, "Spec locked: Beast Mastery", "locked mismatch row title title-cases active spec without middot")
end)

check("UX Polish #3 & #4: Bank location dropdown filter, secondary Sync vault button, 4-column semantic table, 1.07x TTF fit, and scrollbar clearance", function()
    local h, api, s = boot_measured()
    local UI = h.ns.UI
    local K = UI.kit
    local C, T = K.tokens.color, K.tokens
    local stocked = 0
    local orig_stock = s.stock
    s.stock = function(self) stocked = stocked + 1; return orig_stock(self) end

    local guild_reagents = {}
    for i = 1, 20 do guild_reagents[i] = {item_id = 7000 + i, count = i * 10} end
    api.GetItemInfo = function(id)
        if id == 7001 then return "Greater Nature Protection Potion", "|Hitem:7001|h[Greater Nature Protection Potion]|h", 2, 60, 60, "Consumable", "Potion", 1, "", 134800 end
        if id == 7101 then return "Flask of Supreme Power", "|Hitem:7101|h[Flask of Supreme Power]|h", 3, 60, 60, "Consumable", "Flask", 1, "", 134821 end
        if id == 7102 then return "Dark Rune", "|Hitem:7102|h[Dark Rune]|h", 1, 60, 60, "Consumable", "Other", 1, "", 136192 end
        local n = string.format("Vault Reagent %02d", (tonumber(id) or 7000) - 7000)
        return n, "|Hitem:" .. tostring(id) .. "|h[" .. n .. "]|h", 1, 60, 60, "Trade Goods", "", 1, "", 134400
    end
    api.TigerQuartermasterGuildBankData = {banks = {
        {character = "Guild Bank", reagents = guild_reagents},
        {character = "BankAlt", reagents = {{item_id = 7102, count = 100000}}},
    }}
    s.db.local_inventory = {
        ["Nix Daemon"] = {
            bags = {[7101] = 5},
            bank = {[7102] = 18},
        },
        ["Bartholomewx"] = {
            bags = {[7001] = 3},
        },
    }
    s.bank_query = nil
    s.bank_source = nil
    open_folded(h, "Bank")

    -- Officer controls row: search + dropdown + secondary Sync vault button side by side with zero overlap.
    local ctrl = s.desk.slots[1]
    assert(ctrl.search and ctrl.search:IsShown(), "Bank officer controls show search")
    assert(ctrl.btn4.button:IsShown() and ctrl.btn4.caret and ctrl.btn4.caret:IsShown(), "Bank officer controls show location dropdown with caret")
    assert(ctrl.btn1.button:IsShown(), "Bank officer controls show action button")
    eq(ctrl.btn4.label.text, "All locations", "default location filter label is All locations")
    eq(ctrl.btn1.label.text, "Sync vault", "officer button renamed to Sync vault")
    assert(not ctrl.btn1.primary, "Sync vault button uses quiet secondary style, not primary orange")
    rgb_near(ctrl.btn1.bg.color, C.control, "Sync vault uses secondary C.control fill")
    rgb_near(ctrl.btn1.label.color, C.ink, "Sync vault uses secondary C.ink text")
    local s_right = ctrl.search.point[4] + ctrl.search.width
    local d_left, d_right = ctrl.btn4.button.point[4], ctrl.btn4.button.point[4] + ctrl.btn4.button.width
    local b_left, b_right = ctrl.btn1.button.point[4], ctrl.btn1.button.point[4] + ctrl.btn1.button.width
    assert(s_right + 4 <= d_left, string.format("search right (%d) clears dropdown left (%d)", s_right, d_left))
    assert(d_right + 4 <= b_left, string.format("dropdown right (%d) clears Sync vault left (%d)", d_right, b_left))
    assert(b_right <= UI.PAGE.W, string.format("Sync vault right (%d) fits inside UI.PAGE.W (%d)", b_right, UI.PAGE.W))
    assert(ctrl.btn1.label:GetUnboundedStringWidth() * 1.07 <= ctrl.btn1.label.w, "Sync vault fits button at 1.07x mock width")
    assert(measure_ttf_width("QuartermasterSans-SemiBold.ttf", ctrl.btn1.label.text, T.type.action.size) * 1.07 <= ctrl.btn1.label.w, "Sync vault fits button at 1.07x shipped TTF width")
    for _, opt_lbl in ipairs({"All locations", "Guild bank", "Bags", "Personal bank"}) do
        assert(measure_ttf_width("QuartermasterSans-SemiBold.ttf", opt_lbl, T.type.action.size) * 1.07 <= ctrl.btn4.label.w,
            opt_lbl .. " fits dropdown label width at 1.07x shipped TTF width")
    end

    -- Clicking Sync vault still calls s:stock().
    ctrl.btn1.button.scripts.OnClick(ctrl.btn1.button)
    eq(stocked, 1, "Sync vault invokes s:stock()")

    -- 4-column section header and semantic data rows.
    local hdr = s.desk.slots[2]
    eq(hdr.row.meta.kind, "section", "slot 2 holds pinned 4-column header")
    eq(hdr.cols[1].text, "Item"); eq(hdr.cols[1].point[4], 28); eq(hdr.cols[1].w, 246)
    eq(hdr.cols[2].text, "Location"); eq(hdr.cols[2].point[4], 280); eq(hdr.cols[2].w, 84)
    eq(hdr.cols[3].text, "Character"); eq(hdr.cols[3].point[4], 370); eq(hdr.cols[3].w, 128)
    eq(hdr.cols[4].text, "Count"); eq(hdr.cols[4].point[4], 502); eq(hdr.cols[4].w, 50)
    assert(502 + 50 <= 554, "Count right edge <= 554 clears 4u scrollbar at 558 by >= 4.0u")
    assert(s.desk.scrollbar and s.desk.scrollbar.track:IsShown(), "overflow Bank shows 4u scrollbar")
    local sb_left = UI.PAGE.W - 2 - s.desk.scrollbar.track.width
    assert(sb_left - (hdr.cols[4].point[4] + hdr.cols[4].w) >= 4.0, "Count column clears scrollbar left by >= 4.0u")

    -- Verify semantic Location tones, Character tones, and 1.07x TTF fit across all 3 location kinds.
    local saw_guild_shared, saw_guild_alt, saw_bags, saw_bank = false, false, false, false
    for idx = 3, #s.desk.slots do
        local sl = s.desk.slots[idx]
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.kind == "table_row" then
            local loc_fs, char_fs, cnt_fs = sl.cols[2], sl.cols[3], sl.cols[4]
            assert(loc_fs:GetUnboundedStringWidth() * 1.07 <= loc_fs.w, "Location fits at 1.07x: " .. tostring(loc_fs.text))
            assert(measure_ttf_width("QuartermasterSans-SemiBold.ttf", loc_fs.text, T.type.body.size) * 1.07 <= loc_fs.w, "Location fits at 1.07x shipped TTF: " .. tostring(loc_fs.text))
            assert(char_fs:GetUnboundedStringWidth() * 1.07 <= char_fs.w, "Character fits at 1.07x: " .. tostring(char_fs.text))
            assert(measure_ttf_width("QuartermasterSans-Regular.ttf", char_fs.text, T.type.body.size) * 1.07 <= char_fs.w, "Character fits at 1.07x shipped TTF: " .. tostring(char_fs.text))
            assert(cnt_fs:GetUnboundedStringWidth() * 1.07 <= cnt_fs.w, "Count fits at 1.07x: " .. tostring(cnt_fs.text))
            assert(measure_ttf_width("QuartermasterSans-SemiBold.ttf", cnt_fs.text, T.type.body.size) * 1.07 <= cnt_fs.w, "Count fits at 1.07x shipped TTF: " .. tostring(cnt_fs.text))
            eq(loc_fs.weight, 600, "Location column uses SemiBold")
            eq(cnt_fs.weight, 600, "Count column uses SemiBold")
            rgb_near(cnt_fs.color, C.ink, "Count uses C.ink")
            assert(wcag_contrast(loc_fs.color, C.panel) >= 7.0, "Location tone meets WCAG AAA on C.panel: " .. tostring(loc_fs.text))
            if loc_fs.text == "Guild bank" then
                rgb_near(loc_fs.color, C.accent, "Guild bank uses warm orange accent/brand tone")
                rgb_near(char_fs.color, C.mut, "Guild bank Character uses C.mut")
                if char_fs.text == "Shared" then saw_guild_shared = true end
                if char_fs.text == "BankAlt" then saw_guild_alt = true end
            elseif loc_fs.text == "Bags" then
                rgb_near(loc_fs.color, C.ok, "Bags uses C.ok green")
                rgb_near(char_fs.color, C.dim, "Bags Character uses C.dim")
                saw_bags = true
            elseif loc_fs.text == "Bank" then
                rgb_near(loc_fs.color, C.info, "Bank uses C.info sky blue")
                rgb_near(char_fs.color, C.dim, "Bank Character uses C.dim")
                saw_bank = true
            end
        end
    end
    assert(saw_guild_shared and saw_guild_alt and saw_bags and saw_bank, "saw Guild bank (Shared + alt), Bags, and Bank rows")

    -- Scroll down, start an active scrollbar drag, then switch filter via dropdown menu.
    s.desk.next_btn.button.scripts.OnClick(s.desk.next_btn.button)
    assert(s.desk.offset > 0, "scrolled to page 2 before filtering")
    local sb = s.desk.scrollbar
    api.GetCursorPosition = function() return 560, 350 end
    sb.track.GetEffectiveScale = function() return 1 end
    sb.track.GetTop = function() return 400 end
    sb.track.scripts.OnMouseDown(sb.track, "LeftButton")
    assert(sb.dragging == true, "scrollbar drag active before location filter switch")

    local function pick_menu_option(label)
        ctrl.btn4.button.scripts.OnClick(ctrl.btn4.button)
        local menu = UI.menu(api)
        assert(menu.frame:IsShown(), "dropdown menu opened for " .. label)
        for _, child in ipairs(menu.frame.children or {}) do
            if child.kind == "Button" and child:IsShown() and child.fonts[1] and child.fonts[1].text == label then
                child.scripts.OnClick(child)
                return
            end
        end
        error("dropdown option not found: " .. label)
    end

    pick_menu_option("Bags")
    eq(s.bank_source, "bags", "selecting Bags updates s.bank_source")
    eq(ctrl.btn4.label.text, "Bags", "dropdown label updates to Bags")
    eq(s.desk.offset, 0, "location filter resets offset to 0")
    eq(#(s.desk._page_stack or {}), 0, "location filter clears _page_stack")
    assert(sb.dragging == false and sb.track.scripts.OnUpdate == nil, "location filter stops active scrollbar drag")
    eq(#s.desk.data_rows, 2, "Bags filter returns only 2 local bags rows")
    for _, r in ipairs(s.desk.data_rows) do eq(r.meta.cols[2].text, "Bags", "every filtered Bags row has Location = Bags") end

    pick_menu_option("Personal bank")
    eq(s.bank_source, "bank", "selecting Personal bank updates s.bank_source")
    eq(ctrl.btn4.label.text, "Personal bank", "dropdown label updates to Personal bank")
    assert(ctrl.btn4.label:GetUnboundedStringWidth() * 1.07 <= ctrl.btn4.label.w, "Personal bank fits dropdown at 1.07x TTF width")
    eq(#s.desk.data_rows, 1, "Personal bank filter returns only 1 local bank row")
    eq(s.desk.data_rows[1].meta.cols[2].text, "Bank", "Personal bank row shows Location = Bank")

    pick_menu_option("Guild bank")
    eq(s.bank_source, "guild", "selecting Guild bank updates s.bank_source")
    eq(#s.desk.data_rows, 21, "Guild bank filter returns only 21 shared guild bank rows")

    -- Active filter with zero items shows clear filter empty state.
    s.db.local_inventory = {}
    pick_menu_option("Personal bank")
    eq(s.desk.slots[2].title.text, "No items match this filter.", "empty active filter shows filter-specific title")
    eq(s.desk.slots[2].body.text, "Try another location or search term.", "empty active filter shows helpful hint")

    pick_menu_option("All locations")
    assert(s.bank_source == nil, "All locations clears s.bank_source")
    eq(#s.desk.data_rows, 21, "All locations restores guild bank rows")

    -- Non-officer Bank hides Sync vault and expands search + dropdown cleanly across UI.PAGE.W.
    local hn, apin, sn = boot(false)
    apin.TigerQuartermasterGuildBankData = {banks = {{character = "Guild Bank", reagents = {{item_id = 7001, count = 4}}}}}
    open_folded(hn, "Bank")
    local nctrl = sn.desk.slots[1]
    assert(nctrl.search:IsShown() and nctrl.btn4.button:IsShown(), "non-officer Bank shows search and location dropdown")
    assert(not nctrl.btn1.button:IsShown(), "non-officer Bank hides Sync vault button")
    local no_s_right = nctrl.search.point[4] + nctrl.search.width
    local no_d_left, no_d_right = nctrl.btn4.button.point[4], nctrl.btn4.button.point[4] + nctrl.btn4.button.width
    assert(no_s_right + 4 <= no_d_left, "non-officer search clears dropdown")
    assert(no_d_right <= UI.PAGE.W, "non-officer dropdown fits UI.PAGE.W")
end)

check("Final UX Polish Part 1: structured tooltips, no-tooltip default, missing-enchant hover, stale prevention, and GET_ITEM_INFO_RECEIVED refresh", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local Client = h.ns.ClientAdapter
    local UI = h.ns.UI
    local T = UI.kit.tokens
    local C = T.color

    -- Install a full stateful GameTooltip mock that records owner, hyperlink, single/double lines, and colors.
    local tip_state = {owner = nil, shown = false, title = nil, link = nil, lines = {}}
    local function install_tip(a)
        a.GameTooltip = {
            SetOwner = function(_, owner)
                tip_state.owner = owner
                tip_state.title = nil
                tip_state.link = nil
                tip_state.lines = {}
                tip_state.shown = false
            end,
            GetOwner = function() return tip_state.owner end,
            IsOwned = function(_, f) return tip_state.shown and tip_state.owner == f end,
            IsShown = function() return tip_state.shown end,
            SetText = function(_, txt)
                tip_state.title = txt
                tip_state.lines = {}
            end,
            SetHyperlink = function(_, link)
                tip_state.link = link
                tip_state.lines = {}
            end,
            AddLine = function(_, left, r, g, b, wrap)
                tip_state.lines[#tip_state.lines + 1] = {left = left, r = r, g = g, b = b, wrap = wrap == true}
            end,
            AddDoubleLine = function(_, left, right, lr, lg, lb, rr, rg, rb)
                tip_state.lines[#tip_state.lines + 1] = {
                    left = left, right = right,
                    r = lr, g = lg, b = lb, rr = rr, rg = rg, rb = rb,
                }
            end,
            Show = function() tip_state.shown = true end,
            Hide = function() tip_state.shown = false; tip_state.owner = nil end,
        }
    end
    install_tip(api)

    local function hover(frame)
        tip_state.shown = false
        tip_state.owner = nil
        tip_state.title = nil
        tip_state.link = nil
        tip_state.lines = {}
        if frame.scripts and frame.scripts.OnEnter then frame.scripts.OnEnter(frame) end
    end
    local function find_line(substr)
        for _, l in ipairs(tip_state.lines) do
            if type(l.left) == "string" and l.left:find(substr, 1, true) then return l end
        end
        return nil
    end

    -- 1. Client.append_tooltip, Client.info_tooltip, and muted Client.loot_tooltip color (0.72, 0.71, 0.67).
    assert(type(Client.append_tooltip) == "function", "Client.append_tooltip exists")
    assert(type(Client.info_tooltip) == "function", "Client.info_tooltip exists")
    local dummy_owner = api.CreateFrame("Frame", nil, api.UIParent)
    Client.info_tooltip(api, dummy_owner, "Info Title", {
        {left = "Buy", right = "12g 50s", color = C.mut, right_color = C.ink},
        {left = "Note line", color = C.dim, wrap = true},
    })
    assert(tip_state.shown and tip_state.owner == dummy_owner, "info_tooltip shows and owns tooltip")
    eq(tip_state.title, "Info Title", "info_tooltip sets title")
    eq(#tip_state.lines, 2, "info_tooltip appends two lines")
    eq(tip_state.lines[1].left, "Buy"); eq(tip_state.lines[1].right, "12g 50s")
    rgb_near({tip_state.lines[1].rr, tip_state.lines[1].rg, tip_state.lines[1].rb}, C.ink, "double-line right color")
    eq(tip_state.lines[2].wrap, true, "single-line wrap forwarded")

    local lore_calls = {}
    api.item_tip({AddLine = function(_, text, r, g, b) lore_calls[#lore_calls + 1] = {text = text, r = r, g = g, b = b} end}, {id = 42})
    eq(#lore_calls, 1, "loot_tooltip appended one lore line")
    assert(math.abs((lore_calls[1].r or 0) - 0.72) < 0.01
        and math.abs((lore_calls[1].g or 0) - 0.71) < 0.01
        and math.abs((lore_calls[1].b or 0) - 0.67) < 0.01,
        "loot_tooltip uses muted 0.72, 0.71, 0.67 color")

    -- 2. Bank holdings footer pre-computed across ALL sources before filters, ordered s.me -> alpha alts -> Guild bank, capped at 8 + "+N more locations" + Total.
    s.db.local_inventory = {
        Oak = {bags = {[5001] = 3}, bank = {[5001] = 7}},
        Alder = {bags = {[5001] = 4}},
        Zed = {bags = {[5001] = 2}},
        Beta = {bags = {[5001] = 1}, bank = {[5001] = 1}},
        Gamma = {bags = {[5001] = 1}, bank = {[5001] = 1}},
        Delta = {bags = {[5001] = 1}, bank = {[5001] = 1}},
    }
    api.TigerQuartermasterGuildBankData = {
        banks = {{character = "Guild Bank", reagents = {{item_id = 5001, count = 20}}}},
    }
    local orig_info = api.GetItemInfo
    api.GetItemInfo = function(id)
        if id == 5001 then return "Black Lotus", "|Hitem:5001|h[Black Lotus]|h", 3, 60, 60, "Trade Goods", "Herb", 20, "", 134206 end
        if id == 5002 then return "Elixir of the Mongoose", "|Hitem:5002|h[Elixir of the Mongoose]|h", 1, 60, 60, "Consumable", "Elixir", 5, "", 134812 end
        return orig_info(id)
    end
    s.bank_source = "bags"
    s.bank_query = "Oak"
    open_folded(h, "Bank")
    -- Controls and section header NEVER show tooltips.
    hover(s.desk.slots[1].frame); assert(not tip_state.shown, "Bank controls row has no tooltip")
    hover(s.desk.slots[2].frame); assert(not tip_state.shown, "Bank section header has no tooltip")
    -- Filtered Oak Bags row still shows ALL holdings pre-filter, Oak first, hovered row in ink, others in mut, cap 8 + "+1 more locations" + Total 42!
    local bank_row = s.desk.slots[3]
    hover(bank_row.frame)
    assert(tip_state.shown and tip_state.link == "item:5001", "Bank item row opens item tooltip")
    local qm_hdr = assert(find_line("Quartermaster"), "Bank item tooltip has Quartermaster header")
    rgb_near({qm_hdr.r, qm_hdr.g, qm_hdr.b}, C.accent, "Quartermaster header uses brand/accent tone")
    local oak_bags = assert(find_line("Oak (Bags)"), "Oak (Bags) listed first")
    eq(oak_bags.right, "3")
    rgb_near({oak_bags.r, oak_bags.g, oak_bags.b}, C.ink, "hovered Bank location uses ink")
    local oak_bank = assert(find_line("Oak (Bank)"), "Oak (Bank) included despite Bags filter")
    eq(oak_bank.right, "7")
    rgb_near({oak_bank.r, oak_bank.g, oak_bank.b}, C.mut, "non-hovered Bank location uses mut")
    assert(find_line("+3 more locations"), "Bank tooltip caps at 8 locations and shows +3 more locations")
    local tot = assert(find_line("Total"), "Bank tooltip shows Total when >= 2 locations")
    eq(tot.right, "42", "Bank Total sums ALL 11 locations including capped ones")
    -- Verify ordering: Oak (Bags) -> Oak (Bank) -> Alder (Bags) -> Beta (Bags) -> ...
    local labels = {}
    for _, l in ipairs(tip_state.lines) do if l.right then labels[#labels + 1] = l.left end end
    eq(labels[1], "Oak (Bags)"); eq(labels[2], "Oak (Bank)"); eq(labels[3], "Alder (Bags)")
    s.bank_source, s.bank_query = nil, nil

    -- 3. Market renames Bank -> Guild (fits 29u at 1.07x TTF), shows full precision money() + stock + For: bosses, and price-without-item_id uses info_tooltip.
    h.ns.Strategy.load({
        schema = 1,
        revision = "mkt-tip",
        nights = {{key = "wednesday", label = "Wednesday"}},
        my_nights = {"wednesday"},
        strategies = {{
            id = 1, night = "wednesday", boss = "Ragnaros", boss_key = "ragnaros",
            phases = {{name = "Pull", lines = {"Spread"}}},
            pull_check = {
                consumables = {"Elixir of the Mongoose"},
                consumable_ids = {{name = "Elixir of the Mongoose", item_id = 5002}},
            },
        }},
    })
    api.C_Item = {GetItemCount = function(id) return id == 5002 and 5 or 0 end}
    s.db.local_inventory = {Oak = {bags = {[5002] = 5}}} -- bank intentionally NOT scanned!
    api.TigerQuartermasterGuildBankData = {banks = {{character = "Guild Bank", reagents = {{item_id = 5002, count = 14}}}}}
    api.TigerQuartermasterMarketData = {
        items = {
            {item_id = 5002, buyout = 123456, craft_cost = 100000, trend_pct = 15, savesByCrafting = 23456},
            {item_name = "Unlinked Flask", buyout = 50000, craft_cost = 60000, trend_pct = -3},
            {item_id = 5001, buyout = 75000}, -- no craft_cost, no trend: absent price lines omitted!
        },
        disenchant = {},
    }
    open_folded(h, "Market")
    local mhdr, mrow_item, mrow_noid, mrow_buyonly
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta then
            if sl.row.meta.kind == "section" then mhdr = sl
            elseif sl.row.meta.price and sl.row.meta.item_id == 5002 then mrow_item = sl
            elseif sl.row.meta.price and sl.row.meta.item_id == nil then mrow_noid = sl
            elseif sl.row.meta.price and sl.row.meta.item_id == 5001 then mrow_buyonly = sl end
        end
    end
    assert(mhdr and mrow_item and mrow_noid and mrow_buyonly, "Market header, item row, no-id row, and buy-only row rendered")
    eq(mhdr.cols[3].text, "Guild", "Market column 3 renamed from Bank to Guild")
    assert(measure_ttf_width("QuartermasterSans-Regular.ttf", "Guild", T.type.small.size) * 1.07 <= mhdr.cols[3].w, "Guild fits 29u at 1.07x TTF")
    hover(mrow_item.frame)
    assert(tip_state.shown and tip_state.link == "item:5002", "Market item row shows item tooltip")
    eq(assert(find_line("Buy")).right, "12g 34s 56c", "Market Buy preserves exact copper")
    eq(assert(find_line("Craft")).right, "10g", "Market Craft uses exact gold")
    local t7 = assert(find_line("7 days"))
    eq(t7.right, "+15%")
    rgb_near({t7.rr, t7.rg, t7.rb}, C.warn, "Market 7 days > 10 uses warn color")
    local save_line = assert(find_line("Craft saves "))
    eq(save_line.left, "Craft saves 2g 34s 56c", "Market Craft saves preserves exact copper")
    rgb_near({save_line.r, save_line.g, save_line.b}, C.ok, "Craft saves line uses ok color")
    eq(assert(find_line("In your bags")).right, "5")
    eq(assert(find_line("In your bank")).right, "Not scanned")
    eq(assert(find_line("Guild bank")).right, "14")
    local for_line = assert(find_line("For: Ragnaros"))
    eq(for_line.wrap, true, "For: bosses wraps")
    rgb_near({for_line.r, for_line.g, for_line.b}, C.mut, "For: bosses uses mut")

    hover(mrow_buyonly.frame)
    assert(find_line("Buy") and not find_line("Craft") and not find_line("7 days"), "Market omits absent Craft and 7 days lines")

    -- When personal bank IS scanned and guild bank feed is absent, show exact bank count and '-' for Guild bank.
    s.db.local_inventory = {Oak = {bags = {[5002] = 5}, bank = {[5002] = 9}}}
    api.TigerQuartermasterGuildBankData = {banks = {}}
    s.desk.render()
    hover(mrow_item.frame)
    eq(assert(find_line("In your bank")).right, "9")
    eq(assert(find_line("Guild bank")).right, "-")

    hover(mrow_noid.frame)
    assert(tip_state.shown and tip_state.link == nil and tip_state.title == "Unlinked Flask", "Market row without item_id shows info_tooltip")
    assert(find_line("Buy is the better price"), "Market verdict says Buy is the better price when buyout < craft_cost")

    -- 4. Catalog tooltip footer: Prized, From, up to 6 BiS + "+N more", Worn by.
    local bis = {}
    for i = 1, 8 do
        bis[i] = {class = "Mage", spec = "Spec" .. i, slot = "Weapon", rank = i, source = "Nefarian", item_id = 19019, item_name = "Thunderfury"}
    end
    api.TigerQuartermasterLedgerData.prized_catalog = {{item_id = 19019, name = "Thunderfury"}}
    api.TigerQuartermasterLedgerData.bis_lists = bis
    api.TigerQuartermasterLedgerData.worn_items = {["19019"] = {"Oak", "Birch"}}
    s:index()
    open_folded(h, "Catalog")
    local cat_row
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.kind == "catalog_row" then cat_row = sl; break end
    end
    assert(cat_row, "Catalog row rendered")
    hover(cat_row.frame)
    assert(tip_state.shown and tip_state.link == "item:19019", "Catalog row opens item tooltip")
    local pr = assert(find_line("Prized"), "Catalog footer includes Prized")
    rgb_near({pr.r, pr.g, pr.b}, C.accent, "Catalog Prized uses brand/accent")
    assert(find_line("From: Nefarian"), "Catalog footer includes From: boss")
    assert(find_line("#1 Spec1 Mage") and find_line("#6 Spec6 Mage") and not find_line("#7 Spec7 Mage"), "Catalog footer caps BiS list at 6")
    assert(find_line("+2 more"), "Catalog footer shows +2 more")
    assert(find_line("Worn by: Oak, Birch"), "Catalog footer includes Worn by")

    -- 5. Closeout item tooltip footer: Winner | <name> + status tag.
    app.state.night_awards = {{slot_key = "c-tip", winner = "Birch", name = "Band of Accuria", item_id = 5001, status = "give_to"}}
    app.state.delivered_slots = {}
    open_folded(h, "Closeout")
    local co_item, co_step
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.kind == "checklist" then
            if sl.row.meta.item_id then co_item = sl elseif sl.row.meta.step == 1 then co_step = sl end
        end
    end
    assert(co_item and co_step, "Closeout item and step rows rendered")
    hover(co_item.frame)
    assert(tip_state.shown and tip_state.link == "item:5001", "Closeout item row shows item tooltip")
    eq(assert(find_line("Winner")).right, "Birch", "Closeout footer shows Winner | Birch")
    assert(find_line("In your bags") or find_line("Not in your bags") or find_line("Bags unknown"), "Closeout footer shows bag status")
    hover(co_step.frame)
    assert(not tip_state.shown, "Non-truncated Closeout checklist step has no tooltip by default")

    -- 6. Bounties (2+ goals) and Lockouts (T/H/D spelled out).
    api.TigerQuartermasterBountyData = {
        my_goals = {"HoJ"},
        runs = {
            {label = "BRD Double", run_id = "b1", goals = {"Hand of Justice", "Savage Gladiator Chain"}, participants = {{name = "Oak", role = "dps"}}},
            {label = "BRD Single", run_id = "b2", goals = {"Hand of Justice"}, participants = {{name = "Oak", role = "dps"}}},
        },
    }
    open_folded(h, "Bounties")
    local b_multi, b_single
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.kind == "bounty_card" then
            if sl.row.meta.run_title == "BRD Double" then b_multi = sl
            elseif sl.row.meta.run_title == "BRD Single" then b_single = sl end
        end
    end
    assert(b_multi and b_single, "both bounty cards rendered")
    hover(b_multi.frame)
    assert(tip_state.shown and tip_state.title == "BRD Double", "2+ goal bounty card shows info_tooltip")
    assert(find_line("Hand of Justice") and find_line("Savage Gladiator Chain"), "bounty tooltip lists all goals")
    hover(b_single.frame)
    assert(not tip_state.shown, "1-goal non-truncated bounty card shows no tooltip")

    api.TigerQuartermasterLockoutData = {lockouts = {
        {character_name = "Oak", role = "tank", instance_name = "Hyjal", lockout_id = 1, reset_at = api.time() + 3600, killed_bosses = {"Rage"}},
        {character_name = "Birch", role = "healer", instance_name = "Onyxia", lockout_id = 2, reset_at = api.time() + 3600, killed_bosses = {"Onyxia"}},
        {character_name = "Alder", role = "dps", instance_name = "Barrow Deeps", lockout_id = 3, reset_at = api.time() + 3600, killed_bosses = {"Boss"}},
    }}
    open_folded(h, "Lockouts")
    local lk_hdr, lk_summary
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.kind == "matrix_row" then
            if sl.row.meta.header and not lk_hdr then lk_hdr = sl
            elseif not sl.row.meta.header and not lk_summary then lk_summary = sl end
        end
    end
    assert(lk_hdr and lk_summary, "Lockouts header and reports summary rendered")
    hover(lk_hdr.frame)
    assert(not tip_state.shown, "Lockouts header row never shows tooltip")
    hover(lk_summary.frame)
    assert(tip_state.shown, "Lockouts reports summary row shows spelled-out open roles tooltip")
    local bd_line = assert(find_line("Barrow Deeps"))
    assert(bd_line.right and bd_line.right:find("tank", 1, true) and bd_line.right:find("healer", 1, true) and bd_line.right:find("DPS", 1, true),
        "Lockouts tooltip spells out tank/healer/DPS: " .. tostring(bd_line.right))

    -- 7. Passport missing-enchant pooled hover frames (13, zero highlight textures) + stale tooltip prevention on scroll/repaint.
    open_folded(h, "Passport")
    local pm_slot
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.kind == "passport_metrics" then pm_slot = sl; break end
    end
    assert(pm_slot, "Passport metrics card rendered")
    hover(pm_slot.frame)
    assert(not tip_state.shown, "passport_metrics card itself never shows tooltip")
    local hovers = assert(pm_slot.cards[2].enchant_hovers, "enchant hover frames pooled on cards[2]")
    eq(#hovers, 13, "13 pooled enchant hover frames")
    for i = 1, 13 do
        for _, tex in ipairs(hovers[i].textures or {}) do
            assert(tex.layer ~= "HIGHLIGHT", "enchant hover frame has zero HIGHLIGHT textures")
        end
    end
    assert(hovers[1]:IsShown(), "first missing-enchant hover frame shown")
    hover(hovers[1])
    assert(tip_state.shown and tip_state.link == "item:42", "hovering missing-enchant line opens item tooltip")
    assert(find_line("Quartermaster"), "missing-enchant tooltip has Quartermaster header")
    local no_ench = assert(find_line("has no enchant"), "missing-enchant tooltip names slot warning")
    rgb_near({no_ench.r, no_ench.g, no_ench.b}, C.warn, "missing-enchant warning uses warn color")

    -- Stale tooltip prevention: repainting/switching page while tooltip is owned by enchant hover or row slot hides/updates it.
    open_folded(h, "News")
    assert(not tip_state.shown, "switching away from Passport hides owned enchant tooltip")

    -- 8. News rows NEVER show tooltips (card_btn OnEnter removed too).
    api.TigerQuartermasterNewsData = {news = {
        {id = "nt-1", title = "No Tooltip News", summary = "Summary text.", content = "## Heading\n### Sub\n- Bullet\nBody paragraph.", published_at = "2026-12-30T10:00:00Z"},
    }}
    open_folded(h, "News")
    local ncard = s.desk.slots[1]
    assert(ncard.card_btn and not (ncard.card_btn.scripts and ncard.card_btn.scripts.OnEnter), "news card_btn has no OnEnter tooltip script")
    hover(ncard.frame)
    assert(not tip_state.shown, "news_card never shows tooltip")
    ncard.card_btn.scripts.OnClick(ncard.card_btn)
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() then
            hover(sl.frame)
            assert(not tip_state.shown, "news reader row " .. tostring(sl.row and sl.row.meta and sl.row.meta.kind) .. " never shows tooltip")
        end
    end

    -- 9. Truncation-only tooltip on Directory/notice row, skipping duplicate title and never dumping raw row.text.
    api.TigerQuartermasterLedgerData.main_alt = {{main = "Birch", character = "VeryLongCharacterName", crew = "Onyx"}}
    s:index()
    open_folded(h, "Directory")
    local dir_row
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.kind == "table_row" and sl.cols[1].text == "VeryLongCharacterName" then
            dir_row = sl; break
        end
    end
    assert(dir_row, "Directory row rendered")
    hover(dir_row.frame)
    assert(not tip_state.shown, "non-truncated Directory row shows no tooltip")
    dir_row.cols[2].IsTruncated = function() return true end
    hover(dir_row.frame)
    assert(tip_state.shown, "truncated FontString triggers info_tooltip")
    eq(tip_state.title, "VeryLongCharacterName", "truncated tooltip title uses row title")
    assert(find_line("Birch"), "truncated tooltip includes full GetText of truncated FontString")
    for _, l in ipairs(tip_state.lines) do
        assert(not (l.left and l.left:find("Main ·", 1, true)), "truncated tooltip never dumps raw row.text")
    end
    -- Repainting while dir_row owns tooltip with truncation cleared hides stale tooltip!
    dir_row.cols[2].IsTruncated = function() return false end
    s.desk.render()
    assert(not tip_state.shown, "repainting owned slot whose new row has no tooltip hides stale tooltip")

    -- 10. GET_ITEM_INFO_RECEIVED refreshes visible folded hub view with throttling, and skips when closed.
    local timers = {}
    local orig_ct = api.C_Timer
    api.C_Timer = {After = function(delay, fn) timers[#timers + 1] = {delay = delay, fn = fn} end}
    local cached_99991 = false
    api.GetItemInfo = function(id)
        if id == 99991 then
            if cached_99991 then
                return "Resolved Flask of Power", "|Hitem:99991|h[Resolved Flask of Power]|h", 3, 60, 60, "Consumable", "Flask", 5, "", 134821
            end
            return nil
        end
        return orig_info(id)
    end
    api.TigerQuartermasterGuildBankData = {banks = {{character = "Guild Bank", reagents = {{item_id = 99991, count = 4}}}}}
    s.db.local_inventory = {}
    open_folded(h, "Bank")
    eq(s.desk.slots[3].cols[1].text, "Item #99991", "uncached item initially renders Item #99991")
    cached_99991 = true
    local before_timers = #timers
    h:fire("GET_ITEM_INFO_RECEIVED", 99991, true)
    h:fire("GET_ITEM_INFO_RECEIVED", 99991, true)
    h:fire("GET_ITEM_INFO_RECEIVED", 99991, true)
    eq(#timers - before_timers, 1, "burst of GET_ITEM_INFO_RECEIVED schedules only one throttled repaint")
    timers[#timers].fn()
    eq(s.desk.slots[3].cols[1].text, "Resolved Flask of Power", "throttled repaint resolves uncached Item #99991")

    -- When hub is closed, GET_ITEM_INFO_RECEIVED schedules nothing.
    app.view:hide()
    local closed_timers = #timers
    h:fire("GET_ITEM_INFO_RECEIVED", 99991, true)
    eq(#timers, closed_timers, "closed hub skips GET_ITEM_INFO_RECEIVED")
    api.C_Timer = orig_ct
    api.GetItemInfo = orig_info
end)

check("Final UX Polish Part 2: 60fps square Carved Stone flight bar, Frequent Flier perk, directed legs, and cancellable 0.5s ticker", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local UI = h.ns.UI
    local now_up = 10000
    local on_taxi = false
    local perk_rank = 1 -- Frequent Flier active (+20% speed -> 1.2x)
    local timers = {}
    local hooked = {}
    local slots = {
        [1] = {name = "Undercity, Tirisfal", kind = "CURRENT"},
        [2] = {name = "Hammerfall, Arathi", kind = "REACHABLE"},
        [3] = {name = "Tarren Mill, Hillsbrad", kind = "REACHABLE"},
    }
    api.GetTime = function() return now_up end
    api.UnitOnTaxi = function() return on_taxi end
    api.UnitFactionGroup = function() return "Horde" end
    api.C_Timer = {After = function(delay, fn) timers[#timers + 1] = {delay = delay, fn = fn} end}
    api.NumTaxiNodes = function() return #slots end
    api.TaxiNodeGetType = function(i) return slots[i] and slots[i].kind or nil end
    api.TaxiNodeName = function(i) return slots[i] and slots[i].name or nil end
    api.GetNumRoutes = function(slot) return slot == 2 and 1 or 1 end
    api.TaxiGetNodeSlot = function(slot, hop, is_start)
        if hop == 1 then return is_start and 1 or slot end
    end
    api.C_Traits = {
        GetConfigIDBySystemID = function() return 42 end,
        GetNodeInfo = function(cid, nid) return (cid == 42 and nid == 110300) and {activeRank = perk_rank} or nil end,
    }
    api.TakeTaxiNode = function(slot) if hooked.TakeTaxiNode then hooked.TakeTaxiNode(slot) end end
    api.TaxiRequestEarlyLanding = function() if hooked.TaxiRequestEarlyLanding then hooked.TaxiRequestEarlyLanding() end end
    api.hooksecurefunc = function(fn_name, cb) hooked[fn_name] = cb end
    api.TigerQuartermasterNewsData = {
        news = {{id = "fl-60", title = "Smooth Flight Test", summary = "Summary.", content = "Body.", published_at = "2026-12-30T18:00:00Z", classes = {}}},
    }

    -- 1. Cancellable 0.5s boarding ticker polls up to 10s after TakeTaxiNode and catches delayed UnitOnTaxi at 3.0s!
    h:fire("TAXIMAP_OPENED")
    api.TakeTaxiNode(2) -- Undercity -> Hammerfall direct leg = 299s base / 1.2 = 249s (4:09)
    assert(app.pending_flight and app.pending_flight.legs and #app.pending_flight.legs == 1, "TakeTaxiNode captures exact route legs")
    assert(#timers >= 1 and timers[#timers].delay == 0.5, "TakeTaxiNode starts 0.5s boarding polling chain")
    for step = 1, 5 do
        now_up = now_up + 0.5
        timers[#timers].fn()
        assert(app.active_flight == nil, "still waiting on taxi at step " .. step)
    end
    now_up = now_up + 0.5
    on_taxi = true
    timers[#timers].fn()
    assert(app.active_flight ~= nil, "boarding ticker caught delayed UnitOnTaxi at 3.0s")
    eq(app.active_flight.duration, 249, "exact direct leg 299s / 1.2 Frequent Flier = 249s")
    eq(app.active_flight.duration_source, "seed")

    -- 2. 60fps silky-smooth movement on Carved Stone square 20x20 badge with whole-second text gating & zero allocations!
    local fbar = assert(app.flight_timer_bar)
    eq(fbar.badge.width, 20, "Carved Stone square badge stays 20u wide")
    eq(fbar.badge.height, 20, "Carved Stone square badge stays 20u tall")
    assert(fbar.badge_border and fbar.badge_border.top, "square badge keeps Carved Stone border")
    eq(fbar.timer_fs.text, "4:09", "initial countdown displays 4:09")
    eq(fbar.badge.point[4], 10, "badge clamps to left half-width 10 at ratio 0")

    -- Advance by a single 60fps frame (0.016s) past 10s so badge is clear of the 10u clamp: MUST move without 0.1s throttle or floor stepping!
    now_up = now_up + 10.0
    fbar.frame.scripts.OnUpdate(fbar.frame, 0.016)
    local x1 = fbar.badge.point[4]
    local r1 = fbar.bar.ratio
    local timer_sets = 0
    local orig_st = fbar.timer_fs.SetText
    fbar.timer_fs.SetText = function(self, v) timer_sets = timer_sets + 1; return orig_st(self, v) end
    local frames_before = #api.frames
    now_up = now_up + 0.016
    fbar.frame.scripts.OnUpdate(fbar.frame, 0.016)
    local x2 = fbar.badge.point[4]
    local r2 = fbar.bar.ratio
    fbar.timer_fs.SetText = orig_st
    eq(#api.frames, frames_before, "60fps frame update allocates zero frames")
    assert(r2 > r1, "flight bar ratio advances on a single 16ms frame without 0.1s throttle")
    assert(x2 > x1 and x2 ~= math.floor(x2), "square badge x advances fractionally without floor stepping: " .. tostring(x1) .. " -> " .. tostring(x2))
    eq(timer_sets, 0, "countdown SetText skipped when whole second did not change")

    -- Near completion clamps cleanly to track_w - 10 (342) and 0:00.
    now_up = now_up + 250
    fbar.frame.scripts.OnUpdate(fbar.frame, 0.016)
    eq(fbar.badge.point[4], 352 - 10, "badge clamps cleanly at 352 - 10")
    eq(fbar.timer_fs.text, "0:00")

    -- 3. Landing ticker catches missed PLAYER_CONTROL_GAINED, records base-normalized duration in db.flight_base_times, and stops polling!
    local total_elapsed = 200 -- simulate 200s wall-clock ride at 1.2x -> 240s base!
    app.active_flight.started_at = now_up - total_elapsed
    on_taxi = false
    -- Do NOT fire PLAYER_CONTROL_GAINED; let the 0.5s landing ticker catch it!
    local count_before_land = #timers
    timers[#timers].fn()
    assert(app.active_flight == nil, "0.5s landing ticker detected landing without PLAYER_CONTROL_GAINED")
    assert(not fbar:is_shown(), "Flight Timer bar hidden when landing ticker fires")
    assert(not fbar.frame.scripts or not fbar.frame.scripts.OnUpdate, "OnUpdate cleared on landing")
    eq(#timers, count_before_land, "landing stops the 0.5s ticker immediately (zero idle timers)")
    local key = "Undercity, Tirisfal>Hammerfall, Arathi"
    eq(s.db.flight_base_times[key], 240, "learned duration normalized to base speed (200 * 1.2 = 240)")

    -- 4. Next flight WITHOUT Frequent Flier perk (1.0x) reads base 240s -> 4:00; WITH perk (1.2x) -> 200s (3:20)!
    perk_rank = 0
    h:fire("TAXIMAP_OPENED")
    api.TakeTaxiNode(2)
    now_up = now_up + 1
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    eq(app.active_flight.duration, 240, "1.0x speed reads normalized 240s from db.flight_base_times")
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")

    -- 5. Boarding poll times out after 10s when UnitOnTaxi never becomes true, scheduling zero idle timers.
    h:fire("TAXIMAP_OPENED")
    api.TakeTaxiNode(3)
    local start_poll_n = #timers
    for _ = 1, 22 do
        if #timers == start_poll_n - 1 then break end
        now_up = now_up + 0.5
        local cur = #timers
        timers[cur].fn()
        if #timers == cur then break end
    end
    local final_n = #timers
    assert(final_n - start_poll_n <= 21, "boarding poll stops cleanly within 10s timeout")
    assert(app.active_flight == nil, "never entered flight on timeout")
end)

check("Final UX Polish Part 3: News unread-first + collapsible Read (N) archive, 5-button pinned news_bar (Prev/Next/Copy text/Copy link), and tall copy box", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local UI = h.ns.UI
    local T = UI.kit.tokens

    -- Mixed read/unread articles in deliberately unsorted input order + date tie to verify newest-first + stable tie order.
    s.db.news_read = {["r-old"] = true, ["r-new"] = true}
    api.TigerQuartermasterNewsData = {news = {
        {
            id = "u-older", title = "Older Unread Patch", summary = "Older unread summary.",
            blocks = {{kind = "p", text = "Older unread body."}},
            published_at = "2026-12-27T10:00:00Z", classes = {},
        },
        {
            id = "r-old", title = "Old Read Notes", summary = "Old read summary.",
            content = "Old read body.",
            published_at = "2026-12-25T10:00:00Z", classes = {},
        },
        {
            id = "u-tie-1", title = "Newest Unread First", summary = "First tie summary.",
            blocks = {
                {kind = "h2", text = "Balance Changes"},
                {kind = "li", text = "Shadow Bolt scaling increased"},
                {kind = "p", text = "Additional details follow."},
            },
            url = "https://example.org/news/newest",
            published_at = "2026-12-30T18:00:00Z", classes = {"warlock"},
        },
        {
            id = "u-tie-2", title = "Newest Unread Second", summary = "Second tie summary.",
            content = "Second tie body.",
            published_at = "2026-12-30T18:00:00Z", classes = {},
        },
        {
            id = "r-new", title = "Recent Read Notes", summary = "Recent read summary.",
            content = "Recent read body.",
            published_at = "2026-12-29T12:00:00Z", classes = {},
        },
    }}

    -- 1. Unread at top newest-first (preserving tie order), collapsible Read (2) collapsed by default when unread > 0.
    open_folded(h, "News")
    eq(#s.desk.data_rows, 4, "3 unread cards + 1 collapsed Read (2) header = 4 rows")
    eq(s.desk.data_rows[1].meta.headline, "Newest Unread First")
    eq(s.desk.data_rows[2].meta.headline, "Newest Unread Second")
    eq(s.desk.data_rows[3].meta.headline, "Older Unread Patch")
    eq(s.desk.data_rows[4].meta.kind, "news_read_toggle", "4th row is collapsible Read (2) header")
    eq(s.desk.data_rows[4].meta.expanded, false, "Read (2) collapsed by default when unread > 0")
    contains(s.desk.slots[4].title.text, "Read (2)")

    -- Click Read (2) header to expand read archive newest-first below it.
    assert(s.desk.slots[4].card_btn and s.desk.slots[4].card_btn:IsShown(), "Read (2) header clickable")
    s.desk.slots[4].card_btn.scripts.OnClick(s.desk.slots[4].card_btn)
    eq(#s.desk.data_rows, 6, "expanding Read (2) shows 3 unread + toggle + 2 read newest-first")
    eq(s.desk.data_rows[4].meta.expanded, true, "Read (2) header now expanded")
    eq(s.desk.data_rows[5].meta.headline, "Recent Read Notes", "read archive ordered newest-first")
    eq(s.desk.data_rows[6].meta.headline, "Old Read Notes")

    -- Collapsing while scrolled down clamps offset cleanly without blank viewport.
    s.desk.offset = 4
    s.desk.render()
    s.news_read_open = false
    s.desk.render()
    assert(s.desk.offset < #s.desk.data_rows, "collapsing Read archive clamps scroll offset cleanly")
    s.desk.offset = 0
    s.desk.render()

    -- 2. Open first article: pinned news_bar has all 5 compact buttons inside UI.PAGE.W (564u) at 1.07x TTF width with zero overlap.
    s.desk.slots[1].card_btn.scripts.OnClick(s.desk.slots[1].card_btn)
    local bar = s.desk.slots[1]
    eq(bar.row.meta.kind, "news_bar")
    local btns = {}
    for _, b in ipairs(bar._btns) do
        if b.button:IsShown() then btns[#btns + 1] = b end
    end
    eq(#btns, 5, "news_bar renders all 5 buttons when article has valid https url")
    table.sort(btns, function(a, b) return a.button.point[4] < b.button.point[4] end)
    local expected_labels = {"All news", "< Prev", "Next >", "Copy text", "Copy link"}
    for i = 1, 5 do
        eq(btns[i].label.text, expected_labels[i], "button " .. i .. " label")
        assert(measure_ttf_width("QuartermasterSans-SemiBold.ttf", btns[i].label.text, T.type.action.size) * 1.07 <= btns[i].label.w,
            btns[i].label.text .. " fits button at 1.07x shipped TTF width")
        assert(btns[i].button.point[4] >= 0 and btns[i].button.point[4] + btns[i].button.width <= UI.PAGE.W,
            btns[i].label.text .. " stays inside 564u")
        if i > 1 then
            assert(btns[i - 1].button.point[4] + btns[i - 1].button.width + 4 <= btns[i].button.point[4],
                btns[i - 1].label.text .. " clears " .. btns[i].label.text .. " by >= 4u")
        end
    end
    local prev_b, next_b, copy_text_b = btns[2], btns[3], btns[4]
    assert(not prev_b.button:IsEnabled(), "< Prev disabled on first article")
    assert(next_b.button:IsEnabled(), "Next > enabled on first article")

    -- 3. Copy text opens tall multi-line EditBox (110u) with title + blank line + headings/bullets/paragraphs separated by \n\n; Esc shrinks it back cleanly!
    copy_text_b.button.scripts.OnClick(copy_text_b.button)
    assert(s.desk.input_bar:IsShown(), "Copy text opens input_bar")
    assert(s.desk.box.height >= 100, "Copy text opens tall multi-line box (>= 100u), got " .. tostring(s.desk.box.height))
    local copied = s.desk.box:GetText()
    assert(copied:find("^Newest Unread First\n\nBalance Changes\n\n"), "Copy text starts with title + blank line + heading")
    assert(copied:find("Shadow Bolt scaling increased\n\nAdditional details follow%.$"), "Copy text separates bullets and paragraphs with \\n\\n")
    s.desk.box.scripts.OnEscapePressed(s.desk.box)
    assert(not s.desk.input_bar:IsShown(), "Esc hides tall Copy text box")
    eq(s.desk.box.height, 28, "Esc shrinks box height back to compact 28u")
    eq(s.desk.input_bar.height, 54, "Esc shrinks input_bar height back to compact 54u")

    -- 4. Stepping with Next > follows exact displayed order (u-tie-1 -> u-tie-2 -> u-older -> r-new -> r-old), marks read + syncs DB, resets offset, hides open copy box!
    copy_text_b.button.scripts.OnClick(copy_text_b.button)
    assert(s.desk.input_bar:IsShown())
    s.desk.offset = 1
    api.TigerQuartermasterDB = nil
    next_b.button.scripts.OnClick(next_b.button)
    eq(s.news_selected_id, "u-tie-2", "Next > steps to 2nd displayed article (u-tie-2)")
    eq(s.desk.offset, 0, "Next > resets offset to 0")
    assert(not s.desk.input_bar:IsShown(), "Next > hides open copy box")
    assert(api.TigerQuartermasterDB and api.TigerQuartermasterDB.news_read["u-tie-2"] == true, "Next > marks newly opened article read and syncs DB")
    -- Without URL on u-tie-2, Copy link hides and 4 buttons show with Copy text flush right.
    local shown4 = 0
    for _, b in ipairs(bar._btns) do if b.button:IsShown() then shown4 = shown4 + 1 end end
    eq(shown4, 4, "4 buttons shown when url is absent (Copy link hidden)")
    assert(prev_b.button:IsEnabled() and next_b.button:IsEnabled(), "middle article enables both < Prev and Next >")

    next_b.button.scripts.OnClick(next_b.button)
    eq(s.news_selected_id, "u-older", "Next > steps to 3rd displayed article (u-older)")
    next_b.button.scripts.OnClick(next_b.button)
    eq(s.news_selected_id, "r-new", "Next > steps into read archive newest-first (r-new)")
    next_b.button.scripts.OnClick(next_b.button)
    eq(s.news_selected_id, "r-old", "Next > steps to last article (r-old)")
    assert(not next_b.button:IsEnabled(), "Next > disabled on last article")
    assert(prev_b.button:IsEnabled(), "< Prev enabled on last article")
    prev_b.button.scripts.OnClick(prev_b.button)
    eq(s.news_selected_id, "r-new", "< Prev steps back to r-new")

    -- 5. All articles are now read -> All news returns to list with Read (5) AUTOMATICALLY EXPANDED!
    bar.btn1.button.scripts.OnClick(bar.btn1.button)
    eq(s.news_selected_id, nil, "All news returns to list")
    eq(s.desk.data_rows[1].meta.kind, "news_read_toggle", "all-read inbox puts Read (5) header at top")
    eq(s.desk.data_rows[1].meta.expanded, true, "all-read inbox automatically expands Read (5)")
    eq(#s.desk.data_rows, 6, "all 5 read articles visible immediately under expanded Read (5)")
    eq(s.desk.data_rows[2].meta.headline, "Newest Unread First")
    eq(s.desk.data_rows[6].meta.headline, "Old Read Notes")

    -- 6. Standalone flight-path reader also supports tall Copy text + Esc shrink + Prev/Next cleanly!
    app.view:hide()
    app.open_flight_news_reader()
    local reader = assert(app.flight_news_reader)
    reader.slots[2].card_btn.scripts.OnClick(reader.slots[2].card_btn) -- open first article
    local rbar = reader.slots[1]
    local rcopy
    for _, b in ipairs(rbar._btns) do
        if b.button:IsShown() and b.label.text == "Copy text" then rcopy = b; break end
    end
    assert(rcopy, "standalone reader shows Copy text button")
    rcopy.button.scripts.OnClick(rcopy.button)
    assert(reader.input_bar:IsShown() and reader.box.height >= 100, "standalone reader Copy text opens tall box")
    reader.box.scripts.OnEscapePressed(reader.box)
    assert(not reader.input_bar:IsShown() and reader.box.height == 28, "standalone reader Esc shrinks box back cleanly")
    reader:hide()
end)

check("Astra Review High #1: flight boarding timeout at 10s clears pending_flight so an unrelated taxi at 11s cannot promote it", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local now_up = 5000
    local on_taxi = false
    local timers = {}
    local hooked = {}
    local slots = {
        [1] = {name = "Undercity, Tirisfal", kind = "CURRENT"},
        [2] = {name = "Hammerfall, Arathi", kind = "REACHABLE"},
    }
    api.GetTime = function() return now_up end
    api.UnitOnTaxi = function() return on_taxi end
    api.UnitFactionGroup = function() return "Horde" end
    api.C_Timer = {After = function(delay, fn) timers[#timers + 1] = {delay = delay, fn = fn} end}
    api.NumTaxiNodes = function() return #slots end
    api.TaxiNodeGetType = function(i) return slots[i] and slots[i].kind or nil end
    api.TaxiNodeName = function(i) return slots[i] and slots[i].name or nil end
    api.TakeTaxiNode = function(slot) if hooked.TakeTaxiNode then hooked.TakeTaxiNode(slot) end end
    api.TaxiRequestEarlyLanding = function() if hooked.TaxiRequestEarlyLanding then hooked.TaxiRequestEarlyLanding() end end
    api.hooksecurefunc = function(fn_name, cb) hooked[fn_name] = cb end

    h:fire("TAXIMAP_OPENED")
    api.TakeTaxiNode(2)
    assert(app.pending_flight ~= nil, "pending_flight captured on TakeTaxiNode")

    -- Let the 10s boarding poll time out without UnitOnTaxi ever becoming true.
    for _ = 1, 20 do
        now_up = now_up + 0.5
        timers[#timers].fn()
    end
    assert(app.pending_flight == nil, "boarding timeout at 10s clears stale pending_flight")

    -- At 11s, an unrelated taxi begins without TakeTaxiNode.
    now_up = 5011
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    assert(app.active_flight ~= nil and app.active_flight.unknown_start == true,
        "unrelated taxi at 11s starts as unknown_start instead of promoting expired pending_flight")
    assert(app.active_flight.key == nil, "expired pending_flight route key must not attach at 11s")

    -- Landing must NOT save any duration under the expired route key.
    now_up = 5070
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    local key = "Undercity, Tirisfal>Hammerfall, Arathi"
    assert(not s.db.flight_base_times or s.db.flight_base_times[key] == nil,
        "landing after unrelated taxi at 11s must not save expired route duration")
end)

check("Astra Review High #2: failed UnitOnTaxi error after 20s in flight with Frequent Flier does not record a false landing", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local now_up = 6000
    local taxi_mode = "false"
    local timers = {}
    local hooked = {}
    local slots = {
        [1] = {name = "Undercity, Tirisfal", kind = "CURRENT"},
        [2] = {name = "Hammerfall, Arathi", kind = "REACHABLE"},
    }
    api.GetTime = function() return now_up end
    api.UnitOnTaxi = function()
        if taxi_mode == "error" then error("UnitOnTaxi transient failure") end
        return taxi_mode == "true"
    end
    api.UnitFactionGroup = function() return "Horde" end
    api.C_Timer = {After = function(delay, fn) timers[#timers + 1] = {delay = delay, fn = fn} end}
    api.NumTaxiNodes = function() return #slots end
    api.TaxiNodeGetType = function(i) return slots[i] and slots[i].kind or nil end
    api.TaxiNodeName = function(i) return slots[i] and slots[i].name or nil end
    api.C_Traits = {
        GetConfigIDBySystemID = function() return 42 end,
        GetNodeInfo = function(cid, nid) return (cid == 42 and nid == 110300) and {activeRank = 1} or nil end,
    }
    api.TakeTaxiNode = function(slot) if hooked.TakeTaxiNode then hooked.TakeTaxiNode(slot) end end
    api.TaxiRequestEarlyLanding = function() if hooked.TaxiRequestEarlyLanding then hooked.TaxiRequestEarlyLanding() end end
    api.hooksecurefunc = function(fn_name, cb) hooked[fn_name] = cb end
    api.TigerQuartermasterNewsData = {
        news = {{id = "err-fl", title = "Error Taxi News", summary = "Sum.", content = "Body.", published_at = "2026-12-30T18:00:00Z"}},
    }

    h:fire("TAXIMAP_OPENED")
    api.TakeTaxiNode(2)
    now_up = 6001
    taxi_mode = "true"
    h:fire("PLAYER_CONTROL_LOST")
    assert(app.active_flight ~= nil and app.active_flight.speed_mult == 1.2, "flight active with Frequent Flier 1.2x")
    local fbar = assert(app.flight_timer_bar)
    assert(fbar:is_shown(), "Flight Timer bar shown in flight")

    -- After 20s in flight, UnitOnTaxi raises an error.
    now_up = 6021
    taxi_mode = "error"
    local before_timers = #timers
    timers[#timers].fn()

    local key = "Undercity, Tirisfal>Hammerfall, Arathi"
    assert(app.active_flight ~= nil, "failed UnitOnTaxi keeps active_flight alive")
    assert(not s.db.flight_base_times or s.db.flight_base_times[key] == nil,
        "failed UnitOnTaxi must never record 24s false landing in db.flight_base_times")
    assert(#timers > before_timers, "failed UnitOnTaxi keeps landing poll alive")
    assert(fbar:is_shown(), "failed UnitOnTaxi keeps Flight Timer bar shown")
    assert(fbar.frame.scripts and fbar.frame.scripts.OnUpdate ~= nil,
        "failed UnitOnTaxi keeps Flight Timer bar OnUpdate active")
    fbar.frame.scripts.OnUpdate(fbar.frame, 0.016)
    assert(app.active_flight ~= nil and fbar:is_shown(),
        "OnUpdate during UnitOnTaxi error keeps flight alive and Flight Timer bar shown")

    -- If UnitOnTaxi recovers cleanly as true while still airborne, normal landing later saves accurate duration.
    now_up = 6022
    taxi_mode = "true"
    timers[#timers].fn()
    now_up = 6201
    taxi_mode = "false"
    timers[#timers].fn()
    assert(app.active_flight == nil, "confirmed UnitOnTaxi == false lands cleanly")
    eq(s.db.flight_base_times[key], 240, "accurate base duration saved after clean recovery (200 * 1.2 = 240)")

    -- If player lands during an error window (error -> false directly without intermediate true), never save skewed time.
    s.db.flight_base_times = nil
    now_up = 6299
    h:fire("TAXIMAP_OPENED")
    api.TakeTaxiNode(2)
    now_up = 6300
    taxi_mode = "true"
    h:fire("PLAYER_CONTROL_LOST")
    assert(app.active_flight and app.active_flight.key == key and not app.active_flight.unknown_start,
        "second flight starts with valid pending route within 10s window")
    now_up = 6320
    taxi_mode = "error"
    timers[#timers].fn()
    now_up = 6500
    taxi_mode = "false"
    timers[#timers].fn()
    assert(app.active_flight == nil, "confirmed landing after error window clears active_flight")
    assert(not s.db.flight_base_times or s.db.flight_base_times[key] == nil,
        "landing after blind UnitOnTaxi error window does not corrupt db.flight_base_times")
end)

check("Astra Review Medium #3: PLAYER_LOGOUT during flight cancels flight poll, clears OnUpdate, clears flight state, and stops scroll drags", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local now_up = 7000
    local on_taxi = false
    local timers = {}
    local hooked = {}
    local slots = {
        [1] = {name = "Undercity, Tirisfal", kind = "CURRENT"},
        [2] = {name = "Hammerfall, Arathi", kind = "REACHABLE"},
    }
    api.GetTime = function() return now_up end
    api.UnitOnTaxi = function() return on_taxi end
    api.UnitFactionGroup = function() return "Horde" end
    api.C_Timer = {After = function(delay, fn) timers[#timers + 1] = {delay = delay, fn = fn} end}
    api.NumTaxiNodes = function() return #slots end
    api.TaxiNodeGetType = function(i) return slots[i] and slots[i].kind or nil end
    api.TaxiNodeName = function(i) return slots[i] and slots[i].name or nil end
    api.TakeTaxiNode = function(slot) if hooked.TakeTaxiNode then hooked.TakeTaxiNode(slot) end end
    api.TaxiRequestEarlyLanding = function() if hooked.TaxiRequestEarlyLanding then hooked.TaxiRequestEarlyLanding() end end
    api.hooksecurefunc = function(fn_name, cb) hooked[fn_name] = cb end
    api.TigerQuartermasterNewsData = {
        news = {{id = "lo-1", title = "Logout Flight News", summary = "Sum.", content = ("Paragraph. "):rep(40), published_at = "2026-12-30T18:00:00Z"}},
    }

    h:fire("TAXIMAP_OPENED")
    api.TakeTaxiNode(2)
    now_up = 7001
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    local fbar = assert(app.flight_timer_bar)
    assert(fbar.frame.scripts and fbar.frame.scripts.OnUpdate ~= nil, "Flight Timer bar OnUpdate active during flight")
    app.open_flight_news_reader()
    local reader = assert(app.flight_news_reader)

    -- Also start a scrollbar drag on desk to verify PLAYER_LOGOUT stops scroll drags.
    local reagents = {}
    for i = 1, 30 do reagents[i] = {item_id = 8000 + i, count = i} end
    api.TigerQuartermasterGuildBankData = {banks = {{character = "Banker", reagents = reagents}}}
    open_folded(h, "Bank")
    local sb = s.desk.scrollbar
    api.GetCursorPosition = function() return 560, 350 end
    sb.track.GetEffectiveScale = function() return 1 end
    sb.track.GetTop = function() return 400 end
    sb.track.scripts.OnMouseDown(sb.track, "LeftButton")
    assert(sb.dragging == true, "scrollbar drag active before logout")

    local seq_before = app.flight_seq
    local pending_cb = timers[#timers].fn
    local timers_before = #timers

    h:fire("PLAYER_LOGOUT")

    assert(app.flight_seq > seq_before, "PLAYER_LOGOUT increments app.flight_seq")
    assert(app.flight_poll_active == false, "PLAYER_LOGOUT clears flight_poll_active")
    assert(app.pending_flight == nil, "PLAYER_LOGOUT clears pending_flight")
    assert(app.active_flight == nil, "PLAYER_LOGOUT clears active_flight")
    assert(not fbar:is_shown(), "PLAYER_LOGOUT hides Flight Timer bar")
    assert(not fbar.frame.scripts or fbar.frame.scripts.OnUpdate == nil,
        "PLAYER_LOGOUT clears Flight Timer bar OnUpdate")
    assert(not reader:is_shown(), "PLAYER_LOGOUT hides standalone reader")
    assert(sb.dragging == false and sb.track.scripts.OnUpdate == nil,
        "PLAYER_LOGOUT stops active scrollbar drags")

    -- Firing the previously queued 0.5s callback must NOT reschedule another timer!
    pending_cb()
    eq(#timers, timers_before, "stale 0.5s flight poll callback after PLAYER_LOGOUT schedules zero new timers")
end)

check("Astra Review Medium #4: GET_ITEM_INFO_RECEIVED repaint defers while Bank dropdown menu is open and flushes on close", function()
    local h, api, s = boot_measured()
    local UI = h.ns.UI
    local timers = {}
    local orig_ct = api.C_Timer
    local orig_info = api.GetItemInfo
    api.C_Timer = {After = function(delay, fn) timers[#timers + 1] = {delay = delay, fn = fn} end}

    local cached_99992 = false
    api.GetItemInfo = function(id)
        if id == 99992 then
            if cached_99992 then
                return "Deferred Cache Elixir", "|Hitem:99992|h[Deferred Cache Elixir]|h", 2, 60, 60, "Consumable", "Elixir", 5, "", 134812
            end
            return nil
        end
        return orig_info(id)
    end
    api.TigerQuartermasterGuildBankData = {
        banks = {{character = "Guild Bank", reagents = {{item_id = 99992, count = 7}}}},
    }
    s.db.local_inventory = {Oak = {bags = {[99992] = 2}}}
    open_folded(h, "Bank")
    local ctrl = s.desk.slots[1]
    assert(ctrl.btn4 and ctrl.btn4.button:IsShown(), "Bank location dropdown rendered")
    eq(s.desk.slots[3].cols[1].text, "Item #99992", "uncached item initially displays Item #99992")

    -- Open Bank location dropdown menu.
    ctrl.btn4.button.scripts.OnClick(ctrl.btn4.button)
    local menu = UI.menu(api)
    assert(menu.frame:IsShown(), "Bank dropdown menu is open")

    -- Item cache event arrives and 150ms callback fires while dropdown is open.
    cached_99992 = true
    local before_t = #timers
    h:fire("GET_ITEM_INFO_RECEIVED", 99992, true)
    assert(menu.frame:IsShown(), "GET_ITEM_INFO_RECEIVED event must not close open Bank dropdown")
    if #timers > before_t then
        timers[#timers].fn()
    end
    assert(menu.frame:IsShown(), "150ms GET_ITEM_INFO_RECEIVED repaint must not close open Bank dropdown")

    -- Dismiss dropdown without choosing an option: deferred item repaint flushes cleanly!
    menu:hide()
    assert(not menu.frame:IsShown(), "dropdown closed")
    eq(s.desk.slots[3].cols[1].text, "Deferred Cache Elixir", "closing dropdown flushes deferred item cache repaint")

    -- Selecting Bags before a scheduled 150ms GET_ITEM_INFO_RECEIVED timer fires must not render twice.
    local render_calls = 0
    local orig_render = s.desk.render
    s.desk.render = function(...)
        render_calls = render_calls + 1
        return orig_render(...)
    end
    local pre_t = #timers
    h:fire("GET_ITEM_INFO_RECEIVED", 99992, true)
    assert(#timers > pre_t, "150ms folded item repaint scheduled when dropdown is closed")
    ctrl.btn4.button.scripts.OnClick(ctrl.btn4.button)
    assert(menu.frame:IsShown(), "Bank dropdown opened for Bags selection")
    render_calls = 0
    local bags_btn
    for _, child in ipairs(menu.frame.children or {}) do
        if child.kind == "Button" and child:IsShown() and child.fonts[1] and child.fonts[1].text == "Bags" then
            bags_btn = child; break
        end
    end
    assert(bags_btn, "Bags option present in Bank location dropdown")
    bags_btn.scripts.OnClick(bags_btn)
    eq(render_calls, 1, "selecting Bags renders desk once")
    timers[#timers].fn()
    eq(render_calls, 1, "stale 150ms GET_ITEM_INFO_RECEIVED timer discards itself after Bags selection render")

    -- A NEW item cache event arriving after Bags selection while an earlier 150ms timer is still pending must NOT be lost.
    local cached_99993 = false
    api.GetItemInfo = function(id)
        if id == 99992 then
            return "Deferred Cache Elixir", "|Hitem:99992|h[Deferred Cache Elixir]|h", 2, 60, 60, "Consumable", "Elixir", 5, "", 134812
        elseif id == 99993 then
            if cached_99993 then
                return "New Elixir", "|Hitem:99993|h[New Elixir]|h", 2, 60, 60, "Consumable", "Elixir", 5, "", 134812
            end
            return nil
        end
        return orig_info(id)
    end
    s.db.local_inventory = {Oak = {bags = {[99992] = 2, [99993] = 3}}}
    orig_render()
    h:fire("GET_ITEM_INFO_RECEIVED", 99992, true)
    ctrl.btn4.button.scripts.OnClick(ctrl.btn4.button)
    local all_btn
    for _, child in ipairs(menu.frame.children or {}) do
        if child.kind == "Button" and child:IsShown() and child.fonts[1] and child.fonts[1].text == "All locations" then
            all_btn = child; break
        end
    end
    assert(all_btn, "All locations option present")
    all_btn.scripts.OnClick(all_btn)
    cached_99993 = true
    h:fire("GET_ITEM_INFO_RECEIVED", 99993, true)
    timers[#timers].fn()
    local saw_new_elixir = false
    for _, r in ipairs(s.desk.data_rows or {}) do
        if r.meta and r.meta.cols and r.meta.cols[1] and r.meta.cols[1].text == "New Elixir" then
            saw_new_elixir = true
        end
    end
    assert(saw_new_elixir, "new GET_ITEM_INFO_RECEIVED event after selection while old timer is pending is preserved and renders New Elixir")
    s.desk.render = orig_render

    -- Officer incomplete guild bank scan completing via GET_ITEM_INFO_RECEIVED while Bank dropdown is open must not close it.
    s.officer = true
    s.guild_bank_open = true
    s.guild_bank_ready = false
    s.guild_bank_active_tab = nil
    s.guild_bank_last_fp = nil
    local orig_num_tabs = api.GetNumGuildBankTabs
    local orig_tab_info = api.GetGuildBankTabInfo
    local orig_gb_info = api.GetGuildBankItemInfo
    local orig_gb_link = api.GetGuildBankItemLink
    api.GetNumGuildBankTabs = function() return 1 end
    api.GetGuildBankTabInfo = function() return "Tab 1", 134400, true, false end
    api.GetGuildBankItemInfo = function(_, slot)
        if slot == 1 then return 134812, 9, false end
        return nil
    end
    api.GetGuildBankItemLink = function(_, slot)
        if slot == 1 then return "|Hitem:99992::::::::60:::::::|h[Deferred Cache Elixir]|h" end
        return nil
    end
    s.guild_bank_tabs = {[1] = true}
    s.guild_bank_loaded = {[1] = true}
    s.guild_bank_seen_items = {[1] = true}
    ctrl.btn4.button.scripts.OnClick(ctrl.btn4.button)
    assert(menu.frame:IsShown(), "Bank dropdown open before guild bank completion")
    local gb_renders = 0
    s.desk.render = function(...)
        gb_renders = gb_renders + 1
        return orig_render(...)
    end
    local pre_gb_t = #timers
    h:fire("GET_ITEM_INFO_RECEIVED", 99992, true)
    assert(s.guild_bank_ready == true, "guild bank scan completed on GET_ITEM_INFO_RECEIVED")
    assert(menu.frame:IsShown(), "guild bank scan completion on GET_ITEM_INFO_RECEIVED must not close open Bank dropdown")
    eq(gb_renders, 0, "no direct render while Bank dropdown is open")
    if #timers > pre_gb_t then timers[#timers].fn() end
    assert(menu.frame:IsShown(), "150ms callback after guild bank completion must not close open Bank dropdown")
    eq(gb_renders, 0, "still zero renders until Bank dropdown closes")
    menu:hide()
    eq(gb_renders, 1, "closing Bank dropdown flushes deferred guild bank scan repaint exactly once")
    s.desk.render = orig_render

    api.GetNumGuildBankTabs = orig_num_tabs
    api.GetGuildBankTabInfo = orig_tab_info
    api.GetGuildBankItemInfo = orig_gb_info
    api.GetGuildBankItemLink = orig_gb_link
    api.C_Timer = orig_ct
    api.GetItemInfo = orig_info
end)

check("Astra Review Medium #6: oversized 246-char 13x18 W title with Copy text open during flight never overflows Hub or Standalone reader at 1.07x TTF", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local T = h.ns.UI.kit.tokens

    local function attach_ttf107(fs)
        if not fs or fs._ttf107_m6 then return end
        fs._ttf107_m6 = true
        local function face_for(f)
            local bold = (f.weight and f.weight >= 600) or (f.font_path and f.font_path:find("Bold"))
            return bold and "QuartermasterSans-SemiBold.ttf" or "QuartermasterSans-Regular.ttf"
        end
        function fs:GetUnboundedStringWidth()
            return measure_ttf_width(face_for(self), self.text or "", self.font_size or T.type.body.size) * 1.07
        end
        function fs:GetStringHeight()
            local sz = self.font_size or T.type.body.size
            local line_h = sz >= 16 and 20 or (sz <= 11 and 14 or 16)
            local txt = tostring(self.text or ""):gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "")
            if txt == "" then return 0 end
            if not self.wrap or not self.w or self.w <= 0 then return line_h end
            local face = face_for(self)
            local space_w = measure_ttf_width(face, " ", sz) * 1.07
            local lines = 0
            for seg in (txt .. "\n"):gmatch("([^\n]*)\n") do
                if seg == "" then
                    lines = lines + 1
                else
                    local used = 0
                    lines = lines + 1
                    for word in seg:gmatch("%S+") do
                        local ww = measure_ttf_width(face, word, sz) * 1.07
                        if used > 0 and used + space_w + ww > self.w then
                            lines = lines + 1
                            used = ww
                        else
                            used = used > 0 and (used + space_w + ww) or ww
                        end
                        while used > self.w do
                            lines = lines + 1
                            used = used - self.w
                        end
                    end
                end
            end
            if self.max_lines and self.max_lines > 0 and lines > self.max_lines then lines = self.max_lines end
            return lines * line_h
        end
        local orig_max = fs.SetMaxLines
        function fs:SetMaxLines(n)
            self.max_lines = n
            if orig_max then orig_max(self, n) end
        end
    end
    local function patch_all()
        for _, fr in ipairs(api.frames) do
            for _, fs in ipairs(fr.fonts or {}) do attach_ttf107(fs) end
        end
    end

    local groups = {}
    for i = 1, 13 do groups[i] = ("W"):rep(18) end
    local wide_title = table.concat(groups, " ")
    eq(#wide_title, 246, "repro title is exact 246 chars (13 x 18 W)")

    api.UnitOnTaxi = function() return true end
    api.UnitFactionGroup = function() return "Horde" end
    api.TigerQuartermasterNewsData = {
        news = {{
            id = "wide-title",
            title = wide_title,
            summary = "Short summary.",
            content = "Body paragraph one.\n\nBody paragraph two.",
            url = "https://example.org/wide-title",
            published_at = "2026-12-30T18:00:00Z",
            classes = {"warlock"},
        }},
    }

    local function check_all_pages(vp, avail_h, label)
        local pages = 0
        while true do
            pages = pages + 1
            assert(pages <= 20, label .. " pagination must terminate")
            for _, sl in ipairs(vp.slots) do
                if sl.frame:IsShown() and sl.frame.point then
                    local bot = -sl.frame.point[5] + sl.frame.height
                    assert(bot <= avail_h,
                        string.format("%s page %d row (%s) bottom %d exceeds avail_h %d",
                            label, pages, tostring(sl.row and sl.row.meta and sl.row.meta.kind), bot, avail_h))
                end
            end
            if not (vp.next_btn.button:IsShown() and vp.next_btn.button:IsEnabled()) then break end
            vp.next_btn.button.scripts.OnClick(vp.next_btn.button)
            patch_all()
        end
    end

    -- 1. Standalone Flight News Reader during flight with tall Copy text (136u) open.
    h:fire("PLAYER_CONTROL_LOST")
    app.open_flight_news_reader()
    local reader = assert(app.flight_news_reader)
    patch_all()
    reader.render()
    assert(reader.flight_strip == nil, "standalone reader has no duplicated flight strip")
    local rcopy
    for _, b in ipairs(reader.slots[1]._btns) do
        if b.button:IsShown() and b.label.text == "Copy text" then rcopy = b; break end
    end
    assert(rcopy, "standalone reader Copy text button shown")
    rcopy.button.scripts.OnClick(rcopy.button)
    patch_all()
    reader.render()
    assert(reader.input_bar:IsShown() and reader.input_bar.height == 136, "Copy text opens 136u input_bar")
    assert(reader.box:GetText():find(wide_title, 1, true), "Copy text still preserves full unsplit title")
    local reader_avail = reader.body_h - (reader.input_bar.height + 10)
    check_all_pages(reader, reader_avail, "Standalone flight reader + Copy text")
    reader:hide()

    -- 2. Hub Directory -> News with tall Copy text (136u) open.
    s.db.news_read = nil
    open_folded(h, "News")
    patch_all()
    s.desk.render()
    s.desk.slots[1].card_btn.scripts.OnClick(s.desk.slots[1].card_btn)
    patch_all()
    s.desk.render()
    local hcopy
    for _, b in ipairs(s.desk.slots[1]._btns) do
        if b.button:IsShown() and b.label.text == "Copy text" then hcopy = b; break end
    end
    assert(hcopy, "Hub News Copy text button shown")
    hcopy.button.scripts.OnClick(hcopy.button)
    patch_all()
    s.desk.render()
    assert(s.desk.input_bar:IsShown() and s.desk.input_bar.height == 136, "Hub Copy text opens 136u input_bar")
    local hub_avail = s.desk.body_h - (s.desk.input_bar.height + 18)
    check_all_pages(s.desk, hub_avail, "Hub News + Copy text")
end)

check("Astra Review Medium #7: Market tooltips preserve exact copper and show neutral copy for equal prices", function()
    local h, api, s = boot_measured()
    local C = h.ns.UI.kit.tokens.color

    local tip_state = {shown = false, lines = {}}
    api.GameTooltip = {
        SetOwner = function() tip_state.shown = false; tip_state.lines = {} end,
        GetOwner = function() return nil end,
        IsOwned = function() return false end,
        IsShown = function() return tip_state.shown end,
        SetText = function() tip_state.lines = {} end,
        SetHyperlink = function() tip_state.lines = {} end,
        AddLine = function(_, left, r, g, b) tip_state.lines[#tip_state.lines + 1] = {left = left, r = r, g = g, b = b} end,
        AddDoubleLine = function(_, left, right, lr, lg, lb, rr, rg, rb)
            tip_state.lines[#tip_state.lines + 1] = {left = left, right = right, r = lr, g = lg, b = lb, rr = rr, rg = rg, rb = rb}
        end,
        Show = function() tip_state.shown = true end,
        Hide = function() tip_state.shown = false end,
    }
    local function hover(frame)
        tip_state.shown = false
        tip_state.lines = {}
        if frame.scripts and frame.scripts.OnEnter then frame.scripts.OnEnter(frame) end
    end
    local function find_line(substr)
        for _, l in ipairs(tip_state.lines) do
            if type(l.left) == "string" and l.left:find(substr, 1, true) then return l end
        end
        return nil
    end

    api.TigerQuartermasterMarketData = {
        items = {
            {item_id = 6001, item_name = "Copper Diff Potion", buyout = 10099, craft_cost = 10001},
            {item_id = 6002, item_name = "Equal Price Potion", buyout = 10000, craft_cost = 10000},
            {item_id = 6003, item_name = "Exact Silver Potion", buyout = 10500, craft_cost = 10000},
        },
        disenchant = {},
    }
    s.app.strategy_pick = nil
    s.market_mode = "all"
    open_folded(h, "Market")

    local rows_by_id = {}
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.price then
            rows_by_id[sl.row.meta.item_id] = sl
        end
    end
    assert(rows_by_id[6001] and rows_by_id[6002] and rows_by_id[6003], "all 3 test Market rows rendered")

    hover(rows_by_id[6001].frame)
    eq(assert(find_line("Buy")).right, "1g 0s 99c", "buyout 10099 preserves exact copper")
    eq(assert(find_line("Craft")).right, "1g 0s 1c", "craft_cost 10001 preserves exact copper")
    eq(assert(find_line("Craft saves")).left, "Craft saves 98c", "savings reconciles exact copper (1g 0s 99c - 1g 0s 1c = 98c)")

    hover(rows_by_id[6002].frame)
    eq(assert(find_line("Buy")).right, "1g", "exact gold omits zero silver and copper")
    eq(assert(find_line("Craft")).right, "1g", "exact gold omits zero silver and copper")
    local eq_line = assert(find_line("Same price to buy or craft"), "equal prices show 'Same price to buy or craft'")
    rgb_near({eq_line.r, eq_line.g, eq_line.b}, C.mut, "equal price line uses muted tone")
    assert(not find_line("Buy is the better price"), "equal prices must not say Buy is the better price")

    hover(rows_by_id[6003].frame)
    eq(assert(find_line("Buy")).right, "1g 5s", "exact silver omits zero copper")
    eq(assert(find_line("Craft")).right, "1g", "exact gold omits zero silver/copper")
    eq(assert(find_line("Craft saves")).left, "Craft saves 5s", "silver savings reconciles cleanly")

    s.market_mode = nil
end)

check("Live polish: Bank previews local guild_bank_scan immediately, receipt explains reload upload, and History header uses SemiBold section font", function()
    local h, api, s = boot_measured()
    local UI = h.ns.UI
    local T = UI.kit.tokens

    -- 1. History header_section uses T.type.section (QuartermasterSans-SemiBold 12pt), not 24pt condensed display.
    open_folded(h, "Bank")
    h.ns.app.handle_action("open_history")
    local header_fs
    for _, fs in ipairs(h.ns.app.view.frame.fonts or {}) do
        if fs.point and fs.point[4] == UI.PAGE.X and fs.point[5] == -20 then header_fs = fs; break end
    end
    assert(header_fs, "header_section exists")
    eq(header_fs.text, "History", "History header shows History")
    eq(header_fs.weight, T.type.section.weight, "History header uses SemiBold weight 600, not condensed Bold 700")
    eq(header_fs.font_size, T.type.section.size, "History header uses 12pt section size matching other page headers")

    -- 2. Bank shows fresh local guild_bank_scan immediately when GuildBankData is empty or upload is pending,
    --    and receipt explains that /reload or logout uploads pending items when last_result is nil.
    s.officer = true
    api.TigerQuartermasterGuildBankData = {banks = {}}
    s.db.local_inventory = {}
    s.db.guild_bank_scan = {counts = {[42] = 19}, at = 1700000100}
    local bid = h.ns.Courier.binding(s.db)
    s.db.guild_bank = {binding_id = bid, queue = {{id = "gb1", op = "stock"}}, last_result = nil}
    s.bank_source = "guild"
    open_folded(h, "Bank")

    local notice_row, item_row
    for _, r in ipairs(s.desk.rows or {}) do
        if r.meta and r.meta.kind == "notice" then notice_row = r end
        if r.meta and r.meta.kind == "table_row" and r.meta.item_id == 42 then item_row = r end
    end
    assert(notice_row, "pending guild_bank queue shows notice row")
    assert(notice_row.text:find("Reload or log out", 1, true), "pending receipt explains reload/logout upload instead of Last reply: None: " .. tostring(notice_row.text))
    assert(item_row, "local guild_bank_scan previews scanned vault item immediately under Guild bank")
    eq(item_row.meta.cols[2].text, "Guild bank", "previewed vault row uses Guild bank location")
    eq(item_row.meta.cols[4].text, "19", "previewed vault row shows scanned count")

    -- No double-counting when server GuildBankData already has Guild Bank and no upload is pending.
    s.db.guild_bank = {binding_id = bid, queue = {}, last_result = "ok"}
    api.TigerQuartermasterGuildBankData = {banks = {{character = "Guild Bank", reagents = {{item_id = 42, count = 25}}}}}
    s.desk.render()
    local matches = {}
    for _, r in ipairs(s.desk.rows or {}) do
        if r.meta and r.meta.kind == "table_row" and r.meta.item_id == 42 then matches[#matches + 1] = r end
    end
    eq(#matches, 1, "synced server GuildBankData is not double-counted with older local scan")
    eq(matches[1].meta.cols[4].text, "25", "synced server count takes precedence when queue is empty")

    s.bank_source = nil

    -- 3. Normal 355-char News paragraph stays unbroken (no mid-sentence gap), and >480-char paragraphs set cont/more with 0u seam.
    local p355 = "The December 16 patch notes stated that Crushing Brambles would deal 10% less damage. After the changes, players reported the ability hit even harder following the adjustment. Combat log comparisons shared by the community reportedly showed its damage increasing from 1,203 to 1,624 per tick, a rise of approximately 35%. The original patch notes said,"
    local p700 = p355 .. " " .. p355
    api.TigerQuartermasterNewsData = {
        news = {{
            id = "nythus-wrap",
            title = "Nythus Hotfix",
            summary = "Summary",
            published_at = "2026-12-30T10:00:00.000Z",
            blocks = {{kind = "p", text = p355}, {kind = "p", text = p700}},
        }},
    }
    open_folded(h, "News")
    s.news_selected_id = "nythus-wrap"
    s.desk.render()
    local body_rows = {}
    for _, r in ipairs(s.desk.rows or {}) do
        if r.meta and r.meta.kind == "news_body" then body_rows[#body_rows + 1] = r end
    end
    eq(body_rows[1].meta.text, p355, "355-char paragraph stays intact as one single news_body row")
    assert(not body_rows[1].meta.cont and not body_rows[1].meta.more, "unsplit paragraph has no cont/more flags")
    assert(#body_rows >= 3, "700-char paragraph splits into continuation rows")
    assert(body_rows[2].meta.more == true and not body_rows[2].meta.cont, "first chunk of split paragraph marks more=true")
    assert(body_rows[3].meta.cont == true, "continuation chunk of split paragraph marks cont=true")
    s.news_selected_id = nil
end)

check("Flight strip Land early icon button calls TaxiRequestEarlyLanding, dims to Stopping... tooltip, syncs external clicks, protects learned times, and resets next flight", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local Client = h.ns.ClientAdapter
    local UI = h.ns.UI
    local T = UI.kit.tokens
    local C = T.color
    local function eq_rgb(actual, expected, msg)
        assert(type(actual) == "table", msg .. " (missing vertex color)")
        assert(math.abs(actual[1] - expected[1]) < 0.01
            and math.abs(actual[2] - expected[2]) < 0.01
            and math.abs(actual[3] - expected[3]) < 0.01, msg)
    end

    local now_up = 2000
    local on_taxi = false
    local early_calls = 0
    local hooked = {}
    local tip_state = {owner = nil, title = nil, lines = {}, shown = false}
    api.GetTime = function() return now_up end
    api.UnitOnTaxi = function() return on_taxi end
    api.NumTaxiNodes = function() return 2 end
    api.TaxiNodeGetType = function(i) return i == 1 and "CURRENT" or "REACHABLE" end
    api.TaxiNodeName = function(i)
        return i == 1 and "Kargath, Badlands" or "Flame Crest, Burning Steppes"
    end
    api.TakeTaxiNode = function(slot)
        if hooked.TakeTaxiNode then hooked.TakeTaxiNode(slot) end
    end
    api.TaxiRequestEarlyLanding = function()
        early_calls = early_calls + 1
        if hooked.TaxiRequestEarlyLanding then hooked.TaxiRequestEarlyLanding() end
    end
    api.hooksecurefunc = function(fn_name, cb)
        hooked[fn_name] = cb
    end
    api.GameTooltip = {
        SetOwner = function(_, owner) tip_state.owner = owner; tip_state.shown = false; tip_state.title = nil; tip_state.lines = {} end,
        GetOwner = function() return tip_state.owner end,
        IsOwned = function(_, owner) return tip_state.shown and tip_state.owner == owner end,
        IsShown = function() return tip_state.shown end,
        SetText = function(_, title) tip_state.title = title; tip_state.lines = {} end,
        AddLine = function(_, left, r, g, b, wrap) tip_state.lines[#tip_state.lines + 1] = {left = left, r = r, g = g, b = b, wrap = wrap} end,
        Show = function() tip_state.shown = true end,
        Hide = function() tip_state.shown = false; tip_state.owner = nil end,
    }
    api.TigerQuartermasterNewsData = {
        news = {
            {id = "le-1", title = "Flight Path Notes", summary = "Summary.", content = "Body text.", published_at = "2026-12-30T12:00:00Z", classes = {}},
        },
    }

    assert(Client.can_request_early_landing(api), "Client.can_request_early_landing detects TaxiRequestEarlyLanding")
    assert(not Client.can_request_early_landing({}), "Client.can_request_early_landing false when API absent")
    assert(not Client.request_early_landing({}), "Client.request_early_landing returns false when API absent")
    assert(not Client.request_early_landing({TaxiRequestEarlyLanding = function() error("boom") end}),
        "Client.request_early_landing returns false on protected call failure")

    -- Seed a known learned duration so we can verify early landing never overwrites it.
    local route_key = "Kargath, Badlands>Flame Crest, Burning Steppes"
    s.db.flight_base_times = {[route_key] = 95}

    h:fire("TAXIMAP_OPENED")
    api.TakeTaxiNode(2)
    now_up = now_up + 1
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    local fbar = assert(app.flight_timer_bar, "dedicated Flight Timer bar open")
    local btn = assert(fbar.land_btn, "land_btn created on Flight Timer bar")
    assert(s.desk == nil or s.desk.flight_land_btn == nil, "full Hub never creates flight_land_btn")
    assert(btn.button:IsShown(), "land_btn shown while flying with TaxiRequestEarlyLanding")
    eq(btn.button.width, 24, "land_btn width is 24u")
    eq(btn.button.height, 24, "land_btn height is 24u")
    eq(btn.label.text, "", "land_btn uses empty label text")
    assert(btn.icon, "land_btn mounts land icon")
    eq(btn.icon.w, 14, "land_btn icon width is 14u")
    eq(btn.icon.h, 14, "land_btn icon height is 14u")
    eq(btn.icon.point[1], "CENTER", "land_btn icon centered in 24x24 button")
    assert(type(btn.icon.texture) == "string" and btn.icon.texture:sub(-10) == "Media\\land",
        "land_btn icon texture ends with Media\\land")
    eq_rgb(btn.icon.vertex, C.brand, "land_btn icon tinted C.brand at takeoff")
    assert(btn.button.enabled ~= false, "land_btn enabled at takeoff")
    assert((btn.button.alpha or 1) == 1, "land_btn alpha is 1 at takeoff")
    assert(btn.button.motion_while_disabled == true, "SetMotionScriptsWhileDisabled(true) enabled")
    eq(btn.button.point[1], "TOPRIGHT", "land_btn anchored TOPRIGHT")
    eq(btn.button.point[4], -14, "land_btn right inset is -14u")
    eq(btn.button.point[5], -58, "land_btn sits on bottom action row y = -58")

    -- Hover tooltip before clicking.
    btn.button.scripts.OnEnter(btn.button)
    assert(tip_state.shown, "hover shows Land early tooltip")
    eq(tip_state.title, "Land early", "tooltip title is Land early")
    eq(tip_state.lines[1] and tip_state.lines[1].left, "Come down at the next stop on the way.", "pre-click tooltip body")
    btn.button.scripts.OnLeave(btn.button)
    assert(not tip_state.shown, "OnLeave hides Land early tooltip")

    -- Clicking Land early calls TaxiRequestEarlyLanding, sets early_landing, disables, dims to 0.45, tints icon C.mut, and refreshes tooltip.
    btn.button.scripts.OnEnter(btn.button)
    btn.button.scripts.OnClick(btn.button)
    eq(early_calls, 1, "clicking Land early calls TaxiRequestEarlyLanding once")
    assert(app.active_flight and app.active_flight.early_landing == true, "active_flight.early_landing marked true")
    assert(btn.button.enabled == false, "land_btn disabled after click")
    assert(math.abs((btn.button.alpha or 1) - 0.45) < 0.01, "land_btn dimmed to 0.45")
    eq(btn.label.text, "", "land_btn keeps empty label text while stopping")
    eq_rgb(btn.icon.vertex, C.mut, "land_btn icon switches to C.mut while stopping")
    eq(tip_state.title, "Stopping...", "hovered tooltip title refreshes to Stopping...")
    eq(tip_state.lines[1] and tip_state.lines[1].left, "Landing at the next stop.", "hovered tooltip refreshes to stopping copy")

    -- Second click while stopping is a no-op; hovering while disabled still shows stopping tooltip.
    btn.button.scripts.OnClick(btn.button)
    eq(early_calls, 1, "repeated click while stopping does not call TaxiRequestEarlyLanding again")
    btn.button.scripts.OnLeave(btn.button)
    assert(not tip_state.shown, "OnLeave hides tooltip")
    btn.button.scripts.OnEnter(btn.button)
    assert(tip_state.shown, "disabled button hover still shows tooltip")
    eq(tip_state.title, "Stopping...", "disabled hover title shows Stopping...")
    eq(tip_state.lines[1] and tip_state.lines[1].left, "Landing at the next stop.", "disabled hover explains stopping state")

    -- Early landing hides Flight Timer bar and button and preserves learned 95s flight_base_times.
    now_up = now_up + 30
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    assert(not fbar:is_shown(), "Flight Timer bar hidden on landing")
    assert(not tip_state.shown, "landing hides owned tooltip")
    eq(s.db.flight_base_times[route_key], 95, "early landing click preserves learned flight_base_times")

    -- Next new flight resets button to enabled, alpha 1, C.brand icon tint, and Land early tooltip; external TaxiRequestEarlyLanding syncs immediately.
    h:fire("TAXIMAP_OPENED")
    api.TakeTaxiNode(2)
    now_up = now_up + 1
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    assert(btn.button:IsShown(), "land_btn shown again on next flight")
    assert(btn.button.enabled == true, "land_btn re-enabled on next flight")
    assert(math.abs((btn.button.alpha or 0) - 1) < 0.01, "land_btn alpha restored to 1")
    eq(btn.label.text, "", "land_btn keeps empty label text on next flight")
    eq_rgb(btn.icon.vertex, C.brand, "land_btn icon tint restored to C.brand on next flight")
    btn.button.scripts.OnEnter(btn.button)
    eq(tip_state.title, "Land early", "tooltip title reset to Land early on next flight")
    eq(tip_state.lines[1] and tip_state.lines[1].left, "Come down at the next stop on the way.", "tooltip body reset on next flight")

    -- External click (e.g. Blizzard / Naowh button) invokes TaxiRequestEarlyLanding directly.
    api.TaxiRequestEarlyLanding()
    eq(early_calls, 2, "external TaxiRequestEarlyLanding recorded")
    assert(btn.button.enabled == false, "external TaxiRequestEarlyLanding immediately disables land_btn")
    assert(math.abs((btn.button.alpha or 1) - 0.45) < 0.01, "external TaxiRequestEarlyLanding dims land_btn")
    eq(btn.label.text, "", "external TaxiRequestEarlyLanding keeps empty label text")
    eq_rgb(btn.icon.vertex, C.mut, "external TaxiRequestEarlyLanding switches icon tint to C.mut")
    eq(tip_state.title, "Stopping...", "external click updates active tooltip title to Stopping...")
    eq(tip_state.lines[1] and tip_state.lines[1].left, "Landing at the next stop.", "external click updates active tooltip")
    now_up = now_up + 20
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    eq(s.db.flight_base_times[route_key], 95, "external early landing preserves learned flight_base_times")

    -- When TaxiRequestEarlyLanding is unavailable, button stays hidden and dest_fs stays anchored to timer_fs.
    api.TaxiRequestEarlyLanding = nil
    h:fire("TAXIMAP_OPENED")
    api.TakeTaxiNode(2)
    now_up = now_up + 1
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    assert(not btn.button:IsShown(), "land_btn hidden when TaxiRequestEarlyLanding absent")
    eq(fbar.dest_fs.point[2], fbar.timer_fs, "dest_fs anchors to timer_fs")
    eq(fbar.dest_fs.point[4], -8, "dest_fs keeps -8u gap before timer")
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
end)

check("Lockouts share automatically by default with dedup, reset clearing, and opt-out withdrawal", function()
    local h, api, s = boot(true)
    local app = h.ns.app
    local db = s.db
    local base_now = api.time()

    -- Fresh linked character defaults to sharing ON.
    assert(db.share_locks == nil and db.share_locks_fp == nil, "fresh save starts with nil share_locks tables")
    assert(s:lockouts_shared() == true, "fresh linked character defaults lockouts_shared() to true")

    local settings_txt, settings_actions = page(s, "Settings")
    contains(settings_txt, "Share lockouts with guild Oak")
    assert(settings_actions["On"] ~= nil, "MemberPages.Settings shows On by default for Share lockouts with guild")

    -- Hub Settings -> General shows On by default for Share lockouts with guild.
    local function find_share_locks_btn()
        for _, f in ipairs(api.frames) do
            if f.kind == "Button" and f:IsVisible() and f.fonts and f.fonts[1]
                and f.fonts[1].text == "Share lockouts with guild" then
                return f
            end
        end
    end
    h:command("settings")
    local general_locks_btn = assert(find_share_locks_btn(), "Share lockouts with guild toggle rendered in Settings -> General")
    eq(general_locks_btn.fonts[2].text, "On", "Settings -> General shows On by default when linked")

    -- Empty Lockouts page CTA reflects already-shared default state.
    api.TigerQuartermasterLockoutData = {lockouts = {}}
    open_folded(h, "Lockouts")
    eq(s.desk.empty_card.cta.label.text, "Check lockouts", "Lockouts empty CTA says Check lockouts when shared by default")

    -- 1. Zero lockouts on first login: UPDATE_INSTANCE_INFO does NOT queue an empty upload or spam notice.
    local saved_locks = {}
    api.GetNumSavedInstances = function() return #saved_locks end
    api.GetSavedInstanceInfo = function(i)
        local l = saved_locks[i]
        return l.name, l.id, l.reset, 1, l.locked, false, nil, true, l.size, nil, #l.bosses
    end
    api.GetSavedInstanceEncounterInfo = function(i, j)
        local b = saved_locks[i].bosses[j]
        return b.name, j, b.dead
    end

    h:fire("UPDATE_INSTANCE_INFO")
    api.advance_time(1)
    s:tick(api.time())
    assert(db.lockouts == nil or #(db.lockouts.queue or {}) == 0,
        "first login with zero lockouts does not queue an empty upload")

    -- 2. Active lockout appears: automatic UPDATE_INSTANCE_INFO shares without toggling anything!
    -- Choose reset so (now + reset) sits on an exact 60s boundary (like WoW weekly reset timestamps).
    local reset_base = 3600 - (api.time() % 60)
    saved_locks = {
        {name = "Barrow Deeps", id = 42, reset = reset_base, locked = true, size = 20,
            bosses = {{name = "Bear", dead = true}, {name = "Wolf", dead = false}}},
    }
    h:fire("UPDATE_INSTANCE_INFO")
    api.advance_time(1)
    s:tick(api.time())
    assert(db.lockouts and #db.lockouts.queue == 1, "active lockout automatically queued on UPDATE_INSTANCE_INFO")
    eq(db.lockouts.queue[1].shared, true, "auto-queued lockout has shared=true")
    eq(db.lockouts.queue[1].lockouts[1].instance_name, "Barrow Deeps", "auto-queued lockout instance matches")
    eq(db.lockouts.queue[1].lockouts[1].killed_bosses[1], "Bear", "auto-queued lockout killed boss matches")
    assert(type(db.share_locks_fp) == "table" and type(db.share_locks_fp["Oak"]) == "table"
        and db.share_locks_fp["Oak"].binding == binding,
        "snapshot stored per character+binding in db.share_locks_fp")

    -- Preserve another character's explicit opt-out while pruning stale bindings.
    db.share_locks = db.share_locks or {}
    db.share_locks["Birch"] = false
    db.share_locks["StaleChar"] = "old_binding_value"
    db.share_locks_fp["StaleChar"] = "old_binding_value|stale"

    -- 3. Repeat UPDATE_INSTANCE_INFO with unchanged lockouts and +/-2s reset_at jitter does NOT queue duplicates.
    db.lockouts.queue = {}
    for _, jitter in ipairs({-2, -1, 1, 2}) do
        saved_locks[1].reset = (base_now + reset_base + jitter) - api.time()
        h:fire("UPDATE_INSTANCE_INFO")
        api.advance_time(1)
        s:tick(api.time())
        eq(#db.lockouts.queue, 0, "unchanged lockouts with jitter " .. jitter .. "s do not re-queue")
    end

    -- 4. Killing another boss changes fingerprint and queues updated lockouts.
    saved_locks[1].bosses[2].dead = true
    saved_locks[1].reset = (base_now + reset_base) - api.time()
    h:fire("UPDATE_INSTANCE_INFO")
    api.advance_time(1)
    s:tick(api.time())
    eq(#db.lockouts.queue, 1, "new boss kill queues updated lockouts")
    eq(#db.lockouts.queue[1].lockouts[1].killed_bosses, 2, "updated lockouts include second killed boss")
    eq(db.share_locks["Birch"], false, "other character opt-out preserved during pruning")
    eq(db.share_locks["StaleChar"], nil, "stale binding entry pruned from share_locks")
    eq(db.share_locks_fp["StaleChar"], nil, "stale binding entry pruned from share_locks_fp")

    -- 5. Weekly reset clears previously-shared lockouts -> queues cleared list once, then dedups empty scans.
    db.lockouts.queue = {}
    saved_locks = {}
    h:fire("UPDATE_INSTANCE_INFO")
    api.advance_time(1)
    s:tick(api.time())
    eq(#db.lockouts.queue, 1, "weekly reset clearing previously shared lockouts queues update")
    eq(db.lockouts.queue[1].shared, true, "weekly reset cleared update keeps shared=true")
    eq(#db.lockouts.queue[1].lockouts, 0, "weekly reset cleared update sends empty lockouts")

    db.lockouts.queue = {}
    h:fire("UPDATE_INSTANCE_INFO")
    api.advance_time(1)
    s:tick(api.time())
    eq(#db.lockouts.queue, 0, "subsequent empty scan after weekly reset is deduplicated")

    -- 6. Toggling Off in Settings withdraws lockouts, persists false opt-out, clears fp, suppresses auto-upload.
    saved_locks = {
        {name = "Onyxia's Lair", id = 77, reset = 3600, locked = true, size = 40,
            bosses = {{name = "Onyxia", dead = true}}},
    }
    h:command("settings")
    general_locks_btn = assert(find_share_locks_btn(), "Share lockouts button visible in Settings")
    general_locks_btn.scripts.OnClick(general_locks_btn)
    eq(db.share_locks["Oak"], false, "opt-out persists db.share_locks[me] = false")
    assert(db.share_locks_fp == nil or db.share_locks_fp["Oak"] == nil, "opt-out clears db.share_locks_fp[me]")
    assert(s:lockouts_shared() == false, "lockouts_shared() false after opt-out")
    eq(general_locks_btn.fonts[2].text, "Off", "Settings -> General shows Off after opt-out")
    eq(#db.lockouts.queue, 1, "opt-out queues withdrawal")
    eq(db.lockouts.queue[1].shared, false, "withdrawal sends shared=false")
    eq(#db.lockouts.queue[1].lockouts, 0, "withdrawal sends empty lockouts")

    -- Empty Lockouts CTA reverts to Share my lockouts when opted out.
    open_folded(h, "Lockouts")
    eq(s.desk.empty_card.cta.label.text, "Share my lockouts", "Lockouts empty CTA says Share my lockouts when opted out")

    -- Future automatic UPDATE_INSTANCE_INFO stays suppressed while opted out.
    db.lockouts.queue = {}
    h:fire("UPDATE_INSTANCE_INFO")
    api.advance_time(1)
    s:tick(api.time())
    eq(#db.lockouts.queue, 0, "auto UPDATE_INSTANCE_INFO suppressed while opted out")

    -- 7. Toggling back On re-enables sharing, pushes current lockouts, and restores fp.
    h:command("settings")
    general_locks_btn = assert(find_share_locks_btn(), "Share lockouts button visible in Settings for re-enable")
    general_locks_btn.scripts.OnClick(general_locks_btn)
    assert(s:lockouts_shared() == true, "lockouts_shared() true after toggling back On")
    eq(general_locks_btn.fonts[2].text, "On", "Settings -> General shows On after re-enabling")
    eq(#db.lockouts.queue, 1, "re-enabling pushes current lockouts")
    eq(db.lockouts.queue[1].shared, true, "re-enabling sends shared=true")
    eq(db.lockouts.queue[1].lockouts[1].instance_name, "Onyxia's Lair", "re-enabling sends current active lockouts")
    assert(type(db.share_locks_fp) == "table" and type(db.share_locks_fp["Oak"]) == "table"
        and db.share_locks_fp["Oak"].binding == binding,
        "re-enabling records updated snapshot")
end)

check("Astra Review High #1: pruning share_locks removes legacy non-false entries and never deletes explicit opt-outs", function()
    local h, api, s = boot(true)
    local db = s.db
    local saved_locks = {
        {name = "Barrow Deeps", id = 42, reset = 3600, locked = true, size = 20,
            bosses = {{name = "Bear", dead = true}}},
    }
    api.GetNumSavedInstances = function() return #saved_locks end
    api.GetSavedInstanceInfo = function(i)
        local l = saved_locks[i]
        return l.name, l.id, l.reset, 1, l.locked, false, nil, true, l.size, nil, #l.bosses
    end
    api.GetSavedInstanceEncounterInfo = function(i, j)
        local b = saved_locks[i].bosses[j]
        return b.name, j, b.dead
    end

    db.share_locks = {Alder = false}
    for i = 1, 63 do
        db.share_locks[string.format("Char%02d", i)] = binding
    end

    h:fire("UPDATE_INSTANCE_INFO")
    api.advance_time(1)
    s:tick(api.time())
    assert(db.lockouts and #db.lockouts.queue == 1, "Oak uploads active lockout")
    eq(db.share_locks and db.share_locks["Alder"], false, "Alder explicit opt-out survives pruning with 63 other entries")
    eq(db.share_locks and db.share_locks["Oak"], nil, "Oak enabled state is not stored as redundant binding string")
    eq(db.share_locks and db.share_locks["Char01"], nil, "legacy binding strings are pruned from share_locks")

    -- Even with 64 other explicit false opt-outs, Alder = false must never be pruned.
    for i = 1, 64 do
        db.share_locks[string.format("OptOut%02d", i)] = false
    end
    saved_locks[1].bosses[2] = {name = "Wolf", dead = true}
    h:fire("UPDATE_INSTANCE_INFO")
    api.advance_time(1)
    s:tick(api.time())
    eq(db.share_locks and db.share_locks["Alder"], false, "Alder explicit opt-out survives pruning even with 65 explicit opt-outs")

    -- Log in as Alder with the exact persisted SavedVariables and scan lockouts.
    db.lockouts = nil
    local h2, api2, s2 = boot(false, db)
    api2.GetNumSavedInstances = api.GetNumSavedInstances
    api2.GetSavedInstanceInfo = api.GetSavedInstanceInfo
    api2.GetSavedInstanceEncounterInfo = api.GetSavedInstanceEncounterInfo
    assert(s2:lockouts_shared() == false, "Alder stays opted out after Oak upload and pruning")
    h2:fire("UPDATE_INSTANCE_INFO")
    api2.advance_time(1)
    s2:tick(api2.time())
    assert(s2.db.lockouts == nil or #(s2.db.lockouts.queue or {}) == 0,
        "Alder automatic scan does not queue shared=true after Oak pruning")
end)

check("Astra Review High #2: full 16-slot lockout queue still persists opt-out immediately and retries withdrawal once space opens", function()
    local h, api, s = boot(true)
    local db = s.db
    local saved_locks = {
        {name = "Barrow Deeps", id = 42, reset = 3600, locked = true, size = 20,
            bosses = {{name = "Bear", dead = true}}},
    }
    api.GetNumSavedInstances = function() return #saved_locks end
    api.GetSavedInstanceInfo = function(i)
        local l = saved_locks[i]
        return l.name, l.id, l.reset, 1, l.locked, false, nil, true, l.size, nil, #l.bosses
    end
    api.GetSavedInstanceEncounterInfo = function(i, j)
        local b = saved_locks[i].bosses[j]
        return b.name, j, b.dead
    end

    -- First upload from Oak so snapshot exists, then replace queue with 16 other characters.
    assert(s:locks(true))
    local full_queue = {}
    for i = 1, 16 do
        full_queue[i] = {
            id = "lockouts_other_" .. i,
            character_name = string.format("Alt%02d", i),
            realm = "Forever",
            shared = true,
            lockouts = {},
        }
    end
    db.lockouts = {v = 1, binding_id = binding, queue = full_queue}

    local ok = s:locks(false)
    assert(not ok, "opt-out push fails while 16-slot queue is full of other characters")
    assert(s:lockouts_shared() == false, "local opt-out takes effect immediately despite full queue")
    eq(db.share_locks and db.share_locks["Oak"], false, "db.share_locks[Oak] = false persisted immediately")
    assert(db.share_locks_fp == nil or db.share_locks_fp["Oak"] == nil, "dedup snapshot cleared immediately on opt-out")
    eq(db.share_locks_withdraw and db.share_locks_withdraw["Oak"], binding, "pending withdrawal retry marker recorded")

    -- While queue is still full, a changed scan must NOT upload shared=true or re-enable sharing.
    saved_locks[1].bosses[2] = {name = "Wolf", dead = true}
    h:fire("UPDATE_INSTANCE_INFO")
    api.advance_time(1)
    s:tick(api.time())
    eq(#db.lockouts.queue, 16, "full queue remains at 16 other entries")
    assert(s:lockouts_shared() == false, "Oak stays opted out after scan during full queue")

    -- Once the queue drains, tick automatically retries pushing the withdrawal.
    db.lockouts.queue = {}
    api.advance_time(1)
    s:tick(api.time())
    eq(#db.lockouts.queue, 1, "tick retries and enqueues pending withdrawal once queue has space")
    eq(db.lockouts.queue[1].character_name, "Oak", "retried withdrawal targets Oak")
    eq(db.lockouts.queue[1].realm, "Forever", "retried withdrawal includes realm")
    eq(db.lockouts.queue[1].shared, false, "retried withdrawal sends shared=false")
    eq(#db.lockouts.queue[1].lockouts, 0, "retried withdrawal sends empty lockouts")
    assert(db.share_locks_withdraw == nil or db.share_locks_withdraw["Oak"] == nil,
        "pending withdrawal marker cleared once push succeeds")

    -- Subsequent changed scan after withdrawal settles must NEVER upload shared=true.
    db.lockouts.queue = {}
    saved_locks[1].bosses[3] = {name = "Spider", dead = true}
    h:fire("UPDATE_INSTANCE_INFO")
    api.advance_time(1)
    s:tick(api.time())
    eq(#db.lockouts.queue, 0, "subsequent scan stays suppressed after withdrawal completes")

    -- Re-enabling explicitly clears any pending withdrawal marker and uploads shared=true.
    db.lockouts = {v = 1, binding_id = binding, queue = full_queue}
    assert(not s:locks(false))
    eq(db.share_locks_withdraw and db.share_locks_withdraw["Oak"], binding, "withdrawal retry marker set again")
    db.lockouts.queue = {}
    assert(s:locks(true), "explicit re-enable succeeds once queue has space")
    assert(s:lockouts_shared() == true, "re-enable restores shared=true")
    assert(db.share_locks_withdraw == nil or db.share_locks_withdraw["Oak"] == nil,
        "explicit re-enable clears pending withdrawal marker")
    eq(db.lockouts.queue[1].shared, true, "re-enable pushes shared=true")
end)

check("Astra Review Medium #3: relinking to binding B discards stale binding A lockout queue without leaking or weakening other queues", function()
    local h, api, s = boot(true)
    local db = s.db
    local Orders = h.ns.WorkOrders
    db.install_id = "install_relink_test_0001"
    local binding_a = string.rep("a", 32)
    local binding_b = string.rep("b", 32)
    local binding_c = string.rep("c", 32)
    local binding_d = string.rep("d", 32)
    db.orders = {v = 1, opt_in = true, binding_id = binding_a, binding_epoch = 10, queue = {}}

    local saved_locks = {
        {name = "Barrow Deeps", id = 42, reset = 3600, locked = true, size = 20,
            bosses = {{name = "Bear", dead = true}}},
    }
    api.GetNumSavedInstances = function() return #saved_locks end
    api.GetSavedInstanceInfo = function(i)
        local l = saved_locks[i]
        return l.name, l.id, l.reset, 1, l.locked, false, nil, true, l.size, nil, #l.bosses
    end
    api.GetSavedInstanceEncounterInfo = function(i, j)
        local b = saved_locks[i].bosses[j]
        return b.name, j, b.dead
    end

    -- Queue a lockout under binding A plus an extra binding A entry for another character.
    assert(s:locks(true))
    db.lockouts.queue[2] = {
        id = "lockouts_stale_alt",
        character_name = "OldAlt",
        realm = "Forever",
        shared = true,
        lockouts = {{instance_name = "Old Raid", lockout_id = 999, max_players = 40, reset_at = api.time() + 1000, killed_bosses = {"OldBoss"}}},
    }
    -- Also queue a transactional bounty under binding A to prove transactional queues stay guarded.
    assert(s:push("bounties", {op = "clear_goal"}))
    eq(db.lockouts.binding_id, binding_a)
    eq(#db.lockouts.queue, 2)

    -- Relink to binding B via WorkOrders.apply_import.
    assert(Orders.apply_import(db, "QMWO1\tB\t" .. db.install_id .. "\t" .. binding_b .. "\n", {inbox = true, pairing = true, epoch = 20}))
    eq(h.ns.Courier.binding(db), binding_b)

    -- Transactional queue must still reject pushes across bindings.
    assert(not s:push("bounties", {op = "clear_goal"}), "transactional bounties queue still blocks cross-binding push")
    eq(db.bounties.binding_id, binding_a, "bounties queue remains bound to binding A")

    -- 1. Automatic scan under binding B discards stale binding A queue and queues ONLY binding B data.
    h:fire("UPDATE_INSTANCE_INFO")
    api.advance_time(1)
    s:tick(api.time())
    eq(db.lockouts.binding_id, binding_b, "auto scan moves lockouts queue to binding B")
    eq(#db.lockouts.queue, 1, "stale binding A entries are discarded, never transferred to binding B")
    eq(db.lockouts.queue[1].character_name, "Oak")
    eq(db.lockouts.queue[1].shared, true)

    -- 2. Manual share under binding C discards stale binding B queue.
    db.lockouts.queue[2] = {id = "lockouts_stale_b", character_name = "OldAltB", realm = "Forever", shared = true, lockouts = {}}
    assert(Orders.apply_import(db, "QMWO1\tB\t" .. db.install_id .. "\t" .. binding_c .. "\n", {inbox = true, pairing = true, epoch = 30}))
    assert(s:locks(true), "manual share succeeds after relink to binding C")
    eq(db.lockouts.binding_id, binding_c)
    eq(#db.lockouts.queue, 1, "binding B entries discarded on manual share under binding C")
    eq(db.lockouts.queue[1].shared, true)

    -- 3. Manual withdrawal under binding D discards stale binding C queue.
    db.lockouts.queue[2] = {id = "lockouts_stale_c", character_name = "OldAltC", realm = "Forever", shared = true, lockouts = {}}
    assert(Orders.apply_import(db, "QMWO1\tB\t" .. db.install_id .. "\t" .. binding_d .. "\n", {inbox = true, pairing = true, epoch = 40}))
    assert(s:locks(false), "manual withdrawal succeeds after relink to binding D")
    eq(db.lockouts.binding_id, binding_d)
    eq(#db.lockouts.queue, 1, "binding C entries discarded on manual withdrawal under binding D")
    eq(db.lockouts.queue[1].shared, false)
    eq(#db.lockouts.queue[1].lockouts, 0)
end)

check("Astra Review Medium #4: 480-byte wide-word paragraph fits 234u flight + Copy text and every viewport at 1.07x TTF without breaking normal paragraphs", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local T = h.ns.UI.kit.tokens

    local function attach_ttf107(fs)
        if not fs or fs._ttf107_m4 then return end
        fs._ttf107_m4 = true
        local function face_for(f)
            local bold = (f.weight and f.weight >= 600) or (f.font_path and f.font_path:find("Bold"))
            return bold and "QuartermasterSans-SemiBold.ttf" or "QuartermasterSans-Regular.ttf"
        end
        function fs:GetUnboundedStringWidth()
            return measure_ttf_width(face_for(self), self.text or "", self.font_size or T.type.body.size) * 1.07
        end
        function fs:GetStringHeight()
            local sz = self.font_size or T.type.body.size
            local line_h = sz >= 16 and 20 or (sz <= 11 and 14 or 16)
            local txt = tostring(self.text or ""):gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "")
            if txt == "" then return 0 end
            if not self.wrap or not self.w or self.w <= 0 then return line_h end
            local face = face_for(self)
            local space_w = measure_ttf_width(face, " ", sz) * 1.07
            local lines = 0
            for seg in (txt .. "\n"):gmatch("([^\n]*)\n") do
                if seg == "" then
                    lines = lines + 1
                else
                    local used = 0
                    lines = lines + 1
                    for word in seg:gmatch("%S+") do
                        local ww = measure_ttf_width(face, word, sz) * 1.07
                        if used > 0 and used + space_w + ww > self.w then
                            lines = lines + 1
                            used = ww
                        else
                            used = used > 0 and (used + space_w + ww) or ww
                        end
                        while used > self.w do
                            lines = lines + 1
                            used = used - self.w
                        end
                    end
                end
            end
            if self.max_lines and self.max_lines > 0 and lines > self.max_lines then lines = self.max_lines end
            return lines * line_h
        end
        local orig_max = fs.SetMaxLines
        function fs:SetMaxLines(n)
            self.max_lines = n
            if orig_max then orig_max(self, n) end
        end
    end
    local function patch_all()
        for _, fr in ipairs(api.frames) do
            for _, fs in ipairs(fr.fonts or {}) do attach_ttf107(fs) end
        end
    end
    local function is_valid_utf8(str)
        local i, len = 1, #str
        while i <= len do
            local b = str:byte(i)
            if b < 128 then
                i = i + 1
            elseif b >= 194 and b <= 223 then
                local b2 = str:byte(i + 1)
                if not b2 or b2 < 128 or b2 >= 192 then return false, i end
                i = i + 2
            elseif b >= 224 and b <= 239 then
                local b2, b3 = str:byte(i + 1), str:byte(i + 2)
                if not b2 or not b3 or b2 < 128 or b2 >= 192 or b3 < 128 or b3 >= 192 then return false, i end
                i = i + 3
            elseif b >= 240 and b <= 244 then
                local b2, b3, b4 = str:byte(i + 1), str:byte(i + 2), str:byte(i + 3)
                if not b2 or not b3 or not b4 or b2 < 128 or b2 >= 192 or b3 < 128 or b3 >= 192 or b4 < 128 or b4 >= 192 then return false, i end
                i = i + 4
            else
                return false, i
            end
        end
        return true
    end
    local function has_odd_pipe(str)
        return str:gsub("||", ""):find("|", 1, true) ~= nil
    end

    local wide_para = string.rep(string.rep("W", 25) .. " ", 18) .. string.rep("W", 12)
    eq(#wide_para, 480, "Astra repro paragraph is exact 480 bytes")
    local pipe_utf8_para = string.rep(string.rep("W", 20) .. "é||🐯 ", 15) .. string.rep("W", 15)
    local p355 = "The December 16 patch notes stated that Crushing Brambles would deal 10% less damage. After the changes, players reported the ability hit even harder following the adjustment. Combat log comparisons shared by the community reportedly showed its damage increasing from 1,203 to 1,624 per tick, a rise of approximately 35%. The original patch notes said,"

    api.UnitOnTaxi = function() return true end
    api.UnitFactionGroup = function() return "Horde" end
    api.TigerQuartermasterNewsData = {
        news = {{
            id = "wide-body",
            title = "Wide Body Repro",
            summary = "Short summary.",
            blocks = {
                {kind = "p", text = p355},
                {kind = "p", text = wide_para},
                {kind = "p", text = pipe_utf8_para},
            },
            url = "https://example.org/wide-body",
            published_at = "2026-12-30T18:00:00Z",
            classes = {"warlock"},
        }},
    }

    local function check_all_pages(vp, avail_h, label)
        local pages, seen_texts = 0, {}
        while true do
            pages = pages + 1
            assert(pages <= 25, label .. " pagination must terminate")
            for _, sl in ipairs(vp.slots) do
                if sl.frame:IsShown() and sl.frame.point then
                    local bot = -sl.frame.point[5] + sl.frame.height
                    assert(bot <= avail_h,
                        string.format("%s page %d row (%s) bottom %d exceeds avail_h %d",
                            label, pages, tostring(sl.row and sl.row.meta and sl.row.meta.kind), bot, avail_h))
                    if sl.row and sl.row.meta and sl.row.meta.kind == "news_body" then
                        local txt = sl.row.meta.text
                        local ok_u, pos_u = is_valid_utf8(txt)
                        assert(ok_u, label .. " invalid UTF-8 at byte " .. tostring(pos_u))
                        assert(not has_odd_pipe(txt), label .. " split orphaned a pipe character: " .. txt)
                        seen_texts[#seen_texts + 1] = txt
                    end
                end
            end
            if not (vp.next_btn.button:IsShown() and vp.next_btn.button:IsEnabled()) then break end
            vp.next_btn.button.scripts.OnClick(vp.next_btn.button)
            patch_all()
        end
        while vp.prev_btn.button:IsShown() and vp.prev_btn.button:IsEnabled() do
            vp.prev_btn.button.scripts.OnClick(vp.prev_btn.button)
            patch_all()
        end
        eq(vp.offset, 0, label .. " back paging returns to offset 0")
        return seen_texts
    end

    -- 1. Standalone flight reader during flight with tall Copy text open (avail_h=322, data_avail_h=288).
    h:fire("PLAYER_CONTROL_LOST")
    app.open_flight_news_reader()
    local reader = assert(app.flight_news_reader)
    patch_all()
    reader.render()
    assert(reader.flight_strip == nil, "standalone reader keeps full body without embedded flight strip")
    local rcopy
    for _, b in ipairs(reader.slots[1]._btns) do
        if b.button:IsShown() and b.label.text == "Copy text" then rcopy = b; break end
    end
    assert(rcopy, "standalone reader Copy text button shown")
    rcopy.button.scripts.OnClick(rcopy.button)
    patch_all()
    reader.render()
    local reader_avail = reader.body_h - (reader.input_bar.height + 10)
    eq(reader.data_avail_h, 288, "standalone reader + Copy text data_avail_h is 288u")
    local seen_288 = check_all_pages(reader, reader_avail, "Standalone flight reader + Copy text (288u)")
    eq(seen_288[1], p355, "normal 355-char paragraph stays unbroken as a single news_body row even in 288u viewport")
    assert(reader.box:GetText():find(wide_para, 1, true), "Copy text keeps full unsplit wide paragraph")
    local wide_chunks = {}
    for _, r in ipairs(reader.data_rows) do
        if r.meta and r.meta.kind == "news_body" and r.meta.text:find("WWWWWWWWWWWWWWWWWWWWWWWWW", 1, true) then
            wide_chunks[#wide_chunks + 1] = r
        end
    end
    assert(#wide_chunks >= 2, "480-byte wide-word paragraph splits into multiple news_body rows in 234u viewport")
    assert(wide_chunks[1].meta.more == true and not wide_chunks[1].meta.cont, "first split chunk has more=true, cont=false")
    assert(wide_chunks[#wide_chunks].meta.cont == true and not wide_chunks[#wide_chunks].meta.more, "last split chunk has cont=true, more=false")
    local rejoined = {}
    for i = 1, #wide_chunks do rejoined[i] = wide_chunks[i].meta.text end
    eq(table.concat(rejoined, " "), wide_para, "split chunks preserve every word of the 480-byte paragraph verbatim")

    -- 2. Test all 6 viewport heights (499, 435, 424, 360, 268, 234) directly on the reader.
    local orig_body_h = reader.body_h
    reader.close_input()
    for _, target_data_h in ipairs({499, 435, 424, 360, 268, 234}) do
        reader.offset = 0
        reader.body_h = target_data_h + 34
        reader.render()
        patch_all()
        reader.render()
        eq(reader.data_avail_h, target_data_h, "viewport data_avail_h set to " .. target_data_h)
        check_all_pages(reader, target_data_h + 34, "Viewport " .. target_data_h .. "u")
    end
    reader.body_h = orig_body_h
    reader:hide()

    -- 3. Hub Directory -> News with tall Copy text open.
    s.db.news_read = nil
    open_folded(h, "News")
    patch_all()
    s.desk.render()
    s.desk.slots[1].card_btn.scripts.OnClick(s.desk.slots[1].card_btn)
    patch_all()
    s.desk.render()
    local hcopy
    for _, b in ipairs(s.desk.slots[1]._btns) do
        if b.button:IsShown() and b.label.text == "Copy text" then hcopy = b; break end
    end
    assert(hcopy, "Hub News Copy text button shown")
    hcopy.button.scripts.OnClick(hcopy.button)
    patch_all()
    s.desk.render()
    local hub_avail = s.desk.body_h - (s.desk.input_bar.height + 18)
    check_all_pages(s.desk, hub_avail, "Hub News + Copy text")
end)

check("Astra Review Medium #5: reset_at jitter across 30s bucket boundary (29 vs 31) deduplicates while weekly reset and new kills upload", function()
    local h, api, s = boot(true)
    local db = s.db

    -- Pick reset_at so reset_at % 60 == 29 (just below the 30s bucket midpoint).
    local now0 = api.time()
    local base_reset_at = now0 + 3600
    base_reset_at = base_reset_at - (base_reset_at % 60) + 29
    eq(base_reset_at % 60, 29, "initial reset_at sits at mod-60 == 29")

    local cur_reset_at = base_reset_at
    local saved_locks = {
        {name = "Barrow Deeps", id = 42, locked = true, size = 20,
            bosses = {{name = "Bear", dead = true}, {name = "Wolf", dead = false}}},
    }
    api.GetNumSavedInstances = function() return #saved_locks end
    api.GetSavedInstanceInfo = function(i)
        local l = saved_locks[i]
        return l.name, l.id, cur_reset_at - api.time(), 1, l.locked, false, nil, true, l.size, nil, #l.bosses
    end
    api.GetSavedInstanceEncounterInfo = function(i, j)
        local b = saved_locks[i].bosses[j]
        return b.name, j, b.dead
    end

    -- Initial scan uploads once with reset_at % 60 == 29.
    h:fire("UPDATE_INSTANCE_INFO")
    api.advance_time(1)
    s:tick(api.time())
    eq(#db.lockouts.queue, 1, "initial scan uploads lockout")
    eq(db.lockouts.queue[1].lockouts[1].reset_at % 60, 29, "uploaded reset_at has mod-60 == 29")

    -- Acknowledge queue, then jitter reset_at by +2s across the 30s boundary to mod-60 == 31.
    db.lockouts.queue = {}
    cur_reset_at = base_reset_at + 2
    eq(cur_reset_at % 60, 31, "jittered reset_at sits at mod-60 == 31")
    h:fire("UPDATE_INSTANCE_INFO")
    api.advance_time(1)
    s:tick(api.time())
    eq(#db.lockouts.queue, 0, "2s reset_at jitter across 29->31 boundary produces zero duplicate upload")

    -- Up to 60s difference still deduplicates.
    cur_reset_at = base_reset_at + 60
    h:fire("UPDATE_INSTANCE_INFO")
    api.advance_time(1)
    s:tick(api.time())
    eq(#db.lockouts.queue, 0, "60s reset_at tolerance deduplicates")

    -- A real weekly reset (+604800s) MUST upload.
    cur_reset_at = base_reset_at + 604800
    h:fire("UPDATE_INSTANCE_INFO")
    api.advance_time(1)
    s:tick(api.time())
    eq(#db.lockouts.queue, 1, "real weekly reset (+604800s) triggers new upload")

    -- A new boss kill with the same reset_at MUST upload.
    db.lockouts.queue = {}
    saved_locks[1].bosses[2].dead = true
    h:fire("UPDATE_INSTANCE_INFO")
    api.advance_time(1)
    s:tick(api.time())
    eq(#db.lockouts.queue, 1, "new boss kill triggers new upload")
    eq(#db.lockouts.queue[1].lockouts[1].killed_bosses, 2, "uploaded lockout records both killed bosses")
end)

check("Astra Flight Review High #1: demo off resumes Flight Timer bar, fallback banner, OnUpdate, and 0.5s polling cleanly across airborne, landed, and combat states", function()
    local h, api, s = boot_measured()
    local app = h.ns.app

    local now_up = 8000
    local on_taxi = false
    local timers = {}
    local hooked = {}
    api.GetTime = function() return now_up end
    api.UnitOnTaxi = function() return on_taxi end
    api.NumTaxiNodes = function() return 2 end
    api.TaxiNodeGetType = function(i) return i == 1 and "CURRENT" or "REACHABLE" end
    api.TaxiNodeName = function(i)
        return i == 1 and "Kargath, Badlands" or "Flame Crest, Burning Steppes"
    end
    api.TakeTaxiNode = function(slot)
        if hooked.TakeTaxiNode then hooked.TakeTaxiNode(slot) end
    end
    api.hooksecurefunc = function(fn_name, cb)
        hooked[fn_name] = cb
    end
    api.C_Timer = {
        After = function(delay, fn)
            timers[#timers + 1] = {delay = delay, fn = fn}
        end,
    }
    api.TigerQuartermasterNewsData = {
        news = {
            {id = "dr-1", title = "Demo Resume News", summary = "Summary.", content = "Body.", published_at = "2026-12-30T12:00:00Z", classes = {}},
        },
    }

    local route_key = "Kargath, Badlands>Flame Crest, Burning Steppes"
    local function board_flight()
        h:fire("TAXIMAP_OPENED")
        api.TakeTaxiNode(2)
        now_up = now_up + 1
        on_taxi = true
        h:fire("PLAYER_CONTROL_LOST")
    end

    -- Case A: Flight Timer enabled, enter demo, let 0.5s poll tick run, exit demo while still airborne.
    board_flight()
    local fbar = assert(app.flight_timer_bar, "Flight Timer bar created")
    assert(fbar:is_shown(), "Flight Timer bar shown on boarding")
    assert(fbar.frame.scripts and fbar.frame.scripts.OnUpdate ~= nil, "Flight Timer bar OnUpdate active")
    assert(app.flight_poll_active == true, "0.5s flight poll active on boarding")

    h:command("demo")
    assert(not fbar:is_shown(), "entering demo hides Flight Timer bar")
    assert(not fbar.frame.scripts or not fbar.frame.scripts.OnUpdate, "entering demo clears OnUpdate")
    local count_after_demo = #timers
    if count_after_demo > 0 then
        timers[count_after_demo].fn()
    end
    assert(app.flight_poll_active == false, "0.5s flight poll stopped during demo")
    eq(#timers, count_after_demo, "no new flight poll timer scheduled while in demo")

    now_up = now_up + 10
    h:command("demo off")
    assert(app.active_flight ~= nil, "active_flight preserved while still airborne")
    assert(fbar:is_shown(), "demo off restores Flight Timer bar while still airborne")
    assert(fbar.frame.scripts and fbar.frame.scripts.OnUpdate ~= nil, "demo off restores 60fps OnUpdate")
    assert(app.flight_poll_active == true, "demo off restarts 0.5s flight poll")
    assert(#timers > count_after_demo, "demo off schedules a fresh 0.5s flight poll callback")

    -- Landing detected by the restarted 0.5s poll (without PLAYER_CONTROL_GAINED) clears state without saving a demo-interrupted duration.
    s.db.flight_base_times = {[route_key] = 95}
    now_up = now_up + 70
    on_taxi = false
    timers[#timers].fn()
    assert(app.active_flight == nil, "restarted 0.5s poll detects landing cleanly")
    assert(not fbar:is_shown(), "landing via restarted poll hides Flight Timer bar")
    assert(not fbar.frame.scripts or not fbar.frame.scripts.OnUpdate, "landing clears OnUpdate")
    assert(app.flight_poll_active == false, "landing stops 0.5s flight poll")
    eq(s.db.flight_base_times[route_key], 95, "demo-interrupted airborne roundtrip preserves existing learned duration")

    -- Case B: Already landed during demo mode (without PLAYER_CONTROL_GAINED) -> demo off clears active_flight without saving bogus duration.
    s.db.flight_base_times = {[route_key] = 95}
    board_flight()
    assert(fbar:is_shown() and app.flight_poll_active == true)
    h:command("demo")
    local count_b = #timers
    if count_b > 0 then timers[count_b].fn() end
    assert(app.flight_poll_active == false)
    on_taxi = false
    now_up = now_up + 150
    h:command("demo off")
    assert(app.active_flight == nil, "demo off clears stale active_flight when already landed during demo")
    assert(not fbar:is_shown(), "bar stays hidden when already landed during demo")
    assert(not fbar.frame.scripts or not fbar.frame.scripts.OnUpdate, "OnUpdate stays nil when already landed")
    assert(app.flight_poll_active == false, "flight poll stays stopped when already landed")
    eq(#timers, count_b, "no poll timer scheduled when already landed")
    eq(s.db.flight_base_times[route_key], 95, "demo-interrupted landing never overwrites learned duration with bogus 150s")

    -- Case C: Fallback flight_news_banner (flight_timer off) hides on demo and restores on demo off while still airborne.
    s.db.ui.flight_timer = false
    s.db.ui.flight_news = true
    board_flight()
    local banner = assert(app.flight_news_banner, "fallback flight_news_banner created")
    assert(banner:is_shown(), "fallback banner shown on flight when flight_timer is off")
    assert(not fbar:is_shown(), "Flight Timer bar stays hidden when flight_timer is off")

    h:command("demo")
    assert(not banner:is_shown(), "entering demo hides fallback flight_news_banner")
    assert(not fbar:is_shown(), "entering demo keeps Flight Timer bar hidden")
    local count_c = #timers
    if count_c > 0 then timers[count_c].fn() end
    assert(app.flight_poll_active == false)

    h:command("demo off")
    assert(banner:is_shown(), "demo off restores fallback flight_news_banner while still airborne")
    assert(not fbar:is_shown(), "Flight Timer bar remains hidden when flight_timer is off")
    assert(app.flight_poll_active == true, "demo off restarts 0.5s flight poll in fallback banner mode")
    assert(#timers > count_c, "demo off schedules poll in fallback banner mode")

    -- Dismissing fallback banner before demo must NOT re-pop it on demo off, while still restarting polling.
    banner.dismiss_btn.button.scripts.OnClick(banner.dismiss_btn.button)
    assert(not banner:is_shown(), "Not now dismisses fallback banner")
    h:command("demo")
    local count_c2 = #timers
    if count_c2 > 0 then timers[count_c2].fn() end
    h:command("demo off")
    assert(not banner:is_shown(), "dismissed fallback banner stays dismissed after demo off")
    assert(app.flight_poll_active == true, "0.5s flight poll still restarts after demo off when banner was dismissed")
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")

    -- Case D: Resuming live mode from demo while in combat keeps bar hidden until PLAYER_REGEN_ENABLED while restarting 0.5s flight poll.
    s.db.ui.flight_timer = true
    board_flight()
    assert(fbar:is_shown() and app.flight_poll_active == true)
    h:command("demo")
    local count_d = #timers
    if count_d > 0 then timers[count_d].fn() end
    assert(app.flight_poll_active == false)

    api.mock.in_combat = true
    h:fire("PLAYER_REGEN_DISABLED")
    h:command("demo off")
    assert(not fbar:is_shown(), "demo off in combat keeps Flight Timer bar hidden")
    assert(not banner:is_shown(), "demo off in combat keeps fallback banner hidden")
    assert(not fbar.frame.scripts or not fbar.frame.scripts.OnUpdate, "demo off in combat keeps OnUpdate nil")
    assert(app.flight_poll_active == true, "demo off in combat still restarts 0.5s flight poll")
    assert(#timers > count_d, "demo off in combat schedules fresh 0.5s poll callback")

    api.mock.in_combat = false
    h:fire("PLAYER_REGEN_ENABLED")
    assert(fbar:is_shown(), "PLAYER_REGEN_ENABLED restores Flight Timer bar after in-combat demo off")
    assert(fbar.frame.scripts and fbar.frame.scripts.OnUpdate ~= nil, "PLAYER_REGEN_ENABLED restores OnUpdate")
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
end)

check("Astra Flight Review Medium #2: hiding Flight Timer bar mid-drag stops movement without overwriting saved position across all hide paths", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    local on_taxi = true
    api.UnitOnTaxi = function() return on_taxi end

    h:fire("PLAYER_CONTROL_LOST")
    local fbar = assert(app.flight_timer_bar, "Flight Timer bar created")
    assert(fbar:is_shown(), "Flight Timer bar shown on flight")

    -- Establish a valid saved position via normal drag.
    fbar.frame.point = {"TOPLEFT", api.UIParent, "TOPLEFT", 210, -120}
    fbar.frame.scripts.OnDragStart(fbar.frame)
    assert(fbar.frame.moving == true, "OnDragStart starts moving")
    fbar.frame.scripts.OnDragStop(fbar.frame)
    assert(fbar.frame.moving == false, "OnDragStop stops moving")
    eq(s.db.ui.flight_bar_pos.point, "TOPLEFT")
    eq(s.db.ui.flight_bar_pos.x, 210)
    eq(s.db.ui.flight_bar_pos.y, -120)

    local function assert_saved_intact(label)
        assert(s.db.ui.flight_bar_pos ~= nil, label .. ": saved pos preserved")
        eq(s.db.ui.flight_bar_pos.point, "TOPLEFT", label .. ": point preserved")
        eq(s.db.ui.flight_bar_pos.rel, "TOPLEFT", label .. ": rel preserved")
        eq(s.db.ui.flight_bar_pos.x, 210, label .. ": x preserved")
        eq(s.db.ui.flight_bar_pos.y, -120, label .. ": y preserved")
    end

    local function start_mid_drag()
        assert(fbar:is_shown(), "bar must be shown before starting drag")
        fbar.frame.scripts.OnDragStart(fbar.frame)
        assert(fbar.frame.moving == true, "bar moving during drag")
        fbar.frame.point = {"BOTTOMRIGHT", api.UIParent, "BOTTOMRIGHT", -40, 40}
    end

    -- 1. Combat hide (PLAYER_REGEN_DISABLED -> PLAYER_REGEN_ENABLED).
    start_mid_drag()
    api.mock.in_combat = true
    h:fire("PLAYER_REGEN_DISABLED")
    assert(not fbar:is_shown(), "combat hides Flight Timer bar")
    eq(fbar.frame.moving, false, "combat hide calls StopMovingOrSizing")
    assert_saved_intact("combat hide")
    api.mock.in_combat = false
    h:fire("PLAYER_REGEN_ENABLED")
    assert(fbar:is_shown(), "combat end restores Flight Timer bar")
    eq(fbar.frame.moving, false, "bar reappears after combat with moving == false")
    assert_saved_intact("post-combat")

    -- 2. Landing hide (PLAYER_CONTROL_GAINED).
    start_mid_drag()
    on_taxi = false
    h:fire("PLAYER_CONTROL_GAINED")
    assert(not fbar:is_shown(), "landing hides Flight Timer bar")
    eq(fbar.frame.moving, false, "landing hide calls StopMovingOrSizing")
    assert_saved_intact("landing hide")

    -- 3. Demo mode hide (/qm demo).
    on_taxi = true
    h:fire("PLAYER_CONTROL_LOST")
    start_mid_drag()
    h:command("demo")
    assert(not fbar:is_shown(), "demo hides Flight Timer bar")
    eq(fbar.frame.moving, false, "demo hide calls StopMovingOrSizing")
    assert_saved_intact("demo hide")
    h:command("demo off")
    if not fbar:is_shown() then app.sync_flight_ui() end

    -- 4. Disabling flight_timer hide.
    start_mid_drag()
    app.handle_action("toggle_flight_timer")
    assert(not fbar:is_shown(), "disabling timer hides Flight Timer bar")
    eq(fbar.frame.moving, false, "disabling timer calls StopMovingOrSizing")
    assert_saved_intact("disable timer hide")
    app.handle_action("toggle_flight_timer")

    -- 5. Direct :Hide().
    start_mid_drag()
    fbar.frame:Hide()
    assert(not fbar:is_shown(), "direct :Hide() hides Flight Timer bar")
    eq(fbar.frame.moving, false, "direct :Hide() calls StopMovingOrSizing")
    assert_saved_intact("direct hide")
    app.sync_flight_ui()

    -- 6. Logout hide (PLAYER_LOGOUT).
    start_mid_drag()
    h:fire("PLAYER_LOGOUT")
    assert(not fbar:is_shown(), "logout hides Flight Timer bar")
    eq(fbar.frame.moving, false, "logout hide calls StopMovingOrSizing")
    assert_saved_intact("logout hide")
end)

check("Astra Flight Review Medium #3: invalid drag coordinates (NaN, +/-inf, out-of-range) never overwrite valid saved flight_bar_pos", function()
    local h, api, s = boot_measured()
    local app = h.ns.app
    api.UnitOnTaxi = function() return true end

    h:fire("PLAYER_CONTROL_LOST")
    local fbar = assert(app.flight_timer_bar, "Flight Timer bar created")
    assert(fbar:is_shown())

    -- Save valid TOPLEFT (210, -120).
    fbar.frame.point = {"TOPLEFT", api.UIParent, "TOPLEFT", 210, -120}
    fbar.frame.scripts.OnDragStart(fbar.frame)
    fbar.frame.scripts.OnDragStop(fbar.frame)
    eq(s.db.ui.flight_bar_pos.point, "TOPLEFT")
    eq(s.db.ui.flight_bar_pos.rel, "TOPLEFT")
    eq(s.db.ui.flight_bar_pos.x, 210)
    eq(s.db.ui.flight_bar_pos.y, -120)

    local nan = 0 / 0
    local bad_cases = {
        {label = "NaN x", point = {"TOPLEFT", api.UIParent, "TOPLEFT", nan, -120}},
        {label = "NaN y", point = {"TOPLEFT", api.UIParent, "TOPLEFT", 210, nan}},
        {label = "+inf x", point = {"TOPLEFT", api.UIParent, "TOPLEFT", math.huge, -120}},
        {label = "-inf x", point = {"TOPLEFT", api.UIParent, "TOPLEFT", -math.huge, -120}},
        {label = "+inf y", point = {"TOPLEFT", api.UIParent, "TOPLEFT", 210, math.huge}},
        {label = "-inf y", point = {"TOPLEFT", api.UIParent, "TOPLEFT", 210, -math.huge}},
        {label = "10000.3 x", point = {"TOPLEFT", api.UIParent, "TOPLEFT", 10000.3, -120}},
        {label = "-10000.3 x", point = {"TOPLEFT", api.UIParent, "TOPLEFT", -10000.3, -120}},
        {label = "10000.3 y", point = {"TOPLEFT", api.UIParent, "TOPLEFT", 210, 10000.3}},
        {label = "-10000.3 y", point = {"TOPLEFT", api.UIParent, "TOPLEFT", 210, -10000.3}},
        {label = "invalid point", point = {"BOGUS", api.UIParent, "TOPLEFT", 50, -50}},
        {label = "invalid rel", point = {"TOPLEFT", api.UIParent, "BOGUS", 50, -50}},
    }
    for _, c in ipairs(bad_cases) do
        fbar.frame.point = c.point
        fbar.frame.scripts.OnDragStart(fbar.frame)
        fbar.frame.scripts.OnDragStop(fbar.frame)
        eq(fbar.frame.moving, false, c.label .. ": OnDragStop still stops moving")
        eq(s.db.ui.flight_bar_pos.point, "TOPLEFT", c.label .. ": preserves point")
        eq(s.db.ui.flight_bar_pos.rel, "TOPLEFT", c.label .. ": preserves rel")
        eq(s.db.ui.flight_bar_pos.x, 210, c.label .. ": preserves x")
        eq(s.db.ui.flight_bar_pos.y, -120, c.label .. ": preserves y")
    end

    -- Post-snap overflow: raw x = 9999.9 is valid before snap, but step = 1.5 snaps it to 10000.5 (> 10000).
    local orig_scale = fbar.frame.GetEffectiveScale
    fbar.frame.GetEffectiveScale = function() return 2 / 3 end
    fbar.frame.point = {"TOPLEFT", api.UIParent, "TOPLEFT", 9999.9, -120}
    fbar.frame.scripts.OnDragStart(fbar.frame)
    fbar.frame.scripts.OnDragStop(fbar.frame)
    fbar.frame.GetEffectiveScale = orig_scale
    eq(s.db.ui.flight_bar_pos.x, 210, "post-snap overflow > 10000 preserves saved x")
    eq(s.db.ui.flight_bar_pos.y, -120, "post-snap overflow > 10000 preserves saved y")

    -- Valid fractional drag still snaps and saves cleanly.
    fbar.frame.point = {"BOTTOMRIGHT", api.UIParent, "BOTTOMRIGHT", -150.4, 80.2}
    fbar.frame.scripts.OnDragStart(fbar.frame)
    fbar.frame.scripts.OnDragStop(fbar.frame)
    eq(s.db.ui.flight_bar_pos.point, "BOTTOMRIGHT", "valid drag saves new point")
    eq(s.db.ui.flight_bar_pos.rel, "BOTTOMRIGHT", "valid drag saves new rel")
    eq(s.db.ui.flight_bar_pos.x, -150, "valid fractional x snaps cleanly")
    eq(s.db.ui.flight_bar_pos.y, 80, "valid fractional y snaps cleanly")
end)

check("Astra Round 2 High #1: automatic rehearsal exit and exit_session(false) live returns restore flight tracking cleanly without flashing on mode switches", function()
    local h, api, s = boot_measured()
    local app = h.ns.app

    local now_up = 9000
    local on_taxi = false
    local timers = {}
    local hooked = {}
    api.GetTime = function() return now_up end
    api.UnitOnTaxi = function() return on_taxi end
    api.NumTaxiNodes = function() return 2 end
    api.TaxiNodeGetType = function(i) return i == 1 and "CURRENT" or "REACHABLE" end
    api.TaxiNodeName = function(i)
        return i == 1 and "Kargath, Badlands" or "Flame Crest, Burning Steppes"
    end
    api.TakeTaxiNode = function(slot)
        if hooked.TakeTaxiNode then hooked.TakeTaxiNode(slot) end
    end
    api.hooksecurefunc = function(fn_name, cb)
        hooked[fn_name] = cb
    end
    api.C_Timer = {
        After = function(delay, fn)
            timers[#timers + 1] = {delay = delay, fn = fn}
        end,
    }
    api.TigerQuartermasterNewsData = {
        news = {
            {id = "r2-1", title = "Rehearsal Resume News", summary = "Summary.", content = "Body.", published_at = "2026-12-30T12:00:00Z", classes = {}},
        },
    }

    local route_key = "Kargath, Badlands>Flame Crest, Burning Steppes"
    local function reset_raid_as_ml()
        if app.practice_loot then h:command("practice off") end
        if app.run_mode == "live_test" then h:command("test stop") end
        if app.demo_active then h:command("demo off") end
        api.mock.in_raid = true
        api.mock.loot_method = "master"
        api.mock.master_raid_id = 1
        api.mock.roster = {
            {name = "Oak", class = "WARLOCK", rank = 2, online = true, is_ml = true, zone = "Cave"},
            {name = "Alder", class = "WARRIOR", rank = 0, online = true, is_ml = false, zone = "Town"},
        }
        h:fire("GROUP_ROSTER_UPDATE")
        eq(app.run_mode, "live", "reset_raid_as_ml returns to live")
    end

    local function leave_raid()
        api.mock.in_raid = false
        api.mock.roster = {}
        h:fire("GROUP_ROSTER_UPDATE")
    end

    local function hand_ml_to_alder(fire_event)
        api.mock.in_raid = true
        api.mock.loot_method = "master"
        api.mock.master_raid_id = 2
        api.mock.roster = {
            {name = "Oak", class = "WARLOCK", rank = 2, online = true, is_ml = false, zone = "Cave"},
            {name = "Alder", class = "WARRIOR", rank = 0, online = true, is_ml = true, zone = "Town"},
        }
        if fire_event ~= false then
            h:fire("PARTY_LOOT_METHOD_CHANGED")
        end
    end

    local function board_flight()
        h:fire("TAXIMAP_OPENED")
        api.TakeTaxiNode(2)
        now_up = now_up + 1
        on_taxi = true
        h:fire("PLAYER_CONTROL_LOST")
    end

    local function enter_mode(mode)
        if mode == "practice_loot" then
            h:command("practice on")
        else
            h:command("test")
        end
        eq(app.run_mode, mode, "entered " .. mode)
    end

    local function drain_stopped_poll(label)
        local count = #timers
        if count > 0 then timers[count].fn() end
        assert(app.flight_poll_active == false, label .. ": 0.5s flight poll stopped during rehearsal")
        eq(#timers, count, label .. ": no poll scheduled while in rehearsal")
        return count
    end

    local exit_cases = {
        {mode = "practice_loot", trigger = "leave_raid", run = leave_raid},
        {mode = "practice_loot", trigger = "ml_change", run = hand_ml_to_alder},
        {mode = "live_test", trigger = "leave_raid", run = leave_raid},
        {mode = "live_test", trigger = "ml_change", run = hand_ml_to_alder},
    }
    for _, c in ipairs(exit_cases) do
        local label = c.mode .. "/" .. c.trigger .. " (airborne)"
        reset_raid_as_ml()
        s.db.ui.flight_timer = true
        s.db.flight_base_times = {[route_key] = 95}
        board_flight()
        local fbar = assert(app.flight_timer_bar, label .. ": Flight Timer bar created")
        assert(fbar:is_shown(), label .. ": Flight Timer bar shown on boarding")
        assert(fbar.frame.scripts and fbar.frame.scripts.OnUpdate ~= nil, label .. ": OnUpdate active on boarding")
        assert(app.flight_poll_active == true, label .. ": 0.5s flight poll active on boarding")

        enter_mode(c.mode)
        assert(not fbar:is_shown(), label .. ": entering rehearsal hides Flight Timer bar")
        assert(not fbar.frame.scripts or not fbar.frame.scripts.OnUpdate, label .. ": entering rehearsal clears OnUpdate")
        local before_exit = drain_stopped_poll(label)

        now_up = now_up + 12
        c.run()
        eq(app.run_mode, "live", label .. ": automatic exit returns to live")
        assert(app.active_flight ~= nil, label .. ": active_flight preserved while still airborne")
        assert(fbar:is_shown(), label .. ": Flight Timer bar restored on automatic exit")
        assert(fbar.frame.scripts and fbar.frame.scripts.OnUpdate ~= nil, label .. ": 60fps OnUpdate restored on automatic exit")
        assert(app.flight_poll_active == true, label .. ": 0.5s flight poll restored on automatic exit")
        assert(#timers > before_exit, label .. ": fresh 0.5s flight poll scheduled on automatic exit")

        now_up = now_up + 68
        on_taxi = false
        timers[#timers].fn()
        assert(app.active_flight == nil, label .. ": restarted poll clears active_flight on landing")
        assert(not fbar:is_shown(), label .. ": landing hides Flight Timer bar")
        assert(not fbar.frame.scripts or not fbar.frame.scripts.OnUpdate, label .. ": landing clears OnUpdate")
        assert(app.flight_poll_active == false, label .. ": landing stops 0.5s flight poll")
        eq(s.db.flight_base_times[route_key], 95, label .. ": rehearsal-interrupted airborne roundtrip preserves existing learned duration")
    end

    for _, c in ipairs(exit_cases) do
        local label = c.mode .. "/" .. c.trigger .. " (landed)"
        reset_raid_as_ml()
        s.db.ui.flight_timer = true
        s.db.flight_base_times = {[route_key] = 95}
        board_flight()
        local fbar = assert(app.flight_timer_bar)
        assert(fbar:is_shown() and app.flight_poll_active == true)

        enter_mode(c.mode)
        local before_exit = drain_stopped_poll(label)
        on_taxi = false
        now_up = now_up + 150
        c.run()
        eq(app.run_mode, "live", label .. ": automatic exit returns to live")
        assert(app.active_flight == nil, label .. ": automatic exit clears stale active_flight when already landed")
        assert(not fbar:is_shown(), label .. ": Flight Timer bar stays hidden when already landed")
        assert(not fbar.frame.scripts or not fbar.frame.scripts.OnUpdate, label .. ": OnUpdate stays nil when already landed")
        assert(app.flight_poll_active == false, label .. ": flight poll stays stopped when already landed")
        eq(#timers, before_exit, label .. ": no poll timer scheduled when already landed")
        eq(s.db.flight_base_times[route_key], 95, label .. ": rehearsal-interrupted landing never saves bogus 150s duration")
    end

    reset_raid_as_ml()
    s.db.ui.flight_timer = false
    s.db.ui.flight_news = true
    board_flight()
    local banner = assert(app.flight_news_banner, "fallback banner created")
    assert(banner:is_shown(), "fallback banner shown on flight")
    enter_mode("practice_loot")
    assert(not banner:is_shown(), "entering practice_loot hides fallback banner")
    local before_fb = drain_stopped_poll("fallback banner")
    leave_raid()
    eq(app.run_mode, "live", "fallback banner automatic exit returns to live")
    assert(banner:is_shown(), "automatic rehearsal exit restores fallback banner while airborne")
    assert(app.flight_poll_active == true, "automatic rehearsal exit restarts 0.5s flight poll in fallback banner mode")
    assert(#timers > before_fb, "automatic rehearsal exit schedules poll in fallback banner mode")
    on_taxi = false
    timers[#timers].fn()
    assert(app.active_flight == nil, "landing clears active_flight in fallback banner mode")

    reset_raid_as_ml()
    s.db.ui.flight_timer = true
    board_flight()
    local fbar = assert(app.flight_timer_bar)
    enter_mode("practice_loot")
    local before_real = drain_stopped_poll("stop_practice_for_real_loot")
    api.mock.loot = {{
        slot = 1, item_id = 42, name = "Band of Accuria",
        link = "|cffa335ee|Hitem:42::::::::60:::::::|h[Band of Accuria]|h|r",
        quality = 4, icon = 133345, guid = "Creature-0-1:901",
    }}
    h:fire("LOOT_OPENED")
    eq(app.run_mode, "live", "real raid loot exits practice_loot to live")
    assert(fbar:is_shown(), "stop_practice_for_real_loot restores Flight Timer bar")
    assert(fbar.frame.scripts and fbar.frame.scripts.OnUpdate ~= nil, "stop_practice_for_real_loot restores OnUpdate")
    assert(app.flight_poll_active == true, "stop_practice_for_real_loot restarts 0.5s flight poll")
    assert(#timers > before_real, "stop_practice_for_real_loot schedules poll")
    h:fire("LOOT_CLOSED")
    api.mock.loot = {}
    if app.live_state.claim_window then
        h.ns.Store.close_claim_window(app.live_state, "manual", api.time())
        app.live_state.claim_window = nil
    end
    on_taxi = false
    timers[#timers].fn()
    assert(app.active_flight == nil)

    reset_raid_as_ml()
    s.db.ui.flight_timer = true
    board_flight()
    enter_mode("practice_loot")
    local before_lost_writer = drain_stopped_poll("LOOT_OPENED lost writer")
    hand_ml_to_alder(false)
    api.mock.loot = {{
        slot = 1, item_id = 9999, name = "Green Bracers",
        link = "|cff1eff00|Hitem:9999::::::::60:::::::|h[Green Bracers]|h|r",
        quality = 2, icon = 133345, guid = "Creature-0-1:902",
    }}
    h:fire("LOOT_OPENED")
    eq(app.run_mode, "live", "LOOT_OPENED without writer status exits practice_loot to live")
    assert(fbar:is_shown(), "LOOT_OPENED lost writer restores Flight Timer bar")
    assert(fbar.frame.scripts and fbar.frame.scripts.OnUpdate ~= nil, "LOOT_OPENED lost writer restores OnUpdate")
    assert(app.flight_poll_active == true, "LOOT_OPENED lost writer restarts 0.5s flight poll")
    assert(#timers > before_lost_writer, "LOOT_OPENED lost writer schedules poll")
    h:fire("LOOT_CLOSED")
    api.mock.loot = {}
    on_taxi = false
    timers[#timers].fn()
    assert(app.active_flight == nil)

    reset_raid_as_ml()
    leave_raid()
    s.db.ui.flight_timer = true
    board_flight()
    h:command("demo")
    eq(app.run_mode, "demo_lm")
    local before_set_practice = drain_stopped_poll("set_practice not writer")
    h:command("practice on")
    eq(app.run_mode, "live", "set_practice(true) when not active writer stays in live")
    assert(fbar:is_shown(), "set_practice(true) staying in live restores Flight Timer bar")
    assert(fbar.frame.scripts and fbar.frame.scripts.OnUpdate ~= nil, "set_practice(true) staying in live restores OnUpdate")
    assert(app.flight_poll_active == true, "set_practice(true) staying in live restarts 0.5s flight poll")
    assert(#timers > before_set_practice, "set_practice(true) staying in live schedules poll")
    on_taxi = false
    timers[#timers].fn()
    assert(app.active_flight == nil)

    reset_raid_as_ml()
    s.db.ui.flight_timer = true
    board_flight()
    enter_mode("practice_loot")
    local count_before_switches = drain_stopped_poll("mode switches")
    local show_calls = 0
    local orig_show = fbar.frame.Show
    fbar.frame.Show = function(self, ...)
        show_calls = show_calls + 1
        return orig_show(self, ...)
    end
    h:command("test")
    eq(app.run_mode, "live_test", "switched practice_loot -> live_test")
    h:command("demo")
    eq(app.run_mode, "demo_lm", "switched live_test -> demo_lm")
    h:command("demo raider")
    eq(app.run_mode, "demo_raider", "switched demo_lm -> demo_raider")
    h:command("practice on")
    eq(app.run_mode, "practice_loot", "switched demo_raider -> practice_loot as active writer")
    fbar.frame.Show = orig_show
    eq(show_calls, 0, "switching directly between non-live modes never flashes Flight Timer bar")
    assert(not fbar:is_shown(), "Flight Timer bar stays hidden across non-live mode switches")
    assert(app.flight_poll_active == false, "flight poll stays stopped across non-live mode switches")
    eq(#timers, count_before_switches, "no wasted flight poll timer scheduled across non-live mode switches")

    leave_raid()
    eq(app.run_mode, "live")
    assert(fbar:is_shown(), "automatic exit after non-live switch chain restores Flight Timer bar")
    assert(app.flight_poll_active == true, "automatic exit after non-live switch chain restarts flight poll")
    on_taxi = false
    timers[#timers].fn()
    assert(app.active_flight == nil)
end)

check("Visual Polish: Carved Stone boxed close/header buttons and zero middots across News, Bank, Market, and Profile Character at 1.07x TTF", function()
    local function boot_ttf107()
        local names = {"Oak", "Alder", "Blair", "Birch"}
        local classes = {"WARLOCK", "WARRIOR", "PRIEST", "MAGE"}
        return boot(true, nil, function(a)
            a.GetGuildRosterInfo = function(i)
                return names[i], "Guild", ({1, 2, 0, 2})[i], 60, nil, nil, nil, nil, i ~= 3, nil, classes[i]
            end
            local orig_create = a.CreateFrame
            a.CreateFrame = function(...)
                local fr = orig_create(...)
                local orig_fs = fr.CreateFontString
                if orig_fs then
                    fr.CreateFontString = function(self, ...)
                        local fs = orig_fs(self, ...)
                        fs.wrap = false
                        fs.justify_v = "MIDDLE"
                        function fs:SetWordWrap(v) self.wrap = v == true end
                        function fs:SetJustifyV(v) self.justify_v = v end
                        local function plain(v)
                            return tostring(v or ""):gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "")
                        end
                        local function font_face(f)
                            local bold = (f.weight and f.weight >= 600)
                                or (f.font_path and f.font_path:find("Bold"))
                                or f.font_flags == "THICKOUTLINE"
                            return bold and "QuartermasterSans-SemiBold.ttf" or "QuartermasterSans-Regular.ttf"
                        end
                        local function width107(f, str)
                            return measure_ttf_width(font_face(f), str, f.font_size or 12) * 1.07
                        end
                        function fs:GetUnboundedStringWidth()
                            return width107(self, plain(self.text))
                        end
                        function fs:GetStringWidth()
                            local uw = self:GetUnboundedStringWidth()
                            return (self.w and self.w < uw) and self.w or uw
                        end
                        function fs:GetStringHeight()
                            local sz = self.font_size or 12
                            local line_h = sz >= 16 and 20 or (sz <= 11 and 14 or 16)
                            local p = plain(self.text)
                            if p == "" then return 0 end
                            if not self.wrap or not self.w or self.w <= 0 then return line_h end
                            local space_w = width107(self, " ")
                            local lines, used = 1, 0
                            for word in p:gmatch("%S+") do
                                local ww = width107(self, word)
                                if used > 0 and used + space_w + ww > self.w then
                                    lines = lines + 1
                                    used = ww
                                else
                                    used = used > 0 and (used + space_w + ww) or ww
                                end
                                while used > self.w do
                                    lines = lines + 1
                                    used = used - self.w
                                end
                            end
                            return lines * line_h
                        end
                        return fs
                    end
                end
                return fr
            end
        end)
    end

    local h, api, s = boot_ttf107()
    local app = h.ns.app
    local UI = h.ns.UI
    local C, T = UI.kit.tokens.color, UI.kit.tokens
    local MIDDOT = "\194\183"

    local function srgb(x) return x <= 0.03928 and x / 12.92 or ((x + 0.055) / 1.055) ^ 2.4 end
    local function lum(c) return 0.2126 * srgb(c[1]) + 0.7152 * srgb(c[2]) + 0.0722 * srgb(c[3]) end
    local function cr(a, b)
        local l1, l2 = lum(a), lum(b)
        if l1 < l2 then l1, l2 = l2, l1 end
        return (l1 + 0.05) / (l2 + 0.05)
    end
    local function assert_no_middot(root, label)
        local function visit(fr)
            for _, fs in ipairs(fr.fonts or {}) do
                if fs:IsShown() and type(fs.text) == "string" and fs.text ~= "" then
                    assert(not fs.text:find(MIDDOT, 1, true), label .. " contains middot: " .. fs.text)
                end
            end
            for _, ch in ipairs(api.frames) do
                if ch.parent == fr and ch:IsShown() then visit(ch) end
            end
        end
        visit(root)
    end
    local function count_edges(btn, c)
        local n = 0
        for _, tex in ipairs(btn.textures or {}) do
            if tex.layer == "BORDER" and tex.color and tex.color[1] == c[1] and tex.color[2] == c[2] and tex.color[3] == c[3] and (tex.color[4] or 1) == 1 then
                n = n + 1
            end
        end
        return n
    end

    -- 1. Upgrade 1: Hub close_btn, header_cfg_btn, WoW News reader close_btn, Strategy header buttons, and contrast ratios.
    local function blend_rgb(fg, bg, a)
        return {fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), fg[3] * a + bg[3] * (1 - a)}
    end
    local control_hover = blend_rgb(C.white, C.control, T.alpha.hover)
    assert(cr(C.mut, C.control) >= 7.0, "rest icon C.mut on C.control meets AAA")
    local hover_ctrl_cr = cr(C.ink, control_hover)
    assert(hover_ctrl_cr >= 10.6 and hover_ctrl_cr < 10.7,
        string.format("hover icon C.ink on C.control + 6%% C.white hover wash meets AAA (~10.65:1), got %.2f", hover_ctrl_cr))
    assert(cr(C.controlEdge, C.base) >= 3.0, "C.controlEdge border on C.base >= 3:1 UI contrast")
    assert(cr(C.brand, C.sel) >= 3.0, "Your class chip C.brand border on C.sel >= 3:1 UI contrast")
    assert(cr(C.selInk, C.sel) >= 7.0, "Your class chip C.selInk text on C.sel meets AAA")
    assert(cr(C.mut, C.panel) >= 7.0, "News date C.mut on C.panel meets AAA")
    assert(cr(C.mut, C.sel) >= 7.0, "News date C.mut on C.sel meets AAA")

    app.open_route("overview")
    local v = app.view
    assert(v.close_btn and v.close_btn.bg and v.close_btn.border and v.close_btn.glyph.icon, "hub close_btn is boxed with Media\\close icon")
    eq(v.close_btn.glyph.icon.texture, "Interface\\AddOns\\TigerQuartermaster\\Media\\close")
    eq(v.close_btn.glyph.icon.w, 12); eq(v.close_btn.glyph.icon.h, 12)
    eq(count_edges(v.close_btn.button, C.controlEdge), 4, "hub close_btn has 4 C.controlEdge edges")
    assert(v.header_cfg_btn and v.header_cfg_btn.bg and v.header_cfg_btn.border and v.header_cfg_btn.icon, "hub header_cfg_btn is boxed with settings icon")
    eq(v.header_cfg_btn.button.width, 24); eq(v.header_cfg_btn.button.height, 24)
    eq(v.header_cfg_btn.button.point[4], -42); eq(v.header_cfg_btn.button.point[5], -UI.PAGE.HEAD_ACTION_Y)
    eq(v.header_cfg_btn.icon.w, 14); eq(v.header_cfg_btn.icon.h, 14)
    eq(count_edges(v.header_cfg_btn.button, C.controlEdge), 4, "hub header_cfg_btn has 4 C.controlEdge edges")
    eq(v.end_raid_btn.button.point[2], v.header_cfg_btn.button, "end_raid_btn stays anchored to header_cfg_btn")
    eq(v.end_raid_btn.button.point[4], -8, "end_raid_btn keeps 8u gap from header_cfg_btn")

    local sv = app.strategy_view
    sv.frame:Show()
    sv.frame.mouse_over = true
    sv:update_controls()
    for _, ctrl in ipairs({sv.lock_btn, sv.close, sv.gear}) do
        assert(ctrl and ctrl.bg and ctrl.border, "Strategy header button is boxed")
        eq(ctrl.button.width, 20); eq(ctrl.button.height, 20)
        eq(count_edges(ctrl.button, C.controlEdge), 4, "Strategy header button has 4 C.controlEdge edges")
    end
    eq(sv.close.glyph.icon.texture, "Interface\\AddOns\\TigerQuartermaster\\Media\\close")
    eq(sv.close.glyph.icon.w, 10); eq(sv.close.glyph.icon.h, 10)
    sv.frame:Hide()

    -- 2. Upgrade 2 — News list (unread Your class + dated, unread Your class undated, read dated, read undated) + Reader header.
    local long_mine_title = "Warlock Shadow Bolt scaling, Soul Fire threat tuning, and Affliction Curse of Agony raid damage updates"
    api.TigerQuartermasterNewsData = {news = {
        {
            id = "np-1",
            title = long_mine_title,
            summary = "Warlock raid damage and threat updates across Molten Core and Onyxia.",
            content = "Warlock changes apply this reset.",
            published_at = "2026-12-29T18:30:00Z",
            classes = {"warlock", "mage"},
        },
        {
            id = "np-2",
            title = "Undated Warlock pet resistance hotfix for raid encounters",
            summary = "Imp and Felhunter survival tuning without a publish date.",
            content = "Pet resistances increased.",
            classes = {"warlock"},
        },
        {
            id = "np-3",
            title = "All-class world buff chronoboon and server maintenance schedule",
            summary = "Applies to every class in the raid roster.",
            content = "Chronoboon cooldown reduced.",
            published_at = "2026-12-28T10:00:00Z",
            classes = {"warrior", "paladin", "hunter", "rogue", "priest", "shaman", "mage", "warlock", "druid"},
        },
        {
            id = "np-4",
            title = "Previously read general raid scheduling note",
            summary = "Already read dated post.",
            content = "Read body.",
            published_at = "2026-12-20T09:00:00Z",
            classes = {"warrior"},
        },
        {
            id = "np-5",
            title = "Previously read undated archive note",
            summary = "Already read undated post.",
            content = "Archive body.",
            classes = {},
        },
    }}
    s.db.news_read = {["np-4"] = true, ["np-5"] = true}
    s.news_selected_id = nil
    s.news_read_open = nil
    open_folded(h, "News")

    -- Verify collapsed Read (2) toggle, then expand it so all 5 cards (3 unread + 2 read) render.
    assert_no_middot(s.desk.frame, "News list collapsed")
    local read_toggle
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.kind == "news_read_toggle" then
            read_toggle = sl; break
        end
    end
    assert(read_toggle and read_toggle.card_btn, "collapsed Read (2) toggle shown below unread cards")
    read_toggle.card_btn.scripts.OnClick(read_toggle.card_btn)

    -- Verify zero frame allocation across re-renders with pooled class_chip.
    local frames_before = #api.frames
    s.desk.render()
    eq(#api.frames, frames_before, "News Your class chip is pooled with zero per-render frame allocations")

    assert_no_middot(s.desk.frame, "News list")
    assert(not page(s, "News"):find(MIDDOT, 1, true), "News plain page text has zero middots")

    -- Verify 1.07x shipped TTF layout & collision freedom on EVERY News card (unread, Your class, dated/undated read).
    local chip_w107 = measure_ttf_width("QuartermasterSans-SemiBold.ttf", "Your class", T.type.smallBold.size) * 1.07
    local date_w107 = measure_ttf_width("QuartermasterSans-Regular.ttf", "Dec 29", T.type.small.size) * 1.07
    local checked_titles = {}
    local function inspect_visible_cards()
        assert_no_middot(s.desk.frame, "News list")
        for _, sl in ipairs(s.desk.slots) do
            if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.kind == "news_card" then
                local m = sl.row.meta
                checked_titles[m.headline or sl.row.title] = true
                local title_right = sl.title.point[4] + sl.title.w
                if m.mine then
                    assert(sl.class_chip and sl.class_chip.frame:IsShown(), "Your class card shows framed class_chip")
                    eq(sl.class_chip.label.text, "Your class")
                    assert(chip_w107 <= sl.class_chip.label.w, string.format("Your class 1.07x width %.2f fits chip label %.2f", chip_w107, sl.class_chip.label.w))
                    local chip_left = sl.class_chip.frame.point[4]
                    local chip_right = chip_left + sl.class_chip.frame.width
                    assert(title_right <= chip_left - 8, string.format("News headline right (%d) clears Your class chip (%d) by >= 8u", title_right, chip_left))
                    if m.date and m.date ~= "" then
                        assert(sl.tag:IsShown() and sl.tag.text == m.date, "dated Your class card shows clean date tag")
                        assert(date_w107 <= sl.tag.w, "date fits tag width at 1.07x TTF")
                        assert(chip_right <= sl.tag.point[4] - 8, string.format("Your class chip right (%d) clears date (%d) by >= 8u", chip_right, sl.tag.point[4]))
                    else
                        assert(not sl.tag:IsShown(), "undated Your class card hides date tag")
                    end
                else
                    assert(not (sl.class_chip and sl.class_chip.frame:IsShown()), "non-mine card hides class_chip")
                    if m.date and m.date ~= "" then
                        assert(sl.tag:IsShown() and sl.tag.text == m.date, "dated card shows clean date only")
                        eq(sl.tag.color[1], C.mut[1], "date tag uses C.mut")
                        assert(title_right <= sl.tag.point[4] - 8, "headline clears date tag by >= 8u")
                    else
                        assert(not sl.tag:IsShown(), "undated card hides tag")
                    end
                end
            end
        end
    end
    inspect_visible_cards()
    for _ = 1, 5 do
        s.desk.frame.scripts.OnMouseWheel(s.desk.frame, -1)
        inspect_visible_cards()
    end
    local checked_count = 0
    for _ in pairs(checked_titles) do checked_count = checked_count + 1 end
    eq(checked_count, 5, "checked all 5 unread, Your class, and dated/undated read News cards")

    -- Check standalone WoW News reader close button + reader header for both 2-class and all-9-class articles.
    s.news_selected_id = "np-1"
    s.desk.render()
    assert_no_middot(s.desk.frame, "News reader (np-1)")
    local head1 = s.desk.slots[2]
    eq(head1.body.text, "Dec 29")
    eq(head1.tag.text, "Your class: Warlock, Mage")
    assert(head1.body.point[4] + head1.body.w <= head1.tag.point[4] - 12, "news_head date clears right tag by >= 12u")

    s.news_selected_id = "np-3"
    s.desk.render()
    assert_no_middot(s.desk.frame, "News reader (all 9 classes)")
    local head3 = s.desk.slots[2]
    eq(head3.body.text, "Dec 28")
    assert(head3.tag:IsShown() and head3.tag.text:find("Your class: Warrior", 1, true), "all-9-class reader header shows right class list")
    assert(head3.body.point[4] + head3.body.w <= head3.tag.point[4] - 12, "all-9-class news_head date clears wrapped right tag by >= 12u")

    app.open_flight_news_reader()
    local freader = assert(app.flight_news_reader)
    assert(freader.close_btn and freader.close_btn.bg and freader.close_btn.border, "WoW News reader close_btn is boxed")
    eq(freader.close_btn.button.width, 20); eq(freader.close_btn.button.height, 20)
    eq(freader.close_btn.glyph.icon.texture, "Interface\\AddOns\\TigerQuartermaster\\Media\\close")
    eq(freader.close_btn.glyph.icon.w, 10); eq(freader.close_btn.glyph.icon.h, 10)
    assert_no_middot(freader.frame, "Standalone WoW News reader")
    freader:hide()
    s.news_selected_id = nil

    -- 3. Upgrade 2 — Market (consumables + worst-case Craft (save ...) at 1.07x TTF + Disenchant).
    local tip_lines = {}
    api.GameTooltip = {
        SetOwner = function(t, o) t.owner = o; tip_lines = {} end,
        SetHyperlink = function() end,
        SetText = function(_, txt) tip_lines[#tip_lines + 1] = {left = txt} end,
        ClearLines = function() tip_lines = {} end,
        AddLine = function(_, l) tip_lines[#tip_lines + 1] = {left = l} end,
        AddDoubleLine = function(_, l, r) tip_lines[#tip_lines + 1] = {left = l, right = r} end,
        Show = function() end,
        Hide = function() end,
        GetOwner = function(t) return t.owner end,
        IsShown = function() return true end,
    }
    h.ns.Strategy.load({
        schema = 1, revision = "mkt-nomiddot",
        nights = {{key = "wed", label = "Wednesday"}}, my_nights = {"wed"},
        strategies = {{
            id = 1, night = "wed", boss = "Ragnaros", boss_key = "ragnaros",
            phases = {{name = "Pull", lines = {"Spread"}}},
            pull_check = {consumables = {"Flask of Supreme Power"}, consumable_ids = {{name = "Flask of Supreme Power", item_id = 13512}}},
        }},
    })
    api.GetItemInfo = function(id)
        if id == 13512 then return "Flask of Supreme Power", "|Hitem:13512|h[Flask of Supreme Power]|h", 3, 60, 60, "Consumable", "Flask", 1, "", 134821 end
        if id == 13444 then return "Major Mana Potion", "|Hitem:13444|h[Major Mana Potion]|h", 1, 60, 60, "Consumable", "Potion", 5, "", 134851 end
        return "Item #" .. tostring(id), nil, 1, 60, 60, "Consumable", "", 1, "", 134400
    end
    api.TigerQuartermasterMarketData = {
        items = {
            {item_id = 13512, item_name = "Flask of Supreme Power", buyout = 1999900, craft_cost = 1000000, savesByCrafting = 999900, trend_pct = 12},
            {item_id = 13444, item_name = "Major Mana Potion", buyout = 1000000000, craft_cost = 10000, savesByCrafting = 999990000, trend_pct = -3},
        },
        disenchant = {{quality = "Rare", itemLevels = "41-42", armor = 12000, weapon = 25000}},
    }
    s.market_mode = "all"
    open_folded(h, "Market")
    assert_no_middot(s.desk.frame, "Market All")
    assert(not page(s, "Market"):find(MIDDOT, 1, true), "Market plain text has zero middots")
    local worst_verdict = "Craft (save 99g 99s)"
    local worst_w107 = measure_ttf_width("QuartermasterSans-SemiBold.ttf", worst_verdict, T.type.body.size) * 1.07
    assert(worst_w107 <= 112, string.format("worst-case '%s' 1.07x width %.2f fits PRICE_W[7]=112", worst_verdict, worst_w107))
    eq(s.desk.slots[3].cols[7].text, worst_verdict)
    eq(s.desk.slots[4].cols[7].text, "Craft (save 99999g)")
    eq(s.desk.slots[5].cols[1].text, "Disenchant average value")
    eq(s.desk.slots[6].cols[1].text, "Rare, item level 41-42")
    s.market_mode = nil

    -- 4. Upgrade 2 — Bank rows, tooltips, named guild bank, and receipt notice.
    local bid = h.ns.Courier.binding(s.db)
    s.db.guild_bank = {binding_id = bid, queue = {{id = "gb-9", op = "stock"}}, last_result = "accepted"}
    api.TigerQuartermasterGuildBankData = {banks = {
        {character = "Guild Bank", reagents = {{item_id = 13512, count = 4}}},
        {character = "Vaultmule", reagents = {{item_id = 13512, count = 6}}},
    }}
    s.db.local_inventory = {Oak = {bags = {[13512] = 2}, bank = {[13512] = 5}}}
    s.bank_source, s.bank_query = nil, nil
    open_folded(h, "Bank")
    assert_no_middot(s.desk.frame, "Bank")
    assert(not page(s, "Bank"):find(MIDDOT, 1, true), "Bank plain text has zero middots")
    local found_receipt, found_holding_tip = false, false
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row then
            if sl.row.meta and sl.row.meta.kind == "notice" and (sl.body.text or ""):find("Last reply: accepted", 1, true) then
                found_receipt = true
            end
            if sl.row.meta and sl.row.meta.kind == "table_row" and sl.row.meta.item_id == 13512 then
                sl.frame.scripts.OnEnter(sl.frame)
                for _, tl in ipairs(tip_lines) do
                    if tl.left then assert(not tl.left:find(MIDDOT, 1, true), "Bank tooltip contains middot: " .. tl.left) end
                    if tl.left == "Guild bank (Vaultmule)" or tl.left == "Oak (Bags)" or tl.left == "Oak (Bank)" then
                        found_holding_tip = true
                    end
                end
            end
        end
    end
    assert(found_receipt, "Bank receipt renders Last reply: accepted without middot")
    assert(found_holding_tip, "Bank tooltip renders Guild bank (Vaultmule) and Oak (Bags)/(Bank) without middot")
    s.db.guild_bank = nil

    -- 5. Upgrade 2 — Profile -> Character (normal hero, locked mismatch, bench minutes, missing enchants).
    s.ledger.you_profile = {
        character = "Oak", character_id = 42, version = "v2",
        spec = "affliction", active_spec = "demonology", differs_from_me = false,
        missing_enchants = {{slot = 5, item_id = 13512}},
    }
    s.ledger.my_attendance = {
        credited_count = 5, required_count = 6,
        raids = {{title = "Molten Core", status = "benched", bench_minutes = 65}},
    }
    open_folded(h, "Passport")
    assert_no_middot(s.desk.frame, "Profile Character normal")
    assert(not page(s, "Passport"):find(MIDDOT, 1, true), "Profile Character plain text has zero middots")
    eq(s.desk.slots[1].body.text, "Oak (Demonology)")
    contains(page(s, "Passport"), "Molten Core: Benched, bench 65 min; missing enchants:")

    s.ledger.you_profile.differs_from_me = true
    assert(h.ns.Calendar.load({schema = 1, revision = "r-lock", seq = 3, generated_at = api.time(), events = {{
        id = "1000000000000199", version = 1, kind = "raid", title = "MC", status = "published",
        starts_at = api.time() + 600, ends_at = api.time() + 7200, day = "2026-12-30", capacity = 40,
        options = {{id = "dps", label = "DPS", allowed = true, confirmed_count = 10, waiting_count = 0, capacity = 25, confirmed = {}, waiting = {}}},
    }}, viewer = {can_create = {"raid"}}}))
    s.desk.render()
    assert_no_middot(s.desk.frame, "Profile Character locked mismatch")
    assert(not page(s, "Passport"):find(MIDDOT, 1, true), "Profile Character locked plain text has zero middots")
    eq(s.desk.slots[1].row.title, "Spec locked: Demonology")
end)

check("Fix 1: Media/close.tga and Media/land.tga have pure-white RGB pixels and close controls hit exact WCAG contrast", function()
    local tga_header = string.char(0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 32, 0, 32, 0, 32, 40)
    local function read_tga(name)
        local path = "addon/TigerQuartermaster/Media/" .. name
        local f = assert(io.open(path, "rb"), "missing icon file: " .. path)
        local data = f:read("*a")
        f:close()
        eq(#data, 4114, name .. " size must be 4114 bytes")
        eq(data:sub(1, 18), tga_header, name .. " must have 32x32 uncompressed BGRA TGA header")
        return data
    end

    local close_data = read_tga("close.tga")
    local land_data = read_tga("land.tga")
    local fix_data = read_tga("fix.tga")

    local close_vis, land_vis = 0, 0
    for i = 19, #close_data, 4 do
        local cb, cg, cr_px, ca = close_data:byte(i, i + 3)
        local fb, fg, fr_px, fa = fix_data:byte(i, i + 3)
        eq(ca, fa, "close.tga copies exact alpha channel of fix.tga at byte " .. i)
        if ca > 0 then
            close_vis = close_vis + 1
            eq(cr_px, 255, "close.tga visible pixel R must be 255")
            eq(cg, 255, "close.tga visible pixel G must be 255")
            eq(cb, 255, "close.tga visible pixel B must be 255")
        else
            eq(cr_px, 0, "close.tga transparent pixel R must be 0")
            eq(cg, 0, "close.tga transparent pixel G must be 0")
            eq(cb, 0, "close.tga transparent pixel B must be 0")
        end
        if fa > 0 then
            -- fix.tga must stay untouched with its coral-red raid warning tint.
            eq(fr_px, 255, "fix.tga visible pixel R stays 255")
            eq(fg, 150, "fix.tga visible pixel G stays 150")
            eq(fb, 135, "fix.tga visible pixel B stays 135")
        end
        local lb, lg, lr_px, la = land_data:byte(i, i + 3)
        if la > 0 then
            land_vis = land_vis + 1
            eq(lr_px, 255, "land.tga visible pixel R must be 255")
            eq(lg, 255, "land.tga visible pixel G must be 255")
            eq(lb, 255, "land.tga visible pixel B must be 255")
        end
    end
    assert(close_vis > 0 and land_vis > 0, "both close.tga and land.tga have visible pixels")

    local UI = h.ns.UI
    local C, T = UI.kit.tokens.color, UI.kit.tokens
    local function srgb(x) return x <= 0.03928 and x / 12.92 or ((x + 0.055) / 1.055) ^ 2.4 end
    local function lum(c) return 0.2126 * srgb(c[1]) + 0.7152 * srgb(c[2]) + 0.0722 * srgb(c[3]) end
    local function contrast(a, b)
        local l1, l2 = lum(a), lum(b)
        if l1 < l2 then l1, l2 = l2, l1 end
        return (l1 + 0.05) / (l2 + 0.05)
    end
    local function blend_rgb(fg, bg, a)
        return {fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), fg[3] * a + bg[3] * (1 - a)}
    end
    local close_btn = UI.kit.make_close_button(api, api.UIParent, 24, function() end, "Close")
    eq(close_btn.glyph.icon.texture, "Interface\\AddOns\\TigerQuartermaster\\Media\\close")
    local rest_rgb = {C.mut[1], C.mut[2], C.mut[3]}
    assert(contrast(rest_rgb, C.control) >= 7.6, "pure-white close.tga with C.mut achieves >= 7.6:1 rest contrast")
    close_btn.button.scripts.OnEnter(close_btn.button)
    local hover_wash = assert(close_btn.hover and close_btn.hover.color, "close_btn OnEnter applies 6% C.white hover wash")
    eq(hover_wash[1], C.white[1]); eq(hover_wash[2], C.white[2]); eq(hover_wash[3], C.white[3]); eq(hover_wash[4], T.alpha.hover)
    local hover_rgb = assert(close_btn.glyph.icon.vertex, "close_btn OnEnter tints icon with C.ink")
    local hover_bg = blend_rgb(hover_wash, close_btn.bg.color, hover_wash[4])
    local hover_cr = contrast(hover_rgb, hover_bg)
    assert(hover_cr >= 10.6 and hover_cr < 10.7,
        string.format("pure-white close.tga with C.ink over C.control + 6%% C.white hover wash achieves ~10.65:1 (WCAG AAA >= 7.0:1), got %.2f", hover_cr))
    close_btn.button.scripts.OnLeave(close_btn.button)
end)

check("Fix 3: active_flight persists across mid-flight /reload, handles uptime reset, isolates characters/expiry, and clears on landing", function()
    local function boot_flight_session(opts)
        local now_up = opts.now_up or 8000
        local now_epoch = opts.now_epoch or (start + 500)
        local on_taxi = opts.on_taxi == true
        local timers, hooked = {}, {}
        local slots = {
            [1] = {name = "Undercity, Tirisfal", kind = "CURRENT"},
            [2] = {name = "Hammerfall, Arathi", kind = "REACHABLE"},
        }
        local hh, aapi, ss = boot(opts.officer ~= false, opts.saved, function(a)
            a.GetTime = function() return now_up end
            a.time = function() return now_epoch end
            a.UnitOnTaxi = function() return on_taxi end
            a.UnitFactionGroup = function() return "Horde" end
            a.C_Timer = {After = function(delay, fn) timers[#timers + 1] = {delay = delay, fn = fn} end}
            a.NumTaxiNodes = function() return #slots end
            a.TaxiNodeGetType = function(i) return slots[i] and slots[i].kind or nil end
            a.TaxiNodeName = function(i) return slots[i] and slots[i].name or nil end
            a.C_Traits = {
                GetConfigIDBySystemID = function() return 42 end,
                GetNodeInfo = function(cid, nid) return (cid == 42 and nid == 110300) and {activeRank = 1} or nil end,
            }
            a.TakeTaxiNode = function(slot) if hooked.TakeTaxiNode then hooked.TakeTaxiNode(slot) end end
            a.TaxiRequestEarlyLanding = function() if hooked.TaxiRequestEarlyLanding then hooked.TaxiRequestEarlyLanding() end end
            a.hooksecurefunc = function(fn_name, cb) hooked[fn_name] = cb end
            a.TigerQuartermasterNewsData = {news = {}}
        end)
        local ctl = {
            set_time = function(up, ep) now_up, now_epoch = up, ep end,
            set_taxi = function(v) on_taxi = v end,
            timers = timers,
        }
        return hh, aapi, ss, ctl
    end

    -- 1. Mid-flight /reload restores exact origin > dest, remaining countdown, progress bar + mount badge, and Stopping... state.
    local h1, api1, s1, c1 = boot_flight_session({now_up = 8000, now_epoch = start + 500, on_taxi = false})
    h1:fire("TAXIMAP_OPENED")
    api1.TakeTaxiNode(2)
    c1.set_time(8001, start + 501)
    c1.set_taxi(true)
    h1:fire("PLAYER_CONTROL_LOST")
    assert(s1.db.active_flight ~= nil, "boarding persists db.active_flight")
    eq(s1.db.active_flight.origin, "Undercity, Tirisfal")
    eq(s1.db.active_flight.dest, "Hammerfall, Arathi")
    eq(s1.db.active_flight.started_at, 8001)
    eq(s1.db.active_flight.started_epoch, start + 501)
    local expected_dur = s1.db.active_flight.duration
    assert(type(expected_dur) == "number" and expected_dur > 0, "seeded duration persisted")

    -- Click Land early before /reload.
    h1.ns.app.flight_timer_bar.land_btn.button.scripts.OnClick(h1.ns.app.flight_timer_bar.land_btn.button)
    eq(s1.db.active_flight.early_landing, true, "early_landing persisted to db.active_flight")

    -- Simulate /reload: PLAYER_LOGOUT followed by fresh session boot 45s later in same OS session.
    h1:fire("PLAYER_LOGOUT")
    assert(api1.TigerQuartermasterDB.active_flight ~= nil, "PLAYER_LOGOUT retains db.active_flight for /reload")

    local h2, _, s2, c2 = boot_flight_session({
        saved = api1.TigerQuartermasterDB,
        now_up = 8046,
        now_epoch = start + 546,
        on_taxi = true,
    })
    h2:fire("PLAYER_ENTERING_WORLD")
    local af2 = assert(h2.ns.app.active_flight, "mid-flight /reload restores app.active_flight")
    eq(af2.origin, "Undercity, Tirisfal")
    eq(af2.dest, "Hammerfall, Arathi")
    eq(af2.started_at, 8001)
    eq(af2.duration, expected_dur)
    eq(af2.unknown_start, false)
    eq(af2.early_landing, true)
    local fbar2 = assert(h2.ns.app.flight_timer_bar, "Flight Timer bar shown after mid-flight /reload")
    assert(fbar2:is_shown(), "Flight Timer bar visible after mid-flight /reload")
    eq(fbar2.origin_fs.text, "Undercity")
    eq(fbar2.dest_fs.text, "Hammerfall")
    local rem2 = expected_dur - 45
    eq(fbar2.timer_fs.text, string.format("%d:%02d", math.floor(rem2 / 60), rem2 % 60), "countdown resumes from exact remaining time")
    assert(fbar2.badge:IsShown(), "mount badge restored on mid-flight /reload")
    assert(fbar2.bar and fbar2.bar.ratio and math.abs(fbar2.bar.ratio - (45 / expected_dur)) < 0.01, "progress bar ratio restored")
    eq(fbar2.land_btn._stopping, true, "Stopping... state restored after /reload")

    -- Landing clears db.active_flight (and early_landing skips learning duration).
    c2.set_time(8120, start + 620)
    c2.set_taxi(false)
    h2:fire("PLAYER_CONTROL_GAINED")
    eq(h2.ns.app.active_flight, nil, "landing clears app.active_flight")
    eq(s2.db.active_flight, nil, "landing clears db.active_flight")

    -- 2. Same-session /reload without early landing still learns true duration on landing.
    local h3, api3, s3, c3 = boot_flight_session({now_up = 9000, now_epoch = start + 1000, on_taxi = false})
    h3:fire("TAXIMAP_OPENED")
    api3.TakeTaxiNode(2)
    c3.set_time(9001, start + 1001)
    c3.set_taxi(true)
    h3:fire("PLAYER_CONTROL_LOST")
    h3:fire("PLAYER_LOGOUT")

    local h4, _, s4, c4 = boot_flight_session({
        saved = api3.TigerQuartermasterDB,
        now_up = 9041,
        now_epoch = start + 1041,
        on_taxi = true,
    })
    h4:fire("PLAYER_ENTERING_WORLD")
    eq(h4.ns.app.active_flight.unknown_start, false, "same-session /reload keeps unknown_start false")
    c4.set_time(9201, start + 1201)
    c4.set_taxi(false)
    h4:fire("PLAYER_CONTROL_GAINED")
    eq(s4.db.flight_base_times["Undercity, Tirisfal>Hammerfall, Arathi"], 240, "same-session /reload still learns exact base duration (200 * 1.2 = 240)")
    eq(s4.db.active_flight, nil, "landing after learned reload clears db.active_flight")

    -- 3. Relog with GetTime() reset restores route/countdown/bar/badge via epoch, sets unknown_start = true, and does NOT pollute flight_base_times.
    local h5, api5, _, c5 = boot_flight_session({now_up = 5000, now_epoch = start + 2000, on_taxi = false})
    h5:fire("TAXIMAP_OPENED")
    api5.TakeTaxiNode(2)
    c5.set_time(5001, start + 2001)
    c5.set_taxi(true)
    h5:fire("PLAYER_CONTROL_LOST")
    h5:fire("PLAYER_LOGOUT")

    local h6, _, s6, c6 = boot_flight_session({
        saved = api5.TigerQuartermasterDB,
        now_up = 12,
        now_epoch = start + 2051,
        on_taxi = true,
    })
    h6:fire("PLAYER_ENTERING_WORLD")
    local af6 = assert(h6.ns.app.active_flight, "relog with uptime reset restores active_flight")
    eq(af6.origin, "Undercity, Tirisfal")
    eq(af6.dest, "Hammerfall, Arathi")
    eq(af6.unknown_start, true, "uptime reset marks unknown_start true")
    local fbar6 = assert(h6.ns.app.flight_timer_bar)
    eq(fbar6.origin_fs.text, "Undercity")
    eq(fbar6.dest_fs.text, "Hammerfall")
    local rem6 = af6.duration - 50
    eq(fbar6.timer_fs.text, string.format("%d:%02d", math.floor(rem6 / 60), rem6 % 60), "uptime-reset countdown uses epoch_elapsed")
    assert(fbar6.badge:IsShown(), "uptime-reset still shows mount badge")
    c6.set_time(162, start + 2201)
    c6.set_taxi(false)
    h6:fire("PLAYER_CONTROL_GAINED")
    assert(not s6.db.flight_base_times or s6.db.flight_base_times["Undercity, Tirisfal>Hammerfall, Arathi"] == nil,
        "uptime-reset landing must not pollute flight_base_times")
    eq(s6.db.active_flight, nil, "uptime-reset landing clears db.active_flight")

    -- 4. Different character does NOT restore another character's route and clears db.active_flight.
    local h7, api7, _, c7 = boot_flight_session({officer = true, now_up = 6000, now_epoch = start + 3000, on_taxi = false})
    h7:fire("TAXIMAP_OPENED")
    api7.TakeTaxiNode(2)
    c7.set_time(6001, start + 3001)
    c7.set_taxi(true)
    h7:fire("PLAYER_CONTROL_LOST")
    h7:fire("PLAYER_LOGOUT")

    local h8, _, s8 = boot_flight_session({
        officer = false, -- Alder instead of Oak
        saved = api7.TigerQuartermasterDB,
        now_up = 6020,
        now_epoch = start + 3020,
        on_taxi = true,
    })
    h8:fire("PLAYER_ENTERING_WORLD")
    eq(h8.ns.app.active_flight.origin, nil, "different character does not restore Oak's origin")
    eq(h8.ns.app.active_flight.unknown_start, true)
    eq(h8.ns.app.flight_timer_bar.dest_fs.text, "On a flight path")
    eq(s8.db.active_flight, nil, "wrong-character fallback clears db.active_flight")

    -- 5. Expired saved flight does NOT restore route and clears db.active_flight.
    local h9, api9, _, c9 = boot_flight_session({now_up = 7000, now_epoch = start + 4000, on_taxi = false})
    h9:fire("TAXIMAP_OPENED")
    api9.TakeTaxiNode(2)
    c9.set_time(7001, start + 4001)
    c9.set_taxi(true)
    h9:fire("PLAYER_CONTROL_LOST")
    h9:fire("PLAYER_LOGOUT")

    local h10, _, s10 = boot_flight_session({
        saved = api9.TigerQuartermasterDB,
        now_up = 8500,
        now_epoch = start + 5500, -- 1499s > max_age (1200)
        on_taxi = true,
    })
    h10:fire("PLAYER_ENTERING_WORLD")
    eq(h10.ns.app.active_flight.origin, nil, "expired saved flight does not restore origin")
    eq(h10.ns.app.flight_timer_bar.dest_fs.text, "On a flight path")
    eq(s10.db.active_flight, nil, "expired saved flight clears db.active_flight")

    -- 6. Logging in on the ground with a leftover db.active_flight clears db.active_flight.
    local h11, api11, _, c11 = boot_flight_session({now_up = 7500, now_epoch = start + 6000, on_taxi = false})
    h11:fire("TAXIMAP_OPENED")
    api11.TakeTaxiNode(2)
    c11.set_time(7501, start + 6001)
    c11.set_taxi(true)
    h11:fire("PLAYER_CONTROL_LOST")
    h11:fire("PLAYER_LOGOUT")

    local h12, _, s12 = boot_flight_session({
        saved = api11.TigerQuartermasterDB,
        now_up = 7600,
        now_epoch = start + 6100,
        on_taxi = false,
    })
    h12:fire("PLAYER_ENTERING_WORLD")
    eq(h12.ns.app.active_flight, nil, "non-taxi login leaves app.active_flight nil")
    eq(s12.db.active_flight, nil, "non-taxi login clears stale db.active_flight")
end)

local function boot_r2_flight(opts)
    local now_up = opts.now_up or 8000
    local now_epoch = opts.now_epoch or (start + 500)
    local taxi_mode = opts.taxi_mode or (opts.on_taxi and "true" or "false")
    local timers, hooked = {}, {}
    local slots = {
        [1] = {name = "Undercity, Tirisfal", kind = "CURRENT"},
        [2] = {name = "Hammerfall, Arathi", kind = "REACHABLE"},
    }
    local hh, aapi, ss = boot(opts.officer ~= false, opts.saved, function(a)
        a.GetTime = function() return now_up end
        a.time = function() return now_epoch end
        a.UnitOnTaxi = function()
            if taxi_mode == "error" then error("UnitOnTaxi transient failure") end
            return taxi_mode == "true"
        end
        a.UnitFactionGroup = function() return "Horde" end
        a.C_Timer = {After = function(delay, fn) timers[#timers + 1] = {delay = delay, fn = fn} end}
        a.NumTaxiNodes = function() return #slots end
        a.TaxiNodeGetType = function(i) return slots[i] and slots[i].kind or nil end
        a.TaxiNodeName = function(i) return slots[i] and slots[i].name or nil end
        a.C_Traits = {
            GetConfigIDBySystemID = function() return 42 end,
            GetNodeInfo = function(cid, nid) return (cid == 42 and nid == 110300) and {activeRank = 1} or nil end,
        }
        a.TakeTaxiNode = function(slot) if hooked.TakeTaxiNode then hooked.TakeTaxiNode(slot) end end
        a.TaxiRequestEarlyLanding = function() if hooked.TaxiRequestEarlyLanding then hooked.TaxiRequestEarlyLanding() end end
        a.hooksecurefunc = function(fn_name, cb) hooked[fn_name] = cb end
        a.TigerQuartermasterNewsData = {news = opts.news or {}}
    end)
    local ctl = {
        set_time = function(up, ep) now_up, now_epoch = up, ep end,
        set_taxi = function(mode) taxi_mode = mode end,
        timers = timers,
    }
    return hh, aapi, ss, ctl
end

check("Astra Round 2 High #1: malformed active_flight route key or safety flags are rejected and never save learned duration", function()
    local nan = 0 / 0
    local bad_cases = {
        {label = "mismatched key", key = "Orgrimmar, Durotar>Crossroads, The Barrens"},
        {label = "unknown_start = 0/0", unknown_start = nan},
        {label = "early_landing = yes", early_landing = "yes"},
        {label = "check_failed = 1", check_failed = 1},
    }
    for _, tc in ipairs(bad_cases) do
        local h_seed, api_seed, _, c_seed = boot_r2_flight({now_up = 9000, now_epoch = start + 1000, taxi_mode = "false"})
        h_seed:fire("TAXIMAP_OPENED")
        api_seed.TakeTaxiNode(2)
        c_seed.set_time(9001, start + 1001)
        c_seed.set_taxi("true")
        h_seed:fire("PLAYER_CONTROL_LOST")
        h_seed:fire("PLAYER_LOGOUT")

        local saved = api_seed.TigerQuartermasterDB
        if tc.key ~= nil then saved.active_flight.key = tc.key end
        if tc.unknown_start ~= nil then saved.active_flight.unknown_start = tc.unknown_start end
        if tc.early_landing ~= nil then saved.active_flight.early_landing = tc.early_landing end
        if tc.check_failed ~= nil then saved.active_flight.check_failed = tc.check_failed end

        local h_bad, _, s_bad, c_bad = boot_r2_flight({
            saved = saved,
            now_up = 9041,
            now_epoch = start + 1041,
            taxi_mode = "true",
        })
        eq(s_bad.db.active_flight, nil, tc.label .. ": Store.init rejects malformed active_flight")
        h_bad:fire("PLAYER_ENTERING_WORLD")
        eq(h_bad.ns.app.active_flight.key, nil, tc.label .. ": reload does not restore malformed route key")
        eq(h_bad.ns.app.active_flight.unknown_start, true, tc.label .. ": reload falls back to unknown_start")
        c_bad.set_time(9201, start + 1201)
        c_bad.set_taxi("false")
        h_bad:fire("PLAYER_CONTROL_GAINED")
        assert(not s_bad.db.flight_base_times or next(s_bad.db.flight_base_times) == nil,
            tc.label .. ": malformed active_flight must never save learned duration")
    end
end)

local function deep_copy(value)
    if type(value) ~= "table" then return value end
    local out = {}
    for k, v in pairs(value) do out[k] = deep_copy(v) end
    return out
end

local function run_reset(hh, aapi)
    hh:command("reset")
    if hh.ns.app.reset_confirm then hh:command("reset confirm") end
    local cleared = false
    for _, msg in ipairs(aapi.messages or {}) do
        if type(msg) == "string" and msg:find("Local addon data cleared.", 1, true) then
            cleared = true
            break
        end
    end
    assert(cleared, "/qm reset must actually clear local addon data")
end

check("Astra Round 2 High #2: /qm reset clears in-memory flight state, stops poll, hides UI, and prevents re-persistence", function()
    local h_rst, api_rst, s_rst, c_rst = boot_r2_flight({
        now_up = 8000,
        now_epoch = start + 500,
        taxi_mode = "false",
        news = {{id = "n-rst", title = "Reset News", summary = "Summary.", content = "Body.", published_at = "2026-12-30T18:00:00Z"}},
    })
    h_rst:fire("TAXIMAP_OPENED")
    api_rst.TakeTaxiNode(2)
    c_rst.set_time(8001, start + 501)
    c_rst.set_taxi("true")
    h_rst:fire("PLAYER_CONTROL_LOST")
    assert(h_rst.ns.app.active_flight ~= nil and s_rst.db.active_flight ~= nil, "mid-flight state active before /qm reset")
    assert(h_rst.ns.app.flight_poll_active == true, "flight poll active before /qm reset")
    assert(h_rst.ns.app.flight_timer_bar:is_shown(), "flight timer bar shown before /qm reset")

    run_reset(h_rst, api_rst)
    eq(h_rst.ns.app.active_flight, nil, "/qm reset clears app.active_flight")
    eq(h_rst.ns.app.pending_flight, nil, "/qm reset clears app.pending_flight")
    eq(h_rst.ns.app.flight_prompted, false, "/qm reset clears app.flight_prompted")
    eq(h_rst.ns.app.flight_poll_active, false, "/qm reset stops flight poll")
    assert(not h_rst.ns.app.flight_timer_bar:is_shown(), "/qm reset hides flight_timer_bar")
    eq(h_rst.ns.app.live_state.db.active_flight, nil, "/qm reset clears db.active_flight")

    api_rst.TaxiRequestEarlyLanding()
    eq(h_rst.ns.app.live_state.db.active_flight, nil, "TaxiRequestEarlyLanding after /qm reset never re-persists deleted route")

    c_rst.set_taxi("error")
    h_rst.ns.app.on_flight_event(false)
    eq(h_rst.ns.app.live_state.db.active_flight, nil, "failed taxi check after /qm reset never re-persists deleted route")
    eq(h_rst.ns.app.active_flight, nil, "failed taxi check after /qm reset keeps app.active_flight nil")

    c_rst.set_taxi("true")
    h_rst:fire("PLAYER_CONTROL_LOST")
    eq(h_rst.ns.app.active_flight.origin, nil, "subsequent flight event after /qm reset never restores deleted origin")
    eq(h_rst.ns.app.active_flight.key, nil, "subsequent flight event after /qm reset never restores deleted key")
    eq(h_rst.ns.app.live_state.db.active_flight, nil, "subsequent flight event after /qm reset never re-persists deleted route")

    local h_rst_b, api_rst_b, s_rst_b, c_rst_b = boot_r2_flight({
        now_up = 8100,
        now_epoch = start + 600,
        taxi_mode = "false",
        news = {{id = "n-rst-b", title = "Banner Reset News", summary = "Summary.", content = "Body.", published_at = "2026-12-30T18:00:00Z"}},
    })
    s_rst_b.db.ui.flight_timer = false
    h_rst_b:fire("TAXIMAP_OPENED")
    api_rst_b.TakeTaxiNode(2)
    c_rst_b.set_time(8101, start + 601)
    c_rst_b.set_taxi("true")
    h_rst_b:fire("PLAYER_CONTROL_LOST")
    assert(h_rst_b.ns.app.flight_news_banner and h_rst_b.ns.app.flight_news_banner:is_shown(), "fallback banner shown before /qm reset")
    eq(h_rst_b.ns.app.flight_prompted, true, "flight_prompted true before /qm reset")
    run_reset(h_rst_b, api_rst_b)
    assert(not h_rst_b.ns.app.flight_news_banner:is_shown(), "/qm reset hides flight_news_banner")
    eq(h_rst_b.ns.app.flight_prompted, false, "/qm reset resets flight_prompted in banner mode")
end)

check("Astra Round 2 Medium #3: failed UnitOnTaxi on PLAYER_ENTERING_WORLD schedules bounded retry poll and restores saved flight on recovery", function()
    local h_m3_src, api_m3_src, _, c_m3_src = boot_r2_flight({now_up = 8000, now_epoch = start + 500, taxi_mode = "false"})
    h_m3_src:fire("TAXIMAP_OPENED")
    api_m3_src.TakeTaxiNode(2)
    c_m3_src.set_time(8001, start + 501)
    c_m3_src.set_taxi("true")
    h_m3_src:fire("PLAYER_CONTROL_LOST")
    h_m3_src:fire("PLAYER_LOGOUT")
    local saved_snapshot = deep_copy(api_m3_src.TigerQuartermasterDB)

    local h_m3, _, s_m3, c_m3 = boot_r2_flight({
        saved = deep_copy(saved_snapshot),
        now_up = 8046,
        now_epoch = start + 546,
        taxi_mode = "error",
    })
    local timers_before = #c_m3.timers
    h_m3:fire("PLAYER_ENTERING_WORLD")
    eq(h_m3.ns.app.active_flight, nil, "failed login taxi check waits for recovery")
    assert(s_m3.db.active_flight ~= nil, "failed login taxi check preserves db.active_flight")
    eq(h_m3.ns.app.flight_poll_active, true, "failed login taxi check schedules bounded retry poll")
    assert(#c_m3.timers > timers_before, "retry timer queued after failed login taxi check")

    c_m3.set_time(8046.5, start + 546)
    local t_mid = #c_m3.timers
    c_m3.timers[t_mid].fn()
    eq(h_m3.ns.app.active_flight, nil, "still waiting while UnitOnTaxi errors at +0.5s")
    eq(h_m3.ns.app.flight_poll_active, true, "retry poll remains active while UnitOnTaxi errors within 10s deadline")
    assert(#c_m3.timers > t_mid, "next retry timer scheduled at +0.5s")

    c_m3.set_time(8047.0, start + 547)
    c_m3.set_taxi("true")
    c_m3.timers[#c_m3.timers].fn()
    local af_m3 = assert(h_m3.ns.app.active_flight, "saved flight restores automatically once UnitOnTaxi recovers")
    eq(af_m3.origin, "Undercity, Tirisfal")
    eq(af_m3.dest, "Hammerfall, Arathi")
    eq(af_m3.started_at, 8001)
    assert(h_m3.ns.app.flight_timer_bar and h_m3.ns.app.flight_timer_bar:is_shown(), "Flight Timer bar shows automatically on recovery")
    eq(h_m3.ns.app.flight_poll_active, true, "landing poll continues after airborne recovery")

    local h_m3g, _, s_m3g, c_m3g = boot_r2_flight({
        saved = deep_copy(saved_snapshot),
        now_up = 8046,
        now_epoch = start + 546,
        taxi_mode = "error",
    })
    h_m3g:fire("PLAYER_ENTERING_WORLD")
    eq(h_m3g.ns.app.flight_poll_active, true, "grounded-recovery case starts retry poll")
    c_m3g.set_time(8047.0, start + 547)
    c_m3g.set_taxi("false")
    c_m3g.timers[#c_m3g.timers].fn()
    eq(h_m3g.ns.app.active_flight, nil, "grounded recovery leaves app.active_flight nil")
    eq(s_m3g.db.active_flight, nil, "grounded recovery clears db.active_flight")
    eq(h_m3g.ns.app.flight_poll_active, false, "grounded recovery stops retry poll immediately")

    local h_m3t, _, _, c_m3t = boot_r2_flight({
        saved = deep_copy(saved_snapshot),
        now_up = 8046,
        now_epoch = start + 546,
        taxi_mode = "error",
    })
    h_m3t:fire("PLAYER_ENTERING_WORLD")
    eq(h_m3t.ns.app.flight_poll_active, true, "timeout case starts retry poll")
    local t_up = 8046
    for _ = 1, 25 do
        if not h_m3t.ns.app.flight_poll_active then break end
        t_up = t_up + 0.5
        c_m3t.set_time(t_up, start + 546 + math.floor(t_up - 8046))
        c_m3t.timers[#c_m3t.timers].fn()
    end
    eq(h_m3t.ns.app.flight_poll_active, false, "retry poll stops after 10s deadline when UnitOnTaxi never recovers")
end)

check("Astra Round 2 Demo Purity: entering demo mode and PLAYER_LOGOUT leaves live_state.db.active_flight.check_failed unchanged", function()
    local h_demo, api_demo, s_demo, c_demo = boot_r2_flight({now_up = 8200, now_epoch = start + 700, taxi_mode = "false"})
    h_demo:fire("TAXIMAP_OPENED")
    api_demo.TakeTaxiNode(2)
    c_demo.set_time(8201, start + 701)
    c_demo.set_taxi("true")
    h_demo:fire("PLAYER_CONTROL_LOST")
    eq(s_demo.db.active_flight.check_failed, false, "live db.active_flight.check_failed starts false")

    h_demo:command("demo")
    eq(h_demo.ns.app.active_flight.check_failed, true, "demo mode marks in-memory active_flight.check_failed true")
    eq(s_demo.db.active_flight.check_failed, false, "entering demo mode must not mutate live_state.db.active_flight.check_failed")
    eq(api_demo.TigerQuartermasterDB.active_flight.check_failed, false, "entering demo mode must not mutate SavedVariables active_flight.check_failed")

    h_demo:fire("PLAYER_LOGOUT")
    eq(api_demo.TigerQuartermasterDB.active_flight.check_failed, false, "PLAYER_LOGOUT during demo leaves SavedVariables active_flight.check_failed unchanged")

    local h_demo2, api_demo2, s_demo2, c_demo2 = boot_r2_flight({now_up = 8300, now_epoch = start + 800, taxi_mode = "false"})
    h_demo2:fire("TAXIMAP_OPENED")
    api_demo2.TakeTaxiNode(2)
    c_demo2.set_time(8301, start + 801)
    c_demo2.set_taxi("true")
    h_demo2:fire("PLAYER_CONTROL_LOST")
    h_demo2:command("demo")
    c_demo2.set_time(8450, start + 950)
    c_demo2.set_taxi("false")
    h_demo2:command("demo off")
    assert(not s_demo2.db.flight_base_times or next(s_demo2.db.flight_base_times) == nil,
        "landing during demo still never saves demo-interrupted duration")
end)
assert(failed == 0, failed .. " companion regressions")
