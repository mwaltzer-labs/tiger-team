local _, ns = ...
local Ops, Client, UI = ns.GuildOps, ns.ClientAdapter, ns.UI
local K, call = UI.kit, Client.method
local C, T = K.tokens.color, K.tokens
local PRICE_X = {21, 208, 240, 272, 335, 398, 442}
local PRICE_W = {184, 29, 29, 60, 60, 41, 112}
local ENCHANT = {slot_w = 72, pip_x = 84, pip_w = 4, pip_h = 10, item_off = 84, gap = 5}
local MENU_TOGGLED = {}

local ICONS = {
    Closeout = "checks", Bench = "groups", Summons = "timer", Duties = "strategy", Autopsy = "recap", Survival = "recap",
    Passport = "passport", Simulator = "standings", Catalog = "loot", Bounties = "groups", Coach = "guide",
    Market = "history", Bank = "records", Lockouts = "events", Directory = "directory", News = "info",
}

local EMPTY_SPEC = {
    Closeout = {title = "No raid tonight", body = "This list fills itself when a raid starts."},
    Bench = {title = "No raid tonight", body = "You can start a bench timer after the raid starts."},
    Summons = {title = "Nobody needs a summon", body = "Everyone in the raid is in your zone."},
    Duties = {title = "No duties for you yet", body = "A raid lead gives jobs in #raid-strategies."},
    Autopsy = {title = "No wipe report yet", body = "Wipe reports arrive after the next guild data update."},
    Survival = {title = "You have not died tonight", body = "Your last five seconds show here after a death."},
    Passport = {title = "Open this on your main", body = "Your profile belongs to your confirmed main."},
    Simulator = {title = "No standings yet", body = "Your place shows here after the next guild data update."},
    Catalog = {title = "No loot lists yet", body = "The Loot & Gear Officer publishes the prized list."},
    Bounties = {title = "Nobody has posted a goal", body = "Post the first one. Guildmates can join your run.", cta = "Add a goal"},
    Coach = {title = "No coach goals yet", body = "Your 28-day goals and your last three raids show here."},
    Market = {title = "No prices yet", body = "Prices arrive after the next guild data update."},
    Bank = {title = "No shared stock", body = "An officer scans the guild bank in game to share stock."},
    Lockouts = {title = "Nobody has shared a lockout", body = "Share yours, and the guild can plan a run around it.", cta = "Share my lockouts"},
    Directory = {title = "No directory yet", body = "Mains and alts arrive after the next guild data update."},
    News = {title = "Nothing new", body = "Class changes and guild news show here."},
}

local SUBTITLE = {
    Passport = "Your confirmed main's raid spec, 6-raid prized priority, enchants, and resistance gear.",
    Coach = "Your personal 28-day boss goals from Discord and recent raid trends.",
    Catalog = "Prized raid drops, class BiS rankings, season drop counts, and current guild owners.",
    Closeout = "End-of-raid officer checklist to finish loot delivery, stop bench timers, and upload records.",
    Simulator = "Preview how a credit change shifts your rank across Ordinary, Prized, and Offspec.",
    Duties = "Your personal boss assignments and raid macros from Discord #raid-strategies.",
    Summons = "Online guild raiders outside your current zone who still need a summon.",
    Bench = "Officer standby timers for 60-minute attendance credit, raid swaps, and 30-day bench rotation.",
    Autopsy = "Key turning points and ending healer mana from each analyzed boss pull.",
    Survival = "Your personal last five seconds before death, avoidable ticks, and unused defensives.",
    Market = "Auction House buyouts vs. reagent craft costs and disenchant values for raid prep.",
    Bank = "Shared guild bank stock plus your own characters' local bags and banks.",
    Lockouts = "Shared raid saves and open roles across guild characters this reset.",
    Bounties = "Dungeon and item goals matched with guildmates into five-player group runs.",
    Directory = "Confirmed mains, linked alts, raid crews, and guild profession gaps from Discord.",
    News = "WoW Forever class changes, server updates, and guild announcements.",
}

local function tone_color(name)
    if name == "ok" then return C.ok end
    if name == "warn" then return C.warn end
    if name == "fail" then return C.fail end
    if name == "mut" then return C.mut end
    if name == "dim" then return C.dim end
    if name == "brand" or name == "accent" then return C.accent end
    if name == "info" then return C.info end
    return C.ink
end

local NO_TOOLTIP_KIND = {
    controls = true, section = true, swap_bar = true, sim_bar = true, sim_cards = true,
    empty_row = true, quiet_link = true, timeline = true, passport_resist = true,
    passport_metrics = true, news_card = true, news_bar = true, news_head = true,
    news_h2 = true, news_h3 = true, news_bullet = true, news_body = true,
    news_read_toggle = true,
}

local function resolve_tip_lines(raw, with_header)
    if type(raw) ~= "table" or #raw == 0 then return nil end
    local out = {}
    if with_header then
        out[1] = {left = " "}
        out[2] = {left = "Quartermaster", color = tone_color("brand")}
    end
    for i = 1, #raw do
        local e = raw[i]
        if type(e) == "table" then
            local c = type(e.color) == "table" and e.color or (e.tone and tone_color(e.tone) or C.ink)
            local rc = type(e.right_color) == "table" and e.right_color or (e.right_tone and tone_color(e.right_tone) or nil)
            out[#out + 1] = {left = e.left, right = e.right, color = c, right_color = rc, wrap = e.wrap == true}
        elseif type(e) == "string" then
            out[#out + 1] = {left = e, color = C.ink}
        end
    end
    return out
end

local function enchant_tooltip(api, hover_frame)
    local item = hover_frame and hover_frame._enchant
    if not item or not item.item_id then return end
    Client.show_item_tooltip(api, hover_frame, item.item_id)
    Client.append_tooltip(api, {
        {left = " "},
        {left = "Quartermaster", color = tone_color("brand")},
        {left = tostring(item.slot or "Slot") .. " has no enchant", color = tone_color("warn")},
    })
end

local function row_tooltip(api, slot)
    local row = slot and slot.row
    if not row then return end
    local m = row.meta or {}
    local k = m.kind or "default"
    if m.header == true or NO_TOOLTIP_KIND[k] then return end

    if ((k == "table_row" or k == "catalog_row" or k == "checklist") and m.item_id) then
        Client.show_item_tooltip(api, slot.frame, m.item_id)
        local extra = resolve_tip_lines(m.tip, true)
        if extra then Client.append_tooltip(api, extra) end
        return
    end

    if type(m.tip) == "table" and #m.tip > 0 then
        local title = m.tip_title or m.p_name or m.run_title or m.label or row.title or ""
        Client.info_tooltip(api, slot.frame, title, resolve_tip_lines(m.tip, false))
        return
    end

    local truncated = {}
    local function check_fs(fs)
        if not fs or call(fs, "IsShown") ~= true or call(fs, "IsTruncated") ~= true then return end
        local txt = call(fs, "GetText")
        if type(txt) == "string" and txt ~= "" then
            truncated[#truncated + 1] = txt
        end
    end
    check_fs(slot.title)
    check_fs(slot.body)
    check_fs(slot.hero)
    check_fs(slot.right_fs)
    check_fs(slot.tag)
    for i = 1, #slot.cols do check_fs(slot.cols[i]) end
    for i = 1, #slot.sub_cols do check_fs(slot.sub_cols[i]) end
    if #truncated == 0 then return end

    local title
    if slot.title and call(slot.title, "IsShown") == true then
        local t = call(slot.title, "GetText")
        if type(t) == "string" and t ~= "" then title = t end
    end
    if not title and slot.cols[1] and call(slot.cols[1], "IsShown") == true then
        local t = call(slot.cols[1], "GetText")
        if type(t) == "string" and t ~= "" then title = t end
    end
    if not title then
        title = (type(row.title) == "string" and row.title ~= "" and row.title) or truncated[1]
    end
    local seen = {[title] = true}
    local lines = {}
    for i = 1, #truncated do
        local txt = truncated[i]
        if not seen[txt] then
            seen[txt] = true
            lines[#lines + 1] = {left = txt, color = C.dim, wrap = true}
        end
    end
    Client.info_tooltip(api, slot.frame, title, #lines > 0 and lines or nil)
end

local function slot_tooltip_owner(api, slot)
    if not slot then return nil end
    if Client.tooltip_owned(api, slot.frame) then return "slot" end
    local hovers = slot.cards and slot.cards[2] and slot.cards[2].enchant_hovers
    if hovers then
        for i = 1, #hovers do
            if Client.tooltip_owned(api, hovers[i]) then return i end
        end
    end
    return nil
end

local function make_btn(api, parent, w, h, text, click)
    local b = K.make_button(api, parent, w, h or 24, text, nil, click)
    return b
end

local function style_btn(b, primary, disabled)
    if primary and not disabled then
        K.set_primary(b)
    else
        K.style_choice_button(b, "action", false)
    end
    call(b.button, disabled and "Disable" or "Enable")
    call(b.button, "SetAlpha", disabled and 0.45 or 1)
end

local function set_item_icon(api, tex, item_id, fallback, item_name)
    if not tex then return end
    local path = (item_id or item_name) and Client.get_item_icon(api, item_id, item_name) or nil
    if path then
        call(tex, "SetTexture", path)
        call(tex, "SetVertexColor", unpack(C.white))
    else
        call(tex, "SetTexture", K.MEDIA .. (fallback or "loot"))
        call(tex, "SetVertexColor", unpack(C.mut))
    end
end

local function target_button(api, line, anchor, index)
    if Client.reload_blocked(api) then return end
    if not index or not anchor then
        if line.target then call(line.target, "Hide") end
        return
    end
    if line.target == nil then
        line.target = Client.create_target_button(api) or false
        if line.target then
            local function align()
                if Client.reload_blocked(api) then return end
                local x, y = call(anchor, "GetCenter")
                if not x or not y then call(line.target, "Hide"); return end
                local scale = (call(anchor, "GetEffectiveScale") or 1) / (call(api.UIParent, "GetEffectiveScale") or 1)
                local w, h = call(anchor, "GetWidth"), call(anchor, "GetHeight")
                if x ~= line.x or y ~= line.y or scale ~= line.scale or w ~= line.tw or h ~= line.th then
                    line.x, line.y, line.scale, line.tw, line.th = x, y, scale, w, h
                    if w and h then call(line.target, "SetSize", w, h) end
                    call(line.target, "SetScale", scale)
                    call(line.target, "ClearAllPoints")
                    call(line.target, "SetPoint", "CENTER", api.UIParent, "BOTTOMLEFT", x, y)
                end
                if not call(line.target, "IsShown") then call(line.target, "Show") end
            end
            line.align = align
            call(line.target, "SetSize", call(anchor, "GetWidth"), call(anchor, "GetHeight"))
            call(line.target, "SetFrameStrata", call(anchor, "GetFrameStrata") or "DIALOG")
            call(line.target, "SetFrameLevel", (call(anchor, "GetFrameLevel") or 1) + 2)
            call(anchor, "HookScript", "OnHide", function()
                call(anchor, "SetScript", "OnUpdate", nil)
                if not Client.reload_blocked(api) then call(line.target, "Hide") end
            end)
            call(anchor, "HookScript", "OnEnter", function()
                if line.target_active and not Client.reload_blocked(api) then
                    line.align()
                    call(anchor, "SetScript", "OnUpdate", line.align)
                end
            end)
            call(anchor, "HookScript", "OnLeave", function()
                call(anchor, "SetScript", "OnUpdate", nil)
            end)
            call(anchor, "HookScript", "OnShow", function()
                if line.target_active and not Client.reload_blocked(api) then line.align() end
            end)
        end
    end
    if not line.target then return end
    if not pcall(line.target.SetAttribute, line.target, "unit", "raid" .. index) then
        line.target_active = nil
        call(anchor, "SetScript", "OnUpdate", nil)
        if not Client.reload_blocked(api) then call(line.target, "Hide") end
        return
    end
    line.target_active = true
    if call(anchor, "IsVisible") then line.align() end
    return true
end

local function wrap_lines(text, width_px, char_px)
    if type(text) ~= "string" or text == "" then return 1 end
    local plain = text:gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "")
    local max_chars = math.max(8, math.floor((width_px or 300) / (char_px or 5.4)))
    local lines = 0
    for segment in (plain .. "\n"):gmatch("([^\n]*)\n") do
        if segment == "" then
            lines = lines + 1
        else
            local used = 0
            lines = lines + 1
            for word in segment:gmatch("%S+") do
                local wl = #word
                if used > 0 and used + 1 + wl > max_chars then
                    lines = lines + 1
                    used = wl
                else
                    used = used > 0 and (used + 1 + wl) or wl
                end
                while used > max_chars do
                    lines = lines + 1
                    used = used - max_chars
                end
            end
        end
    end
    return math.max(1, lines)
end

local function measure_width(fs, text, char_w)
    local measured = call(fs, "GetUnboundedStringWidth") or call(fs, "GetStringWidth")
    if type(measured) == "number" and measured > 0 then return math.ceil(measured) end
    local clean = type(text) == "string" and text:gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "") or ""
    return math.ceil(#clean * (char_w or 12))
end

local function measure_wrapped_height(fs, text, width_px, line_h, char_px)
    local real_h = call(fs, "GetStringHeight")
    if type(real_h) == "number" and real_h > 0 then
        return math.ceil(real_h)
    end
    local unbounded = call(fs, "GetUnboundedStringWidth") or call(fs, "GetStringWidth")
    if type(unbounded) == "number" and unbounded > 0 and width_px and width_px > 0 then
        local plain = type(text) == "string" and text:gsub("|c%x%x%x%x%x%x%x%x", ""):gsub("|r", "") or ""
        local px_per_char = unbounded / math.max(1, #plain)
        return math.max(line_h, wrap_lines(plain, width_px, math.max(1, px_per_char)) * line_h)
    end
    return math.max(line_h, wrap_lines(text, width_px, char_px) * line_h)
end

local function duty_body_height(row)
    local m = row and row.meta or {}
    local body = m.body or (row and row.text) or ""
    return math.max(14, wrap_lines(body, UI.PAGE.W - 132, 5.4) * 14)
end

local function passport_metrics_card_height(m)
    local list = (m and m.enchants) or {}
    if #list == 0 then return 110 end
    local inner_w = math.floor((UI.PAGE.W - 8) / 2) - 20
    local item_w = math.max(80, inner_w - ENCHANT.item_off)
    local ly = 52
    for i = 1, #list do
        local lh = math.max(14, wrap_lines(list[i].name or "", item_w, 5.4) * 14)
        ly = ly + lh + ENCHANT.gap
    end
    return math.max(110, (ly - ENCHANT.gap) + 14)
end

local function news_badge_text(m)
    local date = type(m and m.date) == "string" and m.date or ""
    if m and m.read then
        return date ~= "" and ("Read · " .. date) or "Read"
    end
    if m and m.mine and date ~= "" then return "Your class · " .. date end
    if m and m.mine then return "Your class" end
    return date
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

local function utf8_safe_cut(str, cut)
    if cut >= #str then return #str end
    while cut > 0 do
        local next_b = str:byte(cut + 1)
        if not next_b or next_b < 128 or next_b >= 192 then break end
        cut = cut - 1
    end
    return cut
end

local function truncate_for_lines(text, width_px, char_px, max_lines)
    if type(text) ~= "string" or text == "" then return "" end
    if wrap_lines(text, width_px, char_px) <= max_lines then return text end
    local per_line = math.max(8, math.floor((width_px or 300) / (char_px or 8.0)))
    local budget = math.max(8, per_line * max_lines - 3)
    if #text <= budget then return text end
    local slice = text:sub(1, budget + 1)
    local sp = slice:match("^.*()%s")
    local cut = (sp and sp > math.floor(budget * 0.5)) and (sp - 1) or budget
    cut = utf8_safe_cut(text, cut)
    local trimmed = trim_odd_pipe(text:sub(1, cut):gsub("[%s,.;:]+$", ""))
    if trimmed == "" then
        local safe_budget = utf8_safe_cut(text, budget)
        trimmed = trim_odd_pipe(text:sub(1, safe_budget > 0 and safe_budget or budget))
    end
    return trimmed .. "..."
end

local function news_card_layout(row, width, title_fs, body_fs, tag_fs)
    local m = row and row.meta or {}
    local is_read = m.read == true
    local title_x = is_read and 12 or 26
    local badge = news_badge_text(m)
    local tag_w = 0
    if badge ~= "" then
        if tag_fs then
            Client.apply_font(tag_fs, T.type.small, false, true)
            call(tag_fs, "SetText", badge)
            tag_w = math.min(144, math.max(46, math.ceil(measure_width(tag_fs, badge, 5.8) * 1.07) + 4))
        else
            tag_w = math.min(144, math.max(46, math.ceil(#badge * 6.2) + 4))
        end
    end
    local title_w = tag_w > 0 and math.max(120, width - title_x - 12 - tag_w - 8) or (width - title_x - 12)
    local headline = truncate_for_lines(m.headline or (row and row.title) or "", title_w, 8.0, 2)
    local summary = m.summary or (row and row.text) or ""
    local title_lines
    if title_fs then
        Client.apply_font(title_fs, T.type.title, false, true)
        call(title_fs, "SetWidth", title_w)
        call(title_fs, "SetWordWrap", true)
        call(title_fs, "SetMaxLines", 2)
        call(title_fs, "SetText", headline)
        local raw_th = measure_wrapped_height(title_fs, headline, title_w, 20, 8.0)
        title_lines = math.min(2, math.max(1, math.ceil(raw_th / 20)))
    else
        title_lines = math.min(2, wrap_lines(headline, title_w, 8.0))
    end
    local title_h = title_lines * 20
    local summary_h = 0
    if summary ~= "" then
        if body_fs then
            Client.apply_font(body_fs, T.type.small, false, true)
            call(body_fs, "SetWidth", width - 24)
            call(body_fs, "SetWordWrap", true)
            call(body_fs, "SetText", summary)
            local raw_sh = measure_wrapped_height(body_fs, summary, width - 24, 14, 5.4)
            summary_h = math.max(1, math.ceil(raw_sh / 14)) * 14
        else
            summary_h = wrap_lines(summary, width - 24, 5.4) * 14
        end
    end
    local content_h = summary_h > 0 and (title_h + 4 + summary_h) or title_h
    local card_h = math.max(summary_h > 0 and 68 or 52, content_h + 24)
    local top_y = math.max(10, math.floor((card_h - content_h) / 2 + 2))
    local body_y = top_y + title_h + 4
    return card_h, top_y, body_y, title_x, title_w, tag_w, badge, headline, summary
end

local function news_head_layout(row, width, title_fs, body_fs)
    local m = row and row.meta or {}
    local inner_w = width - 24
    local headline = m.headline or (row and row.title) or ""
    local meta_text = m.meta_text or (row and row.text) or ""
    local top_pad = m.cont and 2 or 12
    local bottom_pad = m.more and 2 or 12
    local title_h
    if title_fs then
        Client.apply_font(title_fs, T.type.title, false, true)
        call(title_fs, "SetWidth", inner_w)
        call(title_fs, "SetWordWrap", true)
        call(title_fs, "SetMaxLines", 0)
        call(title_fs, "SetText", headline)
        local raw_th = measure_wrapped_height(title_fs, headline, inner_w, 20, 8.0)
        title_h = math.max(1, math.ceil(raw_th / 20)) * 20
    else
        title_h = wrap_lines(headline, inner_w, 8.0) * 20
    end
    local meta_h = 0
    if meta_text ~= "" then
        if body_fs then
            Client.apply_font(body_fs, T.type.small, false, true)
            call(body_fs, "SetWidth", inner_w)
            call(body_fs, "SetWordWrap", true)
            call(body_fs, "SetText", meta_text)
            local raw_mh = measure_wrapped_height(body_fs, meta_text, inner_w, 14, 5.4)
            meta_h = math.max(1, math.ceil(raw_mh / 14)) * 14
        else
            meta_h = wrap_lines(meta_text, inner_w, 5.4) * 14
        end
    end
    local meta_y = top_pad + title_h + 4
    local head_h = meta_h > 0 and (meta_y + meta_h + bottom_pad) or (top_pad + title_h + bottom_pad)
    return head_h, top_pad, meta_y, headline, meta_text
end

local function news_h2_layout(row, width, title_fs)
    local m = row and row.meta or {}
    local inner_w = width - 24
    local text = m.text or (row and row.text) or ""
    local top_pad = m.cont and 2 or (m.first and 8 or 12)
    local bottom_pad = m.more and 2 or 7
    local text_h
    if title_fs then
        Client.apply_font(title_fs, T.type.title, false, true)
        call(title_fs, "SetWidth", inner_w)
        call(title_fs, "SetWordWrap", true)
        call(title_fs, "SetMaxLines", 0)
        call(title_fs, "SetText", text)
        local raw_h = measure_wrapped_height(title_fs, text, inner_w, 20, 8.0)
        text_h = math.max(1, math.ceil(raw_h / 20)) * 20
    else
        text_h = wrap_lines(text, inner_w, 8.0) * 20
    end
    return math.max(m.cont and 24 or 32, top_pad + text_h + bottom_pad), top_pad, text
end

local function news_h3_layout(row, width, title_fs)
    local m = row and row.meta or {}
    local inner_w = width - 24
    local text = m.text or (row and row.text) or ""
    local top_pad = m.cont and 2 or (m.first and 6 or 8)
    local bottom_pad = m.more and 2 or 4
    local text_h
    if title_fs then
        Client.apply_font(title_fs, T.type.body, true, true)
        call(title_fs, "SetWidth", inner_w)
        call(title_fs, "SetWordWrap", true)
        call(title_fs, "SetMaxLines", 0)
        call(title_fs, "SetText", text)
        local raw_h = measure_wrapped_height(title_fs, text, inner_w, 16, 6.2)
        text_h = math.max(1, math.ceil(raw_h / 16)) * 16
    else
        text_h = wrap_lines(text, inner_w, 6.2) * 16
    end
    return math.max(m.cont and 20 or 26, top_pad + text_h + bottom_pad), top_pad, text
end

local function news_bullet_layout(row, width, body_fs)
    local m = row and row.meta or {}
    local inner_w = width - 32
    local text = m.text or (row and row.text) or ""
    local body_h
    if body_fs then
        Client.apply_font(body_fs, T.type.body, false, true)
        call(body_fs, "SetWidth", inner_w)
        call(body_fs, "SetWordWrap", true)
        call(body_fs, "SetText", text)
        local raw_h = measure_wrapped_height(body_fs, text, inner_w, 16, 6.0)
        body_h = math.max(1, math.ceil(raw_h / 16)) * 16
    else
        body_h = wrap_lines(text, inner_w, 6.0) * 16
    end
    return math.max(24, 4 + body_h + 4), text
end

local function measure_news_body_text(para, width, body_fs, cont, more)
    local inner_w = width - 24
    local top_pad = cont and 0 or 6
    local bottom_pad = more and 0 or 8
    local body_h
    if body_fs then
        Client.apply_font(body_fs, T.type.body, false, true)
        call(body_fs, "SetWidth", inner_w)
        call(body_fs, "SetWordWrap", true)
        call(body_fs, "SetText", para)
        local raw_h = measure_wrapped_height(body_fs, para, inner_w, 16, 6.0)
        body_h = math.max(1, math.ceil(raw_h / 16)) * 16
    else
        body_h = wrap_lines(para, inner_w, 6.0) * 16
    end
    return math.max((cont or more) and 16 or 28, top_pad + body_h + bottom_pad), top_pad
end

local function news_body_layout(row, width, body_fs)
    local m = row and row.meta or {}
    local para = m.text or (row and row.text) or ""
    local h, top_pad = measure_news_body_text(para, width, body_fs, m.cont, m.more)
    return h, para, top_pad
end

local function normalize_news_body_rows(vp, rows, width, max_h)
    local has_body = false
    for i = 1, #rows do
        local m = rows[i] and rows[i].meta
        if m and m.kind == "news_body" then
            has_body = true
            break
        end
    end
    if not has_body then return rows end
    local body_fs = vp._measurer and vp._measurer.body or nil
    local function first_atom(str)
        local len = #str
        if len == 0 then return 0 end
        if str:sub(1, 2) == "||" then return 2 end
        local b = str:byte(1)
        local n = (b >= 240 and b <= 244) and 4 or (b >= 224 and b <= 239) and 3 or (b >= 192 and b <= 223) and 2 or 1
        if n > 1 and len >= n then
            for j = 2, n do
                local cb = str:byte(j)
                if not cb or cb < 128 or cb >= 192 then return 1 end
            end
            return n
        end
        return 1
    end
    local function split_chunk(seg, cont)
        local min_cut = first_atom(seg)
        local function safe_prefix(limit)
            local cut = utf8_safe_cut(seg, limit)
            if cut < min_cut then cut = min_cut end
            local raw = seg:sub(1, cut)
            local trimmed = trim_odd_pipe(raw:gsub("%s+$", ""))
            if trimmed == "" then trimmed = raw end
            return trimmed
        end
        local lo, hi, best = min_cut, #seg - 1, min_cut
        while lo <= hi do
            local mid = math.floor((lo + hi) / 2)
            local cand = safe_prefix(mid)
            if measure_news_body_text(cand, width, body_fs, cont, true) <= max_h then
                best = #cand
                lo = mid + 1
            else
                hi = mid - 1
            end
        end
        local window = seg:sub(1, math.min(#seg, best + 1))
        local sp = window:match("^.*()%s")
        if sp and sp > 1 then
            local w_chunk = trim_odd_pipe(seg:sub(1, sp - 1):gsub("%s+$", ""))
            if #w_chunk >= min_cut and measure_news_body_text(w_chunk, width, body_fs, cont, true) <= max_h then
                return w_chunk
            end
        end
        return safe_prefix(best)
    end
    local out
    for i = 1, #rows do
        local row = rows[i]
        local m = row and row.meta
        if m and m.kind == "news_body" then
            local para = m.text or row.text or ""
            if measure_news_body_text(para, width, body_fs, m.cont, m.more) > max_h then
                if not out then
                    out = {}
                    for k = 1, i - 1 do out[k] = rows[k] end
                end
                local seg = para:match("^%s*(.-)%s*$")
                local orig_cont, orig_more = m.cont == true, m.more == true
                local ci = 0
                while seg ~= "" do
                    ci = ci + 1
                    local cur_cont = orig_cont or ci > 1
                    if measure_news_body_text(seg, width, body_fs, cur_cont, orig_more) <= max_h then
                        out[#out + 1] = {
                            title = row.title, text = seg, caption = row.caption, action = row.action,
                            highlight = row.highlight, target = row.target,
                            meta = {
                                kind = "news_body", text = seg, muted = m.muted,
                                first = m.first and ci == 1 or false,
                                cont = cur_cont, more = orig_more,
                            },
                        }
                        break
                    end
                    local chunk = split_chunk(seg, cur_cont)
                    if #chunk >= #seg then
                        out[#out + 1] = {
                            title = row.title, text = seg, caption = row.caption, action = row.action,
                            highlight = row.highlight, target = row.target,
                            meta = {
                                kind = "news_body", text = seg, muted = m.muted,
                                first = m.first and ci == 1 or false,
                                cont = cur_cont, more = orig_more,
                            },
                        }
                        break
                    end
                    local rest = seg:sub(#chunk + 1):match("^%s*(.-)%s*$")
                    local has_more = rest ~= ""
                    out[#out + 1] = {
                        title = row.title, text = chunk, caption = row.caption, action = row.action,
                        highlight = row.highlight, target = row.target,
                        meta = {
                            kind = "news_body", text = chunk, muted = m.muted,
                            first = m.first and ci == 1 or false,
                            cont = cur_cont, more = has_more or orig_more,
                        },
                    }
                    seg = rest
                end
            elseif out then
                out[#out + 1] = row
            end
        elseif out then
            out[#out + 1] = row
        end
    end
    return out or rows
end

local function row_height(row)
    local m = row and row.meta or {}
    local k = m.kind or "default"
    if k == "hero" then return (m.status_word and m.status_word ~= "") and 56 or 46 end
    if k == "controls" then return 34 end
    if k == "swap_bar" then return 58 end
    if k == "section" then return 24 end
    if k == "table_row" then return 30 end
    if k == "checklist" then return 40 end
    if k == "person" then return 42 end
    if k == "timeline" then return 48 end
    if k == "beat" then return 48 end
    if k == "bar_row" then return 28 end
    if k == "matrix_row" then return m.header and 24 or 34 end
    if k == "bounty_card" then return 108 end
    if k == "catalog_row" then return 54 end
    if k == "sim_bar" then return 48 end
    if k == "sim_cards" then return 92 end
    if k == "passport_alert" then return 54 end
    if k == "passport_metrics" then
        return passport_metrics_card_height(m) + 8
    end
    if k == "passport_resist" then return 58 end
    if k == "duty" then return math.max(74, 28 + duty_body_height(row) + 8 + 16 + 8) end
    if k == "news_card" then local h = news_card_layout(row, UI.PAGE.W); return h end
    if k == "news_read_toggle" then return 28 end
    if k == "news_bar" then return 34 end
    if k == "news_head" then local h = news_head_layout(row, UI.PAGE.W); return h end
    if k == "news_h2" then local h = news_h2_layout(row, UI.PAGE.W); return h end
    if k == "news_h3" then local h = news_h3_layout(row, UI.PAGE.W); return h end
    if k == "news_bullet" then local h = news_bullet_layout(row, UI.PAGE.W); return h end
    if k == "news_body" then local h = news_body_layout(row, UI.PAGE.W); return h end
    if k == "goal_bar" then return 38 end
    if k == "quiet_link" then return 28 end
    if k == "empty_row" then return 110 end
    if k == "notice" then return 44 end
    return 44
end

local function row_gap(row)
    local m = row and row.meta
    local k = m and m.kind
    if k == "news_head" and m.more then return 0 end
    return (k == "hero" or k == "swap_bar" or k == "bounty_card" or k == "news_card" or k == "news_read_toggle" or k == "news_head" or k == "passport_alert") and 6 or 0
end

local function set_bar(bar, w, h, ratio, color)
    if not bar then return end
    bar:set_size(w, h)
    bar:set_color(Client.channels(color or C.ok, 1))
    bar:set_ratio(ratio or 0)
    call(bar.frame, "Show")
end

-- Build a pooled multi-purpose row slot inside the hub page viewport.
local function create_slot(api, parent, width, run_action)
    local f = Client.create_frame(api, "Frame", nil, parent)
    call(f, "SetSize", width, 44)
    local bg = Client.safe_color_texture(f, "BACKGROUND", unpack(C.panel))
    if bg then call(bg, "SetAllPoints", f) end
    local div = K.make_line(f, "bottom", 1, C.rule, "ARTWORK")
    local border = K.add_border(f, unpack(C.stroke))

    local function fs(role, align)
        local t = K.make_font(api, f, role or "GameFontHighlight", align or "LEFT")
        call(t, "SetWordWrap", false)
        return t
    end

    local base_level = call(f, "GetFrameLevel") or 1
    local slot
    slot = {
        api = api, frame = f, bg = bg, div = div, border = border,
        _width = width, _base_level = base_level, _clean = false,
        _d_title = true, _d_body = true, _d_hero = true, _d_status = true,
        _d_right = true, _d_tag = true, _d_step = true, _d_icons = true,
        _d_bar = true, _d_btns = true, _d_card_btn = true, _d_unread = true, _d_search = true, _d_cols = true,
        _d_sub_cols = true, _d_pips = true, _d_att = true, _d_seats = true,
        _d_cards = true, _d_nodes = true, _d_resist = true, _d_frame = true,
        title = fs("GameFontNormal", "LEFT"),
        body = fs("GameFontHighlightSmall", "LEFT"),
        hero = fs("GameFontNormalLarge", "LEFT"),
        status_word = fs("GameFontNormalLarge", "LEFT"),
        right_fs = fs("GameFontHighlightSmall", "RIGHT"),
        tag = fs("GameFontHighlightSmall", "RIGHT"),
        step_fs = fs("GameFontNormal", "CENTER"),
        icon = Client.safe_icon_texture(f, "ARTWORK"),
        check_icon = K.make_icon(f, "ready", 14),
        row_caret = K.make_caret(f, 10),
        unread_dot = Client.safe_color_texture(f, "ARTWORK", unpack(C.brand)),
        bar = UI.make_bar(api, f, 200, 12),
        btn1 = make_btn(api, f, 96, 24, "", function()
            if slot._act1 then run_action(slot._act1) end
        end),
        btn2 = make_btn(api, f, 96, 24, "", function()
            if slot._act2 then run_action(slot._act2) end
        end),
        btn3 = make_btn(api, f, 96, 24, "", function()
            if slot._act3 then run_action(slot._act3) end
        end),
        btn4 = make_btn(api, f, 80, 24, "", function()
            if slot._act4 then run_action(slot._act4) end
        end),
        btn5 = make_btn(api, f, 80, 24, "", function()
            if slot._act5 then run_action(slot._act5) end
        end),
        cols = {},
        sub_cols = {},
        pips = {},
        att_segs = {},
        seats = {},
        cards = {},
        nodes = {},
        resist = {},
    }
    slot._btns = {slot.btn1, slot.btn2, slot.btn3, slot.btn4, slot.btn5}
    if slot.row_caret then call(slot.row_caret, "Hide") end
    for _, b in ipairs(slot._btns) do
        -- Pre-create primary overlay frame and hover underline so slot frame trees stay identical across all pages.
        if not b.above then
            b.above = Client.create_frame(api, "Frame", nil, b.button)
            call(b.above, "SetAllPoints", b.button)
            call(b.label, "SetParent", b.above)
        end
        if not b.hover_line then
            b.hover_line = K.hover_line(b, C.brand)
            if b.hover_line then K.set_bg_color(b.hover_line, Client.channels(C.black, 0)) end
        end
        local caret = K.make_caret(b.button, 10)
        if caret then
            call(caret, "ClearAllPoints")
            call(caret, "SetPoint", "RIGHT", b.button, "RIGHT", -6, 0)
            call(caret, "Hide")
        end
        b.caret = caret
        b._dirty = true
        b._custom_style = true
    end
    Client.apply_font(slot.hero, T.type.figure)
    Client.apply_font(slot.status_word, T.type.figure)
    if slot.unread_dot then
        call(slot.unread_dot, "SetSize", 6, 6)
        call(slot.unread_dot, "Hide")
    end
    call(slot.bar.frame, "SetFrameLevel", base_level + 1)
    for i = 1, 7 do
        slot.cols[i] = fs("GameFontHighlight", "LEFT")
        slot.cols[i]._d_used = true
        slot.sub_cols[i] = fs("GameFontHighlightSmall", "LEFT")
        slot.sub_cols[i]._d_used = true
    end
    for i = 1, 4 do
        local p = Client.safe_color_texture(f, "ARTWORK", unpack(C.track))
        call(p, "SetSize", 6, 6)
        slot.pips[i] = p
    end
    for i = 1, 5 do
        local sf = Client.create_frame(api, "Frame", nil, f)
        call(sf, "SetSize", 104, 28)
        K.make_panel_surface(sf)
        local sic = K.make_icon(sf, "dps", 14)
        call(sic, "ClearAllPoints")
        call(sic, "SetPoint", "LEFT", sf, "LEFT", 6, 0)
        local slbl = K.make_font(api, sf, "GameFontHighlightSmall", "LEFT")
        call(slbl, "SetPoint", "LEFT", sf, "LEFT", 24, K.label_drop(slbl))
        call(slbl, "SetWidth", 74)
        call(slbl, "SetWordWrap", false)
        local idx = i
        local sbtn = make_btn(api, sf, 68, UI.PAGE.ACTION_H, "Join", function()
            if slot.seats[idx]._act then run_action(slot.seats[idx]._act) end
        end)
        call(sbtn.button, "SetPoint", "RIGHT", sf, "RIGHT", -4, 0)
        slot.seats[i] = {frame = sf, icon = sic, label = slbl, btn = sbtn}
    end
    for i = 1, 3 do
        local cf = Client.create_frame(api, "Frame", nil, f)
        call(cf, "SetSize", 180, 84)
        call(cf, "SetFrameLevel", base_level + 1)
        K.make_panel_surface(cf)
        local clbl = K.make_font(api, cf, "GameFontHighlightSmall", "LEFT")
        call(clbl, "SetPoint", "TOPLEFT", cf, "TOPLEFT", 10, -8)
        call(clbl, "SetWidth", 160)
        local crank = K.make_font(api, cf, "GameFontNormalLarge", "LEFT")
        Client.apply_font(crank, T.type.figure)
        call(crank, "SetPoint", "TOPLEFT", cf, "TOPLEFT", 10, -24)
        call(crank, "SetWidth", 160)
        local cdiff = K.make_font(api, cf, "GameFontHighlightSmall", "LEFT")
        call(cdiff, "SetPoint", "TOPLEFT", cf, "TOPLEFT", 10, -52)
        call(cdiff, "SetWidth", 160)
        local ccred = K.make_font(api, cf, "GameFontHighlightSmall", "LEFT")
        call(ccred, "SetPoint", "TOPLEFT", cf, "TOPLEFT", 10, -68)
        call(ccred, "SetWidth", 160)
        local cextra = K.make_font(api, cf, "GameFontHighlightSmall", "LEFT")
        call(cextra, "SetPoint", "TOPLEFT", cf, "TOPLEFT", 10, -84)
        call(cextra, "SetWidth", 160)
        call(cextra, "Hide")
        local cmore, cslot_labels, cpips, cenchant_hovers = {}, nil, nil, nil
        if i == 2 then
            cslot_labels, cpips, cenchant_hovers = {}, {}, {}
            for mi = 1, 10 do
                local mfs = K.make_font(api, cf, "GameFontHighlightSmall", "LEFT")
                call(mfs, "SetWidth", 160)
                call(mfs, "Hide")
                cmore[mi] = mfs
            end
            for ei = 1, 13 do
                local sfs = K.make_font(api, cf, "GameFontHighlightSmall", "LEFT")
                Client.apply_font(sfs, T.type.smallBold, false, true)
                call(sfs, "SetWidth", ENCHANT.slot_w)
                call(sfs, "SetWordWrap", false)
                call(sfs, "Hide")
                cslot_labels[ei] = sfs
                local pip = Client.safe_color_texture(cf, "ARTWORK", unpack(C.track))
                if pip then
                    call(pip, "SetSize", ENCHANT.pip_w, ENCHANT.pip_h)
                    if type(pip.SetSnapToPixelGrid) == "function" then call(pip, "SetSnapToPixelGrid", true) end
                    if type(pip.SetTexelSnappingBias) == "function" then call(pip, "SetTexelSnappingBias", 0) end
                    call(pip, "Hide")
                end
                cpips[ei] = pip
                local hf = Client.create_frame(api, "Frame", nil, cf)
                if hf then
                    call(hf, "EnableMouse", true)
                    call(hf, "SetFrameLevel", base_level + 3)
                    call(hf, "SetScript", "OnEnter", function(self) enchant_tooltip(api, self) end)
                    call(hf, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
                    call(hf, "Hide")
                end
                cenchant_hovers[ei] = hf
            end
        end
        slot.cards[i] = {frame = cf, label = clbl, rank = crank, diff = cdiff, credit = ccred, extra = cextra,
            more = cmore, slot_labels = cslot_labels, pips = cpips, enchant_hovers = cenchant_hovers, _d_layout = true}
    end
    -- Parent attendance progress segments to card[1] above its opaque panel background.
    local att_bar = Client.create_frame(api, "Frame", nil, slot.cards[1].frame)
    call(att_bar, "SetAllPoints", slot.cards[1].frame)
    call(att_bar, "SetFrameLevel", (call(slot.cards[1].frame, "GetFrameLevel") or (base_level + 1)) + 2)
    call(att_bar, "Hide")
    slot.att_bar = att_bar
    for i = 1, 6 do
        local seg = Client.safe_color_texture(att_bar, "ARTWORK", unpack(C.track))
        call(seg, "SetSize", 38, 6)
        slot.att_segs[i] = seg
    end
    for i = 1, 3 do
        local nf = Client.create_frame(api, "Frame", nil, f)
        call(nf, "SetSize", 20, 20)
        call(nf, "SetFrameLevel", base_level + 4)
        local nbg = Client.safe_color_texture(nf, "BACKGROUND", unpack(C.control))
        if nbg then call(nbg, "SetAllPoints", nf) end
        local nbd = K.add_border(nf, unpack(C.edge))
        local ntxt = K.make_font(api, nf, "GameFontNormal", "CENTER")
        call(ntxt, "SetAllPoints", nf)
        slot.nodes[i] = {frame = nf, bg = nbg, border = nbd, text = ntxt}
    end
    for i = 1, 4 do
        local rf = Client.create_frame(api, "Frame", nil, f)
        call(rf, "SetSize", 130, 26)
        local rbg = Client.safe_color_texture(rf, "BACKGROUND", unpack(C.control))
        if rbg then call(rbg, "SetAllPoints", rf) end
        local rval = K.make_font(api, rf, "GameFontNormal", "LEFT")
        call(rval, "SetPoint", "LEFT", rf, "LEFT", 10, K.label_drop(rval))
        call(rval, "SetWidth", 44)
        local rlbl = K.make_font(api, rf, "GameFontHighlightSmall", "LEFT")
        call(rlbl, "SetPoint", "LEFT", rf, "LEFT", 56, K.label_drop(rlbl))
        call(rlbl, "SetWidth", 68)
        slot.resist[i] = {frame = rf, val = rval, label = rlbl}
    end

    -- Search box embedded for controls rows.
    local sbox = Client.create_search_box(api, f)
    if sbox then
        call(sbox, "SetSize", 220, 24)
        local sbg = Client.safe_color_texture(sbox, "BACKGROUND", unpack(C.dark))
        if sbg then call(sbg, "SetAllPoints", sbox) end
        K.add_border(sbox, unpack(C.controlEdge))
        local shint = K.make_font(api, sbox, "GameFontDisableSmall", "LEFT")
        call(shint, "SetPoint", "LEFT", sbox, "LEFT", 8, K.label_drop(shint))
        call(shint, "SetWidth", 204)
        Client.safe_text_color(shint, unpack(C.mut))
        call(sbox, "SetScript", "OnTextChanged", function(self)
            local txt = call(self, "GetText") or ""
            call(shint, txt == "" and "Show" or "Hide")
            if slot._on_search and not slot._syncing_search then
                slot._on_search(txt)
            end
        end)
        call(sbox, "SetScript", "OnEscapePressed", function(self) call(self, "ClearFocus") end)
        call(sbox, "SetScript", "OnEnterPressed", function(self) call(self, "ClearFocus") end)
        slot.search = sbox
        slot.search_hint = shint
    end

    -- Pooled clickable card button (fill-only hover) for interactive card rows such as News.
    local card_btn = Client.create_frame(api, "Button", nil, f)
    if card_btn then
        call(card_btn, "SetAllPoints", f)
        call(card_btn, "SetFrameLevel", base_level + 1)
        call(card_btn, "EnableMouse", true)
        call(card_btn, "RegisterForClicks", "LeftButtonUp")
        local card_hover = Client.safe_color_texture(card_btn, "HIGHLIGHT", unpack(C.rowHover))
        if card_hover then call(card_hover, "SetAllPoints", card_btn) end
        call(card_btn, "SetScript", "OnClick", function()
            if slot._card_act then run_action(slot._card_act) end
        end)
        call(card_btn, "Hide")
        slot.card_btn = card_btn
    end

    call(f, "EnableMouse", true)
    call(f, "SetScript", "OnEnter", function()
        row_tooltip(api, slot)
    end)
    call(f, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
    call(f, "Hide")
    return slot
end

local function reset_fs(fs, font_token, bold, justify_h, color)
    if not fs then return end
    fs._d_used = false
    call(fs, "Hide")
    call(fs, "ClearAllPoints")
    Client.apply_font(fs, font_token, bold, true)
    call(fs, "SetJustifyH", justify_h or "LEFT")
    call(fs, "SetJustifyV", "MIDDLE")
    call(fs, "SetWordWrap", false)
    call(fs, "SetMaxLines", 0)
    call(fs, "SetText", "")
    Client.safe_text_color(fs, unpack(color or C.ink))
end

local function reset_slot(slot)
    if slot_tooltip_owner(slot.api, slot) then
        Client.hide_item_tooltip(slot.api)
    end
    if slot._clean then return end
    slot._act1, slot._act2, slot._act3, slot._act4, slot._act5, slot._on_search = nil, nil, nil, nil, nil, nil
    slot.row = nil
    if slot.target_active then
        slot.target_active = nil
        call(slot.btn1.button, "SetScript", "OnUpdate", nil)
        if slot.target and not Client.reload_blocked(slot.api) then call(slot.target, "Hide") end
    end
    if slot._d_title then slot._d_title = false; reset_fs(slot.title, T.type.section, false, "LEFT", C.ink) end
    if slot._d_body then slot._d_body = false; reset_fs(slot.body, T.type.small, false, "LEFT", C.dim) end
    if slot._d_hero then slot._d_hero = false; reset_fs(slot.hero, T.type.figure, false, "LEFT", C.ink) end
    if slot._d_status then slot._d_status = false; reset_fs(slot.status_word, T.type.figure, false, "LEFT", C.ink) end
    if slot._d_right then slot._d_right = false; reset_fs(slot.right_fs, T.type.small, false, "RIGHT", C.ink) end
    if slot._d_tag then slot._d_tag = false; reset_fs(slot.tag, T.type.small, false, "RIGHT", C.ink) end
    if slot._d_step then slot._d_step = false; reset_fs(slot.step_fs, T.type.section, false, "CENTER", C.mut) end
    if slot._d_icons then
        slot._d_icons = false
        if slot.icon then
            call(slot.icon, "Hide")
            call(slot.icon, "ClearAllPoints")
            call(slot.icon, "SetVertexColor", unpack(C.white))
        end
        if slot.check_icon then
            call(slot.check_icon, "Hide")
            call(slot.check_icon, "ClearAllPoints")
            call(slot.check_icon, "SetVertexColor", unpack(C.white))
        end
        if slot.row_caret then
            call(slot.row_caret, "Hide")
            call(slot.row_caret, "ClearAllPoints")
        end
    end
    if slot._d_bar then
        slot._d_bar = false
        if slot.bar and slot.bar.frame then
            call(slot.bar.frame, "Hide")
            call(slot.bar.frame, "ClearAllPoints")
            call(slot.bar.frame, "SetFrameLevel", slot._base_level + 1)
            slot.bar:set_ratio(0)
        end
    end
    if slot._d_btns then
        slot._d_btns = false
        for i = 1, #slot._btns do
            local b = slot._btns[i]
            if b._dirty then
                b._dirty = false
                call(b.button, "Hide")
                call(b.button, "Enable")
                call(b.button, "SetAlpha", 1)
                if b._custom_style then
                    b._custom_style = false
                    K.style_choice_button(b, "main", false)
                    K.set_border_color(b.glow, Client.channels(C.mut, 1))
                    K.set_bg_color(b.hover, Client.channels(C.white, T.alpha.hover))
                    if b.hover_line then K.set_bg_color(b.hover_line, Client.channels(C.black, 0)) end
                    call(b.button, "SetScript", "OnEnter", nil)
                    call(b.button, "SetScript", "OnLeave", nil)
                end
                call(b.label, "ClearAllPoints")
                call(b.label, "SetPoint", "CENTER", b.button, "CENTER", 0, K.label_drop(b.label, true))
                call(b.label, "SetWidth", 88)
                call(b.label, "SetJustifyH", "CENTER")
                call(b.label, "SetJustifyV", "MIDDLE")
                call(b.label, "SetWordWrap", false)
                if b.caret then call(b.caret, "Hide") end
            end
        end
    end
    if slot._d_card_btn then
        slot._d_card_btn = false
        slot._card_act = nil
        if slot.card_btn then
            slot.card_btn.qmAction = nil
            call(slot.card_btn, "Hide")
        end
    end
    if slot._d_unread then
        slot._d_unread = false
        if slot.unread_dot then
            call(slot.unread_dot, "Hide")
            call(slot.unread_dot, "ClearAllPoints")
        end
    end
    if slot._d_search then
        slot._d_search = false
        if slot.search then
            call(slot.search, "Hide")
            call(slot.search, "ClearAllPoints")
        end
    end
    if slot._d_cols then
        slot._d_cols = false
        for i = 1, #slot.cols do
            if slot.cols[i]._d_used then reset_fs(slot.cols[i], T.type.body, false, "LEFT", C.ink) end
        end
    end
    if slot._d_sub_cols then
        slot._d_sub_cols = false
        for i = 1, #slot.sub_cols do
            if slot.sub_cols[i]._d_used then reset_fs(slot.sub_cols[i], T.type.small, false, "LEFT", C.mut) end
        end
    end
    if slot._d_pips then
        slot._d_pips = false
        for i = 1, #slot.pips do
            local p = slot.pips[i]
            call(p, "Hide")
            call(p, "ClearAllPoints")
            K.set_bg_color(p, unpack(C.track))
        end
    end
    if slot._d_att then
        slot._d_att = false
        if slot.att_bar then call(slot.att_bar, "Hide") end
        for i = 1, #slot.att_segs do
            local seg = slot.att_segs[i]
            call(seg, "Hide")
            call(seg, "ClearAllPoints")
            K.set_bg_color(seg, unpack(C.track))
        end
    end
    if slot._d_seats then
        slot._d_seats = false
        for i = 1, #slot.seats do
            local s = slot.seats[i]
            s._act = nil
            call(s.frame, "Hide")
            call(s.frame, "ClearAllPoints")
            call(s.btn.button, "Enable")
            call(s.btn.button, "SetAlpha", 1)
        end
    end
    if slot._d_cards then
        slot._d_cards = false
        for i = 1, #slot.cards do
            local c = slot.cards[i]
            call(c.frame, "Hide")
            call(c.frame, "ClearAllPoints")
            call(c.frame, "SetSize", 180, 84)
            call(c.frame, "SetFrameLevel", slot._base_level + 1)
            if c._d_layout then
                c._d_layout = false
                reset_fs(c.label, T.type.small, false, "LEFT", C.mut)
                call(c.label, "SetPoint", "TOPLEFT", c.frame, "TOPLEFT", 10, -8)
                call(c.label, "SetWidth", 160)
                call(c.label, "Show")
                reset_fs(c.rank, T.type.figure, false, "LEFT", C.ink)
                call(c.rank, "SetPoint", "TOPLEFT", c.frame, "TOPLEFT", 10, -24)
                call(c.rank, "SetWidth", 160)
                call(c.rank, "Show")
                reset_fs(c.diff, T.type.small, false, "LEFT", C.dim)
                call(c.diff, "SetPoint", "TOPLEFT", c.frame, "TOPLEFT", 10, -52)
                call(c.diff, "SetWidth", 160)
                call(c.diff, "Show")
                reset_fs(c.credit, T.type.small, false, "LEFT", C.ink)
                call(c.credit, "SetPoint", "TOPLEFT", c.frame, "TOPLEFT", 10, -68)
                call(c.credit, "SetWidth", 160)
                call(c.credit, "Show")
                reset_fs(c.extra, T.type.small, false, "LEFT", C.dim)
                call(c.extra, "SetPoint", "TOPLEFT", c.frame, "TOPLEFT", 10, -84)
                call(c.extra, "SetWidth", 160)
                for mi = 1, #(c.more or {}) do
                    reset_fs(c.more[mi], T.type.small, false, "LEFT", C.dim)
                    call(c.more[mi], "SetWidth", 160)
                end
                for si = 1, #(c.slot_labels or {}) do
                    reset_fs(c.slot_labels[si], T.type.smallBold, false, "LEFT", C.ink)
                    call(c.slot_labels[si], "SetWidth", ENCHANT.slot_w)
                end
                for pi = 1, #(c.pips or {}) do
                    local pip = c.pips[pi]
                    if pip then
                        call(pip, "Hide")
                        call(pip, "ClearAllPoints")
                        K.set_bg_color(pip, unpack(C.track))
                    end
                end
                for hi = 1, #(c.enchant_hovers or {}) do
                    local hf = c.enchant_hovers[hi]
                    if hf then
                        hf._enchant = nil
                        call(hf, "Hide")
                        call(hf, "ClearAllPoints")
                    end
                end
            end
        end
    end
    if slot._d_nodes then
        slot._d_nodes = false
        for i = 1, #slot.nodes do
            local n = slot.nodes[i]
            call(n.frame, "Hide")
            call(n.frame, "ClearAllPoints")
            call(n.frame, "SetFrameLevel", slot._base_level + 4)
        end
    end
    if slot._d_resist then
        slot._d_resist = false
        for i = 1, #slot.resist do
            local r = slot.resist[i]
            call(r.frame, "Hide")
            call(r.frame, "ClearAllPoints")
        end
    end
    if slot._d_frame then
        slot._d_frame = false
        call(slot.frame, "SetSize", slot._width, 44)
        call(slot.frame, "SetAlpha", 1)
        call(slot.frame, "SetFrameLevel", slot._base_level)
        K.set_bg_color(slot.bg, unpack(C.panel))
        K.set_border_color(slot.border, Client.channels(C.black, 0))
        call(slot.div, "Show")
    end
    slot._clean = true
end

local function paint_slot(api, slot, row, width, desk_render)
    local prev_tip = slot_tooltip_owner(api, slot)
    reset_slot(slot)
    slot._clean = false
    slot._d_frame = true
    slot.row = row
    local m = row.meta or {}
    local k = m.kind or "default"
    local h = row_height(row)
    call(slot.frame, "SetSize", width, h)

    local function place(widget, x, y, w)
        widget._d_used = true
        if widget == slot.title then slot._d_title = true
        elseif widget == slot.body then slot._d_body = true
        elseif widget == slot.hero then slot._d_hero = true
        elseif widget == slot.status_word then slot._d_status = true
        elseif widget == slot.right_fs then slot._d_right = true
        elseif widget == slot.tag then slot._d_tag = true
        elseif widget == slot.step_fs then slot._d_step = true
        else
            for ci = 1, #slot.cols do
                if widget == slot.cols[ci] then slot._d_cols = true; break
                elseif widget == slot.sub_cols[ci] then slot._d_sub_cols = true; break end
            end
        end
        call(widget, "ClearAllPoints")
        call(widget, "SetPoint", "TOPLEFT", slot.frame, "TOPLEFT", x, -y)
        if w then call(widget, "SetWidth", w) end
        call(widget, "Show")
    end
    local function place_btn(btn, x, y, w, caption, act, primary, disabled)
        slot._d_btns = true
        btn._dirty = true
        if primary then btn._custom_style = true end
        call(btn.button, "ClearAllPoints")
        call(btn.button, "SetPoint", "TOPLEFT", slot.frame, "TOPLEFT", x, -y)
        call(btn.button, "SetSize", w, 24)
        call(btn.label, "SetWidth", math.max(16, w - 8))
        call(btn.label, "SetText", caption or "")
        style_btn(btn, primary, disabled)
        call(btn.button, "Show")
        return act
    end
    local function place_dropdown(btn, x, y, w, caption, act)
        place_btn(btn, x, y, w, caption or "", act, false, false)
        call(btn.label, "ClearAllPoints")
        call(btn.label, "SetPoint", "LEFT", btn.button, "LEFT", 8, K.label_drop(btn.label, true))
        call(btn.label, "SetWidth", math.max(24, w - 24))
        call(btn.label, "SetJustifyH", "LEFT")
        if btn.caret then
            K.set_caret(btn.caret, false)
            K.set_caret_color(btn.caret, Client.channels(C.mut))
            call(btn.caret, "Show")
        end
        return function()
            if act then act() end
            return MENU_TOGGLED
        end
    end

    if k == "hero" then
        K.set_border_color(slot.border, unpack(C.stroke))
        call(slot.div, "Hide")
        local right_w = 12
        if m.bar_pct ~= nil then right_w = 180
        elseif m.toggles then
            right_w = 16
            for i = 1, #m.toggles do
                right_w = right_w + math.max(54, #m.toggles[i].label * 7 + 16) + 4
            end
        elseif m.dropdown then right_w = 132
        elseif m.tag then right_w = 156
        elseif m.right_text then right_w = 176 end
        local fig_txt = m.figure or ""
        local has_status = m.status_word and m.status_word ~= ""
        call(slot.hero, "SetWidth", width - right_w - 24)
        call(slot.hero, "SetText", fig_txt)
        local fig_w = math.min(width - right_w - (has_status and 96 or 24), math.max(1, measure_width(slot.hero, fig_txt, 13)))
        place(slot.hero, 12, has_status and 9 or 12, fig_w + 4)
        Client.safe_text_color(slot.hero, unpack(C.ink))
        local fx = 12 + fig_w + 12
        if has_status then
            call(slot.status_word, "SetWidth", 120)
            call(slot.status_word, "SetText", m.status_word)
            local sw_w = math.min(120, math.max(28, measure_width(slot.status_word, m.status_word, 13)))
            place(slot.status_word, fx, 9, sw_w + 4)
            Client.safe_text_color(slot.status_word, unpack(tone_color(m.status_tone)))
            place(slot.body, 12, 37, math.max(120, width - right_w - 20))
        else
            place(slot.body, fx, 20, math.max(60, width - fx - right_w))
        end
        call(slot.body, "SetText", m.label or "")
        Client.safe_text_color(slot.body, unpack(C.mut))
        if m.bar_pct ~= nil then
            slot._d_bar = true
            call(slot.bar.frame, "ClearAllPoints")
            call(slot.bar.frame, "SetPoint", "RIGHT", slot.frame, "RIGHT", -12, 0)
            set_bar(slot.bar, 160, 8, m.bar_pct / 100, tone_color(m.bar_tone or "ok"))
        elseif m.toggles then
            slot._d_btns = true
            local rx = width - 12
            local btns = {slot.btn1, slot.btn2, slot.btn3}
            for i = #m.toggles, 1, -1 do
                local t = m.toggles[i]
                local b = btns[i]
                if b then
                    b._dirty = true
                    b._custom_style = true
                    local bw = math.max(54, #t.label * 7 + 16)
                    rx = rx - bw
                    call(b.button, "ClearAllPoints")
                    call(b.button, "SetPoint", "TOPLEFT", slot.frame, "TOPLEFT", rx, -11)
                    call(b.button, "SetSize", bw, 24)
                    call(b.label, "SetWidth", math.max(16, bw - 8))
                    call(b.label, "SetText", t.label)
                    K.style_choice_button(b, "main", t.active)
                    call(b.button, "Show")
                    if i == 1 then slot._act1 = t.action
                    elseif i == 2 then slot._act2 = t.action
                    else slot._act3 = t.action end
                    rx = rx - 4
                end
            end
        elseif m.dropdown then
            local bw = 112
            slot._act1 = place_dropdown(slot.btn1, width - bw - 12, has_status and 16 or 11, bw, m.dropdown.label, function()
                UI.menu(api):toggle(slot.btn1.button, m.dropdown.items(), 180)
            end)
        elseif m.tag then
            place(slot.tag, width - 152, 18, 140)
            call(slot.tag, "SetText", m.tag)
            Client.safe_text_color(slot.tag, unpack(tone_color(m.tag_tone)))
        elseif m.right_text then
            place(slot.right_fs, width - 172, 18, 160)
            call(slot.right_fs, "SetText", m.right_text)
            Client.safe_text_color(slot.right_fs, unpack(C.ink))
        end

    elseif k == "controls" then
        K.set_bg_color(slot.bg, unpack(C.base))
        call(slot.div, "Hide")
        local x = 0
        local btn_w = m.button and (m.button.width or 104) or 0
        local drop_w = m.dropdown and (m.dropdown.width or 134) or 0
        if m.search and slot.search then
            slot._d_search = true
            local sw
            if m.filters then
                sw = 204
            elseif m.dropdown and m.button then
                sw = math.max(120, width - drop_w - 8 - btn_w - 8)
            elseif m.dropdown then
                sw = math.max(120, width - drop_w - 8)
            elseif m.button then
                sw = math.max(120, width - btn_w - 8)
            else
                sw = width
            end
            call(slot.search, "ClearAllPoints")
            call(slot.search, "SetPoint", "TOPLEFT", slot.frame, "TOPLEFT", x, -4)
            call(slot.search, "SetSize", sw, 24)
            call(slot.search_hint, "SetWidth", math.max(80, sw - 16))
            call(slot.search_hint, "SetText", m.search.placeholder or "Search")
            slot._syncing_search = true
            if (call(slot.search, "GetText") or "") ~= (m.search.value or "") then
                call(slot.search, "SetText", m.search.value or "")
            end
            slot._syncing_search = nil
            call(slot.search_hint, (m.search.value or "") == "" and "Show" or "Hide")
            slot._on_search = function(txt)
                m.search.on_change(txt)
                desk_render()
            end
            call(slot.search, "Show")
            x = x + sw + 8
        end
        if m.filters then
            slot._d_btns = true
            local btns = {slot.btn1, slot.btn2, slot.btn3}
            for i, fspec in ipairs(m.filters) do
                local b = btns[i]
                if b then
                    b._dirty = true
                    b._custom_style = true
                    local bw = math.max(44, #fspec.label * 7 + 16)
                    call(b.button, "ClearAllPoints")
                    call(b.button, "SetPoint", "TOPLEFT", slot.frame, "TOPLEFT", x, -4)
                    call(b.button, "SetSize", bw, 24)
                    call(b.label, "SetWidth", math.max(16, bw - 8))
                    call(b.label, "SetText", fspec.label)
                    K.style_choice_button(b, "main", fspec.active)
                    call(b.button, "Show")
                    if i == 1 then slot._act1 = fspec.action
                    elseif i == 2 then slot._act2 = fspec.action
                    else slot._act3 = fspec.action end
                    x = x + bw + 4
                end
            end
        end
        if m.dropdown then
            local dw = m.button and drop_w or math.max(96, width - x)
            local dx = m.button and (width - btn_w - 8 - dw) or (width - dw)
            slot._act4 = place_dropdown(slot.btn4, dx, 4, dw, m.dropdown.label, function()
                UI.menu(api):toggle(slot.btn4.button, m.dropdown.items(), math.max(160, dw))
            end)
        end
        if m.button and not m.filters then
            slot._act1 = place_btn(slot.btn1, width - btn_w, 4, btn_w, m.button.label, m.button.action, m.button.primary == true, false)
        end

    elseif k == "swap_bar" then
        K.set_border_color(slot.border, unpack(C.stroke))
        call(slot.div, "Hide")
        place(slot.title, 12, 11, width - 24)
        call(slot.title, "SetText", "Swap a player")
        Client.safe_text_color(slot.title, unpack(C.ink))
        place(slot.cols[1], 12, 36, 28)
        call(slot.cols[1], "SetText", "Out")
        Client.safe_text_color(slot.cols[1], unpack(C.mut))
        slot._act1 = place_dropdown(slot.btn1, 40, 28, 152, m.out_label, function()
            UI.menu(api):toggle(slot.btn1.button, m.out_items(), 170)
        end)
        place(slot.cols[2], 202, 36, 20)
        call(slot.cols[2], "SetText", "In")
        Client.safe_text_color(slot.cols[2], unpack(C.mut))
        slot._act2 = place_dropdown(slot.btn2, 224, 28, 152, m.in_label, function()
            UI.menu(api):toggle(slot.btn2.button, m.in_items(), 170)
        end)
        slot._act3 = place_btn(slot.btn3, width - 108, 28, 96, "Swap", row.action, m.can_swap, not m.can_swap)

    elseif k == "section" then
        K.set_bg_color(slot.bg, unpack(C.head))
        if m.cols and #m.cols > 0 then
            for i, col in ipairs(m.cols) do
                local fs = slot.cols[i]
                if fs then
                    place(fs, col.x, 7, col.w)
                    call(fs, "SetJustifyH", col.align or "LEFT")
                    Client.apply_font(fs, T.type.small, false, true)
                    call(fs, "SetText", col.text or "")
                    Client.safe_text_color(fs, unpack(C.mut))
                end
            end
        else
            place(slot.title, 8, 7, width - 16)
            Client.apply_font(slot.title, T.type.small, false, true)
            call(slot.title, "SetText", row.title or "")
            Client.safe_text_color(slot.title, unpack(C.mut))
        end

    elseif k == "table_row" then
        if m.item_id or m.price then
            slot._d_icons = true
            call(slot.icon, "ClearAllPoints")
            call(slot.icon, "SetPoint", "LEFT", slot.frame, "LEFT", m.price and 3 or 6, 0)
            local icon_sz = m.price and T.icon.inline or 18
            call(slot.icon, "SetSize", icon_sz, icon_sz)
            set_item_icon(api, slot.icon, m.item_id, "loot", m.p_name)
            call(slot.icon, "Show")
        end
        if m.price then
            local have = m.p_have or 0
            local better = m.p_better == true
            local fs1 = slot.cols[1]
            if fs1 then
                place(fs1, PRICE_X[1], 10, PRICE_W[1])
                call(fs1, "SetJustifyH", "LEFT")
                Client.apply_font(fs1, T.type.body, false, true)
                call(fs1, "SetText", m.p_name or "")
                Client.safe_text_color(fs1, unpack(m.quality and K.quality_color(m.quality) or C.ink))
            end
            local fs2 = slot.cols[2]
            if fs2 then
                place(fs2, PRICE_X[2], 10, PRICE_W[2])
                call(fs2, "SetJustifyH", "RIGHT")
                Client.apply_font(fs2, T.type.body, have > 0, true)
                call(fs2, "SetText", m.p_have_txt or tostring(have))
                Client.safe_text_color(fs2, unpack(have > 0 and C.ok or C.mut))
            end
            local bank = m.p_bank
            local fs3 = slot.cols[3]
            if fs3 then
                place(fs3, PRICE_X[3], 10, PRICE_W[3])
                call(fs3, "SetJustifyH", "RIGHT")
                local bank_pos = type(bank) == "number" and bank > 0
                Client.apply_font(fs3, T.type.body, bank_pos, true)
                call(fs3, "SetText", m.p_bank_txt or (bank == nil and "-" or tostring(bank)))
                Client.safe_text_color(fs3, unpack(bank == nil and C.dim or (bank_pos and C.ok or C.mut)))
            end
            local fs4 = slot.cols[4]
            local buy_win = (m.p_has_buy ~= false) and not better
            local craft_win = better or (m.p_has_craft == true and m.p_has_buy == false)
            if fs4 then
                place(fs4, PRICE_X[4], 10, PRICE_W[4])
                call(fs4, "SetJustifyH", "RIGHT")
                Client.apply_font(fs4, T.type.body, buy_win, true)
                call(fs4, "SetText", m.p_buy or "")
                Client.safe_text_color(fs4, unpack(buy_win and C.ink or C.dim))
            end
            local fs5 = slot.cols[5]
            if fs5 then
                place(fs5, PRICE_X[5], 10, PRICE_W[5])
                call(fs5, "SetJustifyH", "RIGHT")
                Client.apply_font(fs5, T.type.body, craft_win, true)
                call(fs5, "SetText", m.p_craft or "")
                Client.safe_text_color(fs5, unpack(craft_win and C.ink or C.dim))
            end
            local fs6 = slot.cols[6]
            if fs6 then
                place(fs6, PRICE_X[6], 10, PRICE_W[6])
                call(fs6, "SetJustifyH", "RIGHT")
                Client.apply_font(fs6, T.type.body, false, true)
                call(fs6, "SetText", m.p_trend or "")
                Client.safe_text_color(fs6, unpack(m.p_warn and C.warn or C.dim))
            end
            local fs7 = slot.cols[7]
            if fs7 then
                place(fs7, PRICE_X[7], 10, PRICE_W[7])
                call(fs7, "SetJustifyH", "RIGHT")
                Client.apply_font(fs7, T.type.body, better, true)
                call(fs7, "SetText", m.p_verdict or "")
                Client.safe_text_color(fs7, unpack(better and C.ok or C.dim))
            end
        elseif m.cols then
            for i = 1, #m.cols do
                local col = m.cols[i]
                local fs = slot.cols[i]
                if fs then
                    place(fs, col.x, 10, col.w)
                    call(fs, "SetJustifyH", col.align or "LEFT")
                    Client.apply_font(fs, T.type.body, col.bold, true)
                    call(fs, "SetText", col.text or "")
                    local clr = col.quality and K.quality_color(col.quality) or tone_color(col.tone)
                    Client.safe_text_color(fs, unpack(clr))
                end
            end
        end

    elseif k == "checklist" then
        local left_x = m.indent and 24 or 10
        if m.done then
            slot._d_icons = true
            call(slot.check_icon, "ClearAllPoints")
            call(slot.check_icon, "SetPoint", "LEFT", slot.frame, "LEFT", left_x, 0)
            call(slot.check_icon, "SetVertexColor", unpack(C.ok))
            call(slot.check_icon, "Show")
            left_x = left_x + 22
        elseif m.step then
            place(slot.step_fs, left_x, 14, 16)
            call(slot.step_fs, "SetText", tostring(m.step))
            Client.safe_text_color(slot.step_fs, unpack(C.mut))
            left_x = left_x + 22
        elseif m.item_id then
            slot._d_icons = true
            call(slot.icon, "ClearAllPoints")
            call(slot.icon, "SetPoint", "LEFT", slot.frame, "LEFT", left_x, 0)
            call(slot.icon, "SetSize", 22, 22)
            set_item_icon(api, slot.icon, m.item_id)
            call(slot.icon, "Show")
            left_x = left_x + 28
        end
        local rx = width - 10
        if row.action and row.caption then
            local bw = math.max(72, #row.caption * 7 + 16)
            rx = rx - bw
            slot._act1 = place_btn(slot.btn1, rx, 8, bw, row.caption, row.action, m.primary and not m.action_left, false)
            rx = rx - 6
        end
        if m.action_left and m.action_left.action then
            local bw = math.max(50, #(m.action_left.caption or "") * 7 + 16)
            rx = rx - bw
            slot._act2 = place_btn(slot.btn2, rx, 8, bw, m.action_left.caption, m.action_left.action, m.action_left.primary, false)
            rx = rx - 6
        end
        if m.tag then
            local tw = 90
            rx = rx - tw
            place(slot.tag, rx, 15, tw)
            call(slot.tag, "SetText", m.tag)
            Client.safe_text_color(slot.tag, unpack(tone_color(m.tag_tone)))
            rx = rx - 6
        end
        local text_w = math.max(120, rx - left_x)
        place(slot.title, left_x, 7, text_w)
        Client.apply_font(slot.title, T.type.section, false, true)
        call(slot.title, "SetText", row.title or "")
        Client.safe_text_color(slot.title, unpack(m.quality and K.quality_color(m.quality) or C.ink))
        place(slot.body, left_x, 23, text_w)
        call(slot.body, "SetText", row.text or "")
        Client.safe_text_color(slot.body, unpack(C.dim))

    elseif k == "person" then
        if m.highlight_own then K.set_bg_color(slot.bg, unpack(C.sel)) end
        local rx = width - 10
        if m.action2 and m.action2.action then
            local bw = 82
            rx = rx - bw
            slot._act2 = place_btn(slot.btn2, rx, 9, bw, m.action2.caption, m.action2.action, false, false)
            rx = rx - 6
        end
        if row.action and row.caption then
            local bw = 86
            rx = rx - bw
            slot._act1 = place_btn(slot.btn1, rx, 9, bw, row.caption, row.action, m.primary, false)
            local secure = row.target and target_button(api, slot, slot.btn1.button, row.target)
            if secure then call(slot.btn1.label, "SetText", "Target") end
            rx = rx - 8
        end
        if m.pips ~= nil then
            slot._d_pips = true
            local px = 236
            for i = 1, 4 do
                local p = slot.pips[i]
                call(p, "ClearAllPoints")
                call(p, "SetPoint", "LEFT", slot.frame, "LEFT", px + (i - 1) * 9, 0)
                K.set_bg_color(p, unpack(i <= m.pips and C.brand or C.track))
                call(p, "Show")
            end
            place(slot.cols[1], px + 40, 16, 74)
            call(slot.cols[1], "SetText", m.pips_text or "")
            Client.safe_text_color(slot.cols[1], unpack(m.offline and C.mut or C.dim))
        end
        local name_w = m.pips ~= nil and 216 or math.max(140, rx - 16)
        place(slot.title, 10, 8, name_w)
        Client.apply_font(slot.title, T.type.section, false, true)
        call(slot.title, "SetText", row.title or "")
        local name_clr = m.class and K.class_color(m.class) or (m.offline and C.dim or C.ink)
        Client.safe_text_color(slot.title, unpack(name_clr))
        place(slot.body, 10, 24, name_w)
        call(slot.body, "SetText", m.sub or row.text or "")
        Client.safe_text_color(slot.body, unpack(m.offline and C.mut or C.dim))

    elseif k == "timeline" then
        slot._d_bar = true
        slot._d_nodes = true
        K.set_border_color(slot.border, unpack(C.stroke))
        call(slot.div, "Hide")
        call(slot.bar.frame, "ClearAllPoints")
        call(slot.bar.frame, "SetFrameLevel", slot._base_level + 1)
        call(slot.bar.frame, "SetPoint", "TOPLEFT", slot.frame, "TOPLEFT", 16, -16)
        set_bar(slot.bar, width - 32, 4, 1, C.track)
        for i, b in ipairs(m.beats or {}) do
            local n = slot.nodes[i]
            if n then
                local nx = 16 + math.floor((width - 52) * (b.pct or 50) / 100)
                call(n.frame, "ClearAllPoints")
                call(n.frame, "SetFrameLevel", slot._base_level + 4)
                call(n.frame, "SetPoint", "TOPLEFT", slot.frame, "TOPLEFT", nx, -8)
                K.set_bg_color(n.bg, unpack(b.is_death and C.fail or C.control))
                K.set_border_color(n.border, unpack(b.is_death and C.stroke or C.edge))
                call(n.text, "SetText", tostring(b.num))
                Client.safe_text_color(n.text, unpack(b.is_death and C.base or C.ink))
                call(n.frame, "Show")
            end
        end
        place(slot.body, 16, 32, 80)
        call(slot.body, "SetText", m.start_lbl or "")
        Client.safe_text_color(slot.body, unpack(C.mut))
        place(slot.right_fs, width - 96, 32, 80)
        call(slot.right_fs, "SetText", m.end_lbl or "")
        Client.safe_text_color(slot.right_fs, unpack(C.mut))

    elseif k == "beat" then
        place(slot.step_fs, 8, 14, 18)
        call(slot.step_fs, "SetText", tostring(m.num or ""))
        Client.safe_text_color(slot.step_fs, unpack(m.is_death and C.fail or C.mut))
        place(slot.cols[1], 30, 14, 42)
        call(slot.cols[1], "SetJustifyH", "RIGHT")
        call(slot.cols[1], "SetText", m.time or "")
        Client.safe_text_color(slot.cols[1], unpack(C.dim))
        place(slot.title, 82, 8, width - 94)
        Client.apply_font(slot.title, T.type.section, false, true)
        call(slot.title, "SetText", m.headline or row.title or "")
        Client.safe_text_color(slot.title, unpack(m.is_death and C.fail or C.ink))
        place(slot.body, 82, 26, width - 94)
        call(slot.body, "SetText", m.detail or row.text or "")
        Client.safe_text_color(slot.body, unpack(C.dim))

    elseif k == "bar_row" then
        local bx = 12
        if m.time then
            place(slot.cols[1], bx, 9, 38)
            call(slot.cols[1], "SetJustifyH", "RIGHT")
            call(slot.cols[1], "SetText", m.time)
            Client.safe_text_color(slot.cols[1], unpack(C.dim))
            bx = bx + 46
        end
        place(slot.cols[2], bx, 9, 124)
        call(slot.cols[2], "SetJustifyH", "LEFT")
        call(slot.cols[2], "SetText", m.label or "")
        Client.safe_text_color(slot.cols[2], unpack(C.ink))
        bx = bx + 130
        local bar_w = width - bx - 66
        slot._d_bar = true
        call(slot.bar.frame, "ClearAllPoints")
        call(slot.bar.frame, "SetPoint", "LEFT", slot.frame, "LEFT", bx, 0)
        set_bar(slot.bar, math.max(60, bar_w), 10, (m.pct or 0) / 100, tone_color(m.bar_tone or "mut"))
        place(slot.right_fs, width - 60, 9, 48)
        Client.apply_font(slot.right_fs, T.type.section, false, true)
        call(slot.right_fs, "SetText", m.right_text or "")
        Client.safe_text_color(slot.right_fs, unpack(C.ink))

    elseif k == "matrix_row" then
        if m.header then K.set_bg_color(slot.bg, unpack(C.head)) end
        local lx = 10
        if m.role_icon then
            slot._d_icons = true
            call(slot.icon, "ClearAllPoints")
            call(slot.icon, "SetPoint", "LEFT", slot.frame, "LEFT", lx, 0)
            call(slot.icon, "SetSize", 14, 14)
            call(slot.icon, "SetTexture", K.MEDIA .. m.role_icon)
            call(slot.icon, "SetVertexColor", unpack(m.role_icon == "tank" and C.info or m.role_icon == "healer" and C.ok or C.fail))
            call(slot.icon, "Show")
            lx = lx + 18
        end
        place(slot.title, lx, m.header and 7 or 12, 146 - lx)
        Client.apply_font(slot.title, m.header and T.type.small or T.type.body, m.bold, true)
        call(slot.title, "SetText", m.label or "")
        Client.safe_text_color(slot.title, unpack(m.header and C.mut or C.ink))
        local col_w = math.floor((width - 154) / 3)
        for i = 1, 3 do
            local c = m.cols and m.cols[i]
            if c then
                local cx = 152 + (i - 1) * col_w
                local fs = slot.cols[i]
                place(fs, cx, m.header and 7 or (c.sub and 5 or 12), col_w - 6)
                Client.apply_font(fs, m.header and T.type.small or T.type.body, false, true)
                call(fs, "SetText", c.text or "")
                Client.safe_text_color(fs, unpack(m.header and C.mut or tone_color(c.tone)))
                if c.sub then
                    local sub = slot.sub_cols[i]
                    place(sub, cx, 20, col_w - 6)
                    call(sub, "SetText", c.sub)
                    Client.safe_text_color(sub, unpack(C.mut))
                end
            end
        end

    elseif k == "bounty_card" then
        slot._d_seats = true
        K.set_border_color(slot.border, unpack(C.stroke))
        call(slot.div, "Hide")
        place(slot.title, 12, 8, 260)
        Client.apply_font(slot.title, T.type.title, false, true)
        call(slot.title, "SetText", m.run_title or row.title or "")
        Client.safe_text_color(slot.title, unpack(C.ink))
        local goal_txt = m.goal or ""
        place(slot.body, 276, 12, 200)
        call(slot.body, "SetText", goal_txt)
        if measure_width(slot.body, goal_txt, 5.2) * 1.07 > 200 then
            local parts = type(m.goals) == "table" and #m.goals > 0 and m.goals or nil
            if not parts then
                parts = {}
                for part in (goal_txt .. ", "):gmatch("(.-), ") do parts[#parts + 1] = part end
            end
            if #parts > 1 then
                goal_txt = tostring(parts[1]) .. " +" .. tostring(#parts - 1)
                call(slot.body, "SetText", goal_txt)
            end
        end
        Client.safe_text_color(slot.body, unpack(C.dim))
        place(slot.right_fs, width - 72, 12, 60)
        call(slot.right_fs, "SetText", m.count_text or "")
        Client.safe_text_color(slot.right_fs, unpack(C.mut))
        for i = 1, 5 do
            local spec = m.seats and m.seats[i]
            local s = slot.seats[i]
            if spec and s then
                call(s.frame, "ClearAllPoints")
                call(s.frame, "SetPoint", "TOPLEFT", slot.frame, "TOPLEFT", 12 + (i - 1) * 108, -34)
                call(s.icon, "SetTexture", K.MEDIA .. (spec.role or "dps"))
                call(s.icon, "SetVertexColor", unpack(spec.role == "tank" and C.info or spec.role == "healer" and C.ok or C.fail))
                if spec.name then
                    call(s.label, "SetText", spec.name)
                    Client.safe_text_color(s.label, unpack(spec.online and C.ink or C.mut))
                    call(s.label, "Show")
                    call(s.btn.button, "Hide")
                    s._act = nil
                elseif spec.join_action then
                    call(s.label, "Hide")
                    call(s.btn.label, "SetText", spec.join_caption or "Join")
                    style_btn(s.btn, false, false)
                    s._act = spec.join_action
                    call(s.btn.button, "Show")
                else
                    call(s.label, "SetText", "Open")
                    Client.safe_text_color(s.label, unpack(C.mut))
                    call(s.label, "Show")
                    call(s.btn.button, "Hide")
                    s._act = nil
                end
                call(s.frame, "Show")
            end
        end
        place(slot.cols[1], 12, 76, width - 240)
        call(slot.cols[1], "SetText", m.foot or "")
        Client.safe_text_color(slot.cols[1], unpack(C.dim))
        local rx = width - 12
        if row.action and row.caption then
            rx = rx - 104
            slot._act1 = place_btn(slot.btn1, rx, 72, 104, row.caption, row.action, m.primary, false)
            rx = rx - 8
        end
        if m.action2 and m.action2.action then
            rx = rx - 104
            slot._act2 = place_btn(slot.btn2, rx, 72, 104, m.action2.caption, m.action2.action, false, false)
        end

    elseif k == "catalog_row" then
        slot._d_icons = true
        call(slot.icon, "ClearAllPoints")
        call(slot.icon, "SetPoint", "LEFT", slot.frame, "LEFT", 10, 0)
        call(slot.icon, "SetSize", 36, 36)
        set_item_icon(api, slot.icon, m.item_id)
        call(slot.icon, "Show")
        local avail = width - 66
        local lore_txt = m.lore or ""
        Client.apply_font(slot.title, T.type.section, false, true)
        call(slot.title, "SetText", row.title or "")
        Client.safe_text_color(slot.title, unpack(K.quality_color(m.quality)))
        if lore_txt == "" then
            place(slot.title, 56, 13, avail)
        else
            call(slot.right_fs, "SetText", lore_txt)
            local gap = 8
            local title_need = math.ceil(measure_width(slot.title, row.title or "", 6.2) * 1.07) + 2
            local lore_need = math.ceil(measure_width(slot.right_fs, lore_txt, 5.6) * 1.07) + 2
            local min_title = math.min(avail - gap - 120, math.max(180, math.min(274, title_need)))
            local right_w = math.max(120, math.min(avail - gap - min_title, lore_need))
            local title_w = avail - gap - right_w
            place(slot.title, 56, 13, title_w)
            place(slot.right_fs, width - 10 - right_w, 13, right_w)
            Client.safe_text_color(slot.right_fs, unpack(tone_color(m.lore_tone)))
        end
        local sub_txt = m.subtitle or ""
        local worn_txt = m.worn or ""
        local function compact_csv(text)
            local first, rest = text:match("^([^,]+),%s*(.+)$")
            if not first then return nil end
            local count = 1
            for _ in rest:gmatch(",") do count = count + 1 end
            return first .. " +" .. tostring(count)
        end
        local function fits_body(text, limit)
            call(slot.body, "SetText", text)
            return measure_width(slot.body, text, 5.2) * 1.07 <= limit
        end
        local function compact_subtitle(limit)
            if fits_body(sub_txt, limit) then return end
            if type(m.specs_list) == "table" and #m.specs_list > 1 then
                local specs_short = tostring(m.specs_list[1]) .. " +" .. tostring(#m.specs_list - 1)
                local prefix = m.sub_prefix or ""
                local candidate = prefix ~= "" and (prefix .. " · " .. specs_short) or specs_short
                sub_txt = candidate
                if fits_body(sub_txt, limit) then return end
            end
            if type(m.source) == "string" and m.source:find(",", 1, true) then
                local short_src = compact_csv(m.source)
                if short_src then
                    sub_txt = sub_txt:gsub(m.source:gsub("(%W)", "%%%1"), short_src, 1)
                    if fits_body(sub_txt, limit) then return end
                end
            end
            local csv_short = compact_csv(sub_txt)
            if csv_short then
                sub_txt = csv_short
                call(slot.body, "SetText", sub_txt)
            end
        end
        Client.safe_text_color(slot.body, unpack(C.dim))
        if worn_txt == "" then
            compact_subtitle(avail)
            place(slot.body, 56, 32, avail)
        else
            local gap = 8
            local function compute_split()
                call(slot.body, "SetText", sub_txt)
                call(slot.tag, "SetText", worn_txt)
                local sub_need = math.ceil(measure_width(slot.body, sub_txt, 5.2) * 1.07) + 2
                local worn_need = math.ceil(measure_width(slot.tag, worn_txt, 5.2) * 1.07) + 2
                local min_sub = math.min(avail - gap - 120, math.max(180, math.min(272, sub_need)))
                local tag_w = math.max(120, math.min(avail - gap - min_sub, worn_need))
                return avail - gap - tag_w, tag_w, worn_need
            end
            local sub_w, tag_w, worn_need = compute_split()
            if worn_need > tag_w then
                local wlist = type(m.worn_list) == "table" and #m.worn_list > 1 and m.worn_list or nil
                if wlist then
                    worn_txt = "Worn by " .. tostring(wlist[1]) .. " +" .. tostring(#wlist - 1)
                else
                    local tail = worn_txt:match("^Worn by (.+)$")
                    local short_w = tail and compact_csv(tail)
                    if short_w then worn_txt = "Worn by " .. short_w end
                end
                sub_w = compute_split()
            end
            compact_subtitle(sub_w)
            local final_sub_w, final_tag_w = compute_split()
            place(slot.body, 56, 32, final_sub_w)
            place(slot.tag, width - 10 - final_tag_w, 32, final_tag_w)
            Client.safe_text_color(slot.tag, unpack(C.mut))
        end

    elseif k == "sim_bar" then
        K.set_border_color(slot.border, unpack(C.stroke))
        call(slot.div, "Hide")
        place(slot.title, 12, 10, 250)
        Client.apply_font(slot.title, T.type.section, false, true)
        call(slot.title, "SetText", row.title or "")
        Client.safe_text_color(slot.title, unpack(C.ink))
        place(slot.body, 12, 28, 250)
        call(slot.body, "SetText", "Only a test. Your real credit stays the same.")
        Client.safe_text_color(slot.body, unpack(C.dim))
        slot._act1 = place_btn(slot.btn1, width - 246, 12, 28, "-", m.on_minus, false, false)
        place(slot.hero, width - 214, 12, 72)
        call(slot.hero, "SetJustifyH", "CENTER")
        call(slot.hero, "SetText", m.delta_text or "0")
        Client.safe_text_color(slot.hero, unpack(C.ink))
        slot._act2 = place_btn(slot.btn2, width - 138, 12, 28, "+", m.on_plus, false, false)
        slot._act3 = place_btn(slot.btn3, width - 104, 12, 50, "Reset", m.on_reset, false, (m.delta or 0) == 0)
        slot._act4 = place_btn(slot.btn4, width - 50, 12, 42, "Edit", row.action, false, false)

    elseif k == "sim_cards" then
        slot._d_cards = true
        K.set_bg_color(slot.bg, unpack(C.base))
        call(slot.div, "Hide")
        local card_gap = math.max(4, math.floor((width - 540) / 2))
        for i = 1, 3 do
            local c = m.cards and m.cards[i]
            local card = slot.cards[i]
            if c and card then
                call(card.frame, "ClearAllPoints")
                call(card.frame, "SetPoint", "TOPLEFT", slot.frame, "TOPLEFT", (i - 1) * (180 + card_gap), -4)
                call(card.label, "SetText", c.label)
                Client.safe_text_color(card.label, unpack(C.mut))
                call(card.rank, "SetText", "#" .. tostring(c.rank) .. " of " .. tostring(c.total))
                Client.safe_text_color(card.rank, unpack(c.diff_tone == "ok" and C.ok or c.diff_tone == "fail" and C.fail or C.ink))
                call(card.diff, "SetText", c.diff_text)
                Client.safe_text_color(card.diff, unpack(C.dim))
                call(card.credit, "SetText", "Credit " .. c.credit_text)
                Client.safe_text_color(card.credit, unpack(C.ink))
                call(card.frame, "Show")
            end
        end

    elseif k == "passport_alert" then
        K.set_bg_color(slot.bg, unpack(C.sel))
        K.set_border_color(slot.border, unpack(C.stroke))
        call(slot.div, "Hide")
        local bw = row.action and 136 or 0
        place(slot.title, 12, 13, width - bw - 28)
        Client.apply_font(slot.title, T.type.section, false, true)
        call(slot.title, "SetText", m.headline or row.title or "")
        Client.safe_text_color(slot.title, unpack(C.ink))
        place(slot.body, 12, 31, width - bw - 28)
        call(slot.body, "SetText", m.sub or row.text or "")
        Client.safe_text_color(slot.body, unpack(C.dim))
        if row.action then
            slot._act1 = place_btn(slot.btn1, width - bw - 12, 15, bw, m.cta or row.caption or "Update spec", row.action, m.primary, false)
        end

    elseif k == "passport_metrics" then
        slot._d_cards = true
        slot._d_att = true
        K.set_bg_color(slot.bg, unpack(C.base))
        call(slot.div, "Hide")
        -- Left metric card: Attendance hero + 6-bar strip.
        local left = slot.cards[1]
        local right = slot.cards[2]
        left._d_layout = true
        right._d_layout = true
        local cw = math.floor((width - 8) / 2)
        local inner_w = cw - 20
        local list = m.enchants or {}
        -- Right metric card first so measured wrapped enchant heights size both cards evenly.
        call(right.frame, "ClearAllPoints")
        call(right.frame, "SetPoint", "TOPLEFT", slot.frame, "TOPLEFT", cw + 8, -4)
        call(right.label, "SetWidth", inner_w)
        call(right.label, "SetText", "Enchants missing")
        Client.safe_text_color(right.label, unpack(C.mut))
        call(right.rank, "SetWidth", inner_w)
        call(right.rank, "SetText", tostring(#list))
        Client.safe_text_color(right.rank, unpack(#list > 0 and C.warn or C.ok))
        local ly = 52
        if #list == 0 then
            call(right.diff, "ClearAllPoints")
            call(right.diff, "SetPoint", "TOPLEFT", right.frame, "TOPLEFT", 10, -52)
            call(right.diff, "SetWidth", inner_w)
            call(right.diff, "SetText", "All slots enchanted")
            Client.safe_text_color(right.diff, unpack(C.dim))
            call(right.diff, "Show")
            call(right.credit, "SetWidth", inner_w)
            call(right.credit, "SetText", "")
            Client.safe_text_color(right.credit, unpack(C.dim))
            call(right.credit, "Hide")
            call(right.extra, "Hide")
            ly = 68
        else
            call(right.credit, "Hide")
            call(right.extra, "Hide")
            local item_w = math.max(80, inner_w - ENCHANT.item_off)
            right.slot_labels = right.slot_labels or {}
            right.pips = right.pips or {}
            for i = 1, #list do
                local sfs = right.slot_labels[i]
                if not sfs then
                    sfs = K.make_font(api, right.frame, "GameFontHighlightSmall", "LEFT")
                    right.slot_labels[i] = sfs
                end
                call(sfs, "ClearAllPoints")
                call(sfs, "SetPoint", "TOPLEFT", right.frame, "TOPLEFT", 10, -ly)
                call(sfs, "SetWidth", ENCHANT.slot_w)
                call(sfs, "SetWordWrap", false)
                Client.apply_font(sfs, T.type.smallBold, false, true)
                call(sfs, "SetText", list[i].slot or "")
                Client.safe_text_color(sfs, unpack(C.ink))
                call(sfs, "Show")

                local pip = right.pips[i]
                if not pip then
                    pip = Client.safe_color_texture(right.frame, "ARTWORK", unpack(C.track))
                    if pip then
                        call(pip, "SetSize", ENCHANT.pip_w, ENCHANT.pip_h)
                        if type(pip.SetSnapToPixelGrid) == "function" then call(pip, "SetSnapToPixelGrid", true) end
                        if type(pip.SetTexelSnappingBias) == "function" then call(pip, "SetTexelSnappingBias", 0) end
                    end
                    right.pips[i] = pip
                end
                if pip then
                    call(pip, "ClearAllPoints")
                    call(pip, "SetPoint", "TOPLEFT", right.frame, "TOPLEFT", ENCHANT.pip_x, -(ly + 2))
                    call(pip, "SetSize", ENCHANT.pip_w, ENCHANT.pip_h)
                    K.set_bg_color(pip, unpack(K.quality_color(list[i].quality or 4)))
                    call(pip, "Show")
                end

                local fs
                if i == 1 then fs = right.diff
                elseif i == 2 then fs = right.credit
                elseif i == 3 then fs = right.extra
                else
                    local mi = i - 3
                    right.more = right.more or {}
                    fs = right.more[mi]
                    if not fs then
                        fs = K.make_font(api, right.frame, "GameFontHighlightSmall", "LEFT")
                        right.more[mi] = fs
                    end
                end
                local item_txt = list[i].name or ""
                call(fs, "ClearAllPoints")
                call(fs, "SetPoint", "TOPLEFT", right.frame, "TOPLEFT", 10 + ENCHANT.item_off, -ly)
                call(fs, "SetWidth", item_w)
                call(fs, "SetWordWrap", true)
                Client.apply_font(fs, T.type.small, false, true)
                call(fs, "SetText", item_txt)
                Client.safe_text_color(fs, unpack(C.dim))
                call(fs, "Show")
                local raw_h = measure_wrapped_height(fs, item_txt, item_w, 14, 5.4)
                local line_count = math.max(1, math.ceil(raw_h / 14))
                local item_h = line_count * 14
                right.enchant_hovers = right.enchant_hovers or {}
                local hf = right.enchant_hovers[i]
                if not hf then
                    hf = Client.create_frame(api, "Frame", nil, right.frame)
                    if hf then
                        call(hf, "EnableMouse", true)
                        call(hf, "SetScript", "OnEnter", function(self) enchant_tooltip(api, self) end)
                        call(hf, "SetScript", "OnLeave", function() Client.hide_item_tooltip(api) end)
                    end
                    right.enchant_hovers[i] = hf
                end
                if hf then
                    hf._enchant = list[i]
                    call(hf, "SetFrameLevel", (call(right.frame, "GetFrameLevel") or (slot._base_level + 1)) + 2)
                    call(hf, "ClearAllPoints")
                    call(hf, "SetPoint", "TOPLEFT", right.frame, "TOPLEFT", 10, -ly)
                    call(hf, "SetSize", inner_w, item_h)
                    call(hf, "Show")
                end
                ly = ly + item_h + ENCHANT.gap
            end
        end
        local card_h = math.max(110, (#list > 0 and (ly - ENCHANT.gap) or ly) + 14)
        call(right.frame, "SetSize", cw, card_h)
        call(right.frame, "Show")
        call(slot.frame, "SetSize", width, card_h + 8)
        call(left.frame, "ClearAllPoints")
        call(left.frame, "SetPoint", "TOPLEFT", slot.frame, "TOPLEFT", 0, -4)
        call(left.frame, "SetSize", cw, card_h)
        call(left.label, "SetWidth", inner_w)
        call(left.label, "SetText", "Attendance")
        Client.safe_text_color(left.label, unpack(C.mut))
        call(left.rank, "SetWidth", inner_w)
        call(left.rank, "SetText", m.att_figure or "0 of 6")
        Client.safe_text_color(left.rank, unpack(C.ink))
        call(left.diff, "SetWidth", inner_w)
        call(left.diff, "SetText", "raids credited")
        Client.safe_text_color(left.diff, unpack(C.mut))
        call(left.credit, "SetText", m.att_note or "")
        Client.safe_text_color(left.credit, unpack(C.dim))
        call(left.credit, "ClearAllPoints")
        call(left.credit, "SetPoint", "TOPLEFT", left.frame, "TOPLEFT", 10, -82)
        call(left.credit, "SetWidth", inner_w)
        call(left.frame, "Show")
        call(slot.att_bar, "SetFrameLevel", (call(left.frame, "GetFrameLevel") or (slot._base_level + 1)) + 2)
        call(slot.att_bar, "Show")
        local req = math.max(1, math.min(6, m.att_required or 6))
        local cred = m.att_credited or 0
        local seg_w = math.floor((inner_w - (req - 1) * 4) / req)
        for i = 1, req do
            local seg = slot.att_segs[i]
            call(seg, "ClearAllPoints")
            call(seg, "SetPoint", "TOPLEFT", slot.att_bar, "TOPLEFT", 10 + (i - 1) * (seg_w + 4), -68)
            call(seg, "SetSize", seg_w, 6)
            K.set_bg_color(seg, unpack(i <= cred and C.ok or C.track))
            call(seg, "Show")
        end

    elseif k == "passport_resist" then
        slot._d_resist = true
        K.set_border_color(slot.border, unpack(C.stroke))
        call(slot.div, "Hide")
        place(slot.title, 10, 6, width - 20)
        Client.apply_font(slot.title, T.type.section, false, true)
        call(slot.title, "SetText", m.name or row.title or "")
        Client.safe_text_color(slot.title, unpack(C.ink))
        for i = 1, 4 do
            local st = m.stats and m.stats[i]
            local rf = slot.resist[i]
            if st and rf then
                call(rf.frame, "ClearAllPoints")
                call(rf.frame, "SetPoint", "TOPLEFT", slot.frame, "TOPLEFT", 10 + (i - 1) * 136, -26)
                call(rf.val, "SetText", st.value)
                Client.safe_text_color(rf.val, unpack(C.ink))
                call(rf.label, "SetText", st.label)
                Client.safe_text_color(rf.label, unpack(C.dim))
                call(rf.frame, "Show")
            end
        end

    elseif k == "duty" then
        local text_w = width - 132
        place(slot.title, 12, 8, text_w)
        Client.apply_font(slot.title, T.type.title, false, true)
        call(slot.title, "SetText", m.boss or row.title or "")
        Client.safe_text_color(slot.title, unpack(C.ink))
        place(slot.body, 12, 28, text_w)
        call(slot.body, "SetWordWrap", true)
        local body_txt = m.body or row.text or ""
        call(slot.body, "SetText", body_txt)
        Client.safe_text_color(slot.body, unpack(C.ink))
        local body_h = measure_wrapped_height(slot.body, body_txt, text_w, 14, 5.4)
        local callout_y = 28 + body_h + 8
        local need_h = math.max(74, callout_y + 24)
        call(slot.frame, "SetSize", width, need_h)
        place(slot.cols[1], 12, callout_y, text_w)
        call(slot.cols[1], "SetText", m.callout or "")
        Client.safe_text_color(slot.cols[1], unpack(C.dim))
        if m.ready then
            place(slot.tag, width - 108, 12, 96)
            call(slot.tag, "SetText", "Ready")
            Client.safe_text_color(slot.tag, unpack(C.ok))
        elseif row.action then
            slot._act1 = place_btn(slot.btn1, width - 108, 10, 96, row.caption or "Mark ready", row.action, m.primary, false)
        end
        if m.action2 and m.action2.action then
            slot._act2 = place_btn(slot.btn2, width - 108, 40, 96, m.action2.caption, m.action2.action, false, false)
        end

    elseif k == "news_card" then
        local is_read = m.read == true
        if m.mine then K.set_bg_color(slot.bg, unpack(C.sel)) end
        K.set_border_color(slot.border, unpack(C.stroke))
        call(slot.div, "Hide")
        local card_h, top_y, body_y, title_x, title_w, tag_w, badge, headline, summary = news_card_layout(
            row, width, slot.title, slot.body, slot.tag
        )
        call(slot.frame, "SetSize", width, card_h)
        if not is_read and slot.unread_dot then
            slot._d_unread = true
            call(slot.unread_dot, "ClearAllPoints")
            call(slot.unread_dot, "SetPoint", "TOPLEFT", slot.frame, "TOPLEFT", 12, -(top_y + 7))
            call(slot.unread_dot, "Show")
        end
        place(slot.title, title_x, top_y, title_w)
        Client.apply_font(slot.title, T.type.title, false, true)
        call(slot.title, "SetWordWrap", true)
        call(slot.title, "SetMaxLines", 2)
        call(slot.title, "SetText", headline)
        Client.safe_text_color(slot.title, unpack(is_read and C.mut or C.ink))
        if badge ~= "" and tag_w > 0 then
            place(slot.tag, width - 12 - tag_w, top_y + 2, tag_w)
            call(slot.tag, "SetText", badge)
            Client.safe_text_color(slot.tag, unpack(is_read and C.dim or (m.mine and C.ink or C.mut)))
        end
        if summary ~= "" then
            place(slot.body, 12, body_y, width - 24)
            call(slot.body, "SetWordWrap", true)
            call(slot.body, "SetText", summary)
            Client.safe_text_color(slot.body, unpack(C.dim))
        end
        if row.action and slot.card_btn then
            slot._d_card_btn = true
            slot._card_act = row.action
            slot.card_btn.qmAction = m.headline or row.title
            call(slot.card_btn, "SetFrameLevel", slot._base_level + 1)
            call(slot.card_btn, "Show")
        end

    elseif k == "news_read_toggle" then
        K.set_bg_color(slot.bg, unpack(C.head))
        K.set_border_color(slot.border, unpack(C.stroke))
        call(slot.div, "Hide")
        local lbl = "Read (" .. tostring(m.count or 0) .. ")"
        slot._d_title = true
        Client.apply_font(slot.title, T.type.section, false, true)
        call(slot.title, "ClearAllPoints")
        call(slot.title, "SetPoint", "LEFT", slot.frame, "LEFT", 12, K.label_drop(slot.title))
        call(slot.title, "SetWidth", math.max(80, width - 40))
        call(slot.title, "SetJustifyH", "LEFT")
        call(slot.title, "SetJustifyV", "MIDDLE")
        call(slot.title, "SetText", lbl)
        Client.safe_text_color(slot.title, unpack(C.mut))
        call(slot.title, "Show")
        if slot.row_caret then
            slot._d_icons = true
            local tw = measure_width(slot.title, lbl, 6.4)
            call(slot.row_caret, "ClearAllPoints")
            call(slot.row_caret, "SetPoint", "LEFT", slot.frame, "LEFT", 12 + tw + 6, 0)
            if m.expanded then
                K.set_caret(slot.row_caret, false)
            else
                call(slot.row_caret, "SetTexCoord", 1, 0, 0, 0, 1, 1, 0, 1)
            end
            K.set_caret_color(slot.row_caret, Client.channels(C.mut))
            call(slot.row_caret, "Show")
        end
        if row.action and slot.card_btn then
            slot._d_card_btn = true
            slot._card_act = row.action
            slot.card_btn.qmAction = lbl
            call(slot.card_btn, "SetFrameLevel", slot._base_level + 1)
            call(slot.card_btn, "Show")
        end

    elseif k == "news_bar" then
        K.set_bg_color(slot.bg, unpack(C.base))
        call(slot.div, "Hide")
        if row.action then
            slot._act1 = place_btn(slot.btn1, 0, 4, 74, row.caption or "All news", row.action, false, false)
        end
        slot._act3 = place_btn(slot.btn3, 80, 4, 62, "< Prev", m.prev_action, false, not m.prev_action)
        slot._act4 = place_btn(slot.btn4, 148, 4, 62, "Next >", m.next_action, false, not m.next_action)
        if m.copy_action then
            slot._act2 = place_btn(slot.btn2, width - 78, 4, 78, "Copy link", m.copy_action, false, false)
            if m.copy_text_action then
                slot._act5 = place_btn(slot.btn5, width - 162, 4, 78, "Copy text", m.copy_text_action, false, false)
            end
        elseif m.copy_text_action then
            slot._act5 = place_btn(slot.btn5, width - 78, 4, 78, "Copy text", m.copy_text_action, false, false)
        end

    elseif k == "news_head" then
        if m.mine then K.set_bg_color(slot.bg, unpack(C.sel)) end
        K.set_border_color(slot.border, unpack(C.stroke))
        call(slot.div, "Hide")
        local head_h, top_pad, meta_y, headline, meta_text = news_head_layout(row, width, slot.title, slot.body)
        call(slot.frame, "SetSize", width, head_h)
        place(slot.title, 12, top_pad, width - 24)
        Client.apply_font(slot.title, T.type.title, false, true)
        call(slot.title, "SetWordWrap", true)
        call(slot.title, "SetMaxLines", 0)
        call(slot.title, "SetText", headline)
        Client.safe_text_color(slot.title, unpack(C.ink))
        if meta_text ~= "" then
            place(slot.body, 12, meta_y, width - 24)
            call(slot.body, "SetWordWrap", true)
            call(slot.body, "SetText", meta_text)
            Client.safe_text_color(slot.body, unpack(C.mut))
        end

    elseif k == "news_h2" then
        K.set_bg_color(slot.bg, unpack(C.panel))
        K.set_border_color(slot.border, Client.channels(C.black, 0))
        call(slot.div, m.more and "Hide" or "Show")
        local h2_h, top_pad, text = news_h2_layout(row, width, slot.title)
        call(slot.frame, "SetSize", width, h2_h)
        place(slot.title, 12, top_pad, width - 24)
        Client.apply_font(slot.title, T.type.title, false, true)
        call(slot.title, "SetWordWrap", true)
        call(slot.title, "SetMaxLines", 0)
        call(slot.title, "SetText", text)
        Client.safe_text_color(slot.title, unpack(C.accent))

    elseif k == "news_h3" then
        K.set_bg_color(slot.bg, unpack(C.panel))
        K.set_border_color(slot.border, Client.channels(C.black, 0))
        call(slot.div, "Hide")
        local h3_h, top_pad, text = news_h3_layout(row, width, slot.title)
        call(slot.frame, "SetSize", width, h3_h)
        place(slot.title, 12, top_pad, width - 24)
        Client.apply_font(slot.title, T.type.body, true, true)
        call(slot.title, "SetWordWrap", true)
        call(slot.title, "SetMaxLines", 0)
        call(slot.title, "SetText", text)
        Client.safe_text_color(slot.title, unpack(C.ink))

    elseif k == "news_bullet" then
        K.set_bg_color(slot.bg, unpack(C.panel))
        K.set_border_color(slot.border, Client.channels(C.black, 0))
        call(slot.div, "Hide")
        local bullet_h, text = news_bullet_layout(row, width, slot.body)
        call(slot.frame, "SetSize", width, bullet_h)
        if not m.cont then
            place(slot.step_fs, 10, 4, 8)
            Client.apply_font(slot.step_fs, T.type.body, false, true)
            call(slot.step_fs, "SetJustifyH", "CENTER")
            call(slot.step_fs, "SetJustifyV", "TOP")
            call(slot.step_fs, "SetText", "•")
            Client.safe_text_color(slot.step_fs, unpack(C.accent))
        end
        place(slot.body, 20, 4, width - 32)
        Client.apply_font(slot.body, T.type.body, false, true)
        call(slot.body, "SetJustifyV", "TOP")
        call(slot.body, "SetWordWrap", true)
        call(slot.body, "SetText", text)
        Client.safe_text_color(slot.body, unpack(C.ink))

    elseif k == "news_body" then
        K.set_bg_color(slot.bg, unpack(C.panel))
        K.set_border_color(slot.border, Client.channels(C.black, 0))
        call(slot.div, "Hide")
        local body_h, para, top_pad = news_body_layout(row, width, slot.body)
        call(slot.frame, "SetSize", width, body_h)
        place(slot.body, 12, top_pad, width - 24)
        Client.apply_font(slot.body, T.type.body, false, true)
        call(slot.body, "SetWordWrap", true)
        call(slot.body, "SetText", para)
        Client.safe_text_color(slot.body, unpack(m.muted and C.mut or C.ink))

    elseif k == "goal_bar" then
        K.set_border_color(slot.border, unpack(C.stroke))
        call(slot.div, "Hide")
        place(slot.title, 12, 14, 74)
        Client.apply_font(slot.title, T.type.section, false, true)
        call(slot.title, "SetText", "My goals")
        Client.safe_text_color(slot.title, unpack(C.ink))
        place(slot.body, 88, 15, width - 266)
        call(slot.body, "SetText", row.text ~= "" and row.text or "None yet")
        Client.safe_text_color(slot.body, unpack(C.dim))
        slot._act1 = place_btn(slot.btn1, width - 170, 7, 84, row.caption or "Add goal", row.action, false, false)
        if m.action2 and m.action2.action then
            slot._act2 = place_btn(slot.btn2, width - 80, 7, 70, m.action2.caption, m.action2.action, false, false)
        end

    elseif k == "quiet_link" then
        K.set_bg_color(slot.bg, unpack(C.panel))
        call(slot.div, "Hide")
        if row.action then
            local caption = row.caption or row.title or ""
            slot.btn1._custom_style = true
            slot._act1 = place_btn(slot.btn1, 8, 2, 160, caption, row.action, false, false)
            call(slot.btn1.label, "SetWidth", 0)
            local tw = math.min(width - 24, math.max(24, measure_width(slot.btn1.label, caption, 6)))
            call(slot.btn1.button, "SetWidth", tw + 4)
            K.set_bg_color(slot.btn1.bg, Client.channels(C.black, 0))
            K.set_border_color(slot.btn1.border, Client.channels(C.black, 0))
            K.set_border_color(slot.btn1.glow, Client.channels(C.black, 0))
            K.set_bg_color(slot.btn1.hover, Client.channels(C.white, 0))
            if slot.btn1.hover_line then K.set_bg_color(slot.btn1.hover_line, unpack(C.brand)) end
            Client.safe_text_color(slot.btn1.label, unpack(C.mut))
            call(slot.btn1.button, "SetScript", "OnEnter", function() Client.safe_text_color(slot.btn1.label, unpack(C.ink)) end)
            call(slot.btn1.button, "SetScript", "OnLeave", function() Client.safe_text_color(slot.btn1.label, unpack(C.mut)) end)
            call(slot.btn1.label, "ClearAllPoints")
            call(slot.btn1.label, "SetPoint", "LEFT", slot.btn1.button, "LEFT", 2, K.label_drop(slot.btn1.label))
            call(slot.btn1.label, "SetWidth", tw)
            call(slot.btn1.label, "SetJustifyH", "LEFT")
        end

    elseif k == "empty_row" then
        K.set_bg_color(slot.bg, unpack(C.base))
        call(slot.div, "Hide")
        place(slot.title, 24, 34, width - 48)
        Client.apply_font(slot.title, T.type.section, false, true)
        call(slot.title, "SetJustifyH", "CENTER")
        call(slot.title, "SetText", row.title or "")
        Client.safe_text_color(slot.title, unpack(C.ink))
        place(slot.body, 24, 56, width - 48)
        call(slot.body, "SetJustifyH", "CENTER")
        call(slot.body, "SetText", row.text or "")
        Client.safe_text_color(slot.body, unpack(C.mut))

    elseif k == "notice" then
        place(slot.title, 12, 9, width - 24)
        Client.apply_font(slot.title, T.type.section, false, true)
        call(slot.title, "SetText", row.title or "")
        Client.safe_text_color(slot.title, unpack(row.highlight and C.warn or C.ink))
        place(slot.body, 12, 26, width - 24)
        call(slot.body, "SetText", row.text or "")
        Client.safe_text_color(slot.body, unpack(C.dim))

    else
        local bw = row.action and 124 or 0
        place(slot.title, 12, 9, width - bw - 28)
        Client.apply_font(slot.title, T.type.section, false, true)
        call(slot.title, "SetText", row.title or "")
        Client.safe_text_color(slot.title, unpack(row.highlight and C.warn or C.ink))
        place(slot.body, 12, 26, width - bw - 28)
        call(slot.body, "SetText", row.text or "")
        Client.safe_text_color(slot.body, unpack(C.dim))
        if row.action then
            slot._act1 = place_btn(slot.btn1, width - bw - 12, 10, bw, row.caption or "", row.action, false, false)
        end
    end
    call(slot.frame, "Show")
    if prev_tip == "slot" then
        row_tooltip(api, slot)
    elseif type(prev_tip) == "number" then
        local hovers = slot.cards[2] and slot.cards[2].enchant_hovers
        local hf = hovers and hovers[prev_tip]
        if hf and call(hf, "IsShown") == true and hf._enchant then
            enchant_tooltip(api, hf)
        end
    end
end

-- Hidden FontStrings on list_area measure unrendered variable-height rows without frame allocations.
local function create_measurer(api, parent)
    local function fs(role, token)
        local t = K.make_font(api, parent, role, "LEFT")
        Client.apply_font(t, token, false, true)
        call(t, "SetWordWrap", false)
        call(t, "Hide")
        return t
    end
    return {
        title = fs("GameFontNormal", T.type.section),
        body = fs("GameFontHighlightSmall", T.type.small),
        tag = fs("GameFontHighlightSmall", T.type.small),
    }
end

local function measure_row_height(vp, idx, row, width)
    local cached = vp._measured_h and vp._measured_h[idx]
    if cached then return cached end
    local m = row and row.meta or {}
    local k = m.kind or "default"
    local ms = vp._measurer
    local h
    if ms then
        if k == "news_card" then
            h = news_card_layout(row, width, ms.title, ms.body, ms.tag)
        elseif k == "news_head" then
            h = news_head_layout(row, width, ms.title, ms.body)
        elseif k == "news_h2" then
            h = news_h2_layout(row, width, ms.title)
        elseif k == "news_h3" then
            h = news_h3_layout(row, width, ms.title)
        elseif k == "news_bullet" then
            h = news_bullet_layout(row, width, ms.body)
        elseif k == "news_body" then
            h = news_body_layout(row, width, ms.body)
        elseif k == "duty" then
            local text_w = width - 132
            Client.apply_font(ms.body, T.type.small, false, true)
            call(ms.body, "SetWidth", text_w)
            call(ms.body, "SetWordWrap", true)
            local body_txt = m.body or row.text or ""
            call(ms.body, "SetText", body_txt)
            local body_h = measure_wrapped_height(ms.body, body_txt, text_w, 14, 5.4)
            h = math.max(74, 28 + body_h + 8 + 24)
        elseif k == "passport_metrics" then
            local list = m.enchants or {}
            local ly = 68
            if #list > 0 then
                local inner_w = math.floor((width - 8) / 2) - 20
                local item_w = math.max(80, inner_w - ENCHANT.item_off)
                Client.apply_font(ms.body, T.type.small, false, true)
                call(ms.body, "SetWidth", item_w)
                call(ms.body, "SetWordWrap", true)
                ly = 52
                for i = 1, #list do
                    local item_txt = list[i].name or ""
                    call(ms.body, "SetText", item_txt)
                    local raw_h = measure_wrapped_height(ms.body, item_txt, item_w, 14, 5.4)
                    ly = ly + math.max(1, math.ceil(raw_h / 14)) * 14 + ENCHANT.gap
                end
            end
            h = math.max(110, (#list > 0 and (ly - ENCHANT.gap) or ly) + 14) + 8
        end
    end
    h = h or row_height(row)
    if not vp._measured_h then vp._measured_h = {} end
    vp._measured_h[idx] = h
    return h
end

local function scroll_paged(vp, delta)
    local data = vp.data_rows or vp.rows or {}
    local total = #data
    local cur = vp.offset or 0
    if delta > 0 and cur + (vp.shown_data or 0) >= total then return end
    local next_off = math.max(0, math.min(math.max(0, total - 1), cur + delta))
    if next_off == cur then return end
    vp.offset = next_off
    vp._page_stack = {}
    vp.note = nil
    vp.render()
end

local function page_back_offset_paged(vp, fallback_h)
    local cur = vp.offset or 0
    if cur <= 0 then return 0 end
    local stack = vp._page_stack
    if stack and #stack > 0 then
        while #stack > 0 and stack[#stack] >= cur do
            stack[#stack] = nil
        end
        if #stack > 0 then
            local prev = stack[#stack]
            stack[#stack] = nil
            return prev
        end
    end
    local data = vp.data_rows or {}
    local avail = vp.data_avail_h or vp.body_h or fallback_h
    local row_w = vp._row_w or vp._width or UI.PAGE.W
    local used, count = 0, 0
    for idx = cur, 1, -1 do
        local r = data[idx]
        if not r then break end
        local h = measure_row_height(vp, idx, r, row_w)
        local gap = count > 0 and row_gap(r) or 0
        if count > 0 and used + h + gap > avail then break end
        used = used + h + gap
        count = count + 1
    end
    return math.max(0, cur - math.max(1, count))
end

local function page_step_paged(vp, dir, fallback_h)
    local total = #(vp.data_rows or {})
    if total == 0 then return end
    if dir > 0 then
        local cur = vp.offset or 0
        local next_off = cur + math.max(1, vp.shown_data or 1)
        if next_off < total then
            vp._page_stack = vp._page_stack or {}
            vp._page_stack[#vp._page_stack + 1] = cur
            vp.offset = next_off
        end
    else
        vp.offset = page_back_offset_paged(vp, fallback_h)
    end
    vp.note = nil
    vp.render()
end

local function max_scroll_offset(vp)
    local data = vp.data_rows or {}
    local total = #data
    if total <= 1 then return 0 end
    local avail = vp.data_avail_h or vp.body_h or 400
    local row_w = vp._row_w or vp._width or UI.PAGE.W
    local used, count = 0, 0
    for idx = total, 1, -1 do
        local r = data[idx]
        local h = measure_row_height(vp, idx, r, row_w)
        local gap = count > 0 and row_gap(r) or 0
        if count > 0 and used + h + gap > avail then break end
        used = used + h + gap
        count = count + 1
    end
    return math.max(0, total - math.max(1, count))
end

local function create_paged_scrollbar(api, parent, vp)
    local track = Client.create_frame(api, "Frame", nil, parent)
    call(track, "SetPoint", "TOPRIGHT", parent, "TOPRIGHT", -2, 0)
    call(track, "SetSize", 4, 24)
    call(track, "SetFrameLevel", (call(parent, "GetFrameLevel") or 1) + 6)
    call(track, "EnableMouse", true)
    local tbg = Client.safe_color_texture(track, "BACKGROUND", unpack(C.lift))
    if tbg then call(tbg, "SetAllPoints", track) end
    local thumb = Client.safe_color_texture(track, "ARTWORK", unpack(C.bevel))
    if thumb then
        call(thumb, "SetPoint", "TOPLEFT", track, "TOPLEFT", 0, 0)
        call(thumb, "SetSize", 4, 24)
    end
    call(track, "Hide")

    local sb = {
        parent = parent,
        track = track,
        tbg = tbg,
        thumb = thumb,
        top_y = 0,
        track_h = 24,
        thumb_h = 24,
        thumb_y = 0,
        max_offset = 0,
        hovered = false,
        dragging = false,
        drag_grab = 0,
    }

    local function paint_thumb()
        if sb.thumb then
            K.set_bg_color(sb.thumb, unpack((sb.hovered or sb.dragging) and C.brand or C.bevel))
        end
    end

    function sb:stop_drag()
        if sb.dragging then
            sb.dragging = false
            call(track, "SetScript", "OnUpdate", nil)
            paint_thumb()
        end
    end

    function sb:hide()
        sb:stop_drag()
        sb.hovered = false
        paint_thumb()
        call(track, "Hide")
    end

    local function scroll_to_cursor(is_down)
        if sb.max_offset <= 0 or sb.track_h <= 16 then return end
        local _, cy = Client.cursor_position(api, track)
        local top = call(track, "GetTop")
        if type(cy) ~= "number" or type(top) ~= "number" then return end
        local rel_y = top - cy
        if is_down then
            if rel_y >= sb.thumb_y and rel_y <= sb.thumb_y + sb.thumb_h then
                sb.drag_grab = rel_y - sb.thumb_y
            else
                sb.drag_grab = sb.thumb_h * 0.5
            end
        end
        local travel = math.max(1, sb.track_h - sb.thumb_h)
        local thumb_top = math.max(0, math.min(travel, rel_y - sb.drag_grab))
        local ratio = thumb_top / travel
        local next_off = math.max(0, math.min(sb.max_offset, math.floor(ratio * sb.max_offset + 0.5)))
        if next_off ~= (vp.offset or 0) then
            vp.offset = next_off
            vp._page_stack = {}
            vp.note = nil
            vp.render()
        end
    end

    local function on_drag_update()
        if not sb.dragging
            or Client.in_combat(api)
            or call(track, "IsShown") ~= true
            or call(track, "IsVisible") == false
            or (vp.frame and call(vp.frame, "IsShown") ~= true)
            or Client.left_mouse_down(api) == false
        then
            sb:stop_drag()
            return
        end
        scroll_to_cursor(false)
    end

    call(track, "SetScript", "OnEnter", function()
        sb.hovered = true
        paint_thumb()
    end)
    call(track, "SetScript", "OnLeave", function()
        sb.hovered = false
        paint_thumb()
    end)
    call(track, "SetScript", "OnMouseDown", function(_, button)
        if button ~= "LeftButton" or sb.max_offset <= 0 or Client.in_combat(api) then return end
        sb.dragging = true
        paint_thumb()
        scroll_to_cursor(true)
        if sb.dragging then
            call(track, "SetScript", "OnUpdate", on_drag_update)
        end
    end)
    call(track, "SetScript", "OnMouseUp", function(_, button)
        if button == "LeftButton" then sb:stop_drag() end
    end)
    call(track, "SetScript", "OnHide", function()
        sb:stop_drag()
    end)
    return sb
end

local function update_paged_scrollbar(vp, sb, top_y, track_h, shown, total)
    if not sb then return end
    track_h = math.max(0, math.floor(track_h or 0))
    top_y = math.max(0, math.floor(top_y or 0))
    local overflowing = total > 0 and ((vp.offset or 0) > 0 or (vp.offset or 0) + shown < total)
    if not overflowing or track_h <= 16 then
        sb.max_offset = 0
        sb:hide()
        return
    end
    if top_y ~= sb.top_y or track_h ~= sb.track_h then
        sb.top_y, sb.track_h = top_y, track_h
        call(sb.track, "ClearAllPoints")
        call(sb.track, "SetPoint", "TOPRIGHT", sb.parent, "TOPRIGHT", -2, -top_y)
        call(sb.track, "SetHeight", track_h)
    end
    local max_off = max_scroll_offset(vp)
    if (vp.offset or 0) > max_off then max_off = vp.offset or 0 end
    sb.max_offset = max_off
    local thumb_h = math.min(track_h, math.max(24, math.floor(track_h * (math.max(1, shown) / total))))
    local ratio = max_off > 0 and math.max(0, math.min(1, (vp.offset or 0) / max_off)) or 0
    local thumb_y = math.floor((track_h - thumb_h) * ratio + 0.5)
    sb.thumb_h, sb.thumb_y = thumb_h, thumb_y
    if sb.thumb then
        call(sb.thumb, "ClearAllPoints")
        call(sb.thumb, "SetPoint", "TOPLEFT", sb.track, "TOPLEFT", 0, -thumb_y)
        call(sb.thumb, "SetHeight", thumb_h)
    end
    call(sb.track, "Show")
end

local function render_paged_rows(vp, api, list_area, width, avail_h, page_key, ensure_slot, prev_btn, next_btn, status_fs)
    local pinned_rows, raw_data_rows = {}, {}
    local pinning = true
    for i = 1, #vp.rows do
        local r = vp.rows[i]
        if pinning and r.meta and r.meta.pinned then
            pinned_rows[#pinned_rows + 1] = r
        else
            pinning = false
            raw_data_rows[#raw_data_rows + 1] = r
        end
    end
    vp.pinned_rows = pinned_rows

    local y, pinned_used = 0, 0
    for i = 1, #pinned_rows do
        local row = pinned_rows[i]
        pinned_used = pinned_used + 1
        local slot = ensure_slot(pinned_used)
        call(slot.frame, "ClearAllPoints")
        call(slot.frame, "SetPoint", "TOPLEFT", list_area, "TOPLEFT", 0, -y)
        paint_slot(api, slot, row, width, vp.render)
        local actual_h = call(slot.frame, "GetHeight") or row_height(row)
        y = y + actual_h + row_gap(row)
    end
    local sb_top = y
    vp._width = width
    vp.data_avail_h = math.max(20, avail_h - sb_top)

    local est_overflow = (vp.offset or 0) > 0
    if not est_overflow and #raw_data_rows > 0 then
        local est = 0
        local body_fs = vp._measurer and vp._measurer.body or nil
        local same_len = vp.data_rows and #vp.data_rows == #raw_data_rows
        for i = 1, #raw_data_rows do
            local r = raw_data_rows[i]
            local m = r and r.meta
            local rh
            if m and m.kind == "news_body" then
                rh = news_body_layout(r, width, body_fs)
                if rh > vp.data_avail_h then
                    est_overflow = true
                    break
                end
            else
                rh = (same_len and vp._measured_h and vp._measured_h[i]) or row_height(r)
            end
            if i > 1 and est + rh > vp.data_avail_h then
                est_overflow = true
                break
            end
            est = est + rh + row_gap(r)
        end
    end
    local row_w = (vp.scrollbar and est_overflow) and (width - 10) or width
    local data_rows = normalize_news_body_rows(vp, raw_data_rows, row_w, vp.data_avail_h)
    vp.data_rows = data_rows

    local total = #data_rows
    local key = page_key .. ":" .. tostring(total)
    local key_changed = vp._page_key ~= key
    if key_changed then
        vp._page_key = key
        vp._measured_h = {}
        vp._page_stack = {}
        vp._page_stack_avail = vp.data_avail_h
    elseif vp._page_stack_avail ~= vp.data_avail_h then
        vp._measured_h = {}
        vp._page_stack = {}
        vp._page_stack_avail = vp.data_avail_h
    end

    if vp._row_w ~= row_w then
        vp._row_w = row_w
        vp._measured_h = {}
        vp._page_stack = {}
    end

    if total == 0 then
        vp.offset = 0
        vp._page_stack = {}
    elseif vp.offset >= total then
        local page_start, idx = 0, 1
        while idx <= total do
            page_start = idx - 1
            local used, count = 0, 0
            while idx <= total do
                local r = data_rows[idx]
                local rh = measure_row_height(vp, idx, r, row_w)
                if count > 0 and used + rh > vp.data_avail_h then break end
                used = used + rh + row_gap(r)
                count = count + 1
                idx = idx + 1
            end
        end
        vp.offset = page_start
        vp._page_stack = {}
    elseif key_changed and (vp.offset or 0) > 0 then
        local mo = max_scroll_offset(vp)
        if vp.offset > mo then vp.offset = mo end
        vp._page_stack = {}
    elseif vp.offset == 0 then
        vp._page_stack = {}
    end

    local function paint_data(w)
        local cur_y, used_slots, count = sb_top, pinned_used, 0
        local max_visible = math.max(1, math.ceil(vp.data_avail_h / 20))
        for i = 1, max_visible do
            local idx = vp.offset + i
            local row = data_rows[idx]
            if not row then break end
            local rh = (vp._measured_h and vp._measured_h[idx]) or row_height(row)
            if count > 0 and cur_y + rh > avail_h then break end
            used_slots = used_slots + 1
            local slot = ensure_slot(used_slots)
            call(slot.frame, "ClearAllPoints")
            call(slot.frame, "SetPoint", "TOPLEFT", list_area, "TOPLEFT", 0, -cur_y)
            paint_slot(api, slot, row, w, vp.render)
            local actual_h = call(slot.frame, "GetHeight") or rh
            vp._measured_h[idx] = actual_h
            if count > 0 and cur_y + actual_h > avail_h then
                reset_slot(slot)
                call(slot.frame, "Hide")
                used_slots = used_slots - 1
                break
            end
            cur_y = cur_y + actual_h + row_gap(row)
            count = count + 1
        end
        return used_slots, count
    end

    local slot_used, shown = paint_data(row_w)
    if vp.scrollbar and row_w == width and (vp.offset > 0 or vp.offset + shown < total) then
        row_w = width - 10
        vp._row_w = row_w
        data_rows = normalize_news_body_rows(vp, raw_data_rows, row_w, vp.data_avail_h)
        vp.data_rows = data_rows
        total = #data_rows
        vp._page_key = page_key .. ":" .. tostring(total)
        vp._measured_h = {}
        vp._page_stack = {}
        slot_used, shown = paint_data(row_w)
    end
    vp.shown_data = shown
    for i = slot_used + 1, #vp.slots do
        reset_slot(vp.slots[i])
        call(vp.slots[i].frame, "Hide")
    end

    local can_prev = vp.offset > 0
    local can_next = vp.offset + shown < total
    if can_prev or can_next then
        call(prev_btn.button, "Show"); style_btn(prev_btn, false, not can_prev)
        call(next_btn.button, "Show"); style_btn(next_btn, false, not can_next)
    else
        call(prev_btn.button, "Hide")
        call(next_btn.button, "Hide")
    end
    update_paged_scrollbar(vp, vp.scrollbar, sb_top, avail_h - sb_top, shown, total)
    local range_text = (can_prev or can_next)
        and string.format("%d to %d of %d", vp.offset + 1, math.min(total, vp.offset + shown), total)
        or ""
    call(status_fs, "SetText", vp.note or range_text)
end

local function size_input_bar(bar, box, width, tall)
    if bar then call(bar, "SetSize", width, tall and 136 or 54) end
    if box then call(box, "SetSize", width - 16, tall and 110 or 28) end
end

local function is_tall_copy(text)
    return type(text) == "string" and (text:find("\n", 1, true) ~= nil or #text > 140)
end

-- Shared hub row viewport for folded MemberPages / RaidPages views.
local function mount(s, hub, hub_view)
    local api = s.api
    local width = UI.PAGE.W
    local frame = Client.create_frame(api, "Frame", nil, hub)
    call(frame, "SetPoint", "TOPLEFT", hub, "TOPLEFT", UI.PAGE.X, -UI.PAGE.TOP)
    call(frame, "SetSize", width, UI.PAGE.H)
    call(frame, "SetFrameLevel", (call(hub, "GetFrameLevel") or 1) + 4)
    call(frame, "EnableMouse", true)
    call(frame, "Hide")
    hub_view.sub_panel = frame

    local desk = {api = api, frame = frame, view = hub_view, page = nil, offset = 0, rows = {}, slots = {}}

    local function align_targets()
        if Client.reload_blocked(api) then return end
        for _, slot in ipairs(desk.slots) do
            if slot.target_active and slot.align and call(slot.btn1.button, "IsVisible") then slot.align() end
        end
    end
    desk.align_targets = align_targets
    if hub_view.set_scale_listener then hub_view:set_scale_listener(align_targets) end
    call(hub, "HookScript", "OnDragStop", align_targets)
    call(hub, "HookScript", "OnSizeChanged", align_targets)
    call(hub, "HookScript", "OnShow", align_targets)
    call(frame, "HookScript", "OnHide", function()
        s.news_selected_id = nil
        s.news_order = nil
        s.news_read_open = nil
        if desk.scrollbar then desk.scrollbar:stop_drag() end
        if desk.close_input then desk.close_input()
        elseif desk.input_bar then call(desk.input_bar, "Hide") end
        for _, slot in ipairs(desk.slots) do
            slot.target_active = nil
            call(slot.btn1.button, "SetScript", "OnUpdate", nil)
            if slot.target and not Client.reload_blocked(api) then call(slot.target, "Hide") end
        end
    end)

    local SUBTITLE_Y = 35
    local BODY_TOP_PLAIN = UI.PAGE.HEAD_UP
    local BODY_TOP_SUB = 55
    local foot_y = UI.PAGE.H - UI.PAGE.ACTION_H

    local subtitle = K.make_font(api, frame, "GameFontHighlightSmall", "LEFT")
    Client.apply_font(subtitle, T.type.small)
    call(subtitle, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 0, -SUBTITLE_Y)
    call(subtitle, "SetWidth", width)
    call(subtitle, "SetWordWrap", false)
    Client.safe_text_color(subtitle, unpack(C.mut))
    call(subtitle, "Hide")
    desk.subtitle = subtitle

    local BODY_H = foot_y - 6 - BODY_TOP_PLAIN
    desk.body_h = BODY_H
    local body = Client.create_frame(api, "Frame", nil, frame)
    call(body, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 0, -BODY_TOP_PLAIN)
    call(body, "SetSize", width, BODY_H)

    -- Row viewport + centered empty/sync card + pooled Carved Stone 4px scrollbar.
    local list_area = Client.create_frame(api, "Frame", nil, body)
    call(list_area, "SetAllPoints", body)
    local empty_card = K.make_empty_state(api, list_area, width, 160)
    call(empty_card.frame, "SetPoint", "TOP", list_area, "TOP", 0, 0)
    desk.empty_card = empty_card
    desk._measurer = create_measurer(api, list_area)
    desk.scrollbar = create_paged_scrollbar(api, list_area, desk)
    function desk:stop_drag()
        if desk.scrollbar then desk.scrollbar:stop_drag() end
    end

    local function run_action(fn)
        if not fn or not s:live() or Client.reload_blocked(api) then return end
        local res, note = fn()
        if res == MENU_TOGGLED then return end
        desk.note = note
        if s:live() and call(frame, "IsShown") then desk.render() end
    end
    local function ensure_slot(index)
        local slot = desk.slots[index]
        if not slot then
            slot = create_slot(api, list_area, width, run_action)
            reset_slot(slot)
            desk.slots[index] = slot
        end
        return slot
    end
    for i = 1, 14 do
        ensure_slot(i)
    end

    -- Dedicated inline input bar above the footer (never covers the last row).
    local input_bar = Client.create_frame(api, "Frame", nil, frame)
    call(input_bar, "SetPoint", "BOTTOMLEFT", frame, "BOTTOMLEFT", 0, 32)
    call(input_bar, "SetSize", width, 54)
    K.make_panel_surface(input_bar)
    local input_prompt = K.make_font(api, input_bar, "GameFontHighlightSmall", "LEFT")
    call(input_prompt, "SetPoint", "TOPLEFT", input_bar, "TOPLEFT", 8, -4)
    call(input_prompt, "SetWidth", width - 16)
    Client.safe_text_color(input_prompt, unpack(C.dim))
    desk.box = Client.create_orders_paste_box(api, input_bar)
    desk.close_input = function()
        size_input_bar(input_bar, desk.box, width, false)
        call(input_bar, "Hide")
    end
    if desk.box then
        call(desk.box, "SetPoint", "TOPLEFT", input_bar, "TOPLEFT", 8, -20)
        call(desk.box, "SetSize", width - 16, 28)
        K.make_lift_surface(desk.box)
        call(desk.box, "SetScript", "OnEscapePressed", function(box)
            call(box, "ClearFocus")
            desk.close_input()
            desk.render()
        end)
        call(desk.box, "SetScript", "OnEnterPressed", function(box)
            local text = call(box, "GetText")
            call(box, "ClearFocus")
            desk.close_input()
            if desk.submit and Client.readable_string(api, text) and s:live() and not Client.reload_blocked(api) then
                local _, note = desk.submit(text)
                desk.note = note
                desk.render()
            else
                desk.render()
            end
        end)
    end
    call(input_bar, "Hide")
    desk.input_bar = input_bar
    desk.input_prompt = input_prompt

    -- Footer bar: status/range at left, < / > pager (hidden when all rows fit), and Refresh.
    desk.status = K.make_font(api, frame, "GameFontHighlightSmall", "LEFT")
    call(desk.status, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 0, -(UI.PAGE.BOX_END + UI.PAGE.FOOT))
    call(desk.status, "SetWidth", 360)
    call(desk.status, "SetWordWrap", false)
    Client.safe_text_color(desk.status, unpack(C.mut))

    local prev_btn = make_btn(api, frame, 32, UI.PAGE.ACTION_H, "<", function() page_step_paged(desk, -1, BODY_H) end)
    call(prev_btn.button, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -124, -foot_y)
    local next_btn = make_btn(api, frame, 32, UI.PAGE.ACTION_H, ">", function() page_step_paged(desk, 1, BODY_H) end)
    call(next_btn.button, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", -88, -foot_y)
    desk.prev_btn, desk.next_btn = prev_btn, next_btn
    local refresh_btn = make_btn(api, frame, 80, UI.PAGE.ACTION_H, "Refresh", function()
        if Client.reload_blocked(api) or not s:live() then return end
        local _, note = ns.Courier.read(s.courier, "sync")
        desk.note = note
        s.app.update_strategies("Refresh")
        s:index()
        s.refresh()
        if call(frame, "IsShown") then desk.render() end
    end)
    call(refresh_btn.button, "SetPoint", "TOPRIGHT", frame, "TOPRIGHT", 0, -foot_y)
    desk.refresh_btn = refresh_btn
    call(frame, "EnableMouseWheel", true)
    call(frame, "SetScript", "OnMouseWheel", function(_, delta)
        if desk.page then scroll_paged(desk, delta > 0 and -1 or 1) end
    end)

    function desk.add(title, text, caption, action, highlight, target, meta)
        desk.rows[#desk.rows + 1] = {
            title = title, text = text, caption = caption, action = action,
            highlight = highlight, target = target, meta = meta,
        }
    end

    function desk.render()
        if s.app then
            s.app.desk_item_repaint_deferred = false
            s.app.desk_render_seq = (s.app.desk_render_seq or 0) + 1
        end
        local active = (hub_view and hub_view.sub) or desk.page
        if not active then
            call(frame, "Hide")
            return
        end
        desk.page = active
        local sub_text = SUBTITLE[active] or ""
        local has_sub = sub_text ~= ""
        local body_top = has_sub and BODY_TOP_SUB or BODY_TOP_PLAIN
        local body_h = foot_y - 6 - body_top
        desk.body_h = body_h
        if desk._sub_text ~= sub_text then
            desk._sub_text = sub_text
            call(subtitle, "SetText", sub_text)
            call(subtitle, has_sub and "Show" or "Hide")
        end
        if desk._body_top ~= body_top then
            desk._body_top = body_top
            call(body, "ClearAllPoints")
            call(body, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 0, -body_top)
            call(body, "SetSize", width, body_h)
        end
        local roster_ok = s:roster()
        call(list_area, "Show")

        -- Collect typed rows from the page module.
        desk.rows = {}
        desk.empty_override = nil
        local fn = ns.MemberPages[active]
        if roster_ok and fn then
            desk._rendering = true
            fn(s, desk.add)
            desk._rendering = nil
        end

        local input_open = call(input_bar, "IsShown") == true
        local input_pad = input_open and ((call(input_bar, "GetHeight") or 54) + 18) or 0
        local avail_h = body_h - input_pad
        if not roster_ok then
            for _, slot in ipairs(desk.slots) do reset_slot(slot); call(slot.frame, "Hide") end
            empty_card:set({
                sync = true,
                body = "Waiting for the guild roster. Try again after combat ends.",
            })
            if desk.scrollbar then desk.scrollbar:hide() end
            call(prev_btn.button, "Hide")
            call(next_btn.button, "Hide")
            call(desk.status, "SetText", desk.note or "")
            return
        end

        if #desk.rows == 0 then
            for _, slot in ipairs(desk.slots) do reset_slot(slot); call(slot.frame, "Hide") end
            if desk.scrollbar then desk.scrollbar:hide() end
            local spec = desk.empty_override or EMPTY_SPEC[active] or {title = "Nothing here yet", body = "Data arrives after the next guild data update."}
            local cta_label, cta_action = spec.cta, nil
            if not desk.empty_override and active == "Bounties" then
                cta_action = function()
                    s:input("Type your goal and press Enter.", function(goal)
                        goal = goal:match("^%s*(.-)%s*$")
                        if goal ~= "" and not goal:find("[|%c]") and #goal <= 60 then
                            return s:push("bounties", {op = "add_goal", goal = goal})
                        end
                        return nil, "Enter a short goal without game links."
                    end)
                end
            elseif not desk.empty_override and active == "Lockouts" then
                if s:lockouts_shared() then cta_label = "Check lockouts" end
                cta_action = function()
                    local _, note = s:locks(true)
                    desk.note = note
                    desk.render()
                end
            end
            empty_card:set({
                icon = ICONS[active] or "records",
                title = spec.title,
                body = spec.body,
                cta = cta_label,
                action = cta_action,
            })
            call(prev_btn.button, "Hide")
            call(next_btn.button, "Hide")
            call(desk.status, "SetText", desk.note or "")
            return
        end

        empty_card:set(nil)
        render_paged_rows(desk, api, list_area, width, avail_h, active .. ":" .. tostring(s.news_selected_id or ""),
            ensure_slot, prev_btn, next_btn, desk.status)
    end

    function desk.open(name)
        if not s:live() or not name then return false end
        s.news_selected_id = nil
        s.news_order = nil
        s.news_read_open = nil
        desk:stop_drag()
        desk.page, desk.offset, desk.note = name, 0, nil
        desk._page_key, desk._measured_h, desk._page_stack = nil, {}, {}
        desk.close_input()
        call(frame, "Show")
        desk.render()
        return true
    end

    return desk
end

function Ops:input(prompt, submit, initial)
    local desk = self.desk
    if not desk or not desk.box then return nil, "Text entry unavailable." end
    desk.submit = submit
    size_input_bar(desk.input_bar, desk.box, UI.PAGE.W, submit == nil and is_tall_copy(initial))
    call(desk.input_prompt, "SetText", prompt or "")
    call(desk.box, "SetMultiLine", initial ~= nil)
    call(desk.box, "SetText", initial or "")
    call(desk.input_bar, "Show")
    call(desk.box, "Show")
    call(desk.box, "SetFocus")
    call(desk.box, "HighlightText")
    desk.render()
    return true, prompt
end

function Ops:copy(text)
    return self:input("Press Ctrl+C to copy. Press Esc to close.", nil, text)
end

function Ops:hub(v, open)
    if not v then return false end
    local sub = open or v.sub
    if not self:live() or not sub then
        self.news_selected_id = nil
        self.news_order = nil
        self.news_read_open = nil
        if self.desk then call(self.desk.frame, "Hide") end
        return false
    end
    self.desk = self.desk or mount(self, v.frame, v)
    v.sub = sub
    if open or self.desk.page ~= sub or not call(self.desk.frame, "IsShown") then
        return self.desk.open(sub) == true
    end
    self.desk.render()
    return true
end

local function short_hub_name(name)
    if type(name) ~= "string" then return "" end
    local short = name:match("^([^,]+)") or name
    return (short:gsub("%s+$", ""))
end

local function mount_flight_news_reader(s)
    local api = s.api
    local reader
    local shell, err = UI.create_flight_news_reader(api, function()
        if reader then reader:hide() end
    end)
    if not shell then return nil, err end

    local frame, width = shell.frame, shell.width
    local list_area = Client.create_frame(api, "Frame", nil, shell.body)
    call(list_area, "SetAllPoints", shell.body)
    local empty_card = K.make_empty_state(api, list_area, width, 160)
    call(empty_card.frame, "SetPoint", "TOP", list_area, "TOP", 0, 0)

    reader = {
        api = api,
        frame = frame,
        border = shell.border,
        title_fs = shell.title_fs,
        close_btn = shell.close_btn,
        flight_strip = shell.flight_strip,
        flight_origin_fs = shell.flight_origin_fs,
        flight_arrow_fs = shell.flight_arrow_fs,
        flight_dest_fs = shell.flight_dest_fs,
        flight_timer_fs = shell.flight_timer_fs,
        flight_land_btn = shell.flight_land_btn,
        flight_bar = shell.flight_bar,
        flight_badge = shell.flight_badge,
        flight_badge_border = shell.flight_badge_border,
        flight_badge_icon = shell.flight_badge_icon,
        status = shell.status,
        prev_btn = shell.prev_btn,
        next_btn = shell.next_btn,
        empty_card = empty_card,
        body_h = shell.body_h,
        offset = 0,
        rows = {},
        slots = {},
        _page_key = nil,
        _measured_h = {},
        _page_stack = {},
    }
    reader._measurer = create_measurer(api, list_area)
    reader.scrollbar = create_paged_scrollbar(api, list_area, reader)
    function reader:stop_drag()
        if reader.scrollbar then reader.scrollbar:stop_drag() end
    end

    local flight_state = {
        active = nil,
        last_flight = nil,
        last_sec = nil,
        last_badge_x = nil,
        last_can_land = nil,
        last_stopping = nil,
        strip_shown = false,
        tick_active = false,
    }

    local function stop_flight_tick()
        flight_state.tick_active = false
        call(shell.flight_strip, "SetScript", "OnUpdate", nil)
    end

    local function position_flight_badge(ratio)
        if not shell.flight_badge or not shell.flight_bar then return end
        local half = 10
        local bx = math.max(half, math.min(width - half, ratio * width))
        if bx ~= flight_state.last_badge_x then
            flight_state.last_badge_x = bx
            call(shell.flight_badge, "SetPoint", "CENTER", shell.flight_bar.frame, "LEFT", bx, 0)
        end
    end

    local function update_flight_display()
        local f = flight_state.active
        if not f then return end
        local elapsed_s = math.max(0, Client.uptime(api) - (f.started_at or 0))
        local dur = f.duration
        if dur and dur > 0 then
            local rem = math.max(0, math.ceil(dur - elapsed_s))
            local ratio = math.max(0, math.min(1, elapsed_s / dur))
            if shell.flight_bar then
                shell.flight_bar:set_ratio(ratio)
            end
            position_flight_badge(ratio)
            if rem ~= flight_state.last_sec then
                flight_state.last_sec = rem
                call(shell.flight_timer_fs, "SetText", string.format("%d:%02d", math.floor(rem / 60), rem % 60))
            end
        else
            local sec = math.floor(elapsed_s)
            if sec ~= flight_state.last_sec then
                flight_state.last_sec = sec
                call(shell.flight_timer_fs, "SetText", string.format("%d:%02d", math.floor(sec / 60), sec % 60))
            end
        end
    end

    local function on_flight_tick()
        if call(frame, "IsShown") ~= true or not flight_state.active then
            stop_flight_tick()
            return
        end
        local on_taxi, taxi_ok = Client.on_taxi(api)
        if not taxi_ok then
            update_flight_display()
            return
        end
        if not on_taxi then
            stop_flight_tick()
            if s.app and s.app.check_flight_news then
                s.app.check_flight_news()
            end
            return
        end
        update_flight_display()
    end

    local ctx = {
        api = api,
        db = s.db,
        app = s.app,
        desk = reader,
        news_selected_id = nil,
    }
    reader.ctx = ctx

    local input_bar = Client.create_frame(api, "Frame", nil, frame)
    call(input_bar, "SetPoint", "BOTTOMLEFT", frame, "BOTTOMLEFT", shell.pad, 42)
    call(input_bar, "SetSize", width, 54)
    K.make_panel_surface(input_bar)
    local input_prompt = K.make_font(api, input_bar, "GameFontHighlightSmall", "LEFT")
    call(input_prompt, "SetPoint", "TOPLEFT", input_bar, "TOPLEFT", 8, -4)
    call(input_prompt, "SetWidth", width - 16)
    Client.safe_text_color(input_prompt, unpack(C.dim))
    local box = Client.create_orders_paste_box(api, input_bar)
    reader.close_input = function()
        size_input_bar(input_bar, box, width, false)
        call(input_bar, "Hide")
    end
    if box then
        call(box, "SetPoint", "TOPLEFT", input_bar, "TOPLEFT", 8, -20)
        call(box, "SetSize", width - 16, 28)
        K.make_lift_surface(box)
        call(box, "SetScript", "OnEscapePressed", function(b)
            call(b, "ClearFocus")
            reader.close_input()
            reader.render()
        end)
        call(box, "SetScript", "OnEnterPressed", function(b)
            call(b, "ClearFocus")
            reader.close_input()
            reader.render()
        end)
    end
    call(input_bar, "Hide")
    reader.input_bar = input_bar
    reader.input_prompt = input_prompt
    reader.box = box

    function ctx:copy(text)
        if not reader.box then return nil, "Text entry unavailable." end
        size_input_bar(reader.input_bar, reader.box, width, is_tall_copy(text))
        call(reader.input_prompt, "SetText", "Press Ctrl+C to copy. Press Esc to close.")
        call(reader.box, "SetMultiLine", true)
        call(reader.box, "SetText", text or "")
        call(reader.input_bar, "Show")
        call(reader.box, "Show")
        call(reader.box, "SetFocus")
        call(reader.box, "HighlightText")
        reader.render()
        return true, "Press Ctrl+C to copy. Press Esc to close."
    end

    local function run_action(fn)
        if not fn or not s:live() or Client.reload_blocked(api) then return end
        local _, note = fn()
        reader.note = note
        if s:live() and call(frame, "IsShown") then reader.render() end
    end

    local function ensure_slot(index)
        local slot = reader.slots[index]
        if not slot then
            slot = create_slot(api, list_area, width, run_action)
            reset_slot(slot)
            reader.slots[index] = slot
        end
        return slot
    end
    for i = 1, 16 do
        ensure_slot(i)
    end

    call(shell.prev_btn.button, "SetScript", "OnClick", function()
        local input_open = call(input_bar, "IsShown") == true
        local input_pad = input_open and ((call(input_bar, "GetHeight") or 54) + 10) or 0
        page_step_paged(reader, -1, reader.body_h - input_pad)
    end)
    call(shell.next_btn.button, "SetScript", "OnClick", function()
        local input_open = call(input_bar, "IsShown") == true
        local input_pad = input_open and ((call(input_bar, "GetHeight") or 54) + 10) or 0
        page_step_paged(reader, 1, reader.body_h - input_pad)
    end)
    call(frame, "EnableMouseWheel", true)
    call(frame, "SetScript", "OnMouseWheel", function(_, delta)
        scroll_paged(reader, delta > 0 and -1 or 1)
    end)
    if shell.flight_land_btn then
        call(shell.flight_land_btn.button, "SetScript", "OnClick", function()
            local f = flight_state.active
            if not f or f.early_landing or not s:live() then return end
            if Client.request_early_landing(api) then
                f.early_landing = true
                reader:sync_flight(f)
            end
        end)
    end
    call(frame, "HookScript", "OnHide", function()
        stop_flight_tick()
        if shell.flight_land_btn and Client.tooltip_owned(api, shell.flight_land_btn.button) then
            Client.hide_item_tooltip(api)
        end
        if reader.scrollbar then reader.scrollbar:stop_drag() end
        reader.close_input()
    end)

    function reader.add(title, text, caption, action, highlight, target, meta)
        reader.rows[#reader.rows + 1] = {
            title = title, text = text, caption = caption, action = action,
            highlight = highlight, target = target, meta = meta,
        }
    end

    function reader:sync_flight(flight)
        local on_taxi, taxi_ok = Client.on_taxi(api)
        local want = flight ~= nil and call(frame, "IsShown") == true and (on_taxi == true or not taxi_ok)
        if want then
            local layout_changed = false
            flight_state.active = flight
            if not flight_state.strip_shown then
                flight_state.strip_shown = true
                call(shell.flight_strip, "Show")
                call(shell.body, "ClearAllPoints")
                call(shell.body, "SetPoint", "TOPLEFT", frame, "TOPLEFT", shell.pad, -shell.body_top_flight)
                call(shell.body, "SetSize", width, shell.body_h_flight)
                reader.body_h = shell.body_h_flight
                reader._page_key, reader._measured_h, reader._page_stack = nil, {}, {}
                layout_changed = true
            end
            local can_land = shell.flight_land_btn ~= nil and Client.can_request_early_landing(api)
            local stopping = flight.early_landing == true
            local right_anchor = (can_land and shell.flight_land_btn.button) or shell.flight_timer_fs
            local flight_changed = flight ~= flight_state.last_flight
            local land_changed = can_land ~= flight_state.last_can_land
            local stop_changed = stopping ~= flight_state.last_stopping
            if flight_changed or land_changed then
                local has_route = not flight.unknown_start and type(flight.origin) == "string" and flight.origin ~= ""
                    and type(flight.dest) == "string" and flight.dest ~= ""
                call(shell.flight_dest_fs, "ClearAllPoints")
                if has_route then
                    local short_o = short_hub_name(flight.origin)
                    local short_d = short_hub_name(flight.dest)
                    call(shell.flight_origin_fs, "SetText", short_o)
                    local ow = measure_width(shell.flight_origin_fs, short_o, 6.5)
                    call(shell.flight_origin_fs, "SetWidth", math.min(220, math.max(12, ow + 2)))
                    call(shell.flight_origin_fs, "Show")
                    call(shell.flight_arrow_fs, "Show")
                    call(shell.flight_dest_fs, "SetPoint", "LEFT", shell.flight_arrow_fs, "RIGHT", 0, 0)
                    call(shell.flight_dest_fs, "SetPoint", "RIGHT", right_anchor, "LEFT", -8, 0)
                    call(shell.flight_dest_fs, "SetText", short_d)
                else
                    call(shell.flight_origin_fs, "Hide")
                    call(shell.flight_arrow_fs, "Hide")
                    call(shell.flight_dest_fs, "SetPoint", "TOPLEFT", shell.flight_strip, "TOPLEFT", shell.pad - 1, -10)
                    call(shell.flight_dest_fs, "SetPoint", "RIGHT", right_anchor, "LEFT", -8, 0)
                    call(shell.flight_dest_fs, "SetText", "On a flight path")
                end
            end
            if flight_changed then
                flight_state.last_flight = flight
                flight_state.last_sec = nil
                flight_state.last_badge_x = nil
                local has_dur = type(flight.duration) == "number" and flight.duration > 0
                call(shell.flight_timer_fs, "ClearAllPoints")
                if has_dur then
                    Client.apply_font(shell.flight_timer_fs, T.type.title, false, true)
                    call(shell.flight_timer_fs, "SetPoint", "TOPRIGHT", shell.flight_strip, "TOPRIGHT", -(shell.pad - 1), -7)
                    Client.safe_text_color(shell.flight_timer_fs, unpack(C.brand))
                else
                    Client.apply_font(shell.flight_timer_fs, T.type.body, false, true)
                    call(shell.flight_timer_fs, "SetPoint", "TOPRIGHT", shell.flight_strip, "TOPRIGHT", -(shell.pad - 1), -10)
                    Client.safe_text_color(shell.flight_timer_fs, unpack(C.mut))
                end
                if shell.flight_bar then
                    shell.flight_bar:set_fill_shown(has_dur)
                    if not has_dur then shell.flight_bar:set_ratio(0) end
                end
                if shell.flight_badge then
                    if has_dur then
                        local faction = flight.faction or Client.player_faction(api)
                        local icon_path = faction == "Horde"
                            and "Interface\\Icons\\Ability_Mount_Wyvern_01"
                            or "Interface\\Icons\\Ability_Mount_Gryphon_01"
                        if shell.flight_badge_icon then call(shell.flight_badge_icon, "SetTexture", icon_path) end
                        call(shell.flight_badge, "Show")
                    else
                        call(shell.flight_badge, "Hide")
                    end
                end
            end
            if flight_changed or land_changed or stop_changed then
                flight_state.last_can_land = can_land
                flight_state.last_stopping = stopping
                if shell.flight_land_btn then
                    shell.flight_land_btn._stopping = stopping
                    if can_land then
                        call(shell.flight_land_btn.button, "Show")
                        call(shell.flight_land_btn.button, stopping and "Disable" or "Enable")
                        call(shell.flight_land_btn.button, "SetAlpha", stopping and 0.45 or 1)
                        call(shell.flight_land_btn.label, "SetText", stopping and "Stopping..." or "Land early")
                        if Client.tooltip_owned(api, shell.flight_land_btn.button) and shell.flight_land_btn.show_tip then
                            shell.flight_land_btn.show_tip(shell.flight_land_btn.button)
                        end
                    else
                        if Client.tooltip_owned(api, shell.flight_land_btn.button) then
                            Client.hide_item_tooltip(api)
                        end
                        call(shell.flight_land_btn.button, "Hide")
                    end
                end
            end
            update_flight_display()
            if not flight_state.tick_active then
                flight_state.tick_active = true
                call(shell.flight_strip, "SetScript", "OnUpdate", on_flight_tick)
            end
            if layout_changed and not reader._rendering then
                reader.render()
            end
            return
        end
        stop_flight_tick()
        flight_state.active = nil
        flight_state.last_flight = nil
        flight_state.last_sec = nil
        flight_state.last_badge_x = nil
        flight_state.last_can_land = nil
        flight_state.last_stopping = nil
        if shell.flight_land_btn then
            shell.flight_land_btn._stopping = false
            if Client.tooltip_owned(api, shell.flight_land_btn.button) then
                Client.hide_item_tooltip(api)
            end
            call(shell.flight_land_btn.button, "Hide")
        end
        if shell.flight_badge then call(shell.flight_badge, "Hide") end
        if shell.flight_bar then
            shell.flight_bar:set_fill_shown(false)
            shell.flight_bar:set_ratio(0)
        end
        if flight_state.strip_shown then
            flight_state.strip_shown = false
            call(shell.flight_strip, "Hide")
            call(shell.body, "ClearAllPoints")
            call(shell.body, "SetPoint", "TOPLEFT", frame, "TOPLEFT", shell.pad, -shell.body_top)
            call(shell.body, "SetSize", width, shell.body_h)
            reader.body_h = shell.body_h
            reader._page_key, reader._measured_h, reader._page_stack = nil, {}, {}
            if call(frame, "IsShown") == true and not reader._rendering then
                reader.render()
            end
        end
    end

    function reader.render()
        ctx.db = s.db
        reader.rows = {}
        local fn = ns.MemberPages and ns.MemberPages.News
        if fn then
            reader._rendering = true
            fn(ctx, reader.add)
            reader._rendering = nil
        end

        local input_open = call(input_bar, "IsShown") == true
        local input_pad = input_open and ((call(input_bar, "GetHeight") or 54) + 10) or 0
        local avail_h = reader.body_h - input_pad
        if #reader.rows == 0 then
            for _, slot in ipairs(reader.slots) do reset_slot(slot); call(slot.frame, "Hide") end
            if reader.scrollbar then reader.scrollbar:hide() end
            local spec = EMPTY_SPEC.News
            empty_card:set({icon = ICONS.News, title = spec.title, body = spec.body})
            call(shell.prev_btn.button, "Hide")
            call(shell.next_btn.button, "Hide")
            call(shell.status, "SetText", reader.note or "")
            return
        end

        empty_card:set(nil)
        render_paged_rows(reader, api, list_area, width, avail_h, tostring(ctx.news_selected_id or ""),
            ensure_slot, shell.prev_btn, shell.next_btn, shell.status)
    end

    function reader:show() call(frame, "Show") end
    function reader:hide()
        stop_flight_tick()
        reader:stop_drag()
        call(frame, "Hide")
    end
    function reader:is_shown() return call(frame, "IsShown") == true end
    function reader:open(article_id, flight)
        ctx.news_selected_id = article_id
        ctx.news_order = nil
        ctx.news_read_open = nil
        reader:stop_drag()
        reader.offset, reader.note = 0, nil
        reader._page_key, reader._measured_h, reader._page_stack = nil, {}, {}
        reader.close_input()
        call(frame, "Show")
        reader._rendering = true
        reader:sync_flight(flight)
        reader._rendering = nil
        reader.render()
        return true
    end

    return reader
end

function Ops:stop_scroll_drags()
    if self.desk and self.desk.stop_drag then self.desk:stop_drag() end
    if self.flight_reader and self.flight_reader.stop_drag then self.flight_reader:stop_drag() end
end

function Ops:open_flight_news(article_id, flight)
    if not self:live() then return nil end
    if not self.flight_reader then
        local built, err = mount_flight_news_reader(self)
        if not built then return nil, err end
        self.flight_reader = built
    end
    self.flight_reader:open(article_id, flight)
    return self.flight_reader
end

-- Dynamic-height Mail & Trade side panels with red C.O.D. scam warning frame and material progress bars.
local function create_side_panel(s, parent, mail)
    local api = s.api
    local width = 352
    local frame = Client.create_frame(api, "Frame", nil, parent)
    call(frame, "SetSize", width, 120)
    call(frame, "SetFrameLevel", (call(parent, "GetFrameLevel") or 1) + 32)
    call(frame, "EnableMouse", true)
    call(frame, "SetClampedToScreen", true)
    UI.make_panel_surface(frame)
    frame.tq_dock = parent

    local title = K.make_font(api, frame, "GameFontNormalLarge", "LEFT")
    Client.apply_font(title, T.type.title)
    call(title, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 12, -10)
    call(title, "SetWidth", width - 44)
    call(title, "SetText", mail and "Guild order mail" or "Guild order check")
    Client.safe_text_color(title, unpack(C.ink))

    local view = {api = api, frame = frame, mail = mail, rows = {}, widgets = {}, note = nil}

    local function create_mat_row(box)
        local mf = Client.create_frame(api, "Frame", nil, box)
        call(mf, "SetSize", width - 24, 22)
        local mic = Client.safe_icon_texture(mf, "ARTWORK")
        call(mic, "SetPoint", "LEFT", mf, "LEFT", 0, 0)
        call(mic, "SetSize", 16, 16)
        local mlbl = K.make_font(api, mf, "GameFontHighlightSmall", "LEFT")
        call(mlbl, "SetPoint", "LEFT", mf, "LEFT", 22, 0)
        call(mlbl, "SetWidth", 174)
        call(mlbl, "SetWordWrap", false)
        local mbar = UI.make_bar(api, mf, 68, 8)
        call(mbar.frame, "SetPoint", "RIGHT", mf, "RIGHT", -40, 0)
        local mcnt = K.make_font(api, mf, "GameFontHighlightSmall", "RIGHT")
        call(mcnt, "SetPoint", "RIGHT", mf, "RIGHT", 0, 0)
        call(mcnt, "SetWidth", 34)
        call(mf, "Hide")
        return {frame = mf, icon = mic, label = mlbl, bar = mbar, count = mcnt}
    end
    local function ensure_mat(list, box, idx)
        local slot = list[idx]
        if not slot then
            slot = create_mat_row(box)
            list[idx] = slot
        end
        return slot
    end

    -- Pool of dynamic row widgets for scam warnings, mail orders, and trade checks.
    for i = 1, 6 do
        local box = Client.create_frame(api, "Frame", nil, frame)
        call(box, "SetWidth", width - 24)
        local bg = Client.safe_color_texture(box, "BACKGROUND", unpack(C.panel))
        if bg then call(bg, "SetAllPoints", box) end
        local border = K.add_border(box, Client.channels(C.black, 0))
        local div = K.make_line(box, "top", 1, C.rule, "ARTWORK")
        local h1 = K.make_font(api, box, "GameFontNormal", "LEFT")
        Client.apply_font(h1, T.type.section)
        local h2 = K.make_font(api, box, "GameFontHighlightSmall", "LEFT")
        call(h2, "SetWordWrap", true)
        local idx = i
        local btn = make_btn(api, box, 76, 24, "Fill in", function()
            local row = view.widgets[idx].row
            if not row or not row.action or not s:live() or Client.reload_blocked(api) then return end
            local _, note = row.action()
            view.note = note
            if s:live() and call(frame, "IsShown") then view.render() end
        end)
        local mats, get_mats = {}, {}
        for j = 1, 4 do mats[j] = create_mat_row(box) end
        for j = 1, 2 do get_mats[j] = create_mat_row(box) end
        local col_l = K.make_font(api, box, "GameFontDisableSmall", "LEFT")
        local col_r = K.make_font(api, box, "GameFontDisableSmall", "LEFT")
        local warn_fs = K.make_font(api, box, "GameFontHighlightSmall", "LEFT")
        call(box, "Hide")
        view.widgets[i] = {frame = box, bg = bg, border = border, div = div, h1 = h1, h2 = h2, btn = btn, mats = mats, get_mats = get_mats, col_l = col_l, col_r = col_r, warn = warn_fs}
    end

    local foot = K.make_font(api, frame, "GameFontHighlightSmall", "LEFT")
    call(foot, "SetWidth", width - 24)
    Client.safe_text_color(foot, unpack(C.mut))
    view.foot = foot

    function view.add(t, text, caption, action, highlight, target, meta)
        view.rows[#view.rows + 1] = {title = t, text = text, caption = caption, action = action, highlight = highlight, target = target, meta = meta}
    end

    function view.render()
        view.rows = {}
        s:order_rows(mail, view.add)
        if #view.rows == 0 then
            call(frame, "Hide")
            return
        end
        local y = 36
        for i, w in ipairs(view.widgets) do
            local row = view.rows[i]
            w.row = row
            if not row then
                call(w.frame, "Hide")
            else
                local m = row.meta or {}
                call(w.btn.button, "Hide")
                call(w.col_l, "Hide")
                call(w.col_r, "Hide")
                call(w.warn, "Hide")
                for _, mat in ipairs(w.mats) do call(mat.frame, "Hide") end
                for _, mat in ipairs(w.get_mats) do call(mat.frame, "Hide") end
                call(w.frame, "ClearAllPoints")
                call(w.frame, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 12, -y)

                if m.kind == "cod_scam" then
                    -- Crisp 4-side red warning frame with generous inner padding and gold price highlight.
                    K.set_bg_color(w.bg, Client.channels(C.fail, T.alpha.tint))
                    K.set_border_color(w.border, unpack(C.fail))
                    call(w.div, "Hide")
                    local pad_w = width - 48
                    call(w.h1, "ClearAllPoints")
                    call(w.h1, "SetPoint", "TOPLEFT", w.frame, "TOPLEFT", 12, -10)
                    call(w.h1, "SetWidth", pad_w)
                    call(w.h1, "SetText", row.title)
                    Client.safe_text_color(w.h1, unpack(C.fail))
                    local body_txt = row.text
                    if m.sender and m.price then
                        body_txt = m.sender .. " wants " .. Client.color_code(C.warn) .. m.price .. "|r and is not in the guild."
                    end
                    call(w.h2, "ClearAllPoints")
                    call(w.h2, "SetPoint", "TOPLEFT", w.frame, "TOPLEFT", 12, -28)
                    call(w.h2, "SetWidth", pad_w)
                    call(w.h2, "SetText", body_txt)
                    Client.safe_text_color(w.h2, unpack(C.ink))
                    local body_h = math.max(wrap_lines(row.text or "", pad_w, 6.2) * 14, call(w.h2, "GetStringHeight") or 0)
                    local box_h = math.max(58, 28 + body_h + 12)
                    call(w.frame, "SetHeight", box_h)
                    y = y + box_h + 8
                elseif m.kind == "mail_order" then
                    K.set_bg_color(w.bg, Client.channels(C.black, 0))
                    K.set_border_color(w.border, Client.channels(C.black, 0))
                    call(w.div, i > 1 and "Show" or "Hide")
                    local top_pad = i > 1 and 8 or 0
                    call(w.h1, "ClearAllPoints")
                    call(w.h1, "SetPoint", "TOPLEFT", w.frame, "TOPLEFT", 0, -top_pad)
                    call(w.h1, "SetWidth", width - 110)
                    call(w.h1, "SetText", row.title)
                    Client.safe_text_color(w.h1, unpack(C.ink))
                    call(w.h2, "ClearAllPoints")
                    call(w.h2, "SetPoint", "TOPLEFT", w.frame, "TOPLEFT", 0, -(top_pad + 16))
                    call(w.h2, "SetWidth", width - 110)
                    call(w.h2, "SetText", m.subtitle or "")
                    Client.safe_text_color(w.h2, unpack(C.dim))
                    call(w.btn.button, "ClearAllPoints")
                    call(w.btn.button, "SetPoint", "TOPRIGHT", w.frame, "TOPRIGHT", 0, -(top_pad + 2))
                    call(w.btn.label, "SetText", row.caption or "Fill in")
                    style_btn(w.btn, m.primary, false)
                    call(w.btn.button, "Show")
                    local my = top_pad + 36
                    for j, mat in ipairs(m.materials or {}) do
                        local slot = ensure_mat(w.mats, w.frame, j)
                        call(slot.frame, "ClearAllPoints")
                        call(slot.frame, "SetPoint", "TOPLEFT", w.frame, "TOPLEFT", 0, -my)
                        call(slot.frame, "SetSize", width - 24, 22)
                        set_item_icon(api, slot.icon, mat.item_id)
                        call(slot.label, "SetText", mat.name)
                        call(slot.label, "SetWidth", 174)
                        Client.safe_text_color(slot.label, unpack(K.quality_color(mat.quality)))
                        local frac = mat.need > 0 and math.min(1, mat.have / mat.need) or 0
                        set_bar(slot.bar, 68, 8, frac, mat.ready and C.ok or C.warn)
                        call(slot.count, "SetText", mat.have .. "/" .. mat.need)
                        Client.safe_text_color(slot.count, unpack(mat.ready and C.ok or C.ink))
                        call(slot.frame, "Show")
                        my = my + 24
                    end
                    call(w.frame, "SetHeight", my + 4)
                    y = y + my + 8
                elseif m.kind == "trade_order" then
                    K.set_bg_color(w.bg, Client.channels(C.black, 0))
                    K.set_border_color(w.border, Client.channels(C.black, 0))
                    call(w.div, i > 1 and "Show" or "Hide")
                    call(title, "SetText", row.title)
                    call(w.h1, "ClearAllPoints")
                    call(w.h1, "SetPoint", "TOPLEFT", w.frame, "TOPLEFT", 0, 0)
                    call(w.h1, "SetWidth", width - 24)
                    call(w.h1, "SetText", m.recipe or "")
                    Client.safe_text_color(w.h1, unpack(C.dim))
                    call(w.h2, "SetText", "")
                    call(w.col_l, "ClearAllPoints")
                    call(w.col_l, "SetPoint", "TOPLEFT", w.frame, "TOPLEFT", 0, -22)
                    call(w.col_l, "SetText", "You give")
                    Client.safe_text_color(w.col_l, unpack(C.mut))
                    call(w.col_l, "Show")
                    call(w.col_r, "ClearAllPoints")
                    call(w.col_r, "SetPoint", "TOPLEFT", w.frame, "TOPLEFT", 172, -22)
                    call(w.col_r, "SetText", "You get")
                    Client.safe_text_color(w.col_r, unpack(C.mut))
                    call(w.col_r, "Show")
                    local left_y, right_y = 38, 38
                    for j, mat in ipairs(m.give or {}) do
                        local slot = ensure_mat(w.mats, w.frame, j)
                        call(slot.frame, "ClearAllPoints")
                        call(slot.frame, "SetPoint", "TOPLEFT", w.frame, "TOPLEFT", 0, -left_y)
                        call(slot.frame, "SetSize", 160, 22)
                        set_item_icon(api, slot.icon, mat.item_id)
                        call(slot.label, "SetWidth", 102)
                        call(slot.label, "SetText", mat.name)
                        Client.safe_text_color(slot.label, unpack(K.quality_color(mat.quality)))
                        call(slot.bar.frame, "Hide")
                        call(slot.count, "SetText", mat.have .. "/" .. mat.need)
                        Client.safe_text_color(slot.count, unpack(mat.ready and C.ok or C.ink))
                        call(slot.frame, "Show")
                        left_y = left_y + 24
                    end
                    for j, mat in ipairs(m.get or {}) do
                        local slot = ensure_mat(w.get_mats, w.frame, j)
                        call(slot.frame, "ClearAllPoints")
                        call(slot.frame, "SetPoint", "TOPLEFT", w.frame, "TOPLEFT", 172, -right_y)
                        call(slot.frame, "SetSize", 156, 22)
                        set_item_icon(api, slot.icon, mat.item_id)
                        call(slot.label, "SetWidth", 98)
                        call(slot.label, "SetText", mat.name)
                        Client.safe_text_color(slot.label, unpack(K.quality_color(mat.quality)))
                        call(slot.bar.frame, "Hide")
                        call(slot.count, "SetText", mat.have .. "/" .. mat.need)
                        Client.safe_text_color(slot.count, unpack(mat.ready and C.ok or C.ink))
                        call(slot.frame, "Show")
                        right_y = right_y + 24
                    end
                    local bottom = math.max(left_y, right_y)
                    if m.missing then
                        call(w.warn, "ClearAllPoints")
                        call(w.warn, "SetPoint", "TOPLEFT", w.frame, "TOPLEFT", 0, -(bottom + 4))
                        call(w.warn, "SetWidth", width - 24)
                        call(w.warn, "SetText", m.missing)
                        Client.safe_text_color(w.warn, unpack(C.warn))
                        call(w.warn, "Show")
                        bottom = bottom + 22
                    end
                    call(w.frame, "SetHeight", bottom + 4)
                    y = y + bottom + 8
                end
                call(w.frame, "Show")
            end
        end
        local foot_text = view.note or (mail and "You check the mail and send it yourself." or "")
        call(foot, "ClearAllPoints")
        call(foot, "SetPoint", "TOPLEFT", frame, "TOPLEFT", 12, -y)
        call(foot, "SetText", foot_text)
        call(foot, foot_text ~= "" and "Show" or "Hide")
        local total_h = y + (foot_text ~= "" and 24 or 8)
        call(frame, "SetHeight", total_h)
        call(frame, "Show")
    end

    return view
end

function Ops:side(mail, visible)
    local api = self.api
    local parent = api[mail and "MailFrame" or "TradeFrame"]
    local key = mail and "mail_panel" or "trade_panel"
    local view = self[key]
    if not visible or not parent or not self:live() or Client.reload_blocked(api) then
        if view then call(view.frame, "Hide") end
        return
    end
    if not view then
        view = create_side_panel(self, parent, mail)
        self[key] = view
        self.app.raid_tools:side_mover(view.frame, mail and "Guild order mail" or "Guild order check", key)
    end
    view.render()
end
