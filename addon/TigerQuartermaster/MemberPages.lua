local _, ns = ...
local Client, Courier = ns.ClientAdapter, ns.Courier
local Pages = {}
ns.MemberPages = Pages

local function value(n)
    return n == nil and "?" or tostring(n)
end

local function cap_word(str)
    if type(str) ~= "string" or str == "" then return "" end
    return str:sub(1, 1):upper() .. str:sub(2)
end

local function format_spec(str)
    if type(str) ~= "string" then return value(nil) end
    local parts = {}
    for word in str:gmatch("[^%s_%-]+") do
        parts[#parts + 1] = word:sub(1, 1):upper() .. word:sub(2):lower()
    end
    if #parts == 0 then return value(nil) end
    return table.concat(parts, " ")
end

local function money(copper)
    local ui = ns.UI
    if ui and ui.format_money then return ui.format_money(copper) end
    return copper == nil and "?" or (tostring(copper) .. "c")
end

local function exact_money(copper)
    if type(copper) ~= "number" then return "?" end
    local neg = copper < 0
    local n = math.floor(math.abs(copper) + 0.5)
    local g = math.floor(n / 10000)
    local s = math.floor((n % 10000) / 100)
    local c = n % 100
    local out
    if g > 0 then
        if c > 0 then
            out = g .. "g " .. s .. "s " .. c .. "c"
        elseif s > 0 then
            out = g .. "g " .. s .. "s"
        else
            out = g .. "g"
        end
    elseif s > 0 then
        out = c > 0 and (s .. "s " .. c .. "c") or (s .. "s")
    else
        out = c .. "c"
    end
    return neg and ("-" .. out) or out
end

local function compact_money(copper, whole_gold_at, compact_gold_at)
    if type(copper) == "number" and whole_gold_at and math.abs(copper) >= whole_gold_at then
        local g = math.floor(math.abs(copper) / 10000 + 0.5)
        local sign = copper < 0 and "-" or ""
        if compact_gold_at and g >= compact_gold_at then
            if g < 999500 then
                return sign .. tostring(math.floor(g / 1000 + 0.5)) .. "kg"
            elseif g < 999500000 then
                return sign .. tostring(math.floor(g / 1000000 + 0.5)) .. "mg"
            elseif g < 999500000000 then
                return sign .. tostring(math.floor(g / 1000000000 + 0.5)) .. "bg"
            end
            return sign .. "999bg+"
        end
        return sign .. tostring(g) .. "g"
    end
    return money(copper)
end

local function format_count(n)
    if type(n) ~= "number" then return "-" end
    local v = math.max(0, math.floor(n + 0.5))
    if v < 1000 then return tostring(v) end
    if v < 9950 then
        local tenths = math.floor(v / 100 + 0.5)
        if tenths % 10 == 0 then return tostring(tenths / 10) .. "k" end
        return string.format("%.1fk", tenths / 10)
    end
    if v < 999500 then return tostring(math.floor(v / 1000 + 0.5)) .. "k" end
    if v < 9500000 then return tostring(math.floor(v / 1000000 + 0.5)) .. "m" end
    return "9m+"
end

local function format_trend(trend)
    if not trend then return "?" end
    local abs_t = math.abs(trend)
    local rounded = abs_t >= 9.95 and math.floor(abs_t + 0.5) or (math.floor(abs_t * 10 + 0.5) / 10)
    if rounded == 0 then return "0%" end
    if trend >= 999.5 then return ">999%" end
    if trend <= -999.5 then return "-999%" end
    local sign = trend > 0 and "+" or "-"
    return sign .. tostring(rounded) .. "%"
end

local function slot_label(slot)
    local ui = ns.UI
    if ui and ui.slot_name then return ui.slot_name(slot) end
    return "Slot " .. value(slot)
end

local function item_info(api, id)
    local b = Client.item_basics(api, id) or {}
    return b.name or ("Item #" .. value(id)), b.quality
end

local function receipt(db, key, add, pinned)
    local q = db[key]
    if q and q.binding_id == Courier.binding(db) and q.queue and #q.queue > 0 then
        local sub = q.last_result and ("Last reply: " .. q.last_result)
            or "Reload or log out so the Tiger app can upload."
        add(#q.queue .. " not sent yet", sub, nil, nil, false, nil,
            pinned and {kind = "notice", pinned = true} or {kind = "notice"})
    end
end

function Pages.Welcome(s, add)
    local db = s.db
    local linked = Courier.binding(db) ~= nil
    add("Tiger app", linked and "Linked" or "Link Work Orders in the Tiger app.", nil, nil, false, nil,
        {kind = "checklist", step = 1, done = linked})
    add("Share crafts", "Open each profession in the game.", "Professions",
        function() s.app.handle_action("open_crafts") end, false, nil,
        {kind = "checklist", step = 2, done = false})
    add("Check your assignment", "Read the boss strategy before the raid.", "Strategy",
        function() s.app.handle_action("open_strategy") end, false, nil,
        {kind = "checklist", step = 3, done = false})
    add("Try a loot claim", "Demo choices stay on this PC.", "Demo",
        function() s.app.handle_action("demo_raider") end, false, nil,
        {kind = "checklist", step = 4, done = false})
    add("First raid checklist", "You can reopen this anytime from Guide.", "Dismiss",
        function() db.welcome_done = true end, false, nil,
        {kind = "quiet_link"})
end

function Pages.Settings(s, add)
    local db = s.db
    local share = s:lockouts_shared()
    add("Share lockouts with guild", s.me, share and "On" or "Off", function() return s:locks(not share) end)
    add("Announce loot wins in guild chat", "Only the active loot master sends a message.", db.guild_wins == false and "Off" or "On",
        function() db.guild_wins = db.guild_wins == false end)
end

function Pages.Market(s, add)
    local feed = s.api.TigerQuartermasterMarketData or {}
    local prices, seen = {}, {}
    for _, p in ipairs(feed.items or {}) do
        if p.item_id ~= nil then prices[p.item_id] = p end
    end
    local banks = (s.api.TigerQuartermasterGuildBankData or {}).banks or {}
    local has_bank = #banks > 0
    local bank_counts = {}
    for _, bank in ipairs(banks) do
        for _, r in ipairs(bank.reagents or {}) do
            local cnt = tonumber(r.count)
            if r.item_id ~= nil and cnt and cnt > 0 then
                bank_counts[r.item_id] = (bank_counts[r.item_id] or 0) + cnt
            end
        end
    end
    local mode = s.market_mode or "all"
    local pick = s.app.strategy_pick
    local boss_rows, boss_by_id, boss_by_name, other_rows = {}, {}, {}, {}
    local seen_names = {}
    local picked_boss
    for _, boss in ipairs(ns.Strategy.list(pick and pick.night)) do
        if not pick or boss.boss_key == pick.boss_key then
            if pick then picked_boss = picked_boss or boss.boss end
            local check = boss.pull_check or {}
            local ids = {}
            for _, ref in ipairs(check.consumable_ids or {}) do ids[ref.name] = ref.item_id end
            for _, name in ipairs(check.consumables or {}) do
                local id = ids[name] or Client.item_id(s.api, name)
                local name_key = type(name) == "string" and name ~= "" and name:lower() or nil
                local existing = (id ~= nil and boss_by_id[id]) or (name_key and boss_by_name[name_key]) or nil
                if existing then
                    if id ~= nil and existing.item_id == nil then
                        existing.item_id = id
                        boss_by_id[id] = existing
                        local resolved_have = Client.item_count(s.api, id)
                        if resolved_have ~= nil then existing.have = resolved_have end
                        if prices[id] then existing.p = prices[id] end
                        if existing.quality == nil then
                            local _, q = item_info(s.api, id)
                            existing.quality = q
                        end
                    end
                    if name_key and not boss_by_name[name_key] then boss_by_name[name_key] = existing end
                    if boss.boss and not existing._boss_set[boss.boss] then
                        existing._boss_set[boss.boss] = true
                        existing.bosses[#existing.bosses + 1] = boss.boss
                        existing.boss = table.concat(existing.bosses, ", ")
                    end
                else
                    local have = Client.item_count(s.api, id or name) or 0
                    local quality
                    if id then
                        local _, q = item_info(s.api, id)
                        quality = q
                    end
                    local row = {
                        item_id = id,
                        name = name,
                        boss = boss.boss,
                        bosses = boss.boss and {boss.boss} or {},
                        _boss_set = boss.boss and {[boss.boss] = true} or {},
                        have = have,
                        quality = quality,
                        p = (id ~= nil and prices[id]) or {},
                    }
                    boss_rows[#boss_rows + 1] = row
                    if id ~= nil then boss_by_id[id] = row end
                    if name_key then boss_by_name[name_key] = row end
                end
                if id ~= nil then seen[id] = true end
                if name_key then seen_names[name_key] = true end
            end
        end
    end
    for _, p in ipairs(feed.items or {}) do
        local name, quality
        if p.item_id ~= nil then
            local b = Client.item_basics(s.api, p.item_id) or {}
            name, quality = b.name, b.quality
        end
        local fallback_name = (type(p.item_name) == "string" and p.item_name ~= "" and p.item_name)
            or (type(p.name) == "string" and p.name ~= "" and p.name) or nil
        if type(name) ~= "string" or name == "" then
            name = fallback_name or (p.item_id ~= nil and ("Item #" .. value(p.item_id)) or "Item ?")
        end
        local name_low = type(name) == "string" and name ~= "" and name:lower() or nil
        local fallback_low = fallback_name and fallback_name:lower() or nil
        local dup_by_id = p.item_id ~= nil and seen[p.item_id]
        local dup_by_name = (name_low and seen_names[name_low]) or (fallback_low and seen_names[fallback_low])
        if not dup_by_id and dup_by_name then
            local matched = (name_low and boss_by_name[name_low]) or (fallback_low and boss_by_name[fallback_low])
            if matched then
                if matched.item_id == nil and p.item_id ~= nil then
                    matched.item_id = p.item_id
                    boss_by_id[p.item_id] = matched
                    seen[p.item_id] = true
                    local resolved_have = Client.item_count(s.api, p.item_id)
                    if resolved_have ~= nil then matched.have = resolved_have end
                    if matched.quality == nil then matched.quality = quality end
                end
                if matched.p == nil or (matched.p.buyout == nil and matched.p.craft_cost == nil) then
                    matched.p = p
                end
            end
        elseif not dup_by_id then
            local have = Client.item_count(s.api, p.item_id or name) or 0
            other_rows[#other_rows + 1] = {
                item_id = p.item_id,
                name = name,
                have = have,
                quality = quality,
                p = p,
            }
        end
    end
    local boss_total, in_bags_n = #boss_rows, 0
    for _, row in ipairs(boss_rows) do
        if (row.have or 0) > 0 then in_bags_n = in_bags_n + 1 end
    end
    local de_rows = feed.disenchant or {}
    if #boss_rows == 0 and #other_rows == 0 and #de_rows == 0 then return end

    local hero_fig = boss_total > 0 and (in_bags_n .. " of " .. boss_total) or tostring(#other_rows)
    local hero_lbl
    if boss_total > 0 then
        hero_lbl = picked_boss and ("in your bags for " .. picked_boss) or "raid consumables in your bags"
    else
        hero_lbl = "tracked items"
    end
    local boss_filter_lbl = pick ~= nil and "For this boss" or "Raid list"
    local function set_mode(next_mode)
        s.market_mode = next_mode
        if s.desk then
            if s.desk.stop_drag then s.desk:stop_drag() end
            s.desk.offset = 0
            s.desk._page_stack = {}
            s.desk._page_key = nil
        end
        return true
    end
    add(hero_fig .. " " .. hero_lbl, "", nil, nil, false, nil, {
        kind = "hero",
        pinned = true,
        figure = hero_fig,
        label = hero_lbl,
        toggles = {
            {label = "All", active = mode == "all", action = function() return set_mode("all") end},
            {label = boss_filter_lbl, active = mode == "boss", action = function() return set_mode("boss") end},
            {label = "Disenchant", active = mode == "de", action = function() return set_mode("de") end},
        },
    })

    local my_bank_tbl = type(s.db) == "table" and type(s.db.local_inventory) == "table"
        and type(s.db.local_inventory[s.me]) == "table" and type(s.db.local_inventory[s.me].bank) == "table"
        and s.db.local_inventory[s.me].bank or nil

    local function emit_price(entry)
        local p = entry.p
        local has_buy = p and type(p.buyout) == "number"
        local has_craft = p and type(p.craft_cost) == "number"
        local buy_txt = compact_money(p and p.buyout, 100000000, 10000000)
        local craft_txt = compact_money(p and p.craft_cost, 100000000, 10000000)
        local save_n = p and tonumber(p.savesByCrafting) or nil
        if not save_n and has_buy and has_craft then
            save_n = p.buyout - p.craft_cost
        end
        local craft_better = type(save_n) == "number" and save_n > 0
        local trend = p and tonumber(p.trend_pct) or nil
        local trend_txt = format_trend(trend)
        local verdict
        if craft_better then
            verdict = "Craft (save " .. compact_money(save_n, 1000000, 100000) .. ")"
        elseif has_buy then
            verdict = "Buy"
        elseif has_craft then
            verdict = "Craft"
        else
            verdict = "-"
        end
        local have_n = entry.have or 0
        local bank_n = has_bank and (bank_counts[entry.item_id] or 0) or nil
        local bank_txt = bank_n == nil and "-" or tostring(bank_n)
        local plain = "Bags " .. tostring(have_n) .. "   Guild " .. bank_txt .. "   Buy " .. buy_txt .. "   Craft " .. craft_txt .. "   7d " .. trend_txt .. "   " .. verdict
        local title = entry.boss and (entry.boss .. ": " .. entry.name) or entry.name
        local tip = {}
        if has_buy then
            tip[#tip + 1] = {left = "Buy", right = exact_money(p.buyout), tone = "mut", right_tone = "ink"}
        end
        if has_craft then
            tip[#tip + 1] = {left = "Craft", right = exact_money(p.craft_cost), tone = "mut", right_tone = "ink"}
        end
        if trend ~= nil then
            tip[#tip + 1] = {left = "7 days", right = trend_txt, tone = "mut", right_tone = trend > 10 and "warn" or "ink"}
        end
        if craft_better then
            tip[#tip + 1] = {left = "Craft saves " .. exact_money(save_n), tone = "ok"}
        elseif type(save_n) == "number" and save_n == 0 and (has_buy or has_craft) then
            tip[#tip + 1] = {left = "Same price to buy or craft", tone = "mut"}
        elseif has_buy and (has_craft or (type(save_n) == "number" and save_n < 0)) then
            tip[#tip + 1] = {left = "Buy is the better price", tone = "mut"}
        end
        if #tip > 0 then tip[#tip + 1] = {left = " "} end
        tip[#tip + 1] = {left = "In your bags", right = tostring(have_n), tone = "mut", right_tone = have_n > 0 and "ok" or "mut"}
        if my_bank_tbl and entry.item_id ~= nil then
            local my_bank_n = my_bank_tbl[entry.item_id] or 0
            tip[#tip + 1] = {left = "In your bank", right = tostring(my_bank_n), tone = "mut", right_tone = my_bank_n > 0 and "ok" or "mut"}
        else
            tip[#tip + 1] = {left = "In your bank", right = "Not scanned", tone = "mut", right_tone = "mut"}
        end
        tip[#tip + 1] = {
            left = "Guild bank",
            right = bank_n == nil and "-" or tostring(bank_n),
            tone = "mut",
            right_tone = (type(bank_n) == "number" and bank_n > 0) and "ok" or "mut",
        }
        if type(entry.boss) == "string" and entry.boss ~= "" then
            tip[#tip + 1] = {left = "For: " .. entry.boss, tone = "mut", wrap = true}
        end
        add(title, plain, nil, nil, false, nil, {
            kind = "table_row",
            item_id = entry.item_id,
            quality = entry.quality,
            price = true,
            p_name = entry.name,
            p_have = have_n,
            p_have_txt = format_count(have_n),
            p_bank = bank_n,
            p_bank_txt = format_count(bank_n),
            p_buy = buy_txt,
            p_craft = craft_txt,
            p_has_buy = has_buy,
            p_has_craft = has_craft,
            p_better = craft_better,
            p_warn = trend ~= nil and trend > 10,
            p_trend = trend_txt,
            p_verdict = verdict,
            tip = tip,
        })
    end

    local has_prices = false
    if mode ~= "de" then
        local shown = {}
        for _, r in ipairs(boss_rows) do shown[#shown + 1] = r end
        if mode == "all" then
            for _, r in ipairs(other_rows) do shown[#shown + 1] = r end
        end
        if #shown > 0 then
            has_prices = true
            add("Item", "Bags   Guild   Buy   Craft   7 days   Best price", nil, nil, false, nil, {
                kind = "section",
                pinned = true,
                cols = {
                    {text = "Item", x = 21, w = 184, align = "LEFT"},
                    {text = "Bags", x = 208, w = 29, align = "RIGHT"},
                    {text = "Guild", x = 240, w = 29, align = "RIGHT"},
                    {text = "Buy", x = 272, w = 60, align = "RIGHT"},
                    {text = "Craft", x = 335, w = 60, align = "RIGHT"},
                    {text = "7 days", x = 398, w = 41, align = "RIGHT"},
                    {text = "Best price", x = 442, w = 112, align = "RIGHT"},
                },
            })
            for _, entry in ipairs(shown) do emit_price(entry) end
        end
    end
    if (mode == "de" or mode == "all") and #de_rows > 0 then
        add("Disenchant value", "Armor   Weapon", nil, nil, false, nil, {
            kind = "section",
            pinned = mode == "de" or not has_prices,
            cols = {
                {text = "Disenchant average value", x = 8, w = 310, align = "LEFT"},
                {text = "Armor", x = 324, w = 108, align = "RIGHT"},
                {text = "Weapon", x = 440, w = 112, align = "RIGHT"},
            },
        })
        for _, d in ipairs(de_rows) do
            local q = (d.quality == "Epic" and 4) or (d.quality == "Rare" and 3) or (d.quality == "Uncommon" and 2) or 1
            local armor_txt = money(d.armor)
            local weapon_txt = money(d.weapon)
            add("Disenchant: " .. tostring(d.quality or "") .. " " .. tostring(d.itemLevels or ""),
                "Armor " .. armor_txt .. "   Weapon " .. weapon_txt, nil, nil, false, nil, {
                    kind = "table_row",
                    cols = {
                        {text = tostring(d.quality or "") .. ", item level " .. tostring(d.itemLevels or ""), x = 8, w = 310, align = "LEFT", quality = q, bold = true},
                        {text = armor_txt, x = 324, w = 108, align = "RIGHT", tone = "ink"},
                        {text = weapon_txt, x = 440, w = 112, align = "RIGHT", tone = "ink"},
                    },
                })
        end
    end
end

local BANK_SOURCE_LABELS = {
    all = "All locations",
    guild = "Guild bank",
    bags = "Bags",
    bank = "Personal bank",
}

function Pages.Bank(s, add)
    local query = s.bank_query or ""
    local q_low = query:lower()
    local source_filter = s.bank_source or "all"
    local function reset_bank_scroll()
        if s.desk then
            if s.desk.stop_drag then s.desk:stop_drag() end
            s.desk.offset = 0
            s.desk._page_stack = {}
            s.desk._page_key = nil
        end
    end
    local function set_source(next_src)
        s.bank_source = next_src ~= "all" and next_src or nil
        reset_bank_scroll()
        if s.desk and s.desk.render then s.desk.render() end
    end
    add("Search", query ~= "" and query or "Search guild stock and your characters", nil, nil, false, nil, {
        kind = "controls",
        pinned = true,
        search = {
            placeholder = "Search guild stock and your characters",
            value = query,
            on_change = function(text)
                s.bank_query = text ~= "" and text or nil
                reset_bank_scroll()
            end,
        },
        dropdown = {
            label = BANK_SOURCE_LABELS[source_filter] or BANK_SOURCE_LABELS.all,
            width = 134,
            items = function()
                return {
                    {text = BANK_SOURCE_LABELS.all, active = source_filter == "all", action = function() set_source("all") end},
                    {text = BANK_SOURCE_LABELS.guild, active = source_filter == "guild", action = function() set_source("guild") end},
                    {text = BANK_SOURCE_LABELS.bags, active = source_filter == "bags", action = function() set_source("bags") end},
                    {text = BANK_SOURCE_LABELS.bank, active = source_filter == "bank", action = function() set_source("bank") end},
                }
            end,
        },
        button = s.officer and {
            label = "Sync vault",
            primary = false,
            action = function() return s:stock() end,
        } or nil,
    })
    if s.officer then
        receipt(s.db, "guild_bank", add, true)
    end
    local items = {}
    local holdings = {}
    local has_shared = false
    local function add_holding(id, entry)
        if id == nil then return end
        local list = holdings[id]
        if not list then list = {}; holdings[id] = list end
        list[#list + 1] = entry
    end
    local raw_banks = (s.api.TigerQuartermasterGuildBankData or {}).banks or {}
    local gb_q = type(s.db) == "table" and s.db.guild_bank or nil
    local gb_pending = gb_q and gb_q.binding_id == Courier.binding(s.db) and gb_q.queue and #gb_q.queue > 0
    local local_scan = type(s.db) == "table" and type(s.db.guild_bank_scan) == "table"
        and type(s.db.guild_bank_scan.counts) == "table" and s.db.guild_bank_scan or nil
    local shared_banks = {}
    if local_scan and (#raw_banks == 0 or gb_pending) then
        local scan_reagents = {}
        for id, cnt in pairs(local_scan.counts) do
            local n = tonumber(cnt) or 0
            if n > 0 then scan_reagents[#scan_reagents + 1] = {item_id = id, count = n} end
        end
        if #scan_reagents > 0 then
            shared_banks[#shared_banks + 1] = {character = "Guild Bank", reagents = scan_reagents}
        end
        for _, bank in ipairs(raw_banks) do
            local raw_char = type(bank.character) == "string" and bank.character or ""
            if raw_char ~= "" and raw_char ~= "Guild Bank" then
                shared_banks[#shared_banks + 1] = bank
            end
        end
    else
        shared_banks = raw_banks
    end
    for _, bank in ipairs(shared_banks) do
        local raw_char = type(bank.character) == "string" and bank.character or ""
        local char_label = (raw_char == "" or raw_char == "Guild Bank") and "Shared" or raw_char
        local char_low = char_label:lower()
        local raw_low = raw_char:lower()
        local g_label = char_label == "Shared" and "Guild bank" or ("Guild bank (" .. char_label .. ")")
        local row_key = "guild:" .. char_label
        for _, r in ipairs(bank.reagents or {}) do
            has_shared = true
            local cnt = tonumber(r.count) or 0
            if cnt > 0 then
                add_holding(r.item_id, {
                    row_key = row_key,
                    char = char_label,
                    loc_key = "guild",
                    label = g_label,
                    count = cnt,
                    is_guild = true,
                    is_me = false,
                })
            end
            if source_filter == "all" or source_filter == "guild" then
                local name, quality = item_info(s.api, r.item_id)
                if q_low == "" or tostring(r.item_id) == q_low or name:lower():find(q_low, 1, true)
                    or ("guild bank"):find(q_low, 1, true) or char_low:find(q_low, 1, true)
                    or (raw_low ~= "" and raw_low:find(q_low, 1, true)) then
                    items[#items + 1] = {
                        item_id = r.item_id,
                        row_key = row_key,
                        name = name,
                        quality = quality,
                        loc = "Guild bank",
                        loc_tone = "brand",
                        char = char_label,
                        char_tone = "mut",
                        count = r.count,
                    }
                end
            end
        end
    end
    for character, locations in pairs(s.db.local_inventory or {}) do
        local char_low = character:lower()
        local is_me = character == s.me
        for location, counts in pairs(locations) do
            local loc_key = tostring(location or ""):lower()
            local loc_label = loc_key == "bags" and "Bags" or loc_key == "bank" and "Bank" or cap_word(loc_key)
            local loc_tone = loc_key == "bags" and "ok" or loc_key == "bank" and "info" or "dim"
            local row_key = "local:" .. character .. ":" .. loc_key
            for id, count in pairs(counts) do
                local cnt = tonumber(count) or 0
                if cnt > 0 then
                    add_holding(id, {
                        row_key = row_key,
                        char = character,
                        loc_key = loc_key,
                        label = character .. " (" .. loc_label .. ")",
                        count = cnt,
                        is_guild = false,
                        is_me = is_me,
                    })
                end
                if source_filter == "all" or source_filter == loc_key then
                    local name, quality = item_info(s.api, id)
                    if q_low == "" or tostring(id) == q_low or name:lower():find(q_low, 1, true)
                        or char_low:find(q_low, 1, true) or loc_key:find(q_low, 1, true) then
                        items[#items + 1] = {
                            item_id = id,
                            row_key = row_key,
                            name = name,
                            quality = quality,
                            loc = loc_label,
                            loc_tone = loc_tone,
                            char = character,
                            char_tone = "dim",
                            count = count,
                        }
                    end
                end
            end
        end
    end
    for _, list in pairs(holdings) do
        table.sort(list, function(a, b)
            if a.is_guild ~= b.is_guild then return not a.is_guild end
            if a.is_me ~= b.is_me then return a.is_me end
            if a.char ~= b.char then return a.char < b.char end
            if a.loc_key ~= b.loc_key then return a.loc_key < b.loc_key end
            return a.label < b.label
        end)
    end
    table.sort(items, function(a, b)
        if a.name ~= b.name then return a.name < b.name end
        if a.loc ~= b.loc then return a.loc < b.loc end
        return a.char < b.char
    end)
    if #items > 0 then
        add("Item", "Location   Character   Count", nil, nil, false, nil, {
            kind = "section",
            pinned = true,
            cols = {
                {text = "Item", x = 28, w = 246, align = "LEFT"},
                {text = "Location", x = 280, w = 84, align = "LEFT"},
                {text = "Character", x = 370, w = 128, align = "LEFT"},
                {text = "Count", x = 502, w = 50, align = "RIGHT"},
            },
        })
        for _, it in ipairs(items) do
            local hlist = holdings[it.item_id]
            local tip
            if hlist and #hlist > 0 then
                tip = {}
                local limit = math.min(#hlist, 8)
                for i = 1, limit do
                    local h = hlist[i]
                    local t = (h.row_key == it.row_key) and "ink" or "mut"
                    tip[#tip + 1] = {left = h.label, right = tostring(h.count), tone = t, right_tone = t}
                end
                if #hlist > 8 then
                    tip[#tip + 1] = {left = "+" .. tostring(#hlist - 8) .. " more locations", tone = "mut"}
                end
                if #hlist >= 2 then
                    local total = 0
                    for i = 1, #hlist do total = total + (hlist[i].count or 0) end
                    tip[#tip + 1] = {left = "Total", right = tostring(total), tone = "ink", right_tone = "ink"}
                end
            end
            add(it.name, it.loc .. "   " .. it.char .. "   ×" .. tostring(it.count), nil, nil, false, nil, {
                kind = "table_row",
                item_id = it.item_id,
                quality = it.quality,
                tip = tip,
                cols = {
                    {text = it.name, x = 28, w = 246, align = "LEFT", quality = it.quality, bold = true},
                    {text = it.loc, x = 280, w = 84, align = "LEFT", tone = it.loc_tone, bold = true},
                    {text = it.char, x = 370, w = 128, align = "LEFT", tone = it.char_tone},
                    {text = tostring(it.count), x = 502, w = 50, align = "RIGHT", tone = "ink", bold = true},
                },
            })
        end
    elseif source_filter ~= "all" then
        add("No items match this filter.", "Try another location or search term.", nil, nil, false, nil, {kind = "empty_row"})
    elseif q_low ~= "" then
        add("No items match your search.", "Try another item name or character.", nil, nil, false, nil, {kind = "empty_row"})
    elseif not has_shared then
        add("No shared guild stock yet", "An officer scans the guild bank in game to share stock.", nil, nil, false, nil, {kind = "notice"})
    end
end

function Pages.Duties(s, add)
    receipt(s.db, "strategies", add)
    local duties = (s.api.TigerQuartermasterStrategies or {}).duties or {}
    if #duties == 0 then return end
    local pending = 0
    for _, d in ipairs(duties) do if not d.marked_ready then pending = pending + 1 end end
    local hero_fig = tostring(pending)
    local hero_lbl = pending == 1 and "boss to prepare" or "bosses to prepare"
    add(hero_fig .. " " .. hero_lbl, "", nil, nil, false, nil, {
        kind = "hero",
        pinned = true,
        figure = hero_fig,
        label = hero_lbl,
    })
    local primary_used = false
    for _, d in ipairs(duties) do
        local pos = tostring(d.position or ""):lower()
        local role_note = pos == "backup" and "You are the backup."
            or (pos == "primary" or pos == "first") and "You are first on this job."
            or (d.position and ("Role · " .. d.position) or "")
        local macro = d.macro
        local valid_macro = type(macro) == "string" and #macro <= 255 and not macro:find("[|\r]")
            and (macro:match("^#showtooltip\n/cast [^\n]+$") or macro:match("^/raid [^\n]+$"))
        local is_primary = not d.marked_ready and not primary_used
        if is_primary then primary_used = true end
        local ready_action = function()
            if not d.marked_ready then return s:push("strategies", {op = "mark_boss_ready", raid_id = d.raid_id, boss = d.boss}) end
        end
        local copy_action = valid_macro and function() return s:copy(macro) end or nil
        add(d.boss .. " · " .. tostring(d.position or ""),
            tostring(d.text or "") .. (role_note ~= "" and ("  " .. role_note) or ""),
            d.marked_ready and "Ready" or "Mark ready",
            ready_action,
            false, nil, {
                kind = "duty",
                boss = d.boss,
                body = d.text or "",
                callout = role_note,
                ready = d.marked_ready == true,
                primary = is_primary,
                action2 = copy_action and {caption = "Copy", action = copy_action} or nil,
            })
        if valid_macro and not (s.desk and s.desk._rendering) then
            add("Macro preview", macro:gsub("\n", "   "), "Copy", copy_action)
        end
    end
end

function Pages.Bounties(s, add)
    local feed = s.api.TigerQuartermasterBountyData or {}
    receipt(s.db, "bounties", add)
    local goals = feed.my_goals or {}
    local runs = feed.runs or {}
    local waiting = feed.waiting or {}
    if #goals == 0 and #runs == 0 and #waiting == 0 then return end

    local add_goal = function()
        return s:input("Type your goal and press Enter.", function(goal)
            goal = goal:match("^%s*(.-)%s*$")
            if goal ~= "" and not goal:find("[|%c]") and #goal <= 60 then
                return s:push("bounties", {op = "add_goal", goal = goal})
            end
            return nil, "Enter a short goal without game links."
        end)
    end
    local clear_goal = function() return s:push("bounties", {op = "clear_goal"}) end

    add("My goals", table.concat(goals, ", "), "Add goal", add_goal, false, nil, {
        kind = "goal_bar",
        goals = goals,
        action2 = {caption = "Clear goal", action = clear_goal},
    })
    if not (s.desk and s.desk._rendering) then
        add("Remove my goals", "", "Clear goal", clear_goal)
    end

    local primary_used = false
    for _, run in ipairs(runs) do
        local participants = run.participants or {}
        local seats = {}
        local online_n = 0
        for _, p in ipairs(participants) do
            if p.name ~= s.me and s.guild[p.name] and s.guild[p.name].online then online_n = online_n + 1 end
        end
        local tank_p, healer_p, dps_list = nil, nil, {}
        for _, p in ipairs(participants) do
            local r = tostring(p.role or ""):lower()
            if r == "tank" and not tank_p then tank_p = p
            elseif r == "healer" and not healer_p then healer_p = p
            else dps_list[#dps_list + 1] = p end
        end
        if not tank_p and run.tank then tank_p = {name = type(run.tank) == "string" and run.tank or "Filled", role = "tank"} end
        if not healer_p and run.healer then healer_p = {name = type(run.healer) == "string" and run.healer or "Filled", role = "healer"} end
        local function make_seat(role, p, can_claim)
            if p then
                local on = p.name == s.me or (s.guild[p.name] and s.guild[p.name].online)
                return {role = role, name = p.name == s.me and "You" or p.name, online = on}
            end
            if can_claim then
                return {
                    role = role,
                    join_caption = "Join",
                    join_action = function() return s:push("bounties", {op = "claim_spot", role = role, run_id = run.run_id}) end,
                }
            end
            return {role = role}
        end
        seats[1] = make_seat("tank", tank_p, not run.tank)
        seats[2] = make_seat("healer", healer_p, not run.healer)
        for j = 1, 3 do seats[2 + j] = make_seat("dps", dps_list[j], false) end
        local filled = (tank_p and 1 or 0) + (healer_p and 1 or 0) + math.min(3, #dps_list)
        local invite_action = function()
            if not s:roster() then return end
            local count = 0
            for _, p in ipairs(participants) do
                if p.name ~= s.me and s.guild[p.name] and s.guild[p.name].online and Client.invite(s.api, p.name) then count = count + 1 end
            end
            return true, "Invites sent · " .. count
        end
        local complete_action = run.my_role and function()
            return s:push("bounties", {op = "complete_run", run_id = run.run_id})
        end or nil
        local is_primary = not primary_used
        primary_used = true
        local btip
        if type(run.goals) == "table" and #run.goals >= 2 then
            btip = {}
            for _, g in ipairs(run.goals) do
                btip[#btip + 1] = {left = tostring(g), tone = "ink", wrap = true}
            end
        end
        add(run.label, table.concat(run.goals or {}, ", "), "Invite run", invite_action, false, nil, {
            kind = "bounty_card",
            run_title = run.label,
            goal = table.concat(run.goals or {}, ", "),
            goals = run.goals,
            count_text = filled .. " of 5",
            seats = seats,
            foot = online_n == 1 and "1 person in this run is online." or (online_n .. " people in this run are online."),
            primary = is_primary,
            action2 = complete_action and {caption = "Complete run", action = complete_action} or nil,
            tip = btip,
        })
        if not (s.desk and s.desk._rendering) then
            for _, role in ipairs({"tank", "healer"}) do
                if not run[role] then
                    add(run.label, "Open " .. role .. " spot", "Claim " .. role, function()
                        return s:push("bounties", {op = "claim_spot", role = role, run_id = run.run_id})
                    end)
                end
            end
            if complete_action then
                add(run.label, "My role · " .. run.my_role, "Complete run", complete_action)
            end
        end
    end
    if #waiting > 0 then
        add("Looking for a run", "", nil, nil, false, nil, {kind = "section"})
        for _, w in ipairs(waiting) do
            add(w.name, w.goal or "", nil, nil, false, nil, {
                kind = "table_row",
                cols = {
                    {text = w.name or "", x = 8, w = 140, align = "LEFT", tone = "ink", bold = true},
                    {text = w.goal or "", x = 156, w = 390, align = "LEFT", tone = "dim"},
                },
            })
        end
    end
end

local function locked(api)
    local now = Client.now(api)
    for _, e in ipairs(ns.Calendar.events()) do
        if e.kind == "raid" and not e.unofficial and not e.optional and e.status == "published"
            and now >= e.starts_at - 1800 and now < e.ends_at then return true end
    end
    return false
end

function Pages.Passport(s, add)
    local p = s.ledger.you_profile
    if not p or p.character ~= s.me then
        if not (s.desk and s.desk._rendering) then
            add("Personal profile", "Open this view on your confirmed main.")
        end
        return
    end
    receipt(s.db, "ledger", add)
    local spec_txt = format_spec(p.spec)
    local has_active = type(p.active_spec) == "string" and p.active_spec:find("[^%s_%-]") ~= nil
    local active_txt = has_active and format_spec(p.active_spec) or nil
    if p.differs_from_me and active_txt then
        if locked(s.api) then
            add("Spec locked: " .. active_txt, "Specs lock 30 minutes before the raid.", nil, nil, true, nil, {
                kind = "passport_alert",
                headline = "You play " .. active_txt .. ". Your profile says " .. spec_txt .. ".",
                sub = "Specs lock 30 minutes before the raid.",
            })
        else
            add("Use " .. active_txt,
                "You play " .. active_txt .. ". Your profile says " .. spec_txt .. ". Specs lock 30 minutes before the raid.",
                "Update spec",
                function()
                    if not locked(s.api) and s.ledger.you_profile == p then
                        return s:push("ledger", {op = "set_my_character_spec", character_id = p.character_id, version = p.version, spec = p.active_spec})
                    end
                    return nil, "Spec not changed. If specs are not locked yet, click Refresh and try again."
                end, true, nil, {
                    kind = "passport_alert",
                    headline = "You play " .. active_txt .. ". Your profile says " .. spec_txt .. ".",
                    sub = "Specs lock 30 minutes before the raid.",
                    cta = "Use " .. active_txt,
                    primary = true,
                })
        end
    else
        local plain_sub = active_txt and ("Active spec: " .. active_txt) or ""
        local hero_label = active_txt and (p.character .. " (" .. active_txt .. ")") or p.character
        add(p.character .. " (" .. spec_txt .. ")", plain_sub, nil, nil, false, nil, {
            kind = "hero",
            figure = spec_txt,
            label = hero_label,
        })
    end

    local a = s.ledger.my_attendance
    local enchants = {}
    for _, g in ipairs(p.missing_enchants or {}) do
        local name, quality = item_info(s.api, g.item_id)
        enchants[#enchants + 1] = {slot = slot_label(g.slot), name = name, item_id = g.item_id, quality = quality}
    end
    local raid_note = ""
    if a and a.raids and a.raids[1] then
        local r = a.raids[1]
        raid_note = r.title .. ": " .. cap_word(r.status) .. ((r.bench_minutes or 0) > 0 and (", bench " .. r.bench_minutes .. " min") or "")
    end
    local ench_plain = {}
    for _, e in ipairs(enchants) do ench_plain[#ench_plain + 1] = e.slot .. " " .. e.name end
    local att_fig = a and (a.credited_count .. " of " .. (a.required_count or 6)) or "0 of 6"
    local ench_note = #ench_plain > 0
        and ((raid_note ~= "" and "; missing enchants: " or "Missing enchants: ") .. table.concat(ench_plain, ", "))
        or ""
    add("Attendance " .. att_fig,
        raid_note .. ench_note,
        nil, nil, false, nil, {
            kind = "passport_metrics",
            att_figure = att_fig,
            att_credited = a and a.credited_count or 0,
            att_required = a and (a.required_count or 6) or 6,
            att_note = raid_note,
            enchants = enchants,
        })

    for _, r in ipairs(p.resistance_sets or {}) do
        add(r.name, "Fire " .. value(r.fire) .. "   Shadow " .. value(r.shadow) .. "   Frost " .. value(r.frost) .. "   Nature " .. value(r.nature),
            nil, nil, false, nil, {
                kind = "passport_resist",
                name = r.name,
                stats = {
                    {label = "Fire", value = value(r.fire)},
                    {label = "Shadow", value = value(r.shadow)},
                    {label = "Frost", value = value(r.frost)},
                    {label = "Nature", value = value(r.nature)},
                },
            })
    end
    if a and a.raids and #a.raids > 1 then
        for i = 2, #a.raids do
            local r = a.raids[i]
            local st_txt = cap_word(r.status)
            local bench_txt = (r.bench_minutes or 0) > 0 and ("Bench " .. r.bench_minutes .. " min") or ""
            add(r.title, st_txt .. (bench_txt ~= "" and ("   " .. bench_txt) or ""), nil, nil, false, nil, {
                kind = "table_row",
                cols = {
                    {text = r.title or "", x = 8, w = 260, align = "LEFT", tone = "ink"},
                    {text = st_txt, x = 276, w = 120, align = "LEFT", tone = "dim"},
                    {text = bench_txt, x = 404, w = 148, align = "RIGHT", tone = "mut"},
                },
            })
        end
    end
    for _, r in ipairs(s.ledger.my_loot_incidents or {}) do
        add(r.item_name or r.kind, r.kind .. (r.resolved and ": Resolved" or ": Open"), nil, nil, not r.resolved, nil, {
            kind = "table_row",
            cols = {
                {text = r.item_name or r.kind or "", x = 8, w = 360, align = "LEFT", quality = 4, bold = true},
                {text = r.resolved and "Resolved" or "Loot review open", x = 376, w = 176, align = "RIGHT", tone = r.resolved and "ok" or "warn"},
            },
        })
    end
end

function Pages.Catalog(s, add)
    local ledger = s.ledger
    local prized = ledger.prized_catalog or {}
    local bis = ledger.bis_lists or {}
    if #prized == 0 and #bis == 0 then return end

    local query = s.catalog_query or ""
    local q_low = query:lower()
    local filter = s.catalog_filter or "all"
    local boss_pick = s.catalog_boss
    local my_class = (Client.player_class(s.api) or ""):lower()
    local my_spec = ((ledger.you_profile or {}).active_spec or (ledger.you_profile or {}).spec or ""):lower()

    local bosses_seen, boss_list = {}, {}
    local function add_boss(b)
        if b and b ~= "" and not bosses_seen[b] then
            bosses_seen[b] = true
            boss_list[#boss_list + 1] = b
        end
    end
    for _, r in ipairs(bis) do add_boss(r.source) end
    table.sort(boss_list)

    add("Filter", query, nil, nil, false, nil, {
        kind = "controls",
        pinned = true,
        search = {
            placeholder = "Search items",
            value = query,
            on_change = function(text)
                s.catalog_query = text ~= "" and text or nil
                if s.desk then s.desk.offset = 0 end
            end,
        },
        filters = {
            {label = "All", active = filter == "all", action = function() s.catalog_filter = "all"; return true end},
            {label = "For me", active = filter == "me", action = function() s.catalog_filter = "me"; return true end},
            {label = "Prized", active = filter == "prized", action = function() s.catalog_filter = "prized"; return true end},
        },
        dropdown = #boss_list > 0 and {
            label = boss_pick or "All bosses",
            items = function()
                local rows = {{text = "All bosses", active = not boss_pick, action = function() s.catalog_boss = nil; if s.desk then s.desk.render() end end}}
                for _, b in ipairs(boss_list) do
                    rows[#rows + 1] = {text = b, active = boss_pick == b, action = function() s.catalog_boss = b; if s.desk then s.desk.render() end end}
                end
                return rows
            end,
        } or nil,
    })

    local by_id, order = {}, {}
    local function merge(id, name, source, is_prized, bis_entry)
        local key = id or name
        local row = by_id[key]
        if not row then
            local quality = 4
            if id then
                local _, q = item_info(s.api, id)
                if q ~= nil then quality = q end
            end
            row = {item_id = id, name = name, source = source, prized = is_prized, quality = quality, specs = {}, matches_me = false}
            by_id[key] = row
            order[#order + 1] = row
        else
            if is_prized then row.prized = true end
            if source and source ~= "" and (not row.source or row.source == "" or row.source == "Prized") then row.source = source end
        end
        if bis_entry then
            row.slot = row.slot or bis_entry.slot
            row.specs[#row.specs + 1] = "#" .. value(bis_entry.rank) .. " " .. tostring(bis_entry.spec or "") .. " " .. tostring(bis_entry.class or "")
            local c = tostring(bis_entry.class or ""):lower()
            local sp = tostring(bis_entry.spec or ""):lower()
            if my_class ~= "" and c == my_class and (my_spec == "" or sp == my_spec) then row.matches_me = true end
        end
    end
    for _, r in ipairs(prized) do merge(r.item_id, r.name, "Prized", true, nil) end
    for _, r in ipairs(bis) do merge(r.item_id, r.item_name, r.source or "", false, r) end

    local shown_n = 0
    for _, row in ipairs(order) do
        local pass = true
        if filter == "prized" and not row.prized then pass = false end
        if filter == "me" and not row.matches_me then pass = false end
        if boss_pick and row.source ~= boss_pick then pass = false end
        local sub_parts = {}
        if row.slot then sub_parts[#sub_parts + 1] = row.slot end
        if row.source and row.source ~= "" and row.source ~= "Prized" then sub_parts[#sub_parts + 1] = row.source end
        if row.prized then sub_parts[#sub_parts + 1] = "Prized" end
        local sub_prefix = table.concat(sub_parts, " · ")
        if #row.specs > 0 then sub_parts[#sub_parts + 1] = table.concat(row.specs, ", ") end
        local subtitle = table.concat(sub_parts, " · ")
        if pass and q_low ~= "" then
            pass = (row.name or ""):lower():find(q_low, 1, true) ~= nil
                or subtitle:lower():find(q_low, 1, true) ~= nil
        end
        if pass then
            shown_n = shown_n + 1
            local worn = (ledger.worn_items or {})[tostring(row.item_id)] or (ledger.worn_items or {})[row.item_id] or {}
            local worn_txt = #worn > 0 and ("Worn by " .. table.concat(worn, ", ")) or ""
            local lore = s:lore(row.item_id, row.source) or ""
            local plain = subtitle
                .. (lore ~= "" and (" · " .. lore) or "")
                .. (worn_txt ~= "" and (" · " .. worn_txt) or "")
            local tip = {}
            if row.prized then tip[#tip + 1] = {left = "Prized", tone = "brand"} end
            if type(row.source) == "string" and row.source ~= "" and row.source ~= "Prized" then
                tip[#tip + 1] = {left = "From: " .. row.source, tone = "mut", wrap = true}
            end
            local spec_limit = math.min(#row.specs, 6)
            for si = 1, spec_limit do
                tip[#tip + 1] = {left = row.specs[si], tone = "ink"}
            end
            if #row.specs > 6 then
                tip[#tip + 1] = {left = "+" .. tostring(#row.specs - 6) .. " more", tone = "mut"}
            end
            if #worn > 0 then
                tip[#tip + 1] = {left = "Worn by: " .. table.concat(worn, ", "), tone = "mut", wrap = true}
            end
            add(row.name, plain, nil, nil, false, nil, {
                kind = "catalog_row",
                item_id = row.item_id,
                quality = row.quality,
                source = row.source,
                sub_prefix = sub_prefix,
                specs_list = row.specs,
                subtitle = subtitle,
                lore = lore,
                lore_tone = lore:find("^0 drops") and "warn" or "dim",
                worn = worn_txt,
                worn_list = worn,
                tip = #tip > 0 and tip or nil,
            })
        end
    end
    if shown_n == 0 then
        add("No items match your search.", "Clear the search or switch filters.", nil, nil, false, nil, {kind = "empty_row"})
    end
end

function Pages.Simulator(s, add)
    local delta = s.delta or 0
    -- Preserve Opt-A zero-reparse ledger cache!
    local model = s.app and s.app.ledger and s.app.ledger_raw == s.ledger and s.app.ledger
        or (s._sim_ledger_raw == s.ledger and s._sim_ledger)
    if not model then
        model = ns.Ledger.load(s.ledger)
        s._sim_ledger_raw, s._sim_ledger = s.ledger, model
    end
    local cards = {}
    local function calc_rank(name, credit)
        local me = model.own and model.own[name]
        if not me then return nil end
        local rank = 1
        local rows = model.ledgers[name].rows
        for _, row in ipairs(rows) do
            if row ~= me then
                local ahead = row.credit_dec > credit or (row.credit_dec == credit and (row.turn or 0) < (me.turn or 0))
                if name == "prized" and row.qualified ~= me.qualified then ahead = row.qualified end
                if ahead then rank = rank + 1 end
            end
        end
        return rank, #rows
    end
    for _, name in ipairs(ns.Ledger.NAMES) do
        local me = model.own and model.own[name]
        if me then
            local base_rank, total = calc_rank(name, me.credit_dec)
            local new_credit = me.credit_dec + delta
            local new_rank = calc_rank(name, new_credit)
            cards[#cards + 1] = {
                key = name,
                label = ns.Ledger.LABELS[name] or name,
                rank = new_rank,
                base_rank = base_rank,
                total = total,
                credit_text = ns.Ledger.dec_text(new_credit),
                diff_text = new_rank == base_rank and "Same place" or ("was #" .. base_rank),
                diff_tone = new_rank < base_rank and "ok" or new_rank > base_rank and "fail" or "dim",
            }
        end
    end
    if #cards == 0 then return end

    local set_change = function()
        return s:input("Type a credit change, such as -1 or 0.5.", function(text)
            local n = tonumber(text)
            if n and math.abs(n) <= 100000 then s.delta = n; return true end
            return nil, "Enter a number."
        end)
    end
    local delta_txt = delta == 0 and "0" or ((delta > 0 and "+" or "") .. ns.Ledger.dec_text(delta))
    add("What if my credit changes?", "Only a test. Your real credit stays the same. Change " .. delta_txt, "Set change", set_change, false, nil, {
        kind = "sim_bar",
        delta = delta,
        delta_text = delta_txt,
        on_minus = function() s.delta = math.max(-100000, (s.delta or 0) - 0.5); return true end,
        on_plus = function() s.delta = math.min(100000, (s.delta or 0) + 0.5); return true end,
        on_reset = function() s.delta = 0; return true end,
    })
    local summary = {}
    for _, c in ipairs(cards) do
        summary[#summary + 1] = c.label .. " Credit " .. c.credit_text .. " Estimated rank #" .. c.rank .. " of " .. c.total
    end
    add("Estimated standings", table.concat(summary, " · "), nil, nil, false, nil, {
        kind = "sim_cards",
        cards = cards,
    })
end

function Pages.Directory(s, add)
    local shortages = s.ledger.profession_shortages or {}
    local alts = s.ledger.main_alt or {}
    if #shortages == 0 and #alts == 0 then return end
    local query = s.directory_query or ""
    local q_low = query:lower()

    add("Search", query, nil, nil, false, nil, {
        kind = "controls",
        pinned = true,
        search = {
            placeholder = "Search mains and alts",
            value = query,
            on_change = function(text)
                s.directory_query = text ~= "" and text or nil
                if s.desk then s.desk.offset = 0 end
            end,
        },
    })
    local matched_any = false
    if #shortages > 0 then
        local sh_rows = {}
        for _, p in ipairs(shortages) do
            if q_low == "" or (p.label or ""):lower():find(q_low, 1, true) then
                sh_rows[#sh_rows + 1] = p
            end
        end
        if #sh_rows > 0 then
            matched_any = true
            add("Professions we need", "", nil, nil, false, nil, {kind = "section"})
            for _, p in ipairs(sh_rows) do
                local m_txt = p.mains == 1 and "1 main" or (tostring(p.mains) .. " mains")
                local c_txt = p.characters == 1 and "1 character" or (tostring(p.characters) .. " characters")
                local counts_txt = m_txt .. " · " .. c_txt
                add(p.label, counts_txt, nil, nil, true, nil, {
                    kind = "table_row",
                    cols = {
                        {text = p.label or "", x = 8, w = 150, align = "LEFT", tone = "warn", bold = true},
                        {text = counts_txt, x = 166, w = 380, align = "LEFT", tone = "dim"},
                    },
                })
            end
        end
    end
    if #alts > 0 then
        local alt_rows = {}
        for _, p in ipairs(alts) do
            if q_low == "" or (p.character or ""):lower():find(q_low, 1, true)
                or (p.main or ""):lower():find(q_low, 1, true)
                or (p.crew or ""):lower():find(q_low, 1, true) then
                alt_rows[#alt_rows + 1] = p
            end
        end
        if #alt_rows > 0 then
            matched_any = true
            add("Character", "Main   Crew", nil, nil, false, nil, {
                kind = "section",
                cols = {
                    {text = "Character", x = 8, w = 180, align = "LEFT"},
                    {text = "Main", x = 196, w = 220, align = "LEFT"},
                    {text = "Crew", x = 424, w = 128, align = "RIGHT"},
                },
            })
            for _, p in ipairs(alt_rows) do
                add(p.character, "Main · " .. tostring(p.main or "") .. "   Crew · " .. (p.crew or "Unassigned"), nil, nil, false, nil, {
                    kind = "table_row",
                    cols = {
                        {text = p.character or "", x = 8, w = 180, align = "LEFT", tone = "ink", bold = true},
                        {text = p.main or "", x = 196, w = 220, align = "LEFT", tone = "dim"},
                        {text = p.crew or "Unassigned", x = 424, w = 128, align = "RIGHT", tone = "dim"},
                    },
                })
            end
        end
    end
    if not matched_any and q_low ~= "" then
        add("No items match your search.", "Try another character, main, or crew.", nil, nil, false, nil, {kind = "empty_row"})
    end
end

local NEWS_MONTHS = {"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"}

local function format_news_date(iso)
    if type(iso) ~= "string" then return "" end
    local _, month, day = iso:match("^(%d%d%d%d)%-(%d%d)%-(%d%d)")
    local mn, dn = tonumber(month), tonumber(day)
    if mn and dn and NEWS_MONTHS[mn] and dn >= 1 and dn <= 31 then
        return NEWS_MONTHS[mn] .. " " .. tostring(dn)
    end
    return ""
end

local function news_article_id(item, index)
    if type(item.id) == "string" and item.id ~= "" then return item.id end
    if type(item.id) == "number" then return tostring(item.id) end
    return tostring(item.published_at or "") .. "|" .. tostring(item.title or "") .. "|" .. tostring(index or 0)
end

Pages.news_article_id = news_article_id

function Pages.mark_news_read(db, aid, list)
    if type(db) ~= "table" or type(aid) ~= "string" or aid == "" then return end
    if type(db.news_read) ~= "table" then db.news_read = {} end
    db.news_read[aid] = true
    if type(list) == "table" then
        local current = {}
        for idx, item in ipairs(list) do
            if type(item) == "table" then
                current[news_article_id(item, idx)] = true
            end
        end
        for key in pairs(db.news_read) do
            if not current[key] then db.news_read[key] = nil end
        end
    end
end

local function ordered_news(list, db)
    local read = type(db) == "table" and type(db.news_read) == "table" and db.news_read or nil
    local unread_items, read_items = {}, {}
    for idx, item in ipairs(list or {}) do
        if type(item) == "table" then
            local aid = news_article_id(item, idx)
            local is_read = read ~= nil and read[aid] == true
            local entry = {
                item = item,
                id = aid,
                orig_idx = idx,
                ts = type(item.published_at) == "string" and item.published_at or "",
                read = is_read,
            }
            if is_read then
                read_items[#read_items + 1] = entry
            else
                unread_items[#unread_items + 1] = entry
            end
        end
    end
    local function cmp(a, b)
        if a.ts ~= b.ts then return a.ts > b.ts end
        return a.orig_idx < b.orig_idx
    end
    table.sort(unread_items, cmp)
    table.sort(read_items, cmp)
    local all = {}
    for i = 1, #unread_items do all[#all + 1] = unread_items[i] end
    for i = 1, #read_items do all[#all + 1] = read_items[i] end
    return unread_items, read_items, all
end

function Pages.unread_news(api, db)
    local feed = type(api) == "table" and type(api.TigerQuartermasterNewsData) == "table" and api.TigerQuartermasterNewsData or nil
    local list = feed and type(feed.news) == "table" and feed.news or {}
    if #list == 0 then return 0, nil, nil end
    local unread_items = ordered_news(list, db)
    local first_headline, first_id = nil, nil
    for i = 1, #unread_items do
        local entry = unread_items[i]
        if not first_id then first_id = entry.id end
        if not first_headline and type(entry.item.title) == "string" and entry.item.title ~= "" then
            first_headline = entry.item.title
        end
    end
    return #unread_items, first_headline, first_id
end

local function utf8_len(str)
    local count = 0
    for i = 1, #str do
        local b = str:byte(i)
        if b < 128 or b >= 192 then count = count + 1 end
    end
    return count
end

local function utf8_safe_cut(str, cut)
    if cut >= #str then return #str end
    while cut > 0 do
        local next_b = str:byte(cut + 1)
        if not next_b or next_b < 128 or next_b >= 192 then break end
        cut = cut - 1
    end
    return cut
end

local function valid_ipv6(addr)
    if addr == "" or addr:find(":::", 1, true) then return false end
    local _, dbl = addr:gsub("::", "")
    if dbl > 1 then return false end
    local sides = {}
    if dbl == 1 then
        local pos = addr:find("::", 1, true)
        sides[1] = addr:sub(1, pos - 1)
        sides[2] = addr:sub(pos + 2)
    else
        sides[1] = addr
    end
    local groups = 0
    for si, side in ipairs(sides) do
        if side ~= "" then
            if side:sub(1, 1) == ":" or side:sub(-1) == ":" or side:find("::", 1, true) then
                return false
            end
            local is_last_side = (si == #sides)
            local parts = {}
            for p in (side .. ":"):gmatch("([^:]*):") do
                parts[#parts + 1] = p
            end
            for pi, part in ipairs(parts) do
                if is_last_side and pi == #parts and part:find(".", 1, true) then
                    local a, b, c, d = part:match("^(%d+)%.(%d+)%.(%d+)%.(%d+)$")
                    if not a then return false end
                    for _, oct in ipairs({a, b, c, d}) do
                        local n = tonumber(oct)
                        if not n or n < 0 or n > 255 or (#oct > 1 and oct:sub(1, 1) == "0") then
                            return false
                        end
                    end
                    groups = groups + 2
                elseif part:match("^%x%x?%x?%x?$") then
                    groups = groups + 1
                else
                    return false
                end
            end
        end
    end
    return (dbl == 0 and groups == 8) or (dbl == 1 and groups <= 7)
end

local function valid_news_url(url)
    if type(url) ~= "string" then return nil end
    local trimmed = url:match("^%s*(.-)%s*$")
    if not trimmed:match("^https://") or trimmed:find("[%s%c]") then
        return nil
    end
    if trimmed:gsub("||", ""):find("|", 1, true) then
        return nil
    end
    local normalized = trimmed:gsub("||", "%%7C")
    if utf8_len(normalized) > 300 then
        return nil
    end
    local rest = normalized:sub(9)
    local authority = rest:match("^([^/?#]*)")
    if not authority or authority == "" or authority:find("@", 1, true) then
        return nil
    end
    local ipv6, v6_port = authority:match("^%[([%x:%.]+)%]:(%d+)$")
    if not ipv6 then
        ipv6 = authority:match("^%[([%x:%.]+)%]$")
    end
    if ipv6 then
        if not valid_ipv6(ipv6) then return nil end
        if v6_port then
            local pnum = tonumber(v6_port)
            if not pnum or pnum < 1 or pnum > 65535 then return nil end
        end
        return normalized
    end
    local host, port = authority:match("^([^:]+):(%d+)$")
    if not host then
        if authority:find(":", 1, true) then return nil end
        host = authority
    else
        local pnum = tonumber(port)
        if not pnum or pnum < 1 or pnum > 65535 then return nil end
    end
    if host:sub(-1) == "." then host = host:sub(1, -2) end
    if host == "" or host:sub(1, 1) == "." or host:find("..", 1, true) then
        return nil
    end
    for label in (host .. "."):gmatch("([^%.]*)%.") do
        if label == "" or label:sub(1, 1) == "-" or label:sub(-1) == "-"
            or not label:match("^[%w_%-\128-\255]+$") or not label:find("[%w\128-\255]") then
            return nil
        end
    end
    return normalized
end

local function trim_odd_pipe(str)
    local pipes = 0
    local pos = #str
    while pos >= 1 and str:sub(pos, pos) == "|" do
        pipes = pipes + 1
        pos = pos - 1
    end
    return (pipes % 2 == 1) and str:sub(1, #str - 1) or str
end

local function split_news_segment(text, max_len)
    if type(text) ~= "string" or text == "" then return {} end
    local limit = max_len or 320
    local min_sent = math.floor(limit * 0.56)
    local min_space = math.floor(limit * 0.375)
    local out = {}
    local seg = text:match("^%s*(.-)%s*$")
    while #seg > limit do
        local cut
        local window = seg:sub(1, limit + 1)
        local pos = min_sent
        while true do
            local s_idx = window:find("[.!?]%s", pos)
            if not s_idx or s_idx > limit then break end
            cut = s_idx
            pos = s_idx + 1
        end
        if not cut then
            local sp = window:match("^.*()%s")
            if sp and sp >= min_space and sp <= limit + 1 then cut = sp - 1 end
        end
        cut = utf8_safe_cut(seg, cut or limit)
        if cut < 1 then cut = limit end
        local raw_chunk = seg:sub(1, cut):match("^%s*(.-)%s*$")
        local chunk = trim_odd_pipe(raw_chunk)
        if chunk == "" then chunk = raw_chunk end
        local advance = #chunk > 0 and #chunk or cut
        if chunk ~= "" then out[#out + 1] = chunk end
        seg = seg:sub(advance + 1):match("^%s*(.-)%s*$")
        if seg == "" then break end
    end
    if seg ~= "" then out[#out + 1] = seg end
    return out
end

local function append_news_block(out, kind, text)
    if type(text) ~= "string" then return end
    local clean = text:match("^%s*(.-)%s*$")
    if clean == "" then return end
    if kind == "h2" then
        local chunks = split_news_segment(clean, 160)
        for ci, chunk in ipairs(chunks) do
            out[#out + 1] = {kind = "news_h2", text = chunk, cont = ci > 1, more = ci < #chunks}
        end
    elseif kind == "h3" then
        local chunks = split_news_segment(clean, 220)
        for ci, chunk in ipairs(chunks) do
            out[#out + 1] = {kind = "news_h3", text = chunk, cont = ci > 1, more = ci < #chunks}
        end
    elseif kind == "li" then
        for ci, chunk in ipairs(split_news_segment(clean)) do
            out[#out + 1] = {kind = "news_bullet", text = chunk, cont = ci > 1}
        end
    else
        local chunks = split_news_segment(clean, 480)
        for ci, chunk in ipairs(chunks) do
            out[#out + 1] = {kind = "news_body", text = chunk, cont = ci > 1, more = ci < #chunks}
        end
    end
end

local function parse_news_article_blocks(item)
    local out = {}
    if type(item.blocks) == "table" and #item.blocks > 0 then
        for _, blk in ipairs(item.blocks) do
            if type(blk) == "table" and type(blk.text) == "string" then
                append_news_block(out, blk.kind, blk.text)
            end
        end
        if #out > 0 then return out end
    end
    local raw_body = (type(item.content) == "string" and item.content ~= "") and item.content
        or (type(item.summary) == "string" and item.summary or "")
    if raw_body == "" then return out end
    for raw in (raw_body .. "\n"):gmatch("([^\n]*)\n") do
        local line = raw:match("^%s*(.-)%s*$")
        if line ~= "" and line ~= "##" and line ~= "###" and line ~= "-" then
            local h3 = line:match("^###%s+(.+)$")
            local h2 = not h3 and line:match("^##%s+(.+)$") or nil
            local li = not h3 and not h2 and line:match("^%-%s+(.+)$") or nil
            if h3 then
                append_news_block(out, "h3", h3)
            elseif h2 then
                append_news_block(out, "h2", h2)
            elseif li then
                append_news_block(out, "li", li)
            else
                append_news_block(out, "p", line)
            end
        end
    end
    return out
end

local function format_news_classes(classes)
    local seen, labels = {}, {}
    for _, tag in ipairs(classes or {}) do
        if type(tag) == "string" and tag ~= "" then
            local low = tag:lower()
            if not seen[low] then
                seen[low] = true
                labels[#labels + 1] = cap_word(low)
            end
        end
    end
    return labels
end

local function format_news_copy_text(item)
    if type(item) ~= "table" then return "" end
    local parts = {}
    if type(item.title) == "string" then
        local t = item.title:match("^%s*(.-)%s*$")
        if t ~= "" then parts[#parts + 1] = t end
    end
    local added_body = false
    if type(item.blocks) == "table" and #item.blocks > 0 then
        for _, blk in ipairs(item.blocks) do
            if type(blk) == "table" and type(blk.text) == "string" then
                local clean = blk.text:match("^%s*(.-)%s*$")
                if clean ~= "" then
                    added_body = true
                    parts[#parts + 1] = blk.kind == "li" and ("- " .. clean) or clean
                end
            end
        end
    end
    if not added_body then
        local raw_body = (type(item.content) == "string" and item.content ~= "") and item.content
            or (type(item.summary) == "string" and item.summary or "")
        for raw in (raw_body .. "\n"):gmatch("([^\n]*)\n") do
            local line = raw:match("^%s*(.-)%s*$")
            if line ~= "" and line ~= "##" and line ~= "###" and line ~= "-" then
                local h3 = line:match("^###%s+(.+)$")
                local h2 = not h3 and line:match("^##%s+(.+)$") or nil
                local li = not h3 and not h2 and line:match("^%-%s+(.+)$") or nil
                if h3 then parts[#parts + 1] = h3
                elseif h2 then parts[#parts + 1] = h2
                elseif li then parts[#parts + 1] = "- " .. li
                else parts[#parts + 1] = line end
            end
        end
    end
    return table.concat(parts, "\n\n")
end

function Pages.News(s, add)
    local class = Client.player_class(s.api)
    local list = (s.api.TigerQuartermasterNewsData or {}).news or {}
    local function is_mine(item)
        for _, tag in ipairs(item.classes or {}) do
            if type(tag) == "string" and tag:upper() == class then return true end
        end
        return false
    end

    local unread_items, read_items, displayed_ordered = ordered_news(list, s.db)
    local by_id = {}
    local displayed_ids = {}
    for i = 1, #displayed_ordered do
        local entry = displayed_ordered[i]
        by_id[entry.id] = entry
        displayed_ids[i] = entry.id
    end

    local function close_news_input()
        if not s.desk then return end
        if s.desk.close_input then
            s.desk.close_input()
        elseif s.desk.input_bar then
            Client.method(s.desk.input_bar, "Hide")
        end
    end

    local function open_article(aid, snap_ids)
        s.news_selected_id = aid
        if snap_ids then s.news_order = snap_ids end
        Pages.mark_news_read(s.db, aid, list)
        if type(s.app) == "table" and type(s.app.sync_saved_db) == "function" then s.app.sync_saved_db() end
        if type(s.app) == "table" and type(s.app.sync_flight_bar_unread) == "function" then s.app.sync_flight_bar_unread() end
        if s.desk then
            s.desk.offset = 0
            s.desk._page_stack = {}
            close_news_input()
        end
        return true
    end

    if s.news_selected_id ~= nil then
        local selected_entry = by_id[s.news_selected_id]
        if selected_entry then
            local selected = selected_entry.item
            local seq_ids = {}
            local seen_seq = {}
            if type(s.news_order) == "table" and #s.news_order > 0 then
                for i = 1, #s.news_order do
                    local id = s.news_order[i]
                    if by_id[id] and not seen_seq[id] then
                        seen_seq[id] = true
                        seq_ids[#seq_ids + 1] = id
                    end
                end
            end
            for i = 1, #displayed_ids do
                local id = displayed_ids[i]
                if not seen_seq[id] then
                    seen_seq[id] = true
                    seq_ids[#seq_ids + 1] = id
                end
            end
            s.news_order = seq_ids

            Pages.mark_news_read(s.db, s.news_selected_id, list)
            if type(s.app) == "table" and type(s.app.sync_saved_db) == "function" then s.app.sync_saved_db() end
            if type(s.app) == "table" and type(s.app.sync_flight_bar_unread) == "function" then s.app.sync_flight_bar_unread() end

            local cur_idx
            for i = 1, #seq_ids do
                if seq_ids[i] == s.news_selected_id then cur_idx = i; break end
            end
            local prev_id = cur_idx and cur_idx > 1 and seq_ids[cur_idx - 1] or nil
            local next_id = cur_idx and cur_idx < #seq_ids and seq_ids[cur_idx + 1] or nil

            local mine = is_mine(selected)
            local date_text = format_news_date(selected.published_at)
            local url = valid_news_url(selected.url)
            local back_action = function()
                s.news_selected_id = nil
                s.news_order = nil
                s.news_read_open = nil
                if s.desk then
                    s.desk.offset = 0
                    s.desk._page_stack = {}
                    close_news_input()
                end
                return true
            end
            local prev_action = prev_id and function() return open_article(prev_id) end or nil
            local next_action = next_id and function() return open_article(next_id) end or nil
            local copy_text_action = function() return s:copy(format_news_copy_text(selected)) end
            local copy_action = url and function() return s:copy(url) end or nil
            add("All news", "", "All news", back_action, false, nil, {
                kind = "news_bar",
                pinned = true,
                prev_action = prev_action,
                next_action = next_action,
                copy_text_action = copy_text_action,
                copy_action = copy_action,
            })
            if copy_action and not (s.desk and s.desk._rendering) then
                add("Article link", url, "Copy link", copy_action)
            end

            local class_labels = format_news_classes(selected.classes)
            local class_text = #class_labels > 0 and table.concat(class_labels, ", ") or ""
            local meta_tag = ""
            if mine and class_text ~= "" then
                meta_tag = "Your class: " .. class_text
            elseif mine then
                meta_tag = "Your class"
            elseif class_text ~= "" then
                meta_tag = class_text
            end
            local plain_meta = date_text
            if meta_tag ~= "" then
                plain_meta = plain_meta ~= "" and (plain_meta .. " (" .. meta_tag .. ")") or meta_tag
            end

            local head_chunks = split_news_segment(selected.title or "", 120)
            if #head_chunks == 0 then head_chunks = {""} end
            for hi, chunk in ipairs(head_chunks) do
                local is_last = hi == #head_chunks
                add(chunk, is_last and plain_meta or "", nil, nil, mine, nil, {
                    kind = "news_head",
                    headline = chunk,
                    meta_text = is_last and date_text or "",
                    meta_tag = is_last and meta_tag or "",
                    mine = mine,
                    cont = hi > 1,
                    more = not is_last,
                })
            end

            local blocks = parse_news_article_blocks(selected)
            if #blocks == 0 then
                add("", "No article text available.", nil, nil, false, nil, {
                    kind = "news_body",
                    text = "No article text available.",
                    muted = true,
                })
            else
                for bi, blk in ipairs(blocks) do
                    add("", blk.text, nil, nil, false, nil, {
                        kind = blk.kind,
                        text = blk.text,
                        cont = blk.cont,
                        more = blk.more,
                        first = bi == 1,
                    })
                end
            end
            return
        end
        s.news_selected_id = nil
        s.news_order = nil
        if s.desk then
            s.desk.offset = 0
            s.desk._page_stack = {}
            close_news_input()
        end
    end

    s.news_order = nil
    local function emit_card(entry)
        local n = entry.item
        local mine = is_mine(n)
        local date_text = format_news_date(n.published_at)
        local aid = entry.id
        local open_action = function() return open_article(aid, displayed_ids) end
        add(n.title or "", n.summary or "", nil, open_action, mine, nil, {
            kind = "news_card",
            headline = n.title or "",
            summary = n.summary or "",
            date = date_text,
            mine = mine,
            read = entry.read,
        })
    end

    for i = 1, #unread_items do
        emit_card(unread_items[i])
    end

    if #read_items > 0 then
        local expanded = (s.news_read_open == nil) and (#unread_items == 0) or (s.news_read_open == true)
        local toggle_read = function()
            s.news_read_open = not expanded
            if s.desk then
                if s.desk.stop_drag then s.desk:stop_drag() end
                s.desk._page_stack = {}
                s.desk._page_key = nil
            end
            return true
        end
        add("Read (" .. tostring(#read_items) .. ")", "", nil, toggle_read, false, nil, {
            kind = "news_read_toggle",
            count = #read_items,
            expanded = expanded,
        })
        if expanded then
            for i = 1, #read_items do
                emit_card(read_items[i])
            end
        end
    end
end

function Pages.Coach(s, add)
    local feed = s.api.TigerQuartermasterCoachData or {}
    local goals, trends = {}, {}
    for _, g in ipairs(feed.member_goals or {}) do
        if g.character == s.me then goals[#goals + 1] = g end
    end
    for _, r in ipairs(feed.trends or {}) do
        if r.character == s.me and #trends < 3 then trends[#trends + 1] = r end
    end
    if #goals == 0 and #trends == 0 then return end
    if #goals > 0 then
        add("28-day goals", "", nil, nil, false, nil, {kind = "section"})
        for _, g in ipairs(goals) do
            local st_txt = cap_word(tostring(g.state or ""))
            add("28 days · " .. g.boss .. " · " .. (g.metric_name or g.metric),
                value(g.value_then) .. " to " .. value(g.checked_value) .. "   Target " .. value(g.target) .. "   " .. st_txt,
                nil, nil, false, nil, {
                    kind = "table_row",
                    cols = {
                        {text = g.boss .. " · " .. (g.metric_name or g.metric), x = 8, w = 240, align = "LEFT", tone = "ink", bold = true},
                        {text = value(g.value_then) .. " to " .. value(g.checked_value) .. " (target " .. value(g.target) .. ")", x = 252, w = 210, align = "RIGHT", tone = "dim"},
                        {text = st_txt, x = 468, w = 84, align = "RIGHT", tone = tostring(g.state or ""):lower() == "met" and "ok" or "warn"},
                    },
                })
        end
    end
    if #trends > 0 then
        add("Recent raids", "Kills   Deaths   Parse   Active", nil, nil, false, nil, {
            kind = "section",
            cols = {
                {text = "Raid", x = 8, w = 180, align = "LEFT"},
                {text = "Kills", x = 196, w = 72, align = "RIGHT"},
                {text = "Deaths", x = 276, w = 72, align = "RIGHT"},
                {text = "Parse", x = 356, w = 88, align = "RIGHT"},
                {text = "Active", x = 452, w = 100, align = "RIGHT"},
            },
        })
        for _, r in ipairs(trends) do
            add("Raid " .. r.raid_id .. (r.partial and " · Partial" or ""),
                r.kills .. " kills   " .. r.deaths .. " deaths   Parse " .. value(r.parse) .. "   Active " .. value(r.active_pct) .. "%",
                nil, nil, false, nil, {
                    kind = "table_row",
                    cols = {
                        {text = "Raid " .. tostring(r.raid_id) .. (r.partial and " · Partial" or ""), x = 8, w = 180, align = "LEFT", tone = "ink", bold = true},
                        {text = tostring(r.kills or 0), x = 196, w = 72, align = "RIGHT", tone = "ok"},
                        {text = tostring(r.deaths or 0), x = 276, w = 72, align = "RIGHT", tone = (r.deaths or 0) > 0 and "fail" or "dim"},
                        {text = value(r.parse), x = 356, w = 88, align = "RIGHT", tone = "ink"},
                        {text = value(r.active_pct) .. "%", x = 452, w = 100, align = "RIGHT", tone = "dim"},
                    },
                })
        end
    end
end
