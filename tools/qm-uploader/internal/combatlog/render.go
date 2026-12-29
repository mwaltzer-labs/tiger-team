package combatlog

import (
	"cmp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"tigerteam.gg/qm-uploader/internal/lua"
)

// NewSummary makes the summary of the pulls. It keeps the newest MaxPulls pulls and puts the newest first.
// The input can be in any order.
func NewSummary(pulls []Pull, now time.Time) Summary {
	pulls = slices.Clone(pulls)
	slices.SortStableFunc(pulls, func(a, b Pull) int { return cmp.Compare(a.StartedAt, b.StartedAt) })
	pulls = capPulls(pulls)
	out := make([]Pull, len(pulls))

	for i, pull := range pulls {
		out[len(pulls)-1-i] = pull
	}

	return Summary{Schema: Schema, GeneratedAt: now.Unix(), Pulls: out}
}

// RenderRecapData returns the text of RecapData.lua. The file is the same for the same summary.
// It drops the oldest pulls until the file fits in MaxFile, and it keeps as many of the newest as fit.
func RenderRecapData(s Summary) ([]byte, error) {
	s.Schema = Schema

	if s.Pulls == nil {
		s.Pulls = []Pull{}
	}

	all := s.Pulls
	text, err := render(s)

	if err != nil || len(text) <= MaxFile || len(all) == 0 {
		return text, err
	}

	// A file with fewer pulls is never bigger, so a search finds the most pulls that fit.
	var best []byte

	lo, hi := 0, len(all)

	for hi-lo > 1 {
		mid := (lo + hi) / 2
		s.Pulls = all[:mid]

		text, err := render(s)

		if err != nil {
			return nil, err
		}

		if len(text) <= MaxFile {
			lo, best = mid, text
		} else {
			hi = mid
		}
	}

	if best == nil {
		s.Pulls = all[:lo]

		return render(s)
	}

	return best, nil
}

const SlotAssignment = "TigerQuartermasterRecapSlot"

func render(s Summary) ([]byte, error) {
	w := luaEncoder{buf: make([]byte, 0, min(max(512, len(s.Pulls)*4096), MaxFile))}
	w.buf = append(w.buf, Assignment+" = {\n"...)
	w.intField(1, "generated_at", s.GeneratedAt)
	if s.NextSlot != 0 {
		w.intField(1, "next_slot", int64(s.NextSlot))
	}
	w.fieldPrefix(1, "pulls")
	w.writePulls(s.Pulls, 1)
	w.buf = append(w.buf, ",\n"...)
	w.intField(1, "schema", int64(s.Schema))
	if s.Seq != 0 {
		w.intField(1, "seq", s.Seq)
	}
	w.buf = append(w.buf, "}\n"...)
	if w.err != nil {
		return nil, w.err
	}
	return w.buf, nil
}

func RenderSlot(pull Pull, seq int64, nextSlot int, now time.Time) ([]byte, error) {
	w := luaEncoder{buf: make([]byte, 0, 4096)}
	w.buf = append(w.buf, SlotAssignment+" = {\n"...)
	w.intField(1, "generated_at", now.Unix())
	w.intField(1, "next_slot", int64(nextSlot))
	w.fieldPrefix(1, "pull")
	w.writePull(pull, 1)
	w.buf = append(w.buf, ",\n"...)
	w.intField(1, "schema", Schema)
	w.intField(1, "seq", seq)
	w.buf = append(w.buf, "}\n"...)
	if w.err != nil {
		return nil, w.err
	}
	return w.buf, nil
}

const indentSpaces = "                                                                "

// luaEncoder writes Summary and Pull directly in the exact sorted-key Lua format of lua.Marshal,
// avoiding an intermediate JSON marshal/decode round-trip.
type luaEncoder struct {
	buf  []byte
	keys []string
	err  error
}

func (w *luaEncoder) indent(depth int) {
	n := depth * 2
	if n <= len(indentSpaces) {
		w.buf = append(w.buf, indentSpaces[:n]...)
		return
	}
	for n > 0 {
		chunk := min(n, len(indentSpaces))
		w.buf = append(w.buf, indentSpaces[:chunk]...)
		n -= chunk
	}
}

func repairUTF8(s string) string {
	if utf8.ValidString(s) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		b.WriteRune(r)
	}
	return b.String()
}

func (w *luaEncoder) quoted(s string) {
	if w.err != nil {
		return
	}
	if next, err := lua.AppendQuoted(w.buf, s); err == nil {
		w.buf = next
		return
	} else if utf8.ValidString(s) {
		w.err = err
		return
	}
	// Replace each invalid UTF-8 byte with U+FFFD to match encoding/json.Marshal.
	var err error
	w.buf, err = lua.AppendQuoted(w.buf, repairUTF8(s))
	if err != nil {
		w.err = err
	}
}

func (w *luaEncoder) fieldPrefix(depth int, key string) {
	w.indent(depth)
	w.buf = append(w.buf, `["`...)
	w.buf = append(w.buf, key...)
	w.buf = append(w.buf, `"] = `...)
}

func (w *luaEncoder) intField(depth int, key string, v int64) {
	w.fieldPrefix(depth, key)
	w.buf = strconv.AppendInt(w.buf, v, 10)
	w.buf = append(w.buf, ",\n"...)
}

func (w *luaEncoder) strField(depth int, key, v string) {
	w.fieldPrefix(depth, key)
	w.quoted(v)
	w.buf = append(w.buf, ",\n"...)
}

func (w *luaEncoder) boolField(depth int, key string, v bool) {
	w.fieldPrefix(depth, key)
	if v {
		w.buf = append(w.buf, "true,\n"...)
	} else {
		w.buf = append(w.buf, "false,\n"...)
	}
}

func (w *luaEncoder) manaMapField(depth int, key string, m map[string]int) {
	if len(m) == 0 {
		return
	}
	w.fieldPrefix(depth, key)
	w.buf = append(w.buf, "{\n"...)
	base := len(w.keys)
	invalid := false
	for k := range m {
		w.keys = append(w.keys, k)
		if !invalid && !utf8.ValidString(k) {
			invalid = true
		}
	}
	slices.Sort(w.keys[base:])
	values := m
	if invalid {
		repaired := make(map[string]int, len(m))
		for _, k := range w.keys[base:] {
			repaired[repairUTF8(k)] = m[k]
		}
		w.keys = w.keys[:base]
		for k := range repaired {
			w.keys = append(w.keys, k)
		}
		slices.Sort(w.keys[base:])
		values = repaired
	}
	for _, k := range w.keys[base:] {
		w.indent(depth + 1)
		w.buf = append(w.buf, '[')
		w.quoted(k)
		w.buf = append(w.buf, "] = "...)
		w.buf = strconv.AppendInt(w.buf, int64(values[k]), 10)
		w.buf = append(w.buf, ",\n"...)
	}
	w.keys = w.keys[:base]
	w.indent(depth)
	w.buf = append(w.buf, "},\n"...)
}

func (w *luaEncoder) writePulls(pulls []Pull, depth int) {
	if len(pulls) == 0 {
		w.buf = append(w.buf, "{}"...)
		return
	}
	w.buf = append(w.buf, "{\n"...)
	for i := range pulls {
		w.indent(depth + 1)
		w.writePull(pulls[i], depth+1)
		w.buf = append(w.buf, ",\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writePull(p Pull, depth int) {
	d := depth + 1
	w.buf = append(w.buf, "{\n"...)
	w.strField(d, "boss", p.Boss)
	if len(p.CausalChain) > 0 {
		w.fieldPrefix(d, "causal_chain")
		w.writeCauses(p.CausalChain, d)
		w.buf = append(w.buf, ",\n"...)
	}
	if len(p.Breaks) > 0 {
		w.fieldPrefix(d, "cc_breaks")
		w.writeCauses(p.Breaks, d)
		w.buf = append(w.buf, ",\n"...)
	}
	if p.Cooldowns != nil {
		w.fieldPrefix(d, "cooldowns")
		w.writeCooldowns(p.Cooldowns, d)
		w.buf = append(w.buf, ",\n"...)
	}
	if p.Damage != nil {
		w.fieldPrefix(d, "damage")
		w.writeDealers(p.Damage, d)
		w.buf = append(w.buf, ",\n"...)
	}
	if p.Deaths != nil {
		w.fieldPrefix(d, "deaths")
		w.writeDeaths(p.Deaths, d)
		w.buf = append(w.buf, ",\n"...)
	}
	w.intField(d, "difficulty", int64(p.Difficulty))
	w.fieldPrefix(d, "dispels")
	w.writeActions(p.Dispels, d)
	w.buf = append(w.buf, ",\n"...)
	w.intField(d, "duration_ms", p.DurationMS)
	w.intField(d, "encounter_id", int64(p.EncounterID))
	w.intField(d, "group_size", int64(p.GroupSize))
	if p.Healing != nil {
		w.fieldPrefix(d, "healing")
		w.writeHealers(p.Healing, d)
		w.buf = append(w.buf, ",\n"...)
	}
	if p.Inferred {
		w.boolField(d, "inferred", true)
	}
	w.fieldPrefix(d, "interrupts")
	w.writeActions(p.Interrupts, d)
	w.buf = append(w.buf, ",\n"...)
	if len(p.Parries) > 0 {
		w.fieldPrefix(d, "parries")
		w.writeParries(p.Parries, d)
		w.buf = append(w.buf, ",\n"...)
	}
	if p.Players != nil {
		w.fieldPrefix(d, "players")
		w.writePlayers(p.Players, d)
		w.buf = append(w.buf, ",\n"...)
	}
	w.intField(d, "raid_damage", p.RaidDamage)
	w.intField(d, "raid_healing", p.RaidHealing)
	if len(p.Resists) > 0 {
		w.fieldPrefix(d, "resists")
		w.writeCauses(p.Resists, d)
		w.buf = append(w.buf, ",\n"...)
	}
	w.strField(d, "result", p.Result)
	w.intField(d, "started_at", p.StartedAt)
	if len(p.Survival) > 0 {
		w.fieldPrefix(d, "survival")
		w.writeSurvival(p.Survival, d)
		w.buf = append(w.buf, ",\n"...)
	}
	if len(p.Sustain) > 0 {
		w.fieldPrefix(d, "sustain")
		w.writeSustain(p.Sustain, d)
		w.buf = append(w.buf, ",\n"...)
	}
	if p.Taken != nil {
		w.fieldPrefix(d, "taken")
		w.writeAbilities(p.Taken, d)
		w.buf = append(w.buf, ",\n"...)
	}
	if len(p.TankSpikes) > 0 {
		w.fieldPrefix(d, "tank_spikes")
		w.writeTankSpikes(p.TankSpikes, d)
		w.buf = append(w.buf, ",\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writeCauses(items []Cause, depth int) {
	if len(items) == 0 {
		w.buf = append(w.buf, "{}"...)
		return
	}
	w.buf = append(w.buf, "{\n"...)
	for i := range items {
		c := items[i]
		w.indent(depth + 1)
		w.buf = append(w.buf, "{\n"...)
		d := depth + 2
		if c.Amount != 0 {
			w.intField(d, "amount", c.Amount)
		}
		if c.Extra != "" {
			w.strField(d, "extra", c.Extra)
		}
		if c.HealGapMS != 0 {
			w.intField(d, "heal_gap_ms", c.HealGapMS)
		}
		w.manaMapField(d, "healer_mana_pct", c.HealerMana)
		w.strField(d, "kind", c.Kind)
		w.strField(d, "source", c.Source)
		w.strField(d, "spell", c.Spell)
		w.intField(d, "t", c.T)
		w.strField(d, "target", c.Target)
		w.indent(depth + 1)
		w.buf = append(w.buf, "},\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writeCooldowns(items []Cooldown, depth int) {
	if len(items) == 0 {
		w.buf = append(w.buf, "{}"...)
		return
	}
	w.buf = append(w.buf, "{\n"...)
	for _, c := range items {
		w.indent(depth + 1)
		w.buf = append(w.buf, "{\n"...)
		d := depth + 2
		w.strField(d, "kind", c.Kind)
		w.strField(d, "spell", c.Spell)
		w.intField(d, "t", c.T)
		w.strField(d, "who", c.Who)
		w.indent(depth + 1)
		w.buf = append(w.buf, "},\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writeDealers(items []Dealer, depth int) {
	if len(items) == 0 {
		w.buf = append(w.buf, "{}"...)
		return
	}
	w.buf = append(w.buf, "{\n"...)
	for _, item := range items {
		w.indent(depth + 1)
		w.buf = append(w.buf, "{\n"...)
		d := depth + 2
		w.intField(d, "dps", item.DPS)
		w.strField(d, "name", item.Name)
		w.intField(d, "total", item.Total)
		w.indent(depth + 1)
		w.buf = append(w.buf, "},\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writeDeaths(items []Death, depth int) {
	if len(items) == 0 {
		w.buf = append(w.buf, "{}"...)
		return
	}
	w.buf = append(w.buf, "{\n"...)
	for i := range items {
		item := items[i]
		w.indent(depth + 1)
		w.buf = append(w.buf, "{\n"...)
		d := depth + 2
		w.intField(d, "amount", item.Amount)
		if item.HealGapMS != 0 {
			w.intField(d, "heal_gap_ms", item.HealGapMS)
		}
		w.manaMapField(d, "healer_mana_pct", item.HealerMana)
		w.intField(d, "last_5s", item.Last5s)
		w.strField(d, "name", item.Name)
		w.intField(d, "overkill", item.Overkill)
		w.strField(d, "source", item.Source)
		w.strField(d, "spell", item.Spell)
		w.intField(d, "t", item.T)
		if item.Trail != nil {
			w.fieldPrefix(d, "trail")
			w.writeEvents(item.Trail, d)
			w.buf = append(w.buf, ",\n"...)
		}
		w.indent(depth + 1)
		w.buf = append(w.buf, "},\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writeEvents(items []Event, depth int) {
	if len(items) == 0 {
		w.buf = append(w.buf, "{}"...)
		return
	}
	w.buf = append(w.buf, "{\n"...)
	for _, e := range items {
		w.indent(depth + 1)
		w.buf = append(w.buf, "{\n"...)
		d := depth + 2
		w.intField(d, "amount", e.Amount)
		w.strField(d, "kind", e.Kind)
		w.intField(d, "over", e.Over)
		w.strField(d, "source", e.Source)
		w.strField(d, "spell", e.Spell)
		w.intField(d, "t", e.T)
		w.indent(depth + 1)
		w.buf = append(w.buf, "},\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writeActions(a Actions, depth int) {
	w.buf = append(w.buf, "{\n"...)
	d := depth + 1
	if a.AvgDelayMS != 0 {
		w.intField(d, "avg_delay_ms", a.AvgDelayMS)
	}
	if a.By != nil {
		w.fieldPrefix(d, "by")
		w.writeCounts(a.By, d)
		w.buf = append(w.buf, ",\n"...)
	}
	w.intField(d, "count", int64(a.Count))
	if a.Events != nil {
		w.fieldPrefix(d, "events")
		w.writeActionList(a.Events, d)
		w.buf = append(w.buf, ",\n"...)
	}
	if a.MaxDelayMS != 0 {
		w.intField(d, "max_delay_ms", a.MaxDelayMS)
	}
	if a.Missed != 0 {
		w.intField(d, "missed", int64(a.Missed))
	}
	if len(a.MissedEvents) > 0 {
		w.fieldPrefix(d, "missed_events")
		w.writeMissedCasts(a.MissedEvents, d)
		w.buf = append(w.buf, ",\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writeCounts(items []Count, depth int) {
	if len(items) == 0 {
		w.buf = append(w.buf, "{}"...)
		return
	}
	w.buf = append(w.buf, "{\n"...)
	for _, c := range items {
		w.indent(depth + 1)
		w.buf = append(w.buf, "{\n"...)
		d := depth + 2
		if c.AvgDelayMS != 0 {
			w.intField(d, "avg_delay_ms", c.AvgDelayMS)
		}
		if c.MaxDelayMS != 0 {
			w.intField(d, "max_delay_ms", c.MaxDelayMS)
		}
		w.intField(d, "n", int64(c.N))
		w.strField(d, "name", c.Name)
		w.indent(depth + 1)
		w.buf = append(w.buf, "},\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writeActionList(items []Action, depth int) {
	if len(items) == 0 {
		w.buf = append(w.buf, "{}"...)
		return
	}
	w.buf = append(w.buf, "{\n"...)
	for _, a := range items {
		w.indent(depth + 1)
		w.buf = append(w.buf, "{\n"...)
		d := depth + 2
		if a.DelayMS != 0 {
			w.intField(d, "delay_ms", a.DelayMS)
		}
		w.strField(d, "extra", a.Extra)
		w.strField(d, "spell", a.Spell)
		w.intField(d, "t", a.T)
		w.strField(d, "target", a.Target)
		w.strField(d, "who", a.Who)
		w.indent(depth + 1)
		w.buf = append(w.buf, "},\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writeMissedCasts(items []MissedCast, depth int) {
	if len(items) == 0 {
		w.buf = append(w.buf, "{}"...)
		return
	}
	w.buf = append(w.buf, "{\n"...)
	for _, m := range items {
		w.indent(depth + 1)
		w.buf = append(w.buf, "{\n"...)
		d := depth + 2
		w.strField(d, "source", m.Source)
		w.strField(d, "spell", m.Spell)
		w.intField(d, "t", m.T)
		w.indent(depth + 1)
		w.buf = append(w.buf, "},\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writeHealers(items []Healer, depth int) {
	if len(items) == 0 {
		w.buf = append(w.buf, "{}"...)
		return
	}
	w.buf = append(w.buf, "{\n"...)
	for _, h := range items {
		w.indent(depth + 1)
		w.buf = append(w.buf, "{\n"...)
		d := depth + 2
		w.intField(d, "hps", h.HPS)
		w.strField(d, "name", h.Name)
		w.intField(d, "over_pct", int64(h.OverPct))
		w.intField(d, "total", h.Total)
		w.indent(depth + 1)
		w.buf = append(w.buf, "},\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writeParries(items []ParryEvent, depth int) {
	if len(items) == 0 {
		w.buf = append(w.buf, "{}"...)
		return
	}
	w.buf = append(w.buf, "{\n"...)
	for _, p := range items {
		w.indent(depth + 1)
		w.buf = append(w.buf, "{\n"...)
		d := depth + 2
		if p.FastSwingMS != 0 {
			w.intField(d, "fast_swing_ms", p.FastSwingMS)
		}
		w.intField(d, "t", p.T)
		w.strField(d, "target", p.Target)
		w.strField(d, "who", p.Who)
		w.indent(depth + 1)
		w.buf = append(w.buf, "},\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writePlayers(items []PlayerTaken, depth int) {
	if len(items) == 0 {
		w.buf = append(w.buf, "{}"...)
		return
	}
	w.buf = append(w.buf, "{\n"...)
	for _, p := range items {
		w.indent(depth + 1)
		w.buf = append(w.buf, "{\n"...)
		d := depth + 2
		if p.Hits != nil {
			w.fieldPrefix(d, "hits")
			w.writeHits(p.Hits, d)
			w.buf = append(w.buf, ",\n"...)
		}
		w.strField(d, "name", p.Name)
		w.intField(d, "taken", p.Taken)
		w.indent(depth + 1)
		w.buf = append(w.buf, "},\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writeHits(items []Hit, depth int) {
	if len(items) == 0 {
		w.buf = append(w.buf, "{}"...)
		return
	}
	w.buf = append(w.buf, "{\n"...)
	for _, h := range items {
		w.indent(depth + 1)
		w.buf = append(w.buf, "{\n"...)
		d := depth + 2
		w.intField(d, "amount", h.Amount)
		w.strField(d, "source", h.Source)
		w.strField(d, "spell", h.Spell)
		w.intField(d, "t", h.T)
		w.indent(depth + 1)
		w.buf = append(w.buf, "},\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writeSurvival(items []Survival, depth int) {
	if len(items) == 0 {
		w.buf = append(w.buf, "{}"...)
		return
	}
	w.buf = append(w.buf, "{\n"...)
	for _, s := range items {
		w.indent(depth + 1)
		w.buf = append(w.buf, "{\n"...)
		d := depth + 2
		w.intField(d, "extra_ground_ticks", int64(s.ExtraGroundTicks))
		w.strField(d, "name", s.Name)
		if s.Trail != nil {
			w.fieldPrefix(d, "trail")
			w.writeHits(s.Trail, d)
			w.buf = append(w.buf, ",\n"...)
		}
		w.indent(depth + 1)
		w.buf = append(w.buf, "},\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writeSustain(items []SustainUse, depth int) {
	if len(items) == 0 {
		w.buf = append(w.buf, "{}"...)
		return
	}
	w.buf = append(w.buf, "{\n"...)
	for _, s := range items {
		w.indent(depth + 1)
		w.buf = append(w.buf, "{\n"...)
		d := depth + 2
		w.strField(d, "spell", s.Spell)
		w.intField(d, "t", s.T)
		w.strField(d, "who", s.Who)
		w.indent(depth + 1)
		w.buf = append(w.buf, "},\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writeAbilities(items []Ability, depth int) {
	if len(items) == 0 {
		w.buf = append(w.buf, "{}"...)
		return
	}
	w.buf = append(w.buf, "{\n"...)
	for _, a := range items {
		w.indent(depth + 1)
		w.buf = append(w.buf, "{\n"...)
		d := depth + 2
		w.intField(d, "hits", int64(a.Hits))
		w.intField(d, "max", a.Max)
		w.strField(d, "source", a.Source)
		w.strField(d, "spell", a.Spell)
		w.intField(d, "targets", int64(a.Targets))
		w.intField(d, "total", a.Total)
		w.indent(depth + 1)
		w.buf = append(w.buf, "},\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}

func (w *luaEncoder) writeTankSpikes(items []TankSpike, depth int) {
	if len(items) == 0 {
		w.buf = append(w.buf, "{}"...)
		return
	}
	w.buf = append(w.buf, "{\n"...)
	for _, s := range items {
		w.indent(depth + 1)
		w.buf = append(w.buf, "{\n"...)
		d := depth + 2
		w.intField(d, "amount", s.Amount)
		w.strField(d, "kind", s.Kind)
		w.strField(d, "source", s.Source)
		w.intField(d, "t", s.T)
		w.strField(d, "target", s.Target)
		w.indent(depth + 1)
		w.buf = append(w.buf, "},\n"...)
	}
	w.indent(depth)
	w.buf = append(w.buf, '}')
}
