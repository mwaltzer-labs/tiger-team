local _, ns = ...
local Client, Orders, integer = ns.ClientAdapter, ns.WorkOrders, ns.Crafts.integer
local Courier = {}
ns.Courier = Courier

local globals = {
    market = "MarketData", coach = "CoachData", news = "NewsData", bounties = "BountyData",
    guild_bank = "GuildBankData", lockouts = "LockoutData", ledger = "LedgerData", strategies = "Strategies",
}
local commands = {"ledger", "strategies", "bounties", "guild_bank", "lockouts"}

function Courier.binding(db)
    local o = db.orders
    if o and o.opt_in and type(o.binding_id) == "string" and o.binding_id ~= "" then return o.binding_id end
end

local function queue(db, domain)
    local binding = domain ~= "bench" and Courier.binding(db) or nil
    if not binding and domain ~= "bench" then return nil, "Link Work Orders in the Tiger app first." end
    local epoch = binding and db.orders.binding_epoch
    local q = db[domain]
    if not q or (q.v == 1 and type(q.queue) == "table" and not next(q.queue)
        and (q.binding_id ~= binding or q.binding_epoch ~= epoch)) then
        q = {v = 1, binding_id = binding, binding_epoch = epoch, queue = {}}
        db[domain] = q
    end
    if q.v ~= 1 or q.binding_id ~= binding or type(q.queue) ~= "table"
        or (q.binding_epoch and q.binding_epoch ~= epoch) then
        return nil, "Check the Tiger app link. The saved queue belongs to another account."
    end
    return q.queue
end

function Courier.push(db, domain, row)
    local rows, err = queue(db, domain)
    if not rows then return nil, err end
    if domain == "lockouts" then
        row.id = "lockouts_" .. Orders.nonce()
        for i, previous in ipairs(rows) do
            if previous.character_name == row.character_name and previous.realm == row.realm then
                rows[i] = row
                return true
            end
        end
    elseif domain == "guild_bank" then
        row.id = "guild_bank_" .. Orders.nonce()
        if #rows > 0 then
            rows[1] = row
            for i = #rows, 2, -1 do rows[i] = nil end
            return true
        end
    end
    if #rows >= 16 then return nil, "Too many changes are waiting. Log out to send them." end
    if domain == "bench" then row.command_id = "bench_" .. Orders.nonce()
    elseif domain ~= "lockouts" and domain ~= "guild_bank" then row.id = domain .. "_" .. Orders.nonce() end
    rows[#rows + 1] = row
    return true
end

local function settle(q, receipts, key)
    if not q or type(q.queue) ~= "table" or type(receipts) ~= "table" then return end
    for i = #q.queue, 1, -1 do
        local result = receipts[q.queue[i][key]]
        if result == "applied" or result == "refused" then
            q.last_result = result
            table.remove(q.queue, i)
        end
    end
end

-- The companion keeps its lockout digests on the PC. Compare the complete list for this character.
local function same_locks(row, locks)
    local expected = {}
    for _, lock in ipairs(row.lockouts) do expected[lock.lockout_id] = lock end
    local count = 0
    for _, lock in ipairs(locks) do
        if lock.character_name == row.character_name and (not lock.realm or lock.realm == row.realm) then
            local match = expected[lock.lockout_id]
            if not match or match.instance_name ~= lock.instance_name or match.reset_at ~= lock.reset_at
                or match.max_players ~= lock.max_players
                or table.concat(match.killed_bosses or {}, "\n") ~= table.concat(lock.killed_bosses or {}, "\n") then
                return false
            end
            expected[lock.lockout_id] = nil
            count = count + 1
        end
    end
    return count == #row.lockouts
end

local function settle_locks(q, slice)
    if type(slice) ~= "table" or type(slice.lockouts) ~= "table" then return end
    local seen = {}
    for _, row in ipairs(q.queue) do seen[row.character_name] = (seen[row.character_name] or 0) + 1 end
    for i = #q.queue, 1, -1 do
        local row = q.queue[i]
        if seen[row.character_name] == 1 and same_locks(row, slice.lockouts) then
            q.last_result = "applied"
            table.remove(q.queue, i)
        end
    end
end

local function sequence(data, field)
    local seq = type(data) == "table" and data[field or "seq"]
    return integer(seq, 1, 9007199254740991) and seq or 0
end

function Courier.new(api, db, calendar, data)
    local recap = api.TigerQuartermasterRecapData or {}
    local ring = {seq = sequence(db, "courier_seq"), used = {}, limit = 12}
    local latest = 0
    local function login(file)
        local seq = sequence(file, "sync_seq")
        ring.seq = math.max(ring.seq, seq > 0 and seq or sequence(file))
        if seq > latest then latest, ring.next_slot = seq, nil end
        if seq > 0 and seq == latest and integer(file.next_slot, 1, ring.limit) then
            ring.next_slot = file.next_slot
        end
    end
    login(api.TigerQuartermasterCalendar)
    login(api.TigerQuartermasterCalendarData)
    login(api.TigerQuartermasterStrategyData)
    for _, suffix in pairs(globals) do login(api["TigerQuartermaster" .. suffix]) end
    ring.next_slot = ring.next_slot or db.courier_next or 1
    data = data or {}
    settle(db.bench, (data.bench_receipts or {})[db.install_id], "command_id")
    return {
        api = api, db = db, calendar = calendar,
        sync = ring,
        recap = {seq = sequence(recap), next_slot = recap.next_slot or 1, used = {}, limit = 20},
    }
end

local function sync(bus, value)
    local db, slices = bus.db, value.slices
    if type(slices) ~= "table" then return false end
    local bound = Courier.binding(db)
    if bound and value.binding_id ~= bound then return false end
    for key, suffix in pairs(globals) do
        local slice = slices[key]
        if type(slice) == "table" and (bound or key == "market" or key == "news") then
            bus.api["TigerQuartermaster" .. suffix] = slice
        end
    end
    if bound then
        if ns.Calendar.newer(slices.calendar) then bus.calendar(slices.calendar) end
        local order = slices.orders
        if type(order) == "table" and type(order.payload) == "string" then
            Orders.apply_import(db, order.payload, {inbox = true, epoch = order.binding_epoch})
        end
        for _, key in ipairs(commands) do
            local q = db[key]
            if q and q.binding_id == bound and (not q.binding_epoch or q.binding_epoch == db.orders.binding_epoch) then
                settle(q, value.receipts, "id")
                if key == "lockouts" then settle_locks(q, slices.lockouts) end
            end
        end
    end
    db.courier_seq = value.seq
    return true
end

local function recap(bus, value)
    local pull = value.pull
    if type(pull) ~= "table" or type(pull.boss) ~= "string" or type(pull.started_at) ~= "number" then return false end
    local data = bus.api.TigerQuartermasterRecapData or {schema = 1}
    data.pulls = data.pulls or {}
    table.insert(data.pulls, 1, pull)
    if #data.pulls > 20 then table.remove(data.pulls) end
    data.seq, data.next_slot, data.generated_at = value.seq, value.next_slot, value.generated_at
    bus.api.TigerQuartermasterRecapData = data
    return true
end

function Courier.read(bus, kind)
    local ring = bus[kind]
    if not integer(ring.next_slot, 1, ring.limit) then ring.next_slot = 1 end
    local apply = kind == "recap" and recap or sync
    local note = "Type /reload to get more updates."
    for offset = 0, ring.limit - 1 do
        local n = (ring.next_slot + offset - 1) % ring.limit + 1
        if not ring.used[n] then
            local value, consumed = Client.courier_slot(bus.api, kind, n)
            if not consumed then return false, "Could not read a new update. Type /reload, then try again." end
            local seq = sequence(value)
            note = "No newer data. If the Tiger app just updated, type /reload."
            if seq == 0 then return false, note end
            if kind == "sync" then ring.used[n] = true end
            if seq > ring.seq then
                if value.schema ~= 1 or not apply(bus, value) then
                    return false, "Check the Tiger app link and guild data."
                end
                ring.seq, ring.used[n] = seq, true
                ring.next_slot = integer(value.next_slot, 1, ring.limit) and value.next_slot or n % ring.limit + 1
                if kind == "sync" then bus.db.courier_next = ring.next_slot end
                -- The game can load the next slot only once, even when it is empty.
                return true, "Guild data updated."
            end
            if kind == "recap" then return false, note end
        end
    end
    return false, note
end
