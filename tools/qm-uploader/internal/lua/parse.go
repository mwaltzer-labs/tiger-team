// Package lua reads and writes the small subset of Lua that World of Warcraft
// uses in SavedVariables files. The parser is strict: it rejects anything else.
package lua

import (
	"bytes"
	"cmp"
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"unicode/utf8"
)

const (
	MaxSource = 64 << 20
	maxDepth  = 64
)

// Number is the source text of a number. It is always a valid JSON number.
type Number string

// Entry is one `[key] = value` pair of a table. Key is a string or a Number.
type Entry struct {
	Key   any
	Value any
}

// Table is a Lua table in source order. Values are bool, Number, string or *Table.
type Table struct {
	Entries []Entry
}

// SyntaxError says where the parser refused the text.
type SyntaxError struct {
	Line int
	Msg  string
}

func (e *SyntaxError) Error() string { return fmt.Sprintf("lua: line %d: %s", e.Line, e.Msg) }

var smallPosKeys = func() [257]any {
	var out [257]any
	for i := 1; i < len(out); i++ {
		out[i] = Number(strconv.Itoa(i))
	}
	return out
}()

func posKey(position int) any {
	if position >= 1 && position < len(smallPosKeys) {
		return smallPosKeys[position]
	}
	return Number(strconv.Itoa(position))
}

// validNumber matches ^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$ without regex overhead.
func validNumber[S ~[]byte | ~string](s S) bool {
	i, n := 0, len(s)
	if i >= n {
		return false
	}
	if s[i] == '-' {
		i++
		if i >= n {
			return false
		}
	}
	if s[i] == '0' {
		i++
	} else if s[i] >= '1' && s[i] <= '9' {
		i++
		for i < n && s[i] >= '0' && s[i] <= '9' {
			i++
		}
	} else {
		return false
	}
	if i < n && s[i] == '.' {
		i++
		if i >= n || s[i] < '0' || s[i] > '9' {
			return false
		}
		for i < n && s[i] >= '0' && s[i] <= '9' {
			i++
		}
	}
	if i < n && (s[i] == 'e' || s[i] == 'E') {
		i++
		if i < n && (s[i] == '+' || s[i] == '-') {
			i++
		}
		if i >= n || s[i] < '0' || s[i] > '9' {
			return false
		}
		for i < n && s[i] >= '0' && s[i] <= '9' {
			i++
		}
	}
	return i == n
}

type parser struct {
	src       []byte
	pos       int
	line      int
	depth     int
	keys      map[string]any
	seenStack [maxDepth + 1]map[any]bool
}

// Parse reads `Name = value` assignments. A `nil` value is left out of the result.
func Parse(src []byte) (map[string]any, error) {
	out := map[string]any{}
	err := assignments(src, func(name string, p *parser) error {
		value, err := p.value()
		if value != nil {
			out[name] = value
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func assignments(src []byte, visit func(string, *parser) error) error {
	if len(src) > MaxSource {
		return &SyntaxError{Line: 1, Msg: "file is too large"}
	}
	src = bytes.TrimPrefix(src, []byte("\xef\xbb\xbf"))
	p := &parser{src: src, line: 1}
	seen := map[string]bool{}
	for {
		if err := p.skip(); err != nil {
			return err
		}

		if p.pos >= len(p.src) {
			return nil
		}

		name, err := p.ident()

		if err != nil {
			return err
		}

		if seen[name] {
			return p.fail("an assignment name is set twice")
		}
		seen[name] = true

		if err := p.skip(); err != nil {
			return err
		}

		if !p.eat('=') {
			return p.fail("expected '=' after %q", name)
		}

		if err := p.skip(); err != nil {
			return err
		}

		if err := visit(name, p); err != nil {
			return err
		}
	}
}

func (p *parser) fail(format string, args ...any) error {
	return &SyntaxError{Line: p.line, Msg: fmt.Sprintf(format, args...)}
}

func (p *parser) eat(c byte) bool {
	if p.pos < len(p.src) && p.src[p.pos] == c {
		p.pos++

		return true
	}

	return false
}

func isIdentStart(c byte) bool {
	return c == '_' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

func isDigit(c byte) bool { return c >= '0' && c <= '9' }

// skip passes spaces and `--` line comments. A block comment is refused.
func (p *parser) skip() error {
	for p.pos < len(p.src) {
		c := p.src[p.pos]

		switch {
		case c == '\n':
			p.line++
			p.pos++
		case c == ' ' || c == '\t' || c == '\r':
			p.pos++
		case c == '-' && p.pos+1 < len(p.src) && p.src[p.pos+1] == '-':
			if p.pos+2 < len(p.src) && p.src[p.pos+2] == '[' && p.pos+3 < len(p.src) && (p.src[p.pos+3] == '[' || p.src[p.pos+3] == '=') {
				return p.fail("block comments are not supported")
			}

			for p.pos < len(p.src) && p.src[p.pos] != '\n' {
				p.pos++
			}
		default:
			return nil
		}
	}

	return nil
}

func (p *parser) ident() (string, error) {
	start := p.pos

	if p.pos >= len(p.src) || !isIdentStart(p.src[p.pos]) {
		return "", p.fail("expected a name")
	}

	for p.pos < len(p.src) && (isIdentStart(p.src[p.pos]) || isDigit(p.src[p.pos])) {
		p.pos++
	}

	return string(p.src[start:p.pos]), nil
}

func (p *parser) value() (any, error) {
	if p.pos >= len(p.src) {
		return nil, p.fail("a value is missing")
	}

	c := p.src[p.pos]

	switch {
	case c == '{':
		return p.table()
	case c == '"':
		return p.str(true)
	case c == '-' || isDigit(c):
		return p.number(true)
	case isIdentStart(c):
		word, _ := p.ident()

		switch word {
		case "true":
			return true, nil
		case "false":
			return false, nil
		case "nil":
			return nil, nil
		}

		return nil, p.fail("unsupported word")
	}

	return nil, p.fail("unsupported character %q", c)
}

func (p *parser) number(keep bool) (Number, error) {
	start := p.pos

	p.eat('-')

	for p.pos < len(p.src) && (isDigit(p.src[p.pos]) || p.src[p.pos] == '.' || p.src[p.pos] == 'e' || p.src[p.pos] == 'E' ||
		((p.src[p.pos] == '+' || p.src[p.pos] == '-') && (p.src[p.pos-1] == 'e' || p.src[p.pos-1] == 'E'))) {
		p.pos++
	}

	text := p.src[start:p.pos]

	if !validNumber(text) || (p.pos < len(p.src) && isIdentStart(p.src[p.pos])) {
		return "", p.fail("unsupported number")
	}

	if !keep {
		return "", nil
	}
	return Number(text), nil
}

func (p *parser) str(keep bool) (string, error) {
	p.pos++
	start := p.pos
	src := p.src
	for p.pos < len(src) {
		c := src[p.pos]
		if c == '"' {
			end := p.pos
			p.pos++
			if !keep {
				return "", nil
			}
			return string(src[start:end]), nil
		}
		if c == '\\' || c == '\n' || c >= utf8.RuneSelf {
			break
		}
		p.pos++
	}
	var out []byte
	if keep && p.pos > start {
		out = make([]byte, p.pos-start, p.pos-start+16)
		copy(out, src[start:p.pos])
	}
	var pending [utf8.UTFMax]byte
	n := 0
	for p.pos < len(src) {
		c := src[p.pos]
		p.pos++
		b := c
		switch c {
		case '"':
			if n != 0 {
				return "", p.fail("a string is not valid UTF-8")
			}
			if !keep {
				return "", nil
			}
			return string(out), nil
		case '\n':
			return "", p.fail("a string has a raw line break")
		case '\\':
			var err error
			b, err = p.escape()
			if err != nil {
				return "", err
			}
		}
		if n != 0 || b >= utf8.RuneSelf {
			pending[n] = b
			n++
			if utf8.FullRune(pending[:n]) {
				r, size := utf8.DecodeRune(pending[:n])
				if r == utf8.RuneError && size == 1 {
					return "", p.fail("a string is not valid UTF-8")
				}
				n = 0
			}
		}
		if keep {
			out = append(out, b)
		}
	}
	return "", p.fail("a string is not closed")
}

func (p *parser) escape() (byte, error) {
	if p.pos >= len(p.src) {
		return 0, p.fail("a string is not closed")
	}

	c := p.src[p.pos]
	p.pos++

	switch c {
	case 'a':
		return 7, nil
	case 'b':
		return 8, nil
	case 'f':
		return 12, nil
	case 'n':
		return '\n', nil
	case 'r':
		return '\r', nil
	case 't':
		return '\t', nil
	case 'v':
		return 11, nil
	case '\\', '"', '\'':
		return c, nil
	case '\n':
		p.line++

		return '\n', nil
	}

	if isDigit(c) {
		n := int(c - '0')

		for i := 0; i < 2 && p.pos < len(p.src) && isDigit(p.src[p.pos]); i++ {
			n = n*10 + int(p.src[p.pos]-'0')
			p.pos++
		}

		if n > 255 {
			return 0, p.fail("a decimal escape is above 255")
		}

		return byte(n), nil
	}

	return 0, p.fail("unsupported escape \\%c", c)
}

func (p *parser) table() (*Table, error) {
	t := &Table{}
	err := p.walkTable(func(key any, p *parser) error {
		value, err := p.value()
		if value != nil {
			t.Entries = append(t.Entries, Entry{Key: key, Value: value})
		}
		return err
	})
	return t, err
}

func (p *parser) walkTable(visit func(any, *parser) error) error {
	p.pos++
	p.depth++
	defer func() { p.depth-- }()
	if p.depth > maxDepth {
		return p.fail("tables are nested too deep")
	}

	var seen map[any]bool
	defer func() {
		if seen != nil {
			clear(seen)
		}
	}()
	position := 0
	initialPos := 0
	for {
		if err := p.skip(); err != nil {
			return err
		}
		if p.eat('}') {
			return nil
		}
		var key any
		if p.eat('[') {
			var err error
			key, err = p.tableKey()
			if err != nil {
				return err
			}
			if seen == nil {
				seen = p.seenStack[p.depth]
				if seen == nil {
					seen = make(map[any]bool, 8)
					p.seenStack[p.depth] = seen
				}
				initialPos = position
			}
			if initialPos > 0 && isInInitialPos(key, initialPos) {
				return p.fail("a key is set twice")
			}
			if seen[key] {
				return p.fail("a key is set twice")
			}
			seen[key] = true
		} else {
			position++
			if visit != nil || seen != nil {
				key = posKey(position)
				if seen != nil {
					if seen[key] {
						return p.fail("a key is set twice")
					}
					seen[key] = true
				}
			}
		}
		if visit != nil {
			if err := visit(key, p); err != nil {
				return err
			}
		} else if err := p.skipValue(); err != nil {
			return err
		}
		if err := p.skip(); err != nil {
			return err
		}
		if !p.eat(',') && byteAt(p.src, p.pos) != '}' {
			return p.fail("expected ',' or '}'")
		}
	}
}

func isInInitialPos(key any, initialPos int) bool {
	n, ok := key.(Number)
	if !ok {
		return false
	}
	v, err := strconv.ParseInt(string(n), 10, 64)
	return err == nil && v >= 1 && v <= int64(initialPos)
}

// History rows repeat the same short keys. Reuse only strings that this parser
// already checked. An escape always goes through the string decoder.
func (p *parser) stringKey() (any, error) {
	const maxKey = 64
	raw := p.src[p.pos+1:]
	n := bytes.IndexAny(raw[:min(len(raw), maxKey+1)], "\"\\")
	literal := n >= 0 && raw[n] == '"'
	if literal {
		if key, ok := p.keys[string(raw[:n])]; ok {
			p.pos += n + 2
			return key, nil
		}
	}
	value, err := p.str(true)
	if err != nil {
		return nil, err
	}
	key := any(value)
	if literal && len(p.keys) < 256 {
		if p.keys == nil {
			p.keys = make(map[string]any)
		}
		p.keys[value] = key
	}
	return key, nil
}

func (p *parser) tableKey() (any, error) {
	if err := p.skip(); err != nil {
		return nil, err
	}
	var key any
	var err error
	switch c := byteAt(p.src, p.pos); {
	case c == '"':
		key, err = p.stringKey()
	case c == '-' || isDigit(c):
		start := p.pos
		if _, err = p.number(false); err == nil {
			raw := p.src[start:p.pos]
			if k, ok := fastUintKey(raw); ok {
				key = k
			} else {
				// Lua treats equivalent numeric keys as one key.
				n, parseErr := strconv.ParseFloat(string(raw), 64)
				if parseErr != nil {
					return nil, p.fail("unsupported numeric key")
				}
				if n == 0 {
					n = 0
				}
				key = Number(strconv.FormatFloat(n, 'f', -1, 64))
			}
		}
	default:
		return nil, p.fail("a key must be a string or a number")
	}
	if err != nil {
		return nil, err
	}
	if err := p.skip(); err != nil {
		return nil, err
	}
	if !p.eat(']') {
		return nil, p.fail("expected ']'")
	}
	if err := p.skip(); err != nil {
		return nil, err
	}
	if !p.eat('=') {
		return nil, p.fail("expected '='")
	}
	return key, p.skip()
}

func fastUintKey(raw []byte) (any, bool) {
	if len(raw) == 0 || len(raw) > 15 {
		return nil, false
	}
	n := 0
	for _, c := range raw {
		if c < '0' || c > '9' {
			return nil, false
		}
		n = n*10 + int(c-'0')
	}
	if n >= 1 && n < len(smallPosKeys) {
		return smallPosKeys[n], true
	}
	return Number(raw), true
}

func byteAt(b []byte, i int) byte {
	if i < len(b) {
		return b[i]
	}

	return 0
}

// Get returns the value of a string key.
func (t *Table) Get(key string) (any, bool) {
	for _, e := range t.Entries {
		if k, ok := e.Key.(string); ok && k == key {
			return e.Value, true
		}
	}

	return nil, false
}

// List returns the values with positive whole-number keys, in key order.
func (t *Table) List() []any {
	type item struct {
		index int64
		value any
	}

	var items []item

	for _, e := range t.Entries {
		if n, ok := e.Key.(Number); ok {
			if i, err := strconv.ParseInt(string(n), 10, 64); err == nil && i >= 1 {
				items = append(items, item{i, e.Value})
			}
		}
	}

	slices.SortStableFunc(items, func(a, b item) int { return cmp.Compare(a.index, b.index) })

	out := make([]any, len(items))

	for i, it := range items {
		out[i] = it.value
	}

	return out
}

// ToJSON turns a parsed value into plain Go values for encoding/json. A table
// whose keys are exactly 1..n becomes a list. Any other table becomes an
// object. An empty table becomes an empty list.
func ToJSON(v any) (any, error) {
	switch x := v.(type) {
	case bool, string:
		return x, nil
	case Number:
		return json.Number(x), nil
	case *Table:
		return tableToJSON(x, 0)
	}

	return nil, fmt.Errorf("lua: cannot convert %T", v)
}

func tableToJSON(t *Table, depth int) (any, error) {
	if depth > maxDepth {
		return nil, fmt.Errorf("lua: tables are nested too deep")
	}

	isList := true
	seen := make(map[int64]bool, len(t.Entries))

	for _, e := range t.Entries {
		n, ok := e.Key.(Number)
		i, err := strconv.ParseInt(string(n), 10, 64)

		if !ok || err != nil || i < 1 || i > int64(len(t.Entries)) {
			isList = false

			break
		}

		seen[i] = true
	}

	if isList && len(seen) == len(t.Entries) {
		list := make([]any, len(t.Entries))

		for _, e := range t.Entries {
			i, _ := strconv.ParseInt(string(e.Key.(Number)), 10, 64)
			value, err := valueToJSON(e.Value, depth)

			if err != nil {
				return nil, err
			}

			list[i-1] = value
		}

		return list, nil
	}

	obj := make(map[string]any, len(t.Entries))

	for _, e := range t.Entries {
		var key string

		switch k := e.Key.(type) {
		case string:
			key = k
		case Number:
			key = string(k)
		}

		if _, dup := obj[key]; dup {
			return nil, fmt.Errorf("lua: key %q is set twice", key)
		}

		value, err := valueToJSON(e.Value, depth)

		if err != nil {
			return nil, err
		}

		obj[key] = value
	}

	return obj, nil
}

func valueToJSON(v any, depth int) (any, error) {
	if t, ok := v.(*Table); ok {
		return tableToJSON(t, depth+1)
	}

	return ToJSON(v)
}
