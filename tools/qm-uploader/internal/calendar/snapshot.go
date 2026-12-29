package calendar

import (
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"time"

	"tigerteam.gg/qm-uploader/internal/ascii"
	"tigerteam.gg/qm-uploader/internal/lua"
)

const (
	// Assignment is the global that the addon reads.
	Assignment = "TigerQuartermasterCalendar"
	// MaxFile is the largest file that the installer writes.
	MaxFile = 1280 * 1024
	// MaxReceipts is the most receipts that one file holds.
	MaxReceipts = 32
	// MaxEvents is the most events that one snapshot holds: enough to fill a month grid.
	MaxEvents = 80
	// maxStrings bounds the texts of one reply. The server lists at most 1500 names in a snapshot, and each name is in two lists (names and rows),
	// and a row can also hold a character name.
	maxStrings = 5_500
	// maxName is the longest name in bytes. The server cuts a name to 32 characters, and a character takes at most 4 bytes.
	maxName = 128
	// MaxSeq is the largest integer that Lua 5.1 represents without precision loss (2^53 - 1), matching MAX_SEQ in Calendar.lua.
	MaxSeq int64 = 1<<53 - 1
)

var (
	errSnapshot = errors.New("invalid calendar reply")
	// ErrSeqExhausted reports that no strictly higher safe Lua integer remains above the persisted sequence floor.
	ErrSeqExhausted = errors.New("calendar sequence number exhausted")
	errInvalidSeq   = errors.New("invalid calendar sequence number")
	eventStatus     = map[string]bool{"draft": true, "published": true, "cancelled": true}
	signupStates    = map[string]bool{"confirmed": true, "waiting": true}
	seats           = map[string]bool{"": true, "melee": true, "ranged": true}
)

// row is one line of a roster as the Discord card shows it. Class is a lowercase class key or empty. Seat is melee, ranged or empty.
type row struct {
	Name  string `json:"name"`
	Seq   int    `json:"seq"`
	Class string `json:"class"`
	Seat  string `json:"seat"`
	// Group is the planned raid group (1 to 8) that an officer saved. Nil when there is none.
	Group *int `json:"group,omitempty"`
	// Character is the game name (First Last) of the character of the sign-up. Empty when the member has none.
	Character string `json:"character,omitempty"`
}

type option struct {
	ID             string   `json:"id"`
	Label          string   `json:"label"`
	Capacity       *int     `json:"capacity"`
	Allowed        bool     `json:"allowed"`
	ConfirmedCount int      `json:"confirmed_count"`
	WaitingCount   int      `json:"waiting_count"`
	Confirmed      []string `json:"confirmed"`
	Waiting        []string `json:"waiting"`
	ConfirmedRows  []row    `json:"confirmed_rows"`
	WaitingRows    []row    `json:"waiting_rows"`
}

type mine struct {
	Option string `json:"option"`
	Status string `json:"status"`
}

type event struct {
	ID             string   `json:"id"`
	Version        int      `json:"version"`
	Kind           string   `json:"kind"`
	Unofficial     bool     `json:"unofficial"`
	Optional       bool     `json:"optional"`
	Title          string   `json:"title"`
	Notes          string   `json:"notes"`
	StartsAt       int64    `json:"starts_at"`
	EndsAt         int64    `json:"ends_at"`
	SignupClosesAt int64    `json:"signup_closes_at"`
	Day            string   `json:"day"`
	LocalDate      string   `json:"local_date"`
	LocalTime      string   `json:"local_time"`
	TimeZone       string   `json:"time_zone"`
	Status         string   `json:"status"`
	Held           bool     `json:"held"`
	Capacity       *int     `json:"capacity"`
	MineOrganizer  bool     `json:"mine_organizer"`
	CanEdit        bool     `json:"can_edit"`
	CanCancel      bool     `json:"can_cancel"`
	Mine           *mine    `json:"mine"`
	Options        []option `json:"options"`
}

type away struct {
	ID     string `json:"id"`
	From   string `json:"from"`
	To     string `json:"to"`
	Reason string `json:"reason"`
}

type viewer struct {
	CanManage bool     `json:"can_manage"`
	CanCreate []string `json:"can_create"`
}

type snapshot struct {
	Schema   int    `json:"schema"`
	Revision string `json:"revision"`
	Viewer   viewer `json:"viewer"`
	Away     []away `json:"away"`
	// CoversFrom and CoversTo are the guild days that the events list covers in full. More is true when the cap cut the list.
	CoversFrom string  `json:"covers_from"`
	CoversTo   string  `json:"covers_to"`
	More       bool    `json:"more"`
	Events     []event `json:"events"`
}

// checker counts the strings, so a reply cannot be larger than the addon accepts.
type checker struct{ strings int }

func (c *checker) text(value string, maxBytes int) bool {
	c.strings++
	return c.strings <= maxStrings && gameText(value, maxBytes)
}

func (c *checker) names(values []string, count int) bool {
	if values == nil || len(values) > 50 || len(values) > count {
		return false
	}
	for _, value := range values {
		if value == "" || !c.text(value, maxName) {
			return false
		}
	}
	return true
}

// rows checks the roster rows of one list. They are the names of that list, in the same order, each with its own data.
func (c *checker) rows(values []row, names []string) bool {
	if values == nil || len(values) != len(names) {
		return false
	}
	for i, value := range values {
		if value.Name != names[i] || !c.text(value.Name, maxName) || value.Seq < 1 || value.Seq > 1_000_000_000 || !ascii.LowerAlpha(value.Class, 0, 20) || !seats[value.Seat] {
			return false
		}
		if value.Group != nil && (*value.Group < 1 || *value.Group > 8) {
			return false
		}
		if value.Character != "" && !c.text(value.Character, maxName) {
			return false
		}
	}
	return true
}

func (c *checker) limit(value *int) bool { return value == nil || (*value >= 1 && *value <= 500) }

// valid checks the reply. The byte limits are twice the character limits of the server, because "|" can double.
func (c *checker) valid(s *snapshot) bool {
	if s.Schema != 1 || !ascii.PrefixedLowerHex(s.Revision, "k1-", 64) || s.Viewer.CanCreate == nil || len(s.Viewer.CanCreate) > 4 ||
		s.Away == nil || len(s.Away) > 10 || s.Events == nil || len(s.Events) > MaxEvents ||
		!ascii.Day(s.CoversFrom) || !ascii.Day(s.CoversTo) || s.CoversFrom > s.CoversTo {
		return false
	}
	for _, kind := range s.Viewer.CanCreate {
		if !slices.Contains(kinds, kind) {
			return false
		}
	}
	for _, a := range s.Away {
		if !c.text(a.ID, 40) || a.ID == "" || !ascii.Day(a.From) || !ascii.Day(a.To) || !c.text(a.Reason, 16) {
			return false
		}
	}
	for _, e := range s.Events {
		if !isEventID(e.ID) || e.Version < 1 || !slices.Contains(kinds, e.Kind) || !eventStatus[e.Status] || !c.text(e.Title, 480) || e.Title == "" ||
			!c.text(e.Notes, 1200) || e.StartsAt < 1 || e.EndsAt < e.StartsAt || e.SignupClosesAt < 0 || !ascii.Day(e.Day) ||
			!ascii.Day(e.LocalDate) || !ascii.Clock(e.LocalTime) || !c.text(e.TimeZone, 64) || !c.limit(e.Capacity) || len(e.Options) == 0 || len(e.Options) > 4 {
			return false
		}
		if e.Mine != nil && (!ascii.Token(e.Mine.Option, 1, 12, false) || !signupStates[e.Mine.Status]) {
			return false
		}
		for _, o := range e.Options {
			if !ascii.Token(o.ID, 1, 12, false) || !c.text(o.Label, 240) || o.Label == "" || !c.limit(o.Capacity) || o.ConfirmedCount < 0 || o.WaitingCount < 0 ||
				!c.names(o.Confirmed, o.ConfirmedCount) || !c.names(o.Waiting, o.WaitingCount) ||
				!c.rows(o.ConfirmedRows, o.Confirmed) || !c.rows(o.WaitingRows, o.Waiting) {
				return false
			}
		}
	}
	return true
}

func rowValues(values []row) []any {
	out := make([]any, len(values))
	for i, value := range values {
		item := map[string]any{"name": value.Name, "seq": int64(value.Seq), "class": value.Class, "seat": value.Seat}
		if value.Group != nil {
			item["group"] = int64(*value.Group)
		}
		if value.Character != "" {
			item["character"] = value.Character
		}
		out[i] = item
	}
	return out
}

func strs(values []string) []any {
	out := make([]any, len(values))
	for i, value := range values {
		out[i] = value
	}
	return out
}

func number(value *int) any {
	if value == nil {
		return nil
	}
	return int64(*value)
}

func (s *snapshot) value() map[string]any {
	events := make([]any, len(s.Events))
	for i, e := range s.Events {
		options := make([]any, len(e.Options))
		for j, o := range e.Options {
			options[j] = map[string]any{
				"id": o.ID, "label": o.Label, "capacity": number(o.Capacity), "allowed": o.Allowed,
				"confirmed_count": int64(o.ConfirmedCount), "waiting_count": int64(o.WaitingCount),
				"confirmed": strs(o.Confirmed), "waiting": strs(o.Waiting),
				"confirmed_rows": rowValues(o.ConfirmedRows), "waiting_rows": rowValues(o.WaitingRows),
			}
		}
		item := map[string]any{
			"id": e.ID, "version": int64(e.Version), "kind": e.Kind, "unofficial": e.Unofficial, "optional": e.Optional, "title": e.Title, "notes": e.Notes,
			"starts_at": e.StartsAt, "ends_at": e.EndsAt, "signup_closes_at": e.SignupClosesAt, "day": e.Day,
			"local_date": e.LocalDate, "local_time": e.LocalTime, "time_zone": e.TimeZone, "status": e.Status, "held": e.Held, "capacity": number(e.Capacity),
			"mine_organizer": e.MineOrganizer, "can_edit": e.CanEdit, "can_cancel": e.CanCancel, "options": options,
		}
		if e.Mine != nil {
			item["mine"] = map[string]any{"option": e.Mine.Option, "status": e.Mine.Status}
		}
		events[i] = item
	}
	notices := make([]any, len(s.Away))
	for i, a := range s.Away {
		notices[i] = map[string]any{"id": a.ID, "from": a.From, "to": a.To, "reason": a.Reason}
	}
	return map[string]any{
		"schema": int64(1), "revision": s.Revision,
		"viewer": map[string]any{"can_manage": s.Viewer.CanManage, "can_create": strs(s.Viewer.CanCreate)},
		"away":   notices, "events": events,
		"covers_from": s.CoversFrom, "covers_to": s.CoversTo, "more": s.More,
	}
}

// Export is one receipt as the file hands it to the addon.
type Export struct {
	CommandID string
	Receipt
}

// ReceiptsRevision identifies the receipts of a file, so the installer can tell that they changed.
func ReceiptsRevision(receipts []Export) string {
	// The times go in as UTC: the zone of the clock must not change the revision.
	normal := make([]Export, len(receipts))
	for i, r := range receipts {
		r.At, r.RetryAt, r.FirstAt = r.At.UTC(), r.RetryAt.UTC(), r.FirstAt.UTC()
		normal[i] = r
	}
	raw, _ := json.Marshal(normal)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:8])
}

func exports(receipts []Export, now time.Time) []any {
	sorted := append([]Export(nil), receipts...)
	slices.SortFunc(sorted, func(x, y Export) int {
		return cmp.Compare(x.CommandID, y.CommandID)
	})
	if len(sorted) > MaxReceipts {
		sorted = sorted[:MaxReceipts]
	}
	out := make([]any, 0, len(sorted))
	for _, r := range sorted {
		at := r.At
		if at.IsZero() {
			at = now
		}
		out = append(out, map[string]any{
			"command_id": r.CommandID, "op": r.Op, "subject": r.Subject, "outcome": r.Outcome, "reason": r.Reason,
			"message": r.Message, "result": r.Result, "event_id": r.EventID, "at": at.Unix(),
		})
	}
	return out
}

// NextSeq returns the next strictly increasing courier sequence number above floor in [1, MaxSeq].
// It uses now.UnixMilli when that is strictly higher than floor and within MaxSeq, keeping seq independent of generated_at.
func NextSeq(floor int64, now time.Time) (int64, error) {
	if floor < 0 || floor > MaxSeq {
		return 0, errInvalidSeq
	}
	if floor == MaxSeq {
		return 0, ErrSeqExhausted
	}
	next := floor + 1
	if sec := now.Unix(); sec >= 0 && sec <= MaxSeq/1000 {
		if ms := now.UnixMilli(); ms > next && ms <= MaxSeq {
			next = ms
		}
	}
	return next, nil
}

// Prepared is a validated server snapshot and receipt list ready to marshal with an explicit sequence number.
type Prepared struct {
	Revision         string
	ReceiptsRevision string
	value            map[string]any
}

// Prepare checks the server reply and receipts and prepares the Lua table without assigning seq or marshaling bytes.
func Prepare(raw []byte, receipts []Export, now time.Time) (Prepared, error) {
	var s snapshot
	if err := json.Unmarshal(raw, &s); err != nil {
		return Prepared{}, fmt.Errorf("%w: %v", errSnapshot, err)
	}
	var c checker
	if !c.valid(&s) {
		return Prepared{}, errSnapshot
	}
	for _, r := range receipts {
		if !ValidCommandID(r.CommandID) || !gameText(r.Message, 800) {
			return Prepared{}, errSnapshot
		}
	}
	value := s.value()
	receiptsRevision := ReceiptsRevision(receipts)
	value["generated_at"] = now.Unix()
	value["receipts_revision"] = receiptsRevision
	value["receipts"] = exports(receipts, now)
	return Prepared{Revision: s.Revision, ReceiptsRevision: receiptsRevision, value: value}, nil
}

// Table returns the prepared table. After Marshal it includes the same sequence as the file.
func (p Prepared) Table() map[string]any { return p.value }

// Marshal writes CalendarData.lua with seq, which must be in [1, MaxSeq].
func (p Prepared) Marshal(seq int64) ([]byte, error) {
	if p.value == nil {
		return nil, errSnapshot
	}
	if seq < 1 || seq > MaxSeq {
		return nil, errInvalidSeq
	}
	p.value["seq"] = seq
	file, err := lua.Marshal(Assignment, p.value)
	if err != nil {
		return nil, err
	}
	if len(file) > MaxFile {
		return nil, errors.New("the calendar file is too large")
	}
	return file, nil
}

// Render checks the reply of the server and returns the text of CalendarData.lua with the receipts of the commands that the saves still list.
// The courier slots hold the same bytes.
func Render(raw []byte, receipts []Export, now time.Time, seq int64) (revision, receiptsRevision string, file []byte, err error) {
	prepared, err := Prepare(raw, receipts, now)
	if err != nil {
		return "", "", nil, err
	}
	file, err = prepared.Marshal(seq)
	if err != nil {
		return "", "", nil, err
	}
	return prepared.Revision, prepared.ReceiptsRevision, file, nil
}

// FileRevisions are the server revision and the receipts revision that a written CalendarData.lua holds, or "" when it holds none.
func FileRevisions(file []byte) (revision, receiptsRevision string) {
	if match := ascii.LineField(file, `  ["revision"] = "`, `",`, func(b []byte) bool {
		return ascii.PrefixedLowerHex(string(b), "k1-", 64)
	}); match != nil {
		revision = string(match)
	}
	if match := ascii.LineField(file, `  ["receipts_revision"] = "`, `",`, func(b []byte) bool {
		return ascii.LowerHex(string(b), 16)
	}); match != nil {
		receiptsRevision = string(match)
	}
	return revision, receiptsRevision
}

// FileSeq is the safe top-level seq integer in a complete CalendarData.lua, or 0 when absent or outside [1, MaxSeq].
func FileSeq(file []byte) int64 {
	if !lua.Whole(file) {
		return 0
	}
	match := ascii.LineField(file, `  ["seq"] = `, `,`, func(b []byte) bool {
		return len(b) >= 1 && len(b) <= 16 && b[0] >= '1' && b[0] <= '9' && ascii.DigitsBytes(b[1:], 0, 15)
	})
	if match == nil {
		return 0
	}
	seq, err := strconv.ParseInt(string(match), 10, 64)
	if err != nil || seq < 1 || seq > MaxSeq {
		return 0
	}
	return seq
}
