local _, ns = ...
local Crafts = (type(ns) == "table" and ns.Crafts) or assert(dofile("addon/TigerQuartermaster/Crafts.lua"))

-- The equipped items of the characters of this account, saved for the bot (SYNC.md, "Character gear").
-- The row is a saved value, not an event: it has no sequence number and never goes through the outbox.
-- The enchant rule is not here. The caller gives RaidTools.can_enchant, the one rule of the addon.
local Gear = {}

Gear.VERSION = 1
Gear.MAX_CHARACTERS = 64
Gear.MAX_SLOT = 18
Gear.MAX_NAME_BYTES = 120
Gear.MAX_QUALITY = 7
Gear.MAX_EQUIP_LOC = 38

local integer = Crafts.integer

-- The equip location of an item ("INVTYPE_SHIELD"), or nil for a text that is not one. The bot picks the enchant
-- recipe of a weapon or a shield from it.
local function equip_loc(value)
    if type(value) ~= "string" or #value > Gear.MAX_EQUIP_LOC then return nil end
    return value:match("^INVTYPE_[A-Z0-9_]+$")
end

function Gear.saved(value)
    if type(value) ~= "table" or value.v ~= Gear.VERSION then value = {v = Gear.VERSION} end
    if type(value.own) ~= "table" then value.own = {} end
    return value
end

-- The rows of one scan, from the reads of Client.read_gear, or nil and a reason when the scan is not complete.
-- An empty slot has no row. An item whose data has not loaded yet makes the whole scan incomplete: only a complete
-- scan replaces a saved one, so the bot never sees half a character. The off hand and the ranged slot need the
-- equip location, because the enchant rule reads it.
function Gear.check(reads, can_enchant)
    if type(reads) ~= "table" or type(can_enchant) ~= "function" then return nil, "no_read" end
    local rows, seen = {}, {}
    for _, read in ipairs(reads) do
        if type(read) ~= "table" or not integer(read.slot, 1, Gear.MAX_SLOT) or seen[read.slot] then return nil, "bad_slot" end
        seen[read.slot] = true
        if read.unreadable then return nil, "unreadable" end
        if read.item_id == nil and read.occupied then return nil, "item_loading" end
        if read.item_id ~= nil then
            if not integer(read.item_id, 1, 2147483647) then return nil, "bad_item" end
            local name = Crafts.scan_text(read.name, Gear.MAX_NAME_BYTES)
            if not name or name == "" then return nil, "item_loading" end
            if not integer(read.quality, 0, Gear.MAX_QUALITY) then return nil, "item_loading" end
            if (read.slot == 17 or read.slot == 18) and type(read.equip_loc) ~= "string" then return nil, "item_loading" end
            local enchant_id = read.enchant_id or 0
            if not integer(enchant_id, 0, 2147483647) then return nil, "bad_enchant" end
            local enchant_name
            if enchant_id > 0 then
                enchant_name = Crafts.scan_text(read.enchant_name, Gear.MAX_NAME_BYTES)
                if enchant_name == "" then enchant_name = nil end
            end
            local can = can_enchant(read) == true
            rows[#rows + 1] = {
                slot = read.slot, item_id = read.item_id, item_name = name, quality = read.quality,
                enchant_id = enchant_id, enchant_name = enchant_name,
                can_enchant = can, missing_enchant = can and enchant_id == 0, equip_loc = equip_loc(read.equip_loc),
            }
        end
    end
    table.sort(rows, function(a, b) return a.slot < b.slot end)
    return rows
end

local FIELDS = {"slot", "item_id", "item_name", "quality", "enchant_id", "enchant_name", "can_enchant", "missing_enchant"}

local function same(saved, rows)
    if type(saved) ~= "table" or #saved ~= #rows then return false end
    for i, row in ipairs(rows) do
        local old = saved[i]
        if type(old) ~= "table" then return false end
        for _, field in ipairs(FIELDS) do
            if old[field] ~= row[field] then return false end
        end
    end
    return true
end

-- Keep a complete scan for one character. `key` and `character` come from Client.craft_player. The row keeps its
-- `scanned_at` while the scan is the same, so the watcher sends only a change. A change gets the time of this PC.
-- The server stores a time that is never later than its own clock, so a PC with a wrong clock needs no rule here.
-- Returns true when the row changed.
function Gear.record(saved, key, character, rows, now, resistance)
    if type(rows) ~= "table" or type(key) ~= "string" or key == "" or type(character) ~= "string" or character == "" then return false end
    if not integer(now, 1000000000, 4000000000) then return false end
    local row = saved.own[key]
    local old = row and row.resistance_sets and row.resistance_sets[1]
    if type(row) == "table" and same(row.rows, rows) and (not resistance or
        (old and old.fire == resistance.fire and old.nature == resistance.nature
            and old.frost == resistance.frost and old.shadow == resistance.shadow)) then return false end
    if row == nil then
        local count = 0
        for _ in pairs(saved.own) do count = count + 1 end
        if count >= Gear.MAX_CHARACTERS then return false end
    end
    saved.own[key] = {character = character, scanned_at = now, rows = rows,
        resistance_sets = resistance and {resistance} or (row and row.resistance_sets)}
    return true
end

if type(ns) == "table" then ns.Gear = Gear end
return Gear
