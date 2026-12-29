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
	"sync"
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

var (
	boxedTrue  any = true
	boxedFalse any = false

	identStartTable = func() [256]bool {
		var t [256]bool
		t['_'] = true
		for c := 'a'; c <= 'z'; c++ {
			t[c] = true
		}
		for c := 'A'; c <= 'Z'; c++ {
			t[c] = true
		}
		return t
	}()

	identContTable = func() [256]bool {
		t := identStartTable
		for c := '0'; c <= '9'; c++ {
			t[c] = true
		}
		return t
	}()

	plainStrTable = func() [256]bool {
		var t [256]bool
		for c := 0; c < utf8.RuneSelf; c++ {
			if c != '"' && c != '\\' && c != '\n' {
				t[c] = true
			}
		}
		return t
	}()

	smallPosKeys = func() [1025]any {
		var out [1025]any
		for i := 1; i < len(out); i++ {
			out[i] = Number(strconv.Itoa(i))
		}
		return out
	}()
)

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
	strVals   map[string]any
	numVals   map[string]any
	entryBuf  []Entry
	seenStack [maxDepth + 1]map[any]bool
}

var parserPool = sync.Pool{
	New: func() any { return &parser{} },
}

func getParser(src []byte) *parser {
	p := parserPool.Get().(*parser)
	p.src = src
	p.pos = 0
	p.line = 1
	p.depth = 0
	return p
}

func putParser(p *parser) {
	p.src = nil
	if len(p.entryBuf) > 0 {
		clear(p.entryBuf)
	}
	if cap(p.entryBuf) > 2048 {
		p.entryBuf = nil
	} else {
		p.entryBuf = p.entryBuf[:0]
	}
	if len(p.keys) > 0 {
		clear(p.keys)
	}
	if len(p.strVals) > 0 {
		clear(p.strVals)
	}
	if len(p.numVals) > 0 {
		clear(p.numVals)
	}
	parserPool.Put(p)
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
	p := getParser(src)
	defer putParser(p)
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

func isIdentStart(c byte) bool { return identStartTable[c] }

func isDigit(c byte) bool { return c >= '0' && c <= '9' }

// skip passes spaces and `--` line comments. A block comment is refused.
func (p *parser) skip() error {
	pos := p.pos
	src := p.src
	if pos >= len(src) {
		return nil
	}
	c := src[pos]
	if c > ' ' && c != '-' {
		return nil
	}
	return p.skipSlow()
}

func (p *parser) skipSlow() error {
	src := p.src
	n := len(src)
	pos := p.pos
	line := p.line
	for pos < n {
		c := src[pos]
		if c == ' ' || c == '\t' || c == '\r' {
			pos++
			continue
		}
		if c == '\n' {
			line++
			pos++
			continue
		}
		if c == '-' && pos+1 < n && src[pos+1] == '-' {
			if pos+2 < n && src[pos+2] == '[' && pos+3 < n && (src[pos+3] == '[' || src[pos+3] == '=') {
				p.pos, p.line = pos, line
				return p.fail("block comments are not supported")
			}
			pos += 2
			for pos < n && src[pos] != '\n' {
				pos++
			}
			continue
		}
		break
	}
	p.pos, p.line = pos, line
	return nil
}

func (p *parser) identBytes() ([]byte, error) {
	src := p.src
	pos := p.pos
	if pos >= len(src) || !identStartTable[src[pos]] {
		return nil, p.fail("expected a name")
	}
	start := pos
	pos++
	for pos < len(src) && identContTable[src[pos]] {
		pos++
	}
	p.pos = pos
	return src[start:pos], nil
}

func (p *parser) ident() (string, error) {
	b, err := p.identBytes()
	if err != nil {
		return "", err
	}
	return string(b), nil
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
		return p.strValue()
	case c == '-' || isDigit(c):
		return p.numberValue()
	case identStartTable[c]:
		word, _ := p.identBytes()
		switch string(word) {
		case "true":
			return boxedTrue, nil
		case "false":
			return boxedFalse, nil
		case "nil":
			return nil, nil
		}
		return nil, p.fail("unsupported word")
	}

	return nil, p.fail("unsupported character %q", c)
}

func (p *parser) scanNumber() ([]byte, error) {
	src := p.src
	n := len(src)
	start := p.pos
	pos := start
	if pos < n && src[pos] == '-' {
		pos++
	}
	if pos >= n {
		return nil, p.fail("unsupported number")
	}
	c := src[pos]
	if c == '0' {
		pos++
	} else if c >= '1' && c <= '9' {
		pos++
		for pos < n && src[pos] >= '0' && src[pos] <= '9' {
			pos++
		}
	} else {
		return nil, p.fail("unsupported number")
	}
	if pos >= n || (src[pos] != '.' && src[pos] != 'e' && src[pos] != 'E' && !identContTable[src[pos]]) {
		p.pos = pos
		return src[start:pos], nil
	}
	if pos < n && src[pos] == '.' {
		pos++
		if pos >= n || src[pos] < '0' || src[pos] > '9' {
			p.pos = pos
			return nil, p.fail("unsupported number")
		}
		for pos < n && src[pos] >= '0' && src[pos] <= '9' {
			pos++
		}
	}
	if pos < n && (src[pos] == 'e' || src[pos] == 'E') {
		pos++
		if pos < n && (src[pos] == '+' || src[pos] == '-') {
			pos++
		}
		if pos >= n || src[pos] < '0' || src[pos] > '9' {
			p.pos = pos
			return nil, p.fail("unsupported number")
		}
		for pos < n && src[pos] >= '0' && src[pos] <= '9' {
			pos++
		}
	}
	if pos < n && (identContTable[src[pos]] || src[pos] == '.') {
		p.pos = pos
		return nil, p.fail("unsupported number")
	}
	p.pos = pos
	return src[start:pos], nil
}

func (p *parser) numberValue() (any, error) {
	raw, err := p.scanNumber()
	if err != nil {
		return nil, err
	}
	if k, ok := smallPosNum(raw); ok {
		return k, nil
	}
	if len(raw) <= 16 {
		if cached, ok := p.numVals[string(raw)]; ok {
			return cached, nil
		}
		s := string(raw)
		v := any(Number(s))
		if len(p.numVals) < 256 {
			if p.numVals == nil {
				p.numVals = make(map[string]any, 32)
			}
			p.numVals[s] = v
		}
		return v, nil
	}
	return Number(raw), nil
}

func smallPosNum(raw []byte) (any, bool) {
	if len(raw) == 0 || len(raw) > 4 || raw[0] < '1' || raw[0] > '9' {
		return nil, false
	}
	n := int(raw[0] - '0')
	for i := 1; i < len(raw); i++ {
		c := raw[i]
		if c < '0' || c > '9' {
			return nil, false
		}
		n = n*10 + int(c-'0')
	}
	if n < len(smallPosKeys) {
		return smallPosKeys[n], true
	}
	return nil, false
}

func (p *parser) strValue() (any, error) {
	src := p.src
	start := p.pos + 1
	pos := start
	for pos < len(src) && plainStrTable[src[pos]] {
		pos++
	}
	if pos < len(src) && src[pos] == '"' {
		p.pos = pos + 1
		raw := src[start:pos]
		if len(raw) <= 32 {
			if cached, ok := p.strVals[string(raw)]; ok {
				return cached, nil
			}
			s := string(raw)
			v := any(s)
			if len(p.strVals) < 512 {
				if p.strVals == nil {
					p.strVals = make(map[string]any, 64)
				}
				p.strVals[s] = v
			}
			return v, nil
		}
		return string(raw), nil
	}
	s, err := p.str(true)
	if err != nil {
		return nil, err
	}
	return s, nil
}

func (p *parser) str(keep bool) (string, error) {
	src := p.src
	start := p.pos + 1
	pos := start
	for pos < len(src) && plainStrTable[src[pos]] {
		pos++
	}
	if pos < len(src) && src[pos] == '"' {
		p.pos = pos + 1
		if !keep {
			return "", nil
		}
		return string(src[start:pos]), nil
	}
	p.pos = pos
	var stackBuf [128]byte
	var out []byte
	if keep {
		if pos-start+16 <= len(stackBuf) {
			out = append(stackBuf[:0], src[start:pos]...)
		} else {
			out = make([]byte, pos-start, pos-start+16)
			copy(out, src[start:pos])
		}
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

func (p *parser) getSeen(depth int) map[any]bool {
	seen := p.seenStack[depth]
	if seen == nil {
		seen = make(map[any]bool, 16)
		p.seenStack[depth] = seen
	}
	return seen
}

func (p *parser) table() (*Table, error) {
	p.pos++
	p.depth++
	if p.depth > maxDepth {
		p.depth--
		return nil, p.fail("tables are nested too deep")
	}

	base := len(p.entryBuf)
	var seen map[any]bool
	var smallKeys [8]string
	smallCount := 0
	position := 0
	initialPos := 0

	cleanup := func() {
		if seen != nil {
			clear(seen)
		}
		if len(p.entryBuf) > base {
			clear(p.entryBuf[base:])
			p.entryBuf = p.entryBuf[:base]
		}
		p.depth--
	}

	for {
		if err := p.skip(); err != nil {
			cleanup()
			return nil, err
		}
		if p.eat('}') {
			count := len(p.entryBuf) - base
			t := &Table{}
			if count > 0 {
				t.Entries = make([]Entry, count)
				copy(t.Entries, p.entryBuf[base:])
			}
			cleanup()
			return t, nil
		}

		var key any
		if p.eat('[') {
			var err error
			key, err = p.tableKey()
			if err != nil {
				cleanup()
				return nil, err
			}
			if seen == nil {
				if ks, isStr := key.(string); isStr && position == 0 && smallCount < len(smallKeys) {
					for i := 0; i < smallCount; i++ {
						if smallKeys[i] == ks {
							cleanup()
							return nil, p.fail("a key is set twice")
						}
					}
					smallKeys[smallCount] = ks
					smallCount++
				} else {
					seen = p.getSeen(p.depth)
					for i := 0; i < smallCount; i++ {
						seen[smallKeys[i]] = true
					}
					initialPos = position
					if initialPos > 0 && isInInitialPos(key, initialPos) {
						cleanup()
						return nil, p.fail("a key is set twice")
					}
					if seen[key] {
						cleanup()
						return nil, p.fail("a key is set twice")
					}
					seen[key] = true
				}
			} else {
				if initialPos > 0 && isInInitialPos(key, initialPos) {
					cleanup()
					return nil, p.fail("a key is set twice")
				}
				if seen[key] {
					cleanup()
					return nil, p.fail("a key is set twice")
				}
				seen[key] = true
			}
		} else {
			position++
			key = posKey(position)
			if seen == nil && smallCount > 0 {
				seen = p.getSeen(p.depth)
				for i := 0; i < smallCount; i++ {
					seen[smallKeys[i]] = true
				}
			}
			if seen != nil {
				if seen[key] {
					cleanup()
					return nil, p.fail("a key is set twice")
				}
				seen[key] = true
			}
		}

		val, err := p.value()
		if err != nil {
			cleanup()
			return nil, err
		}
		if val != nil {
			p.entryBuf = append(p.entryBuf, Entry{Key: key, Value: val})
		}

		if err := p.skip(); err != nil {
			cleanup()
			return nil, err
		}
		if !p.eat(',') && byteAt(p.src, p.pos) != '}' {
			cleanup()
			return nil, p.fail("expected ',' or '}'")
		}
	}
}

// skipTable validates a table without allocating keys, values, or map entries for small string-keyed records.
func (p *parser) skipTable() error {
	p.pos++
	p.depth++
	if p.depth > maxDepth {
		p.depth--
		return p.fail("tables are nested too deep")
	}

	var seen map[any]bool
	var smallKeys [8][]byte
	smallCount := 0
	position := 0
	initialPos := 0

	promoteSmall := func() map[any]bool {
		s := p.getSeen(p.depth)
		for i := 0; i < smallCount; i++ {
			s[string(smallKeys[i])] = true
		}
		return s
	}

	var err error
	for {
		if err = p.skip(); err != nil {
			break
		}
		if p.eat('}') {
			break
		}
		if p.eat('[') {
			// Fast path: plain unescaped ASCII string key inside a small string-keyed table.
			if seen == nil && position == 0 && smallCount < len(smallKeys) {
				if err = p.skip(); err != nil {
					break
				}
				if p.pos < len(p.src) && p.src[p.pos] == '"' {
					src := p.src
					start := p.pos + 1
					pos := start
					for pos < len(src) && plainStrTable[src[pos]] {
						pos++
					}
					if pos < len(src) && src[pos] == '"' {
						rawKey := src[start:pos]
						p.pos = pos + 1
						if err = p.skip(); err != nil {
							break
						}
						if !p.eat(']') {
							err = p.fail("expected ']'")
							break
						}
						if err = p.skip(); err != nil {
							break
						}
						if !p.eat('=') {
							err = p.fail("expected '='")
							break
						}
						if err = p.skip(); err != nil {
							break
						}
						dup := false
						for i := 0; i < smallCount; i++ {
							if bytes.Equal(smallKeys[i], rawKey) {
								dup = true
								break
							}
						}
						if dup {
							err = p.fail("a key is set twice")
							break
						}
						smallKeys[smallCount] = rawKey
						smallCount++
						goto skipVal
					}
				}
			}
			var key any
			key, err = p.tableKey()
			if err != nil {
				break
			}
			if seen == nil {
				seen = promoteSmall()
				initialPos = position
			}
			if initialPos > 0 && isInInitialPos(key, initialPos) {
				err = p.fail("a key is set twice")
				break
			}
			if seen[key] {
				err = p.fail("a key is set twice")
				break
			}
			seen[key] = true
		} else {
			position++
			if seen == nil && smallCount > 0 {
				seen = promoteSmall()
			}
			if seen != nil {
				key := posKey(position)
				if seen[key] {
					err = p.fail("a key is set twice")
					break
				}
				seen[key] = true
			}
		}
	skipVal:
		if err = p.skipValue(); err != nil {
			break
		}
		if err = p.skip(); err != nil {
			break
		}
		if !p.eat(',') && byteAt(p.src, p.pos) != '}' {
			err = p.fail("expected ',' or '}'")
			break
		}
	}
	if seen != nil {
		clear(seen)
	}
	p.depth--
	return err
}

func (p *parser) walkTable(visit func(any, *parser) error) error {
	if visit == nil {
		return p.skipTable()
	}
	p.pos++
	p.depth++
	if p.depth > maxDepth {
		p.depth--
		return p.fail("tables are nested too deep")
	}

	var seen map[any]bool
	position := 0
	initialPos := 0
	var err error
	for {
		if err = p.skip(); err != nil {
			break
		}
		if p.eat('}') {
			break
		}
		var key any
		if p.eat('[') {
			key, err = p.tableKey()
			if err != nil {
				break
			}
			if seen == nil {
				seen = p.getSeen(p.depth)
				initialPos = position
			}
			if initialPos > 0 && isInInitialPos(key, initialPos) {
				err = p.fail("a key is set twice")
				break
			}
			if seen[key] {
				err = p.fail("a key is set twice")
				break
			}
			seen[key] = true
		} else {
			position++
			key = posKey(position)
			if seen != nil {
				if seen[key] {
					err = p.fail("a key is set twice")
					break
				}
				seen[key] = true
			}
		}
		if err = visit(key, p); err != nil {
			break
		}
		if err = p.skip(); err != nil {
			break
		}
		if !p.eat(',') && byteAt(p.src, p.pos) != '}' {
			err = p.fail("expected ',' or '}'")
			break
		}
	}
	if seen != nil {
		clear(seen)
	}
	p.depth--
	return err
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
	src := p.src
	start := p.pos + 1
	limit := min(len(src), start+maxKey+1)
	pos := start
	for pos < limit && plainStrTable[src[pos]] {
		pos++
	}
	if pos < limit && src[pos] == '"' {
		raw := src[start:pos]
		if key, ok := p.keys[string(raw)]; ok {
			p.pos = pos + 1
			return key, nil
		}
		value := string(raw)
		p.pos = pos + 1
		key := any(value)
		if len(p.keys) < 256 {
			if p.keys == nil {
				p.keys = make(map[string]any, 32)
			}
			p.keys[value] = key
		}
		return key, nil
	}
	value, err := p.str(true)
	if err != nil {
		return nil, err
	}
	return any(value), nil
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
		var raw []byte
		if raw, err = p.scanNumber(); err == nil {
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
