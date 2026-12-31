-- Keep raw game reads in ClientAdapter. Test both api.Name and api["Name"].
local root = assert(arg[1])
local restricted = {}
for name in ([[
    GetNumSavedInstances GetSavedInstanceInfo GetSavedInstanceEncounterInfo RequestRaidInfo
    GetContainerNumSlots GetContainerItemInfo GetContainerItemID GetSendMailItem GetInboxHeaderInfo
    GetNumGuildBankTabs GetGuildBankTabInfo GetGuildBankItemInfo GetGuildBankItemLink QueryGuildBankTab GetCurrentGuildBankTab UnitOnTaxi
    NumTaxiNodes TaxiNodeGetType TaxiNodeName TakeTaxiNode TaxiRequestEarlyLanding
    GetNumRoutes TaxiGetNodeSlot GetAllTaxiNodes GetTaxiMapID
    GetConfigIDByTreeID GetConfigIDBySystemID GetConfigsByType GetConfigInfo GetNodeInfo
    SetSendMailCOD GetTradeTargetItemLink GetTradeTargetItemInfo LoadAddOn Logout TargetUnit
    UnitGUID UnitName UnitFullName GetNumGroupMembers GetRaidRosterInfo GetMasterLootCandidate
    GetItemInfo GetNumLootItems GetLootSourceInfo GetLootSlotInfo GetLootSlotLink GetLootMethod
    GetSpellName GetSpellInfo GetSpellCooldown GetSpellTexture UnitCastingInfo UnitChannelInfo
    UnitBuff UnitDebuff GetAuraDataByIndex UnitHealth UnitHealthMax UnitPower UnitPowerMax
    UnitAffectingCombat UnitClass UnitClassification UnitExists UnitFactionGroup UnitGroupRolesAssigned
    UnitInRange UnitIsDeadOrGhost UnitIsGroupLeader UnitIsConnected UnitResistance GetReadyCheckStatus
    IsMouseButtonDown
]]):gmatch("%S+") do
    restricted[name] = true
end

local function raw_read(line)
    -- A capability check does not call the API or take a copy of it.
    line = line:gsub("type%([%w_%.]+%.(%w+)%)", "")
    for name in line:gmatch("[%a_][%w_]*") do
        if restricted[name] then return name end
    end
end

assert(raw_read("local guid = api.UnitGUID(unit)") == "UnitGUID")
assert(raw_read("local status = api.GetReadyCheckStatus(unit)") == "GetReadyCheckStatus")
assert(raw_read('pcall(api["GetLootSourceInfo"], slot)') == "GetLootSourceInfo")
assert(raw_read("local fn = api.C_Spell.GetSpellCooldown") == "GetSpellCooldown")
assert(not raw_read("type(api.C_Spell.GetSpellCooldown)"))

for entry in io.lines(root .. "/TigerQuartermaster.toc") do
    local file = entry:gsub("\\", "/"):match("^%s*([%w_/%-.]+%.lua)%s*$")
    if file and not file:match("^Libs/") and file ~= "ClientAdapter.lua" then
        local number = 0
        for line in io.lines(root .. "/" .. file) do
            number = number + 1
            if not line:match("^%s*%-%-") then
                local name = raw_read(line)
                if name then error(file .. ":" .. number .. ": read " .. name .. " through ClientAdapter") end
            end
        end
    end
end

-- Synthetic values have the right Lua type. Type checks alone must not let them through.
local client = dofile(root .. "/ClientAdapter.lua")
local api = {
    IsInGuild = function() return true end,
    GetGuildInfo = function() return "Tiger Team" end,
    issecretvalue = function(v) return v == "Hidden" end,
    canaccessvalue = function(v) return v ~= 17 end,
    IsInRaid = function() return true end,
    GetNumGroupMembers = function() return 1 end,
    GetRaidRosterInfo = function() return "Hidden", 2 end,
    UnitName = function() return "Hidden" end,
    GetMasterLootCandidate = function() return "Hidden" end,
    GetNumLootItems = function() return 17 end,
    GetLootSlotInfo = function() return nil, "Ring" end,
    C_Spell = {
        GetSpellName = function() return "Hidden" end,
        GetSpellInfo = function() return {spellID = 17} end,
        GetSpellTexture = function() return 17 end,
        GetSpellCooldown = function() return {startTime = 1, duration = 17} end,
    },
}
assert(client.player_name(api) == "")
assert(not client.can_view_groups(api))
local _, members = client.read_roster(api)
assert(#members == 0)
api.UnitName = function() return "Lead" end
api.GetNumGroupMembers = function() return 2 end
api.GetRaidRosterInfo = function(index)
    if index == 1 then return "Lead", 2, 1, nil, nil, nil, nil, true end
    return "Hidden", 0, 1, nil, nil, nil, nil, true, false, nil, true
end
local _, visible, info = client.read_roster(api)
assert(#visible == 1 and visible[1].name == "Lead")
assert(not info.active_lm, "a hidden loot master must not transfer authority to the raid leader")
api.GetRaidRosterInfo = function() return "Lead", 17 end
assert(not client.can_view_groups(api))
assert(not client.read_master_loot_candidates(api, 1))
assert(not client.find_master_loot_candidate(api, 1, "Hidden"))
local _, items = client.read_loot_items(api, 1, "scope")
assert(#items == 0)
assert(not client.spell_name(api, 1))
assert(not client.known_spell(api, "Heal"))
assert(not client.spell_icon(api, 1))
assert(not client.spell_cooldown_left(api, 1))
local fallback_calls = 0
api.GetMasterLootCandidate = function(slot, index)
    if index then return index == 1 and "Hidden" or nil end
    fallback_calls = fallback_calls + 1
    if slot == 2 then return "Lead" end
end
assert(not client.find_master_loot_candidate(api, 5, "Lead"), "hidden candidates must block fallback")
assert(not client.read_master_loot_candidates(api, 5))
assert(fallback_calls == 0)
api.GetMasterLootCandidate = function(index, second)
    if not second and index == 2 then return "Lead" end
end
assert(client.find_master_loot_candidate(api, 5, "Lead") == 2)
assert(client.read_master_loot_candidates(api, 5)[1] == "Lead")

api.C_TradeSkillUI = {GetRecipeSchematic = function()
    return {reagentSlotSchematics = {{quantityRequired = 1, reagents = {{itemID = 42}}}}}
end}
api.GetItemInfo = function() return "Cloth", nil, 17 end
local reagent = client.get_recipe_reagents(api, 1)[1]
assert(reagent.name == "Cloth" and reagent.quality == nil, "hidden reagent quality")
assert(client.item_basics(api, 42).quality == nil)
assert(client.read_item_usability_info(api, 42).quality == nil)

api.C_GuildBank = {IsGuildBankEnabled = function() return true end}
api.GetNumGuildBankTabs = function() return 17 end
api.GetGuildBankItemInfo = function() return nil, 0 end
api.GetGuildBankItemLink = function() return nil end
assert(client.guild_bank_counts(api) == nil, "hidden tab count rejected")
api.GetNumGuildBankTabs = function() return 1 end
api.GetGuildBankTabInfo = function() return "Tab 1", 1, 17, true end
assert(client.guild_bank_counts(api) == nil, "hidden tab visibility rejected")
api.GetGuildBankTabInfo = function() return "Tab 1", 1, true, true end
api.GetGuildBankItemInfo = function(_, slot) return slot == 1 and 17 or nil, slot == 1 and 4 or 0 end
assert(client.guild_bank_counts(api) == nil, "hidden guild bank texture rejected")
api.GetGuildBankItemInfo = function(_, slot) return slot == 1 and 123 or nil, slot == 1 and 17 or 0 end
assert(client.guild_bank_counts(api) == nil, "hidden guild bank count rejected")
api.GetGuildBankItemInfo = function(_, slot) return slot == 1 and 123 or nil, slot == 1 and 4 or 0 end
api.GetGuildBankItemLink = function() return "Hidden" end
assert(client.guild_bank_counts(api) == nil, "hidden guild bank link rejected")
api.UnitOnTaxi = function() return 17 end
local taxi_hidden, taxi_hidden_ok = client.on_taxi(api)
assert(taxi_hidden == false and taxi_hidden_ok == false, "hidden UnitOnTaxi rejected with ok == false")
api.UnitOnTaxi = function() error("taxi api failed") end
local taxi_err, taxi_err_ok = client.on_taxi(api)
assert(taxi_err == false and taxi_err_ok == false, "erroring UnitOnTaxi rejected with ok == false")
api.UnitOnTaxi = nil
local taxi_nil, taxi_nil_ok = client.on_taxi(api)
assert(taxi_nil == false and taxi_nil_ok == false, "missing UnitOnTaxi returns ok == false")
api.UnitOnTaxi = function() return true end
local taxi_yes, taxi_yes_ok = client.on_taxi(api)
assert(taxi_yes == true and taxi_yes_ok == true, "accessible true UnitOnTaxi returns true, true")
api.UnitOnTaxi = function() return false end
local taxi_no, taxi_no_ok = client.on_taxi(api)
assert(taxi_no == false and taxi_no_ok == true, "accessible false UnitOnTaxi returns false, true")
api.NumTaxiNodes = function() return 17 end
api.TaxiNodeGetType = function() return "REACHABLE" end
api.TaxiNodeName = function() return "Kargath, Badlands" end
assert(client.taxi_map_snapshot(api) == nil, "hidden NumTaxiNodes rejected")
api.NumTaxiNodes = function() return 2 end
api.TaxiNodeGetType = function(i) return i == 1 and "CURRENT" or "Hidden" end
api.TaxiNodeName = function(i) return i == 1 and "Kargath, Badlands" or "Hidden" end
local snap = assert(client.taxi_map_snapshot(api), "taxi snapshot returns accessible nodes")
assert(snap.origin == "Kargath, Badlands", "accessible CURRENT node recorded")
assert(snap.nodes[2] == nil, "hidden taxi node dropped")
api.UnitFactionGroup = function() return "Hidden" end
assert(client.player_faction(api) == nil, "hidden UnitFactionGroup rejected")
api.UnitFactionGroup = function() return "Horde" end
assert(client.player_faction(api) == "Horde", "accessible Horde faction returned")
api.UnitFactionGroup = function() return "Alliance" end
assert(client.player_faction(api) == "Alliance", "accessible Alliance faction returned")
api.UnitFactionGroup = function() return "Neutral" end
assert(client.player_faction(api) == nil, "non-Horde/Alliance faction returns nil")
assert(client.left_mouse_down(api) == nil, "missing IsMouseButtonDown returns nil")
api.IsMouseButtonDown = function() return 17 end
assert(client.left_mouse_down(api) == false, "hidden IsMouseButtonDown returns false")
api.IsMouseButtonDown = function(btn) return btn == "LeftButton" end
assert(client.left_mouse_down(api) == true, "accessible true IsMouseButtonDown returns true")
api.IsMouseButtonDown = function(btn) return btn == "LeftButton" and 1 or nil end
assert(client.left_mouse_down(api) == true, "numeric 1 IsMouseButtonDown returns true")
api.IsMouseButtonDown = function() return false end
assert(client.left_mouse_down(api) == false, "false IsMouseButtonDown returns false")
api.IsMouseButtonDown = function() return nil end
assert(client.left_mouse_down(api) == false, "nil IsMouseButtonDown returns false")

-- Frequent Flier perk (C_Traits tree 1188 / node 110300) and taxi route legs secret-value guards.
assert(client.flight_speed_mult(api) == 1.0, "missing C_Traits defaults flight_speed_mult to 1.0")
api.C_Traits = {
    GetConfigIDBySystemID = function() return 17 end,
    GetNodeInfo = function() return {activeRank = 1} end,
}
assert(client.flight_speed_mult(api) == 1.0, "hidden configID rejected")
api.C_Traits = {
    GetConfigIDBySystemID = function() return 99 end,
    GetNodeInfo = function() return {activeRank = 17} end,
}
assert(client.flight_speed_mult(api) == 1.0, "hidden activeRank rejected")
api.C_Traits = {
    GetConfigIDBySystemID = function() return 99 end,
    GetNodeInfo = function(cid, nid) return (cid == 99 and nid == 110300) and {activeRank = 0} or nil end,
}
assert(client.flight_speed_mult(api) == 1.0, "rank 0 returns 1.0")
api.C_Traits = {
    GetConfigIDBySystemID = function() return 99 end,
    GetNodeInfo = function(cid, nid) return (cid == 99 and nid == 110300) and {activeRank = 1} or nil end,
}
assert(client.flight_speed_mult(api) == 1.2, "active rank > 0 via GetConfigIDBySystemID returns 1.2")
api.C_Traits = {
    GetConfigIDByTreeID = function(tid) return tid == 1188 and 77 or nil end,
    GetNodeInfo = function(cid, nid) return (cid == 77 and nid == 110300) and {activeRank = 1} or nil end,
}
assert(client.flight_speed_mult(api) == 1.2, "active rank > 0 via GetConfigIDByTreeID(1188) returns 1.2")

api.GetNumRoutes = function() return 17 end
api.TaxiGetNodeSlot = function() return 1 end
assert(client.taxi_route_legs(api, 2, snap) == nil, "hidden GetNumRoutes rejected")
api.GetNumRoutes = function() return 1 end
api.TaxiGetNodeSlot = function() return 17 end
assert(client.taxi_route_legs(api, 2, snap) == nil, "hidden TaxiGetNodeSlot rejected")
api.NumTaxiNodes = function() return 3 end
api.TaxiNodeGetType = function(i) return i == 1 and "CURRENT" or "REACHABLE" end
api.TaxiNodeName = function(i)
    return ({[1] = "Undercity, Tirisfal", [2] = "Tarren Mill, Hillsbrad", [3] = "Hammerfall, Arathi"})[i]
end
api.GetTaxiMapID = function() return 1415 end
api.C_TaxiMap = {
    GetAllTaxiNodes = function(mid)
        if mid ~= 1415 then return nil end
        return {
            {nodeID = 11, name = "Undercity, Tirisfal", slotIndex = 1},
            {nodeID = 13, name = "Tarren Mill, Hillsbrad", slotIndex = 2},
            {nodeID = 17, name = "Hammerfall, Arathi", slotIndex = 3}, -- hidden nodeID 17 dropped safely
        }
    end,
}
api.GetNumRoutes = function() return 2 end
api.TaxiGetNodeSlot = function(_, hop, is_start)
    if hop == 1 then return is_start and 1 or 2 end
    if hop == 2 then return is_start and 2 or 3 end
end
local full_snap = assert(client.taxi_map_snapshot(api))
local legs = assert(client.taxi_route_legs(api, 3, full_snap), "accessible 2-hop legs returned")
assert(#legs == 2 and legs[1].from == "Undercity, Tirisfal" and legs[1].to == "Tarren Mill, Hillsbrad"
    and legs[1].from_id == 11 and legs[1].to_id == 13
    and legs[2].from == "Tarren Mill, Hillsbrad" and legs[2].to == "Hammerfall, Arathi"
    and legs[2].to_id == nil, "legs map names and filter hidden nodeIDs")
print("Restricted game API checks passed")
