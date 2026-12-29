package combatlog

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"math/bits"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

var readerPool = sync.Pool{
	New: func() any { return bufio.NewReaderSize(nil, lineBuffer) },
}

const (
	// fallbackIdle is the quiet time that ends a pull without ENCOUNTER_END.
	fallbackIdle = 20 * time.Second
	// fallbackMin is the shortest pull that the fallback keeps, and it also needs a player death.
	fallbackMin = 30 * time.Second
	// lineBuffer is the longest line that the parser reads. A longer line is skipped.
	lineBuffer = 64 * 1024
	// internLimit bounds the table that shares the text of names.
	internLimit = 8192
	// internKeyLimit is the longest text that the name table keeps as a key.
	internKeyLimit = 256
	// maxAdvanced is the longest advanced block that a client is known to write.
	maxAdvanced = 24
)

type kind uint8

const (
	kindEncounterStart kind = iota + 1
	kindEncounterEnd
	kindSwing
	kindSpellDamage
	kindPeriodic
	kindSpellMissed
	kindBroken
	kindEnvironment
	kindHeal
	kindDied
	kindInterrupt
	kindDispel
	kindCast
	kindSwingMissed
	kindAuraApplied
)

func lookupKind(b []byte) kind {
	switch string(b) {
	case "SPELL_MISSED":
		return kindSpellMissed
	case "SPELL_AURA_BROKEN_SPELL":
		return kindBroken
	case "SPELL_PERIODIC_DAMAGE":
		return kindPeriodic
	case "SPELL_DAMAGE", "RANGE_DAMAGE":
		return kindSpellDamage
	case "SPELL_HEAL", "SPELL_PERIODIC_HEAL":
		return kindHeal
	case "SWING_DAMAGE":
		return kindSwing
	case "SPELL_AURA_APPLIED":
		return kindAuraApplied
	case "SPELL_CAST_SUCCESS":
		return kindCast
	case "SWING_MISSED":
		return kindSwingMissed
	case "UNIT_DIED":
		return kindDied
	case "SPELL_DISPEL", "SPELL_STOLEN":
		return kindDispel
	case "SPELL_INTERRUPT":
		return kindInterrupt
	case "ENVIRONMENTAL_DAMAGE":
		return kindEnvironment
	case "ENCOUNTER_START":
		return kindEncounterStart
	case "ENCOUNTER_END":
		return kindEncounterEnd
	}
	return 0
}

var sustainSpells = map[string]string{
	"Restore Mana":         "Mana Potion",
	"Major Mana Potion":    "Mana Potion",
	"Super Mana Potion":    "Mana Potion",
	"Greater Mana Potion":  "Mana Potion",
	"Superior Mana Potion": "Mana Potion",
	"Mana Potion":          "Mana Potion",
	"Combat Mana Potion":   "Mana Potion",
	"Dark Rune":            "Dark Rune",
	"Demonic Rune":         "Demonic Rune",
}

// raidCooldowns are the casts that a recap lists, by spell name. The names are the same on every client.
var raidCooldowns = map[string]string{
	"Rebirth":             "bres",
	"Innervate":           "util",
	"Mana Tide Totem":     "util",
	"Bloodlust":           "cd",
	"Heroism":             "cd",
	"Power Infusion":      "util",
	"Pain Suppression":    "heal",
	"Guardian Spirit":     "heal",
	"Divine Intervention": "util",
	"Lay on Hands":        "heal",
	"Divine Hymn":         "heal",
	"Hymn of Hope":        "util",
	"Tranquility":         "heal",
	"Shield Wall":         "def",
	"Last Stand":          "def",
	"Challenging Shout":   "def",
	"Challenging Roar":    "def",
}

// Options change how a log is read. The zero value is fine.
type Options struct {
	// Location is the time zone of the log. The log has no zone. The default is the zone of this computer.
	Location *time.Location
	// Year is the year for lines whose date has none. The default is the year of Reference, or of now.
	Year int
	// Reference is the last write time of the log. A log with no years in its dates cannot be newer than
	// this time, so a first line with a later month is from the year before.
	Reference time.Time
}

// Parser reads log lines one by one and collects finished pulls. It is not safe for concurrent use.
type Parser struct {
	loc       *time.Location
	year      int
	ref       time.Time
	lastMonth int
	// skipping is true while the parser is inside a line that is too long. It stays true between calls
	// of Feed, because the rest of the line can come in a later read.
	skipping bool

	current      *acc // a pull that ENCOUNTER_START opened
	segment      *acc // a pull that was found by a gap in the combat
	sawEncounter bool
	done         []Pull

	fields   [][]byte
	fieldBuf [48][]byte
	names    map[string]string
	guids    map[string]string

	// Cached minute start in unix milliseconds to avoid time.Date and date re-parsing on every line.
	stampValid     bool
	stampYear      int
	stampMonth     int
	stampDay       int
	stampHour      int
	stampMinute    int
	stampBaseMS    int64
	stampPrefix    [24]byte
	stampPrefixLen int

	// Bad counts the lines that the parser could not use.
	Bad int
}

// NewParser makes a parser.
func NewParser(opts Options) *Parser {
	p := &Parser{
		loc:   opts.Location,
		year:  opts.Year,
		names: map[string]string{},
		guids: map[string]string{},
	}
	p.fields = p.fieldBuf[:0]

	if p.loc == nil {
		p.loc = time.Local
	}

	if !opts.Reference.IsZero() {
		p.ref = opts.Reference.In(p.loc)
	}

	if p.year == 0 && !p.ref.IsZero() {
		p.year = p.ref.Year()
	}

	if p.year == 0 {
		p.year = time.Now().In(p.loc).Year()
	}

	return p
}

// Take returns the pulls that finished since the last call, the oldest first.
func (p *Parser) Take() []Pull {
	out := p.done
	p.done = nil

	return out
}

// CloseIdle ends a pull when the log stops before ENCOUNTER_END.
func (p *Parser) CloseIdle(now time.Time) {
	if p.current != nil && now.UnixMilli()-p.current.last >= fallbackIdle.Milliseconds() {
		p.finished(p.current.finish(p.current.last, ResultUnknown))
		p.current = nil
	}
	if p.segment != nil && now.UnixMilli()-p.segment.last >= fallbackIdle.Milliseconds() {
		p.closeSegment()
	}
}

// Close ends every open pull. A pull with ENCOUNTER_START and no ENCOUNTER_END has the result unknown.
func (p *Parser) Close() {
	p.closeSegment()

	if p.current != nil {
		p.finished(p.current.finish(p.current.last, ResultUnknown))
		p.current = nil
	}
}

// SkipPartialLine makes the next Feed ignore the bytes up to the next line end. The tail uses it
// when it starts to read in the middle of a line.
func (p *Parser) SkipPartialLine() { p.skipping = true }

// finished keeps a pull. The list holds at most MaxPulls pulls, the newest ones.
func (p *Parser) finished(pull Pull) {
	p.done = append(p.done, pull)

	if len(p.done) > MaxPulls {
		p.done = append(p.done[:0], p.done[len(p.done)-MaxPulls:]...)
	}
}

// Feed reads lines from r. It returns the number of bytes of the lines that it used. A last line with no
// line end is used only when final is true, so a line that the game is still writing is read again later.
func (p *Parser) Feed(r *bufio.Reader, final bool) (int64, error) {
	var consumed int64

	for {
		line, err := r.ReadSlice('\n')

		switch {
		case err == nil:
			consumed += int64(len(line))

			if p.skipping {
				p.skipping = false
				continue
			}

			p.Line(line)
		case errors.Is(err, bufio.ErrBufferFull):
			consumed += int64(len(line))

			if !p.skipping {
				p.Bad++
			}

			p.skipping = true
		case errors.Is(err, io.EOF):
			if len(line) > 0 && final && !p.skipping {
				consumed += int64(len(line))
				p.Line(line)
			}

			return consumed, nil
		default:
			return consumed, err
		}
	}
}

// Parse reads a whole log and returns the newest MaxPulls pulls, the oldest first.
func Parse(r io.Reader, opts Options) ([]Pull, error) {
	p := NewParser(opts)

	br := readerPool.Get().(*bufio.Reader)
	br.Reset(r)
	_, err := p.Feed(br, true)
	br.Reset(nil)
	readerPool.Put(br)
	if err != nil {
		return nil, err
	}

	p.Close()

	return p.Take(), nil
}

func dropInferred(pulls []Pull) []Pull {
	kept := pulls[:0]

	for _, pull := range pulls {
		if !pull.Inferred {
			kept = append(kept, pull)
		}
	}

	return kept
}

func capPulls(pulls []Pull) []Pull {
	if len(pulls) > MaxPulls {
		return pulls[len(pulls)-MaxPulls:]
	}

	return pulls
}

// Line reads one line of the log.
func (p *Parser) Line(line []byte) {
	for len(line) > 0 && (line[len(line)-1] == '\n' || line[len(line)-1] == '\r') {
		line = line[:len(line)-1]
	}
	if len(line) == 0 {
		return
	}

	gap := findDoubleSpace(line)

	if gap <= 0 {
		p.Bad++

		return
	}

	rest := line[gap+2:]
	comma := findByte(rest, ',')

	if comma < 0 {
		return
	}

	k := lookupKind(rest[:comma])

	if k == 0 {
		return
	}

	if k != kindEncounterStart && k != kindEncounterEnd && p.current == nil && p.sawEncounter {
		return
	}

	t, ok := p.stamp(line[:gap])

	if !ok {
		p.Bad++

		return
	}

	p.fields = splitFields(p.fields[:0], rest[comma+1:])

	if !p.event(k, p.fields, t) {
		p.Bad++
	}
}

func findDoubleSpace(b []byte) int {
	n := len(b) - 1
	for i := 0; i < n; i++ {
		if b[i] == ' ' && b[i+1] == ' ' {
			return i
		}
	}
	return -1
}

func findByte(b []byte, target byte) int {
	for i := 0; i < len(b); i++ {
		if b[i] == target {
			return i
		}
	}
	return -1
}

// event returns false when a line of a known kind is too short or has a number that is not one.
func (p *Parser) event(k kind, f [][]byte, t int64) bool {
	switch k {
	case kindEncounterStart:
		return p.encounterStart(f, t)
	case kindEncounterEnd:
		return p.encounterEnd(f, t)
	}

	a := p.active(k, f, t)
	if a != nil && !a.inferred {
		a.last = max(a.last, t)
	}

	switch k {
	case kindSwing:
		return p.damage(a, f, 0, "Melee", t, false)
	case kindSpellDamage, kindPeriodic:
		return p.damage(a, f, 3, "", t, k == kindPeriodic)
	case kindSpellMissed, kindBroken:
		return p.control(a, k, f, t)
	case kindEnvironment:
		return p.damage(a, f, 1, "", t, false)
	case kindHeal:
		return p.heal(a, f, t)
	case kindDied:
		return p.died(a, f, t)
	case kindInterrupt:
		return p.action(a, f, t, true)
	case kindDispel:
		return p.action(a, f, t, false)
	case kindCast:
		return p.cast(a, f, t)
	case kindSwingMissed:
		return p.swingMissed(a, f, t)
	case kindAuraApplied:
		return p.auraApplied(a, f, t)
	}

	return true
}

// active picks the pull that receives the event. It may start or end a pull of the fallback.
func (p *Parser) active(k kind, f [][]byte, t int64) *acc {
	if p.current != nil {
		return p.current
	}

	if p.sawEncounter {
		return nil
	}

	if p.segment != nil && t-p.segment.last > fallbackIdle.Milliseconds() {
		p.closeSegment()
	}

	if p.segment == nil && (k == kindSwing || k == kindSpellDamage || k == kindPeriodic) && len(f) >= 8 {
		if (isPlayer(f[0]) && isEnemy(f[4])) || (isEnemy(f[0]) && isPlayer(f[4])) {
			p.segment = newAcc(t)
			p.segment.inferred = true
		}
	}

	return p.segment
}

func (p *Parser) closeSegment() {
	a := p.segment
	p.segment = nil

	if a == nil {
		return
	}

	if a.last-a.start >= fallbackMin.Milliseconds() && len(a.deaths) > 0 {
		a.boss = a.topEnemy()

		if a.boss == "" {
			a.boss = "Unknown"
		}

		p.finished(a.finish(a.last, ResultUnknown))
	}
}

func (p *Parser) encounterStart(f [][]byte, t int64) bool {
	if len(f) < 4 {
		return false
	}

	if p.current != nil {
		p.finished(p.current.finish(p.current.last, ResultUnknown))
	}

	// A log with ENCOUNTER_START lines has no use for the pulls that the fallback guessed before the first one.
	p.segment, p.sawEncounter = nil, true
	p.done = dropInferred(p.done)
	p.current = newAcc(t)
	p.current.id = int(number(f[0]))
	p.current.boss = p.nameBytes(unquoteBytes(f[1]))
	p.current.difficulty = int(number(f[2]))
	p.current.size = int(number(f[3]))

	return true
}

func (p *Parser) encounterEnd(f [][]byte, t int64) bool {
	if len(f) < 5 {
		return false
	}

	// An end with no start belongs to a pull before the part of the log that was read. The log still
	// has encounter lines, so the fallback has no use.
	if p.current == nil {
		p.sawEncounter = true
		p.segment = nil

		return true
	}

	result := ResultWipe

	if bytes.Equal(bytes.TrimSpace(f[4]), []byte("1")) {
		result = ResultKill
	}

	p.finished(p.current.finish(t, result))
	p.current = nil

	return true
}

// damage reads SWING_DAMAGE, SPELL_DAMAGE and ENVIRONMENTAL_DAMAGE. prefix is the number of fields
// of the prefix that follows the eight base fields.
func (p *Parser) damage(a *acc, f [][]byte, prefix int, spell string, t int64, periodic bool) bool {
	if len(f) < 8+prefix {
		return false
	}

	if a == nil {
		return true
	}

	// The suffix is amount, overkill, school, resisted, blocked, absorbed, critical, glancing, crushing
	// and isOffHand: 9 or 10 fields. A client of the newer kind has baseAmount after the amount: 10 or 11.
	tail, ok := withoutAdvanced(f[8+prefix:], 9, 11)

	if !ok {
		return false
	}

	// Only the longest suffix tells that baseAmount is there, so overkill is one field later then.
	overIndex := 1

	if len(tail) >= 11 {
		overIndex = 2
	}

	amount, over := max(number(tail[0]), 0), max(number(tail[overIndex]), 0)

	srcGUIDBytes, dstGUIDBytes := f[0], f[4]
	var hintGUID []byte
	var hintPlayer *player

	switch {
	case isPlayer(dstGUIDBytes):
		source := "Environment"

		switch prefix {
		case 3:
			spell = p.nameBytes(unquoteBytes(f[9]))
			source = p.display(srcGUIDBytes, f[1])
		case 1:
			spell = p.name("Environment: " + string(unquoteBytes(f[8])))
		default:
			source = p.display(srcGUIDBytes, f[1])
		}

		pl := p.playerByBytes(a, dstGUIDBytes, f[5])
		a.damageTakenPlayer(pl, source, spell, amount, over, t)
		hintGUID, hintPlayer = dstGUIDBytes, pl
		if periodic && amount > 0 && isEnemy(srcGUIDBytes) {
			a.tickPlayer(pl, p.guid(srcGUIDBytes), spell, t)
		}
		if prefix == 0 {
			if len(a.lastParryBy) > 0 && isEnemy(srcGUIDBytes) {
				a.checkParrySwingBytes(srcGUIDBytes, t)
			}
			critIdx, crushIdx := overIndex+5, overIndex+7
			if crushIdx < len(tail) && isFlag(tail[crushIdx]) {
				a.addTankSpike(TankSpike{T: t, Target: p.display(dstGUIDBytes, f[5]), Source: source, Amount: amount, Kind: "crush"})
			} else if critIdx < len(tail) && isFlag(tail[critIdx]) {
				a.addTankSpike(TankSpike{T: t, Target: p.display(dstGUIDBytes, f[5]), Source: source, Amount: amount, Kind: "crit"})
			}
		}
		a.last = max(a.last, t)
	case isPlayer(srcGUIDBytes):
		pl := p.playerByBytes(a, srcGUIDBytes, f[1])
		a.damageDonePlayer(pl, amount, over)
		hintGUID, hintPlayer = srcGUIDBytes, pl

		if a.inferred && isEnemy(dstGUIDBytes) {
			name := p.nameBytes(unquoteBytes(f[5]))
			if a.enemies == nil {
				a.enemies = map[string]int64{}
			}
			if _, known := a.enemies[name]; known || len(a.enemies) < maxPlayers {
				a.enemies[name] += effective(amount, over)
			}
		}

		a.last = max(a.last, t)
	}

	a.mana(f[8+prefix:len(f)-len(tail)], t, hintGUID, hintPlayer)
	return true
}

func (p *Parser) heal(a *acc, f [][]byte, t int64) bool {
	if len(f) < 11 {
		return false
	}

	if a == nil || !isPlayer(f[4]) {
		return true
	}

	// The suffix is amount, overheal, absorbed and critical. A newer client has baseAmount after the amount.
	tail, ok := withoutAdvanced(f[11:], 4, 5)

	if !ok {
		return false
	}

	overIndex := 1

	if len(tail) >= 5 {
		overIndex = 2
	}

	amount, over := max(number(tail[0]), 0), max(number(tail[overIndex]), 0)
	spell, source := p.nameBytes(unquoteBytes(f[9])), p.display(f[0], f[1])

	var healer *player

	if isPlayer(f[0]) {
		if h, ok := a.players[string(f[0])]; ok {
			healer = h
		} else {
			healer = a.player(p.guid(f[0]), source)
		}
	}

	target := p.playerByBytes(a, f[4], f[5])
	a.heal(healer, target, spell, source, amount, over, t)
	if healer != nil {
		a.mana(f[11:len(f)-len(tail)], t, f[0], healer)
	} else {
		a.mana(f[11:len(f)-len(tail)], t, f[4], target)
	}

	return true
}

func (p *Parser) died(a *acc, f [][]byte, t int64) bool {
	if len(f) < 6 {
		return false
	}

	if a == nil || !isPlayer(f[4]) {
		return true
	}

	if pl := p.playerByBytes(a, f[4], f[5]); pl != nil {
		a.diedBytes(f[4], pl, t)
		a.last = max(a.last, t)
	}

	return true
}

func (p *Parser) control(a *acc, k kind, f [][]byte, t int64) bool {
	if len(f) < 12 || (k == kindBroken && len(f) < 14) {
		return false
	}
	if a == nil || !(isPlayer(f[0]) || isPet(f[0])) || !isEnemy(f[4]) {
		return true
	}
	if k == kindSpellMissed {
		if len(a.resists) >= maxActions || !bytes.Equal(unquoteBytes(f[11]), []byte("RESIST")) {
			return true
		}
		spell := p.nameBytes(unquoteBytes(f[9]))
		var kind string
		switch spell {
		case "Growl", "Taunt", "Challenging Roar", "Challenging Shout", "Mocking Blow":
			kind = "taunt_resist"
		case "Kick", "Pummel", "Shield Bash", "Counterspell", "Earth Shock", "Rebuke":
			kind = "interrupt_resist"
		default:
			return true
		}
		a.addResist(Cause{T: a.rel(t), Kind: kind, Source: p.display(f[0], f[1]), Target: p.display(f[4], f[5]), Spell: spell})
	} else {
		if len(a.breaks) >= maxActions {
			return true
		}
		spell := p.nameBytes(unquoteBytes(f[9]))
		switch spell {
		case "Polymorph", "Sap", "Freezing Trap", "Freezing Trap Effect", "Hibernate", "Shackle Undead", "Banish", "Fear", "Seduction":
			a.addBreak(Cause{
				T: a.rel(t), Kind: "cc_break", Source: p.display(f[0], f[1]), Target: p.display(f[4], f[5]),
				Spell: spell, Extra: p.nameBytes(unquoteBytes(f[12])),
			})
		}
	}
	return true
}

// action reads SPELL_INTERRUPT, SPELL_DISPEL and SPELL_STOLEN.
func (p *Parser) action(a *acc, f [][]byte, t int64, interrupt bool) bool {
	if len(f) < 13 {
		return false
	}

	if a == nil || !(isPlayer(f[0]) || isPet(f[0])) {
		return true
	}

	action := Action{
		T: t, Who: p.display(f[0], f[1]), Spell: p.nameBytes(unquoteBytes(f[9])),
		Target: p.display(f[4], f[5]), Extra: p.nameBytes(unquoteBytes(f[12])),
	}

	srcGUID := p.guid(f[0])
	if interrupt {
		if action.Extra != "" {
			if a.interruptSet == nil {
				a.interruptSet = map[string]bool{}
			}
			a.interruptSet[action.Extra] = true
		}
		a.interrupt.add(a, srcGUID, action)
	} else {
		if action.Extra != "" {
			action.DelayMS = a.consumeDebuffDelay(p.guid(f[4]), action.Extra, t)
		}
		a.dispel.add(a, srcGUID, action)
	}

	return true
}

func (p *Parser) cast(a *acc, f [][]byte, t int64) bool {
	if len(f) < 10 {
		return false
	}

	if a == nil {
		return true
	}

	if len(f) >= 27 && isPlayer(f[0]) && bytes.Equal(f[0], f[11]) {
		pl := p.playerByBytes(a, f[0], f[1])
		a.mana(f[11:], t, f[0], pl)
	}
	nameBytes := unquoteBytes(f[9])

	if !isPlayer(f[0]) {
		if isEnemy(f[0]) && len(nameBytes) > 0 {
			a.recordEnemyCast(t, p.nameBytes(nameBytes), p.display(f[0], f[1]))
		}
		return true
	}

	if string(nameBytes) == "Feign Death" {
		srcGUID := p.guid(f[0])
		if a.feign == nil {
			a.feign = map[string]int64{}
		}
		if _, known := a.feign[srcGUID]; known || len(a.feign) < maxPlayers {
			a.feign[srcGUID] = t
		}

		return true
	}

	if len(a.sustain) < maxSustain {
		if label, ok := sustainSpells[string(nameBytes)]; ok {
			a.addSustain(SustainUse{T: t, Who: p.display(f[0], f[1]), Spell: label})
		}
	}

	if len(a.cooldowns) < maxCooldowns {
		kind, ok := raidCooldowns[string(nameBytes)]

		if !ok && len(nameBytes) >= 9 && string(nameBytes[:9]) == "Soulstone" {
			kind, ok = "bres", true
		}

		if ok {
			a.cooldown(Cooldown{T: t, Who: p.display(f[0], f[1]), Spell: p.nameBytes(nameBytes), Kind: kind})
		}
	}

	return true
}

func (p *Parser) swingMissed(a *acc, f [][]byte, t int64) bool {
	if len(f) < 9 {
		return false
	}

	if a == nil || !isPlayer(f[0]) || !isEnemy(f[4]) {
		return true
	}

	if string(unquoteBytes(f[8])) == "PARRY" {
		a.addParry(p.guid(f[4]), ParryEvent{T: t, Who: p.display(f[0], f[1]), Target: p.display(f[4], f[5])})
	}

	return true
}

func (p *Parser) auraApplied(a *acc, f [][]byte, t int64) bool {
	if len(f) < 12 {
		return false
	}

	if a == nil || !isPlayer(f[4]) {
		return true
	}

	if string(unquoteBytes(f[11])) == "DEBUFF" {
		if spell := p.nameBytes(unquoteBytes(f[9])); spell != "" {
			a.recordDebuff(p.guid(f[4]), spell, t)
		}
	}

	return true
}

func isFlag(v []byte) bool {
	return (len(v) == 1 && v[0] == '1') || string(v) == "true" || string(v) == "TRUE"
}

// stamp reads the time of a line: "M/D HH:MM:SS.mmm", or "M/D/YYYY HH:MM:SS.mmm-Z" on newer clients.
// A line that is not valid changes nothing in the parser.
func (p *Parser) stamp(b []byte) (int64, bool) {
	if p.stampValid && p.stampPrefixLen > 0 && len(b) > p.stampPrefixLen &&
		bytes.Equal(b[:p.stampPrefixLen], p.stampPrefix[:p.stampPrefixLen]) {
		if sec, ms, ok := parseSecMillis(b[p.stampPrefixLen:]); ok {
			return p.stampBaseMS + int64(sec)*1000 + int64(ms), true
		}
	}

	space := bytes.IndexByte(b, ' ')
	if space <= 0 || space+1 >= len(b) {
		return 0, false
	}
	date := b[:space]
	clock := b[space+1:]

	for i, c := range clock {
		if c == '-' || c == '+' {
			clock = clock[:i]
			break
		}
	}

	// Parse date: M/D or M/D/YYYY
	s1 := bytes.IndexByte(date, '/')
	if s1 <= 0 || s1+1 >= len(date) {
		return 0, false
	}
	month, ok1 := parseUint(date[:s1])
	restDate := date[s1+1:]
	var day int
	var ok2 bool
	hasYear := false
	year := p.year
	if s2 := bytes.IndexByte(restDate, '/'); s2 >= 0 {
		if bytes.IndexByte(restDate[s2+1:], '/') >= 0 {
			return 0, false
		}
		day, ok2 = parseUint(restDate[:s2])
		var okY bool
		year, okY = parseUint(restDate[s2+1:])
		if !okY {
			return 0, false
		}
		hasYear = true
	} else {
		day, ok2 = parseUint(restDate)
	}
	if !ok1 || !ok2 || month < 1 || month > 12 || day < 1 || day > 31 {
		return 0, false
	}

	// Parse clock: HH:MM:SS[.frac]
	hms := clock
	var frac []byte
	if dot := bytes.IndexByte(clock, '.'); dot >= 0 {
		hms = clock[:dot]
		frac = clock[dot+1:]
	}
	c1 := bytes.IndexByte(hms, ':')
	if c1 <= 0 || c1+1 >= len(hms) {
		return 0, false
	}
	c2 := bytes.IndexByte(hms[c1+1:], ':')
	if c2 <= 0 || c1+1+c2+1 >= len(hms) {
		return 0, false
	}
	c2 += c1 + 1
	if bytes.IndexByte(hms[c2+1:], ':') >= 0 {
		return 0, false
	}

	hour, okH := parseUint(hms[:c1])
	minute, okM := parseUint(hms[c1+1 : c2])
	second, okS := parseUint(hms[c2+1:])
	if !okH || !okM || !okS || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 60 {
		return 0, false
	}

	millis := 0
	if len(frac) > 0 {
		// Equivalent to strconv.Atoi((frac + "00")[:3])
		for i := 0; i < 3; i++ {
			millis *= 10
			if i < len(frac) {
				c := frac[i]
				if c < '0' || c > '9' {
					return 0, false
				}
				millis += int(c - '0')
			}
		}
	}

	if !hasYear {
		// A log with no year can pass New Year. The month then drops by more than one.
		switch {
		case p.lastMonth == 0 && !p.ref.IsZero() && month > int(p.ref.Month()):
			// The log is not newer than its last write, so a later month is from the year before.
			year = p.ref.Year() - 1
		case p.lastMonth-month > 1:
			year++
		}
		p.year, p.lastMonth = year, month
	}

	if !p.stampValid || p.stampYear != year || p.stampMonth != month || p.stampDay != day || p.stampHour != hour || p.stampMinute != minute {
		p.stampBaseMS = time.Date(year, time.Month(month), day, hour, minute, 0, 0, p.loc).UnixMilli()
		p.stampYear, p.stampMonth, p.stampDay, p.stampHour, p.stampMinute = year, month, day, hour, minute
		p.stampValid = true
	}

	prefixLen := space + 1 + c2 + 1
	if prefixLen <= len(p.stampPrefix) {
		copy(p.stampPrefix[:prefixLen], b[:prefixLen])
		p.stampPrefixLen = prefixLen
	} else {
		p.stampPrefixLen = 0
	}

	return p.stampBaseMS + int64(second)*1000 + int64(millis), true
}

func parseSecMillis(b []byte) (int, int, bool) {
	if len(b) >= 6 && b[2] == '.' && (len(b) == 6 || b[6] == '-' || b[6] == '+') {
		d0, d1 := b[0]-'0', b[1]-'0'
		m0, m1, m2 := b[3]-'0', b[4]-'0', b[5]-'0'
		if d0 <= 9 && d1 <= 9 && m0 <= 9 && m1 <= 9 && m2 <= 9 {
			sec := int(d0)*10 + int(d1)
			if sec <= 60 {
				return sec, int(m0)*100 + int(m1)*10 + int(m2), true
			}
		}
	}
	for i, c := range b {
		if c == '-' || c == '+' {
			b = b[:i]
			break
		}
	}
	dot := findByte(b, '.')
	secBytes := b
	var frac []byte
	if dot >= 0 {
		secBytes = b[:dot]
		frac = b[dot+1:]
	}
	sec, ok := parseUint(secBytes)
	if !ok || sec < 0 || sec > 60 {
		return 0, 0, false
	}
	millis := 0
	if len(frac) > 0 {
		for i := 0; i < 3; i++ {
			millis *= 10
			if i < len(frac) {
				c := frac[i]
				if c < '0' || c > '9' {
					return 0, 0, false
				}
				millis += int(c - '0')
			}
		}
	}
	return sec, millis, true
}

func parseUint(b []byte) (int, bool) {
	if len(b) == 0 || len(b) > 9 {
		return 0, false
	}
	n := 0
	for _, c := range b {
		if c < '0' || c > '9' {
			return 0, false
		}
		n = n*10 + int(c-'0')
	}
	return n, true
}

// withoutAdvanced removes the advanced block from the start of the fields that follow the prefix. The
// block has 16 to 19 fields, depending on the client. A client with no advanced logging has no block and
// begins with the amount, which is a number. minTail and maxTail are the fewest and the most fields that
// the rest of the event has. It returns false when the line is too short.
func withoutAdvanced(rest [][]byte, minTail, maxTail int) ([][]byte, bool) {
	if len(rest) < minTail {
		return nil, false
	}

	if isNumber(rest[0]) {
		return rest, true
	}

	// The block ends with the position, the facing and the level. The position and the facing are the only
	// fields with a dot, because the rest of the event is whole numbers and words.
	if last := lastWithDot(rest, min(len(rest)-minTail-1, maxAdvanced)); last >= 0 {
		if n := last + 2; len(rest)-n >= minTail && len(rest)-n <= maxTail && isNumber(rest[n]) {
			return rest[n:], true
		}
	}

	for _, n := range [...]int{17, 19, 18, 16} {
		if left := len(rest) - n; left >= minTail && left <= maxTail && isNumber(rest[n]) {
			return rest[n:], true
		}
	}

	return nil, false
}

func lastWithDot(fields [][]byte, limit int) int {
	for i := limit - 1; i >= 0; i-- {
		f := fields[i]
		for j := 0; j < len(f); j++ {
			if f[j] == '.' {
				return i
			}
		}
	}

	return -1
}

func parseIntBytes(b []byte) (int64, bool) {
	if len(b) == 0 {
		return 0, false
	}
	if b[0] <= ' ' || b[len(b)-1] <= ' ' {
		for len(b) > 0 && (b[0] == ' ' || b[0] == '\t' || b[0] == '\r' || b[0] == '\n') {
			b = b[1:]
		}
		for len(b) > 0 && (b[len(b)-1] == ' ' || b[len(b)-1] == '\t' || b[len(b)-1] == '\r' || b[len(b)-1] == '\n') {
			b = b[:len(b)-1]
		}
		if len(b) == 0 {
			return 0, false
		}
	}
	neg := false
	switch b[0] {
	case '-':
		neg = true
		b = b[1:]
	case '+':
		b = b[1:]
	}
	if len(b) == 0 || b[0] < '0' || b[0] > '9' {
		return 0, false
	}
	if len(b) > 18 {
		n, err := strconv.ParseInt(string(b), 10, 64)
		if err != nil {
			return 0, false
		}
		if neg {
			n = -n
		}
		return n, true
	}
	var n int64
	for _, c := range b {
		if c < '0' || c > '9' {
			return 0, false
		}
		n = n*10 + int64(c-'0')
	}
	if neg {
		n = -n
	}
	return n, true
}

func isNumber(b []byte) bool {
	_, ok := parseIntBytes(b)
	return ok
}

var fieldStop = [256]uint8{
	',': 1,
	'"': 2,
	'(': 3,
	'[': 3,
}

const (
	swarLo    uint64 = 0x0101010101010101
	swarHi    uint64 = 0x8080808080808080
	swarComma uint64 = 0x2c2c2c2c2c2c2c2c
	swarQuote uint64 = 0x2222222222222222
	swarParen uint64 = 0x2828282828282828
	swarBrack uint64 = 0x5b5b5b5b5b5b5b5b
)

// splitFields splits a line at the commas that are outside of quotes, brackets and parentheses. A quote
// with a backslash before it is part of the name. A backslash before a backslash is one backslash.
func splitFields(dst [][]byte, s []byte) [][]byte {
	n := len(s)
	out := dst[:cap(dst)]
	k := len(dst)
	start := 0
	i := 0
	for i < n {
		for i+8 <= n {
			v := binary.LittleEndian.Uint64(s[i:])
			xc := v ^ swarComma
			xq := v ^ swarQuote
			xp := v ^ swarParen
			xb := v ^ swarBrack
			mc := (xc - swarLo) &^ xc & swarHi
			ms := (((xq - swarLo) &^ xq) | ((xp - swarLo) &^ xp) | ((xb - swarLo) &^ xb)) & swarHi
			if (mc | ms) == 0 {
				i += 8
				continue
			}
			if ms == 0 {
				// Common case: one or more commas in this 8-byte word and no quotes or brackets.
				// Verify the byte in-register because a zero-byte borrow can mark a following '-' (0x2d).
				for mc != 0 {
					tz := bits.TrailingZeros64(mc)
					if byte(v>>(uint(tz)-7)) == ',' {
						pos := i + tz>>3
						if k < len(out) {
							out[k] = s[start:pos]
							k++
						} else {
							out = append(out, s[start:pos])
							out = out[:cap(out)]
							k++
						}
						start = pos + 1
					}
					mc &= mc - 1
				}
				i += 8
				continue
			}
			i += bits.TrailingZeros64(mc|ms) >> 3
			goto handleSpecial
		}
		for i < n && fieldStop[s[i]] == 0 {
			i++
		}
		if i >= n {
			break
		}
	handleSpecial:
		switch s[i] {
		case ',':
			if k < len(out) {
				out[k] = s[start:i]
				k++
			} else {
				out = append(out, s[start:i])
				out = out[:cap(out)]
				k++
			}
			i++
			start = i
		case '"':
			i++
			for i+8 <= n {
				v := binary.LittleEndian.Uint64(s[i:])
				xq := v ^ swarQuote
				xb := v ^ 0x5c5c5c5c5c5c5c5c
				m := (((xq - swarLo) &^ xq) | ((xb - swarLo) &^ xb)) & swarHi
				if m == 0 {
					i += 8
					continue
				}
				i += bits.TrailingZeros64(m) >> 3
				break
			}
			for i < n {
				c := s[i]
				if c == '"' {
					i++
					break
				}
				if c == '\\' {
					i += 2
					continue
				}
				i++
			}
		default:
			return splitFieldsSlow(out[:k], s, start, i)
		}
	}
	if k < len(out) {
		out[k] = s[start:]
		return out[:k+1]
	}
	return append(out[:k], s[start:])
}

func splitFieldsSlow(dst [][]byte, s []byte, start, pos int) [][]byte {
	depth, quoted := 0, false

	for i := pos; i < len(s); i++ {
		switch c := s[i]; {
		case quoted && c == '\\' && i+1 < len(s):
			i++
		case c == '"':
			quoted = !quoted
		case quoted:
		case c == '(' || c == '[':
			depth++
		case c == ')' || c == ']':
			if depth > 0 {
				depth--
			}
		case c == ',' && depth == 0:
			dst = append(dst, s[start:i])
			start = i + 1
		}
	}

	return append(dst, s[start:])
}

func unquoteBytes(s []byte) []byte {
	if len(s) > 0 && (s[0] == ' ' || s[len(s)-1] == ' ' || s[0] == '\t' || s[len(s)-1] == '\t') {
		s = bytes.TrimSpace(s)
	}
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		s = s[1 : len(s)-1]

		if findByte(s, '\\') >= 0 {
			out := make([]byte, 0, len(s))
			for i := 0; i < len(s); i++ {
				if s[i] == '\\' && i+1 < len(s) && (s[i+1] == '"' || s[i+1] == '\\') {
					i++
				}
				out = append(out, s[i])
			}
			s = out
		}
	}

	if len(s) == 3 && s[0] == 'n' && s[1] == 'i' && s[2] == 'l' {
		return nil
	}

	return s
}

// number reads a decimal field. A field that is not a number is 0.
func number(b []byte) int64 {
	n, ok := parseIntBytes(b)
	if !ok {
		return 0
	}
	return n
}

func isPlayer(guid []byte) bool { return len(guid) >= 7 && string(guid[:7]) == "Player-" }

func isPet(guid []byte) bool { return len(guid) >= 4 && string(guid[:4]) == "Pet-" }

func isEnemy(guid []byte) bool {
	return (len(guid) >= 9 && string(guid[:9]) == "Creature-") ||
		(len(guid) >= 8 && string(guid[:8]) == "Vehicle-")
}

func (p *Parser) playerByBytes(a *acc, guidBytes, nameField []byte) *player {
	if pl, ok := a.players[string(guidBytes)]; ok {
		return pl
	}
	return a.player(p.guid(guidBytes), p.display(guidBytes, nameField))
}

// guid interns a GUID byte slice so map lookups and stored keys allocate at most once per distinct GUID.
func (p *Parser) guid(b []byte) string {
	if len(b) == 0 {
		return ""
	}
	if shared, ok := p.guids[string(b)]; ok {
		return shared
	}
	s := string(b)
	if len(p.guids) < internLimit && len(b) <= internKeyLimit {
		p.guids[s] = s
	}
	return s
}

// display is the name that the recap shows. A player has no realm, and no name has a character
// that the game can read as a link or a color.
func (p *Parser) display(guid, quoted []byte) string {
	name := unquoteBytes(quoted)

	if isPlayer(guid) {
		if dash := findByte(name, '-'); dash >= 0 {
			name = name[:dash]
		}
	}

	if len(name) == 0 {
		return "Unknown"
	}

	return p.nameBytes(name)
}

func (p *Parser) nameBytes(b []byte) string {
	if len(b) == 0 {
		return ""
	}
	if shared, ok := p.names[string(b)]; ok {
		return shared
	}
	return p.name(string(b))
}

// name cleans a text and shares one copy of it. The copy does not keep the whole log line in memory.
func (p *Parser) name(s string) string {
	if s == "" {
		return s
	}

	if shared, ok := p.names[s]; ok {
		return shared
	}

	clean := strings.ToValidUTF8(s, "?")
	clean = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || r == '|' {
			return -1
		}

		return r
	}, clean)

	if len(clean) > nameLimit {
		cut := nameLimit

		for cut > 0 && !utf8.RuneStart(clean[cut]) {
			cut--
		}

		clean = clean[:cut]
	}

	clean = strings.Clone(clean)

	if len(p.names) < internLimit && len(s) <= internKeyLimit {
		p.names[strings.Clone(s)] = clean
	}

	return clean
}
