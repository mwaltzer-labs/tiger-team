local _, ns = ...
local Client, Courier, Crafts = ns.ClientAdapter, ns.Courier, ns.Crafts
local Ops = {}
Ops.__index = Ops
Ops.MAX_WIN_RECEIPTS = 200
Ops.WIN_RECEIPT_TTL = 7 * 86400
Ops.MAX_LOCAL_INVENTORY = 16
Ops.LOCAL_INVENTORY_TTL = 30 * 86400
Ops.STANDBY_TTL = 7 * 86400
Ops.MAX_SHARE_LOCKS = 64
ns.GuildOps = Ops

local function receipt_winner(entry)
    return type(entry) == "table" and entry.winner or entry
end

local function prune_win_receipts(db, now, keep_slot, active_raid_id)
    local receipts = db and db.guild_win_receipts
    if type(receipts) ~= "table" then return end
    local active_prefix = active_raid_id ~= nil and (tostring(active_raid_id) .. "/") or nil
    local function protected_slot(k)
        if k == keep_slot then return true end
        return active_prefix ~= nil and type(k) == "string" and k:sub(1, #active_prefix) == active_prefix
    end
    local keys = {}
    for k, v in pairs(receipts) do
        local at = type(v) == "table" and tonumber(v.at) or nil
        if not protected_slot(k) and now and at and now - at > Ops.WIN_RECEIPT_TTL then
            receipts[k] = nil
        else
            keys[#keys + 1] = k
        end
    end
    if #keys <= Ops.MAX_WIN_RECEIPTS then return end
    table.sort(keys, function(a, b)
        local va, vb = receipts[a], receipts[b]
        local ta = type(va) == "table" and tonumber(va.at) or 0
        local tb = type(vb) == "table" and tonumber(vb.at) or 0
        if ta ~= tb then return ta < tb end
        return tostring(a) < tostring(b)
    end)
    local remaining = #keys
    for i = 1, #keys do
        if remaining <= Ops.MAX_WIN_RECEIPTS then break end
        local k = keys[i]
        if not protected_slot(k) then
            receipts[k] = nil
            remaining = remaining - 1
        end
    end
end

local function prune_local_inventory(db, now, keep_me, guild)
    local inv = db and db.local_inventory
    if type(inv) ~= "table" then return end
    local stamps = type(db.local_inventory_at) == "table" and db.local_inventory_at or nil
    local keys = {}
    for char, locs in pairs(inv) do
        local at = stamps and tonumber(stamps[char]) or nil
        local drop = type(locs) ~= "table"
            or (char ~= keep_me and now and at and now - at > Ops.LOCAL_INVENTORY_TTL)
            or (char ~= keep_me and guild and not guild[char])
        if drop then
            inv[char] = nil
            if stamps then stamps[char] = nil end
        else
            keys[#keys + 1] = char
        end
    end
    if #keys > Ops.MAX_LOCAL_INVENTORY then
        table.sort(keys, function(a, b)
            local ta = stamps and tonumber(stamps[a]) or 0
            local tb = stamps and tonumber(stamps[b]) or 0
            if ta ~= tb then return ta < tb end
            return tostring(a) < tostring(b)
        end)
        local remaining = #keys
        for i = 1, #keys do
            if remaining <= Ops.MAX_LOCAL_INVENTORY then break end
            local char = keys[i]
            if char ~= keep_me then
                inv[char] = nil
                if stamps then stamps[char] = nil end
                remaining = remaining - 1
            end
        end
    end
    if stamps then
        for char in pairs(stamps) do
            if inv[char] == nil then stamps[char] = nil end
        end
        if next(stamps) == nil then db.local_inventory_at = nil end
    end
end

function Ops.new(api, app, calendar, refresh)
    local db = app.live_state.db
    local self = setmetatable({api = api, app = app, db = db, refresh = refresh,
        courier = Courier.new(api, db, calendar, app.live_state.data), notices = {}, pending = {}, guild = {}}, Ops)
    local active_raid_id = (app.live_state.data and app.live_state.data.raid or {}).id
    prune_win_receipts(db, Client.now(api), nil, active_raid_id)
    self:index()
    Client.loot_tooltip(api, function(id)
        if self:live() then return self:lore(id) end
    end)
    return self
end

function Ops:live()
    return self.app.run_mode == "live" and self.app.state == self.app.live_state
        and self.db == self.app.state.db and not Client.qa_running() and Client.is_active(self.api)
end

local function guild_roster_ready(self)
    if not self:live() then
        self.last_officer = false
        return nil
    end
    if Client.reload_blocked(self.api) then return nil end
    local key, _, realm = Client.craft_player(self.api)
    local session = self.app.crafts
    local roster = session and session.key == key and session.roster
    if not ns.Store.is_confirmed_guild_roster(roster, key) or Client.guild_name(self.api) ~= roster.name then
        self.last_officer = false
        return nil
    end
    self.me, self.realm = Client.player_name(self.api), realm:gsub("%s+", "")
    if self.source ~= roster then
        self.source, self.guild = roster, {}
        for k, member in pairs(roster.members) do
            local name = Crafts.character_name(member.name)
            if Crafts.identity(name, realm) == k then self.guild[name] = member end
        end
        prune_local_inventory(self.db, Client.now(self.api), self.me, self.guild)
    end
    if not self.guild[self.me] then
        self.last_officer = false
        return nil
    end
    return roster
end

function Ops:roster()
    self.officer = false
    local roster = guild_roster_ready(self)
    if not roster then return false end
    local _, members, info = Client.read_roster(self.api)
    self.members, self.info = members, info
    self.officer = roster.officer == true or (info.self_rank == 2 and info.in_raid)
    self.last_officer = self.officer
    return true
end

function Ops:is_officer()
    if not self:live() then return false end
    if Client.reload_blocked(self.api) then return self.last_officer == true end
    local roster = guild_roster_ready(self)
    if not roster then
        self.officer = false
        return false
    end
    self.officer = roster.officer == true or Client.is_raid_leader(self.api)
    self.last_officer = self.officer
    return self.officer
end

function Ops:rail_marks(out, is_officer)
    out = out or {}
    out.loot, out.strategy, out.passport = 0, 0, false
    if not self:live() then return out end
    if is_officer == nil then is_officer = self:is_officer() end
    if is_officer then
        local open = 0
        local st = self.app and self.app.state
        for _, r in ipairs(st and st.night_awards or {}) do
            if r.winner and not (st.delivered_slots and st.delivered_slots[r.slot_key]) then open = open + 1 end
        end
        out.loot = open
    end
    local duties = (self.api.TigerQuartermasterStrategies or {}).duties
    if type(duties) == "table" then
        local open = 0
        for _, d in ipairs(duties) do if not d.marked_ready then open = open + 1 end end
        out.strategy = open
    end
    local p = self.ledger and self.ledger.you_profile
    local me = self.me or Client.player_name(self.api)
    out.passport = p ~= nil and me ~= "" and p.character == me and p.differs_from_me == true and p.active_spec ~= nil
    return out
end

function Ops:index()
    local raw = self.api.TigerQuartermasterLedgerData
    if type(raw) ~= "table" then raw = {} end
    self.ledger, self.drops, self.sources, self.mains = raw, {}, {}, {}
    for _, row in ipairs(raw.main_alt or {}) do
        if row.character and row.main then self.mains[row.character] = row.main end
    end
    for _, award in ipairs(type(raw.awards) == "table" and raw.awards or {}) do
        local id = type(award) == "table" and award.item_id
        if id then
            local row = self.drops[id] or {count = 0, at = -1}
            row.count = row.count + 1
            if (award.at or 0) > row.at then
                row.at, row.winner = award.at or 0, self.mains[award.winner] or award.winner
            end
            self.drops[id] = row
        end
    end
    for _, item in ipairs(raw.bis_lists or {}) do if item.item_id then self.sources[item.item_id] = item.source end end
end

function Ops:lore(id, boss)
    local row = self.drops[id]
    if row then
        return row.winner and ("Dropped " .. row.count .. "x · Last won by " .. row.winner)
            or ("Dropped " .. row.count .. "x this season")
    end
    local kills = (self.ledger.boss_kills or {})[boss or self.sources[id]]
    if kills and kills > 0 and (self.ledger.awards_total or 0) <= #(self.ledger.awards or {}) then
        return kills == 1 and "No drops in 1 kill." or ("No drops in " .. kills .. " kills.")
    end
end

local tiers = {prized = "Prized", ordinary = "Need", offspec = "Offspec"}
local function team(raid, profile)
    local context = (raid.crew or raid.team or raid.title or ""):lower()
    for _, tag in ipairs({"Onyx", "Amber"}) do
        if context:find("%f[%a]" .. tag:lower() .. "%f[%A]") then return tag end
    end
    local crew = (profile.crew or ""):lower()
    return crew == "onyx" and "Onyx" or crew == "amber" and "Amber" or "Raid"
end

function Ops:award(ev)
    local state = self.app.state
    if not self:live() or self.app.practice_loot or self.db.guild_wins == false or state.role ~= "deciding" or state.mode ~= "loot_master"
        or not tiers[ev.ledger] or not ev.winner or not ev.name or not ev.slot_key then return end
    local _, _, info = Client.read_roster(self.api)
    if not self.app.is_active_writer(info) then return end
    local raid = (state.data or {}).raid or {}
    local slot = (ev.raid_id or raid.id or ev.batch_id or "") .. "/" .. ev.slot_key
    self.db.guild_win_receipts = self.db.guild_win_receipts or {}
    if receipt_winner(self.db.guild_win_receipts[slot]) == ev.winner then self.pending[slot] = nil; return end
    if self.pending[slot] and self.pending[slot].winner == ev.winner then return end
    local name = (ev.name:match("|h%[([^%]]+)%]|h") or ev.name):gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", ""):gsub("[|%c]", "")
    self.pending[slot] = {winner = ev.winner, item = name, tier = tiers[ev.ledger], at = Client.now(self.api),
        tag = team(raid, self.ledger.you_profile or {}), slot = ev.slot_key}
    self.closeout_dirty = true
    self:flush()
end

function Ops:flush()
    if Client.reload_blocked(self.api) or Client.chat_lockdown(self.api) then return end
    if not self:roster() then return end
    local state, info = self.app.state, self.info
    local request = self.summon
    if request then
        local name = request.name
        if not self.guild[name] or not info.member_online[name:lower()] or Client.now(self.api) - request.at > 60
            or Client.send_chain_whisper(self.api, "Ready for a summon to " .. request.zone .. "?", name) then
            self.summon = nil
        end
    end
    for slot, win in pairs(self.pending) do
        local current = (state.night_by_slot or {})[win.slot]
        if self.db.guild_wins == false or self.app.practice_loot or state.mode ~= "loot_master" or state.role ~= "deciding"
            or not self.app.is_active_writer(info) or (current and current.winner ~= win.winner)
            or Client.now(self.api) - win.at > 600 or not self.guild[win.winner] then
            self.pending[slot] = nil
        else
            local line = string.format("[%s] Congrats, %s! %s (%s)", win.tag, win.winner, win.item, win.tier)
            if Client.guild_win(self.api, line) then
                local ts = Client.now(self.api)
                self.db.guild_win_receipts[slot], self.pending[slot] = {winner = win.winner, at = ts}, nil
                prune_win_receipts(self.db, ts, slot, self:raid().id)
            end
        end
    end
    for name, body in pairs(self.notices) do
        if not self.officer or not self.guild[name] or Client.send_raid_tools_message(self.api, body, name) then
            self.notices[name] = nil
        end
    end
end

function Ops:push(domain, row)
    if not self:roster() then return nil, "Wait for the guild roster." end
    if (domain == "guild_bank" or domain == "bench") and not self.officer then return nil, "Only officers and raid leads can do this." end
    if domain == "bench" and not self.guild[row.character_name] then return nil, "That character is not in the guild." end
    if domain == "guild_bank" and row.character ~= self.me then
        return nil, "Only officers and raid leads can do this."
    end
    local ok, err = Courier.push(self.db, domain, row)
    return ok, err or "Saved. Log out or reload to send it."
end

local LOCKOUT_RESET_TOLERANCE = 60

local function lockouts_snapshot(binding, locks)
    local items = {}
    if type(locks) == "table" then
        for i = 1, #locks do
            local lock = locks[i]
            if type(lock) == "table" then
                local kills = {}
                for j = 1, #(lock.killed_bosses or {}) do
                    kills[j] = tostring(lock.killed_bosses[j] or "")
                end
                table.sort(kills)
                items[#items + 1] = {
                    id = lock.lockout_id,
                    inst_id = lock.instance_id,
                    inst = tostring(lock.instance_name or ""),
                    size = lock.max_players,
                    reset = type(lock.reset_at) == "number" and lock.reset_at or 0,
                    bosses = table.concat(kills, "\31"),
                }
            end
        end
    end
    table.sort(items, function(a, b)
        if a.inst ~= b.inst then return a.inst < b.inst end
        local ida, idb = tostring(a.id or ""), tostring(b.id or "")
        if ida ~= idb then return ida < idb end
        local iida, iidb = tostring(a.inst_id or ""), tostring(b.inst_id or "")
        if iida ~= iidb then return iida < iidb end
        local sa, sb = tonumber(a.size) or 0, tonumber(b.size) or 0
        if sa ~= sb then return sa < sb end
        if a.bosses ~= b.bosses then return a.bosses < b.bosses end
        return (a.reset or 0) < (b.reset or 0)
    end)
    return {binding = binding, locks = items}
end

local function same_lockouts_snapshot(prev, cur)
    if type(prev) ~= "table" or type(cur) ~= "table" then return false end
    if prev.binding ~= cur.binding then return false end
    local pa, pb = prev.locks, cur.locks
    if type(pa) ~= "table" or type(pb) ~= "table" or #pa ~= #pb then return false end
    for i = 1, #pa do
        local a, b = pa[i], pb[i]
        if type(a) ~= "table" or type(b) ~= "table" then return false end
        if a.id ~= b.id or a.inst_id ~= b.inst_id or a.inst ~= b.inst
            or a.size ~= b.size or a.bosses ~= b.bosses then
            return false
        end
        if math.abs((tonumber(a.reset) or 0) - (tonumber(b.reset) or 0)) > LOCKOUT_RESET_TOLERANCE then
            return false
        end
    end
    return true
end

local function prune_char_map(tbl, keep_me, max_count)
    local keys = {}
    for k in pairs(tbl) do keys[#keys + 1] = k end
    if #keys <= max_count then return end
    table.sort(keys)
    local remaining = #keys
    for i = 1, #keys do
        if remaining <= max_count then break end
        local k = keys[i]
        if k ~= keep_me then
            tbl[k] = nil
            remaining = remaining - 1
        end
    end
end

local function prune_share_locks(db, binding, keep_me)
    if type(db.share_locks) == "table" then
        for char, v in pairs(db.share_locks) do
            if type(char) ~= "string" or char == "" or v ~= false then
                db.share_locks[char] = nil
            end
        end
        if next(db.share_locks) == nil then db.share_locks = nil end
    end
    if type(db.share_locks_fp) == "table" then
        for char, v in pairs(db.share_locks_fp) do
            local opted_out = type(db.share_locks) == "table" and db.share_locks[char] == false
            if type(char) ~= "string" or char == "" or opted_out
                or type(v) ~= "table" or not binding or v.binding ~= binding or type(v.locks) ~= "table" then
                db.share_locks_fp[char] = nil
            end
        end
        prune_char_map(db.share_locks_fp, keep_me, Ops.MAX_SHARE_LOCKS)
        if next(db.share_locks_fp) == nil then db.share_locks_fp = nil end
    end
    if type(db.share_locks_withdraw) == "table" then
        for char, v in pairs(db.share_locks_withdraw) do
            local opted_out = type(db.share_locks) == "table" and db.share_locks[char] == false
            if type(char) ~= "string" or char == "" or not opted_out
                or not binding or v ~= binding then
                db.share_locks_withdraw[char] = nil
            end
        end
        if next(db.share_locks_withdraw) == nil then db.share_locks_withdraw = nil end
    end
end

local function discard_stale_lockouts_queue(db, binding)
    local q = db and db.lockouts
    if not binding or type(q) ~= "table" then return end
    local epoch = type(db.orders) == "table" and db.orders.binding_epoch or nil
    if q.binding_id ~= binding or (q.binding_epoch and q.binding_epoch ~= epoch) then
        db.lockouts = nil
    end
end

function Ops:lockouts_shared()
    if Courier.binding(self.db) == nil then return false end
    local me = self.me
    if not me or me == "" then me = Client.player_name(self.api) end
    if not me or me == "" then return false end
    local prefs = type(self.db.share_locks) == "table" and self.db.share_locks or nil
    return not prefs or prefs[me] ~= false
end

function Ops:locks(share)
    local db = self.db
    if share == nil and Courier.binding(db) == nil then return end
    if not self:roster() then return nil, "Wait for the guild roster." end
    local binding = Courier.binding(db)
    discard_stale_lockouts_queue(db, binding)
    if share == nil then
        local pending_withdraw = type(db.share_locks_withdraw) == "table" and db.share_locks_withdraw[self.me] or nil
        if pending_withdraw ~= nil then
            if not self:lockouts_shared() then
                if pending_withdraw == binding then
                    return self:locks(false)
                end
                db.share_locks_withdraw[self.me] = nil
                if next(db.share_locks_withdraw) == nil then db.share_locks_withdraw = nil end
                return
            end
            db.share_locks_withdraw[self.me] = nil
            if next(db.share_locks_withdraw) == nil then db.share_locks_withdraw = nil end
        end
        if not self:lockouts_shared() then return end
    end
    local locks = {}
    local snap
    if share == false then
        if binding then
            if type(db.share_locks) ~= "table" then db.share_locks = {} end
            db.share_locks[self.me] = false
            if type(db.share_locks_fp) == "table" then
                db.share_locks_fp[self.me] = nil
                if next(db.share_locks_fp) == nil then db.share_locks_fp = nil end
            end
        end
    else
        locks = Client.instance_locks(self.api, Client.now(self.api))
        if not locks then return nil, "Your lockouts are still loading. Try again." end
        if binding then
            snap = lockouts_snapshot(binding, locks)
            if share == nil then
                local prev = type(db.share_locks_fp) == "table" and db.share_locks_fp[self.me] or nil
                if same_lockouts_snapshot(prev, snap) then return end
                if #snap.locks == 0 then
                    local prefix = binding .. "|"
                    local had_prev_locks = (type(prev) == "table" and prev.binding == binding
                            and type(prev.locks) == "table" and #prev.locks > 0)
                        or (type(prev) == "string" and prev:sub(1, #prefix) == prefix and #prev > #prefix)
                    if not had_prev_locks then return end
                end
            end
        end
    end
    local ok, err = self:push("lockouts", {character_name = self.me, realm = self.realm, shared = share ~= false, lockouts = locks})
    if share == false then
        if binding then
            if ok then
                if type(db.share_locks_withdraw) == "table" then db.share_locks_withdraw[self.me] = nil end
            else
                if type(db.share_locks_withdraw) ~= "table" then db.share_locks_withdraw = {} end
                db.share_locks_withdraw[self.me] = binding
            end
            prune_share_locks(db, binding, self.me)
        end
    elseif ok then
        if type(db.share_locks) == "table" then db.share_locks[self.me] = nil end
        if type(db.share_locks_withdraw) == "table" then db.share_locks_withdraw[self.me] = nil end
        if snap then
            if type(db.share_locks_fp) ~= "table" then db.share_locks_fp = {} end
            db.share_locks_fp[self.me] = snap
        end
        prune_share_locks(db, binding, self.me)
    end
    return ok, err
end

function Ops:bags(bank)
    if not self:roster() then return end
    local counts = Client.container_counts(self.api, bank)
    if not counts then return end
    local db = self.db
    local now = Client.now(self.api)
    db.local_inventory = db.local_inventory or {}
    db.local_inventory_at = db.local_inventory_at or {}
    local inventory = db.local_inventory[self.me] or {}
    inventory[bank and "bank" or "bags"] = counts
    db.local_inventory[self.me] = inventory
    db.local_inventory_at[self.me] = now
    prune_local_inventory(db, now, self.me, self.guild)
end

local function build_stock_items(counts)
    local items = {}
    for id, count in pairs(counts) do
        if type(id) == "number" and id >= 1 and id % 1 == 0 and id <= 2147483647
            and type(count) == "number" and count >= 1 then
            local clamped = math.min(math.floor(count), 100000)
            if clamped >= 1 then
                items[#items + 1] = {item_id = id, count = clamped}
            end
        end
    end
    if #items > 300 then
        table.sort(items, function(a, b)
            if a.count ~= b.count then return a.count > b.count end
            return a.item_id < b.item_id
        end)
        for i = #items, 301, -1 do items[i] = nil end
    end
    table.sort(items, function(a, b) return a.item_id < b.item_id end)
    return items
end

local function stock_fingerprint(items)
    local parts = {}
    for i = 1, #items do
        parts[i] = tostring(items[i].item_id) .. ":" .. tostring(items[i].count)
    end
    return table.concat(parts, ",")
end

local function vault_scanned_at(at)
    if type(at) == "number" and at >= 1 then return math.floor(at) end
    return nil
end

local function all_guild_bank_tabs_loaded(self)
    if not self.guild_bank_open or not self.guild_bank_loaded then return false end
    local tabs = Client.guild_bank_viewable_tabs(self.api)
    if not tabs then return false end
    for i = 1, #tabs do
        if not self.guild_bank_loaded[tabs[i]] then return false end
    end
    return true
end

local function snapshot_guild_bank_tabs(self, tabs)
    self.guild_bank_snaps = self.guild_bank_snaps or {}
    for i = 1, #tabs do
        local tab = tabs[i]
        local fp = Client.guild_bank_tab_snapshot(self.api, tab)
        if fp ~= nil then self.guild_bank_snaps[tab] = fp end
    end
end

local function query_next_guild_bank_tab(self)
    if not self.guild_bank_open or Client.reload_blocked(self.api) or not self:roster() or not self.officer then
        return nil
    end
    local tabs = Client.guild_bank_viewable_tabs(self.api)
    if not tabs then return nil end
    self.guild_bank_loaded = self.guild_bank_loaded or {}
    if self.guild_bank_active_tab then
        for i = 1, #tabs do
            if tabs[i] == self.guild_bank_active_tab and not self.guild_bank_loaded[self.guild_bank_active_tab] then
                return self.guild_bank_active_tab
            end
        end
        self.guild_bank_active_tab = nil
    end
    for i = 1, #tabs do
        local tab = tabs[i]
        if not self.guild_bank_loaded[tab] then
            snapshot_guild_bank_tabs(self, tabs)
            self.guild_bank_active_tab = tab
            self.guild_bank_ready = false
            if Client.query_guild_bank_tab(self.api, tab) then
                return tab
            end
            self.guild_bank_active_tab = nil
            return nil
        end
    end
    return nil
end

function Ops:scan_guild_bank(auto_push)
    if not self:roster() or not self.officer then return nil end
    if not self.guild_bank_open or not all_guild_bank_tabs_loaded(self) then
        return nil
    end
    local counts, complete = Client.guild_bank_counts(self.api)
    if not counts or not complete then
        self.guild_bank_ready = false
        return nil
    end
    local now = Client.now(self.api)
    local scanned_at = vault_scanned_at(now)
    self.guild_bank_ready = true
    self.guild_bank_counts = counts
    self.guild_bank_scanned_at = scanned_at
    self.db.guild_bank_scan = {counts = counts, at = now}
    local tabs = Client.guild_bank_viewable_tabs(self.api)
    if tabs then
        self.guild_bank_seen_items = self.guild_bank_seen_items or {}
        for i = 1, #tabs do
            local tab = tabs[i]
            local fp = Client.guild_bank_tab_snapshot(self.api, tab)
            if fp ~= nil then
                self.guild_bank_seen_items[tab] = fp ~= "" and true or nil
            end
        end
    end
    if auto_push then
        local items = build_stock_items(counts)
        local fp = stock_fingerprint(items)
        if fp ~= self.guild_bank_last_fp then
            local ok, err = self:push("guild_bank", {
                character = self.me,
                realm = self.realm,
                designated = true,
                source = "vault",
                scanned_at = scanned_at,
                reagents = items,
                op = "stock",
            })
            if ok then
                self.guild_bank_last_fp = fp
                if self.desk and self.app and self.app.view and self.app.view.sub == "Bank"
                    and Client.method(self.desk.frame, "IsVisible") then
                    if self.app.menu_open and self.app.menu_open() and self.app.defer_folded_item_repaint then
                        self.app.defer_folded_item_repaint()
                    else
                        self.desk.render()
                    end
                end
            end
            return ok, err
        end
    end
    return counts
end

function Ops:stock()
    if not self:roster() or not self.officer then return nil, "Only officers and raid leads can send guild bank stock." end
    local counts, scanned_at
    if self.guild_bank_open then
        if not all_guild_bank_tabs_loaded(self) then
            return nil, "Wait for the guild bank tabs to finish loading."
        end
        local complete
        counts, complete = Client.guild_bank_counts(self.api)
        if not counts or not complete then
            self.guild_bank_ready = false
            return nil, "Wait for the guild bank tabs to finish loading."
        end
        local now = Client.now(self.api)
        scanned_at = vault_scanned_at(now)
        self.guild_bank_ready = true
        self.guild_bank_counts = counts
        self.guild_bank_scanned_at = scanned_at
        self.db.guild_bank_scan = {counts = counts, at = now}
    elseif self.guild_bank_counts ~= nil then
        counts = self.guild_bank_counts
        scanned_at = self.guild_bank_scanned_at or vault_scanned_at(Client.now(self.api))
    else
        return nil, "Open the guild bank first, then send stock."
    end
    local items = build_stock_items(counts)
    local ok, err = self:push("guild_bank", {
        character = self.me,
        realm = self.realm,
        designated = true,
        source = "vault",
        scanned_at = scanned_at,
        reagents = items,
        op = "stock",
    })
    if ok then
        self.guild_bank_counts = counts
        self.guild_bank_scanned_at = scanned_at
        self.db.guild_bank_scan = {counts = counts, at = scanned_at or Client.now(self.api)}
        self.guild_bank_last_fp = stock_fingerprint(items)
    end
    return ok, err
end

function Ops:raid()
    return (self.app.state.data or {}).raid or {}
end

function Ops:minute()
    local raid = self:raid()
    if not raid.id or type(raid.starts_at) ~= "number" then return end
    local now = Client.now(self.api)
    local elapsed = math.min(now, type(raid.ends_at) == "number" and raid.ends_at or now) - raid.starts_at
    if elapsed >= 0 and elapsed <= 36000 then return math.floor(elapsed / 60) end
end

local function close_bench(self, name, timer, minute)
    if minute <= timer.from_minute then return nil, "Wait one minute before you stop the timer." end
    local ok, err = self:push("bench", {character_name = name, raid_id = timer.raid_id,
        from_minute = timer.from_minute, to_minute = minute})
    if ok then self.db.standby[name], self.notices[name] = nil, nil end
    return ok, err
end

function Ops:bench(name, stop)
    if not self:roster() or not self.officer or not self.guild[name] then return nil, "Could not change the bench timer. Only officers and raid leads can time guild members." end
    local minute, raid = self:minute(), self:raid()
    if not minute then return nil, "No active raid." end
    self.db.standby = self.db.standby or {}
    local timers = self.db.standby
    local timer = timers[name]
    if timer and timer.raid_id ~= raid.id then return nil, "This player still has a timer from the last raid." end
    if stop then
        if not timer then return nil, "This player has no bench timer." end
        return close_bench(self, name, timer, minute)
    end
    if timer then return false, "This player already has a bench timer." end
    if type(raid.ends_at) ~= "number" then return nil, "No scheduled raid end." end
    if minute >= 600 or Client.now(self.api) >= raid.ends_at then return false, "The raid is over. You cannot start a bench timer." end
    timers[name] = {raid_id = raid.id, raid_start = raid.starts_at, raid_end = raid.ends_at, from_minute = minute}
    self.notices[name] = "B1|" .. Client.bench_clock(self.api)
    self:flush()
    return true, "Bench timer started."
end

function Ops:finish_bench(now)
    local raid = self:raid()
    for name, timer in pairs(self.db.standby or {}) do
        local changed = raid.id and timer.raid_id ~= raid.id
        local end_minute = type(timer.raid_start) == "number" and type(timer.raid_end) == "number"
            and math.min(math.floor((timer.raid_end - timer.raid_start) / 60), 600) or nil
        if end_minute and (changed or (now and now >= timer.raid_end)) then
            close_bench(self, name, timer, end_minute)
        elseif timer.raid_id == raid.id and (not now or (type(raid.ends_at) == "number" and now >= raid.ends_at)) then
            self:bench(name, true)
        end
        if self.db.standby[name] and now and type(timer.raid_end) == "number" and now - timer.raid_end > Ops.STANDBY_TTL then
            local has_credit = end_minute ~= nil and end_minute > (timer.from_minute or 0)
            local removed_member = self:roster() and not self.guild[name]
            if not has_credit or removed_member then
                self.db.standby[name] = nil
            end
        end
    end
end

function Ops:sub(name, outgoing)
    if not self:roster() or not self.officer or self.swap or not self.guild[name] or not self.guild[name].online
        or not self.guild[outgoing] then return nil, "Pick a raider to take out and an online bench player." end
    local timer = (self.db.standby or {})[name]
    if not timer or timer.raid_id ~= self:raid().id or (self:minute() or 0) <= timer.from_minute then
        return nil, "Start this player's bench timer, then wait one minute."
    end
    for _, m in ipairs(self.members) do
        if m.name == outgoing and m.subgroup and Client.invite(self.api, name) then
            self.swap = {name = name, outgoing = outgoing, group = m.subgroup, raid = timer.raid_id, at = Client.now(self.api)}
            return true, "Invite sent. Waiting for the substitute."
        end
    end
    return nil, "Could not send the invite. Check both players and try again."
end

function Ops:joined()
    local swap = self.swap
    if not swap or not self:roster() then return end
    if not self.officer or self:raid().id ~= swap.raid or Client.now(self.api) - swap.at > 180 then self.swap = nil; return end
    for _, m in ipairs(self.members) do
        if m.name == swap.name and self.guild[swap.outgoing] and self.guild[m.name] then
            if m.subgroup ~= swap.group and not Client.set_subgroup(self.api, m.index, swap.group) then return end
            if self:bench(m.name, true) then
                self.swap = nil
                self:bench(swap.outgoing)
            end
            return
        end
    end
end

function Ops:event(event, prefix, body, channel, sender)
    if self.app.run_mode ~= "live" then return end
    local api = self.api
    local sub = self.app and self.app.view and self.app.view.sub
    if (event == "GROUP_ROSTER_UPDATE" or event == "RAID_ROSTER_UPDATE")
        and self.desk and sub == "Summons" and Client.method(self.desk.frame, "IsVisible")
        and not Client.reload_blocked(api) then self.desk.render() end
    if event == "ENCOUNTER_START" then
        self.encounter, self.recap_due = true, nil
    elseif event == "ENCOUNTER_END" then
        self.encounter, self.recap_due = nil, Client.now(api) + 3
    elseif event == "PLAYER_REGEN_ENABLED" and self.recap_due then
        self.recap_due = Client.now(api) + 3
    elseif event == "PLAYER_ENTERING_WORLD" or event == "BOSS_KILL" then
        if event == "PLAYER_ENTERING_WORLD" then self:finish_bench(Client.now(api)) end
        self.request = true
        self.scan_bags = true
    elseif event == "UPDATE_INSTANCE_INFO" then
        self.scan_locks = true
    elseif event == "BANKFRAME_OPENED" or event == "PLAYERBANKSLOTS_CHANGED" then
        self.bank_open = true
        self:bags(true)
    elseif event == "BANKFRAME_CLOSED" then self.bank_open = nil
    elseif event == "GUILDBANKFRAME_OPENED"
        or (event == "PLAYER_INTERACTION_MANAGER_FRAME_SHOW" and Client.is_guild_bank_interaction(api, prefix)) then
        if not self.guild_bank_open then
            self.guild_bank_open = true
            self.guild_bank_loaded = {}
            self.guild_bank_snaps = {}
            self.guild_bank_active_tab = nil
            self.guild_bank_ready = false
            self.guild_bank_last_fp = nil
        end
        query_next_guild_bank_tab(self)
    elseif event == "GUILDBANKFRAME_CLOSED"
        or (event == "PLAYER_INTERACTION_MANAGER_FRAME_HIDE" and Client.is_guild_bank_interaction(api, prefix)) then
        self.guild_bank_open = false
        self.guild_bank_loaded = nil
        self.guild_bank_snaps = nil
        self.guild_bank_active_tab = nil
        self.guild_bank_ready = false
        self.guild_bank_last_fp = nil
    elseif event == "GUILDBANK_UPDATE_TABS" then
        if self.guild_bank_open and not Client.reload_blocked(api) and self:roster() and self.officer then
            local next_tab = query_next_guild_bank_tab(self)
            if not next_tab and all_guild_bank_tabs_loaded(self) then
                self:scan_guild_bank(true)
            end
        end
    elseif event == "GUILDBANKBAGSLOTS_CHANGED" then
        if self.guild_bank_open and not Client.reload_blocked(api) and self:roster() and self.officer then
            local tabs = Client.guild_bank_viewable_tabs(api)
            if tabs then
                if not self.guild_bank_active_tab and not all_guild_bank_tabs_loaded(self) then
                    query_next_guild_bank_tab(self)
                elseif self.guild_bank_active_tab then
                    local active = self.guild_bank_active_tab
                    local active_changed, other_changed = false, false
                    self.guild_bank_snaps = self.guild_bank_snaps or {}
                    for i = 1, #tabs do
                        local tab = tabs[i]
                        local fp = Client.guild_bank_tab_snapshot(api, tab)
                        if fp == nil then return end
                        local prev = self.guild_bank_snaps[tab]
                        self.guild_bank_snaps[tab] = fp
                        if prev ~= nil and fp ~= prev then
                            if tab == active then
                                active_changed = true
                            elseif self.guild_bank_loaded[tab] then
                                other_changed = true
                            end
                        end
                    end
                    local active_fp = self.guild_bank_snaps[active]
                    local cur_tab = Client.current_guild_bank_tab(api)
                    local needs_confirm = active_fp == "" and not active_changed
                        and self.guild_bank_seen_items and self.guild_bank_seen_items[active] == true
                        and cur_tab ~= active
                    if (active_changed or not other_changed) and not needs_confirm then
                        self.guild_bank_loaded[active] = true
                        self.guild_bank_active_tab = nil
                        query_next_guild_bank_tab(self)
                    end
                end
                if all_guild_bank_tabs_loaded(self) then
                    self:scan_guild_bank(true)
                end
            end
        end
    elseif event == "GET_ITEM_INFO_RECEIVED" then
        if self.guild_bank_open and all_guild_bank_tabs_loaded(self) and not self.guild_bank_ready
            and not Client.reload_blocked(api) and self:roster() and self.officer then
            self:scan_guild_bank(true)
        end
    elseif event == "BAG_UPDATE_DELAYED" then
        self.scan_bags = true
        self.closeout_dirty = true
    elseif event == "LOOT_OPENED" or event == "LOOT_SLOT_CLEARED" or event == "CHAT_MSG_LOOT" then
        self.closeout_dirty = true
    elseif event == "TRADE_SHOW" or event == "TRADE_PLAYER_ITEM_CHANGED" or event == "TRADE_TARGET_ITEM_CHANGED" or event == "TRADE_CLOSED" then
        if event == "TRADE_CLOSED" then self.closeout_dirty = true end
        self:side(false, event ~= "TRADE_CLOSED")
    elseif event == "MAIL_SHOW" or event == "MAIL_CLOSED" or event == "MAIL_INBOX_UPDATE" or event == "MAIL_SEND_INFO_UPDATE" then
        if event == "MAIL_SHOW" then self.mail_open = true elseif event == "MAIL_CLOSED" then self.mail_open = nil end
        self:side(true, self.mail_open)
    elseif event == "CHAT_MSG_ADDON" and prefix == "TigerQMT" and Client.readable_string(api, body)
        and Client.readable_string(api, channel) and channel == "WHISPER" and Client.readable_string(api, sender) then
        local stamp = body:match("^B1|([012]%d:[0-5]%d)$")
        if not stamp or not self:roster() then return end
        local member = self.guild[sender] or self.guild[ns.Rule.strip_realm(sender)]
        if member and (member.officer or self.info.raid_leader == ns.Rule.strip_realm(sender)) then Client.message(api, "Bench timer active since " .. stamp) end
    end
end

function Ops:tick(now)
    if self.last == now or self.app.run_mode ~= "live" then return end
    self.last = now
    if Client.reload_blocked(self.api) or not self:live() then return end
    if self.request then self.request = nil; Client.request_locks(self.api) end
    if self.scan_locks then
        self.scan_locks = nil
        self:locks()
    elseif type(self.db.share_locks_withdraw) == "table" and next(self.db.share_locks_withdraw) ~= nil then
        local me = self.me or Client.player_name(self.api)
        if me and me ~= "" and self.db.share_locks_withdraw[me] ~= nil then
            local q = self.db.lockouts
            local binding = Courier.binding(self.db)
            local epoch = type(self.db.orders) == "table" and self.db.orders.binding_epoch or nil
            local same_binding_queue = binding and type(q) == "table" and q.binding_id == binding
                and (not q.binding_epoch or q.binding_epoch == epoch) and type(q.queue) == "table"
            if binding and not (same_binding_queue and #q.queue >= 16) then
                self:locks()
            end
        end
    end
    if self.scan_bags then
        self.scan_bags = nil
        self:bags(false)
        if self.bank_open then self:bags(true) end
        self.closeout_dirty = true
    end
    local had_standby = self.db.standby and next(self.db.standby) ~= nil
    if had_standby then self:finish_bench(now) end
    local has_standby = self.db.standby and next(self.db.standby) ~= nil
    local standby_changed = had_standby and not has_standby
    if self.swap then self:joined() end
    if self.summon or next(self.pending) or next(self.notices) then self:flush() end
    local recap_updated = false
    if self.recap_due and now >= self.recap_due and not self.encounter then
        self.recap_due = nil
        if Courier.read(self.courier, "recap") then
            recap_updated = true
            self.refresh()
        end
    end
    if self.desk and Client.method(self.desk.frame, "IsVisible") then
        local page = (self.app and self.app.view and self.app.view.sub) or self.desk.page
        if page == "Bench" then
            local minute = has_standby and self:minute() or nil
            if standby_changed or (has_standby and minute ~= self._bench_minute) then
                self._bench_minute = minute
                self.desk.render()
            end
        elseif page == "Closeout" then
            local minute = has_standby and self:minute() or nil
            if self.closeout_dirty or standby_changed or (has_standby and minute ~= self._closeout_minute) then
                self.closeout_dirty = nil
                self._closeout_minute = minute
                self.desk.render()
            end
        elseif page == "Survival" or page == "Autopsy" then
            local recap_ref = self.api.TigerQuartermasterRecapData
            local death_ref = self.app.raid_tools and self.app.raid_tools.personal_death
            if recap_updated or recap_ref ~= self._recap_ref or death_ref ~= self._death_ref then
                self._recap_ref = recap_ref
                self._death_ref = death_ref
                self.desk.render()
            end
        end
    end
end
