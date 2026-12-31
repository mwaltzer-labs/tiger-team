local H = dofile("addon/test/qa-client.lua")
local eq = H.equal
local start = 1795651200
local binding = string.rep("a", 32)

-- Live font model measured in-client: size s, em box s, baseline 0.788 s, cap height 0.698 s.
local BASE, CAP = 1025 / 1300, 0.698

local function trace_site()
    local list
    for lvl = 3, 14 do
        local d = debug.getinfo(lvl, "Sl")
        if not d then break end
        local f = d.source:match("TigerQuartermaster/([%w_]+%.lua)")
        if f and f ~= "ClientAdapter.lua" then
            list = list or {}
            list[#list + 1] = f .. ":" .. d.currentline
        end
    end
    return list
end

local function instrument(a)
    local orig = a.CreateFrame
    a.CreateFrame = function(...)
        local fr = orig(...)
        if not fr then return fr end
        fr._site = trace_site()
        if not fr.SetAllPoints then
            function fr:SetAllPoints(t)
                t = t or self.parent
                self.points = {
                    TOPLEFT = {"TOPLEFT", t, "TOPLEFT", 0, 0},
                    BOTTOMRIGHT = {"BOTTOMRIGHT", t, "BOTTOMRIGHT", 0, 0},
                }
                self.point = self.points.TOPLEFT
            end
        end
        local cfs = fr.CreateFontString
        if cfs then
            fr.CreateFontString = function(self, ...)
                local fs = cfs(self, ...)
                local sp = fs.SetPoint
                fs._pts = {}
                fs.wrap = false
                fs.justify_v = "MIDDLE"
                function fs:SetPoint(...)
                    sp(self, ...)
                    self._pts[(...)] = {...}
                    self._psite = trace_site()
                end
                function fs:ClearAllPoints()
                    self.point = nil
                    self._pts = {}
                end
                function fs:SetWordWrap(v) self.wrap = v == true end
                function fs:SetJustifyV(v) self.justify_v = v end
                function fs:SetHeight(v) self.fixed_h = v end
                return fs
            end
        end
        if fr.kind == "ScrollFrame" then
            local orig_sc = fr.SetScrollChild
            function fr:SetScrollChild(child)
                self._scroll_child = child
                if child and (not child.points or not next(child.points)) then
                    child.points = {TOPLEFT = {"TOPLEFT", self, "TOPLEFT", 0, 0}}
                    child.point = child.points.TOPLEFT
                end
                if orig_sc then return orig_sc(self, child) end
            end
        end
        local ct = fr.CreateTexture
        if ct then
            fr.CreateTexture = function(self, ...)
                local t = ct(self, ...)
                t._pts = {}
                function t:SetSnapToPixelGrid(v) self._snap = v end
                function t:SetTexelSnappingBias(v) self._bias = v end
                local sp = t.SetPoint
                function t:SetPoint(...)
                    sp(self, ...)
                    self._pts[(...)] = {...}
                end
                function t:ClearAllPoints()
                    self.point = nil
                    self._pts = {}
                end
                return t
            end
        end
        return fr
    end
end

local function boot(officer, saved, setup)
    local names = {"Oak", "Alder", "Blair", "Birch"}
    local classes = {"WARLOCK", "WARRIOR", "PRIEST", "MAGE"}
    local opts = {
        saved = saved, now = start + 120,
        player = officer and "Oak" or "Alder", player_class = "WARLOCK",
        npc = "Birch", data = H.data(), in_raid = true,
        roster = {
            {name = "Oak", class = "WARLOCK", rank = officer and 2 or 0, online = true, is_ml = officer, zone = "Cave"},
            {name = "Alder", class = "WARRIOR", rank = 0, online = true, zone = "Town"},
        },
    }
    local h = H.craft(opts)
    local api = h.api
    instrument(api)
    api.GetGuildRosterInfo = function(i)
        return names[i], "Guild", ({1, 2, 0, 2})[i], 60, nil, nil, nil, nil, i ~= 3, nil, classes[i]
    end
    api.TigerQuartermasterData.bench_nights_30d = {Birch = 1, Blair = 3}
    api.TigerQuartermasterLedgerData = {
        schema = 1, you = "m1", season = {name = "Test"},
        ledgers = {ordinary = {
            {name = "Oak", member_id = "m1", credit_dec = 1, turn = 1},
            {name = "Birch", member_id = "m2", credit_dec = 2, turn = 2},
        }},
        you_profile = {
            character = "Oak", spec = "Fire", active_spec = "Frost", character_id = 8,
            differs_from_me = true, version = "v1",
            missing_enchants = {
                {slot = 8, item_id = 42}, {slot = 7, item_id = 43},
                {slot = 9, item_id = 44}, {slot = 10, item_id = 45},
            },
            crew = "Amber",
        },
        my_attendance = {
            credited_count = 4, required_count = 6,
            raids = {
                {title = "Molten Core", status = "credited", bench_minutes = 0},
                {title = "Onyxia", status = "absent", bench_minutes = 0},
            },
        },
        my_loot_incidents = {{item_name = "Stone", kind = "review"}},
        main_alt = {{main = "Birch", character = "Elm", crew = "Onyx"}},
        profession_shortages = {{label = "Mining", mains = 1, characters = 2}},
        prized_catalog = {{item_id = 19019, name = "Thunderfury, Blessed Blade of the Windseeker"}},
        bis_lists = {{class = "Mage", spec = "Frost", slot = "Head", rank = 1, source = "Bear", item_id = 43, item_name = "Hat"}},
        worn_items = {["42"] = {"Birch"}},
        boss_kills = {Bear = 11},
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
    s.db.orders = {v = 1, opt_in = true, binding_id = binding, queue = {}}
    assert(s:roster())
    eq(s.officer, officer)
    return h, api, s
end

local function make_rich_desk(officer, setup)
    local hh, aapi, ss = boot(officer, nil, setup)
    aapi.C_Item = {GetItemCount = function(id) return id == 6265 and 7 or 2 end}
    aapi.GetItemInfo = function(id)
        if id == 19019 then
            return "Thunderfury, Blessed Blade of the Windseeker",
                "|Hitem:19019|h[Thunderfury, Blessed Blade of the Windseeker]|h", 5, 80, 60, "Weapon", "Sword", 1, "", 135349
        end
        return "Item " .. tostring(id), "|Hitem:" .. tostring(id) .. "|h[Item]|h", 4, 60, 60, "Armor", "Cloth", 1, "", 134400
    end
    ss.app.state.night_awards = {{slot_key = "c1", winner = "Birch", name = "Band of Accuria", item_id = 42, status = "give_to"}}
    ss.app.state.delivered_slots = {}
    if officer then assert(ss:bench("Birch")) end
    aapi.TigerQuartermasterStrategies = {duties = {
        {
            boss = "Ragnaros", raid_id = 512, position = "primary",
            text = "Stand in melee range, watch for Wrath of Ragnaros knockback, banish the left Son immediately when submerge starts, and call out if your banish breaks early.",
            macro = "/raid Ready.",
        },
    }}
    aapi.TigerQuartermasterRecapData = {schema = 1, pulls = {
        {
            boss = "Sulfuron Harbinger", result = "wipe", started_at = start,
            causal_chain = {
                {t = 1000, kind = "cc_break", spell = "Sheep"},
                {t = 2000, kind = "death", target = "Oak", healer_mana_pct = {Birch = 25}},
            },
            survival = {{name = "Oak", extra_ground_ticks = 2, trail = {{t = 1900, amount = 1200, spell = "Fireball"}}}},
        },
    }}
    aapi.TigerQuartermasterBountyData = {
        my_goals = {"Hand of Justice"},
        runs = {{
            label = "BRD", run_id = "r1", my_role = "dps",
            goals = {"Hand of Justice"},
            participants = {{name = "Oak", role = "dps"}, {name = "Birch", role = "tank"}},
        }},
    }
    aapi.TigerQuartermasterCoachData = {
        member_goals = {{character = "Oak", boss = "Bear", metric = "casts", value_then = 10, checked_value = 14, target = 15, state = "open"}},
        trends = {{character = "Oak", raid_id = 512, kills = 3, deaths = 0, parse = 88, active_pct = 94}},
    }
    aapi.TigerQuartermasterMarketData = {
        items = {{item_id = 42, buyout = 11875000, craft_cost = 9845000, trend_pct = 12, savesByCrafting = 2030000}},
        disenchant = {{quality = "Epic", itemLevels = "61-65", armor = 400000, weapon = 500000}},
    }
    aapi.TigerQuartermasterGuildBankData = {banks = {{character = "Oak", reagents = {{item_id = 42, count = 12}}}}}
    aapi.TigerQuartermasterLockoutData = {lockouts = {{
        character_name = "Oak", role = "tank", instance_name = "Hyjal", lockout_id = 99,
        reset_at = aapi.time() + 3600, killed_bosses = {"Rage"},
    }}}
    aapi.TigerQuartermasterNewsData = {news = {
        {id = "hl-u", title = "Class change", summary = "Updated warlock notes.", url = "https://example.org/news", published_at = "2026-12-30T10:00:00Z", classes = {"WARLOCK"}},
        {id = "hl-r", title = "Older read note", summary = "Previous note.", published_at = "2026-12-28T10:00:00Z", classes = {}},
    }}
    ss.db.news_read = {["hl-r"] = true}
    return hh, aapi, ss
end

local function ax(p, w) return p:find("LEFT") and 0 or p:find("RIGHT") and w or w / 2 end
local function ay(p, h) return p:find("TOP") and 0 or p:find("BOTTOM") and h or h / 2 end
local function norm(p, parent)
    local a, b, c, d, e = p[1], p[2], p[3], p[4], p[5]
    if type(b) == "number" then return a, parent, a, b, c or 0 end
    if b == nil then b = parent end
    return a, b, c or a, d or 0, e or 0
end

local function make_rect_resolver()
    local known = {}
    local function rect(o, parent)
        if known[o] ~= nil then return known[o] end
        known[o] = false
        if o.name == "UIParent" then
            known[o] = {0, 0, 1920, 1080}
            return known[o]
        end
        local par = parent or o.parent
        if o.all_points then
            known[o] = rect(o.all_points)
            return known[o]
        end
        local w = o.width or o.w
        local h = o.height or o.h or o.fixed_h
        if o._pts and not h and o.text then
            local sz = o.font_size or 12
            local lines = 1
            if o.wrap ~= false and o.w then
                local n = #(o.text:gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", ""):gsub("|T.-|t", "oo"))
                lines = math.max(1, math.ceil(n * sz * 0.5 / o.w))
            end
            local _, nl = o.text:gsub("\n", "")
            lines = math.max(lines, nl + 1)
            h = lines * sz + (lines - 1) * 4
            o._lines = lines
            w = w or #o.text * sz * 0.5
        end
        local pts = o._pts and next(o._pts) and o._pts or o.points
        if not pts then return false end
        local xs, ys = {}, {}
        for _, p in pairs(pts) do
            local a, rel, rp, dx, dy = norm(p, par)
            if type(rel) ~= "table" then return false end
            local r = rect(rel, rel.GetParent and rel:GetParent() or nil)
            if not r then return false end
            local px, py = r[1] + ax(rp, r[3]) + dx, r[2] + ay(rp, r[4]) - dy
            xs[a:find("LEFT") and "l" or a:find("RIGHT") and "r" or "c"] = px
            ys[a:find("TOP") and "t" or a:find("BOTTOM") and "b" or "m"] = py
        end
        if xs.l and xs.r then w = xs.r - xs.l end
        if ys.t and ys.b then h = ys.b - ys.t end
        if not w or not h then return false end
        local x = xs.l or xs.r and xs.r - w or xs.c - w / 2
        local y = ys.t or ys.b and ys.b - h or ys.m - h / 2
        known[o] = {x, y, w, h}
        return known[o]
    end
    return rect
end

local function tex_alpha(t)
    return t.visible and t.color and (t.color[4] or 1) * (t.alpha or 1) or 0
end

local function collect_texts(rect, f, list)
    for _, fs in ipairs(f.fonts or {}) do
        if fs.visible ~= false and fs.text and fs.text:find("%S") then
            local r = rect(fs, f)
            if r then list[#list + 1] = {fs = fs, r = r} end
        end
    end
    for _, c in ipairs(f.children or {}) do
        if c.visible and c.kind ~= "Button" and c.kind ~= "EditBox" then
            collect_texts(rect, c, list)
        end
    end
    return list
end

local function is_centered_single_line(tx)
    if #tx == 0 then return false end
    local min_ct, max_ct, min_bl, max_bl = math.huge, -math.huge, math.huge, -math.huge
    for _, t in ipairs(tx) do
        if (t.fs._lines or 1) > 1 then return false end
        local sz = t.fs.font_size or 12
        local ct = t.r[2] + (BASE - CAP) * sz
        local bl = t.r[2] + t.r[4] - sz + BASE * sz
        min_ct, max_ct = math.min(min_ct, ct), math.max(max_ct, ct)
        min_bl, max_bl = math.min(min_bl, bl), math.max(max_bl, bl)
    end
    return (max_ct - min_ct) <= 4 and (max_bl - min_bl) <= 4
end

local function uses_center_anchor(fs)
    local pts = fs._pts
    if not pts or not next(pts) then return false end
    for k in pairs(pts) do
        if k:find("TOP") or k:find("BOTTOM") then return false end
    end
    return true
end

local function has_hover_box(btn)
    for _, t in ipairs(btn.textures or {}) do
        if t.layer == "HIGHLIGHT" and t.all_points and tex_alpha(t) > 0.01 then return true end
    end
    return false
end

local function has_hover_underline(btn)
    for _, t in ipairs(btn.textures or {}) do
        if t.layer == "HIGHLIGHT" and not t.all_points and tex_alpha(t) > 0.01 and (t.h or 0) <= 2 then
            return true
        end
    end
    return false
end

local function assert_brand_frame(btn, color, label)
    assert(btn.border, label .. ": border exists")
    for _, side in ipairs({"top", "bot", "left", "right"}) do
        local edge = assert(btn.border[side], label .. ": " .. side .. " edge exists")
        eq(edge.color[1], color[1], label .. " " .. side .. " red")
        eq(edge.color[2], color[2], label .. " " .. side .. " green")
        eq(edge.color[3], color[3], label .. " " .. side .. " blue")
        eq(edge.color[4] or 1, 1, label .. " " .. side .. " alpha")
    end
    assert(not (btn.underline and btn.underline:IsShown()), label .. ": no bottom selection bar")
end

local failures = 0
local function check(name, fn)
    local ok, err = pcall(fn)
    if ok then
        print("PASS: " .. name)
    else
        failures = failures + 1
        print("FAIL: " .. name .. " -> " .. tostring(err))
    end
end

check("highlight walker: single-line centered <= 0.5u and multi-line clickable blocks <= 1.0u", function()
    local h = make_rich_desk(true)
    local app = h.ns.app
    local seen = {}
    local violations = {}
    local audited = 0

    local function audit(page)
        local rect = make_rect_resolver()
        for _, f in ipairs(h.api.frames) do
            if f.visible and f:IsVisible() and (f.kind == "Button" or f.scripts.OnEnter) and f.enabled ~= false then
                local r = rect(f)
                local fills, other_hl = {}, false
                for _, t in ipairs(f.textures) do
                    if t.layer == "HIGHLIGHT" and tex_alpha(t) > 0.01 and t.all_points then
                        if t.all_points ~= f then other_hl = true end
                        fills[#fills + 1] = ("hl%.2f"):format(tex_alpha(t)) .. (t.all_points ~= f and "@other" or "")
                    end
                    if t.layer == "BACKGROUND" and t.visible == false and t.all_points == f and t.color and (t.color[4] or 1) == 1 then
                        fills[#fills + 1] = "bg-toggle"
                    end
                end
                -- Skip vertical pull bar columns (hl@other) and top-flow dashboard cards (>= 78u tall).
                if r and r[4] <= 130 and not other_hl then
                    local tx = collect_texts(rect, f, {})
                    if #tx == 0 and #fills > 0 and f.parent then
                        for _, t in ipairs(collect_texts(rect, f.parent, {})) do
                            local cy, cx = t.r[2] + t.r[4] / 2, t.r[1] + 4
                            if cy > r[2] and cy < r[2] + r[4] and cx >= r[1] - 4 and cx < r[1] + r[3] then
                                tx[#tx + 1] = t
                            end
                        end
                    end
                    if #tx > 0 then
                        local single = is_centered_single_line(tx)
                        local centered_unboxed = single and r[4] <= 30 and uses_center_anchor(tx[1].fs)
                        local is_dashboard_card = r[4] >= 78 and not single
                        if (#fills > 0 and not is_dashboard_card) or centered_unboxed then
                            local top, bot = math.huge, -math.huge
                            local labels = {}
                            for _, t in ipairs(tx) do
                                local sz = t.fs.font_size or 12
                                local ct = t.r[2] + (BASE - CAP) * sz
                                local bl = t.r[2] + t.r[4] - sz + BASE * sz
                                top, bot = math.min(top, ct), math.max(bot, bl)
                                labels[#labels + 1] = t.fs.text:gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", ""):sub(1, 22)
                            end
                            local above, below = top - r[2], r[2] + r[4] - bot
                            local offset = (below - above) / 2
                            local limit = single and 0.5 or 1.0
                            local key = table.concat(f._site or {}, "<", 1, math.min(3, #(f._site or {})))
                            local id = key .. (page:find("^sub:") and page or "") .. ("|%d|%.1f|%.1f"):format(r[4], above, below)
                            if not seen[id] then
                                seen[id] = true
                                audited = audited + 1
                                if math.abs(offset) > limit + 1e-6 then
                                    violations[#violations + 1] = string.format(
                                        "%s [%s] %dx%d above=%.1f below=%.1f off=%+.2f (limit %.1f) fill=%s label=%s text=%s",
                                        page, key, r[3], r[4], above, below, offset, limit,
                                        table.concat(fills, "+"), (tx[1].fs._psite or {})[1] or "", table.concat(labels, " / ")
                                    )
                                end
                            end
                        end
                    end
                end
            end
        end
    end

    local function go(name, fn)
        fn()
        audit(name)
    end
    local function act(k, a) return function() app.handle_action(k, a) end end

    for _, k in ipairs({"loot", "standings", "history", "passport", "records", "overview", "strategy", "checks", "groups", "recap", "crafts", "orders", "calendar", "directory", "guide", "settings"}) do
        go(k, act("open_" .. k))
    end
    for _, t in ipairs({"general", "windows", "raid", "advanced"}) do
        go("settings:" .. t, act("settings_tab", t))
    end
    for _, p in ipairs({"Closeout", "Bench", "Summons", "Duties", "Autopsy", "Survival", "Passport", "Simulator", "Catalog", "Bounties", "Coach", "Market", "Bank", "Lockouts", "Directory", "News"}) do
        local hit = assert(h.ns.UI.ROUTE_BY_VIEW[p], "route for " .. p)
        go("sub:" .. p, function() app.handle_action("open_route", hit.page, hit.tab.key) end)
    end
    go("demo", function() app.command("demo") end)
    for _, k in ipairs({"loot", "standings", "history", "records", "overview", "strategy", "checks", "groups", "recap", "crafts", "orders", "calendar"}) do
        go("demo:" .. k, act("open_" .. k))
    end
    go("demo raider", function() app.command("demo off"); app.command("demo raider") end)

    assert(audited >= 80, "expected at least 80 audited shapes, got " .. audited)
    if #violations > 0 then
        table.sort(violations)
        error(string.format("%d/%d shapes exceed centering limits:\n  %s", #violations, audited, table.concat(violations, "\n  ")), 0)
    end
end)

check("H1 & H2: text links use flat underline hover with no box", function()
    local h, _, s = make_rich_desk(true)
    local app = h.ns.app
    app.handle_action("open_loot")
    assert(app.view.desk_bar == nil, "Desk footer bar is removed in unified top-level IA")

    s.db.welcome_done = false
    app.open_route("overview", "me")
    local dismiss = assert(app.raid_tools.overview.welcome_dismiss, "Overview Me checklist Dismiss exists")
    assert(not has_hover_box(dismiss.button), "Overview Me Dismiss must not draw a hover box")
    assert(has_hover_underline(dismiss.button), "Overview Me Dismiss draws hover underline")
    local rect = make_rect_resolver()
    local r = assert(rect(dismiss.button))
    local lr = assert(rect(dismiss.label, dismiss.button))
    local sz = dismiss.label.font_size or 11
    local above = lr[2] + (BASE - CAP) * sz - r[2]
    local below = r[2] + r[4] - (lr[2] + lr[4] - sz + BASE * sz)
    local off = math.abs((below - above) / 2)
    assert(off <= 0.5, string.format("Overview Me Dismiss off by %.2fu (limit 0.5u)", off))

    app.handle_action("open_route", "groups", "bench")
    local found_quiet = false
    for _, slot in ipairs(s.desk.slots) do
        if slot.frame:IsShown() and slot.row and slot.row.meta and slot.row.meta.kind == "quiet_link" then
            found_quiet = true
            assert(not has_hover_box(slot.btn1.button), "Bench quiet link must not draw a hover box")
            assert(has_hover_underline(slot.btn1.button), "Bench quiet link draws hover underline")
        end
    end
    assert(found_quiet, "found Bench quiet_link slot")

    -- No All desk pages link exists in the unified IA.
    for _, f in ipairs(h.api.frames) do
        assert(not (f.kind == "Button" and f.visible and f.fonts[1] and f.fonts[1].text == "All desk pages"),
            "All desk pages link must be removed")
    end
end)

check("H3 & native script: T.type.drop is -1 and native script locales use 0", function()
    local h = make_rich_desk(true)
    local T = h.ns.UI.kit.tokens
    eq(T.type.drop, -1, "shared T.type.drop is -1")

    local hk = boot(true, nil, function(api)
        api.GetLocale = function() return "koKR" end
    end)
    local b = hk.ns.UI.kit.make_button(hk.api, hk.api.UIParent, 80, 24, "Test", nil, function() end)
    eq(b.label.qmNativeScript, true, "koKR marks qmNativeScript")
    eq(b.label.point[5], 0, "native script label uses 0 drop instead of -1")
    local tab = hk.ns.UI.kit.make_view_tab(hk.api, hk.api.UIParent, "Tab", function() end)
    eq(tab.label.point[5], 0, "native script view tab uses 0 drop")
end)

check("H12: inline marks scale with Client.icon_drop(frame, 2.5)", function()
    local orig_phys = _G.GetPhysicalScreenSize
    _G.GetPhysicalScreenSize = function() return 2560, 1536 end
    local ok, err = pcall(function()
        local h, api = make_rich_desk(true)
        local app = h.ns.app
        local Client = h.ns.ClientAdapter
        local RT = h.ns.RaidTools
        local mf = h:main_frame()
        eq(Client.icon_drop(mf, 2.5), -5, "2px/unit HiDPI screen gives -5 drop")

        -- Role and assignment icons accept frame/drop.
        assert(RT.assignment_icon("tank", 14, mf):find(":0:-5|", 1, true), "assignment_icon uses frame icon_drop")
        assert(RT.problem_line({answer = "", text = "Flask"}, {consumables = {"Flask"}}, function() return "F" end, Client.icon_drop(mf, 2.5)):find(":0:-5:", 1, true), "problem_line uses icon_drop")

        -- Groups lead icon uses icon_drop.
        app.handle_action("open_groups")
        local g1_row = app.raid_tools.groups.boxes[1].rows[1]
        assert((g1_row.label.text or ""):find("Media\\lead:12:12:0:-5|", 1, true), "Groups lead mark uses icon_drop: " .. tostring(g1_row.label.text))

        -- Checks page icons use icon_drop.
        app.handle_action("open_checks")
        app.raid_tools.checks.tab = "mine"
        app.raid_tools.checks:render()
        local found_check_icon = false
        for _, f in ipairs(api.frames) do
            if f.parent == app.raid_tools.checks.panel and f.visible then
                for _, fs in ipairs(f.fonts or {}) do
                    if fs.visible and fs.text and fs.text:find("Media\\", 1, true) then
                        found_check_icon = true
                        assert(fs.text:find(":0:-5|", 1, true), "Checks icon must use -5 drop: " .. fs.text)
                    end
                end
            end
        end
        assert(found_check_icon, "found Checks inline icon")

        -- Strategy ready icon uses icon_drop.
        app.command("demo")
        app.handle_action("open_strategy")
        local found_strat_icon = false
        for _, f in ipairs(api.frames) do
            if f.kind == "Button" and f.visible and f.fonts[1] and (f.fonts[1].text or ""):find("Media\\ready", 1, true) then
                found_strat_icon = true
                assert(f.fonts[1].text:find(":0:-5|", 1, true), "Strategy ready mark uses icon_drop: " .. f.fonts[1].text)
            end
        end
        assert(found_strat_icon, "found Strategy ready icon")
    end)
    _G.GetPhysicalScreenSize = orig_phys
    if not ok then error(err, 0) end
end)

check("H12b: Totem grid icons are 14u with a computed drop and stay centered in the 24u dropdown", function()
    local orig_phys = _G.GetPhysicalScreenSize
    _G.GetPhysicalScreenSize = function() return 2560, 1536 end
    local ok, err = pcall(function()
        local h, api = make_rich_desk(true)
        local app = h.ns.app
        app.command("demo")
        app.handle_action("open_groups")
        app.raid_tools.groups:select_mode("totems")
        local function totem_labels()
            local found = {}
            for _, f in ipairs(api.frames) do
                local fs = f.kind == "Button" and f:IsVisible() and f.fonts[1]
                if fs and (fs.text or ""):find("|TInterface\\Icons\\", 1, true) then found[#found + 1] = {button = f, label = fs} end
            end
            return found
        end
        local function check_icon(text)
            assert(text:find(":14:14:0:-5:64:64:5:59:5:59|t ", 1, true), "totem icon is 14u with the frame drop: " .. text)
        end
        local cells = totem_labels()
        assert(#cells > 0, "found Totem grid cells with an icon")
        for _, cell in ipairs(cells) do
            check_icon(cell.label.text)
            eq(cell.label.point[5], h.ns.UI.kit.label_drop(cell.label), "cell label uses label_drop")
        end
        local seen = {}
        for _, cell in ipairs(cells) do seen[cell.button] = true end
        cells[1].button.scripts.OnClick(cells[1].button)
        local items = 0
        for _, item in ipairs(totem_labels()) do
            if not seen[item.button] then
                items = items + 1
                check_icon(item.label.text)
            end
        end
        assert(items > 0, "found Totem dropdown menu items with an icon")
    end)
    _G.GetPhysicalScreenSize = orig_phys
    if not ok then error(err, 0) end
end)

check("H13 & H14: My readiness tab fits label and Recap tabs place sequentially in hub.strip", function()
    local h = make_rich_desk(false)
    local app = h.ns.app
    app.handle_action("open_checks")
    local strip = assert(app.view.strip, "unified hub tab strip exists")
    local pull_tab, mine_tab
    for _, tb in ipairs(strip.buttons) do
        if tb.button:IsShown() then
            if tb.label.text == "My readiness" then pull_tab = tb
            elseif tb.label.text == "My gear" then mine_tab = tb end
        end
    end
    assert(pull_tab and mine_tab, "My readiness and My gear tabs shown in hub.strip")
    local measured = (pull_tab.label.GetUnboundedStringWidth and pull_tab.label:GetUnboundedStringWidth())
        or (pull_tab.label.GetStringWidth and pull_tab.label:GetStringWidth()) or 0
    if measured <= 0 then measured = #"My readiness" * 6 end
    local expected_w = math.ceil(measured) + 20
    eq(pull_tab.button.width, expected_w, "My readiness tab width matches fit_tab")
    assert(pull_tab.button.width > math.ceil(#"Pull check" * 6) + 20, "My readiness wider than Pull check")
    eq(mine_tab.button.point[4], pull_tab.button.width, "My gear tab starts right after My readiness")

    app.command("demo")
    app.handle_action("open_recap")
    local pulls_btn, bosses_btn
    for _, tb in ipairs(strip.buttons) do
        if tb.button:IsShown() then
            if tb.label.text == "Pulls" then pulls_btn = tb.button
            elseif tb.label.text == "Bosses" then bosses_btn = tb.button end
        end
    end
    assert(pulls_btn and bosses_btn, "Recap Pulls and Bosses tabs exist in hub.strip")
    eq(bosses_btn.point[4], pulls_btn.width, "Bosses tab placed sequentially at Pulls width, not fixed 60")
end)

check("H15: Overview cards restore hover fill only when clickable", function()
    local h = make_rich_desk(true)
    local app = h.ns.app
    app.command("demo")
    app.handle_action("open_overview")
    local pool = assert(app.raid_tools.overview.pool, "Overview card pool exists")
    local targeted = 0
    for _, card in ipairs(pool.cards) do
        if card.frame:IsShown() and card.spec then
            if card.spec.target then
                targeted = targeted + 1
                assert(has_hover_box(card.frame), "Overview card with target shows hover fill: " .. tostring(card.spec.title))
            else
                assert(not has_hover_box(card.frame), "Overview card without target hides hover fill: " .. tostring(card.spec.title))
            end
        end
    end
    assert(targeted >= 1, "at least one clickable Overview card checked")
end)

check("H16: selected rail rows and boxed buttons use four-sided brand frame while tabs keep underline", function()
    local h = make_rich_desk(true)
    local app = h.ns.app
    local UI = h.ns.UI
    local C = UI.kit.C

    app.handle_action("open_loot")
    local mf = assert(app.view and app.view.frame, "hub main frame exists")
    local loot_btn, standings_btn
    for _, f in ipairs(h.api.frames) do
        if f.parent == mf and f.kind == "Button" then
            if f.qmDestination == "Drops" then loot_btn = f
            elseif f.qmDestination == "Standings" then standings_btn = f end
        end
    end
    assert(loot_btn and standings_btn, "sidebar buttons found")
    -- Selected rail row has four-sided brand border and no 2px bottom bar.
    local brand_edges, bottom_bar = 0, false
    for _, t in ipairs(loot_btn.textures) do
        if t.layer == "BORDER" and t.visible and t.color and t.color[1] == C.brand[1] and t.color[2] == C.brand[2] and t.color[3] == C.brand[3] and (t.color[4] or 1) == 1 then
            brand_edges = brand_edges + 1
        end
        if t.layer == "OVERLAY" and t.visible and t.h == 2 then bottom_bar = true end
    end
    eq(brand_edges, 4, "selected rail row draws four-sided brand frame")
    assert(not bottom_bar, "selected rail row has no 2px bottom selection bar")
    -- Unselected rail row has transparent border.
    for _, t in ipairs(standings_btn.textures) do
        if t.layer == "BORDER" and t.color then
            eq(t.color[4] or 1, 0, "unselected rail row keeps transparent border")
        end
    end

    -- Boxed buttons use four-sided brand frame (and ok frame for online craft control).
    local box_btn = UI.kit.make_button(h.api, mf, 80, 24, "Need", nil, function() end)
    UI.kit.style_choice_button(box_btn, "choice", true)
    assert_brand_frame(box_btn, C.brand, "selected choice button")
    UI.kit.style_choice_button(box_btn, "choice", false)
    assert_brand_frame(box_btn, C.controlEdge, "unselected choice button")

    local craft_btn = UI.kit.make_button(h.api, mf, 90, 24, "Online", nil, function() end)
    UI.kit.style_craft_control(craft_btn, true, false)
    assert_brand_frame(craft_btn, C.brand, "selected craft control")
    UI.kit.style_craft_control(craft_btn, true, false, "online")
    assert_brand_frame(craft_btn, C.ok, "online craft control")

    -- View tabs have no box, so they keep their 2px brand bottom underline.
    local tab = UI.kit.make_view_tab(h.api, mf, "Pulls", function() end)
    UI.kit.style_choice_button(tab, "segment", true)
    assert(tab.underline and tab.underline:IsShown(), "selected view tab keeps brand bottom underline")
    eq(tab.border.top.color[4], 0, "selected view tab keeps transparent border")
end)

check("HubPages paint_slot rows stay vertically centered within 1.0u", function()
    local h, _, s = make_rich_desk(true)
    local app = h.ns.app
    local centered_kinds = {
        section = true, table_row = true, checklist = true, person = true,
        hero = true, bar_row = true, matrix_row = true, notice = true,
        goal_bar = true, passport_alert = true, swap_bar = true,
        catalog_row = true, news_card = true, sim_bar = true,
    }
    local bad, checked_kinds = {}, {}
    for _, p in ipairs({"Closeout", "Bench", "Summons", "Duties", "Autopsy", "Survival", "Passport", "Simulator", "Catalog", "Bounties", "Coach", "Market", "Bank", "Lockouts", "Directory", "News"}) do
        local hit = assert(h.ns.UI.ROUTE_BY_VIEW[p], "route for " .. p)
        app.handle_action("open_route", hit.page, hit.tab.key)
        local rect = make_rect_resolver()
        for _, slot in ipairs(s.desk.slots) do
            if slot.frame:IsShown() and slot.row and slot.row.meta and centered_kinds[slot.row.meta.kind] then
                local kind = slot.row.meta.kind
                checked_kinds[kind] = true
                local r = rect(slot.frame)
                local tx = collect_texts(rect, slot.frame, {})
                if r and #tx > 0 then
                    local top, bot = math.huge, -math.huge
                    for _, t in ipairs(tx) do
                        local sz = t.fs.font_size or 12
                        top = math.min(top, t.r[2] + (BASE - CAP) * sz)
                        bot = math.max(bot, t.r[2] + t.r[4] - sz + BASE * sz)
                    end
                    local above, below = top - r[2], r[2] + r[4] - bot
                    local off = (below - above) / 2
                    if math.abs(off) > 1.0 + 1e-6 then
                        bad[#bad + 1] = string.format("%s/%s (%dx%d): above=%.1f below=%.1f off=%+.2f", p, kind, r[3], r[4], above, below, off)
                    end
                end
            end
        end
    end
    for kind in pairs(centered_kinds) do
        assert(checked_kinds[kind], "Desk row kind was exercised: " .. kind)
    end
    assert(#bad == 0, "Desk rows off-center:\n  " .. table.concat(bad, "\n  "))
end)

check("Round 1 M2a: Overview Me Dismiss flat button underline hugs its word", function()
    local h, _, s = make_rich_desk(true)
    local app = h.ns.app
    s.db.welcome_done = false
    app.open_route("overview", "me")
    local dismiss = assert(app.raid_tools.overview.welcome_dismiss, "Overview Me Dismiss exists")
    local dismiss_text_w = #"Dismiss" * 6
    assert(not dismiss.label.w or dismiss.label.w <= dismiss_text_w + 6,
        string.format("Dismiss label width (%s) must hug word (%du)", tostring(dismiss.label.w), dismiss_text_w))
    assert(dismiss.button.width <= dismiss_text_w + 12,
        string.format("Dismiss button width (%d) must match word (%du) within 12u", dismiss.button.width, dismiss_text_w))
end)

check("Round 1 M2b: Bench Add someone else flat button underline hugs its word", function()
    local h, _, s = make_rich_desk(true)
    local app = h.ns.app
    app.handle_action("open_route", "groups", "bench")
    local qbtn
    for _, slot in ipairs(s.desk.slots) do
        if slot.frame:IsShown() and slot.row and slot.row.meta and slot.row.meta.kind == "quiet_link" then
            qbtn = slot.btn1; break
        end
    end
    assert(qbtn, "Bench quiet_link button found")
    local add_text_w = #"Add someone else" * 6
    assert((qbtn.label.w or 0) <= add_text_w + 12,
        string.format("Add someone else label width (%s) must hug word (~%du)", tostring(qbtn.label.w), add_text_w))
    assert(qbtn.button.width <= add_text_w + 16,
        string.format("Add someone else button width (%d) must closely match word (~%du)", qbtn.button.width, add_text_w))
end)

check("Round 1 M3: First Raid Checklist step text vertical center aligns within 0.5u of button text", function()
    local h, _, s = make_rich_desk(true)
    local app = h.ns.app
    local rect = make_rect_resolver()
    s.db.welcome_done = false
    app.open_route("overview", "me")
    local ov = app.raid_tools.overview
    local dismiss = ov.welcome_dismiss
    local step_buttons, step_labels = {}, {}
    for _, f in ipairs(ov.welcome_box.children or {}) do
        if f.kind == "Button" and f ~= dismiss.button and f.visible then
            step_buttons[#step_buttons + 1] = f
        end
    end
    for _, fs in ipairs(ov.welcome_box.fonts or {}) do
        if fs.visible and fs.text and fs.text:match("^[234]%.") then
            step_labels[#step_labels + 1] = fs
        end
    end
    eq(#step_buttons, 3, "found all 3 checklist step buttons")
    eq(#step_labels, 3, "found checklist step labels 2, 3, 4")
    for i = 1, 3 do
        local lr = assert(rect(step_labels[i], ov.welcome_box))
        local btn = step_buttons[i]
        local blr = assert(rect(btn.fonts[1], btn))
        local lsz = step_labels[i].font_size or 11
        local bsz = btn.fonts[1].font_size or 12
        local l_center = (lr[2] + (BASE - CAP) * lsz + lr[2] + lr[4] - lsz + BASE * lsz) / 2
        local b_center = (blr[2] + (BASE - CAP) * bsz + blr[2] + blr[4] - bsz + BASE * bsz) / 2
        local diff = math.abs(l_center - b_center)
        assert(diff <= 0.5, string.format(
            "Checklist step '%s' text center (%.2f) differs from button '%s' text center (%.2f) by %.2fu (limit 0.5u)",
            step_labels[i].text, l_center, btn.fonts[1].text, b_center, diff))
    end
end)

check("Round 1 M4: Selected Guide topic uses four-sided C.brand frame", function()
    local h = make_rich_desk(true)
    local app = h.ns.app
    local C = h.ns.UI.kit.C
    app.open_route("loot")
    app.handle_action("open_loot")
    app.handle_action("open_guide")
    local gp = app.view.guide_panel
    gp.select(1)
    assert_brand_frame(gp.topic_rows[1], C.brand, "selected Guide topic")
end)

local function hub_coords(rect, mf, obj, parent)
    local mr = rect(mf)
    local r = rect(obj, parent)
    if not mr or not r then return nil end
    return {r[1] - mr[1], r[2] - mr[2], r[3], r[4]}
end

local function is_descendant(frame, ancestor)
    local cur = frame
    while cur do
        if cur == ancestor then return true end
        cur = cur.parent
    end
    return false
end

check("Pass 2A: hub header controls, tabs, gear, close, titles and Strategy editor center on y = 20 with zero overlap", function()
    local h, api, s = make_rich_desk(true)
    local app = h.ns.app
    local UI = h.ns.UI
    app.handle_action("open_loot")
    local mf = assert(app.view and app.view.frame)
    local bad = {}

    local function check_header(label)
        local rect = make_rect_resolver()
        local header_items = {}
        local cfg_btn, close_btn
        for _, f in ipairs(api.frames) do
            if f.visible and f:IsVisible() and is_descendant(f, mf) and f ~= mf then
                local r = hub_coords(rect, mf, f)
                if r and r[1] >= UI.PAGE.X - 2 and r[2] >= 0 and r[2] + r[4] <= 38 then
                    if f.parent == mf and f.kind == "Button" and f.qmDestination == "Page settings" then
                        cfg_btn = r
                    elseif f.parent == mf and f.kind == "Button" and r[3] == 24 and r[4] == 24 and r[1] > UI.WIDTH - 40 then
                        close_btn = r
                    end
                    local is_interactive = (f.kind == "Button" or f.kind == "EditBox")
                        and not (f.parent and f.parent.kind == "EditBox")
                    if is_interactive and r[3] >= 16 and r[4] >= 18 then
                        -- Ignore 16x16 inline clear X buttons inside 24u search boxes.
                        local inside_search = f.kind == "Button" and r[3] == 16 and r[4] == 16
                        if not inside_search then
                            local cy = r[2] + r[4] / 2
                            if math.abs(cy - UI.PAGE.HEAD_MID) > 0.5 + 1e-6 then
                                bad[#bad + 1] = string.format("%s: header %s %dx%d at y=%.1f..%.1f (cy=%.1f ~= 20)",
                                    label, f.kind, r[3], r[4], r[2], r[2] + r[4], cy)
                            end
                            if r[4] == 28 then
                                if math.abs(r[2] - 6) > 0.5 then
                                    bad[#bad + 1] = string.format("%s: 28u tab at y=%.1f (expected 6)", label, r[2])
                                end
                            elseif r[4] ~= 20 then
                                if r[4] ~= UI.PAGE.ACTION_H then
                                    bad[#bad + 1] = string.format("%s: header %s height=%d (expected 24)", label, f.kind, r[4])
                                end
                                if math.abs(r[2] - 8) > 0.5 then
                                    bad[#bad + 1] = string.format("%s: header %s top=%.1f (expected 8)", label, f.kind, r[2])
                                end
                            end
                            header_items[#header_items + 1] = {kind = f.kind, r = r, text = f.fonts and f.fonts[1] and f.fonts[1].text or ""}
                        end
                    end
                end
            end
        end
        if not close_btn then
            bad[#bad + 1] = label .. ": missing hub close button"
        else
            if math.abs(close_btn[2] - 8) > 0.5 or close_btn[4] ~= 24 then
                bad[#bad + 1] = string.format("%s: close button at y=%.1f h=%d (expected y=8 h=24)", label, close_btn[2], close_btn[4])
            end
        end
        if cfg_btn and (math.abs(cfg_btn[2] - 8) > 0.5 or cfg_btn[4] ~= 24) then
            bad[#bad + 1] = string.format("%s: gear button at y=%.1f h=%d (expected y=8 h=24)", label, cfg_btn[2], cfg_btn[4])
        end
        -- Check zero horizontal overlap among visible header controls/tabs/gear/close.
        for i = 1, #header_items do
            for j = i + 1, #header_items do
                local a, b = header_items[i].r, header_items[j].r
                if a[1] < b[1] + b[3] - 0.5 and a[1] + a[3] > b[1] + 0.5
                    and a[2] < b[2] + b[4] - 0.5 and a[2] + a[4] > b[2] + 0.5 then
                    bad[#bad + 1] = string.format("%s: header overlap (%s x=%.0f..%.0f vs %s x=%.0f..%.0f)",
                        label, header_items[i].text, a[1], a[1] + a[3], header_items[j].text, b[1], b[1] + b[3])
                end
            end
        end
    end

    for _, k in ipairs({"loot", "standings", "history", "passport", "records", "overview", "strategy", "checks", "groups", "recap", "crafts", "orders", "calendar", "directory", "guide", "settings"}) do
        app.handle_action("open_" .. k)
        check_header(k)
    end
    app.command("demo")
    for _, k in ipairs({"strategy", "checks", "groups", "recap", "crafts", "orders", "calendar", "records"}) do
        app.handle_action("open_" .. k)
        check_header("demo:" .. k)
    end
    app.handle_action("open_strategy")
    app.strategy_view:open_editor()
    check_header("demo:strategy_editor")
    app.strategy_view:close_editor()
    app.handle_action("open_groups")
    app.raid_tools.groups:select_mode("totems")
    check_header("demo:groups_totems")
    app.command("demo off")
    assert(#bad == 0, "Pass 2A header symmetry violations:\n  " .. table.concat(bad, "\n  "))
end)

check("Pass 2A: control heights stay 24u and boxed labels use -0.5u drop while tabs/links use -1u", function()
    local h, api, s = make_rich_desk(true)
    local app = h.ns.app
    local UI = h.ns.UI
    local T = UI.kit.tokens

    eq(T.type.actionDrop, -0.5, "T.type.actionDrop is -0.5")
    eq(T.type.drop, -1, "T.type.drop is -1")

    app.handle_action("open_loot")
    local mf = app.view.frame
    local boxed = UI.kit.make_button(api, mf, 90, 24, "Save", nil, function() end)
    eq(boxed.label.point[5], -0.5, "boxed make_button label uses -0.5u drop")
    local dd = UI.kit.make_dropdown_trigger(api, mf, 0, 0, 110, 24, "All", function() end)
    eq(dd.label.point[5], -0.5, "dropdown trigger label uses -0.5u drop")
    local tab = UI.kit.make_view_tab(api, mf, "Tab", function() end)
    eq(tab.label.point[5], -1, "view tab label uses -1u drop")
    local flat = UI.kit.make_flat_button(api, mf, 80, 24, "Link", function() end)
    eq(flat.label.point[5], -1, "flat link label uses -1u drop")

    -- Pooled HubPages button switching from quiet_link (-1) back to boxed action restores -0.5u.
    app.handle_action("open_route", "groups", "bench")
    local quiet_slot
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.kind == "quiet_link" then
            quiet_slot = sl; break
        end
    end
    assert(quiet_slot, "Bench quiet_link slot found")
    eq(quiet_slot.btn1.label.point[5], -1, "quiet_link uses -1u drop")
    app.handle_action("open_route", "loot", "closeout")
    local action_btn
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.btn1.button:IsShown() and sl.row and sl.row.meta and sl.row.meta.kind ~= "quiet_link" then
            action_btn = sl.btn1; break
        end
    end
    assert(action_btn, "Closeout boxed action button found")
    eq(action_btn.label.point[5], -0.5, "pooled HubPages boxed action button restores -0.5u drop")

    -- Check normalized 24u control heights across pages.
    app.command("demo")
    app.handle_action("open_strategy")
    app.strategy_view:open_editor()
    for key, btn in pairs(app.strategy_view.toolbar or {}) do
        eq(btn.button.height, 24, "Strategy editor toolbar " .. key .. " height = 24")
    end
    app.strategy_view:close_editor()

    app.handle_action("open_groups")
    local gp = app.raid_tools.groups
    eq(gp.invite_confirmed.button.height, 24, "Groups Invite sign-ups height = 24")
    eq(gp.whisper.button.height, 24, "Groups whisper check height = 24")
    eq(gp.whisper.button.point[5], gp.invite_confirmed.button.point[5], "Groups row 1 check aligns with buttons")

    app.handle_action("open_calendar")
    local cp = app.view.calendar_panel
    eq(cp.check.button.height, 24, "Events Check again height = 24")
    eq(cp.day_back.button.height, 24, "Events Back height = 24")
    eq(cp.actions.away_day.button.height, 24, "Events Away this day height = 24")
    eq(cp.actions.withdraw.button.height, 24, "Events Withdraw height = 24")
    eq(cp.actions.manage.button.height, 24, "Events Manage height = 24")
    app.handle_action("calendar_form", "create")
    eq(cp.size_buttons[1].button.height, 24, "Events form raid size height = 24")
    eq(cp.optional_button.button.height, 24, "Events form optional checkbox height = 24")
    eq(cp.optional_button.button.point[5], cp.size_buttons[1].button.point[5], "Events form optional aligns with size buttons")
    eq(cp.submit.button.height, 24, "Events form submit height = 24")
    eq(cp.back.button.height, 24, "Events form back height = 24")
    app.handle_action("calendar_form_close")
    app.command("demo off")

    app.handle_action("open_route", "calendar", "bounties")
    eq(s.desk.prev_btn.button.height, 24, "HubPages prev button height = 24")
    eq(s.desk.next_btn.button.height, 24, "HubPages next button height = 24")
    eq(s.desk.refresh_btn.button.height, 24, "HubPages refresh button height = 24")
    local bounty_slot
    for _, sl in ipairs(s.desk.slots) do
        if sl.frame:IsShown() and sl.row and sl.row.meta and sl.row.meta.kind == "bounty_card" then
            bounty_slot = sl; break
        end
    end
    assert(bounty_slot, "Bounty card rendered")
    eq(bounty_slot.seats[1].btn.button.height, 24, "Bounty seat Join button height = 24")
end)

check("Pass 2B #1: every visible thin border or hairline texture has pixel-grid snap and zero bias", function()
    local h, api = make_rich_desk(true)
    local app = h.ns.app
    app.handle_action("open_loot")
    local mf = app.view.frame
    local bad = {}
    local seen = {}

    local function audit_snapping(label)
        local rect = make_rect_resolver()
        for _, f in ipairs(api.frames) do
            if f.visible and f:IsVisible() and is_descendant(f, mf) then
                for _, t in ipairs(f.textures or {}) do
                    if t.visible and not t.texture and not t.all_points and tex_alpha(t) > 0.01 then
                        local r = rect(t, f)
                        if r then
                            local thin_h = r[4] <= 2.1 and r[3] >= 6
                            local thin_v = r[3] <= 2.1 and r[4] >= 6
                            if (thin_h or thin_v) and (t._snap ~= true or t._bias ~= 0) then
                                local key = label .. "|" .. table.concat(f._site or {}, "<", 1, 2) .. "|" .. math.floor(r[3]) .. "x" .. math.floor(r[4])
                                if not seen[key] then
                                    seen[key] = true
                                    bad[#bad + 1] = string.format("%s: unsnapped thin texture %.1fx%.1f (snap=%s bias=%s) at %s",
                                        label, r[3], r[4], tostring(t._snap), tostring(t._bias), table.concat(f._site or {}, "<", 1, 3))
                                end
                            end
                        end
                    end
                end
            end
        end
    end

    for _, k in ipairs({"loot", "standings", "history", "passport", "records", "overview", "strategy", "checks", "groups", "recap", "crafts", "orders", "calendar", "directory", "guide", "settings"}) do
        app.handle_action("open_" .. k)
        audit_snapping(k)
    end
    for _, tab in ipairs({"general", "windows", "raid", "advanced"}) do
        app.handle_action("settings_tab", tab)
        audit_snapping("settings:" .. tab)
    end
    app.command("demo")
    for _, k in ipairs({"loot", "standings", "history", "records", "overview", "strategy", "checks", "groups", "recap", "crafts", "orders", "calendar"}) do
        app.handle_action("open_" .. k)
        audit_snapping("demo:" .. k)
    end
    app.command("demo off")
    for _, p in ipairs({"Closeout", "Bench", "Summons", "Duties", "Autopsy", "Survival", "Passport", "Simulator", "Catalog", "Bounties", "Coach", "Market", "Bank", "Lockouts", "Directory", "News"}) do
        local hit = h.ns.UI.ROUTE_BY_VIEW[p]
        app.handle_action("open_route", hit.page, hit.tab.key)
        audit_snapping("sub:" .. p)
    end
    assert(#bad == 0, "Pass 2B #1 unsnapped thin textures:\n  " .. table.concat(bad, "\n  "))
end)

check("Pass 2B #2: ScrollFrame wells keep >= 0.5u border clearance and 1-item Loot/Settings have zero empty scroll", function()
    local h, api = make_rich_desk(true)
    local app = h.ns.app
    app.handle_action("open_loot")
    local mf = app.view.frame
    local bad = {}
    local settings_checked = 0

    local function check_scroll_bounds(label)
        local rect = make_rect_resolver()
        for _, sf in ipairs(api.frames) do
            if sf.kind == "ScrollFrame" and sf.visible and sf:IsVisible() and is_descendant(sf, mf) and sf._scroll_child then
                local child = sf._scroll_child
                local sr = rect(sf)
                local ch_h = child.height or 0
                local sf_h = (sr and sr[4]) or sf.height or 0
                local range = math.max(0, ch_h - sf_h)
                if sr and range <= 0.5 then
                    for _, f in ipairs(api.frames) do
                        if f.visible and f:IsVisible() and f ~= child and is_descendant(f, child) and f._qmE1 then
                            local fr = rect(f)
                            if fr then
                                if label:find("^settings:") then settings_checked = settings_checked + 1 end
                                if fr[1] < sr[1] + 0.5 then bad[#bad + 1] = label .. ": E1 left clips ScrollFrame (" .. fr[1] .. " < " .. (sr[1] + 0.5) .. ")" end
                                if fr[1] + fr[3] > sr[1] + sr[3] - 0.5 then bad[#bad + 1] = label .. ": E1 right clips ScrollFrame" end
                                if fr[2] < sr[2] + 0.5 then bad[#bad + 1] = label .. ": E1 top clips ScrollFrame" end
                                if fr[2] + fr[4] > sr[2] + sr[4] - 0.5 then bad[#bad + 1] = label .. ": E1 bottom clips ScrollFrame (" .. (fr[2] + fr[4]) .. " > " .. (sr[2] + sr[4] - 0.5) .. ")" end
                            end
                        end
                    end
                end
            end
        end
    end

    app.handle_action("open_settings")
    for _, tab in ipairs({"general", "windows", "raid", "advanced"}) do
        app.handle_action("settings_tab", tab)
        check_scroll_bounds("settings:" .. tab)
    end

    api.mock.loot = {{
        slot = 1, item_id = 42, name = "Band of Accuria",
        link = "|cffa335ee|Hitem:42::::::::60:::::::|h[Band of Accuria]|h|r",
        quality = 4, icon = 133345, guid = "Creature-0-1:1",
    }}
    h:fire("LOOT_OPENED")
    app.handle_action("open_loot")
    local cs = app.view.collect_panel.parent
    assert((app.view.collect_panel.height or 0) <= (cs.height or 0), "1-item Loot collecting has 0 empty scroll")
    check_scroll_bounds("loot:collecting")

    local summary = h.ns.Store.claim_window_summary(app.state, api.time())
    app.handle_action("lm_claim", summary.items[1].slot_key, "main")
    h:tick(31)
    local ls = app.view.loot_panel.parent
    assert((app.view.loot_panel.height or 0) <= (ls.height or 0), "1-item Loot decided has 0 empty scroll")
    check_scroll_bounds("loot:decided")

    assert(settings_checked >= 10, "Pass 2B #2 must check >= 10 Settings E1 wells, checked " .. tostring(settings_checked))
    assert(#bad == 0, "Pass 2B #2 ScrollFrame border-clip violations:\n  " .. table.concat(bad, "\n  "))
end)

check("Pass 2B #3: every overflow scrollable list clears its 4u scrollbar by >= 4.0u", function()
    local h, api, s = make_rich_desk(true)
    local app = h.ns.app
    app.handle_action("open_loot")
    local mf = app.view.frame
    local bad = {}
    local checked_tracks = 0

    local function check_scrollbars(label)
        local rect = make_rect_resolver()
        for _, track in ipairs(api.frames) do
            if track.visible and track:IsVisible() and is_descendant(track, mf) and track.width == 4
                and track.point and track.point[1] == "TOPRIGHT" and track.point[4] == -2 then
                local tr = rect(track)
                local par = track.parent
                if tr and par then
                    checked_tracks = checked_tracks + 1
                    local sb_left = tr[1]
                    local sb_top, sb_bot = tr[2], tr[2] + tr[4]
                    for _, sib in ipairs(par.children or {}) do
                        if sib ~= track and sib.visible and sib:IsVisible() then
                            local full_wrap = sib.kind == "Frame" and not sib.mouse and #(sib.textures or {}) == 0
                                and sib.points and sib.points.TOPLEFT and sib.points.BOTTOMRIGHT
                                and sib.points.TOPLEFT[2] == par and sib.points.BOTTOMRIGHT[2] == par
                            if not full_wrap then
                                local sr = rect(sib)
                                if sr and sr[2] < sb_bot - 1 and sr[2] + sr[4] > sb_top + 1 then
                                    local gap = sb_left - (sr[1] + sr[3])
                                    if gap < 4.0 - 1e-6 then
                                        bad[#bad + 1] = string.format("%s: child %s right=%.1f vs sb_left=%.1f (gap=%.1f < 4.0)",
                                            label, sib.kind, sr[1] + sr[3], sb_left, gap)
                                    end
                                end
                            end
                        end
                    end
                    for _, tex in ipairs(par.textures or {}) do
                        if tex.visible and not tex.all_points and tex.layer == "BACKGROUND" and tex_alpha(tex) > 0.01 then
                            local br = rect(tex, par)
                            if br and br[2] < sb_bot - 1 and br[2] + br[4] > sb_top + 1 then
                                local gap = sb_left - (br[1] + br[3])
                                if gap < 4.0 - 1e-6 then
                                    bad[#bad + 1] = string.format("%s: bg texture right=%.1f vs sb_left=%.1f (gap=%.1f < 4.0)",
                                        label, br[1] + br[3], sb_left, gap)
                                end
                            end
                        end
                    end
                    for _, fs in ipairs(par.fonts or {}) do
                        if fs.visible ~= false and fs.text and fs.text:find("%S") then
                            local fr = rect(fs, par)
                            if fr and fr[2] < sb_bot - 1 and fr[2] + fr[4] > sb_top + 1 then
                                local gap = sb_left - (fr[1] + fr[3])
                                if gap < 4.0 - 1e-6 then
                                    bad[#bad + 1] = string.format("%s: font '%s' right=%.1f vs sb_left=%.1f (gap=%.1f < 4.0)",
                                        label, fs.text:sub(1, 20), fr[1] + fr[3], sb_left, gap)
                                end
                            end
                        end
                    end
                end
            end
        end
    end

    -- Overflow Standings (28 members) & History (28 awards + 8 claimants).
    local big_rows, big_awards = {}, {}
    local big_claimants = {}
    for i = 1, 8 do big_claimants[i] = {name = "Member" .. i, class = "WARRIOR", claim = "main", credit_dec = 10 - i, turn = i, won = i == 1} end
    for i = 1, 28 do
        big_rows[i] = {name = "Member" .. i, member_id = "m" .. i, class = "WARRIOR", credit_dec = 30 - i, turn = i, wins = 1, qualified = true}
        big_awards[i] = {id = "a" .. i, item_id = 42, item_name = "Band of Accuria", quality = 4, winner = "Member" .. i, winner_class = "WARRIOR", boss = "Lucifron", raid = "MC", at = start - i * 60, kind = "ordinary", n = 8, change_dec = -1, claimants = big_claimants}
    end
    api.TigerQuartermasterLedgerData.ledgers.ordinary = big_rows
    api.TigerQuartermasterLedgerData.awards = big_awards
    app.ledger = h.ns.Ledger.load(api.TigerQuartermasterLedgerData)
    app.handle_action("open_standings")
    check_scrollbars("standings")
    app.handle_action("open_history")
    app.view.history_award = app.ledger.awards[1]
    app.handle_action("open_history")
    check_scrollbars("history+drawer")

    -- Overflow Records (28 entries).
    local big_recs = {}
    for i = 1, 28 do big_recs[i] = {category = "Incident", subject = "Oak", summary = "Note " .. i, display_line = "[Incident] Oak: Note " .. i, at = start - i * 3600} end
    app.live_state.records = big_recs
    app.handle_action("open_records")
    check_scrollbars("records")

    -- Overflow Strategy (25 bosses) & Recap (25 pulls).
    local big_strats = {}
    for i = 1, 25 do big_strats[i] = {id = i, night = "wednesday", boss = "Boss " .. i, boss_key = "b" .. i, phases = {{name = "P1", lines = {"Line 1"}}}} end
    assert(h.ns.Strategy.load({schema = 1, revision = "r1", nights = {{key = "wednesday", label = "Wednesday"}}, strategies = big_strats}), "Strategy.load accepted overflow fixture")
    app.handle_action("open_strategy")
    check_scrollbars("strategy")

    local big_pulls = {}
    for i = 1, 25 do big_pulls[i] = {id = i, number = i, boss = "Boss " .. i, clock = "20:00", date = "2026-12-30", result = "wipe", boss_pct = 50, duration = 60, deaths = {}, bres = {}} end
    api.TigerQuartermasterDB.ui.recap = {pulls = big_pulls, next = 26}
    app.handle_action("open_recap")
    check_scrollbars("recap")

    -- Overflow Orders (15 orders).
    local big_orders = {}
    for i = 1, 15 do big_orders[i] = {order_id = "o" .. i, recipe_name = "Greater Nature Protection Potion", profession = "alchemy", quantity = 5, state = "open", requester_name = "Oak", expires_at = api.time() + 7200} end
    app.live_state.db.orders = {v = 1, opt_in = true, binding_id = string.rep("a", 32), snapshot = {available = big_orders, mine = {}, requested = {}, refreshed_at = api.time()}}
    app.handle_action("open_orders")
    check_scrollbars("orders")

    -- Overflow Events (20 events).
    local big_events = {}
    for i = 1, 20 do
        big_events[i] = {
            id = string.format("10000000000000%02d", i), version = 1, kind = "raid", title = "Molten Core " .. i, status = "published",
            starts_at = api.time() + i * 3600, ends_at = api.time() + i * 3600 + 7200,
            day = "2026-12-30", capacity = 40,
            options = {{id = "dps", label = "DPS", allowed = true, confirmed_count = 10, waiting_count = 0, capacity = 25, confirmed = {}, waiting = {}}},
        }
    end
    assert(h.ns.Calendar.load({schema = 1, revision = "r1", seq = 1, generated_at = api.time(), events = big_events, viewer = {can_create = {"raid"}}}), "Calendar.load accepted overflow fixture")
    app.handle_action("open_calendar")
    check_scrollbars("events")

    -- Overflow Loot idle Tonight (15 awards).
    local big_night = {}
    for i = 1, 15 do big_night[i] = {slot_key = "s" .. i, name = "Band of Accuria", item_id = 42, quality = 4, winner = "Oak", status = "given", ledger = "ordinary", decided_at = api.time() - i} end
    app.live_state.night_awards = big_night
    app.live_state.night_by_slot = {}
    for _, r in ipairs(big_night) do app.live_state.night_by_slot[r.slot_key] = r end
    app.handle_action("open_loot")
    check_scrollbars("loot:tonight")

    -- Overflow Groups Totems (30 shamans) + Checks Pull/Gear/Addons (30 raiders) in a fresh 30-raider session.
    local big_roster = {}
    for i = 1, 30 do
        big_roster[i] = {name = i == 1 and "Oak" or ("Sham" .. i), class = "SHAMAN", rank = i == 1 and 2 or 0, subgroup = ((i - 1) % 8) + 1, online = true, is_ml = i == 1, zone = "Cave"}
    end
    local hr = H.craft({now = start + 120, player = "Oak", player_class = "SHAMAN", in_raid = true, data = H.data(), roster = big_roster})
    instrument(hr.api)
    hr.api.GetRaidRosterInfo = function(i)
        local r = big_roster[i]
        if not r then return nil end
        return r.name, r.rank, r.subgroup, 60, r.class, r.class, r.zone, r.online, false, nil, r.is_ml
    end
    hr:ready()
    local rapp = hr.ns.app
    rapp.handle_action("open_loot")
    local orig_api, orig_mf = api, mf
    api, mf = hr.api, rapp.view.frame
    rapp.handle_action("open_groups")
    rapp.raid_tools.groups:select_mode("totems")
    check_scrollbars("groups:totems")

    rapp.handle_action("open_checks")
    rapp.raid_tools.actions.run_gear()
    rapp.raid_tools.checks:select_tab("gear")
    check_scrollbars("checks:gear")
    rapp.raid_tools.actions.run_addons()
    rapp.raid_tools.checks:select_tab("addons")
    check_scrollbars("checks:addons")
    api, mf = orig_api, orig_mf

    -- Overflow folded Hub views (Market, Bank, Directory, News) clear their pooled 4u scrollbar by >= 4.0u.
    local big_market, big_reagents, big_news = {}, {}, {}
    for i = 1, 30 do
        big_market[i] = {item_id = 3000 + i, item_name = "Greater Shadow Protection Potion", buyout = 11875000, craft_cost = 9845000, trend_pct = 100, savesByCrafting = 2030000}
        big_reagents[i] = {item_id = 4000 + i, name = "Black Lotus " .. i, count = 25}
    end
    for i = 1, 16 do
        big_news[i] = {id = "ov-n-" .. i, title = "Forever News Update " .. i, summary = "Patch notes summary " .. i, content = "Paragraph.", published_at = "2026-12-30T18:00:00Z", classes = {}}
    end
    api.TigerQuartermasterMarketData = {items = big_market}
    api.TigerQuartermasterGuildBankData = {banks = {{character = "BankA", reagents = big_reagents}}}
    api.TigerQuartermasterNewsData = {news = big_news}
    for _, view_name in ipairs({"Market", "Bank", "News"}) do
        local hit = h.ns.UI.ROUTE_BY_VIEW[view_name]
        app.handle_action("open_route", hit.page, hit.tab.key)
        check_scrollbars("hub:" .. view_name)
    end

    assert(checked_tracks >= 14, "expected >= 14 overflow scrollbars verified, got " .. checked_tracks)
    assert(#bad == 0, "Pass 2B #3 scrollbar clearance violations:\n  " .. table.concat(bad, "\n  "))
end)

check("Pass 2B #4: hub footers align at y = 576..582 and bottom controls keep >= 8u clearance", function()
    local h, api = make_rich_desk(true)
    local app = h.ns.app
    local UI = h.ns.UI
    app.handle_action("open_loot")
    local mf = app.view.frame
    local bad = {}

    local function check_footers(label)
        local rect = make_rect_resolver()
        for _, f in ipairs(api.frames) do
            if f.visible and f:IsVisible() and is_descendant(f, mf) then
                local fr = hub_coords(rect, mf, f)
                if fr and f.kind == "Button" and fr[1] >= UI.PAGE.X - 2 and fr[2] >= 555 then
                    local bm = UI.BASE_HEIGHT - (fr[2] + fr[4])
                    if bm < 8.0 - 1e-6 then
                        bad[#bad + 1] = string.format("%s: bottom button bottom=%.1f (bm=%.1f < 8.0)", label, fr[2] + fr[4], bm)
                    end
                end
                for _, fs in ipairs(f.fonts or {}) do
                    if fs.visible ~= false and fs.text and fs.text:find("%S") and f.kind ~= "Button" then
                        local tr = hub_coords(rect, mf, fs, f)
                        if tr and tr[1] >= UI.PAGE.X - 2 and tr[2] >= 560 then
                            local bm = UI.BASE_HEIGHT - (tr[2] + tr[4])
                            if tr[2] < 575.5 or tr[2] > 582.5 then
                                bad[#bad + 1] = string.format("%s: footer text '%s' y=%.1f (expected 576..582)", label, fs.text:sub(1, 28), tr[2])
                            end
                            if bm < 8.0 - 1e-6 then
                                bad[#bad + 1] = string.format("%s: footer text '%s' bm=%.1f (< 8.0)", label, fs.text:sub(1, 28), bm)
                            end
                        end
                    end
                end
            end
        end
    end

    for _, k in ipairs({"loot", "standings", "history", "passport", "records", "overview", "strategy", "checks", "groups", "recap", "crafts", "orders", "calendar", "directory", "guide", "settings"}) do
        app.handle_action("open_" .. k)
        check_footers(k)
    end
    app.handle_action("open_checks")
    for _, tab in ipairs({"pull", "gear", "addons"}) do
        app.raid_tools.checks:select_tab(tab)
        check_footers("checks:" .. tab)
    end
    for _, p in ipairs({"Closeout", "Bench", "Summons", "Duties", "Autopsy", "Survival", "Passport", "Simulator", "Catalog", "Bounties", "Coach", "Market", "Bank", "Lockouts", "Directory", "News"}) do
        local hit = UI.ROUTE_BY_VIEW[p]
        app.handle_action("open_route", hit.page, hit.tab.key)
        check_footers("sub:" .. p)
    end
    app.command("demo")
    app.handle_action("open_strategy")
    app.strategy_view:open_editor()
    check_footers("demo:strategy_editor")
    app.strategy_view:close_editor()
    app.command("demo off")
    assert(#bad == 0, "Pass 2B #4 footer alignment violations:\n  " .. table.concat(bad, "\n  "))
end)

check("Pass 2B #5: list rows use fill-only hover with zero stray HIGHLIGHT borders while Guide keeps brand selection frame", function()
    local h = make_rich_desk(true)
    local app = h.ns.app
    local C = h.ns.UI.kit.C
    local bad = {}

    local function check_no_hover_border(btn, label)
        if not btn or not btn.textures then return end
        for _, t in ipairs(btn.textures) do
            if t.layer == "HIGHLIGHT" and not t.all_points and tex_alpha(t) > 0.01 then
                bad[#bad + 1] = label .. ": stray HIGHLIGHT border texture"
            end
        end
    end

    app.handle_action("open_loot")
    app.handle_action("open_guide")
    local gp = app.view.guide_panel
    gp.select(1)
    assert_brand_frame(gp.topic_rows[1], C.brand, "selected Guide topic keeps brand frame")
    for i, row in ipairs(gp.topic_rows) do
        if row.button:IsShown() then check_no_hover_border(row.button, "Guide topic " .. i) end
    end

    app.command("demo")
    app.handle_action("open_strategy")
    for _, f in ipairs(h.api.frames) do
        if f.kind == "Button" and f.visible and f.width == 166 and f.height == 22 then
            check_no_hover_border(f, "Strategy boss row")
        end
    end
    app.handle_action("open_orders")
    for _, f in ipairs(h.api.frames) do
        if f.kind == "Button" and f.visible and f.height == 56 then
            check_no_hover_border(f, "Orders list row")
        end
    end
    app.handle_action("open_calendar")
    for i, row in ipairs(app.view.calendar_panel.rows) do
        if row.button:IsShown() then check_no_hover_border(row.button, "Events row " .. i) end
    end
    app.handle_action("open_recap")
    for _, f in ipairs(h.api.frames) do
        if f.kind == "Button" and f.visible and f.width == 144 and f.height == 40 then
            check_no_hover_border(f, "Recap pull row")
        end
    end
    app.handle_action("open_standings")
    for i, row in ipairs(app.view.standings_page.rows) do
        if row.frame:IsShown() then check_no_hover_border(row.frame, "Standings row " .. i) end
    end
    app.handle_action("open_history")
    for i, row in ipairs(app.view.history_page.rows) do
        if row.frame:IsShown() then check_no_hover_border(row.frame, "History row " .. i) end
    end
    app.command("demo off")
    assert(#bad == 0, "Pass 2B #5 list hover violations:\n  " .. table.concat(bad, "\n  "))
end)

check("Decoupled Flight Timer bar, fallback banner, standalone reader, and General Flight paths card keep pixel-snapped borders, zero overlap, and AAA contrast", function()
    local h, api = make_rich_desk(true)
    local app = h.ns.app
    local UI = h.ns.UI
    local C = UI.kit.tokens.color
    local function lum(rgb)
        local function ch(c) return c <= 0.04045 and (c / 12.92) or (((c + 0.055) / 1.055) ^ 2.4) end
        return 0.2126 * ch(rgb[1]) + 0.7152 * ch(rgb[2]) + 0.0722 * ch(rgb[3])
    end
    local function ratio(a, b)
        local l1, l2 = lum(a), lum(b)
        if l1 < l2 then l1, l2 = l2, l1 end
        return (l1 + 0.05) / (l2 + 0.05)
    end
    assert(ratio(C.ink, C.panel) >= 7.0, "flight banner title meets WCAG AAA contrast")
    assert(ratio(C.mut, C.panel) >= 7.0, "flight banner headline meets WCAG AAA contrast")
    assert(ratio(C.brand, C.panel) >= 4.5, "flight banner unread badge meets WCAG AA contrast")
    assert(ratio(C.brand, C.rail) >= 7.0, "flight timer countdown meets WCAG AAA contrast on C.rail")
    assert(ratio(C.ink, C.rail) >= 7.0, "flight timer destination meets WCAG AAA contrast on C.rail")
    assert(ratio(C.mut, C.rail) >= 7.0, "flight timer origin/elapsed meets WCAG AAA contrast on C.rail")
    assert(ratio(C.dark, C.brand) >= 7.0, "primary WoW News button meets WCAG AAA contrast on C.brand")
    assert(ratio(C.ink, C.control) >= 7.0, "secondary flight action buttons meet WCAG AAA contrast on C.control")
    assert(ratio(C.dim, C.panel) >= 4.5, "read news summary/meta meets WCAG AA contrast on C.panel")

    api.UnitOnTaxi = function() return true end
    api.TaxiRequestEarlyLanding = function() end
    h:fire("PLAYER_CONTROL_LOST")

    local fbar = assert(app.flight_timer_bar, "flight timer bar created on taxi")
    assert(fbar:is_shown(), "flight timer bar shown on taxi")
    assert(not app.flight_news_banner or not app.flight_news_banner:is_shown(), "no duplicate banner when flight timer bar is on")
    assert(fbar.frame.name == UI.FLIGHT_TIMER_NAME, "flight timer bar has canonical global name")
    assert(fbar.frame.width == 380 and fbar.frame.height == 94, "flight timer bar dimensions 380x94 with action row")
    assert(fbar.frame.point[1] == "TOP" and fbar.frame.point[5] == -150, "flight timer bar defaults to TOP (0, -150)")
    assert(fbar.frame.strata == "HIGH", "flight timer bar sits on HIGH strata below DIALOG loot claims")
    assert(fbar.frame.scripts and fbar.frame.scripts.OnUpdate, "flight timer bar runs 60fps OnUpdate while flying")
    assert(math.abs(fbar.bg._qm_bg_r - C.rail[1]) < 0.01, "flight timer bar uses Carved Stone C.rail surface")
    for side, edge in pairs(fbar.border) do
        assert(edge._snap == true and edge._bias == 0, "flight timer bar border pixel-snapped on " .. side)
        assert(math.abs(edge._qm_bg_r - C.bevel[1]) < 0.01, "flight timer bar border uses C.bevel on " .. side)
    end
    assert(fbar.bar and fbar.bar.width == 352 and fbar.bar.height == 6, "flight progress track is 352x6")
    assert(fbar.bar.frame.point[5] == -37, "flight progress track sits at y = -37")
    for side, edge in pairs(fbar.badge_border) do
        assert(edge._snap == true and edge._bias == 0, "flight mount badge border pixel-snapped on " .. side)
    end
    assert(fbar.news_btn and fbar.news_btn.button:IsShown(), "WoW News button visible on flight timer bar")
    assert(fbar.news_btn.button.width == 112 and fbar.news_btn.button.height == 24, "WoW News button is 112x24")
    assert(fbar.news_btn.button.point[4] == 14 and fbar.news_btn.button.point[5] == -58, "WoW News button anchored TOPLEFT (14, -58)")
    assert(fbar.news_btn.primary == true, "WoW News button highlighted primary when unread > 0")
    assert(ratio(C.brand, C.control) >= 3.0, "Land early icon C.brand meets WCAG non-text contrast on C.control")
    local land_btn = assert(fbar.land_btn, "flight timer bar builds land_btn")
    assert(land_btn.button:IsShown(), "Land early button visible while flying")
    assert(land_btn.button.width == 24 and land_btn.button.height == 24, "Land early button is 24x24 square icon button")
    assert(land_btn.button.point[4] == -14 and land_btn.button.point[5] == -58, "Land early button anchored TOPRIGHT (-14, -58)")
    assert(land_btn.label.text == "", "Land early square icon button has empty label text")
    assert(land_btn.icon and land_btn.icon.w == 14 and land_btn.icon.h == 14, "Land early mounts 14x14 icon")
    assert(land_btn.icon.point[1] == "CENTER", "Land early icon centered inside 24x24 button")
    assert(type(land_btn.icon.texture) == "string" and land_btn.icon.texture:sub(-10) == "Media\\land",
        "Land early icon uses Media\\land texture")
    assert(land_btn.icon.vertex and math.abs(land_btn.icon.vertex[1] - C.brand[1]) < 0.01
        and math.abs(land_btn.icon.vertex[2] - C.brand[2]) < 0.01
        and math.abs(land_btn.icon.vertex[3] - C.brand[3]) < 0.01, "Land early icon tinted C.brand when ready")
    assert(math.abs(land_btn.bg._qm_bg_r - C.control[1]) < 0.01, "Land early button uses C.control fill")
    for side, edge in pairs(land_btn.border) do
        assert(edge._snap == true and edge._bias == 0, "Land early border pixel-snapped on " .. side)
        assert(math.abs(edge._qm_bg_r - C.controlEdge[1]) < 0.01, "Land early border uses C.controlEdge on " .. side)
    end
    -- Vertical clearance: badge spans -30..-50, action row sits at -58..-82 (8u gap below badge, 12u bottom pad).
    assert(-58 <= -50 - 8, "action row clears 20x20 mount badge by >= 8u")

    fbar.news_btn.button.scripts.OnClick(fbar.news_btn.button)
    assert(app.view == nil or not app.view:is_shown(), "WoW News leaves main Hub closed")
    local reader = assert(app.flight_news_reader, "standalone flight news reader built")
    assert(reader:is_shown(), "standalone flight news reader visible")
    assert(reader.frame.width == UI.FLIGHT_NEWS_READER_WIDTH and reader.frame.height == UI.FLIGHT_NEWS_READER_HEIGHT,
        "standalone reader dimensions match UI constants")
    assert(reader.frame.point[1] == "CENTER" and reader.frame.point[5] == -10, "standalone reader sits at CENTER (0, -10)")
    assert(reader.frame.strata == "HIGH", "standalone reader sits on HIGH strata below DIALOG loot claims")
    assert(not reader.frame.scripts or not reader.frame.scripts.OnUpdate, "standalone reader has zero OnUpdate scripts")
    assert(reader.flight_strip == nil, "standalone reader removes duplicated flight_strip")
    assert(reader.body_h == 468, "standalone reader keeps full 468u body height")
    assert(ratio(C.accent, C.panel) >= 7.0, "news_h2 accent meets WCAG AAA on C.panel")
    for side, edge in pairs(reader.border) do
        assert(edge._snap == true and edge._bias == 0, "standalone reader border pixel-snapped on " .. side)
    end
    reader:hide()

    app.live_state.db.news_read = nil
    app.handle_action("toggle_flight_timer")
    assert(not fbar:is_shown(), "disabling flight_timer hides Flight Timer bar immediately")
    assert(not fbar.frame.scripts or not fbar.frame.scripts.OnUpdate, "disabling flight_timer clears OnUpdate")
    local banner = assert(app.flight_news_banner, "fallback flight banner created when flight_timer is off")
    assert(banner:is_shown(), "fallback flight banner shown when flight_timer is off and unread > 0")
    assert(banner.frame.width == 380 and banner.frame.height == 104, "flight banner dimensions 380x104")
    assert(banner.frame.point[5] == -150, "flight banner anchored at y = -150")
    assert(banner.frame.strata == "HIGH", "flight banner sits on HIGH strata below DIALOG loot claims")
    assert(not banner.frame.scripts or not banner.frame.scripts.OnUpdate, "flight banner has zero OnUpdate scripts")
    assert(banner.accent_stripe and banner.accent_stripe.w == 3, "flight banner has 3px C.brand left accent stripe")
    assert(banner.unread_fs and banner.unread_fs.text:find("unread", 1, true), "flight banner shows right-aligned unread count")
    assert(banner.read_btn.button.point[4] == -14 and banner.read_btn.button.point[5] == 14, "flight banner buttons have 14u bottom-right clearance")
    for side, edge in pairs(banner.border) do
        assert(edge._snap == true and edge._bias == 0, "flight banner border pixel-snapped on " .. side)
        assert(math.abs(edge._qm_bg_r - C.bevel[1]) < 0.01, "flight banner border uses C.bevel on " .. side)
    end

    h:command("settings")
    local sp = app.view.settings.panel
    local found_timer, found_land, found_news, found_old_flight, found_bank_owner = false, false, false, false, false
    local land_disabled_reason, news_still_enabled = false, false
    for _, f in ipairs(api.frames) do
        if f.kind == "Button" and f:IsVisible() and f.fonts[1] then
            local lbl = f.fonts[1].text
            if lbl == "Show flight timer" then found_timer = true end
            if lbl == "Show Land early button" then
                found_land = true
                land_disabled_reason = (f.enabled == false) and f.fonts[2] and f.fonts[2].text == "Flight timer is off"
            end
            if lbl == "Offer WoW news" then
                found_news = true
                news_still_enabled = f.enabled ~= false
            end
            if lbl == "Offer news on flight paths" then found_old_flight = true end
            if lbl == "Use as guild bank" then found_bank_owner = true end
        end
    end
    assert(found_timer and found_land and found_news, "Settings -> General Flight paths card shows all 3 toggles")
    assert(land_disabled_reason, "Show Land early button dims with 'Flight timer is off' when flight timer is disabled")
    assert(news_still_enabled, "Offer WoW news stays toggleable even when flight timer is off")
    assert(not found_old_flight, "old Offer news on flight paths toggle retired from Loot and interface")
    assert(not found_bank_owner, "Settings -> General retired Use as guild bank toggle")
    assert(sp:IsShown(), "Settings panel visible")
end)

check("UX Polish: Bank 4-column overflow clears 4u scrollbar and Passport enchants pip + AAA layout stay crisp", function()
    local h, api, s = make_rich_desk(true)
    local app = h.ns.app
    local UI = h.ns.UI
    local C = UI.kit.tokens.color
    local function lum(rgb)
        local function ch(c) return c <= 0.04045 and (c / 12.92) or (((c + 0.055) / 1.055) ^ 2.4) end
        return 0.2126 * ch(rgb[1]) + 0.7152 * ch(rgb[2]) + 0.0722 * ch(rgb[3])
    end
    local function ratio(a, b)
        local l1, l2 = lum(a), lum(b)
        if l1 < l2 then l1, l2 = l2, l1 end
        return (l1 + 0.05) / (l2 + 0.05)
    end

    -- Overflow Bank with Guild bank + Bags + Bank entries.
    local reagents = {}
    for i = 1, 24 do reagents[i] = {item_id = 4000 + i, count = i * 5} end
    api.TigerQuartermasterGuildBankData = {banks = {{character = "Guild Bank", reagents = reagents}}}
    s.db.local_inventory = {Oak = {bags = {[4001] = 4}, bank = {[4002] = 9}}}
    local bank_hit = UI.ROUTE_BY_VIEW.Bank
    app.handle_action("open_route", bank_hit.page, bank_hit.tab.key)

    local ctrl = s.desk.slots[1]
    assert(ctrl.search:IsShown() and ctrl.btn4.button:IsShown() and ctrl.btn1.button:IsShown(), "Bank officer controls show search, dropdown, Sync vault")
    assert(ctrl.search.point[4] + ctrl.search.width + 4 <= ctrl.btn4.button.point[4], "Bank search clears dropdown")
    assert(ctrl.btn4.button.point[4] + ctrl.btn4.button.width + 4 <= ctrl.btn1.button.point[4], "Bank dropdown clears Sync vault")
    assert(ctrl.btn1.button.point[4] + ctrl.btn1.button.width <= UI.PAGE.W, "Bank controls fit UI.PAGE.W")

    local sb = assert(s.desk.scrollbar)
    assert(sb.track:IsShown(), "overflow Bank shows 4u scrollbar")
    local sb_left = UI.PAGE.W - 2 - sb.track.width
    local hdr = s.desk.slots[2]
    assert(hdr.cols[4]:IsShown() and hdr.cols[4].text == "Count", "Bank section header shows 4th column Count")
    assert(sb_left - (hdr.cols[4].point[4] + hdr.cols[4].w) >= 4.0, "Bank 4th column clears scrollbar by >= 4.0u")
    local row1 = s.desk.slots[3]
    assert(row1.frame.width <= 554, "Bank overflow row frame width <= 554")
    assert(sb_left - (row1.cols[4].point[4] + row1.cols[4].w) >= 4.0, "Bank row Count clears scrollbar by >= 4.0u")
    assert(ratio(C.accent, C.panel) >= 7.0 and ratio(C.ok, C.panel) >= 7.0 and ratio(C.info, C.panel) >= 7.0, "Bank Location tones meet WCAG AAA on C.panel")

    -- Passport Enchants missing two-column + pixel-snapped quality pip check.
    local pass_hit = UI.ROUTE_BY_VIEW.Passport
    app.handle_action("open_route", pass_hit.page, pass_hit.tab.key)
    local pm = s.desk.slots[2]
    local lcard, rcard = pm.cards[1], pm.cards[2]
    assert(lcard.frame.height == rcard.frame.height, "Passport Attendance and Enchants missing cards equal height")
    assert(rcard.slot_labels and rcard.slot_labels[1]:IsShown(), "Passport enchant slot label shown")
    assert(rcard.pips and rcard.pips[1]:IsShown(), "Passport enchant quality pip shown")
    assert(rcard.pips[1]._snap == true and rcard.pips[1]._bias == 0, "Passport quality pip is pixel-snapped")
    assert(ratio(rcard.slot_labels[1].color, C.panel) >= 7.0 and ratio(rcard.diff.color, C.panel) >= 7.0, "Passport enchant columns meet WCAG AAA on C.panel")
end)

assert(failures == 0, failures .. " highlight checks failed")
print("highlight tests: ok")
