package lua

import (
	"encoding/json"
	"errors"
	"strconv"
	"sync"
	"unicode/utf16"
	"unicode/utf8"
)

const maxJSONDepth = 1000

var (
	errInvalidJSON = errors.New("invalid JSON")

	jsonPlainStr = func() [256]bool {
		var t [256]bool
		for c := 0x20; c < utf8.RuneSelf; c++ {
			if c != '"' && c != '\\' {
				t[c] = true
			}
		}
		return t
	}()

	jsonPlainLowerKey = func() [256]bool {
		var t [256]bool
		for c := 0x20; c < utf8.RuneSelf; c++ {
			if c != '"' && c != '\\' && !(c >= 'A' && c <= 'Z') {
				t[c] = true
			}
		}
		return t
	}()

	jsonWS = func() [256]bool {
		var t [256]bool
		t[' '] = true
		t['\t'] = true
		t['\r'] = true
		t['\n'] = true
		return t
	}()

	smallJSONNums = func() [1025]any {
		var out [1025]any
		for i := range out {
			out[i] = json.Number(strconv.Itoa(i))
		}
		return out
	}()
)

// JSONMeta records non-canonical JSON input features observed during decoding.
type JSONMeta struct {
	InvalidUTF8  bool
	DuplicateKey bool
	NonLowerKey  bool
}

type jsonDecoder struct {
	src   []byte
	pos   int
	depth int
	meta  JSONMeta
	keys  map[string]string
	strs  map[string]any
}

var jsonDecPool = sync.Pool{
	New: func() any {
		return &jsonDecoder{
			keys: make(map[string]string, 64),
			strs: make(map[string]any, 64),
		}
	},
}

func getJSONDecoder(src []byte) *jsonDecoder {
	d := jsonDecPool.Get().(*jsonDecoder)
	d.src = src
	d.pos = 0
	d.depth = 0
	d.meta = JSONMeta{}
	return d
}

func putJSONDecoder(d *jsonDecoder) {
	d.src = nil
	if len(d.keys) > 0 {
		clear(d.keys)
	}
	if len(d.strs) > 0 {
		clear(d.strs)
	}
	jsonDecPool.Put(d)
}

func decodeJSON(src []byte) (any, JSONMeta, error) {
	d := getJSONDecoder(src)
	defer putJSONDecoder(d)

	d.skipWS()
	if d.pos >= len(d.src) {
		return nil, JSONMeta{}, errInvalidJSON
	}
	val, err := d.value()
	if err != nil {
		return nil, JSONMeta{}, err
	}
	d.skipWS()
	if d.pos != len(d.src) {
		return nil, JSONMeta{}, errInvalidJSON
	}
	return val, d.meta, nil
}

// DecodeJSON decodes a single RFC 8259 JSON value into plain Go values matching
// encoding/json.NewDecoder with UseNumber(), without reflection or streaming fetch buffers.
func DecodeJSON(src []byte) (any, error) {
	val, _, err := decodeJSON(src)
	return val, err
}

// DecodeJSONObject decodes a single JSON object into map[string]any with json.Number numbers.
func DecodeJSONObject(src []byte) (map[string]any, error) {
	obj, _, err := DecodeJSONObjectMeta(src)
	return obj, err
}

// DecodeJSONObjectMeta decodes a single JSON object and reports whether the raw input
// contained invalid UTF-8 bytes, duplicate keys, or non-lowercase ASCII keys.
func DecodeJSONObjectMeta(src []byte) (map[string]any, JSONMeta, error) {
	val, meta, err := decodeJSON(src)
	if err != nil {
		return nil, JSONMeta{}, err
	}
	obj, ok := val.(map[string]any)
	if !ok || obj == nil {
		return nil, JSONMeta{}, errInvalidJSON
	}
	return obj, meta, nil
}

func (d *jsonDecoder) skipWS() {
	src := d.src
	pos := d.pos
	for pos < len(src) && jsonWS[src[pos]] {
		pos++
	}
	d.pos = pos
}

func (d *jsonDecoder) value() (any, error) {
	if d.pos >= len(d.src) {
		return nil, errInvalidJSON
	}
	switch d.src[d.pos] {
	case '{':
		return d.object()
	case '[':
		return d.array()
	case '"':
		return d.stringValue()
	case 't':
		if d.pos+4 <= len(d.src) && string(d.src[d.pos:d.pos+4]) == "true" {
			d.pos += 4
			return boxedTrue, nil
		}
		return nil, errInvalidJSON
	case 'f':
		if d.pos+5 <= len(d.src) && string(d.src[d.pos:d.pos+5]) == "false" {
			d.pos += 5
			return boxedFalse, nil
		}
		return nil, errInvalidJSON
	case 'n':
		if d.pos+4 <= len(d.src) && string(d.src[d.pos:d.pos+4]) == "null" {
			d.pos += 4
			return nil, nil
		}
		return nil, errInvalidJSON
	case '-', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9':
		return d.number()
	default:
		return nil, errInvalidJSON
	}
}

func (d *jsonDecoder) object() (map[string]any, error) {
	d.pos++
	d.depth++
	if d.depth > maxJSONDepth {
		d.depth--
		return nil, errInvalidJSON
	}
	d.skipWS()
	if d.pos < len(d.src) && d.src[d.pos] == '}' {
		d.pos++
		d.depth--
		return map[string]any{}, nil
	}
	obj := make(map[string]any, 8)
	for {
		if d.pos >= len(d.src) || d.src[d.pos] != '"' {
			d.depth--
			return nil, errInvalidJSON
		}
		key, err := d.keyString()
		if err != nil {
			d.depth--
			return nil, err
		}
		d.skipWS()
		if d.pos >= len(d.src) || d.src[d.pos] != ':' {
			d.depth--
			return nil, errInvalidJSON
		}
		d.pos++
		d.skipWS()
		val, err := d.value()
		if err != nil {
			d.depth--
			return nil, err
		}
		prevLen := len(obj)
		obj[key] = val
		if len(obj) == prevLen {
			d.meta.DuplicateKey = true
		}
		d.skipWS()
		if d.pos >= len(d.src) {
			d.depth--
			return nil, errInvalidJSON
		}
		c := d.src[d.pos]
		if c == ',' {
			d.pos++
			d.skipWS()
			continue
		}
		if c == '}' {
			d.pos++
			d.depth--
			return obj, nil
		}
		d.depth--
		return nil, errInvalidJSON
	}
}

func (d *jsonDecoder) array() ([]any, error) {
	d.pos++
	d.depth++
	if d.depth > maxJSONDepth {
		d.depth--
		return nil, errInvalidJSON
	}
	d.skipWS()
	if d.pos < len(d.src) && d.src[d.pos] == ']' {
		d.pos++
		d.depth--
		return []any{}, nil
	}
	out := make([]any, 0, 8)
	for {
		val, err := d.value()
		if err != nil {
			d.depth--
			return nil, err
		}
		out = append(out, val)
		d.skipWS()
		if d.pos >= len(d.src) {
			d.depth--
			return nil, errInvalidJSON
		}
		c := d.src[d.pos]
		if c == ',' {
			d.pos++
			d.skipWS()
			continue
		}
		if c == ']' {
			d.pos++
			d.depth--
			return out, nil
		}
		d.depth--
		return nil, errInvalidJSON
	}
}

func (d *jsonDecoder) keyString() (string, error) {
	src := d.src
	start := d.pos + 1
	pos := start
	for pos < len(src) && jsonPlainLowerKey[src[pos]] {
		pos++
	}
	if pos < len(src) && src[pos] == '"' {
		d.pos = pos + 1
		raw := src[start:pos]
		if len(raw) <= 64 {
			if k, ok := d.keys[string(raw)]; ok {
				return k, nil
			}
			k := string(raw)
			if len(d.keys) < 256 {
				d.keys[k] = k
			}
			return k, nil
		}
		return string(raw), nil
	}
	d.meta.NonLowerKey = true
	return d.stringSlow(start, pos)
}

func (d *jsonDecoder) stringValue() (any, error) {
	src := d.src
	start := d.pos + 1
	pos := start
	for pos < len(src) && jsonPlainStr[src[pos]] {
		pos++
	}
	if pos < len(src) && src[pos] == '"' {
		d.pos = pos + 1
		raw := src[start:pos]
		if len(raw) <= 32 {
			if v, ok := d.strs[string(raw)]; ok {
				return v, nil
			}
			s := string(raw)
			v := any(s)
			if len(d.strs) < 256 {
				d.strs[s] = v
			}
			return v, nil
		}
		return string(raw), nil
	}
	s, err := d.stringSlow(start, pos)
	if err != nil {
		return nil, err
	}
	return s, nil
}

func (d *jsonDecoder) stringSlow(start, pos int) (string, error) {
	src := d.src
	n := len(src)
	var stackBuf [128]byte
	var out []byte
	if pos-start+32 <= len(stackBuf) {
		out = append(stackBuf[:0], src[start:pos]...)
	} else {
		out = make([]byte, pos-start, pos-start+32)
		copy(out, src[start:pos])
	}

	for pos < n {
		c := src[pos]
		if jsonPlainStr[c] {
			segStart := pos
			pos++
			for pos < n && jsonPlainStr[src[pos]] {
				pos++
			}
			out = append(out, src[segStart:pos]...)
			continue
		}
		if c == '"' {
			d.pos = pos + 1
			return string(out), nil
		}
		if c < 0x20 {
			return "", errInvalidJSON
		}
		if c == '\\' {
			pos++
			if pos >= n {
				return "", errInvalidJSON
			}
			esc := src[pos]
			pos++
			switch esc {
			case '"', '\\', '/':
				out = append(out, esc)
			case 'b':
				out = append(out, '\b')
			case 'f':
				out = append(out, '\f')
			case 'n':
				out = append(out, '\n')
			case 'r':
				out = append(out, '\r')
			case 't':
				out = append(out, '\t')
			case 'u':
				if pos+4 > n {
					return "", errInvalidJSON
				}
				r1, ok := parseHex4(src[pos : pos+4])
				if !ok {
					return "", errInvalidJSON
				}
				pos += 4
				if utf16.IsSurrogate(r1) {
					if pos+6 <= n && src[pos] == '\\' && src[pos+1] == 'u' {
						if r2, ok := parseHex4(src[pos+2 : pos+6]); ok {
							if combined := utf16.DecodeRune(r1, r2); combined != utf8.RuneError {
								pos += 6
								out = utf8.AppendRune(out, combined)
								continue
							}
						}
					}
					out = utf8.AppendRune(out, utf8.RuneError)
				} else {
					out = utf8.AppendRune(out, r1)
				}
			default:
				return "", errInvalidJSON
			}
			continue
		}
		// Non-ASCII UTF-8 byte sequence: replace invalid bytes with U+FFFD like encoding/json.
		r, size := utf8.DecodeRune(src[pos:])
		if r == utf8.RuneError && size == 1 {
			d.meta.InvalidUTF8 = true
			out = utf8.AppendRune(out, utf8.RuneError)
		} else {
			out = append(out, src[pos:pos+size]...)
		}
		pos += size
	}
	return "", errInvalidJSON
}

func parseHex4(b []byte) (rune, bool) {
	var r rune
	for i := 0; i < 4; i++ {
		c := b[i]
		var v rune
		switch {
		case c >= '0' && c <= '9':
			v = rune(c - '0')
		case c >= 'a' && c <= 'f':
			v = rune(c-'a') + 10
		case c >= 'A' && c <= 'F':
			v = rune(c-'A') + 10
		default:
			return 0, false
		}
		r = (r << 4) | v
	}
	return r, true
}

func (d *jsonDecoder) number() (any, error) {
	src := d.src
	n := len(src)
	start := d.pos
	pos := start
	if src[pos] == '-' {
		pos++
		if pos >= n {
			return nil, errInvalidJSON
		}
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
		return nil, errInvalidJSON
	}
	isSimpleInt := true
	if pos < n && src[pos] == '.' {
		isSimpleInt = false
		pos++
		if pos >= n || src[pos] < '0' || src[pos] > '9' {
			return nil, errInvalidJSON
		}
		for pos < n && src[pos] >= '0' && src[pos] <= '9' {
			pos++
		}
	}
	if pos < n && (src[pos] == 'e' || src[pos] == 'E') {
		isSimpleInt = false
		pos++
		if pos < n && (src[pos] == '+' || src[pos] == '-') {
			pos++
		}
		if pos >= n || src[pos] < '0' || src[pos] > '9' {
			return nil, errInvalidJSON
		}
		for pos < n && src[pos] >= '0' && src[pos] <= '9' {
			pos++
		}
	}
	d.pos = pos
	raw := src[start:pos]
	if isSimpleInt && raw[0] != '-' && len(raw) <= 4 {
		v := 0
		for _, ch := range raw {
			v = v*10 + int(ch-'0')
		}
		if v < len(smallJSONNums) {
			return smallJSONNums[v], nil
		}
	}
	return json.Number(raw), nil
}
