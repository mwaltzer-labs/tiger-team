local _, ns = ...

local Crafts = {}
Crafts.PREFIX = "TigerQMC"
Crafts.MAX_EVENT_BYTES = 96 * 1024
Crafts.DAY = 86400
-- Required reagents of a recipe, kept once per recipe ID (SYNC.md, "Recipe reagents").
Crafts.MAX_REAGENTS = 12
Crafts.MAX_REAGENT_COUNT = 100
Crafts.MAX_REAGENT_RECIPES = 4096

local professions = {
    {"alchemy", "Alchemy", 171, "Alchimie", "Alquimia", "Алхимия", "연금술", "炼金术", "鍊金術"},
    {"blacksmithing", "Blacksmithing", 164, "Schmiedekunst", "Forge", "Herrería", "Ferraria", "Кузнечное дело", "대장기술", "锻造", "鍛造"},
    {"enchanting", "Enchanting", 333, "Verzauberkunst", "Enchantement", "Encantamiento", "Encantamento", "Наложение чар", "마법부여", "附魔"},
    {"engineering", "Engineering", 202, "Ingenieurskunst", "Ingénierie", "Ingeniería", "Engenharia", "Инженерное дело", "기계공학", "工程学", "工程學"},
    {"herbalism", "Herbalism", 182, "Kräuterkunde", "Herboristerie", "Herboristería", "Herborismo", "Травничество", "약초채집", "草药学", "草藥學"},
    {"leatherworking", "Leatherworking", 165, "Lederverarbeitung", "Travail du cuir", "Peletería", "Couraria", "Кожевничество", "가죽세공", "制皮", "製皮"},
    {"mining", "Mining", 186, "Smelting", "Bergbau", "Verhüttung", "Minage", "Fonte", "Minería", "Mineração", "Горное дело", "채광", "采矿", "採礦"},
    {"skinning", "Skinning", 393, "Kürschnerei", "Dépeçage", "Desuello", "Esfolamento", "Снятие шкур", "무두질", "剥皮", "剝皮"},
    {"tailoring", "Tailoring", 197, "Schneiderei", "Couture", "Sastrería", "Alfaiataria", "Портняжное дело", "재봉술", "裁缝", "裁縫"},
    {"cooking", "Cooking", 185, "Kochkunst", "Cuisine", "Cocina", "Culinária", "Кулинария", "요리", "烹饪", "烹飪"},
    {"first_aid", "First Aid", 129, "Erste Hilfe", "Secourisme", "Primeros auxilios", "Primeiros Socorros", "Первая помощь", "응급치료", "急救"},
    {"fishing", "Fishing", 356, "Angeln", "Pêche", "Pesca", "Рыбная ловля", "낚시", "钓鱼", "釣魚"},
}

-- Lower case for search: ASCII plus the Latin-1 capitals (UTF-8 "\195\128" to "\195\158", except the sign "\195\151").
local function lower_latin(byte)
    if byte ~= "\151" then return "\195" .. string.char(byte:byte() + 32) end
end

local function fold(text)
    local lower = text:lower()
    if lower:find("\195", 1, true) then lower = lower:gsub("\195([\128-\158])", lower_latin) end
    if #lower > 0 and (lower:byte(1) <= 32 or lower:byte(-1) <= 32) then
        return (lower:gsub("^%s+", ""):gsub("%s+$", ""))
    end
    return lower
end

Crafts.codes = {}
Crafts.labels = {}
local aliases = {}
for _, row in ipairs(professions) do
    local code = row[1]
    Crafts.codes[#Crafts.codes + 1] = code
    Crafts.labels[code] = row[2]
    for _, name in ipairs(row) do aliases[fold(tostring(name))] = code end
end

function Crafts.profession(value)
    return aliases[fold(tostring(value))]
end

local function integer(value, min, max)
    return type(value) == "number" and value >= min and value <= max and value == math.floor(value)
end
Crafts.integer = integer

local function hash_text(value)
    return type(value) == "string" and #value == 8 and value:match("^[0-9a-f]+$") ~= nil
end

local function unix(value)
    return integer(value, 1000000000, 4000000000)
end

local function spaces(code)
    return code == 32 or code == 160 or code == 5760 or (code >= 8192 and code <= 8202)
        or code == 8232 or code == 8233 or code == 8239 or code == 8287 or code == 12288 or code == 65279
end

local function clean_text(value, limit)
    if type(value) ~= "string" then return nil end
    if value:find("|[acdhknrst|ACDHKNRST]") then return nil end
    if not value:find("[^ -~]") then
        local trimmed = value:match("^ *(.-) *$")
        if #trimmed > limit then return nil end
        return trimmed
    end
    local first, last, pos = nil, nil, 1
    while pos <= #value do
        local head = value:byte(pos)
        local width, code = 1, head
        if head >= 194 and head <= 223 then width, code = 2, head - 192
        elseif head >= 224 and head <= 239 then width, code = 3, head - 224
        elseif head >= 240 and head <= 244 then width, code = 4, head - 240
        elseif head >= 128 then return nil end
        for i = 1, width - 1 do
            local byte = value:byte(pos + i)
            if not byte or byte < 128 or byte > 191 then return nil end
            code = code * 64 + byte - 128
        end
        if (width == 3 and code < 2048) or (width == 4 and code < 65536)
            or code > 1114111 or (code >= 55296 and code <= 57343)
            or code < 32 or (code >= 127 and code <= 159)
        then return nil end
        if not spaces(code) then
            first = first or pos
            last = pos + width - 1
        end
        pos = pos + width
    end
    if not first then return "" end
    if last - first + 1 > limit then return nil end
    return value:sub(first, last)
end

function Crafts.scan_text(value, limit)
    if type(value) ~= "string" then return nil end
    value = value:gsub("|[cC]%x%x%x%x%x%x%x%x", ""):gsub("|[rR]", "")
        :gsub("|[Hh][^|]*|[Hh](.-)|[Hh]", "%1")
    return clean_text(value, limit)
end

local function fields(...)
    local parts = {}
    for i = 1, select("#", ...) do
        local value = tostring(select(i, ...))
        parts[i] = #value .. ":" .. value
    end
    return table.concat(parts)
end

local function reader(text)
    local pos = 1
    return function()
        if pos > #text then return nil end
        local first, last, n = text:find("^(%d+):", pos)
        n = tonumber(n)
        if not first or n > #text - last or #tostring(n) ~= last - first then
            pos = #text + 2
            return nil
        end
        pos = last + n + 1
        return text:sub(last + 1, pos - 1)
    end, function() return pos == #text + 1 end
end

local function bytes_less(a, b)
    for i = 1, math.min(#a, #b) do
        local x, y = a:byte(i), b:byte(i)
        if x ~= y then return x < y end
    end
    return #a < #b
end

local recipe_fields = {"recipe_name", "item_name", "item_id", "recipe_id", "category"}
local recipe_limits = {recipe_name = 120, item_name = 120, category = 64}

local function recipe_tuple(recipe)
    return recipe.recipe_name, recipe.item_name or "", recipe.item_id or 0, recipe.recipe_id or 0, recipe.category or ""
end

local function from_tuple(name, item, item_id, recipe_id, category)
    if type(name) ~= "string" or type(item) ~= "string" or type(category) ~= "string"
        or not integer(item_id, 0, 2147483647) or not integer(recipe_id, 0, 2147483647)
    then return nil end
    return {
        recipe_name = name, item_name = item ~= "" and item or nil, category = category ~= "" and category or nil,
        item_id = item_id ~= 0 and item_id or nil, recipe_id = recipe_id ~= 0 and recipe_id or nil,
    }
end

function Crafts.recipe_key(recipe)
    return recipe.recipe_id and tostring(recipe.recipe_id)
        or fields(recipe.recipe_name, recipe.item_id or 0, recipe.category or "")
end

local function array(value, maximum)
    if type(value) ~= "table" or #value > maximum then return false end
    local count = 0
    for key in pairs(value) do
        if not integer(key, 1, #value) then return false end
        count = count + 1
    end
    return count == #value
end

local function check_recipe(recipe)
    if type(recipe) ~= "table" then return nil end
    local row = {}
    for key, value in pairs(recipe) do
        if recipe_limits[key] then
            local cleaned = clean_text(value, recipe_limits[key])
            if not cleaned then return nil end
            if cleaned ~= "" then row[key] = cleaned end
        elseif (key == "item_id" or key == "recipe_id") and integer(value, 1, 2147483647) then
            row[key] = value
        else
            return nil
        end
    end
    if not row.recipe_name then return nil end
    return row
end

local function checked_recipes(recipes)
    if not array(recipes, 1024) then return nil end
    local checked, seen = {}, {}
    for i, recipe in ipairs(recipes) do
        local row = check_recipe(recipe)
        if not row then return nil end
        local key = Crafts.recipe_key(row)
        if seen[key] then return nil end
        seen[key] = true
        checked[i] = row
    end
    return checked
end

local function recipe_intern_key(recipe)
    return (recipe.recipe_id or 0) .. "\0" .. (recipe.item_id or 0) .. "\0"
        .. (recipe.recipe_name or "") .. "\0" .. (recipe.item_name or "") .. "\0" .. (recipe.category or "")
end

local function intern_book_list(recipes, pool)
    for i = 1, #recipes do
        local recipe = recipes[i]
        if type(recipe) == "table" then
            local key = recipe_intern_key(recipe)
            local shared = pool[key]
            if shared then
                if shared ~= recipe then recipes[i] = shared end
            else
                pool[key] = recipe
            end
        end
    end
end

-- Interns the recipes of every book in by_char: a table of character -> rows -> record.
local function intern_rows(by_char, pool)
    if type(by_char) ~= "table" then return end
    for _, rows in pairs(by_char) do
        if type(rows) == "table" then
            for _, record in pairs(rows) do
                local book = type(record) == "table" and record.book
                if type(book) == "table" and type(book.recipes) == "table" then
                    intern_book_list(book.recipes, pool)
                end
            end
        end
    end
end

function Crafts.intern_saved(saved, pool)
    if type(saved) ~= "table" then return pool end
    pool = pool or {}
    if type(saved.guilds) == "table" then
        for _, cache in pairs(saved.guilds) do intern_rows(cache, pool) end
    end
    if type(saved.own) == "table" then
        for _, own in pairs(saved.own) do
            if type(own) == "table" then intern_rows(own.scans, pool) end
        end
    end
    return pool
end

function Crafts.canonical(content)
    local parts = {fields(content.op, content.profession)}
    if content.op == "rank" then
        parts[2] = fields(content.skill, content.max_skill)
    elseif content.op == "book" then
        local keyed = {}
        for _, recipe in ipairs(content.recipes) do keyed[Crafts.recipe_key(recipe)] = recipe end
        local keys = {}
        for key in pairs(keyed) do keys[#keys + 1] = key end
        table.sort(keys, bytes_less)
        for _, key in ipairs(keys) do parts[#parts + 1] = fields(recipe_tuple(keyed[key])) end
    end
    return table.concat(parts)
end

local bit_bxor = type(bit) == "table" and type(bit.bxor) == "function" and bit.bxor or nil
local BYTE_LO, BYTE_HI, XOR_LO, XOR_HI
if not bit_bxor then
    BYTE_LO, BYTE_HI = {}, {}
    for b = 0, 255 do
        BYTE_LO[b] = b % 16
        BYTE_HI[b] = math.floor(b / 16)
    end
    XOR_LO, XOR_HI = {}, {}
    for a = 0, 15 do
        local row_lo, row_hi = {}, {}
        for b = 0, 15 do
            local result, mask = 0, 1
            for _ = 1, 4 do
                if math.floor(a / mask) % 2 ~= math.floor(b / mask) % 2 then result = result + mask end
                mask = mask * 2
            end
            row_lo[b] = result
            row_hi[b] = result * 16
        end
        XOR_LO[a] = row_lo
        XOR_HI[a] = row_hi
    end
end

local sbyte = string.byte

local function fnv_step(hash, text)
    local len = #text
    local i = 1
    local limit = len - 3
    if bit_bxor then
        local bxor = bit_bxor
        while i <= limit do
            local b1, b2, b3, b4 = sbyte(text, i, i + 3)
            hash = bxor(hash, b1)
            hash = (hash * 403 + (hash % 256) * 16777216) % 4294967296
            hash = bxor(hash, b2)
            hash = (hash * 403 + (hash % 256) * 16777216) % 4294967296
            hash = bxor(hash, b3)
            hash = (hash * 403 + (hash % 256) * 16777216) % 4294967296
            hash = bxor(hash, b4)
            hash = (hash * 403 + (hash % 256) * 16777216) % 4294967296
            i = i + 4
        end
        while i <= len do
            hash = bxor(hash, sbyte(text, i))
            hash = (hash * 403 + (hash % 256) * 16777216) % 4294967296
            i = i + 1
        end
        return hash
    end
    local blo, bhi, xlo, xhi = BYTE_LO, BYTE_HI, XOR_LO, XOR_HI
    while i <= limit do
        local b1, b2, b3, b4 = sbyte(text, i, i + 3)
        local low = hash % 256
        hash = hash - low + xlo[blo[low]][blo[b1]] + xhi[bhi[low]][bhi[b1]]
        hash = (hash * 403 + (hash % 256) * 16777216) % 4294967296
        low = hash % 256
        hash = hash - low + xlo[blo[low]][blo[b2]] + xhi[bhi[low]][bhi[b2]]
        hash = (hash * 403 + (hash % 256) * 16777216) % 4294967296
        low = hash % 256
        hash = hash - low + xlo[blo[low]][blo[b3]] + xhi[bhi[low]][bhi[b3]]
        hash = (hash * 403 + (hash % 256) * 16777216) % 4294967296
        low = hash % 256
        hash = hash - low + xlo[blo[low]][blo[b4]] + xhi[bhi[low]][bhi[b4]]
        hash = (hash * 403 + (hash % 256) * 16777216) % 4294967296
        i = i + 4
    end
    while i <= len do
        local b = sbyte(text, i)
        local low = hash % 256
        hash = hash - low + xlo[blo[low]][blo[b]] + xhi[bhi[low]][bhi[b]]
        hash = (hash * 403 + (hash % 256) * 16777216) % 4294967296
        i = i + 1
    end
    return hash
end

local function fnv(text)
    return string.format("%08x", fnv_step(2166136261, text))
end

function Crafts.hash(content)
    return fnv(Crafts.canonical(content))
end

local function json_bytes(text)
    if not text:find('[\\"<>&\226]') then return #text + 2 end
    local _, quotes = text:gsub('[\\"]', "")
    local _, html = text:gsub("[<>&]", "")
    local _, lines = text:gsub("\226\128[\168\169]", "")
    return #text + 2 + quotes + 5 * html + 3 * lines
end

local function pair_bytes(key, value)
    return #key + 3 + (type(value) == "string" and json_bytes(value) or #tostring(value))
end

local function recipe_json_bytes(recipe)
    local bytes = pair_bytes("recipe_name", recipe.recipe_name)
    for j = 2, #recipe_fields do
        local key = recipe_fields[j]
        if recipe[key] ~= nil then bytes = bytes + 1 + pair_bytes(key, recipe[key]) end
    end
    return bytes
end

local book_recipe_bytes = setmetatable({}, {__mode = "k"})

function Crafts.operation_bytes(event, character)
    local total = 2 + 4 + pair_bytes("op", event.op)
        + pair_bytes("character", character or event.character) + pair_bytes("profession", event.profession)
        + pair_bytes("scanned_at", event.scanned_at) + pair_bytes("hash", event.hash)
    if event.op == "rank" then
        return total + 2 + pair_bytes("skill", event.skill) + pair_bytes("max_skill", event.max_skill)
    end
    if event.op == "book" then
        local recipes = event.recipes
        local cached = recipes and book_recipe_bytes[recipes]
        if cached and cached.n == #recipes then
            return total + cached.bytes
        end
        total = total + #',"recipes":[]'
        for i, recipe in ipairs(recipes) do
            total = total + (i > 1 and 3 or 2) + recipe_json_bytes(recipe)
        end
    end
    return total
end

function Crafts.event_bytes(event, seq, at)
    return Crafts.operation_bytes(event) + 3 + pair_bytes("kind", "crafts")
        + pair_bytes("seq", seq or event.seq) + pair_bytes("at", at or event.at)
end

function Crafts.valid_time(at, now, removal)
    return unix(at) and at <= now + 300 and at >= now - (removal and 31 or 30) * Crafts.DAY
end

function Crafts.observation(content, character, at, downloaded)
    character = clean_text(character, 48)
    if not character or character == "" or not Crafts.labels[content.profession] or not unix(at) then
        return nil, "Invalid craft observation"
    end
    local event = {op = content.op, profession = content.profession, character = character, scanned_at = at}
    if event.op == "rank" then
        if not integer(content.max_skill, 0, 2000) or not integer(content.skill, 0, content.max_skill) then
            return nil, "Invalid profession rank"
        end
        event.skill, event.max_skill = content.skill, content.max_skill
    elseif event.op == "book" then
        event.recipes = checked_recipes(content.recipes)
        if not event.recipes then return nil, "Invalid or duplicate recipe" end
    elseif event.op ~= "remove" then
        return nil, "Unknown craft operation"
    end
    event.hash = Crafts.hash(event)
    local size = downloaded and Crafts.operation_bytes(event, "x") or Crafts.event_bytes(event, 2000000000, 4000000000)
    if size > Crafts.MAX_EVENT_BYTES then
        return nil, "Recipe book exceeds 96 KiB"
    end
    return event
end

function Crafts.identity(name, realm)
    if type(name) ~= "string" or name == "" or type(realm) ~= "string" or realm == "" then return nil end
    local character, suffix = name:match("^([^-]+)%-(.+)$")
    local full = (character or name) .. "-" .. (suffix or realm):gsub("%s+", "")
    if clean_text(full, 48) ~= full then return nil end
    return fold(full), full
end

function Crafts.character_name(full)
    return full:match("^([^-]+)") or full
end

local operations = {"rank", "book", "remove"}
local table_rev = setmetatable({}, {__mode = "k"})

function Crafts.merge(cache, key, event, source)
    local rows = cache[key]
    local row = rows and rows[event.profession]
    local op, at = event.op, event.scanned_at
    local previous = row and row[op]
    if previous and at <= previous.scanned_at then
        if at == previous.scanned_at and event.hash ~= previous.hash then return false, "Conflicting craft observation" end
        if at ~= previous.scanned_at or previous.recipes or not event.recipes then return false end
    end
    if op ~= "remove" and row and row.remove and at <= row.remove.scanned_at then return false end
    if op == "book" and not event.recipes and previous and previous.recipes then return false end
    rows = rows or {}
    row = row or {}
    cache[key], rows[event.profession] = rows, row
    if op == "remove" then
        for _, field in ipairs({"rank", "book"}) do
            if row[field] and row[field].scanned_at <= at then row[field] = nil end
        end
    end
    local stored = {}
    for name, value in pairs(event) do stored[name] = value end
    stored.source = source
    row[op] = stored
    table_rev[cache] = (table_rev[cache] or 0) + 1
    return true
end

local READ_STEP = 256

-- With pause, the function calls it after each READ_STEP recipes and rows, so a coroutine can spread the work over frames.
function Crafts.decode_download(data, intern, pause)
    if type(data) ~= "table" or data.v ~= 1 or type(data.complete) ~= "boolean"
        or not array(data.dictionary, 256 * 1024) or not array(data.rows, 1024)
    then return nil end
    local work = 0
    local function did(count)
        work = work + count
        if pause and work >= READ_STEP then
            work = 0
            pause()
        end
    end
    local dictionary, dict_key, dict_field, dict_bytes = {}, {}, {}, {}
    for i, tuple in ipairs(data.dictionary) do
        if not array(tuple, 5) or #tuple ~= 5 then return nil end
        local recipe = from_tuple(unpack(tuple))
        local row = recipe and check_recipe(recipe)
        if not row then return nil end
        if intern then
            local ik = recipe_intern_key(row)
            local shared = intern[ik]
            if shared then row = shared else intern[ik] = row end
        end
        dictionary[i] = row
        dict_key[i] = Crafts.recipe_key(row)
        dict_field[i] = fields(recipe_tuple(row))
        dict_bytes[i] = recipe_json_bytes(row)
        did(1)
    end
    did(#dictionary)
    local dict_order = {}
    for i = 1, #dictionary do dict_order[i] = i end
    table.sort(dict_order, function(a, b)
        local ka, kb = dict_key[a], dict_key[b]
        if ka == kb then return a < b end
        return bytes_less(ka, kb)
    end)
    local dict_rank, rank_field = {}, {}
    for rank, idx in ipairs(dict_order) do
        dict_rank[idx] = rank
        rank_field[rank] = dict_field[idx]
    end
    local out = {complete = data.complete, cache = {}}
    local book_prefix = 2 + 4 + pair_bytes("op", "book") + pair_bytes("character", "x")
    for _, row in ipairs(data.rows) do
        if not array(row, 10) or #row ~= 10 then return nil end
        local name, profession, skill, max_skill, rank_at, rank_hash, book_at, book_hash, removed_at, refs = unpack(row)
        if type(name) ~= "string" or clean_text(name, 48) ~= name or name == "" or not Crafts.labels[profession]
            or not integer(max_skill, 0, 2000) or not integer(skill, 0, max_skill) or type(refs) ~= "string" or #refs > 8192
            or not (removed_at == 0 or unix(removed_at))
            or (rank_at == 0 and (rank_hash ~= "" or skill ~= 0 or max_skill ~= 0))
            or (book_at == 0 and (book_hash ~= "" or (refs ~= "" and refs ~= "-")))
        then return nil end
        local key = fold(name)
        local rows = out.cache[key] or {}
        if rows[profession] then return nil end
        out.cache[key] = rows
        local record = {}
        rows[profession] = record
        did(1)
        for _, op in ipairs(operations) do
            local at = op == "rank" and rank_at or op == "book" and book_at or removed_at
            if at ~= 0 then
                if not unix(at) or (op ~= "remove" and at <= removed_at) then return nil end
                local event
                if op == "book" and refs == "-" then
                    if data.complete or not hash_text(book_hash) then return nil end
                    event = {op = op, profession = profession, character = name, scanned_at = at, hash = book_hash}
                elseif op == "book" then
                    local recipes, seen, ranks = {}, {}, {}
                    local recipe_sum = 0
                    if refs ~= "" then
                        if not refs:match("^[a-z0-9,]+$") or refs:match("^,") or refs:match(",$") or refs:find(",,", 1, true) then return nil end
                        for ref in refs:gmatch("[^,]+") do
                            local idx = #ref <= 4 and tonumber(ref, 36) or nil
                            local recipe = idx and dictionary[idx]
                            if not recipe or #recipes >= 1024 then return nil end
                            local rkey = dict_key[idx]
                            if seen[rkey] then return nil end
                            seen[rkey] = true
                            recipes[#recipes + 1] = recipe
                            ranks[#ranks + 1] = dict_rank[idx]
                            recipe_sum = recipe_sum + dict_bytes[idx]
                        end
                    end
                    local hash_num = fnv_step(2166136261, fields("book", profession))
                    if #ranks > 0 then
                        table.sort(ranks)
                        for i = 1, #ranks do
                            hash_num = fnv_step(hash_num, rank_field[ranks[i]])
                            did(1)
                        end
                    end
                    local hash = string.format("%08x", hash_num)
                    if hash ~= book_hash then return nil end
                    local n = #recipes
                    local recipe_total = #',"recipes":[]' + (n > 0 and (3 * n - 1) or 0) + recipe_sum
                    local size = book_prefix + pair_bytes("profession", profession)
                        + pair_bytes("scanned_at", at) + pair_bytes("hash", hash) + recipe_total
                    if size > Crafts.MAX_EVENT_BYTES then return nil end
                    book_recipe_bytes[recipes] = {n = n, bytes = recipe_total}
                    event = {op = "book", profession = profession, character = name, scanned_at = at, hash = hash, recipes = recipes}
                else
                    local content = {op = op, profession = profession}
                    local expected = op == "rank" and rank_hash or nil
                    if op == "rank" then content.skill, content.max_skill = skill, max_skill end
                    event = Crafts.observation(content, name, at, true)
                    if not event or (expected ~= nil and event.hash ~= expected) then return nil end
                end
                event.source = "download"
                record[op] = event
            end
        end
    end
    return out
end

function Crafts.compact_download(download)
    if type(download) ~= "table" or download.compacted or type(download.cache) ~= "table" then return end
    for _, rows in pairs(download.cache) do
        for _, record in pairs(rows) do
            for _, op in ipairs(operations) do
                local ev = record[op]
                if ev then record[op] = {scanned_at = ev.scanned_at} end
            end
        end
    end
    download.compacted = true
end

local alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
local digits = {}
for i = 1, #alphabet do digits[alphabet:byte(i)] = i - 1 end

local function base64(text)
    local parts, value, bits = {}, 0, 0
    for i = 1, #text do
        value, bits = value * 256 + text:byte(i), bits + 8
        while bits >= 6 do
            bits = bits - 6
            local index = math.floor(value / 2 ^ bits) + 1
            parts[#parts + 1] = alphabet:sub(index, index)
            value = value % 2 ^ bits
        end
    end
    if bits > 0 then
        local index = value * 2 ^ (6 - bits) + 1
        parts[#parts + 1] = alphabet:sub(index, index)
    end
    return table.concat(parts)
end

local function from_base64(text)
    if #text % 4 == 1 then return nil end
    local parts, value, bits = {}, 0, 0
    for i = 1, #text do
        local digit = digits[text:byte(i)]
        if not digit then return nil end
        value, bits = value * 64 + digit, bits + 6
        if bits >= 8 then
            bits = bits - 8
            parts[#parts + 1] = string.char(math.floor(value / 2 ^ bits))
            value = value % 2 ^ bits
        end
    end
    if value == 0 then return table.concat(parts) end
end

local function natural(text, min, max)
    if type(text) ~= "string" or #text > 10 or not text:match("^%d+$") then return nil end
    local n = tonumber(text)
    if tostring(n) == text and integer(n, min, max) then return n end
end

local function observation_key(event)
    return fields(event.character, event.profession, event.op)
end

local function decode_key(key)
    local read, done = reader(key)
    local character, profession, op = read(), read(), read()
    if not done() or type(character) ~= "string" or character == "" or clean_text(character, 48) ~= character
        or not Crafts.labels[profession] or (op ~= "rank" and op ~= "book" and op ~= "remove")
    then return nil end
    return character, profession, op
end

local PAGE_SIZE = 128
local MAX_DIRECTORY = 4096
local CHUNK_SIZE = 200
local MAX_CHUNKS = 1024
local TIMEOUT = 30

local function dir_cursor(root, page)
    return page == 1 and root or root .. "." .. tostring(page)
end

function Crafts.parse_message(body, channel)
    if type(body) ~= "string" or #Crafts.PREFIX + 1 + #body > 255 then return nil end
    local v, kind, tail = body:match("^([^|]+)|([^|]+)|(.+)$")
    if v ~= "C1" then return nil end
    if kind == "D" and channel == "GUILD" then
        local scope, root, count = tail:match("^([^|]+)|([^|]+)|([^|]+)$")
        count = natural(count, 0, MAX_DIRECTORY)
        if (scope == "self" or scope == "officer") and hash_text(root) and count then
            return {kind = kind, scope = scope, root = root, count = count}
        end
    elseif channel == "WHISPER" and kind == "R" then
        local id, op, value = tail:match("^([^|]+)|([^|]+)|(.+)$")
        if not hash_text(id) then return nil end
        if op == "dir" then
            local root, page = value:match("^([0-9a-f]+)%.(%d+)$")
            if root then page = natural(page, 2, MAX_DIRECTORY / PAGE_SIZE) else root, page = value, 1 end
            if hash_text(root) and page then return {kind = kind, id = id, op = op, root = root, page = page} end
        elseif op == "data" then
            local key, at, hash = value:match("^([^|]+)|([^|]+)|([^|]+)$")
            key = key and from_base64(key)
            at = natural(at, 1000000000, 4000000000)
            if key and decode_key(key) and at and hash_text(hash) then
                return {kind = kind, id = id, op = op, key = key, at = at, hash = hash}
            end
        end
    elseif channel == "WHISPER" and kind == "B" then
        local id, index, count, chunk = tail:match("^([^|]+)|([^|]+)|([^|]+)|([A-Za-z0-9_%-]+)$")
        index, count = natural(index, 1, MAX_CHUNKS), natural(count, 1, MAX_CHUNKS)
        if hash_text(id) and index and count and index <= count and #chunk <= CHUNK_SIZE
            and (index == count or #chunk == CHUNK_SIZE)
        then return {kind = kind, id = id, index = index, count = count, chunk = chunk} end
    end
end

local function entry_bytes(entry)
    return fields(entry.key, entry.at, entry.hash, entry.available and "1" or "0")
end

local function directory_hash(entries, complete)
    local parts = {complete and "1" or "0"}
    for _, entry in ipairs(entries) do parts[#parts + 1] = entry_bytes(entry) end
    return fnv(table.concat(parts))
end

local function directory_page(directory, page)
    local start = (page - 1) * PAGE_SIZE + 1
    if page > 1 and start > #directory.entries then return nil end
    local parts = {fields(directory.complete and "1" or "0", dir_cursor(directory.root, page))}
    for i = start, math.min(start + PAGE_SIZE - 1, #directory.entries) do
        parts[#parts + 1] = entry_bytes(directory.entries[i])
    end
    return table.concat(parts)
end

local function decode_page(raw, request, realm, now)
    local read, done = reader(raw)
    local complete, cursor = read(), read()
    if (complete ~= "0" and complete ~= "1") or cursor ~= dir_cursor(request.root, request.page) then return nil end
    local count = math.min(PAGE_SIZE, request.count - (request.page - 1) * PAGE_SIZE)
    local entries = {}
    for i = 1, count do
        local key, at, hash, available = read(), natural(read(), 1000000000, 4000000000), read(), read()
        local character, profession, op
        if key then character, profession, op = decode_key(key) end
        local owner = Crafts.identity(character, realm)
        if not owner or not character:find("-", 1, true) or not Crafts.valid_time(at, now, op == "remove")
            or not hash_text(hash) or (available ~= "1" and (available ~= "0" or op ~= "book"))
        then return nil end
        entries[i] = {key = key, at = at, hash = hash, available = available == "1",
            character = character, owner = owner, profession = profession, op = op}
    end
    if done() then return entries, complete == "1" end
end

local function data_bytes(event)
    return fields(observation_key(event), event.scanned_at, event.hash) .. Crafts.canonical(event)
end

local function decode_observation(raw, expected)
    local read, done = reader(raw)
    local key, at, hash, op, profession = read(), read(), read(), read(), read()
    if key ~= expected.key or at ~= tostring(expected.at) or hash ~= expected.hash
        or op ~= expected.op or profession ~= expected.profession then return nil end
    local content = {op = op, profession = profession}
    if op == "rank" then
        content.skill, content.max_skill = natural(read(), 0, 2000), natural(read(), 0, 2000)
    elseif op == "book" then
        content.recipes = {}
        while not done() do
            local name, item, item_id, recipe_id, category = read(), read(), read(), read(), read()
            local recipe = from_tuple(name, item, natural(item_id, 0, 2147483647), natural(recipe_id, 0, 2147483647), category)
            if not recipe or #content.recipes >= 1024 then return nil end
            content.recipes[#content.recipes + 1] = recipe
        end
    end
    if not done() then return nil end
    local event = Crafts.observation(content, expected.character, expected.at)
    if event and event.hash == hash and raw == data_bytes(event) then return event end
end

local function bytes_to_send(id, raw)
    local encoded = base64(raw)
    local count = math.ceil(#encoded / CHUNK_SIZE)
    if count < 1 or count > MAX_CHUNKS then return nil end
    local packets = {}
    for i = 1, count do
        packets[i] = table.concat({"C1", "B", id, i, count, encoded:sub((i - 1) * CHUNK_SIZE + 1, i * CHUNK_SIZE)}, "|")
    end
    return packets
end

function Crafts.saved(value)
    if type(value) ~= "table" or value.v ~= 1 then value = {v = 1} end
    for _, field in ipairs({"own", "guilds", "pending", "reagents"}) do
        if type(value[field]) ~= "table" then value[field] = {} end
    end
    if next(value.guilds) ~= nil or next(value.own) ~= nil then
        Crafts.intern_saved(value)
    end
    return value
end

-- The required reagents of one recipe from Client.get_recipe_reagents: 1 to 12 rows of a safe name,
-- an optional item ID and a count of 1 to 100. Anything else gives nil, so nothing is kept.
function Crafts.checked_reagents(list)
    if not array(list, Crafts.MAX_REAGENTS) or #list == 0 then return nil end
    local checked = {}
    for i, reagent in ipairs(list) do
        if type(reagent) ~= "table" then return nil end
        local name = Crafts.scan_text(reagent.name, 120)
        if not name or name == "" or not integer(reagent.count, 1, Crafts.MAX_REAGENT_COUNT) then return nil end
        if reagent.item_id ~= nil and not integer(reagent.item_id, 1, 2147483647) then return nil end
        checked[i] = {name = name, count = reagent.count, item_id = reagent.item_id}
    end
    return checked
end

-- A name that the game gave before the item was in its cache. Such a row is read again on the next scan.
local function placeholder(row)
    for _, reagent in ipairs(row) do
        if reagent.name:find("^Item #%d+$") or reagent.name == "Reagent" then return true end
    end
    return false
end

-- True when a scan should read the reagents of this recipe: none are kept yet, or a name is a placeholder.
function Crafts.reagents_needed(saved, recipe_id)
    local row = type(saved.reagents) == "table" and saved.reagents[recipe_id] or nil
    return type(row) ~= "table" or placeholder(row)
end

-- Keep the reagents once per recipe ID, for every character on this account. The watcher adds them to the
-- recipes of a shared book. They are not part of the observation hash, so old scans stay valid.
function Crafts.record_reagents(saved, recipe_id, list)
    if not integer(recipe_id, 1, 2147483647) then return false end
    local checked = Crafts.checked_reagents(list)
    if not checked then return false end
    if type(saved.reagents) ~= "table" then saved.reagents = {} end
    if saved.reagents[recipe_id] == nil then
        local count = 0
        for _ in pairs(saved.reagents) do count = count + 1 end
        if count >= Crafts.MAX_REAGENT_RECIPES then return false end
    end
    saved.reagents[recipe_id] = checked
    return true
end

local function reset_network(session)
    session.queue, session.incoming, session.peers = {}, {}, {}
    session.offers, session.advertised = {}, nil
    session.synced, session.syncing, session.dirty = false, true, true
end

function Crafts.new_session(saved, player, realm, clock, now)
    local key, full = Crafts.identity(player, realm)
    if not key then return nil end
    local own = saved.own[key]
    if type(own) ~= "table" then own = {} end
    if type(own.share_crafts) ~= "boolean" then own.share_crafts = true end
    for _, field in ipairs({"scans", "shared", "withdrawals"}) do
        if type(own[field]) ~= "table" then own[field] = {} end
    end
    saved.own[key] = own
    local seed = tonumber(fnv(fields(key, now)), 16)
    local session = {saved = saved, own = own, key = key, name = full, realm = realm, seed = seed, counter = 0,
        next_packet = clock, next_ad = clock + 10 + seed % 51, refresh_at = clock + 280 + seed % 41,
        initial_sync_until = clock + 60}
    reset_network(session)
    return session
end

function Crafts.pause(session)
    reset_network(session)
    session.scan = nil
end

function Crafts.set_roster(session, roster, now)
    local guild = roster and roster.key
    local old = session.roster
    local changed = session.guild ~= guild or (old and roster and old.officer ~= roster.officer)
    if old and roster and not changed then
        local old_n, new_n = 0, 0
        for key, member in pairs(old.members) do
            old_n = old_n + 1
            if not roster.members[key] or roster.members[key].officer ~= member.officer then changed = true break end
        end
        if not changed then
            for _ in pairs(roster.members) do new_n = new_n + 1 end
            if old_n ~= new_n then changed = true end
        end
    end
    local dirty = changed or old == nil
    if changed then
        session.download_complete = nil
        reset_network(session)
    end
    session.roster, session.guild, session.cache = roster, guild, nil
    if not guild then return end
    local cache = session.saved.guilds[guild]
    if type(cache) ~= "table" then
        cache = {}
        session.saved.guilds[guild] = cache
        dirty = true
    end
    session.cache = cache
    for character in pairs(cache) do
        if not roster.members[character] then
            cache[character] = nil
            session.book_bytes = nil
            dirty = true
        end
    end
    for profession, removal in pairs(session.own.withdrawals[guild] or {}) do
        if not Crafts.valid_time(removal.scanned_at, now, true) then
            session.own.withdrawals[guild][profession] = nil
        elseif Crafts.merge(cache, session.key, removal, "self") then
            session.book_bytes = nil
            dirty = true
        end
    end
    local replayed
    if session.own.share_crafts and roster.members[session.key] then
        local shared_guild = session.own.shared[guild]
        for profession, row in pairs(session.own.scans[session.key] or {}) do
            local removal = row.remove
            if removal and Crafts.valid_time(removal.scanned_at, now, true)
                and Crafts.merge(cache, session.key, removal, "self")
            then
                if shared_guild and shared_guild[profession] then
                    shared_guild[profession] = math.max(shared_guild[profession], removal.scanned_at)
                end
                session.book_bytes = nil
                dirty = true
                replayed = replayed or {}
                replayed[#replayed + 1] = removal
            end
        end
    end
    for _, saved_cache in pairs(session.saved.guilds) do
        for character, rows in pairs(saved_cache) do
            for profession, row in pairs(rows) do
                for _, op in ipairs(operations) do
                    local ev = row[op]
                    if ev and not Crafts.valid_time(ev.scanned_at, now, op == "remove") then
                        row[op], session.book_bytes = nil, nil
                        dirty = true
                    end
                end
                if next(row) == nil then rows[profession] = nil end
            end
            if next(rows) == nil then saved_cache[character] = nil end
        end
    end
    if dirty then
        session.dirty = true
        session._rev = (session._rev or 0) + 1
    end
    return replayed
end

local function count_book_bytes(session)
    local bytes = 0
    for _, cache in pairs(session.saved.guilds) do
        for _, rows in pairs(cache) do
            for _, row in pairs(rows) do
                if row.book and row.book.recipes then
                    local size = row.book.payload_bytes or Crafts.event_bytes(row.book, 2000000000, 4000000000)
                    row.book.payload_bytes = size
                    bytes = bytes + size
                end
            end
        end
    end
    return bytes
end

local function merge_shared(session, owner, event, source)
    local record = (session.cache[owner] or {})[event.profession] or {}
    local last = record[event.op]
    if last and (event.scanned_at < last.scanned_at
        or (event.scanned_at == last.scanned_at and event.hash == last.hash and (last.recipes ~= nil or event.recipes == nil)))
    then
        return false
    end
    if event.op ~= "remove" and record.remove and event.scanned_at <= record.remove.scanned_at then
        return false
    end
    if event.op == "book" and event.recipes then
        local op_bytes = Crafts.operation_bytes(event)
        local size = op_bytes + 3 + pair_bytes("kind", "crafts")
            + pair_bytes("seq", 2000000000) + pair_bytes("at", 4000000000)
        local limit_size = source == "download"
            and (op_bytes - pair_bytes("character", event.character) + pair_bytes("character", "x"))
            or size
        if limit_size > Crafts.MAX_EVENT_BYTES then return false, "Recipe book exceeds 96 KiB" end
        session.book_bytes = session.book_bytes or count_book_bytes(session)
        if session.book_bytes + size - (last and last.payload_bytes or 0) > 6 * 1024 * 1024 then
            return false, "Guild recipe cache is full"
        end
        event.payload_bytes = size
    end
    local accepted, reason = Crafts.merge(session.cache, owner, event, source)
    if accepted then
        session._rev = (session._rev or 0) + 1
        if event.op == "book" and session.book_bytes then
            session.book_bytes = session.book_bytes + (event.payload_bytes or 0) - (last and last.payload_bytes or 0)
        elseif event.op == "remove" and record.book == nil then
            session.book_bytes = nil
        end
    end
    return accepted, reason
end

local function find_roster_member(session, name)
    local key = Crafts.identity(name, session.realm)
    if key and session.roster.members[key] then return key, true end
    local first = name:match("^(%S+)%s")
    key = first and Crafts.identity(first, session.realm)
    if key and session.roster.members[key] then return key, false end
end

function Crafts.hydrate(session, download, now)
    if not session.cache or not download or download.compacted then return end
    session.download_complete = session.download_complete ~= false and download.complete
    local matches, exact = {}, {}
    for name, rows in pairs(download.cache) do
        local key, direct = find_roster_member(session, name)
        if key then
            if direct then
                matches[key], exact[key] = rows, true
            elseif not exact[key] then
                if matches[key] == nil then matches[key] = rows else matches[key] = false end
            end
        end
    end
    for key, rows in pairs(matches) do
        if rows and (key ~= session.key or session.own.share_crafts) then
            for _, record in pairs(rows) do
                for _, op in ipairs(operations) do
                    local observation = record[op]
                    if observation and Crafts.valid_time(observation.scanned_at, now, op == "remove") then
                        local copy = {}
                        for field, value in pairs(observation) do copy[field] = value end
                        copy.character = session.roster.members[key].name
                        local _, reason = merge_shared(session, key, copy, "download")
                        if reason then session.reason = reason end
                    end
                end
            end
        end
    end
    session.dirty = true
    session._rev = (session._rev or 0) + 1
end

local function changed_daily(previous, event)
    return not previous or (event.scanned_at > previous.scanned_at
        and (event.hash ~= previous.hash or event.scanned_at - previous.scanned_at >= Crafts.DAY))
end

function Crafts.record_scan(session, event)
    local changed = Crafts.merge(session.own.scans, session.key, event, "self")
    if changed then session._rev = (session._rev or 0) + 1 end
    if not session.own.share_crafts or not session.cache then return changed end
    local cache_row = (session.cache[session.key] or {})[event.profession] or {}
    if not changed_daily(cache_row[event.op], event) then return changed end
    local shared, reason = merge_shared(session, session.key, event, "self")
    if reason then session.reason = reason end
    if shared then
        local history = session.own.shared[session.guild] or {}
        session.own.shared[session.guild] = history
        history[event.profession] = math.max(history[event.profession] or 0, event.scanned_at)
        session.dirty = true
        return true, event
    end
    return changed
end

function Crafts.set_sharing(session, enabled, now)
    if enabled == session.own.share_crafts then return end
    session.own.share_crafts = enabled
    if enabled then return end
    reset_network(session)
    session.book_bytes = nil
    session._rev = (session._rev or 0) + 1
    for guild, history in pairs(session.own.shared) do
        local removals = session.own.withdrawals[guild] or {}
        session.own.withdrawals[guild] = removals
        for profession, at in pairs(history) do
            local removal = Crafts.observation({op = "remove", profession = profession}, session.name, math.max(now, at + 1))
            if removal then removals[profession] = removal end
        end
        session.own.shared[guild] = nil
    end
    for guild, cache in pairs(session.saved.guilds) do
        cache[session.key] = nil
        for _, removal in pairs(session.own.withdrawals[guild] or {}) do
            Crafts.merge(cache, session.key, removal, "self")
        end
    end
end

local function build_directory(session, now)
    local entries = {}
    local scope = session.roster.officer and "officer" or "self"
    local complete = scope == "self" or session.download_complete ~= false
    for owner, rows in pairs(session.cache) do
        if session.roster.members[owner] and (owner == session.key or scope == "officer") then
            for _, record in pairs(rows) do
                for _, op in ipairs(operations) do
                    local event = record[op]
                    if event and Crafts.valid_time(event.scanned_at, now, op == "remove")
                        and (event.source == "self" or (owner ~= session.key and (event.source == "owner" or event.source == "download")))
                        and (owner ~= session.key or session.own.share_crafts or op == "remove")
                    then
                        local available = op ~= "book" or event.recipes ~= nil
                        entries[#entries + 1] = {key = observation_key(event), at = event.scanned_at, hash = event.hash,
                            event = event, available = available}
                        if not available then complete = false end
                    end
                end
            end
        end
    end
    table.sort(entries, function(a, b)
        local x, y = a.event, b.event
        if x.character ~= y.character then return bytes_less(x.character, y.character) end
        if x.profession ~= y.profession then return bytes_less(x.profession, y.profession) end
        return bytes_less(x.op, y.op)
    end)
    if #entries > MAX_DIRECTORY then
        complete = false
        for i = MAX_DIRECTORY + 1, #entries do entries[i] = nil end
    end
    local by_key = {}
    for _, entry in ipairs(entries) do by_key[entry.key] = entry end
    return {entries = entries, by_key = by_key, complete = complete, scope = scope, root = directory_hash(entries, complete)}
end

local function add_job(session, job)
    if #session.queue >= 32 then return false end
    local count = 0
    for _, other in ipairs(session.queue) do
        if other.peer == job.peer and job.peer then count = count + 1 end
        if job.response and other.response and other.peer == job.peer and other.id == job.id then return false end
    end
    if count >= 2 then return false end
    job.index = 1
    session.queue[#session.queue + 1] = job
    return true
end

local function request(session, peer, wanted, clock)
    local total, count = 0, 0
    for _, waiting in pairs(session.incoming) do
        total = total + 1
        if waiting.peer == peer then
            if waiting.op == wanted.op and waiting.key == wanted.key and waiting.root == wanted.root then return false end
            count = count + 1
        end
        if wanted.op == "data" and waiting.key == wanted.key then return false end
    end
    if total >= 8 or count >= 2 then return false end
    session.counter = session.counter + 1
    local id = string.format("%08x", (session.seed + session.counter) % 4294967296)
    local value = wanted.op == "dir" and dir_cursor(wanted.root, wanted.page)
        or table.concat({base64(wanted.key), wanted.entry.at, wanted.entry.hash}, "|")
    local packet = table.concat({"C1", "R", id, wanted.op, value}, "|")
    if not add_job(session, {peer = peer, id = id, packets = {packet}, deadline = clock + TIMEOUT}) then return false end
    wanted.peer, wanted.parts, wanted.received, wanted.deadline = peer, {}, 0, clock + TIMEOUT
    session.incoming[id] = wanted
    return true
end

local function need_observation(session, entry)
    local row = (session.cache[entry.owner] or {})[entry.profession] or {}
    local current = row[entry.op]
    return (entry.op == "remove" or not row.remove or row.remove.scanned_at < entry.at)
        and (not current or current.scanned_at < entry.at
            or (entry.op == "book" and current.scanned_at == entry.at and current.hash == entry.hash and not current.recipes))
end

-- The game said that this member is not playing. The member is offline, whatever the roster cache says.
-- The ad, the requests and the jobs of the member go, so nobody whispers it again.
function Crafts.mark_offline(session, name)
    local peer = session.roster and Crafts.identity(name, session.realm)
    local member = peer and session.roster.members[peer]
    if not member or peer == session.key then return false end
    member.online = false
    session._rev = (session._rev or 0) + 1
    session.peers[peer] = nil
    for id, request in pairs(session.incoming) do
        if request.peer == peer then session.incoming[id] = nil end
    end
    for i = #session.queue, 1, -1 do
        if session.queue[i].peer == peer then table.remove(session.queue, i) end
    end
    return true
end

local function can_whisper(session, peer)
    local member = session.roster.members[peer]
    return member ~= nil and member.online ~= false
end

local function schedule_requests(session, clock, now, visible, profession)
    if next(session.peers) == nil then
        session.synced = false
        session.syncing = clock < session.initial_sync_until
        return
    end
    local best = {}
    local syncing, complete, partial = false, false, false
    for peer, ad in pairs(session.peers) do
        if ad.expires > clock and can_whisper(session, peer) then
            if not ad.entries then
                syncing = true
                if clock >= (ad.retry_at or 0) and (ad.scope == "officer" or visible or session.roster.officer or session.cache[peer]) then
                    local page = ad.pages and math.floor(#ad.pages / PAGE_SIZE) + 1 or 1
                    if request(session, peer, {op = "dir", root = ad.root, count = ad.count, page = page}, clock) then
                        ad.retry_at = clock + TIMEOUT
                    end
                end
            else
                if ad.scope == "officer" then
                    if ad.complete then complete = true else partial = true end
                end
                for _, entry in ipairs(ad.entries) do
                    if (entry.owner ~= session.key or entry.op == "remove")
                        and Crafts.valid_time(entry.at, now, entry.op == "remove") and need_observation(session, entry)
                    then
                        if entry.available then
                            syncing = true
                            local previous = best[entry.key]
                            local tried = session.offers[entry.key]
                            local weight = peer == entry.owner and 2 or 1
                            if tried and tried.peer == peer and tried.at == entry.at and tried.retry_at <= clock then weight = 0 end
                            if not previous or weight > previous.weight
                                or (weight == previous.weight and (entry.at > previous.entry.at
                                    or (entry.at == previous.entry.at and peer < previous.peer)))
                            then best[entry.key] = {entry = entry, peer = peer, weight = weight} end
                        elseif not complete then
                            syncing = true
                        end
                    end
                end
            end
        end
    end
    local choices = {}
    for _, candidate in pairs(best) do choices[#choices + 1] = candidate end
    table.sort(choices, function(a, b)
        local function priority(row)
            if row.entry.op == "remove" then return 1 end
            if visible and (not profession or row.entry.profession == profession) then return 2 end
            if session.roster.officer and row.peer == row.entry.owner then return 3 end
            return 4
        end
        local pa, pb = priority(a), priority(b)
        if pa ~= pb then return pa < pb end
        return bytes_less(a.entry.key, b.entry.key)
    end)
    for _, choice in ipairs(choices) do
        local entry = choice.entry
        local tried = session.offers[entry.key]
        if (visible or session.roster.officer or entry.op == "remove")
            and (not tried or tried.at ~= entry.at or tried.retry_at <= clock)
            and request(session, choice.peer, {op = "data", root = session.peers[choice.peer].root, key = entry.key, entry = entry}, clock)
        then session.offers[entry.key] = {at = entry.at, peer = choice.peer, retry_at = clock + TIMEOUT} end
    end
    session.synced = complete and not syncing
    session.syncing = syncing or (not complete and (partial or clock < session.initial_sync_until))
end

local function raw_response(session, request)
    local advertised = session.advertised
    if not advertised then return nil end
    if request.op == "dir" then
        if request.root == advertised.root then return directory_page(advertised, request.page) end
    else
        local entry = advertised.by_key[request.key]
        if entry and entry.available and request.at == entry.at and request.hash == entry.hash then
            local owner = Crafts.identity(entry.event.character, session.realm)
            local current = (session.cache[owner] or {})[entry.event.profession] or {}
            if current[entry.event.op] == entry.event then return data_bytes(entry.event) end
        end
    end
end

local function receive_chunk(session, peer, msg, clock, now)
    local request = session.incoming[msg.id]
    if not request or request.peer ~= peer or request.deadline <= clock then return nil end
    local ad = session.peers[peer]
    if not ad or ad.root ~= request.root or (ad.scope == "officer" and not session.roster.members[peer].officer) then
        session.incoming[msg.id] = nil
        return nil
    end
    local duplicate = request.parts[msg.index]
    if (request.count_chunks and request.count_chunks ~= msg.count) or (duplicate and duplicate ~= msg.chunk)
        or (request.op == "dir" and msg.count > 112)
    then
        session.incoming[msg.id] = nil
        ad.pages = nil
        return nil
    end
    if duplicate then return nil end
    request.parts[msg.index], request.count_chunks = msg.chunk, msg.count
    request.deadline, request.received = clock + TIMEOUT, request.received + 1
    if request.received ~= msg.count then return nil end
    session.incoming[msg.id] = nil
    local raw = from_base64(table.concat(request.parts))
    if not raw then ad.pages = nil return nil end

    if request.op == "dir" then
        local entries, complete = decode_page(raw, request, session.realm, now)
        if not entries or (ad.pages and complete ~= ad.complete) then ad.pages = nil return nil end
        local pages, keys = ad.pages or {}, {}
        for _, entry in ipairs(pages) do keys[entry.key] = true end
        for _, entry in ipairs(entries) do
            if keys[entry.key] or not session.roster.members[entry.owner]
                or (ad.scope == "self" and entry.owner ~= peer)
            then ad.pages = nil return nil end
            keys[entry.key] = true
            pages[#pages + 1] = entry
        end
        ad.pages, ad.complete, ad.retry_at = pages, complete, clock
        if #pages == ad.count then
            ad.pages = nil
            if directory_hash(pages, complete) == ad.root then ad.entries = pages end
        end
        return nil
    end

    local expected = request.entry
    if not session.roster.members[expected.owner] or (expected.owner ~= peer and ad.scope ~= "officer")
        or (expected.owner == session.key and expected.op ~= "remove")
        or not Crafts.valid_time(expected.at, now, expected.op == "remove")
    then return nil end
    local event = decode_observation(raw, expected)
    if not event then return nil end
    local source = expected.owner == peer and "owner" or "officer"
    local accepted, reason = merge_shared(session, expected.owner, event, source)
    session.reason = reason or session.reason
    if accepted then
        session.dirty = session.dirty or (session.roster.officer and source == "owner")
        return event, source
    end
end

function Crafts.receive(session, body, channel, sender, clock, now)
    if not session.cache then return nil end
    local peer = Crafts.identity(sender, session.realm)
    local member = peer and session.roster.members[peer]
    if not member or peer == session.key or member.online == false then return nil end
    local msg = Crafts.parse_message(body, channel)
    if not msg then return nil end
    if msg.kind == "D" then
        if msg.scope == "officer" and not member.officer then return nil end
        local previous = session.peers[peer]
        if previous and previous.seen + 60 > clock then return nil end
        if previous and previous.root == msg.root and previous.count == msg.count and previous.scope == msg.scope then
            previous.seen, previous.expires = clock, clock + 660
        else
            msg.seen, msg.expires = clock, clock + 660
            session.peers[peer] = msg
        end
    elseif msg.kind == "R" then
        local raw = raw_response(session, msg)
        local packets = raw and bytes_to_send(msg.id, raw)
        if packets then add_job(session, {peer = peer, id = msg.id, packets = packets, response = true, deadline = clock + TIMEOUT}) end
    else
        return receive_chunk(session, peer, msg, clock, now)
    end
end

function Crafts.tick(session, clock, now, blocked, send, visible, profession)
    if not session.cache then return end
    for id, request in pairs(session.incoming) do
        if request.deadline <= clock or not can_whisper(session, request.peer) then
            session.incoming[id] = nil
            if request.op == "dir" then
                local ad = session.peers[request.peer]
                if ad and ad.root == request.root then ad.retry_at = clock + 2 end
            end
        end
    end
    for peer, ad in pairs(session.peers) do
        if ad.expires <= clock then session.peers[peer] = nil end
    end
    for key, offer in pairs(session.offers) do
        if offer.retry_at + 60 <= clock then session.offers[key] = nil end
    end
    for i = #session.queue, 1, -1 do
        local job = session.queue[i]
        if job.deadline <= clock or not can_whisper(session, job.peer) then table.remove(session.queue, i) end
    end
    if blocked or clock < session.next_packet then return end

    schedule_requests(session, clock, now, visible, profession)
    local job = session.queue[1]
    local advertise = clock >= session.next_ad and (session.dirty or clock >= session.refresh_at)
    local directory
    local packet, target
    if advertise then
        directory = build_directory(session, now)
        if not session.advertised or directory.root ~= session.advertised.root or clock >= session.refresh_at then
            packet = table.concat({"C1", "D", directory.scope, directory.root, #directory.entries}, "|")
        else
            session.dirty = false
        end
    end
    if not packet and job then
        packet, target = job.packets[job.index], session.roster.members[job.peer].name
    end
    if not packet then return end

    local ok, reason = send(packet, target)
    session.next_packet = clock + (ok and 0.5 or reason == "throttled" and 10 or 2)
    if not ok then return end
    if not target then
        session.advertised, session.dirty = directory, false
        session.next_ad, session.refresh_at = clock + 60, clock + 280 + session.seed % 41
    elseif job.index == #job.packets then
        table.remove(session.queue, 1)
    else
        job.index, job.deadline = job.index + 1, clock + TIMEOUT
        -- Rotate independent replies so each active receiver sees progress.
        table.remove(session.queue, 1)
        session.queue[#session.queue + 1] = job
    end
end

local function match_quality(text, query)
    text = fold(text or "")
    if text == query then return 1 end
    local start = text:find(query, 1, true)
    if start == 1 then return 2 end
    if start then return 3 end
    return 4
end

local function recipe_before(a, b)
    if not a or not b then return not a and b ~= nil end
    return bytes_less(Crafts.recipe_key(a), Crafts.recipe_key(b))
end

local function search_less(a, b)
    if a.quality ~= b.quality then return a.quality < b.quality end
    if a.observed.scanned_at ~= b.observed.scanned_at then return a.observed.scanned_at > b.observed.scanned_at end
    if a.owner ~= b.owner then return bytes_less(a.owner, b.owner) end
    if a.profession ~= b.profession then return a.profession < b.profession end
    return recipe_before(a.recipe, b.recipe)
end

local function each_owner(session, visit)
    if session.cache then
        for owner, rows in pairs(session.cache) do
            if owner ~= session.key then visit(owner, rows) end
        end
    end
    if session.own and session.own.scans then
        visit(session.key, session.own.scans[session.key] or {})
    end
end
-- Rows go to emit(row) one by one. emit returns true to keep the row; a row it does not keep is reused.
-- With no emit, rows collect in the returned list.
local function search_rows(session, query, profession, now, display_name, mode, category, emit)
    local results, fallback, known = {}, {}, false
    if not session then return results, known end
    local emitted, spare = 0, nil
    if not emit then emit = function(row) results[#results + 1] = row; return true end end
    query = fold(query or "")
    local cat_filter = category and fold(category) or nil
    if cat_filter == "" then cat_filter = nil end
    local id_type, id = query:match("^(%a+):(%d+)$")
    id = tonumber(id)
    local want_summaries = mode ~= "recipes"
    local want_recipes = mode ~= "crafters"
    -- Guild members often share the same recipes. Score each text once per query.
    local scores, mains = {}, {}
    local function score(text)
        text = text or ""
        if not scores[text] then scores[text] = match_quality(text, query) end
        return scores[text]
    end
    local function recipe_quality(recipe)
        local quality = math.min(score(recipe.recipe_name), score(recipe.item_name), score(recipe.category))
        if id and ((id_type == "item" and recipe.item_id == id) or (id_type == "recipe" and recipe.recipe_id == id)) then
            quality = 1
        end
        return quality
    end
    local function category_ok(recipe)
        return not cat_filter or (recipe.category and fold(recipe.category) == cat_filter)
    end
    local function collect_rows(owner, rows)
        for code, row in pairs(rows) do
            local rank = row.rank
            local book = row.book
            if rank and not Crafts.valid_time(rank.scanned_at, now) then rank = nil end
            if book and not Crafts.valid_time(book.scanned_at, now) then book = nil end
            if rank or book then
                known = true
                if not profession or code == profession then
                    local observation = rank or book
                    local name = Crafts.character_name(observation.character)
                    local main = mains[name]
                    if main == nil then
                        main = display_name and display_name(name) or false
                        mains[name] = main
                    end
                    main = main or nil
                    local function append(quality, recipe, observed)
                        local row = spare or {}
                        row.character, row.main, row.profession, row.rank, row.book = name, main, code, rank, book
                        row.recipe, row.observed, row.quality, row.owner = recipe, observed, quality, owner
                        emitted = emitted + 1
                        spare = not emit(row) and row or nil
                    end
                    local title_match = math.min(score(code), score(Crafts.labels[code]), score(name), score(main))
                    local newest = (not rank or book and book.scanned_at > rank.scanned_at) and book or rank
                    if want_summaries then
                        local summary_match = title_match
                        if mode == "crafters" and query ~= "" and summary_match == 4 and book and book.recipes then
                            for _, recipe in ipairs(book.recipes) do
                                local quality = recipe_quality(recipe)
                                if quality < summary_match then summary_match = quality end
                            end
                        end
                        if query == "" or summary_match < 4 then
                            append(query == "" and 1 or summary_match, nil, newest)
                        end
                    elseif not cat_filter and (not book or not book.recipes or #book.recipes == 0)
                        and (query == "" or title_match < 4)
                    then
                        fallback[#fallback + 1] = {character = name, main = main, profession = code, rank = rank,
                            book = book, recipe = nil, observed = newest, quality = query == "" and 1 or title_match,
                            owner = owner}
                    end
                    local show_recipes = want_recipes and book and book.recipes ~= nil
                    if show_recipes and query == "" then
                        show_recipes = mode == "recipes" or (mode == "browse" and profession ~= nil)
                    end
                    if show_recipes then
                        for _, recipe in ipairs(book.recipes) do
                            if category_ok(recipe) then
                                local quality = 1
                                if query ~= "" then
                                    quality = recipe_quality(recipe)
                                    if mode ~= nil then quality = math.min(title_match, quality) end
                                end
                                if quality < 4 then append(quality, recipe, book) end
                            end
                        end
                    end
                end
            end
        end
    end
    each_owner(session, collect_rows)
    if mode == "recipes" and emitted == 0 then
        for _, row in ipairs(fallback) do emit(row) end
    end
    return results, known
end

function Crafts.search(session, query, profession, now, display_name, mode, category)
    local results, known = search_rows(session, query, profession, now, display_name, mode, category)
    table.sort(results, search_less)
    return results, known
end

function Crafts.order_recipes(session, now)
    local recipes = {}
    local rows = Crafts.search(session, "", nil, now, nil, "recipes")
    for _, row in ipairs(rows) do
        if row.recipe then recipes[row.profession .. ":" .. Crafts.recipe_key(row.recipe)] = row.recipe end
    end
    return recipes
end

local sfind = string.find
local EMPTY_LIST = {}

local function match_folded(text, query)
    if text == "" then return 4 end
    if text == query then return 1 end
    local start = sfind(text, query, 1, true)
    if start == 1 then return 2 end
    if start then return 3 end
    return 4
end

local function track_time_bounds(at, now, valid_from, valid_until)
    if not unix(at) then return valid_from, valid_until end
    local lo, hi = at - 300, at + 30 * Crafts.DAY
    if at <= now + 300 and at >= now - 30 * Crafts.DAY then
        if lo > valid_from then valid_from = lo end
        if hi < valid_until then valid_until = hi end
    elseif at > now + 300 then
        local upper = lo - 1
        if upper < valid_until then valid_until = upper end
    else
        local lower = hi + 1
        if lower > valid_from then valid_from = lower end
    end
    return valid_from, valid_until
end

local function compare_crafter_entries(a, b)
    if a.online ~= b.online then return a.online end
    if a.skill ~= b.skill then return a.skill > b.skill end
    if a.observed.scanned_at ~= b.observed.scanned_at then return a.observed.scanned_at > b.observed.scanned_at end
    return (a.sort_name or fold(a.character)) < (b.sort_name or fold(b.character))
end

local function compare_index_entries(a, b)
    if a.online ~= b.online then return a.online end
    if a.skill ~= b.skill then return a.skill > b.skill end
    if a.book_at ~= b.book_at then return a.book_at > b.book_at end
    return a.char_fold < b.char_fold
end

-- search_less for rows of one group, which share a profession.
local function beats_raw(quality, observed, owner, recipe, b_quality, b_observed, b_owner, b_recipe)
    if quality ~= b_quality then return quality < b_quality end
    local scanned_at = observed.scanned_at
    if scanned_at ~= b_observed.scanned_at then return scanned_at > b_observed.scanned_at end
    if owner ~= b_owner then return bytes_less(owner, b_owner) end
    return recipe_before(recipe, b_recipe)
end

local function recipe_group_key(profession, recipe)
    if recipe.item_id then return profession .. ":item:" .. tostring(recipe.item_id) end
    if recipe.recipe_id then return profession .. ":recipe:" .. tostring(recipe.recipe_id) end
    return profession .. ":name:" .. fold(recipe.recipe_name or "")
end

local function recipes_differ(a, b)
    if a == b then return false end
    return a.recipe_name ~= b.recipe_name
        or a.item_name ~= b.item_name
        or a.category ~= b.category
        or a.item_id ~= b.item_id
        or a.recipe_id ~= b.recipe_id
end

local function compare_copies(a, b)
    if a.entry.book_at ~= b.entry.book_at then return a.entry.book_at > b.entry.book_at end
    if a.entry.owner ~= b.entry.owner then return bytes_less(a.entry.owner, b.entry.owner) end
    return recipe_before(a.recipe, b.recipe)
end

local function build_session_index(session, now)
    local valid_from, valid_until = -math.huge, math.huge
    local entries = {}
    local fallback_entries = {}
    local owners = {}
    local cache_count = 0
    local known = false

    local counts = {}
    local seen_crafters = {}
    local online_crafters = {}
    local total_recipes = 0
    for _, code in ipairs(Crafts.codes) do
        counts[code] = {crafters = 0, online = 0, recipes = 0, unique_recipes = 0}
    end

    local cat_all_by_key = {}
    local cat_by_prof = {}
    local cat_fold_cache = {}
    local recipe_fold_cache = {}
    local by_key = {}
    local groups = {}
    local g_first_rec, g_best_rec, g_best_obs, g_best_own = {}, {}, {}, {}
    local g_cat_rec, g_cat_obs, g_cat_own, g_last_own = {}, {}, {}, {}
    local g_rf = {}

    local function fold_cached(text)
        if not text or text == "" then return "" end
        local f = cat_fold_cache[text]
        if f == nil then
            f = fold(text)
            cat_fold_cache[text] = f
        end
        return f
    end

    local function get_recipe_fold(recipe)
        local rf = recipe_fold_cache[recipe]
        if not rf then
            local name_f = fold(recipe.recipe_name or "")
            local item_f = recipe.item_name and fold(recipe.item_name) or ""
            if item_f == name_f then item_f = "" end
            local cat_f = recipe.category and fold_cached(recipe.category) or ""
            rf = {
                name = name_f,
                item = item_f,
                cat = cat_f,
            }
            recipe_fold_cache[recipe] = rf
        end
        return rf
    end

    local function visit_owner(owner, rows)
        if owner ~= session.key then cache_count = cache_count + 1 end
        local is_on = Crafts.is_online(session, owner)
        owners[#owners + 1] = {owner = owner, online = is_on, rows = rows}
        for code, row in pairs(rows or {}) do
            local rank = row.rank
            local book = row.book
            if rank then
                valid_from, valid_until = track_time_bounds(rank.scanned_at, now, valid_from, valid_until)
                if not Crafts.valid_time(rank.scanned_at, now) then rank = nil end
            end
            if book then
                valid_from, valid_until = track_time_bounds(book.scanned_at, now, valid_from, valid_until)
                if not Crafts.valid_time(book.scanned_at, now) then book = nil end
            end
            if rank or book then
                known = true
                local is_known_prof = Crafts.labels[code] ~= nil
                local observation = rank or book
                local name = Crafts.character_name(observation.character)
                local char_fold = fold(name)
                local newest = (not rank or book and book.scanned_at > rank.scanned_at) and book or rank
                local skill = rank and rank.skill or 0
                local book_crafter = book and {
                    owner = owner, character = name, main = nil,
                    profession = code, rank = rank, book = book,
                    observed = book, online = is_on, skill = skill,
                } or nil
                local entry = {
                    owner = owner,
                    character = name,
                    char_fold = char_fold,
                    profession = code,
                    label_fold = is_known_prof and fold_cached(Crafts.labels[code]) or "",
                    rank = rank,
                    book = book,
                    newest = newest,
                    online = is_on,
                    skill = skill,
                    book_at = book and book.scanned_at or 0,
                    crafter = book_crafter,
                    title_match = 4,
                    gids = {},
                }
                entries[#entries + 1] = entry

                if not book or not book.recipes or #book.recipes == 0 then
                    fallback_entries[#fallback_entries + 1] = entry
                end

                if is_known_prof then
                    local c_entry = counts[code]
                    c_entry.crafters = c_entry.crafters + 1
                    if is_on then c_entry.online = c_entry.online + 1 end
                    seen_crafters[owner] = true
                    if is_on then online_crafters[owner] = true end
                end

                if book and book.recipes then
                    local recipes = book.recipes
                    if is_known_prof then
                        counts[code].recipes = counts[code].recipes + #recipes
                    end
                    local prof_cats = is_known_prof and cat_by_prof[code]
                    if is_known_prof and not prof_cats then
                        prof_cats = {}
                        cat_by_prof[code] = prof_cats
                    end
                    for i = 1, #recipes do
                        local recipe = recipes[i]
                        if is_known_prof and recipe.category and recipe.category ~= "" then
                            local ckey = fold_cached(recipe.category)
                            local ce = cat_all_by_key[ckey]
                            if not ce then
                                ce = {name = recipe.category, count = 0}
                                cat_all_by_key[ckey] = ce
                            end
                            ce.count = ce.count + 1
                            local pce = prof_cats[ckey]
                            if not pce then
                                pce = {name = recipe.category, count = 0}
                                prof_cats[ckey] = pce
                            end
                            pce.count = pce.count + 1
                        end

                        local key = recipe_group_key(code, recipe)
                        local g = by_key[key]
                        if not g then
                            local rf = get_recipe_fold(recipe)
                            local gn = #groups + 1
                            g = {
                                kind = "recipe",
                                key = key,
                                profession = code,
                                recipe = recipe,
                                r_item_id = recipe.item_id,
                                r_recipe_id = recipe.recipe_id,
                                entries = {entry},
                                crafters = {book_crafter},
                                online_count = is_on and 1 or 0,
                                best_skill = skill,
                                crafters_sorted = true,
                                _b = gn,
                            }
                            by_key[key] = g
                            groups[gn] = g
                            g_first_rec[gn], g_best_rec[gn], g_best_obs[gn], g_best_own[gn] = recipe, recipe, book, owner
                            if recipe.category then g_cat_rec[gn], g_cat_obs[gn], g_cat_own[gn] = recipe, book, owner end
                            g_last_own[gn] = owner
                            g_rf[gn] = rf
                            if is_known_prof then
                                counts[code].unique_recipes = counts[code].unique_recipes + 1
                                total_recipes = total_recipes + 1
                            end
                        else
                            local gn = g._b
                            if not g.multi_recipe and recipes_differ(recipe, g_first_rec[gn]) then
                                g.multi_recipe = true
                                g.copies = {}
                                local fr = g_first_rec[gn]
                                local frf = g_rf[gn]
                                for j = 1, #g.entries do
                                    g.copies[j] = {
                                        recipe = fr, entry = g.entries[j],
                                        name_fold = frf.name, item_fold = frf.item, cat_fold = frf.cat,
                                    }
                                end
                            end
                            if g.multi_recipe then
                                local crf = get_recipe_fold(recipe)
                                g.copies[#g.copies + 1] = {
                                    recipe = recipe, entry = entry,
                                    name_fold = crf.name, item_fold = crf.item, cat_fold = crf.cat,
                                }
                            end
                            if beats_raw(1, book, owner, recipe, 1, g_best_obs[gn], g_best_own[gn], g_best_rec[gn]) then
                                g_best_rec[gn], g_best_obs[gn], g_best_own[gn] = recipe, book, owner
                            end
                            if recipe.category and (not g_cat_own[gn]
                                or beats_raw(1, book, owner, recipe, 1, g_cat_obs[gn], g_cat_own[gn], g_cat_rec[gn]))
                            then
                                g_cat_rec[gn], g_cat_obs[gn], g_cat_own[gn] = recipe, book, owner
                            end
                            if g_last_own[gn] ~= owner then
                                g_last_own[gn] = owner
                                if skill > g.best_skill then g.best_skill = skill end
                                if is_on then g.online_count = g.online_count + 1 end
                                g.entries[#g.entries + 1] = entry
                                g.crafters[#g.crafters + 1] = book_crafter
                                g.crafters_sorted = false
                            end
                        end
                    end
                end
            end
        end
    end

    each_owner(session, visit_owner)

    local function sort_cats(map)
        local list = {}
        for _, entry in pairs(map) do list[#list + 1] = entry end
        table.sort(list, function(a, b)
            local la, lb = fold_cached(a.name), fold_cached(b.name)
            if la ~= lb then return la < lb end
            return a.name < b.name
        end)
        return list
    end

    local categories_all = sort_cats(cat_all_by_key)
    local categories_by_prof = {}
    for code, map in pairs(cat_by_prof) do
        categories_by_prof[code] = sort_cats(map)
    end

    local total_crafters, total_online, active_profs = 0, 0, 0
    for _ in pairs(seen_crafters) do total_crafters = total_crafters + 1 end
    for _ in pairs(online_crafters) do total_online = total_online + 1 end
    local counts_no_recipes = {}
    for _, code in ipairs(Crafts.codes) do
        local c = counts[code]
        if c.crafters > 0 then active_profs = active_profs + 1 end
        counts_no_recipes[code] = {crafters = c.crafters, online = c.online, recipes = 0, unique_recipes = 0}
    end
    local overview = {
        counts = counts,
        total_recipes = total_recipes,
        total_crafters = total_crafters,
        online_crafters = total_online,
        active_professions = active_profs,
    }
    local overview_no_recipes = {
        counts = counts_no_recipes,
        total_recipes = 0,
        total_crafters = total_crafters,
        online_crafters = total_online,
        active_professions = active_profs,
    }

    local groups_by_prof = {}
    for i = 1, #groups do
        local g = groups[i]
        local gn = g._b
        if g.multi_recipe and #g.copies > 1 then
            table.sort(g.copies, compare_copies)
        end
        local best_rec = g_best_rec[gn]
        local cat_rec = g_cat_own[gn] and g_cat_rec[gn] or nil
        g.title = best_rec.recipe_name
        g.sort_title = fold(g.title)
        g.recipe = cat_rec or best_rec
        if g.multi_recipe then
            g.cat_recipe = cat_rec
            local copies = g.copies
            for j = 1, #copies do
                local c = copies[j]
                local cr = c.recipe
                if cr.recipe_name ~= g.title or cr ~= g.recipe then
                    c.ui_pub = {
                        kind = "recipe",
                        key = g.key,
                        profession = g.profession,
                        crafters = g.crafters,
                        online_count = g.online_count,
                        best_skill = g.best_skill,
                        quality = 1,
                        recipe = cr,
                        title = cr.recipe_name,
                    }
                end
                if cat_rec and cr.recipe_name ~= g.title then
                    c.ui_cat_pub = {
                        kind = "recipe",
                        key = g.key,
                        profession = g.profession,
                        crafters = g.crafters,
                        online_count = g.online_count,
                        best_skill = g.best_skill,
                        quality = 1,
                        recipe = cat_rec,
                        title = cr.recipe_name,
                    }
                end
            end
        end
    end

    table.sort(groups, function(a, b)
        if a.sort_title ~= b.sort_title then return a.sort_title < b.sort_title end
        return a.key < b.key
    end)

    local n_groups = #groups
    local n_single, n_multi = 0, 0
    local g_prof, g_multi, g_sort, g_key = {}, {}, {}, {}
    local s_name, s_item, s_cat, s_hay, s_i1, s_c1 = {}, {}, {}, {}, {}, {}
    local tm_gen, tm_val = {}, {}
    local one_all_q1, one_all_q2, one_all_q3, one_m_dyn = {}, {}, {}, {}
    local one_single_n, one_multi_n = {}, {}
    local bigram_post, bg_seen = {}, {}
    local ch_seen, ch_best, ch_list = {}, {}, {}
    local m_ch_cnt, m_ch_bq, m_ch_bc, m_ch_cq, m_ch_cr = {}, {}, {}, {}, {}
    local mc_seen, mc_best, mc_list = {}, {}, {}

    local function index_bigrams(str, gid)
        local slen = #str
        if slen < 2 then return end
        local prev = sbyte(str, 1)
        for p = 2, slen do
            local cur = sbyte(str, p)
            local bg = prev * 256 + cur
            prev = cur
            local post = bigram_post[bg]
            if post == nil then
                bigram_post[bg] = {gid}
                bg_seen[bg] = gid
            elseif post ~= false and bg_seen[bg] ~= gid then
                bg_seen[bg] = gid
                local pn = #post
                if pn >= 512 then
                    bigram_post[bg] = false
                else
                    post[pn + 1] = gid
                end
            end
        end
    end

    local function scan_one_chars_single(str, gid, cn)
        local slen = #str
        if slen == 0 then return cn end
        for p = 1, slen do
            local b = sbyte(str, p)
            if (b >= 97 and b <= 122) or (b >= 48 and b <= 57) then
                local qv = p == 1 and (slen == 1 and 1 or 2) or 3
                if ch_seen[b] ~= gid then
                    ch_seen[b] = gid
                    ch_best[b] = qv
                    cn = cn + 1
                    ch_list[cn] = b
                elseif qv < ch_best[b] then
                    ch_best[b] = qv
                end
            end
        end
        return cn
    end

    local function scan_one_chars_copy(str, tag, cn)
        local slen = #str
        if slen == 0 then return cn end
        for p = 1, slen do
            local b = sbyte(str, p)
            if (b >= 97 and b <= 122) or (b >= 48 and b <= 57) then
                local qv = p == 1 and (slen == 1 and 1 or 2) or 3
                if mc_seen[b] ~= tag then
                    mc_seen[b] = tag
                    mc_best[b] = qv
                    cn = cn + 1
                    mc_list[cn] = b
                elseif qv < mc_best[b] then
                    mc_best[b] = qv
                end
            end
        end
        return cn
    end

    local copy_tag = 0

    for gid = 1, n_groups do
        local g = groups[gid]
        g.gid = gid
        local prof = g.profession
        local pg = groups_by_prof[prof]
        if not pg then
            pg = {}
            groups_by_prof[prof] = pg
        end
        pg[#pg + 1] = g

        g_prof[gid] = prof
        g_multi[gid] = g.multi_recipe
        g_sort[gid] = g.sort_title
        g_key[gid] = g.key
        tm_gen[gid] = 0
        tm_val[gid] = 4

        local gents = g.entries
        for j = 1, #gents do
            local eg = gents[j].gids
            eg[#eg + 1] = gid
        end

        if g.multi_recipe then
            g._b = nil
            n_multi = n_multi + 1
            local cn = 0
            local copies = g.copies
            local n_copies = #copies
            for j = 1, n_copies do
                local c = copies[j]
                local cnf, citf, ccf = c.name_fold, c.item_fold, c.cat_fold
                c.hay = (citf == "" and ccf == "") and cnf or (cnf .. "\0" .. citf .. "\0" .. ccf)
                c.i1 = sbyte(citf, 1) or 0
                c.c1 = sbyte(ccf, 1) or 0
                copy_tag = copy_tag + 1
                local mcn = 0
                mcn = scan_one_chars_copy(cnf, copy_tag, mcn)
                mcn = scan_one_chars_copy(citf, copy_tag, mcn)
                mcn = scan_one_chars_copy(ccf, copy_tag, mcn)
                local crecipe = c.recipe
                local has_cat = crecipe.category ~= nil
                for k = 1, mcn do
                    local b = mc_list[k]
                    local qv = mc_best[b]
                    if ch_seen[b] ~= gid then
                        ch_seen[b] = gid
                        cn = cn + 1
                        ch_list[cn] = b
                        m_ch_cnt[b] = 1
                        m_ch_bq[b] = qv
                        m_ch_bc[b] = c
                        if has_cat then m_ch_cq[b] = qv; m_ch_cr[b] = crecipe else m_ch_cq[b] = 4; m_ch_cr[b] = nil end
                    else
                        m_ch_cnt[b] = m_ch_cnt[b] + 1
                        if qv < m_ch_bq[b] then m_ch_bq[b] = qv; m_ch_bc[b] = c end
                        if has_cat and qv < m_ch_cq[b] then m_ch_cq[b] = qv; m_ch_cr[b] = crecipe end
                    end
                end
                index_bigrams(cnf, gid)
                index_bigrams(citf, gid)
                index_bigrams(ccf, gid)
            end
            for k = 1, cn do
                local b = ch_list[k]
                one_multi_n[b] = (one_multi_n[b] or 0) + 1

                local bc = m_ch_bc[b]
                local final_rec = m_ch_cr[b] or bc.recipe
                if m_ch_cnt[b] == n_copies and bc.name_fold == g.sort_title
                    and bc.recipe.recipe_name == g.title and final_rec == g.recipe
                then
                    local bq = m_ch_bq[b]
                    local abuckets = bq == 1 and one_all_q1 or (bq == 2 and one_all_q2 or one_all_q3)
                    local alist = abuckets[b]
                    if not alist then alist = {}; abuckets[b] = alist end
                    alist[#alist + 1] = gid
                else
                    local dlist = one_m_dyn[b]
                    if not dlist then dlist = {}; one_m_dyn[b] = dlist end
                    dlist[#dlist + 1] = gid
                end
            end
        else
            n_single = n_single + 1
            local rf = g_rf[g._b]
            local nf, itf, cf = rf.name, rf.item, rf.cat
            g._b = nil
            s_name[gid] = nf
            s_item[gid] = itf
            s_cat[gid] = cf
            s_hay[gid] = (itf == "" and cf == "") and nf or (nf .. "\0" .. itf .. "\0" .. cf)
            s_i1[gid] = sbyte(itf, 1) or 0
            s_c1[gid] = sbyte(cf, 1) or 0

            local cn = 0
            cn = scan_one_chars_single(nf, gid, cn)
            cn = scan_one_chars_single(itf, gid, cn)
            cn = scan_one_chars_single(cf, gid, cn)
            for k = 1, cn do
                local b = ch_list[k]
                local qv = ch_best[b]
                local abuckets = qv == 1 and one_all_q1 or (qv == 2 and one_all_q2 or one_all_q3)
                local alist = abuckets[b]
                if not alist then alist = {}; abuckets[b] = alist end
                alist[#alist + 1] = gid
                one_single_n[b] = (one_single_n[b] or 0) + 1
            end
            index_bigrams(nf, gid)
            index_bigrams(itf, gid)
            index_bigrams(cf, gid)
        end
    end

    local idx = {
        session_rev = session._rev or 0,
        cache_ref = session.cache,
        scans_ref = session.own and session.own.scans,
        own_rows = session.own and session.own.scans and session.own.scans[session.key] or nil,
        roster_ref = session.roster,
        key = session.key,
        cache_rev = session.cache and table_rev[session.cache] or 0,
        scans_rev = session.own and session.own.scans and table_rev[session.own.scans] or 0,
        valid_from = valid_from,
        valid_until = valid_until,
        owners = owners,
        cache_count = cache_count,
        known = known,
        entries = entries,
        fallback_entries = fallback_entries,
        groups = groups,
        groups_by_prof = groups_by_prof,
        by_key = by_key,
        g_ui_pub = {},
        g_prof = g_prof,
        g_multi = g_multi,
        g_sort = g_sort,
        g_key = g_key,
        s_name = s_name,
        s_item = s_item,
        s_cat = s_cat,
        s_hay = s_hay,
        s_i1 = s_i1,
        s_c1 = s_c1,
        tm_gen = tm_gen,
        tm_val = tm_val,
        tm_seq = 0,
        one_all_q1 = one_all_q1,
        one_all_q2 = one_all_q2,
        one_all_q3 = one_all_q3,
        one_m_dyn = one_m_dyn,
        one_single_n = one_single_n,
        one_multi_n = one_multi_n,
        n_single = n_single,
        n_multi = n_multi,
        bigram_post = bigram_post,
        categories_all = categories_all,
        categories_by_prof = categories_by_prof,
        overview = overview,
        overview_no_recipes = overview_no_recipes,
    }
    session._index = idx
    return idx
end

local function index_valid(session, idx, now)
    if not idx or idx.session_rev ~= (session._rev or 0)
        or idx.cache_ref ~= session.cache
        or idx.scans_ref ~= (session.own and session.own.scans)
        or idx.roster_ref ~= session.roster
        or idx.key ~= session.key
        or idx.cache_rev ~= (session.cache and table_rev[session.cache] or 0)
        or idx.scans_rev ~= (session.own and session.own.scans and table_rev[session.own.scans] or 0)
        or now < idx.valid_from or now > idx.valid_until
    then return false end
    local own_rows = session.own and session.own.scans and session.own.scans[session.key] or nil
    if own_rows ~= idx.own_rows then return false end
    local owners = idx.owners
    for i = 1, #owners do
        local o = owners[i]
        if Crafts.is_online(session, o.owner) ~= o.online then return false end
        if o.owner ~= session.key and (not session.cache or session.cache[o.owner] ~= o.rows) then return false end
    end
    local count = 0
    if session.cache then
        for owner in pairs(session.cache) do
            if owner ~= session.key then count = count + 1 end
        end
    end
    return count == idx.cache_count
end

local function get_index(session, now)
    local idx = session._index
    if index_valid(session, idx, now) then return idx end
    return build_session_index(session, now)
end

local function make_pub(g, crafters, online_count, best_skill, quality, recipe, title)
    return {
        kind = "recipe",
        key = g.key,
        profession = g.profession,
        crafters = crafters,
        online_count = online_count,
        best_skill = best_skill,
        quality = quality,
        recipe = recipe,
        title = title,
    }
end

local function get_group_pub(g, quality)
    if quality == 1 then
        local p = g.pub
        if not p then
            p = make_pub(g, g.crafters, g.online_count, g.best_skill, 1, g.recipe, g.title)
            g.pub = p
        end
        return p
    elseif quality == 2 then
        local p = g.pub2
        if not p then
            p = make_pub(g, g.crafters, g.online_count, g.best_skill, 2, g.recipe, g.title)
            g.pub2 = p
        end
        return p
    else
        local p = g.pub3
        if not p then
            p = make_pub(g, g.crafters, g.online_count, g.best_skill, 3, g.recipe, g.title)
            g.pub3 = p
        end
        return p
    end
end

local function get_copy_pub(g, c, quality, use_cat)
    if use_cat then
        local cp = c.cat_pubs
        if not cp then cp = {}; c.cat_pubs = cp end
        local p = cp[quality]
        if not p then
            p = make_pub(g, g.crafters, g.online_count, g.best_skill, quality, g.cat_recipe, c.recipe.recipe_name)
            cp[quality] = p
        end
        return p
    else
        local cp = c.pubs
        if not cp then cp = {}; c.pubs = cp end
        local p = cp[quality]
        if not p then
            p = make_pub(g, g.crafters, g.online_count, g.best_skill, quality, c.recipe, c.recipe.recipe_name)
            cp[quality] = p
        end
        return p
    end
end

local function get_ui_pub(g, idx)
    local p = g.ui_pub
    if not p then
        p = make_pub(g, g.crafters, g.online_count, g.best_skill, 1, g.recipe, g.title)
        g.ui_pub = p
        if idx then idx.g_ui_pub[g.gid] = p end
    end
    return p
end

local function rebuild_group_pubs(g, idx)
    g.pub, g.pub2, g.pub3, g.ui_pub = nil, nil, nil, nil
    if idx then idx.g_ui_pub[g.gid] = nil end
    if g.multi_recipe then
        local copies = g.copies
        for j = 1, #copies do
            local c = copies[j]
            c.pubs, c.cat_pubs, c.ui_pub, c.ui_cat_pub = nil, nil, nil, nil
        end
    end
end

local function ensure_group_crafters_sorted(g, copy_on_sort, idx)
    if g.crafters_sorted then return end
    local ents = g.entries
    if #ents > 1 then
        table.sort(ents, compare_index_entries)
        if copy_on_sort then
            local sorted = {}
            for i = 1, #ents do sorted[i] = ents[i].crafter end
            g.unsorted_crafters = g.crafters
            g.crafters = sorted
            rebuild_group_pubs(g, idx)
        else
            local crafters = g.crafters
            for i = 1, #ents do crafters[i] = ents[i].crafter end
        end
    end
    g.crafters_sorted = true
end

-- Returns a sorted crafters list for one selected group without mutating a shared cached recipe table.
function Crafts.sort_group_crafters(session, group)
    local crafters = group and group.crafters
    if type(crafters) ~= "table" or #crafters <= 1 then return crafters or EMPTY_LIST end
    local idx = session and session._index
    local g = idx and idx.by_key[group.key]
    if g and (g.crafters == crafters or g.unsorted_crafters == crafters) then
        ensure_group_crafters_sorted(g, idx.crafters_exposed == true, idx)
        return g.crafters
    end
    local already = true
    for i = 2, #crafters do
        if compare_crafter_entries(crafters[i], crafters[i - 1]) then
            already = false
            break
        end
    end
    if already then return crafters end
    local sorted = {}
    for i = 1, #crafters do sorted[i] = crafters[i] end
    table.sort(sorted, compare_crafter_entries)
    return sorted
end

function Crafts.categories(session, profession, now)
    if not session then return {} end
    local idx = get_index(session, now)
    if not profession then return idx.categories_all end
    return idx.categories_by_prof[profession] or EMPTY_LIST
end

function Crafts.is_online(session, owner)
    if not session or not owner then return false end
    if owner == session.key then return true end
    local member = session.roster and session.roster.members and session.roster.members[owner]
    return type(member) == "table" and member.online == true
end

function Crafts.overview(session, now, skip_recipes)
    if not session then
        local counts = {}
        for _, code in ipairs(Crafts.codes) do
            counts[code] = {crafters = 0, online = 0, recipes = 0, unique_recipes = 0}
        end
        return {counts = counts, total_recipes = 0, total_crafters = 0, online_crafters = 0, active_professions = 0}
    end
    local idx = get_index(session, now)
    return skip_recipes and idx.overview_no_recipes or idx.overview
end

local function resolve_group_crafters(g, crafter_override)
    local gents = g.entries
    local changed = false
    for j = 1, #gents do
        if crafter_override[gents[j]] then changed = true; break end
    end
    if not changed then return g.crafters, false end
    local list = {}
    for j = 1, #gents do
        local e = gents[j]
        list[j] = crafter_override[e] or e.crafter
    end
    return list, true
end

local function resolve_single_pub(g, quality, lazy_crafters, exposed, crafter_override, ui_mode, idx)
    if not lazy_crafters and not g.crafters_sorted then
        ensure_group_crafters_sorted(g, exposed, idx)
    end
    if crafter_override then
        local crafters, copied = resolve_group_crafters(g, crafter_override)
        if copied then
            return make_pub(g, crafters, g.online_count, g.best_skill, quality, g.recipe, g.title)
        end
    end
    if ui_mode then return get_ui_pub(g, idx) end
    return get_group_pub(g, quality)
end

local function score_single_rq(s_name, s_item, s_cat, s_hay, s_i1, s_c1, gid, q, q1, qlen, q_has_nul)
    if q_has_nul then
        local nf = s_name[gid]
        local rq
        if nf == q then
            rq = 1
        else
            local s = sfind(nf, q, 1, true)
            rq = s == 1 and 2 or (s and 3 or 4)
        end
        if rq > 1 then
            local itf = s_item[gid]
            if itf ~= "" then
                if itf == q then rq = 1
                else
                    local s = sfind(itf, q, 1, true)
                    local iq = s == 1 and 2 or (s and 3 or 4)
                    if iq < rq then rq = iq end
                end
            end
        end
        if rq > 1 then
            local cf = s_cat[gid]
            if cf ~= "" then
                if cf == q then rq = 1
                else
                    local s = sfind(cf, q, 1, true)
                    local cq = s == 1 and 2 or (s and 3 or 4)
                    if cq < rq then rq = cq end
                end
            end
        end
        return rq
    end
    local pos = sfind(s_hay[gid], q, 1, true)
    if not pos then return 4 end
    if pos == 1 then
        if #s_name[gid] == qlen then return 1 end
        if (s_i1[gid] == q1 and s_item[gid] == q) or (s_c1[gid] == q1 and s_cat[gid] == q) then
            return 1
        end
        return 2
    end
    local rq = 3
    if s_i1[gid] == q1 then
        local itf = s_item[gid]
        if itf == q then return 1 end
        if sfind(itf, q, 1, true) == 1 then rq = 2 end
    end
    if s_c1[gid] == q1 then
        local cf = s_cat[gid]
        if cf == q then return 1 end
        if rq > 2 and sfind(cf, q, 1, true) == 1 then rq = 2 end
    end
    return rq
end

local function build_title_match_pub(g, online_only, lazy_crafters, exposed, crafter_override, ui_mode, idx)
    local gents = g.entries
    local n_ents = #gents
    if not online_only then
        local all_match = true
        local quality = 4
        local any_matched = false
        for j = 1, n_ents do
            local tm = gents[j].title_match
            if tm < 4 then
                any_matched = true
                if tm < quality then quality = tm end
            else
                all_match = false
            end
        end
        if not any_matched then return false, nil, 4 end
        if all_match then
            return true, resolve_single_pub(g, quality, lazy_crafters, exposed, crafter_override, ui_mode, idx), quality
        end
    end
    local matched_crafters
    local oc, bs, quality = 0, 0, 4
    local any_matched = false
    for j = 1, n_ents do
        local e = gents[j]
        if e.title_match < 4 then
            any_matched = true
            if not online_only or e.online then
                if not matched_crafters then
                    if not lazy_crafters and not g.crafters_sorted then
                        ensure_group_crafters_sorted(g, exposed, idx)
                        gents = g.entries
                        matched_crafters, oc, bs, quality = {}, 0, 0, 4
                        for k = 1, #gents do
                            local ek = gents[k]
                            if ek.title_match < 4 and (not online_only or ek.online) then
                                matched_crafters[#matched_crafters + 1] = (crafter_override and crafter_override[ek]) or ek.crafter
                                if ek.skill > bs then bs = ek.skill end
                                if ek.online then oc = oc + 1 end
                                if ek.title_match < quality then quality = ek.title_match end
                            end
                        end
                        break
                    end
                    matched_crafters = {}
                end
                matched_crafters[#matched_crafters + 1] = (crafter_override and crafter_override[e]) or e.crafter
                if e.skill > bs then bs = e.skill end
                if e.online then oc = oc + 1 end
                if e.title_match < quality then quality = e.title_match end
            end
        end
    end
    if not matched_crafters then return any_matched, nil, 4 end
    return any_matched, make_pub(g, matched_crafters, oc, bs, quality, g.recipe, g.title), quality
end

local function eval_multi_group(g, q, q1, qlen, q_has_nul, has_query, cat_filter, online_only, id_type, id, lazy_crafters, exposed, crafter_override, ui_mode, idx)
    -- g.copies is pre-sorted in exact beats_raw priority order with pre-folded strings.
    local best_q, best_copy, cat_q, cat_rec = 4, nil, 4, nil
    local copies = g.copies
    local n_copies = #copies
    local matched_count = 0
    local matched_any = false
    for j = 1, n_copies do
        local c = copies[j]
        local rec, e = c.recipe, c.entry
        if not cat_filter or c.cat_fold == cat_filter then
            local quality = 1
            if has_query then
                if q_has_nul then
                    local nf = c.name_fold
                    if nf == q then
                        quality = 1
                    else
                        local s = sfind(nf, q, 1, true)
                        quality = s == 1 and 2 or (s and 3 or 4)
                    end
                    if quality > 1 then
                        local itf = c.item_fold
                        if itf ~= "" then
                            if itf == q then quality = 1
                            else
                                local s = sfind(itf, q, 1, true)
                                local iq = s == 1 and 2 or (s and 3 or 4)
                                if iq < quality then quality = iq end
                            end
                        end
                    end
                    if quality > 1 then
                        local cf = c.cat_fold
                        if cf ~= "" then
                            if cf == q then quality = 1
                            else
                                local s = sfind(cf, q, 1, true)
                                local cq = s == 1 and 2 or (s and 3 or 4)
                                if cq < quality then quality = cq end
                            end
                        end
                    end
                else
                    local pos = sfind(c.hay, q, 1, true)
                    if not pos then
                        quality = 4
                    elseif pos == 1 then
                        if #c.name_fold == qlen then
                            quality = 1
                        elseif (c.i1 == q1 and c.item_fold == q) or (c.c1 == q1 and c.cat_fold == q) then
                            quality = 1
                        else
                            quality = 2
                        end
                    else
                        quality = 3
                        if c.i1 == q1 then
                            local itf = c.item_fold
                            if itf == q then quality = 1
                            elseif sfind(itf, q, 1, true) == 1 then quality = 2 end
                        end
                        if quality > 1 and c.c1 == q1 then
                            local cf = c.cat_fold
                            if cf == q then quality = 1
                            elseif quality > 2 and sfind(cf, q, 1, true) == 1 then quality = 2 end
                        end
                    end
                end
                if id and ((id_type == "item" and rec.item_id == id) or (id_type == "recipe" and rec.recipe_id == id)) then
                    quality = 1
                end
                if e.title_match < quality then quality = e.title_match end
            end
            if quality < 4 then
                matched_any = true
                if not online_only or e.online then
                    matched_count = matched_count + 1
                    if quality < best_q then
                        best_q, best_copy = quality, c
                    end
                    if rec.category and quality < cat_q then
                        cat_q, cat_rec = quality, rec
                    end
                end
            end
        end
    end
    if not best_copy then return matched_any, nil, 4, false, nil end
    local best_rec = best_copy.recipe
    local final_rec = cat_rec or best_rec
    local st = best_copy.name_fold
    local misplaced = st ~= g.sort_title
    local pub
    if matched_count == n_copies and not online_only then
        if not lazy_crafters and not g.crafters_sorted then
            ensure_group_crafters_sorted(g, exposed, idx)
        end
        local crafters, copied = g.crafters, false
        if crafter_override then
            crafters, copied = resolve_group_crafters(g, crafter_override)
        end
        if not copied and best_rec.recipe_name == g.title and final_rec == g.recipe then
            pub = ui_mode and get_ui_pub(g, idx) or get_group_pub(g, best_q)
        elseif not copied and final_rec == best_rec then
            if ui_mode then
                local up = best_copy.ui_pub
                if not up then
                    up = make_pub(g, g.crafters, g.online_count, g.best_skill, 1, best_rec, best_rec.recipe_name)
                    best_copy.ui_pub = up
                end
                pub = up
            else
                pub = get_copy_pub(g, best_copy, best_q, false)
            end
        elseif not copied and g.cat_recipe and final_rec == g.cat_recipe then
            if ui_mode then
                local up = best_copy.ui_cat_pub
                if not up then
                    up = make_pub(g, g.crafters, g.online_count, g.best_skill, 1, g.cat_recipe, best_rec.recipe_name)
                    best_copy.ui_cat_pub = up
                end
                pub = up
            else
                pub = get_copy_pub(g, best_copy, best_q, true)
            end
        else
            pub = make_pub(g, crafters, g.online_count, g.best_skill, best_q, final_rec, best_rec.recipe_name)
        end
    else
        local matched_crafters, seen_owner = {}, {}
        local oc, bs = 0, 0
        for j = 1, n_copies do
            local c = copies[j]
            local rec, e = c.recipe, c.entry
            if not seen_owner[e.owner] and (not online_only or e.online)
                and (not cat_filter or c.cat_fold == cat_filter)
            then
                local quality = 1
                if has_query then
                    quality = match_folded(c.name_fold, q)
                    if quality > 1 and c.item_fold ~= "" then
                        local iq = match_folded(c.item_fold, q)
                        if iq < quality then quality = iq end
                    end
                    if quality > 1 and c.cat_fold ~= "" then
                        local cq = match_folded(c.cat_fold, q)
                        if cq < quality then quality = cq end
                    end
                    if id and ((id_type == "item" and rec.item_id == id) or (id_type == "recipe" and rec.recipe_id == id)) then
                        quality = 1
                    end
                    if e.title_match < quality then quality = e.title_match end
                end
                if quality < 4 then
                    seen_owner[e.owner] = true
                    matched_crafters[#matched_crafters + 1] = (crafter_override and crafter_override[e]) or e.crafter
                    if e.skill > bs then bs = e.skill end
                    if e.online then oc = oc + 1 end
                end
            end
        end
        if not lazy_crafters and #matched_crafters > 1 then
            table.sort(matched_crafters, compare_crafter_entries)
        end
        pub = make_pub(g, matched_crafters, oc, bs, best_q, final_rec, best_rec.recipe_name)
    end
    return matched_any, pub, best_q, misplaced, st
end

local function merge_one_char_bucket(out, pos, base, pbase1, pbase2, eg, ev, mg, mv, m_list, sort_titles, qv, idx, gen, profession, lazy_crafters, exposed, crafter_override, ui_mode)
    local groups = idx.groups
    local g_ui_pub = idx.g_ui_pub
    local g_prof, g_multi = idx.g_prof, idx.g_multi
    local g_sort, g_key = idx.g_sort, idx.g_key
    local tm_gen, tm_val = idx.tm_gen, idx.tm_val
    local fast_base = ui_mode and not crafter_override and lazy_crafters and not profession

    local m_n = m_list and #m_list or 0
    if m_n > 1 then
        table.sort(m_list, function(a, b)
            local ta, tb = sort_titles[a], sort_titles[b]
            if ta ~= tb then return ta < tb end
            return a.key < b.key
        end)
    end

    local bn = base and #base or 0
    local p1n = pbase1 and #pbase1 or 0
    local p2n = pbase2 and #pbase2 or 0
    local en = eg and #eg or 0
    local mn_nm = mg and #mg or 0

    local bi, p1i, p2i, ei, m2i, mi = 1, 1, 1, 1, 1, 1
    local b_gid, p1_gid, p2_gid

    while bi <= bn do
        local gid = base[bi]
        if not (tm_gen[gid] == gen and (tm_val[gid] < qv or g_multi[gid])) and (not profession or g_prof[gid] == profession) then
            b_gid = gid; break
        end
        bi = bi + 1
    end
    while p1i <= p1n do
        local gid = pbase1[p1i]
        if not g_multi[gid] and tm_gen[gid] == gen and tm_val[gid] == qv and (not profession or g_prof[gid] == profession) then
            p1_gid = gid; break
        end
        p1i = p1i + 1
    end
    while p2i <= p2n do
        local gid = pbase2[p2i]
        if not g_multi[gid] and tm_gen[gid] == gen and tm_val[gid] == qv and (not profession or g_prof[gid] == profession) then
            p2_gid = gid; break
        end
        p2i = p2i + 1
    end

    local e_gid = ei <= en and eg[ei] or nil
    local m2_gid = m2i <= mn_nm and mg[m2i] or nil
    local m_item = mi <= m_n and m_list[mi] or nil
    local m_t = m_item and sort_titles[m_item] or nil
    local m_k = m_item and m_item.key or nil

    -- Tight 2-way merge when only base + misplaced remain (the common q3 hot path).
    if fast_base and not p1_gid and not p2_gid and not e_gid and not m2_gid then
        while b_gid and m_item do
            local gt = g_sort[b_gid]
            if m_t < gt or (m_t == gt and m_k < g_key[b_gid]) then
                pos = pos + 1
                out[pos] = m_item
                mi = mi + 1
                if mi <= m_n then
                    m_item = m_list[mi]
                    m_t, m_k = sort_titles[m_item], m_item.key
                else
                    m_item = nil
                end
            else
                pos = pos + 1
                out[pos] = g_ui_pub[b_gid] or get_ui_pub(groups[b_gid], idx)
                bi = bi + 1
                b_gid = nil
                while bi <= bn do
                    local gid = base[bi]
                    if tm_gen[gid] ~= gen or (tm_val[gid] >= qv and not g_multi[gid]) then b_gid = gid; break end
                    bi = bi + 1
                end
            end
        end
        if b_gid then
            pos = pos + 1
            out[pos] = g_ui_pub[b_gid] or get_ui_pub(groups[b_gid], idx)
            for j = bi + 1, bn do
                local gid = base[j]
                if tm_gen[gid] ~= gen or (tm_val[gid] >= qv and not g_multi[gid]) then
                    pos = pos + 1
                    out[pos] = g_ui_pub[gid] or get_ui_pub(groups[gid], idx)
                end
            end
        end
        while m_item do
            pos = pos + 1
            out[pos] = m_item
            mi = mi + 1
            m_item = mi <= m_n and m_list[mi] or nil
        end
        return pos
    end

    while b_gid or p1_gid or p2_gid or e_gid or m2_gid or m_item do
        -- Fast tight tail loop when only base stream remains.
        if b_gid and not p1_gid and not p2_gid and not e_gid and not m2_gid and not m_item then
            if fast_base then
                pos = pos + 1
                out[pos] = g_ui_pub[b_gid] or get_ui_pub(groups[b_gid], idx)
                for j = bi + 1, bn do
                    local gid = base[j]
                    if tm_gen[gid] ~= gen or (tm_val[gid] >= qv and not g_multi[gid]) then
                        pos = pos + 1
                        out[pos] = g_ui_pub[gid] or get_ui_pub(groups[gid], idx)
                    end
                end
            else
                pos = pos + 1
                out[pos] = resolve_single_pub(groups[b_gid], qv, lazy_crafters, exposed, crafter_override, ui_mode, idx)
                for j = bi + 1, bn do
                    local gid = base[j]
                    if (tm_gen[gid] ~= gen or (tm_val[gid] >= qv and not g_multi[gid])) and (not profession or g_prof[gid] == profession) then
                        pos = pos + 1
                        out[pos] = resolve_single_pub(groups[gid], qv, lazy_crafters, exposed, crafter_override, ui_mode, idx)
                    end
                end
            end
            break
        end

        local pick_gid = b_gid
        local pick_src = 1
        if p1_gid and (not pick_gid or p1_gid < pick_gid) then pick_gid, pick_src = p1_gid, 2 end
        if p2_gid and (not pick_gid or p2_gid < pick_gid) then pick_gid, pick_src = p2_gid, 3 end
        if e_gid and (not pick_gid or e_gid < pick_gid) then pick_gid, pick_src = e_gid, 4 end
        if m2_gid and (not pick_gid or m2_gid < pick_gid) then pick_gid, pick_src = m2_gid, 5 end

        if m_item and (not pick_gid or m_t < g_sort[pick_gid] or (m_t == g_sort[pick_gid] and m_k < g_key[pick_gid])) then
            pos = pos + 1
            out[pos] = m_item
            mi = mi + 1
            if mi <= m_n then
                m_item = m_list[mi]
                m_t, m_k = sort_titles[m_item], m_item.key
            else
                m_item = nil
            end
        elseif pick_src == 1 then
            pos = pos + 1
            out[pos] = fast_base and (g_ui_pub[b_gid] or get_ui_pub(groups[b_gid], idx))
                or resolve_single_pub(groups[b_gid], qv, lazy_crafters, exposed, crafter_override, ui_mode, idx)
            bi = bi + 1
            b_gid = nil
            if fast_base then
                while bi <= bn do
                    local gid = base[bi]
                    if tm_gen[gid] ~= gen or (tm_val[gid] >= qv and not g_multi[gid]) then b_gid = gid; break end
                    bi = bi + 1
                end
            else
                while bi <= bn do
                    local gid = base[bi]
                    if (tm_gen[gid] ~= gen or (tm_val[gid] >= qv and not g_multi[gid])) and (not profession or g_prof[gid] == profession) then
                        b_gid = gid; break
                    end
                    bi = bi + 1
                end
            end
        elseif pick_src == 2 then
            pos = pos + 1
            out[pos] = fast_base and (g_ui_pub[p1_gid] or get_ui_pub(groups[p1_gid], idx))
                or resolve_single_pub(groups[p1_gid], qv, lazy_crafters, exposed, crafter_override, ui_mode, idx)
            p1i = p1i + 1
            p1_gid = nil
            while p1i <= p1n do
                local gid = pbase1[p1i]
                if not g_multi[gid] and tm_gen[gid] == gen and tm_val[gid] == qv and (not profession or g_prof[gid] == profession) then
                    p1_gid = gid; break
                end
                p1i = p1i + 1
            end
        elseif pick_src == 3 then
            pos = pos + 1
            out[pos] = fast_base and (g_ui_pub[p2_gid] or get_ui_pub(groups[p2_gid], idx))
                or resolve_single_pub(groups[p2_gid], qv, lazy_crafters, exposed, crafter_override, ui_mode, idx)
            p2i = p2i + 1
            p2_gid = nil
            while p2i <= p2n do
                local gid = pbase2[p2i]
                if not g_multi[gid] and tm_gen[gid] == gen and tm_val[gid] == qv and (not profession or g_prof[gid] == profession) then
                    p2_gid = gid; break
                end
                p2i = p2i + 1
            end
        elseif pick_src == 4 then
            pos = pos + 1
            out[pos] = ev[ei]
            ei = ei + 1
            e_gid = ei <= en and eg[ei] or nil
        else
            pos = pos + 1
            out[pos] = mv[m2i]
            m2i = m2i + 1
            m2_gid = m2i <= mn_nm and mg[m2i] or nil
        end
    end

    return pos
end

local INTO_POOLS = setmetatable({}, {__mode = "k"})

local function finish_into(into, n, known)
    local pools = INTO_POOLS[into]
    if not pools then
        pools = {{}, {}}
        INTO_POOLS[into] = pools
    end
    local pool, rpool = pools[1], pools[2]
    for i = 1, n do
        local src = into[i]
        local sr = src.recipe
        local dr
        if sr then
            dr = rpool[i]
            if not dr then
                dr = {
                    recipe_name = sr.recipe_name,
                    item_name = sr.item_name,
                    item_id = sr.item_id,
                    recipe_id = sr.recipe_id,
                    category = sr.category,
                    reagents = sr.reagents,
                }
                rpool[i] = dr
            else
                dr.recipe_name = sr.recipe_name
                dr.item_name = sr.item_name
                dr.item_id = sr.item_id
                dr.recipe_id = sr.recipe_id
                dr.category = sr.category
                dr.reagents = sr.reagents
            end
        end
        local dst = pool[i]
        if not dst then
            dst = {
                kind = src.kind,
                key = src.key,
                profession = src.profession,
                crafters = src.crafters,
                online_count = src.online_count,
                best_skill = src.best_skill,
                quality = src.quality,
                recipe = dr,
                title = src.title,
            }
            pool[i] = dst
        else
            dst.kind = src.kind
            dst.key = src.key
            dst.profession = src.profession
            dst.crafters = src.crafters
            dst.online_count = src.online_count
            dst.best_skill = src.best_skill
            dst.quality = src.quality
            dst.recipe = dr
            dst.title = src.title
        end
        into[i] = dst
    end
    local prev = into._len or #into
    for i = n + 1, prev do into[i] = nil end
    into._len = n
    return {rows = into, n = n}, known
end

function Crafts.grouped_recipes(session, query, profession, now, display_name, opts)
    if not session then return {}, false end
    opts = opts or {}
    local idx = get_index(session, now)
    local q = fold(query or "")
    local has_query = q ~= ""
    local cat_filter = opts.category and fold(opts.category) or nil
    if cat_filter == "" then cat_filter = nil end
    local online_only = opts.online_only == true
    local lazy_crafters = opts.lazy_crafters == true
    local sort_mode = opts.sort or "name"
    local into = opts.into
    local ui_mode = into ~= nil
    local id_type, id
    if has_query then
        id_type, id = q:match("^(%a+):(%d+)$")
        id = tonumber(id)
    end

    local need_resort = sort_mode ~= "name"
    local qlen = #q
    local q1 = has_query and sbyte(q, 1) or 0
    local is_one_char = has_query and qlen == 1 and ((q1 >= 97 and q1 <= 122) or (q1 >= 48 and q1 <= 57))
    local fast_one_char = is_one_char and not online_only and not need_resort and not cat_filter
    local one_all_covered = fast_one_char
        and (idx.one_single_n[q1] or 0) == idx.n_single
        and (idx.one_multi_n[q1] or 0) == idx.n_multi

    local tm_gen, tm_val = idx.tm_gen, idx.tm_val
    local gen = idx.tm_seq + 1
    idx.tm_seq = gen
    local tm_touched, tm_multi_gids
    local tm_n, tm_multi_n = 0, 0
    local min_tm = 4
    local g_multi = idx.g_multi

    -- Score the ~120 unique (owner, profession) entries once without mutating cached crafter tables.
    local mains = {}
    local crafter_override = nil
    local text_scores = {}
    local function score_text(text)
        if not text or text == "" then return 4 end
        local s = text_scores[text]
        if s == nil then
            s = match_folded(text, q)
            text_scores[text] = s
        end
        return s
    end
    local exposed = idx.crafters_exposed == true
    local any_title_match = false
    local ents = idx.entries
    for i = 1, #ents do
        local e = ents[i]
        if not profession or e.profession == profession then
            local name = e.character
            local main = mains[name]
            if main == nil then
                main = display_name and display_name(name) or false
                mains[name] = main
            end
            main = main or nil
            if e.crafter and e.crafter.main ~= main then
                if not exposed then
                    e.crafter.main = main
                else
                    local ec = e.crafter
                    crafter_override = crafter_override or {}
                    crafter_override[e] = {
                        owner = ec.owner, character = ec.character, main = main,
                        profession = ec.profession, rank = ec.rank, book = ec.book,
                        observed = ec.observed, online = ec.online, skill = ec.skill,
                    }
                end
            end
            if has_query then
                local tm = score_text(e.profession)
                if tm > 1 then
                    local lm = score_text(e.label_fold)
                    if lm < tm then tm = lm end
                end
                if tm > 1 then
                    local cm = score_text(e.char_fold)
                    if cm < tm then tm = cm end
                end
                if tm > 1 and main then
                    local mm = match_folded(fold(main), q)
                    if mm < tm then tm = mm end
                end
                e.title_match = tm
                if tm < 4 then
                    any_title_match = true
                    if tm < min_tm then min_tm = tm end
                    -- When every single and multi group already matches 1-char q1, tm == 3 cannot promote or add any group.
                    if not (one_all_covered and tm == 3) then
                        local egids = e.gids
                        local egn = #egids
                        if egn > 0 then
                            if one_all_covered then
                                for j = 1, egn do
                                    local gid = egids[j]
                                    if tm_gen[gid] ~= gen then
                                        tm_gen[gid] = gen
                                        tm_val[gid] = tm
                                        if g_multi[gid] then
                                            tm_multi_gids = tm_multi_gids or {}
                                            tm_multi_n = tm_multi_n + 1
                                            tm_multi_gids[tm_multi_n] = gid
                                        end
                                    elseif tm < tm_val[gid] then
                                        tm_val[gid] = tm
                                    end
                                end
                            else
                                tm_touched = tm_touched or {}
                                for j = 1, egn do
                                    local gid = egids[j]
                                    if tm_gen[gid] ~= gen then
                                        tm_gen[gid] = gen
                                        tm_val[gid] = tm
                                        tm_n = tm_n + 1
                                        tm_touched[tm_n] = gid
                                    elseif tm < tm_val[gid] then
                                        tm_val[gid] = tm
                                    end
                                end
                            end
                        end
                    end
                end
            else
                e.title_match = 1
            end
        end
    end

    idx.crafters_exposed = true
    local groups_all = idx.groups
    local g_prof = idx.g_prof
    local s_name, s_item, s_cat, s_hay = idx.s_name, idx.s_item, idx.s_cat, idx.s_hay
    local s_i1, s_c1 = idx.s_i1, idx.s_c1

    -- Empty-query browse fast path (all recipes or single profession, default sort, no category/online filter).
    if not has_query and not cat_filter and not online_only and not need_resort then
        local source = profession and (idx.groups_by_prof[profession] or EMPTY_LIST) or groups_all
        local sn = #source
        if sn > 0 then
            local out = ui_mode and into or {}
            if ui_mode and not crafter_override and lazy_crafters then
                local g_ui_pub = idx.g_ui_pub
                for i = 1, sn do
                    local g = source[i]
                    out[i] = g_ui_pub[g.gid] or get_ui_pub(g, idx)
                end
            else
                for i = 1, sn do
                    out[i] = resolve_single_pub(source[i], 1, lazy_crafters, exposed, crafter_override, ui_mode, idx)
                end
            end
            if ui_mode then return finish_into(into, sn, idx.known) end
            return out, idx.known
        end
    end

    local q_has_nul = has_query and sfind(q, "\0", 1, true) ~= nil
    local sort_titles = nil

    -- 1-char ASCII pre-bucket fast path (writes directly into out without intermediate bucket copies).
    if fast_one_char then
        local eg1, ev1, eg2, ev2, eg3, ev3
        local mg1, mv1, mg2, mv2, mg3, mv3
        local m1, m2, m3
        local any_recipe_matched = false

        if one_all_covered then
            if tm_multi_n > 1 then table.sort(tm_multi_gids) end
        else
            if tm_n > 1 then table.sort(tm_touched) end
            -- Only rq == 4 single groups need extra slots; promotions stream directly from one_q2/one_q3.
            for i = 1, tm_n do
                local gid = tm_touched[i]
                if not profession or g_prof[gid] == profession then
                    if g_multi[gid] then
                        tm_multi_gids = tm_multi_gids or {}
                        tm_multi_n = tm_multi_n + 1
                        tm_multi_gids[tm_multi_n] = gid
                    else
                        local rq = score_single_rq(s_name, s_item, s_cat, s_hay, s_i1, s_c1, gid, q, q1, 1, false)
                        if rq == 4 then
                            local any_m, pub, mq = build_title_match_pub(groups_all[gid], false, lazy_crafters, exposed, crafter_override, ui_mode, idx)
                            if any_m then any_recipe_matched = true end
                            if pub then
                                if mq == 1 then eg1 = eg1 or {}; ev1 = ev1 or {}; eg1[#eg1 + 1] = gid; ev1[#ev1 + 1] = pub
                                elseif mq == 2 then eg2 = eg2 or {}; ev2 = ev2 or {}; eg2[#eg2 + 1] = gid; ev2[#ev2 + 1] = pub
                                else eg3 = eg3 or {}; ev3 = ev3 or {}; eg3[#eg3 + 1] = gid; ev3[#ev3 + 1] = pub end
                            end
                        end
                    end
                end
            end
        end

        -- Evaluate ONLY dynamic multi-recipe groups (misplaced/partial or touched by title_match).
        local om = idx.one_m_dyn[q1]
        local omn = om and #om or 0
        local oi, ti = 1, 1
        while oi <= omn or ti <= tm_multi_n do
            local gid
            if oi <= omn and ti <= tm_multi_n then
                local a, b = om[oi], tm_multi_gids[ti]
                if a < b then gid = a; oi = oi + 1
                elseif b < a then gid = b; ti = ti + 1
                else gid = a; oi = oi + 1; ti = ti + 1 end
            elseif oi <= omn then
                gid = om[oi]; oi = oi + 1
            else
                gid = tm_multi_gids[ti]; ti = ti + 1
            end
            if not profession or g_prof[gid] == profession then
                local m_any, pub, best_q, misplaced, st = eval_multi_group(
                    groups_all[gid], q, q1, 1, false, true, nil, false, nil, nil, lazy_crafters, exposed, crafter_override, ui_mode, idx
                )
                if m_any then any_recipe_matched = true end
                if pub then
                    if misplaced then
                        sort_titles = sort_titles or {}
                        sort_titles[pub] = st
                        if best_q == 1 then m1 = m1 or {}; m1[#m1 + 1] = pub
                        elseif best_q == 2 then m2 = m2 or {}; m2[#m2 + 1] = pub
                        else m3 = m3 or {}; m3[#m3 + 1] = pub end
                    elseif best_q == 1 then mg1 = mg1 or {}; mv1 = mv1 or {}; mg1[#mg1 + 1] = gid; mv1[#mv1 + 1] = pub
                    elseif best_q == 2 then mg2 = mg2 or {}; mv2 = mv2 or {}; mg2[#mg2 + 1] = gid; mv2[#mv2 + 1] = pub
                    else mg3 = mg3 or {}; mv3 = mv3 or {}; mg3[#mg3 + 1] = gid; mv3[#mv3 + 1] = pub end
                end
            end
        end

        -- Merge buckets 1, 2, 3 directly into out; single promotions stream zero-alloc from one_all_q2/one_all_q3.
        local oq2, oq3 = idx.one_all_q2[q1], idx.one_all_q3[q1]
        local out = ui_mode and into or {}
        local pos = 0
        pos = merge_one_char_bucket(out, pos, idx.one_all_q1[q1], min_tm == 1 and oq2 or nil, min_tm == 1 and oq3 or nil, eg1, ev1, mg1, mv1, m1, sort_titles, 1, idx, gen, profession, lazy_crafters, exposed, crafter_override, ui_mode)
        pos = merge_one_char_bucket(out, pos, oq2, min_tm <= 2 and oq3 or nil, nil, eg2, ev2, mg2, mv2, m2, sort_titles, 2, idx, gen, profession, lazy_crafters, exposed, crafter_override, ui_mode)
        pos = merge_one_char_bucket(out, pos, oq3, nil, nil, eg3, ev3, mg3, mv3, m3, sort_titles, 3, idx, gen, profession, lazy_crafters, exposed, crafter_override, ui_mode)
        if pos > 0 or any_recipe_matched then
            if ui_mode then return finish_into(into, pos, idx.known) end
            return out, idx.known
        end
        -- Fall through to fallback profession rows below when nothing matched.
    end

    local b1, b2, b3 = {}, {}, {}
    local n1, n2, n3 = 0, 0, 0
    local m1, m2, m3
    local any_recipe_matched = false

    local function visit_group(gid)
        if profession and g_prof[gid] ~= profession then return end
        local g = groups_all[gid]
        if g_multi[gid] then
            local m_any, pub, best_q, misplaced, st = eval_multi_group(
                g, q, q1, qlen, q_has_nul, has_query, cat_filter, online_only, id_type, id, lazy_crafters, exposed, crafter_override, ui_mode, idx
            )
            if m_any then any_recipe_matched = true end
            if pub then
                if misplaced then
                    sort_titles = sort_titles or {}
                    sort_titles[pub] = st
                end
                if misplaced and sort_mode == "name" then
                    if best_q == 1 then m1 = m1 or {}; m1[#m1 + 1] = pub
                    elseif best_q == 2 then m2 = m2 or {}; m2[#m2 + 1] = pub
                    else m3 = m3 or {}; m3[#m3 + 1] = pub end
                elseif best_q == 1 then n1 = n1 + 1; b1[n1] = pub
                elseif best_q == 2 then n2 = n2 + 1; b2[n2] = pub
                else n3 = n3 + 1; b3[n3] = pub end
            end
        elseif not cat_filter or s_cat[gid] == cat_filter then
            local rq = 1
            if has_query then
                rq = score_single_rq(s_name, s_item, s_cat, s_hay, s_i1, s_c1, gid, q, q1, qlen, q_has_nul)
                if id and ((id_type == "item" and g.r_item_id == id) or (id_type == "recipe" and g.r_recipe_id == id)) then
                    rq = 1
                end
            end
            if rq < 4 then
                any_recipe_matched = true
                if not online_only then
                    local quality = rq
                    if has_query and tm_gen[gid] == gen and tm_val[gid] < quality then
                        quality = tm_val[gid]
                    end
                    local pub = resolve_single_pub(g, quality, lazy_crafters, exposed, crafter_override, ui_mode, idx)
                    if quality == 1 then n1 = n1 + 1; b1[n1] = pub
                    elseif quality == 2 then n2 = n2 + 1; b2[n2] = pub
                    else n3 = n3 + 1; b3[n3] = pub end
                elseif g.online_count > 0 then
                    if not lazy_crafters and not g.crafters_sorted then
                        ensure_group_crafters_sorted(g, exposed, idx)
                    end
                    local gents = g.entries
                    local oc = g.online_count
                    local pub, quality
                    if oc == #gents then
                        quality = rq
                        if has_query and tm_gen[gid] == gen and tm_val[gid] < quality then
                            quality = tm_val[gid]
                        end
                        pub = resolve_single_pub(g, quality, lazy_crafters, exposed, crafter_override, ui_mode, idx)
                    else
                        local matched_crafters = {}
                        local bs = 0
                        quality = rq
                        for j = 1, #gents do
                            local e = gents[j]
                            if e.online then
                                matched_crafters[#matched_crafters + 1] = (crafter_override and crafter_override[e]) or e.crafter
                                if e.skill > bs then bs = e.skill end
                                if has_query and e.title_match < quality then quality = e.title_match end
                            end
                        end
                        pub = make_pub(g, matched_crafters, oc, bs, quality, g.recipe, g.title)
                    end
                    if quality == 1 then n1 = n1 + 1; b1[n1] = pub
                    elseif quality == 2 then n2 = n2 + 1; b2[n2] = pub
                    else n3 = n3 + 1; b3[n3] = pub end
                end
            elseif any_title_match and tm_gen[gid] == gen then
                local any_m, pub, quality = build_title_match_pub(g, online_only, lazy_crafters, exposed, crafter_override, ui_mode, idx)
                if any_m then any_recipe_matched = true end
                if pub then
                    if quality == 1 then n1 = n1 + 1; b1[n1] = pub
                    elseif quality == 2 then n2 = n2 + 1; b2[n2] = pub
                    else n3 = n3 + 1; b3[n3] = pub end
                end
            end
        end
    end

    -- Skip scan if the 1-char fast path already proved zero recipe matches.
    if not fast_one_char then
        local use_post = nil
        local zero_recipe_text = false
        if has_query and qlen >= 2 and not id then
            local bigram_post = idx.bigram_post
            local best_len = 513
            local prev = q1
            for p = 2, qlen do
                local cur = sbyte(q, p)
                local post = bigram_post[prev * 256 + cur]
                prev = cur
                if post == nil then
                    zero_recipe_text = true
                    use_post = nil
                    break
                elseif post ~= false then
                    local pn = #post
                    if pn < best_len then
                        best_len = pn
                        use_post = post
                    end
                end
            end
        end

        if zero_recipe_text then
            if tm_n > 1 then table.sort(tm_touched) end
            for i = 1, tm_n do visit_group(tm_touched[i]) end
        elseif use_post then
            if tm_n == 0 then
                for i = 1, #use_post do visit_group(use_post[i]) end
            else
                if tm_n > 1 then table.sort(tm_touched) end
                local pi, pn, ti = 1, #use_post, 1
                while pi <= pn or ti <= tm_n do
                    local gid
                    if pi <= pn and ti <= tm_n then
                        local a, b = use_post[pi], tm_touched[ti]
                        if a < b then gid = a; pi = pi + 1
                        elseif b < a then gid = b; ti = ti + 1
                        else gid = a; pi = pi + 1; ti = ti + 1 end
                    elseif pi <= pn then
                        gid = use_post[pi]; pi = pi + 1
                    else
                        gid = tm_touched[ti]; ti = ti + 1
                    end
                    visit_group(gid)
                end
            end
        else
            local source = profession and (idx.groups_by_prof[profession] or EMPTY_LIST) or groups_all
            for i = 1, #source do visit_group(source[i].gid) end
        end
    end

    -- Fallback profession rows appear only when no recipe matched at all and no category filter is set.
    if not any_recipe_matched and not cat_filter then
        local fb_by_key = {}
        local fbs = idx.fallback_entries
        for i = 1, #fbs do
            local e = fbs[i]
            if (not profession or e.profession == profession) and (not has_query or e.title_match < 4) then
                if not online_only or e.online then
                    local quality = has_query and e.title_match or 1
                    local key = "profession:" .. e.profession
                    local fg = fb_by_key[key]
                    local main = mains[e.character] or nil
                    local crafter = {
                        owner = e.owner, character = e.character, main = main,
                        profession = e.profession, rank = e.rank, book = e.book,
                        observed = e.newest, online = e.online, skill = e.skill,
                    }
                    if not fg then
                        fg = {
                            kind = "profession",
                            key = key,
                            profession = e.profession,
                            crafters = {crafter},
                            online_count = e.online and 1 or 0,
                            best_skill = e.skill,
                            quality = quality,
                            recipe = nil,
                            title = Crafts.labels[e.profession],
                            _seen = {[e.owner] = true},
                        }
                        fb_by_key[key] = fg
                    else
                        if quality < fg.quality then fg.quality = quality end
                        if not fg._seen[e.owner] then
                            fg._seen[e.owner] = true
                            if e.skill > fg.best_skill then fg.best_skill = e.skill end
                            if e.online then fg.online_count = fg.online_count + 1 end
                            fg.crafters[#fg.crafters + 1] = crafter
                        end
                    end
                end
            end
        end
        for _, fg in pairs(fb_by_key) do
            fg._seen = nil
            if #fg.crafters > 1 then table.sort(fg.crafters, compare_crafter_entries) end
            sort_titles = sort_titles or {}
            sort_titles[fg] = fold(fg.title)
            if fg.quality == 1 then n1 = n1 + 1; b1[n1] = fg
            elseif fg.quality == 2 then n2 = n2 + 1; b2[n2] = fg
            else n3 = n3 + 1; b3[n3] = fg end
            need_resort = true
        end
    end

    local by_key = idx.by_key
    local function title_of(item)
        if sort_titles and sort_titles[item] then return sort_titles[item] end
        local g = by_key[item.key]
        return g and g.sort_title or fold(item.title)
    end
    local function cmp_name(a, b)
        local ta, tb = title_of(a), title_of(b)
        if ta ~= tb then return ta < tb end
        return a.key < b.key
    end
    local function merge_bucket(sorted, extra, n_sorted)
        if not extra or #extra == 0 then return sorted, n_sorted end
        if #extra > 1 then table.sort(extra, cmp_name) end
        if n_sorted == 0 then return extra, #extra end
        local out, i, j, k = {}, 1, 1, 0
        local m = #extra
        while i <= n_sorted and j <= m do
            k = k + 1
            if cmp_name(extra[j], sorted[i]) then
                out[k] = extra[j]; j = j + 1
            else
                out[k] = sorted[i]; i = i + 1
            end
        end
        while i <= n_sorted do k = k + 1; out[k] = sorted[i]; i = i + 1 end
        while j <= m do k = k + 1; out[k] = extra[j]; j = j + 1 end
        return out, k
    end

    if not need_resort then
        b1, n1 = merge_bucket(b1, m1, n1)
        b2, n2 = merge_bucket(b2, m2, n2)
        b3, n3 = merge_bucket(b3, m3, n3)
    else
        local function cmp_sort(a, b)
            if sort_mode == "crafters" then
                if a.online_count ~= b.online_count then return a.online_count > b.online_count end
                if #a.crafters ~= #b.crafters then return #a.crafters > #b.crafters end
            elseif sort_mode == "skill" then
                if a.best_skill ~= b.best_skill then return a.best_skill > b.best_skill end
                if a.online_count ~= b.online_count then return a.online_count > b.online_count end
            end
            return cmp_name(a, b)
        end
        if n1 > 1 then table.sort(b1, cmp_sort) end
        if n2 > 1 then table.sort(b2, cmp_sort) end
        if n3 > 1 then table.sort(b3, cmp_sort) end
    end

    if ui_mode then
        local pos = 0
        for i = 1, n1 do pos = pos + 1; into[pos] = b1[i] end
        for i = 1, n2 do pos = pos + 1; into[pos] = b2[i] end
        for i = 1, n3 do pos = pos + 1; into[pos] = b3[i] end
        return finish_into(into, pos, idx.known)
    end

    local groups
    if n2 == 0 and n3 == 0 then
        groups = b1
    elseif n1 == 0 and n3 == 0 then
        groups = b2
    elseif n1 == 0 and n2 == 0 then
        groups = b3
    else
        groups = b1
        local pos = n1
        for i = 1, n2 do pos = pos + 1; groups[pos] = b2[i] end
        for i = 1, n3 do pos = pos + 1; groups[pos] = b3[i] end
    end

    return groups, idx.known
end

function Crafts.crafter_list(session, query, profession, now, display_name, opts)
    opts = opts or {}
    local raw, known = Crafts.search(session, query, profession, now, display_name, "crafters")
    local has_query = fold(query or "") ~= ""
    local by_owner, list, titles = {}, {}, {}
    for _, row in ipairs(raw) do
        local online = Crafts.is_online(session, row.owner)
        if not opts.online_only or online then
            local recipes = {}
            if row.book and row.book.recipes then
                for _, recipe in ipairs(row.book.recipes) do
                    recipes[#recipes + 1] = recipe
                    titles[recipe] = fold(recipe.recipe_name)
                end
                table.sort(recipes, function(a, b)
                    local na, nb = titles[a], titles[b]
                    if na ~= nb then return na < nb end
                    return bytes_less(Crafts.recipe_key(a), Crafts.recipe_key(b))
                end)
            end
            local skill = row.rank and row.rank.skill or 0
            local prof_entry = {
                profession = row.profession,
                label = Crafts.labels[row.profession],
                rank = row.rank,
                book = row.book,
                observed = row.observed,
                skill = skill,
                recipes = recipes,
                recipe_count = #recipes,
                quality = row.quality,
            }
            local person = by_owner[row.owner]
            if not person then
                person = {
                    kind = "crafter",
                    key = row.owner,
                    owner = row.owner,
                    character = row.character,
                    main = row.main,
                    online = online,
                    professions = {},
                    best_skill = 0,
                    total_recipes = 0,
                    quality = row.quality,
                }
                by_owner[row.owner] = person
                list[#list + 1] = person
            end
            person.professions[#person.professions + 1] = prof_entry
            if skill > person.best_skill then person.best_skill = skill end
            person.total_recipes = person.total_recipes + #recipes
            if row.quality < person.quality then person.quality = row.quality end
        end
    end
    for _, person in ipairs(list) do
        table.sort(person.professions, function(a, b)
            if has_query and a.quality ~= b.quality then return a.quality < b.quality end
            local ha, hb = a.recipe_count > 0, b.recipe_count > 0
            if ha ~= hb then return ha end
            if a.skill ~= b.skill then return a.skill > b.skill end
            return a.label < b.label
        end)
        person.prof_count = #person.professions
    end
    local sort_mode = opts.sort or "name"
    table.sort(list, function(a, b)
        if has_query and a.quality ~= b.quality then return a.quality < b.quality end
        if a.online ~= b.online then return a.online end
        if sort_mode == "skill" then
            if a.best_skill ~= b.best_skill then return a.best_skill > b.best_skill end
            if a.total_recipes ~= b.total_recipes then return a.total_recipes > b.total_recipes end
        elseif sort_mode == "crafters" then
            if a.total_recipes ~= b.total_recipes then return a.total_recipes > b.total_recipes end
            if a.best_skill ~= b.best_skill then return a.best_skill > b.best_skill end
        end
        return fold(a.character) < fold(b.character)
    end)
    return list, known
end

if type(ns) == "table" then ns.Crafts = Crafts end
return Crafts
