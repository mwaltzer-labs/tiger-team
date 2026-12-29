package ascii

import (
	"regexp"
	"strings"
	"testing"
)

func TestMatchersMatchRegexReference(t *testing.T) {
	checks := []struct {
		name  string
		re    *regexp.Regexp
		fn    func(string) bool
		cases []string
	}{
		{
			"LowerHex32",
			regexp.MustCompile(`^[a-f0-9]{32}$`),
			func(s string) bool { return LowerHex(s, 32) },
			[]string{"", strings.Repeat("a", 31), strings.Repeat("0", 32), strings.Repeat("f", 32), strings.Repeat("A", 32), strings.Repeat("g", 32), strings.Repeat("0", 33)},
		},
		{
			"PrefixedLowerHex",
			regexp.MustCompile(`^wo_[a-f0-9]{32}$`),
			func(s string) bool { return PrefixedLowerHex(s, "wo_", 32) },
			[]string{"wo_" + strings.Repeat("a", 32), "WO_" + strings.Repeat("a", 32), "wo_" + strings.Repeat("a", 31), "wo_" + strings.Repeat("z", 32)},
		},
		{
			"Token",
			regexp.MustCompile(`^[A-Za-z0-9:_-]{8,120}$`),
			func(s string) bool { return Token(s, 8, 120, true) },
			[]string{"short", "cmd-1-aa", "a:b_c-12", "bad id!!", strings.Repeat("a", 120), strings.Repeat("a", 121)},
		},
		{
			"Clock",
			regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`),
			Clock,
			[]string{"00:00", "19:30", "23:59", "24:00", "25:00", "12:60", "9:30", "12:30:00"},
		},
		{
			"Day",
			regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`),
			Day,
			[]string{"2026-12-29", "0000-00-00", "2026-1-01", "2026/12/29", "2026-12-29x"},
		},
		{
			"DottedVersionStrict",
			regexp.MustCompile(`^(?:0|[1-9][0-9]{0,2})\.(?:0|[1-9][0-9]{0,2})\.(?:0|[1-9][0-9]{0,2})$`),
			func(s string) bool { return DottedVersion(s, 3, true) },
			[]string{"0.14.9", "0.0.0", "100.200.300", "0.014.9", "1000.0.0", "0.14", "0.14.9.1", "v0.14.9"},
		},
		{
			"DottedVersionLoose",
			regexp.MustCompile(`^[0-9]{1,8}\.[0-9]{1,8}\.[0-9]{1,8}$`),
			func(s string) bool { return DottedVersion(s, 8, false) },
			[]string{"0.014.9", "12345678.0.1", "123456789.0.1", "1.2", "1.2.3.4"},
		},
		{
			"Credit",
			regexp.MustCompile(`^(0|[+-][0-9]+(/[0-9]+)?)$`),
			Credit,
			[]string{"0", "+1", "-1", "+1/3", "-123/456", "1", "1.5", "+1/", "+/2", "+0", "-0", "", "+1/2/3"},
		},
		{
			"DiagContext",
			regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,39}(?:@[A-Za-z]+\.lua:[1-9][0-9]{0,4})?$`),
			DiagContext,
			[]string{
				"slash", "CHAT_MSG_SYSTEM@ClientAdapter.lua:1084", "OnUpdate@Main.lua:12",
				"slash@Main.lua:0", "slash@Main.lua:123456", "slash@Main.lua:99999",
				"slash@Main.lua:5\n", "0bad", strings.Repeat("A", 40), strings.Repeat("A", 41),
				"slash@C:\\Main.lua:5", "slash@.lua:1", "slash@Main.txt:1",
			},
		},
	}

	for _, c := range checks {
		for _, tc := range c.cases {
			if got, want := c.fn(tc), c.re.MatchString(tc); got != want {
				t.Errorf("%s(%q): got %v, want %v", c.name, tc, got, want)
			}
		}
	}
}

func TestTOCDirective(t *testing.T) {
	cases := []struct {
		line string
		val  string
		ok   bool
	}{
		{"## Version: 0.14.9", "0.14.9", true},
		{"##   version :  1.2.3  \r", "1.2.3", true},
		{"##Version:dev", "dev", true},
		{"## Version:   ", "", false},
		{"# Version: 1.0.0", "", false},
		{"## Interface: 16001", "", false},
	}
	for _, tc := range cases {
		got, ok := TOCDirective([]byte(tc.line), "Version", true)
		if ok != tc.ok || string(got) != tc.val {
			t.Errorf("TOCDirective(%q): got (%q,%v), want (%q,%v)", tc.line, got, ok, tc.val, tc.ok)
		}
	}
}

func TestTOCDirectiveMultilineMatchesRegexReference(t *testing.T) {
	re := regexp.MustCompile(`(?im)^##\s*Version\s*:\s*(.+?)\s*$`)
	cases := []string{
		"",
		"## Version:",
		"## Version:\n",
		"## Version:\n\n",
		"## Version:\r\n",
		"## Version:   ",
		"## Version:   \n",
		"## Version:  \r\n  ",
		"## Version: 0.14.9",
		"## Version:\n9.0.0",
		"## Version:\n9.0.0\n",
		"## Version:\r\n9.0.0\r\n",
		"## Version:  \n\n  9.0.0  \n",
		"##\nVersion\n:\n9.0.0\n",
		"## Interface: 16001\n## Version:\n9.0.0\n## Title: X\n",
		"## Version: 1.0  beta  \n",
		"## Version:\n\n## Title: Foo\n",
		"# Version: 9.0.0\n## Version: 1.0.0",
		"##   version :  1.2.3  \r\n",
	}
	for _, tc := range cases {
		got, ok := TOCDirectiveMultiline([]byte(tc), "Version")
		m := re.FindSubmatch([]byte(tc))
		wantOK := m != nil
		var want string
		if wantOK {
			want = string(m[1])
		}
		if ok != wantOK || string(got) != want {
			t.Errorf("TOCDirectiveMultiline(%q): got (%q,%v), want (%q,%v)", tc, got, ok, want, wantOK)
		}
	}
}
