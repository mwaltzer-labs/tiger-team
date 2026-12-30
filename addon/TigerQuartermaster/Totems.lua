local _, ns = ...

-- Shaman totem assignments for the current raid. A raid lead or an assistant sets one totem
-- for each shaman and element, and shares the plan with the raid. Everyone else only reads it.
-- The plan only tells the shamans what to drop. Nothing here casts a spell.
-- No UI and no game API belong here: the controller gets the roster and the sender as functions.
local Totems = {}

Totems.TAG = "A1"
Totems.MAX_ROWS = 40
Totems.MAX_PARTS = 12
Totems.IDLE_SECONDS = 20
Totems.TOTAL_SECONDS = 60

-- Same order as the Totems page: columns, and the order of the digits on the wire.
Totems.ELEMENTS = {
    {key = "earth", name = "Earth"}, {key = "fire", name = "Fire"}, {key = "water", name = "Water"}, {key = "air", name = "Air"},
}

-- code: one digit on the wire. A code never changes, and a new totem gets a new digit.
local function totem(key, name, code, icon) return {key = key, name = name, code = code, icon = "Interface\\Icons\\" .. icon} end
local BY_ELEMENT = {
    earth = {totem("stoneskin", "Stoneskin Totem", "1", "Spell_Nature_StoneSkinTotem"), totem("strengthofearth", "Strength of Earth Totem", "2", "Spell_Nature_EarthBindTotem"),
        totem("tremor", "Tremor Totem", "3", "Spell_Nature_TremorTotem"), totem("earthbind", "Earthbind Totem", "4", "Spell_Nature_StrengthOfEarthTotem02"), totem("stoneclaw", "Stoneclaw Totem", "5", "Spell_Nature_StoneClawTotem")},
    fire = {totem("flametongue", "Flametongue Totem", "1", "Spell_Nature_GuardianWard"), totem("frostresist", "Frost Resistance Totem", "2", "Spell_FrostResistanceTotem_01"),
        totem("searing", "Searing Totem", "3", "Spell_Fire_SearingTotem"), totem("magma", "Magma Totem", "4", "Spell_Fire_SelfDestruct")},
    water = {totem("manaspring", "Mana Spring Totem", "1", "Spell_Nature_ManaRegenTotem"), totem("healingstream", "Healing Stream Totem", "2", "INV_Spear_04"),
        totem("manatide", "Mana Tide Totem", "3", "Spell_Frost_SummonWaterElemental"), totem("fireresist", "Fire Resistance Totem", "4", "Spell_FireResistanceTotem_01"),
        totem("poisoncleansing", "Poison Cleansing Totem", "5", "Spell_Nature_PoisonCleansingTotem"), totem("diseasecleansing", "Disease Cleansing Totem", "6", "Spell_Nature_DiseaseCleansingTotem")},
    air = {totem("windfury", "Windfury Totem", "1", "Spell_Nature_Windfury"), totem("graceofair", "Grace of Air Totem", "2", "Spell_Nature_InvisibilityTotem"),
        totem("windwall", "Windwall Totem", "3", "Spell_Nature_EarthBind"), totem("grounding", "Grounding Totem", "4", "Spell_Nature_GroundingTotem"),
        totem("natureresist", "Nature Resistance Totem", "5", "Spell_Nature_NatureResistanceTotem")},
}
local BY_KEY, BY_CODE, ELEMENT_NAME = {}, {}, {}
for _, element in ipairs(Totems.ELEMENTS) do
    ELEMENT_NAME[element.key] = element.name
    BY_KEY[element.key], BY_CODE[element.key] = {}, {}
    for _, t in ipairs(BY_ELEMENT[element.key]) do
        BY_KEY[element.key][t.key] = t
        BY_CODE[element.key][t.code] = t
    end
end

-- The totems of one element in menu order, or an empty list.
function Totems.totems(element) return BY_ELEMENT[element] or {} end
function Totems.totem(element, key) return BY_KEY[element] and BY_KEY[element][key] or nil end

----------------------------------------------------------------------------------------------
-- Identity: the full character, with the realm. A same-name player of another realm is another player.
----------------------------------------------------------------------------------------------

local function norm_realm(value) return (tostring(value or ""):gsub("[%s%-']", ""):lower()) end

-- "alderstone-forever". A member with no realm is from the realm of the player.
-- A space never belongs to a character name. It is dropped, as in the realm, so the made-up names of the demo raid fit the wire.
function Totems.identity(name, realm, self_realm)
    if type(name) ~= "string" then return nil end
    local short = (name:match("^%s*(.-)%s*$"):gsub(" ", "")):lower()
    if short == "" or short:find("[%c|;:%-]") then return nil end
    local r = norm_realm((type(realm) == "string" and realm ~= "") and realm or self_realm)
    return r ~= "" and (short .. "-" .. r) or short
end

-- The identity of an addon message sender: "Name" or "Name-Realm".
function Totems.sender_identity(sender, self_realm)
    if type(sender) ~= "string" then return nil end
    local short = sender:match("^([^%-]+)")
    return short and Totems.identity(short, sender:match("%-([^%s%-]+)%s*$"), self_realm) or nil
end

local function wire_id(id)
    if type(id) ~= "string" or #id > 64 or id == "" then return false end
    local name, realm = id:match("^([^%c%s|;:%-]+)%-?([^%c%s|;:%-]*)$")
    return name ~= nil and #name <= 24 and #realm <= 32 and (id:find("-", 1, true) ~= nil) == (realm ~= "")
end

----------------------------------------------------------------------------------------------
-- Plans: {[identity] = {earth = "stoneskin", fire = nil, ...}}. A row with no totem does not exist.
----------------------------------------------------------------------------------------------

local function copy_plan(plan)
    local out = {}
    for id, picks in pairs(plan or {}) do
        local row
        for _, element in ipairs(Totems.ELEMENTS) do
            if picks[element.key] then row = row or {}; row[element.key] = picks[element.key] end
        end
        if row then out[id] = row end
    end
    return out
end

local function same_plan(a, b)
    a, b = copy_plan(a), copy_plan(b)
    for id, row in pairs(a) do
        for _, element in ipairs(Totems.ELEMENTS) do
            if (b[id] and b[id][element.key]) ~= row[element.key] then return false end
        end
    end
    for id in pairs(b) do if not a[id] then return false end end
    return true
end

----------------------------------------------------------------------------------------------
-- Wire: A1|<revision>|<part>/<parts>|<id>:<digits>;<id>:<digits>   ("-" is an empty plan)
-- One digit for each element in the order of Totems.ELEMENTS, 0 for none. Only the exact form passes.
----------------------------------------------------------------------------------------------

local ROOM = 255 - #"TigerQMT" - 1

local function header(rev, index, total) return Totems.TAG .. "|" .. rev .. "|" .. index .. "/" .. total .. "|" end

local function row_text(id, picks)
    local digits = {}
    for i, element in ipairs(Totems.ELEMENTS) do
        local t = picks[element.key] and BY_KEY[element.key][picks[element.key]]
        if picks[element.key] and not t then return nil end
        digits[i] = t and t.code or "0"
    end
    local text = table.concat(digits)
    if text == "0000" or not wire_id(id) then return nil end
    return id .. ":" .. text
end

-- Gives the list of bodies, or nil and "invalid" or "too_long".
function Totems.encode(rev, plan)
    if type(rev) ~= "number" or rev ~= math.floor(rev) or rev < 1 or rev > 2147483647 then return nil, "invalid" end
    local ids = {}
    for id in pairs(plan or {}) do ids[#ids + 1] = id end
    table.sort(ids)
    if #ids > Totems.MAX_ROWS then return nil, "too_long" end
    local rows = {}
    for _, id in ipairs(ids) do
        local text = row_text(id, plan[id])
        if text then rows[#rows + 1] = text elseif next(plan[id]) then return nil, "invalid" end
    end
    if #rows == 0 then return {header(rev, 1, 1) .. "-"} end
    local room = ROOM - #header(rev, Totems.MAX_PARTS, Totems.MAX_PARTS)
    local chunks, current = {}, nil
    for _, text in ipairs(rows) do
        if current and #current + 1 + #text <= room then current = current .. ";" .. text
        else
            if current then chunks[#chunks + 1] = current end
            current = text
        end
    end
    chunks[#chunks + 1] = current
    if #chunks > Totems.MAX_PARTS then return nil, "too_long" end
    local bodies = {}
    for i, chunk in ipairs(chunks) do bodies[i] = header(rev, i, #chunks) .. chunk end
    return bodies
end

local function canonical_number(text, min, max)
    local value = tonumber(text)
    if not value or tostring(value) ~= text or value ~= math.floor(value) or value < min or value > max then return nil end
    return value
end

local function decode_row(text, rows)
    local id, digits = text:match("^(.-):(%d%d%d%d)$")
    if not id or not wire_id(id) or digits == "0000" or rows[id] then return false end
    local row = {}
    for i, element in ipairs(Totems.ELEMENTS) do
        local code = digits:sub(i, i)
        if code ~= "0" then
            local t = BY_CODE[element.key][code]
            if not t then return false end
            row[element.key] = t.key
        end
    end
    rows[id] = row
    return true
end

-- One part: {rev, index, total, rows = {[id] = picks}}, or nil. Each row must be well formed.
function Totems.decode(body)
    if type(body) ~= "string" or #body > ROOM then return nil end
    local rev, index, total, payload = body:match("^A1|(%d+)|(%d+)/(%d+)|(.+)$")
    if not rev then return nil end
    rev = canonical_number(rev, 1, 2147483647)
    index, total = canonical_number(index, 1, Totems.MAX_PARTS), canonical_number(total, 1, Totems.MAX_PARTS)
    if not rev or not index or not total or index > total then return nil end
    local rows = {}
    if payload ~= "-" then
        local pos, count = 1, 0
        while pos <= #payload + 1 do
            local stop = payload:find(";", pos, true) or (#payload + 1)
            if not decode_row(payload:sub(pos, stop - 1), rows) then return nil end
            count = count + 1
            pos = stop + 1
        end
        if count > Totems.MAX_ROWS then return nil end
    elseif total ~= 1 then
        return nil
    end
    return {rev = rev, index = index, total = total, rows = rows}
end

-- Collects the parts. Each sender has one open plan, and a newer revision replaces it.
-- last: the newest revision that each sender has finished. An older or equal one never applies again.
function Totems.new_assembler() return {open = {}, last = {}} end

function Totems.prune(assembler, now)
    for key, session in pairs(assembler.open) do
        if now - session.last > Totems.IDLE_SECONDS or now - session.first > Totems.TOTAL_SECONDS then assembler.open[key] = nil end
    end
end

-- Takes one part. Returns "ignore", "partial", "drop" or "done". "done" gives {rev, rows}.
function Totems.add_part(assembler, sender, body, now)
    local part = Totems.decode(body)
    if not part or type(sender) ~= "string" then return "ignore" end
    Totems.prune(assembler, now)
    if part.rev <= (assembler.last[sender] or 0) then return "ignore" end
    local session = assembler.open[sender]
    if session and session.rev > part.rev then return "ignore" end
    if session and session.rev ~= part.rev then session = nil end
    if not session then
        session = {rev = part.rev, total = part.total, first = now, last = now, parts = {}, count = 0}
        assembler.open[sender] = session
    end
    if session.total ~= part.total then assembler.open[sender] = nil return "drop" end
    if session.parts[part.index] then return "ignore" end
    session.parts[part.index] = part.rows
    session.count = session.count + 1
    session.last = now
    if session.count < session.total then return "partial" end
    local rows = {}
    for index = 1, session.total do
        for id, row in pairs(session.parts[index]) do
            if rows[id] then assembler.open[sender] = nil return "drop" end
            rows[id] = row
        end
    end
    local n = 0
    for _ in pairs(rows) do n = n + 1 end
    if n > Totems.MAX_ROWS then assembler.open[sender] = nil return "drop" end
    assembler.open[sender] = nil
    assembler.last[sender] = session.rev
    return "done", {rev = session.rev, rows = rows}
end

----------------------------------------------------------------------------------------------
-- Controller. deps:
--   roster()  in_raid, members, info  (the shape of Client.read_roster: members have name, realm, class, subgroup, rank, online)
--   send(body) true when the game took the message (the RAID channel of the Raid Tools prefix)
--   locked()  true while the game blocks addon messages
--   now()     seconds for pacing   clock()  whole seconds, the same for all players
-- A saved plan is valid only for the same player and raid leader.
----------------------------------------------------------------------------------------------

function Totems.new(deps)
    local t = {draft = {}, live = nil, assembler = Totems.new_assembler(), out = nil, last_rev = 0}

    local function restore(parts)
        if type(parts) ~= "table" or #parts < 1 or #parts > 12 then return end
        local assembler = Totems.new_assembler()
        for index, body in ipairs(parts) do
            local status, plan = Totems.add_part(assembler, "saved", body, 0)
            if status == "done" and index == #parts then return plan.rows, plan.rev end
            if status ~= "partial" then return end
        end
    end

    local function save(at)
        if not deps.prefs or not t.leader then return end
        local live = t.live
        deps.prefs().totem_plan = {
            player = t.player, leader = t.leader, at = at or deps.clock(),
            draft = Totems.encode(1, t.draft),
            shared = live and Totems.encode(live.rev, live.plan),
            publisher = live and live.publisher,
        }
    end

    local function bind(snap)
        if not deps.prefs or not snap.leader or not snap.by_id[snap.self_id] then return end
        if t.leader and t.player == snap.self_id then
            t.leader = snap.leader
            return
        end
        t.leader, t.player = snap.leader, snap.self_id
        t.live, t.out, t.draft, t.assembler = nil, nil, {}, Totems.new_assembler()
        t.request, t.attempts = snap.shamans[snap.self_id] ~= nil, 0
        local saved = deps.prefs().totem_plan
        deps.prefs().totem_plan = nil
        if type(saved) ~= "table" or saved.player ~= t.player or saved.leader ~= t.leader then return end
        local now = deps.clock()
        if type(saved.at) ~= "number" or saved.at <= 0 or saved.at > now or now - saved.at >= 43200 then return end
        local plan, rev = restore(saved.shared)
        local publisher = snap.by_id[saved.publisher]
        if plan and publisher and (publisher.rank == 1 or publisher.rank == 2) then
            t.live = {publisher = saved.publisher, rev = rev, plan = plan}
            t.assembler.last[saved.publisher] = rev
            if saved.publisher == t.player then t.last_rev, t.request = rev, nil end
        end
        if snap.can_edit then t.draft = restore(saved.draft) or {} end
        deps.prefs().totem_plan = saved
    end

    -- The roster now. Drops each plan that no longer fits the raid.
    local function snapshot()
        local in_raid, members, info = deps.roster()
        info = type(info) == "table" and info or {}
        local snap = {in_raid = in_raid == true, shamans = {}, by_id = {}, self_realm = info.self_realm, self_id = nil}
        if snap.in_raid then
            snap.self_id = Totems.identity(info.self_name, nil, info.self_realm)
            for _, member in ipairs(members or {}) do
                local id = Totems.identity(member.name, member.realm, info.self_realm)
                if id then
                    snap.by_id[id] = member
                    if member.rank == 2 then snap.leader = id end
                    if member.class == "SHAMAN" then snap.shamans[id] = member end
                end
            end
            local me = snap.by_id[snap.self_id]
            snap.can_edit = me ~= nil and (me.rank == 1 or me.rank == 2)
        end
        if not snap.in_raid then
            if deps.prefs and t.leader then deps.prefs().totem_plan = nil end
            t.leader, t.request = nil, nil
            t.draft, t.live, t.out, t.send_failed = {}, nil, nil, nil
            t.assembler = Totems.new_assembler()
            return snap
        end
        bind(snap)
        if not snap.can_edit then t.out, t.send_failed, t.draft = nil, nil, {} end
        for id in pairs(t.draft) do if not snap.shamans[id] then t.draft[id] = nil end end
        local live = t.live
        if live then
            local publisher = snap.by_id[live.publisher]
            if not publisher or (publisher.rank ~= 1 and publisher.rank ~= 2) then
                t.live = nil
            else
                for id in pairs(live.plan) do if not snap.shamans[id] then live.plan[id] = nil end end
            end
        end
        for sender in pairs(t.assembler.open) do if not snap.by_id[sender] then t.assembler.open[sender] = nil end end
        return snap
    end
    t.refresh = function()
        snapshot()
        local saved = deps.prefs and deps.prefs().totem_plan
        if type(saved) == "table" then save(saved.at) end
    end

    local function display_name(snap, id)
        local member = snap.by_id[id]
        return member and member.name or id
    end

    -- What the viewer sees. A lead edits the draft. All players can read the shared plan.
    -- groups: one entry for each subgroup that has a shaman, in group order, with the shamans in name order.
    function t:state()
        local snap = snapshot()
        local view = {in_raid = snap.in_raid, can_edit = snap.can_edit == true, groups = {}, shared_by = nil,
            dirty = false, sending = t.out ~= nil}
        if not snap.in_raid then return view end
        local live = t.live
        view.dirty = snap.can_edit and t:dirty() or false
        view.send_failed = t.send_failed
        if live then
            view.shared_by = display_name(snap, live.publisher)
        end
        local shown = snap.can_edit and t.draft or (live and live.plan) or {}
        local by_group, groups = {}, {}
        for id, member in pairs(snap.shamans) do
            local group = tonumber(member.subgroup) or 0
            if not by_group[group] then by_group[group] = {subgroup = group, shamans = {}}; groups[#groups + 1] = by_group[group] end
            local picks, shared = shown[id] or {}, live and live.plan[id] or {}
            local row = {id = id, name = member.name, realm = member.realm, subgroup = group, online = member.online ~= false,
                rank = member.rank or 0, mine = id == snap.self_id, picks = picks, shared = shared, changed = false}
            for _, element in ipairs(Totems.ELEMENTS) do
                if picks[element.key] ~= shared[element.key] then row.changed = true end
            end
            local list = by_group[group].shamans
            list[#list + 1] = row
        end
        table.sort(groups, function(a, b) return a.subgroup < b.subgroup end)
        for _, group in ipairs(groups) do
            table.sort(group.shamans, function(a, b)
                if a.name ~= b.name then return a.name:lower() < b.name:lower() end
                return a.id < b.id
            end)
        end
        view.groups = groups
        return view
    end

    -- The own totems from the shared plan, in element order: {{element, element_name, key, name}}. Empty when none.
    function t:mine()
        local snap = snapshot()
        local picks = snap.in_raid and t.live and snap.self_id and t.live.plan[snap.self_id] or nil
        local out = {}
        for _, element in ipairs(Totems.ELEMENTS) do
            local totem_row = picks and picks[element.key] and BY_KEY[element.key][picks[element.key]]
            if totem_row then out[#out + 1] = {element = element.key, element_name = element.name, key = totem_row.key, name = totem_row.name} end
        end
        return out
    end

    -- The draft differs from the shared plan.
    function t:dirty() return not same_plan(t.draft, t.live and t.live.plan or {}) end

    local function edit_check(snap)
        if not snap.in_raid then return "You are not in a raid." end
        if not snap.can_edit then return "Only the raid lead and assistants can set totems." end
    end

    -- Sets one totem, or clears it with key nil. Returns true, or false and one short sentence.
    function t:set(id, element, key)
        local snap = snapshot()
        local err = edit_check(snap)
        if err then return false, err end
        if not BY_KEY[element] then return false, "Unknown element." end
        if not snap.shamans[id] then return false, "That shaman is not in the raid." end
        if key ~= nil and not BY_KEY[element][key] then return false, "Choose a totem for " .. ELEMENT_NAME[element] .. "." end
        local row = t.draft[id] or {}
        row[element] = key
        t.draft[id] = next(row) and row or nil
        save()
        return true
    end

    -- Clears one element, or every element of the shaman when element is nil.
    function t:clear(id, element)
        if element == nil then
            local snap = snapshot()
            local err = edit_check(snap)
            if err then return false, err end
            t.draft[id] = nil
            save()
            return true
        end
        return t:set(id, element, nil)
    end

    function t:clear_all()
        local snap = snapshot()
        local err = edit_check(snap)
        if err then return false, err end
        t.draft = {}
        save()
        return true
    end

    -- Takes the shared plan as the draft. Returns true, or false and a sentence.
    function t:load_shared()
        local snap = snapshot()
        local err = edit_check(snap)
        if err then return false, err end
        if not t.live then return false, "Nobody shared a totem plan." end
        t.draft = copy_plan(t.live.plan)
        save()
        return true
    end

    -- Shares the draft with the raid. Keep the previous plan until the game accepts every part.
    local function share(plan)
        local snap = snapshot()
        local err = edit_check(snap)
        if err then return false, err end
        plan = plan or t.draft
        local rev = math.max(deps.clock(), t.last_rev + 1)
        local bodies, reason = Totems.encode(rev, plan)
        if not bodies then return false, reason == "too_long" and "The plan is too long to send to the raid." or "The plan cannot be sent." end
        t.last_rev = rev
        t.send_failed = nil
        local pending = {publisher = snap.self_id, rev = rev, plan = copy_plan(plan)}
        t.out = {pending = pending, bodies = bodies, index = 1, next_at = deps.now(), fails = 0, started = deps.now()}
        return true
    end

    function t:share() return share() end

    -- Demo time does not count against a live share. Other clients can discard an incomplete
    -- plan during the pause, so restart a partial send with the original picks and a new revision.
    function t:pause_share(paused)
        local q = t.out
        if not q then return end
        local now = deps.now()
        if paused then
            q.paused_at = q.paused_at or now
        elseif q.paused_at then
            local elapsed = now - q.paused_at
            q.paused_at = nil
            q.started, q.next_at = q.started + elapsed, q.next_at + elapsed
            if q.index > 1 then
                local rev = math.max(deps.clock(), t.last_rev + 1)
                local bodies = Totems.encode(rev, q.pending.plan)
                if not bodies then t.out, t.send_failed = nil, true; return end
                q.bodies, q.index, q.last_ok = bodies, 1, nil
                q.pending.rev, t.last_rev = rev, rev
            end
        end
    end

    -- Sends the parts, one at a time. Waits in a chat lockdown and backs off when the game refuses a part.
    function t:tick(now)
        Totems.prune(t.assembler, now)
        if t.request and not t.out and not deps.locked() and (not t.ask_at or now >= t.ask_at) then
            t.ask_at = now + 10
            t.attempts = (t.attempts or 0) + 1
            if deps.send("A0") or t.attempts >= 3 then t.request = nil end
        end
        local q = t.out
        if not q or q.paused_at then return end
        if now - q.started > Totems.TOTAL_SECONDS or (q.last_ok and now - q.last_ok > Totems.IDLE_SECONDS) then
            t.out, t.send_failed = nil, true
            return
        end
        if deps.locked() or now < q.next_at then return end
        if not snapshot().can_edit then return end
        if deps.send(q.bodies[q.index]) then
            q.last_ok, q.fails, q.next_at = now, 0, now + 0.35
            q.index = q.index + 1
            if q.index > #q.bodies then t.live, t.out = q.pending, nil; save() end
        else
            q.fails = q.fails + 1
            q.next_at = now + 1.5
            if q.fails >= 8 then t.out, t.send_failed = nil, true end
        end
    end

    -- A message from the RAID channel. The sender must be the raid lead or an assistant in the roster now.
    -- Returns nil when nothing changed, else {from, mine}: the name of the sender and the own totems (see t:mine()).
    function t:on_message(body, channel, sender)
        if channel ~= "RAID" or type(body) ~= "string" or (body ~= "A0" and body:sub(1, 3) ~= "A1|") then return nil end
        local snap = snapshot()
        if not snap.in_raid then return nil end
        local id = Totems.sender_identity(sender, snap.self_realm)
        local member = id and snap.by_id[id]
        -- A sender with no realm, when the realm of the player is unknown, matches the same short name.
        if not member and id and (snap.self_realm or "") == "" and sender:find("-", 1, true) then
            id = Totems.identity(sender:match("^([^%-]+)"), nil, nil)
            member = id and snap.by_id[id]
        end
        if body == "A0" then
            local now = deps.now()
            if member and id ~= snap.self_id and t.live and t.live.publisher == snap.self_id and not t.out
                and (not t.reply_at or now >= t.reply_at) then
                t.reply_at = now + 10
                share(t.live.plan)
            end
            return
        end
        if not member or id == snap.self_id or (member.rank ~= 1 and member.rank ~= 2) then return nil end
        local status, plan = Totems.add_part(t.assembler, id, body, deps.now())
        if status ~= "done" then return nil end
        local keep_draft = snap.can_edit and t:dirty()
        local shared = {}
        for row_id, row in pairs(plan.rows) do if snap.shamans[row_id] then shared[row_id] = row end end
        t.out, t.send_failed = nil, nil
        t.request = nil
        local previous = t.live and t.live.plan[snap.self_id]
        local current = shared[snap.self_id]
        local changed = false
        for _, element in ipairs(Totems.ELEMENTS) do
            if (previous and previous[element.key]) ~= (current and current[element.key]) then changed = true end
        end
        t.live = {publisher = id, rev = plan.rev, plan = shared}
        -- A lead with unshared work keeps it. Load shared takes the new plan.
        if snap.can_edit and not keep_draft then t.draft = copy_plan(shared) end
        save()
        return {from = member.name, mine = t:mine(), mine_changed = changed, kept_draft = keep_draft == true}
    end

    return t
end

if type(ns) == "table" then ns.Totems = Totems end
return Totems
