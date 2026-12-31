-- Guarded WoW client adapter. Every game API call lives here.
-- Missing APIs disable only their feature and show in /qm diag.
-- Master loot give runs only after an explicit click. Reload runs after a Work
-- Orders click, or later when the combat, raid or instance that deferred it ends.
local _, ns = ...
local Rule = (type(ns) == "table" and ns.Rule) or assert(dofile("addon/TigerQuartermaster/Rule.lua"))

local Crafts = (type(ns) == "table" and ns.Crafts) or assert(dofile("addon/TigerQuartermaster/Crafts.lua"))
local Store = (type(ns) == "table" and ns.Store) or assert(dofile("addon/TigerQuartermaster/Store.lua"))

local Client = {}
local type, pcall, pairs, ipairs, select, math_floor, math_max = type, pcall, pairs, ipairs, select, math.floor, math.max
local sfind, slower = string.find, string.lower
Client.ADDON_VERSION = "0.16.1"
Client.UPDATE_VERSION = nil
Client.PREFIX = "TigerQM"
Client.CHAT_MARK = "|TInterface\\AddOns\\TigerQuartermaster\\Media\\crest:0|t"
Client.CHAT_PREFIX = Client.CHAT_MARK .. " Tiger Team: "
-- The version message (see SyncBus.VERSION_PREFIX): its own prefix, hello on the guild channel, reply by whisper.
Client.VERSION_PREFIX = "TigerQMV"
Client.VERSION_GUILD = "GUILD"
-- The Work Orders board messages (see WorkOrders.PREFIX): hints between guild members, never data of record.
Client.ORDERS_PREFIX = "TigerQMWO"
Client.CHANNEL = "RAID"

local function call_method(object, name, ...)
    if not object or type(object[name]) ~= "function" then
        return false, "unsupported_widget_api"
    end
    return pcall(object[name], object, ...)
end

local function can_create_frame(api)
    return type(api.CreateFrame) == "function" or type(api.CreateFrameWithOptions) == "function"
end

local function allow_active(api, active)
    if active then return active(api) == true end
    return Client.is_active(api)
end

function Client.create_frame(api, kind, name, parent)
    if type(api.CreateFrame) == "function" then
        local ok, f = pcall(api.CreateFrame, kind, name, parent)
        if ok and f then return f end
    end
    if type(api.CreateFrameWithOptions) == "function" then
        local ok, f = pcall(api.CreateFrameWithOptions, {
            frameType = kind,
            name = name,
            parent = parent,
            forbidden = false,
            hidden = false,
        })
        if ok and f then return f end
    end
    return nil
end

-- One design line in frame units: exactly one device pixel, so every edge stays thin and sharp at any scale.
function Client.line_width(frame, thickness)
    local scale = Client.method(frame, "GetEffectiveScale") or 1
    if type(scale) ~= "number" or scale <= 0 or scale ~= scale or scale == math.huge then scale = 1 end
    local height = type(GetPhysicalScreenSize) == "function" and select(2, GetPhysicalScreenSize()) or 768
    if type(height) ~= "number" or height <= 0 or height ~= height or height == math.huge then height = 768 end
    return (thickness or 1) * 768 / height / scale
end

-- n physical pixels in the units of this region.
function Client.px(region, n)
    return Client.line_width(region, n)
end

-- Round a frame coordinate to the nearest physical pixel.
function Client.snap_pixel(frame, value)
    if type(value) ~= "number" or value ~= value or value == math.huge or value == -math.huge then return 0 end
    local step = Client.px(frame, 1)
    if type(step) ~= "number" or step <= 0 or step ~= step or step == math.huge then return math_floor(value + 0.5) end
    return math_floor(value / step + 0.5) * step
end

-- Opt a frame into physical-pixel layout rounding when the client supports it.
-- Never call on a protected frame during combat lockdown.
function Client.round_layout(api, frame, protected)
    if not frame or type(frame.SetRoundLayoutToNearestPixel) ~= "function" then return false end
    if protected and api and Client.in_combat(api) then return false end
    return Client.method(frame, "SetRoundLayoutToNearestPixel", true) ~= nil
end

function Client.resolve_font(api, preferred)
    if preferred and api[preferred] ~= nil then return preferred end
    if api.GameFontNormal ~= nil then return "GameFontNormal" end
    return nil
end

-- Failure evidence. Client.xcall runs a function like pcall. When it fails, the handler keeps the addon-only call stack
-- before the stack unwinds. It never throws and it returns the error unchanged. Without debugstack or debug.traceback the
-- stack stays empty, and Main.lua falls back to the one source line in the message.
local last_err, last_stack, handler_skip
local current_site

-- "File.lua", line of the first addon source in an error message or a stack line. Nil for any other text.
function Client.error_location(text)
    if type(text) ~= "string" then return nil end
    return text:match('^[^:]*TigerQuartermaster[/\\]([%w_]+%.lua)[%"]?%]?:([1-9]%d*):')
end

local function grab_stack()
    local text
    if type(debugstack) == "function" then
        text = debugstack(1, 24, 0)
    elseif type(debug) == "table" and type(debug.traceback) == "function" then
        text = debug.traceback("", 1)
    end
    if type(text) ~= "string" then return nil end
    local list = {}
    for line in text:gmatch("[^\n]+") do
        local file, row = line:match('TigerQuartermaster[/\\]([%w_]+%.lua)[%"]?%]?:([1-9]%d*)')
        if file and #row <= 5 then list[#list + 1] = file .. ":" .. row end
    end
    return list
end

-- A setup code may have no file location. Use the caller of the reporting helper in Main.lua.
function Client.setup_location()
    local ok, list = pcall(grab_stack)
    if not ok or not list then return nil end
    local helper = false
    for _, frame in ipairs(list) do
        if frame:match("^Main%.lua:") then
            if helper then return frame end
            helper = true
        end
    end
end

local reading_stack = false
local function catch(err)
    if reading_stack then return err end
    reading_stack = true
    local ok, list = pcall(grab_stack)
    reading_stack = false
    last_err, last_stack = err, ok and list or nil
    return err
end
Client.catch = catch

-- The addon-only stack of the failure that gave this error, newest first, at most 6 lines. It is given out once.
function Client.take_stack(err)
    local list, previous = last_stack, last_err
    last_err, last_stack = nil, nil
    if not list or not rawequal(previous, err) then return nil end
    local out = {}
    for i = (handler_skip or 0) + 1, #list do
        if list[i] ~= out[#out] then out[#out + 1] = list[i] end
        if #out == 6 then break end
    end
    return out
end

-- Learn how many handler lines sit at the top of a stack, so the first line is the place of the error.
do
    local _, err = xpcall(function() error("probe") end, catch)
    local file, row = Client.error_location(err)
    local list = last_stack
    if file and list then
        for i = 1, #list do
            if list[i] == file .. ":" .. row then handler_skip = i - 1 break end
        end
    end
    last_err, last_stack = nil, nil
end

-- Like pcall, with up to 8 arguments passed through without a new table or closure.
local call_fn, call_n, c1, c2, c3, c4, c5, c6, c7, c8
local function run_call()
    local f, n, a, b, c, d, e, g, h, i = call_fn, call_n, c1, c2, c3, c4, c5, c6, c7, c8
    call_fn, c1, c2, c3, c4, c5, c6, c7, c8 = nil, nil, nil, nil, nil, nil, nil, nil, nil
    if n == 0 then return f() end
    if n == 1 then return f(a) end
    if n == 2 then return f(a, b) end
    if n == 3 then return f(a, b, c) end
    if n == 4 then return f(a, b, c, d) end
    if n == 5 then return f(a, b, c, d, e) end
    if n == 6 then return f(a, b, c, d, e, g) end
    if n == 7 then return f(a, b, c, d, e, g, h) end
    return f(a, b, c, d, e, g, h, i)
end

function Client.xcall(fn, ...)
    local n = select("#", ...)
    if n > 8 then
        local args = {...}
        return xpcall(function() return fn(unpack(args, 1, n)) end, catch)
    end
    call_fn, call_n = fn, n
    c1, c2, c3, c4, c5, c6, c7, c8 = ...
    return xpcall(run_call, catch)
end

-- The code that reads a game value that can be hidden names its site first and clears it after. A failure between
-- the two reports that site. Client.take_site gives it out once.
function Client.site(name) current_site = name end
function Client.take_site()
    local name = current_site
    current_site = nil
    return name
end

-- The kind of an error, from its message only. A hidden value must name itself in the message. A setup code names a
-- feature that did not start. Anything else is "unknown". Nothing of the message is kept.
local ERROR_KINDS = {
    {"table index is secret", "secret_value"}, {"%f[%a]secret value", "secret_value"}, {"%f[%a]secret %a+ value", "secret_value"},
    {"action blocked", "combat_lockdown"}, {"protected function", "combat_lockdown"}, {"combat lockdown", "combat_lockdown"},
    {"attempt to index", "nil_index"}, {"attempt to call", "nil_call"}, {"bad argument", "bad_arg"},
    {"attempt to compare", "compare_err"}, {"attempt to perform arithmetic", "arithmetic_err"},
    {"attempt to concatenate", "concat_err"}, {"attempt to get length", "length_err"},
    {"invalid order function", "sort_err"}, {"stack overflow", "stack_overflow"}, {"ran too long", "script_timeout"},
}

local function error_kind(err)
    if type(err) ~= "string" then return "unknown" end
    local text = slower(err)
    for i = 1, #ERROR_KINDS do
        if sfind(text, ERROR_KINDS[i][1]) then return ERROR_KINDS[i][2] end
    end
    if #text <= 60 and (text:match("^[%l%d_]+_unavailable$") or text:match("^[%l%d_]+_failed$")) then return "setup_failed" end
    return "unknown"
end

function Client.error_category(err)
    local ok, kind = pcall(error_kind, err)
    return ok and kind or "unknown"
end

-- Only wrap scripts that Quartermaster installs. Leave the game's error handler alone.
local function checked_script(handler, callback, script, active)
    return function(...)
        if active and not active() then return end
        local ok, a, b, c, d, e = Client.xcall(callback, ...)
        if ok then return a, b, c, d, e end
        if handler then pcall(handler, "ui_callback", a, script) end
    end
end

-- A reused label can change scripts even when the game locale stays the same.
local function use_text_font(label, text)
    -- Greek, Cyrillic, arrows and East Asian text use the font of the client.
    local native = type(text) == "string" and sfind(text, "[\201-\244]") ~= nil and (
        sfind(text, "[\201-\224\227-\244]") or sfind(text, "\225[\128-\183]") or sfind(text, "\226[\134-\191]"))
    local path = native and label.qmNativeFont or label.qmFaceFont
    if path == label.qmTextFont then return end
    local ok, loaded = call_method(label, "SetFont", path, label.qmFontSize, "")
    if ok and loaded ~= false then label.qmTextFont = path end
end

function Client.method(object, name, ...)
    if type(object) ~= "table" and type(object) ~= "userdata" then return end
    if name == "SetText" and object.qmFaceFont then use_text_font(object, ...) end
    if (name == "Show" or name == "Hide") and object.qmRoot and object.qmRoot.displaced then
        if name == "Show" then return end
        if not object:IsShown() then object.qmRoot.displaced = nil; return end
    end
    if (name == "SetScript" or name == "HookScript") and (Client.script_error or Client.active) then
        local event, callback = ...
        if type(callback) == "function" then
            local ok, result = call_method(object, name, event, checked_script(Client.script_error, callback, event, Client.active), select(3, ...))
            if ok then return result end
            if Client.script_error then pcall(Client.script_error, "ui_setup", result) end
            return nil
        end
    end
    local ok, a, b, c, d, e = call_method(object, name, ...)
    if not ok then return nil end
    return a, b, c, d, e
end

-- Snapshot the original offsets first. Some clients also move children when
-- their parent changes level. GetChildren can return more than five frames.
function Client.order_window(frame, strata, level)
    local frames, levels = {}, {}
    local function collect(owner, old, new)
        local i = #frames + 1
        frames[i], levels[i] = owner, new
        if type(owner.GetChildren) ~= "function" then return end
        for _, child in ipairs({owner:GetChildren()}) do
            if not child.qmRoot and not child.qmOverlay and not Client.method(child, "IsProtected") then
                local current = Client.method(child, "GetFrameLevel") or old + 1
                collect(child, current, new + math_max(1, current - old))
            end
        end
    end
    collect(frame, Client.method(frame, "GetFrameLevel") or 1, level)
    for i, owner in ipairs(frames) do
        if Client.method(owner, "GetFrameStrata") ~= strata then Client.method(owner, "SetFrameStrata", strata) end
        if Client.method(owner, "GetFrameLevel") ~= levels[i] then Client.method(owner, "SetFrameLevel", levels[i]) end
    end
end

function Client.rgb(r, g, b)
    return {r / 255, g / 255, b / 255, 1}
end

-- Pass the channels and any extra arguments without making a new table.
function Client.channels(color, ...)
    return color[1], color[2], color[3], ...
end

local function color_byte(value) return math_floor(value * 255 + 0.5) end

function Client.color_code(color)
    return string.format("|cff%02x%02x%02x", color_byte(color[1]), color_byte(color[2]), color_byte(color[3]))
end

local faces = {
    [400] = [[Interface\AddOns\TigerQuartermaster\Media\QuartermasterSans-Regular.ttf]],
    [500] = [[Interface\AddOns\TigerQuartermaster\Media\QuartermasterSansCondensed-Medium.ttf]],
    [600] = [[Interface\AddOns\TigerQuartermaster\Media\QuartermasterSans-SemiBold.ttf]],
    [700] = [[Interface\AddOns\TigerQuartermaster\Media\QuartermasterSansCondensed-Bold.ttf]],
}
Client.READER_FACE = faces[400]

-- Sets an exact size, because some UI packs give the game's font objects one size.
-- HUD shadow is (1, -1) at 90% black; below 0.80 ground opacity, add crisp OUTLINE (never THICKOUTLINE).
function Client.apply_strategy_font(api, fs, font_name, outline, role, face)
    local ol = outline == true
    if fs._qm_sf_name == font_name and fs._qm_sf_ol == ol
        and fs._qm_sf_size == role.size and fs._qm_sf_weight == role.weight and fs._qm_sf_face == face
    then
        return
    end
    Client.method(fs, "SetFontObject", api[font_name] or api.GameFontHighlightSmall)
    local path = Client.method(fs, "GetFont")
    path = face or path
    -- The addon font has its own file for a heading and for a title.
    if path == Client.READER_FACE then path = faces[role.weight] or path end
    if path then Client.method(fs, "SetFont", path, role.size, ol and "OUTLINE" or "") end
    Client.method(fs, "SetShadowColor", 0, 0, 0, 0.90)
    Client.method(fs, "SetShadowOffset", 1, -1)
    fs._qm_sf_name, fs._qm_sf_ol, fs._qm_sf_size, fs._qm_sf_weight, fs._qm_sf_face = font_name, ol, role.size, role.weight, face
    fs._qm_f_size, fs._qm_hf_path, fs._qm_hud_ol = nil, nil, ol
end

-- Apply HUD text legibility shadow and explicit outline flag (clearing OUTLINE when outline is false).
function Client.apply_hud_shadow(fs, outline)
    if not fs then return end
    local ol = outline == true
    if fs._qm_hud_ol ~= ol then
        local path, size = Client.method(fs, "GetFont")
        if type(path) == "string" and type(size) == "number" then
            Client.method(fs, "SetFont", path, size, ol and "OUTLINE" or "")
            fs._qm_f_size, fs._qm_sf_size, fs._qm_hf_path = nil, nil, nil
        end
        fs._qm_hud_ol = ol
    end
    Client.method(fs, "SetShadowColor", 0, 0, 0, 0.90)
    Client.method(fs, "SetShadowOffset", 1, -1)
end

-- Apply a chosen HUD font face (Quartermaster, game font, or LibSharedMedia-3.0), role size/weight, outline, and shadow.
function Client.apply_hud_font(api, fs, role, face, outline)
    if not fs or not role then return end
    local ol = outline == true
    local use_native = fs.qmNativeScript == true or Client.use_locale_font(api)
    local path = face
    if type(path) ~= "string" or path == "" then
        path = not use_native and (faces[role.weight] or Client.READER_FACE) or nil
    elseif path == Client.READER_FACE then
        path = not use_native and (faces[role.weight] or path) or nil
    end
    if not path then
        path = fs.qmNativeFont or Client.method(fs, "GetFont")
    end
    if fs._qm_hf_path == path and fs._qm_hf_size == role.size and fs._qm_hf_ol == ol then
        return
    end
    if type(path) == "string" and path ~= "" then
        local ok, loaded = call_method(fs, "SetFont", path, role.size, ol and "OUTLINE" or "")
        if not ok or loaded == false then
            local fallback = fs.qmNativeFont or Client.method(fs, "GetFont")
            if type(fallback) == "string" and fallback ~= "" then
                Client.method(fs, "SetFont", fallback, role.size, ol and "OUTLINE" or "")
            end
        end
        fs._qm_f_size, fs._qm_sf_size = nil, nil
    end
    Client.method(fs, "SetShadowColor", 0, 0, 0, 0.90)
    Client.method(fs, "SetShadowOffset", 1, -1)
    fs._qm_hf_path, fs._qm_hf_size, fs._qm_hf_ol, fs._qm_hud_ol = path, role.size, ol, ol
end

local native_locale = {koKR = true, zhCN = true, zhTW = true}

-- The game loads a new font in the background. A label with a set width that is built before the font is there stays
-- blank until the next reload. One label per face at addon start loads them all before the first window is built.
function Client.preload_fonts(api)
    if Client.use_locale_font(api) or not api.UIParent then return end
    local frame = Client.create_frame(api, "Frame", nil, api.UIParent)
    if not frame then return end
    Client.method(frame, "SetPoint", "TOPLEFT", api.UIParent, "TOPLEFT", 0, 0)
    Client.method(frame, "SetSize", 1, 1)
    Client.method(frame, "SetAlpha", 0)
    frame.qmFonts = true
    for _, path in pairs(faces) do
        local fs = Client.method(frame, "CreateFontString", nil, "OVERLAY", Client.resolve_font(api))
        Client.method(fs, "SetFont", path, 13, "")
        Client.method(fs, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 0, 0)
        Client.method(fs, "SetText", "Tiger Team")
    end
    return frame
end

function Client.apply_font(fs, role, selected, skip_same)
    local weight = selected and role.selected or role.weight
    local native = fs.qmNativeScript == true
    if skip_same and fs._qm_f_size == role.size and fs._qm_f_line == role.line
        and fs._qm_f_weight == weight and fs._qm_f_native == native
    then
        return
    end
    local path = Client.method(fs, "GetFont")
    if type(path) ~= "string" then return end
    fs.qmNativeFont = fs.qmNativeFont or path
    local face = not fs.qmNativeScript and faces[weight]
    local ok, loaded
    if face then ok, loaded = call_method(fs, "SetFont", face, role.size, "") end
    if not ok or loaded == false or Client.method(fs, "GetFont") ~= face then
        Client.method(fs, "SetFont", fs.qmNativeFont, role.size, "")
        face = nil
    end
    fs.qmFaceFont, fs.qmTextFont, fs.qmFontSize = face, face, role.size
    if face then
        use_text_font(fs, Client.method(fs, "GetText"))
    end
    Client.method(fs, "SetSpacing", role.line - role.size)
    -- The font objects of the game carry a shadow. On a dark window it only makes the letters soft.
    Client.method(fs, "SetShadowColor", 0, 0, 0, 0)
    fs.line_height, fs.weight = role.line, weight
    fs._qm_f_size, fs._qm_f_line, fs._qm_f_weight, fs._qm_f_native = role.size, role.line, weight, native
    fs._qm_sf_size, fs._qm_hf_path, fs._qm_hud_ol = nil, nil, nil
end

function Client.use_locale_font(api)
    return type(api.GetLocale) == "function" and native_locale[api.GetLocale()]
end

function Client.rotate_label(fs, radians)
    if type(fs.SetRotation) ~= "function" then return false end
    local ok, result = pcall(fs.SetRotation, fs, radians)
    return ok and result ~= false
end

function Client.safe_text_color(font_string, r, g, b, a)
    if font_string and type(font_string.SetTextColor) == "function" then
        pcall(font_string.SetTextColor, font_string, r, g, b, a or 1)
    end
end

function Client.safe_color_texture(frame, layer, r, g, b, a)
    if not frame or type(frame.CreateTexture) ~= "function" then return nil end
    local ok, tex = pcall(frame.CreateTexture, frame, nil, layer or "BACKGROUND")
    if not ok or not tex then return nil end
    local alpha = a or 1
    if type(tex.SetColorTexture) == "function" then
        if pcall(tex.SetColorTexture, tex, r, g, b, alpha) then
            tex._qm_bg_r, tex._qm_bg_g, tex._qm_bg_b, tex._qm_bg_a = r, g, b, alpha
        end
    elseif type(tex.SetTexture) == "function" then
        pcall(tex.SetTexture, tex, r, g, b, alpha)
    end
    return tex
end

function Client.safe_icon_texture(frame, layer)
    if not frame or type(frame.CreateTexture) ~= "function" then return nil end
    local ok, tex = pcall(frame.CreateTexture, frame, nil, layer or "ARTWORK")
    if not ok or not tex then return nil end
    local set = tex.SetTexture
    if type(set) == "function" and type(tex.SetTexCoord) == "function" then
        -- The art of an item or a spell has a rounded frame in the file. The crop leaves a clean square.
        function tex:SetTexture(file, ...)
            if type(file) == "number" or type(file) == "string" and file:find("^Interface\\Icons\\") then self:SetTexCoord(0.08, 0.92, 0.08, 0.92) end
            return set(self, file, ...)
        end
    end
    return tex
end

-- Whether a reload must wait. It fails closed: a client without InCombatLockdown, or one whose call fails, counts as
-- in combat, and the combat check of Client.in_combat (with its UnitAffectingCombat fallback) can block too.
function Client.reload_blocked(api)
    if type(api.InCombatLockdown) ~= "function" then return true end
    local ok, locked = pcall(api.InCombatLockdown)
    if not ok or not Client.accessible_value(api, locked) or locked then return true end
    return Client.in_combat(api)
end

function Client.orders_reload_reason(api)
    local function call(name)
        if type(api[name]) ~= "function" then return nil end
        local ok, value = pcall(api[name])
        return ok and value or nil
    end
    if call("IsInRaid") or (tonumber(call("GetNumRaidMembers")) or 0) > 0 then return "raid" end
    if call("IsInInstance") then return "instance" end
    if Client.reload_blocked(api) then return "combat" end
end

function Client.reload_ui(api)
    if type(api.ReloadUI) ~= "function" then return false end
    return pcall(api.ReloadUI)
end

function Client.now(api)
    if type(api.time) == "function" then
        local ok, ts = pcall(api.time)
        if ok and Client.readable_number(api, ts) then return ts end
    end
    return 0
end

function Client.monotonic(api)
    if type(api.GetTime) == "function" then
        local ok, value = pcall(api.GetTime)
        if ok and Client.readable_number(api, value) then return value end
    end
end

function Client.uptime(api)
    return Client.monotonic(api) or Client.now(api)
end

-- True when the game shows a 24-hour clock (the "timeMgrUseMilitaryTime" setting). A client without the setting gets 24 h.
function Client.use_24h(api)
    if type(api.GetCVar) ~= "function" then return true end
    local ok, value = pcall(api.GetCVar, "timeMgrUseMilitaryTime")
    return not ok or value ~= "0"
end

-- The one clock helper: the time of a stamp in the clock setting of the player, "20:00" or "8:00 PM". Empty when unknown.
function Client.format_clock(api, ts)
    if type(ts) ~= "number" or ts <= 0 or type(api.date) ~= "function" then return "" end
    local ok, text = pcall(api.date, Client.use_24h(api) and "%H:%M" or "%I:%M %p", ts)
    if ok and Client.readable_string(api, text) then return (text:gsub("^0(%d)", "%1")) end
    return ""
end

-- The time of an event in the clock of the player: "Sun Dec 06  7:30 PM". The plain number when the client cannot format.
function Client.format_when(api, ts)
    if type(ts) ~= "number" or ts <= 0 then return "" end
    if type(api.date) == "function" then
        local ok, text = pcall(api.date, Client.use_24h(api) and "%a %b %d  %H:%M" or "%a %b %d  %I:%M %p", ts)
        if ok and type(text) == "string" and text ~= "" then return (text:gsub("  0(%d)", "  %1")) end
    end
    return tostring(math.floor(ts))
end

-- The day of a time in the clock of the player: "Dec 9", or "Wed Dec 9" with the weekday. No zero before a day.
function Client.format_day(api, ts, weekday)
    if type(ts) ~= "number" or ts <= 0 then return "" end
    if type(api.date) == "function" then
        local ok, text = pcall(api.date, weekday and "%a %b %d" or "%b %d", ts)
        if ok and type(text) == "string" and text ~= "" then return (text:gsub(" 0(%d)", " %1")) end
    end
    return ""
end

local function item_info_fn(api)
    if type(api.GetItemInfo) == "function" then return api.GetItemInfo end
    if type(api.C_Item) == "table" and type(api.C_Item.GetItemInfo) == "function" then return api.C_Item.GetItemInfo end
    return nil
end

local function item_info_instant_fn(api)
    if type(api.GetItemInfoInstant) == "function" then return api.GetItemInfoInstant end
    if type(api.C_Item) == "table" and type(api.C_Item.GetItemInfoInstant) == "function" then return api.C_Item.GetItemInfoInstant end
    return nil
end

local function item_icon_fn(api)
    if type(api.GetItemIcon) == "function" then return api.GetItemIcon end
    if type(api.C_Item) == "table" and type(api.C_Item.GetItemIconByID) == "function" then return api.C_Item.GetItemIconByID end
    return nil
end

-- A reload ends the run. Only a shared run can add counts to an error report.
-- qa is the run in progress. qa_done holds the frozen result of the last stopped run.
local qa, qa_done

local function hidden()
    if qa then qa.restricted = qa.restricted + 1 end
    return false
end

local function accessible_value(api, value)
    if type(api) == "table" then
        if type(api.issecretvalue) == "function" then
            local ok, secret = pcall(api.issecretvalue, value)
            if not ok or secret then return hidden() end
        end
        if type(api.canaccessvalue) == "function" then
            local ok, allowed = pcall(api.canaccessvalue, value)
            if not ok or not allowed then return hidden() end
        end
    end
    return true
end

local function readable_string(api, value)
    return type(value) == "string" and accessible_value(api, value)
end

local function finite_number(value)
    return (value <= 0 or value > 0) and (value - value) == 0
end

local function readable_number(api, value)
    if type(value) ~= "number" or not accessible_value(api, value) then return false end
    local ok, usable = pcall(finite_number, value)
    return ok and usable == true
end

local function parsed_number(api, value)
    if readable_number(api, value) then return value end
    if readable_string(api, value) then
        local num = tonumber(value)
        if readable_number(api, num) then return num end
    end
    return nil
end

local function realm_name(api)
    if type(api.GetNormalizedRealmName) == "function" then
        local ok, norm = pcall(api.GetNormalizedRealmName)
        if ok and readable_string(api, norm) and norm ~= "" then return norm end
    end
    if type(api.GetRealmName) == "function" then
        local ok, raw = pcall(api.GetRealmName)
        if ok and readable_string(api, raw) and raw ~= "" then return raw end
    end
    return nil
end

local function normalize_realm(value)
    if type(value) ~= "string" or value == "" then return "" end
    return (value:gsub("[%s%-']+", ""):lower())
end

local function matches_local_player(name, player_key, local_realm_key)
    local trimmed = name:match("^%s*(.-)%s*$")
    local dash = sfind(trimmed, "-", 1, true)
    if not dash then return slower(trimmed) == player_key end
    local base = trimmed:sub(1, dash - 1):match("^%s*(.-)%s*$")
    local realm = trimmed:sub(dash + 1):match("^%s*(.-)%s*$")
    if realm == "" then return slower(trimmed) == player_key end
    if slower(base) ~= player_key then return false end
    return local_realm_key ~= "" and normalize_realm(realm) == local_realm_key
end

-- The game can hide a value. RaidTools asks through these before it compares, keys, joins or counts with one.
Client.accessible_value = accessible_value
Client.readable_string, Client.readable_number = readable_string, readable_number

local QA_STALL = 0.1 -- seconds between two frames
local QA_SLOW = 5 -- milliseconds inside one addon handler

-- Total Lua memory in KB (all addons). The game counts it without a full collection.
local function qa_kb(api)
    if type(api.collectgarbage) ~= "function" then return nil end
    local ok, kb = pcall(api.collectgarbage, "count")
    return ok and readable_number(api, kb) and kb or nil
end

local function qa_ms(api)
    if type(api.debugprofilestop) ~= "function" then return nil end
    local ok, ms = pcall(api.debugprofilestop)
    return ok and readable_number(api, ms) and ms or nil
end

local function elapsed_clock(api)
    return Client.monotonic(api) or Client.now(api)
end

function Client.qa_running() return qa ~= nil end

function Client.qa_start(api)
    if not allow_active(api, Client.active) then return end
    local kb = qa_kb(api)
    qa_done = nil
    qa = {
        t0 = elapsed_clock(api), frames = 0, stalls = 0, frame_max = 0, events = 0, slow = 0, slow_max = 0,
        restricted = 0, msgs_in = 0, msgs_out = 0, timed = qa_ms(api) ~= nil, kb0 = kb, kb1 = kb, kb_high = kb,
    }
end

local function sample_memory(api)
    local kb = qa_kb(api)
    if kb then
        qa.kb1 = kb
        qa.kb_high = math.max(kb, qa.kb_high or 0)
    end
end

function Client.qa_stop(api)
    if not qa then return end
    sample_memory(api)
    qa.t1 = elapsed_clock(api)
    qa_done, qa = qa, nil
end

function Client.qa_reset() qa, qa_done = nil, nil end

-- One call per game frame while QA runs.
local function qa_frame(elapsed)
    qa.frames = qa.frames + 1
    if elapsed > QA_STALL then qa.stalls = qa.stalls + 1 end
    if elapsed > qa.frame_max then qa.frame_max = elapsed end
end

-- Wraps one addon handler. Returns the start time, or -1 when the game has no timer.
local function qa_begin(api, event, prefix)
    qa.events = qa.events + 1
    if event == "CHAT_MSG_ADDON" and readable_string(api, prefix) and prefix:sub(1, 7) == "TigerQM" then
        qa.msgs_in = qa.msgs_in + 1
    end
    return qa_ms(api) or -1
end

local function qa_end(api, event, started)
    local run = qa
    if not run then return end
    if event == "tick" then sample_memory(api) end
    local ms = started >= 0 and qa_ms(api)
    if not ms then return end
    ms = ms - started
    if ms > QA_SLOW then
        run.slow = run.slow + 1
        if ms > run.slow_max then run.slow_max, run.slow_event = ms, event end
    end
end

-- RaidTools needs at most five fields (the fifth is encounter success). Drop the
-- extra chat fields before the protected call would have to pack them in a table.
function Client.bind_raid_events(api, frame, callback, on_inactive_combat)
    local handler = Client.script_error
    local active = Client.active
    local dispatch = handler and checked_script(handler, callback, "OnEvent") or callback
    local ok, err = call_method(frame, "SetScript", "OnEvent", function(self, event, a, b, c, d, e)
        if not allow_active(api, active) then
            if (event == "PLAYER_REGEN_DISABLED" or event == "PLAYER_REGEN_ENABLED") and on_inactive_combat then
                pcall(on_inactive_combat, event)
            end
            return
        end
        if not qa then return dispatch(self, event, a, b, c, d, e) end
        local started = qa_begin(api, event)
        dispatch(self, event, a, b, c, d, e)
        qa_end(api, event, started)
    end)
    if not ok and handler then pcall(handler, "ui_setup", err) end
    return ok
end

function Client.register_event(frame, event)
    local ok, result = call_method(frame, "RegisterEvent", event)
    return ok and result ~= false
end

function Client.qa_snapshot(api)
    if qa then sample_memory(api) end
    local run = qa or qa_done
    if not run then return nil end
    local function whole(n) return n and math.max(0, math.floor(n)) or 0 end
    return {
        running = qa and 1 or 0,
        seconds = whole((run.t1 or elapsed_clock(api)) - run.t0),
        frames = run.frames, stalls = run.stalls, frame_max_ms = whole(run.frame_max * 1000),
        events = run.events, slow_events = run.slow, slow_max_ms = whole(run.slow_max),
        restricted = run.restricted, messages_in = run.msgs_in, messages_out = run.msgs_out,
        memory_start_kb = whole(run.kb0), memory_end_kb = whole(run.kb1), memory_high_kb = whole(run.kb_high),
    }
end

-- One chat line for the player who ran /qm qa. The slowest event name stays here, out of the snapshot.
function Client.qa_summary(api)
    local snap, run = Client.qa_snapshot(api), qa or qa_done
    if not snap then return "QA has not run. Start it with /qm qa start." end
    local slow = run.timed and (snap.slow_events .. " slow (worst " .. snap.slow_max_ms .. " ms"
        .. (run.slow_event and (" " .. run.slow_event) or "") .. ")") or "slow timer off"
    local memory = run.kb0 and (snap.memory_start_kb .. " to " .. snap.memory_end_kb .. " KB, high " .. snap.memory_high_kb)
        or "off"
    return string.format("QA %s %s %s, %ds, %d frames, %d stalls (worst %d ms), %d events, %s, %d messages in, %d out, %d hidden values, total Lua memory %s (all addons).",
        snap.running == 1 and "running" or "stopped", Client.ADDON_VERSION, Client.UPDATE_VERSION and "release" or "dev", snap.seconds, snap.frames, snap.stalls, snap.frame_max_ms,
        snap.events, slow, snap.messages_in, snap.messages_out, snap.restricted, memory)
end

-- The name of a unit as the roster writes it. With no realm name known, a second value of UnitName is the second
-- word of a two-word name (Forever). Nil when the client gives no readable name.
function Client.ready_name(api, unit)
    if type(api.UnitName) ~= "function" then return nil end
    local ok, name, second = pcall(api.UnitName, unit)
    if not ok or not readable_string(api, name) or name == "" then return nil end
    if not realm_name(api) and readable_string(api, second) and second ~= ""
        and not name:find("%s") and not name:find("-", 1, true)
    then
        return name .. " " .. second
    end
    return Rule.strip_realm(name)
end

function Client.player_name(api)
    return Client.ready_name(api, "player") or ""
end

function Client.target_name(api)
    if type(api.UnitName) == "function" then
        local ok, name = pcall(api.UnitName, "target")
        if ok and readable_string(api, name) then
            return name
        end
    end
    return ""
end

function Client.npc_name(api)
    if type(api.UnitName) == "function" then
        local ok, name = pcall(api.UnitName, "npc")
        if ok and readable_string(api, name) and name ~= "" then
            return Rule.strip_realm(name)
        end
    end
    return ""
end

function Client.get_item_icon(api, item_id, item_name)
    local icon_fn = item_icon_fn(api)
    if icon_fn and item_id then
        local ok, icon = pcall(icon_fn, item_id)
        if ok and accessible_value(api, icon) and icon then return icon end
    end
    local instant_fn = item_info_instant_fn(api)
    if instant_fn and (item_id or item_name) then
        local ok, _, _, _, _, icon = pcall(instant_fn, item_id or item_name)
        if ok and accessible_value(api, icon) and icon then return icon end
    end
    local info_fn = item_info_fn(api)
    if info_fn and (item_id or item_name) then
        local ok, _, _, _, _, _, _, _, _, _, icon = pcall(info_fn, item_id or item_name)
        if ok and accessible_value(api, icon) and icon then return icon end
    end
    return nil
end

function Client.get_item_quality(api, item_id, item_name)
    local info_fn = item_info_fn(api)
    if info_fn and (item_id or item_name) then
        local ok, _, _, quality = pcall(info_fn, item_id or item_name)
        if ok and readable_number(api, quality) then return quality end
    end
    return nil
end

function Client.get_recipe_icon(api, recipe)
    if type(recipe) ~= "table" then return nil end
    if recipe.item_id or recipe.item_name then
        local icon = Client.get_item_icon(api, recipe.item_id, recipe.item_name)
        if icon then return icon end
    end
    if recipe.recipe_id then
        local c_spell = type(api.C_Spell) == "table" and api.C_Spell or nil
        if c_spell and type(c_spell.GetSpellTexture) == "function" then
            local ok, icon = pcall(c_spell.GetSpellTexture, recipe.recipe_id)
            if ok and accessible_value(api, icon) and icon then return icon end
        end
        if type(api.GetSpellTexture) == "function" then
            local ok, icon = pcall(api.GetSpellTexture, recipe.recipe_id)
            if ok and accessible_value(api, icon) and icon then return icon end
        end
    end
    return nil
end

-- A tooltip that stands beside a frame, 4 px right of it, so it does not cover the panel that the player reads.
local function own_tooltip(tip, owner, beside)
    if not beside then
        pcall(tip.SetOwner, tip, owner, "ANCHOR_RIGHT")
        return
    end
    pcall(tip.SetOwner, tip, owner, "ANCHOR_NONE")
    pcall(tip.ClearAllPoints, tip)
    pcall(tip.SetPoint, tip, "TOPLEFT", beside, "TOPRIGHT", 4, 0)
end

function Client.show_recipe_tooltip(api, owner, recipe, profession_label, beside)
    if type(recipe) ~= "table" then return end
    if recipe.item_id and recipe.item_id > 0 then
        Client.show_item_tooltip(api, owner, recipe.item_id, beside)
        return
    end
    local tip = api.GameTooltip
    if type(tip) ~= "table" or type(tip.SetOwner) ~= "function" then return end
    own_tooltip(tip, owner, beside)
    local loaded = false
    if recipe.recipe_id and recipe.recipe_id > 0 then
        if type(tip.SetSpellByID) == "function" then
            loaded = pcall(tip.SetSpellByID, tip, recipe.recipe_id)
        elseif type(tip.SetHyperlink) == "function" then
            loaded = pcall(tip.SetHyperlink, tip, "spell:" .. tostring(recipe.recipe_id))
        end
    end
    if not loaded and type(tip.SetText) == "function" then
        pcall(tip.SetText, tip, recipe.recipe_name or "", 0.96, 0.90, 0.72)
        if type(tip.AddLine) == "function" then
            if profession_label and profession_label ~= "" then
                local sub = profession_label
                if recipe.category and recipe.category ~= "" then sub = sub .. " / " .. recipe.category end
                pcall(tip.AddLine, tip, sub, 0.74, 0.78, 0.84)
            end
        end
    end
    if type(tip.Show) == "function" then
        pcall(tip.Show, tip)
    end
end

local function request_item_data(api, item_id)
    if not item_id or item_id <= 0 then return end
    local c_item = type(api.C_Item) == "table" and api.C_Item or nil
    if c_item and type(c_item.RequestLoadItemDataByID) == "function" then
        pcall(c_item.RequestLoadItemDataByID, item_id)
    end
end

local function item_name_and_quality(api, item_id)
    if not item_id or item_id <= 0 then return nil, nil end
    local info_fn = item_info_fn(api)
    if info_fn then
        local ok, name, _, quality = pcall(info_fn, item_id)
        if ok and readable_string(api, name) and name ~= "" then
            return name, readable_number(api, quality) and quality or nil
        end
    end
    local c_item = type(api.C_Item) == "table" and api.C_Item or nil
    if c_item and type(c_item.GetItemNameByID) == "function" then
        local ok, name = pcall(c_item.GetItemNameByID, item_id)
        if ok and readable_string(api, name) and name ~= "" then return name, nil end
    end
    request_item_data(api, item_id)
    return nil, nil
end

function Client.get_recipe_reagents(api, recipe_id)
    if type(recipe_id) ~= "number" or recipe_id <= 0 then return nil end
    local modern = type(api.C_TradeSkillUI) == "table" and api.C_TradeSkillUI or nil
    if not modern then return nil end

    -- Dragonflight / TWW / Forever 16001 schematic API.
    if type(modern.GetRecipeSchematic) == "function" then
        local ok, schematic = pcall(modern.GetRecipeSchematic, recipe_id, false)
        if ok and accessible_value(api, schematic) and type(schematic) == "table"
            and accessible_value(api, schematic.reagentSlotSchematics) and type(schematic.reagentSlotSchematics) == "table" then
            local basic_type = type(api.Enum) == "table" and type(api.Enum.CraftingReagentType) == "table"
                and api.Enum.CraftingReagentType.Basic or 1
            local list = {}
            for _, slot in ipairs(schematic.reagentSlotSchematics) do
                if not accessible_value(api, slot) then return nil end
                if type(slot) == "table" then
                    if not accessible_value(api, slot.quantityRequired) or not accessible_value(api, slot.required)
                        or not accessible_value(api, slot.reagentType) or not accessible_value(api, slot.reagents)
                        or not accessible_value(api, slot.slotInfo) then return nil end
                    local qty = tonumber(slot.quantityRequired) or 0
                    local is_req = slot.required == true
                        or (slot.required == nil and (slot.reagentType == nil or slot.reagentType == basic_type))
                    if is_req and qty > 0 then
                        local first = type(slot.reagents) == "table" and slot.reagents[1] or nil
                        if not accessible_value(api, first) or (type(first) == "table" and not accessible_value(api, first.itemID))
                            or (type(slot.slotInfo) == "table" and not accessible_value(api, slot.slotInfo.slotText)) then return nil end
                        local item_id = type(first) == "table" and tonumber(first.itemID) or nil
                        local name, quality = item_name_and_quality(api, item_id)
                        local fallback_name = type(slot.slotInfo) == "table" and slot.slotInfo.slotText or nil
                        local icon = item_id and Client.get_item_icon(api, item_id, name) or nil
                        list[#list + 1] = {
                            item_id = item_id,
                            name = name or fallback_name or (item_id and ("Item #" .. tostring(item_id)) or "Reagent"),
                            count = qty,
                            icon = icon,
                            quality = quality,
                        }
                    end
                end
            end
            if #list > 0 then return list end
        end
    end

    -- Legacy C_TradeSkillUI reagent list fallback.
    if type(modern.GetRecipeNumReagents) == "function" and type(modern.GetRecipeReagentInfo) == "function" then
        local ok_n, count = pcall(modern.GetRecipeNumReagents, recipe_id)
        if ok_n and readable_number(api, count) and count > 0 and count <= 32 then
            local list = {}
            for i = 1, count do
                local ok_r, name, texture, req_count = pcall(modern.GetRecipeReagentInfo, recipe_id, i)
                if ok_r and readable_number(api, req_count) and req_count > 0 and accessible_value(api, name) and accessible_value(api, texture) then
                    local item_id, link_name
                    if type(modern.GetRecipeReagentItemLink) == "function" then
                        local ok_l, link = pcall(modern.GetRecipeReagentItemLink, recipe_id, i)
                        if ok_l and readable_string(api, link) then
                            item_id, link_name = Client.parse_item_link(link)
                        end
                    end
                    local resolved_name, quality = item_name_and_quality(api, item_id)
                    list[#list + 1] = {
                        item_id = item_id,
                        name = resolved_name or (type(name) == "string" and name ~= "" and name) or link_name or "Reagent",
                        count = req_count,
                        icon = texture or (item_id and Client.get_item_icon(api, item_id, resolved_name) or nil),
                        quality = quality,
                    }
                end
            end
            if #list > 0 then return list end
        end
    end
    return nil
end

function Client.player_class(api)
    if type(api.UnitClass) == "function" then
        local ok, _, class_file = pcall(api.UnitClass, "player")
        if ok and readable_string(api, class_file) and class_file ~= "" then
            return class_file:upper()
        end
    end
    return ""
end

-- The cursor in the units of a frame's own scale, or nil when the game gives no position.
function Client.cursor_position(api, frame)
    if type(api.GetCursorPosition) ~= "function" then return nil end
    local ok, x, y = pcall(api.GetCursorPosition)
    if not ok or type(x) ~= "number" or type(y) ~= "number" then return nil end
    local scale = Client.method(frame, "GetEffectiveScale")
    if type(scale) ~= "number" or scale <= 0 then scale = 1 end
    return x / scale, y / scale
end

-- True only when the game says the cursor is over the frame. A client without IsMouseOver says false.
function Client.mouse_over(frame)
    return Client.method(frame, "IsMouseOver") == true
end

-- Whether the left mouse button is held down, or nil when the client lacks IsMouseButtonDown.
function Client.left_mouse_down(api)
    if type(api.IsMouseButtonDown) ~= "function" then return nil end
    local ok, down = pcall(api.IsMouseButtonDown, "LeftButton")
    if not ok or not accessible_value(api, down) then return false end
    return down == true or down == 1
end

function Client.before_lockdown(api)
    if type(api.InCombatLockdown) ~= "function" then return false end
    local ok, locked = pcall(api.InCombatLockdown)
    return ok and accessible_value(api, locked) and locked == false
end

function Client.combat_state(api)
    local known = false
    if type(api.InCombatLockdown) == "function" then
        local ok, locked = pcall(api.InCombatLockdown)
        if not ok or not accessible_value(api, locked) or locked then return true end
        known = ok
    end
    if type(api.UnitAffectingCombat) == "function" then
        local ok, active = pcall(api.UnitAffectingCombat, "player")
        if ok and not accessible_value(api, active) then return true end
        if ok and active then return true end
        known = known or ok
    end
    if known then return false end
end

function Client.in_combat(api)
    return Client.combat_state(api) == true
end

-- Reads item type, equip slot, and icon for class usability filtering.
-- Returns nil while item data is still loading so the caller can wait up to 1.5 s.
function Client.read_item_usability_info(api, item_id, item_name)
    local query = item_id or item_name
    if not query then return {} end
    local info_fn = item_info_fn(api)
    if info_fn then
        local ok, name, link, quality, _, _, item_type, item_sub_type, _, equip_loc, icon, _, class_id, subclass_id =
            pcall(info_fn, query)
        if not ok or name == nil then
            return nil
        end
        return {
            name = name,
            link = link,
            quality = readable_number(api, quality) and quality or nil,
            item_type = item_type,
            item_sub_type = item_sub_type,
            equip_loc = equip_loc,
            icon = icon,
            class_id = class_id,
            subclass_id = subclass_id,
        }
    end
    local instant_fn = item_info_instant_fn(api)
    if instant_fn then
        local ok, _, item_type, item_sub_type, equip_loc, icon, class_id, subclass_id =
            pcall(instant_fn, query)
        if ok and equip_loc ~= nil then
            return {
                item_type = item_type,
                item_sub_type = item_sub_type,
                equip_loc = equip_loc,
                icon = icon,
                class_id = class_id,
                subclass_id = subclass_id,
            }
        end
    end
    return {}
end

function Client.is_item_multi_slot(api, item_id, item_name)
    local query = item_id or item_name
    if not query then return false end
    local equip_loc = nil
    local instant_fn = item_info_instant_fn(api)
    if instant_fn then
        local ok, _, _, _, loc = pcall(instant_fn, query)
        if ok and type(loc) == "string" and loc ~= "" then
            equip_loc = loc
        end
    end
    if not equip_loc then
        local info_fn = item_info_fn(api)
        if info_fn then
            local ok, _, _, _, _, _, _, _, _, loc = pcall(info_fn, query)
            if ok and type(loc) == "string" and loc ~= "" then
                equip_loc = loc
            end
        end
    end
    local unique = api.C_Item and api.C_Item.GetItemUniquenessByID
    if item_id and type(unique) == "function" then
        local ok, limited = pcall(unique, item_id)
        if ok and accessible_value(api, limited) then
            return Rule.is_multi_slot_equip_loc(equip_loc, limited)
        end
    end
    return Rule.is_multi_slot_equip_loc(equip_loc, false)
end

local equip_slots = {
    HEAD = {1}, NECK = {2}, SHOULDER = {3}, BODY = {4}, CHEST = {5}, ROBE = {5}, WAIST = {6},
    LEGS = {7}, FEET = {8}, WRIST = {9}, HAND = {10}, FINGER = {11, 12}, TRINKET = {13, 14},
    CLOAK = {15}, WEAPON = {16, 17}, ["2HWEAPON"] = {16}, WEAPONMAINHAND = {16},
    WEAPONOFFHAND = {17}, SHIELD = {17}, HOLDABLE = {17}, RANGED = {18}, RANGEDRIGHT = {18},
    THROWN = {18}, RELIC = {18}, TABARD = {19},
}
local slot_names = {"Head", "Neck", "Shoulder", "Shirt", "Chest", "Waist", "Legs", "Feet", "Wrist", "Hands",
    "Ring 1", "Ring 2", "Trinket 1", "Trinket 2", "Back", "Main hand", "Off hand", "Ranged", "Tabard"}

local function worn_items(api, tip, item)
    local info = item_info_fn(api)
    if not info or type(api.GetInventoryItemLink) ~= "function" then return end
    local ok, _, _, _, _, _, _, _, _, location = pcall(info, item)
    if not ok or not readable_string(api, location) then return end
    for _, slot in ipairs(equip_slots[location:match("^INVTYPE_(.+)$")] or {}) do
        local read, link = pcall(api.GetInventoryItemLink, "player", slot)
        if read and accessible_value(api, link) then
            local label = slot_names[slot] .. "  "
            if link == nil then
                local known, id = pcall(api.GetInventoryItemID, "player", slot)
                if known and accessible_value(api, id) and not id then Client.method(tip, "AddLine", label .. "Empty") end
            elseif type(link) == "string" then
                local found, name, _, _, level = pcall(info, link)
                if found and readable_string(api, name) then
                    local ilvl = accessible_value(api, level) and type(level) == "number" and ("  ilvl " .. level) or ""
                    Client.method(tip, "AddLine", label .. name .. ilvl)
                end
            end
        end
    end
end

local function compare_item(api, tip)
    if type(api.IsShiftKeyDown) ~= "function" or type(api.GameTooltip_ShowCompareItem) ~= "function" then return end
    local ok, shift = pcall(api.IsShiftKeyDown)
    if not ok or not accessible_value(api, shift) then return end
    if shift then
        pcall(api.GameTooltip_ShowCompareItem, tip)
    else
        Client.method(api.ShoppingTooltip1, "Hide")
        Client.method(api.ShoppingTooltip2, "Hide")
    end
end

local compare_watch
function Client.show_item_tooltip(api, owner, link_or_id, beside, claim)
    local tip = api.GameTooltip
    if type(tip) ~= "table" or type(tip.SetOwner) ~= "function" then return end
    if not accessible_value(api, link_or_id) then return end
    own_tooltip(tip, owner, beside)
    if type(tip.SetHyperlink) == "function" then
        if type(link_or_id) == "string" and link_or_id:find("|Hitem:", 1, true) then
            pcall(tip.SetHyperlink, tip, link_or_id)
        elseif type(link_or_id) == "number" and link_or_id > 0 then
            pcall(tip.SetHyperlink, tip, "item:" .. tostring(link_or_id))
        end
    end
    if claim then worn_items(api, tip, link_or_id) end
    Client.method(tip, "Show")
    compare_item(api, tip)
    compare_watch = compare_watch or Client.create_frame(api, "Frame", nil, api.UIParent)
    Client.method(compare_watch, "SetScript", "OnEvent", function(self, _, key)
        local current = Client.method(tip, "GetOwner")
        if not accessible_value(api, current) or current ~= owner or not Client.method(tip, "IsShown") then
            Client.method(self, "UnregisterEvent", "MODIFIER_STATE_CHANGED")
        elseif readable_string(api, key) and (key == "LSHIFT" or key == "RSHIFT") then
            compare_item(api, tip)
        end
    end)
    Client.method(compare_watch, "RegisterEvent", "MODIFIER_STATE_CHANGED")
end

function Client.hide_item_tooltip(api)
    Client.method(compare_watch, "UnregisterEvent", "MODIFIER_STATE_CHANGED")
    local tip = api.GameTooltip
    if type(tip) == "table" and type(tip.Hide) == "function" then
        pcall(tip.Hide, tip)
    end
end

function Client.parse_item_link(link)
    if type(link) ~= "string" then return nil, nil end
    local id_str = link:match("|Hitem:(%d+)")
    local name = link:match("|h%[([^%]]+)%]|h") or link:match("%[([^%]]+)%]")
    return tonumber(id_str), name
end

function Client.parse_loot_message(api, message)
    if not readable_string(api, message) or message == "" then return nil end
    local item_id, item_name = Client.parse_item_link(message)
    if not item_name or item_name == "" then return nil end

    local recipient = nil
    if message:match("^You receive loot:") then
        recipient = Client.player_name(api)
    else
        local who = message:match("^(.-)%s+receives loot:")
        if who and who ~= "" then
            recipient = Rule.strip_realm(who)
        end
    end
    if not recipient or recipient == "" then return nil end
    return {
        item_id = item_id,
        name = item_name,
        to = recipient,
    }
end

function Client.read_trade_item(api, slot)
    if type(api.GetTradePlayerItemLink) == "function" then
        local ok, link = pcall(api.GetTradePlayerItemLink, slot)
        if ok and readable_string(api, link) and link ~= "" then
            local id, name = Client.parse_item_link(link)
            if name then return { item_id = id, name = name } end
        end
    end
    if type(api.GetTradePlayerItemInfo) == "function" then
        local ok, name = pcall(api.GetTradePlayerItemInfo, slot)
        if ok and readable_string(api, name) and name ~= "" then
            return { item_id = nil, name = name }
        end
    end
    return nil
end

local LOOT_METHOD_BY_ENUM = {
    [0] = "freeforall",
    [1] = "roundrobin",
    [2] = "master",
    [3] = "group",
    [4] = "needbeforegreed",
    [5] = "personalloot",
}

local function normalize_loot_method(api, raw)
    if type(raw) == "string" then return raw end
    if type(raw) ~= "number" then return nil end
    local enum_tbl = type(api.Enum) == "table" and type(api.Enum.LootMethod) == "table" and api.Enum.LootMethod or nil
    if enum_tbl and enum_tbl.Masterlooter == raw then return "master" end
    return LOOT_METHOD_BY_ENUM[raw]
end

local function read_loot_method(api)
    local fn = type(api.GetLootMethod) == "function" and api.GetLootMethod
        or (type(api.C_PartyInfo) == "table" and type(api.C_PartyInfo.GetLootMethod) == "function" and api.C_PartyInfo.GetLootMethod)
        or nil
    if not fn then return nil, nil, nil end
    local ok, raw_method, party_id, raid_id = pcall(fn)
    if not ok then return nil, nil, nil end
    if not accessible_value(api, raw_method) or not accessible_value(api, party_id)
        or not accessible_value(api, raid_id) then return nil, nil, nil, true end
    return normalize_loot_method(api, raw_method), party_id, raid_id
end

local RAID_UNITS = {}
for i = 1, 40 do RAID_UNITS[i] = "raid" .. i end

local function no_raid(name, realm)
    return false, {}, {
        in_raid = false, self_name = name, self_rank = 0, self_realm = realm,
        master_looter_online = false, raid_leader_online = false, self_is_lm = false,
        member_ranks = {}, member_online = {}, member_realms = {},
    }
end

local roster_snap = setmetatable({}, { __mode = "k" })

local ROSTER_INVALIDATE_EVENTS = {
    ADDON_LOADED = true,
    PLAYER_LOGIN = true,
    PLAYER_ENTERING_WORLD = true,
    GROUP_ROSTER_UPDATE = true,
    RAID_ROSTER_UPDATE = true,
    UNIT_CONNECTION = true,
    PARTY_LOOT_METHOD_CHANGED = true,
    ZONE_CHANGED_NEW_AREA = true,
    GUILD_ROSTER_UPDATE = true,
    PLAYER_GUILD_UPDATE = true,
}

function Client.invalidate_roster(api)
    if type(api) == "table" then roster_snap[api] = nil end
end

function Client.read_roster(api)
    if not allow_active(api, Client.active) then return no_raid("") end
    local in_raid = false
    if type(api.IsInRaid) == "function" then
        local ok, flag = pcall(api.IsInRaid)
        if ok and accessible_value(api, flag) and flag then in_raid = true end
    end
    local self_name = Client.player_name(api)
    local cur_realm = realm_name(api)
    if not in_raid then
        roster_snap[api] = nil
        return no_raid(self_name, cur_realm)
    end

    local count = 0
    if type(api.GetNumGroupMembers) == "function" then
        local ok, n = pcall(api.GetNumGroupMembers)
        if ok and readable_number(api, n) then count = n end
    end

    local loot_method, master_party_id, master_raid_id, hidden_owner = read_loot_method(api)

    local cached = roster_snap[api]
    if cached and cached.count == count and cached.loot_method == loot_method
        and cached.master_party_id == master_party_id and cached.master_raid_id == master_raid_id
        and cached.hidden_owner == hidden_owner and cached.self_name == self_name
        and cached.self_realm == cur_realm and type(api.GetRaidRosterInfo) == "function"
    then
        local same = true
        local cm, cr, cml = cached.members, cached.raw_names, cached.raw_ml
        local mi = 0
        for i = 1, count do
            local ok, name, rank, subgroup, _, _, class_file, zone, online, is_dead, role, is_ml = pcall(api.GetRaidRosterInfo, i)
            local name_ok = ok and accessible_value(api, name)
            local owner_ok = ok and accessible_value(api, is_ml)
            if not name_ok or not owner_ok then
                if not cached.any_hidden then same = false; break end
            end
            if name_ok and type(name) == "string" and name ~= "" then
                mi = mi + 1
                local m = cm[mi]
                if not m or cr[mi] ~= name then same = false; break end
                local is_online = accessible_value(api, online) and online ~= false and online ~= nil
                local num_rank = parsed_number(api, rank) or 0
                local num_sub = parsed_number(api, subgroup)
                local dead = accessible_value(api, is_dead) and (is_dead == true or is_dead == 1)
                local cf = readable_string(api, class_file) and class_file or "UNKNOWN"
                local zn = readable_string(api, zone) and zone or ""
                local rl = readable_string(api, role) and role or nil
                local ml_flag = owner_ok and (is_ml == true or is_ml == 1) or false
                local gr = Client.unit_group_role(api, RAID_UNITS[i] or ("raid" .. i))
                if m.index ~= i or m.rank ~= num_rank or m.subgroup ~= num_sub or m.online ~= is_online
                    or m.dead ~= dead or m.class ~= cf or m.zone ~= zn or m.role ~= rl
                    or m.group_role ~= gr or cml[mi] ~= ml_flag
                then
                    same = false; break
                end
            end
        end
        if same and mi == #cm then
            return true, cm, cached.info
        end
    end

    local members = {}
    local raw_names = {}
    local raw_ml = {}
    local any_hidden = hidden_owner
    local member_ranks = {}
    local member_online = {}
    local member_realms = {}
    local master_looter = nil
    local master_looter_raw = nil
    local master_looter_online = false
    local raid_leader = nil
    local raid_leader_raw = nil
    local raid_leader_online = false
    local self_rank = 0
    local self_key = Rule.lower_trim(self_name)
    local self_realm_key = normalize_realm(cur_realm)

    if type(api.GetRaidRosterInfo) == "function" then
        for i = 1, count do
            local ok, name, rank, subgroup, _, _, class_file, zone, online, is_dead, role, is_ml = pcall(api.GetRaidRosterInfo, i)
            local name_ok = ok and accessible_value(api, name)
            local owner_ok = ok and accessible_value(api, is_ml)
            if not name_ok or not owner_ok then hidden_owner = true; any_hidden = true end
            if name_ok and type(name) == "string" and name ~= "" then
                local clean = Rule.strip_realm(name)
                local key = Rule.lower_trim(clean)
                local is_online = accessible_value(api, online) and online ~= false and online ~= nil
                local num_rank = parsed_number(api, rank) or 0
                local ml_flag = owner_ok and (is_ml == true or is_ml == 1) or false
                local idx = #members + 1
                raw_names[idx] = name
                raw_ml[idx] = ml_flag
                local realm = name:find("-", 1, true) and name:match("%-([^%s%-]+)%s*$") or nil
                members[idx] = {
                    name = clean,
                    class = readable_string(api, class_file) and class_file or "UNKNOWN",
                    online = is_online,
                    zone = readable_string(api, zone) and zone or "",
                    dead = accessible_value(api, is_dead) and (is_dead == true or is_dead == 1),
                    role = readable_string(api, role) and role or nil,
                    group_role = Client.unit_group_role(api, RAID_UNITS[i] or ("raid" .. i)),
                    index = i, subgroup = parsed_number(api, subgroup), rank = num_rank,
                    realm = realm,
                }
                member_ranks[key] = num_rank
                member_online[key] = is_online
                -- The roster names a realm only for a player from another realm.
                member_realms[key] = realm
                local is_self = self_key ~= "" and matches_local_player(name, self_key, self_realm_key)
                if is_self then
                    self_rank = num_rank
                end
                if ml_flag
                    or (loot_method == "master" and (master_raid_id == i or (master_raid_id == nil and master_party_id == 0 and is_self)))
                then
                    master_looter = clean
                    master_looter_raw = name
                    master_looter_online = is_online
                end
                if num_rank == 2 then
                    raid_leader = clean
                    raid_leader_raw = name
                    raid_leader_online = is_online
                end
            end
        end
    end

    local active_lm = (master_looter and master_looter_online) and master_looter
        or (not hidden_owner and master_looter == nil and raid_leader and raid_leader_online and raid_leader)
        or nil
    local active_lm_raw = (master_looter and master_looter_online) and master_looter_raw
        or (not hidden_owner and master_looter == nil and raid_leader and raid_leader_online and raid_leader_raw)
        or nil
    local self_is_lm = active_lm_raw ~= nil and self_key ~= ""
        and matches_local_player(active_lm_raw, self_key, self_realm_key)

    local info = {
        in_raid = true,
        self_name = self_name,
        self_rank = self_rank,
        loot_method = loot_method,
        master_looter = master_looter,
        master_looter_raw = master_looter_raw,
        master_looter_online = master_looter_online,
        raid_leader = raid_leader,
        raid_leader_raw = raid_leader_raw,
        raid_leader_online = raid_leader_online,
        active_lm = active_lm,
        self_is_lm = self_is_lm,
        member_ranks = member_ranks,
        member_online = member_online,
        member_realms = member_realms,
        self_realm = cur_realm,
    }
    roster_snap[api] = {
        count = count,
        loot_method = loot_method,
        master_party_id = master_party_id,
        master_raid_id = master_raid_id,
        hidden_owner = hidden_owner,
        any_hidden = any_hidden,
        self_name = self_name,
        self_realm = cur_realm,
        members = members,
        raw_names = raw_names,
        raw_ml = raw_ml,
        info = info,
    }
    return true, members, info
end

function Client.strategy_tooltip(api, owner, label, line)
    local tip = api.GameTooltip
    if not tip then return end
    Client.method(tip, "SetOwner", owner, "ANCHOR_RIGHT")
    Client.method(tip, "SetText", label)
    if line then Client.method(tip, "AddLine", line, 0.68, 0.72, 0.78, true) end
    Client.method(tip, "Show")
end

function Client.append_tooltip(api, lines)
    local tip = api.GameTooltip
    if type(tip) ~= "table" or type(lines) ~= "table" then return end
    for i = 1, #lines do
        local entry = lines[i]
        if type(entry) == "table" then
            local left = entry.left
            local right = entry.right
            local c = type(entry.color) == "table" and entry.color or nil
            local lr, lg, lb = c and c[1] or 1, c and c[2] or 1, c and c[3] or 1
            if right ~= nil then
                local rc = type(entry.right_color) == "table" and entry.right_color or c
                local rr, rg, rb = rc and rc[1] or lr, rc and rc[2] or lg, rc and rc[3] or lb
                Client.method(tip, "AddDoubleLine", tostring(left or ""), tostring(right), lr, lg, lb, rr, rg, rb)
            elseif left ~= nil then
                Client.method(tip, "AddLine", tostring(left), lr, lg, lb, entry.wrap == true)
            end
        elseif type(entry) == "string" then
            Client.method(tip, "AddLine", entry, 1, 1, 1, false)
        end
    end
    Client.method(tip, "Show")
end

function Client.info_tooltip(api, owner, title, lines)
    local tip = api.GameTooltip
    if type(tip) ~= "table" or type(tip.SetOwner) ~= "function" then return end
    Client.method(tip, "SetOwner", owner, "ANCHOR_RIGHT")
    Client.method(tip, "SetText", tostring(title or ""), 1, 1, 1)
    if type(lines) == "table" and #lines > 0 then
        Client.append_tooltip(api, lines)
    else
        Client.method(tip, "Show")
    end
end

function Client.tooltip_owned(api, owner)
    local tip = type(api) == "table" and api.GameTooltip or nil
    if type(tip) ~= "table" or not owner then return false end
    if type(tip.IsOwned) == "function" then
        local ok, owned = pcall(tip.IsOwned, tip, owner)
        if ok and accessible_value(api, owned) then return owned == true end
    end
    if type(tip.GetOwner) == "function" then
        local ok, cur = pcall(tip.GetOwner, tip)
        if ok and accessible_value(api, cur) then return cur == owner end
    end
    return false
end

-- The game draws shaman blue too dark for small text on black, so the guild site uses a lighter one. So does the addon.
function Client.class_color(api, class)
    if class == "SHAMAN" then return "2f8fff" end
    local colors = type(api.RAID_CLASS_COLORS) == "table" and api.RAID_CLASS_COLORS or {}
    local c = colors[class]
    if not c and type(api.C_ClassColor) == "table" and type(api.C_ClassColor.GetClassColor) == "function" then
        local ok, value = pcall(api.C_ClassColor.GetClassColor, class)
        if ok then c = value end
    end
    if type(c) ~= "table" or type(c.r) ~= "number" or type(c.g) ~= "number" or type(c.b) ~= "number" then return nil end
    local function component(value) return math.floor(math.max(0, math.min(1, value)) * 255 + 0.5) end
    return string.format("%02x%02x%02x", component(c.r), component(c.g), component(c.b))
end

-- The game reads the offset of an icon in a text in device pixels, so the drop follows the scale of the frame.
function Client.icon_drop(frame, units)
    return -math.floor(units / math.max(0.1, Client.line_width(frame)) + 0.5)
end

function Client.class_icon(api, class, drop)
    local coords = type(api.CLASS_ICON_TCOORDS) == "table" and api.CLASS_ICON_TCOORDS[class]
    if type(coords) ~= "table" or type(coords[1]) ~= "number" or type(coords[2]) ~= "number"
        or type(coords[3]) ~= "number" or type(coords[4]) ~= "number" then return "" end
    return string.format("|TInterface\\GLUES\\CHARACTERCREATE\\UI-CHARACTERCREATE-CLASSES:12:12:0:%d:256:256:%d:%d:%d:%d|t ",
        drop or -3, coords[1] * 256 + 5, coords[2] * 256 - 5, coords[3] * 256 + 5, coords[4] * 256 - 5)
end

local function loot_guid(api, fn, ...)
    if type(fn) ~= "function" then return nil end
    local ok, guid = pcall(fn, ...)
    if ok and readable_string(api, guid) and guid ~= "" then return guid end
    return nil
end

local function loot_source(api, slot)
    if type(api.GetLootSourceInfo) ~= "function" then return nil end
    local ok, guid, amount, other = pcall(api.GetLootSourceInfo, slot)
    if not ok or not readable_string(api, guid) or guid == "" then return nil end
    local exactly_one = readable_number(api, amount) and amount == 1 and accessible_value(api, other) and other == nil
    return guid, exactly_one
end

-- scope (install and raid) keeps a loot key unique when the game gives no source or target GUID.
function Client.read_loot_items(api, open_seq, scope)
    if not allow_active(api, Client.active) then return "", {} end
    if type(api.GetNumLootItems) ~= "function" or type(api.GetLootSlotInfo) ~= "function" then
        return "", {}
    end
    local ok_n, count = pcall(api.GetNumLootItems)
    if not ok_n or not readable_number(api, count) or count <= 0 then
        return Client.target_name(api), {}
    end

    local boss = Client.target_name(api)
    local target_guid = nil
    if type(api.UnitGUID) == "function" then
        Client.site("loot_target_guid")
        target_guid = loot_guid(api, api.UnitGUID, "target")
        Client.site(nil)
    end

    local items = {}
    for slot = 1, count do
        local ok_s, icon, name, _, _, quality = pcall(api.GetLootSlotInfo, slot)
        if ok_s and readable_string(api, name) and name ~= "" then
            local link = nil
            if type(api.GetLootSlotLink) == "function" then
                local ok_l, l = pcall(api.GetLootSlotLink, slot)
                if ok_l and readable_string(api, l) then link = l end
            end
            local item_id, link_name = Client.parse_item_link(link)
            if not accessible_value(api, icon) then icon = nil end
            local source_guid, one_source = loot_source(api, slot)
            local guid = source_guid or target_guid or ("loot-" .. (type(scope) == "string" and scope ~= "" and (scope .. "-") or "") .. tostring(open_seq or 1))
            local resolved_name = (link_name and link_name ~= "") and link_name or name
            local resolved_icon = icon or Client.get_item_icon(api, item_id, resolved_name)
            items[#items + 1] = {
                slot = slot,
                slot_key = guid .. ":" .. tostring(slot),
                keyed_by_source = source_guid ~= nil,
                source_guid = one_source and source_guid or nil,
                item_id = item_id,
                name = resolved_name,
                quality = parsed_number(api, quality) or Client.get_item_quality(api, item_id, resolved_name) or 1,
                icon = resolved_icon,
                link = link,
                multi_slot = Client.is_item_multi_slot(api, item_id, resolved_name),
            }
        end
    end
    return boss, items
end

-- Finds the current loot window slot matching slot_key.
-- When slot_key is provided, matches only that exact copy of that item (never falls back to another copy).
-- The game can give the same slot_key to another item.
function Client.find_loot_slot(api, target_slot_key, item_id, item_name, open_seq, scope)
    local _, items = Client.read_loot_items(api, open_seq or 0, scope)
    if type(target_slot_key) == "string" and target_slot_key ~= "" then
        for i = 1, #items do
            if items[i].slot_key == target_slot_key and Rule.same_item(items[i].item_id, items[i].name, item_id, item_name) then
                return items[i].slot, items[i].keyed_by_source
            end
        end
        return nil
    end
    local match_slot, keyed_by_source
    local match_count = 0
    for i = 1, #items do
        if Rule.same_item(items[i].item_id, items[i].name, item_id, item_name) then
            match_slot, keyed_by_source = items[i].slot, items[i].keyed_by_source
            match_count = match_count + 1
        end
    end
    if match_count == 1 then return match_slot, keyed_by_source end
    return nil
end

-- A hidden item or failed read gives no verdict. Only false can confirm that the item left the slot.
function Client.slot_has_item(api, slot, source_slot_key, item_id, item_name)
    if type(api.GetLootSlotInfo) ~= "function" or not readable_number(api, slot) or slot < 1 then
        return nil
    end
    local ok_s, _, name = pcall(api.GetLootSlotInfo, slot)
    if not ok_s or not accessible_value(api, name) then return nil end
    if type(name) ~= "string" or name == "" then
        return false
    end
    local link = nil
    if type(api.GetLootSlotLink) == "function" then
        local ok_l, l = pcall(api.GetLootSlotLink, slot)
        if ok_l and readable_string(api, l) then link = l end
    end
    local cur_id, link_name = Client.parse_item_link(link)
    local resolved_name = (link_name and link_name ~= "") and link_name or name
    if not Rule.same_item(cur_id, resolved_name, item_id, item_name) then
        return false
    end
    if type(source_slot_key) == "string" and source_slot_key ~= "" then
        local source_guid = loot_guid(api, api.GetLootSourceInfo, slot)
        if source_guid then
            local cur_key = source_guid .. ":" .. tostring(slot)
            if cur_key ~= source_slot_key then
                return false
            end
        end
    end
    return true
end

-- Reads all valid master loot candidate names for a loot slot.
-- Returns nil when the API is unavailable or returns no candidates.
function Client.read_master_loot_candidates(api, slot)
    if not allow_active(api, Client.active) then return nil end
    if type(api.GetMasterLootCandidate) ~= "function" then
        return nil
    end
    if type(slot) ~= "number" or slot < 1 then
        return nil
    end
    local out = {}
    local seen = {}
    local saw_two_arg = false
    for idx = 1, 40 do
        local ok, cand = pcall(api.GetMasterLootCandidate, slot, idx)
        if ok and not accessible_value(api, cand) then
            saw_two_arg = true
        elseif ok and type(cand) == "string" and cand ~= "" then
            saw_two_arg = true
            local clean = Rule.strip_realm(cand)
            local key = Rule.lower_trim(clean)
            if key ~= "" and not seen[key] then
                seen[key] = true
                out[#out + 1] = clean
            end
        end
    end
    if not saw_two_arg then
        for idx = 1, 40 do
            local ok, cand = pcall(api.GetMasterLootCandidate, idx)
            if ok and readable_string(api, cand) and cand ~= "" then
                local clean = Rule.strip_realm(cand)
                local key = Rule.lower_trim(clean)
                if key ~= "" and not seen[key] then
                    seen[key] = true
                    out[#out + 1] = clean
                end
            end
        end
    end
    if #out == 0 then return nil end
    return out
end

-- Finds the master loot candidate index for a recipient on a loot slot.
function Client.find_master_loot_candidate(api, slot, recipient_name, characters)
    if type(api.GetMasterLootCandidate) ~= "function" then
        return nil, "master_loot_unavailable"
    end
    if type(slot) ~= "number" or slot < 1 or type(recipient_name) ~= "string" or recipient_name == "" then
        return nil, "invalid_candidate_query"
    end
    local target_clean = Rule.strip_realm(recipient_name)
    local target_key = Rule.lower_trim(target_clean)
    local target_ch = characters and Rule.match_character(target_clean, characters) or nil
    local target_canon = target_ch and Rule.lower_trim(target_ch.name) or target_key

    local function matches_candidate(raw_name)
        if type(raw_name) ~= "string" or raw_name == "" then return false end
        local clean = Rule.strip_realm(raw_name)
        local key = Rule.lower_trim(clean)
        if key == target_key or key == target_canon then return true end
        if characters then
            local ch = Rule.match_character(clean, characters)
            if ch and Rule.lower_trim(ch.name) == target_canon then return true end
        end
        return false
    end

    local saw_any_two_arg = false
    for idx = 1, 40 do
        local ok, cand = pcall(api.GetMasterLootCandidate, slot, idx)
        if ok and not accessible_value(api, cand) then
            saw_any_two_arg = true
        elseif ok and type(cand) == "string" and cand ~= "" then
            saw_any_two_arg = true
            if matches_candidate(cand) then return idx end
        end
    end
    if not saw_any_two_arg then
        for idx = 1, 40 do
            local ok, cand = pcall(api.GetMasterLootCandidate, idx)
            if ok and readable_string(api, cand) and cand ~= "" then
                if matches_candidate(cand) then return idx end
            end
        end
    end
    return nil, "candidate_not_found"
end

-- Guarded one-click master loot delivery triggered directly by the loot master's click.
function Client.give_master_loot(api, slot, candidate_idx)
    if type(api.GiveMasterLoot) ~= "function" then
        return false, "master_loot_unavailable"
    end
    if type(slot) ~= "number" or type(candidate_idx) ~= "number" then
        return false, "invalid_master_loot_args"
    end
    local ok, res = pcall(api.GiveMasterLoot, slot, candidate_idx)
    if not ok or res == false then return false, "master_loot_failed" end
    return true
end

function Client.set_master_looter(api, player_name)
    if type(player_name) ~= "string" or player_name == "" then
        return false, "set_loot_method_unavailable"
    end
    if type(api.C_PartyInfo) == "table" and type(api.C_PartyInfo.SetLootMethod) == "function" then
        local enum_tbl = type(api.Enum) == "table" and type(api.Enum.LootMethod) == "table" and api.Enum.LootMethod or nil
        local method = (enum_tbl and enum_tbl.Masterlooter) or 2
        local ok = pcall(api.C_PartyInfo.SetLootMethod, method, player_name)
        if not ok then return false, "set_loot_method_failed" end
        return true
    end
    if type(api.SetLootMethod) == "function" then
        local ok = pcall(api.SetLootMethod, "master", player_name)
        if not ok then return false, "set_loot_method_failed" end
        return true
    end
    return false, "set_loot_method_unavailable"
end

local function resolve_addon_msg_api(api)
    local chat_info = type(api.C_ChatInfo) == "table" and api.C_ChatInfo or nil
    local reg = (chat_info and type(chat_info.RegisterAddonMessagePrefix) == "function" and chat_info.RegisterAddonMessagePrefix)
        or (type(api.RegisterAddonMessagePrefix) == "function" and api.RegisterAddonMessagePrefix)
        or nil
    local send = (chat_info and type(chat_info.SendAddonMessage) == "function" and chat_info.SendAddonMessage)
        or (type(api.SendAddonMessage) == "function" and api.SendAddonMessage)
        or nil
    if Client.chat_lockdown(api) then send = nil end
    return reg, send
end

function Client.register_addon_prefix(api)
    if not allow_active(api, Client.active) then return false, false, false end
    local reg = resolve_addon_msg_api(api)
    if not reg then return false end
    local ok = pcall(reg, Client.PREFIX)
    local ok_version = pcall(reg, Client.VERSION_PREFIX)
    local ok_crafts, craft_registered = pcall(reg, Crafts.PREFIX)
    local ok_orders, orders_registered = pcall(reg, Client.ORDERS_PREFIX)
    pcall(reg, "TigerQMST")
    pcall(reg, "TigerQMT")
    return ok == true and ok_version == true, ok_crafts and craft_registered ~= false, ok_orders and orders_registered ~= false
end

function Client.in_guild(api)
    if type(api) ~= "table" or type(api.IsInGuild) ~= "function" then return false end
    local ok, value = pcall(api.IsInGuild)
    return ok and accessible_value(api, value) and (value == true or value == 1)
end

function Client.is_active(api)
    local required = Store.GUILD_SYNC_GUILD
    return type(required) == "string" and required ~= "" and Client.guild_name(api) == required
end

-- Forever returns a result code: 0 is sent, any other number (3 and 8 are throttles) is not.
local function send_result(sent)
    if qa then qa.msgs_out = qa.msgs_out + 1 end
    if type(sent) == "number" then return sent == 0, (sent == 3 or sent == 8) and "throttled" or nil end
    return sent ~= false
end

-- The players that the addon whispered in the last few seconds, by character name. The game answers a whisper to a
-- player who is offline with a system line. The list lets the addon hide that line and mark the member offline.
local WHISPER_WINDOW = 10
local whispered = {}

local function is_true_or_one(value)
    return value == true or value == 1
end

local function aura_fields(data, field)
    return data.name, data[field]
end

local function whisper_key(api, name)
    if not readable_string(api, name) then return nil end
    local ok, key = pcall(string.match, name, "^[^-]+")
    if not ok or not readable_string(api, key) or key == "" then return nil end
    return key
end

local function send_whisper(api, send, prefix, text, target)
    local key = whisper_key(api, target)
    if key then whispered[key] = elapsed_clock(api) end
    return pcall(send, prefix, text, "WHISPER", target)
end

-- True when the addon whispered this player in the last few seconds.
function Client.recent_whisper(api, name)
    if type(api) ~= "table" then return false end
    local key = whisper_key(api, name)
    local at = key and whispered[key]
    if not at then return false end
    if elapsed_clock(api) - at <= WHISPER_WINDOW then return true end
    whispered[key] = nil
    return false
end

local DEFAULT_UNREACHABLE_FORMAT = "No player named '%s' is currently playing."
local unreachable_fmt, unreachable_prefix, unreachable_suffix

-- Splits the client format into literal prefix and suffix around one %s (or %N$s) slot.
-- Plain slices avoid Lua pattern errors on localized punctuation or malformed global strings.
local function parse_unreachable_format(fmt)
    local parts = {}
    local prefix
    local pos, len = 1, #fmt
    while pos <= len do
        local pct = fmt:find("%", pos, true)
        if not pct then
            parts[#parts + 1] = fmt:sub(pos)
            break
        end
        if pct > pos then parts[#parts + 1] = fmt:sub(pos, pct - 1) end
        local next_char = fmt:sub(pct + 1, pct + 1)
        if next_char == "%" then
            parts[#parts + 1] = "%"
            pos = pct + 2
        elseif next_char == "s" then
            if prefix ~= nil then return nil, nil end
            prefix = table.concat(parts)
            parts = {}
            pos = pct + 2
        else
            local spec_start, spec_end = fmt:find("%%[1-9]%d*%$s", pct)
            if spec_start ~= pct or prefix ~= nil then return nil, nil end
            prefix = table.concat(parts)
            parts = {}
            pos = spec_end + 1
        end
    end
    if prefix == nil then return nil, nil end
    local suffix = table.concat(parts)
    if prefix == "" and suffix == "" then return nil, nil end
    return prefix, suffix
end

local function resolve_unreachable_format(fmt)
    if unreachable_fmt ~= fmt then
        local prefix, suffix = parse_unreachable_format(fmt)
        unreachable_fmt, unreachable_prefix, unreachable_suffix = fmt, prefix, suffix
    end
    return unreachable_prefix, unreachable_suffix
end

local function match_unreachable_text(text, prefix, suffix)
    local prefix_len, suffix_len, text_len = #prefix, #suffix, #text
    if text_len <= prefix_len + suffix_len then return nil end
    if prefix_len > 0 and text:sub(1, prefix_len) ~= prefix then return nil end
    if suffix_len > 0 and text:sub(text_len - suffix_len + 1) ~= suffix then return nil end
    return text:sub(prefix_len + 1, text_len - suffix_len)
end

-- The name in a "No player named X is currently playing" line, in the language of the client. Nil for any other text.
function Client.unreachable_name(api, text)
    if type(api) ~= "table" or not readable_string(api, text) then return nil end
    local raw_fmt = api.ERR_CHAT_PLAYER_NOT_FOUND_S
    local fmt
    if raw_fmt == nil then
        fmt = DEFAULT_UNREACHABLE_FORMAT
    elseif readable_string(api, raw_fmt) then
        fmt = raw_fmt
    else
        return nil
    end
    local ok_fmt, prefix, suffix = pcall(resolve_unreachable_format, fmt)
    if not ok_fmt or prefix == nil then return nil end
    local ok_match, name = pcall(match_unreachable_text, text, prefix, suffix)
    if not ok_match or not readable_string(api, name) or name == "" then return nil end
    return name
end

local function should_hide_unreachable(api, text)
    local name = Client.unreachable_name(api, text)
    return name ~= nil and Client.recent_whisper(api, name)
end

-- Hides that line when the whisper came from the addon. A whisper that the player typed still shows it.
function Client.hide_unreachable_lines(api)
    if not allow_active(api, Client.active) then return false end
    if type(api) ~= "table" then return false end
    local util = type(api.ChatFrameUtil) == "table" and api.ChatFrameUtil or nil
    local add = api.ChatFrame_AddMessageEventFilter or (util and util.AddMessageEventFilter)
    if type(add) ~= "function" then return false end
    local active = Client.active
    return (pcall(add, "CHAT_MSG_SYSTEM", function(_, _, text)
        if not allow_active(api, active) then return false end
        local ok, hide = Client.xcall(should_hide_unreachable, api, text)
        if not ok and Client.script_error then pcall(Client.script_error, "ui_callback", hide, "CHAT_MSG_SYSTEM") end
        return ok and hide == true
    end))
end

local function send_message(api, prefix, text, channel, target)
    if not allow_active(api, Client.active) then return false, "inactive_guild" end
    local _, send = resolve_addon_msg_api(api)
    if not send then return false, "addon_msg_unavailable" end
    local ok, sent
    if type(target) == "string" and target ~= "" then
        ok, sent = send_whisper(api, send, prefix, text, target)
    else
        ok, sent = pcall(send, prefix, text, channel)
    end
    if not ok or not accessible_value(api, sent) then return false, "addon_msg_failed" end
    return send_result(sent)
end

-- The version hello goes to the guild. Replies go to one player.
function Client.send_version_message(api, text, target)
    return send_message(api, Client.VERSION_PREFIX, text, Client.VERSION_GUILD, target)
end

-- Claims go only to the writer.
function Client.send_addon_message(api, text, target)
    return send_message(api, Client.PREFIX, text, Client.CHANNEL, target)
end

function Client.send_chain_whisper(api, text, target)
    if Client.chat_lockdown(api) then return false end
    if not allow_active(api, Client.active) then return false end
    if not readable_string(api, text) or not readable_string(api, target) or target == "" then return false end
    local send = (api.C_ChatInfo and api.C_ChatInfo.SendChatMessage) or api.SendChatMessage
    if type(send) ~= "function" then return false end
    local ok, result = pcall(send, text, "WHISPER", nil, target)
    if not ok or not accessible_value(api, result) then return false end
    return send_result(result)
end

function Client.server_time(api)
    if type(api.GetServerTime) ~= "function" then return nil end
    local ok, now = pcall(api.GetServerTime)
    if ok and readable_number(api, now) and now > 0 then return math.floor(now) end
end

function Client.set_chain_offer_clock(api, payload, deadline, now)
    payload.ls = math.max(0, math.min(60, math.floor(deadline - now)))
    local server_now = Client.server_time(api)
    payload.server_deadline = server_now and server_now + math.floor(deadline - now) or nil
end

function Client.chain_possession(api, data, custody_counts)
    if not allow_active(api, Client.active) then return nil end
    local chains = data and data.chains
    if not chains then
        chains = {{id = 1, possession_ids = {Rule.BOUGH_ID, 266152, 266153}}}
    end
    local reports = {}
    local get_count = (api.C_Item and api.C_Item.GetItemCount) or api.GetItemCount
    if type(get_count) ~= "function" then return nil end
    for _, chain in ipairs(chains) do
        for _, id in ipairs(chain.possession_ids) do
            local ok, count = pcall(get_count, id, true)
            local custody = custody_counts and custody_counts[id] or 0
            if ok and readable_number(api, count) and count > custody then
                reports[#reports + 1] = chain.id
                break
            end
        end
    end
    return reports
end

function Client.find_chain_loot_slot(api, copy, open_seq, scope, raid_id, copies)
    local _, items = Client.read_loot_items(api, open_seq, scope)
    local slots = {}
    for _, item in ipairs(items) do
        if item.source_guid == copy.source_guid and item.item_id == copy.item_id then
            slots[#slots + 1] = item.slot
        end
    end
    local matches = Rule.match_chain_copies(raid_id, copy.source_guid, copy.item_id, slots, copies)
    if not matches then return nil end
    for _, item in ipairs(items) do
        if matches[item.slot] == copy.copy_key then return item.slot, item.slot_key end
    end
end

function Client.motion_enabled(api)
    if type(api.GetCVar) ~= "function" then return false end
    local ok, value = pcall(api.GetCVar, "reducedMotion")
    if not ok then return false end
    -- When the reducedMotion CVar is absent on Forever 16001 (nil or ""), default motion ON.
    if value == "1" or value == 1 or value == true then return false end
    return true
end

-- Optional guarded AnimationGroup effects. All fail silently to instant display when unavailable or reducedMotion is on.
local shifted_popups = setmetatable({}, {__mode = "k"})

function Client.restore_popup_enters()
    for frame in pairs(shifted_popups) do
        local restore = frame._qmEnterRestore
        if type(restore) == "function" then pcall(restore) end
    end
end

function Client.play_popup_enter(api, frame, dy, duration)
    if not frame or not Client.motion_enabled(api) or type(frame.CreateAnimationGroup) ~= "function" then return false end
    local offset = dy or 6
    local function restore_anchor()
        shifted_popups[frame] = nil
        local fin = frame._qmEnterFinal
        if fin and frame._qmEnterShifted then
            frame._qmEnterShifted = false
            call_method(frame, "ClearAllPoints")
            call_method(frame, "SetPoint", fin[1], fin[2], fin[3], fin[4], fin[5])
            call_method(frame, "SetAlpha", 1)
        end
    end
    frame._qmEnterRestore = restore_anchor
    local group = frame._qmEnterAnim
    if not group then
        local ok_group, created = call_method(frame, "CreateAnimationGroup")
        if not ok_group or not created then return false end
        if type(created.CreateAnimation) ~= "function"
            or type(created.SetScript) ~= "function"
            or type(created.Play) ~= "function" then
            return false
        end
        local ok_alpha, alpha = call_method(created, "CreateAnimation", "Alpha")
        local ok_move, move = call_method(created, "CreateAnimation", "Translation")
        if not ok_alpha or not alpha or not ok_move or not move then return false end
        local alpha_ok = call_method(alpha, "SetFromAlpha", 0)
            and call_method(alpha, "SetToAlpha", 1)
            and call_method(alpha, "SetDuration", duration or 0.12)
        call_method(alpha, "SetSmoothing", "OUT")
        local move_ok = call_method(move, "SetOffset", 0, offset)
            and call_method(move, "SetDuration", duration or 0.12)
        call_method(move, "SetSmoothing", "OUT")
        local ok_fin = call_method(created, "SetScript", "OnFinished", restore_anchor)
        local ok_stop = call_method(created, "SetScript", "OnStop", restore_anchor)
        if not (alpha_ok and move_ok and ok_fin and ok_stop) then return false end
        call_method(created, "SetToFinalAlpha", true)
        if not frame._qmEnterHideHooked then
            if call_method(frame, "HookScript", "OnHide", restore_anchor) then
                frame._qmEnterHideHooked = true
            end
        end
        frame._qmEnterMove = move
        frame._qmEnterAnim = created
        group = created
    end
    call_method(group, "Stop")
    restore_anchor()
    local point, rel_to, rel, x, y = Client.method(frame, "GetPoint")
    if not (frame._qmEnterMove and point and type(x) == "number" and type(y) == "number") then
        return false
    end
    call_method(frame._qmEnterMove, "SetOffset", 0, offset)
    frame._qmEnterFinal = {point, rel_to, rel or point, x, y}
    frame._qmEnterShifted = true
    shifted_popups[frame] = true
    local ok_clear = call_method(frame, "ClearAllPoints")
    local ok_set = ok_clear and call_method(frame, "SetPoint", point, rel_to, rel or point, x, y - offset)
    if not ok_set then
        restore_anchor()
        return false
    end
    local ok_play = call_method(group, "Play")
    if not ok_play then
        restore_anchor()
        call_method(frame, "SetAlpha", 1)
        return false
    end
    return true
end

function Client.play_clock_pulse(api, region)
    if not region or not Client.motion_enabled(api) or type(region.CreateAnimationGroup) ~= "function" then return false end
    local group = region._qmPulseAnim
    if not group then
        group = Client.method(region, "CreateAnimationGroup")
        if not group then return false end
        local up = Client.method(group, "CreateAnimation", "Scale")
        if up then
            Client.method(up, "SetOrder", 1)
            Client.method(up, "SetScale", 1.08, 1.08)
            Client.method(up, "SetDuration", 0.12)
            Client.method(up, "SetSmoothing", "OUT")
        end
        local down = Client.method(group, "CreateAnimation", "Scale")
        if down then
            Client.method(down, "SetOrder", 2)
            Client.method(down, "SetScale", 1 / 1.08, 1 / 1.08)
            Client.method(down, "SetDuration", 0.18)
            Client.method(down, "SetSmoothing", "IN")
        end
        region._qmPulseAnim = group
    end
    Client.method(group, "Stop")
    Client.method(group, "Play")
    return true
end

function Client.play_win_glow(api, tex, duration)
    if not tex then return false end
    Client.method(tex, "Show")
    if not Client.motion_enabled(api) or type(tex.CreateAnimationGroup) ~= "function" then
        Client.method(tex, "SetAlpha", 0.35)
        return false
    end
    local group = tex._qmGlowAnim
    if not group then
        group = Client.method(tex, "CreateAnimationGroup")
        if not group then
            Client.method(tex, "SetAlpha", 0)
            Client.method(tex, "Hide")
            return false
        end
        local dur = duration or 0.6
        local fade_in = Client.method(group, "CreateAnimation", "Alpha")
        local fade_out = Client.method(group, "CreateAnimation", "Alpha")
        if not fade_in or not fade_out then
            Client.method(tex, "SetAlpha", 0)
            Client.method(tex, "Hide")
            return false
        end
        Client.method(fade_in, "SetOrder", 1)
        Client.method(fade_in, "SetFromAlpha", 0)
        Client.method(fade_in, "SetToAlpha", 0.60)
        Client.method(fade_in, "SetDuration", dur * 0.35)
        Client.method(fade_in, "SetSmoothing", "OUT")
        Client.method(fade_out, "SetOrder", 2)
        Client.method(fade_out, "SetFromAlpha", 0.60)
        Client.method(fade_out, "SetToAlpha", 0)
        Client.method(fade_out, "SetDuration", dur * 0.65)
        Client.method(fade_out, "SetSmoothing", "IN")
        Client.method(group, "SetScript", "OnFinished", function()
            Client.method(tex, "SetAlpha", 0)
            Client.method(tex, "Hide")
        end)
        tex._qmGlowAnim = group
    end
    Client.method(tex, "SetAlpha", 0)
    Client.method(group, "Stop")
    local ok = call_method(group, "Play")
    if not ok then
        Client.method(tex, "SetAlpha", 0)
        Client.method(tex, "Hide")
        return false
    end
    return true
end

function Client.play_fade_in(api, region, duration, target_alpha)
    if not region then return false end
    local final_alpha = type(target_alpha) == "number" and target_alpha or 1
    if not Client.motion_enabled(api) or type(region.CreateAnimationGroup) ~= "function" then
        Client.method(region, "SetAlpha", final_alpha)
        return false
    end
    local function finish_alpha()
        call_method(region, "SetAlpha", region._qmFadeTarget or 1)
    end
    region._qmFadeTarget = final_alpha
    local group = region._qmFadeAnim
    local anim = region._qmFadeAlpha
    if not group then
        local ok_group, created = call_method(region, "CreateAnimationGroup")
        if not ok_group or not created then
            Client.method(region, "SetAlpha", final_alpha)
            return false
        end
        local ok_anim, created_anim = call_method(created, "CreateAnimation", "Alpha")
        if not ok_anim or not created_anim or type(created.Play) ~= "function" then
            Client.method(region, "SetAlpha", final_alpha)
            return false
        end
        local has_final = call_method(created, "SetToFinalAlpha", true)
        local has_finish = call_method(created, "SetScript", "OnFinished", finish_alpha)
        call_method(created, "SetScript", "OnStop", finish_alpha)
        if not has_final and not has_finish then
            Client.method(region, "SetAlpha", final_alpha)
            return false
        end
        if not region._qmFadeHideHooked then
            if call_method(region, "HookScript", "OnHide", finish_alpha) then
                region._qmFadeHideHooked = true
            end
        end
        region._qmFadeAnim = created
        region._qmFadeAlpha = created_anim
        group = created
        anim = created_anim
    end
    call_method(group, "Stop")
    local setup_ok = call_method(anim, "SetFromAlpha", 0)
        and call_method(anim, "SetToAlpha", final_alpha)
        and call_method(anim, "SetDuration", duration or 0.08)
    call_method(anim, "SetSmoothing", "OUT")
    if not setup_ok then
        Client.method(region, "SetAlpha", final_alpha)
        return false
    end
    Client.method(region, "SetAlpha", 0)
    local ok = call_method(group, "Play")
    if not ok then
        Client.method(region, "SetAlpha", final_alpha)
        return false
    end
    return true
end

function Client.game_owns_escape(api)
    if type(api.GetCurrentKeyBoardFocus) == "function" then
        local ok, field = pcall(api.GetCurrentKeyBoardFocus)
        if not ok or field then return true end
    end
    for i = 1, 4 do
        if Client.method(api["StaticPopup" .. i], "IsShown") then return true end
    end
    return false
end

function Client.register_special_frame(api, frame_name)
    if type(api.UISpecialFrames) ~= "table" or type(frame_name) ~= "string" then
        return false
    end
    for i = 1, #api.UISpecialFrames do
        if api.UISpecialFrames[i] == frame_name then return true end
    end
    local ok = pcall(function()
        api.UISpecialFrames[#api.UISpecialFrames + 1] = frame_name
    end)
    return ok == true
end

local function call_api(owner, name, ...)
    if type(owner) ~= "table" or type(owner[name]) ~= "function" then return false end
    return pcall(owner[name], ...)
end

local function invoke(owner, name, ...)
    local ok, a, b, c, d, e, f, g, h, i, j, k = call_api(owner, name, ...)
    if ok then return a, b, c, d, e, f, g, h, i, j, k end
end

local function available(owner, ...)
    if type(owner) ~= "table" then return false end
    for i = 1, select("#", ...) do
        if type(owner[select(i, ...)]) ~= "function" then return false end
    end
    return true
end

local BOOK_APIS = {
    trade = {line = "GetTradeSkillLine", count = "GetNumTradeSkills", info = "GetTradeSkillInfo",
        expand = "ExpandTradeSkillSubClass", collapse = "CollapseTradeSkillSubClass",
        item = "GetTradeSkillItemLink", recipe = "GetTradeSkillRecipeLink", frame = "TradeSkillFrame"},
    craft = {line = "GetCraftDisplaySkillLine", count = "GetNumCrafts", info = "GetCraftInfo",
        expand = "ExpandCraftSkillLine", collapse = "CollapseCraftSkillLine",
        item = "GetCraftItemLink", recipe = "GetCraftSpellLink", frame = "CraftFrame"},
}

local function valid_rank(skill, maximum)
    return type(skill) == "number" and type(maximum) == "number"
        and skill >= 0 and maximum > 0 and skill <= maximum and maximum <= 2000
        and skill == math.floor(skill) and maximum == math.floor(maximum)
end

local function row_count(count, maximum)
    return type(count) == "number" and count >= 0 and count <= maximum and count == math.floor(count)
end

local function skill_header_label(value)
    if type(value) ~= "string" then return nil end
    local text = value:gsub("%s+$", "")
    text = text:gsub("\239\188\154$", ""):gsub(":$", "")
    text = text:gsub("\194\160$", ""):gsub("%s+$", "")
    return text
end

local function is_profession_header(api, name)
    local clean = skill_header_label(name)
    if not clean or clean == "" then return false end
    return clean == skill_header_label(api.SKILL_CATEGORY_PROFESSION)
        or clean == skill_header_label(api.TRADE_SKILLS)
        or clean == "Professions"
        or clean == skill_header_label(api.SKILL_CATEGORY_SECONDARY_SKILLS)
        or clean == skill_header_label(api.SECONDARY_SKILLS)
        or clean == "Secondary Skills"
        or clean == "보조 기술"
end

local function modern_profession_ranks(api)
    local ok, p1, p2, p3, p4, p5, p6 = call_api(api, "GetProfessions")
    if not ok then return "partial", "Profession list unavailable", {} end
    local ranks, reason = {}
    local slots = {p1, p2, p3, p4, p5, p6}
    for i = 1, 6 do
        local idx = slots[i]
        if idx ~= nil then
            local info_ok, name, _, skill, maximum, _, _, skill_line = call_api(api, "GetProfessionInfo", idx)
            if not info_ok then
                reason = "Profession rank unavailable"
            else
                local code = Crafts.profession(skill_line) or Crafts.profession(name)
                if code and valid_rank(skill, maximum) then
                    local previous = ranks[code]
                    if not previous or skill > previous.skill then
                        ranks[code] = {skill = skill, max_skill = maximum}
                    end
                elseif code then
                    reason = "Profession rank is loading"
                end
            end
        end
    end
    return reason and "partial" or "complete", reason or "Professions complete", ranks
end

function Client.profession_ranks(api)
    if not allow_active(api, Client.active) then return "unavailable", "Inactive guild", {} end
    if not available(api, "GetNumSkillLines", "GetSkillLineInfo") then
        if available(api, "GetProfessions", "GetProfessionInfo") then
            return modern_profession_ranks(api)
        end
        return "unavailable", "Skill list unavailable", {}
    end
    local count = invoke(api, "GetNumSkillLines")
    if not row_count(count, 1024) or count == 0 then return "partial", "Skill list is loading", {} end
    local ranks, reason = {}
    for i = 1, count do
        local name, header, expanded, rank, _, _, maximum = invoke(api, "GetSkillLineInfo", i)
        if type(name) ~= "string" then
            reason = "Skill list row unavailable"
        elseif is_true_or_one(header) then
            if not is_true_or_one(expanded) and is_profession_header(api, name) then
                reason = "Skill list has a closed category"
            end
        else
            local code = Crafts.profession(name)
            if code and valid_rank(rank, maximum) then
                local previous = ranks[code]
                if not previous or rank > previous.skill then ranks[code] = {skill = rank, max_skill = maximum} end
            elseif code then
                reason = "Profession rank is loading"
            end
        end
    end
    if count ~= invoke(api, "GetNumSkillLines") then reason = "Skill list changed during scan" end
    return reason and "partial" or "complete", reason or "Skill list complete", ranks
end

local function remote_view(api, names)
    for _, name in ipairs(names) do
        if type(api[name]) == "function" then
            local ok, result = call_api(api, name)
            if not ok or is_true_or_one(result) then return true end
        end
    end
    return false
end

local function modern_profession(api)
    local modern = api.C_TradeSkillUI
    local base = invoke(modern, "GetBaseProfessionInfo")
    local child = invoke(modern, "GetChildProfessionInfo")
    local info = type(child) == "table" and child or base
    if type(info) ~= "table" then return nil end
    if info.isLinked or info.isGuild or info.isNPC or info.isOwned == false or info.isPlayer == false then return nil end
    local code = type(base) == "table" and (Crafts.profession(base.professionID) or Crafts.profession(base.professionName))
    code = code or Crafts.profession(info.parentProfessionID) or Crafts.profession(info.professionID)
        or Crafts.profession(info.professionName)
    return code, info
end

local function known_window_name(api, name)
    return type(name) == "string" and name ~= "" and name ~= api.UNKNOWN and name:lower() ~= "unknown"
end

function Client.profession_window_identity(api, family)
    if not allow_active(api, Client.active) then return nil end
    local shape = BOOK_APIS[family]
    if shape then
        local name = invoke(api, shape.line)
        if known_window_name(api, name) then
            return Crafts.profession(name) or false
        end
    end
    return modern_profession(api)
end

local function legacy_row(api, family, shape, index)
    local name, second, third, fourth, fifth, sixth = invoke(api, shape.info, index)
    if family == "craft" then return name, third, fifth, second, sixth end
    return name, second, fourth
end

local RECIPE_TYPES = {optimal = true, medium = true, easy = true, trivial = true}

local function recipe_link_id(link)
    if type(link) ~= "string" then return nil end
    return tonumber(link:match("|Hspell:(%d+)") or link:match("|Henchant:(%d+)") or link:match("|Htrade:(%d+)"))
end

local function recipe_from_links(name, category, item_link, recipe_link, recipe_id)
    local item_id, item_name
    if type(item_link) == "string" and item_link:find("|Hitem:", 1, true) then
        item_id, item_name = Client.parse_item_link(item_link)
    end
    recipe_id = recipe_id or recipe_link_id(recipe_link) or recipe_link_id(item_link)
    local cleaned = Crafts.scan_text(name, 120)
    local item = item_name and Crafts.scan_text(item_name, 120)
    if not cleaned or cleaned == "" or (item_name and not item) then return nil end
    return {recipe_name = cleaned, item_name = item, item_id = item_id, recipe_id = recipe_id, category = category}
end

local TRADE_FILTERS = {
    {"GetTradeSkillSubClassFilter", "GetTradeSkillSubClasses", "SetTradeSkillSubClassFilter"},
    {"GetTradeSkillInvSlotFilter", "GetTradeSkillInvSlots", "SetTradeSkillInvSlotFilter"},
}

local function legacy_filters_open(api, family)
    if family == "trade" then
        for _, filter in ipairs(TRADE_FILTERS) do
            if not is_true_or_one(invoke(api, filter[1], 0)) then return false end
        end
    end
    local prefix = family == "trade" and "TradeSkill" or "Craft"
    for _, name in ipairs({"Get" .. prefix .. "OnlyShowMakeable", "Get" .. prefix .. "ItemNameFilter"}) do
        if type(api[name]) == "function" then
            local ok, value = call_api(api, name)
            if not ok or (value and value ~= 0 and value ~= "") then return false end
        end
    end
    local available_filter = api[prefix .. "FrameAvailableFilterCheckButton"]
    if available_filter and type(available_filter.GetChecked) == "function" then
        local ok, checked = call_method(available_filter, "GetChecked")
        if not ok or is_true_or_one(checked) then return false end
    end
    local search = api[prefix .. "FrameEditBox"]
    if search and type(search.GetText) == "function" then
        local shown_ok, shown = true, true
        if type(search.IsShown) == "function" then shown_ok, shown = call_method(search, "IsShown") end
        if not shown_ok then return false end
        if is_true_or_one(shown) then
            local ok, text = call_method(search, "GetText")
            if not ok or (text and text ~= "" and text ~= api.SEARCH) then return false end
        end
    end
    return true
end

local function trade_filter_choices(api)
    local choices = {}
    for _, filter in ipairs(TRADE_FILTERS) do
        local read_ok, unfiltered = call_api(api, filter[1], 0)
        if not read_ok then return nil end
        if not is_true_or_one(unfiltered) then
            if not available(api, unpack(filter)) then return nil end
            local ok, names = pcall(function() return {api[filter[2]]()} end)
            if not ok then return nil end
            local picked
            for i = 1, #names do
                local active_ok, active = call_api(api, filter[1], i)
                if not active_ok then return nil end
                if is_true_or_one(active) then
                    if picked then return nil end
                    picked = i
                end
            end
            if not picked then return nil end
            choices[#choices + 1] = {api = filter, picked = picked, label = names[picked]}
        end
    end
    return choices
end

local function select_trade_filter(api, choice, index)
    local filter = choice.api
    local ok = pcall(api[filter[3]], index, 1, 1)
    return ok and is_true_or_one(invoke(api, filter[1], index))
end

local function restore_trade_filter(api, choice)
    local ok, names = pcall(function() return {api[choice.api[2]]()} end)
    return ok and names[choice.picked] == choice.label and select_trade_filter(api, choice, choice.picked)
end

local function read_legacy_rows(api, family, shape, expanded)
    local index, category, recipes = 1, nil, {}
    local count = invoke(api, shape.count)
    if not row_count(count, 4096) or count == 0 then return nil, "Recipe list is loading" end
    while index <= count do
        local name, kind, is_open, subspell, cost = legacy_row(api, family, shape, index)
        if type(name) ~= "string" or not kind then return nil, "Recipe row unavailable" end
        if kind == "header" or kind == "subheader" then
            category = Crafts.scan_text(name, 64)
            if not category then return nil, "Recipe category is invalid" end
            if not is_true_or_one(is_open) then
                if not available(api, shape.expand, shape.collapse) then return nil, "Recipe category is closed" end
                expanded[#expanded + 1] = {index = index, name = name, kind = kind}
                local ok = pcall(api[shape.expand], index)
                local after, after_kind, opened = legacy_row(api, family, shape, index)
                count = invoke(api, shape.count)
                if not ok or after ~= name or after_kind ~= kind or not is_true_or_one(opened)
                    or not row_count(count, 4096) or count < index
                then return nil, "Cannot read closed recipe category" end
            end
        else
            if not RECIPE_TYPES[kind] or (type(cost) == "number" and cost > 0) then
                return nil, "Window includes training or service rows"
            end
            if type(subspell) == "string" and subspell ~= "" then name = name .. " (" .. subspell .. ")" end
            local recipe_id = family == "craft" and recipe_link_id(invoke(api, "GetCraftRecipeLink", index))
            local link = not recipe_id and invoke(api, shape.recipe, index)
            local recipe = recipe_from_links(name, category, invoke(api, shape.item, index), link, recipe_id)
            if not recipe or #recipes >= 1024 then return nil, "Recipe exceeds scan limits" end
            recipes[#recipes + 1] = recipe
        end
        index = index + 1
    end
    if #recipes == 0 then return nil, "Recipe list has no loaded recipes" end
    if count ~= invoke(api, shape.count) then return nil, "Recipe list changed during scan" end
    return recipes
end

local function legacy_book(api, family, shape, ranks)
    if not available(api, shape.line, shape.count, shape.info) then return "unavailable", "Legacy recipe API unavailable" end
    local name, skill, maximum = invoke(api, shape.line)
    local code = Crafts.profession(name)
    if not code then
        return known_window_name(api, name) and "partial" or "unavailable", "Window is not an owned profession"
    end
    if remote_view(api, {"IsTradeSkillLinked", "IsTradeSkillGuild", "IsNPCCrafting", "IsCraftLinked"})
        or (family == "craft" and Crafts.profession(invoke(api, "GetCraftName")) ~= code)
        or (type(api.IsTradeSkillMe) == "function" and not is_true_or_one(invoke(api, "IsTradeSkillMe")))
    then return "partial", "Window is not an owned profession" end
    if Client.method(api[shape.frame], "IsShown") == false then return "partial", "Profession window is closed" end
    if not valid_rank(skill, maximum) then return "partial", "Open profession rank is loading" end
    if family == "craft" and not ranks[code] then return "partial", "Craft profession ownership unavailable" end

    local filters = {}
    if family == "trade" then filters = trade_filter_choices(api) end
    if not filters or (#filters == 0 and not legacy_filters_open(api, family)) then
        return "partial", "Clear the profession filters to share the full book"
    end
    -- A filter change can hide a collapsed header. Without an all-open category view,
    -- preserve the player's filters and the last complete book.
    local reason, recipes
    local count = invoke(api, shape.count)
    if #filters > 0 and row_count(count, 4096) then
        for i = 1, count do
            local _, kind, is_open = legacy_row(api, family, shape, i)
            if (kind == "header" or kind == "subheader") and not is_true_or_one(is_open) then
                return "partial", "Open recipe categories before clearing filters"
            end
        end
    end
    local changed = {}
    for _, filter in ipairs(filters) do
        changed[#changed + 1] = filter
        if not select_trade_filter(api, filter, 0) then reason = "Cannot clear recipe filter" break end
    end
    if not legacy_filters_open(api, family) then reason = "Clear the profession filters to share the full book" end
    local expanded = {}
    if not reason then recipes, reason = read_legacy_rows(api, family, shape, expanded) end
    for i = #expanded, 1, -1 do
        local header = expanded[i]
        local name_now, kind, opened = legacy_row(api, family, shape, header.index)
        if name_now ~= header.name or kind ~= header.kind then
            reason = "Recipe categories changed during scan"
        else
            if is_true_or_one(opened) then pcall(api[shape.collapse], header.index) end
            local restored, restored_kind, still_open = legacy_row(api, family, shape, header.index)
            if restored ~= header.name or restored_kind ~= header.kind or is_true_or_one(still_open) then
                reason = "Cannot restore recipe category"
            end
        end
    end
    if name ~= invoke(api, shape.line) then
        reason = "Profession window changed during scan"
    else
        for i = #changed, 1, -1 do
            if not restore_trade_filter(api, changed[i]) then reason = "Cannot restore recipe filter" end
        end
    end
    if reason then return "partial", reason end
    return "complete", "Recipe book complete", {profession = code, skill = skill, max_skill = maximum, recipes = recipes}
end

local function modern_book(api, ranks)
    local modern = api.C_TradeSkillUI
    if not available(modern, "GetAllRecipeIDs", "GetRecipeInfo") then return "unavailable", "Modern recipe API unavailable" end
    local code, info = modern_profession(api)
    if not code then return "partial", "Modern profession unavailable" end
    local has_view_checks = available(modern, "IsTradeSkillLinked", "IsTradeSkillGuild", "IsNPCCrafting")
    local is_player = is_true_or_one(invoke(modern, "IsTradeSkillMe")) or info.isOwned == true
    if remote_view(modern, {"IsTradeSkillLinked", "IsTradeSkillGuild", "IsNPCCrafting"})
        or (type(modern.IsTradeSkillMe) == "function" and not is_true_or_one(invoke(modern, "IsTradeSkillMe")))
        or (not is_player and not (has_view_checks and ranks[code]))
    then return "partial", "Modern profession ownership unavailable" end
    if remote_view(modern, {"IsDataSourceChanging"})
        or (type(modern.IsTradeSkillReady) == "function" and not is_true_or_one(invoke(modern, "IsTradeSkillReady")))
    then
        return "partial", "Modern recipe list is loading"
    end
    local ids = invoke(modern, "GetAllRecipeIDs")
    if type(ids) ~= "table" or #ids == 0 or #ids > 8192 then return "partial", "Modern recipe list unavailable" end
    local recipes = {}
    for _, id in ipairs(ids) do
        if not row_count(id, 2147483647) or id == 0 then return "partial", "Invalid modern recipe ID" end
        local row = invoke(modern, "GetRecipeInfo", id)
        if type(row) ~= "table" or type(row.learned) ~= "boolean" then return "partial", "Modern recipe is loading" end
        if row.learned then
            local category = invoke(modern, "GetCategoryInfo", row.categoryID)
            local name = type(category) == "table" and category.name or nil
            category = name and Crafts.scan_text(name, 64)
            local recipe = recipe_from_links(row.name, category, invoke(modern, "GetRecipeItemLink", id), nil, id)
            if not recipe or (name and not category) or #recipes >= 1024 then return "partial", "Recipe exceeds scan limits" end
            local output = invoke(modern, "GetRecipeOutputItemData", id)
            if not recipe.item_id and type(output) == "table" then recipe.item_id = output.itemID end
            if not recipe.item_name and recipe.item_id then
                local info_fn = item_info_fn(api)
                if info_fn then
                    local ok_item, item_name = pcall(info_fn, recipe.item_id)
                    if ok_item then recipe.item_name = Crafts.scan_text(item_name, 120) end
                end
            end
            recipes[#recipes + 1] = recipe
        end
    end
    if code ~= modern_profession(api)
        or remote_view(modern, {"IsTradeSkillLinked", "IsTradeSkillGuild", "IsNPCCrafting", "IsDataSourceChanging"})
    then return "partial", "Modern profession changed during scan" end
    local skill, maximum = info.skillLevel, info.maxSkillLevel
    if not valid_rank(skill, maximum) then
        local fallback = ranks[code]
        if fallback and valid_rank(fallback.skill, fallback.max_skill) then
            skill, maximum = fallback.skill, fallback.max_skill
        else
            skill, maximum = nil, nil
        end
    end
    return "complete", "Recipe book complete", {profession = code, skill = skill, max_skill = maximum, recipes = recipes}
end

function Client.open_profession_book(api, family, ranks)
    if not allow_active(api, Client.active) then return "unavailable", "Inactive guild", nil end
    if not ranks then
        local _, _, detected = Client.profession_ranks(api)
        ranks = detected
    end
    local shape = BOOK_APIS[family]
    if shape then
        local status, reason, book = legacy_book(api, family, shape, ranks)
        if status ~= "unavailable" then return status, reason, book end
    end
    return modern_book(api, ranks)
end

function Client.craft_player(api)
    local realm = realm_name(api)
    local player, second = invoke(api, "UnitFullName", "player")
    if not readable_string(api, player) or player == "" then player, second = invoke(api, "UnitName", "player") end
    if not readable_string(api, player) or player == "" then return nil, nil, nil end
    if not realm then
        if readable_string(api, second) and second ~= "" and not player:find("%s") and not player:find("-", 1, true) then
            player = player .. " " .. second
        end
        realm = "Forever"
    elseif readable_string(api, second) and second ~= "" then
        realm = second
    end
    local key, full = Crafts.identity(player, realm)
    return key, full, realm
end

-- The name and the points of one talent tree of one talent group, or nil. The modern call gives
-- `specId, name, description, icon, role, primaryStat, points`. The global GetTalentTabInfo is either the
-- deprecation shim (`specId, name, description, icon, points`) or the old form (`name, icon, points`).
local function read_talent_tab(api, tab, group)
    local info = api.C_SpecializationInfo
    local name, points
    if available(info, "GetSpecializationInfo") then
        local _, tab_name, _, _, _, _, tab_points = invoke(info, "GetSpecializationInfo", tab, false, false, nil, nil, group)
        name, points = tab_name, tab_points
    end
    -- The modern call can exist and still give nothing: an error, or a shape that is not the one above. Then the global one is tried.
    if not (type(name) == "string" and name ~= "" and type(points) == "number") and type(api.GetTalentTabInfo) == "function" then
        local first, second, third, _, fifth = invoke(api, "GetTalentTabInfo", tab, false, false, group)
        if type(first) == "number" then name, points = second, fifth else name, points = first, third end
    end
    if type(name) == "string" and name ~= "" and type(points) == "number" then return name, points end
end

local function talent_group_count(api)
    local count = invoke(api, "GetNumTalentGroups", false, false)
    return (count == 1 or count == 2) and count or 1
end

local function active_talent_group(api, count)
    local group
    if available(api.C_SpecializationInfo, "GetActiveSpecGroup") then
        group = invoke(api.C_SpecializationInfo, "GetActiveSpecGroup", false, false)
    end
    -- The modern call can exist and still give no group 1 or 2. Then the global one is tried.
    if group ~= 1 and group ~= 2 and type(api.GetActiveTalentGroup) == "function" then
        group = invoke(api, "GetActiveTalentGroup", false, false)
    end
    return (group == 1 or group == 2) and group <= count and group or 1
end

-- The class and the talent points of the player in each talent group, for the bot (SYNC.md, "Character
-- talents"). Not verified in game. A missing function turns off only this read. A group with a tree that
-- cannot be read gives nil, so the saved row stays as it was.
function Client.read_talents(api)
    if not allow_active(api, Client.active) then return nil end
    local class = Client.player_class(api):lower()
    if class == "" then return nil end
    -- A client that has the tab count must give a count from 1 to 3. Only a client without it is probed, up to 3 tabs.
    local known = type(api.GetNumTalentTabs) == "function"
    local tabs = known and invoke(api, "GetNumTalentTabs", false, false) or nil
    if known and not (type(tabs) == "number" and tabs >= 1 and tabs <= 3 and tabs == math.floor(tabs)) then return nil end
    local count = talent_group_count(api)
    local groups = {}
    for group = 1, count do
        local trees = {}
        for tab = 1, known and tabs or 3 do
            local name, points = read_talent_tab(api, tab, group)
            if not name then
                if known or tab == 1 then return nil end
                break
            end
            trees[tab] = {name = name, points = points}
        end
        groups[group] = {group = group, trees = trees}
    end
    return {class = class, active_group = active_talent_group(api, count), groups = groups}
end

local OFFICER_PERMISSION = 22
local OFFLINE_ROSTER_HINT = "Show offline guild members to sync guild crafts"

local function guild_roster_count(api)
    local count, online = invoke(api, "GetNumGuildMembers")
    if accessible_value(api, count) and accessible_value(api, online) and row_count(count, 4096) and count > 0 and (online == nil or row_count(online, count)) then
        return count, online
    end
end

-- A roster level is an integer from 1 to 60. Anything else, including a value the game hides, is 0: no evidence.
local function roster_level(level)
    if type(level) ~= "number" then return 0 end
    local ok, valid = pcall(function() return level >= 1 and level <= 60 and level == math.floor(level) end)
    return ok and valid and level or 0
end

local function read_guild_roster(api, count)
    local player, _, realm = Client.craft_player(api)
    local guild, _, _, guild_realm = invoke(api, "GetGuildInfo", "player")
    if not player or not readable_string(api, guild) or guild == "" or not count or not accessible_value(api, guild_realm) then
        return nil, "Guild roster is loading"
    end
    local members, mapping = {}, {}
    local guild_api = api.C_GuildInfo
    if type(guild_realm) ~= "string" or guild_realm == "" then guild_realm = realm end
    local gm = false
    for i = 1, count do
        local name, _, rank, level, _, _, _, _, online, _, class_file = invoke(api, "GetGuildRosterInfo", i)
        if not readable_string(api, name) or not readable_number(api, rank) or not accessible_value(api, online)
            or not accessible_value(api, level) then return nil, "Guild roster is incomplete" end
        local key, full = Crafts.identity(name, guild_realm)
        if not key or members[key] or not row_count(rank, 99) then return nil, "Guild roster is incomplete" end
        if mapping[rank] == nil then
            local flags = invoke(guild_api, "GuildControlGetRankFlags", rank + 1)
            if not accessible_value(api, flags) or (type(flags) == "table" and not accessible_value(api, flags[OFFICER_PERMISSION])) then return nil end
            mapping[rank] = rank == 0 or (type(flags) == "table" and is_true_or_one(flags[OFFICER_PERMISSION]))
        end
        if rank == 0 then gm = true end
        local is_online
        if online ~= nil then is_online = is_true_or_one(online)
        elseif key == player then is_online = true end
        local cf = readable_string(api, class_file) and class_file ~= "" and class_file or nil
        members[key] = {name = full, officer = mapping[rank], rank = rank, online = is_online, level = roster_level(level), class = cf}
    end
    local current_guild = invoke(api, "GetGuildInfo", "player")
    if not gm or not members[player] or count ~= guild_roster_count(api)
        or not readable_string(api, current_guild) or guild ~= current_guild
    then return nil, "Guild roster is incomplete" end
    local local_officer = invoke(guild_api, "IsGuildOfficer")
    if not accessible_value(api, local_officer) then return nil end
    if local_officer == nil then local_officer = invoke(api, "IsGuildOfficer") end
    if not accessible_value(api, local_officer) then return nil end
    if local_officer ~= nil and members[player].rank ~= 0 then
        local local_rank = members[player].rank
        for _, member in pairs(members) do
            if member.rank == local_rank then member.officer = is_true_or_one(local_officer) end
        end
    end
    local key = guild_realm:gsub("%s+", ""):lower() .. ":" .. guild:lower()
    return {key = key, name = guild, members = members, officer = members[player].officer}
end

function Client.guild_roster(api)
    if not allow_active(api, Client.active) then return nil, "No current guild" end
    if not available(api, "GetGuildRosterShowOffline") then return read_guild_roster(api, guild_roster_count(api)) end
    local ok, show_offline = call_api(api, "GetGuildRosterShowOffline")
    if not ok or not accessible_value(api, show_offline) then return nil, OFFLINE_ROSTER_HINT end
    if is_true_or_one(show_offline) then return read_guild_roster(api, guild_roster_count(api)) end
    if not available(api, "SetGuildRosterShowOffline") then return nil, OFFLINE_ROSTER_HINT end
    if Client.in_combat(api) then return nil, OFFLINE_ROSTER_HINT end

    local before = guild_roster_count(api)
    local set = call_api(api, "SetGuildRosterShowOffline", true)
    local read_ok, roster = pcall(function()
        local flag = invoke(api, "GetGuildRosterShowOffline")
        if not set or not accessible_value(api, flag) or not is_true_or_one(flag) then return nil end
        local count, online = guild_roster_count(api)
        -- A changed flag alone does not prove the offline rows have loaded.
        local filtered_count = online or before
        if not count or not filtered_count or count <= filtered_count or (before and count < before) then return nil end
        return read_guild_roster(api, count)
    end)
    local restored = call_api(api, "SetGuildRosterShowOffline", false)
    local checked, still_shown = call_api(api, "GetGuildRosterShowOffline")
    if restored and checked and accessible_value(api, still_shown) and not is_true_or_one(still_shown) and read_ok and roster then return roster, nil, true end
    return nil, OFFLINE_ROSTER_HINT, true
end

function Client.guild_name(api)
    if not Client.in_guild(api) then return nil end
    local guild = invoke(api, "GetGuildInfo", "player")
    if readable_string(api, guild) and guild ~= "" then return guild end
end

function Client.guild_roster_stamp(api)
    if not allow_active(api, Client.active) then return nil end
    local guild = invoke(api, "GetGuildInfo", "player")
    local count, online = guild_roster_count(api)
    if type(guild) ~= "string" or guild == "" or not count then return nil end
    return guild .. "\0" .. tostring(count) .. "\0" .. tostring(online or "")
end

function Client.request_guild_roster(api)
    if allow_active(api, Client.active) then
        if available(api.C_GuildInfo, "GuildRoster") then invoke(api.C_GuildInfo, "GuildRoster")
        else invoke(api, "GuildRoster") end
    end
end

function Client.create_search_box(api, parent)
    local box = Client.create_frame(api, "EditBox", nil, parent)
    if not box or type(box.SetAutoFocus) ~= "function" or type(box.SetText) ~= "function"
        or type(box.GetText) ~= "function" or type(box.ClearFocus) ~= "function" then
        Client.method(box, "Hide")
        return nil
    end
    Client.method(box, "SetAutoFocus", false)
    Client.method(box, "SetFontObject", api.GameFontHighlight or api.GameFontNormal)
    Client.method(box, "SetMaxBytes", 120)
    Client.method(box, "SetTextInsets", 8, 8, 0, 0)
    Client.method(box, "SetScript", "OnEnterPressed", function(self) Client.method(self, "ClearFocus") end)
    Client.method(box, "SetScript", "OnEscapePressed", function(self) Client.method(self, "ClearFocus") end)
    return box
end

function Client.create_orders_paste_box(api, parent)
    local box = Client.create_search_box(api, parent)
    if not box then return nil end
    Client.method(box, "SetMaxBytes", 16384)
    Client.method(box, "SetMultiLine", true)
    Client.method(box, "SetTextInsets", 8, 8, 8, 8)
    return box
end

-- A multi-line edit box for the text of a strategy. The game shows "||" for each "|" sign.
function Client.create_strategy_edit_box(api, parent)
    local box = Client.create_orders_paste_box(api, parent)
    if not box then return nil end
    Client.method(box, "SetScript", "OnEnterPressed", nil)
    if type(api.hooksecurefunc) == "function" and type(api.ChatEdit_InsertLink) == "function" then
        pcall(api.hooksecurefunc, "ChatEdit_InsertLink", function(link)
            if Client.method(box, "HasFocus") and Client.is_active(api) and readable_string(api, link)
                and (link:find("|Hitem:", 1, true) or link:find("|Hspell:", 1, true)) then
                Client.method(box, "Insert", link)
            end
        end)
    end
    return box
end

-- The work order inbox is a load-on-demand add-on of its own. The installer
-- keeps its fixed files and one cache file per account. The game reads that file
-- when the add-on loads, so ask for the load only when the board opens.
Client.INBOX_ADDON = "TigerTeamInbox"
Client.INBOX_GLOBAL = "TigerTeamInboxDB"
Client.INBOX_MAX = 16384

-- The helper file of the inbox add-on is written by the installer alone and
-- the game never saves it, so it can hold a withdrawal that an older copy of the
-- cache cannot take away. It sets this global to the withdrawn epoch of each
-- install that had a binding ("*" names every install), and nothing else.
Client.INBOX_WITHDRAWN_GLOBAL = "TigerTeamInboxWithdrawn"

-- Returns the payload text of the cache, or nil and a reason, then the
-- pairing line of the cache when it holds a text of a fitting size, and then
-- the epoch of that pairing when it is a whole number. Next come the epoch of a
-- withdrawal, when the installer ended every binding up to it, and the epoch of
-- the binding of the payload. The last value is the withdrawal record of the
-- helper file: a table of whole epochs by install id, empty when the helper has
-- none. A cache that is missing, damaged or of another
-- shape reads as nothing, so the caller keeps what it has. An empty cache is
-- the same: only a withdrawal makes the caller drop its orders. The global is
-- read after the load call, not only after a load that reports success: an
-- add-on that is loaded already reports no news. An add-on that was loaded
-- before the installer wrote a withdrawal keeps its old values until the next
-- load of the interface.
function Client.read_orders_inbox(api)
    if Client.in_combat(api) then return nil, "combat" end
    if not allow_active(api, Client.active) then return nil, "unavailable" end
    local owner = type(api.C_AddOns) == "table" and api.C_AddOns or nil
    local load = owner and owner.LoadAddOn or api.LoadAddOn
    if type(load) ~= "function" then return nil, "unavailable" end
    local ok = pcall(load, Client.INBOX_ADDON)
    if not ok then return nil, "load_failed" end
    local function whole(value)
        if type(value) ~= "number" or value % 1 ~= 0 then return nil end
        return value
    end
    local record = {}
    local held = api[Client.INBOX_WITHDRAWN_GLOBAL]
    if type(held) == "table" then
        for install, epoch in pairs(held) do
            if type(install) == "string" and #install <= 128 and whole(epoch) and epoch > 0 then record[install] = epoch end
        end
    end
    local db = api[Client.INBOX_GLOBAL]
    if type(db) ~= "table" then return nil, "empty", nil, nil, nil, nil, record end
    local pairing = db.pairing
    if type(pairing) ~= "string" or #pairing > Client.INBOX_MAX then pairing = nil end
    local epoch, withdrawn, bound = whole(db.pairing_epoch), whole(db.withdrawn_epoch), whole(db.binding_epoch)
    local payload = db.payload
    if type(payload) ~= "string" or #payload > Client.INBOX_MAX then return nil, "invalid", pairing, epoch, withdrawn, bound, record end
    return payload, nil, pairing, epoch, withdrawn, bound, record
end

-- The courier slots of the calendar: six load-on-demand add-ons, TigerTeamCalSlot1 to TigerTeamCalSlot6, that hold the same bytes as
-- CalendarData.lua, so loading one sets the same global. An add-on that was loaded stays loaded until the next reload, so each
-- read needs a slot of its own. The result is {kind = "data", raw = table} or {kind = k} with k one of combat (nothing is
-- read), already_loaded, missing (the game does not list the add-on: it needs one restart), load_failed or empty.
function Client.read_calendar_slot(api, n)
    if not allow_active(api, Client.active) then return {kind = "unavailable"} end
    if Client.reload_blocked(api) then return {kind = "combat"} end
    local name = "TigerTeamCalSlot" .. n
    local owner = type(api.C_AddOns) == "table" and api.C_AddOns or api
    local function ask(fn)
        local call = owner[fn] or api[fn]
        if type(call) ~= "function" then return false end
        local ok, result, reason = pcall(call, name)
        if not ok or not accessible_value(api, result) or not accessible_value(api, reason) then return false end
        return true, result, reason
    end
    local ok, yes = ask("IsAddOnLoaded")
    if ok and yes then return {kind = "already_loaded"} end
    ok, yes = ask("DoesAddOnExist")
    if ok and not yes then return {kind = "missing"} end
    api.TigerQuartermasterCalendar = nil
    local loaded, done, reason = ask("LoadAddOn")
    if not loaded then return {kind = "load_failed"} end
    local raw = api.TigerQuartermasterCalendar
    api.TigerQuartermasterCalendar = nil
    if type(raw) == "table" then return {kind = "data", raw = raw} end
    if not done and reason ~= nil then return {kind = tostring(reason):upper() == "MISSING" and "missing" or "load_failed"} end
    return {kind = "empty"}
end

function Client.send_strategy_message(api, body)
    if not allow_active(api, Client.active) then return false end
    local _, send = resolve_addon_msg_api(api)
    if not send or type(body) ~= "string" or #body + #"TigerQMST" + 1 > 255 then return false end
    local ok, result = pcall(send, "TigerQMST", body, "RAID")
    if not ok or not accessible_value(api, result) then return false end
    return (send_result(result))
end

function Client.send_raid_tools_message(api, body, target)
    if not allow_active(api, Client.active) then return false end
    local _, send = resolve_addon_msg_api(api)
    if not send or type(body) ~= "string" or body == "" or #body + #"TigerQMT" + 1 > 255 then return false end
    local ok, result
    if type(target) == "string" and target ~= "" then
        ok, result = send_whisper(api, send, "TigerQMT", body, target)
    else
        ok, result = pcall(send, "TigerQMT", body, "RAID")
    end
    if not ok or not accessible_value(api, result) then return false end
    return (send_result(result))
end

local function read_aura(api, auras, unit, i, helpful)
    if type(auras) == "function" then
        local ok, data = pcall(auras, unit, i, helpful and "HELPFUL" or "HARMFUL")
        if not ok or type(data) == "nil" then return false end
        if type(data) == "table" and accessible_value(api, data) then
            local read, name, value = pcall(aura_fields, data, helpful and "spellId" or "applications")
            if read then return true, name, value end
        end
        return true
    end
    if helpful and type(api.UnitBuff) == "function" then
        local ok, name, _, _, _, _, _, _, _, _, id = pcall(api.UnitBuff, unit, i)
        return ok and type(name) ~= "nil", name, id
    elseif not helpful and type(api.UnitDebuff) == "function" then
        local ok, name, _, count = pcall(api.UnitDebuff, unit, i)
        return ok and type(name) ~= "nil", name, count
    end
    return false
end

-- Groups needs only the set of names. Other callers get names and spell IDs at the same indexes.
function Client.unit_buffs(api, unit, name_set)
    if type(api) ~= "table" then return {}, {} end
    local names, spell_ids
    if not name_set then names, spell_ids = {}, {} end
    local auras = type(api.C_UnitAuras) == "table" and api.C_UnitAuras.GetAuraDataByIndex
    for i = 1, 40 do
        local more, name, spell_id = read_aura(api, auras, unit, i, true)
        if not more then break end
        if readable_string(api, name) then
            if name_set then
                name_set[name] = true
            else
                names[#names + 1] = name
                if readable_number(api, spell_id) and spell_id > 0 then spell_ids[#names] = spell_id end
            end
        end
    end
    return names, spell_ids
end

function Client.item_id(api, name)
    local instant = item_info_instant_fn(api)
    if instant then
        local ok, id = pcall(instant, name)
        if ok and readable_number(api, id) and id > 0 then return id end
    end
    local info = item_info_fn(api)
    if info then
        local ok, _, link = pcall(info, name)
        if ok and readable_string(api, link) then return (Client.parse_item_link(link)) end
    end
end

function Client.item_spell(api, item)
    local fn = type(api.C_Item) == "table" and api.C_Item.GetItemSpell or api.GetItemSpell
    if type(fn) ~= "function" then return nil end
    local ok, name, id = pcall(fn, item)
    if ok then return type(name) == "string" and name or nil, type(id) == "number" and id > 0 and id or nil end
end

-- How many of an item, by ID or name, are in the bags. Nil when the client cannot tell.
function Client.item_count(api, item)
    local fn = type(api.C_Item) == "table" and api.C_Item.GetItemCount or api.GetItemCount
    if type(fn) ~= "function" or (type(item) ~= "string" and type(item) ~= "number") then return nil end
    local ok, count = pcall(fn, item)
    return ok and readable_number(api, count) and count or nil
end

-- The lowest durability of the equipped items, 0 to 100. Nil with no item that wears.
function Client.lowest_durability(api)
    if type(api.GetInventoryItemDurability) ~= "function" then return nil end
    local lowest
    for slot = 1, 18 do
        local ok, current, max = pcall(api.GetInventoryItemDurability, slot)
        if not ok then return nil end
        if type(current) ~= "nil" or type(max) ~= "nil" then
            if not readable_number(api, current) or not readable_number(api, max) or max <= 0 or current < 0 or current > max then return nil end
            local pct = math.floor(current / max * 100)
            if not lowest or pct < lowest then lowest = pct end
        end
    end
    return lowest
end

local RESIST_INDEX = {fire = 2, nature = 3, frost = 4, shadow = 5, arcane = 6}
function Client.resistance(api, school)
    local index = RESIST_INDEX[school]
    if not index or type(api.UnitResistance) ~= "function" then return nil end
    local ok, base, total = pcall(api.UnitResistance, "player", index)
    if not ok then return nil end
    return readable_number(api, total) and total or readable_number(api, base) and base or nil
end

function Client.clock_text(api)
    return Client.format_clock(api, Client.now(api))
end

-- The local date as "2026-12-07" and a short label "Mon Dec 07". Both nil when the client has no date call.
function Client.date_stamp(api)
    if type(api.date) ~= "function" then return nil end
    local ok, iso = pcall(api.date, "%Y-%m-%d")
    if not ok or type(iso) ~= "string" or not iso:match("^%d%d%d%d%-%d%d%-%d%d$") then return nil end
    local ok_label, label = pcall(api.date, "%a %b %d")
    return iso, ok_label and type(label) == "string" and label or iso
end

-- Tooltip lines of an equipped item (own) or an item string ("item:123:45").
local function tooltip_lines(api, unit_slot, hyperlink)
    local info = type(api.C_TooltipInfo) == "table" and api.C_TooltipInfo or nil
    if not info then return {} end
    local ok, data
    if unit_slot then
        if type(info.GetInventoryItem) ~= "function" then return {} end
        ok, data = pcall(info.GetInventoryItem, "player", unit_slot)
    else
        if type(info.GetHyperlink) ~= "function" then return {} end
        ok, data = pcall(info.GetHyperlink, hyperlink)
    end
    if not ok or type(data) ~= "table" or type(data.lines) ~= "table" then return {} end
    local out = {}
    for _, line in ipairs(data.lines) do
        if type(line) == "table" and type(line.leftText) == "string" then out[#out + 1] = line.leftText end
    end
    return out
end

-- The permanent enchant name from tooltip lines: "Enchanted: Stamina +4" gives "Stamina +4".
local function enchant_from_lines(lines)
    for _, text in ipairs(lines) do
        local name = text:match("^Enchanted: (.+)$")
        if name then return name end
    end
    return nil
end

-- The name of an enchant id, read from the tooltip of an item with that enchant. Cached.
local enchant_names = {}
function Client.enchant_name(api, item_id, enchant_id)
    if type(enchant_id) ~= "number" or enchant_id <= 0 then return nil end
    if enchant_names[enchant_id] then return enchant_names[enchant_id] end
    local name = enchant_from_lines(tooltip_lines(api, nil, "item:" .. (item_id or 0) .. ":" .. enchant_id))
    if name then enchant_names[enchant_id] = name end
    return name
end

-- Item name, quality color, item level, and equip location. Nil fields while the item loads.
function Client.item_basics(api, item_ref)
    local out = {}
    local info_fn = item_info_fn(api)
    if info_fn and item_ref then
        local ok, name, link, quality, level, _, _, _, _, equip_loc = pcall(info_fn, item_ref)
        if ok and accessible_value(api, name) and accessible_value(api, link) and accessible_value(api, level) and accessible_value(api, equip_loc) then
            out.name, out.link, out.level, out.equip_loc = name, link, level, equip_loc
            if readable_number(api, quality) then out.quality = quality end
        end
    end
    local instant = item_info_instant_fn(api)
    if instant and item_ref then
        local ok, _, _, _, equip_loc, _, class_id, subclass_id = pcall(instant, item_ref)
        if ok then out.equip_loc, out.class_id, out.subclass_id = out.equip_loc or equip_loc, class_id, subclass_id end
    end
    return out
end

-- The player's own gear, slot by slot.
function Client.read_gear(api, slots)
    local rows = {}
    for _, slot in ipairs(slots) do
        local row = {slot = slot}
        local called, link = false, nil
        if type(api.GetInventoryItemLink) == "function" then called, link = pcall(api.GetInventoryItemLink, "player", slot) end
        -- A call that failed is not an empty slot: the saved gear scan needs to tell them apart.
        if not called then row.unreadable, link = true, nil end
        if type(link) == "string" then
            local item_id, enchant_id = link:match("item:(%d+):(%d*)")
            row.link, row.item_id, row.enchant_id = link, tonumber(item_id), tonumber(enchant_id) or 0
            row.name = link:match("%[(.-)%]")
            row.color = link:match("|c(%x%x%x%x%x%x%x%x)")
            local basics = Client.item_basics(api, link)
            row.level, row.equip_loc, row.class_id, row.subclass_id = basics.level, basics.equip_loc, basics.class_id, basics.subclass_id
            row.quality = basics.quality
            local lines = tooltip_lines(api, slot)
            row.enchant_name = enchant_from_lines(lines)
            if row.enchant_name and row.enchant_id > 0 then enchant_names[row.enchant_id] = row.enchant_name end
            for _, text in ipairs(lines) do
                local buff, left = text:match("^(.-) %((%d+ %a+)%)$")
                if buff and (slot == 16 or slot == 17) and not text:find("^Durability") then row.weapon_buff = buff .. " (" .. left .. ")" end
            end
            if type(api.GetInventoryItemDurability) == "function" then
                local ok, cur, max = pcall(api.GetInventoryItemDurability, slot)
                if ok and type(cur) == "number" and type(max) == "number" and max > 0 then row.durability = math.floor(cur / max * 100) end
            end
        end
        -- A worn item whose link is not ready is not an empty slot: Gear.check reads it as an incomplete scan.
        if not row.item_id and not row.unreadable then
            -- With no id call, pcall fails too: nothing says that the slot is empty.
            local ok, id = pcall(api.GetInventoryItemID, "player", slot)
            if not ok then row.unreadable = true
            elseif readable_number(api, id) and id > 0 then row.occupied = true end
        end
        rows[#rows + 1] = row
    end
    return rows
end

-- Temporary weapon buffs: {main = {id, minutes}, off = {id, minutes}}.
function Client.weapon_buffs(api)
    if type(api.GetWeaponEnchantInfo) ~= "function" then return {} end
    local ok, has_main, main_ms, _, main_id, has_off, off_ms, _, off_id = pcall(api.GetWeaponEnchantInfo)
    if not ok then return {} end
    local out = {}
    if has_main then out.main = {id = tonumber(main_id) or 0, minutes = math.floor((tonumber(main_ms) or 0) / 60000)} end
    if has_off then out.off = {id = tonumber(off_id) or 0, minutes = math.floor((tonumber(off_ms) or 0) / 60000)} end
    return out
end

-- Spell helpers for Raid Tools. Each returns nil when the client cannot tell.
function Client.spell_name(api, id)
    local fn = type(api.C_Spell) == "table" and api.C_Spell.GetSpellName or nil
    if type(fn) ~= "function" or not readable_number(api, id) then return nil end
    local ok, name = pcall(fn, id)
    return ok and readable_string(api, name) and name or nil
end

-- The spell id of a spell that the player knows, by name.
function Client.known_spell(api, name)
    local fn = type(api.C_Spell) == "table" and api.C_Spell.GetSpellInfo or nil
    if type(fn) ~= "function" or not readable_string(api, name) then return nil end
    local ok, info = pcall(fn, name)
    return ok and type(info) == "table" and accessible_value(api, info) and parsed_number(api, info.spellID) or nil
end

local function cooldown_fields(info)
    return info.startTime, info.duration
end

function Client.spell_cooldown_left(api, id)
    local fn = type(api) == "table" and type(api.C_Spell) == "table" and api.C_Spell.GetSpellCooldown or nil
    if type(fn) ~= "function" or not readable_number(api, id) then return nil end
    local ok, info = pcall(fn, id)
    if not ok or type(info) ~= "table" or not accessible_value(api, info) then return nil end
    local ok_f, raw_start, raw_duration = pcall(cooldown_fields, info)
    if not ok_f then return nil end
    local start, duration = parsed_number(api, raw_start), parsed_number(api, raw_duration)
    if not start or not duration then return nil end
    if start == 0 or duration <= 1.5 then return 0 end
    return math.max(0, start + duration - (Client.monotonic(api) or start))
end

function Client.spell_icon(api, id)
    local fn = type(api.C_Spell) == "table" and api.C_Spell.GetSpellTexture or nil
    if type(fn) ~= "function" or not readable_number(api, id) then return nil end
    local ok, icon = pcall(fn, id)
    return ok and accessible_value(api, icon) and icon or nil
end

-- True while the client blocks addon messages (for example in raid combat).
function Client.chat_lockdown(api)
    local fn = type(api.C_ChatInfo) == "table" and api.C_ChatInfo.InChatMessagingLockdown or nil
    if type(fn) ~= "function" then return false end
    local ok, value = pcall(fn)
    return not ok or not accessible_value(api, value) or value == true or value == 1
end

-- Group tools. Each returns true when the client took the call. Never call these in combat.
local function party_fn(api, name)
    local party = type(api.C_PartyInfo) == "table" and api.C_PartyInfo or nil
    if party and type(party[name]) == "function" then return party[name] end
    return type(api[name]) == "function" and api[name] or nil
end
function Client.invite(api, name)
    local fn = party_fn(api, "InviteUnit")
    if not fn or type(name) ~= "string" or name == "" or Client.in_combat(api) then return false end
    return pcall(fn, name) == true
end
function Client.convert_to_raid(api)
    local fn = party_fn(api, "ConvertToRaid")
    if not fn or Client.in_combat(api) then return false end
    return pcall(fn) == true
end
function Client.set_subgroup(api, index, group)
    if type(api.SetRaidSubgroup) ~= "function" or Client.in_combat(api) then return false end
    local ok, result = pcall(api.SetRaidSubgroup, index, group)
    return ok and accessible_value(api, result) and result ~= false
end
function Client.swap_subgroup(api, a, b)
    if type(api.SwapRaidSubgroup) ~= "function" or Client.in_combat(api) then return false end
    return pcall(api.SwapRaidSubgroup, a, b) == true
end
function Client.promote_assistant(api, name)
    if type(api.PromoteToAssistant) ~= "function" or Client.in_combat(api) then return false end
    return pcall(api.PromoteToAssistant, name) == true
end
function Client.accept_group(api)
    if type(api.AcceptGroup) ~= "function" or Client.in_combat(api) then return false end
    local ok = pcall(api.AcceptGroup)
    if ok and type(api.StaticPopup_Hide) == "function" then pcall(api.StaticPopup_Hide, "PARTY_INVITE") end
    return ok
end
function Client.in_group(api)
    if type(api.IsInGroup) ~= "function" then return false end
    local ok, value = pcall(api.IsInGroup)
    return ok and value == true
end
function Client.party_size(api)
    if type(api.GetNumGroupMembers) ~= "function" then return 0 end
    local ok, n = pcall(api.GetNumGroupMembers)
    return ok and parsed_number(api, n) or 0
end
-- The names of the other players of a party (not a raid), with no realm. Empty when the unit names are not known.
function Client.party_names(api)
    local names = {}
    if type(api.UnitName) ~= "function" then return names end
    for i = 1, 4 do
        local ok, name = pcall(api.UnitName, "party" .. i)
        if ok and readable_string(api, name) and name ~= "" then names[#names + 1] = Rule.strip_realm(name) end
    end
    return names
end
-- Sidebar visibility needs only the player's rank. Do not build the full loot roster here.
function Client.can_view_groups(api, raid_only)
    local ok, raid = false, false
    if type(api.IsInRaid) == "function" then ok, raid = pcall(api.IsInRaid) end
    if not ok or not raid then return not raid_only and Client.in_group(api) end
    if type(api.GetRaidRosterInfo) ~= "function" then return false end
    local player = Rule.lower_trim(Client.player_name(api))
    if player == "" then return false end
    local local_realm = normalize_realm(realm_name(api))
    local rank
    for i = 1, Client.party_size(api) do
        local read, name, value = pcall(api.GetRaidRosterInfo, i)
        if read and readable_string(api, name) and matches_local_player(name, player, local_realm) then
            rank = parsed_number(api, value)
        end
    end
    return rank == 1 or rank == 2
end

-- True or false for the leader of the group (a party or a raid), nil when the client cannot say.
function Client.group_leader(api)
    if type(api.UnitIsGroupLeader) ~= "function" then return nil end
    local ok, value = pcall(api.UnitIsGroupLeader, "player")
    if not ok or not accessible_value(api, value) then return nil end
    return value == true
end

-- Raid-leader check (rank 2 in a raid) without building the full raid roster table.
function Client.is_raid_leader(api)
    if not allow_active(api, Client.active) then return false end
    local ok, raid = false, false
    if type(api.IsInRaid) == "function" then ok, raid = pcall(api.IsInRaid) end
    if not ok or not accessible_value(api, raid) or not raid then return false end
    local leader = Client.group_leader(api)
    if leader ~= nil then return leader end
    if type(api.GetRaidRosterInfo) ~= "function" then return false end
    local player = Rule.lower_trim(Client.player_name(api))
    if player == "" then return false end
    local local_realm = normalize_realm(realm_name(api))
    for i = 1, Client.party_size(api) do
        local read, name, value = pcall(api.GetRaidRosterInfo, i)
        if read and readable_string(api, name) and matches_local_player(name, player, local_realm) then
            return parsed_number(api, value) == 2
        end
    end
    return false
end
function Client.is_guild_member(api, name)
    if not allow_active(api, Client.active) then return false end
    local info = type(api.C_GuildInfo) == "table" and api.C_GuildInfo.MemberExistsByName or nil
    if type(info) ~= "function" or type(name) ~= "string" then return false end
    local ok, value = pcall(info, name)
    return ok and value == true
end

-- The game's combat log file. Nil when the client has no logging call.
function Client.combat_logging(api)
    if type(api.LoggingCombat) ~= "function" then return nil end
    local ok, value = pcall(api.LoggingCombat)
    return ok and value == true
end
function Client.set_combat_logging(api, on)
    if type(api.LoggingCombat) ~= "function" then return false end
    return pcall(api.LoggingCombat, on == true) == true
end
function Client.in_raid_instance(api)
    if type(api.IsInInstance) ~= "function" then return false, nil end
    local ok, inside, kind = pcall(api.IsInInstance)
    local zone = type(api.GetRealZoneText) == "function" and select(2, pcall(api.GetRealZoneText)) or nil
    return ok and inside and kind == "raid", zone
end

-- The game answer of one player in the ready check popup: the roster name and true or false. Nil when the unit has
-- no readable name, or the answer is missing, hidden, or not true, 1, false or 0.
function Client.ready_confirm(api, unit, answer)
    if not readable_string(api, unit) or not accessible_value(api, answer) then return end
    local ready = answer == true or answer == 1
    if not ready and answer ~= false and answer ~= 0 then return end
    local name = Client.ready_name(api, unit)
    if name then return name, ready end
end

function Client.do_ready_check(api)
    if type(api.DoReadyCheck) ~= "function" then return false end
    return pcall(api.DoReadyCheck) == true
end

function Client.shift_down(api)
    if type(api.IsShiftKeyDown) ~= "function" then return false end
    local ok, down = pcall(api.IsShiftKeyDown)
    return ok and down and true or false
end

function Client.unit_exists(api, unit)
    if type(api) ~= "table" or type(api.UnitExists) ~= "function" then return false end
    local ok, value = pcall(api.UnitExists, unit)
    if not ok or not accessible_value(api, value) then return false end
    local ok_b, exists = pcall(is_true_or_one, value)
    return ok_b and exists == true
end

-- Unit reads for the fight recap. Each one returns nil when the client does not answer.
local function unit_call(api, fn_name, unit, ...)
    if type(api) ~= "table" then return nil end
    local fn = api[fn_name]
    if type(fn) ~= "function" then return nil end
    local ok, a, b = pcall(fn, unit, ...)
    if not ok then return nil end
    return a, b
end
-- A player name is the roster name (Client.ready_name): no realm, and a last name joined by a space. An NPC name
-- stays as it is (raw = true).
function Client.unit_name(api, unit, raw)
    if type(api) ~= "table" then return nil end
    if not raw then return Client.ready_name(api, unit) end
    local name = unit_call(api, "UnitName", unit)
    if not readable_string(api, name) or name == "" then return nil end
    return name
end
-- The answer of the game ready check for a unit: true (ready), false (not ready), or nil (waiting, hidden or not known).
function Client.ready_answer(api, unit)
    local status = unit_call(api, "GetReadyCheckStatus", unit)
    if not readable_string(api, status) then return nil end
    if status == "ready" then return true end
    if status == "notready" then return false end
    return nil
end
local function unit_flag(api, fn_name, unit)
    local v = unit_call(api, fn_name, unit)
    if not accessible_value(api, v) or v == nil then return nil end
    local ok, flag = pcall(is_true_or_one, v)
    if not ok then return nil end
    return flag
end
-- True or false; nil when the unit is unknown.
function Client.unit_dead(api, unit)
    return unit_flag(api, "UnitIsDeadOrGhost", unit)
end
function Client.unit_in_range(api, unit)
    return unit_flag(api, "UnitInRange", unit)
end
function Client.unit_group_role(api, unit)
    local role = unit_call(api, "UnitGroupRolesAssigned", unit)
    return readable_string(api, role) and role or nil
end
local texture_probes = setmetatable({}, { __mode = "k" })

-- True when the client finds the texture file. Not verified in game: whether GetTexture gives nil for a
-- missing file (addon/API-EVIDENCE.md). On a client that gives the path back always, the first set wins.
function Client.texture_loads(api, path)
    if type(api) ~= "table" then return false end
    local probe = texture_probes[api]
    if probe == false then return false end
    if not probe then
        local frame = Client.create_frame(api, "Frame", nil, api.UIParent)
        local texture = frame and Client.safe_icon_texture(frame, "ARTWORK") or nil
        if not texture then
            texture_probes[api] = false
            return false
        end
        Client.method(frame, "Hide")
        probe = { frame = frame, texture = texture }
        texture_probes[api] = probe
    end
    Client.method(probe.texture, "SetTexture", nil)
    Client.method(probe.texture, "SetTexture", path)
    local found = Client.method(probe.texture, "GetTexture")
    Client.method(probe.texture, "SetTexture", nil)
    return found ~= nil
end
function Client.unit_classification(api, unit)
    local c = unit_call(api, "UnitClassification", unit)
    return readable_string(api, c) and c or nil
end
-- Current and maximum of health (power_type nil) or of a power, as numbers. Nil when not known or inaccessible.
function Client.unit_amounts(api, unit, power_type)
    local cur_fn, max_fn = power_type and "UnitPower" or "UnitHealth", power_type and "UnitPowerMax" or "UnitHealthMax"
    local cur = unit_call(api, cur_fn, unit, power_type)
    if not readable_number(api, cur) then return nil end
    local max = unit_call(api, max_fn, unit, power_type)
    if not readable_number(api, max) then return nil end
    return cur, max
end

-- Health of a unit as a whole percent, 0 for a dead unit. Nil when the client does not answer.
function Client.unit_health_pct(api, unit)
    local cur, max = Client.unit_amounts(api, unit)
    if not cur or not max or max <= 0 then return nil end
    if cur <= 0 then return 0 end
    return math.min(100, math.max(1, math.floor(cur * 100 / max + 0.5)))
end

local debuff_pool = {}
local debuff_seen = {}

-- Harmful auras of a unit as {name, stacks}, at most max (default 16). Empty when the client does not answer.
-- When into is given, reuses into and its element tables to avoid per-frame combat allocations.
-- When max_valid is given, stops scanning once max_valid unique non-noise debuffs are found.
function Client.unit_debuffs(api, unit, max, into, max_valid, noise)
    if type(api) ~= "table" then
        if into then
            for i = #into, 1, -1 do
                if #debuff_pool < 32 then debuff_pool[#debuff_pool + 1] = into[i] end
                into[i] = nil
            end
            return into
        end
        return {}
    end
    local out = into or {}
    local n = 0
    local auras = type(api.C_UnitAuras) == "table" and api.C_UnitAuras.GetAuraDataByIndex
    for i = 1, max or 16 do
        local more, name, stacks = read_aura(api, auras, unit, i, false)
        if not more then break end
        if readable_string(api, name) and not (noise and noise[name]) and not (max_valid and debuff_seen[name]) then
            if max_valid then debuff_seen[name] = true end
            local count = parsed_number(api, stacks) or 1
            n = n + 1
            local slot = into and out[n]
            if not slot and into and #debuff_pool > 0 then
                slot = debuff_pool[#debuff_pool]
                debuff_pool[#debuff_pool] = nil
                out[n] = slot
            end
            if slot then
                slot.name, slot.stacks = name, math.max(1, math.floor(count))
            else
                out[n] = {name = name, stacks = math.max(1, math.floor(count))}
            end
            if max_valid and n >= max_valid then break end
        end
    end
    if max_valid then
        for k in pairs(debuff_seen) do debuff_seen[k] = nil end
    end
    if into then
        for i = #out, n + 1, -1 do
            if #debuff_pool < 32 then debuff_pool[#debuff_pool + 1] = out[i] end
            out[i] = nil
        end
    end
    return out
end

local function check_boss_cast_unit(api, unit)
    if type(unit) ~= "string" or not Client.unit_exists(api, unit) then return nil, false end
    local name = unit_call(api, "UnitCastingInfo", unit)
    if not readable_string(api, name) or name == "" then
        name = unit_call(api, "UnitChannelInfo", unit)
    end
    if readable_string(api, name) and name ~= "" then return name, true end
    return nil, true
end

-- The spell that a boss casts or channels now. It looks at boss1, then at fallback (the unit that the
-- recap reads for the boss health). It returns the spell name or nil, and true when a boss unit was read.
function Client.boss_cast(api, fallback)
    local name, read1 = check_boss_cast_unit(api, "boss1")
    if name then return name, true end
    if fallback then
        local name2, read2 = check_boss_cast_unit(api, fallback)
        if name2 then return name2, true end
        return nil, read1 or read2
    end
    return nil, read1
end

-- "ready" is the ready check sound. Unknown names play nothing.
function Client.play_sound(api, name)
    if name ~= "ready" or type(api.PlaySound) ~= "function" then return false end
    local kit = type(api.SOUNDKIT) == "table" and api.SOUNDKIT.READY_CHECK or 8960
    return pcall(api.PlaySound, kit, "Master") == true
end

-- Raid markers are a protected action in this client. A secure button of the game sets the
-- marker on a click, also in combat. The button is made once, out of combat; "set" and "clear"
-- are safe if the client sends both the down and the up click.
function Client.create_marker_button(api, parent, index)
    if type(api.CreateFrame) ~= "function" or Client.in_combat(api) then return nil end
    local ok, button = pcall(api.CreateFrame, "Button", nil, parent, "SecureActionButtonTemplate")
    if not ok or not button then return nil end
    pcall(button.SetAttribute, button, "type", "raidtarget")
    pcall(button.SetAttribute, button, "unit", "target")
    pcall(button.SetAttribute, button, "action", index == 0 and "clear" or "set")
    if index ~= 0 then pcall(button.SetAttribute, button, "marker", index) end
    pcall(button.RegisterForClicks, button, "AnyUp", "AnyDown")
    return button
end

local function send_guild_message(api, prefix, body, target)
    if not allow_active(api, Client.active) then return false, "inactive_guild" end
    local _, send = resolve_addon_msg_api(api)
    if not send or type(body) ~= "string" or #body + #prefix + 1 > 255 then return false, "unavailable" end
    local ok, sent
    if target then
        local whisper_target = realm_name(api) and target or Crafts.character_name(target)
        ok, sent = send_whisper(api, send, prefix, body, whisper_target)
    else ok, sent = pcall(send, prefix, body, "GUILD") end
    if not ok or not accessible_value(api, sent) then return false, "send_failed" end
    return send_result(sent)
end

function Client.send_craft_message(api, body, target)
    return send_guild_message(api, Crafts.PREFIX, body, target)
end

-- A Work Orders board message: to the guild channel, or by whisper to one member. It returns true when the
-- game took it, or false and a reason ("throttled" asks the caller to wait). Every message is at most 255 bytes.
function Client.send_board_message(api, body, target)
    return send_guild_message(api, Client.ORDERS_PREFIX, body, target)
end

function Client.capabilities(api)
    local reg, send = resolve_addon_msg_api(api)
    return {
        ui = not not (can_create_frame(api) and api.UIParent and api.GameFontNormal),
        slash = type(api.SlashCmdList) == "table",
        events = can_create_frame(api),
        roster = type(api.IsInRaid) == "function"
            and type(api.GetNumGroupMembers) == "function"
            and type(api.GetRaidRosterInfo) == "function",
        loot = type(api.GetNumLootItems) == "function" and type(api.GetLootSlotInfo) == "function",
        master_loot = type(api.GiveMasterLoot) == "function" and type(api.GetMasterLootCandidate) == "function",
        item_info = not not (item_icon_fn(api) or item_info_fn(api) or item_info_instant_fn(api)),
        trade = type(api.GetTradePlayerItemLink) == "function"
            or type(api.GetTradePlayerItemInfo) == "function",
        addon_msg = reg ~= nil and send ~= nil,
        minimap = not not (api.Minimap and can_create_frame(api)),
        special_frames = type(api.UISpecialFrames) == "table",
        craft_rank = available(api, "GetNumSkillLines", "GetSkillLineInfo")
            or available(api, "GetProfessions", "GetProfessionInfo"),
        craft_trade = available(api, "GetTradeSkillLine", "GetNumTradeSkills", "GetTradeSkillInfo"),
        craft_craft = available(api, "GetCraftDisplaySkillLine", "GetNumCrafts", "GetCraftInfo"),
        craft_modern = available(api.C_TradeSkillUI, "GetAllRecipeIDs", "GetRecipeInfo"),
        talents = available(api.C_SpecializationInfo, "GetSpecializationInfo") or type(api.GetTalentTabInfo) == "function",
    }
end

local function safe_build(value)
    if type(value) ~= "string" and type(value) ~= "number" then return "unavailable" end
    return string.sub(tostring(value):gsub("[^%w%.%-%_]", "?"), 1, 40)
end

function Client.diagnostic(api, info)
    local version, build, interface = "unavailable", "unavailable", "unavailable"
    if type(api.GetBuildInfo) == "function" then
        local ok, v, b, _, i = pcall(api.GetBuildInfo)
        if ok then version, build, interface = safe_build(v), safe_build(b), safe_build(i) end
    end
    local caps = Client.capabilities(api)
    info = info or {}
    return "TQM v" .. Client.ADDON_VERSION
        .. "; version=" .. version
        .. "; build=" .. build
        .. "; interface=" .. interface
        .. "; ui=" .. tostring(caps.ui)
        .. "; slash=" .. tostring(caps.slash)
        .. "; events=" .. tostring(caps.events)
        .. "; roster=" .. tostring(caps.roster)
        .. "; loot=" .. tostring(caps.loot)
        .. "; master_loot=" .. tostring(caps.master_loot)
        .. "; item_info=" .. tostring(caps.item_info)
        .. "; trade=" .. tostring(caps.trade)
        .. "; addon_msg=" .. tostring(caps.addon_msg)
        .. "; minimap=" .. tostring(caps.minimap)
        .. "; special_frames=" .. tostring(caps.special_frames)
        .. "; crafts=rank/" .. tostring(caps.craft_rank) .. ",trade/" .. tostring(caps.craft_trade)
        .. ",craft/" .. tostring(caps.craft_craft) .. ",modern/" .. tostring(caps.craft_modern)
        .. ",guild/" .. tostring(info.craft_roster == true) .. ",deferred/" .. tostring(info.craft_pending or 0)
        .. ",scan/" .. tostring(info.craft_reason or "none")
        .. "; talents=" .. tostring(caps.talents)
        .. "; synced=" .. tostring(info.synced == true)
        .. "; role=" .. tostring(info.role or "idle")
        .. "; outbox=" .. tostring(info.outbox or 0)
        .. "; error=" .. tostring(info.last_error or "none")
        .. (info.error_context and "; error_context=" .. info.error_context or "")
end

local function chat_line(api, text, r, g, b)
    local line = Client.CHAT_PREFIX .. tostring(text)
    local cf = api.DEFAULT_CHAT_FRAME
    if type(cf) == "table" and type(cf.AddMessage) == "function" then
        pcall(cf.AddMessage, cf, line, r, g, b)
    elseif type(api.print) == "function" then
        pcall(api.print, line)
    end
end

function Client.message(api, text)
    chat_line(api, text, 0.910, 0.902, 0.882)
end

function Client.print_notice(api, text)
    local info = type(api.ChatTypeInfo) == "table" and api.ChatTypeInfo["SYSTEM"]
    if type(info) == "table" and type(info.r) == "number" and type(info.g) == "number" and type(info.b) == "number" then
        chat_line(api, text, info.r, info.g, info.b)
    else
        chat_line(api, text, 1.0, 1.0, 0.0)
    end
end

-- Reject a whole observation if one of its values cannot be read.
local function checked_results(api, ok, ...)
    if not ok then return end
    for i = 1, select("#", ...) do
        if not accessible_value(api, select(i, ...)) then return end
    end
    return ...
end

local function checked(api, fn, ...)
    if type(fn) ~= "function" then return end
    return checked_results(api, pcall(fn, ...))
end

function Client.courier_slot(api, kind, n)
    if Client.reload_blocked(api) or not Client.is_active(api) then return end
    local recap = kind == "recap"
    local global = recap and "TigerQuartermasterRecapSlot" or "TigerQuartermasterSync"
    local name = (recap and "TigerTeamRecapSlot" or "TigerTeamSyncSlot") .. n
    local loader = api.C_AddOns or api
    if checked(api, loader.IsAddOnLoaded, name) then return nil, true, true end
    api[global] = nil
    local loaded = checked(api, loader.LoadAddOn, name)
    local data = api[global]
    api[global] = nil
    if loaded and accessible_value(api, data) then return data, true end
end

function Client.bench_clock(api)
    local stamp = checked(api, api.date, "%H:%M", Client.now(api))
    if readable_string(api, stamp) then return stamp end
    local now = Client.now(api)
    return string.format("%02d:%02d", math.floor(now / 3600) % 24, math.floor(now / 60) % 60)
end

function Client.resistance_set(api)
    local set = {name = "Equipped"}
    for _, key in ipairs({"fire", "nature", "frost", "shadow"}) do
        local _, value = checked(api, api.UnitResistance, "player", RESIST_INDEX[key])
        if not readable_number(api, value) or value < 0 or value > 2000 or value % 1 ~= 0 then return end
        set[key] = value
    end
    return set
end

function Client.request_locks(api)
    if not Client.reload_blocked(api) then checked(api, api.RequestRaidInfo) end
end

function Client.instance_locks(api, now)
    if Client.reload_blocked(api) then return end
    local n = checked(api, api.GetNumSavedInstances)
    if not Crafts.integer(n, 0, 100) then return end
    local rows = {}
    for i = 1, n do
        local name, id, reset, _, locked, _, _, _, size, _, bosses = checked(api, api.GetSavedInstanceInfo, i)
        if not readable_string(api, name) or type(locked) ~= "boolean" then return end
        if locked then
            if not (Crafts.integer(id, 1, 9007199254740991) or (type(id) == "string" and id ~= ""))
                or not Crafts.integer(size, 1, 100) or not Crafts.integer(reset, 1, 31536000)
                or not Crafts.integer(bosses, 0, 100) then return end
            local kills = {}
            for j = 1, bosses do
                local boss, _, dead = checked(api, api.GetSavedInstanceEncounterInfo, i, j)
                if not readable_string(api, boss) or type(dead) ~= "boolean" then return end
                if dead then kills[#kills + 1] = boss end
            end
            rows[#rows + 1] = {instance_name = name, lockout_id = id, max_players = size,
                reset_at = now + reset, killed_bosses = kills}
        end
    end
    return rows
end

function Client.container_counts(api, bank)
    local owner = api.C_Container or api
    local totals = {}
    for bag = bank and -1 or 0, bank and 11 or 4 do
        if not bank or bag == -1 or bag > 4 then
            local slots = checked(api, owner.GetContainerNumSlots, bag)
            if not Crafts.integer(slots, 0, 200) or (bag < 1 and slots == 0) then return end
            for slot = 1, slots do
                local ok, item, count = call_api(owner, "GetContainerItemInfo", bag, slot)
                if not ok or not accessible_value(api, item) or not accessible_value(api, count) then return end
                if type(item) == "table" then
                    count, item = item.stackCount, item.itemID
                elseif item then
                    item = checked(api, owner.GetContainerItemID, bag, slot)
                end
                if not accessible_value(api, item) or not accessible_value(api, count) then return end
                if item or count then
                    if not Crafts.integer(item, 1, 2147483647) or not Crafts.integer(count, 1, 100000) then return end
                    totals[item] = (totals[item] or 0) + count
                end
            end
        end
    end
    return totals
end

function Client.guild_bank_enabled(api)
    if type(api.GetNumGuildBankTabs) ~= "function"
        or type(api.GetGuildBankItemInfo) ~= "function"
        or type(api.GetGuildBankItemLink) ~= "function" then
        return false
    end
    if type(api.C_GuildBank) == "table" and type(api.C_GuildBank.IsGuildBankEnabled) == "function" then
        local ok, enabled = pcall(api.C_GuildBank.IsGuildBankEnabled)
        if not ok or not accessible_value(api, enabled) or (enabled ~= true and enabled ~= 1) then
            return false
        end
    end
    return true
end

function Client.is_guild_bank_interaction(api, interaction_type)
    if not readable_number(api, interaction_type) then return false end
    local gb_type = type(api.Enum) == "table" and type(api.Enum.PlayerInteractionType) == "table"
        and api.Enum.PlayerInteractionType.GuildBanker or 10
    return interaction_type == gb_type
end

function Client.guild_bank_viewable_tabs(api)
    if not Client.guild_bank_enabled(api) then return nil end
    local tabs = checked(api, api.GetNumGuildBankTabs)
    if not Crafts.integer(tabs, 1, 16) then return nil end
    local out = {}
    for tab = 1, tabs do
        local viewable = true
        if type(api.GetGuildBankTabInfo) == "function" then
            local ok, _, _, is_viewable = pcall(api.GetGuildBankTabInfo, tab)
            if not ok or not accessible_value(api, is_viewable) then return nil end
            if is_viewable == false then viewable = false end
        end
        if viewable then out[#out + 1] = tab end
    end
    return #out > 0 and out or nil
end

function Client.current_guild_bank_tab(api)
    if type(api.GetCurrentGuildBankTab) ~= "function" then return nil end
    local tab = checked(api, api.GetCurrentGuildBankTab)
    return Crafts.integer(tab, 1, 16) and tab or nil
end

function Client.query_guild_bank_tab(api, tab)
    if not Client.guild_bank_enabled(api) or type(api.QueryGuildBankTab) ~= "function" then return false end
    if not Crafts.integer(tab, 1, 16) then return false end
    local ok = pcall(api.QueryGuildBankTab, tab)
    return ok == true
end

function Client.guild_bank_tab_snapshot(api, tab)
    if not Client.guild_bank_enabled(api) or not Crafts.integer(tab, 1, 16) then return nil, false end
    local raw_slots = api.MAX_GUILDBANK_SLOTS_PER_TAB
    local slots = (accessible_value(api, raw_slots) and Crafts.integer(raw_slots, 1, 200)) and raw_slots or 98
    local parts, complete = {}, true
    for slot = 1, slots do
        local ok_info, texture, item_count, locked = pcall(api.GetGuildBankItemInfo, tab, slot)
        if not ok_info or not accessible_value(api, texture) or not accessible_value(api, item_count) or not accessible_value(api, locked) then
            return nil, false
        end
        local has_texture = texture ~= nil and texture ~= false and texture ~= "" and texture ~= 0
        local occupied = has_texture or (type(item_count) == "number" and item_count > 0)
        if occupied then
            local ok_link, link = pcall(api.GetGuildBankItemLink, tab, slot)
            if not ok_link or not accessible_value(api, link) then return nil, false end
            local id = readable_string(api, link) and tonumber(link:match("item:(%d+)")) or nil
            local lock_mark = locked and ":L" or ""
            local raw_link = readable_string(api, link) and link or ""
            local raw_tex = tostring(texture or "")
            if not Crafts.integer(id, 1, 2147483647) or not Crafts.integer(item_count, 1, 2147483647) then
                complete = false
                parts[#parts + 1] = tostring(slot) .. ":?:" .. raw_tex .. ":" .. tostring(item_count or 0) .. ":" .. raw_link .. lock_mark
            else
                parts[#parts + 1] = tostring(slot) .. ":" .. tostring(id) .. ":" .. raw_tex .. ":" .. tostring(item_count) .. ":" .. raw_link .. lock_mark
            end
        end
    end
    return table.concat(parts, ","), complete
end

function Client.query_guild_bank_tabs(api, queried)
    if not Client.guild_bank_enabled(api) or type(api.QueryGuildBankTab) ~= "function" then return nil, 0 end
    local tabs = checked(api, api.GetNumGuildBankTabs)
    if not Crafts.integer(tabs, 1, 16) then return nil, 0 end
    local to_query, viewable_total = {}, 0
    for tab = 1, tabs do
        local viewable = true
        if type(api.GetGuildBankTabInfo) == "function" then
            local ok, _, _, is_viewable = pcall(api.GetGuildBankTabInfo, tab)
            if not ok or not accessible_value(api, is_viewable) then return nil, 0 end
            if is_viewable == false then viewable = false end
        end
        if viewable then
            viewable_total = viewable_total + 1
            if not queried or not queried[tab] then
                to_query[#to_query + 1] = tab
            end
        end
    end
    for i = 1, #to_query do
        local tab = to_query[i]
        pcall(api.QueryGuildBankTab, tab)
        if queried then queried[tab] = true end
    end
    return #to_query, viewable_total
end

function Client.guild_bank_counts(api)
    if not Client.guild_bank_enabled(api) then return nil, false end
    local tabs = checked(api, api.GetNumGuildBankTabs)
    if not Crafts.integer(tabs, 1, 16) then return nil, false end
    local raw_slots = api.MAX_GUILDBANK_SLOTS_PER_TAB
    local slots = (accessible_value(api, raw_slots) and Crafts.integer(raw_slots, 1, 200)) and raw_slots or 98
    local totals, viewable_tabs, complete = {}, 0, true
    for tab = 1, tabs do
        local viewable = true
        if type(api.GetGuildBankTabInfo) == "function" then
            local ok, _, _, is_viewable = pcall(api.GetGuildBankTabInfo, tab)
            if not ok or not accessible_value(api, is_viewable) then return nil, false end
            if is_viewable == false then viewable = false end
        end
        if viewable then
            viewable_tabs = viewable_tabs + 1
            for slot = 1, slots do
                local ok_info, texture, item_count = pcall(api.GetGuildBankItemInfo, tab, slot)
                if not ok_info or not accessible_value(api, texture) or not accessible_value(api, item_count) then
                    return nil, false
                end
                local has_texture = texture ~= nil and texture ~= false and texture ~= "" and texture ~= 0
                local occupied = has_texture or (type(item_count) == "number" and item_count > 0)
                if occupied then
                    local ok_link, link = pcall(api.GetGuildBankItemLink, tab, slot)
                    if not ok_link or not accessible_value(api, link) then return nil, false end
                    local id = readable_string(api, link) and tonumber(link:match("item:(%d+)")) or nil
                    if not Crafts.integer(id, 1, 2147483647) or not Crafts.integer(item_count, 1, 2147483647) then
                        complete = false
                    else
                        totals[id] = (totals[id] or 0) + item_count
                    end
                end
            end
        end
    end
    if viewable_tabs == 0 then return nil, false end
    return totals, complete
end

function Client.on_taxi(api)
    if type(api.UnitOnTaxi) ~= "function" then return false, false end
    local ok, value = pcall(api.UnitOnTaxi, "player")
    if not ok or not accessible_value(api, value) then return false, false end
    if value ~= nil and type(value) ~= "boolean" and value ~= 0 and value ~= 1 then
        return false, false
    end
    return value == true or value == 1, true
end

function Client.player_faction(api)
    if type(api.UnitFactionGroup) ~= "function" then return nil end
    local ok, faction = pcall(api.UnitFactionGroup, "player")
    if not ok or not readable_string(api, faction) then return nil end
    if faction == "Horde" or faction == "Alliance" then return faction end
    return nil
end

function Client.flight_speed_mult(api)
    local traits = type(api) == "table" and type(api.C_Traits) == "table" and api.C_Traits or nil
    if not traits or type(traits.GetNodeInfo) ~= "function" then return 1.0 end
    local function node_active(cid)
        if not readable_number(api, cid) or cid <= 0 then return false end
        local ok, info = pcall(traits.GetNodeInfo, cid, 110300)
        if not ok or not accessible_value(api, info) or type(info) ~= "table" then return false end
        return readable_number(api, info.activeRank) and info.activeRank > 0
    end
    local seen = {}
    local function try_cid(cid)
        if not readable_number(api, cid) or cid <= 0 or seen[cid] then return false end
        seen[cid] = true
        return node_active(cid)
    end
    if type(traits.GetConfigIDByTreeID) == "function" then
        local ok, cid = pcall(traits.GetConfigIDByTreeID, 1188)
        if ok and try_cid(cid) then return 1.2 end
    end
    if type(traits.GetConfigIDBySystemID) == "function" then
        local ok, cid = pcall(traits.GetConfigIDBySystemID, 1188)
        if ok and try_cid(cid) then return 1.2 end
        local systems = type(api.Enum) == "table" and type(api.Enum.TraitSystem) == "table" and api.Enum.TraitSystem or nil
        if systems then
            for _, sid in pairs(systems) do
                if readable_number(api, sid) then
                    local ok_s, cid_s = pcall(traits.GetConfigIDBySystemID, sid)
                    if ok_s and try_cid(cid_s) then return 1.2 end
                end
            end
        end
    end
    if type(traits.GetConfigsByType) == "function" and type(traits.GetConfigInfo) == "function" then
        local cfg_types = type(api.Enum) == "table" and type(api.Enum.TraitConfigType) == "table"
            and api.Enum.TraitConfigType or nil
        local generic = cfg_types and readable_number(api, cfg_types.Generic) and cfg_types.Generic or 3
        local ok_l, list = pcall(traits.GetConfigsByType, generic)
        if ok_l and accessible_value(api, list) and type(list) == "table" then
            for i = 1, #list do
                local cid = list[i]
                if readable_number(api, cid) and cid > 0 and not seen[cid] then
                    local ok_c, cfg = pcall(traits.GetConfigInfo, cid)
                    if ok_c and accessible_value(api, cfg) and type(cfg) == "table" and type(cfg.treeIDs) == "table" then
                        for ti = 1, #cfg.treeIDs do
                            if readable_number(api, cfg.treeIDs[ti]) and cfg.treeIDs[ti] == 1188 then
                                if try_cid(cid) then return 1.2 end
                                break
                            end
                        end
                    end
                end
            end
        end
    end
    return 1.0
end

local function taxi_map_node_ids(api)
    if type(api) ~= "table" or type(api.GetTaxiMapID) ~= "function"
        or type(api.C_TaxiMap) ~= "table" or type(api.C_TaxiMap.GetAllTaxiNodes) ~= "function" then
        return nil, nil
    end
    local ok_m, map_id = pcall(api.GetTaxiMapID)
    if not ok_m or not readable_number(api, map_id) or map_id <= 0 then return nil, nil end
    local ok_n, raw = pcall(api.C_TaxiMap.GetAllTaxiNodes, map_id)
    if not ok_n or not accessible_value(api, raw) or type(raw) ~= "table" then return nil, nil end
    local by_slot, by_name = {}, {}
    for i = 1, #raw do
        local entry = raw[i]
        if accessible_value(api, entry) and type(entry) == "table"
            and readable_number(api, entry.nodeID) and entry.nodeID > 0 then
            local nid = math.floor(entry.nodeID)
            if readable_number(api, entry.slotIndex) then
                by_slot[math.floor(entry.slotIndex)] = nid
            end
            if readable_string(api, entry.name) and entry.name ~= "" then
                by_name[entry.name] = nid
            end
        end
    end
    return by_slot, by_name
end

function Client.taxi_map_snapshot(api)
    if type(api.NumTaxiNodes) ~= "function" or type(api.TaxiNodeGetType) ~= "function"
        or type(api.TaxiNodeName) ~= "function" then
        return nil
    end
    local ok_n, count = pcall(api.NumTaxiNodes)
    if not ok_n or not readable_number(api, count) then return nil end
    count = math.floor(count)
    if count < 0 or count > 200 then return nil end
    local by_slot, by_name = taxi_map_node_ids(api)
    local origin, nodes = nil, {}
    for i = 1, count do
        local ok_k, kind = pcall(api.TaxiNodeGetType, i)
        local ok_name, node_name = pcall(api.TaxiNodeName, i)
        if ok_k and readable_string(api, kind) and ok_name and readable_string(api, node_name) and node_name ~= "" then
            local nid = (by_slot and by_slot[i]) or (by_name and by_name[node_name]) or nil
            nodes[i] = {name = node_name, kind = kind, node_id = nid}
            if kind == "CURRENT" and not origin then origin = node_name end
        end
    end
    return {origin = origin, nodes = nodes, node_ids_by_name = by_name}
end

function Client.taxi_node_info(api, slot)
    if not readable_number(api, slot) then return nil, nil end
    slot = math.floor(slot)
    if slot < 1 or slot > 200 then return nil, nil end
    local name, kind = nil, nil
    if type(api.TaxiNodeName) == "function" then
        local ok_n, raw_name = pcall(api.TaxiNodeName, slot)
        if ok_n and readable_string(api, raw_name) and raw_name ~= "" then name = raw_name end
    end
    if type(api.TaxiNodeGetType) == "function" then
        local ok_k, raw_kind = pcall(api.TaxiNodeGetType, slot)
        if ok_k and readable_string(api, raw_kind) and raw_kind ~= "" then kind = raw_kind end
    end
    return name, kind
end

function Client.taxi_route_legs(api, slot, snapshot)
    if type(api) ~= "table" or not readable_number(api, slot) then return nil end
    if type(api.GetNumRoutes) ~= "function" or type(api.TaxiGetNodeSlot) ~= "function" then return nil end
    slot = math.floor(slot)
    if slot < 1 or slot > 200 then return nil end
    local ok_r, num_routes = pcall(api.GetNumRoutes, slot)
    if not ok_r or not readable_number(api, num_routes) then return nil end
    num_routes = math.floor(num_routes)
    if num_routes < 1 or num_routes > 50 then return nil end
    local snap_nodes = type(snapshot) == "table" and type(snapshot.nodes) == "table" and snapshot.nodes or nil
    local by_slot, by_name
    local function resolve_slot(s)
        if not readable_number(api, s) then return nil, nil end
        s = math.floor(s)
        if s < 1 or s > 200 then return nil, nil end
        local entry = snap_nodes and snap_nodes[s] or nil
        if entry and type(entry.name) == "string" and entry.name ~= "" then
            return entry.name, entry.node_id
        end
        local name = Client.taxi_node_info(api, s)
        if not name or name == "" then return nil, nil end
        if by_slot == nil and by_name == nil then
            by_slot, by_name = taxi_map_node_ids(api)
        end
        local nid = (by_slot and by_slot[s]) or (by_name and by_name[name])
            or (type(snapshot) == "table" and type(snapshot.node_ids_by_name) == "table" and snapshot.node_ids_by_name[name])
            or nil
        return name, nid
    end
    local legs = {}
    for hop = 1, num_routes do
        local ok_s, src_slot = pcall(api.TaxiGetNodeSlot, slot, hop, true)
        local ok_d, dst_slot = pcall(api.TaxiGetNodeSlot, slot, hop, false)
        if not ok_s or not ok_d then return nil end
        local from_name, from_id = resolve_slot(src_slot)
        local to_name, to_id = resolve_slot(dst_slot)
        if not from_name or not to_name or from_name == to_name then return nil end
        legs[hop] = {from = from_name, to = to_name, from_id = from_id, to_id = to_id}
    end
    return legs
end

local taxi_hooks = setmetatable({}, {__mode = "k"})

function Client.hook_taxi(api, on_take, on_early_landing)
    if type(api) ~= "table" then return false, false end
    local rec = taxi_hooks[api]
    if not rec then
        rec = {hooked_take = false, hooked_early = false}
        taxi_hooks[api] = rec
    end
    rec.on_take = on_take
    rec.on_early = on_early_landing
    if type(api.hooksecurefunc) == "function" then
        if not rec.hooked_take and type(api.TakeTaxiNode) == "function" then
            local ok = pcall(api.hooksecurefunc, "TakeTaxiNode", function(slot)
                if Client.is_active(api) and rec.on_take and readable_number(api, slot) then
                    rec.on_take(slot)
                end
            end)
            if ok then rec.hooked_take = true end
        end
        if not rec.hooked_early and type(api.TaxiRequestEarlyLanding) == "function" then
            local ok = pcall(api.hooksecurefunc, "TaxiRequestEarlyLanding", function()
                if Client.is_active(api) and rec.on_early then
                    rec.on_early()
                end
            end)
            if ok then rec.hooked_early = true end
        end
    end
    return rec.hooked_take, rec.hooked_early
end

function Client.can_request_early_landing(api)
    return type(api) == "table" and type(api.TaxiRequestEarlyLanding) == "function"
end

function Client.request_early_landing(api)
    if not Client.can_request_early_landing(api) then return false end
    local ok = pcall(api.TaxiRequestEarlyLanding)
    return ok == true
end

function Client.after(api, seconds, fn)
    if type(api.C_Timer) == "table" and type(api.C_Timer.After) == "function" then
        return pcall(api.C_Timer.After, seconds, fn) == true
    end
    return false
end

function Client.order_items(api, side)
    local totals = {}
    for i = 1, side == "mail" and 12 or 6 do
        local id, count
        if side == "mail" then
            local _, item, third, qty, quality = checked(api, api.GetSendMailItem, i)
            local link = item and checked(api, api.GetSendMailItemLink, i)
            local linked = Client.parse_item_link(link)
            if linked and quality == nil then
                id, count = linked, third
            else
                id, count = item, qty
            end
        else
            local prefix = side == "player" and "GetTradePlayerItem" or "GetTradeTargetItem"
            local link = checked(api, api[prefix .. "Link"], i)
            local _, _, qty = checked(api, api[prefix .. "Info"], i)
            id, count = type(link) == "string" and tonumber(link:match("item:(%d+)")), qty
        end
        if id and readable_number(api, count) then totals[id] = (totals[id] or 0) + count end
    end
    return totals
end

function Client.cod_senders(api)
    local rows = {}
    local count = checked(api, api.GetInboxNumItems)
    if not Crafts.integer(count, 1, 500) then return rows end
    for i = 1, count do
        local _, _, sender, _, _, cod = checked(api, api.GetInboxHeaderInfo, i)
        if readable_number(api, cod) and cod > 0 then
            rows[#rows + 1] = {index = i, sender = readable_string(api, sender) and sender or "Unknown", cod = cod}
        end
    end
    return rows
end

function Client.fill_order_mail(api, recipient, order)
    if Client.reload_blocked(api) or not recipient or not order:match("^wo_[%w_-]+$") then return false end
    local box = api.SendMailCODButton
    if not call_method(box, "SetChecked", false) then return false end
    if type(api.SetSendMailCOD) == "function" and not pcall(api.SetSendMailCOD, 0) then return false end
    if type(api.GetSendMailCOD) == "function" and checked(api, api.GetSendMailCOD) ~= 0 then return false end
    local ok, flag = call_method(box, "GetChecked")
    if not ok or not accessible_value(api, flag) or flag then return false end
    return call_method(api.SendMailNameEditBox, "SetText", recipient)
        and call_method(api.SendMailSubjectEditBox, "SetText", "TQM " .. order)
end

function Client.guild_win(api, line)
    if Client.reload_blocked(api) or Client.chat_lockdown(api) or qa or #line > 255 then return false end
    local send = (api.C_ChatInfo and api.C_ChatInfo.SendChatMessage) or api.SendChatMessage
    local ok, result = pcall(send, line, "GUILD")
    return ok and accessible_value(api, result) and send_result(result)
end

-- Keep the secure button off the hub's frame tree. A protected child would lock the hub in combat.
function Client.create_target_button(api)
    if Client.reload_blocked(api) or type(api.RegisterStateDriver) ~= "function" then return end
    local ok, button = pcall(api.CreateFrame, "Button", nil, api.UIParent, "SecureActionButtonTemplate")
    if not ok or not button then return end
    call_method(button, "Hide")
    if not call_method(button, "SetAttribute", "type", "target") then return end
    local registered, result = pcall(api.RegisterStateDriver, button, "visibility", "[combat] hide")
    if not registered or result == false then return end
    call_method(button, "RegisterForClicks", "AnyUp", "AnyDown")
    return button
end

function Client.loot_tooltip(api, lookup)
    local function append(tip, id)
        if Client.reload_blocked(api) or not readable_number(api, id) or not Client.is_active(api) then return end
        local line = lookup(id)
        if line then Client.method(tip, "AddLine", line, 0.72, 0.71, 0.67) end
    end
    local processor, kinds = api.TooltipDataProcessor, (api.Enum or {}).TooltipDataType
    if processor and kinds and kinds.Item and pcall(processor.AddTooltipPostCall, kinds.Item, function(tip, data)
        if accessible_value(api, data) and type(data) == "table" then append(tip, data.id) end
    end) then return end
    call_method(api.GameTooltip, "HookScript", "OnTooltipSetItem", function(tip)
        if Client.reload_blocked(api) then return end
        local _, link = checked(api, tip.GetItem, tip)
        if readable_string(api, link) then append(tip, tonumber(link:match("item:(%d+)"))) end
    end)
end

local WATCHED_EVENTS = {
    "TRADE_TARGET_ITEM_CHANGED", "MAIL_SHOW", "MAIL_CLOSED", "MAIL_SEND_INFO_UPDATE", "MAIL_INBOX_UPDATE",
    "BANKFRAME_OPENED", "BANKFRAME_CLOSED", "PLAYERBANKSLOTS_CHANGED", "UPDATE_INSTANCE_INFO",
    "GUILDBANKFRAME_OPENED", "GUILDBANKFRAME_CLOSED", "GUILDBANKBAGSLOTS_CHANGED", "GUILDBANK_UPDATE_TABS",
    "PLAYER_INTERACTION_MANAGER_FRAME_SHOW", "PLAYER_INTERACTION_MANAGER_FRAME_HIDE",
    "PLAYER_CONTROL_LOST", "PLAYER_CONTROL_GAINED", "TAXIMAP_OPENED", "TAXIMAP_CLOSED",
    "BOSS_KILL", "ENCOUNTER_START", "ENCOUNTER_END",
    "ADDON_LOADED",
    "PLAYER_LOGIN",
    "PLAYER_ENTERING_WORLD",
    "PLAYER_LOGOUT",
    "GROUP_ROSTER_UPDATE",
    "RAID_ROSTER_UPDATE",
    "ZONE_CHANGED_NEW_AREA",
    "UNIT_CONNECTION",
    "PARTY_LOOT_METHOD_CHANGED",
    "LOOT_OPENED",
    "LOOT_SLOT_CLEARED",
    "LOOT_CLOSED",
    "CHAT_MSG_LOOT",
    "CHAT_MSG_WHISPER",
    "BAG_UPDATE_DELAYED",
    "TRADE_SHOW",
    "TRADE_PLAYER_ITEM_CHANGED",
    "TRADE_CLOSED",
    "UI_INFO_MESSAGE",
    "UI_ERROR_MESSAGE",
    "CHAT_MSG_ADDON",
    "CHAT_MSG_SYSTEM",
    "GET_ITEM_INFO_RECEIVED",
    "PLAYER_REGEN_DISABLED",
    "PLAYER_REGEN_ENABLED",
    "GUILD_ROSTER_UPDATE",
    "PLAYER_GUILD_UPDATE",
    "GUILD_RANKS_UPDATE",
    "TRADE_SKILL_SHOW",
    "TRADE_SKILL_UPDATE",
    "TRADE_SKILL_CLOSE",
    "TRADE_SKILL_DATA_SOURCE_CHANGED",
    "TRADE_SKILL_LIST_UPDATE",
    "CRAFT_SHOW",
    "CRAFT_UPDATE",
    "CRAFT_CLOSE",
    "PLAYER_TALENT_UPDATE",
    "ACTIVE_TALENT_GROUP_CHANGED",
    "CHARACTER_POINTS_CHANGED",
    "PLAYER_EQUIPMENT_CHANGED",
    "UNIT_INVENTORY_CHANGED",
}

local GATE_EVENTS = {
    ADDON_LOADED = true,
    PLAYER_LOGIN = true,
    PLAYER_ENTERING_WORLD = true,
    PLAYER_LOGOUT = true,
    PLAYER_GUILD_UPDATE = true,
    GUILD_ROSTER_UPDATE = true,
    GUILD_RANKS_UPDATE = true,
}

function Client.sync_watched_events(events, active)
    if type(events) ~= "table" then return end
    for i = 1, #WATCHED_EVENTS do
        local ev = WATCHED_EVENTS[i]
        if not GATE_EVENTS[ev] then
            if active then
                pcall(events.RegisterEvent, events, ev)
            elseif type(events.UnregisterEvent) == "function" then
                pcall(events.UnregisterEvent, events, ev)
            end
        end
    end
end

function Client.bind_tt(api)
    local db = api.TigerQuartermasterDB
    api.SLASH_TIGERQM4 = nil
    if db and db.ui and db.ui.disable_tt then return end
    if type(api.SlashCmdList) == "table" then
        for name in pairs(api.SlashCmdList) do
            if type(name) == "string" then
                local i = 1
                while true do
                    local val = api["SLASH_" .. name .. i]
                    if val == nil then break end
                    if accessible_value(api, val) and type(val) == "string" and #val == 3 and val:lower() == "/tt" then
                        return
                    end
                    i = i + 1
                end
            end
        end
    end
    for key, value in pairs(api) do
        if accessible_value(api, value) and type(value) == "string" and #value == 3 and value:lower() == "/tt"
            and type(key) == "string" and key:sub(1, 6) == "SLASH_" and key:match("^SLASH_.+%d+$")
        then
            return
        end
    end
    api.SLASH_TIGERQM4 = "/tt"
end

-- Binds /qm slash command and guarded event + OnUpdate frame.
function Client.bind(api, addon_name, handlers)
    if type(api.SlashCmdList) ~= "table" then
        return nil, "slash_api_unavailable"
    end
    local active = Client.active
    local registered = pcall(function()
        api.SLASH_TIGERQM1 = "/qm"
        api.SLASH_TIGERQM2 = "/tigerqm"
        api.SLASH_TIGERQM3 = "/tigerteam"
        api.SlashCmdList.TIGERQM = function(msg)
            if not Client.is_active(api) or not allow_active(api, active) then
                if Client.in_guild(api) and not Client.guild_name(api) then
                    Client.message(api, "Guild information is still loading. Try /qm again in a moment.")
                else
                    Client.message(api, "Quartermaster works on Tiger Team characters. Try /qm on your guild character.")
                end
                return
            end
            if handlers.on_command then return handlers.on_command(msg) end
        end
    end)
    if not registered then
        return nil, "slash_registration_unavailable"
    end
    if not can_create_frame(api) then
        return nil, "event_frame_unavailable"
    end
    local events = Client.create_frame(api, "Frame", "TigerQuartermasterEventFrame")
    if not events then
        return nil, "event_frame_unavailable"
    end
    local ok = pcall(function()
        for i = 1, #WATCHED_EVENTS do
            local ev = WATCHED_EVENTS[i]
            if GATE_EVENTS[ev] then pcall(events.RegisterEvent, events, ev) end
        end
        if Client.is_active(api) then Client.sync_watched_events(events, true) end
        events:SetScript("OnEvent", function(_, event, ...)
            if ROSTER_INVALIDATE_EVENTS[event] then roster_snap[api] = nil end
            if event == "ADDON_LOADED" then
                local loaded_name = ...
                if loaded_name == addon_name and handlers.on_ready then
                    handlers.on_ready()
                end
            elseif event == "PLAYER_LOGIN" then
                Client.bind_tt(api)
            elseif handlers.on_event then
                local gate_active = allow_active(api, active)
                if not gate_active and not GATE_EVENTS[event] then return end
                local started = gate_active and qa and qa_begin(api, event, ...)
                handlers.on_event(event, ...)
                if started then qa_end(api, event, started) end
            end
        end)
        local elapsed_acc = 0
        local installed, err = pcall(events.SetScript, events, "OnUpdate", function(_, elapsed)
            if type(elapsed) ~= "number" or elapsed <= 0 then return end
            if qa and allow_active(api, active) then qa_frame(elapsed) end
            if handlers.on_frame then handlers.on_frame() end
            elapsed_acc = elapsed_acc + elapsed
            if elapsed_acc >= 0.5 then
                local dt = elapsed_acc
                elapsed_acc = 0
                if not allow_active(api, active) then return end
                local started = qa and qa_begin(api, "tick")
                if handlers.on_tick then handlers.on_tick(dt) end
                if started then qa_end(api, "tick", started) end
            end
        end)
        if not installed and Client.script_error then pcall(Client.script_error, "startup", err) end
    end)
    if not ok then
        return nil, "event_api_unavailable"
    end
    return events
end

if type(ns) == "table" then ns.ClientAdapter = Client end
return Client
