package lua

import (
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

// RaidName uses the bot's limit in UTF-16 code units.
func RaidName(name string) bool {
	if name == "" || !utf8.ValidString(name) || strings.TrimSpace(name) != name || strings.ContainsFunc(name, unicode.IsControl) {
		return false
	}
	size := 0
	for _, r := range name {
		size += utf16.RuneLen(r)
		if size > 120 {
			return false
		}
	}
	return true
}
