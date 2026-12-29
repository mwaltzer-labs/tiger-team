package strategydata

import (
	"bytes"
	"regexp"
	"testing"
)

func TestSameStrategiesEdgeCases(t *testing.T) {
	ref := regexp.MustCompile(`(?m)^  \["generated_at"\] = \d+,\n`)
	refSame := func(a, b []byte) bool {
		return bytes.Equal(ref.ReplaceAll(a, nil), ref.ReplaceAll(b, nil))
	}

	pairs := [][2]string{
		{"", ""},
		{"a", "a"},
		{"a", "b"},
		{
			"TigerQuartermasterStrategies = {\n  [\"generated_at\"] = 100,\n  [\"schema\"] = 1,\n}\n",
			"TigerQuartermasterStrategies = {\n  [\"generated_at\"] = 999999999,\n  [\"schema\"] = 1,\n}\n",
		},
		{
			"TigerQuartermasterStrategies = {\n  [\"generated_at\"] = 100,\n  [\"generated_at\"] = 200,\n  [\"schema\"] = 1,\n}\n",
			"TigerQuartermasterStrategies = {\n  [\"schema\"] = 1,\n}\n",
		},
		{
			"  [\"generated_at\"] = 123,\n",
			"",
		},
		{
			"  [\"generated_at\"] = 123,",
			"",
		},
		{
			"  [\"generated_at\"] = 123,\r\n",
			"",
		},
		{
			"prefix  [\"generated_at\"] = 123,\n",
			"prefix",
		},
		{
			"line1\n  [\"generated_at\"] = 1,\nline2",
			"line1\nline2",
		},
		{
			"  [\"generated_at\"] = abc,\n",
			"",
		},
	}

	for _, p := range pairs {
		a, b := []byte(p[0]), []byte(p[1])
		if got, want := SameStrategies(a, b), refSame(a, b); got != want {
			t.Errorf("SameStrategies(%q, %q) = %v, want %v", p[0], p[1], got, want)
		}
		if got, want := SameStrategies(b, a), refSame(b, a); got != want {
			t.Errorf("SameStrategies(%q, %q) = %v, want %v", p[1], p[0], got, want)
		}
	}
}
