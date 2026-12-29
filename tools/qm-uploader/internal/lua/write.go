package lua

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// indentSpaces holds 128 ASCII spaces (maxDepth * 2) so indent appends in one copy.
const indentSpaces = "                                                                                                                                "

type writer struct {
	buf  []byte
	keys []string
}

// Marshal writes `name = value` as Lua text. The value is what encoding/json
// gives for any JSON (use a decoder with UseNumber). Keys are always written
// as ["key"]. A null in an object is left out. A null in a list is an error.
func Marshal(name string, value any) ([]byte, error) {
	if len(name) == 0 || !isIdentStart(name[0]) || strings.ContainsFunc(name, func(r rune) bool {
		return !(r == '_' || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9'))
	}) {
		return nil, fmt.Errorf("lua: %q is not a valid name", name)
	}

	w := writer{
		buf:  make([]byte, 0, estimateMarshalCap(name, value)),
		keys: make([]string, 0, 32),
	}

	w.buf = append(w.buf, name...)
	w.buf = append(w.buf, " = "...)

	if err := w.writeValue(value, 0); err != nil {
		return nil, err
	}

	w.buf = append(w.buf, '\n')

	return w.buf, nil
}

func estimateMarshalCap(name string, value any) int {
	est := len(name) + 16
	switch x := value.(type) {
	case map[string]any:
		est += len(x) * 32
		for _, v := range x {
			switch sub := v.(type) {
			case []any:
				est += len(sub) * 256
			case map[string]any:
				est += len(sub) * 64
			case string:
				est += len(sub) + 8
			}
		}
	case []any:
		est += len(x) * 256
	case string:
		est += len(x) + 8
	}
	return min(max(est, 256), 1<<20)
}

// Whole is true when a file that Marshal wrote is complete. Marshal ends the file with a closing brace and a line
// break. A text holds no raw line break and a nested table closes with "},", so only the end of the file matches.
func Whole(file []byte) bool { return bytes.HasSuffix(file, []byte("}\n")) }

func (w *writer) writeValue(v any, depth int) error {
	if depth > maxDepth {
		return fmt.Errorf("lua: value is nested too deep")
	}

	switch x := v.(type) {
	case nil:
		w.buf = append(w.buf, "nil"...)
	case bool:
		if x {
			w.buf = append(w.buf, "true"...)
		} else {
			w.buf = append(w.buf, "false"...)
		}
	case string:
		return w.writeString(x)
	case json.Number:
		s := string(x)
		if !validNumber(s) {
			return fmt.Errorf("lua: %q is not a number", s)
		}

		// Lua reads a number past the float range as infinity. Any valid JSON number
		// without an exponent and <= 300 bytes has magnitude < 10^300 < MaxFloat64.
		if len(s) > 300 || strings.IndexByte(s, 'e') >= 0 || strings.IndexByte(s, 'E') >= 0 {
			if f, err := strconv.ParseFloat(s, 64); err != nil && math.IsInf(f, 0) {
				return fmt.Errorf("lua: %q is not finite", s)
			}
		}

		w.buf = append(w.buf, s...)
	case int:
		w.buf = strconv.AppendInt(w.buf, int64(x), 10)
	case int64:
		w.buf = strconv.AppendInt(w.buf, x, 10)
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return fmt.Errorf("lua: a number is not finite")
		}

		w.buf = strconv.AppendFloat(w.buf, x, 'g', -1, 64)
	case []any:
		return w.writeList(x, depth)
	case map[string]any:
		return w.writeObject(x, depth)
	default:
		return fmt.Errorf("lua: cannot write %T", v)
	}

	return nil
}

func (w *writer) indent(depth int) {
	n := depth * 2
	if n <= len(indentSpaces) {
		w.buf = append(w.buf, indentSpaces[:n]...)
		return
	}
	for n > 0 {
		chunk := min(n, len(indentSpaces))
		w.buf = append(w.buf, indentSpaces[:chunk]...)
		n -= chunk
	}
}

func (w *writer) writeList(list []any, depth int) error {
	if len(list) == 0 {
		w.buf = append(w.buf, "{}"...)

		return nil
	}

	w.buf = append(w.buf, "{\n"...)

	for _, item := range list {
		if item == nil {
			return fmt.Errorf("lua: a list has a null")
		}

		w.indent(depth + 1)

		if err := w.writeValue(item, depth+1); err != nil {
			return err
		}

		w.buf = append(w.buf, ",\n"...)
	}

	w.indent(depth)
	w.buf = append(w.buf, '}')

	return nil
}

func (w *writer) writeObject(obj map[string]any, depth int) error {
	base := len(w.keys)
	for k, v := range obj {
		if v != nil {
			w.keys = append(w.keys, k)
		}
	}

	keys := w.keys[base:]
	if len(keys) == 0 {
		return w.writeEmptyTable()
	}

	slices.Sort(keys)
	w.buf = append(w.buf, "{\n"...)

	for _, k := range keys {
		w.indent(depth + 1)
		w.buf = append(w.buf, '[')

		if err := w.writeString(k); err != nil {
			w.keys = w.keys[:base]
			return err
		}

		w.buf = append(w.buf, "] = "...)

		if err := w.writeValue(obj[k], depth+1); err != nil {
			w.keys = w.keys[:base]
			return err
		}

		w.buf = append(w.buf, ",\n"...)
	}

	w.keys = w.keys[:base]
	w.indent(depth)
	w.buf = append(w.buf, '}')

	return nil
}

func (w *writer) writeEmptyTable() error {
	w.buf = append(w.buf, "{}"...)
	return nil
}

// writeString writes a double-quoted string. Backslash, quote and every control
// byte are escaped, so no input can end the string early or add code.
func (w *writer) writeString(s string) error {
	w.buf = append(w.buf, '"')
	start := 0
	for i := 0; i < len(s); {
		c := s[i]
		if c >= 0x20 && c < utf8.RuneSelf && c != '"' && c != '\\' && c != 0x7f {
			i++
			continue
		}
		if c >= utf8.RuneSelf {
			r, size := utf8.DecodeRuneInString(s[i:])
			if r == utf8.RuneError && size == 1 {
				return fmt.Errorf("lua: a string is not valid UTF-8")
			}
			i += size
			continue
		}
		w.buf = append(w.buf, s[start:i]...)
		switch {
		case c == '"':
			w.buf = append(w.buf, `\"`...)
		case c == '\\':
			w.buf = append(w.buf, `\\`...)
		case c == '\n':
			w.buf = append(w.buf, `\n`...)
		case c == '\r':
			w.buf = append(w.buf, `\r`...)
		default:
			w.buf = append(w.buf, '\\', '0'+c/100, '0'+(c/10)%10, '0'+c%10)
		}
		i++
		start = i
	}
	w.buf = append(w.buf, s[start:]...)
	w.buf = append(w.buf, '"')

	return nil
}

// AppendQuoted appends s as a safe double-quoted Lua string to dst.
func AppendQuoted(dst []byte, s string) ([]byte, error) {
	w := writer{buf: dst}
	if err := w.writeString(s); err != nil {
		return nil, err
	}
	return w.buf, nil
}

// HasLonePipe reports whether s contains a '|' outside of "||" pairs.
func HasLonePipe(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] == '|' {
			if i+1 >= len(s) || s[i+1] != '|' {
				return true
			}
			i++
		}
	}
	return false
}

// SafeWowString reports whether s contains no lone '|' and no control characters.
// When allowNewline is true, '\n' is permitted and still separates adjacent '|' characters.
func SafeWowString(s string, allowNewline bool) bool {
	for i := 0; i < len(s); {
		c := s[i]
		if c < utf8.RuneSelf {
			if c == '|' {
				if i+1 >= len(s) || s[i+1] != '|' {
					return false
				}
				i += 2
				continue
			}
			if (c < 0x20 && !(allowNewline && c == '\n')) || c == 0x7f {
				return false
			}
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if unicode.IsControl(r) {
			return false
		}
		i += size
	}
	return true
}

// CheckWowText checks strings that the server has already escaped for WoW.
// A lone pipe can start a link, texture or colour. Never escape a pair again.
func CheckWowText(v any) error {
	switch x := v.(type) {
	case string:
		if !SafeWowString(x, false) {
			return fmt.Errorf("lua: unsafe WoW text")
		}
	case []any:
		for _, item := range x {
			if err := CheckWowText(item); err != nil {
				return err
			}
		}
	case map[string]any:
		for key, item := range x {
			if !SafeWowString(key, false) {
				return fmt.Errorf("lua: unsafe WoW text")
			}
			if err := CheckWowText(item); err != nil {
				return err
			}
		}
	}
	return nil
}
