-- Synthetic schema 2 demo dataset for /qm demo and /qm demo raider.
-- Real SavedVariables stay untouched during demo mode.
local _, ns = ...
local Rule = (type(ns) == "table" and ns.Rule) or assert(dofile("addon/TigerQuartermaster/Rule.lua"))

local Demo = {}

function Demo.build(now)
    local ts = now or 1795651300
    local data = {
        schema = 2,
        generated_at = ts - 600,
        acked = {},
        guild = "Tiger Team",
        raid = {
            id = 9001,
            title = "Molten Core (Demo)",
            starts_at = ts - 1800,
            ends_at = ts + 5400,
        },
        characters = {
            { name = "Alder Stone", member = "Alder", member_id = "m-1", class = "WARRIOR", role = "tank", spec = "Protection", qualified = true, main = true },
            { name = "Blair Oak", member = "Blair", member_id = "m-2", class = "ROGUE", role = "dps", spec = "Combat", qualified = true, main = true },
            { name = "Casey Reed", member = "Casey", member_id = "m-3", class = "HUNTER", role = "dps", spec = "Marksmanship", qualified = true, main = true },
            { name = "Drew Vale", member = "Drew", member_id = "m-4", class = "PALADIN", role = "healer", spec = "Holy", qualified = true, main = true },
            { name = "Erin Moss", member = "Erin", member_id = "m-5", class = "ROGUE", role = "dps", spec = "Combat", qualified = false, main = true },
        },
        prized = { "Band of Accuria", "Striker's Mark", "Onslaught Girdle" },
        season = { id = 1, ledger_revision = 12 },
        ledgers = {
            ordinary = {
                { name = "Alder Stone", credit = "0/1", turn = 1 },
                { name = "Blair Oak", credit = "1/2", turn = 2 },
                { name = "Casey Reed", credit = "-1/2", turn = 3 },
                { name = "Drew Vale", credit = "0/1", turn = 4 },
                { name = "Erin Moss", credit = "0/1", turn = 5 },
            },
            prized = {
                { name = "Alder Stone", credit = "1/3", turn = 2 },
                { name = "Blair Oak", credit = "1/3", turn = 1 },
                { name = "Casey Reed", credit = "-2/3", turn = 3 },
                { name = "Drew Vale", credit = "0/1", turn = 4 },
                { name = "Erin Moss", credit = "0/1", turn = 5 },
            },
            offspec = {
                { name = "Alder Stone", credit = "0/1", turn = 1 },
                { name = "Blair Oak", credit = "0/1", turn = 2 },
                { name = "Casey Reed", credit = "0/1", turn = 3 },
                { name = "Drew Vale", credit = "0/1", turn = 4 },
                { name = "Erin Moss", credit = "0/1", turn = 5 },
            },
        },
        awards = {},
        -- Made-up officer records for the Records page of the demo.
        records = {
            {kind = "correction", member = "Dunmere", summary = "A free roll was counted as a Need win. Credit was fixed.", date = "Dec 06"},
            {kind = "bench", member = "Erin Moss", summary = "Benched for one night: no flask, no potions.", date = "Dec 04"},
            {kind = "incident", member = "Blair Oak", summary = "Pulled early on Magmadar and wiped the raid.", date = "Dec 02"},
            {kind = "incident", member = "Tavrin", summary = "Left the raid before the last boss, no warning.", date = "Nov 25"},
        },
        notes = {
            "Demo mode uses sample data. Your saved data does not change.",
            "1 name in the group has no character: Zed",
        },
    }

    local roster = {
        { name = "Alder Stone", class = "WARRIOR", online = true, zone = "Molten Core" },
        { name = "Blair Oak", class = "ROGUE", online = true, zone = "Molten Core" },
        { name = "Casey Reed", class = "HUNTER", online = true, zone = "Molten Core" },
        { name = "Drew Vale", class = "PALADIN", online = true, zone = "Molten Core" },
        { name = "Erin Moss", class = "ROGUE", online = true, zone = "Molten Core" },
        { name = "Zed", class = "MAGE", online = true, zone = "Molten Core" },
    }

    local boss = "Ragnaros"
    local items = {
        { item_id = 17063, name = "Band of Accuria", quality = 4, slot_key = "demo-ragnaros:1", multi_slot = false },
        { item_id = 19137, name = "Onslaught Girdle", quality = 4, slot_key = "demo-ragnaros:2", multi_slot = false },
        { item_id = 17074, name = "Vendorstrike", quality = 4, slot_key = "demo-ragnaros:3", multi_slot = false },
    }

    -- Drew Vale intentionally has no addon presence so the loot master can test proxy claims.
    local simulated_presence = {
        { sender = "Alder Stone", addon_version = "0.5.0", has_data = true },
        { sender = "Blair Oak", addon_version = "0.5.0", has_data = false },
        { sender = "Casey Reed", addon_version = "0.5.0", has_data = false },
        { sender = "Erin Moss", addon_version = "0.5.0", has_data = false },
    }

    -- Simulated raider answers arrive over the first few seconds of the collecting window.
    local simulated_claims = {
        { delay = 2, sender = "Blair Oak", slot_key = "demo-ragnaros:1", choice = "main", reason = "" },
        { delay = 2, sender = "Blair Oak", slot_key = "demo-ragnaros:2", choice = "pass", reason = "unusable" },
        { delay = 2, sender = "Blair Oak", slot_key = "demo-ragnaros:3", choice = "pass", reason = "unusable" },
        { delay = 4, sender = "Casey Reed", slot_key = "demo-ragnaros:1", choice = "main", reason = "" },
        { delay = 4, sender = "Casey Reed", slot_key = "demo-ragnaros:2", choice = "pass", reason = "unusable" },
        { delay = 4, sender = "Casey Reed", slot_key = "demo-ragnaros:3", choice = "pass", reason = "" },
        { delay = 6, sender = "Erin Moss", slot_key = "demo-ragnaros:1", choice = "main", reason = "" },
        { delay = 6, sender = "Erin Moss", slot_key = "demo-ragnaros:2", choice = "pass", reason = "unusable" },
        { delay = 6, sender = "Erin Moss", slot_key = "demo-ragnaros:3", choice = "pass", reason = "unusable" },
        { delay = 8, sender = "Alder Stone", slot_key = "demo-ragnaros:1", choice = "main", reason = "" },
        { delay = 1, sender = "Alder Stone", slot_key = "demo-ragnaros:2", choice = "main", reason = "" },
        { delay = 8, sender = "Alder Stone", slot_key = "demo-ragnaros:3", choice = "pass", reason = "" },
    }

    return {
        data = data,
        roster = roster,
        boss = boss,
        items = items,
        batch_id = "demo-ragnaros",
        self_name = "Alder Stone",
        simulated_presence = simulated_presence,
        simulated_claims = simulated_claims,
    }
end

-- Made-up loot lists for the Standings, History and Records pages of /qm demo. The shape is the one of LedgerData.lua
-- (addon/SYNC.md). The names are invented. The item ids are real Classic items. This table is never saved and never
-- replaces the real LedgerData: Main.lua reads it only while a demo runs.
local function ledger_row(id, position, name, class, credit, dec, turn, wins, qualified, is_new)
    return {member_id = id, position = position, name = name, class = class, display_name = name, credit = credit,
        credit_dec = dec, turn = turn, wins = wins, qualified = qualified, new = is_new}
end

local function claimant(id, name, class, claim, credit, turn, in_group, reason)
    return {member_id = id, name = name, class = class, claim = claim, credit_before = credit, turn_before = turn,
        in_group = in_group, reason = reason}
end

function Demo.ledger(now)
    local ts = now or 1795651300
    local H = 3600
    local function award(id, ago, raid, boss, item_id, item_name, quality, winner_id, winner, class, kind, ledger, group, n, change, dec, reason, claimants)
        return {id = id, at = ts - ago, raid = raid, boss = boss, item_id = item_id, item_name = item_name, quality = quality, winner_id = winner_id,
            winner = winner, winner_class = class, kind = kind, ledger = ledger, group = group, n = n, change = change, change_dec = dec,
            reason = reason, claimants = claimants or {}}
    end
    return {
        schema = 1,
        generated_at = ts - 720,
        season = {name = "Demo season"},
        prized_items = 4,
        you = "m-1",
        ledgers = {
            ordinary = {
                ledger_row("m-2", 1, "Blair Oak", "ROGUE", "+4/3", 1.3333, 3, 0, true, false),
                ledger_row("m-4", 2, "Drew Vale", "PALADIN", "+1", 1, 1, 0, true, false),
                ledger_row("m-6", 3, "Emberlash", "MAGE", "+5/6", 0.8333, 6, 0, false, false),
                ledger_row("m-1", 4, "Alder Stone", "WARRIOR", "+1/2", 0.5, 4, 1, true, false),
                ledger_row("m-3", 5, "Casey Reed", "HUNTER", "+1/2", 0.5, 8, 0, true, false),
                ledger_row("m-7", 6, "Quillfen", "HUNTER", "+1/3", 0.3333, 5, 1, true, false),
                ledger_row("m-8", 7, "Dunmere", "PRIEST", "0", 0, 2, 0, true, false),
                ledger_row("m-9", 8, "Pellamine", "WARLOCK", "-1/4", -0.25, 9, 0, true, false),
                ledger_row("m-10", 9, "Tavrin", "SHAMAN", "-3/4", -0.75, 7, 0, true, false),
                ledger_row("m-5", 10, "Erin Moss", "ROGUE", "0", 0, 10, 0, false, true),
            },
            prized = {
                ledger_row("m-4", 1, "Drew Vale", "PALADIN", "+3/4", 0.75, 2, 1, true, false),
                ledger_row("m-6", 2, "Emberlash", "MAGE", "+1/4", 0.25, 6, 0, false, false),
                ledger_row("m-1", 3, "Alder Stone", "WARRIOR", "+1/4", 0.25, 7, 0, true, false),
                ledger_row("m-3", 4, "Casey Reed", "HUNTER", "-1/4", -0.25, 9, 0, true, false),
                ledger_row("m-5", 5, "Erin Moss", "ROGUE", "0", 0, 10, 0, false, true),
            },
            offspec = {
                ledger_row("m-8", 1, "Dunmere", "PRIEST", "+1/2", 0.5, 3, 2, true, false),
                ledger_row("m-1", 2, "Alder Stone", "WARRIOR", "0", 0, 1, 0, true, false),
                ledger_row("m-10", 3, "Tavrin", "SHAMAN", "-1/2", -0.5, 4, 0, true, false),
            },
        },
        awards = {
            award("a12", 1 * H, "Blackwing Lair", "Broodlord Lashlayer", 16964, "Gauntlets of Wrath", 4, "m-4", "Drew Vale", "PALADIN", "prized", "prized",
                "Qualified main spec", 3, "-2/3", -0.6667, "highest credit", {
                    claimant("m-4", "Drew Vale", "PALADIN", "main", "+3/4", 2, true, "highest credit"),
                    claimant("m-1", "Alder Stone", "WARRIOR", "main", "+1/4", 7, true, "lower credit"),
                    claimant("m-3", "Casey Reed", "HUNTER", "main", "-1/4", 9, true, "lower credit"),
                    claimant("m-6", "Emberlash", "MAGE", "main", "+1/4", 6, false, "Recruit: a qualified member claimed."),
                }),
            award("a11", 1 * H + 100, "Blackwing Lair", "Broodlord Lashlayer", 18821, "Quick Strike Ring", 4, "m-6", "Emberlash", "MAGE", "need", "ordinary",
                "Main spec", 1, nil, nil, "only claimant", {claimant("m-6", "Emberlash", "MAGE", "main", "+5/6", 6, true, "only claimant")}),
            award("a10", 1 * H + 200, "Blackwing Lair", "Vaelastrasz the Corrupt", 19137, "Onslaught Girdle", 4, "m-8", "Dunmere", "PRIEST", "offspec", "offspec",
                "Offspec", 2, "-1/2", -0.5, "highest credit", {
                    claimant("m-8", "Dunmere", "PRIEST", "offspec", "+1/2", 3, true, "highest credit"),
                    claimant("m-10", "Tavrin", "SHAMAN", "offspec", "-1/2", 4, true, "lower credit"),
                    claimant("m-9", "Pellamine", "WARLOCK", "pass", "-1/4", 9, false, "Passed."),
                }),
            award("a9", 1 * H + 300, "Blackwing Lair", "Razorgore the Untamed", 16918, "Netherwind Bindings", 4, "m-2", "Blair Oak", "ROGUE", "free", nil,
                nil, 0, nil, nil, nil, {}),
            award("a8", 26 * H, "Molten Core", "Ragnaros", 19406, "Drake Fang Talisman", 4, "m-1", "Alder Stone", "WARRIOR", "need", "ordinary",
                "Main spec", 3, "-2/3", -0.6667, "equal credit, earlier turn", {
                    claimant("m-7", "Quillfen", "HUNTER", "main", "+1/3", 5, true, "lower credit"),
                    claimant("m-1", "Alder Stone", "WARRIOR", "main", "+1/2", 4, true, "equal credit, earlier turn"),
                    claimant("m-3", "Casey Reed", "HUNTER", "main", "+1/2", 8, true, "equal credit, later turn"),
                }),
            award("a7", 26 * H + 100, "Molten Core", "Ragnaros", 17063, "Band of Accuria", 4, "m-4", "Drew Vale", "PALADIN", "prized", "prized",
                "Qualified main spec", 1, nil, nil, "only claimant", {
                    claimant("m-4", "Drew Vale", "PALADIN", "main", "+1/2", 2, true, "only claimant"),
                    claimant("m-5", "Erin Moss", "ROGUE", "main", "0", 10, false, "Recruit: a qualified member claimed."),
                }),
            award("a6", 26 * H + 200, "Molten Core", "Majordomo Executus", 18814, "Choker of the Fire Lord", 4, "m-3", "Casey Reed", "HUNTER", "assigned", nil,
                nil, 0, nil, nil, nil, {}),
            award("a5", 26 * H + 300, "Molten Core", "Golemagg the Incinerator", 17063, "Band of Accuria", 4, "m-2", "Blair Oak", "ROGUE", "prized", "prized",
                "Qualified main spec", 1, nil, nil, "only claimant", {claimant("m-2", "Blair Oak", "ROGUE", "main", "+1/2", 1, true, "only claimant")}),
            award("a4", 50 * H, "Molten Core", "Gehennas", 18821, "Quick Strike Ring", 4, "m-7", "Quillfen", "HUNTER", "need", "ordinary",
                "Main spec", 2, "-1/2", -0.5, "highest credit", {
                    claimant("m-7", "Quillfen", "HUNTER", "main", "+1/3", 5, true, "highest credit"),
                    claimant("m-8", "Dunmere", "PRIEST", "main", "0", 2, true, "lower credit"),
                }),
            award("a3", 50 * H + 100, "Molten Core", "Magmadar", 16918, "Netherwind Bindings", 3, "m-8", "Dunmere", "PRIEST", "free", nil,
                nil, 0, nil, nil, nil, {}),
            award("a2", 74 * H, "Onyxia's Lair", "Onyxia", 16964, "Gauntlets of Wrath", 4, "m-9", "Pellamine", "WARLOCK", "need", "ordinary",
                "Main spec", 1, nil, nil, "only claimant", {claimant("m-9", "Pellamine", "WARLOCK", "main", "-1/4", 9, true, "only claimant")}),
            award("a1", 74 * H + 100, "Onyxia's Lair", "Onyxia", 19137, "Onslaught Girdle", 4, "m-8", "Dunmere", "PRIEST", "offspec", "offspec",
                "Offspec", 2, "-1/2", -0.5, "highest credit", {
                    claimant("m-8", "Dunmere", "PRIEST", "offspec", "+1/2", 3, true, "highest credit"),
                    claimant("m-1", "Alder Stone", "WARRIOR", "offspec", "0", 1, true, "lower credit"),
                }),
        },
        awards_total = 12,
    }
end

-- Synthetic raider demo batch for /qm demo raider so any player can practice claiming.
function Demo.build_raider(now, player_class)
    local ts = now or 1795651300
    local cls = (type(player_class) == "string" and player_class ~= "") and player_class or "WARRIOR"
    local items = {
        {
            slot_key = "demo-raider:1",
            item_id = 17063,
            name = "Band of Accuria",
            quality = 4,
            prized = true,
            item_info = { equip_loc = "INVTYPE_FINGER", item_type = "Armor", item_sub_type = "Miscellaneous" },
        },
        {
            slot_key = "demo-raider:2",
            item_id = 18821,
            name = "Quick Strike Ring",
            quality = 4,
            prized = false,
            item_info = { equip_loc = "INVTYPE_FINGER", item_type = "Armor", item_sub_type = "Miscellaneous" },
        },
        {
            slot_key = "demo-raider:3",
            item_id = 19137,
            name = "Onslaught Girdle",
            quality = 4,
            prized = false,
            item_info = { equip_loc = "INVTYPE_WAIST", item_type = "Armor", item_sub_type = "Plate" },
        },
    }
    return {
        leader = "Alder Stone",
        player_class = cls,
        awards = {
            {winner = "Blair Oak"},
            {winner = "Casey Reed", contested = true, claimants = {
                {name = "Casey Reed", included = true, credit_after = "0", turn_after = 11},
                {name = "Alder Stone", included = true, credit_after = "1", turn_after = 4},
            }},
            {winner = "Alder Stone"},
        },
        open_msg = {
            kind = "open",
            batch_id = "demo-raider",
            boss = "Ragnaros (Demo)",
            window_sec = 30,
            opened_at = ts,
            items = items,
        },
    }
end

function Demo.strategies(player)
    local name = type(player) == "string" and player ~= "" and player:gsub("|", "||") or "Player"
    local roster = Demo.build().roster
    local function sample(id, night, boss, location)
        return {
            id = id, night = night, boss = boss, boss_key = boss:lower(),
            summary = "Demo strategy for " .. location .. ". Tanks face the boss away from the raid. Spread 10 yards for the fire.",
            phases = {
                {name = "Phase 1: pull to 50%", lines = {
                    "{skull} Alder Stone tanks the boss at the north wall.",
                    "{cross} Blair Oak picks up the adds when they spawn.",
                    name .. " stands at {diamond} and decurses group 3.",
                    "Casey Reed and Drew Vale interrupt the Shadow Bolt Volley in turn.",
                }},
                {name = "Phase 2: below 50%", lines = {
                    "Everyone moves to {square}. Do not stand in the green pools.",
                    name .. " moves from {square} to {triangle} when the boss casts Fear.",
                    "Erin Moss uses Fear Ward on Alder Stone before each Fear.",
                }},
            },
            cooldowns = {
                {when = "Pull", player = "Drew Vale", ability = "Power Infusion"},
                {when = "0:08", player = name, ability = "Innervate"},
                {when = "0:20", player = "Casey Reed", ability = "Tranquility"},
                {when = "Phase 2: below 50%", player = name, ability = "Rebirth"},
            },
            pull_check = {buffs = {"Power Word: Fortitude", "Mark of the Wild", "Arcane Intellect"},
                consumables = {"Flask", "Greater Shadow Protection Potion"},
                resistances = {{school = "shadow", min = 100}}, min_durability_pct = 80},
            confirmed_at = "2026-12-03T20:00:00.000Z",
        }
    end
    return {nights = {{key = "wednesday", label = "Wednesday"}, {key = "sunday", label = "Sunday"}},
        my_nights = {}, roster = roster, strategies = {
            sample(1, "wednesday", "Bandalar", "Hyjal Summit"),
            sample(2, "sunday", "Deepscar Matriarch", "Barrow Deeps"),
        }}
end

local function copy_table(source)
    local copy = {}
    for key, value in pairs(source or {}) do copy[key] = value end
    return copy
end

function Demo.add_session_members(data, roster)
    local present = {}
    for _, character in ipairs(data.characters) do
        present[Rule.lower_trim(character.name)] = true
    end
    for _, member in ipairs(roster) do
        local key = Rule.lower_trim(member.name)
        if not present[key] then
            local i = #data.characters + 1
            data.characters[i] = { name = member.name, class = member.class, main = true }
            for _, ledger in pairs(data.ledgers) do
                ledger[i] = { name = member.name, credit = "0/1", turn = i }
            end
            present[key] = true
        end
    end
end

function Demo.build_session_data(now, roster, existing_data, title)
    local data = {
        schema = 2,
        generated_at = now,
        raid = { id = 9001, title = title, starts_at = now - 1, ends_at = now + 5400 },
    }
    if Rule.validate_data(existing_data) and existing_data.schema ~= nil then
        data.characters = copy_table(existing_data.characters)
        data.ledgers = copy_table(existing_data.ledgers)
        data.prized = copy_table(existing_data.prized)
        data.season = existing_data.season
        data.next_turns = existing_data.next_turns
        return data
    end

    data.characters = {}
    data.season = { id = 1, ledger_revision = 0 }
    data.ledgers = { ordinary = {}, prized = {}, offspec = {} }
    Demo.add_session_members(data, roster)
    return data
end

function Demo.build_live_test(now, roster, existing_data)
    local boss = "Dry Run (Test)"
    return {
        data = Demo.build_session_data(now, roster, existing_data, boss),
        boss = boss,
        items = Demo.build_raider(now).open_msg.items,
    }
end

function Demo.pages(now, api)
    local Calendar = ns.Calendar
    local self = "Alderstone"
    local today = api.date and api.date("%Y-%m-%d", now)
    if not today or not today:match("^%d%d%d%d%-%d%d%-%d%d$") then today = "2026-11-26" end
    local calendar = {
        has_data = true, generated_at = now, linked = true,
        can_create = {"raid", "dungeon", "battleground", "general"},
        events = {}, signup_open = {}, pending = {}, pending_count = 0,
        away = {{id = "demo-away", from = Calendar.add_days(today, 9), to = Calendar.add_days(today, 10), reason = "work"}},
    }
    local roster = {
        tank = {{"Thornmantle", "warrior"}, {"Bramblevault", "druid"}},
        healer = {{"Drewvale", "paladin"}, {"Fennwillow", "priest"}, {"Mosswick", "druid"}},
        dps = {{"Blairoak", "rogue", "melee"}, {"Caseyreed", "hunter", "ranged"},
            {"Duskfen", "warlock", "ranged"}, {"Fernash", "mage", "ranged"}, {"Pinemarsh", "warrior", "melee"}},
    }
    for i, entry in ipairs({
        {2, "raid", "Upper Karazhan", 19, 0, 3, "full"},
        {4, "dungeon", "Scholomance", 18, 30, 2},
        {5, "raid", "Zul’Gurub", 20, 0, 2, "signed"},
        {7, "battleground", "Warsong Gulch", 21, 0, 2},
        {11, "raid", "Hyjal Summit", 19, 0, 3, "notes"},
        {13, "dungeon", "Stratholme", 18, 30, 2, "cancelled"},
        {16, "dungeon", "Blackrock Depths", 18, 30, 2},
        {19, "raid", "Emerald Sanctum", 20, 0, 3},
    }) do
        local days, kind, title, hour, minute, hours, sample = unpack(entry)
        local day = Calendar.add_days(today, days)
        local year, month, date = day:match("^(%d+)%-(%d+)%-(%d+)$")
        local starts = api.time({year = tonumber(year), month = tonumber(month), day = tonumber(date),
            hour = hour, min = minute, sec = 0})
        local clock = string.format("%02d:%02d", hour, minute)
        local cancelled = sample == "cancelled"
        local event = {
            id = "demo-event-" .. i, version = 1, kind = kind, title = title, starts_at = starts,
            ends_at = starts + hours * 3600, signup_closes_at = starts, day = day,
            local_date = day, local_time = clock, status = cancelled and "cancelled" or "published",
            can_edit = not cancelled, can_cancel = not cancelled, mine_organizer = not cancelled,
            capacity = kind == "dungeon" and 5 or 10, options = {},
            notes = sample == "notes" and "Bring fire resist for Rage Winterchill." or "",
        }
        local roles = kind == "battleground" and {{"join", "Join", 10}} or
            {{"tank", "Tank", kind == "raid" and 2 or 1}, {"healer", "Healer", kind == "raid" and 3 or 1},
                {"dps", "DPS", kind == "raid" and 5 or 3}}
        for _, role in ipairs(roles) do
            local rows = {}
            if sample == "full" or (sample == "signed" and role[1] == "tank") then
                local count = sample == "full" and role[3] or 1
                for n = 1, count do
                    local member = sample == "signed" and {self, "warrior"} or roster[role[1]][n]
                    rows[n] = {name = member[1], class = member[2], seat = member[3], seq = n}
                end
            end
            event.options[#event.options + 1] = {id = role[1], label = role[2], capacity = role[3], allowed = true,
                confirmed_count = #rows, confirmed_rows = rows, waiting_count = 0}
        end
        if sample == "signed" then event.mine = {option = "tank", status = "confirmed"} end
        calendar.events[i] = event
        calendar.signup_open[event.id] = not cancelled
    end

    local crafts = {key = self:lower(), own = {scans = {}}, cache = {}, roster = {members = {}}, in_guild = true}
    local characters, member_ids, recipes = {}, {}, {}
    local materials = {
        silk = {4305, "Bolt of Silk Cloth"}, blue = {6260, "Blue Dye"}, fine = {2321, "Fine Thread"},
        runecloth = {14048, "Bolt of Runecloth"}, rugged = {8170, "Rugged Leather"}, thread = {14341, "Rune Thread"},
        mageweave = {4339, "Bolt of Mageweave"}, heavy = {4234, "Heavy Leather"}, silken = {4291, "Silken Thread"},
        linen = {2996, "Bolt of Linen Cloth"}, coarse = {2320, "Coarse Thread"}, bleach = {2324, "Bleach"},
        wool = {2997, "Bolt of Woolen Cloth"}, fire = {7068, "Elemental Fire"}, dreamfoil = {13463, "Dreamfoil"},
        crystal = {8925, "Crystal Vial"}, plague = {13466, "Plaguebloom"}, sage = {13465, "Mountain Silversage"},
        vial = {3371, "Empty Vial"}, leaded = {3372, "Leaded Vial"}, peacebloom = {2447, "Peacebloom"},
        silverleaf = {765, "Silverleaf"}, briarthorn = {2450, "Briarthorn"}, swiftthistle = {2452, "Swiftthistle"},
        kingsblood = {3356, "Kingsblood"}, liferoot = {3357, "Liferoot"}, sungrass = {8838, "Sungrass"},
        sansam = {13464, "Golden Sansam"},
        thorium = {12359, "Thorium Bar"}, dense = {12644, "Dense Grinding Stone"}, arcanite = {12360, "Arcanite Bar"},
        copper = {2840, "Copper Bar"},
        rough = {2835, "Rough Stone"}, stone = {7912, "Solid Stone"},
        steel = {3859, "Steel Bar"}, flux = {3466, "Strong Flux"},
        silver = {2842, "Silver Bar"}, gold = {3577, "Gold Bar"}, medium = {2319, "Medium Leather"},
        light = {2318, "Light Leather"}, thick = {4304, "Thick Leather"},
        salt = {4289, "Salt"}, hide = {4232, "Medium Hide"},
        sandworm = {20424, "Sandworm Meat"}, soothing = {3713, "Soothing Spices"}, spice = {2678, "Mild Spices"},
        bear = {3173, "Bear Meat"}, wolf = {2672, "Stringy Wolf Meat"}, boar = {769, "Chunk of Boar Meat"},
        catfish = {6308, "Raw Bristle Whisker Catfish"}, snapper = {6289, "Raw Longjaw Mud Snapper"},
        redgill = {13758, "Raw Redgill"}, squid = {13755, "Winter Squid"},
        blasting = {4357, "Rough Blasting Powder"}, cloth = {2589, "Linen Cloth"}, runecloth_raw = {14047, "Runecloth"},
        bolt = {4359, "Handful of Copper Bolts"}, weak = {4364, "Coarse Blasting Powder"}, coarse_stone = {2836, "Coarse Stone"},
        dense_stone = {12365, "Dense Stone"},
        minor_heal = {118, "Minor Healing Potion"}, bruiseweed = {2453, "Bruiseweed"},
        khadgar = {3358, "Khadgar's Whisker"}, essence = {7076, "Essence of Earth"},
        rough_grind = {3470, "Rough Grinding Stone"}, coarse_grind = {3478, "Coarse Grinding Stone"},
    }
    for _, material in pairs(materials) do
        material.icon = ns.ClientAdapter.get_item_icon(api, material[1], material[2])
    end

    local professions = {
        tailoring = {
            {"Fernash", "Mosswick", "Loomvale", "Duskrindle"},
            {
                {"Azure Silk Hood", 8760, 7048, "Cloth Armor", {silk = 2, blue = 2, fine = 1}},
                {"Runecloth Bag", 18405, 14046, "Bags", {runecloth = 5, rugged = 2, thread = 1}},
                {"Linen Bag", 3755, 4238, "Bags", {linen = 3, coarse = 3}},
                {"Woolen Bag", 3757, 4240, "Bags", {wool = 3, fine = 1}},
                {"Black Mageweave Vest", 12048, 9998, "Cloth Armor", {mageweave = 2, silken = 3}},
                {"Black Mageweave Leggings", 12049, 9999, "Cloth Armor", {mageweave = 2, silken = 3}},
                {"Black Mageweave Gloves", 12053, 10003, "Cloth Armor", {mageweave = 2, heavy = 2, silken = 2}},
                {"Simple Kilt", 12046, 10047, "Cloth Armor", {linen = 4, fine = 1}},
                {"White Linen Robe", 7624, 6241, "Cloth Armor", {linen = 3, bleach = 1, coarse = 1}},
            },
        },
        alchemy = {
            {"Duskfen", "Mistbriar", "Reedshade", "Flaskfern"},
            {
                {"Greater Fire Protection Potion", 17574, 13457, "Potions", {fire = 1, dreamfoil = 1, crystal = 1}},
                {"Elixir of the Mongoose", 17571, 13452, "Elixirs", {plague = 2, sage = 2, crystal = 1}},
                {"Minor Healing Potion", 2330, 118, "Potions", {peacebloom = 1, silverleaf = 1, vial = 1}},
                {"Lesser Healing Potion", 2337, 858, "Potions", {briarthorn = 1, minor_heal = 1}},
                {"Healing Potion", 3447, 929, "Potions", {briarthorn = 1, bruiseweed = 1, leaded = 1}},
                {"Greater Healing Potion", 7181, 1710, "Potions", {liferoot = 1, kingsblood = 1, leaded = 1}},
                {"Superior Healing Potion", 11457, 3928, "Potions", {sungrass = 1, khadgar = 1, crystal = 1}},
                {"Major Healing Potion", 17556, 13446, "Potions", {sansam = 2, sage = 1, crystal = 1}},
                {"Swiftness Potion", 2335, 2459, "Potions", {swiftthistle = 1, briarthorn = 1, vial = 1}},
            },
        },
        blacksmithing = {
            {"Bramblevault", "Pinemarsh", "Anvilbark", "Cindermere"},
            {
                {"Thorium Shield Spike", 16651, 12645, "Weapon Mods", {thorium = 4, dense = 4, essence = 1}},
                {"Arcanite Rod", 20201, 16206, "Trade Goods", {arcanite = 3, dense = 1}},
                {"Copper Bracers", 2663, 2853, "Mail Armor", {copper = 2}},
                {"Copper Chain Belt", 2661, 2851, "Mail Armor", {copper = 6}},
                {"Rough Sharpening Stone", 2660, 2862, "Weapon Mods", {rough = 1}},
                {"Solid Sharpening Stone", 9918, 7964, "Weapon Mods", {stone = 1}},
                {"Silver Rod", 7818, 6338, "Trade Goods", {silver = 1, rough_grind = 2}},
                {"Golden Rod", 14379, 11128, "Trade Goods", {gold = 1, coarse_grind = 2}},
                {"Steel Breastplate", 9916, 7963, "Mail Armor", {steel = 16, flux = 4}},
            },
        },
        leatherworking = {
            {"Thornmantle", "Hidelark", "Fennwillow", "Flintpaw"},
            {
                {"Heavy Leather Ball", 23190, 18662, "Miscellaneous", {heavy = 2, fine = 1}},
                {"Light Armor Kit", 2152, 2304, "Armor Kits", {light = 1}},
                {"Medium Armor Kit", 2165, 2313, "Armor Kits", {medium = 4, coarse = 1}},
                {"Heavy Armor Kit", 3780, 4265, "Armor Kits", {heavy = 5, fine = 1}},
                {"Thick Armor Kit", 10487, 8173, "Armor Kits", {thick = 5, silken = 1}},
                {"Rugged Armor Kit", 19058, 15564, "Armor Kits", {rugged = 5}},
                {"Embossed Leather Gloves", 3756, 4239, "Leather Armor", {light = 3, coarse = 2}},
                {"Handstitched Leather Bracers", 9059, 7277, "Leather Armor", {light = 2, coarse = 3}},
                {"Cured Medium Hide", 3817, 4233, "Materials", {hide = 1, salt = 1}},
            },
        },
        cooking = {
            {self, "Nettlepan", "Sootberry", "Emberroot"},
            {
                {"Smoked Desert Dumplings", 24801, 20452, "Food", {sandworm = 1, soothing = 1}},
                {"Charred Wolf Meat", 2538, 2679, "Food", {wolf = 1}},
                {"Roasted Boar Meat", 2540, 2681, "Food", {boar = 1}},
                {"Spiced Wolf Meat", 2539, 2680, "Food", {wolf = 1, spice = 1}},
                {"Smoked Bear Meat", 8607, 6890, "Food", {bear = 1}},
                {"Longjaw Mud Snapper", 7753, 4592, "Food", {snapper = 1}},
                {"Bristle Whisker Catfish", 7755, 4593, "Food", {catfish = 1}},
                {"Filet of Redgill", 18241, 13930, "Food", {redgill = 1}},
                {"Grilled Squid", 18240, 13928, "Food", {squid = 1, soothing = 1}},
            },
        },
        engineering = {
            {"Cogwillow", "Tinkermoss", "Sparksedge", "Gearwisp"},
            {
                {"Rough Blasting Powder", 3918, 4357, "Parts", {rough = 1}},
                {"Handful of Copper Bolts", 3922, 4359, "Parts", {copper = 1}},
                {"Rough Dynamite", 3919, 4358, "Explosives", {blasting = 2, cloth = 1}},
                {"Rough Copper Bomb", 3923, 4360, "Explosives", {copper = 1, bolt = 1, blasting = 2, cloth = 1}},
                {"Coarse Blasting Powder", 3929, 4364, "Parts", {coarse_stone = 1}},
                {"Coarse Dynamite", 3931, 4365, "Explosives", {weak = 3, cloth = 1}},
                {"Solid Blasting Powder", 12585, 10505, "Parts", {stone = 2}},
                {"Dense Blasting Powder", 19788, 15992, "Parts", {dense_stone = 2}},
                {"Thorium Widget", 19791, 15994, "Parts", {thorium = 3, runecloth_raw = 1}},
            },
        },
    }

    local recipe_crafters = {{1}, {2}, {3, 4}, {4}, {1, 2}, {3}, {2, 3}, {4}, {1, 4}}
    for profession, section in pairs(professions) do
        local names, entries = section[1], section[2]
        local books = {{}, {}, {}, {}}
        for i, entry in ipairs(entries) do
            local name, recipe_id, item_id, category = entry[1], entry[2], entry[3], entry[4]
            local recipe = {recipe_name = name, item_name = name, recipe_id = recipe_id, item_id = item_id, category = category, reagents = {}}
            for key, count in pairs(entry[5]) do
                local material = materials[key]
                recipe.reagents[#recipe.reagents + 1] = {item_id = material[1], name = material[2], icon = material.icon, count = count}
            end
            table.sort(recipe.reagents, function(a, b) return a.name < b.name end)
            recipes[recipe_id] = recipe
            for _, crafter in ipairs(recipe_crafters[i]) do
                local book = books[crafter]
                book[#book + 1] = recipe
            end
        end
        for i, name in ipairs(names) do
            local owner = name:lower()
            local member_id = string.format("100000000000000%02d", #characters + 1)
            characters[#characters + 1] = {name = name, member_id = member_id, main = true}
            member_ids[name] = member_id
            local rows = {[profession] = {
                rank = {character = name, skill = 305 - i * 5, max_skill = 300, scanned_at = now},
                book = {character = name, scanned_at = now, recipes = books[i]},
            }}
            if owner == crafts.key then crafts.own.scans[owner] = rows else crafts.cache[owner] = rows end
            crafts.roster.members[owner] = {name = name, online = i % 2 == 1}
        end
    end

    local orders = {binding_id = "demo", queue = {}, snapshot = {refreshed_at = now, available = {}, requested = {}, mine = {}}}
    for i, entry in ipairs({
        {"requested", "alchemy", 17574, "open", "have", 26, 5},
        {"requested", "tailoring", 8760, "claimed", "partial", 7, 1, "Fernash"},
        {"requested", "blacksmithing", 16651, "ready", "none", 52, 1, "Bramblevault"},
        {"available", "alchemy", 17571, "open", "partial", 6, 5, nil, "I have the Plaguebloom."},
        {"available", "blacksmithing", 20201, "open", "none", 50, 1},
        {"mine", "cooking", 24801, "claimed", "none", 18, 10, self},
        {"available", "tailoring", 18405, "open", "have", 28, 2},
        {"available", "leatherworking", 23190, "open", "have", 12, 1},
        {"mine", "cooking", 18240, "ready", "have", 30, 8, self},
    }) do
        local scope, profession, recipe_id, state, provided, hours, quantity, crafter, note = unpack(entry, 1, 9)
        local recipe = recipes[recipe_id]
        local row = {order_id = "demo-order-" .. i, profession = profession, recipe_name = recipe.recipe_name,
            item_name = recipe.item_name, item_id = recipe.item_id, recipe_id = recipe_id, reagents = recipe.reagents,
            state = state, requester_name = scope == "requested" and self or "Drewvale",
            quantity = quantity, materials = provided, expires_at = now + hours * 3600 + 300, note = note}
        if crafter then row.crafter_id, row.crafter_name = member_ids[crafter], crafter end
        table.insert(orders.snapshot[scope], row)
    end
    return {calendar = calendar, crafts = crafts, orders = orders, orders_data = {characters = characters}}
end

if type(ns) == "table" then ns.Demo = Demo end
return Demo
