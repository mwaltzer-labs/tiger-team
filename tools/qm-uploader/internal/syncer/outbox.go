// Package syncer reads the addon's SavedVariables, sends new events and writes Data.lua.
package syncer

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"slices"
	"strconv"

	"tigerteam.gg/qm-uploader/internal/lua"
)

// MaxBatchEvents is the most events the server accepts in one call.
const MaxBatchEvents = 500

// MaxBatchBytes keeps a batch well under the 256 KB body limit of the server.
const MaxBatchBytes = 200 * 1024

var addonVersionPattern = regexp.MustCompile(`^[0-9]{1,8}\.[0-9]{1,8}\.[0-9]{1,8}$`)

var installIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)

// Event is one outbox event as it will be sent.
type Event struct {
	Seq int64
	Raw json.RawMessage
}

// Outbox is what the uploader needs from the addon's saved file.
type Outbox struct {
	bench        []benchSpan
	InstallID    string
	AddonVersion string
	AckedSeq     int64 // acked_seq in the file: copied from Data.lua by the addon at load
	Events       []Event
	Skipped      int // outbox entries that are not valid events
}

var (
	// ErrSaveTooLarge means the SavedVariables file exceeds the 64 MiB parser limit.
	ErrSaveTooLarge = errors.New("the saved addon file is too large")
	// ErrSaveChanged means the SavedVariables file changed while being read.
	ErrSaveChanged = errors.New("the saved addon file changed during read")
	// ErrConflictingSeq means two events share the same seq with different payloads.
	ErrConflictingSeq = errors.New("conflicting events share the same sequence number")
)

// ReadOutbox parses a SavedVariables file and reads TigerQuartermasterDB.
func ReadOutbox(path string) (*Outbox, error) {
	data, err := readStableFile(path, nil)

	if err != nil {
		return nil, err
	}

	return ParseOutbox(data)
}

func readStableFile(path string, afterRead func()) ([]byte, error) {
	pre, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if !pre.Mode().IsRegular() {
		return nil, errors.New("the saved addon file is not a regular file")
	}
	if pre.Size() > lua.MaxSource {
		return nil, ErrSaveTooLarge
	}

	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	before, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !before.Mode().IsRegular() {
		return nil, errors.New("the saved addon file is not a regular file")
	}
	if before.Size() > lua.MaxSource {
		return nil, ErrSaveTooLarge
	}

	raw, err := readSized(f, before.Size())
	if err != nil {
		return nil, err
	}
	if afterRead != nil {
		afterRead()
	}

	after, err := os.Stat(path)
	if err != nil || after.Size() != before.Size() || after.ModTime().UnixNano() != before.ModTime().UnixNano() || !os.SameFile(before, after) {
		return nil, ErrSaveChanged
	}

	return raw, nil
}

func readSized(r io.Reader, size int64) ([]byte, error) {
	raw := make([]byte, size)
	if _, err := io.ReadFull(r, raw); err != nil {
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, ErrSaveChanged
		}
		return nil, err
	}

	var more [1]byte
	n, err := r.Read(more[:])
	if n != 0 {
		return nil, ErrSaveChanged
	}
	if err == nil {
		return nil, io.ErrNoProgress
	}
	if !errors.Is(err, io.EOF) {
		return nil, err
	}

	return raw, nil
}

// ParseOutbox reads the saved variable text.
func ParseOutbox(src []byte) (*Outbox, error) {
	vars, err := lua.Parse(src)

	if err != nil {
		return nil, err
	}

	db, ok := vars["TigerQuartermasterDB"].(*lua.Table)

	if !ok {
		return nil, errors.New("TigerQuartermasterDB is missing")
	}

	out := &Outbox{bench: benchQueue(db)}

	id, _ := db.Get("install_id")
	out.InstallID, _ = id.(string)

	if !installIDPattern.MatchString(out.InstallID) {
		return nil, errors.New("install_id is missing or not valid")
	}

	if v, _ := db.Get("addon_version"); v != nil {
		if version, ok := v.(string); ok && addonVersionPattern.MatchString(version) {
			out.AddonVersion = version
		}
	}

	if v, ok := db.Get("acked_seq"); ok {
		out.AckedSeq, _ = toInt(v)
	}

	raw, ok := db.Get("outbox")

	if !ok {
		return out, nil
	}

	list, ok := raw.(*lua.Table)

	if !ok {
		return nil, errors.New("outbox is not a table")
	}

	seen := map[int64]json.RawMessage{}

	for _, item := range list.List() {
		if tbl, ok := item.(*lua.Table); ok {
			seqValue, _ := tbl.Get("seq")
			if seq, ok := toInt(seqValue); ok && seq > 0 {
				if value, jsonErr := lua.ToJSON(tbl); jsonErr == nil {
					if rawBytes, marshalErr := json.Marshal(value); marshalErr == nil {
						if prior, dup := seen[seq]; dup {
							if !sameEventPayload(prior, rawBytes) {
								return nil, fmt.Errorf("%w: seq %d", ErrConflictingSeq, seq)
							}

							continue
						}

						seen[seq] = rawBytes
					}
				}
			}
		}

		ev, err := toEvent(item)

		if err != nil {
			out.Skipped++

			continue
		}

		out.Events = append(out.Events, ev)
	}

	return out, nil
}

func toInt(v any) (int64, bool) {
	n, ok := v.(lua.Number)

	if !ok {
		return 0, false
	}

	i, err := strconv.ParseInt(string(n), 10, 64)

	// A number above the range comes back as the largest int64. As acked_seq it would hide every event.
	if err != nil {
		return 0, false
	}

	return i, true
}

func toEvent(item any) (Event, error) {
	table, ok := item.(*lua.Table)

	if !ok {
		return Event{}, errors.New("not a table")
	}

	seqValue, _ := table.Get("seq")
	seq, ok := toInt(seqValue)

	if !ok || seq < 1 {
		return Event{}, errors.New("no seq")
	}

	if kind, _ := table.Get("kind"); kind == nil {
		return Event{}, errors.New("no kind")
	}

	if at, _ := table.Get("at"); at == nil {
		return Event{}, errors.New("no at")
	}

	value, err := lua.ToJSON(table)

	if err != nil {
		return Event{}, err
	}

	raw, err := json.Marshal(value)

	if err != nil {
		return Event{}, err
	}

	return Event{Seq: seq, Raw: raw}, nil
}

func sameEventPayload(a, b json.RawMessage) bool {
	if bytes.Equal(a, b) {
		return true
	}
	if len(a) == 0 || len(b) == 0 {
		return false
	}

	canonA, okA := canonicalJSON(a)
	canonB, okB := canonicalJSON(b)

	return okA && okB && bytes.Equal(canonA, canonB)
}

func canonicalJSON(raw json.RawMessage) ([]byte, bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()

	var value any
	if err := dec.Decode(&value); err != nil {
		return nil, false
	}

	out, err := json.Marshal(value)
	if err != nil {
		return nil, false
	}

	return out, true
}

// Pending returns the events with seq above acked, in seq order, one for each seq.
// Identical duplicates for the same seq are deduplicated; conflicting payloads return ErrConflictingSeq.
func Pending(events []Event, acked int64) ([]Event, error) {
	var out []Event

	seen := map[int64]json.RawMessage{}

	for _, e := range events {
		if e.Seq <= acked {
			continue
		}

		if prior, dup := seen[e.Seq]; dup {
			if !sameEventPayload(prior, e.Raw) {
				return nil, fmt.Errorf("%w: seq %d", ErrConflictingSeq, e.Seq)
			}

			continue
		}

		seen[e.Seq] = e.Raw
		out = append(out, e)
	}

	slices.SortFunc(out, func(x, y Event) int {
		return cmp.Compare(x.Seq, y.Seq)
	})

	return out, nil
}

// FirstBatch cuts the first batch from events: at most maxEvents and about maxBytes of JSON.
// It always takes at least one event. It returns the events that were taken.
func FirstBatch(events []Event, maxEvents, maxBytes int) []Event {
	size := 0

	for i, e := range events {
		if i >= maxEvents || (i > 0 && size+len(e.Raw)+1 > maxBytes) {
			return events[:i]
		}

		size += len(e.Raw) + 1
	}

	return events
}

// Raws returns the JSON of the events.
func Raws(events []Event) []json.RawMessage {
	out := make([]json.RawMessage, len(events))

	for i, e := range events {
		out[i] = e.Raw
	}

	return out
}
