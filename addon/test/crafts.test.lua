local Crafts = dofile("addon/TigerQuartermaster/Crafts.lua")
local Client = dofile("addon/TigerQuartermaster/ClientAdapter.lua")

local function equal(actual, expected)
    assert(actual == expected, tostring(actual) .. " ~= " .. tostring(expected))
end

local function test(name, run)
    local ok, err = pcall(run)
    if not ok then error(name .. ": " .. tostring(err), 0) end
    print("PASS " .. name)
end

local NOW = 1795651200
local enchant = {op = "book", profession = "enchanting", recipes = {
    {recipe_name = "Enchant Bracer", recipe_id = 200},
    {recipe_name = "Éclair", item_name = "Étoffe", item_id = 42, category = "Étoffes"},
    {recipe_name = "Old Bag", recipe_id = 19, item_name = "Bag", item_id = 42},
}}

test("Lua and the sync service use the same UTF-8 canonical text and hashes", function()
    local vectors = {
        {{op = "rank", profession = "mining", skill = 225, max_skill = 300}, "4:rank6:mining3:2253:300", "1cb4ec8b"},
        {{op = "remove", profession = "mining"}, "6:remove6:mining", "5962bba1"},
        {{op = "book", profession = "enchanting", recipes = {}}, "4:book10:enchanting", "09c40014"},
        {enchant, "4:book10:enchanting7:Old Bag3:Bag2:422:190:14:Enchant Bracer0:1:03:2000:7:Éclair7:Étoffe2:421:08:Étoffes", "5a185211"},
        {{op = "book", profession = "tailoring", recipes = {{recipe_name = "😀"}, {recipe_name = "x"}}},
            "4:book9:tailoring4:x0:1:01:00:4:😀0:1:01:00:", "4a558e01"},
    }
    for _, vector in ipairs(vectors) do
        equal(Crafts.canonical(vector[1]), vector[2])
        equal(Crafts.hash(vector[1]), vector[3])
    end
    equal(Crafts.recipe_key(enchant.recipes[2]), "7:Éclair2:428:Étoffes")
    equal(Crafts.recipe_key(enchant.recipes[1]), "200")
    equal(#Crafts.codes, 12)
    equal(Crafts.profession("First Aid"), "first_aid")
    equal(Crafts.profession("Smelting"), "mining")
    equal(Crafts.profession("Kräuterkunde"), "herbalism")
    equal(Crafts.profession(393), "skinning")
    equal(Crafts.profession("Beast Training"), nil)
end)

test("craft fields enforce UTF-8 byte, markup, ID, and Go JSON escaping limits", function()
    local name = string.rep("é", 24)
    local recipe = {recipe_name = " " .. string.rep("é", 60) .. " ", item_name = "<>&" .. '"\\' .. "  x",
        category = string.rep("é", 32), item_id = 2147483647}
    local content = {op = "book", profession = "enchanting", recipes = {recipe}}
    local event = assert(Crafts.observation(content, name, NOW))
    equal(#event.recipes[1].recipe_name, 120)
    equal(#event.character, 48)
    local literal = '{"seq":1,"kind":"crafts","at":' .. NOW .. ',"character":"' .. name
        .. '","op":"book","profession":"enchanting","scanned_at":' .. NOW .. ',"hash":"' .. event.hash
        .. '","recipes":[{"recipe_name":"' .. event.recipes[1].recipe_name
        .. '","item_name":"\\u003c\\u003e\\u0026\\"\\\\\\u2028\\u2029x","category":"' .. recipe.category .. '","item_id":2147483647}]}'
    equal(Crafts.event_bytes(event, 1, NOW), #literal)
    equal(Crafts.observation(content, name .. "x", NOW), nil)
    for _, bad in ipairs({string.rep("é", 61), "\192\128", "\237\160\128", "\194\128", "\nFrost", "|Hspell:1|hFrost|h", "Frost|R"}) do
        recipe.recipe_name = bad
        equal(Crafts.observation(content, name, NOW), nil)
    end
    equal(Crafts.scan_text("|cff888888|Hitem:1|hIce|h|r", 6), "Ice")
    recipe.recipe_name, recipe.item_id = "Frost", 0
    equal(Crafts.observation(content, name, NOW), nil)
    recipe.item_id = nil
    content.recipes[2] = recipe
    equal(Crafts.observation(content, name, NOW), nil)
    for i = 1, 300 do
        content.recipes[i] = {recipe_name = string.rep("é", 60), recipe_id = i, item_name = string.rep("<", 120)}
    end
    local missing, reason = Crafts.observation(content, name, NOW)
    equal(missing, nil)
    equal(reason, "Recipe book exceeds 96 KiB")
end)

test("localized profession names resolve in Portuguese and Traditional Chinese", function()
    equal(Crafts.profession("Encantamento"), "enchanting")
    equal(Crafts.profession("烹飪"), "cooking")
end)

test("a search includes recipes when the query also matches a profession or character", function()
    local session = Crafts.new_session(Crafts.saved(), "Frost", "Realm", 0, NOW)
    assert(Crafts.record_scan(session, assert(Crafts.observation(enchant, session.name, NOW))))
    assert(Crafts.record_scan(session, assert(Crafts.observation({op = "book", profession = "alchemy",
        recipes = {{recipe_name = "Greater Frost Protection Potion"}}}, session.name, NOW))))
    local enchants = Crafts.search(session, "enchant", nil, NOW)
    equal(#enchants, 2)
    equal(enchants[1].profession, "enchanting")
    equal(enchants[1].recipe, nil)
    equal(enchants[2].recipe.recipe_name, "Enchant Bracer")
    local frost = Crafts.search(session, "frost", nil, NOW)
    equal(#frost, 3)
    equal(frost[1].character, "Frost")
    equal(frost[3].recipe.recipe_name, "Greater Frost Protection Potion")
    local summaries = Crafts.search(session, "", nil, NOW)
    equal(#summaries, 2)
    for _, result in ipairs(summaries) do equal(result.recipe, nil) end
end)

test("recipe, crafter, category, and profession count helpers work together", function()
    local session = Crafts.new_session(Crafts.saved(), "Frost", "Realm", 0, NOW)
    assert(Crafts.record_scan(session, assert(Crafts.observation(enchant, session.name, NOW))))
    assert(Crafts.record_scan(session, assert(Crafts.observation({op = "book", profession = "alchemy",
        recipes = {{recipe_name = "Greater Frost Protection Potion", category = "Potions"}}}, session.name, NOW))))
    assert(Crafts.record_scan(session, assert(Crafts.observation({op = "rank", profession = "mining",
        skill = 225, max_skill = 300}, session.name, NOW))))
    local crafters = Crafts.search(session, "bracer", nil, NOW, nil, "crafters")
    equal(#crafters, 1)
    equal(crafters[1].recipe, nil)
    equal(crafters[1].profession, "enchanting")
    equal(crafters[1].owner, session.key)
    local recipes = Crafts.search(session, "bracer", nil, NOW, nil, "recipes")
    equal(#recipes, 1)
    equal(recipes[1].recipe.recipe_name, "Enchant Bracer")
    local by_category = Crafts.search(session, "", nil, NOW, nil, "recipes", "Potions")
    equal(#by_category, 1)
    equal(by_category[1].recipe.recipe_name, "Greater Frost Protection Potion")
    local mining_fallback = Crafts.search(session, "mining", nil, NOW, nil, "recipes")
    equal(#mining_fallback, 1)
    equal(mining_fallback[1].recipe, nil)
    equal(mining_fallback[1].profession, "mining")
    equal(#Crafts.search(session, "", "enchanting", NOW, nil, "recipes"), 3)
    equal(#Crafts.search(session, "", "enchanting", NOW, nil, "crafters"), 1)
    local all_cats = Crafts.categories(session, nil, NOW)
    equal(#all_cats, 2)
    equal(all_cats[1].name, "Potions")
    equal(all_cats[1].count, 1)
    local ench_cats = Crafts.categories(session, "enchanting", NOW)
    equal(#ench_cats, 1)
    equal(ench_cats[1].name, "Étoffes")
    equal(#Crafts.categories(session, "mining", NOW), 0)
    local counts = Crafts.overview(session, NOW).counts
    equal(counts.enchanting.crafters, 1)
    equal(counts.enchanting.recipes, 3)
    equal(counts.alchemy.crafters, 1)
    equal(counts.alchemy.recipes, 1)
    equal(counts.mining.crafters, 1)
    equal(counts.fishing.crafters, 0)
end)

test("grouped_recipes deduplicates crafters, sorts online first, and supports sort modes and online_only", function()
    local saved = Crafts.saved()
    local session = Crafts.new_session(saved, "Frost", "Realm", 0, NOW)
    Crafts.set_roster(session, {
        key = "realm:tiger team",
        name = "Tiger Team",
        officer = false,
        members = {
            ["frost-realm"] = {name = "Frost-Realm", officer = false, rank = 2, online = true},
            ["alder-realm"] = {name = "Alder-Realm", officer = false, rank = 2, online = false},
            ["birch-realm"] = {name = "Birch-Realm", officer = false, rank = 2, online = true},
        },
    }, NOW)
    assert(Crafts.record_scan(session, assert(Crafts.observation({op = "rank", profession = "tailoring", skill = 200, max_skill = 300}, "Frost-Realm", NOW))))
    assert(Crafts.record_scan(session, assert(Crafts.observation({op = "book", profession = "tailoring", recipes = {
        {recipe_name = "Mooncloth Bag", item_id = 14155, category = "Bags"},
        {recipe_name = "Runecloth Bag", item_id = 14046, category = "Bags"},
    }}, "Frost-Realm", NOW))))
    assert(Crafts.merge(session.cache, "alder-realm", assert(Crafts.observation({op = "rank", profession = "tailoring", skill = 300, max_skill = 300}, "Alder-Realm", NOW)), "owner"))
    assert(Crafts.merge(session.cache, "alder-realm", assert(Crafts.observation({op = "book", profession = "tailoring", recipes = {
        {recipe_name = "Mooncloth Bag", item_id = 14155, category = "Bags"},
        {recipe_name = "Felcloth Bag", item_id = 21340, category = "Bags"},
    }}, "Alder-Realm", NOW)), "owner"))
    assert(Crafts.merge(session.cache, "birch-realm", assert(Crafts.observation({op = "rank", profession = "tailoring", skill = 260, max_skill = 300}, "Birch-Realm", NOW)), "owner"))
    assert(Crafts.merge(session.cache, "birch-realm", assert(Crafts.observation({op = "book", profession = "tailoring", recipes = {
        {recipe_name = "Mooncloth Bag", item_id = 14155, category = "Bags"},
    }}, "Birch-Realm", NOW)), "owner"))

    -- Default A-Z sort deduplicates Mooncloth Bag across all 3 crafters.
    local by_name = Crafts.grouped_recipes(session, "", "tailoring", NOW, nil, {sort = "name"})
    equal(#by_name, 3)
    equal(by_name[1].title, "Felcloth Bag")
    equal(by_name[2].title, "Mooncloth Bag")
    equal(by_name[3].title, "Runecloth Bag")
    equal(#by_name[2].crafters, 3)
    equal(by_name[2].online_count, 2)
    -- Online crafters sort first (Birch 260, Frost 200), then offline (Alder 300).
    equal(by_name[2].crafters[1].character, "Birch")
    equal(by_name[2].crafters[2].character, "Frost")
    equal(by_name[2].crafters[3].character, "Alder")

    -- Most crafters puts Mooncloth Bag first.
    local by_crafters = Crafts.grouped_recipes(session, "", "tailoring", NOW, nil, {sort = "crafters"})
    equal(by_crafters[1].title, "Mooncloth Bag")

    -- Online-only drops Felcloth Bag (only offline Alder knows it) and trims Alder from Mooncloth Bag.
    local online_only = Crafts.grouped_recipes(session, "", "tailoring", NOW, nil, {online_only = true, sort = "name"})
    equal(#online_only, 2)
    equal(online_only[1].title, "Mooncloth Bag")
    equal(#online_only[1].crafters, 2)
    equal(online_only[2].title, "Runecloth Bag")

    -- Highest skill puts Alder's 300-skill recipes first.
    local by_skill = Crafts.grouped_recipes(session, "", "tailoring", NOW, nil, {sort = "skill"})
    equal(by_skill[1].best_skill, 300)

    -- crafter_list groups multiple professions under one character entry, online first.
    assert(Crafts.record_scan(session, assert(Crafts.observation({op = "rank", profession = "cooking", skill = 50, max_skill = 75}, "Frost-Realm", NOW))))
    local crafters = Crafts.crafter_list(session, "", nil, NOW, nil, {sort = "name"})
    equal(#crafters, 3)
    equal(crafters[1].character, "Birch")
    equal(crafters[2].character, "Frost")
    equal(crafters[2].prof_count, 2)
    equal(crafters[2].total_recipes, 2)
    -- Recipes-scanned profession sorts first inside a crafter's professions list.
    equal(crafters[2].professions[1].profession, "tailoring")
    equal(crafters[2].professions[2].profession, "cooking")
    equal(crafters[3].character, "Alder")
    local online_crafters = Crafts.crafter_list(session, "", "tailoring", NOW, nil, {online_only = true})
    equal(#online_crafters, 2)

    -- The newest copy supplies the title. Another copy can supply the category.
    assert(Crafts.record_scan(session, assert(Crafts.observation({op = "book", profession = "tailoring", recipes = {
        {recipe_name = "Mooncloth Bag Deluxe", item_id = 14155, recipe_id = 101},
        {recipe_name = "Runecloth Bag", item_id = 14046, category = "Bags"},
        {recipe_name = "Mooncloth Bag Duplicate", item_id = 14155, recipe_id = 102},
    }}, "Frost-Realm", NOW + 1))))
    local merged = Crafts.grouped_recipes(session, "mooncloth", "tailoring", NOW + 1)
    equal(#merged, 1)
    equal(merged[1].title, "Mooncloth Bag Deluxe")
    equal(merged[1].recipe.category, "Bags")
    equal(#merged[1].crafters, 3)
    equal(merged[1].online_count, 2)
end)

test("grouped_recipes keeps the winning copy of each recipe however many copies are seen", function()
    local session = Crafts.new_session(Crafts.saved(), "Frost", "Realm", 0, NOW)
    local members = {}
    for i = 1, 8 do members["o" .. i .. "-realm"] = {name = "O" .. i .. "-Realm", officer = false, rank = 2, online = i % 2 == 0} end
    Crafts.set_roster(session, {key = "realm:tiger team", name = "Tiger Team", officer = false, members = members}, NOW)
    for i = 1, 8 do
        local owner, name = "o" .. i .. "-realm", "O" .. i .. "-Realm"
        assert(Crafts.merge(session.cache, owner, assert(Crafts.observation({op = "rank", profession = "tailoring",
            skill = 100 + i, max_skill = 300}, name, NOW)), "owner"))
        -- Every owner knows the same two bags. The copy scanned last has its own title, and only some have a category.
        assert(Crafts.merge(session.cache, owner, assert(Crafts.observation({op = "book", profession = "tailoring", recipes = {
            {recipe_name = "Bag v" .. i, item_id = 1, category = i == 3 and "Bags" or nil},
            {recipe_name = "Cloak v" .. i, item_id = 2, category = i == 5 and "Cloaks" or nil},
            {recipe_name = "Solo " .. i, item_id = 10 + i},
        }}, name, NOW - 100 + i)), "owner"))
    end
    local groups = Crafts.grouped_recipes(session, "", "tailoring", NOW, nil, {sort = "name"})
    equal(#groups, 10)
    local by_key = {}
    for _, group in ipairs(groups) do by_key[group.key] = group end
    local bag, cloak = by_key["tailoring:item:1"], by_key["tailoring:item:2"]
    equal(bag.title, "Bag v8")
    equal(bag.recipe.recipe_name, "Bag v3")
    equal(bag.recipe.category, "Bags")
    equal(cloak.title, "Cloak v8")
    equal(cloak.recipe.category, "Cloaks")
    equal(#bag.crafters, 8)
    equal(bag.online_count, 4)
    equal(bag.best_skill, 108)
    equal(by_key["tailoring:item:13"].title, "Solo 3")
    equal(by_key["tailoring:item:13"].recipe.recipe_name, "Solo 3")
    equal(#by_key["tailoring:item:13"].crafters, 1)
    -- The same groups come from the sorted search rows.
    local rows = Crafts.search(session, "", "tailoring", NOW, nil, "recipes")
    equal(#rows, 24)
    local first = {}
    for _, row in ipairs(rows) do first[row.recipe.item_id] = first[row.recipe.item_id] or row.recipe.recipe_name end
    for _, group in ipairs(groups) do equal(group.title, first[tonumber(group.key:match("(%d+)$"))]) end
    -- A query keeps only the copies that match it.
    local ranked = Crafts.grouped_recipes(session, "cloak v8", "tailoring", NOW)
    equal(ranked[1].title, "Cloak v8")
    equal(ranked[1].quality, 1)
    equal(#ranked[1].crafters, 1)
    equal(ranked[1].online_count, 1)
    -- The category filter drops the other recipes and keeps every crafter of the match.
    local bags = Crafts.grouped_recipes(session, "", "tailoring", NOW, nil, {category = "bags"})
    equal(#bags, 1)
    equal(bags[1].title, "Bag v3")
    equal(#bags[1].crafters, 1)
end)

test("grouped_recipes returns only its documented fields and takes the best categorized copy", function()
    local session = Crafts.new_session(Crafts.saved(), "Frost", "Realm", 0, NOW)
    local members = {}
    for i = 1, 4 do members["o" .. i .. "-realm"] = {name = "O" .. i .. "-Realm", officer = false, rank = 2, online = true} end
    Crafts.set_roster(session, {key = "realm:tiger team", name = "Tiger Team", officer = false, members = members}, NOW)
    -- The newest copy has no category. Of the two categorized copies, the newer one supplies the details.
    local copies = {{"Bag a", nil, NOW - 40}, {"Bag b", "Old", NOW - 30}, {"Bag c", "New", NOW - 20}, {"Bag d", nil, NOW - 10}}
    for i, copy in ipairs(copies) do
        local name = "O" .. i .. "-Realm"
        assert(Crafts.merge(session.cache, "o" .. i .. "-realm", assert(Crafts.observation({op = "book", profession = "tailoring",
            recipes = {{recipe_name = copy[1], item_id = 1, category = copy[2]}}}, name, copy[3])), "owner"))
    end
    local groups = Crafts.grouped_recipes(session, "bag", "tailoring", NOW)
    equal(#groups, 1)
    equal(groups[1].title, "Bag d")
    equal(groups[1].recipe.recipe_name, "Bag c")
    equal(groups[1].recipe.category, "New")
    local fields = {}
    for field in pairs(groups[1]) do fields[#fields + 1] = field end
    table.sort(fields)
    equal(table.concat(fields, ","), "best_skill,crafters,key,kind,online_count,profession,quality,recipe,title")
end)

test("grouped_recipes looks up each main name once per search and never reuses an earlier answer", function()
    local session = Crafts.new_session(Crafts.saved(), "Frost", "Realm", 0, NOW)
    Crafts.set_roster(session, {key = "realm:tiger team", name = "Tiger Team", officer = false, members = {
        ["alder-realm"] = {name = "Alder-Realm", officer = false, rank = 2, online = true},
        ["birch-realm"] = {name = "Birch-Realm", officer = false, rank = 2, online = true},
    }}, NOW)
    for _, owner in ipairs({"Alder", "Birch"}) do
        for _, profession in ipairs({"tailoring", "cooking", "mining"}) do
            assert(Crafts.merge(session.cache, owner:lower() .. "-realm", assert(Crafts.observation({op = "book", profession = profession,
                recipes = {{recipe_name = profession .. " thing", item_id = #profession}}}, owner .. "-Realm", NOW)), "owner"))
        end
    end
    local calls, mains = {}, {Alder = "Zed"}
    local function lookup(name)
        calls[name] = (calls[name] or 0) + 1
        return mains[name]
    end
    local groups = Crafts.grouped_recipes(session, "thing", nil, NOW, lookup)
    equal(#groups, 3)
    equal(calls.Alder, 1)
    equal(calls.Birch, 1)
    for _, group in ipairs(groups) do
        for _, crafter in ipairs(group.crafters) do equal(crafter.main, crafter.character == "Alder" and "Zed" or nil) end
    end
    -- The main name also matches the query, and a later search sees a changed answer.
    equal(#Crafts.grouped_recipes(session, "zed", nil, NOW, lookup), 3)
    mains.Alder, mains.Birch = nil, "Zed"
    for _, group in ipairs(Crafts.grouped_recipes(session, "thing", nil, NOW, lookup)) do
        for _, crafter in ipairs(group.crafters) do equal(crafter.main, crafter.character == "Birch" and "Zed" or nil) end
    end
end)

test("grouped_recipes shows a profession row only when no recipe matches", function()
    local session = Crafts.new_session(Crafts.saved(), "Frost", "Realm", 0, NOW)
    Crafts.set_roster(session, {key = "realm:tiger team", name = "Tiger Team", officer = false, members = {
        ["alder-realm"] = {name = "Alder-Realm", officer = false, rank = 2, online = true},
        ["birch-realm"] = {name = "Birch-Realm", officer = false, rank = 2, online = false},
    }}, NOW)
    assert(Crafts.merge(session.cache, "alder-realm", assert(Crafts.observation({op = "rank", profession = "mining",
        skill = 225, max_skill = 300}, "Alder-Realm", NOW)), "owner"))
    assert(Crafts.merge(session.cache, "birch-realm", assert(Crafts.observation({op = "rank", profession = "mining",
        skill = 300, max_skill = 300}, "Birch-Realm", NOW)), "owner"))
    assert(Crafts.merge(session.cache, "birch-realm", assert(Crafts.observation({op = "book", profession = "alchemy",
        recipes = {{recipe_name = "Mining Elixir", item_id = 5}}}, "Birch-Realm", NOW)), "owner"))
    local groups, known = Crafts.grouped_recipes(session, "", "mining", NOW)
    equal(known, true)
    equal(#groups, 1)
    equal(groups[1].kind, "profession")
    equal(groups[1].title, "Mining")
    equal(#groups[1].crafters, 2)
    equal(groups[1].crafters[1].character, "Alder")
    equal(groups[1].online_count, 1)
    equal(groups[1].best_skill, 300)
    equal(#Crafts.grouped_recipes(session, "", "mining", NOW, nil, {online_only = true})[1].crafters, 1)
    equal(#Crafts.grouped_recipes(session, "", "mining", NOW, nil, {category = "Potions"}), 0)
    -- A recipe match replaces the profession rows.
    local mixed = Crafts.grouped_recipes(session, "mining", nil, NOW)
    equal(#mixed, 1)
    equal(mixed[1].kind, "recipe")
    equal(mixed[1].title, "Mining Elixir")
    equal(#Crafts.grouped_recipes(session, "mining", nil, NOW, nil, {online_only = true}), 0)
    equal(#Crafts.grouped_recipes(nil, "", nil, NOW), 0)
end)

test("rank and book times are independent of the withdrawal cutoff", function()


    local cache, owner = {}, "crafter-realm"
    local rank = assert(Crafts.observation({op = "rank", profession = "enchanting", skill = 9, max_skill = 10}, "Crafter-Realm", NOW + 2))
    local book = assert(Crafts.observation(enchant, "Crafter-Realm", NOW))
    assert(Crafts.merge(cache, owner, rank, "owner"))
    assert(Crafts.merge(cache, owner, book, "owner"))
    equal(Crafts.merge(cache, owner, book, "owner"), false)
    local conflict = assert(Crafts.observation({op = "book", profession = "enchanting", recipes = {}}, "Crafter-Realm", NOW))
    local ok, reason = Crafts.merge(cache, owner, conflict, "owner")
    equal(ok, false)
    equal(reason, "Conflicting craft observation")
    local remove = assert(Crafts.observation({op = "remove", profession = "enchanting"}, "Crafter-Realm", NOW + 1))
    assert(Crafts.merge(cache, owner, remove, "owner"))
    equal(cache[owner].enchanting.book, nil)
    equal(cache[owner].enchanting.rank.hash, rank.hash)
    equal(Crafts.merge(cache, owner, book, "owner"), false)
    local empty = assert(Crafts.observation({op = "book", profession = "enchanting", recipes = {}}, "Crafter-Realm", NOW + 3))
    assert(Crafts.merge(cache, owner, empty, "owner"))
    equal(#cache[owner].enchanting.book.recipes, 0)
end)

local function network(people, saves)
    local roster = {key = "realm:tiger team", name = "Tiger Team", members = {}}
    local testnet = {clients = {}, packets = {}, clock = 0, blocked = false, omit = nil, roster = roster, relay = {}}
    for name, officer in pairs(people) do
        local key, full = Crafts.identity(name, "Realm")
        roster.members[key] = {name = full, officer = officer, online = true}
    end
    function testnet:restart(name, saved)
        local key = Crafts.identity(name, "Realm")
        local roster_for_player = {key = roster.key, name = roster.name, members = roster.members, officer = people[name]}
        local client = Crafts.new_session(saved or Crafts.saved(), name, "Realm", self.clock, NOW + math.floor(self.clock))
        Crafts.set_roster(client, roster_for_player, NOW + math.floor(self.clock))
        self.clients[key] = client
        return client
    end
    for name in pairs(people) do testnet:restart(name, saves and saves[name]) end
    function testnet:receive(key, packet, sender)
        local event, source = Crafts.receive(self.clients[key], packet.body, packet.target and "WHISPER" or "GUILD",
            sender or packet.from, self.clock, NOW + math.floor(self.clock))
        if event then self.relay[#self.relay + 1] = {key = key, event = event, source = source} end
    end
    function testnet:step(seconds, visible)
        local ending = self.clock + seconds
        while self.clock < ending do
            self.clock = self.clock + 0.5
            local pending = {}
            for key, client in pairs(self.clients) do
                Crafts.tick(client, self.clock, NOW + math.floor(self.clock), self.blocked, function(body, target)
                    local packet = {body = body, target = target, from = roster.members[key].name, time = self.clock}
                    pending[#pending + 1] = packet
                    self.packets[#self.packets + 1] = packet
                    return true
                end, visible)
            end
            for _, packet in ipairs(pending) do
                if not self.omit or not self.omit(packet) then
                    if packet.target then self:receive(Crafts.identity(packet.target, "Realm"), packet)
                    else
                        for key in pairs(self.clients) do self:receive(key, packet) end
                    end
                end
            end
        end
    end
    return testnet
end

test("craft sync sends no whispers to a peer after the roster marks them offline", function()
    local n = network({Owner = false, Raider = false})
    local owner = n.clients["owner-realm"]
    local recipes = {}
    for i = 1, 20 do recipes[i] = {recipe_name = "Thread " .. i .. string.rep("a", 30)} end
    local book = assert(Crafts.observation({op = "book", profession = "tailoring", recipes = recipes}, owner.name, NOW))
    assert(Crafts.record_scan(owner, book))

    local started = false
    n.omit = function(packet)
        local part = Crafts.parse_message(packet.body, packet.target and "WHISPER" or "GUILD")
        if part and part.kind == "B" and part.count > 1 and packet.target == "Raider-Realm" then
            started = true
        end
    end
    for _ = 1, 180 do
        n:step(0.5, true)
        if started then break end
    end
    assert(started, "a multi-packet book reply must be in progress before logout")

    local roster = assert(Client.guild_roster({
        IsInGuild = function() return true end,
        GetRealmName = function() return "Realm" end,
        UnitName = function() return "Owner" end,
        GetGuildInfo = function() return "Tiger Team", "Master", 0, "Realm" end,
        GetNumGuildMembers = function() return 2, 1 end,
        GetGuildRosterInfo = function(i)
            if i == 1 then return "Owner-Realm", "Master", 0, nil, nil, nil, nil, nil, true end
            return "Raider-Realm", "Member", 1, nil, nil, nil, nil, nil, false
        end,
    }))
    n.roster.members["raider-realm"].online = roster.members["raider-realm"].online
    local raider = n.clients["raider-realm"]
    n.clients["raider-realm"] = nil
    n.omit = function(packet) return packet.target == "Raider-Realm" end
    local before = #n.packets
    n:receive("owner-realm", {body = "C1|D|self|11111111|1"}, "Raider-Realm")
    n:step(35, true)
    for i = before + 1, #n.packets do
        assert(n.packets[i].target ~= "Raider-Realm", "craft sync whispered a peer marked offline")
    end

    n.roster.members["raider-realm"].online = true
    n:restart("Raider", raider.saved)
    n.omit = nil
    n:step(330, true)
    equal(#Crafts.search(n.clients["raider-realm"], "Thread", nil, NOW + math.floor(n.clock)), 20)
end)

test("a not-playing answer marks the member offline and ends every whisper to it", function()
    local n = network({Owner = false, Raider = false})
    local owner, raider = n.clients["owner-realm"], n.clients["raider-realm"]
    local rank = assert(Crafts.observation({op = "rank", profession = "mining", skill = 225, max_skill = 300}, owner.name, NOW))
    assert(Crafts.record_scan(owner, rank))
    n.omit = function(packet) return packet.target == "Owner-Realm" end
    local function whispers_to_owner()
        local count = 0
        for _, packet in ipairs(n.packets) do
            if packet.from == "Raider-Realm" and packet.target == "Owner-Realm" and packet.body:find("|R|", 1, true) then
                count = count + 1
            end
        end
        return count
    end
    for _ = 1, 400 do
        n:step(0.5, true)
        if whispers_to_owner() > 0 then break end
    end
    assert(whispers_to_owner() > 0, "the raider must ask the owner for the directory first")
    assert(next(raider.peers), "the raider must know the ad of the owner")

    equal(Crafts.mark_offline(raider, "Owner-Realm"), true)
    equal(raider.roster.members["owner-realm"].online, false)
    equal(next(raider.peers), nil)
    equal(next(raider.incoming), nil)
    equal(#raider.queue, 0)
    local before = whispers_to_owner()
    n:step(150, true)
    equal(whispers_to_owner(), before)
    equal(Crafts.mark_offline(raider, "Nobody-Realm"), false)
    equal(Crafts.mark_offline(raider, "Raider-Realm"), false)
end)

local function whisper_api(clock)
    local api = {sent = {}, filters = {}, GetTime = function() return clock.now end,
        GetRealmName = function() return "Realm" end,
        IsInGuild = function() return true end,
        GetGuildInfo = function() return "Tiger Team" end}
    api.C_ChatInfo = {SendAddonMessage = function(prefix, body, channel, target)
        api.sent[#api.sent + 1] = {prefix = prefix, channel = channel, target = target}
        return 0
    end}
    api.ChatFrame_AddMessageEventFilter = function(event, fn) api.filters[#api.filters + 1] = {event = event, fn = fn} end
    return api
end

test("the not-playing line is found in English and in the client language", function()
    local api = whisper_api({now = 0})
    equal(Client.unreachable_name(api, "No player named 'Rowan' is currently playing."), "Rowan")
    equal(Client.unreachable_name(api, "No player named 'Rowan-Realm' is currently playing."), "Rowan-Realm")
    equal(Client.unreachable_name(api, "You are now in the guild."), nil)
    equal(Client.unreachable_name(api, nil), nil)
    api.ERR_CHAT_PLAYER_NOT_FOUND_S = "Il n'y a aucun joueur nomm\195\169 '%s' en jeu."
    equal(Client.unreachable_name(api, "Il n'y a aucun joueur nomm\195\169 'Rowan' en jeu."), "Rowan")
    equal(Client.unreachable_name(api, "No player named 'Rowan' is currently playing."), nil)
    api.ERR_CHAT_PLAYER_NOT_FOUND_S = "'%1$s' (x) is away."
    equal(Client.unreachable_name(api, "'Rowan' (x) is away."), "Rowan")
end)

test("the chat filter hides the not-playing line only for a player that the addon whispered", function()
    local clock = {now = 100}
    local api = whisper_api(clock)
    equal(Client.hide_unreachable_lines(api), true)
    equal(#api.filters, 1)
    equal(api.filters[1].event, "CHAT_MSG_SYSTEM")
    local filter = api.filters[1].fn
    local line = "No player named 'Rowan' is currently playing."
    equal(filter(nil, "CHAT_MSG_SYSTEM", line), false)
    equal(Client.send_craft_message(api, "C1|D|self|11111111|1", "Rowan-Realm"), true)
    equal(api.sent[1].channel, "WHISPER")
    equal(filter(nil, "CHAT_MSG_SYSTEM", line), true)
    equal(filter(nil, "CHAT_MSG_SYSTEM", "No player named 'Typed' is currently playing."), false)
    equal(filter(nil, "CHAT_MSG_SYSTEM", "Rowan has gone offline."), false)
    clock.now = 112
    equal(filter(nil, "CHAT_MSG_SYSTEM", line), false)
    equal(Client.recent_whisper(api, "Rowan"), false)
    equal(Client.send_raid_tools_message(api, "V1|x", "Rowan-Realm"), true)
    equal(Client.recent_whisper(api, "Rowan-Realm"), true)
    equal(Client.send_raid_tools_message(api, "V1|x"), true)
    equal(api.sent[3].channel, "RAID")
    equal(Client.hide_unreachable_lines({}), false)
end)

test("unreachable_name handles localized magic characters and skips malformed formats", function()
    local api = whisper_api({now = 200})
    equal(Client.unreachable_name(api, "No player named 'Alder Stone' is currently playing."), "Alder Stone")
    equal(Client.unreachable_name(api, "No player named '' is currently playing."), nil)

    api.ERR_CHAT_PLAYER_NOT_FOUND_S = "100%% [offline] $%s$ (away)?"
    equal(Client.unreachable_name(api, "100% [offline] $Rowan$ (away)?"), "Rowan")
    equal(Client.unreachable_name(api, "100% [offline] $Rowan$ (nope)?"), nil)

    api.ERR_CHAT_PLAYER_NOT_FOUND_S = "%%s %s"
    equal(Client.unreachable_name(api, "%s Rowan"), "Rowan")

    api.ERR_CHAT_PLAYER_NOT_FOUND_S = "%s is not online."
    equal(Client.unreachable_name(api, "Rowan is not online."), "Rowan")
    equal(Client.unreachable_name(api, " is not online."), nil)

    api.ERR_CHAT_PLAYER_NOT_FOUND_S = "Unknown player: %s"
    equal(Client.unreachable_name(api, "Unknown player: Rowan"), "Rowan")
    equal(Client.unreachable_name(api, "Unknown player: "), nil)

    for _, bad_fmt in ipairs({"You %b", "No player %1", "Player %s %", "No player found.", "", "%s", "%s %s", 123}) do
        api.ERR_CHAT_PLAYER_NOT_FOUND_S = bad_fmt
        equal(Client.unreachable_name(api, "You feel sober again."), nil)
        equal(Client.unreachable_name(api, "No player found."), nil)
        equal(Client.unreachable_name(api, "Rowan"), nil)
    end

    api.ERR_CHAT_PLAYER_NOT_FOUND_S = nil
    equal(Client.unreachable_name(api, "No player named 'Rowan' is currently playing."), "Rowan")
    equal(Client.unreachable_name(nil, "No player named 'Rowan' is currently playing."), nil)
end)

test("restricted system lines and bad formats never throw or hide chat in the filter", function()
    local clock = {now = 300}
    local api = whisper_api(clock)
    api.ChatFrame_AddMessageEventFilter = nil
    api.ChatFrameUtil = {AddMessageEventFilter = function(event, fn) api.filters[#api.filters + 1] = {event = event, fn = fn} end}
    equal(Client.hide_unreachable_lines(api), true)
    equal(#api.filters, 1)
    local filter = api.filters[1].fn

    equal(Client.send_craft_message(api, "C1|D|self|11111111|1", "Cedar-Realm"), true)
    local cedar_line = "No player named 'Cedar-Realm' is currently playing."
    local typed_line = "No player named 'Typed-Realm' is currently playing."

    api.ERR_CHAT_PLAYER_NOT_FOUND_S = "You %b"
    equal(filter(nil, "CHAT_MSG_SYSTEM", "You feel sober again."), false)
    api.ERR_CHAT_PLAYER_NOT_FOUND_S = nil

    api.issecretvalue = function(v) return v == cedar_line end
    equal(Client.unreachable_name(api, cedar_line), nil)
    equal(Client.recent_whisper(api, cedar_line), false)
    equal(filter(nil, "CHAT_MSG_SYSTEM", cedar_line), false)

    api.issecretvalue = nil
    api.canaccessvalue = function(v) return v ~= cedar_line end
    equal(Client.unreachable_name(api, cedar_line), nil)
    equal(Client.recent_whisper(api, cedar_line), false)
    equal(filter(nil, "CHAT_MSG_SYSTEM", cedar_line), false)

    api.canaccessvalue = function() error("access check failed") end
    equal(Client.unreachable_name(api, cedar_line), nil)
    equal(filter(nil, "CHAT_MSG_SYSTEM", cedar_line), false)

    api.canaccessvalue = nil
    api.ERR_CHAT_PLAYER_NOT_FOUND_S = "No player named '%s' is currently playing."
    api.issecretvalue = function(v) return v == api.ERR_CHAT_PLAYER_NOT_FOUND_S end
    equal(Client.unreachable_name(api, cedar_line), nil)
    equal(filter(nil, "CHAT_MSG_SYSTEM", cedar_line), false)

    api.issecretvalue = function(v) return v == "secret notice" end
    api.canaccessvalue = function(v) return v ~= "secret notice" end
    equal(filter(nil, "CHAT_MSG_SYSTEM", "secret notice"), false)
    equal(filter(nil, "CHAT_MSG_SYSTEM", typed_line), false)
    equal(filter(nil, "CHAT_MSG_SYSTEM", cedar_line), true)
    clock.now = 312
    equal(Client.recent_whisper(api, "Cedar-Realm"), false)
end)

test("an officer serves an offline owner's downloaded book with officer provenance", function()
    local n = network({Officer = true, Raider = false, Offline = false})
    n.clients["offline-realm"] = nil
    n.roster.members["offline-realm"].online = false
    local download = assert(Crafts.decode_download({v = 1, complete = true,
        dictionary = {{"Éclair", "Étoffe", 42, 0, "Étoffes"}, {"Old Bag", "Bag", 42, 19, ""}, {"Enchant Bracer", "", 0, 200, ""}},
        rows = {{"Offline Registered", "enchanting", 0, 0, 0, "", NOW, "5a185211", 0, "2,3,1"}}}))
    Crafts.hydrate(n.clients["officer-realm"], download, NOW)
    n:step(100, true)
    local matches = Crafts.search(n.clients["raider-realm"], "item:42", nil, NOW + 100)
    equal(#matches, 2)
    equal(matches[1].character, "Offline")
    equal(matches[1].observed.source, "officer")
    for _, received in ipairs(n.relay) do equal(received.source, "officer") end
end)

test("a withdrawal survives restart, removes peer results, and preserves private results", function()
    local n = network({Owner = false, Officer = true, Raider = false})
    local owner = n.clients["owner-realm"]
    local book = assert(Crafts.observation(enchant, owner.name, NOW))
    assert(Crafts.record_scan(owner, book))
    n:step(110, true)
    equal(#Crafts.search(n.clients["officer-realm"], "bracer", nil, NOW + 110), 1)
    equal(n.clients["officer-realm"].cache["owner-realm"].enchanting.book.source, "owner")
    Crafts.set_sharing(owner, false, NOW + 110)
    owner = n:restart("Owner", owner.saved)
    equal(owner.own.share_crafts, false)
    n:step(110, true)
    equal(#Crafts.search(n.clients["officer-realm"], "bracer", nil, NOW + 220), 0)
    equal(#Crafts.search(n.clients["raider-realm"], "bracer", nil, NOW + 220), 0)
    equal(#Crafts.search(owner, "bracer", nil, NOW + 220), 1)
    Crafts.set_sharing(owner, true, NOW + 220)
    n:step(100, true)
    equal(#Crafts.search(n.clients["officer-realm"], "bracer", nil, NOW + 320), 0)
    Crafts.set_roster(n.clients["officer-realm"], {key = "realm:other", name = "Other", members = n.roster.members, officer = true}, NOW)
    equal(#Crafts.search(n.clients["officer-realm"], "bracer", nil, NOW + 320), 0)
end)

test("wrong senders, non-officer advertisements, and lost chunks cannot publish a book", function()
    local n = network({Owner = false, Officer = true, Raider = false})
    local owner = n.clients["owner-realm"]
    local recipes = {}
    for i = 1, 20 do recipes[i] = {recipe_name = "Thread " .. i .. string.rep("a", 30)} end
    local book = assert(Crafts.observation({op = "book", profession = "tailoring", recipes = recipes}, owner.name, NOW))
    Crafts.record_scan(owner, book)
    n:receive("raider-realm", {body = "C1|D|officer|11111111|1"}, owner.name)
    equal(next(n.clients["raider-realm"].peers), nil)
    n:receive("raider-realm", {body = "C1|D|self|11111111|1"}, "Owner-OtherRealm")
    equal(next(n.clients["raider-realm"].peers), nil)
    n.omit = function(packet)
        local kind = Crafts.parse_message(packet.body, packet.target and "WHISPER" or "GUILD")
        if kind.kind == "B" and kind.count > 1 and kind.index == 2 then
            n:receive(Crafts.identity(packet.target, "Realm"), packet, "Owner-OtherRealm")
            return true
        end
    end
    n:step(160, true)
    equal(#Crafts.search(n.clients["officer-realm"], "Thread", nil, NOW + 160), 0)
    n.omit = nil
    n:step(100, true)
    equal(#Crafts.search(n.clients["officer-realm"], "Thread", nil, NOW + 260), 20)
    assert(not Crafts.parse_message("C1|B|11111111|1|1025|eA", "WHISPER"))
    assert(not Crafts.parse_message("C1|B|11111111|1|1|" .. string.rep("A", 201), "WHISPER"))
    assert(not Crafts.parse_message("C1|B|11111111|2|1|eA", "WHISPER"))
end)

test("40 simultaneous logins stagger advertisements and send no craft packets during loot", function()
    local people = {}
    for i = 1, 40 do people["Member" .. i] = i == 1 end
    local n = network(people)
    for _, client in pairs(n.clients) do
        local rank = assert(Crafts.observation({op = "rank", profession = "mining", skill = 225, max_skill = 300}, client.name, NOW))
        Crafts.record_scan(client, rank)
    end
    n:step(60, false)
    local ads, slots, last, last_ad = 0, {}, {}, {}
    n.blocked = true
    local packets = #n.packets
    n:step(45, true)
    equal(#n.packets, packets)
    n.blocked = false
    n:step(115, true)
    for _, packet in ipairs(n.packets) do
        local parsed = assert(Crafts.parse_message(packet.body, packet.target and "WHISPER" or "GUILD"))
        assert(#Crafts.PREFIX + 1 + #packet.body <= 255)
        if last[packet.from] then assert(packet.time - last[packet.from] >= 0.5) end
        last[packet.from] = packet.time
        if parsed.kind == "D" then
            if last_ad[packet.from] then assert(packet.time - last_ad[packet.from] >= 60) end
            last_ad[packet.from] = packet.time
            if packet.time <= 60 then
                assert(packet.time >= 10)
                slots[packet.time] = true
                ads = ads + 1
            end
        end
    end
    equal(ads, 40)
    local slot_count = 0
    for _ in pairs(slots) do slot_count = slot_count + 1 end
    assert(slot_count > 15)
    assert(#Crafts.search(n.clients["member1-realm"], "mining", nil, NOW + 220) > 1)
end)

test("an incomplete directory page does not expose a book and retries the same root", function()
    local people = {Officer = true, Raider = false}
    for i = 1, 130 do people["Worker" .. i] = false end
    local n = network(people)
    local officer = n.clients["officer-realm"]
    for i = 1, 130 do
        local name = "Worker" .. i
        local key = Crafts.identity(name, "Realm")
        n.clients[key] = nil
        local rank = assert(Crafts.observation({op = "rank", profession = "mining", skill = 225, max_skill = 300},
            n.roster.members[key].name, NOW))
        Crafts.merge(officer.cache, key, rank, "download")
    end
    local book = assert(Crafts.observation({op = "book", profession = "mining", recipes = {{recipe_name = "Smelt Copper"}}},
        "Worker1-Realm", NOW))
    Crafts.merge(officer.cache, "worker1-realm", book, "download")
    local raider = n.clients["raider-realm"]
    local second_page
    n.omit = function(packet)
        local message = Crafts.parse_message(packet.body, packet.target and "WHISPER" or "GUILD")
        if message.kind == "R" and message.op == "dir" and message.page == 2 then
            second_page = message.id
            return true
        end
    end
    n:step(145, true)
    assert(second_page)
    equal(#Crafts.search(raider, "mining", nil, NOW + 145), 0)
    equal(#Crafts.search(raider, "smelt copper", nil, NOW + 145), 0)
    equal(raider.syncing, true)
    n.omit = nil
    n:step(170, true)
    equal(#Crafts.search(raider, "mining", nil, NOW + 315), 130)
    equal(#Crafts.search(raider, "smelt copper", nil, NOW + 315), 1)

    local members = {}
    for key, member in pairs(raider.roster.members) do
        if key ~= "worker1-realm" then members[key] = member end
    end
    Crafts.set_roster(raider, {key = "realm:tiger team", name = "Tiger Team", officer = false, members = members}, NOW)
    equal(#Crafts.search(raider, "mining", nil, NOW + 315), 129)
end)

test("an omitted download book preserves the last complete local copy", function()
    local n = network({Officer = true, Owner = false})
    local officer = n.clients["officer-realm"]
    local book = assert(Crafts.observation(enchant, "Owner-Realm", NOW))
    Crafts.merge(officer.cache, "owner-realm", book, "owner")
    local download = assert(Crafts.decode_download({v = 1, complete = false, dictionary = {},
        rows = {{"Owner Registered", "enchanting", 0, 0, 0, "", NOW + 1, "11111111", 0, "-"}}}))
    Crafts.hydrate(officer, download, NOW + 1)
    equal(#Crafts.search(officer, "bracer", nil, NOW + 1), 1)
end)

test("a member can search a download without relaying another owner's book", function()
    local n = network({Owner = false, Reader = false, Peer = false})
    local reader = n.clients["reader-realm"]
    local book = assert(Crafts.observation({op = "book", profession = "tailoring",
        recipes = {{recipe_name = "Guild bag", item_id = 14046}}}, "Owner", NOW))
    local download = assert(Crafts.decode_download({v = 1, complete = true,
        dictionary = {{"Guild bag", "", 14046, 0, ""}},
        rows = {{"Owner Registered", "tailoring", 0, 0, 0, "", NOW, book.hash, 0, "1"}}}))
    Crafts.hydrate(reader, download, NOW)
    equal(#Crafts.search(reader, "item:14046", nil, NOW), 1)
    n:step(120, true)
    equal(#Crafts.search(n.clients["peer-realm"], "item:14046", nil, NOW + 120), 0)

    local expired = NOW + 31 * Crafts.DAY
    Crafts.hydrate(n.clients["peer-realm"], download, expired)
    equal(n.clients["peer-realm"].cache["owner-realm"], nil)

    local owner = n.clients["owner-realm"]
    Crafts.set_sharing(owner, false, NOW + 121)
    Crafts.hydrate(owner, download, NOW + 121)
    equal(owner.cache["owner-realm"], nil)
end)

test("a conflicting duplicate chunk aborts the requested book", function()
    local n = network({Owner = false, Raider = false})
    local owner = n.clients["owner-realm"]
    local recipes = {}
    for i = 1, 18 do recipes[i] = {recipe_name = "Needle " .. i .. string.rep("b", 28)} end
    Crafts.record_scan(owner, assert(Crafts.observation({op = "book", profession = "tailoring", recipes = recipes}, owner.name, NOW)))
    local tampered = 0
    n.omit = function(packet)
        local msg = Crafts.parse_message(packet.body, packet.target and "WHISPER" or "GUILD")
        if packet.from == "Owner-Realm" and msg.kind == "B" and msg.count > 1 and msg.index == 1 then
            local target = Crafts.identity(packet.target, "Realm")
            n:receive(target, packet)
            local other = msg.chunk:sub(-1) == "A" and "B" or "A"
            local spoof = {body = packet.body:sub(1, -2) .. other, target = packet.target, from = packet.from}
            n:receive(target, spoof)
            tampered = tampered + 1
            return true
        end
    end
    n:step(150, true)
    assert(tampered > 0)
    equal(#Crafts.search(n.clients["raider-realm"], "Needle", nil, NOW + 150), 0)
    n.omit = nil
    n:step(90, true)
    equal(#Crafts.search(n.clients["raider-realm"], "Needle", nil, NOW + 240), 18)
end)

test("a transport throttle delays the advertisement retry for ten seconds", function()
    local n = network({Owner = false})
    local owner = n.clients["owner-realm"]
    local attempts = {}
    for time = 0, 140 do
        local clock = time / 2
        Crafts.tick(owner, clock, NOW + math.floor(clock), false, function()
            attempts[#attempts + 1] = clock
            if #attempts == 1 then return false, "throttled" end
            return true
        end)
    end
    equal(#attempts, 2)
    equal(attempts[2] - attempts[1], 10)
end)

test("downloaded near-96 KiB books decode and hydrate with longer canonical and realm names", function()
    local recipes, dict, refs = {}, {}, {}
    local candidate = {op = "book", profession = "tailoring", character = "Alder", scanned_at = NOW, hash = "00000000", recipes = recipes}
    for i = 1, 750 do
        local recipe = {recipe_name = string.format("Recipe-%04d-%s", i, string.rep("a", 85)), recipe_id = i}
        recipes[#recipes + 1] = recipe
        if Crafts.operation_bytes(candidate) > Crafts.MAX_EVENT_BYTES then table.remove(recipes); break end
        dict[#dict + 1] = {recipe.recipe_name, "", 0, recipe.recipe_id, ""}
    end
    local function base36(n)
        local digits = "0123456789abcdefghijklmnopqrstuvwxyz"
        local out = ""
        repeat
            local r = n % 36
            out = digits:sub(r + 1, r + 1) .. out
            n = math.floor(n / 36)
        until n == 0
        return out
    end
    for i = 1, #dict do refs[i] = base36(i) end
    local hash = Crafts.hash({op = "book", profession = "tailoring", recipes = recipes})
    local decoded = assert(Crafts.decode_download({
        v = 1,
        complete = true,
        dictionary = dict,
        rows = {{"Alder Stone", "tailoring", 0, 0, 0, "", NOW, hash, 0, table.concat(refs, ",")}},
    }))
    local n = network({["Alder"] = false, Reader = false})
    local reader = n.clients["reader-realm"]
    Crafts.hydrate(reader, decoded, NOW)
    local found = Crafts.search(reader, "Recipe-0001", nil, NOW)
    equal(#found, 1)
    equal(found[1].character, "Alder")
end)

test("the download book hash is the same as Crafts.hash for any order of the refs", function()
    local dictionary = {{"Éclair", "Étoffe", 42, 0, "Étoffes"}, {"Old Bag", "Bag", 42, 19, ""}, {"Enchant Bracer", "", 0, 200, ""}}
    local hash = Crafts.hash(enchant)
    for _, refs in ipairs({"1,2,3", "3,2,1", "2,3,1", "2"}) do
        local expected = hash
        if refs == "2" then expected = Crafts.hash({op = "book", profession = "enchanting", recipes = {enchant.recipes[3]}}) end
        local download = assert(Crafts.decode_download({v = 1, complete = true, dictionary = dictionary,
            rows = {{"Offline Registered", "enchanting", 0, 0, 0, "", NOW, expected, 0, refs}}}), "refs " .. refs)
        equal(download.cache["offline registered"].enchanting.book.hash, expected)
    end
    local empty = Crafts.hash({op = "book", profession = "tailoring", recipes = {}})
    local download = assert(Crafts.decode_download({v = 1, complete = true, dictionary = {},
        rows = {{"Offline Registered", "tailoring", 0, 0, 0, "", NOW, empty, 0, ""}}}))
    equal(download.cache["offline registered"].tailoring.book.hash, empty)
    equal(Crafts.decode_download({v = 1, complete = true, dictionary = dictionary,
        rows = {{"Offline Registered", "enchanting", 0, 0, 0, "", NOW, "00000000", 0, "1,2,3"}}}), nil)
end)

test("replaying an unlearn on roster load advances own.shared timestamp", function()
    local saved = Crafts.saved()
    local sess = Crafts.new_session(saved, "Alder", "Realm", 0, NOW)
    local r = network({Alder = false}).clients["alder-realm"].roster
    Crafts.set_roster(sess, r, NOW)
    local book = assert(Crafts.observation({op = "book", profession = "tailoring", recipes = {{recipe_name = "Bolt"}}}, sess.name, NOW))
    Crafts.record_scan(sess, book)
    equal(saved.own["alder-realm"].shared["realm:tiger team"].tailoring, NOW)

    local reloaded = Crafts.new_session(saved, "Alder", "Realm", 1, NOW + 100)
    local rem = assert(Crafts.observation({op = "remove", profession = "tailoring"}, reloaded.name, NOW + 100))
    Crafts.record_scan(reloaded, rem)
    local replayed = Crafts.set_roster(reloaded, r, NOW + 100)
    equal(#replayed, 1)
    equal(saved.own["alder-realm"].shared["realm:tiger team"].tailoring, NOW + 100)
end)

test("recipe reagents are kept once per recipe ID with safe names and counts of 1 to 100", function()
    local saved = Crafts.saved({v = 1, own = {}, guilds = {}, pending = {}})
    equal(type(saved.reagents), "table")
    local flask = {
        {item_id = 8846, name = "Gromsblood", count = 30, icon = 1, quality = 1},
        {item_id = 13423, name = "Stonescale Oil", count = 10},
        {item_id = 13468, name = "Black Lotus", count = 1},
        {name = "Crystal Vial", count = 1},
    }
    assert(Crafts.reagents_needed(saved, 17635))
    assert(Crafts.record_reagents(saved, 17635, flask))
    local row = saved.reagents[17635]
    equal(#row, 4)
    equal(row[1].name, "Gromsblood")
    equal(row[1].count, 30)
    equal(row[1].item_id, 8846)
    equal(row[1].icon, nil)
    equal(row[4].item_id, nil)
    assert(not Crafts.reagents_needed(saved, 17635))

    -- A placeholder name from an uncached item is read again on the next scan.
    assert(Crafts.record_reagents(saved, 7259, {{item_id = 3357, name = "Item #3357", count = 1}}))
    assert(Crafts.reagents_needed(saved, 7259))

    -- Bad lists keep nothing.
    assert(not Crafts.record_reagents(saved, 1, {{name = "Too many", count = 101}}))
    assert(not Crafts.record_reagents(saved, 2, {{name = "Zero", count = 0}}))
    assert(not Crafts.record_reagents(saved, 3, {{name = "Bad\1Name", count = 1}}))
    assert(Crafts.record_reagents(saved, 6, {{name = "|cffff0000Red|r", count = 2}}))
    equal(saved.reagents[6][1].name, "Red")
    assert(not Crafts.record_reagents(saved, 4, {}))
    assert(not Crafts.record_reagents(saved, 0, flask))
    local thirteen = {}
    for i = 1, 13 do thirteen[i] = {name = "R" .. i, count = 1} end
    assert(not Crafts.record_reagents(saved, 5, thirteen))
    for _, id in ipairs({1, 2, 3, 4, 5}) do equal(saved.reagents[id], nil) end
end)

test("reagents do not change the observation hash, so old scans stay valid", function()
    local book = {op = "book", profession = "alchemy", recipes = {{recipe_name = "Flask of the Titans", recipe_id = 17635}}}
    local before = Crafts.hash(book)
    local saved = Crafts.saved()
    Crafts.record_reagents(saved, 17635, {{item_id = 8846, name = "Gromsblood", count = 30}})
    equal(Crafts.hash(book), before)
    local event = assert(Crafts.observation(book, "Frost-Realm", NOW))
    equal(event.hash, before)
end)

test("overview(skip_recipes=true) matches base zero counts and searches never mutate retained entries", function()
    local saved = Crafts.saved()
    local session = Crafts.new_session(saved, "Oak", "Realm", 0, NOW)
    Crafts.set_roster(session, {
        key = "realm:tiger team",
        name = "Tiger Team",
        officer = false,
        members = {
            ["oak-realm"] = {name = "Oak-Realm", officer = false, rank = 2, online = true},
        },
    }, NOW)
    assert(Crafts.record_scan(session, assert(Crafts.observation({op = "rank", profession = "blacksmithing", skill = 300, max_skill = 300}, "Oak-Realm", NOW))))
    assert(Crafts.record_scan(session, assert(Crafts.observation({op = "book", profession = "blacksmithing", recipes = {
        {recipe_name = "Lionheart Helm", recipe_id = 123, item_id = 12640, category = "Helms"},
    }}, "Oak-Realm", NOW))))
    local full = Crafts.overview(session, NOW, false)
    equal(full.total_recipes, 1)
    equal(full.counts.blacksmithing.recipes, 1)
    equal(full.counts.blacksmithing.unique_recipes, 1)

    local skipped = Crafts.overview(session, NOW, true)
    equal(skipped.total_recipes, 0)
    equal(skipped.counts.blacksmithing.recipes, 0)
    equal(skipped.counts.blacksmithing.unique_recipes, 0)
    equal(skipped.counts.blacksmithing.crafters, 1)
    equal(skipped.total_crafters, 1)

    local r1 = Crafts.grouped_recipes(session, "lionheart", nil, NOW, function() return "MainAlpha" end)
    equal(#r1, 1)
    local q1 = r1[1].quality
    local m1 = r1[1].crafters[1].main
    equal(q1, 2)
    equal(m1, "MainAlpha")

    local r2 = Crafts.grouped_recipes(session, "heart", nil, NOW, function() return "MainBeta" end)
    equal(#r2, 1)
    equal(r2[1].quality, 3)
    equal(r2[1].crafters[1].main, "MainBeta")
    -- Retained result from the first search must not be mutated in place.
    equal(r1[1].quality, q1)
    equal(r1[1].crafters[1].main, m1)
end)

test("Astra R2: subsequent non-lazy search never mutates retained lazy crafters list in place", function()
    local saved = Crafts.saved()
    local session = Crafts.new_session(saved, "Birch", "Realm", 0, NOW)
    Crafts.set_roster(session, {
        key = "realm:tiger team",
        name = "Tiger Team",
        officer = false,
        members = {
            ["birch-realm"] = {name = "Birch-Realm", officer = false, rank = 2, online = true},
            ["alder-realm"] = {name = "Alder-Realm", officer = false, rank = 2, online = false},
            ["frost-realm"] = {name = "Frost-Realm", officer = false, rank = 2, online = true},
        },
    }, NOW)
    assert(Crafts.record_scan(session, assert(Crafts.observation({op = "rank", profession = "alchemy", skill = 300, max_skill = 300}, "Birch-Realm", NOW))))
    assert(Crafts.record_scan(session, assert(Crafts.observation({op = "book", profession = "alchemy", recipes = {
        {recipe_name = "Flask of the Titans", recipe_id = 17635, item_id = 13510, category = "Flasks"},
    }}, "Birch-Realm", NOW))))
    assert(Crafts.merge(session.cache, "alder-realm", assert(Crafts.observation({op = "rank", profession = "alchemy", skill = 300, max_skill = 300}, "Alder-Realm", NOW)), "peer"))
    assert(Crafts.merge(session.cache, "alder-realm", assert(Crafts.observation({op = "book", profession = "alchemy", recipes = {
        {recipe_name = "Flask of the Titans", recipe_id = 17635, item_id = 13510, category = "Flasks"},
    }}, "Alder-Realm", NOW)), "peer"))
    assert(Crafts.merge(session.cache, "frost-realm", assert(Crafts.observation({op = "rank", profession = "alchemy", skill = 300, max_skill = 300}, "Frost-Realm", NOW)), "peer"))
    assert(Crafts.merge(session.cache, "frost-realm", assert(Crafts.observation({op = "book", profession = "alchemy", recipes = {
        {recipe_name = "Flask of the Titans", recipe_id = 17635, item_id = 13510, category = "Flasks"},
    }}, "Frost-Realm", NOW)), "peer"))

    local function names(list)
        local out = {}
        for i = 1, #list do out[i] = list[i].character end
        return table.concat(out, ",")
    end

    -- First search uses lazy_crafters = true and retains the returned group and crafters list.
    local r1 = Crafts.grouped_recipes(session, "flask", nil, NOW, nil, {lazy_crafters = true})
    equal(#r1, 1)
    local retained_group = r1[1]
    local retained_crafters = retained_group.crafters
    local before_order = names(retained_crafters)

    -- Second search sorts crafters (online first, then skill/name -> Birch,Frost,Alder).
    local r2 = Crafts.grouped_recipes(session, "flask", nil, NOW)
    equal(#r2, 1)
    equal(names(r2[1].crafters), "Birch,Frost,Alder")

    -- The retained crafters table from search 1 must remain completely untouched in place.
    equal(names(retained_crafters), before_order)
    equal(names(retained_group.crafters), before_order)
end)

test("Astra R3: two lazy searches sharing cached recipe keep search 1 crafters intact after search 2 sorts", function()
    local saved = Crafts.saved()
    local session = Crafts.new_session(saved, "Frost", "Realm", 0, NOW)
    Crafts.set_roster(session, {
        key = "realm:tiger team",
        name = "Tiger Team",
        officer = false,
        members = {
            ["frost-realm"] = {name = "Frost-Realm", officer = false, rank = 2, online = true},
            ["alder-realm"] = {name = "Alder-Realm", officer = false, rank = 2, online = false},
            ["birch-realm"] = {name = "Birch-Realm", officer = false, rank = 2, online = true},
        },
    }, NOW)
    assert(Crafts.record_scan(session, assert(Crafts.observation({op = "rank", profession = "alchemy", skill = 200, max_skill = 300}, "Frost-Realm", NOW))))
    assert(Crafts.record_scan(session, assert(Crafts.observation({op = "book", profession = "alchemy", recipes = {
        {recipe_name = "Flask of the Titans", recipe_id = 17635, item_id = 13510, category = "Flasks"},
    }}, "Frost-Realm", NOW))))
    assert(Crafts.merge(session.cache, "alder-realm", assert(Crafts.observation({op = "rank", profession = "alchemy", skill = 300, max_skill = 300}, "Alder-Realm", NOW)), "peer"))
    assert(Crafts.merge(session.cache, "alder-realm", assert(Crafts.observation({op = "book", profession = "alchemy", recipes = {
        {recipe_name = "Flask of the Titans", recipe_id = 17635, item_id = 13510, category = "Flasks"},
    }}, "Alder-Realm", NOW)), "peer"))
    assert(Crafts.merge(session.cache, "birch-realm", assert(Crafts.observation({op = "rank", profession = "alchemy", skill = 300, max_skill = 300}, "Birch-Realm", NOW)), "peer"))
    assert(Crafts.merge(session.cache, "birch-realm", assert(Crafts.observation({op = "book", profession = "alchemy", recipes = {
        {recipe_name = "Flask of the Titans", recipe_id = 17635, item_id = 13510, category = "Flasks"},
    }}, "Birch-Realm", NOW)), "peer"))

    local function names(list)
        local out = {}
        for i = 1, #list do out[i] = list[i].character end
        return table.concat(out, ",")
    end

    local r1 = Crafts.grouped_recipes(session, "flask", nil, NOW, nil, {lazy_crafters = true})
    equal(#r1, 1)
    local retained_group = r1[1]
    local retained_crafters = retained_group.crafters
    local before_order = names(retained_crafters)
    assert(before_order ~= "Birch,Frost,Alder", "initial lazy order must differ from sorted order: " .. before_order)

    local r2 = Crafts.grouped_recipes(session, "flask", nil, NOW, nil, {lazy_crafters = true})
    equal(#r2, 1)
    local sorted = Crafts.sort_group_crafters(session, r2[1])
    equal(retained_group.crafters, retained_crafters)
    equal(names(retained_crafters), before_order)
    equal(names(retained_group.crafters), before_order)
    assert(type(sorted) == "table", "sort_group_crafters must return the sorted crafters list")
    equal(names(sorted), "Birch,Frost,Alder")

    local sorted_again = Crafts.sort_group_crafters(session, r2[1])
    equal(names(sorted_again), "Birch,Frost,Alder")
    equal(names(retained_group.crafters), before_order)

    local r3 = Crafts.grouped_recipes(session, "flask", nil, NOW, nil, {lazy_crafters = true})
    equal(names(r3[1].crafters), "Birch,Frost,Alder")
    equal(names(retained_group.crafters), before_order)
end)

test("Astra R4 #4: separate into buffers keep search 1 crafters intact after search 2 sorts", function()
    local saved = Crafts.saved()
    local session = Crafts.new_session(saved, "Birch", "Realm", 0, NOW)
    Crafts.set_roster(session, {
        key = "realm:tiger team",
        name = "Tiger Team",
        officer = false,
        members = {
            ["birch-realm"] = {name = "Birch-Realm", officer = false, rank = 2, online = true},
            ["alder-realm"] = {name = "Alder-Realm", officer = false, rank = 2, online = false},
            ["frost-realm"] = {name = "Frost-Realm", officer = false, rank = 2, online = true},
        },
    }, NOW)
    assert(Crafts.record_scan(session, assert(Crafts.observation({op = "rank", profession = "alchemy", skill = 300, max_skill = 300}, "Birch-Realm", NOW))))
    assert(Crafts.record_scan(session, assert(Crafts.observation({op = "book", profession = "alchemy", recipes = {
        {recipe_name = "Flask of the Titans", recipe_id = 17635, item_id = 13510, category = "Flasks"},
    }}, "Birch-Realm", NOW))))
    assert(Crafts.merge(session.cache, "alder-realm", assert(Crafts.observation({op = "rank", profession = "alchemy", skill = 300, max_skill = 300}, "Alder-Realm", NOW)), "peer"))
    assert(Crafts.merge(session.cache, "alder-realm", assert(Crafts.observation({op = "book", profession = "alchemy", recipes = {
        {recipe_name = "Flask of the Titans", recipe_id = 17635, item_id = 13510, category = "Flasks"},
    }}, "Alder-Realm", NOW)), "peer"))
    assert(Crafts.merge(session.cache, "frost-realm", assert(Crafts.observation({op = "rank", profession = "alchemy", skill = 300, max_skill = 300}, "Frost-Realm", NOW)), "peer"))
    assert(Crafts.merge(session.cache, "frost-realm", assert(Crafts.observation({op = "book", profession = "alchemy", recipes = {
        {recipe_name = "Flask of the Titans", recipe_id = 17635, item_id = 13510, category = "Flasks"},
    }}, "Frost-Realm", NOW)), "peer"))

    local function names(list)
        local out = {}
        for i = 1, #list do out[i] = list[i].character end
        return table.concat(out, ",")
    end

    local buf1, buf2, buf3 = {}, {}, {}
    local r1 = Crafts.grouped_recipes(session, "flask", nil, NOW, nil, {lazy_crafters = true, into = buf1})
    equal(r1.n, 1)
    local retained_group = r1.rows[1]
    local retained_crafters = retained_group.crafters
    local before_order = names(retained_crafters)
    assert(before_order ~= "Birch,Frost,Alder", "initial lazy order must differ from sorted order: " .. before_order)

    local r2 = Crafts.grouped_recipes(session, "flask", nil, NOW, nil, {lazy_crafters = true, into = buf2})
    equal(r2.n, 1)
    local sorted = Crafts.sort_group_crafters(session, r2.rows[1])
    equal(names(sorted), "Birch,Frost,Alder", "sort_group_crafters returns sorted crafters")
    equal(retained_group.crafters, retained_crafters, "search 1 retained group keeps its crafters table reference")
    equal(names(retained_group.crafters), before_order, "search 1 retained group stays " .. before_order .. " after search 2 sorts")

    local r3 = Crafts.grouped_recipes(session, "flask", nil, NOW, nil, {into = buf3})
    equal(r3.n, 1)
    equal(names(r3.rows[1].crafters), "Birch,Frost,Alder", "search 3 receives sorted crafters")
    equal(names(retained_group.crafters), before_order, "search 1 retained group stays untouched after search 3")

    local orig_title = r1.rows[1].title
    local orig_recipe_name = r1.rows[1].recipe.recipe_name
    r2.rows[1].title = "MUTATED_TITLE"
    r2.rows[1].recipe.recipe_name = "MUTATED_RECIPE"
    equal(r1.rows[1].title, orig_title, "mutating search 2 title must not mutate search 1 retained group")
    equal(r1.rows[1].recipe.recipe_name, orig_recipe_name, "mutating search 2 recipe must not mutate search 1 retained recipe")
    local buf4 = {}
    local r4 = Crafts.grouped_recipes(session, "flask", nil, NOW, nil, {lazy_crafters = true, into = buf4})
    equal(r4.n, 1)
    equal(r4.rows[1].title, orig_title, "mutating search 2 title must not corrupt subsequent searches")
    equal(r4.rows[1].recipe.recipe_name, orig_recipe_name, "mutating search 2 recipe must not corrupt subsequent searches")
end)
