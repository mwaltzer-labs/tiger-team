// Package membercraft reads shared observations and checks downloaded craft data.
package membercraft

import (
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/lua"
)

const guildName = "Tiger Team"

var (
	installID   = regexp.MustCompile(`^[a-zA-Z0-9_-]{16,128}$`)
	hashText    = regexp.MustCompile(`^[0-9a-f]{8}$`)
	professions = map[string]bool{
		"alchemy": true, "blacksmithing": true, "enchanting": true, "engineering": true,
		"herbalism": true, "leatherworking": true, "mining": true, "skinning": true, "tailoring": true,
		"cooking": true, "first_aid": true, "fishing": true,
	}
)

func fold(text string) string {
	return strings.Map(func(r rune) rune {
		// Match Crafts.identity in Crafts.lua, including Latin-1 capitals.
		if r >= 'A' && r <= 'Z' || r >= 'À' && r <= 'Þ' && r != '×' {
			return r + ('a' - 'A')
		}
		return r
	}, text)
}

// Slot identifies one observation for a character and profession.
type Slot struct {
	Owner      string
	Profession string
	Op         string
}

func (s Slot) Key() string { return s.Owner + "\t" + s.Profession + "\t" + s.Op }

// Observation carries the wire operation and the identity needed to track its result.
type Observation struct {
	Slot
	At      int64
	Hash    string
	Raw     json.RawMessage
	Problem string
}

type Source struct {
	InstallID    string
	Observations []Observation
}

type operation struct {
	Op         string    `json:"op"`
	Character  string    `json:"character"`
	Profession string    `json:"profession"`
	At         int64     `json:"scanned_at"`
	Hash       string    `json:"hash"`
	Skill      *int64    `json:"skill,omitempty"`
	MaxSkill   *int64    `json:"max_skill,omitempty"`
	Recipes    *[]recipe `json:"recipes,omitempty"`
}

type recipe struct {
	Name     string    `json:"recipe_name"`
	Item     string    `json:"item_name,omitempty"`
	ItemID   int64     `json:"item_id,omitempty"`
	RecipeID int64     `json:"recipe_id,omitempty"`
	Category string    `json:"category,omitempty"`
	Reagents []reagent `json:"reagents,omitempty"`
}

// reagent is one required material of a recipe, as the addon read it in the game. It is optional and not part of the hash.
type reagent struct {
	ItemID int64  `json:"item_id,omitempty"`
	Name   string `json:"name"`
	Count  int64  `json:"count"`
}

const (
	maxReagents     = 12
	maxReagentCount = 100
)

// readReagents reads crafts.reagents: the reagents of each recipe ID, kept once for the account. A bad row is skipped.
func readReagents(span lua.Span) map[int64][]reagent {
	out := map[int64][]reagent{}
	for key, value := range span.Fields() {
		number, ok := key.(lua.Number)
		if !ok {
			continue
		}
		id, err := strconv.ParseInt(string(number), 10, 64)
		if err != nil || id < 1 || id > 2147483647 {
			continue
		}
		rows := value.Fields()
		if len(rows) == 0 || len(rows) > maxReagents {
			continue
		}
		list := make([]reagent, len(rows))
		valid := true
		for i := range list {
			fields := rows[lua.Number(strconv.Itoa(i+1))].Fields()
			name, nameOK := fields["name"].String()
			count, countOK := fields["count"].Integer()
			if !nameOK || name == "" || !validText(name, 120) || !countOK || count < 1 || count > maxReagentCount {
				valid = false
				break
			}
			list[i] = reagent{Name: name, Count: count}
			if item := fields["item_id"]; !item.IsNil() {
				n, ok := item.Integer()
				if !ok || n < 1 || n > 2147483647 {
					valid = false
					break
				}
				list[i].ItemID = n
			}
		}
		if valid {
			out[id] = list
		}
	}
	return out
}

type guildMembership map[any]lua.Span

func (m guildMembership) ownerKey(key any) (owner, realm string, ok bool) {
	owner, ok = key.(string)
	if !ok {
		return "", "", false
	}
	name, realm, hasRealm := strings.Cut(owner, "-")
	if !hasRealm || name == "" || realm == "" || strings.ContainsAny(realm, " \t\r\n:") ||
		!validText(owner, 48) || fold(owner) != owner {
		return "", "", false
	}
	return owner, realm, m[owner].IsTrue()
}

// Character resolves the saved name and optional realm. A valid name without
// a match can identify a previous share, but cannot authorize a new upload.
func (m guildMembership) Character(name string, realm lua.Span) (string, bool) {
	if name == "" || strings.Contains(name, "-") || !validText(name, 48) {
		return "", false
	}
	name = fold(name)
	if !realm.IsNil() {
		r, ok := realm.String()
		if !ok {
			return "", false
		}
		owner, _, member := m.ownerKey(name + "-" + fold(strings.ReplaceAll(r, " ", "")))
		return owner, member
	}
	match := ""
	for key := range m {
		owner, _, member := m.ownerKey(key)
		if !member || !strings.HasPrefix(owner, name+"-") {
			continue
		}
		if match != "" {
			return "", false
		}
		match = owner
	}
	if match == "" {
		return name, false
	}
	return match, true
}

// ReadGuildMembership checks the version and guild of the saved roster.
func ReadGuildMembership(span lua.Span) guildMembership {
	fields := span.Fields()
	if v, ok := fields["v"].Integer(); !ok || v != 1 {
		return nil
	}
	if guild, ok := fields["guild"].String(); !ok || guild != guildName {
		return nil
	}
	return fields["members"].Fields()
}

// Read indexes the save first. It decodes talent, gear and craft records only for confirmed guild members.
func Read(src []byte) (Source, error) {
	root, err := lua.Root(src, "TigerQuartermasterDB")
	if err != nil {
		return Source{}, err
	}
	return Decode(root)
}

// Decode reads the source from the fields of TigerQuartermasterDB that lua.Root indexed.
func Decode(root map[any]lua.Span) (Source, error) {
	id, _ := root["install_id"].String()
	if !installID.MatchString(id) {
		return Source{}, errors.New("the saved addon data has no valid install ID")
	}
	out := Source{InstallID: id}
	members := ReadGuildMembership(root["guild_sync"])
	if len(members) == 0 {
		return out, nil
	}
	out.Observations = append(readTalents(root["talents"], members), readGear(root["gear"], members)...)
	crafts := root["crafts"].Fields()
	if v, _ := crafts["v"].Integer(); v != 1 {
		return out, nil
	}
	var guilds map[any]lua.Span
	var reagents map[int64][]reagent
	byGuild := map[string]map[any]lua.Span{}

	for key, span := range crafts["own"].Fields() {
		owner, realm, ok := members.ownerKey(key)
		if !ok {
			continue
		}

		guild := realm + ":" + fold(guildName)
		fields := span.Fields()
		withdrawals := fields["withdrawals"].Fields()[guild].Fields()
		removals := map[string]Observation{}
		for key, value := range withdrawals {
			profession, _ := key.(string)
			if ob, ok := readObservation(owner, profession, "remove", value); ok {
				removals[profession] = ob
			}
		}
		var shared map[any]lua.Span
		if fields["share_crafts"].IsTrue() {
			shared = fields["shared"].Fields()[guild].Fields()
		}
		if len(shared) > 0 {
			if guilds == nil {
				guilds = crafts["guilds"].Fields()
			}
			owners, indexed := byGuild[guild]
			if !indexed {
				owners = guilds[guild].Fields()
				byGuild[guild] = owners
			}
			published := owners[owner].Fields()
			for key, at := range shared {
				profession, _ := key.(string)
				publishedAt, ok := at.Integer()
				if !professions[profession] || !ok || !validTime(publishedAt) {
					continue
				}
				row := published[profession].Fields()
				if ob, ok := readSelf(owner, profession, "remove", row["remove"], nil); ok && ob.At > removals[profession].At {
					removals[profession] = ob
				}
				if reagents == nil && !row["book"].IsNil() {
					reagents = readReagents(crafts["reagents"])
				}
				for _, op := range []string{"rank", "book"} {
					if ob, ok := readSelf(owner, profession, op, row[op], reagents); ok && ob.At <= publishedAt && ob.At > removals[profession].At {
						out.Observations = append(out.Observations, ob)
					}
				}
			}
		}
		for _, ob := range removals {
			out.Observations = append(out.Observations, ob)
		}
	}
	return out, nil
}

func readSelf(owner, profession, op string, span lua.Span, reagents map[int64][]reagent) (Observation, bool) {
	fields := span.Fields()
	if value, _ := fields["source"].String(); value != "self" {
		return Observation{}, false
	}
	return decodeObservation(owner, profession, op, fields, reagents)
}

func readObservation(owner, profession, op string, span lua.Span) (Observation, bool) {
	return decodeObservation(owner, profession, op, span.Fields(), nil)
}

func decodeObservation(owner, profession, op string, fields map[any]lua.Span, reagents map[int64][]reagent) (Observation, bool) {
	character, _ := fields["character"].String()
	name, _, _ := strings.Cut(character, "-")
	at, _ := fields["scanned_at"].Integer()
	hash, _ := fields["hash"].String()
	savedProfession, _ := fields["profession"].String()
	savedOp, _ := fields["op"].String()
	if !professions[profession] || savedProfession != profession || savedOp != op ||
		!validText(character, 48) || fold(character) != owner || !validTime(at) || !hashText.MatchString(hash) {
		return Observation{}, false
	}

	ob := Observation{Slot: Slot{Owner: owner, Profession: profession, Op: op}, At: at, Hash: hash}
	wire := operation{Op: op, Character: name, Profession: profession, At: at, Hash: hash}
	switch op {
	case "rank":
		skill, skillOK := fields["skill"].Integer()
		maxSkill, maxOK := fields["max_skill"].Integer()
		if !skillOK || !maxOK {
			ob.Problem = "invalid_content"
			return ob, true
		}
		wire.Skill, wire.MaxSkill = &skill, &maxSkill
	case "book":
		entries := fields["recipes"].Fields()
		if entries == nil {
			// A book advertisement without the whole book is never an upload.
			return Observation{}, false
		}
		if len(entries) > api.MaxCraftRecipes {
			ob.Problem = "too_large"
			return ob, true
		}
		recipes := make([]recipe, len(entries))
		for i := range recipes {
			row := entries[lua.Number(strconv.Itoa(i+1))].Fields()
			var ok bool
			recipes[i], ok = savedRecipe(row)
			if !ok {
				ob.Problem = "invalid_content"
				return ob, true
			}
		}
		wire.Recipes = &recipes
		withReagents := false
		for i := range recipes {
			if list, ok := reagents[recipes[i].RecipeID]; ok && recipes[i].RecipeID > 0 {
				recipes[i].Reagents = list
				withReagents = true
			}
		}
		ob.Raw, _ = json.Marshal(wire)
		// Reagents are optional. A book that fits only without them is sent without them.
		if withReagents && len(ob.Raw) > api.MaxCraftOperation {
			for i := range recipes {
				recipes[i].Reagents = nil
			}
		}
	}
	ob.Raw, _ = json.Marshal(wire)
	if len(ob.Raw) > api.MaxCraftOperation {
		ob.Problem, ob.Raw = "too_large", nil
	}
	return ob, true
}

func savedRecipe(fields map[any]lua.Span) (recipe, bool) {
	r := recipe{}
	for _, field := range []struct {
		key string
		dst *string
	}{{"recipe_name", &r.Name}, {"item_name", &r.Item}, {"category", &r.Category}} {
		if value := fields[field.key]; !value.IsNil() {
			text, ok := value.String()
			if !ok {
				return r, false
			}
			*field.dst = text
		}
	}
	for _, field := range []struct {
		key string
		dst *int64
	}{{"item_id", &r.ItemID}, {"recipe_id", &r.RecipeID}} {
		if value := fields[field.key]; !value.IsNil() {
			n, ok := value.Integer()
			if !ok || n < 1 || n > 2147483647 {
				return r, false
			}
			*field.dst = n
		}
	}
	return r, r.Name != ""
}

func validTime(n int64) bool { return n >= 1_000_000_000 && n <= 4_000_000_000 }
