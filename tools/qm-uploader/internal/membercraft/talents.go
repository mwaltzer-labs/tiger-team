package membercraft

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"tigerteam.gg/qm-uploader/internal/lua"
)

const (
	maxTalentGroups = 2
	maxTalentTrees  = 3
	maxTalentPoints = 70
	maxTalentRows   = 64
)

var talentClasses = map[string]bool{
	"warrior": true, "paladin": true, "hunter": true, "rogue": true, "priest": true,
	"shaman": true, "mage": true, "warlock": true, "druid": true,
}

func validTalentName(s string) bool {
	if s == "" || !utf8.ValidString(s) {
		return false
	}
	count := 0
	for i, r := range s {
		count++
		if count > 32 {
			return false
		}
		if unicode.IsLetter(r) || unicode.Is(unicode.M, r) {
			continue
		}
		if i > 0 && (r == ' ' || r == '\'' || r == '-') {
			continue
		}
		return false
	}
	return true
}

type talentTree struct {
	Name   string `json:"name"`
	Points int64  `json:"points"`
}

type talentGroup struct {
	Group int64        `json:"group"`
	Trees []talentTree `json:"trees"`
}

// talentOperation is one row of the talent sync (addon/SYNC.md, "Talent sync").
type talentOperation struct {
	Character   string        `json:"character"`
	Class       string        `json:"class"`
	At          int64         `json:"scanned_at"`
	ActiveGroup int64         `json:"active_group"`
	Groups      []talentGroup `json:"groups"`
}

// readTalents reads version 2 rows from talents.own for confirmed guild members only.
// It checks guild membership before it decodes a row, so an unconfirmed row does not leave a problem or use the row limit.
func readTalents(span lua.Span, members guildMembership) []Observation {
	fields := span.Fields()
	if v, ok := fields["v"].Integer(); !ok || v != 2 {
		return nil
	}
	return readObservations(fields["own"], members, "talents", maxTalentRows, decodeTalents)
}

func readObservations[T any](own lua.Span, members guildMembership, kind string, limit int, decode func(string, map[any]lua.Span) (T, bool)) []Observation {
	var out []Observation
	for key, row := range own.Fields() {
		owner, _, ok := members.ownerKey(key)
		if len(out) >= limit || !ok {
			continue
		}
		ob := Observation{Slot: Slot{Owner: owner, Op: kind}}
		fields := row.Fields()
		op, valid := decode(owner, fields)
		ob.At = savedTime(fields)
		if !valid {
			ob.Problem = "invalid_content"
			ob.Hash = problemHash(row)
			out = append(out, ob)
			continue
		}
		ob.Raw, _ = json.Marshal(op)
		ob.Hash = fmt.Sprintf("%x", sha256.Sum256(ob.Raw))[:8]
		out = append(out, ob)
	}
	return out
}

func savedTime(fields map[any]lua.Span) int64 {
	at, _ := fields["scanned_at"].Integer()
	if !validTime(at) {
		return 0
	}
	return at
}

// problemHash tells one broken row from the next broken row, so a corrected row is read again.
func problemHash(row lua.Span) string {
	fields := row.Fields()
	text := ""
	for _, field := range []string{"class", "active_group", "scanned_at"} {
		if value, ok := fields[field].String(); ok {
			text += value
		} else if n, ok := fields[field].Integer(); ok {
			text += strconv.FormatInt(n, 10)
		}
		text += "|"
	}
	text += strconv.Itoa(len(fields["groups"].Fields()))
	return fmt.Sprintf("%x", sha256.Sum256([]byte(text)))[:8]
}

func decodeTalents(owner string, fields map[any]lua.Span) (talentOperation, bool) {
	character, _ := fields["character"].String()
	name, _, _ := strings.Cut(character, "-")
	class, _ := fields["class"].String()
	at, _ := fields["scanned_at"].Integer()
	active, activeOK := fields["active_group"].Integer()
	op := talentOperation{Character: name, Class: class, At: at, ActiveGroup: active}
	groups := fields["groups"].Fields()
	if !validText(character, 48) || fold(character) != owner || !talentClasses[class] || !validTime(at) ||
		!activeOK || len(groups) < 1 || len(groups) > maxTalentGroups {
		return op, false
	}
	for number := 1; number <= len(groups); number++ {
		row := groups[lua.Number(strconv.Itoa(number))].Fields()
		if saved, ok := row["group"].Integer(); !ok || saved != int64(number) {
			return op, false
		}
		entries := row["trees"].Fields()
		if len(entries) < 1 || len(entries) > maxTalentTrees {
			return op, false
		}
		group := talentGroup{Group: int64(number)}
		seen := map[string]bool{}
		for i := 1; i <= len(entries); i++ {
			tree := entries[lua.Number(strconv.Itoa(i))].Fields()
			treeName, nameOK := tree["name"].String()
			points, pointsOK := tree["points"].Integer()
			if !nameOK || !validTalentName(treeName) || seen[treeName] || !pointsOK || points < 0 || points > maxTalentPoints {
				return op, false
			}
			seen[treeName] = true
			group.Trees = append(group.Trees, talentTree{Name: treeName, Points: points})
		}
		op.Groups = append(op.Groups, group)
	}
	return op, active >= 1 && active <= int64(len(op.Groups))
}
