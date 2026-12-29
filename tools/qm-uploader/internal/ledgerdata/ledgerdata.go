// Package ledgerdata turns the loot lists reply of the server into LedgerData.lua. The file holds what every
// member may read: the three loot lists of the season and its awards. The writer copies only the fields that
// the contract names, so a field that the server adds later (or a private one) never reaches the game. The
// server doubles each "|" sign of each text. This package checks it again, and writes every string with the
// safe Lua writer, so a name cannot carry a WoW escape sequence and cannot add Lua code.
package ledgerdata

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"tigerteam.gg/qm-uploader/internal/ascii"
	"tigerteam.gg/qm-uploader/internal/lua"
)

const (
	// Assignment is the global that the addon reads. It is not Data.lua's global: a valid Data.lua turns raider mode off.
	Assignment = "TigerQuartermasterLedgerData"
	// File is the name of the generated file in the addon folder.
	File = "LedgerData.lua"
	// MaxFile is the largest file that the writers produce. A reply of the most rows, awards and claimants that the
	// checks allow stays under it.
	MaxFile = 16 * 1024 * 1024

	maxRows      = 500
	maxAwards    = 600
	maxClaimants = 60
	maxStrings   = 120_000
	// maxExact is the largest whole number that a Lua number holds exactly. The addon compares an id with ==, so an id above it
	// would read back as another id.
	maxExact = 1 << 53
)

var (
	errReply = errors.New("invalid loot lists reply")

	ledgerNames = []string{"ordinary", "prized", "offspec"}
	kinds       = map[string]bool{"need": true, "offspec": true, "prized": true, "assigned": true, "chain": true, "free": true}
	ledgerSet   = map[string]bool{"ordinary": true, "prized": true, "offspec": true}
	groups      = map[string]bool{"main": true, "offspec": true, "qualified main": true, "recruit main": true, "qualified offspec": true, "recruit offspec": true}
	claims      = map[string]bool{"main": true, "offspec": true, "pass": true}
)

type row struct {
	MemberID    string   `json:"member_id"`
	Position    int      `json:"position"`
	Name        string   `json:"name"`
	Class       *string  `json:"class"`
	DisplayName string   `json:"display_name"`
	Credit      string   `json:"credit"`
	CreditDec   *float64 `json:"credit_dec"`
	Turn        int      `json:"turn"`
	Wins        *int     `json:"wins"`
	Qualified   *bool    `json:"qualified"`
	New         *bool    `json:"new"`
}

type claimant struct {
	MemberID     string  `json:"member_id"`
	Name         string  `json:"name"`
	Claim        string  `json:"claim"`
	InGroup      *bool   `json:"in_group"`
	CreditBefore *string `json:"credit_before"`
	TurnBefore   *int    `json:"turn_before"`
	Reason       string  `json:"reason"`
}

type award struct {
	ID          int64      `json:"id"`
	At          int64      `json:"at"`
	Raid        string     `json:"raid"`
	Boss        string     `json:"boss"`
	ItemID      *int64     `json:"item_id"`
	ItemName    string     `json:"item_name"`
	Quality     *int       `json:"quality"`
	WinnerID    *string    `json:"winner_id"`
	Winner      string     `json:"winner"`
	WinnerClass *string    `json:"winner_class"`
	Kind        string     `json:"kind"`
	Ledger      *string    `json:"ledger"`
	Group       *string    `json:"group"`
	N           int        `json:"n"`
	Change      *string    `json:"change"`
	ChangeDec   *float64   `json:"change_dec"`
	Reason      string     `json:"reason"`
	Claimants   []claimant `json:"claimants"`
}

type season struct {
	Name string `json:"name"`
}

type reply struct {
	Schema      int              `json:"schema"`
	Revision    string           `json:"revision"`
	You         *string          `json:"you"`
	Season      *season          `json:"season"`
	PrizedItems int              `json:"prized_items"`
	Ledgers     map[string][]row `json:"ledgers"`
	Awards      []award          `json:"awards"`
	AwardsTotal int              `json:"awards_total"`
}

// checker counts the strings, so a reply cannot be larger than the addon accepts.
type checker struct{ strings int }

// text accepts a text that holds only doubled "|" signs. It turns each control character, such as the line break of
// a raid title, into a space, so the written Lua has no line break inside a string.
func (c *checker) text(value *string, maxBytes int) bool {
	c.strings++
	if c.strings > maxStrings || len(*value) > maxBytes {
		return false
	}
	if strings.ContainsFunc(*value, unicode.IsControl) {
		*value = strings.Map(func(r rune) rune {
			if unicode.IsControl(r) {
				return ' '
			}
			return r
		}, *value)
	}
	return !lua.HasLonePipe(*value)
}

func (c *checker) optional(value *string, maxBytes int) bool {
	return value == nil || c.text(value, maxBytes)
}

// credit accepts an exact fraction of any length up to 80 characters. The sum of many 1/n grows past 9 digits.
func credit(value string) bool {
	return len(value) <= 80 && ascii.Credit(value)
}

func inSet(value *string, set map[string]bool) bool {
	return value == nil || set[*value]
}

func finite(value float64) bool {
	return math.Abs(value) <= 1e6
}

// The byte limits are twice the character limits of the server, because "|" can double.
func (c *checker) valid(r *reply) bool {
	if r.Schema != 1 || !ascii.PrefixedLowerHex(r.Revision, "l1-", 64) || !c.optional(r.You, 64) || r.Awards == nil || len(r.Awards) > maxAwards ||
		r.PrizedItems < 0 || r.PrizedItems > 100_000 || r.AwardsTotal < len(r.Awards) || r.AwardsTotal > 10_000_000 || len(r.Ledgers) != len(ledgerNames) {
		return false
	}
	if r.Season != nil && (r.Season.Name == "" || !c.text(&r.Season.Name, 320)) {
		return false
	}
	for _, ledger := range ledgerNames {
		rows, found := r.Ledgers[ledger]
		if !found || rows == nil || len(rows) > maxRows {
			return false
		}
		for i := range rows {
			item := &rows[i]
			if !c.text(&item.MemberID, 64) || item.MemberID == "" || !c.text(&item.Name, 160) || item.Name == "" || !c.text(&item.DisplayName, 320) ||
				!c.optional(item.Class, 40) || item.Position < 1 || item.Position > maxRows || item.Turn < 1 || item.Turn > maxRows ||
				item.Wins == nil || *item.Wins < 0 || *item.Wins > 100_000 || !credit(item.Credit) ||
				item.CreditDec == nil || !finite(*item.CreditDec) || item.Qualified == nil || item.New == nil {
				return false
			}
		}
	}
	for i := range r.Awards {
		a := &r.Awards[i]
		if a.ID <= 0 || a.ID > maxExact || a.At < 0 || a.At > maxExact || !c.text(&a.Raid, 640) || !c.text(&a.Boss, 320) || !c.text(&a.ItemName, 640) || a.ItemName == "" ||
			(a.ItemID != nil && (*a.ItemID < 0 || *a.ItemID > maxExact)) || (a.Quality != nil && (*a.Quality < 0 || *a.Quality > 7)) ||
			!c.optional(a.WinnerID, 64) || !c.text(&a.Winner, 160) || !c.optional(a.WinnerClass, 40) || !kinds[a.Kind] || !inSet(a.Ledger, ledgerSet) ||
			!inSet(a.Group, groups) || a.N < 0 || a.N > 1000 || (a.Change != nil && !credit(*a.Change)) ||
			(a.ChangeDec != nil && !finite(*a.ChangeDec)) || !c.text(&a.Reason, 1200) || a.Claimants == nil || len(a.Claimants) > maxClaimants {
			return false
		}
		for j := range a.Claimants {
			k := &a.Claimants[j]
			if !c.text(&k.MemberID, 64) || !c.text(&k.Name, 160) || !claims[k.Claim] || k.InGroup == nil || (k.CreditBefore != nil && !credit(*k.CreditBefore)) ||
				(k.TurnBefore != nil && (*k.TurnBefore < 0 || *k.TurnBefore > 1_000_000)) || !c.text(&k.Reason, 1200) {
				return false
			}
		}
	}
	return true
}

func optionalString(value *string) any {
	if value == nil {
		return nil
	}
	return *value
}

func optionalInt(value *int) any {
	if value == nil {
		return nil
	}
	return int64(*value)
}

func optionalFloat(value *float64) any {
	if value == nil {
		return nil
	}
	return *value
}

func (r *reply) value(generatedAt int64) map[string]any {
	ledgers := map[string]any{}
	for _, name := range ledgerNames {
		rows := make([]any, len(r.Ledgers[name]))
		for i, item := range r.Ledgers[name] {
			rows[i] = map[string]any{
				"member_id": item.MemberID, "position": int64(item.Position), "name": item.Name, "class": optionalString(item.Class),
				"display_name": item.DisplayName, "credit": item.Credit, "credit_dec": *item.CreditDec, "turn": int64(item.Turn),
				"wins": int64(*item.Wins), "qualified": *item.Qualified, "new": *item.New,
			}
		}
		ledgers[name] = rows
	}
	awards := make([]any, len(r.Awards))
	for i, a := range r.Awards {
		claimants := make([]any, len(a.Claimants))
		for j, k := range a.Claimants {
			claimants[j] = map[string]any{
				"member_id": k.MemberID, "name": k.Name, "claim": k.Claim, "in_group": *k.InGroup,
				"credit_before": optionalString(k.CreditBefore), "turn_before": optionalInt(k.TurnBefore), "reason": k.Reason,
			}
		}
		var itemID any
		if a.ItemID != nil {
			itemID = *a.ItemID
		}
		awards[i] = map[string]any{
			"id": a.ID, "at": a.At, "raid": a.Raid, "boss": a.Boss, "item_id": itemID, "item_name": a.ItemName, "quality": optionalInt(a.Quality),
			"winner_id": optionalString(a.WinnerID), "winner": a.Winner, "winner_class": optionalString(a.WinnerClass), "kind": a.Kind,
			"ledger": optionalString(a.Ledger), "group": optionalString(a.Group), "n": int64(a.N), "change": optionalString(a.Change),
			"change_dec": optionalFloat(a.ChangeDec), "reason": a.Reason, "claimants": claimants,
		}
	}
	var seasonValue any
	if r.Season != nil {
		seasonValue = map[string]any{"name": r.Season.Name}
	}
	return map[string]any{
		"schema": int64(1), "revision": r.Revision, "generated_at": generatedAt, "you": optionalString(r.You), "season": seasonValue,
		"prized_items": int64(r.PrizedItems), "ledgers": ledgers, "awards": awards, "awards_total": int64(r.AwardsTotal),
	}
}

func parse(raw []byte) (reply, error) {
	if !utf8.Valid(raw) {
		return reply{}, errReply
	}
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

// Validate checks a raw ledger reply against the contract without marshaling Lua output.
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

func jsonFloat64(v any) (float64, bool) {
	switch x := v.(type) {
	case json.Number:
		f, err := strconv.ParseFloat(string(x), 64)
		return f, err == nil
	case float64:
		return x, true
	case int64:
		return float64(x), true
	case int:
		return float64(x), true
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

func (c *checker) checkStr(s string, maxBytes int) bool {
	c.strings++
	if c.strings > maxStrings || len(s) > maxBytes || !utf8.ValidString(s) {
		return false
	}
	return !lua.HasLonePipe(s)
}

func (c *checker) checkOptStr(m map[string]any, key string, maxBytes int) bool {
	s, present, ok := optStr(m, key)
	if !ok {
		return false
	}
	if !present {
		return true
	}
	return c.checkStr(s, maxBytes)
}

func (c *checker) checkFieldStr(m map[string]any, key string, maxBytes int, nonEmpty bool) bool {
	s, _, ok := optStr(m, key)
	if !ok || (nonEmpty && s == "") {
		return false
	}
	return c.checkStr(s, maxBytes)
}

func optInt64(m map[string]any, key string) (int64, bool, bool) {
	v, ok := m[key]
	if !ok || v == nil {
		return 0, false, true
	}
	n, isInt := jsonInt64(v)
	return n, true, isInt
}

// ValidateValue checks a decoded JSON object against the ledger contract without re-decoding raw bytes.
func ValidateValue(value map[string]any) error {
	var c checker
	schema, _, ok := optInt64(value, "schema")
	if !ok || schema != 1 {
		return errReply
	}
	rev, _, ok := optStr(value, "revision")
	if !ok || !ascii.PrefixedLowerHex(rev, "l1-", 64) {
		return errReply
	}
	if !c.checkOptStr(value, "you", 64) {
		return errReply
	}
	awards, ok := value["awards"].([]any)
	if !ok || awards == nil || len(awards) > maxAwards {
		return errReply
	}
	prizedItems, _, ok := optInt64(value, "prized_items")
	if !ok || prizedItems < 0 || prizedItems > 100_000 {
		return errReply
	}
	awardsTotal, _, ok := optInt64(value, "awards_total")
	if !ok || awardsTotal < int64(len(awards)) || awardsTotal > 10_000_000 {
		return errReply
	}
	ledgers, ok := value["ledgers"].(map[string]any)
	if !ok || len(ledgers) != len(ledgerNames) {
		return errReply
	}
	if seasonVal, present := value["season"]; present && seasonVal != nil {
		seasonObj, ok := seasonVal.(map[string]any)
		if !ok {
			return errReply
		}
		if !c.checkFieldStr(seasonObj, "name", 320, true) {
			return errReply
		}
	}
	for _, ledger := range ledgerNames {
		rawRows, found := ledgers[ledger]
		if !found {
			return errReply
		}
		rows, ok := rawRows.([]any)
		if !ok || rows == nil || len(rows) > maxRows {
			return errReply
		}
		for _, itemVal := range rows {
			item, ok := itemVal.(map[string]any)
			if !ok {
				return errReply
			}
			if !c.checkFieldStr(item, "member_id", 64, true) || !c.checkFieldStr(item, "name", 160, true) ||
				!c.checkFieldStr(item, "display_name", 320, false) || !c.checkOptStr(item, "class", 40) {
				return errReply
			}
			pos, _, posOK := optInt64(item, "position")
			turn, _, turnOK := optInt64(item, "turn")
			wins, winsPresent, winsOK := optInt64(item, "wins")
			cred, _, credOK := optStr(item, "credit")
			credDecVal, credDecPresent := item["credit_dec"]
			credDec, credDecOK := jsonFloat64(credDecVal)
			_, qualOK := item["qualified"].(bool)
			_, newOK := item["new"].(bool)
			if !posOK || pos < 1 || pos > maxRows || !turnOK || turn < 1 || turn > maxRows ||
				!winsPresent || !winsOK || wins < 0 || wins > 100_000 ||
				!credOK || !credit(cred) || !credDecPresent || !credDecOK || !finite(credDec) || !qualOK || !newOK {
				return errReply
			}
		}
	}
	for _, awardVal := range awards {
		a, ok := awardVal.(map[string]any)
		if !ok {
			return errReply
		}
		id, _, idOK := optInt64(a, "id")
		at, _, atOK := optInt64(a, "at")
		if !idOK || id <= 0 || id > maxExact || !atOK || at < 0 || at > maxExact ||
			!c.checkFieldStr(a, "raid", 640, false) || !c.checkFieldStr(a, "boss", 320, false) ||
			!c.checkFieldStr(a, "item_name", 640, true) {
			return errReply
		}
		if itemID, present, ok := optInt64(a, "item_id"); !ok || (present && (itemID < 0 || itemID > maxExact)) {
			return errReply
		}
		if quality, present, ok := optInt64(a, "quality"); !ok || (present && (quality < 0 || quality > 7)) {
			return errReply
		}
		if !c.checkOptStr(a, "winner_id", 64) || !c.checkFieldStr(a, "winner", 160, false) || !c.checkOptStr(a, "winner_class", 40) {
			return errReply
		}
		kind, _, kindOK := optStr(a, "kind")
		if !kindOK || !kinds[kind] {
			return errReply
		}
		if ledger, present, ok := optStr(a, "ledger"); !ok || (present && !ledgerSet[ledger]) {
			return errReply
		}
		if group, present, ok := optStr(a, "group"); !ok || (present && !groups[group]) {
			return errReply
		}
		n, _, nOK := optInt64(a, "n")
		if !nOK || n < 0 || n > 1000 {
			return errReply
		}
		if change, present, ok := optStr(a, "change"); !ok || (present && !credit(change)) {
			return errReply
		}
		if cdVal, present := a["change_dec"]; present && cdVal != nil {
			cd, ok := jsonFloat64(cdVal)
			if !ok || !finite(cd) {
				return errReply
			}
		}
		if !c.checkFieldStr(a, "reason", 1200, false) {
			return errReply
		}
		claimants, ok := a["claimants"].([]any)
		if !ok || claimants == nil || len(claimants) > maxClaimants {
			return errReply
		}
		for _, clVal := range claimants {
			k, ok := clVal.(map[string]any)
			if !ok {
				return errReply
			}
			claim, _, claimOK := optStr(k, "claim")
			_, inGroupOK := k["in_group"].(bool)
			if !c.checkFieldStr(k, "member_id", 64, false) || !c.checkFieldStr(k, "name", 160, false) ||
				!claimOK || !claims[claim] || !inGroupOK {
				return errReply
			}
			if cb, present, ok := optStr(k, "credit_before"); !ok || (present && !credit(cb)) {
				return errReply
			}
			if tb, present, ok := optInt64(k, "turn_before"); !ok || (present && (tb < 0 || tb > 1_000_000)) {
				return errReply
			}
			if !c.checkFieldStr(k, "reason", 1200, false) {
				return errReply
			}
		}
	}
	return nil
}

// Render checks the reply of the server and returns the revision and the text of LedgerData.lua. generated_at is
// the time of the check: it is when this PC last knew the lists, and the addon shows its age.
func Render(raw []byte, now time.Time) (revision string, file []byte, err error) {
	r, err := parse(raw)
	if err != nil {
		return "", nil, err
	}
	file, err = lua.Marshal(Assignment, r.value(now.Unix()))
	if err != nil {
		return "", nil, err
	}
	if len(file) > MaxFile {
		return "", nil, errors.New("the loot lists file is too large")
	}
	return r.Revision, file, nil
}

// FileRevision is the revision that a written LedgerData.lua holds, or "" when it holds none.
func FileRevision(file []byte) string {
	match := ascii.LineField(file, `  ["revision"] = "`, `",`, func(b []byte) bool {
		return ascii.PrefixedLowerHex(string(b), "l1-", 64)
	})
	if match == nil {
		return ""
	}
	return string(match)
}

// FileGeneratedAt is the time stamp of a written LedgerData.lua, or the zero time when it holds none.
func FileGeneratedAt(file []byte) time.Time {
	match := ascii.LineField(file, `  ["generated_at"] = `, `,`, func(b []byte) bool {
		return ascii.DigitsBytes(b, 1, 12)
	})
	if match == nil {
		return time.Time{}
	}
	seconds, err := strconv.ParseInt(string(match), 10, 64)
	if err != nil {
		return time.Time{}
	}
	return time.Unix(seconds, 0)
}
