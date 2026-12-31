-- Calm native-style WoW UI for Tiger Quartermaster.
-- Use the client font when a packaged face cannot show the text.
local _, ns = ...
local Rule = (type(ns) == "table" and ns.Rule) or assert(dofile("addon/TigerQuartermaster/Rule.lua"))
local Crafts = (type(ns) == "table" and ns.Crafts) or assert(dofile("addon/TigerQuartermaster/Crafts.lua"))
local Store = (type(ns) == "table" and ns.Store)
    or assert(dofile("addon/TigerQuartermaster/Store.lua"))
local Client = (type(ns) == "table" and ns.ClientAdapter)
    or assert(dofile("addon/TigerQuartermaster/ClientAdapter.lua"))
local GuideData = (type(ns) == "table" and ns.GuideData)
    or assert(dofile("addon/TigerQuartermaster/GuideData.lua"))

local Calendar = (type(ns) == "table" and ns.Calendar) or assert(dofile("addon/TigerQuartermaster/Calendar.lua"))
local Ledger = (type(ns) == "table" and ns.Ledger) or assert(dofile("addon/TigerQuartermaster/Ledger.lua"))

local WorkOrders = (type(ns) == "table" and ns.WorkOrders) or assert(dofile("addon/TigerQuartermaster/WorkOrders.lua"))
local UI = {}
-- The loot pages (Standings and History) and their helpers live in LP; the table is filled further down.
-- LP.C is the one palette of every page. Use a token; add no color.
local LP = {}
local T = {
    type = {
        -- Four font sizes: 24 (figure/clock/display), 16 (title), 12 (body/section/action), 11 (small/event).
        figure = {size = 24, line = 28, weight = 700, face = "GameFontNormalLarge"},
        display = {size = 24, line = 28, weight = 700, face = "GameFontNormalLarge"},
        clock = {size = 24, line = 28, weight = 700, face = "GameFontNormalLarge"},
        title = {size = 16, line = 20, weight = 700, face = "GameFontNormalLarge"},
        section = {size = 12, line = 16, weight = 600, face = "GameFontNormal"},
        body = {size = 12, line = 16, weight = 400, selected = 600, face = "GameFontHighlight"},
        -- The strategy window scales its text from this size to the size that the player picked.
        reader = {size = 12, line = 16, weight = 400, face = "GameFontHighlight"},
        -- An event name in a narrow day of the calendar.
        event = {size = 11, line = 14, weight = 500, face = "GameFontHighlight"},
        small = {size = 11, line = 14, weight = 400, face = "GameFontHighlightSmall"},
        smallBold = {size = 11, line = 14, weight = 600, face = "GameFontHighlightSmall"},
        action = {size = 12, line = 16, weight = 600, face = "GameFontHighlight"},
        drop = -1,
        actionDrop = -0.5,
    },
    alpha = {solid = 1, hover = 0.06, edge = 0.70, stripe = 0.012, grid = 0.06, iconEdge = 0.25, shadow = 0.20, passive = 0.95, bevel = 0.60, grain = 0.03,
        classTint = 0.30, barReady = 0.20, barTimer = 0.25, barActive = 0.25, tint = 0.08, eff = 0.06},
    gap = {none = 0, tight = 4, column = 8, inset = 12, page = 16},
    height = {control = 24, tab = 28, choice = 28, row = 24, item = 56, column = 24, title = 40, footer = 32},
    pad = {buttonX = 10, rowX = 8, menuX = 12, tip = 12, page = 16},
    icon = {inline = 16, spell = 20, marker = 20, crest = 24, hub = 20, minimap = 24, item = 36, detail = 40},
    width = {hub = 732, rail = 136, content = 564, check = 420, all = 920, loot = 480, bar = 400, scroll = 16, tipMax = 320},
    panel = {cooldown = {220, 134}, moving = {220, 144}, personal = {220, 126}, raidTotem = {300, 110},
        reader = {320, 340}, standings = {420, 150}, claimRetry = {310, 34}},
    layer = {
        root = {"DIALOG", 20, 16}, child = {"DIALOG", 1, 1}, overlay = {"TOOLTIP", 10, 10}, native = {},
    },
    motion = {hover = 0.08},
    color = {
        white = Client.rgb(255, 255, 255),
        black = Client.rgb(0, 0, 0),
        -- Keep the native minimap artwork and its tooltip tints.
        mapLoot = {0.24, 0.86, 0.50},
        mapWarn = {0.92, 0.34, 0.30},
        mapHint = {0.68, 0.72, 0.78},
        base = Client.rgb(15, 15, 15),
        panel = Client.rgb(26, 25, 23),
        rail = Client.rgb(20, 19, 17),
        head = Client.rgb(26, 25, 23),
        control = Client.rgb(36, 34, 32),
        lift = Client.rgb(42, 39, 36),
        dark = Client.rgb(15, 15, 15),
        stroke = Client.rgb(0, 0, 0),
        bevel = Client.rgb(61, 58, 53),
        controlEdge = Client.rgb(120, 115, 106),
        line = Client.rgb(61, 58, 53),
        rule = Client.rgb(46, 43, 39),
        edge = Client.rgb(120, 115, 106),
        ink = Client.rgb(232, 230, 225),
        dim = Client.rgb(196, 192, 183),
        mut = Client.rgb(184, 180, 171),
        info = Client.rgb(145, 202, 255),
        sel = Client.rgb(52, 34, 20),
        selInk = Client.rgb(232, 230, 225),
        brand = Client.rgb(222, 142, 68),
        brandHover = Client.rgb(242, 164, 78),
        glow = Client.rgb(255, 182, 92),
        hover = Client.rgb(42, 39, 36),
        mine = Client.rgb(52, 34, 20),
        ok = Client.rgb(170, 211, 114),
        warn = Client.rgb(244, 197, 106),
        fail = Client.rgb(255, 154, 140),
        uncommon = Client.rgb(95, 211, 90),
        track = Client.rgb(51, 49, 48),
        ready = Client.rgb(18, 45, 30),
        stage = Client.rgb(26, 25, 23),
        scene = Client.rgb(42, 39, 36),
    },
    class = {
        WARRIOR = Client.rgb(198, 155, 109),
        PALADIN = Client.rgb(244, 140, 186),
        HUNTER = Client.rgb(170, 211, 114),
        ROGUE = Client.rgb(255, 244, 104),
        PRIEST = Client.rgb(255, 255, 255),
        SHAMAN = Client.rgb(47, 143, 255),
        MAGE = Client.rgb(63, 199, 235),
        WARLOCK = Client.rgb(135, 136, 238),
        DRUID = Client.rgb(255, 124, 10),
    },
    -- Exact Blizzard RAID_CLASS_COLORS fallback for dark-ground raid cells when api.RAID_CLASS_COLORS is absent.
    raidClass = {
        WARRIOR = Client.rgb(198, 155, 109),
        PALADIN = Client.rgb(244, 140, 186),
        HUNTER = Client.rgb(170, 211, 114),
        ROGUE = Client.rgb(255, 244, 104),
        PRIEST = Client.rgb(255, 255, 255),
        SHAMAN = Client.rgb(0, 112, 222),
        MAGE = Client.rgb(63, 199, 235),
        WARLOCK = Client.rgb(135, 136, 238),
        DRUID = Client.rgb(255, 124, 10),
    },
}
local C = T.color

function UI.loot_tone(seconds)
    return seconds <= 5 and C.fail or seconds <= 15 and C.brandHover or C.ok
end

function UI.short_name(display, character)
    if not display or not display:find("%S") then return character end
    local first, last = display:match("^%s*(%S+)%s+.-(%S+)%s*$")
    if not last then return (display:gsub("#%d+$", "")) end
    return first .. " " .. last:match("^.[\128-\191]*") .. "."
end

function UI.index_names(ledger, characters)
    local linked = {}
    UI.names = {}
    for _, list in pairs(ledger.ledgers or {}) do
        for _, row in ipairs(list.rows) do
            if row.member_id and row.display_name then
                local label = UI.short_name(row.display_name, row.name)
                linked[tostring(row.member_id)] = label
                UI.names[Rule.lower_trim(row.name)] = label
            end
        end
    end
    for _, character in ipairs(characters or {}) do
        local label = character.member_id and linked[tostring(character.member_id)]
        if label and character.name then UI.names[Rule.lower_trim(character.name)] = label end
    end
end

function UI.player_name(name)
    return name and UI.names and UI.names[Rule.lower_trim(name)] or name
end

function UI.claim_label(rec)
    if not rec.winner or rec.status == "wrong_recipient" or rec.status == "error" then return "" end
    local kind = (rec.winner_claim == "offspec" or rec.ledger == "offspec") and "Offspec" or "Need"
    return kind .. ((rec.short_reason or ""):find(", next turn.", 1, true) and "  Queue tie" or "")
end
C.focus, C.selection, C.disabled, C.busy, C.done, C.refused = C.info, C.sel, C.mut, C.mut, C.ok, C.fail
C.page, C.well, C.own, C.accent = {Client.channels(C.base, 0)}, C.base, C.mine, C.brandHover
C.title, C.head_text, C.body, C.muted, C.count = C.ink, C.ink, C.ink, C.mut, C.ink
C.rowHover = {Client.channels(C.white, T.alpha.hover)}
LP.C = C
LP.CODE = {}
for key, color in pairs(C) do LP.CODE[key] = Client.color_code(color) end
LP.CODE.key = LP.CODE.ink
UI.ACCENT = C.brand

-- Leave room below the module list for the pull check and notice switches.
function UI.raid_card_height()
    return math.max(424, 36 + #Store.MODULES * 32 + UI.PAGE.GAP + 168)
end

UI.MAIN_FRAME_NAME = "TigerQuartermasterMainFrame"
UI.CLAIM_FRAME_NAME = "TigerQuartermasterClaimFrame"
UI.CLAIM_RETRY_NAME = "TigerQuartermasterClaimRetry"
UI.UPDATE_POPUP_NAME = "TigerQuartermasterUpdatePopup"
UI.FLIGHT_NEWS_NAME = "TigerQuartermasterFlightNewsBanner"
UI.FLIGHT_NEWS_WIDTH = 380
UI.FLIGHT_NEWS_HEIGHT = 104
UI.FLIGHT_NEWS_READER_NAME = "TigerQuartermasterFlightNewsReader"
UI.FLIGHT_NEWS_READER_WIDTH = T.width.content + 28
UI.FLIGHT_NEWS_READER_HEIGHT = 560
UI.FLIGHT_TIMER_NAME = "TigerQuartermasterFlightTimer"
UI.FLIGHT_TIMER_WIDTH = 380
UI.FLIGHT_TIMER_HEIGHT = 94
UI.FLIGHT_TIMER_COMPACT_HEIGHT = 56
UI.WIDTH = T.width.hub
-- A page starts at the top of the hub. Its tabs take the header row and end on the carved rule; HEAD_RIGHT px at the
-- right stay free for the settings icon and the close button. A page without tabs shows its title there and starts at TITLED.
-- The hint line sits FOOT px above the end of the page, and the boxes end FOOT px above the hint line (BOX_END).
UI.LOOT_ACTION_W = 240
UI.PAGE = {W = T.width.content, H = 584, X = T.width.rail + 16, TOP = 12, TITLED = 50, BOTTOM = 8, HEAD_RIGHT = 52, FOOT = 4, HINT_H = 12}
-- A page with a title puts its own controls in the title row: HEAD_UP is that row above the page.
UI.PAGE.HEAD_UP = UI.PAGE.TITLED - UI.PAGE.TOP
UI.PAGE.TITLED_H = UI.PAGE.H + UI.PAGE.TOP - UI.PAGE.TITLED
UI.PAGE.BOX_END = UI.PAGE.H - UI.PAGE.FOOT * 2 - UI.PAGE.HINT_H
UI.PAGE.BODY = 32
UI.PAGE.SUMMARY_BODY = 54
UI.PAGE.GAP = 8
UI.PAGE.COLUMNS = { {180, 376}, {278, 278}, {364, 192} }
UI.PAGE.ROW_H = 20
UI.PAGE.LIST_ROW_H = 40
UI.PAGE.ACTION_H = 24
UI.PAGE.HEAD_MID = 20
UI.PAGE.HEAD_ACTION_Y = UI.PAGE.HEAD_MID - UI.PAGE.ACTION_H / 2
UI.PAGE.HEAD_TAB_Y = UI.PAGE.HEAD_MID - T.height.tab / 2
UI.PAGE.HEAD_ACTION_OFF = UI.PAGE.TOP - UI.PAGE.HEAD_ACTION_Y
UI.PAGE.HEAD_TAB_OFF = UI.PAGE.TOP - UI.PAGE.HEAD_TAB_Y
UI.PAGE.TITLED_ACTION_OFF = UI.PAGE.TITLED - UI.PAGE.HEAD_ACTION_Y
UI.SIDEBAR_W = T.width.rail
UI.RAIL_ROW, UI.RAIL_GAP = 24, 12
UI.RAIL_PAD, UI.RAIL_ITEM_GAP = 8, 4
UI.RAIL_HEAD_TOP, UI.RAIL_HEAD_H, UI.RAIL_HEAD_BOT = 10, 16, 4
UI.RAIL_ICON_INSET, UI.RAIL_ICON_GAP = 8, 8
-- A page row, and the compact foot row that Guide and Settings share under a hairline.
UI.RAIL_NAV = {h = UI.RAIL_ROW, icon = T.icon.inline, inset = UI.RAIL_ICON_INSET, gap = UI.RAIL_ICON_GAP,
    pad = UI.RAIL_ICON_INSET, type = T.type.body}
UI.RAIL_FOOT = {h = 22, icon = 12, inset = 4, gap = 3, pad = 0, type = T.type.small, y = 36, rule_y = 64, guide_w = 52}
UI.RAIL_SECTIONS = {
    {key = "Me", label = "Me", field = "me_label"},
    {key = "Loot", label = "Loot", field = "loot_label"},
    {key = "Raid", label = "Raid", field = "raid_label"},
    {key = "Guild", label = "Guild", field = "guild_label"},
}

-- Single route table: drives the sidebar rail, unified header tab strip, access rules, and /qm commands.
-- page = rail row id. view = page function in MemberPages (nil for native tabs).
UI.ROUTES = {
    {page = "passport", label = "Profile", icon = "passport", group = "Me", live_only = true, tabs = {
        {key = "passport", label = "Character", view = "Passport", word = "profile"},
        {key = "coach", label = "Coach", view = "Coach", word = "coach"},
    }},
    {page = "loot", label = "Drops", icon = "loot", group = "Loot", tabs = {
        {key = "tonight", label = "Tonight"},
        {key = "catalog", label = "Catalog", view = "Catalog", word = "catalog"},
        {key = "closeout", label = "Closeout", view = "Closeout", word = "closeout", officer = true},
        {key = "records", label = "Records", records_only = true},
    }},
    {page = "standings", label = "Standings", icon = "standings", group = "Loot", tabs = {
        {key = "standings", label = "Standings"},
        {key = "simulator", label = "Simulator", view = "Simulator", word = "simulator"},
    }},
    {page = "history", label = "History", icon = "history", group = "Loot", tabs = {}},
    {page = "overview", label = "Overview", icon = "overview", group = "Raid",
        native_tabs = "overview", tabs = {
        {key = "market", label = "Market", view = "Market", word = "market"},
    }},
    {page = "strategy", label = "Strategy", icon = "strategy", group = "Raid", module = "strategy",
        native_tabs = "strategy_nights", tabs = {
        {key = "duties", label = "Duties", view = "Duties", word = "duties"},
    }},
    {page = "checks", label = "Checks", icon = "checks", group = "Raid", module = "checks",
        native_tabs = "checks", tabs = {
        {key = "summons", label = "Summons", view = "Summons", word = "summons"},
    }},
    {page = "groups", label = "Groups", icon = "groups", group = "Raid", module = "groups",
        native_tabs = "groups", tabs = {
        {key = "bench", label = "Bench", view = "Bench", word = "bench", officer = true},
    }},
    {page = "recap", label = "Recap", icon = "recap", group = "Raid", module = "recap",
        native_tabs = "recap", tabs = {
        {key = "autopsy", label = "Autopsy", view = "Autopsy", word = "autopsy"},
        {key = "survival", label = "Survival", view = "Survival", word = "survival"},
    }},
    {page = "crafts", label = "Professions", icon = "professions", group = "Guild", guild_row = true,
        native_tabs = "crafts", tabs = {
        {key = "browse", label = "Browse"},
        {key = "recipes", label = "Recipes"},
        {key = "crafters", label = "Crafters"},
        {key = "bank", label = "Bank", view = "Bank", word = "bank", aliases = {"stock"}},
    }},
    {page = "orders", label = "Orders", icon = "workorders", group = "Guild", guild_row = true,
        private_tabs = true, tabs = {}},
    {page = "calendar", label = "Events", icon = "events", group = "Guild", guild_row = true,
        native_tabs = "calendar", tabs = {
        {key = "list", label = "List"},
        {key = "month", label = "Calendar"},
        {key = "lockouts", label = "Lockouts", view = "Lockouts", word = "lockouts"},
        {key = "bounties", label = "Bounties", view = "Bounties", word = "bounties"},
    }},
    {page = "directory", label = "Directory", icon = "directory", group = "Guild", live_only = true, tabs = {
        {key = "directory", label = "Directory", view = "Directory", word = "directory"},
        {key = "news", label = "News", view = "News"},
    }},
    {page = "guide", label = "Guide", icon = "guide", group = "Foot", private_tabs = true, tabs = {}},
    {page = "settings", label = "Settings", icon = "settings", group = "Foot", private_tabs = true, tabs = {}},
}

UI.ROUTE_BY_PAGE = {}
UI.ROUTE_BY_VIEW = {}
UI.ROUTE_BY_WORD = {}
for _, route in ipairs(UI.ROUTES) do
    UI.ROUTE_BY_PAGE[route.page] = route
    for _, tab in ipairs(route.tabs or {}) do
        if tab.view then
            UI.ROUTE_BY_VIEW[tab.view] = {page = route.page, route = route, tab = tab}
        end
        if tab.word then
            UI.ROUTE_BY_WORD[tab.word] = {page = route.page, route = route, tab = tab}
        end
        for _, alias in ipairs(tab.aliases or {}) do
            UI.ROUTE_BY_WORD[alias] = {page = route.page, route = route, tab = tab}
        end
    end
end

function UI.find_route_tab(page, key_or_view)
    local route = UI.ROUTE_BY_PAGE[page]
    if not route or type(key_or_view) ~= "string" then return nil end
    local low = key_or_view:lower()
    for _, tab in ipairs(route.tabs or {}) do
        if tab.key == low or (tab.view and tab.view:lower() == low) then
            return tab
        end
    end
    return nil
end

function UI.route_has_folded(route, live, officer)
    if not live or not route then return false end
    for _, tab in ipairs(route.tabs or {}) do
        if tab.view and (not tab.officer or officer) then return true end
    end
    return false
end

function UI.first_folded_tab(route, live, officer)
    if not live or not route then return nil end
    for _, tab in ipairs(route.tabs or {}) do
        if tab.view and (not tab.officer or officer) then return tab end
    end
    return nil
end
UI.CLAIM_WIDTH = T.width.loot
UI.UPDATE_POPUP_WIDTH = 360
UI.BASE_HEIGHT = 604
UI.MIN_MAIN_HEIGHT = UI.BASE_HEIGHT
UI.DETAILS_MAX = 8
UI.COLLECT_MAX = 6
UI.RECENT_MAX = 6
UI.PROXY_MAX = 6
UI.RAIDER_VISIBLE_MAX = 5
-- The pool holds the rows for the tallest hub (860 px).
UI.RECORDS_POOL = 28
-- The most topics of one section, and the most paragraphs of one topic.
UI.GUIDE_TOPICS_MAX, UI.GUIDE_LINES_MAX = 15, 10
local QUALITY_COLORS = {
    [0] = Client.rgb(181, 181, 181), -- Poor (#b5b5b5)
    [1] = { 1.00, 1.00, 1.00 }, -- Common
    [2] = Client.rgb(95, 211, 90), -- Uncommon (#5fd35a)
    [3] = Client.rgb(120, 184, 255), -- Rare (#78b8ff)
    [4] = Client.rgb(210, 159, 255), -- Epic (#d29fff)
    [5] = Client.rgb(255, 158, 64), -- Legendary (#ff9e40)
    [6] = { 0.90, 0.80, 0.50 }, -- Artifact
    [7] = { 0.00, 0.80, 1.00 }, -- Heirloom
}

T.quality = QUALITY_COLORS
C.epic = QUALITY_COLORS[4]
LP.CODE.epic = Client.color_code(C.epic)
local function quality_rgb(q)
    local c = QUALITY_COLORS[q or 4] or QUALITY_COLORS[4]
    return c[1], c[2], c[3]
end
local function quality_hex(q)
    local c = QUALITY_COLORS[q or 1] or QUALITY_COLORS[1]
    return Client.color_code(c):sub(5)
end
UI.quality_hex = quality_hex

-- Every border and hairline of the addon. Keyed weakly by the texture itself (owned by its parent frame)
-- so live hairlines survive Lua GC and resize cleanly when window scale changes.
local borders = setmetatable({}, {__mode = "k"})
local function border_px(frame, thickness)
    local t = thickness or 1
    return math.max(t, Client.px(frame, t))
end
local function size_border(tex, meta)
    if not tex or not meta then return end
    local width = border_px(meta.frame, meta.thickness)
    Client.method(tex, meta.horizontal and "SetHeight" or "SetWidth", width)
end
function UI.refresh_borders()
    for tex, meta in pairs(borders) do size_border(tex, meta) end
end

local function make_line(parent, side, pixels, color, layer, alpha)
    local tex = Client.safe_color_texture(parent, layer or "BORDER", color[1], color[2], color[3], alpha or color[4] or 1)
    if not tex then return nil end
    if type(tex.SetSnapToPixelGrid) == "function" then Client.method(tex, "SetSnapToPixelGrid", true) end
    if type(tex.SetTexelSnappingBias) == "function" then Client.method(tex, "SetTexelSnappingBias", 0) end
    local horizontal = true
    if side == "top" then
        Client.method(tex, "SetPoint", "TOPLEFT", parent, "TOPLEFT", 0, 0)
        Client.method(tex, "SetPoint", "TOPRIGHT", parent, "TOPRIGHT", 0, 0)
    elseif side == "bottom" or side == "bot" then
        Client.method(tex, "SetPoint", "BOTTOMLEFT", parent, "BOTTOMLEFT", 0, 0)
        Client.method(tex, "SetPoint", "BOTTOMRIGHT", parent, "BOTTOMRIGHT", 0, 0)
    elseif side == "left" then
        Client.method(tex, "SetPoint", "TOPLEFT", parent, "TOPLEFT", 0, 0)
        Client.method(tex, "SetPoint", "BOTTOMLEFT", parent, "BOTTOMLEFT", 0, 0)
        horizontal = false
    elseif side == "right" then
        Client.method(tex, "SetPoint", "TOPRIGHT", parent, "TOPRIGHT", 0, 0)
        Client.method(tex, "SetPoint", "BOTTOMRIGHT", parent, "BOTTOMRIGHT", 0, 0)
        horizontal = false
    elseif side == "v" then
        horizontal = false
    end
    local meta = {frame = parent, thickness = pixels or 1, horizontal = horizontal}
    borders[tex] = meta
    size_border(tex, meta)
    return tex
end
UI.make_line = make_line

local function add_border(frame, r, g, b, a, thickness, layer)
    if frame and not Client.method(frame, "IsProtected") then
        Client.round_layout(nil, frame, false)
    end
    local edges = {}
    for side, ends in pairs({top = {"TOPLEFT", "TOPRIGHT"}, bot = {"BOTTOMLEFT", "BOTTOMRIGHT"},
        left = {"TOPLEFT", "BOTTOMLEFT"}, right = {"TOPRIGHT", "BOTTOMRIGHT"}}) do
        local edge = Client.safe_color_texture(frame, layer or "BORDER", r, g, b, a)
        if edge then
            Client.method(edge, "SetPoint", ends[1], frame, ends[1], 0, 0)
            Client.method(edge, "SetPoint", ends[2], frame, ends[2], 0, 0)
            if type(edge.SetSnapToPixelGrid) == "function" then Client.method(edge, "SetSnapToPixelGrid", true) end
            if type(edge.SetTexelSnappingBias) == "function" then Client.method(edge, "SetTexelSnappingBias", 0) end
            edges[side] = edge
            local meta = {frame = frame, thickness = thickness or 1, horizontal = (side == "top" or side == "bot")}
            borders[edge] = meta
            size_border(edge, meta)
        end
    end
    return edges
end

local function set_border_color(border, r, g, b, a)
    if not border then return end
    local alpha = a or 1
    local t, bo, l, ri = border.top, border.bot, border.left, border.right
    if (not t or (t._qm_bg_r == r and t._qm_bg_g == g and t._qm_bg_b == b and t._qm_bg_a == alpha))
        and (not bo or (bo._qm_bg_r == r and bo._qm_bg_g == g and bo._qm_bg_b == b and bo._qm_bg_a == alpha))
        and (not l or (l._qm_bg_r == r and l._qm_bg_g == g and l._qm_bg_b == b and l._qm_bg_a == alpha))
        and (not ri or (ri._qm_bg_r == r and ri._qm_bg_g == g and ri._qm_bg_b == b and ri._qm_bg_a == alpha)) then
        return
    end
    for _, edge in pairs(border) do
        if edge and type(edge.SetColorTexture) == "function" then
            if edge._qm_bg_r ~= r or edge._qm_bg_g ~= g or edge._qm_bg_b ~= b or edge._qm_bg_a ~= alpha then
                if pcall(edge.SetColorTexture, edge, r, g, b, alpha) then
                    edge._qm_bg_r, edge._qm_bg_g, edge._qm_bg_b, edge._qm_bg_a = r, g, b, alpha
                else
                    edge._qm_bg_r = nil
                end
            end
        end
    end
end

local function set_bg_color(bg, r, g, b, a)
    if bg and type(bg.SetColorTexture) == "function" then
        local alpha = a or 1
        if bg._qm_bg_r == r and bg._qm_bg_g == g and bg._qm_bg_b == b and bg._qm_bg_a == alpha then return end
        if pcall(bg.SetColorTexture, bg, r, g, b, alpha) then
            bg._qm_bg_r, bg._qm_bg_g, bg._qm_bg_b, bg._qm_bg_a = r, g, b, alpha
        else
            bg._qm_bg_r = nil
        end
    end
end

local function make_font(api, parent, preferred, justify)
    local font_name = Client.resolve_font(api, preferred)
    if not font_name then error("ui_font_unavailable", 0) end
    local fs = Client.method(parent, "CreateFontString", nil, "OVERLAY", font_name)
    if not fs then error("ui_fontstring_unavailable", 0) end
    local role = preferred == "GameFontNormalLarge" and T.type.title
        or preferred == "GameFontNormal" and T.type.section
        or preferred and preferred:find("Small") and T.type.small or T.type.body
    fs.qmNativeScript = Client.use_locale_font(api)
    Client.apply_font(fs, role)
    Client.safe_text_color(fs, unpack(preferred and preferred:find("Disable") and C.mut or C.ink))
    if justify then Client.method(fs, "SetJustifyH", justify) end
    return fs
end

function UI.label_drop(fs, boxed)
    if fs and fs.qmNativeScript then return 0 end
    return boxed and T.type.actionDrop or T.type.drop
end

local function make_button(api, parent, w, h, label_text, font_pref, on_click)
    local btn = Client.create_frame(api, "Button", nil, parent)
    if not btn then error("ui_button_unavailable", 0) end
    Client.method(btn, "SetSize", w, h)
    Client.method(btn, "EnableMouse", true)
    Client.method(btn, "RegisterForClicks", "LeftButtonUp")
    Client.method(btn, "SetPushedTextOffset", 0, -1)
    local bg = Client.safe_color_texture(btn, "BACKGROUND", unpack(C.control))
    if bg then Client.method(bg, "SetAllPoints", btn) end
    local border = add_border(btn, unpack(C.controlEdge))
    local label = make_font(api, btn, font_pref or "GameFontNormalSmall", "CENTER")
    Client.apply_font(label, T.type.action)
    Client.method(label, "SetPoint", "CENTER", btn, "CENTER", 0, UI.label_drop(label, true))
    Client.method(label, "SetText", label_text or "")
    -- Every button label is neutral. A caller that wants another color paints it after.
    Client.safe_text_color(label, unpack(C.ink))
    Client.method(btn, "SetScript", "OnClick", on_click)
    -- Under the mouse, the fill lifts and the edge brightens to mut.
    local control = {api = api, button = btn, label = label, bg = bg, border = border}
    control.glow = add_border(btn, Client.channels(C.mut, 1, 1, "HIGHLIGHT"))
    control.hover = Client.safe_color_texture(btn, "HIGHLIGHT", Client.channels(C.white, T.alpha.hover))
    if control.hover then Client.method(control.hover, "SetAllPoints", btn) end
    return control
end

-- The one next step of a page: a solid orange button with dark text. Under the mouse it turns bone, as on the website.
-- The label stands on a frame above the button, so the fill of the HIGHLIGHT layer does not cover it.
function UI.set_primary(btn)
    set_bg_color(btn.bg, unpack(C.brand))
    set_border_color(btn.border, unpack(C.brand))
    Client.apply_font(btn.label, T.type.action)
    Client.safe_text_color(btn.label, unpack(C.dark))
    if not btn.above then
        btn.above = Client.create_frame(btn.api, "Frame", nil, btn.button)
        Client.method(btn.above, "SetAllPoints", btn.button)
        Client.method(btn.label, "SetParent", btn.above)
    end
    btn.primary = true
    set_bg_color(btn.hover, unpack(C.ink))
    set_border_color(btn.glow, unpack(C.ink))
end

-- Need, Offspec and Pass: three separate equal-width buttons with a 4u gap, wide enough for checkmark + label + middot count at 1.07x TTF width.
T.width.choice = 88
T.gap.choice = T.gap.tight
T.width.choices = T.width.choice * 3 + T.gap.choice * 2

-- Hover: a light fill in the HIGHLIGHT layer. The game shows it only while the mouse is over an enabled button.
local function add_hover(control, alpha)
    if control.hover then set_bg_color(control.hover, Client.channels(C.white, alpha or T.alpha.hover)) end
    return control
end

-- A thin line under the word while the mouse is over the button, as under the links of the website.
function UI.hover_line(b, color)
    local line = make_line(b.button, "h", 1, color, "HIGHLIGHT")
    if not line then return nil end
    Client.method(line, "SetPoint", "TOPLEFT", b.label, "BOTTOMLEFT", 0, -1)
    Client.method(line, "SetPoint", "TOPRIGHT", b.label, "BOTTOMRIGHT", 0, -1)
    return line
end

-- A text button: no box and no line at rest. The label is quiet at rest and bright under the mouse.
local function make_flat_button(api, parent, w, h, text, on_click, justify)
    local b = add_hover(make_button(api, parent, w, h, text, "GameFontHighlight", on_click), 0)
    set_border_color(b.glow, Client.channels(C.black, 0))
    Client.apply_font(b.label, T.type.body)
    set_bg_color(b.bg, Client.channels(C.black, 0))
    set_border_color(b.border, Client.channels(C.black, 0))
    Client.safe_text_color(b.label, unpack(C.mut))
    local pt = justify or "CENTER"
    Client.method(b.label, "ClearAllPoints")
    Client.method(b.label, "SetPoint", pt, b.button, pt, 0, UI.label_drop(b.label))
    if type(text) == "string" and text ~= "" then
        b.hover_line = UI.hover_line(b, C.brand)
    end
    Client.method(b.button, "SetScript", "OnEnter", function() Client.safe_text_color(b.label, unpack(C.ink)) end)
    Client.method(b.button, "SetScript", "OnLeave", function() Client.safe_text_color(b.label, unpack(b.rest or C.mut)) end)
    return b
end

-- Soft drop shadow outside a frame (size 24 for E0 windows, 12 for E3 menus/tooltips).
UI.MEDIA = "Interface\\AddOns\\TigerQuartermaster\\Media\\"
local function add_shadow(frame, size)
    for col = 0, 2 do
        for row = 0, 2 do
            local edge = (col ~= 1 or row ~= 1) and Client.safe_icon_texture(frame, "BACKGROUND") or nil
            if edge then
                Client.method(edge, "SetTexture", UI.MEDIA .. "shadow")
                local cut = {0, 3 / 8, 5 / 8, 1}
                Client.method(edge, "SetTexCoord", cut[col + 1], cut[col + 2], cut[row + 1], cut[row + 2])
                Client.method(edge, "SetPoint", "TOPLEFT", frame, (row == 2 and "BOTTOM" or "TOP") .. (col == 2 and "RIGHT" or "LEFT"),
                    col == 0 and -size or 0, row == 0 and size or 0)
                Client.method(edge, "SetPoint", "BOTTOMRIGHT", frame, (row == 0 and "TOP" or "BOTTOM") .. (col == 0 and "LEFT" or "RIGHT"),
                    col == 2 and size or 0, row == 2 and -size or 0)
            end
        end
    end
end

-- E0 window surface: base fill, 1px black outer stroke, 1px inner top bevel, 24u outside shadow, optional 3% stone grain.
function UI.make_surface(frame, opts)
    opts = opts or {}
    Client.round_layout(nil, frame, opts.protected)
    local bg = Client.safe_color_texture(frame, "BACKGROUND", unpack(C.base))
    if bg then Client.method(bg, "SetAllPoints", frame) end
    if opts.grain then
        local grain = Client.safe_icon_texture(frame, "BACKGROUND")
        if grain then
            Client.method(grain, "SetTexture", UI.MEDIA .. "grain", "REPEAT", "REPEAT")
            Client.method(grain, "SetHorizTile", true)
            Client.method(grain, "SetVertTile", true)
            Client.method(grain, "SetAllPoints", frame)
            Client.method(grain, "SetAlpha", T.alpha.grain)
            frame.qmGrain = grain
        end
    end
    if not opts.no_shadow then add_shadow(frame, opts.shadow or 24) end
    local bevel = make_line(frame, "h", 1, C.bevel, "ARTWORK")
    if bevel then
        local px = border_px(frame, 1)
        Client.method(bevel, "SetPoint", "TOPLEFT", frame, "TOPLEFT", px, -px)
        Client.method(bevel, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -px, -px)
        frame.qmBevel = bevel
    end
    local border = add_border(frame, unpack(C.stroke))
    frame.qmBorder = border
    return bg, border
end

-- E1 panel surface: panel fill, 1px black stroke, 60% top bevel, no shadow.
function UI.make_panel_surface(frame, alpha)
    Client.round_layout(nil, frame, false)
    local a = alpha or 1
    local bg = Client.safe_color_texture(frame, "BACKGROUND", Client.channels(C.panel, a))
    if bg then Client.method(bg, "SetAllPoints", frame) end
    local bevel = make_line(frame, "h", 1, C.bevel, "ARTWORK", T.alpha.bevel * a)
    if bevel then
        local px = border_px(frame, 1)
        Client.method(bevel, "SetPoint", "TOPLEFT", frame, "TOPLEFT", px, -px)
        Client.method(bevel, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -px, -px)
        frame.qmBevel = bevel
    end
    local border = add_border(frame, Client.channels(C.stroke, a))
    frame._qmE1 = true
    frame.qmSurface = {bg = bg, border = border, bevel = bevel}
    return bg, border, bevel
end

-- Shared passive HUD opacity, font, and outline helpers.
UI.HUD_BG_DEFAULT = Store.HUD_BG_DEFAULT or 75
UI.HUD_OUTLINE_BELOW = 75
UI.HUD_MOVE_MIN_ALPHA = 0.65
UI.HUD_BAR_TRACK_MIN_ALPHA = 0.25
UI.HUD_WINDOWS = Store.HUD_WINDOWS or {"strategy", "cooldowns", "timers", "totems", "lead_bar"}

function UI.clamp_bg(value)
    local n = tonumber(value)
    if not n or n ~= n then return 0 end
    return math.max(0, math.min(100, math.floor(n / 5 + 0.5) * 5))
end

function UI.hud_bg_alpha(percent)
    local p = math.max(0, math.min(100, tonumber(percent) or 0)) / 100
    if p <= 0 then return 0 end
    if p >= 1 then return 1 end
    return 0.97 * (p ^ 0.6)
end
UI.strategy_bg_alpha = UI.hud_bg_alpha

function UI.effective_hud_bg(ui, key)
    local overrides = type(ui) == "table" and type(ui.window_bg) == "table" and ui.window_bg or nil
    if key and overrides and type(overrides[key]) == "number" then
        return UI.clamp_bg(overrides[key])
    end
    local global_bg = type(ui) == "table" and type(ui.hud_bg) == "number" and ui.hud_bg or UI.HUD_BG_DEFAULT
    return UI.clamp_bg(global_bg)
end

function UI.has_hud_bg_overrides(ui)
    local overrides = type(ui) == "table" and type(ui.window_bg) == "table" and ui.window_bg or nil
    if not overrides then return false end
    for _, key in ipairs(UI.HUD_WINDOWS) do
        if type(overrides[key]) == "number" then return true end
    end
    return false
end

function UI.hud_outline_active(ui, percent)
    local mode = type(ui) == "table" and ui.hud_outline or "auto"
    if mode == "always" then return true end
    if mode == "none" then return false end
    return (tonumber(percent) or UI.HUD_BG_DEFAULT) < UI.HUD_OUTLINE_BELOW
end

function UI.effective_hud_font(api, ui, window_override)
    if type(window_override) == "string" and window_override ~= "" then
        return window_override
    end
    if type(ui) == "table" and type(ui.font_face) == "string" and ui.font_face ~= "" then
        return ui.font_face
    end
    return UI.default_strategy_face(api)
end

-- Background-only opacity for passive HUD frames; unlocked frames enforce a 0.65 stone floor + brand border.
function UI.set_surface_alpha(surface, percent, unlocked)
    if type(surface) ~= "table" then return 0, 0 end
    local s = surface.qmSurface or surface
    local raw_a = UI.hud_bg_alpha(percent)
    local a = unlocked and math.max(raw_a, UI.HUD_MOVE_MIN_ALPHA) or raw_a
    if s.bg then
        set_bg_color(s.bg, Client.channels(C.panel, a))
        Client.method(s.bg, a > 0 and "Show" or "Hide")
    end
    if s.border then
        if unlocked then
            set_border_color(s.border, Client.channels(C.brand, 0.90))
        else
            set_border_color(s.border, Client.channels(C.stroke, a))
        end
    end
    if s.bevel then
        if unlocked then
            set_bg_color(s.bevel, Client.channels(C.brand, 0.60))
        else
            set_bg_color(s.bevel, Client.channels(C.bevel, T.alpha.bevel * a))
        end
    end
    if s.rule then
        Client.method(s.rule, "SetVertexColor", Client.channels(C.track, a))
    end
    return a, raw_a
end

-- Carved Stone pure mouse-track drag slider (zero idle OnUpdate, zero WoW Slider dependency).
function UI.make_slider(api, parent, opts)
    opts = opts or {}
    local width = opts.width or 262
    local min_v = opts.min or 0
    local max_v = opts.max or 100
    local step = opts.step or 5
    local eff_min, eff_max = min_v, max_v
    local well_w = 52
    local has_tag = opts.default_tag ~= nil
    local tag_w = has_tag and 48 or 0
    local track_w = math.max(40, width - 44)
    local current = opts.value ~= nil and opts.value or min_v
    local inherited = opts.inherited == true
    local enabled = true
    local dragging, hovered = false, false

    local row = Client.create_frame(api, "Frame", nil, parent)
    Client.method(row, "SetSize", width, 38)
    if opts.x or opts.y then
        Client.method(row, "SetPoint", "TOPLEFT", parent, "TOPLEFT", opts.x or 8, -(opts.y or 0))
    end
    local base_level = opts.level or ((Client.method(parent, "GetFrameLevel") or 1) + 2)
    Client.method(row, "SetFrameLevel", base_level)

    local label = make_font(api, row, "GameFontHighlight", "LEFT")
    Client.apply_font(label, T.type.body)
    Client.method(label, "SetPoint", "TOPLEFT", row, "TOPLEFT", 0, -1)
    Client.method(label, "SetWidth", math.max(40, width - well_w - (has_tag and (tag_w + 8) or 4)))
    Client.method(label, "SetWordWrap", false)
    Client.method(label, "SetText", opts.label or "")
    Client.safe_text_color(label, unpack(C.ink))

    local tag
    if has_tag then
        local tag_btn = Client.create_frame(api, "Button", nil, row)
        Client.method(tag_btn, "SetSize", tag_w, 18)
        Client.method(tag_btn, "SetPoint", "TOPRIGHT", row, "TOPRIGHT", -(well_w + 4), 0)
        Client.method(tag_btn, "SetFrameLevel", base_level + 1)
        Client.method(tag_btn, "RegisterForClicks", "LeftButtonUp")
        local tag_label = make_font(api, tag_btn, "GameFontDisableSmall", "RIGHT")
        Client.apply_font(tag_label, T.type.small)
        Client.method(tag_label, "SetPoint", "RIGHT", tag_btn, "RIGHT", -2, UI.label_drop(tag_label, true))
        Client.method(tag_label, "SetWidth", tag_w - 2)
        Client.method(tag_label, "SetWordWrap", false)
        tag = {button = tag_btn, label = tag_label}
        Client.method(tag_btn, "SetScript", "OnEnter", function()
            if enabled and not inherited then Client.safe_text_color(tag_label, unpack(C.ink)) end
        end)
        Client.method(tag_btn, "SetScript", "OnLeave", function()
            if not inherited then Client.safe_text_color(tag_label, unpack(C.brandHover)) end
        end)
        Client.method(tag_btn, "SetScript", "OnClick", function()
            if enabled and not inherited and opts.on_reset then opts.on_reset() end
        end)
    end

    local well = Client.create_frame(api, "Button", nil, row)
    Client.method(well, "SetSize", well_w, 18)
    Client.method(well, "SetPoint", "TOPRIGHT", row, "TOPRIGHT", 0, 0)
    Client.method(well, "SetFrameLevel", base_level + 1)
    Client.method(well, "EnableMouse", true)
    Client.method(well, "RegisterForClicks", "LeftButtonUp", "RightButtonUp")
    local well_bg = Client.safe_color_texture(well, "BACKGROUND", Client.channels(C.dark, 0.98))
    if well_bg then Client.method(well_bg, "SetAllPoints", well) end
    local well_border = add_border(well, unpack(C.edge))
    local readout = make_font(api, well, "GameFontHighlightSmall", "CENTER")
    Client.apply_font(readout, T.type.action)
    Client.method(readout, "SetPoint", "CENTER", well, "CENTER", 0, UI.label_drop(readout, true))
    Client.method(readout, "SetWidth", well_w - 2)
    Client.method(readout, "SetWordWrap", false)

    local edit = Client.create_search_box(api, well)
    if edit then
        Client.method(edit, "SetAllPoints", well)
        Client.method(edit, "SetFrameLevel", base_level + 3)
        Client.method(edit, "SetMaxBytes", 12)
        Client.method(edit, "SetTextInsets", 4, 4, 0, 0)
        Client.method(edit, "SetJustifyH", "CENTER")
        local edit_bg = Client.safe_color_texture(edit, "BACKGROUND", unpack(C.dark))
        if edit_bg then Client.method(edit_bg, "SetAllPoints", edit) end
        add_border(edit, unpack(C.brandHover))
        Client.method(edit, "Hide")
    end

    local minus = make_button(api, row, 18, 16, "-", "GameFontHighlightSmall", function() end)
    Client.method(minus.button, "SetFrameLevel", base_level + 1)
    Client.method(minus.button, "SetPoint", "TOPLEFT", row, "TOPLEFT", 0, -20)
    Client.apply_font(minus.label, T.type.small)
    Client.method(minus.label, "ClearAllPoints")
    Client.method(minus.label, "SetPoint", "CENTER", minus.button, "CENTER", 0, UI.label_drop(minus.label, true))

    local plus = make_button(api, row, 18, 16, "+", "GameFontHighlightSmall", function() end)
    Client.method(plus.button, "SetFrameLevel", base_level + 1)
    Client.method(plus.button, "SetPoint", "TOPRIGHT", row, "TOPRIGHT", 0, -20)
    Client.apply_font(plus.label, T.type.small)
    Client.method(plus.label, "ClearAllPoints")
    Client.method(plus.label, "SetPoint", "CENTER", plus.button, "CENTER", 0, UI.label_drop(plus.label, true))

    local hit = Client.create_frame(api, "Frame", nil, row)
    Client.method(hit, "SetSize", track_w, 16)
    Client.method(hit, "SetPoint", "TOPLEFT", row, "TOPLEFT", 22, -20)
    Client.method(hit, "SetFrameLevel", base_level + 1)
    Client.method(hit, "EnableMouse", true)
    Client.method(hit, "EnableMouseWheel", true)

    local trench = Client.create_frame(api, "Frame", nil, hit)
    Client.method(trench, "SetSize", track_w, 6)
    Client.method(trench, "SetPoint", "CENTER", hit, "CENTER", 0, 0)
    local trench_bg = Client.safe_color_texture(trench, "BACKGROUND", Client.channels(C.dark, 0.98))
    if trench_bg then Client.method(trench_bg, "SetAllPoints", trench) end
    local trench_border = add_border(trench, unpack(C.edge))
    local fill = Client.safe_color_texture(trench, "ARTWORK", unpack(C.brand))
    if fill then
        Client.method(fill, "SetPoint", "TOPLEFT", trench, "TOPLEFT", 1, -1)
        Client.method(fill, "SetPoint", "BOTTOMLEFT", trench, "BOTTOMLEFT", 1, 1)
        Client.method(fill, "SetWidth", 1)
    end

    local thumb = Client.create_frame(api, "Frame", nil, hit)
    Client.method(thumb, "SetSize", 10, 14)
    Client.method(thumb, "SetFrameLevel", base_level + 3)
    local thumb_bg = Client.safe_color_texture(thumb, "BACKGROUND", unpack(C.ink))
    if thumb_bg then Client.method(thumb_bg, "SetAllPoints", thumb) end
    local thumb_border = add_border(thumb, unpack(C.stroke))

    local function snap_value(raw)
        local lo, hi = math.max(min_v, eff_min), math.min(max_v, eff_max)
        if hi < lo then hi = lo end
        local snapped = min_v + math.floor(((raw - min_v) / step) + 0.5) * step
        return math.max(lo, math.min(hi, snapped))
    end

    local function format_value(v)
        if type(opts.format) == "function" then return opts.format(v) end
        return string.format(opts.fmt or "%d%%", v)
    end

    local unit = (opts.fmt or "%d%%"):gsub("^%%[^a-zA-Z%%]*[a-zA-Z]", ""):gsub("%%%%", "%%"):match("^%s*(.-)%s*$"):lower()
    local function parse_input(raw)
        if type(raw) ~= "string" then return nil end
        local s = raw:match("^%s*(.-)%s*$")
        if s == "" then return nil end
        if unit ~= "" and #s >= #unit and s:sub(-#unit):lower() == unit then
            s = s:sub(1, -#unit - 1):match("^(.-)%s*$")
        end
        if not (s:match("^%-?%d+$") or s:match("^%-?%d+%.%d+$")) then return nil end
        return tonumber(s)
    end

    local function paint()
        local active = hovered or dragging
        local span = max_v - min_v
        local ratio = span > 0 and math.max(0, math.min(1, (current - min_v) / span)) or 0
        local thumb_x = 5 + math.floor(ratio * (track_w - 10) + 0.5)
        local fill_w = math.max(0, thumb_x - 1)
        set_border_color(trench_border, unpack(active and C.brandHover or C.edge))
        if fill then
            local fc = active and C.brandHover or C.brand
            set_bg_color(fill, Client.channels(fc, inherited and 0.55 or 1))
            if ratio <= 0 or fill_w < 1 then
                Client.method(fill, "Hide")
            else
                Client.method(fill, "SetWidth", fill_w)
                Client.method(fill, "Show")
            end
        end
        set_bg_color(thumb_bg, unpack(active and C.white or C.ink))
        Client.method(thumb, "ClearAllPoints")
        Client.method(thumb, "SetPoint", "CENTER", trench, "LEFT", thumb_x, 0)
        Client.method(readout, "SetText", format_value(current))
        Client.safe_text_color(readout, unpack(inherited and C.dim or C.ink))
        if tag then
            Client.method(tag.label, "SetText", inherited and opts.default_tag or "Reset")
            Client.safe_text_color(tag.label, unpack(inherited and C.mut or C.brandHover))
            Client.method(tag.button, (enabled and not inherited) and "Enable" or "Disable")
        end
        Client.method(minus.button, (enabled and current > eff_min) and "Enable" or "Disable")
        Client.method(plus.button, (enabled and current < eff_max) and "Enable" or "Disable")
    end

    local drag_left, drag_w
    local function stop_drag()
        drag_left, drag_w = nil, nil
        if dragging then
            dragging = false
            Client.method(hit, "SetScript", "OnUpdate", nil)
            paint()
        end
    end

    local function capture_drag_bounds()
        local left = Client.method(trench, "GetLeft") or Client.method(hit, "GetLeft")
        local w = Client.method(trench, "GetWidth") or track_w
        local scale = Client.method(hit, "GetEffectiveScale") or Client.method(trench, "GetEffectiveScale")
        if type(scale) ~= "number" or scale <= 0 then scale = 1 end
        if type(left) == "number" and type(w) == "number" and w > 0 then
            drag_left, drag_w = left * scale, w * scale
        else
            drag_left, drag_w = nil, nil
        end
    end

    local function commit(v, force)
        if not enabled then return end
        local snapped = snap_value(v)
        if snapped ~= current or (force and inherited) then
            local prev_value, prev_inherited = current, inherited
            current = snapped
            inherited = false
            paint()
            if opts.on_change and opts.on_change(snapped) == false then
                current, inherited = prev_value, prev_inherited
                stop_drag()
                paint()
            end
        end
    end

    local function value_from_cursor()
        if drag_left and drag_w and drag_w > 0 then
            local raw_x = Client.cursor_position(api)
            if type(raw_x) ~= "number" then return nil end
            local ratio = math.max(0, math.min(1, (raw_x - drag_left) / drag_w))
            return snap_value(min_v + ratio * (max_v - min_v))
        end
        local cx = Client.cursor_position(api, hit)
        local left = Client.method(trench, "GetLeft") or Client.method(hit, "GetLeft")
        local w = Client.method(trench, "GetWidth") or track_w
        if type(cx) ~= "number" or type(left) ~= "number" or type(w) ~= "number" or w <= 0 then return nil end
        local ratio = math.max(0, math.min(1, (cx - left) / w))
        return snap_value(min_v + ratio * (max_v - min_v))
    end

    local function on_drag_update()
        if not dragging or not enabled then
            drag_left, drag_w = nil, nil
            dragging = false
            Client.method(hit, "SetScript", "OnUpdate", nil)
            return
        end
        local v = value_from_cursor()
        if v ~= nil then commit(v, true) end
    end

    local function close_edit()
        if edit and Client.method(edit, "IsShown") then
            Client.method(edit, "Hide")
            Client.method(edit, "ClearFocus")
        end
    end

    Client.method(minus.button, "SetScript", "OnClick", function() commit(current - step, true) end)
    Client.method(plus.button, "SetScript", "OnClick", function() commit(current + step, true) end)

    Client.method(hit, "SetScript", "OnEnter", function(self)
        hovered = true
        paint()
        if opts.tooltip then Client.strategy_tooltip(api, self, opts.tooltip[1], opts.tooltip[2]) end
    end)
    Client.method(hit, "SetScript", "OnLeave", function()
        hovered = false
        paint()
        if opts.tooltip then Client.hide_item_tooltip(api) end
    end)
    Client.method(hit, "SetScript", "OnMouseDown", function(_, button)
        if not enabled then return end
        if button == "LeftButton" then
            close_edit()
            dragging = true
            capture_drag_bounds()
            local v = value_from_cursor()
            if v ~= nil then commit(v, true) end
            paint()
            if dragging then Client.method(hit, "SetScript", "OnUpdate", on_drag_update) end
        end
    end)
    Client.method(hit, "SetScript", "OnMouseUp", function(_, button)
        if button == "LeftButton" then
            stop_drag()
        elseif button == "RightButton" then
            stop_drag()
            if enabled and opts.on_reset then opts.on_reset() end
        end
    end)
    Client.method(hit, "SetScript", "OnHide", function()
        stop_drag()
        close_edit()
    end)
    Client.method(hit, "SetScript", "OnMouseWheel", function(_, delta)
        if not enabled then return end
        commit(current + (delta > 0 and step or -step), true)
    end)

    Client.method(well, "SetScript", "OnEnter", function(self)
        if enabled then set_border_color(well_border, unpack(C.brandHover)) end
        if opts.well_tip then Client.strategy_tooltip(api, self, opts.well_tip[1], opts.well_tip[2]) end
    end)
    Client.method(well, "SetScript", "OnLeave", function()
        set_border_color(well_border, unpack(C.edge))
        if opts.well_tip then Client.hide_item_tooltip(api) end
    end)
    Client.method(well, "SetScript", "OnClick", function(_, button)
        if not enabled then return end
        if button == "RightButton" then
            close_edit()
            if opts.on_reset then opts.on_reset() end
        elseif edit then
            Client.method(edit, "SetText", tostring(current))
            Client.method(edit, "Show")
            Client.method(edit, "SetFocus")
            Client.method(edit, "HighlightText")
        end
    end)

    if edit then
        Client.method(edit, "SetScript", "OnEnterPressed", function(self)
            local raw = Client.method(self, "GetText") or ""
            local parsed = parse_input(raw)
            Client.method(self, "Hide")
            Client.method(self, "ClearFocus")
            if parsed ~= nil then
                commit(parsed, true)
            else
                Client.method(self, "SetText", tostring(current))
                paint()
            end
        end)
        Client.method(edit, "SetScript", "OnEscapePressed", function(self)
            Client.method(self, "Hide")
            Client.method(self, "ClearFocus")
        end)
        Client.method(edit, "SetScript", "OnEditFocusLost", function(self)
            Client.method(self, "Hide")
        end)
    end

    local slider = {
        frame = row, label = label, tag = tag, well = well, readout = readout, edit = edit,
        minus = minus, plus = plus, hit = hit, trench = trench, fill = fill, thumb = thumb,
        trench_border = trench_border, thumb_border = thumb_border, well_border = well_border,
    }
    function slider:set_value(value, is_inherited, new_min, new_max)
        if type(new_min) == "number" then eff_min = math.max(min_v, new_min) end
        if type(new_max) == "number" then eff_max = math.min(max_v, new_max) end
        current = snap_value(tonumber(value) or min_v)
        inherited = is_inherited == true
        paint()
    end
    function slider:set_enabled(on)
        enabled = on ~= false
        if not enabled then stop_drag(); close_edit() end
        Client.method(well, enabled and "Enable" or "Disable")
        Client.method(row, "SetAlpha", enabled and 1 or 0.45)
        paint()
    end
    function slider:get_value() return current end

    paint()
    return slider
end

-- E3 lifted menu/tooltip surface: lift fill, 1px controlEdge border, 12u outside shadow.
function UI.make_lift_surface(frame)
    Client.round_layout(nil, frame, false)
    local bg = Client.safe_color_texture(frame, "BACKGROUND", unpack(C.lift))
    if bg then Client.method(bg, "SetAllPoints", frame) end
    add_shadow(frame, 12)
    return bg, add_border(frame, unpack(C.controlEdge))
end

-- Shared StatusBar object for Cooldowns, Timers, and progress bars: bar.tga fill, panel track, 1px stroke, 1px ink 50% leading edge.
function UI.make_bar(api, parent, w, h, opts)
    opts = opts or {}
    local frame = Client.create_frame(api, "StatusBar", nil, parent) or Client.create_frame(api, "Frame", nil, parent)
    if not frame then return nil end
    Client.method(frame, "SetSize", math.max(1, w), math.max(1, h))
    local track = Client.safe_color_texture(frame, "BACKGROUND", unpack(opts.track or C.panel))
    if track then Client.method(track, "SetAllPoints", frame) end
    local border = add_border(frame, unpack(C.stroke))
    local has_sb = type(frame.SetStatusBarTexture) == "function"
    local fill
    if has_sb then
        Client.method(frame, "SetStatusBarTexture", UI.MEDIA .. "bar")
        Client.method(frame, "SetMinMaxValues", 0, 1)
        Client.method(frame, "SetValue", 0)
        fill = Client.method(frame, "GetStatusBarTexture")
    end
    if not fill then
        has_sb = false
        fill = Client.safe_icon_texture(frame, "BORDER")
        if fill then
            Client.method(fill, "SetTexture", UI.MEDIA .. "bar")
            Client.method(fill, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 1, -1)
            Client.method(fill, "SetPoint", "BOTTOMLEFT", frame, "BOTTOMLEFT", 1, 1)
            Client.method(fill, "SetWidth", 1)
        end
    end
    local lead = not opts.no_lead and make_line(frame, "v", 1, C.ink, "ARTWORK", 0.50) or nil
    if lead then
        if type(lead.SetDrawLayer) == "function" then Client.method(lead, "SetDrawLayer", "ARTWORK", 2) end
        Client.method(lead, "SetPoint", "TOP", frame, "TOP", 0, -1)
        Client.method(lead, "SetPoint", "BOTTOM", frame, "BOTTOM", 0, 1)
        Client.method(lead, "Hide")
    end
    local bar = {frame = frame, track = track, border = border, fill = fill, lead = lead, width = w, height = h, ratio = 0, has_sb = has_sb, fill_shown = true}
    function bar:set_size(nw, nh)
        self.width, self.height = math.max(1, nw), math.max(1, nh or self.height)
        Client.method(self.frame, "SetSize", self.width, self.height)
        self:set_ratio(self.ratio)
    end
    function bar:set_color(r, g, b, a)
        if self.has_sb then
            Client.method(self.frame, "SetStatusBarColor", r, g, b, a or 1)
        elseif self.fill then
            Client.method(self.fill, "SetVertexColor", r, g, b, a or 1)
        end
    end
    function bar:set_fill_shown(on)
        self.fill_shown = on and true or false
        if self.fill then Client.method(self.fill, self.fill_shown and "Show" or "Hide") end
        if self.lead then Client.method(self.lead, (self.fill_shown and self.ratio > 0.01 and self.ratio < 0.995) and "Show" or "Hide") end
    end
    function bar:set_ratio(ratio)
        ratio = math.max(0, math.min(1, tonumber(ratio) or 0))
        self.ratio = ratio
        if self.has_sb then
            Client.method(self.frame, "SetValue", ratio)
        elseif self.fill then
            local inner = math.max(1, self.width - 2)
            Client.method(self.fill, "SetWidth", ratio > 0 and math.max(0.5, inner * ratio) or 0.1)
        end
        if self.lead then
            local show_lead = self.fill_shown and ratio > 0.01 and ratio < 0.995
            Client.method(self.lead, show_lead and "Show" or "Hide")
            if show_lead then
                Client.method(self.lead, "ClearAllPoints")
                local x = math.floor(self.width * ratio + 0.5)
                Client.method(self.lead, "SetPoint", "TOP", self.frame, "TOPLEFT", x, -1)
                Client.method(self.lead, "SetPoint", "BOTTOM", self.frame, "BOTTOMLEFT", x, 1)
            end
        end
    end
    function bar:set_track_alpha(alpha)
        local a = math.max(UI.HUD_BAR_TRACK_MIN_ALPHA, math.min(1, tonumber(alpha) or 1))
        if self._track_a == a then return end
        self._track_a = a
        if self.track then set_bg_color(self.track, Client.channels(opts.track or C.panel, a)) end
        if self.border then set_border_color(self.border, Client.channels(C.stroke, a)) end
    end
    return bar
end

-- One 24-unit hero figure with an 11-unit muted label on the same baseline.
function UI.make_hero_figure(api, parent, label_text)
    local box = Client.create_frame(api, "Frame", nil, parent)
    Client.method(box, "SetSize", 180, 28)
    local value = make_font(api, box, "GameFontNormalLarge", "LEFT")
    Client.apply_font(value, T.type.figure)
    Client.method(value, "SetPoint", "BOTTOMLEFT", box, "BOTTOMLEFT", 0, 0)
    Client.safe_text_color(value, unpack(C.ink))
    local label = make_font(api, box, "GameFontDisableSmall", "LEFT")
    Client.apply_font(label, T.type.small)
    Client.method(label, "SetPoint", "BOTTOMLEFT", value, "BOTTOMRIGHT", 8, 3)
    Client.safe_text_color(label, unpack(C.mut))
    Client.method(label, "SetText", label_text or "")
    return {frame = box, value = value, label = label}
end

local set_check
-- A check box: a small box that shows a check mark when it is on, and a short label at its right.
local CHECK_PATH = UI.MEDIA .. "ready"
local function make_check(api, parent, label_text, on_click, height)
    local btn = Client.create_frame(api, "Button", nil, parent)
    if not btn then error("ui_button_unavailable", 0) end
    Client.method(btn, "SetSize", 130, height or UI.PAGE.ACTION_H)
    Client.method(btn, "EnableMouse", true)
    Client.method(btn, "RegisterForClicks", "LeftButtonUp")
    local box = Client.create_frame(api, "Frame", nil, btn)
    Client.method(box, "SetSize", 16, 16)
    Client.method(box, "SetPoint", "LEFT", btn, "LEFT", 0, 0)
    local bg = Client.safe_color_texture(box, "BACKGROUND", unpack(C.control))
    if bg then Client.method(bg, "SetAllPoints", box) end
    -- Check box border uses mut for >= 3:1 contrast against control.
    local border = add_border(box, unpack(C.mut))
    local mark = Client.safe_icon_texture(box, "OVERLAY")
    if mark then
        Client.method(mark, "SetTexture", CHECK_PATH)
        Client.method(mark, "SetSize", 12, 12)
        Client.method(mark, "SetVertexColor", unpack(C.brand))
        Client.method(mark, "SetPoint", "CENTER", box, "CENTER", 0, 0)
        Client.method(mark, "Hide")
    end
    local label = make_font(api, btn, "GameFontHighlightSmall", "LEFT")
    Client.method(label, "SetPoint", "LEFT", box, "RIGHT", 6, UI.label_drop(label))
    Client.method(label, "SetText", label_text or "")
    Client.method(btn, "SetScript", "OnClick", on_click)
    local check = { button = btn, label = label, bg = bg, border = border, mark = mark }
    -- Hover: the box border gets bright, so the box reads as a control.
    Client.method(btn, "SetScript", "OnEnter", function()
        if Client.method(btn, "IsEnabled") ~= false then set_border_color(check.border, unpack(C.ink)) end
    end)
    Client.method(btn, "SetScript", "OnLeave", function() set_check(check, check.on) end)
    return check
end

function set_check(check, on)
    check.on = on
    if check.mark then Client.method(check.mark, on and "Show" or "Hide") end
    if on then set_border_color(check.border, unpack(C.brand)) else set_border_color(check.border, unpack(C.mut)) end
end


-- The sign of a close control: the packaged pure-white Lucide x icon (Media\close.tga), centered inside the button.
-- Falls back to the multiplication sign only if icon textures are unavailable.
local CLOSE_REST = C.mut
local CLOSE_HOVER = C.ink
local CLOSE_SIGN = "\195\151"
local CLOSE_ICON_PATH = UI.MEDIA .. "close"
local function draw_close_glyph(api, frame, size)
    local glyph = {}
    local icon_size = (size or 20) >= 24 and 12 or 10
    local icon = Client.safe_icon_texture(frame, "OVERLAY")
    if icon then
        Client.method(icon, "SetTexture", CLOSE_ICON_PATH)
        Client.method(icon, "SetSize", icon_size, icon_size)
        Client.method(icon, "SetPoint", "CENTER", frame, "CENTER", 0, 0)
        glyph.icon = icon
    else
        glyph.text = make_font(api, frame, "GameFontNormalSmall", "CENTER")
        Client.method(glyph.text, "SetPoint", "CENTER", frame, "CENTER", 0, 0)
        Client.method(glyph.text, "SetText", CLOSE_SIGN)
    end
    function glyph:set_color(c)
        if self.icon then Client.method(self.icon, "SetVertexColor", c[1], c[2], c[3], 1) end
        if self.text then Client.safe_text_color(self.text, c[1], c[2], c[3], 1) end
    end
    glyph:set_color(CLOSE_REST)
    return glyph
end

-- A close control: Carved Stone framed square box by default (or borderless when opts.flat is true),
-- showing the packaged x icon in muted stone at rest and bright ink on hover. tooltip is a title, or {title, line}.
local function make_close_button(api, parent, size, on_click, tooltip, opts)
    local btn = Client.create_frame(api, "Button", nil, parent)
    if not btn then error("ui_button_unavailable", 0) end
    Client.method(btn, "SetSize", size, size)
    Client.method(btn, "EnableMouse", true)
    Client.method(btn, "RegisterForClicks", "LeftButtonUp")
    local flat = opts and opts.flat == true
    local bg, border
    if not flat then
        bg = Client.safe_color_texture(btn, "BACKGROUND", unpack(C.control))
        if bg then Client.method(bg, "SetAllPoints", btn) end
        border = add_border(btn, unpack(C.controlEdge))
    end
    local hover = Client.safe_color_texture(btn, flat and "BACKGROUND" or "ARTWORK", Client.channels(C.white, 0))
    if hover then Client.method(hover, "SetAllPoints", btn) end
    local glyph = draw_close_glyph(api, btn, size)
    local title, line = "Close", nil
    if type(tooltip) == "table" then title, line = tooltip[1], tooltip[2] elseif tooltip then title = tooltip end
    Client.method(btn, "SetScript", "OnClick", on_click)
    Client.method(btn, "SetScript", "OnEnter", function(owner)
        glyph:set_color(CLOSE_HOVER)
        set_bg_color(hover, Client.channels(C.white, T.alpha.hover))
        if border then set_border_color(border, unpack(C.mut)) end
        Client.strategy_tooltip(api, owner, title, line)
    end)
    Client.method(btn, "SetScript", "OnLeave", function()
        glyph:set_color(CLOSE_REST)
        set_bg_color(hover, Client.channels(C.white, 0))
        if border then set_border_color(border, unpack(C.controlEdge)) end
        Client.hide_item_tooltip(api)
    end)
    return {button = btn, glyph = glyph, bg = bg, border = border, hover = hover}
end

-- "segment" is a tab with a line under it. "row" is an entry of a list with a soft fill. Others are a boxed button.
local function style_choice_button(btn, kind, selected)
    if btn.primary then
        btn.primary = nil
        set_bg_color(btn.hover, Client.channels(C.white, T.alpha.hover))
        set_border_color(btn.glow, Client.channels(C.mut, 1))
    end
    local tab, row = kind == "segment", kind == "row"
    if not tab and btn.hover then
        set_bg_color(btn.hover, Client.channels(C.white, selected and 0 or T.alpha.hover))
    end
    if btn.underline then Client.method(btn.underline, (tab and selected) and "Show" or "Hide") end
    if btn.hover_under then
        local hide_hover = tab and selected
        set_bg_color(btn.hover_under, Client.channels(C.mut, hide_hover and 0 or 1))
        Client.method(btn.hover_under, hide_hover and "Hide" or "Show")
    end
    if tab or row then
        set_border_color(btn.border, Client.channels(C.black, 0))
        set_border_color(btn.glow, Client.channels(C.black, 0))
        set_bg_color(btn.bg, Client.channels(C.sel, row and selected and 1 or 0))
        Client.safe_text_color(btn.label, unpack(selected and C.ink or row and C.ink or C.mut))
    else
        set_border_color(btn.border, unpack(selected and C.brand or C.controlEdge))
        set_bg_color(btn.bg, unpack(selected and C.sel or C.control))
        Client.safe_text_color(btn.label, unpack(selected and C.selInk or C.ink))
    end
    if tab or row then
        Client.apply_font(btn.label, T.type.body, selected, true)
    else
        Client.apply_font(btn.label, T.type.action, false, true)
    end
end

UI.SEGMENT_H = T.height.tab
local function make_segment_button(api, parent, w, label_text, on_click)
    local b = make_button(api, parent, w, UI.SEGMENT_H, label_text, nil, on_click)
    Client.method(b.label, "ClearAllPoints")
    Client.method(b.label, "SetPoint", "CENTER", b.button, "CENTER", 0, UI.label_drop(b.label))
    b.underline = make_line(b.button, "h", 2, C.brand, "OVERLAY")
    if b.underline then
        Client.method(b.underline, "SetPoint", "BOTTOMLEFT", b.button, "BOTTOMLEFT", T.pad.buttonX, 0)
        Client.method(b.underline, "SetPoint", "BOTTOMRIGHT", b.button, "BOTTOMRIGHT", -T.pad.buttonX, 0)
    end
    style_choice_button(b, "segment", false)
    return b
end

-- A view tab is as wide as its label, starts flush with the page and keeps a gap to the next tab.
local TAB_GAP = 20
function UI.fit_tab(b, text)
    Client.method(b.label, "SetText", text)
    local measured = Client.method(b.label, "GetUnboundedStringWidth") or Client.method(b.label, "GetStringWidth")
    if not measured or measured <= 0 then measured = #(text:gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "")) * 6 end
    Client.method(b.button, "SetSize", math.ceil(measured) + TAB_GAP, T.height.tab)
end
function UI.make_view_tab(api, parent, label, on_click)
    local b = make_segment_button(api, parent, 1, label, on_click)
    Client.method(b.label, "ClearAllPoints")
    Client.method(b.label, "SetPoint", "LEFT", b.button, "LEFT", 0, UI.label_drop(b.label))
    Client.method(b.underline, "ClearAllPoints")
    Client.method(b.underline, "SetPoint", "BOTTOMLEFT", b.button, "BOTTOMLEFT", 0, 0)
    Client.method(b.underline, "SetPoint", "BOTTOMRIGHT", b.button, "BOTTOMRIGHT", -TAB_GAP, 0)
    -- The selected face is the wider one, so the width holds when the tab is picked.
    Client.apply_font(b.label, T.type.body, true)
    UI.fit_tab(b, label)
    set_bg_color(b.hover, Client.channels(C.white, 0))
    local under = make_line(b.button, "h", 1, C.mut, "HIGHLIGHT")
    if under then
        Client.method(under, "SetPoint", "BOTTOMLEFT", b.button, "BOTTOMLEFT", 0, 0)
        Client.method(under, "SetPoint", "BOTTOMRIGHT", b.button, "BOTTOMRIGHT", -TAB_GAP, 0)
    end
    b.hover_under = under
    Client.method(b.button, "HookScript", "OnEnter", function() Client.safe_text_color(b.label, unpack(C.ink)) end)
    Client.method(b.button, "HookScript", "OnLeave", function()
        Client.safe_text_color(b.label, unpack(Client.method(b.underline, "IsShown") and C.ink or C.mut))
    end)
    return b
end

function UI.make_filter_segment(api, parent, width, label, on_click)
    local b = make_button(api, parent, math.max(48, width or 48), T.height.control, label, nil, on_click)
    add_hover(b)
    style_choice_button(b, "tab", false)
    return b
end

function UI.style_filter_segment(b, selected)
    style_choice_button(b, "tab", selected)
end

-- Shared helpers of the design system. A page uses these and the tokens of LP.C.
local function lp_fill(parent, layer, c) return Client.safe_color_texture(parent, layer, c[1], c[2], c[3], c[4]) end
local function lp_paint(fs, c) Client.safe_text_color(fs, c[1], c[2], c[3], c[4] or 1) end
local function lp_size(frame, w, h) Client.method(frame, "SetSize", math.max(1, w), math.max(1, h)) end


-- E1 panel well: panel fill, 1px black outer stroke, 60% top bevel. Never nest E1 inside E1.
local function has_e1_ancestor(frame)
    local cur = frame and Client.method(frame, "GetParent")
    while cur do
        if cur._qmE1 then return true end
        cur = Client.method(cur, "GetParent")
    end
    return false
end

local function make_well(frame)
    if has_e1_ancestor(frame) then
        return make_line(frame, "top", 1, C.bevel, "BORDER", T.alpha.bevel)
    end
    return UI.make_panel_surface(frame, 1)
end

-- The carved rule of the website. It is the one strong line of a window.
function UI.make_cut(frame, color, height)
    local cut = Client.safe_icon_texture(frame, "ARTWORK")
    if not cut then return end
    Client.method(cut, "SetTexture", UI.MEDIA .. "cut")
    Client.method(cut, "SetHeight", height or 3)
    Client.method(cut, "SetVertexColor", unpack(color))
    return cut
end

-- A carved rule that burns down with a countdown.
function UI.burn(rule, width, ratio, color)
    ratio = math.max(0.01, math.min(1, ratio))
    Client.method(rule, "SetWidth", width * ratio)
    Client.method(rule, "SetTexCoord", 0, ratio, 0, 1)
    Client.method(rule, "SetVertexColor", color[1], color[2], color[3], 1)
end

-- The line between a list and its detail: one vertical pixel-snapped hairline registered for scale refresh.
function UI.make_split(detail)
    return make_line(detail, "left", 1, C.bevel, "BORDER")
end

-- One fact, one slot: a small muted label and its value 5 units to the right. Returns the label and the value.
local function make_fact(api, parent, label, x, y, value_width)
    local name = make_font(api, parent, "GameFontDisableSmall", "LEFT")
    Client.method(name, "SetPoint", "TOPLEFT", parent, "TOPLEFT", x, y)
    Client.method(name, "SetText", label)
    lp_paint(name, LP.C.muted)
    local value = make_font(api, parent, "GameFontHighlight", "LEFT")
    Client.method(value, "SetPoint", "LEFT", name, "RIGHT", 5, 0)
    if value_width then Client.method(value, "SetWidth", value_width) end
    Client.method(value, "SetWordWrap", false)
    lp_paint(value, LP.C.head_text)
    return name, value
end

-- Show one reload caution per Calendar view. A button named Reload needs no caution.
-- Use place_reload_note to place a caution at the left or right of a button.
local RELOAD_ICON = "Interface\\AddOns\\TigerQuartermaster\\Media\\look"
function UI.claim_cue(api, reopen)
    local button = make_button(api, api.UIParent, 208, UI.PAGE.ACTION_H, "", "GameFontNormalSmall", reopen)
    Client.method(button.button, "SetPoint", "TOP", api.UIParent, "TOP", 0, -52)
    Client.method(button.button, "SetFrameStrata", "DIALOG")
    return button
end

function UI.send_button(api, send, dismiss)
    local button = make_button(api, api.UIParent, 260, UI.PAGE.ACTION_H, "", "GameFontNormalSmall", send)
    Client.method(button.button, "SetPoint", "BOTTOM", api.UIParent, "BOTTOM", 0, 80)
    Client.method(button.button, "SetFrameStrata", "DIALOG")
    button.close = make_close_button(api, button.button, 20, dismiss, "Hide reminder")
    Client.method(button.close.button, "SetPoint", "LEFT", button.button, "RIGHT", 4, 0)
    return button
end

local RELOAD_TEXT = "Reload once to send."
local function make_reload_note(api, parent, side, immediate)
    local note = Client.create_frame(api, "Frame", nil, parent)
    Client.method(note, "SetSize", immediate and 140 or 170, 12)
    local icon = Client.safe_icon_texture(note, "ARTWORK")
    local text = make_font(api, note, "GameFontDisableSmall", side == "right" and "RIGHT" or "LEFT")
    Client.method(text, "SetText", immediate and "This reloads your UI." or RELOAD_TEXT)
    lp_paint(text, C.warn)
    if icon then
        Client.method(icon, "SetTexture", RELOAD_ICON)
        Client.method(icon, "SetSize", 12, 12)
    end
    if side == "right" then
        Client.method(text, "SetPoint", "RIGHT", note, "RIGHT", 0, 0)
        if icon then Client.method(icon, "SetPoint", "RIGHT", text, "LEFT", -4, 0) end
    else
        if icon then Client.method(icon, "SetPoint", "LEFT", note, "LEFT", 0, 0) end
        Client.method(text, "SetPoint", "LEFT", note, "LEFT", 16, 0)
    end
    Client.method(note, "Hide")
    return {frame = note, icon = icon, text = text}
end

-- The line stands 4 px under the button (or the button row), on the same side.
local function place_reload_note(note, button, side)
    Client.method(note.frame, "ClearAllPoints")
    Client.method(note.frame, "SetPoint", side == "right" and "TOPRIGHT" or "TOPLEFT", button, side == "right" and "BOTTOMRIGHT" or "BOTTOMLEFT", 0, -4)
end

-- Keep the original target still. Only a new press on the adjacent action can commit.
local function make_confirm(api, ui_button, perform, opts)
    opts = opts or {}
    local btn = ui_button.button
    local cover = Client.create_frame(api, "Frame", nil, btn)
    local w = opts.btn_w or (opts.text and 106 or 80)
    local gap = opts.gap or 8
    Client.method(cover, "SetSize", w * 2 + gap, 24)
    if opts.right then Client.method(cover, "SetPoint", "LEFT", btn, "RIGHT", gap, 0)
    else Client.method(cover, "SetPoint", "RIGHT", opts.before or btn, "LEFT", -gap, 0) end
    Client.method(cover, "SetFrameLevel", (Client.method(btn, "GetFrameLevel") or 1) + 4)
    local handle = {cover = cover}
    local armed, pressed, target, left
    local function current()
        if opts.key then return opts.key() end
        return btn
    end
    function handle.is_armed() return armed == true end
    function handle.reset()
        if not armed then return end
        armed, pressed, target = false, nil, nil
        if UI.kit.confirmation == handle then UI.kit.confirmation = nil end
        Client.method(cover, "Hide")
        Client.method(btn, "SetScript", "OnUpdate", nil)
    end
    function handle.refresh()
        if armed and target ~= current() then handle.reset() end
    end
    local cancel = make_button(api, cover, w, 24, opts.keep or "Cancel", nil, handle.reset)
    local yes = make_button(api, cover, w, 24, opts.text or "Confirm", nil, function()
        local valid = armed and pressed and target == current() and Client.method(btn, "IsEnabled") ~= false
        pressed = nil
        if valid then handle.reset(); perform() else handle.refresh() end
    end)
    handle.accept, handle.cancel = yes.button, cancel.button
    yes.button.qmConfirm, btn.qmDecision = true, handle
    Client.method(cancel.button, "SetPoint", "LEFT", cover, "LEFT", 0, 0)
    Client.method(yes.button, "SetPoint", "RIGHT", cover, "RIGHT", 0, 0)
    set_border_color(yes.border, unpack(C.fail))
    Client.method(yes.button, "SetScript", "OnMouseDown", function(_, key)
        pressed = key == "LeftButton" and armed and current() == target
    end)
    Client.method(yes.button, "SetScript", "OnLeave", function() pressed = nil end)
    Client.method(btn, "SetScript", "OnClick", function()
        handle.refresh()
        if armed or current() == nil then return end
        if UI.kit.confirmation then UI.kit.confirmation.reset() end
        UI.kit.confirmation = handle
        armed, target, left = true, current(), 4
        Client.method(cover, "Show")
        Client.method(btn, "SetScript", "OnUpdate", function(_, elapsed)
            left = left - (elapsed or 0)
            if left <= 0 then handle.reset() end
        end)
    end)
    Client.method(btn, "HookScript", "OnHide", handle.reset)
    Client.method(cover, "Hide")
    ui_button.confirm = handle
    return handle
end

local function confirm_in_place(api, button, perform, text, key)
    local confirm = make_confirm(api, button, perform, {text = text, key = key})
    Client.method(confirm.cover, "ClearAllPoints")
    Client.method(confirm.cover, "SetPoint", "RIGHT", button.button, "RIGHT", 0, 0)
    Client.method(confirm.cover, "SetSize", math.max(222, Client.method(button.button, "GetWidth") or 0), Client.method(button.button, "GetHeight") or 26)
    Client.method(confirm.cover, "EnableMouse", true)
    local bg = Client.safe_color_texture(confirm.cover, "BACKGROUND", unpack(C.well))
    Client.method(bg, "SetAllPoints", confirm.cover)
    return confirm
end

function UI.takeover_button(api, parent, on_action)
    local button = make_button(api, parent, UI.LOOT_ACTION_W, 36, "Take over loot", "GameFontNormalLarge", nil)
    UI.set_primary(button)
    local target
    local confirm = confirm_in_place(api, button, function() on_action("take_over") end, "Take over", function() return target end)
    function button:refresh(state, now)
        local writer = state.authorized_writer or state.active_lm or state.last_known_ml or state.last_known_rl
        local raid = state.data and state.data.raid
        target = state.can_take_over and raid and (tostring(raid.id) .. ":" .. (writer or "")) or nil
        confirm.refresh()
        local presence = writer and state.addon_presence and state.addon_presence[Rule.lower_trim(writer)]
        local age = presence and presence.seen_at and now and math.max(0, now - presence.seen_at)
        local pending = 0
        for _, drop in ipairs(state.active_batch or {}) do
            if drop.status ~= "given" and drop.status ~= "confirmed" and drop.status ~= "no_claims" then pending = pending + 1 end
        end
        return (age and ("Last reply " .. LP.age_text(age):gsub("^Updated ", "") .. "   ") or "") .. "Drops not given: " .. pending
    end
    return button
end

function UI.confirm_raid_end(api, button, on_action, gap)
    local confirm = make_confirm(api, button, function() on_action("end_raid") end, {
        text = "End raid", key = function() return button.raid end,
    })
    local cover = confirm.cover
    Client.method(cover, "ClearAllPoints")
    Client.method(cover, "SetPoint", "TOPRIGHT", button.button, "BOTTOMRIGHT", 0, -(gap or 4))
    Client.method(cover, "SetSize", 258, 64)
    local bg = Client.safe_color_texture(cover, "BACKGROUND", unpack(C.base))
    Client.method(bg, "SetAllPoints", cover)
    add_border(cover, unpack(C.line))
    local title = make_font(api, cover, "GameFontHighlightSmall", "CENTER")
    Client.method(title, "SetPoint", "TOP", cover, "TOP", 0, -6)
    Client.method(title, "SetWidth", 246)
    Client.method(confirm.accept, "ClearAllPoints")
    Client.method(confirm.accept, "SetPoint", "BOTTOMRIGHT", cover, "BOTTOMRIGHT", -8, 6)
    Client.method(confirm.cancel, "ClearAllPoints")
    Client.method(confirm.cancel, "SetPoint", "BOTTOMLEFT", cover, "BOTTOMLEFT", 8, 6)
    function button:set_raid(raid)
        self.raid = raid
        confirm.refresh()
        if raid then
            local name = raid.title and raid.title ~= "" and ("the " .. raid.title:gsub("|", "||") .. " raid") or ("raid #" .. tostring(raid.id))
            Client.method(title, "SetText", "End " .. name .. "?")
        end
        Client.method(self.button, raid and "Show" or "Hide")
    end
end

-- A list that is stale gets a button that reloads the UI, with the warning beside it. The button and the line start hidden.
local function make_stale_reload(api, panel, on_action)
    local button = make_button(api, panel, 62, UI.PAGE.ACTION_H, "Reload", "GameFontNormalSmall", function() on_action("reload_now") end)
    Client.method(button.button, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", 0, -UI.PAGE.BOX_END + 6)
    Client.method(button.button, "Hide")
    local note = make_reload_note(api, panel, "right", true)
    Client.method(note.frame, "SetPoint", "RIGHT", button.button, "LEFT", -8, 0)
    return button, note
end

-- Show or hide that button and line. The freshness text stands centered left of the note, or at the right edge of the foot of the page without it.
function UI.place_freshness(panel, fs, button, note, show)
    Client.method(button.button, show and "Show" or "Hide")
    Client.method(note.frame, show and "Show" or "Hide")
    Client.method(fs, "ClearAllPoints")
    if show then Client.method(fs, "SetPoint", "RIGHT", note.frame, "LEFT", -8, 0)
    else Client.method(fs, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", 0, -UI.PAGE.BOX_END - UI.PAGE.FOOT) end
end

-- The label role: muted and small. Anchored at the top left of the parent.
local function make_label(api, parent, text, x, y, width, justify)
    local fs = make_font(api, parent, "GameFontDisableSmall", justify or "LEFT")
    Client.method(fs, "SetPoint", "TOPLEFT", parent, "TOPLEFT", x, y)
    if width then Client.method(fs, "SetWidth", width) end
    Client.method(fs, "SetText", text or "")
    lp_paint(fs, LP.C.muted)
    return fs
end

-- A section head (Tanks, Preferences): the section type in ink.
local function make_section_head(api, parent, text, x, y, width)
    local fs = make_font(api, parent, "GameFontNormalSmall", "LEFT")
    Client.method(fs, "SetPoint", "TOPLEFT", parent, "TOPLEFT", x, y)
    if width then Client.method(fs, "SetWidth", width) end
    Client.method(fs, "SetText", text or "")
    Client.apply_font(fs, T.type.section)
    lp_paint(fs, LP.C.ink)
    return fs
end

-- A count inside a text: the label, a space, then the number in the count color. A zero count shows no number when hide_zero.
function LP.counted(label, n, hide_zero)
    if hide_zero and (tonumber(n) or 0) == 0 then return label end
    return label .. " " .. LP.CODE.count .. tostring(n) .. "|r"
end

-- Standout middot and gold count for Loot claim buttons only (Need and Offspec).
function LP.claim_counted(label, n)
    local count = tonumber(n) or 0
    if count <= 0 then return label end
    return label .. LP.CODE.dim .. " · |r" .. LP.CODE.glow .. tostring(count) .. "|r"
end

-- The freshness slot: "Updated 3 h ago". A list that is 30 minutes old or more is stale: the text turns warn and the Reload button shows.
function LP.age_text(age)
    if type(age) ~= "number" then return "", false end
    local stale = age >= 1800
    local text = "Updated " .. (age >= 3600 and (math.floor(age / 3600) .. " h") or (math.floor(age / 60) .. " min")) .. " ago"
    return text, stale
end

-- The orange count chip of the sidebar. The caller sets the anchor.
local function make_count_chip(api, parent, width, height)
    -- A count is the number alone: no box.
    local chip = Client.create_frame(api, "Frame", nil, parent)
    Client.method(chip, "SetSize", width, height)
    local text = make_font(api, chip, "GameFontHighlight", "CENTER")
    Client.method(text, "SetPoint", "CENTER", chip, "CENTER", 0, 0)
    Client.safe_text_color(text, unpack(C.mut))
    return chip, text
end

local function set_count_chip(chip, text, value, min_width)
    Client.method(text, "SetText", value)
    Client.method(chip, "SetWidth", math.max(min_width, (Client.method(text, "GetStringWidth") or 10) + 8))
end

local function choice_display_label(choice)
    if choice == "main" then return "Need" end
    if choice == "offspec" then return "Offspec" end
    if choice == "pass" then return "Pass" end
    return ""
end

local function add_crest(parent, size, anchor, relative, x, y)
    local tex = Client.safe_icon_texture(parent, "ARTWORK")
    if not tex then return false end
    local ok, result = false, nil
    if type(tex.SetTexture) == "function" then
        ok, result = pcall(tex.SetTexture, tex, "Interface\\AddOns\\TigerQuartermaster\\Media\\crest")
    end
    if not ok or result == false then
        Client.method(tex, "Hide")
        return false
    end
    Client.method(tex, "SetSize", size, size)
    Client.method(tex, "SetPoint", anchor, parent, relative, x, y)
    return true
end

-- The header of every window outside the hub: crest, title, close sign and the carved rule under them.
UI.HEAD_H = 40
function UI.make_head(api, frame, text, on_close, close_size, has_lock)
    UI.make_surface(frame)
    frame.qmCrest = add_crest(frame, 16, "LEFT", "TOPLEFT", 14, -UI.HEAD_H / 2)
    local title = make_font(api, frame, "GameFontNormalLarge", "LEFT")
    Client.method(title, "SetPoint", "LEFT", frame, "TOPLEFT", frame.qmCrest and 37 or 14, -UI.HEAD_H / 2)
    Client.method(title, "SetText", text)
    local rule = UI.make_cut(frame, C.track)
    Client.method(rule, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 14, -UI.HEAD_H)
    Client.method(rule, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -14, -UI.HEAD_H)
    local close = on_close and make_close_button(api, frame, close_size or 20, on_close, "Close")
    if close then
        if has_lock then
            Client.method(close.button, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -28, -4)
        else
            Client.method(close.button, "SetPoint", "RIGHT", frame, "TOPRIGHT", -10, -UI.HEAD_H / 2)
        end
    end
    return title, close
end

-- A small panel that stays on the screen in the raid: E1 panel ground, 1px stroke + bevel, optional title and carved rule.
UI.PASSIVE_TOP = 28
function UI.make_passive(api, frame, text)
    local _, border = UI.make_panel_surface(frame, T.alpha.passive)
    if not text then return border end
    local title = make_font(api, frame, "GameFontNormalLarge", "LEFT")
    Client.method(title, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 8, -5)
    Client.method(title, "SetText", text)
    Client.apply_hud_shadow(title, false)
    local rule = UI.make_cut(frame, C.track)
    Client.method(rule, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 8, -23)
    Client.method(rule, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -8, -23)
    if frame.qmSurface then frame.qmSurface.rule = rule end
    return border, title, rule
end

local function set_icon_display(api, tex, item_id, item_name, quality, known_icon)
    if not tex then return end
    local icon = known_icon or Client.get_item_icon(api, item_id, item_name)
    if icon and type(tex.SetTexture) == "function" then
        local ok = pcall(tex.SetTexture, tex, icon)
        if ok then return end
    end
    local r, g, b = quality_rgb(quality)
    if type(tex.SetColorTexture) == "function" then
        pcall(tex.SetColorTexture, tex, r * 0.65, g * 0.65, b * 0.65, 0.95)
    end
end

local function short_text(text, max_len)
    local s = tostring(text or "")
    if #s <= max_len then return s end
    local cut = max_len - 3
    -- Never cut inside a multi-byte character.
    while cut > 0 do
        local byte = s:byte(cut + 1)
        if byte < 0x80 or byte >= 0xC0 then break end
        cut = cut - 1
    end
    return s:sub(1, cut) .. "..."
end

-- Demo modes and plain raiders never sync Data.lua, so they get no sync wording.
local function status_mode(state)
    if state.role == "demo" or state.role == "demo_raider" then return "demo" end
    if state.mode == "raider" and state.role ~= "deciding" then return "raider" end
end

local function footer_status_text(state, now)
    if status_mode(state) then return "" end
    if state.sync_status == "invalid_data" then
        return short_text(state.data_error_message or "Guild data is damaged. Run the uploader.", 54)
    end
    if state.sync_status == "schema_mismatch" then
        return "Guild data is out of date. Run the uploader."
    end
    if state.sync_status ~= "synced" then
        return "Not synced yet. Saves events locally."
    end
    if not Store.has_policy_raid(state, now) then
        return "Free roll. No scheduled raid."
    end
    if Store.unacked_outbox_count(state.db) > 0 then return "Saved. Uploads after you log out." end
    return "Ready. Uploads after you log out."
end

-- The minimap button is the standard LibDBIcon button, so minimap collectors can take it.
-- LibDBIcon reads and writes db.minimapPos (degrees) and db.hide.
UI.MINIMAP_NAME = "TigerQuartermaster"
local MINIMAP_TINT = { loot = C.mapLoot, warn = C.mapWarn, idle = C.white }

-- One status for the button: kind (tint), short text for data bars, and the tooltip status lines.
function UI.minimap_status(state)
    local loot = state.can_take_over == true
    local warn = state.data_invalid == true
    local count = 0
    if state.claim_window and state.claim_window.status == "open" then loot = true end
    local rw = state.raider_window
    if rw and rw.status == "open" then count = count + #(rw.visible_items or {}) end
    for i = 1, #state.active_batch do
        local st = state.active_batch[i].status
        if st == "give_to" or st == "deciding" or st == "collecting" then count = count + 1 end
        if st == "wrong_recipient" or st == "error" then warn = true end
    end
    local mode = status_mode(state)
    local sync = mode == "demo" and "Demo" or mode == "raider" and "Ready"
        or state.sync_status ~= "synced" and "Not synced"
        or Store.unacked_outbox_count(state.db) > 0 and "Upload waiting" or "Synced"
    local lines = { sync }
    if rw and rw.hidden and rw.status ~= "closed" then lines[#lines + 1] = "Claims are open. Type /qm to reopen." end
    if rw and rw.hidden and rw.status == "closed" then lines[#lines + 1] = "Show the last loot results" end
    local text, kind = sync, "idle"
    if count > 0 or loot then
        text, kind = count > 0 and ("Loot: " .. count .. " open") or "Loot is open", "loot"
        lines[#lines + 1] = text
    end
    if warn then
        text, kind = "Warning", "warn"
        lines[#lines + 1] = "A drop or guild data has a problem. Open Quartermaster."
    end
    return { kind = kind, text = text, lines = lines }
end

function UI.create_minimap(api, db, on_toggle, on_settings)
    local icons = api.Minimap and type(api.LibStub) == "table" and api.LibStub("LibDBIcon-1.0", true)
    local broker = icons and api.LibStub("LibDataBroker-1.1", true)
    if not broker then return nil end
    local status = { lines = {} }
    local object = broker:NewDataObject(UI.MINIMAP_NAME, {
        type = "data source",
        label = "Tiger Team",
        text = "",
        icon = "Interface\\AddOns\\TigerQuartermaster\\Media\\crest",
        OnClick = function(_, mouse_button)
            if mouse_button == "RightButton" then
                if on_settings then on_settings() end
            elseif (not mouse_button or mouse_button == "LeftButton") and on_toggle then
                on_toggle()
            end
        end,
        OnTooltipShow = function(tip)
            tip:AddLine("Tiger Quartermaster")
            for i = 1, #status.lines do tip:AddLine(status.lines[i], Client.channels(C.white)) end
            tip:AddLine("Left-click: open or close.", Client.channels(C.mapHint))
            tip:AddLine("Right-click: settings.", Client.channels(C.mapHint))
        end,
    })
    if not object then return nil end
    icons:Register(UI.MINIMAP_NAME, object, db)
    local button = icons:GetMinimapButton(UI.MINIMAP_NAME)
    return {
        frame = button,
        button = button,
        alert_state = "idle",
        set_visible = function(_, visible)
            if visible then icons:Show(UI.MINIMAP_NAME) else icons:Hide(UI.MINIMAP_NAME) end
        end,
        -- Points the button at a new saved table, as after a reset.
        bind = function(_, new_db) icons:Refresh(UI.MINIMAP_NAME, new_db) end,
        -- Text, icon tint and border tint all come from the one status.
        update = function(self, state)
            status = UI.minimap_status(state)
            self.alert_state = status.kind
            local c = MINIMAP_TINT[status.kind]
            object.text = status.text
            object.iconR, object.iconG, object.iconB = c[1], c[2], c[3]
            Client.method(button.border, "SetVertexColor", c[1], c[2], c[3])
        end,
    }
end

local function make_scrollbar(api, parent, top_y, track_h)
    local track = Client.create_frame(api, "Frame", nil, parent)
    Client.method(track, "SetPoint", "TOPRIGHT", parent, "TOPRIGHT", -2, -top_y)
    Client.method(track, "SetSize", 4, track_h)
    local tbg = Client.safe_color_texture(track, "BACKGROUND", Client.channels(C.control, 0.70))
    if tbg then Client.method(tbg, "SetAllPoints", track) end
    local thumb = Client.safe_color_texture(track, "ARTWORK", Client.channels(C.edge, 0.88))
    if thumb then
        Client.method(thumb, "SetPoint", "TOPLEFT", track, "TOPLEFT", 0, 0)
        Client.method(thumb, "SetSize", 4, math.max(24, math.floor(track_h / 3)))
    end
    Client.method(track, "Hide")
    return {parent = parent, track = track, thumb = thumb, top_y = top_y, track_h = track_h}
end

local function update_scrollbar(sb, scroll, visible, total, top_y, track_h)
    if not sb then return end
    if top_y and track_h and (top_y ~= sb.top_y or track_h ~= sb.track_h) then
        sb.top_y, sb.track_h = top_y, track_h
        Client.method(sb.track, "ClearAllPoints")
        Client.method(sb.track, "SetPoint", "TOPRIGHT", sb.parent, "TOPRIGHT", -2, -top_y)
        Client.method(sb.track, "SetHeight", track_h)
    end
    if total <= visible or visible <= 0 or sb.track_h <= 16 then
        Client.method(sb.track, "Hide")
        return
    end
    local thumb_h = math.min(sb.track_h, math.max(24, math.floor(sb.track_h * (visible / total))))
    local max_scroll = total - visible
    local ratio = max_scroll > 0 and (scroll / max_scroll) or 0
    local offset = math.floor((sb.track_h - thumb_h) * ratio)
    if sb.thumb then
        Client.method(sb.thumb, "ClearAllPoints")
        Client.method(sb.thumb, "SetPoint", "TOPLEFT", sb.track, "TOPLEFT", 0, -offset)
        Client.method(sb.thumb, "SetHeight", thumb_h)
    end
    Client.method(sb.track, "Show")
end

-- Rule 24: read-only panel for optional officer-side records synced down in Data.lua.
local function build_records_panel(api, parent, content_x, inner_w, on_action, scroll_fn)
    local panel = Client.create_frame(api, "Frame", nil, parent)
    Client.method(panel, "SetPoint", "TOPLEFT", parent, "TOPLEFT", content_x, -UI.PAGE.TITLED)
    Client.method(panel, "SetSize", inner_w, 120)
    Client.method(panel, "EnableMouse", true)
    Client.method(panel, "EnableMouseWheel", true)

    local header_fs = make_font(api, panel, "GameFontNormal", "LEFT")
    Client.method(header_fs, "SetPoint", "BOTTOMLEFT", panel, "BOTTOMLEFT", 0, UI.PAGE.FOOT)
    Client.method(header_fs, "SetWidth", inner_w - 146)
    Client.method(header_fs, "SetText", "Officer records (read-only)")
    lp_paint(header_fs, C.muted)

    local back_btn = make_button(api, panel, 52, UI.PAGE.ACTION_H, "Back", "GameFontDisableSmall", function()
        on_action("toggle_records")
    end)
    Client.method(back_btn.button, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", 0, 0)
    set_bg_color(back_btn.bg, Client.channels(C.head, 0.92))
    Client.safe_text_color(back_btn.label, unpack(C.ink))

    local up_btn = make_button(api, panel, 34, 20, "Up", "GameFontDisableSmall", function()
        scroll_fn(-1)
    end)
    Client.method(up_btn.button, "SetPoint", "BOTTOMRIGHT", panel, "BOTTOMRIGHT", -46, 0)
    set_bg_color(up_btn.bg, Client.channels(C.head, 0.92))
    Client.method(up_btn.button, "Hide")

    local down_btn = make_button(api, panel, 40, 20, "Down", "GameFontDisableSmall", function()
        scroll_fn(1)
    end)
    Client.method(down_btn.button, "SetPoint", "BOTTOMRIGHT", panel, "BOTTOMRIGHT", 0, 0)
    set_bg_color(down_btn.bg, Client.channels(C.head, 0.92))
    Client.method(down_btn.button, "Hide")

    Client.method(panel, "SetScript", "OnMouseWheel", function(_, delta)
        if type(delta) ~= "number" or delta == 0 then return end
        scroll_fn(delta > 0 and -1 or 1)
    end)

    local filters = {query = ""}
    local category
    category = UI.kit.make_dropdown_trigger(api, panel, 0, 0, 124, UI.PAGE.ACTION_H, "All entries", function()
        UI.open_filter(api, category.button, "All entries", filters.categories, filters.category, 124, function(value)
            filters.category = value
            scroll_fn(0)
        end)
    end)
    local search = Client.create_search_box(api, panel)
    if search then
        Client.method(search, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 132, 0)
        Client.method(search, "SetSize", inner_w - 132 - 8 - 52 - 8 - 52, UI.PAGE.ACTION_H)
        local fill = lp_fill(search, "BACKGROUND", C.control)
        Client.method(fill, "SetAllPoints", search)
        add_border(search, unpack(C.controlEdge))
        local hint = make_font(api, search, "GameFontDisableSmall", "LEFT")
        Client.method(hint, "SetPoint", "LEFT", search, "LEFT", 8, 0)
        Client.method(hint, "SetText", "Search")
        Client.method(search, "SetScript", "OnTextChanged", function(self)
            filters.query = Rule.lower_trim(Client.method(self, "GetText") or "")
            Client.method(hint, filters.query == "" and "Show" or "Hide")
            scroll_fn(0)
        end)
    end
    local clear = make_button(api, panel, 52, 24, "Clear", nil, function()
        filters.category = nil
        if filters.query ~= "" then Client.method(search, "SetText", "") else scroll_fn(0) end
    end)
    Client.method(clear.button, "SetPoint", "RIGHT", back_btn.button, "LEFT", -8, 0)
    local well = Client.create_frame(api, "Frame", nil, panel)
    Client.method(well, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -UI.PAGE.BODY)
    Client.method(well, "SetSize", inner_w, UI.PAGE.BOX_END - UI.PAGE.HEAD_UP - UI.PAGE.BODY)
    make_well(well)
    for _, spec in ipairs({{"Date", 8, 56}, {"Kind", 72, 90}, {"Note", 168, inner_w - 176}}) do
        local label = make_font(api, well, "GameFontDisableSmall", "LEFT")
        Client.method(label, "SetPoint", "TOPLEFT", well, "TOPLEFT", spec[2], -6)
        Client.method(label, "SetWidth", spec[3])
        Client.method(label, "SetText", spec[1])
        lp_paint(label, C.muted)
    end

    local rows = {}
    for i = 1, UI.RECORDS_POOL do
        -- Non-clickable Frame rows: strictly read-only. A tooltip shows the whole line and the date.
        local row = Client.create_frame(api, "Frame", nil, well)
        Client.method(row, "SetSize", inner_w, 24)
        Client.method(row, "SetPoint", "TOPLEFT", well, "TOPLEFT", 0, -(26 + (i - 1) * 24))

        local kind_fs = make_font(api, row, "GameFontDisableSmall", "LEFT")
        Client.method(kind_fs, "SetPoint", "LEFT", row, "LEFT", 72, UI.label_drop(kind_fs))
        Client.method(kind_fs, "SetWidth", 90)
        Client.method(kind_fs, "SetWordWrap", false)
        lp_paint(kind_fs, C.muted)
        local text_fs = make_font(api, row, "GameFontHighlightSmall", "LEFT")
        Client.method(text_fs, "SetPoint", "LEFT", row, "LEFT", 168, UI.label_drop(text_fs))
        Client.method(text_fs, "SetWidth", inner_w - 176)
        Client.method(text_fs, "SetWordWrap", false)
        Client.safe_text_color(text_fs, unpack(C.ink))

        local meta_fs = make_font(api, row, "GameFontDisableSmall", "LEFT")
        Client.method(meta_fs, "SetPoint", "LEFT", row, "LEFT", 8, UI.label_drop(meta_fs))
        Client.method(meta_fs, "SetWidth", 56)
        Client.method(meta_fs, "SetWordWrap", false)
        Client.safe_text_color(meta_fs, unpack(C.mut))

        local entry = { frame = row, kind = kind_fs, text = text_fs, meta = meta_fs }
        Client.method(row, "EnableMouse", true)
        Client.method(row, "EnableMouseWheel", true)
        Client.method(row, "SetScript", "OnMouseWheel", function(_, delta)
            if type(delta) == "number" and delta ~= 0 then scroll_fn(delta > 0 and -1 or 1) end
        end)
        LP.hover(api, row, function()
            local record = entry.record
            if not record or not record.display_line then return nil end
            local lines = {{text = record.display_line, tone = "title"}}
            local when = (type(record.when_text) == "string" and record.when_text ~= "") and record.when_text
                or (type(record.at) == "number" and Client.format_day(api, record.at) or "")
            if when ~= "" then lines[2] = {text = when, tone = "muted"} end
            return lines
        end)
        Client.method(row, "Hide")
        rows[i] = entry
    end

    Client.method(panel, "Hide")
    return {
        api = api,
        panel = panel,
        well = well,
        scrollbar = make_scrollbar(api, well, 26, 26),
        filters = filters, search = search, filter = category,
        header_fs = header_fs,
        back_btn = back_btn,
        up_btn = up_btn,
        down_btn = down_btn,
        rows = rows,
    }
end

local function render_records_panel(rp, records, scroll, inner_w, page_h)
    local filters = rp.filters
    local seen, categories = {}, {}
    for _, row in ipairs(records) do
        if row.category and not seen[row.category] then
            categories[#categories + 1], seen[row.category] = row.category, true
        end
    end
    if not seen[filters.category] then filters.category = nil end
    filters.categories = categories
    Client.method(rp.filter.label, "SetText", filters.category or "All entries")
    if filters.category or filters.query ~= "" then
        local matches = {}
        for _, row in ipairs(records) do
            if (not filters.category or row.category == filters.category)
                and (row.display_line or ""):lower():find(filters.query, 1, true) then
                matches[#matches + 1] = row
            end
        end
        records = matches
    end
    local total = #records
    local well_h = math.max(60, page_h - UI.PAGE.BODY - 22)
    local visible = math.max(1, math.min(UI.RECORDS_POOL, math.floor((well_h - 28) / 24)))
    if rp.well then Client.method(rp.well, "SetHeight", well_h) end
    local max_scroll = math.max(0, total - visible)
    local s = scroll or 0
    if s < 0 then s = 0 end
    if s > max_scroll then s = max_scroll end

    local scrollable = (max_scroll > 0)
    if scrollable then
        local first_i = s + 1
        local last_i = math.min(total, s + visible)
        Client.method(rp.header_fs, "SetWidth", inner_w - 150)
        Client.method(rp.header_fs, "SetText", string.format("Officer records (read-only) %d-%d of %d", first_i, last_i, total))
        Client.method(rp.up_btn.button, "Show")
        Client.method(rp.down_btn.button, "Show")
        if s > 0 then
            Client.method(rp.up_btn.button, "Enable")
            Client.safe_text_color(rp.up_btn.label, unpack(C.ink))
        else
            Client.method(rp.up_btn.button, "Disable")
            Client.safe_text_color(rp.up_btn.label, unpack(C.mut))
        end
        if s < max_scroll then
            Client.method(rp.down_btn.button, "Enable")
            Client.safe_text_color(rp.down_btn.label, unpack(C.ink))
        else
            Client.method(rp.down_btn.button, "Disable")
            Client.safe_text_color(rp.down_btn.label, unpack(C.mut))
        end
    else
        Client.method(rp.header_fs, "SetWidth", inner_w - 64)
        Client.method(rp.header_fs, "SetText", total == 0 and "No matching records" or "Officer records (read-only)")
        Client.method(rp.up_btn.button, "Hide")
        Client.method(rp.down_btn.button, "Hide")
    end

    for i = 1, UI.RECORDS_POOL do
        local row = rp.rows[i]
        local entry = i <= visible and records[s + i] or nil
        row.record = entry
        if entry then
            local when = (type(entry.when_text) == "string" and entry.when_text ~= "") and entry.when_text
                or (type(entry.at) == "number" and rp.api and Client.format_day(rp.api, entry.at) or "")
            -- The row is as wide as the Back button; a scroll bar takes 10 px of the right edge. The date is its own slot.
            local row_w = scrollable and (inner_w - 10) or inner_w
            Client.method(row.frame, "SetWidth", row_w)
            local kind, body = (entry.display_line or ""):match("^(%b[])%s*(.*)$")
            Client.method(row.kind, "SetText", kind and kind:sub(2, -2) or "")
            Client.method(row.text, "SetWidth", row_w - 176)
            Client.method(row.text, "SetText", body or entry.display_line or "")
            Client.method(row.meta, "SetText", when)
            Client.method(row.frame, "Show")
        else
            Client.method(row.frame, "Hide")
        end
    end

    update_scrollbar(rp.scrollbar, s, visible, total, 22, visible * 24 - 2)
    Client.method(rp.panel, "SetHeight", page_h)
    Client.method(rp.panel, "Show")
    return s
end

local GUIDE_ALIASES = {
    raider = "raiders",
    raiders = "raiders",
    lm = "loot-masters",
    ["loot-master"] = "loot-masters",
    ["loot-masters"] = "loot-masters",
    lootmaster = "loot-masters",
    lootmasters = "loot-masters",
    officer = "officers",
    officers = "officers",
    update = "updates",
    updates = "updates",
    version = "updates",
    versions = "updates",
    privacy = "privacy",
    consent = "privacy",
    data = "privacy",
    faq = "faq",
    help = "faq",
}

local OFFICER_ONLY_GUIDE_SECTIONS = {
    ["loot-masters"] = true,
    officers = true,
}

-- The awards of the night that have a winner, newest first (no more than `limit`).
function UI.recent_awards(state, limit)
    local list = {}
    for index, rec in ipairs(type(state) == "table" and state.night_awards or {}) do
        if type(rec) == "table" and ((type(rec.winner) == "string" and rec.winner ~= "")
            or (rec.status == "no_claims" and rec.unclaimed ~= false and not rec.closed_season)) then
            list[#list + 1] = {rec = rec, order = tonumber(rec.order) or 0, index = index}
        end
    end
    table.sort(list, function(a, b)
        if a.order ~= b.order then return a.order > b.order end
        return a.index > b.index
    end)
    local out = {}
    for i = 1, math.min(#list, limit or 6) do out[i] = list[i].rec end
    return out
end

function UI.is_officer_mode(state)
    if type(state) ~= "table" then return false end
    if state.role == "demo_raider" then return false end
    if state.role == "deciding" or state.role == "demo" then return true end
    if state.mode == "loot_master" or state.mode == "standin" then return true end
    if state.sync_status == "synced" or state.sync_status == "schema_mismatch" or state.sync_status == "invalid_data" then
        return true
    end
    return false
end

function UI.is_officer_guide_section(section_id)
    return OFFICER_ONLY_GUIDE_SECTIONS[section_id] == true
end

function UI.default_guide_section(state)
    if type(state) == "table" then
        if state.role == "deciding" or state.role == "demo" then
            return "loot-masters"
        end
        if state.sync_status == "synced" and state.mode ~= "raider" then
            return "loot-masters"
        end
    end
    return "raiders"
end

function UI.resolve_guide_section(query)
    if type(query) ~= "string" then return nil end
    local key = query:lower():match("^%s*(.-)%s*$") or ""
    if key == "" then return nil end
    local mapped = GUIDE_ALIASES[key]
    if mapped then return mapped end
    for i = 1, #(GuideData.SECTIONS or {}) do
        local sec = GuideData.SECTIONS[i]
        if sec.id == key or sec.title:lower() == key or sec.tab:lower() == key then
            return sec.id
        end
    end
    return nil
end

local function find_guide_section(section_id)
    local sections = GuideData.SECTIONS or {}
    for i = 1, #sections do
        if sections[i].id == section_id then return sections[i] end
    end
    return sections[1]
end

-- The one menu of the addon. It opens below or above an anchor. Rows are {text, action, header?, active?}.
local menus = setmetatable({}, {__mode = "k"})
function UI.menu_open(api)
    local menu = menus[api]
    return menu ~= nil and Client.method(menu.frame, "IsShown") == true
end
function UI.menu(api)
    if menus[api] then return menus[api] end
    local K = UI.kit
    local frame = Client.create_frame(api, "Frame", "TigerQuartermasterLeadMenu", api.UIParent)
    local catcher = Client.create_frame(api, "Button", nil, api.UIParent)
    local hide_listeners = {}
    local menu = {frame = frame, catcher = catcher}
    local function notify_hide()
        if Client.method(frame, "IsShown") == true or #hide_listeners == 0 then return end
        local pending = hide_listeners
        hide_listeners = {}
        for i = 1, #pending do
            pending[i]()
        end
    end
    Client.method(catcher, "SetAllPoints", api.UIParent)
    Client.method(catcher, "SetFrameStrata", "FULLSCREEN")
    Client.method(catcher, "RegisterForClicks", "LeftButtonUp", "RightButtonUp")
    Client.method(catcher, "SetScript", "OnClick", function() Client.method(frame, "Hide"); Client.method(catcher, "Hide") end)
    Client.method(frame, "SetScript", "OnHide", function()
        Client.method(catcher, "Hide")
        if not menu._picking then notify_hide() end
    end)
    Client.method(catcher, "Hide")
    Client.method(frame, "SetFrameStrata", "FULLSCREEN_DIALOG")
    Client.method(frame, "SetToplevel", true)
    Client.method(frame, "SetSize", 200, 20)
    Client.method(frame, "EnableMouse", true)
    K.make_lift_surface(frame)
    local buttons = {}
    K.dismissible(api, frame, function() Client.method(frame, "Hide") end, true)
    local hooked = {}
    function menu:after_hide(fn)
        if type(fn) ~= "function" then return end
        for i = 1, #hide_listeners do
            if hide_listeners[i] == fn then return end
        end
        hide_listeners[#hide_listeners + 1] = fn
    end
    function menu:open(anchor, rows, width, align, offset)
        local all = rows
        offset = math.max(0, math.min(offset or 0, #all - 12))
        Client.method(frame, "EnableMouseWheel", #all > 12)
        Client.method(frame, "SetScript", "OnMouseWheel", #all > 12 and function(_, delta)
            self:open(anchor, all, width, align, offset + (delta > 0 and -3 or 3))
        end or nil)
        if #all > 12 then
            rows = {}
            for i = offset + 1, offset + 12 do rows[#rows + 1] = all[i] end
        end
        width = width or 200
        for i, row in ipairs(rows) do
            local button = buttons[i]
            if not button then
                button = K.make_menu_option(api, frame, width - 4, 20, 2, 2, "", "GameFontHighlightSmall", nil)
                buttons[i] = button
            end
            Client.method(button.button, "SetSize", width - 4, 20)
            Client.method(button.label, "SetWidth", width - 16)
            Client.method(button.button, "ClearAllPoints")
            Client.method(button.button, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 2, -2 - (i - 1) * 20)
            Client.method(button.label, "SetText", row.text)
            Client.apply_font(button.label, K.tokens.type.small)
            local actionable = not row.header and not row.hint and not row.disabled and type(row.action) == "function"
            Client.method(button.button, actionable and "Enable" or "Disable")
            Client.method(button.hover, actionable and "Show" or "Hide")
            if not actionable then
                K.style_menu_item(button, false, true)
                if row.hint then
                    Client.safe_text_color(button.label, unpack(C.mut))
                else
                    Client.safe_text_color(button.label, unpack(C.accent))
                end
                Client.method(button.button, "SetScript", "OnClick", nil)
            else
                K.style_menu_item(button, row.active, false)
                Client.method(button.button, "SetScript", "OnClick", function()
                    menu._picking = true
                    Client.method(frame, "Hide")
                    Client.method(catcher, "Hide")
                    menu._picking = nil
                    if row.action then row.action() end
                    notify_hide()
                end)
            end
            Client.method(button.button, "Show")
        end
        for i = #rows + 1, #buttons do Client.method(buttons[i].button, "Hide") end
        Client.method(frame, "SetSize", width, #rows * 20 + 4)
        Client.method(frame, "ClearAllPoints")
        local below = (select(2, Client.method(anchor, "GetCenter")) or 400) > 300
        local side = align == "RIGHT" and "RIGHT" or "LEFT"
        if below then
            Client.method(frame, "SetPoint", "TOP" .. side, anchor, "BOTTOM" .. side, 0, -2)
        else
            Client.method(frame, "SetPoint", "BOTTOM" .. side, anchor, "TOP" .. side, 0, 2)
        end
        Client.method(catcher, "Show")
        Client.method(frame, "Show")
        self.anchor = anchor
        -- The menu closes with the page of its button.
        if not hooked[anchor] then
            hooked[anchor] = true
            Client.method(anchor, "HookScript", "OnHide", function() if self.anchor == anchor then self:hide() end end)
        end
    end
    function menu:toggle(anchor, rows, width, align)
        if Client.method(frame, "IsShown") and self.anchor == anchor then self:hide() else self:open(anchor, rows, width, align) end
    end
    function menu:hide() Client.method(frame, "Hide"); Client.method(catcher, "Hide") end
    Client.method(frame, "Hide")
    menus[api] = menu
    return menu
end

-- A filter opens the menu: every value first, then one row for each value. `labels` gives the names when they differ.
function UI.open_filter(api, anchor, all, values, active, width, pick, labels)
    local rows = {{text = all, active = active == nil, action = function() pick(nil) end}}
    for _, value in ipairs(values) do
        rows[#rows + 1] = {text = labels and labels[value] or value, active = value == active, action = function() pick(value) end}
    end
    UI.menu(api):toggle(anchor, rows, width)
end

-- In-game Guide panel: raiders see only raider tabs in one row, officers see all six tabs.
local function build_guide_panel(api, parent, content_x, inner_w, on_action, select_fn)
    local panel = Client.create_frame(api, "Frame", nil, parent)
    Client.method(panel, "SetPoint", "TOPLEFT", parent, "TOPLEFT", content_x, -UI.PAGE.TOP)
    Client.method(panel, "SetSize", inner_w, UI.PAGE.H)
    Client.method(panel, "EnableMouse", true)

    local back_btn = make_button(api, panel, 52, UI.PAGE.ACTION_H, "Back", "GameFontHighlightSmall", function()
        on_action("toggle_guide")
    end)
    Client.method(back_btn.button, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", -UI.PAGE.HEAD_RIGHT, UI.PAGE.HEAD_ACTION_OFF)

    local tabs = {}
    local sections = GuideData.SECTIONS or {}
    for i = 1, #sections do
        local sec = sections[i]
        local btn = UI.make_view_tab(api, panel, sec.tab, function()
            on_action("select_guide_section", sec.id)
        end)
        tabs[i] = {
            id = sec.id,
            officer_only = OFFICER_ONLY_GUIDE_SECTIONS[sec.id] == true,
            button = btn,
        }
    end

    local summary_y = 30
    local summary_h = 22
    local summary_box = Client.create_frame(api, "Frame", nil, panel)
    Client.method(summary_box, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -summary_y)
    Client.method(summary_box, "SetSize", inner_w, summary_h)
    local summary_fs = make_font(api, summary_box, "GameFontHighlightSmall", "LEFT")
    Client.method(summary_fs, "SetPoint", "LEFT", summary_box, "LEFT", 0, 0)
    Client.method(summary_fs, "SetWidth", inner_w - 16)
    lp_paint(summary_fs, C.body)

    local box_top = UI.PAGE.SUMMARY_BODY
    local box_h = UI.PAGE.BOX_END - box_top

    local body_box = Client.create_frame(api, "Frame", nil, panel)
    Client.method(body_box, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -box_top)
    Client.method(body_box, "SetSize", inner_w, box_h)
    make_well(body_box)

    -- The topics stand at the left and the text of the selected topic at the right.
    local list_w, detail_w = unpack(UI.PAGE.COLUMNS[1])
    local topic_rows = {}
    for i = 1, UI.GUIDE_TOPICS_MAX do
        local row = UI.kit.mount(api, body_box, "body", list_w - 16, 28)
        Client.method(row.button, "SetPoint", "TOPLEFT", body_box, "TOPLEFT", 8, -(8 + (i - 1) * 28))
        Client.method(row.label, "ClearAllPoints")
        Client.method(row.label, "SetPoint", "LEFT", row.button, "LEFT", 8, UI.label_drop(row.label))
        Client.method(row.label, "SetJustifyH", "LEFT")
        Client.method(row.label, "SetWidth", list_w - 32)
        topic_rows[i] = row
    end
    local detail = Client.create_frame(api, "Frame", nil, body_box)
    Client.method(detail, "SetPoint", "TOPRIGHT", body_box, "TOPRIGHT", 0, -8)
    Client.method(detail, "SetSize", detail_w, box_h - 8)
    UI.make_split(detail)
    local paragraphs = {}
    for i = 1, UI.GUIDE_LINES_MAX do
        local text = make_font(api, detail, "GameFontHighlightSmall", "LEFT")
        if i == 1 then Client.method(text, "SetPoint", "TOPLEFT", detail, "TOPLEFT", 12, -6)
        else Client.method(text, "SetPoint", "TOPLEFT", paragraphs[i - 1], "BOTTOMLEFT", 0, -7) end
        Client.method(text, "SetWidth", detail_w - 24)
        Client.method(text, "SetWordWrap", true)
        lp_paint(text, C.body)
        paragraphs[i] = text
    end
    local checklist_btn = make_button(api, detail, 152, 24, "Show first raid checklist", "GameFontNormalSmall", function()
        on_action("reopen_welcome")
    end)
    Client.method(checklist_btn.button, "Hide")

    local link_fs = make_font(api, panel, "GameFontDisableSmall", "LEFT")
    Client.method(link_fs, "SetPoint", "BOTTOMLEFT", panel, "BOTTOMLEFT", 0, UI.PAGE.FOOT)
    Client.method(link_fs, "SetWidth", inner_w)
    Client.method(link_fs, "SetText", "Full rules: tigerteam.gg/loot-system")
    lp_paint(link_fs, C.muted)

    Client.method(panel, "Hide")

    return {
        panel = panel,
        back_btn = back_btn,
        tabs = tabs,
        summary_fs = summary_fs,
        body_box = body_box,
        select = select_fn,
        topic_rows = topic_rows,
        paragraphs = paragraphs,
        checklist_btn = checklist_btn,
    }
end

local guide_topics = {
    ["Resize the guild hub"] = "Hub scale",
    ["Find a guild crafter"] = "Guild crafters",
    ["Claiming loot in raid"] = "Claim time",
    ["Wins, prized items, and disconnects"] = "Wins and disconnects",
    ["See the loot lists"] = "Loot lists",
    ["Running boss loot"] = "Boss loot",
    ["Practice in a raid"] = "Raid practice",
    ["Giving items and proxy claims"] = "Proxy claims",
    ["Offline winners and handoff"] = "Handoff",
    ["Raid lock and bench"] = "Bench",
    ["Share craft scans with Discord"] = "Craft scans",
    ["New drops and Legendaries"] = "New drops",
    ["What happens with an old version in raid"] = "Old versions",
    ["What the addon collects and sends"] = "Addon data",
    ["What the installer and uploader collect and send"] = "Installer data",
    ["Where data is stored and who sees it"] = "Data access",
    ["How long data is kept"] = "Retention",
    ["How to stop or request removal"] = "Data removal",
    ["Do I need a gear plan before raid?"] = "Gear plan",
    ["Can I claim loot in Discord?"] = "Discord claims",
    ["Wrong button or disconnect?"] = "Wrong choice",
    ["Free drops and recruit priority?"] = "Recruit priority",
}

local function guide_lines(gp, sec)
    if not sec then return {} end
    if gp.section == sec then return gp.items end
    local items, current = {}
    for _, entry in ipairs(sec.lines) do
        if entry.kind == "heading" then
            current = {id = entry.text, owner = sec.id, lines = {},
                text = guide_topics[entry.text] or entry.text}
            items[#items + 1] = current
        elseif current and entry.kind ~= "gap" then
            local lines = current.lines
            if entry.kind == "bullet_cont" then
                lines[#lines] = lines[#lines] .. " " .. entry.text
            else
                lines[#lines + 1] = entry.text
            end
        end
    end
    for i, item in ipairs(items) do item.action = function() gp.select(i) end end
    gp.section, gp.items = sec, items
    return items
end

local function render_guide_panel(gp, state, section_id, topic)
    if UI.is_officer_guide_section(section_id) and not UI.is_officer_mode(state) then section_id = "raiders" end
    local sec = find_guide_section(section_id)
    local items = guide_lines(gp, sec)
    topic = items[topic] and topic or 1


    local active_id = sec and sec.id or ""
    local show_all_tabs = UI.is_officer_mode(state)
    local visible_tabs = {}
    for i = 1, #gp.tabs do
        local tab = gp.tabs[i]
        if show_all_tabs or not tab.officer_only then
            visible_tabs[#visible_tabs + 1] = tab
        else
            Client.method(tab.button.button, "Hide")
        end
    end

    local tab_x = 0
    for i = 1, #visible_tabs do
        local tab = visible_tabs[i]
        Client.method(tab.button.button, "ClearAllPoints")
        Client.method(tab.button.button, "SetPoint", "TOPLEFT", gp.panel, "TOPLEFT", tab_x, UI.PAGE.HEAD_TAB_OFF)
        Client.method(tab.button.button, "Show")
        style_choice_button(tab.button, "segment", tab.id == active_id)
        tab_x = tab_x + (Client.method(tab.button.button, "GetWidth") or 0)
    end

    Client.method(gp.summary_fs, "SetText", short_text(sec and sec.summary or "", 90))

    for i, row in ipairs(gp.topic_rows) do
        local item = items[i]
        if item then
            item.selected = i == topic
            row:bind(item)
        else
            row:release()
        end
    end
    local lines = items[topic] and items[topic].lines or {}
    local last_para = nil
    for i, text in ipairs(gp.paragraphs) do
        Client.method(text, "SetText", lines[i] or "")
        Client.method(text, lines[i] and "Show" or "Hide")
        if lines[i] then last_para = text end
    end
    if gp.checklist_btn then
        local show_check = items[topic] and items[topic].id == "First raid checklist"
        if show_check then
            Client.method(gp.checklist_btn.button, "ClearAllPoints")
            if last_para then
                Client.method(gp.checklist_btn.button, "SetPoint", "TOPLEFT", last_para, "BOTTOMLEFT", 0, -10)
            else
                Client.method(gp.checklist_btn.button, "SetPoint", "TOPLEFT", gp.paragraphs[1], "TOPLEFT", 0, -6)
            end
            Client.method(gp.checklist_btn.button, "Show")
        else
            Client.method(gp.checklist_btn.button, "Hide")
        end
    end

    Client.method(gp.panel, "Show")
    return topic, active_id
end

local make_dropdown_trigger, make_menu_option, make_strategy_face_picker

local function build_settings_panel(api, parent, content_x, inner_w, on_action, hub_scale_api)
    local panel = Client.create_frame(api, "Frame", nil, parent)
    Client.method(panel, "SetPoint", "TOPLEFT", parent, "TOPLEFT", content_x, -UI.PAGE.TOP)
    Client.method(panel, "SetSize", inner_w, UI.PAGE.H)
    Client.method(panel, "Hide")

    local tab_bar = {}
    local TAB_SPECS = {{"general", "General", 84}, {"windows", "Windows & HUD", 124}, {"raid", "Raid Tools", 100}, {"advanced", "Advanced", 96}}
    local tx = 0
    for _, spec in ipairs(TAB_SPECS) do
        local tb = UI.make_view_tab(api, panel, spec[2], function() on_action("settings_tab", spec[1]) end)
        Client.method(tb.button, "SetPoint", "TOPLEFT", panel, "TOPLEFT", tx, UI.PAGE.HEAD_TAB_OFF)
        tx = tx + (Client.method(tb.button, "GetWidth") or spec[3])
        tab_bar[spec[1]] = tb
    end

    local scroll = Client.create_frame(api, "ScrollFrame", nil, panel)
    Client.method(scroll, "SetPoint", "TOPLEFT", panel, "TOPLEFT", -1, -(UI.PAGE.HEAD_UP - 1))
    Client.method(scroll, "SetPoint", "BOTTOMRIGHT", parent, "BOTTOMRIGHT", -14, 30)
    local content = Client.create_frame(api, "Frame", nil, scroll)
    Client.method(content, "SetSize", inner_w + 2, UI.raid_card_height() + 2)
    Client.method(scroll, "SetScrollChild", content)
    Client.method(scroll, "EnableMouseWheel", true)
    Client.method(scroll, "SetScript", "OnMouseWheel", function(self, delta)
        local offset = Client.method(self, "GetVerticalScroll") or 0
        local range = Client.method(self, "GetVerticalScrollRange") or 0
        Client.method(self, "SetVerticalScroll", math.max(0, math.min(range, offset - delta * 40)))
    end)
    local page_main = Client.create_frame(api, "Frame", nil, content)
    local page_pref = Client.create_frame(api, "Frame", nil, page_main)
    local page_windows = Client.create_frame(api, "Frame", nil, page_main)
    local page_raid = Client.create_frame(api, "Frame", nil, page_main)
    local page_adv = Client.create_frame(api, "Frame", nil, content)
    Client.method(page_main, "SetPoint", "TOPLEFT", content, "TOPLEFT", 1, -1)
    Client.method(page_main, "SetPoint", "BOTTOMRIGHT", content, "BOTTOMRIGHT", -1, 1)
    local general_height = 284
    local windows_height = 472
    Client.method(page_pref, "SetPoint", "TOPLEFT", page_main, "TOPLEFT", 0, 0)
    Client.method(page_pref, "SetSize", inner_w, general_height)
    Client.method(page_windows, "SetPoint", "TOPLEFT", page_main, "TOPLEFT", 0, 0)
    Client.method(page_windows, "SetSize", inner_w, windows_height)
    Client.method(page_raid, "SetPoint", "TOPLEFT", page_main, "TOPLEFT", 0, 0)
    Client.method(page_raid, "SetSize", inner_w, UI.raid_card_height())
    Client.method(page_adv, "SetPoint", "TOPLEFT", content, "TOPLEFT", 1, -1)
    Client.method(page_adv, "SetPoint", "BOTTOMRIGHT", content, "BOTTOMRIGHT", -1, 1)
    local target = page_pref
    local base_level = (Client.method(panel, "GetFrameLevel") or 1)

    local function card(y, h, x, width)
        local box = Client.create_frame(api, "Frame", nil, target)
        Client.method(box, "SetPoint", "TOPLEFT", target, "TOPLEFT", x or 0, -y)
        Client.method(box, "SetSize", width or 278, h)
        Client.method(box, "SetFrameLevel", base_level + 1)
        make_well(box)
        return box
    end

    local function section_title(card_frame, label)
        local fs = make_font(api, card_frame, "GameFontNormal", "LEFT")
        Client.method(fs, "SetPoint", "TOPLEFT", card_frame, "TOPLEFT", 8, -10)
        Client.method(fs, "SetText", label)
        return fs
    end

    local function action_button(label, action, x, y, width, host, arg)
        local owner = host or target
        local btn = make_button(api, owner, width, 24, label, "GameFontNormalSmall", function()
            on_action(action, arg)
        end)
        Client.method(btn.button, "SetFrameLevel", base_level + 3)
        Client.method(btn.button, "SetPoint", "TOPLEFT", owner, "TOPLEFT", x, -y)
        return btn
    end

    local function toggle_row(label, action, y, arg, x, width)
        local row_w = width or 262
        local btn = make_button(api, target, row_w, 28, label, "GameFontNormalSmall", function()
            on_action(action, arg)
        end)
        Client.method(btn.button, "SetFrameLevel", base_level + 3)
        Client.method(btn.button, "SetPoint", "TOPLEFT", target, "TOPLEFT", x or 8, -y)
        style_choice_button(btn, "row", false)
        Client.method(btn.label, "ClearAllPoints")
        Client.method(btn.label, "SetPoint", "LEFT", btn.button, "LEFT", 0, UI.label_drop(btn.label))
        Client.method(btn.label, "SetJustifyH", "LEFT")
        Client.safe_text_color(btn.label, unpack(C.ink))

        -- Sliding toggle switch inside a pixel-snapped 30x16 child frame with real 1px border edges.
        local switch_box = Client.create_frame(api, "Frame", nil, btn.button)
        Client.method(switch_box, "SetSize", 30, 16)
        Client.method(switch_box, "SetPoint", "RIGHT", btn.button, "RIGHT", 0, 0)
        local track = Client.safe_color_texture(switch_box, "BACKGROUND", unpack(C.control))
        if track then Client.method(track, "SetAllPoints", switch_box) end
        local track_border = add_border(switch_box, Client.channels(C.line, 0.95))
        local knob = Client.safe_color_texture(switch_box, "OVERLAY", unpack(C.mut))
        if knob then
            Client.method(knob, "SetSize", 10, 10)
            Client.method(knob, "SetPoint", "RIGHT", switch_box, "RIGHT", -17, 0)
        end

        -- Keep value FontString directly on btn.button for clean readability & test inspection.
        local value = make_font(api, btn.button, "GameFontNormalSmall", "RIGHT")
        Client.method(value, "SetPoint", "RIGHT", btn.button, "RIGHT", -44, UI.label_drop(value))
        Client.method(value, "SetWidth", 72)
        Client.method(value, "SetWordWrap", false)
        return {button = btn.button, label = btn.label, width = row_w, value = value, switch_box = switch_box, track_border = track_border, track = track, knob = knob}
    end

    local function style_toggle(row, state_text)
        local on = state_text == "On"
        local switched = on or state_text == "Off"
        local show_reason = not switched and row.width >= 200
        row.state = state_text
        Client.method(row.label, "SetWidth", row.width - (show_reason and 116 or 40))
        Client.method(row.value, "SetText", state_text)
        Client.method(row.value, show_reason and "Show" or "Hide")
        Client.method(row.value, "ClearAllPoints")
        Client.method(row.value, "SetWidth", switched and 72 or 160)
        Client.method(row.value, "SetPoint", "RIGHT", row.button, "RIGHT", switched and -44 or 0, UI.label_drop(row.value))
        Client.safe_text_color(row.value, unpack(on and C.ok or C.mut))
        if switched then
            set_border_color(row.track_border, unpack(on and C.brand or C.edge))
            set_bg_color(row.track, unpack(on and C.brand or C.control))
            Client.method(row.knob, "ClearAllPoints")
            Client.method(row.knob, "SetPoint", "RIGHT", row.switch_box, "RIGHT", on and -3 or -17, 0)
            set_bg_color(row.knob, unpack(on and C.dark or C.mut))
            Client.method(row.switch_box, "Show")
        else
            Client.method(row.switch_box, "Hide")
        end
    end

    local function module_toggle(row, enabled, on, reason)
        style_toggle(row, enabled and (on and "On" or "Off") or reason)
        Client.method(row.button, enabled and "Enable" or "Disable")
        Client.method(row.button, "SetAlpha", enabled and 1 or 0.45)
    end

    local function row_label(host, text, y, w)
        local fs = make_font(api, host, "GameFontHighlight", "LEFT")
        Client.apply_font(fs, T.type.body)
        Client.method(fs, "SetPoint", "TOPLEFT", host, "TOPLEFT", 8, -(y + 4))
        Client.method(fs, "SetWidth", w or 90)
        Client.method(fs, "SetWordWrap", false)
        Client.method(fs, "SetText", text)
        Client.safe_text_color(fs, unpack(C.ink))
        return fs
    end

    -- Group panel widgets in one table to stay well below Lua 5.1's 60-upvalue closure limit.
    local w = {}

    -- Tab 1: General (Loot and interface + Guild sharing + Flight paths, zero scrolling).
    local pref_card = card(0, 166)
    section_title(pref_card, "Loot and interface")
    w.auto_open = toggle_row("Auto-open on boss loot", "toggle_auto_open", 34)
    w.auto_close = toggle_row("Auto-close when done", "toggle_auto_close", 66)
    w.minimap = toggle_row("Show minimap button", "toggle_minimap", 98)
    w.alias = toggle_row("Use /tt if available", "toggle_tt", 130)

    local right_x = UI.PAGE.COLUMNS[2][1] + UI.PAGE.GAP
    w.desk_card = card(0, 134, right_x)
    section_title(w.desk_card, "Guild sharing")
    w.share_crafts = toggle_row("Share crafts with guild", "toggle_share_crafts", 34, nil, right_x + 8, 262)
    w.guild_wins = toggle_row("Announce loot wins in guild chat", "toggle_guild_wins", 66, nil, right_x + 8, 262)
    w.share_locks = toggle_row("Share lockouts with guild", "toggle_share_locks", 98, nil, right_x + 8, 262)

    w.flight_card = card(146, 134, right_x)
    section_title(w.flight_card, "Flight paths")
    w.flight_timer = toggle_row("Show flight timer", "toggle_flight_timer", 180, nil, right_x + 8, 262)
    w.flight_land_early = toggle_row("Show Land early button", "toggle_flight_land_early", 212, nil, right_x + 8, 262)
    w.flight_news = toggle_row("Offer WoW news", "toggle_flight_news", 244, nil, right_x + 8, 262)

    -- Tab 2: Windows & HUD (Layout and scale, HUD appearance, Strategy window, Raid trackers).
    target = page_windows
    local layout_card = card(0, 192, 0)
    section_title(layout_card, "Layout and scale")
    action_button("Move frames", "move_frames", 8, 32, 128, layout_card)
    w.lock_all_btn = action_button("Unlock all", "toggle_lock_all", 142, 32, 128, layout_card)
    local reset_all_btn = action_button("Reset positions", "reset_all_pos", 8, 60, 128, layout_card)
    local reset_all_confirm = make_confirm(api, reset_all_btn, function() on_action("reset_all_pos") end,
        {btn_w = 128, gap = 6, keep = "Keep positions", text = "Reset positions"})
    Client.method(reset_all_confirm.cover, "ClearAllPoints")
    Client.method(reset_all_confirm.cover, "SetPoint", "LEFT", reset_all_btn.button, "LEFT", 0, 0)
    Client.method(reset_all_confirm.cover, "EnableMouse", true)
    local reset_cover_bg = Client.safe_color_texture(reset_all_confirm.cover, "BACKGROUND", unpack(C.well))
    if reset_cover_bg then Client.method(reset_cover_bg, "SetAllPoints", reset_all_confirm.cover) end

    w.hub_scale = UI.make_slider(api, layout_card, {
        label = "Hub scale", x = 8, y = 94, width = 262, level = base_level + 2,
        min = 80, max = 140, step = 5, value = 100, default_tag = "Auto", fmt = "%d%%",
        well_tip = {"Hub scale", "Click to type a percentage. Right-click to fit your screen."},
        on_change = function(v) if hub_scale_api then hub_scale_api.set(v) end end,
        on_reset = function() if hub_scale_api then hub_scale_api.set(nil) end end,
    })
    local function sync_hub_scale()
        if not hub_scale_api then return end
        local pct, is_auto, lo, hi = hub_scale_api.state()
        w.hub_scale:set_value(pct, is_auto, lo, hi)
    end
    if hub_scale_api then hub_scale_api.bind(sync_hub_scale); sync_hub_scale() end

    w.raid_scale = UI.make_slider(api, layout_card, {
        label = "Raid windows scale", x = 8, y = 138, width = 262, level = base_level + 2,
        min = 80, max = 160, step = 5, value = 100, default_tag = "Auto", fmt = "%d%%",
        well_tip = {"Raid windows scale", "Click to type a percentage. Right-click to restore Auto."},
        on_change = function(v)
            on_action("raid_scale", v / 100)
            if Client.in_combat(api) then return false end
        end,
        on_reset = function() on_action("raid_scale", nil) end,
    })

    local appear_card = card(0, 192, right_x)
    section_title(appear_card, "HUD appearance")
    w.global_bg = UI.make_slider(api, appear_card, {
        label = "Global background", x = 8, y = 30, width = 262, level = base_level + 2,
        min = 0, max = 100, step = 5, value = UI.HUD_BG_DEFAULT, fmt = "%d%%",
        well_tip = {"Global HUD background", "Click to type a percentage. Right-click to reset to 75%."},
        on_change = function(v) on_action("hud_bg", v) end,
        on_reset = function() on_action("hud_bg", UI.HUD_BG_DEFAULT) end,
    })
    local bg_caption = make_font(api, appear_card, "GameFontDisableSmall", "LEFT")
    Client.method(bg_caption, "SetPoint", "TOPLEFT", appear_card, "TOPLEFT", 8, -70)
    Client.method(bg_caption, "SetWidth", 262)
    Client.method(bg_caption, "SetWordWrap", true)
    Client.method(bg_caption, "SetText", "Fades tracker backgrounds. Text, icons, and bars stay sharp.")
    Client.safe_text_color(bg_caption, unpack(C.mut))
    w.use_global_btn = action_button("Use global on all", "reset_hud_overrides", 8, 98, 152, appear_card)
    row_label(appear_card, "HUD font", 128, 90)
    w.hud_face = make_strategy_face_picker(api, appear_card, 104, 128, 166, false, base_level + 4, function(path)
        on_action("hud_font", path)
    end, UI.PAGE.ACTION_H)
    row_label(appear_card, "Text outline", 158, 90)
    w.outline_btns = {}
    local OUTLINE_SPECS = {{"auto", "Auto", 104, 50}, {"always", "Always", 156, 56}, {"none", "Shadow", 214, 56}}
    for _, spec in ipairs(OUTLINE_SPECS) do
        w.outline_btns[spec[1]] = action_button(spec[2], "hud_outline", spec[3], 158, spec[4], appear_card, spec[1])
    end

    local bottom_y = 200
    local strat_card = card(bottom_y, 202, 0)
    section_title(strat_card, "Strategy window")
    w.strat_reset_btn = action_button("Reset", "strategy_reset", 210, 4, 60, strat_card)
    w.strat_scale = UI.make_slider(api, strat_card, {
        label = "Window scale", x = 8, y = 34, width = 262, level = base_level + 2,
        min = 80, max = 160, step = 5, value = 100, fmt = "%d%%",
        on_change = function(v) on_action("strategy_scale", v / 100) end,
        on_reset = function() on_action("strategy_scale", 1) end,
    })
    w.strat_bg = UI.make_slider(api, strat_card, {
        label = "Background", x = 8, y = 78, width = 262, level = base_level + 2,
        min = 0, max = 100, step = 5, value = UI.HUD_BG_DEFAULT, default_tag = "Global", fmt = "%d%%",
        on_change = function(v) on_action("window_bg", "strategy", v) end,
        on_reset = function() on_action("window_bg", "strategy", nil) end,
    })
    w.strat_px = UI.make_slider(api, strat_card, {
        label = "Text size", x = 8, y = 122, width = 262, level = base_level + 2,
        min = UI.STRATEGY_FONT_MIN, max = UI.STRATEGY_FONT_MAX, step = 1, value = UI.STRATEGY_FONT_DEFAULT, fmt = "%d px",
        on_change = function(v) on_action("strategy_look", "px_set", v) end,
        on_reset = function() on_action("strategy_look", "px_set", UI.STRATEGY_FONT_DEFAULT) end,
    })
    w.strat_font_label = row_label(strat_card, "Font", 166, 90)
    w.strat_face = make_strategy_face_picker(api, strat_card, 104, 166, 166, true, base_level + 4, function(path)
        on_action("strategy_look", "face_select", path)
    end, UI.PAGE.ACTION_H, {include_global = true, global_label = "Use global"})

    local trackers_card = card(bottom_y, 268, right_x)
    section_title(trackers_card, "Raid trackers")
    w.cd_bg = UI.make_slider(api, trackers_card, {
        label = "Cooldown bars", x = 8, y = 32, width = 262, level = base_level + 2,
        min = 0, max = 100, step = 5, value = UI.HUD_BG_DEFAULT, default_tag = "Global", fmt = "%d%%",
        on_change = function(v) on_action("window_bg", "cooldowns", v) end,
        on_reset = function() on_action("window_bg", "cooldowns", nil) end,
    })
    w.cd_choose_btn = action_button("Choose spells", "choose_cooldowns", 8, 72, 112, trackers_card)
    w.cd_reset_btn = action_button("Reset size", "reset_cooldowns_size", 126, 72, 92, trackers_card)
    w.timers_bg = UI.make_slider(api, trackers_card, {
        label = "Raid timers", x = 8, y = 104, width = 262, level = base_level + 2,
        min = 0, max = 100, step = 5, value = UI.HUD_BG_DEFAULT, default_tag = "Global", fmt = "%d%%",
        on_change = function(v) on_action("window_bg", "timers", v) end,
        on_reset = function() on_action("window_bg", "timers", nil) end,
    })
    w.totems_bg = UI.make_slider(api, trackers_card, {
        label = "Totem window", x = 8, y = 148, width = 262, level = base_level + 2,
        min = 0, max = 100, step = 5, value = UI.HUD_BG_DEFAULT, default_tag = "Global", fmt = "%d%%",
        on_change = function(v) on_action("window_bg", "totems", v) end,
        on_reset = function() on_action("window_bg", "totems", nil) end,
    })
    w.totems_reset_btn = action_button("Reset size", "reset_totems_size", 8, 188, 92, trackers_card)
    w.lead_bg = UI.make_slider(api, trackers_card, {
        label = "Lead bar", x = 8, y = 220, width = 262, level = base_level + 2,
        min = 0, max = 100, step = 5, value = UI.HUD_BG_DEFAULT, default_tag = "Global", fmt = "%d%%",
        on_change = function(v) on_action("window_bg", "lead_bar", v) end,
        on_reset = function() on_action("window_bg", "lead_bar", nil) end,
    })

    -- Brief C.brandHover border flash when a floating HUD gear button routes into Windows & HUD.
    local FLASH_TARGETS = {
        strategy = {frame = strat_card, y = bottom_y},
        cooldowns = {frame = trackers_card, y = bottom_y},
        timers = {frame = trackers_card, y = bottom_y},
        totems = {frame = trackers_card, y = bottom_y},
        lead_bar = {frame = trackers_card, y = bottom_y},
        layout = {frame = layout_card, y = 0},
        appearance = {frame = appear_card, y = 0},
    }
    local active_flash_card
    local function clear_card_flash()
        if not active_flash_card then return end
        local f = active_flash_card
        active_flash_card = nil
        Client.method(f, "SetScript", "OnUpdate", nil)
        if f.qmSurface and f.qmSurface.border then
            set_border_color(f.qmSurface.border, unpack(C.stroke))
        end
    end
    local function focus_window_card(key)
        clear_card_flash()
        local hit = FLASH_TARGETS[key]
        if not hit or not hit.frame then return end
        local range = Client.method(scroll, "GetVerticalScrollRange") or 0
        Client.method(scroll, "SetVerticalScroll", math.max(0, math.min(range, hit.y)))
        local f = hit.frame
        if f.qmSurface and f.qmSurface.border then
            set_border_color(f.qmSurface.border, unpack(C.brandHover))
            active_flash_card = f
            local elapsed_sum = 0
            Client.method(f, "SetScript", "OnUpdate", function(_, dt)
                elapsed_sum = elapsed_sum + (dt or 0)
                if elapsed_sum >= 0.6 then clear_card_flash() end
            end)
        end
    end
    Client.method(page_windows, "HookScript", "OnHide", function()
        w.hud_face:hide()
        w.strat_face:hide()
        clear_card_flash()
    end)

    -- Tab 3: Raid Tools. One switch per module on the left; Behavior on the right.
    target = page_raid
    local module_h = 36 + #Store.MODULES * 32
    local check_y = module_h + UI.PAGE.GAP
    local raid_card = card(0, module_h)
    local check_card = card(check_y, 168)
    local behavior_card = card(0, 272, right_x)
    section_title(raid_card, "Raid tools")
    local module_hint = make_font(api, raid_card, "GameFontDisableSmall", "RIGHT")
    Client.method(module_hint, "SetPoint", "TOPRIGHT", raid_card, "TOPRIGHT", -12, -10)
    Client.method(module_hint, "SetWidth", 148)
    Client.method(module_hint, "SetText", "Turn raid tools on or off")
    Client.safe_text_color(module_hint, unpack(C.mut))
    w.module_rows = {}
    for i, module in ipairs(Store.MODULES) do
        local short = (module.label:match("^[^%(]+") or module.label):gsub("%s+$", "")
        w.module_rows[i] = toggle_row(short, "toggle_module", 28 + (i - 1) * 32, module.name)
        local tip_text = module.label
        Client.method(w.module_rows[i].button, "HookScript", "OnEnter", function(self)
            Client.strategy_tooltip(api, self, tip_text)
        end)
        Client.method(w.module_rows[i].button, "HookScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    end
    local options_y = 36
    section_title(behavior_card, "Behavior")
    w.strategy_auto = toggle_row("Auto-open boss strategy", "strategy_auto", options_y, nil, 294, 262)
    w.fight_time = toggle_row("Show the fight time", "fight_time", options_y + 32, nil, 294, 262)
    w.combat_log = toggle_row("Auto-log", "combat_log", options_y + 64, nil, 294, 262)
    w.cd_interrupts = toggle_row("Show interrupts", "cd_interrupts", options_y + 96, nil, 294, 134)
    action_button("Choose cooldowns", "choose_cooldowns", 434, options_y + 98, 122)
    w.accept_inv = toggle_row("Accept guild invites", "accept_invites", options_y + 128, nil, 294, 262)
    w.setup = action_button("Groups", "open_setup", 294, options_y + 164, 126)
    w.finish = action_button("End raid", "end_raid", 430, options_y + 164, 126)
    UI.confirm_raid_end(api, w.finish, on_action)
    local windows_link = make_flat_button(api, target, 262, 24, "Window layout and opacity", function()
        on_action("settings_tab", "windows")
    end, "LEFT")
    Client.method(windows_link.button, "SetFrameLevel", base_level + 3)
    Client.method(windows_link.button, "SetPoint", "TOPLEFT", target, "TOPLEFT", 294, -(options_y + 200))
    Client.safe_text_color(windows_link.label, unpack(C.brandHover))
    windows_link.rest = C.brandHover

    section_title(check_card, "Pull checks and notices")
    w.check_on_ready = toggle_row("Pull check on ready check", "check_on_ready", check_y + 32)
    w.check_popup = toggle_row("Show pull check", "check_popup", check_y + 64)
    w.last_pull_notice = toggle_row("Show last pull notice", "last_pull_notice", check_y + 96)
    w.show_totem = toggle_row("Show totem window", "show_totem_box", check_y + 128)

    target = page_adv
    local hint = make_font(api, page_adv, "GameFontDisableSmall", "RIGHT")
    Client.method(hint, "SetPoint", "TOPRIGHT", page_adv, "TOPRIGHT", 0, -6)
    Client.method(hint, "SetWidth", 240)
    Client.method(hint, "SetText", "Most members never need these.")
    Client.safe_text_color(hint, unpack(C.mut))
    local link_card = card(30, 170)
    local link_title = section_title(link_card, "Link by hand")
    Client.method(link_title, "SetWidth", 262)
    w.link_status = make_font(api, link_card, "GameFontHighlightSmall", "LEFT")
    Client.method(w.link_status, "SetPoint", "TOPLEFT", link_card, "TOPLEFT", 8, -29)
    Client.method(w.link_status, "SetWidth", 262)
    Client.method(w.link_status, "SetWordWrap", true)
    local install_label = make_font(api, link_card, "GameFontDisableSmall", "LEFT")
    Client.method(install_label, "SetPoint", "TOPLEFT", link_card, "TOPLEFT", 8, -56)
    Client.method(install_label, "SetWidth", 66)
    Client.method(install_label, "SetText", "Install ID:")
    Client.safe_text_color(install_label, unpack(C.mut))
    -- The install ID is a box that the member can select and copy, so nobody
    -- retypes it. A change to the text is put back at once.
    w.install_box = Client.create_search_box(api, link_card)
    w.install_text = ""
    if w.install_box then
        Client.method(w.install_box, "SetPoint", "TOPLEFT", link_card, "TOPLEFT", 80, -51)
        Client.method(w.install_box, "SetSize", 190, 24)
        Client.method(w.install_box, "SetMaxBytes", 128)
        Client.method(w.install_box, "EnableMouse", true)
        local fill = Client.safe_color_texture(w.install_box, "BACKGROUND", Client.channels(C.dark, 0.98))
        if fill then Client.method(fill, "SetAllPoints", w.install_box) end
        add_border(w.install_box, Client.channels(C.line, 0.96, 1))
        Client.method(w.install_box, "SetScript", "OnEditFocusGained", function(self) Client.method(self, "HighlightText") end)
        Client.method(w.install_box, "SetScript", "OnTextChanged", function(self)
            if Client.method(self, "GetText") ~= w.install_text then
                Client.method(self, "SetText", w.install_text)
                Client.method(self, "HighlightText")
            end
        end)
    end
    w.install_fallback = make_font(api, link_card, "GameFontHighlightSmall", "LEFT")
    Client.method(w.install_fallback, "SetPoint", "TOPLEFT", link_card, "TOPLEFT", 80, -56)
    Client.method(w.install_fallback, "SetWidth", 190)
    local manual_steps = make_font(api, link_card, "GameFontDisableSmall", "LEFT")
    Client.method(manual_steps, "SetPoint", "TOPLEFT", link_card, "TOPLEFT", 8, -82)
    Client.method(manual_steps, "SetWidth", 262)
    Client.method(manual_steps, "SetWordWrap", true)
    Client.method(manual_steps, "SetText", "On your PC, run qm-installer orders bind and paste the Install ID. Then select Link by hand and paste the result.")
    Client.safe_text_color(manual_steps, unpack(C.mut))
    w.manual = action_button("Link by hand", "orders_manual", 8, 162, 154)

    -- Card 2: Practice and testing
    local test_card = card(30, 170, 286)
    section_title(test_card, "Practice and testing")
    w.practice_hint = make_font(api, test_card, "GameFontDisableSmall", "LEFT")
    Client.method(w.practice_hint, "SetPoint", "TOPLEFT", test_card, "TOPLEFT", 8, -130)
    Client.method(w.practice_hint, "SetWidth", 262)
    Client.safe_text_color(w.practice_hint, unpack(C.mut))

    local half_w = 127
    action_button("Try raider window", "demo_raider", 294, 62, half_w)
    action_button("Loot master demo", "demo_lm", 294 + half_w + 8, 62, half_w)
    w.dry_run = action_button("Raid dry run", "live_test", 294, 94, half_w)
    w.dry_run_hint = make_font(api, test_card, "GameFontHighlightSmall", "LEFT")
    Client.method(w.dry_run_hint, "SetPoint", "TOPLEFT", test_card, "TOPLEFT", 143, -62)
    Client.method(w.dry_run_hint, "SetWidth", 127)
    Client.safe_text_color(w.dry_run_hint, unpack(C.mut))
    w.practice = toggle_row("Practice loot", "toggle_practice", 130, nil, 294, 262)

    -- Card 3: Diagnostics
    local diag_card = card(208, 104)
    section_title(diag_card, "Diagnostics")
    local diag_sub = make_font(api, diag_card, "GameFontDisableSmall", "LEFT")
    Client.method(diag_sub, "SetPoint", "TOPLEFT", diag_card, "TOPLEFT", 8, -29)
    Client.method(diag_sub, "SetWidth", 262)
    Client.method(diag_sub, "SetText", "Show addon, sync, and profession scan status in your chat.")
    Client.safe_text_color(diag_sub, unpack(C.mut))
    action_button("Run diagnostics", "diagnostic", 8, 274, 134)

    w.demo_rows = {w.strategy_auto, w.check_popup, w.check_on_ready, w.last_pull_notice,
        w.combat_log, w.accept_inv, w.show_totem, w.cd_interrupts, w.fight_time, w.practice}
    w.demo_controls = {w.strategy_auto.button, w.check_popup.button, w.check_on_ready.button,
        w.last_pull_notice.button, w.combat_log.button, w.accept_inv.button, w.show_totem.button,
        w.cd_interrupts.button, w.fight_time.button, w.practice.button, w.dry_run.button}
    w.pages = {main = page_main, pref = page_pref, windows = page_windows, raid = page_raid, adv = page_adv}
    w.sync_hub_scale = sync_hub_scale
    w.focus_window_card = focus_window_card

    local previous_tab
    local function set_button_enabled(btn, on)
        Client.method(btn.button, on and "Enable" or "Disable")
        Client.method(btn.button, "SetAlpha", on and 1 or 0.45)
    end
    local function render(prefs, extra, advanced, id, tab, raid)
        w.finish:set_raid(raid)
        local active_tab = advanced and "advanced" or (tab == "raid" and "raid" or (tab == "windows" and "windows" or "general"))
        if active_tab ~= previous_tab then
            local tab_h = active_tab == "raid" and UI.raid_card_height()
                or active_tab == "windows" and windows_height
                or active_tab == "advanced" and 316
                or general_height
            Client.method(content, "SetHeight", tab_h + 2)
            Client.method(scroll, "SetVerticalScroll", 0)
            previous_tab = active_tab
        end
        for key, tb in pairs(tab_bar) do style_choice_button(tb, "segment", active_tab == key) end
        local is_adv = active_tab == "advanced"
        Client.method(w.pages.main, is_adv and "Hide" or "Show")
        Client.method(w.pages.adv, is_adv and "Show" or "Hide")
        if not is_adv then
            Client.method(w.pages.pref, active_tab == "general" and "Show" or "Hide")
            Client.method(w.pages.windows, active_tab == "windows" and "Show" or "Hide")
            Client.method(w.pages.raid, active_tab == "raid" and "Show" or "Hide")
        end

        local orders, live = extra.orders, extra.run_mode == "live"
        local linked = orders and orders.binding_id
        local demo = extra.run_mode == "demo_lm" or extra.run_mode == "demo_raider"
        local status = demo and "Exit demo to link work orders." or not orders and "This addon version does not support work orders." or not live and "Exit practice to use work orders." or linked and (extra.orders_auto and "Linked by the Tiger app. Nothing to do here." or "Linked by hand.") or "Linking with the Tiger app. This finishes by itself after your next login or reload."
        Client.method(w.link_status, "SetText", status)
        if not orders or not live then Client.safe_text_color(w.link_status, unpack(C.mut))
        elseif not linked then Client.safe_text_color(w.link_status, unpack(C.warn))
        elseif extra.orders_auto then Client.safe_text_color(w.link_status, unpack(C.ok))
        else Client.safe_text_color(w.link_status, unpack(C.ink)) end
        w.install_text = id or ""
        if w.install_box then
            if Client.method(w.install_box, "GetText") ~= w.install_text then Client.method(w.install_box, "SetText", w.install_text) end
            Client.method(w.install_fallback, "SetText", "")
        else
            Client.method(w.install_fallback, "SetText", w.install_text)
        end
        Client.method(w.manual.label, "SetText", linked and "Import by hand" or "Link by hand")
        Client.method(w.manual.button, orders and live and "Show" or "Hide")

        for i, module in ipairs(Store.MODULES) do
            style_toggle(w.module_rows[i], Store.module_enabled(extra.module_db, module.name) and "On" or "Off")
        end
        Client.method(w.combat_log.button, "Enable")
        Client.method(w.combat_log.button, "SetAlpha", 1)

        local strategy_on = Store.module_enabled(extra.module_db, "strategy")
        local timers_on = Store.module_enabled(extra.module_db, "timers")
        local cds_on = Store.module_enabled(extra.module_db, "cooldowns")
        local groups_on = Store.module_enabled(extra.module_db, "groups")
        local lead_on = Store.module_enabled(extra.module_db, "lead_bar")
        local pc_on = Store.module_enabled(extra.module_db, "pull_check")
        local recap_on = Store.module_enabled(extra.module_db, "recap")

        -- Windows & HUD controls.
        Client.method(w.lock_all_btn.label, "SetText", extra.hud_any_unlocked and "Lock all" or "Unlock all")
        w.sync_hub_scale()
        local r_scale = math.floor(UI.raid_window_scale(api, prefs) * 100 + 0.5)
        w.raid_scale:set_value(r_scale, prefs.raid_scale == nil)
        local global_bg = UI.effective_hud_bg(prefs, nil)
        w.global_bg:set_value(global_bg, false)
        set_button_enabled(w.use_global_btn, UI.has_hud_bg_overrides(prefs))
        w.hud_face:refresh(prefs.font_face)
        local outline_mode = prefs.hud_outline or "auto"
        for key, btn in pairs(w.outline_btns) do
            style_choice_button(btn, "tab", outline_mode == key)
        end

        local wbg = type(prefs.window_bg) == "table" and prefs.window_bg or {}
        local look = extra.strategy_look
        w.strat_scale:set_value(look and look.scale or 100, false)
        w.strat_bg:set_value(UI.effective_hud_bg(prefs, "strategy"), wbg.strategy == nil)
        w.strat_px:set_value(look and look.px or UI.STRATEGY_FONT_DEFAULT, false)
        w.strat_face:refresh(look and look.face or nil)
        if not strategy_on then w.strat_face:hide() end
        set_button_enabled(w.strat_reset_btn, strategy_on)
        w.strat_scale:set_enabled(strategy_on)
        w.strat_bg:set_enabled(strategy_on)
        w.strat_px:set_enabled(strategy_on)
        Client.method(w.strat_font_label, "SetAlpha", strategy_on and 1 or 0.45)
        set_button_enabled(w.strat_face.trigger, strategy_on)

        w.cd_bg:set_value(UI.effective_hud_bg(prefs, "cooldowns"), wbg.cooldowns == nil)
        w.cd_bg:set_enabled(cds_on)
        set_button_enabled(w.cd_choose_btn, cds_on)
        set_button_enabled(w.cd_reset_btn, cds_on)

        w.timers_bg:set_value(UI.effective_hud_bg(prefs, "timers"), wbg.timers == nil)
        w.timers_bg:set_enabled(timers_on)

        local totems_active = groups_on and prefs.show_totem_box ~= false
        w.totems_bg:set_value(UI.effective_hud_bg(prefs, "totems"), wbg.totems == nil)
        w.totems_bg:set_enabled(totems_active)
        set_button_enabled(w.totems_reset_btn, totems_active)

        w.lead_bg:set_value(UI.effective_hud_bg(prefs, "lead_bar"), wbg.lead_bar == nil)
        w.lead_bg:set_enabled(lead_on)

        if active_tab == "windows" and extra.settings_focus then
            w.focus_window_card(extra.settings_focus)
        end

        -- Raid Tools behavior and General toggles.
        module_toggle(w.strategy_auto, strategy_on, prefs.strategy_auto_open ~= false, "Boss strategy is off")
        module_toggle(w.fight_time, timers_on, prefs.show_fight_time ~= false, "Raid timers are off")
        module_toggle(w.cd_interrupts, cds_on, prefs.cd_interrupts == true, "Cooldown bars are off")
        style_toggle(w.alias, prefs.disable_tt and "Off" or "On")
        style_toggle(w.combat_log, prefs.auto_combat_log == true and "On" or "Off")
        module_toggle(w.check_on_ready, pc_on, prefs.check_on_ready ~= false, "Pull check is off")
        module_toggle(w.check_popup, pc_on, prefs.check_popup ~= false, "Pull check is off")
        module_toggle(w.last_pull_notice, recap_on, extra.last_pull_notice == true, "Fight recap is off")
        Client.method(w.setup.button, groups_on and "Enable" or "Disable")
        module_toggle(w.show_totem, groups_on, prefs.show_totem_box ~= false, "Raid groups are off")
        module_toggle(w.accept_inv, groups_on, prefs.accept_guild_invites == true, "Raid groups are off")
        style_toggle(w.auto_open, prefs.auto_open and "On" or "Off")
        style_toggle(w.auto_close, prefs.auto_close and "On" or "Off")
        style_toggle(w.minimap, prefs.minimap.hide and "Off" or "On")
        local flight_timer_on = prefs.flight_timer ~= false
        style_toggle(w.flight_timer, flight_timer_on and "On" or "Off")
        module_toggle(w.flight_land_early, flight_timer_on, prefs.flight_land_early ~= false, "Flight timer is off")
        style_toggle(w.flight_news, prefs.flight_news == false and "Off" or "On")
        local sharing = extra.craft_session and extra.craft_session.own.share_crafts
        local craft_off = (extra.run_mode == "demo_lm" or extra.run_mode == "demo_raider") and "Off in demo"
            or (extra.run_mode == "live_test" and "Off in a test raid")
            or (extra.run_mode ~= "live" and "Off in practice" or "Not loaded yet")
        style_toggle(w.share_crafts, extra.craft_session and (sharing and "On" or "Off") or craft_off)
        local desk_live = extra.desk_live == true and not demo
        local desk_off = demo and "Off in demo" or "Not loaded yet"
        style_toggle(w.guild_wins, desk_live and (extra.desk_guild_wins ~= false and "On" or "Off") or desk_off)
        style_toggle(w.share_locks, desk_live and (extra.desk_share_locks == true and "On" or "Off") or desk_off)
        Client.method(w.guild_wins.button, desk_live and "Enable" or "Disable")
        Client.method(w.guild_wins.button, "SetAlpha", desk_live and 1 or 0.45)
        Client.method(w.share_locks.button, desk_live and "Enable" or "Disable")
        Client.method(w.share_locks.button, "SetAlpha", desk_live and 1 or 0.45)
        style_toggle(w.practice, extra.practice_loot and "On" or "Off")
        Client.method(w.practice_hint, "SetText", demo and "Exit demo to use practice and testing." or extra.live_loot_busy or "Never changes real standings or saved data.")
        if demo then
            for _, row in ipairs(w.demo_rows) do style_toggle(row, "Off in demo") end
            for _, control in ipairs(w.demo_controls) do
                Client.method(control, "Disable")
                Client.method(control, "SetAlpha", 0.45)
            end
        else
            Client.method(w.practice.button, "Enable")
            Client.method(w.practice.button, "SetAlpha", 1)
            Client.method(w.dry_run.button, "Enable")
            Client.method(w.dry_run.button, "SetAlpha", 1)
        end
        local running = extra.run_mode == "live_test"
        Client.method(w.dry_run.label, "SetText", running and "Exit dry run" or "Run live raid dry run")
        local info = extra.roster_info
        local hint_text = ""
        if not running then
            if not info or not info.in_raid then
                hint_text = "Join a raid to run a dry run."
            elseif not extra.active_writer then
                hint_text = "Only available to the active loot master."
            end
        end
        Client.method(w.dry_run_hint, "SetText", hint_text)
        Client.method(panel, "Show")
    end

    panel.cards = {layout = layout_card, appearance = appear_card, strategy = strat_card, trackers = trackers_card}
    panel.sliders = {
        hub_scale = w.hub_scale, raid_scale = w.raid_scale,
        global_bg = w.global_bg, strategy_scale = w.strat_scale,
        strategy_bg = w.strat_bg, strategy_px = w.strat_px,
        cooldowns_bg = w.cd_bg, timers_bg = w.timers_bg,
        totems_bg = w.totems_bg, lead_bar_bg = w.lead_bg,
    }
    panel.hud_face_picker = w.hud_face
    panel.strat_face_picker = w.strat_face
    panel.outline_btns = w.outline_btns
    return panel, render
end

local CRAFT_LIST_ROWS = math.floor((UI.PAGE.BOX_END - 82 - 21) / 25)
local CRAFT_DETAIL_CRAFTERS = 6
local CRAFT_DETAIL_RECIPES = 8
local CRAFT_DETAIL_PROFS = 6
local CRAFT_DETAIL_REAGENTS = 8
local CRAFT_DETAIL_HEIGHT = UI.PAGE.BOX_END - 82
local RECIPE_ORDER_FOOTER = 38
local CRAFTS_PANEL_HEIGHT = UI.PAGE.H
local CATEGORY_MENU_MAX = 10
local PROF_MENU_MAX = 13

-- The caret: one chevron image for every dropdown and sort mark. It points down; "open" flips it up.
local CARET_PATH = "Interface\\AddOns\\TigerQuartermaster\\Media\\caret"
local function set_caret(tex, open)
    Client.method(tex, "SetTexCoord", 0, 1, open and 1 or 0, open and 0 or 1)
end
local function set_caret_color(tex, r, g, b, a)
    Client.method(tex, "SetVertexColor", r, g, b, a or 1)
end
local function make_caret(parent, size)
    local tex = Client.safe_icon_texture(parent, "OVERLAY")
    if not tex then return nil end
    Client.method(tex, "SetTexture", CARET_PATH)
    Client.method(tex, "SetSize", size or 10, size or 10)
    set_caret(tex, false)
    set_caret_color(tex, Client.channels(C.mut))
    return tex
end
local function make_icon(parent, name, size)
    local tex = Client.safe_icon_texture(parent, "OVERLAY")
    Client.method(tex, "SetTexture", "Interface\\AddOns\\TigerQuartermaster\\Media\\" .. name)
    Client.method(tex, "SetSize", size or 14, size or 14)
    Client.method(tex, "SetPoint", "CENTER", parent, "CENTER", 0, 0)
    Client.method(tex, "SetVertexColor", unpack(C.mut))
    return tex
end
local function style_craft_control(btn, active, disabled, accent_kind)
    local act = active == true
    if accent_kind == "cell" then
        Client.apply_font(btn.label, T.type.body, act, true)
    else
        Client.apply_font(btn.label, T.type.action, false, true)
    end
    if btn.underline then Client.method(btn.underline, "Hide") end
    if disabled then
        set_bg_color(btn.bg, Client.channels(C.base, 0.92))
        set_border_color(btn.border, Client.channels(C.control, 0.72))
        if btn.hover then set_bg_color(btn.hover, Client.channels(C.white, 0)) end
        Client.safe_text_color(btn.label, unpack(C.mut))
        if btn.arrow then set_caret_color(btn.arrow, Client.channels(C.edge)) end
    elseif active and accent_kind == "online" then
        set_bg_color(btn.bg, Client.channels(C.ready, 0.98))
        set_border_color(btn.border, unpack(C.ok))
        if btn.hover then set_bg_color(btn.hover, Client.channels(C.white, T.alpha.hover)) end
        Client.safe_text_color(btn.label, unpack(C.ok))
    elseif active then
        set_bg_color(btn.bg, unpack(C.sel))
        set_border_color(btn.border, unpack(C.brand))
        if btn.hover then set_bg_color(btn.hover, Client.channels(C.white, 0)) end
        Client.safe_text_color(btn.label, unpack(C.selInk))
        if btn.arrow then set_caret_color(btn.arrow, Client.channels(C.selInk)) end
    else
        set_bg_color(btn.bg, unpack(C.control))
        set_border_color(btn.border, unpack(C.controlEdge))
        if btn.hover then set_bg_color(btn.hover, Client.channels(C.white, T.alpha.hover)) end
        Client.safe_text_color(btn.label, unpack(C.ink))
        if btn.arrow then set_caret_color(btn.arrow, Client.channels(C.mut)) end
    end
end

local function style_menu_item(btn, active, empty)
    set_border_color(btn.border, Client.channels(C.black, 0))
    set_border_color(btn.glow, Client.channels(C.black, 0))
    if active then
        set_bg_color(btn.bg, unpack(C.sel))
        if btn.hover then set_bg_color(btn.hover, Client.channels(C.white, 0)) end
        Client.safe_text_color(btn.label, unpack(C.selInk))
    elseif empty then
        set_bg_color(btn.bg, Client.channels(C.panel, 0.98))
        if btn.hover then set_bg_color(btn.hover, Client.channels(C.white, 0)) end
        Client.safe_text_color(btn.label, unpack(C.mut))
    else
        set_bg_color(btn.bg, Client.channels(C.panel, 0.98))
        if btn.hover then set_bg_color(btn.hover, Client.channels(C.white, T.alpha.hover)) end
        Client.safe_text_color(btn.label, unpack(C.ink))
    end
end

local function recipe_display_rgb(api, recipe)
    if type(recipe) == "table" and (recipe.item_id or recipe.item_name) then
        local q = Client.get_item_quality(api, recipe.item_id, recipe.item_name)
        if type(q) == "number" and QUALITY_COLORS[q] then
            if q == 1 then return Client.channels(C.ink) end
            return quality_rgb(q)
        end
    end
    return Client.channels(C.warn)
end

local function set_recipe_icon_display(api, tex, border, recipe)
    if not tex then return end
    local icon = Client.get_recipe_icon(api, recipe)
    local r, g, b = recipe_display_rgb(api, recipe)
    if icon then
        set_border_color(border, r * 0.80, g * 0.80, b * 0.80, 0.90)
    else
        icon = "Interface\\Icons\\INV_Misc_QuestionMark"
        set_border_color(border, Client.channels(C.line, 0.85))
    end
    if tex._qm_icon == icon then return end
    if icon and type(tex.SetTexture) == "function" then
        local ok = pcall(tex.SetTexture, tex, icon)
        if ok then tex._qm_icon = icon; return end
    end
    if type(tex.SetColorTexture) == "function" then
        tex._qm_icon = nil
        pcall(tex.SetColorTexture, tex, Client.channels(C.control, 0.96))
    end
end

make_dropdown_trigger = function(api, parent, x, y, w, h, initial_text, on_click)
    local btn = make_button(api, parent, w, h, initial_text, "GameFontNormalSmall", on_click)
    Client.method(btn.button, "SetPoint", "TOPLEFT", parent, "TOPLEFT", x, -y)
    Client.method(btn.label, "ClearAllPoints")
    Client.method(btn.label, "SetPoint", "LEFT", btn.button, "LEFT", T.pad.buttonX, UI.label_drop(btn.label, true))
    Client.method(btn.label, "SetJustifyH", "LEFT")
    Client.method(btn.label, "SetWidth", w - 32)
    Client.apply_font(btn.label, T.type.body)
    Client.method(btn.label, "SetWordWrap", false)
    add_hover(btn)
    local arrow = make_caret(btn.button, 10)
    Client.method(arrow, "SetPoint", "RIGHT", btn.button, "RIGHT", -7, 0)
    btn.arrow = arrow
    return btn
end

local function add_menu_hover(item)
    set_bg_color(item.hover, Client.channels(C.white, T.alpha.hover))
end

make_menu_option = function(api, parent, w, h, x, y, label_text, font, on_click)
    local item = make_button(api, parent, w, h, label_text, font or "GameFontNormalSmall", on_click)
    add_menu_hover(item)
    Client.method(item.button, "SetPoint", "TOPLEFT", parent, "TOPLEFT", x, -y)
    Client.method(item.label, "ClearAllPoints")
    Client.method(item.label, "SetPoint", "LEFT", item.button, "LEFT", 8, UI.label_drop(item.label))
    Client.method(item.label, "SetJustifyH", "LEFT")
    Client.method(item.label, "SetWidth", w - 14)
    Client.method(item.label, "SetWordWrap", false)
    return item
end

make_strategy_face_picker = function(api, parent, x, y, width, upwards, level, on_select, height, opts)
    opts = opts or {}
    local include_global = opts.include_global == true
    local global_label = opts.global_label or "Use global"
    local picker = {scroll = 0, rows = {}}
    local list = Client.create_frame(api, "Frame", nil, parent)
    picker.list = list
    picker.trigger = make_dropdown_trigger(api, parent, x, y, width, height or 22, "", function()
        local open = Client.method(list, "IsShown") == true
        if not open then picker.scroll = 0; picker:refresh(picker.face) end
        Client.method(list, open and "Hide" or "Show")
    end)
    Client.method(picker.trigger.button, "SetFrameLevel", level)
    Client.method(list, "SetWidth", width)
    Client.method(list, "SetPoint", upwards and "BOTTOMLEFT" or "TOPLEFT", picker.trigger.button, upwards and "TOPLEFT" or "BOTTOMLEFT", 0, upwards and 2 or -2)
    Client.method(list, "SetFrameStrata", "DIALOG")
    Client.method(list, "SetFrameLevel", level + 3)
    Client.method(list, "EnableMouse", true)
    Client.method(list, "EnableMouseWheel", true)
    local bg = Client.safe_color_texture(list, "BACKGROUND", Client.channels(C.dark, 0.99))
    Client.method(bg, "SetAllPoints", list)
    add_border(list, Client.channels(C.line, 0.95, 1))
    for i = 1, 8 do
        picker.rows[i] = make_menu_option(api, list, width - 4, 20, 2, 2 + (i - 1) * 20, "", "GameFontHighlightSmall", function()
            local face = picker.choices[i + picker.scroll]
            if face then on_select(face.path or nil); picker:hide() end
        end)
    end
    function picker:refresh(face)
        self.face = face
        local base = UI.strategy_faces(api)
        if include_global then
            local merged = {{path = false, label = global_label}}
            for _, entry in ipairs(base) do merged[#merged + 1] = entry end
            self.choices = merged
        else
            self.choices = base
        end
        Client.method(list, "SetHeight", math.min(#self.choices, #self.rows) * 20 + 4)
        local trig_text = (include_global and (face == nil or face == false)) and global_label or UI.strategy_face_label(api, face)
        Client.method(self.trigger.label, "SetText", trig_text)
        for i, row in ipairs(self.rows) do
            local choice = self.choices[i + self.scroll]
            Client.method(row.button, choice and "Show" or "Hide")
            if choice then
                Client.method(row.label, "SetText", choice.label)
                local active
                if include_global then
                    active = (face == nil or face == false) and (choice.path == false) or (face ~= nil and choice.path == face)
                else
                    active = (face or UI.default_strategy_face(api)) == choice.path
                end
                style_choice_button(row, "row", active)
            end
        end
    end
    function picker:hide() Client.method(list, "Hide") end
    Client.method(list, "SetScript", "OnMouseWheel", function(_, delta)
        picker.scroll = math.max(0, math.min(math.max(0, #picker.choices - 8), picker.scroll + (delta > 0 and -1 or 1)))
        picker:refresh(picker.face)
    end)
    picker:hide()
    return picker
end

local function build_crafts_panel(api, parent, content_x, width, on_action)
    local panel = Client.create_frame(api, "Frame", nil, parent)
    Client.method(panel, "SetPoint", "TOPLEFT", parent, "TOPLEFT", content_x, -UI.PAGE.TOP)
    Client.method(panel, "SetSize", width, CRAFTS_PANEL_HEIGHT)
    Client.method(panel, "Hide")

    local clear = make_button(api, panel, 52, 24, "Clear", "GameFontNormalSmall", function()
        on_action("craft_clear")
    end)
    Client.method(clear.button, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", 0, -34)

    local prof_trigger = make_dropdown_trigger(api, panel, 0, 34, 138, 24, "Profession: Any", function()
        on_action("craft_menu", "profession")
    end)
    local cat_trigger = make_dropdown_trigger(api, panel, 142, 34, 128, 24, "Category: Any", function()
        on_action("craft_menu", "category")
    end)
    local sort_trigger = make_dropdown_trigger(api, panel, 274, 34, 96, 24, "Sort: A-Z", function()
        on_action("craft_menu", "sort")
    end)
    local online_btn = UI.make_filter_segment(api, panel, 64, "Online", function()
        on_action("craft_online")
    end)
    Client.method(online_btn.button, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", -(UI.PAGE.HEAD_RIGHT + 128 + UI.PAGE.GAP), UI.PAGE.HEAD_ACTION_OFF)

    local status = make_font(api, panel, "GameFontHighlightSmall", "LEFT")
    Client.method(status, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 380, -39)
    Client.method(status, "SetWidth", width - 440)
    Client.method(status, "SetWordWrap", false)
    Client.safe_text_color(status, unpack(C.mut))

    local list_w = 220
    local detail_w = width - list_w - 8
    local split_y = 82
    local split_h = CRAFT_DETAIL_HEIGHT

    local list_pane = Client.create_frame(api, "Frame", nil, panel)
    Client.method(list_pane, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -split_y)
    Client.method(list_pane, "SetSize", list_w, split_h)
    make_well(list_pane)
    Client.method(list_pane, "EnableMouse", true)
    Client.method(list_pane, "EnableMouseWheel", true)
    Client.method(list_pane, "SetScript", "OnMouseWheel", function(_, delta)
        if type(delta) == "number" and delta ~= 0 then
            on_action("craft_scroll", delta > 0 and -2 or 2)
        end
    end)
    Client.method(list_pane, "Hide")

    -- Right detail pane (child rows built lazily on first non-landing render).
    local detail_pane = Client.create_frame(api, "Frame", nil, panel)
    Client.method(detail_pane, "SetPoint", "TOPLEFT", panel, "TOPLEFT", list_w + 8, -split_y)
    Client.method(detail_pane, "SetSize", detail_w, split_h)
    make_well(detail_pane)
    Client.method(detail_pane, "EnableMouse", true)
    Client.method(detail_pane, "EnableMouseWheel", true)
    Client.method(detail_pane, "SetScript", "OnMouseWheel", function(_, delta)
        if type(delta) == "number" and delta ~= 0 then
            on_action("craft_detail_scroll", delta > 0 and -1 or 1)
        end
    end)
    Client.method(detail_pane, "Hide")

    local hero_ref = {recipe = nil, prof_label = nil}
    local detail_level = (Client.method(detail_pane, "GetFrameLevel") or 1) + 4
    local list_rows, crafter_prof_pills, reagent_rows, crafter_rows, known_rows = {}, {}, {}, {}, {}
    local cp_out

    local function ensure_split_ui()
        if cp_out.split_ready then return end
        cp_out.split_ready = true
        for i = 1, CRAFT_LIST_ROWS do
            local btn = Client.create_frame(api, "Button", nil, list_pane)
            Client.method(btn, "SetSize", list_w - 18, 24)
            Client.method(btn, "SetPoint", "TOPLEFT", list_pane, "TOPLEFT", 8, -(21 + (i - 1) * 25))
            Client.method(btn, "EnableMouse", true)
            Client.method(btn, "RegisterForClicks", "LeftButtonUp")
            local rbg = Client.safe_color_texture(btn, "BACKGROUND", Client.channels(C.sel, 0))
            if rbg then Client.method(rbg, "SetAllPoints", btn) end
            local hover = lp_fill(btn, "HIGHLIGHT", C.rowHover)
            Client.method(hover, "SetAllPoints", btn)
            local ibox = Client.create_frame(api, "Frame", nil, btn)
            Client.method(ibox, "SetSize", 16, 16)
            Client.method(ibox, "SetPoint", "LEFT", btn, "LEFT", 6, 0)
            local itex = Client.safe_icon_texture(ibox, "ARTWORK")
            if itex then
                Client.method(itex, "SetPoint", "TOPLEFT", ibox, "TOPLEFT", 1, -1)
                Client.method(itex, "SetPoint", "BOTTOMRIGHT", ibox, "BOTTOMRIGHT", -1, 1)
            end
            local iborder = add_border(ibox, Client.channels(C.line, 0.85, 1))

            local dot = Client.safe_color_texture(btn, "ARTWORK", Client.channels(C.ok, 0.96))
            if dot then
                Client.method(dot, "SetSize", 6, 6)
                Client.method(dot, "SetPoint", "LEFT", btn, "LEFT", 9, 0)
                Client.method(dot, "Hide")
            end

            local title = make_font(api, btn, "GameFontNormalSmall", "LEFT")
            Client.method(title, "SetPoint", "LEFT", btn, "LEFT", 26, UI.label_drop(title))
            Client.method(title, "SetWidth", list_w - 128)
            Client.method(title, "SetWordWrap", false)

            local badge = make_font(api, btn, "GameFontHighlightSmall", "RIGHT")
            Client.method(badge, "SetPoint", "RIGHT", btn, "RIGHT", -7, UI.label_drop(badge))
            Client.method(badge, "SetWidth", 88)
            Client.method(badge, "SetWordWrap", false)

            Client.method(btn, "SetScript", "OnClick", function()
                local row = list_rows[i]
                if row and row.key then on_action("craft_select", row.key) end
            end)
            Client.method(btn, "SetScript", "OnEnter", function(self)
                local row = list_rows[i]
                if row and row.recipe then
                    Client.show_recipe_tooltip(api, self, row.recipe, row.prof_label, parent)
                end
            end)
            Client.method(btn, "SetScript", "OnLeave", function()
                Client.hide_item_tooltip(api)
            end)
            Client.method(btn, "Hide")
            list_rows[i] = {button = btn, bg = rbg, hover = hover,
                ibox = ibox, icon = itex, iborder = iborder, dot = dot,
                title = title, badge = badge, key = nil, recipe = nil, prof_label = nil}
        end

        local list_empty = make_font(api, list_pane, "GameFontDisableSmall", "CENTER")
        Client.method(list_empty, "SetPoint", "CENTER", list_pane, "CENTER", 0, 0)
        Client.method(list_empty, "SetWidth", list_w - 24)
        Client.safe_text_color(list_empty, unpack(C.mut))
        Client.method(list_empty, "Hide")

        local hero = Client.create_frame(api, "Button", nil, detail_pane)
        Client.method(hero, "SetPoint", "TOPLEFT", detail_pane, "TOPLEFT", 8, -8)
        Client.method(hero, "SetSize", detail_w - 16, 58)
        Client.method(hero, "EnableMouse", true)
        Client.method(hero, "SetScript", "OnEnter", function(self)
            if hero_ref.recipe then
                Client.show_recipe_tooltip(api, self, hero_ref.recipe, hero_ref.prof_label, parent)
            end
        end)
        Client.method(hero, "SetScript", "OnLeave", function()
            Client.hide_item_tooltip(api)
        end)

        local hero_ibox = Client.create_frame(api, "Frame", nil, hero)
        Client.method(hero_ibox, "SetSize", 34, 34)
        Client.method(hero_ibox, "SetPoint", "TOPLEFT", hero, "TOPLEFT", 4, -8)
        local hero_itex = Client.safe_icon_texture(hero_ibox, "ARTWORK")
        if hero_itex then
            Client.method(hero_itex, "SetPoint", "TOPLEFT", hero_ibox, "TOPLEFT", 1, -1)
            Client.method(hero_itex, "SetPoint", "BOTTOMRIGHT", hero_ibox, "BOTTOMRIGHT", -1, 1)
        end
        local hero_iborder = add_border(hero_ibox, Client.channels(C.edge, 0.90, 1))

        local hero_dot = Client.safe_color_texture(hero, "ARTWORK", Client.channels(C.ok, 0.98))
        if hero_dot then
            Client.method(hero_dot, "SetSize", 8, 8)
            Client.method(hero_dot, "SetPoint", "TOPLEFT", hero, "TOPLEFT", 6, -12)
            Client.method(hero_dot, "Hide")
        end

        local hero_title = make_font(api, hero, "GameFontNormal", "LEFT")
        Client.method(hero_title, "SetPoint", "TOPLEFT", hero, "TOPLEFT", 46, -6)
        Client.method(hero_title, "SetWidth", detail_w - 64)
        Client.method(hero_title, "SetWordWrap", false)

        local hero_sub = make_font(api, hero, "GameFontHighlightSmall", "LEFT")
        Client.method(hero_sub, "SetPoint", "TOPLEFT", hero, "TOPLEFT", 46, -24)
        Client.method(hero_sub, "SetWidth", detail_w - 64)
        Client.method(hero_sub, "SetWordWrap", false)
        Client.safe_text_color(hero_sub, unpack(C.mut))

        local hero_note = make_font(api, hero, "GameFontDisableSmall", "LEFT")
        Client.method(hero_note, "SetPoint", "TOPLEFT", hero, "TOPLEFT", 46, -40)
        Client.method(hero_note, "SetWidth", detail_w - 64)
        Client.method(hero_note, "SetWordWrap", false)
        Client.safe_text_color(hero_note, unpack(C.mut))

        local detail_div = make_line(detail_pane, "h", 1, C.bevel, "ARTWORK", 0.78)
        if detail_div then
            Client.method(detail_div, "SetPoint", "TOPLEFT", detail_pane, "TOPLEFT", 8, -68)
            Client.method(detail_div, "SetPoint", "TOPRIGHT", detail_pane, "TOPRIGHT", -8, -68)
        end

        local mats_head = make_font(api, detail_pane, "GameFontNormalSmall", "LEFT")
        Client.method(mats_head, "SetPoint", "TOPLEFT", detail_pane, "TOPLEFT", 10, -74)
        Client.method(mats_head, "SetWidth", detail_w - 86)
        Client.method(mats_head, "SetWordWrap", false)
        Client.method(mats_head, "SetText", "Materials")
        Client.safe_text_color(mats_head, unpack(C.ink))
        Client.method(mats_head, "Hide")

        local mats_count = make_font(api, detail_pane, "GameFontDisableSmall", "RIGHT")
        Client.method(mats_count, "SetPoint", "TOPRIGHT", detail_pane, "TOPRIGHT", -10, -74)
        Client.method(mats_count, "SetWidth", 72)
        Client.method(mats_count, "SetWordWrap", false)
        Client.safe_text_color(mats_count, unpack(C.mut))
        Client.method(mats_count, "Hide")

        local mats_div = make_line(detail_pane, "h", 1, C.bevel, "ARTWORK", 0.78)
        if mats_div then
            Client.method(mats_div, "SetPoint", "TOPLEFT", detail_pane, "TOPLEFT", 8, -137)
            Client.method(mats_div, "SetPoint", "TOPRIGHT", detail_pane, "TOPRIGHT", -8, -137)
            Client.method(mats_div, "Hide")
        end

        local detail_head = make_font(api, detail_pane, "GameFontNormalSmall", "LEFT")
        Client.method(detail_head, "SetPoint", "TOPLEFT", detail_pane, "TOPLEFT", 10, -75)
        Client.method(detail_head, "SetWidth", detail_w - 86)
        Client.method(detail_head, "SetWordWrap", false)
        Client.safe_text_color(detail_head, unpack(C.ink))

        local detail_count = make_font(api, detail_pane, "GameFontHighlightSmall", "RIGHT")
        Client.method(detail_count, "SetPoint", "TOPRIGHT", detail_pane, "TOPRIGHT", -10, -75)
        Client.method(detail_count, "SetWidth", 72)
        Client.method(detail_count, "SetWordWrap", false)

        for i = 1, CRAFT_DETAIL_CRAFTERS do
            local row = Client.create_frame(api, "Frame", nil, detail_pane)
            Client.method(row, "SetSize", detail_w - 18, 30)
            Client.method(row, "SetPoint", "TOPLEFT", detail_pane, "TOPLEFT", 8, -(94 + (i - 1) * 32))
            local cdot = Client.safe_color_texture(row, "ARTWORK", Client.channels(C.ok, 0.98))
            if cdot then
                Client.method(cdot, "SetSize", 6, 6)
                Client.method(cdot, "SetPoint", "TOPLEFT", row, "TOPLEFT", 8, -7)
            end
            local cname = make_font(api, row, "GameFontHighlightSmall", "LEFT")
            Client.method(cname, "SetPoint", "TOPLEFT", row, "TOPLEFT", 19, -3)
            Client.method(cname, "SetWidth", detail_w - 94)
            Client.method(cname, "SetWordWrap", false)
            local cskill = make_font(api, row, "GameFontNormalSmall", "RIGHT")
            Client.method(cskill, "SetPoint", "TOPRIGHT", row, "TOPRIGHT", -7, -3)
            Client.method(cskill, "SetWidth", 60)
            Client.method(cskill, "SetWordWrap", false)
            -- Line 2: the state at the left, the age of the scan at the right edge. The source is in the tooltip of the row.
            local cmeta = make_font(api, row, "GameFontDisableSmall", "LEFT")
            Client.method(cmeta, "SetPoint", "TOPLEFT", row, "TOPLEFT", 19, -16)
            Client.method(cmeta, "SetWidth", 80)
            Client.method(cmeta, "SetWordWrap", false)
            lp_paint(cmeta, C.muted)
            local cage = make_font(api, row, "GameFontDisableSmall", "RIGHT")
            Client.method(cage, "SetPoint", "TOPRIGHT", row, "TOPRIGHT", -7, -16)
            Client.method(cage, "SetWidth", detail_w - 120)
            Client.method(cage, "SetWordWrap", false)
            lp_paint(cage, C.muted)
            Client.method(row, "EnableMouse", true)
            Client.method(row, "SetScript", "OnEnter", function(self)
                local entry = crafter_rows[i]
                if entry and entry.source then LP.show_tip(api, self, {{text = entry.name_text or "", tone = "title"}, {text = entry.source, tone = "muted"}}) end
            end)
            Client.method(row, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
            Client.method(row, "Hide")
            crafter_rows[i] = {frame = row, dot = cdot, name = cname, skill = cskill, meta = cmeta, age = cage}
        end

        local list_scroll = make_scrollbar(api, list_pane, 6, split_h - 12)
        local detail_scroll = make_scrollbar(api, detail_pane, 94, split_h - 102)

        local detail_empty = make_font(api, detail_pane, "GameFontDisableSmall", "CENTER")
        Client.method(detail_empty, "SetPoint", "CENTER", detail_pane, "CENTER", 0, -10)
        Client.method(detail_empty, "SetWidth", detail_w - 28)
        Client.safe_text_color(detail_empty, unpack(C.mut))
        Client.method(detail_empty, "Hide")

        cp_out.list_head_left = make_label(api, list_pane, "Recipe", 10, -6, 120)
        cp_out.list_head_right = make_label(api, list_pane, "Online", list_w - 134, -6, 120, "RIGHT")
        cp_out.list_empty = list_empty
        cp_out.list_scroll = list_scroll
        cp_out.hero = hero
        cp_out.hero_ibox = hero_ibox
        cp_out.hero_icon = hero_itex
        cp_out.hero_iborder = hero_iborder
        cp_out.hero_dot = hero_dot
        cp_out.hero_title = hero_title
        cp_out.hero_sub = hero_sub
        cp_out.hero_note = hero_note
        cp_out.detail_div = detail_div
        cp_out.mats_head = mats_head
        cp_out.mats_count = mats_count
        cp_out.mats_div = mats_div
        cp_out.detail_head = detail_head
        cp_out.detail_count = detail_count
        cp_out.detail_scroll = detail_scroll
        cp_out.detail_empty = detail_empty
    end

    local function ensure_reagent_row(i)
        if reagent_rows[i] then return reagent_rows[i] end
        local col = (i - 1) % 2
        local row_i = math.floor((i - 1) / 2)
        local rw = math.floor((detail_w - 22) / 2)
        local btn = Client.create_frame(api, "Button", nil, detail_pane)
        Client.method(btn, "SetFrameLevel", detail_level)
        Client.method(btn, "SetSize", rw, 20)
        Client.method(btn, "SetPoint", "TOPLEFT", detail_pane, "TOPLEFT", 8 + col * (rw + 6), -(90 + row_i * 22))
        Client.method(btn, "EnableMouse", true)
        local rbg = Client.safe_color_texture(btn, "BACKGROUND", Client.channels(C.rail, 0.94))
        if rbg then Client.method(rbg, "SetAllPoints", btn) end
        add_border(btn, Client.channels(C.rule, 0.72, 1))
        local ribox = Client.create_frame(api, "Frame", nil, btn)
        Client.method(ribox, "SetSize", 14, 14)
        Client.method(ribox, "SetPoint", "LEFT", btn, "LEFT", 3, 0)
        local ritex = Client.safe_icon_texture(ribox, "ARTWORK")
        if ritex then
            Client.method(ritex, "SetPoint", "TOPLEFT", ribox, "TOPLEFT", 1, -1)
            Client.method(ritex, "SetPoint", "BOTTOMRIGHT", ribox, "BOTTOMRIGHT", -1, 1)
        end
        local riborder = add_border(ribox, Client.channels(C.line, 0.85, 1))
        local rlabel = make_font(api, btn, "GameFontHighlightSmall", "LEFT")
        Client.method(rlabel, "SetPoint", "LEFT", btn, "LEFT", 20, UI.label_drop(rlabel))
        Client.method(rlabel, "SetWidth", rw - 23)
        Client.method(rlabel, "SetWordWrap", false)
        Client.method(btn, "SetScript", "OnEnter", function(self)
            local info = reagent_rows[i]
            if info and info.item_id then
                Client.show_item_tooltip(api, self, info.item_id)
            end
        end)
        Client.method(btn, "SetScript", "OnLeave", function()
            Client.hide_item_tooltip(api)
        end)
        Client.method(btn, "Hide")
        reagent_rows[i] = {button = btn, icon = ritex, iborder = riborder, label = rlabel, item_id = nil}
        return reagent_rows[i]
    end

    local function ensure_crafter_detail()
        if #crafter_prof_pills > 0 then return end
        for i = 1, CRAFT_DETAIL_PROFS do
            local col = (i - 1) % 2
            local row_i = math.floor((i - 1) / 2)
            local pw = math.floor((detail_w - 22) / 2)
            local pill = make_button(api, detail_pane, pw, 20, "", "GameFontNormalSmall", function()
                local info = crafter_prof_pills[i]
                if info and info.code then on_action("craft_detail_prof", info.code) end
            end)
            Client.method(pill.button, "SetFrameLevel", detail_level)
            Client.method(pill.button, "SetPoint", "TOPLEFT", detail_pane, "TOPLEFT", 8 + col * (pw + 6), -(48 + row_i * 23))
            Client.method(pill.label, "SetWidth", pw - 6)
            Client.method(pill.label, "SetWordWrap", false)
            Client.method(pill.button, "Hide")
            crafter_prof_pills[i] = pill
        end
        for i = 1, CRAFT_DETAIL_RECIPES do
            local btn = Client.create_frame(api, "Button", nil, detail_pane)
            Client.method(btn, "SetSize", detail_w - 18, 22)
            Client.method(btn, "SetPoint", "TOPLEFT", detail_pane, "TOPLEFT", 8, -(94 + (i - 1) * 24))
            Client.method(btn, "EnableMouse", true)
            Client.method(btn, "RegisterForClicks", "LeftButtonUp")
            local kbg = Client.safe_color_texture(btn, "BACKGROUND", Client.channels(C.rail, 0.90))
            if kbg then Client.method(kbg, "SetAllPoints", btn) end
            add_border(btn, Client.channels(C.control, 0.65, 1))
            local kibox = Client.create_frame(api, "Frame", nil, btn)
            Client.method(kibox, "SetSize", 14, 14)
            Client.method(kibox, "SetPoint", "LEFT", btn, "LEFT", 5, 0)
            local kitex = Client.safe_icon_texture(kibox, "ARTWORK")
            if kitex then
                Client.method(kitex, "SetPoint", "TOPLEFT", kibox, "TOPLEFT", 1, -1)
                Client.method(kitex, "SetPoint", "BOTTOMRIGHT", kibox, "BOTTOMRIGHT", -1, 1)
            end
            local kiborder = add_border(kibox, Client.channels(C.line, 0.85, 1))
            local kname = make_font(api, btn, "GameFontNormalSmall", "LEFT")
            Client.method(kname, "SetPoint", "LEFT", btn, "LEFT", 24, UI.label_drop(kname))
            Client.method(kname, "SetWidth", detail_w - 48)
            Client.method(kname, "SetWordWrap", false)
            Client.method(btn, "SetScript", "OnClick", function()
                local info = known_rows[i]
                if info and info.recipe_key then
                    on_action("craft_open_recipe", info.recipe_key, info.profession)
                end
            end)
            Client.method(btn, "SetScript", "OnEnter", function(self)
                local info = known_rows[i]
                if info and info.recipe then
                    Client.show_recipe_tooltip(api, self, info.recipe, info.prof_label, parent)
                end
            end)
            Client.method(btn, "SetScript", "OnLeave", function()
                Client.hide_item_tooltip(api)
            end)
            Client.method(btn, "Hide")
            known_rows[i] = {button = btn, icon = kitex, iborder = kiborder, name = kname}
        end
    end

    -- Bottom strip under the split panes (clean scroll summary, no Up/Down button clutter).
    local page_text = make_font(api, panel, "GameFontDisableSmall", "LEFT")
    Client.method(page_text, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -UI.PAGE.BOX_END - UI.PAGE.FOOT)
    Client.method(page_text, "SetWidth", list_w)
    Client.method(page_text, "SetWordWrap", false)
    Client.safe_text_color(page_text, unpack(C.mut))

    -- Professions Landing Page (shown when unfiltered instead of a flat alphabetical dump).
    local landing_pane = Client.create_frame(api, "Frame", nil, panel)
    Client.method(landing_pane, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -64)
    Client.method(landing_pane, "SetSize", width, UI.PAGE.H - 64)
    Client.method(landing_pane, "Hide")

    local function make_stat_tile(x, action_key)
        local tw = math.floor((width - 22) / 3)
        local btn = Client.create_frame(api, "Button", nil, landing_pane)
        Client.method(btn, "SetSize", tw, 54)
        Client.method(btn, "SetPoint", "TOPLEFT", landing_pane, "TOPLEFT", x, -4)
        make_well(btn)
        Client.method(btn, "EnableMouse", true)
        Client.method(btn, "RegisterForClicks", "LeftButtonUp")
        local hover = lp_fill(btn, "HIGHLIGHT", C.rowHover)
        Client.method(hover, "SetAllPoints", btn)
        local num = make_font(api, btn, "GameFontNormalLarge", "LEFT")
        Client.method(num, "SetPoint", "TOPLEFT", btn, "TOPLEFT", 8, -11)
        Client.method(num, "SetWidth", tw - 24)
        lp_paint(num, C.count)
        local lbl = make_font(api, btn, "GameFontHighlightSmall", "LEFT")
        Client.method(lbl, "SetPoint", "TOPLEFT", btn, "TOPLEFT", 8, -32)
        Client.method(lbl, "SetWidth", 86)
        Client.method(lbl, "SetWordWrap", false)
        Client.safe_text_color(lbl, unpack(C.ink))
        local cue = make_font(api, btn, "GameFontDisableSmall", "RIGHT")
        Client.method(cue, "SetPoint", "TOPRIGHT", btn, "TOPRIGHT", -8, -32)
        Client.method(cue, "SetWidth", 78)
        Client.method(cue, "SetWordWrap", false)
        Client.safe_text_color(cue, unpack(C.mut))
        Client.method(btn, "SetScript", "OnClick", function()
            on_action("craft_landing_action", action_key)
        end)
        if action_key ~= "crafters" then
            Client.method(btn, "SetScript", "OnEnter", function() Client.safe_text_color(cue, unpack(C.ink)) end)
            Client.method(btn, "SetScript", "OnLeave", function() Client.safe_text_color(cue, unpack(C.mut)) end)
        end
        return {button = btn, num = num, lbl = lbl, cue = cue}
    end

    local tile_w = math.floor((width - 22) / 3)
    local stat_tiles = {
        recipes = make_stat_tile(0, "all_recipes"),
        online = make_stat_tile(tile_w + 11, "online_crafters"),
        crafters = make_stat_tile(2 * (tile_w + 11), "crafters"),
    }

    local landing_sec = make_font(api, landing_pane, "GameFontNormalSmall", "LEFT")
    Client.method(landing_sec, "SetPoint", "TOPLEFT", landing_pane, "TOPLEFT", 0, -68)
    Client.method(landing_sec, "SetWidth", 240)
    Client.method(landing_sec, "SetText", "Browse by profession")
    Client.apply_font(landing_sec, T.type.section)

    local landing_cards = {}
    local card_w = math.floor((width - 22) / 3)
    for i = 1, #Crafts.codes do
        local col = (i - 1) % 3
        local row_i = math.floor((i - 1) / 3)
        local btn = Client.create_frame(api, "Button", nil, landing_pane)
        Client.method(btn, "SetSize", card_w, 64)
        Client.method(btn, "SetPoint", "TOPLEFT", landing_pane, "TOPLEFT", col * (card_w + 11), -(88 + row_i * 72))
        Client.method(btn, "EnableMouse", true)
        Client.method(btn, "RegisterForClicks", "LeftButtonUp")
        local hover = lp_fill(btn, "HIGHLIGHT", C.rowHover)
        Client.method(hover, "SetAllPoints", btn)
        local ibox = Client.create_frame(api, "Frame", nil, btn)
        Client.method(ibox, "SetSize", 32, 32)
        Client.method(ibox, "SetPoint", "LEFT", btn, "LEFT", 8, 0)
        local itex = Client.safe_icon_texture(ibox, "ARTWORK")
        if itex then
            Client.method(itex, "SetPoint", "TOPLEFT", ibox, "TOPLEFT", 1, -1)
            Client.method(itex, "SetPoint", "BOTTOMRIGHT", ibox, "BOTTOMRIGHT", -1, 1)
        end
        local title = make_font(api, btn, "GameFontNormalSmall", "LEFT")
        Client.method(title, "SetPoint", "TOPLEFT", btn, "TOPLEFT", 48, -18)
        Client.apply_font(title, T.type.body)
        Client.method(title, "SetWidth", card_w - 80)
        Client.method(title, "SetWordWrap", false)
        local online_txt = make_font(api, btn, "GameFontDisableSmall", "RIGHT")
        Client.method(online_txt, "SetPoint", "TOPRIGHT", btn, "TOPRIGHT", -4, -18)
        Client.method(online_txt, "SetWidth", 30)
        Client.method(online_txt, "SetWordWrap", false)
        local sub = make_font(api, btn, "GameFontDisableSmall", "LEFT")
        Client.method(sub, "SetPoint", "TOPLEFT", btn, "TOPLEFT", 48, -36)
        Client.method(sub, "SetWidth", card_w - 50)
        Client.method(sub, "SetWordWrap", false)
        Client.method(btn, "SetScript", "OnClick", function()
            local info = landing_cards[i]
            if info and info.code and info.active then
                on_action("craft_landing_prof", info.code, info.has_recipes)
            end
        end)
        landing_cards[i] = {button = btn,
            icon = itex, title = title, online_txt = online_txt, sub = sub,
            code = nil, active = false, has_recipes = false}
    end

    local landing_hint = make_font(api, landing_pane, "GameFontDisableSmall", "LEFT")
    Client.method(landing_hint, "SetPoint", "BOTTOMLEFT", landing_pane, "BOTTOMLEFT", 0, UI.PAGE.FOOT)
    Client.method(landing_hint, "SetWidth", width)
    Client.method(landing_hint, "SetWordWrap", false)
    Client.safe_text_color(landing_hint, unpack(C.mut))

    local menu_level = (Client.method(panel, "GetFrameLevel") or 1) + 8

    local function make_menu_filter_box(menu_frame, w)
        local fbox = Client.create_search_box(api, menu_frame)
        if not fbox then return nil, nil end
        Client.method(fbox, "SetSize", w - 8, 20)
        Client.method(fbox, "SetPoint", "TOPLEFT", menu_frame, "TOPLEFT", 4, -4)
        Client.method(fbox, "EnableMouse", true)
        local fbg = Client.safe_color_texture(fbox, "BACKGROUND", Client.channels(C.dark, 0.99))
        if fbg then Client.method(fbg, "SetAllPoints", fbox) end
        local fborder = add_border(fbox, unpack(C.controlEdge))
        Client.method(fbox, "SetScript", "OnEditFocusGained", function()
            set_border_color(fborder, Client.channels(C.brand, 0.96))
        end)
        Client.method(fbox, "SetScript", "OnEditFocusLost", function()
            set_border_color(fborder, unpack(C.controlEdge))
        end)
        Client.method(fbox, "SetScript", "OnTextChanged", function(self)
            on_action("craft_menu_query", Client.method(self, "GetText") or "")
        end)
        Client.method(fbox, "SetScript", "OnEnterPressed", function(self)
            Client.method(self, "ClearFocus")
            on_action("craft_menu_commit")
        end)
        Client.method(fbox, "SetScript", "OnEscapePressed", function(self)
            Client.method(self, "ClearFocus")
            on_action("craft_menu_close")
        end)
        local fph = make_font(api, fbox, "GameFontDisableSmall", "LEFT")
        Client.method(fph, "SetPoint", "LEFT", fbox, "LEFT", 7, 0)
        Client.method(fph, "SetWidth", w - 22)
        Client.method(fph, "SetWordWrap", false)
        Client.method(fph, "SetText", "Filter...")
        Client.safe_text_color(fph, unpack(C.mut))
        return fbox, fph
    end

    -- Floating dropdown menus (built on first open).
    local function ensure_menu(key, width, rows, name, action)
        if cp_out[key .. "_menu"] then return end
        local menu = Client.create_frame(api, "Frame", nil, panel)
        Client.method(menu, "SetPoint", "TOPLEFT", cp_out[key .. "_trigger"].button, "BOTTOMLEFT", 0, -2)
        Client.method(menu, "SetSize", width, 32 + rows * 20)
        Client.method(menu, "SetFrameLevel", menu_level)
        Client.method(menu, "EnableMouse", true)
        if key == "cat" then
            Client.method(menu, "EnableMouseWheel", true)
            Client.method(menu, "SetScript", "OnMouseWheel", function(_, delta)
                if type(delta) == "number" and delta ~= 0 then
                    on_action("craft_category_scroll", delta > 0 and -1 or 1)
                end
            end)
        end
        local bg = Client.safe_color_texture(menu, "BACKGROUND", Client.channels(C.dark, 0.99))
        if bg then Client.method(bg, "SetAllPoints", menu) end
        add_border(menu, Client.channels(C.line, 0.98, 1))
        local box, placeholder = make_menu_filter_box(menu, width)
        local top = box and 28 or 4
        local items = {}
        local item_w = key == "cat" and (width - 14) or (width - 8)
        for i = 1, rows do
            local item = make_menu_option(api, menu, item_w, 19, 4, top + (i - 1) * 20, "", nil, function()
                local value = items[i].value
                if key == "sort" and not value then return end
                on_action(action, value == nil and 0 or value)
            end)
            Client.method(item.button, "Hide")
            items[i] = item
        end
        local empty = make_font(api, menu, "GameFontDisableSmall", "LEFT")
        Client.method(empty, "SetPoint", "TOPLEFT", menu, "TOPLEFT", 10, -(top + 2))
        Client.method(empty, "SetWidth", width - 20)
        Client.method(empty, "SetText", "No matching " .. name)
        Client.method(empty, "Hide")
        if key == "cat" then cp_out.cat_scroll = make_scrollbar(api, menu, top, rows * 20) end
        Client.method(menu, "Hide")
        cp_out[key .. "_menu"] = menu
        cp_out[key .. "_filter_box"], cp_out[key .. "_filter_ph"] = box, placeholder
        cp_out[key .. "_top_y"], cp_out[key .. "_items"], cp_out[key .. "_empty"] = top, items, empty
    end

    local box = Client.create_search_box(api, panel)
    local cancel_search
    if box then
        Client.method(box, "SetSize", 128, UI.PAGE.ACTION_H)
        Client.method(box, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", -UI.PAGE.HEAD_RIGHT, UI.PAGE.HEAD_ACTION_OFF)
        Client.method(box, "EnableMouse", true)
        local box_bg = Client.safe_color_texture(box, "BACKGROUND", Client.channels(C.dark, 0.98))
        if box_bg then Client.method(box_bg, "SetAllPoints", box) end
        local box_border = add_border(box, unpack(C.controlEdge))
        Client.method(box, "SetScript", "OnEditFocusGained", function()
            set_border_color(box_border, Client.channels(C.brand, 0.96))
        end)
        -- A broad search can match thousands of recipes. Search once after a short pause in typing.
        local delay, restoring
        local function search()
            if delay then
                delay = nil
                Client.method(box, "SetScript", "OnUpdate", nil)
            end
            on_action("craft_query", Client.method(box, "GetText") or "")
        end
        local function tick(_, elapsed)
            delay = delay - elapsed
            if delay <= 0 then search() end
        end
        Client.method(box, "SetScript", "OnEnterPressed", function()
            if delay then search() end
            Client.method(box, "ClearFocus")
        end)
        Client.method(box, "SetScript", "OnEditFocusLost", function()
            set_border_color(box_border, unpack(C.controlEdge))
            if delay and Client.method(box, "IsVisible") then search() end
        end)
        -- A pending search is dropped and the box shows the applied search again.
        cancel_search = function()
            if not delay then return end
            delay, restoring = nil, true
            Client.method(box, "SetScript", "OnUpdate", nil)
            Client.method(box, "SetText", cp_out.applied_query or "")
            restoring = nil
        end
        Client.method(box, "SetScript", "OnHide", cancel_search)
        Client.method(box, "SetScript", "OnTextChanged", function(self, typed)
            if restoring then return end
            if not typed or Client.method(self, "GetText") == "" then return search() end
            Client.method(cp_out.placeholder, "Hide")
            if not delay then Client.method(self, "SetScript", "OnUpdate", tick) end
            delay = 0.15
        end)
    end
    local placeholder = make_font(api, box or panel, "GameFontDisableSmall", "LEFT")
    if box then
        Client.method(placeholder, "SetPoint", "LEFT", box, "LEFT", 8, 0)
    else
        Client.method(placeholder, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", -8, -6)
    end
    Client.method(placeholder, "SetWidth", 112)
    Client.method(placeholder, "SetWordWrap", false)
    Client.method(placeholder, "SetText", "Search crafts")
    Client.safe_text_color(placeholder, unpack(C.mut))

    Client.method(panel, "SetScript", "OnHide", function()
        if box then Client.method(box, "ClearFocus") end
        cp_out.scroll_rows = nil
        cp_out.search_buf = nil
        if cp_out.prof_filter_box then Client.method(cp_out.prof_filter_box, "ClearFocus") end
        if cp_out.cat_filter_box then Client.method(cp_out.cat_filter_box, "ClearFocus") end
        if cp_out.sort_filter_box then Client.method(cp_out.sort_filter_box, "ClearFocus") end
        Client.hide_item_tooltip(api)
        if cp_out.prof_menu then Client.method(cp_out.prof_menu, "Hide") end
        if cp_out.cat_menu then Client.method(cp_out.cat_menu, "Hide") end
        if cp_out.sort_menu then Client.method(cp_out.sort_menu, "Hide") end
    end)
    cp_out = {panel = panel, box = box, cancel_search = cancel_search, placeholder = placeholder, clear = clear,
        prof_trigger = prof_trigger, cat_trigger = cat_trigger, sort_trigger = sort_trigger,
        online_btn = online_btn,
        ensure_menu = ensure_menu,
        ensure_split_ui = ensure_split_ui, ensure_reagent_row = ensure_reagent_row, ensure_crafter_detail = ensure_crafter_detail,
        list_pane = list_pane, list_rows = list_rows,
        detail_pane = detail_pane, list_w = list_w, detail_width = detail_w, hero_ref = hero_ref,
        crafter_prof_pills = crafter_prof_pills, reagent_rows = reagent_rows,
        crafter_rows = crafter_rows, known_rows = known_rows,
        landing_pane = landing_pane, stat_tiles = stat_tiles, landing_cards = landing_cards, landing_hint = landing_hint,
        status = status, page_text = page_text,
    }
    return cp_out
end

local function observation_age(now, at)
    local age = math.max(0, now - at)
    if age >= Crafts.DAY then
        local suffix = age > 7 * Crafts.DAY and "d ago (stale)" or "d ago"
        return math.floor(age / Crafts.DAY) .. suffix
    end
    if age >= 3600 then return math.floor(age / 3600) .. "h ago" end
    if age >= 60 then return math.floor(age / 60) .. "m ago" end
    return "Just scanned"
end

local CRAFT_SOURCES = {self = "Local", owner = "Guild member", officer = "Officer", download = "Download"}
local RANK_ONLY_PROFESSION = {fishing = true, herbalism = true, skinning = true}

local function sort_label_for(sort_mode, mode)
    if sort_mode == "crafters" then return mode == "crafters" and "Recipes" or "Crafters" end
    if sort_mode == "skill" then return "Skill" end
    return "A-Z"
end

local function render_craft_list(api, view, panel, items, mode, known, syncing)
    local rows = items.rows or items
    local count = items.n or (items.keys and #items.keys or #rows)
    view.craft_scroll_max = math.max(0, count - CRAFT_LIST_ROWS)
    view.craft_scroll = math.min(math.max(0, view.craft_scroll or 0), view.craft_scroll_max)
    update_scrollbar(panel.list_scroll, view.craft_scroll, CRAFT_LIST_ROWS, count)

    local head_left = mode == "crafters" and "Crafter" or "Recipe"
    if panel._hl ~= head_left then panel._hl = head_left; Client.method(panel.list_head_left, "SetText", head_left) end
    local head_right = mode == "crafters" and "Profession" or "Online"
    if panel._hr ~= head_right then panel._hr = head_right; Client.method(panel.list_head_right, "SetText", head_right) end
    local noun = mode == "crafters" and (count == 1 and "crafter" or "crafters")
        or (count == 1 and "recipe" or "recipes")
    local status_txt, page_txt
    if not known then
        status_txt = syncing and "Syncing guild crafts" or "Open any profession window to share your recipes automatically"
        page_txt = ""
    elseif count == 0 then
        status_txt = view.craft_online_only and "No online guild crafters match these filters" or "No shared recipes match"
        page_txt = "0 results"
    else
        -- The profession, the category and Online are in the filter bar above, so the line holds the count only.
        status_txt = LP.CODE.count .. tostring(count) .. "|r " .. LP.CODE.muted .. noun .. "|r"
        local scroll_hint = count > CRAFT_LIST_ROWS and "  (scroll)" or ""
        page_txt = string.format("Showing %d-%d of %d%s",
            view.craft_scroll + 1, math.min(count, view.craft_scroll + CRAFT_LIST_ROWS), count, scroll_hint)
    end
    if panel._st ~= status_txt then panel._st = status_txt; Client.method(panel.status, "SetText", status_txt) end
    if panel._pt ~= page_txt then panel._pt = page_txt; Client.method(panel.page_text, "SetText", page_txt) end

    local row = items.keys and {}
    local list_w = panel.list_w
    for i = 1, #panel.list_rows do
        local cell = panel.list_rows[i]
        local index = view.craft_scroll + i
        local item = index <= count and rows[index] or nil
        if items.keys and items.keys[index] then
            row.key, row.profession, row.recipe = items.keys[index], items.professions[index], items.recipes[index]
            row.title, row.online_count, row.crafter_count = items.titles[index], items.online[index], items.totals[index]
            item = row
        end
        if item then
            local is_sel = item.key == view.craft_selected
            cell.key = item.key
            cell.prof_label = Crafts.labels[item.profession]
            set_bg_color(cell.bg, Client.channels(C.sel, is_sel and 1 or 0))
            if cell.hover then
                set_bg_color(cell.hover, Client.channels(C.white, is_sel and 0 or T.alpha.hover))
            end
            if item.kind == "crafter" then
                cell.recipe = nil
                if cell._row_kind ~= "crafter" or cell._list_w ~= list_w then
                    cell._row_kind, cell._list_w = "crafter", list_w
                    Client.method(cell.ibox, "Hide")
                    if cell.dot then Client.method(cell.dot, "Show") end
                    Client.method(cell.title, "ClearAllPoints")
                    Client.method(cell.title, "SetPoint", "LEFT", cell.button, "LEFT", 20, UI.label_drop(cell.title))
                    Client.method(cell.title, "SetWidth", list_w - 140)
                    Client.method(cell.badge, "SetWidth", 112)
                end
                if cell.dot then
                    set_bg_color(cell.dot, Client.channels(item.online and C.ok or C.edge, 0.96))
                end
                if cell._title ~= item.character then
                    cell._title = item.character
                    Client.method(cell.title, "SetText", item.character)
                end
                Client.safe_text_color(cell.title, unpack(item.online and C.ink or C.mut))
                local right
                if item.prof_count == 1 then
                    local p = item.professions[1]
                    right = p.label .. (p.rank and (" " .. tostring(p.rank.skill)) or "")
                elseif item.total_recipes > 0 then
                    right = tostring(item.prof_count) .. " profs (" .. tostring(item.total_recipes) .. ")"
                else
                    right = tostring(item.prof_count) .. " profs"
                end
                if cell._badge ~= right then
                    cell._badge = right
                    Client.method(cell.badge, "SetText", right)
                end
                Client.safe_text_color(cell.badge, unpack(C.mut))
            else
                cell.recipe = item.recipe
                if cell._row_kind ~= "recipe" or cell._list_w ~= list_w then
                    cell._row_kind, cell._list_w = "recipe", list_w
                    if cell.dot then Client.method(cell.dot, "Hide") end
                    Client.method(cell.ibox, "Show")
                    Client.method(cell.title, "ClearAllPoints")
                    Client.method(cell.title, "SetPoint", "LEFT", cell.button, "LEFT", 26, UI.label_drop(cell.title))
                    Client.method(cell.title, "SetWidth", list_w - 72)
                    Client.method(cell.badge, "SetWidth", 40)
                end
                set_recipe_icon_display(api, cell.icon, cell.iborder, item.recipe)
                if cell._title ~= item.title then
                    cell._title = item.title
                    Client.method(cell.title, "SetText", item.title)
                end
                local r, g, b = recipe_display_rgb(api, item.recipe)
                Client.safe_text_color(cell.title, r, g, b)
                local total_c = item.crafter_count or #item.crafters
                local badge_txt = item.online_count .. "/" .. total_c
                if cell._badge ~= badge_txt then
                    cell._badge = badge_txt
                    Client.method(cell.badge, "SetText", badge_txt)
                end
                if item.online_count > 0 then
                    Client.safe_text_color(cell.badge, unpack(C.ok))
                else
                    Client.safe_text_color(cell.badge, unpack(C.mut))
                end
            end
            if cell._shown ~= true then
                cell._shown = true
                Client.method(cell.button, "Show")
            end
        else
            cell.key, cell.recipe, cell.prof_label = nil, nil, nil
            if cell._shown ~= false then
                cell._shown = false
                Client.method(cell.button, "Hide")
            end
        end
    end
    local empty_shown = count == 0
    if empty_shown then
        local empty_txt = known and "No matching crafts." or "Open a profession to scan its recipes."
        if panel._empty_txt ~= empty_txt then
            panel._empty_txt = empty_txt
            Client.method(panel.list_empty, "SetText", empty_txt)
        end
    end
    if panel._empty_shown ~= empty_shown then
        panel._empty_shown = empty_shown
        Client.method(panel.list_empty, empty_shown and "Show" or "Hide")
    end
end

local function render_crafts(api, view, session, now, characters, _demo, menus_only)
    local panel = view.crafts_panel
    local profession = view.craft_profession
    local mode = view.craft_mode or "recipes"
    local sort_mode = view.craft_sort or "name"
    local online_only = view.craft_online_only == true
    local categories = Crafts.categories(session, profession, now)
    local category = view.craft_category
    if category then
        local valid = false
        for _, entry in ipairs(categories) do
            if entry.name:lower() == category:lower() then
                category = entry.name
                valid = true
                break
            end
        end
        if not valid then
            category = nil
            view.craft_category = nil
            menus_only = false
        end
    end
    local active_category = mode == "recipes" and category or nil

    local query = view.craft_query or ""
    panel.applied_query = query
    local show_landing = (mode == "recipes") and (query == "") and (profession == nil)
        and (active_category == nil) and (not online_only) and (sort_mode == "name")
        and (not view.craft_browse_all)

    local overview = Crafts.overview(session, now, menus_only or not show_landing)
    local counts = overview.counts
    local prof_open = view.craft_menu == "profession"
    local sort_open = view.craft_menu == "sort"
    local cat_available = mode == "recipes" and #categories > 0
    if not cat_available and view.craft_menu == "category" then
        view.craft_menu = nil
    end
    local cat_open = view.craft_menu == "category"

    if profession then
        local count = counts[profession] and counts[profession].crafters or 0
        local label = Crafts.labels[profession]
        Client.method(panel.prof_trigger.label, "SetText", count > 0 and LP.counted(label, count) or label)
    else
        Client.method(panel.prof_trigger.label, "SetText", "Profession: Any")
    end
    set_caret(panel.prof_trigger.arrow, prof_open)
    style_craft_control(panel.prof_trigger, profession ~= nil or prof_open, false)

    if active_category then
        Client.method(panel.cat_trigger.label, "SetText", short_text(active_category, 15))
    else
        Client.method(panel.cat_trigger.label, "SetText", "Category: Any")
    end
    set_caret(panel.cat_trigger.arrow, cat_open)
    Client.method(panel.cat_trigger.button, cat_available and "Enable" or "Disable")
    style_craft_control(panel.cat_trigger, active_category ~= nil or cat_open, not cat_available)

    Client.method(panel.sort_trigger.label, "SetText", "Sort: " .. sort_label_for(sort_mode, mode))
    set_caret(panel.sort_trigger.arrow, sort_open)
    style_craft_control(panel.sort_trigger, sort_mode ~= "name" or sort_open, false)

    UI.style_filter_segment(panel.online_btn, online_only)
    view.crafts_landing = show_landing
    if panel.placeholder then
        Client.method(panel.placeholder, (Client.method(panel.box, "GetText") or query) == "" and "Show" or "Hide")
    end
    local can_clear = not show_landing
    Client.method(panel.clear.button, can_clear and "Enable" or "Disable")
    Client.safe_text_color(panel.clear.label, unpack(can_clear and C.ink or C.mut))

    -- Render floating dropdown menus (all three searchable).
    local mq = (view.craft_menu_query or ""):lower():gsub("^%s+", ""):gsub("%s+$", "")
    local function menu_matches(text)
        return mq == "" or tostring(text or ""):lower():find(mq, 1, true) ~= nil
    end
    panel.menu_commit_kind, panel.menu_commit_value = nil, nil

    local function show_menu(key, entries, offset)
        local items = panel[key .. "_items"]
        for i, item in ipairs(items) do
            local entry = entries[(offset or 0) + i]
            if entry then
                item.value = entry.value
                Client.method(item.label, "SetText", entry.label)
                style_menu_item(item, entry.selected, entry.empty or false)
                Client.method(item.button, "Show")
            else
                item.value = nil
                Client.method(item.button, "Hide")
            end
        end
        Client.method(panel[key .. "_empty"], #entries == 0 and "Show" or "Hide")
        local top = panel[key .. "_top_y"]
        local height = math.max(1, offset and math.min(#entries, #items) or #entries) * 20
        if offset then update_scrollbar(panel.cat_scroll, offset, #items, #entries, top, height) end
        local menu = panel[key .. "_menu"]
        Client.method(menu, "SetHeight", top + height + 4)
        Client.method(menu, "Show")
    end
    if prof_open then
        panel.ensure_menu("prof", 188, PROF_MENU_MAX, "profession", "craft_filter")
        if panel.prof_filter_ph then Client.method(panel.prof_filter_ph, mq == "" and "Show" or "Hide") end
        local entries = {}
        if menu_matches("Any profession") then
            entries[#entries + 1] = {value = nil, label = "Any profession", selected = profession == nil, empty = false}
        end
        for _, code in ipairs(Crafts.codes) do
            local label = Crafts.labels[code]
            if menu_matches(label) or menu_matches(code) then
                local count = counts[code] and counts[code].crafters or 0
                entries[#entries + 1] = {
                    value = code,
                    label = count > 0 and LP.counted(label, count) or label,
                    selected = code == profession,
                    empty = count == 0,
                }
            end
        end
        if #entries > 0 then
            panel.menu_commit_kind, panel.menu_commit_value = "profession", entries[1].value
        end
        show_menu("prof", entries)
    else
        if panel.prof_menu then Client.method(panel.prof_menu, "Hide") end
    end

    if cat_open and cat_available then
        panel.ensure_menu("cat", 196, CATEGORY_MENU_MAX, "category", "craft_category")
        if panel.cat_filter_ph then Client.method(panel.cat_filter_ph, mq == "" and "Show" or "Hide") end
        local entries = {}
        if menu_matches("Any category") then
            entries[#entries + 1] = {label = "Any category", selected = active_category == nil}
        end
        for _, entry in ipairs(categories) do
            if menu_matches(entry.name) then
                entries[#entries + 1] = {value = entry.name, label = LP.counted(short_text(entry.name, 19), entry.count),
                    selected = (entry.name == nil and active_category == nil)
                        or (entry.name ~= nil and active_category ~= nil and entry.name:lower() == active_category:lower())}
            end
        end
        if #entries > 0 then
            panel.menu_commit_kind, panel.menu_commit_value = "category", entries[1].value
        end
        local max_scroll = math.max(0, #entries - CATEGORY_MENU_MAX)
        view.craft_category_scroll = math.min(math.max(0, view.craft_category_scroll or 0), max_scroll)
        show_menu("cat", entries, view.craft_category_scroll)
    else
        if panel.cat_menu then Client.method(panel.cat_menu, "Hide") end
    end

    if sort_open then
        panel.ensure_menu("sort", 148, 3, "sort", "craft_sort")
        if panel.sort_filter_ph then Client.method(panel.sort_filter_ph, mq == "" and "Show" or "Hide") end
        local all_sorts = {
            {value = "name", label = "A-Z"},
            {value = "crafters", label = mode == "crafters" and "Most recipes" or "Most crafters"},
            {value = "skill", label = "Highest skill"},
        }
        local entries = {}
        for _, opt in ipairs(all_sorts) do
            if menu_matches(opt.label) or menu_matches(opt.value) then
                opt.selected = opt.value == sort_mode
                entries[#entries + 1] = opt
            end
        end
        if #entries > 0 then
            panel.menu_commit_kind, panel.menu_commit_value = "sort", entries[1].value
        end
        show_menu("sort", entries)
    else
        if panel.sort_menu then Client.method(panel.sort_menu, "Hide") end
    end

    if menus_only then return end
    panel.scroll_rows = nil
    local main_cache = panel.main_cache
    if not main_cache or main_cache.chars ~= characters or main_cache.len ~= #(characters or {}) then
        local by_member, by_lower = {}, {}
        for _, ch in ipairs(characters or {}) do
            if type(ch.name) == "string" then
                local lk = Rule.lower_trim(ch.name)
                if lk ~= "" and not by_lower[lk] then by_lower[lk] = ch end
            end
            if ch.main and ch.member_id ~= nil then
                local list = by_member[ch.member_id]
                if not list then list = {}; by_member[ch.member_id] = list end
                list[#list + 1] = ch.name
            end
        end
        main_cache = {chars = characters, len = #(characters or {}), by_member = by_member, by_lower = by_lower}
        panel.main_cache = main_cache
    end
    local by_member, by_lower = main_cache.by_member, main_cache.by_lower
    local function resolve_main(name)
        local match = type(name) == "string" and by_lower[Rule.lower_trim(name)] or nil
        if not match then match = Rule.match_character(name, characters) end
        if not match or match.member_id == nil then return nil end
        local list = by_member[match.member_id]
        if list then
            for i = 1, #list do
                if list[i] ~= name then return list[i] end
            end
        end
        if match.member ~= name then return match.member end
    end

    local items, known
    local opts = {category = active_category, online_only = online_only, sort = sort_mode, lazy_crafters = true}
    if show_landing then
        view.craft_scroll_max = 0
        items, known = {}, (overview.total_crafters > 0 or overview.total_recipes > 0)
    elseif mode == "crafters" then
        items, known = Crafts.crafter_list(session, view.craft_query, profession, now, resolve_main, opts)
    else
        panel.search_buf = panel.search_buf or {}
        opts.into = panel.search_buf
        items, known = Crafts.grouped_recipes(session, view.craft_query, profession, now, resolve_main, opts)
    end

    local syncing = session and session.in_guild and (not session.roster or session.syncing)

    if show_landing then
        Client.method(panel.status, "Hide")
        Client.method(panel.list_pane, "Hide")
        Client.method(panel.detail_pane, "Hide")
        Client.method(panel.page_text, "Hide")

        local rt = panel.stat_tiles.recipes
        Client.method(rt.num, "SetText", tostring(overview.total_recipes))
        Client.method(rt.lbl, "SetText", overview.total_recipes == 1 and "Shared recipe" or "Shared recipes")
        Client.method(rt.cue, "SetText", overview.total_recipes > 0 and "Browse all" or "None yet")
        Client.method(rt.button, overview.total_recipes > 0 and "Enable" or "Disable")

        local ot = panel.stat_tiles.online
        Client.method(ot.num, "SetText", tostring(overview.online_crafters))
        Client.method(ot.lbl, "SetText", overview.online_crafters == 1 and "Crafter online" or "Crafters online")
        Client.method(ot.cue, "SetText", overview.online_crafters > 0 and "View online" or "")
        Client.method(ot.button, overview.online_crafters > 0 and "Enable" or "Disable")

        local ct = panel.stat_tiles.crafters
        Client.method(ct.num, "SetText", tostring(overview.total_crafters))
        Client.method(ct.lbl, "SetText", overview.total_crafters == 1 and "Guild crafter" or "Guild crafters")
        Client.method(ct.cue, "SetText", overview.active_professions > 0
            and (tostring(overview.active_professions) .. (overview.active_professions == 1 and " profession" or " professions")) or "")
        Client.method(ct.button, overview.total_crafters > 0 and "Enable" or "Disable")

        local ordered = {}
        for _, code in ipairs(Crafts.codes) do
            ordered[#ordered + 1] = {code = code, label = Crafts.labels[code], stat = counts[code]}
        end
        table.sort(ordered, function(a, b)
            local ar = a.stat.unique_recipes > 0 and 2 or (a.stat.crafters > 0 and 1 or 0)
            local br = b.stat.unique_recipes > 0 and 2 or (b.stat.crafters > 0 and 1 or 0)
            if ar ~= br then return ar > br end
            return a.label < b.label
        end)

        for i, card in ipairs(panel.landing_cards) do
            local entry = ordered[i]
            local st = entry.stat
            local active = st.crafters > 0
            local rcount = st.unique_recipes
            local has_recipes = rcount > 0
            card.code = entry.code
            card.active = active
            card.has_recipes = has_recipes
            Client.method(card.button, active and "Enable" or "Disable")
            if card.icon then
                local tex_path = "Interface\\AddOns\\TigerQuartermaster\\Media\\" .. entry.code
                if tex_path and type(card.icon.SetTexture) == "function" then
                    pcall(card.icon.SetTexture, card.icon, tex_path)
                end
                if type(card.icon.SetAlpha) == "function" then
                    pcall(card.icon.SetAlpha, card.icon, active and 0.9 or 0.3)
                end
            end
            Client.method(card.title, "SetText", entry.label)
            if active then
                lp_paint(card.title, C.head_text)
                -- Two facts with a gap and no slash: the number in the key color, then its word, muted.
                local function fact(n, one, many) return LP.CODE.key .. tostring(n) .. "|r " .. LP.CODE.muted .. (n == 1 and one or many) .. "|r" end
                local cn = fact(st.crafters, "crafter", "crafters")
                if has_recipes then
                    Client.method(card.sub, "SetText", fact(rcount, "recipe", "recipes") .. "  " .. cn)
                else
                    local tail = RANK_ONLY_PROFESSION[entry.code] and "Rank only" or "Not scanned yet"
                    Client.method(card.sub, "SetText", cn .. "   " .. LP.CODE.muted .. tail .. "|r")
                end
                if st.online > 0 then
                    Client.method(card.online_txt, "SetText", LP.CODE.ok .. tostring(st.online) .. "|r " .. LP.CODE.muted .. "on|r")
                else
                    Client.method(card.online_txt, "SetText", "")
                end
            else
                Client.safe_text_color(card.title, unpack(C.mut))
                Client.method(card.sub, "SetText", "No crafters yet")
                Client.safe_text_color(card.sub, unpack(C.mut))
                Client.method(card.online_txt, "SetText", "")
            end
            Client.method(card.button, "Show")
        end

        Client.method(panel.landing_hint, "SetText", (not known and syncing)
            and "Syncing guild crafts..."
            or "Open any profession window in game to share or update your recipes.")
        Client.method(panel.landing_pane, "Show")
        Client.method(panel.panel, "Show")
        return
    end

    panel.ensure_split_ui()
    Client.method(panel.landing_pane, "Hide")
    Client.method(panel.status, "Show")
    Client.method(panel.list_pane, "Show")
    Client.method(panel.detail_pane, "Show")
    Client.method(panel.page_text, "Show")

    -- Resolve selected item in the left list (auto-select first row if current selection disappeared).
    local item_rows = items.rows or items
    local item_count = items.n or #item_rows
    local selected = nil
    if view.craft_selected then
        for i = 1, item_count do
            local item = item_rows[i]
            if item.key == view.craft_selected then selected = item; break end
        end
    end
    if not selected and item_count > 0 then
        selected = item_rows[1]
        if view.craft_selected ~= selected.key then
            view.craft_selected = selected.key
            view.craft_detail_scroll = 0
        end
    elseif not selected then
        view.craft_selected = nil
        view.craft_detail_scroll = 0
    end

    render_craft_list(api, view, panel, items, mode, known, syncing)
    if mode == "recipes" and view.craft_scroll_max > 0 then
        panel.scroll_rows = items
    end

    -- Right detail pane rendering.
    local function hide_materials()
        Client.method(panel.mats_head, "Hide")
        Client.method(panel.mats_count, "Hide")
        if panel.mats_div then Client.method(panel.mats_div, "Hide") end
        for _, rr in ipairs(panel.reagent_rows) do
            rr.item_id = nil
            Client.method(rr.button, "Hide")
        end
    end

    if not selected then
        hide_materials()
        panel.hero_ref.recipe, panel.hero_ref.prof_label = nil, nil
        Client.method(panel.hero, "Hide")
        Client.method(panel.detail_head, "Hide")
        Client.method(panel.detail_count, "Hide")
        for _, pill in ipairs(panel.crafter_prof_pills) do
            pill.code = nil
            Client.method(pill.button, "Hide")
        end
        for _, cr in ipairs(panel.crafter_rows) do Client.method(cr.frame, "Hide") end
        for _, kr in ipairs(panel.known_rows) do Client.method(kr.button, "Hide") end
        update_scrollbar(panel.detail_scroll, 0, 1, 0)
        Client.method(panel.detail_empty, "SetText", known and "Select a craft to view crafters." or "Open a profession window to scan.")
        Client.method(panel.detail_empty, "Show")
    elseif selected.kind == "crafter" then
        panel.ensure_crafter_detail()
        hide_materials()
        Client.method(panel.detail_empty, "Hide")
        panel.hero_ref.recipe, panel.hero_ref.prof_label = nil, nil
        Client.method(panel.hero, "SetHeight", 38)
        Client.method(panel.hero, "EnableMouse", false)
        Client.method(panel.hero, "Show")
        Client.method(panel.hero_ibox, "Hide")
        if panel.hero_dot then
            set_bg_color(panel.hero_dot, Client.channels(selected.online and C.ok or C.edge, 0.98))
            Client.method(panel.hero_dot, "Show")
        end
        local who = UI.player_name(selected.character)
        if who == selected.character and selected.main and selected.main ~= selected.character then who = who .. " (" .. selected.main .. ")" end
        Client.method(panel.hero_title, "ClearAllPoints")
        Client.method(panel.hero_title, "SetPoint", "TOPLEFT", panel.hero, "TOPLEFT", 20, -4)
        Client.method(panel.hero_title, "SetWidth", 218)
        Client.method(panel.hero_title, "SetText", short_text(who, 28))
        Client.safe_text_color(panel.hero_title, unpack(C.ink))

        local profs = selected.professions or {}
        local active_prof = nil
        if view.craft_detail_profession then
            for _, p in ipairs(profs) do
                if p.profession == view.craft_detail_profession then active_prof = p; break end
            end
        end
        if not active_prof and profession then
            for _, p in ipairs(profs) do
                if p.profession == profession then active_prof = p; break end
            end
        end
        if not active_prof then
            active_prof = profs[1]
            view.craft_detail_profession = active_prof and active_prof.profession or nil
        end

        local prof_noun = #profs == 1 and "prof" or "profs"
        local summary_sub = (selected.online and (LP.CODE.ok .. "Online|r") or "Offline") .. "   " .. tostring(#profs) .. " " .. prof_noun
        if selected.total_recipes > 0 then
            summary_sub = summary_sub .. "   " .. tostring(selected.total_recipes) .. (selected.total_recipes == 1 and " recipe" or " recipes")
        end
        Client.method(panel.hero_sub, "ClearAllPoints")
        Client.method(panel.hero_sub, "SetPoint", "TOPLEFT", panel.hero, "TOPLEFT", 20, -21)
        Client.method(panel.hero_sub, "SetWidth", 224)
        Client.method(panel.hero_sub, "SetText", summary_sub)
        Client.method(panel.hero_note, "SetText", "")

        local shown_profs = math.min(#profs, CRAFT_DETAIL_PROFS)
        for i, pill in ipairs(panel.crafter_prof_pills) do
            local p = profs[i]
            if p then
                pill.code = p.profession
                local lbl = p.label
                if p.rank then lbl = lbl .. " " .. tostring(p.rank.skill) end
                Client.method(pill.label, "SetText", lbl)
                style_craft_control(pill, active_prof and p.profession == active_prof.profession, false)
                Client.method(pill.button, "Show")
            else
                pill.code = nil
                Client.method(pill.button, "Hide")
            end
        end
        local prof_rows_n = math.max(1, math.ceil(shown_profs / 2))
        local div_y = 48 + prof_rows_n * 23 + 3
        if panel.detail_div then
            Client.method(panel.detail_div, "ClearAllPoints")
            Client.method(panel.detail_div, "SetPoint", "TOPLEFT", panel.detail_pane, "TOPLEFT", 8, -div_y)
            Client.method(panel.detail_div, "SetPoint", "TOPRIGHT", panel.detail_pane, "TOPRIGHT", -8, -div_y)
        end

        for _, cr in ipairs(panel.crafter_rows) do Client.method(cr.frame, "Hide") end
        local recs = active_prof and active_prof.recipes or {}
        local prof_label = active_prof and active_prof.label or ""
        local head_y = div_y + 7
        Client.method(panel.detail_head, "ClearAllPoints")
        Client.method(panel.detail_head, "SetPoint", "TOPLEFT", panel.detail_pane, "TOPLEFT", 10, -head_y)
        local rank_txt = active_prof and active_prof.rank
            and (" " .. active_prof.rank.skill .. "/" .. active_prof.rank.max_skill) or ""
        Client.method(panel.detail_head, "SetText", LP.counted(short_text(prof_label .. rank_txt, 24), #recs))
        Client.method(panel.detail_head, "Show")

        local visible_known = math.max(4, math.min(CRAFT_DETAIL_RECIPES, math.floor((CRAFT_DETAIL_HEIGHT - (head_y + 18)) / 24)))
        local max_dscroll = math.max(0, #recs - visible_known)
        view.craft_detail_scroll = math.min(math.max(0, view.craft_detail_scroll or 0), max_dscroll)
        Client.method(panel.detail_count, "ClearAllPoints")
        Client.method(panel.detail_count, "SetPoint", "TOPRIGHT", panel.detail_pane, "TOPRIGHT", -10, -head_y)
        if active_prof and active_prof.observed then
            local age = observation_age(now, active_prof.observed.scanned_at)
            Client.method(panel.detail_count, "SetText", age)
            Client.safe_text_color(panel.detail_count, unpack(C.mut))
            Client.method(panel.detail_count, "Show")
        else
            Client.method(panel.detail_count, "Hide")
        end

        local rows_start_y = head_y + 18
        for i, kr in ipairs(panel.known_rows) do
            local rec = i <= visible_known and recs[view.craft_detail_scroll + i] or nil
            if rec and active_prof then
                kr.recipe = rec
                kr.profession = active_prof.profession
                kr.prof_label = prof_label
                kr.recipe_key = rec.item_id and (active_prof.profession .. ":item:" .. tostring(rec.item_id))
                    or (rec.recipe_id and (active_prof.profession .. ":recipe:" .. tostring(rec.recipe_id))
                        or (active_prof.profession .. ":name:" .. rec.recipe_name:lower()))
                set_recipe_icon_display(api, kr.icon, kr.iborder, rec)
                Client.method(kr.name, "SetText", short_text(rec.recipe_name, 29))
                local r, g, b = recipe_display_rgb(api, rec)
                Client.safe_text_color(kr.name, r, g, b)
                Client.method(kr.button, "ClearAllPoints")
                Client.method(kr.button, "SetPoint", "TOPLEFT", panel.detail_pane, "TOPLEFT", 8, -(rows_start_y + (i - 1) * 24))
                Client.method(kr.button, "Show")
            else
                kr.recipe, kr.recipe_key, kr.profession, kr.prof_label = nil, nil, nil, nil
                Client.method(kr.button, "Hide")
            end
        end
        if #recs == 0 and active_prof then
            local window = active_prof.profession == "mining" and "Smelting" or prof_label
            Client.method(panel.detail_empty, "ClearAllPoints")
            Client.method(panel.detail_empty, "SetPoint", "TOP", panel.detail_pane, "TOP", 0, -(rows_start_y + 34))
            Client.method(panel.detail_empty, "SetText", RANK_ONLY_PROFESSION[active_prof.profession] and "Only skill level is shared. No recipes."
                or ("Open " .. window .. " to scan recipes."))
            Client.method(panel.detail_empty, "Show")
        end
        update_scrollbar(panel.detail_scroll, view.craft_detail_scroll, visible_known, #recs,
            rows_start_y, math.max(24, visible_known * 24 - 2))
    else
        Client.method(panel.detail_empty, "Hide")
        for _, pill in ipairs(panel.crafter_prof_pills) do
            pill.code = nil
            Client.method(pill.button, "Hide")
        end
        if panel.detail_div then
            Client.method(panel.detail_div, "ClearAllPoints")
            Client.method(panel.detail_div, "SetPoint", "TOPLEFT", panel.detail_pane, "TOPLEFT", 8, -68)
            Client.method(panel.detail_div, "SetPoint", "TOPRIGHT", panel.detail_pane, "TOPRIGHT", -8, -68)
        end
        for _, kr in ipairs(panel.known_rows) do Client.method(kr.button, "Hide") end
        local prof_label = Crafts.labels[selected.profession]
        panel.hero_ref.recipe = selected.recipe
        panel.hero_ref.profession = selected.profession
        panel.hero_ref.prof_label = prof_label
        Client.method(panel.hero, "SetHeight", 58)
        Client.method(panel.hero, "EnableMouse", true)
        Client.method(panel.hero, "Show")
        if panel.hero_dot then Client.method(panel.hero_dot, "Hide") end
        Client.method(panel.hero_ibox, "Show")
        set_recipe_icon_display(api, panel.hero_icon, panel.hero_iborder, selected.recipe)
        Client.method(panel.hero_title, "ClearAllPoints")
        Client.method(panel.hero_title, "SetPoint", "TOPLEFT", panel.hero, "TOPLEFT", 46, -6)
        Client.method(panel.hero_title, "SetWidth", panel.detail_width - 64)
        Client.method(panel.hero_title, "SetText", selected.title)
        local r, g, b = recipe_display_rgb(api, selected.recipe)
        Client.safe_text_color(panel.hero_title, r, g, b)
        local sub = prof_label
        if selected.recipe and selected.recipe.category and selected.recipe.category ~= "" then
            sub = sub .. "   " .. LP.CODE.muted .. selected.recipe.category .. "|r"
        end
        Client.method(panel.hero_sub, "ClearAllPoints")
        Client.method(panel.hero_sub, "SetPoint", "TOPLEFT", panel.hero, "TOPLEFT", 46, -24)
        Client.method(panel.hero_sub, "SetWidth", panel.detail_width - 64)
        Client.method(panel.hero_sub, "SetText", sub)
        local note = ""
        if selected.recipe then
            if selected.recipe.item_name and selected.recipe.item_name ~= selected.recipe.recipe_name then
                note = "Creates: " .. selected.recipe.item_name:gsub("|", "||")
            elseif selected.recipe.item_id or selected.recipe.recipe_id then
                note = "Hover to view tooltip"
            end
        else
            local window = selected.profession == "mining" and "Smelting" or prof_label
            note = RANK_ONLY_PROFESSION[selected.profession] and "Rank only" or ("Open " .. window .. " to scan recipes")
        end
        Client.method(panel.hero_note, "ClearAllPoints")
        Client.method(panel.hero_note, "SetPoint", "TOPLEFT", panel.hero, "TOPLEFT", 46, -40)
        Client.method(panel.hero_note, "SetWidth", panel.detail_width - 64)
        Client.method(panel.hero_note, "SetText", note)

        local reagents = selected.recipe and (selected.recipe.reagents
            or selected.recipe.recipe_id and Client.get_recipe_reagents(api, selected.recipe.recipe_id)) or nil
        local head_y = 75
        if reagents and #reagents > 0 then
            local shown_mats = math.min(#reagents, CRAFT_DETAIL_REAGENTS)
            Client.method(panel.mats_head, "Show")
            Client.method(panel.mats_count, "SetText", tostring(#reagents) .. (#reagents == 1 and " mat" or " mats"))
            Client.method(panel.mats_count, "Show")
            for i = 1, shown_mats do
                local rr = panel.ensure_reagent_row(i)
                local reg = reagents[i]
                rr.item_id = reg.item_id
                local mr, mg, mb = Client.channels(C.ink)
                if type(reg.quality) == "number" and reg.quality >= 2 and QUALITY_COLORS[reg.quality] then
                    mr, mg, mb = quality_rgb(reg.quality)
                end
                set_border_color(rr.iborder, mr * 0.72, mg * 0.72, mb * 0.72, 0.85)
                if rr.icon then
                    if reg.icon and type(rr.icon.SetTexture) == "function" then
                        pcall(rr.icon.SetTexture, rr.icon, reg.icon)
                    elseif type(rr.icon.SetColorTexture) == "function" then
                        pcall(rr.icon.SetColorTexture, rr.icon, Client.channels(C.control, 0.96))
                    end
                end
                Client.method(rr.label, "SetText", tostring(reg.count) .. "x " .. reg.name)
                Client.safe_text_color(rr.label, mr, mg, mb)
                Client.method(rr.button, "Show")
            end
            for i = shown_mats + 1, #panel.reagent_rows do
                local rr = panel.reagent_rows[i]
                rr.item_id = nil
                Client.method(rr.button, "Hide")
            end
            local mat_rows = math.ceil(shown_mats / 2)
            local mats_div_y = 90 + mat_rows * 22 + 3
            if panel.mats_div then
                Client.method(panel.mats_div, "ClearAllPoints")
                Client.method(panel.mats_div, "SetPoint", "TOPLEFT", panel.detail_pane, "TOPLEFT", 8, -mats_div_y)
                Client.method(panel.mats_div, "SetPoint", "TOPRIGHT", panel.detail_pane, "TOPRIGHT", -8, -mats_div_y)
                Client.method(panel.mats_div, "Show")
            end
            head_y = mats_div_y + 7
        else
            hide_materials()
        end

        Client.method(panel.detail_head, "ClearAllPoints")
        Client.method(panel.detail_head, "SetPoint", "TOPLEFT", panel.detail_pane, "TOPLEFT", 10, -head_y)
        Client.method(panel.detail_count, "ClearAllPoints")
        Client.method(panel.detail_count, "SetPoint", "TOPRIGHT", panel.detail_pane, "TOPRIGHT", -10, -head_y)

        local crafters = Crafts.sort_group_crafters(session, selected)
        panel.hero_ref.crafters = crafters
        Client.method(panel.detail_head, "SetText", LP.counted("Who can craft this", #crafters))
        Client.method(panel.detail_head, "Show")
        Client.method(panel.detail_count, "SetText", tostring(selected.online_count) .. "/" .. #crafters .. " online")
        if selected.online_count > 0 then
            Client.safe_text_color(panel.detail_count, unpack(C.ok))
        else
            Client.safe_text_color(panel.detail_count, unpack(C.mut))
        end
        Client.method(panel.detail_count, "Show")

        local crafters_y = head_y + 18
        local list_bottom = selected.recipe and CRAFT_DETAIL_HEIGHT - RECIPE_ORDER_FOOTER or CRAFT_DETAIL_HEIGHT - 4
        local visible_crafters = math.min(CRAFT_DETAIL_CRAFTERS, math.floor((list_bottom - crafters_y) / 32))
        local max_dscroll = math.max(0, #crafters - visible_crafters)
        view.craft_detail_scroll = math.min(math.max(0, view.craft_detail_scroll or 0), max_dscroll)
        for i, cr in ipairs(panel.crafter_rows) do
            local c = i <= visible_crafters and crafters[view.craft_detail_scroll + i] or nil
            if c then
                if cr.dot then
                    set_bg_color(cr.dot, Client.channels(c.online and C.ok or C.edge, 0.98))
                end
                local who = UI.player_name(c.character)
                if who == c.character and c.main and c.main ~= c.character then who = who .. " (" .. c.main .. ")" end
                Client.method(cr.name, "SetText", who)
                Client.safe_text_color(cr.name, unpack(c.online and C.ink or C.mut))
                Client.method(cr.skill, "SetText", c.rank and (c.rank.skill .. "/" .. c.rank.max_skill) or "")
                Client.safe_text_color(cr.skill, unpack(C.ink))
                local age = observation_age(now, c.observed.scanned_at)
                local source = CRAFT_SOURCES[c.observed.source] or "Guild"
                local state_txt = c.online and "Online" or "Offline"
                Client.method(cr.meta, "SetText", state_txt)
                lp_paint(cr.meta, c.online and C.ok or C.muted)
                Client.method(cr.age, "SetText", age)
                cr.source, cr.name_text = source, who
                Client.method(cr.frame, "ClearAllPoints")
                Client.method(cr.frame, "SetPoint", "TOPLEFT", panel.detail_pane, "TOPLEFT", 8, -(crafters_y + (i - 1) * 32))
                Client.method(cr.frame, "Show")
            else
                Client.method(cr.frame, "Hide")
            end
        end
        update_scrollbar(panel.detail_scroll, view.craft_detail_scroll, visible_crafters, #crafters,
            crafters_y, math.max(30, visible_crafters * 32 - 2))
    end
    Client.method(panel.panel, "Show")
end

local order_material_labels = {none = "None", partial = "Some materials", have = "All materials"}

local function order_target_id(value, characters)
    local name = Rule.lower_trim(value)
    if name == "" or (#name >= 17 and #name <= 20 and name:match("^%d+$")) then return name end

    local match = Rule.match_character(name, characters)
    if not match then return nil end
    local id = tostring(match.member_id or "")
    if #id < 17 or #id > 20 or not id:match("^%d+$") then return nil end
    local full_name = Rule.lower_trim(match.name)
    for _, character in ipairs(characters) do
        if Rule.lower_trim(character.name) == full_name and tostring(character.member_id) ~= id then return nil end
    end
    return id
end

local function form_box(api, parent, x, y, w, max_bytes)
    local box = Client.create_search_box(api, parent)
    if not box then return nil end
    Client.method(box, "SetPoint", "TOPLEFT", parent, "TOPLEFT", x, -y)
    Client.method(box, "SetSize", w, UI.PAGE.ACTION_H)
    Client.method(box, "SetMaxBytes", max_bytes)
    Client.method(box, "EnableMouse", true)
    local fill = Client.safe_color_texture(box, "BACKGROUND", Client.channels(C.dark, 0.98))
    Client.method(fill, "SetAllPoints", box)
    local border = add_border(box, unpack(C.controlEdge))
    Client.method(box, "SetScript", "OnEditFocusGained", function() set_border_color(border, unpack(C.brand)) end)
    Client.method(box, "SetScript", "OnEditFocusLost", function() set_border_color(border, unpack(C.controlEdge)) end)
    return box
end

local function build_order_request_form(api, parent, width, on_action, current_view)
    local card_w = width
    -- The title and the close button of the window stand above the form.
    local top = UI.PAGE.HEAD_UP
    local card = Client.create_frame(api, "Frame", nil, parent)
    Client.method(card, "SetPoint", "TOPLEFT", parent, "TOPLEFT", 0, -top)
    Client.method(card, "SetSize", card_w, UI.PAGE.BOX_END - top)

    local function text(label, font, x, y, w, parent)
        local line = make_font(api, parent or card, font, "LEFT")
        Client.method(line, "SetPoint", "TOPLEFT", card, "TOPLEFT", x, -y)
        Client.method(line, "SetWidth", w)
        Client.method(line, "SetText", label)
        return line
    end

    local recipe_card = Client.create_frame(api, "Frame", nil, card)
    Client.method(recipe_card, "SetPoint", "TOPLEFT", card, "TOPLEFT", 354, 0)
    Client.method(recipe_card, "SetSize", card_w - 354, UI.PAGE.BOX_END - top - 56)
    make_line(recipe_card, "left", 1, C.bevel, "BORDER", 0.92)
    local recipe_icon = Client.safe_icon_texture(recipe_card, "ARTWORK")
    Client.method(recipe_icon, "SetPoint", "TOPLEFT", card, "TOPLEFT", 370, -8)
    Client.method(recipe_icon, "SetSize", 32, 32)
    local recipe = text("", "GameFontNormalLarge", 410, 8, card_w - 410, recipe_card)
    Client.method(recipe, "SetWordWrap", false)
    lp_paint(recipe, C.title)
    local function label_text(label, x, y, w) return make_label(api, card, label, x, -y, w) end
    local info = text("", "GameFontHighlightSmall", 370, 50, card_w - 370, recipe_card)
    Client.method(info, "SetSpacing", 2)
    local option_x = 0
    local option_w = 338
    local status = text("", "GameFontHighlightSmall", option_x, 282, option_w)
    local validation_hint
    lp_paint(info, C.muted)
    lp_paint(status, C.muted)

    local function field(label, x, y, w, max_bytes)
        label_text(label, x, y, w)
        local box = form_box(api, card, x, y + 17, w, max_bytes)
        if not box then return nil end
        Client.method(box, "SetScript", "OnTextChanged", function()
            if validation_hint then
                validation_hint = nil
                Client.method(status, "SetText", "")
            end
            if label == "Quantity (1-20)" and current_view().order_create then on_action("orders_refresh") end
        end)
        return box
    end

    local quantity = field("Quantity (1-20)", option_x, 8, 104, 2)
    Client.method(quantity, "SetNumeric", true)
    local note = field("Note (optional)", option_x, 197, option_w, WorkOrders.NOTE_BYTES)
    label_text("Materials", option_x, 57, option_w)
    local material, personal, crafter_index = "none", false, 1
    local material_buttons = {}
    for i, choice in ipairs({{"have", "I supply all"}, {"partial", "I supply some"}, {"none", "I supply none"}}) do
        local b = UI.make_filter_segment(api, card, math.floor(option_w / 3) - 2, choice[2], function()
            material = choice[1]
            on_action("orders_refresh")
        end)
        Client.method(b.button, "SetPoint", "TOPLEFT", card, "TOPLEFT", option_x + (i - 1) * math.floor(option_w / 3), -74)
        material_buttons[i] = b
    end
    local supply_hint = text("The crafter supplies the remaining materials.", "GameFontDisableSmall", option_x, 104, option_w)
    lp_paint(supply_hint, C.muted)
    label_text("Order type", option_x, 124, option_w)
    local guild = UI.make_filter_segment(api, card, math.floor(option_w / 2) - 2, "Guild (any crafter)", function()
        personal = false; on_action("orders_refresh")
    end)
    Client.method(guild.button, "SetPoint", "TOPLEFT", card, "TOPLEFT", option_x, -140)
    local personal_button = UI.make_filter_segment(api, card, math.floor(option_w / 2) - 2, "Personal", function()
        personal = true; on_action("orders_refresh")
    end)
    Client.method(personal_button.button, "SetPoint", "TOPLEFT", card, "TOPLEFT", option_x + math.floor(option_w / 2), -140)
    local crafter
    crafter = make_button(api, card, option_w, UI.PAGE.ACTION_H, "", "GameFontHighlightSmall", function()
        local list = current_view().order_crafters or {}
        local rows = {}
        for _, online in ipairs({true, false}) do
            for index, entry in ipairs(list) do
                if (entry.online == true) == online then
                    rows[#rows + 1] = {text = entry.character .. (online and " (online)" or ""), active = index == crafter_index,
                        action = function()
                            if current_view().order_crafters ~= list or list[index] ~= entry then return end
                            crafter_index = index
                            on_action("orders_refresh")
                        end}
                end
            end
        end
        UI.menu(api):toggle(crafter.button, rows, option_w)
    end)
    Client.method(crafter.button, "SetPoint", "TOPLEFT", card, "TOPLEFT", option_x, -170)
    local submit = make_button(api, card, 132, UI.PAGE.ACTION_H, "Place order", "GameFontNormalSmall", function()
        local view = current_view()
        local data = view.last_extra and view.last_extra.orders_data or (view.last_state and view.last_state.data)
        local selected_crafter = (view.order_crafters or {})[crafter_index]
        local target = personal and selected_crafter and order_target_id(selected_crafter.character, data and data.characters) or ""
        if personal and (not selected_crafter or not target or target == "") then
            validation_hint = "Crafter name is missing or matches more than one guild member."
            Client.method(status, "SetText", validation_hint)
            return
        end
        local amount = tonumber(Client.method(quantity, "GetText"))
        if not amount or amount < 1 or amount > 20 or amount % 1 ~= 0 then
            validation_hint = "Enter a whole quantity from 1 to 20."
            Client.method(status, "SetText", validation_hint)
            return
        end
        on_action("orders_queue", {op = "create", recipe = view.order_recipe, quantity = amount,
            materials = material, target_member_id = target, note = Client.method(note, "GetText") or ""})
    end)
    Client.method(submit.button, "SetPoint", "BOTTOMRIGHT", card, "BOTTOMRIGHT", 0, 16)
    UI.set_primary(submit)
    local submit_note = make_reload_note(api, card, "right")
    Client.method(submit_note.frame, "SetPoint", "BOTTOM", card, "BOTTOM", 0, 24)
    local back = make_button(api, card, 74, UI.PAGE.ACTION_H, "Back", "GameFontHighlightSmall", function()
        current_view().order_create = false
        on_action("orders_refresh")
    end)
    Client.method(back.button, "SetPoint", "BOTTOMLEFT", card, "BOTTOMLEFT", 0, 16)
    style_craft_control(back, false, false)

    Client.method(card, "SetScript", "OnHide", function()
        Client.method(quantity, "ClearFocus")
        Client.method(note, "ClearFocus")
    end)
    Client.method(card, "Hide")

    return {
        reset = function()
            material, personal, crafter_index = "none", false, 1
            validation_hint = nil
            Client.method(quantity, "SetText", "1")
            Client.method(note, "SetText", "")
        end,
        render = function(visible, binding, hint)
            Client.method(card, visible and "Show" or "Hide")
            if not visible then return end
            local view = current_view()
            Client.method(recipe, "SetText", tostring(view.order_recipe_name or view.order_recipe or ""):gsub("|", "||"))
            local rec = view.order_recipe_data
            set_recipe_icon_display(api, recipe_icon, nil, rec)
            local lines = {"Creates: " .. tostring(rec and rec.item_name or view.order_recipe_name or "")}
            local regs = rec and (rec.reagents or rec.recipe_id and Client.get_recipe_reagents(api, rec.recipe_id)) or nil
            for _, reg in ipairs(regs or {}) do
                lines[#lines + 1] = tostring((tonumber(reg.count) or 0) * (tonumber(Client.method(quantity, "GetText")) or 1)) .. "x " .. tostring(reg.name)
            end
            Client.method(info, "SetText", table.concat(lines, "\n"))
            for i, value in ipairs({"have", "partial", "none"}) do UI.style_filter_segment(material_buttons[i], material == value) end
            UI.style_filter_segment(guild, not personal)
            UI.style_filter_segment(personal_button, personal)
            local crafters = view.order_crafters or {}
            crafter_index = math.min(crafter_index, math.max(1, #crafters))
            Client.method(crafter.label, "SetText", crafters[crafter_index] and crafters[crafter_index].character or "No synced crafters")
            Client.method(crafter.button, personal and "Show" or "Hide")
            Client.method(crafter.button, #crafters > 1 and "Enable" or "Disable")
            local editable = quantity and note
            Client.method(submit.button, editable and "Show" or "Hide")
            local message = not editable and "Text fields are unavailable in this game window."
                or hint
                or not binding and "The Tiger app is still linking your account. Place order saves your request. It is sent when the link finishes. The Discord command /craft order works right away."
                or ""
            Client.method(status, "SetText", validation_hint or message)
            local demo = view.last_extra and (view.last_extra.run_mode == "demo_lm" or view.last_extra.run_mode == "demo_raider")
            Client.method(submit_note.frame, editable and binding and not demo and "Show" or "Hide")
        end,
    }
end

-- ----- The Calendar page
-- View code only. The data and the commands are in Calendar.lua, and the actions are in Main.lua. The page reads
-- one model (extra.calendar) and sends actions through on_action. It holds no rule: the server decides what is allowed.
local CALENDAR_TOP = UI.PAGE.HEAD_UP
local CALENDAR_ROWS = math.floor((UI.PAGE.BOX_END - CALENDAR_TOP - 26) / 40)
local CALENDAR_ROW_H = 40
local CALENDAR_LIST_W = 192
local CALENDAR_KIND_LABEL = {dungeon = "Dungeon", battleground = "Battleground", raid = "Raid", general = "Guild event"}
local CALENDAR_KIND_ORDER = {"dungeon", "battleground", "raid", "general"}
local CALENDAR_REASON_LABEL = {work = "Work", family = "Family", travel = "Travel", other = "Other"}
local CALENDAR_REASON_ORDER = {"work", "family", "travel", "other"}
local CALENDAR_SIZES = {10, 20, 40}
function UI.calendar_clamp_text(text, fits)
    if fits(text) then return text end
    local ends = {0}
    for pos in text:gmatch("()[^\128-\191][\128-\191]*") do ends[#ends + 1] = pos end
    ends[#ends + 1] = #text + 1
    local lo, hi = 1, #ends - 1
    while lo < hi do
        local mid = math.floor((lo + hi + 1) / 2)
        if fits(text:sub(1, ends[mid + 1] - 1) .. "...") then lo = mid else hi = mid - 1 end
    end
    return text:sub(1, ends[lo + 1] - 1) .. "..."
end

function UI.calendar_roster_columns(width, min_column_width)
    return width >= 3 * min_column_width and 3 or 2
end

function UI.calendar_roster_lines(event, api, columns, drop)
    columns = columns or 3
    local lines = {}
    for _, option in ipairs(event.options or {}) do
        local places = option.capacity and ("/" .. option.capacity) or ""
        if #lines > 0 then lines[#lines + 1] = {} end
        local icon = ""
        if ns and ns.RaidTools and (option.id == "tank" or option.id == "healer" or option.id == "dps") then
            icon = ns.RaidTools.assignment_icon(option.id, 14, drop) .. " "
        end
        lines[#lines + 1] = {icon .. option.label .. " " .. LP.CODE.count .. option.confirmed_count .. places .. "|r", heading = "role"}
        for _, which in ipairs({"confirmed", "waiting"}) do
            local rows = Calendar.rows(option, which)
            if which == "waiting" and option.waiting_count > 0 then
                lines[#lines + 1] = {}
                lines[#lines + 1] = {"Waiting " .. LP.CODE.count .. option.waiting_count .. "|r", heading = "waiting"}
            end
            for i, row in ipairs(rows) do
                local col = (i - 1) % columns + 1
                if col == 1 then lines[#lines + 1] = {} end
                local class = string.upper(row.class or "")
                local color = Client.class_color(api or {}, class)
                local name = UI.player_name(row.name)
                if color then name = "|cff" .. color .. name .. "|r" end
                lines[#lines][col] = (row.seq and (row.seq .. " ") or "") .. Client.class_icon(api or {}, class, drop) .. name
            end
        end
    end
    return lines
end

function UI.calendar_cells(month, events, day_for, limit)
    local grid = Calendar.month_grid(month) or {}
    while #grid > 0 and #grid < 42 do grid[#grid + 1] = Calendar.add_days(grid[#grid], 1) end
    local by_day, cells = {}, {}
    for _, event in ipairs(events) do
        local day = day_for(event)
        if day then
            by_day[day] = by_day[day] or {}
            table.insert(by_day[day], event)
        end
    end
    for i, day in ipairs(grid) do
        local all = by_day[day] or {}
        local shown = math.min(#all, limit)
        cells[i] = {day = day, events = all, shown = shown, more = #all - shown}
    end
    return cells
end

local function calendar_local_day(api, event)
    if type(api.date) == "function" then
        local ok, day = pcall(api.date, "%Y-%m-%d", event.starts_at)
        if ok and Calendar.valid_date(day) then return day end
    end
    return event.local_date or event.day
end

UI.calendar_local_day = calendar_local_day

local function calendar_field(api, parent, x, y, w, max_bytes)
    local label = make_label(api, parent, "", x, -y, w)
    return {label = label, box = form_box(api, parent, x, y + 16, w, max_bytes)}
end

-- The slots of the form: where each box sits. A mode picks the slots that it uses and names them.
local CALENDAR_SLOTS = {
    {x = 12, y = 72, w = 480, bytes = 120}, {x = 12, y = 276, w = 480, bytes = 200},
}

local function build_calendar_panel(api, parent, content_x, inner_w, on_action, current_view)
    local panel = Client.create_frame(api, "Frame", nil, parent)
    Client.method(panel, "SetPoint", "TOPLEFT", parent, "TOPLEFT", content_x, -UI.PAGE.TOP)
    Client.method(panel, "SetSize", inner_w, CRAFTS_PANEL_HEIGHT)
    Client.method(panel, "Hide")
    local cp = {inner_w = inner_w, panel = panel, rows = {}, options = {}, actions = {}, slots = {}, kind_buttons = {}, size_buttons = {}, days = {}}

    -- The tab strip is the first element of the page. The buttons of the page sit at its right end.
    -- The foot of the page has one sentence at the left and the freshness at the right edge.
    cp.status = make_font(api, panel, "GameFontHighlightSmall", "LEFT")
    Client.method(cp.status, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -UI.PAGE.BOX_END - UI.PAGE.FOOT)
    Client.method(cp.status, "SetWidth", inner_w - 250)
    Client.method(cp.status, "SetWordWrap", false)
    lp_paint(cp.status, C.muted)
    cp.fresh = make_font(api, panel, "GameFontDisableSmall", "RIGHT")
    Client.method(cp.fresh, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", 0, -UI.PAGE.BOX_END - UI.PAGE.FOOT)
    Client.method(cp.fresh, "SetWidth", 240)
    lp_paint(cp.fresh, C.muted)
    cp.new_event = make_button(api, panel, 76, UI.PAGE.ACTION_H, "New event", "GameFontNormalSmall", function() on_action("calendar_form", "create") end)
    cp.away = make_button(api, panel, 76, UI.PAGE.ACTION_H, "Away days", "GameFontNormalSmall", function() on_action("calendar_form", "away") end)
    add_hover(cp.new_event)
    add_hover(cp.away)
    cp.notice = make_font(api, panel, "GameFontHighlightSmall", "LEFT")
    Client.method(cp.notice, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -UI.PAGE.BOX_END - UI.PAGE.FOOT)
    Client.method(cp.notice, "SetWidth", inner_w - 250)
    lp_paint(cp.notice, C.warn)
    cp.dismiss = make_button(api, panel, 56, 16, "OK", "GameFontDisableSmall", function() on_action("calendar_dismiss") end)
    Client.method(cp.dismiss.button, "SetPoint", "LEFT", cp.notice, "RIGHT", 8, 0)
    cp.check = make_button(api, panel, 82, UI.PAGE.ACTION_H, "Check again", "GameFontNormalSmall", function() on_action("calendar_check") end)

    cp.no_data = Client.create_frame(api, "Frame", nil, panel)
    Client.method(cp.no_data, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -UI.PAGE.HEAD_UP)
    Client.method(cp.no_data, "SetSize", inner_w, 56)
    make_well(cp.no_data)
    local no_data_title = make_font(api, cp.no_data, "GameFontNormal", "LEFT")
    Client.method(no_data_title, "SetPoint", "TOPLEFT", cp.no_data, "TOPLEFT", 12, -10)
    Client.method(no_data_title, "SetText", "The events are not on your PC yet")
    lp_paint(no_data_title, C.title)
    local no_data_text = make_font(api, cp.no_data, "GameFontHighlightSmall", "LEFT")
    Client.method(no_data_text, "SetPoint", "TOPLEFT", cp.no_data, "TOPLEFT", 12, -30)
    Client.method(no_data_text, "SetWidth", inner_w - 24)
    Client.method(no_data_text, "SetText", "Run the Tiger installer from tigerteam.gg/addon. After it updates, type /reload.")
    lp_paint(no_data_text, C.muted)
    cp.day_back = make_button(api, panel, 52, UI.PAGE.ACTION_H, "Back", "GameFontHighlightSmall", function() on_action("calendar_day", nil) end)
    Client.method(cp.day_back.button, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 244, UI.PAGE.HEAD_ACTION_OFF)
    -- Month grid built lazily when Month view opens; day chips created on demand per event.
    local cell_w = math.floor(inner_w / 7)
    function cp.ensure_chip(cell, cell_idx, j)
        local chip = cell.chips[j]
        if chip then return chip end
        chip = make_button(api, cell.button, cell_w - 4, 12, "", "GameFontHighlightSmall", function()
            local c = current_view().calendar_cells and current_view().calendar_cells[cell_idx]
            local e = c and c.events[j <= c.shown and j or 1]
            if e then on_action("calendar_day", c.day, e.id) end
        end)
        Client.method(chip.button, "SetPoint", "TOPLEFT", cell.button, "TOPLEFT", 2, -14 - (j - 1) * 13)
        Client.method(chip.label, "ClearAllPoints")
        Client.method(chip.label, "SetPoint", "TOPLEFT", chip.button, "TOPLEFT", 3, -2)
        Client.method(chip.label, "SetJustifyH", "LEFT")
        Client.method(chip.label, "SetWidth", cell_w - 10)
        Client.method(chip.label, "SetWordWrap", false)
        Client.method(chip.button, "SetScript", "OnEnter", function(owner)
            local c = current_view().calendar_cells and current_view().calendar_cells[cell_idx]
            local e = c and c.events[j]
            if e and j <= c.shown then
                local state = e.status == "cancelled" and " Cancelled." or e.mine and (e.mine.status == "waiting" and " You are on the waiting list." or " You are signed up.") or ""
                local count = 0
                for _, option in ipairs(e.options) do count = count + option.confirmed_count end
                local places = e.capacity and (count .. "/" .. e.capacity) or (count .. " going")
                Client.strategy_tooltip(api, owner, e.title, Client.format_when(api, e.starts_at) .. " your time. " .. (CALENDAR_KIND_LABEL[e.kind] or e.kind) .. ", " .. places .. "." .. state)
            elseif c and j > c.shown then
                Client.strategy_tooltip(api, owner, c.day, "Open the full list for this day.")
            end
        end)
        Client.method(chip.button, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
        cell.chips[j] = chip
        return chip
    end
    function cp.ensure_month()
        if cp.month then return cp.month end
        cp.month = Client.create_frame(api, "Frame", nil, panel)
        Client.method(cp.month, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -CALENDAR_TOP)
        Client.method(cp.month, "SetSize", inner_w, UI.PAGE.H - CALENDAR_TOP)
        cp.prev_month = make_button(api, cp.month, 24, UI.PAGE.ACTION_H, "<", "GameFontHighlightSmall", function() on_action("calendar_month", -1) end)
        Client.method(cp.prev_month.button, "SetPoint", "TOPLEFT", cp.month, "TOPLEFT", 0, 0)
        cp.next_month = make_button(api, cp.month, 24, UI.PAGE.ACTION_H, ">", "GameFontHighlightSmall", function() on_action("calendar_month", 1) end)
        Client.method(cp.next_month.button, "SetPoint", "TOPLEFT", cp.month, "TOPLEFT", 152, 0)
        for _, entry in ipairs({{cp.prev_month, -math.pi / 2}, {cp.next_month, math.pi / 2}}) do
            local caret = make_caret(entry[1].button, 12)
            if caret and type(caret.SetRotation) == "function" then
                Client.method(caret, "SetPoint", "CENTER", entry[1].button, "CENTER", 0, 0)
                Client.method(caret, "SetRotation", entry[2])
                Client.method(entry[1].label, "SetText", "")
            elseif caret then
                Client.method(caret, "Hide")
            end
        end
        cp.today = make_button(api, cp.month, 52, UI.PAGE.ACTION_H, "Today", "GameFontHighlightSmall", function() on_action("calendar_today") end)
        Client.method(cp.today.button, "SetPoint", "TOPLEFT", cp.month, "TOPLEFT", 180, 0)
        cp.month_note = make_font(api, cp.month, "GameFontDisableSmall", "LEFT")
        Client.method(cp.month_note, "SetPoint", "TOPLEFT", cp.month, "TOPLEFT", 0, -496)
        Client.method(cp.month_note, "SetWidth", inner_w)
        cp.legend = make_font(api, cp.month, "GameFontDisableSmall", "LEFT")
        Client.method(cp.legend, "SetPoint", "TOPLEFT", cp.month, "TOPLEFT", 0, -480)
        Client.method(cp.legend, "SetWidth", inner_w)
        Client.method(cp.legend, "SetText", LP.CODE.accent .. "Raid|r   " .. LP.CODE.info .. "Dungeon|r   " .. LP.CODE.epic .. "Battleground|r   Guild event      " .. LP.CODE.ok .. "You are in|r   " .. LP.CODE.warn .. "Waiting list|r   Away")
        cp.month_title = make_font(api, cp.month, "GameFontNormal", "CENTER")
        Client.method(cp.month_title, "SetPoint", "TOPLEFT", cp.month, "TOPLEFT", 28, -6)
        Client.method(cp.month_title, "SetWidth", 120)
        for i, label in ipairs({"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"}) do
            local heading = make_font(api, cp.month, "GameFontDisableSmall", "CENTER")
            local left = math.floor((i - 1) * inner_w / 7)
            local right = math.floor(i * inner_w / 7)
            Client.method(heading, "SetPoint", "TOPLEFT", cp.month, "TOPLEFT", left, -25)
            Client.method(heading, "SetWidth", right - left)
            Client.method(heading, "SetText", label)
        end
        for i = 1, 42 do
            local cell = make_button(api, cp.month, cell_w - 1, 44, "", "GameFontDisableSmall", function()
                local cell_data = current_view().calendar_cells and current_view().calendar_cells[i]
                local first = cell_data and cell_data.events[1]
                if first then on_action("calendar_day", cell_data.day, first.id) end
            end)
            Client.method(cell.label, "ClearAllPoints")
            Client.method(cell.label, "SetPoint", "TOPLEFT", cell.button, "TOPLEFT", 3, -2)
            Client.method(cell.label, "SetWidth", cell_w - 6)
            Client.method(cell.label, "SetJustifyH", "LEFT")
            Client.method(cell.button, "SetScript", "OnEnter", function(owner)
                local c = current_view().calendar_cells and current_view().calendar_cells[i]
                if c then Client.strategy_tooltip(api, owner, c.day, #c.events .. (#c.events == 1 and " event" or " events")) end
            end)
            Client.method(cell.button, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
            cell.chips = {}
            cp.days[i] = cell
        end
        Client.method(cp.month, "Hide")
        return cp.month
    end

    -- The list of events.
    cp.list = Client.create_frame(api, "Frame", nil, panel)
    Client.method(cp.list, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -CALENDAR_TOP)
    Client.method(cp.list, "SetSize", CALENDAR_LIST_W, UI.PAGE.BOX_END - CALENDAR_TOP)
    make_well(cp.list)
    for i = 1, CALENDAR_ROWS do
        local row = make_button(api, cp.list, CALENDAR_LIST_W - 16, CALENDAR_ROW_H - 2, "", "GameFontHighlight", function()
            on_action("calendar_select", current_view().calendar_row_ids and current_view().calendar_row_ids[i])
        end)
        Client.method(row.button, "SetPoint", "TOPLEFT", cp.list, "TOPLEFT", 6, -(8 + (i - 1) * CALENDAR_ROW_H))
        -- Line 1: the title (key), the places at the right edge. Line 2: the kind word, the day and time, the answer at the right edge.
        Client.method(row.label, "ClearAllPoints")
        Client.method(row.label, "SetPoint", "TOPLEFT", row.button, "TOPLEFT", 8, -6)
        Client.method(row.label, "SetWidth", CALENDAR_LIST_W - 80)
        Client.method(row.label, "SetJustifyH", "LEFT")
        Client.method(row.label, "SetWordWrap", false)
        local function slot(point, x, y, w, justify)
            local fs = make_font(api, row.button, "GameFontHighlightSmall", justify)
            Client.method(fs, "SetPoint", point, row.button, point, x, y)
            if w then Client.method(fs, "SetWidth", w) end
            Client.method(fs, "SetWordWrap", false)
            return fs
        end
        row.places = slot("TOPRIGHT", -8, -7, 44, "RIGHT")
        lp_paint(row.places, C.count)
        row.kind = slot("TOPLEFT", 8, -23, nil, "LEFT")
        row.meta = make_font(api, row.button, "GameFontHighlightSmall", "LEFT")
        Client.method(row.meta, "SetPoint", "LEFT", row.kind, "RIGHT", 6, 0)
        Client.method(row.meta, "SetWordWrap", false)
        lp_paint(row.meta, C.muted)
        row.answer = slot("TOPRIGHT", -8, -23, nil, "RIGHT")
        Client.method(row.meta, "SetPoint", "RIGHT", row.answer, "LEFT", -4, 0)
        Client.method(row.button, "SetScript", "OnEnter", function(owner)
            if row.full_title then Client.strategy_tooltip(api, owner, row.full_title, row.full_when or "") end
        end)
        Client.method(row.button, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
        cp.rows[i] = row
    end
    Client.method(cp.list, "EnableMouseWheel", true)
    Client.method(cp.list, "SetScript", "OnMouseWheel", function(_, delta) on_action("calendar_scroll", -delta) end)
    for _, row in ipairs(cp.rows) do
        Client.method(row.button, "EnableMouseWheel", true)
        Client.method(row.button, "SetScript", "OnMouseWheel", function(_, delta) on_action("calendar_scroll", -delta) end)
    end
    cp.list_scroll = make_scrollbar(api, cp.list, 0, CALENDAR_ROWS * CALENDAR_ROW_H)
    cp.count = make_font(api, cp.list, "GameFontDisableSmall", "LEFT")
    Client.method(cp.count, "SetPoint", "TOPLEFT", cp.list, "TOPLEFT", 8, -(CALENDAR_ROWS * CALENDAR_ROW_H + 10))
    Client.method(cp.count, "SetWidth", CALENDAR_LIST_W - 120)
    cp.empty = make_font(api, cp.list, "GameFontHighlightSmall", "LEFT")
    Client.method(cp.empty, "SetPoint", "TOPLEFT", cp.list, "TOPLEFT", 8, -8)
    Client.method(cp.empty, "SetWidth", CALENDAR_LIST_W - 16)
    Client.safe_text_color(cp.empty, unpack(C.mut))

    -- The detail of the selected event.
    local detail_w = inner_w - CALENDAR_LIST_W - 8
    cp.detail = Client.create_frame(api, "Frame", nil, panel)
    local detail_h = UI.PAGE.BOX_END - CALENDAR_TOP
    cp.detail_foot, cp.option_w = detail_h - 48, detail_w - 24
    Client.method(cp.detail, "SetPoint", "TOPLEFT", panel, "TOPLEFT", CALENDAR_LIST_W + 8, -CALENDAR_TOP)
    Client.method(cp.detail, "SetSize", detail_w, detail_h)
    make_well(cp.detail)
    cp.title = make_font(api, cp.detail, "GameFontNormalLarge", "LEFT")
    Client.method(cp.title, "SetPoint", "TOPLEFT", cp.detail, "TOPLEFT", 12, -10)
    Client.method(cp.title, "SetWidth", detail_w - 24)
    Client.method(cp.title, "SetWordWrap", false)
    lp_paint(cp.title, C.title)
    local title_hover = Client.create_frame(api, "Frame", nil, cp.detail)
    Client.method(title_hover, "SetAllPoints", cp.title)
    Client.method(title_hover, "EnableMouse", true)
    Client.method(title_hover, "SetScript", "OnEnter", function(owner)
        local title = Client.method(cp.title, "GetText")
        if title and title ~= "" then Client.strategy_tooltip(api, owner, title, "") end
    end)
    Client.method(title_hover, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    cp.meta = make_font(api, cp.detail, "GameFontHighlightSmall", "LEFT")
    Client.method(cp.meta, "SetPoint", "TOPLEFT", cp.detail, "TOPLEFT", 12, -34)
    Client.method(cp.meta, "SetWidth", detail_w - 24)
    Client.safe_text_color(cp.meta, unpack(C.mut))
    cp.notes_frame = Client.create_frame(api, "Frame", nil, cp.detail)
    Client.method(cp.notes_frame, "SetPoint", "TOPLEFT", cp.meta, "BOTTOMLEFT", 0, -2)
    Client.method(cp.notes_frame, "SetSize", detail_w - 24, 1)
    Client.method(cp.notes_frame, "EnableMouse", true)
    cp.notes = make_font(api, cp.notes_frame, "GameFontHighlightSmall", "LEFT")
    Client.method(cp.notes, "SetPoint", "TOPLEFT", cp.notes_frame, "TOPLEFT", 0, 0)
    Client.method(cp.notes, "SetWidth", detail_w - 24)
    Client.safe_text_color(cp.notes, unpack(C.mut))
    Client.method(cp.notes_frame, "SetScript", "OnEnter", function(owner)
        if cp.full_notes and cp.full_notes ~= "" then Client.strategy_tooltip(api, owner, "Notes", cp.full_notes) end
    end)
    Client.method(cp.notes_frame, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    cp.roster = Client.create_frame(api, "Frame", nil, cp.detail)
    Client.method(cp.roster, "SetPoint", "TOPLEFT", cp.notes_frame, "BOTTOMLEFT", 0, -4)
    Client.method(cp.roster, "SetSize", detail_w - 24, 110)
    Client.method(cp.roster, "EnableMouseWheel", true)
    Client.method(cp.roster, "SetScript", "OnMouseWheel", function(_, delta) on_action("calendar_roster_scroll", -delta) end)
    cp.roster_lines = {}
    for i = 1, 14 do
        cp.roster_lines[i] = {}
        for col = 1, 3 do
            local label = make_font(api, cp.roster, "GameFontHighlight", "LEFT")
            Client.method(label, "SetPoint", "TOPLEFT", cp.roster, "TOPLEFT", (col - 1) * (detail_w - 36) / 3, -(i - 1) * 16)
            Client.method(label, "SetWidth", (detail_w - 36) / 3 - 2)
            Client.method(label, "SetWordWrap", false)
            local hover = Client.create_frame(api, "Frame", nil, cp.roster)
            Client.method(hover, "SetAllPoints", label)
            Client.method(hover, "EnableMouse", true)
            Client.method(hover, "EnableMouseWheel", true)
            Client.method(hover, "SetScript", "OnMouseWheel", function(_, delta) on_action("calendar_roster_scroll", -delta) end)
            Client.method(hover, "SetScript", "OnEnter", function(owner)
                local value = Client.method(label, "GetText")
                if value and value ~= "" then Client.strategy_tooltip(api, owner, value, "") end
            end)
            Client.method(hover, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
            cp.roster_lines[i][col] = label
        end
    end
    cp.roster_scroll = make_scrollbar(api, cp.roster, 0, 110)
    cp.state = make_font(api, cp.detail, "GameFontHighlightSmall", "LEFT")
    Client.method(cp.state, "SetWidth", detail_w - 24)
    Client.method(cp.state, "SetWordWrap", false)
    local option_w = detail_w - 24
    cp.join_label = make_label(api, cp.detail, "Sign up as", 12, 0, option_w)
    for i = 1, 4 do
        local button = make_button(api, cp.detail, option_w, UI.PAGE.ACTION_H, "", "GameFontHighlightSmall", function() on_action("calendar_signup", i) end)
        Client.method(button.label, "SetWordWrap", false)
        add_hover(button)
        cp.options[i] = button
    end
    local col_w = (option_w - 8) / 3
    cp.actions.away_day = make_check(api, cp.detail, "Away this day", function()
        local notice = cp.away_notice
        if not notice then
            on_action("calendar_away_day")
        elseif notice.from == notice.to then
            on_action("calendar_away_remove", notice.id)
        else
            on_action("calendar_form", "away")
        end
    end)
    Client.method(cp.actions.away_day.button, "SetSize", col_w, UI.PAGE.ACTION_H)
    Client.method(cp.actions.away_day.button, "SetPoint", "TOPLEFT", cp.detail, "TOPLEFT", 12, -cp.detail_foot)
    cp.actions.withdraw = make_button(api, cp.detail, col_w, UI.PAGE.ACTION_H, "Withdraw", "GameFontHighlightSmall", function()
        on_action("calendar_withdraw")
    end)
    Client.method(cp.actions.withdraw.button, "SetPoint", "TOPLEFT", cp.detail, "TOPLEFT", 12 + col_w + 4, -cp.detail_foot)
    add_hover(cp.actions.withdraw)
    cp.actions.manage = make_dropdown_trigger(api, cp.detail, 12 + 2 * (col_w + 4), cp.detail_foot, col_w, UI.PAGE.ACTION_H, "Manage", function()
        on_action("calendar_manage")
    end)
    function cp.ensure_manage_menu()
        if cp.manage_menu then return end
        local menu = Client.create_frame(api, "Frame", nil, cp.detail)
        Client.method(menu, "SetPoint", "BOTTOMRIGHT", cp.actions.manage.button, "TOPRIGHT", 0, 2)
        Client.method(menu, "SetWidth", col_w)
        Client.method(menu, "SetFrameLevel", (Client.method(cp.detail, "GetFrameLevel") or 1) + 5)
        Client.method(menu, "EnableMouse", true)
        local bg = Client.safe_color_texture(menu, "BACKGROUND", Client.channels(C.dark, 0.99))
        if bg then Client.method(bg, "SetAllPoints", menu) end
        add_border(menu, Client.channels(C.line, 0.98, 1))
        cp.manage_menu = menu
        cp.manage_items = {}
        for i, entry in ipairs({{"Edit", "calendar_edit"}, {"Move", "calendar_move"}, {"Cancel", "calendar_cancel"}}) do
            local action = entry[2]
            cp.manage_items[i] = make_menu_option(api, menu, col_w - 8, 19, 4, 4 + (i - 1) * 20, entry[1], nil, function()
                on_action(action)
            end)
        end
        lp_paint(cp.manage_items[3].label, C.fail)
    end

    cp.confirm_text = make_font(api, cp.detail, "GameFontHighlightSmall", "LEFT")
    Client.method(cp.confirm_text, "SetText", "Cancel this event for everyone?")
    lp_paint(cp.confirm_text, C.head_text)
    local confirm_w = (option_w - 8) / 2
    cp.confirm_yes = make_button(api, cp.detail, confirm_w, 24, "Yes, cancel event", "GameFontHighlightSmall", function()
        local target = cp.cancel_pressed
        cp.cancel_pressed = nil
        if target and current_view().calendar_confirm == target then on_action("calendar_cancel_confirm") end
    end)
    cp.confirm_yes.button.qmConfirm = true
    Client.method(cp.confirm_yes.button, "SetScript", "OnMouseDown", function(_, key)
        cp.cancel_pressed = key == "LeftButton" and current_view().calendar_confirm
    end)
    Client.method(cp.confirm_yes.button, "SetScript", "OnHide", function() cp.cancel_pressed = nil end)
    set_border_color(cp.confirm_yes.border, unpack(C.fail))
    Client.method(cp.confirm_yes.button, "SetPoint", "TOPLEFT", cp.detail, "TOPLEFT", 12 + confirm_w + 8, -cp.detail_foot)
    cp.confirm_no = make_button(api, cp.detail, confirm_w, 24, "No, keep it", "GameFontHighlightSmall", function() on_action("calendar_cancel_close") end)
    add_hover(cp.confirm_yes)
    UI.kit.dismissible(api, cp.confirm_no.button, function() on_action("calendar_cancel_close") end, true)
    add_hover(cp.confirm_no)
    Client.method(cp.confirm_no.button, "SetPoint", "TOPLEFT", cp.detail, "TOPLEFT", 12, -cp.detail_foot)
    cp.detail_note = make_reload_note(api, cp.detail, "left")
    lp_paint(cp.detail_note.text, C.muted)
    Client.method(cp.detail_note.frame, "SetPoint", "BOTTOMLEFT", cp.detail, "BOTTOMLEFT", 12, 10)
    cp.reload, cp.reload_note = make_stale_reload(api, panel, on_action)

    -- The form: one card for every mode (built lazily when a form opens).
    function cp.ensure_form()
        if cp.form then return cp.form end
        cp.form = Client.create_frame(api, "Frame", nil, panel)
        Client.method(cp.form, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -UI.PAGE.BODY)
        Client.method(cp.form, "SetSize", inner_w, UI.PAGE.BOX_END - UI.PAGE.BODY)
        make_well(cp.form)
        cp.form_title = make_font(api, cp.form, "GameFontNormal", "LEFT")
        Client.method(cp.form_title, "SetPoint", "TOPLEFT", cp.form, "TOPLEFT", 12, -10)
        Client.method(cp.form_title, "SetWidth", inner_w - 24)
        lp_paint(cp.form_title, C.title)
        cp.form_side = Client.create_frame(api, "Frame", nil, cp.form)
        Client.method(cp.form_side, "SetPoint", "TOPLEFT", cp.form, "TOPLEFT", 0, -332)
        Client.method(cp.form_side, "SetSize", inner_w, 72)
        make_well(cp.form_side)
        cp.form_side_title = make_font(api, cp.form_side, "GameFontNormal", "LEFT")
        Client.method(cp.form_side_title, "SetPoint", "TOPLEFT", cp.form_side, "TOPLEFT", 12, -8)
        Client.method(cp.form_side_title, "SetWidth", inner_w - 24)
        local choice_w = 132
        for i, kind in ipairs(CALENDAR_KIND_ORDER) do
            local button = UI.make_filter_segment(api, cp.form, choice_w, CALENDAR_KIND_LABEL[kind], function()
                local form = current_view().calendar_form
                if form and form.mode == "away" then on_action("calendar_choose", "reason", CALENDAR_REASON_ORDER[i]) else on_action("calendar_choose", "kind", kind) end
            end)
            Client.method(button.button, "SetPoint", "TOPLEFT", cp.form, "TOPLEFT", 12 + (i - 1) * choice_w, -40)
            cp.kind_buttons[i] = button
        end
        for i, size in ipairs(CALENDAR_SIZES) do
            local button = make_button(api, cp.form, 80, UI.PAGE.ACTION_H, tostring(size) .. " players", "GameFontHighlightSmall", function() on_action("calendar_choose", "size", size) end)
            Client.method(button.button, "SetPoint", "TOPLEFT", cp.form, "TOPLEFT", 12 + (i - 1) * 86, -242)
            cp.size_buttons[i] = button
        end
        for i, slot in ipairs(CALENDAR_SLOTS) do cp.slots[i] = calendar_field(api, cp.form, slot.x, slot.y, slot.w, slot.bytes) end
        cp.optional_button = make_check(api, cp.form, "Optional run", function() on_action("calendar_choose", "optional") end)
        cp.picker = Client.create_frame(api, "Frame", nil, cp.form)
        Client.method(cp.picker, "SetAllPoints", cp.form)
        cp.picker_label = make_label(api, cp.picker, "", 12, -120)
        cp.picker_days = {}
        local prev = make_button(api, cp.picker, 22, 34, "<", "GameFontHighlightSmall", function() on_action("calendar_picker", "strip", -7) end)
        Client.method(prev.button, "SetPoint", "TOPLEFT", cp.picker, "TOPLEFT", 12, -136)
        local next_day = make_button(api, cp.picker, 22, 34, ">", "GameFontHighlightSmall", function() on_action("calendar_picker", "strip", 7) end)
        Client.method(next_day.button, "SetPoint", "TOPLEFT", cp.picker, "TOPLEFT", 520, -136)
        for i = 1, 14 do
            local b = make_button(api, cp.picker, 32, 34, "", "GameFontHighlightSmall", function()
                local f = current_view().calendar_form
                if f then on_action("calendar_picker", "day", Calendar.add_days(f.strip_start, i - 1)) end
            end)
            Client.method(b.button, "SetPoint", "TOPLEFT", cp.picker, "TOPLEFT", 40 + (i - 1) * 34, -136)
            cp.picker_days[i] = b
        end
        cp.time_picker = Client.create_frame(api, "Frame", nil, cp.picker)
        Client.method(cp.time_picker, "SetAllPoints", cp.picker)
        make_label(api, cp.time_picker, "Start time, guild time (Central)", 12, -180)
        local minus = make_button(api, cp.time_picker, 24, UI.PAGE.ACTION_H, "-", "GameFontNormal", function() on_action("calendar_picker", "hour", -1) end)
        Client.method(minus.button, "SetPoint", "TOPLEFT", cp.time_picker, "TOPLEFT", 12, -194)
        local hour_well = Client.create_frame(api, "Frame", nil, cp.time_picker)
        Client.method(hour_well, "SetPoint", "TOPLEFT", cp.time_picker, "TOPLEFT", 38, -194)
        Client.method(hour_well, "SetSize", 30, UI.PAGE.ACTION_H)
        make_well(hour_well)
        cp.hour = make_font(api, hour_well, "GameFontHighlightSmall", "CENTER")
        Client.method(cp.hour, "SetPoint", "CENTER", hour_well, "CENTER", 0, 0)
        Client.method(cp.hour, "SetWidth", 30)
        local plus = make_button(api, cp.time_picker, 24, UI.PAGE.ACTION_H, "+", "GameFontNormal", function() on_action("calendar_picker", "hour", 1) end)
        Client.method(plus.button, "SetPoint", "TOPLEFT", cp.time_picker, "TOPLEFT", 70, -194)
        cp.minutes = {}
        for i, minute in ipairs({0, 15, 30, 45}) do
            local b = make_button(api, cp.time_picker, 38, UI.PAGE.ACTION_H, string.format(":%02d", minute), "GameFontHighlightSmall", function() on_action("calendar_picker", "minute", minute) end)
            Client.method(b.button, "SetPoint", "TOPLEFT", cp.time_picker, "TOPLEFT", 100 + (i - 1) * 40, -194)
            cp.minutes[i] = b
        end
        cp.meridiem = {}
        for i, label in ipairs({"AM", "PM"}) do
            local b = make_button(api, cp.time_picker, 38, UI.PAGE.ACTION_H, label, "GameFontHighlightSmall", function() on_action("calendar_picker", "pm", i == 2) end)
            Client.method(b.button, "SetPoint", "TOPLEFT", cp.time_picker, "TOPLEFT", 266 + (i - 1) * 40, -194)
            cp.meridiem[i] = b
        end
        cp.duration_label = make_label(api, cp.form, "Length", 366, -180)
        cp.durations = {}
        for i = 1, 4 do
            local b = make_button(api, cp.form, 38, UI.PAGE.ACTION_H, i .. " h", "GameFontHighlightSmall", function() on_action("calendar_choose", "duration", i * 60) end)
            Client.method(b.button, "SetPoint", "TOPLEFT", cp.form, "TOPLEFT", 366 + (i - 1) * 40, -194)
            cp.durations[i] = b
        end
        cp.limit_label = make_label(api, cp.form, "", 12, -228)
        cp.limits = {}
        for i, value in ipairs({0, 5, 10, 15, 20, 25, 40}) do
            local b = make_button(api, cp.form, i == 1 and 64 or 40, UI.PAGE.ACTION_H, i == 1 and "No limit" or tostring(value), "GameFontHighlightSmall", function() on_action("calendar_choose", "capacity", value) end)
            Client.method(b.button, "SetPoint", "TOPLEFT", cp.form, "TOPLEFT", 12 + (i == 1 and 0 or 66 + (i - 2) * 42), -242)
            cp.limits[i] = b
        end
        cp.away_info = make_font(api, cp.form, "GameFontHighlightSmall", "LEFT")
        Client.method(cp.away_info, "SetPoint", "TOPLEFT", cp.form, "TOPLEFT", 12, -112)
        Client.method(cp.away_info, "SetWidth", inner_w - 24)
        cp.away_heading = make_section_head(api, cp.form_side, "Your away days", 12, -12)
        cp.post_info = make_font(api, cp.form_side, "GameFontHighlightSmall", "LEFT")
        Client.method(cp.post_info, "SetPoint", "TOPLEFT", cp.form_side, "TOPLEFT", 12, -26)
        Client.method(cp.post_info, "SetWidth", inner_w - 24)
        lp_paint(cp.post_info, C.muted)
        cp.form_info = make_font(api, cp.form, "GameFontHighlightSmall", "LEFT")
        Client.method(cp.form_info, "SetPoint", "TOPLEFT", cp.form, "TOPLEFT", 12, -322)
        Client.method(cp.form_info, "SetWidth", inner_w - 24)
        cp.away_rows = {}
        Client.method(cp.form, "EnableMouseWheel", true)
        Client.method(cp.form, "SetScript", "OnMouseWheel", function(_, delta) on_action("calendar_away_scroll", delta) end)
        for i = 1, 5 do
            local label = make_font(api, cp.form_side, "GameFontHighlightSmall", "LEFT")
            Client.method(label, "SetPoint", "TOPLEFT", cp.form_side, "TOPLEFT", 12, -40 - (i - 1) * 32)
            Client.method(label, "SetWidth", inner_w - 100)
            local button = make_button(api, cp.form_side, 64, UI.PAGE.ACTION_H, "Remove", "GameFontHighlightSmall")
            local function away_row() return current_view().calendar_away_rows and current_view().calendar_away_rows[i] end
            make_confirm(api, button, function()
                local row = away_row()
                if row and row.id then on_action("calendar_away_remove", row.id) end
            end, {before = label, key = function() local row = away_row() return row and row.id end})
            Client.method(button.button, "SetPoint", "TOPRIGHT", cp.form_side, "TOPRIGHT", -12, -34 - (i - 1) * 32)
            cp.away_rows[i] = {label = label, button = button}
        end
        cp.form_status = make_font(api, cp.form, "GameFontHighlightSmall", "LEFT")
        Client.method(cp.form_status, "SetPoint", "BOTTOMLEFT", cp.form, "BOTTOMLEFT", 12, 46)
        Client.method(cp.form_status, "SetWidth", inner_w - 24)
        lp_paint(cp.form_status, C.muted)
        cp.submit = make_button(api, cp.form, 120, UI.PAGE.ACTION_H, "Send", "GameFontNormalSmall", function()
            local values = {}
            for i, slot in ipairs(cp.slots) do values[i] = slot.box and Client.method(slot.box, "GetText") or "" end
            on_action("calendar_submit", values)
        end)
        Client.method(cp.submit.button, "SetPoint", "BOTTOMRIGHT", cp.form, "BOTTOMRIGHT", -12, 10)
        UI.set_primary(cp.submit)
        add_hover(cp.submit)
        cp.submit_note = make_reload_note(api, cp.form, "right")
        place_reload_note(cp.submit_note, cp.submit.button, "right")
        cp.back = make_button(api, cp.form, 74, UI.PAGE.ACTION_H, "Back", "GameFontHighlightSmall", function() on_action("calendar_form_close") end)
        Client.method(cp.back.button, "SetPoint", "BOTTOMLEFT", cp.form, "BOTTOMLEFT", 12, 10)
        style_craft_control(cp.back, false, false)
        add_hover(cp.back)
        Client.method(cp.form, "Hide")
        Client.method(cp.form, "SetScript", "OnHide", function()
            for _, slot in ipairs(cp.slots) do if slot.box then Client.method(slot.box, "ClearFocus") end end
        end)
        return cp.form
    end
    return cp
end

local CALENDAR_FORM_TITLES = {create = "New event", edit = "Edit event", reschedule = "Move event", away = "Away days"}

-- The labels and the starting text of the slots of each form mode. A nil slot is hidden.
local function calendar_form_slots(form, event)
    if form.mode == "create" then
        return {{"Title", ""}, {"Notes (optional)", ""}}
    elseif form.mode == "edit" then
        return {{"Title", event and (event.title:gsub("||", "|")) or ""}, {"New notes (optional)", ""}}
    end
    return {}
end

local CALENDAR_KIND_COLOR = {raid = C.accent, dungeon = C.info, battleground = C.epic, general = C.muted}

-- The slots of a list row: the title, the places, the kind word, the day and time, and the answer of the player.
local function ready_mark(frame)
    return string.format("|TInterface\\AddOns\\TigerQuartermaster\\Media\\ready:12:12:0:%d|t", Client.icon_drop(frame, 2.5))
end
local function calendar_row_text(api, event, model, frame)
    local pending = model.pending and model.pending[event.id]
    local used = 0
    for _, option in ipairs(event.options) do used = used + option.confirmed_count end
    local places = event.capacity and (used .. "/" .. event.capacity) or tostring(used)
    local flag = event.status == "cancelled" and " (Cancelled)" or event.status == "draft" and " (draft)" or event.held and " (not posted)" or ""
    local answer, tone = "", C.ok
    if pending then answer, tone = "Sending...", C.warn
    elseif event.status ~= "cancelled" and event.mine then
        if event.mine.status == "waiting" then answer, tone = "Waiting", C.warn else answer = ready_mark(frame) end
    end
    local day = Client.format_day(api, event.starts_at)
    local clock = Client.format_clock(api, event.starts_at)
    local when = (day ~= "" and clock ~= "") and (day .. " " .. clock) or Client.format_when(api, event.starts_at)
    return event.title .. flag, places, event.kind == "battleground" and "PvP" or CALENDAR_KIND_LABEL[event.kind] or event.kind,
        when, answer, tone
end

local function calendar_away_state(model, day)
    local notice, pending, adding
    local removed = {}
    for _, command in ipairs(model.pending_away or {}) do
        if command.op == "away_remove" and type(command.notice_id) == "string" then
            removed[command.notice_id] = true
        elseif command.op == "away" and type(command.from) == "string" and type(command.to) == "string"
            and day >= command.from and day <= command.to then
            adding, pending = true, true
        end
    end
    for _, entry in ipairs(model.away or {}) do
        if day >= entry.from and day <= entry.to then
            if removed[entry.id] then
                pending = true
            elseif not notice or notice.from == notice.to then
                notice = entry
            end
        end
    end
    return notice, pending, adding or notice ~= nil
end

local function render_calendar_panel(api, cp, view, extra)
    local model = extra.calendar or {events = {}}
    local inner_w = cp.inner_w
    local events = model.events or {}
    local form = view.calendar_form
    Client.method(cp.manage_menu, "Hide")
    Client.method(cp.panel, "Show")

    -- The status line.
    local age = model.generated_at and model.now and model.now > 0 and math.max(0, model.now - model.generated_at)
    local fresh, stale = LP.age_text(age)
    local stale_reload = stale and model.has_data and not form
    local box_end = stale_reload and (UI.PAGE.BOX_END - 8) or UI.PAGE.BOX_END
    if cp._box_end ~= box_end then
        cp._box_end = box_end
        local box_h = box_end - CALENDAR_TOP
        Client.method(cp.list, "SetHeight", box_h)
        Client.method(cp.detail, "SetHeight", box_h)
        cp.detail_foot = box_h - 48
        local col_w = (cp.option_w - 8) / 3
        local confirm_w = (cp.option_w - 8) / 2
        Client.method(cp.actions.away_day.button, "ClearAllPoints")
        Client.method(cp.actions.away_day.button, "SetPoint", "TOPLEFT", cp.detail, "TOPLEFT", 12, -cp.detail_foot)
        Client.method(cp.actions.withdraw.button, "ClearAllPoints")
        Client.method(cp.actions.withdraw.button, "SetPoint", "TOPLEFT", cp.detail, "TOPLEFT", 12 + col_w + 4, -cp.detail_foot)
        Client.method(cp.actions.manage.button, "ClearAllPoints")
        Client.method(cp.actions.manage.button, "SetPoint", "TOPLEFT", cp.detail, "TOPLEFT", 12 + 2 * (col_w + 4), -cp.detail_foot)
        Client.method(cp.confirm_yes.button, "ClearAllPoints")
        Client.method(cp.confirm_yes.button, "SetPoint", "TOPLEFT", cp.detail, "TOPLEFT", 12 + confirm_w + 8, -cp.detail_foot)
        Client.method(cp.confirm_no.button, "ClearAllPoints")
        Client.method(cp.confirm_no.button, "SetPoint", "TOPLEFT", cp.detail, "TOPLEFT", 12, -cp.detail_foot)
    end
    Client.method(cp.fresh, "SetWidth", stale_reload and 150 or 240)
    Client.method(cp.fresh, "SetText", model.has_data and not form and fresh or "")
    lp_paint(cp.fresh, stale and C.warn or C.muted)
    UI.place_freshness(cp.panel, cp.fresh, cp.reload, cp.reload_note, stale_reload)
    local status = not model.linked and model.has_data and "Linking with the Tiger app. You can read the calendar. Changes work when the link is done." or ""
    Client.method(cp.status, "SetText", not form and status or "")
    Client.method(cp.no_data, not model.has_data and not form and "Show" or "Hide")
    view.calendar_empty = not model.has_data
    local notice = model.hint or extra.reload_hint or model.reload_wait or model.poll_notice
    if not notice and (model.pending_count or 0) > 0 then
        notice = model.pending_count .. (model.pending_count == 1 and " change is sent. " or " changes are sent. ") .. "The result shows after the next reload."
    end
    if not notice and model.result then notice = model.result.text end
    Client.method(cp.notice, "SetText", not form and notice or "")
    local notice_width = Client.method(cp.notice, "GetUnboundedStringWidth") or Client.method(cp.notice, "GetStringWidth")
    Client.method(cp.notice, "SetWidth", math.max(1, math.min(inner_w - 100, tonumber(notice_width) or inner_w - 100)))
    Client.method(cp.dismiss.button, not form and model.result and not model.hint and (model.pending_count or 0) == 0 and "Show" or "Hide")
    local header = {
        {cp.new_event, model.has_data and model.linked and #(model.can_create or {}) > 0, 76},
        {cp.away, model.has_data and model.linked, 76},
        {cp.check, model.can_check and not model.hint and not model.reload_wait and not view.calendar_day, 82},
    }
    local header_x = -UI.PAGE.HEAD_RIGHT
    for _, entry in ipairs(header) do
        local button = entry[1].button
        local visible = not form and entry[2]
        Client.method(button, visible and "Show" or "Hide")
        if visible then
            Client.method(button, "ClearAllPoints")
            Client.method(button, "SetPoint", "TOPRIGHT", cp.panel, "TOPRIGHT", header_x, UI.PAGE.HEAD_ACTION_OFF)
            header_x = header_x - entry[3] - 4
        end
    end

    if not form and view.calendar_day then
        local back_x = math.max(156, (view.strip_right or 0) + 6)
        Client.method(cp.day_back.button, "ClearAllPoints")
        Client.method(cp.day_back.button, "SetPoint", "TOPLEFT", cp.panel, "TOPLEFT", back_x, UI.PAGE.HEAD_ACTION_OFF)
        Client.method(cp.day_back.button, "Show")
    else
        Client.method(cp.day_back.button, "Hide")
    end
    if form then
        cp.ensure_form()
        if cp.month then Client.method(cp.month, "Hide") end
        Client.method(cp.list, "Hide")
        Client.method(cp.detail, "Hide")
        Client.method(cp.form, "Show")
        local event
        for _, candidate in ipairs(events) do if candidate.id == form.event_id then event = candidate end end
        Client.method(cp.form_title, "SetText", CALENDAR_FORM_TITLES[form.mode] or "")
        local kind_visible = form.mode == "create"
        for i, kind in ipairs(CALENDAR_KIND_ORDER) do
            local allowed = false
            for _, can in ipairs(model.can_create or {}) do if can == kind then allowed = true end end
            local visible = (kind_visible and allowed) or form.mode == "away"
            local label = form.mode == "away" and CALENDAR_REASON_LABEL[CALENDAR_REASON_ORDER[i]] or CALENDAR_KIND_LABEL[kind]
            Client.method(cp.kind_buttons[i].label, "SetText", label)
            Client.method(cp.kind_buttons[i].button, visible and "Show" or "Hide")
            local selected = form.mode == "away" and form.reason == CALENDAR_REASON_ORDER[i] or form.mode == "create" and form.kind == kind
            UI.style_filter_segment(cp.kind_buttons[i], selected)
        end
        for i, size in ipairs(CALENDAR_SIZES) do
            Client.method(cp.size_buttons[i].button, form.mode == "create" and form.kind == "raid" and "Show" or "Hide")
            style_craft_control(cp.size_buttons[i], form.size == size, false)
        end
        -- An official raid can be an optional run: free roll loot, and no attendance or loot credit. A new raid and an official raid that is saved show the box.
        local optional_shown = form.mode == "create" and form.kind == "raid" or form.mode == "edit" and event and event.kind == "raid" and not event.unofficial
        Client.method(cp.optional_button.button, "ClearAllPoints")
        Client.method(cp.optional_button.button, "SetPoint", "TOPLEFT", cp.form, "TOPLEFT", form.mode == "create" and 280 or 12, -242)
        Client.method(cp.optional_button.button, optional_shown and "Show" or "Hide")
        set_check(cp.optional_button, form.optional == true)
        local slots = calendar_form_slots(form, event)
        for i, slot in ipairs(cp.slots) do
            local spec = slots[i]
            Client.method(slot.label, spec and "Show" or "Hide")
            if slot.box then Client.method(slot.box, spec and "Show" or "Hide") end
            if spec then
                Client.method(slot.label, "SetText", spec[1])
                if slot.box and form.fresh then Client.method(slot.box, "SetText", spec[2]) end
            elseif slot.box then
                Client.method(slot.box, "SetText", "")
            end
        end
        form.fresh = false
        local show_limits = (form.mode == "create" and (form.kind == "battleground" or form.kind == "general")) or (form.mode == "edit" and event and (event.kind == "battleground" or event.kind == "general"))
        -- The notes sit 12 px under the time row when the limit row is hidden, so no band stays empty.
        local limit_row = show_limits or optional_shown
        local notes_slot = cp.slots[2]
        if notes_slot and form.mode ~= "away" then
            local y = limit_row and CALENDAR_SLOTS[2].y or 230
            Client.method(notes_slot.label, "ClearAllPoints")
            Client.method(notes_slot.label, "SetPoint", "TOPLEFT", cp.form, "TOPLEFT", CALENDAR_SLOTS[2].x, -y)
            if notes_slot.box then
                Client.method(notes_slot.box, "ClearAllPoints")
                Client.method(notes_slot.box, "SetPoint", "TOPLEFT", cp.form, "TOPLEFT", CALENDAR_SLOTS[2].x, -(y + 16))
            end
        end
        Client.method(cp.limit_label, limit_row and "Show" or "Hide")
        Client.method(cp.limit_label, "SetText", show_limits and "Group limit" or "Raid size")
        for i, b in ipairs(cp.limits) do
            Client.method(b.button, show_limits and "Show" or "Hide")
            style_craft_control(b, form.capacity == ({0, 5, 10, 15, 20, 25, 40})[i], false)
        end
        Client.method(cp.duration_label, form.mode == "create" and "Show" or "Hide")
        for i, b in ipairs(cp.durations) do
            Client.method(b.button, form.mode == "create" and "Show" or "Hide")
            style_craft_control(b, form.duration == i * 60, false)
        end
        local info = (form.mode == "edit" and "Leave Notes blank to keep the current notes."
            or form.mode == "reschedule" and "The length stays the same. The Discord card and the reminder follow the new time."
            or form.mode == "create" and (form.kind == "raid" and (form.optional == true and "This posts a signup card in #optional-raids on Discord." or "Confirm the roster for #official-raids in Discord.") or form.kind == "general" and "This posts a signup card in the events channel on Discord." or "This posts a signup card in #lfg on Discord.") or "")
        if form.mode == "create" and form.kind == "raid" then
            local places = {[10] = "2 tanks, 3 healers, 5 DPS", [20] = "2 tanks, 5 healers, 13 DPS", [40] = "5 tanks, 10 healers, 25 DPS"}
            info = (places[form.size] or "") .. ". " .. info
            if form.size == 40 and form.optional ~= true then info = "Plan: Onyx + Amber. " .. info end
        end
        local posting = form.mode == "create"
        Client.method(cp.form_side, "ClearAllPoints")
        Client.method(cp.form_side, "SetPoint", "TOPLEFT", cp.form, "TOPLEFT", 0, posting and -332 or -184)
        Client.method(cp.form_side, "SetHeight", posting and 72 or 204)
        Client.method(cp.form_side, (posting or form.mode == "away") and "Show" or "Hide")
        Client.method(cp.form_side_title, "SetText", posting and "What gets posted" or "")
        Client.method(cp.post_info, "SetText", posting and info or "")
        Client.method(cp.form_info, "SetText", (posting or model.demo) and "" or info)
        lp_paint(cp.form_info, C.body)
        Client.method(cp.away_info, form.mode == "away" and "Show" or "Hide")
        Client.method(cp.away_heading, form.mode == "away" and "Show" or "Hide")
        local away_text = "Select the first day. Then select the last day."
        if form.from then
            away_text = "Away: " .. form.from
            if form.to and form.to ~= form.from then away_text = away_text .. " to " .. form.to .. " (" .. ((Calendar.days_between(form.from, form.to) or 0) + 1) .. " days)" end
        end
        Client.method(cp.away_info, "SetText", away_text)
        local away_rows = {}
        if form.mode == "away" then
            for _, pending in ipairs(model.pending_away or {}) do
                if pending.op == "away" then away_rows[#away_rows + 1] = {from = pending.from, to = pending.to, state = "Sending..."} end
            end
            for _, away_entry in ipairs(model.away or {}) do
                local state
                for _, pending in ipairs(model.pending_away or {}) do if pending.op == "away_remove" and pending.notice_id == away_entry.id then state = "Removing..." end end
                away_rows[#away_rows + 1] = {id = away_entry.id, from = away_entry.from, to = away_entry.to, reason = away_entry.reason, state = state}
            end
        end
        local away_offset = math.max(0, math.min(view.calendar_away_offset or 0, math.max(0, #away_rows - 5)))
        view.calendar_away_offset = away_offset
        view.calendar_away_rows = {}
        for i, row in ipairs(cp.away_rows) do
            local entry = away_rows[i + away_offset]
            view.calendar_away_rows[i] = entry
            Client.method(row.label, "SetText", entry and (entry.from .. (entry.to ~= entry.from and " to " .. entry.to or "") .. "  " .. (entry.state or CALENDAR_REASON_LABEL[entry.reason] or "")) or (i == 1 and form.mode == "away" and "You have no away days." or ""))
            Client.method(row.label, form.mode == "away" and "Show" or "Hide")
            Client.method(row.button.button, entry and entry.id and not entry.state and "Show" or "Hide")
            row.button.confirm.refresh()
        end
        local pick = form.mode ~= "edit"
        Client.method(cp.picker, "ClearAllPoints")
        Client.method(cp.picker, "SetPoint", "TOPLEFT", cp.form, "TOPLEFT", 0, form.mode == "away" and 64 or 0)
        Client.method(cp.picker, "SetPoint", "BOTTOMRIGHT", cp.form, "BOTTOMRIGHT", 0, form.mode == "away" and 64 or 0)
        for i, b in ipairs(cp.kind_buttons) do
            Client.method(b.button, "ClearAllPoints")
            Client.method(b.button, "SetPoint", "TOPLEFT", cp.form, "TOPLEFT", 12 + (i - 1) * 132, form.mode == "away" and -148 or -40)
        end
        Client.method(cp.picker, pick and "Show" or "Hide")
        Client.method(cp.time_picker, pick and form.mode ~= "away" and "Show" or "Hide")
        Client.method(cp.picker_label, "SetText", form.mode == "away" and "Days" or form.mode == "reschedule" and "NEW DAY" or "Day")
        for i, b in ipairs(cp.picker_days) do
            local day = Calendar.add_days(form.strip_start, i - 1)
            local weekday = day and Calendar.weekday(day)
            Client.method(b.label, "SetText", day and (({"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"})[weekday + 1] .. "\n" .. tonumber(day:sub(9, 10))) or "")
            local selected = day and ((form.mode == "away" and form.from and day >= form.from and day <= form.to) or (form.mode ~= "away" and day == form.date))
            style_craft_control(b, selected, false)
        end
        Client.method(cp.hour, "SetText", form.hour and tostring(form.hour) or "--")
        for i, b in ipairs(cp.minutes) do style_craft_control(b, form.minute == ({0, 15, 30, 45})[i], false) end
        for i, b in ipairs(cp.meridiem) do style_craft_control(b, form.pm ~= nil and form.pm == (i == 2), false) end
        Client.method(cp.submit.label, "SetText", ({create = "Post event", edit = "Save changes", reschedule = "Move event", away = "Save away days"})[form.mode])
        Client.method(cp.form_status, "SetText", model.form_hint or "")
        lp_paint(cp.form_status, C.warn)
        Client.method(cp.submit_note.frame, model.demo and "Hide" or "Show")
        return
    end

    if cp.form then Client.method(cp.form, "Hide") end
    if not model.has_data then
        if cp.month then Client.method(cp.month, "Hide") end
        Client.method(cp.list, "Hide")
        Client.method(cp.detail, "Hide")
        return
    end
    local month_view = view.calendar_view == "month"
    if month_view and not view.calendar_day then
        cp.ensure_month()
        Client.method(cp.list, "Hide")
        Client.method(cp.detail, "Hide")
        Client.method(cp.month, "Show")
        local today = calendar_local_day(api, {starts_at = model.now}) or "2026-01-01"
        view.calendar_month = view.calendar_month or today:sub(1, 7)
        local height = 72
        local limit = 3
        local cells = UI.calendar_cells(view.calendar_month, events, function(e) return calendar_local_day(api, e) end, limit)
        view.calendar_cells = cells
        local title = view.calendar_month
        if type(api.date) == "function" and view.calendar_month == today:sub(1, 7) then
            local ok, value = pcall(api.date, "%B %Y", model.now)
            if ok then title = value end
        else
            local names = {"January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"}
            title = names[tonumber(view.calendar_month:sub(6, 7))] .. " " .. view.calendar_month:sub(1, 4)
        end
        Client.method(cp.month_title, "SetText", title)
        Client.safe_text_color(cp.month_title, unpack(C.ink))
        local coverage = model.coverage or {}
        if not coverage.to and #events >= Calendar.MAX_EVENTS then
            coverage = {to = calendar_local_day(api, events[#events]), more = true}
        end
        local note = coverage.to and view.calendar_month > coverage.to:sub(1, 7) and "The addon does not have this month. See later events on the website." or #events == 0 and "No events are planned." or coverage.more and ("Later events are on the website. Loaded to " .. (coverage.to or "the last event") .. ".") or "All upcoming events are here. Times are in your time."
        Client.method(cp.month_note, "SetText", note)
        Client.method(cp.today.button, view.calendar_month == today:sub(1, 7) and "Disable" or "Enable")
        Client.method(cp.prev_month.button, view.calendar_month <= today:sub(1, 7) and "Disable" or "Enable")
        Client.method(cp.next_month.button, view.calendar_month >= Calendar.month_add(today:sub(1, 7), 2) and "Disable" or "Enable")
        for i, cell in ipairs(cp.days) do
            local data = cells[i]
            Client.method(cell.button, data and "Show" or "Hide")
            if data then
                Client.method(cell.button, "ClearAllPoints")
                local col = (i - 1) % 7
                local left = math.floor(col * inner_w / 7)
                local width = math.floor((col + 1) * inner_w / 7) - left
                Client.method(cell.button, "SetPoint", "TOPLEFT", cp.month, "TOPLEFT", left, -42 - math.floor((i - 1) / 7) * height)
                Client.method(cell.button, "SetWidth", width)
                Client.method(cell.button, "SetHeight", height - 1)
                local away = false
                for _, away_entry in ipairs(model.away or {}) do if data.day >= away_entry.from and data.day <= away_entry.to then away = true end end
                Client.method(cell.label, "SetText", tonumber(data.day:sub(9, 10)) .. (away and "  Away" or data.day == today and "  Today" or ""))
                local beyond = coverage.to and data.day > coverage.to
                style_craft_control(cell, data.day == today, data.day < today or data.day:sub(1, 7) ~= view.calendar_month or beyond, "cell")
                if away and data.day ~= today and not beyond and data.day >= today and data.day:sub(1, 7) == view.calendar_month then set_bg_color(cell.bg, Client.channels(C.rule, 0.98)) end
                if beyond then data.events, data.shown, data.more = {}, 0, 0 end
                -- One or two events have the time and more lines for the name. A full day has one line for each name; the tooltip has the time.
                local roomy = data.shown <= 2 and data.more == 0
                local chip_h = roomy and math.floor((height - 16) / data.shown) or math.floor((height - 15) / 4)
                local chip_count = math.min(4, data.shown + (data.more > 0 and 1 or 0))
                for j = 1, chip_count do
                    local chip = cp.ensure_chip(cell, i, j)
                    Client.method(chip.button, "SetWidth", width - 5)
                    Client.method(chip.label, "SetWidth", width - 11)
                    Client.method(chip.button, "ClearAllPoints")
                    Client.method(chip.button, "SetPoint", "TOPLEFT", cell.button, "TOPLEFT", 2, -14 - (j - 1) * chip_h)
                    Client.method(chip.button, "SetHeight", chip_h)
                    local e = data.events[j]
                    local more = j == data.shown + 1 and data.more > 0
                    Client.method(chip.button, "Show")
                    if more then
                        style_craft_control(chip, false, false)
                        Client.apply_font(chip.label, T.type.event)
                        Client.method(chip.label, "SetWordWrap", false)
                        Client.method(chip.label, "SetMaxLines", 1)
                        Client.method(chip.label, "SetText", "+" .. data.more .. " more")
                    elseif e and j <= data.shown then
                        Client.method(chip.label, "SetWordWrap", roomy)
                        Client.method(chip.label, "SetMaxLines", roomy and 4 / data.shown or 1)
                        local clock = LP.CODE.dim .. Client.format_clock(api, e.starts_at):gsub(":00 ", " ") .. "|r"
                        Client.method(chip.label, "SetText", roomy and clock .. (data.shown == 1 and "\n" or " ") .. e.title or e.title)
                        local color = CALENDAR_KIND_COLOR[e.kind] or C.mut
                        style_craft_control(chip, false, false, "online")
                        Client.apply_font(chip.label, T.type.event)
                        set_border_color(chip.border, color[1], color[2], color[3], 0.6)
                        set_bg_color(chip.bg, color[1], color[2], color[3], T.alpha.tint)
                        if e.status == "cancelled" then
                            Client.method(chip.label, "SetText", "Cancelled: " .. e.title)
                            Client.safe_text_color(chip.label, unpack(C.mut))
                        elseif e.mine and e.mine.status == "confirmed" then Client.safe_text_color(chip.label, unpack(C.ok))
                        elseif e.mine and e.mine.status == "waiting" then Client.safe_text_color(chip.label, unpack(C.warn)) end
                    end
                end
                for j = chip_count + 1, #cell.chips do
                    Client.method(cell.chips[j].button, "Hide")
                end
            end
        end
        return
    end
    if cp.month then Client.method(cp.month, "Hide") end
    -- The list shows only events that have not ended. The month grid keeps the past days.
    if not month_view and model.now then
        local upcoming = {}
        for _, event in ipairs(events) do if (event.ends_at or event.starts_at or 0) > model.now then upcoming[#upcoming + 1] = event end end
        events = upcoming
    end
    if month_view and view.calendar_day then
        local filtered = {}
        for _, event in ipairs(events) do if calendar_local_day(api, event) == view.calendar_day then filtered[#filtered + 1] = event end end
        events = filtered
    end
    Client.method(cp.list, "Show")
    Client.method(cp.detail, "Show")
    local offset = math.min(view.calendar_offset or 0, math.max(0, #events - CALENDAR_ROWS))
    view.calendar_offset = offset
    view.calendar_row_ids = {}
    local selected
    for _, event in ipairs(events) do if event.id == view.calendar_selected then selected = event end end
    selected = selected or events[offset + 1]
    view.calendar_selected = selected and selected.id
    if view.calendar_manage ~= view.calendar_selected then view.calendar_manage = nil end
    for i, row in ipairs(cp.rows) do
        local event = events[offset + i]
        row.full_title = event and event.title
        row.full_when = event and (Client.format_when(api, event.starts_at) .. (event.optional and "  Optional run" or ""))
        view.calendar_row_ids[i] = event and event.id
        Client.method(row.button, event and "Show" or "Hide")
        if event then
            local title, places, kind, when, answer, tone = calendar_row_text(api, event, model, row.button)
            local function fits_title(value)
                Client.method(row.label, "SetText", value)
                return ((Client.method(row.label, "GetUnboundedStringWidth") or Client.method(row.label, "GetStringWidth") or 0) * 1.07) <= CALENDAR_LIST_W - 80
            end
            style_choice_button(row, "row", selected and event.id == selected.id)
            Client.method(row.label, "SetText", UI.calendar_clamp_text(title, fits_title))
            Client.method(row.places, "SetText", places)
            Client.method(row.kind, "SetText", kind)
            lp_paint(row.kind, CALENDAR_KIND_COLOR[event.kind] or C.muted)
            Client.method(row.meta, "SetText", when)
            Client.method(row.answer, "SetText", answer)
            lp_paint(row.answer, tone)
            lp_paint(row.label, event.status == "cancelled" and C.disabled or C.head_text)
        end
    end
    Client.method(cp.empty, "SetText", #events == 0 and (model.has_data and "No events are planned." or "") or "")
    update_scrollbar(cp.list_scroll, offset, CALENDAR_ROWS, #events)
    Client.method(cp.count, "SetText", #events .. (#events == 1 and " event" or " events"))

    local show = selected ~= nil
    for _, widget in ipairs({cp.title, cp.meta, cp.roster, cp.state}) do Client.method(widget, show and "Show" or "Hide") end
    for _, button in ipairs(cp.options) do Client.method(button.button, "Hide") end
    Client.method(cp.detail_note.frame, "Hide")
    Client.method(cp.join_label, "Hide")
    for _, button in pairs(cp.actions) do Client.method(button.button, "Hide") end
    for _, widget in ipairs({cp.confirm_text, cp.confirm_yes.button, cp.confirm_no.button}) do Client.method(widget, "Hide") end
    if not selected then
        Client.method(cp.notes, "SetText", "")
        Client.method(cp.notes_frame, "SetHeight", 1)
        return
    end
    Client.method(cp.title, "SetText", selected.title)
    local end_time = Client.format_clock(api, selected.ends_at)
    Client.method(cp.meta, "SetText", Client.format_when(api, selected.starts_at) .. " to " .. end_time .. "  " .. (CALENDAR_KIND_LABEL[selected.kind] or selected.kind)
        .. (selected.optional and ". Optional run: free roll, no attendance." or ""))
    cp.full_notes = selected.notes or ""
    local function fits_notes(value)
        Client.method(cp.notes, "SetText", value)
        return (Client.method(cp.notes, "GetStringHeight") or 0) <= 26
    end
    Client.method(cp.notes, "SetText", UI.calendar_clamp_text(cp.full_notes, fits_notes))
    local notes_height = cp.full_notes ~= "" and math.min(26, Client.method(cp.notes, "GetStringHeight") or 26) or 0
    Client.method(cp.notes_frame, "SetHeight", math.max(1, notes_height))
    local pending = model.pending and model.pending[selected.id]
    local cancelled = selected.status == "cancelled"
    local linked = model.linked and not cancelled
    local can_act = linked and not pending
    local confirming = can_act and view.calendar_confirm == selected.id
    local show_actions = linked and not confirming
    local signup_open = model.signup_open[selected.id]
    local option_count = math.min(#cp.options, #selected.options)
    local roles_shown = show_actions and signup_open and option_count > 0
    local away_shown = show_actions and selected.day ~= nil
    local withdraw_shown = show_actions and selected.mine ~= nil
    local edit_shown = show_actions and selected.can_edit
    local cancel_shown = show_actions and selected.can_cancel
    local label_shown = roles_shown and selected.kind ~= "battleground"
    local manage_shown = edit_shown or cancel_shown
    local roles_y = cp.detail_foot - 28
    local label_y = cp.detail_foot - 42
    local state_y = (label_shown and label_y or roles_shown and roles_y or cp.detail_foot) - 16
    local visible = math.min(14, math.floor((state_y - 56 - notes_height) / 16))
    Client.method(cp.roster, "SetHeight", visible * 16)
    local usable_width = cp.inner_w - CALENDAR_LIST_W - 8 - 24 - 12
    local measure = cp.roster_lines[1][1]
    Client.method(measure, "SetWidth", usable_width)
    Client.method(measure, "SetText", "40 WWWWWWWWWWWW")
    local min_width = (Client.method(measure, "GetUnboundedStringWidth") or Client.method(measure, "GetStringWidth") or 100) + 16
    local columns = UI.calendar_roster_columns(usable_width, min_width)
    local roster = UI.calendar_roster_lines(selected, api, columns, Client.icon_drop(cp.roster, 2.5))
    local roster_offset = math.max(0, math.min(view.calendar_roster_offset or 0, math.max(0, #roster - visible)))
    view.calendar_roster_offset = roster_offset
    for i, line in ipairs(cp.roster_lines) do
        local entry = roster[i + roster_offset] or {}
        for col, label in ipairs(line) do
            Client.method(label, "ClearAllPoints")
            Client.method(label, "SetPoint", "TOPLEFT", cp.roster, "TOPLEFT", (col - 1) * usable_width / columns, -(i - 1) * 16)
            Client.method(label, "SetWidth", usable_width / columns - 2)
            Client.method(label, "SetText", i <= visible and col <= columns and (entry[col] or "") or "")
            if entry.heading == "role" then lp_paint(label, C.ink)
            elseif entry.heading == "waiting" then lp_paint(label, C.warn)
            else lp_paint(label, C.head_text) end
        end
    end
    update_scrollbar(cp.roster_scroll, roster_offset, visible, #roster, 0, visible * 16)
    local battleground = selected.kind == "battleground"
    local waiting = selected.mine and selected.mine.status == "waiting"
    local state, tone = "", C.muted
    if cancelled then
        state, tone = "Cancelled", C.disabled
    elseif pending then
        state, tone = "Sending...", C.warn
    elseif selected.mine then
        state, tone = "Signed up", C.ok
        if waiting then state, tone = "On the waiting list", C.warn end
        if not battleground then
            for _, option in ipairs(selected.options) do
                if option.id == selected.mine.option then
                    state = state .. " as " .. option.label
                    break
                end
            end
        end
    elseif not signup_open then
        state = "Sign-ups are closed."
    end

    local function place(widget, x, y)
        Client.method(widget, "ClearAllPoints")
        Client.method(widget, "SetPoint", "TOPLEFT", cp.detail, "TOPLEFT", x, -y)
    end
    local function fit_text(label, value, width)
        return UI.calendar_clamp_text(value, function(text)
            Client.method(label, "SetText", text)
            return (Client.method(label, "GetUnboundedStringWidth") or Client.method(label, "GetStringWidth") or 0) <= width
        end)
    end
    place(cp.state, 12, state_y)
    Client.method(cp.state, "SetText", fit_text(cp.state, state, cp.option_w))
    lp_paint(cp.state, tone)

    local reload_buttons = confirming
    if roles_shown then
        local width = (cp.option_w - 4 * (option_count - 1)) / option_count
        local total = 0
        for _, option in ipairs(selected.options) do total = total + option.confirmed_count end
        local all_full = true
        for i = 1, option_count do
            local option, button = selected.options[i], cp.options[i]
            local mine = selected.mine and selected.mine.option == option.id
            local full = (option.capacity and option.confirmed_count >= option.capacity) or (selected.capacity and total >= selected.capacity)
            if not full then all_full = false end
            local label = option.label
            if battleground then
                if mine then label = waiting and "Waiting" or "Joined"
                else label = full and "Join waiting list" or "Join group" end
            end
            Client.method(button.button, "SetSize", width, UI.PAGE.ACTION_H)
            Client.method(button.label, "SetText", fit_text(button.label, label, width - 8))
            place(button.button, 12 + (i - 1) * (width + 4), roles_y)
            local usable = can_act and option.allowed and not mine
            Client.method(button.button, usable and "Enable" or "Disable")
            local active = mine and not pending
            style_craft_control(button, active, not usable and not active, active and not waiting and "online" or nil)
            Client.method(button.button, "Show")
            reload_buttons = reload_buttons or usable
        end
        if label_shown then
            place(cp.join_label, 12, label_y)
            Client.method(cp.join_label, "SetText", selected.mine and "Change role" or all_full and "Join waiting list as" or "Sign up as")
            Client.method(cp.join_label, "Show")
        end
    end
    if away_shown then
        local away_notice, away_pending, checked = calendar_away_state(model, selected.day)
        cp.away_notice = away_notice
        local usable = can_act and not away_pending
        local away = cp.actions.away_day
        set_check(away, checked)
        Client.method(away.button, usable and "Enable" or "Disable")
        lp_paint(away.label, usable and C.head_text or C.disabled)
        Client.method(away.button, "Show")
        reload_buttons = reload_buttons or usable
    end
    if withdraw_shown then
        local withdraw = cp.actions.withdraw
        local usable = can_act and signup_open
        Client.method(withdraw.button, usable and "Enable" or "Disable")
        style_craft_control(withdraw, false, not usable)
        Client.method(withdraw.button, "Show")
        reload_buttons = reload_buttons or usable
    end
    if manage_shown then
        local manage = cp.actions.manage
        local opened = can_act and view.calendar_manage == selected.id
        Client.method(manage.button, can_act and "Enable" or "Disable")
        style_craft_control(manage, opened, not can_act)
        Client.method(manage.button, "Show")
        reload_buttons = reload_buttons or can_act
        if opened then
            cp.ensure_manage_menu()
            local count = 0
            for i, item in ipairs(cp.manage_items) do
                local shown = i < 3 and edit_shown or i == 3 and cancel_shown
                Client.method(item.button, shown and "Show" or "Hide")
                if shown then
                    Client.method(item.button, "ClearAllPoints")
                    Client.method(item.button, "SetPoint", "TOPLEFT", cp.manage_menu, "TOPLEFT", 4, -4 - count * 20)
                    count = count + 1
                end
            end
            Client.method(cp.manage_menu, "SetHeight", 8 + count * 20)
            Client.method(cp.manage_menu, "Show")
        end
    end
    if confirming then
        Client.method(cp.state, "Hide")
        place(cp.confirm_text, 12, state_y)
        for _, widget in ipairs({cp.confirm_text, cp.confirm_yes.button, cp.confirm_no.button}) do Client.method(widget, "Show") end
    end
    Client.method(cp.detail_note.frame, reload_buttons and not model.demo and "Show" or "Hide")
    if reload_buttons then Client.method(cp.reload_note.frame, "Hide") end
end

-- ---------------------------------------------------------------------------------------------------------------
-- Standings and History. Ledger.lua has the data and the rules. The two pages are plain frames: no secure
-- template, no protected call and no OnUpdate. A page is drawn again only when it opens, scrolls, filters or
-- selects, so both work in combat. Colors are the tokens of the design brief; no other color is used.
-- ---------------------------------------------------------------------------------------------------------------
LP.RULE_SLOTS, LP.ROW_H, LP.HEAD_H, LP.WHEEL_ROWS, LP.DRAWER_H, LP.DRAWER_ROWS, LP.STANDINGS_POOL, LP.HISTORY_POOL = 5, 20, 20, 3, 148, 4, 30, 34
LP.QUALIFIED_ICON = "Interface\\AddOns\\TigerQuartermaster\\Media\\ready"

function LP.class_rgb(api, class)
    local hex = class and Client.class_color(api, class)
    if hex then return tonumber(hex:sub(1, 2), 16) / 255, tonumber(hex:sub(3, 4), 16) / 255, tonumber(hex:sub(5, 6), 16) / 255 end
    local c = LP.C.body
    return c[1], c[2], c[3]
end

local function lp_paint_class(api, fs, class)
    local r, g, b = LP.class_rgb(api, class)
    Client.safe_text_color(fs, r, g, b, 1)
end

-- A tooltip from lines of {text, tone, class}. The first line is the title.
function LP.show_tip(api, owner, lines)
    local tip = api.GameTooltip
    if type(tip) ~= "table" then return end
    Client.method(tip, "SetOwner", owner, "ANCHOR_RIGHT")
    Client.method(tip, "ClearLines")
    for index, line in ipairs(lines) do
        local r, g, b
        if line.tone == "class" then r, g, b = LP.class_rgb(api, line.class) else
            local c = LP.C[line.tone] or LP.C.body
            r, g, b = c[1], c[2], c[3]
        end
        if index == 1 then Client.method(tip, "SetText", line.text, r, g, b) else Client.method(tip, "AddLine", line.text, r, g, b, true) end
    end
    Client.method(tip, "Show")
end

function LP.hover(api, frame, lines_of)
    Client.method(frame, "SetScript", "OnEnter", function(self)
        local lines = lines_of()
        if lines then LP.show_tip(api, self, lines) end
    end)
    Client.method(frame, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
end

-- A page frame on the content area of the hub.
function LP.make_panel(api, parent, content_x, inner_w)
    local panel = Client.create_frame(api, "Frame", nil, parent)
    Client.method(panel, "SetPoint", "TOPLEFT", parent, "TOPLEFT", content_x, -UI.PAGE.TITLED)
    lp_size(panel, inner_w, UI.PAGE.TITLED_H)
    Client.method(panel, "EnableMouse", true)
    Client.method(panel, "EnableMouseWheel", true)
    local bg = lp_fill(panel, "BACKGROUND", LP.C.page)
    if bg then Client.method(bg, "SetAllPoints", panel) end
    Client.method(panel, "Hide")
    return panel
end

-- The page card of a page that has no lists to show, at page y 0: the title at the left, the line under it in body muted text.
function LP.make_card(api, panel, inner_w)
    local card = Client.create_frame(api, "Frame", nil, panel)
    Client.method(card, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, 0)
    lp_size(card, inner_w, 72)
    make_well(card)
    local title = make_font(api, card, "GameFontNormal", "LEFT")
    Client.method(title, "SetPoint", "TOPLEFT", card, "TOPLEFT", 12, -10)
    Client.method(title, "SetWidth", inner_w - 24)
    lp_paint(title, LP.C.title)
    local body = make_font(api, card, "GameFontHighlightSmall", "LEFT")
    Client.method(body, "SetPoint", "TOPLEFT", card, "TOPLEFT", 12, -30)
    Client.method(body, "SetWidth", inner_w - 24)
    Client.method(body, "SetWordWrap", true)
    lp_paint(body, LP.C.muted)
    Client.method(card, "Hide")
    return {frame = card, title = title, body = body}
end

local INSTALLER = LP.CODE.accent .. "tigerteam.gg/addon|r"

-- The card for a file that cannot give lists. what is "lists" or "history".
function LP.card_text(model, what, officer)
    if model.state == "too_new" then
        return "This addon is too old for the new loot lists.",
            "Run the installer from " .. INSTALLER .. " again. The officer uploader updates the addon automatically."
    end
    if model.state == "no_season" then
        return "The loot season has not started.", "The lists appear when the Guild Master starts the season."
    end
    local it = what == "history" and "it" or "them"
    return "The loot " .. what .. " " .. (what == "history" and "is" or "are") .. " not on your PC yet.",
        officer and ("Your uploader gets " .. it .. ". Start it, wait a minute, then type /reload.")
        or ("The Tiger app gets " .. it .. " a few minutes after you log in. Then type /reload. No Tiger app yet? Run the installer from "
            .. INSTALLER .. ".")
end

-- The list well: a header band, a row of labels, rows of 20 px and a 3 px scroll bar.
function LP.make_well(api, panel, on_wheel)
    local well = Client.create_frame(api, "Frame", nil, panel)
    Client.method(well, "EnableMouse", true)
    Client.method(well, "EnableMouseWheel", true)
    Client.method(well, "SetScript", "OnMouseWheel", function(_, delta) on_wheel(delta) end)
    local rule = make_line(well, "h", 1, C.bevel, "OVERLAY")
    if rule then
        Client.method(rule, "SetPoint", "TOPLEFT", well, "TOPLEFT", 1, -(LP.HEAD_H + 1))
        Client.method(rule, "SetPoint", "TOPRIGHT", well, "TOPRIGHT", -1, -(LP.HEAD_H + 1))
    end
    make_well(well)
    return {frame = well, scrollbar = make_scrollbar(api, well, 22, 40)}
end

function LP.place(frame, parent, x, y, w, h)
    Client.method(frame, "ClearAllPoints")
    Client.method(frame, "SetPoint", "TOPLEFT", parent, "TOPLEFT", x, -y)
    lp_size(frame, w, h)
end

function LP.header_label(api, well, text, x, w, justify)
    local fs = make_font(api, well, "GameFontDisableSmall", justify)
    Client.method(fs, "SetPoint", "TOPLEFT", well, "TOPLEFT", x, -6)
    Client.method(fs, "SetWidth", w)
    Client.method(fs, "SetText", text or "")
    lp_paint(fs, LP.C.muted)
    return fs
end

-- One row of a list: a button with a hover tint, the own background and the own bar (2 px, accent).
function LP.make_row(api, well, index, on_click, on_wheel)
    local row = Client.create_frame(api, "Button", nil, well)
    Client.method(row, "SetPoint", "TOPLEFT", well, "TOPLEFT", 0, -(LP.HEAD_H + 2 + (index - 1) * LP.ROW_H))
    Client.method(row, "EnableMouse", true)
    Client.method(row, "EnableMouseWheel", true)
    Client.method(row, "RegisterForClicks", "LeftButtonUp")
    Client.method(row, "SetScript", "OnMouseWheel", function(_, delta) on_wheel(delta) end)
    local bg = lp_fill(row, "BACKGROUND", LP.C.own)
    if bg then Client.method(bg, "SetAllPoints", row) end
    local hover = lp_fill(row, "HIGHLIGHT", C.rowHover)
    if hover then Client.method(hover, "SetAllPoints", row) end
    local data = {frame = row, bg = bg, hover = hover}
    Client.method(row, "SetScript", "OnClick", function() on_click(data) end)
    Client.method(row, "Hide")
    return data
end

function LP.cell(api, row, font, x, w, justify)
    local fs = make_font(api, row, font or "GameFontHighlight", justify or "LEFT")
    Client.method(fs, "SetPoint", "LEFT", row, "LEFT", x, UI.label_drop(fs))
    Client.method(fs, "SetWidth", w)
    Client.method(fs, "SetWordWrap", false)
    return fs
end

-- A line of text that stands alone in the middle of a well.
function LP.make_note(api, well, y, font, color)
    local fs = make_font(api, well, font or "GameFontHighlight", "CENTER")
    Client.method(fs, "SetPoint", "TOP", well, "TOP", 0, -y)
    Client.method(fs, "SetWidth", 500)
    lp_paint(fs, color or LP.C.muted)
    Client.method(fs, "Hide")
    return fs
end

-- The first row of a page after a scroll step. Rows move by the wheel step. The value is clamped on each draw.
local function lp_clamp(value, visible, total)
    return math.max(0, math.min(value or 0, math.max(0, total - visible)))
end

local function lp_freshness(fs, model, now)
    local text, stale = Ledger.age(now, model.generated_at)
    if model.updating then text, stale = "Updating standings", false
    elseif model.live_at and now - model.live_at <= Ledger.LIVE_SECONDS then text, stale = "Includes tonight's loot", false end
    Client.method(fs, "SetText", text)
    lp_paint(fs, stale and LP.C.warn or LP.C.muted)
end

-- The class of a winner of tonight: the attendance of the night first, then the loot lists. Nil when it is not known.
function UI.winner_class(state, ledger, name)
    local seen = type(state) == "table" and type(state.attendance) == "table" and state.attendance[Rule.lower_trim(name)]
    if type(seen) == "table" and type(seen.class) == "string" and seen.class ~= "UNKNOWN" then return seen.class end
    for _, list in pairs(ledger and ledger.ledgers or {}) do
        for _, row in ipairs(list.rows) do if row.name == name then return row.class end end
    end
end

-- "2 below have no answer", "1 above and 2 below have no answer". Nil when every item out of sight has an answer.
function UI.unanswered_text(above, below)
    if above + below == 0 then return nil end
    local verb = (above + below == 1) and "has" or "have"
    if above > 0 and below > 0 then return string.format("%d above and %d below have no answer", above, below) end
    return string.format("%d %s %s no answer", above + below, above > 0 and "above" or "below", verb)
end

-- ===== Standings =====================================================================================================

local function lp_rule_line(rule)
    return LP.CODE.accent .. "• |r" .. LP.CODE.ink .. rule.label .. ":|r " .. rule.text
end

local function lp_rule_slot_height(slot, rule)
    local measured = Client.method(slot, "GetStringHeight")
    if type(measured) == "number" and measured > 0 then
        return math.max(T.type.small.line, math.ceil(measured))
    end
    local lines = math.max(1, math.ceil((#rule.label + #rule.text + 4) / 26))
    return lines * T.type.small.line
end

function LP.build_standings(api, parent, content_x, inner_w, ctx)
    local C = LP.C
    local page = {inner_w = inner_w, cells = {}, rows = {}}
    local panel = LP.make_panel(api, parent, content_x, inner_w)
    page.panel = panel

    page.season = make_font(api, panel, "GameFontNormal", "LEFT")
    Client.method(page.season, "SetPoint", "LEFT", panel, "TOPLEFT", 192, UI.PAGE.TITLED - UI.PAGE.HEAD_MID)
    Client.method(page.season, "SetWidth", 120)
    Client.method(page.season, "SetWordWrap", false)
    lp_paint(page.season, C.title)
    page.fresh = make_font(api, panel, "GameFontDisableSmall", "RIGHT")
    Client.method(page.fresh, "SetPoint", "BOTTOMRIGHT", panel, "BOTTOMRIGHT", 0, UI.PAGE.FOOT)
    Client.method(page.fresh, "SetWidth", 210)

    -- The three own cells. A cell also picks the ledger of the list.
    for index, name in ipairs(Ledger.NAMES) do
        local cell = make_button(api, panel, 184, 68, "", "GameFontNormal", function() ctx.pick_ledger(name) end)
        Client.method(cell.button, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -(index - 1) * 74)
        Client.method(cell.label, "Hide")
        style_choice_button(cell, "row", false)
        local function line(font, y)
            local fs = make_font(api, cell.button, font, "LEFT")
            Client.method(fs, "SetPoint", "TOPLEFT", cell.button, "TOPLEFT", 10, -y)
            Client.method(fs, "SetWidth", 164)
            Client.method(fs, "SetWordWrap", false)
            return fs
        end
        cell.name_fs, cell.rank_fs, cell.meta_fs = line("GameFontDisableSmall", 8), line("GameFontNormalLarge", 21), line("GameFontHighlight", 48)
        Client.apply_font(cell.rank_fs, T.type.figure)
        cell.credit_name, cell.credit = make_fact(api, cell.button, "Credit", 10, -50, 40)
        cell.turn_name, cell.turn = make_fact(api, cell.button, "Queue", 100, -50, 40)
        cell.facts = {cell.credit_name, cell.credit, cell.turn_name, cell.turn}
        LP.hover(api, cell.button, function() return page.model and Ledger.cell_tip(page.model, name) end)
        page.cells[index] = cell
    end

    -- The loot rules card: Carved Stone panel, heading, divider, and pooled bullet slots.
    page.rule = Client.create_frame(api, "Frame", nil, panel)
    Client.method(page.rule, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -224)
    page.rule_bg = lp_fill(page.rule, "BACKGROUND", C.panel)
    if page.rule_bg then Client.method(page.rule_bg, "SetAllPoints", page.rule) end
    page.rule_border = add_border(page.rule, unpack(C.bevel))
    page.rule_head = make_font(api, page.rule, "GameFontNormal", "LEFT")
    Client.method(page.rule_head, "SetPoint", "TOPLEFT", page.rule, "TOPLEFT", 10, -10)
    Client.method(page.rule_head, "SetWidth", 164)
    Client.method(page.rule_head, "SetWordWrap", false)
    Client.method(page.rule_head, "SetText", "How loot works")
    lp_paint(page.rule_head, C.accent)
    page.rule_line = make_line(page.rule, "h", 1, C.rule, "ARTWORK")
    if page.rule_line then
        Client.method(page.rule_line, "SetPoint", "TOPLEFT", page.rule, "TOPLEFT", 10, -30)
        Client.method(page.rule_line, "SetPoint", "TOPRIGHT", page.rule, "TOPRIGHT", -10, -30)
    end
    page.rule_slots = {}
    for index = 1, LP.RULE_SLOTS do
        local slot = make_font(api, page.rule, "GameFontHighlightSmall", "LEFT")
        Client.method(slot, "SetWidth", 164)
        Client.method(slot, "SetWordWrap", true)
        Client.method(slot, "SetJustifyV", "TOP")
        lp_paint(slot, C.dim)
        page.rule_slots[index] = slot
    end

    local well = LP.make_well(api, panel, ctx.wheel)
    page.well = well
    page.head = {
        LP.header_label(api, well.frame, "#", 8, 28, "RIGHT"), LP.header_label(api, well.frame, "Name", 40, 100, "LEFT"),
        LP.header_label(api, well.frame, "Q", 140, 40, "CENTER"), LP.header_label(api, well.frame, "Credit", 180, 72, "RIGHT"),
        LP.header_label(api, well.frame, "Queue", 256, 54, "RIGHT"), LP.header_label(api, well.frame, "Wins", 314, 48, "RIGHT"),
    }
    page.q_zone = Client.create_frame(api, "Frame", nil, well.frame)
    Client.method(page.q_zone, "SetPoint", "TOPLEFT", well.frame, "TOPLEFT", 140, -1)
    lp_size(page.q_zone, 40, LP.HEAD_H)
    Client.method(page.q_zone, "EnableMouse", true)
    LP.hover(api, page.q_zone, function()
        local model = page.model
        local ledger = model and model.ledgers and model.ledgers[ctx.view().standings_ledger]
        if not ledger then return nil end
        for _, row in ipairs(ledger.rows) do
            if row.qualified then return {{text = "Q marks a member who qualifies for prized priority after six credited raids.", tone = "body"}} end
        end
        return {{text = "Nobody is qualified yet. Prized priority starts at the raid after six credited raids.", tone = "body"}}
    end)

    for index = 1, LP.STANDINGS_POOL do
        local row = LP.make_row(api, well.frame, index, function(data)
            if data.item and not data.item.section then ctx.pick_member(data.item.name) end
        end, ctx.wheel)
        row.rank = LP.cell(api, row.frame, "GameFontHighlight", 8, 28, "RIGHT")
        row.name = LP.cell(api, row.frame, "GameFontHighlight", 40, 100, "LEFT")
        row.mark = Client.safe_icon_texture(row.frame, "ARTWORK")
        if row.mark then
            Client.method(row.mark, "SetTexture", LP.QUALIFIED_ICON)
            Client.method(row.mark, "SetSize", 14, 14)
            Client.method(row.mark, "SetPoint", "LEFT", row.frame, "LEFT", 153, 0)
        end
        row.credit = LP.cell(api, row.frame, "GameFontHighlight", 180, 72, "RIGHT")
        row.turn = LP.cell(api, row.frame, "GameFontHighlight", 256, 54, "RIGHT")
        row.wins = LP.cell(api, row.frame, "GameFontHighlight", 314, 48, "RIGHT")
        row.section = LP.cell(api, row.frame, "GameFontDisableSmall", 8, 300, "LEFT")
        lp_paint(row.section, C.muted)
        row.head_bg = lp_fill(row.frame, "ARTWORK", C.head)
        if row.head_bg then Client.method(row.head_bg, "SetAllPoints", row.frame) end
        LP.hover(api, row.frame, function()
            if not row.item or row.item.section or not page.model then return nil end
            return Ledger.row_tip(page.model, ctx.view().standings_ledger, row.item)
        end)
        page.rows[index] = row
    end
    page.empty = LP.make_note(api, well.frame, 60)
    Client.method(page.empty, "SetText", "Nobody is on this list yet.")

    page.hint = make_font(api, panel, "GameFontDisableSmall", "LEFT")
    Client.method(page.hint, "SetPoint", "BOTTOMLEFT", panel, "BOTTOMLEFT", 0, UI.PAGE.FOOT)
    Client.method(page.hint, "SetWidth", inner_w - 220)
    page.card = LP.make_card(api, panel, inner_w)
    return page
end

-- Draws the page. view holds the choices (ledger, scroll). Returns nothing.
function LP.render_standings(page, api, view, state, extra, page_h)
    local model = extra.ledger or Ledger.load(nil)
    local C = LP.C
    page.model = model
    lp_size(page.panel, page.inner_w, page_h)
    Client.method(page.panel, "Show")
    local ready = model.state == "ready"
    local function show(widgets, on) for _, w in ipairs(widgets) do Client.method(w, on and "Show" or "Hide") end end
    show({page.rule, page.well.frame, page.hint}, ready)
    for _, cell in ipairs(page.cells) do Client.method(cell.button, ready and "Show" or "Hide") end
    if not ready then
        local title, body = LP.card_text(model, "lists", UI.is_officer_mode(state))
        Client.method(page.season, "SetText", "")
        Client.method(page.card.title, "SetText", title)
        Client.method(page.card.body, "SetText", body)
        Client.method(page.card.frame, "Show")
        if model.state == "no_season" then lp_freshness(page.fresh, model, extra.now) else Client.method(page.fresh, "SetText", "") end
        return
    end
    Client.method(page.card.frame, "Hide")
    Client.method(page.season, "SetText", model.season.name)
    lp_freshness(page.fresh, model, extra.now)

    local selected = view.standings_ledger
    if not model.ledgers[selected] then selected = "ordinary"; view.standings_ledger = selected end
    for index, name in ipairs(Ledger.NAMES) do
        local cell = page.cells[index]
        local row, rank, total = Ledger.own(model, name)
        local chosen = name == selected
        local cell_mut = chosen and C.dim or C.muted
        Client.method(cell.name_fs, "SetText", Ledger.LABELS[name])
        lp_paint(cell.name_fs, cell_mut)
        lp_paint(cell.credit_name, cell_mut)
        lp_paint(cell.turn_name, cell_mut)
        if row then
            Client.method(cell.rank_fs, "SetText", string.format("#%d of %d", rank, total))
            lp_paint(cell.rank_fs, C.title)
            Client.method(cell.meta_fs, "SetText", "")
            Client.method(cell.credit, "SetText", Ledger.dec_text(row.credit_dec))
            Client.method(cell.turn, "SetText", tostring(row.turn or rank))
            lp_paint(cell.credit, C.body)
            lp_paint(cell.turn, C.body)
        else
            Client.method(cell.rank_fs, "SetText", model.ledgers[name].total == 1 and "1 member" or string.format("%d members", model.ledgers[name].total))
            lp_paint(cell.rank_fs, C.head_text)
            Client.method(cell.meta_fs, "SetText", "Not in the standings.")
            lp_paint(cell.meta_fs, cell_mut)
        end
        for _, widget in ipairs(cell.facts) do Client.method(widget, row and "Show" or "Hide") end
        style_choice_button(cell, "row", chosen)
    end

    local ledger = model.ledgers[selected]
    local rules = Ledger.rules(model, selected)
    local well_h = page_h - 28
    local above
    local rule_h = 48
    for index, slot in ipairs(page.rule_slots) do
        local rule = rules[index]
        if rule then
            Client.method(slot, "ClearAllPoints")
            Client.method(slot, "SetPoint", "TOPLEFT", above or page.rule, above and "BOTTOMLEFT" or "TOPLEFT", above and 0 or 10, above and -6 or -38)
            Client.method(slot, "SetText", lp_rule_line(rule))
            Client.method(slot, "Show")
            if above then rule_h = rule_h + 6 end
            rule_h = rule_h + lp_rule_slot_height(slot, rule)
            above = slot
        else
            Client.method(slot, "SetText", "")
            Client.method(slot, "Hide")
        end
    end
    lp_size(page.rule, 184, math.min(math.max(1, well_h - 224), rule_h))
    LP.place(page.well.frame, page.panel, 192, 0, page.inner_w - 192, well_h)
    local visible = math.max(1, math.min(LP.STANDINGS_POOL, math.floor((well_h - 22) / LP.ROW_H)))
    local items = ledger.items
    view.standings_scroll = lp_clamp(view.standings_scroll, visible, #items)
    local scroll = view.standings_scroll
    local row_w = page.inner_w - 202
    for index, row in ipairs(page.rows) do
        local item = items[scroll + index]
        row.item = item
        if not item or index > visible then
            Client.method(row.frame, "Hide")
        else
            lp_size(row.frame, row_w, LP.ROW_H)
            local is_section = item.section == true
            Client.method(row.section, is_section and "Show" or "Hide")
            if row.head_bg then Client.method(row.head_bg, is_section and "Show" or "Hide") end
            for _, key in ipairs({"rank", "name", "credit", "turn", "wins"}) do Client.method(row[key], is_section and "Hide" or "Show") end
            Client.method(row.bg, "Hide")
            Client.method(row.hover, is_section and "Hide" or "Show")
            if is_section then
                Client.method(row.section, "SetText", item.label .. "  " .. item.count)
                Client.method(row.mark, "Hide")
            else
                local mine = model.own[selected] == item
                local row_mut = mine and C.dim or C.muted
                local row_mut_code = mine and LP.CODE.dim or LP.CODE.muted
                Client.method(row.rank, "SetText", tostring(item.rank))
                lp_paint(row.rank, row_mut)
                local suffix = (mine and (row_mut_code .. " (you)|r") or "") .. (item.new and (row_mut_code .. " (new)|r") or "")
                Client.method(row.name, "SetText", UI.player_name(item.name) .. suffix)
                lp_paint_class(api, row.name, item.class)
                Client.method(row.mark, item.qualified and "Show" or "Hide")
                Client.method(row.credit, "SetText", Ledger.dec_text(item.credit_dec))
                lp_paint(row.credit, C.body)
                Client.method(row.turn, "SetText", tostring(item.turn or item.rank))
                lp_paint(row.turn, item.tie and C.title or row_mut)
                Client.method(row.wins, "SetText", tostring(item.wins))
                lp_paint(row.wins, item.wins == 0 and (mine and C.dim or C.disabled) or C.body)
                if mine then
                    Client.method(row.bg, "Show")
                end
                if row.hover then
                    set_bg_color(row.hover, Client.channels(C.white, mine and 0 or T.alpha.hover))
                    Client.method(row.hover, mine and "Hide" or "Show")
                end
            end
            Client.method(row.frame, "Show")
        end
    end
    Client.method(page.empty, #items == 0 and "Show" or "Hide")
    update_scrollbar(page.well.scrollbar, scroll, visible, #items, 22, well_h - 24)
    Client.method(page.hint, "SetText", "Click a member to see their loot.")
    lp_paint(page.hint, C.muted)
end

-- ===== History =======================================================================================================


function LP.build_history(api, parent, content_x, inner_w, ctx)
    local C = LP.C
    local page = {inner_w = inner_w, rows = {}, drawer_rows = {}}
    local panel = LP.make_panel(api, parent, content_x, inner_w)
    page.panel = panel
    page.filters = Client.create_frame(api, "Frame", nil, panel)
    Client.method(page.filters, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", -36, UI.PAGE.TITLED_ACTION_OFF)
    lp_size(page.filters, 416, 24)

    page.everyone = UI.make_filter_segment(api, page.filters, 74, "Everyone", function() ctx.set_me(false) end)
    Client.method(page.everyone.button, "SetPoint", "TOPLEFT", page.filters, "TOPLEFT", 0, 0)
    page.me = UI.make_filter_segment(api, page.filters, 48, "Me", function() ctx.set_me(true) end)
    Client.method(page.me.button, "SetPoint", "TOPLEFT", page.filters, "TOPLEFT", 78, 0)
    LP.hover(api, page.me.button, function()
        if page.model and page.model.own_name then return nil end
        return {{text = "Not in the standings.", tone = "body"}}
    end)
    Client.method(page.me.button, "SetMotionScriptsWhileDisabled", true)

    -- The search box, with a placeholder and a clear control.
    page.box = Client.create_search_box(api, page.filters)
    if page.box then
        Client.method(page.box, "SetPoint", "TOPLEFT", page.filters, "TOPLEFT", 138, 0)
        lp_size(page.box, 150, 24)
        Client.method(page.box, "SetMaxBytes", 40)
        Client.method(page.box, "EnableMouse", true)
        local fill = lp_fill(page.box, "BACKGROUND", C.page)
        if fill then Client.method(fill, "SetAllPoints", page.box) end
        local border = add_border(page.box, unpack(C.controlEdge))
        page.holder = make_font(api, page.box, "GameFontHighlight", "LEFT")
        Client.method(page.holder, "SetPoint", "LEFT", page.box, "LEFT", 8, 0)
        Client.method(page.holder, "SetWidth", 104)
        Client.method(page.holder, "SetText", "Search")
        lp_paint(page.holder, C.disabled)
        local function holder()
            local empty = (Client.method(page.box, "GetText") or "") == ""
            Client.method(page.holder, (empty and not page.focused) and "Show" or "Hide")
            Client.method(page.clear.button, empty and "Hide" or "Show")
        end
        page.clear = make_close_button(api, page.filters, 16, function() ctx.set_query("") end, "Clear", {flat = true})
        Client.method(page.clear.button, "SetPoint", "TOPLEFT", page.filters, "TOPLEFT", 268, -4)
        Client.method(page.clear.button, "SetFrameLevel", (Client.method(page.box, "GetFrameLevel") or 1) + 2)
        page.refresh_holder = holder
        Client.method(page.box, "SetScript", "OnTextChanged", function(self)
            holder()
            ctx.set_query(Client.method(self, "GetText") or "")
        end)
        Client.method(page.box, "SetScript", "OnEditFocusGained", function()
            page.focused = true
            set_border_color(border, C.brand[1], C.brand[2], C.brand[3], 1)
            holder()
        end)
        Client.method(page.box, "SetScript", "OnEditFocusLost", function()
            page.focused = false
            set_border_color(border, unpack(C.controlEdge))
            holder()
        end)
        Client.method(page.box, "SetScript", "OnEscapePressed", function(self)
            Client.method(self, "SetText", "")
            Client.method(self, "ClearFocus")
        end)
    end

    page.ledger = UI.kit.make_dropdown_trigger(api, page.filters, 300, 0, 116, 24, "All loot", function()
        local active = ctx.view().history_ledger
        UI.open_filter(api, page.ledger.button, "All loot", Ledger.NAMES, active ~= "all" and active or nil, 116, function(name) ctx.set_ledger(name or "all") end, Ledger.LABELS)
    end)

    page.season_name = make_font(api, panel, "GameFontHighlightSmall", "RIGHT")
    Client.method(page.season_name, "SetPoint", "BOTTOMRIGHT", panel, "BOTTOMRIGHT", 0, UI.PAGE.FOOT)
    Client.method(page.season_name, "SetWordWrap", false)
    lp_paint(page.season_name, C.head_text)
    page.fresh = make_font(api, panel, "GameFontDisableSmall", "RIGHT")
    Client.method(page.fresh, "SetPoint", "RIGHT", page.season_name, "LEFT", -T.gap.page, 0)

    local well = LP.make_well(api, panel, ctx.wheel)
    page.well = well
    page.head = {
        LP.header_label(api, well.frame, "Date", 8, 44, "LEFT"), LP.header_label(api, well.frame, "Item", 76, 136, "LEFT"),
        LP.header_label(api, well.frame, "Winner", 218, 74, "LEFT"), LP.header_label(api, well.frame, "Kind", 296, 54, "LEFT"),
        LP.header_label(api, well.frame, "Claims", 340, 40, "RIGHT"), LP.header_label(api, well.frame, "Credit", 380, 42, "RIGHT"),
        LP.header_label(api, well.frame, "Boss", 432, 122, "LEFT"),
    }
    page.head_zones = {}
    for _, spec in ipairs({{340, 40, "Claims in the winning group."}, {380, 42, "Credit change of the winner."}}) do
        local zone = Client.create_frame(api, "Frame", nil, well.frame)
        Client.method(zone, "SetPoint", "TOPLEFT", well.frame, "TOPLEFT", spec[1], -1)
        lp_size(zone, spec[2], LP.HEAD_H)
        Client.method(zone, "EnableMouse", true)
        LP.hover(api, zone, function() return {{text = spec[3], tone = "body"}} end)
        page.head_zones[#page.head_zones + 1] = zone
    end

    for index = 1, LP.HISTORY_POOL do
        local row = LP.make_row(api, well.frame, index, function(data) if data.award then ctx.select(data.award) end end, ctx.wheel)
        row.date = LP.cell(api, row.frame, "GameFontHighlight", 8, 44, "LEFT")
        lp_paint(row.date, C.muted)
        row.boss = LP.cell(api, row.frame, "GameFontHighlight", 432, 122, "LEFT")
        lp_paint(row.boss, C.muted)
        row.icon_box = Client.create_frame(api, "Frame", nil, row.frame)
        Client.method(row.icon_box, "SetPoint", "LEFT", row.frame, "LEFT", 56, 0)
        lp_size(row.icon_box, 14, 14)
        row.icon = Client.safe_icon_texture(row.icon_box, "ARTWORK")
        if row.icon then
            Client.method(row.icon, "SetPoint", "TOPLEFT", row.icon_box, "TOPLEFT", 1, -1)
            Client.method(row.icon, "SetPoint", "BOTTOMRIGHT", row.icon_box, "BOTTOMRIGHT", -1, 1)
        end
        row.icon_border = add_border(row.icon_box, Client.channels(C.epic, 0.95, 1))
        row.item = LP.cell(api, row.frame, "GameFontHighlight", 76, 136, "LEFT")
        -- The icon and the name show the item tooltip, and a click still selects the row.
        row.zone = Client.create_frame(api, "Button", nil, row.frame)
        Client.method(row.zone, "SetPoint", "LEFT", row.frame, "LEFT", 56, 0)
        lp_size(row.zone, 156, LP.ROW_H)
        Client.method(row.zone, "EnableMouse", true)
        Client.method(row.zone, "RegisterForClicks", "LeftButtonUp")
        Client.method(row.zone, "SetScript", "OnClick", function() if row.award then ctx.select(row.award) end end)
        Client.method(row.zone, "SetScript", "OnEnter", function(self)
            if row.award and row.award.item_id then Client.show_item_tooltip(api, self, row.award.item_id) end
        end)
        Client.method(row.zone, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
        Client.method(row.zone, "EnableMouseWheel", true)
        Client.method(row.zone, "SetScript", "OnMouseWheel", function(_, delta) ctx.wheel(delta) end)
        row.winner = LP.cell(api, row.frame, "GameFontHighlight", 218, 74, "LEFT")
        row.kind = LP.cell(api, row.frame, "GameFontHighlight", 296, 54, "LEFT")
        row.n = LP.cell(api, row.frame, "GameFontHighlight", 340, 40, "RIGHT")
        lp_paint(row.n, C.body)
        row.change = LP.cell(api, row.frame, "GameFontHighlight", 380, 42, "RIGHT")
        LP.hover(api, row.frame, function()
            local award = row.award
            if not award then return nil end
            local when = Client.format_when(api, award.at)
            local ops = ns and ns.app and ns.app.guild_ops
            local history = ops and ops:live() and ops:lore(award.item_id, award.boss)
            return {
                {text = award.raid or "", tone = "title"}, {text = award.boss or "", tone = "body"},
                {text = when, tone = "muted"}, {text = Ledger.kind(award).meaning, tone = "muted"},
                history and {text = history, tone = "body"} or nil,
            }
        end)
        page.rows[index] = row
    end

    page.empty = LP.make_note(api, well.frame, 60)
    page.empty_sub = LP.make_note(api, well.frame, 80)
    page.no_match = LP.make_note(api, well.frame, 60, "GameFontHighlight", C.muted)
    Client.method(page.no_match, "SetText", "No awards match.")
    page.clear_all = make_button(api, well.frame, 104, UI.PAGE.ACTION_H, "Clear filters", "GameFontNormal", function() ctx.clear_filters() end)
    Client.method(page.clear_all.button, "SetPoint", "TOP", well.frame, "TOP", 0, -(60 + 16 + 12))
    Client.method(page.clear_all.button, "Hide")

    -- The drawer: the claimants of one award.
    local drawer = Client.create_frame(api, "Frame", nil, panel)
    page.drawer = drawer
    Client.method(drawer, "SetPoint", "BOTTOMLEFT", panel, "BOTTOMLEFT", 0, 24)
    lp_size(drawer, inner_w, LP.DRAWER_H)
    Client.method(drawer, "EnableMouse", true)
    Client.method(drawer, "EnableMouseWheel", true)
    Client.method(drawer, "SetScript", "OnMouseWheel", function(_, delta) ctx.drawer_wheel(delta) end)
    make_well(drawer)
    page.d_icon_box = Client.create_frame(api, "Frame", nil, drawer)
    Client.method(page.d_icon_box, "SetPoint", "TOPLEFT", drawer, "TOPLEFT", 8, -6)
    lp_size(page.d_icon_box, 28, 28)
    page.d_icon = Client.safe_icon_texture(page.d_icon_box, "ARTWORK")
    if page.d_icon then
        Client.method(page.d_icon, "SetPoint", "TOPLEFT", page.d_icon_box, "TOPLEFT", 1, -1)
        Client.method(page.d_icon, "SetPoint", "BOTTOMRIGHT", page.d_icon_box, "BOTTOMRIGHT", -1, 1)
    end
    page.d_border = add_border(page.d_icon_box, Client.channels(C.epic, 0.95, 1))
    page.d_title = make_font(api, drawer, "GameFontNormal", "LEFT")
    Client.method(page.d_title, "SetPoint", "TOPLEFT", drawer, "TOPLEFT", 44, -6)
    Client.method(page.d_title, "SetWidth", 440)
    Client.method(page.d_title, "SetWordWrap", false)
    page.d_sub = make_font(api, drawer, "GameFontHighlight", "LEFT")
    Client.method(page.d_sub, "SetPoint", "TOPLEFT", drawer, "TOPLEFT", 44, -22)
    Client.method(page.d_sub, "SetWordWrap", false)
    lp_paint(page.d_sub, C.body)
    page.d_raid = make_font(api, drawer, "GameFontHighlight", "LEFT")
    Client.method(page.d_raid, "SetWordWrap", false)
    lp_paint(page.d_raid, C.muted)
    page.d_date = make_font(api, drawer, "GameFontDisableSmall", "RIGHT")
    Client.method(page.d_date, "SetPoint", "TOPRIGHT", drawer, "TOPRIGHT", -34, -9)
    lp_paint(page.d_date, C.muted)
    page.d_zone = Client.create_frame(api, "Frame", nil, drawer)
    Client.method(page.d_zone, "SetPoint", "TOPLEFT", drawer, "TOPLEFT", 8, -6)
    lp_size(page.d_zone, 300, 28)
    Client.method(page.d_zone, "EnableMouse", true)
    Client.method(page.d_zone, "SetScript", "OnEnter", function(self)
        local award = ctx.view().history_award
        if award and award.item_id then Client.show_item_tooltip(api, self, award.item_id) end
    end)
    Client.method(page.d_zone, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    page.d_close = make_close_button(api, drawer, 20, function() ctx.select(nil) end, "Close")
    Client.method(page.d_close.button, "SetPoint", "TOPRIGHT", drawer, "TOPRIGHT", -8, -8)
    page.d_summary = make_font(api, drawer, "GameFontHighlight", "LEFT")
    Client.method(page.d_summary, "SetPoint", "TOPLEFT", drawer, "TOPLEFT", 10, -46)
    Client.method(page.d_summary, "SetWidth", 370)
    Client.method(page.d_summary, "SetWordWrap", false)
    lp_paint(page.d_summary, C.head_text)
    -- The facts of a contested award: the list, the group and the claims. A tip on the first two names the list.
    local function fact_zone(x, w)
        local zone = Client.create_frame(api, "Frame", nil, drawer)
        Client.method(zone, "SetPoint", "TOPLEFT", drawer, "TOPLEFT", x, -44)
        lp_size(zone, w, 16)
        Client.method(zone, "EnableMouse", true)
        LP.hover(api, zone, function() return page.d_tip end)
        return zone
    end
    page.d_list_name, page.d_list = make_fact(api, drawer, "List", 10, -46, 95)
    page.d_group_name, page.d_group = make_fact(api, drawer, "Group", 134, -46, 110)
    page.d_claims_name, page.d_claims = make_fact(api, drawer, "Claims", 290, -46, 30)
    page.d_list_facts = {page.d_list_name, page.d_list, fact_zone(10, 120)}
    page.d_group_facts = {page.d_group_name, page.d_group, fact_zone(134, 150)}
    page.d_claims_facts = {page.d_claims_name, page.d_claims}
    page.d_link = Client.create_frame(api, "Button", nil, drawer)
    Client.method(page.d_link, "SetPoint", "TOPRIGHT", drawer, "TOPRIGHT", -10, -46)
    lp_size(page.d_link, 150, 16)
    Client.method(page.d_link, "EnableMouse", true)
    Client.method(page.d_link, "RegisterForClicks", "LeftButtonUp")
    page.d_link_text = make_font(api, page.d_link, "GameFontHighlight", "RIGHT")
    Client.method(page.d_link_text, "SetPoint", "RIGHT", page.d_link, "RIGHT", 0, 0)
    Client.method(page.d_link_text, "SetWidth", 150)
    Client.method(page.d_link_text, "SetText", "All awards of this item")
    lp_paint(page.d_link_text, C.accent)
    Client.method(page.d_link, "SetScript", "OnClick", function() ctx.search_item() end)
    for index = 1, LP.DRAWER_ROWS do
        local row = Client.create_frame(api, "Frame", nil, drawer)
        Client.method(row, "SetPoint", "TOPLEFT", drawer, "TOPLEFT", 0, -(66 + (index - 1) * 16))
        lp_size(row, inner_w - 10, 16)
        Client.method(row, "EnableMouse", true)
        Client.method(row, "EnableMouseWheel", true)
        Client.method(row, "SetScript", "OnMouseWheel", function(_, delta) ctx.drawer_wheel(delta) end)
        local entry = {frame = row}
        entry.bar = lp_fill(row, "BACKGROUND", C.sel)
        Client.method(entry.bar, "SetAllPoints", row)
        entry.name = LP.cell(api, row, "GameFontHighlight", 10, 130, "LEFT")
        entry.claim = LP.cell(api, row, "GameFontHighlight", 146, 60, "LEFT")
        entry.credit = LP.cell(api, row, "GameFontHighlight", 212, 76, "LEFT")
        lp_paint(entry.credit, C.body)
        entry.turn = LP.cell(api, row, "GameFontHighlight", 292, 48, "LEFT")
        lp_paint(entry.turn, C.body)
        entry.result = LP.cell(api, row, "GameFontHighlight", 344, 202, "LEFT")
        -- A long reason is cut at the cell edge. The hover shows all of it.
        LP.hover(api, row, function() return entry.tip end)
        Client.method(row, "Hide")
        page.drawer_rows[index] = entry
    end
    page.d_scrollbar = make_scrollbar(api, drawer, 66, LP.DRAWER_ROWS * 16)
    Client.method(drawer, "Hide")

    page.hint = make_font(api, panel, "GameFontDisableSmall", "LEFT")
    Client.method(page.hint, "SetPoint", "BOTTOMLEFT", panel, "BOTTOMLEFT", 0, UI.PAGE.FOOT)
    Client.method(page.hint, "SetWidth", 300)
    Client.method(page.hint, "SetWordWrap", false)
    page.card = LP.make_card(api, panel, inner_w)
    return page
end

function LP.set_chip(button, selected, disabled)
    UI.style_filter_segment(button, selected)
    Client.method(button.button, "SetAlpha", disabled and 0.45 or 1)
end

function LP.render_history(page, api, view, state, extra, page_h)
    local model = extra.ledger or Ledger.load(nil)
    local C = LP.C
    page.model = model
    lp_size(page.panel, page.inner_w, page_h)
    Client.method(page.panel, "Show")
    local ready = model.state == "ready"
    for _, widget in ipairs({page.filters, page.season_name, page.well.frame, page.hint}) do Client.method(widget, ready and "Show" or "Hide") end
    if not ready then
        Client.method(page.drawer, "Hide")
        Client.method(page.fresh, "SetText", "")
        local title, body = LP.card_text(model, "history", UI.is_officer_mode(state))
        Client.method(page.card.title, "SetText", title)
        Client.method(page.card.body, "SetText", body)
        Client.method(page.card.frame, "Show")
        return
    end
    Client.method(page.card.frame, "Hide")
    lp_freshness(page.fresh, model, extra.now)

    -- A filter chip of Me needs an own row.
    local can_me = model.own_name ~= nil
    if not can_me then view.history_me = false end
    LP.set_chip(page.everyone, not view.history_me, false)
    LP.set_chip(page.me, view.history_me, not can_me)
    Client.method(page.me.button, can_me and "Enable" or "Disable")
    Client.method(page.ledger.label, "SetText", Ledger.LABELS[view.history_ledger] or "All loot")
    if page.box then
        if (Client.method(page.box, "GetText") or "") ~= view.history_query then Client.method(page.box, "SetText", view.history_query) end
        page.refresh_holder()
    end

    local filters = {me = view.history_me, ledger = view.history_ledger, query = view.history_query}
    local filtering = Ledger.filtering(filters)
    local list = Ledger.filter(model, filters)
    Client.method(page.season_name, "SetText", (model.season and model.season.name or "") .. "  " .. Ledger.count_text(model, #list, filtering))

    -- The drawer needs a selected award that is still in the list.
    local selected_index
    local selected = view.history_award
    if selected then
        for index, award in ipairs(list) do
            if award == selected or selected.id and award.id == selected.id then
                selected_index, view.history_award = index, award
                if view.history_pinned == selected then view.history_pinned = award end
                break
            end
        end
    end
    if not selected_index then view.history_award = nil end
    local award = view.history_award
    local well_h = page_h - 28 - (award and (LP.DRAWER_H + 8) or 0)
    LP.place(page.well.frame, page.panel, 0, 0, page.inner_w, well_h)
    local visible = math.max(1, math.min(LP.HISTORY_POOL, math.floor((well_h - 22) / LP.ROW_H)))
    local scroll = lp_clamp(view.history_scroll, visible, #list)
    -- A newly selected row scrolls into view. After that the player can scroll away from it.
    if selected_index and view.history_pinned ~= award then
        if selected_index > scroll + visible then scroll = selected_index - visible end
        if selected_index <= scroll then scroll = selected_index - 1 end
        scroll = lp_clamp(scroll, visible, #list)
    end
    view.history_scroll = scroll
    view.history_pinned = award
    local has_boss = false
    local boss_source = #list > 0 and list or model.awards
    for i = 1, #boss_source do
        local b = boss_source[i].boss
        if type(b) == "string" and b:find("%S") then has_boss = true; break end
    end
    if page._has_boss ~= has_boss then
        page._has_boss = has_boss
        local dx = has_boss and 0 or 134
        local head_xs = {218, 296, 340, 380}
        Client.method(page.head[2], "SetWidth", 136 + dx)
        for hi = 1, 4 do
            local hfs = page.head[hi + 2]
            Client.method(hfs, "ClearAllPoints")
            Client.method(hfs, "SetPoint", "TOPLEFT", page.well.frame, "TOPLEFT", head_xs[hi] + dx, -5)
        end
        Client.method(page.head[7], has_boss and "Show" or "Hide")
        if page.head_zones then
            for zi, bx in ipairs({340, 380}) do
                local z = page.head_zones[zi]
                if z then
                    Client.method(z, "ClearAllPoints")
                    Client.method(z, "SetPoint", "TOPLEFT", page.well.frame, "TOPLEFT", bx + dx, -1)
                end
            end
        end
        for _, row in ipairs(page.rows) do
            Client.method(row.item, "SetWidth", 136 + dx)
            Client.method(row.zone, "SetWidth", 156 + dx)
            local cols = {row.winner, row.kind, row.n, row.change}
            for ci = 1, 4 do
                Client.method(cols[ci], "ClearAllPoints")
                Client.method(cols[ci], "SetPoint", "LEFT", row.frame, "LEFT", head_xs[ci] + dx, UI.label_drop(cols[ci]))
            end
            Client.method(row.boss, has_boss and "Show" or "Hide")
        end
    end

    local row_w = page.inner_w - 10
    for index, row in ipairs(page.rows) do
        local entry = list[scroll + index]
        row.award = entry
        if not entry or index > visible then
            Client.method(row.frame, "Hide")
        else
            lp_size(row.frame, row_w, LP.ROW_H)
            local mine = Ledger.is_mine(model, entry)
            local chosen = entry == award
            local on_sel = chosen or mine
            local row_mut = on_sel and C.dim or C.muted
            Client.method(row.date, "SetText", Client.format_day(api, entry.at))
            lp_paint(row.date, row_mut)
            -- "Golemagg the Incinerator" does not fit. The tooltip of the row has the full name.
            Client.method(row.boss, "SetText", ((entry.boss or ""):gsub(" the .+$", "")))
            lp_paint(row.boss, row_mut)
            set_icon_display(api, row.icon, entry.item_id, entry.item_name, entry.quality)
            local qr, qg, qb = quality_rgb(entry.quality)
            set_border_color(row.icon_border, qr, qg, qb, 0.6)
            Client.method(row.item, "SetText", entry.item_name)
            Client.safe_text_color(row.item, qr, qg, qb)
            Client.method(row.winner, "SetText", UI.player_name(entry.winner))
            lp_paint_class(api, row.winner, entry.winner_class)
            local kind = Ledger.kind(entry)
            Client.method(row.kind, "SetText", kind.label)
            lp_paint(row.kind, row_mut)
            Client.method(row.n, "SetText", tostring(entry.n))
            if entry.change_dec then
                Client.method(row.change, "SetText", Ledger.dec_text(entry.change_dec))
                lp_paint(row.change, C.body)
            else
                Client.method(row.change, "SetText", "none")
                lp_paint(row.change, on_sel and C.dim or C.disabled)
            end
            Client.method(row.bg, on_sel and "Show" or "Hide")
            set_bg_color(row.bg, unpack(chosen and C.sel or C.mine))
            if row.hover then
                set_bg_color(row.hover, Client.channels(C.white, on_sel and 0 or T.alpha.hover))
                Client.method(row.hover, on_sel and "Hide" or "Show")
            end
            Client.method(row.frame, "Show")
        end
    end
    update_scrollbar(page.well.scrollbar, scroll, visible, #list, 22, well_h - 24)

    local none = #model.awards == 0
    local unmatched = #list == 0 and not none
    Client.method(page.empty, none and "Show" or "Hide")
    Client.method(page.empty_sub, none and "Show" or "Hide")
    Client.method(page.no_match, unmatched and "Show" or "Hide")
    Client.method(page.clear_all.button, unmatched and "Show" or "Hide")
    if none then
        Client.method(page.empty, "SetText", "No loot yet this season.")
        Client.method(page.empty_sub, "SetText", "Awards show here when the loot master gives them.")
    end

    LP.render_drawer(page, api, view, award)

    local default = "Click a row to see who claimed."
    if model.awards_total > #model.awards then
        default = string.format("The newest %d awards. Ask in Discord for older ones: /loot history.", #model.awards)
    end
    Client.method(page.hint, "SetText", default)
    lp_paint(page.hint, C.muted)
end

function LP.render_drawer(page, api, view, award)
    if not award then
        Client.method(page.drawer, "Hide")
        return
    end
    local C = LP.C
    Client.method(page.drawer, "Show")
    local qr, qg, qb = quality_rgb(award.quality)
    set_icon_display(api, page.d_icon, award.item_id, award.item_name, award.quality)
    set_border_color(page.d_border, qr, qg, qb, 0.95)
    Client.method(page.d_title, "SetText", award.item_name)
    Client.safe_text_color(page.d_title, qr, qg, qb)
    local boss = award.boss or ""
    Client.method(page.d_sub, "SetText", boss)
    Client.method(page.d_raid, "ClearAllPoints")
    if boss ~= "" then
        Client.method(page.d_raid, "SetPoint", "LEFT", page.d_sub, "RIGHT", 8, 0)
    else
        Client.method(page.d_raid, "SetPoint", "TOPLEFT", page.d_sub, "TOPLEFT", 0, 0)
    end
    Client.method(page.d_raid, "SetText", award.raid or "")
    Client.method(page.d_date, "SetText", Client.format_day(api, award.at, true) or "")
    local detail = Ledger.drawer(award)
    local facts = detail.facts
    Client.method(page.d_summary, "SetText", detail.summary or "")
    page.d_tip = facts and facts.tip
    for _, set in ipairs({
        {page.d_list_facts, facts and facts.list}, {page.d_group_facts, facts and facts.group}, {page.d_claims_facts, facts},
    }) do
        for _, widget in ipairs(set[1]) do Client.method(widget, set[2] and "Show" or "Hide") end
    end
    if facts then
        Client.method(page.d_claims, "SetText", facts.claims)
        if facts.list then
            Client.method(page.d_list, "SetText", facts.list.text)
            lp_paint(page.d_list, C[facts.list.tone] or C.body)
        end
        if facts.group then Client.method(page.d_group, "SetText", facts.group) end
    end
    Client.method(page.d_link, award.item_name and "Show" or "Hide")
    local total = #detail.rows
    view.drawer_scroll = lp_clamp(view.drawer_scroll, LP.DRAWER_ROWS, total)
    for index, entry in ipairs(page.drawer_rows) do
        local row = detail.rows[view.drawer_scroll + index]
        if not row then
            Client.method(entry.frame, "Hide")
        else
            Client.method(entry.name, "SetText", UI.player_name(row.name))
            lp_paint_class(api, entry.name, row.class)
            Client.method(entry.claim, "SetText", row.claim)
            local claim_tone = (row.winner and (not row.claim_tone or row.claim_tone == "muted" or row.claim_tone == "mut" or row.claim_tone == "disabled"))
                and C.dim or (C[row.claim_tone] or C.muted)
            lp_paint(entry.claim, claim_tone)
            Client.method(entry.credit, "SetText", row.credit)
            Client.method(entry.turn, "SetText", row.turn)
            Client.method(entry.result, "SetText", row.result.text)
            entry.tip = row.result.text ~= "" and {{text = row.name or "", tone = "title"}, {text = row.result.text, tone = "body"}} or nil
            local res_tone = (row.winner and (row.result.tone == "muted" or row.result.tone == "mut" or row.result.tone == "disabled"))
                and C.dim or (C[row.result.tone] or C.body)
            lp_paint(entry.result, res_tone)
            Client.method(entry.bar, row.winner and "Show" or "Hide")
            Client.method(entry.frame, "Show")
        end
    end
    update_scrollbar(page.d_scrollbar, view.drawer_scroll, LP.DRAWER_ROWS, total, 66, LP.DRAWER_ROWS * 16)
end

function UI.create_cooldown_picker(api, raid_tools, is_visible, toggle)
    if not api.UIParent then return nil, "ui_parent_unavailable" end
    local frame = Client.create_frame(api, "Frame", nil, api.UIParent)
    if not frame then return nil, "ui_frame_unavailable" end
    Client.method(frame, "SetSize", 430, 350)
    Client.method(frame, "SetPoint", "CENTER", api.UIParent, "CENTER", 0, 0)
    Client.method(frame, "SetFrameStrata", "DIALOG")
    Client.method(frame, "SetFrameLevel", 100)
    Client.method(frame, "SetClampedToScreen", true)
    Client.method(frame, "EnableMouse", true)
    local bg = Client.safe_color_texture(frame, "BACKGROUND", Client.channels(C.base, 0.98))
    if bg then Client.method(bg, "SetAllPoints", frame) end
    add_border(frame, unpack(C.brand))
    local title = make_font(api, frame, "GameFontNormal", "LEFT")
    Client.method(title, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 16, -14)
    Client.method(title, "SetText", "Raid cooldowns")
    local note = make_font(api, frame, "GameFontHighlightSmall", "LEFT")
    Client.method(note, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 16, -38)
    Client.method(note, "SetText", "Choose which cooldowns appear on your screen.")
    local close = make_close_button(api, frame, UI.PAGE.ACTION_H, function() Client.method(frame, "Hide") end, "Close")
    Client.method(close.button, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -8, -8)

    local checks = {}
    local y = {64, 64}
    for gi, group in ipairs(raid_tools.CD_GROUPS) do
        local col = gi <= 2 and 1 or 2
        local x = col == 1 and 16 or 220
        local heading = make_font(api, frame, "GameFontNormalSmall", "LEFT")
        Client.method(heading, "SetPoint", "TOPLEFT", frame, "TOPLEFT", x, -y[col])
        Client.method(heading, "SetText", group.label)
        Client.safe_text_color(heading, UI.ACCENT[1], UI.ACCENT[2], UI.ACCENT[3])
        y[col] = y[col] + 18
        for _, ability in ipairs(raid_tools.ABILITIES) do
            if ability.group == group.key then
                local check = make_check(api, frame, ability.name, function()
                    toggle(ability)
                    frame:refresh()
                end, 22)
                Client.method(check.button, "SetSize", 194, 22)
                Client.method(check.button, "SetPoint", "TOPLEFT", frame, "TOPLEFT", x, -y[col])
                checks[#checks + 1] = {ability = ability, check = check}
                y[col] = y[col] + 22
            end
        end
        y[col] = y[col] + 8
    end
    function frame:refresh()
        for _, item in ipairs(checks) do set_check(item.check, is_visible(item.ability)) end
    end
    Client.method(frame, "Hide")
    return frame
end

local function create_trade_picker(api, frame, on_action, get_view)
    local visible = 6
    local trade = {rows = {}, scroll = 0}
    trade.frame = Client.create_frame(api, "Frame", nil, frame)
    Client.method(trade.frame, "SetSize", 300, 124)
    Client.method(trade.frame, "SetPoint", "CENTER", frame, "CENTER", 0, 0)
    Client.method(trade.frame, "SetFrameStrata", "TOOLTIP")
    Client.method(trade.frame, "SetFrameLevel", 500)
    trade.frame.qmOverlay = true
    Client.method(trade.frame, "SetClampedToScreen", true)
    Client.method(trade.frame, "EnableMouse", true)
    Client.method(trade.frame, "EnableMouseWheel", true)
    local trade_bg = Client.safe_color_texture(trade.frame, "BACKGROUND", unpack(C.dark))
    Client.method(trade_bg, "SetAllPoints", trade.frame)
    add_border(trade.frame, unpack(C.line))
    trade.title = make_font(api, trade.frame, "GameFontNormalSmall", "LEFT")
    Client.method(trade.title, "SetPoint", "TOPLEFT", trade.frame, "TOPLEFT", 10, -10)
    Client.method(trade.title, "SetWidth", 280)
    trade.trigger = make_dropdown_trigger(api, trade.frame, 10, 32, 280, 24, "Choose player", function()
        trade.expanded, trade.review = not trade.expanded, false
        trade:refresh()
    end)
    for i = 1, visible do
        trade.rows[i] = make_menu_option(api, trade.frame, 250, 22, 10, 60 + (i - 1) * 22, "", "GameFontHighlightSmall", function()
            if not trade.rows[i].accept() then return end
            local name = trade.names[i + trade.scroll]
            if name then
                trade.selected, trade.expanded, trade.review = name, false, false
                trade:refresh()
            end
        end)
        local row = trade.rows[i]
        row.accept = UI.kit.confirm_press(row.button, function()
            return trade.expanded and trade.names[i + trade.scroll], trade.slot
        end)
        Client.method(row.button, "SetScript", "OnEnter", function(owner)
            local name = trade.names[i + trade.scroll]
            if name and UI.player_name(name) ~= name then Client.strategy_tooltip(api, owner, name) end
        end)
        Client.method(row.button, "HookScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    end
    trade.confirm = make_button(api, trade.frame, 130, 24, "Review trade", "GameFontNormalSmall", function()
        if not trade.accept() then return end
        if not trade.selected then return end
        if not trade.review then
            trade.review, trade.expanded = true, false
            trade:refresh()
            return
        end
        local slot, name = trade.slot, trade.selected
        Client.method(trade.frame, "Hide")
        if slot and name then on_action("record_unclaimed_trade", slot, name) end
    end)
    trade.accept = UI.kit.confirm_press(trade.confirm.button, function() return trade.selected, tostring(trade.slot) .. tostring(trade.review) end)
    Client.method(trade.confirm.button, "SetPoint", "BOTTOMRIGHT", trade.frame, "BOTTOMRIGHT", -10, 10)
    trade.cancel = make_button(api, trade.frame, 130, 24, "Cancel", "GameFontNormalSmall", function() Client.method(trade.frame, "Hide") end)
    Client.method(trade.cancel.button, "SetPoint", "BOTTOMLEFT", trade.frame, "BOTTOMLEFT", 10, 10)
    trade.prompt = make_font(api, trade.frame, "GameFontHighlightSmall", "LEFT")
    Client.method(trade.prompt, "SetPoint", "BOTTOMLEFT", trade.frame, "BOTTOMLEFT", 10, 40)
    Client.method(trade.prompt, "SetWidth", 280)
    trade.scrollbar = make_scrollbar(api, trade.frame, 60, visible * 22 - 2)
    local function trade_scroll(delta)
        trade.scroll = math.max(0, math.min(math.max(0, #trade.names - visible), trade.scroll + delta))
        trade:refresh()
    end
    trade.up = make_button(api, trade.frame, 22, 20, "^", "GameFontHighlightSmall", function() trade_scroll(-1) end)
    trade.down = make_button(api, trade.frame, 22, 20, "v", "GameFontHighlightSmall", function() trade_scroll(1) end)
    Client.method(trade.up.button, "SetPoint", "TOPRIGHT", trade.frame, "TOPRIGHT", -12, -60)
    Client.method(trade.down.button, "SetPoint", "TOPRIGHT", trade.frame, "TOPRIGHT", -12, -60 - (visible - 1) * 22)
    function trade:refresh()
        local count = self.expanded and #self.names or 0
        Client.method(self.frame, "SetHeight", 124 + math.min(visible, count) * 22)
        Client.method(self.trigger.label, "SetText", UI.player_name(self.selected) or "Choose player")
        lp_paint_class(api, self.trigger.label, self.classes[self.selected])
        Client.method(self.prompt, "SetText", self.review and ("Trade completed with " .. self.selected .. "?") or "")
        Client.method(self.confirm.label, "SetText", self.review and "Confirm trade" or "Review trade")
        Client.method(self.confirm.button, self.selected and "Enable" or "Disable")
        for i, row in ipairs(self.rows) do
            local name = self.expanded and self.names[i + self.scroll]
            Client.method(row.button, name and "Show" or "Hide")
            if name then
                Client.method(row.label, "SetText", UI.player_name(name))
                style_choice_button(row, "row", name == self.selected)
                set_bg_color(row.bg, unpack(name == self.selected and C.sel or C.dark))
                lp_paint_class(api, row.label, self.classes[name])
            end
        end
        Client.method(self.up.button, count > visible and "Show" or "Hide")
        Client.method(self.down.button, count > visible and "Show" or "Hide")
        update_scrollbar(self.scrollbar, self.scroll, visible, count)
    end
    function trade:update(state, names, selected)
        local valid = not self.selected
        for _, name in ipairs(names or {}) do if name == self.selected then valid = true end end
        if not valid or not names or #names == 0 or (self.batch_count > 0 and selected ~= self.slot)
            or self.batch ~= state.active_batch or self.batch_count ~= #(state.active_batch or {}) then
            Client.method(self.frame, "Hide")
            return
        end
        self.names = names
        self.scroll = math.min(self.scroll, math.max(0, #names - visible))
        self:refresh()
    end
    function trade:open(slot, recipients)
        local view = get_view()
        local state = view and view.last_state
        local names = recipients or state and Store.trade_recipients(state, slot, view.last_extra and view.last_extra.now) or {}
        if #names == 0 then return end
        self.slot, self.names, self.selected, self.scroll = slot, names, nil, 0
        self.expanded, self.review, self.classes = false, false, {}
        for _, m in ipairs(state.raid_members or {}) do self.classes[m.name] = m.class end
        self.batch = state.active_batch
        self.batch_count = #(state.active_batch or {})
        local rec = state.night_by_slot[slot]
        Client.method(self.title, "SetText", (rec.name or "") .. "  #" .. tostring(rec.order or "?"))
        self:refresh()
        Client.method(self.frame, "Show")
    end
    Client.method(trade.frame, "SetScript", "OnMouseWheel", function(_, delta)
        if trade.expanded and delta ~= 0 then trade_scroll(delta > 0 and -1 or 1) end
    end)
    Client.method(trade.frame, "SetScript", "OnHide", function() trade.slot, trade.selected, trade.names, trade.scroll = nil, nil, {}, 0 end)
    UI.kit.dismissible(api, trade.frame, function()
        if trade.expanded then
            trade.expanded = false
            trade:refresh()
        elseif trade.review then
            trade.review = false
            trade:refresh()
        else
            Client.method(trade.frame, "Hide")
        end
    end, true)
    Client.method(frame, "HookScript", "OnHide", function() Client.method(trade.frame, "Hide") end)
    Client.method(trade.frame, "Hide")
    return trade
end

local function distribution(api, parent, width, on_action, trade)
    local panel = Client.create_frame(api, "Frame", nil, parent)
    Client.method(panel, "SetPoint", "TOPLEFT", parent, "TOPLEFT", 1, -1)
    Client.method(panel, "SetWidth", width)
    make_well(panel)
    local hero = UI.make_hero_figure(api, panel, "items open")
    Client.method(hero.frame, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 8, -8)
    local title = make_font(api, panel, "GameFontNormal", "LEFT")
    Client.method(title, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 8, -40)
    Client.method(title, "SetWidth", 160)
    Client.method(title, "SetWordWrap", false)
    Client.safe_text_color(title, unpack(C.ink))
    local finished = make_font(api, panel, "GameFontHighlightSmall", "RIGHT")
    Client.method(finished, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", -8, -12)
    lp_paint(finished, C.ok)
    -- The name of the boss stands over the items, so the other columns alone have a heading.
    for _, col in ipairs({{"Recipient", 172}, {"Claim", 256}, {"Standing", 312}}) do
        local label = make_font(api, panel, "GameFontHighlightSmall", "LEFT")
        Client.method(label, "SetPoint", "TOPLEFT", panel, "TOPLEFT", col[2], -42)
        Client.method(label, "SetText", col[1])
        lp_paint(label, C.mut)
    end
    local ROW_TOP, ROW_H, ROW_PITCH = 62, 48, 49
    local rows = {}
    local function create_row(index)
        local row = add_hover(make_button(api, panel, width - 16, ROW_H, "", nil, function()
            on_action("select_item", rows[index].slot_key)
        end))
        Client.method(row.button, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 8, -ROW_TOP - (index - 1) * ROW_PITCH)
        Client.method(row.label, "ClearAllPoints")
        Client.method(row.label, "SetPoint", "LEFT", row.button, "LEFT", 46, UI.label_drop(row.label))
        Client.method(row.label, "SetWidth", 118)
        Client.method(row.label, "SetJustifyH", "LEFT")
        Client.method(row.label, "SetWordWrap", false)
        -- 36x36 item icon: 1px stroke outer + 1px quality inner frame.
        local box = Client.create_frame(api, "Frame", nil, row.button)
        Client.method(box, "SetSize", T.icon.item, T.icon.item)
        Client.method(box, "SetPoint", "LEFT", row.button, "LEFT", 2, 0)
        add_border(box, unpack(C.stroke))
        local inner_box = Client.create_frame(api, "Frame", nil, box)
        Client.method(inner_box, "SetPoint", "TOPLEFT", box, "TOPLEFT", 1, -1)
        Client.method(inner_box, "SetPoint", "BOTTOMRIGHT", box, "BOTTOMRIGHT", -1, 1)
        row.icon = Client.safe_icon_texture(inner_box, "ARTWORK")
        if row.icon then
            Client.method(row.icon, "SetPoint", "TOPLEFT", inner_box, "TOPLEFT", 1, -1)
            Client.method(row.icon, "SetPoint", "BOTTOMRIGHT", inner_box, "BOTTOMRIGHT", -1, 1)
        end
        row.icon_border = add_border(inner_box, unpack(C.epic))
        row.subtitle = LP.cell(api, row.button, nil, 164, 80)
        row.claim = LP.cell(api, row.button, nil, 248, 52)
        row.standing = LP.cell(api, row.button, nil, 304, 120)
        row.delivery = LP.cell(api, row.button, nil, width - 144, 124)
        row.action = add_hover(make_button(api, row.button, 92, 24, "", nil, function()
            local item = row.pressed or row.item
            row.pressed = nil
            if not item or item ~= row.item or not item.action.enabled then return end
            if item.action.kind == "trade" then
                if not item.selected then on_action("select_item", item.slot_key) end
                trade:open(item.slot_key, item.action.names)
            else
                on_action("give_item", item.slot_key, item)
            end
        end))
        Client.method(row.action.button, "SetPoint", "RIGHT", row.button, "RIGHT", -8, 0)
        Client.method(row.action.button, "SetScript", "OnMouseDown", function() row.pressed = row.item end)
        Client.method(row.action.button, "SetScript", "OnLeave", function() row.pressed = nil end)
        Client.method(row.button, "SetScript", "OnEnter", function(owner)
            if row.item then Client.show_item_tooltip(api, owner, row.item.item_id) end
        end)
        Client.method(row.button, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
        rows[index] = row
        return row
    end
    local function render(model, state, ledger)
        local complete, open_count = true, 0
        for i, item in ipairs(model.items) do
            local row = rows[i] or create_row(i)
            local rec, action = item.record, item.action
            row.slot_key, row.item, item.index = item.slot_key, item, i
            local done = action.label == "Given" or rec.reported_to ~= nil
            if not done then complete = false; open_count = open_count + 1 end
            Client.method(row.button, "Show")
            style_choice_button(row, "row", item.selected)
            set_icon_display(api, row.icon, rec.item_id, rec.name, rec.quality, rec.icon or Client.get_item_icon(api, rec.item_id, rec.name))
            local qr, qg, qb = quality_rgb(rec.quality)
            Client.method(row.label, "SetText", rec.name or "Loading item")
            Client.apply_font(row.label, T.type.section)
            Client.safe_text_color(row.label, qr, qg, qb, 1)
            set_border_color(row.icon_border, qr, qg, qb, 1)
            local name = UI.player_name(item.winner)
            if rec.status == "wrong_recipient" then name = "Given to " .. (UI.player_name(rec.actual_recipient) or "someone else")
            elseif rec.status == "error" then name = "No winner picked" end
            Client.method(row.subtitle, "SetText", name or (rec.status == "waiting" and "Waiting" or "Unclaimed"))
            if item.winner then lp_paint_class(api, row.subtitle, UI.winner_class(state, ledger, item.winner))
            else lp_paint(row.subtitle, C.mut) end
            local claim = UI.claim_label(rec)
            local standing = ""
            for _, c in ipairs(rec.ui_claimants or {}) do
                if c.is_winner then standing = c.credit_text or ""; break end
            end
            if claim:find("Queue tie", 1, true) then standing = standing .. "  Queue tie" end
            Client.method(row.claim, "SetText", claim:match("^%S+") or "")
            Client.method(row.standing, "SetText", standing)
            local drop = Client.icon_drop(row.frame, 2)
            Client.method(row.delivery, "SetText", done and string.format([[|TInterface\AddOns\TigerQuartermaster\Media\ready:14:14:0:%d|t Given]], drop) or "")
            lp_paint(row.delivery, C.ok)
            local btn = row.action
            Client.method(btn.button, action.label and not done and "Show" or "Hide")
            Client.method(btn.button, action.enabled and "Enable" or "Disable")
            Client.method(btn.label, "SetText", action.label or "")
            local primary = action.enabled and action.kind == "give"
            if primary then UI.set_primary(btn) else
                style_choice_button(btn, "main", false)
                if not action.enabled then lp_paint(btn.label, C.mut) end
            end
        end
        for i = #model.items + 1, #rows do Client.method(rows[i].button, "Hide") end
        Client.method(hero.value, "SetText", tostring(open_count))
        Client.method(hero.label, "SetText", open_count == 1 and "item open" or "items open")
        Client.method(title, "SetText", (model.boss or "") ~= "" and model.boss or "Items")
        Client.method(finished, "SetText", complete and "Completed awards" or "")
        local height = ROW_TOP + #model.items * ROW_PITCH + 8
        Client.method(panel, "SetHeight", height)
        return height
    end
    return panel, rows, render
end

function UI.create_main(api, ui_prefs, on_action)
    if not api.UIParent then return nil, "ui_parent_unavailable" end
    local frame = Client.create_frame(api, "Frame", UI.MAIN_FRAME_NAME, api.UIParent)
    if not frame then return nil, "ui_frame_unavailable" end
    UI._main_frame = frame

    local ok, built = Client.xcall(function()
        local w = UI.WIDTH
        local sidebar_w = UI.SIDEBAR_W
        local content_x = sidebar_w + 16
        local pad = content_x
        local inner_w = w - sidebar_w - 32
        Client.method(frame, "SetSize", w, UI.BASE_HEIGHT)
        Client.method(frame, "SetFrameStrata", "DIALOG")
        Client.method(frame, "EnableMouse", true)
        Client.method(frame, "SetMovable", true)
        Client.method(frame, "SetClampedToScreen", true)
        Client.method(frame, "RegisterForDrag", "LeftButton")

        local pt = (ui_prefs and ui_prefs.point) or "CENTER"
        local px = (ui_prefs and ui_prefs.x) or 0
        local py = (ui_prefs and ui_prefs.y) or 0
        Client.method(frame, "SetPoint", pt, api.UIParent, pt, px, py)

        Client.method(frame, "SetScript", "OnDragStart", function(self)
            Client.method(self, "StartMoving")
        end)
        Client.method(frame, "SetScript", "OnDragStop", function(self)
            Client.method(self, "StopMovingOrSizing")
            local p, _, _, x, y = Client.method(self, "GetPoint")
            if p and x and y and on_action then
                on_action("save_pos", p, Client.snap_pixel(self, x), Client.snap_pixel(self, y))
            end
        end)

        -- Carved Stone E0 window surface with 3% stone grain on base ground.
        UI.make_surface(frame, {grain = true})

        local crest_badge = Client.create_frame(api, "Frame", nil, frame)
        Client.method(crest_badge, "SetPoint", "TOPLEFT", frame, "TOPLEFT", UI.RAIL_PAD, -8)
        Client.method(crest_badge, "SetSize", T.icon.crest, T.icon.crest)
        local has_crest = add_crest(crest_badge, T.icon.crest, "CENTER", "CENTER", 0, 0)
        if not has_crest then Client.method(crest_badge, "Hide") end

        local title = make_font(api, frame, "GameFontNormalLarge", "LEFT")
        Client.method(title, "SetPoint", "LEFT", frame, "TOPLEFT", has_crest and (UI.RAIL_PAD + T.icon.crest + 8) or UI.RAIL_PAD, -20)
        Client.apply_font(title, T.type.section)
        Client.method(title, "SetWordWrap", false)
        Client.method(title, "SetText", "Quartermaster")
        lp_paint(title, C.ink)

        local header_section = make_font(api, frame, "GameFontNormalLarge", "LEFT")
        Client.method(header_section, "SetPoint", "LEFT", frame, "TOPLEFT", content_x, -20)
        Client.apply_font(header_section, T.type.section)
        Client.method(header_section, "SetWidth", 220)
        Client.method(header_section, "SetText", "Drops")
        Client.safe_text_color(header_section, unpack(C.ink))
        -- The carved rule of the website closes the title of every page.
        local title_cut = UI.make_cut(frame, C.bevel)
        Client.method(title_cut, "SetPoint", "TOPLEFT", frame, "TOPLEFT", content_x, -38)
        Client.method(title_cut, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -16, -38)

        local close_btn = make_close_button(api, frame, 24, function() on_action("close") end, "Close")
        Client.method(close_btn.button, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -12, -UI.PAGE.HEAD_ACTION_Y)
        -- The buttons of the header stay above each page.
        local header_level = (Client.method(frame, "GetFrameLevel") or 1) + 12
        Client.method(close_btn.button, "SetFrameLevel", header_level)

        local saved_scale = ui_prefs and type(ui_prefs.scale) == "number" and ui_prefs.scale or nil
        local scale_listener, hub_slider_sync
        local function fit_scale()
            local height = Client.method(api.UIParent, "GetHeight") or 720
            local width = Client.method(api.UIParent, "GetWidth") or 1080
            return math.max(0.05, math.floor(math.min(0.96 * height / UI.BASE_HEIGHT, 0.96 * width / UI.WIDTH) * 20) / 20)
        end
        local function minimum_scale()
            return 0.80
        end
        local function apply_scale(save_position)
            local cap = math.min(1.4, fit_scale())
            local floor = minimum_scale()
            local previous = Client.method(frame, "GetScale") or 1
            local scale = math.min(cap, math.max(floor, saved_scale or 1))
            local right, top = Client.method(frame, "GetRight"), Client.method(frame, "GetTop")
            local parent_right, parent_top = Client.method(api.UIParent, "GetRight"), Client.method(api.UIParent, "GetTop")
            Client.method(frame, "SetScale", scale)
            UI.refresh_borders()
            if save_position and type(right) == "number" and type(top) == "number" and type(parent_right) == "number" and type(parent_top) == "number" then
                local x, y = (right * previous - parent_right) / scale, (top * previous - parent_top) / scale
                Client.method(frame, "ClearAllPoints")
                Client.method(frame, "SetPoint", "TOPRIGHT", api.UIParent, "TOPRIGHT", x, y)
                if on_action then on_action("save_pos", "TOPRIGHT", math.floor(x + 0.5), math.floor(y + 0.5)) end
            end
            if hub_slider_sync then hub_slider_sync() end
            if scale_listener and not Client.reload_blocked(api) then scale_listener() end
        end
        local hub_scale_api = {
            state = function()
                local cap = math.min(1.4, fit_scale())
                local floor = minimum_scale()
                local current = Client.method(frame, "GetScale") or 1
                return math.floor(current * 100 + 0.5), saved_scale == nil, math.floor(floor * 100 + 0.5), math.floor(cap * 100 + 0.5)
            end,
            set = function(percent)
                if percent == nil then
                    saved_scale = nil
                    if on_action then on_action("save_scale", nil) end
                    apply_scale(true)
                    return
                end
                local cap = math.min(1.4, fit_scale())
                local floor = minimum_scale()
                if floor > cap then return end
                saved_scale = math.min(cap, math.max(floor, math.floor((percent / 100) * 20 + 0.5) / 20))
                if on_action then on_action("save_scale", saved_scale) end
                apply_scale(true)
            end,
            bind = function(fn) hub_slider_sync = fn end,
        }
        Client.method(frame, "RegisterEvent", "UI_SCALE_CHANGED")
        Client.method(frame, "RegisterEvent", "DISPLAY_SIZE_CHANGED")
        Client.method(frame, "SetScript", "OnEvent", function() apply_scale() end)
        apply_scale()

        local header_cfg_btn = make_button(api, frame, 24, 24, "", "GameFontNormalSmall", function()
            on_action("open_section_settings")
        end)
        style_choice_button(header_cfg_btn, "action", false)
        header_cfg_btn.button.qmDestination = "Page settings"
        local cfg_icon = make_icon(header_cfg_btn.button, "settings", 14)
        header_cfg_btn.icon = cfg_icon
        Client.method(header_cfg_btn.button, "SetScript", "OnEnter", function(self)
            Client.method(cfg_icon, "SetVertexColor", unpack(C.ink))
            Client.strategy_tooltip(api, self, "Page settings")
        end)
        Client.method(header_cfg_btn.button, "SetScript", "OnLeave", function()
            Client.method(cfg_icon, "SetVertexColor", unpack(C.mut))
            Client.hide_item_tooltip(api)
        end)
        Client.method(header_cfg_btn.button, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -42, -UI.PAGE.HEAD_ACTION_Y)
        Client.method(header_cfg_btn.button, "SetFrameLevel", header_level)
        Client.method(header_cfg_btn.button, "Hide")

        -- Sidebar rail with crisp right bevel divider and 6% true-proportion crest256 watermark.
        local rail = Client.safe_color_texture(frame, "BORDER", unpack(C.rail))
        if rail then
            Client.method(rail, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 1, -1)
            Client.method(rail, "SetPoint", "BOTTOMLEFT", frame, "BOTTOMLEFT", 1, 1)
            Client.method(rail, "SetWidth", sidebar_w - 1)
        end
        local rail_div = UI.make_line(frame, "v", 1, C.bevel, "ARTWORK")
        if rail_div then
            Client.method(rail_div, "SetPoint", "TOPLEFT", frame, "TOPLEFT", sidebar_w, -1)
            Client.method(rail_div, "SetPoint", "BOTTOMLEFT", frame, "BOTTOMLEFT", sidebar_w, 1)
        end
        local claw = Client.safe_icon_texture(frame, "ARTWORK")
        if claw then
            Client.method(claw, "SetTexture", UI.MEDIA .. "crest256")
            Client.method(claw, "SetSize", 120, 120)
            Client.method(claw, "SetPoint", "BOTTOMLEFT", frame, "BOTTOMLEFT", UI.RAIL_PAD, UI.RAIL_PAD)
            Client.method(claw, "SetAlpha", 0.06)
        end

        local function style_sidebar_button(btn, active, disabled)
            local act, dis = active == true, disabled == true
            if btn._sb_styled and btn._sb_act == act and btn._sb_dis == dis and not btn._sb_hovered then return end
            btn._sb_styled, btn._sb_act, btn._sb_dis, btn._sb_hovered = true, act, dis, false
            btn.sidebar_active, btn.sidebar_disabled = active, disabled
            local on = act and not dis
            if on then
                set_border_color(btn.border, unpack(C.brand))
            else
                set_border_color(btn.border, Client.channels(C.black, 0))
            end
            set_border_color(btn.glow, Client.channels(C.black, 0))
            Client.method(btn.sel_bg, on and "Show" or "Hide")
            if btn.hover_bg then Client.method(btn.hover_bg, "Hide") end
            Client.apply_font(btn.label, btn.size.type, on, true)
            local icon_tone = on and C.brand or C.mut
            local label_tone = on and C.ink or C.mut
            Client.safe_text_color(btn.label, unpack(label_tone))
            if btn.icon then Client.method(btn.icon, "SetVertexColor", unpack(icon_tone)) end
            if btn.badge_text and btn.badge_tone == C.mut then
                Client.safe_text_color(btn.badge_text, unpack(on and C.ink or C.mut))
            end
            Client.method(btn.button, "SetAlpha", dis and 0.5 or 1)
        end

        local function sidebar_hover(btn)
            Client.method(btn.button, "SetScript", "OnEnter", function()
                if btn.sidebar_active then
                    Client.strategy_tooltip(api, btn.button, btn.button.qmDestination)
                    return
                end
                if not btn.sidebar_disabled then
                    btn._sb_hovered = true
                    if btn.hover_bg then Client.method(btn.hover_bg, "Show") end
                    Client.safe_text_color(btn.label, unpack(C.ink))
                    if btn.icon then Client.method(btn.icon, "SetVertexColor", unpack(C.ink)) end
                    if btn.badge_text and btn.badge_tone == C.mut then
                        Client.safe_text_color(btn.badge_text, unpack(C.ink))
                    end
                end
            end)
            Client.method(btn.button, "SetScript", "OnLeave", function()
                if btn.sidebar_active then Client.hide_item_tooltip(api) end
                style_sidebar_button(btn, btn.sidebar_active, btn.sidebar_disabled)
            end)
        end

        local rail_btn_w = sidebar_w - UI.RAIL_PAD * 2
        local rail_label_x = UI.RAIL_ICON_INSET + T.icon.inline + UI.RAIL_ICON_GAP
        local function sidebar_button(label, action, icon_name, size, width)
            size, width = size or UI.RAIL_NAV, width or rail_btn_w
            local label_x = size.inset + size.icon + size.gap
            local click = type(action) == "function" and action or function() on_action(action) end
            local btn = make_button(api, frame, width, size.h, label, "GameFontNormalSmall", click)
            btn.size = size
            btn.icon = make_icon(btn.button, icon_name, size.icon)
            if btn.icon then
                Client.method(btn.icon, "ClearAllPoints")
                Client.method(btn.icon, "SetPoint", "LEFT", btn.button, "LEFT", size.inset, 0)
            end
            Client.method(btn.label, "ClearAllPoints")
            Client.method(btn.label, "SetPoint", "LEFT", btn.button, "LEFT", label_x, UI.label_drop(btn.label))
            Client.method(btn.label, "SetWidth", width - label_x - size.pad)
            Client.method(btn.label, "SetJustifyH", "LEFT")
            Client.method(btn.label, "SetWordWrap", false)
            Client.apply_font(btn.label, size.type)
            btn.button.qmDestination = label
            Client.method(btn.bg, "Hide")
            -- Selected state: sel fill + four-sided brand frame + brand icon (no left-only bar).
            btn.sel_bg = Client.safe_color_texture(btn.button, "BACKGROUND", unpack(C.sel))
            if btn.sel_bg then
                Client.method(btn.sel_bg, "SetAllPoints", btn.button)
                Client.method(btn.sel_bg, "Hide")
            end
            -- Hover state: lift fill on BACKGROUND layer so OVERLAY text and icon stay unobstructed.
            btn.hover_bg = Client.safe_color_texture(btn.button, "BACKGROUND", unpack(C.lift))
            if btn.hover_bg then
                Client.method(btn.hover_bg, "SetAllPoints", btn.button)
                Client.method(btn.hover_bg, "Hide")
            end
            set_bg_color(btn.hover, Client.channels(C.white, 0))
            sidebar_hover(btn)
            return btn
        end
        local function sidebar_tooltip(btn, label, detail)
            Client.method(btn.button, "HookScript", "OnEnter", function(self)
                local tip = api.GameTooltip
                if type(tip) == "table" and type(tip.SetOwner) == "function" then
                    Client.method(tip, "SetOwner", self, "ANCHOR_TOP")
                    Client.method(tip, "ClearLines")
                    Client.method(tip, "AddLine", label, Client.channels(C.ink))
                    Client.method(tip, "AddLine", detail, Client.channels(C.mut))
                    Client.method(tip, "Show")
                end
            end)
            Client.method(btn.button, "HookScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
        end

        -- The memory and time readout stands at the foot of the Settings page.
        -- Keep the 15-second memory interval across quick window changes.
        local perf_box = Client.create_frame(api, "Frame", nil, frame)
        if perf_box then
            Client.method(perf_box, "SetPoint", "BOTTOMRIGHT", frame, "BOTTOMRIGHT", -16, 8)
            Client.method(perf_box, "SetSize", 180, 14)
            Client.method(perf_box, "SetFrameLevel", (Client.method(frame, "GetFrameLevel") or 1) + 3)
            Client.method(perf_box, "EnableMouse", false)
            local perf_ram = make_font(api, perf_box, "GameFontHighlightSmall", "RIGHT")
            Client.method(perf_ram, "SetPoint", "TOPLEFT", perf_box, "TOPLEFT", 0, 0)
            Client.method(perf_ram, "SetWidth", 100)
            Client.method(perf_ram, "SetWordWrap", false)
            Client.safe_text_color(perf_ram, unpack(C.mut))
            local perf_cpu = make_font(api, perf_box, "GameFontHighlightSmall", "RIGHT")
            Client.method(perf_cpu, "SetPoint", "TOPRIGHT", perf_box, "TOPRIGHT", 0, 0)
            Client.method(perf_cpu, "SetWidth", 72)
            Client.method(perf_cpu, "SetWordWrap", false)
            Client.safe_text_color(perf_cpu, unpack(C.mut))
            local perf_wait, mem_wait = 0, 15
            local last_ram, last_cpu, last_scan
            local function refresh_perf(update_mem)
                if Client.in_combat(api) then return false end
                local ram_line, cpu_line = UI.addon_perf_lines(api, update_mem)
                if not ram_line and not cpu_line then
                    Client.method(perf_box, "Hide")
                    return true
                end
                local ram_text, cpu_text = ram_line or "", cpu_line or ""
                if ram_text ~= last_ram then
                    last_ram = ram_text
                    Client.method(perf_ram, "SetText", ram_text)
                end
                if cpu_text ~= last_cpu then
                    last_cpu = cpu_text
                    Client.method(perf_cpu, "SetText", cpu_text)
                end
                return true
            end
            Client.method(perf_box, "SetScript", "OnShow", function()
                perf_wait = 0
                local now = Client.monotonic(api)
                if mem_wait >= 15 or (now and last_scan and now - last_scan >= 15) then
                    mem_wait = 15
                    if refresh_perf(true) then mem_wait, last_scan = 0, now end
                end
            end)
            Client.method(perf_box, "SetScript", "OnUpdate", function(_, elapsed)
                local dt = type(elapsed) == "number" and elapsed or 0
                perf_wait = perf_wait + dt
                mem_wait = mem_wait + dt
                if perf_wait < 2 then return end
                perf_wait = 0
                local do_mem = mem_wait >= 15
                if refresh_perf(do_mem) and do_mem then
                    mem_wait, last_scan = 0, Client.monotonic(api)
                end
            end)
            refresh_perf(false)
        end

        -- Section headers align on the exact same horizontal inset as nav item icons.
        local function group_label(text)
            local fs = make_font(api, frame, "GameFontNormal", "LEFT")
            Client.apply_font(fs, T.type.section)
            Client.safe_text_color(fs, unpack(C.mut))
            Client.method(fs, "SetWordWrap", false)
            Client.method(fs, "SetText", text)
            return fs
        end
        local sidebar = {headers = {}}
        for _, sec in ipairs(UI.RAIL_SECTIONS) do
            local lbl = group_label(sec.label)
            sidebar.headers[sec.key] = lbl
            sidebar[sec.field] = lbl
        end
        local foot = UI.RAIL_FOOT
        local foot_w = {guide = foot.guide_w, settings = rail_btn_w - foot.guide_w - UI.RAIL_ITEM_GAP}
        for _, route in ipairs(UI.ROUTES) do
            local width = foot_w[route.page]
            sidebar[route.page] = sidebar_button(route.label, "open_" .. route.page, route.icon, width and foot, width)
        end
        Client.method(sidebar.guide.button, "SetPoint", "BOTTOMLEFT", frame, "BOTTOMLEFT", UI.RAIL_PAD, foot.y)
        Client.method(sidebar.settings.button, "SetPoint", "BOTTOMLEFT", frame, "BOTTOMLEFT",
            UI.RAIL_PAD + foot.guide_w + UI.RAIL_ITEM_GAP, foot.y)
        local foot_rule = UI.make_line(frame, "h", 1, C.rule, "ARTWORK")
        if foot_rule then
            Client.method(foot_rule, "SetPoint", "BOTTOMLEFT", frame, "BOTTOMLEFT", UI.RAIL_PAD, foot.rule_y)
            Client.method(foot_rule, "SetPoint", "BOTTOMRIGHT", frame, "BOTTOMLEFT", sidebar_w - UI.RAIL_PAD, foot.rule_y)
        end
        sidebar_tooltip(sidebar.guide, "Guide", "Loot rules, commands, and help")
        sidebar_tooltip(sidebar.settings, "Settings", "Preferences and advanced tools")
        -- A greyed-out entry says why, so a member does not think the addon is broken.
        for _, route in ipairs(UI.ROUTES) do
            if route.guild_row or route.live_only then
                local entry = sidebar[route.page]
                Client.method(entry.button, "SetMotionScriptsWhileDisabled", true)
                Client.method(entry.button, "HookScript", "OnEnter", function(self)
                    if Client.method(self, "IsEnabled") ~= false then return end
                    local tip = api.GameTooltip
                    if type(tip) ~= "table" or type(tip.SetOwner) ~= "function" then return end
                    pcall(tip.SetOwner, tip, self, "ANCHOR_RIGHT")
                    pcall(tip.ClearLines, tip)
                    pcall(tip.AddLine, tip, Client.method(entry.label, "GetText") or "", Client.channels(C.ink))
                    pcall(tip.AddLine, tip, "Exit demo or practice mode to use this feature.", Client.channels(C.mut, true))
                    pcall(tip.Show, tip)
                end)
                Client.method(entry.button, "HookScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
            end
        end
        local function make_rail_badge(btn, tone)
            local parent_btn = btn.button
            local chip = Client.create_frame(api, "Frame", nil, parent_btn)
            Client.method(chip, "SetSize", 14, 14)
            Client.method(chip, "SetPoint", "RIGHT", parent_btn, "RIGHT", -UI.RAIL_ICON_INSET, 0)
            local text = make_font(api, chip, "GameFontHighlightSmall", "RIGHT")
            Client.method(text, "SetPoint", "RIGHT", chip, "RIGHT", 0, UI.label_drop(text))
            Client.method(text, "SetWidth", 14)
            local rest_tone = tone or C.mut
            Client.safe_text_color(text, unpack(rest_tone))
            Client.method(chip, "Hide")
            btn.badge_text, btn.badge_tone = text, rest_tone
            return chip, text
        end
        local loot_badge, loot_badge_text = make_rail_badge(sidebar.loot, C.warn)
        local strategy_badge, strategy_badge_text = make_rail_badge(sidebar.strategy, C.warn)
        local order_badge, order_badge_text = make_rail_badge(sidebar.orders, C.mut)
        local passport_dot = Client.safe_color_texture(sidebar.passport.button, "OVERLAY", unpack(C.warn))
        if passport_dot then
            Client.method(passport_dot, "SetSize", 6, 6)
            Client.method(passport_dot, "SetPoint", "RIGHT", sidebar.passport.button, "RIGHT", -UI.RAIL_ICON_INSET, 0)
            Client.method(passport_dot, "Hide")
        end

        -- Unified header tab strip shared by native and folded tabs across hosts.
        local strip_frame = Client.create_frame(api, "Frame", nil, frame)
        Client.method(strip_frame, "SetPoint", "TOPLEFT", frame, "TOPLEFT", content_x, -UI.PAGE.HEAD_TAB_Y)
        Client.method(strip_frame, "SetSize", inner_w, 28)
        Client.method(strip_frame, "SetFrameLevel", (Client.method(frame, "GetFrameLevel") or 1) + 10)
        Client.method(strip_frame, "Hide")
        local strip_buttons = {}
        local strip = {frame = strip_frame, buttons = strip_buttons, right = 0}
        for i = 1, 6 do
            local idx = i
            local tb = UI.make_view_tab(api, strip_frame, "", function()
                local spec = strip_buttons[idx] and strip_buttons[idx]._spec
                if spec and spec.page then on_action("open_route", spec.page, spec.key) end
            end)
            Client.method(tb.button, "Hide")
            strip_buttons[i] = tb
        end
        function strip:hide()
            self.right = 0
            for i = 1, #self.buttons do
                self.buttons[i]._spec = nil
                Client.method(self.buttons[i].button, "Hide")
            end
            Client.method(self.frame, "Hide")
        end

        local function place_sidebar_button(btn, y)
            Client.method(btn.button, "ClearAllPoints")
            Client.method(btn.button, "SetPoint", "TOPLEFT", frame, "TOPLEFT", UI.RAIL_PAD, -y)
        end
        local sb_laid, sb_se, sb_ce, sb_re, sb_ge, sb_live, sb_off, sb_bottom
        local function layout_sidebar(strategy_enabled, checks_enabled, recap_enabled, groups_enabled, live, officer)
            local se, ce, re, ge = strategy_enabled == true, checks_enabled == true, recap_enabled == true, groups_enabled == true
            local lv, of = live == true, officer == true
            if sb_laid and sb_se == se and sb_ce == ce and sb_re == re and sb_ge == ge and sb_live == lv and sb_off == of then
                return sb_bottom
            end
            sb_laid, sb_se, sb_ce, sb_re, sb_ge, sb_live, sb_off = true, se, ce, re, ge, lv, of
            -- First visible section header lands at y = 44 (12u below crest bottom 32, 6u below title cut 38).
            local y = 34
            local function head(fs, shown)
                Client.method(fs, shown and "Show" or "Hide")
                if not shown then return end
                y = y + UI.RAIL_HEAD_TOP
                Client.method(fs, "ClearAllPoints")
                Client.method(fs, "SetPoint", "TOPLEFT", frame, "TOPLEFT", UI.RAIL_PAD + UI.RAIL_ICON_INSET, -y)
                y = y + UI.RAIL_HEAD_H + UI.RAIL_HEAD_BOT
            end
            local any_raid_module = se or ce or re or ge
            local function route_shown(route)
                if route.group == "Foot" then return false end
                if route.page == "overview" then return any_raid_module or UI.route_has_folded(route, lv, of) end
                if route.page == "strategy" then return se or UI.route_has_folded(route, lv, of) end
                if route.page == "checks" then return ce or UI.route_has_folded(route, lv, of) end
                if route.page == "groups" then return ge or UI.route_has_folded(route, lv, of) end
                if route.page == "recap" then return re or UI.route_has_folded(route, lv, of) end
                return true
            end
            for _, sec in ipairs(UI.RAIL_SECTIONS) do
                local any_shown = false
                for _, route in ipairs(UI.ROUTES) do
                    if route.group == sec.key and route_shown(route) then
                        any_shown = true
                        break
                    end
                end
                head(sidebar.headers[sec.key], any_shown)
                local first = true
                for _, route in ipairs(UI.ROUTES) do
                    if route.group == sec.key then
                        local shown = route_shown(route)
                        local btn = sidebar[route.page]
                        Client.method(btn.button, shown and "Show" or "Hide")
                        if shown then
                            if not first then y = y + UI.RAIL_ITEM_GAP end
                            place_sidebar_button(btn, y)
                            y = y + UI.RAIL_ROW
                            first = false
                        end
                    end
                end
            end
            sb_bottom = y
            return y
        end
        local perf_shown = false
        Client.method(perf_box, "Hide")
        local end_raid_btn = make_button(api, frame, 75, UI.PAGE.ACTION_H, "End raid", "GameFontNormalSmall", nil)
        UI.confirm_raid_end(api, end_raid_btn, on_action, 7)
        Client.method(end_raid_btn.button, "SetPoint", "RIGHT", header_cfg_btn.button, "LEFT", -8, 0)
        Client.method(end_raid_btn.button, "Hide")

        local function set_rail_count(btn, badge, badge_text, count, tone)
            local shown = type(count) == "number" and count > 0
            if tone then
                btn.badge_tone = tone
                local bright = tone == C.mut and ((btn.sidebar_active and not btn.sidebar_disabled) or btn._sb_hovered)
                Client.safe_text_color(badge_text, unpack(bright and C.ink or tone))
            end
            Client.method(badge, shown and "Show" or "Hide")
            if shown then
                Client.method(badge_text, "SetText", count > 9 and "9+" or tostring(count))
                Client.method(btn.label, "SetWidth", rail_btn_w - rail_label_x - UI.RAIL_ICON_INSET - 12)
            else
                Client.method(btn.label, "SetWidth", rail_btn_w - rail_label_x - UI.RAIL_ICON_INSET)
            end
        end

        local function crafts_is_landing(v)
            local mode = v.craft_mode or "recipes"
            return mode == "recipes" and (v.craft_query or "") == "" and v.craft_profession == nil
                and v.craft_category == nil and not v.craft_online_only
                and (v.craft_sort or "name") == "name" and not v.craft_browse_all
        end

        local strip_tabs = {{}, {}, {}, {}, {}, {}}
        local strip_shown, strip_count, strip_last_title = false, 0, nil
        local function set_header_if_changed(text)
            if strip_last_title ~= text then
                strip_last_title = text
                Client.method(header_section, "SetText", text)
            end
        end
        local function render_tab_strip(v, active_page, extra, live, officer, records_count)
            local has_records = (tonumber(records_count) or 0) > 0
            local route = UI.ROUTE_BY_PAGE[active_page]
            if not route or route.private_tabs then
                if strip_shown then strip:hide(); strip_shown = false; strip_count = 0 end
                v.strip_right = 0
                set_header_if_changed((active_page == "orders" and v.order_create) and "New work order" or "")
                return
            end
            if (active_page == "calendar" and v.calendar_form and not v.sub)
                or (active_page == "strategy" and extra.strategy_editing and not v.sub) then
                if strip_shown then strip:hide(); strip_shown = false; strip_count = 0 end
                v.strip_right = 0
                set_header_if_changed("")
                return
            end
            local n = 0
            local function push(page, key, label, view_name)
                n = n + 1
                local slot = strip_tabs[n]
                if not slot then slot = {}; strip_tabs[n] = slot end
                slot.page, slot.key, slot.label, slot.view = page, key, label, view_name
            end
            local active_key
            if active_page == "loot" then
                push("loot", "tonight", "Tonight")
                active_key = (not v.sub and not (has_records and v.records_open)) and "tonight" or nil
            elseif active_page == "standings" then
                push("standings", "standings", "Standings")
                active_key = not v.sub and "standings" or nil
            elseif active_page == "crafts" then
                push("crafts", "browse", "Browse")
                push("crafts", "recipes", "Recipes")
                push("crafts", "crafters", "Crafters")
                if not v.sub then
                    active_key = crafts_is_landing(v) and "browse" or (v.craft_mode or "recipes")
                end
            elseif active_page == "calendar" then
                local has_data = extra.calendar_has_data == true or (extra.calendar and extra.calendar.has_data == true)
                if has_data then
                    push("calendar", "list", "List")
                    push("calendar", "month", "Calendar")
                elseif live then
                    push("calendar", "list", "List")
                end
                if not v.sub then
                    local cv = v.calendar_view or (extra.ui_prefs and extra.ui_prefs.calendar_view) or "list"
                    active_key = cv == "month" and has_data and "month" or "list"
                end
            elseif active_page == "overview" then
                local list = extra.overview_tabs
                if list then for i = 1, #list do push("overview", list[i].key, list[i].label) end end
                if not v.sub then active_key = extra.overview_active end
            elseif active_page == "strategy" then
                local list = extra.strategy_tabs
                if list then for i = 1, #list do push("strategy", list[i].key, list[i].label) end end
                if not v.sub then active_key = extra.strategy_active end
            elseif active_page == "checks" then
                local list = extra.checks_tabs
                if list then for i = 1, #list do push("checks", list[i].key, list[i].label) end end
                if not v.sub then active_key = extra.checks_active end
            elseif active_page == "groups" then
                local list = extra.groups_tabs
                if list then for i = 1, #list do push("groups", list[i].key, list[i].label) end end
                if not v.sub then active_key = extra.groups_active end
            elseif active_page == "recap" then
                local list = extra.recap_tabs
                if list then for i = 1, #list do push("recap", list[i].key, list[i].label) end end
                if not v.sub then active_key = extra.recap_active end
            end
            local rtabs = route.tabs
            if rtabs then
                local allow_folded = live and not (active_page == "crafts" and v.order_recipe_browse)
                for i = 1, #rtabs do
                    local tab = rtabs[i]
                    if tab.view and allow_folded and (not tab.officer or officer) then
                        push(active_page, tab.key, tab.label, tab.view)
                        if v.sub == tab.view then active_key = tab.key end
                    elseif tab.records_only and has_records then
                        push(active_page, tab.key, tab.label .. " (" .. tostring(records_count) .. ")")
                        if not v.sub and v.records_open then active_key = tab.key end
                    end
                end
            end
            if n <= 1 then
                if strip_shown then strip:hide(); strip_shown = false; strip_count = 0 end
                v.strip_right = 0
                set_header_if_changed(route.label)
                return
            end
            set_header_if_changed("")
            if not strip_shown then
                strip_shown = true
                Client.method(strip.frame, "Show")
            end
            local unchanged = strip_count == n
            if unchanged then
                for i = 1, n do
                    local tb, spec = strip.buttons[i], strip_tabs[i]
                    if tb._lp ~= spec.page or tb._lk ~= spec.key or tb._ll ~= spec.label or tb._la ~= (spec.key == active_key) then
                        unchanged = false
                        break
                    end
                end
            end
            if unchanged then
                v.strip_right = strip.right
                return
            end
            strip_count = n
            local tx = 0
            for i = 1, #strip.buttons do
                local tb = strip.buttons[i]
                local spec = i <= n and strip_tabs[i] or nil
                tb._spec = spec
                if spec then
                    local is_active = spec.key == active_key
                    tb._lp, tb._lk, tb._ll, tb._la = spec.page, spec.key, spec.label, is_active
                    Client.apply_font(tb.label, T.type.body, true)
                    UI.fit_tab(tb, spec.label)
                    style_choice_button(tb, "segment", is_active)
                    Client.method(tb.button, "ClearAllPoints")
                    Client.method(tb.button, "SetPoint", "TOPLEFT", strip.frame, "TOPLEFT", tx, 0)
                    tx = tx + (Client.method(tb.button, "GetWidth") or 64)
                    Client.method(tb.button, "Show")
                else
                    tb._lp, tb._lk, tb._ll, tb._la = nil, nil, nil, nil
                    Client.method(tb.button, "Hide")
                end
            end
            strip.right = tx
            v.strip_right = tx
        end

        local function render_sidebar(v, records_count, craft_available, orders, available_count, strategy_enabled, checks_enabled, recap_enabled, groups_enabled, demo, extra)
            local has_records = (tonumber(records_count) or 0) > 0
            local live = extra.desk_live == true and not demo
            local officer = extra.guild_officer == true
            local perf = v.settings_open == true and not demo
            if perf ~= perf_shown then
                perf_shown = perf
                Client.method(perf_box, perf and "Show" or "Hide")
            end
            v.rail_bottom = layout_sidebar(strategy_enabled, checks_enabled, recap_enabled, groups_enabled, live, officer)
            local orders_active = v.orders_open or v.order_create
            local active_page = (v.settings_open and "settings")
                or (v.guide_open and "guide")
                or (v.passport_open and "passport")
                or (v.directory_open and "directory")
                or (v.overview_open and "overview")
                or (v.strategy_open and "strategy")
                or (v.checks_open and "checks")
                or (v.groups_open and "groups")
                or (v.recap_open and "recap")
                or (orders_active and "orders")
                or (v.crafts_open and "crafts")
                or (v.calendar_open and "calendar")
                or (v.standings_open and "standings")
                or (v.history_open and "history")
                or "loot"
            v.active_page = active_page
            v.loot_active = active_page == "loot" and not v.sub and not (has_records and v.records_open)
            for _, route in ipairs(UI.ROUTES) do
                local btn = sidebar[route.page]
                local disabled = (route.guild_row and craft_available == false)
                    or (route.live_only and not live)
                if route.live_only then
                    Client.method(btn.button, disabled and "Disable" or "Enable")
                elseif route.guild_row then
                    Client.method(btn.button, disabled and "Disable" or "Enable")
                end
                style_sidebar_button(btn, active_page == route.page, disabled)
            end
            local count = available_count or (orders and orders.binding_id and orders.snapshot and #(orders.snapshot.available or {})) or 0
            set_rail_count(sidebar.orders, order_badge, order_badge_text, count)
            local marks = live and extra.rail_marks or nil
            local loot_marks = marks and marks.loot or 0
            if loot_marks > 0 then
                set_rail_count(sidebar.loot, loot_badge, loot_badge_text, loot_marks, C.warn)
            elseif has_records then
                set_rail_count(sidebar.loot, loot_badge, loot_badge_text, records_count, C.mut)
            else
                set_rail_count(sidebar.loot, loot_badge, loot_badge_text, 0, C.warn)
            end
            set_rail_count(sidebar.strategy, strategy_badge, strategy_badge_text, marks and marks.strategy or 0)
            if passport_dot then
                local show_dot = live and marks and marks.passport == true
                Client.method(passport_dot, show_dot and "Show" or "Hide")
                Client.method(sidebar.passport.label, "SetWidth", rail_btn_w - rail_label_x - UI.RAIL_ICON_INSET - (show_dot and 10 or 0))
            end
            local show_cfg = not v.settings_open and not v.guide_open and not v.records_open
                and not v.standings_open and not v.history_open and not v.passport_open
                and not v.directory_open and not v.sub
            Client.method(header_cfg_btn.button, show_cfg and "Show" or "Hide")
            render_tab_strip(v, active_page, extra, live, officer, records_count)
        end
        local view
        local trade = create_trade_picker(api, frame, on_action, function() return view end)
        local guide_btn = sidebar.guide
        local settings_btn = sidebar.settings
        local crafts_btn = sidebar.crafts

        -- 1. Stand-in take-over panel (shown when loot master is not in the raid).
        local takeover_panel = Client.create_frame(api, "Frame", nil, frame)
        Client.method(takeover_panel, "SetPoint", "TOPLEFT", frame, "TOPLEFT", content_x, -UI.PAGE.TITLED)
        Client.method(takeover_panel, "SetSize", inner_w, 128)

        local takeover_title = make_font(api, takeover_panel, "GameFontNormalLarge", "CENTER")
        Client.method(takeover_title, "SetPoint", "TOP", takeover_panel, "TOP", 0, -6)
        Client.method(takeover_title, "SetWidth", inner_w)
        Client.method(takeover_title, "SetText", "Loot master is not in the raid.")
        Client.safe_text_color(takeover_title, unpack(C.ink))

        local takeover_btn = UI.takeover_button(api, takeover_panel, on_action)
        Client.method(takeover_btn.button, "SetPoint", "TOP", takeover_panel, "TOP", 0, -40)
        local takeover_note = make_font(api, takeover_panel, "GameFontHighlightSmall", "CENTER")
        Client.method(takeover_note, "SetPoint", "TOP", takeover_panel, "TOP", 0, -90)
        Client.method(takeover_note, "SetWidth", inner_w)
        Client.method(takeover_note, "SetText", "Standings and loot order do not change.")
        Client.safe_text_color(takeover_note, unpack(C.mut))

        -- 2. Empty / waiting panel (no active loot): the loot of tonight, or a short empty state with two buttons.
        local empty_panel = Client.create_frame(api, "Frame", nil, frame)
        Client.method(empty_panel, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad, -UI.PAGE.TITLED)
        Client.method(empty_panel, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -16, -UI.PAGE.TITLED)
        Client.method(empty_panel, "SetHeight", 400)

        -- The page card of an empty page: a title and a line at the left, the next steps at the right.
        local empty_card = Client.create_frame(api, "Frame", nil, empty_panel)
        Client.method(empty_card, "SetPoint", "TOPLEFT", empty_panel, "TOPLEFT", 0, 0)
        Client.method(empty_card, "SetSize", inner_w, 64)
        make_well(empty_card)
        Client.method(empty_card, "Hide")
        -- The card is a child frame with a fill, so the text sits on a frame above it.
        local empty_text = Client.create_frame(api, "Frame", nil, empty_panel)
        Client.method(empty_text, "SetAllPoints", empty_panel)
        Client.method(empty_text, "SetFrameLevel", (Client.method(empty_card, "GetFrameLevel") or 1) + 1)
        local empty_title = make_font(api, empty_text, "GameFontNormalLarge", "LEFT")
        lp_paint(empty_title, C.title)

        local empty_sub = make_font(api, empty_text, "GameFontHighlightSmall", "LEFT")
        Client.safe_text_color(empty_sub, unpack(C.mut))

        local reopen_claim_btn = make_button(api, empty_panel, 180, UI.PAGE.ACTION_H, "Open claim window", "GameFontNormalSmall", function()
            on_action("reopen_raider")
        end)
        set_bg_color(reopen_claim_btn.bg, Client.channels(C.ready, 0.98))
        set_border_color(reopen_claim_btn.border, Client.channels(C.ok, 0.95))
        Client.safe_text_color(reopen_claim_btn.label, unpack(C.white))
        Client.method(reopen_claim_btn.button, "Hide")

        -- The awards of tonight, newest first.
        local recent_head = make_font(api, empty_panel, "GameFontNormalSmall", "LEFT")
        Client.method(recent_head, "SetText", "Tonight")
        Client.safe_text_color(recent_head, unpack(C.accent))
        local recent_chip, recent_chip_text = make_count_chip(api, empty_panel, 20, 16)
        Client.method(recent_chip, "SetPoint", "LEFT", recent_head, "RIGHT", 6, 0)
        Client.method(recent_chip, "Hide")
        local recent_rows = {}
        local idle_ref = {}
        for i = 1, UI.RECENT_MAX do
            local row_item = make_font(api, empty_panel, "GameFontHighlightSmall", "LEFT")
            Client.method(row_item, "SetWordWrap", false)
            Client.method(row_item, "SetWidth", inner_w - 250)
            local row_winner = make_font(api, empty_panel, "GameFontHighlightSmall", "LEFT")
            Client.method(row_winner, "SetWordWrap", false)
            Client.method(row_winner, "SetWidth", 140)
            Client.safe_text_color(row_winner, unpack(C.ink))
            -- The kind of the award (Need, Prized, Offspec) stands at a fixed x, so the column is easy to read.
            local row_kind = make_font(api, empty_panel, "GameFontHighlightSmall", "LEFT")
            Client.method(row_kind, "SetWordWrap", false)
            Client.method(row_kind, "SetWidth", 86)
            -- A zone over the item name shows the item tooltip.
            local row_zone = Client.create_frame(api, "Frame", nil, empty_panel)
            Client.method(row_zone, "SetSize", inner_w - 250, 18)
            Client.method(row_zone, "EnableMouse", true)
            Client.method(row_zone, "EnableMouseWheel", true)
            local row_bar = lp_fill(empty_panel, "BACKGROUND", C.sel)
            if row_bar then Client.method(row_bar, "SetSize", inner_w - 10, 18) end
            local row = {item = row_item, winner = row_winner, kind = row_kind, zone = row_zone, bar = row_bar}
            row.trade = make_button(api, empty_panel, 108, 18, "Give to player", "GameFontHighlightSmall", function()
                if row.slot_key then trade:open(row.slot_key) end
            end)
            Client.method(row.trade.button, "Hide")
            Client.method(row_zone, "SetScript", "OnEnter", function(self)
                if row.item_id then Client.show_item_tooltip(api, self, row.item_id) end
            end)
            Client.method(row_zone, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
            Client.method(row_zone, "SetScript", "OnMouseWheel", function(_, delta) if idle_ref.wheel then idle_ref.wheel(delta) end end)
            recent_rows[i] = row
        end
        local idle_scrollbar = make_scrollbar(api, empty_panel, 78, UI.RECENT_MAX * 22)
        Client.method(empty_panel, "EnableMouseWheel", true)
        Client.method(empty_panel, "SetScript", "OnMouseWheel", function(_, delta) if idle_ref.wheel then idle_ref.wheel(delta) end end)
        -- The own place on each list: one line, and a click opens Standings.
        local idle_strip = make_button(api, empty_panel, inner_w, 18, "", "GameFontDisableSmall", function() on_action("open_standings") end)
        set_bg_color(idle_strip.bg, Client.channels(C.black, 0))
        set_border_color(idle_strip.border, Client.channels(C.black, 0))
        Client.method(idle_strip.label, "ClearAllPoints")
        Client.method(idle_strip.label, "SetPoint", "LEFT", idle_strip.button, "LEFT", 0, UI.label_drop(idle_strip.label))
        Client.method(idle_strip.label, "SetWidth", 70)
        Client.method(idle_strip.label, "SetJustifyH", "LEFT")
        lp_paint(idle_strip.label, LP.C.muted)
        idle_strip.facts = {}
        local strip_fact_y = -3 + UI.label_drop(idle_strip.label)
        for name, x in pairs({ordinary = 78, prized = 190, offspec = 290}) do
            local label, value = make_fact(api, idle_strip.button, Ledger.LABELS[name], x, strip_fact_y, 40)
            idle_strip.facts[name] = {label, value}
        end
        LP.hover(api, idle_strip.button, function() return idle_strip.tip end)
        Client.method(idle_strip.button, "Hide")
        -- Two quiet links at the right of the head of the list.
        local function quiet_link(text, width, action)
            local link = make_flat_button(api, empty_panel, width, 18, text, function() on_action(action) end)
            link.rest = LP.C.accent
            lp_paint(link.label, LP.C.accent)
            Client.method(link.button, "Hide")
            return link
        end
        local link_standings, link_history = quiet_link("Standings", 70, "open_standings"), quiet_link("History", 54, "open_history")
        local link_events = make_button(api, empty_panel, 130, T.height.control, "Open Events", nil, function() on_action("open_calendar") end)
        local nav_raid_btn = make_button(api, empty_panel, 130, T.height.control, "Open Raid Tools", "GameFontNormalSmall", function()
            on_action("open_raid")
        end)
        local nav_crafts_btn = make_button(api, empty_panel, 130, T.height.control, "Open Professions", "GameFontNormalSmall", function()
            on_action("open_crafts")
        end)
        for _, nav in ipairs({nav_raid_btn, nav_crafts_btn}) do
            Client.safe_text_color(nav.label, unpack(C.ink))
        end
        -- Two layouts: a list from the top, or a centered empty state.
        local function place_empty(has_list, show_raid, show_crafts, shift, hide_title, rw_open)
            for _, fs in ipairs({empty_title, empty_sub}) do Client.method(fs, "ClearAllPoints") end
            Client.method(reopen_claim_btn.button, "ClearAllPoints")
            Client.method(reopen_claim_btn.button, "SetHeight", UI.PAGE.ACTION_H)
            Client.method(nav_raid_btn.button, "ClearAllPoints")
            Client.method(nav_crafts_btn.button, "ClearAllPoints")
            Client.method(empty_title, "SetWidth", inner_w)
            Client.method(empty_sub, "SetWidth", (has_list and hide_title and rw_open) and (inner_w - 188) or inner_w)
            Client.method(empty_card, has_list and "Hide" or "Show")
            Client.method(link_events.button, "ClearAllPoints")
            Client.method(link_events.button, not has_list and show_crafts and "Show" or "Hide")
            if has_list then
                local sub_y = hide_title and 0 or 28
                local strip_y = sub_y + ((hide_title and rw_open) and 34 or 22)
                Client.method(empty_title, hide_title and "Hide" or "Show")
                if not hide_title then
                    Client.method(empty_title, "SetPoint", "TOPLEFT", empty_panel, "TOPLEFT", 0, 0)
                end
                Client.method(empty_sub, "SetPoint", "TOPLEFT", empty_panel, "TOPLEFT", 0, -sub_y)
                Client.method(reopen_claim_btn.button, "SetPoint", "TOPRIGHT", empty_panel, "TOPRIGHT", 0, -2)
                Client.method(idle_strip.button, "ClearAllPoints")
                Client.method(idle_strip.button, "SetPoint", "TOPLEFT", empty_panel, "TOPLEFT", 0, -strip_y)
                Client.method(recent_head, "ClearAllPoints")
                Client.method(recent_head, "SetPoint", "TOPLEFT", empty_panel, "TOPLEFT", 0, -(sub_y + 28 + shift))
                Client.method(recent_head, "Show")
                Client.method(recent_chip, "Show")
                Client.method(link_history.button, "ClearAllPoints")
                Client.method(link_history.button, "SetPoint", "TOPRIGHT", empty_panel, "TOPRIGHT", -8, -(sub_y + 26 + shift))
                Client.method(link_standings.button, "ClearAllPoints")
                Client.method(link_standings.button, "SetPoint", "TOPRIGHT", link_history.button, "TOPLEFT", -8, 0)
                for i, row in ipairs(recent_rows) do
                    local y = -(sub_y + 50 + shift) - (i - 1) * 22
                    Client.method(row.item, "ClearAllPoints")
                    Client.method(row.item, "SetPoint", "TOPLEFT", empty_panel, "TOPLEFT", 8, y)
                    Client.method(row.zone, "ClearAllPoints")
                    Client.method(row.zone, "SetPoint", "TOPLEFT", empty_panel, "TOPLEFT", 8, y + 2)
                    Client.method(row.bar, "ClearAllPoints")
                    Client.method(row.bar, "SetPoint", "TOPLEFT", empty_panel, "TOPLEFT", 0, y + 2)
                    Client.method(row.winner, "ClearAllPoints")
                    Client.method(row.winner, "SetPoint", "TOPLEFT", empty_panel, "TOPLEFT", inner_w - 238, y)
                    Client.method(row.kind, "ClearAllPoints")
                    Client.method(row.kind, "SetPoint", "TOPLEFT", empty_panel, "TOPLEFT", inner_w - 96, y)
                    Client.method(row.trade.button, "ClearAllPoints")
                    Client.method(row.trade.button, "SetPoint", "TOPRIGHT", empty_panel, "TOPRIGHT", -10, y + 2)
                end
                Client.method(idle_scrollbar.track, "ClearAllPoints")
                Client.method(idle_scrollbar.track, "SetPoint", "TOPRIGHT", empty_panel, "TOPRIGHT", -2, -(sub_y + 50 + shift))
                Client.method(nav_raid_btn.button, "Hide")
                Client.method(nav_crafts_btn.button, "Hide")
            else
                Client.method(empty_title, "Show")
                -- Title and line, then one button for each next step in a row under them.
                local buttons = {}
                if show_raid then buttons[#buttons + 1] = nav_raid_btn end
                if show_crafts then buttons[#buttons + 1] = nav_crafts_btn; buttons[#buttons + 1] = link_events end
                local text_w = inner_w - 24
                Client.method(empty_title, "SetWidth", text_w)
                Client.method(empty_sub, "SetWidth", text_w)
                Client.method(empty_title, "SetPoint", "TOPLEFT", empty_panel, "TOPLEFT", 12, -10)
                Client.method(empty_sub, "SetPoint", "TOPLEFT", empty_panel, "TOPLEFT", 12, -34)
                Client.method(reopen_claim_btn.button, "SetPoint", "TOPLEFT", empty_panel, "TOPLEFT", 0, -104)
                for i, nav in ipairs(buttons) do
                    Client.method(nav.button, "SetPoint", "TOPLEFT", empty_panel, "TOPLEFT", (i - 1) * 138, -72)
                end
                Client.method(recent_head, "Hide")
                Client.method(recent_chip, "Hide")
                Client.method(idle_strip.button, "Hide")
                Client.method(link_standings.button, "Hide")
                Client.method(link_history.button, "Hide")
                Client.method(idle_scrollbar.track, "Hide")
                for _, row in ipairs(recent_rows) do
                    Client.method(row.item, "Hide")
                    Client.method(row.winner, "Hide")
                    Client.method(row.kind, "Hide")
                    Client.method(row.zone, "Hide")
                    Client.method(row.bar, "Hide")
                    Client.method(row.trade.button, "Hide")
                end
                Client.method(nav_raid_btn.button, show_raid and "Show" or "Hide")
                Client.method(nav_crafts_btn.button, show_crafts and "Show" or "Hide")
            end
        end

        local collect_bag = {showing_crafts = false}
        local scroll_pages = {}
        local function set_scroll_page(content, shown)
            if not content then return end
            local scroll = scroll_pages[content]
            if not shown and content == collect_bag.panel then collect_bag.showing_crafts = false end
            if not shown and Client.method(content, "IsShown") then Client.method(scroll, "SetVerticalScroll", 0) end
            Client.method(content, shown and "Show" or "Hide")
            Client.method(scroll, shown and "Show" or "Hide")
        end
        local loot_scroll_h = UI.PAGE.TOP + UI.PAGE.BOX_END - UI.PAGE.TITLED
        local function scroll_page()
            local scroll = Client.create_frame(api, "ScrollFrame", nil, frame)
            Client.method(scroll, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad - 1, -(UI.PAGE.TITLED - 1))
            Client.method(scroll, "SetSize", inner_w + 2, loot_scroll_h + 2)
            Client.method(scroll, "EnableMouseWheel", true)
            Client.method(scroll, "SetScript", "OnMouseWheel", function(self, delta)
                local offset = Client.method(self, "GetVerticalScroll") or 0
                local range = Client.method(self, "GetVerticalScrollRange") or 0
                Client.method(self, "SetVerticalScroll", math.max(0, math.min(range, offset - delta * 40)))
            end)
            local content = Client.create_frame(api, "Frame", nil, scroll)
            Client.method(content, "SetSize", inner_w + 2, loot_scroll_h + 2)
            Client.method(scroll, "SetScrollChild", content)
            scroll_pages[content] = scroll
            Client.method(content, "Hide")
            Client.method(scroll, "Hide")
            return content
        end

        -- 3. Loot master collecting claims panel (30 s live window, built lazily on first claim window).
        local COLLECT_ROWS_Y = 66
        function collect_bag.ensure()
            if collect_bag.panel then return collect_bag end
            local collect_panel = scroll_page()
            Client.method(collect_panel, "SetHeight", 320)
            local collect_well = Client.create_frame(api, "Frame", nil, collect_panel)
            Client.method(collect_well, "SetPoint", "TOPLEFT", collect_panel, "TOPLEFT", 1, -1)
            Client.method(collect_well, "SetSize", inner_w, 300)
            make_well(collect_well)
            local collect_body = Client.create_frame(api, "Frame", nil, collect_panel)
            Client.method(collect_body, "SetPoint", "TOPLEFT", collect_panel, "TOPLEFT", 1, -1)
            Client.method(collect_body, "SetPoint", "BOTTOMRIGHT", collect_panel, "BOTTOMRIGHT", -1, 1)
            Client.method(collect_body, "SetFrameLevel", (Client.method(collect_well, "GetFrameLevel") or 1) + 2)

            local collect_hero = UI.make_hero_figure(api, collect_body, "items open")
            Client.method(collect_hero.frame, "SetPoint", "TOPLEFT", collect_body, "TOPLEFT", 8, -8)

            -- The title at the left, the seconds at the right edge in the count color, the bar, then the answer status.
            local collect_title_fs = make_font(api, collect_body, "GameFontNormal", "LEFT")
            Client.method(collect_title_fs, "SetPoint", "TOPLEFT", collect_body, "TOPLEFT", 180, -14)
            Client.method(collect_title_fs, "SetWidth", inner_w - 270)
            Client.method(collect_title_fs, "SetText", "Collecting claims")
            lp_paint(collect_title_fs, C.title)

            local collect_secs_fs = make_font(api, collect_body, "GameFontNormalLarge", "RIGHT")
            Client.apply_font(collect_secs_fs, T.type.clock)
            Client.method(collect_secs_fs, "SetPoint", "TOPRIGHT", collect_body, "TOPRIGHT", -8, -10)
            Client.method(collect_secs_fs, "SetWidth", 80)
            lp_paint(collect_secs_fs, C.count)

            local collect_wait_fs = make_font(api, collect_body, "GameFontHighlightSmall", "LEFT")
            Client.method(collect_wait_fs, "SetPoint", "TOPLEFT", collect_body, "TOPLEFT", 8, -50)
            Client.method(collect_wait_fs, "SetWidth", inner_w - 16)
            lp_paint(collect_wait_fs, C.muted)

            local bar_track = Client.create_frame(api, "Frame", nil, collect_body)
            Client.method(bar_track, "SetPoint", "TOPLEFT", collect_body, "TOPLEFT", 8, -40)
            Client.method(bar_track, "SetSize", inner_w - 16, 4)
            for _, side in ipairs({"TOPLEFT", "TOPRIGHT"}) do
                -- The spent part of the countdown stays as a quiet line.
                bar_track.rest = bar_track.rest or UI.make_cut(bar_track, C.track, 4)
                Client.method(bar_track.rest, "SetPoint", side, bar_track, side, 0, 0)
            end
            local bar_fill = UI.make_cut(bar_track, C.ok, 4)
            Client.method(bar_fill, "SetPoint", "TOPLEFT", bar_track, "TOPLEFT", 0, 0)

            local collect_rows = {}
            for i = 1, UI.COLLECT_MAX do
                local row = Client.create_frame(api, "Frame", nil, collect_body)
                Client.method(row, "SetSize", inner_w, 48)
                Client.method(row, "SetPoint", "TOPLEFT", collect_body, "TOPLEFT", 0, -(COLLECT_ROWS_Y + (i - 1) * 48))
                -- 36x36 item icon: 1px stroke outer + 1px quality inner frame.
                local ibox = Client.create_frame(api, "Frame", nil, row)
                Client.method(ibox, "SetSize", T.icon.item, T.icon.item)
                Client.method(ibox, "SetPoint", "LEFT", row, "LEFT", 8, 0)
                add_border(ibox, unpack(C.stroke))
                local iinner = Client.create_frame(api, "Frame", nil, ibox)
                Client.method(iinner, "SetPoint", "TOPLEFT", ibox, "TOPLEFT", 1, -1)
                Client.method(iinner, "SetPoint", "BOTTOMRIGHT", ibox, "BOTTOMRIGHT", -1, 1)
                local itex = Client.safe_icon_texture(iinner, "ARTWORK")
                if itex then
                    Client.method(itex, "SetPoint", "TOPLEFT", iinner, "TOPLEFT", 1, -1)
                    Client.method(itex, "SetPoint", "BOTTOMRIGHT", iinner, "BOTTOMRIGHT", -1, 1)
                end
                local iborder = add_border(iinner, Client.channels(C.epic, 1, 1))

                local iname = make_font(api, row, "GameFontNormal", "LEFT")
                Client.apply_font(iname, T.type.section)
                Client.method(iname, "SetPoint", "LEFT", ibox, "RIGHT", 10, 0)
                Client.method(iname, "SetWidth", math.max(140, inner_w - T.width.choices - 70))

                local function choice(label, claim, anchor, offset)
                    local button = make_button(api, row, T.width.choice, 28, label, "GameFontNormalSmall", function()
                        local sk = collect_rows[i].slot_key
                        if sk then on_action("lm_claim", sk, claim) end
                    end)
                    Client.method(button.button, "SetPoint", "LEFT", anchor, "RIGHT", offset, 0)
                    return button
                end
                local b_need = choice("Need", "main", row, -(T.width.choices + 8))
                local b_off = choice("Offspec", "offspec", b_need.button, T.gap.choice)
                local b_pass = choice("Pass", "pass", b_off.button, T.gap.choice)

                -- Picks this item as the target of the proxy drawer. Shown only while the drawer is open and the batch has more than one item.
                local b_pick = make_button(api, row, 66, 20, "Proxy here", "GameFontDisableSmall", function()
                    local sk = collect_rows[i].slot_key
                    if sk then on_action("select_item", sk) end
                end)
                Client.method(b_pick.button, "SetPoint", "RIGHT", b_need.button, "LEFT", -8, 0)
                Client.method(b_pick.button, "Hide")

                Client.method(row, "Hide")
                collect_rows[i] = {
                    frame = row,
                    icon = itex,
                    icon_border = iborder,
                    name = iname,
                    b_need = b_need,
                    b_off = b_off,
                    b_pass = b_pass,
                    b_pick = b_pick,
                }
            end

            local collect_actions = Client.create_frame(api, "Frame", nil, collect_body)
            Client.method(collect_actions, "SetSize", inner_w - 16, 32)

            local proxy_toggle_btn = make_button(api, collect_actions, 96, 20, "Proxy claim", "GameFontDisableSmall", function()
                on_action("toggle_proxy")
            end)
            Client.method(proxy_toggle_btn.button, "SetPoint", "TOPRIGHT", collect_actions, "TOPRIGHT", 0, 0)
            style_choice_button(proxy_toggle_btn, "segment", false)
            Client.method(proxy_toggle_btn.button, "SetScript", "OnEnter", function(owner)
                style_choice_button(proxy_toggle_btn, "segment", true)
                LP.show_tip(api, owner, {{text = "Claim for a player who is offline or cannot answer."}})
            end)
            Client.method(proxy_toggle_btn.button, "SetScript", "OnLeave", function()
                style_choice_button(proxy_toggle_btn, "segment", view and view.proxy_open)
                Client.hide_item_tooltip(api)
            end)
            Client.method(proxy_toggle_btn.button, "Hide")

            Client.method(collect_panel, "Hide")
            collect_bag.panel = collect_panel
            collect_bag.well = collect_well
            collect_bag.hero = collect_hero
            collect_bag.scroll = scroll_pages[collect_panel]
            collect_bag.title_fs = collect_title_fs
            collect_bag.secs_fs = collect_secs_fs
            collect_bag.wait_fs = collect_wait_fs
            collect_bag.bar_fill = bar_fill
            collect_bag.rows = collect_rows
            collect_bag.actions = collect_actions
            collect_bag.proxy_toggle_btn = proxy_toggle_btn
            view.collect_panel = collect_panel
            view.collect_rows = collect_rows
            view.proxy_toggle_btn = proxy_toggle_btn
            return collect_bag
        end

        function collect_bag.ensure_proxy()
            if collect_bag.proxy_panel then return collect_bag end
            collect_bag.ensure()
            -- Compact proxy drawer during collecting window (for no-addon and offline players).
            local proxy_panel = Client.create_frame(api, "Frame", nil, collect_bag.panel)
            Client.method(proxy_panel, "SetWidth", inner_w)
            Client.method(proxy_panel, "SetHeight", 28)
            local pbg = Client.safe_color_texture(proxy_panel, "BACKGROUND", Client.channels(C.dark, 0.96))
            if pbg then Client.method(pbg, "SetAllPoints", proxy_panel) end
            add_border(proxy_panel, Client.channels(C.line, 0.88, 1))

            local proxy_help = make_font(api, proxy_panel, "GameFontDisableSmall", "LEFT")
            Client.method(proxy_help, "SetPoint", "TOPLEFT", proxy_panel, "TOPLEFT", 10, -7)
            Client.method(proxy_help, "SetWidth", inner_w - 20)
            Client.method(proxy_help, "SetText", "")

            local proxy_rows = {}
            for i = 1, UI.PROXY_MAX do
                local prow = Client.create_frame(api, "Frame", nil, proxy_panel)
                Client.method(prow, "SetSize", inner_w - 16, 24)
                Client.method(prow, "SetPoint", "TOPLEFT", proxy_panel, "TOPLEFT", 8, -(24 + (i - 1) * 26))

                local pname = make_font(api, prow, "GameFontHighlightSmall", "LEFT")
                Client.method(pname, "SetPoint", "LEFT", prow, "LEFT", 4, 0)
                Client.method(pname, "SetWidth", inner_w - 186)

                local function choice(width, label, claim, offset)
                    local button = make_button(api, prow, width, 20, label, "GameFontDisableSmall", function()
                        local info = proxy_rows[i]
                        if info.slot_key and info.player_name then
                            on_action("proxy_claim", info.slot_key, info.player_name, claim)
                        end
                    end)
                    Client.method(button.button, "SetPoint", "RIGHT", prow, "RIGHT", offset, 0)
                    return button
                end
                local pn = choice(50, "Need", "main", -114)
                local po = choice(56, "Offspec", "offspec", -54)
                local pp = choice(48, "Pass", "pass", -2)

                Client.method(prow, "Hide")
                proxy_rows[i] = {
                    frame = prow,
                    name = pname,
                    b_need = pn,
                    b_off = po,
                    b_pass = pp,
                }
            end
            Client.method(proxy_panel, "Hide")
            collect_bag.proxy_panel = proxy_panel
            collect_bag.proxy_help = proxy_help
            collect_bag.proxy_rows = proxy_rows
            if view then view.proxy_rows = proxy_rows end
            return collect_bag
        end

        -- 4. Decided active loot panel.
        local loot_panel = scroll_page()
        Client.method(loot_panel, "SetHeight", 320)

        local queue_bar, queue_buttons, render_distribution = distribution(api, loot_panel, inner_w, on_action, trade)
        local detail_w = inner_w
        local action_frame = Client.create_frame(api, "Frame", nil, loot_panel)
        Client.method(action_frame, "SetPoint", "TOPLEFT", queue_bar, "BOTTOMLEFT", 0, -6)
        Client.method(action_frame, "SetWidth", inner_w)
        local active_slot_ref = {}
        local outcome_fs = LP.cell(api, action_frame, nil, 8, inner_w - 16)
        Client.method(outcome_fs, "ClearAllPoints")
        Client.method(outcome_fs, "SetPoint", "TOPLEFT", action_frame, "TOPLEFT", 8, 0)
        local hint_fs = make_font(api, action_frame, "GameFontNormalSmall", "CENTER")
        Client.method(hint_fs, "SetPoint", "TOP", action_frame, "TOP", 0, -20)
        Client.method(hint_fs, "SetWidth", detail_w)
        Client.safe_text_color(hint_fs, unpack(C.brandHover))

        -- Rule 4: reassign an offline winner if they do not reconnect before the raid ends.
        local reassign_offline_btn = make_button(api, action_frame, 168, UI.PAGE.ACTION_H, "Raid ended: reassign", "GameFontDisableSmall", function()
            if active_slot_ref.key then
                on_action("reassign_offline", active_slot_ref.key)
            end
        end)
        Client.method(reassign_offline_btn.button, "SetPoint", "TOP", action_frame, "TOP", 0, -40)
        set_bg_color(reassign_offline_btn.bg, Client.channels(C.control, 0.94))
        set_border_color(reassign_offline_btn.border, Client.channels(C.brand, 0.90))
        Client.safe_text_color(reassign_offline_btn.label, unpack(C.warn))
        Client.method(reassign_offline_btn.button, "Hide")

        -- The claims of the picked item.
        local details_panel = Client.create_frame(api, "Frame", nil, loot_panel)
        Client.method(details_panel, "SetPoint", "TOPLEFT", action_frame, "BOTTOMLEFT", 0, 0)
        Client.method(details_panel, "SetWidth", detail_w)
        Client.method(details_panel, "SetHeight", 24)
        Client.method(details_panel, "EnableMouse", true)
        Client.method(details_panel, "EnableMouseWheel", true)
        make_well(details_panel)
        local details_title = make_font(api, details_panel, "GameFontNormal", "LEFT")
        Client.method(details_title, "SetPoint", "TOPLEFT", details_panel, "TOPLEFT", 8, -10)
        Client.method(details_title, "SetWidth", 292)
        Client.method(details_title, "SetWordWrap", false)
        Client.safe_text_color(details_title, unpack(C.ink))
        local details_help = make_font(api, details_panel, "GameFontDisableSmall", "RIGHT")
        Client.method(details_help, "SetPoint", "TOPRIGHT", details_panel, "TOPRIGHT", -8, -12)

        local function scroll_details(step)
            if not view.last_state then return end
            view.details_scroll = (view.details_scroll or 0) + step
            view:render(view.last_state, view.last_extra)
        end
        local details_up_btn = make_button(api, details_panel, 34, 18, "Up", "GameFontDisableSmall", function()
            scroll_details(-1)
        end)
        Client.method(details_up_btn.button, "SetPoint", "TOPRIGHT", details_panel, "TOPRIGHT", -52, -9)
        set_bg_color(details_up_btn.bg, Client.channels(C.head, 0.92))
        Client.method(details_up_btn.button, "Hide")

        local details_down_btn = make_button(api, details_panel, 40, 18, "Down", "GameFontDisableSmall", function()
            scroll_details(1)
        end)
        Client.method(details_down_btn.button, "SetPoint", "TOPRIGHT", details_panel, "TOPRIGHT", -8, -9)
        set_bg_color(details_down_btn.bg, Client.channels(C.head, 0.92))
        Client.method(details_down_btn.button, "Hide")

        Client.method(details_panel, "SetScript", "OnMouseWheel", function(_, delta)
            if type(delta) ~= "number" or delta == 0 then return end
            scroll_details(delta > 0 and -1 or 1)
        end)

        local claimant_rows = {}
        claimant_rows.confirm = {}
        claimant_rows.confirm.text = make_font(api, details_panel, "GameFontHighlightSmall", "LEFT")
        Client.method(claimant_rows.confirm.text, "SetWidth", detail_w - 20)
        Client.method(claimant_rows.confirm.text, "SetHeight", 48)
        Client.method(claimant_rows.confirm.text, "SetWordWrap", true)
        claimant_rows.confirm.yes = make_button(api, details_panel, 90, 24, "Confirm", "GameFontNormalSmall", function()
            if not claimant_rows.confirm.accept() then return end
            local p = claimant_rows.confirm.pending
            claimant_rows.confirm.pending = nil
            if p and view and view.last_state == p.state
                and view.last_state.night_by_slot[p.slot_key] == p.drop
                and view.last_state.selected_slot_key == p.slot_key
                and (p.state.role == "deciding" or p.state.role == "demo")
                and p.drop.batch_id == p.batch_id and p.drop.item_id == p.item_id and p.drop.name == p.drop_name
                and p.row.can_pass and p.row.claimant_name == p.name and p.row.claimant == p.claimant
                and p.claimant.passed == p.passed and p.claimant.claim == p.claim
                and p.claimant.excluded == p.excluded and p.drop.status == p.status then
                on_action("toggle_pass", p.slot_key, p.name)
            elseif view and view.last_state then
                view:render(view.last_state, view.last_extra)
            end
        end)
        claimant_rows.confirm.accept = UI.kit.confirm_press(claimant_rows.confirm.yes.button, function() return claimant_rows.confirm.pending end)
        function claimant_rows.confirm.cancel()
            claimant_rows.confirm.pending = nil
            if view and view.last_state then view:render(view.last_state, view.last_extra) end
        end
        claimant_rows.confirm.no = make_button(api, details_panel, 90, 24, "Cancel", nil, claimant_rows.confirm.cancel)
        UI.kit.dismissible(api, claimant_rows.confirm.no.button, claimant_rows.confirm.cancel, true)
        Client.method(details_panel, "SetScript", "OnHide", function() claimant_rows.confirm.pending = nil end)

        for i = 1, UI.DETAILS_MAX do
            local row_btn = Client.create_frame(api, "Button", nil, details_panel)
            Client.method(row_btn, "SetSize", detail_w, 28)
            Client.method(row_btn, "SetPoint", "TOPLEFT", details_panel, "TOPLEFT", 0, -(34 + (i - 1) * 28))
            Client.method(row_btn, "EnableMouse", true)
            Client.method(row_btn, "RegisterForClicks", "LeftButtonUp")
            local mark = Client.safe_icon_texture(row_btn, "ARTWORK")
            Client.method(mark, "SetTexture", [[Interface\AddOns\TigerQuartermaster\Media\ready]])
            Client.method(mark, "SetSize", 14, 14)
            Client.method(mark, "SetPoint", "LEFT", row_btn, "LEFT", 15, 0)
            local name_fs = make_font(api, row_btn, "GameFontHighlightSmall", "LEFT")
            Client.method(name_fs, "SetPoint", "LEFT", row_btn, "LEFT", 48, 0)
            Client.method(name_fs, "SetWidth", 170)

            local meta_fs = make_font(api, row_btn, "GameFontDisableSmall", "RIGHT")
            Client.method(meta_fs, "SetPoint", "RIGHT", row_btn, "RIGHT", -8, 0)
            Client.method(meta_fs, "SetWidth", detail_w - 200)
            -- The turn is its own slot, left of the score.
            local turn_fs = make_font(api, row_btn, "GameFontDisableSmall", "RIGHT")
            Client.method(turn_fs, "SetPoint", "RIGHT", row_btn, "RIGHT", -76, 0)
            Client.method(turn_fs, "SetWidth", 70)

            local pass_btn = make_button(api, row_btn, 62, 20, "Pass", "GameFontNormalSmall", function()
                local info = claimant_rows[i]
                local state = view and view.last_state
                local drop = state and state.night_by_slot[info.slot_key]
                if info and info.can_pass and drop then
                    claimant_rows.confirm.pending = {state = state, drop = drop, slot_key = info.slot_key,
                        name = info.claimant_name, claimant = info.claimant, row = info,
                        batch_id = drop.batch_id, item_id = drop.item_id, drop_name = drop.name,
                        passed = info.claimant.passed, claim = info.claimant.claim,
                        excluded = info.claimant.excluded, status = drop.status}
                    view:render(state, view.last_extra)
                end
            end)
            Client.method(pass_btn.button, "SetPoint", "RIGHT", row_btn, "RIGHT", -4, 0)
            Client.method(row_btn, "Hide")
            claimant_rows[i] = {
                button = row_btn,
                pass_btn = pass_btn,
                mark = mark,
                name = name_fs,
                meta = meta_fs,
                turn = turn_fs,
                can_pass = false,
            }
        end

        local version_fs = make_font(api, frame, "GameFontDisableSmall", "LEFT")
        Client.apply_font(version_fs, T.type.body)
        Client.method(version_fs, "SetPoint", "BOTTOMLEFT", frame, "BOTTOMLEFT", UI.RAIL_PAD + UI.RAIL_ICON_INSET, 14)
        Client.method(version_fs, "SetWidth", 48)
        Client.method(version_fs, "SetText", "v" .. Client.ADDON_VERSION)
        Client.safe_text_color(version_fs, unpack(C.mut))

        local version_button = Client.create_frame(api, "Button", nil, frame)
        Client.method(version_button, "SetPoint", "BOTTOMLEFT", frame, "BOTTOMLEFT", UI.RAIL_PAD + UI.RAIL_ICON_INSET, 12)
        Client.method(version_button, "SetSize", 48, 16)
        Client.method(version_button, "EnableMouse", true)
        Client.method(version_button, "SetScript", "OnClick", function() on_action("open_news") end)
        Client.method(version_button, "SetScript", "OnEnter", function(self)
            Client.safe_text_color(version_fs, unpack(C.accent))
            local tip = api.GameTooltip
            if tip then Client.method(tip, "SetOwner", self, "ANCHOR_RIGHT"); Client.method(tip, "SetText", "What's new in this version"); Client.method(tip, "Show") end
        end)
        Client.method(version_button, "SetScript", "OnLeave", function()
            Client.safe_text_color(version_fs, unpack(C.mut))
            if api.GameTooltip then Client.method(api.GameTooltip, "Hide") end
        end)
        local news_dot = Client.safe_color_texture(frame, "ARTWORK", unpack(C.brand))
        if news_dot then Client.method(news_dot, "SetPoint", "RIGHT", version_button, "LEFT", -3, 0); Client.method(news_dot, "SetSize", 4, 4) end

        local footer_status = make_font(api, frame, "GameFontDisableSmall", "LEFT")
        Client.method(footer_status, "SetPoint", "TOPLEFT", frame, "TOPLEFT", content_x, -(UI.PAGE.TOP + UI.PAGE.BOX_END + UI.PAGE.FOOT))
        Client.method(footer_status, "SetWidth", inner_w)
        Client.method(footer_status, "SetWordWrap", false)

        local exit_session_action = "demo_exit"
        local exit_demo_btn = make_flat_button(api, frame, 58, 16, "Exit demo", function()
            on_action(exit_session_action)
        end, "RIGHT")
        Client.method(exit_demo_btn.button, "SetPoint", "BOTTOMRIGHT", frame, "BOTTOMLEFT", sidebar_w - UI.RAIL_PAD, 12)
        Client.method(exit_demo_btn.button, "Hide")

        local records_panel = nil
        local guide_panel = nil
        local settings_panel, render_settings = nil, nil
        local calendar_panel = nil
        local standings_page, history_page = nil, nil
        local crafts_panel, request_button = nil, nil
        local create_form = nil
        local lazy = {}
        function lazy.records()
            if not records_panel then
                records_panel = build_records_panel(api, frame, pad, inner_w, on_action, function(step)
                    if not view.last_state or not view.records_open then return end
                    view.records_scroll = step == 0 and 0 or (view.records_scroll or 0) + step
                    view:render(view.last_state, view.last_extra)
                end)
                if view then view.records_panel = records_panel end
            end
            return records_panel
        end
        function lazy.guide()
            if not guide_panel then
                guide_panel = build_guide_panel(api, frame, pad, inner_w, on_action, function(topic)
                    if not view.last_state or not view.guide_open then return end
                    view.guide_topic = topic
                    view:render(view.last_state, view.last_extra)
                end)
                if view then view.guide_panel = guide_panel end
            end
            return guide_panel
        end
        function lazy.settings()
            if not settings_panel then
                settings_panel, render_settings = build_settings_panel(api, frame, pad, inner_w, on_action, hub_scale_api)
                view.settings.panel = settings_panel
                view.settings.render = render_settings
            end
            return settings_panel, render_settings
        end
        -- The two loot pages draw from the choices in the view and ask the view to draw again.
        local function redraw()
            if view and view.last_state then view:render(view.last_state, view.last_extra) end
        end
        local function wheel_step(delta) return delta > 0 and -LP.WHEEL_ROWS or LP.WHEEL_ROWS end
        local function reset_history_view()
            view.history_scroll, view.history_award, view.drawer_scroll = 0, nil, 0
        end
        local standings_ctx = {
            view = function() return view end,
            wheel = function(delta)
                if type(delta) ~= "number" or delta == 0 then return end
                view.standings_scroll = (view.standings_scroll or 0) + wheel_step(delta)
                redraw()
            end,
            -- A click on a cell picks the ledger and scrolls to the own row (the third row when it can).
            pick_ledger = function(name)
                view.standings_ledger = name
                local model = view.last_extra and view.last_extra.ledger
                local own = model and model.own and model.own[name]
                local at = 0
                for index, item in ipairs(own and model.ledgers[name].items or {}) do
                    if item == own then at = math.max(0, index - 3) end
                end
                view.standings_scroll = at
                redraw()
            end,
            pick_member = function(name) view:open_member_history(name) end,
        }
        local history_ctx = {
            view = function() return view end,
            wheel = function(delta)
                if type(delta) ~= "number" or delta == 0 then return end
                view.history_scroll = (view.history_scroll or 0) + wheel_step(delta)
                redraw()
            end,
            drawer_wheel = function(delta)
                if type(delta) ~= "number" or delta == 0 then return end
                view.drawer_scroll = (view.drawer_scroll or 0) + (delta > 0 and -1 or 1)
                redraw()
            end,
            set_me = function(on)
                if view.history_me == on then return end
                view.history_me = on
                reset_history_view()
                redraw()
            end,
            set_ledger = function(key)
                if view.history_ledger == key then return end
                view.history_ledger = key
                reset_history_view()
                redraw()
            end,
            set_query = function(text)
                if text == view.history_query then return end
                view.history_query = text
                reset_history_view()
                redraw()
            end,
            clear_filters = function()
                view.history_me, view.history_ledger, view.history_query = false, "all", ""
                reset_history_view()
                redraw()
            end,
            select = function(award)
                if award == view.history_award then award = nil end
                view.history_award, view.drawer_scroll = award, 0
                redraw()
            end,
            search_item = function()
                local award = view.history_award
                if not award then return end
                view:open_member_history(award.item_name)
            end,
        }
        function lazy.standings()
            if not standings_page then
                standings_page = LP.build_standings(api, frame, content_x, inner_w, standings_ctx)
                view.standings_page = standings_page
            end
            return standings_page
        end
        function lazy.history()
            if not history_page then
                history_page = LP.build_history(api, frame, content_x, inner_w, history_ctx)
                view.history_page = history_page
            end
            return history_page
        end
        function lazy.calendar()
            if not calendar_panel then
                calendar_panel = build_calendar_panel(api, frame, content_x, inner_w, on_action, function() return view end)
                if view then view.calendar_panel = calendar_panel end
            end
            return calendar_panel
        end
        local order_scopes = {"available", "mine", "requested"}
        local scope_labels = {"Available", "My claims", "My requests"}
        local status_labels = {pending = "Pending", open = "Open", claimed = "Claimed", ready = "Ready", completed = "Completed",
            cancelled = "Cancelled", expired = "Expired"}
        local ORDERS_TOP = UI.PAGE.HEAD_UP
        local ORDER_ROWS = math.floor((UI.PAGE.BOX_END - ORDERS_TOP - 52) / 58)
        local ORDER_STATE_COLOR = {open = C.ok, claimed = C.warn, ready = C.info, completed = C.ok, cancelled = C.fail, expired = C.muted, pending = C.warn}
        local orders_bag = nil
        function lazy.orders()
            if orders_bag then return orders_bag end
            local orders_panel = Client.create_frame(api, "Frame", nil, frame)
            Client.method(orders_panel, "SetPoint", "TOPLEFT", frame, "TOPLEFT", content_x, -UI.PAGE.TOP)
            Client.method(orders_panel, "SetSize", inner_w, CRAFTS_PANEL_HEIGHT)
            Client.method(orders_panel, "Hide")
            -- The foot of the page has one sentence at the left and the freshness at the right edge.
            local orders_status = make_font(api, orders_panel, "GameFontDisableSmall", "RIGHT")
            Client.method(orders_status, "SetPoint", "TOPRIGHT", orders_panel, "TOPRIGHT", 0, -UI.PAGE.BOX_END - UI.PAGE.FOOT)
            Client.method(orders_status, "SetWidth", 150)
            lp_paint(orders_status, C.muted)
            local orders_waiting = make_font(api, orders_panel, "GameFontHighlightSmall", "LEFT")
            Client.method(orders_waiting, "SetPoint", "TOPLEFT", orders_panel, "TOPLEFT", 0, -UI.PAGE.BOX_END - UI.PAGE.FOOT)
            Client.method(orders_waiting, "SetWidth", inner_w)
            Client.method(orders_waiting, "SetWordWrap", false)
            lp_paint(orders_waiting, C.warn)
            local reload_button, reload_button_note = make_stale_reload(api, orders_panel, on_action)
            local orders_paste = Client.create_orders_paste_box(api, orders_panel)
            if orders_paste then
                Client.method(orders_paste, "SetPoint", "TOPLEFT", orders_panel, "TOPLEFT", 0, -120)
                Client.method(orders_paste, "SetSize", inner_w - 132, 150)
                local bg = Client.safe_color_texture(orders_paste, "BACKGROUND", Client.channels(C.dark, 0.98))
                if bg then Client.method(bg, "SetAllPoints", orders_paste) end
                add_border(orders_paste, unpack(C.controlEdge))
            end
            local orders_import = make_button(api, orders_panel, 120, UI.PAGE.ACTION_H, "Import", "GameFontNormalSmall", function()
                on_action("orders_import", Client.method(orders_paste, "GetText") or "")
            end)
            Client.method(orders_import.button, "SetPoint", "TOPRIGHT", orders_panel, "TOPRIGHT", 0, -120)
            local orders_hint = make_font(api, orders_panel, "GameFontHighlightSmall", "LEFT")
            Client.method(orders_hint, "SetPoint", "TOPLEFT", orders_panel, "TOPLEFT", 0, -44)
            Client.method(orders_hint, "SetWidth", inner_w - 132)

            local back_advanced = make_button(api, orders_panel, 120, UI.PAGE.ACTION_H, "Back to Advanced", "GameFontNormalSmall", function()
                view.order_paste = false
                on_action("open_advanced")
            end)
            Client.method(back_advanced.button, "SetPoint", "TOPRIGHT", orders_panel, "TOPRIGHT", 0, -152)
            local unlinked_title = make_font(api, orders_panel, "GameFontNormal", "CENTER")
            Client.method(unlinked_title, "SetPoint", "TOP", orders_panel, "TOP", 0, -150)
            Client.method(unlinked_title, "SetText", "Linking with the Tiger app")
            Client.safe_text_color(unlinked_title, unpack(C.warn))
            local unlinked_body = make_font(api, orders_panel, "GameFontHighlightSmall", "CENTER")
            Client.method(unlinked_body, "SetPoint", "TOP", orders_panel, "TOP", 0, -172)
            Client.method(unlinked_body, "SetWidth", 380)
            Client.method(unlinked_body, "SetWordWrap", true)
            Client.method(unlinked_body, "SetText", "The link completes automatically the next time you log in or reload.")
            Client.safe_text_color(unlinked_body, unpack(C.mut))
            local unlinked_note = make_font(api, orders_panel, "GameFontHighlightSmall", "CENTER")
            Client.method(unlinked_note, "SetPoint", "TOP", orders_panel, "TOP", 0, -214)
            Client.method(unlinked_note, "SetWidth", 380)
            Client.method(unlinked_note, "SetWordWrap", true)
            Client.safe_text_color(unlinked_note, unpack(C.warn))

            local scope_buttons, order_rows = {}, {}
            local list_w = 192
            local detail_w = inner_w - list_w - 8
            local order_list = Client.create_frame(api, "Frame", nil, orders_panel)
            Client.method(order_list, "SetSize", list_w, UI.PAGE.BOX_END - ORDERS_TOP)
            Client.method(order_list, "SetPoint", "TOPLEFT", orders_panel, "TOPLEFT", 0, -ORDERS_TOP)
            make_well(order_list)
            local order_card = Client.create_frame(api, "Frame", nil, orders_panel)
            Client.method(order_card, "SetSize", detail_w, UI.PAGE.BOX_END - ORDERS_TOP)
            Client.method(order_card, "SetPoint", "TOPRIGHT", orders_panel, "TOPRIGHT", 0, -ORDERS_TOP)
            make_well(order_card)
            for i, scope in ipairs(order_scopes) do
                local b = UI.make_view_tab(api, orders_panel, scope_labels[i], function()
                    view.order_profession = nil
                    view.order_scope, view.order_offset, view.order_selected, view.order_reagent_offset = scope, 0, nil, 0
                    on_action("orders_refresh")
                end)
                if i == 1 then Client.method(b.button, "SetPoint", "TOPLEFT", orders_panel, "TOPLEFT", 0, UI.PAGE.HEAD_TAB_OFF)
                else Client.method(b.button, "SetPoint", "LEFT", scope_buttons[i - 1].button, "RIGHT", 0, 0) end
                scope_buttons[i] = b
            end
            local create_order = make_button(api, orders_panel, 110, UI.PAGE.ACTION_H, "New order", "GameFontNormalSmall", function()
                on_action("orders_browse_recipes")
            end)
            Client.method(create_order.button, "SetPoint", "TOPRIGHT", orders_panel, "TOPRIGHT", -UI.PAGE.HEAD_RIGHT, UI.PAGE.HEAD_ACTION_OFF)
            -- The range of the rows at the bottom, so the headings start at the top; the empty note stands below the filter.
            local order_count = make_font(api, order_list, "GameFontDisableSmall", "LEFT")
            Client.method(order_count, "SetPoint", "BOTTOMLEFT", order_list, "BOTTOMLEFT", 8, 8)
            Client.method(order_count, "SetWidth", list_w - 16)
            lp_paint(order_count, C.muted)
            local order_none = make_font(api, order_list, "GameFontHighlightSmall", "CENTER")
            Client.method(order_none, "SetPoint", "TOP", order_list, "TOP", 0, -44)
            Client.method(order_none, "SetWidth", list_w - 24)
            Client.method(order_none, "SetWordWrap", true)
            lp_paint(order_none, C.muted)
            local order_columns = {make_label(api, order_list, "Orders", 8, -11)}
            local profession_filter
            profession_filter = make_dropdown_trigger(api, order_list, list_w - 134, 8, 126, UI.PAGE.ACTION_H, "All professions", function()
                UI.open_filter(api, profession_filter.button, "All professions", view.order_professions, view.order_profession, 130, function(value)
                    view.order_profession = value
                    view.order_offset, view.order_selected, view.order_reagent_offset = 0, nil, 0
                    on_action("orders_refresh")
                end, Crafts.labels)
            end)
            for i = 1, ORDER_ROWS do
                local row = make_button(api, order_list, list_w - 16, 56, "", "GameFontNormalSmall", function()
                    view.order_selected = order_rows[i].id
                    view.order_reagent_offset = 0
                    on_action("orders_refresh")
                end)
                Client.method(row.button, "SetPoint", "TOPLEFT", order_list, "TOPLEFT", 6, -36 - (i - 1) * 58)
                Client.method(row.label, "ClearAllPoints")
                row.icon = Client.safe_icon_texture(row.button, "ARTWORK")
                Client.method(row.icon, "SetPoint", "LEFT", row.button, "LEFT", 5, 0)
                Client.method(row.icon, "SetSize", 26, 26)
                Client.method(row.label, "SetPoint", "TOPLEFT", row.button, "TOPLEFT", 36, -7)
                Client.method(row.label, "SetWidth", list_w - 58)
                Client.method(row.label, "SetJustifyH", "LEFT")
                Client.method(row.label, "SetWordWrap", false)
                row.status = make_font(api, row.button, "GameFontDisableSmall", "LEFT")
                Client.method(row.status, "SetPoint", "TOPLEFT", row.button, "TOPLEFT", 36, -39)
                Client.method(row.status, "SetWidth", 98)
                Client.method(row.status, "SetWordWrap", false)
                row.customer = make_font(api, row.button, "GameFontHighlightSmall", "LEFT")
                Client.method(row.customer, "SetPoint", "TOPLEFT", row.button, "TOPLEFT", 36, -23)
                Client.method(row.customer, "SetWidth", 88)
                Client.method(row.customer, "SetWordWrap", false)
                row.time = make_font(api, row.button, "GameFontHighlightSmall", "RIGHT")
                Client.method(row.time, "SetPoint", "TOPRIGHT", row.button, "TOPRIGHT", -5, -23)
                Client.method(row.time, "SetWidth", 32)
                Client.method(row.time, "SetWordWrap", false)
                order_rows[i] = row
            end
            Client.method(order_list, "EnableMouseWheel", true)
            Client.method(order_list, "SetScript", "OnMouseWheel", function(_, delta)
                view.order_offset = math.max(0, (view.order_offset or 0) - (delta > 0 and 1 or -1))
                on_action("orders_refresh")
            end)

            local order_list_scroll = make_scrollbar(api, order_list, 36, ORDER_ROWS * 58)
            local browse_recipes = make_button(api, order_card, 130, UI.PAGE.ACTION_H, "Browse recipes", "GameFontNormalSmall", function()
                on_action("orders_browse_recipes")
            end)
            local icon_box = Client.create_frame(api, "Frame", nil, order_card)
            Client.method(icon_box, "SetPoint", "TOPLEFT", order_card, "TOPLEFT", 12, -12)
            Client.method(icon_box, "SetSize", 38, 38)
            local icon_bg = Client.safe_color_texture(icon_box, "BACKGROUND", unpack(C.dark))
            Client.method(icon_bg, "SetAllPoints", icon_box)
            local icon_border = add_border(icon_box, Client.channels(C.line, 0.85, 1))
            local order_icon = Client.safe_icon_texture(icon_box, "ARTWORK")
            Client.method(order_icon, "SetPoint", "TOPLEFT", icon_box, "TOPLEFT", 1, -1)
            Client.method(order_icon, "SetSize", 36, 36)
            local function card_text(font, x, y, width, justify)
                local f = make_font(api, order_card, font, justify or "LEFT")
                Client.method(f, "SetPoint", "TOPLEFT", order_card, "TOPLEFT", x, y)
                Client.method(f, "SetWidth", width)
                Client.method(f, "SetWordWrap", false)
                return f
            end
            local order_title = card_text("GameFontNormal", 58, -13, 185)
            local order_quantity = card_text("GameFontNormalSmall", 247, -15, 30, "RIGHT")
            lp_paint(order_quantity, C.count)
            -- The state of the order is a plain colored word under the title, left of the profession.
            local badge = Client.create_frame(api, "Frame", nil, order_card)
            Client.method(badge, "SetPoint", "TOPLEFT", order_card, "TOPLEFT", 58, -32)
            Client.method(badge, "SetSize", 60, 16)
            local badge_text = make_font(api, badge, "GameFontHighlightSmall", "LEFT")
            Client.method(badge_text, "SetPoint", "LEFT", badge, "LEFT", 0, 0)
            local profession = make_font(api, order_card, "GameFontDisableSmall", "LEFT")
            Client.method(profession, "SetPoint", "LEFT", badge, "RIGHT", 8, 0)
            Client.method(profession, "SetPoint", "RIGHT", order_card, "RIGHT", -12, 0)
            Client.method(profession, "SetWordWrap", false)
            local dividers = {}
            for _, y in ipairs({-58, -116}) do
                local line = UI.make_line(order_card, "h", 1, C.rule, "ARTWORK", 0.70)
                if line then
                    Client.method(line, "SetPoint", "TOPLEFT", order_card, "TOPLEFT", 12, y)
                    Client.method(line, "SetWidth", detail_w - 24)
                    dividers[#dividers + 1] = line
                end
            end
            -- One fact, one slot: a muted uppercase label, then the value.
            local grid = {}
            for i, spec in ipairs({{"Requester",12,-66,66}, {"Time left",160,-66,62}, {"Crafter",12,-82,66}, {"Order type",160,-82,62}, {"Materials",12,-98,66}}) do
                local label = card_text("GameFontDisableSmall", spec[2], spec[3], spec[4])
                Client.method(label, "SetText", spec[1])
                lp_paint(label, C.muted)
                local value = card_text("GameFontHighlightSmall", (i == 2 or i == 4) and 224 or 82, spec[3], i == 5 and 195 or (i == 2 or i == 4) and 53 or 74)
                grid[i] = {label = label, value = value}
            end
            local reagent_heading = card_text("GameFontDisableSmall", 12, -123, 150)
            local provided_heading = card_text("GameFontDisableSmall", detail_w - 124, -123, 112, "RIGHT")
            Client.method(provided_heading, "SetText", "Provided by")
            local reagent_empty = card_text("GameFontHighlightSmall", 12, -138, detail_w - 24)
            Client.method(reagent_empty, "SetText", "Reagent list is not available.")
            Client.safe_text_color(reagent_empty, unpack(C.mut))
            local reagent_rows = {}
            for i = 1, 4 do
                local row = Client.create_frame(api, "Frame", nil, order_card)
                Client.method(row, "SetPoint", "TOPLEFT", order_card, "TOPLEFT", 12, -138 - (i - 1) * 19)
                Client.method(row, "SetSize", detail_w - 24, 18)
                local box = Client.create_frame(api, "Frame", nil, row)
                Client.method(box, "SetPoint", "LEFT", row, "LEFT", 0, 0)
                Client.method(box, "SetSize", 16, 16)
                local border = add_border(box, Client.channels(C.line, 0.85, 1))
                local icon = Client.safe_icon_texture(box, "ARTWORK")
                Client.method(icon, "SetPoint", "TOPLEFT", box, "TOPLEFT", 1, -1)
                Client.method(icon, "SetSize", 14, 14)
                local function part(x, width, justify)
                    local f = make_font(api, row, "GameFontHighlightSmall", justify)
                    Client.method(f, "SetPoint", "LEFT", row, "LEFT", x, UI.label_drop(f))
                    Client.method(f, "SetWidth", width)
                    Client.method(f, "SetWordWrap", false)
                    return f
                end
                local entry = {frame=row, icon=icon, border=border, count=part(20,26,"RIGHT"), name=part(50,detail_w - 180,"LEFT"), marker=part(detail_w - 120,96,"RIGHT")}
                Client.method(row, "EnableMouse", true)
                Client.method(row, "SetScript", "OnEnter", function(self) if entry.item_id then Client.show_item_tooltip(api, self, entry.item_id) end end)
                Client.method(row, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
                reagent_rows[i] = entry
            end
            local note_label = card_text("GameFontDisableSmall", 12, -202, 66)
            Client.method(note_label, "SetText", "Note")
            lp_paint(note_label, C.muted)
            local note = card_text("GameFontHighlightSmall", 82, -202, math.min(560, detail_w - 94))
            Client.method(note, "SetHeight", 24)
            Client.method(note, "SetJustifyV", "TOP")
            Client.method(note, "SetWordWrap", true)
            Client.method(note, "SetMaxLines", 2)
            local note_hover = Client.create_frame(api, "Frame", nil, order_card)
            Client.method(note_hover, "SetPoint", "TOPLEFT", order_card, "TOPLEFT", 12, -202)
            Client.method(note_hover, "SetSize", detail_w - 24, 24)
            Client.method(note_hover, "EnableMouse", true)
            Client.method(note_hover, "SetScript", "OnEnter", function(self)
                local tip = api.GameTooltip
                Client.method(tip, "SetOwner", self, "ANCHOR_TOP")
                Client.method(tip, "SetText", note_hover.text or "", Client.channels(C.ink, true))
                Client.method(tip, "Show")
            end)
            Client.method(note_hover, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
            local order_status_line = make_font(api, order_card, "GameFontHighlightSmall", "LEFT")
            Client.method(order_status_line, "SetPoint", "BOTTOMLEFT", order_card, "BOTTOMLEFT", 12, 64)
            Client.method(order_status_line, "SetWidth", detail_w - 24)
            Client.method(order_status_line, "SetWordWrap", false)
            local order_empty_title = card_text("GameFontNormal", 24, -110, detail_w - 48, "CENTER")
            Client.method(order_empty_title, "SetText", "No order selected")
            local order_empty_body = card_text("GameFontHighlightSmall", 24, -130, detail_w - 48, "CENTER")
            Client.method(order_empty_body, "SetWordWrap", true)
            Client.method(browse_recipes.button, "SetPoint", "TOP", order_empty_body, "BOTTOM", 0, -24)
            Client.method(order_card, "EnableMouseWheel", true)
            Client.method(order_card, "SetScript", "OnMouseWheel", function(_, delta)
                view.order_reagent_offset = math.max(0, (view.order_reagent_offset or 0) - (delta > 0 and 1 or -1))
                on_action("orders_refresh")
            end)
            local order_feedback = make_font(api, orders_panel, "GameFontHighlightSmall", "LEFT")
            Client.method(order_feedback, "SetPoint", "TOPLEFT", orders_panel, "TOPLEFT", 0, -UI.PAGE.BOX_END - UI.PAGE.FOOT)
            Client.method(order_feedback, "SetWidth", inner_w)
            Client.method(order_feedback, "SetWordWrap", false)
            local function order_target()
                if view.order_selected == view.order_rendered and view.order_scope == view.order_rendered_scope then
                    return view.order_target
                end
            end
            local order_actions = {}
            for op, label in pairs({claim = "Claim", ready = "Mark ready", complete = "Complete", cancel = "Cancel", release = "Release"}) do
                local action = op
                local function send()
                    on_action("orders_queue", {op = action, order_id = view.order_selected})
                end
                local b = make_button(api, order_card, 112, UI.PAGE.ACTION_H, label, "GameFontNormalSmall", send)
                if action == "cancel" or action == "release" then
                    make_confirm(api, b, send, {right = true, keep = "Keep it",
                        text = action == "cancel" and "Cancel order" or "Release order",
                        key = order_target})
                end
                Client.method(b.button, "SetPoint", (op == "cancel" or op == "release") and "BOTTOMLEFT" or "BOTTOMRIGHT", order_card, (op == "cancel" or op == "release") and "BOTTOMLEFT" or "BOTTOMRIGHT", (op == "cancel" or op == "release") and 12 or -12, 30)
                if op ~= "cancel" and op ~= "release" then UI.set_primary(b) end
                order_actions[op] = b
            end
            -- A finished request can leave My requests. It is hidden on this PC only.
            local order_remove = make_button(api, order_card, 112, UI.PAGE.ACTION_H, "Remove", "GameFontNormalSmall")
            make_confirm(api, order_remove, function() on_action("orders_hide", view.order_selected) end, {right = true, key = order_target})
            Client.method(order_remove.button, "SetPoint", "BOTTOMLEFT", order_card, "BOTTOMLEFT", 12, 30)
            -- Every action above sends its change with a reload, so one line under the button row says so.
            -- The caution stands under its button: Cancel and Release are at the left, the other actions share the right slot.
            local order_reload_note = make_reload_note(api, order_card, "left")
            Client.method(order_reload_note.frame, "SetPoint", "BOTTOMLEFT", order_card, "BOTTOMLEFT", 12, 12)
            local order_reload_note_right = make_reload_note(api, order_card, "right")
            place_reload_note(order_reload_note_right, order_actions.claim.button, "right")
            style_craft_control(order_remove, false, false)
            local order_ui = {icon_box=icon_box, order_icon=order_icon, icon_border=icon_border, order_title=order_title, order_quantity=order_quantity, badge=badge, badge_text=badge_text, profession=profession, grid=grid, reagent_heading=reagent_heading, provided_heading=provided_heading, reagent_empty=reagent_empty, reagent_rows=reagent_rows, note=note, note_label=note_label, note_hover=note_hover, order_status_line=order_status_line, empty_title=order_empty_title, empty_body=order_empty_body, dividers=dividers}
            orders_bag = {
                panel = orders_panel, status = orders_status, waiting = orders_waiting, paste = orders_paste,
                import = orders_import, hint = orders_hint, back_advanced = back_advanced,
                unlinked_title = unlinked_title, unlinked_body = unlinked_body, unlinked_note = unlinked_note,
                scope_buttons = scope_buttons, order_rows = order_rows, order_list = order_list, order_list_scroll = order_list_scroll, order_card = order_card,
                create_order = create_order, profession = profession_filter,
                order_count = order_count, order_none = order_none, order_columns = order_columns, browse_recipes = browse_recipes,
                order_feedback = order_feedback, order_actions = order_actions, order_remove = order_remove, order_ui = order_ui,
                reload_note = order_reload_note, reload_note_right = order_reload_note_right, reload_button = reload_button, reload_button_note = reload_button_note,
            }
            return orders_bag
        end
        function lazy.create_form()
            if not create_form then
                create_form = build_order_request_form(api, lazy.orders().panel, inner_w, on_action, function() return view end)
            end
            return create_form
        end
        function lazy.crafts()
            if not crafts_panel then
                crafts_panel = build_crafts_panel(api, frame, pad, inner_w, on_action)
                crafts_panel.back_orders = make_button(api, crafts_panel.panel, 52, 24, "Back", "GameFontNormalSmall", function()
                    on_action("open_orders")
                end)
                Client.method(crafts_panel.back_orders.button, "SetPoint", "RIGHT", crafts_panel.box, "LEFT", -UI.PAGE.GAP, 0)
                request_button = make_button(api, crafts_panel.detail_pane, 114, UI.PAGE.ACTION_H, "Request order", "GameFontNormalSmall", function()
                    local ref = crafts_panel.hero_ref
                    if ref.recipe and ref.profession then
                        view.order_recipe = ref.profession .. ":" .. Crafts.recipe_key(ref.recipe)
                        view.order_recipe_name = ref.recipe.recipe_name
                        view.order_recipe_data, view.order_crafters = ref.recipe, ref.crafters
                        view.order_paste = false
                        lazy.create_form().reset()
                        on_action("orders_create_open")
                    end
                end)
                Client.method(request_button.button, "SetPoint", "BOTTOMRIGHT", crafts_panel.detail_pane, "BOTTOMRIGHT", -8, 6)
                UI.set_primary(request_button)
                view.crafts_panel = crafts_panel
                if view.craft_query and view.craft_query ~= "" and Client.method(crafts_panel.box, "GetText") ~= view.craft_query then
                    Client.method(crafts_panel.box, "SetText", view.craft_query)
                end
            end
            return crafts_panel
        end

        UI.kit.register(api, frame, "hub")
        UI.kit.dismissible(api, frame, function() on_action("close") end)
        Client.method(frame, "Hide")

        view = {
            close_btn = close_btn,
            header_cfg_btn = header_cfg_btn,
            end_raid_btn = end_raid_btn,
            frame = frame,
            proxy_open = false,
            records_open = false,
            standings_open = false,
            history_open = false,
            standings_ledger = "ordinary",
            standings_scroll = 0,
            history_scroll = 0,
            history_me = false,
            history_query = "",
            history_ledger = "all",
            drawer_scroll = 0,
            guide_open = false,
            settings_open = false,
            crafts_open = false,
            orders_open = false,
            calendar_open = false,
            passport_open = false,
            directory_open = false,
            sub = nil,
            strip = strip,
            strip_right = 0,
            rail_bottom = 48,
            sidebar = sidebar,
            rail_marks_ui = {
                loot = {badge = loot_badge, text = loot_badge_text},
                strategy = {badge = strategy_badge, text = strategy_badge_text},
                passport = {dot = passport_dot},
                orders = {badge = order_badge, text = order_badge_text},
            },
            craft_query = "",
            craft_mode = "recipes",
            craft_browse_all = false,
            craft_sort = "name",
            craft_online_only = false,
            craft_menu_query = "",
            craft_category_scroll = 0,
            craft_detail_scroll = 0,
            craft_scroll = 0,
            settings = { button = settings_btn },
            details_scroll = 0,
            records_scroll = 0,
            guide_topic = 1,
            reassign_offline_btn = reassign_offline_btn,
            guide_btn = guide_btn,
            set_header_title = function(_, text)
                Client.method(header_section, "SetText", text or "")
            end,
            set_scale_listener = function(_, fn)
                scale_listener = fn
            end,
            takeover_btn = takeover_btn,
            details_panel = details_panel,
            details_up_btn = details_up_btn,
            details_down_btn = details_down_btn,
            claimant_rows = claimant_rows,
            queue_buttons = queue_buttons,
            version_fs = version_fs, version_button = version_button,
            footer_status = footer_status,
            exit_demo_btn = exit_demo_btn,
            outcome_fs = outcome_fs,
            hint_fs = hint_fs,
            takeover_panel = takeover_panel,
            empty_panel = empty_panel,
            empty_title = empty_title,
            idle = {place = place_empty, rows = recent_rows, ref = idle_ref, scrollbar = idle_scrollbar, strip = idle_strip,
                links = {link_standings, link_history}, head = recent_head, chip = recent_chip, chip_text = recent_chip_text},
            idle_scroll = 0,
            trade = trade,
            loot_panel = loot_panel,
        }

        local update_strip = Client.create_frame(api, "Frame", nil, frame)
        Client.method(update_strip, "SetPoint", "TOPLEFT", frame, "BOTTOMLEFT", 0, 1)
        Client.method(update_strip, "SetPoint", "TOPRIGHT", frame, "BOTTOMRIGHT", 0, 1)
        Client.method(update_strip, "SetHeight", 26)
        Client.method(update_strip, "EnableMouse", true)
        local update_bg = Client.safe_color_texture(update_strip, "BACKGROUND", Client.channels(C.dark, 0.96))
        if update_bg then Client.method(update_bg, "SetAllPoints", update_strip) end
        add_border(update_strip, unpack(C.line))
        local update_text = make_font(api, update_strip, "GameFontHighlightSmall", "LEFT")
        Client.method(update_text, "SetPoint", "LEFT", update_strip, "LEFT", 14, 0)
        Client.method(update_text, "SetWidth", w - 40)
        Client.safe_text_color(update_text, unpack(C.ink))
        local dismiss = make_button(api, update_strip, 18, 18, "x", "GameFontHighlightSmall", function()
            view.update_dismissed = view.last_extra and view.last_extra.newer_version
            view:render(view.last_state, view.last_extra)
        end)
        Client.method(dismiss.button, "SetPoint", "RIGHT", update_strip, "RIGHT", -6, 0)
        set_bg_color(dismiss.bg, Client.channels(C.black, 0))
        set_border_color(dismiss.border, Client.channels(C.black, 0))
        Client.safe_text_color(dismiss.label, unpack(C.mut))
        view.update_strip = update_strip
        view.update_text = update_text
        view.update_dismiss_button = dismiss.button
        Client.method(update_strip, "Hide")

        local function reset_menu_filters(self)
            self.craft_menu_query = ""
            if not crafts_panel then return end
            for _, fbox in ipairs({crafts_panel.prof_filter_box or false, crafts_panel.cat_filter_box or false, crafts_panel.sort_filter_box or false}) do
                if fbox then
                    Client.method(fbox, "ClearFocus")
                    if Client.method(fbox, "GetText") ~= "" then
                        Client.method(fbox, "SetText", "")
                    end
                end
            end
        end

        function view:show() Client.method(frame, "Show") end
        function view:hide()
            claimant_rows.confirm.pending = nil
            if crafts_panel then crafts_panel.scroll_rows = nil end
            self.craft_menu = nil
            reset_menu_filters(self)
            if crafts_panel and crafts_panel.cancel_search then crafts_panel.cancel_search() end
            if crafts_panel then Client.method(crafts_panel.box, "ClearFocus") end
            if history_page and history_page.box then Client.method(history_page.box, "ClearFocus") end
            Client.method(frame, "Hide")
        end
        function view:set_craft_query(query, sync_box)
            query = Crafts.scan_text(query, 120) or ""
            if self.craft_query ~= query then
                self.craft_query, self.craft_scroll = query, 0
                self.craft_menu = nil
                reset_menu_filters(self)
            end
            if crafts_panel and sync_box ~= false and Client.method(crafts_panel.box, "GetText") ~= query then
                Client.method(crafts_panel.box, "SetText", query)
            end
        end
        function view:close_craft_menu()
            self.craft_menu = nil
            reset_menu_filters(self)
        end
        local function reset_craft_scroll(self)
            self:close_craft_menu()
            self.craft_scroll = 0
            self.craft_detail_scroll = 0
        end
        function view:toggle_craft_menu(which)
            if self.craft_menu == which then
                self:close_craft_menu()
            elseif which == "profession" or which == "category" or which == "sort" then
                reset_menu_filters(self)
                self.craft_menu = which
                if which == "category" then self.craft_category_scroll = 0 end
            end
        end
        function view:set_craft_menu_query(query)
            query = Crafts.scan_text(query, 64) or ""
            if self.craft_menu_query ~= query then
                self.craft_menu_query = query
                self.craft_category_scroll = 0
            end
        end
        function view:commit_craft_menu()
            if not crafts_panel then return end
            local kind = crafts_panel.menu_commit_kind
            local value = crafts_panel.menu_commit_value
            if kind == "profession" then
                self:select_craft_filter(value == nil and 0 or value)
            elseif kind == "category" then
                self:select_craft_category(value == nil and 0 or value)
            elseif kind == "sort" and value then
                self:set_craft_sort(value)
            else
                self:close_craft_menu()
            end
        end
        function view:select_craft_filter(code)
            if code == nil or code == 0 then
                self.craft_profession = nil
                self.craft_browse_all = false
            elseif Crafts.labels[code] then
                self.craft_profession = code
            end
            self.craft_category = nil
            self.craft_detail_profession = self.craft_profession
            self.craft_category_scroll = 0
            reset_craft_scroll(self)
        end
        function view:select_craft_category(category)
            if category == nil or category == 0 or category == "" then
                self.craft_category = nil
            elseif type(category) == "string" then
                self.craft_category = category
            end
            reset_craft_scroll(self)
        end
        function view:set_craft_sort(sort_mode)
            if sort_mode == "name" or sort_mode == "crafters" or sort_mode == "skill" then
                self.craft_sort = sort_mode
                self:close_craft_menu()
                self.craft_scroll = 0
            end
        end
        function view:toggle_craft_online()
            self.craft_online_only = not self.craft_online_only
            reset_craft_scroll(self)
        end
        function view:set_craft_mode(mode)
            if mode == "recipes" or mode == "crafters" then
                self.craft_mode = mode
                self.craft_browse_all = mode == "recipes"
                reset_craft_scroll(self)
                self.craft_selected = nil
                self.craft_detail_profession = nil
            end
        end
        function view:open_craft_profession(code, has_recipes)
            if code and Crafts.labels[code] then
                self.craft_profession = code
                self.craft_category = nil
                self.craft_mode = has_recipes and "recipes" or "crafters"
                self.craft_browse_all = false
                self.craft_detail_profession = code
                self.craft_selected = nil
                reset_craft_scroll(self)
            end
        end
        function view:open_craft_landing_action(which)
            if which == "all_recipes" then
                self.craft_mode = "recipes"
                self.craft_browse_all = true
                self.craft_online_only = false
            elseif which == "online_crafters" then
                self.craft_mode = "crafters"
                self.craft_online_only = true
                self.craft_browse_all = false
            elseif which == "crafters" then
                self.craft_mode = "crafters"
                self.craft_online_only = false
                self.craft_browse_all = false
            else
                return
            end
            self.craft_selected = nil
            self.craft_detail_profession = nil
            reset_craft_scroll(self)
        end
        function view:select_craft_item(key)
            if type(key) == "string" then
                self.craft_selected = key
                self.craft_detail_profession = nil
                self:close_craft_menu()
                self.craft_detail_scroll = 0
            end
        end
        function view:select_craft_detail_profession(code)
            if code and Crafts.labels[code] then
                self.craft_detail_profession = code
                self.craft_detail_scroll = 0
                self:close_craft_menu()
            end
        end
        function view:open_craft_recipe(recipe_key, profession)
            self.craft_mode = "recipes"
            self.craft_browse_all = false
            if profession and Crafts.labels[profession] then
                self.craft_profession = profession
            end
            self.craft_category = nil
            self.craft_selected = recipe_key
            self:close_craft_menu()
            self.craft_detail_scroll = 0
        end
        function view:clear_craft_search()
            self:set_craft_query("")
            self.craft_profession = nil
            self.craft_category = nil
            self.craft_sort = "name"
            self.craft_online_only = false
            self.craft_category_scroll = 0
            self.craft_mode = "recipes"
            self.craft_browse_all = false
            reset_craft_scroll(self)
            self.craft_selected = nil
            self.craft_detail_profession = nil
        end
        function view:is_shown() return Client.method(frame, "IsShown") == true end
        function view:restore_position(prefs)
            Client.method(frame, "ClearAllPoints")
            Client.method(frame, "SetPoint", prefs.point, api.UIParent, prefs.point, prefs.x, prefs.y)
        end
        function view:restore_scale(scale)
            saved_scale = scale
            apply_scale(false)
        end

        function view:render_craft_menus(session, now, characters, demo)
            render_crafts(api, self, session, now, characters, demo, true)
        end

        function view:scroll_crafts(delta)
            local offset = math.min(self.craft_scroll_max or 0, math.max(0, self.craft_scroll + delta))
            local menu = self.craft_menu
            self.craft_menu = nil
            if not menu and offset == self.craft_scroll then return true end
            self.craft_scroll = offset
            if menu or not crafts_panel or not crafts_panel.scroll_rows then return false end
            render_craft_list(api, self, crafts_panel, crafts_panel.scroll_rows, "recipes", true, false)
            return true
        end

        function view:render_crafts_panel(state, extra, _has_records)
            Client.method(crafts_btn.button, extra.craft_available and "Enable" or "Disable")
            if self.crafts_open and not self.sub then
                local cp = lazy.crafts()
                Client.method(self.settings.panel, "Hide")
                Client.method(guide_panel and guide_panel.panel, "Hide")
                Client.method(records_panel and records_panel.panel, "Hide")
                Client.method(takeover_panel, "Hide")
                Client.method(empty_panel, "Hide")
                set_scroll_page(loot_panel, false)
                local collecting = state.role == "deciding" and extra.claim_summary ~= nil and extra.claim_summary.status == "open"
                if not collecting then set_scroll_page(collect_bag.panel, false) end
                if (cp.in_collection == true) ~= collecting then
                    cp.in_collection = collecting
                    Client.method(cp.panel, "ClearAllPoints")
                    Client.method(cp.panel, "SetParent", collecting and collect_bag.ensure().panel or frame)
                    if not collecting then
                        Client.method(cp.panel, "SetPoint", "TOPLEFT", frame, "TOPLEFT", content_x, -UI.PAGE.TOP)
                    end
                end
                render_crafts(api, self, extra.craft_session, extra.now, state.data and state.data.characters,
                    extra.run_mode == "demo_lm" or extra.run_mode == "demo_raider")
                Client.method(cp.back_orders.button, self.order_recipe_browse and "Show" or "Hide")
                local online_x = -(UI.PAGE.HEAD_RIGHT + 128 + UI.PAGE.GAP + (self.order_recipe_browse and 58 or 0))
                local head_y = cp.in_collection and 0 or UI.PAGE.HEAD_ACTION_OFF
                if cp._online_x ~= online_x or cp._head_y ~= head_y then
                    cp._online_x, cp._head_y = online_x, head_y
                    Client.method(cp.online_btn.button, "ClearAllPoints")
                    Client.method(cp.online_btn.button, "SetPoint", "TOPRIGHT", cp.panel, "TOPRIGHT", online_x, head_y)
                    Client.method(cp.box, "ClearAllPoints")
                    Client.method(cp.box, "SetPoint", "TOPRIGHT", cp.panel, "TOPRIGHT", -UI.PAGE.HEAD_RIGHT, head_y)
                end
                Client.method(request_button.button, cp.hero_ref.recipe and "Show" or "Hide")
                return not collecting
            end
            self.craft_menu = nil
            if crafts_panel then
                crafts_panel.scroll_rows = nil
                crafts_panel.search_buf = nil
            end
            Client.method(crafts_panel and crafts_panel.panel, "Hide")
        end

        -- A click on a member of Standings opens History with that name in the search box.
        function view:open_member_history(name)
            self.standings_open, self.history_open, self.sub = false, true, nil
            self.history_me, self.history_ledger, self.history_query = false, "all", name
            reset_history_view()
            redraw()
        end

        -- Standings and History use the same area of the hub.
        function view:render_ledger_pages(state, extra)
            local show_standings = self.standings_open and not self.sub
            local show_history = self.history_open and not self.sub
            if not show_standings then Client.method(standings_page and standings_page.panel, "Hide") end
            if not show_history then
                Client.method(history_page and history_page.panel, "Hide")
                if history_page and history_page.box then Client.method(history_page.box, "ClearFocus") end
            end
            if not (show_standings or show_history) then return false end
            for _, other in ipairs({crafts_panel, self.settings, guide_panel, records_panel, calendar_panel, orders_bag}) do
                Client.method(other and other.panel, "Hide")
            end
            for _, other in ipairs({takeover_panel, empty_panel}) do Client.method(other, "Hide") end
            set_scroll_page(collect_bag.panel, false)
            set_scroll_page(loot_panel, false)

            local page_h = (Client.method(frame, "GetHeight") or UI.MIN_MAIN_HEIGHT) - UI.PAGE.TITLED - UI.PAGE.BOTTOM
            if show_standings then
                LP.render_standings(lazy.standings(), api, self, state, extra, page_h)
            else
                LP.render_history(lazy.history(), api, self, state, extra, page_h)
            end
            return true
        end

        function view:render_calendar_panel(_state, extra)
            if not self.calendar_open or self.sub then
                Client.method(calendar_panel and calendar_panel.panel, "Hide")
                return false
            end
            local cal = lazy.calendar()
            Client.method(crafts_panel and crafts_panel.panel, "Hide")
            Client.method(self.settings.panel, "Hide")
            Client.method(guide_panel and guide_panel.panel, "Hide")
            Client.method(records_panel and records_panel.panel, "Hide")
            Client.method(takeover_panel, "Hide")
            Client.method(empty_panel, "Hide")
            set_scroll_page(collect_bag.panel, false)
            set_scroll_page(loot_panel, false)
            Client.method(orders_bag and orders_bag.panel, "Hide")
            self.calendar_view = self.calendar_view or (extra.ui_prefs and extra.ui_prefs.calendar_view) or "list"
            render_calendar_panel(api, cal, self, extra)

            return true
        end

        function view:render_orders_panel(state, extra)
            if self.orders_open or self.order_create then
                local ord = lazy.orders()
                local orders_panel, orders_status, orders_waiting, orders_paste = ord.panel, ord.status, ord.waiting, ord.paste
                local orders_import, orders_hint, back_advanced = ord.import, ord.hint, ord.back_advanced
                local unlinked_title, unlinked_body, unlinked_note = ord.unlinked_title, ord.unlinked_body, ord.unlinked_note
                local scope_buttons, order_rows, order_list, order_card = ord.scope_buttons, ord.order_rows, ord.order_list, ord.order_card
                local order_count, order_none, order_columns, browse_recipes = ord.order_count, ord.order_none, ord.order_columns, ord.browse_recipes
                local reload_button, reload_button_note, order_reload_note, order_reload_note_right = ord.reload_button, ord.reload_button_note, ord.reload_note, ord.reload_note_right
                local order_feedback, order_actions, order_remove, order_ui = ord.order_feedback, ord.order_actions, ord.order_remove, ord.order_ui
                Client.method(crafts_panel and crafts_panel.panel, "Hide")
                Client.method(self.settings.panel, "Hide")
                Client.method(guide_panel and guide_panel.panel, "Hide")
                Client.method(records_panel and records_panel.panel, "Hide")
                Client.method(takeover_panel, "Hide")
                Client.method(empty_panel, "Hide")
                set_scroll_page(collect_bag.panel, false)
                set_scroll_page(loot_panel, false)
                local orders = extra.orders
                local snapshot = extra.orders_snapshot or (orders and orders.snapshot)
                local pending = orders and #orders.queue or 0
                local age = snapshot and snapshot.refreshed_at and extra.now and math.max(0, extra.now - snapshot.refreshed_at)
                -- The freshness slot at the right edge of the status row, and the status sentence at the left.
                local status
                local stale = false
                if not orders then status = "Orders are not available."
                elseif not orders.binding_id then status = ""
                elseif not snapshot then status = "Waiting for order updates."
                elseif snapshot.from_guild then status = "From guild (not yet synced)"
                elseif age then status, stale = LP.age_text(age)
                else status = "Orders loaded" end
                local sync_hint = pending > 0 and (pending .. (pending == 1 and " change not sent yet." or " changes not sent yet.")) or ""
                if sync_hint == "" and extra.reload_hint then sync_hint = extra.reload_hint end
                if sync_hint == "" and snapshot and snapshot.partial then sync_hint = "Partial list." end
                local creating = self.order_create
                local paste = not creating and self.order_paste
                local unlinked = not creating and not paste and (not orders or not orders.binding_id)
                local browsing = not creating and not paste and not unlinked
                if paste then status = orders and orders.binding_id and "Import by hand" or "Link by hand" end
                Client.method(orders_status, "SetText", status)
                lp_paint(orders_status, stale and C.warn or C.muted)
                local show_reload = (stale and browsing) == true
                self.orders_reload_shown = show_reload
                self._orders_status, self._orders_waiting, self._orders_panel = orders_status, orders_waiting, orders_panel
                local orders_box_end = show_reload and (UI.PAGE.BOX_END - 8) or UI.PAGE.BOX_END
                if self._orders_box_end ~= orders_box_end then
                    self._orders_box_end = orders_box_end
                    Client.method(order_list, "SetHeight", orders_box_end - ORDERS_TOP)
                    Client.method(order_card, "SetHeight", orders_box_end - ORDERS_TOP)
                end
                UI.place_freshness(orders_panel, orders_status, reload_button, reload_button_note, show_reload)
                Client.method(orders_waiting, "SetWidth", inner_w)
                Client.method(orders_waiting, "SetText", sync_hint)
                Client.method(orders_status, creating and "Hide" or "Show")
                Client.method(orders_waiting, (creating or paste or unlinked) and "Hide" or "Show")
                Client.method(back_advanced.button, paste and "Show" or "Hide")
                for _, widget in ipairs({unlinked_title, unlinked_body, unlinked_note}) do Client.method(widget, unlinked and "Show" or "Hide") end
                Client.method(unlinked_note, "SetText", extra.orders_hint or ((extra.orders_pending or 0) > 0 and (extra.orders_pending .. ((extra.orders_pending == 1) and " request is saved. It is sent when the link finishes." or " requests are saved. They are sent when the link finishes.")) or ""))
                Client.method(orders_paste, paste and "Show" or "Hide")
                Client.method(orders_import.button, paste and "Show" or "Hide")
                Client.method(orders_hint, paste and "Show" or "Hide")
                Client.method(orders_hint, "SetText", extra.orders_hint or (orders and orders.binding_id and "Only needed to get orders without a reload.\n1. On your PC, run: qm-installer orders export-string\n2. Copy the text that it prints.\n3. Paste it below and select Import." or "Only needed when the Tiger app cannot link this account.\nThe steps are in Settings > Advanced.\nPaste the text that the installer printed below, then select Import."))
                for i, b in ipairs(scope_buttons) do
                    Client.method(b.button, browsing and "Show" or "Hide")
                    style_choice_button(b, "segment", (self.order_scope or "available") == order_scopes[i])
                end
                Client.method(ord.create_order.button, browsing and "Show" or "Hide")
                Client.method(order_list, browsing and "Show" or "Hide")
                Client.method(order_card, browsing and "Show" or "Hide")
                Client.method(order_feedback, browsing and "Show" or "Hide")
                if creating or create_form then
                    lazy.create_form().render(creating, orders and orders.binding_id, extra.orders_hint)
                end
                if browsing then
                    local scope = self.order_scope or "available"
                    local rows, queued, hidden = {}, {}, {}
                    for _, id in ipairs(orders and type(orders.hidden) == "table" and orders.hidden or {}) do hidden[id] = true end
                    local finished = {cancelled = true, expired = true, completed = true}
                    local function shown(scope_name, row) return scope_name ~= "requested" or not (hidden[row.order_id] and finished[row.state]) end
                    for _, row in ipairs(snapshot and snapshot[scope] or {}) do if shown(scope, row) then rows[#rows + 1] = row end end
                    for index, command in ipairs(orders and orders.queue or {}) do
                        if type(command) ~= "table" then
                            if scope == "requested" then
                                rows[#rows + 1] = {order_id = "damaged-" .. index, recipe_name = "Damaged request", quantity = 1,
                                    materials = "none", state = "pending", pending = true, damaged = true}
                            end
                        elseif type(command.order_id) == "string" then queued[command.order_id] = command end
                        if type(command) == "table" and scope == "requested" and command.op == "create" then
                            local valid = type(command.recipe) == "string" and command.recipe ~= ""
                                and type(command.quantity) == "number" and command.quantity >= 1 and command.quantity <= 20
                                and command.quantity % 1 == 0 and order_material_labels[command.materials] ~= nil
                            local recipe = valid and extra.order_recipes and extra.order_recipes[command.recipe]
                            rows[#rows + 1] = {item_name = recipe and recipe.item_name, item_id = recipe and recipe.item_id, recipe_id = recipe and recipe.recipe_id, order_id = type(command.id) == "string" and command.id or ("damaged-" .. index), recipe_name = valid and ((recipe and recipe.recipe_name) or (self.order_recipe == command.recipe and self.order_recipe_name) or command.recipe) or "Damaged request",
                                profession = valid and command.recipe:match("^([^:]+):") or nil,
                                quantity = valid and command.quantity or 1, materials = valid and command.materials or "none",
                                state = "pending", pending = true, damaged = not valid}
                        end
                    end
                    for i, b in ipairs(scope_buttons) do
                        local count = 0
                        for _, row in ipairs(snapshot and snapshot[order_scopes[i]] or {}) do if shown(order_scopes[i], row) then count = count + 1 end end
                        if order_scopes[i] == "requested" then
                            for _, command in ipairs(orders and orders.queue or {}) do if type(command) ~= "table" or command.op == "create" then count = count + 1 end end
                        end
                        UI.fit_tab(b, LP.counted(scope_labels[i], count, true))
                    end
                    local codes, present = {}, {}
                    for _, row in ipairs(rows) do
                        local code = row.profession
                        if Crafts.labels[code] and not present[code] then
                            codes[#codes + 1], present[code] = code, true
                        end
                    end
                    table.sort(codes, function(a, b) return Crafts.labels[a] < Crafts.labels[b] end)
                    local filter = self.order_profession
                    if #codes < 2 or not present[filter] then filter = nil end
                    self.order_profession, self.order_professions = filter, codes
                    if filter then
                        local matches = {}
                        for _, row in ipairs(rows) do
                            if row.profession == filter then matches[#matches + 1] = row end
                        end
                        rows = matches
                    end
                    Client.method(ord.profession.button, #codes > 1 and "Show" or "Hide")
                    Client.method(ord.profession.label, "SetText", Crafts.labels[filter] or "All professions")
                    self.order_offset = math.min(self.order_offset or 0, math.max(0, #rows - ORDER_ROWS))
                    local offset = self.order_offset
                    local selected = rows[offset + 1]
                    for _, row in ipairs(rows) do if row.order_id == self.order_selected then selected = row end end
                    if self.order_selected ~= (selected and selected.order_id) then self.order_reagent_offset = 0 end
                    self.order_selected = selected and selected.order_id
                    local function member_name(id, name)
                        if type(name) == "string" and name ~= "" then return UI.player_name(name):gsub("|", "||") end
                        local fallback
                        local data = extra.orders_data or state.data
                        for _, character in ipairs(data and data.characters or {}) do
                            if id and tostring(character.member_id) == tostring(id) and type(character.name) == "string" and character.name ~= "" then
                                if character.main then return UI.player_name(character.name):gsub("|", "||") end
                                fallback = fallback or character.name
                            end
                        end
                        return fallback and UI.player_name(fallback):gsub("|", "||") or "Unknown"
                    end
                    local function time_left(row)
                        if row.pending or finished[row.state] or not row.expires_at or row.expires_at == 0 or not extra.now then return "" end
                        local left = math.max(0, row.expires_at - extra.now)
                    return left >= 86400 and (math.floor(left / 86400) .. " d") or (left < 3600 and "<1 h" or math.floor(left / 3600) .. " h")
                    end
                    for i, button in ipairs(order_rows) do
                        local row = rows[offset + i]
                        button.id = row and row.order_id
                        if row then
                            set_recipe_icon_display(api, button.icon, nil, {item_id = row.item_id, item_name = row.item_name, recipe_id = row.recipe_id})
                            local raw_name = (row.item_name and row.item_name ~= "" and row.item_name or row.recipe_name or "")
                            if raw_name:match("^[%w_]+:%d+$") or raw_name == "" then
                                raw_name = (Crafts.labels[row.profession] or "Unknown") .. " recipe"
                            end
                            raw_name = raw_name:gsub("|", "||")
                            local suffix = row.damaged and "" or (" " .. LP.CODE.count .. "x" .. row.quantity .. "|r")
                            local max_label_w = 192 - 58
                            local display_name = UI.calendar_clamp_text(raw_name, function(candidate)
                                Client.method(button.label, "SetText", candidate .. suffix)
                                return ((Client.method(button.label, "GetUnboundedStringWidth") or Client.method(button.label, "GetStringWidth") or 0) * 1.07) <= max_label_w
                            end)
                            Client.method(button.label, "SetText", display_name .. suffix)
                            local tag = status_labels[row.state] or (row.pending and "Syncing") or row.state
                            Client.method(button.status, "SetText", tostring(tag or ""))
                            lp_paint(button.status, ORDER_STATE_COLOR[(row.pending or queued[row.order_id]) and "pending" or row.state] or C.body)
                            local customer = row.pending and "You" or member_name(row.requester_id, row.requester_name)
                            if scope == "requested" and not row.pending then
                                customer = row.crafter_name and member_name(row.crafter_id, row.crafter_name)
                                    or row.crafter_id and row.crafter_id ~= "" and member_name(row.crafter_id) or "Not claimed"
                            end
                            Client.method(button.customer, "SetText", customer)
                            lp_paint(button.customer, C.muted)
                            Client.method(button.time, "SetText", time_left(row))
                            local terminal = finished[row.state]
                            Client.method(button.icon, "SetAlpha", terminal and 0.55 or 1)
                            style_choice_button(button, "row", row == selected)
                            if terminal then lp_paint(button.label, C.mut) end
                        end
                        Client.method(button.button, row and "Show" or "Hide")
                    end
                    update_scrollbar(ord.order_list_scroll, offset, ORDER_ROWS, #rows)
                    Client.method(order_count, "SetText", #rows > ORDER_ROWS and ((offset + 1) .. "-" .. math.min(offset + ORDER_ROWS, #rows) .. " of " .. #rows) or "")
                    Client.method(order_none, "SetText", #rows > 0 and "" or (scope == "available" and "No open orders. Guild requests appear here after the next guild data update." or scope == "requested" and "No requests yet" or "No claims yet"))
                    for _, heading in ipairs(order_columns) do Client.method(heading, #rows > 0 and "Show" or "Hide") end
                    Client.method(browse_recipes.button, scope == "requested" and #rows == 0 and "Show" or "Hide")
                    local function order_name(row)
                        local name = row.item_name and row.item_name ~= "" and row.item_name or row.recipe_name or ""
                        if name:match("^[%w_]+:%d+$") or name == "" then
                            name = (Crafts.labels[row.profession] or "Unknown") .. " recipe"
                        end
                        return name:gsub("|", "||")
                    end
                    local has_selected = selected ~= nil
                    for _, f in ipairs({order_ui.icon_box, order_ui.order_title, order_ui.order_quantity, order_ui.badge, order_ui.profession, order_ui.reagent_heading, order_ui.dividers[1], order_ui.dividers[2]}) do Client.method(f, has_selected and "Show" or "Hide") end
                    for _, cell in ipairs(order_ui.grid) do
                        Client.method(cell.label, has_selected and "Show" or "Hide")
                        Client.method(cell.value, has_selected and "Show" or "Hide")
                    end
                    Client.method(order_ui.empty_title, has_selected and "Hide" or "Show")
                    Client.method(order_ui.empty_body, has_selected and "Hide" or "Show")
                    Client.method(order_ui.empty_body, "SetText", scope == "available" and "Open guild orders appear here after the next guild data update." or scope == "mine" and "Claim an order in Available to see it here." or "Request an order from the Professions browser.")
                    lp_paint(order_ui.empty_title, C.title)
                    lp_paint(order_ui.empty_body, C.muted)
                    local reagents, has_note = nil, false
                    if selected then
                        local recipe = {item_id=selected.item_id, item_name=selected.item_name, recipe_id=selected.recipe_id}
                        set_recipe_icon_display(api, order_ui.order_icon, order_ui.icon_border, recipe)
                        Client.method(order_ui.order_title, "SetText", order_name(selected))
                        local r,g,b = recipe_display_rgb(api, recipe)
                        Client.safe_text_color(order_ui.order_title, r,g,b)
                        Client.method(order_ui.order_quantity, "SetText", selected.damaged and "" or "x" .. tostring(selected.quantity))
                        local notice = selected.notice
                        local notice_states = {claim = "claimed", release = "open", ready = "ready", complete = "completed", cancel = "cancelled"}
                        local notice_words = {claim = "Claimed by ", release = "Released by ", ready = "Marked ready by ", complete = "Completed by ", cancel = "Cancelled by "}
                        local badge_state = notice and (notice_states[notice.action] or selected.state) or selected.state
                        local color = ORDER_STATE_COLOR[(selected.pending or queued[selected.order_id] or notice) and "pending" or badge_state] or C.warn
                        Client.method(order_ui.badge_text, "SetText", status_labels[badge_state] or "Pending")
                        Client.method(order_ui.badge, "SetWidth", math.max(44, math.min(96, (Client.method(order_ui.badge_text, "GetStringWidth") or 46) + 4)))
                        lp_paint(order_ui.badge_text, color)
                        Client.method(order_ui.profession, "SetText", Crafts.labels[selected.profession] or selected.profession or "")
                        local requester = selected.pending and "You" or member_name(selected.requester_id, selected.requester_name)
                        local crafter = notice and (notice.action == "claim" or notice.action == "ready") and tostring(notice.actor or "Unknown"):gsub("|", "||") or notice and notice.action == "release" and "Not claimed" or ((selected.crafter_id and selected.crafter_id ~= "") and member_name(selected.crafter_id, selected.crafter_name)) or ((selected.target_member_id and selected.target_member_id ~= "") and member_name(selected.target_member_id, selected.target_name)) or "Not claimed"
                        local personal = selected.target_member_id and selected.target_member_id ~= ""
                        local materials = selected.materials == "have" and (scope == "requested" and "You provide all" or "Customer provides all") or selected.materials == "partial" and (scope == "requested" and "You provide some" or "Customer provides some") or (scope == "mine" and "You provide all" or "Crafter provides all")
                        local left = time_left(selected)
                        local values = {requester, left, crafter, personal and "Personal" or "Guild", materials}
                        for i, cell in ipairs(order_ui.grid) do
                            Client.method(cell.value, "SetText", values[i])
                            lp_paint(cell.value, C.head_text)
                        end
                        if crafter == "Not claimed" then lp_paint(order_ui.grid[3].value, C.muted) end
                        if notice and (notice.action == "claim" or notice.action == "ready") then lp_paint(order_ui.grid[3].value, C.warn) end
                        if left ~= "" and selected.expires_at and extra.now and selected.expires_at - extra.now < 86400 then lp_paint(order_ui.grid[2].value, C.warn) end
                        for _, f in ipairs({order_ui.grid[2].label, order_ui.grid[2].value}) do Client.method(f, left ~= "" and "Show" or "Hide") end
                        if selected.damaged then for _, i in ipairs({1,3}) do Client.method(order_ui.grid[i].label, "Hide"); Client.method(order_ui.grid[i].value, "Hide") end end
                        reagents = selected.reagents or selected.recipe_id and Client.get_recipe_reagents(api, selected.recipe_id) or nil
                        has_note = type(selected.note) == "string" and selected.note ~= ""
                        Client.method(order_ui.note, "SetText", has_note and selected.note:gsub("|", "||") or "")
                        order_ui.note_hover.text = selected.note
                        local waiting = selected.pending or queued[selected.order_id]
                        local text = self.order_sending and "Sending..." or waiting and "Waiting for sync" or notice and ((notice_words[notice.action] or "Changed by ") .. tostring(notice.actor or "Unknown"):gsub("|", "||") .. " (waiting for sync)") or selected.damaged and "Cannot send this request. Create a new one."
                        if not text then
                            if selected.state == "open" then text = scope == "available" and "" or scope == "requested" and (personal and ("Waiting for " .. crafter .. " to claim.") or "Waiting for a crafter.") or ""
                            elseif selected.state == "claimed" then text = scope == "mine" and "Craft the item, then select Mark ready." or scope == "requested" and (crafter .. " is working on this order.") or ""
                            elseif selected.state == "ready" then text = scope == "mine" and ("Waiting for " .. requester .. " to complete.") or scope == "requested" and ("Ready. Trade with " .. crafter .. ", then click Complete.") or ""
                            elseif selected.state == "completed" then text = "Order completed."
                            elseif selected.state == "cancelled" then text = scope == "requested" and "You cancelled this order." or "The requester cancelled this order."
                            elseif selected.state == "expired" then text = "Expired before completion." end
                        end
                        Client.method(order_ui.order_status_line, "SetText", text or "")
                        local terminal = finished[selected.state]
                        lp_paint(order_ui.order_status_line, (waiting or notice or self.order_sending) and C.warn or terminal and C.muted or C.body)
                    end
                    local n = reagents and #reagents or 0
                    local visible = has_note and 3 or 4
                    self.order_reagent_offset = math.min(self.order_reagent_offset or 0, math.max(0, n - visible))
                    local ro = self.order_reagent_offset
                    Client.method(order_ui.reagent_heading, "SetText", n > visible and ("Reagents  " .. (ro + 1) .. "-" .. math.min(ro + visible, n) .. " of " .. n) or "Reagents")
                    Client.method(order_ui.provided_heading, has_selected and n > 0 and "Show" or "Hide")
                    Client.method(order_ui.reagent_empty, has_selected and n == 0 and "Show" or "Hide")
                    Client.method(order_ui.note, has_selected and has_note and "Show" or "Hide")
                    Client.method(order_ui.note_label, has_selected and has_note and "Show" or "Hide")
                    Client.method(order_ui.note_hover, has_selected and has_note and "Show" or "Hide")
                    Client.method(order_ui.order_status_line, has_selected and "Show" or "Hide")
                    for i, entry in ipairs(order_ui.reagent_rows) do
                        local reg = reagents and i <= visible and reagents[ro + i]
                        Client.method(entry.frame, reg and "Show" or "Hide")
                        if reg then
                            entry.item_id = reg.item_id
                            Client.method(entry.icon, "SetTexture", reg.icon or "Interface\\Icons\\INV_Misc_QuestionMark")
                            local r,g,b = Client.channels(C.line)
                            if reg.quality and reg.quality >= 2 then r,g,b = quality_rgb(reg.quality); set_border_color(entry.border,r*0.72,g*0.72,b*0.72,0.85) else set_border_color(entry.border,r,g,b,0.85); r,g,b=Client.channels(C.ink) end
                            Client.safe_text_color(entry.name,r,g,b)
                            Client.method(entry.count, "SetText", tostring((tonumber(reg.count) or 0) * selected.quantity) .. "x")
                            Client.method(entry.name, "SetText", tostring(reg.name):gsub("|", "||"))
                            local marker = selected.materials == "partial" and "Not specified" or selected.materials == "have" and (scope == "requested" and "You provide" or "Customer provides") or (scope == "mine" and "You provide" or "Crafter provides")
                            Client.method(entry.marker, "SetText", marker)
                            if marker == "You provide" then Client.safe_text_color(entry.marker, unpack(C.warn)) elseif marker == "Not specified" then lp_paint(entry.marker, C.muted) else Client.safe_text_color(entry.marker, unpack(C.mut)) end
                        end
                    end
                    local receipt = orders and orders.receipts and orders.receipts[#orders.receipts]
                    if receipt and hidden[receipt.order_id] then receipt = nil end
                    local feedback = ""
                    if receipt then
                        local name = receipt.recipe or "order"
                        for _, scope_name in ipairs(order_scopes) do
                            for _, row in ipairs(snapshot and snapshot[scope_name] or {}) do
                                if row.order_id == receipt.order_id then name = row.item_name and row.item_name ~= "" and row.item_name or row.recipe_name end
                            end
                        end
                        local reasons = {not_paired="account is not linked", queue_full="too many changes are waiting", invalid_command="order details are invalid", order_pending="a change is waiting for sync", sequence_exhausted="queue cannot accept more changes", wrong_state=receipt.op == "release" and "order is no longer claimed" or "order state changed", key_conflict="request conflicts with an earlier request", command_changed="request changed before sync", expired="order expired", not_member="member is not in the guild", not_a_member="member is not in the guild", target_not_a_member="crafter is not in the guild", cannot_target_self="you cannot select yourself", recipe_not_found="recipe was not found", recipe_ambiguous="recipe is not unique", unknown_order="order was not found", not_visible="order is not available", stale="order is out of date", already_claimed="order was already claimed", cannot_claim_own="you cannot claim your own order", not_the_crafter="you are not the crafter", not_the_requester="you are not the customer", not_owned="order belongs to another member", binding_changed="account link changed"}
                        local action = ({create="Create", claim="Claim", ready="Mark ready", complete="Complete", cancel="Cancel", release="Release"})[receipt.op] or "Order"
                        local outcome = receipt.outcome == "applied" and "accepted" or receipt.outcome == "refused" and "refused" or "not confirmed"
                        feedback = action .. " " .. outcome .. ": " .. tostring(name):gsub("|", "||")
                        if receipt.reason and receipt.reason ~= "" then feedback = feedback .. " (" .. (reasons[receipt.reason] or "check the order and try again") .. ")" end
                        lp_paint(order_feedback, receipt.outcome == "applied" and C.ok or receipt.outcome == "refused" and C.fail or C.warn)
                    end
                    Client.method(order_feedback, "SetText", feedback)
                    Client.method(orders_waiting, feedback == "" and "Show" or "Hide")
                    local waiting = selected and (selected.pending or queued[selected.order_id])
                    self.order_rendered, self.order_rendered_scope = self.order_selected, self.order_scope
                    self.order_target = selected and not waiting and table.concat({
                        selected.order_id, selected.state, scope, tostring(snapshot and snapshot.revision)}, "/") or nil
                    local reload_left, reload_right = false, false
                    for op, b in pairs(order_actions) do
                        local allowed = selected and ((op == "claim" and scope == "available" and selected.state == "open")
                            or (op == "ready" and scope == "mine" and selected.state == "claimed")
                            or (op == "complete" and scope == "requested" and selected.state == "ready")
                            or (op == "cancel" and scope == "requested" and (selected.state == "open" or selected.state == "claimed")))
                        if op == "release" then allowed = selected and scope == "mine" and selected.state == "claimed" end
                        if b.confirm then b.confirm.refresh() end
                        Client.method(b.button, allowed and not waiting and "Show" or "Hide")
                        if allowed and not waiting then
                            if op == "cancel" or op == "release" then reload_left = true else reload_right = true end
                        end
                    end
                    local demo = extra.run_mode == "demo_lm" or extra.run_mode == "demo_raider"
                    -- One line is enough when both sides have an action: it stays under the main one at the right.
                    Client.method(order_reload_note.frame, reload_left and not reload_right and not demo and "Show" or "Hide")
                    Client.method(order_reload_note_right.frame, reload_right and not demo and "Show" or "Hide")
                    Client.method(order_remove.button, selected and scope == "requested" and finished[selected.state] and not waiting and "Show" or "Hide")
                    order_remove.confirm.refresh()
                end
                Client.method(orders_panel, "Show")

                return true
            end
            Client.method(orders_bag and orders_bag.panel, "Hide")
        end

        function view:tick_collecting(rem)
            if not collect_bag.panel then return end
            rem = tonumber(rem) or 0
            if self._collect_rem == rem then return end
            self._collect_rem = rem
            Client.method(collect_bag.secs_fs, "SetText", tostring(rem) .. "s")
            lp_paint(collect_bag.secs_fs, UI.loot_tone(rem))
            UI.burn(collect_bag.bar_fill, inner_w, rem / 30, UI.loot_tone(rem))
        end

        function view:render_news_dot(db)
            local seen = db and db.whats_new_seen
            local unread = seen == nil or (Rule.is_update_version(seen) and Rule.is_newer_version(UI.WHATS_NEW.version, seen))
            if news_dot then Client.method(news_dot, unread and "Show" or "Hide") end
        end

        function view:render(state, extra)
            local active_raid = state and state.role == "deciding" and state.chain_walk and not state.chain_walk.ended and state.data and state.data.raid
            local show_end = active_raid and not self.sub
                and not (self.overview_open or self.strategy_open or self.checks_open or self.groups_open or self.recap_open
                    or self.orders_open or self.order_create or self.crafts_open or self.calendar_open or self.settings_open
                    or self.guide_open or self.standings_open or self.history_open or self.records_open
                    or self.passport_open or self.directory_open)
            self.end_raid_btn:set_raid(show_end and active_raid or nil)
            extra = extra or {}
            local trade = self.trade
            if trade.slot then
                local names
                if extra.run_mode == "live" then names = Store.trade_recipients(state, trade.slot, extra.now)
                elseif state.role == "demo" then
                    local selected = Store.loot_master_view(state, extra.now, extra).selected
                    names = selected and selected.action and selected.action.names
                end
                local other_page = self.settings_open or self.guide_open or self.records_open or self.crafts_open
                    or self.orders_open or self.order_create or self.calendar_open or self.strategy_open or self.checks_open
                    or self.recap_open or self.groups_open or self.overview_open or self.standings_open or self.history_open
                    or self.passport_open or self.directory_open or self.sub ~= nil
                if other_page or (extra.claim_summary and extra.claim_summary.status == "open") then names = nil end
                trade:update(state, names, state.selected_slot_key)
            end
            self.last_state = state
            self.last_extra = extra
            self:render_news_dot(extra.module_db)
            -- The newer version comes from the version session of the addon (it outlives a reset and the demo).
            local newer = extra.newer_version
            if newer and self.update_dismissed ~= newer then
                Client.method(update_text, "SetText", "Tiger Team addon " .. newer .. " is available at " .. LP.CODE.accent .. "tigerteam.gg/addon|r")
                Client.method(update_strip, "Show")
                -- The strip hangs 25 px below the frame: widen the clamp so that it stays on the screen.
                Client.method(frame, "SetClampRectInsets", 0, 0, 0, -25)
            else
                Client.method(update_strip, "Hide")
                Client.method(frame, "SetClampRectInsets", 0, 0, 0, 0)
            end

            local dry_run = extra.run_mode == "live_test"
            local practice = extra.practice_loot
            local demo = state.role == "demo" or state.role == "demo_raider"
            local footer_status = self.footer_status
            local exit_demo_btn = self.exit_demo_btn
            local exit_text = dry_run and "Exit dry run" or demo and "Exit demo" or practice and "Exit practice"
            local status = dry_run and "Dry Run (Test)" or practice and "Practice loot on. Uncommon or better. No loot records"
                or footer_status_text(state, extra.now)
            Client.method(footer_status, "SetText", status)
            if dry_run or practice then
                Client.safe_text_color(footer_status, unpack(C.accent))
            else
                Client.safe_text_color(footer_status, unpack(C.mut))
            end
            exit_session_action = practice and not demo and "practice_exit" or "demo_exit"
            Client.method(exit_demo_btn.label, "SetText", exit_text or "")
            local show_exit = exit_text and not (dry_run and self.settings_open)
            Client.method(exit_demo_btn.button, show_exit and "Show" or "Hide")
            -- The longer texts ("Exit practice") take the place of the version.
            local version_shown = not show_exit or demo
            Client.method(self.version_fs, version_shown and "Show" or "Hide")
            Client.method(self.version_button, version_shown and "Show" or "Hide")
            Client.method(exit_demo_btn.button, "SetWidth", demo and 58 or 100)

            -- Rule 24: show read-only Records tab on Drops only when Data.lua provided records.
            local records = type(state.records) == "table" and state.records or {}
            if #records == 0 then
                self.records_open = false
            end
            if self.strategy_open and (self.settings_open or self.guide_open or self.records_open or self.crafts_open or self.orders_open or self.order_create or self.calendar_open or self.passport_open or self.directory_open) then
                self.strategy_open = false
            end
            if (not self.strategy_open or self.sub) and self.strategy_panel then Client.method(self.strategy_panel, "Hide") end
            if self.checks_open and (self.settings_open or self.guide_open or self.records_open or self.crafts_open or self.orders_open or self.order_create or self.calendar_open or self.strategy_open or self.passport_open or self.directory_open) then
                self.checks_open = false
            end
            if (not self.checks_open or self.sub) and self.checks_panel then Client.method(self.checks_panel, "Hide") end
            if self.recap_open and (self.settings_open or self.guide_open or self.records_open or self.crafts_open or self.orders_open or self.order_create or self.calendar_open or self.strategy_open or self.checks_open or self.passport_open or self.directory_open) then
                self.recap_open = false
            end
            if (not self.recap_open or self.sub) and self.recap_panel then Client.method(self.recap_panel, "Hide") end
            if self.groups_open and (self.settings_open or self.guide_open or self.records_open or self.crafts_open or self.orders_open or self.order_create or self.calendar_open or self.strategy_open or self.checks_open or self.recap_open or self.passport_open or self.directory_open) then
                self.groups_open = false
            end
            if (not self.groups_open or self.sub) and self.groups_panel then Client.method(self.groups_panel, "Hide") end
            if self.overview_open and (self.settings_open or self.guide_open or self.records_open or self.crafts_open or self.orders_open or self.order_create or self.calendar_open or self.strategy_open or self.checks_open or self.recap_open or self.groups_open or self.passport_open or self.directory_open) then
                self.overview_open = false
            end
            if (not self.overview_open or self.sub) and self.overview_panel then Client.method(self.overview_panel, "Hide") end
            if self.passport_open and (self.settings_open or self.guide_open or self.records_open or self.crafts_open or self.orders_open or self.order_create or self.calendar_open or self.strategy_open or self.checks_open or self.recap_open or self.groups_open or self.overview_open or self.standings_open or self.history_open or self.directory_open) then
                self.passport_open = false
            end
            if self.directory_open and (self.settings_open or self.guide_open or self.records_open or self.crafts_open or self.orders_open or self.order_create or self.calendar_open or self.strategy_open or self.checks_open or self.recap_open or self.groups_open or self.overview_open or self.standings_open or self.history_open or self.passport_open) then
                self.directory_open = false
            end
            if not self.sub and self.sub_panel then Client.method(self.sub_panel, "Hide") end
            render_sidebar(self, #records, extra.craft_available, extra.orders, extra.orders_available_count, Store.module_enabled(extra.module_db, "strategy"),
                Store.module_enabled(extra.module_db, "pull_check") or Store.module_enabled(extra.module_db, "gear_check"),
                Store.module_enabled(extra.module_db, "recap"), Store.module_enabled(extra.module_db, "groups") and extra.raid_lead_view,
                extra.run_mode == "demo_lm" or extra.run_mode == "demo_raider", extra)
            Client.method(footer_status, self.loot_active and "Show" or "Hide")

            if self:render_ledger_pages(state, extra) then return end
            if self:render_calendar_panel(state, extra) then return end
            if self:render_orders_panel(state, extra) then return end
            if self:render_crafts_panel(state, extra, #records > 0) then return end

            local settings = self.settings
            -- A Raid Tools or folded HubPages view fills the content area.
            if self.strategy_open or self.checks_open or self.recap_open or self.groups_open or self.overview_open
                or self.passport_open or self.directory_open or self.sub then
                Client.method(settings.panel, "Hide")
                Client.method(self.guide_panel and self.guide_panel.panel, "Hide")
                Client.method(self.records_panel and self.records_panel.panel, "Hide")
                Client.method(takeover_panel, "Hide")
                Client.method(empty_panel, "Hide")
                set_scroll_page(collect_bag.panel, false)
                set_scroll_page(loot_panel, false)

                return
            end
            if self.settings_open then
                lazy.settings()
                Client.method(self.guide_panel and self.guide_panel.panel, "Hide")
                Client.method(self.records_panel and self.records_panel.panel, "Hide")
                Client.method(takeover_panel, "Hide")
                Client.method(empty_panel, "Hide")
                set_scroll_page(collect_bag.panel, false)
                set_scroll_page(loot_panel, false)
                settings.render(extra.ui_prefs or state.db.ui, extra, self.settings_advanced, state.db.install_id, self.settings_tab, active_raid)

                return
            end
            Client.method(settings.panel, "Hide")

            if self.guide_open then
                local gp = lazy.guide()
                Client.method(self.records_panel and self.records_panel.panel, "Hide")
                Client.method(takeover_panel, "Hide")
                Client.method(empty_panel, "Hide")
                set_scroll_page(collect_bag.panel, false)
                set_scroll_page(loot_panel, false)
                local target_section = self.guide_section or UI.default_guide_section(state)
                local topic, resolved_id = render_guide_panel(gp, state, target_section, self.guide_topic)
                self.guide_topic = topic
                self.guide_section = resolved_id

                return
            end
            Client.method(self.guide_panel and self.guide_panel.panel, "Hide")

            if self.records_open and #records > 0 then
                local rp = lazy.records()
                Client.method(takeover_panel, "Hide")
                Client.method(empty_panel, "Hide")
                set_scroll_page(collect_bag.panel, false)
                set_scroll_page(loot_panel, false)

                local page_h = (Client.method(frame, "GetHeight") or UI.MIN_MAIN_HEIGHT) - UI.PAGE.TITLED - UI.PAGE.BOTTOM
                self.records_scroll = render_records_panel(rp, records, self.records_scroll, inner_w, page_h)
                return
            end
            Client.method(self.records_panel and self.records_panel.panel, "Hide")

            -- State 1: Stand-in loot master takeover prompt.
            if state.can_take_over then
                Client.method(takeover_note, "SetText", takeover_btn:refresh(state, extra.now))
                Client.method(takeover_panel, "Show")
                Client.method(empty_panel, "Hide")
                set_scroll_page(collect_bag.panel, false)
                set_scroll_page(loot_panel, false)

                return
            end
            Client.method(takeover_panel, "Hide")

            -- State 2: Loot master live collecting claims window.
            local summary = extra.claim_summary
            if not summary and state.claim_window and state.claim_window.status == "open" then
                summary = Store.claim_window_summary(state, extra.now)
            end
            if summary and summary.status == "open" and (state.role == "deciding" or state.role == "demo") then
                local cb = collect_bag.ensure()
                Client.method(empty_panel, "Hide")
                set_scroll_page(loot_panel, false)
                set_scroll_page(cb.panel, true)

                local rem = tonumber(summary.remaining_sec) or 0
                self._collect_rem = rem
                if cb.hero then
                    Client.method(cb.hero.value, "SetText", tostring(#summary.items))
                    Client.method(cb.hero.label, "SetText", #summary.items == 1 and "item open" or "items open")
                end
                Client.method(cb.secs_fs, "SetText", tostring(rem) .. "s")
                lp_paint(cb.secs_fs, UI.loot_tone(rem))
                local wf = tonumber(summary.waiting_for) or 0
                if wf > 0 then
                    Client.method(cb.wait_fs, "SetText", "Waiting for " .. tostring(wf) .. (wf == 1 and " answer" or " answers"))
                else
                    Client.method(cb.wait_fs, "SetText", "All addon answers are in.")
                end
                UI.burn(cb.bar_fill, inner_w - 16, rem / 30, UI.loot_tone(rem))

                local visible_items = math.min(#summary.items, UI.COLLECT_MAX)
                -- The proxy drawer targets the picked item of the batch, or the first one.
                local target_item = summary.items[1]
                for i = 1, visible_items do
                    if summary.items[i].slot_key == state.selected_slot_key then target_item = summary.items[i]; break end
                end
                local target_slot_key = target_item and target_item.slot_key or nil
                for i = 1, UI.COLLECT_MAX do
                    local row = cb.rows[i]
                    local it = summary.items[i]
                    if it then
                        row.slot_key = it.slot_key
                        local qr, qg, qb = quality_rgb(it.quality)
                        set_icon_display(api, row.icon, it.item_id, it.name, it.quality, it.icon)
                        set_border_color(row.icon_border, qr, qg, qb, 1)
                        Client.method(row.name, "SetText", short_text(it.name, 32) .. (it.prized and "\n" .. LP.CODE.mut .. "Prized|r" or ""))
                        Client.safe_text_color(row.name, qr, qg, qb, 1)
                        Client.method(row.b_need.label, "SetText", LP.claim_counted("Need", it.main_count))
                        Client.method(row.b_off.label, "SetText", LP.claim_counted("Offspec", it.offspec_count))
                        if it.lm_unusable then
                            Client.method(row.b_need.button, "Hide")
                            Client.method(row.b_off.button, "Hide")
                            Client.method(row.b_pass.button, "Hide")
                        else
                            Client.method(row.b_need.button, "Show")
                            Client.method(row.b_off.button, "Show")
                            Client.method(row.b_pass.button, "Show")
                            style_choice_button(row.b_need, "main", it.lm_claim == "main")
                            style_choice_button(row.b_off, "offspec", it.lm_claim == "offspec")
                            style_choice_button(row.b_pass, "pass", it.lm_claim == "pass")
                        end
                        local proxy_pick = self.proxy_open and #summary.items > 1 and #(summary.proxy_candidates or {}) > 0
                        if proxy_pick then
                            Client.method(row.b_pick.button, "Show")
                            style_choice_button(row.b_pick, "main", it.slot_key == target_slot_key)
                        else
                            Client.method(row.b_pick.button, "Hide")
                        end
                        Client.method(row.frame, "Show")
                    else
                        row.slot_key = nil
                        Client.method(row.frame, "Hide")
                    end
                end

                local actions_y = COLLECT_ROWS_Y + visible_items * 48 + 4
                Client.method(cb.actions, "ClearAllPoints")
                Client.method(cb.actions, "SetPoint", "TOPLEFT", cb.well, "TOPLEFT", 8, -actions_y)
                if cb.well then Client.method(cb.well, "SetHeight", actions_y + 36) end

                local proxies = summary.proxy_candidates or {}
                local proxy_h = 0
                if #proxies > 0 then
                    style_choice_button(cb.proxy_toggle_btn, "segment", self.proxy_open)
                    Client.method(cb.proxy_toggle_btn.button, "Show")

                    if self.proxy_open then
                        collect_bag.ensure_proxy()
                        local target_sk = target_slot_key
                        local target_name = target_item and target_item.name or ""
                        Client.method(cb.proxy_help, "SetText", "Proxy for " .. short_text(target_name, 26) .. ":")
                        local shown_p = math.min(#proxies, UI.PROXY_MAX)
                        proxy_h = 28 + shown_p * 26
                        Client.method(cb.proxy_panel, "ClearAllPoints")
                        Client.method(cb.proxy_panel, "SetPoint", "TOPLEFT", cb.panel, "TOPLEFT", 1, -(actions_y + 39))
                        Client.method(cb.proxy_panel, "SetHeight", proxy_h)
                        for i = 1, UI.PROXY_MAX do
                            local pr = cb.proxy_rows[i]
                            local cand = proxies[i]
                            if cand and target_sk then
                                pr.slot_key = target_sk
                                pr.player_name = cand.name
                                local tag = cand.old_addon and " (old addon)" or cand.online and "" or " (offline)"
                                Client.method(pr.name, "SetText", short_text(UI.player_name(cand.name), math.max(8, 28 - #tag)) .. tag)
                                local cur = cand.choices and cand.choices[target_sk] or nil
                                style_choice_button(pr.b_need, "main", cur == "main")
                                style_choice_button(pr.b_off, "offspec", cur == "offspec")
                                style_choice_button(pr.b_pass, "pass", cur == "pass")
                                Client.method(pr.frame, "Show")
                            else
                                pr.slot_key = nil
                                pr.player_name = nil
                                Client.method(pr.frame, "Hide")
                            end
                        end
                        Client.method(cb.proxy_panel, "Show")
                    else
                        Client.method(cb.proxy_panel, "Hide")
                    end
                else
                    Client.method(cb.proxy_toggle_btn.button, "Hide")
                    Client.method(cb.proxy_panel, "Hide")
                end

                local content_h = actions_y + 38 + proxy_h + 20
                local show_crafts = self.crafts_open and self.crafts_panel and self.crafts_panel.in_collection or false
                if show_crafts then
                    Client.method(self.crafts_panel.panel, "SetPoint", "TOPLEFT", cb.panel, "TOPLEFT", 1, -content_h)
                    content_h = content_h + UI.PAGE.H
                end
                Client.method(cb.panel, "SetHeight", show_crafts and content_h or (math.max(loot_scroll_h, content_h) + 2))
                -- Move the view only when the player changes pages. Keep wheel input on refresh.
                if cb.showing_crafts ~= show_crafts then
                    cb.showing_crafts = show_crafts
                    local scroll = cb.scroll
                    Client.method(scroll, "UpdateScrollChildRect")
                    Client.method(scroll, "SetVerticalScroll", show_crafts and content_h - UI.PAGE.H or 0)
                end
                return
            end
            set_scroll_page(collect_bag.panel, false)

            local loot = Store.loot_master_view(state, extra.now, extra)
            if loot.phase == "idle" then
                -- State 3: Waiting / no active loot.
                set_scroll_page(loot_panel, false)
                Client.method(empty_panel, "Show")
                local rw_open = Store.raider_rolls_open(state.raider_window)
                if rw_open then
                    Client.method(reopen_claim_btn.button, "Show")
                else
                    Client.method(reopen_claim_btn.button, "Hide")
                end
                local night = UI.recent_awards(state, 1000)
                local title_text, sub_text
                if state.data_invalid then
                    title_text, sub_text = "Guild data is damaged.", short_text(state.data_error_message or "Run the uploader.", 54)
                elseif state.sync_status == "synced" and state.role ~= "demo" and state.role ~= "demo_raider"
                    and not Store.has_policy_raid(state, extra.now)
                then
                    title_text, sub_text = "No active loot session.", "No scheduled raid. Optional run. Use normal free rolls."
                elseif state.mode == "raider" and state.role ~= "deciding" then
                    title_text = #night > 0 and "Waiting for the next drop." or "No loot yet tonight."
                    sub_text = "The claim window opens when a boss drops loot."
                elseif state.in_raid and state.role == "deciding" then
                    title_text, sub_text = "Ready for loot.", "Open a boss corpse to collect claims."
                elseif state.in_raid and state.role == "following" then
                    local who = state.active_lm or "the loot master"
                    title_text, sub_text = "Following " .. short_text(who, 20) .. ".", "Drops show here when loot opens."
                else
                    title_text, sub_text = "No active loot session.", "Join a raid to collect claims and decide drops."
                end
                local show_raid = Store.module_enabled(extra.module_db, "strategy") or Store.module_enabled(extra.module_db, "pull_check")
                    or Store.module_enabled(extra.module_db, "gear_check") or Store.module_enabled(extra.module_db, "recap")
                    or (Store.module_enabled(extra.module_db, "groups") and extra.raid_lead_view)
                local show_crafts = extra.craft_available ~= false
                local strip_text = extra.ledger and Ledger.strip(extra.ledger) or nil
                local hide_title = #night > 0 and (self.strip_right or 0) > 0
                local shift = strip_text and ((hide_title and rw_open) and 34 or 22)
                    or (hide_title and rw_open and 22 or 0)
                self.idle.place(#night > 0, show_raid and true or false, show_crafts, shift, hide_title, rw_open)
                if #night > 0 then
                    Client.method(empty_title, "SetText", hide_title and "" or "Tonight")
                    Client.safe_text_color(empty_title, unpack(C.ink))
                    Client.method(empty_sub, "SetText", title_text .. " " .. sub_text)
                    set_count_chip(self.idle.chip, self.idle.chip_text, tostring(#night), 20)
                    local strip = self.idle.strip
                    Client.method(strip.label, "SetText", strip_text and "Your place" or "")
                    strip.tip = strip_text and {{text = "Your place", tone = "title"}} or nil
                    for _, entry in ipairs(strip_text or {}) do
                        local fact = strip.facts[entry.name]
                        Client.method(fact[2], "SetText", entry.place)
                        strip.tip[#strip.tip + 1] = {text = string.format("%s: %s of %d. Credit %s.", Ledger.LABELS[entry.name], entry.place, entry.total, entry.credit), tone = "body"}
                    end
                    for name, fact in pairs(strip.facts) do
                        local shown = false
                        for _, entry in ipairs(strip_text or {}) do shown = shown or entry.name == name end
                        for _, widget in ipairs(fact) do Client.method(widget, shown and "Show" or "Hide") end
                    end
                    Client.method(self.idle.strip.button, strip_text and "Show" or "Hide")
                    for _, link in ipairs(self.idle.links) do Client.method(link.button, "Show") end
                    self.idle_scroll = math.max(0, math.min(self.idle_scroll or 0, #night - UI.RECENT_MAX))
                    self.idle.ref.wheel = function(delta)
                        if type(delta) ~= "number" or delta == 0 then return end
                        self.idle_scroll = (self.idle_scroll or 0) + (delta > 0 and -1 or 1)
                        self:render(self.last_state, self.last_extra)
                    end
                    local me = Client.player_name(api)
                    for i, row in ipairs(self.idle.rows) do
                        local rec = night[self.idle_scroll + i]
                        if rec then
                            local qr, qg, qb = quality_rgb(rec.quality)
                            Client.method(row.item, "SetText", short_text(rec.name or "", 40))
                            Client.safe_text_color(row.item, qr, qg, qb)
                            row.item_id = rec.item_id
                            local unclaimed = rec.status == "no_claims" and rec.unclaimed ~= false and not rec.closed_season
                            local recipient = unclaimed and rec.reported_to or rec.winner
                            local mine = not unclaimed and recipient ~= nil and (recipient == me or (extra.ledger and extra.ledger.own_name == recipient))
                            Client.method(row.bar, mine and "Show" or "Hide")
                            local tradeable = unclaimed and not rec.reported_to and extra.run_mode == "live"
                                and #Store.trade_recipients(state, rec.slot_key, extra.now) > 0
                            row.slot_key = tradeable and rec.slot_key or nil
                            Client.method(row.trade.button, tradeable and "Show" or "Hide")
                            Client.method(row.winner, "SetWidth", tradeable and 120 or 140)
                            if unclaimed then
                                Client.method(row.item, "SetText", short_text(rec.name or "", 30) .. "  #" .. tostring(rec.order or "?"))
                                Client.method(row.winner, "SetText", rec.reported_to and ("Given to " .. UI.player_name(rec.reported_to)) or "Bank / DE")
                                lp_paint(row.winner, LP.C.body)
                                Client.method(row.kind, "SetText", rec.reported_to and "No credit" or "")
                                lp_paint(row.kind, LP.C.muted)
                                Client.method(row.kind, tradeable and "Hide" or "Show")
                            else
                                Client.method(row.winner, "SetText", short_text(UI.player_name(rec.winner), 14) .. (mine and (LP.CODE.dim .. " (you)|r") or ""))
                                lp_paint_class(api, row.winner, UI.winner_class(state, extra.ledger, rec.winner))
                                local kind = rec.historical and "assigned" or rec.no_ledger and "chain" or rec.ledger == "offspec" and "offspec"
                                    or (rec.ledger == "prized" or rec.prized) and "prized" or "need"
                                local info = Ledger.KINDS[kind]
                                Client.method(row.kind, "SetText", info.label)
                                local kind_tone = (mine and (info.tone == "muted" or info.tone == "mut" or info.tone == "disabled")) and C.dim or LP.C[info.tone]
                                lp_paint(row.kind, kind_tone)
                                Client.method(row.kind, "Show")
                            end
                            for _, key in ipairs({"item", "winner", "zone"}) do Client.method(row[key], "Show") end
                        else
                            row.item_id = nil
                            row.slot_key = nil
                            Client.method(row.trade.button, "Hide")
                            for _, key in ipairs({"item", "winner", "kind", "zone", "bar"}) do Client.method(row[key], "Hide") end
                        end
                    end
                    update_scrollbar(self.idle.scrollbar, self.idle_scroll, UI.RECENT_MAX, #night, (hide_title and 50 or 78) + shift, UI.RECENT_MAX * 22)
                else
                    Client.method(empty_title, "SetText", title_text)
                    Client.method(empty_sub, "SetText", sub_text)
                end

                return
            end

            -- State 4: Decided active loot drop(s).
            Client.method(empty_panel, "Hide")
            set_scroll_page(loot_panel, true)

            local decision = loot.selected
            local selected = decision.record
            state.selected_slot_key = selected.slot_key
            if self.last_slot_key ~= selected.slot_key then
                self.last_slot_key = selected.slot_key
                self.details_scroll = 0
            end
            active_slot_ref.key = selected.slot_key
            local queue_offset = render_distribution(loot, state, extra.ledger)
            local effective_hint = decision.hint
            local exceptional = selected.status == "wrong_recipient" or selected.status == "error"
                or selected.status == "undelivered" or selected.closed_season or selected.status == "chain_pending"
                        lp_paint(outcome_fs, exceptional and C.fail or C.mut)
            Client.method(reassign_offline_btn.button, decision.can_reassign and "Show" or "Hide")
            local outcome = exceptional and decision.outcome or decision.action.kind == "trade" and decision.reason or ""
            local action_h = decision.can_reassign and 68 or effective_hint ~= "" and 38 or outcome ~= "" and 24 or 6
            Client.method(outcome_fs, "SetText", outcome)
            Client.method(action_frame, "SetHeight", action_h)
            if effective_hint ~= "" then
                Client.method(hint_fs, "SetText", short_text(effective_hint, 54))
                Client.method(hint_fs, "Show")
            else
                Client.method(hint_fs, "SetText", "")
                Client.method(hint_fs, "Hide")
            end
            -- The claimants, and the factual passes before delivery.
            local claimants = selected.ui_claimants or {}
            local can_pass = loot.details.can_pass
            local has_details = (#claimants > 0 and selected.status ~= "waiting")
            local details_h = 0

            if has_details then
                Client.method(details_title, "SetText", "Claims  " .. LP.CODE.muted .. (selected.name or "") .. "|r")
                local visible_n = math.min(#claimants, UI.DETAILS_MAX)
                local max_scroll = math.max(0, #claimants - UI.DETAILS_MAX)
                if self.details_scroll < 0 then self.details_scroll = 0 end
                if self.details_scroll > max_scroll then self.details_scroll = max_scroll end
                local scrollable = (max_scroll > 0)

                local base_help = can_pass and "Record a pass only if the player passed." or ""
                if scrollable then
                    local first_i = self.details_scroll + 1
                    local last_i = math.min(#claimants, self.details_scroll + UI.DETAILS_MAX)
                    Client.method(details_help, "SetPoint", "TOPRIGHT", details_panel, "TOPRIGHT", -96, -12)
                    Client.method(details_help, "SetWidth", inner_w - 328)
                    Client.method(details_help, "SetText", string.format("%s (%d-%d of %d)", base_help, first_i, last_i, #claimants))
                    Client.method(details_up_btn.button, "Show")
                    Client.method(details_down_btn.button, "Show")
                    if self.details_scroll > 0 then
                        Client.method(details_up_btn.button, "Enable")
                        Client.safe_text_color(details_up_btn.label, unpack(C.ink))
                    else
                        Client.method(details_up_btn.button, "Disable")
                        Client.safe_text_color(details_up_btn.label, unpack(C.mut))
                    end
                    if self.details_scroll < max_scroll then
                        Client.method(details_down_btn.button, "Enable")
                        Client.safe_text_color(details_down_btn.label, unpack(C.ink))
                    else
                        Client.method(details_down_btn.button, "Disable")
                        Client.safe_text_color(details_down_btn.label, unpack(C.mut))
                    end
                else
                    Client.method(details_help, "SetPoint", "TOPRIGHT", details_panel, "TOPRIGHT", -8, -12)
                    Client.method(details_help, "SetWidth", inner_w - 318)
                    Client.method(details_help, "SetText", base_help)
                    Client.method(details_up_btn.button, "Hide")
                    Client.method(details_down_btn.button, "Hide")
                end

                for i = 1, UI.DETAILS_MAX do
                    local row = claimant_rows[i]
                    local c = claimants[self.details_scroll + i]
                    if c then
                        row.slot_key = selected.slot_key
                        row.claimant_name = c.name
                        row.claimant = c
                        row.can_pass = loot.details.claimants[self.details_scroll + i].can_pass
                        Client.method(row.pass_btn.label, "SetText", c.passed and "Undo" or "Pass")
                        Client.method(row.pass_btn.button, row.can_pass and "Show" or "Hide")
                        Client.method(row.meta, "SetPoint", "RIGHT", row.button, "RIGHT", row.can_pass and -70 or -8, 0)
                        Client.method(row.turn, "SetPoint", "RIGHT", row.button, "RIGHT", row.can_pass and -138 or -76, 0)
                        local offline_tag = (c.online == false) and " (offline)" or ""
                        Client.method(row.name, "SetText", short_text(UI.player_name(c.name) .. offline_tag, 20))
                        local turn
                        Client.method(row.meta, "SetWidth", inner_w - 230 - (row.can_pass and 74 or 12))
                        Client.method(row.mark, c.is_winner and "Show" or "Hide")
                        local meta
                        if c.excluded then
                            meta = short_text((type(c.reason) == "string" and c.reason ~= "") and Ledger.display_reason(c.reason) or "Not eligible for loot.", 38)
                            Client.safe_text_color(row.name, unpack(C.mut))
                            Client.safe_text_color(row.meta, unpack(C.brandHover))
                        elseif c.passed then
                            meta = Store.has_factual_pass(selected, c.name) and "Passed by loot master" or "Passed on this item"
                            Client.safe_text_color(row.name, unpack(C.mut))
                            Client.safe_text_color(row.meta, unpack(C.mut))
                        elseif c.is_winner then
                            meta, turn = tostring(c.credit_text or "0"), tostring(c.turn or "-")
                            Client.safe_text_color(row.name, unpack(C.ink))
                            Client.safe_text_color(row.meta, unpack(C.ok))
                        elseif c.included then
                            meta, turn = tostring(c.credit_text or "0"), tostring(c.turn or "-")
                            Client.safe_text_color(row.name, unpack(C.ink))
                            Client.safe_text_color(row.meta, unpack(C.mut))
                        else
                            meta = short_text((type(c.reason) == "string" and c.reason ~= "") and Ledger.display_reason(c.reason) or (c.group or "outside"), 38)
                            Client.safe_text_color(row.name, unpack(C.mut))
                            Client.safe_text_color(row.meta, unpack(C.mut))
                        end
                        Client.method(row.meta, "SetText", meta)
                        if turn then Client.method(row.meta, "SetWidth", 60) end
                        if not c.excluded and not c.passed and (c.is_winner or c.included) then lp_paint_class(api, row.name, UI.winner_class(state, extra.ledger, c.name)) end
                        Client.method(row.turn, "SetText", turn and (LP.CODE.muted .. "Queue|r " .. LP.CODE.key .. turn .. "|r") or "")
                        Client.method(row.button, "Show")
                    else
                        row.slot_key = nil
                        row.claimant_name = nil
                        row.can_pass = false
                        Client.method(row.button, "Hide")
                    end
                end

                details_h = 36 + visible_n * 28
                local pending = claimant_rows.confirm.pending
                if pending and (pending.state ~= state or pending.drop ~= selected or pending.batch_id ~= selected.batch_id
                    or pending.item_id ~= selected.item_id or pending.drop_name ~= selected.name or pending.row.claimant ~= pending.claimant
                    or not pending.row.can_pass or pending.claimant.passed ~= pending.passed or pending.claimant.claim ~= pending.claim
                    or pending.claimant.excluded ~= pending.excluded or selected.status ~= pending.status) then
                    claimant_rows.confirm.pending = nil
                end
                if claimant_rows.confirm.pending then
                    Client.method(claimant_rows.confirm.text, "SetText", (claimant_rows.confirm.pending.passed and "Undo pass for " or "Pass for ") .. UI.player_name(claimant_rows.confirm.pending.name) .. " on " .. (selected.name or ""))
                    Client.method(claimant_rows.confirm.text, "SetPoint", "TOPLEFT", details_panel, "TOPLEFT", 10, -details_h)
                    Client.method(claimant_rows.confirm.no.button, "SetPoint", "TOPLEFT", details_panel, "TOPLEFT", 10, -(details_h + 50))
                    Client.method(claimant_rows.confirm.yes.button, "SetPoint", "LEFT", claimant_rows.confirm.no.button, "RIGHT", 8, 0)
                    details_h = details_h + 76
                end
                for _, widget in ipairs({claimant_rows.confirm.text, claimant_rows.confirm.yes.button, claimant_rows.confirm.no.button}) do
                    Client.method(widget, claimant_rows.confirm.pending and "Show" or "Hide")
                end
                local details_top = queue_offset + 6 + action_h
                Client.method(details_panel, "SetHeight", math.max(details_h, loot_scroll_h - details_top))
                Client.method(details_panel, "Show")
            else
                Client.method(details_panel, "Hide")
            end

            local total_h = queue_offset + 6 + action_h
                + (details_h > 0 and math.max(details_h, loot_scroll_h - (queue_offset + 6 + action_h)) or 0)
            Client.method(loot_panel, "SetHeight", math.max(loot_scroll_h, total_h) + 2)

        end

        return view
    end)

    if not ok then
        return nil, type(built) == "string" and built or "ui_build_failed"
    end
    return built
end

-- Leave a column each for Standings, the ready check and loot.
function UI.raid_window_scale(api, prefs)
    local ui = type(prefs) == "table" and prefs or (api and api.TigerQuartermasterDB and api.TigerQuartermasterDB.ui)
    local scale = ui and ui.raid_scale
    if type(scale) == "number" then return math.max(0.8, math.min(1.6, scale)) end
    local width = Client.method(api.UIParent, "GetWidth")
    return width and width > 0 and math.min(1, width / (T.panel.standings[1] + T.width.check + UI.CLAIM_WIDTH + 48)) or 1
end

local function place_loot(api, frame)
    local scale = UI.raid_window_scale(api)
    local screen_h = Client.method(api.UIParent, "GetHeight") or 768
    -- P2 upper-center: horizontally centered (x = 0), clear below Lead bar (y 96..160)
    -- and default Timers (y 176..228), and clear above the player character at screen center.
    local screen_y = math.floor(math.max(244, math.min(352, screen_h * 0.24)))
    local y_local = math.floor(screen_y / scale + 0.5)
    Client.method(frame, "SetScale", scale)
    UI.refresh_borders()
    Client.method(frame, "SetPoint", "TOP", api.UIParent, "TOP", 0, -y_local)
end

-- Keep the smooth per-frame countdown monotonic across whole-second Client.now() ticks:
-- retain the running fractional remainder unless the batch/deadline changed or drift exceeds 1s.
local function sync_countdown(prev, batch_id, closes_at, win_sec, rem_f)
    local rem_s = rem_f
    if prev and prev.batch == batch_id and prev.closes_at == closes_at and prev.window_sec == win_sec then
        if prev.rem <= rem_f and (rem_f - prev.rem) <= 1.0 then
            rem_s = prev.rem
        end
    end
    local sec = math.max(0, math.ceil(rem_s))
    local cd = prev or {}
    local prev_sec = (prev and prev.batch == batch_id and prev.closes_at == closes_at) and prev.last_sec or nil
    cd.batch, cd.closes_at, cd.window_sec, cd.rem, cd.last_sec = batch_id, closes_at, win_sec, rem_s, sec
    return cd, rem_s, sec, prev_sec
end

local function make_movable(frame)
    Client.method(frame, "EnableMouse", true)
    Client.method(frame, "SetMovable", true)
    Client.method(frame, "SetClampedToScreen", true)
    Client.method(frame, "RegisterForDrag", "LeftButton")
    Client.method(frame, "SetScript", "OnDragStart", function(self) Client.method(self, "StartMoving") end)
    Client.method(frame, "SetScript", "OnDragStop", function(self) Client.method(self, "StopMovingOrSizing") end)
end

UI.CLAIM_HEAD_H, UI.CLAIM_ROW_H, UI.CLAIM_TEXT_X, UI.CLAIM_ROW_INSET = 40, 56, 46, T.pad.rowX
local function claim_chrome(api, frame, on_action)
    local w = UI.CLAIM_WIDTH
    local pad = 16
    local inner_w = w - (pad * 2)

    Client.method(frame, "SetSize", w, 240)
    Client.method(frame, "SetFrameStrata", "DIALOG")
    make_movable(frame)
    Client.method(frame, "EnableMouseWheel", true)
    place_loot(api, frame)
    Client.method(frame, "SetToplevel", true)

    UI.kit.register(api, frame, Client.method(frame, "GetName") or "loot")
    UI.make_surface(frame)
    local crest = Client.create_frame(api, "Button", nil, frame)
    frame.qmCrest, crest.qmAction = crest, "Open addon"
    Client.method(crest, "SetSize", 24, 24)
    Client.method(crest, "SetPoint", "LEFT", frame, "TOPLEFT", 14, -UI.CLAIM_HEAD_H / 2)
    Client.method(crest, "SetScript", "OnClick", function() on_action("open_loot") end)
    LP.hover(api, crest, function() return {{text = "Open addon"}} end)
    if not add_crest(crest, 20, "CENTER", "CENTER", 0, 0) then
        local fallback = make_font(api, crest, "GameFontHighlightSmall", "CENTER")
        Client.method(fallback, "SetAllPoints", crest)
        Client.method(fallback, "SetText", "QM")
    end
    local title_fs = make_font(api, frame, "GameFontNormalLarge", "LEFT")
    Client.method(title_fs, "SetPoint", "LEFT", frame, "TOPLEFT", 44, -UI.CLAIM_HEAD_H / 2)
    Client.method(title_fs, "SetWidth", 260)
    Client.method(title_fs, "SetWordWrap", false)
    Client.safe_text_color(title_fs, unpack(C.ink))

    local timer_fs = make_font(api, frame, "GameFontNormalLarge", "RIGHT")
    Client.apply_font(timer_fs, T.type.clock)
    Client.method(timer_fs, "SetPoint", "RIGHT", frame, "TOPRIGHT", -32, -UI.CLAIM_HEAD_H / 2)
    Client.method(timer_fs, "SetWidth", 42)
    Client.safe_text_color(timer_fs, unpack(C.ok))

    -- The carved rule closes the header. While claims are open, it burns down as a 4-unit continuous countdown.
    local rule = UI.make_cut(frame, C.ink, 4)
    Client.method(rule, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad, -UI.CLAIM_HEAD_H)
    Client.method(rule, "SetWidth", inner_w)
    local bar_track = Client.create_frame(api, "Frame", nil, frame)
    Client.method(bar_track, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad, -UI.CLAIM_HEAD_H)
    Client.method(bar_track, "SetSize", inner_w, 4)
    local bar_fill = UI.make_cut(bar_track, C.ok, 4)
    Client.method(bar_fill, "SetPoint", "TOPLEFT", bar_track, "TOPLEFT", 0, 0)
    function bar_track.burn(ratio, color)
        UI.burn(bar_fill, inner_w, ratio, color)
    end
    Client.method(bar_track, "HookScript", "OnShow", function() Client.method(rule, "SetVertexColor", unpack(C.track)) end)
    Client.method(bar_track, "HookScript", "OnHide", function() Client.method(rule, "SetVertexColor", unpack(C.ink)) end)
    Client.method(rule, "SetVertexColor", unpack(C.track))
    Client.method(bar_track, "EnableMouse", true)
    LP.hover(api, bar_track, function()
        return {{text = bar_track.tip or Client.method(timer_fs, "GetText") or ""}}
    end)
    Client.method(frame, "HookScript", "OnShow", function(self)
        Client.play_popup_enter(api, self, 6, 0.12)
    end)
    return pad, inner_w, title_fs, timer_fs, bar_track, bar_fill
end

local function claim_rows(api, frame, inner_w, on_action, kind)
    local rows = {}
    local inset = UI.CLAIM_ROW_INSET
    local row_w = inner_w + inset * 2
    for i = 1, UI.RAIDER_VISIBLE_MAX do
        local row = Client.create_frame(api, "Frame", nil, frame)
        Client.method(row, "SetSize", row_w, UI.CLAIM_ROW_H)
        if i > 1 then
            local rule = make_line(row, "h", 1, C.bevel, "BORDER", 0.55)
            if rule then
                Client.method(rule, "SetPoint", "TOPLEFT", row, "TOPLEFT", inset, 0)
                Client.method(rule, "SetPoint", "TOPRIGHT", row, "TOPRIGHT", -inset, 0)
            end
        end
        -- Full-row sel highlight + soft radial win glow (8u padding around icon and buttons, no vertical colored left border).
        local row_bg = Client.safe_color_texture(row, "BACKGROUND", unpack(C.sel))
        if row_bg then
            Client.method(row_bg, "SetAllPoints", row)
            Client.method(row_bg, "Hide")
        end
        local win_glow = Client.safe_icon_texture(row, "BACKGROUND")
        if win_glow then
            Client.method(win_glow, "SetTexture", UI.MEDIA .. "glow")
            Client.method(win_glow, "SetVertexColor", unpack(C.glow))
            Client.method(win_glow, "SetAllPoints", row)
            Client.method(win_glow, "Hide")
        end
        local hover_zone = Client.create_frame(api, "Button", nil, row)
        Client.method(hover_zone, "SetPoint", "TOPLEFT", row, "TOPLEFT", inset, 0)
        Client.method(hover_zone, "SetSize", inner_w - T.width.choices, UI.CLAIM_ROW_H)
        Client.method(hover_zone, "EnableMouse", true)
        Client.method(hover_zone, "RegisterForClicks", "LeftButtonUp")
        Client.method(hover_zone, "SetScript", "OnEnter", function(self)
            local info = rows[i]
            if info and (info.item_link or info.item_id) then
                Client.show_item_tooltip(api, self, info.item_link or info.item_id)
            end
        end)
        Client.method(hover_zone, "SetScript", "OnLeave", function()
            Client.hide_item_tooltip(api)
        end)

        -- 36x36 item icon: 1px stroke outer + 1px quality inner frame, 10u top/bottom padding in 56u row.
        local ibox = Client.create_frame(api, "Frame", nil, hover_zone)
        Client.method(ibox, "SetSize", T.icon.item, T.icon.item)
        Client.method(ibox, "SetPoint", "TOPLEFT", hover_zone, "TOPLEFT", 0, -10)
        add_border(ibox, unpack(C.stroke))
        local iinner = Client.create_frame(api, "Frame", nil, ibox)
        Client.method(iinner, "SetPoint", "TOPLEFT", ibox, "TOPLEFT", 1, -1)
        Client.method(iinner, "SetPoint", "BOTTOMRIGHT", ibox, "BOTTOMRIGHT", -1, 1)
        local itex = Client.safe_icon_texture(iinner, "ARTWORK")
        if itex then
            Client.method(itex, "SetPoint", "TOPLEFT", iinner, "TOPLEFT", 1, -1)
            Client.method(itex, "SetPoint", "BOTTOMRIGHT", iinner, "BOTTOMRIGHT", -1, 1)
        end
        local iborder = add_border(iinner, Client.channels(C.epic, 1, 1))

        local name_fs = make_font(api, hover_zone, "GameFontNormal", "LEFT")
        Client.method(name_fs, "SetPoint", "TOPLEFT", ibox, "TOPRIGHT", 10, -2)
        Client.apply_font(name_fs, T.type.section)
        Client.method(name_fs, "SetWidth", inner_w - T.width.choices - UI.CLAIM_TEXT_X - 12)
        Client.method(name_fs, "SetWordWrap", false)

        local standing_fs = make_font(api, hover_zone, "GameFontHighlightSmall", "LEFT")
        Client.method(standing_fs, "SetPoint", "TOPLEFT", ibox, "TOPRIGHT", 10, -20)
        Client.apply_font(standing_fs, T.type.small)
        Client.method(standing_fs, "SetWidth", inner_w - T.width.choices - UI.CLAIM_TEXT_X - 12)
        Client.method(standing_fs, "SetWordWrap", false)
        Client.safe_text_color(standing_fs, unpack(C.dim))
        Client.method(standing_fs, "Hide")

        local function choice(label, answer, w)
            local slot, batch
            local b = make_button(api, row, w, T.height.choice, label, nil, function()
                local data = rows[i]
                -- A key click has no mouse press. A mouse release must match its original item.
                local valid = slot == nil or (slot == data.slot_key and batch == data.batch)
                slot, batch = nil, nil
                if valid and data.slot_key then on_action(kind, data.slot_key, answer) end
            end)
            Client.method(b.button, "SetScript", "OnMouseDown", function(_, key)
                slot, batch = key == "LeftButton" and rows[i].slot_key or false, rows[i].batch
            end)
            b.button.qmChoice = true
            b.receipt = Client.safe_icon_texture(b.button, "OVERLAY")
            Client.method(b.receipt, "SetTexture", CHECK_PATH)
            Client.method(b.receipt, "SetSize", 12, 12)
            Client.method(b.receipt, "SetDesaturated", true)
            Client.method(b.receipt, "SetVertexColor", unpack(C.brandHover))
            Client.method(b.receipt, "SetPoint", "RIGHT", b.label, "LEFT", -4, 0)
            local function cancel() if slot then slot = false end end
            Client.method(b.button, "HookScript", "OnHide", cancel)
            return b
        end
        local b_need = choice("Need", "main", T.width.choice)
        Client.method(b_need.button, "SetPoint", "LEFT", row, "RIGHT", -(inset + T.width.choices), 0)

        local b_off = choice("Offspec", "offspec", T.width.choice)
        Client.method(b_off.button, "SetPoint", "LEFT", b_need.button, "RIGHT", T.gap.choice, 0)

        local b_pass = choice("Pass", "pass", T.width.choice)
        Client.method(b_pass.button, "SetPoint", "LEFT", b_off.button, "RIGHT", T.gap.choice, 0)

        for _, control in ipairs({b_need, b_off, b_pass}) do
            LP.hover(api, control.button, function()
                local status = rows[i].status
                if status then
                    local row = rows[i]
                    local lines = {{text = status.tip, tone = "muted"}}
                    if row.prized then lines[#lines + 1] = {text = "Prized item"} end
                    if row.place then
                        lines[#lines + 1] = {text = row.place.list .. " " .. row.place.place .. " (" .. row.age .. ")"}
                        lines[#lines + 1] = {text = "Your credit " .. row.place.credit}
                    end
                    return lines
                end
            end)
        end
        local result_fs = make_font(api, row, "GameFontHighlightSmall", "LEFT")
        Client.method(result_fs, "SetPoint", "TOPLEFT", ibox, "TOPRIGHT", 10, -20)
        Client.method(result_fs, "SetWidth", inner_w - UI.CLAIM_TEXT_X)

        Client.method(row, "Hide")
        rows[i] = {
            frame = row,
            row_bg = row_bg,
            win_glow = win_glow,
            hover_zone = hover_zone,
            icon = itex,
            icon_box = ibox,
            icon_border = iborder,
            name = name_fs,
            standing = standing_fs,
            result = result_fs,
            b_need = b_need,
            b_off = b_off,
            b_pass = b_pass,
        }
    end
    return rows
end

-- need and offspec are the claim counts of the loot master. A raider window has none.
function UI.paint_claim(row, chosen, received, need, offspec)
    for key, btn in pairs({main = row.b_need, offspec = row.b_off, pass = row.b_pass}) do
        local selected = chosen == key
        local count = key == "main" and need or key == "offspec" and offspec or 0
        style_choice_button(btn, "choice", selected)
        Client.method(btn.label, "SetText", LP.claim_counted(choice_display_label(key), count))
        local check = selected and received
        Client.method(btn.label, "ClearAllPoints")
        Client.method(btn.label, "SetPoint", "CENTER", btn.button, "CENTER", check and 8 or 0, UI.label_drop(btn.label, true))
        if check then
            Client.method(btn.receipt, "ClearAllPoints")
            Client.method(btn.receipt, "SetPoint", "RIGHT", btn.label, "LEFT", -4, 0)
            Client.method(btn.receipt, "Show")
        else
            Client.method(btn.receipt, "Hide")
        end
    end
end

function UI.create_standings(api)
    local frame = Client.create_frame(api, "Frame", "TigerQuartermasterStandings", api.UIParent)
    local v = {frame = frame, rows = {}, scroll = 0}
    lp_size(frame, T.panel.standings[1], 400)
    Client.method(frame, "SetScale", UI.raid_window_scale(api))
    Client.method(frame, "SetPoint", "LEFT", api.UIParent, "LEFT", 12, 0)
    Client.method(frame, "SetFrameStrata", "DIALOG")
    Client.method(frame, "SetToplevel", true)
    make_movable(frame)
    Client.method(frame, "EnableMouseWheel", true)
    UI.make_head(api, frame, "Standings", function() Client.method(frame, "Hide") end, 20, true)
    local function label(parent, x, y, width, align)
        local fs = make_font(api, parent, "GameFontHighlight", align or "LEFT")
        Client.method(fs, "SetPoint", "TOPLEFT", parent, "TOPLEFT", x, -y)
        Client.method(fs, "SetWidth", width)
        return fs
    end
    local headings = Client.create_frame(api, "Frame", nil, frame)
    lp_size(headings, 396, 18)
    for _, column in ipairs({{"Rank", 2, 40}, {"Player", 54, 234}, {"Change", 300, 86, "RIGHT"}}) do
        local heading = label(headings, column[2], 4, column[3], column[4])
        Client.method(heading, "SetText", column[1])
        lp_paint(heading, C.mut)
    end
    v.heading = label(frame, 180, 12, 178, "RIGHT")
    lp_paint(v.heading, C.mut)
    v.note = label(frame, 14, 50, 390)
    lp_paint(v.note, C.warn)
    for i = 1, 12 do
        local line = Client.create_frame(api, "Button", nil, frame)
        lp_size(line, 396, 24)
        local row = {frame = line, rank = label(line, 2, 4, 40), name = label(line, 54, 4, 234),
            move = label(line, 300, 4, 86, "RIGHT")}
        lp_paint(row.rank, C.mut)
        row.bg = Client.safe_color_texture(line, "BACKGROUND", unpack(C.sel))
        Client.method(row.bg, "SetAllPoints", line)
        LP.hover(api, line, function()
            local r = row.item
            if r then return {{text = r.name, tone = "title"}, {text = "Rank " .. (r.start or r.rank) .. " to " .. r.rank},
                {text = "Credit " .. r.credit .. "   Queue " .. (r.turn or "?")}} end
        end)
        v.rows[i] = row
    end
    function v:render(model, now, list)
        self.model, self.now = model, now
        self.list = list or self.list or "ordinary"
        local data = model.ledgers and model.ledgers[self.list]
        local rows = data and data.rows or {}
        local mine = model.own and model.own[self.list]
        if list then self.scroll = mine and mine.rank - 6 or 0 end
        self.scroll = math.max(0, math.min(#rows - #self.rows, self.scroll))
        Client.method(self.heading, "SetText", Ledger.LABELS[self.list])
        local age, stale = Ledger.age(now, model.generated_at)
        local note = #rows == 0 and "No standings yet" or model.updating and "Updating standings" or stale and "Last known standings"
        Client.method(self.note, "SetText", note or "")
        self.age = age
        local top = note and 70 or 48
        Client.method(headings, "ClearAllPoints")
        Client.method(headings, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 12, -top)
        Client.method(headings, #rows > 0 and "Show" or "Hide")
        if #rows > 0 then top = top + 22 end
        for i, row in ipairs(self.rows) do
            local item = rows[i + self.scroll]
            row.item = item
            Client.method(row.frame, item and "Show" or "Hide")
            if item then
                Client.method(row.frame, "ClearAllPoints")
                Client.method(row.frame, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 12, -top - (i - 1) * 24)
                Client.method(row.rank, "SetText", tostring(item.rank))
                Client.method(row.name, "SetText", UI.player_name(item.name))
                lp_paint_class(api, row.name, item.class)
                Client.method(row.bg, item == mine and "Show" or "Hide")
                local delta = (item.start or item.rank) - item.rank
                Client.method(row.move, "SetText", delta > 0 and ("↑ " .. delta) or delta < 0 and ("↓ " .. -delta) or "")
            end
        end
        Client.method(frame, "SetHeight", top + 10 + math.min(#rows, #self.rows) * 24)
    end
    UI.kit.register(api, frame, "standings", true)
    LP.hover(api, frame, function() return {{text = v.age or "", tone = "muted"}} end)
    Client.method(frame, "SetScript", "OnMouseWheel", function(_, delta)
        v.scroll = v.scroll - delta
        v:render(v.model, v.now)
    end)
    return v
end

function UI.create_loot_master(api, on_action)
    if not api.UIParent then return nil, "ui_parent_unavailable" end
    local frame = Client.create_frame(api, "Frame", "TigerQuartermasterLootMaster", api.UIParent)
    if not frame then return nil, "ui_frame_unavailable" end
    local pad, width, title, timer, track = claim_chrome(api, frame, on_action)
    local rows = claim_rows(api, frame, width, on_action, "lm_claim")
    local view = {frame = frame, rows = rows, track = track, timer = timer, scroll = 0, drawer_scroll = 0}
    local trade = create_trade_picker(api, frame, on_action, function() return view end)
    view.trade = trade
    local function place(widget, parent, x, y)
        Client.method(widget, "ClearAllPoints")
        Client.method(widget, "SetPoint", "TOPLEFT", parent, "TOPLEFT", x, -y)
    end
    local function show(widget, visible) Client.method(widget, visible and "Show" or "Hide") end
    local function label(parent, w, x, y)
        local fs = make_font(api, parent, "GameFontHighlight", "LEFT")
        Client.method(fs, "SetWidth", w)
        Client.method(fs, "SetWordWrap", false)
        place(fs, parent, x, y)
        return fs
    end
    local function flat(parent, w, text, fn) return make_flat_button(api, parent, w, 24, text, fn, "RIGHT") end
    local function button(parent, w, h, text, fn)
        return add_hover(make_button(api, parent, w, h, text, "GameFontHighlightSmall", fn))
    end
    Client.method(title, "SetWordWrap", false)
    local hide = flat(frame, 44, "Hide", function() on_action("lm_hide") end)
    UI.kit.dismissible(api, frame, function() on_action("lm_hide") end, false,
        function() return Client.method(hide.button, "IsShown") end)
    local take = UI.takeover_button(api, frame, on_action)
    Client.method(take.button, "SetPoint", "TOP", frame, "TOP", 0, -UI.CLAIM_HEAD_H - 10)
    local proxy = flat(frame, 96, "Proxy claim", function() on_action("toggle_proxy") end)
    local queue = label(frame, width, pad, UI.CLAIM_HEAD_H + 6)
    lp_paint(queue, LP.C.muted)
    local foot = label(frame, width - 68, 0, 0)
    lp_paint(foot, LP.C.muted)
    local note = label(frame, width - 68, 0, 0)
    lp_paint(note, LP.C.muted)
    local function redraw()
        view:render(view.last_state, view.now, view.run_mode, view.hint, view.blocked)
    end
    Client.method(frame, "SetScript", "OnDragStop", function(self)
        Client.method(self, "StopMovingOrSizing")
        local p, _, _, x, y = Client.method(self, "GetPoint")
        if p and x and y then on_action("lm_save_pos", p, Client.snap_pixel(self, x), Client.snap_pixel(self, y)) end
    end)
    -- Smooth continuous per-frame countdown bar and last-5s pulse while collecting.
    Client.method(frame, "SetScript", "OnUpdate", function(_, elapsed)
        local cd = view._countdown
        if not cd then return end
        cd.rem = math.max(0, cd.rem - (type(elapsed) == "number" and elapsed or 0))
        local sec = math.max(0, math.ceil(cd.rem))
        local color = UI.loot_tone(cd.rem)
        track.burn(cd.rem / cd.window_sec, color)
        if sec ~= cd.last_sec then
            cd.last_sec = sec
            Client.method(timer, "SetText", tostring(sec))
            lp_paint(timer, color)
            if sec > 0 and sec <= 5 then Client.play_clock_pulse(api, timer) end
        end
    end)
    Client.method(frame, "SetScript", "OnMouseWheel", function(_, delta)
        view.scroll = view.scroll + (delta > 0 and -1 or 1)
        redraw()
    end)
    for _, row in ipairs(rows) do
        local function select()
            if row.slot_key and (view.model.phase == "decided" or view.model.proxy.open) then
                on_action("select_item", row.slot_key)
            end
        end
        Client.method(row.hover_zone, "SetScript", "OnClick", select)
        Client.method(row.frame, "EnableMouse", true)
        Client.method(row.frame, "SetScript", "OnMouseUp", select)
        row.check = Client.safe_icon_texture(row.frame, "OVERLAY")
        Client.method(row.check, "SetTexture", [[Interface\AddOns\TigerQuartermaster\Media\ready]])
        Client.method(row.check, "SetSize", 14, 14)
        Client.method(row.check, "SetPoint", "RIGHT", row.frame, "TOPRIGHT", -(UI.CLAIM_ROW_INSET + 40), -UI.CLAIM_ROW_H / 2)
        local function item_tip()
            local item = row.item
            if not item then return end
            if not item.outcome then return {{text = view.status.tip}} end
            local lines = {{text = item.outcome, tone = "title"}}
            if item.reason ~= "" then lines[#lines + 1] = {text = item.reason, tone = "muted"} end
            if item.hint ~= "" then lines[#lines + 1] = {text = item.hint, tone = "warn"} end
            return lines
        end
        LP.hover(api, row.frame, item_tip)
        Client.method(row.name, "SetWordWrap", false)
        Client.method(row.result, "SetWordWrap", false)
        row.action = button(row.frame, 56, T.height.control, "", function()
            local it = row.pressed or row.item
            row.pressed = nil
            if not it or not it.action or not it.action.enabled then return end
            if it.action.kind == "trade" then
                if not it.selected then on_action("select_item", it.slot_key) end
                trade:open(it.slot_key, it.action.names)
            else on_action("give_item", it.slot_key, it) end
        end)
        Client.method(row.action.button, "SetMotionScriptsWhileDisabled", true)
        LP.hover(api, row.action.button, item_tip)
        Client.method(row.action.button, "SetScript", "OnMouseDown", function() row.pressed = row.item end)
        row.details = make_flat_button(api, row.frame, 84, 20, "Details", function() on_action("toggle_details") end, "LEFT")
        Client.apply_font(row.details.label, T.type.small)
        place(row.details.button, row.frame, UI.CLAIM_ROW_INSET + UI.CLAIM_TEXT_X, 46)
        row.reassign = make_flat_button(api, row.frame, 150, 20, "Raid ended: reassign", function()
            on_action("reassign_offline", row.slot_key)
        end, "RIGHT")
        place(row.reassign.button, row.frame, width + UI.CLAIM_ROW_INSET - 150, 46)
        lp_paint(row.reassign.label, LP.C.warn)
        row.hint = label(row.frame, width - 14, UI.CLAIM_ROW_INSET + UI.CLAIM_TEXT_X, 71)
        lp_paint(row.hint, LP.C.warn)
    end

    local drawer = Client.create_frame(api, "Frame", nil, frame)
    Client.method(drawer, "SetWidth", width)
    Client.method(drawer, "EnableMouseWheel", true)
    Client.method(drawer, "SetScript", "OnMouseWheel", function(_, delta)
        view.drawer_scroll = view.drawer_scroll + (delta > 0 and -1 or 1)
        redraw()
    end)
    local heading = label(drawer, width, 0, 4)
    lp_paint(heading, LP.C.muted)
    local prompt = label(drawer, width, 0, 0)
    lp_paint(prompt, LP.C.warn)
    local drawer_bar = make_scrollbar(api, drawer, 23, 24)
    local function cancel_pass() view.confirm = nil; redraw() end
    local cancel = button(drawer, 90, 24, "Cancel", cancel_pass)
    UI.kit.dismissible(api, cancel.button, cancel_pass, true)
    local confirm = button(drawer, 90, 24, "Confirm", function()
        if not view.accept_pass() then return end
        local pending = view.confirm
        if not pending then return end
        redraw()
        if view.confirm == pending then
            view.confirm = nil
            on_action("toggle_pass", pending.slot, pending.name)
        end
    end)
    view.accept_pass = UI.kit.confirm_press(confirm.button, function() return view.confirm end)
    local people = {}
    view.people = people
    for i = 1, math.max(UI.PROXY_MAX, UI.DETAILS_MAX) do
        local line = Client.create_frame(api, "Frame", nil, drawer)
        Client.method(line, "SetSize", width - 10, 24)
        local r = {frame = line, name = label(line, 140, 0, 4), meta = label(line, 112, 142, 4),
            turn = label(line, 62, 256, 4), choices = {}}
        lp_paint(r.meta, LP.C.muted)
        lp_paint(r.turn, LP.C.count)
        people[i] = r
        for j, choice in ipairs({"main", "offspec", "pass"}) do
            local b = button(line, 66, 20, choice_display_label(choice), function()
                if r.player then on_action("proxy_claim", view.model.selected.slot_key, r.player.name, choice) end
            end)
            r.choices[j] = b
            place(b.button, line, 168 + (j - 1) * 70, 0)
        end
        r.pass = button(line, 62, 20, "Pass", function()
            local c, item = r.player, view.model.selected
            if not c or not c.can_pass then return end
            view.confirm = {slot = item.slot_key, record = item.record, status = item.record.status,
                batch = item.record.batch_id, id = item.item_id, item_name = item.name,
                source = c.source, passed = c.passed, claim = c.source.claim, name = c.name}
            redraw()
        end)
        place(r.pass.button, line, width - 72, 0)
    end
    local function render_drawer(model, y)
        local collecting = model.phase == "collecting"
        local players = collecting and model.proxy.players or model.details.claimants
        local step, limit = collecting and 24 or 26, collecting and UI.PROXY_MAX or UI.DETAILS_MAX
        local visible = math.min(limit, #players)
        place(drawer, frame, pad, y)
        Client.method(drawer, "Show")
        view.drawer_scroll = math.max(0, math.min(#players - limit, view.drawer_scroll))
        update_scrollbar(drawer_bar, view.drawer_scroll, visible, #players, 23, visible * step)
        Client.method(heading, "SetText", collecting and ("Proxy claim for " .. model.selected.name)
            or model.details.can_pass and "Record a pass only if the player passed." or "Claimants for this drop.")
        local valid
        for i, r in ipairs(people) do
            local c = i <= visible and players[i + view.drawer_scroll] or nil
            r.player = c
            show(r.frame, c)
            if c then
                place(r.frame, drawer, 0, 23 + (i - 1) * step)
                Client.method(r.name, "SetText", UI.player_name(c.name) .. (c.online == false and " (offline)" or ""))
                Client.method(r.name, "SetWidth", collecting and 164 or 140)
                for j, key in ipairs({"main", "offspec", "pass"}) do
                    show(r.choices[j].button, collecting)
                    if collecting then style_choice_button(r.choices[j], key, c.choice == key) end
                end
                show(r.meta, not collecting)
                show(r.turn, c.turn)
                show(r.pass.button, c.can_pass)
                if not collecting then
                    Client.method(r.meta, "SetWidth", c.turn and 112 or (c.can_pass and 232 or 296))
                    Client.method(r.meta, "SetText", c.meta)
                    Client.method(r.turn, "SetText", c.turn and ("Queue " .. c.turn) or "")
                    Client.method(r.pass.label, "SetText", c.passed and "Undo" or "Pass")
                    local p = view.confirm
                    if p and c.can_pass and p.record == model.selected.record and p.status == p.record.status
                        and p.batch == p.record.batch_id and p.id == p.record.item_id and p.item_name == p.record.name
                        and c.source == p.source and c.name == p.name and c.passed == p.passed and c.source.claim == p.claim then valid = p end
                end
            end
        end
        view.confirm = valid
        local height = 23 + visible * step
        for _, widget in ipairs({prompt, cancel.button, confirm.button}) do show(widget, valid) end
        if valid then
            place(prompt, drawer, 0, height)
            Client.method(prompt, "SetText", (valid.passed and "Undo pass for " or "Pass for ") .. UI.player_name(valid.name) .. " on " .. model.selected.name)
            place(cancel.button, drawer, 0, height + 18)
            place(confirm.button, drawer, 98, height + 18)
            height = height + 44
        end
        Client.method(drawer, "SetHeight", height)
        return height
    end
    function view:is_shown() return Client.method(frame, "IsShown") == true end
    function view:hide()
        self.confirm, self.details_open, self.proxy_open = nil, false, false
        Client.method(trade.frame, "Hide")
        Client.method(frame, "Hide")
    end
    function view:show(prefs)
        if self.mover then Client.method(frame, "Show") return end
        local saved = prefs and prefs.loot_master_frame
        Client.method(frame, "ClearAllPoints")
        if type(saved) == "table" and type(saved.point) == "string" and type(saved.x) == "number" and type(saved.y) == "number" then
            Client.method(frame, "SetPoint", saved.point, api.UIParent, saved.point, saved.x, saved.y)
        else
            place_loot(api, frame)
        end
        Client.method(frame, "Show")
    end
    function view:render(state, now, mode, hint, blocked)
        self.blocked = blocked
        if state.role ~= "demo" and state.role ~= "deciding" and not state.can_take_over then self:hide(); return end
        self.last_state, self.now, self.run_mode, self.hint = state, now, mode, hint
        local model = Store.loot_master_view(state, now, {run_mode = mode, hint = hint, blocked = blocked,
            proxy_open = self.proxy_open, details_open = self.details_open, confirm = self.confirm})
        local target = model.selected
        if self.batch ~= state.active_batch or self.phase ~= model.phase then
            self.scroll, self.drawer_scroll, self.proxy_open, self.details_open = 0, 0, false, false
            self.confirm = nil
            self.batch, self.phase = state.active_batch, model.phase
        end
        if self.slot ~= (target and target.slot_key) then
            self.slot = target and target.slot_key
            self.drawer_scroll, self.details_open, self.confirm = 0, false, nil
        end
        self.model = model
        self.status = Store.loot_master_status(model, now)
        track.tip = self.status.tip
        if trade.slot then
            trade:update(state, target and target.action and target.action.names, self.slot)
        end
        local collecting, takeover = model.phase == "collecting", model.phase == "takeover"
        local details = model.details
        local proxy_open = collecting and self.proxy_open and model.proxy.open
        local details_open = details and self.details_open and #details.claimants > 0
        if not details_open then self.confirm = nil end
        show(drawer, false)
        show(take.button, takeover)
        show(track, collecting and model.closes_at)
        show(timer, collecting and model.closes_at)
        show(proxy.button, collecting and #model.proxy.players > 0)
        Client.method(proxy.label, "SetText", proxy_open and "Hide proxy" or "Proxy claim")
        Client.method(title, "SetWidth", collecting and 210 or 260)
        Client.method(title, "SetText", takeover and "Loot master is not in the raid." or model.boss or "Boss loot")
        if collecting and model.closes_at then
            local rem_f = math.max(0, model.closes_at - now)
            local win_sec = math.max(1, model.window_sec)
            local cd, rem_s, rem, prev_sec = sync_countdown(self._countdown, state.active_batch, model.closes_at, win_sec, rem_f)
            self._countdown = cd
            Client.method(timer, "SetText", tostring(rem))
            local color = UI.loot_tone(rem_s)
            lp_paint(timer, color)
            track.burn(rem_s / win_sec, color)
            if rem > 0 and rem <= 5 and prev_sec ~= rem then
                Client.play_clock_pulse(api, timer)
            end
        else
            self._countdown = nil
        end
        local y = UI.CLAIM_HEAD_H + (takeover and 44 or 12)
        self.scroll = math.max(0, math.min(#model.items - #rows, self.scroll))
        local scrollable = #model.items > #rows
        show(queue, scrollable)
        if scrollable then
            Client.method(queue, "SetText", string.format("Items %d-%d of %d. Use the mouse wheel.", self.scroll + 1, self.scroll + #rows, #model.items))
            y = y + 16
        end
        -- One award has the orange button: the selected item, or else the first item that can go out now.
        local function can_give(item) return item and item.action.enabled and item.action.kind == "give" end
        local lead = not collecting and can_give(target) and target.slot_key
        for _, item in ipairs(collecting and {} or model.items) do
            if not lead and can_give(item) then lead = item.slot_key end
        end
        local inset = UI.CLAIM_ROW_INSET
        for i, row in ipairs(rows) do
            local item = model.items[i + self.scroll]
            row.item, row.slot_key, row.batch = item, item and item.slot_key, state.active_batch
            show(row.frame, item)
            if item then
                row.item_id, row.item_link = item.item_id, item.link
                local selected = item.selected and (not collecting or proxy_open)
                place(row.frame, frame, pad - inset, y)
                local height = UI.CLAIM_ROW_H
                item.index = i + self.scroll
                if selected and not collecting and (#details.claimants > 0 or item.can_reassign) then height = height + 18 end
                Client.method(row.frame, "SetHeight", height)
                local qr, qg, qb = quality_rgb(item.quality)
                set_icon_display(api, row.icon, item.item_id, item.name, item.quality, item.icon or Client.get_item_icon(api, item.item_id, item.name) or [[Interface\Icons\INV_Misc_QuestionMark]])
                set_border_color(row.icon_border, qr, qg, qb, 1)
                show(row.icon_box, true)
                if row.row_bg then show(row.row_bg, not collecting and item.slot_key == lead) end
                if row.win_glow then show(row.win_glow, false) end
                if row.standing then show(row.standing, false) end
                if collecting then show(row.check, false) end
                Client.method(row.name, "ClearAllPoints")
                Client.method(row.name, "SetPoint", "TOPLEFT", row.icon_box, "TOPRIGHT", 10, collecting and -12 or -2)
                Client.method(row.name, "SetWordWrap", false)
                Client.method(row.name, "SetText", item.name or "Loading item")
                Client.safe_text_color(row.name, qr, qg, qb, 1)
                for _, b in ipairs({row.b_need, row.b_off, row.b_pass}) do show(b.button, collecting and not item.lm_unusable) end
                show(row.details.button, not collecting and selected and #details.claimants > 0)
                show(row.action.button, not collecting and item.action.label ~= nil)
                show(row.reassign.button, selected and item.can_reassign)
                show(row.hint, item.late ~= nil)
                if item.late then
                    place(row.hint, row.frame, inset + UI.CLAIM_TEXT_X, height - 4)
                    height = height + 18
                    Client.method(row.frame, "SetHeight", height)
                    Client.method(row.hint, "SetText", "Late " .. item.late)
                end
                if collecting then
                    row.status = self.status
                    UI.paint_claim(row, item.own_choice, true, item.need, item.offspec)
                    Client.method(row.hover_zone, "SetWidth", width - T.width.choices)
                    Client.method(row.name, "SetWidth", width - T.width.choices - UI.CLAIM_TEXT_X - 12)
                    Client.method(row.result, "SetText", "")
                else
                    lp_paint(row.result, LP.C.muted)
                    local outcome = UI.player_name(item.winner) or (item.record.status == "waiting" and "Waiting") or item.outcome
                    local wrong = item.record.status == "wrong_recipient"
                    if wrong then
                        outcome = "Wrong recipient  " .. (UI.player_name(item.record.actual_recipient) or "Unknown")
                        lp_paint(row.result, C.fail)
                    end
                    local class = item.winner and UI.winner_class(state, nil, item.winner)
                    if item.winner and not class then
                        for _, m in ipairs(state.raid_members or {}) do
                            if m.name == item.winner then class = m.class; break end
                        end
                    end
                    local color = class and Client.class_color(api, class)
                    if color and not wrong then outcome = "|cff" .. color .. outcome .. "|r" end
                    local claim = UI.claim_label(item.record)
                    if claim ~= "" then outcome = outcome .. "  " .. claim end
                    local label_text = item.action.label or ""
                    local primary, given = item.slot_key == lead, label_text == "Given"
                    local wide = item.action.kind == "trade" or #label_text > 6
                    local w = wide and 96 or 68
                    Client.method(row.hover_zone, "SetWidth", width - w - 12)
                    Client.method(row.name, "SetWidth", width - w - UI.CLAIM_TEXT_X - 12)
                    Client.method(row.result, "SetWidth", width - w - UI.CLAIM_TEXT_X - 12)
                    Client.method(row.action.button, "SetSize", w, T.height.control)
                    place(row.action.button, row.frame, inset + width - w, (UI.CLAIM_ROW_H - T.height.control) / 2)
                    Client.method(row.result, "SetText", outcome)
                    Client.method(row.action.label, "SetText", label_text)
                    Client.method(row.action.button, item.action.enabled and "Enable" or "Disable")
                    -- A delivered item shows a plain receipt. Each other item has a button, and the next one is orange.
                    if primary then UI.set_primary(row.action) else style_choice_button(row.action, given and "row" or "main", false) end
                    if given then lp_paint(row.action.label, C.ok)
                    elseif not item.action.enabled then lp_paint(row.action.label, C.mut) end
                    Client.method(row.action.label, "ClearAllPoints")
                    local side = given and "RIGHT" or "CENTER"
                    Client.method(row.action.label, "SetPoint", side, row.action.button, side, 0, given and UI.label_drop(row.action.label) or UI.label_drop(row.action.label, true))
                    Client.method(row.check, given and "Show" or "Hide")
                    Client.method(row.details.label, "SetText", details_open and "Hide details" or "Details")
                    if selected and not item.late then
                        place(row.hint, row.frame, inset + UI.CLAIM_TEXT_X, height - 4)
                        if item.hint ~= "" then height = height + 18; Client.method(row.frame, "SetHeight", height) end
                        show(row.hint, item.hint ~= "")
                        Client.method(row.hint, "SetText", item.hint)
                    end
                end
                y = y + height
                if item.selected and details_open then y = y + render_drawer(model, y) end
            end
        end
        local mode_name = mode == "demo_lm" and "Demo" or mode == "live_test" and "Dry run" or mode == "practice_loot" and "Practice loot" or ""
        local blocked_claims = collecting and not model.closes_at
        local foot_text = takeover and take:refresh(state, now) or blocked_claims and "Messages blocked"
            or collecting and (model.answered .. " of " .. model.expected .. " answered")
            or model.phase == "idle" and "No active loot." or ""
        local has_foot = collecting or foot_text ~= "" or mode_name ~= ""
        if has_foot then
            place(foot, frame, pad, y + 8)
            Client.method(foot, "SetWidth", collecting and 160 or width - 90)
            lp_paint(foot, blocked_claims and LP.C.warn or LP.C.muted)
            place(proxy.button, frame, pad + width - 96, y + 2)
        end
        Client.method(foot, "SetText", foot_text)
        Client.method(note, "ClearAllPoints")
        -- The game keeps the old alignment until the text changes.
        Client.method(note, "SetText", "")
        Client.method(note, "SetJustifyH", collecting and "CENTER" or "RIGHT")
        Client.method(note, "SetWidth", 90)
        Client.method(note, "SetPoint", "TOPLEFT", frame, "TOPLEFT", collecting and pad + 170 or pad + width - 90, -(y + 8))
        Client.method(note, "SetText", mode_name)
        y = y + (has_foot and 30 or 10)
        if proxy_open then y = y + render_drawer(model, y) + 8 end
        Client.method(hide.button, "ClearAllPoints")
        Client.method(hide.button, "SetPoint", "RIGHT", frame, "TOPRIGHT", -(32 + (collecting and model.closes_at and 44 or 0)), -UI.CLAIM_HEAD_H / 2)
        Client.method(frame, "SetHeight", y)
    end
    Client.method(frame, "Hide")
    return view
end

-- Creates the raider claim window (single item or compact multi-item list up to 5 rows + scroll).
function UI.create_raider_claim(api, on_action)
    if not api.UIParent then return nil, "ui_parent_unavailable" end
    local frame = Client.create_frame(api, "Frame", UI.CLAIM_FRAME_NAME, api.UIParent)
    if not frame then return nil, "ui_frame_unavailable" end

    local ok, built = Client.xcall(function()
        local pad, inner_w, title_fs, timer_fs, bar_track, bar_fill = claim_chrome(api, frame, on_action)
        local scroll_ref = { fn = nil }
        local scroll_up = make_button(api, frame, 42, 18, "Up", "GameFontDisableSmall", function()
            if scroll_ref.fn then scroll_ref.fn(-1) end
        end)
        Client.method(scroll_up.button, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -66, -UI.CLAIM_HEAD_H - 6)
        Client.method(scroll_up.button, "Hide")

        local scroll_down = make_button(api, frame, 46, 18, "Down", "GameFontDisableSmall", function()
            if scroll_ref.fn then scroll_ref.fn(1) end
        end)
        Client.method(scroll_down.button, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -16, -UI.CLAIM_HEAD_H - 6)
        Client.method(scroll_down.button, "Hide")

        local scroll_lbl = make_font(api, frame, "GameFontDisableSmall", "LEFT")
        Client.method(scroll_lbl, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad, -UI.CLAIM_HEAD_H - 8)
        Client.method(scroll_lbl, "SetWidth", inner_w - 110)
        Client.method(scroll_lbl, "Hide")
        local scroll_warn = make_font(api, frame, "GameFontDisableSmall", "RIGHT")
        Client.method(scroll_warn, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad, -UI.CLAIM_HEAD_H - 8)
        Client.method(scroll_warn, "SetWidth", inner_w - 110)
        lp_paint(scroll_warn, LP.C.warn)
        Client.method(scroll_warn, "Hide")

        Client.method(frame, "SetScript", "OnMouseWheel", function(_, delta)
            if not scroll_ref.fn or type(delta) ~= "number" or delta == 0 then return end
            scroll_ref.fn(delta > 0 and -1 or 1)
        end)

        local rows = claim_rows(api, frame, inner_w, on_action, "raider_claim")

        local tonight = make_flat_button(api, frame, 78, 24, "Tonight", function()
            on_action("open_loot")
        end, "RIGHT")
        Client.method(tonight.button, "SetPoint", "BOTTOMRIGHT", frame, "BOTTOMRIGHT", -pad, 6)
        for _, row in ipairs(rows) do
            Client.method(row.name, "SetWordWrap", false)
            Client.method(row.result, "SetWordWrap", false)
            row.change = make_font(api, row.frame, "GameFontHighlight", "RIGHT")
            Client.method(row.change, "SetPoint", "RIGHT", row.frame, "RIGHT", -UI.CLAIM_ROW_INSET, 0)
            Client.safe_text_color(row.change, unpack(C.info))
            Client.method(row.hover_zone, "SetScript", "OnClick", function()
                if row.closed then on_action("compact_standings", row.list) end
            end)
            function row:show_result()
                local lines = {{text = self.item_name, tone = "title"}, {text = self.outcome}}
                if self.choice then lines[#lines + 1] = {text = "Your choice: " .. self.choice} end
                if self.delivery then lines[#lines + 1] = {text = self.delivery} end
                if self.move ~= "" then lines[#lines + 1] = {text = self.move} end
                if self.status.kind == "lost" then lines[#lines + 1] = {text = self.status.tip, tone = "fail"} end
                LP.show_tip(api, self.hover_zone, lines)
            end
            Client.method(row.hover_zone, "SetScript", "OnEnter", function(owner)
                if row.closed then row:show_result()
                else Client.show_item_tooltip(api, owner, row.item_link or row.item_id, nil, true) end
            end)
        end

        local footer_fs = make_font(api, frame, "GameFontHighlightSmall", "LEFT")
        Client.method(footer_fs, "SetPoint", "BOTTOMLEFT", frame, "BOTTOMLEFT", pad, 12)
        Client.method(footer_fs, "SetWidth", inner_w - 80)
        Client.safe_text_color(footer_fs, unpack(C.mut))

        local hide_btn = make_flat_button(api, frame, 44, 24, "Hide", function()
            on_action("raider_hide")
        end, "RIGHT")
        Client.method(hide_btn.button, "Hide")

        local demo_exit_btn = make_flat_button(api, frame, 74, 24, "Exit demo", function()
            on_action("demo_exit")
        end, "RIGHT")
        Client.method(demo_exit_btn.button, "Hide")

        Client.method(frame, "Hide")

        local view = {
            frame = frame,
            rows = rows,
            title_fs = title_fs,
            timer_fs = timer_fs,
            footer_fs = footer_fs,
            hide_btn = hide_btn,
            demo_exit_btn = demo_exit_btn,
            scroll_up = scroll_up,
            scroll_down = scroll_down,
            scroll_lbl = scroll_lbl,
            scroll_warn = scroll_warn,
            bar_fill = bar_fill,
            scroll = 0,
            last_now = 0,
        }

        scroll_ref.fn = function(step)
            if not view.last_state then return end
            view.scroll = (view.scroll or 0) + step
            view:render(view.last_state, view.last_now, view.last_ledger)
        end

        Client.method(frame, "SetScript", "OnUpdate", function(_, elapsed)
            local cd = view._countdown
            if not cd then return end
            cd.rem = math.max(0, cd.rem - (type(elapsed) == "number" and elapsed or 0))
            local sec = math.max(0, math.ceil(cd.rem))
            local color = UI.loot_tone(cd.rem)
            bar_track.burn(cd.rem / cd.window_sec, color)
            if sec ~= cd.last_sec then
                cd.last_sec = sec
                Client.method(timer_fs, "SetText", tostring(sec))
                lp_paint(timer_fs, color)
                if sec > 0 and sec <= 5 then Client.play_clock_pulse(api, timer_fs) end
            end
        end)

        UI.kit.dismissible(api, frame, function() on_action("raider_hide") end, false,
            function() return Client.method(hide_btn.button, "IsShown") end)
        Client.method(hide_btn.button, "HookScript", "OnShow", UI.kit.sync_escape)
        Client.method(hide_btn.button, "HookScript", "OnHide", UI.kit.sync_escape)
        function view:show() Client.method(frame, "Show") end
        function view:hide() Client.method(frame, "Hide") end
        function view:is_shown() return Client.method(frame, "IsShown") == true end

        function view:render(state, now, ledger)
            self.last_state = state
            self.last_now = now or 0
            self.last_ledger = ledger
            local rw = state and state.raider_window or nil
            if not rw or (not Store.raider_rolls_open(rw) and rw.status ~= "waiting_info" and rw.status ~= "closed") or #(rw.all_items or {}) == 0 then
                Client.method(frame, "Hide")
                return
            end

            if self.last_batch_id ~= rw.batch_id then
                self.last_batch_id = rw.batch_id
                self.scroll = 0
                self._won_played = {}
            end

            local rem_f = math.max(0, (rw.closes_at or 0) - (now or rw.received_at or 0))
            local window_sec = math.max(1, tonumber(rw.window_sec) or 30)
            local boss_label = (type(rw.boss) == "string" and rw.boss ~= "") and rw.boss or "Boss loot"
            Client.method(title_fs, "SetText", short_text(boss_label, 30))
            local demo = state.role == "demo_raider"
            local rehearsal = demo or rw.practice
            Client.method(bar_track, rw.status == "closed" and "Hide" or "Show")
            if rw.status == "closed" then
                self._countdown = nil
                Client.method(timer_fs, "SetText", "")
                local tone = UI.loot_tone(rem_f)
                lp_paint(timer_fs, tone)
                bar_track.burn(rem_f / window_sec, tone)
            else
                local cd, rem_s, rem, prev_sec = sync_countdown(self._countdown, rw.batch_id, rw.closes_at or 0, window_sec, rem_f)
                self._countdown = cd
                Client.method(timer_fs, "SetText", tostring(rem))
                local tone = UI.loot_tone(rem_s)
                lp_paint(timer_fs, tone)
                bar_track.burn(rem_s / window_sec, tone)
                if rem > 0 and rem <= 5 and prev_sec ~= rem then
                    Client.play_clock_pulse(api, timer_fs)
                end
            end

            local characters = state.data and state.data.characters
            local roster = state.raid_members
            if not self.winner_classes or self.class_characters ~= characters or self.class_roster ~= roster then
                self.class_characters, self.class_roster = characters, roster
                self.winner_classes = {}
                for _, members in ipairs({characters or {}, roster or {}}) do
                    for _, member in ipairs(members) do
                        local name = Rule.lower_trim(member.name)
                        if name ~= "" and member.class and member.class ~= "UNKNOWN" and member.class ~= "" then
                            local previous = self.winner_classes[name]
                            if previous == nil then
                                self.winner_classes[name] = member.class
                            elseif previous ~= member.class then
                                self.winner_classes[name] = false
                            end
                        end
                    end
                end
            end
            local items = rw.all_items
            local total_items = #items
            local max_scroll = math.max(0, total_items - UI.RAIDER_VISIBLE_MAX)
            if self.scroll < 0 then self.scroll = 0 end
            if self.scroll > max_scroll then self.scroll = max_scroll end

            local above, below = 0, 0
            for i = 1, total_items do
                if items[i].usable ~= false and rw.status ~= "closed" and not rw.choices[items[i].slot_key] then
                    if i <= self.scroll then above = above + 1 elseif i > self.scroll + UI.RAIDER_VISIBLE_MAX then below = below + 1 end
                end
            end
            local top_y = UI.CLAIM_HEAD_H + 12
            if max_scroll > 0 then
                top_y = UI.CLAIM_HEAD_H + 34
                local first_i = self.scroll + 1
                local last_i = math.min(total_items, self.scroll + UI.RAIDER_VISIBLE_MAX)
                local label = string.format("Items %d-%d of %d", first_i, last_i, total_items)
                local unanswered = UI.unanswered_text(above, below)
                Client.method(scroll_lbl, "SetText", label)
                lp_paint(scroll_lbl, LP.C.muted)
                Client.method(scroll_lbl, "Show")
                Client.method(scroll_warn, "SetText", unanswered or "")
                Client.method(scroll_warn, unanswered and "Show" or "Hide")
                Client.method(scroll_up.button, "Show")
                Client.method(scroll_down.button, "Show")
                if self.scroll > 0 then Client.method(scroll_up.button, "Enable") else Client.method(scroll_up.button, "Disable") end
                if self.scroll < max_scroll then Client.method(scroll_down.button, "Enable") else Client.method(scroll_down.button, "Disable") end
            else
                Client.method(scroll_lbl, "Hide")
                Client.method(scroll_warn, "Hide")
                Client.method(scroll_up.button, "Hide")
                Client.method(scroll_down.button, "Hide")
            end

            local shown_n = math.min(total_items, UI.RAIDER_VISIBLE_MAX)

            for i = 1, UI.RAIDER_VISIBLE_MAX do
                local row = rows[i]
                local it = items[self.scroll + i]
                if it then
                    row.slot_key, row.batch = it.slot_key, rw.batch_id
                    row.item_id = it.item_id
                    row.item_link = it.link
                    local qr, qg, qb = quality_rgb(it.quality)
                    set_icon_display(api, row.icon, it.item_id, it.name, it.quality, it.icon or Client.get_item_icon(api, it.item_id, it.name) or [[Interface\Icons\INV_Misc_QuestionMark]])
                    set_border_color(row.icon_border, qr, qg, qb, 1)
                    local loading = rw.status == "waiting_info"
                    Client.method(row.name, "SetText", loading and it.usable == nil and "Loading item" or it.name)
                    if loading and it.usable == nil then
                        Client.safe_text_color(row.name, unpack(C.dim))
                    else
                        Client.safe_text_color(row.name, qr, qg, qb, 1)
                    end
                    local chosen = rw.choices[it.slot_key]
                    -- An Offspec answer ranks on the Offspec list, whatever the item is.
                    local list_name = chosen == "offspec" and "offspec" or it.prized and "prized" or "ordinary"
                    local show_choices = rw.status == "open" and it.usable ~= false
                    local place = show_choices and ledger and Ledger.position_line(ledger, list_name) or nil
                    local closed = rw.status == "closed"
                    local rec = state.night_by_slot[it.slot_key]
                    row.closed, row.item_name = closed, it.name
                    row.list = rec and rec.ledger or (it.result and it.result.ledger)
                    row.delivery = it.result and it.result.winner and (rec and rec.status == "given" and "Given" or "Delivery pending")
                    row.choice = chosen and choice_display_label(chosen) or (rw.received_at and "Pass")
                    row.place, row.prized = place, it.prized == true
                    row.age = place and Ledger.snapshot_note(now, ledger.generated_at, #(state.night_awards or {}) > 0)
                    Client.method(row.name, "ClearAllPoints")
                    Client.method(row.name, "SetPoint", "TOPLEFT", row.icon_box, "TOPRIGHT", 10, (show_choices and not place or loading) and -10 or -2)
                    Client.method(row.name, "SetWordWrap", false)
                    local open_text_w = inner_w - T.width.choices - UI.CLAIM_TEXT_X - 12
                    Client.method(row.name, "SetWidth", show_choices and open_text_w or closed and 240 or inner_w - UI.CLAIM_TEXT_X)
                    if row.standing then
                        if show_choices and place then
                            Client.method(row.standing, "SetWidth", open_text_w)
                            Client.method(row.standing, "SetText", place.place .. "   Credit " .. place.credit)
                            Client.method(row.standing, "Show")
                        else
                            Client.method(row.standing, "SetText", "")
                            Client.method(row.standing, "Hide")
                        end
                    end
                    local move = ledger and ledger.moves and ledger.moves[it.slot_key]
                    local change = move and move.before ~= move.after and ("Rank " .. move.before .. " to " .. move.after) or ""
                    row.move = change
                    Client.method(row.change, "SetText", change)
                    Client.method(row.change, closed and "Show" or "Hide")
                    Client.method(row.result, "SetWidth", closed and 240 or inner_w - UI.CLAIM_TEXT_X)
                    Client.method(row.b_need.button, show_choices and "Show" or "Hide")
                    Client.method(row.b_off.button, show_choices and "Show" or "Hide")
                    Client.method(row.b_pass.button, show_choices and "Show" or "Hide")
                    local self_won = false
                    if not show_choices and not loading then
                        local result = it.result
                        local label
                        if rw.status ~= "closed" then
                            label = "Cannot equip"
                        elseif rw.practice then
                            label = "Practice only"
                        elseif not result then
                            label = state.gaps and #state.gaps > 0 and "Getting result again" or "Waiting for result"
                        elseif result.closed_season then
                            label = "Season closed"
                        elseif result.winner then
                            local class = self.winner_classes[Rule.lower_trim(result.winner)]
                            local color = class and Client.class_color(api, class)
                            local display = UI.player_name(result.winner)
                            local name = color and ("|cff" .. color .. display .. "|r") or display
                            local me_name = Client.player_name(api)
                            self_won = type(me_name) == "string" and me_name ~= "" and Rule.lower_trim(result.winner) == Rule.lower_trim(me_name)
                            if self_won then
                                label = LP.CODE.glow .. "You won|r  " .. name
                            else
                                label = name .. " won"
                            end
                        else
                            label = "Unclaimed"
                        end
                        row.outcome = label
                        Client.apply_font(row.result, self_won and T.type.section or T.type.small, false, true)
                        lp_paint(row.result, C.dim)
                        Client.method(row.result, "SetText", label)
                        Client.method(row.result, "Show")
                    else
                        Client.method(row.result, "Hide")
                    end
                    if row.row_bg then Client.method(row.row_bg, self_won and "Show" or "Hide") end
                    if row.win_glow then
                        if self_won then
                            self._won_played = self._won_played or {}
                            if not self._won_played[it.slot_key] then
                                self._won_played[it.slot_key] = true
                                Client.play_win_glow(api, row.win_glow, 0.6)
                            end
                        else
                            Client.method(row.win_glow, "Hide")
                        end
                    end
                    row.status = Store.raider_status(state, now, {slot_key = it.slot_key, blocked = Client.chat_lockdown(api)})
                    if row.status.kind == "lost" then
                        Client.method(row.change, "SetText", LP.CODE.fail .. "Tell the raid lead|r")
                        Client.method(row.result, "Show")
                    end
                    if closed and Client.method(api.GameTooltip, "GetOwner") == row.hover_zone then row:show_result() end
                    UI.paint_claim(row, chosen, row.status.kind == "received")
                    Client.method(row.frame, "ClearAllPoints")
                    Client.method(row.frame, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad - UI.CLAIM_ROW_INSET, -(top_y + (i - 1) * UI.CLAIM_ROW_H))
                    Client.method(row.frame, "Show")
                else
                    row.slot_key = nil
                    row.item_id = nil
                    row.item_link = nil
                    Client.method(row.frame, "Hide")
                end
            end

            local closed = rw.status == "closed"
            Client.method(hide_btn.label, "SetText", closed and "Close" or "Hide")
            Client.method(tonight.button, closed and not rehearsal and "Show" or "Hide")
            Client.method(footer_fs, "SetText", demo and "Demo" or rw.practice and (closed and "Practice complete" or "Practice") or "")

            Client.method(title_fs, "SetWidth", demo and 220 or 260)
            Client.method(demo_exit_btn.button, demo and "Show" or "Hide")
            Client.method(hide_btn.button, "Show")

            -- The text controls stand in the header, left of the time.
            for _, b in ipairs({hide_btn, demo_exit_btn}) do
                Client.method(b.button, "ClearAllPoints")
                Client.method(b.button, "SetPoint", "RIGHT", frame, "TOPRIGHT", -(32 + (closed and 0 or 44) + (demo and b == hide_btn and 82 or 0)), -UI.CLAIM_HEAD_H / 2)
            end
            local has_foot = demo or rw.practice or closed
            local total_h = top_y + shown_n * UI.CLAIM_ROW_H + (has_foot and 30 or 10)
            Client.method(frame, "SetHeight", total_h)
        end

        return view
    end)

    if not ok then
        return nil, type(built) == "string" and built or "claim_ui_build_failed"
    end
    return built
end

-- The corner bar lets the raider retry if the full claim window fails to open.
function UI.create_claim_retry(api, on_action)
    if not api.UIParent then return nil, "ui_parent_unavailable" end
    local btn = Client.create_frame(api, "Button", UI.CLAIM_RETRY_NAME, api.UIParent)
    if not btn then return nil, "claim_retry_unavailable" end

    local ok, built = Client.xcall(function()
        Client.method(btn, "SetSize", 310, 34)
        Client.method(btn, "SetFrameStrata", "DIALOG")
        Client.method(btn, "EnableMouse", true)
        Client.method(btn, "SetClampedToScreen", true)
        Client.method(btn, "RegisterForClicks", "LeftButtonUp")
        Client.method(btn, "SetPoint", "BOTTOMRIGHT", api.UIParent, "BOTTOMRIGHT", -24, 120)

        UI.kit.register(api, btn, "claim_retry")
        UI.make_surface(btn)
        local fill = UI.make_cut(btn, C.ok)
        Client.method(fill, "SetPoint", "BOTTOMLEFT", btn, "BOTTOMLEFT", 10, 4)
        local label = make_font(api, btn, "GameFontHighlight", "LEFT")
        Client.method(label, "SetPoint", "LEFT", btn, "LEFT", 10, 2)
        Client.method(label, "SetWidth", 238)
        Client.method(label, "SetWordWrap", true)
        local time = make_font(api, btn, "GameFontHighlight", "RIGHT")
        Client.method(time, "SetPoint", "RIGHT", btn, "RIGHT", -10, 2)
        Client.method(time, "SetWidth", 48)
        local view = {frame = btn, button = btn, label = label, time = time, fill = fill}
        LP.hover(api, btn, function()
            if not view.target then return end
            local lines = {{text = "Open claim window", tone = "title"}}
            for _, item in ipairs(view.target.visible_items) do
                lines[#lines + 1] = {text = item.name:gsub("|", "||") .. (item.prized and "  Prized" or "")}
            end
            return lines
        end)
        Client.method(btn, "SetScript", "OnMouseDown", function() view.press = view.target end)
        Client.method(btn, "SetScript", "OnClick", function()
            local target = view.press
            if target == nil then target = view.target end
            view.press = nil
            if target and target == view.target then on_action("retry_raider_claim", target, view.batch) end
        end)
        Client.method(btn, "Hide")
        function view:show() Client.method(btn, "Show") end
        function view:hide()
            if self.press then self.press = false end
            self.target, self.batch, self.shown, self.first = nil, nil, nil, nil
            Client.method(btn, "Hide")
        end
        function view:is_shown() return Client.method(btn, "IsShown") == true end
        function view:render(state, now)
            local rw = state and state.raider_window
            local first = rw and rw.visible_items and rw.visible_items[1]
            if not first or rw.hidden or rw.status ~= "open" or now >= rw.closes_at then self:hide(); return end
            if self.target ~= rw or self.batch ~= rw.batch_id or self.first ~= first then
                if self.press then self.press = false end
                self.target, self.batch, self.first, self.shown = rw, rw.batch_id, first, nil
                Client.method(label, "SetText", (first.name:gsub("|", "||")))
                Client.method(btn, "SetHeight", math.max(34, (Client.method(label, "GetStringHeight") or 16) + 16))
            end
            local seconds = math.ceil(rw.closes_at - now)
            if seconds == self.shown then return end
            self.shown = seconds
            Client.method(time, "SetText", seconds .. "s")
            local duration = math.max(1, tonumber(rw.window_sec) or 30)
            UI.burn(fill, 290, seconds / duration, UI.loot_tone(seconds))
        end
        return view
    end)

    if not ok then
        return nil, type(built) == "string" and built or "claim_retry_build_failed"
    end
    return built
end

function UI.update_popup_copy(newer, current, is_officer)
    local version_line = type(newer) == "string"
        and ("Tiger Team addon " .. newer .. " is available. You have " .. tostring(current) .. ".")
        or "A Tiger Team addon update is available."
    if is_officer then
        return {
            version_line = version_line,
            body_line = "After the uploader updates the addon, type /reload. Restart WoW for a new install.",
        }
    end
    return {
        version_line = version_line,
        body_line = "If the Tiger app updated the addon, type /reload. Restart WoW for a new install.",
        fallback_line = "Get the Tiger app at " .. LP.CODE.accent .. "tigerteam.gg/addon|r",
    }
end

-- The notes of each addon release that players read, newest first. The first entry is the installed
-- version, the same as the TOC. A release with totem news sets open_totems = true to show the Open Totems button.
-- Keep the releases that a player can have skipped: the popup shows the unread ones once, and a line
-- that two releases share shows once. The popup has room for UI.NEWS_MAX_BULLETS lines.
UI.NEWS_MAX_BULLETS = 8
UI.RELEASE_NOTES = {
    {
        version = "0.16.0",
        headline = "New pages and HUD sliders",
        sections = {
            {title = "Navigation and pages", bullets = {
                "Sidebar groups Me, Loot, Raid, and Guild, with Profile (Character, Coach) and Drops (Tonight, Catalog, Closeout, Records).",
                "Added Directory, Market, Guild Bank, Lockouts, Bounties, Catalog, Simulator, Duties, Summons, Bench, Autopsy, and Survival.",
            }},
            {title = "Windows and HUD", bullets = {
                "New Settings -> Windows & HUD tab adds opacity and scale sliders, shared HUD fonts, text outlines, and Lock all.",
                "Click the gear on any floating HUD window to jump to its settings. Locking a window also disables resizing.",
            }},
            {title = "Guide", bullets = {
                "Use /qm guide or tigerteam.gg/addon to see what every page does.",
            }},
        },
        tips = {},
    },
    {
        version = "0.15.4",
        headline = "Quieter gear check",
        sections = {
            {title = "Raid Tools", bullets = {
                "Gear checks no longer warn about a missing shoulder enchant.",
            }},
        },
        tips = {},
    },
    {
        version = "0.15.3",
        headline = "Smoother login",
        sections = {
            {title = "Professions", bullets = {
                "Logging in or reloading inside a dungeon or raid no longer stops the addon from loading.",
            }},
        },
        tips = {},
    },
    {
        version = "0.15.2",
        headline = "Warlock pull checks",
        sections = {
            {title = "Raid Tools", bullets = {
                "Pull checks show active Spellstones, Firestones and Demonic Sacrifice.",
            }},
        },
        tips = {},
    },
    {
        version = "0.15.1",
        headline = "Missing enchants",
        sections = {
            {title = "Discord bot", bullets = {
                "The bot can now tell you which enchants you are missing.",
            }},
        },
        tips = {},
    },
    {
        version = "0.15.0",
        headline = "New look, live standings",
        sections = {
            {title = "Every page", bullets = {
                "Every page has a new look and shows more at once.",
            }},
            {title = "Loot", bullets = {
                "Standings and History update as soon as an item is given.",
                "Tonight's loot stays after you relog or reload.",
                "Your choice turns solid when the loot master has it.",
                "Use /qm to reopen hidden results for 10 minutes.",
            }},
            {title = "Raid check", bullets = {
                "Problems come first. Select All to see everyone.",
            }},
        },
        tips = {{"/qm settings", "Review your addon settings."}},
    },
    {
        version = "0.14.18",
        headline = "Character privacy",
        sections = {
            {title = "Guild sync", bullets = {
                "Quartermaster skips scans and uploads for characters outside Tiger Team.",
            }},
        },
        tips = {{"/qm settings", "Review your addon settings."}},
    },
    {
        version = "0.14.17",
        headline = "Maintenance update",
        sections = {
            {title = "Quartermaster", bullets = {
                "Improved protection for saved data during resets.",
            }},
        },
        tips = {{"/qm settings", "Review your addon settings."}},
    },
    {
        version = "0.14.16",
        headline = "Legendary loot",
        sections = {
            {title = "Legendary list", bullets = {
                "You can now get the Twisted Bough in this season's opening Prized Main Spec order.",
                "You can now pass a Bough within 60 seconds. If you do nothing, you keep it.",
                "Your closed Bough claim stays closed if the loot master changes.",
                "When the raid ends, blocked Boughs stay on hold for review.",
            }},
            {title = "Raid Tools and Events", bullets = {
                "Your Events changes now wait until you leave combat, raids and instances to reload.",
                "The Raid groups switch in Settings now reads Raid groups, invites and totems.",
            }},
        },
        tips = {{"/qm settings", "You can check your Raid Tools switches."}},
    },
    {
        version = "0.14.15",
        headline = "Clearer loot, movable totems",
        sections = {
            {title = "Loot", bullets = {
                "You can now see every drop and who won it, even if you could not roll.",
            }},
            {title = "Raid Tools", bullets = {
                "You can now move the totem window if you are a shaman, raid leader or assistant.",
                "Events can sync even if work orders fail.",
            }},
        },
        tips = {{"/qm demo raider", "You can try a roll and see sample winners."}},
    },
    {
        version = "0.14.14",
        headline = "Boss strategies",
        sections = {
            {title = "Raid Tools", bullets = {
                "You now get a warning if the selected boss strategy is missing on your PC.",
            }},
        },
        tips = {{"/qm", "You can open or close Quartermaster."}},
    },
    {
        version = "0.14.13",
        headline = "Roster levels and performance checks",
        sections = {
            {title = "Guild roster", bullets = {
                "Your character level is now included in roster scans when the game shows it.",
            }},
            {title = "Optional checks", bullets = {
                "You can now check frame delays and memory with /qm qa start. Use /qm qa stop to see your results.",
                "Your new error reports include counts only if you run /qm qa share.",
            }},
        },
        tips = {{"/qm", "You can open or close Quartermaster."}},
    },
    {
        version = "0.14.12",
        headline = "A lighter Quartermaster",
        sections = {
            {title = "Performance", bullets = {
                "When you open Loot, Quartermaster now uses less memory. It also does less work during busy raids.",
                "Raid Overview now loads only when you first open it.",
                "Your loot and cooldown displays now skip data the game hides.",
            }},
        },
        tips = {{"/qm", "You can open or close Quartermaster."}},
    },
    {
        version = "0.14.11",
        headline = "Clearer error reports",
        sections = {
            {title = "Error reports", bullets = {
                "If you linked the uploader, your error reports now include game events and source lines.",
                "You can now stop error reports and clear saved reports with /qm diagnostics off.",
            }},
        },
        tips = {{"/qm diagnostics", "You can check if error reports are on."}},
    },
}
-- The release that is installed.
UI.WHATS_NEW = UI.RELEASE_NOTES[1]

local function news_key(line)
    return (line:lower():gsub("%s+", " "):match("^ ?(.-) ?$"))
end

-- The popup for a player whose last read release is `seen`: the installed release alone, or every release
-- after `seen` when that is a plain older version. A section title and a line show once, newest first.
function UI.news_since(seen)
    local newest = UI.RELEASE_NOTES[1]
    local sections, by_title, shown, count = {}, {}, {}, 0
    local open_totems = false
    for _, notes in ipairs(UI.RELEASE_NOTES) do
        if notes == newest or (Rule.is_update_version(seen) and Rule.is_newer_version(notes.version, seen)) then
            open_totems = open_totems or notes.open_totems == true
            for _, section in ipairs(notes.sections) do
                for _, bullet in ipairs(section.bullets) do
                    local key = news_key(bullet)
                    if not shown[key] and count < UI.NEWS_MAX_BULLETS then
                        shown[key] = true
                        count = count + 1
                        local target = by_title[section.title]
                        if not target then
                            target = {title = section.title, bullets = {}}
                            by_title[section.title] = target
                            sections[#sections + 1] = target
                        end
                        target.bullets[#target.bullets + 1] = bullet
                    end
                end
            end
        end
    end
    return {version = newest.version, headline = newest.headline, sections = sections, tips = newest.tips,
        open_totems = open_totems, merged = Rule.is_update_version(seen) and Rule.is_newer_version(newest.version, seen)}
end

function UI.create_chain_view(api, on_answer)
    if not api.UIParent then return nil end
    local frame = Client.create_frame(api, "Frame", "TigerQuartermasterChainOffer", api.UIParent)
    if not frame then return nil end
    Client.method(frame, "SetScale", UI.raid_window_scale(api))
    Client.method(frame, "SetPoint", "CENTER", api.UIParent, "CENTER", 0, 135)
    Client.method(frame, "SetSize", 416, 150)
    Client.method(frame, "SetFrameStrata", "DIALOG")
    Client.method(frame, "SetClampedToScreen", true)
    make_movable(frame)
    local title = UI.make_head(api, frame, "")
    local body = make_font(api, frame, "GameFontHighlight", "LEFT")
    Client.method(body, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 16, -54)
    Client.method(body, "SetWidth", 384)
    Client.method(body, "SetWordWrap", true)
    local keep = make_button(api, frame, 92, UI.PAGE.ACTION_H, "Keep it", "GameFontNormal", function() on_answer("keep") end)
    UI.set_primary(keep)
    local pass = make_button(api, frame, 122, UI.PAGE.ACTION_H, "Pass this copy", "GameFontNormal", nil)
    local offer_key
    local confirm = confirm_in_place(api, pass, function() on_answer("pass") end, "Confirm pass", function() return offer_key end)
    Client.method(pass.button, "SetPoint", "BOTTOMRIGHT", frame, "BOTTOMRIGHT", -16, 12)
    Client.method(keep.button, "SetPoint", "RIGHT", pass.button, "LEFT", -8, 0)
    Client.method(frame, "Hide")

    local status_frame = Client.create_frame(api, "Frame", nil, api.UIParent)
    if not status_frame then return nil end
    Client.method(status_frame, "SetPoint", "TOP", api.UIParent, "TOP", 0, -42)
    Client.method(status_frame, "SetSize", 500, 42)
    local status = make_font(api, status_frame, "GameFontHighlightSmall", "CENTER")
    Client.method(status, "SetPoint", "TOP", status_frame, "TOP", 0, 0)
    Client.method(status, "SetWidth", 500)
    Client.method(status, "SetWordWrap", true)
    Client.method(status, "Hide")

    local result = {frame = frame, status = status, keep = keep, pass = pass}
    function result:render(line, offer, now, data)
        Client.method(status, "SetText", line or "")
        Client.method(status, line and "Show" or "Hide")
        offer_key = offer and table.concat({offer.copy_key, offer.code, offer.deadline}, "|")
        confirm.refresh()
        if not offer then Client.method(frame, "Hide") return end
        local item = tonumber(offer.copy_key:match(":(%d+):%d+$"))
        local name = item == Rule.BOUGH_ID and Rule.BOUGH_NAME or "This precursor"
        Client.method(title, "SetText", name)
        local chain_name = "the Legendary list"
        for _, row in ipairs(data and data.chains or {}) do
            if row.precursor_id == item then chain_name = "the " .. row.name .. " list" break end
        end
        if item == Rule.BOUGH_ID then chain_name = "the Taldramir list" end
        local left = math.max(0, (offer.local_deadline or offer.deadline) - now)
        local text = string.format("You keep it in %d:%02d. If you pass, the next player gets it. You cannot undo a pass.\nYou are next on %s. No credit or Queue change.",
            math.floor(left / 60), left % 60, chain_name)
        text = text .. "\nTo pass by whisper, send PASS " .. offer.code .. " to the loot master."
        if offer.renewed then
            text = "The loot master changed. Your offer is open again. If you passed, pass again.\n\n" .. text
        end
        local raids = offer.unreported_raids or (data and data.unreported_raids) or {}
        for _, id in ipairs(raids) do text = text .. string.format("\nRaid #%d has no loot report yet.", id) end
        Client.method(body, "SetText", text)
        Client.method(frame, "SetHeight", math.max(150, (Client.method(body, "GetStringHeight") or 0) + 104))
        Client.method(frame, "Show")
    end
    return result
end

function UI.create_news_popup(api, on_dismiss, on_open_totems, notice)
    notice = notice or UI.news_since(nil)
    if not api.UIParent then return nil, "ui_parent_unavailable" end
    local frame = Client.create_frame(api, "Frame", "TigerQuartermasterNewsPopup", api.UIParent)
    if not frame then return nil, "news_popup_unavailable" end
    local ok, view = Client.xcall(function()
        Client.method(frame, "SetSize", 440, 412)
        Client.method(frame, "SetFrameStrata", "DIALOG")
        if type(frame.SetToplevel) == "function" then Client.method(frame, "SetToplevel", true) end
        make_movable(frame)
        Client.method(frame, "SetPoint", "CENTER", api.UIParent, "CENTER", 0, 40)
        local _, close = UI.make_head(api, frame, "What's new in " .. notice.version, on_dismiss)
        local function label(parent, font, x, y, width, value)
            local fs = make_font(api, parent, font, "LEFT")
            Client.method(fs, "SetPoint", "TOPLEFT", parent, "TOPLEFT", x, y)
            Client.method(fs, "SetWidth", width)
            Client.method(fs, "SetWordWrap", true)
            Client.method(fs, "SetText", value)
            return fs
        end
        label(frame, "GameFontNormal", 14, -54, 412, notice.headline)
        -- Keep the named popup. Replace its contents once after the unread releases are dismissed.
        local body
        local function render(content)
            if body then Client.method(body, "Hide") end
            body = Client.create_frame(api, "Frame", nil, frame)
            Client.method(body, "SetAllPoints", frame)
            local y = 80
            for _, section in ipairs(content.sections) do
                Client.safe_text_color(label(body, "GameFontHighlight", 14, -y, 412, section.title), unpack(C.mut))
                y = y + 20
                for _, bullet in ipairs(section.bullets) do
                    local square = Client.safe_color_texture(body, "ARTWORK", unpack(C.brand))
                    if square then Client.method(square, "SetPoint", "TOPLEFT", body, "TOPLEFT", 14, -y - 6); Client.method(square, "SetSize", 4, 4) end
                    local fs = label(body, "GameFontHighlight", 26, -y, 400, bullet)
                    y = y + math.max(16, Client.method(fs, "GetStringHeight") or 16) + 6
                end
                y = y + 8
            end
            if #content.tips > 0 then
                Client.safe_text_color(label(body, "GameFontHighlight", 14, -y, 412, "Try it now"), unpack(C.mut))
                y = y + 20
            end
            for _, tip in ipairs(content.tips) do
                local row = Client.create_frame(api, "Frame", nil, body)
                Client.method(row, "SetPoint", "TOPLEFT", body, "TOPLEFT", 14, -y)
                label(row, "GameFontNormal", 0, 0, 150, LP.CODE.accent .. tip[1] .. "|r")
                local fs = label(row, "GameFontHighlight", 154, 0, 258, tip[2])
                local height = math.max(16, Client.method(fs, "GetStringHeight") or 16)
                Client.method(row, "SetSize", 412, height)
                y = y + height + 6
            end
            Client.method(frame, "SetHeight", math.min(560, y + 56))
        end
        render(notice)
        local hint = make_font(api, frame, "GameFontDisableSmall", "LEFT")
        Client.method(hint, "SetPoint", "BOTTOMLEFT", frame, "BOTTOMLEFT", 14, 18)
        Client.method(hint, "SetText", "Read again with /qm news")
        local got = make_button(api, frame, 96, UI.PAGE.ACTION_H, "Close", "GameFontNormal", on_dismiss)
        Client.method(got.button, "SetPoint", "BOTTOMRIGHT", frame, "BOTTOMRIGHT", -14, 12)
        UI.set_primary(got)
        local open = make_button(api, frame, 110, UI.PAGE.ACTION_H, "Open Totems", "GameFontNormalSmall", on_open_totems)
        Client.method(open.button, "SetPoint", "RIGHT", got.button, "LEFT", -8, 0)
        local result = {frame = frame, open_btn = open, got_btn = got, close_btn = close}
        function result:show(groups, current_only)
            if current_only and notice.merged then
                notice = UI.news_since(nil)
                render(notice)
            end
            local hub = (type(api) == "table" and api[UI.MAIN_FRAME_NAME]) or UI._main_frame
            local hub_level = hub and Client.method(hub, "GetFrameLevel") or 1
            local target_level = math.max(Client.method(frame, "GetFrameLevel") or 1, hub_level + 30, 66)
            Client.order_window(frame, "DIALOG", target_level)
            Client.method(open.button, groups and "Show" or "Hide")
            Client.method(frame, "Show")
            if type(frame.Raise) == "function" then Client.method(frame, "Raise") end
        end
        function result:hide() Client.method(frame, "Hide") end
        function result:is_shown() return Client.method(frame, "IsShown") == true end
        Client.method(frame, "Hide")
        UI.kit.dismissible(api, frame, on_dismiss)
        return result
    end)
    if not ok then return nil, view end
    return view
end

function UI.create_update_popup(api, on_dismiss)
    if not api.UIParent then return nil, "ui_parent_unavailable" end
    local frame = Client.create_frame(api, "Frame", UI.UPDATE_POPUP_NAME, api.UIParent)
    if not frame then return nil, "update_popup_unavailable" end

    local ok, built = Client.xcall(function()
        local w = UI.UPDATE_POPUP_WIDTH
        local pad = 14
        local inner_w = w - (pad * 2)

        Client.method(frame, "SetSize", w, 182)
        -- Stay below DIALOG so a loot claim window or claim retry always renders above it.
        Client.method(frame, "SetFrameStrata", "HIGH")
        make_movable(frame)
        Client.method(frame, "SetPoint", "CENTER", api.UIParent, "CENTER", 0, 110)

        local title_fs = UI.make_head(api, frame, "Update available")

        local version_fs = make_font(api, frame, "GameFontNormal", "LEFT")
        Client.method(version_fs, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad, -54)
        Client.method(version_fs, "SetWidth", inner_w)
        Client.safe_text_color(version_fs, unpack(C.ink))

        local body_fs = make_font(api, frame, "GameFontHighlightSmall", "LEFT")
        Client.method(body_fs, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad, -78)
        Client.method(body_fs, "SetWidth", inner_w)
        Client.safe_text_color(body_fs, unpack(C.ink))

        local fallback_fs = make_font(api, frame, "GameFontDisableSmall", "LEFT")
        Client.method(fallback_fs, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad, -112)
        Client.method(fallback_fs, "SetWidth", inner_w)
        Client.safe_text_color(fallback_fs, unpack(C.mut))

        local ok_btn = make_button(api, frame, 88, UI.PAGE.ACTION_H, "OK", "GameFontNormal", function()
            if on_dismiss then on_dismiss() end
        end)
        Client.method(ok_btn.button, "SetPoint", "BOTTOMRIGHT", frame, "BOTTOMRIGHT", -pad, 14)
        UI.set_primary(ok_btn)

        Client.method(frame, "Hide")

        local view = {
            frame = frame,
            title_fs = title_fs,
            version_fs = version_fs,
            body_fs = body_fs,
            fallback_fs = fallback_fs,
            ok_btn = ok_btn,
        }

        function view:show() Client.method(frame, "Show") end
        function view:hide() Client.method(frame, "Hide") end
        function view:is_shown() return Client.method(frame, "IsShown") == true end

        UI.kit.dismissible(api, frame, on_dismiss)
        function view:render(newer, current, is_officer)
            local copy = UI.update_popup_copy(newer, current, is_officer)
            Client.method(version_fs, "SetText", copy.version_line)
            Client.method(body_fs, "SetText", copy.body_line)
            if copy.fallback_line then
                Client.method(fallback_fs, "SetText", copy.fallback_line)
                Client.method(fallback_fs, "Show")
                Client.method(frame, "SetHeight", 182)
            else
                Client.method(fallback_fs, "SetText", "")
                Client.method(fallback_fs, "Hide")
                Client.method(frame, "SetHeight", 156)
            end
        end

        return view
    end)

    if not ok then
        return nil, type(built) == "string" and built or "update_popup_build_failed"
    end
    return built
end

local function utf8_cut_banner(str, cut)
    if cut >= #str then return #str end
    while cut > 0 do
        local next_b = str:byte(cut + 1)
        if not next_b or next_b < 128 or next_b >= 192 then break end
        cut = cut - 1
    end
    return cut
end

local function trim_odd_pipe_banner(str)
    local pipes, pos = 0, #str
    while pos >= 1 and str:sub(pos, pos) == "|" do
        pipes = pipes + 1
        pos = pos - 1
    end
    return (pipes % 2 == 1) and str:sub(1, #str - 1) or str
end

local function fit_banner_subtitle(fs, text, max_w)
    Client.method(fs, "SetText", text)
    local measured = Client.method(fs, "GetUnboundedStringWidth") or Client.method(fs, "GetStringWidth")
    local function fits(candidate)
        Client.method(fs, "SetText", candidate)
        local w = Client.method(fs, "GetUnboundedStringWidth") or Client.method(fs, "GetStringWidth")
        if type(w) == "number" and w > 0 then
            return (w * 1.07) <= max_w
        end
        return (#candidate * 6.5) <= max_w
    end
    if type(measured) == "number" and measured > 0 then
        if (measured * 1.07) <= max_w then return text end
    elseif (#text * 6.5) <= max_w then
        return text
    end
    local lo, hi, best = 0, #text, "..."
    while lo <= hi do
        local mid = math.floor((lo + hi) / 2)
        local cut = utf8_cut_banner(text, mid)
        local prefix = trim_odd_pipe_banner((text:sub(1, cut):gsub("%s+$", "")))
        local candidate = prefix .. "..."
        if fits(candidate) then
            best = candidate
            lo = mid + 1
        else
            hi = mid - 1
        end
    end
    Client.method(fs, "SetText", best)
    return best
end

function UI.create_flight_news_banner(api, on_read, on_dismiss)
    if not api.UIParent then return nil, "ui_parent_unavailable" end
    local frame = Client.create_frame(api, "Frame", UI.FLIGHT_NEWS_NAME, api.UIParent)
    if not frame then return nil, "flight_news_unavailable" end

    local ok, built = Client.xcall(function()
        local w, h, pad = UI.FLIGHT_NEWS_WIDTH, UI.FLIGHT_NEWS_HEIGHT, 14
        local inner_w = w - (pad * 2)

        Client.method(frame, "SetSize", w, h)
        -- Stay below DIALOG so loot claims and claim retry always sit above this prompt.
        Client.method(frame, "SetFrameStrata", "HIGH")
        Client.method(frame, "EnableMouse", true)
        Client.method(frame, "SetPoint", "TOP", api.UIParent, "TOP", 0, -150)

        local bg = Client.safe_color_texture(frame, "BACKGROUND", unpack(C.panel))
        if bg then Client.method(bg, "SetAllPoints", frame) end
        local border = add_border(frame, Client.channels(C.bevel, 1))
        local accent_stripe = Client.safe_color_texture(frame, "ARTWORK", unpack(C.brand))
        if accent_stripe then
            Client.method(accent_stripe, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 1, -1)
            Client.method(accent_stripe, "SetPoint", "BOTTOMLEFT", frame, "BOTTOMLEFT", 1, 1)
            Client.method(accent_stripe, "SetWidth", 3)
            if type(accent_stripe.SetSnapToPixelGrid) == "function" then Client.method(accent_stripe, "SetSnapToPixelGrid", true) end
            if type(accent_stripe.SetTexelSnappingBias) == "function" then Client.method(accent_stripe, "SetTexelSnappingBias", 0) end
        end

        local title_fs = make_font(api, frame, "GameFontHighlight", "LEFT")
        Client.apply_font(title_fs, T.type.body, true)
        Client.method(title_fs, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad, -pad)
        Client.method(title_fs, "SetWidth", 220)
        Client.method(title_fs, "SetWordWrap", false)
        Client.method(title_fs, "SetMaxLines", 1)
        Client.method(title_fs, "SetText", "WoW News")
        Client.safe_text_color(title_fs, unpack(C.ink))

        local unread_fs = make_font(api, frame, "GameFontHighlightSmall", "RIGHT")
        Client.apply_font(unread_fs, T.type.small)
        Client.method(unread_fs, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -pad, -(pad + 1))
        Client.method(unread_fs, "SetWidth", 116)
        Client.method(unread_fs, "SetWordWrap", false)
        Client.method(unread_fs, "SetMaxLines", 1)
        Client.safe_text_color(unread_fs, unpack(C.brand))

        local sub_fs = make_font(api, frame, "GameFontHighlightSmall", "LEFT")
        Client.apply_font(sub_fs, T.type.small)
        Client.method(sub_fs, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad, -38)
        Client.method(sub_fs, "SetWidth", inner_w)
        Client.method(sub_fs, "SetWordWrap", false)
        Client.method(sub_fs, "SetMaxLines", 1)
        Client.safe_text_color(sub_fs, unpack(C.mut))

        local read_btn = make_button(api, frame, 96, UI.PAGE.ACTION_H, "Read news", "GameFontNormal", function()
            if on_read then on_read() end
        end)
        Client.method(read_btn.button, "SetPoint", "BOTTOMRIGHT", frame, "BOTTOMRIGHT", -pad, pad)
        UI.set_primary(read_btn)

        local dismiss_btn = make_button(api, frame, 84, UI.PAGE.ACTION_H, "Not now", "GameFontNormalSmall", function()
            if on_dismiss then on_dismiss() end
        end)
        Client.method(dismiss_btn.button, "SetPoint", "RIGHT", read_btn.button, "LEFT", -8, 0)

        Client.method(frame, "Hide")
        UI.kit.dismissible(api, frame, on_dismiss)

        local view = {
            frame = frame,
            bg = bg,
            border = border,
            accent_stripe = accent_stripe,
            title_fs = title_fs,
            unread_fs = unread_fs,
            sub_fs = sub_fs,
            read_btn = read_btn,
            dismiss_btn = dismiss_btn,
        }

        function view:show() Client.method(frame, "Show") end
        function view:hide() Client.method(frame, "Hide") end
        function view:is_shown() return Client.method(frame, "IsShown") == true end
        function view:render(unread, headline)
            Client.method(unread_fs, "SetText", tostring(unread or 0) .. " unread")
            local line = (type(headline) == "string" and headline ~= "") and headline or ""
            fit_banner_subtitle(sub_fs, line, inner_w)
        end

        return view
    end)

    if not ok then
        return nil, type(built) == "string" and built or "flight_news_build_failed"
    end
    return built
end

local function short_hub_name(name)
    if type(name) ~= "string" then return "" end
    local short = name:match("^([^,]+)") or name
    return (short:gsub("%s+$", ""))
end

local function measure_flight_width(fs, text)
    local measured = Client.method(fs, "GetUnboundedStringWidth") or Client.method(fs, "GetStringWidth")
    if type(measured) == "number" and measured > 0 then return math.ceil(measured) end
    return math.ceil(#(text or "") * 6.5)
end

local function format_flight_news_label(unread)
    local n = type(unread) == "number" and math.floor(unread) or 0
    if n > 9 then return "WoW News (9+)" end
    if n > 0 then return "WoW News (" .. tostring(n) .. ")" end
    return "WoW News"
end

function UI.create_flight_timer_bar(api, callbacks)
    if not api.UIParent then return nil, "ui_parent_unavailable" end
    local frame = Client.create_frame(api, "Frame", UI.FLIGHT_TIMER_NAME, api.UIParent)
    if not frame then return nil, "flight_timer_unavailable" end

    callbacks = type(callbacks) == "table" and callbacks or {}

    local ok, built = Client.xcall(function()
        local w, full_h, compact_h, pad = UI.FLIGHT_TIMER_WIDTH, UI.FLIGHT_TIMER_HEIGHT, UI.FLIGHT_TIMER_COMPACT_HEIGHT, 14
        local inner_w = w - (pad * 2)

        Client.method(frame, "SetSize", w, full_h)
        -- Stay below DIALOG so loot claims and claim retry always sit above this bar.
        Client.method(frame, "SetFrameStrata", "HIGH")
        make_movable(frame)
        Client.method(frame, "SetPoint", "TOP", api.UIParent, "TOP", 0, -150)
        Client.method(frame, "SetScript", "OnDragStop", function(self)
            Client.method(self, "StopMovingOrSizing")
            local p, _, rel, x, y = Client.method(self, "GetPoint")
            if p and x ~= nil and y ~= nil and callbacks.on_save_pos then
                local raw = Store.clean_frame_pos({
                    point = p,
                    rel = rel or p,
                    x = x,
                    y = y,
                })
                if raw then
                    local pos = Store.clean_frame_pos({
                        point = raw.point,
                        rel = raw.rel,
                        x = Client.snap_pixel(self, raw.x),
                        y = Client.snap_pixel(self, raw.y),
                    })
                    if pos then callbacks.on_save_pos(pos) end
                end
            end
        end)

        local bg = Client.safe_color_texture(frame, "BACKGROUND", unpack(C.rail))
        if bg then Client.method(bg, "SetAllPoints", frame) end
        local border = add_border(frame, Client.channels(C.bevel, 1))

        local timer_fs = make_font(api, frame, "GameFontHighlight", "RIGHT")
        Client.apply_font(timer_fs, T.type.body)
        Client.method(timer_fs, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -pad, -10)
        Client.method(timer_fs, "SetWidth", 68)
        Client.method(timer_fs, "SetWordWrap", false)
        Client.method(timer_fs, "SetMaxLines", 1)
        Client.safe_text_color(timer_fs, unpack(C.mut))

        local origin_fs = make_font(api, frame, "GameFontHighlight", "LEFT")
        Client.apply_font(origin_fs, T.type.body)
        Client.method(origin_fs, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad, -10)
        Client.method(origin_fs, "SetWordWrap", false)
        Client.method(origin_fs, "SetMaxLines", 1)
        Client.safe_text_color(origin_fs, unpack(C.mut))

        local arrow_fs = make_font(api, frame, "GameFontHighlight", "LEFT")
        Client.apply_font(arrow_fs, T.type.body)
        Client.method(arrow_fs, "SetPoint", "LEFT", origin_fs, "RIGHT", 0, 0)
        Client.method(arrow_fs, "SetWordWrap", false)
        Client.method(arrow_fs, "SetMaxLines", 1)
        Client.method(arrow_fs, "SetText", " > ")
        Client.safe_text_color(arrow_fs, unpack(C.dim))

        local dest_fs = make_font(api, frame, "GameFontHighlight", "LEFT")
        Client.apply_font(dest_fs, T.type.body, true)
        Client.method(dest_fs, "SetPoint", "LEFT", arrow_fs, "RIGHT", 0, 0)
        Client.method(dest_fs, "SetPoint", "RIGHT", timer_fs, "LEFT", -8, 0)
        Client.method(dest_fs, "SetWordWrap", false)
        Client.method(dest_fs, "SetMaxLines", 1)
        Client.safe_text_color(dest_fs, unpack(C.ink))

        local bar = UI.make_bar(api, frame, inner_w, 6, {track = C.lift, no_lead = true})
        if bar then
            bar:set_color(unpack(C.brand))
            Client.method(bar.frame, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad, -37)
            bar:set_fill_shown(false)
            bar:set_ratio(0)
        end

        local badge = Client.create_frame(api, "Frame", nil, frame)
        Client.method(badge, "SetSize", 20, 20)
        Client.method(badge, "SetFrameLevel", ((bar and Client.method(bar.frame, "GetFrameLevel")) or 1) + 2)
        if bar then
            Client.method(badge, "SetPoint", "CENTER", bar.frame, "LEFT", 10, 0)
        end
        local badge_bg = Client.safe_color_texture(badge, "BACKGROUND", unpack(C.panel))
        if badge_bg then Client.method(badge_bg, "SetAllPoints", badge) end
        local badge_border = add_border(badge, unpack(C.brand))
        local badge_icon = Client.safe_icon_texture(badge, "ARTWORK")
        if badge_icon then
            Client.method(badge_icon, "SetPoint", "TOPLEFT", badge, "TOPLEFT", 1, -1)
            Client.method(badge_icon, "SetPoint", "BOTTOMRIGHT", badge, "BOTTOMRIGHT", -1, 1)
            Client.method(badge_icon, "SetTexCoord", 0.08, 0.92, 0.08, 0.92)
        end
        Client.method(badge, "Hide")

        local news_btn = make_button(api, frame, 112, UI.PAGE.ACTION_H, "WoW News", "GameFontNormalSmall", function()
            if callbacks.on_news then callbacks.on_news() end
        end)
        Client.method(news_btn.button, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad, -58)

        local land_btn = make_button(api, frame, UI.PAGE.ACTION_H, UI.PAGE.ACTION_H, "", "GameFontNormalSmall", function()
            if callbacks.on_land_early then callbacks.on_land_early() end
        end)
        style_choice_button(land_btn, "action", false)
        land_btn.icon = make_icon(land_btn.button, "land", 14)
        if land_btn.icon then
            Client.method(land_btn.icon, "SetVertexColor", unpack(C.brand))
        end
        Client.method(land_btn.button, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -pad, -58)
        Client.method(land_btn.button, "SetMotionScriptsWhileDisabled", true)
        local function show_land_tip(owner)
            local title = land_btn._stopping and "Stopping..." or "Land early"
            local body = land_btn._stopping
                and "Landing at the next stop."
                or "Come down at the next stop on the way."
            Client.info_tooltip(api, owner, title, {
                {left = body, color = C.dim, wrap = true},
            })
        end
        land_btn.show_tip = show_land_tip
        Client.method(land_btn.button, "SetScript", "OnEnter", show_land_tip)
        Client.method(land_btn.button, "SetScript", "OnLeave", function()
            Client.hide_item_tooltip(api)
        end)
        Client.method(land_btn.button, "Hide")

        local st = {
            active = nil,
            last_flight = nil,
            last_sec = nil,
            last_badge_x = nil,
            last_show_news = nil,
            last_unread = nil,
            last_can_land = nil,
            last_stopping = nil,
            last_h = full_h,
            tick_active = false,
            pos_applied = false,
        }

        local function stop_tick()
            st.tick_active = false
            Client.method(frame, "SetScript", "OnUpdate", nil)
        end

        local function position_badge(ratio)
            if not badge or not bar then return end
            local bx = math.max(10, math.min(inner_w - 10, ratio * inner_w))
            if bx ~= st.last_badge_x then
                st.last_badge_x = bx
                Client.method(badge, "SetPoint", "CENTER", bar.frame, "LEFT", bx, 0)
            end
        end

        local function update_display()
            local f = st.active
            if not f then return end
            local elapsed_s = math.max(0, Client.uptime(api) - (f.started_at or 0))
            local dur = f.duration
            if dur and dur > 0 then
                local rem = math.max(0, math.ceil(dur - elapsed_s))
                local ratio = math.max(0, math.min(1, elapsed_s / dur))
                if bar then bar:set_ratio(ratio) end
                position_badge(ratio)
                if rem ~= st.last_sec then
                    st.last_sec = rem
                    Client.method(timer_fs, "SetText", string.format("%d:%02d", math.floor(rem / 60), rem % 60))
                end
            else
                local sec = math.floor(elapsed_s)
                if sec ~= st.last_sec then
                    st.last_sec = sec
                    Client.method(timer_fs, "SetText", string.format("%d:%02d", math.floor(sec / 60), sec % 60))
                end
            end
        end

        local function on_flight_tick()
            if Client.method(frame, "IsShown") ~= true or not st.active then
                stop_tick()
                return
            end
            local on_taxi, taxi_ok = Client.on_taxi(api)
            if not taxi_ok then
                update_display()
                return
            end
            if not on_taxi then
                stop_tick()
                if callbacks.on_landed then callbacks.on_landed() end
                return
            end
            update_display()
        end

        local function sync_height()
            local target_h = (st.last_show_news or st.last_can_land) and full_h or compact_h
            if target_h ~= st.last_h then
                st.last_h = target_h
                Client.method(frame, "SetHeight", target_h)
            end
        end

        local function apply_news_button(show_news, unread)
            local want_show = show_news ~= false
            local n = type(unread) == "number" and math.max(0, math.floor(unread)) or 0
            if want_show ~= st.last_show_news or n ~= st.last_unread then
                st.last_show_news = want_show
                st.last_unread = n
                if want_show then
                    Client.method(news_btn.label, "SetText", format_flight_news_label(n))
                    if n > 0 then
                        UI.set_primary(news_btn)
                    else
                        style_choice_button(news_btn, "action", false)
                    end
                    Client.method(news_btn.button, "Show")
                else
                    Client.method(news_btn.button, "Hide")
                end
                sync_height()
            end
        end

        local function apply_land_button(can_land, stopping)
            local want_show = can_land == true
            local want_stop = stopping == true
            if want_show ~= st.last_can_land or want_stop ~= st.last_stopping then
                st.last_can_land = want_show
                st.last_stopping = want_stop
                land_btn._stopping = want_stop
                if want_show then
                    Client.method(land_btn.button, "Show")
                    Client.method(land_btn.button, want_stop and "Disable" or "Enable")
                    Client.method(land_btn.button, "SetAlpha", want_stop and 0.45 or 1)
                    if land_btn.icon then
                        Client.method(land_btn.icon, "SetVertexColor", unpack(want_stop and C.mut or C.brand))
                    end
                    if Client.tooltip_owned(api, land_btn.button) then
                        show_land_tip(land_btn.button)
                    end
                else
                    if Client.tooltip_owned(api, land_btn.button) then
                        Client.hide_item_tooltip(api)
                    end
                    Client.method(land_btn.button, "Hide")
                end
                sync_height()
            end
        end

        Client.method(frame, "HookScript", "OnHide", function()
            Client.method(frame, "StopMovingOrSizing")
            stop_tick()
            if Client.tooltip_owned(api, land_btn.button) then
                Client.hide_item_tooltip(api)
            end
        end)

        Client.method(frame, "Hide")

        local view = {
            frame = frame,
            bg = bg,
            border = border,
            origin_fs = origin_fs,
            arrow_fs = arrow_fs,
            dest_fs = dest_fs,
            timer_fs = timer_fs,
            bar = bar,
            badge = badge,
            badge_border = badge_border,
            badge_icon = badge_icon,
            news_btn = news_btn,
            land_btn = land_btn,
        }

        function view:show() Client.method(frame, "Show") end
        function view:hide()
            stop_tick()
            st.active = nil
            st.last_flight = nil
            st.last_sec = nil
            st.last_badge_x = nil
            if Client.tooltip_owned(api, land_btn.button) then
                Client.hide_item_tooltip(api)
            end
            Client.method(badge, "Hide")
            if bar then
                bar:set_fill_shown(false)
                bar:set_ratio(0)
            end
            Client.method(frame, "Hide")
        end
        function view:is_shown() return Client.method(frame, "IsShown") == true end
        function view:restore_position(pos)
            local valid = Store.clean_frame_pos(pos)
            Client.method(frame, "ClearAllPoints")
            if valid then
                Client.method(frame, "SetPoint", valid.point, api.UIParent, valid.rel, valid.x, valid.y)
            else
                Client.method(frame, "SetPoint", "TOP", api.UIParent, "TOP", 0, -150)
            end
            st.pos_applied = true
        end
        function view:reset_position()
            view:restore_position(nil)
        end
        function view:set_unread(unread, show_news)
            apply_news_button(show_news ~= false, unread)
        end
        function view:sync(flight, opts)
            if not flight then
                view:hide()
                return
            end
            opts = type(opts) == "table" and opts or {}
            if not st.pos_applied then
                view:restore_position(opts.pos)
            end
            st.active = flight
            if flight ~= st.last_flight then
                st.last_flight = flight
                st.last_sec = nil
                st.last_badge_x = nil
                local has_route = type(flight.origin) == "string" and flight.origin ~= ""
                    and type(flight.dest) == "string" and flight.dest ~= ""
                Client.method(dest_fs, "ClearAllPoints")
                if has_route then
                    local short_o = short_hub_name(flight.origin)
                    local short_d = short_hub_name(flight.dest)
                    Client.method(origin_fs, "SetText", short_o)
                    local ow = measure_flight_width(origin_fs, short_o)
                    Client.method(origin_fs, "SetWidth", math.min(132, math.max(12, ow + 2)))
                    Client.method(origin_fs, "Show")
                    Client.method(arrow_fs, "Show")
                    Client.method(dest_fs, "SetPoint", "LEFT", arrow_fs, "RIGHT", 0, 0)
                    Client.method(dest_fs, "SetPoint", "RIGHT", timer_fs, "LEFT", -8, 0)
                    Client.method(dest_fs, "SetText", short_d)
                else
                    Client.method(origin_fs, "Hide")
                    Client.method(arrow_fs, "Hide")
                    Client.method(dest_fs, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad, -10)
                    Client.method(dest_fs, "SetPoint", "RIGHT", timer_fs, "LEFT", -8, 0)
                    Client.method(dest_fs, "SetText", "On a flight path")
                end
                local has_dur = type(flight.duration) == "number" and flight.duration > 0
                Client.method(timer_fs, "ClearAllPoints")
                if has_dur then
                    Client.apply_font(timer_fs, T.type.title, false, true)
                    Client.method(timer_fs, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -pad, -7)
                    Client.safe_text_color(timer_fs, unpack(C.brand))
                else
                    Client.apply_font(timer_fs, T.type.body, false, true)
                    Client.method(timer_fs, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -pad, -10)
                    Client.safe_text_color(timer_fs, unpack(C.mut))
                end
                if bar then
                    bar:set_fill_shown(has_dur)
                    if not has_dur then bar:set_ratio(0) end
                end
                if has_dur then
                    local faction = flight.faction or Client.player_faction(api)
                    local icon_path = faction == "Horde"
                        and "Interface\\Icons\\Ability_Mount_Wyvern_01"
                        or "Interface\\Icons\\Ability_Mount_Gryphon_01"
                    if badge_icon then Client.method(badge_icon, "SetTexture", icon_path) end
                    Client.method(badge, "Show")
                else
                    Client.method(badge, "Hide")
                end
            end
            apply_news_button(opts.show_news ~= false, opts.unread)
            local can_land = opts.show_land_early ~= false and Client.can_request_early_landing(api)
            apply_land_button(can_land, flight.early_landing == true)
            if Client.method(frame, "IsShown") ~= true then
                Client.method(frame, "Show")
            end
            update_display()
            if not st.tick_active then
                st.tick_active = true
                Client.method(frame, "SetScript", "OnUpdate", on_flight_tick)
            end
        end

        return view
    end)

    if not ok then
        return nil, type(built) == "string" and built or "flight_timer_build_failed"
    end
    return built
end

function UI.create_flight_news_reader(api, on_close)
    if not api.UIParent then return nil, "ui_parent_unavailable" end
    local frame = Client.create_frame(api, "Frame", UI.FLIGHT_NEWS_READER_NAME, api.UIParent)
    if not frame then return nil, "flight_news_reader_unavailable" end

    local ok, built = Client.xcall(function()
        local w, h, pad = UI.FLIGHT_NEWS_READER_WIDTH, UI.FLIGHT_NEWS_READER_HEIGHT, 14
        local body_top = UI.HEAD_H + 8
        local body_h = h - body_top - 44

        Client.method(frame, "SetSize", w, h)
        -- Stay below DIALOG so loot claims and claim retry always sit above this reader.
        Client.method(frame, "SetFrameStrata", "HIGH")
        make_movable(frame)
        Client.method(frame, "SetPoint", "CENTER", api.UIParent, "CENTER", 0, -10)

        local title_fs, close_btn = UI.make_head(api, frame, "WoW News", on_close)
        if frame.qmBorder then set_border_color(frame.qmBorder, unpack(C.bevel)) end

        local body = Client.create_frame(api, "Frame", nil, frame)
        Client.method(body, "SetPoint", "TOPLEFT", frame, "TOPLEFT", pad, -body_top)
        Client.method(body, "SetSize", UI.PAGE.W, body_h)

        local status = make_font(api, frame, "GameFontHighlightSmall", "LEFT")
        Client.apply_font(status, T.type.small)
        Client.method(status, "SetPoint", "BOTTOMLEFT", frame, "BOTTOMLEFT", pad, 18)
        Client.method(status, "SetWidth", UI.PAGE.W - 88)
        Client.method(status, "SetWordWrap", false)
        Client.safe_text_color(status, unpack(C.mut))

        local prev_btn = make_button(api, frame, 32, UI.PAGE.ACTION_H, "<", nil, nil)
        Client.method(prev_btn.button, "SetPoint", "BOTTOMRIGHT", frame, "BOTTOMRIGHT", -(pad + 36), 12)
        local next_btn = make_button(api, frame, 32, UI.PAGE.ACTION_H, ">", nil, nil)
        Client.method(next_btn.button, "SetPoint", "BOTTOMRIGHT", frame, "BOTTOMRIGHT", -pad, 12)

        Client.method(frame, "Hide")
        UI.kit.dismissible(api, frame, on_close)

        return {
            frame = frame,
            border = frame.qmBorder,
            title_fs = title_fs,
            close_btn = close_btn,
            body = body,
            status = status,
            prev_btn = prev_btn,
            next_btn = next_btn,
            width = UI.PAGE.W,
            body_top = body_top,
            body_h = body_h,
            pad = pad,
        }
    end)

    if not ok then
        return nil, type(built) == "string" and built or "flight_news_reader_build_failed"
    end
    return built
end

-- Plain frames keep strategy text available during combat.
local STRATEGY_MUTED = LP.CODE.dim
UI.STRATEGY_EDIT_HINT = "Type { for a marker, @ for a player, / for a line type."
UI.STRATEGY_CHECK_TYPES = {{key = "buff", label = "Buff"}, {key = "consumable", label = "Consumable"},
    {key = "resist", label = "Resistance"}, {key = "durability", label = "Durability"}}
UI.STRATEGY_FORMAT_HELP = {
    "## Name  starts a phase.",
    "- text  adds a line to the phase.",
    "SUMMARY: text  one line for the whole boss.",
    "CD: when | player | ability | note  one cooldown. The note is optional.",
    "BUFF: name  a buff for the pull check.",
    "CONSUMABLE: name  an item for the pull check.",
    "RESIST: fire 120  a resistance for the pull check.",
    "DURABILITY: 80  minimum durability for the pull check.",
    "{skull}  puts a raid marker in the text.",
}

-- The lines of one strategy, in reading order. Each line is plain text from the data; the
-- caller renders markers and names. `cols` is a cooldown row (when, player, ability).
local function strategy_lines(item, player, opts)
    local lines = {}
    if item.edited then
        local who = type(item.edited_by) == "string" and item.edited_by ~= "" and (" by " .. item.edited_by) or ""
        lines[#lines + 1] = {text = "Edited in raid" .. who .. ", not confirmed.", summary = true}
    end
    if item.summary then lines[#lines + 1] = {text = item.summary, summary = true} end
    for _, phase in ipairs(item.phases or {}) do
        lines[#lines + 1] = {text = phase.name, heading = true}
        for _, line in ipairs(phase.lines or {}) do lines[#lines + 1] = {text = line, bullet = true} end
    end
    if #(item.cooldowns or {}) > 0 then
        lines[#lines + 1] = {text = "Cooldowns", heading = true}
        local next_own = true
        for _, cd in ipairs(item.cooldowns) do
            local own = cd.player:lower() == (player or ""):lower()
            lines[#lines + 1] = {cols = {cd.when, cd.player, cd.ability}, next = own and next_own, note = cd.note}
            if own then next_own = false end
        end
    end
    if opts and opts.pull_check then
        local check, rows = item.pull_check or {}, {}
        if #(check.buffs or {}) > 0 then rows[#rows + 1] = "Buffs: " .. table.concat(check.buffs, ", ") end
        if #(check.consumables or {}) > 0 then rows[#rows + 1] = "Consumables: " .. table.concat(check.consumables, ", ") end
        for _, resistance in ipairs(check.resistances or {}) do
            local school = resistance.school:sub(1, 1):upper() .. resistance.school:sub(2)
            rows[#rows + 1] = school .. " resistance: " .. resistance.min .. " or more"
        end
        if check.min_durability_pct then rows[#rows + 1] = "Durability: " .. check.min_durability_pct .. "% or more" end
        if #rows > 0 then
            lines[#lines + 1] = {text = "Pull check", heading = true}
            for _, row in ipairs(rows) do lines[#lines + 1] = {text = row, bullet = true} end
        end
    end
    return lines
end

local function strategy_rows(parent)
    return {max = 150, pool = {parent = parent}}
end

local function ensure_strategy_row(api, rows, i)
    local entry = rows[i]
    if entry then return entry end
    local row = Client.create_frame(api, "Frame", nil, rows.parent)
    Client.method(row, "SetScript", "OnEnter", function()
        if row.note then Client.strategy_tooltip(api, row, row.note) end
    end)
    Client.method(row, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    local own_bg = lp_fill(row, "BACKGROUND", Client.channels(C.sel, 0.90) and {Client.channels(C.sel, 0.90)} or C.sel)
    Client.method(own_bg, "SetAllPoints", row)
    -- Subtle 1px top/bottom bevel framing for own lines (no vertical colored left border).
    local own_top = make_line(row, "top", 1, C.bevel, "BORDER", 0.70)
    local own_bot = make_line(row, "bottom", 1, C.bevel, "BORDER", 0.70)
    local text = make_font(api, row, "GameFontHighlightSmall", "LEFT")
    Client.method(text, "SetJustifyV", "TOP")
    local cols = {}
    for c = 1, 3 do
        cols[c] = make_font(api, row, "GameFontHighlightSmall", "LEFT")
        Client.method(cols[c], "SetWordWrap", true)
    end
    Client.method(cols[2], "SetNonSpaceWrap", true)
    entry = {frame = row, text = text, cols = cols, bg = own_bg, own_top = own_top, own_bot = own_bot}
    Client.method(row, "Hide")
    rows[i] = entry
    return entry
end

-- The fonts of the strategy window: the font of the addon, four of the game, and the fonts of LibSharedMedia when it is loaded.
UI.STRATEGY_FACES = {
    {path = Client.READER_FACE, label = "Quartermaster"},
    {path = "Fonts\\FRIZQT__.TTF", label = "Friz Quadrata"},
    {path = "Fonts\\ARIALN.TTF", label = "Arial Narrow"},
    {path = "Fonts\\MORPHEUS.TTF", label = "Morpheus"},
    {path = "Fonts\\SKURRI.TTF", label = "Skurri"},
}
UI.STRATEGY_FONT_MIN, UI.STRATEGY_FONT_MAX, UI.STRATEGY_FONT_DEFAULT = 10, 20, 12
UI.STRATEGY_BG_DEFAULT = UI.HUD_BG_DEFAULT
UI.STRATEGY_OUTLINE_BELOW = UI.HUD_OUTLINE_BELOW
-- A game language that the addon font cannot show starts with the font of the game.
function UI.default_strategy_face(api)
    return UI.STRATEGY_FACES[Client.use_locale_font(api) and 2 or 1].path
end

UI.STRATEGY_PANEL_ALPHA = 1
UI.STRATEGY_MOVE_ALPHA = UI.HUD_MOVE_MIN_ALPHA

function UI.clamp_font(value)
    local n = tonumber(value)
    if not n then return nil end
    return math.max(UI.STRATEGY_FONT_MIN, math.min(UI.STRATEGY_FONT_MAX, math.floor(n + 0.5)))
end

function UI.strategy_faces(api)
    local faces, seen = {}, {}
    for _, face in ipairs(UI.STRATEGY_FACES) do faces[#faces + 1] = face; seen[face.path:lower()] = true end
    if type(api.LibStub) == "function" or (type(api.LibStub) == "table" and getmetatable(api.LibStub)) then
        local ok, media = pcall(api.LibStub, "LibSharedMedia-3.0", true)
        if ok and type(media) == "table" and type(media.List) == "function" and type(media.Fetch) == "function" then
            local ok_list, names = pcall(media.List, media, "font")
            if ok_list and type(names) == "table" then
                for _, name in ipairs(names) do
                    local ok_path, path = pcall(media.Fetch, media, "font", name)
                    if ok_path and type(path) == "string" and path ~= "" and not seen[path:lower()] then
                        seen[path:lower()] = true
                        faces[#faces + 1] = {path = path, label = tostring(name)}
                    end
                end
            end
        end
    end
    return faces
end

function UI.strategy_face_label(api, path)
    for _, face in ipairs(UI.strategy_faces(api)) do
        if face.path == path then return face.label end
    end
    return UI.strategy_face_label(api, UI.default_strategy_face(api))
end

-- Lays the rendered lines out top to bottom and gives the total height.
local function strategy_layout(api, rows, content, lines, width, outline, face, widen_owner)
    local used, body_font = 0, "GameFontHighlight"
    local body_px = T.type.reader.size
    local line_px = body_px + 2
    -- A filter can move an assignment past many text lines. Reuse the same
    -- three columns instead of adding column data to every intervening row.
    local limit = math.min(#lines, rows.max)
    local pool = rows.pool
    local text, assignment = 0, math.max(#pool, limit) + 1
    for i = 1, limit do
        local line = lines[i]
        if line.cols then assignment = assignment - 1 else text = text + 1 end
        local row = ensure_strategy_row(api, pool, line.cols and assignment or text)
        rows[i] = row
        if row then
            local gap = line.heading and i > 1 and 8 or 0
            local row_h
            if line.cols then
                if row._text_shown ~= false then
                    row._text_shown = false
                    Client.method(row.text, "Hide")
                end
                row._cols_shown = true
                local widths = widen_owner and {92, 140, 0} or {math.floor((width - 10) * 0.30), math.floor((width - 10) * 0.30), 0}
                widths[3] = width - 10 - widths[1] - widths[2]
                for c, fs in ipairs(row.cols) do
                    Client.apply_strategy_font(api, fs, body_font, outline, line.own and T.type.section or T.type.reader, face)
                    Client.method(fs, "SetWidth", widths[c] - 4)
                    Client.method(fs, "SetText", line.cols[c])
                end
                local owner = row.cols[2]
                local owner_width = Client.method(owner, "GetUnboundedStringWidth") or Client.method(owner, "GetStringWidth") or 0
                local owner_height = line_px
                if owner_width > widths[2] - 4 then
                    owner_height = Client.method(owner, "GetStringHeight") or line_px
                    -- The floating window wraps the owner to two lines. If the owner needs more lines,
                    -- use spare width from the ability column. If that is not enough, give the owner its own line.
                    if widen_owner or owner_height > 2 * line_px then
                        local target = math.ceil(owner_width) + (widen_owner and 4 or 3)
                        local ability = row.cols[3]
                        local measured = Client.method(ability, "GetUnboundedStringWidth") or Client.method(ability, "GetStringWidth")
                        local spare = measured and math.max(0, widths[3] - math.max(1, math.ceil(measured)) - 4) or 0
                        local extra = math.min(target - widths[2], spare)
                        widths[3], widths[2] = widths[3] - extra, widths[2] + extra
                        Client.method(owner, "SetWidth", widths[2] - 4)
                        owner_height = owner_width > widths[2] - 4 and Client.method(owner, "GetStringHeight") or line_px
                    end
                end
                local owner_on_next_line = not widen_owner and owner_width > 0 and owner_height > 2 * line_px
                if owner_on_next_line then
                    widths[2] = math.min(width - 10, math.ceil(owner_width) + 3)
                    widths[3] = width - 10 - widths[1]
                    Client.method(owner, "SetWidth", widths[2] - 4)
                    owner_height = line_px + (Client.method(owner, "GetStringHeight") or line_px)
                end
                local x = 6
                for c, fs in ipairs(row.cols) do
                    local below = c == 2 and owner_on_next_line
                    Client.method(fs, "ClearAllPoints")
                    Client.method(fs, "SetPoint", "TOPLEFT", row.frame, "TOPLEFT", below and 6 or x, below and -2 - line_px or -2)
                    Client.method(fs, "SetWidth", widths[c] - 4)
                    Client.method(fs, "Show")
                    if not below then x = x + widths[c] end
                end
                local other_height = line_px
                for _, index in ipairs({1, 3}) do
                    local fs = row.cols[index]
                    if (Client.method(fs, "GetUnboundedStringWidth") or 0) > widths[index] - 4 then
                        other_height = math.max(other_height, Client.method(fs, "GetStringHeight") or line_px)
                    end
                end
                if owner_on_next_line and other_height > line_px then
                    Client.method(owner, "ClearAllPoints")
                    Client.method(owner, "SetPoint", "TOPLEFT", row.frame, "TOPLEFT", 6, -2 - other_height)
                    owner_height = owner_height + other_height - line_px
                end
                row_h = math.max(other_height, owner_height) + 4
            else
                if row._cols_shown ~= false then
                    row._cols_shown = false
                    for c = 1, #row.cols do Client.method(row.cols[c], "Hide") end
                end
                Client.apply_strategy_font(api, row.text, line.heading and "GameFontNormalSmall" or body_font, outline, (line.heading or line.own) and T.type.section or T.type.reader, face)
                lp_paint(row.text, line.heading and C.glow or C.ink)
                local tx = line.bullet and 10 or 6
                local tw = math.max(1, width - (line.bullet and 16 or 12))
                if row._tx ~= tx then
                    row._tx = tx
                    Client.method(row.text, "ClearAllPoints")
                    Client.method(row.text, "SetPoint", "TOPLEFT", row.frame, "TOPLEFT", tx, -2)
                end
                if row._tw ~= tw then
                    row._tw = tw
                    Client.method(row.text, "SetWidth", tw)
                end
                if not row._wrap_set then
                    row._wrap_set = true
                    Client.method(row.text, "SetWordWrap", true)
                end
                if row._line_text ~= line.text then
                    row._line_text = line.text
                    Client.method(row.text, "SetText", line.text)
                end
                if row._text_shown ~= true then
                    row._text_shown = true
                    Client.method(row.text, "Show")
                end
                local measured = Client.method(row.text, "GetStringHeight")
                local plain = line.text:gsub("|T.-|t", "*"):gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "")
                local fallback = math.ceil(#plain / math.max(1, math.floor((width - 16) / 7))) * line_px
                row_h = math.max(line_px, type(measured) == "number" and measured > 0 and measured or fallback) + 4
            end
            local fy = -(used + gap)
            if row._fy ~= fy then
                row._fy = fy
                Client.method(row.frame, "ClearAllPoints")
                Client.method(row.frame, "SetPoint", "TOPLEFT", content, "TOPLEFT", 0, fy)
            end
            if row._fw ~= width or row._fh ~= row_h then
                row._fw, row._fh = width, row_h
                Client.method(row.frame, "SetSize", width, row_h)
            end
            row.frame.note = line.note
            local has_note = line.note ~= nil
            if row._mouse ~= has_note then
                row._mouse = has_note
                Client.method(row.frame, "EnableMouse", has_note)
            end
            local is_own = line.own == true
            if row._own ~= is_own then
                row._own = is_own
                Client.method(row.bg, is_own and "Show" or "Hide")
                if row.own_top then Client.method(row.own_top, is_own and "Show" or "Hide") end
                if row.own_bot then Client.method(row.own_bot, is_own and "Show" or "Hide") end
            end
            if row._shown ~= true then
                row._shown = true
                Client.method(row.frame, "Show")
            end
            row.top = used + gap
            row.heading = line.heading and true or false
            used = used + gap + row_h
            row.bottom = used
        end
    end
    for i = text + 1, assignment - 1 do
        local row = pool[i]
        if row and row.top then
            row.top, row.frame.note = nil, nil
            if row._shown ~= false then
                row._shown = false
                Client.method(row.frame, "Hide")
            end
        end
    end
    for i = #rows, limit + 1, -1 do rows[i] = nil end
    return used
end

-- A row shows when it fits inside the viewport. A row taller than the viewport shows while it crosses the viewport.
-- A heading shows only above a shown row, or when it is the last row.
local function strategy_show_full_rows(rows, scroll, height)
    local next_shown
    for i = #rows, 1, -1 do
        local row = rows[i]
        if row.top then
            local fits = row.top >= scroll and row.bottom <= scroll + height
            local tall = row.bottom - row.top > height and row.top < scroll + height and row.bottom > scroll
            local shown = (fits or tall) and (not row.heading or next_shown ~= false)
            if row._shown ~= shown then
                row._shown = shown
                Client.method(row.frame, shown and "Show" or "Hide")
            end
            next_shown = shown
        else
            if row._shown ~= false then
                row._shown = false
                Client.method(row.frame, "Hide")
            end
        end
    end
end
UI.strategy_show_full_rows = strategy_show_full_rows

-- The lines that the window shows. One row for each filter; role is the role that the lines must have.
UI.STRATEGY_FILTERS = {
    {key = "all", label = "All lines"},
    {key = "mine", label = "My lines", empty = "No lines name you for this boss."},
    {key = "tank", label = "Tank lines", role = "tank", empty = "No tank lines for this boss."},
    {key = "healer", label = "Healer lines", role = "healer", empty = "No healer lines for this boss."},
}
UI.STRATEGY_FILTER_BY_KEY = {}
for _, spec in ipairs(UI.STRATEGY_FILTERS) do UI.STRATEGY_FILTER_BY_KEY[spec.key] = spec end

local function line_kept(Strategy, spec, line, rendered, roles, ability_roles)
    if spec.role then
        if line.cols then
            return Strategy.cooldown_for_role({player = line.cols[2], ability = line.cols[3]}, spec.role, roles, ability_roles)
        end
        return Strategy.line_for_role(line.text, spec.role, roles)
    end
    return rendered.own == true or (spec.key == "mine" and spec.own_role ~= nil and not line.cols
        and Strategy.line_for_role(line.text, spec.own_role, {}))
end

local strat_idx_player, strat_idx_n, strat_idx_val
local strat_idx_names, strat_idx_colors = {}, {}

-- Renders markers, class colors, and the own name of each line. With a filter, lines that do not fit are left
-- out, a heading with no line under it goes too, and the last row gives the count of lines that are hidden.
-- ctx: {roles = {[lower name] = role}, ability_roles = {[lower ability] = role}}.
local function strategy_render(lines, player, roster, filter, item, ctx, muted_code)
    local Strategy = ns.Strategy
    local muted = muted_code or STRATEGY_MUTED
    local spec = UI.STRATEGY_FILTER_BY_KEY[filter] or UI.STRATEGY_FILTER_BY_KEY.all
    if spec.key == "mine" and ctx and ctx.roles and player then
        spec = {key = spec.key, label = spec.label, empty = spec.empty, own_role = ctx.roles[player:lower()]}
    end
    local active = spec.key ~= "all" and item ~= nil
    local n_ros = roster and #roster or 0
    local names
    if strat_idx_val and strat_idx_player == player and strat_idx_n == n_ros then
        local same = true
        for i = 1, n_ros do
            local r = roster[i]
            if r.name ~= strat_idx_names[i] or r.color ~= strat_idx_colors[i] then same = false; break end
        end
        if same then names = strat_idx_val end
    end
    if not names then
        names = Strategy.name_index(player, roster)
        strat_idx_player, strat_idx_n, strat_idx_val = player, n_ros, names
        for i = 1, n_ros do
            local r = roster[i]
            strat_idx_names[i], strat_idx_colors[i] = r.name, r.color
        end
        for i = n_ros + 1, #strat_idx_names do strat_idx_names[i], strat_idx_colors[i] = nil, nil end
    end
    local ctx_roles = ctx and ctx.roles or nil
    local ctx_ab_roles = ctx and ctx.ability_roles or nil
    local out, hidden, body = {}, 0, 0
    for i = 1, #lines do
        local line = lines[i]
        local rendered = {heading = line.heading, bullet = line.bullet, note = line.note}
        if line.cols then
            local cols = {}
            rendered.cols, rendered.own = cols, false
            for c = 1, #line.cols do
                local text, own = Strategy.render_indexed(line.cols[c], names)
                cols[c] = text
                if own then rendered.own = true end
            end
            cols[1] = muted .. cols[1] .. "|r"
            if line.next then cols[3] = cols[3] .. "  " .. LP.CODE.glow .. "Next|r" end
        else
            local text, own = Strategy.render_indexed(line.text, names)
            rendered.text, rendered.own = text, own
            if line.summary then rendered.text = LP.CODE.ink .. text .. "|r" end
        end
        local fixed = line.heading or line.summary
        if not active or fixed or line_kept(Strategy, spec, line, rendered, ctx_roles, ctx_ab_roles) then
            out[#out + 1] = rendered
            if not fixed then body = body + 1 end
        else
            hidden = hidden + 1
        end
    end
    if not active then return out end
    local kept = {}
    for i = 1, #out do
        local line = out[i]
        local nxt = out[i + 1]
        if not line.heading or (nxt and not nxt.heading) then kept[#kept + 1] = line end
    end
    if body == 0 and hidden > 0 then
        kept[#kept + 1] = {text = muted .. spec.empty .. "|r"}
        kept[#kept + 1] = {text = muted .. "Choose All lines to read the full plan.|r"}
    elseif hidden > 0 then
        kept[#kept + 1] = {text = muted .. hidden .. (hidden == 1 and " line" or " lines") .. " hidden. Filter: " .. spec.label .. ".|r"}
    end
    return kept
end

-- Compact RAM/CPU lines for the sidebar performance readout. Returns (ram_line, cpu_line).
-- Pass update_mem == false to read cached memory without running UpdateAddOnMemoryUsage().
function UI.addon_perf_lines(api, update_mem)
    if type(api) ~= "table" then return nil, nil end
    local ram_line, cpu_line
    if type(api.UpdateAddOnMemoryUsage) == "function" and type(api.GetAddOnMemoryUsage) == "function" then
        if update_mem ~= false then
            pcall(api.UpdateAddOnMemoryUsage)
        end
        local ok, kb = pcall(api.GetAddOnMemoryUsage, "TigerQuartermaster")
        if ok and type(kb) == "number" and kb >= 0 then
            ram_line = kb >= 1024 and string.format("RAM: %.2f MB", kb / 1024) or string.format("RAM: %.0f KB", kb)
        end
    end
    local prof = api.C_AddOnProfiler
    local metrics = type(api.Enum) == "table" and api.Enum.AddOnProfilerMetric or nil
    if type(prof) == "table" and type(prof.GetAddOnMetric) == "function" and type(metrics) == "table" then
        local m = metrics.RecentAverageTime or metrics.SessionAverageTime
        if m ~= nil then
            local ok_a, ms = pcall(prof.GetAddOnMetric, "TigerQuartermaster", m)
            if ok_a and type(ms) == "number" and ms >= 0 then
                local fps = type(api.GetFramerate) == "function" and select(2, pcall(api.GetFramerate)) or nil
                local frame_ms = (type(fps) == "number" and fps > 0) and (1000 / fps) or 16.67
                local pct = (ms / frame_ms) * 100
                cpu_line = pct < 0.1 and "CPU: <0.1%" or string.format("CPU: %.1f%%", pct)
            end
        end
    elseif type(api.GetCVar) == "function" and select(2, pcall(api.GetCVar, "scriptProfile")) == "1"
        and type(api.UpdateAddOnCPUUsage) == "function" and type(api.GetAddOnCPUUsage) == "function"
    then
        pcall(api.UpdateAddOnCPUUsage)
        local ok_c, ms = pcall(api.GetAddOnCPUUsage, "TigerQuartermaster")
        if ok_c and type(ms) == "number" and ms >= 0 then
            cpu_line = string.format("CPU: %.1f ms", ms)
        end
    end
    return ram_line, cpu_line
end

function UI.create_strategy(api, prefs, source, send)
    local Strategy = ns.Strategy
    local frame = Client.create_frame(api, "Frame", nil, api.UIParent)
    if not frame then return nil end
    local view = {frame = frame, scroll = 0, locked = true, filter = "all"}
    local function active_prefs()
        return (source and source.hud_prefs and source.hud_prefs()) or prefs()
    end
    local saved = prefs().strategy_frame
    if type(saved) ~= "table" then saved = {} end
    local function save()
        if source.demo() then return end
        local point, _, _, x, y = Client.method(frame, "GetPoint")
        prefs().strategy_frame = {point = point or "LEFT", x = Client.snap_pixel(frame, x or 24), y = Client.snap_pixel(frame, y or 60),
            w = Client.method(frame, "GetWidth") or 320, h = Client.method(frame, "GetHeight") or 340,
            scale = Client.method(frame, "GetScale") or 1, locked = view.locked,
            look = 4, filter = view.filter, bg = view.bg, font_px = view.font_px, font_face = view.font_face}
    end
    view.save_position = save
    view.locked = saved.locked ~= false
    -- An old save has mine = true and text_size. Both are read once; the next save drops them.
    view.filter = UI.STRATEGY_FILTER_BY_KEY[saved.filter] and saved.filter or (saved.mine == true and "mine" or "all")
    local old_v2 = saved.look ~= 2 and saved.look ~= 3 and saved.look ~= 4
    local old_v3 = saved.look ~= 3 and saved.look ~= 4
    local old_bg = saved.bg == nil
        or (old_v2 and (saved.bg == 0 or saved.bg == 55 or saved.bg == 45))
        or (old_v3 and saved.look == 2 and saved.bg == 45)
    local old_scale = saved.scale == nil or (old_v2 and math.abs(saved.scale - 1.3) < 0.01)
    if saved.look ~= 4 then
        local ui = prefs()
        if type(ui.window_bg) ~= "table" then ui.window_bg = {} end
        local migrated_bg = old_bg and UI.HUD_BG_DEFAULT or UI.clamp_bg(saved.bg)
        ui.window_bg.strategy = migrated_bg ~= UI.HUD_BG_DEFAULT and migrated_bg or nil
        saved.bg = migrated_bg
        saved.look = 4
    end
    view.bg = UI.effective_hud_bg(active_prefs(), "strategy")
    view.font_px = not (old_v2 and saved.font_px == 13) and UI.clamp_font(saved.font_px) or ({11, 13, 16})[saved.text_size] or UI.STRATEGY_FONT_DEFAULT
    view.font_face = type(saved.font_face) == "string" and saved.font_face ~= "" and saved.font_face or nil
    Client.method(frame, "SetSize", saved.w or 320, saved.h or 340)
    Client.method(frame, "SetPoint", saved.point or "LEFT", api.UIParent, saved.point or "LEFT", saved.x or 24, saved.y or 60)
    UI.kit.register(api, frame, "reader", true)
    Client.round_layout(api, frame, false)
    Client.method(frame, "SetClampedToScreen", true)
    Client.method(frame, "SetMovable", true)
    Client.method(frame, "SetResizable", not view.locked)
    -- The game version has one of the two ways to set the bounds. The other call does nothing.
    Client.method(frame, "SetResizeBounds", 240, 160, 520, 640)
    Client.method(frame, "SetMinResize", 240, 160)
    Client.method(frame, "SetMaxResize", 520, 640)
    local initial_scale = old_scale and 1 or saved.scale
    Client.method(frame, "SetScale", initial_scale)
    Client.method(frame, "RegisterForDrag", "LeftButton")
    Client.method(frame, "SetScript", "OnDragStart", function(self) if not view.locked then Client.method(self, "StartMoving") end end)
    Client.method(frame, "SetScript", "OnDragStop", function(self) Client.method(self, "StopMovingOrSizing"); save() end)
    local bg = Client.safe_color_texture(frame, "BACKGROUND", Client.channels(C.panel, UI.hud_bg_alpha(view.bg)))
    Client.method(bg, "SetAllPoints", frame)
    local frame_border = add_border(frame, Client.channels(C.stroke, 0.9, 1))
    local frame_bevel = make_line(frame, "top", 1, C.bevel, "ARTWORK", T.alpha.bevel)
    local header_line = UI.make_cut(frame, C.track)
    Client.method(header_line, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 6, -30)
    Client.method(header_line, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -6, -30)
    frame.qmSurface = {bg = bg, border = frame_border, bevel = frame_bevel, rule = header_line}
    local crest = Client.safe_icon_texture(frame, "ARTWORK")
    Client.method(crest, "SetTexture", "Interface\\AddOns\\TigerQuartermaster\\Media\\crest")
    Client.method(crest, "SetSize", 16, 16)
    Client.method(crest, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 6, -7)
    local title = make_font(api, frame, "GameFontNormal", "LEFT")
    Client.method(title, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 10, -8)
    Client.method(title, "SetWordWrap", false)
    -- One font face for the header, the summary and every line. The header is two points larger.
    local function face() return UI.effective_hud_font(api, active_prefs(), view.font_face) end
    local function outline() return UI.hud_outline_active(active_prefs(), view.bg) end
    local function style_title() Client.apply_strategy_font(api, title, "GameFontNormalLarge", outline(), T.type.title, face()) end
    style_title()
    -- Controls on the right of the header. They show on mouse-over (and stay visible while menus are open or unlocked).
    local close = make_close_button(api, frame, 20, function() Client.method(frame, "Hide") end,
        {"Hide", "Type /qm strategy to show the window again."})
    view.close = close
    local gear = make_button(api, frame, 20, 20, "", nil, function()
        if source.open_window_settings then source.open_window_settings("strategy") end
    end)
    style_choice_button(gear, "action", false)
    local gear_icon = make_icon(gear.button, "gear")
    gear.icon = gear_icon
    view.gear = gear
    local lock_btn = make_button(api, frame, 20, 20, "", nil, function()
        view:set_locked(not view.locked)
    end)
    style_choice_button(lock_btn, "action", false)
    local lock_icon = make_icon(lock_btn.button, "lock")
    lock_btn.icon = lock_icon
    view.lock_btn = lock_btn
    local edit = make_button(api, frame, 36, 20, "Edit", nil, function()
        if view.selected and source.open_editor then source.open_editor(view.selected) end
    end)
    local chip = make_button(api, frame, 82, 20, "", nil, function(anchor)
        local menu = source.menu and source.menu()
        if not menu then return end
        local rows = {}
        for _, spec in ipairs(UI.STRATEGY_FILTERS) do
            rows[#rows + 1] = {text = spec.label, active = view.filter == spec.key, action = function() view:set_filter(spec.key) end}
        end
        menu:toggle(anchor, rows, 120)
    end)
    Client.method(chip.label, "ClearAllPoints")
    Client.method(chip.label, "SetPoint", "LEFT", chip.button, "LEFT", 7, 0)
    Client.method(chip.label, "SetWidth", 58)
    Client.method(chip.label, "SetJustifyH", "LEFT")
    Client.method(chip.label, "SetWordWrap", false)
    local chip_caret = make_caret(chip.button, 8)
    if chip_caret then Client.method(chip_caret, "SetPoint", "RIGHT", chip.button, "RIGHT", -6, 0) end
    local done = make_button(api, frame, 48, 20, "Done", nil, function()
        if source.lock_all then source.lock_all(true) else view:set_locked(true) end
    end)
    UI.set_primary(done)
    for _, control in ipairs({close, gear, lock_btn, edit, chip, done}) do Client.method(control.button, "Hide") end
    local move_hint = make_font(api, frame, "GameFontHighlightSmall", "LEFT")
    Client.method(move_hint, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 10, -34)
    Client.method(move_hint, "SetText", "Drag to move. Drag the corner to resize.")
    Client.safe_text_color(move_hint, unpack(C.mut))
    Client.method(move_hint, "Hide")
    -- The resize grip in the bottom right corner: addon resize.tga icon. Shows only while unlocked.
    local grip = Client.create_frame(api, "Button", nil, frame)
    Client.method(grip, "SetSize", 16, 16)
    Client.method(grip, "SetPoint", "BOTTOMRIGHT", frame, "BOTTOMRIGHT", -1, 1)
    local grip_icon = make_icon(grip, "resize", 16)
    Client.method(grip, "SetScript", "OnEnter", function()
        if grip_icon then Client.method(grip_icon, "SetVertexColor", unpack(C.ink)) end
    end)
    Client.method(grip, "SetScript", "OnLeave", function()
        if grip_icon then Client.method(grip_icon, "SetVertexColor", unpack(C.mut)) end
    end)
    Client.method(grip, "EnableMouse", true)
    Client.method(grip, "Hide")
    view.grip = grip
    view.grip_icon = grip_icon
    -- The text wraps again while the corner is dragged. The size is saved when the mouse is released.
    Client.method(grip, "SetScript", "OnMouseDown", function()
        if view.locked then return end
        view.sizing = true
        Client.method(frame, "StartSizing", "BOTTOMRIGHT")
    end)
    Client.method(grip, "SetScript", "OnMouseUp", function()
        if not view.sizing then return end
        view.sizing = false
        Client.method(frame, "StopMovingOrSizing"); save(); view:render()
    end)
    Client.method(frame, "SetScript", "OnSizeChanged", function() if view.sizing then view:render() end end)
    local control_wait = 0
    Client.method(frame, "SetScript", "OnUpdate", function(_, elapsed)
        control_wait = control_wait + (elapsed or 0)
        if control_wait >= 0.15 then control_wait = 0; view:update_controls() end
    end)
    for _, spec in ipairs({{edit.button, "Edit the strategy", "Opens the editor in the hub. Only the raid lead and assistants can edit."},
        {chip.button, "Lines to show", "Choose the lines that this window shows. The full plan stays in the hub."},
        {done.button, "Lock all Quartermaster windows"}}) do
        Client.method(spec[1], "SetScript", "OnEnter", function(owner) Client.strategy_tooltip(api, owner, spec[2], spec[3]) end)
        Client.method(spec[1], "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    end
    Client.method(gear.button, "SetScript", "OnEnter", function(owner)
        if gear_icon then Client.method(gear_icon, "SetVertexColor", unpack(C.ink)) end
        Client.strategy_tooltip(api, owner, "Window settings", "Open opacity, font, and layout settings.")
    end)
    Client.method(gear.button, "SetScript", "OnLeave", function()
        if gear_icon then Client.method(gear_icon, "SetVertexColor", unpack(C.mut)) end
        Client.hide_item_tooltip(api)
    end)
    local lock_hovered = false
    local function paint_lock()
        local color = not view.locked and C.brandHover or lock_hovered and C.ink or C.mut
        Client.method(lock_icon, "SetVertexColor", Client.channels(color, 1))
    end
    Client.method(lock_btn.button, "SetScript", "OnEnter", function(owner)
        lock_hovered = true
        paint_lock()
        if view.locked then
            Client.strategy_tooltip(api, owner, "Unlock window", "Click to drag this window anywhere.")
        else
            Client.strategy_tooltip(api, owner, "Lock window", "Click to lock this window in place.")
        end
    end)
    Client.method(lock_btn.button, "SetScript", "OnLeave", function()
        lock_hovered = false
        paint_lock()
        Client.hide_item_tooltip(api)
    end)
    local scroll_frame = Client.create_frame(api, "ScrollFrame", nil, frame)
    Client.method(scroll_frame, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 6, -32)
    Client.method(scroll_frame, "SetSize", 300, 300)
    local content_frame = Client.create_frame(api, "Frame", nil, scroll_frame)
    Client.method(content_frame, "SetSize", 300, 300)
    Client.method(scroll_frame, "SetScrollChild", content_frame)
    local rows = strategy_rows(content_frame)
    local scrollbar = make_scrollbar(api, frame, 32, 280)
    -- The grip is above the text and the scroll bar.
    Client.method(grip, "SetFrameLevel", (Client.method(frame, "GetFrameLevel") or 1) + 4)
    local function scroll_to(offset)
        local height, used, top = view.viewport_h, view.content_h, view.content_top
        if not height then return end
        view.scroll = math.min(math.max(0, offset), math.max(0, used - height))
        strategy_show_full_rows(rows, view.scroll / view.text_scale, height / view.text_scale)
        Client.method(scroll_frame, "SetVerticalScroll", view.scroll)
        update_scrollbar(scrollbar, view.scroll, height, used, top, math.max(20, height - 2))
    end
    local function wheel(_, delta)
        scroll_to(view.scroll + (delta > 0 and -30 or 30))
    end
    Client.method(frame, "EnableMouseWheel", true)
    Client.method(frame, "SetScript", "OnMouseWheel", wheel)
    Client.method(scroll_frame, "EnableMouseWheel", true)
    Client.method(scroll_frame, "SetScript", "OnMouseWheel", wheel)
    -- Move mode (not locked): every frame of the addon can be moved. The window shows Done and a hint.
    function view:set_locked(value)
        self.locked = value
        Client.method(frame, "SetResizable", not value)
        if value and self.sizing then
            self.sizing = false
            Client.method(frame, "StopMovingOrSizing")
        end
        Client.method(frame, "EnableMouse", true)
        Client.method(crest, value and "Hide" or "Show")
        Client.method(move_hint, value and "Hide" or "Show")
        Client.method(title, "ClearAllPoints")
        Client.method(title, "SetPoint", "TOPLEFT", frame, "TOPLEFT", value and 10 or 26, -7)
        self:update_controls()
        self:apply_look()
        save()
        self:render()
    end
    -- Background-only opacity; unlocked frames keep the 0.65 dark stone floor and brand perimeter border.
    function view:apply_look()
        self.bg = UI.effective_hud_bg(active_prefs(), "strategy")
        UI.set_surface_alpha(frame, self.bg, not self.locked)
    end
    function view:apply_hud_style(persist)
        self:apply_look()
        if persist and not source.demo() then
            local sf = prefs().strategy_frame
            if type(sf) == "table" then sf.bg = self.bg end
        end
        self:render()
    end
    -- Idle state shows boss name and lines only. Lock, gear, close and edit appear on hover; grip shows only when unlocked.
    -- When shown, the lock keeps its exact corner anchor.
    function view:update_controls()
        local menu = source.menu and source.menu()
        local menu_open = menu and menu.frame and Client.method(menu.frame, "IsShown") == true
        local over = Client.method(frame, "IsMouseOver") == true or menu_open
        local moving = not self.locked
        local on_lock = moving or over
        local has_edit_slot = not moving and self.selected ~= nil
            and source.can_edit ~= nil and source.can_edit() == true
        local can_edit = over and has_edit_slot
        local on_close = not moving and over
        local on_gear = moving or over
        local on_chip = not moving and (over or self.filter ~= "all")
        local on_grip = moving
        local width = Client.method(frame, "GetWidth") or 320
        local plain_title = (Client.method(title, "GetText") or ""):gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "")
        local st = self._ctrl_state
        if st and st.w == width and st.moving == moving and st.l == on_lock and st.c == on_close
            and st.g == on_gear and st.he == has_edit_slot and st.e == can_edit and st.ch == on_chip
            and st.gr == on_grip and st.t == plain_title
        then
            return
        end
        if not st or st.moving ~= moving then
            Client.method(lock_icon, "SetTexture", "Interface\\AddOns\\TigerQuartermaster\\Media\\" .. (moving and "unlock" or "lock"))
            paint_lock()
        end
        if not st or st.gr ~= on_grip then
            if on_grip then
                local was = Client.method(grip, "IsShown") == true
                Client.method(grip, "Show")
                if not moving and not was then
                    Client.play_fade_in(api, grip, 0.08)
                else
                    Client.method(grip, "SetAlpha", 1)
                end
            else
                Client.method(grip, "Hide")
            end
        end
        if not st then st = {}; self._ctrl_state = st end
        st.w, st.moving, st.l, st.c, st.g, st.he, st.e, st.ch, st.gr, st.t =
            width, moving, on_lock, on_close, on_gear, has_edit_slot, can_edit, on_chip, on_grip, plain_title
        local function place_right(control, rx, on)
            if on then
                local was = Client.method(control.button, "IsShown") == true
                Client.method(control.button, "Show")
                Client.method(control.button, "ClearAllPoints")
                Client.method(control.button, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", rx, -4)
                if not moving and not was then
                    Client.play_fade_in(api, control.button, 0.08)
                else
                    Client.method(control.button, "SetAlpha", 1)
                end
            else
                Client.method(control.button, "Hide")
            end
        end
        -- Uniform top-right header order: Lock in corner (-4), Close (-28), Gear (-52), Edit/Done (-76).
        -- Fixed slots ensure clicking Lock or hovering never shifts neighboring buttons.
        place_right(lock_btn, -4, on_lock)
        place_right(close, -28, on_close)
        place_right(gear, -52, on_gear)
        place_right(done, -76, moving)
        place_right(edit, -76, can_edit)
        -- Reserve full right-hand hover chrome width and the locked filter chip slot so title and filter chip stay completely stationary on hover.
        local title_x = moving and 26 or 10
        local right_reserved = moving and 128 or (has_edit_slot and 116 or 76)
        local avail = math.max(24, width - title_x - right_reserved)
        local measured_title = Client.method(title, "GetUnboundedStringWidth") or Client.method(title, "GetStringWidth")
        if not measured_title or measured_title <= 0 then measured_title = #plain_title * 8 end
        local raw_title_w = math.max(24, math.ceil(measured_title) + 2)
        local reserve_chip = not moving
        local title_w, chip_w, chip_gap
        if reserve_chip then
            chip_gap = avail >= 132 and 10 or 6
            local budget = math.max(36, avail - chip_gap)
            local min_chip_w = math.min(64, math.floor(budget * 0.58))
            local max_title_w = math.max(24, budget - 82)
            if raw_title_w <= max_title_w then
                title_w = raw_title_w
                chip_w = 82
            else
                local target_title_w = math.min(raw_title_w, math.max(max_title_w, math.min(40, budget - min_chip_w)))
                title_w = math.max(24, math.min(target_title_w, budget - min_chip_w))
                chip_w = math.max(min_chip_w, math.min(82, budget - title_w))
            end
        else
            title_w = math.min(raw_title_w, avail)
        end
        Client.method(title, "SetWidth", title_w)
        if on_chip then
            local was = Client.method(chip.button, "IsShown") == true
            Client.method(chip.button, "SetWidth", chip_w)
            Client.method(chip.label, "SetWidth", math.max(16, chip_w - 24))
            Client.method(chip.button, "Show")
            Client.method(chip.button, "ClearAllPoints")
            Client.method(chip.button, "SetPoint", "TOPLEFT", frame, "TOPLEFT", title_x + title_w + chip_gap, -4)
            if not moving and not was then
                Client.play_fade_in(api, chip.button, 0.08)
            else
                Client.method(chip.button, "SetAlpha", 1)
            end
        else
            Client.method(chip.button, "Hide")
        end
        self.controls_width = right_reserved
    end
    function view:set_filter(key)
        if not UI.STRATEGY_FILTER_BY_KEY[key] then return end
        self.filter = key
        self.scroll = 0
        save()
        self:update_controls()
        self:render()
    end
    -- The Overview cards open the window with the filter of their view.
    function view:show_filter(key)
        if not self.selected and source.current then self.selected, self.waiting = source.current(), nil end
        self:set_filter(key)
        Client.method(frame, "Show")
    end
    function view:set_bg(value)
        local ui = active_prefs()
        if type(ui.window_bg) ~= "table" then ui.window_bg = {} end
        if value == nil then
            ui.window_bg.strategy = nil
        else
            ui.window_bg.strategy = UI.clamp_bg(value)
        end
        self.bg = UI.effective_hud_bg(ui, "strategy")
        self:apply_look()
        save()
        self:render()
        if source.style_changed then source.style_changed() end
    end
    function view:set_font_px(value)
        self.font_px = UI.clamp_font(value) or self.font_px
        save()
        self:render()
        if source.style_changed then source.style_changed() end
    end
    function view:set_font_face(path)
        self.font_face = type(path) == "string" and path ~= "" and path or nil
        save()
        self:render()
        if source.style_changed then source.style_changed() end
    end
    function view:set_scale(value)
        local n = tonumber(value)
        if not n or n ~= n then return end
        local scale = math.max(0.8, math.min(1.6, math.floor(n * 20 + 0.5) / 20))
        Client.method(frame, "SetScale", scale)
        UI.refresh_borders()
        save()
    end
    function view:scale_by(delta)
        local current = Client.method(frame, "GetScale") or initial_scale
        self:set_scale(current + delta)
    end
    function view:reset_position(reset_look)
        Client.method(frame, "ClearAllPoints")
        Client.method(frame, "SetPoint", "LEFT", api.UIParent, "LEFT", 24, 60)
        Client.method(frame, "SetSize", 320, 340)
        if reset_look then
            Client.method(frame, "SetScale", 1)
            UI.refresh_borders()
            local ui = active_prefs()
            if type(ui.window_bg) == "table" then ui.window_bg.strategy = nil end
            self.font_face = nil
            self:apply_look()
        end
        save()
        self:render()
    end
    function view:open(item)
        self.selected = item
        self.waiting = nil
        self.scroll = 0
        self:render()
        Client.method(frame, "Show")
    end
    function view:receive(pick)
        self.waiting = pick
        self.night, self.boss_index, self.boss_scroll = pick.night, 1, 0
        for i, candidate in ipairs(source.list(pick.night)) do
            if candidate.boss_key == pick.boss_key then self.boss_index = i; break end
        end
        local item = source.find(pick.night, pick.boss_key)
        if Strategy.pick_available(pick, item) then self.selected, self.waiting = item, nil else self.selected = nil end
        self:render()
        if self.render_panel then self:render_panel() end
        local shown = Client.method(frame, "IsShown") == true
        if not shown and source.auto_open() then
            Client.method(frame, "Show")
            shown = true
        end
        if not shown then
            if item and not self.waiting then
                Client.message(api, "Strategy for " .. item.boss .. " is ready. Type /qm strategy.")
            else
                Client.message(api, "This strategy is not on your PC yet. It shows after the Tiger app updates and you type /reload.")
            end
        end
    end
    local function night_label(key)
        for _, night in ipairs(source.nights() or {}) do
            if night.key == key then return night.label end
        end
        return key == "wednesday" and "Wednesday" or key == "sunday" and "Sunday" or ""
    end
    function view:render()
        local item, lines = self.selected
        if self.waiting then
            lines = {{text = "This strategy is not on your PC yet. It shows after the Tiger app updates and you type /reload."}}
        elseif not item then
            lines = {{text = #source.list() == 0 and "No strategy yet.\nA raid lead can add one in\n#raid-strategies."
                or (source.in_raid() and "No boss is selected. A raid lead picks the boss."
                or "Open Strategy in the hub to read a boss.")}}
        else
            lines = strategy_lines(item, source.player())
        end
        local width = Client.method(frame, "GetWidth") or 320
        local height = Client.method(frame, "GetHeight") or 340
        local top = self.locked and 34 or 50
        style_title()
        Client.method(title, "SetText", not self.locked and "Strategy window"
            or item and (LP.CODE.ink .. item.boss .. "|r") or "Strategy")
        self:update_controls()
        Client.method(move_hint, "SetWidth", math.max(40, width - 20))
        Client.method(chip.label, "SetText", UI.STRATEGY_FILTER_BY_KEY[self.filter].label)
        style_choice_button(chip, "tab", self.filter ~= "all")
        local spec = UI.STRATEGY_FILTER_BY_KEY[self.filter]
        local roles
        if item and spec and (spec.role or spec.key == "mine") then
            roles = {roles = source.roles and source.roles() or {}, ability_roles = source.ability_roles and source.ability_roles() or {}}
        end
        local muted_code = UI.strategy_bg_alpha(self.bg) >= 0.95 and STRATEGY_MUTED or LP.CODE.ink
        local formatted = strategy_render(lines, source.player(), source.roster(), self.filter, item, roles, muted_code)
        local viewport_h = math.max(20, height - top - 6)
        local inner_w = math.max(40, width - 16)
        Client.method(scroll_frame, "ClearAllPoints")
        Client.method(scroll_frame, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 6, -top)
        Client.method(scroll_frame, "SetSize", inner_w, viewport_h)
        self.text_scale = self.font_px / T.type.reader.size
        local text_width = inner_w / self.text_scale
        Client.method(content_frame, "SetScale", self.text_scale)
        Client.method(content_frame, "SetWidth", text_width)
        local used = strategy_layout(api, rows, content_frame, formatted, text_width, outline(), face()) * self.text_scale
        Client.method(content_frame, "SetHeight", math.max(viewport_h, used) / self.text_scale)
        self.viewport_h, self.content_h, self.content_top = viewport_h, used, top
        scroll_to(self.scroll)
    end
    function view:toggle()
        if Client.method(frame, "IsShown") then Client.method(frame, "Hide") else self:render(); Client.method(frame, "Show") end
    end
    -- Help while a lead types: a list under the cursor for { markers, @ players and / line types.
    -- It never changes the text unless the lead accepts an item.
    function view:build_suggest(editor, scroll, box)
        local ROWS = Strategy.SUGGEST_MAX
        local popup = Client.create_frame(api, "Frame", nil, editor)
        if not popup then return end
        Client.method(popup, "SetFrameStrata", "FULLSCREEN_DIALOG")
        Client.method(popup, "EnableMouse", true)
        local pbg = Client.safe_color_texture(popup, "BACKGROUND", Client.channels(C.dark, 0.99))
        Client.method(pbg, "SetAllPoints", popup)
        add_border(popup, Client.channels(C.brand, 0.9, 1))
        local sug = {open = false, index = 1}
        local applying, pending_enter, hold_cursor, cursor = false, false, nil, {x = 8, y = 0, h = 14}
        local rows = {}
        local function close()
            sug.open, sug.data, sug.index = false, nil, 1
            Client.method(popup, "Hide")
        end
        local function paint()
            for i, row in ipairs(rows) do
                local item = sug.data and sug.data.items[i]
                if item then
                    local width = sug.data.kind == "line" and 340 or 200
                    Client.method(row.button, "SetSize", width - 4, 18)
                    Client.method(row.label, "SetWidth", width - 34)
                    Client.method(row.label, "SetText", item.hint and (item.label .. "   " .. STRATEGY_MUTED .. item.hint:gsub("|", "||") .. "|r") or item.label)
                    if item.marker then
                        Client.method(row.icon, "SetTexture", "Interface\\TargetingFrame\\UI-RaidTargetingIcon_" .. item.marker)
                        Client.method(row.icon, "Show")
                    else
                        Client.method(row.icon, "Hide")
                    end
                    style_choice_button(row, "row", i == sug.index)
                    Client.method(row.button, "Show")
                else
                    Client.method(row.button, "Hide")
                end
            end
        end
        local function place()
            local n = #sug.data.items
            local width = sug.data.kind == "line" and 340 or 200
            local height = n * 18 + 4
            Client.method(popup, "SetSize", width, height)
            local voff = Client.method(scroll, "GetVerticalScroll") or 0
            local x = math.max(0, math.min(cursor.x or 8, 540 - width))
            local y = (cursor.y or 0) + voff - (cursor.h or 14) - 2
            if -y + height > view.edit_h then y = (cursor.y or 0) + voff + height + 2 end
            Client.method(popup, "ClearAllPoints")
            Client.method(popup, "SetPoint", "TOPLEFT", scroll, "TOPLEFT", x, math.min(0, y))
        end
        local function names()
            local list = {}
            for _, member in ipairs(source.roster and source.roster() or {}) do list[#list + 1] = member.name end
            return list
        end
        local function refresh()
            local text = Client.method(box, "GetText") or ""
            local chars = Client.method(box, "GetCursorPosition")
            if type(chars) ~= "number" then close() return end
            local before = text:sub(1, Strategy.char_bytes(text, chars))
            local found = Strategy.suggest(before, names(), text)
            if not found or #found.items == 0 then close() return end
            sug.open, sug.data, sug.index = true, found, 1
            place()
            paint()
            Client.method(popup, "Show")
        end
        local function accept(index)
            local data = sug.data
            local item = data and data.items[index or sug.index]
            if not item then close() return end
            local text = Client.method(box, "GetText") or ""
            local chars = Client.method(box, "GetCursorPosition")
            if type(chars) ~= "number" then close() return end
            local new_text, new_cursor = Strategy.apply_suggestion(text, chars, data, item)
            close()
            -- The order of the parts shows in the hint line, so nothing is typed over by hand.
            if view.editor_hint then
                Client.method(view.editor_hint, "SetText", item.fields and (item.label .. ": " .. item.fields) or UI.STRATEGY_EDIT_HINT)
            end
            applying = true
            Client.method(box, "SetText", new_text)
            Client.method(box, "SetCursorPosition", new_cursor)
            applying = false
        end
        for i = 1, ROWS do
            local row = make_menu_option(api, popup, 196, 18, 2, 2 + (i - 1) * 18, "", "GameFontHighlightSmall", function()
                accept(i)
                Client.method(box, "SetFocus")
            end)
            Client.method(row.label, "ClearAllPoints")
            Client.method(row.label, "SetPoint", "LEFT", row.button, "LEFT", 24, 0)
            Client.method(row.label, "SetJustifyH", "LEFT")
            Client.method(row.label, "SetWordWrap", false)
            row.icon = Client.safe_icon_texture(row.button, "OVERLAY")
            Client.method(row.icon, "SetSize", 14, 14)
            Client.method(row.icon, "SetPoint", "LEFT", row.button, "LEFT", 5, 0)
            rows[i] = row
        end
        Client.method(popup, "Hide")
        self.close_suggest = close
        self.suggest_state = sug
        self.suggest_accept = accept
        -- A change of the text that comes from a button of the tool bar, never from typing.
        self.apply_text = function(new_text, new_cursor)
            close()
            applying = true
            Client.method(box, "SetText", new_text)
            Client.method(box, "SetCursorPosition", new_cursor)
            applying = false
        end
        local function move(delta)
            local n = sug.data and #sug.data.items or 0
            if n == 0 then return end
            sug.index = (sug.index - 1 + delta) % n + 1
            paint()
        end
        Client.method(box, "SetScript", "OnTextChanged", function(self_box, user_input)
            if applying or user_input == false then return end
            if pending_enter then
                -- The game put a new line in the text for Enter. Take it out, then accept.
                pending_enter = false
                local text = Client.method(self_box, "GetText") or ""
                local chars = Client.method(self_box, "GetCursorPosition")
                if type(chars) == "number" and chars > 0 then
                    local stop = Strategy.char_bytes(text, chars)
                    if text:sub(stop, stop) == "\n" then
                        applying = true
                        Client.method(self_box, "SetText", text:sub(1, stop - 1) .. text:sub(stop + 1))
                        Client.method(self_box, "SetCursorPosition", chars - 1)
                        applying = false
                    end
                end
                accept(sug.index)
                return
            end
            refresh()
        end)
        Client.method(box, "SetScript", "OnCursorChanged", function(self_box, x, y, _, h)
            cursor.x, cursor.y, cursor.h = tonumber(x) or 8, tonumber(y) or 0, tonumber(h) or 14
            -- The line of the cursor stays 8 px (the text inset) from the top and bottom edge of the box.
            local top = -(tonumber(y) or 0)
            local view_top = Client.method(scroll, "GetVerticalScroll") or 0
            if top - 8 < view_top then Client.method(scroll, "SetVerticalScroll", math.max(0, top - 8))
            elseif top + (tonumber(h) or 14) + 8 > view_top + view.edit_h then
                Client.method(scroll, "SetVerticalScroll", top + (tonumber(h) or 14) + 8 - view.edit_h)
            end
            if applying then return end
            if hold_cursor then
                -- Up and Down moved the list. Put the text cursor back where it was.
                local back = hold_cursor
                hold_cursor = nil
                applying = true
                Client.method(self_box, "SetCursorPosition", back)
                applying = false
                return
            end
            if sug.open then refresh() end
        end)
        Client.method(box, "SetScript", "OnKeyDown", function(self_box, key)
            if not sug.open then return end
            if key == "DOWN" or key == "UP" then
                hold_cursor = Client.method(self_box, "GetCursorPosition")
                move(key == "DOWN" and 1 or -1)
            elseif key == "ENTER" or key == "NUMPADENTER" then
                pending_enter = true
            end
        end)
        Client.method(box, "SetScript", "OnKeyUp", function() pending_enter, hold_cursor = false, nil end)
        Client.method(box, "SetScript", "OnTabPressed", function()
            if sug.open then accept(sug.index) end
        end)
        Client.method(box, "SetScript", "OnEscapePressed", function(self_box)
            if sug.open then close() else Client.method(self_box, "ClearFocus") end
        end)
    end
    -- One row of buttons above the text box. Each one edits the line of the cursor and keeps the cursor on it.
    -- The "/" suggestions stay for typing.
    function view:build_toolbar(editor, box)
        local function apply(change, ...)
            local text = Client.method(box, "GetText") or ""
            local cursor = Client.method(box, "GetCursorPosition")
            if type(cursor) ~= "number" then cursor = #text end
            local new_text, new_cursor, kind = change(text, cursor, ...)
            if new_text == text and new_cursor == cursor then return end
            if self.apply_text then
                self.apply_text(new_text, new_cursor)
            else
                Client.method(box, "SetText", new_text)
                Client.method(box, "SetCursorPosition", new_cursor)
            end
            if self.editor_hint then
                Client.method(self.editor_hint, "SetText", kind and kind.fields and (kind.label .. ": " .. kind.fields) or UI.STRATEGY_EDIT_HINT)
            end
            Client.method(box, "SetFocus")
        end
        local x = 0
        local function tool(label, w, on_click, at_right)
            local b = make_button(api, editor, w, UI.PAGE.ACTION_H, label, nil, on_click)
            Client.method(b.button, "SetPoint", "TOPLEFT", editor, "TOPLEFT", at_right or x, -UI.PAGE.HEAD_UP)
            if not at_right then x = x + w + 6 end
            return b
        end
        self.toolbar = {}
        local function insert(key) return function() apply(Strategy.insert_line, key) end end
        self.toolbar.phase = tool("+ Phase", 64, insert("phase"))
        self.toolbar.line = tool("+ Line", 56, insert("line"))
        self.toolbar.cd = tool("+ Cooldown", 84, insert("cd"))
        self.toolbar.check = tool("+ Check", 68, function()
            local menu = source.menu and source.menu()
            if not menu then return end
            local rows = {}
            for _, spec in ipairs(UI.STRATEGY_CHECK_TYPES) do
                rows[#rows + 1] = {text = spec.label, action = function() apply(Strategy.insert_line, spec.key) end}
            end
            menu:toggle(self.toolbar.check.button, rows, 120)
        end)
        local caret = make_caret(self.toolbar.check.button, 8)
        if caret then Client.method(caret, "SetPoint", "RIGHT", self.toolbar.check.button, "RIGHT", -5, 0) end
        local right = UI.PAGE.W - (62 + 76 + 80 + 12)
        self.toolbar.up = tool("Move up", 62, function() apply(Strategy.move_line, -1) end, right)
        self.toolbar.down = tool("Move down", 76, function() apply(Strategy.move_line, 1) end, right + 68)
        self.toolbar.delete = tool("Delete line", 80, function() apply(Strategy.delete_line) end, right + 150)
    end
    function view:attach(parent)
        local panel = Client.create_frame(api, "Frame", nil, parent)
        Client.method(panel, "SetPoint", "TOPLEFT", parent, "TOPLEFT", UI.PAGE.X, -UI.PAGE.TOP)
        Client.method(panel, "SetPoint", "BOTTOMRIGHT", parent, "BOTTOMRIGHT", -16, UI.PAGE.BOTTOM)
        Client.method(panel, "SetFrameLevel", (Client.method(parent, "GetFrameLevel") or 1) + 2)
        self.panel = panel
        self.night = nil
        self.boss_index = 1
        function self:tab_specs(live)
            local nights = Strategy.ordered_nights(source.nights(), source.my_nights())
            local has_any = #source.list() > 0
            if not self.night then self.night = source.lead_night() or (nights[1] and nights[1].key) end
            local out = {}
            if has_any then
                for i = 1, math.min(2, #nights) do
                    out[#out + 1] = {key = "night:" .. nights[i].key, label = nights[i].label}
                end
                return out, self.night and ("night:" .. self.night) or (out[1] and out[1].key)
            elseif live then
                return {{key = "plans", label = "Strategy"}}, "plans"
            end
            return out, nil
        end
        function self:select_night(key)
            if type(key) ~= "string" then return end
            local night_key = key:match("^night:(.+)$")
            if night_key then
                self.night, self.boss_index = night_key, 1
                self.boss_scroll, self.detail_scroll = 0, 0
                self:render_panel()
            end
        end
        -- The page card of a page with no data, below the carved header rule.
        local empty = Client.create_frame(api, "Frame", nil, panel)
        Client.method(empty, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -UI.PAGE.HEAD_UP)
        Client.method(empty, "SetSize", UI.PAGE.W, 56)
        make_well(empty)
        local empty_title = make_font(api, empty, "GameFontNormal", "LEFT")
        Client.method(empty_title, "SetPoint", "TOPLEFT", empty, "TOPLEFT", 12, -10)
        Client.method(empty_title, "SetText", "No strategy yet.")
        lp_paint(empty_title, C.title)
        local empty_text = make_font(api, empty, "GameFontHighlightSmall", "LEFT")
        Client.method(empty_text, "SetPoint", "TOPLEFT", empty, "TOPLEFT", 12, -30)
        Client.method(empty_text, "SetText", "A raid lead can add one in #raid-strategies.")
        lp_paint(empty_text, C.muted)
        local updated = make_font(api, panel, "GameFontDisableSmall", "LEFT")
        Client.method(updated, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -UI.PAGE.BOX_END - UI.PAGE.FOOT)
        Client.method(updated, "SetWidth", 210)
        -- The list and the reader end 8 px above the buttons.
        local DETAIL_H = UI.PAGE.BOX_END - UI.PAGE.HEAD_UP
        local function page_extra()
            local h = Client.method(panel, "GetHeight")
            return type(h) == "number" and math.max(0, math.floor(h - UI.PAGE.H + 0.5)) or 0
        end
        -- Boss list: rows of 24 px pitch inside an E1 well. The wheel scrolls more.
        local list_area = Client.create_frame(api, "Frame", nil, panel)
        Client.method(list_area, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, -UI.PAGE.HEAD_UP)
        Client.method(list_area, "SetSize", 180, DETAIL_H)
        make_well(list_area)
        Client.method(list_area, "EnableMouseWheel", true)
        Client.method(list_area, "SetScript", "OnMouseWheel", function(_, delta)
            self.boss_scroll = math.max(0, (self.boss_scroll or 0) + (delta > 0 and -1 or 1)); self:render_panel()
        end)
        local boss_buttons = {}
        local boss_row_count = math.floor((DETAIL_H - 8) / 24)
        for i = 1, boss_row_count do
            local button = make_button(api, list_area, 166, 22, "", nil, function()
                self.boss_index = i + (self.boss_scroll or 0); self.detail_scroll = 0; self:render_panel()
            end)
            Client.method(button.button, "SetPoint", "TOPLEFT", list_area, "TOPLEFT", 4, -(4 + (i - 1) * 24))
            Client.method(button.label, "ClearAllPoints")
            Client.method(button.label, "SetPoint", "LEFT", button.button, "LEFT", 8, UI.label_drop(button.label))
            Client.method(button.label, "SetPoint", "RIGHT", button.button, "RIGHT", -6, UI.label_drop(button.label))
            Client.method(button.label, "SetJustifyH", "LEFT")
            Client.method(button.label, "SetWordWrap", false)
            boss_buttons[i] = button
        end
        local list_bar = make_scrollbar(api, list_area, 4, boss_row_count * 24)
        -- Detail: the same layout as the on-screen window, with the pull check.
        local detail_box = Client.create_frame(api, "Frame", nil, panel)
        Client.method(detail_box, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 188, -UI.PAGE.HEAD_UP)
        Client.method(detail_box, "SetSize", UI.PAGE.W - 188, DETAIL_H)
        make_well(detail_box)
        local detail_title = make_font(api, detail_box, "GameFontNormalLarge", "LEFT")
        Client.method(detail_title, "SetPoint", "TOPLEFT", detail_box, "TOPLEFT", 10, -10)
        Client.method(detail_title, "SetWidth", UI.PAGE.W - 188 - 128)
        Client.method(detail_title, "SetWordWrap", false)
        lp_paint(detail_title, C.title)
        local detail_night = make_font(api, detail_box, "GameFontDisableSmall", "RIGHT")
        Client.method(detail_night, "SetPoint", "TOPRIGHT", detail_box, "TOPRIGHT", -10, -13)
        Client.method(detail_night, "SetWidth", 110)
        local detail_line = make_line(detail_box, "h", 1, C.bevel, "ARTWORK", 0.55)
        if detail_line then
            Client.method(detail_line, "SetPoint", "TOPLEFT", detail_box, "TOPLEFT", 10, -34)
            Client.method(detail_line, "SetPoint", "TOPRIGHT", detail_box, "TOPRIGHT", -10, -34)
        end
        local detail_scroll = Client.create_frame(api, "ScrollFrame", nil, detail_box)
        Client.method(detail_scroll, "SetPoint", "TOPLEFT", detail_box, "TOPLEFT", 4, -40)
        Client.method(detail_scroll, "SetSize", UI.PAGE.W - 188 - 16, DETAIL_H - 46)
        local detail_content = Client.create_frame(api, "Frame", nil, detail_scroll)
        Client.method(detail_content, "SetSize", UI.PAGE.W - 188 - 16, DETAIL_H - 46)
        Client.method(detail_scroll, "SetScrollChild", detail_content)
        local detail_rows = strategy_rows(detail_content)
        local detail_bar = make_scrollbar(api, detail_box, 40, DETAIL_H - 46)
        local function detail_wheel(_, delta)
            self.detail_scroll = math.max(0, (self.detail_scroll or 0) + (delta > 0 and -30 or 30)); self:render_panel()
        end
        Client.method(detail_box, "EnableMouseWheel", true)
        Client.method(detail_box, "SetScript", "OnMouseWheel", detail_wheel)
        Client.method(detail_scroll, "EnableMouseWheel", true)
        Client.method(detail_scroll, "SetScript", "OnMouseWheel", detail_wheel)
        local open = make_button(api, panel, 84, 24, "Show plan", nil, function()
            local item = source.list(self.night)[self.boss_index]
            if item then self:open(item) end
        end)
        local show = make_button(api, panel, 116, 24, "Send to the raid", nil, function()
            local item = source.list(self.night)[self.boss_index]
            if item and send(item) then self:open(item); self:render_panel() end
        end)
        Client.method(show.button, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", -UI.PAGE.HEAD_RIGHT, UI.PAGE.HEAD_ACTION_OFF)
        UI.set_primary(show)

        -- The editor of a lead: the strategy as text, in the format of the Discord Edit button.
        local edit = make_button(api, panel, 52, 24, "Edit", nil, function() self:open_editor() end)
        Client.method(edit.button, "SetPoint", "RIGHT", show.button, "LEFT", -8, 0)
        local editor = Client.create_frame(api, "Frame", nil, panel)
        local editor_box
        local EDIT_TOP = 68
        local EDIT_H, EDIT_PAD = UI.PAGE.BOX_END - EDIT_TOP, 6
        if editor then
            Client.method(editor, "SetPoint", "TOPLEFT", panel, "TOPLEFT", 0, 0)
            Client.method(editor, "SetPoint", "BOTTOMRIGHT", panel, "BOTTOMRIGHT", 0, 0)
            Client.method(editor, "SetFrameLevel", (Client.method(panel, "GetFrameLevel") or 1) + 5)
            Client.method(editor, "EnableMouse", true)
            local editor_bg = Client.safe_color_texture(editor, "BACKGROUND", unpack(C.dark))
            Client.method(editor_bg, "SetAllPoints", editor)
            local editor_cut = UI.make_cut(editor, C.bevel)
            if editor_cut then
                Client.method(editor_cut, "SetPoint", "TOPLEFT", editor, "TOPLEFT", 0, -(UI.PAGE.HEAD_UP - UI.PAGE.TOP))
                Client.method(editor_cut, "SetPoint", "TOPRIGHT", editor, "TOPRIGHT", 0, -(UI.PAGE.HEAD_UP - UI.PAGE.TOP))
            end
            self.editor = editor
            self.editor_title = make_font(api, editor, "GameFontNormal", "LEFT")
            Client.method(self.editor_title, "SetPoint", "LEFT", editor, "TOPLEFT", 4, UI.PAGE.TOP - UI.PAGE.HEAD_MID)
            Client.method(self.editor_title, "SetWidth", 260)
            Client.method(self.editor_title, "SetWordWrap", false)
            -- The format help is in a tooltip, so it does not fill the top of the editor.
            local help = make_button(api, editor, 20, 20, "", nil, nil)
            local help_icon = Client.safe_icon_texture(help.button, "OVERLAY")
            Client.method(help_icon, "SetTexture", "Interface\\AddOns\\TigerQuartermaster\\Media\\info")
            Client.method(help_icon, "SetSize", 14, 14)
            Client.method(help_icon, "SetPoint", "CENTER", help.button, "CENTER", 0, 0)
            Client.method(help.button, "SetPoint", "LEFT", self.editor_title, "RIGHT", 6, 0)
            self.editor_help = help
            Client.method(help.button, "SetScript", "OnEnter", function(owner)
                local tip = api.GameTooltip
                if type(tip) ~= "table" or type(tip.SetOwner) ~= "function" then return end
                pcall(tip.SetOwner, tip, owner, "ANCHOR_RIGHT")
                pcall(tip.ClearLines, tip)
                pcall(tip.AddLine, tip, "Strategy format", Client.channels(C.ink))
                for _, row in ipairs(UI.STRATEGY_FORMAT_HELP) do pcall(tip.AddLine, tip, row, Client.channels(C.ink)) end
                pcall(tip.Show, tip)
            end)
            Client.method(help.button, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
            -- The text area ends EDIT_PAD above the border of its box, so the last line never touches the border.
            local scroll_box = Client.create_frame(api, "Frame", nil, editor)
            Client.method(scroll_box, "SetPoint", "TOPLEFT", editor, "TOPLEFT", 0, -EDIT_TOP)
            Client.method(scroll_box, "SetSize", UI.PAGE.W, EDIT_H)
            local scroll_bg = Client.safe_color_texture(scroll_box, "BACKGROUND", unpack(C.panel))
            Client.method(scroll_bg, "SetAllPoints", scroll_box)
            add_border(scroll_box, unpack(C.controlEdge))
            local scroll = Client.create_frame(api, "ScrollFrame", nil, editor)
            Client.method(scroll, "SetPoint", "TOPLEFT", scroll_box, "TOPLEFT", 0, 0)
            Client.method(scroll, "SetSize", UI.PAGE.W, EDIT_H - EDIT_PAD)
            self.editor_scroll_box, self.editor_scroll = scroll_box, scroll
            self.edit_h = EDIT_H - EDIT_PAD
            local hint = make_font(api, editor, "GameFontDisableSmall", "LEFT")
            Client.method(hint, "SetPoint", "TOPLEFT", scroll_box, "BOTTOMLEFT", 4, -UI.PAGE.FOOT)
            Client.method(hint, "SetWidth", UI.PAGE.W - 8)
            Client.method(hint, "SetText", UI.STRATEGY_EDIT_HINT)
            self.editor_hint = hint
            editor_box = Client.create_strategy_edit_box(api, scroll)
            if editor_box then
                Client.method(editor_box, "SetWidth", UI.PAGE.W)
                Client.method(editor_box, "SetHeight", EDIT_H)
                Client.method(scroll, "SetScrollChild", editor_box)
                self.editor_box = editor_box
                self:build_suggest(editor, scroll, editor_box)
                self:build_toolbar(editor, editor_box)
                Client.method(scroll, "EnableMouseWheel", true)
                Client.method(scroll, "SetScript", "OnMouseWheel", function(_, delta)
                    local at = Client.method(scroll, "GetVerticalScroll") or 0
                    Client.method(scroll, "SetVerticalScroll", math.max(0, at + (delta > 0 and -40 or 40)))
                end)
            end
            self.editor_error = make_font(api, editor, "GameFontHighlightSmall", "LEFT")
            Client.method(self.editor_error, "SetPoint", "TOPLEFT", scroll_box, "BOTTOMLEFT", 4, -UI.PAGE.FOOT)
            Client.method(self.editor_error, "SetWidth", UI.PAGE.W - 8)
            Client.safe_text_color(self.editor_error, unpack(C.fail))
            Client.method(self.editor_error, "Hide")
            local save_edit = make_button(api, editor, 96, UI.PAGE.ACTION_H, "Save", nil, function() self:save_editor() end)
            Client.method(save_edit.button, "SetPoint", "TOPRIGHT", editor, "TOPRIGHT", -UI.PAGE.HEAD_RIGHT, UI.PAGE.HEAD_ACTION_OFF)
            UI.set_primary(save_edit)
            local cancel_edit = make_button(api, editor, 96, UI.PAGE.ACTION_H, "Cancel", nil, function() self:close_editor() end)
            Client.method(cancel_edit.button, "SetPoint", "RIGHT", save_edit.button, "LEFT", -8, 0)
            Client.method(editor, "Hide")
        end
        function self:close_editor()
            self.editing = nil
            if self.close_suggest then self.close_suggest() end
            if editor_box then Client.method(editor_box, "ClearFocus") end
            if editor then Client.method(editor, "Hide") end
            self:render_panel()
            if source.on_strip_change then source.on_strip_change() end
        end
        function self:open_editor()
            local item = source.list(self.night)[self.boss_index]
            if not editor or not editor_box or not item or not source.can_edit or not source.can_edit() then return end
            self.editing = item
            -- The full width first: the width of the last boss would cut a longer name, and the ? button would cover it.
            Client.method(self.editor_title, "SetWidth", 260)
            Client.method(self.editor_title, "SetText", "Edit " .. item.boss .. (item.edited and "  (edited in raid, not confirmed)" or ""))
            local text_w = Client.method(self.editor_title, "GetStringWidth")
            Client.method(self.editor_title, "SetWidth", math.min(260, (type(text_w) == "number" and text_w > 0 and text_w or 260) + 4))
            Client.method(self.editor_error, "SetText", "")
            Client.method(self.editor_error, "Hide")
            Client.method(editor_box, "SetText", source.edit_text(item))
            if self.editor_hint then
                Client.method(self.editor_hint, "SetText", UI.STRATEGY_EDIT_HINT)
                Client.method(self.editor_hint, "Show")
            end
            Client.method(open.button, "Hide")
            Client.method(show.button, "Hide")
            Client.method(edit.button, "Hide")
            Client.method(updated, "Hide")
            Client.method(editor, "Show")
            Client.method(editor_box, "SetFocus")
            if source.on_strip_change then source.on_strip_change() end
        end
        -- Opens the editor of one boss. The Edit button of the on-screen window calls this through Main.
        function self:edit_item(item)
            self.night = item.night
            for i, row in ipairs(source.list(item.night)) do
                if row.boss_key == item.boss_key then self.boss_index = i; self.boss_scroll = math.max(0, i - boss_row_count) end
            end
            self.detail_scroll = 0
            self:render_panel()
            self:open_editor()
        end
        function self:save_editor()
            local item = self.editing
            if not item or not editor_box then return end
            local ok, err = source.save_edit(item, Client.method(editor_box, "GetText") or "")
            if ok then
                self:close_editor()
                self:render_panel()
                self:render()
            else
                -- The error can quote typed text. A doubled | sign shows as text, never as a code.
                Client.method(self.editor_error, "SetText", (tostring(err or "The edit cannot be saved."):gsub("|", "||")))
                Client.method(self.editor_error, "Show")
                if self.editor_hint then Client.method(self.editor_hint, "Hide") end
            end
        end
        function self:render_panel()
            local extra = page_extra()
            local view_h = DETAIL_H - 46 + extra
            Client.method(list_area, "SetHeight", DETAIL_H + extra)
            Client.method(detail_box, "SetHeight", DETAIL_H + extra)
            Client.method(detail_scroll, "SetHeight", view_h)
            if self.editor_scroll then
                self.edit_h = EDIT_H - EDIT_PAD + extra
                Client.method(self.editor_scroll_box, "SetHeight", EDIT_H + extra)
                Client.method(self.editor_scroll, "SetHeight", self.edit_h)
                -- A taller text area can show more of the text: the scroll does not stay past the new end.
                local box_h = editor_box and Client.method(editor_box, "GetHeight")
                local at = Client.method(self.editor_scroll, "GetVerticalScroll")
                if type(box_h) == "number" and type(at) == "number" then
                    Client.method(self.editor_scroll, "SetVerticalScroll", math.max(0, math.min(at, box_h - self.edit_h)))
                end
            end
            local nights = Strategy.ordered_nights(source.nights(), source.my_nights())
            local has_any = #source.list() > 0
            if source.on_empty then source.on_empty(not has_any) end
            Client.method(empty, has_any and "Hide" or "Show")
            Client.method(list_area, has_any and "Show" or "Hide")
            Client.method(detail_box, has_any and "Show" or "Hide")
            Client.method(updated, has_any and not self.editing and "Show" or "Hide")
            if not self.night then self.night = source.lead_night() or (nights[1] and nights[1].key) end
            local list = source.list(self.night)
            self.boss_scroll = math.min(self.boss_scroll or 0, math.max(0, #list - #boss_buttons))
            local item = list[self.boss_index]
            local date = item and type(item.confirmed_at) == "string" and item.confirmed_at:match("^(%d%d%d%d%-%d%d%-%d%d)")
            if item and item.edited then
                Client.method(updated, "SetText", "Edited in raid" .. (type(item.edited_by) == "string" and item.edited_by ~= "" and (" by " .. item.edited_by) or "") .. ", not confirmed")
            else
                Client.method(updated, "SetText", date and ("Confirmed " .. Calendar.day_label(date)) or "")
            end
            for i, button in ipairs(boss_buttons) do
                local row = list[i + self.boss_scroll]
                Client.method(button.button, row and "Show" or "Hide")
                if row then
                    Client.method(button.label, "SetText", ready_mark(button.button) .. "  " .. row.boss .. (row.edited and "  (edited)" or ""))
                    style_choice_button(button, "row", row == item)
                end
            end
            update_scrollbar(list_bar, self.boss_scroll, #boss_buttons, #list, 4, boss_row_count * 24)
            local lines
            if item then
                Client.method(detail_title, "SetText", item.boss)
                Client.method(detail_night, "SetText", night_label(item.night))
                lines = strategy_lines(item, source.player(), {pull_check = true})
            else
                Client.method(detail_title, "SetText", "")
                Client.method(detail_night, "SetText", "")
                lines = {{text = "No strategy yet. A raid lead can add one in #raid-strategies."}}
            end
            local formatted = strategy_render(lines, source.player(), source.roster(), false, item)
            local used = strategy_layout(api, detail_rows, detail_content, formatted, math.min(560, UI.PAGE.W - 188 - 22), false, UI.default_strategy_face(api), true)
            Client.method(detail_content, "SetHeight", math.max(view_h, used))
            self.detail_scroll = math.min(self.detail_scroll or 0, math.max(0, used - view_h))
            strategy_show_full_rows(detail_rows, self.detail_scroll, view_h)
            Client.method(detail_scroll, "SetVerticalScroll", self.detail_scroll)
            update_scrollbar(detail_bar, self.detail_scroll, view_h, used, 40, view_h)
            Client.method(open.button, item and not self.editing and "Show" or "Hide")
            Client.method(show.label, "SetText", item and source.shown_at and source.shown_at(item) and "Send again" or "Send to the raid")
            Client.method(show.button, item and not self.editing and source.can_show() and "Show" or "Hide")
            local can_edit = item and editor_box and source.can_edit and source.can_edit()
            Client.method(edit.button, can_edit and not self.editing and "Show" or "Hide")
            -- Show plan stands at the right end of the header when the buttons of a lead are hidden.
            Client.method(open.button, "ClearAllPoints")
            Client.method(open.button, "SetPoint", "TOPRIGHT", panel, "TOPRIGHT", -UI.PAGE.HEAD_RIGHT - ((can_edit or item and source.can_show()) and 184 or 0), UI.PAGE.HEAD_ACTION_OFF)
            if self.editing and not (source.can_edit and source.can_edit()) then self:close_editor() end
        end
        Client.method(panel, "SetScript", "OnSizeChanged", function()
            if Client.method(panel, "IsShown") then self:render_panel() end
        end)
        Client.method(panel, "Hide")
    end
    view:set_locked(view.locked)
    Client.method(frame, "Hide")
    return view
end

-- Shared formatting and typed layout helpers for HubPages, Mail/Trade panels, and hub pages.
function UI.format_money(copper)
    if type(copper) ~= "number" then return "?" end
    local neg = copper < 0
    local n = math.floor(math.abs(copper) + 0.5)
    local g = math.floor(n / 10000)
    local s = math.floor((n % 10000) / 100)
    local c = n % 100
    local out
    if g > 0 then
        out = s > 0 and (g .. "g " .. s .. "s") or (g .. "g")
    elseif s > 0 then
        out = c > 0 and (s .. "s " .. c .. "c") or (s .. "s")
    else
        out = c .. "c"
    end
    return neg and ("-" .. out) or out
end

function UI.format_duration(seconds)
    if type(seconds) ~= "number" then return "?" end
    local sec = math.max(0, math.floor(seconds + 0.5))
    if sec < 60 then return "<1 m" end
    if sec >= 86400 then
        local d = math.floor(sec / 86400)
        local h = math.floor((sec % 86400) / 3600)
        return h > 0 and (d .. " d " .. h .. " h") or (d .. " d")
    end
    if sec >= 3600 then
        local h = math.floor(sec / 3600)
        local m = math.floor((sec % 3600) / 60)
        return (h < 6 and m > 0) and (h .. " h " .. m .. " m") or (h .. " h")
    end
    return math.ceil(sec / 60) .. " m"
end

function UI.format_clock_ms(ms)
    if type(ms) ~= "number" then return "" end
    if ms < 10000 then return string.format("%.1fs", ms / 1000) end
    local sec = math.floor(ms / 1000 + 0.5)
    return string.format("%d:%02d", math.floor(sec / 60), sec % 60)
end

local SLOT_NAME_MAP = {
    [1] = "Head", [2] = "Neck", [3] = "Shoulder", [4] = "Shirt", [5] = "Chest",
    [6] = "Waist", [7] = "Legs", [8] = "Feet", [9] = "Wrist", [10] = "Hands",
    [11] = "Finger", [12] = "Finger", [13] = "Trinket", [14] = "Trinket",
    [15] = "Back", [16] = "Main hand", [17] = "Off hand", [18] = "Ranged", [19] = "Tabard",
}
function UI.slot_name(slot)
    return SLOT_NAME_MAP[tonumber(slot)] or ("Slot " .. tostring(slot or "?"))
end

function UI.class_color(class)
    if type(class) == "string" then
        local c = T.class[class:upper()]
        if c then return c end
    end
    return C.ink
end

-- Live Blizzard RAID_CLASS_COLORS for dark-ground raid cells, cached per live color table for zero combat allocations.
local live_raid_class_cache = setmetatable({}, {__mode = "k"})
function UI.raid_class_color(api, class)
    if type(class) ~= "string" then return nil end
    local key = T.raidClass[class] and class or class:upper()
    local colors = type(api) == "table" and type(api.RAID_CLASS_COLORS) == "table" and api.RAID_CLASS_COLORS or nil
    local c = colors and (colors[key] or colors[class]) or nil
    if type(c) == "table" and type(c.r) == "number" and type(c.g) == "number" and type(c.b) == "number" then
        local cached = live_raid_class_cache[c]
        if not cached or cached[1] ~= c.r or cached[2] ~= c.g or cached[3] ~= c.b then
            cached = {c.r, c.g, c.b}
            live_raid_class_cache[c] = cached
        end
        return cached
    end
    return T.raidClass[key]
end

function UI.quality_color(quality)
    return QUALITY_COLORS[quality] or C.ink
end

function UI.make_empty_state(api, parent, width, height)
    local box = Client.create_frame(api, "Frame", nil, parent)
    Client.method(box, "SetSize", width, height or 148)
    UI.make_panel_surface(box)
    local icon = make_icon(box, "records", 20)
    if icon then
        Client.method(icon, "ClearAllPoints")
        Client.method(icon, "SetPoint", "TOP", box, "TOP", 0, -24)
        Client.method(icon, "SetVertexColor", unpack(C.mut))
    end
    local title = make_font(api, box, "GameFontNormalLarge", "CENTER")
    Client.apply_font(title, T.type.title)
    Client.method(title, "SetPoint", "TOP", box, "TOP", 0, -52)
    Client.method(title, "SetWidth", width - 32)
    Client.safe_text_color(title, unpack(C.ink))
    local body = make_font(api, box, "GameFontHighlight", "CENTER")
    Client.apply_font(body, T.type.body)
    Client.method(body, "SetPoint", "TOP", box, "TOP", 0, -76)
    Client.method(body, "SetWidth", width - 48)
    Client.method(body, "SetWordWrap", true)
    Client.safe_text_color(body, unpack(C.dim))
    local action_fn
    local cta = make_button(api, box, 156, 24, "", nil, function()
        if action_fn then action_fn() end
    end)
    UI.set_primary(cta)
    Client.method(cta.button, "SetPoint", "TOP", box, "TOP", 0, -108)
    Client.method(cta.button, "Hide")
    local bars = {}
    for i = 1, 4 do
        local row_bar = Client.safe_color_texture(box, "ARTWORK", unpack(C.control))
        if row_bar then
            Client.method(row_bar, "SetPoint", "TOPLEFT", box, "TOPLEFT", 16, -16 - (i - 1) * 28)
            Client.method(row_bar, "SetSize", math.max(100, 240 - i * 28), 12)
            Client.method(row_bar, "Hide")
            bars[i] = row_bar
        end
    end
    local card = {frame = box, icon = icon, title = title, body = body, cta = cta, bars = bars}
    function card:set(spec)
        if not spec then Client.method(box, "Hide"); return end
        local sync = spec.sync == true
        for _, b in ipairs(bars) do Client.method(b, sync and "Show" or "Hide") end
        if icon then
            if spec.icon then Client.method(icon, "SetTexture", UI.MEDIA .. spec.icon) end
            Client.method(icon, sync and "Hide" or "Show")
        end
        Client.method(title, sync and "Hide" or "Show")
        Client.method(title, "SetText", spec.title or "")
        Client.method(body, "ClearAllPoints")
        if sync then
            Client.method(body, "SetPoint", "BOTTOMLEFT", box, "BOTTOMLEFT", 16, 16)
            Client.method(body, "SetJustifyH", "LEFT")
        else
            Client.method(body, "SetPoint", "TOP", box, "TOP", 0, -76)
            Client.method(body, "SetJustifyH", "CENTER")
        end
        Client.method(body, "SetText", spec.body or "")
        action_fn = spec.action
        if not sync and spec.cta and action_fn then
            Client.method(cta.label, "SetText", spec.cta)
            Client.method(cta.button, "Show")
        else
            Client.method(cta.button, "Hide")
        end
        Client.method(box, "Show")
    end
    Client.method(box, "Hide")
    return card
end

-- Shared building blocks for RaidTools.lua and HubPages.lua, so every frame keeps one look.
UI.kit = {
    tokens = T, codes = LP.CODE, make_head = UI.make_head, menu = UI.menu, make_passive = UI.make_passive, make_cut = UI.make_cut, burn = UI.burn, loot_tone = UI.loot_tone, PASSIVE_TOP = UI.PASSIVE_TOP, HEAD_H = UI.HEAD_H, player_name = UI.player_name, add_crest = add_crest,
    format_money = UI.format_money, format_duration = UI.format_duration, format_clock_ms = UI.format_clock_ms, slot_name = UI.slot_name, class_color = UI.class_color, raid_class_color = UI.raid_class_color, quality_color = UI.quality_color, make_empty_state = UI.make_empty_state,
    add_hover = add_hover, hover_line = UI.hover_line, label_drop = UI.label_drop, make_flat_button = make_flat_button, make_surface = UI.make_surface, make_panel_surface = UI.make_panel_surface, make_lift_surface = UI.make_lift_surface, make_bar = UI.make_bar, make_line = make_line, make_hero_figure = UI.make_hero_figure, quality_hex = quality_hex, add_menu_hover = add_menu_hover, make_button = make_button, make_menu_option = make_menu_option, make_dropdown_trigger = make_dropdown_trigger, make_segment_button = make_segment_button, make_font = make_font, make_check = make_check, set_check = set_check,
    C = LP.C, paint = lp_paint, make_reload_note = make_reload_note, make_confirm = make_confirm, place_reload_note = place_reload_note, make_fact = make_fact, add_border = add_border, set_bg_color = set_bg_color,
    set_border_color = set_border_color, style_menu_item = style_menu_item, style_choice_button = style_choice_button, style_craft_control = style_craft_control,
    make_icon = make_icon, make_well = make_well, set_primary = UI.set_primary, make_caret = make_caret, set_caret = set_caret, set_caret_color = set_caret_color,
    make_scrollbar = make_scrollbar, update_scrollbar = update_scrollbar, MEDIA = UI.MEDIA,
    make_slider = UI.make_slider, hud_bg_alpha = UI.hud_bg_alpha, effective_hud_bg = UI.effective_hud_bg,
    has_hud_bg_overrides = UI.has_hud_bg_overrides, hud_outline_active = UI.hud_outline_active,
    effective_hud_font = UI.effective_hud_font, set_surface_alpha = UI.set_surface_alpha,
    HUD_BG_DEFAULT = UI.HUD_BG_DEFAULT, HUD_OUTLINE_BELOW = UI.HUD_OUTLINE_BELOW,
    HUD_MOVE_MIN_ALPHA = UI.HUD_MOVE_MIN_ALPHA, HUD_BAR_TRACK_MIN_ALPHA = UI.HUD_BAR_TRACK_MIN_ALPHA,
    PAGE = UI.PAGE, SEGMENT_H = UI.SEGMENT_H, make_view_tab = UI.make_view_tab, fit_tab = UI.fit_tab, make_split = UI.make_split, make_filter_segment = UI.make_filter_segment, style_filter_segment = UI.style_filter_segment, make_close_button = make_close_button, draw_close_glyph = draw_close_glyph, CLOSE_REST = CLOSE_REST, CLOSE_HOVER = CLOSE_HOVER,
}

do
    local kit = UI.kit
    local control = {}
    control.__index = control

    local function blend(a, b, amount)
        return a[1] + (b[1] - a[1]) * amount, a[2] + (b[2] - a[2]) * amount, a[3] + (b[3] - a[3]) * amount
    end
    function control:sync_update()
        local need = self.fade ~= nil or (self.wait ~= nil and self.data ~= nil)
        if need and not self._updating then
            self._updating = true
            Client.method(self.button, "SetScript", "OnUpdate", self._on_update)
        elseif not need and self._updating then
            self._updating = nil
            Client.method(self.button, "SetScript", "OnUpdate", nil)
        end
    end

    function control:paint(transition)
        local data = self.data
        if not data then return end
        local bg, edge = C.panel, C.panel
        if self.pressed then bg, edge = C.control, C.focus
        elseif data.selected then bg, edge = C.sel, C.brand
        elseif self.hovered then bg = C.hover end
        if transition and self.fill and self.fill ~= bg and Client.motion_enabled(self.api) then
            self.fade, self.from = 0, self.fill
        elseif not transition then self.fade = nil end
        self.fill = bg
        if not self.fade then set_bg_color(self.bg, unpack(bg)) end
        set_border_color(self.border, unpack(edge))
        Client.apply_font(self.label, T.type[self.role], data.selected, true)
        lp_paint(self.label, C.ink)
        self:sync_update()
    end

    function control:leave()
        self.hovered, self.captured, self.pressed, self.wait = nil, nil, nil, nil
        if kit.help == self then kit.help = nil end
        if self.tip then Client.hide_item_tooltip(self.api) end
        self.tip = nil
        self:paint(true)
        self:sync_update()
    end

    function control:release()
        self:leave()
        self.data, self.fade = nil, nil
        self:sync_update()
        Client.method(self.label, "SetText", "")
        Client.method(self.button, "Hide")
    end

    function control:bind(data)
        local old = self.data
        local same = old and data.id == old.id and data.owner == old.owner
        if old and (not same or data.revision ~= old.revision) then self:release()
        elseif same and self.captured == old then self.captured = data end
        self.data, self.pressed = data, nil
        Client.method(self.label, "SetText", data.text)
        self:paint()
        Client.method(self.button, "Show")
    end

    function control:tick(dt)
        if self.fade then
            if Client.motion_enabled(self.api) then
                self.fade = self.fade + dt
                set_bg_color(self.bg, blend(self.from, self.fill, math.min(1, self.fade / T.motion.hover)))
                if self.fade >= T.motion.hover then self.fade = nil end
            else self:paint() end
        end
        if self.wait and self.data then
            self.wait = self.wait - dt
            if self.wait <= 0.000001 then
                self.wait, self.tip = nil, self.data.reason
                if self.tip or self.show_help then kit.help = self end
                if self.show_help then self:show_help()
                elseif self.tip then Client.strategy_tooltip(self.api, self.button, self.tip) end
            end
        end
        self:sync_update()
    end

    function control:enter()
        self.hovered, self.wait = true, 0.25
        self:paint(true)
        self:sync_update()
    end

    function control:press()
        if not self.data or not self.data.action then return end
        self.captured, self.pressed = self.data, true
        self:paint()
    end

    function control:activate()
        local captured = self.captured
        self.captured = nil
        if not captured or captured ~= self.data or not captured.action then return end
        self.pressed = nil
        self:paint()
        captured.action(captured.id, captured.revision)
    end

    function kit.mount(api, parent, role, w, h)
        local b = make_button(api, parent, w, h, "")
        set_border_color(b.glow, Client.channels(C.black, 0))
        b.api, b.role = api, role
        b._on_update = function(_, dt) b:tick(dt) end
        setmetatable(b, control)
        Client.method(b.button, "SetSize", w, h)
        Client.method(b.button, "EnableMouse", true)
        Client.method(b.button, "SetScript", "OnHide", function() b:leave(); b.fade = nil; b:sync_update() end)
        Client.method(b.button, "SetScript", "OnMouseDown", function(_, key) if key == "LeftButton" then b:press() end end)
        Client.method(b.button, "SetScript", "OnClick", function() b:activate() end)
        Client.method(b.button, "SetScript", "OnEnter", function() b:enter() end)
        Client.method(b.button, "SetScript", "OnLeave", function() b:leave() end)
        return b
    end
end

function UI.kit.make_column_header(api, parent)
    local b = UI.kit.mount(api, parent, "small", 160, 36)
    set_border_color(b.glow, Client.channels(C.black, 0))
    local bind = b.bind
    b.icon = Client.safe_icon_texture(b.button, "ARTWORK")
    Client.method(b.icon, "SetSize", T.icon.spell, T.icon.spell)
    function b:bind(data)
        data.reason = data.reason or data.text
        bind(self, data)
        local label, width, height = self.label, data.width, data.height
        Client.rotate_label(label, 0)
        Client.method(label, "SetWidth", 0)
        Client.method(label, "ClearAllPoints")
        Client.method(label, "SetWordWrap", false)
        Client.method(self.icon, "SetTexture", nil)
        local image = data.icon and self.icon and Client.method(self.icon, "SetTexture", data.icon) ~= false
        Client.method(self.icon, image and "Show" or "Hide")
        local measured = Client.method(label, "GetUnboundedStringWidth") or #data.text * 6
        local offset = math.min(height / 2, 16)
        if image then
            Client.method(self.icon, "SetPoint", "BOTTOM", self.button, "BOTTOM", 0, math.min(8, (height - T.icon.spell) / 2))
            Client.method(label, "SetText", "")
        elseif measured + 8 > width then
            if measured + 16 <= height and Client.rotate_label(label, math.pi / 2) then
                offset = measured / 2 + 8
            else
                width = math.ceil(measured) + 8
            end
        end
        -- The heading of the names starts where the names start. The other headings stand over the middle of their values.
        if data.id == "name" then Client.method(label, "SetPoint", "LEFT", self.button, "BOTTOMLEFT", 0, offset)
        else Client.method(label, "SetPoint", "CENTER", self.button, "BOTTOM", 0, offset) end
        Client.method(self.button, "SetSize", width, height)
        return width
    end
    return b
end

do
    local kit, roots, displaced = UI.kit, {}, {}
    -- The game hides each visible entry in UISpecialFrames on one Escape.
    -- Keep one entry and release only the top eligible owner.
    local proxy, updating, stack = nil, false, {}
    local function candidate()
        if kit.drag then return function() kit.drag:cancel_drag() end end
        if kit.help then return function() kit.help:leave() end end
        for i = #stack, 1, -1 do
            local entry = stack[i]
            if entry.child and Client.method(entry.frame, "IsVisible") then return entry.close end
        end
        if kit.confirmation then return kit.confirmation.reset end
        for i = #stack, 1, -1 do
            local entry = stack[i]
            if Client.method(entry.frame, "IsVisible") and (not entry.allowed or entry.allowed()) then return entry.close end
        end
    end
    function kit.sync_escape()
        if updating or not proxy then return end
        updating = true
        Client.method(proxy, candidate() and "Show" or "Hide")
        updating = false
    end
    function kit.confirm_press(button, current)
        local pressed, second
        button.qmConfirm = true
        local function cancel() pressed, second = nil, nil end
        Client.method(button, "SetScript", "OnMouseDown", function(_, key)
            cancel()
            if key == "LeftButton" then pressed, second = current() end
        end)
        Client.method(button, "HookScript", "OnHide", cancel)
        Client.method(button, "HookScript", "OnLeave", cancel)
        return function()
            local first, other = current()
            local valid = pressed and pressed == first and second == other
            cancel()
            return valid
        end
    end

    function kit.dismissible(api, frame, close, child, allowed)
        if not proxy then
            proxy = Client.create_frame(api, "Frame", "TigerQuartermasterDismiss", api.UIParent)
            if not proxy then return end
            Client.method(proxy, "Hide")
            Client.register_special_frame(api, "TigerQuartermasterDismiss")
            Client.method(proxy, "SetScript", "OnHide", function()
                if updating or Client.method(api.UIParent, "IsShown") == false then return end
                local dismiss = candidate()
                if dismiss and not Client.game_owns_escape(api) then dismiss() end
                kit.sync_escape()
            end)
        end
        local entry = {frame = frame, close = close, child = child, allowed = allowed}
        local function move(front)
            for i = #stack, 1, -1 do
                if stack[i] == entry then table.remove(stack, i); break end
            end
            if front then stack[#stack + 1] = entry end
            kit.sync_escape()
        end
        Client.method(frame, "HookScript", "OnShow", function() move(true) end)
        Client.method(frame, "HookScript", "OnMouseDown", function() move(true) end)
        Client.method(frame, "HookScript", "OnHide", function() move(false) end)
        if Client.method(frame, "IsVisible") then move(true) end
    end

    local function fits(x, y, box, occupied, skip)
        for _, other in ipairs(occupied) do
            if not skip[other] and x < other.x + other.w + 12 and x + box.w + 12 > other.x
                and y < other.y + other.h + 12 and y + box.h + 12 > other.y then return false end
        end
        return true
    end

    function kit.placement(w, h, box, occupied)
        local x0 = math.max(0, math.min(box.x, w - box.w))
        local y0 = math.max(0, math.min(box.y, h - box.h))
        local xs, ys, candidates = {x0, 0, w - box.w}, {y0, 0, h - box.h}, {}
        for _, other in ipairs(occupied) do
            xs[#xs + 1], xs[#xs + 2] = other.x - 12 - box.w, other.x + other.w + 12
            ys[#ys + 1], ys[#ys + 2] = other.y - 12 - box.h, other.y + other.h + 12
            if other.passive and not other.focused then candidates[#candidates + 1] = other end
        end
        local skip, removed = {}, {}
        local function search(start, left)
            if left > 0 then
                for i = start, #candidates do
                    local panel = candidates[i]
                    skip[panel], removed[#removed + 1] = true, panel
                    local x, y = search(i + 1, left - 1)
                    if x then return x, y end
                    skip[panel], removed[#removed] = nil, nil
                end
                return
            end
            local bx, by, best
            for _, x in ipairs(xs) do
                for _, y in ipairs(ys) do
                    if x >= 0 and y >= 0 and x + box.w <= w and y + box.h <= h and fits(x, y, box, occupied, skip) then
                        local distance = (x - x0)^2 + (y - y0)^2
                        if not best or distance < best or distance == best and (y < by or y == by and x < bx) then
                            bx, by, best = x, y, distance
                        end
                    end
                end
            end
            return bx, by
        end
        for count = 0, #candidates do
            local x, y = search(1, count)
            if x then return x, y, removed end
        end
        return x0, y0, {}
    end

    local function order()
        for i, root in ipairs(roots) do
            local strata, level = T.layer.root[1], T.layer.root[2] + (i - 1) * T.layer.root[3]
            if root.level ~= level or Client.method(root.frame, "GetFrameLevel") ~= level
                or Client.method(root.frame, "GetFrameStrata") ~= strata then
                Client.order_window(root.frame, strata, level)
                root.level = level
            end
        end
    end

    local function remove(root)
        for i, existing in ipairs(roots) do
            if existing == root then table.remove(roots, i); return i end
        end
    end

    local function measure(root, height)
        local frame = root.frame
        local left, top = Client.method(frame, "GetLeft"), Client.method(frame, "GetTop")
        if not left or not top then return end
        local scale = Client.method(frame, "GetScale") or 1
        root.x, root.y = left * scale - 12, height - top * scale - 12
        root.w, root.h = Client.method(frame, "GetWidth") * scale, Client.method(frame, "GetHeight") * scale
        root.focused = root.dragging or root.busy or Client.method(frame, "IsMouseOver")
        return true
    end

    local function reflow(api, current)
        local width, height = Client.method(api.UIParent, "GetWidth"), Client.method(api.UIParent, "GetHeight")
        if not width or not height then return end
        local visible = {}
        for _, root in ipairs(roots) do
            if root ~= current and measure(root, height) then visible[#visible + 1] = root end
        end
        if current and measure(current, height) and not current.focused then
            local x, y, hidden = kit.placement(width - 24, height - 24, current, visible)
            for _, root in ipairs(hidden) do
                root.index = remove(root)
                root.displaced = true
                displaced[#displaced + 1] = root
                Client.method(root.frame, "Hide")
            end
            if x ~= current.x or y ~= current.y then
                local scale = Client.method(current.frame, "GetScale") or 1
                Client.method(current.frame, "ClearAllPoints")
                Client.method(current.frame, "SetPoint", "TOPLEFT", api.UIParent, "TOPLEFT", (x + 12) / scale, -(y + 12) / scale)
            end
        end
        visible = {}
        for _, root in ipairs(roots) do
            if measure(root, height) then visible[#visible + 1] = root end
        end
        for i = #displaced, 1, -1 do
            local root = displaced[i]
            if not root.displaced then
                table.remove(displaced, i)
            elseif fits(root.x, root.y, root, visible, {}) then
                table.remove(displaced, i)
                root.displaced, root.restoring = nil, true
                table.insert(roots, math.min(root.index, #roots + 1), root)
                Client.method(root.frame, "Show")
                root.restoring = nil
                visible[#visible + 1] = root
            end
        end
    end

    function kit.register(api, frame, id, passive)
        local root = {id = id, frame = frame, passive = passive}
        frame.qmRoot = root
        Client.method(frame, "SetToplevel", true)
        local function front()
            if root.displaced then return end
            remove(root)
            roots[#roots + 1] = root
            order()
        end
        root.front = front
        Client.method(frame, "HookScript", "OnShow", function()
            if root.restoring then return end
            root.displaced = nil
            front()
            reflow(api, root)
            order()
        end)
        Client.method(frame, "HookScript", "OnMouseDown", front)
        Client.method(frame, "HookScript", "OnHide", function()
            if root.displaced then return end
            remove(root)
            reflow(api)
            order()
        end)
        Client.method(frame, "HookScript", "OnSizeChanged", function()
            if not root.dragging and Client.method(frame, "IsShown") and roots[#roots] == root then
                reflow(api, root)
                order()
            end
        end)
        Client.method(frame, "HookScript", "OnDragStart", function() root.dragging = true end)
        Client.method(frame, "HookScript", "OnDragStop", function() root.dragging = nil end)
        return root
    end
end

if type(ns) == "table" then ns.UI = UI end
return UI
