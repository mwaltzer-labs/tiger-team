-- SavedVariables store, frozen outbox, 5-minute-slot attendance, live claims window,
-- raider claim window, loot batch, and local ledger state.
-- Pure Lua 5.1, zero WoW API calls.
local _, ns = ...
local Rule = (type(ns) == "table" and ns.Rule) or assert(dofile("addon/TigerQuartermaster/Rule.lua"))

local Crafts = (type(ns) == "table" and ns.Crafts) or assert(dofile("addon/TigerQuartermaster/Crafts.lua"))
local Talents = (type(ns) == "table" and ns.Talents) or assert(dofile("addon/TigerQuartermaster/Talents.lua"))
local Gear = (type(ns) == "table" and ns.Gear) or assert(dofile("addon/TigerQuartermaster/Gear.lua"))
local Ledger = (type(ns) == "table" and ns.Ledger) or assert(dofile("addon/TigerQuartermaster/Ledger.lua"))

local Store = {}
local type, pairs, ipairs, math_max, math_ceil = type, pairs, ipairs, math.max, math.ceil

Store.DB_SCHEMA = 2
Store.DATA_SCHEMA = 3
Store.ADDON_VERSION = "0.16.1"
Store.DEFAULT_MAX_OUTBOX = 450
Store.DEFAULT_ROSTER_DEBOUNCE = 2
Store.ROSTER_PERIOD_SECONDS = 300
Store.ATTENDANCE_SLOT_SECONDS = 300
Store.ATTENDANCE_MAX_MINUTES = 120
Store.ATTENDANCE_PRESENT_MARGIN = 10
Store.AWARD_WINDOW_BEFORE = 1800 -- 30 minutes before raid start
Store.RAID_DEADLINE_AFTER = 6 * 3600 -- 6 hours after scheduled end (SYNC.md settlement deadline)
Store.GIVEN_DEDUP_SECONDS = 5
Store.CLAIM_WINDOW_SECONDS = 30
Store.ITEM_INFO_WAIT_SECONDS = 1.5
Store.OUTBOX_RETENTION_SECONDS = 30 * 86400 -- Rule 24: keep acked events for 30 days after acknowledgement.
Store.MAX_FLIGHT_TIMES = 200
Store.MIN_FLIGHT_SECONDS = 5
Store.MAX_FLIGHT_SECONDS = 1800
Store.MAX_FLIGHT_BASE_SECONDS = 2200

local ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"

local function copy_deep(value)
    if type(value) ~= "table" then return value end
    local out = {}
    for k, v in pairs(value) do
        out[k] = copy_deep(v)
    end
    return out
end

local function count_keys(tbl)
    local n = 0
    for _ in pairs(tbl) do n = n + 1 end
    return n
end

local function same_name(a, b)
    if type(a) ~= "string" or type(b) ~= "string" then return false end
    local la = Rule.lower_trim(Rule.strip_realm(a))
    local lb = Rule.lower_trim(Rule.strip_realm(b))
    return la ~= "" and la == lb
end

local function compare_events(a, b)
    local at_a = tonumber(a and a.at) or 0
    local at_b = tonumber(b and b.at) or 0
    if at_a ~= at_b then return at_a < at_b end
    return (tonumber(a and a.seq) or 0) < (tonumber(b and b.seq) or 0)
end

-- Two fresh installs can start in the same second, so the id mixes a counter and
-- runtime values with the seed. opts.install_clock is the game clock that Main reads and
-- opts.install_entropy replaces the random value in tests. Store reads no game global.
local install_serial = 0

local function finite_number(value)
    return type(value) == "number" and value == value and value ~= math.huge and value ~= -math.huge
end

local function install_entropy(clock)
    install_serial = install_serial + 1
    local ok, random = pcall(math.random, 0, 2147483646)
    if not ok or not finite_number(random) then random = 0 end
    clock = finite_number(clock) and math.floor(clock * 1000) or 0
    return (install_serial * 104729 + clock + random) % 2147483647
end

local function make_install_id(seed, entropy, clock)
    local chars = {}
    local state = ((tonumber(seed) or 1795651200) + (tonumber(entropy) or install_entropy(clock)) * 31) % 2147483647
    if state <= 0 then state = 1337 end
    local len = #ID_ALPHABET
    for i = 1, 20 do
        state = (state * 48271 + i * 7919) % 2147483647
        local idx = (state % len) + 1
        chars[i] = ID_ALPHABET:sub(idx, idx)
    end
    return table.concat(chars)
end

-- Raid Tools modules share one account-level switch table.
Store.MODULES = {
    {name = "strategy", label = "Boss strategy", default = true},
    {name = "lead_bar", label = "Lead bar (raid lead and assistants)", default = true},
    {name = "timers", label = "Raid timers (pull, break, custom, fight)", default = true},
    {name = "pull_check", label = "Pull check (buffs, consumables, resistances, durability)", default = true},
    {name = "gear_check", label = "Gear check and My gear (items, enchants, repairs)", default = true},
    {name = "cooldowns", label = "Cooldown bars (battle res, defensives, utility)", default = true},
    {name = "recap", label = "Fight recap (pulls, kills, wipes, deaths)", default = true},
    {name = "groups", label = "Raid groups, invites and totems", default = true},
}

function Store.module_enabled(db, name)
    for _, module in ipairs(Store.MODULES) do
        if module.name == name then
            if type(db) == "table" and type(db.modules) == "table" then
                local value = db.modules[name]
                if type(value) == "boolean" then return value end
            end
            return module.default
        end
    end
    return false
end

function Store.set_module(db, name, enabled)
    if type(db) ~= "table" or type(enabled) ~= "boolean" then return false end
    for _, module in ipairs(Store.MODULES) do
        if module.name == name then
            if type(db.modules) ~= "table" then db.modules = {} end
            db.modules[name] = enabled
            return true
        end
    end
    return false
end

Store.HUD_WINDOWS = {"strategy", "cooldowns", "timers", "totems", "lead_bar"}
Store.HUD_BG_DEFAULT = 75
Store.HUD_OUTLINES = {auto = true, always = true, none = true}

local VALID_FRAME_POINTS = {
    CENTER = true, TOP = true, BOTTOM = true, LEFT = true, RIGHT = true,
    TOPLEFT = true, TOPRIGHT = true, BOTTOMLEFT = true, BOTTOMRIGHT = true,
}

local function clean_frame_pos(raw)
    if type(raw) ~= "table" then return nil end
    if not VALID_FRAME_POINTS[raw.point] then return nil end
    local rel = raw.rel == nil and raw.point or raw.rel
    if not VALID_FRAME_POINTS[rel] then return nil end
    if not finite_number(raw.x) or not finite_number(raw.y) then return nil end
    if math.abs(raw.x) > 10000 or math.abs(raw.y) > 10000 then return nil end
    return {point = raw.point, rel = rel, x = raw.x, y = raw.y}
end

Store.clean_frame_pos = clean_frame_pos

local function clamp_bg(value)
    return math.max(0, math.min(100, math.floor(value / 5 + 0.5) * 5))
end

local function default_ui(existing)
    local ui = type(existing) == "table" and existing or {}
    if type(ui.point) ~= "string" then ui.point = "CENTER" end
    if type(ui.x) ~= "number" then ui.x = 0 end
    if type(ui.y) ~= "number" then ui.y = 0 end
    ui.height = nil
    if not finite_number(ui.scale) or ui.scale < 0.5 or ui.scale > 2.5 then
        ui.scale = nil
    else
        ui.scale = math.max(0.8, math.min(1.4, math.floor(ui.scale * 20 + 0.5) / 20))
    end
    if not finite_number(ui.raid_scale) or not (ui.raid_scale >= 0.8 and ui.raid_scale <= 1.6) then ui.raid_scale = nil end
    ui.hud_bg = finite_number(ui.hud_bg) and clamp_bg(ui.hud_bg) or Store.HUD_BG_DEFAULT
    local wbg = {}
    if type(ui.window_bg) == "table" then
        for _, key in ipairs(Store.HUD_WINDOWS) do
            local v = ui.window_bg[key]
            if finite_number(v) then wbg[key] = clamp_bg(v) end
        end
    end
    ui.window_bg = wbg
    if type(ui.font_face) ~= "string" or ui.font_face == "" then ui.font_face = nil end
    if not Store.HUD_OUTLINES[ui.hud_outline] then ui.hud_outline = "auto" end
    if type(ui.strategy_frame) == "table" and ui.strategy_frame.look ~= 4 then
        local sf = ui.strategy_frame
        local old_v2 = sf.look ~= 2 and sf.look ~= 3
        local old_v3 = sf.look ~= 3
        local old_bg = sf.bg == nil
            or (old_v2 and (sf.bg == 0 or sf.bg == 55 or sf.bg == 45))
            or (old_v3 and sf.look == 2 and sf.bg == 45)
        local old_scale = sf.scale == nil or (old_v2 and finite_number(sf.scale) and math.abs(sf.scale - 1.3) < 0.01)
        local migrated_bg = old_bg and Store.HUD_BG_DEFAULT or (finite_number(sf.bg) and clamp_bg(sf.bg) or Store.HUD_BG_DEFAULT)
        if migrated_bg ~= Store.HUD_BG_DEFAULT then
            ui.window_bg.strategy = migrated_bg
        else
            ui.window_bg.strategy = nil
        end
        sf.bg = migrated_bg
        if old_scale then sf.scale = 1 end
        if old_v2 and sf.font_px == 13 then
            sf.font_px = ({11, 13, 16})[sf.text_size] or 12
        end
        sf.look = 4
    end
    if type(ui.disable_tt) ~= "boolean" then ui.disable_tt = nil end
    if type(ui.flight_news) ~= "boolean" then ui.flight_news = true end
    if type(ui.flight_timer) ~= "boolean" then ui.flight_timer = true end
    if type(ui.flight_land_early) ~= "boolean" then ui.flight_land_early = true end
    ui.flight_bar_pos = clean_frame_pos(ui.flight_bar_pos)
    if type(ui.auto_open) ~= "boolean" then ui.auto_open = true end
    if type(ui.auto_close) ~= "boolean" then ui.auto_close = true end
    -- LibDBIcon's saved table. The old minimap_angle and minimap_hidden move into it once.
    local mm = type(ui.minimap) == "table" and ui.minimap or {}
    ui.minimap = mm
    if type(mm.minimapPos) ~= "number" then mm.minimapPos = (type(ui.minimap_angle) == "number" and ui.minimap_angle or 220) % 360 end
    if type(mm.hide) ~= "boolean" then mm.hide = ui.minimap_hidden == true end
    ui.minimap_angle, ui.minimap_hidden = nil, nil
    return ui
end

local function valid_install_id(value)
    return type(value) == "string" and #value >= 16 and value:match("^[%w_%-]+$") ~= nil
end

-- Error reports: a short list the uploader may send. It never holds raw errors, ids, names or chat.
-- db.diagnostic_details holds the evidence of each kept row under version .. "|" .. context. It has fixed fields and
-- fixed word lists only. The uploader sends it as it is. db.diagnostic_times keeps the clock of each row on this PC.
Store.MAX_DIAGNOSTICS = 8
local DIAGNOSTIC_CODE = "addon_action_failed"
local DIAGNOSTIC_NAMES = {
    action = true, slash = true, minimap = true, OnUpdate = true, raid_tools_tick = true, raid_tools_event = true,
    ui_callback = true, ui_setup = true, startup = true,
}

local function word_set(list)
    local set = {}
    for i = 1, #list do set[list[i]] = true end
    return set
end

local DETAIL_SCHEMA = 2
local DETAIL_MAX_COUNT = 1000000
local DETAIL_MAX_SPAN = 31536000
local DETAIL_CATEGORY = word_set({"secret_value", "combat_lockdown", "nil_index", "nil_call", "bad_arg", "compare_err",
    "arithmetic_err", "concat_err", "length_err", "sort_err", "stack_overflow", "script_timeout", "setup_failed", "unknown"})
local DETAIL_SITE = word_set({"loot_target_guid", "cooldown_target", "craft_scan", "strategy_load", "news_popup",
    "update_popup", "claim_view", "combat_bar", "startup", "other"})
local DETAIL_SCRIPT = word_set({"OnClick", "OnShow", "OnHide", "OnDragStop", "OnEvent", "OnEnter", "OnLeave", "OnMouseDown",
    "OnMouseUp", "OnValueChanged", "OnTextChanged", "OnDragStart", "OnLoad", "OnSizeChanged", "OnKeyDown", "OnMouseWheel",
    "OnEnterPressed", "OnEscapePressed", "OnCheckButtonClicked",
    "OnCursorChanged", "OnEditFocusGained", "OnEditFocusLost", "OnKeyUp", "OnTabPressed"})
local DETAIL_FAMILY = word_set({"loot", "crafts", "calendar", "orders", "strategy", "raid", "settings", "trade", "claims",
    "sync", "other"})
local DETAIL_ENUM = {
    group = word_set({"solo", "party", "raid"}),
    role = word_set({"raider", "officer", "idle"}),
    lootMethod = word_set({"freeforall", "roundrobin", "master", "group", "needbeforegreed", "personalloot", "unknown"}),
    instance = word_set({"none", "party", "raid", "pvp", "arena", "scenario", "unknown"}),
    panel = word_set({"closed", "loot", "raid", "crafts", "strategy", "calendar", "orders", "settings", "other"}),
}
local DETAIL_FLAGS = {"combat", "encounter", "chatLocked", "lootOpen", "synced", "secretApi", "modernAuras", "partyLoot",
    "modernCraft"}
local DETAIL_SIZE = word_set({1, 5, 10, 25, 40})

local function count_in(value, low, high)
    if type(value) ~= "number" or value ~= value or value < low or value > high then return nil end
    return math.floor(value)
end

-- "NAME" or "NAME@File.lua:12" with a game event or a named addon entry point. A bad file part is dropped.
local function diagnostic_context(text)
    if type(text) ~= "string" or #text > 80 then return nil end
    local at = text:find("@", 1, true)
    local name = at and text:sub(1, at - 1) or text
    if not (DIAGNOSTIC_NAMES[name] or (#name <= 40 and name:match("^[A-Z][A-Z0-9_]*$"))) then return nil end
    local file, line = (at and text:sub(at + 1) or ""):match("^([A-Za-z][A-Za-z0-9_]*%.lua):([1-9]%d*)$")
    if file and #line <= 5 then return name .. "@" .. file .. ":" .. line end
    return name
end

-- A trigger is a label of the list above, a game event, a script name or a family of actions.
local function detail_trigger(value)
    if type(value) ~= "string" then return nil end
    if DIAGNOSTIC_NAMES[value] or DETAIL_SCRIPT[value] or DETAIL_FAMILY[value] then return value end
    return #value <= 40 and value:match("^[A-Z][A-Z0-9_]*$") and value or nil
end

local function detail_stack(list)
    if type(list) ~= "table" then return nil end
    local out = {}
    for i = 1, #list do
        local entry = list[i]
        local file, line = (type(entry) == "string" and #entry <= 40 and entry or ""):match("^([A-Za-z][A-Za-z0-9_]*%.lua):([1-9]%d*)$")
        if file and #line <= 5 then out[#out + 1] = file .. ":" .. line end
        if #out == 6 then break end
    end
    return #out > 0 and out or nil
end

local function detail_trail(list)
    if type(list) ~= "table" then return nil end
    local out = {}
    for i = 1, #list do
        local entry = list[i]
        local event = type(entry) == "table" and detail_trigger(entry.event)
        local ago = type(entry) == "table" and count_in(entry.ago, 0, 3600)
        if event and ago then out[#out + 1] = {event = event, ago = ago} end
        if #out == 8 then break end
    end
    return #out > 0 and out or nil
end

-- The detail with the fixed fields only, or nil when the category or site is not on the list.
function Store.diagnostic_site(site)
    if site == "claim_retry" then return "combat_bar" end
    return site
end

local function clean_detail(raw)
    if type(raw) ~= "table" or not DETAIL_CATEGORY[raw.category] or not DETAIL_SITE[raw.site] then return nil end
    local hits = count_in(raw.hits, 1, DETAIL_MAX_COUNT) or 1
    local detail = {
        schema = DETAIL_SCHEMA, category = raw.category, site = raw.site, hits = hits,
        sessions = math.min(count_in(raw.sessions, 1, DETAIL_MAX_COUNT) or 1, hits),
        span = count_in(raw.span, 0, DETAIL_MAX_SPAN) or 0,
        trigger = detail_trigger(raw.trigger), stack = detail_stack(raw.stack), trail = detail_trail(raw.trail),
        build = count_in(raw.build, 1, 99999999), interface = count_in(raw.interface, 1, 99999999),
        size = DETAIL_SIZE[raw.size] and raw.size or nil,
    }
    for _, flag in ipairs(DETAIL_FLAGS) do
        if type(raw[flag]) == "boolean" then detail[flag] = raw[flag] end
    end
    for field, set in pairs(DETAIL_ENUM) do
        if set[raw[field]] then detail[field] = raw[field] end
    end
    return detail
end

-- Keep QA counters separate so older uploaders can still read the full error detail.
local QA_FIELDS = {"seconds", "frames", "stalls", "frame_max_ms", "events", "slow_events", "slow_max_ms",
    "restricted", "messages_in", "messages_out", "memory_high_kb"}
local function qa_counts(raw)
    if type(raw) ~= "table" then return nil end
    local out = {}
    for _, field in ipairs(QA_FIELDS) do
        local n = count_in(raw[field], 0, 100000000)
        if not n or n ~= raw[field] then return nil end
        out[field] = n
    end
    return out
end

function Store.diagnostics_enabled(db)
    return type(db) == "table" and db.diagnostics_disabled ~= true
end

local function clean_times(raw)
    local first = type(raw) == "table" and count_in(raw.first, 0, 4102444800)
    local last = type(raw) == "table" and count_in(raw.last, 0, 4102444800)
    if not first or not last or last < first then return nil end
    return {first = first, last = last}
end

-- Keeps the valid distinct records (at most 8), rebuilt with the three fields only. A detail stays only for a kept
-- record. An opt-out removes the list and the details.
function Store.clean_diagnostics(db)
    if db.diagnostics_disabled ~= true then db.diagnostics_disabled = nil end
    if db.diagnostics_disabled then
        db.diagnostics, db.diagnostic_details, db.diagnostic_times, db.diagnostic_qa = nil, nil, nil, nil
        return
    end
    local kept, seen, details, times = {}, {}, {}, {}
    local qa
    local old_details = type(db.diagnostic_details) == "table" and db.diagnostic_details or {}
    local old_times = type(db.diagnostic_times) == "table" and db.diagnostic_times or {}
    if type(db.diagnostics) == "table" then
        for i = 1, #db.diagnostics do
            local rec = db.diagnostics[i]
            local context = type(rec) == "table" and rec.code == DIAGNOSTIC_CODE and Rule.is_update_version(rec.version)
                and diagnostic_context(rec.context)
            local key = context and rec.version .. "|" .. context
            if key and not seen[key] and #kept < Store.MAX_DIAGNOSTICS then
                seen[key] = true
                kept[#kept + 1] = {version = rec.version, code = DIAGNOSTIC_CODE, context = context}
                details[key] = clean_detail(old_details[key])
                times[key] = details[key] and clean_times(old_times[key]) or nil
                local sample = details[key] and type(db.diagnostic_qa) == "table" and qa_counts(db.diagnostic_qa[key])
                if sample then
                    qa = qa or {}
                    qa[key] = sample
                end
            end
        end
    end
    db.diagnostics, db.diagnostic_details, db.diagnostic_times, db.diagnostic_qa = kept, details, times, qa
end

-- Each UI load has a new table. Count the first hit per clock without saving a session ID.
local counted = setmetatable({}, {__mode = "k"})
local function count_hit(db, key, now)
    local detail = db.diagnostic_details[key]
    if not detail then return end
    local times = db.diagnostic_times[key]
    now = count_in(now, 0, 4102444800)
    if not times then
        local at = now or 0
        times = {first = math.max(0, at - detail.span), last = at}
        db.diagnostic_times[key] = times
    end
    detail.hits = math.min(detail.hits + 1, DETAIL_MAX_COUNT)
    if not counted[times] then
        counted[times] = true
        detail.sessions = math.min(detail.sessions + 1, detail.hits, DETAIL_MAX_COUNT)
    end
    if now then
        times.first, times.last = math.min(times.first, now), math.max(times.last, now)
        detail.span = math.min(times.last - times.first, DETAIL_MAX_SPAN)
    end
end

-- Return true for a new record. On a repeat the caller can supply a new snapshot
-- or return nil to keep the existing evidence and update only the counters.
function Store.record_diagnostic(db, version, code, context, evidence, now)
    if not Store.diagnostics_enabled(db) or code ~= DIAGNOSTIC_CODE or not Rule.is_update_version(version) then return false end
    context = diagnostic_context(context)
    if not context then return false end
    if type(db.diagnostics) ~= "table" then db.diagnostics = {} end
    if type(db.diagnostic_details) ~= "table" then db.diagnostic_details = {} end
    if type(db.diagnostic_times) ~= "table" then db.diagnostic_times = {} end
    if type(db.diagnostic_qa) ~= "table" then db.diagnostic_qa = nil end
    local key = version .. "|" .. context
    local fresh = true
    for i = 1, #db.diagnostics do
        local rec = db.diagnostics[i]
        if rec.version == version and rec.context == context then
            fresh = false
            break
        end
    end
    if fresh then
        if #db.diagnostics >= Store.MAX_DIAGNOSTICS then
            local old = table.remove(db.diagnostics, 1)
            local old_key = old.version .. "|" .. old.context
            db.diagnostic_details[old_key], db.diagnostic_times[old_key] = nil, nil
            if db.diagnostic_qa then db.diagnostic_qa[old_key] = nil end
        end
        db.diagnostics[#db.diagnostics + 1] = {version = version, code = DIAGNOSTIC_CODE, context = context}
    end
    local previous = db.diagnostic_details[key]
    if type(evidence) == "function" then
        local ok, value = pcall(evidence, previous, db.diagnostic_qa and db.diagnostic_qa[key])
        evidence = ok and value or nil
    end
    local detail = clean_detail(evidence)
    if detail then
        if previous and previous.category == detail.category and previous.site == detail.site then
            detail.hits, detail.sessions, detail.span = previous.hits, previous.sessions, previous.span
        else
            detail.hits, detail.sessions, detail.span = 0, 0, 0
            db.diagnostic_times[key] = nil
        end
        db.diagnostic_details[key] = detail
        local sample = qa_counts(evidence.qa)
        if sample then db.diagnostic_qa = db.diagnostic_qa or {} end
        if db.diagnostic_qa then db.diagnostic_qa[key] = sample end
    end
    count_hit(db, key, now)
    return fresh
end

function Store.set_diagnostics(db, enabled)
    if enabled then
        db.diagnostics_disabled = nil
        if type(db.diagnostics) ~= "table" then db.diagnostics = {} end
    else
        db.diagnostics_disabled = true
        db.diagnostics, db.diagnostic_details, db.diagnostic_times, db.diagnostic_qa = nil, nil, nil, nil
    end
end

function Store.unacked_outbox_count(db)
    if type(db) ~= "table" or type(db.outbox) ~= "table" then return 0 end
    local acked = type(db.acked_seq) == "number" and db.acked_seq or 0
    local n = 0
    for i = 1, #db.outbox do
        local ev = db.outbox[i]
        if type(ev) == "table" and type(ev.seq) == "number" and ev.seq > acked then
            n = n + 1
        end
    end
    return n
end

-- The changes that wait outside the outbox: calendar and work order commands, saved order requests and profession
-- updates. Gives one sorted key for each. It only reads, so it is safe on a save that did not load.
function Store.queued_changes(db)
    local keys = {}
    if type(db) ~= "table" then return keys end
    for _, queue in ipairs({{"calendar", "queue", "id"}, {"orders", "queue", "id"}, {"orders", "pending", "at"}, {"crafts", "pending", "hash"},
        {"ledger", "queue", "id"}, {"strategies", "queue", "id"}, {"bounties", "queue", "id"}, {"guild_bank", "queue", "id"},
        {"bench", "queue", "command_id"}, {"lockouts", "queue", "character_name"}}) do
        local owner = db[queue[1]]
        local list = type(owner) == "table" and owner[queue[2]]
        if type(list) == "table" then
            for key, row in pairs(list) do
                keys[#keys + 1] = table.concat({queue[1], queue[2], tostring(key), tostring(type(row) == "table" and row[queue[3]])}, ":")
            end
        end
    end
    table.sort(keys)
    return keys
end

-- Rule 24: single outbox prune rule.
-- Keeps every event until it is acknowledged for this install (ev.seq <= db.acked_seq)
-- AND for OUTBOX_RETENTION_SECONDS (30 days) after acknowledgement; only then prunes.
function Store.prune_outbox(db, now)
    if type(db) ~= "table" then return 0 end
    if type(db.outbox) ~= "table" then db.outbox = {} end
    if type(db.acked_at) ~= "table" then db.acked_at = {} end
    local acked = type(db.acked_seq) == "number" and db.acked_seq or 0
    local has_now = type(now) == "number" and now > 0
    local retention = Store.OUTBOX_RETENTION_SECONDS
    local kept = {}
    local kept_acked_at = {}
    local max_seq = acked
    local pruned = 0

    for i = 1, #db.outbox do
        local ev = db.outbox[i]
        if type(ev) == "table" and type(ev.seq) == "number" then
            if ev.seq > max_seq then max_seq = ev.seq end
            if ev.seq > acked then
                kept[#kept + 1] = ev
            else
                local ack_ts = tonumber(db.acked_at[ev.seq]) or tonumber(ev.acked_at)
                if ack_ts == nil and has_now then
                    ack_ts = now
                end
                local expired = has_now and ack_ts ~= nil and (now - ack_ts) >= retention
                if expired then
                    pruned = pruned + 1
                else
                    kept[#kept + 1] = ev
                    if ack_ts ~= nil then
                        kept_acked_at[ev.seq] = ack_ts
                    end
                end
            end
        end
    end

    db.outbox = kept
    db.acked_at = kept_acked_at
    if (db.next_seq or 1) <= max_seq then
        db.next_seq = max_seq + 1
    end
    return pruned
end

-- Rule 24: never drop an unacknowledged event, and never drop an acknowledged event younger than 30 days.
-- Any outbox cap applies only to acknowledged events at least OUTBOX_RETENTION_SECONDS (30 days) old.
local function cap_outbox(db, max_outbox, now)
    if type(db) ~= "table" or type(db.outbox) ~= "table" then return end
    if type(max_outbox) ~= "number" or max_outbox <= 0 then return end
    if #db.outbox <= max_outbox then return end
    if type(now) ~= "number" or now <= 0 then return end

    local acked = type(db.acked_seq) == "number" and db.acked_seq or 0
    local acked_at = type(db.acked_at) == "table" and db.acked_at or {}
    local retention = Store.OUTBOX_RETENTION_SECONDS

    while #db.outbox > max_outbox do
        local drop_idx = nil
        for i = 1, #db.outbox do
            local ev = db.outbox[i]
            local seq = type(ev) == "table" and tonumber(ev.seq) or nil
            if seq ~= nil and seq <= acked then
                local ack_ts = tonumber(acked_at[seq]) or tonumber(ev.acked_at)
                if ack_ts ~= nil and (now - ack_ts) >= retention then
                    drop_idx = i
                    break
                end
            end
        end
        if not drop_idx then break end
        local dropped = table.remove(db.outbox, drop_idx)
        if dropped and dropped.seq ~= nil and type(db.acked_at) == "table" then
            db.acked_at[dropped.seq] = nil
        end
    end
end

local function trim_nonempty(value)
    if type(value) ~= "string" then return nil end
    local s = value:match("^%s*(.-)%s*$")
    if s and s ~= "" then return s end
    return nil
end

local function humanize_record_category(raw)
    local s = trim_nonempty(raw)
    if not s then return "Record" end
    local low = s:lower()
    if low == "incident" or low == "incidents" then return "Incident" end
    if low == "bench" or low == "bench_mark" or low == "bench_marks" or low == "benched" then return "Bench" end
    if low == "correction" or low == "corrections" then return "Correction" end
    local clean = s:gsub("_+", " ")
    return clean:sub(1, 1):upper() .. clean:sub(2)
end

local function first_string_field(tbl, keys)
    for i = 1, #keys do
        local v = trim_nonempty(tbl[keys[i]])
        if v then return v end
    end
    return nil
end

local function fallback_record_summary(tbl)
    for k, v in pairs(tbl) do
        local tv = type(v)
        if type(k) == "string" and k ~= "kind" and k ~= "type" and k ~= "category"
            and k ~= "record_type" and k ~= "at" and k ~= "timestamp" and k ~= "created_at"
            and (tv == "string" or tv == "number" or tv == "boolean")
        then
            return "No details"
        end
    end
    return ""
end

local function normalize_one_record(entry, default_category)
    if type(entry) == "string" then
        local txt = trim_nonempty(entry)
        if not txt then return nil end
        local cat = default_category and humanize_record_category(default_category) or "Record"
        local line = default_category and ("[" .. cat .. "] " .. txt) or txt
        return {
            category = cat,
            subject = "",
            summary = txt,
            at = nil,
            when_text = nil,
            display_line = line,
            raw = txt,
        }
    end
    if type(entry) ~= "table" then return nil end

    local raw_cat = first_string_field(entry, { "kind", "type", "category", "record_type" }) or default_category
    local cat = humanize_record_category(raw_cat)
    local subject = first_string_field(entry, { "member", "player", "character", "name", "target", "who" }) or ""
    local summary = first_string_field(entry, {
        "summary", "reason", "note", "message", "text", "description", "title", "detail", "details", "label",
    }) or ""
    if subject == "" and summary == "" then
        summary = fallback_record_summary(entry)
    end
    if subject == "" and summary == "" then
        return nil
    end

    local at = tonumber(entry.at) or tonumber(entry.timestamp) or tonumber(entry.created_at)
    local when_text = first_string_field(entry, { "date", "when", "time" })

    if subject ~= "" and summary ~= "" then
        local low_sub = subject:lower()
        local low_sum = summary:lower()
        if low_sum == low_sub then
            summary = ""
        elseif low_sum:sub(1, #low_sub + 1) == low_sub .. ":" then
            summary = trim_nonempty(summary:sub(#low_sub + 2)) or ""
        elseif low_sum:sub(1, #low_sub + 3) == low_sub .. " - " then
            summary = trim_nonempty(summary:sub(#low_sub + 4)) or ""
        end
    end

    local body
    if subject ~= "" and summary ~= "" then
        body = subject .. ": " .. summary
    elseif subject ~= "" then
        body = subject
    else
        body = summary
    end
    local display_line = (raw_cat ~= nil) and ("[" .. cat .. "] " .. body) or body

    return {
        category = cat,
        subject = subject,
        summary = summary,
        at = at,
        when_text = when_text,
        display_line = display_line,
        raw = copy_deep(entry),
    }
end

-- Rule 24: tolerant read-only reader for optional Data.lua records (incidents, bench marks, corrections).
-- Ignores absent, empty, or malformed tables; accepts flat arrays or categorized maps.
function Store.normalize_records(raw_records)
    local out = {}
    if type(raw_records) ~= "table" then return out end

    local function push(entry, default_cat)
        local norm = normalize_one_record(entry, default_cat)
        if norm then
            out[#out + 1] = norm
        end
    end

    local array_len = #raw_records
    for i = 1, array_len do
        push(raw_records[i], nil)
    end

    local preferred = { "incidents", "bench_marks", "bench", "corrections" }
    local seen_keys = {}
    local function handle_key(k)
        seen_keys[k] = true
        local v = raw_records[k]
        if type(v) == "table" then
            if #v > 0 then
                for i = 1, #v do
                    push(v[i], k)
                end
            elseif next(v) ~= nil then
                push(v, k)
            end
        elseif type(v) == "string" then
            push(v, k)
        end
    end

    for i = 1, #preferred do
        local k = preferred[i]
        if raw_records[k] ~= nil then
            handle_key(k)
        end
    end

    local extra_keys = {}
    for k in pairs(raw_records) do
        if type(k) == "string" and not seen_keys[k] then
            extra_keys[#extra_keys + 1] = k
        end
    end
    table.sort(extra_keys)
    for i = 1, #extra_keys do
        handle_key(extra_keys[i])
    end

    return out
end

local function raid_window(data)
    if type(data) ~= "table" or type(data.raid) ~= "table" then return nil, nil, nil end
    local s, e = data.raid.starts_at, data.raid.ends_at
    if type(s) ~= "number" or type(e) ~= "number" or e <= s then return nil, nil, nil end
    local win_min = math.min(Store.ATTENDANCE_MAX_MINUTES, math.floor((e - s) / 60))
    return s, e, win_min
end

-- Rule 15: loot after the scheduled raid end uses normal rules and credit; only attendance stops at ends_at.
local function in_data_raid_window(data, at)
    local s, e = raid_window(data)
    if not s or not e then return true end
    if type(at) ~= "number" then return false end
    return at >= (s - Store.AWARD_WINDOW_BEFORE)
end

-- The raid and the package of a Data.lua. Two crews can raid at the same time, so every raid event names both.
local function package_stamp(data)
    if type(data) ~= "table" or type(data.raid) ~= "table" then return nil, nil end
    local raid_id = tonumber(data.raid.id)
    if raid_id == nil or raid_id <= 0 or raid_id ~= math.floor(raid_id) then return nil, nil end
    local package_id = type(data.package_id) == "string" and data.package_id ~= "" and data.package_id or nil
    return raid_id, package_id
end

local RAID_EVENT_KINDS = {
    roster = true, claims = true, handoff = true, loot_seen = true, award = true, given = true, raid_end = true,
    chain_start = true, chain_offer = true, chain_reply = true, chain_timeout = true, chain_exhausted = true, chain_fail = true,
}

-- An event of another raid is never replayed. An older event with no raid_id follows the time window only.
local function event_in_package(data, ev)
    local raid_id = package_stamp(data)
    if raid_id == nil then return true end
    local event_raid = tonumber(ev.raid_id)
    return event_raid == nil or event_raid == raid_id
end

-- The scope that makes a fallback loot key unique across installs and raids.
function Store.loot_scope(state)
    local install = state and state.db and state.db.install_id
    if type(install) ~= "string" or install == "" then return nil end
    local raid_id = package_stamp(state.data)
    return raid_id and (install .. "-" .. tostring(raid_id)) or install
end

local function clean_members(members)
    local out = {}
    if type(members) ~= "table" then return out end
    for i = 1, #members do
        local m = members[i]
        if type(m) == "table" and type(m.name) == "string" and m.name ~= "" then
            out[#out + 1] = {
                name = Rule.strip_realm(m.name),
                class = type(m.class) == "string" and m.class or "UNKNOWN",
                online = m.online ~= false,
                zone = type(m.zone) == "string" and m.zone or "",
            }
        end
    end
    return out
end

local function roster_signature(members, names_only)
    if type(members) ~= "table" or #members == 0 then return "" end
    local rows = {}
    for i = 1, #members do
        local m = members[i]
        if type(m) == "table" and type(m.name) == "string" and m.name ~= "" then
            local name = Rule.lower_trim(Rule.strip_realm(m.name))
            rows[#rows + 1] = names_only and name or name .. ":" .. (m.online == true and "1" or "0")
        end
    end
    table.sort(rows)
    return table.concat(rows, ",")
end

local function sort_awards_in_saved_order(awards)
    local ordered = {}
    for i = 1, #awards do ordered[i] = awards[i] end
    table.sort(ordered, function(a, b)
        local oa = tonumber(a.order) or 0
        local ob = tonumber(b.order) or 0
        if oa ~= ob then return oa < ob end
        return tostring(a.slot_key or "") < tostring(b.slot_key or "")
    end)
    return ordered
end

local function is_resolved_status(st)
    return st == "given" or st == "confirmed" or st == "no_claims"
        or st == "wrong_recipient" or st == "undelivered"
end

local function is_terminal_delivery_status(st)
    return st == "given" or st == "wrong_recipient" or st == "confirmed" or st == "undelivered"
end

local function batch_id_for_slot(slot_key, boss)
    if type(slot_key) == "string" and slot_key ~= "" then
        local prefix = slot_key:match("^(.+):%d+$")
        if prefix and prefix ~= "" and not prefix:match("^loot%-") then
            return prefix
        end
    end
    local b = Rule.lower_trim(boss or "")
    if b ~= "" then return "boss:" .. b end
    return "batch:0"
end

local function item_copy_key(item_id, item_name)
    if type(item_id) == "number" and item_id > 0 then
        return "id:" .. tostring(item_id)
    end
    return "name:" .. Rule.lower_trim(item_name or "")
end

local function format_data_error(_err)
    return "Guild data is damaged. Run the uploader."
end

local function has_valid_data(state)
    return state.sync_status == "synced" and not state.data_invalid and state.data ~= nil
end

-- Rules 22 and 30: an optional run has no matching policy raid package and is a free roll.
function Store.has_policy_raid(state, now)
    if type(state) ~= "table" then return false end
    if state.role == "demo" then return true end
    if not has_valid_data(state) then return false end
    local raid = state.data and state.data.raid or nil
    if type(raid) ~= "table" then return false end
    if raid.optional == true or raid.is_optional == true then return false end
    if type(raid.id) ~= "number" or raid.id <= 0 then return false end
    local s, e = raid_window(state.data)
    if not s or not e then return false end
    if type(now) == "number" and now > 0 then
        if now < (s - Store.AWARD_WINDOW_BEFORE) or now > (e + Store.RAID_DEADLINE_AFTER) then
            return false
        end
    end
    return true
end

local function update_mode(state)
    if state.chain_walk and state.in_raid and state.authorized_writer then
        state.chain_walk.observed_writer = state.authorized_writer
    end
    if state.role == "demo" then
        state.mode = "demo"
    elseif state.role == "demo_raider" then
        state.mode = "raider"
    elseif not has_valid_data(state) then
        state.mode = "raider"
    elseif state.role == "deciding" then
        state.mode = "loot_master"
    elseif state.role == "following" then
        state.mode = "standin"
    else
        state.mode = "raider"
    end
end

local function can_write_outbox(state)
    return state.mode == "loot_master" or state.mode == "standin" or state.mode == "demo" or state.role == "deciding"
end

local function is_lm_mode(state)
    return state.mode == "loot_master" or state.mode == "demo"
end

local function build_changes_for_group(included_names, winner_name)
    if type(included_names) ~= "table" or #included_names < 2 or type(winner_name) ~= "string" then
        return nil
    end
    local n = #included_names
    local share = Rule.credit(1, n)
    local minus_one = Rule.credit(-1, 1)
    local wkey = Rule.lower_trim(winner_name)
    local changes = {}
    local found_winner = false
    for i = 1, n do
        local name = included_names[i]
        if Rule.lower_trim(name) == wkey then
            changes[name] = Rule.add_credit(share, minus_one)
            found_winner = true
        else
            changes[name] = share
        end
    end
    if not found_winner then return nil end
    return changes
end

local function fallback_raid_members(state, chars)
    if type(state.raid_members) == "table" and #state.raid_members > 0 then
        return state.raid_members
    end
    local out = {}
    if type(chars) == "table" then
        for i = 1, #chars do
            local ch = chars[i]
            if type(ch) == "table" and type(ch.name) == "string" and ch.main ~= false and not Rule.is_guest_character(ch) then
                out[#out + 1] = { name = ch.name, class = ch.class or "UNKNOWN", online = true, zone = "" }
            end
        end
    end
    return out
end

local function is_member_online_now(state, name)
    if type(name) ~= "string" or name == "" then return true end
    local key = Rule.lower_trim(Rule.strip_realm(name))
    local chars = state.data and state.data.characters or nil
    local ch = chars and Rule.match_character(name, chars) or nil
    local canon_key = ch and Rule.lower_trim(ch.name) or key
    for i = 1, #(state.raid_members or {}) do
        local m = state.raid_members[i]
        local mk = Rule.lower_trim(Rule.strip_realm(m.name))
        if mk == key or mk == canon_key then
            return m.online ~= false
        end
        if chars then
            local mch = Rule.match_character(m.name, chars)
            if mch and Rule.lower_trim(mch.name) == canon_key then
                return m.online ~= false
            end
        end
    end
    return true
end


local function populate_ui_claimants_from_claimants(rec, ledgers, state)
    local ui_claimants = {}
    local included_names, reasons = {}, {}
    local selected_group = nil
    local winner_claim = nil
    local bucket = rec.ledger and ledgers and ledgers[rec.ledger] or nil
    for i = 1, #(rec.claimants or {}) do
        local c = rec.claimants[i]
        local is_winner = (rec.winner ~= nil and same_name(c.name, rec.winner))
        if c.included then
            included_names[#included_names + 1] = c.name
            selected_group = selected_group or c.group
            if is_winner then winner_claim = c.claim end
            reasons[is_winner and rec.winner or c.name] = c.reason
        end
        local entry = bucket and bucket.by_key[Rule.lower_trim(c.name)] or nil
        local parsed_before = c.credit_before and Rule.parse_credit(c.credit_before) or nil
        local credit_txt = parsed_before and Rule.credit_text(parsed_before)
            or (entry and Rule.credit_text(entry.credit) or "0")
        local is_excluded = (not c.included) and Rule.is_exclusion_reason(c.reason)
        ui_claimants[i] = {
            name = c.name,
            claim = c.claim,
            group = c.group,
            included = c.included == true,
            excluded = is_excluded,
            passed = (c.claim == "pass"),
            online = is_member_online_now(state, c.name),
            credit_text = credit_txt,
            turn = c.turn_before or (entry and entry.turn) or nil,
            credit_before = c.credit_before,
            turn_before = c.turn_before,
            credit_after = c.credit_after,
            turn_after = c.turn_after,
            reason = c.reason or "",
            is_winner = is_winner,
        }
    end
    rec.selected_group = rec.selected_group or selected_group
    rec.winner_claim = winner_claim or rec.winner_claim
    rec.winner_online = is_member_online_now(state, rec.winner)
    rec.ui_claimants = ui_claimants
    rec.contested = (#included_names >= 2)
    local changes = build_changes_for_group(included_names, rec.winner)
    if changes then
        rec.decision = {
            contested = true,
            winner = rec.winner,
            winner_claim = rec.winner_claim,
            winner_online = rec.winner_online,
            ledger = rec.ledger,
            prized = (rec.ledger == "prized"),
            unclaimed = false,
            ranked = { changes = changes, reasons = reasons },
        }
    else
        rec.decision = {
            contested = false,
            winner = rec.winner,
            winner_claim = rec.winner_claim,
            winner_online = rec.winner_online,
            ledger = rec.ledger,
            prized = (rec.ledger == "prized"),
            unclaimed = (rec.winner == nil and rec.unclaimed == true),
        }
    end
    if rec.short_reason == nil or rec.short_reason == "" then
        rec.short_reason = Rule.short_reason(rec.decision)
    end
end

local function record_won_copy(won_copies, batch_id, item_id, item_name, winner_name, claim)
    if type(batch_id) ~= "string" or batch_id == "" or type(winner_name) ~= "string" or winner_name == "" then
        return
    end
    local ikey = item_copy_key(item_id, item_name)
    local wkey = Rule.lower_trim(Rule.strip_realm(winner_name))
    if wkey == "" then return end
    won_copies[batch_id] = won_copies[batch_id] or {}
    local entry = won_copies[batch_id][ikey]
    if not entry then
        entry = { count = 0, winners = {} }
        won_copies[batch_id][ikey] = entry
    end
    entry.count = entry.count + 1
    local norm_claim = (claim == "offspec") and "offspec" or "main"
    local prev = entry.winners[wkey]
    if not prev then
        entry.winners[wkey] = { count = 1, last_claim = norm_claim }
    else
        prev.count = prev.count + 1
        prev.last_claim = norm_claim
    end
end

local function prior_copy_winners_for(won_copies, batch_id, item_id, item_name)
    if type(won_copies) ~= "table" or type(batch_id) ~= "string" then return nil end
    local by_batch = won_copies[batch_id]
    if type(by_batch) ~= "table" then return nil end
    return by_batch[item_copy_key(item_id, item_name)]
end

-- Rule 6 dependency helpers: an unresolved item blocks a later item only if it is
-- the same item in the same batch (Rule 2), or on the same ledger with a shared claimant.
local function claimant_set_for_ledger(claimants, ledger)
    local set = {}
    if type(claimants) ~= "table" or not ledger then return set end
    for i = 1, #claimants do
        local c = claimants[i]
        if type(c) == "table" and type(c.name) == "string" and c.name ~= "" then
            local matches_ledger = c.included == true
            if not matches_ledger and not Rule.is_exclusion_reason(c.reason) then
                if (ledger == "prized" or ledger == "ordinary") and c.claim == "main" then
                    matches_ledger = true
                elseif ledger == "offspec" and c.claim == "offspec" then
                    matches_ledger = true
                end
            end
            if matches_ledger then
                local k = Rule.lower_trim(Rule.strip_realm(c.name))
                if k ~= "" then set[k] = true end
            end
        end
    end
    return set
end

local function sets_overlap(a, b)
    if type(a) ~= "table" or type(b) ~= "table" then return false end
    for k in pairs(a) do
        if b[k] then return true end
    end
    return false
end

local function record_claimants_set(rec)
    if type(rec.pending_claimants) == "table" and next(rec.pending_claimants) ~= nil then
        return rec.pending_claimants
    end
    local set = claimant_set_for_ledger(rec.claimants, rec.ledger)
    if next(set) == nil and type(rec.winner) == "string" and rec.winner ~= "" then
        set[Rule.lower_trim(Rule.strip_realm(rec.winner))] = true
    end
    return set
end

-- The numbers of an award that the bot checks against its replay: winner, ledger, group, and the credit and turns of each included claimant.
-- It changes when a later delivery books earlier in the saved order and moves the turns of an award that was already sent.
local function award_numbers(winner, ledger, selected_group, claimants)
    local parts = { tostring(winner or ""), tostring(ledger or ""), tostring(selected_group or "") }
    for i = 1, #(claimants or {}) do
        local c = claimants[i]
        if c.included then
            parts[#parts + 1] = table.concat({
                tostring(c.name or ""),
                tostring(c.credit_before or ""),
                tostring(c.turn_before or ""),
                tostring(c.credit_after or ""),
                tostring(c.turn_after or ""),
            }, ":")
        end
    end
    return table.concat(parts, "|")
end

-- Rule 12: only the open season is live in a raid. An item that Data.lua maps to another season (by item_id, or by name when the bot has no id for it yet)
-- changes no local ledger, holds no other award and has no winner here: the officers record it by hand, as the bot does.
-- An item with no mapping (or with the open season) follows the normal rule.
function Store.closed_season_item(state, item_id, name)
    local data = state and state.data
    if type(data) ~= "table" or type(data.item_seasons) ~= "table" or state.season_id == nil then return false end
    if state.item_season_of == nil or state.item_season_src ~= data.item_seasons then
        state.item_season_src = data.item_seasons
        state.item_season_of = {}
        state.item_season_of_name = {}
        for i = 1, #data.item_seasons do
            local entry = data.item_seasons[i]
            if type(entry) == "table" then
                if type(entry.item_id) == "number" then
                    state.item_season_of[entry.item_id] = entry.season_id
                elseif type(entry.name) == "string" then
                    state.item_season_of_name[entry.name:match("^%s*(.-)%s*$")] = entry.season_id
                end
            end
        end
    end
    local mapped = type(item_id) == "number" and state.item_season_of[item_id] or nil
    -- The id decides when Data.lua has it. A name entry is for an item that had no id when Data.lua was made (the bot matches it by name, exactly).
    if mapped == nil and type(name) == "string" then mapped = state.item_season_of_name[name:match("^%s*(.-)%s*$")] end
    return mapped ~= nil and mapped ~= state.season_id
end

local CLOSED_SEASON_REASON = "This item belongs to an earlier loot season. The officers record it by hand."

local function closed_season_chain_item(state, item_id, name)
    local label = name or (item_id == Rule.BOUGH_ID and Rule.BOUGH_NAME or nil)
    return Store.closed_season_item(state, item_id, label)
end

local function copy_key_item_id(key)
    return tonumber(type(key) == "string" and key:match("^%d+:[A-Za-z0-9_-]+:(%d+):%d+$") or nil)
end

local function set_closed_season(rec)
    rec.closed_season = true
    rec.reported_to = nil
    rec.unclaimed = false
    rec.contested = false
    rec.short_reason = CLOSED_SEASON_REASON
    rec.status = "no_claims"
end

-- Rule 12 on every client: an award with no winner for a closed-season item shows what the writer shows. It has no claim group, no give_to and no delivery to direct, so a
-- delivery of it is never a wrong recipient. `flagged` is the writer's own mark on the wire (a follower's Data.lua can be older than the writer's).
local function mark_closed_season(state, rec, flagged)
    if rec.no_ledger == true or rec.winner ~= nil then return false end
    if flagged ~= true and not Store.closed_season_item(state, rec.item_id, rec.name) then return false end
    set_closed_season(rec)
    return true
end

local function blocks_item(b, info)
    -- Rule 2: copy 2/3 of the same item in the same batch always waits for earlier copy.
    if b.batch_id ~= nil and b.batch_id == info.batch_id
        and Rule.same_item(b.item_id, b.name, info.item_id, info.name)
    then
        return true
    end
    if b.status == "collecting" and b.batch_id == info.batch_id then
        return true
    end
    if b.status == "error" and (b.ledger == nil or info.ledger == nil or b.ledger == info.ledger) then
        return true
    end
    -- Rule 6: same ledger AND shared claimant.
    return b.ledger ~= nil and info.ledger ~= nil and b.ledger == info.ledger
        and sets_overlap(b.claimants, info.claimants)
end

local function is_blocked_by_open_items(state, open_blockers, info)
    for i = 1, #open_blockers do
        local b = open_blockers[i]
        if not Store.closed_season_item(state, b.item_id, b.name) and blocks_item(b, info) then
            return true
        end
    end
    return false
end

function Store.active_open_item(state)
    if type(state) ~= "table" or type(state.active_batch) ~= "table" then return nil end
    local ordered = sort_awards_in_saved_order(state.active_batch)
    local first_give_to = nil
    local first_open = nil
    for i = 1, #ordered do
        local rec = ordered[i]
        if rec.status == "give_to" then
            if rec.winner_online ~= false then
                return rec
            end
            if not first_give_to then first_give_to = rec end
        end
        if not first_open and not is_resolved_status(rec.status) then
            first_open = rec
        end
    end
    return first_give_to or first_open
end

function Store.is_active_item(state, slot_key)
    if type(slot_key) ~= "string" or slot_key == "" then return false end
    local rec = state and state.night_by_slot and state.night_by_slot[slot_key] or nil
    if not rec or rec.status ~= "give_to" or not Store.chain_give_allowed(state, rec) then return false end
    for i = 1, #(state.active_batch or {}) do
        if state.active_batch[i].slot_key == slot_key then
            return true
        end
    end
    return false
end

local function build_base_ledgers(state)
    local data = state.data
    local chars = data and data.characters or {}
    local next_turns = data and (data.next_turns or (data.season and data.season.next_turns)) or nil
    return Rule.build_ledgers(data and data.ledgers or nil, chars, next_turns)
end

local function sync_claimants_after_apply(rec, bucket, before_credit, before_turn)
    if not bucket or type(rec.claimants) ~= "table" or #rec.claimants == 0 then return end
    local by_key = {}
    for j = 1, #rec.claimants do
        local c = rec.claimants[j]
        if c.included and type(c.name) == "string" then
            local key = Rule.lower_trim(c.name)
            local entry = bucket.by_key[key]
            if entry then
                c.credit_before = before_credit[key] or c.credit_before
                c.turn_before = before_turn[key] or c.turn_before
                c.credit_after = Rule.credit_fraction(entry.credit)
                c.turn_after = entry.turn
                by_key[key] = c
            end
        end
    end
    if type(rec.ui_claimants) == "table" then
        for j = 1, #rec.ui_claimants do
            local uc = rec.ui_claimants[j]
            local c = uc.included and type(uc.name) == "string" and by_key[Rule.lower_trim(uc.name)] or nil
            if c then
                local parsed = c.credit_before and Rule.parse_credit(c.credit_before) or nil
                if parsed then uc.credit_text = Rule.credit_text(parsed) end
                uc.credit_before = c.credit_before
                uc.turn_before = c.turn_before
                uc.turn = c.turn_before or uc.turn
                uc.credit_after = c.credit_after
                uc.turn_after = c.turn_after
            end
        end
    end
end

local function apply_confirmed_award(state, rec, ledgers, won_copies)
    -- Rule 12: an item of a closed season changes no credit and no turn, and is no won copy. The bot books nothing for it either.
    if Store.closed_season_item(state, rec.item_id, rec.name) then
        rec.ledger_applied = false
        return 0
    end
    local data = state.data
    local chars = data and data.characters or {}
    local prized_list = data and data.prized or {}
    local applied_changes = nil
    local winner_claim = rec.winner_claim
    local assigned_turns = rec.assigned_turns

    if type(rec.claimants) == "table" and #rec.claimants > 0 then
        local included = {}
        for j = 1, #rec.claimants do
            local c = rec.claimants[j]
            if c.included then
                included[#included + 1] = c.name
                if same_name(c.name, rec.winner) and (c.claim == "main" or c.claim == "offspec") then
                    winner_claim = c.claim
                end
            end
        end
        applied_changes = build_changes_for_group(included, rec.winner)
    else
        -- Award came from Data.lua pending state with no claimant list: replay if local claims exist.
        local stored_claims = state.slot_claims and state.slot_claims[rec.slot_key]
        if stored_claims and type(stored_claims.entries) == "table" then
            rec.rebuilt_from_data_only = true
            local prized = (rec.ledger == "prized") or Rule.is_prized(rec.name, rec.item_id, prized_list, rec.quality)
            local batch_roster = state.batch_rosters and state.batch_rosters[rec.batch_id]
            local replay = Rule.decide_item({
                item = rec,
                prized = prized,
                multi_slot = stored_claims.multi_slot == true or rec.multi_slot == true,
                prior_copy_winners = prior_copy_winners_for(won_copies, rec.batch_id, rec.item_id, rec.name),
                raid_members = fallback_raid_members(state, chars),
                batch_roster = batch_roster and batch_roster.set or nil,
                offline_ended = rec.offline_ended,
                characters = chars,
                claims = stored_claims.entries,
                guest_claims = state.slot_guest_claims and state.slot_guest_claims[rec.slot_key] or nil,
                passes = rec.passes or {},
                ledgers = ledgers,
            })
            if replay then
                assigned_turns = replay.assigned_turns
                if replay.winner and same_name(replay.winner, rec.winner) then
                    winner_claim = replay.winner_claim or winner_claim
                    if replay.contested and replay.ranked and replay.ranked.changes then
                        applied_changes = replay.ranked.changes
                    end
                elseif replay.ranked and replay.ranked.order then
                    local included = {}
                    for j = 1, #replay.ranked.order do
                        included[j] = replay.ranked.order[j].memberId
                    end
                    applied_changes = build_changes_for_group(included, rec.winner)
                end
            end
        end
    end

    local bucket = rec.ledger and ledgers and ledgers[rec.ledger] or nil
    local before_credit = {}
    local before_turn = {}
    if bucket and type(rec.claimants) == "table" then
        for j = 1, #rec.claimants do
            local c = rec.claimants[j]
            if c.included and type(c.name) == "string" then
                local key = Rule.lower_trim(c.name)
                local entry = bucket.by_key[key]
                if entry then
                    before_credit[key] = Rule.credit_fraction(entry.credit)
                    before_turn[key] = entry.turn
                else
                    before_credit[key] = "0/1"
                    before_turn[key] = (type(assigned_turns) == "table" and assigned_turns[c.name]) or c.turn_before
                end
            end
        end
    end

    local rev_delta = 0
    if applied_changes and rec.ledger then
        Rule.apply_decision(ledgers, {
            contested = true,
            winner = rec.winner,
            ledger = rec.ledger,
            ranked = { changes = applied_changes },
            assigned_turns = assigned_turns,
        })
        rev_delta = count_keys(applied_changes)
    end
    -- Without the officer file, a replay starts at zero. Keep the writer's credits and turns.
    if state.data or not rec.from_standin then
        sync_claimants_after_apply(rec, bucket, before_credit, before_turn)
    end
    record_won_copy(won_copies, rec.batch_id, rec.item_id, rec.name, rec.winner, winner_claim or (rec.ledger == "offspec" and "offspec" or "main"))
    rec.ledger_applied = true
    return rev_delta
end

local function apply_or_block_given_award(state, rec, open_blockers, ledgers, won_copies)
    local rec_claimants = record_claimants_set(rec)
    local blocker = {
        batch_id = rec.batch_id,
        item_id = rec.item_id,
        name = rec.name,
        ledger = rec.ledger,
        claimants = rec_claimants,
    }
    if is_blocked_by_open_items(state, open_blockers, blocker) then
        rec.ledger_applied = false
        blocker.status = "waiting"
        open_blockers[#open_blockers + 1] = blocker
        return 0, false
    end
    return apply_confirmed_award(state, rec, ledgers, won_copies), true
end

-- Rebuilds confirmed_ledgers, won_copies, and local_ledger_revision from Data.lua
-- by applying confirmed deliveries in saved order while blocking only dependent items (Rule 6).
function Store.rebuild_confirmed_state(state)
    if state.data_invalid then
        state.confirmed_ledgers = nil
        state.won_copies = {}
        state.local_ledger_revision = state.base_ledger_revision
        return
    end
    local ledgers, err = build_base_ledgers(state)
    if not ledgers then
        state.data_invalid = true
        state.sync_status = "invalid_data"
        state.data_error = err
        state.data_error_message = format_data_error(err)
        state.confirmed_ledgers = nil
        state.won_copies = {}
        state.local_ledger_revision = state.base_ledger_revision
        update_mode(state)
        return
    end
    local won_copies = {}
    local local_rev = state.base_ledger_revision

    local ordered = sort_awards_in_saved_order(state.night_awards)
    local open_blockers = {}
    for i = 1, #ordered do
        local rec = ordered[i]
        if rec.no_ledger == true then
            rec.ledger_applied = true
        elseif rec.data_state == "delivered" or rec.status == "confirmed" then
            -- Data.lua already includes settled deliveries in ledgers; still track won_copies for same batch.
            rec.ledger_applied = true
            if rec.winner then
                local wclaim = rec.winner_claim or (rec.ledger == "offspec" and "offspec" or "main")
                record_won_copy(won_copies, rec.batch_id, rec.item_id, rec.name, rec.winner, wclaim)
            end
        elseif rec.status == "given" and rec.winner ~= nil then
            local rev_delta = apply_or_block_given_award(state, rec, open_blockers, ledgers, won_copies)
            local_rev = local_rev + rev_delta
        elseif rec.status == "no_claims" or rec.status == "wrong_recipient" or rec.status == "undelivered" then
            rec.ledger_applied = false
        else
            rec.ledger_applied = false
            open_blockers[#open_blockers + 1] = {
                batch_id = rec.batch_id,
                item_id = rec.item_id,
                name = rec.name,
                ledger = rec.ledger or rec.pending_ledger,
                claimants = record_claimants_set(rec),
                status = rec.status,
            }
        end
    end

    state.confirmed_ledgers = ledgers
    state.won_copies = won_copies
    state.local_ledger_revision = local_rev
end

-- True when the award names the item and the result that the record holds.
local function same_result(rec, award)
    return same_name(rec.winner, award.winner) and rec.ledger == award.ledger
        and Rule.same_item(rec.item_id, rec.name, award.item_id, award.name)
end

-- The slot key of a delivery, or nil when that slot holds another item. Such a delivery changes nothing for the slot.
local function delivery_slot_key(night_by_slot, slot_key, item_id, item_name)
    if type(slot_key) ~= "string" or slot_key == "" then return nil end
    local rec = night_by_slot[slot_key]
    if rec and not Rule.same_item(rec.item_id, rec.name, item_id, item_name) then return nil end
    return slot_key
end

local function find_matching_award_in_list(night_awards, night_by_slot, item_id, item_name, to_name, preferred_slot_key)
    if type(preferred_slot_key) == "string" and preferred_slot_key ~= "" then
        local exact = night_by_slot[preferred_slot_key]
        if exact and not is_terminal_delivery_status(exact.status) then
            return exact
        end
        return nil
    end
    local to_key = Rule.lower_trim(Rule.strip_realm(to_name or ""))
    local active_item_fallback = nil
    local waiting_fallback = nil
    local ordered = sort_awards_in_saved_order(night_awards)
    for i = 1, #ordered do
        local rec = ordered[i]
        if not is_terminal_delivery_status(rec.status) and rec.status ~= "no_claims" then
            if Rule.same_item(rec.item_id, rec.name, item_id, item_name) then
                if rec.status == "give_to" then
                    if rec.winner and Rule.lower_trim(Rule.strip_realm(rec.winner)) == to_key then
                        return rec
                    end
                    if not active_item_fallback then active_item_fallback = rec end
                elseif not waiting_fallback then
                    waiting_fallback = rec
                end
            end
        end
    end
    return active_item_fallback or waiting_fallback
end

local function has_no_claims(rec)
    return rec and rec.status == "no_claims" and not rec.winner and not rec.ledger and not rec.historical
end

local function fallback_claims_closed(copy)
    return copy.state == "exhausted" and copy.fallback_closed_attempt == copy.attempt
end

local function clear_fallback_state(copy)
    copy.fallback_closed_attempt = nil
    copy.fallback_order = nil
    copy.fallback_claims = nil
    copy.fallback_claims_inherited = nil
end

local function has_earlier_orders(state, target_order)
    if type(target_order) ~= "number" or target_order < 1 then return false end
    if target_order == 1 then return true end
    if target_order - 1 > #state.night_awards then return false end
    local seen = {}
    for _, rec in ipairs(state.night_awards) do
        if not rec.historical and type(rec.order) == "number" and rec.order >= 1 and rec.order < target_order then
            seen[rec.order] = true
        end
    end
    for ord = 1, target_order - 1 do
        if not seen[ord] then return false end
    end
    return true
end

local function has_decided_slot(state, key)
    local rec = state.night_by_slot[key]
    return state.delivered_slots[key] == true or (rec ~= nil and (rec.award_emitted == true
        or rec.data_state ~= nil or rec.status == "given" or rec.status == "confirmed"
        or rec.status == "wrong_recipient" or rec.status == "undelivered"))
end

local function hold_chain_copy(state, copy, reason)
    local walk = state.chain_walk
    copy.state = "held"
    copy.hold_reason = reason or Store.CHAIN_LOST_TEXT
    clear_fallback_state(copy)
    if walk and walk.active_copy == copy.copy_key then walk.active_copy = nil end
    if state.night_by_slot[copy.slot_key] or copy.custody or (walk and not walk.ended) then
        Store.chain_rec(state, copy)
    end
    Store.chain_notice(state, copy.hold_reason)
end

local function mark_closed_chain_rec(state, copy)
    local rec = state.night_by_slot[copy.slot_key]
    if rec then set_closed_season(rec) end
end

local function hold_closed_chain_copy(state, copy)
    copy.winner, copy.winner_member_id, copy.route, copy.awarded_at = nil, nil, nil, nil
    if copy.state == "held" and copy.hold_reason == CLOSED_SEASON_REASON then
        clear_fallback_state(copy)
        if state.chain_walk and state.chain_walk.active_copy == copy.copy_key then state.chain_walk.active_copy = nil end
        if copy.custody or state.night_by_slot[copy.slot_key] then Store.chain_rec(state, copy) end
    else
        hold_chain_copy(state, copy, CLOSED_SEASON_REASON)
    end
    mark_closed_chain_rec(state, copy)
end

Store.MAX_CHAIN_RAIDS = 3
Store.MAX_CHAIN_PASSES = 64

local function prune_chain_raids(db, active_key)
    if type(db.chain_raids) ~= "table" then return end
    local keys = {}
    for k in pairs(db.chain_raids) do keys[#keys + 1] = k end
    if #keys <= Store.MAX_CHAIN_RAIDS then return end
    table.sort(keys, function(a, b)
        local na, nb = tonumber(a) or -1, tonumber(b) or -1
        if na ~= nb then return na < nb end
        return tostring(a) < tostring(b)
    end)
    local remaining = #keys
    for i = 1, #keys do
        if remaining <= Store.MAX_CHAIN_RAIDS then break end
        local k = keys[i]
        if k ~= active_key then
            db.chain_raids[k] = nil
            remaining = remaining - 1
        end
    end
end

local function prune_chain_passes(db, keep_key)
    if type(db.chain_passes) ~= "table" then return end
    local order, seen = {}, {}
    if type(db.chain_pass_order) == "table" then
        for i = 1, #db.chain_pass_order do
            local k = db.chain_pass_order[i]
            if type(k) == "string" and db.chain_passes[k] == "confirmed" and not seen[k] then
                seen[k] = true
                order[#order + 1] = k
            end
        end
    end
    local extra = {}
    for k, v in pairs(db.chain_passes) do
        if v == "confirmed" and not seen[k] then extra[#extra + 1] = k end
    end
    if #extra > 1 then table.sort(extra) end
    for i = 1, #extra do order[#order + 1] = extra[i] end
    if keep_key and db.chain_passes[keep_key] == "confirmed" then
        for i = #order, 1, -1 do
            if order[i] == keep_key then table.remove(order, i) end
        end
        order[#order + 1] = keep_key
    end
    local idx = 1
    while #order > Store.MAX_CHAIN_PASSES and idx <= #order do
        if order[idx] == keep_key then
            idx = idx + 1
        else
            local dropped = table.remove(order, idx)
            db.chain_passes[dropped] = nil
        end
    end
    db.chain_pass_order = #order > 0 and order or nil
end

local function record_chain_pass(db, key)
    db.chain_passes[key] = "confirmed"
    prune_chain_passes(db, key)
end

local function valid_flight_key(key)
    if type(key) ~= "string" or key == "" or #key > 160 then return false end
    local sep = key:find(">", 1, true)
    return sep ~= nil and sep > 1 and sep < #key
end

local function valid_flight_seconds(value, max_sec)
    return finite_number(value) and value == math.floor(value)
        and value >= Store.MIN_FLIGHT_SECONDS and value <= (max_sec or Store.MAX_FLIGHT_SECONDS)
end

function Store.clean_flight_times(raw, keep_key, max_sec)
    if type(raw) ~= "table" then return nil end
    local keys, vals = {}, {}
    for k, v in pairs(raw) do
        if valid_flight_key(k) and valid_flight_seconds(v, max_sec) then
            keys[#keys + 1] = k
            vals[k] = v
        end
    end
    if #keys == 0 then return nil end
    if #keys <= Store.MAX_FLIGHT_TIMES then return vals end
    table.sort(keys)
    local kept, n = {}, 0
    if keep_key and vals[keep_key] ~= nil then
        kept[keep_key] = vals[keep_key]
        n = 1
    end
    for i = #keys, 1, -1 do
        if n >= Store.MAX_FLIGHT_TIMES then break end
        local k = keys[i]
        if kept[k] == nil then
            kept[k] = vals[k]
            n = n + 1
        end
    end
    return kept
end

function Store.clean_flight_base_times(raw, keep_key)
    return Store.clean_flight_times(raw, keep_key, Store.MAX_FLIGHT_BASE_SECONDS)
end

function Store.save_flight_time(db, key, seconds)
    if type(db) ~= "table" or not valid_flight_key(key) or not valid_flight_seconds(seconds) then return false end
    local map = type(db.flight_times) == "table" and db.flight_times or {}
    map[key] = seconds
    db.flight_times = Store.clean_flight_times(map, key)
    return true
end

function Store.save_flight_base_time(db, key, elapsed, speed_mult)
    if type(db) ~= "table" or not valid_flight_key(key) or not finite_number(elapsed) or elapsed <= 0 then
        return false
    end
    local mult = (finite_number(speed_mult) and speed_mult > 0 and speed_mult <= 10) and speed_mult or 1.0
    local base = math.floor(elapsed * mult + 0.5)
    if not valid_flight_seconds(base, Store.MAX_FLIGHT_BASE_SECONDS) then return false end
    local map = type(db.flight_base_times) == "table" and db.flight_base_times or {}
    map[key] = base
    db.flight_base_times = Store.clean_flight_base_times(map, key)
    return true
end

local function valid_flight_label(value)
    return type(value) == "string" and value ~= "" and #value <= 80
end

local function optional_boolean(value)
    return value == nil or type(value) == "boolean"
end

function Store.flight_route_key(origin, dest)
    if not valid_flight_label(origin) or not valid_flight_label(dest) or origin == dest then return nil end
    if origin:find(">", 1, true) or dest:find(">", 1, true) then return nil end
    local key = origin .. ">" .. dest
    return valid_flight_key(key) and key or nil
end

function Store.clean_active_flight(raw)
    if type(raw) ~= "table" then return nil end
    if not valid_flight_label(raw.char_key) then return nil end
    if not finite_number(raw.started_at) or raw.started_at < 0 then return nil end
    if not finite_number(raw.started_epoch) or raw.started_epoch <= 0 then return nil end
    if not finite_number(raw.speed_mult) or raw.speed_mult <= 0 or raw.speed_mult > 10 then return nil end
    if not optional_boolean(raw.early_landing)
        or not optional_boolean(raw.unknown_start)
        or not optional_boolean(raw.check_failed)
    then
        return nil
    end
    local key, origin, dest
    if raw.key ~= nil or raw.origin ~= nil or raw.dest ~= nil then
        if not valid_flight_label(raw.origin) or not valid_flight_label(raw.dest) then return nil end
        local expected_key = Store.flight_route_key(raw.origin, raw.dest)
        if not expected_key or raw.key ~= expected_key then return nil end
        key, origin, dest = expected_key, raw.origin, raw.dest
    end
    local duration
    if finite_number(raw.duration) and raw.duration > 0 and raw.duration <= 7200 then
        duration = raw.duration
    end
    return {
        char_key = raw.char_key,
        key = key,
        origin = origin,
        dest = dest,
        duration = duration,
        speed_mult = raw.speed_mult,
        started_at = raw.started_at,
        started_epoch = raw.started_epoch,
        early_landing = raw.early_landing == true,
        unknown_start = raw.unknown_start == true,
        check_failed = raw.check_failed == true,
    }
end

-- Classic / Forever Azeroth directed direct-hop flight durations (seconds) used as fallback before local learning.
-- Format: {a, b, a_to_b_sec [, b_to_a_sec]} (when 4th field is omitted, edge is symmetric; false omits reverse).
local FLIGHT_SEED = {
    edges = {
        Horde = {
            -- Eastern Kingdoms
            {"undercity", "the sepulcher", 106, 111},
            {"undercity", "tarren mill", 140, 139},
            {"undercity", "hammerfall", 299},
            {"undercity", "light's hope chapel", 261},
            {"the sepulcher", "tarren mill", 95},
            {"tarren mill", "hammerfall", 118},
            {"tarren mill", "revantusk village", 159},
            {"revantusk village", "hammerfall", 93},
            {"revantusk village", "light's hope chapel", 140},
            {"hammerfall", "kargath", 259},
            {"kargath", "thorium point", 56},
            {"kargath", "flame crest", 87, 100},
            {"kargath", "stonard", 226},
            {"kargath", "grom'gol", 252},
            {"kargath", "booty bay", 297},
            {"thorium point", "flame crest", 60},
            {"flame crest", "stonard", 196},
            {"flame crest", "grom'gol", 216},
            {"flame crest", "booty bay", 260},
            {"stonard", "grom'gol", 179},
            {"stonard", "booty bay", 230},
            {"grom'gol", "booty bay", 79},
            -- Kalimdor
            {"orgrimmar", "crossroads", 110, 142},
            {"orgrimmar", "ratchet", 125},
            {"orgrimmar", "splintertree post", 89},
            {"orgrimmar", "valormok", 97},
            {"orgrimmar", "thunder bluff", 207},
            {"orgrimmar", "everlook", 240},
            {"orgrimmar", "bloodvenom post", 244},
            {"orgrimmar", "brackenwall village", 229},
            {"crossroads", "ratchet", 52},
            {"crossroads", "camp taurajo", 73},
            {"crossroads", "thunder bluff", 110},
            {"crossroads", "splintertree post", 160},
            {"crossroads", "zoram'gar outpost", 230},
            {"crossroads", "sun rock retreat", 149},
            {"crossroads", "brackenwall village", 162},
            {"crossroads", "valormok", 168},
            {"crossroads", "freewind post", 184},
            {"ratchet", "camp taurajo", 90},
            {"ratchet", "brackenwall village", 110},
            {"camp taurajo", "thunder bluff", 114},
            {"camp taurajo", "freewind post", 125},
            {"camp taurajo", "brackenwall village", 110},
            {"thunder bluff", "sun rock retreat", 183},
            {"thunder bluff", "shadowprey village", 159},
            {"thunder bluff", "camp mojache", 252},
            {"thunder bluff", "freewind post", 204},
            {"thunder bluff", "brackenwall village", 238},
            {"thunder bluff", "nighthaven", 400},
            {"splintertree post", "zoram'gar outpost", 166},
            {"splintertree post", "valormok", 95},
            {"splintertree post", "bloodvenom post", 164},
            {"valormok", "everlook", 131},
            {"valormok", "bloodvenom post", 232},
            {"everlook", "bloodvenom post", 195},
            {"everlook", "moonglade", 134},
            {"bloodvenom post", "moonglade", 166},
            {"sun rock retreat", "shadowprey village", 143},
            {"sun rock retreat", "zoram'gar outpost", 195},
            {"shadowprey village", "camp mojache", 196},
            {"freewind post", "camp mojache", 124},
            {"freewind post", "gadgetzan", 93},
            {"freewind post", "brackenwall village", 156},
            {"brackenwall village", "gadgetzan", 214},
            {"camp mojache", "gadgetzan", 200},
            {"camp mojache", "cenarion hold", 130},
            {"camp mojache", "marshal's refuge", 174},
            {"gadgetzan", "marshal's refuge", 104},
            {"gadgetzan", "cenarion hold", 190},
            {"marshal's refuge", "cenarion hold", 96},
        },
        Alliance = {
            -- Eastern Kingdoms
            {"stormwind", "ironforge", 210},
            {"stormwind", "sentinel hill", 78},
            {"stormwind", "lakeshire", 113},
            {"stormwind", "darkshire", 116},
            {"stormwind", "morgan's vigil", 157},
            {"stormwind", "nethergarde keep", 176},
            {"stormwind", "booty bay", 245},
            {"sentinel hill", "darkshire", 97},
            {"sentinel hill", "lakeshire", 130},
            {"sentinel hill", "booty bay", 184},
            {"darkshire", "lakeshire", 60},
            {"darkshire", "nethergarde keep", 97},
            {"darkshire", "booty bay", 171},
            {"lakeshire", "morgan's vigil", 61},
            {"lakeshire", "nethergarde keep", 151},
            {"morgan's vigil", "thorium point", 96},
            {"morgan's vigil", "ironforge", 172},
            {"morgan's vigil", "nethergarde keep", 208},
            {"thorium point", "ironforge", 93},
            {"ironforge", "thelsamar", 101},
            {"ironforge", "menethil harbor", 111},
            {"ironforge", "southshore", 206},
            {"ironforge", "refuge pointe", 253},
            {"ironforge", "aerie peak", 297},
            {"thelsamar", "menethil harbor", 152},
            {"thelsamar", "refuge pointe", 164},
            {"menethil harbor", "southshore", 107},
            {"menethil harbor", "refuge pointe", 113},
            {"southshore", "refuge pointe", 99},
            {"southshore", "aerie peak", 71},
            {"southshore", "chillwind camp", 81},
            {"refuge pointe", "aerie peak", 72},
            {"aerie peak", "chillwind camp", 54},
            {"aerie peak", "light's hope chapel", 163},
            {"chillwind camp", "light's hope chapel", 147},
            -- Kalimdor
            {"rut'theran village", "auberdine", 84},
            {"rut'theran village", "nighthaven", 152},
            {"auberdine", "astranaar", 167},
            {"auberdine", "stonetalon peak", 181},
            {"auberdine", "talonbranch glade", 190},
            {"auberdine", "moonglade", 151},
            {"auberdine", "nijel's point", 291},
            {"auberdine", "talrendis point", 301},
            {"astranaar", "stonetalon peak", 153},
            {"astranaar", "talrendis point", 149},
            {"astranaar", "ratchet", 283},
            {"talonbranch glade", "moonglade", 67},
            {"talonbranch glade", "everlook", 121},
            {"talonbranch glade", "talrendis point", 289},
            {"moonglade", "everlook", 131},
            {"everlook", "talrendis point", 178},
            {"talrendis point", "ratchet", 135},
            {"talrendis point", "theramore", 241},
            {"stonetalon peak", "nijel's point", 126},
            {"nijel's point", "feathermoon", 232},
            {"nijel's point", "theramore", 308},
            {"ratchet", "theramore", 106},
            {"theramore", "thalanaar", 160},
            {"theramore", "gadgetzan", 157},
            {"theramore", "feathermoon", 341},
            {"feathermoon", "thalanaar", 179},
            {"feathermoon", "cenarion hold", 176},
            {"thalanaar", "gadgetzan", 171},
            {"gadgetzan", "marshal's refuge", 104},
            {"gadgetzan", "cenarion hold", 216},
            {"marshal's refuge", "cenarion hold", 96},
        },
    },
    adj = {},
}

function FLIGHT_SEED.norm(name)
    if type(name) ~= "string" then return "" end
    local base = name:match("^([^,]+)") or name
    return (base:gsub("^%s+", ""):gsub("%s+$", "")):lower()
end

function FLIGHT_SEED.graph(faction)
    local cached = FLIGHT_SEED.adj[faction]
    if cached then return cached end
    local edges = FLIGHT_SEED.edges[faction]
    if not edges then return nil end
    local g = {}
    for i = 1, #edges do
        local e = edges[i]
        local a, b, fwd, rev = e[1], e[2], e[3], e[4]
        local ga = g[a]
        if not ga then ga = {}; g[a] = ga end
        if type(fwd) == "number" and fwd > 0 then ga[b] = fwd end
        local gb = g[b]
        if not gb then gb = {}; g[b] = gb end
        if rev == nil then
            if type(fwd) == "number" and fwd > 0 then gb[a] = fwd end
        elseif type(rev) == "number" and rev > 0 then
            gb[a] = rev
        end
    end
    FLIGHT_SEED.adj[faction] = g
    return g
end

function FLIGHT_SEED.legs_duration(faction, legs)
    if type(legs) ~= "table" or #legs == 0 then return nil end
    local g = FLIGHT_SEED.graph(faction)
    if not g then return nil end
    local total = 0
    for i = 1, #legs do
        local leg = legs[i]
        if type(leg) ~= "table" then return nil end
        local a, b = FLIGHT_SEED.norm(leg.from), FLIGHT_SEED.norm(leg.to)
        if a == "" or b == "" or a == b then return nil end
        local sec = g[a] and g[a][b] or nil
        if type(sec) ~= "number" or sec <= 0 then return nil end
        total = total + sec
    end
    return total > 0 and total or nil
end

function FLIGHT_SEED.shortest(faction, src, dst)
    local g = FLIGHT_SEED.graph(faction)
    if not g or not g[src] or not g[dst] then return nil end
    local direct = g[src][dst]
    local dist = {[src] = 0}
    local visited = {}
    while true do
        local u, best = nil, nil
        for node, d in pairs(dist) do
            if not visited[node] and (best == nil or d < best) then
                u, best = node, d
            end
        end
        if not u then break end
        if u == dst then return best end
        if direct and best >= direct then return direct end
        visited[u] = true
        for v, w in pairs(g[u]) do
            if not visited[v] then
                local alt = best + w
                if dist[v] == nil or alt < dist[v] then
                    dist[v] = alt
                end
            end
        end
    end
    return nil
end

function Store.flight_duration(db, origin, dest, faction, legs, speed_mult)
    if type(origin) ~= "string" or origin == "" or type(dest) ~= "string" or dest == "" then
        return nil, nil
    end
    local mult = (finite_number(speed_mult) and speed_mult > 0 and speed_mult <= 10) and speed_mult or 1.0
    local function scale(base_sec)
        return math.max(1, math.floor((base_sec / mult) + 0.5))
    end
    local key = origin .. ">" .. dest
    if type(db) == "table" then
        local fbt = type(db.flight_base_times) == "table" and db.flight_base_times or nil
        if fbt and valid_flight_seconds(fbt[key], Store.MAX_FLIGHT_BASE_SECONDS) then
            return scale(fbt[key]), "learned"
        end
        local ft = type(db.flight_times) == "table" and db.flight_times or nil
        if ft and valid_flight_seconds(ft[key]) then
            return ft[key], "learned"
        end
    end
    if type(legs) == "table" and #legs > 0 then
        if faction == "Horde" or faction == "Alliance" then
            local sec = FLIGHT_SEED.legs_duration(faction, legs)
            if sec and sec > 0 then return scale(sec), "seed" end
        elseif faction == nil then
            local sec = FLIGHT_SEED.legs_duration("Horde", legs) or FLIGHT_SEED.legs_duration("Alliance", legs)
            if sec and sec > 0 then return scale(sec), "seed" end
        end
    end
    local o, d = FLIGHT_SEED.norm(origin), FLIGHT_SEED.norm(dest)
    if o == "" or d == "" or o == d then return nil, nil end
    if faction == "Horde" or faction == "Alliance" then
        local sec = FLIGHT_SEED.shortest(faction, o, d)
        if sec and sec > 0 then return scale(sec), "seed" end
        return nil, nil
    end
    if faction == nil then
        local sec = FLIGHT_SEED.shortest("Horde", o, d) or FLIGHT_SEED.shortest("Alliance", o, d)
        if sec and sec > 0 then return scale(sec), "seed" end
    end
    return nil, nil
end

function Store.init(saved_db, raw_data, opts)
    opts = opts or {}
    local db
    if saved_db == nil or (type(saved_db) == "table" and next(saved_db) == nil) then
        db = {
            schema = Store.DB_SCHEMA,
            install_id = make_install_id(opts.seed_time, opts.install_entropy, opts.install_clock),
            next_seq = 1,
            acked_seq = 0,
            acked_at = {},
            outbox = {},
            ui = default_ui(nil),
        }
    elseif type(saved_db) == "table" and saved_db.schema == Store.DB_SCHEMA then
        db = saved_db
        if not valid_install_id(db.install_id) then
            db.install_id = make_install_id(opts.seed_time, opts.install_entropy, opts.install_clock)
        end
        if type(db.next_seq) ~= "number" or db.next_seq < 1 then db.next_seq = 1 end
        if type(db.acked_seq) ~= "number" or db.acked_seq < 0 then db.acked_seq = 0 end
        if type(db.acked_at) ~= "table" then db.acked_at = {} end
        if type(db.outbox) ~= "table" then db.outbox = {} end
        db.ui = default_ui(db.ui)
    else
        return nil, "invalid_saved_db"
    end

    if type(db.modules) == "table" then db.modules.reminders = nil end
    local ui = db.ui
    ui.rem_sound, ui.rem_lead, ui.reminders_frame = nil, nil, nil
    if type(ui.frame_unlocked) == "table" then ui.frame_unlocked.reminders_frame = nil end
    local pulls = type(ui.recap) == "table" and ui.recap.pulls
    if type(pulls) == "table" then
        for _, pull in pairs(pulls) do
            if type(pull) == "table" then
                pull.phases = nil
                if type(pull.mana) == "table" then
                    for i = #pull.mana, 1, -1 do
                        local sample = pull.mana[i]
                        if type(sample) == "table" and type(sample.label) == "string" and sample.label:match("^Phase %d+$") then
                            table.remove(pull.mana, i)
                        end
                    end
                end
            end
        end
    end

    db.addon_version = opts.addon_version or Store.ADDON_VERSION
    db.chain_passes = type(db.chain_passes) == "table" and db.chain_passes or {}
    for key, answer in pairs(db.chain_passes) do
        if answer ~= "confirmed" then db.chain_passes[key] = nil end
    end
    prune_chain_passes(db)
    local remote_offer = db.chain_remote_offer
    if type(remote_offer) ~= "table" or type(remote_offer.local_deadline) ~= "number" or
        not Rule.chain_code(remote_offer.code) or
        type(remote_offer.copy_key) ~= "string" or type(remote_offer.writer) ~= "string" or type(remote_offer.raid_id) ~= "number" or
        remote_offer.whisper_only
    then
        db.chain_remote_offer = nil
    end
    db.chain_raids = type(db.chain_raids) == "table" and db.chain_raids or {}
    db.crafts = Crafts.saved(db.crafts)
    db.talents = Talents.saved(db.talents)
    db.gear = Gear.saved(db.gear)
    if type(db.news_read) == "table" then
        local kept, n = {}, 0
        for k, v in pairs(db.news_read) do
            if type(k) == "string" and k ~= "" and v == true and n < 200 then
                kept[k] = true
                n = n + 1
            end
        end
        db.news_read = n > 0 and kept or nil
    else
        db.news_read = nil
    end
    db.flight_times = Store.clean_flight_times(db.flight_times)
    db.flight_base_times = Store.clean_flight_base_times(db.flight_base_times)
    db.active_flight = Store.clean_active_flight(db.active_flight)
    -- Clear upload permission until a complete Tiger Team roster is confirmed this session.
    db.guild_sync = nil
    Store.clean_diagnostics(db)

    local sync_status = "not_synced"
    local data = nil
    local raw_crafts = nil
    local data_invalid = false
    local data_error = nil
    local data_error_message = nil
    local notes = {}
    local records = {}
    local records_raw = nil
    if raw_data ~= nil then
        if type(raw_data) == "table" and (raw_data.schema == Store.DATA_SCHEMA or raw_data.schema == 2) then
            local ok_data, err_data = Rule.validate_data(raw_data)
            if ok_data then
                sync_status = "synced"
                raw_crafts = raw_data.crafts
                if raw_crafts ~= nil then
                    -- Keep a shallow wrapper without raw crafts so clearing the global releases it.
                    data = {}
                    for k, v in pairs(raw_data) do
                        if k ~= "crafts" then data[k] = v end
                    end
                else
                    data = raw_data
                end
                -- Contract (a): read ONLY this install_id's acked seq from Data.lua acked map.
                if type(data.acked) == "table" then
                    local my_ack = data.acked[db.install_id]
                    if type(my_ack) == "number" and my_ack > db.acked_seq then
                        db.acked_seq = my_ack
                    end
                end
                if type(data.notes) == "table" then
                    for i = 1, #data.notes do
                        if type(data.notes[i]) == "string" and data.notes[i] ~= "" then
                            notes[#notes + 1] = data.notes[i]
                        end
                    end
                end
                -- Rule 24: read optional officer-side records from Data.lua (read-only); ignore when absent.
                if type(data.records) == "table" then
                    records = Store.normalize_records(data.records)
                    records_raw = copy_deep(data.records)
                end
            else
                sync_status = "invalid_data"
                data_invalid = true
                data_error = err_data
                data_error_message = format_data_error(err_data)
                notes[#notes + 1] = data_error_message
            end
        else
            sync_status = "schema_mismatch"
            notes[#notes + 1] = "Guild data is out of date. Run the uploader."
        end
    end

    local init_now = tonumber(opts.now) or tonumber(opts.seed_time)
    Store.prune_outbox(db, init_now)
    local max_outbox = opts.max_outbox or Store.DEFAULT_MAX_OUTBOX
    cap_outbox(db, max_outbox, init_now)

    local season_id = data and data.season and tonumber(data.season.id) or nil
    if season_id and season_id <= 0 then season_id = nil end
    local base_revision = data and data.season and tonumber(data.season.ledger_revision) or 0
    local chars = data and data.characters or {}
    local seen_slots = {}
    local delivered_slots = {}
    local delivered_recipients = {}
    local contradictions = {}
    local slot_claims = {}
    local original_slot_claims = {}
    local slot_guest_claims = {}
    local night_awards = {}
    local night_by_slot = {}
    local seen_quality = {}
    local chains_by_item, chains_by_id, chain_by_key, chain_walk = {}, {}, {}, nil
    if data and data.schema == Store.DATA_SCHEMA and data.chains and #data.chains > 0 then
        local key = tostring(data.raid.id)
        local kept = db.chain_raids[key]
        if not kept or kept.snapshot_id ~= data.snapshot.id then
            kept = {snapshot_id = data.snapshot.id, copies = {}, codes = {}, holders = {}, handoffs = {}, peers = {}, rseq = 0}
            db.chain_raids[key] = kept
        end
        kept.presence = kept.presence or {}
        kept.peer_offers = kept.peer_offers or {}
        kept.legacy_clients = kept.legacy_clients or {}
        if #kept.copies > 0 then kept.loot_opened = true end
        chain_walk = kept
        for _, chain in ipairs(data.chains) do
            chains_by_item[chain.precursor_id], chains_by_id[chain.id] = chain, chain
        end
        for _, copy in ipairs(kept.copies) do
            chain_by_key[copy.copy_key] = copy
            if copy.candidates and #copy.candidates == 0 then
                local first_member = copy.loot_order[1]
                if not first_member or copy.loot_open[first_member].lootable == nil then copy.candidates = nil end
            end
        end
        for _, id in ipairs(data.unreported_raids or {}) do
            notes[#notes + 1] = string.format("Raid #%d has no loot report yet.", id)
        end
        for _, report in ipairs(data.raid_reports or {}) do
            if report.state == "reported_with_gap" and type(report.raid_id) == "number" then
                notes[#notes + 1] = string.format("Raid #%d reported with a gap.", report.raid_id)
            end
        end
    end
    prune_chain_raids(db, data and data.raid and data.raid.id and tostring(data.raid.id) or nil)
    local next_order = 1
    local writer_established = false

    -- 1. Load awards from Data.lua (settled, pending, unclaimed, conflict, undelivered).
    if data and type(data.awards) == "table" then
        for i = 1, #data.awards do
            local a = data.awards[i]
            if type(a) == "table" and type(a.slot_key) == "string" and a.slot_key ~= "" then
                seen_slots[a.slot_key] = true
                writer_established = true
                local raw_state = a.state
                if raw_state == nil then
                    raw_state = a.winner ~= nil and "delivered" or "unclaimed"
                end
                local st
                local is_assigned = (a.assigned == true) or (a.kind == "assigned")
                local unclaimed = false
                local actual_recipient = a.given_to
                if raw_state == "delivered" then
                    if a.winner == nil then
                        st = "no_claims"
                        unclaimed = true
                    else
                        st = "confirmed"
                        actual_recipient = actual_recipient or a.winner
                        delivered_slots[a.slot_key] = true
                        delivered_recipients[a.slot_key] = actual_recipient
                    end
                elseif raw_state == "pending" then
                    if is_assigned and a.winner == nil then
                        st = "assigned"
                    elseif a.winner == nil then
                        st = "no_claims"
                        unclaimed = true
                    elseif type(a.given_to) == "string" and a.given_to ~= "" then
                        delivered_slots[a.slot_key] = true
                        delivered_recipients[a.slot_key] = a.given_to
                        if same_name(a.given_to, a.winner) then
                            st = "given"
                        else
                            st = "wrong_recipient"
                        end
                    else
                        st = "give_to"
                    end
                elseif raw_state == "unclaimed" then
                    st = "no_claims"
                    unclaimed = true
                elseif raw_state == "conflict" then
                    st = "wrong_recipient"
                    delivered_slots[a.slot_key] = true
                    if type(actual_recipient) == "string" and actual_recipient ~= "" then
                        delivered_recipients[a.slot_key] = actual_recipient
                    end
                elseif raw_state == "undelivered" then
                    st = "undelivered"
                else
                    st = a.winner == nil and "no_claims" or "confirmed"
                    unclaimed = (a.winner == nil)
                end

                local historical = is_assigned
                local ord = not historical and (tonumber(a.order) or i) or nil
                if ord and ord >= next_order then next_order = ord + 1 end
                local rec = {
                    slot_key = a.slot_key,
                    batch_id = a.batch_id or batch_id_for_slot(a.slot_key, a.boss),
                    item_id = a.item_id,
                    name = a.name or a.slot_key,
                    boss = a.boss or "",
                    quality = a.quality or 4,
                    no_ledger = historical or a.chain == true,
                    historical = historical,
                    multi_slot = a.multi_slot == true,
                    order = ord,
                    winner = a.winner,
                    ledger = not historical and a.ledger or nil,
                    status = st,
                    unclaimed = unclaimed,
                    short_reason = historical and a.winner and ("Assigned to " .. a.winner .. ".") or nil,
                    data_state = raw_state,
                    actual_recipient = actual_recipient,
                    reported_to = (st == "no_claims" and not is_assigned and a.winner == nil and type(a.reported_to) == "string" and a.reported_to ~= "") and a.reported_to or nil,
                    from_data = true,
                    ledger_applied = historical,
                    passes = copy_deep(a.passes or {}),
                    claimants = copy_deep(a.claimants or {}),
                    ui_claimants = {},
                    contradictions = {},
                }
                night_awards[#night_awards + 1] = rec
                night_by_slot[rec.slot_key] = rec
            end
        end
    end

    -- 2. Replay unacked outbox events ordered by (at, seq) (Contract c).
    -- Rule 24 keeps acknowledged events for 30 days; replay only unacked events (seq > acked_seq).
    local last_emitted_roster_sig = nil
    local last_emitted_roster_at = nil
    local last_handoff = nil
    local early_givens = {}
    local function replay_given(ev)
        local ch = Rule.match_character(ev.to, chars)
        local canonical_to = ch and ch.name or Rule.strip_realm(ev.to)
        local slot_key = delivery_slot_key(night_by_slot, ev.slot_key, ev.item_id, ev.name)
        -- An undelivered decision stays closed: its slot is never marked as delivered.
        if slot_key and night_by_slot[slot_key] and night_by_slot[slot_key].status == "undelivered" then return end
        if slot_key and delivered_slots[slot_key] then
            local existing_rec = night_by_slot[slot_key]
            local first_to = delivered_recipients[slot_key] or (existing_rec and existing_rec.actual_recipient) or nil
            if not has_no_claims(existing_rec) and (first_to == nil or not same_name(first_to, canonical_to)) then
                local entry = {
                    slot_key = slot_key,
                    item_id = ev.item_id or (existing_rec and existing_rec.item_id) or nil,
                    name = ev.name or (existing_rec and existing_rec.name) or "Unknown item",
                    expected = (existing_rec and existing_rec.winner) or first_to,
                    first_recipient = first_to,
                    actual = canonical_to,
                    at = ev.at or 0,
                }
                contradictions[#contradictions + 1] = entry
                if existing_rec then
                    existing_rec.contradictions = existing_rec.contradictions or {}
                    existing_rec.contradictions[#existing_rec.contradictions + 1] = entry
                end
            end
            return
        end
        if slot_key then
            delivered_slots[slot_key] = true
            delivered_recipients[slot_key] = canonical_to
        end
        local matched = find_matching_award_in_list(night_awards, night_by_slot, ev.item_id, ev.name, canonical_to, slot_key)
        if not matched or matched.data_state == "delivered" then return end
        if not slot_key and type(matched.slot_key) == "string" and matched.slot_key ~= "" then
            delivered_slots[matched.slot_key] = true
            delivered_recipients[matched.slot_key] = canonical_to
        end
        matched.actual_recipient = canonical_to
        if matched.winner and same_name(matched.winner, canonical_to) then
            matched.status = "given"
        elseif matched.status ~= "no_claims" then
            matched.status = "wrong_recipient"
        end
    end
    local outbox_sorted = {}
    local replay_after_seq = db.acked_seq or 0
    for i = 1, #db.outbox do
        local ev = db.outbox[i]
        if type(ev) == "table" and (tonumber(ev.seq) or 0) > replay_after_seq then
            outbox_sorted[#outbox_sorted + 1] = ev
        end
    end
    table.sort(outbox_sorted, compare_events)

    for i = 1, #outbox_sorted do
        local ev = outbox_sorted[i]
        if type(ev) == "table" and in_data_raid_window(data, ev.at) and event_in_package(data, ev) then
            if ev.kind == "roster" and type(ev.members) == "table" and #ev.members > 0 then
                last_emitted_roster_sig = roster_signature(ev.members)
                last_emitted_roster_at = ev.at
            elseif ev.kind == "handoff" and type(ev.to) == "string" and ev.to ~= "" then
                writer_established = true
                last_handoff = {
                    to = Rule.strip_realm(ev.to),
                    from = (type(ev.from) == "string" and ev.from ~= "") and Rule.strip_realm(ev.from) or nil,
                    at = ev.at or 0,
                }
            elseif ev.kind == "loot_seen" and type(ev.items) == "table" then
                writer_established = true
                for j = 1, #ev.items do
                    local it = ev.items[j]
                    if type(it) == "table" and type(it.slot_key) == "string" and it.slot_key ~= "" then
                        seen_slots[it.slot_key] = true
                        local q = tonumber(it.quality)
                        if q then seen_quality[it.slot_key] = q end
                    end
                end
            elseif ev.kind == "claims" and type(ev.slot_key) == "string" and ev.slot_key ~= "" then
                seen_slots[ev.slot_key] = true
                -- The clicks of senders that Data.lua does not list (guest = true) are evidence for the bot. They never count here.
                local counted, guests = {}, {}
                for j = 1, #(ev.entries or {}) do
                    local entry = ev.entries[j]
                    if type(entry) == "table" and entry.guest == true then
                        guests[#guests + 1] = entry
                    else
                        counted[#counted + 1] = entry
                    end
                end
                local own = copy_deep(ev)
                own.entries = counted
                if not original_slot_claims[ev.slot_key] then
                    original_slot_claims[ev.slot_key] = copy_deep(own)
                end
                slot_claims[ev.slot_key] = copy_deep(own)
                slot_guest_claims[ev.slot_key] = #guests > 0 and guests or nil
            elseif ev.kind == "award" and ev.assigned ~= true and type(ev.slot_key) == "string" and ev.slot_key ~= "" then
                seen_slots[ev.slot_key] = true
                writer_established = true
                local ord = not ev.chain and (tonumber(ev.order) or next_order) or nil
                if ord and ord >= next_order then next_order = ord + 1 end
                local rec = night_by_slot[ev.slot_key]
                local claims_ref = slot_claims[ev.slot_key]
                local b_id = ev.batch_id or (claims_ref and claims_ref.batch_id) or batch_id_for_slot(ev.slot_key, ev.boss)
                local ms = (ev.multi_slot == true) or (claims_ref and claims_ref.multi_slot == true)
                local ev_quality = tonumber(ev.quality) or seen_quality[ev.slot_key]
                -- A delivered or undelivered record keeps its data. A delivered one still takes a later correction of its result.
                local keep = rec ~= nil and (rec.data_state == "undelivered" or is_terminal_delivery_status(rec.status))
                    and not (rec.status ~= "undelivered" and (tonumber(ev.revision) or 1) > (rec.award_revision or 1)
                        and same_result(rec, ev))
                if not rec then
                    local rec_quality = ev_quality or 4
                    rec = {
                        slot_key = ev.slot_key,
                        batch_id = b_id,
                        item_id = ev.item_id,
                        name = ev.name or ev.slot_key,
                        boss = ev.boss or "",
                        quality = rec_quality,
                        prized = (not ev.chain) and ((ev.ledger == "prized") or Rule.is_prized(ev.name, ev.item_id, data and data.prized or {}, rec_quality)) or false,
                        no_ledger = ev.chain == true,
                        multi_slot = ms,
                        order = ord,
                        winner = ev.winner,
                        ledger = (not ev.chain) and ev.ledger or nil,
                        selected_group = (not ev.chain) and ev.selected_group or nil,
                        contested = (not ev.chain) and (ev.contested == true) or false,
                        status = (ev.winner and "give_to" or "no_claims"),
                        unclaimed = (not ev.chain) and (ev.winner == nil) or false,
                        short_reason = ev.chain and "Legendary list" or nil,
                        award_emitted = true,
                        ledger_applied = ev.chain,
                        passes = copy_deep(ev.passes or {}),
                        claimants = copy_deep(ev.claimants or {}),
                        ui_claimants = {},
                        contradictions = {},
                    }
                    night_awards[#night_awards + 1] = rec
                    night_by_slot[rec.slot_key] = rec
                else
                    if not keep then
                        rec.batch_id = b_id or rec.batch_id
                        rec.multi_slot = ms or rec.multi_slot
                        if ev_quality then rec.quality = ev_quality end
                        rec.no_ledger = ev.chain == true
                        rec.prized = (not rec.no_ledger) and ((ev.ledger == "prized") or Rule.is_prized(ev.name or rec.name, ev.item_id or rec.item_id, data and data.prized or {}, rec.quality)) or false
                        rec.claimants = copy_deep(ev.claimants or rec.claimants)
                        rec.passes = copy_deep(ev.passes or rec.passes)
                        if ev.chain then
                            rec.selected_group = nil
                        else
                            rec.selected_group = ev.selected_group or rec.selected_group
                        end
                        rec.award_emitted = true
                    end
                    if not keep and rec.data_state ~= "delivered" and rec.status ~= "confirmed" then
                        rec.order = ord
                        rec.item_id = ev.item_id or rec.item_id
                        rec.name = ev.name or rec.name
                        rec.boss = ev.boss or rec.boss
                        if not is_terminal_delivery_status(rec.status) then
                            rec.winner = ev.winner
                            if rec.no_ledger then
                                rec.ledger = nil
                            else
                                rec.ledger = ev.ledger
                            end
                            rec.status = (ev.winner and "give_to" or "no_claims")
                            rec.unclaimed = (not rec.no_ledger) and (ev.winner == nil) or false
                        end
                    end
                end
                if not keep then
                    if (tonumber(ev.revision) or 1) <= 1 and (tonumber(ev.seq) or 0) > (rec.award_seq or 0) then
                        rec.award_seq = tonumber(ev.seq)
                        rec.reported_to = nil
                    elseif rec.winner or rec.historical then
                        rec.reported_to = nil
                    end
                end
                if not keep and not ev.chain and not rec.historical then
                    local current = night_by_slot[ev.slot_key]
                    if current then
                        current.sent_numbers = award_numbers(ev.winner, ev.ledger, ev.selected_group, ev.claimants)
                        current.award_revision = tonumber(ev.revision) or 1
                    end
                end
                -- A delivery that came before this award books now, so no later event of the slot can pass it.
                local j = 1
                while early_givens[j] do
                    local given = early_givens[j]
                    if given.slot_key == ev.slot_key and delivery_slot_key(night_by_slot, given.slot_key, given.item_id, given.name) then
                        table.remove(early_givens, j)
                        replay_given(given)
                    else
                        j = j + 1
                    end
                end
            elseif ev.kind == "given" and ev.how == "manual_unclaimed" then
                -- An officer note is never a delivery: it fills reported_to and nothing else. An invalid note leaves the copy open for a later valid one.
                local rec = type(ev.slot_key) == "string" and night_by_slot[ev.slot_key] or nil
                local ch = type(ev.to) == "string" and Rule.match_character(ev.to, chars) or nil
                if rec and ch and not Rule.is_guest_character(ch)
                    and (not rec.award_seq or tonumber(ev.seq) > rec.award_seq)
                    and rec.reported_to == nil and rec.status == "no_claims" and rec.winner == nil and rec.ledger == nil
                    and rec.historical ~= true and rec.closed_season ~= true
                    and Rule.same_item(rec.item_id, rec.name, ev.item_id, ev.name)
                then
                    rec.reported_to = ch.name
                end
            elseif ev.kind == "given" and type(ev.to) == "string" and ev.to ~= "" then
                -- A delivery can come before the award of its slot. It waits, so that its item can be checked.
                if type(ev.slot_key) == "string" and ev.slot_key ~= "" and not night_by_slot[ev.slot_key] then
                    early_givens[#early_givens + 1] = ev
                else
                    replay_given(ev)
                end
            end
        end
    end

    for _, ev in ipairs(early_givens) do replay_given(ev) end

    local craft_download_decoded = (raw_crafts == nil)
    local craft_download_value = nil
    local function decode_craft_download(intern, pause)
        if not craft_download_decoded then
            craft_download_decoded = true
            local raw = raw_crafts
            raw_crafts = nil
            craft_download_value = raw and Crafts.decode_download(raw, intern, pause) or nil
        end
        return craft_download_value
    end

    local state = {
        db = db,
        data = data,
        _decode_craft_download = decode_craft_download,
        _compact_craft_download = function()
            if craft_download_value then
                Crafts.compact_download(craft_download_value)
            end
        end,
        addon_version = opts.addon_version or Store.ADDON_VERSION,
        sync_status = sync_status,
        data_invalid = data_invalid,
        data_error = data_error,
        data_error_message = data_error_message,
        notes = notes,
        records = records,
        records_raw = records_raw,
        max_outbox = max_outbox,
        minimum_loot_quality = opts.minimum_loot_quality,
        roster_debounce = opts.roster_debounce or Store.DEFAULT_ROSTER_DEBOUNCE,
        season_id = season_id,
        confirmed_ledgers = nil,
        won_copies = {},
        base_ledger_revision = base_revision,
        local_ledger_revision = base_revision,
        chains_by_item = chains_by_item,
        chains_by_id = chains_by_id,
        chain_by_key = chain_by_key,
        chain_walk = chain_walk,
        chain_peer_status = chain_walk and chain_walk.peers or {},
        chain_remote_offer = db.chain_remote_offer,
        live = opts.live == true,
        seen_slots = seen_slots,
        delivered_slots = delivered_slots,
        delivered_recipients = delivered_recipients,
        contradictions = contradictions,
        slot_claims = slot_claims,
        original_slot_claims = original_slot_claims,
        slot_guest_claims = slot_guest_claims,
        batch_rosters = {},
        recent_slot_echoes = {},
        slot_candidates = {},
        night_awards = night_awards,
        night_by_slot = night_by_slot,
        active_batch = {},
        active_batch_id = nil,
        active_boss = "",
        selected_slot_key = nil,
        next_order = next_order,
        raid_members = {},
        roster_ver = 1,
        attendance = {},
        pending_roster = nil,
        pending_roster_since = nil,
        last_roster_at = nil,
        last_periodic_roster_at = nil,
        last_emitted_roster_sig = last_emitted_roster_sig,
        last_emitted_roster_at = last_emitted_roster_at,
        role = "idle", -- "deciding" | "following" | "idle" | "demo" | "demo_raider"
        mode = "raider", -- "raider" | "standin" | "loot_master" | "demo"
        self_name = nil,
        active_lm = nil,
        authorized_writer = nil,
        writer_established = writer_established,
        handoff_writer = nil,
        handoff_from = nil,
        last_handoff = last_handoff,
        applied_handoffs = {},
        last_known_ml = nil,
        last_known_rl = nil,
        member_ranks = {},
        remote_lm = nil,
        can_take_over = false,
        takeover_active = false,
        in_raid = false,
        last_error = "none",
        -- In-raid claims live state (LM + Raider + Presence).
        addon_presence = chain_walk and chain_walk.presence or {},
        legacy_clients = chain_walk and chain_walk.legacy_clients or {},
        presence_sent = false,
        claim_window = nil,
        raider_window = nil,
    }

    setmetatable(state, {
        __index = function(_, key)
            if key == "craft_download" then
                return decode_craft_download()
            end
        end,
    })

    if chain_walk then
        for _, pending in ipairs(chain_walk.copies) do
            if pending.state ~= "delivered" and closed_season_chain_item(state, pending.item_id, pending.name) then
                hold_closed_chain_copy(state, pending)
            elseif fallback_claims_closed(pending) then
                local saved = state.slot_claims[pending.copy_key] or pending.fallback_claims
                if type(saved) == "table" and not state.slot_claims[pending.copy_key] then
                    state.slot_claims[pending.copy_key] = copy_deep(saved)
                    state.original_slot_claims[pending.copy_key] = state.original_slot_claims[pending.copy_key] or copy_deep(saved)
                end
                if not chain_walk.ended and type(saved) == "table"
                    and has_earlier_orders(state, pending.fallback_order)
                    and not has_decided_slot(state, pending.copy_key)
                then
                    Store.chain_rec(state, pending)
                else
                    hold_chain_copy(state, pending, chain_walk.ended and Store.CHAIN_END_HOLD_TEXT or Store.CHAIN_LOST_TEXT)
                end
            elseif pending.custody and pending.state ~= "delivered" then
                Store.chain_rec(state, pending)
            end
        end
        local offer = Store.chain_active_offer(state)
        if offer then
            state.chain_local_offer = copy_deep(offer)
            state.chain_local_offer.raid_id = data.raid.id
            state.chain_local_offer.snapshot_id = chain_walk.snapshot_id
            state.chain_local_offer.window_sec = 60
            state.chain_send_offer = state.chain_local_offer
        end
    end
    update_mode(state)
    -- Item 3b: the replay above knows no season map, so it read a delivery of an award with no winner as a wrong recipient. A closed-season item has no wrong recipient.
    for i = 1, #state.night_awards do mark_closed_season(state, state.night_awards[i], false) end
    Store.rebuild_confirmed_state(state)

    for i = 1, #state.night_awards do
        local rec = state.night_awards[i]
        if type(rec.claimants) == "table" and #rec.claimants > 0 then
            populate_ui_claimants_from_claimants(rec, state.confirmed_ledgers, state)
        end
    end

    return state
end

-- Appends a frozen event copy to the outbox. Written events are never mutated later.
function Store.push_event(state, kind, fields, now)
    local ev = copy_deep(fields) or {}
    local walk = state.chain_walk
    if walk and RAID_EVENT_KINDS[kind] then
        local copy = state.chain_by_key[ev.slot_key]
        if copy and kind ~= "loot_seen" then
            ev.copy_key, ev.chain_id, ev.attempt = copy.copy_key, copy.chain_id, copy.attempt
        end
        local custody_trade = kind == "given" and ev.how == "trade" and copy and copy.custody and copy.custody_local ~= false
        if state.role == "deciding" or kind == "raid_end" or custody_trade then
            if not walk.ended or (kind == "given" and ev.how ~= "manual_unclaimed") then
                walk.rseq = walk.rseq + 1
                ev.rseq = walk.rseq
            end
        end
        ev.snapshot_id, ev.install_id = walk.snapshot_id, state.db.install_id
    end
    ev.seq = state.db.next_seq
    ev.kind = kind
    ev.at = now or 0
    if RAID_EVENT_KINDS[kind] then
        -- The raid id counts only with its package: a Data.lua with no package_id (an older bot, or two raids that run together with no way to tell which one is this officer's) leaves the event unbound, and the bot holds it instead of trusting the raid id.
        local raid_id, package_id = package_stamp(state.data)
        if package_id ~= nil then ev.raid_id, ev.package_id = raid_id, package_id end
    end
    state.db.next_seq = state.db.next_seq + 1
    state.db.outbox[#state.db.outbox + 1] = ev
    cap_outbox(state.db, state.max_outbox, now)
    return ev
end

function Store.chain_for_item(state, item_id, name)
    local chain = state.chains_by_item[item_id]
    if not chain or closed_season_chain_item(state, item_id, name) then return nil end
    return chain
end

function Store.chain_copy(state, key)
    return state.chain_by_key[key]
end

function Store.chain_custody_counts(state)
    local walk = state.chain_walk
    if not walk then return nil end
    local counts = {}
    for _, copy in ipairs(walk.copies) do
        if copy.custody and copy.custody_local == true and copy.state ~= "delivered" then
            counts[copy.item_id] = (counts[copy.item_id] or 0) + 1
        end
    end
    return counts
end

function Store.chain_active_offer(state)
    local walk = state.chain_walk
    local copy = walk and state.chain_by_key[walk.active_copy]
    if copy and copy.state == "open" then return copy.offers[#copy.offers], copy end
end

function Store.chain_version_ok(state, name, allow_unknown_peer)
    if not state.chain_walk then return true end
    local version = state.addon_version
    if not same_name(name, state.self_name) then
        local key = Rule.lower_trim(Rule.strip_realm(name or ""))
        local presence = state.addon_presence[key]
        local legacy = state.legacy_clients[key]
        version = presence and presence.version
        if not Rule.is_update_version(version) then version = legacy and legacy.version end
        if not Rule.is_update_version(version) then return allow_unknown_peer == true end
    end
    return Rule.is_update_version(version) and not Rule.is_newer_version(state.data.min_writer_version, version)
end

function Store.chain_candidate(state, copy, name)
    local chain = state.chains_by_id[copy.chain_id]
    if not chain then return nil end
    for _, candidate in ipairs(chain.candidates) do
        if same_name(candidate.main, name) then return candidate end
    end
end

function Store.chain_give_allowed(state, rec)
    if rec.historical or closed_season_chain_item(state, rec.item_id, rec.name) then return false end
    local copy = state.chain_by_key[rec.slot_key]
    if not copy then return true end
    return copy.state == "awarded" and not copy.custody and same_name(rec.winner, copy.winner) and
        not Rule.chain_exclusion(Store.chain_candidate(state, copy, rec.winner), state.chain_walk, copy)
end

function Store.chain_status(state)
    local walk = state.chain_walk
    if not walk then return nil end
    local status = {
        raid_id = state.data.raid.id, snapshot_id = state.data.snapshot.id, install_id = state.db.install_id,
        last_rseq = walk.rseq, active_copy = walk.active_copy, copies = {}, loot_open = {}, offers = {}, passes = {},
        failures = {}, holders = {}, codes = {},
    }
    for _, copy in ipairs(walk.copies) do
        local closed = fallback_claims_closed(copy)
        status.copies[#status.copies + 1] = {
            copy_key = copy.copy_key, slot_key = copy.slot_key, chain_id = copy.chain_id, attempt = copy.attempt,
            state = copy.state, winner_member_id = copy.winner_member_id, roster_ref = copy.roster_ref,
            loot_seen_ref = copy.loot_seen_ref, awarded_at = copy.awarded_at, route = copy.route, custody = copy.custody,
            has_loot_list = copy.candidates and #copy.candidates > 0 or nil,
            fallback_closed_attempt = closed and copy.fallback_closed_attempt or nil,
            fallback_order = closed and copy.fallback_order or nil,
        }
        if closed then
            local claims = state.slot_claims[copy.copy_key] or copy.fallback_claims
            if type(claims) == "table" then
                status.fallback_claims = status.fallback_claims or {}
                status.fallback_entries = status.fallback_entries or {}
                status.fallback_claims[#status.fallback_claims + 1] = {
                    copy_key = copy.copy_key, opened_at = claims.opened_at, closed_at = claims.closed_at,
                    closed_by = claims.closed_by, multi_slot = claims.multi_slot == true,
                    revision = tonumber(claims.revision) or 1,
                }
                for _, entry in ipairs(claims.entries or {}) do
                    status.fallback_entries[#status.fallback_entries + 1] = {
                        copy_key = copy.copy_key, name = entry.name, claim = entry.claim,
                        source = entry.source, at = entry.at, reason = entry.reason or "",
                    }
                end
            end
        end
        for _, key in ipairs(copy.loot_order) do status.loot_open[#status.loot_open + 1] = copy.loot_open[key] end
        for _, offer in ipairs(copy.offers) do status.offers[#status.offers + 1] = offer end
        for member in pairs(copy.passes) do
            status.passes[#status.passes + 1] = {copy_key = copy.copy_key, member_id = member}
        end
        for _, failure in pairs(copy.failures) do status.failures[#status.failures + 1] = failure end
    end
    for chain, members in pairs(walk.holders) do
        for member in pairs(members) do
            status.holders[#status.holders + 1] = {chain_id = chain, member_id = member}
        end
    end
    for code in pairs(walk.codes) do status.codes[#status.codes + 1] = code end
    table.sort(status.codes)
    return status
end

function Store.chain_notice(state, message)
    state.chain_notice_text = message
    state.chain_notice_pending = true
end

Store.CHAIN_LOST_TEXT = "The loot master change lost the Bough list. An officer must fix it."
Store.CHAIN_END_HOLD_TEXT = "The raid ended while the Bough waited for an earlier item. An officer must resolve it."

-- The status belongs to the old writer. The next writer saves the exact evidence it used.
function Store.note_chain_handoff(walk, from, to, last_rseq)
    if not from or not to or from == to then return end
    for _, handoff in ipairs(walk.handoffs) do
        if handoff.from_install_id == from and handoff.to_install_id == to and handoff.last_rseq == last_rseq then return end
    end
    walk.handoffs[#walk.handoffs + 1] = {from_install_id = from, to_install_id = to, last_rseq = last_rseq}
end

function Store.chain_handoff_fields(state, old, new)
    local fields = {from = old, to = new}
    local walk = state.chain_walk
    if not walk or not old then return fields end
    local key = Rule.lower_trim(Rule.strip_realm(old))
    local status = state.chain_peer_status[key]
    local presence = state.addon_presence[key]
    if presence and presence.install_id then
        fields.from_install_id, fields.last_rseq = presence.install_id, presence.chain_rseq or 0
    end
    local prior_offer = walk.peer_offers[key]
    if status then
        fields.from_install_id, fields.last_rseq = status.install_id, status.last_rseq
        if prior_offer and same_name(prior_offer.writer, old) then
            local found = false
            for _, offer in ipairs(status.offers) do
                if offer.copy_key == prior_offer.copy_key and offer.offer_no >= prior_offer.offer_no then
                    found = true
                    break
                end
            end
            if not found then
                fields.held_copy = prior_offer.copy_key
                status = nil
            end
        end
    end
    Store.note_chain_handoff(walk, fields.from_install_id, state.db.install_id, fields.last_rseq or 0)
    walk.held_renewal = nil
    walk.hold_unknown = nil
    walk.end_requested = nil
    if not status then
        local prior_item = prior_offer and copy_key_item_id(prior_offer.copy_key)
        if prior_offer and same_name(prior_offer.writer, old) and not (prior_item and closed_season_chain_item(state, prior_item, nil)) then
            fields.held_copy = prior_offer.copy_key
            walk.held_renewal = {copy_key = prior_offer.copy_key, member_id = prior_offer.member_id, main = prior_offer.main}
            walk.codes[prior_offer.code] = true
        elseif (fields.last_rseq or 0) > 0 then
            walk.held_renewal = {}
        end
        return fields
    end
    fields.chain_status = {
        active_copy = status.active_copy, copies = status.copies, loot_open = status.loot_open, offers = status.offers,
        passes = status.passes, failures = status.failures, holders = status.holders, codes = status.codes,
    }
    if #status.copies > 0 then walk.loot_opened = true end
    walk.copies, walk.codes, walk.holders = {}, {}, {}
    walk.active_copy = status.active_copy
    local previous_copies = state.chain_by_key
    state.chain_by_key = {}
    for _, row in ipairs(status.copies) do
        local copy = copy_deep(row)
        local chain = state.chains_by_id[copy.chain_id]
        copy.item_id, copy.name, copy.quality = chain.precursor_id,
            chain.precursor_id == Rule.BOUGH_ID and Rule.BOUGH_NAME or chain.name, 4
        for _, candidate in ipairs(chain.candidates) do
            if candidate.member_id == copy.winner_member_id then copy.winner = candidate.main break end
        end
        copy.source_guid = copy.copy_key:match("^%d+:([^:]+):")
        local previous = previous_copies[copy.copy_key]
        if copy.custody then copy.custody_local = previous and previous.custody == true and previous.custody_local == true or false end
        copy.needs_reopen = true
        copy.candidates = copy.has_loot_list and {} or nil
        copy.loot_open, copy.loot_order, copy.offers, copy.passes, copy.failures = {}, {}, {}, {}, {}
        walk.copies[#walk.copies + 1] = copy
        state.chain_by_key[copy.copy_key] = copy
    end
    for _, row in ipairs(status.loot_open) do
        local copy = state.chain_by_key[row.copy_key]
        copy.loot_open[row.member_id] = row
        copy.loot_order[#copy.loot_order + 1] = row.member_id
        if row.lootable ~= nil then
            copy.candidates = copy.candidates or {}
            if row.lootable then copy.candidates[#copy.candidates + 1] = row.main end
        end
    end
    for _, copy in ipairs(walk.copies) do
        if copy.candidates and #copy.candidates == 0 then copy.candidates[1] = "(No chain candidates)" end
    end
    for _, row in ipairs(status.offers) do
        local copy = state.chain_by_key[row.copy_key]
        copy.offers[#copy.offers + 1] = copy_deep(row)
    end
    for _, row in ipairs(status.passes) do state.chain_by_key[row.copy_key].passes[row.member_id] = true end
    for _, row in ipairs(status.failures) do state.chain_by_key[row.copy_key].failures[row.member_id] = row end
    for _, row in ipairs(status.holders) do
        walk.holders[row.chain_id] = walk.holders[row.chain_id] or {}
        walk.holders[row.chain_id][row.member_id] = true
    end
    for _, code in ipairs(status.codes) do walk.codes[code] = true end
    local open = state.chain_by_key[walk.active_copy]
    if open and open.state == "open" then open.state = "inherited" end
    local fallback_by_key = {}
    for _, row in ipairs(status.fallback_claims or {}) do
        fallback_by_key[row.copy_key] = {meta = row, entries = {}}
    end
    for _, row in ipairs(status.fallback_entries or {}) do
        local bucket = fallback_by_key[row.copy_key]
        if bucket then
            bucket.entries[#bucket.entries + 1] = {
                name = row.name, claim = row.claim, source = row.source, at = row.at, reason = row.reason or "",
            }
        end
    end
    local held_status_copies = nil
    for i, copy in ipairs(walk.copies) do
        if copy.state ~= "delivered" and closed_season_chain_item(state, copy.item_id, copy.name) then
            hold_closed_chain_copy(state, copy)
            if not held_status_copies then
                held_status_copies = copy_deep(status.copies)
                fields.chain_status.copies = held_status_copies
            end
            held_status_copies[i].state = "held"
            held_status_copies[i].winner_member_id = nil
            held_status_copies[i].awarded_at = nil
            held_status_copies[i].route = nil
            held_status_copies[i].fallback_closed_attempt = nil
            held_status_copies[i].fallback_order = nil
            if fields.chain_status.active_copy == copy.copy_key then fields.chain_status.active_copy = nil end
        elseif fallback_claims_closed(copy) then
            local bucket = fallback_by_key[copy.copy_key]
            if bucket and has_earlier_orders(state, copy.fallback_order) and not has_decided_slot(state, copy.copy_key) then
                local meta = bucket.meta
                local claims_fields = {
                    slot_key = copy.copy_key, batch_id = copy.copy_key, item_id = copy.item_id, name = copy.name,
                    opened_at = meta.opened_at, closed_at = meta.closed_at, closed_by = meta.closed_by,
                    multi_slot = meta.multi_slot == true, revision = meta.revision, entries = copy_deep(bucket.entries),
                }
                copy.fallback_claims = copy_deep(claims_fields)
                local previous = previous_copies[copy.copy_key]
                local already_wrote = previous and previous.fallback_closed_attempt == copy.fallback_closed_attempt
                    and previous.fallback_claims_inherited ~= true
                copy.fallback_claims_inherited = not already_wrote and true or nil
                state.slot_claims[copy.copy_key] = copy_deep(claims_fields)
                state.original_slot_claims[copy.copy_key] = copy_deep(claims_fields)
                Store.chain_rec(state, copy)
            else
                hold_chain_copy(state, copy, Store.CHAIN_LOST_TEXT)
                if not held_status_copies then
                    held_status_copies = copy_deep(status.copies)
                    fields.chain_status.copies = held_status_copies
                end
                held_status_copies[i].state = "held"
                held_status_copies[i].fallback_closed_attempt = nil
                held_status_copies[i].fallback_order = nil
                if fields.chain_status.active_copy == copy.copy_key then fields.chain_status.active_copy = nil end
            end
        elseif copy.custody and copy.state ~= "delivered" then
            Store.chain_rec(state, copy)
        end
    end
    return fields
end

function Store.chain_end(state, now)
    local walk = state.chain_walk
    if not walk or not walk.started or walk.ended then return nil end
    local blocked = false
    for _, copy in ipairs(walk.copies) do
        if fallback_claims_closed(copy) then
            blocked = true
            break
        end
    end
    local copies = {}
    for i, copy in ipairs(walk.copies) do
        if blocked and (fallback_claims_closed(copy) or copy.state == "seen" or copy.state == "failed") then
            hold_chain_copy(state, copy, Store.CHAIN_END_HOLD_TEXT)
        end
        copies[i] = copy.copy_key
    end
    local ev = Store.push_event(state, "raid_end", {
        final_rseq = walk.rseq + 1, handoffs = walk.handoffs, copies = copies,
    }, now)
    walk.ended = true
    return ev
end

local function craft_pending_key(guild, owner, profession, op)
    return table.concat({guild, owner, profession, op}, "\031")
end

local function craft_pending_allowed(state, session)
    return state.sync_status == "synced" and state.data.guild == session.roster.name
        and session.roster.officer == true
end

function Store.defer_craft(state, session, observation, source, now)
    if not session.roster or not craft_pending_allowed(state, session) then return false end
    local owner = Crafts.identity(observation.character, session.realm)
    if not owner or not session.roster.members[owner]
        or (source == "self" and owner ~= session.key) or (source == "owner" and owner == session.key)
        or (source ~= "self" and source ~= "owner")
        or (owner == session.key and not session.own.share_crafts and observation.op ~= "remove")
        or not Crafts.valid_time(observation.scanned_at, now)
    then return false end

    -- The guild roster has already verified the full in-game identity.
    local name = Crafts.character_name(observation.character)
    if owner ~= Crafts.identity(name, session.realm) then return false end
    local event = Crafts.observation(observation, name, observation.scanned_at)
    if not event or event.hash ~= observation.hash then return false end

    local pending = state.db.crafts.pending
    local key = craft_pending_key(session.guild, owner, event.profession, event.op)
    local previous = pending[key]
    if previous and previous.scanned_at and previous.scanned_at >= event.scanned_at then return false end
    pending[key] = {
        guild = session.guild, owner = owner, character = event.character, profession = event.profession,
        op = event.op, scanned_at = event.scanned_at, hash = event.hash, source = source,
    }
    return true
end

local function craft_is_new(event, row)
    if not row then return true end
    local cutoff, previous = row.remove, row[event.op]
    return (event.op == "remove" or not cutoff or event.scanned_at > cutoff.scanned_at)
        and (not previous or event.scanned_at > previous.scanned_at)
end

function Store.compact_craft_download(state)
    if state and state._compact_craft_download then
        state._compact_craft_download()
    end
end

function Store.flush_crafts(state, session, now)
    if not session.roster or not craft_pending_allowed(state, session) or not Crafts.valid_time(now, now) then return 0 end
    local db = state.db
    local cache = session.cache
    local outbox_keys, total_bytes, unacked_bytes, unacked_count = {}, 0, 0, 0
    for _, ev in ipairs(db.outbox) do
        if ev.kind == "crafts" then
            local bytes = Crafts.event_bytes(ev)
            total_bytes = total_bytes + bytes
            if ev.seq > db.acked_seq then
                unacked_bytes, unacked_count = unacked_bytes + bytes, unacked_count + 1
            end
            local name = Rule.lower_trim(ev.character)
            local rows = outbox_keys[name] or {}
            outbox_keys[name] = rows
            local row = rows[ev.profession] or {}
            rows[ev.profession] = row
            if not row[ev.op] or ev.scanned_at > row[ev.op].scanned_at then row[ev.op] = ev end
        end
    end

    local pending, queue = db.crafts.pending, {}
    for key, candidate in pairs(pending) do
        if type(candidate) ~= "table" or not Crafts.valid_time(candidate.scanned_at, now) then
            pending[key] = nil
        elseif candidate.guild == session.guild then
            local event = candidate
            local row = (cache[candidate.owner] or {})[event.profession]
            local current = row and row[event.op]
            local queued = (outbox_keys[Rule.lower_trim(event.character)] or {})[event.profession]
            if not session.roster.members[candidate.owner] or not current or current.source ~= candidate.source
                or current.scanned_at ~= event.scanned_at or current.hash ~= event.hash
                or not craft_is_new(event, queued)
                or (candidate.owner == session.key and not session.own.share_crafts and event.op ~= "remove")
            then
                pending[key] = nil
            else
                local upload = state.craft_download and state.craft_download.cache or {}
                local downloaded = upload[Rule.lower_trim(event.character)] or {}
                local latest = downloaded[event.profession]
                if not latest then
                    local first = Rule.lower_trim(event.character)
                    for registered, rows in pairs(upload) do
                        if registered:match("^(%S+)%s") == first and not craft_is_new(event, rows[event.profession]) then
                            latest = rows[event.profession]
                            break
                        end
                    end
                end
                if craft_is_new(event, latest) then
                    queue[#queue + 1] = {key = key, event = current, character = event.character}
                else
                    pending[key] = nil
                end
            end
        end
    end
    table.sort(queue, function(a, b)
        local left, right = a.event, b.event
        if (left.op == "remove") ~= (right.op == "remove") then return left.op == "remove" end
        if left.scanned_at ~= right.scanned_at then return left.scanned_at < right.scanned_at end
        return a.key < b.key
    end)
    local count = 0
    for _, candidate in ipairs(queue) do
        if unacked_count >= 64 or #db.outbox >= state.max_outbox - 64 or db.next_seq > 2000000000 then break end
        local current = candidate.event
        local ev = {character = candidate.character, profession = current.profession, op = current.op,
            scanned_at = current.scanned_at, hash = current.hash, skill = current.skill, max_skill = current.max_skill,
            recipes = current.recipes}
        local bytes = Crafts.event_bytes(ev, db.next_seq, now)
        if bytes <= Crafts.MAX_EVENT_BYTES and unacked_bytes + bytes <= 1024 * 1024 and total_bytes + bytes <= 8 * 1024 * 1024 then
            Store.push_event(state, "crafts", ev, now)
            pending[candidate.key] = nil
            total_bytes, unacked_bytes, unacked_count = total_bytes + bytes, unacked_bytes + bytes, unacked_count + 1
            count = count + 1
        end
    end
    return count
end

function Store.deferred_crafts(state)
    return count_keys(state.db.crafts.pending)
end

Store.GUILD_SYNC_VERSION = 1
Store.GUILD_SYNC_GUILD = "Tiger Team"

function Store.is_confirmed_guild_roster(roster, current_key)
    return type(roster) == "table"
        and roster.name == Store.GUILD_SYNC_GUILD
        and type(roster.members) == "table"
        and type(current_key) == "string"
        and current_key ~= ""
        and roster.members[current_key] ~= nil
        and roster.members[current_key] ~= false
end

local function collect_confirmed_keys(allowed, source, roster_members)
    if type(source) ~= "table" then return end
    for key, entry in pairs(source) do
        if type(key) == "string" and type(entry) == "table" and roster_members[key] then
            allowed[key] = true
        end
    end
end

-- Save exact lower-case character-realm keys of this account that appear on the confirmed Tiger Team roster.
function Store.sync_guild_membership(db, roster, current_key)
    if type(db) ~= "table" then return nil end
    if not Store.is_confirmed_guild_roster(roster, current_key) then
        db.guild_sync = nil
        return nil
    end
    local roster_members = roster.members
    local allowed = {[current_key] = true}
    if type(db.crafts) == "table" and db.crafts.v == 1 then
        collect_confirmed_keys(allowed, db.crafts.own, roster_members)
    end
    if type(db.talents) == "table" and db.talents.v == Talents.VERSION then
        collect_confirmed_keys(allowed, db.talents.own, roster_members)
    end
    if type(db.gear) == "table" and db.gear.v == Gear.VERSION then
        collect_confirmed_keys(allowed, db.gear.own, roster_members)
    end
    db.guild_sync = {v = Store.GUILD_SYNC_VERSION, guild = Store.GUILD_SYNC_GUILD, members = allowed}
    return db.guild_sync
end

local GUILD_ROSTER_CHANGED_GAP = 600
local GUILD_ROSTER_REPEAT = 6 * 3600
local GUILD_ROSTER_MAX = 1000

-- An officer's complete offline roster of the Tiger Team guild goes to the bot as `guild_roster`: the character names and,
-- when the game gave any, a `levels` array in the same order (0 for an unreadable level). No rank, note or online state.
-- At most one unacknowledged event waits in the outbox. The bot decides what a missing name means.
function Store.queue_guild_roster(state, session, now)
    local roster = session.roster
    if not roster or not craft_pending_allowed(state, session) or not Crafts.valid_time(now, now) then return false end
    local db = state.db
    local pending = 0
    for _, ev in ipairs(db.outbox) do
        if ev.seq > db.acked_seq then
            if ev.kind == "guild_roster" then return false end
            pending = pending + 1
        end
    end
    if db.next_seq > 2000000000 or pending >= state.max_outbox - 64 then return false end
    local rows = {}
    for _, member in pairs(roster.members) do
        local level = member.level
        if type(level) ~= "number" or level < 1 or level > 60 or level ~= math.floor(level) then level = 0 end
        rows[#rows + 1] = {name = Crafts.character_name(member.name), level = level}
    end
    table.sort(rows, function(a, b)
        if a.name ~= b.name then return a.name < b.name end
        return a.level < b.level
    end)
    if #rows == 0 or #rows > GUILD_ROSTER_MAX then return false end
    local names, levels, known = {}, {}, false
    for i, row in ipairs(rows) do
        names[i], levels[i] = row.name, row.level
        if row.level > 0 then known = true end
    end
    local sig = roster.name .. "\0" .. table.concat(names, "\0")
    if known then sig = sig .. "\1" .. table.concat(levels, ",") end
    local last = state.guild_roster_sent
    if last and last.sig == sig and now - last.at < GUILD_ROSTER_REPEAT then return false end
    if last and last.sig ~= sig and now - last.at < GUILD_ROSTER_CHANGED_GAP then return false end
    local event = {guild = roster.name, count = #names, names = names}
    if known then event.levels = levels end
    Store.push_event(state, "guild_roster", event, now)
    state.guild_roster_sent = {sig = sig, at = now}
    return true
end

function Store.set_role(state, role, active_lm, in_raid)
    state.role = role or "idle"
    state.active_lm = active_lm
    if type(active_lm) == "string" and active_lm ~= "" then
        state.authorized_writer = Rule.strip_realm(active_lm)
        if state.role == "deciding" or state.role == "demo" then
            state.self_name = state.self_name or Rule.strip_realm(active_lm)
        end
    else
        state.authorized_writer = nil
    end
    if in_raid ~= nil then state.in_raid = in_raid end
    if state.role == "deciding" or state.role == "demo" or state.role == "idle" or state.role == "demo_raider" then
        state.can_take_over = false
    end
    update_mode(state)
end

local function is_member_online_in_raid(state, name_key)
    if type(state.raid_members) ~= "table" or #state.raid_members == 0 then
        return true
    end
    for i = 1, #state.raid_members do
        local m = state.raid_members[i]
        if Rule.lower_trim(Rule.strip_realm(m.name)) == name_key then
            return m.online == true
        end
    end
    return false
end

local function is_member_online_in_info(state, info, name)
    if type(name) ~= "string" or name == "" then return false end
    local key = Rule.lower_trim(Rule.strip_realm(name))
    if type(info) == "table" and type(info.member_online) == "table" and next(info.member_online) ~= nil then
        return info.member_online[key] == true
    end
    return is_member_online_in_raid(state, key)
end

local function normalize_realm(realm)
    if type(realm) ~= "string" then return nil end
    local norm = realm:gsub("[%s%-]", ""):lower()
    return norm ~= "" and norm or nil
end

local function raw_matches_self(raw, self_name, self_realm)
    if type(raw) ~= "string" or raw == "" or self_name == "" then return false end
    if not same_name(raw, self_name) then return false end
    local realm = raw:find("-", 1, true) and raw:match("%-([^%s%-]+)%s*$") or nil
    if not realm then return true end
    local self_r = normalize_realm(self_realm)
    return self_r ~= nil and normalize_realm(realm) == self_r
end

-- Derives mode, role, single authorized writer, stand-in takeover, and automatic
-- handoff event when Master Looter changes in-game to an officer (Contract d, Rule 17).
function Store.sync_role(state, info, now)
    if type(info) ~= "table" then return nil end
    if type(info.self_name) == "string" and info.self_name ~= "" then
        state.self_name = Rule.strip_realm(info.self_name)
    end
    if type(info.member_ranks) == "table" then
        state.member_ranks = copy_deep(info.member_ranks)
    end
    if state.role == "demo" or state.role == "demo_raider" then
        state.in_raid = info.in_raid == true
        update_mode(state)
        return nil
    end
    local walk = state.chain_walk
    local was_writer = state.in_raid and state.role == "deciding"
    if not info.in_raid then
        if was_writer then Store.chain_end(state, now) end
        if state.in_raid then
            state.chain_remote_offer, state.db.chain_remote_offer, state.chain_pass_feedback = nil, nil, nil
        end
        state.in_raid = false
        state.role = "idle"
        state.active_lm = nil
        state.authorized_writer = nil
        state.handoff_writer = nil
        state.handoff_from = nil
        state.applied_handoffs = {}
        state.remote_lm = nil
        state.can_take_over = false
        state.takeover_active = false
        state.presence_sent = false
        state.addon_presence = {}
        state.claim_window = nil
        state.raider_window = nil
        update_mode(state)
        return nil
    end

    local prev_writer = state.authorized_writer or (walk and walk.observed_writer)
    if walk and not state.in_raid then state.addon_presence = walk.presence end
    state.in_raid = true
    local self_name = Rule.strip_realm(info.self_name or "")
    local self_rank = tonumber(info.self_rank) or 0
    local self_online_in_raid = (self_name ~= "" and is_member_online_in_info(state, info, self_name))
    local ml = (type(info.master_looter) == "string" and info.master_looter ~= "")
        and Rule.strip_realm(info.master_looter) or nil
    local ml_online = info.master_looter_online == true
    local rl = (type(info.raid_leader) == "string" and info.raid_leader ~= "")
        and Rule.strip_realm(info.raid_leader) or nil
    local rl_online = info.raid_leader_online == true
    local self_is_online_ml = ml ~= nil and ml_online and (
        info.self_is_lm == true
        or (info.self_is_lm == nil and raw_matches_self(info.master_looter_raw or info.master_looter, self_name, info.self_realm))
    )
    local self_is_ml = self_is_online_ml or (
        ml ~= nil and not ml_online and raw_matches_self(info.master_looter_raw or info.master_looter, self_name, info.self_realm)
    )
    local self_is_online_rl = ml == nil and rl ~= nil and rl_online and (
        info.self_is_lm == true
        or (info.self_is_lm == nil and raw_matches_self(info.raid_leader_raw or info.raid_leader, self_name, info.self_realm))
    )

    if ml then state.last_known_ml = ml end
    if rl then state.last_known_rl = rl end

    local retained = state.chain_walk and state.chain_walk.writer
    if retained and not state.chain_walk.ended and not state.handoff_writer and
        retained.from and (same_name(ml, retained.from) or ml == nil)
    then
        state.handoff_writer, state.handoff_from = retained.to, retained.from
    end
    if state.chain_walk and ml and not self_is_ml and not Store.chain_version_ok(state, ml, true)
        and (was_writer or prev_writer and not same_name(ml, prev_writer))
    then
        state.role, state.active_lm = "following", nil
        state.can_take_over = false
        update_mode(state)
        return nil
    end
    local handoff_active = state.handoff_writer ~= nil and not (ml_online and same_name(ml, state.handoff_writer))
        and is_member_online_in_info(state, info, state.handoff_writer)

    if ml and ml_online then
        if handoff_active and (same_name(ml, state.handoff_from or "") or same_name(ml, state.handoff_writer)) then
            state.authorized_writer = state.handoff_writer
            state.active_lm = state.handoff_writer
            if same_name(self_name, state.handoff_writer) then
                state.role = "deciding"
                state.can_take_over = false
                state.takeover_active = true
            else
                state.role = "following"
                state.takeover_active = false
                state.can_take_over = (Store.has_policy_raid(state, now) and self_rank >= 1 and self_online_in_raid and self_is_online_ml)
            end
            update_mode(state)
            return nil
        end

        if walk and (same_name(ml, state.handoff_writer) or (retained and same_name(ml, retained.to))) then
            walk.writer = nil
        end
        state.handoff_writer = nil
        state.handoff_from = nil
        state.takeover_active = false
        state.can_take_over = false
        state.authorized_writer = ml
        local auto_handoff_ev = nil
        if self_is_online_ml then
            if not Store.chain_version_ok(state, self_name) or
                (prev_writer and not Store.chain_version_ok(state, prev_writer, true))
            then
                state.role, state.active_lm = "following", nil
                state.authorized_writer = prev_writer
                update_mode(state)
                return nil
            end
            state.role = "deciding"
            state.active_lm = self_name
            update_mode(state)
            -- Contract (d): in-game master looter change from another writer to an officer writes a handoff event.
            if (not walk or not walk.ended) and Store.has_policy_raid(state, now) and self_rank >= 1 and prev_writer ~= nil
                and not same_name(prev_writer, self_name)
            then
                state.handoff_writer = self_name
                state.handoff_from = prev_writer
                state.writer_established = true
                state.last_handoff = {
                    to = self_name,
                    from = prev_writer,
                    at = now or 0,
                }
                auto_handoff_ev = Store.push_event(state, "handoff", Store.chain_handoff_fields(state, prev_writer, self_name), now or 0)
                if state.chain_walk then
                    state.chain_walk.started = true
                    state.chain_walk.writer = {to = self_name, from = prev_writer}
                end
                if #state.raid_members > 0 and now then
                    Store.record_roster_now(state, state.raid_members, now)
                end
            end
        else
            state.role = "following"
            state.active_lm = ml
            update_mode(state)
        end
        return auto_handoff_ev
    end

    -- No online master looter.
    if handoff_active then
        state.authorized_writer = state.handoff_writer
        state.active_lm = state.handoff_writer
        if same_name(self_name, state.handoff_writer) then
            state.role = "deciding"
            state.can_take_over = false
            state.takeover_active = true
        else
            state.role = "following"
            state.can_take_over = false
            state.takeover_active = false
        end
        update_mode(state)
        return nil
    end

    state.handoff_writer = nil
    state.handoff_from = nil

    if self_is_online_rl then
        state.takeover_active = false
        state.can_take_over = false
        state.role = "deciding"
        state.active_lm = self_name
        state.authorized_writer = self_name
        update_mode(state)
        return nil
    end

    if state.takeover_active then
        if self_online_in_raid then
            state.role = "deciding"
            state.active_lm = self_name
            state.authorized_writer = self_name
            state.can_take_over = false
            update_mode(state)
            return nil
        else
            state.takeover_active = false
        end
    end

    if self_rank >= 1 and has_valid_data(state) then
        if ml == nil and rl and rl_online and state.remote_lm and same_name(state.remote_lm, rl) then
            state.role = "following"
            state.active_lm = rl
            state.authorized_writer = rl
            state.can_take_over = false
        else
            state.role = "following"
            state.active_lm = nil
            state.authorized_writer = (ml == nil and rl and rl_online) and rl or nil
            -- Rule 17: Take over loot requires the new officer to be online in the raid group.
            state.can_take_over = self_online_in_raid and Store.has_policy_raid(state, now)
        end
    else
        state.role = "following"
        state.active_lm = (ml == nil and rl and rl_online) and rl or nil
        state.authorized_writer = state.active_lm
        state.can_take_over = false
    end
    update_mode(state)
    return nil
end

function Store.take_over(state, self_name, now)
    if state.role == "demo" or state.role == "demo_raider" then return nil, "demo_mode" end
    if not has_valid_data(state) then return nil, "not_synced" end
    if not Store.has_policy_raid(state, now) then return nil, "no_policy_raid" end
    if not state.in_raid then return nil, "not_in_raid" end
    local clean_self = (type(self_name) == "string" and self_name ~= "") and Rule.strip_realm(self_name)
        or state.self_name or state.active_lm
    if type(clean_self) ~= "string" or clean_self == "" then return nil, "missing_self_name" end

    local self_key = Rule.lower_trim(clean_self)
    if (state.live or next(state.member_ranks) ~= nil) and (tonumber(state.member_ranks[self_key]) or 0) < 1 then
        return nil, "not_officer"
    end
    -- Rule 17: the new officer must be online in the raid group.
    if not is_member_online_in_raid(state, self_key) then
        return nil, "officer_not_online_in_raid"
    end

    local prev_writer = state.authorized_writer or state.active_lm or (state.chain_walk and state.chain_walk.observed_writer)
        or state.last_known_ml or state.last_known_rl
    if prev_writer and same_name(prev_writer, clean_self) then
        prev_writer = state.handoff_from
    end

    if not Store.chain_version_ok(state, clean_self) or (prev_writer and not Store.chain_version_ok(state, prev_writer, true)) then
        return nil, "unsupported_writer"
    end
    if state.chain_walk and state.chain_walk.ended then return nil, "raid_ended" end

    state.takeover_active = true
    state.can_take_over = false
    state.role = "deciding"
    state.active_lm = clean_self
    state.authorized_writer = clean_self
    state.writer_established = true
    state.handoff_writer = clean_self
    state.handoff_from = prev_writer
    state.last_handoff = {
        to = clean_self,
        from = prev_writer,
        at = now or 0,
    }
    update_mode(state)

    local handoff_ev = Store.push_event(state, "handoff", Store.chain_handoff_fields(state, prev_writer, clean_self), now or 0)
    if state.chain_walk then
        state.chain_walk.started = true
        state.chain_walk.writer = {to = clean_self, from = prev_writer}
    end

    if #state.raid_members > 0 and now then
        Store.record_roster_now(state, state.raid_members, now)
    end
    return handoff_ev
end

-- Marks 5-minute attendance slots per SYNC.md (online = true only; Contract f).
local function record_attendance_slots(state, members, now)
    local s, e = raid_window(state.data)
    local in_window = (s ~= nil and e ~= nil and type(now) == "number" and now >= s and now < e)
    local raid_slot = in_window and math.floor((now - s) / Store.ATTENDANCE_SLOT_SECONDS) or nil
    local fallback_slot = (type(now) == "number" and now > 0) and math.floor(now / Store.ATTENDANCE_SLOT_SECONDS) or nil

    local present_keys = {}
    for i = 1, #members do
        local m = members[i]
        local key = Rule.lower_trim(m.name)
        present_keys[key] = true
        local rec = state.attendance[key]
        if not rec then
            rec = {
                name = m.name,
                class = m.class,
                online = m.online,
                zone = m.zone,
                raid_slots = {},
                fallback_slots = {},
                in_group = true,
            }
            state.attendance[key] = rec
        else
            rec.name = m.name
            rec.class = m.class
            rec.online = m.online
            rec.zone = m.zone
            rec.in_group = true
        end
        if m.online == true then
            if raid_slot ~= nil then
                rec.raid_slots[raid_slot] = true
            end
            if fallback_slot ~= nil then
                rec.fallback_slots[fallback_slot] = true
            end
        end
    end
    for key, rec in pairs(state.attendance) do
        if not present_keys[key] then
            rec.in_group = false
        end
    end
end

local function maybe_refine_data_rebuilds(state)
    local needs_refine = false
    for i = 1, #state.night_awards do
        if state.night_awards[i].rebuilt_from_data_only then
            needs_refine = true
            break
        end
    end
    if needs_refine and #state.raid_members > 0 then
        Store.rebuild_confirmed_state(state)
    end
end

function Store.record_roster_now(state, members, now)
    local cleaned = clean_members(members)
    state.raid_members = cleaned
    state.roster_ver = (state.roster_ver or 0) + 1
    record_attendance_slots(state, cleaned, now)
    maybe_refine_data_rebuilds(state)
    state.pending_roster = nil
    state.pending_roster_since = nil
    state.last_roster_at = now
    state.last_periodic_roster_at = now
    if state.chain_walk then
        if state.role ~= "deciding" or state.chain_walk.ended or not Store.chain_version_ok(state, state.self_name) then return nil end
        if not Store.has_policy_raid(state, now) or now < state.data.raid.starts_at then return nil end
        if not state.chain_walk.started then
            state.chain_walk.started = true
            Store.push_event(state, "handoff", {to = state.self_name}, now)
        end
    end
    if #cleaned == 0 or not can_write_outbox(state) then return nil end
    if has_valid_data(state) and not Store.has_policy_raid(state, now) then return nil end
    state.last_emitted_roster_sig = roster_signature(cleaned)
    state.last_emitted_roster_at = now or 0
    return Store.push_event(state, "roster", { members = cleaned }, now)
end

-- Writes a roster event before a decision unless the last emitted roster already has this group at or before now.
local function ensure_roster_for_decision(state, now)
    if #state.raid_members == 0 or not can_write_outbox(state) then return nil end
    local current_sig = roster_signature(state.raid_members)
    local ts = now or 0
    if state.pending_roster == nil
        and state.last_emitted_roster_sig == current_sig
        and state.last_emitted_roster_at ~= nil
        and state.last_emitted_roster_at <= ts
    then
        return nil
    end
    return Store.record_roster_now(state, state.raid_members, ts)
end

local recompute_batch
local check_early_close

-- Refresh winner_online flags on active batch records when online status changes (Contract f).
local function refresh_winner_online_flags(state)
    for i = 1, #(state.active_batch or {}) do
        local rec = state.active_batch[i]
        if rec.winner then
            rec.winner_online = is_member_online_now(state, rec.winner)
            if rec.decision then rec.decision.winner_online = rec.winner_online end
        end
        for j = 1, #(rec.ui_claimants or {}) do
            rec.ui_claimants[j].online = is_member_online_now(state, rec.ui_claimants[j].name)
        end
    end
end

-- Debounced roster update from raid roster or online-state changes.
function Store.on_roster_update(state, members, now, force)
    local prev_names = roster_signature(state.raid_members, true)
    local cleaned = clean_members(members)
    local next_names = roster_signature(cleaned, true)
    state.raid_members = cleaned
    state.roster_ver = (state.roster_ver or 0) + 1
    record_attendance_slots(state, cleaned, now)
    maybe_refine_data_rebuilds(state)
    refresh_winner_online_flags(state)

    if #cleaned == 0 then
        state.pending_roster = nil
        state.pending_roster_since = nil
        return nil, {}
    end

    local roster_ev = nil
    if can_write_outbox(state) then
        if force or not state.last_roster_at or (now - state.last_roster_at) >= state.roster_debounce then
            roster_ev = Store.record_roster_now(state, cleaned, now)
        else
            state.pending_roster = cleaned
            state.pending_roster_since = now
        end
    end

    local awards_to_send = {}
    -- Offline players stay eligible (Contract f), so only membership join/leave triggers recompute.
    if prev_names ~= next_names and not state.data_invalid
        and is_lm_mode(state)
        and #state.active_batch > 0
        and (not state.claim_window or state.claim_window.status ~= "open")
    then
        awards_to_send = recompute_batch(state, now or 0, false)
    end
    return roster_ev, awards_to_send
end

local function candidate_list_signature(list)
    if type(list) ~= "table" then return "" end
    local copy = {}
    for i = 1, #list do
        if type(list[i]) == "string" and list[i] ~= "" then
            copy[#copy + 1] = Rule.lower_trim(Rule.strip_realm(list[i]))
        end
    end
    table.sort(copy)
    return table.concat(copy, ",")
end

function Store.set_slot_candidates(state, slot_key, candidates)
    if type(slot_key) ~= "string" or slot_key == "" then return false end
    local prev_sig = candidate_list_signature(state.slot_candidates[slot_key])
    if type(candidates) == "table" then
        state.slot_candidates[slot_key] = copy_deep(candidates)
    else
        state.slot_candidates[slot_key] = nil
    end
    local next_sig = candidate_list_signature(state.slot_candidates[slot_key])
    return prev_sig ~= next_sig
end

function Store.set_batch_candidates(state, candidates_by_slot, now)
    if type(candidates_by_slot) ~= "table" then return {} end
    local any_changed = false
    for slot_key, list in pairs(candidates_by_slot) do
        if Store.set_slot_candidates(state, slot_key, list) then
            any_changed = true
        end
    end
    if any_changed and not state.data_invalid
        and is_lm_mode(state)
        and #state.active_batch > 0
        and (not state.claim_window or state.claim_window.status ~= "open")
    then
        return recompute_batch(state, now or 0, false)
    end
    return {}
end

-- Called periodically (e.g. from OnUpdate) to flush debounced roster, 5-min heartbeat,
-- LM claim-window 30 s timer, and raider window fallback close.
function Store.tick(state, now)
    local roster_ev = nil
    if can_write_outbox(state) then
        if state.pending_roster and state.last_roster_at and (now - state.last_roster_at) >= state.roster_debounce then
            roster_ev = Store.record_roster_now(state, state.pending_roster, now)
        elseif state.in_raid and #state.raid_members > 0 then
            if not state.last_periodic_roster_at or (now - state.last_periodic_roster_at) >= Store.ROSTER_PERIOD_SECONDS then
                roster_ev = Store.record_roster_now(state, state.raid_members, now)
            end
        end
    end

    local close_result = nil
    if state.claim_window and state.claim_window.status == "open" and state.claim_window.closes_at and now >= state.claim_window.closes_at then
        close_result = Store.close_claim_window(state, "timer", now)
    end

    local raider_closed = false
    local rw = state.raider_window
    if Store.raider_rolls_open(rw) and now >= rw.closes_at then
        rw.status = "closed"
        rw.closed_at = now
        rw.hidden = false
        raider_closed = true
    end

    local chain_open = nil
    if state.chain_walk and state.role == "deciding" then
        Store.chain_check_failures(state, now)
        chain_open = Store.chain_tick(state, now)
    end
    return roster_ev, close_result, raider_closed, chain_open
end

function Store.attendance_rows(state)
    local chars = state.data and state.data.characters or nil
    local s, e, win_min = raid_window(state.data)
    local has_window = (s ~= nil and e ~= nil and win_min and win_min > 0)
    local cap_minutes = has_window and win_min or Store.ATTENDANCE_MAX_MINUTES
    local present_threshold = has_window and math.max(0, win_min - Store.ATTENDANCE_PRESENT_MARGIN)
        or (Store.ATTENDANCE_MAX_MINUTES - Store.ATTENDANCE_PRESENT_MARGIN)

    local rows = {}
    local matched_count = 0
    local unmatched_count = 0
    for i = 1, #state.raid_members do
        local m = state.raid_members[i]
        local key = Rule.lower_trim(m.name)
        local att = state.attendance[key]
        local slot_count = 0
        if att then
            if has_window and count_keys(att.raid_slots) > 0 then
                slot_count = count_keys(att.raid_slots)
            elseif not has_window then
                slot_count = count_keys(att.fallback_slots)
            end
        end
        local minutes = math.min(cap_minutes, slot_count * 5)
        local ch = Rule.match_character(m.name, chars)
        local matched = ch ~= nil
        if matched then matched_count = matched_count + 1 else unmatched_count = unmatched_count + 1 end
        rows[#rows + 1] = {
            name = m.name,
            canonical = ch and ch.name or nil,
            class = m.class,
            online = m.online,
            zone = m.zone,
            matched = matched,
            minutes = minutes,
            window_minutes = has_window and win_min or nil,
            present = minutes >= present_threshold,
        }
    end
    table.sort(rows, function(a, b)
        if a.matched ~= b.matched then return not a.matched end
        return a.name:lower() < b.name:lower()
    end)
    return rows, matched_count, unmatched_count, present_threshold
end

-- How many batch rosters the saved data keeps (the newest ones).
local MAX_SAVED_BATCH_ROSTERS = 24
local SAVED_BATCH_ROSTER_SECONDS = 12 * 3600

local function snapshot_batch_roster(members, chars)
    local list = {}
    local set = {}
    local has_chars = type(chars) == "table" and #chars > 0
    for i = 1, #(members or {}) do
        local m = members[i]
        if type(m) == "table" and type(m.name) == "string" and m.name ~= "" then
            local clean = Rule.strip_realm(m.name)
            local key = Rule.lower_trim(clean)
            if key ~= "" and not set[key] then
                set[key] = true
                list[#list + 1] = clean
            end
            if has_chars then
                local ch = Rule.match_character(clean, chars)
                if ch and type(ch.name) == "string" then
                    set[Rule.lower_trim(ch.name)] = true
                end
            end
        end
    end
    return { list = list, set = set }
end

local function in_batch_roster(state, batch_id, raw_name)
    if type(batch_id) ~= "string" or batch_id == "" then return true end
    local snap = state.batch_rosters and state.batch_rosters[batch_id]
    if not snap or type(snap.set) ~= "table" or next(snap.set) == nil then
        return true
    end
    if type(raw_name) ~= "string" or raw_name == "" then return false end
    local clean = Rule.strip_realm(raw_name)
    local key = Rule.lower_trim(clean)
    if snap.set[key] then return true end
    local chars = state.data and state.data.characters or nil
    if type(chars) == "table" and #chars > 0 then
        local ch = Rule.match_character(clean, chars)
        if ch and type(ch.name) == "string" and snap.set[Rule.lower_trim(ch.name)] then
            return true
        end
    end
    return false
end

local function is_in_current_raid(state, raw_name)
    if type(raw_name) ~= "string" or raw_name == "" then return false end
    local clean = Rule.strip_realm(raw_name)
    local key = Rule.lower_trim(clean)
    local chars = state.data and state.data.characters or nil
    local ch = (type(chars) == "table" and #chars > 0) and Rule.match_character(clean, chars) or nil
    local canon_key = ch and Rule.lower_trim(ch.name) or key
    for i = 1, #(state.raid_members or {}) do
        local m = state.raid_members[i]
        local mk = Rule.lower_trim(Rule.strip_realm(m.name))
        if mk == key or mk == canon_key then
            return true
        end
    end
    return false
end

-- Returns raid-rank main members currently in state.raid_members (excluding guests;
-- when batch_id is given, restricted to members who were in the raid at boss kill per Rule 9).
local function raid_rank_mains(state, batch_id)
    local chars = state.data and state.data.characters or {}
    local has_chars = type(chars) == "table" and #chars > 0
    -- Match full names in one pass. Leave ambiguous short names to the normal lookup.
    local by_name = {}
    if has_chars then
        for _, ch in ipairs(chars) do
            if type(ch) == "table" and type(ch.name) == "string" then
                local key = Rule.lower_trim(ch.name)
                if key ~= "" and not by_name[key] then by_name[key] = ch end
            end
        end
    end
    local out = {}
    local seen = {}
    for i = 1, #(state.raid_members or {}) do
        local m = state.raid_members[i]
        if type(m) == "table" and type(m.name) == "string" and m.name ~= "" then
            local raw = Rule.strip_realm(m.name)
            local ch = has_chars and (by_name[raw:lower()] or Rule.match_character(m.name, chars)) or nil
            if (not has_chars) or (ch ~= nil and ch.main ~= false and not Rule.is_guest_character(ch)) then
                local canonical = ch and ch.name or raw
                local key = Rule.lower_trim(canonical)
                if key ~= "" and not seen[key] and in_batch_roster(state, batch_id, canonical) then
                    seen[key] = true
                    out[#out + 1] = {
                        key = key,
                        name = canonical,
                        raw_name = raw,
                        class = (ch and ch.class) or m.class or "UNKNOWN",
                        online = m.online ~= false,
                    }
                end
            end
        end
    end
    table.sort(out, function(a, b) return a.name:lower() < b.name:lower() end)
    return out
end

local function cached_claim_mains(state, cw)
    if not cw then return raid_rank_mains(state, nil), nil end
    local rv = state.roster_ver or 0
    if cw._mains and cw._mains_ver == rv and cw._mains_ref == state.raid_members
        and cw._mains_batch == cw.batch_id and cw._mains_data == state.data
    then
        return cw._mains, cw._mains_by_key
    end
    local mains = raid_rank_mains(state, cw.batch_id)
    local by_key = {}
    for i = 1, #mains do
        local m = mains[i]
        by_key[m.key] = m
        local rk = Rule.lower_trim(m.raw_name or "")
        if rk ~= "" and not by_key[rk] then by_key[rk] = m end
    end
    cw._mains = mains
    cw._mains_by_key = by_key
    cw._mains_ver = rv
    cw._mains_ref = state.raid_members
    cw._mains_batch = cw.batch_id
    cw._mains_data = state.data
    return mains, by_key
end

local function resolve_raid_main(state, raw_name, batch_id, mains, mains_by_key)
    if type(raw_name) ~= "string" or raw_name == "" then return nil end
    local clean = Rule.strip_realm(raw_name)
    local key = Rule.lower_trim(clean)
    if mains_by_key then
        local hit = mains_by_key[key]
        if hit then return hit end
    end
    local chars = state.data and state.data.characters or {}
    local ch = #chars > 0 and Rule.match_character(clean, chars) or nil
    local canon_key = ch and Rule.lower_trim(ch.name) or key
    if mains_by_key then
        return mains_by_key[canon_key]
    end
    mains = mains or raid_rank_mains(state, batch_id)
    for i = 1, #mains do
        local m = mains[i]
        if m.key == key or m.key == canon_key or Rule.lower_trim(m.raw_name) == key then
            return m
        end
    end
    return nil
end

local function member_has_addon(state, main_entry)
    if state.self_name and same_name(state.self_name, main_entry.name) then
        return true
    end
    if state.addon_presence[main_entry.key] then return true end
    local raw_key = Rule.lower_trim(main_entry.raw_name or "")
    if raw_key ~= "" and state.addon_presence[raw_key] then return true end
    return false
end

local function decision_signature(decision, order)
    local parts = {
        tostring(order or 0),
        tostring(decision.winner or ""),
        tostring(decision.ledger or ""),
        tostring(decision.selected_group or ""),
        decision.unclaimed and "1" or "0",
        table.concat(decision.passes or {}, ","),
    }
    for i = 1, #(decision.claimants or {}) do
        local c = decision.claimants[i]
        parts[#parts + 1] = table.concat({
            tostring(c.name or ""),
            tostring(c.claim or ""),
            tostring(c.included),
            tostring(c.reason or ""),
            tostring(c.credit_before or ""),
            tostring(c.turn_before or ""),
            tostring(c.credit_after or ""),
            tostring(c.turn_after or ""),
        }, ":")
    end
    return table.concat(parts, "|")
end

local function make_award_event_fields(state, rec)

    local passes_copy = {}
    for i = 1, #rec.passes do passes_copy[i] = rec.passes[i] end
    local claimants_copy = {}
    for i = 1, #rec.claimants do
        local c = rec.claimants[i]
        claimants_copy[i] = {
            name = c.name,
            claim = c.claim,
            group = c.group,
            included = c.included,
            reason = c.reason,
            credit_before = c.credit_before,
            turn_before = c.turn_before,
            credit_after = c.credit_after,
            turn_after = c.turn_after,
        }
    end
    return {
        slot_key = rec.slot_key,
        batch_id = rec.batch_id,
        item_id = rec.item_id,
        name = rec.name,
        boss = rec.boss or "",
        order = rec.order,
        multi_slot = rec.multi_slot == true,
        season_id = state.season_id,
        ledger_revision = state.base_ledger_revision,
        selected_group = rec.selected_group,
        contested = rec.contested == true,
        claimants = claimants_copy,
        passes = passes_copy,
        winner = rec.winner,
        ledger = rec.ledger,
    }
end

-- Appends an award event for a record and remembers the numbers that it sent. A revision above 1 marks a correction of the same decision.
local function push_award_event(state, rec, now, revision)
    local fields = make_award_event_fields(state, rec)
    fields.revision = revision
    rec.sent_numbers = award_numbers(rec.winner, rec.ledger, rec.selected_group, rec.claimants)
    rec.award_revision = revision or 1
    local copy = state.chain_by_key[rec.slot_key]
    if copy and copy.state == "exhausted" then
        if closed_season_chain_item(state, copy.item_id, copy.name or rec.name) then
            hold_closed_chain_copy(state, copy)
        else
            if copy.fallback_claims_inherited and state.slot_claims[rec.slot_key] then
                Store.push_event(state, "claims", state.slot_claims[rec.slot_key], now)
            end
            local winner = Store.chain_candidate(state, copy, rec.winner)
            copy.state, copy.route, copy.awarded_at = winner and "awarded" or "unclaimed", "fallback", now
            copy.winner, copy.winner_member_id = rec.winner, winner and winner.member_id
            clear_fallback_state(copy)
            state.chain_walk.active_copy = nil
        end
    end
    return Store.push_event(state, "award", fields, now)
end

-- A delivery that books earlier in the saved order moves the turns of an award that the addon sent before it.
-- The books of the addon are right then, so it sends the same decision again with the new numbers (SYNC.md, "Corrected award").
local function correct_sent_award(state, rec, now)
    if rec.no_ledger == true or not rec.award_emitted or rec.sent_numbers == nil or state.season_id == nil then return nil end
    if award_numbers(rec.winner, rec.ledger, rec.selected_group, rec.claimants) == rec.sent_numbers then return nil end
    return push_award_event(state, rec, now, (rec.award_revision or 1) + 1)
end

local function clear_waiting_record(rec)
    rec.reported_to = nil
    rec.decision = nil
    rec.selected_group = nil
    rec.ledger = nil
    rec.winner = nil
    rec.winner_claim = nil
    rec.winner_online = true
    rec.contested = false
    rec.claimants = {}
    rec.ui_claimants = {}
    rec.unclaimed = false
    rec.error_code = nil
    rec.error_message = nil
    rec.short_reason = "Waiting for earlier item."
    rec.status = "waiting"
end

-- Walks night_awards in saved order from base Data.lua ledgers.
-- Each open item sees only confirmed deliveries before it in saved order,
-- and each later confirmed delivery rebooks on top of earlier ones (Policy section 4).
-- Rule 6: a pending delivery holds only copy 2/3 of the same item in the same batch
-- or decisions on the same ledger that share a claimant with the pending item.
-- Never mutates an existing outbox event: any new or changed decision appends a new frozen award event.
recompute_batch = function(state, now, emit_all_new)
    if state.data_invalid or not state.confirmed_ledgers then
        return {}
    end

    local working_ledgers = build_base_ledgers(state)
    if not working_ledgers then
        return {}
    end

    local active_set = {}
    for i = 1, #(state.active_batch or {}) do
        active_set[state.active_batch[i].slot_key] = true
    end

    local ordered = sort_awards_in_saved_order(state.night_awards)
    local first_active = nil
    local awards_to_send = {}
    local chars = state.data and state.data.characters or {}
    local prized_list = state.data and state.data.prized or {}
    local roster_checked = false
    local open_blockers = {}
    local working_won_copies = {}
    local working_rev = state.base_ledger_revision

    for i = 1, #ordered do
        local rec = ordered[i]
        local in_active = active_set[rec.slot_key] == true
        if in_active and not first_active then
            first_active = rec
        end

        if rec.no_ledger == true then
            rec.ledger_applied = true
        elseif rec.data_state == "delivered" or rec.status == "confirmed" then
            rec.ledger_applied = true
            if rec.winner then
                local wclaim = rec.winner_claim or (rec.ledger == "offspec" and "offspec" or "main")
                record_won_copy(working_won_copies, rec.batch_id, rec.item_id, rec.name, rec.winner, wclaim)
            end
        elseif rec.status == "given" and rec.winner ~= nil then
            local rev_delta, applied = apply_or_block_given_award(state, rec, open_blockers, working_ledgers, working_won_copies)
            if applied then
                working_rev = working_rev + rev_delta
                local corrected = correct_sent_award(state, rec, now)
                if corrected then awards_to_send[#awards_to_send + 1] = corrected end
            end
        elseif rec.status == "wrong_recipient" or rec.status == "undelivered" then
            rec.ledger_applied = false
        elseif rec.status == "collecting" then
            rec.ledger_applied = false
            open_blockers[#open_blockers + 1] = {
                batch_id = rec.batch_id,
                item_id = rec.item_id,
                name = rec.name,
                status = "collecting",
            }
        elseif not in_active or (rec.from_standin and not state.slot_claims[rec.slot_key]) then
            rec.ledger_applied = false
            if rec.status ~= "no_claims" then
                open_blockers[#open_blockers + 1] = {
                    batch_id = rec.batch_id,
                    item_id = rec.item_id,
                    name = rec.name,
                    ledger = rec.ledger or rec.pending_ledger,
                    claimants = record_claimants_set(rec),
                    status = rec.status,
                }
            end
        elseif Store.closed_season_item(state, rec.item_id, rec.name) then
            -- Rule 12 (as the bot does): an item of a closed season has no winner, no claim group and no delivery to direct. It changes no ledger and blocks no award.
            -- The officers record it by hand. The award event says so (no winner), and the bot refuses the award for the season.
            rec.prized = Rule.is_prized(rec.name, rec.item_id, prized_list, rec.quality)
            rec.decision = nil
            rec.selected_group = nil
            rec.ledger = nil
            rec.pending_ledger = nil
            rec.pending_claimants = nil
            rec.winner = nil
            rec.winner_claim = nil
            rec.claimants = {}
            rec.ui_claimants = {}
            rec.error_code = nil
            rec.error_message = nil
            set_closed_season(rec)
            rec.ledger_applied = false

            if rec.early_recipient then
                rec.actual_recipient = rec.early_recipient
                rec.early_recipient = nil
            end

            if rec.last_sig ~= "closed-season" then
                rec.last_sig = "closed-season"
                if not rec.award_emitted and not rec.from_data then
                    rec.award_emitted = true
                    if state.season_id ~= nil then
                        if not roster_checked then
                            ensure_roster_for_decision(state, now)
                            roster_checked = true
                        end
                        awards_to_send[#awards_to_send + 1] = push_award_event(state, rec, now)
                    end
                end
            end
        else
            local prized = state.chain_by_key[rec.slot_key] ~= nil or Rule.is_prized(rec.name, rec.item_id, prized_list, rec.quality)
            local stored_claims = state.slot_claims[rec.slot_key]
            local entries = (stored_claims and stored_claims.entries) or {}
            local prior_winners = prior_copy_winners_for(working_won_copies, rec.batch_id, rec.item_id, rec.name)
            local batch_roster = state.batch_rosters and state.batch_rosters[rec.batch_id]
            local decision, err = Rule.decide_item({
                item = rec,
                prized = prized,
                multi_slot = rec.multi_slot == true or (stored_claims and stored_claims.multi_slot == true),
                prior_copy_winners = prior_winners,
                raid_members = state.raid_members,
                batch_roster = batch_roster and batch_roster.set or nil,
                offline_ended = rec.offline_ended,
                characters = chars,
                claims = entries,
                guest_claims = state.slot_guest_claims and state.slot_guest_claims[rec.slot_key] or nil,
                passes = rec.passes,
                ledgers = working_ledgers,
                eligible_candidates = state.slot_candidates[rec.slot_key],
            })
            if not decision then
                rec.reported_to = nil
                rec.prized = prized
                rec.decision = nil
                rec.winner = nil
                rec.ledger = nil
                rec.pending_ledger = nil
                rec.pending_claimants = nil
                rec.claimants = {}
                rec.ui_claimants = {}
                rec.unclaimed = false
                rec.status = "error"
                rec.ledger_applied = false
                rec.error_code = err
                rec.error_message = "Missing loot order data. Run the uploader."
                rec.short_reason = rec.error_message
                open_blockers[#open_blockers + 1] = {
                    batch_id = rec.batch_id,
                    item_id = rec.item_id,
                    name = rec.name,
                    ledger = prized and "prized" or "ordinary",
                    status = "error",
                }
            else
                local cand_claimants = claimant_set_for_ledger(decision.claimants, decision.ledger)
                local blocked = is_blocked_by_open_items(state, open_blockers, {
                    batch_id = rec.batch_id,
                    item_id = rec.item_id,
                    name = rec.name,
                    ledger = decision.ledger,
                    claimants = cand_claimants,
                })
                if blocked then
                    clear_waiting_record(rec)
                    rec.ledger_applied = false
                    rec.pending_ledger = decision.ledger
                    rec.pending_claimants = cand_claimants
                    open_blockers[#open_blockers + 1] = {
                        batch_id = rec.batch_id,
                        item_id = rec.item_id,
                        name = rec.name,
                        ledger = decision.ledger,
                        claimants = cand_claimants,
                        status = "waiting",
                    }
                else
                    local sig = decision_signature(decision, rec.order)
                    local changed = (rec.last_sig ~= sig)
                    rec.prized = prized
                    rec.decision = decision
                    rec.selected_group = decision.selected_group
                    rec.ledger = decision.ledger
                    rec.pending_ledger = nil
                    rec.pending_claimants = nil
                    rec.winner = decision.winner
                    if rec.winner then rec.reported_to = nil end
                    rec.winner_claim = decision.winner_claim
                    rec.winner_online = decision.winner_online
                    rec.contested = decision.contested
                    rec.assigned_turns = decision.assigned_turns
                    rec.claimants = decision.claimants
                    rec.ui_claimants = decision.ui_claimants
                    rec.short_reason = Rule.short_reason(decision)
                    rec.unclaimed = (decision.unclaimed == true)
                    rec.error_code = nil
                    rec.error_message = nil
                    rec.status = decision.winner and "give_to" or "no_claims"
                    rec.last_sig = sig

                    if changed or (emit_all_new and not rec.award_emitted) then
                        rec.reported_to = nil
                        rec.award_emitted = true
                        if state.season_id ~= nil then
                            if not roster_checked then
                                ensure_roster_for_decision(state, now)
                                roster_checked = true
                            end
                            awards_to_send[#awards_to_send + 1] = push_award_event(state, rec, now)
                        end
                    end

                    if rec.early_recipient then
                        local recipient = rec.early_recipient
                        rec.early_recipient = nil
                        rec.actual_recipient = recipient
                        if rec.winner and same_name(rec.winner, recipient) then
                            rec.status = "given"
                            working_rev = working_rev + apply_confirmed_award(state, rec, working_ledgers, working_won_copies)
                            local corrected = correct_sent_award(state, rec, now)
                            if corrected then awards_to_send[#awards_to_send + 1] = corrected end
                        elseif rec.status ~= "no_claims" then
                            rec.status = "wrong_recipient"
                            rec.ledger_applied = false
                        end
                    elseif rec.status == "give_to" then
                        rec.ledger_applied = false
                        open_blockers[#open_blockers + 1] = {
                            batch_id = rec.batch_id,
                            item_id = rec.item_id,
                            name = rec.name,
                            ledger = rec.ledger,
                            claimants = cand_claimants,
                            status = "give_to",
                        }
                    else
                        rec.ledger_applied = false
                    end
                end
            end
        end
    end

    state.confirmed_ledgers = working_ledgers
    state.won_copies = working_won_copies
    state.local_ledger_revision = working_rev

    local current = state.selected_slot_key and state.night_by_slot[state.selected_slot_key] or nil
    local active = Store.active_open_item(state)
    if not current or (active and current.status == "waiting") then
        if active then
            state.selected_slot_key = active.slot_key
        elseif not current and first_active then
            state.selected_slot_key = first_active.slot_key
        end
    end

    return awards_to_send
end

local function build_open_message(cw)
    local items = {}
    for i = 1, #cw.slot_keys do
        local sk = cw.slot_keys[i]
        local rec = cw.items_by_slot[sk]
        items[#items + 1] = {
            slot_key = rec.slot_key,
            item_id = rec.item_id,
            name = rec.name,
            quality = rec.quality or 4,
            prized = rec.prized == true,
        }
    end
    return {
        kind = "open",
        batch_id = cw.batch_id,
        boss = cw.boss,
        window_sec = cw.window_sec,
        opened_at = cw.opened_at,
        items = items,
    }
end

-- Checks if every online raid-rank main (in the raid at boss kill) has the addon and answered every slot.
-- Offline members are never counted in Waiting for N or early close (Contract f).
check_early_close = function(state, now, mains)
    local cw = state.claim_window
    if not cw or cw.status ~= "open" or not cw.closes_at or #cw.slot_keys == 0 then return nil end
    mains = mains or cached_claim_mains(state, cw)
    local online_count = 0
    for i = 1, #mains do
        local m = mains[i]
        local has_addon = member_has_addon(state, m)
        if m.online then
            online_count = online_count + 1
            if not has_addon then return nil end
            for j = 1, #cw.slot_keys do
                local sk = cw.slot_keys[j]
                if not (cw.answered_by_slot[sk] and cw.answered_by_slot[sk][m.key]) then
                    return nil
                end
            end
        end
    end
    if online_count == 0 then return nil end
    return Store.close_claim_window(state, "all_answered", now)
end

-- The claims event keeps the clicks of senders that Data.lua does not list (guests and members who joined after the
-- download or got raid rank during the raid), marked with guest = true. The addon never counts them (they stay out of
-- slot_claims). The bot checks them against the guild records: a guest is excluded, and a late member makes the award
-- a conflict for an officer (rule E).
local function claims_event_fields(fields, guest_entries)
    if type(guest_entries) ~= "table" or #guest_entries == 0 then return fields end
    local out = copy_deep(fields)
    for i = 1, #guest_entries do
        local g = guest_entries[i]
        out.entries[#out.entries + 1] = {
            name = g.name,
            claim = g.claim,
            source = g.source or "addon",
            at = g.at,
            reason = g.reason or "",
            guest = true,
        }
    end
    return out
end

-- Closes the active LM claim window, writes roster -> claims -> award in order, and returns close_msg + awards.
-- The claims of an open window live in the saved data, so a reload before the window closes keeps them.
-- The window reopens with the same corpse and takes them back (Store.on_loot_opened).
local function save_open_claims(state)
    local cw = state.claim_window
    if cw and cw.status == "open" then
        -- These three tables contain only saved fields. Keep one copy while the window is open.
        local saved = state.db.open_claims
        local raid = state.data and state.data.raid
        if type(saved) == "table" and saved.claims == cw.claims_by_slot and saved.opened_at == cw.opened_at
            and saved.sent == cw.sent and saved.items and #saved.items == #cw.slot_keys then return end
        local items = build_open_message(cw).items
        for _, item in ipairs(items) do
            local rec = cw.items_by_slot[item.slot_key]
            item.order, item.multi_slot = rec.order, rec.multi_slot
        end
        state.db.open_claims = {
            batch_id = cw.batch_id, boss = cw.boss, items = items,
            writer = state.self_name, raid_id = raid and raid.id,
            opened_at = cw.opened_at, closes_at = cw.closes_at, sent = cw.sent,
            claims = cw.claims_by_slot,
            answered = cw.answered_by_slot,
            guests = cw.guest_claims_by_slot,
        }
    else
        state.db.open_claims = nil
    end
end

function Store.current_open(state)
    local cw = state.claim_window
    if cw and cw.status == "open" and cw.closes_at then return build_open_message(cw) end
end

function Store.open_sent(state, sent, now)
    local cw = state.claim_window
    if not cw or cw.status ~= "open" or cw.sent then return end
    cw.sent = sent
    -- Keep the first attempt time until the open message succeeds.
    if sent or not cw.opened_at then cw.opened_at = now end
    cw.closes_at = sent and now + cw.window_sec or nil
    if state.chain_walk then state.chain_walk.normal_closes_at = cw.closes_at end
    save_open_claims(state)
end

function Store.close_claim_window(state, closed_by, now)
    local cw = state.claim_window
    if not cw or cw.status ~= "open" then return nil end
    if cw.sent == false and (closed_by ~= "manual" or not now or not cw.opened_at
        or now < cw.opened_at + cw.window_sec) then return nil end
    local ts = now or cw.closes_at or 0
    local reason_tag = (closed_by == "all_answered" or closed_by == "manual") and closed_by or "timer"
    cw.status = "closed"
    cw.closed_at = ts
    cw.closed_by = reason_tag
    if state.chain_walk then state.chain_walk.normal_closes_at = nil end
    save_open_claims(state)

    -- Written before: roster -> claims -> award.
    ensure_roster_for_decision(state, ts)

    local mains = cached_claim_mains(state, cw)
    local claims_events = {}
    for i = 1, #cw.slot_keys do
        local sk = cw.slot_keys[i]
        local rec = cw.items_by_slot[sk]
        local slot_map = cw.claims_by_slot[sk] or {}
        local answered_map = cw.answered_by_slot[sk] or {}
        local guest_map = cw.guest_claims_by_slot and cw.guest_claims_by_slot[sk] or {}
        local entries = {}
        local guest_entries = {}

        -- Include real claims (omit silent unusable passes from outbox claims event).
        for _, entry in pairs(slot_map) do
            if entry.reason ~= "unusable" and Store.chain_fallback_allowed(state, sk, entry.name) then
                entries[#entries + 1] = {
                    name = entry.name,
                    claim = entry.claim,
                    source = entry.source,
                    at = entry.at or ts,
                    reason = entry.reason or "",
                }
            end
        end

        -- Add timeout pass for every raid-rank main who gave no answer (neither real claim nor unusable).
        for j = 1, #mains do
            local m = mains[j]
            if not slot_map[m.key] and not answered_map[m.key] and Store.chain_fallback_allowed(state, sk, m.name) then
                entries[#entries + 1] = {
                    name = m.name,
                    claim = "pass",
                    source = "timeout",
                    at = ts,
                    reason = "",
                }
            end
        end

        for _, gentry in pairs(guest_map) do
            if gentry.reason ~= "unusable" and gentry.claim ~= "pass" and not state.chain_by_key[sk] then
                guest_entries[#guest_entries + 1] = {
                    name = gentry.name,
                    claim = gentry.claim,
                    source = gentry.source or "addon",
                    at = gentry.at or ts,
                    reason = gentry.reason or "",
                    guest = true,
                }
            end
        end

        local function by_time(a, b)
            if (a.at or 0) ~= (b.at or 0) then return (a.at or 0) < (b.at or 0) end
            return tostring(a.name or "") < tostring(b.name or "")
        end
        table.sort(entries, by_time)
        table.sort(guest_entries, by_time)

        local claims_fields = {
            slot_key = rec.slot_key,
            batch_id = cw.batch_id,
            item_id = rec.item_id,
            name = rec.name,
            opened_at = cw.opened_at,
            closed_at = ts,
            closed_by = reason_tag,
            multi_slot = rec.multi_slot == true,
            revision = 1,
            entries = entries,
        }
        state.original_slot_claims[sk] = copy_deep(claims_fields)
        state.slot_claims[sk] = copy_deep(claims_fields)
        state.slot_guest_claims[sk] = #guest_entries > 0 and guest_entries or nil
        if can_write_outbox(state) then
            local ev = Store.push_event(state, "claims", claims_event_fields(claims_fields, guest_entries), ts)
            claims_events[#claims_events + 1] = ev
        end
        local copy = state.chain_by_key[sk]
        if copy and copy.state == "exhausted" then
            copy.fallback_closed_attempt = copy.attempt
            copy.fallback_order = rec.order
            copy.fallback_claims = copy_deep(claims_fields)
            copy.fallback_claims_inherited = nil
        end
        if rec.status == "collecting" then
            rec.status = "waiting"
        end
    end

    local awards_to_send = recompute_batch(state, ts, true)
    return {
        close_msg = {
            kind = "close",
            batch_id = cw.batch_id,
            closed_at = ts,
        },
        closed_by = reason_tag,
        claims_events = claims_events,
        awards_to_send = awards_to_send,
    }
end

local function ensure_fallback_context(state, copy)
    local key = copy.copy_key
    if not copy.roster then
        copy.roster = {}
        for _, member in ipairs(copy.loot_order) do
            local row = copy.loot_open[member]
            if row.group_state ~= "absent" then
                copy.roster[#copy.roster + 1] = {name = row.main, online = row.group_state == "online"}
            end
        end
    end
    state.batch_rosters[key] = snapshot_batch_roster(copy.roster or {}, state.data.characters)
    state.slot_candidates[key] = copy.candidates
end

-- Opens loot on the loot master: records loot_seen and starts the 30 s collecting window.
function Store.chain_rec(state, copy)
    local rec = state.night_by_slot[copy.slot_key]
    if not rec then
        rec = {
            slot_key = copy.slot_key, item_id = copy.item_id, name = copy.name, quality = copy.quality, boss = copy.boss or "",
            icon = copy.icon, batch_id = copy.copy_key, passes = {}, claimants = {}, ui_claimants = {},
            offline_ended = {}, contradictions = {},
        }
        state.night_by_slot[copy.slot_key] = rec
        state.night_awards[#state.night_awards + 1] = rec
    elseif copy.boss and copy.boss ~= "" and rec.boss == "" then
        rec.boss = copy.boss
    end
    local listed = false
    for _, active in ipairs(state.active_batch) do if active == rec then listed = true break end end
    if not listed then state.active_batch[#state.active_batch + 1] = rec end
    local waiting = fallback_claims_closed(copy)
    rec.no_ledger = copy.route ~= "fallback" and copy.state ~= "exhausted"
    if waiting then
        rec.prized = true
        rec.order = rec.order or copy.fallback_order
        if rec.order and rec.order >= state.next_order then state.next_order = rec.order + 1 end
        if not state.batch_rosters[copy.copy_key] then ensure_fallback_context(state, copy) end
    end
    rec.winner = copy.winner
    rec.winner_online = copy.winner and is_member_online_now(state, copy.winner) or nil
    if copy.winner and not is_member_online_now(state, copy.winner) then rec.winner_online = false end
    local statuses = {awarded = "give_to", delivered = "given", exhausted = waiting and "waiting" or "collecting", unclaimed = "no_claims"}
    rec.status = statuses[copy.state] or "chain_pending"
    rec.short_reason = copy.state == "held" and (copy.hold_reason or Store.CHAIN_LOST_TEXT) or (waiting and "Waiting for earlier item." or "Legendary list")
    state.selected_slot_key = state.selected_slot_key or copy.slot_key
    return rec
end

function Store.chain_character(state, name)
    local character = Rule.match_character(name, state.data and state.data.characters or {})
    return character and character.name or Rule.strip_realm(name)
end

local function own_loot_evidence(state, copy)
    return not copy.needs_reopen and copy.loot_seen_ref and copy.loot_seen_ref:match("^([^:]+):") == state.db.install_id
end

function Store.chain_record_open(state, boss, items, now, local_possession)
    local walk = state.chain_walk
    if not walk or walk.ended or not Store.chain_version_ok(state, state.self_name) then return 0 end
    local groups, ordered_groups, matched, invalid = {}, {}, {}, {}
    for _, item in ipairs(items) do
        if Store.chain_for_item(state, item.item_id, item.name) then
            local group_key = tostring(item.source_guid or "") .. ":" .. tostring(item.item_id)
            local group = groups[group_key]
            if not group then
                group = {items = {}, slots = {}, source_guid = item.source_guid, item_id = item.item_id}
                groups[group_key] = group
                ordered_groups[#ordered_groups + 1] = group
            end
            group.items[#group.items + 1] = item
            group.slots[#group.slots + 1] = item.slot
        end
    end
    if #ordered_groups == 0 then return 0 end
    local held_key = walk.held_renewal and walk.held_renewal.copy_key
    for _, group in ipairs(ordered_groups) do
        local by_slot = Rule.match_chain_copies(state.data.raid.id, group.source_guid, group.item_id, group.slots, walk.copies, held_key)
        for _, item in ipairs(group.items) do
            if by_slot then
                matched[item] = by_slot[item.slot]
            else
                invalid[item] = true
            end
        end
        if not by_slot then
            for _, copy in ipairs(walk.copies) do
                if copy.source_guid == group.source_guid and copy.item_id == group.item_id and copy.state ~= "delivered" then
                    copy.state = "held"
                    if walk.active_copy == copy.copy_key then walk.active_copy = nil end
                    Store.chain_rec(state, copy)
                end
            end
            Store.chain_notice(state, "Cannot identify this Bough copy. An officer must resolve it.")
        end
    end

    local observed, payload, fresh_count = {}, {}, 0
    for _, item in ipairs(items) do
        local key = matched[item]
        local copy = key and state.chain_by_key[key]
        if copy and copy.state ~= "delivered" then
            copy.icon, copy.boss = item.icon, boss
            Store.chain_rec(state, copy)
            if not own_loot_evidence(state, copy) then
                observed[#observed + 1] = copy
                payload[#payload + 1] = {
                    slot_key = copy.slot_key, item_id = copy.item_id, name = copy.name, quality = copy.quality,
                    source_guid = copy.source_guid, copy_key = copy.copy_key, candidates = copy.candidates or {},
                }
            end
        elseif key or invalid[item] then
            local candidates = {}
            for i, name in ipairs(item.candidates or {}) do candidates[i] = Store.chain_character(state, name) end
            payload[#payload + 1] = {
                slot_key = key or item.slot_key, item_id = item.item_id, name = item.name,
                quality = item.quality, source_guid = item.source_guid, copy_key = key, candidates = candidates,
            }
            if key then
                local chain = Store.chain_for_item(state, item.item_id, item.name)
                copy = {
                    copy_key = key, slot_key = key, source_guid = item.source_guid, item_id = item.item_id,
                    name = item.name, quality = item.quality, chain_id = chain.id, boss = boss, icon = item.icon,
                    attempt = 1, state = "seen",
                    passes = {}, failures = {}, offers = {}, loot_open = {}, loot_order = {},
                    candidates = #candidates > 0 and candidates or nil, roster = copy_deep(state.raid_members),
                }
                observed[#observed + 1] = copy
                fresh_count = fresh_count + 1
                walk.copies[#walk.copies + 1] = copy
                state.chain_by_key[key] = copy
                local in_group, lootable, possession = {}, {}, {}
                for _, name in ipairs(candidates) do lootable[Rule.lower_trim(name)] = true end
                for _, member in ipairs(copy.roster) do
                    local character = Rule.match_character(member.name, state.data.characters)
                    local canonical = character and character.name or member.name
                    member.name = canonical
                    in_group[Rule.lower_trim(canonical)] = member.online and "online" or "offline"
                    local presence = state.addon_presence[Rule.lower_trim(canonical)]
                    local reports = presence and presence.possession
                    if local_possession and same_name(canonical, state.self_name) then reports = local_possession end
                    if character and reports then
                        for _, id in ipairs(reports) do
                            if tonumber(id) == chain.id then possession[tostring(character.member_id)] = true end
                        end
                    end
                end
                for _, c in ipairs(chain.candidates) do
                    local needle = Rule.lower_trim(c.main)
                    local open = {
                        copy_key = key, member_id = c.member_id, main = c.main, group_state = in_group[needle] or "absent",
                        possession = possession[c.member_id] == true,
                    }
                    if #candidates > 0 then open.lootable = lootable[needle] == true end
                    copy.loot_open[c.member_id] = open
                    copy.loot_order[#copy.loot_order + 1] = c.member_id
                end
                Store.chain_rec(state, copy)
            end
        end
    end
    if #payload > 0 then
        local roster = Store.chain_roster(state, now)
        local event = Store.push_event(state, "loot_seen", {boss = boss or "", items = payload}, now)
        if not walk.loot_opened then state.presence_sent = false end
        walk.loot_opened = true
        for _, copy in ipairs(observed) do
            copy.loot_seen_ref = state.db.install_id .. ":" .. event.seq
            copy.needs_reopen = nil
            copy.roster_ref = copy.roster_ref or (roster and (state.db.install_id .. ":" .. roster.seq))
            if not copy.roster_ref then copy.state = "held" end
            Store.chain_rec(state, copy)
        end
    end
    return fresh_count
end

function Store.chain_roster(state, now)
    local walk = state.chain_walk
    if not walk.started then
        walk.started = true
        Store.push_event(state, "handoff", {to = state.self_name}, now)
    end
    local members = copy_deep(state.raid_members)
    state.last_periodic_roster_at, state.last_roster_at = now, now
    state.last_emitted_roster_at, state.last_emitted_roster_sig = now, roster_signature(state.raid_members)
    state.pending_roster, state.pending_roster_since = nil, nil
    for _, member in ipairs(members) do member.name = Store.chain_character(state, member.name) end
    return Store.push_event(state, "roster", {members = members}, now)
end

local function chain_write(state, copy, kind, fields, now)
    fields.slot_key = copy.slot_key
    return Store.push_event(state, kind, fields, now)
end

local function chain_code(walk)
    local alphabet = Rule.CHAIN_CODE_ALPHABET
    local size = #alphabet
    local draw
    for roll = 1, size ^ 4 + 8 do
        if roll <= 8 then draw = math.random(1, size ^ 4) - 1 end
        local n, chars = (draw + math.max(0, roll - 8)) % (size ^ 4), {}
        for i = 4, 1, -1 do
            local digit = n % size + 1
            chars[i] = alphabet:sub(digit, digit)
            n = math.floor(n / size)
        end
        local code = table.concat(chars)
        if not walk.codes[code] then return code end
    end
end

local function chain_offer(state, copy, candidate, now, prior)
    local last = copy.offers[#copy.offers]
    local number = prior and prior.offer_no or ((last and last.offer_no or 0) + 1)
    local offer = {
        copy_key = copy.copy_key, attempt = copy.attempt, offer_no = number,
        code = prior and prior.code or chain_code(state.chain_walk), member_id = candidate.member_id, main = candidate.main,
        deadline = now + 60,
    }
    local fields = copy_deep(offer)
    offer.renewed = prior and true or nil
    fields.window_sec, fields.renewed = 60, offer.renewed
    local event = chain_write(state, copy, "chain_offer", fields, now)
    state.chain_walk.codes[offer.code] = true
    copy.offers[#copy.offers + 1] = offer
    copy.state = "open"
    state.chain_send_offer = event
end

function Store.chain_reply(state, msg, sender, source, now)
    if state.role ~= "deciding" then return false end
    local offer, copy = Store.chain_active_offer(state)
    if not offer or not same_name(sender, offer.main) or closed_season_chain_item(state, copy.item_id, copy.name) or
        msg.code ~= offer.code or msg.copy_key ~= copy.copy_key or msg.offer_no ~= offer.offer_no or
        now < offer.deadline - 60 or now >= offer.deadline or (msg.answer ~= "keep" and msg.answer ~= "pass")
    then
        return false
    end
    if source == "addon" and (msg.raid_id ~= state.data.raid.id or msg.snapshot_id ~= state.chain_walk.snapshot_id) then return false end
    chain_write(state, copy, "chain_reply", {
        offer_no = offer.offer_no, code = offer.code, member_id = offer.member_id, sender = offer.main,
        answer = msg.answer, source = source, received_at = now,
    }, now)
    offer.answer = msg.answer
    if msg.answer == "pass" then
        copy.passes[offer.member_id] = true
        copy.state = "walking"
    else
        copy.state = "kept"
    end
    return true
end

function Store.chain_whisper(state, text, sender, now)
    if state.role ~= "deciding" or not state.chain_walk or type(text) ~= "string" then return nil end
    local code = Rule.chain_pass_code(text)
    if not code and not text:match("^[ \t]*[Pp][Aa][Ss][Ss][ \t]") and
        not text:match("^[ \t]*[Pp][Aa][Ss][Ss]$") then return nil end
    local offer, copy = Store.chain_active_offer(state)
    if not offer or not same_name(sender, offer.main) or closed_season_chain_item(state, copy.item_id, copy.name) or now >= offer.deadline then return "No offer is open for you." end
    if Store.chain_reply(state, {code = code, copy_key = copy.copy_key,
        offer_no = offer.offer_no, answer = "pass"}, sender, "whisper", now)
    then
        return "You passed this copy. Nobody can undo this."
    end
    local left = offer.deadline - now
    return string.format("That code is not open. Whisper PASS %s to pass this copy. %d:%02d left.", offer.code,
        math.floor(left / 60), left % 60)
end

local function chain_fallback(state, copy, now)
    local rec = Store.chain_rec(state, copy)
    rec.no_ledger, rec.prized = false, true
    rec.status, rec.order = "collecting", rec.order or state.next_order
    rec.short_reason = "Prized claim"
    if rec.order == state.next_order then state.next_order = state.next_order + 1 end
    local key = copy.copy_key
    ensure_fallback_context(state, copy)
    state.claim_window = {
        batch_id = key, boss = copy.boss or "", status = "open", slot_keys = {key}, items_by_slot = {[key] = rec},
        opened_at = now, closes_at = now + Store.CLAIM_WINDOW_SECONDS, window_sec = Store.CLAIM_WINDOW_SECONDS,
        claims_by_slot = {[key] = {}}, answered_by_slot = {[key] = {}}, guest_claims_by_slot = {[key] = {}},
    }
    local saved = state.db.open_claims
    if type(saved) == "table" and saved.batch_id == key then
        state.claim_window.claims_by_slot[key] = copy_deep(saved.claims and saved.claims[key]) or {}
        state.claim_window.answered_by_slot[key] = copy_deep(saved.answered and saved.answered[key]) or {}
    end
    return build_open_message(state.claim_window)
end

function Store.chain_fallback_allowed(state, slot, name)
    local copy = state.chain_by_key[slot]
    return not copy or (copy.state == "exhausted" and not closed_season_chain_item(state, copy.item_id, copy.name) and
        not Rule.chain_exclusion(Store.chain_candidate(state, copy, name), state.chain_walk, copy))
end

function Store.chain_tick(state, now)
    local walk = state.chain_walk
    if not walk or walk.ended or state.role ~= "deciding" or not Store.has_policy_raid(state, now) or
        not Store.chain_version_ok(state, state.self_name)
    then
        return nil
    end

    local pending_window = (state.claim_window and state.claim_window.status == "open") or
        (walk.normal_closes_at and now < walk.normal_closes_at)
    local copy = state.chain_by_key[walk.active_copy]
    if copy and closed_season_chain_item(state, copy.item_id, copy.name) then
        hold_closed_chain_copy(state, copy)
        copy = nil
    end
    if not copy and not pending_window then
        for _, pending in ipairs(walk.copies) do
            if pending.state ~= "delivered" and (pending.state ~= "held" or pending.hold_reason ~= CLOSED_SEASON_REASON)
                and closed_season_chain_item(state, pending.item_id, pending.name)
            then
                hold_closed_chain_copy(state, pending)
            elseif pending.state == "seen" and not own_loot_evidence(state, pending) then
                if walk.end_requested then
                    pending.state = "held"
                    Store.chain_rec(state, pending)
                    Store.chain_notice(state, Store.CHAIN_LOST_TEXT)
                else
                    break
                end
            elseif pending.state == "seen" or pending.state == "failed" then
                copy = pending
                break
            end
        end
    end
    if copy then
        local chain = state.chains_by_id[copy.chain_id]
        local offer = copy.offers[#copy.offers]
        if (copy.state == "inherited" or copy.state == "open" or copy.state == "kept") and not offer then
            copy.state, walk.active_copy = "held", nil
            Store.chain_notice(state, Store.CHAIN_LOST_TEXT)
            Store.chain_rec(state, copy)
            return nil
        end
        if copy.state == "inherited" then
            chain_offer(state, copy, offer, now, offer)
        elseif copy.state == "open" then
            if now >= offer.deadline then
                chain_write(state, copy, "chain_timeout", {offer_no = offer.offer_no, member_id = offer.member_id}, now)
                offer.answer, copy.state = "timeout", "kept"
            end
        end
        if copy.state == "kept" then
            local winner = Store.chain_candidate(state, copy, offer.main)
            if Rule.chain_exclusion(winner, walk, copy) then
                copy.state = "held"
                Store.chain_notice(state, "Cannot confirm the Bough winner. An officer must resolve it.")
            else
                local audit = {}
                for _, c in ipairs(chain.candidates) do
                    local open = copy.loot_open[c.member_id]
                    local reason = Rule.chain_exclusion(c, walk, copy)
                    if not reason and open and open.group_state == "online" and open.lootable == false then
                        reason = "in raid, not lootable at loot open"
                    end
                    if reason then audit[#audit + 1] = {member_id = c.member_id, reason = reason, at = now} end
                end
                chain_write(state, copy, "award", {
                    chain = true, item_id = copy.item_id, name = copy.name, boss = copy.boss or "",
                    winner_member_id = winner.member_id, winner = winner.main, walk = {offers = copy.offers, exclusions = audit},
                }, now)
                copy.state, copy.winner, copy.winner_member_id = "awarded", winner.main, winner.member_id
                copy.route, copy.awarded_at = "chain", now
            end
            walk.active_copy = nil
            Store.chain_rec(state, copy)
        elseif not pending_window and (copy.state == "seen" or copy.state == "failed" or copy.state == "walking") then
            if copy.state ~= "walking" then
                local possession = {}
                for _, member in ipairs(copy.loot_order) do
                    if copy.loot_open[member].possession then possession[#possession + 1] = member end
                end
                if copy.state == "failed" then
                    copy.attempt = copy.attempt + 1
                end
                chain_write(state, copy, "chain_start", {
                    roster_ref = copy.roster_ref, loot_seen_ref = copy.loot_seen_ref, possession = possession,
                }, now)
                copy.state, walk.active_copy = "walking", copy.copy_key
            end
            local renewal = walk.held_renewal
            local candidate
            if renewal and (not renewal.copy_key or renewal.copy_key == copy.copy_key) then
                candidate = Store.chain_candidate(state, copy, renewal.main)
                if not candidate or candidate.member_id ~= renewal.member_id or Rule.chain_exclusion(candidate, walk, copy) then
                    candidate = nil
                end
                walk.held_renewal = nil
            end
            candidate = candidate or Rule.next_chain_candidate(chain.candidates, walk, copy)
            if candidate then
                chain_offer(state, copy, candidate, now)
            else
                chain_write(state, copy, "chain_exhausted", {}, now)
                copy.state = "exhausted"
                return chain_fallback(state, copy, now)
            end
        elseif not pending_window and copy.state == "exhausted" then
            if fallback_claims_closed(copy) then
                if walk.end_requested then Store.chain_end(state, now) end
                return nil
            elseif own_loot_evidence(state, copy) then
                return chain_fallback(state, copy, now)
            elseif walk.end_requested then
                walk.active_copy = nil
            end
        end
    end
    if walk.end_requested and not pending_window and not walk.active_copy then
        for _, row in ipairs(walk.copies) do
            if row.state == "seen" or row.state == "failed" then return nil end
        end
        Store.chain_end(state, now)
    end
end

function Store.chain_check_failures(state, now)
    local walk = state.chain_walk
    if not walk or walk.ended or not walk.started or state.role ~= "deciding" then return end
    local roster, members = nil, {}
    for _, member in ipairs(state.raid_members) do
        members[Rule.lower_trim(Store.chain_character(state, member.name))] = member.online and "online" or "offline"
    end
    for _, copy in ipairs(walk.copies) do
        if copy.state == "awarded" and not closed_season_chain_item(state, copy.item_id, copy.name) and now >= copy.awarded_at and not (walk.holders[copy.chain_id] or {})[copy.winner_member_id] then
            local group = members[Rule.lower_trim(copy.winner)]
            local failure = group == nil and next(members) ~= nil and "left_group" or
                (group == "offline" and now >= state.data.raid.ends_at and "offline_at_end" or nil)
            if failure then
                roster = roster or Store.chain_roster(state, now)
                local evidence = {kind = failure, at = now, roster_ref = state.db.install_id .. ":" .. roster.seq}
                chain_write(state, copy, "chain_fail", {member_id = copy.winner_member_id, evidence = evidence}, now)
                copy.failures[copy.winner_member_id] = {
                    copy_key = copy.copy_key, member_id = copy.winner_member_id, evidence_kind = failure,
                    at = now, roster_ref = evidence.roster_ref,
                }
                copy.state, copy.winner, copy.winner_member_id, copy.route, copy.awarded_at = "failed", nil, nil, nil, nil
                clear_fallback_state(copy)
                Store.chain_rec(state, copy)
            end
        end
    end
end

function Store.on_loot_opened(state, boss, raw_items, now, local_possession)
    if not is_lm_mode(state) and state.role ~= "deciding" then
        return {
            new_count = 0,
            reopened = false,
            awards_to_send = {},
        }
    end

    -- Rules 22 and 30: open no policy claim window when no scheduled raid package matches.
    if has_valid_data(state) and not Store.has_policy_raid(state, now) then
        return {
            new_count = 0,
            reopened = false,
            optional_run = true,
            awards_to_send = {},
        }
    end

    local ts = now or 0
    local prized_list = state.data and state.data.prized or {}
    local can_decide = has_valid_data(state) or state.role == "demo"
    local chain_count = Store.chain_record_open(state, boss, raw_items or {}, ts, local_possession)
    local held_closed_counts, any_held_closed = nil, false
    if state.chain_walk and #state.chain_walk.copies > 0 then
        for _, copy in ipairs(state.chain_walk.copies) do
            if copy.state ~= "delivered" and closed_season_chain_item(state, copy.item_id, copy.name) then
                held_closed_counts = held_closed_counts or {}
                local gk = tostring(copy.source_guid or copy.slot_key or "") .. ":" .. tostring(copy.item_id)
                held_closed_counts[gk] = (held_closed_counts[gk] or 0) + 1
                hold_closed_chain_copy(state, copy)
                if not state.night_by_slot[copy.slot_key] then
                    Store.chain_rec(state, copy)
                    mark_closed_chain_rec(state, copy)
                end
            end
        end
    end
    local eligible_new = {}
    local all_seen_new = {}
    local reopened_keys = {}
    local incoming_batch_id = nil

    for i = 1, #(raw_items or {}) do
        local item = raw_items[i]
        local matched_held_closed = false
        if held_closed_counts and type(item) == "table" and closed_season_chain_item(state, item.item_id, item.name) then
            local gk = tostring(item.source_guid or item.slot_key or "") .. ":" .. tostring(item.item_id)
            if (held_closed_counts[gk] or 0) > 0 then
                held_closed_counts[gk] = held_closed_counts[gk] - 1
                matched_held_closed = true
                any_held_closed = true
            end
        end
        if type(item) == "table" and type(item.slot_key) == "string" and item.slot_key ~= "" and
            not matched_held_closed and not Store.chain_for_item(state, item.item_id, item.name) then
            if type(item.candidates) == "table" then
                Store.set_slot_candidates(state, item.slot_key, item.candidates)
            end
            local quality = tonumber(item.quality) or 0
            local prized = Rule.is_prized(item.name, item.item_id, prized_list, quality)
            if quality >= (state.minimum_loot_quality or 4) or (state.minimum_loot_quality == nil and prized) then
                if not incoming_batch_id then
                    incoming_batch_id = batch_id_for_slot(item.slot_key, boss)
                end
                -- A slot that the saved events list as seen but that has no record came from before a reload.
                -- The corpse is open again, so it starts as a new drop. loot_seen is not written twice.
                local seen_before = state.seen_slots[item.slot_key]
                -- Without valid data there is no record to restore, so a seen slot stays seen.
                if seen_before and (state.night_by_slot[item.slot_key] or not can_decide) then
                    reopened_keys[#reopened_keys + 1] = item.slot_key
                else
                    state.seen_slots[item.slot_key] = true
                    local entry = {
                        seen_before = seen_before,
                        item_id = item.item_id,
                        name = item.name or "Unknown item",
                        quality = quality,
                        slot_key = item.slot_key,
                        icon = item.icon,
                        prized = prized,
                        multi_slot = item.multi_slot == true,
                    }
                    all_seen_new[#all_seen_new + 1] = entry
                    eligible_new[#eligible_new + 1] = entry
                end
            end
        end
    end

    -- An award that a reload brought back is not in the active batch yet. The corpse is open again, so it returns with its Give button.
    local restored = false
    for _, slot_key in ipairs(reopened_keys) do
        local rec = state.night_by_slot[slot_key]
        local listed = false
        for _, existing in ipairs(state.active_batch) do
            if existing == rec then listed = true break end
        end
        -- With no valid data a seen slot has no record, so there is nothing to bring back.
        if rec and not listed and rec.data_state ~= "delivered" and not is_terminal_delivery_status(rec.status) then
            state.active_batch[#state.active_batch + 1] = rec
            restored = true
        end
    end
    if restored then
        state.active_batch_id = state.active_batch_id or incoming_batch_id
        state.active_boss = (state.active_boss and state.active_boss ~= "") and state.active_boss or (boss or "")
        state.selected_slot_key = state.selected_slot_key or state.active_batch[1].slot_key
    end

    if #all_seen_new == 0 then
        local awards_to_send = {}
        if #reopened_keys > 0 and has_valid_data(state)
            and #state.active_batch > 0
            and (not state.claim_window or state.claim_window.status ~= "open")
        then
            awards_to_send = recompute_batch(state, ts, false)
        end
        return {
            new_count = chain_count,
            reopened = #reopened_keys > 0 or chain_count > 0 or any_held_closed,
            awards_to_send = awards_to_send,
        }
    end

    local loot_items_payload = {}
    for i = 1, #all_seen_new do
        local it = all_seen_new[i]
        if not it.seen_before then
            loot_items_payload[#loot_items_payload + 1] = {
                item_id = it.item_id,
                name = it.name,
                quality = it.quality,
                slot_key = it.slot_key,
            }
        end
    end
    state.writer_established = true
    local loot_event = nil
    if #loot_items_payload > 0 then
        loot_event = Store.push_event(state, "loot_seen", {
            boss = boss or "",
            items = loot_items_payload,
        }, ts)
    end

    if not can_decide then
        return {
            new_count = #all_seen_new + chain_count,
            reopened = false,
            loot_event = loot_event,
            awards_to_send = {},
        }
    end

    -- Rule 9: snapshot the raid group at boss kill (opened_at) once per batch_id.
    local chars = state.data and state.data.characters or {}
    -- The names are saved too (state.db), so a reload and a reopen of the same corpse keep who was in the raid at the kill.
    if incoming_batch_id and not state.batch_rosters[incoming_batch_id] then
        local saved = type(state.db.batch_rosters) == "table" and state.db.batch_rosters[incoming_batch_id] or nil
        local saved_names = type(saved) == "table" and type(saved.list) == "table" and saved.list or nil
        -- A boss id repeats every week, so an old roster is not taken back.
        if saved_names and (type(saved.at) ~= "number" or ts < saved.at or ts - saved.at > SAVED_BATCH_ROSTER_SECONDS) then
            saved_names = nil
        end
        if saved_names and #saved_names > 0 then
            local members = {}
            for i = 1, #saved_names do
                if type(saved_names[i]) == "string" then members[#members + 1] = {name = saved_names[i]} end
            end
            state.batch_rosters[incoming_batch_id] = snapshot_batch_roster(members, chars)
            state.roster_ver = (state.roster_ver or 0) + 1
        elseif #(state.raid_members or {}) > 0 then
            local snap = snapshot_batch_roster(state.raid_members, chars)
            state.batch_rosters[incoming_batch_id] = snap
            state.roster_ver = (state.roster_ver or 0) + 1
            if type(state.db.batch_rosters) ~= "table" then state.db.batch_rosters = {} end
            if type(state.db.batch_roster_ids) ~= "table" then state.db.batch_roster_ids = {} end
            state.db.batch_rosters[incoming_batch_id] = {at = ts, list = copy_deep(snap.list)}
            local ids = state.db.batch_roster_ids
            for i = #ids, 1, -1 do
                if ids[i] == incoming_batch_id then table.remove(ids, i) end
            end
            ids[#ids + 1] = incoming_batch_id
            while #ids > MAX_SAVED_BATCH_ROSTERS do
                state.db.batch_rosters[table.remove(ids, 1)] = nil
            end
        end
    end

    local prior_close = nil
    local raid_id = state.data and state.data.raid and state.data.raid.id or 0
    local seed = tostring(raid_id) .. ":" .. tostring(state.base_ledger_revision) .. ":" .. tostring(boss or "")
    local same_corpse_batch = (incoming_batch_id ~= nil and state.active_batch_id == incoming_batch_id)

    -- If a different boss corpse opens while an earlier claim window is open, close the earlier one first.
    if state.claim_window and state.claim_window.status == "open" and state.claim_window.batch_id ~= incoming_batch_id then
        prior_close = Store.close_claim_window(state, "manual", ts)
        -- The raid has not got the open message of that window. It stays, and this corpse starts on a later loot.
        if not prior_close then
            return {
                new_count = #all_seen_new + chain_count,
                reopened = false,
                blocked = true,
                loot_event = loot_event,
                awards_to_send = {},
            }
        end
    end

    if not same_corpse_batch then
        local has_pending = false
        for i = 1, #state.active_batch do
            local existing = state.active_batch[i]
            if not is_resolved_status(existing.status) then
                has_pending = true
                break
            end
        end
        if not has_pending then
            state.active_batch = {}
            state.selected_slot_key = nil
        end
        state.active_batch_id = incoming_batch_id
        state.active_boss = boss or ""
    else
        state.active_boss = boss or state.active_boss
    end

    local awards_to_send = {}
    local open_msg = nil
    if #eligible_new > 0 then
        local new_recs = {}
        local function register_collecting_record(it)
            local rec = {
                slot_key = it.slot_key,
                batch_id = incoming_batch_id,
                item_id = it.item_id,
                name = it.name,
                quality = it.quality,
                icon = it.icon,
                prized = it.prized,
                multi_slot = it.multi_slot,
                boss = boss or "",
                order = state.next_order,
                status = "collecting",
                unclaimed = false,
                passes = {},
                offline_ended = {},
                claimants = {},
                ui_claimants = {},
                contradictions = {},
                ledger_applied = false,
            }
            state.next_order = state.next_order + 1
            state.active_batch[#state.active_batch + 1] = rec
            state.night_awards[#state.night_awards + 1] = rec
            state.night_by_slot[rec.slot_key] = rec
            new_recs[#new_recs + 1] = rec
            return rec
        end

        if same_corpse_batch then
            local order_slots = {}
            local undecided_recs = {}
            for i = 1, #state.active_batch do
                local rec = state.active_batch[i]
                if rec.batch_id == incoming_batch_id and not rec.no_ledger and not is_terminal_delivery_status(rec.status) then
                    order_slots[#order_slots + 1] = rec.order
                    undecided_recs[#undecided_recs + 1] = rec
                end
            end

            for i = 1, #eligible_new do
                local rec = register_collecting_record(eligible_new[i])
                order_slots[#order_slots + 1] = rec.order
                undecided_recs[#undecided_recs + 1] = rec
            end

            table.sort(order_slots)
            local sorted_recs = Rule.sort_batch_items(undecided_recs, prized_list, seed)
            for i = 1, #sorted_recs do
                sorted_recs[i].order = order_slots[i]
            end
        else
            local sorted = Rule.sort_batch_items(eligible_new, prized_list, seed)
            for i = 1, #sorted do
                register_collecting_record(sorted[i])
            end
        end

        -- Open or extend the collecting claim window for this batch.
        if state.claim_window and state.claim_window.status == "open" and state.claim_window.batch_id == incoming_batch_id then
            local cw = state.claim_window
            for i = 1, #new_recs do
                local rec = new_recs[i]
                cw.items_by_slot[rec.slot_key] = rec
                cw.claims_by_slot[rec.slot_key] = cw.claims_by_slot[rec.slot_key] or {}
                cw.answered_by_slot[rec.slot_key] = cw.answered_by_slot[rec.slot_key] or {}
                cw.guest_claims_by_slot[rec.slot_key] = cw.guest_claims_by_slot[rec.slot_key] or {}
                cw.slot_keys[#cw.slot_keys + 1] = rec.slot_key
            end
            table.sort(cw.slot_keys, function(a, b)
                return (cw.items_by_slot[a].order or 0) < (cw.items_by_slot[b].order or 0)
            end)
        else
            local slot_keys = {}
            local items_by_slot = {}
            local claims_by_slot = {}
            local answered_by_slot = {}
            local guest_claims_by_slot = {}
            local ordered_new = sort_awards_in_saved_order(new_recs)
            for i = 1, #ordered_new do
                local rec = ordered_new[i]
                slot_keys[#slot_keys + 1] = rec.slot_key
                items_by_slot[rec.slot_key] = rec
                claims_by_slot[rec.slot_key] = {}
                answered_by_slot[rec.slot_key] = {}
                guest_claims_by_slot[rec.slot_key] = {}
            end
            local saved = state.db.open_claims
            state.claim_window = {
                batch_id = incoming_batch_id,
                boss = boss or "",
                window_sec = Store.CLAIM_WINDOW_SECONDS,
                opened_at = ts,
                closes_at = ts + Store.CLAIM_WINDOW_SECONDS,
                status = "open",
                slot_keys = slot_keys,
                items_by_slot = items_by_slot,
                claims_by_slot = claims_by_slot,
                answered_by_slot = answered_by_slot,
                guest_claims_by_slot = guest_claims_by_slot,
            }
            -- The claims that came in before a reload (save_open_claims).
            if type(saved) == "table" and saved.batch_id == incoming_batch_id then
                local cw = state.claim_window
                for _, slot_key in ipairs(slot_keys) do
                    cw.claims_by_slot[slot_key] = copy_deep(saved.claims and saved.claims[slot_key]) or {}
                    cw.answered_by_slot[slot_key] = copy_deep(saved.answered and saved.answered[slot_key]) or {}
                    cw.guest_claims_by_slot[slot_key] = copy_deep(saved.guests and saved.guests[slot_key]) or {}
                end
            end
        end

        if not state.selected_slot_key and state.claim_window.slot_keys[1] then
            state.selected_slot_key = state.claim_window.slot_keys[1]
        end

        open_msg = build_open_message(state.claim_window)
        if state.chain_walk then state.chain_walk.normal_closes_at = state.claim_window.closes_at end

    end

    return {
        new_count = #all_seen_new + chain_count,
        reopened = false,
        loot_event = loot_event,
        open_msg = open_msg,
        prior_close = prior_close,
        awards_to_send = awards_to_send,
    }
end

-- The version session holds what one game session knows about addon versions: the newer version, whether
-- the notice was shown, the senders that got a reply, and the hello state. It lives outside the store state,
-- so /qm reset and the demo cannot lose it and cannot allow a second notice or a second reply.
function Store.resume_claims(state, now)
    local saved = state.db.open_claims
    if state.claim_window or state.role ~= "deciding" or not state.in_raid or not Store.has_policy_raid(state, now)
        or type(saved) ~= "table" or saved.raid_id ~= state.data.raid.id or not same_name(saved.writer, state.self_name)
        or type(saved.items) ~= "table" or #saved.items == 0 or type(saved.claims) ~= "table"
        or (saved.sent ~= false and (type(saved.opened_at) ~= "number" or type(saved.closes_at) ~= "number"
            or saved.closes_at ~= saved.opened_at + Store.CLAIM_WINDOW_SECONDS)) then return end
    for _, item in ipairs(saved.items) do
        if type(item) ~= "table" or type(item.slot_key) ~= "string" or not state.seen_slots[item.slot_key]
            or state.night_by_slot[item.slot_key] or batch_id_for_slot(item.slot_key, saved.boss) ~= saved.batch_id
            or type(item.order) ~= "number" or type(item.item_id) ~= "number" then return end
    end
    local result = Store.on_loot_opened(state, saved.boss, saved.items, now)
    local cw = state.claim_window
    if not result.open_msg or not cw then return end
    cw.opened_at, cw.closes_at, cw.sent = saved.opened_at, saved.closes_at, saved.sent
    if saved.sent == false then
        cw.opened_at = type(saved.opened_at) == "number" and math.min(now, saved.opened_at) or now
        cw.closes_at = nil
    end
    cw.resumed = true
    for i, item in ipairs(saved.items) do
        cw.slot_keys[i] = item.slot_key
        cw.items_by_slot[item.slot_key].order = item.order
        state.next_order = math.max(state.next_order, item.order + 1)
    end
    if state.chain_walk then state.chain_walk.normal_closes_at = cw.closes_at end
    if cw.closes_at and now >= cw.closes_at then return nil, Store.close_claim_window(state, "timer", cw.closes_at) end
    return build_open_message(cw)
end

function Store.new_version_session(addon_version)
    return {
        addon_version = addon_version,
        newer_version = nil,
        notice_shown = false,
        popup_state = "idle", -- "idle" | "pending" | "shown" | "dismissed"
        replied = {},
        hello_first_at = nil, -- time of the first PLAYER_ENTERING_WORLD
        hello_next_at = nil,
        hello_tries = 0,
        hello_done = false, -- the hello was sent, or the addon gave up
    }
end

-- Every source of a remote version (raid presence, guild hello, whisper reply) comes here.
-- It keeps the highest newer version in session.newer_version (the UI reads it) and returns true
-- when the client must queue the update notice. The notice prints once per session.
-- Only a plain version counts (see Rule.is_update_version); anything else is nothing.
function Store.note_newer_version(session, version)
    if type(session) ~= "table" or not Rule.is_update_version(version) then return false end
    if not Rule.is_newer_version(version, session.addon_version) then return false end
    if session.newer_version == nil or Rule.is_newer_version(version, session.newer_version) then
        session.newer_version = version
    end
    if session.notice_shown then return false end
    session.notice_shown = true
    if session.popup_state == "idle" then
        session.popup_state = "pending"
    end
    return true
end

function Store.mark_update_popup_shown(session)
    if type(session) ~= "table" or session.popup_state ~= "pending" then return false end
    session.popup_state = "shown"
    return true
end

function Store.dismiss_update_popup(session)
    if type(session) ~= "table" then return end
    if session.popup_state == "pending" or session.popup_state == "shown" then
        session.popup_state = "dismissed"
    end
end

local function version_reply_key(sender)
    return Rule.lower_trim(Rule.strip_realm(sender))
end

-- A version message from another player. A hello (guild channel) from an older version asks for our
-- version back by whisper, once per sender per session. A reply (whisper) never gets a reply.
-- The caller calls Store.mark_version_replied after the reply was really sent.
function Store.on_version_message(session, version, sender, is_hello)
    local update_notice = Store.note_newer_version(session, version)
    local reply = false
    if is_hello and type(sender) == "string" and Rule.is_update_version(version)
        and Rule.is_newer_version(session.addon_version, version)
    then
        local key = version_reply_key(sender)
        reply = key ~= "" and not session.replied[key]
    end
    return { update_notice = update_notice, reply = reply }
end

function Store.mark_version_replied(session, sender)
    if type(sender) ~= "string" then return end
    local key = version_reply_key(sender)
    if key ~= "" then session.replied[key] = true end
end

-- LM receives a presence P message from any raid member. With a version session it also checks the newer version.
function Store.on_remote_presence(state, msg, sender, now, session)
    if type(msg) ~= "table" or type(sender) ~= "string" or sender == "" then return nil end
    local clean = Rule.strip_realm(sender)
    local key = Rule.lower_trim(clean)
    local chars = state.data and state.data.characters or {}
    local ch = #chars > 0 and Rule.match_character(clean, chars) or nil
    local canon_key = ch and Rule.lower_trim(ch.name) or key
    local previous = state.addon_presence[canon_key]
    local install_id = valid_install_id(msg.install_id) and msg.install_id or nil
    local same_install = previous and (not install_id or previous.install_id == install_id)
    local record = {
        name = ch and ch.name or clean,
        version = Rule.is_update_version(msg.addon_version) and msg.addon_version or "",
        has_data = msg.has_data == true,
        seen_at = now or 0,
        possession = copy_deep(msg.possession) or (same_install and previous.possession or nil),
        install_id = install_id or (same_install and previous.install_id or nil),
    }
    if record.install_id then
        record.chain_rseq = math.max(msg.chain_rseq or 0, same_install and previous.chain_rseq or 0)
    end
    state.addon_presence[key] = record
    if canon_key ~= "" then
        state.addon_presence[canon_key] = record
    end

    local update_notice = session ~= nil and Store.note_newer_version(session, msg.addon_version) or false

    local close_result = nil
    if is_lm_mode(state) and state.claim_window and state.claim_window.status == "open" then
        close_result = check_early_close(state, now or 0)
    end
    return {
        update_notice = update_notice,
        close_result = close_result,
    }
end

-- LM receives an L claim message bound strictly to the authenticated sender.
-- Drops L after C (closed window), enforces boss-kill roster (Rule 9), and excludes guests with a reason (Rule 11).
local receipt_codes = {main = "m", offspec = "o", pass = "p"}

function Store.receipt(state, sender)
    local cw = state.claim_window
    if not cw or state.role ~= "deciding" or not is_in_current_raid(state, sender) then return end
    local mains, by_key = cached_claim_mains(state, cw)
    local main = resolve_raid_main(state, sender, cw.batch_id, mains, by_key)
    local key = main and main.key or Rule.lower_trim(Rule.strip_realm(sender))
    local choices = {}
    for i, slot in ipairs(cw.slot_keys) do
        local entry = cw.claims_by_slot[slot][key]
        choices[i] = entry and receipt_codes[entry.claim] or "-"
    end
    return {batch_id = cw.batch_id, choices = table.concat(choices)}
end

function Store.on_remote_claim(state, msg, sender, now)
    if not is_lm_mode(state) then return false, "not_lm" end
    if type(msg) ~= "table" or type(sender) ~= "string" or sender == "" then
        return false, "invalid_claim"
    end
    local cw = state.claim_window
    if not cw or cw.status ~= "open" or cw.batch_id ~= msg.batch_id then
        local saved = state.slot_claims[msg.slot_key]
        local rec = state.night_by_slot[msg.slot_key]
        if saved and rec and saved.batch_id == msg.batch_id and not rec.late_claim
            and (msg.choice == "main" or msg.choice == "offspec") and is_in_current_raid(state, sender)
            and now and now <= saved.closed_at + 60 and rec.status ~= "given" then
            for _, e in ipairs(saved.entries) do
                if e.source == "timeout" and same_name(e.name, sender) then
                    rec.late_claim = {name = e.name, choice = msg.choice}
                    break
                end
            end
        end
        return false, "window_closed"
    end
    -- A claim at or after closes_at is late, even when the tick has not closed the window yet.
    if type(now) == "number" and type(cw.closes_at) == "number" and now >= cw.closes_at then
        return false, "window_closed"
    end
    if not cw.items_by_slot[msg.slot_key] then
        return false, "unknown_slot"
    end
    if msg.choice ~= "main" and msg.choice ~= "offspec" and msg.choice ~= "pass" then
        return false, "invalid_choice"
    end

    local ts = now or 0
    local reason = type(msg.reason) == "string" and msg.reason or ""
    local mains, by_key = cached_claim_mains(state, cw)
    local main_entry = resolve_raid_main(state, sender, cw.batch_id, mains, by_key)
    if not main_entry then
        local clean_sender = Rule.strip_realm(sender)
        local sender_key = Rule.lower_trim(clean_sender)
        local chars = state.data and state.data.characters or {}
        local has_chars = type(chars) == "table" and #chars > 0
        local ch = has_chars and Rule.match_character(clean_sender, chars) or nil
        local in_current = is_in_current_raid(state, clean_sender)
        local in_kill = in_batch_roster(state, cw.batch_id, clean_sender)

        -- Rule 11: guest claims are recorded for exclusion display with a reason, never entering live claims_by_slot.
        if in_current and in_kill and has_chars and (ch == nil or Rule.is_guest_character(ch)) then
            if msg.choice == "pass" then
                cw.guest_claims_by_slot[msg.slot_key][sender_key] = nil
            else
                cw.guest_claims_by_slot[msg.slot_key][sender_key] = {
                    name = ch and ch.name or clean_sender,
                    claim = msg.choice,
                    source = "addon",
                    at = ts,
                    reason = reason,
                    guest = true,
                }
            end
            save_open_claims(state)
            return false, "guest_excluded"
        end

        -- Rule 9: player joined the raid group after the boss died.
        if in_current and not in_kill then
            return false, "joined_after_kill"
        end
        return false, "sender_not_eligible"
    end

    if not Store.chain_fallback_allowed(state, msg.slot_key, main_entry.name) then return false, "chain_excluded" end

    -- Sending L proves the sender has the addon installed.
    state.addon_presence[main_entry.key] = state.addon_presence[main_entry.key] or {
        name = main_entry.name,
        version = state.addon_version,
        has_data = false,
        seen_at = ts,
    }

    cw.claims_by_slot[msg.slot_key][main_entry.key] = {
        name = main_entry.name,
        claim = msg.choice,
        source = "addon",
        at = ts,
        reason = reason,
    }
    cw.answered_by_slot[msg.slot_key][main_entry.key] = true
    save_open_claims(state)

    local close_result = check_early_close(state, ts, mains)
    return true, close_result
end

-- Loot master records their own claim during the open collecting window (source = "lm_self").
function Store.set_lm_claim(state, slot_key, choice, reason, now)
    if not is_lm_mode(state) then return false, "not_lm" end
    local cw = state.claim_window
    if not cw or cw.status ~= "open" or not cw.items_by_slot[slot_key] then
        return false, "window_closed"
    end
    if type(now) == "number" and type(cw.closes_at) == "number" and now >= cw.closes_at then
        return false, "window_closed"
    end
    if choice ~= "main" and choice ~= "offspec" and choice ~= "pass" then
        return false, "invalid_choice"
    end
    local self_name = state.self_name or state.active_lm
    local mains, by_key = cached_claim_mains(state, cw)
    local main_entry = resolve_raid_main(state, self_name, cw.batch_id, mains, by_key)
    if not main_entry then
        if is_in_current_raid(state, self_name) and not in_batch_roster(state, cw.batch_id, self_name) then
            return false, "joined_after_kill"
        end
        return false, "self_not_in_raid"
    end

    if not Store.chain_fallback_allowed(state, slot_key, main_entry.name) then return false, "chain_excluded" end

    local ts = now or 0
    cw.claims_by_slot[slot_key][main_entry.key] = {
        name = main_entry.name,
        claim = choice,
        source = "lm_self",
        at = ts,
        reason = type(reason) == "string" and reason or "",
    }
    cw.answered_by_slot[slot_key][main_entry.key] = true
    save_open_claims(state)

    local close_result = check_early_close(state, ts)
    return true, close_result
end

-- Loot master sets a proxy claim (source = "lm_proxy") for a player without the addon
-- or a disconnected player (Contract f). Rule 13: works only inside the 30 s window
-- and never replaces an addon claim from the member.
function Store.set_proxy_claim(state, slot_key, player_name, choice, now)
    if not is_lm_mode(state) then return nil, "not_lm" end
    if choice ~= "main" and choice ~= "offspec" and choice ~= "pass" then
        return nil, "invalid_choice"
    end
    local cw = state.claim_window
    if not cw or cw.status ~= "open" or not cw.items_by_slot[slot_key] then
        return nil, "window_closed"
    end
    if type(now) == "number" and type(cw.closes_at) == "number" and now >= cw.closes_at then
        return nil, "window_closed"
    end
    local mains, by_key = cached_claim_mains(state, cw)
    local main_entry = resolve_raid_main(state, player_name, cw.batch_id, mains, by_key)
    if not main_entry then
        if is_in_current_raid(state, player_name) and not in_batch_roster(state, cw.batch_id, player_name) then
            return nil, "joined_after_kill"
        end
        return nil, "player_not_in_raid"
    end
    if state.chain_by_key[slot_key] and choice == "pass" then return nil, "chain_excluded" end
    if not Store.chain_fallback_allowed(state, slot_key, main_entry.name) then return nil, "chain_excluded" end
    local existing = cw.claims_by_slot[slot_key][main_entry.key]
    if existing and (existing.source == "addon" or existing.source == "lm_self") then
        return nil, "addon_claim_exists"
    end
    if main_entry.online and member_has_addon(state, main_entry) then
        return nil, "member_has_addon"
    end
    local ts = now or 0

    cw.claims_by_slot[slot_key][main_entry.key] = {
        name = main_entry.name,
        claim = choice,
        source = "lm_proxy",
        at = ts,
        reason = "",
    }
    cw.answered_by_slot[slot_key][main_entry.key] = true
    save_open_claims(state)
    local close_result = check_early_close(state, ts)
    return { mode = "collecting", close_result = close_result }
end

-- Summary view for the LM collecting UI and proxy drawer.
function Store.claim_window_summary(state, now)
    local cw = state.claim_window
    if not cw then return nil end
    local ts = now or cw.opened_at or 0
    local mains, by_key = cached_claim_mains(state, cw)
    local self_entry = state.self_name and resolve_raid_main(state, state.self_name, cw.batch_id, mains, by_key) or nil
    local self_key = self_entry and self_entry.key or nil

    local waiting_for, expected, waiting_names = 0, 0, {}
    local without_addon_online = {}
    local proxy_candidates = {}

    local slot_keys = cw.slot_keys
    local slot_count = #slot_keys
    local claims_by_slot = cw.claims_by_slot
    local answered_by_slot = cw.answered_by_slot
    local legacy_clients = state.legacy_clients

    for i = 1, #mains do
        local m = mains[i]
        local has_addon = member_has_addon(state, m)
        local answered_all = true
        local need_choices = (not has_addon) or (not m.online)
        local choices = need_choices and {} or nil
        local has_addon_claim_all = slot_count > 0
        local mkey = m.key
        for j = 1, slot_count do
            local sk = slot_keys[j]
            local slot_claims = claims_by_slot[sk]
            local entry = slot_claims and slot_claims[mkey] or nil
            if choices and entry and entry.reason ~= "unusable" then
                choices[sk] = entry.claim
            end
            if not (entry and (entry.source == "addon" or entry.source == "lm_self")) then
                has_addon_claim_all = false
            end
            local slot_ans = answered_by_slot[sk]
            if not (slot_ans and slot_ans[mkey]) then
                answered_all = false
            end
        end

        -- Contract (f): offline members are NOT counted in Waiting for N.
        local old_addon = not has_addon and legacy_clients ~= nil and legacy_clients[mkey] ~= nil
        if m.online then
            if has_addon then
                expected = expected + 1
                if not answered_all then
                    waiting_for = waiting_for + 1
                    waiting_names[waiting_for] = m.name
                end
            else
                without_addon_online[#without_addon_online + 1] = {
                    name = m.name,
                    class = m.class,
                    online = true,
                    has_addon = false,
                    old_addon = old_addon,
                    choices = choices,
                }
            end
        end

        if (not has_addon) or ((not m.online) and not has_addon_claim_all) then
            proxy_candidates[#proxy_candidates + 1] = {
                name = m.name,
                class = m.class,
                online = m.online,
                has_addon = has_addon,
                old_addon = old_addon,
                choices = choices,
            }
        end
    end

    local items = {}
    for i = 1, slot_count do
        local sk = slot_keys[i]
        local rec = cw.items_by_slot[sk]
        local main_count, offspec_count, pass_count = 0, 0, 0
        local slot_claims = claims_by_slot[sk]
        if slot_claims then
            for _, entry in pairs(slot_claims) do
                if entry.reason ~= "unusable" then
                    if entry.claim == "main" then main_count = main_count + 1
                    elseif entry.claim == "offspec" then offspec_count = offspec_count + 1
                    elseif entry.claim == "pass" then pass_count = pass_count + 1 end
                end
            end
        end
        local self_entry_claim = self_key and slot_claims and slot_claims[self_key] or nil
        items[i] = {
            slot_key = sk,
            item_id = rec.item_id,
            name = rec.name,
            quality = rec.quality or 4,
            prized = rec.prized == true,
            icon = rec.icon,
            link = rec.link,
            main_count = main_count,
            offspec_count = offspec_count,
            pass_count = pass_count,
            lm_claim = self_entry_claim and self_entry_claim.claim or nil,
            lm_unusable = self_entry_claim and (self_entry_claim.reason == "unusable") or false,
        }
    end

    return {
        status = cw.status,
        batch_id = cw.batch_id,
        boss = cw.boss,
        opened_at = cw.opened_at,
        closes_at = cw.closes_at,
        remaining_sec = cw.status == "open" and cw.closes_at and math_max(0, math_ceil(cw.closes_at - ts)) or 0,
        waiting_for = waiting_for,
        waiting_names = waiting_names,
        expected = expected,
        without_addon = without_addon_online,
        without_addon_count = #without_addon_online,
        proxy_candidates = proxy_candidates,
        items = items,
    }
end

function Store.has_factual_pass(rec, name)
    for _, player in ipairs(rec.passes or {}) do
        if same_name(player, name) then return true end
    end
    return false
end

-- Rules 14, 21, and 24: after close, only a factual pass before delivery is allowed.
-- Writes a new numbered claims revision to the outbox with the reason and keeps the original record.
-- Need cannot change to Offspec after close.
function Store.toggle_pass(state, slot_key, claimant_name, now, reason)
    if state.chain_by_key[slot_key] then return nil, "chain_excluded" end
    if state.data_invalid then return nil, "invalid_data" end
    if not is_lm_mode(state) then
        return nil, "not_deciding"
    end
    local rec = state.night_by_slot[slot_key]
    if not rec then return nil, "award_not_found" end
    if is_terminal_delivery_status(rec.status) then
        return nil, "award_already_delivered"
    end
    if rec.status == "waiting" or rec.status == "collecting" then
        return nil, "award_waiting"
    end

    local ts = now or 0
    local chars = state.data and state.data.characters or {}
    local ch = #chars > 0 and Rule.match_character(claimant_name, chars) or nil
    local canonical_name = ch and ch.name or Rule.strip_realm(claimant_name)
    local needle = Rule.lower_trim(canonical_name)
    if needle == "" then return nil, "invalid_claimant" end

    local already_passed = Store.has_factual_pass(rec, canonical_name)

    local current_claims = state.slot_claims and state.slot_claims[slot_key] or nil
    if not already_passed and current_claims and type(current_claims.entries) == "table" then
        local had_active = false
        for i = 1, #current_claims.entries do
            local e = current_claims.entries[i]
            if same_name(e.name, canonical_name) and e.claim ~= "pass" then
                had_active = true
                break
            end
        end
        if not had_active then
            return nil, "not_a_claimant"
        end
    end

    local removed = false
    for i = #rec.passes, 1, -1 do
        if Rule.lower_trim(Rule.strip_realm(rec.passes[i])) == needle then
            table.remove(rec.passes, i)
            removed = true
        end
    end
    if not removed then
        rec.passes[#rec.passes + 1] = canonical_name
    end

    if current_claims and type(current_claims.entries) == "table" then
        if not state.original_slot_claims[slot_key] then
            state.original_slot_claims[slot_key] = copy_deep(current_claims)
        end
        local orig_by_key = {}
        local orig_entries = state.original_slot_claims[slot_key].entries or {}
        for i = 1, #orig_entries do
            local oe = orig_entries[i]
            if type(oe) == "table" and type(oe.name) == "string" then
                orig_by_key[Rule.lower_trim(Rule.strip_realm(oe.name))] = oe
            end
        end

        local pass_reason = trim_nonempty(reason) or "factual-pass"
        local new_entries = {}
        local updated = false
        for i = 1, #current_claims.entries do
            local e = current_claims.entries[i]
            if same_name(e.name, canonical_name) then
                updated = true
                if removed then
                    local orig = orig_by_key[needle]
                    new_entries[#new_entries + 1] = copy_deep(orig or e)
                else
                    new_entries[#new_entries + 1] = {
                        name = e.name,
                        claim = "pass",
                        source = "lm_self",
                        at = ts,
                        reason = pass_reason,
                    }
                end
            else
                new_entries[#new_entries + 1] = copy_deep(e)
            end
        end
        if not updated and not removed then
            new_entries[#new_entries + 1] = {
                name = canonical_name,
                claim = "pass",
                source = "lm_self",
                at = ts,
                reason = pass_reason,
            }
        end

        local next_rev = (tonumber(current_claims.revision) or 1) + 1
        local revised_fields = {
            slot_key = current_claims.slot_key,
            batch_id = current_claims.batch_id,
            item_id = current_claims.item_id,
            name = current_claims.name,
            opened_at = current_claims.opened_at,
            closed_at = current_claims.closed_at,
            closed_by = current_claims.closed_by,
            multi_slot = current_claims.multi_slot == true,
            revision = next_rev,
            entries = new_entries,
        }
        state.slot_claims[slot_key] = copy_deep(revised_fields)
        if can_write_outbox(state) then
            ensure_roster_for_decision(state, ts)
            Store.push_event(state, "claims", claims_event_fields(revised_fields, state.slot_guest_claims and state.slot_guest_claims[slot_key] or nil), ts)
        end
    end

    local awards_to_send = recompute_batch(state, ts, false)
    return awards_to_send
end

-- Rule 4: reassign an item whose winner did not reconnect before the raid ended.
-- Replays without the offline winner (no credit change for them).
function Store.reassign_offline_winner(state, slot_key, now)
    if state.chain_by_key[slot_key] then return nil, "chain_excluded" end
    if state.data_invalid then return nil, "invalid_data" end
    if not is_lm_mode(state) then return nil, "not_deciding" end
    local rec = state.night_by_slot[slot_key]
    if not rec then return nil, "award_not_found" end
    if is_terminal_delivery_status(rec.status) then
        return nil, "award_already_delivered"
    end
    if rec.status ~= "give_to" or not rec.winner then
        return nil, "no_winner"
    end
    if is_member_online_now(state, rec.winner) then
        return nil, "winner_is_online"
    end

    rec.offline_ended = rec.offline_ended or {}
    local needle = Rule.lower_trim(rec.winner)
    local exists = false
    for i = 1, #rec.offline_ended do
        if Rule.lower_trim(rec.offline_ended[i]) == needle then
            exists = true
            break
        end
    end
    if not exists then
        rec.offline_ended[#rec.offline_ended + 1] = rec.winner
    end

    local awards_to_send = recompute_batch(state, now or 0, false)
    return awards_to_send
end

-- Rule 4: at raid end, reassign every pending item whose winner is still offline.
function Store.end_raid_reassign_offline(state, now)
    if state.data_invalid then return nil, "invalid_data" end
    if not is_lm_mode(state) then return nil, "not_deciding" end

    local ts = now or 0
    if state.chain_walk then
        if not state.chain_walk.started then Store.chain_roster(state, ts) end
        state.chain_walk.end_requested = true
        Store.chain_check_failures(state, ts)
    end
    local all_awards = {}
    local reassigned = 0
    local max_passes = math.max(1, #state.active_batch * 40)

    for _ = 1, max_passes do
        local ordered = sort_awards_in_saved_order(state.active_batch)
        local target_slot = nil
        for i = 1, #ordered do
            local rec = ordered[i]
            if not state.chain_by_key[rec.slot_key] and not (rec.from_standin and not state.slot_claims[rec.slot_key]) and rec.status == "give_to" and rec.winner and not is_member_online_now(state, rec.winner) then
                target_slot = rec.slot_key
                break
            end
        end
        if not target_slot then break end
        local sent = Store.reassign_offline_winner(state, target_slot, ts)
        if not sent then break end
        reassigned = reassigned + 1
        for i = 1, #sent do
            all_awards[#all_awards + 1] = sent[i]
        end
    end

    return all_awards, reassigned
end

local function consume_recent_slot_echo(state, item_id, item_name, to_name, now)
    local kept = {}
    local matched = false
    for i = 1, #(state.recent_slot_echoes or {}) do
        local entry = state.recent_slot_echoes[i]
        if (now - entry.at) <= Store.GIVEN_DEDUP_SECONDS then
            if not matched and not entry.consumed
                and same_name(entry.to, to_name)
                and Rule.same_item(entry.item_id, entry.name, item_id, item_name)
            then
                entry.consumed = true
                matched = true
            else
                kept[#kept + 1] = entry
            end
        end
    end
    state.recent_slot_echoes = kept
    return matched
end

local function record_slot_echo(state, item_id, item_name, to_name, now)
    state.recent_slot_echoes[#state.recent_slot_echoes + 1] = {
        item_id = item_id,
        name = item_name,
        to = to_name,
        at = now or 0,
        consumed = false,
    }
end

local function record_contradiction(state, rec, slot_key, item_id, item_name, first_to, actual_to, at)
    local ts = at or 0
    for i = 1, #state.contradictions do
        local c = state.contradictions[i]
        if c.slot_key == slot_key and same_name(c.actual, actual_to) and c.at == ts then
            return false, c
        end
    end
    local entry = {
        slot_key = slot_key,
        item_id = item_id or (rec and rec.item_id) or nil,
        name = item_name or (rec and rec.name) or "Unknown item",
        expected = (rec and rec.winner) or first_to,
        first_recipient = first_to,
        actual = actual_to,
        at = ts,
    }
    state.contradictions[#state.contradictions + 1] = entry
    if rec then
        rec.contradictions = rec.contradictions or {}
        rec.contradictions[#rec.contradictions + 1] = entry
    end
    return true, entry
end

local function handle_already_delivered(state, slot_key, given_info, canonical_to, ts, allow_echo)
    local existing_rec = state.night_by_slot[slot_key]
    local first_to = (state.delivered_recipients and state.delivered_recipients[slot_key])
        or (existing_rec and existing_rec.actual_recipient) or nil
    if has_no_claims(existing_rec) or (first_to ~= nil and same_name(first_to, canonical_to)) then
        return { duplicate = true, awards_to_send = {} }
    end
    -- Rules 8, 28, 29, and 24: keep the first booking and record the later conflicting recipient as an event.
    local added = record_contradiction(
        state, existing_rec, slot_key,
        given_info.item_id, given_info.name, first_to, canonical_to, ts
    )
    if not added then
        return { duplicate = true, awards_to_send = {} }
    end
    if allow_echo and given_info.expect_chat_echo then
        record_slot_echo(state, given_info.item_id, given_info.name or (existing_rec and existing_rec.name), canonical_to, ts)
    end
    local ev = nil
    if can_write_outbox(state) then
        ev = Store.push_event(state, "given", {
            item_id = given_info.item_id or (existing_rec and existing_rec.item_id),
            name = given_info.name or (existing_rec and existing_rec.name) or "Unknown item",
            to = canonical_to,
            how = given_info.how or "loot_message",
            slot_key = slot_key,
        }, ts)
    end
    return {
        duplicate = false,
        contradiction = true,
        event = ev,
        matched_award = existing_rec,
        awards_to_send = {},
    }
end

function Store.chain_given(state, info, recipient, now)
    local chain = state.chains_by_item[info.item_id]
    if not chain then return nil end
    local closed_season = closed_season_chain_item(state, info.item_id, info.name)
    local walk = state.chain_walk
    local copy = state.chain_by_key[info.slot_key]
    if not info.slot_key then
        local exact, sole, matches = nil, nil, 0
        for _, pending in ipairs(walk.copies) do
            if pending.item_id == info.item_id and pending.state ~= "delivered" and
                (state.role == "deciding" or (pending.custody and pending.custody_local ~= false)) and
                (pending.state == "awarded" or pending.state == "held" or pending.state == "open" or pending.state == "seen")
            then
                matches = matches + 1
                sole = pending
                if pending.winner and same_name(pending.winner, recipient) then exact = pending end
            end
        end
        copy = exact or (matches == 1 and sole or nil)
    end
    if closed_season and not copy then return nil end
    if state.role ~= "deciding" and info.how ~= "trade" then
        return {duplicate = true, awards_to_send = {}}
    end
    if not info.slot_key and consume_recent_slot_echo(state, info.item_id, info.name, recipient, now) then
        return {duplicate = true, awards_to_send = {}}
    end
    if closed_season and copy then
        copy.winner, copy.winner_member_id, copy.route, copy.awarded_at = nil, nil, nil, nil
    end
    if (state.role ~= "deciding" and (not copy or not copy.custody)) or
        (info.how == "trade" and copy and copy.custody_local == false)
    then
        return {duplicate = true, awards_to_send = {}}
    end
    if copy and copy.custody and same_name(state.self_name, recipient) and not same_name(copy.winner, recipient) then
        return {duplicate = true, awards_to_send = {}}
    end
    if copy and copy.state == "delivered" and copy.recipient == recipient then
        return {duplicate = true, awards_to_send = {}}
    end

    local ev = Store.push_event(state, "given", {
        slot_key = copy and copy.slot_key or nil, item_id = info.item_id, name = info.name or Rule.BOUGH_NAME,
        to = recipient, how = info.how or "loot_message",
    }, now)
    if info.expect_chat_echo then record_slot_echo(state, info.item_id, info.name, recipient, now) end
    local rec, awards
    if copy then
        rec = state.night_by_slot[copy.slot_key]
        if copy.winner and not same_name(copy.winner, recipient) and same_name(state.self_name, recipient) then
            copy.custody, copy.custody_local = true, true
            Store.chain_notice(state, "The loot master has the Bough for " .. copy.winner .. ". Trade it when they return.")
        else
            local ch = Rule.match_character(recipient, state.data.characters)
            local candidate = Store.chain_candidate(state, copy, recipient)
            local member = ch and tostring(ch.member_id) or (candidate and candidate.member_id)
            if member then
                walk.holders[copy.chain_id] = walk.holders[copy.chain_id] or {}
                walk.holders[copy.chain_id][member] = true
            end
            local correct = copy.winner and same_name(copy.winner, recipient)
            copy.custody, copy.custody_local = nil, nil
            copy.state, copy.recipient = copy.winner and "delivered" or "held", recipient
            if walk.active_copy == copy.copy_key then walk.active_copy = nil end
            if rec then
                rec.actual_recipient = recipient
                rec.status = correct and "given" or (rec.closed_season and "no_claims" or "wrong_recipient")
            end
            if correct and copy.route == "fallback" then
                awards = recompute_batch(state, now, false)
            elseif not correct then
                Store.chain_notice(state, "The Bough went to " .. recipient .. ". An officer must check the receipt.")
            end
        end
    else
        Store.chain_notice(state, "Cannot match this Bough receipt to one copy. An officer must resolve it.")
        for _, pending in ipairs(walk.copies) do
            if pending.item_id == info.item_id and pending.state ~= "delivered" then
                pending.state = "held"
                if walk.active_copy == pending.copy_key then walk.active_copy = nil end
                Store.chain_rec(state, pending)
            end
        end
    end
    return {event = ev, matched_award = rec, awards_to_send = awards or {}, duplicate = false}
end

function Store.on_item_given(state, given_info, now)
    if type(given_info) ~= "table" or type(given_info.to) ~= "string" or given_info.to == "" then
        return nil, "invalid_given"
    end
    local ts = now or 0
    if has_valid_data(state) and not Store.has_policy_raid(state, ts) then
        return { duplicate = false, optional_run = true, awards_to_send = {} }
    end
    local chars = state.data and state.data.characters or nil
    local ch = Rule.match_character(given_info.to, chars)
    local canonical_to = ch and ch.name or Rule.strip_realm(given_info.to)

    local chain_result = Store.chain_given(state, given_info, canonical_to, ts)
    if chain_result then return chain_result end

    local req_slot_key = delivery_slot_key(state.night_by_slot, given_info.slot_key, given_info.item_id, given_info.name)
    if req_slot_key and state.night_by_slot[req_slot_key] and state.night_by_slot[req_slot_key].status == "undelivered" then
        req_slot_key = nil
    end
    if req_slot_key and state.delivered_slots[req_slot_key] then
        return handle_already_delivered(state, req_slot_key, given_info, canonical_to, ts, true)
    end

    if not req_slot_key and (given_info.how == "loot_message" or given_info.how == "master_loot") then
        if consume_recent_slot_echo(state, given_info.item_id, given_info.name, canonical_to, ts) then
            return { duplicate = true, awards_to_send = {} }
        end
    end

    local matched = find_matching_award_in_list(
        state.night_awards, state.night_by_slot,
        given_info.item_id, given_info.name, canonical_to, req_slot_key
    )
    local slot_key = req_slot_key or (matched and matched.slot_key or nil)
    if slot_key and state.delivered_slots[slot_key] then
        return handle_already_delivered(state, slot_key, given_info, canonical_to, ts, false)
    end
    if slot_key then
        state.delivered_slots[slot_key] = true
        if not state.delivered_recipients[slot_key] then
            state.delivered_recipients[slot_key] = canonical_to
        end
    end
    if given_info.expect_chat_echo then
        record_slot_echo(state, given_info.item_id, given_info.name or (matched and matched.name), canonical_to, ts)
    end

    local how = given_info.how or "loot_message"
    local ev = nil
    if can_write_outbox(state) then
        ev = Store.push_event(state, "given", {
            item_id = given_info.item_id,
            name = given_info.name or (matched and matched.name) or "Unknown item",
            to = canonical_to,
            how = how,
            slot_key = slot_key,
        }, ts)
    end

    local awards_to_send = {}
    if matched then
        matched.actual_recipient = canonical_to
        if matched.status == "waiting" or matched.status == "collecting" then
            matched.early_recipient = canonical_to
        -- A copy without a winner (closed_season or no_claims) keeps its observed recipient without changing status.
        elseif matched.closed_season ~= true and matched.status ~= "no_claims" then
            if matched.winner and same_name(matched.winner, canonical_to) then
                matched.status = "given"
            else
                matched.status = "wrong_recipient"
            end
            if is_lm_mode(state) and not state.data_invalid and state.confirmed_ledgers then
                awards_to_send = recompute_batch(state, ts, false)
            else
                Store.rebuild_confirmed_state(state)
            end
            if state.selected_slot_key == matched.slot_key then
                local active = Store.active_open_item(state)
                if active then
                    state.selected_slot_key = active.slot_key
                end
            end
        end
    end

    return {
        duplicate = false,
        event = ev,
        matched_award = matched,
        awards_to_send = awards_to_send,
    }
end

-- The copy that an officer note can still name: closed, no winner, no ledger, no earlier note, in a raid of the policy, for the deciding writer.
local function unclaimed_trade_copy(state, slot_key, now)
    if type(state) ~= "table" or type(slot_key) ~= "string" or slot_key == "" then return nil end
    if state.role ~= "deciding" or state.mode ~= "loot_master" then return nil end
    if not same_name(state.authorized_writer, state.self_name) or not Store.has_policy_raid(state, now) then return nil end
    local rec = state.night_by_slot[slot_key]
    if not rec or rec.status ~= "no_claims" or rec.winner ~= nil or rec.ledger ~= nil or rec.reported_to ~= nil then return nil end
    if rec.historical == true or rec.unclaimed == false or rec.closed_season == true then return nil end
    if Store.closed_season_item(state, rec.item_id, rec.name) then return nil end
    return rec
end

-- Include every raid member. Sort by class, then character name.
local function raid_recipients(state)
    local out, seen, classes = {}, {}, {}
    for _, member in ipairs(state.raid_members or {}) do
        local name = member.name
        if type(name) == "string" and name:find("%S") then
            local key = Rule.lower_trim(name)
            if not seen[key] then
                local ch = Rule.match_character(name, state.data.characters or {})
                name = ch and ch.name or name
                seen[key], classes[name] = true, member.class or ""
                out[#out + 1] = name
            end
        end
    end
    table.sort(out, function(a, b)
        if classes[a] ~= classes[b] then return classes[a] < classes[b] end
        return Rule.lower_trim(a) < Rule.lower_trim(b)
    end)
    return out
end

function Store.trade_recipients(state, slot_key, now)
    if not unclaimed_trade_copy(state, slot_key, now) then return {} end
    return raid_recipients(state)
end

-- Officer note for an unclaimed trade (SYNC.md "Record a trade of an unclaimed item"). It never touches delivery, claims, ledgers or status, and it is not broadcast: followers read it from the synced award.
function Store.record_unclaimed_trade(state, slot_key, name, now)
    local rec = unclaimed_trade_copy(state, slot_key, now)
    if not rec or type(name) ~= "string" then return nil end
    local to
    for _, candidate in ipairs(Store.trade_recipients(state, slot_key, now)) do
        if same_name(candidate, name) then to = candidate break end
    end
    if not to then return nil end
    local ev = Store.push_event(state, "given", {
        item_id = rec.item_id,
        name = rec.name,
        to = to,
        how = "manual_unclaimed",
        slot_key = slot_key,
    }, now or 0)
    rec.reported_to = to
    return ev
end

local function is_authorized_sender(state, sender)
    if type(sender) ~= "string" or sender == "" then return false end
    if type(state.authorized_writer) ~= "string" or state.authorized_writer == "" then
        return false
    end
    return same_name(sender, state.authorized_writer)
end

local function status_matches_package(state, msg)
    return not state.chain_walk or (msg.raid_id == state.data.raid.id and msg.snapshot_id == state.chain_walk.snapshot_id)
end

local function same_chain_offer(a, b)
    return a and b and a.copy_key == b.copy_key and a.offer_no == b.offer_no and
        a.code == b.code and a.deadline == b.deadline
end

local function save_chain_offer(state, offer)
    state.chain_remote_offer = offer
    state.db.chain_remote_offer = offer and not offer.whisper_only and same_name(state.self_name, offer.main) and offer or nil
end

local function chain_pass_key(offer)
    return offer.copy_key .. ":" .. offer.code
end

local function close_chain_offer(state, offer, answer)
    if same_name(state.self_name, offer.main) then
        local key = chain_pass_key(offer)
        if answer == "pass" then
            record_chain_pass(state.db, key)
            state.chain_pass_feedback = {raid_id = offer.raid_id, text = "You passed this copy"}
        elseif offer.sent_answer ~= "keep" then
            state.db.chain_passes[key] = nil
            state.chain_pass_feedback = {raid_id = offer.raid_id, text = "Too late, you keep it"}
        end
    end
    save_chain_offer(state, nil)
end

local function expire_chain_offer(state, now)
    local offer = state.chain_remote_offer
    if offer and now >= offer.local_deadline then
        if offer.whisper_only then
            save_chain_offer(state, nil)
        elseif offer.sent_answer ~= "pass" and is_authorized_sender(state, offer.writer) then
            if same_name(state.self_name, offer.main) and offer.sent_answer ~= "keep" then
                state.db.chain_passes[chain_pass_key(offer)] = nil
                state.chain_pass_feedback = {
                    raid_id = offer.raid_id,
                    text = "Time is up. If you did not pass, the Bough is yours.",
                }
            end
            save_chain_offer(state, nil)
        end
    end
    return state.chain_remote_offer
end

Store.CHAIN_PACKET_DELAY_MARGIN = 5

local function chain_time_left(msg, server_now)
    if server_now and msg.server_deadline then return msg.server_deadline - server_now end
    if msg.ls then
        local left = msg.ls - Store.CHAIN_PACKET_DELAY_MARGIN
        if left <= 0 then return msg.ls, true end
        return left
    end
end

function Store.on_chain_status(state, msg, sender, now, server_now)
    if not is_authorized_sender(state, sender) or not status_matches_package(state, msg) or
        not valid_install_id(msg.install_id) or not msg.last_rseq or msg.last_rseq < 0
    then
        return false
    end
    local copies, closed_by_key, phases = {}, {}, {seen = true, walking = true, open = true, kept = true, awarded = true,
        exhausted = true, failed = true, held = true, unclaimed = true, delivered = true}
    for _, row in ipairs(msg.copies) do
        local chain = state.chains_by_id[row.chain_id]
        local raid, source, item = (row.copy_key or ""):match("^(%d+):([A-Za-z0-9_-]+):(%d+):%d+$")
        local bad_fallback = (row.fallback_order ~= nil and row.fallback_closed_attempt == nil)
            or (row.fallback_closed_attempt ~= nil and (row.state ~= "exhausted"
                or row.fallback_closed_attempt ~= row.attempt
                or (row.fallback_order ~= nil and (row.fallback_order < 1 or row.fallback_order > 100000))))
        if tonumber(raid) ~= msg.raid_id or not source or not row.slot_key or not row.attempt or
            not phases[row.state] or copies[row.copy_key] or bad_fallback or
            ((row.state == "awarded" or row.state == "delivered") and
                (not row.winner_member_id or not row.awarded_at or (row.route ~= "chain" and row.route ~= "fallback"))) or
            (state.chain_walk and (not chain or chain.precursor_id ~= tonumber(item)))
        then
            return false
        end
        copies[row.copy_key] = row
        if row.fallback_closed_attempt ~= nil then closed_by_key[row.copy_key] = row end
    end
    if msg.active_copy then
        local active = copies[msg.active_copy]
        if not active or (active.state ~= "open" and active.state ~= "kept" and
            active.state ~= "walking" and active.state ~= "exhausted")
        then
            return false
        end
    end
    local last_offers = {}
    local offer = state.chain_remote_offer
    local matching
    for _, field in ipairs({"loot_open", "offers", "passes", "failures"}) do
        for _, row in ipairs(msg[field]) do
            if not copies[row.copy_key] or not row.member_id then return false end
            if field == "offers" then
                if not Rule.chain_code(row.code) or not row.offer_no or row.offer_no < 1 or not row.attempt or
                    not row.main or not row.deadline or row.deadline <= 0
                then
                    return false
                end
                last_offers[row.copy_key] = row
                if same_chain_offer(offer, row) then matching = row end
            elseif field == "loot_open" and (not row.main or
                (row.group_state ~= "online" and row.group_state ~= "offline" and row.group_state ~= "absent"))
            then
                return false
            elseif field == "failures" and ((row.evidence_kind ~= "left_group" and row.evidence_kind ~= "offline_at_end") or
                not row.roster_ref or not row.roster_ref:match("^[%w_-]+:%d+$") or not row.at or row.at <= 0)
            then
                return false
            end
        end
    end
    for key, row in pairs(copies) do
        if row.state == "open" or row.state == "kept" then
            local last_offer = last_offers[key]
            if key ~= msg.active_copy or not last_offer or last_offer.attempt ~= row.attempt or
                (row.state == "open" and last_offer.answer ~= nil) or
                (row.state == "kept" and last_offer.answer ~= "keep" and last_offer.answer ~= "timeout")
            then
                return false
            end
        end
    end
    for _, row in ipairs(msg.holders) do
        if not row.chain_id or not row.member_id then return false end
    end
    for _, code in ipairs(msg.codes) do if not Rule.chain_code(code) then return false end end
    local seen_claims = {}
    for _, row in ipairs(msg.fallback_claims or {}) do
        if not closed_by_key[row.copy_key] or seen_claims[row.copy_key] or
            not row.opened_at or row.opened_at <= 0 or not row.closed_at or row.closed_at < row.opened_at or
            not row.revision or row.revision < 1 or
            (row.closed_by ~= "timer" and row.closed_by ~= "all_answered" and row.closed_by ~= "manual")
        then
            return false
        end
        seen_claims[row.copy_key] = true
    end
    for _, row in ipairs(msg.fallback_entries or {}) do
        if not seen_claims[row.copy_key] or not row.name or row.name == "" or not row.at or row.at <= 0 or
            (row.claim ~= "main" and row.claim ~= "offspec" and row.claim ~= "pass") or
            (row.source ~= "addon" and row.source ~= "lm_self" and row.source ~= "lm_proxy" and row.source ~= "timeout")
        then
            return false
        end
    end

    local key = Rule.lower_trim(Rule.strip_realm(sender))
    local prior = state.chain_peer_status[key]
    if prior and prior.install_id == msg.install_id and prior.raid_id == msg.raid_id and
        prior.snapshot_id == msg.snapshot_id and prior.last_rseq > msg.last_rseq
    then
        return false
    end
    state.chain_peer_status[key] = msg
    state.chain_remote_status = msg
    if state.chain_pass_feedback and state.chain_pass_feedback.raid_id ~= msg.raid_id then
        state.chain_pass_feedback = nil
    end
    if offer and offer.whisper_only and (offer.raid_id ~= msg.raid_id or (now and now >= offer.local_deadline)) then
        save_chain_offer(state, nil)
        offer = nil
    end
    if offer and same_name(offer.writer, sender) then
        local last = last_offers[offer.copy_key]
        if last and (last.offer_no > offer.offer_no or (last.offer_no == offer.offer_no and last.deadline >= offer.deadline)) and
            (not same_chain_offer(offer, last) or last.answer or msg.active_copy ~= offer.copy_key or
                copies[offer.copy_key].state ~= "open")
        then
            close_chain_offer(state, offer, matching and matching.answer)
        end
    end

    local active = copies[msg.active_copy]
    local last = active and last_offers[active.copy_key]
    if now and active and active.state == "open" and same_name(last.main, state.self_name) then
        local left, whisper_only = chain_time_left(msg, server_now)
        offer = state.chain_remote_offer
        if left and offer and same_name(offer.writer, sender) and same_chain_offer(offer, last) then
            offer.local_deadline = math.min(offer.local_deadline, now + left)
            if whisper_only and not offer.sent_answer then
                offer.whisper_only, offer.ls = true, msg.ls
                save_chain_offer(state, offer)
            end
        elseif left and (whisper_only or (left > 0 and left <= 120)) and
            (not offer or not same_name(offer.writer, sender) or last.deadline >= offer.deadline)
        then
            local recovered = copy_deep(last)
            recovered.writer, recovered.raid_id, recovered.snapshot_id = sender, msg.raid_id, msg.snapshot_id
            recovered.local_deadline, recovered.window_sec = now + math.min(left, 60), 60
            recovered.whisper_only, recovered.ls = whisper_only, msg.ls
            if state.db.chain_passes[chain_pass_key(last)] == "confirmed" then recovered.sent_answer = "pass" end
            state.chain_pass_feedback = nil
            save_chain_offer(state, recovered)
        end
    end
    return true
end

function Store.on_chain_offer(state, msg, sender, now, server_now)
    if not is_authorized_sender(state, sender) or not status_matches_package(state, msg) or not Rule.chain_code(msg.code) then
        return false
    end
    local offer_item = copy_key_item_id(msg.copy_key)
    if state.chain_walk and offer_item and closed_season_chain_item(state, offer_item, nil) then
        return false
    end
    local left, whisper_only = chain_time_left(msg, server_now)
    if not left or left < -5 or left > 120 then return false end
    local key = Rule.lower_trim(Rule.strip_realm(sender))
    local status = state.chain_peer_status[key]
    if status and status.raid_id == msg.raid_id and status.snapshot_id == msg.snapshot_id then
        for _, row in ipairs(status.offers) do
            if row.copy_key == msg.copy_key and (row.offer_no > msg.offer_no or
                (row.offer_no == msg.offer_no and row.deadline > msg.deadline) or
                (same_chain_offer(msg, row) and (row.answer or status.active_copy ~= msg.copy_key)))
            then
                return false
            end
        end
    end
    local previous = state.chain_remote_offer
    if previous and same_name(previous.writer, sender) and
        (same_chain_offer(previous, msg) or previous.deadline > msg.deadline)
    then
        if same_chain_offer(previous, msg) then
            previous.unreported_raids = msg.unreported_raids
            previous.local_deadline = math.min(previous.local_deadline, now + left)
            if whisper_only and not previous.sent_answer then
                previous.whisper_only, previous.ls = true, msg.ls
                save_chain_offer(state, previous)
            end
        end
        return false
    end
    msg.writer = sender
    msg.local_deadline = now + math.min(left, msg.window_sec)
    msg.whisper_only = whisper_only
    if state.chain_walk then
        state.chain_walk.peer_offers[key] = {
            writer = sender, copy_key = msg.copy_key, offer_no = msg.offer_no,
            member_id = msg.member_id, main = msg.main, code = msg.code,
        }
    end
    local offered = same_name(state.self_name, msg.main)
    if not offered and previous and same_name(state.self_name, previous.main) and previous.sent_answer == "pass" then
        return true
    end
    if offered or (state.chain_pass_feedback and state.chain_pass_feedback.raid_id ~= msg.raid_id) then
        state.chain_pass_feedback = nil
    end
    save_chain_offer(state, msg)
    return true, not whisper_only and left > 0 and msg.renewed and offered and
        state.db.chain_passes[chain_pass_key(msg)] == "confirmed"
end

function Store.chain_offer_message(state)
    local offer = Store.chain_active_offer(state)
    if not offer then return nil end
    local msg = copy_deep(offer)
    msg.raid_id, msg.snapshot_id = state.data.raid.id, state.chain_walk.snapshot_id
    msg.window_sec, msg.unreported_raids = 60, state.data.unreported_raids
    return msg
end

local function chain_reply_message(offer, answer)
    return {raid_id = offer.raid_id, snapshot_id = offer.snapshot_id, copy_key = offer.copy_key,
        offer_no = offer.offer_no, code = offer.code, answer = answer}
end

function Store.chain_pending_pass(state, now)
    local offer = expire_chain_offer(state, now)
    if not offer or offer.whisper_only or now >= offer.local_deadline then return nil end
    if state.in_raid and state.role ~= "deciding" and offer.sent_answer == "pass" and
        is_authorized_sender(state, offer.writer) and same_name(state.self_name, offer.main)
    then
        return chain_reply_message(offer, "pass")
    end
end

function Store.chain_member_reply(state, answer, now)
    local offer = state.role == "deciding" and Store.chain_offer_message(state) or expire_chain_offer(state, now)
    if not offer or offer.whisper_only or not same_name(state.self_name, offer.main) or now >= (offer.local_deadline or offer.deadline) or
        (state.role ~= "deciding" and not is_authorized_sender(state, offer.writer)) or offer.sent_answer
    then
        return nil
    end
    local reply = chain_reply_message(offer, answer)
    if state.role == "deciding" then
        if not Store.chain_reply(state, reply, state.self_name, "addon", now) then return nil end
        if answer == "pass" then record_chain_pass(state.db, chain_pass_key(offer)) end
    else
        offer.sent_answer = answer
    end
    return reply
end

function Store.chain_view(state, now)
    local remote = state.chain_remote_offer
    local instant_whisper = state.role ~= "deciding" and remote and remote.whisper_only and remote.ls == 0 and
        now == remote.local_deadline and not remote.sent_answer and same_name(state.self_name, remote.main) and
        is_authorized_sender(state, remote.writer) and remote or nil
    local offer = state.role == "deciding" and Store.chain_offer_message(state) or expire_chain_offer(state, now)
    local status = state.chain_remote_status
    if not status and state.authorized_writer then
        status = state.chain_peer_status[Rule.lower_trim(state.authorized_writer)]
    end
    local text = state.chain_notice_text
    if state.role == "deciding" and state.chain_walk then
        if not Store.chain_active_offer(state) then offer = nil end
    elseif offer and now < offer.local_deadline and is_authorized_sender(state, offer.writer) then
        text = Rule.BOUGH_NAME .. "  Offered to " .. offer.main
    end
    local copies = state.role == "deciding" and state.chain_walk and state.chain_walk.copies or (status and status.copies)
    if copies and #copies > 0 and not state.chain_notice_text then
        local notes, winners, offers = {}, {}, {}
        if state.role ~= "deciding" and status then
            for _, row in ipairs(status.loot_open) do winners[row.member_id] = row.main end
            for _, row in ipairs(status.offers) do offers[row.copy_key] = row end
        end
        for i, copy in ipairs(copies) do
            local active = copy.offers and copy.offers[#copy.offers] or offers[copy.copy_key]
            local winner = copy.winner or winners[copy.winner_member_id]
            local outcome = copy.state == "open" and active and ("Offer to " .. active.main)
                or copy.custody and copy.state == "awarded" and winner and ("Held for " .. winner)
                or copy.state == "awarded" and winner and ("Give to " .. winner)
                or copy.state == "delivered" and ("Given to " .. (copy.recipient or winner or "recipient"))
                or copy.state == "held" and "On hold"
                or copy.state == "seen" and "Waiting"
                or fallback_claims_closed(copy) and "Waiting for earlier item"
                or copy.state == "exhausted" and "Prized claim"
                or copy.state == "unclaimed" and "No claims"
                or "Checking the list"
            notes[i] = string.format("%d. %s", i, outcome)
        end
        text = "Legendary loot  " .. table.concat(notes, " / ")
    end
    if state.role == "deciding" and state.chain_walk then
        local notes = text and {text} or {}
        for _, id in ipairs(state.data.unreported_raids or {}) do
            notes[#notes + 1] = string.format("Raid #%d has no loot report yet.", id)
        end
        for _, report in ipairs(state.data.raid_reports or {}) do
            if report.state == "reported_with_gap" and type(report.raid_id) == "number" then
                notes[#notes + 1] = string.format("Raid #%d reported with a gap.", report.raid_id)
            end
        end
        if #notes > 0 then text = table.concat(notes, " ") end
    end
    if state.role ~= "deciding" then
        if offer and offer.sent_answer == "pass" and is_authorized_sender(state, offer.writer) then
            text = "Pass sent, waiting for the loot master"
        elseif state.chain_pass_feedback then
            text = state.chain_pass_feedback.text
        end
    end
    if offer and (not same_name(offer.main, state.self_name) or offer.sent_answer or
        (state.role ~= "deciding" and not is_authorized_sender(state, offer.writer)))
    then
        return text
    end
    if offer and offer.whisper_only then return nil, nil, offer end
    if offer and now < (offer.local_deadline or offer.deadline) then return text, offer end
    return text, nil, instant_whisper
end

-- A raid member's addon sends the previous wire version (SyncBus.LEGACY_VERSION): it cannot claim, and the loot master enters its claims by proxy.
-- Its presence is not a current addon. An old open from the authorized writer gives the raider one notice (the second result).
function Store.on_remote_legacy(state, msg, sender, now)
    if type(msg) ~= "table" or type(sender) ~= "string" or sender == "" then return false end
    local clean = Rule.strip_realm(sender)
    local key = Rule.lower_trim(clean)
    if key == "" then return false end
    if msg.tag == "O" then
        if not is_authorized_sender(state, sender) or state.legacy_writer_notice_shown then return true, false end
        state.legacy_writer_notice_shown = true
        return true, true
    end
    local chars = state.data and state.data.characters or {}
    local ch = #chars > 0 and Rule.match_character(clean, chars) or nil
    local record = { name = ch and ch.name or clean, version = Rule.is_update_version(msg.addon_version) and msg.addon_version or "", seen_at = now or 0 }
    state.legacy_clients[key] = record
    if ch then state.legacy_clients[Rule.lower_trim(ch.name)] = record end
    return true, false
end

-- Follower/raider receives a recorded writer handoff over TigerQM.
-- Contract (d) & Rule 17: counts only from the current writer to an officer who is online in the raid group.
function Store.on_remote_handoff(state, msg, sender)
    if state.role == "demo" or not state.in_raid then return false end
    if type(msg) ~= "table" or type(msg.to) ~= "string" or msg.to == "" then return false end
    if type(sender) ~= "string" or sender == "" then return false end
    if not same_name(sender, msg.to) then return false end

    local sender_key = Rule.lower_trim(Rule.strip_realm(sender))
    if (state.live or next(state.member_ranks) ~= nil) and (tonumber(state.member_ranks[sender_key]) or 0) < 1 then
        return false
    end

    -- Rule 17: new officer must be online in the raid group.
    if not is_member_online_in_raid(state, sender_key) then return false end

    local handoff_at = tonumber(msg.at) or 0
    local transfer_id = msg.msg_id or msg.transfer_id or (msg.seq ~= nil and ("seq:" .. tostring(msg.seq)) or nil)
    local applied = state.applied_handoffs and state.applied_handoffs[sender_key]
    if applied then
        if handoff_at < applied.last_at then
            return false
        end
        if handoff_at == applied.last_at and (transfer_id == nil or applied.seen_ids[transfer_id]) then
            return false
        end
    end

    local new_writer = Rule.strip_realm(msg.to)
    local msg_from = (type(msg.from) == "string" and msg.from ~= "") and Rule.strip_realm(msg.from) or nil

    -- Enforce "from current writer" whenever an authorized writer is already known.
    if state.authorized_writer ~= nil and not same_name(state.authorized_writer, new_writer) then
        if not msg_from or not same_name(msg_from, state.authorized_writer) then
            return false
        end
    elseif state.authorized_writer == nil and (state.last_known_ml ~= nil or state.last_known_rl ~= nil) then
        local expected_ml = state.last_known_ml
        local expected_rl = state.last_known_rl
        local matches_known = msg_from ~= nil and (
            (expected_ml ~= nil and same_name(msg_from, expected_ml))
            or (expected_rl ~= nil and same_name(msg_from, expected_rl))
        )
        local is_self_known = (expected_ml ~= nil and same_name(new_writer, expected_ml))
            or (expected_rl ~= nil and same_name(new_writer, expected_rl))
        if not matches_known and not is_self_known then
            return false
        end
    end

    local prev_writer = msg_from or state.authorized_writer or state.last_known_ml or state.last_known_rl
    if not Store.chain_version_ok(state, new_writer) or (prev_writer and not Store.chain_version_ok(state, prev_writer, true)) then
        return false
    end
    if state.chain_walk and prev_writer then
        local previous_key = Rule.lower_trim(prev_writer)
        local old = state.chain_peer_status[previous_key]
        local previous = state.addon_presence[previous_key]
        local current = state.addon_presence[sender_key]
        local old_install = old and old.install_id or (previous and previous.install_id)
        local last_rseq = old and old.last_rseq or 0
        if same_name(prev_writer, state.self_name) then old_install, last_rseq = state.db.install_id, state.chain_walk.rseq end
        Store.note_chain_handoff(state.chain_walk, old_install, current and current.install_id, last_rseq)
    end

    if state.chain_walk then state.chain_walk.writer = {to = new_writer, from = prev_writer} end
    state.handoff_writer = new_writer
    state.handoff_from = prev_writer
    state.authorized_writer = new_writer
    state.writer_established = true
    state.active_lm = new_writer
    state.remote_lm = new_writer
    state.can_take_over = false
    state.applied_handoffs = state.applied_handoffs or {}
    if not applied or handoff_at > applied.last_at then
        applied = { last_at = handoff_at, seen_ids = {} }
        state.applied_handoffs[sender_key] = applied
    end
    if transfer_id ~= nil then
        applied.seen_ids[transfer_id] = true
    end
    state.last_handoff = {
        to = new_writer,
        from = prev_writer,
        at = handoff_at,
    }
    if state.role == "deciding" and not same_name(state.self_name or "", new_writer) then
        state.role = "following"
        state.takeover_active = false
    end
    update_mode(state)
    return true
end

-- Raider or stand-in receives O (open claim window) strictly from the authorized writer.
function Store.on_remote_open(state, msg, sender, now)
    if state.mode == "loot_master" or state.role == "demo" then return false, "is_lm" end
    if type(msg) ~= "table" or type(msg.batch_id) ~= "string" or msg.batch_id == "" then
        return false, "invalid_open"
    end
    if type(msg.items) ~= "table" or #msg.items == 0 then
        return false, "empty_open"
    end
    if not is_authorized_sender(state, sender) then
        return false, "unauthorized_sender"
    end

    -- A close that came before the last chunk of this open is the end of this window.
    local opened_at = tonumber(msg.opened_at)
    if opened_at and opened_at <= 0 then opened_at = nil end
    local writer = Rule.lower_trim(Rule.strip_realm(sender))
    local closed_by_writer = state.closed_batches and state.closed_batches[msg.batch_id]
    local closed_at = closed_by_writer and closed_by_writer[writer]
    if closed_at and (not opened_at or opened_at <= closed_at) then
        return false, "closed"
    end

    local ts = now or 0
    local window_sec = tonumber(msg.window_sec) or Store.CLAIM_WINDOW_SECONDS
    -- The loot master's clock ends the window, also when the last chunk came late.
    local ends_at = ts + window_sec
    -- Each PC has its own clock, so a raider clock that runs ahead still gets at least 10 seconds.
    if opened_at then ends_at = math.max(math.min(ends_at, opened_at + window_sec), ts + math.min(10, window_sec)) end
    local all_items = {}
    local prev = state.raider_window
    -- Compare times only when both messages came from the same clock.
    if prev and prev.writer == writer and prev.writer_time
        and (not opened_at or opened_at < prev.writer_time) then
        return false, "older_open"
    end
    local preserve_choices = (prev ~= nil and prev.batch_id == msg.batch_id)
    -- A later chunk of the same Open keeps the window. A new Open of the same batch (the corpse opened again after a
    -- reload) keeps the choices, starts a new window, shows the popup again and sends every claim again.
    local same_open = preserve_choices and prev.writer == writer and opened_at ~= nil and prev.opened_at == opened_at
    local prev_by_slot = {}
    if preserve_choices then
        for i = 1, #(prev.all_items or {}) do
            prev_by_slot[prev.all_items[i].slot_key] = prev.all_items[i]
        end
    end

    for i = 1, #msg.items do
        local it = msg.items[i]
        if type(it) == "table" and type(it.slot_key) == "string" and it.slot_key ~= "" then
            local old = prev_by_slot[it.slot_key]
            all_items[#all_items + 1] = {
                slot_key = it.slot_key,
                item_id = it.item_id,
                name = it.name or "Unknown item",
                quality = tonumber(it.quality) or 4,
                prized = it.prized == true,
                icon = (old and old.icon) or it.icon,
                link = (old and old.link) or it.link,
                item_info = (old and old.item_info) or it.item_info,
                usable = old and old.usable or nil,
            }
        end
    end
    if #all_items == 0 then return false, "empty_open" end

    state.writer_established = true
    state.db.last_results = nil
    state.raider_window = {
        batch_id = msg.batch_id,
        boss = msg.boss or "",
        window_sec = window_sec,
        opened_at = opened_at or ts,
        received_at = same_open and prev.received_at or ts,
        closes_at = same_open and prev.closes_at or ends_at,
        info_deadline = ts + Store.ITEM_INFO_WAIT_SECONDS,
        status = "waiting_info",
        hidden = same_open and prev.hidden or false,
        all_items = all_items,
        visible_items = {},
        choices = preserve_choices and copy_deep(prev.choices) or {},
        unusable_sent = preserve_choices and copy_deep(prev.unusable_sent) or {},
        -- What went out for each claim of this window: { to = writer, choice = choice }. A claim is due again when the writer or the choice differs.
        claims_sent = same_open and copy_deep(prev.claims_sent or {}) or {},
        -- The writer that opened this window. Only this writer has the window to hold a claim.
        writer = writer,
        writer_time = opened_at,
        practice = msg.practice == true,
    }
    return true
end

-- The player who gets this client's claims: the authorized loot writer, never this client itself.
function Store.claim_target(state)
    local writer = state.authorized_writer
    if type(writer) ~= "string" or writer == "" then return nil end
    if same_name(writer, state.self_name) then return nil end
    return Rule.strip_realm(writer)
end

-- Records that this choice of this slot went to the writer of this window. A claim that went to any other player
-- (a new writer before its window opens) is not recorded: the open of that writer sends it again.
function Store.note_claim_sent(state, slot_key, writer, choice, now)
    local rw = state.raider_window
    if rw and type(writer) == "string" and rw.writer == Rule.lower_trim(Rule.strip_realm(writer)) then
        rw.claims_sent = rw.claims_sent or {}
        local prev = rw.claims_sent[slot_key]
        rw.claims_sent[slot_key] = {to = rw.writer, choice = choice, at = now,
            first = prev and prev.choice == choice and prev.first or now}
    end
end

-- True when the current writer has the current choice of this slot. After a handoff the new writer has nothing until its open.
function Store.claim_is_sent(state, slot_key)
    local rw = state.raider_window
    local got = rw and rw.claims_sent and rw.claims_sent[slot_key]
    local target = Store.claim_target(state)
    return got ~= nil and target ~= nil and got.to == rw.writer and got.to == Rule.lower_trim(target) and got.choice == rw.choices[slot_key]
end

-- The current choices of the open window that this writer has not got yet: a new writer (an officer handoff),
-- a choice that was changed after it went out, or a send that the game held back. With all = true, every choice, also one that this writer has.
function Store.on_receipt(state, msg, sender)
    local rw = state.raider_window
    if not rw or not is_authorized_sender(state, sender) or rw.writer ~= Rule.lower_trim(Rule.strip_realm(sender))
        or rw.batch_id ~= msg.batch_id or #msg.choices ~= #rw.all_items then return false end
    for i, item in ipairs(rw.all_items) do
        local sk = item.slot_key
        local code = msg.choices:sub(i, i)
        if not rw.choices[sk] and rw.status ~= "closed" and item.usable ~= false and code ~= "-" then
            rw.choices[sk] = ({m = "main", o = "offspec", p = "pass"})[code]
            rw.resumed = true
        end
        if receipt_codes[rw.choices[sk]] == code then
            Store.note_claim_sent(state, sk, sender, rw.choices[sk])
            rw.claims_sent[sk].received = true
        end
    end
    return true
end

function Store.raider_status(state, now, ctx)
    local rw, sk = state.raider_window, ctx.slot_key
    local choice = rw.choices[sk]
    local sent = Store.claim_is_sent(state, sk) and rw.claims_sent[sk]
    local version = ((state.addon_presence or {})[rw.writer] or {}).version
    local minimum = ctx.receipt_version or (ns and ns.SyncBus and ns.SyncBus.RECEIPT_VERSION) or "0.15.0"
    local expects = version == minimum or Rule.is_newer_version(version, minimum)
    local kind, tip = "choose", "Choose before the timer ends. No answer counts as Pass."
    if choice then
        if state.role == "demo_raider" or rw.practice then kind, tip = "received", "Sample choice only."
        elseif sent and sent.received then kind, tip = "received", "The loot master received your choice."
        elseif sent and not expects then kind, tip = "sent", "Sent."
        elseif rw.status == "closed" and choice ~= "pass" then
            kind = "lost"
            tip = sent and "The loot master did not confirm your choice. Tell the raid lead now."
                or "Your choice did not reach the loot master. Tell the raid lead now."
        elseif sent and now - (sent.first or now) >= 4 then kind, tip = "unconfirmed", "No receipt yet. The addon tries again."
        elseif not sent and ctx.blocked then kind, tip = "blocked", "Messages are blocked. The addon tries again."
        else kind, tip = "sending", "Waiting for the loot master to confirm your choice." end
    end
    if rw.resumed and kind == "received" then tip = "Reloaded. Your choices are kept. Change them until the timer ends." end
    return {kind = kind, tip = tip, phase = rw.status}
end

function Store.claims_for_writer(state, writer, all)
    local rw = state.raider_window
    local out = {}
    if not rw or (rw.status ~= "open" and rw.status ~= "filtered_all") or type(writer) ~= "string" or writer == "" then return out end
    local key = Rule.lower_trim(Rule.strip_realm(writer))
    local sent = rw.claims_sent or {}
    local function due(slot_key, choice)
        local got = sent[slot_key]
        return all == true or not got or got.to ~= key or got.choice ~= choice
    end
    for i = 1, #(rw.visible_items or {}) do
        local slot_key = rw.visible_items[i].slot_key
        local choice = rw.choices[slot_key]
        if choice and due(slot_key, choice) then
            out[#out + 1] = { batch_id = rw.batch_id, slot_key = slot_key, choice = choice, reason = "" }
        end
    end
    -- The automatic Pass of an item that this class cannot use is a claim too. Each writer gets it once, also a new writer and a window that shows no item.
    for i = 1, #(rw.all_items or {}) do
        local item = rw.all_items[i]
        if item.usable == false and rw.unusable_sent[item.slot_key] and due(item.slot_key, "pass") then
            out[#out + 1] = { batch_id = rw.batch_id, slot_key = item.slot_key, choice = "pass", reason = "unusable" }
        end
    end
    return out
end

-- Evaluates class usability for every item in raider_window (waits up to 1.5 s for GetItemInfo).
-- Returns { ready, show_popup, claims_to_send }.
function Store.evaluate_raider_items(state, player_class, item_info_lookup, now)
    local rw = state.raider_window
    if not rw or rw.status == "closed" or rw.status == "filtered_all" then
        return { ready = false, show_popup = false, claims_to_send = {} }
    end
    local ts = now or rw.received_at or 0
    local all_resolved = true

    for i = 1, #rw.all_items do
        local it = rw.all_items[i]
        if it.usable == nil then
            local info = it.item_info
            if info == nil and type(item_info_lookup) == "function" then
                info = item_info_lookup(it.item_id, it.name)
            end
            if type(info) == "table" then
                it.item_info = info
                it.icon = info.icon or it.icon
                it.link = info.link or it.link
                it.usable = Rule.can_class_equip(player_class, info)
            elseif ts >= rw.info_deadline then
                -- Item info did not arrive in 1.5 s: fail open so usable items are never hidden.
                it.usable = true
            else
                all_resolved = false
            end
        end
    end

    if not all_resolved then
        return { ready = false, show_popup = false, claims_to_send = {} }
    end

    local claims_to_send = {}
    local visible = {}
    for i = 1, #rw.all_items do
        local it = rw.all_items[i]
        if it.usable == false then
            if not rw.unusable_sent[it.slot_key] then
                rw.unusable_sent[it.slot_key] = true
                claims_to_send[#claims_to_send + 1] = {
                    batch_id = rw.batch_id,
                    slot_key = it.slot_key,
                    choice = "pass",
                    reason = "unusable",
                }
            end
        else
            visible[#visible + 1] = it
        end
    end

    rw.visible_items = visible
    rw.status = #visible == 0 and "filtered_all" or "open"
    return { ready = true, show_popup = not rw.hidden, claims_to_send = claims_to_send }
end

-- Raider picks or changes their choice for one visible item while the window is open.
function Store.choose_raider_claim(state, slot_key, choice)
    local rw = state.raider_window
    if not rw or rw.status ~= "open" then return nil, "window_closed" end
    if choice ~= "main" and choice ~= "offspec" and choice ~= "pass" then
        return nil, "invalid_choice"
    end
    local found = false
    for i = 1, #rw.visible_items do
        if rw.visible_items[i].slot_key == slot_key then
            found = true
            break
        end
    end
    if not found then return nil, "unknown_slot" end
    rw.choices[slot_key] = choice
    return {
        batch_id = rw.batch_id,
        slot_key = slot_key,
        choice = choice,
        reason = "",
    }
end

-- A spectator sees the same countdown as a raider who can roll.
function Store.raider_rolls_open(rw)
    return rw and (rw.status == "open" or rw.status == "filtered_all")
end

function Store.hide_raider_window(state)
    if Store.raider_rolls_open(state.raider_window) or (state.raider_window and (state.raider_window.status == "closed" or state.raider_window.status == "waiting_info")) then
        state.raider_window.hidden = true
        return true
    end
    return false
end

function Store.save_results(state)
    local rw = state.raider_window
    if not rw or rw.practice or rw.status ~= "closed" then return end
    local rows = {}
    for i, item in ipairs(rw.all_items) do
        rows[i] = {slot_key = item.slot_key, item_id = item.item_id, name = item.name,
            quality = item.quality, result = item.result}
    end
    state.db.last_results = {batch_id = rw.batch_id, boss = rw.boss, closed_at = rw.closed_at, all_items = rows}
end

function Store.results_view(state, now)
    local rw = state.raider_window or state.db.last_results
    if type(rw) ~= "table" or not now or type(rw.closed_at) ~= "number" or now - rw.closed_at >= 600
        or now < rw.closed_at or type(rw.all_items) ~= "table" or rw.practice then return end
    if state.raider_window then return rw.status == "closed" and rw or nil end
    local result = {batch_id = rw.batch_id, boss = rw.boss, closed_at = rw.closed_at, status = "closed",
        choices = {}, claims_sent = {}, visible_items = {}, all_items = {}, hidden = true}
    for i, item in ipairs(rw.all_items) do
        if type(item) ~= "table" or type(item.slot_key) ~= "string" then return end
        local row = copy_deep(item)
        local rec = state.night_by_slot[item.slot_key]
        if rec and rec.batch_id == rw.batch_id and rec.award_emitted then
            row.result = {winner = rec.winner, revision = rec.award_revision or 1, closed_season = rec.closed_season}
        end
        result.all_items[i] = row
    end
    return result
end

function Store.reopen_raider_window(state, now)
    local rw = state.raider_window
    if Store.raider_rolls_open(rw) or (rw and rw.status == "waiting_info") or Store.results_view(state, now) then
        state.raider_window = rw or Store.results_view(state, now)
        state.raider_window.hidden = false
        return true
    end
    return false
end

-- Raider or stand-in receives C (close claim window) strictly from the authorized writer.
function Store.on_remote_close(state, msg, sender, now)
    if type(msg) ~= "table" or type(msg.batch_id) ~= "string" or msg.batch_id == "" then
        return false
    end
    if not is_authorized_sender(state, sender) then
        return false
    end
    local writer = Rule.lower_trim(Rule.strip_realm(sender))
    local msg_closed_at = tonumber(msg.closed_at)
    if msg_closed_at and msg_closed_at <= 0 then msg_closed_at = nil end
    local rw = state.raider_window
    -- Compare close time against the current window's open time only for the same writer.
    if rw and rw.batch_id == msg.batch_id and rw.writer == writer
        and msg_closed_at and rw.writer_time and msg_closed_at < rw.writer_time then
        return false
    end
    if msg_closed_at then
        local closed = state.closed_batches or {}
        local by_writer = closed[msg.batch_id]
        if not by_writer then
            local count = 0
            for _ in pairs(closed) do count = count + 1 end
            if count >= 16 then closed = {} end
            by_writer = {}
            closed[msg.batch_id] = by_writer
        end
        if not by_writer[writer] or msg_closed_at >= by_writer[writer] then
            by_writer[writer] = msg_closed_at
        end
        state.closed_batches = closed
    end
    if not rw or rw.batch_id ~= msg.batch_id then
        return false
    end
    -- Only the writer clock can order its opens. The local clock limits retries and results.
    if rw.status ~= "closed" then
        rw.status, rw.closed_at, rw.hidden = "closed", now or msg_closed_at or 0, false
    end
    return true
end

-- Stand-in follower receives an award decision from the single authorized writer.
function Store.repair_key(slot)
    local key = 0
    for i = 1, #slot do key = (key * 131 + slot:byte(i)) % 16777216 end
    return string.format("%06x", key)
end

function Store.digest_gaps(state, entries)
    local local_by_key, gaps = {}, {}
    for _, rec in ipairs(state.night_awards) do
        if rec.award_emitted then local_by_key[Store.repair_key(rec.slot_key)] = rec end
    end
    for _, entry in ipairs(entries) do
        local rec = local_by_key[entry.key]
        if not rec or (rec.award_revision or 1) < entry.revision or (entry.given and not state.delivered_slots[rec.slot_key]) then
            gaps[#gaps + 1] = entry.key
        end
    end
    return gaps
end

function Store.digest_key(rec)
    if rec.award_emitted and not rec.historical and not rec.no_ledger then
        return Store.repair_key(rec.slot_key)
    end
end

function Store.night_digest(state, requested)
    local entries, replies = {}, {}
    for _, rec in ipairs(sort_awards_in_saved_order(state.night_awards)) do
        local key = Store.digest_key(rec)
        if key then
            local given = state.delivered_slots[rec.slot_key]
            entries[#entries + 1] = key .. "." .. (rec.award_revision or 1) .. (given and ".1" or ".0")
            if requested and requested[key] then
                local award = make_award_event_fields(state, rec)
                award.revision, award.closed_season = rec.award_revision, rec.closed_season
                local to = given and (state.delivered_recipients[rec.slot_key] or rec.actual_recipient)
                replies[#replies + 1] = {award = award, given = to and {slot_key = rec.slot_key,
                    item_id = rec.item_id, name = rec.name, to = to, how = rec.how}}
            end
        end
    end
    return entries, replies
end

function Store.can_repair(state, sender)
    return state.in_raid and state.role == "deciding" and is_in_current_raid(state, sender)
end

function Store.on_remote_award(state, msg, sender)
    if is_lm_mode(state) then return false end
    if type(msg) ~= "table" or type(msg.slot_key) ~= "string" or msg.slot_key == "" then return false end
    if not is_authorized_sender(state, sender) then return false end

    local previous = state.night_by_slot[msg.slot_key]
    if previous and previous.award_revision and msg.revision and msg.revision < previous.award_revision then return true end
    -- A delivered award keeps its data. Only a later revision of the same item and result changes its numbers.
    if previous and (previous.status == "undelivered"
        or (is_terminal_delivery_status(previous.status) and (not same_result(previous, msg)
            or (previous.award_emitted and (tonumber(msg.revision) or 1) <= (previous.award_revision or 1)))))
    then
        return true
    end
    local rw = state.raider_window
    local item
    if rw and type(rw.all_items) == "table" then
        for _, row in ipairs(rw.all_items) do
            if row.slot_key == msg.slot_key then item = row; break end
        end
    end
    if item and (msg.batch_id == nil or msg.batch_id == rw.batch_id) then
        local revision = tonumber(msg.revision) or 1
        -- A new decision has no revision. Only corrections have revision numbers.
        if not item.result or msg.revision == nil or revision > item.result.revision then
            item.result = { revision = revision, ledger = msg.ledger, winner = msg.winner, closed_season = msg.closed_season == true }
        end
    end

    state.remote_lm = Rule.strip_realm(sender)
    state.active_lm = state.remote_lm
    state.writer_established = true
    state.can_take_over = false

    state.seen_slots[msg.slot_key] = true
    local rec = state.night_by_slot[msg.slot_key]
    if not rec then
        local incoming_batch_id = msg.batch_id or batch_id_for_slot(msg.slot_key, msg.boss)
        local same_corpse = (incoming_batch_id ~= nil and state.active_batch_id == incoming_batch_id)
        local has_pending = false
        for i = 1, #state.active_batch do
            if not is_resolved_status(state.active_batch[i].status) then
                has_pending = true
                break
            end
        end
        if not has_pending and not same_corpse then
            state.active_batch = {}
            state.selected_slot_key = nil
        end
        state.active_batch_id = incoming_batch_id or state.active_batch_id
        local remote_ord = (msg.order and msg.order > 0) and msg.order or state.next_order
        rec = {
            slot_key = msg.slot_key,
            batch_id = incoming_batch_id,
            item_id = msg.item_id,
            name = msg.name or "Unknown item",
            quality = item and tonumber(item.quality) or 4,
            prized = (item and item.prized == true) or (msg.ledger == "prized"),
            multi_slot = msg.multi_slot == true,
            boss = msg.boss or "",
            order = remote_ord,
            passes = {},
            claimants = {},
            ui_claimants = {},
            contradictions = {},
            from_standin = Rule.strip_realm(sender),
        }
        state.active_batch[#state.active_batch + 1] = rec
        state.night_awards[#state.night_awards + 1] = rec
        state.night_by_slot[rec.slot_key] = rec
    end

    rec.item_id = msg.item_id or rec.item_id
    rec.name = msg.name or rec.name
    rec.boss = msg.boss or rec.boss
    if msg.order and msg.order > 0 then
        rec.order = msg.order

    end
    rec.multi_slot = (msg.multi_slot == true) or rec.multi_slot
    rec.winner = msg.winner
    if rec.winner ~= nil or rec.historical or (tonumber(msg.revision) or 1) <= 1 then rec.reported_to = nil end
    rec.ledger = msg.ledger
    rec.contested, rec.season_id = msg.contested == true, msg.season_id
    rec.selected_group = msg.selected_group or rec.selected_group
    rec.passes = copy_deep(msg.passes or {})
    rec.claimants = copy_deep(msg.claimants or {})
    -- The writer sent these numbers and this revision. After a handoff this addon is the writer: it corrects the award
    -- from them (SYNC.md, "Corrected award"), with the next revision.
    rec.award_emitted = true
    rec.sent_numbers = award_numbers(rec.winner, rec.ledger, rec.selected_group, rec.claimants)
    rec.award_revision = tonumber(msg.revision) or 1
    if not is_terminal_delivery_status(rec.status) then
        rec.status = rec.winner and "give_to" or "no_claims"
        rec.unclaimed = rec.winner == nil
        mark_closed_season(state, rec, msg.closed_season)
    end
    state.active_boss = rec.boss

    populate_ui_claimants_from_claimants(rec, state.confirmed_ledgers, state)

    if rec.order and rec.order >= state.next_order then
        state.next_order = rec.order + 1
    end
    if not state.selected_slot_key then
        state.selected_slot_key = rec.slot_key
    end
    return true
end

-- Stand-in follower receives a given confirmation from the single authorized writer.
function Store.on_remote_given(state, msg, sender)
    if is_lm_mode(state) then return false end
    if type(msg) ~= "table" or type(msg.to) ~= "string" then return false end
    -- An officer note is no delivery. A follower reads it from the synced award.
    if msg.how == "manual_unclaimed" then return false end
    if not is_authorized_sender(state, sender) then return false end

    local req_slot_key = delivery_slot_key(state.night_by_slot, msg.slot_key, msg.item_id, msg.name)
    -- This client holds another item in that slot. The digest sends the award and the receipt again.
    if not req_slot_key and type(msg.slot_key) == "string" and msg.slot_key ~= "" then return false end
    if req_slot_key and state.delivered_slots[req_slot_key] then
        local existing_rec = state.night_by_slot[req_slot_key]
        local first_to = (state.delivered_recipients and state.delivered_recipients[req_slot_key])
            or (existing_rec and existing_rec.actual_recipient) or nil
        if has_no_claims(existing_rec) or (first_to ~= nil and same_name(first_to, msg.to)) then
            return false
        end
        record_contradiction(state, existing_rec, req_slot_key, msg.item_id, msg.name, first_to, msg.to, msg.at or 0)
        return true
    end

    local matched = find_matching_award_in_list(
        state.night_awards, state.night_by_slot,
        msg.item_id, msg.name, msg.to, msg.slot_key
    )
    if not matched then return false end

    state.delivered_slots[matched.slot_key] = true
    if not state.delivered_recipients[matched.slot_key] then
        state.delivered_recipients[matched.slot_key] = msg.to
    end
    matched.actual_recipient = msg.to
    if matched.closed_season == true or matched.status == "no_claims" then
        return true
    elseif matched.winner and same_name(matched.winner, msg.to) then
        matched.status = "given"
        Store.rebuild_confirmed_state(state)
    else
        matched.status = "wrong_recipient"
        Store.rebuild_confirmed_state(state)
    end
    return true
end

function Store.is_batch_done(state)
    if state.claim_window and state.claim_window.status == "open" then
        return false
    end
    if #state.active_batch == 0 then return true end
    for i = 1, #state.active_batch do
        local st = state.active_batch[i].status
        if st ~= "given" and st ~= "no_claims" and st ~= "confirmed" then
            return false
        end
    end
    return true
end

local function loot_outcome(state, rec, now, options)
    local status, winner = rec.status, rec.winner
    local can_act = state.role == "deciding" or state.role == "demo"
    local action = {kind = "none", enabled = false}
    local item = {record = rec, slot_key = rec.slot_key, item_id = rec.item_id, name = rec.name, prized = rec.prized,
        quality = rec.quality, icon = rec.icon, link = rec.link, action = action, reason = "", hint = "", can_reassign = false}
    local done = status == "given" or status == "confirmed"
    local failed = status == "error" or status == "wrong_recipient"
    item.status_icon = done and "Ready" or status == "waiting" and "Waiting" or failed and "NotReady" or nil
    if rec.historical and winner then
        item.outcome = "Assigned to " .. winner
    elseif status == "give_to" and winner then
        item.outcome = "Give to " .. winner
        if rec.short_reason and rec.short_reason ~= "" then item.reason = "Winner: " .. Ledger.display_reason(rec.short_reason) end
        if can_act then
            local copy = Store.chain_copy(state, rec.slot_key)
            local offline = rec.winner_online == false
            action.kind = copy and (copy.custody or offline) and "custody" or "give"
            action.label = action.kind == "give" and "Give" or copy.custody and "Held" or "Hold item"
            action.enabled = (copy ~= nil or not offline) and Store.chain_give_allowed(state, rec)
            item.can_reassign = not copy and not action.enabled
            if copy and copy.custody then item.hint = "Trade to " .. winner .. " when they return."
            elseif not action.enabled then item.hint = "Wait for the winner to reconnect." end
        end
    elseif status == "chain_pending" then
        item.outcome = Ledger.display_reason(rec.short_reason) or "Legendary list"
    elseif status == "waiting" then
        item.outcome = "Waiting for earlier item."
    elseif rec.closed_season then
        item.outcome, item.reason = "Season closed. An officer must record this item.", Ledger.display_reason(rec.short_reason) or ""
    elseif status == "no_claims" and rec.unclaimed ~= false then
        item.outcome = rec.reported_to and ("Given to " .. rec.reported_to) or "Bank / DE"
        if rec.reported_to then
            item.reason = "No credit or Queue change."
        elseif can_act then
            local names = {}
            if state.role == "demo" then
                names = raid_recipients(state)
            elseif not options.run_mode or options.run_mode == "live" then
                names = Store.trade_recipients(state, rec.slot_key, now)
            end
            if #names > 0 then
                item.action = {kind = "trade", label = "Give to player", enabled = true, names = names}
                item.outcome, item.reason = "Unclaimed", "Bank / DE"
            end
        end
    elseif done then
        item.outcome, item.reason = "Given to " .. (winner or "") .. ".", Ledger.display_reason(rec.short_reason) or ""
    elseif status == "wrong_recipient" then
        item.outcome = "Given to " .. (rec.actual_recipient or "someone else") .. ". Rule picked " .. (winner or "nobody") .. "."
    elseif status == "undelivered" then
        item.outcome = "Not delivered before deadline."
    elseif status == "error" then
        item.outcome = rec.error_message or "Cannot pick a winner."
    else
        item.outcome = "Waiting for a winner."
    end
    item.winner = rec.reported_to or winner
    return item
end

function Store.loot_master_status(model, now, ctx)
    local item = ctx and ctx.item or model.selected
    if model.phase == "collecting" then
        if not model.closes_at then
            return {kind = "blocked", tip = "Messages are blocked. Claims open when the fight ends."}
        end
        local seconds = math.max(0, math.ceil(model.closes_at - now))
        local tip = seconds .. " seconds left."
        if model.waiting_names and #model.waiting_names > 0 then
            tip = tip .. " Waiting for " .. table.concat(model.waiting_names, ", ") .. "."
        end
        return {kind = "collecting", tip = tip}
    end
    return {kind = model.phase, tip = item and item.hint or ""}
end

function Store.loot_master_view(state, now, options)
    options = options or {}
    local model = {phase = "idle", items = {}}
    if state.can_take_over then model.phase = "takeover"; return model end
    local cw = state.claim_window
    if cw and cw.status == "open" and (state.role == "deciding" or state.role == "demo") then
        local summary = Store.claim_window_summary(state, now)
        model.phase, model.boss = "collecting", summary.boss
        model.closes_at, model.window_sec = cw.closes_at, cw.window_sec or Store.CLAIM_WINDOW_SECONDS
        model.expected, model.answered = summary.expected, summary.expected - summary.waiting_for
        if summary.waiting_for <= 5 then model.waiting_names = summary.waiting_names end
        model.items = summary.items
        local target = summary.items[1]
        for _, item in ipairs(model.items) do
            item.need, item.offspec, item.own_choice = item.main_count, item.offspec_count, item.lm_claim
            if item.slot_key == state.selected_slot_key then target = item end
        end
        if target then target.selected, model.selected = true, target end
        model.proxy = {open = options.proxy_open == true and #summary.proxy_candidates > 0, players = summary.proxy_candidates}
        for _, player in ipairs(model.proxy.players) do player.choice = target and player.choices[target.slot_key] end
        return model
    end
    local selected, first_give
    for i, rec in ipairs(sort_awards_in_saved_order(state.active_batch or {})) do
        local item = loot_outcome(state, rec, now, options)
        model.items[i] = item
        item.revision = rec.award_revision
        if rec.late_claim and state.role == "deciding" and rec.status ~= "given" then
            item.late = rec.late_claim.name .. "  " .. (rec.late_claim.choice == "main" and "Need" or "Offspec")
        end
        if rec.status == "waiting" then
            item.action = {kind = "give", label = "Give", enabled = false}
            item.hint = "Give the previous item first."
        elseif rec.status == "given" or rec.status == "confirmed" or rec.reported_to then
            item.action.label = "Given"
        elseif item.action.kind == "give" then
            local reason = first_give and "Give the previous item first." or options.blocked
            if reason then
                item.action.enabled, item.hint = false, reason
                if reason == "Open the loot window first." then item.action.label = "Open loot" end
            end
        end
        if rec.slot_key == state.selected_slot_key then selected = item end
        if rec.status == "give_to" and item.action.enabled and not first_give then first_give = item end
    end
    selected = selected or first_give or model.items[1]
    if not selected then return model end
    local rec = selected.record
    model.phase, model.selected, model.boss = "decided", selected, rec.boss
    selected.selected = true
    if options.hint and options.hint ~= "" and selected.action.kind ~= "custody" then selected.hint = options.hint end
    local details = {open = options.details_open == true, claimants = {}, confirm = options.confirm}
    model.details = details
    details.can_pass = (state.role == "deciding" or state.role == "demo") and not Store.chain_copy(state, rec.slot_key)
        and (rec.status == "give_to" or rec.status == "no_claims")
    if rec.status ~= "waiting" then
        for i, c in ipairs(rec.ui_claimants or {}) do
            local factual = Store.has_factual_pass(rec, c.name)
            local meta, turn
            if c.excluded then meta = Ledger.display_reason(c.reason) or "Not eligible for loot."
            elseif c.passed then meta = factual and "Passed by loot master" or "Passed on this item"
            elseif c.included or c.is_winner then meta, turn = c.credit_text or "0", c.turn or "-"
            else meta = Ledger.display_reason(c.reason) or c.group or "outside" end
            details.claimants[i] = {name = c.name, meta = meta, turn = turn, online = c.online, passed = c.passed, source = c,
                can_pass = details.can_pass and not c.excluded and (not c.passed or factual)}
        end
    end
    return model
end

if type(ns) == "table" then ns.Store = Store end
return Store
