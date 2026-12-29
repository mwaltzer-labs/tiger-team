package lua

import (
	"bytes"
	"cmp"
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"
)

// indentSpaces holds 128 ASCII spaces (maxDepth * 2) so indent appends in one copy.
const indentSpaces = "                                                                                                                                "

var (
	safeASCII = func() [256]bool {
		var t [256]bool
		for c := 0x20; c < 0x7f; c++ {
			if c != '"' && c != '\\' {
				t[c] = true
			}
		}
		return t
	}()

	safeWowByte = func() [256]bool {
		var t [256]bool
		for c := 0x20; c < 0x7f; c++ {
			if c != '|' {
				t[c] = true
			}
		}
		return t
	}()

	safeWowNewlineByte = func() [256]bool {
		t := safeWowByte
		t['\n'] = true
		return t
	}()
)

type kv struct {
	k string
	v any
}

var kvPool = sync.Pool{
	New: func() any {
		s := make([]kv, 0, 64)
		return &s
	},
}

type writer struct {
	buf []byte
	kvs []kv
}

// Marshal writes `name = value` as Lua text. The value is what encoding/json
// gives for any JSON (use a decoder with UseNumber). Keys are always written
// as ["key"]. A null in an object is left out. A null in a list is an error.
func Marshal(name string, value any) ([]byte, error) {
	if len(name) == 0 || !identStartTable[name[0]] {
		return nil, fmt.Errorf("lua: %q is not a valid name", name)
	}
	for i := 1; i < len(name); i++ {
		if !identContTable[name[i]] {
			return nil, fmt.Errorf("lua: %q is not a valid name", name)
		}
	}

	kvPtr := kvPool.Get().(*[]kv)
	w := writer{
		buf: make([]byte, 0, estimateMarshalCap(name, value)),
		kvs: (*kvPtr)[:0],
	}

	w.buf = append(w.buf, name...)
	w.buf = append(w.buf, " = "...)

	err := w.writeValue(value, 0)
	if len(w.kvs) > 0 {
		clear(w.kvs)
	}
	if cap(w.kvs) <= 1024 {
		*kvPtr = w.kvs[:0]
		kvPool.Put(kvPtr)
	}
	if err != nil {
		return nil, err
	}

	w.buf = append(w.buf, '\n')

	return w.buf, nil
}

func estimateListCap(list []any) int {
	n := len(list)
	if n == 0 {
		return 4
	}
	perItem := 64
	switch first := list[0].(type) {
	case map[string]any:
		perItem = max(len(first)*44, 64)
	case []any:
		perItem = max(len(first)*24, 32)
	case string:
		perItem = len(first) + 12
	}
	return n * perItem
}

func estimateMarshalCap(name string, value any) int {
	est := len(name) + 32
	switch x := value.(type) {
	case map[string]any:
		est += len(x) * 44
		for _, v := range x {
			switch sub := v.(type) {
			case []any:
				est += estimateListCap(sub)
			case map[string]any:
				est += len(sub) * 64
				for _, sv := range sub {
					if list, ok := sv.([]any); ok {
						est += estimateListCap(list)
					}
				}
			case string:
				est += len(sub) + 8
			}
		}
	case []any:
		est += estimateListCap(x)
	case string:
		est += len(x) + 8
	}
	return min(max(est, 256), 2<<20)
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
	base := len(w.kvs)
	for k, v := range obj {
		if v != nil {
			w.kvs = append(w.kvs, kv{k: k, v: v})
		}
	}

	items := w.kvs[base:]
	if len(items) == 0 {
		w.buf = append(w.buf, "{}"...)
		return nil
	}

	if len(items) <= 16 {
		for i := 1; i < len(items); i++ {
			cur := items[i]
			j := i - 1
			for j >= 0 && items[j].k > cur.k {
				items[j+1] = items[j]
				j--
			}
			items[j+1] = cur
		}
	} else {
		slices.SortFunc(items, func(a, b kv) int { return cmp.Compare(a.k, b.k) })
	}

	w.buf = append(w.buf, "{\n"...)
	childDepth := depth + 1
	indLen := childDepth * 2

	for i := range items {
		k := items[i].k
		if indLen <= len(indentSpaces) {
			pos := len(w.buf)
			need := indLen + len(k) + 7
			if cap(w.buf)-pos < need {
				w.buf = slices.Grow(w.buf, need)
			}
			b := w.buf[:pos+need]
			copy(b[pos:], indentSpaces[:indLen])
			off := pos + indLen
			b[off] = '['
			b[off+1] = '"'
			off += 2
			plain := true
			for j := 0; j < len(k); j++ {
				c := k[j]
				if !safeASCII[c] {
					plain = false
					break
				}
				b[off+j] = c
			}
			if plain {
				off += len(k)
				b[off] = '"'
				b[off+1] = ']'
				b[off+2] = ' '
				b[off+3] = '='
				b[off+4] = ' '
				w.buf = b[:off+5]
			} else {
				w.buf = b[:pos+indLen]
				w.buf = append(w.buf, '[')
				if err := w.writeString(k); err != nil {
					clear(w.kvs[base:])
					w.kvs = w.kvs[:base]
					return err
				}
				w.buf = append(w.buf, "] = "...)
			}
		} else {
			w.indent(childDepth)
			w.buf = append(w.buf, '[')
			if err := w.writeString(k); err != nil {
				clear(w.kvs[base:])
				w.kvs = w.kvs[:base]
				return err
			}
			w.buf = append(w.buf, "] = "...)
		}

		if err := w.writeValue(items[i].v, childDepth); err != nil {
			clear(w.kvs[base:])
			w.kvs = w.kvs[:base]
			return err
		}

		w.buf = append(w.buf, ",\n"...)
	}

	clear(w.kvs[base:])
	w.kvs = w.kvs[:base]
	w.indent(depth)
	w.buf = append(w.buf, '}')

	return nil
}

// writeString writes a double-quoted string. Backslash, quote and every control
// byte are escaped, so no input can end the string early or add code.
func (w *writer) writeString(s string) error {
	pos := len(w.buf)
	need := len(s) + 2
	if cap(w.buf)-pos < need {
		w.buf = slices.Grow(w.buf, need)
	}
	b := w.buf[:pos+need]
	b[pos] = '"'
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !safeASCII[c] {
			w.buf = b[:pos+1+i]
			return w.writeStringSlow(s, i)
		}
		b[pos+1+i] = c
	}
	b[pos+1+len(s)] = '"'
	w.buf = b
	return nil
}

func (w *writer) writeStringSlow(s string, i int) error {
	start := i
	for i < len(s) {
		c := s[i]
		if safeASCII[c] {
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
	table := &safeWowByte
	if allowNewline {
		table = &safeWowNewlineByte
	}
	for i := 0; i < len(s); {
		c := s[i]
		if table[c] {
			i++
			continue
		}
		if c == '|' {
			if i+1 >= len(s) || s[i+1] != '|' {
				return false
			}
			i += 2
			continue
		}
		if c < utf8.RuneSelf {
			return false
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
