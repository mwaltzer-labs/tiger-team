package lua

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Marshal writes `name = value` as Lua text. The value is what encoding/json
// gives for any JSON (use a decoder with UseNumber). Keys are always written
// as ["key"]. A null in an object is left out. A null in a list is an error.
func Marshal(name string, value any) ([]byte, error) {
	if len(name) == 0 || !isIdentStart(name[0]) || strings.ContainsFunc(name, func(r rune) bool {
		return !(r == '_' || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9'))
	}) {
		return nil, fmt.Errorf("lua: %q is not a valid name", name)
	}

	var buf bytes.Buffer

	buf.WriteString(name)
	buf.WriteString(" = ")

	if err := writeValue(&buf, value, 0); err != nil {
		return nil, err
	}

	buf.WriteByte('\n')

	return buf.Bytes(), nil
}

// Whole is true when a file that Marshal wrote is complete. Marshal ends the file with a closing brace and a line
// break. A text holds no raw line break and a nested table closes with "},", so only the end of the file matches.
func Whole(file []byte) bool { return bytes.HasSuffix(file, []byte("}\n")) }

func writeValue(buf *bytes.Buffer, v any, depth int) error {
	if depth > maxDepth {
		return fmt.Errorf("lua: value is nested too deep")
	}

	switch x := v.(type) {
	case nil:
		buf.WriteString("nil")
	case bool:
		buf.WriteString(strconv.FormatBool(x))
	case string:
		return writeString(buf, x)
	case json.Number:
		if !numberText.MatchString(string(x)) {
			return fmt.Errorf("lua: %q is not a number", string(x))
		}

		// Lua reads a number past the float range as infinity.
		if f, err := strconv.ParseFloat(string(x), 64); err != nil && math.IsInf(f, 0) {
			return fmt.Errorf("lua: %q is not finite", string(x))
		}

		buf.WriteString(string(x))
	case int:
		buf.WriteString(strconv.Itoa(x))
	case int64:
		buf.WriteString(strconv.FormatInt(x, 10))
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return fmt.Errorf("lua: a number is not finite")
		}

		buf.WriteString(strconv.FormatFloat(x, 'g', -1, 64))
	case []any:
		return writeList(buf, x, depth)
	case map[string]any:
		return writeObject(buf, x, depth)
	default:
		return fmt.Errorf("lua: cannot write %T", v)
	}

	return nil
}

func indent(buf *bytes.Buffer, depth int) {
	for i := 0; i < depth; i++ {
		buf.WriteString("  ")
	}
}

func writeList(buf *bytes.Buffer, list []any, depth int) error {
	if len(list) == 0 {
		buf.WriteString("{}")

		return nil
	}

	buf.WriteString("{\n")

	for _, item := range list {
		if item == nil {
			return fmt.Errorf("lua: a list has a null")
		}

		indent(buf, depth+1)

		if err := writeValue(buf, item, depth+1); err != nil {
			return err
		}

		buf.WriteString(",\n")
	}

	indent(buf, depth)
	buf.WriteByte('}')

	return nil
}

func writeObject(buf *bytes.Buffer, obj map[string]any, depth int) error {
	keys := make([]string, 0, len(obj))

	for k, v := range obj {
		if v != nil {
			keys = append(keys, k)
		}
	}

	if len(keys) == 0 {
		buf.WriteString("{}")

		return nil
	}

	sort.Strings(keys)
	buf.WriteString("{\n")

	for _, k := range keys {
		indent(buf, depth+1)
		buf.WriteByte('[')

		if err := writeString(buf, k); err != nil {
			return err
		}

		buf.WriteString("] = ")

		if err := writeValue(buf, obj[k], depth+1); err != nil {
			return err
		}

		buf.WriteString(",\n")
	}

	indent(buf, depth)
	buf.WriteByte('}')

	return nil
}

// writeString writes a double-quoted string. Backslash, quote and every control
// byte are escaped, so no input can end the string early or add code.
func writeString(buf *bytes.Buffer, s string) error {
	if !utf8.ValidString(s) {
		return fmt.Errorf("lua: a string is not valid UTF-8")
	}

	buf.WriteByte('"')

	for i := 0; i < len(s); i++ {
		c := s[i]

		switch {
		case c == '"':
			buf.WriteString(`\"`)
		case c == '\\':
			buf.WriteString(`\\`)
		case c == '\n':
			buf.WriteString(`\n`)
		case c == '\r':
			buf.WriteString(`\r`)
		case c < 0x20 || c == 0x7f:
			fmt.Fprintf(buf, `\%03d`, c)
		default:
			buf.WriteByte(c)
		}
	}

	buf.WriteByte('"')

	return nil
}

// CheckWowText checks strings that the server has already escaped for WoW.
// A lone pipe can start a link, texture or colour. Never escape a pair again.
func CheckWowText(v any) error {
	switch x := v.(type) {
	case string:
		if strings.Contains(strings.ReplaceAll(x, "||", ""), "|") || strings.ContainsFunc(x, unicode.IsControl) {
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
			if err := CheckWowText(key); err != nil {
				return err
			}
			if err := CheckWowText(item); err != nil {
				return err
			}
		}
	}
	return nil
}
