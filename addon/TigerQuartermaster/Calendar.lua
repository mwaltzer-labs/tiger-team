local _, ns = ...

-- The guild calendar. Two sides, and no UI and no game API in this file:
--
--   Data   The member installer writes the upcoming events to CalendarData.lua (global
--          TigerQuartermasterCalendar). Calendar.load checks it and gives it out. It never raises an
--          error: a missing global, another schema or a bad entry gives less data, not a failure.
--   Outbox A member action (sign up, withdraw, away, create, edit, move, cancel) becomes a command
--          in the saved variables of the account (db.calendar). The installer sends it with the update
--          key of the member. The server applies the same rules as Discord and the website. The
--          receipt comes back in CalendarData.lua. The addon never decides a result.
--
-- addon/SYNC.md, "Guild calendar in the member installer", is the contract.
local Calendar = {}

Calendar.SCHEMA = 1
Calendar.MAX_QUEUE = 8
Calendar.MAX_RESULTS = 20
Calendar.MAX_EVENTS = 80

local MAX = {
    revision = 80, title = 480, notes = 1200, name = 128, label = 240, zone = 64, token = 40,
    names = 50, options = 4, away = 10, receipts = 32, message = 800,
}
local MAX_SEQ = 9007199254740991
local kinds = {dungeon = true, battleground = true, raid = true, general = true}
local event_status = {draft = true, published = true, cancelled = true}
local signup_state = {confirmed = true, waiting = true}
local away_reasons = {work = true, family = true, travel = true, other = true}
local seats = {melee = true, ranged = true}
local outcomes = {applied = true, refused = true, unconfirmed = true}
local function integer(value, min, max)
    return type(value) == "number" and value >= min and value <= max and value == math.floor(value)
end

-- A text from the installer holds no control character, and each "|" sign is doubled, so it shows as one sign
-- and never starts a color, texture, link or hidden-text code.
local function text(value, max)
    if type(value) ~= "string" or #value > max or value:find("%c") then return nil end
    if value:gsub("||", ""):find("|", 1, true) then return nil end
    return value
end

local function token(value, max)
    return type(value) == "string" and #value >= 1 and #value <= (max or 12) and value:match("^[A-Za-z0-9_%-]+$") ~= nil
end

local function event_id(value)
    return type(value) == "string" and #value == 16 and value:match("^[a-f0-9]+$") ~= nil
end

local function command_id(value)
    return type(value) == "string" and #value >= 8 and #value <= 120 and value:match("^[A-Za-z0-9:_%-]+$") ~= nil
end

local function binding_id(value)
    return type(value) == "string" and #value == 32 and value:match("^[0-9a-f]+$") ~= nil
end

local function valid_date(value)
    if type(value) ~= "string" then return false end
    local y, m, d = value:match("^(%d%d%d%d)%-(%d%d)%-(%d%d)$")
    if not y then return false end
    y, m, d = tonumber(y), tonumber(m), tonumber(d)
    if y < 2000 or m < 1 or m > 12 or d < 1 then return false end
    local days = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31}
    if y % 4 == 0 and (y % 100 ~= 0 or y % 400 == 0) then days[2] = 29 end
    return d <= days[m]
end
Calendar.valid_date = valid_date

local function date_number(value)
    if not valid_date(value) then return nil end
    local y, m, d = value:match("^(%d%d%d%d)%-(%d%d)%-(%d%d)$")
    y, m, d = tonumber(y), tonumber(m), tonumber(d)
    if m <= 2 then y = y - 1 end
    local era = math.floor(y / 400)
    local year = y - era * 400
    local month = m + (m > 2 and -3 or 9)
    return era * 146097 + year * 365 + math.floor(year / 4) - math.floor(year / 100)
        + math.floor((153 * month + 2) / 5) + d - 1
end

local function number_date(n)
    local era = math.floor(n / 146097)
    local day = n - era * 146097
    local year = math.floor((day - math.floor(day / 1460) + math.floor(day / 36524) - math.floor(day / 146096)) / 365)
    local y = year + era * 400
    local doy = day - (365 * year + math.floor(year / 4) - math.floor(year / 100))
    local month = math.floor((5 * doy + 2) / 153)
    local d = doy - math.floor((153 * month + 2) / 5) + 1
    local m = month + (month < 10 and 3 or -9)
    if m <= 2 then y = y + 1 end
    return string.format("%04d-%02d-%02d", y, m, d)
end

function Calendar.add_days(value, n)
    local day = date_number(value)
    if not day or type(n) ~= "number" or n ~= math.floor(n) then return nil end
    local result = number_date(day + n)
    return valid_date(result) and result or nil
end

function Calendar.selectable_date(day, today)
    return valid_date(day) and valid_date(today) and day >= today
end

function Calendar.picker_time(hour, minute, pm)
    if type(hour) ~= "number" or hour < 1 or hour > 12 or hour ~= math.floor(hour)
        or (minute ~= 0 and minute ~= 15 and minute ~= 30 and minute ~= 45) or type(pm) ~= "boolean" then return nil end
    return string.format("%02d:%02d", hour % 12 + (pm and 12 or 0), minute)
end

function Calendar.days_between(a, b)
    local first, last = date_number(a), date_number(b)
    if not first or not last then return nil end
    return last - first
end

function Calendar.weekday(value)
    local day = date_number(value)
    if not day then return nil end
    return (day + 3) % 7
end

-- The label of a day in the one form of the addon: "Wed Dec 09". The text itself when it is not a day.
local WEEKDAY_NAMES = {"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"}
local MONTH_NAMES = {"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"}
function Calendar.day_label(value)
    local weekday = Calendar.weekday(value)
    local month = type(value) == "string" and tonumber(value:sub(6, 7)) or nil
    if not weekday or not MONTH_NAMES[month or 0] then return value end
    return WEEKDAY_NAMES[weekday + 1] .. " " .. MONTH_NAMES[month] .. " " .. value:sub(9, 10)
end

function Calendar.month_add(month, n)
    if type(month) ~= "string" or not month:match("^%d%d%d%d%-%d%d$") or type(n) ~= "number" or n ~= math.floor(n) then return nil end
    local y, m = tonumber(month:sub(1, 4)), tonumber(month:sub(6, 7))
    if not valid_date(month .. "-01") then return nil end
    local index = y * 12 + m - 1 + n
    local result = string.format("%04d-%02d", math.floor(index / 12), index % 12 + 1)
    return valid_date(result .. "-01") and result or nil
end

function Calendar.month_grid(month)
    if type(month) ~= "string" then return nil end
    local first = month .. "-01"
    local weekday = Calendar.weekday(first)
    local next_month = Calendar.month_add(month, 1)
    if not weekday or not next_month then return nil end
    local last = Calendar.add_days(next_month .. "-01", -1)
    local count = math.ceil((weekday + tonumber(last:sub(9, 10))) / 7) * 7
    local result = {}
    for i = 1, count do result[i] = Calendar.add_days(first, i - weekday - 1) end
    return result
end

local function valid_clock(value)
    if type(value) ~= "string" then return false end
    local h, m = value:match("^(%d%d):(%d%d)$")
    return h ~= nil and tonumber(h) <= 23 and tonumber(m) <= 59
end
function Calendar.selectable_time(day, clock, today, now_clock)
    if not Calendar.selectable_date(day, today) or not valid_clock(clock) or not valid_clock(now_clock) then return false end
    return day > today or clock > now_clock
end

function Calendar.next_slot(today, now_clock)
    if not valid_date(today) or not valid_clock(now_clock) then return nil, nil end
    if now_clock < "19:00" then return today, "19:00" end
    local minutes = tonumber(now_clock:sub(1, 2)) * 60 + tonumber(now_clock:sub(4, 5))
    minutes = (math.floor(minutes / 15) + 1) * 15
    if minutes >= 1440 then return Calendar.add_days(today, 1), "00:00" end
    return today, string.format("%02d:%02d", math.floor(minutes / 60), minutes % 60)
end

-- Convert UTC to the guild clock, including the US Central daylight-saving rules.
function Calendar.guild_now(date_fn, now)
    if type(date_fn) ~= "function" or type(now) ~= "number" then return nil, nil end
    local utc_day = date_fn("!%Y-%m-%d", now)
    local utc_clock = date_fn("!%H:%M", now)
    if not valid_date(utc_day) or not valid_clock(utc_clock) then return nil, nil end
    local year = utc_day:sub(1, 4)
    local march = year .. "-03-01"
    local november = year .. "-11-01"
    local spring = Calendar.add_days(march, (7 - Calendar.weekday(march)) % 7 + 7)
    local fall = Calendar.add_days(november, (7 - Calendar.weekday(november)) % 7)
    local dst = (utc_day > spring or (utc_day == spring and utc_clock >= "08:00"))
        and (utc_day < fall or (utc_day == fall and utc_clock < "07:00"))
    local shifted = now - (dst and 5 or 6) * 3600
    return date_fn("!%Y-%m-%d", shifted), date_fn("!%H:%M", shifted)
end

-- Valid UTF-8 without control characters, at most `max` bytes. A paragraph can hold line breaks.
local function plain(s, max, paragraph)
    if type(s) ~= "string" or #s > max then return false end
    local i = 1
    while i <= #s do
        local a = s:byte(i)
        local n, value
        if a < 128 then n, value = 1, a
        elseif a >= 194 and a <= 223 then n, value = 2, a - 192
        elseif a >= 224 and a <= 239 then n, value = 3, a - 224
        elseif a >= 240 and a <= 244 then n, value = 4, a - 240
        else return false end
        if i + n - 1 > #s then return false end
        for j = 1, n - 1 do
            local b = s:byte(i + j)
            if b < 128 or b > 191 then return false end
            value = value * 64 + b - 128
        end
        if (n == 3 and value < 2048) or (n == 4 and value < 65536) or value > 1114111
            or (value >= 55296 and value <= 57343) then return false end
        local line_break = paragraph and (value == 10 or value == 13)
        if not line_break and (value < 32 or (value >= 127 and value <= 159) or value == 8232 or value == 8233) then return false end
        i = i + n
    end
    return true
end

-- ----- Data

local loaded = {events = {}, away = {}, receipts = {}, viewer = {can_manage = false, can_create = {}}}

local function name_list(value, count)
    local out = {}
    if type(value) ~= "table" then return out, count end
    for i = 1, math.min(#value, MAX.names) do
        local name = text(value[i], MAX.name)
        if name and name ~= "" then out[#out + 1] = name end
    end
    return out, math.max(count, #out)
end

-- The roster rows of one list, as the Discord card shows them: name, signup number, class key and seat, and the planned
-- group and the game name of the character when the file has them. A row that is
-- not valid is dropped. The names of the list stay the data of old files, so a file without rows still shows names.
local function row_list(value)
    local out = {}
    if type(value) ~= "table" then return out end
    for i = 1, math.min(#value, MAX.names) do
        local row = value[i]
        if type(row) == "table" then
            local name = text(row.name, MAX.name)
            if name and name ~= "" and integer(row.seq, 1, 1000000000) then
                local class = type(row.class) == "string" and #row.class <= 20 and row.class:match("^[a-z]*$") and row.class or ""
                local character = text(row.character, MAX.name)
                out[#out + 1] = {name = name, seq = row.seq, class = class, seat = seats[row.seat] and row.seat or "",
                    group = integer(row.group, 1, 8) and row.group or nil, character = character ~= "" and character or nil}
            end
        end
    end
    return out
end

local function option_list(value)
    local out = {}
    if type(value) ~= "table" then return out end
    for i = 1, math.min(#value, MAX.options) do
        local row = value[i]
        if type(row) == "table" and token(row.id) and text(row.label, MAX.label) and row.label ~= ""
            and (row.capacity == nil or integer(row.capacity, 1, 500)) then
            local confirmed_count = integer(row.confirmed_count, 0, 100000) and row.confirmed_count or 0
            local waiting_count = integer(row.waiting_count, 0, 100000) and row.waiting_count or 0
            local confirmed, shown_confirmed = name_list(row.confirmed, confirmed_count)
            local waiting, shown_waiting = name_list(row.waiting, waiting_count)
            out[#out + 1] = {id = row.id, label = row.label, capacity = row.capacity, allowed = row.allowed ~= false,
                confirmed = confirmed, waiting = waiting, confirmed_count = shown_confirmed, waiting_count = shown_waiting,
                confirmed_rows = row_list(row.confirmed_rows), waiting_rows = row_list(row.waiting_rows)}
        end
    end
    return out
end

local function event_row(row)
    if type(row) ~= "table" or not event_id(row.id) or not integer(row.version, 1, 2147483647) or not kinds[row.kind]
        or not event_status[row.status] then return nil end
    local title = text(row.title, MAX.title)
    if not title or title == "" or not integer(row.starts_at, 1, 99999999999) or not integer(row.ends_at, 1, 99999999999) then return nil end
    local options = option_list(row.options)
    if #options == 0 then return nil end
    local mine
    if type(row.mine) == "table" and token(row.mine.option) and signup_state[row.mine.status] then
        mine = {option = row.mine.option, status = row.mine.status}
    end
    local unofficial, optional
    if type(row.unofficial) == "boolean" then unofficial = row.unofficial end
    if type(row.optional) == "boolean" then optional = row.optional end
    return {
        id = row.id, version = row.version, kind = row.kind, unofficial = unofficial, optional = optional, title = title, notes = text(row.notes, MAX.notes) or "",
        starts_at = row.starts_at, ends_at = row.ends_at,
        signup_closes_at = integer(row.signup_closes_at, 0, 99999999999) and row.signup_closes_at or row.starts_at,
        day = valid_date(row.day) and row.day or nil, time_zone = text(row.time_zone, MAX.zone) or "",
        local_date = valid_date(row.local_date) and row.local_date or nil, local_time = valid_clock(row.local_time) and row.local_time or nil,
        status = row.status, held = row.held == true, capacity = integer(row.capacity, 1, 500) and row.capacity or nil,
        mine_organizer = row.mine_organizer == true, can_edit = row.can_edit == true, can_cancel = row.can_cancel == true,
        mine = mine, options = options,
    }
end

local function receipt_row(row)
    if type(row) ~= "table" or not command_id(row.command_id) or not outcomes[row.outcome] then return nil end
    local message = text(row.message or "", MAX.message)
    if not message or type(row.op) ~= "string" or type(row.subject) ~= "string" then return nil end
    return {
        command_id = row.command_id, op = row.op, subject = row.subject, outcome = row.outcome,
        reason = token(row.reason or "", 40) and row.reason or "", message = message, result = token(row.result or "", 20) and row.result or "",
        event_id = event_id(row.event_id) and row.event_id or "", at = integer(row.at, 0, 99999999999) and row.at or 0,
    }
end

-- Check the global of CalendarData.lua. Anything wrong gives an empty calendar, never an error.
function Calendar.load(raw)
    loaded = {events = {}, away = {}, receipts = {}, viewer = {can_manage = false, can_create = {}}}
    if type(raw) ~= "table" or raw.schema ~= Calendar.SCHEMA then return false end
    loaded.revision = type(raw.revision) == "string" and #raw.revision <= MAX.revision and raw.revision or nil
    loaded.generated_at = integer(raw.generated_at, 0, 99999999999) and raw.generated_at or nil
    loaded.seq = integer(raw.seq, 1, MAX_SEQ) and raw.seq or 0
    if valid_date(raw.covers_from) and valid_date(raw.covers_to) and raw.covers_from <= raw.covers_to then
        loaded.covers_from, loaded.covers_to = raw.covers_from, raw.covers_to
    end
    loaded.more = raw.more == true
    if type(raw.viewer) == "table" then
        loaded.viewer.can_manage = raw.viewer.can_manage == true
        for _, kind in ipairs(type(raw.viewer.can_create) == "table" and raw.viewer.can_create or {}) do
            if kinds[kind] then loaded.viewer.can_create[#loaded.viewer.can_create + 1] = kind end
        end
    end
    for i = 1, math.min(type(raw.events) == "table" and #raw.events or 0, Calendar.MAX_EVENTS) do
        local event = event_row(raw.events[i])
        if event then loaded.events[#loaded.events + 1] = event end
    end
    table.sort(loaded.events, function(a, b)
        if a.starts_at ~= b.starts_at then return a.starts_at < b.starts_at end
        return a.id < b.id
    end)
    for i = 1, math.min(type(raw.away) == "table" and #raw.away or 0, MAX.away) do
        local row = raw.away[i]
        if type(row) == "table" and text(row.id, MAX.token) and row.id ~= "" and valid_date(row.from) and valid_date(row.to)
            and away_reasons[row.reason] then
            loaded.away[#loaded.away + 1] = {id = row.id, from = row.from, to = row.to, reason = row.reason}
        end
    end
    for i = 1, math.min(type(raw.receipts) == "table" and #raw.receipts or 0, MAX.receipts) do
        local receipt = receipt_row(raw.receipts[i])
        if receipt then loaded.receipts[#loaded.receipts + 1] = receipt end
    end
    return true
end

function Calendar.events() return loaded.events end
function Calendar.away() return loaded.away end
function Calendar.viewer() return loaded.viewer end
function Calendar.revision() return loaded.revision end
function Calendar.generated_at() return loaded.generated_at end
function Calendar.receipts() return loaded.receipts end

-- The guild days that the events list covers in full, and whether the server cut the list at its cap. The days are
-- nil in a file that has no coverage.
function Calendar.coverage()
    return {from = loaded.covers_from, to = loaded.covers_to, more = loaded.more == true}
end

-- The start of an event on the clock of the event's own time zone: "YYYY-MM-DD" and "HH:MM", or nil for a file
-- that does not have them.
function Calendar.clock(event)
    if type(event) ~= "table" then return nil, nil end
    return event.local_date, event.local_time
end

-- The roster of one list of one option ("confirmed" or "waiting"), in order of signup. Each row has `name`, `seq`
-- (the signup number, nil when the file has no rows), `class` (a lowercase key, or "") and `seat` ("melee", "ranged"
-- or ""). A file without rows gives one row for each name.
function Calendar.rows(option, which)
    if type(option) ~= "table" or (which ~= "confirmed" and which ~= "waiting") then return {} end
    local rows = option[which .. "_rows"]
    if type(rows) == "table" and #rows > 0 then return rows end
    local out = {}
    for i, name in ipairs(option[which] or {}) do out[i] = {name = name, class = "", seat = ""} end
    return out
end

function Calendar.find(id)
    for _, event in ipairs(loaded.events) do
        if event.id == id then return event end
    end
end

function Calendar.option(event, option_id)
    for _, option in ipairs(event and event.options or {}) do
        if option.id == option_id then return option end
    end
end

function Calendar.may_create(kind)
    for _, allowed in ipairs(loaded.viewer.can_create) do
        if allowed == kind then return true end
    end
    return false
end

-- Whether a signup is open now. The installer wrote the event some time ago, so the game clock decides too.
function Calendar.signup_open(event, now)
    if not event or event.status ~= "published" or event.held then return false end
    if type(now) ~= "number" or now < 1 then return true end
    return now < event.signup_closes_at and now < event.ends_at
end

-- ----- Outbox

-- The db.calendar table of the account. It is written by the addon and read by the installer.
function Calendar.ensure(db)
    if type(db.calendar) ~= "table" then db.calendar = {} end
    local c = db.calendar
    if type(c.queue) ~= "table" then c.queue = {} end
    if type(c.results) ~= "table" then c.results = {} end
    c.v = 1
    return c
end

local function paired(db)
    local o = db.orders
    return type(o) == "table" and o.v == 1 and o.opt_in == true and binding_id(o.binding_id)
        and type(db.install_id) == "string" and #db.install_id >= 16
end

-- The account is linked with the Tiger app when Work Orders has a binding. Calendar commands ride on that binding.
function Calendar.linked(db)
    return type(db) == "table" and paired(db) and true or false
end

-- A command of an old link is never sent, so it is dropped when the link changes. This runs at load, before
-- anything is queued.
function Calendar.sync_binding(db)
    local c = Calendar.ensure(db)
    local current = paired(db) and db.orders.binding_id or nil
    if c.binding_id ~= current then
        c.queue, c.results, c.binding_id = {}, {}, current
        return true
    end
    return false
end

-- What a command acts on. The installer computes the same text, and a receipt must name it to settle the command.
function Calendar.subject(command)
    if type(command) ~= "table" then return "" end
    local op = command.op
    if op == "signup" or op == "withdraw" or op == "edit" or op == "reschedule" or op == "cancel" then return command.event_id or "" end
    if op == "away" then return tostring(command.from) .. ":" .. tostring(command.to) end
    if op == "away_remove" then return command.notice_id or "" end
    if op == "create" then return tostring(command.kind) .. ":" .. tostring(command.date) .. ":" .. tostring(command.time) end
    return ""
end

local function title_text(value, max, optional)
    if value == nil then return optional end
    return type(value) == "string" and plain(value:match("^%s*(.-)%s*$"), max) and (optional or value:find("%S") ~= nil)
end

local function limit_ok(value)
    return value == nil or (type(value) == "number" and value % 1 == 0 and value >= 0 and value <= 500)
end

-- The fields of each op, checked as the installer checks them. A limit of 0 means no limit.
local validators = {
    signup = function(s) return event_id(s.event_id) and type(s.option) == "string" and plain(s.option, 60) and s.option:find("%S") ~= nil end,
    withdraw = function(s) return event_id(s.event_id) end,
    away = function(s) return valid_date(s.from) and valid_date(s.to) and away_reasons[s.reason] == true end,
    away_remove = function(s) return type(s.notice_id) == "string" and #s.notice_id >= 1 and #s.notice_id <= 40 and plain(s.notice_id, 40) end,
    create = function(s)
        return kinds[s.kind] == true and title_text(s.title, 120) and valid_date(s.date) and valid_clock(s.time)
            and (s.notes == nil or plain(s.notes, 2000, true)) and limit_ok(s.capacity)
            and (s.duration_minutes == nil or integer(s.duration_minutes, 15, 1440))
            and (s.raid_size == nil or s.raid_size == 10 or s.raid_size == 20 or s.raid_size == 40)
            and (s.kind == "raid" or s.raid_size == nil) and (s.kind ~= "raid" or s.capacity == nil)
            and (s.optional == nil or (type(s.optional) == "boolean" and s.kind == "raid"))
    end,
    edit = function(s)
        return event_id(s.event_id) and integer(s.version, 1, 2147483647) and title_text(s.title, 120, true)
            and (s.notes == nil or plain(s.notes, 2000, true)) and limit_ok(s.capacity)
            and (s.optional == nil or type(s.optional) == "boolean")
            and (s.title ~= nil or s.notes ~= nil or s.capacity ~= nil or s.optional ~= nil)
    end,
    reschedule = function(s) return event_id(s.event_id) and integer(s.version, 1, 2147483647) and valid_date(s.date) and valid_clock(s.time) end,
    cancel = function(s) return event_id(s.event_id) and integer(s.version, 1, 2147483647) end,
}

local copied = {
    signup = {"event_id", "option"}, withdraw = {"event_id"}, away = {"from", "to", "reason"}, away_remove = {"notice_id"},
    create = {"kind", "title", "notes", "date", "time", "duration_minutes", "capacity", "raid_size", "optional"},
    edit = {"event_id", "version", "title", "notes", "capacity", "optional"},
    reschedule = {"event_id", "version", "date", "time"}, cancel = {"event_id", "version"},
}

local nonce_counter = 0
local function nonce()
    nonce_counter = (nonce_counter + 1) % 65536
    local clock = type(time) == "function" and time() or 0
    return string.format("%x%06x%06x%x", math.floor(clock) % 4294967296, math.random(0, 16777215), math.random(0, 16777215), nonce_counter)
end

-- Queue one command. Returns the command, or nil and the reason: not_linked, queue_full, pending, invalid_command.
function Calendar.queue(db, spec)
    if type(db) ~= "table" or type(spec) ~= "table" then return nil, "invalid_command" end
    local check = validators[spec.op]
    if not check then return nil, "invalid_command" end
    if not Calendar.linked(db) then return nil, "not_linked" end
    local c = Calendar.ensure(db)
    Calendar.sync_binding(db)
    if not check(spec) then return nil, "invalid_command" end
    if #c.queue >= Calendar.MAX_QUEUE then return nil, "queue_full" end
    local subject = Calendar.subject(spec)
    for _, pending in ipairs(c.queue) do
        if type(pending) == "table" and pending.op == spec.op and Calendar.subject(pending) == subject and spec.op ~= "create" then
            return nil, "pending"
        end
    end
    local command = {op = spec.op}
    for _, name in ipairs(copied[spec.op]) do
        local value = spec[name]
        if value ~= nil then
            if type(value) == "string" then value = value:match("^%s*(.-)%s*$") end
            command[name] = value
        end
    end
    local seq = c.next_id or 0
    if type(seq) ~= "number" or seq < 0 or seq % 1 ~= 0 or seq >= 999999999 then return nil, "sequence_exhausted" end
    seq = seq + 1
    c.next_id = seq
    -- The counter is part of the save, and a save can be restored from an older copy. The nonce keeps the id of a
    -- new command different from the id of every command of the timeline that was lost. The id is stored with the
    -- command, so every retry sends the same id.
    command.id = "cmd-" .. c.binding_id .. "-" .. string.format("%.0f", seq) .. "-" .. nonce()
    c.queue[#c.queue + 1] = command
    return command
end

-- The commands that wait for one event.
function Calendar.pending_for(db, id)
    local out = {}
    local c = type(db) == "table" and db.calendar
    for _, command in ipairs(type(c) == "table" and type(c.queue) == "table" and c.queue or {}) do
        if type(command) == "table" and command.event_id == id then out[#out + 1] = command end
    end
    return out
end

function Calendar.pending_count(db)
    local c = type(db) == "table" and db.calendar
    return type(c) == "table" and type(c.queue) == "table" and #c.queue or 0
end

local function remember(c, result)
    c.results[#c.results + 1] = result
    while #c.results > Calendar.MAX_RESULTS do table.remove(c.results, 1) end
end

-- Settle the queued commands that the loaded receipts name. A receipt settles a command only when it names the same
-- op and subject. A receipt that names the id with other values is not the receipt of the command that waits, so the
-- command ends as unconfirmed and no result is shown as its own. A receipt of a command that is not queued changes nothing.
function Calendar.apply_receipts(db, now)
    local c = Calendar.ensure(db)
    local applied = 0
    for _, receipt in ipairs(loaded.receipts) do
        for index, command in ipairs(c.queue) do
            if type(command) == "table" and command.id == receipt.command_id then
                table.remove(c.queue, index)
                local same = command.op == receipt.op and Calendar.subject(command) == receipt.subject
                remember(c, {
                    id = command.id, op = command.op, subject = Calendar.subject(command), at = receipt.at > 0 and receipt.at or now or 0,
                    outcome = same and receipt.outcome or "unconfirmed", reason = same and receipt.reason or "command_changed",
                    message = same and receipt.message or "", result = same and receipt.result or "", event_id = same and receipt.event_id or "",
                })
                applied = applied + 1
                break
            end
        end
    end
    return applied
end

-- ----- The courier slots
--
-- The installer also writes the bytes of CalendarData.lua to six load-on-demand add-ons. After the one reload that sends a
-- command, the addon loads one of them and takes it through Calendar.load and Calendar.apply_receipts, as at login.

-- The installer increases seq even when its clock goes back. Only seq determines which file is newer.
function Calendar.newer(raw)
    return type(raw) == "table" and raw.schema == Calendar.SCHEMA and integer(raw.seq, 1, MAX_SEQ) and raw.seq > (loaded.seq or 0)
end

-- The poll runs when the game loads with commands that still wait. poll.kind is one of waiting, combat, used_up (slots
-- 1 to 5 are read, and slot 6 is for the Check again button), gave_up (that button was used), missing (the game does not
-- list the slots: it needs one restart) and done (nothing waits). A slot that was loaded stays loaded until the next reload,
-- so each read takes the next slot, at least one second after the last.
Calendar.POLL_AT = {1, 2.5, 5, 10, 20}
Calendar.CHECK_SLOT = 6

function Calendar.poll_new() return {kind = "waiting", index = 1} end

local LIVE = {waiting = true, combat = true}

-- The one transition of the poll. event is "tick", "missing" or "check". It returns the slot to read now, or nil.
function Calendar.poll_step(poll, event, clock, pending, blocked)
    if event == "missing" then
        poll.kind = "missing"
    elseif event == "check" then
        if poll.kind ~= "used_up" then return nil end
        poll.kind = "gave_up"
        return Calendar.CHECK_SLOT
    elseif pending <= 0 then
        poll.kind = "done"
    elseif LIVE[poll.kind] then
        poll.origin = poll.origin or clock
        poll.kind = blocked and "combat" or "waiting"
        local at = Calendar.POLL_AT[poll.index]
        if blocked then return nil end
        if not at then
            poll.kind = "used_up"
        elseif clock - poll.origin >= at and not (poll.last and clock - poll.last < 1) then
            poll.index, poll.last = poll.index + 1, clock
            return poll.index - 1
        end
    end
    return nil
end

local POLL_NOTICE = {
    waiting = "Sending your change...",
    combat = "Waiting for combat to end.",
    used_up = "No response from the Tiger app. Check that it is running, then click Check again.",
    gave_up = "No response from the Tiger app. Check that it is running, then type /reload.",
    missing = "Restart the game once to enable live updates. Until then, type /reload to see changes.",
}

function Calendar.poll_notice(poll, pending) return poll and pending > 0 and POLL_NOTICE[poll.kind] or nil end

-- The Check again button shows only while a command waits.
function Calendar.can_check(poll, pending) return poll ~= nil and poll.kind == "used_up" and pending > 0 end

-- ----- The reload that shows the result again
--
-- Restore the last selected page and event for a short time after the player reloads.
Calendar.RESUME_TTL = 60

function Calendar.set_resume(db, id, now)
    Calendar.ensure(db).resume = {event_id = id, at = now}
end

-- The saved resume once, as {event_id = id or nil}, or nil when there is none or it is older than the time to live.
function Calendar.take_resume(db, now)
    local c = Calendar.ensure(db)
    local resume = c.resume
    c.resume = nil
    local age = type(resume) == "table" and type(resume.at) == "number" and now - resume.at
    if age and age >= 0 and age <= Calendar.RESUME_TTL then return {event_id = event_id(resume.event_id) and resume.event_id or nil} end
    return nil
end

-- The newest results first, and a way to dismiss one.
function Calendar.results(db)
    local c = type(db) == "table" and db.calendar
    local out = {}
    for i = #(type(c) == "table" and type(c.results) == "table" and c.results or {}), 1, -1 do
        if type(c.results[i]) == "table" then out[#out + 1] = c.results[i] end
    end
    return out
end

-- A dismiss also removes every older result, so an old result does not come back after OK.
function Calendar.dismiss(db, id)
    local c = type(db) == "table" and db.calendar
    if type(c) ~= "table" or type(c.results) ~= "table" then return false end
    for index, result in ipairs(c.results) do
        if type(result) == "table" and result.id == id then
            for i = index, 1, -1 do table.remove(c.results, i) end
            return true
        end
    end
    return false
end

-- A short, plain text for a refusal that the server named.
local REFUSALS = {
    key_conflict = "This change clashed with another. Make it again.",
    command_changed = "This change was altered before it was sent. Nothing was sent. Make it again.",
    not_queued = "No reply for this change. Check the event before you try again.",
    retry_expired = "This change was not sent for a week. Make it again.",
    bad_request = "The guild calendar refused this change. Check the details.",
}

function Calendar.result_text(result)
    if type(result) ~= "table" then return "" end
    if result.outcome == "applied" then return result.message ~= "" and result.message or "Done." end
    if result.outcome == "refused" then
        local why = result.message ~= "" and result.message or REFUSALS[result.reason] or "The guild calendar refused the change."
        return "Not done. " .. why
    end
    return REFUSALS[result.reason] or "The result is not known. Check the calendar after the next reload."
end

-- ----- The reload that sends the queue
--
-- The player can send both queues with one reload. Recheck the client state on each click.

function Calendar.request_reload(state, Client, api, resume)
    if Client.orders_reload_reason(api) then
        state.calendar_reload_pending = true
        return "waiting"
    end
    state.calendar_reload_pending = false
    if type(resume) == "table" then resume.at = Client.now(api) end
    if Client.reload_ui(api) then return "reloading" end
    return "failed"
end

function Calendar.combat_ended(state, db, Client, api)
    if not state.calendar_reload_pending then return nil end
    if Calendar.pending_count(db) == 0 then
        state.calendar_reload_pending = false
        return nil
    end
    return Client.orders_reload_reason(api) and "waiting" or "ready"
end

if type(ns) == "table" then ns.Calendar = Calendar end
return Calendar
