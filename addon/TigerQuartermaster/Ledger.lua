local _, ns = ...

-- The loot lists and the season history. No UI and no game API in this file.
--
--   Data   The member installer and the officer uploader write LedgerData.lua (global TigerQuartermasterLedgerData).
--          Ledger.load checks it and gives out a model. It never raises an error: a missing global, a newer schema
--          or a bad entry gives less data, not a failure. addon/SYNC.md, "Loot lists in the member installer",
--          is the contract.
--   Text   Each text of the file is cleaned (no control character, no lone "|", cut at a fixed length), so it can
--          never start a color, link or texture code.
--
-- Fields that the reader uses:
--   top level  schema, generated_at, season {name}, prized_items, ledgers {ordinary, prized, offspec}, awards, awards_total, you
--   row        member_id, position, name, class, display_name, credit, credit_dec, turn, wins, qualified, new
--   award      id, at, raid, boss, item_id, item_name, quality, winner, winner_id, winner_class, kind, ledger, group,
--              n, change, change_dec, reason, claimants
--   claimant   member_id, name, class, claim, in_group, credit_before, turn_before, reason
local Ledger = {}
local Rule = type(ns) == "table" and ns.Rule or dofile("addon/TigerQuartermaster/Rule.lua")

Ledger.SCHEMA = 1
Ledger.NAMES = {"ordinary", "prized", "offspec"}
Ledger.LABELS = {ordinary = "Ordinary", prized = "Prized", offspec = "Offspec"}
-- The lists change only when a raid settles, so the lists are old only after a day and a half.
Ledger.STALE_SECONDS = 36 * 3600
-- A delivery of tonight stays on the lists this long, or until a download has it.
Ledger.LIVE_SECONDS = 18 * 3600
Ledger.MAX_ROWS = 1000
Ledger.MAX_AWARDS = 1000
Ledger.MAX_CLAIMANTS = 80
-- The exact text of a credit, such as "+1/3", up to this many characters. Ties compare the whole text.
Ledger.CREDIT_MAX = 80

Ledger.KINDS = {
    need = {label = "Need", tone = "ok", meaning = "Main spec win on the Ordinary list"},
    prized = {label = "Prized", tone = "warn", meaning = "Main spec win on the Prized list"},
    offspec = {label = "Offspec", tone = "info", meaning = "Win on the Offspec list"},
    chain = {label = "Legendary list", tone = "warn", meaning = "Legendary precursor from the fixed list"},
    assigned = {label = "Assigned", tone = "muted", meaning = "Legendary that the officers assigned before the raid"},
    free = {label = "Free roll", tone = "muted", meaning = "No list. No credit or Queue change."},
}

local CLAIMS = {
    main = {label = "Need", tone = "ok"}, need = {label = "Need", tone = "ok"},
    offspec = {label = "Offspec", tone = "info"}, pass = {label = "Pass", tone = "muted"},
}

local DESCRIPTIONS = {
    ordinary = {title = "Ordinary main spec list", text = "Contested main-spec items that are not prized."},
    prized = {title = "Prized main spec list", text = "Contested main-spec items on the prized list."},
    offspec = {title = "Offspec list", text = "All contested offspec awards."},
}

local DISPLAY_REASONS = {
    ["Wins: equal credit, earlier turn."] = "Wins: equal credit, lower Queue #.",
    ["equal credit, earlier turn."] = "equal credit, lower Queue #.",
    ["equal credit, earlier turn"] = "equal credit, lower Queue #",
    ["earlier turn"] = "lower Queue #",
    ["Equal credit, later turn."] = "Equal credit, higher Queue #.",
    ["equal credit, later turn"] = "equal credit, higher Queue #",
    ["Wins: the only claim in its group, so the item is free. No credit or turn changes."] =
        "Wins: the only claim in its group, so the item is free. No credit or Queue change.",
    ["the only claim in its group, so the item is free. No credit or turn changes."] =
        "the only claim in its group, so the item is free. No credit or Queue change.",
    ["already won copy in batch"] = "Already won a copy from this drop.",
    ["Hand-off lost the Bough walk. An officer must resolve it."] =
        "The loot master change lost the Bough list. An officer must fix it.",
}

function Ledger.display_reason(text)
    if type(text) ~= "string" or text == "" then return text end
    local mapped = DISPLAY_REASONS[text]
    if mapped then return mapped end
    local prefix = text:match("^(.+), next turn%.$")
    if prefix then return prefix .. ", lower Queue #." end
    return text
end

local function finite(value)
    return type(value) == "number" and value == value and value > -math.huge and value < math.huge
end

local function whole(value, min, max)
    if not finite(value) or value ~= math.floor(value) then return nil end
    if min and value < min then return nil end
    if max and value > max then return nil end
    return value
end

-- A text is cut at a fixed number of characters (never inside a multi-byte character), loses its control
-- characters and shows each "|" as a plain sign.
local function clean(value, max)
    if type(value) ~= "string" then return nil end
    if value == "" then return nil end
    if #value <= max and not value:find("[%c|]") then return value end
    local s = value:gsub("%c", "")
    local count = 0
    for position in s:gmatch("()[^\128-\191][\128-\191]*") do
        count = count + 1
        if count > max then s = s:sub(1, position - 1); break end
    end
    s = s:gsub("||", "\1"):gsub("|", "||"):gsub("\1", "||")
    if s == "" then return nil end
    return s
end

local function token(value)
    if type(value) ~= "string" or not value:match("^[A-Za-z_]+$") or #value > 24 then return nil end
    return value:upper()
end

local function identity(value)
    if type(value) == "number" and finite(value) then value = tostring(value) end
    if type(value) ~= "string" or value == "" or value:find("%c") then return nil end
    return value:sub(1, 64)
end

-- A number from the file, or from the exact text of a credit ("+1/3", "-3/4", "0", "+0.5").
local function to_number(value)
    if finite(value) then return value end
    if type(value) ~= "string" then return nil end
    local sign, top, bottom = value:match("^([+-]?)(%d+)/(%d+)$")
    if sign then
        bottom = tonumber(bottom)
        if bottom == 0 then return nil end
        local n = tonumber(top) / bottom
        return sign == "-" and -n or n
    end
    if value:match("^[+-]?%d+%.?%d*$") then return tonumber(value) end
    return nil
end
Ledger.to_number = to_number

-- A credit for display: a sign and two decimals ("+0.33", "0.00", "-0.75"). Credit has no color: a negative balance
-- is not a penalty.
function Ledger.dec_text(value)
    if not finite(value) then return "0.00" end
    -- A huge value would overflow the integer of the format.
    if math.abs(value) >= 1e13 then return string.format("%s%.0f.00", value < 0 and "-" or "+", math.abs(value)) end
    local hundredths = math.floor(math.abs(value) * 100 + 0.5)
    if hundredths == 0 then return "0.00" end
    return string.format("%s%d.%02d", value < 0 and "-" or "+", math.floor(hundredths / 100), hundredths % 100)
end

-- The exact credit text, or the two-decimal value when the text is too long for a cell.
local CREDIT_SHOWN = 16
function Ledger.credit_text(text, dec)
    if type(text) == "string" and #text <= CREDIT_SHOWN then return text end
    return Ledger.dec_text(dec)
end

local function read_row(raw)
    if type(raw) ~= "table" then return nil end
    local name = clean(raw.name, 48)
    if not name then return nil end
    local dec = to_number(raw.credit_dec) or to_number(raw.credit) or 0
    return {
        member_id = identity(raw.member_id), position = whole(raw.position, 1), name = name, class = token(raw.class),
        display_name = clean(raw.display_name, 48), credit = clean(raw.credit, Ledger.CREDIT_MAX) or Ledger.dec_text(dec), credit_dec = dec,
        turn = whole(raw.turn, 1), wins = whole(raw.wins, 0) or 0,
        -- Only a clear "false" makes a recruit, and only a clear "true" makes a new member.
        qualified = raw.qualified ~= false, new = raw.new == true,
    }
end

-- One ledger. The prized list shows the qualified members first and the recruits after them, each group in the
-- order of the file. A row gets its number in this order. Two rows next to each other tie when their exact credit
-- texts are equal (and, on the prized list, when they are in the same group).
local function build_ledger(name, rows)
    local ordered = rows
    local ledger = {name = name, total = #rows}
    if name == "prized" then
        local qualified, recruits = {}, {}
        for _, row in ipairs(rows) do
            local into = row.qualified and qualified or recruits
            into[#into + 1] = row
        end
        ordered = {}
        for _, row in ipairs(qualified) do ordered[#ordered + 1] = row end
        for _, row in ipairs(recruits) do ordered[#ordered + 1] = row end
        if #qualified > 0 and #recruits > 0 then
            ledger.sections = {qualified = #qualified, recruits = #recruits}
        end
    end
    local items = {}
    for index, row in ipairs(ordered) do
        row.rank = index
        local before = ordered[index - 1]
        if before and before.credit == row.credit and (name ~= "prized" or before.qualified == row.qualified) then
            before.tie, row.tie = true, true
        end
        if ledger.sections and index == 1 then
            items[#items + 1] = {section = true, label = "QUALIFIED", count = ledger.sections.qualified}
        elseif ledger.sections and index == ledger.sections.qualified + 1 then
            items[#items + 1] = {section = true, label = "RECRUITS", count = ledger.sections.recruits}
        end
        items[#items + 1] = row
    end
    ledger.rows, ledger.items = ordered, items
    return ledger
end

local function read_claimant(raw)
    if type(raw) ~= "table" then return nil end
    local name = clean(raw.name, 48)
    if not name then return nil end
    local claim = type(raw.claim) == "string" and raw.claim:lower() or nil
    return {
        member_id = identity(raw.member_id), name = name, class = token(raw.class), claim = CLAIMS[claim] and claim or nil,
        in_group = raw.in_group ~= false, credit_before = clean(raw.credit_before, Ledger.CREDIT_MAX), credit_before_dec = to_number(raw.credit_before),
        turn_before = whole(raw.turn_before, 1), reason = clean(raw.reason, 96),
    }
end

local function read_award(raw)
    if type(raw) ~= "table" then return nil end
    local item_name, winner = clean(raw.item_name, 96), clean(raw.winner, 48)
    -- A winner with an id and no readable name still won: keep the award.
    if not winner and identity(raw.winner_id) then winner = "Unknown" end
    if not item_name or not winner then return nil end
    local ledger = type(raw.ledger) == "string" and Ledger.LABELS[raw.ledger] and raw.ledger or nil
    local award = {
        id = identity(raw.id), at = whole(raw.at, 0) or 0, raid = clean(raw.raid, 48), boss = clean(raw.boss, 48),
        item_id = whole(raw.item_id, 1), item_name = item_name, quality = whole(raw.quality, 0, 7) or 4,
        winner = winner, winner_id = identity(raw.winner_id), winner_class = token(raw.winner_class),
        kind = type(raw.kind) == "string" and raw.kind or "free", ledger = ledger, group = clean(raw.group, 48),
        n = whole(raw.n, 0) or 0, change = clean(raw.change, Ledger.CREDIT_MAX), change_dec = to_number(raw.change_dec),
        reason = clean(raw.reason, 96), claimants = {},
    }
    for _, entry in ipairs(type(raw.claimants) == "table" and raw.claimants or {}) do
        if #award.claimants >= Ledger.MAX_CLAIMANTS then break end
        local claimant = read_claimant(entry)
        if claimant then award.claimants[#award.claimants + 1] = claimant end
    end
    return award
end

-- Reads the global of the file. The state tells the page what to show:
--   missing    no file, an empty file, or a value that is not a table
--   too_new    the schema is newer than this addon knows
--   no_season  the file is good but no season is open
--   ready      lists and history
function Ledger.load(raw)
    local model = {state = "missing", awards = {}, awards_total = 0, prized_items = 0}
    if type(raw) ~= "table" or not whole(raw.schema, 1) then return model end
    if raw.schema > Ledger.SCHEMA then model.state = "too_new"; return model end
    model.state = "ready"
    model.generated_at = whole(raw.generated_at, 0)
    model.you = identity(raw.you)
    model.prized_items = whole(raw.prized_items, 0) or 0
    if type(raw.season) ~= "table" then
        model.state = "no_season"
        model.ledgers = {}
        return model
    end
    model.season = {name = clean(raw.season.name, 48) or "Season"}
    model.ledgers, model.own = {}, {}
    local source = type(raw.ledgers) == "table" and raw.ledgers or {}
    for _, name in ipairs(Ledger.NAMES) do
        local rows = {}
        for _, entry in ipairs(type(source[name]) == "table" and source[name] or {}) do
            if #rows >= Ledger.MAX_ROWS then break end
            local row = read_row(entry)
            if row then rows[#rows + 1] = row end
        end
        local ledger = build_ledger(name, rows)
        model.ledgers[name] = ledger
        -- The own row is the row of the member id of the credential, so it is the same on each character.
        for _, row in ipairs(ledger.rows) do
            if model.you and row.member_id == model.you then
                model.own[name] = row
                model.own_name = model.own_name or row.name
            end
        end
    end
    for _, entry in ipairs(type(raw.awards) == "table" and raw.awards or {}) do
        if #model.awards >= Ledger.MAX_AWARDS then break end
        local award = read_award(entry)
        if award then model.awards[#model.awards + 1] = award end
    end
    model.awards_total = math.max(whole(raw.awards_total, 0) or 0, #model.awards)
    return model
end

local function exact_credit(value)
    if type(value) ~= "string" or #value > Ledger.CREDIT_MAX then return end
    local whole_part, fraction = value:match("^([+-]?%d+)%.(%d+)$")
    if whole_part then value = whole_part .. fraction .. "/1" .. string.rep("0", #fraction) end
    return Rule.parse_credit(value)
end

local function apply_delivery(model, award)
    local key = award.ledger
    local list = model.ledgers[key]
    if not list or not award.contested or not award.winner or award.historical or award.no_ledger then return end
    local before = model.own[key] and model.own[key].rank
    local by_name, updates, count = {}, {}, 0
    for _, row in ipairs(list.rows) do
        local name = Rule.lower_trim(row.name)
        if by_name[name] ~= nil then by_name[name] = false else by_name[name] = row end
        if not row.exact or not row.turn then return end
    end
    for _, c in ipairs(award.claimants or {}) do
        if c.included then
            local row = c.name and by_name[Rule.lower_trim(c.name)]
            local credit = exact_credit(c.credit_after)
            if not row or updates[row] or not credit
                or (c.member_id and tostring(c.member_id) ~= row.member_id) then return end
            updates[row] = {credit = c.credit_after, exact = credit}
            count = count + 1
        end
    end
    local winner = by_name[Rule.lower_trim(award.winner)]
    if count < 2 or not updates[winner] then return end
    -- The turn of a row is its place in the turn order, not the turn number of the award. A contested win puts the
    -- winner last, and the rows after the old place move up.
    local old, last = winner.turn, winner.turn
    for _, row in ipairs(list.rows) do
        last = math.max(last, row.turn)
        if row.turn > old then row.turn = row.turn - 1 end
    end
    winner.turn = last
    for row, update in pairs(updates) do
        row.credit, row.exact = update.credit, update.exact
        row.credit_dec = to_number(row.credit) or 0
    end
    winner.wins = winner.wins + 1
    for _, row in ipairs(list.rows) do row.tie = nil end
    table.sort(list.rows, function(a, b)
        if key == "prized" and a.qualified ~= b.qualified then return a.qualified end
        local cmp = Rule.compare_credit(a.exact, b.exact)
        if cmp ~= 0 then return cmp > 0 end
        if a.turn ~= b.turn then return a.turn < b.turn end
        return a.start < b.start
    end)
    model.ledgers[key] = build_ledger(key, list.rows)
    if before then model.moves[award.slot_key] = {before = before, after = model.own[key].rank} end
end

-- The awards that the download does not have yet. The bot books a raid in one run, so when the download has one award
-- of tonight, its lists decide every award from before it, also one that the bot refused.
local function open_awards(base, awards)
    local booked, used, open = {}, {}, {}
    for _, a in ipairs(awards) do
        for _, old in ipairs(finite(a.seen_at) and base.awards or {}) do
            local same_item = old.item_id and a.item_id and old.item_id == a.item_id or old.item_name == a.name
            if not booked[a] and not used[old] and same_item and old.winner == a.winner and math.abs(old.at - a.seen_at) <= Ledger.LIVE_SECONDS then
                booked[a], used[old] = true, true
            end
        end
    end
    local settled = next(booked) and (base.generated_at or math.huge)
    for _, a in ipairs(awards) do
        if not booked[a] and not (settled and finite(a.seen_at) and a.seen_at <= settled) then open[#open + 1] = a end
    end
    return open
end

-- One award of tonight in the shape of the history.
local KIND_OF_LEDGER = {ordinary = "need", prized = "prized", offspec = "offspec"}
local function add_history(model, a)
    if not finite(a.seen_at) or not a.name or not a.winner then return end
    local by_name, claimants, n = {}, {}, 0
    for _, list in pairs(model.ledgers) do
        for _, row in ipairs(list.rows) do by_name[Rule.lower_trim(row.name)] = row end
    end
    for _, c in ipairs(a.claimants or {}) do
        local row = by_name[Rule.lower_trim(c.name or "")] or {}
        if c.included then n = n + 1 end
        claimants[#claimants + 1] = {member_id = row.member_id, name = c.name, class = row.class, claim = c.claim,
            in_group = c.included == true, credit_before = c.credit_before, turn_before = c.turn_before, reason = c.reason}
    end
    local row = by_name[Rule.lower_trim(a.winner)] or {}
    local award = read_award({id = "live:" .. a.slot_key, at = a.seen_at, boss = a.boss, item_id = a.item_id, item_name = a.name,
        quality = a.quality, winner = a.winner, winner_id = row.member_id, winner_class = row.class,
        kind = KIND_OF_LEDGER[a.ledger] or "free", ledger = a.ledger, n = n, claimants = claimants,
        change = a.contested and n > 1 and string.format("-%d/%d", n - 1, n) or nil,
        change_dec = a.contested and n > 1 and (1 - n) / n or nil})
    if award then table.insert(model.awards, 1, award) end
end

-- The lists and the history with the confirmed deliveries of tonight.
function Ledger.live(base, awards)
    if base.state ~= "ready" then return base end
    local model, latest, ordered = {}, {}, {}
    for k, v in pairs(base) do model[k] = v end
    model.ledgers, model.own, model.moves = {}, {}, {}
    for key, list in pairs(base.ledgers) do
        local rows = {}
        for i, original in ipairs(list.rows) do
            local row = {}
            for k, v in pairs(original) do row[k] = v end
            rows[i], row.start, row.exact = row, i, exact_credit(row.credit)
            if original == base.own[key] then model.own[key] = row end
        end
        model.ledgers[key] = build_ledger(key, rows)
    end
    for _, a in ipairs(awards or {}) do
        local old = latest[a.slot_key]
        if a.slot_key and a.order and (not old or (a.award_revision or 1) >= (old.award_revision or 1)) then
            latest[a.slot_key] = a
        end
    end
    for _, a in pairs(latest) do
        if a.status == "given" or a.status == "confirmed" and a.seen_at then ordered[#ordered + 1] = a end
    end
    table.sort(ordered, function(a, b)
        if a.order == b.order then return a.slot_key < b.slot_key end
        return a.order < b.order
    end)
    model.awards = {}
    for i, award in ipairs(base.awards) do model.awards[i] = award end
    for _, a in ipairs(open_awards(base, ordered)) do
        apply_delivery(model, a)
        add_history(model, a)
        if finite(a.seen_at) then model.live_at = math.max(model.live_at or 0, a.seen_at) end
    end
    model.awards_total = base.awards_total + #model.awards - #base.awards
    return model
end

-- A time in the future comes from a clock that went back.
local function is_live(a, now)
    return finite(a.seen_at) and a.seen_at <= now + 300 and now - a.seen_at <= Ledger.LIVE_SECONDS
end

-- The deliveries to keep in the saved file, so a relog after the raid does not show the lists from before it.
-- An award that is no longer delivered leaves the file.
function Ledger.keep(kept, awards, now)
    local out = {}
    for slot, a in pairs(type(kept) == "table" and kept or {}) do
        local good = type(a) == "table" and a.slot_key == slot and finite(a.order) and is_live(a, now)
            and type(a.name) == "string" and type(a.winner) == "string" and type(a.claimants) == "table"
        for _, c in ipairs(good and a.claimants or {}) do good = good and type(c) == "table" and type(c.name) == "string" end
        if good then out[slot] = a end
    end
    for _, a in ipairs(awards) do
        if a.slot_key and a.order then
            local old = out[a.slot_key]
            out[a.slot_key] = nil
            a.seen_at = a.seen_at or old and old.seen_at or a.status == "given" and now or nil
            if a.seen_at and a.winner and (a.status == "given" or a.status == "confirmed") then
                local claimants = {}
                for i, c in ipairs(a.claimants or {}) do
                    claimants[i] = {name = c.name, claim = c.claim, included = c.included, reason = c.reason, credit_before = c.credit_before,
                        turn_before = c.turn_before, credit_after = c.credit_after, turn_after = c.turn_after}
                end
                if is_live(a, now) then
                    out[a.slot_key] = {slot_key = a.slot_key, order = a.order, award_revision = a.award_revision, status = "given", seen_at = a.seen_at,
                        item_id = a.item_id, name = a.name, quality = a.quality, boss = a.boss, winner = a.winner, ledger = a.ledger,
                        contested = a.contested, historical = a.historical, no_ledger = a.no_ledger, claimants = claimants}
                end
            end
        end
    end
    return out
end

-- The awards in memory, and the kept ones that memory does not have.
function Ledger.merge(kept, awards, now)
    local out, have = {}, {}
    for i, a in ipairs(awards) do out[i] = a; if a.slot_key then have[a.slot_key] = true end end
    for slot, a in pairs(kept or {}) do
        if not have[slot] and is_live(a, now) then out[#out + 1] = a end
    end
    return out
end

function Ledger.age(now, generated_at)
    if not finite(generated_at) or not finite(now) then return "", false end
    local age = math.max(0, now - generated_at)
    if age > Ledger.STALE_SECONDS then
        return string.format("Updated %d d ago. Open the Tiger app, then type /reload.", math.floor(age / 86400)), true
    end
    if age < 3600 then return string.format("Updated %d min ago", math.max(1, math.floor(age / 60))), false end
    return string.format("Updated %d h ago", math.floor(age / 3600)), false
end

-- The own row of a ledger, and its number and the length of the list. All nil with no own row.
function Ledger.own(model, name)
    local row = model and model.own and model.own[name]
    if not row then return nil end
    return row, row.rank, model.ledgers[name].total
end

local RULE_CREDIT = {label = "Credit", text = "Highest credit wins."}
local RULE_TIE = {label = "Ties", text = "Lower Queue # wins (1 is first)."}
local RULE_ROTATION = {label = "Wins", text = "Contested wins move you to the back."}
local RULE_PRIZED = {label = "Prized", text = "Raiders with 6+ raids go before recruits."}
local RULE_LEGENDARY = {label = "Legendaries", text = "No prized items yet. Legendaries always count."}

-- The rules of one list as {label, text} entries. Standings renders one bullet per entry.
function Ledger.rules(model, name)
    local rules = {RULE_CREDIT, RULE_TIE, RULE_ROTATION}
    if name == "prized" then
        rules[#rules + 1] = RULE_PRIZED
        if (model.prized_items or 0) == 0 then rules[#rules + 1] = RULE_LEGENDARY end
    end
    return rules
end

local function plural(count, one, many) return string.format("%d %s", count, count == 1 and one or many) end

-- The lines of the tooltip of a row of Standings. A tone is a color name of the page.
function Ledger.row_tip(model, name, row)
    local lines = {{text = row.name, tone = "class", class = row.class}}
    if row.display_name and row.display_name ~= row.name then lines[#lines + 1] = {text = row.display_name, tone = "muted"} end
    lines[#lines + 1] = {text = "Credit " .. Ledger.credit_text(row.credit, row.credit_dec), tone = "body"}
    lines[#lines + 1] = {text = string.format("Queue %s of %d", tostring(row.turn or row.rank), model.ledgers[name].total), tone = "body"}
    lines[#lines + 1] = {text = plural(row.wins, "contested win", "contested wins"), tone = "body"}
    if row.new then
        lines[#lines + 1] = {text = "New member: no loot record yet. Shown at the back until the first settlement.", tone = "muted"}
    end
    lines[#lines + 1] = row.qualified and {text = "Qualified for prized priority", tone = "body"}
        or {text = "Recruits earn prized priority after six credited raids.", tone = "muted"}
    lines[#lines + 1] = {text = "Click to see loot history", tone = "accent"}
    return lines
end

-- The lines of the tooltip of an own cell.
function Ledger.cell_tip(model, name)
    local about = DESCRIPTIONS[name]
    local lines = {{text = about.title, tone = "title"}, {text = about.text, tone = "muted"}}
    local row = Ledger.own(model, name)
    if row then
        lines[#lines + 1] = {text = string.format("Exact credit %s. %s.", Ledger.credit_text(row.credit, row.credit_dec), plural(row.wins, "contested win", "contested wins")), tone = "body"}
        if row.new then lines[#lines + 1] = {text = "New member: no loot record yet. You are at the back until the first settlement.", tone = "muted"} end
        if not row.qualified then
            lines[#lines + 1] = {text = "Recruits earn prized priority after six credited raids.", tone = "muted"}
        end
    else
        lines[#lines + 1] = {text = "This character is not on this season's roster. Use your main or an approved alt.", tone = "muted"}
    end
    return lines
end

-- The own place on one list: place, list name and credit, each one fact. Nil with no own row in the ledger.
function Ledger.position_line(model, name)
    local row, rank, total = Ledger.own(model, name)
    if not row then return nil end
    return {place = string.format("#%d of %d", rank, total), list = Ledger.LABELS[name], credit = Ledger.dec_text(row.credit_dec)}
end

-- The claim row has room for a short age next to the list name.
function Ledger.snapshot_note(now, generated_at, tonight)
    if not finite(generated_at) or not finite(now) then return "saved" end
    local age = math.max(0, now - generated_at)
    if age > Ledger.STALE_SECONDS then return string.format("%dd old", math.floor(age / 86400)) end
    if tonight then return "pre-raid" end
    if age >= 3600 then return string.format("%dh ago", math.floor(age / 3600)) end
    return string.format("%dm ago", math.floor(age / 60))
end

-- The own place on each list that has an own row, in the order of the lists. Nil when there is none.
function Ledger.strip(model)
    local out = {}
    for _, name in ipairs(Ledger.NAMES) do
        local row, rank, total = Ledger.own(model, name)
        if row then
            out[#out + 1] = {name = name, label = string.upper(Ledger.LABELS[name]), place = "#" .. rank, total = total, credit = Ledger.dec_text(row.credit_dec)}
        end
    end
    if #out == 0 then return nil end
    return out
end

function Ledger.is_mine(model, award)
    if model.you and award.winner_id then return award.winner_id == model.you end
    return model.own_name ~= nil and award.winner == model.own_name
end

-- The awards that pass the three filters of History: own wins only, text in the item or the winner, one ledger.
-- Awards without a ledger (assigned and free) pass only with "all".
function Ledger.filter(model, filters)
    local query = (filters.query or ""):lower():gsub("^%s+", ""):gsub("%s+$", "")
    local ledger = filters.ledger
    local out = {}
    for _, award in ipairs(model.awards) do
        local keep = true
        if ledger and ledger ~= "all" and award.ledger ~= ledger then keep = false end
        if keep and filters.me and not Ledger.is_mine(model, award) then keep = false end
        if keep and query ~= "" and not (award.item_name:lower():find(query, 1, true) or award.winner:lower():find(query, 1, true)) then
            keep = false
        end
        if keep then out[#out + 1] = award end
    end
    return out
end

function Ledger.filtering(filters)
    return filters.me == true or (filters.ledger or "all") ~= "all" or (filters.query or "") ~= ""
end

-- "128 awards", or "7 of 128 awards" while a filter is on.
function Ledger.count_text(model, shown, filtering)
    if filtering then return string.format("%d of %d awards", shown, #model.awards) end
    return plural(#model.awards, "award", "awards")
end

function Ledger.kind(award)
    return Ledger.KINDS[award.kind] or {label = award.kind, tone = "muted", meaning = ""}
end

local LIST_FACT = {ordinary = "Ordinary main spec", prized = "Prized main spec", offspec = "Offspec"}

-- What the drawer of one award shows: a sentence (assigned, free and single claims) or the facts, and the claimant rows (the winner first, then the file order).
-- A tone is a color name of the page.
function Ledger.drawer(award)
    if award.kind == "assigned" then
        return {summary = "Assigned by the officers before the raid. No claims, no credit change.", rows = {}}
    end
    if award.kind == "free" then return {summary = "Free roll. No credit or Queue change.", rows = {}} end
    local single = award.n <= 1
    local rows = {}
    local function result_of(entry, is_winner)
        if is_winner then
            if single then return {text = "Won: only eligible claim", tone = "title"} end
            -- The file keeps the reason as the rule words it ("Wins: highest credit."), so the "Wins: " is not said twice.
            local why = Ledger.display_reason(entry.reason)
            why = why and why:gsub("^[Ww]ins:%s*", "")
            return {text = why and why ~= "" and ("Won: " .. why) or "Won", tone = "title"}
        end
        if entry.in_group and not single then return {text = Ledger.dec_text(1 / award.n), tone = "body"} end
        return {text = Ledger.display_reason(entry.reason) or "", tone = "muted"}
    end
    local function is_winner(entry)
        if award.winner_id and entry.member_id then return entry.member_id == award.winner_id end
        return entry.name == award.winner
    end
    local ordered, others = {}, {}
    for _, entry in ipairs(award.claimants) do
        if is_winner(entry) and #ordered == 0 then ordered[1] = entry else others[#others + 1] = entry end
    end
    if #ordered == 0 then
        ordered[1] = {name = award.winner, class = award.winner_class, in_group = true}
    end
    -- A lone claimant of the group won alone, but the claims below it (a lower group, a pass) stay in the list with the reason.
    local list = ordered
    for _, entry in ipairs(others) do list[#list + 1] = entry end
    for index, entry in ipairs(list) do
        local claim = entry.claim and CLAIMS[entry.claim] or nil
        rows[index] = {
            name = entry.name, class = index == 1 and award.winner_class or entry.class, claim = claim and claim.label or "", claim_tone = claim and claim.tone or "muted",
            credit = entry.credit_before_dec and ("credit " .. Ledger.dec_text(entry.credit_before_dec)) or "",
            turn = entry.turn_before and ("Queue " .. entry.turn_before) or "", result = result_of(entry, index == 1), winner = index == 1,
        }
    end
    if single then
        return {summary = #rows > 1 and "One eligible claim in this group. No credit or Queue change." or "One claimant. No credit or Queue change.", rows = rows}
    end
    local facts = {claims = tostring(award.n)}
    if award.ledger then
        local about = DESCRIPTIONS[award.ledger]
        facts.list = {text = LIST_FACT[award.ledger], tone = Ledger.kind(award).tone}
        facts.tip = {{text = about.title, tone = "title"}, {text = about.text, tone = "muted"}}
    end
    facts.group = award.group
    return {facts = facts, rows = rows}
end

if type(ns) == "table" then ns.Ledger = Ledger end
return Ledger
