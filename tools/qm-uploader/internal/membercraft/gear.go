package membercraft

import (
	"strconv"
	"strings"

	"tigerteam.gg/qm-uploader/internal/ascii"
	"tigerteam.gg/qm-uploader/internal/lua"
)

const (
	maxGearSlot    = 18
	maxGearQuality = 7
	maxGearText    = 120
	maxGearRows    = 64
	maxItemID      = 2147483647
)

// validEquipLocation checks the equip location of an item, as the game names it ("INVTYPE_SHIELD"). The bot picks the enchant recipe from it.
func validEquipLocation(s string) bool {
	return strings.HasPrefix(s, "INVTYPE_") && ascii.UpperSnake(s[len("INVTYPE_"):], 1, 30)
}

type gearRow struct {
	Slot           int64   `json:"slot"`
	ItemID         int64   `json:"item_id"`
	ItemName       string  `json:"item_name"`
	Quality        int64   `json:"quality"`
	EnchantID      int64   `json:"enchant_id"`
	EnchantName    *string `json:"enchant_name"`
	CanEnchant     bool    `json:"can_enchant"`
	MissingEnchant bool    `json:"missing_enchant"`
	EquipLoc       string  `json:"equip_loc,omitempty"`
}

// gearOperation is one row of the gear sync (addon/SYNC.md, "Gear sync"): the worn items of one character.
type gearOperation struct {
	Character      string            `json:"character"`
	At             int64             `json:"scanned_at"`
	Rows           []gearRow         `json:"rows"`
	ResistanceSets *[]map[string]any `json:"resistance_sets,omitempty"`
}

// readGear reads gear.own for confirmed guild members only: one row for each character. A row that breaks a rule is
// not sent. It keeps the reason, so a bad row is not read again until it changes.
func readGear(span lua.Span, members guildMembership) []Observation {
	fields := span.Fields()
	if v, _ := fields["v"].Integer(); v != 1 {
		return nil
	}
	return readObservations(fields["own"], members, "gear", maxGearRows, decodeGear)
}

func decodeGear(owner string, fields map[any]lua.Span) (gearOperation, bool) {
	character, _ := fields["character"].String()
	name, _, _ := strings.Cut(character, "-")
	at, _ := fields["scanned_at"].Integer()
	op := gearOperation{Character: name, At: at, Rows: []gearRow{}}
	rows := fields["rows"].Fields()
	if !validText(character, 48) || fold(character) != owner || !validTime(at) || !fields["rows"].IsTable() || len(rows) > maxGearSlot {
		return op, false
	}
	var last int64
	for i := 1; i <= len(rows); i++ {
		row, ok := decodeGearRow(rows[lua.Number(strconv.Itoa(i))].Fields())
		if !ok || row.Slot <= last {
			return op, false
		}
		last = row.Slot
		op.Rows = append(op.Rows, row)
	}
	if sets := fields["resistance_sets"]; !sets.IsNil() {
		values := sets.Fields()
		if !sets.IsTable() || len(values) > 12 {
			return op, false
		}
		rows := make([]map[string]any, 0, len(values))
		seen := map[string]bool{}
		for idx := 1; idx <= len(values); idx++ {
			set := values[lua.Number(strconv.Itoa(idx))].Fields()
			name, _ := set["name"].String()
			if name == "" || !validText(name, 48) || seen[name] {
				return op, false
			}
			seen[name] = true
			row := map[string]any{"name": name}
			for _, school := range []string{"fire", "nature", "frost", "shadow"} {
				value, ok := set[school].Integer()
				if !ok || value < 0 || value > 2000 {
					return op, false
				}
				row[school] = value
			}
			rows = append(rows, row)
		}
		op.ResistanceSets = &rows
	}
	return op, true
}

func decodeGearRow(fields map[any]lua.Span) (gearRow, bool) {
	slot, slotOK := fields["slot"].Integer()
	itemID, itemOK := fields["item_id"].Integer()
	itemName, nameOK := fields["item_name"].String()
	quality, qualityOK := fields["quality"].Integer()
	enchantID, enchantOK := fields["enchant_id"].Integer()
	row := gearRow{Slot: slot, ItemID: itemID, ItemName: itemName, Quality: quality, EnchantID: enchantID}
	can, missing := fields["can_enchant"], fields["missing_enchant"]
	if !slotOK || slot < 1 || slot > maxGearSlot || !itemOK || itemID < 1 || itemID > maxItemID ||
		!nameOK || itemName == "" || !validText(itemName, maxGearText) || !qualityOK || quality < 0 || quality > maxGearQuality ||
		!enchantOK || enchantID < 0 || enchantID > maxItemID ||
		(!can.IsTrue() && !can.IsFalse()) || (!missing.IsTrue() && !missing.IsFalse()) {
		return row, false
	}
	row.CanEnchant, row.MissingEnchant = can.IsTrue(), missing.IsTrue()
	// The flag is one fact: a slot that takes an enchant and has none. The addon decides which slots take one.
	if row.MissingEnchant != (row.CanEnchant && enchantID == 0) {
		return row, false
	}
	if enchant := fields["enchant_name"]; !enchant.IsNil() {
		text, ok := enchant.String()
		if !ok || enchantID == 0 || text == "" || !validText(text, maxGearText) {
			return row, false
		}
		row.EnchantName = &text
	}
	if loc := fields["equip_loc"]; !loc.IsNil() {
		text, ok := loc.String()
		if !ok || !validEquipLocation(text) {
			return row, false
		}
		row.EquipLoc = text
	}
	return row, true
}
