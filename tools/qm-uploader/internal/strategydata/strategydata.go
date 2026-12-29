// Package strategydata turns the boss strategy reply of the server into StrategyData.lua.
// The server doubles each "|" sign of each text. This package checks it again, and writes
// every string with the safe Lua writer, so a strategy cannot carry a WoW escape sequence
// and cannot add Lua code.
package strategydata

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"time"
	"unicode/utf8"

	"tigerteam.gg/qm-uploader/internal/ascii"
	"tigerteam.gg/qm-uploader/internal/lua"
)

const (
	// Assignment is the global that the addon reads.
	Assignment = "TigerQuartermasterStrategies"
	// MaxFile is the largest file that the installer writes.
	MaxFile    = 512 * 1024
	maxStrings = 60_000
)

var (
	errReply = errors.New("invalid strategy reply")

	nightKeys = map[string]bool{"wednesday": true, "sunday": true}
	schools   = map[string]bool{"fire": true, "frost": true, "nature": true, "shadow": true, "arcane": true}
)

type night struct {
	Key   string `json:"key"`
	Label string `json:"label"`
}

type phase struct {
	Name  string   `json:"name"`
	Lines []string `json:"lines"`
}

type cooldown struct {
	When    string  `json:"when"`
	Player  string  `json:"player"`
	Ability string  `json:"ability"`
	Note    *string `json:"note"`
}

type resistance struct {
	School string `json:"school"`
	Min    int    `json:"min"`
}

// consumableID names a consumable of the same pull check and gives its game IDs.
type consumableID struct {
	Name        string `json:"name"`
	ItemID      *int64 `json:"item_id"`
	AuraSpellID *int64 `json:"aura_spell_id"`
}

type pullCheck struct {
	Buffs         []string       `json:"buffs"`
	Consumables   []string       `json:"consumables"`
	ConsumableIDs []consumableID `json:"consumable_ids"`
	Resistances   []resistance   `json:"resistances"`
	MinDurability *int           `json:"min_durability_pct"`
}

type strategy struct {
	ID          int64      `json:"id"`
	Night       string     `json:"night"`
	Boss        string     `json:"boss"`
	BossKey     string     `json:"boss_key"`
	Summary     *string    `json:"summary"`
	Phases      []phase    `json:"phases"`
	Cooldowns   []cooldown `json:"cooldowns"`
	PullCheck   pullCheck  `json:"pull_check"`
	ConfirmedAt string     `json:"confirmed_at"`
}

type reply struct {
	Schema     int        `json:"schema"`
	Revision   string     `json:"revision"`
	Nights     []night    `json:"nights"`
	MyNights   []string   `json:"my_nights"`
	Strategies []strategy `json:"strategies"`
}

// checker counts the strings, so a reply cannot be larger than the addon accepts.
type checker struct{ strings int }

// text accepts a text that holds only doubled "|" signs and no control character.
func (c *checker) text(value string, maxBytes int) bool {
	c.strings++
	if c.strings > maxStrings || len(value) > maxBytes || !utf8.ValidString(value) {
		return false
	}
	return lua.SafeWowString(value, false)
}

func (c *checker) list(values []string, maxItems, maxBytes int) bool {
	if values == nil || len(values) > maxItems {
		return false
	}
	for _, value := range values {
		if !c.text(value, maxBytes) {
			return false
		}
	}
	return true
}

func gameID(value *int64) bool { return value != nil && *value >= 1 && *value <= math.MaxInt32 }

// ids accepts an optional list in which each name is one of the consumables and occurs once.
func (c *checker) ids(values []consumableID, consumables []string) bool {
	if len(values) > len(consumables) {
		return false
	}
	known := make(map[string]bool, len(consumables))
	for _, name := range consumables {
		known[name] = true
	}
	for _, row := range values {
		if !known[row.Name] || !gameID(row.ItemID) || (row.AuraSpellID != nil && !gameID(row.AuraSpellID)) {
			return false
		}
		delete(known, row.Name)
	}
	return true
}

func (c *checker) optional(value *string, maxBytes int) bool {
	return value == nil || c.text(*value, maxBytes)
}

// The byte limits are twice the character limits of the server, because "|" can double.
func (c *checker) valid(r *reply) bool {
	if r.Schema != 1 || !ascii.PrefixedLowerHex(r.Revision, "s1-", 64) || r.Nights == nil || r.MyNights == nil || r.Strategies == nil ||
		len(r.Nights) > 2 || len(r.MyNights) > 2 || len(r.Strategies) > 100 {
		return false
	}
	for _, n := range r.Nights {
		if !nightKeys[n.Key] || !c.text(n.Label, 160) {
			return false
		}
	}
	for _, key := range r.MyNights {
		if !nightKeys[key] {
			return false
		}
	}
	for _, s := range r.Strategies {
		if s.ID <= 0 || !nightKeys[s.Night] || !c.text(s.Boss, 640) || s.Boss == "" || !c.text(s.BossKey, 640) || s.BossKey == "" ||
			!c.optional(s.Summary, 1600) || !c.text(s.ConfirmedAt, 64) ||
			s.Phases == nil || len(s.Phases) > 8 || s.Cooldowns == nil || len(s.Cooldowns) > 40 {
			return false
		}
		for _, p := range s.Phases {
			if !c.text(p.Name, 240) || !c.list(p.Lines, 12, 800) {
				return false
			}
		}
		for _, d := range s.Cooldowns {
			if !c.text(d.When, 240) || !c.text(d.Player, 96) || !c.text(d.Ability, 240) || !c.optional(d.Note, 480) {
				return false
			}
		}
		check := s.PullCheck
		if !c.list(check.Buffs, 20, 320) || !c.list(check.Consumables, 20, 320) || check.Resistances == nil || len(check.Resistances) > len(schools) || !c.ids(check.ConsumableIDs, check.Consumables) {
			return false
		}
		for _, item := range check.Resistances {
			if !schools[item.School] || item.Min < 1 || item.Min > 500 {
				return false
			}
		}
		if check.MinDurability != nil && (*check.MinDurability < 1 || *check.MinDurability > 100) {
			return false
		}
	}
	return true
}

func strs(values []string) []any {
	out := make([]any, len(values))
	for i, value := range values {
		out[i] = value
	}
	return out
}

func optional(value *string) any {
	if value == nil {
		return nil
	}
	return *value
}

func (r *reply) value(generatedAt int64) map[string]any {
	nights := make([]any, len(r.Nights))
	for i, n := range r.Nights {
		nights[i] = map[string]any{"key": n.Key, "label": n.Label}
	}
	strategies := make([]any, len(r.Strategies))
	for i, s := range r.Strategies {
		phases := make([]any, len(s.Phases))
		for j, p := range s.Phases {
			phases[j] = map[string]any{"name": p.Name, "lines": strs(p.Lines)}
		}
		cooldowns := make([]any, len(s.Cooldowns))
		for j, d := range s.Cooldowns {
			cooldowns[j] = map[string]any{"when": d.When, "player": d.Player, "ability": d.Ability, "note": optional(d.Note)}
		}
		resistances := make([]any, len(s.PullCheck.Resistances))
		for j, item := range s.PullCheck.Resistances {
			resistances[j] = map[string]any{"school": item.School, "min": int64(item.Min)}
		}
		check := map[string]any{"buffs": strs(s.PullCheck.Buffs), "consumables": strs(s.PullCheck.Consumables), "resistances": resistances}
		if len(s.PullCheck.ConsumableIDs) > 0 {
			ids := make([]any, len(s.PullCheck.ConsumableIDs))
			for j, row := range s.PullCheck.ConsumableIDs {
				entry := map[string]any{"name": row.Name, "item_id": *row.ItemID}
				if row.AuraSpellID != nil {
					entry["aura_spell_id"] = *row.AuraSpellID
				}
				ids[j] = entry
			}
			check["consumable_ids"] = ids
		}
		if s.PullCheck.MinDurability != nil {
			check["min_durability_pct"] = int64(*s.PullCheck.MinDurability)
		}
		strategies[i] = map[string]any{
			"id": s.ID, "night": s.Night, "boss": s.Boss, "boss_key": s.BossKey, "summary": optional(s.Summary),
			"phases": phases, "cooldowns": cooldowns, "pull_check": check, "confirmed_at": s.ConfirmedAt,
		}
	}
	return map[string]any{
		"schema": int64(1), "revision": r.Revision, "generated_at": generatedAt,
		"nights": nights, "my_nights": strs(r.MyNights), "strategies": strategies,
	}
}

func parse(raw []byte) (reply, error) {
	var r reply
	if err := json.Unmarshal(raw, &r); err != nil {
		return reply{}, fmt.Errorf("%w: %v", errReply, err)
	}
	var c checker
	if !c.valid(&r) {
		return reply{}, errReply
	}
	return r, nil
}

// Validate checks a raw strategy reply against the contract without marshaling Lua output.
func Validate(raw []byte) error {
	_, err := parse(raw)
	return err
}

func jsonInt64(v any) (int64, bool) {
	switch x := v.(type) {
	case json.Number:
		n, err := strconv.ParseInt(string(x), 10, 64)
		return n, err == nil
	case int64:
		return x, true
	case int:
		return int64(x), true
	}
	return 0, false
}

func optStr(m map[string]any, key string) (string, bool, bool) {
	v, ok := m[key]
	if !ok || v == nil {
		return "", false, true
	}
	s, isStr := v.(string)
	return s, true, isStr
}

func optInt64(m map[string]any, key string) (int64, bool, bool) {
	v, ok := m[key]
	if !ok || v == nil {
		return 0, false, true
	}
	n, isInt := jsonInt64(v)
	return n, true, isInt
}

func (c *checker) checkList(v any, maxItems, maxBytes int) ([]any, bool) {
	items, ok := v.([]any)
	if !ok || items == nil || len(items) > maxItems {
		return nil, false
	}
	for _, elem := range items {
		s, isStr := elem.(string)
		if !isStr || !c.text(s, maxBytes) {
			return nil, false
		}
	}
	return items, true
}

func (c *checker) checkOptStr(m map[string]any, key string, maxBytes int) bool {
	s, present, ok := optStr(m, key)
	if !ok {
		return false
	}
	if !present {
		return true
	}
	return c.text(s, maxBytes)
}

func (c *checker) checkFieldStr(m map[string]any, key string, maxBytes int, nonEmpty bool) bool {
	s, _, ok := optStr(m, key)
	if !ok || (nonEmpty && s == "") {
		return false
	}
	return c.text(s, maxBytes)
}

// ValidateValue checks a decoded JSON object against the strategy contract without re-decoding raw bytes.
func ValidateValue(value map[string]any) error {
	var c checker
	schema, _, ok := optInt64(value, "schema")
	if !ok || schema != 1 {
		return errReply
	}
	rev, _, ok := optStr(value, "revision")
	if !ok || !ascii.PrefixedLowerHex(rev, "s1-", 64) {
		return errReply
	}
	nights, ok := value["nights"].([]any)
	if !ok || nights == nil || len(nights) > 2 {
		return errReply
	}
	myNights, ok := value["my_nights"].([]any)
	if !ok || myNights == nil || len(myNights) > 2 {
		return errReply
	}
	strategies, ok := value["strategies"].([]any)
	if !ok || strategies == nil || len(strategies) > 100 {
		return errReply
	}
	for _, nv := range nights {
		n, ok := nv.(map[string]any)
		if !ok {
			return errReply
		}
		key, _, keyOK := optStr(n, "key")
		if !keyOK || !nightKeys[key] || !c.checkFieldStr(n, "label", 160, false) {
			return errReply
		}
	}
	for _, mv := range myNights {
		key, ok := mv.(string)
		if !ok || !nightKeys[key] {
			return errReply
		}
	}
	for _, sv := range strategies {
		s, ok := sv.(map[string]any)
		if !ok {
			return errReply
		}
		id, _, idOK := optInt64(s, "id")
		nightKey, _, nightOK := optStr(s, "night")
		if !idOK || id <= 0 || !nightOK || !nightKeys[nightKey] ||
			!c.checkFieldStr(s, "boss", 640, true) || !c.checkFieldStr(s, "boss_key", 640, true) ||
			!c.checkOptStr(s, "summary", 1600) || !c.checkFieldStr(s, "confirmed_at", 64, false) {
			return errReply
		}
		phases, ok := s["phases"].([]any)
		if !ok || phases == nil || len(phases) > 8 {
			return errReply
		}
		cooldowns, ok := s["cooldowns"].([]any)
		if !ok || cooldowns == nil || len(cooldowns) > 40 {
			return errReply
		}
		for _, pv := range phases {
			p, ok := pv.(map[string]any)
			if !ok {
				return errReply
			}
			if !c.checkFieldStr(p, "name", 240, false) {
				return errReply
			}
			if _, ok := c.checkList(p["lines"], 12, 800); !ok {
				return errReply
			}
		}
		for _, dv := range cooldowns {
			d, ok := dv.(map[string]any)
			if !ok {
				return errReply
			}
			if !c.checkFieldStr(d, "when", 240, false) || !c.checkFieldStr(d, "player", 96, false) ||
				!c.checkFieldStr(d, "ability", 240, false) || !c.checkOptStr(d, "note", 480) {
				return errReply
			}
		}
		check, ok := s["pull_check"].(map[string]any)
		if !ok {
			return errReply
		}
		if _, ok := c.checkList(check["buffs"], 20, 320); !ok {
			return errReply
		}
		consumables, ok := c.checkList(check["consumables"], 20, 320)
		if !ok {
			return errReply
		}
		resistances, ok := check["resistances"].([]any)
		if !ok || resistances == nil || len(resistances) > len(schools) {
			return errReply
		}
		if rawIDs, present := check["consumable_ids"]; present && rawIDs != nil {
			ids, ok := rawIDs.([]any)
			if !ok || len(ids) > len(consumables) {
				return errReply
			}
			if len(ids) > 0 {
				known := make(map[string]bool, len(consumables))
				for _, cv := range consumables {
					known[cv.(string)] = true
				}
				for _, iv := range ids {
					row, ok := iv.(map[string]any)
					if !ok {
						return errReply
					}
					name, _, nameOK := optStr(row, "name")
					itemID, itemPresent, itemOK := optInt64(row, "item_id")
					auraID, auraPresent, auraOK := optInt64(row, "aura_spell_id")
					if !nameOK || !known[name] || !itemPresent || !itemOK || itemID < 1 || itemID > math.MaxInt32 ||
						!auraOK || (auraPresent && (auraID < 1 || auraID > math.MaxInt32)) {
						return errReply
					}
					delete(known, name)
				}
			}
		}
		for _, rv := range resistances {
			item, ok := rv.(map[string]any)
			if !ok {
				return errReply
			}
			school, _, schoolOK := optStr(item, "school")
			minRes, _, minOK := optInt64(item, "min")
			if !schoolOK || !schools[school] || !minOK || minRes < 1 || minRes > 500 {
				return errReply
			}
		}
		if dur, present, ok := optInt64(check, "min_durability_pct"); !ok || (present && (dur < 1 || dur > 100)) {
			return errReply
		}
	}
	return nil
}

// Render checks the reply of the server and returns the text of StrategyData.lua.
func Render(raw []byte, now time.Time) ([]byte, error) {
	r, err := parse(raw)
	if err != nil {
		return nil, err
	}
	file, err := lua.Marshal(Assignment, r.value(now.Unix()))
	if err != nil {
		return nil, err
	}
	if len(file) > MaxFile {
		return nil, errors.New("the strategy file is too large")
	}
	return file, nil
}

func skipGeneratedLines(s []byte, i int) int {
	const prefix = `  ["generated_at"] = `
	for i < len(s) {
		rem := s[i:]
		if len(rem) < len(prefix)+3 || string(rem[:len(prefix)]) != prefix {
			break
		}
		j := len(prefix)
		for j < len(rem) && rem[j] >= '0' && rem[j] <= '9' {
			j++
		}
		if j == len(prefix) || j+1 >= len(rem) || rem[j] != ',' || rem[j+1] != '\n' {
			break
		}
		i += j + 2
	}
	return i
}

// SameStrategies reports whether two written files hold the same data. Only the download time may differ, so a file that
// an older installer wrote without the consumable IDs does not pass for the current one.
func SameStrategies(a, b []byte) bool {
	ia, ib := 0, 0
	for {
		ia = skipGeneratedLines(a, ia)
		ib = skipGeneratedLines(b, ib)
		if ia == len(a) || ib == len(b) {
			return ia == len(a) && ib == len(b)
		}
		na := bytes.IndexByte(a[ia:], '\n')
		nb := bytes.IndexByte(b[ib:], '\n')
		var endA, endB int
		if na < 0 {
			endA = len(a)
		} else {
			endA = ia + na + 1
		}
		if nb < 0 {
			endB = len(b)
		} else {
			endB = ib + nb + 1
		}
		if !bytes.Equal(a[ia:endA], b[ib:endB]) {
			return false
		}
		ia, ib = endA, endB
	}
}
