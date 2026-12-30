-- Tests of Ledger.lua: the reader of LedgerData.lua and the rules that the Standings and History pages show.
local MODULE = "addon/TigerQuartermaster/Ledger.lua"
local FIXTURE = "addon/test/fixtures/ledger-ui-data.lua"

local function equal(actual, expected, label)
    assert(actual == expected, (label and label .. ": " or "") .. tostring(actual) .. " ~= " .. tostring(expected))
end

local function test(name, run)
    local ok, err = pcall(run)
    if not ok then error(name .. ": " .. tostring(err), 0) end
    print("PASS " .. name)
end

local Ledger = assert(dofile(MODULE))
local function raw() return assert(dofile(FIXTURE)) end
local function model(change)
    local data = raw()
    if change then change(data) end
    return Ledger.load(data)
end

local function names(rows)
    local out = {}
    for i, row in ipairs(rows) do out[i] = row.name end
    return table.concat(out, ",")
end

test("the Go ledger sample supplies standings and award details", function()
    local env = {}
    setfenv(assert(loadfile("addon/test/fixtures/LedgerData.sample.lua")), env)()
    local data = Ledger.load(env.TigerQuartermasterLedgerData)
    equal(data.state, "ready")
    equal(data.season.name, "Season 1")
    equal(data.own.ordinary.member_id, "m2")
    equal(data.own.ordinary.turn, 1)
    equal(data.ledgers.prized.rows[1].credit, "+1")
    equal(data.awards_total, 2)
    equal(#data.awards, 1, "skip the free roll without a winner name or ID")
    local award = data.awards[1]
    equal(award.item_id, 28770)
    equal(award.ledger, "prized")
    equal(award.change_dec, -0.5)
    equal(award.claimants[1].turn_before, 2)
    equal(award.claimants[2].in_group, false)
    equal(award.winner_id, "m1")
end)

test("live standings replay confirmed revisions from the original list", function()
    local rows = {{name = "Alder Stone", member_id = "1", credit = "1/3", turn = 1},
        {name = "Blair Oak", member_id = "2", credit = "1/3", turn = 2},
        {name = "Casey Reed", member_id = "3", credit = "-1", turn = 3, qualified = false}}
    local base = Ledger.load({schema = 1, you = "2", season = {name = "Sample"}, ledgers = {ordinary = rows, prized = rows, offspec = rows}})
    local a = {slot_key = "s", order = 1, ledger = "ordinary", contested = true, award_revision = 2, status = "give_to",
        winner = "Alder Stone", claimants = {{name = "Alder Stone", included = true, credit_after = "-2/3", turn_after = 4},
            {name = "Blair Oak", included = true, credit_after = "4/3", turn_after = 2}}}
    equal(Ledger.live(base, {a}).own.ordinary.rank, 2)
    a.status = "given"
    local old = {slot_key = "s", order = 1, award_revision = 1, status = "given"}
    local live = Ledger.live(base, {a, a, old})
    equal(live.own.ordinary.rank, 1)
    equal(live.own.ordinary.credit, "4/3")
    equal(live.ledgers.ordinary.rows[2].credit, "-2/3")
    equal(live.moves.s.before, 2)
    equal(live.moves.s.after, 1)
    equal(live.own.prized.rank, 2)
    equal(base.own.ordinary.rank, 2)
    a.ledger = "prized"
    a.claimants[1].credit_after = "-4/3"
    equal(Ledger.live(base, {a}).ledgers.prized.rows[3].name, "Casey Reed")
    a.claimants[1].name = nil
    equal(Ledger.live(base, {a}).own.prized.rank, 2)
end)

test("live standings count the same delivery once after a new download", function()
    local data = {schema = 1, season = {name = "Sample"}, you = "1", ledgers = {ordinary = {
        {name = "Blair Oak", member_id = "2", credit = "1/2", turn = 2},
        {name = "Alder Stone", member_id = "1", credit = "-1/2", turn = 3, wins = 1}}},
        generated_at = 9000, awards = {{id = 1, at = 990, item_name = "Ring", winner = "Alder Stone", n = 2}}}
    local a = {slot_key = "a", name = "Ring", seen_at = 1000, order = 1, ledger = "ordinary", contested = true, status = "given",
        winner = "Alder Stone", claimants = {{name = "Alder Stone", included = true, credit_after = "-1/2", turn_after = 3},
            {name = "Blair Oak", included = true, credit_after = "1/2", turn_after = 2}}}
    local live = Ledger.live(Ledger.load(data), {a})
    equal(live.own.ordinary.wins, 1)
    equal(live.moves.a, nil)
end)

test("tonight's loot shows in the history once, and the settled entry replaces it", function()
    local data = {schema = 1, season = {name = "Sample"}, you = "1", awards = {}, ledgers = {ordinary = {
        {name = "Alder Stone", member_id = "1", class = "WARRIOR", credit = "0", turn = 1}, {name = "Blair Oak", member_id = "2", credit = "0", turn = 2}}}}
    local a = {slot_key = "a", order = 1, ledger = "ordinary", contested = true, status = "given", seen_at = 1000, item_id = 5, name = "Ring", quality = 4,
        winner = "Alder Stone", claimants = {{name = "Alder Stone", claim = "main", included = true, credit_before = "0", credit_after = "-1/2", turn_after = 3},
            {name = "Blair Oak", claim = "main", included = true, credit_before = "0", credit_after = "1/2", turn_after = 2}}}
    local live = Ledger.live(Ledger.load(data), {a})
    equal(#live.awards, 1); equal(live.awards_total, 1); equal(live.live_at, 1000)
    equal(live.awards[1].winner_class, "WARRIOR"); equal(live.awards[1].change, "-1/2"); equal(live.awards[1].n, 2)
    assert(Ledger.is_mine(live, live.awards[1]))
    data.generated_at = 1300
    data.awards = {{id = 9, at = 1200, item_id = 5, item_name = "Ring", winner = "Alder Stone", winner_id = "1", kind = "need", n = 2}}
    local settled = Ledger.live(Ledger.load(data), {a})
    equal(#settled.awards, 1); equal(settled.awards[1].id, "9")
    local b = {}
    for k, v in pairs(a) do b[k] = v end
    b.slot_key, b.order, b.seen_at = "b", 2, 1400
    equal(#Ledger.live(Ledger.load(data), {a, b}).awards, 2, "a second copy is its own entry")
end)

test("the settled lists win over kept loot, and later loot still counts", function()
    local function claim(name, credit, turn) return {name = name, claim = "main", included = true, credit_after = credit, turn_after = turn} end
    local function given(slot, order, at, item, winner, claimants)
        return {slot_key = slot, order = order, status = "given", seen_at = at, item_id = item, name = "Item " .. item, winner = winner,
            ledger = "ordinary", contested = true, claimants = claimants}
    end
    -- The bot refused the first and the third award and booked the second one.
    local refused = given("1", 1, 1000, 1, "Alex", {claim("Alex", "-1/2", 4), claim("Blair", "1/2", 2)})
    local booked = given("2", 2, 1100, 2, "Blair", {claim("Blair", "0", 5), claim("Casey", "1/2", 3)})
    local last = given("3", 3, 1200, 3, "Casey", {claim("Casey", "0", 6), claim("Alex", "0", 4)})
    local base = Ledger.load({schema = 1, generated_at = 5000, season = {name = "Sample"},
        awards = {{id = 7, at = 1090, item_id = 2, item_name = "Item 2", winner = "Blair", n = 2}}, ledgers = {ordinary = {
        {name = "Casey", credit = "1/2", turn = 3}, {name = "Alex", credit = "0", turn = 1}, {name = "Blair", credit = "-1/2", turn = 4, wins = 1}}}})
    local live = Ledger.live(base, {refused, booked, last})
    equal(names(live.ledgers.ordinary.rows), "Casey,Alex,Blair")
    equal(live.ledgers.ordinary.rows[3].wins, 1); equal(live.ledgers.ordinary.rows[3].turn, 4)
    equal(#live.awards, 1); equal(live.live_at, nil)
    local after = given("4", 4, 6000, 4, "Casey", {claim("Casey", "0", 5), claim("Alex", "1/2", 1)})
    live = Ledger.live(base, {refused, booked, last, after})
    equal(names(live.ledgers.ordinary.rows), "Alex,Casey,Blair"); equal(#live.awards, 2)
end)

test("kept loot survives a relog, follows a corrected award and ends after 18 hours", function()
    local a = {slot_key = "a", order = 1, status = "given", winner = "Alder Stone", name = "Ring", claimants = {}}
    local kept = Ledger.keep(nil, {a}, 1000)
    equal(kept.a.seen_at, 1000)
    equal(#Ledger.merge(Ledger.keep(kept, {}, 2000), {}, 2000), 1)
    equal(#Ledger.merge(kept, {a}, 2000), 1)
    equal(next(Ledger.keep(kept, {}, 1001 + Ledger.LIVE_SECONDS)), nil)
    a.status = "give_to"
    equal(next(Ledger.keep(kept, {a}, 2000)), nil)
    equal(next(Ledger.keep({a = "bad", b = {slot_key = "b"}}, {}, 2000)), nil)
    equal(next(Ledger.keep({a = {slot_key = "a", order = 1, seen_at = 1000, name = "Ring", winner = "Alex", claimants = {5}}}, {}, 2000)), nil)
    equal(next(Ledger.keep(kept, {}, -90000)), nil, "a clock that went back")
    a.status, a.seen_at = "confirmed", nil
    equal(Ledger.keep(kept, {a}, 2000).a.seen_at, 1000, "an officer reload keeps the delivery until the lists have it")
    equal(next(Ledger.keep(nil, {{slot_key = "a", order = 1, status = "confirmed", winner = "Alex"}}, 2000)), nil)
end)

test("a tie after a live win follows the turn order of the download", function()
    -- The download has places (1 to 4), and the award has turn numbers with holes.
    local base = Ledger.load({schema = 1, season = {name = "Sample"}, ledgers = {ordinary = {
        {name = "Alex", credit = "1", turn = 1}, {name = "Casey", credit = "1/2", turn = 3}, {name = "Blair", credit = "0", turn = 2}, {name = "Drew", credit = "0", turn = 4}}}})
    local live = Ledger.live(base, {{slot_key = "1", order = 1, status = "given", winner = "Alex", ledger = "ordinary", contested = true, claimants = {
        {name = "Alex", included = true, credit_after = "1/2", turn_after = 90}, {name = "Blair", included = true, credit_after = "1/2", turn_after = 41}}}})
    equal(names(live.ledgers.ordinary.rows), "Blair,Casey,Alex,Drew")
    for index, turn in ipairs({1, 2, 4, 3}) do equal(live.ledgers.ordinary.rows[index].turn, turn) end
end)

test("a missing or empty file gives the missing state", function()
    equal(Ledger.load(nil).state, "missing")
    equal(Ledger.load({}).state, "missing")
    equal(Ledger.load("text").state, "missing")
    equal(Ledger.load({schema = "1"}).state, "missing")
    equal(Ledger.load({schema = 0}).state, "missing")
    equal(#Ledger.load(nil).awards, 0)
end)

test("a newer schema gives the too_new state and no data", function()
    local m = Ledger.load({schema = 2, season = {name = "Season 9"}, ledgers = {}})
    equal(m.state, "too_new")
    equal(m.season, nil)
end)

test("no season gives the no_season state and keeps the age", function()
    local m = model(function(d) d.season = nil end)
    equal(m.state, "no_season")
    equal(m.generated_at, 1795651200 - 720)
    equal(m.own_name, nil)
end)

test("a good file reads every field of a row", function()
    local m = model()
    equal(m.state, "ready")
    equal(m.season.name, "Season 1")
    equal(m.prized_items, 3)
    equal(m.you, "m4")
    local row = m.ledgers.ordinary.rows[1]
    equal(row.member_id, "m1")
    equal(row.name, "Brackenfoot")
    equal(row.class, "WARRIOR")
    equal(row.display_name, "Brackenfoot#1")
    equal(row.credit, "+4/3")
    equal(row.turn, 3)
    equal(row.wins, 0)
    equal(row.qualified, true)
    equal(row.new, false)
    equal(m.ledgers.ordinary.total, 10)
end)

test("the own row is the row of the member id, and it needs no character name", function()
    local m = model()
    equal(m.own.ordinary.name, "Thistlewick")
    equal(m.own.prized.name, "Thistlewick")
    equal(m.own.offspec.name, "Thistlewick")
    equal(m.own_name, "Thistlewick")
    local row, rank, total = Ledger.own(m, "ordinary")
    equal(row.name, "Thistlewick")
    equal(rank, 4)
    equal(total, 10)
end)

test("with no you, or an unknown id, there is no own row", function()
    for _, you in ipairs({false, "m404"}) do
        local m = model(function(d) d.you = you or nil end)
        equal(m.own.ordinary, nil)
        equal(m.own_name, nil)
        equal(Ledger.strip(m), nil)
        equal(Ledger.position_line(m, "ordinary"), nil)
    end
end)

test("a member who is on one list only has an own row there only", function()
    local m = model(function(d) d.you = "m1" end)
    equal(m.own.ordinary.name, "Brackenfoot")
    equal(m.own.prized, nil)
    equal(#Ledger.strip(m), 1)
    equal(Ledger.strip(m)[1].label, "ORDINARY"); equal(Ledger.strip(m)[1].place, "#1")
end)

test("a tie is two rows next to each other with equal exact credit text", function()
    local rows = model().ledgers.ordinary.rows
    equal(rows[4].tie, true, "+1/2 ties")
    equal(rows[5].tie, true, "+1/2 ties")
    equal(rows[1].tie, nil)
    equal(rows[2].tie, nil)
    local close = model(function(d)
        -- The same rounded value, but not the same exact credit.
        d.ledgers.ordinary[4].credit, d.ledgers.ordinary[5].credit = "+1/2", "+501/1000"
        d.ledgers.ordinary[5].credit_dec = 0.5
    end).ledgers.ordinary.rows
    equal(close[4].tie, nil, "equal rounded value is no tie")
    equal(close[5].tie, nil)
    local three = model(function(d)
        for i = 3, 5 do d.ledgers.ordinary[i].credit = "+1/2" end
    end).ledgers.ordinary.rows
    equal(three[3].tie and three[4].tie and three[5].tie, true, "a group of three")
end)

test("the prized list puts qualified members first and keeps the order of each group", function()
    local ledger = model().ledgers.prized
    equal(names(ledger.rows), "Solwyn,Thistlewick,Marrowgate,Emberlash,Nimblecask")
    equal(ledger.sections.qualified, 3)
    equal(ledger.sections.recruits, 2)
    for i, row in ipairs(ledger.rows) do equal(row.rank, i, "the number counts through both groups") end
    equal(#ledger.items, 7, "two section rows")
    equal(ledger.items[1].section, true)
    equal(ledger.items[1].label, "QUALIFIED")
    equal(ledger.items[1].count, 3)
    equal(ledger.items[5].label, "RECRUITS")
    equal(ledger.items[5].count, 2)
    local own, rank, total = Ledger.own(model(), "prized")
    equal(own.name, "Thistlewick")
    equal(rank, 2)
    equal(total, 5)
end)

test("a tie never crosses the border of the two prized groups", function()
    local ledger = model().ledgers.prized
    -- Thistlewick (qualified) and Emberlash (recruit) both have +1/4.
    equal(ledger.rows[2].tie, nil)
    equal(ledger.rows[4].tie, nil)
end)

test("the prized list has no section row with one group only", function()
    local all_q = model(function(d) for _, r in ipairs(d.ledgers.prized) do r.qualified = true end end).ledgers.prized
    equal(all_q.sections, nil)
    equal(#all_q.items, 5)
    local none_q = model(function(d) for _, r in ipairs(d.ledgers.prized) do r.qualified = false end end).ledgers.prized
    equal(none_q.sections, nil)
    equal(#none_q.items, 5)
end)

test("the ordinary and offspec lists have no sections and keep the order of the file", function()
    local m = model()
    equal(m.ledgers.ordinary.sections, nil)
    equal(#m.ledgers.ordinary.items, 10)
    equal(names(m.ledgers.offspec.rows), "Dunmere,Thistlewick,Tavrin")
end)

test("new members and recruits are marked", function()
    local row = model().ledgers.ordinary.rows[10]
    equal(row.name, "Nimblecask")
    equal(row.new, true)
    equal(row.qualified, false)
    local tip = Ledger.row_tip(model(), "ordinary", row)
    local text = {}
    for _, line in ipairs(tip) do text[#text + 1] = line.text end
    text = table.concat(text, "\n")
    assert(text:find("New member: no loot record yet", 1, true), text)
    assert(text:find("Recruits earn prized priority after six credited raids.", 1, true), text)
    local cell = {}
    for _, line in ipairs(Ledger.cell_tip(model(function(d) d.you = "m10" end), "ordinary")) do cell[#cell + 1] = line.text end
    assert(table.concat(cell, "\n"):find("New member", 1, true))
end)

test("a missing qualified or new field does not mark a member", function()
    local m = model(function(d) d.ledgers.ordinary[1].qualified, d.ledgers.ordinary[1].new = nil, nil end)
    equal(m.ledgers.ordinary.rows[1].qualified, true)
    equal(m.ledgers.ordinary.rows[1].new, false)
end)

test("credit shows with a sign and two decimals", function()
    equal(Ledger.dec_text(0.3333), "+0.33")
    equal(Ledger.dec_text(0), "0.00")
    equal(Ledger.dec_text(-0.001), "0.00")
    equal(Ledger.dec_text(-0.75), "-0.75")
    equal(Ledger.dec_text(1.3333), "+1.33")
    equal(Ledger.dec_text(nil), "0.00")
end)

test("a number comes from a number or from the exact text of a credit", function()
    equal(Ledger.to_number("+1/3") > 0.333 and Ledger.to_number("+1/3") < 0.334, true)
    equal(Ledger.to_number("-3/4"), -0.75)
    equal(Ledger.to_number("0"), 0)
    equal(Ledger.to_number("+2"), 2)
    equal(Ledger.to_number("1/0"), nil)
    equal(Ledger.to_number("0x10"), nil)
    equal(Ledger.to_number({}), nil)
    equal(Ledger.to_number(0 / 0), nil)
end)

test("freshness: minutes, hours, and an old list", function()
    local at = 1795651200
    local text, stale = Ledger.age(at + 720, at)
    equal(text, "Updated 12 min ago")
    equal(stale, false)
    equal(Ledger.age(at + 5, at), "Updated 1 min ago")
    equal(Ledger.age(at + 3600, at), "Updated 1 h ago")
    equal(Ledger.age(at + 5 * 3600 + 100, at), "Updated 5 h ago")
    text, stale = Ledger.age(at + 36 * 3600, at)
    equal(text, "Updated 36 h ago")
    equal(stale, false, "36 hours is not old")
    text, stale = Ledger.age(at + 3 * 86400, at)
    equal(text, "Updated 3 d ago. Open the Tiger app, then type /reload.")
    equal(stale, true)
    equal(Ledger.age(at - 500, at), "Updated 1 min ago", "a clock that is behind is not an error")
    equal(Ledger.age(at, nil), "")
end)

test("the rules name the prized rules only on the prized list", function()
    local m = model()
    local base = "Credit: Highest credit wins.|Ties: Lower Queue # wins (1 is first).|Wins: Contested wins move you to the back."
    local prized = "|Prized: Raiders with 6+ raids go before recruits."
    local empty_prized = "|Legendaries: No prized items yet. Legendaries always count."
    local function rules(model_, name)
        local parts = {}
        for i, rule in ipairs(Ledger.rules(model_, name)) do
            equal(type(rule), "table", "rule " .. i .. " is a structured entry")
            assert(type(rule.label) == "string" and rule.label ~= "", "rule " .. i .. " has a label")
            assert(type(rule.text) == "string" and rule.text ~= "", "rule " .. i .. " has text")
            parts[i] = rule.label .. ": " .. rule.text
        end
        return table.concat(parts, "|")
    end
    equal(rules(m, "ordinary"), base)
    equal(rules(m, "offspec"), base)
    equal(rules(m, "prized"), base .. prized)
    local empty = model(function(d) d.prized_items = 0 end)
    equal(rules(empty, "prized"), base .. prized .. empty_prized)
    equal(rules(empty, "ordinary"), base)
end)

test("the own position line and the strip", function()
    local m = model()
    local ordinary, prized = Ledger.position_line(m, "ordinary"), Ledger.position_line(m, "prized")
    equal(ordinary.place, "#4 of 10"); equal(ordinary.list, "Ordinary"); equal(ordinary.credit, "+0.50")
    equal(prized.place, "#2 of 5"); equal(prized.list, "Prized"); equal(prized.credit, "+0.25")
    local strip = Ledger.strip(m)
    equal(#strip, 3)
    local want = {{"ordinary", "ORDINARY", "#4", 10, "+0.50"}, {"prized", "PRIZED", "#2", 5, "+0.25"}, {"offspec", "OFFSPEC", "#2", 3, nil}}
    for i, w in ipairs(want) do
        equal(strip[i].name, w[1]); equal(strip[i].label, w[2]); equal(strip[i].place, w[3]); equal(strip[i].total, w[4])
        if w[5] then equal(strip[i].credit, w[5]) end
    end
end)

test("the tooltip of an own cell, with and without an own row", function()
    local lines = Ledger.cell_tip(model(), "ordinary")
    equal(lines[1].text, "Ordinary main spec list")
    equal(lines[2].text, "Contested main-spec items that are not prized.")
    equal(lines[3].text, "Exact credit +1/2. 0 contested wins.")
    local none = Ledger.cell_tip(model(function(d) d.you = nil end), "prized")
    equal(none[1].text, "Prized main spec list")
    equal(none[2].text, "Contested main-spec items on the prized list.")
    equal(none[3].text, "This character is not on this season's roster. Use your main or an approved alt.")
    equal(Ledger.cell_tip(model(), "offspec")[1].text, "Offspec list")
    equal(Ledger.cell_tip(model(), "offspec")[2].text, "All contested offspec awards.")
end)

test("the tooltip of a row", function()
    local m = model()
    local lines = Ledger.row_tip(m, "ordinary", m.ledgers.ordinary.rows[5])
    equal(lines[1].text, "Marrowgate")
    equal(lines[1].tone, "class")
    equal(lines[2].text, "Marrowgate#1")
    equal(lines[3].text, "Credit +1/2")
    equal(lines[4].text, "Queue 8 of 10")
    equal(lines[5].text, "1 contested win")
    equal(lines[6].text, "Qualified for prized priority")
    equal(lines[#lines].text, "Click to see loot history")
    equal(lines[#lines].tone, "accent")
end)

local function award_ids(list)
    local out = {}
    for i, a in ipairs(list) do out[i] = a.id end
    return table.concat(out, ",")
end

test("history reads every award field and keeps the order of the file", function()
    local m = model()
    equal(#m.awards, 6)
    equal(award_ids(m.awards), "a6,a5,a4,a3,a2,a1")
    local award = m.awards[1]
    equal(award.item_id, 16964)
    equal(award.item_name, "Gauntlets of Wrath")
    equal(award.quality, 4)
    equal(award.boss, "Broodlord Lashlayer")
    equal(award.raid, "Blackwing Lair")
    equal(award.winner, "Solwyn")
    equal(award.kind, "prized")
    equal(award.ledger, "prized")
    equal(award.n, 3)
    equal(award.change, "-3/4")
    equal(award.change_dec, -0.75)
    equal(#award.claimants, 4)
    equal(award.claimants[4].in_group, false)
    equal(m.awards_total, 6)
end)

test("the filters combine: me, text, ledger", function()
    local m = model()
    equal(award_ids(Ledger.filter(m, {})), "a6,a5,a4,a3,a2,a1")
    equal(award_ids(Ledger.filter(m, {me = true})), "a3")
    equal(award_ids(Ledger.filter(m, {query = "GAUNTLETS"})), "a6", "text in the item, without case")
    equal(award_ids(Ledger.filter(m, {query = "  tavrin  "})), "a4", "text in the winner, trimmed")
    equal(award_ids(Ledger.filter(m, {ledger = "ordinary"})), "a5,a3")
    equal(award_ids(Ledger.filter(m, {ledger = "all"})), "a6,a5,a4,a3,a2,a1")
    equal(award_ids(Ledger.filter(m, {ledger = "offspec"})), "a4")
    equal(award_ids(Ledger.filter(m, {me = true, ledger = "ordinary", query = "drake"})), "a3", "all three")
    equal(award_ids(Ledger.filter(m, {me = true, ledger = "prized"})), "", "no own prized win")
    equal(award_ids(Ledger.filter(m, {query = "quick", ledger = "prized"})), "")
end)

test("an assigned or free award shows only with all ledgers", function()
    local m = model()
    for _, ledger in ipairs(Ledger.NAMES) do
        local ids = award_ids(Ledger.filter(m, {ledger = ledger}))
        assert(not ids:find("a2") and not ids:find("a1"), ledger .. ": " .. ids)
    end
    assert(award_ids(Ledger.filter(m, {query = "dunmere"})):find("a1"))
end)

test("me is the winner id, or the main name when the award has no winner id", function()
    local m = model(function(d)
        for _, a in ipairs(d.awards) do a.winner_id = nil end
    end)
    equal(award_ids(Ledger.filter(m, {me = true})), "a3")
    local nobody = model(function(d) d.you = nil end)
    equal(award_ids(Ledger.filter(nobody, {me = true})), "")
end)

test("the count line", function()
    local m = model()
    equal(Ledger.count_text(m, 6, false), "6 awards")
    equal(Ledger.count_text(m, 2, true), "2 of 6 awards")
    equal(Ledger.filtering({}), false)
    equal(Ledger.filtering({ledger = "all"}), false)
    equal(Ledger.filtering({me = true}), true)
    equal(Ledger.filtering({query = "a"}), true)
    equal(Ledger.filtering({ledger = "prized"}), true)
    equal(Ledger.count_text(model(function(d) d.awards = {} end), 0, false), "0 awards")
end)

test("kind labels and the meaning of each kind", function()
    local m = model()
    equal(Ledger.kind(m.awards[1]).label, "Prized")
    equal(Ledger.kind(m.awards[1]).tone, "warn")
    equal(Ledger.kind(m.awards[1]).meaning, "Main spec win on the Prized list")
    equal(Ledger.kind(m.awards[2]).label, "Need")
    equal(Ledger.kind(m.awards[2]).meaning, "Main spec win on the Ordinary list")
    equal(Ledger.kind(m.awards[3]).label, "Offspec")
    equal(Ledger.kind(m.awards[3]).meaning, "Win on the Offspec list")
    equal(Ledger.kind(m.awards[5]).label, "Assigned")
    equal(Ledger.kind(m.awards[6]).label, "Free roll")
    equal(Ledger.kind(m.awards[6]).meaning, "No list. No credit or Queue change.")
    equal(Ledger.kind({kind = "odd"}).label, "odd")
end)

test("the drawer of a contested award: the winner first, then the file order", function()
    local d = Ledger.drawer(model().awards[4])
    equal(d.summary, nil, "a contested award shows facts, not a sentence")
    equal(d.facts.list.text, "Ordinary main spec"); equal(d.facts.list.tone, "ok")
    equal(d.facts.group, "Main spec"); equal(d.facts.claims, "3")
    equal(d.facts.tip[1].text, "Ordinary main spec list")
    equal(#d.rows, 3)
    equal(d.rows[1].name, "Thistlewick", "the winner is the first row")
    equal(d.rows[1].winner, true)
    equal(d.rows[1].result.text, "Won: highest credit")
    equal(d.rows[1].result.tone, "title")
    equal(d.rows[1].claim, "Need")
    equal(d.rows[1].claim_tone, "ok")
    equal(d.rows[1].credit, "credit +0.50")
    equal(d.rows[1].turn, "Queue 4")
    equal(d.rows[2].name, "Quillfen")
    equal(d.rows[3].name, "Marrowgate")
    equal(d.rows[2].result.text, "+0.33", "the gain is 1/n")
    equal(d.rows[2].result.tone, "body")
end)

test("the drawer shows a claimant outside the group with the reason", function()
    local d = Ledger.drawer(model().awards[1])
    equal(d.facts.list.text, "Prized main spec"); equal(d.facts.list.tone, "warn")
    equal(d.facts.group, "Qualified main spec"); equal(d.facts.claims, "3")
    equal(d.facts.tip[1].text, "Prized main spec list")
    equal(d.facts.tip[2].text, "Contested main-spec items on the prized list.")
    equal(#d.rows, 4)
    equal(d.rows[4].name, "Emberlash")
    equal(d.rows[4].result.text, "Recruit: a qualified member claimed.")
    equal(d.rows[4].result.tone, "muted")
    local offspec = Ledger.drawer(model().awards[3])
    equal(offspec.facts.list.text, "Offspec"); equal(offspec.facts.list.tone, "info")
    equal(offspec.facts.group, "Offspec"); equal(offspec.facts.claims, "2")
    equal(offspec.rows[1].claim, "Offspec")
    equal(offspec.rows[1].claim_tone, "info")
    equal(offspec.rows[3].claim, "Pass")
    equal(offspec.rows[3].claim_tone, "muted")
end)

test("the drawer of one claimant, an assigned award and a free roll", function()
    local one = Ledger.drawer(model().awards[2])
    equal(one.summary, "One claimant. No credit or Queue change.")
    equal(#one.rows, 1)
    equal(one.rows[1].result.text, "Won: only eligible claim")
    local assigned = Ledger.drawer(model().awards[5])
    equal(assigned.summary, "Assigned by the officers before the raid. No claims, no credit change.")
    equal(#assigned.rows, 0)
    local free = Ledger.drawer(model().awards[6])
    equal(free.summary, "Free roll. No credit or Queue change.")
    equal(#free.rows, 0)
    local lone = Ledger.drawer(model(function(d) d.awards[2].claimants = {} end).awards[2])
    equal(#lone.rows, 1, "the winner row is made from the award when the claimants are missing")
    equal(lone.rows[1].name, "Emberlash")
end)

test("display_reason maps stored protocol turn and batch reasons to Queue wording without changing unknown text", function()
    equal(Ledger.display_reason("Wins: equal credit, earlier turn."), "Wins: equal credit, lower Queue #.")
    equal(Ledger.display_reason("equal credit, earlier turn"), "equal credit, lower Queue #")
    equal(Ledger.display_reason("Equal credit, later turn."), "Equal credit, higher Queue #.")
    equal(Ledger.display_reason("equal credit, later turn"), "equal credit, higher Queue #")
    equal(Ledger.display_reason("Main spec, next turn."), "Main spec, lower Queue #.")
    equal(Ledger.display_reason("Prized, next turn."), "Prized, lower Queue #.")
    equal(Ledger.display_reason("Offspec, next turn."), "Offspec, lower Queue #.")
    equal(Ledger.display_reason("Wins: the only claim in its group, so the item is free. No credit or turn changes."),
        "Wins: the only claim in its group, so the item is free. No credit or Queue change.")
    equal(Ledger.display_reason("already won copy in batch"), "Already won a copy from this drop.")
    equal(Ledger.display_reason("Wins: highest credit."), "Wins: highest credit.")
    equal(Ledger.display_reason("Main-spec claims exist."), "Main-spec claims exist.")
    equal(Ledger.display_reason(nil), nil)
    equal(Ledger.display_reason(""), "")
    local tie_drawer = Ledger.drawer(model(function(m)
        m.awards[4].reason = "Wins: equal credit, earlier turn."
        m.awards[4].claimants[2].reason = "Wins: equal credit, earlier turn."
        m.awards[4].claimants[#m.awards[4].claimants + 1] = {
            member_id = "m8", name = "DupWinner", class = "warrior", claim = "main", in_group = false,
            credit_before = "+1/2", turn_before = 2, reason = "already won copy in batch",
        }
    end).awards[4])
    equal(tie_drawer.rows[1].result.text, "Won: equal credit, lower Queue #.")
    equal(tie_drawer.rows[4].result.text, "Already won a copy from this drop.")
end)

test("the winner reason is not said twice, even when the file words it as the rule does", function()
    local d = Ledger.drawer(model(function(m)
        m.awards[4].reason = "Wins: highest credit."
        for _, c in ipairs(m.awards[4].claimants) do if c.member_id == m.awards[4].winner_id then c.reason = "Wins: highest credit." end end
    end).awards[4])
    equal(d.rows[1].result.text, "Won: highest credit.")
    local none = Ledger.drawer(model(function(m) for _, c in ipairs(m.awards[4].claimants) do c.reason = nil end end).awards[4])
    equal(none.rows[1].result.text, "Won")
end)

test("one claimant in the group still lists the claims below it with the reason", function()
    local d = Ledger.drawer(model(function(m)
        local award = m.awards[2]
        award.claimants[#award.claimants + 1] = {member_id = "m3", name = "Emberlash2", class = "mage", claim = "offspec", in_group = false,
            credit_before = "+1/4", turn_before = 7, reason = "Main-spec claims exist."}
        award.claimants[#award.claimants + 1] = {member_id = "m5", name = "Marrowgate", class = "rogue", claim = "pass", in_group = false, reason = "Passed."}
    end).awards[2])
    equal(d.summary, "One eligible claim in this group. No credit or Queue change.")
    equal(#d.rows, 3)
    equal(d.rows[1].result.text, "Won: only eligible claim")
    equal(d.rows[2].name, "Emberlash2"); equal(d.rows[2].result.text, "Main-spec claims exist."); equal(d.rows[2].result.tone, "muted")
    equal(d.rows[3].result.text, "Passed.")
end)

test("a note says where an old list or a list from before tonight's awards comes from", function()
    local at = 1795651200
    equal(Ledger.snapshot_note(at, at - 720, false), "12m ago")
    equal(Ledger.snapshot_note(at, at - 720, true), "pre-raid")
    equal(Ledger.snapshot_note(at, at - 3 * 86400, false), "3d old")
    equal(Ledger.snapshot_note(at, at - 3 * 86400, true), "3d old", "old beats tonight")
    equal(Ledger.snapshot_note(at, nil, false), "saved")
end)

test("the demo history follows the rule: winner, group size and charge of each award", function()
    local Rule = assert(dofile("addon/TigerQuartermaster/Rule.lua"))
    local Demo = assert(dofile("addon/TigerQuartermaster/Demo.lua"))
    local checked = 0
    local demo = Demo.ledger(1795651200)
    local wins = {}
    for _, award in ipairs(demo.awards) do
        local group = {}
        for _, c in ipairs(award.claimants) do
            if c.in_group then group[#group + 1] = {memberId = c.member_id, credit = assert(Rule.parse_credit(c.credit_before)), turn = c.turn_before} end
        end
        if #group > 0 then
            local ranked = assert(Rule.rank_group(group))
            equal(award.winner_id, ranked.winner.memberId, award.id .. " winner")
            equal(award.n, #group, award.id .. " claims")
            if #group > 1 then
                local key = award.ledger .. award.winner_id
                wins[key] = (wins[key] or 0) + 1
                equal(award.change, Rule.credit_text(ranked.changes[ranked.winner.memberId]), award.id .. " charge")
            else
                equal(award.change, nil, award.id .. " one claimant pays nothing")
            end
            checked = checked + 1
        end
    end
    equal(checked, 9)
    for name, rows in pairs(demo.ledgers) do
        for _, row in ipairs(rows) do
            equal(row.wins, wins[name .. row.member_id] or 0, name .. " wins for " .. row.name)
        end
    end
end)

test("a text from the file cannot start an escape code", function()
    local m = model(function(d)
        d.ledgers.ordinary[1].name = "Bad|cffff0000Name|r"
        d.ledgers.ordinary[2].name = "Pair||Kept"
        d.ledgers.ordinary[3].name = "Ctl\1\2Name"
        d.awards[1].item_name = "Gloves|Hitem:1|h[x]|h"
    end)
    equal(m.ledgers.ordinary.rows[1].name, "Bad||cffff0000Name||r")
    equal(m.ledgers.ordinary.rows[2].name, "Pair||Kept")
    equal(m.ledgers.ordinary.rows[3].name, "CtlName")
    equal(m.awards[1].item_name, "Gloves||Hitem:1||h[x]||h")
end)

test("a long text is cut and a bad row or award is skipped", function()
    local m = model(function(d)
        d.ledgers.ordinary[1].name = string.rep("a", 100)
        d.ledgers.ordinary[2].name = nil
        d.ledgers.ordinary[3] = "text"
        d.awards[1] = {item_name = "No winner"}
        d.awards[2].claimants[1] = 5
    end)
    equal(#m.ledgers.ordinary.rows[1].name, 48)
    equal(m.ledgers.ordinary.total, 8)
    equal(#m.awards, 5)
    equal(#m.awards[1].claimants, 0)
    local utf = model(function(d) d.ledgers.ordinary[1].name = string.rep("\195\169", 60) end)
    equal(#utf.ledgers.ordinary.rows[1].name, 96, "the limit counts characters (48), and the cut is not inside one")
end)

test("a file with no ledgers or no awards still loads", function()
    local m = Ledger.load({schema = 1, generated_at = 5, season = {name = "S"}})
    equal(m.state, "ready")
    for _, name in ipairs(Ledger.NAMES) do
        equal(m.ledgers[name].total, 0)
        equal(#m.ledgers[name].items, 0)
    end
    equal(#m.awards, 0)
    equal(m.awards_total, 0)
    equal(m.own_name, nil)
end)

test("the file holds fewer awards than the season", function()
    local m = model(function(d) d.awards_total = 812 end)
    equal(#m.awards, 6)
    equal(m.awards_total, 812)
    equal(model(function(d) d.awards_total = 2 end).awards_total, 6, "never less than the awards in the file")
end)

test("limits on the size of a file", function()
    local rows, awards = {}, {}
    for i = 1, Ledger.MAX_ROWS + 20 do rows[i] = {member_id = "x" .. i, name = "N" .. i, credit = "0", credit_dec = 0, turn = i} end
    for i = 1, Ledger.MAX_AWARDS + 20 do awards[i] = {id = tostring(i), item_name = "I", winner = "W", kind = "free"} end
    local m = Ledger.load({schema = 1, season = {name = "S"}, ledgers = {ordinary = rows}, awards = awards})
    equal(m.ledgers.ordinary.total, Ledger.MAX_ROWS)
    equal(#m.awards, Ledger.MAX_AWARDS)
end)

test("quality, long names, exact credit and the winner class keep the file's facts", function()
    local m = Ledger.load({schema = 1, season = {name = string.rep("\226\130\172", 17)}, ledgers = {ordinary = {
        {member_id = "a", name = "A", credit = "-1234567890123/9876543210987", credit_dec = -0.12, turn = 1},
        {member_id = "b", name = "B", credit = "-1234567890123/9876543210987", credit_dec = -0.12, turn = 2},
    }}, awards = {
        {id = "1", item_name = "I", winner = "W", winner_class = "MAGE", quality = 6, kind = "need", n = 2,
            claimants = {{name = "W", class = "ROGUE", in_group = true}, {name = "X", in_group = true}}},
        {id = "2", item_name = "J", winner = "W", quality = 7, kind = "free"},
        {id = "3", item_name = "K", winner = "W", quality = 8, kind = "free"},
    }})
    equal(m.season.name, string.rep("\226\130\172", 17), "17 three-byte characters")
    equal(m.awards[1].quality, 6)
    equal(m.awards[2].quality, 7)
    equal(m.awards[3].quality, 4, "an unknown quality falls back")
    equal(m.ledgers.ordinary.rows[1].credit, "-1234567890123/9876543210987", "the exact text stays")
    assert(m.ledgers.ordinary.rows[1].tie and m.ledgers.ordinary.rows[2].tie, "equal long texts tie")
    equal(Ledger.credit_text(m.ledgers.ordinary.rows[1].credit, -0.12), "-0.12", "a long text shows two decimals")
    equal(Ledger.credit_text("+1/3", 1 / 3), "+1/3")
    equal(Ledger.drawer(m.awards[1]).rows[1].class, "MAGE", "the winner class of the award")
    assert(Ledger.dec_text(1e308):match("^%+%d+%.00$"), "a huge value stays safe")
end)

print("PASS ledger.test.lua")
