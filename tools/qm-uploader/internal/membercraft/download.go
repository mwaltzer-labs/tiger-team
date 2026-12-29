package membercraft

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/lua"
)

const maxCraftLua = 512 * 1024

var errCraftState = errors.New("invalid guild craft data")

func validText(text string, maxBytes int) bool {
	if len(text) > maxBytes || !utf8.ValidString(text) || strings.TrimSpace(text) != text ||
		strings.ContainsFunc(text, unicode.IsControl) {
		return false
	}
	for i := 0; i+1 < len(text); i++ {
		if text[i] == '|' && strings.ContainsRune("acdhknrst|ACDHKNRST", rune(text[i+1])) {
			return false
		}
	}
	return true
}

func validRecipe(r recipe) bool {
	return r.Name != "" && validText(r.Name, 120) && validText(r.Item, 120) && validText(r.Category, 64) &&
		r.ItemID >= 0 && r.ItemID <= 2147483647 && r.RecipeID >= 0 && r.RecipeID <= 2147483647
}

func fields(values ...string) string {
	var b strings.Builder
	for _, text := range values {
		b.WriteString(strconv.Itoa(len(text)))
		b.WriteByte(':')
		b.WriteString(text)
	}
	return b.String()
}

func (r recipe) key() string {
	if r.RecipeID != 0 {
		return strconv.FormatInt(r.RecipeID, 10)
	}
	return fields(r.Name, strconv.FormatInt(r.ItemID, 10), r.Category)
}

func observationHash(op, profession, rank string, recipes []recipe) string {
	h := fnv.New32a()
	_, _ = h.Write([]byte(fields(op, profession)))
	_, _ = h.Write([]byte(rank))
	slices.SortFunc(recipes, func(x, y recipe) int {
		return cmp.Compare(x.key(), y.key())
	})
	for _, r := range recipes {
		_, _ = h.Write([]byte(fields(r.Name, r.Item, strconv.FormatInt(r.ItemID, 10), strconv.FormatInt(r.RecipeID, 10), r.Category)))
	}
	return fmt.Sprintf("%08x", h.Sum32())
}

func jsonInt(v any) (int64, bool) {
	n, ok := v.(json.Number)
	if !ok {
		return 0, false
	}
	i, err := n.Int64()
	return i, err == nil
}

func readTuple(v any) (recipe, bool) {
	t, ok := v.([]any)
	if !ok || len(t) != 5 {
		return recipe{}, false
	}
	name, a := t[0].(string)
	item, b := t[1].(string)
	itemID, c := jsonInt(t[2])
	recipeID, d := jsonInt(t[3])
	category, e := t[4].(string)
	r := recipe{Name: name, Item: item, ItemID: itemID, RecipeID: recipeID, Category: category}
	return r, a && b && c && d && e && validRecipe(r)
}

// Render verifies the snapshot before it can replace a usable file.
func Render(raw json.RawMessage) ([]byte, error) {
	if len(raw) > api.MaxCraftBody || !utf8.Valid(raw) {
		return nil, errCraftState
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var value map[string]any
	if err := dec.Decode(&value); err != nil || len(bytes.TrimSpace(raw[dec.InputOffset():])) != 0 {
		return nil, errCraftState
	}
	v, _ := jsonInt(value["v"])
	complete, a := value["complete"].(bool)
	dict, b := value["dictionary"].([]any)
	rows, c := value["rows"].([]any)
	if len(value) != 4 || v != 1 || !a || !b || !c || len(rows) > 1024 {
		return nil, errCraftState
	}

	dictionary := make([]recipe, len(dict))
	for i, tuple := range dict {
		r, ok := readTuple(tuple)
		if !ok {
			return nil, errCraftState
		}
		dictionary[i] = r
	}
	seen := map[[2]string]bool{}
	for _, row := range rows {
		key, ok := checkRow(row, complete, dictionary)
		if !ok || seen[key] {
			return nil, errCraftState
		}
		seen[key] = true
	}
	const assignment = "TigerQuartermasterCraftsData"
	object := map[string]any{"guild": guildName, "crafts": value}
	text, err := lua.Marshal(assignment, object)
	if err != nil {
		return nil, err
	}
	delete(object, "crafts")
	wrapper, err := lua.Marshal(assignment, object)
	if err != nil || len(text)-len(wrapper) > maxCraftLua {
		return nil, errCraftState
	}
	return text, nil
}

func checkRow(value any, complete bool, dictionary []recipe) ([2]string, bool) {
	t, ok := value.([]any)
	if !ok || len(t) != 10 {
		return [2]string{}, false
	}
	name, a := t[0].(string)
	profession, b := t[1].(string)
	skill, c := jsonInt(t[2])
	maxSkill, d := jsonInt(t[3])
	rankAt, e := jsonInt(t[4])
	rankHash, f := t[5].(string)
	bookAt, g := jsonInt(t[6])
	bookHash, h := t[7].(string)
	removedAt, j := jsonInt(t[8])
	refs, k := t[9].(string)
	key := [2]string{fold(name), profession}
	if !(a && b && c && d && e && f && g && h && j && k) || name == "" || !validText(name, 48) ||
		!professions[profession] || skill < 0 || skill > maxSkill || maxSkill > 2000 ||
		(removedAt != 0 && !validTime(removedAt)) || len(refs) > 8192 {
		return key, false
	}
	if rankAt == 0 {
		if skill != 0 || maxSkill != 0 || rankHash != "" {
			return key, false
		}
	} else {
		rank := fields(strconv.FormatInt(skill, 10), strconv.FormatInt(maxSkill, 10))
		if !validTime(rankAt) || rankAt <= removedAt || observationHash("rank", profession, rank, nil) != rankHash {
			return key, false
		}
	}
	if bookAt == 0 {
		return key, bookHash == "" && (refs == "" || refs == "-")
	}
	if !validTime(bookAt) || bookAt <= removedAt || !hashText.MatchString(bookHash) {
		return key, false
	}
	if refs == "-" {
		return key, !complete
	}
	recipes, ok := resolveBook(refs, dictionary)
	if !ok || observationHash("book", profession, "", recipes) != bookHash {
		return key, false
	}
	// The download can include a longer canonical name than the upload.
	wire := operation{Op: "book", Character: "x", Profession: profession, At: bookAt, Hash: bookHash, Recipes: &recipes}
	body, err := json.Marshal(wire)
	return key, err == nil && len(body) <= api.MaxCraftOperation
}

func resolveBook(refs string, dictionary []recipe) ([]recipe, bool) {
	book := []recipe{}
	seen := map[string]bool{}
	for refs != "" {
		ref, rest, more := strings.Cut(refs, ",")
		index, err := strconv.ParseUint(ref, 36, 32)
		if len(ref) > 4 || err != nil || strconv.FormatUint(index, 36) != ref || index == 0 ||
			index > uint64(len(dictionary)) || len(book) == api.MaxCraftRecipes || (more && rest == "") {
			return nil, false
		}
		r := dictionary[index-1]
		key := r.key()
		if seen[key] {
			return nil, false
		}
		seen[key] = true
		book = append(book, r)
		refs = rest
	}
	return book, true
}
