package combatlog

import (
	"slices"
	"strings"
	"testing"
)

func referenceSplitFields(s string) []string {
	var fields []string
	start := 0
	inQuotes := false
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '"':
			if inQuotes {
				bs := 0
				for j := i - 1; j >= start && s[j] == '\\'; j-- {
					bs++
				}
				if bs%2 == 0 {
					inQuotes = false
				}
			} else {
				inQuotes = true
			}
		case ',':
			if !inQuotes {
				fields = append(fields, s[start:i])
				start = i + 1
			}
		}
	}
	fields = append(fields, s[start:])
	return fields
}

func TestSplitFieldsSWAREdgeCases(t *testing.T) {
	cases := []string{
		"",
		",",
		",,",
		",,,,,,,,",
		"1400,-1,1,0,0,0,nil,nil,nil",
		"a,-1,b,-2,c,-3,d,-4,e,-5",
		"0123456,-123456,-9,-0,-",
		`SPELL_DAMAGE,Player-1,"Gluth, the Devourer",116,"Frost, \"Bolt\"\\",0x10`,
		`a,"b,c",d,"e\"f,g",h,"i\\",j`,
		`,,,,,,,,"a,b,c,d,e,f,g,h",,,,,,,,`,
		strings.Repeat("x,", 60) + "end",
		strings.Repeat("1234567,-", 12) + "tail",
		`"unterminated,quote,tail`,
	}

	var buf [48][]byte
	for _, tc := range cases {
		gotBytes := splitFields(buf[:0], []byte(tc))
		got := make([]string, len(gotBytes))
		for i, f := range gotBytes {
			got[i] = string(f)
		}
		want := referenceSplitFields(tc)
		if !slices.Equal(got, want) {
			t.Errorf("splitFields(%q):\n got  %q\n want %q", tc, got, want)
		}
	}
}
