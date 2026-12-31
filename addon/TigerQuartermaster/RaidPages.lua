local _, ns = ...
local Pages, Client = ns.MemberPages, ns.ClientAdapter

local function duration_text(sec)
    local ui = ns.UI
    if ui and ui.format_duration then return ui.format_duration(sec) end
    return math.ceil(math.max(0, sec or 0) / 60) .. " min"
end

local function clock_ms(ms)
    local ui = ns.UI
    if ui and ui.format_clock_ms then return ui.format_clock_ms(ms) end
    return string.format("%.1fs", (ms or 0) / 1000)
end

local function cap_word(str)
    if type(str) ~= "string" or str == "" then return "" end
    return str:sub(1, 1):upper() .. str:sub(2)
end

local function member_class(s, name)
    for _, m in ipairs(s.members or {}) do
        if m.name == name and m.class then return m.class end
    end
    local g = s.guild and s.guild[name]
    if g and g.class then return g.class end
    return nil
end

function Pages.Summons(s, add)
    local zone
    for _, m in ipairs(s.members) do if m.name == s.me then zone = m.zone end end
    if not zone or zone == "" then
        if s.desk and s.desk._rendering then
            s.desk.empty_override = {
                title = "Your zone is unavailable.",
                body = "Enter an instance or wait for the raid roster to report your zone.",
            }
        else
            add("Your zone is unavailable.", "Enter the instance first.")
        end
        return
    end
    local targets = {}
    for _, m in ipairs(s.members) do
        if m.online and m.zone ~= "" and m.zone ~= zone and s.guild[m.name] then
            targets[#targets + 1] = m
        end
    end
    local is_lock = Client.player_class(s.api) == "WARLOCK"
    local shards = is_lock and (Client.item_count(s.api, 6265) or "Unknown") or nil
    if #targets == 0 and not is_lock then return end

    local shard_text = is_lock and ("Soul shards · " .. tostring(shards) .. " in bags") or ""
    add(tostring(#targets) .. " to summon to " .. zone, shard_text, nil, nil, false, nil, {
        kind = "hero",
        figure = tostring(#targets),
        label = "to summon to " .. zone,
        right_text = is_lock and ("Soul shards " .. tostring(shards)) or nil,
    })
    for _, m in ipairs(targets) do
        local whisper_action = function()
            s.summon = {name = m.name, zone = zone, at = Client.now(s.api)}
            s:flush()
            return true, s.summon and "Waiting for chat." or "Whisper sent."
        end
        add(m.name, m.zone, "Copy target", function() return s:copy("/target " .. m.name) end, false, m.index, {
            kind = "person",
            class = m.class,
            action2 = {caption = "Whisper", action = whisper_action},
        })
    end
end

function Pages.Lockouts(s, add)
    local data = s.api.TigerQuartermasterLockoutData or {}
    local now = Client.now(s.api)
    local active, roles, by_char = {}, {}, {}
    local char_list = {}
    for _, row in ipairs(data.lockouts or {}) do
        if row.reset_at and row.reset_at > now then
            active[#active + 1] = row
            local ch = row.character_name or "Unknown"
            if not by_char[ch] then
                by_char[ch] = {name = ch, role = row.role or "Unknown", locks = {}}
                char_list[#char_list + 1] = by_char[ch]
            end
            roles[ch] = row.role or "Unknown"
            by_char[ch].locks[#by_char[ch].locks + 1] = row
        end
    end
    if #active == 0 then return end
    table.sort(char_list, function(a, b) return a.name < b.name end)

    local raids = {"Barrow Deeps", "Onyxia", "Hyjal"}
    local free_cols = {}
    for i, raid in ipairs(raids) do
        local saved, counts = {}, {tank = 0, healer = 0, dps = 0, other = 0}
        for _, row in ipairs(active) do
            if (row.instance_name or ""):find(raid, 1, true) then saved[row.character_name] = true end
        end
        for name, role in pairs(roles) do
            if not saved[name] then
                local r = tostring(role):lower()
                if r == "tank" then counts.tank = counts.tank + 1
                elseif r == "healer" then counts.healer = counts.healer + 1
                elseif r == "dps" or r == "damager" then counts.dps = counts.dps + 1
                else counts.other = counts.other + 1 end
            end
        end
        free_cols[i] = {
            text = "T" .. counts.tank .. " H" .. counts.healer .. " D" .. counts.dps,
            counts = counts,
        }
    end
    local lock_tip = {}
    for i, raid in ipairs(raids) do
        local c = free_cols[i].counts
        local parts = {
            c.tank .. (c.tank == 1 and " tank" or " tanks"),
            c.healer .. (c.healer == 1 and " healer" or " healers"),
            c.dps .. " DPS",
        }
        if (c.other or 0) > 0 then parts[#parts + 1] = c.other .. " other" end
        lock_tip[#lock_tip + 1] = {left = raid, right = table.concat(parts, ", "), tone = "mut", right_tone = "ink"}
    end
    add("Who is free", table.concat(raids, " · "), nil, nil, false, nil, {
        kind = "matrix_row",
        header = true,
        label = "Who is free",
        cols = {{text = raids[1]}, {text = raids[2]}, {text = raids[3]}},
    })
    add(#char_list .. " reports", "", nil, nil, false, nil, {
        kind = "matrix_row",
        label = #char_list .. (#char_list == 1 and " report" or " reports"),
        bold = true,
        cols = free_cols,
        tip_title = "Open roles (" .. #char_list .. (#char_list == 1 and " report)" or " reports)"),
        tip = lock_tip,
    })

    add("Character", "", nil, nil, false, nil, {
        kind = "matrix_row",
        header = true,
        label = "Character",
        cols = {{text = raids[1]}, {text = raids[2]}, {text = raids[3]}},
    })
    local shared_notes = {}
    for _, ch in ipairs(char_list) do
        local cells = {}
        local plain_parts = {}
        for i, raid in ipairs(raids) do
            local match
            for _, row in ipairs(ch.locks) do
                if (row.instance_name or ""):find(raid, 1, true) then match = row; break end
            end
            if match then
                local killed = match.killed_bosses or {}
                local left = duration_text(match.reset_at - now)
                local boss_lbl = #killed == 1 and (killed[1] .. " down")
                    or (#killed > 1 and (#killed .. " bosses down") or ("Save #" .. tostring(match.lockout_id or "?")))
                cells[i] = {text = boss_lbl, sub = left .. " left", tone = "ink"}
                plain_parts[#plain_parts + 1] = match.instance_name .. " #" .. tostring(match.lockout_id or "") .. " (" .. left .. ")"
                shared_notes[#shared_notes + 1] = ch.name .. " " .. match.instance_name .. " #" .. tostring(match.lockout_id or "")
            else
                cells[i] = {text = "Open", tone = "ok"}
            end
        end
        local role_low = tostring(ch.role or ""):lower()
        local role_icon = (role_low == "tank" or role_low == "healer" or role_low == "dps") and role_low or nil
        add(ch.name .. " (" .. ch.role .. ")", table.concat(plain_parts, " · "), nil, nil, false, nil, {
            kind = "matrix_row",
            label = ch.name,
            role_icon = role_icon,
            cols = cells,
        })
    end
    add("Only shared lockouts show here.", table.concat(shared_notes, " · "), nil, nil, false, nil, {kind = "notice"})
end

function Pages.Autopsy(s, add)
    local data = s.api.TigerQuartermasterRecapData or {}
    local pulls = data.pulls or {}
    if #pulls == 0 then return end
    local idx = s.autopsy_pick or 1
    if idx < 1 or idx > #pulls then idx = 1 end
    local pull = pulls[idx]
    local is_wipe = tostring(pull.result or ""):lower() == "wipe"
    local chain = pull.causal_chain or {}
    local beats = {}
    local last_t = 0
    for i = 1, math.min(3, #chain) do
        local e = chain[i]
        beats[i] = e
        if (e.t or 0) > last_t then last_t = e.t or 0 end
    end
    local pull_label = idx == 1 and "Last pull" or ("Pull #" .. (#pulls - idx + 1))
    local result_word = cap_word(tostring(pull.result or ""))
    add(pull.boss .. " · " .. result_word, Client.format_when(s.api, pull.started_at), nil, nil, false, nil, {
        kind = "hero",
        figure = pull.boss,
        status_word = result_word,
        status_tone = is_wipe and "fail" or "ok",
        label = (last_t > 0 and ("at " .. clock_ms(last_t) .. ", ") or "") .. "started " .. Client.format_when(s.api, pull.started_at),
        dropdown = #pulls > 1 and {
            label = pull_label,
            items = function()
                local items = {}
                for i = 1, #pulls do
                    local p = pulls[i]
                    local p_res = cap_word(tostring(p.result or ""))
                    local txt = (i == 1 and "Last pull · " or ("#" .. (#pulls - i + 1) .. " · ")) .. p.boss .. " (" .. p_res .. ")"
                    items[#items + 1] = {text = txt, active = i == idx, action = function()
                        s.autopsy_pick = i
                        if s.desk then s.desk.render() end
                    end}
                end
                return items
            end,
        } or nil,
    })

    if #beats > 0 then
        local t_min = beats[1].t or 0
        local t_max = math.max(t_min + 1, beats[#beats].t or t_min + 1)
        local span = math.max(1, t_max - t_min)
        local nodes = {}
        for i, e in ipairs(beats) do
            local pct = #beats == 1 and 90 or math.floor(15 + ((e.t or t_min) - t_min) / span * 80)
            nodes[i] = {num = i, pct = pct, is_death = e.kind == "death"}
        end
        add("Timeline", clock_ms(t_min) .. " to " .. clock_ms(t_max), nil, nil, false, nil, {
            kind = "timeline",
            beats = nodes,
            start_lbl = clock_ms(t_min),
            end_lbl = clock_ms(t_max),
        })
    end

    local mana_rows = {}
    for i, e in ipairs(beats) do
        local is_death = e.kind == "death"
        local label = e.kind == "fast_swing" and "Fast swing · possible parry haste"
            or e.kind == "cc_break" and "CC break"
            or cap_word(tostring(e.kind or "event"):gsub("_", " "))
        local parts = {}
        if type(e.source) == "string" and e.source ~= "" then parts[#parts + 1] = e.source end
        if type(e.spell) == "string" and e.spell ~= "" then parts[#parts + 1] = e.spell end
        if type(e.target) == "string" and e.target ~= "" then parts[#parts + 1] = e.target end
        if type(e.extra) == "string" and e.extra ~= "" then parts[#parts + 1] = e.extra end
        local detail = table.concat(parts, " · ")
        add(clock_ms(e.t) .. "   " .. label, detail, nil, nil, is_death, nil, {
            kind = "beat",
            num = i,
            time = clock_ms(e.t),
            headline = label,
            detail = detail,
            is_death = is_death,
        })
        for name, pct in pairs(e.healer_mana_pct or {}) do
            mana_rows[#mana_rows + 1] = {name = name, pct = tonumber(pct) or 0}
        end
    end
    if #mana_rows > 0 then
        table.sort(mana_rows, function(a, b)
            if a.pct ~= b.pct then return a.pct < b.pct end
            return a.name < b.name
        end)
        add("Healer mana when it ended", "", nil, nil, false, nil, {kind = "section"})
        for _, h in ipairs(mana_rows) do
            local tone = h.pct <= 20 and "fail" or h.pct <= 40 and "warn" or "ok"
            add("Healer mana", h.name .. " " .. h.pct .. "%", nil, nil, false, nil, {
                kind = "bar_row",
                label = h.name,
                pct = math.max(0, math.min(100, h.pct)),
                bar_tone = tone,
                right_text = h.pct .. "%",
            })
        end
    end
end

function Pages.Survival(s, add)
    local me = Client.player_name(s.api)
    local death = s.app.raid_tools and s.app.raid_tools.personal_death
    local found_pull, found_card
    for _, pull in ipairs((s.api.TigerQuartermasterRecapData or {}).pulls or {}) do
        for _, card in ipairs(pull.survival or {}) do
            if me ~= "" and card.name == me then
                found_pull, found_card = pull, card
                break
            end
        end
        if found_card then break end
    end
    if not found_card then return end

    local trail = found_card.trail or {}
    local last_hit = trail[#trail]
    local death_time = last_hit and clock_ms(last_hit.t) or found_pull.boss
    local killer = last_hit and (last_hit.spell or "damage") or found_pull.boss
    local extra_ticks = tonumber(found_card.extra_ground_ticks) or 0
    add(found_pull.boss .. " · Last five seconds",
        "You died to " .. killer .. (extra_ticks > 0 and (" · " .. extra_ticks .. " extra periodic ticks") or ""),
        nil, nil, false, nil, {
            kind = "hero",
            figure = death_time,
            label = "you died to " .. killer,
            tag = extra_ticks > 0 and (extra_ticks .. " extra ticks") or nil,
            tag_tone = "warn",
        })

    if #trail > 0 then
        local max_amt = 1
        for _, hit in ipairs(trail) do
            local a = tonumber(hit.amount) or 0
            if a > max_amt then max_amt = a end
        end
        add("Your last five seconds", "", nil, nil, false, nil, {kind = "section"})
        for i, hit in ipairs(trail) do
            local is_killing = i == #trail
            local amt = tonumber(hit.amount) or 0
            local spell = hit.spell or "Hit"
            local pct = math.max(4, math.floor(amt / max_amt * 100 + 0.5))
            add(clock_ms(hit.t) .. "   " .. spell, (hit.source or "") .. "   " .. tostring(amt), nil, nil, is_killing, nil, {
                kind = "bar_row",
                time = clock_ms(hit.t),
                label = spell,
                pct = pct,
                bar_tone = is_killing and "fail" or "mut",
                right_text = tostring(amt),
            })
        end
    end

    local ready_text = "Not recorded for this death."
    if death and death.name == me and death.start and math.abs(death.start - found_pull.started_at) < 15 then
        if death.items and #death.items > 0 then
            ready_text = table.concat(death.items, ", ")
        elseif death.ready == false then
            ready_text = "No personal defensives were ready."
        end
    end
    add("What you still had", ready_text, nil, nil, false, nil, {kind = "notice"})
end

local function bench_detail(s, name, timer)
    return name .. " · " .. math.max(0, (s:minute() or 0) - timer.from_minute) .. " min"
end

function Pages.Bench(s, add)
    if not s.officer then return end
    local raid = s:raid()
    local data = s.app.live_state.data or {}
    local present, raid_list = {}, {}
    for _, m in ipairs(s.members or {}) do
        present[m.name] = true
        if s.guild[m.name] then raid_list[#raid_list + 1] = m.name end
    end
    table.sort(raid_list)

    local active_bench, candidates = {}, {}
    local seen = {}
    for name, timer in pairs(s.db.standby or {}) do
        if timer.raid_id == raid.id and s.guild[name] then
            seen[name] = true
            local nights = (data.bench_nights_30d or {})[s.mains[name] or name] or 0
            active_bench[#active_bench + 1] = {name = name, timer = timer, nights = nights, online = s.guild[name].online == true}
        end
    end
    table.sort(active_bench, function(a, b) return a.name < b.name end)

    local function candidate(name)
        if not s.guild[name] or present[name] or seen[name] then return end
        seen[name] = true
        local nights = (data.bench_nights_30d or {})[s.mains[name] or name]
        candidates[#candidates + 1] = {name = name, nights = nights, online = s.guild[name].online == true}
    end
    for _, event in ipairs(ns.Calendar.events()) do
        if event.kind == "raid" and event.starts_at == raid.starts_at then
            for _, option in ipairs(event.options) do
                for _, name in ipairs(option.waiting or {}) do candidate(name) end
                for _, name in ipairs(option.confirmed or {}) do candidate(name) end
            end
        end
    end
    for name in pairs(data.bench_nights_30d or {}) do candidate(name) end
    -- Online first, offline last; fewest 30-day bench nights first.
    table.sort(candidates, function(a, b)
        if a.online ~= b.online then return a.online end
        if a.nights == b.nights then return a.name < b.name end
        return (a.nights or math.huge) < (b.nights or math.huge)
    end)

    if not raid.id and #active_bench == 0 and #candidates == 0 then return end

    local minute = s:minute()
    add(tostring(#active_bench) .. " on the bench", minute and ("Raid minute " .. minute) or "", nil, nil, false, nil, {
        kind = "hero",
        figure = tostring(#active_bench),
        label = "on the bench",
        right_text = minute and ("Raid minute " .. minute) or nil,
    })

    if not s.incoming and active_bench[1] then s.incoming = active_bench[1].name end
    if s.incoming and not (s.db.standby or {})[s.incoming] then s.incoming = active_bench[1] and active_bench[1].name or nil end
    local can_swap = s.outgoing ~= nil and s.incoming ~= nil
    add("Swap a player", (s.outgoing or "Pick from raid") .. " <-> " .. (s.incoming or "Pick from bench"),
        "Swap", function() return s:sub(s.incoming, s.outgoing) end, false, nil, {
            kind = "swap_bar",
            out_label = s.outgoing or "Pick from raid",
            in_label = s.incoming or "Pick from bench",
            can_swap = can_swap,
            out_items = function()
                local items = {}
                for _, name in ipairs(raid_list) do
                    items[#items + 1] = {text = name, active = s.outgoing == name, action = function()
                        s.outgoing = name
                        if s.desk then s.desk.render() end
                    end}
                end
                if #items == 0 then items[1] = {text = "No raid members", hint = true} end
                return items
            end,
            in_items = function()
                local items = {}
                for _, b in ipairs(active_bench) do
                    items[#items + 1] = {text = b.name, active = s.incoming == b.name, action = function()
                        s.incoming = b.name
                        if s.desk then s.desk.render() end
                    end}
                end
                if #items == 0 then items[1] = {text = "Nobody on the bench", hint = true} end
                return items
            end,
        })

    if s.db.bench and s.db.bench.queue and #s.db.bench.queue > 0 then
        local bench_n = #s.db.bench.queue
        add(bench_n == 1 and "1 bench time not sent yet" or (bench_n .. " bench times not sent yet"),
            "Last reply · " .. (s.db.bench.last_result or "None"), nil, nil, false, nil, {kind = "notice"})
    end

    if #active_bench > 0 then
        add("On the bench now", "Last 30 days", nil, nil, false, nil, {
            kind = "section",
            cols = {
                {text = "On the bench now", x = 8, w = 220, align = "LEFT"},
                {text = "Last 30 days", x = 236, w = 120, align = "LEFT"},
            },
        })
        for _, row in ipairs(active_bench) do
            local mins = math.max(0, (minute or 0) - row.timer.from_minute)
            local n_txt = row.nights == 1 and "1 night" or (tostring(row.nights) .. " nights")
            add(row.name, mins .. " min tonight · " .. n_txt, "Stop",
                function() return s:bench(row.name, true) end, false, nil, {
                    kind = "person",
                    class = member_class(s, row.name),
                    highlight_own = true,
                    sub = mins .. " min tonight",
                    pips = math.min(4, row.nights or 0),
                    pips_text = n_txt,
                    action2 = {caption = "Swap in", action = function() return s:sub(row.name, s.outgoing) end},
                })
        end
    end

    if #candidates > 0 then
        add("Next in turn, fewest bench nights first", "", nil, nil, false, nil, {
            kind = "section",
            cols = {
                {text = "Next in turn, fewest bench nights first", x = 8, w = 360, align = "LEFT"},
            },
        })
        for _, row in ipairs(candidates) do
            local n = row.nights
            local n_txt = n and (n == 1 and "1 night" or (n .. " nights")) or "Unknown"
            local detail = (row.online and "Online" or "Offline") .. " · 30 days · " .. n_txt
            add(row.name, detail, row.online and "Bench" or nil,
                row.online and function() return s:bench(row.name) end or nil, false, nil, {
                    kind = "person",
                    class = member_class(s, row.name),
                    offline = not row.online,
                    sub = row.online and "Online" or "Offline",
                    pips = n and math.min(4, n) or 0,
                    pips_text = n_txt,
                })
        end
    end

    add("Add someone else", "Start a bench timer by full game name.", "Add someone else", function()
        return s:input("Type the standby member's full game name.", function(name) return s:bench(name) end)
    end, false, nil, {kind = "quiet_link"})
end

function Pages.Closeout(s, add)
    if not s.officer then return end
    local state, raid, now = s.app.state, s:raid(), Client.now(s.api)
    local bags = Client.container_counts(s.api, false)
    local delivered, roster, spans, unclaimed, open = {}, false, {}, {}, {}
    for _, ev in ipairs(s.db.outbox or {}) do
        if ev.raid_id == raid.id and raid.id then
            if ev.kind == "given" and ev.slot_key then delivered[ev.slot_key] = true end
            if ev.kind == "roster" and type(raid.starts_at) == "number" and ev.at >= raid.starts_at + 3600 then roster = true end
        end
    end
    for _, r in ipairs(state.night_awards or {}) do
        if r.status == "no_claims" and not r.reported_to then unclaimed[#unclaimed + 1] = r.name
        elseif r.winner and not delivered[r.slot_key] and not state.delivered_slots[r.slot_key] then open[#open + 1] = r end
    end
    local active_standby = {}
    for name, timer in pairs(s.db.standby or {}) do
        if timer.raid_id == raid.id then active_standby[#active_standby + 1] = {name = name, timer = timer} end
    end
    table.sort(active_standby, function(a, b) return a.name < b.name end)
    for _, row in ipairs((s.db.bench or {}).queue or {}) do
        if row.raid_id == raid.id then spans[#spans + 1] = row.character_name .. " " .. row.from_minute .. "-" .. row.to_minute end
    end
    local upcoming = "No scheduled raid found."
    local has_upcoming = false
    for _, e in ipairs(ns.Calendar.events()) do
        if e.kind == "raid" and e.status == "published" and e.starts_at > now then
            upcoming = e.title .. " · " .. Client.format_when(s.api, e.starts_at)
            has_upcoming = true
            break
        end
    end

    local done1 = #open == 0
    local done2 = #unclaimed == 0
    local done3 = roster and #active_standby == 0
    local done4 = has_upcoming
    local done_n = (done1 and 1 or 0) + (done2 and 1 or 0) + (done3 and 1 or 0) + (done4 and 1 or 0)
    local next_step = not done1 and 1 or not done3 and 3 or 5

    add(done_n .. " of 5 done", "", nil, nil, false, nil, {
        kind = "hero",
        figure = done_n .. " of 5",
        label = "done",
        bar_pct = done_n * 20,
        bar_tone = "ok",
    })

    local step1_sub = #open == 0 and "All awards delivered."
        or (#open == 1 and "1 item is not delivered yet." or (#open .. " items are not delivered yet."))
    if not bags then step1_sub = step1_sub .. " Bag scan unavailable." end
    add("Give out loot", step1_sub, nil, nil, false, nil, {
        kind = "checklist",
        step = 1,
        done = done1,
    })
    local primary_give_used = false
    for _, r in ipairs(open) do
        local in_bags = bags and (bags[r.item_id] or 0) > 0
        local tag_txt = not bags and "Bags unknown" or (in_bags and "In your bags" or "Not in your bags")
        local give_primary = next_step == 1 and not primary_give_used and in_bags
        if give_primary then primary_give_used = true end
        local give_action = function()
            if s.app and s.app.handle_action then s.app.handle_action("open_loot_give", r.slot_key) end
            return true
        end
        local reassign_action = function()
            if s:roster() and s.officer and s.app.is_active_writer(s.info) then
                s.app.handle_action("reassign_offline", r.slot_key)
            end
        end
        add(r.name, "To " .. r.winner, "Reassign", reassign_action, false, nil, {
            kind = "checklist",
            indent = true,
            item_id = r.item_id,
            quality = r.quality or 4,
            tag = tag_txt,
            tag_tone = in_bags and "ok" or "warn",
            primary = give_primary,
            action_left = {caption = "Give", action = give_action, primary = give_primary},
            tip = {
                {left = "Winner", right = tostring(r.winner), tone = "mut", right_tone = "ink"},
                {left = tag_txt, tone = in_bags and "ok" or "warn"},
            },
        })
    end

    add("Bank or disenchant", #unclaimed > 0 and table.concat(unclaimed, ", ") or "No unclaimed items.", nil, nil, false, nil, {
        kind = "checklist",
        step = 2,
        done = done2,
    })

    local bench_sub = (roster and "60-minute roster saved." or "Check the 60-minute roster.")
        .. (#spans > 0 and (" Saved: " .. table.concat(spans, ", ")) or "")
    add("Save the bench", bench_sub, nil, nil, false, nil, {
        kind = "checklist",
        step = 3,
        done = done3,
    })
    for i, entry in ipairs(active_standby) do
        add(bench_detail(s, entry.name, entry.timer), "Active bench timer", "Stop timer",
            function() return s:bench(entry.name, true) end, false, nil, {
                kind = "checklist",
                indent = true,
                primary = next_step == 3 and i == 1,
            })
    end

    add("Check the next raid", upcoming, nil, nil, false, nil, {
        kind = "checklist",
        step = 4,
        done = done4,
    })

    add("Log out to upload now", "Paste /logout in chat to upload tonight's records.", "Copy /logout",
        function() return s:copy("/logout") end, false, nil, {
            kind = "checklist",
            step = 5,
            done = false,
            primary = next_step == 5,
        })
end
