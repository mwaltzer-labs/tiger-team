package lua

import (
	"bytes"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

const sample = `
TigerQuartermasterDB = {
	["schema"] = 1,
	["install_id"] = "q8f3k2abcdefghij",
	["next_seq"] = 4,
	["acked_seq"] = 1,
	["outbox"] = {
		{
			["seq"] = 2,
			["kind"] = "roster",
			["at"] = 1795651200,
			["members"] = {
				{
					["name"] = "Alder Stone",
					["online"] = true,
				}, -- [1]
				{
					["name"] = "Zo\195\171 \"Quote\" \\ back\nline\ttab",
				}, -- [2]
			},
		}, -- [1]
		{
			["seq"] = 3,
			["kind"] = "award",
			["passes"] = {
			},
			["winner"] = nil,
			["ratio"] = -1.5e+2,
		}, -- [2]
	},
	["ui"] = {
		[3] = "c",
		[7] = "g",
		["flag"] = false,
	},
}
OtherDB = { ["a"] = 1 }
`

func TestParseSavedVariables(t *testing.T) {
	got, err := Parse([]byte(sample))
	if err != nil {
		t.Fatal(err)
	}

	if len(got) != 2 {
		t.Fatalf("want 2 variables, got %d", len(got))
	}

	db, err := ToJSON(got["TigerQuartermasterDB"])
	if err != nil {
		t.Fatal(err)
	}

	m := db.(map[string]any)

	if m["install_id"] != "q8f3k2abcdefghij" || m["schema"] != json.Number("1") {
		t.Fatalf("scalar fields wrong: %v", m)
	}

	outbox := m["outbox"].([]any)

	if len(outbox) != 2 {
		t.Fatalf("outbox has %d events", len(outbox))
	}

	members := outbox[0].(map[string]any)["members"].([]any)
	name := members[1].(map[string]any)["name"]

	if name != "Zoë \"Quote\" \\ back\nline\ttab" {
		t.Fatalf("escapes wrong: %q", name)
	}

	second := outbox[1].(map[string]any)

	if _, has := second["winner"]; has {
		t.Fatal("nil value must be left out")
	}

	if passes, ok := second["passes"].([]any); !ok || len(passes) != 0 {
		t.Fatalf("empty table must be an empty list: %#v", second["passes"])
	}

	if second["ratio"] != json.Number("-1.5e+2") {
		t.Fatalf("number text lost: %v", second["ratio"])
	}

	ui := m["ui"].(map[string]any)

	if ui["3"] != "c" || ui["7"] != "g" || ui["flag"] != false {
		t.Fatalf("sparse numeric keys must become an object: %v", ui)
	}
}

func TestRejectsMalformedLua(t *testing.T) {
	cases := map[string]string{
		"unclosed table":     `X = { ["a"] = 1,`,
		"unclosed string":    `X = "abc`,
		"call":               `X = print("a")`,
		"bare key":           `X = { a = 1 }`,
		"positional and key": `X = { 1, [1] = 2 }`,
		"concat":             `X = "a" .. "b"`,
		"block comment":      "--[[ x ]]\nX = 1",
		"long string":        `X = [[abc]]`,
		"hex number":         `X = 0x10`,
		"leading dot number": `X = .5`,
		"trailing letter":    `X = 1e9a`,
		"bad escape":         `X = "a\qb"`,
		"escape over 255":    `X = "\300"`,
		"raw newline":        "X = \"a\nb\"",
		"invalid utf8":       `X = "\255"`,
		"duplicate key":      `X = { ["a"] = 1, ["a"] = 2 }`,
		"duplicate name":     "X = 1\nX = 2",
		"missing equals":     `X { }`,
		"missing comma":      `X = { ["a"] = 1 ["b"] = 2 }`,
		"bool key":           `X = { [true] = 1 }`,
		"function":           `X = function() end`,
		"table key":          `X = { [{}] = 1 }`,
		"trailing junk":      `X = 1 }`,
		"number then word":   `X = 12abc`,
	}

	for name, src := range cases {
		if _, err := Parse([]byte(src)); err == nil {
			t.Errorf("%s: want an error for %q", name, src)
		}
	}
}

func TestRejectsDeepNesting(t *testing.T) {
	src := "X = " + strings.Repeat("{", 100) + strings.Repeat("}", 100)

	if _, err := Parse([]byte(src)); err == nil {
		t.Fatal("deep nesting must fail")
	}
}

func TestMarshalRoundTrip(t *testing.T) {
	dec := json.NewDecoder(strings.NewReader(`{
		"schema": 1, "generated_at": 1795651300, "guild": "Tiger \"Team\"\\",
		"raid": null,
		"prized": ["Thunderfury", "a\nb\u0001c", "Zoë"],
		"ledgers": {"ordinary": [{"name": "Alder Stone", "credit": "1/3", "turn": 4}], "prized": [], "offspec": []},
		"ratio": 1.25, "flag": true, "evil": "\"]] ; os.execute(\"x\") --"
	}`))
	dec.UseNumber()

	var in map[string]any

	if err := dec.Decode(&in); err != nil {
		t.Fatal(err)
	}

	text, err := Marshal("TigerQuartermasterData", in)
	if err != nil {
		t.Fatal(err)
	}

	if !bytes.HasPrefix(text, []byte("TigerQuartermasterData = {\n")) || bytes.Contains(text, []byte("raid")) {
		t.Fatalf("unexpected output:\n%s", text)
	}

	parsed, err := Parse(text)
	if err != nil {
		t.Fatalf("own output must parse: %v\n%s", err, text)
	}

	back, err := ToJSON(parsed["TigerQuartermasterData"])
	if err != nil {
		t.Fatal(err)
	}

	delete(in, "raid")

	if !reflect.DeepEqual(back, in) {
		t.Fatalf("round trip differs:\n%#v\n%#v", back, in)
	}

	if len(parsed) != 1 {
		t.Fatal("an escaped string must not add code")
	}
}

func TestMarshalRefusals(t *testing.T) {
	if _, err := Marshal("X", map[string]any{"a": []any{nil}}); err == nil {
		t.Error("null in a list must fail")
	}

	if _, err := Marshal("X", map[string]any{"a": "\xff"}); err == nil {
		t.Error("invalid UTF-8 must fail")
	}

	if _, err := Marshal("X", map[string]any{"a": json.Number("1; os.exit()")}); err == nil {
		t.Error("a bad number must fail")
	}

	if _, err := Marshal("bad name", 1); err == nil {
		t.Error("a bad variable name must fail")
	}
}

func TestRootIndexesTheFieldsThatLookupAndFieldsFind(t *testing.T) {
	for name, src := range map[string]string{
		"sample":            sample,
		"bom":               "\xef\xbb\xbf" + sample,
		"empty table":       `TigerQuartermasterDB = {}`,
		"not a table":       `TigerQuartermasterDB = 5`,
		"nil":               `TigerQuartermasterDB = nil`,
		"other name only":   `OtherDB = { ["a"] = 1 }`,
		"nothing":           ``,
		"numeric keys":      `TigerQuartermasterDB = { [1.0] = "a", [2] = "b", "c" }`,
		"after another one": `Before = { ["x"] = { 1, 2 } }` + "\n" + `TigerQuartermasterDB = { ["a"] = { ["b"] = true }, ["c"] = "d" }`,
	} {
		span, lookupErr := Lookup([]byte(src), "TigerQuartermasterDB")
		fields, rootErr := Root([]byte(src), "TigerQuartermasterDB")
		if (lookupErr == nil) != (rootErr == nil) {
			t.Errorf("%s: lookup %v root %v", name, lookupErr, rootErr)
			continue
		}
		if want := span.Fields(); len(want) != len(fields) || (len(want) != 0 && !reflect.DeepEqual(want, fields)) {
			t.Errorf("%s: fields differ: %v %v", name, want, fields)
		}
	}
}

func TestRootRefusesWhatLookupRefuses(t *testing.T) {
	for name, src := range map[string]string{
		"key twice":       `TigerQuartermasterDB = { ["a"] = 1, ["a"] = 2 }`,
		"name twice":      `TigerQuartermasterDB = {}` + "\n" + `TigerQuartermasterDB = {}`,
		"block comment":   "--[[x]] TigerQuartermasterDB = {}",
		"bad utf8":        `TigerQuartermasterDB = { ["a"] = "\255" }`,
		"unclosed":        `TigerQuartermasterDB = { ["a"] = 1`,
		"error elsewhere": `TigerQuartermasterDB = {}` + "\n" + `Other = { ["a"] = 01 }`,
		"too deep":        `TigerQuartermasterDB = ` + strings.Repeat("{", 70) + strings.Repeat("}", 70),
		"unsupported":     `TigerQuartermasterDB = { ["a"] = function() end }`,
	} {
		_, lookupErr := Lookup([]byte(src), "TigerQuartermasterDB")
		fields, rootErr := Root([]byte(src), "TigerQuartermasterDB")
		if lookupErr == nil || rootErr == nil || lookupErr.Error() != rootErr.Error() || fields != nil {
			t.Errorf("%s: lookup %v root %v %v", name, lookupErr, rootErr, fields)
		}
	}
}

func TestSpanTableDecodesOnlyATable(t *testing.T) {
	fields, err := Root([]byte(`TigerQuartermasterDB = { ["t"] = { "a", ["k"] = true, ["gone"] = nil }, ["s"] = "x" }`), "TigerQuartermasterDB")
	if err != nil {
		t.Fatal(err)
	}
	table := fields["t"].Table()
	if table == nil || len(table.Entries) != 2 {
		t.Fatalf("table: %+v", table)
	}
	if v, ok := table.Get("k"); !ok || v != true {
		t.Fatalf("key k: %v", v)
	}
	if fields["s"].Table() != nil || fields["missing"].Table() != nil {
		t.Fatal("a value that is not a table has no table")
	}
}

func TestRepeatedStringKeysStillCheckEscapesAndDuplicates(t *testing.T) {
	for _, src := range []string{
		"X={{[\"a\\nb\"]=1},{[\"a\nb\"]=2}}",
		`X={["a"]=1,["\097"]=2}`,
		`X={{["a\\"]=1},{["a\"x\q"]=2}}`,
		`X={{["a"]=1},{["a"]=1,["a"]=2}}`,
	} {
		if _, err := Parse([]byte(src)); err == nil {
			t.Fatalf("accepted %s", src)
		}
	}
	if _, err := Parse([]byte(`X={{["\097"]=1},{["a"]=2},{["a\"b"]=3}}`)); err != nil {
		t.Fatal(err)
	}
}
