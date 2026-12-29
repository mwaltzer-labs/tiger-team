package combatlog

import (
	"bytes"
	"cmp"
	"math/bits"
	"slices"
)

// acc collects the events of one pull. Every collection has a limit, so a log of any size
// uses the same memory.
type acc struct {
	boss       string
	id         int
	difficulty int
	size       int
	inferred   bool
	start      int64 // ms since the epoch
	last       int64 // last activity in ms since the epoch

	resists       []Cause
	breaks        []Cause
	players       map[string]*player
	order         []*player
	abilities     map[abilityKey]*ability
	deaths        []Death
	interrupt     actionAcc
	dispel        actionAcc
	cooldowns     []Cooldown
	sustain       []SustainUse
	tankSpikes    []TankSpike
	parries       []ParryEvent
	enemyCasts    map[string]*enemySpell
	interruptSet  map[string]bool
	debuffApplied map[debuffKey]int64
	lastParryBy   map[string]int // enemyGUID -> index in parries
	// feign holds the time of the last Feign Death of a player. The game logs a death for it.
	feign map[string]int64
	// enemies holds the damage that players did to each enemy. Only a pull without ENCOUNTER_START needs it.
	enemies map[string]int64

	raidDamage  int64
	raidHealing int64
}

type abilityKey struct{ source, spell string }

type debuffKey struct{ dstGUID, spell string }

type ability struct {
	total, max int64
	hits       int
	targets    uint64 // one bit for each player
}

type ringEvent struct {
	t      int64
	heal   bool
	spell  string
	source string
	amount int64
	over   int64
}

type player struct {
	name  string
	index int
	taken int64
	hits  []Hit // at most hitsPerPlayer, biggest first

	dealt    int64
	healed   int64
	overheal int64

	periodic   map[abilityKey]int64
	extraTicks int
	deathTrail []Hit
	manaAt     int64
	manaPct    int
	ring       [ringLength]ringEvent
	count      int // the number of events in the ring
	next       int // the slot for the next event
}

type delayStats struct {
	delaySum, delayCnt, delayMax int64
}

func (d *delayStats) addDelay(ms int64) {
	if ms > 0 {
		d.delaySum += ms
		d.delayCnt++
		d.delayMax = max(d.delayMax, ms)
	}
}

type actionCount struct {
	name string
	n    int
	delayStats
}

type actionAcc struct {
	count  int
	by     map[string]*actionCount
	events []Action
	delayStats
}

func newAcc(start int64) *acc {
	return &acc{
		start:     start,
		last:      start,
		players:   map[string]*player{},
		abilities: map[abilityKey]*ability{},
	}
}

func (a *acc) player(guid, name string) *player {
	if p, ok := a.players[guid]; ok {
		return p
	}

	if len(a.order) >= maxPlayers {
		return nil
	}

	p := &player{name: name, index: len(a.order)}
	a.players[guid] = p
	a.order = append(a.order, p)

	return p
}

func (a *acc) rel(t int64) int64 {
	if t < a.start {
		return 0
	}

	return t - a.start
}

// effective is the part of an amount that the target really lost or got.
func effective(amount, over int64) int64 {
	if over > 0 && over < amount {
		return amount - over
	}

	if over >= amount {
		return 0
	}

	return amount
}

func (p *player) push(e ringEvent) {
	p.ring[p.next] = e
	p.next = (p.next + 1) % ringLength

	if p.count < ringLength {
		p.count++
	}
}

// recent returns the events of the ring, the oldest first.
func (p *player) recent() []ringEvent {
	out := make([]ringEvent, 0, p.count)
	first := (p.next - p.count + ringLength) % ringLength

	for i := 0; i < p.count; i++ {
		out = append(out, p.ring[(first+i)%ringLength])
	}

	return out
}

func (p *player) addHit(h Hit) {
	n := len(p.hits)
	if n == hitsPerPlayer && h.Amount <= p.hits[n-1].Amount {
		return
	}

	if n < hitsPerPlayer {
		p.hits = append(p.hits, h)
		n++
	} else {
		p.hits[n-1] = h
	}

	// Insertion step: keep descending by Amount, preserving earlier hits on ties.
	for i := n - 1; i > 0 && p.hits[i].Amount > p.hits[i-1].Amount; i-- {
		p.hits[i], p.hits[i-1] = p.hits[i-1], p.hits[i]
	}
}

// damageTaken records damage on a player.
func (a *acc) damageTaken(guid, name, source, spell string, amount, over, t int64) *player {
	p := a.player(guid, name)

	if p == nil {
		return nil
	}

	lost := effective(amount, over)
	p.taken += lost
	p.addHit(Hit{T: a.rel(t), Spell: spell, Source: source, Amount: amount})
	p.push(ringEvent{t: t, spell: spell, source: source, amount: amount, over: over})

	key := abilityKey{source: source, spell: spell}
	ab := a.abilities[key]

	if ab == nil {
		if len(a.abilities) >= maxAbilities {
			return p
		}

		ab = &ability{}
		a.abilities[key] = ab
	}

	ab.total += lost
	ab.hits++
	ab.targets |= 1 << uint(p.index)

	if amount > ab.max {
		ab.max = amount
	}
	return p
}

func (a *acc) damageDone(guid, name string, amount, over int64) *player {
	p := a.player(guid, name)

	if p == nil {
		return nil
	}

	lost := effective(amount, over)
	p.dealt += lost
	a.raidDamage += lost
	return p
}

// heal records a heal that a player gave. target is nil when the target is not a player.
func (a *acc) heal(healer, target *player, spell, source string, amount, over, t int64) {
	if healer != nil {
		got := effective(amount, over)
		healer.healed += got
		healer.overheal += amount - got
		a.raidHealing += got
	}

	if target != nil {
		target.push(ringEvent{t: t, heal: true, spell: spell, source: source, amount: amount, over: over})
	}
}

func (a *acc) tickPlayer(p *player, source, spell string, t int64) {
	if p == nil {
		return
	}
	if p.periodic == nil {
		p.periodic = map[abilityKey]int64{}
	}
	key := abilityKey{source, spell}
	last, ok := p.periodic[key]
	if ok && t > last && t-last <= 5000 {
		p.extraTicks++
	}
	if ok || len(p.periodic) < maxAbilities {
		p.periodic[key] = t
	}
}

// The last nine advanced fields are power type, current, maximum, cost and five position and level fields.
func (a *acc) mana(block [][]byte, t int64, hintGUID []byte, hintPlayer *player) {
	if len(block) < 16 || len(block) > 19 {
		return
	}
	power := block[len(block)-9:]
	if len(power[0]) != 1 || power[0][0] != '0' {
		return
	}
	var p *player
	if hintPlayer != nil && bytes.Equal(block[0], hintGUID) {
		p = hintPlayer
	} else if isPlayer(block[0]) {
		p = a.players[string(block[0])]
	}
	if p == nil {
		return
	}
	current, ok := parseIntBytes(power[1])
	maximum, valid := parseIntBytes(power[2])
	if ok && valid && maximum > 0 && maximum <= 1<<53 && current >= 0 && current <= maximum {
		p.manaAt, p.manaPct = t, int(current*100/maximum)
	}
}

func (a *acc) damageTrailPlayer(p *player, t int64) []Hit {
	hits := []Hit{}
	first := (p.next - p.count + ringLength) % ringLength
	for i := 0; i < p.count; i++ {
		e := p.ring[(first+i)%ringLength]
		if !e.heal && e.t >= t-5000 && e.t <= t {
			hits = append(hits, Hit{T: a.rel(e.t), Spell: e.spell, Source: e.source, Amount: e.amount})
		}
	}
	if len(hits) > 8 {
		hits = append([]Hit(nil), hits[len(hits)-8:]...)
	}
	return hits
}

func (a *acc) damageTrail(events []ringEvent, t int64) []Hit {
	hits := []Hit{}
	for _, e := range events {
		if !e.heal && e.t >= t-5000 && e.t <= t {
			hits = append(hits, Hit{T: a.rel(e.t), Spell: e.spell, Source: e.source, Amount: e.amount})
		}
	}
	if len(hits) > 8 {
		hits = append([]Hit(nil), hits[len(hits)-8:]...)
	}
	return hits
}

func (a *acc) died(guid string, p *player, t int64) {
	if len(a.deaths) >= maxDeaths {
		return
	}

	if at, ok := a.feign[guid]; ok && t-at < 2000 {
		return
	}

	events := p.recent()
	death := Death{T: a.rel(t), Name: p.name, Trail: []Event{}}

	for i := len(events) - 1; i >= 0; i-- {
		e := events[i]

		if e.heal || t-e.t > 2000 {
			continue
		}

		death.Spell, death.Source, death.Amount = e.spell, e.source, e.amount

		if e.over > 0 {
			death.Overkill = e.over
		}

		break
	}

	// Compute longest heal gap in the 5 seconds before death.
	windowStart := max(t-5000, a.start)

	// A full ring dropped older events. Their heals are not known, so do not count the time before the oldest kept event.
	if len(events) == ringLength {
		windowStart = max(windowStart, events[0].t)
	}

	lastHeal := windowStart
	var maxGap int64

	for _, e := range events {
		if e.heal && e.t >= windowStart && e.t <= t {
			if gap := e.t - lastHeal; gap > maxGap {
				maxGap = gap
			}
			lastHeal = e.t
		}
	}

	if tailGap := t - lastHeal; tailGap > maxGap {
		maxGap = tailGap
	}

	death.HealGapMS = maxGap

	for _, e := range events {
		if !e.heal && t-e.t <= 5000 && e.t <= t {
			death.Last5s += effective(e.amount, e.over)
		}
	}

	p.deathTrail = a.damageTrail(events, t)
	if len(events) > trailLength {
		events = events[len(events)-trailLength:]
	}

	for _, e := range events {
		kind := "damage"

		if e.heal {
			kind = "heal"
		}

		death.Trail = append(death.Trail, Event{T: a.rel(e.t), Kind: kind, Spell: e.spell, Source: e.source, Amount: e.amount, Over: max(e.over, 0)})
	}

	for _, h := range a.order {
		if h.healed > 0 && h.manaAt != 0 && t >= h.manaAt && t-h.manaAt <= 5000 {
			if death.HealerMana == nil {
				death.HealerMana = map[string]int{}
			}
			death.HealerMana[h.name] = h.manaPct
		}
	}
	clear(p.periodic)
	a.deaths = append(a.deaths, death)
	p.count, p.next = 0, 0
}

func (x *actionAcc) add(a *acc, guid string, action Action) {
	x.count++

	if x.by == nil {
		x.by = map[string]*actionCount{}
	}

	key := guid
	if key == "" {
		key = action.Who
	}

	entry, ok := x.by[key]
	if !ok && len(x.by) < maxPlayers {
		entry = &actionCount{name: action.Who}
		x.by[key] = entry
		ok = true
	}

	if ok {
		entry.n++
		entry.addDelay(action.DelayMS)
	}
	x.addDelay(action.DelayMS)

	if len(x.events) < maxActions {
		action.T = a.rel(action.T)
		x.events = appendBounded(x.events, action, maxActions)
	}
}

func (x *actionAcc) result() Actions {
	out := Actions{Count: x.count, By: []Count{}, Events: []Action{}}

	if x.events != nil {
		out.Events = x.events
	}

	if x.delayCnt > 0 {
		out.AvgDelayMS = x.delaySum / x.delayCnt
		out.MaxDelayMS = x.delayMax
	}

	for _, entry := range x.by {
		c := Count{Name: entry.name, N: entry.n}
		if entry.delayCnt > 0 {
			c.AvgDelayMS = entry.delaySum / entry.delayCnt
			c.MaxDelayMS = entry.delayMax
		}
		out.By = append(out.By, c)
	}

	slices.SortFunc(out.By, func(x, y Count) int {
		return cmp.Or(cmp.Compare(y.N, x.N), cmp.Compare(x.Name, y.Name))
	})

	if len(out.By) > topRanks {
		out.By = out.By[:topRanks]
	}

	return out
}

func appendBounded[T any](s []T, v T, limit int) []T {
	if len(s) == cap(s) {
		next := cap(s) * 2
		if next == 0 {
			next = min(8, limit)
		} else if next > limit {
			next = limit
		}
		grown := make([]T, len(s), next)
		copy(grown, s)
		s = grown
	}
	return append(s, v)
}

func (a *acc) addResist(c Cause) {
	if len(a.resists) < maxActions {
		a.resists = appendBounded(a.resists, c, maxActions)
	}
}

func (a *acc) addBreak(c Cause) {
	if len(a.breaks) < maxActions {
		a.breaks = appendBounded(a.breaks, c, maxActions)
	}
}

func (a *acc) addSustain(s SustainUse) {
	if len(a.sustain) < maxSustain {
		s.T = a.rel(s.T)
		a.sustain = appendBounded(a.sustain, s, maxSustain)
	}
}

func (a *acc) addTankSpike(s TankSpike) {
	if len(a.tankSpikes) < maxSpikes {
		s.T = a.rel(s.T)
		a.tankSpikes = appendBounded(a.tankSpikes, s, maxSpikes)
	}
}

func (a *acc) addParry(enemyGUID string, pe ParryEvent) {
	if len(a.parries) < maxParries {
		pe.T = a.rel(pe.T)
		if a.lastParryBy == nil {
			a.lastParryBy = map[string]int{}
		}
		a.lastParryBy[enemyGUID] = len(a.parries)
		a.parries = appendBounded(a.parries, pe, maxParries)
	}
}

func (a *acc) checkParrySwing(enemyGUID string, t int64) {
	if len(a.lastParryBy) == 0 {
		return
	}
	idx, ok := a.lastParryBy[enemyGUID]
	if !ok || idx >= len(a.parries) {
		return
	}
	relT := a.rel(t)
	dt := relT - a.parries[idx].T
	if dt >= 0 && dt <= 800 && a.parries[idx].FastSwingMS == 0 {
		a.parries[idx].FastSwingMS = dt
	}
	delete(a.lastParryBy, enemyGUID)
}

// enemySpell counts the casts of one enemy spell and keeps the first few of them.
type enemySpell struct {
	count  int
	events []MissedCast
}

func (a *acc) recordEnemyCast(t int64, spell, source string) {
	if a.enemyCasts == nil {
		a.enemyCasts = map[string]*enemySpell{}
	}
	s := a.enemyCasts[spell]

	if s == nil {
		if len(a.enemyCasts) >= maxEnemySpells {
			return
		}

		s = &enemySpell{}
		a.enemyCasts[spell] = s
	}

	s.count++

	if len(s.events) < maxActions {
		s.events = appendBounded(s.events, MissedCast{T: a.rel(t), Spell: spell, Source: source}, maxActions)
	}
}

func (a *acc) recordDebuff(dstGUID, spell string, t int64) {
	if a.debuffApplied == nil {
		a.debuffApplied = map[debuffKey]int64{}
	}
	key := debuffKey{dstGUID: dstGUID, spell: spell}
	if _, ok := a.debuffApplied[key]; ok || len(a.debuffApplied) < maxAuraTracks {
		a.debuffApplied[key] = t
	}
}

func (a *acc) consumeDebuffDelay(dstGUID, spell string, t int64) int64 {
	if len(a.debuffApplied) == 0 {
		return 0
	}
	key := debuffKey{dstGUID: dstGUID, spell: spell}
	applied, ok := a.debuffApplied[key]
	if !ok || t < applied {
		return 0
	}
	delete(a.debuffApplied, key)
	return t - applied
}

func (a *acc) cooldown(c Cooldown) {
	if len(a.cooldowns) < maxCooldowns {
		c.T = a.rel(c.T)
		a.cooldowns = append(a.cooldowns, c)
	}
}

// finish makes the pull. end is the time of the end in ms since the epoch.
func (a *acc) finish(end int64, result string) Pull {
	duration := max(end-a.start, 0)
	seconds := max(duration/1000, 1)

	interrupts := a.interrupt.result()
	if len(a.interruptSet) > 0 {
		var events []MissedCast

		for spell, s := range a.enemyCasts {
			if a.interruptSet[spell] {
				interrupts.Missed += s.count
				events = append(events, s.events...)
			}
		}

		slices.SortStableFunc(events, func(x, y MissedCast) int {
			return cmp.Or(cmp.Compare(x.T, y.T), cmp.Compare(x.Spell, y.Spell), cmp.Compare(x.Source, y.Source))
		})
		interrupts.MissedEvents = events[:min(len(events), maxActions)]
	}

	pull := Pull{
		Boss: a.boss, EncounterID: a.id, Difficulty: a.difficulty, GroupSize: a.size,
		Result: result, Inferred: a.inferred,
		StartedAt: a.start / 1000, DurationMS: duration,
		RaidDamage: a.raidDamage, RaidHealing: a.raidHealing,
		Resists: a.resists, Breaks: a.breaks, Deaths: a.deaths, Interrupts: interrupts, Dispels: a.dispel.result(),
		Taken: make([]Ability, 0, len(a.abilities)), Players: make([]PlayerTaken, 0, len(a.order)),
		Healing: make([]Healer, 0, len(a.order)), Damage: make([]Dealer, 0, len(a.order)), Cooldowns: a.cooldowns,
		Sustain: a.sustain, TankSpikes: a.tankSpikes, Parries: a.parries,
		Survival: make([]Survival, 0, len(a.order)),
	}

	pull.CausalChain = pull.causes()
	if pull.Deaths == nil {
		pull.Deaths = []Death{}
	}

	if pull.Cooldowns == nil {
		pull.Cooldowns = []Cooldown{}
	}

	for key, ab := range a.abilities {
		pull.Taken = append(pull.Taken, Ability{
			Spell: key.spell, Source: key.source, Total: ab.total, Hits: ab.hits, Max: ab.max, Targets: bits.OnesCount64(ab.targets),
		})
	}

	slices.SortFunc(pull.Taken, func(x, y Ability) int {
		return cmp.Or(cmp.Compare(y.Total, x.Total), cmp.Compare(x.Spell, y.Spell), cmp.Compare(x.Source, y.Source))
	})

	if len(pull.Taken) > topAbilities {
		pull.Taken = pull.Taken[:topAbilities]
	}

	for _, p := range a.order {
		trail := p.deathTrail
		if trail == nil {
			trail = a.damageTrailPlayer(p, end)
		}
		pull.Survival = append(pull.Survival, Survival{Name: p.name, Trail: trail, ExtraGroundTicks: p.extraTicks})
		if p.taken > 0 {
			pull.Players = append(pull.Players, PlayerTaken{Name: p.name, Taken: p.taken, Hits: append([]Hit{}, p.hits...)})
		}

		if p.dealt > 0 {
			pull.Damage = append(pull.Damage, Dealer{Name: p.name, Total: p.dealt, DPS: p.dealt / seconds})
		}

		if p.healed > 0 {
			over := 0

			if denom := p.healed + p.overheal; denom > 0 {
				over = int(p.overheal * 100 / denom)
			}

			pull.Healing = append(pull.Healing, Healer{Name: p.name, Total: p.healed, HPS: p.healed / seconds, OverPct: over})
		}
	}

	slices.SortFunc(pull.Players, func(x, y PlayerTaken) int {
		return cmp.Or(cmp.Compare(y.Taken, x.Taken), cmp.Compare(x.Name, y.Name))
	})
	slices.SortFunc(pull.Damage, func(x, y Dealer) int {
		return cmp.Or(cmp.Compare(y.Total, x.Total), cmp.Compare(x.Name, y.Name))
	})
	slices.SortFunc(pull.Healing, func(x, y Healer) int {
		return cmp.Or(cmp.Compare(y.Total, x.Total), cmp.Compare(x.Name, y.Name))
	})

	if len(pull.Players) > topPlayers {
		pull.Players = pull.Players[:topPlayers]
	}

	// The Me tab needs every player's totals. The accumulator limits the list to maxPlayers.
	return pull
}

func (p Pull) causes() []Cause {
	total := len(p.Deaths) + len(p.Resists) + len(p.Breaks) + len(p.Interrupts.MissedEvents)
	for _, v := range p.Parries {
		if v.FastSwingMS > 0 {
			total++
		}
	}
	if total == 0 {
		return nil
	}
	events := make([]Cause, 0, total)
	for _, d := range p.Deaths {
		events = append(events, Cause{
			T: d.T, Kind: "death", Target: d.Name, Source: d.Source, Spell: d.Spell,
			Amount: d.Amount, HealGapMS: d.HealGapMS, HealerMana: d.HealerMana,
		})
	}
	events = append(events, p.Resists...)
	events = append(events, p.Breaks...)
	for _, m := range p.Interrupts.MissedEvents {
		events = append(events, Cause{T: m.T, Kind: "missed_cast", Spell: m.Spell, Source: m.Source})
	}
	for _, v := range p.Parries {
		if v.FastSwingMS > 0 {
			events = append(events, Cause{T: v.T, Kind: "fast_swing", Source: v.Who, Target: v.Target, Spell: "Parry"})
		}
	}
	// Keep the first death and the two events nearest to it. A kill can have no deaths.
	if len(p.Deaths) > 0 {
		distance := func(t int64) int64 {
			d := t - p.Deaths[0].T
			return max(d, -d)
		}
		slices.SortStableFunc(events, func(x, y Cause) int { return cmp.Compare(distance(x.T), distance(y.T)) })
		events = events[:min(3, len(events))]
	}
	slices.SortStableFunc(events, func(x, y Cause) int { return cmp.Compare(x.T, y.T) })
	n := min(3, len(events))
	out := make([]Cause, n)
	copy(out, events[:n])
	return out
}

// topEnemy is the enemy that took the most damage from the players.
func (a *acc) topEnemy() string {
	best, name := int64(-1), ""

	for enemy, total := range a.enemies {
		if total > best || (total == best && enemy < name) {
			best, name = total, enemy
		}
	}

	return name
}
