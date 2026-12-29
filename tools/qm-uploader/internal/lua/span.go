package lua

import (
	"bytes"
	"cmp"
	"slices"
	"strconv"
)

// Span refers to a checked value in a SavedVariables file.
type Span struct {
	src []byte
}

// Lookup validates a SavedVariables file and locates one assignment.
func Lookup(src []byte, name string) (Span, error) {
	var span Span
	err := assignments(src, func(key string, p *parser) error {
		start := p.pos
		if err := p.skipValue(); err != nil {
			return err
		}
		if key == name {
			span = Span{p.src[start:p.pos]}
		}
		return nil
	})
	return span, err
}

// Root validates a SavedVariables file once and indexes the immediate fields of the table that name is set to, in
// the same walk. A name that is not set to a table has no fields. It replaces Lookup followed by Fields, which walks
// the table twice.
func Root(src []byte, name string) (map[any]Span, error) {
	var fields map[any]Span
	err := assignments(src, func(key string, p *parser) error {
		if key != name || byteAt(p.src, p.pos) != '{' {
			return p.skipValue()
		}
		fields = map[any]Span{}
		return p.walkTable(func(k any, p *parser) error {
			start := p.pos
			if err := p.skipValue(); err != nil {
				return err
			}
			fields[k] = Span{p.src[start:p.pos]}
			return nil
		})
	})
	if err != nil {
		return nil, err
	}
	return fields, nil
}

func (p *parser) skipValue() error {
	switch c := byteAt(p.src, p.pos); {
	case c == '{':
		return p.walkTable(func(_ any, p *parser) error { return p.skipValue() })
	case c == '"':
		_, err := p.str(false)
		return err
	case c == '-' || isDigit(c):
		_, err := p.number(false)
		return err
	default:
		_, err := p.value()
		return err
	}
}

// Fields indexes the immediate fields of a table without decoding their values.
func (s Span) Fields() map[any]Span {
	if byteAt(s.src, 0) != '{' {
		return nil
	}
	p := parser{src: s.src, line: 1}
	fields := map[any]Span{}
	// Lookup has already checked the whole source.
	_ = p.walkTable(func(key any, p *parser) error {
		start := p.pos
		if err := p.skipValue(); err != nil {
			return err
		}
		fields[key] = Span{p.src[start:p.pos]}
		return nil
	})
	return fields
}

// Table decodes a selected table value. It returns nil for any other value.
func (s Span) Table() *Table {
	if byteAt(s.src, 0) != '{' {
		return nil
	}
	p := parser{src: s.src, line: 1}
	// Root has already checked the whole source.
	t, _ := p.table()
	return t
}

// IsTable reports whether the span is a table constructor.
func (s Span) IsTable() bool { return byteAt(s.src, 0) == '{' }

// IsTrue reports whether the span is the literal true.
func (s Span) IsTrue() bool { return bytes.Equal(s.src, []byte("true")) }

// IsFalse reports whether the span is the literal false.
func (s Span) IsFalse() bool { return bytes.Equal(s.src, []byte("false")) }

// String decodes a selected string value.
func (s Span) String() (string, bool) {
	if byteAt(s.src, 0) != '"' {
		return "", false
	}
	p := parser{src: s.src, line: 1}
	value, err := p.str(true)
	return value, err == nil
}

// Integer decodes a selected integer value.
func (s Span) Integer() (int64, bool) {
	c := byteAt(s.src, 0)
	if c != '-' && !isDigit(c) {
		return 0, false
	}
	value, err := strconv.ParseInt(string(s.src), 10, 64)
	return value, err == nil
}

// IsNil reports if a field has no value.
func (s Span) IsNil() bool {
	return len(s.src) == 0 || bytes.Equal(s.src, []byte("nil"))
}

// SortedEntries returns list values in order of their positive integer keys.
func SortedEntries(entries map[any]Span) []Span {
	type item struct {
		index int64
		span  Span
	}
	var items []item
	for key, span := range entries {
		number, ok := key.(Number)
		if !ok {
			continue
		}
		index, err := strconv.ParseInt(string(number), 10, 64)
		if err != nil || index < 1 {
			continue
		}
		items = append(items, item{index, span})
	}
	slices.SortFunc(items, func(x, y item) int {
		return cmp.Compare(x.index, y.index)
	})
	spans := make([]Span, len(items))
	for i, it := range items {
		spans[i] = it.span
	}
	return spans
}
