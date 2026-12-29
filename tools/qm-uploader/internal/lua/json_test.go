package lua

import (
	"bytes"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func TestDecodeJSONMatchesStdlibUseNumber(t *testing.T) {
	cases := []string{
		`{}`,
		`[]`,
		`{"a":1,"b":0,"c":-42,"d":3.14,"e":1e-5,"f":true,"g":false,"h":null}`,
		`{"str":"hello \"world\" \\ \/ \b\f\n\r\t \u0041 \u00e9 \ud83d\ude00 \ud800"}`,
		`{"nested":{"arr":[1,2,3,{"k":"v"},[]],"empty":{}}}`,
		"{\"utf8\":\"Zoë 界 🙂\",\"bad\":\"a\xffb\"}",
		`{"big":9007199254740991,"small":1024,"over":1025,"neg":-0}`,
	}
	for _, tc := range cases {
		got, err := DecodeJSON([]byte(tc))
		if err != nil {
			t.Fatalf("DecodeJSON(%q) failed: %v", tc, err)
		}
		dec := json.NewDecoder(bytes.NewReader([]byte(tc)))
		dec.UseNumber()
		var want any
		if err := dec.Decode(&want); err != nil {
			t.Fatalf("stdlib decode(%q) failed: %v", tc, err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("DecodeJSON(%q) mismatch:\ngot:  %#v\nwant: %#v", tc, got, want)
		}
	}
}

func TestDecodeJSONRejectsMalformed(t *testing.T) {
	bad := []string{
		``,
		`   `,
		`{`,
		`[`,
		`{"a":1,}`,
		`[1,]`,
		`{"a":01}`,
		`{"a":.5}`,
		`{"a":1.}`,
		`{"a":1e}`,
		`{"a":true} {}`,
		"{\"a\":\"raw\nbreak\"}",
		`{"a":"\q"}`,
		`{"a":"\u123"}`,
		`{"a":"\u123g"}`,
		`{a:1}`,
		strings.Repeat("[", 1005) + strings.Repeat("]", 1005),
	}
	for _, tc := range bad {
		if _, err := DecodeJSON([]byte(tc)); err == nil {
			t.Errorf("DecodeJSON accepted malformed input %q", tc)
		}
	}
}

func TestDecodeJSONObjectMetaFlags(t *testing.T) {
	cases := []struct {
		name string
		src  string
		want JSONMeta
	}{
		{"clean lowercase", `{"a":1,"nested":{"b":"ok"}}`, JSONMeta{}},
		{"duplicate top-level key", `{"a":"bad","a":1}`, JSONMeta{DuplicateKey: true}},
		{"duplicate nested key", `{"nested":{"b":1,"b":2}}`, JSONMeta{DuplicateKey: true}},
		{"uppercase key", `{"Awards_Total":1}`, JSONMeta{NonLowerKey: true}},
		{"invalid UTF-8 key", "{\"bad\xff\":1}", JSONMeta{InvalidUTF8: true, NonLowerKey: true}},
		{"invalid UTF-8 value", "{\"ok\":\"bad\xff\"}", JSONMeta{InvalidUTF8: true}},
		{"valid UTF-8 value", `{"ok":"Zoë 界 🙂"}`, JSONMeta{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, got, err := DecodeJSONObjectMeta([]byte(tc.src))
			if err != nil {
				t.Fatalf("DecodeJSONObjectMeta failed: %v", err)
			}
			if got != tc.want {
				t.Fatalf("meta = %+v, want %+v", got, tc.want)
			}
		})
	}
}
