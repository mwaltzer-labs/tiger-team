// Package ascii provides allocation-free ASCII validation and line-scanning
// helpers used across companion contracts without pulling in regexp.
package ascii

func isDigit(c byte) bool      { return c >= '0' && c <= '9' }
func isLowerHex(c byte) bool   { return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') }
func isASCIIAlpha(c byte) bool { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') }

// LowerHex reports whether s consists of exactly n lowercase hexadecimal ASCII digits.
func LowerHex(s string, n int) bool {
	if len(s) != n {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !isLowerHex(s[i]) {
			return false
		}
	}
	return true
}

// PrefixedLowerHex reports whether s starts with prefix followed by n lowercase hex digits.
func PrefixedLowerHex(s, prefix string, n int) bool {
	if len(s) != len(prefix)+n || s[:len(prefix)] != prefix {
		return false
	}
	return LowerHex(s[len(prefix):], n)
}

// Token reports whether s has length in [minLen, maxLen] and contains only
// [A-Za-z0-9_-] (plus ':' when allowColon is true).
func Token(s string, minLen, maxLen int, allowColon bool) bool {
	if len(s) < minLen || len(s) > maxLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if isASCIIAlpha(c) || isDigit(c) || c == '_' || c == '-' || (allowColon && c == ':') {
			continue
		}
		return false
	}
	return true
}

// LowerSnake reports whether s has length in [minLen, maxLen] and contains only
// [a-z_] (plus [0-9] when allowDigit is true).
func LowerSnake(s string, minLen, maxLen int, allowDigit bool) bool {
	if len(s) < minLen || len(s) > maxLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || c == '_' || (allowDigit && isDigit(c)) {
			continue
		}
		return false
	}
	return true
}

// LowerAlpha reports whether s has length in [minLen, maxLen] and contains only [a-z].
func LowerAlpha(s string, minLen, maxLen int) bool {
	if len(s) < minLen || len(s) > maxLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 'a' || s[i] > 'z' {
			return false
		}
	}
	return true
}

// UpperSnake reports whether s has length in [minLen, maxLen] and contains only [A-Z0-9_].
func UpperSnake(s string, minLen, maxLen int) bool {
	if len(s) < minLen || len(s) > maxLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || isDigit(c) || c == '_' {
			continue
		}
		return false
	}
	return true
}

// Digits reports whether s has length in [minLen, maxLen] and contains only [0-9].
func Digits(s string, minLen, maxLen int) bool {
	if len(s) < minLen || len(s) > maxLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !isDigit(s[i]) {
			return false
		}
	}
	return true
}

// DigitsBytes reports whether b has length in [minLen, maxLen] and contains only [0-9].
func DigitsBytes(b []byte, minLen, maxLen int) bool {
	if len(b) < minLen || len(b) > maxLen {
		return false
	}
	for _, c := range b {
		if !isDigit(c) {
			return false
		}
	}
	return true
}

// Day reports whether s matches ^\d{4}-\d{2}-\d{2}$.
func Day(s string) bool {
	return len(s) == 10 && s[4] == '-' && s[7] == '-' &&
		isDigit(s[0]) && isDigit(s[1]) && isDigit(s[2]) && isDigit(s[3]) &&
		isDigit(s[5]) && isDigit(s[6]) && isDigit(s[8]) && isDigit(s[9])
}

// Clock reports whether s matches ^([01]\d|2[0-3]):[0-5]\d$.
func Clock(s string) bool {
	if len(s) != 5 || s[2] != ':' {
		return false
	}
	h0, h1, m0, m1 := s[0], s[1], s[3], s[4]
	hourOK := ((h0 == '0' || h0 == '1') && isDigit(h1)) || (h0 == '2' && h1 >= '0' && h1 <= '3')
	return hourOK && m0 >= '0' && m0 <= '5' && isDigit(m1)
}

// DottedVersion reports whether s has three dot-separated decimal parts,
// each with 1..maxDigits digits (and rejecting leading zeros when noLeadingZero is true).
func DottedVersion(s string, maxDigits int, noLeadingZero bool) bool {
	pos := 0
	for part := 0; part < 3; part++ {
		if part > 0 {
			if pos >= len(s) || s[pos] != '.' {
				return false
			}
			pos++
		}
		start := pos
		for pos < len(s) && isDigit(s[pos]) {
			pos++
		}
		n := pos - start
		if n < 1 || n > maxDigits {
			return false
		}
		if noLeadingZero && n > 1 && s[start] == '0' {
			return false
		}
	}
	return pos == len(s)
}

// Credit reports whether s matches ^(0|[+-][0-9]+(/[0-9]+)?)$.
func Credit(s string) bool {
	if s == "0" {
		return true
	}
	if len(s) < 2 || (s[0] != '+' && s[0] != '-') {
		return false
	}
	i := 1
	start := i
	for i < len(s) && isDigit(s[i]) {
		i++
	}
	if i == start {
		return false
	}
	if i == len(s) {
		return true
	}
	if s[i] != '/' {
		return false
	}
	i++
	denomStart := i
	for i < len(s) && isDigit(s[i]) {
		i++
	}
	return i > denomStart && i == len(s)
}

// DiagContext reports whether s matches ^[A-Za-z_][A-Za-z0-9_]{0,39}(?:@[A-Za-z]+\.lua:[1-9][0-9]{0,4})?$.
func DiagContext(s string) bool {
	if len(s) == 0 || !(isASCIIAlpha(s[0]) || s[0] == '_') {
		return false
	}
	i := 1
	for i < len(s) && i < 40 && (isASCIIAlpha(s[i]) || isDigit(s[i]) || s[i] == '_') {
		i++
	}
	if i == len(s) {
		return true
	}
	if s[i] != '@' {
		return false
	}
	i++
	fileStart := i
	for i < len(s) && isASCIIAlpha(s[i]) {
		i++
	}
	if i == fileStart || i+5 > len(s) || s[i:i+5] != ".lua:" {
		return false
	}
	i += 5
	if i >= len(s) || s[i] < '1' || s[i] > '9' {
		return false
	}
	lineStart := i
	i++
	for i < len(s) && isDigit(s[i]) {
		i++
	}
	return i == len(s) && i-lineStart <= 5
}

func hasPrefixBytes(b []byte, prefix string) bool {
	return len(b) >= len(prefix) && string(b[:len(prefix)]) == prefix
}

func hasSuffixBytes(b []byte, suffix string) bool {
	return len(b) >= len(suffix) && string(b[len(b)-len(suffix):]) == suffix
}

// LineField scans file line-by-line (split on '\n') for the first line that starts
// with prefix, ends with suffix, and whose inner payload passes validate.
func LineField(file []byte, prefix, suffix string, validate func([]byte) bool) []byte {
	minLen := len(prefix) + len(suffix)
	for pos := 0; pos <= len(file); {
		end := pos
		for end < len(file) && file[end] != '\n' {
			end++
		}
		line := file[pos:end]
		if len(line) >= minLen && hasPrefixBytes(line, prefix) && hasSuffixBytes(line, suffix) {
			mid := line[len(prefix) : len(line)-len(suffix)]
			if validate(mid) {
				return mid
			}
		}
		if end == len(file) {
			break
		}
		pos = end + 1
	}
	return nil
}

func isRE2Space(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\f' || c == '\r'
}

func equalFoldASCII(b []byte, target string) bool {
	if len(b) != len(target) {
		return false
	}
	for i := 0; i < len(target); i++ {
		a, t := b[i], target[i]
		if a >= 'A' && a <= 'Z' {
			a += 'a' - 'A'
		}
		if t >= 'A' && t <= 'Z' {
			t += 'a' - 'A'
		}
		if a != t {
			return false
		}
	}
	return true
}

// TOCDirective matches (?i)^##\s*<key>\s*:\s*(.+)$ on a single line (without '\n'),
// optionally trimming trailing whitespace when trimRight is true.
func TOCDirective(line []byte, key string, trimRight bool) ([]byte, bool) {
	if len(line) < 2+len(key)+1 || line[0] != '#' || line[1] != '#' {
		return nil, false
	}
	i := 2
	for i < len(line) && isRE2Space(line[i]) {
		i++
	}
	if i+len(key) > len(line) || !equalFoldASCII(line[i:i+len(key)], key) {
		return nil, false
	}
	i += len(key)
	for i < len(line) && isRE2Space(line[i]) {
		i++
	}
	if i >= len(line) || line[i] != ':' {
		return nil, false
	}
	i++
	for i < len(line) && isRE2Space(line[i]) {
		i++
	}
	end := len(line)
	if trimRight {
		for end > i && isRE2Space(line[end-1]) {
			end--
		}
	}
	if end <= i {
		return nil, false
	}
	return line[i:end], true
}

// TOCDirectiveMultiline matches (?im)^##\s*<key>\s*:\s*(.+?)\s*$ across data,
// including newline whitespace between tokens as RE2's \s does.
func TOCDirectiveMultiline(data []byte, key string) ([]byte, bool) {
	n := len(data)
	for pos := 0; pos < n; {
		if pos+2 <= n && data[pos] == '#' && data[pos+1] == '#' {
			i := pos + 2
			for i < n && isRE2Space(data[i]) {
				i++
			}
			if i+len(key) <= n && equalFoldASCII(data[i:i+len(key)], key) {
				i += len(key)
				for i < n && isRE2Space(data[i]) {
					i++
				}
				if i < n && data[i] == ':' {
					colonEnd := i + 1
					wsEnd := colonEnd
					for wsEnd < n && isRE2Space(data[wsEnd]) {
						wsEnd++
					}
					if wsEnd < n {
						lineEnd := wsEnd
						for lineEnd < n && data[lineEnd] != '\n' {
							lineEnd++
						}
						trimEnd := lineEnd
						for trimEnd > wsEnd && isRE2Space(data[trimEnd-1]) {
							trimEnd--
						}
						return data[wsEnd:trimEnd], true
					}
					for k := n - 1; k >= colonEnd; k-- {
						if data[k] != '\n' {
							return data[k : k+1], true
						}
					}
				}
			}
		}
		for pos < n && data[pos] != '\n' {
			pos++
		}
		pos++
	}
	return nil, false
}
