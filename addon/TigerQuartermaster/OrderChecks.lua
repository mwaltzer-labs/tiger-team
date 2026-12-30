local _, ns = ...
local Client, Ops = ns.ClientAdapter, ns.GuildOps

local function money(copper)
    local ui = ns.UI
    if ui and ui.format_money then return ui.format_money(copper) end
    return tostring(copper or 0) .. "c"
end

local function orders(s)
    local snapshot = (s.db.orders or {}).snapshot or {}
    local rows, seen = {}, {}
    if not ns.Courier.binding(s.db) then return rows end
    for _, scope in ipairs({"mine", "requested"}) do
        for _, order in ipairs(snapshot[scope] or {}) do
            if (order.state == "claimed" or order.state == "ready") and not seen[order.order_id]
                and (not order.expires_at or order.expires_at > Client.now(s.api)) then
                local crafting = order.crafter_name == s.me
                local recipient = crafting and order.requester_name or order.crafter_name
                if (crafting or order.requester_name == s.me) and s.guild[recipient] and recipient ~= s.me then
                    seen[order.order_id] = true
                    rows[#rows + 1] = {order = order, recipient = recipient, crafting = crafting}
                end
            end
        end
    end
    return rows
end

local function material_list(s, order, side, finished)
    local api = s.api
    local counts = Client.order_items(api, side)
    local items = {}
    if finished then
        local id = order.item_id
        local have = id and (counts[id] or 0) or 0
        local need = order.quantity or 1
        local basics = id and Client.item_basics(api, id) or {}
        items[1] = {
            item_id = id,
            name = basics.name or order.recipe_name or "Item",
            quality = basics.quality,
            have = have,
            need = need,
            ready = id ~= nil and have >= need,
        }
        return items
    end
    local saved = (s.db.crafts or {}).reagents or {}
    for _, r in ipairs(Client.get_recipe_reagents(api, order.recipe_id) or saved[order.recipe_id] or {}) do
        if r.item_id then
            local have = counts[r.item_id] or 0
            local need = (r.count or 1) * (order.quantity or 1)
            local basics = Client.item_basics(api, r.item_id) or {}
            items[#items + 1] = {
                item_id = r.item_id,
                name = r.name or basics.name or ("Item #" .. tostring(r.item_id)),
                quality = r.quality or basics.quality,
                have = have,
                need = need,
                ready = have >= need,
            }
        end
    end
    return items
end

local function progress_text(items, finished)
    if #items == 0 then return finished and "Item unknown" or "Reagents unknown" end
    local parts = {}
    for _, m in ipairs(items) do
        local tally = (m.ready and "Ready " or "") .. m.have .. "/" .. m.need
        parts[#parts + 1] = finished and ("Item " .. tally) or (m.name .. " " .. tally)
    end
    return table.concat(parts, ", ")
end

function Ops:address(row)
    if not self:roster() or not self.mail_open then return false end
    for _, verified in ipairs(orders(self)) do
        if verified.order == row.order and verified.recipient == row.recipient then
            return Client.fill_order_mail(self.api, verified.recipient, verified.order.order_id)
        end
    end
    return false
end

function Ops:order_rows(mail, add)
    if not self:roster() then return end
    if mail then
        for _, row in ipairs(Client.cod_senders(self.api)) do
            local key = ns.Crafts.identity(row.sender, self.realm)
            if not key or not self.source.members[key] then
                local sender = row.sender:gsub("|", "||")
                local price = money(row.cod)
                add("Do not pay mail " .. row.index,
                    sender .. " wants " .. price .. " and is not in the guild.",
                    nil, nil, true, nil, {
                        kind = "cod_scam",
                        mail_index = row.index,
                        sender = sender,
                        price = price,
                    })
            end
        end
    end
    local list = orders(self)
    local primary_used = false
    for _, row in ipairs(list) do
        local order = row.order
        local qty = order.quantity or 1
        if mail then
            local mats = material_list(self, order, "mail", row.crafting)
            local subtitle = row.crafting
                and ("You crafted " .. qty .. " " .. order.recipe_name .. ".")
                or ("Materials for " .. order.recipe_name .. ".")
            local is_primary = not primary_used
            primary_used = true
            add("To " .. row.recipient,
                subtitle .. " " .. progress_text(mats, row.crafting),
                "Fill in",
                function()
                    if not self:address(row) then return nil, "Check the recipient and C.O.D. setting." end
                    return true, "Review the mail before you send it."
                end,
                false, nil, {
                    kind = "mail_order",
                    recipient = row.recipient,
                    subtitle = subtitle,
                    materials = mats,
                    primary = is_primary,
                })
        elseif Client.ready_name(self.api, "npc") == row.recipient then
            local give_mats = material_list(self, order, "player", row.crafting)
            local get_mats = material_list(self, order, "target", not row.crafting)
            local missing
            for _, list_side in ipairs({give_mats, get_mats}) do
                for _, m in ipairs(list_side) do
                    if m.have < m.need then
                        local diff = m.need - m.have
                        missing = diff .. " " .. m.name .. (diff == 1 and " is still missing." or " are still missing.")
                        break
                    end
                end
                if missing then break end
            end
            local finished_mats = row.crafting and give_mats or get_mats
            local reagent_mats = row.crafting and get_mats or give_mats
            add("Order with " .. row.recipient,
                progress_text(finished_mats, true) .. " · " .. progress_text(reagent_mats, false),
                nil, nil, false, nil, {
                    kind = "trade_order",
                    recipient = row.recipient,
                    recipe = (qty > 1 and (qty .. " ") or "") .. order.recipe_name,
                    give = give_mats,
                    get = get_mats,
                    missing = missing,
                })
        end
    end
end
