-- Main controller wiring Rule, Store, SyncBus, Demo, ClientAdapter, and UI.
local addon_name, ns = ...
local Rule = assert(ns.Rule)
local Store = assert(ns.Store)
local Crafts = assert(ns.Crafts)
local Talents = assert(ns.Talents)
local Gear = assert(ns.Gear)
local SyncBus = assert(ns.SyncBus)
local Demo = assert(ns.Demo)
local Client = assert(ns.ClientAdapter)
local UI = assert(ns.UI)
local Strategy = assert(ns.Strategy)
local Calendar = assert(ns.Calendar)
local Ledger = assert(ns.Ledger)
local RaidTools = assert(ns.RaidTools)

local Main = {}
local type, pairs, ipairs, tostring, math_max = type, pairs, ipairs, tostring, math.max

local DELIVERY_CONFIRM_SECONDS = 15
local PRACTICE_DELIVERY_SECONDS = 300
local MAX_PRACTICE_ITEMS = 256
local LOOT_ERROR_KEYS = {
    "ERR_LOOT_TOO_FAR", "ERR_OUT_OF_RANGE", "ERR_LOOT_MASTER_INV_FULL",
    "ERR_LOOT_MASTER_UNIQUE_ITEM", "ERR_LOOT_MASTER_OTHER", "ERR_LOOT_DIDNT_KILL", "ERR_LOOT_NOTSTANDING",
}
local PROFESSION_EVENTS = {
    TRADE_SKILL_SHOW = {"trade", "show"},
    TRADE_SKILL_UPDATE = {"trade", "update"},
    TRADE_SKILL_CLOSE = {"trade", "close"},
    TRADE_SKILL_DATA_SOURCE_CHANGED = {"modern", "show"},
    TRADE_SKILL_LIST_UPDATE = {"modern", "update"},
    CRAFT_SHOW = {"craft", "show"},
    CRAFT_UPDATE = {"craft", "update"},
    CRAFT_CLOSE = {"craft", "close"},
}

local LIVE_LOOT_BUSY = "Finish the current loot first."

function Main.update_notice_text(newer, current)
    local action = "Run the installer from |cfff2a44etigerteam.gg/addon|r again. The officer uploader updates the addon automatically."
    if type(newer) ~= "string" then return "A Tiger Team addon update is available. " .. action end
    return "Tiger Team addon " .. newer .. " is available. You have " .. tostring(current) .. ". " .. action
end

Main.OLD_WRITER_NOTICE_TEXT = "The loot master runs an old Tiger Team addon, so you cannot claim in the addon. Ask the loot master to update with the officer uploader (tigerteam.gg/officers/addon), or to enter your claim for you."

-- The guild hello goes out this many seconds after the first PLAYER_ENTERING_WORLD.
Main.VERSION_HELLO_DELAY = 10
-- A hello that failed to send is tried again after this many seconds, for at most this many tries in all.
Main.VERSION_HELLO_RETRY = 30
-- A loot choice that the game held back is tried again after this many seconds, until its window closes.
Main.CLAIM_RETRY_SECONDS = 3
Main.VERSION_HELLO_MAX_TRIES = 3
-- Guild data can come late. With no guild at the first try, the addon looks again every few seconds,
-- until this many seconds after the first PLAYER_ENTERING_WORLD, and then stops.
Main.VERSION_HELLO_GUILD_POLL = 5
Main.VERSION_HELLO_GUILD_WAIT = 120
-- A raid pick for a strategy that is not on the PC yet waits this many seconds for a reload.
Main.STRATEGY_PENDING_TTL = 12 * 60 * 60
Main.RESET_CONFIRM_SECONDS = 30

function Main.install(api, name)
    local update_version = Client.UPDATE_VERSION
    local app = {
        last_error = "none",
        state = nil,
        live_state = nil,
        run_mode = "live",
        practice_loot = false,
        demo_active = false,
        demo_kind = nil,
        demo_schedule = nil,
        demo_opened_at = nil,
        demo_batch_id = nil,
        reset_confirm = nil,
        view = nil,
        claim_view = nil,
        claim_retry = nil,
        update_popup = nil,
        news_popup = nil,
        news_due = nil,
        flight_news_banner = nil,
        flight_timer_bar = nil,
        flight_news_reader = nil,
        flight_prompted = false,
        flight_seq = 0,
        taxi_map = nil,
        pending_flight = nil,
        active_flight = nil,
        minimap = nil,
        receiver = SyncBus.new_receiver(),
        -- Version data of this game session. /qm reset and the demo never touch it.
        version_session = Store.new_version_session(Client.ADDON_VERSION),
        msg_counter = 0,
        loot_open = false,
        craft_clock = Client.monotonic(api) or 0,
        craft_roster_due = 0,
        craft_relay_due = 0,
        craft_throttled_until = 0,
        orders_gossip = ns.WorkOrders and ns.WorkOrders.gossip_new() or nil,
        loot_open_seq = 0,
        loot_method = nil,
        last_roster_info = nil,
        action_hint = "",
        trade = nil,
        last_closed_trade = nil,
        pending_ml = {},
        practice_items = {},
        raid_presence = {},
    }

    local function next_msg_id(prefix)
        app.msg_counter = app.msg_counter + 1
        local base = (app.live_state and app.live_state.db.install_id or "qm"):sub(1, 6)
        return base .. ":" .. (prefix or "m") .. tostring(app.msg_counter)
    end

    local sync_active
    local start_addon
    local persist_active_flight

    local function sync_saved_db()
        if app.run_mode == "live" and app.live_state then
            if not Client.is_active(api) then app.live_state.db.guild_sync = nil end
            api.TigerQuartermasterDB = app.live_state.db
        end
    end
    app.sync_saved_db = sync_saved_db

    -- Error reports keep evidence, not text: a kind, a site, a trigger, source lines and a few general facts.
    -- The saved details hold fixed words and numbers only (Store.record_diagnostic).
    app.trail = {}

    -- Game events that change the situation. The last 8 are kept in memory, with their time, for a report.
    local TRANSITIONS = {
        PLAYER_ENTERING_WORLD = true, ZONE_CHANGED_NEW_AREA = true, PLAYER_REGEN_DISABLED = true, PLAYER_REGEN_ENABLED = true,
        GROUP_ROSTER_UPDATE = true, PARTY_LOOT_METHOD_CHANGED = true, LOOT_OPENED = true, LOOT_CLOSED = true,
        TRADE_SHOW = true, TRADE_CLOSED = true, TRADE_SKILL_SHOW = true, TRADE_SKILL_CLOSE = true, CRAFT_SHOW = true,
        CRAFT_CLOSE = true, ENCOUNTER_START = true, ENCOUNTER_END = true,
    }

    local function note_transition(event)
        if not sync_active(false) then return end
        local db = app.live_state and app.live_state.db
        if app.run_mode ~= "live" or not db or db.diagnostics_disabled == true then return end
        local trail, at = app.trail, Client.now(api)
        local last = trail[#trail]
        if last and last.event == event then
            last.at = at
            return
        end
        local row = #trail >= 8 and table.remove(trail, 1) or {}
        row.event, row.at = event, at
        trail[#trail + 1] = row
    end

    -- The family of an action or a command word, for the trigger of a report.
    local FAMILIES = {
        {"claim", "claims"}, {"craft", "crafts"}, {"profession", "crafts"}, {"recipe", "crafts"}, {"calendar", "calendar"},
        {"away", "calendar"}, {"order", "orders"}, {"strat", "strategy"}, {"boss", "strategy"}, {"trade", "trade"},
        {"sync", "sync"}, {"version", "sync"}, {"setting", "settings"}, {"module", "settings"}, {"diag", "settings"},
        {"news", "settings"}, {"update", "settings"}, {"minimap", "settings"}, {"loot", "loot"}, {"item", "loot"},
        {"award", "loot"}, {"give", "loot"}, {"batch", "loot"}, {"raid", "raid"}, {"pull", "raid"}, {"break", "raid"},
        {"timer", "raid"}, {"check", "raid"}, {"totem", "raid"}, {"group", "raid"}, {"recap", "raid"},
        {"cooldown", "raid"},
    }
    local function family_of(kind)
        if type(kind) ~= "string" then return "other" end
        for i = 1, #FAMILIES do
            if kind:find(FAMILIES[i][1], 1, true) then return FAMILIES[i][2] end
        end
        return "other"
    end

    local LOOT_METHODS = {freeforall = true, roundrobin = true, master = true, group = true, needbeforegreed = true, personalloot = true}
    local INSTANCES = {none = true, party = true, raid = true, pvp = true, arena = true, scenario = true}

    -- Facts of this client that do not change in a session. Read at the first failure only.
    local function client_facts()
        local facts = app.diag_facts
        if facts then return facts end
        facts = {}
        if type(api.GetBuildInfo) == "function" then
            local ok, _, build, _, interface = pcall(api.GetBuildInfo)
            if ok then facts.build, facts.interface = tonumber(build), tonumber(interface) end
        end
        local caps = Client.capabilities(api)
        facts.secretApi = type(api.issecretvalue) == "function"
        facts.modernAuras = type(api.C_UnitAuras) == "table" and type(api.C_UnitAuras.GetAuraDataByIndex) == "function"
        facts.partyLoot = type(api.C_PartyInfo) == "table" and type(api.C_PartyInfo.GetLootMethod) == "function"
        facts.modernCraft = caps.craft_modern == true
        app.diag_facts = facts
        return facts
    end

    local function open_panel()
        local v = app.view
        if not v or not v:is_shown() then return "closed" end
        if v.crafts_open then return "crafts" end
        if v.orders_open or v.order_create then return "orders" end
        if v.calendar_open then return "calendar" end
        if v.settings_open then return "settings" end
        if v.strategy_open then return "strategy" end
        if v.checks_open or v.recap_open or v.groups_open or v.overview_open then return "raid" end
        if v.guide_open or v.records_open or v.standings_open or v.history_open then return "other" end
        return "loot"
    end

    -- Skip the full snapshot when the same callback keeps failing in the same conditions.
    local function failure_evidence(category, trigger, site, stack, previous)
        local facts = client_facts()
        local combat = Client.combat_state(api)
        local encounter = app.raid_tools and app.raid_tools.encounter == true
        if previous and previous.site == site and previous.category == category and previous.trigger == trigger
            and previous.build == facts.build and previous.interface == facts.interface
            and previous.combat == combat and previous.encounter == encounter
            and table.concat(previous.stack or {}, "|") == table.concat(stack or {}, "|") then return nil end
        local now = Client.now(api)
        local state = app.live_state
        local detail = {
            schema = 2, category = category, site = site, trigger = trigger,
            build = facts.build, interface = facts.interface, secretApi = facts.secretApi, modernAuras = facts.modernAuras,
            partyLoot = facts.partyLoot, modernCraft = facts.modernCraft,
            combat = combat, encounter = encounter,
            lootOpen = app.loot_open == true,
            synced = state ~= nil and state.sync_status == "synced",
            lootMethod = app.loot_method and (LOOT_METHODS[app.loot_method] and app.loot_method or "unknown") or nil,
            panel = open_panel(),
        }
        if type(api.C_ChatInfo) == "table" and type(api.C_ChatInfo.InChatMessagingLockdown) == "function" then
            detail.chatLocked = Client.chat_lockdown(api)
        end
        local size = Client.party_size(api)
        local raid = app.last_roster_info and app.last_roster_info.in_raid
        detail.group = raid and "raid" or Client.in_group(api) and "party" or "solo"
        detail.size = (detail.group == "solo" or size <= 1) and 1 or size <= 5 and 5 or size <= 10 and 10 or size <= 25 and 25 or 40
        detail.role = (state and UI.is_officer_mode(state)) and "officer" or (state and state.role == "following") and "raider" or "idle"
        if type(api.IsInInstance) == "function" then
            local ok, _, kind = pcall(api.IsInInstance)
            if ok then detail.instance = INSTANCES[kind] and kind or "unknown" end
        end
        local trail = {}
        for i = 1, #app.trail do
            local row = app.trail[i]
            local ago = now - row.at
            if ago >= 0 and ago <= 3600 then trail[#trail + 1] = {event = row.event, ago = ago} end
        end
        detail.trail = trail
        detail.stack = stack
        if app.qa_sharing and Client.qa_running() then detail.qa = Client.qa_snapshot(api) end
        return detail
    end

    local function save_failure(code, context, err, info)
        info = info or {}
        local stack = Client.take_stack(err)
        local marked = Client.take_site()
        local ok, file, line = pcall(Client.error_location, err)
        local place = ok and file and (file .. ":" .. line) or nil
        local trigger = info.trigger or context:match("^[^@]*")
        place = place or info.setup_location
        if place then context = context .. "@" .. place end
        local category = info.category or Client.error_category(err)
        if trigger == "startup" and not app.live_state then app.startup_category = category end
        app.last_error, app.error_context = code, context
        if app.state then app.state.last_error = code end
        if app.run_mode ~= "live" then return end
        -- Startup can fail before Store.init returns. Never replace an existing save on failure.
        local db = app.live_state and app.live_state.db or api.TigerQuartermasterDB
        if type(db) == "table" and db.schema == Store.DB_SCHEMA then
            local site = info.site or marked or (trigger == "startup" and "startup") or "other"
            if place and not (stack and stack[1] == place) then
                stack = stack or {}
                table.insert(stack, 1, place)
                stack[7] = nil
            end
            pcall(Store.record_diagnostic, db, Client.ADDON_VERSION, "addon_action_failed", context, function(previous, counts)
                if app.qa_sharing and (not counts or app.qa_sharing.prior[counts]) then previous = nil end
                return failure_evidence(category, trigger, site, stack, previous)
            end, Client.now(api))
            sync_saved_db()
        end
    end

    -- A game callback during capture must not start another report.
    local recording = false
    local function record_failure(...)
        if recording or not sync_active(false) then return end
        recording = true
        pcall(save_failure, ...)
        recording = false
    end

    -- A failure with a saved reason. The chat line stays out of combat.
    local function report(code, context, err, info)
        if not sync_active(false) then return end
        record_failure(code, context or "ui_setup", err, info)
        if not Client.in_combat(api) then Client.message(api, code .. ". Run /qm diag.") end
    end

    -- A window that did not build. err is a game error message or a setup code.
    local function report_setup(site, err)
        report("addon_action_failed", "ui_setup", err, {site = Store.diagnostic_site(site), setup_location = Client.setup_location()})
    end

    -- A failure of a retry that runs again each tick: one report in a session only, no chat.
    local function report_once(site, context, err)
        app.reported_sites = app.reported_sites or {}
        if app.reported_sites[site] then return end
        app.reported_sites[site] = true
        record_failure("addon_action_failed", context, err, {site = Store.diagnostic_site(site), setup_location = Client.setup_location()})
    end

    local function background_failure(where, err, trigger)
        record_failure(where, where, err, {trigger = trigger})
    end
    Client.script_error = background_failure

    sync_active = function(allow_start)
        if not Client.is_active(api) then
            if Client.restore_popup_enters then Client.restore_popup_enters() end
            if app.raid_tools and app.raid_tools.exit_edit_mode then app.raid_tools:exit_edit_mode() end
            local live_db = app.live_state and app.live_state.db
            if type(live_db) == "table" and live_db.guild_sync ~= nil then live_db.guild_sync = nil end
            local saved_db = type(api) == "table" and api.TigerQuartermasterDB
            if type(saved_db) == "table" and saved_db.guild_sync ~= nil then saved_db.guild_sync = nil end
            if app.active then
                app.active = false
                app.raid_roster_dirty = app.started
                if app.bound_events then Client.sync_watched_events(app.bound_events, false) end
                if app.crafts then
                    Crafts.pause(app.crafts)
                    Crafts.set_roster(app.crafts, nil)
                    app.crafts.staged = nil
                    app.crafts.in_guild = false
                end
                app.craft_roster_stamp = nil
                app.craft_roster_dirty = false
                app.craft_roster_due = 0
                app.craft_roster_read_at = nil
                app.craft_roster_echo_until = nil
                app.craft_roster_reason = nil
                app.talents_due = true
                app.orders_send_due = nil
                app.calendar_reload_pending, app.orders_reload_pending = nil, nil
                app._send_state_ready = false
                if app.send_button then Client.method(app.send_button.button, "Hide") end
                if app.hidden_claim_cue then Client.method(app.hidden_claim_cue.button, "Hide") end
                app.claim_retry_at = nil
                app.claim_redraw = false
                app.trail = {}
                if app.qa_sharing or Client.qa_running() then
                    app.qa_sharing = nil
                    Client.qa_reset()
                end
            end
            return false, false
        end
        if not app.active then
            app.active = true
            if app.bound_events then Client.sync_watched_events(app.bound_events, true) end
        end
        if allow_start ~= false and app.ready_seen and not app.started then
            app.started = true
            start_addon()
            if not app.active then return false, true end
            if app.world_entered_at then
                local entered_at = app.world_entered_at
                app.world_entered_at = nil
                if not app.news_due then app.news_due = Client.now(api) + 3 end
                local session = app.version_session
                if update_version and not session.hello_first_at then
                    session.hello_first_at = entered_at
                    session.hello_next_at = entered_at + Main.VERSION_HELLO_DELAY
                end
            end
            return true, true
        end
        return true, false
    end

    Client.active = function(target_api)
        if target_api ~= nil and target_api ~= api then return Client.is_active(target_api) end
        return (sync_active(false))
    end

    local restore_host_after_sub

    local function set_session(mode, state)
        if app.loot_master then app.loot_master:hide() end
        app.lm_hidden = nil
        if app.cooldown_picker then Client.method(app.cooldown_picker, "Hide") end
        if app.crafts then
            Crafts.pause(app.crafts)
            app.crafts.staged = nil
            app.craft_roster_due = 0
        end
        if app.view then
            app.view.crafts_open = false
        end
        local was_demo = app.demo_active
        if mode ~= "live" and app.qa_sharing then
            app.qa_sharing = nil
            Client.qa_reset()
        end
        if mode ~= "live" and app.guild_ops then
            app.guild_ops.pending, app.guild_ops.notices, app.guild_ops.summon = {}, {}, nil
            app.guild_ops:side(true, false)
            app.guild_ops:side(false, false)
        end
        if mode ~= "live" then
            if app.stop_flight_poll then app.stop_flight_poll() end
            app.pending_flight = nil
            if app.active_flight then
                app.active_flight.check_failed = true
                app.active_flight.demo_interrupted = true
            end
            if app.flight_timer_bar and app.flight_timer_bar:is_shown() then
                app.flight_timer_bar:hide()
            end
            if app.flight_news_banner and app.flight_news_banner:is_shown() then
                app.flight_news_banner:hide()
                app.flight_prompted = false
            end
            if app.flight_news_reader and app.flight_news_reader:is_shown() then
                app.flight_news_reader:hide()
            end
        end
        app.run_mode = mode
        app.state = state
        app.demo_kind = mode == "demo_lm" and "lm" or mode == "demo_raider" and "raider" or nil
        app.demo_active = app.demo_kind ~= nil
        if app.raid_tools and (was_demo or app.demo_active) then
            if app.raid_tools.menu then app.raid_tools.menu:hide() end
            app.raid_tools.totems:pause_share(app.demo_active)
        end
        if was_demo and app.raid_tools then
            app.raid_tools:restore_movers()
            app.raid_tools:reset_demo()
        end
        if app.view and mode ~= "live" then
            local had_sub = app.view.sub ~= nil
            local was_live_only = app.view.passport_open or app.view.directory_open
            app.view.passport_open, app.view.directory_open, app.view.sub = false, false, nil
            if app.view.sub_panel then Client.method(app.view.sub_panel, "Hide") end
            if had_sub and not was_live_only and restore_host_after_sub then
                restore_host_after_sub(app.view)
            end
        end
        app.action_hint = ""
    end

    local function rehearsal_active()
        return app.run_mode == "live_test" or app.run_mode == "practice_loot"
    end

    local function offline_demo_active()
        return app.run_mode == "demo_lm" or app.run_mode == "demo_raider"
    end

    local function settings_db()
        local state = offline_demo_active() and app.state or app.live_state
        return state and state.db
    end

    local function module_enabled(name)
        local db = settings_db()
        return db and Store.module_enabled(db, name)
    end

    local function cooldown_prefs()
        return settings_db().ui
    end

    -- Live edits in the saved data: one per night and boss, for 18 hours. A /reload loads them again.
    local LIVE_EDIT_SECONDS = 18 * 3600
    local LIVE_EDIT_MAX = 20

    local function keep_live_edit(source)
        local db = app.live_state and app.live_state.db
        if not db or type(source) ~= "table" then return end
        if type(db.live_edits) ~= "table" then db.live_edits = {} end
        local now = Client.now(api)
        local count = 0
        for slot, kept in pairs(db.live_edits) do
            if type(kept) ~= "table" or type(kept.at) ~= "number" or now - kept.at > LIVE_EDIT_SECONDS then
                db.live_edits[slot] = nil
            else
                count = count + 1
            end
        end
        local slot = tostring(source.night) .. "\t" .. tostring(source.boss_key)
        if not db.live_edits[slot] and count >= LIVE_EDIT_MAX then return end
        db.live_edits[slot] = {night = source.night, boss_key = source.boss_key, base_id = source.base_id,
            text = source.text, editor = source.editor, at = now}
        sync_saved_db()
    end

    local function keep_live_loot()
        local state = app.live_state
        if not state or app.state ~= state then return end
        state.db.live_loot = Ledger.keep(state.db.live_loot, state.night_awards, Client.now(api))
    end

    -- Loads the strategy data. A build that throws is reported with the place of its caller.
    local function load_strategies(raw, context)
        local _, err = Strategy.load(raw, Client.catch)
        if err then record_failure("addon_action_failed", context, err, {site = "strategy_load"}) end
    end

    local function restore_live_edits()
        local db = app.live_state and app.live_state.db
        if not db or type(db.live_edits) ~= "table" then return end
        local now = Client.now(api)
        for slot, kept in pairs(db.live_edits) do
            local item = type(kept) == "table" and type(kept.at) == "number" and now - kept.at <= LIVE_EDIT_SECONDS
                and Strategy.rebuild_edit(kept)
            if item then Strategy.set_edit(item) else db.live_edits[slot] = nil end
        end
    end

    local ACTIONABLE_LOOT_STATUS = {
        collecting = true,
        deciding = true,
        waiting = true,
        give_to = true,
    }

    local function live_loot_busy(now, background_sync)
        local live = app.live_state
        if not live then return false end
        if live.claim_window and live.claim_window.status == "open" then return true end
        local rw = live.raider_window
        -- A spectator has no choices to send. Crafts and Orders can still sync.
        if rw and (rw.status == "waiting_info" or rw.status == "open"
            or (rw.status == "filtered_all" and not background_sync)) then return true end
        for _, rec in ipairs(live.active_batch or {}) do
            if ACTIONABLE_LOOT_STATUS[rec.status] or rec.status == "chain_pending" then
                return true
            end
        end
        for _, pending in pairs(app.pending_ml) do
            if pending.state == live and now - pending.at <= DELIVERY_CONFIRM_SECONDS then
                return true
            end
        end
        return false
    end

    local function refuse_if_live_loot_busy()
        if not live_loot_busy(Client.now(api)) then return false end
        Client.message(api, LIVE_LOOT_BUSY)
        return true
    end

    local function is_active_writer(info)
        if not info.in_raid then return false end
        local live = app.live_state
        local writer = Rule.lower_trim(live.handoff_writer)
        local master_looter = Rule.lower_trim(info.master_looter)
        local self_key = Rule.lower_trim(info.self_name)
        if info.member_online[writer]
            and (not info.master_looter_online or master_looter == writer
                or master_looter == Rule.lower_trim(live.handoff_from))
        then
            return writer == self_key
        end
        return info.self_is_lm or (not info.master_looter_online and live.takeover_active
            and info.member_online[self_key] == true)
    end

    app.is_active_writer = is_active_writer

    local function current_crafts()
        if app.run_mode ~= "live" or not app.live_state then return nil end
        local key, player, realm = Client.craft_player(api)
        if not key then
            app.crafts = nil
            app.craft_roster_stamp = nil
            app.craft_roster_dirty = false
            app.live_state.db.guild_sync = nil
            return nil
        end
        if not app.crafts or app.crafts.key ~= key then
            if app.crafts then
                app.live_state.db.guild_sync = nil
                app.craft_roster_stamp = nil
                app.craft_roster_dirty = false
            end
            app.crafts = Crafts.new_session(app.live_state.db.crafts, player, realm, app.craft_clock, Client.now(api))
            app.craft_roster_due = 0
            app.talents_due = true
        end
        return app.crafts
    end

    local function ensure_state()
        if not sync_active(false) then return false end
        if app.state then return true end
        local now_ts = Client.now(api)
        local first_install = api.TigerQuartermasterDB == nil
            or (type(api.TigerQuartermasterDB) == "table" and next(api.TigerQuartermasterDB) == nil)
        local st, err = Store.init(api.TigerQuartermasterDB, api.TigerQuartermasterData, {
            now = now_ts,
            seed_time = now_ts,
            install_clock = Client.monotonic(api),
            addon_version = Client.ADDON_VERSION,
            live = true,
        })
        if not st then
            report(err or "init_failed", "startup", err, {site = "startup"})
            return false
        end
        api.TigerQuartermasterData = nil
        app.live_state = st
        app.state = st
        st.db.live_loot = Ledger.keep(st.db.live_loot, st.night_awards, now_ts)
        st.raider_window = Store.results_view(st, now_ts)
        if first_install then st.db.whats_new_seen = UI.WHATS_NEW.version end
        -- The startup timer is registered before the game loads the saved opt-out.
        if app.last_error == "startup" and app.error_context then
            record_failure("startup", app.error_context, nil, {category = app.startup_category})
            app.startup_category = nil
        else
            app.last_error, app.error_context = "none", nil
        end
        app.talents_due = true
        current_crafts()
        sync_saved_db()
        return true
    end

    -- Read the class and talent points of this confirmed guild character only. Never in combat.
    local TALENT_EVENTS = {
        PLAYER_TALENT_UPDATE = true,
        ACTIVE_TALENT_GROUP_CHANGED = true,
        CHARACTER_POINTS_CHANGED = true,
    }

    local function confirmed_live_roster(session)
        return session ~= nil
            and Store.is_confirmed_guild_roster(session.roster, session.key)
            and Client.guild_name(api) == Store.GUILD_SYNC_GUILD
    end

    -- The confirmed guild character that a saved scan can be for, or nil. No other character gets a saved row.
    local function scan_character(session, verified)
        local crafts = session or current_crafts()
        if not crafts or not Store.is_confirmed_guild_roster(crafts.roster, crafts.key) then return nil end
        if verified or Client.guild_name(api) == Store.GUILD_SYNC_GUILD then return crafts end
        app.live_state.db.guild_sync = nil
        return nil
    end

    -- The upload filter of the Tiger app must name the character of a new saved row.
    local function keep_scan_member(crafts)
        local db = app.live_state.db
        local sync = db.guild_sync
        if type(sync) ~= "table" or type(sync.members) ~= "table" or not sync.members[crafts.key] then
            Store.sync_guild_membership(db, crafts.roster, crafts.key)
        end
    end

    local function scan_talents(session, verified)
        if app.run_mode ~= "live" or not ensure_state() then return end
        local crafts = scan_character(session, verified)
        if not crafts then
            app.talents_due = true
            return
        end
        if Client.in_combat(api) then
            app.talents_due = true
            return
        end
        app.talents_due = false
        local read = Client.read_talents(api)
        if read and Talents.record(app.live_state.db.talents, crafts.key, crafts.name, read, Client.now(api)) then
            keep_scan_member(crafts)
        end
    end

    -- Save the worn items of this character for the bot (SYNC.md, "Character gear"). An event only sets a timer, so a
    -- swap of many items gives one read. The read waits for the end of combat, and it is tried again while item data
    -- has not loaded: only a complete read replaces the saved row.
    local GEAR_DELAY, GEAR_RETRY, GEAR_TRIES = 1, 5, 6

    local function gear_changed()
        app.gear_due, app.gear_tries = (Client.monotonic(api) or app.craft_clock) + GEAR_DELAY, 0
    end

    local function scan_gear()
        app.gear_due = nil
        if not ensure_state() then return end
        -- With no confirmed roster, the confirmation asks again.
        local crafts = scan_character()
        if not crafts then return end
        if Client.in_combat(api) then
            app.gear_due = app.craft_clock + GEAR_RETRY
            return
        end
        local slots = {}
        for _, g in ipairs(RaidTools.GEAR_SLOTS) do slots[#slots + 1] = g.slot end
        local reads = Client.read_gear(api, slots)
        for _, read in ipairs(reads) do
            if read.item_id and (read.enchant_id or 0) > 0 and not read.enchant_name then
                read.enchant_name = Client.enchant_name(api, read.item_id, read.enchant_id)
            end
        end
        local rows = Gear.check(reads, RaidTools.can_enchant)
        if not rows then
            app.gear_tries = app.gear_tries + 1
            if app.gear_tries < GEAR_TRIES then app.gear_due = app.craft_clock + GEAR_RETRY end
        elseif Gear.record(app.live_state.db.gear, crafts.key, crafts.name, rows, Client.now(api), Client.resistance_set(api)) then
            keep_scan_member(crafts)
        end
    end

    local apply_inbox_at_load
    local calendar_model

    -- The game stops a script that runs too long in an instance. The craft files of a large guild take that long, so
    -- each frame reads one part. Each file merges once. A file that the character may not use yet waits.
    local function merge_craft_files(session, now)
        local state, guild, read = app.live_state, session.roster.name, app.craft_read
        local member_data = api.TigerQuartermasterCraftsData
        local want_officer = not state.craft_file_merged and session.roster.officer and state.data and guild == state.data.guild
        local want_member = guild == "Tiger Team" and type(member_data) == "table" and member_data.guild == guild
        if read and not read.done then return end
        if want_officer and read and read.officer then
            Crafts.hydrate(session, read.officer_file, now)
            Store.compact_craft_download(state)
            state.craft_file_merged, want_officer = true, false
        end
        if want_member and read and read.member then
            Crafts.hydrate(session, read.member_file, now)
            api.TigerQuartermasterCraftsData, want_member = nil, false
        end
        app.craft_read = nil
        if not want_officer and not want_member then return end
        read = {}
        read.step = coroutine.wrap(function()
            local intern = Crafts.intern_saved(session.saved)
            if want_officer then
                read.officer = true
                read.officer_file = state._decode_craft_download(intern, coroutine.yield)
            end
            if want_member then
                read.member = true
                read.member_file = Crafts.decode_download(member_data.crafts, intern, coroutine.yield)
            end
            read.done = true
        end)
        app.craft_read = read
    end

    local function refresh_craft_roster(session, now, from_guild_event)
        if app.reading_craft_roster then return end
        local was_confirmed = Store.is_confirmed_guild_roster(session.roster, session.key)
        if Client.in_combat(api) and session.roster ~= nil
            and Client.guild_name(api) == session.roster.name
        then
            if from_guild_event then app.craft_roster_dirty = true end
            app.craft_roster_due = app.craft_clock + 5
            return
        end
        app.reading_craft_roster = true
        local roster, reason, toggled = Client.guild_roster(api)
        app.reading_craft_roster = false
        local clock = Client.monotonic(api) or app.craft_clock
        if toggled then
            -- Toggling ShowOffline queues an async GUILD_ROSTER_UPDATE on the next frame; ignore the echo.
            app.craft_roster_echo_until = clock + 1.5
        end
        app.craft_roster_read_at = clock
        app.craft_roster_stamp = roster and Client.guild_roster_stamp(api) or nil
        session.in_guild = Client.in_guild(api)
        local removals = Crafts.set_roster(session, roster, now)
        local db = app.live_state.db
        local confirmed = Store.is_confirmed_guild_roster(roster, session.key)
        if confirmed then
            app.craft_roster_dirty = false
            Talents.prune(db.talents, roster.members)
            Talents.prune(db.gear, roster.members)
            Store.sync_guild_membership(db, roster, session.key)
        else
            db.guild_sync = nil
            app.craft_roster_dirty = roster == nil and Client.in_combat(api) and session.in_guild
        end
        if roster and ns.WorkOrders and roster.members[session.key] then
            ns.WorkOrders.note_identity(db, session.name, roster.name, now)
        end
        apply_inbox_at_load()
        for _, removal in ipairs(removals or {}) do
            Store.defer_craft(app.live_state, session, removal, "self", now)
        end
        app.craft_roster_reason = reason
        app.craft_roster_due = app.craft_clock + (roster and 30 or 10)
        -- The roster cache of the game keeps a member who logged off as online until the game gets a new roster.
        if roster and not Client.in_combat(api) and clock - (app.craft_roster_asked_at or -30) >= 30 then
            app.craft_roster_asked_at = clock
            Client.request_guild_roster(api)
        end
        if roster then merge_craft_files(session, now) else Client.request_guild_roster(api) end
        if confirmed then
            if app.talents_due or not was_confirmed then scan_talents(session, true) end
            if not was_confirmed then gear_changed() end
        elseif was_confirmed then
            app.talents_due = true
        end
    end

    local function stage_craft(session, content, now)
        local event, reason = Crafts.observation(content, session.name, math.floor(now))
        if not event then
            session.reason = reason
            return
        end
        session.staged = session.staged or {}
        session.staged[content.profession .. ":" .. content.op] = event
    end

    local function scan_crafts(session, window, now)
        if not sync_active(false) then return end
        local current = Client.profession_window_identity(api, window.family)
        if window.profession and window.profession ~= current then return end
        window.profession = current
        local rank_status, rank_reason, ranks = Client.profession_ranks(api)
        local status, reason, book = Client.open_profession_book(api, window.family, ranks)
        if status == "complete" and book.profession ~= current then return end
        if book and book.skill and not ranks[book.profession] then
            ranks[book.profession] = {skill = book.skill, max_skill = book.max_skill}
        end
        for code, rank in pairs(ranks) do
            stage_craft(session, {op = "rank", profession = code, skill = rank.skill, max_skill = rank.max_skill}, now)
        end
        if rank_status == "complete" then
            for code, row in pairs(session.own.scans[session.key] or {}) do
                if not ranks[code] and (row.rank or row.book) then
                    stage_craft(session, {op = "remove", profession = code}, now)
                end
            end
        end
        if book then
            stage_craft(session, {op = "book", profession = book.profession, recipes = book.recipes}, now)
            window.recipes, window.index = book.recipes, 1
            session.filter_notice = nil
        elseif type(reason) == "string" and (reason:find("filter") or reason:find("categor")) and not session.filter_notice then
            Client.message(api, "Scan paused. Clear the search and open all recipe categories.")
            session.filter_notice = true
        end
        if status ~= "complete" then session.reason = reason
        elseif rank_status == "partial" then session.reason = rank_reason end
    end

    local function publish_craft_scans(session, now)
        local staged = session.staged
        if not staged then return false end
        local changed = false
        for key, event in pairs(staged) do
            if math.floor(now) > event.scanned_at then
                staged[key] = nil
                local recorded, shared = Crafts.record_scan(session, event)
                changed = changed or recorded
                if shared then Store.defer_craft(app.live_state, session, shared, "self", now) end
            end
        end
        return changed
    end

    -- True only when every chunk went out. The first refused chunk ends the send.
    local function send_chunks(chunks, target)
        for i = 1, #(chunks or {}) do
            local sent, reason = Client.send_addon_message(api, chunks[i], target)
            if reason == "throttled" then app.craft_throttled_until = app.craft_clock + 10 end
            app.loot_sent_at = app.craft_clock
            if not sent then return false end
        end
        return true
    end

    -- The name that the game used for a sender, so a whisper reaches the same player.
    app.wire_names = app.wire_names or {}

    -- Claims are blind: only the authorized loot writer gets them, by whisper (never the raid channel).
    -- Without a known writer nothing is sent. The choice stays here, and goes out when the writer opens the window.
    local function claim_target()
        local writer = Store.claim_target(app.state)
        if not writer then return nil end
        return app.wire_names[Rule.lower_trim(writer)] or writer
    end

    local function send_claim(claim_msg)
        local target = claim_target()
        if not target then return false end
        if Client.chat_lockdown(api) or not send_chunks(SyncBus.encode_claim(claim_msg, next_msg_id("l")), target) then
            -- A claim that the game holds back stays due. The tick tries it again at the first due time, and the window close ends the tries.
            app.claim_retry_at = app.claim_retry_at or (app.craft_clock + Main.CLAIM_RETRY_SECONDS)
            return false
        end
        -- The store marks the claim as sent only when the target is the writer of this window. A new writer may open after this send, and its open sends the choices again.
        Store.note_claim_sent(app.state, claim_msg.slot_key, target, claim_msg.choice, Client.now(api))
        return true
    end

    -- The open choices go to the writer that has not got them yet (after an officer handoff, or a new open from the new writer).
    local function resend_claims(all)
        if not app.state or offline_demo_active() then return end
        local target = claim_target()
        if not target then return end
        local pending = Store.claims_for_writer(app.state, target, all)
        for i = 1, #pending do
            if not send_claim(pending[i]) then return end
        end
    end

    function app:chain_possession(state)
        if not sync_active(false) then return nil end
        return Client.chain_possession(api, state.data, Store.chain_custody_counts(state))
    end

    function app:send_receipt(sender, batch)
        local msg = Store.receipt(self.state, sender)
        if msg and msg.batch_id == batch then
            send_chunks(SyncBus.encode_receipt(msg, next_msg_id("k")), sender)
        end
    end

    function app:retry_claims(now)
        if not self.state.in_raid or offline_demo_active() then self.receipts = nil; return end
        local receipts = self.receipts
        if receipts then
            for sender, due in pairs(receipts) do
                if self.craft_clock >= due.at then
                    self:send_receipt(sender, due.batch)
                    receipts[sender] = nil
                end
            end
        end
        local rw = self.state.raider_window
        if not rw or not claim_target() or rw.writer ~= Rule.lower_trim(Store.claim_target(self.state)) then return end
        for slot, choice in pairs(rw.choices) do
            local status = Store.raider_status(self.state, now, {slot_key = slot})
            local sent = rw.claims_sent[slot]
            if status.kind == "unconfirmed" and now - (sent.at or now) >= 3 then
                sent.at = now
                send_claim({batch_id = rw.batch_id, slot_key = slot, choice = choice})
            elseif status.kind == "lost" and now <= rw.closed_at + 60 and not Client.chat_lockdown(api) then
                rw.late = rw.late or {}
                if now >= (rw.late[slot] or 0) then
                    local msg = {batch_id = rw.batch_id, slot_key = slot, choice = choice}
                    local ok = send_chunks(SyncBus.encode_claim(msg, next_msg_id("l")), claim_target())
                    rw.late[slot] = ok and math.huge or now + 3
                end
            end
        end
    end

    local function send_presence_if_needed()
        if not app.state or offline_demo_active() or not app.state.in_raid then return end
        if app.state.presence_sent then return end
        local now = Client.now(api)
        if app.presence_retry_at and now < app.presence_retry_at then return end
        app.presence_retry_at = now + 5
        local has_data = app.live_state.sync_status == "synced" and not app.live_state.data_invalid
        local possession = app:chain_possession(app.live_state)
        local walk = app.live_state.chain_walk
        app.state.presence_sent = send_chunks(SyncBus.encode_presence({
            addon_version = update_version or (app.state.chain_walk and Client.ADDON_VERSION) or "local",
            has_data = has_data,
            possession = possession,
            install_id = walk and app.live_state.db.install_id or nil,
            chain_rseq = walk and app.live_state.role == "deciding" and walk.loot_opened and walk.rseq or nil,
        }, next_msg_id("p")))
        local name = app.live_state.self_name
        if name then
            Store.on_remote_presence(app.live_state, {addon_version = Client.ADDON_VERSION, has_data = has_data,
                possession = possession}, name, now)
        end
    end

    function app:send_result(chunks, slot, kind)
        local now = Client.now(api)
        if slot and self.outgoing then
            for i = #self.outgoing, 1, -1 do
                local pending = self.outgoing[i]
                if pending.slot == slot and (kind == "award" or pending.kind == kind) then
                    table.remove(self.outgoing, i)
                end
            end
        end
        if not send_chunks(chunks) then
            self.outgoing = self.outgoing or {}
            self.outgoing[#self.outgoing + 1] = {
                chunks = chunks, slot = slot, kind = kind, due = now + 2, expires = now + 30,
            }
        end
        self.digest_due = now + 5
    end

    function app:queue_repairs(sender, keys, now)
        if not Store.can_repair(self.state, sender) then return end
        local wanted = {}
        for _, key in ipairs(keys) do wanted[key] = true end
        local name = Rule.lower_trim(Rule.strip_realm(sender))
        self.repair_limits = self.repair_limits or {}
        local limits = self.repair_limits[name] or {}
        for _, rec in ipairs(self.state.night_awards) do
            local key = Store.digest_key(rec)
            if wanted[key] and now >= (limits[key] or 0) then
                self.repair_limits[name], limits[key] = limits, now + 10
                self.repairs = self.repairs or {}
                self.repairs[key] = true
                self.repair_due = self.repair_due or now + 2
            end
        end
    end

    function app:request_gaps(now)
        local state = self.state
        if not state.digest then return end
        if state.digest_writer ~= Store.claim_target(state) then
            state.digest, state.gaps, self.request_counts, self.next_request = nil, nil, nil, nil
            return
        end
        if now < (self.next_request or 0) then return end
        local target = claim_target()
        state.gaps = Store.digest_gaps(state, state.digest)
        if #state.gaps == 0 then
            state.digest, self.request_counts = nil, nil
            return
        end
        local missing, counts, keys, ids = {}, {}, {}, {}
        for _, key in ipairs(state.gaps) do missing[key] = true end
        for _, entry in ipairs(state.digest) do
            if missing[entry.key] then
                local id = table.concat({target, entry.key, entry.revision, entry.given and 1 or 0}, ":")
                local count = self.request_counts and self.request_counts[id] or 0
                counts[id] = count
                if count < 3 then
                    keys[#keys + 1] = entry.key
                    ids[#keys], missing[entry.key] = id, nil
                end
            end
        end
        self.request_counts = counts
        if #keys > 0 then
            if send_chunks(SyncBus.encode_repair(keys, next_msg_id("r")), target) then
                for _, id in ipairs(ids) do counts[id] = counts[id] + 1 end
            end
            self.next_request = now + 10
        else
            self.next_request = math.huge
        end
    end

    function app:night_sync(now)
        local state = self.state
        if not state.in_raid or self.run_mode ~= "live" then
            self.outgoing, self.repairs, self.digest_due, self.repair_due = nil, nil, nil, nil
            self.next_digest, self.next_request, state.digest, state.gaps = nil, nil, nil, nil
            self.repair_limits, self.request_counts = nil, nil
            return
        end
        if state.role ~= "deciding" then
            self.outgoing, self.repairs, self.digest_due, self.repair_due = nil, nil, nil, nil
            self.repair_limits = nil
            self:request_gaps(now)
            return
        end
        self.request_counts, self.next_request, state.digest, state.gaps = nil, nil, nil, nil
        local outgoing = self.outgoing
        if outgoing then
            local keep
            for i = 1, #outgoing do
                local pending = outgoing[i]
                if now < pending.expires and (now < pending.due or not send_chunks(pending.chunks)) then
                    keep = keep or {}
                    if now >= pending.due then pending.due = now + 2 end
                    keep[#keep + 1] = pending
                end
            end
            self.outgoing = keep
        end
        if self.repair_due and now >= self.repair_due then
            local _, replies = Store.night_digest(state, self.repairs)
            self.repairs, self.repair_due = nil, nil
            for _, reply in ipairs(replies) do
                self:send_result(SyncBus.encode_award(reply.award, next_msg_id("a"), reply.award.closed_season), reply.award.slot_key, "award")
                if reply.given then self:send_result(SyncBus.encode_given(reply.given, next_msg_id("g")), reply.given.slot_key, "given") end
            end
        end
        if self.digest_due and now >= self.digest_due and now >= (self.next_digest or 0) then
            local entries = Store.night_digest(state)
            if send_chunks(SyncBus.encode_digest(entries, next_msg_id("n"))) then self.digest_due = nil end
            self.next_digest = now + 10
        end
    end

    local function broadcast_open(open_msg)
        if not app.state or offline_demo_active() or app.state.role ~= "deciding" or not open_msg then return end
        local cw = app.state.claim_window
        if not cw or cw.status ~= "open" or cw.batch_id ~= open_msg.batch_id then return end
        local now = Client.now(api)
        if not cw.sent then open_msg.opened_at = now end
        local sent = not Client.chat_lockdown(api) and send_chunks(SyncBus.encode_open(open_msg, next_msg_id("o"), rehearsal_active()))
        Store.open_sent(app.state, sent, now)
        if sent then app.digest_due = now end
        app.open_retry = not sent and open_msg or nil
        app.open_due = now + 2
    end

    function app:retry_open()
        if not self.open_retry or not sync_active(false) or Client.now(api) < self.open_due then return end
        local msg = self.open_retry
        self.open_retry = nil
        broadcast_open(msg)
        self.claim_redraw = true
    end

    local function broadcast_close(close_msg)
        if not app.state or offline_demo_active() or app.state.role ~= "deciding" or not close_msg then return end
        app:send_result(SyncBus.encode_close(close_msg, next_msg_id("c")))
    end

    local function broadcast_claim(claim_msg)
        if not app.state or offline_demo_active() or not claim_msg then return end
        send_presence_if_needed()
        return send_claim(claim_msg)
    end

    local function broadcast_awards(awards)
        if app.run_mode ~= "live" or app.state.role ~= "deciding" then return end
        for i = 1, #(awards or {}) do
            local ev = awards[i]
            local msg_id = (app.state.db.install_id or "qm"):sub(1, 6) .. ":" .. tostring(ev.seq)
            local rec = app.state.night_by_slot[ev.slot_key]
            if app.guild_ops then app.guild_ops:award(ev) end
            app:send_result(SyncBus.encode_award(ev, msg_id, rec ~= nil and rec.closed_season == true), ev.slot_key, "award")
        end
    end

    local function broadcast_given(ev)
        if app.run_mode ~= "live" or app.state.role ~= "deciding" or not ev then return end
        local msg_id = (app.state.db.install_id or "qm"):sub(1, 6) .. ":" .. tostring(ev.seq)
        app:send_result(SyncBus.encode_given(ev, msg_id), ev.slot_key, "given")
    end

    local function broadcast_handoff(ev)
        if app.run_mode ~= "live" or not ev then return end
        local chain = app.state.chain_walk
        if chain then
            send_presence_if_needed()
            if not app.state.presence_sent then
                app.chain_handoff_pending = ev
                return
            end
        end
        local msg_id = (app.state.db.install_id or "qm"):sub(1, 6) .. ":" .. tostring(ev.seq)
        local sent = send_chunks(SyncBus.encode_handoff(ev, msg_id))
        if chain then
            app.chain_handoff_pending = not sent and ev or nil
            if sent then app.state.presence_sent = false end
        end
    end

    function app:chain_whisper(text, name)
        if not sync_active(false) then return false end
        local target = self.wire_names[Rule.lower_trim(Rule.strip_realm(name))] or name
        return Client.send_chain_whisper(api, text, target)
    end

    function app:send_chain_pass(reply, now)
        if not sync_active(false) then return end
        local sent = send_chunks(SyncBus.encode_chain("CR", reply, next_msg_id("cr")))
        self.chain_pass_retry_at = now + (sent and 3 or 0.5)
    end

    function app:chain_reply(answer, now)
        if not sync_active(false) then return end
        local reply = Store.chain_member_reply(self.state, answer, now)
        if not reply then return end
        if self.state.role ~= "deciding" then
            if answer == "pass" then
                self:send_chain_pass(reply, now)
            else
                self.chain_reply_pending = reply
                self.chain_reply_until = now + 8
            end
        end
        sync_saved_db()
    end

    function app:loot_frame(view, label, key)
        if view and self.raid_tools and not view.mover then
            view.mover = self.raid_tools:loot_mover(view.frame, label, key)
        end
        return view
    end

    function app:ensure_chain()
        if self.chain_view then return end
        self.chain_view = self:loot_frame(UI.create_chain_view(api, function(answer)
            self:chain_reply(answer, Client.now(api))
            self:chain_window(Client.now(api))
        end), "Chain offer", "chain_offer_frame")
    end

    function app:chain_window(now)
        if not sync_active(false) then return end
        local status, offer, whisper_only
        if self.state.in_raid then status, offer, whisper_only = Store.chain_view(self.state, now) end
        if status or offer then self:ensure_chain() end
        local notice = offer or whisper_only
        if notice then
            local key = table.concat({notice.copy_key, notice.code, notice.deadline, notice.writer or ""}, ":")
            if key ~= self.chain_notice_offer then
                self.chain_notice_offer = key
                Client.message(api, "To pass this copy, whisper PASS " .. notice.code .. " to " .. (notice.writer or self.state.self_name) .. ".")
            end
        end
        if self.chain_view then self.chain_view:render(status, offer, now, self.state.data) end
    end

    function app:chain_tick(now)
        if not sync_active(false) or self.run_mode ~= "live" then return end
        send_presence_if_needed()
        local state = self.state
        if self.chain_handoff_pending then
            local pending = self.chain_handoff_pending
            if state.role == "deciding" and state.in_raid and state.chain_walk and
                state.data.raid.id == pending.raid_id and state.chain_walk.snapshot_id == pending.snapshot_id
            then
                broadcast_handoff(pending)
            else
                self.chain_handoff_pending = nil
            end
        end
        if self.chain_reply_pending then
            if now >= self.chain_reply_until or not state.in_raid then
                self.chain_reply_pending = nil
            elseif send_chunks(SyncBus.encode_chain("CR", self.chain_reply_pending, next_msg_id("cr"))) then
                self.chain_reply_pending = nil
            end
        end
        local pass = Store.chain_pending_pass(state, now)
        if pass and now >= (self.chain_pass_retry_at or 0) then
            self:send_chain_pass(pass, now)
        end
        if state.chain_notice_pending then
            state.chain_notice_pending = nil
            Client.message(api, state.chain_notice_text)
        end
        if state.chain_walk and state.role == "deciding" and state.in_raid and not self.chain_handoff_pending then
            if self.chain_resync_pending and now >= (self.chain_resync_at or 0) then
                self.chain_resync_pending = nil
                self.chain_status_seq, self.chain_offer_resend = nil, true
                self.chain_resync_at = now + 2
            end
            local event = state.chain_send_offer
            local active = Store.chain_active_offer(state)
            if event and active and event.code == active.code and event.deadline == active.deadline and now < event.deadline then
                local whisper_sent = event == self.sent_chain_whisper or
                    Rule.lower_trim(Rule.strip_realm(event.main)) == Rule.lower_trim(state.self_name)
                if not whisper_sent then
                    local item = state.chain_by_key[event.copy_key]
                    local list = item.item_id == Rule.BOUGH_ID and "Taldramir" or state.chains_by_id[item.chain_id].name
                    local seconds = math.floor(event.deadline - now)
                    local time_left = seconds > 0 and seconds .. " s left." or "Less than 1 s left."
                    local text = item.name .. " is yours (" .. list .. " list). Whisper PASS " .. event.code ..
                        " to pass. " .. time_left .. " Do nothing to keep it."
                    if event.renewed then text = "The loot master changed. " .. text end
                    for _, id in ipairs(state.data.unreported_raids or {}) do
                        local note = string.format(" Raid #%d has no loot report yet.", id)
                        if #text + #note <= 255 then text = text .. note end
                    end
                    whisper_sent = self:chain_whisper(text, event.main)
                    if whisper_sent then self.sent_chain_whisper = event end
                end
                if event ~= self.sent_chain_offer then
                    local payload = {}
                    for key, value in pairs(event) do payload[key] = value end
                    payload.unreported_raids = state.data.unreported_raids
                    Client.set_chain_offer_clock(api, payload, event.deadline, Client.now(api))
                    if send_chunks(SyncBus.encode_chain("CO", payload, next_msg_id("co"))) then
                        self.sent_chain_offer, self.chain_offer_resend = event, nil
                    end
                end
                if whisper_sent and event == self.sent_chain_offer then
                    state.chain_send_offer = nil
                end
            elseif event then
                state.chain_send_offer = nil
            end
            if self.chain_offer_resend then
                if not active or active.deadline <= now then
                    self.chain_offer_resend = nil
                else
                    local payload = Store.chain_offer_message(state)
                    Client.set_chain_offer_clock(api, payload, active.deadline, Client.now(api))
                    if send_chunks(SyncBus.encode_chain("CO", payload, next_msg_id("co"))) then self.chain_offer_resend = nil end
                end
            end
            local seq = state.chain_walk.rseq
            if self.chain_chunks and active and self.chain_refreshed_offer ~= active and
                now - self.chain_chunk_queued_at > Store.CHAIN_PACKET_DELAY_MARGIN
            then
                self.chain_chunks, self.chain_status_seq = nil, nil
                self.chain_refreshed_offer = active
            end
            if not self.chain_chunks and seq ~= self.chain_status_seq and state.chain_walk.started then
                self.chain_status_seq = seq
                local status = Store.chain_status(state)
                if active then Client.set_chain_offer_clock(api, status, active.deadline, Client.now(api)) end
                self.chain_chunks = SyncBus.encode_chain("CS", status, next_msg_id("cs"))
                self.chain_chunk_index, self.chain_chunk_queued_at = 1, now
            end
            if self.chain_chunks then
                local stop = math.min(#self.chain_chunks, self.chain_chunk_index + 5)
                for i = self.chain_chunk_index, stop do
                    if not send_chunks({self.chain_chunks[i]}) then break end
                    self.chain_chunk_index = i + 1
                end
                if self.chain_chunk_index > #self.chain_chunks then self.chain_chunks = nil end
            end
        else
            self.chain_chunks, self.chain_status_seq, self.chain_offer_resend, self.chain_resync_pending = nil, nil, nil, nil
            self.chain_refreshed_offer = nil
        end
        self:chain_window(now)
    end

    -- The loot lists of LedgerData.lua. The game loads the file once, so the model is made again only when
    -- the global is another table.
    -- A demo shows made-up lists on the same pages. They are never saved, and the real file is read again when the demo ends.
    local function load_ledger()
        local raw = offline_demo_active() and app.demo_ledger_raw or api.TigerQuartermasterLedgerData
        if not app.ledger or app.ledger_raw ~= raw then
            app.ledger_raw, app.ledger = raw, Ledger.load(raw)
            app.name_source = nil
        end
        local characters = app.state and app.state.data and app.state.data.characters
        if app.name_source ~= (characters or false) then
            UI.index_names(app.ledger, characters)
            app.name_source = characters or false
        end
    end

    local function ledger_model()
        load_ledger()
        local state = app.state
        if not state or app.ledger.state ~= "ready" then return app.ledger end
        local now = Client.now(api)
        local awards = state == app.live_state and Ledger.merge(state.db.live_loot, state.night_awards, now) or state.night_awards
        if state.gaps and #state.gaps > 0 then
            -- Keep the last complete list until all requested awards and deliveries arrive.
            if app.live_base ~= app.ledger or app.ledger_state ~= state then
                app.live_base, app.ledger_state, app.live_stamp = app.ledger, state, nil
                app.live_ledger = Ledger.live(app.ledger, awards)
            end
            app.live_ledger.updating = true
            return app.live_ledger
        end
        if #awards == 0 then return app.ledger end
        local keys = {}
        for _, rec in ipairs(awards) do
            keys[#keys + 1] = table.concat({rec.slot_key, rec.award_revision or 0, rec.status or "", rec.winner or ""}, ":")
        end
        local stamp = table.concat(keys, "|")
        if app.live_base ~= app.ledger or app.live_stamp ~= stamp or app.ledger_state ~= state then
            app.live_base, app.live_stamp, app.ledger_state = app.ledger, stamp, state
            app.live_ledger = Ledger.live(app.ledger, awards)
        end
        app.live_ledger.updating = false
        return app.live_ledger
    end

    local function ensure_claim_views()
        if not app.claim_view then
            local cv, err = UI.create_raider_claim(api, function(kind, a, b, c)
                app.handle_action(kind, a, b, c)
            end)
            if cv then app.claim_view = app:loot_frame(cv, "Raider claim", "claim_frame") else report_setup("claim_view", err) end
        end
        if not app.claim_retry then
            local cb, err = UI.create_claim_retry(api, function(kind, a, b, c)
                app.handle_action(kind, a, b, c)
            end)
            if cb then app.claim_retry = cb else report_setup("claim_retry", err) end
        end
    end

    local function refresh_raider_ui(now)
        if not app.state then return end
        local rw = app.state.raider_window
        local open_with_items = rw and (Store.raider_rolls_open(rw) or rw.status == "waiting_info" or rw.status == "closed") and #(rw.all_items or {}) > 0
        if open_with_items and rw.hidden and rw.status ~= "closed" and not app.hidden_claim_cue then
            app.hidden_claim_cue = UI.claim_cue(api, function() app.handle_action("reopen_claim") end)
        end
        if app.hidden_claim_cue then
            local show = open_with_items and rw.hidden and rw.status ~= "closed"
            Client.method(app.hidden_claim_cue.button, show and "Show" or "Hide")
            if show then
                local left = math.max(0, math.ceil((rw.closes_at or now) - now))
                Client.method(app.hidden_claim_cue.label, "SetText", "Reopen claims  ·  /qm  ·  " .. left .. "s")
            end
        end
        if not open_with_items or rw.hidden or (app.loot_master and app.loot_master:is_shown()) then
            if app.claim_view and app.claim_view:is_shown() then app.claim_view:hide() end
            if app.claim_retry and app.claim_retry:is_shown() then app.claim_retry:hide() end
            return
        end

        ensure_claim_views()
        if app.claim_view then
            if app.claim_retry and app.claim_retry:is_shown() then app.claim_retry:hide() end
            app.claim_view:show()
            app.claim_view:render(app.state, now, ledger_model())
        elseif app.claim_retry then
            app.claim_retry:show()
            app.claim_retry:render(app.state, now)
        end
    end

    local function fight_active()
        return Client.in_combat(api) or (app.raid_tools and app.raid_tools.encounter)
    end

    local function update_popup_blocked(visible)
        if not app.state or offline_demo_active() then return true end
        if not visible and fight_active() then return true end
        local rw = app.state.raider_window
        if rw and (Store.raider_rolls_open(rw) or rw.status == "waiting_info") then
            return true
        end
        if app.claim_view and app.claim_view:is_shown() then return true end
        if app.claim_retry and app.claim_retry:is_shown() then return true end
        local cw = app.state.claim_window
        if cw and cw.status == "open" then return true end
        if app.loot_open and app.state.role == "deciding" then return true end
        if app.state.role == "deciding" and not Store.is_batch_done(app.state) then
            if app.view and app.view:is_shown() then return true end
        end
        return false
    end

    local sync_news_popup
    local function sync_update_popup()
        local session = app.version_session
        if not session then return end
        if session.notice_pending and not fight_active() then
            session.notice_pending = nil
            Client.print_notice(api, Main.update_notice_text(session.newer_version, Client.ADDON_VERSION))
        end
        if session.popup_state == "shown" then
            if update_popup_blocked(true) then
                Store.dismiss_update_popup(session)
                if app.update_popup and app.update_popup:is_shown() then
                    app.update_popup:hide()
                end
            end
            return
        end
        if session.popup_state ~= "pending" or not session.newer_version then
            return
        end
        if update_popup_blocked() then return end
        if not Client.capabilities(api).ui then return end
        if not app.update_popup then
            local popup, popup_err = UI.create_update_popup(api, function()
                app.handle_action("dismiss_update_popup")
            end)
            if not popup then
                if popup_err then report_once("update_popup", "OnUpdate", popup_err) end
                return
            end
            app.update_popup = popup
        end
        app.update_popup:render(session.newer_version, Client.ADDON_VERSION, UI.is_officer_mode(app.state))
        app.update_popup:show()
        Store.mark_update_popup_shown(session)
    end

    local function groups_view()
        return offline_demo_active() or (app.state and app.state.in_raid) or Client.can_view_groups(api)
    end

    local function delivery_block(now)
        if app.run_mode ~= "live" then return end
        if Client.unit_dead(api, "player") then return "You must be alive to give loot." end
        if not app.loot_open or app.loot_state ~= app.state then return "Open the loot window first." end
        for _, pending in pairs(app.pending_ml) do
            if pending.state == app.state and now - pending.at <= DELIVERY_CONFIRM_SECONDS then
                return pending.game_error or "Waiting for the game to confirm the item."
            end
        end
    end

    local function guild_live()
        return app.guild_ops ~= nil and app.guild_ops:live() == true
    end
    local function guild_officer()
        return guild_live() and app.guild_ops:is_officer() == true
    end
    app._officer_ui_stale = function()
        if not (app.view and app.view:is_shown()) or Client.reload_blocked(api) then return false end
        local prev = app._last_ui_officer
        if prev == nil then return true end
        return guild_officer() ~= prev
    end

    restore_host_after_sub = function(v)
        if v.overview_open then
            if app.raid_tools and settings_db() and (Store.module_enabled(settings_db(), "strategy")
                or Store.module_enabled(settings_db(), "pull_check") or Store.module_enabled(settings_db(), "gear_check")
                or Store.module_enabled(settings_db(), "recap") or Store.module_enabled(settings_db(), "groups")) then
                if not v.overview_panel then v.overview_panel = app.raid_tools:attach_overview(v.frame) end
                if v.overview_panel then Client.method(v.overview_panel, "Show") end
                app.raid_tools:render_overview()
            else
                v.overview_open = false
            end
        elseif v.strategy_open then
            if module_enabled("strategy") and app.strategy_view then
                if not v.strategy_panel then app.strategy_view:attach(v.frame); v.strategy_panel = app.strategy_view.panel end
                app.strategy_view:render_panel()
                if v.strategy_panel then Client.method(v.strategy_panel, "Show") end
            else
                v.strategy_open = false
            end
        elseif v.checks_open then
            if (module_enabled("pull_check") or module_enabled("gear_check")) and app.raid_tools then
                if not v.checks_panel then v.checks_panel = app.raid_tools:attach(v.frame) end
                if v.checks_panel then Client.method(v.checks_panel, "Show") end
                app.raid_tools:render_checks()
            else
                v.checks_open = false
            end
        elseif v.groups_open then
            if module_enabled("groups") and groups_view() and app.raid_tools then
                if not v.groups_panel then v.groups_panel = app.raid_tools:attach_groups(v.frame) end
                if v.groups_panel then Client.method(v.groups_panel, "Show") end
                app.raid_tools:render_groups()
            else
                v.groups_open = false
            end
        elseif v.recap_open then
            if module_enabled("recap") and app.raid_tools then
                if not v.recap_panel then v.recap_panel = app.raid_tools:attach_recap(v.frame) end
                if v.recap_panel then Client.method(v.recap_panel, "Show") end
                app.raid_tools:render_recap()
            else
                v.recap_open = false
            end
        end
    end

    local function send_prompt_state()
        local db = app.live_state and app.live_state.db
        local live = app.run_mode == "live" and type(db) == "table"
        local queue = live and db.orders and db.orders.queue
        local count = live and (Calendar.pending_count(db) + (type(queue) == "table" and #queue or 0)) or 0
        local pending = (app.orders_reload_pending or app.calendar_reload_pending) == true
        local shown = count > 0 and not app.send_dismissed and pending
        local hint_visible = live and app.reload_hint ~= nil
        local reason = (shown or hint_visible) and Client.orders_reload_reason(api) or nil
        local reload_hint = (hint_visible and reason ~= nil) and app.reload_hint or nil
        return shown, count, reason, reload_hint
    end

    local function refresh_ui(section)
        if not app.state then return end
        load_ledger()
        if app.orders_reload_pending or app.calendar_reload_pending or app.send_button or app.reload_hint then
            local shown, count, reason, reload_hint = send_prompt_state()
            if shown then
                app.send_button = app.send_button or UI.send_button(api, function() app.handle_action("reload_now") end, function()
                    app.send_dismissed = true
                    Client.method(app.send_button.button, "Hide")
                    app._send_shown, app._send_count, app._send_reason, app._send_hint = send_prompt_state()
                    app._send_state_ready = true
                end)
                local label = reason == "raid" and "Leave the raid to send" or reason == "instance" and "Leave the instance to send"
                    or reason and "Wait for combat to end" or "Reload and send"
                Client.method(app.send_button.label, "SetText", label .. " (" .. count .. " to send)")
                Client.method(app.send_button.button, reason and "Disable" or "Enable")
                Client.method(app.send_button.button, "Show")
            elseif app.send_button then Client.method(app.send_button.button, "Hide") end
            app._send_shown, app._send_count, app._send_reason, app._send_hint = shown, count, reason, reload_hint
            app._send_state_ready = true
        else
            app._send_shown, app._send_count, app._send_reason, app._send_hint = false, 0, nil, nil
            app._send_state_ready = true
        end
        local now = Client.now(api)
        local demo = offline_demo_active() and app.demo_pages or nil
        local crafts = demo and demo.crafts or app.run_mode == "live" and app.crafts or nil
        if section == "craft_menus" and app.view.crafts_panel and app.view:is_shown() then
            app.view:render_craft_menus(crafts, now, app.state.data and app.state.data.characters, demo ~= nil)
            return
        end
        app.claim_redraw = nil
        if app.run_mode == "live" then Store.save_results(app.state) end
        if app.minimap then app.minimap:update(app.state) end
        if app.view and app.view:is_shown() then
            local v = app.view
            local live_now = guild_live()
            local officer_now = guild_officer()
            app._last_ui_officer = officer_now
            -- Enforce state transitions when demo/practice starts or officer rank changes.
            if not live_now then
                if v.passport_open or v.directory_open then
                    v.passport_open, v.directory_open, v.sub = false, false, nil
                elseif v.sub then
                    v.sub = nil
                    restore_host_after_sub(v)
                end
            elseif v.sub then
                local route_hit = UI.ROUTE_BY_VIEW[v.sub]
                if route_hit and route_hit.tab.officer and not officer_now then
                    v.sub = nil
                    restore_host_after_sub(v)
                end
            end
            local claim_summary = nil
            if app.state.claim_window and app.state.claim_window.status == "open" then
                claim_summary = Store.claim_window_summary(app.state, now)
            end
            app._rail_marks = app._rail_marks or {loot = 0, strategy = 0, passport = false}
            if live_now then app.guild_ops:rail_marks(app._rail_marks, officer_now)
            else app._rail_marks.loot, app._rail_marks.strategy, app._rail_marks.passport = 0, 0, false end
            local overview_tabs, overview_active
            if v.overview_open and app.raid_tools and settings_db() and (Store.module_enabled(settings_db(), "strategy")
                or Store.module_enabled(settings_db(), "pull_check") or Store.module_enabled(settings_db(), "gear_check")
                or Store.module_enabled(settings_db(), "recap") or Store.module_enabled(settings_db(), "groups")) then
                overview_tabs, overview_active = app.raid_tools:overview_tabs()
            end
            local strategy_tabs, strategy_active, strategy_editing
            if v.strategy_open and module_enabled("strategy") and app.strategy_view then
                if not v.strategy_panel then
                    app.strategy_view:attach(v.frame)
                    v.strategy_panel = app.strategy_view.panel
                end
                strategy_tabs, strategy_active = app.strategy_view:tab_specs(live_now)
                strategy_editing = app.strategy_view.editing ~= nil
            end
            local checks_tabs, checks_active
            if v.checks_open and app.raid_tools then
                checks_tabs, checks_active = app.raid_tools:checks_tabs()
            end
            local groups_tabs, groups_active
            if v.groups_open and app.raid_tools then
                groups_tabs, groups_active = app.raid_tools:groups_tabs(groups_view() or not officer_now)
            end
            local recap_tabs, recap_active
            if v.recap_open and app.raid_tools then
                recap_tabs, recap_active = app.raid_tools:recap_tabs(live_now)
            end
            v:render(app.state, {
                hint = app.action_hint,
                claim_summary = claim_summary,
                now = now,
                newer_version = app.version_session.newer_version,
                run_mode = app.run_mode,
                practice_loot = app.practice_loot,
                roster_info = app.last_roster_info,
                active_writer = app.last_roster_info and is_active_writer(app.last_roster_info),
                live_loot_busy = live_loot_busy(now) and LIVE_LOOT_BUSY or nil,
                ui_prefs = cooldown_prefs(),
                module_db = settings_db(),
                ledger = ledger_model(),
                -- The notice after a pull is on by default for a lead and off for a raider (RaidTools).
                last_pull_notice = app.raid_tools ~= nil and app.raid_tools:last_pull_notice_on() == true,
                strategy_look = (v.settings_open and app.strategy_view) and {bg = app.strategy_view.bg, px = app.strategy_view.font_px,
                    face = app.strategy_view.font_face, scale = math.floor((Client.method(app.strategy_view.frame, "GetScale") or 1) * 100 + 0.5)} or nil,
                hud_any_unlocked = (v.settings_open and ((app.strategy_view and not app.strategy_view.locked)
                    or (app.raid_tools and app.raid_tools:any_hud_unlocked()))) == true,
                settings_focus = v.settings_focus,
                -- Raid members can read the shared plan on the Groups page.
                raid_lead_view = groups_view(),
                craft_session = (not demo or v.crafts_open) and crafts or nil,
                craft_available = demo ~= nil or app.run_mode == "live",
                orders = demo and demo.orders or app.run_mode == "live" and ns.WorkOrders and ns.WorkOrders.ensure(app.live_state.db) or nil,
                orders_data = demo and demo.orders_data or app.live_state.data,
                orders_snapshot = (app.run_mode == "live" and (v.orders_open or v.order_create)
                    and ns.WorkOrders and app.orders_gossip)
                    and ns.WorkOrders.gossip_view(app.live_state.db, app.orders_gossip, app.craft_clock) or nil,
                orders_available_count = app.run_mode == "live" and ns.WorkOrders
                    and ns.WorkOrders.gossip_available_count(app.live_state.db, app.orders_gossip, app.craft_clock) or nil,
                calendar = v.calendar_open and not v.sub and (demo or app.run_mode == "live") and calendar_model(now) or nil,
                calendar_has_data = v.calendar_open and ((demo ~= nil) or (Calendar.revision() ~= nil)) or false,
                orders_hint = app.orders_hint,
                -- The answer of the Reload button, for as long as the reload is still not safe.
                reload_hint = not demo and Client.orders_reload_reason(api) and app.reload_hint or nil,
                orders_auto = app.orders_auto,
                orders_pending = app.run_mode == "live" and ns.WorkOrders and ns.WorkOrders.pending_count(app.live_state.db, now) or 0,
                -- Built on the first lookup only: a full recipe search is too costly for each refresh.
                order_recipes = setmetatable({}, {__index = function(lazy, key)
                    local recipes = Crafts.order_recipes(demo and demo.crafts or app.crafts, now)
                    setmetatable(lazy, nil)
                    for k, val in pairs(recipes) do lazy[k] = val end
                    return recipes[key]
                end}),
                desk_live = live_now,
                guild_officer = officer_now,
                rail_marks = app._rail_marks,
                overview_tabs = overview_tabs,
                overview_active = overview_active,
                strategy_tabs = strategy_tabs,
                strategy_active = strategy_active,
                strategy_editing = strategy_editing,
                checks_tabs = checks_tabs,
                checks_active = checks_active,
                groups_tabs = groups_tabs,
                groups_active = groups_active,
                recap_tabs = recap_tabs,
                recap_active = recap_active,
                desk_guild_wins = app.live_state and app.live_state.db and app.live_state.db.guild_wins ~= false,
                desk_share_locks = (v.settings_open and app.guild_ops and app.guild_ops:roster()
                    and app.guild_ops:lockouts_shared()) == true,
            })
            v.settings_focus = nil
            if app.guild_ops then app.guild_ops:hub(v) end
            if v.groups_open and not v.sub and app.raid_tools and app.raid_tools.groups
                and app.raid_tools.groups._last_strip_right ~= v.strip_right then
                app.raid_tools.groups._last_strip_right = v.strip_right
                app.raid_tools:render_groups()
            end
        end
        if app.loot_master and app.loot_master:is_shown() then
            app.loot_master:render(app.state, now, app.run_mode, app.action_hint, delivery_block(now))
        end
        if app.compact_standings and Client.method(app.compact_standings.frame, "IsShown") then
            app.compact_standings:render(ledger_model(), now)
        end
        refresh_raider_ui(now)
        if app.flight_news_banner and app.flight_news_banner:is_shown()
            and ((app.view and app.view:is_shown() and app.view.directory_open and app.view.sub == "News")
                or (app.flight_news_reader and app.flight_news_reader:is_shown())) then
            app.flight_news_banner:hide()
        end
        sync_update_popup()
        if sync_news_popup then sync_news_popup() end
    end

    local function raid_tools_on()
        local db = settings_db()
        if not db or not app.raid_tools then return false end
        return Store.module_enabled(db, "strategy") or Store.module_enabled(db, "pull_check") or Store.module_enabled(db, "gear_check")
            or Store.module_enabled(db, "recap") or Store.module_enabled(db, "groups")
    end

    local function page_available(page)
        local db = settings_db()
        if not db then return false end
        local live_now, officer_now = guild_live(), guild_officer()
        if page == "settings" then return true end
        if page == "orders" or page == "crafts" or page == "calendar" then return app.run_mode == "live" or offline_demo_active() end
        if page == "loot" or page == "guide" then return true end
        if page == "passport" or page == "directory" then return live_now end
        if page == "overview" then
            return raid_tools_on() or UI.route_has_folded(UI.ROUTE_BY_PAGE.overview, live_now, officer_now)
        end
        if page == "strategy" then
            return (app.raid_tools ~= nil and Store.module_enabled(db, "strategy"))
                or UI.route_has_folded(UI.ROUTE_BY_PAGE.strategy, live_now, officer_now)
        end
        if page == "checks" then
            return (app.raid_tools ~= nil and (Store.module_enabled(db, "pull_check") or Store.module_enabled(db, "gear_check")))
                or UI.route_has_folded(UI.ROUTE_BY_PAGE.checks, live_now, officer_now)
        end
        if page == "recap" then
            return (app.raid_tools ~= nil and Store.module_enabled(db, "recap"))
                or UI.route_has_folded(UI.ROUTE_BY_PAGE.recap, live_now, officer_now)
        end
        if page == "groups" then
            return (app.raid_tools ~= nil and Store.module_enabled(db, "groups") and groups_view())
                or UI.route_has_folded(UI.ROUTE_BY_PAGE.groups, live_now, officer_now)
        end
        if page == "records" then return app.state ~= nil and #(app.state.records or {}) > 0 end
        if page == "standings" or page == "history" then return true end
        return false
    end

    local function dismiss_news()
        if not app.live_state then return end
        local seen = app.live_state.db.whats_new_seen
        if not Rule.is_update_version(seen) or Rule.is_newer_version(UI.WHATS_NEW.version, seen) then
            app.live_state.db.whats_new_seen = UI.WHATS_NEW.version
        end
        if app.news_popup and app.news_popup:is_shown() then app.news_popup:hide() end
        sync_saved_db()
        if app.view and app.view.render_news_dot then app.view:render_news_dot(app.live_state.db) end
    end

    sync_news_popup = function(manual)
        if not app.live_state then return end
        local seen = app.live_state.db.whats_new_seen
        local unread = seen == nil or (Rule.is_update_version(seen) and Rule.is_newer_version(UI.WHATS_NEW.version, seen))
        local visible = app.news_popup and app.news_popup:is_shown()
        local blocked = app.loot_open or update_popup_blocked(visible) or live_loot_busy(Client.now(api))
            or (app.update_popup and app.update_popup:is_shown()) or app.version_session.popup_state == "pending"
        if app.news_popup and app.news_popup:is_shown() then
            if blocked then app.news_popup:hide() end
            return
        end
        if manual and blocked then Client.message(api, "Finish combat, the encounter, or current loot first."); return end
        local release_ready = Rule.is_update_version(update_version)
            and not Rule.is_newer_version(UI.WHATS_NEW.version, update_version)
        if blocked or (not manual and (not release_ready or not unread or not app.news_due
            or Client.now(api) < app.news_due or app.version_session.newer_version)) then return end
        if not Client.capabilities(api).ui then return end
        if not app.news_popup then
            local popup, popup_err
            popup, popup_err = UI.create_news_popup(api, dismiss_news, function()
                dismiss_news()
                if page_available("groups") then
                    app.handle_action("open_groups")
                    if app.raid_tools and app.raid_tools.groups then
                        app.raid_tools.groups.mode = "totems"
                        app.raid_tools:render_groups()
                    end
                end
            end, UI.news_since(seen))
            app.news_popup = popup
            if not popup and popup_err then report_once("news_popup", "OnUpdate", popup_err) end
        end
        if app.news_popup then app.news_popup:show(UI.news_since(seen).open_totems and page_available("groups"), not unread) end
    end

    -- The page that the hub shows now. Settings and Work Orders return nil: they are not remembered.
    local function current_page()
        local v = app.view
        if not v then return nil end
        if v.strategy_open then return "strategy" end
        if v.checks_open then return "checks" end
        if v.recap_open then return "recap" end
        if v.groups_open then return "groups" end
        if v.overview_open then return "overview" end
        if v.passport_open then return "passport" end
        if v.directory_open then return "directory" end
        if v.settings_open then return "settings" end
        if v.orders_open or v.order_create then return "orders" end
        if v.calendar_open then return "calendar" end
        if v.crafts_open then return "crafts" end
        if v.records_open then return "loot" end
        if v.standings_open then return "standings" end
        if v.history_open then return "history" end
        if v.guide_open then return "guide" end
        return "loot"
    end

    local function remember_page()
        if offline_demo_active() then return end
        local page = current_page()
        if page and page ~= "settings" and page ~= "orders" and app.live_state and app.live_state.db.ui then app.live_state.db.ui.last_page = page end
    end

    -- The first time that the hub opens in a session: the page of last time. With no saved page,
    -- Raid Tools (Overview) when it is on, else Loot.
    function app.restore_page()
        if not sync_active(false) or not app.view or not app.live_state or not app.state then return end
        -- Loot that is open now comes first.
        local window = app.state.raider_window
        if #(app.state.active_batch or {}) > 0 or Store.raider_rolls_open(window) then return end
        local saved = app.live_state.db.ui.last_page
        local page = saved
        if page == nil then page = raid_tools_on() and "overview" or "loot" end
        if not page_available(page) then page = "loot" end
        if page == "loot" then return end
        app.handle_action("open_" .. page)
    end

    local function ensure_strategy_panel()
        local v = app.view
        if v and not v.strategy_panel and app.strategy_view then
            app.strategy_view:attach(v.frame)
            v.strategy_panel = app.strategy_view.panel
        end
    end
    -- Builds a Raid Tools panel the first time its page opens.
    local function ensure_raid_panel(field, attach)
        local v = app.view
        if v and not v[field] and app.raid_tools then
            v[field] = app.raid_tools[attach](app.raid_tools, v.frame)
        end
    end

    local function loot_tab_visible()
        local v = app.view
        return v ~= nil and v:is_shown() and not (v.recap_open or v.strategy_open or v.checks_open or v.groups_open
            or v.overview_open or v.crafts_open or v.orders_open or v.order_create or v.calendar_open
            or v.settings_open or v.guide_open or v.records_open or v.standings_open or v.history_open
            or v.passport_open or v.directory_open or v.sub ~= nil)
    end

    local function open_window(on_settings_page)
        if not ensure_state() then return end
        if not app.view then
            local v, err = UI.create_main(api, app.live_state.db.ui, function(kind, a, b, c)
                app.handle_action(kind, a, b, c)
            end)
            if not v then
                report_setup("other", err)
                return
            end
            app.view = v
            if app.raid_tools then
                app.raid_tools:set_open_tab(function(tab) app.handle_action("open_" .. tab) end)
            end
        end
        if on_settings_page then app.view.settings_open, app.view.settings_advanced = true, false end
        if app.loot_master then app.loot_master:hide() end
        app.lm_hidden = nil
        app.view:show()
        refresh_ui()
    end

    function app.ensure_loot_master()
        if not app.loot_master then
            local view, err = UI.create_loot_master(api, function(...) app.handle_action(...) end)
            if not view then report_setup("claim_view", err); return end
            app.loot_master = app:loot_frame(view, "Loot master", "loot_master_frame")
        end
        return app.loot_master
    end

    function app.show_loot_master()
        if not app.ensure_loot_master() then return end
        app.lm_hidden = nil
        app.loot_master:show(cooldown_prefs())
        refresh_ui()
    end

    local function toggle_window()
        if not ensure_state() then return end
        if app.lm_hidden and (app.state.can_take_over or not Store.is_batch_done(app.state))
            and (app.state.can_take_over or app.state.role == "deciding" or app.state.role == "demo") then
            app.show_loot_master()
            return
        end
        local rw = app.state and app.state.raider_window or nil
        if (not rw or rw.hidden) and Store.reopen_raider_window(app.state, Client.now(api)) then
            refresh_ui()
            return
        end
        if app.view and app.view:is_shown() then
            app.view:hide()
            sync_update_popup()
        else
            local first = app.view == nil
            open_window()
            if first then app.restore_page() end
        end
    end

    local function close_crafts_for_loot()
        if not app.view or not app.view.crafts_open or app.run_mode ~= "live" then return end
        app.view.crafts_open = false
        if not app.live_state.db.ui.auto_open then app.view:hide() end
    end

    local function finalize_close(close_res)
        if not close_res then return end
        close_crafts_for_loot()
        if app.view then app.view.proxy_open = false end
        broadcast_close(close_res.close_msg)
        broadcast_awards(close_res.awards_to_send)
        sync_saved_db()
    end

    local function auto_filter_lm_unusable(open_msg, now)
        if not open_msg or not app.state then return end
        local cls = Client.player_class(api)
        if cls == "" then return end
        for i = 1, #(open_msg.items or {}) do
            local it = open_msg.items[i]
            local info = Client.read_item_usability_info(api, it.item_id, it.name)
            if type(info) == "table" and Rule.can_class_equip(cls, info) == false then
                local _, close_res = Store.set_lm_claim(app.state, it.slot_key, "pass", "unusable", now)
                if close_res then
                    finalize_close(close_res)
                    return
                end
            end
        end
    end

    local function practice_item_key(item)
        if type(item.item_id) == "number" and item.item_id > 0 then return item.item_id end
        local name = Rule.lower_trim(item.name)
        if name ~= "" then return name end
    end

    local function find_practice_item(item, now)
        local key = practice_item_key(item)
        local entry = key and app.practice_items[key]
        if entry and now <= entry.expires then return entry end
        for _, other in pairs(app.practice_items) do
            if now <= other.expires and Rule.same_item(other.item_id, other.name, item.item_id, item.name) then
                return other
            end
        end
    end

    local function forget_practice_item(item)
        for key, entry in pairs(app.practice_items) do
            if Rule.same_item(entry.item_id, entry.name, item.item_id, item.name) then
                app.practice_items[key] = nil
            end
        end
    end

    local function prune_practice_items(now)
        local count = 0
        for key, entry in pairs(app.practice_items) do
            if now > entry.expires then
                app.practice_items[key] = nil
            else
                count = count + 1
            end
        end
        return count
    end

    local function track_practice_items(items, state, now)
        local count = prune_practice_items(now)
        for _, item in ipairs(items) do
            local key = practice_item_key(item)
            if key and (not state or item.quality >= state.minimum_loot_quality) then
                if not app.practice_items[key] then
                    if count == MAX_PRACTICE_ITEMS then
                        local oldest_key, oldest_at
                        for previous_key, entry in pairs(app.practice_items) do
                            if not oldest_at or entry.expires < oldest_at then
                                oldest_key, oldest_at = previous_key, entry.expires
                            end
                        end
                        app.practice_items[oldest_key] = nil
                    else
                        count = count + 1
                    end
                end
                app.practice_items[key] = {
                    item_id = item.item_id,
                    name = item.name,
                    expires = now + PRACTICE_DELIVERY_SECONDS,
                    state = state,
                }
            end
        end
    end

    local function open_batch(boss, items, now)
        local possession = app.run_mode == "live" and app.state.chain_walk and app:chain_possession(app.state)
        local res = Store.on_loot_opened(app.state, boss, items, now, possession)
        if app.run_mode == "live" and res.loot_event then
            for _, item in ipairs(res.loot_event.items) do forget_practice_item(item) end
        end
        if res.prior_close then finalize_close(res.prior_close) end
        if res.blocked then Client.message(api, "The last claim message is not sent yet. Open this corpse again soon.") end
        if res.open_msg then
            broadcast_open(res.open_msg)
            auto_filter_lm_unusable(res.open_msg, now)
        end
        broadcast_awards(res.awards_to_send)
        sync_saved_db()
        return res
    end

    local function process_raider_item_eval(now)
        if not app.state or not app.state.raider_window then return end
        local rw = app.state.raider_window
        if rw.status == "closed" or rw.status == "filtered_all" then return end
        local cls = (app.run_mode == "demo_raider" and rw.demo_class) or Client.player_class(api)
        local eval_res = Store.evaluate_raider_items(app.state, cls, function(item_id, item_name)
            return Client.read_item_usability_info(api, item_id, item_name)
        end, now)
        for i = 1, #(eval_res.claims_to_send or {}) do
            if not broadcast_claim(eval_res.claims_to_send[i]) then break end
        end
        if eval_res.ready then
            -- The window takes claims only now (an item may have waited for its info). A new writer (after a handoff) has not got
            -- the choices yet. A send that the game just held back waits for the tick: one attempt for each back-off.
            if not app.claim_retry_at then resend_claims(false) end
            refresh_ui()
        elseif rw.status == "waiting_info" then
            refresh_raider_ui(now)
        end
    end

    local function diagnostic()
        local outbox_count = app.live_state and #app.live_state.db.outbox or 0
        local synced = app.live_state and app.live_state.sync_status == "synced" or false
        local role = app.state and app.state.role or "idle"
        local text = Client.diagnostic(api, {
            synced = synced,
            role = role,
            outbox = outbox_count,
            last_error = app.last_error,
            error_context = app.error_context,
            craft_roster = app.run_mode == "live" and app.crafts and app.crafts.roster ~= nil,
            craft_pending = app.live_state and Store.deferred_crafts(app.live_state),
            craft_reason = app.crafts and app.crafts.reason or app.craft_roster_reason,
        })
        Client.message(api, text)
        return text
    end

    -- A local run never shares counters. Sharing starts a new run and ends on stop or reload.
    local function qa_command(value)
        local db = app.live_state and app.live_state.db
        if value == "start" or value == "share" then
            if value == "share" and app.run_mode ~= "live" then
                Client.message(api, "Exit demo or practice mode before sharing QA counts.")
                return
            end
            if value == "share" and not Store.diagnostics_enabled(db) then
                Client.message(api, "Error reports are off. Use /qm qa start for a local run.")
                return
            end
            -- Keep the old samples until the same failure occurs in this run.
            -- Store replaces each sample table on capture. At most eight predate the run.
            app.qa_sharing = value == "share" and {prior = {}} or nil
            if app.qa_sharing and type(db.diagnostic_qa) == "table" then
                for _, sample in pairs(db.diagnostic_qa) do
                    if type(sample) == "table" then app.qa_sharing.prior[sample] = true end
                end
            end
            Client.qa_start(api)
            Client.message(api, app.qa_sharing and "New error reports can include QA counts and total Lua memory. /qm qa stop ends sharing."
                or "QA is running locally. Use /qm qa status to see the counts or /qm qa stop to finish.")
        elseif value == "stop" then
            app.qa_sharing = nil
            Client.qa_stop(api)
            Client.message(api, Client.qa_summary(api))
        elseif value == "status" then
            Client.message(api, Client.qa_summary(api) .. (app.qa_sharing and " Sharing on." or ""))
        elseif value == "reset" then
            app.qa_sharing = nil
            Client.qa_reset()
            if db then db.diagnostic_qa = nil end
            Client.message(api, "QA numbers cleared.")
        else
            Client.message(api, "Use /qm qa start, /qm qa share, /qm qa stop, /qm qa status, or /qm qa reset.")
        end
    end

    local DIAGNOSTICS_OFF_HINT = "Turn error reports off with /qm diagnostics off."

    -- One chat line, once, after the combat and loot gates that the news popup uses.
    local function sync_diagnostics_notice()
        local db = app.live_state and app.live_state.db
        if not db or app.loot_open or db.diagnostics_notice_seen or app.run_mode ~= "live" or not app.news_due
            or Client.now(api) < app.news_due or update_popup_blocked() or live_loot_busy(Client.now(api)) then return end
        db.diagnostics_notice_seen = true
        if Store.diagnostics_enabled(db) then
            Client.message(api, "Linked installers and uploaders send error reports after logout or reload: the addon version, game build, kind of error, source lines, recent game events and general state like combat, group size and open page. No names, chat or items. " .. DIAGNOSTICS_OFF_HINT)
        end
        sync_saved_db()
    end

    local function diagnostics_command(value)
        if not ensure_state() then return end
        local db = app.live_state.db
        if value == "off" or value == "on" then
            Store.set_diagnostics(db, value == "on")
            if value == "off" then app.trail, app.qa_sharing = {}, nil end
            db.diagnostics_notice_seen = true
            sync_saved_db()
        elseif value ~= "status" then
            Client.message(api, "Use /qm diagnostics off, /qm diagnostics on, or /qm diagnostics status.")
            return
        end
        if Store.diagnostics_enabled(db) then
            Client.message(api, "Error reports are on. " .. #(db.diagnostics or {}) .. " saved locally. " .. DIAGNOSTICS_OFF_HINT)
        else
            Client.message(api, "Error reports are off. Turn them on with /qm diagnostics on.")
        end
    end

    local function attach_candidates_if_master(items)
        if app.loot_method ~= "master" then return end
        if not Client.capabilities(api).master_loot then return end
        for i = 1, #(items or {}) do
            local it = items[i]
            if it and it.slot then
                local cands = Client.read_master_loot_candidates(api, it.slot)
                if cands and #cands > 0 then
                    it.candidates = cands
                end
            end
        end
    end

    local function refresh_open_loot_candidates(now)
        if not app.loot_open or app.loot_state ~= app.state or app.loot_method ~= "master" then return end
        if not Client.capabilities(api).master_loot then return end
        local _, items = Client.read_loot_items(api, app.loot_open_seq, Store.loot_scope(app.state))
        local map = {}
        local has_any = false
        for i = 1, #items do
            local it = items[i]
            if it.slot and it.slot_key then
                local cands = Client.read_master_loot_candidates(api, it.slot)
                if cands and #cands > 0 then
                    map[it.slot_key] = cands
                    has_any = true
                end
            end
        end
        if has_any then
            local awards = Store.set_batch_candidates(app.state, map, now)
            broadcast_awards(awards)
        end
    end

    local function close_auxiliary_panels()
        if app.view then
            app.view.settings_open = false
            app.view.strategy_open = false
            app.view.checks_open = false
            app.view.recap_open = false
            app.view.groups_open = false
            app.view.overview_open = false
            Client.method(app.strategy_view and app.strategy_view.panel, "Hide")
            Client.method(app.view.checks_panel, "Hide")
            Client.method(app.view.recap_panel, "Hide")
            Client.method(app.view.groups_panel, "Hide")
            Client.method(app.view.overview_panel, "Hide")
            app.view.guide_open = false
            app.view.records_open = false
            app.view.standings_open = false
            app.view.history_open = false
            app.view.crafts_open = false
            app.view.order_recipe_browse = false
            app.view.orders_open = false
            app.view.order_create = false
            app.view.order_paste = false
            app.view.calendar_open = false
            app.view.calendar_form = nil
            app.view.calendar_confirm, app.view.calendar_manage = nil, nil
            app.view.passport_open = false
            app.view.directory_open = false
            app.view.sub = nil
            Client.method(app.view.sub_panel, "Hide")
        end
    end

    local function send_queued_orders()
        app.send_dismissed = nil
        app.orders_reload_pending = true
        app.orders_hint = nil
        refresh_ui()
    end

    local ORDERS_SEND_DELAY = 3
    local function flush_pending_orders()
        local db = app.live_state and app.live_state.db
        if not ns.WorkOrders or type(db) ~= "table" then return 0 end
        local queued = ns.WorkOrders.flush_pending(db, Client.now(api))
        if queued > 0 then
            app.orders_send_due = app.craft_clock + ORDERS_SEND_DELAY
            if offline_demo_active() then
                app.pages_before_demo.orders_hint = nil
            else
                app.orders_hint = nil
            end
        end
        return queued
    end

    local function resume_orders_send()
        if not app.orders_reload_pending or Client.reload_blocked(api) then return end
        local shown, count, reason, reload_hint = send_prompt_state()
        if app._send_state_ready
            and shown == app._send_shown
            and count == app._send_count
            and reason == app._send_reason
            and reload_hint == app._send_hint
        then
            return
        end
        refresh_ui()
    end

    -- The installer keeps the latest results of the account in the work order
    -- inbox. The same checks as the pasted import apply to it, so a cache that
    -- is missing, old, damaged or of another account changes nothing. A
    -- withdrawal in the cache is the one case that drops private orders. The
    -- game reads the cache and the helper file when the inbox add-on loads, so a
    -- withdrawal that the installer wrote later waits for the next load of the
    -- interface.
    -- The pairing line comes first: an account that recorded its guild
    -- character can start its own pairing here, and the results of the same
    -- epoch follow in the same open.
    local function apply_orders_inbox()
        local db = app.live_state and app.live_state.db
        if not ns.WorkOrders or type(db) ~= "table" then return end
        local payload, _, pairing, epoch, withdrawn, bound, record = Client.read_orders_inbox(api)
        local binding_before = ns.WorkOrders.ensure(db).binding_id
        -- A withdrawal comes first: the orders of an ended binding go before
        -- anything of the inbox is applied. A cache that is only empty, or not
        -- there, never drops anything. The helper file of the inbox names the
        -- withdrawals of this install, and the game does not save it, so a cache
        -- that the game wrote back from an older copy cannot undo them.
        local ended = type(record) == "table" and math.max(record[db.install_id] or 0, record["*"] or 0) or 0
        if ended > 0 then withdrawn = math.max(withdrawn or 0, ended) end
        if withdrawn then ns.WorkOrders.withdraw(db, withdrawn) end
        app.orders_auto = false
        if pairing then
            local paired = ns.WorkOrders.pair(db, pairing, epoch)
            app.orders_auto = paired == true
        end
        local held_before = type(db.orders) == "table" and type(db.orders.snapshot) == "table" and tonumber(db.orders.snapshot.revision) or 0
        if payload then ns.WorkOrders.apply_import(db, payload, {inbox = true, epoch = bound or epoch}) end
        local held_after = type(db.orders) == "table" and type(db.orders.snapshot) == "table" and tonumber(db.orders.snapshot.revision) or 0
        -- A new board of the account is worth an announce to the guild.
        if held_after > held_before and app.orders_gossip then ns.WorkOrders.gossip_announce_soon(app.orders_gossip, app.craft_clock, 1) end
        -- Saved requests go out only when this read started a new link.
        local binding_after = db.orders and db.orders.binding_id
        if binding_after and binding_after ~= binding_before then flush_pending_orders() end
        -- The link can change here, after the calendar was loaded: the commands of an old link must not stay queued.
        Calendar.sync_binding(db)
    end

    -- Once per session, as soon as the account has recorded its guild
    -- character: an account that is not linked yet reads the inbox, so a pairing
    -- of the installer completes at any login or reload with no board opened.
    -- A linked account keeps reading the inbox when the board opens, because the
    -- game reads the cache file only when the inbox add-on loads, and a later
    -- load shows newer results. It still sends the requests that wait.
    function apply_inbox_at_load()
        if app.orders_inbox_checked or app.run_mode ~= "live" or not ns.WorkOrders then return end
        if Client.in_combat(api) then return end
        local db = app.live_state and app.live_state.db
        local id = type(db) == "table" and db.identity or nil
        -- Only a guild character record can pair, so the one read waits for it.
        if type(id) ~= "table" or id.v ~= 1 or id.guild ~= ns.WorkOrders.GUILD then return end
        app.orders_inbox_checked = true
        if not ns.WorkOrders.ensure(db).binding_id then apply_orders_inbox() end
    end

    -- The guild may be told what this member did to an open guild order. The notice is a hint:
    -- it goes out before the reload that sends the command, and a personal order sends nothing.
    local function send_order_notice(command)
        local session = app.crafts
        if not (ns.WorkOrders and app.orders_registered and app.orders_gossip and session and session.roster
            and session.roster.name == ns.WorkOrders.GUILD and type(command) == "table" and command.op ~= "create") then return end
        local body = ns.WorkOrders.notice_body(app.live_state.db, app.orders_gossip, {order_id = command.order_id, action = command.op,
            actor = Crafts.character_name(session.name), command_id = command.id})
        if body then Client.send_board_message(api, body) end
    end

    -- ----- The guild calendar. The data and the commands are in Calendar.lua, the page is in UI.lua. A change is a
    -- command in the saved variables. The reload that follows lets the installer send it. The server decides the result.
    -- The file at login and a courier slot hold the same bytes, so both go through this path.
    local function load_calendar(raw)
        Calendar.load(raw)
        if app.raid_tools and app.raid_tools.clear_plan_cache then app.raid_tools.clear_plan_cache() end
        local db = app.live_state and app.live_state.db
        if type(db) ~= "table" then return end
        Calendar.sync_binding(db)
        Calendar.apply_receipts(db, Client.now(api))
    end

    -- The reload that sent a change is over. The installer answers into the courier slots within seconds, so the game asks for
    -- them, and the page and the event of the change open again.
    local function start_calendar_poll()
        local db = app.live_state and app.live_state.db
        if type(db) ~= "table" then return end
        app.calendar_poll = Calendar.pending_count(db) > 0 and Calendar.poll_new() or nil
        app.calendar_resume = Calendar.take_resume(db, Client.now(api))
    end

    -- The Month view shows the detail only for a chosen day, so the day follows the open event.
    local function follow_event(id)
        local event = id and Calendar.find(id)
        if event and app.view and app.view.calendar_view == "month" then app.view.calendar_day = UI.calendar_local_day(api, event) end
    end

    local function calendar_reload_result(result)
        app.calendar_hint = result == "failed" and "The reload did not start. Type /reload to send your change." or nil
        refresh_ui()
    end

    local function resume_calendar_send()
        calendar_reload_result(Calendar.combat_ended(app, app.live_state.db, Client, api))
    end

    function calendar_model(now)
        if offline_demo_active() then
            local model = app.demo_pages.calendar
            model.now, model.hint, model.form_hint, model.demo = now, app.calendar_hint, app.calendar_form_hint, true
            return model
        end
        local db = app.live_state.db
        local queue = type(db.calendar) == "table" and type(db.calendar.queue) == "table" and db.calendar.queue or {}
        local pending, pending_away, signup_open = {}, {}, {}
        for _, command in ipairs(queue) do
            if type(command) == "table" then
                if command.event_id then pending[command.event_id] = command end
                if command.op == "away" or command.op == "away_remove" then pending_away[#pending_away + 1] = command end
            end
        end
        for _, event in ipairs(Calendar.events()) do signup_open[event.id] = Calendar.signup_open(event, now) end
        -- The banner shows the newest result for one day only.
        local newest = Calendar.results(db)[1]
        if newest and type(newest.at) == "number" and newest.at > 0 and type(now) == "number" and now - newest.at > 86400 then newest = nil end
        return {
            events = Calendar.events(), has_data = Calendar.revision() ~= nil, generated_at = Calendar.generated_at(), now = now,
            linked = Calendar.linked(db), can_create = Calendar.viewer().can_create, pending = pending, pending_count = Calendar.pending_count(db),
            signup_open = signup_open, away = Calendar.away(), pending_away = pending_away, coverage = Calendar.coverage(), hint = app.calendar_hint, form_hint = app.calendar_form_hint,
            reload_wait = app.calendar_reload_pending and "Saved. Reload once to send all changes." or nil,
            poll_notice = Calendar.poll_notice(app.calendar_poll, Calendar.pending_count(db)), can_check = Calendar.can_check(app.calendar_poll, Calendar.pending_count(db)),
            result = newest and {id = newest.id, text = Calendar.result_text(newest)} or nil,
        }
    end

    -- Read one courier slot. A calendar that is newer than the loaded one goes through the path of the file at login.
    local function run_calendar_slot(slot)
        local read = Client.read_calendar_slot(api, slot)
        if read.kind == "missing" then
            Calendar.poll_step(app.calendar_poll, "missing")
        elseif read.kind == "data" and Calendar.newer(read.raw) then
            load_calendar(read.raw)
            -- Only an open day follows the event. After Back the Month grid stays.
            if app.view and app.view.calendar_day then follow_event(app.view.calendar_selected) end
        end
        refresh_ui()
    end

    -- One step of the poll. It runs on the tick of the addon, so the guard of the tick protects it.
    local function run_calendar_poll()
        local poll, db = app.calendar_poll, app.live_state and app.live_state.db
        if not poll or type(db) ~= "table" or (poll.kind ~= "waiting" and poll.kind ~= "combat") then return end
        local before = poll.kind
        local slot = Calendar.poll_step(poll, "tick", app.craft_clock, Calendar.pending_count(db), Client.reload_blocked(api))
        if slot then run_calendar_slot(slot) elseif poll.kind ~= before then refresh_ui() end
    end

    -- A signup closes and an event ends with the clock. The open Events page draws again when one of them changes.
    local function refresh_calendar_clock(now)
        if not (app.view and app.view.calendar_open) then app.calendar_stamp = nil; return end
        local flags = {}
        for _, event in ipairs(Calendar.events()) do
            flags[#flags + 1] = (Calendar.signup_open(event, now) and "o" or "c") .. ((event.ends_at or 0) > now and "u" or "e")
        end
        local stamp = table.concat(flags)
        local changed = app.calendar_stamp ~= nil and app.calendar_stamp ~= stamp
        app.calendar_stamp = stamp
        if changed then refresh_ui() end
    end

    -- The page and the event of the change open again after the reload.
    local function resume_calendar_page()
        local resume = app.calendar_resume
        if not resume or app.run_mode ~= "live" then return end
        open_window()
        if not app.view then return end
        app.calendar_resume = nil
        app.handle_action("open_calendar")
        if resume.event_id and Calendar.find(resume.event_id) then
            app.view.calendar_selected = resume.event_id
            follow_event(resume.event_id)
        end
        refresh_ui()
    end

    local CALENDAR_REFUSALS = {
        not_linked = "The Tiger app is still linking your account. Try again after your next reload.",
        queue_full = "Too many changes are waiting. Type /reload, then try again.",
        pending = "Your last change to this event is still waiting. Try again after it shows.",
        invalid_command = "Check the details and try again.",
        sequence_exhausted = "The queue cannot accept more changes.",
    }

    local function queue_calendar(spec)
        if offline_demo_active() then
            local message = "Demo mode. Real data does not change."
            if app.view.calendar_form then app.calendar_form_hint = message else app.calendar_hint = message end
            refresh_ui()
            return
        end
        local command, reason = Calendar.queue(app.live_state.db, spec)
        if not command then
            local text = CALENDAR_REFUSALS[reason] or "Check the details and try again."
            if app.view and app.view.calendar_form then app.calendar_form_hint = text else app.calendar_hint = text end
            refresh_ui()
            return nil
        end
        app.calendar_form_hint = nil
        if app.view then
            app.view.calendar_form, app.view.calendar_confirm = nil, nil
        end
        -- The reload clears the window. The page and the event come back after it.
        Calendar.set_resume(app.live_state.db, command.event_id, Client.now(api))
        app.send_dismissed = nil
        app.calendar_reload_pending = true
        calendar_reload_result("ready")
    end

    local function calendar_find(id)
        if not id then return nil end
        if not offline_demo_active() then return Calendar.find(id) end
        for _, event in ipairs(app.demo_pages.calendar.events) do
            if event.id == id then return event end
        end
    end

    local function calendar_selected_event()
        return calendar_find(app.view and app.view.calendar_selected)
    end

    -- The form values become one command. A field that is empty stays out of an edit.
    local function calendar_submit(values)
        local view, form = app.view, app.view and app.view.calendar_form
        if not form then return end
        local function trimmed(i) return type(values[i]) == "string" and values[i]:match("^%s*(.-)%s*$") or "" end
        local event = calendar_find(form.event_id)
        if form.mode == "create" and trimmed(1) == "" then
            app.calendar_form_hint = "Give the event a title."
            refresh_ui()
            return
        end
        local today, now_clock = Calendar.guild_now(api.date, Client.now(api))
        if form.mode ~= "edit" then
            local day = form.mode == "away" and form.from or form.date
            if not Calendar.selectable_date(day, today) or (form.mode == "away" and (not Calendar.selectable_date(form.to, today) or form.to < day)) then
                app.calendar_form_hint = "Select the days first."
                refresh_ui()
                return
            end
            if form.mode ~= "away" and not Calendar.picker_time(form.hour, form.minute, form.pm) then
                app.calendar_form_hint = "Select the new start time."
                refresh_ui()
                return
            end
            if form.mode ~= "away" and not Calendar.selectable_time(day, Calendar.picker_time(form.hour, form.minute, form.pm), today, now_clock) then
                app.calendar_form_hint = "Select a start time in the future."
                refresh_ui()
                return
            end
        end
        local spec
        if form.mode == "create" then
            spec = {op = "create", kind = form.kind, title = trimmed(1), date = form.date, time = Calendar.picker_time(form.hour, form.minute, form.pm),
                notes = trimmed(2) ~= "" and trimmed(2) or nil, duration_minutes = form.duration}
            if form.kind == "raid" then spec.raid_size = form.size end
            -- Only a ticked box is sent: a raid is not optional unless the officer says so.
            if form.kind == "raid" and form.optional then spec.optional = true end
            if form.kind == "battleground" or form.kind == "general" then spec.capacity = form.capacity end
        elseif form.mode == "edit" and event then
            spec = {op = "edit", event_id = event.id, version = event.version}
            if trimmed(1) ~= "" and trimmed(1) ~= (event.title:gsub("||", "|")) then spec.title = trimmed(1) end
            if trimmed(2) ~= "" then spec.notes = trimmed(2) end
            local limit = form.capacity
            if limit and limit ~= (event.capacity or 0) then spec.capacity = limit end
            if event.kind == "raid" and not event.unofficial and (form.optional == true) ~= (event.optional == true) then spec.optional = form.optional == true end
            if spec.title == nil and spec.notes == nil and spec.capacity == nil and spec.optional == nil then
                app.calendar_form_hint = "Nothing changed."
                refresh_ui()
                return
            end
        elseif form.mode == "reschedule" and event then
            spec = {op = "reschedule", event_id = event.id, version = event.version, date = form.date, time = Calendar.picker_time(form.hour, form.minute, form.pm)}
        elseif form.mode == "away" then
            spec = {op = "away", from = form.from, to = form.to, reason = form.reason}
        end
        if not spec then
            view.calendar_form = nil
            refresh_ui()
            return
        end
        queue_calendar(spec)
    end

    local function open_calendar_form(mode, event_id)
        local view = app.view
        local kinds = offline_demo_active() and app.demo_pages.calendar.can_create or Calendar.viewer().can_create
        local today, now_clock = Calendar.guild_now(api.date, Client.now(api))
        local event = calendar_find(event_id)
        local day = event and event.day and Calendar.selectable_date(event.day, today) and event.day or today
        local default_clock
        if mode == "create" then day, default_clock = Calendar.next_slot(today, now_clock) end
        local _, clock = Calendar.clock(event)
        if mode == "create" then clock = default_clock end
        local clock_hour, clock_minute = clock and tonumber(clock:sub(1, 2)), clock and tonumber(clock:sub(4, 5))
        view.calendar_form = {mode = mode, event_id = event_id, fresh = true, kind = kinds[1] or "dungeon", size = 10,
            reason = "other", duration = (kinds[1] == "raid" and 180 or 120), capacity = mode == "edit" and event and (event.capacity or 0) or 0, today = today, strip_start = Calendar.add_days(today, math.max(0, math.min(84, Calendar.days_between(today, day) or 0))) or today, date = day,
            hour = clock_hour and ((clock_hour - 1) % 12 + 1) or nil,
            minute = clock_minute, pm = clock_hour and clock_hour >= 12 or nil, optional = mode == "edit" and event and event.optional == true or false}
        if clock_hour and clock_hour < 12 then view.calendar_form.pm = false end
        view.calendar_confirm, view.calendar_manage = nil, nil
        app.calendar_form_hint, app.calendar_hint = nil, nil
        refresh_ui()
    end

    local function handle_calendar_action(kind, a, b)
        local view = app.view
        -- Any other action closes the Manage menu, so the menu never covers the page after a click elsewhere.
        if kind ~= "calendar_manage" then view.calendar_manage = nil end
        if kind == "calendar_view" and (a == "list" or a == "month") then
            view.calendar_view, view.calendar_day, view.calendar_manage = a, nil, nil
            if not offline_demo_active() then app.live_state.db.ui.calendar_view = a end
        elseif kind == "calendar_month" and type(a) == "number" then
            local today = type(api.date) == "function" and api.date("%Y-%m", Client.now(api)) or nil
            local next_month = Calendar.month_add(view.calendar_month, a)
            if today and next_month and next_month >= today and next_month <= Calendar.month_add(today, 2) then view.calendar_month = next_month end
        elseif kind == "calendar_today" then
            view.calendar_month = type(api.date) == "function" and api.date("%Y-%m", Client.now(api)) or view.calendar_month
        elseif kind == "calendar_picker" and view.calendar_form then
            local f = view.calendar_form
            if a == "strip" then
                local offset = math.max(0, math.min(84, (Calendar.days_between(f.today, f.strip_start) or 0) + b))
                f.strip_start = Calendar.add_days(f.today, offset)
            elseif a == "day" and Calendar.selectable_date(b, f.today) then
                if f.mode == "away" then
                    if not f.from or f.to ~= f.from or b < f.from then f.from, f.to = b, b else f.to = b end
                else f.date = b end
            elseif a == "hour" then f.hour = ((f.hour or 7) - 1 + b) % 12 + 1
            elseif a == "minute" then f.minute = b
            elseif a == "pm" then f.pm = b end
        elseif kind == "calendar_day" then
            view.calendar_manage = nil
            if a and b then
                view.calendar_day, view.calendar_selected, view.calendar_offset = a, b, 0
            elseif not a then
                view.calendar_day = nil
            end
        elseif kind == "calendar_select" and a then
            view.calendar_selected, view.calendar_confirm, view.calendar_roster_offset = a, nil, 0
        elseif kind == "calendar_scroll" and type(a) == "number" then
            view.calendar_offset = math.max(0, (view.calendar_offset or 0) + a)
        elseif kind == "calendar_roster_scroll" and type(a) == "number" then
            view.calendar_roster_offset = math.max(0, (view.calendar_roster_offset or 0) + a)
        elseif kind == "calendar_check" then
            if offline_demo_active() then return end
            -- Nothing is read in combat, so the last slot stays for later and the button stays.
            local slot = app.calendar_poll and not Client.reload_blocked(api) and Calendar.poll_step(app.calendar_poll, "check")
            if slot then run_calendar_slot(slot) end
        elseif kind == "calendar_dismiss" then
            if offline_demo_active() then return end
            local newest = Calendar.results(app.live_state.db)[1]
            if newest then Calendar.dismiss(app.live_state.db, newest.id) end
        elseif kind == "calendar_form" then
            open_calendar_form(a, nil)
            return
        elseif kind == "calendar_form_close" then
            view.calendar_form, app.calendar_form_hint = nil, nil
        elseif kind == "calendar_choose" and view.calendar_form then
            if a == "kind" then view.calendar_form.kind, view.calendar_form.duration = b, b == "raid" and 180 or 120 elseif a == "size" then view.calendar_form.size = b elseif a == "reason" then view.calendar_form.reason = b elseif a == "duration" then view.calendar_form.duration = b elseif a == "capacity" then view.calendar_form.capacity = b
            elseif a == "optional" then view.calendar_form.optional = not view.calendar_form.optional end
            view.calendar_form.fresh = false
        elseif kind == "calendar_away_scroll" and view.calendar_form and view.calendar_form.mode == "away" then
            view.calendar_away_offset = math.max(0, (view.calendar_away_offset or 0) - a)
        elseif kind == "calendar_away_remove" and type(a) == "string" then
            queue_calendar({op = "away_remove", notice_id = a})
            return
        elseif kind == "calendar_submit" and type(a) == "table" then
            calendar_submit(a)
            return
        else
            local event = calendar_selected_event()
            if not event then return end
            app.calendar_hint = nil
            if kind == "calendar_signup" then
                local option = event.options[a]
                -- A button that the page drew before the cutoff can still be on screen.
                if option and not Calendar.signup_open(event, Client.now(api)) then
                    app.calendar_hint = "Sign-ups are closed."
                    refresh_ui()
                    return
                end
                if option then queue_calendar({op = "signup", event_id = event.id, option = option.id}) end
                return
            elseif kind == "calendar_withdraw" then
                queue_calendar({op = "withdraw", event_id = event.id})
                return
            elseif kind == "calendar_away_day" and event.day then
                queue_calendar({op = "away", from = event.day, to = event.day, reason = "other"})
                return
            elseif kind == "calendar_manage" then
                if view.calendar_manage == event.id then
                    view.calendar_manage = nil
                elseif event.can_edit or event.can_cancel then
                    view.calendar_manage = event.id
                end
            elseif kind == "calendar_edit" and event.can_edit then
                open_calendar_form("edit", event.id)
                return
            elseif kind == "calendar_move" and event.can_edit then
                open_calendar_form("reschedule", event.id)
                return
            elseif kind == "calendar_cancel" and event.can_cancel then
                view.calendar_confirm = event.id
            elseif kind == "calendar_cancel_close" then
                view.calendar_confirm = nil
            elseif kind == "calendar_cancel_confirm" and view.calendar_confirm == event.id then
                queue_calendar({op = "cancel", event_id = event.id, version = event.version})
                return
            end
        end
        refresh_ui()
    end

    local function open_crafts(query)
        if app.run_mode ~= "live" and not offline_demo_active() then
            Client.message(api, "Exit demo or practice mode to open Professions.")
            return
        end
        if not offline_demo_active() then current_crafts() end
        open_window()
        if not app.view then return end
        local already_open = app.view.crafts_open and not app.view.sub
        close_auxiliary_panels()
        app.view.crafts_open = true
        if query ~= nil then
            app.view:set_craft_query(query)
        elseif already_open then
            app.view:clear_craft_search()
        end
        refresh_ui()
    end

    local function replay_raid_presence(state)
        for _, member in ipairs(state.raid_members) do
            local presence = app.raid_presence[Rule.lower_trim(member.name)]
            if presence then Store.on_remote_presence(state, presence.msg, member.name, presence.at) end
        end
    end

    local function read_roster()
        local in_raid, members, info = Client.read_roster(api)
        if not in_raid and app.last_roster_info and app.last_roster_info.in_raid then
            app.raid_presence = {}
            app.presence_retry_at = nil
            app.strategy_shown = nil
        end
        app.last_roster_info = info
        app.loot_method = info.loot_method
        return members, info
    end

    local function roster_changed(state, members, info)
        if #members ~= #state.raid_members then return true end
        local previous = {}
        for _, member in ipairs(state.raid_members) do previous[Rule.lower_trim(member.name)] = member end
        for _, member in ipairs(members) do
            local key = Rule.lower_trim(member.name)
            local old = previous[key]
            if not old or old.class ~= member.class or old.zone ~= member.zone or old.online ~= member.online
                or state.member_ranks[key] ~= info.member_ranks[key]
            then
                return true
            end
        end
        return false
    end

    local function sync_live_roster(members, info, now, force, only_if_changed)
        local live = app.live_state
        local was_in_raid = live.in_raid
        local changed = not only_if_changed or not was_in_raid or roster_changed(live, members, info)
        local role, writer = live.role, live.authorized_writer
        broadcast_handoff(Store.sync_role(live, info, now))
        if info.in_raid then
            if changed or writer ~= live.authorized_writer then
                local before = {}
                for _, member in ipairs(live.raid_members) do before[Rule.lower_trim(member.name)] = true end
                for _, member in ipairs(members) do
                    if not before[Rule.lower_trim(member.name)] then
                        live.presence_sent = false
                        if live.chain_walk and live.role == "deciding" then app.chain_resync_pending = true end
                        break
                    end
                end
                if writer ~= live.authorized_writer then live.presence_sent = false end
            end
            send_presence_if_needed()
            if changed or role ~= live.role or writer ~= live.authorized_writer then
                local _, awards = Store.on_roster_update(live, members, now, force)
                broadcast_awards(awards)
            end
            if app.state == live and app.run_mode == "live" and not live.claim_window and live.db.open_claims then
                local open, closed = Store.resume_claims(live, now)
                if open then broadcast_open(open) end
                if closed then finalize_close(closed) end
                if (open or closed) and live.db.ui.auto_open ~= false then app.show_loot_master() end
            end
            if (only_if_changed or not was_in_raid)
                and not (live.claim_window and live.claim_window.status == "open")
            then
                replay_raid_presence(live)
            end
        else
            Store.on_roster_update(live, {}, now)
            app:night_sync(now)
        end
        sync_saved_db()
    end

    local DEMO_PAGE_FIELDS = {
        "calendar_view", "calendar_day", "calendar_month", "calendar_selected", "calendar_offset",
        "calendar_roster_offset", "calendar_away_offset", "craft_query", "craft_mode", "craft_browse_all",
        "craft_profession", "craft_category", "craft_sort", "craft_online_only", "craft_selected",
        "craft_scroll", "craft_category_scroll", "craft_detail_profession", "craft_detail_scroll", "order_scope", "order_selected",
        "order_offset", "order_reagent_offset",
    }

    local function apply_all_hud_styles(persist)
        if app.strategy_view and app.strategy_view.apply_hud_style then
            app.strategy_view:apply_hud_style(persist)
        end
        if app.raid_tools and app.raid_tools.apply_hud_style then
            app.raid_tools:apply_hud_style()
        end
    end

    local function start_demo_pages(now)
        app.demo_pages = Demo.pages(now, api)
        app.state.db.modules = {}
        for _, module in ipairs(Store.MODULES) do
            Store.set_module(app.state.db, module.name, Store.module_enabled(app.live_state.db, module.name))
        end
        local live_ui = app.live_state and app.live_state.db and app.live_state.db.ui
        local demo_ui = app.state and app.state.db and app.state.db.ui
        if live_ui and demo_ui then
            demo_ui.scale = live_ui.scale
            demo_ui.raid_scale = live_ui.raid_scale
            demo_ui.hud_bg = live_ui.hud_bg
            demo_ui.font_face = live_ui.font_face
            demo_ui.hud_outline = live_ui.hud_outline
            demo_ui.window_bg = {}
            if type(live_ui.window_bg) == "table" then
                for _, key in ipairs(Store.HUD_WINDOWS) do
                    if type(live_ui.window_bg[key]) == "number" then demo_ui.window_bg[key] = live_ui.window_bg[key] end
                end
            end
        end
        app.pages_before_demo = {calendar_hint = app.calendar_hint, orders_hint = app.orders_hint}
        app.calendar_hint, app.calendar_form_hint, app.orders_hint = nil, nil, nil
        local view = app.view
        if not view then return end
        app.pages_before_demo.has_view = true
        for _, key in ipairs(DEMO_PAGE_FIELDS) do app.pages_before_demo[key] = view[key] end
        view:clear_craft_search()
        view.calendar_view, view.calendar_day, view.calendar_month, view.calendar_selected = "list", nil, nil, nil
        view.calendar_offset, view.calendar_roster_offset, view.calendar_away_offset = 0, 0, 0
        view.order_scope, view.order_selected, view.order_offset, view.order_reagent_offset = "available", nil, 0, 0
    end

    local function exit_session(resume_live, switching)
        if app.run_mode == "live" then return false end
        if rehearsal_active() then
            finalize_close(Store.close_claim_window(app.state, "manual", Client.now(api)))
        end
        if offline_demo_active() then
            local before, view = app.pages_before_demo, app.view
            app.demo_pages, app.pages_before_demo = nil, nil
            if before and view then
                view:restore_position(app.live_state.db.ui)
                view:restore_scale(app.live_state.db.ui.scale)
                view.calendar_form, view.calendar_confirm, view.calendar_manage = nil, nil, nil
                view.order_recipe, view.order_recipe_name, view.order_recipe_data, view.order_crafters = nil, nil, nil, nil
                view.order_create = false
                view:clear_craft_search()
                if before.has_view then
                    view:set_craft_query(before.craft_query or "")
                    for _, key in ipairs(DEMO_PAGE_FIELDS) do view[key] = before[key] end
                else
                    view.calendar_view, view.calendar_day, view.calendar_month, view.calendar_selected = nil, nil, nil, nil
                    view.calendar_offset, view.calendar_roster_offset, view.calendar_away_offset = 0, 0, 0
                    view.order_scope, view.order_selected = nil, nil
                    view.order_offset, view.order_reagent_offset = 0, 0
                end
            end
            app.resume_demo_reloads = app.calendar_reload_pending or app.orders_reload_pending
            if before then app.calendar_hint, app.orders_hint = before.calendar_hint, before.orders_hint end
            app.calendar_form_hint = nil
            app.demo_strategies = nil
            app.demo_strategy_shown = nil
            if app.strategy_view then
                local sview, previous = app.strategy_view, app.strategy_before_demo
                Client.method(sview.frame, "Hide")
                sview.selected, sview.waiting = nil, nil
                sview.night, sview.boss_index = nil, 1
                if previous then
                    Client.method(sview.frame, "ClearAllPoints")
                    Client.method(sview.frame, "SetPoint", previous.point or "LEFT", api.UIParent, previous.point or "LEFT", previous.x or 24, previous.y or 60)
                    Client.method(sview.frame, "SetSize", previous.width or 320, previous.height or 340)
                    Client.method(sview.frame, "SetScale", previous.scale or 1)
                    UI.refresh_borders()
                    local enabled = Store.module_enabled(app.live_state.db, "strategy")
                    if enabled then
                        sview.selected, sview.waiting = previous.selected, previous.waiting
                        app.strategy_pick = previous.pick
                    end
                    sview:set_locked(previous.locked)
                    sview:set_bg(previous.bg)
                    sview:set_font_px(previous.font_px)
                    sview:set_font_face(previous.font_face)
                    sview:render()
                    if enabled and previous.shown then Client.method(sview.frame, "Show") end
                end
                app.strategy_before_demo = nil
                if sview.panel then Client.method(sview.panel, "Hide") end
            end
            if app.view then app.view.strategy_open = false end
        end
        if app.active_flight then
            app.active_flight.check_failed = true
            app.active_flight.demo_interrupted = true
        end
        local was_demo_exit = offline_demo_active()
        set_session("live", app.live_state)
        if was_demo_exit then
            if app.raid_tools then
                if Client.in_combat(api) or not app.raid_tools:scale_frames(UI.raid_window_scale(api, app.live_state.db.ui)) then
                    app.raid_tools.pending_scale_restore = true
                else
                    app.raid_tools.pending_scale_restore = nil
                end
            end
            apply_all_hud_styles(false)
        end
        app.demo_schedule = nil
        app.demo_opened_at = nil
        app.demo_batch_id = nil
        if app.claim_view then app.claim_view:hide() end
        if app.claim_retry then app.claim_retry:hide() end
        if resume_live ~= false then
            local members, info = read_roster()
            sync_live_roster(members, info, Client.now(api), false, true)
            refresh_ui()
        end
        if not switching then
            app.on_flight_event(false)
        end
        return true
    end

    local function start_rehearsal(mode, data, members, info, now)
        local state = assert(Store.init(nil, data, {
            now = now,
            addon_version = Client.ADDON_VERSION,
            minimum_loot_quality = mode == "practice_loot" and 2 or nil,
        }))
        state.presence_sent = app.live_state.presence_sent
        state.handoff_writer = app.live_state.handoff_writer
        state.handoff_from = app.live_state.handoff_from
        state.takeover_active = app.live_state.takeover_active
        Store.sync_role(state, info, now)
        Store.on_roster_update(state, members, now, true)
        for key, presence in pairs(app.live_state.addon_presence) do
            state.addon_presence[key] = presence
        end
        replay_raid_presence(state)
        set_session(mode, state)
        send_presence_if_needed()
    end

    -- In a scheduled raid a corpse with real raid loot (epic or prized) is never practice: it must save.
    local function stop_practice_for_real_loot(now)
        if not app.practice_loot or not Store.has_policy_raid(app.live_state, now) then return end
        local prized = app.live_state.data and app.live_state.data.prized or {}
        local _, items = Client.read_loot_items(api, app.loot_open_seq, Store.loot_scope(app.live_state))
        for _, item in ipairs(items) do
            if item.quality >= 4 or Rule.is_prized(item.name, item.item_id, prized, item.quality) then
                app.practice_loot = false
                if app.run_mode == "practice_loot" then exit_session(false) end
                Client.message(api, "Practice mode ended. The addon now records raid loot.")
                return
            end
        end
    end

    local function start_practice(members, info, now)
        local data = Demo.build_session_data(now, members, app.live_state.data, "Practice loot")
        start_rehearsal("practice_loot", data, members, info, now)
    end

    local function set_practice(enabled)
        if not ensure_state() then return end
        if enabled and refuse_if_live_loot_busy() then return end
        app.practice_loot = enabled
        if not enabled then
            if app.run_mode == "practice_loot" then exit_session() end
        elseif app.run_mode ~= "practice_loot" then
            local members, info = read_roster()
            local exited = exit_session(false, true)
            local now = Client.now(api)
            sync_live_roster(members, info, now, false, true)
            if is_active_writer(info) then
                start_practice(members, info, now)
            elseif exited then
                app.on_flight_event(false)
            end
        end
        Client.message(api, enabled and "Practice loot on. Uncommon or better. No loot records." or "Practice loot is off.")
        refresh_ui()
    end

    local function start_live_test()
        if not ensure_state() then return end
        if refuse_if_live_loot_busy() then return end
        local members, info = read_roster()
        local refusal = not info.in_raid and "Join a raid to run a dry run."
            or not is_active_writer(info) and "Only the active loot master can run a dry run."
        if refusal then
            Client.message(api, refusal)
            refresh_ui()
            return
        end
        if app.run_mode == "live_test" then
            if app.view then app.view:hide() end
            app.show_loot_master()
            return
        end
        local now = Client.now(api)
        exit_session(false, true)
        sync_live_roster(members, info, now, false, true)
        local fixture = Demo.build_live_test(now, members, app.live_state.data)
        app.practice_loot = false
        start_rehearsal("live_test", fixture.data, members, info, now)
        local batch_id = "dry-" .. tostring(now) .. "-" .. next_msg_id("b")
        for i, item in ipairs(fixture.items) do
            item.slot_key = batch_id .. ":" .. tostring(i)
        end
        close_auxiliary_panels()
        open_batch(fixture.boss, fixture.items, now)
        if app.view then app.view:hide() end
        app.show_loot_master()
    end

    local function refresh_roster(force)
        if app.clear_roster_values then app.clear_roster_values() end
        if not sync_active(false) or not ensure_state() then return end
        local now = Client.now(api)
        local members, info = read_roster()
        if offline_demo_active() then
            if not info.in_raid and app.live_state.in_raid then
                sync_live_roster(members, info, now, force)
            end
            return
        end
        local exited_rehearsal = false
        if rehearsal_active() then
            if is_active_writer(info) then
                Store.on_roster_update(app.state, members, now, force)
                refresh_open_loot_candidates(now)
                refresh_ui()
                return
            end
            exited_rehearsal = exit_session(false, true)
        end
        sync_live_roster(members, info, now, force)
        if app.practice_loot and is_active_writer(info) and not live_loot_busy(now) then
            start_practice(members, info, now)
        else
            refresh_open_loot_candidates(now)
        end
        refresh_ui()
        if exited_rehearsal and app.run_mode == "live" then
            app.on_flight_event(false)
        end
    end

    local function save_strategy_session()
        local view = app.strategy_view
        if not view then return end
        local frame = view.frame
        local point, _, _, x, y = Client.method(frame, "GetPoint")
        app.strategy_before_demo = {point = point, x = x, y = y,
            width = Client.method(frame, "GetWidth"), height = Client.method(frame, "GetHeight"),
            scale = Client.method(frame, "GetScale"), locked = view.locked,
            bg = view.bg, font_px = view.font_px, font_face = view.font_face,
            selected = view.selected, waiting = view.waiting, pick = app.strategy_pick,
            shown = Client.method(frame, "IsShown")}
    end

    -- The Exit demo button and /qm demo off end the demo the same way: the made-up timers, checks and
    -- Raid Tools pages go, and the hub shows only the pages this player has outside the demo
    -- (no Groups page when the player is not in a raid).
    local function end_demo()
        Client.hide_item_tooltip(api)
        app.demo_ledger_raw = nil
        exit_session()
        if app.raid_tools then
            app.raid_tools.state, app.raid_tools.check, app.raid_tools.own = RaidTools.new_state(), nil, nil
            app.raid_tools.gear, app.raid_tools.addons, app.raid_tools.cd_demo_roster = nil, nil, nil
            -- The made-up cooldown bars of the demo go too, so their names do not stay in the Healers view.
            app.raid_tools.cds, app.raid_tools.healer_cache = {}, nil
            if app.raid_tools.recap then
                app.raid_tools.recap.pick = nil
                app.raid_tools.recap.open = {}
                app.raid_tools.recap.scroll = 0
                app.raid_tools.recap.dscroll = 0
                app.raid_tools.recap.cached_lines = nil
            end
            app.raid_tools:render_recap()
        end
        if app.view then app.view.checks_open, app.view.recap_open, app.view.groups_open, app.view.overview_open = false, false, false, false end
        refresh_ui()
    end

    local function start_demo()
        if not ensure_state() then return end
        if refuse_if_live_loot_busy() then return end
        exit_session(false, true)
        app.practice_loot = false
        local now = Client.now(api)
        local ts = now > 0 and now or 1795651300
        local fixture = Demo.build(ts)
        app.demo_ledger_raw = Demo.ledger(ts)
        local demo_state = assert(Store.init(nil, fixture.data, { seed_time = 999, addon_version = Client.ADDON_VERSION }))
        Store.set_role(demo_state, "demo", fixture.self_name or "Alder Stone", true)
        Store.on_roster_update(demo_state, fixture.roster, ts, true)
        for i = 1, #(fixture.simulated_presence or {}) do
            local p = fixture.simulated_presence[i]
            Store.on_remote_presence(demo_state, { addon_version = p.addon_version, has_data = p.has_data }, p.sender, ts)
        end
        local open_res = Store.on_loot_opened(demo_state, fixture.boss, fixture.items, ts)
        local schedule = {}
        for i = 1, #(fixture.simulated_claims or {}) do
            local sc = fixture.simulated_claims[i]
            schedule[i] = {
                delay = sc.delay,
                sender = sc.sender,
                slot_key = sc.slot_key,
                choice = sc.choice,
                reason = sc.reason or "",
                sent = false,
            }
        end
        save_strategy_session()
        set_session("demo_lm", demo_state)
        start_demo_pages(ts)
        app.demo_strategies = Demo.strategies(Client.player_name(api))
        app.demo_schedule = schedule
        app.demo_opened_at = ts
        app.demo_batch_id = open_res.open_msg and open_res.open_msg.batch_id or fixture.batch_id
        close_auxiliary_panels()
        if app.view then app.view:hide() end
        app.show_loot_master()
        if app.raid_tools then app.raid_tools:render_recap() end
    end

    local function start_recap_demo()
        if not ensure_state() then return end
        if not offline_demo_active() then start_demo() end
        if not offline_demo_active() then return end
        if app.raid_tools and app.raid_tools.open_pull then
            app.raid_tools:open_pull(1)
        else
            app.handle_action("open_recap")
        end
    end

    local function start_raider_demo()
        if not ensure_state() then return end
        if refuse_if_live_loot_busy() then return end
        exit_session(false, true)
        app.practice_loot = false
        local now = Client.now(api)
        local ts = now > 0 and now or 1795651300
        local cls = Client.player_class(api)
        if cls == "" then cls = "WARRIOR" end
        local fixture = Demo.build_raider(ts, cls)
        app.demo_ledger_raw = Demo.ledger(ts)
        local demo_state = assert(Store.init(nil, nil, { seed_time = 998, addon_version = Client.ADDON_VERSION }))
        Store.set_role(demo_state, "demo_raider", fixture.leader, true)
        demo_state.raid_members = Demo.build(ts).roster
        assert(Store.on_remote_open(demo_state, fixture.open_msg, fixture.leader, ts))
        demo_state.raider_window.demo_class = cls
        demo_state.raider_window.demo_awards = fixture.awards
        save_strategy_session()
        set_session("demo_raider", demo_state)
        start_demo_pages(ts)
        app.demo_strategies = Demo.strategies(Client.player_name(api))
        app.demo_schedule = nil
        app.demo_opened_at = ts
        app.demo_batch_id = fixture.open_msg.batch_id
        close_auxiliary_panels()
        if app.view and app.view:is_shown() then app.view:hide() end
        process_raider_item_eval(ts)
        refresh_ui()
    end

    local function run_demo_schedule(now)
        if app.run_mode ~= "demo_lm" or not app.demo_schedule then return end
        local cw = app.state and app.state.claim_window or nil
        if not cw or cw.status ~= "open" then return end
        local changed = false
        for i = 1, #app.demo_schedule do
            local item = app.demo_schedule[i]
            if not item.sent and now >= (app.demo_opened_at + item.delay) then
                item.sent = true
                if app.state.self_name and Rule.lower_trim(item.sender) == Rule.lower_trim(app.state.self_name) then
                    local existing = cw.claims_by_slot[item.slot_key]
                        and cw.claims_by_slot[item.slot_key][Rule.lower_trim(item.sender)]
                    if not existing then
                        local ok, close_res = Store.set_lm_claim(app.state, item.slot_key, item.choice, item.reason, now)
                        if ok then changed = true end
                        if close_res then finalize_close(close_res); break end
                    end
                else
                    local ok, close_res = Store.on_remote_claim(app.state, {
                        kind = "claim",
                        batch_id = app.demo_batch_id,
                        slot_key = item.slot_key,
                        choice = item.choice,
                        reason = item.reason,
                    }, item.sender, now)
                    if ok then changed = true end
                    if close_res then finalize_close(close_res); break end
                end
            end
        end
        if changed then refresh_ui() end
    end

    local function give_active_item(slot_key)
        local rec = slot_key and app.state.night_by_slot[slot_key] or nil
        if not rec then return end
        if not Store.is_active_item(app.state, slot_key) then
            app.action_hint = "Give the earlier item first."
            refresh_ui()
            return
        end
        if rec.status ~= "give_to" or not rec.winner then return end
        local copy = Store.chain_copy(app.state, rec.slot_key)
        if rec.winner_online == false and not copy then
            app.action_hint = "Wait for the winner to reconnect."
            refresh_ui()
            return
        end
        local now = Client.now(api)
        local recipient = (copy and rec.winner_online == false) and app.state.self_name or rec.winner

        if app.run_mode == "demo_lm" or app.run_mode == "live_test" then
            app.action_hint = ""
            Store.on_item_given(app.state, {
                item_id = rec.item_id,
                name = rec.name,
                to = rec.winner,
                how = "master_loot",
                slot_key = rec.slot_key,
            }, now)
            refresh_ui()
            return
        end

        if app.state.role ~= "deciding" then return end

        if not app.loot_open or app.loot_state ~= app.state then
            app.action_hint = "Open the loot window first."
            refresh_ui()
            return
        end

        local slot, source_slot_key
        if copy then
            slot, source_slot_key = Client.find_chain_loot_slot(api, copy, app.loot_open_seq,
                Store.loot_scope(app.state), app.state.data.raid.id, app.state.chain_walk.copies)
            for _, pending in pairs(app.pending_ml) do
                if pending.state == app.state and now - pending.at <= DELIVERY_CONFIRM_SECONDS and
                    pending.item_id == rec.item_id
                then return end
            end
        else
            local keyed_by_source
            slot, keyed_by_source = Client.find_loot_slot(api, rec.slot_key, rec.item_id, rec.name, app.loot_open_seq, Store.loot_scope(app.state))
            source_slot_key = keyed_by_source and rec.slot_key or nil
        end
        if not slot then
            app.action_hint = copy and "Cannot identify this Bough. Reopen the loot window." or "Item is not in the loot window."
            refresh_ui()
            return
        end

        local caps = Client.capabilities(api)
        if not caps.master_loot then
            app.action_hint = "Give the item in the loot window."
            refresh_ui()
            return
        end

        local chars = app.state.data and app.state.data.characters or nil
        local cand_idx = Client.find_master_loot_candidate(api, slot, recipient, chars)
        if not cand_idx then
            app.action_hint = recipient .. " cannot receive this item."
            refresh_ui()
            return
        end

        local gave_ok = Client.give_master_loot(api, slot, cand_idx)
        if not gave_ok then
            app.action_hint = "Could not give the item. Use the loot window."
            refresh_ui()
            return
        end

        app.pending_ml[slot] = {
            slot_key = rec.slot_key,
            -- Compare a later source GUID only with a key made from a source GUID.
            source_slot_key = source_slot_key,
            item_id = rec.item_id,
            name = rec.name,
            to = recipient,
            slot = slot,
            at = now,
            state = app.state,
        }
        app.action_hint = "Waiting for the game to confirm the item."
        refresh_ui()
    end

    local function record_delivery(state, item, now)
        local res = Store.on_item_given(state, item, now)
        if res and not res.duplicate and state == app.state then
            app.action_hint = ""
            broadcast_given(res.event)
            broadcast_awards(res.awards_to_send)
            keep_live_loot()
            sync_saved_db()
            refresh_ui()
        end
    end

    local function open_corpse(now, takeover)
        local boss, items = Client.read_loot_items(api, app.loot_open_seq, Store.loot_scope(app.state))
        app.loot_state = app.state
        if app.run_mode == "practice_loot" then
            boss = "Practice loot (" .. (boss ~= "" and boss or "Unknown source") .. ")"
            app.state.data.raid.ends_at = now + 5400
            track_practice_items(items, app.state, now)
        elseif takeover then
            for _, item in ipairs(items) do
                local slot = item.slot_key
                if slot and not app.state.night_by_slot[slot] then app.state.seen_slots[slot] = nil end
            end
        end
        if app.state.chain_walk and app.state.role == "deciding" then
            local members = read_roster()
            app.state.raid_members = members
            send_presence_if_needed()
        end
        attach_candidates_if_master(items)
        return open_batch(boss, items, now)
    end

    local function complete_trade_observation(trade)
        if not trade or trade.recorded then return end
        trade.recorded = true
        local target = trade.target
        if not target or target == "" then return end
        local now = Client.now(api)
        for slot = 1, 6 do
            local item = trade.items[slot]
            if item then
                local state = trade.state
                local practice = state == app.live_state and find_practice_item(item, now)
                if practice then state = practice.state end
                if state then
                    record_delivery(state, {
                        item_id = item.item_id,
                        name = item.name,
                        to = target,
                        how = "trade",
                    }, now)
                end
            end
        end
    end

    local function guard_call(context, trigger, fn, ...)
        if not sync_active(false) then return end
        -- Check for raid changes before the first action or timer after guild access returns.
        if app.raid_roster_dirty and app.run_mode == "live" and context ~= "PLAYER_LOGOUT" then
            app.raid_roster_dirty = false
            local refreshed, err = Client.xcall(refresh_roster, true)
            if not refreshed then
                app.raid_roster_dirty = true
                report("addon_action_failed", context, err, {trigger = trigger})
                return
            end
        end
        local ok, err = Client.xcall(fn, ...)
        if not ok then report("addon_action_failed", context, err, {trigger = trigger}) end
    end

    local function guard(context, fn, trigger)
        return guard_call(context, trigger, fn)
    end

    function app.ensure_taxi_hooks()
        Client.hook_taxi(api, function(slot)
            guard_call("ui_callback", nil, function()
                if offline_demo_active() or app.run_mode ~= "live" then return end
                if type(slot) ~= "number" or slot ~= math.floor(slot) or slot < 1 then return end
                local snap = app.taxi_map
                local origin = snap and snap.origin or nil
                local node = snap and snap.nodes and snap.nodes[slot] or nil
                local dest = node and node.name or nil
                local kind = node and node.kind or nil
                if not origin or not dest or not kind then
                    local fresh = Client.taxi_map_snapshot(api)
                    if not fresh or not fresh.origin or fresh.origin == "" then return end
                    app.taxi_map = fresh
                    origin = fresh.origin
                    local fresh_node = fresh.nodes and fresh.nodes[slot] or nil
                    dest = fresh_node and fresh_node.name or nil
                    kind = fresh_node and fresh_node.kind or nil
                    if not dest or not kind then
                        local live_name, live_kind = Client.taxi_node_info(api, slot)
                        dest = dest or live_name
                        kind = kind or live_kind
                    end
                end
                if not origin or origin == "" or not dest or dest == "" or origin == dest then return end
                if kind == "CURRENT" or kind == "NONE" or kind == "DISTANT" then return end
                if kind ~= nil and kind ~= "REACHABLE" then return end
                if kind == nil and type(api.TaxiNodeGetType) == "function" then return end
                local key = Store.flight_route_key(origin, dest)
                if not key then return end
                local legs = Client.taxi_route_legs(api, slot, app.taxi_map)
                app.pending_flight = {
                    origin = origin,
                    dest = dest,
                    key = key,
                    legs = legs,
                    clicked_at = Client.uptime(api),
                }
                app.start_flight_poll(10)
            end)
        end, function()
            guard_call("ui_callback", nil, function()
                if app.active_flight and not app.active_flight.early_landing then
                    app.active_flight.early_landing = true
                    persist_active_flight(app.active_flight)
                end
                if app.pending_flight then app.pending_flight.early_landing = true end
                if app.sync_flight_ui then app.sync_flight_ui() end
            end)
        end)
    end

    local function current_flight_char_key()
        local key = Client.craft_player(api)
        if type(key) == "string" and key ~= "" then return key end
        local name = Client.player_name(api)
        if type(name) == "string" and name ~= "" then return Rule.lower_trim(name) end
        return nil
    end

    persist_active_flight = function(flight)
        if offline_demo_active() or app.run_mode ~= "live" or not app.live_state or not app.live_state.db then return end
        local db = app.live_state.db
        if not flight then
            if db.active_flight ~= nil then
                db.active_flight = nil
                sync_saved_db()
            end
            return
        end
        local ckey = current_flight_char_key()
        if not ckey then return end
        local started_at = flight.started_at
        if type(started_at) ~= "number" or started_at < 0 then
            started_at = (type(db.active_flight) == "table" and type(db.active_flight.started_at) == "number" and db.active_flight.started_at >= 0)
                and db.active_flight.started_at or 0
        end
        local cleaned = Store.clean_active_flight({
            char_key = ckey,
            key = flight.key,
            origin = flight.origin,
            dest = flight.dest,
            duration = flight.duration,
            speed_mult = flight.speed_mult or 1.0,
            started_at = started_at,
            started_epoch = flight.started_epoch or Client.now(api),
            early_landing = flight.early_landing == true,
            unknown_start = flight.unknown_start == true,
            check_failed = flight.check_failed == true,
        })
        if cleaned then
            db.active_flight = cleaned
            sync_saved_db()
        end
    end

    function app.sync_flight_state()
        if not ensure_state() then return false, false end
        local now_up = Client.uptime(api)
        local now_epoch = Client.now(api)
        local on_taxi, taxi_ok = Client.on_taxi(api)
        if not taxi_ok then
            if app.pending_flight and (now_up < app.pending_flight.clicked_at or (now_up - app.pending_flight.clicked_at) >= 10) then
                app.pending_flight = nil
            end
            if app.active_flight and not app.active_flight.check_failed then
                app.active_flight.check_failed = true
                persist_active_flight(app.active_flight)
            end
            return false, false
        end
        if on_taxi then
            app.taxi_map = nil
            if app.active_flight then
                if app.active_flight.check_failed then
                    app.active_flight.check_failed = nil
                    persist_active_flight(app.active_flight)
                end
            else
                local p = app.pending_flight
                app.pending_flight = nil
                if p and type(p.clicked_at) == "number" and now_up >= p.clicked_at and (now_up - p.clicked_at) <= 10 then
                    local faction = Client.player_faction(api)
                    local speed_mult = Client.flight_speed_mult(api)
                    local dur, dur_src = Store.flight_duration(
                        app.live_state and app.live_state.db, p.origin, p.dest, faction, p.legs, speed_mult
                    )
                    app.active_flight = {
                        origin = p.origin,
                        dest = p.dest,
                        key = p.key,
                        legs = p.legs,
                        speed_mult = speed_mult,
                        started_at = now_up,
                        started_epoch = now_epoch,
                        duration = dur,
                        duration_source = dur_src,
                        faction = faction,
                        unknown_start = false,
                        early_landing = p.early_landing == true,
                    }
                    persist_active_flight(app.active_flight)
                else
                    local live_db = not offline_demo_active() and app.run_mode == "live" and app.live_state and app.live_state.db or nil
                    local saved = live_db and Store.clean_active_flight(live_db.active_flight) or nil
                    local ckey = saved and current_flight_char_key() or nil
                    local restored = nil
                    if saved and ckey and saved.char_key == ckey then
                        local up_elapsed = now_up - saved.started_at
                        local epoch_elapsed = now_epoch - saved.started_epoch
                        local max_age = math.max((saved.duration or 900) + 120, 1200)
                        if up_elapsed >= 0 and up_elapsed <= max_age and math.abs(up_elapsed - epoch_elapsed) <= 15 then
                            restored = {
                                origin = saved.origin,
                                dest = saved.dest,
                                key = saved.key,
                                speed_mult = saved.speed_mult,
                                started_at = saved.started_at,
                                started_epoch = saved.started_epoch,
                                duration = saved.duration,
                                faction = Client.player_faction(api),
                                unknown_start = saved.unknown_start == true,
                                early_landing = saved.early_landing == true,
                                check_failed = saved.check_failed == true or nil,
                            }
                        elseif epoch_elapsed >= 0 and epoch_elapsed <= max_age then
                            restored = {
                                origin = saved.origin,
                                dest = saved.dest,
                                key = saved.key,
                                speed_mult = saved.speed_mult,
                                started_at = now_up - epoch_elapsed,
                                started_epoch = saved.started_epoch,
                                duration = saved.duration,
                                faction = Client.player_faction(api),
                                unknown_start = true,
                                early_landing = saved.early_landing == true,
                            }
                        end
                    end
                    if restored then
                        app.active_flight = restored
                        persist_active_flight(restored)
                    else
                        if live_db and live_db.active_flight ~= nil then
                            persist_active_flight(nil)
                        end
                        app.active_flight = {
                            started_at = now_up,
                            started_epoch = now_epoch,
                            faction = Client.player_faction(api),
                            unknown_start = true,
                            early_landing = false,
                        }
                    end
                end
            end
            return true, true
        end
        if app.pending_flight and (now_up < app.pending_flight.clicked_at or (now_up - app.pending_flight.clicked_at) >= 10) then
            app.pending_flight = nil
        end
        if app.active_flight then
            local flight = app.active_flight
            app.active_flight = nil
            if flight.key and not flight.unknown_start and not flight.early_landing and not flight.check_failed
                and not flight.demo_interrupted
                and not offline_demo_active() and app.run_mode == "live" and app.live_state then
                local elapsed = now_up - flight.started_at
                if Store.save_flight_base_time(app.live_state.db, flight.key, elapsed, flight.speed_mult) then
                    sync_saved_db()
                end
            end
        end
        persist_active_flight(nil)
        if app.flight_timer_bar and app.flight_timer_bar:is_shown() then
            app.flight_timer_bar:hide()
        end
        return false, true
    end

    function app.sync_flight_bar_unread()
        if not app.flight_timer_bar or not app.live_state then return end
        local ui = app.live_state.db and app.live_state.db.ui
        local unread = 0
        if ns.MemberPages and ns.MemberPages.unread_news then
            unread = ns.MemberPages.unread_news(api, app.live_state.db)
        end
        app.flight_timer_bar:set_unread(unread, not ui or ui.flight_news ~= false)
    end

    function app.open_flight_news_reader()
        if not ensure_state() then return end
        if offline_demo_active() or app.run_mode ~= "live" then return end
        if Client.in_combat(api) or fight_active() then return end
        if not Client.capabilities(api).ui then return end
        app.sync_flight_state()
        if app.flight_news_banner and app.flight_news_banner:is_shown() then
            app.flight_news_banner:hide()
        end
        local first_id
        if ns.MemberPages and ns.MemberPages.unread_news then
            local _, _, aid = ns.MemberPages.unread_news(api, app.live_state.db)
            first_id = aid
        end
        if app.guild_ops and app.guild_ops.open_flight_news then
            local reader, reader_err = app.guild_ops:open_flight_news(first_id)
            if not reader then
                if reader_err then report_once("news_popup", "PLAYER_CONTROL_LOST", reader_err) end
                return
            end
            app.flight_news_reader = reader
            sync_saved_db()
            app.sync_flight_bar_unread()
        end
    end

    function app.sync_flight_ui()
        if not ensure_state() then return end
        local db = app.live_state and app.live_state.db
        local ui = db and db.ui
        local live_allowed = app.active_flight ~= nil
            and app.run_mode == "live"
            and not offline_demo_active()
            and not Client.in_combat(api)
            and not fight_active()
            and Client.capabilities(api).ui
        if not live_allowed then
            if app.flight_timer_bar and app.flight_timer_bar:is_shown() then
                app.flight_timer_bar:hide()
            end
            if app.flight_news_banner and app.flight_news_banner:is_shown() then
                app.flight_news_banner:hide()
            end
            return
        end
        local timer_on = not ui or ui.flight_timer ~= false
        local news_on = not ui or ui.flight_news ~= false
        local land_on = not ui or ui.flight_land_early ~= false
        local unread, headline = 0, nil
        if ns.MemberPages and ns.MemberPages.unread_news then
            unread, headline = ns.MemberPages.unread_news(api, db)
        end
        if timer_on then
            if app.flight_news_banner and app.flight_news_banner:is_shown() then
                app.flight_news_banner:hide()
            end
            if not app.flight_timer_bar then
                local bar, bar_err = UI.create_flight_timer_bar(api, {
                    on_news = function()
                        if app.flight_news_reader and app.flight_news_reader:is_shown() then
                            app.flight_news_reader:hide()
                        else
                            app.open_flight_news_reader()
                        end
                    end,
                    on_land_early = function()
                        local f = app.active_flight
                        if not f or f.early_landing or offline_demo_active() or app.run_mode ~= "live" then return end
                        if Client.request_early_landing(api) then
                            f.early_landing = true
                            persist_active_flight(f)
                            app.sync_flight_ui()
                        end
                    end,
                    on_save_pos = function(pos)
                        if offline_demo_active() or app.run_mode ~= "live" or not app.live_state then return end
                        local clean = Store.clean_frame_pos(pos)
                        if clean then
                            app.live_state.db.ui.flight_bar_pos = clean
                            sync_saved_db()
                        end
                    end,
                    on_landed = function()
                        app.check_flight_news()
                    end,
                })
                if not bar then
                    if bar_err then report_once("news_popup", "PLAYER_CONTROL_LOST", bar_err) end
                    return
                end
                app.flight_timer_bar = bar
            end
            app.flight_timer_bar:sync(app.active_flight, {
                show_news = news_on,
                show_land_early = land_on,
                unread = unread,
                pos = ui and ui.flight_bar_pos or nil,
            })
            return
        end
        if app.flight_timer_bar and app.flight_timer_bar:is_shown() then
            app.flight_timer_bar:hide()
        end
        if not news_on then
            if app.flight_news_banner and app.flight_news_banner:is_shown() then
                app.flight_news_banner:hide()
            end
            return
        end
        if app.flight_prompted then return end
        if app.view and app.view:is_shown() and app.view.directory_open and app.view.sub == "News" then return end
        if app.flight_news_reader and app.flight_news_reader:is_shown() then return end
        if unread <= 0 then return end
        if not app.flight_news_banner then
            local banner, banner_err = UI.create_flight_news_banner(api, function()
                if app.flight_news_banner then app.flight_news_banner:hide() end
                app.open_flight_news_reader()
            end, function()
                if app.flight_news_banner then app.flight_news_banner:hide() end
            end)
            if not banner then
                if banner_err then report_once("news_popup", "PLAYER_CONTROL_LOST", banner_err) end
                return
            end
            app.flight_news_banner = banner
        end
        app.flight_prompted = true
        app.flight_news_banner:render(unread, headline)
        app.flight_news_banner:show()
    end

    function app.check_flight_news()
        if not ensure_state() then return false, false end
        local on_taxi, taxi_ok = app.sync_flight_state()
        if not taxi_ok then
            return false, false
        end
        if not on_taxi then
            app.flight_prompted = false
            if app.flight_timer_bar and app.flight_timer_bar:is_shown() then
                app.flight_timer_bar:hide()
            end
            if app.flight_news_banner and app.flight_news_banner:is_shown() then
                app.flight_news_banner:hide()
            end
            return false, true
        end
        app.sync_flight_ui()
        return true, true
    end

    function app.menu_open()
        return UI.menu_open and UI.menu_open(api) == true
    end

    function app.flush_folded_item_repaint()
        if not app.desk_item_repaint_deferred then return end
        if app.menu_open() then return end
        app.desk_item_repaint_deferred = false
        guard("GET_ITEM_INFO_RECEIVED", function()
            if app.guild_ops and app.guild_ops.desk
                and Client.method(app.guild_ops.desk.frame, "IsVisible") == true then
                app.guild_ops.desk.render()
            end
        end)
    end

    function app.defer_folded_item_repaint()
        app.desk_item_repaint_deferred = true
        local menu = UI.menu and UI.menu(api)
        if menu and menu.after_hide then
            menu:after_hide(app.flush_folded_item_repaint)
        end
    end

    function app.schedule_folded_item_repaint()
        if not (app.guild_ops and app.guild_ops.desk and Client.method(app.guild_ops.desk.frame, "IsVisible") == true) then
            return
        end
        local function apply_repaint()
            if UI.menu_open and UI.menu_open(api) then
                app.defer_folded_item_repaint()
                return
            end
            app.desk_item_repaint_deferred = false
            if app.guild_ops and app.guild_ops.desk
                and Client.method(app.guild_ops.desk.frame, "IsVisible") == true then
                app.guild_ops.desk.render()
            end
        end
        if UI.menu_open and UI.menu_open(api) then
            app.defer_folded_item_repaint()
            return
        end
        app.desk_item_repaint_seq = app.desk_render_seq or 0
        if app.desk_item_repaint_pending then return end
        local scheduled = Client.after(api, 0.15, function()
            app.desk_item_repaint_pending = false
            if (app.desk_render_seq or 0) ~= app.desk_item_repaint_seq then return end
            guard("GET_ITEM_INFO_RECEIVED", apply_repaint)
        end)
        if scheduled then
            app.desk_item_repaint_pending = true
        else
            local up = Client.uptime(api)
            if not app.desk_item_repaint_at or (up - app.desk_item_repaint_at) >= 0.15 then
                app.desk_item_repaint_at = up
                apply_repaint()
            end
        end
    end

    function app.stop_flight_poll()
        app.flight_seq = app.flight_seq + 1
        app.flight_poll_active = false
    end

    function app.start_flight_poll(timeout_sec, stop_when_grounded)
        if offline_demo_active() or app.run_mode ~= "live" then
            app.pending_flight = nil
            app.stop_flight_poll()
            return
        end
        local start_up = Client.uptime(api)
        local deadline = timeout_sec and (start_up + timeout_sec) or nil
        app.flight_seq = app.flight_seq + 1
        local seq = app.flight_seq
        app.flight_poll_active = true
        local function schedule_next()
            if seq ~= app.flight_seq or offline_demo_active() or app.run_mode ~= "live" then
                if seq == app.flight_seq then app.flight_poll_active = false end
                return
            end
            local ok = Client.after(api, 0.5, function()
                if seq ~= app.flight_seq then return end
                guard("PLAYER_CONTROL_LOST", function()
                    if seq ~= app.flight_seq then return end
                    local on_taxi, taxi_ok = app.check_flight_news()
                    if seq ~= app.flight_seq then return end
                    if offline_demo_active() or app.run_mode ~= "live" then
                        app.pending_flight = nil
                        app.stop_flight_poll()
                        return
                    end
                    if app.active_flight and (on_taxi or not taxi_ok) then
                        deadline = nil
                        schedule_next()
                    elseif deadline and Client.uptime(api) < deadline
                        and (not taxi_ok or (not on_taxi and not stop_when_grounded))
                    then
                        schedule_next()
                    else
                        if not app.active_flight then
                            app.pending_flight = nil
                        end
                        app.stop_flight_poll()
                    end
                end)
            end)
            if not ok and seq == app.flight_seq then
                app.flight_poll_active = false
            end
        end
        schedule_next()
    end

    function app.on_flight_event(schedule_recheck)
        local on_taxi, taxi_ok = app.check_flight_news()
        if app.active_flight and (on_taxi or not taxi_ok) then
            if not app.flight_poll_active then
                app.start_flight_poll(nil)
            end
            return
        end
        if not schedule_recheck then
            local has_saved = not offline_demo_active() and app.run_mode == "live"
                and app.live_state and app.live_state.db and app.live_state.db.active_flight ~= nil
            if not taxi_ok and has_saved then
                if not app.flight_poll_active then
                    app.start_flight_poll(10, true)
                end
            elseif taxi_ok and not on_taxi and not app.active_flight then
                app.pending_flight = nil
                app.stop_flight_poll()
            end
            return
        end
        if not offline_demo_active() and not on_taxi then
            local now_up = Client.uptime(api)
            local p = app.pending_flight
            local remain = 10
            if p and type(p.clicked_at) == "number" then
                if now_up < p.clicked_at or (now_up - p.clicked_at) >= 10 then
                    app.pending_flight = nil
                else
                    remain = math.max(0.5, 10 - (now_up - p.clicked_at))
                end
            end
            app.start_flight_poll(remain)
        end
    end

    function app:end_raid(now)
        if not sync_active(false) then return end
        local awards, count = Store.end_raid_reassign_offline(self.state, now)
        if not awards then
            Client.message(api, "Only the active loot master can end the raid report.")
            return
        end
        if self.state.chain_walk then
            local open = Store.chain_tick(self.state, now)
            if open then broadcast_open(open) end
            self:chain_tick(now)
        end
        broadcast_awards(awards)
        sync_saved_db()
        refresh_ui()
        if app.guild_ops and app.guild_ops:roster() and app.guild_ops.officer then
            app.guild_ops:finish_bench()
            app.open_route("loot", "closeout")
        end
        if count and count > 0 then
            Client.message(api, count == 1 and "Reassigned one item from an offline winner." or string.format("Reassigned %d items from offline winners.", count))
        elseif self.state.chain_walk and self.state.chain_walk.end_requested then
            Client.message(api, self.state.chain_walk.ended and "Raid report saved." or "Finish the Bough offer to save the raid report.")
        else
            Client.message(api, "No offline winners to reassign.")
        end
    end

    -- Canonical hub route opener: opens a host page and an optional native or folded tab.
    function app.open_route(page, tab)
        if not ensure_state() then return false, "Quartermaster is not ready." end
        if page == "records" then page, tab = "loot", "records" end
        local route = UI.ROUTE_BY_PAGE[page]
        if not route then return false, "Unknown page." end
        local live_now, officer_now = guild_live(), guild_officer()
        local folded = tab and UI.find_route_tab(page, tab)
        if folded and not folded.view then folded = nil end

        -- If no explicit tab was given, resolve live-only rows or module-off fallbacks to their first folded tab.
        if not tab then
            if route.live_only then
                folded = UI.first_folded_tab(route, live_now, officer_now)
                if not folded then return false, "Exit demo or practice mode to use this feature." end
            elseif page == "overview" and not raid_tools_on() then
                folded = UI.first_folded_tab(route, live_now, officer_now)
                if not folded then return false, "Raid Tools are off. Turn them on in Settings, Raid Tools." end
            elseif page == "strategy" and not module_enabled("strategy") then
                folded = UI.first_folded_tab(route, live_now, officer_now)
                if not folded then return false, "Boss strategy is off. Turn it on in Settings, Raid Tools." end
            elseif page == "checks" and not (module_enabled("pull_check") or module_enabled("gear_check")) then
                folded = UI.first_folded_tab(route, live_now, officer_now)
                if not folded then return false, "Pull check and gear check are off. Turn them on in Settings, Raid Tools." end
            elseif page == "groups" and not module_enabled("groups") then
                folded = UI.first_folded_tab(route, live_now, officer_now)
                if not folded then return false, "Raid groups are off. Turn them on in Settings, Raid Tools." end
            elseif page == "groups" and not groups_view() and officer_now then
                folded = UI.first_folded_tab(route, live_now, officer_now)
            elseif page == "recap" and not module_enabled("recap") then
                folded = UI.first_folded_tab(route, live_now, officer_now)
                if not folded then return false, "Fight recap is off. Turn it on in Settings, Raid Tools." end
            end
        end

        if folded then
            if not live_now then
                return false, "Exit demo or practice mode to use this feature."
            end
            if folded.officer and not officer_now then
                return false, folded.label .. " is for officers and raid leads only."
            end
            open_window()
            if not app.view then return false end
            close_auxiliary_panels()
            if page == "standings" then app.view.standings_open = true
            elseif page == "passport" then app.view.passport_open = true
            elseif page == "overview" then app.view.overview_open = true
            elseif page == "strategy" then app.view.strategy_open = true
            elseif page == "checks" then app.view.checks_open = true
            elseif page == "groups" then app.view.groups_open = true
            elseif page == "recap" then app.view.recap_open = true
            elseif page == "crafts" then app.view.crafts_open = true
            elseif page == "calendar" then app.view.calendar_open = true
            elseif page == "directory" then app.view.directory_open = true
            end
            app.view.sub = folded.view
            refresh_ui()
            remember_page()
            return true
        end

        -- Native page / native tab routing.
        if page == "loot" then
            if tab == "records" then
                if #(app.state.records or {}) == 0 then return false, "No officer records yet." end
                open_window()
                if not app.view then return false end
                if not app.view.records_open then app.view.records_return_page = current_page() end
                close_auxiliary_panels()
                app.view.records_open = true
                app.view.records_scroll = 0
                refresh_ui()
                remember_page()
                return true
            end
            close_auxiliary_panels()
            open_window()
            refresh_ui()
            remember_page()
            return true
        elseif page == "standings" then
            open_window()
            if not app.view then return false end
            close_auxiliary_panels()
            app.view.standings_open = true
            refresh_ui()
            remember_page()
            return true
        elseif page == "history" then
            open_window()
            if not app.view then return false end
            close_auxiliary_panels()
            app.view.history_open = true
            refresh_ui()
            remember_page()
            return true
        elseif page == "overview" then
            if not app.raid_tools or not raid_tools_on() then return false, "Raid Tools are off. Turn them on in Settings, Raid Tools." end
            if not app.view or not app.view:is_shown() then open_window() end
            if not app.view then return false end
            close_auxiliary_panels()
            ensure_raid_panel("overview_panel", "attach_overview")
            app.view.overview_open = true
            app.raid_tab = "overview"
            if tab == "me" or tab == "raid" or tab == "tank" or tab == "healer" then
                app.raid_tools:pick_view(tab)
            end
            if app.view.overview_panel then Client.method(app.view.overview_panel, "Show") end
            app.raid_tools:render_overview()
            refresh_ui()
            remember_page()
            return true
        elseif page == "strategy" then
            if not module_enabled("strategy") then return false, "Boss strategy is off. Turn it on in Settings, Raid Tools." end
            if not app.view or not app.view:is_shown() then open_window() end
            if not app.view then return false end
            close_auxiliary_panels()
            ensure_strategy_panel()
            app.view.strategy_open = true
            app.raid_tab = "strategy"
            if app.strategy_view then
                if tab and tab:sub(1, 6) == "night:" then
                    app.strategy_view:select_night(tab)
                else
                    app.strategy_view:render_panel()
                end
                Client.method(app.strategy_view.panel, "Show")
            end
            refresh_ui()
            remember_page()
            return true
        elseif page == "checks" then
            if not (module_enabled("pull_check") or module_enabled("gear_check")) then return false, "Checks are off. Turn them on in Settings, Raid Tools." end
            if not app.view or not app.view:is_shown() then open_window() end
            if not app.view or not app.raid_tools then return false end
            close_auxiliary_panels()
            ensure_raid_panel("checks_panel", "attach")
            app.view.checks_open = true
            app.raid_tab = "checks"
            if app.view.checks_panel then
                Client.method(app.view.checks_panel, "Show")
                if tab and app.raid_tools.checks and app.raid_tools.checks.select_tab then
                    app.raid_tools.checks:select_tab(tab)
                else
                    app.raid_tools:render_checks()
                end
            end
            refresh_ui()
            remember_page()
            return true
        elseif page == "groups" then
            if not module_enabled("groups") then return false, "Raid groups are off. Turn them on in Settings, Raid Tools." end
            if not app.view or not app.view:is_shown() then open_window() end
            if not app.view or not app.raid_tools then return false end
            close_auxiliary_panels()
            ensure_raid_panel("groups_panel", "attach_groups")
            app.view.groups_open = true
            app.raid_tab = "groups"
            if app.view.groups_panel then Client.method(app.view.groups_panel, "Show") end
            if tab and app.raid_tools.groups and app.raid_tools.groups.select_mode then
                app.raid_tools.groups:select_mode(tab)
            else
                app.raid_tools:render_groups()
            end
            refresh_ui()
            remember_page()
            return true
        elseif page == "recap" then
            if not module_enabled("recap") then return false, "Fight recap is off. Turn it on in Settings, Raid Tools." end
            if not app.view or not app.view:is_shown() then open_window() end
            if not app.view or not app.raid_tools then return false end
            close_auxiliary_panels()
            ensure_raid_panel("recap_panel", "attach_recap")
            app.view.recap_open = true
            app.raid_tab = "recap"
            if app.view.recap_panel then
                Client.method(app.view.recap_panel, "Show")
                if tab and app.raid_tools.recap and app.raid_tools.recap.select_tab then
                    app.raid_tools.recap:select_tab(tab)
                else
                    app.raid_tools:render_recap()
                end
            end
            refresh_ui()
            remember_page()
            return true
        elseif page == "crafts" then
            if app.run_mode ~= "live" and not offline_demo_active() then
                return false, "Exit demo or practice mode to use this feature."
            end
            if not offline_demo_active() then current_crafts() end
            open_window()
            if not app.view then return false end
            local was_open = app.view.crafts_open and not app.view.sub
            close_auxiliary_panels()
            app.view.order_recipe_browse = false
            app.view.crafts_open = true
            if tab == "browse" then
                app.view:clear_craft_search()
            elseif tab == "recipes" or tab == "crafters" then
                app.view:set_craft_mode(tab)
            elseif not tab and was_open then
                app.view:clear_craft_search()
            end
            refresh_ui()
            remember_page()
            return true
        elseif page == "orders" then
            app.handle_action("open_orders")
            return true
        elseif page == "calendar" then
            if app.run_mode ~= "live" and not offline_demo_active() then
                return false, "Exit demo or practice mode to use this feature."
            end
            open_window()
            if not app.view then return false end
            close_auxiliary_panels()
            app.view.calendar_open = true
            app.calendar_hint, app.calendar_form_hint = nil, nil
            if not offline_demo_active() then Calendar.sync_binding(app.live_state.db) end
            if tab == "list" or tab == "month" then
                app.view.calendar_view = tab
                app.view.calendar_day = nil
                if not offline_demo_active() then app.live_state.db.ui.calendar_view = tab end
            end
            refresh_ui()
            remember_page()
            return true
        elseif page == "guide" then
            app.handle_action("open_guide")
            return true
        elseif page == "settings" then
            app.handle_action("open_settings")
            return true
        end
        return false
    end

    function app.handle_action(kind, a, b, c)
        guard("action", function()
            if not ensure_state() then return end
            local now = Client.now(api)
            if kind == "compact_standings" then
                app.compact_standings = app.compact_standings or app:loot_frame(UI.create_standings(api), "Standings", "standings_frame")
                local list = a or (app.view and app.view.standings_ledger) or app.compact_standings.list or "ordinary"
                app.compact_standings:render(ledger_model(), now, list)
                Client.method(app.compact_standings.frame, "Show")
                app.compact_standings.frame.qmRoot.front()
            elseif kind == "close" then
                if app.view then
                    app.view.settings_open = false
                    app.view:hide()
                end
                sync_update_popup()
            elseif kind == "dismiss_update_popup" then
                Store.dismiss_update_popup(app.version_session)
                if app.update_popup and app.update_popup:is_shown() then
                    app.update_popup:hide()
                end
            elseif kind == "toggle_module" then
                local current = app.pending_modules and app.pending_modules[a]
                if offline_demo_active() or current == nil then current = module_enabled(a) end
                app.set_module(a, not current)
            elseif kind == "open_route" then
                app.open_route(a, b)
            elseif kind == "open_passport" then
                app.open_route("passport")
            elseif kind == "open_directory" then
                app.open_route("directory")
            elseif kind == "reopen_welcome" then
                if app.live_state and app.live_state.db then
                    app.live_state.db.welcome_done = false
                end
                app.open_route("overview", "me")
            elseif kind == "open_strategy" then
                app.open_route("strategy")
            elseif kind == "open_checks" then
                app.open_route("checks")
            elseif kind == "open_raid" then
                app.handle_action("open_" .. (app.raid_tab or "overview"))
            elseif kind == "open_overview" then
                app.open_route("overview")
            elseif kind == "open_news" then
                sync_news_popup(true)
            elseif kind == "move_frames" and app.raid_tools then
                app.raid_tools.lock_all(false)
            elseif kind == "open_setup" and module_enabled("groups") then
                if not app.view or not app.view:is_shown() then open_window() end
                if app.view and app.raid_tools then
                    close_auxiliary_panels()
                    ensure_raid_panel("groups_panel", "attach_groups")
                    app.raid_tools.groups.mode = "now"
                    app.view.groups_open = true
                    app.raid_tab = "groups"
                    if app.view.groups_panel then Client.method(app.view.groups_panel, "Show") end
                    app.raid_tools:render_groups()
                    refresh_ui()
                end
            elseif kind == "open_groups" then
                app.open_route("groups")
            elseif kind == "open_recap" then
                app.open_route("recap")
            elseif kind == "strategy_auto" then
                if not offline_demo_active() then
                    local ui = app.live_state.db.ui
                    ui.strategy_auto_open = ui.strategy_auto_open == false
                    refresh_ui()
                end
            elseif kind == "check_popup" then
                if not offline_demo_active() then
                    local ui = app.live_state.db.ui
                    ui.check_popup = ui.check_popup == false
                    refresh_ui()
                end
            elseif kind == "check_on_ready" then
                if not offline_demo_active() then
                    local ui = app.live_state.db.ui
                    ui.check_on_ready = ui.check_on_ready == false
                    refresh_ui()
                end
            elseif kind == "last_pull_notice" then
                if not offline_demo_active() then
                    local ui = app.live_state.db.ui
                    ui.last_pull_notice = not (app.raid_tools and app.raid_tools:last_pull_notice_on())
                    refresh_ui()
                end
            elseif kind == "combat_log" then
                if not offline_demo_active() then
                    local ui = app.live_state.db.ui
                    ui.auto_combat_log = ui.auto_combat_log ~= true
                    if app.raid_tools then app.raid_tools:update_logging() end
                    refresh_ui()
                end
            elseif kind == "show_totem_box" then
                if not offline_demo_active() then
                    local ui = app.live_state.db.ui
                    ui.show_totem_box = ui.show_totem_box == false
                    if app.raid_tools then app.raid_tools:render() end
                    refresh_ui()
                end
            elseif kind == "accept_invites" then
                if not offline_demo_active() then
                    local ui = app.live_state.db.ui
                    ui.accept_guild_invites = ui.accept_guild_invites ~= true
                    refresh_ui()
                end
            elseif kind == "choose_cooldowns" then
                if not app.cooldown_picker then
                    app.cooldown_picker = UI.create_cooldown_picker(api, RaidTools, function(ability)
                        return RaidTools.cooldown_visible(cooldown_prefs(), ability)
                    end, function(ability)
                        RaidTools.toggle_cooldown(cooldown_prefs(), ability)
                        app.handle_action("refresh_cooldowns")
                    end)
                end
                if app.cooldown_picker then
                    app.cooldown_picker:refresh()
                    Client.method(app.cooldown_picker, "Show")
                end
            elseif kind == "refresh_cooldowns" then
                if app.raid_tools then
                    if app.raid_tools.cooldowns then app.raid_tools.cooldowns.scroll = 0 end
                    app.raid_tools:render()
                end
                refresh_ui()
            elseif kind == "cd_interrupts" then
                if not offline_demo_active() then
                    local ui = app.live_state.db.ui
                    ui.cd_interrupts = ui.cd_interrupts ~= true
                    if app.cooldown_picker then app.cooldown_picker:refresh() end
                    app.handle_action("refresh_cooldowns")
                end
            elseif kind == "fight_time" then
                if not offline_demo_active() then
                    local ui = app.live_state.db.ui
                    ui.show_fight_time = ui.show_fight_time == false
                    refresh_ui()
                end
            elseif kind == "strategy_scale" and type(a) == "number" then
                if app.strategy_view then app.strategy_view:set_scale(a); refresh_ui() end
            elseif kind == "strategy_scale_down" or kind == "strategy_scale_up" then
                if app.strategy_view then app.strategy_view:scale_by(kind == "strategy_scale_up" and 0.1 or -0.1); refresh_ui() end
            elseif kind == "strategy_look" then
                local v = app.strategy_view
                if v and a == "bg" then v:set_bg(v.bg + b)
                elseif v and a == "px" then v:set_font_px(v.font_px + b)
                elseif v and a == "px_set" then v:set_font_px(b)
                elseif v and a == "face_select" then v:set_font_face(b)
                elseif v and a == "face" then
                    local faces = UI.strategy_faces(api)
                    local at = 0
                    for i, face in ipairs(faces) do if face.path == (v.font_face or faces[1].path) then at = i end end
                    v:set_font_face(faces[at % #faces + 1].path)
                end
                refresh_ui()
            elseif kind == "strategy_reset" then
                if app.strategy_view then app.strategy_view:reset_position(true); refresh_ui() end
            elseif kind == "hud_bg" then
                local ui = cooldown_prefs()
                ui.hud_bg = a == nil and UI.HUD_BG_DEFAULT or UI.clamp_bg(a)
                apply_all_hud_styles(true)
                refresh_ui()
            elseif kind == "window_bg" and type(a) == "string" then
                local ui = cooldown_prefs()
                if type(ui.window_bg) ~= "table" then ui.window_bg = {} end
                local valid = false
                for _, key in ipairs(Store.HUD_WINDOWS) do if key == a then valid = true; break end end
                if valid then
                    if b == nil then
                        ui.window_bg[a] = nil
                    else
                        ui.window_bg[a] = UI.clamp_bg(b)
                    end
                    apply_all_hud_styles(true)
                    refresh_ui()
                end
            elseif kind == "reset_hud_overrides" then
                local ui = cooldown_prefs()
                ui.window_bg = {}
                apply_all_hud_styles(true)
                refresh_ui()
            elseif kind == "hud_font" then
                local ui = cooldown_prefs()
                ui.font_face = (type(a) == "string" and a ~= "" and a ~= UI.default_strategy_face(api)) and a or nil
                apply_all_hud_styles(true)
                refresh_ui()
            elseif kind == "hud_outline" and Store.HUD_OUTLINES[a] then
                cooldown_prefs().hud_outline = a
                apply_all_hud_styles(true)
                refresh_ui()
            elseif kind == "toggle_lock_all" then
                local any_open = (app.strategy_view and not app.strategy_view.locked)
                    or (app.raid_tools and app.raid_tools:any_hud_unlocked())
                local lock_target = any_open == true
                if app.strategy_view then app.strategy_view:set_locked(lock_target) end
                local combat_skipped = app.raid_tools and app.raid_tools:set_hud_locks(lock_target)
                if combat_skipped then
                    Client.message(api, lock_target and "Wait for combat to end to lock the Lead bar." or "Wait for combat to end to unlock the Lead bar.")
                end
                refresh_ui()
            elseif kind == "reset_all_pos" then
                if Client.in_combat(api) then Client.message(api, "Wait for combat to end.") return end
                local ui = cooldown_prefs()
                ui.point, ui.x, ui.y = "CENTER", 0, 0
                ui.flight_bar_pos = nil
                if app.view then app.view:restore_position(ui) end
                if app.flight_timer_bar then app.flight_timer_bar:reset_position() end
                if app.raid_tools then app.raid_tools:reset_frames(true) end
                if app.strategy_view then app.strategy_view:reset_position(false) end
                sync_saved_db()
                refresh_ui()
            elseif kind == "reset_cooldowns_size" then
                if app.raid_tools then app.raid_tools:reset_cooldowns_size() end
                refresh_ui()
            elseif kind == "reset_totems_size" then
                if app.raid_tools then app.raid_tools:reset_totems_size() end
                refresh_ui()
            elseif kind == "select_item" then
                app.state.selected_slot_key = a
                app.action_hint = ""
                refresh_ui()
            elseif kind == "toggle_details" or kind == "toggle_proxy" then
                local view = app.loot_master and app.loot_master:is_shown() and app.loot_master or app.view
                if view then
                    local key = kind == "toggle_details" and "details_open" or "proxy_open"
                    view[key] = not view[key]
                    refresh_ui()
                end
            elseif kind == "lm_hide" then
                app.lm_hidden = true
                app.loot_master:hide()
            elseif kind == "lm_save_pos" then
                cooldown_prefs().loot_master_frame = {point = a, x = b, y = c}
            elseif kind == "open_orders" and app.view and (app.run_mode == "live" or offline_demo_active()) then
                close_auxiliary_panels()
                app.view.order_recipe_browse = false
                app.view.orders_open = true
                if not offline_demo_active() then apply_orders_inbox() end
                refresh_ui()
            elseif kind == "open_calendar" and app.view and (app.run_mode == "live" or offline_demo_active()) then
                close_auxiliary_panels()
                app.view.calendar_open = true
                app.calendar_hint, app.calendar_form_hint = nil, nil
                if not offline_demo_active() then Calendar.sync_binding(app.live_state.db) end
                refresh_ui()
            elseif kind:sub(1, 9) == "calendar_" and app.view and app.view.calendar_open and (app.run_mode == "live" or offline_demo_active()) then
                handle_calendar_action(kind, a, b)
            elseif kind == "orders_create_open" and app.view and (app.run_mode == "live" or offline_demo_active()) then
                close_auxiliary_panels()
                app.view.crafts_open, app.view.order_create = true, true
                app.orders_hint = nil
                refresh_ui()
            elseif kind == "orders_refresh" and app.view and (app.view.orders_open or app.view.crafts_open) then
                refresh_ui()
            elseif kind == "orders_hide" and app.view and app.view.orders_open and app.run_mode == "live" then
                ns.WorkOrders.hide(app.live_state.db, a)
                refresh_ui()
            elseif kind == "orders_queue" and app.view and (app.view.orders_open or app.view.order_create) then
                if offline_demo_active() then
                    app.orders_hint = "Demo mode. Real data does not change."
                    refresh_ui()
                    return
                end
                local command, reason = ns.WorkOrders.queue(app.live_state.db, a)
                local saved
                if not command and reason == "not_paired" and type(a) == "table" and a.op == "create" then
                    local entry, why = ns.WorkOrders.pend(app.live_state.db, a, Client.now(api))
                    if entry then
                        saved = true
                        close_auxiliary_panels()
                        app.view.orders_open = true
                        app.view.order_scope, app.view.order_offset, app.view.order_selected = "requested", 0, nil
                        app.orders_hint = "Order saved. The addon will send it when your account is linked. The Discord command /craft order works right away."
                    else
                        reason = why == "pending_full" and "pending_full" or "invalid_command"
                    end
                end
                if command and command.op == "create" then
                    close_auxiliary_panels()
                    app.view.orders_open = true
                    apply_orders_inbox()
                    app.view.order_scope, app.view.order_offset, app.view.order_selected = "requested", 0, nil
                end
                local reasons = {order_pending = "A change to this order is waiting for sync.", queue_full = "Too many changes are waiting. Type /reload, then try again.",
                    not_paired = "The Tiger app is still linking your account.", invalid_command = "Check the order details and try again.",
                    pending_full = "Three orders are waiting for your account to link. Try again after they sync.",
                    sequence_exhausted = "The queue cannot accept more changes."}
                if not saved then
                    app.orders_hint = not command and ("Not done. " .. (reasons[reason] or "Check the order and try again.")) or nil
                end
                if command then send_order_notice(command) end
                if command then
                    send_queued_orders()
                else
                    refresh_ui()
                end
            elseif kind == "orders_import" and app.view and app.view.orders_open and not offline_demo_active() then
                if ns.WorkOrders then
                    local ok, reason = ns.WorkOrders.apply_import(app.live_state.db, a, {now = Client.now(api)})
                    local pairing = ok and type(a) == "string" and (a:sub(1, 8) == "QMWO1~B~" or a:sub(1, 8) == "QMWO1\tB\t")
                    if pairing then
                        app.orders_auto = false
                        flush_pending_orders()
                    end
                    local reasons = {invalid_header = "The text does not match this account.", invalid_payload = "The text is not valid.",
                        invalid_pairing = "The link text is not valid.", stale_pairing = "The link text is out of date."}
                    app.orders_hint = ok and "Orders imported. Check the list." or ("Import refused. " .. (reasons[reason] or "Check the text and try again."))
                else
                    app.orders_hint = "This addon version does not support orders."
                end
                refresh_ui()
            elseif kind == "open_crafts" then
                if app.view then app.view.order_recipe_browse = false end
                open_crafts()
            elseif kind == "orders_browse_recipes" and app.view then
                open_crafts()
                app.view.order_recipe_browse = true
                app.view.craft_mode = "recipes"
                refresh_ui()
            elseif kind == "open_loot" then
                close_auxiliary_panels()
                open_window()
                refresh_ui()
            elseif kind == "open_loot_give" then
                close_auxiliary_panels()
                open_window()
                if a and app.state then
                    local st = app.state
                    local rec = (st.night_by_slot and st.night_by_slot[a]) or nil
                    if not rec then
                        for _, r in ipairs(st.night_awards or {}) do
                            if r.slot_key == a then rec = r; break end
                        end
                    end
                    if rec then
                        st.night_by_slot = st.night_by_slot or {}
                        st.night_by_slot[a] = rec
                        st.active_batch = st.active_batch or {}
                        local listed = false
                        for _, existing in ipairs(st.active_batch) do
                            if existing == rec or existing.slot_key == a then listed = true; break end
                        end
                        if not listed then st.active_batch[#st.active_batch + 1] = rec end
                    end
                    st.selected_slot_key = a
                end
                refresh_ui()
            elseif kind == "toggle_guild_wins" and not offline_demo_active() and app.live_state then
                local db = app.live_state.db
                db.guild_wins = db.guild_wins == false
                refresh_ui()
            elseif kind == "toggle_share_locks" and not offline_demo_active() and app.guild_ops then
                if app.guild_ops:roster() then
                    app.guild_ops:locks(not app.guild_ops:lockouts_shared())
                end
                refresh_ui()
            elseif kind == "open_advanced" and app.view then
                close_auxiliary_panels()
                open_window()
                app.view.settings_open, app.view.settings_advanced, app.view.settings_tab = true, true, "advanced"
                refresh_ui()
            elseif kind == "settings_tab" and app.view then
                app.view.settings_open = true
                app.view.settings_tab = a or "general"
                app.view.settings_advanced = (a == "advanced")
                refresh_ui()
            elseif kind == "open_window_settings" then
                open_window()
                if app.view then
                    close_auxiliary_panels()
                    app.view.settings_open = true
                    app.view.settings_advanced = false
                    app.view.settings_tab = "windows"
                    app.view.settings_focus = a
                    refresh_ui()
                end
            elseif (kind == "open_settings" or kind == "open_section_settings") and app.view then
                local tab = (app.view.strategy_open or app.view.checks_open or app.view.recap_open or app.view.groups_open or app.view.overview_open) and "raid" or "general"
                close_auxiliary_panels()
                open_window()
                app.view.settings_open = true
                app.view.settings_advanced = false
                app.view.settings_tab = tab
                refresh_ui()
            elseif kind == "reload_now" and app.run_mode == "live" then
                -- The Reload button of a stale list. It takes the guarded path of the queued orders: no reload in combat, in a raid or in an instance.
                local reason = Client.orders_reload_reason(api)
                if reason then
                    app.reload_hint = reason == "raid" and "Leave the raid, then reload." or reason == "instance" and "Leave the instance, then reload." or "Wait for combat to end, then reload."
                    refresh_ui()
                else
                    app.reload_hint = nil
                    local db = app.live_state.db
                    local result = Calendar.request_reload(app, Client, api, db.calendar and db.calendar.resume)
                    if result == "reloading" then
                        app.orders_reload_pending = false
                    elseif result == "failed" then
                        Client.message(api, "Type /reload to send your changes.")
                        app.calendar_reload_pending = Calendar.pending_count(db) > 0
                    end
                    calendar_reload_result(result)
                end
            elseif kind == "orders_manual" and app.view and app.run_mode == "live" then
                close_auxiliary_panels()
                app.view.orders_open, app.view.order_paste = true, true
                app.orders_hint = nil
                apply_orders_inbox()
                refresh_ui()
            elseif (kind == "open_guide" or kind == "toggle_guide") and app.view then
                local show = kind == "open_guide" or not app.view.guide_open
                if not app.view.guide_open then app.view.guide_return_page = current_page() end
                close_auxiliary_panels()
                if kind == "open_guide" then open_window() end
                app.view.guide_open = show
                if show then
                    if not UI.is_officer_mode(app.state) and UI.is_officer_guide_section(app.view.guide_section) then
                        app.view.guide_section = UI.default_guide_section(app.state)
                    else
                        app.view.guide_section = app.view.guide_section or UI.default_guide_section(app.state)
                    end
                    app.view.guide_topic = 1
                else
                    app.return_to_page(app.view.guide_return_page, "guide")
                end
                refresh_ui()
            elseif (kind == "open_records" or kind == "toggle_records") and app.view then
                local show = (kind == "open_records" or not app.view.records_open) and #(app.state.records or {}) > 0
                if not app.view.records_open and show then app.view.records_return_page = current_page() end
                close_auxiliary_panels()
                if kind == "open_records" and show then open_window() end
                app.view.records_open = show
                app.view.records_scroll = 0
                if not show then
                    app.return_to_page(app.view.records_return_page, "records")
                end
                refresh_ui()
            elseif (kind == "open_standings" or kind == "open_history") and app.view then
                close_auxiliary_panels()
                open_window()
                app.view.standings_open = kind == "open_standings"
                app.view.history_open = kind == "open_history"
                refresh_ui()
            elseif kind == "craft_query" and app.view and app.view.crafts_open then
                app.view:set_craft_query(a, false)
                refresh_ui()
            elseif kind == "craft_menu" and app.view and app.view.crafts_open then
                app.view:toggle_craft_menu(a)
                refresh_ui("craft_menus")
            elseif kind == "craft_menu_query" and app.view and app.view.crafts_open then
                app.view:set_craft_menu_query(a)
                refresh_ui("craft_menus")
            elseif kind == "craft_menu_commit" and app.view and app.view.crafts_open then
                app.view:commit_craft_menu()
                refresh_ui()
            elseif kind == "craft_menu_close" and app.view and app.view.crafts_open then
                app.view:close_craft_menu()
                refresh_ui("craft_menus")
            elseif kind == "craft_detail_prof" and app.view and app.view.crafts_open then
                app.view:select_craft_detail_profession(a)
                refresh_ui()
            elseif kind == "craft_filter" and app.view and app.view.crafts_open then
                app.view:select_craft_filter(a)
                refresh_ui()
            elseif kind == "craft_category" and app.view and app.view.crafts_open then
                app.view:select_craft_category(a)
                refresh_ui()
            elseif kind == "craft_category_scroll" and app.view and app.view.crafts_open then
                app.view.craft_category_scroll = (app.view.craft_category_scroll or 0) + (a or 0)
                refresh_ui("craft_menus")
            elseif kind == "craft_sort" and app.view and app.view.crafts_open then
                app.view:set_craft_sort(a)
                refresh_ui()
            elseif kind == "craft_online" and app.view and app.view.crafts_open then
                app.view:toggle_craft_online()
                refresh_ui()
            elseif kind == "craft_mode" and app.view and app.view.crafts_open then
                app.view:set_craft_mode(a)
                refresh_ui()
            elseif kind == "craft_select" and app.view and app.view.crafts_open then
                app.view:select_craft_item(a)
                refresh_ui()
            elseif kind == "craft_open_recipe" and app.view and app.view.crafts_open then
                app.view:open_craft_recipe(a, b)
                refresh_ui()
            elseif kind == "craft_landing_prof" and app.view and app.view.crafts_open then
                app.view:open_craft_profession(a, b)
                refresh_ui()
            elseif kind == "craft_landing_action" and app.view and app.view.crafts_open then
                app.view:open_craft_landing_action(a)
                refresh_ui()
            elseif kind == "craft_detail_scroll" and app.view and app.view.crafts_open then
                app.view.craft_menu = nil
                app.view.craft_detail_scroll = (app.view.craft_detail_scroll or 0) + (a or 0)
                refresh_ui()
            elseif kind == "craft_clear" and app.view and app.view.crafts_open then
                app.view:clear_craft_search()
                refresh_ui()
            elseif kind == "craft_scroll" and app.view and app.view.crafts_open then
                if not app.view:scroll_crafts(a) then refresh_ui() end
            elseif kind == "toggle_share_crafts" and not offline_demo_active() then
                local session = current_crafts()
                if session then
                    Crafts.set_sharing(session, not session.own.share_crafts, math.floor(now))
                    session.staged = nil
                    app.craft_relay_due = 0
                    refresh_ui()
                end
            elseif kind == "select_guide_section" and app.view then
                local resolved = UI.resolve_guide_section(a)
                if resolved and (not UI.is_officer_guide_section(resolved) or UI.is_officer_mode(app.state)) then
                    if not app.view.guide_open then app.view.guide_return_page = current_page() end
                    close_auxiliary_panels()
                    app.view.guide_open = true
                    app.view.guide_section = resolved
                    app.view.guide_topic = 1
                    refresh_ui()
                end
            elseif kind == "toggle_auto_open" or kind == "toggle_auto_close" then
                local ui = cooldown_prefs()
                local key = kind == "toggle_auto_open" and "auto_open" or "auto_close"
                ui[key] = not ui[key]
                refresh_ui()
            elseif kind == "toggle_minimap" then
                local ui = cooldown_prefs()
                ui.minimap.hide = not ui.minimap.hide
                if app.minimap and not offline_demo_active() then app.minimap:set_visible(not ui.minimap.hide) end
                refresh_ui()
            elseif kind == "reset_pos" then
                local ui = cooldown_prefs()
                ui.point, ui.x, ui.y = "CENTER", 0, 0
                if app.view then app.view:restore_position(ui) end
            elseif kind == "demo_lm" then
                start_demo()
            elseif kind == "demo_raider" then
                start_raider_demo()
            elseif kind == "live_test" and not offline_demo_active() then
                if app.run_mode == "live_test" then exit_session() else start_live_test() end
            elseif kind == "toggle_practice" and not offline_demo_active() then
                set_practice(not app.practice_loot)
            elseif kind == "diagnostic" then
                diagnostic()
            elseif kind == "lm_claim" then
                local ok, close_res = Store.set_lm_claim(app.state, a, b, "", now)
                if ok then
                    if close_res then finalize_close(close_res) end
                    refresh_ui()
                end
            elseif kind == "proxy_claim" then
                local res = Store.set_proxy_claim(app.state, a, b, c, now)
                if res then
                    if res.close_result then
                        finalize_close(res.close_result)
                    end
                    refresh_ui()
                end
            elseif kind == "raider_claim" then
                local msg = Store.choose_raider_claim(app.state, a, b)
                if msg then
                    broadcast_claim(msg)
                    refresh_ui()
                end
            elseif kind == "reopen_claim" then
                if Store.reopen_raider_window(app.state, now) then refresh_ui() end
            elseif kind == "raider_hide" then
                Store.hide_raider_window(app.state)
                refresh_ui()
            elseif kind == "retry_raider_claim" then
                local rw = app.state.raider_window
                if not rw or rw ~= a or rw.batch_id ~= b or rw.status ~= "open" or rw.hidden
                    or now >= rw.closes_at or not rw.visible_items or #rw.visible_items == 0 then return end
                refresh_raider_ui(now)
            elseif kind == "reopen_raider" then
                Store.reopen_raider_window(app.state, now)
                refresh_ui()
            elseif kind == "give_item" then
                if b then
                    local current = Store.loot_master_view(app.state, now, {blocked = delivery_block(now)})
                    local item = current.items[b.index]
                    if not item or not item.action.enabled or item.slot_key ~= a or item.winner ~= b.winner
                        or item.revision ~= b.revision or item.record ~= b.record then return end
                end
                give_active_item(a)
            elseif kind == "record_unclaimed_trade" then
                if app.run_mode == "demo_lm" then
                    local item = Store.loot_master_view(app.state, now).selected
                    if item and item.slot_key == a and item.action.kind == "trade" then
                        for _, name in ipairs(item.action.names) do
                            if name == b then item.record.reported_to = name end
                        end
                    end
                elseif app.run_mode == "live" and Store.record_unclaimed_trade(app.state, a, b, now) then
                    sync_saved_db()
                end
                refresh_ui()
            elseif kind == "reassign_offline" then
                app.action_hint = ""
                local awards = Store.reassign_offline_winner(app.state, a, now)
                if awards then
                    broadcast_awards(awards)
                    sync_saved_db()
                    refresh_ui()
                end
            elseif kind == "take_over" and app.run_mode == "live" then
                local compact = app.loot_master and app.loot_master:is_shown()
                local self_name = Client.player_name(api)
                app.action_hint = ""
                local handoff_ev, err = Store.take_over(app.state, self_name, now)
                if not handoff_ev then
                    if err == "not_in_raid" or err == "officer_not_online_in_raid" then
                        app.action_hint = "You must be online in the raid group to take over loot."
                    elseif err == "unsupported_writer" then
                        app.action_hint = "Both loot masters need addon version " .. app.state.data.min_writer_version .. " or later."
                        Client.message(api, app.action_hint)
                    end
                    refresh_ui()
                    return
                end
                broadcast_handoff(handoff_ev)
                if app.last_roster_info and app.last_roster_info.self_rank == 2 then
                    Client.set_master_looter(api, self_name)
                end
                if app.practice_loot and not live_loot_busy(now) then
                    local members, info = read_roster()
                    if is_active_writer(info) then start_practice(members, info, now) end
                end
                if app.loot_open then
                    open_corpse(now, true)
                end
                sync_saved_db()
                if compact then app.show_loot_master() else refresh_ui() end
            elseif kind == "end_raid" then
                app:end_raid(now)
            elseif kind == "toggle_pass" then
                app.action_hint = ""
                local awards = Store.toggle_pass(app.state, a, b, now, c)
                if awards then
                    broadcast_awards(awards)
                    sync_saved_db()
                    refresh_ui()
                end
            elseif kind == "save_pos" then
                local ui = cooldown_prefs()
                ui.point, ui.x, ui.y = a, b, c
            elseif kind == "toggle_tt" and app.run_mode == "live" then
                local ui = cooldown_prefs()
                ui.disable_tt = not ui.disable_tt
                Client.bind_tt(api)
                Client.message(api, "Type /reload to apply the /tt setting.")
                refresh_ui()
            elseif kind == "toggle_flight_timer" then
                local ui = cooldown_prefs()
                ui.flight_timer = ui.flight_timer == false
                sync_saved_db()
                if not offline_demo_active() and app.run_mode == "live" then
                    app.sync_flight_ui()
                end
                refresh_ui()
            elseif kind == "toggle_flight_land_early" then
                local ui = cooldown_prefs()
                ui.flight_land_early = ui.flight_land_early == false
                sync_saved_db()
                if not offline_demo_active() and app.run_mode == "live" then
                    app.sync_flight_ui()
                end
                refresh_ui()
            elseif kind == "toggle_flight_news" then
                local ui = cooldown_prefs()
                ui.flight_news = ui.flight_news == false
                sync_saved_db()
                if not offline_demo_active() and app.run_mode == "live" then
                    app.sync_flight_ui()
                end
                refresh_ui()
            elseif kind == "raid_scale" and (app.run_mode == "live" or offline_demo_active()) and (a == nil or (type(a) == "number" and a >= 0.8 and a <= 1.6)) then
                if Client.in_combat(api) then
                    Client.message(api, "Wait for combat to end.")
                    refresh_ui()
                    return
                end
                local ui = cooldown_prefs()
                ui.raid_scale = a
                if app.raid_tools then app.raid_tools:scale_frames(UI.raid_window_scale(api, ui)) end
                refresh_ui()
            elseif kind == "save_scale" then
                cooldown_prefs().scale = a
            elseif kind == "demo_exit" then
                end_demo()
            elseif kind == "practice_exit" then
                set_practice(false)
            end
        end, family_of(kind))
    end

    -- Each page that a person opens is remembered for the next time.
    local handle_action_inner = app.handle_action
    function app.return_to_page(page, current)
        if not sync_active(true) then return end
        if not page_available(page) or page == current then page = "loot" end
        app.handle_action("open_" .. page)
    end
    function app.handle_action(kind, a, b, c)
        if not sync_active(true) then return end
        handle_action_inner(kind, a, b, c)
        if type(kind) == "string" and kind:sub(1, 5) == "open_" then remember_page() end
    end

    -- A hello comes on the guild channel. A reply comes by whisper. Any other channel is nothing.
    -- It uses the real session in every mode (also during the demo).
    local function on_version_message(text, channel, sender)
        local is_hello = channel == SyncBus.VERSION_GUILD
        if not is_hello and channel ~= SyncBus.WHISPER then return end
        local version = SyncBus.decode_version(text)
        local sender_clean = Rule.strip_realm(sender or "")
        if not version or sender_clean == "" then return end
        if Rule.lower_trim(sender_clean) == Rule.lower_trim(Client.player_name(api)) then return end
        local session = app.version_session
        local previous_version = session.newer_version
        local res = Store.on_version_message(session, version, sender_clean, is_hello)
        if res.update_notice then session.notice_pending = true end
        -- Only a reply that was really sent uses up the one reply for this sender.
        if update_version and res.reply then
            local sent, reason = Client.send_version_message(api, SyncBus.encode_version(update_version), sender)
            if sent then Store.mark_version_replied(session, sender_clean) end
            if reason == "throttled" then app.craft_throttled_until = app.craft_clock + 10 end
        end
        if session.newer_version ~= previous_version then refresh_ui() end
    end

    -- Show a new boss pick at once in Raid Tools and in the Strategy tab.
    local function strategy_pick_changed()
        if app.raid_tools then
            app.raid_tools.overview_at = nil
            app.raid_tools:render()
        end
        if app.strategy_view and app.strategy_view.panel and app.strategy_view.render_panel then app.strategy_view:render_panel() end
    end

    function app.send_strategy_pick(item)
        if not sync_active(false) or type(item) ~= "table" then return false end
        if not module_enabled("strategy") then return false end
        local name = item.boss or item.boss_key or "Strategy"
        if offline_demo_active() then
            app.strategy_pick = item
            app.demo_strategy_shown = {night = item.night, boss_key = item.boss_key, clock = Client.clock_text(api)}
            Client.message(api, name .. " sent to the raid.")
            strategy_pick_changed()
            return true
        end
        local _, _, info = Client.read_roster(api)
        if not info.in_raid or (info.self_rank ~= 1 and info.self_rank ~= 2) then
            Client.message(api, "Only the raid lead and assistants can show a strategy to the raid.")
            return false
        end
        if Client.chat_lockdown(api) then
            Client.message(api, "The game blocks addon messages now. Try again after combat.")
            return false
        end
        local now = Client.monotonic(api) or app.craft_clock
        if app.strategy_last_send and now - app.strategy_last_send < 2 then
            Client.message(api, "Wait two seconds before you show another strategy.")
            return false
        end
        local body = item and Strategy.encode_pick(item.night, item.boss_key, item.id)
        if not body then return false end
        -- Count failed sends too: the client can throttle a call after taking it.
        app.strategy_last_send = now
        if not Client.send_strategy_message(api, body) then
            Client.message(api, "Could not show the strategy to the raid. Try again.")
            return false
        end
        app.strategy_pick = {night = item.night, boss_key = item.boss_key, id = item.id}
        app.strategy_shown = {night = item.night, boss_key = item.boss_key, clock = Client.clock_text(api)}
        Client.message(api, name .. " sent to the raid.")
        strategy_pick_changed()
        return true
    end

    function app.set_module(name, enabled)
        if not sync_active(false) or not app.live_state then return false end
        local known = false
        for _, module in ipairs(Store.MODULES) do if module.name == name then known = true; break end end
        if not known then return false end
        if offline_demo_active() then
            Store.set_module(app.state.db, name, enabled)
            refresh_ui()
            return true
        end
        -- The Lead bar owns secure marker buttons. Its visibility is protected.
        if name == "lead_bar" and Client.in_combat(api) then
            app.pending_modules = app.pending_modules or {}
            app.pending_modules[name] = enabled
            Client.message(api, "Wait for combat to end.")
            return true
        end
        Store.set_module(app.live_state.db, name, enabled)
        if name == "strategy" and enabled and not offline_demo_active()
            and app.strategy_data_raw ~= api.TigerQuartermasterStrategies then
            app.strategy_data_raw = api.TigerQuartermasterStrategies
            load_strategies(app.strategy_data_raw, "action")
            restore_live_edits()
        end
        if name == "strategy" and not enabled then
            app.strategy_pick, app.strategy_shown = nil, nil
            app.live_state.db.strategy_pending, app.live_state.db.strategy_pending_at = nil, nil
            if app.strategy_view then
                app.strategy_view.selected, app.strategy_view.waiting = nil, nil
                Client.method(app.strategy_view.frame, "Hide")
                if app.strategy_view.panel then Client.method(app.strategy_view.panel, "Hide") end
            end
            if app.view and not app.view.sub then app.view.strategy_open = false end
        end
        sync_saved_db()
        refresh_ui()
        return true
    end

    -- True when a busy event has nothing to do. These two checks run before the guard of on_event.
    local function skip_busy_event(event)
        if event == "GET_ITEM_INFO_RECEIVED" then
            local waiting = app.state and app.state.raider_window and app.state.raider_window.status == "waiting_info"
            local showing = app.view and not app.view.sub and (app.view.crafts_open or app.view.orders_open or app.view.order_create) and app.view:is_shown()
            local folded = app.guild_ops and app.guild_ops.desk and Client.method(app.guild_ops.desk.frame, "IsVisible") == true
            local waiting_bank = app.guild_ops and app.guild_ops.guild_bank_open
                and app.guild_ops.guild_bank_active_tab == nil and not app.guild_ops.guild_bank_ready
            return not waiting and not showing and not folded and not waiting_bank
        end
        if event == "GUILD_ROSTER_UPDATE" then
            if app.reading_craft_roster then return true end
            -- A second change can have the same counts. Check it before saving upload permissions.
            app.craft_roster_dirty = true
            local clock = Client.monotonic(api) or app.craft_clock
            if app.craft_roster_echo_until and clock < app.craft_roster_echo_until then
                return true
            end
            if app.crafts and app.crafts.roster and app.craft_roster_stamp and app.craft_roster_read_at
                and clock - app.craft_roster_read_at < 5
            then
                local stamp = Client.guild_roster_stamp(api)
                if stamp and stamp == app.craft_roster_stamp then return true end
            end
        end
        return false
    end

    local function dispatch_guild_ops(event, arg1, arg2, arg3, arg4)
        app.guild_ops:event(event, arg1, arg2, arg3, arg4)
    end

    local function dispatch_event(event, arg1, arg2, arg3, arg4)
            if app.guild_ops then app.guild_ops:event(event, arg1, arg2, arg3, arg4) end
            local session = app.version_session
            if event == "CHAT_MSG_SYSTEM" then
                local name = Client.unreachable_name(api, arg1)
                if name and Client.recent_whisper(api, name) then
                    local crafts = current_crafts()
                    if crafts and Crafts.mark_offline(crafts, name) and app.view and app.view.crafts_open then refresh_ui() end
                end
                return
            end
            if event == "PLAYER_LOGOUT" then
                app.stop_flight_poll()
                app.pending_flight = nil
                app.active_flight = nil
                app.flight_prompted = false
                if app.flight_timer_bar then
                    app.flight_timer_bar:hide()
                end
                if app.flight_news_banner and app.flight_news_banner:is_shown() then
                    app.flight_news_banner:hide()
                end
                if app.flight_news_reader and app.flight_news_reader:is_shown() then
                    app.flight_news_reader:hide()
                end
                if app.guild_ops and app.guild_ops.stop_scroll_drags then
                    app.guild_ops:stop_scroll_drags()
                end
                local db = app.live_state and app.live_state.db
                if db then
                    local crafts = app.run_mode == "live" and current_crafts() or app.crafts
                    if app.craft_roster_dirty then
                        if not Client.in_combat(api) and app.run_mode == "live" and crafts then
                            refresh_craft_roster(crafts, Client.now(api))
                        else
                            db.guild_sync = nil
                        end
                    elseif confirmed_live_roster(crafts) then
                        Store.sync_guild_membership(db, crafts.roster, crafts.key)
                        if app.talents_due then scan_talents(crafts, true) end
                    else
                        db.guild_sync = nil
                    end
                    sync_saved_db()
                end
                return
            end
            if event == "GUILDBANKFRAME_OPENED" or event == "GUILDBANKFRAME_CLOSED"
                or event == "GUILDBANKBAGSLOTS_CHANGED" or event == "GUILDBANK_UPDATE_TABS"
                or event == "PLAYER_INTERACTION_MANAGER_FRAME_SHOW"
                or event == "PLAYER_INTERACTION_MANAGER_FRAME_HIDE" then
                return
            end
            if event == "TAXIMAP_OPENED" then
                app.ensure_taxi_hooks()
                app.pending_flight = nil
                app.taxi_map = Client.taxi_map_snapshot(api)
                return
            end
            if event == "PLAYER_CONTROL_LOST" or event == "TAXIMAP_CLOSED" then
                app.on_flight_event(true)
                return
            end
            if event == "PLAYER_CONTROL_GAINED" then
                app.on_flight_event(false)
                return
            end
            if event == "PLAYER_EQUIPMENT_CHANGED" or event == "UNIT_INVENTORY_CHANGED" then
                gear_changed()
                return
            end
            if event == "PLAYER_ENTERING_WORLD" then
                -- Wait for refresh_craft_roster below so talent scans only run after guild confirmation.
                app.talents_due = true
                app.ensure_taxi_hooks()
                if Client.on_taxi(api) or app.active_flight ~= nil
                    or (app.live_state and app.live_state.db and app.live_state.db.active_flight ~= nil) then
                    app.on_flight_event(false)
                end
                gear_changed()
                app.news_due = Client.now(api) + 3
                if update_version and not session.hello_first_at then
                    session.hello_first_at = Client.now(api)
                    session.hello_next_at = session.hello_first_at + Main.VERSION_HELLO_DELAY
                end
            elseif TALENT_EVENTS[event] then
                scan_talents()
            end
            if event == "CHAT_MSG_ADDON" and arg1 == "TigerQMST" then
                if not app.live_state or not Store.module_enabled(app.live_state.db, "strategy") then return end
                if arg3 ~= "RAID" or offline_demo_active() then return end
                local _, _, info = Client.read_roster(api)
                if not info.in_raid then return end
                local pick = Strategy.accept_pick(arg2, arg4, info.member_ranks)
                if pick then
                    app.strategy_pick = pick
                    -- Another lead can show a boss too. The last pick is the one that is shown.
                    app.strategy_shown = {night = pick.night, boss_key = pick.boss_key, clock = Client.clock_text(api)}
                    local item = Strategy.find(pick.night, pick.boss_key)
                    if Strategy.pick_available(pick, item) then
                        app.live_state.db.strategy_pending, app.live_state.db.strategy_pending_at = nil, nil
                    else
                        app.live_state.db.strategy_pending, app.live_state.db.strategy_pending_at = arg2, Client.now(api)
                    end
                    sync_saved_db()
                    if app.strategy_view then app.strategy_view:receive(pick) end
                    strategy_pick_changed()
                end
                return
            end
            if event == "CHAT_MSG_ADDON" and arg1 == SyncBus.VERSION_PREFIX then
                on_version_message(arg2, arg3, arg4)
                return
            end
            if not offline_demo_active() and app.calendar_reload_pending and app.live_state and
                (event == "PLAYER_REGEN_ENABLED" or event == "GROUP_ROSTER_UPDATE" or
                    event == "PLAYER_ENTERING_WORLD" or event == "ZONE_CHANGED_NEW_AREA")
            then
                resume_calendar_send()
            end
            if event == "PLAYER_REGEN_ENABLED" and app.pending_modules then
                local pending = app.pending_modules
                app.pending_modules = nil
                for name, enabled in pairs(pending) do app.set_module(name, enabled) end
            end
            if event == "PLAYER_REGEN_ENABLED" and not offline_demo_active() and app.raid_tools then
                app.raid_tools:flush_pending_scale()
            end
            local craft_roster_refreshed = false
            if event == "PLAYER_REGEN_ENABLED" then
                if app.clear_roster_values then app.clear_roster_values() end
                if app.craft_roster_dirty and app.run_mode == "live" and ensure_state() then
                    app.craft_roster_dirty = false
                    local crafts = current_crafts()
                    if crafts then
                        refresh_craft_roster(crafts, Client.now(api))
                        craft_roster_refreshed = true
                    end
                end
                if app.talents_due then scan_talents() end
            end
            if event == "PLAYER_ENTERING_WORLD" or event == "PLAYER_GUILD_UPDATE"
                or event == "GUILD_ROSTER_UPDATE" or event == "GUILD_RANKS_UPDATE"
            then
                if ensure_state() then
                    local craft_session = current_crafts()
                    if craft_session then
                        local view_shown = app.view and app.view:is_shown()
                        refresh_craft_roster(craft_session, Client.now(api), event ~= "PLAYER_ENTERING_WORLD")
                        if view_shown and (app.view.crafts_open or app.view.sub or app._officer_ui_stale()) then
                            refresh_ui()
                        end
                    end
                end
                if event ~= "PLAYER_ENTERING_WORLD" then return end
            end
            if not offline_demo_active() and (event == "PLAYER_REGEN_ENABLED" or event == "GROUP_ROSTER_UPDATE"
                or event == "RAID_ROSTER_UPDATE" or event == "PLAYER_ENTERING_WORLD" or event == "ZONE_CHANGED_NEW_AREA")
            then
                resume_orders_send()
            end

            if event == "RAID_ROSTER_UPDATE" then
                if not offline_demo_active() and app._officer_ui_stale() then refresh_ui() end
                return
            end

            if event == "GROUP_ROSTER_UPDATE"
                or event == "PARTY_LOOT_METHOD_CHANGED"
                or event == "UNIT_CONNECTION"
                or event == "PLAYER_ENTERING_WORLD" or event == "ZONE_CHANGED_NEW_AREA"
            then
                if (event == "PLAYER_ENTERING_WORLD" or event == "ZONE_CHANGED_NEW_AREA")
                    and app.state and app.state.in_raid and not offline_demo_active() then
                    app.state.presence_sent = false
                end
                refresh_roster(false)
                return
            end
            if offline_demo_active() and event ~= "CHAT_MSG_ADDON" then return end
            if not ensure_state() then return end
            local now = Client.now(api)

            local profession_event = PROFESSION_EVENTS[event]
            if profession_event then
                local craft_session = current_crafts()
                if not craft_session or app.scanning_crafts then return end
                local family, action = profession_event[1], profession_event[2]
                local open = craft_session.scan
                local legacy_trade = Client.capabilities(api).craft_trade
                if family == "modern" and open and open.family == "trade" and legacy_trade then return end
                if family == "trade" and action ~= "close" and not legacy_trade then family = "modern" end
                if action == "close" then
                    if open and (open.family == family or (family == "trade" and open.family == "modern")) then craft_session.scan = nil end
                elseif action == "show" or (open and open.family == family) then
                    local clock = Client.monotonic(api) or app.craft_clock
                    craft_session.scan = {family = family, profession = Client.profession_window_identity(api, family), due = clock + 0.5}
                end
            elseif event == "GET_ITEM_INFO_RECEIVED" then
                if app.state.raider_window and app.state.raider_window.status == "waiting_info" then
                    process_raider_item_eval(now)
                end
                if app.view and not app.view.sub and (app.view.crafts_open or app.view.orders_open or app.view.order_create) and app.view:is_shown() then
                    if not app.menu_open() then
                        refresh_ui()
                    end
                end
                app.schedule_folded_item_repaint()
            elseif event == "PLAYER_REGEN_DISABLED" then
                if app.guild_ops and app.guild_ops.stop_scroll_drags then
                    app.guild_ops:stop_scroll_drags()
                end
                if app.flight_timer_bar and app.flight_timer_bar:is_shown() then
                    app.flight_timer_bar:hide()
                end
                if app.flight_news_banner and app.flight_news_banner:is_shown() then
                    app.flight_news_banner:hide()
                end
                if app.flight_news_reader and app.flight_news_reader:is_shown() then
                    app.flight_news_reader:hide()
                end
                if app.orders_reload_pending or app.calendar_reload_pending then refresh_ui() end
                sync_update_popup()
                sync_news_popup()
                refresh_raider_ui(now)
            elseif event == "PLAYER_REGEN_ENABLED" then
                if app.active_flight and not offline_demo_active() and app.run_mode == "live" then
                    app.sync_flight_ui()
                end
                if app.view and app.view:is_shown() and not Client.reload_blocked(api) then
                    if app.view.sub or craft_roster_refreshed or app._officer_ui_stale() then
                        refresh_ui()
                    else
                        refresh_raider_ui(now)
                        sync_update_popup()
                    end
                else
                    refresh_raider_ui(now)
                    sync_update_popup()
                end
            elseif event == "CHAT_MSG_WHISPER" then
                if app.run_mode == "live" and Client.readable_string(api, arg1) and Client.readable_string(api, arg2) then
                    local reply = Store.chain_whisper(app.state, arg1, arg2, now)
                    if reply then
                        app:chain_whisper(reply, arg2)
                        sync_saved_db()
                    end
                end
            elseif event == "BAG_UPDATE_DELAYED" then
                if app.run_mode == "live" and app.state.in_raid then
                    local possession = app:chain_possession(app.state)
                    local signature = possession and table.concat(possession, ",")
                    if app.chain_possession_signature ~= signature then
                        app.chain_possession_signature = signature
                        app.state.presence_sent = false
                        send_presence_if_needed()
                    end
                end
            elseif event == "LOOT_OPENED" then
                app.loot_open = true
                sync_news_popup()
                -- The count is saved with the install, so a /reload never gives a fallback loot key twice.
                local saved_db = app.live_state and app.live_state.db
                app.loot_open_seq = math_max(app.loot_open_seq, tonumber(saved_db and saved_db.loot_open_seq) or 0) + 1
                if saved_db then saved_db.loot_open_seq = app.loot_open_seq end
                app.loot_state = nil
                if app.run_mode == "live_test" then return end
                stop_practice_for_real_loot(now)
                if app.practice_loot then
                    local members, info = read_roster()
                    local exited_practice = false
                    if app.run_mode == "practice_loot" and not is_active_writer(info) then
                        exited_practice = exit_session(false, true)
                    end
                    if app.run_mode == "live" then
                        sync_live_roster(members, info, now, false, true)
                        if is_active_writer(info) and not live_loot_busy(now) then
                            start_practice(members, info, now)
                        elseif exited_practice then
                            app.on_flight_event(false)
                        end
                    else
                        if not app.live_state.data then Demo.add_session_members(app.state.data, members) end
                        Store.on_roster_update(app.state, members, now)
                    end
                end
                app.action_hint = ""
                local res = open_corpse(now)
                if res.new_count > 0 or res.reopened or live_loot_busy(now) then close_crafts_for_loot() end
                if (res.new_count > 0 or res.reopened or app.state.can_take_over)
                    and (app.state.role == "deciding" or app.state.can_take_over)
                    and app.live_state.db.ui.auto_open
                then
                    if loot_tab_visible() then
                        refresh_ui()
                    else
                        app.show_loot_master()
                    end
                else
                    refresh_ui()
                end
            elseif event == "UI_ERROR_MESSAGE" then
                local message = Client.readable_string(api, arg2) and arg2 or arg1
                if not Client.readable_string(api, message) then return end
                for i = 1, #LOOT_ERROR_KEYS do
                    local key = LOOT_ERROR_KEYS[i]
                    if message == api[key] then
                        for _, pending in pairs(app.pending_ml) do
                            if pending.state == app.state and now - pending.at <= 2 then
                                pending.game_error, app.action_hint = message, message
                                refresh_ui()
                                return
                            end
                        end
                    end
                end
            elseif event == "LOOT_SLOT_CLEARED" then
                local slot = arg1
                local pending = Client.readable_number(api, slot) and app.pending_ml[slot] or nil
                if pending and now - pending.at <= DELIVERY_CONFIRM_SECONDS then
                    if Client.slot_has_item(api, slot, pending.source_slot_key, pending.item_id, pending.name) == false then
                        app.pending_ml[slot] = nil
                        if rehearsal_active() and pending.state == app.live_state then return end
                        record_delivery(pending.state, {
                            item_id = pending.item_id,
                            name = pending.name,
                            to = pending.to,
                            how = "master_loot",
                            slot_key = pending.slot_key,
                            expect_chat_echo = true,
                        }, now)
                    end
                end
            elseif event == "LOOT_CLOSED" then
                app.loot_open = false
                app.pending_ml = {}
                if app.run_mode == "live_test" then return end
                if app.loot_master and app.loot_master:is_shown() then
                    app.action_hint = ""
                    refresh_ui()
                end
                if app.loot_master and app.live_state.db.ui.auto_close and not app.state.can_take_over
                    and Store.is_batch_done(app.state) then
                    app.loot_master:hide()
                    app.lm_hidden = nil
                end
                sync_update_popup()
            elseif event == "CHAT_MSG_LOOT" then
                if app.run_mode == "live_test" then return end
                local message = arg1
                local parsed = Client.parse_loot_message(api, message)
                if parsed then
                    local matched_slot = nil
                    local delivery_state = app.state
                    local parsed_to = Rule.lower_trim(Rule.strip_realm(parsed.to or ""))
                    for pslot, pending in pairs(app.pending_ml) do
                        local pending_to = Rule.lower_trim(Rule.strip_realm(pending.to or ""))
                        local recipient_matches = (parsed_to ~= "" and parsed_to == pending_to)
                        local slot_cleared = Client.slot_has_item(api, pslot, pending.source_slot_key, pending.item_id, pending.name) == false
                        if now - pending.at <= DELIVERY_CONFIRM_SECONDS
                            and Rule.same_item(pending.item_id, pending.name, parsed.item_id, parsed.name)
                            and (recipient_matches or slot_cleared)
                        then
                            parsed.slot_key = pending.slot_key
                            parsed.how = "master_loot"
                            matched_slot = pslot
                            delivery_state = pending.state
                            break
                        end
                    end
                    if matched_slot then
                        app.pending_ml[matched_slot] = nil
                    else
                        local practice = find_practice_item(parsed, now)
                        if practice then
                            if not practice.state then return end
                            delivery_state = practice.state
                        end
                        parsed.how = (app.loot_open and app.loot_method == "master") and "master_loot" or "loot_message"
                    end
                    if rehearsal_active() and delivery_state == app.live_state then return end
                    record_delivery(delivery_state, parsed, now)
                end
            elseif event == "TRADE_SHOW" then
                app.last_closed_trade = nil
                app.trade = {
                    state = app.state,
                    target = Client.npc_name(api),
                    items = {},
                    recorded = false,
                }
            elseif event == "TRADE_PLAYER_ITEM_CHANGED" then
                local slot = arg1
                if app.trade and Client.readable_number(api, slot) and slot >= 1 and slot <= 6 then
                    app.trade.items[slot] = Client.read_trade_item(api, slot)
                end
            elseif event == "UI_INFO_MESSAGE" then
                local a, b = arg1, arg2
                if not Client.accessible_value(api, a) or not Client.accessible_value(api, b) then return end
                local msg = type(b) == "string" and b or (type(a) == "string" and a or "")
                local is_trade_done = (msg == "Trade complete.")
                    or (api.ERR_TRADE_COMPLETE and msg == api.ERR_TRADE_COMPLETE)
                    or (api.LE_GAME_ERR_TRADE_COMPLETE and a == api.LE_GAME_ERR_TRADE_COMPLETE)
                if is_trade_done then
                    local trade = app.trade
                    if not trade and app.last_closed_trade
                        and (now - (app.last_closed_trade.closed_at or 0)) <= 3
                    then
                        trade = app.last_closed_trade
                    end
                    if trade and app.run_mode ~= "live_test"
                        and (not rehearsal_active() or trade.state ~= app.live_state)
                    then
                        complete_trade_observation(trade)
                        app.last_closed_trade = nil
                    end
                end
            elseif event == "TRADE_CLOSED" then
                if app.trade and not app.trade.recorded then
                    app.trade.closed_at = now
                    app.last_closed_trade = app.trade
                end
                app.trade = nil
            elseif event == "CHAT_MSG_ADDON" then
                local prefix, text, channel, sender = arg1, arg2, arg3, arg4
                if prefix == Crafts.PREFIX then
                    local craft_session = app.crafts
                    if app.run_mode == "live" and craft_session and app.craft_registered then
                        local accepted, source = Crafts.receive(craft_session, text, channel, sender, app.craft_clock, now)
                        if accepted then
                            Store.defer_craft(app.live_state, craft_session, accepted, source, now)
                            if app.view and app.view.crafts_open then refresh_ui() end
                        end
                    end
                elseif prefix == Client.ORDERS_PREFIX then
                    local craft_session = app.crafts
                    if app.run_mode == "live" and ns.WorkOrders and app.orders_registered and app.orders_gossip and craft_session and craft_session.roster
                        and craft_session.roster.name == ns.WorkOrders.GUILD then
                        local peer = Crafts.identity(sender, craft_session.realm)
                        local member = peer and craft_session.roster.members[peer]
                        if member and peer ~= craft_session.key and member.online ~= false then
                            local before = ns.WorkOrders.gossip_available_count(app.live_state.db, app.orders_gossip, app.craft_clock)
                            local accepted = ns.WorkOrders.gossip_receive(app.live_state.db, app.orders_gossip, app.craft_clock, now, text, channel, peer, Crafts.character_name(member.name))
                            if accepted and app.view and (app.view.orders_open or before ~= ns.WorkOrders.gossip_available_count(app.live_state.db, app.orders_gossip, app.craft_clock)) then
                                refresh_ui()
                            end
                        end
                    end
                elseif prefix == SyncBus.PREFIX and (channel == SyncBus.CHANNEL or channel == SyncBus.WHISPER) then
                    local self_name = Client.player_name(api)
                    local sender_clean = Rule.strip_realm(sender or "")
                    if sender_clean ~= "" and Rule.lower_trim(sender_clean) ~= Rule.lower_trim(self_name) then
                        local msg = SyncBus.receive(app.receiver, sender_clean, text, Client.monotonic(api) or now)
                        -- A claim comes only by whisper, every other message only on the raid channel.
                        if msg and SyncBus.channel_of(msg.kind) ~= channel then msg = nil end
                        if msg and offline_demo_active()
                            and msg.kind ~= "presence" and msg.kind ~= "handoff"
                        then
                            msg = nil
                        end
                        if msg and rehearsal_active()
                            and msg.kind ~= "presence" and msg.kind ~= "claim" and msg.kind ~= "handoff"
                        then
                            msg = nil
                        end
                        if msg then
                            app.wire_names[Rule.lower_trim(sender_clean)] = sender
                            if msg.kind == "legacy" then
                                local noted, notice = Store.on_remote_legacy(app.state, msg, sender_clean, now)
                                if notice then Client.print_notice(api, Main.OLD_WRITER_NOTICE_TEXT) end
                                if noted then refresh_ui() end
                            elseif msg.kind == "presence" then
                                local key = Rule.lower_trim(sender_clean)
                                app.raid_presence[key] = { msg = msg, at = now }
                                if rehearsal_active() then
                                    Store.on_remote_presence(app.live_state, msg, sender_clean, now)
                                end
                                local state = offline_demo_active() and app.live_state or app.state
                                local pres = Store.on_remote_presence(state, msg, sender_clean, now, session)
                                if pres then
                                    if Store.can_repair(state, sender_clean) then app.digest_due = app.digest_due or now end
                                    local open = Store.current_open(state)
                                    if app.run_mode == "live" and open and state == app.state and Store.receipt(state, sender_clean) then
                                        if now >= (state.claim_window.resume_at or 0) then
                                            state.claim_window.resume_at = now + 3
                                            broadcast_open(open)
                                        end
                                        app:send_receipt(sender, open.batch_id)
                                    end
                                    if state.chain_walk and state.role == "deciding" then app.chain_resync_pending = true end
                                    if pres.update_notice then session.notice_pending = true end
                                    if pres.close_result then
                                        finalize_close(pres.close_result)
                                    end
                                    refresh_ui()
                                end
                            elseif msg.kind == "chain_offer" then
                                local accepted, resend = Store.on_chain_offer(app.state, msg, sender_clean, now, Client.server_time(api))
                                if resend then app:chain_reply("pass", now) end
                                if accepted then app:chain_window(now) end
                            elseif msg.kind == "chain_reply" then
                                if Store.chain_reply(app.state, msg, sender_clean, "addon", now) then sync_saved_db() end
                            elseif msg.kind == "chain_status" then
                                if Store.on_chain_status(app.state, msg, sender_clean, now, Client.server_time(api)) then app:chain_window(now) end
                            elseif msg.kind == "open" then
                                if Store.on_remote_open(app.state, msg, sender_clean, now) then
                                    app.claim_retry_at = nil
                                    close_crafts_for_loot()
                                    if msg.boss:match("^Practice loot %(") then
                                        track_practice_items(msg.items, nil, now)
                                    elseif msg.boss ~= "Dry Run (Test)" then
                                        for _, item in ipairs(msg.items) do forget_practice_item(item) end
                                    end
                                    process_raider_item_eval(now)
                                    sync_update_popup()
                                end
                            elseif msg.kind == "digest" and app.state.in_raid and claim_target()
                                and Rule.lower_trim(Store.claim_target(app.state)) == Rule.lower_trim(sender_clean) then
                                if app.next_request == math.huge or app.state.digest_writer ~= Store.claim_target(app.state) then
                                    app.next_request = nil
                                end
                                app.state.digest_writer = Store.claim_target(app.state)
                                app.state.digest = msg.entries
                                app.state.gaps = Store.digest_gaps(app.state, msg.entries)
                                app:night_sync(now)
                                refresh_ui()
                            elseif msg.kind == "repair" then
                                app:queue_repairs(sender_clean, msg.keys, now)
                            elseif msg.kind == "receipt" then
                                if Store.on_receipt(app.state, msg, sender_clean) then refresh_ui() end
                            elseif msg.kind == "claim" then
                                local ok, close_res = Store.on_remote_claim(app.state, msg, sender_clean, now)
                                if not ok and close_res == "window_closed" then refresh_ui() end
                                if ok then
                                    if app.run_mode == "live" then
                                        app.receipts = app.receipts or {}
                                        app.receipts[sender] = {at = app.craft_clock + 1, batch = msg.batch_id}
                                    end
                                    if close_res then
                                        finalize_close(close_res)
                                        refresh_ui()
                                    else
                                        app.claim_redraw = true
                                    end
                                end
                            elseif msg.kind == "close" then
                                if Store.on_remote_close(app.state, msg, sender_clean, now) then
                                    refresh_ui()
                                end
                            elseif msg.kind == "handoff" then
                                if app.run_mode ~= "live" then
                                    local members, info = read_roster()
                                    if info.in_raid then
                                        app.live_state.in_raid = true
                                        app.live_state.raid_members = members
                                        app.live_state.member_ranks = info.member_ranks
                                        if info.master_looter and info.master_looter ~= "" then
                                            app.live_state.last_known_ml = info.master_looter
                                        end
                                        if info.raid_leader and info.raid_leader ~= "" then
                                            app.live_state.last_known_rl = info.raid_leader
                                        end
                                    end
                                end
                                if Store.on_remote_handoff(app.live_state, msg, sender_clean) then
                                    if rehearsal_active() then exit_session() end
                                    app.live_state.presence_sent = false
                                    send_presence_if_needed()
                                    -- The new writer needs the open claims of this window: send all of them again.
                                    app.claim_retry_at = nil
                                    resend_claims(true)
                                    refresh_ui()
                                end
                            elseif msg.kind == "award" or msg.kind == "given" then
                                local receive = msg.kind == "award" and Store.on_remote_award or Store.on_remote_given
                                if receive(app.state, msg, sender_clean) then
                                    keep_live_loot()
                                    app.live_stamp = nil
                                    if app.state.digest then app.state.gaps = Store.digest_gaps(app.state, app.state.digest) end
                                    forget_practice_item(msg)
                                    refresh_ui()
                                end
                            end
                        end
                    end
                end
            end
    end

    local function on_event(event, ...)
        local arg1, arg2, arg3, arg4 = ...
        if event == "CHAT_MSG_ADDON" and not Client.readable_string(api, arg1) then return end
        if event == "UNIT_INVENTORY_CHANGED" and (not Client.readable_string(api, arg1) or arg1 ~= "player") then return end
        if event == "CHAT_MSG_ADDON" and arg1 == "TigerQMT" then
            if app.guild_ops then guard_call(event, nil, dispatch_guild_ops, event, arg1, arg2, arg3, arg4) end
            return
        end
        if event == "CHAT_MSG_ADDON"
            and arg1 ~= "TigerQMST"
            and arg1 ~= SyncBus.VERSION_PREFIX
            and arg1 ~= Crafts.PREFIX
            and arg1 ~= Client.ORDERS_PREFIX
            and arg1 ~= SyncBus.PREFIX
        then
            return
        end
        if event == "GET_ITEM_INFO_RECEIVED" or event == "GUILD_ROSTER_UPDATE" then
            local ok, skip = Client.xcall(skip_busy_event, event)
            if not ok then report("addon_action_failed", event, skip) elseif skip then return end
        end
        if TRANSITIONS[event] then note_transition(event) end
        guard_call(event, nil, dispatch_event, event, arg1, arg2, arg3, arg4)
    end

    local function send_craft_tick(body, target)
        return Client.send_craft_message(api, body, target)
    end
    local function send_board_tick(body, peer)
        local crafts = current_crafts()
        local member = peer and crafts and crafts.roster and crafts.roster.members[peer]
        if peer and (not member or member.online == false) then return true end
        return Client.send_board_message(api, body, member and member.name)
    end

    local function step_craft_read()
        local read = app.craft_read
        local ok, err = Client.xcall(read.step)
        if not ok then
            read.done = true
            report("addon_action_failed", "OnUpdate", err)
        end
        local crafts = read.done and current_crafts()
        if crafts and crafts.roster then
            merge_craft_files(crafts, Client.now(api))
            if app.view and app.view.crafts_open then refresh_ui() end
        end
    end

    local tick_elapsed = 0
    -- An open claim window ticks its countdown, or the page is drawn again. An open raider window is drawn again.
    local function tick_open_windows(now)
        local cw = app.state.claim_window
        if app.loot_master and app.loot_master:is_shown() and ((cw and cw.status == "open")
            or app.loot_master.blocked ~= delivery_block(now)) then
            if app.action_hint == "Waiting for the game to confirm the item." and not delivery_block(now) then
                app.action_hint = ""
            end
            app.loot_master:render(app.state, now, app.run_mode, app.action_hint, delivery_block(now))
        elseif cw and cw.status == "open" and loot_tab_visible() then
            if app.view and Client.method(app.view.collect_panel, "IsShown") == true and app.view.tick_collecting then
                app.view:tick_collecting(math.max(0, math.ceil((cw.closes_at or now) - now)))
            else
                refresh_ui()
            end
        end
        if Store.raider_rolls_open(app.state.raider_window) then
            refresh_raider_ui(now)
        end
    end

    function app.update_strategies(context)
        if not offline_demo_active() and Store.module_enabled(app.live_state.db, "strategy")
            and app.strategy_data_raw ~= api.TigerQuartermasterStrategies then
            app.strategy_data_raw = api.TigerQuartermasterStrategies
            load_strategies(app.strategy_data_raw, context)
            restore_live_edits()
            local waiting = app.strategy_view and app.strategy_view.waiting
            local item = waiting and Strategy.find(waiting.night, waiting.boss_key)
            if waiting and Strategy.pick_available(waiting, item) then
                app.live_state.db.strategy_pending, app.live_state.db.strategy_pending_at = nil, nil
                app.strategy_view:receive(waiting)
            end
        end
    end

    local function on_tick_body()
        local elapsed = tick_elapsed
        app.craft_clock = Client.monotonic(api) or app.craft_clock + elapsed
        local session = app.version_session
        local now = Client.now(api)
        if session.hello_first_at and not session.hello_done and now >= session.hello_next_at then
            if session.hello_tries == 0 and now > session.hello_first_at + Main.VERSION_HELLO_GUILD_WAIT then
                session.hello_done = true
            elseif Client.in_guild(api) then
                session.hello_tries = session.hello_tries + 1
                local sent, reason = Client.send_version_message(api, SyncBus.encode_version(update_version))
                if reason == "throttled" then app.craft_throttled_until = app.craft_clock + 10 end
                if sent then
                    session.hello_done = true
                elseif session.hello_tries >= Main.VERSION_HELLO_MAX_TRIES then
                    session.hello_done = true
                else
                    session.hello_next_at = now + Main.VERSION_HELLO_RETRY
                end
            elseif now >= session.hello_first_at + Main.VERSION_HELLO_GUILD_WAIT then
                session.hello_done = true
            else
                session.hello_next_at = now + Main.VERSION_HELLO_GUILD_POLL
            end
        end
        if not app.state then return end
        if app.guild_ops then app.guild_ops:tick(now) end
        if app.gear_due and app.run_mode == "live" and app.craft_clock >= app.gear_due then scan_gear() end
        if session.popup_state == "pending" or session.popup_state == "shown" then sync_update_popup() end
        sync_news_popup()
        sync_diagnostics_notice()
        app.update_strategies("OnUpdate")
        if not offline_demo_active() and app.resume_demo_reloads then
            app.resume_demo_reloads = nil
            if app.calendar_reload_pending and not Client.orders_reload_reason(api) then resume_calendar_send() end
            resume_orders_send()
        end
        if not offline_demo_active() and app.orders_send_due and app.craft_clock >= app.orders_send_due then
            app.orders_send_due = nil
            if ns.WorkOrders and #ns.WorkOrders.ensure(app.live_state.db).queue > 0 then send_queued_orders() end
        end
        if app.run_mode == "live" then
            run_calendar_poll()
            resume_calendar_page()
            refresh_calendar_clock(now)
        end
        prune_practice_items(now)
        if offline_demo_active() then
            run_demo_schedule(now)
            local _, close_res, raider_closed = Store.tick(app.state, now)
            local rw = app.run_mode == "demo_raider" and app.state.raider_window
            local delivered = rw and rw.demo_awards and rw.closed_at and now >= rw.closed_at + 3
            if rw and raider_closed then
                for i, item in ipairs(rw.all_items) do
                    local award = rw.demo_awards[i]
                    award.slot_key, award.item_id, award.name = item.slot_key, item.item_id, item.name
                    award.batch_id, award.order = rw.batch_id, i
                    award.ledger = item.prized and "prized" or "ordinary"
                    Store.on_remote_award(app.state, award, rw.writer)
                end
            elseif delivered then
                for _, award in ipairs(rw.demo_awards) do
                    Store.on_remote_given(app.state, {slot_key = award.slot_key, item_id = award.item_id,
                        name = award.name, to = award.winner, at = now}, rw.writer)
                end
                rw.demo_awards = nil
            end
            if close_res or raider_closed or delivered then
                refresh_ui()
            else
                tick_open_windows(now)
            end
            return
        end

            if app.state.raider_window and app.state.raider_window.status == "waiting_info" then
                process_raider_item_eval(now)
            end
            local craft_roster_ticked = false
            local crafts = current_crafts()
            if crafts then
                if app.craft_clock >= app.craft_roster_due then
                    refresh_craft_roster(crafts, now)
                    craft_roster_ticked = true
                end
                local scan = crafts.scan
                if scan and scan.due and app.craft_clock >= scan.due and not Client.in_combat(api) then
                    scan.due = nil
                    app.scanning_crafts = true
                    local ok, scan_err = Client.xcall(scan_crafts, crafts, scan, now)
                    app.scanning_crafts = false
                    if not ok then
                        crafts.reason = "Profession scan failed"
                        record_failure("addon_action_failed", "OnUpdate", scan_err, {site = "craft_scan"})
                    end
                end
                if scan and scan.recipes and not Client.in_combat(api) and not app.loot_open then
                    for _ = 1, 20 do
                        local recipe = scan.recipes[scan.index]
                        if not recipe then scan.recipes = nil break end
                        scan.index = scan.index + 1
                        if recipe.recipe_id and Crafts.reagents_needed(crafts.saved, recipe.recipe_id) then
                            Crafts.record_reagents(crafts.saved, recipe.recipe_id, Client.get_recipe_reagents(api, recipe.recipe_id))
                        end
                    end
                end
                local changed = publish_craft_scans(crafts, now)
                if not app.craft_read and crafts.roster and crafts.roster.officer and app.craft_clock >= app.craft_relay_due then
                    for _, removal in pairs(crafts.own.withdrawals[crafts.guild] or {}) do
                        Store.defer_craft(app.live_state, crafts, removal, "self", now)
                    end
                    if Store.deferred_crafts(app.live_state) > 0 then Store.flush_crafts(app.live_state, crafts, math.floor(now)) end
                    Store.queue_guild_roster(app.live_state, crafts, math.floor(now))
                    app.craft_relay_due = app.craft_clock + 2
                end
                local visible = app.view and app.view.crafts_open and app.view:is_shown()
                local syncing = crafts.syncing
                if app.craft_registered then
                    local blocked = app.craft_read ~= nil or app.loot_open or live_loot_busy(now, true)
                        or app.craft_clock < app.craft_throttled_until or app.loot_sent_at == app.craft_clock
                    Crafts.tick(crafts, app.craft_clock, now, blocked, send_craft_tick, visible, visible and app.view.craft_profession)
                end
                if app.orders_registered and app.orders_gossip and crafts.roster and crafts.roster.name == ns.WorkOrders.GUILD then
                    local blocked = app.loot_open or live_loot_busy(now, true) or app.craft_clock < app.craft_throttled_until
                        or app.loot_sent_at == app.craft_clock
                    local had_board = app.orders_gossip.board ~= nil
                    ns.WorkOrders.gossip_tick(app.live_state.db, app.orders_gossip, app.craft_clock, true, blocked, send_board_tick)
                    if had_board and not app.orders_gossip.board and app.view then refresh_ui() end
                end
                if visible and (changed or syncing ~= crafts.syncing) then refresh_ui() end
            end
            local previous_chain_seq = app.state.chain_walk and app.state.chain_walk.rseq
            local roster_ev, close_res, raider_closed, chain_open = Store.tick(app.state, now)
            app:retry_open()
            if chain_open then broadcast_open(chain_open) end
            app:chain_tick(now)
            local chain_changed = app.state.chain_walk and previous_chain_seq ~= app.state.chain_walk.rseq
            if close_res then
                finalize_close(close_res)
            end
            app:retry_claims(now)
            app:night_sync(now)
            if app.claim_retry_at and app.craft_clock >= app.claim_retry_at then
                app.claim_retry_at = nil
                resend_claims(false)
            end
            if roster_ev or close_res or chain_changed then
                sync_saved_db()
            end
            if roster_ev or close_res or raider_closed or chain_changed or (craft_roster_ticked and app._officer_ui_stale()) then
                refresh_ui()
            else
                tick_open_windows(now)
            end
    end

    local function on_tick(elapsed)
        tick_elapsed = elapsed
        guard("OnUpdate", on_tick_body)
    end

    -- Outbox acknowledgements return only through Data.lua after logout, upload, and reload.
    local function confirm_reset_with_unsent(db, unacked, queued, confirmed)
        local now = Client.now(api)
        local outbox = type(db.outbox) == "table" and db.outbox or {}
        local queued_keys = table.concat(queued, "\n")
        local max_seq = 0
        for i = 1, #outbox do
            local ev = outbox[i]
            if type(ev) == "table" and type(ev.seq) == "number" and ev.seq > max_seq then
                max_seq = ev.seq
            end
        end
        local last_ev = outbox[#outbox]
        local pending = app.reset_confirm
        if confirmed and pending ~= nil
            and pending.db == db
            and pending.live_state == app.live_state
            and pending.outbox == db.outbox
            and pending.outbox_len == #outbox
            and pending.queued_keys == queued_keys
            and pending.last_ev == last_ev
            and pending.count == unacked
            and pending.max_seq == max_seq
            and pending.acked_seq == db.acked_seq
            and pending.next_seq == db.next_seq
            and pending.install_id == db.install_id
            and pending.schema == db.schema
            and now >= pending.at
            and now - pending.at <= Main.RESET_CONFIRM_SECONDS
        then
            app.reset_confirm = nil
            return true
        end
        local parts = {}
        if unacked > 0 then parts[#parts + 1] = unacked .. (unacked == 1 and " record" or " records") end
        if #queued > 0 then parts[#parts + 1] = #queued .. (#queued == 1 and " unsent change" or " unsent changes") end
        local summary = "Upload not confirmed for " .. table.concat(parts, " and ") .. "."
        if confirmed then
            app.reset_confirm = nil
            Client.message(api, summary .. " Run /qm reset first before you confirm.")
        else
            app.reset_confirm = {
                db = db,
                live_state = app.live_state,
                outbox = db.outbox,
                outbox_len = #outbox,
                queued_keys = queued_keys,
                last_ev = last_ev,
                count = unacked,
                max_seq = max_seq,
                acked_seq = db.acked_seq,
                next_seq = db.next_seq,
                install_id = db.install_id,
                schema = db.schema,
                at = now,
            }
            local maybe_uploaded = unacked + #queued == 1 and " It may have uploaded already." or " They may have uploaded already."
            Client.message(api, summary .. maybe_uploaded .. " Log out or reload, run the uploader, and reload again before you reset. To delete the saved data anyway, type /qm reset confirm within " .. Main.RESET_CONFIRM_SECONDS .. " seconds. You cannot undo this.")
        end
        return false
    end

    function app.command(message)
        if not sync_active(true) then return end
        guard("slash", function()
            local cmd = type(message) == "string" and message:lower():match("^%s*(.-)%s*$") or ""
            if cmd == "news" or cmd == "whatsnew" then
                if ensure_state() then sync_news_popup(true) end
            elseif cmd == "modules" then
                if not ensure_state() then return end
                for _, module in ipairs(Store.MODULES) do
                    Client.message(api, module.label .. ": " .. (module_enabled(module.name) and "on" or "off"))
                end
                Client.message(api, "Change one with /qm modules strategy on or off, or in Settings, Raid Tools.")
            elseif cmd:match("^modules%s+") then
                if not ensure_state() then return end
                local module_name, value = cmd:match("^modules%s+([%w_]+)%s+(%a+)$")
                if not module_name or (value ~= "on" and value ~= "off") or not app.set_module(module_name, value == "on") then
                    Client.message(api, "Use /qm modules strategy on or /qm modules strategy off.")
                end
            elseif (cmd == "strategy" or cmd == "strat" or cmd:match("^strategy%s+") or cmd:match("^strat%s+"))
                and (not ensure_state() or not module_enabled("strategy")) then
                Client.message(api, "Boss strategy is off. Turn it on in Settings, Raid Tools.")
            elseif app.raid_tools and (cmd:match("^pull") or cmd:match("^break") or cmd:match("^timer") or cmd == "stop" or cmd == "check" or cmd == "gearcheck" or cmd == "addoncheck" or cmd:match("^lastpull"))
                and app.raid_tools:command(message:match("^%s*(.-)%s*$")) then
                -- Raid timers: /qm pull, /qm break, /qm timer, /qm stop. An open Settings panel shows the new value.
                refresh_ui()
            elseif cmd == "diag" then
                diagnostic()
            elseif cmd == "qa" or cmd:match("^qa%s+") then
                qa_command(cmd:match("^qa%s+(.-)$") or "status")
            elseif cmd == "diagnostics" or cmd:match("^diagnostics%s+") then
                diagnostics_command(cmd:match("^diagnostics%s+(.-)$") or "status")
            elseif cmd == "demo" then
                -- One command: it starts the demo, or ends it when it runs.
                if offline_demo_active() then end_demo() else start_demo() end
            elseif cmd == "demo on" then
                if not offline_demo_active() then start_demo() end
            elseif cmd == "demo off" then
                if offline_demo_active() then end_demo() else Client.message(api, "The demo is not running.") end
            elseif cmd == "demo raider" then
                start_raider_demo()
            elseif cmd == "demo recap" or cmd == "test recap" then
                start_recap_demo()
            elseif cmd == "test" then
                start_live_test()
            elseif cmd == "test stop" then
                if app.run_mode == "live_test" then exit_session() end
            elseif cmd == "practice" then
                set_practice(not app.practice_loot)
            elseif cmd == "practice on" or cmd == "practice off" then
                set_practice(cmd == "practice on")
            elseif cmd == "strategy" or cmd == "strat" then
                if app.strategy_view then app.strategy_view:toggle() end
            elseif cmd:match("^strategy%s+") or cmd:match("^strat%s+") then
                local key = Strategy.boss_key(cmd:match("^%a+%s+(.+)$"))
                local found
                for _, night in ipairs(Strategy.ordered_nights(app.strategy_source.nights(), app.strategy_source.my_nights())) do
                    found = app.strategy_source.find(night.key, key)
                    if found then break end
                end
                if found and app.strategy_view then app.strategy_view:open(found)
                else Client.message(api, "No strategy found. Open Strategy in the hub.") end
            elseif cmd == "lock" or cmd == "unlock" then
                if app.strategy_view then app.strategy_view:set_locked(cmd == "lock") end
                if app.raid_tools then app.raid_tools:set_locked(cmd == "lock") end
            elseif cmd == "frames reset" then
                if not Client.in_combat(api) and app.live_state and app.live_state.db and app.live_state.db.ui then
                    app.live_state.db.ui.flight_bar_pos = nil
                    if app.flight_timer_bar then app.flight_timer_bar:reset_position() end
                    sync_saved_db()
                end
                if app.raid_tools then app.raid_tools:reset_frames() end
                if app.strategy_view then app.strategy_view:reset_position() end
            elseif cmd == "loot" or cmd == "drops" then
                if ensure_state() then
                    close_auxiliary_panels()
                    open_window()
                    refresh_ui()
                end
            elseif cmd == "crafts" or cmd:match("^crafts%s+")
                or cmd == "professions" or cmd:match("^professions%s+")
                or cmd == "profs" or cmd:match("^profs%s+")
            then
                if ensure_state() then
                    local q = cmd:match("^%a+%s+(.+)$") or ""
                    open_crafts(q)
                end
            elseif cmd == "advanced" then
                open_window()
                close_auxiliary_panels()
                if app.view then app.view.settings_open, app.view.settings_advanced = true, true end
                refresh_ui()
            elseif cmd == "settings" then
                local settings_shown = app.view and app.view:is_shown() and app.view.settings_open and not app.view.settings_advanced
                open_window()
                close_auxiliary_panels()
                if app.view then app.view.settings_open, app.view.settings_advanced = not settings_shown, false end
                refresh_ui()
            elseif cmd == "reset" or cmd:match("^reset%s+confirm$") then
                if rehearsal_active() then
                    Client.message(api, "Exit practice or the dry run before you reset saved data.")
                    return
                end
                local confirmed = cmd ~= "reset"
                local db = app.live_state and app.live_state.db or api.TigerQuartermasterDB
                local unacked, queued = Store.unacked_outbox_count(db), Store.queued_changes(db)
                if unacked == 0 and #queued == 0 then
                    app.reset_confirm = nil
                    if confirmed then
                        Client.message(api, "No reset warning is active. Run /qm reset to clear saved data.")
                        return
                    end
                elseif not confirm_reset_with_unsent(db, unacked, queued, confirmed) then
                    return
                end
                app.reset_confirm = nil
                if offline_demo_active() then end_demo() end
                app.stop_flight_poll()
                app.active_flight = nil
                app.pending_flight = nil
                app.taxi_map = nil
                app.flight_prompted = false
                if app.flight_timer_bar then app.flight_timer_bar:hide() end
                if app.flight_news_banner and app.flight_news_banner:is_shown() then app.flight_news_banner:hide() end
                if app.flight_news_reader and app.flight_news_reader:is_shown() then app.flight_news_reader:hide() end
                app.qa_sharing = nil
                Client.qa_reset()
                api.TigerQuartermasterDB = nil
                app.live_state = nil
                app.crafts, app.craft_read = nil, nil
                app.craft_roster_stamp = nil
                app.craft_roster_dirty = false
                set_session("live", nil)
                app.demo_schedule = nil
                app.pending_ml = {}
                app.practice_loot = false
                app.practice_items = {}
                app.loot_state = nil
                app.claim_retry_at = nil
                app.trade = nil
                app.last_closed_trade = nil
                if app.claim_view then app.claim_view:hide() end
                if app.claim_retry then app.claim_retry:hide() end
                if ensure_state() then
                    local ui = app.live_state.db.ui
                    if app.minimap then app.minimap:bind(ui.minimap) end
                    if app.view then app.view:restore_position(ui) end
                    if app.flight_timer_bar then app.flight_timer_bar:reset_position() end
                    if app.guild_ops then
                        app.guild_ops.db = app.live_state.db
                        app.guild_ops.courier = ns.Courier.new(api, app.live_state.db, load_calendar, app.live_state.data)
                        app.guild_ops.pending, app.guild_ops.notices, app.guild_ops.swap = {}, {}, nil
                    end
                    Client.message(api, "Local addon data cleared.")
                    open_window()
                end
            elseif cmd == "endraid" then
                if ensure_state() then app:end_raid(Client.now(api)) end
            elseif cmd == "guide" or cmd:match("^guide%s+") then
                if not ensure_state() then return end
                local arg = cmd:match("^guide%s+(.+)$")
                local section = UI.default_guide_section(app.state)
                if arg then
                    local resolved = UI.resolve_guide_section(arg)
                    if resolved and (not UI.is_officer_guide_section(resolved) or UI.is_officer_mode(app.state)) then
                        section = resolved
                    else
                        Client.message(api, "Unknown guide section. Use raiders, loot-masters, officers, updates, privacy, or faq.")
                    end
                end
                open_window()
                if app.view then
                    app.handle_action("open_guide")
                    app.view.guide_section = section
                    app.view.guide_topic = 1
                    refresh_ui()
                end
            elseif cmd == "records" then
                if not ensure_state() then return end
                local ok, err = app.open_route("loot", "records")
                if not ok and err then Client.message(api, err) end
            elseif cmd == "standings compact" then
                app.handle_action("compact_standings")
            elseif cmd == "standings" or cmd == "history" or cmd:match("^history%s+") then
                if not ensure_state() then return end
                open_window()
                if app.view then
                    close_auxiliary_panels()
                    app.view.standings_open = cmd == "standings"
                    app.view.history_open = cmd ~= "standings"
                    if app.view.history_open then
                        -- /qm history with a text searches for it. Plain /qm history shows the filters as they were.
                        local query = cmd:match("^history%s+(.+)$")
                        if query then app.view:open_member_history(query) end
                    end
                    refresh_ui()
                end
            elseif cmd == "desk" then
                if ensure_state() then
                    local ok, err = app.open_route("overview", "me")
                    if not ok and err then Client.message(api, err) end
                end
            elseif UI.ROUTE_BY_WORD[cmd] then
                if ensure_state() then
                    local entry = UI.ROUTE_BY_WORD[cmd]
                    local ok, err = app.open_route(entry.route.page, entry.tab.key)
                    if not ok and err then Client.message(api, err) end
                end
            elseif cmd == "" or cmd == "show" then
                toggle_window()
            else
                Client.message(api, "Use /qm (or /tigerteam) with loot, drops, catalog, closeout, standings, history, simulator, profile, coach, strategy, duties, pullcheck, gearcheck, addoncheck, summons, bench, autopsy, survival, professions, crafts, market, bank, stock, lockouts, bounties, directory, modules, pull, break, timer, stop, settings, advanced, guide, news, records, demo (on or off), demo raider, test, practice, endraid, diag, diagnostics (off, on or status), qa (start, share, stop, status or reset), or reset.")
            end
        end, family_of(type(message) == "string" and message:lower():match("^%s*(%S*)") or nil))
    end

    local function on_ready()
        guard("ADDON_LOADED", function()
            if not ensure_state() then return end
            local _, craft_registered, orders_registered = Client.register_addon_prefix(api)
            app.craft_registered = craft_registered
            app.orders_registered = orders_registered
            Client.hide_unreachable_lines(api)
            local source = {}
            source.demo = offline_demo_active
            source.auto_open = function() return app.live_state.db.ui.strategy_auto_open ~= false end
            source.player = function() return Client.player_name(api) end
            source.in_raid = function() local _, _, info = Client.read_roster(api); return info.in_raid end
            source.lead_night = function()
                local _, _, info = Client.read_roster(api)
                return info.in_raid and app.strategy_pick and app.strategy_pick.night or nil
            end
            source.nights = function() return app.demo_strategies and app.demo_strategies.nights or Strategy.nights() end
            source.my_nights = function() return app.demo_strategies and app.demo_strategies.my_nights or Strategy.my_nights() end
            source.list = function(night)
                if not app.demo_strategies then return Strategy.list(night) end
                local rows = {}
                for _, item in ipairs(app.demo_strategies.strategies) do if not night or item.night == night then rows[#rows + 1] = item end end
                return rows
            end
            source.shown_at = function(item)
                local sent = offline_demo_active() and app.demo_strategy_shown or (not offline_demo_active() and app.strategy_shown)
                return item and sent and sent.night == item.night and sent.boss_key == item.boss_key and sent.clock or nil
            end
            source.find = function(night, key)
                for _, item in ipairs(source.list(night)) do if item.boss_key == key then return item end end
            end
            source.roster = function()
                local _, raid = Client.read_roster(api)
                local chars = app.demo_strategies and app.demo_strategies.roster or raid
                local rows = {}
                for _, member in ipairs(chars or {}) do
                    rows[#rows + 1] = {name = member.name, color = Client.class_color(api, member.class)}
                end
                for _, member in ipairs((app.state.data and app.state.data.characters) or {}) do
                    rows[#rows + 1] = {name = member.name, color = Client.class_color(api, member.class)}
                end
                return rows
            end
            source.style_changed = function() refresh_ui() end
            source.can_show = function()
                if offline_demo_active() then return true end
                return Client.can_view_groups(api, true)
            end
            -- An edit in a raid: only a lead edits, and only with the Boss strategy module on.
            source.can_edit = function()
                if not module_enabled("strategy") then return false end
                if offline_demo_active() then return true end
                return Client.can_view_groups(api, true)
            end
            source.edit_text = function(item) return Strategy.box_text(Strategy.item_edit_text(item)) end
            source.menu = function() return app.raid_tools and app.raid_tools.menu end
            source.lock_all = function(value) if app.raid_tools then app.raid_tools.lock_all(value) end end
            source.roles = function() return app.raid_tools and app.raid_tools:role_map() or {} end
            source.ability_roles = function()
                local map = {}
                for _, a in ipairs(RaidTools.ABILITIES) do if a.role then map[a.name:lower()] = a.role end end
                return map
            end
            source.current = function()
                local pick = app.strategy_pick
                return pick and source.find(pick.night, pick.boss_key) or nil
            end
            -- The Edit button of the on-screen window: the hub opens on the Strategy page with the editor.
            source.open_editor = function(item)
                if not app.view or not app.view:is_shown() then open_window() end
                app.handle_action("open_strategy")
                if app.strategy_view and app.strategy_view.edit_item then app.strategy_view:edit_item(item) end
            end
            source.save_edit = function(item, text)
                if not app.raid_tools then return false, "Raid Tools is not ready." end
                return app.raid_tools:save_strategy_edit(item, text)
            end
            source.on_empty = function(is_empty)
                if app.view then
                    app.view.strategy_empty = is_empty
                end
            end
            source.on_strip_change = function()
                if app.view and app.view:is_shown() then refresh_ui() end
            end
            source.hud_prefs = cooldown_prefs
            source.open_window_settings = function(target_key) app.handle_action("open_window_settings", target_key) end
            load_strategies(api.TigerQuartermasterStrategies, "ADDON_LOADED")
            restore_live_edits()
            load_calendar(api.TigerQuartermasterCalendar)
            app.guild_ops = ns.GuildOps.new(api, app, load_calendar, refresh_ui)
            api.TigerQuartermasterCalendar = nil
            start_calendar_poll()
            app.strategy_data_raw = api.TigerQuartermasterStrategies
            app.strategy_source = source
            local function prefs() return app.live_state.db.ui end
            local rv_cache = {}
            local function clear_roster_values()
                for k in pairs(rv_cache) do rv_cache[k] = nil end
            end
            app.clear_roster_values = clear_roster_values
            local function roster_values(field)
                local chars = app.state and app.state.data and app.state.data.characters or nil
                local n = chars and #chars or 0
                local entry = rv_cache[field]
                if entry and entry.chars == chars and entry.n == n then return entry.map end
                local map = {}
                if chars then
                    for i = 1, n do
                        local character = chars[i]
                        if type(character.name) == "string" and type(character[field]) == "string" then
                            map[character.name:lower()] = character[field]
                        end
                    end
                end
                rv_cache[field] = {chars = chars, n = n, map = map}
                return map
            end
            app.strategy_view = UI.create_strategy(api, prefs, source, function(item) return app.send_strategy_pick(item) end)
            app.raid_tools = RaidTools.install(api, {
                roles_changed = function()
                    if app.strategy_view and Client.method(app.strategy_view.frame, "IsShown") then app.strategy_view:render() end
                end,
                on_recap_empty = function(is_empty)
                    if app.view then
                        app.view.recap_empty = is_empty
                    end
                end,
                on_strip_change = source.on_strip_change,
                strip_right = function()
                    return app.view and app.view.strip_right or 0
                end,
                welcome = function()
                    local db = app.live_state and app.live_state.db
                    return {
                        show = not offline_demo_active() and app.run_mode == "live" and db ~= nil and not db.welcome_done,
                        linked = db ~= nil and ns.Courier.binding(db) ~= nil,
                    }
                end,
                welcome_action = function(act)
                    if act == "dismiss" then
                        if app.live_state and app.live_state.db then
                            app.live_state.db.welcome_done = true
                        end
                        if app.raid_tools then app.raid_tools:render_overview() end
                        refresh_ui()
                    elseif act then
                        app.handle_action(act)
                    end
                end,
                prepare_loot = function()
                    ensure_claim_views()
                    app.ensure_loot_master()
                    app:ensure_chain()
                    if not app.compact_standings then
                        app.compact_standings = app:loot_frame(UI.create_standings(api), "Standings", "standings_frame")
                        Client.method(app.compact_standings.frame, "Hide")
                    end
                end,
                prefs = prefs,
                cooldown_prefs = cooldown_prefs,
                choose_cooldowns = function() app.handle_action("choose_cooldowns") end,
                open_window_settings = function(target_key) app.handle_action("open_window_settings", target_key) end,
                enabled = module_enabled,
                demo = offline_demo_active,
                demo_kind = function() return app.demo_kind end,
                open_recap_demo = start_recap_demo,
                nights = source.nights,
                bosses = source.list,
                find = source.find,
                night_label = function(key)
                    for _, night in ipairs(source.nights() or {}) do if night.key == key then return night.label end end
                    return ""
                end,
                current_pick = function() return app.strategy_pick end,
                shown_at = source.shown_at,
                show_boss = function(item)
                    if module_enabled("strategy") and app.send_strategy_pick(item) and app.strategy_view then
                        app.strategy_view:open(item)
                    end
                end,
                message = function(text) Client.message(api, text) end,
                -- The edit is shown on this PC at once. The demo keeps it in the demo data only.
                -- A live edit is also kept in the saved data, so a /reload does not lose it (keep_live_edit).
                apply_strategy_edit = function(item, source)
                    if offline_demo_active() then
                        local list = app.demo_strategies and app.demo_strategies.strategies or {}
                        for i, row in ipairs(list) do
                            if row.night == item.night and row.boss_key == item.boss_key then list[i] = item end
                        end
                    else
                        Strategy.set_edit(item)
                        keep_live_edit(source)
                    end
                    local view = app.strategy_view
                    if view then
                        local shown = view.selected
                        if shown and shown.night == item.night and shown.boss_key == item.boss_key then view.selected = item end
                        local waiting = view.waiting
                        if waiting and waiting.night == item.night and waiting.boss_key == item.boss_key
                            and Strategy.pick_available(waiting, item) then
                            view:receive(waiting)
                        end
                        view:render()
                        if view.render_panel then view:render_panel() end
                    end
                end,
                -- One outbox event for the bot. The uploader sends it. The bot makes a draft from it.
                record_strategy_edit = function(fields)
                    if offline_demo_active() or not app.live_state then return end
                    Store.push_event(app.live_state, "strategy_edit", fields, Client.now(api))
                    sync_saved_db()
                end,
                -- The guild calendar events, for the planned groups of the Groups page.
                calendar_events = function() return Calendar.events() end,
                open_calendar = function() app.handle_action("open_calendar") end,
                roster_roles = function() return roster_values("role") end,
                roster_specs = function() return roster_values("spec") end,
                clear_roster_values = clear_roster_values,
                show_filter = function(filter)
                    if module_enabled("strategy") and app.strategy_view then app.strategy_view:show_filter(filter) end
                end,
                set_all_locked = function(value)
                    if app.strategy_view then app.strategy_view:set_locked(value) end
                    if app.raid_tools then app.raid_tools:set_locked(value) end
                    -- Edit mode needs the whole screen: the hub would hide the grid and the name plates.
                    if value == false and app.view and app.view:is_shown() and app.raid_tools and app.raid_tools:is_editing() then
                        app.view:hide()
                        sync_update_popup()
                    end
                end,
                error = background_failure,
                transition = note_transition,
                open_checks = function() app.handle_action("open_checks") end,
                open_recap = function() app.handle_action("open_recap") end,
                -- The Recap buttons: a lead opens the editor of the boss, a raider reads it.
                open_strategy_boss = function(item, edit)
                    if edit then source.open_editor(item) return end
                    if not app.view or not app.view:is_shown() then open_window() end
                    app.handle_action("open_strategy")
                    local view = app.strategy_view
                    if not view then return end
                    view.night = item.night
                    for i, row in ipairs(source.list(item.night)) do
                        if row.boss_key == item.boss_key then view.boss_index = i; view.boss_scroll = math.max(0, i - 13) end
                    end
                    view.detail_scroll = 0
                    view:render_panel()
                end,
                addon_seen = function(name)
                    local key = Rule.lower_trim(name)
                    local presence = app.raid_presence and app.raid_presence[key]
                    local legacy = app.state and app.state.legacy_clients and app.state.legacy_clients[key]
                    return presence and presence.msg.addon_version, legacy and legacy.version
                end,
                hub_open = function() return app.view ~= nil and app.view:is_shown() == true end,
                player_class = function() return Client.player_class(api) end,
                module_names_off = function()
                    local off = {}
                    for _, m in ipairs(Store.MODULES) do if not module_enabled(m.name) then off[#off + 1] = m.name end end
                    return off
                end,
                module_label = function(name)
                    for _, m in ipairs(Store.MODULES) do if m.name == name then return (m.label:match("^[^%(]+"):gsub("%s+$", "")) end end
                    return name
                end,
            })
            if app.raid_tools and app.strategy_view then app.raid_tools:strategy_mover(app.strategy_view) end
            if module_enabled("groups") then app.raid_tools.totems.refresh() end
            -- A pick waits for the next reload of the same raid night only (12 hours at most).
            local pending_at = tonumber(app.live_state.db.strategy_pending_at) or 0
            local pending = Client.now(api) - pending_at <= Main.STRATEGY_PENDING_TTL
                and Strategy.decode_pick(app.live_state.db.strategy_pending) or nil
            if not pending then app.live_state.db.strategy_pending, app.live_state.db.strategy_pending_at = nil, nil end
            if pending and Store.module_enabled(app.live_state.db, "strategy") then
                local item = Strategy.find(pending.night, pending.boss_key)
                if Strategy.pick_available(pending, item) and app.strategy_view then
                    app.live_state.db.strategy_pending, app.live_state.db.strategy_pending_at = nil, nil
                    app.strategy_pick = pending
                    app.strategy_view:receive(pending)
                    Client.method(app.strategy_view.frame, "Show")
                end
            end
            local crafts = current_crafts()
            if crafts then refresh_craft_roster(crafts, Client.now(api)) end
            app.minimap = UI.create_minimap(api, app.state.db.ui.minimap,
                function() if sync_active(true) then guard("minimap", toggle_window) end end,
                function()
                    if not sync_active(true) then return end
                    guard("minimap", function()
                        if not ensure_state() then return end
                        close_auxiliary_panels()
                        open_window(true)
                    end)
                end)
            refresh_roster(true)
            local status
            if app.state.sync_status == "synced" then
                if Store.has_policy_raid(app.state, Client.now(api)) then
                    status = "Synced."
                else
                    status = "No scheduled raid. Free roll."
                end
            elseif app.state.sync_status == "invalid_data" then
                status = app.state.data_error_message or "Guild data is damaged."
            elseif app.state.mode == "raider" and app.state.role ~= "deciding" then
                status = "Ready."
            else
                status = "Not synced yet."
            end
            Client.message(api, "Loaded v" .. Client.ADDON_VERSION .. ". " .. status .. " Type /qm.")
        end)
    end

    start_addon = on_ready
    Client.preload_fonts(api)
    local bound, err = Client.bind(api, name, {
        on_ready = function()
            app.ready_seen = true
            sync_active(true)
        end,
        on_event = function(event, ...)
            if event == "PLAYER_ENTERING_WORLD" and not app.started and not app.world_entered_at then
                app.world_entered_at = Client.now(api)
            end
            local active, just_started = sync_active(event ~= "PLAYER_LOGOUT")
            if not active or (event == "PLAYER_LOGOUT" and not app.started) then return end
            if just_started and (event == "PLAYER_GUILD_UPDATE" or event == "GUILD_ROSTER_UPDATE" or event == "GUILD_RANKS_UPDATE") then
                return
            end
            on_event(event, ...)
        end,
        on_tick = function(elapsed)
            if not sync_active(true) then return end
            on_tick(elapsed)
        end,
        on_frame = function()
            if app.claim_redraw and sync_active(true) then guard("OnUpdate", refresh_ui) end
            if app.craft_read and not app.craft_read.done and sync_active(true) then guard("OnUpdate", step_craft_read) end
        end,
        on_command = app.command,
    })
    app.bound_events = bound
    sync_active(false)
    if not bound then
        report(err, "startup", err, {site = "startup"})
    end

    return app
end

ns.Main = Main
ns.app = Main.install(_G, addon_name)
return Main
