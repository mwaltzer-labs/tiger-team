// Package calendar is the guild calendar contract of the member installer: the commands that a member
// queues in the game, the receipts that the installer keeps, and the snapshot that becomes CalendarData.lua.
//
// A command is immutable. The installer sends the same bytes for the same command id, records the outcome
// of each attempt, and never sends a command again once it has an outcome. The member is never named in a
// command: the server takes the member from the update key.
package calendar

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"tigerteam.gg/qm-uploader/internal/ascii"
	"tigerteam.gg/qm-uploader/internal/lua"
)

const (
	// Version is the version of the outbox table and of the private state file.
	Version = 1
	// MaxQueue is the number of commands that one pass reads from one save.
	MaxQueue = 16
	// maxScanned bounds the entries of one queue table.
	maxScanned = 64
	// MaxBody is the largest request body that the server takes.
	MaxBody = 8192
	// RetryHorizon is how long after its first attempt the installer still sends a command whose outcome is
	// not known. The server keeps the first outcome of a command for 14 days.
	RetryHorizon = 7 * 24 * time.Hour
)

// ValidCommandID reports whether id is a command id that the contract and the game file can carry.
func ValidCommandID(id string) bool { return ascii.Token(id, 8, 120, true) }

// Op is one kind of command.
type Op string

const (
	OpSignup     Op = "signup"
	OpWithdraw   Op = "withdraw"
	OpAway       Op = "away"
	OpAwayRemove Op = "away_remove"
	OpCreate     Op = "create"
	OpEdit       Op = "edit"
	OpReschedule Op = "reschedule"
	OpCancel     Op = "cancel"
)

func isEventID(id string) bool { return ascii.LowerHex(id, 16) }

type kind int

const (
	kindEvent kind = iota
	kindVersion
	kindText
	kindNotes
	kindDate
	kindClock
	kindEnum
	kindInt
	kindLimit
	kindBool
)

// field is one field of a command. A required field must be present. An optional field that is absent is not sent.
type field struct {
	name     string
	kind     kind
	required bool
	min, max int64
	values   []string
}

var (
	reasons = []string{"work", "family", "travel", "other"}
	kinds   = []string{"dungeon", "battleground", "raid", "general"}
)

// specs are the fields of each op. The server checks the same fields again and refuses an unknown one.
var specs = map[Op][]field{
	OpSignup:     {{name: "event_id", kind: kindEvent, required: true}, {name: "option", kind: kindText, required: true, max: 60}},
	OpWithdraw:   {{name: "event_id", kind: kindEvent, required: true}},
	OpAway:       {{name: "from", kind: kindDate, required: true}, {name: "to", kind: kindDate, required: true}, {name: "reason", kind: kindEnum, required: true, values: reasons}},
	OpAwayRemove: {{name: "notice_id", kind: kindText, required: true, max: 40}},
	OpCreate: {
		{name: "kind", kind: kindEnum, required: true, values: kinds}, {name: "title", kind: kindText, required: true, max: 120},
		{name: "notes", kind: kindNotes, max: 2000}, {name: "date", kind: kindDate, required: true}, {name: "time", kind: kindClock, required: true},
		{name: "time_zone", kind: kindText, max: 64}, {name: "duration_minutes", kind: kindInt, min: 15, max: 1440},
		{name: "capacity", kind: kindLimit}, {name: "raid_size", kind: kindInt, min: 10, max: 40}, {name: "optional", kind: kindBool},
	},
	OpEdit: {
		{name: "event_id", kind: kindEvent, required: true}, {name: "version", kind: kindVersion, required: true},
		{name: "title", kind: kindText, max: 120}, {name: "notes", kind: kindNotes, max: 2000}, {name: "capacity", kind: kindLimit}, {name: "optional", kind: kindBool},
	},
	OpReschedule: {
		{name: "event_id", kind: kindEvent, required: true}, {name: "version", kind: kindVersion, required: true},
		{name: "date", kind: kindDate, required: true}, {name: "time", kind: kindClock, required: true},
	},
	OpCancel: {{name: "event_id", kind: kindEvent, required: true}, {name: "version", kind: kindVersion, required: true}},
}

// Command is one queued request of a member.
type Command struct {
	ID string
	Op Op
	// Fields are the checked fields of the op, ready for the request body.
	Fields map[string]any
	// Problem is the reason the installer does not send this command.
	Problem string
}

// KnownOp is the op of a command when the contract has it, and empty otherwise.
func (c Command) KnownOp() string {
	if _, ok := specs[c.Op]; ok {
		return string(c.Op)
	}
	return ""
}

// Body is the request body. It is the same bytes for every replay of the command.
func (c Command) Body() ([]byte, error) {
	if c.Problem != "" {
		return nil, errors.New("the command has a problem")
	}
	body := map[string]any{"command_id": c.ID, "op": string(c.Op)}
	for name, value := range c.Fields {
		body[name] = value
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	if len(raw) > MaxBody {
		return nil, errors.New("the calendar request exceeds its limit")
	}
	return raw, nil
}

// Digest identifies the content of a command. A command that keeps its id and changes its content is not the same command.
func (c Command) Digest() string {
	raw, err := json.Marshal(struct {
		ID     string         `json:"id"`
		Op     Op             `json:"op"`
		Fields map[string]any `json:"fields"`
	}{c.ID, c.Op, c.Fields})
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// Subject is what a command acts on. With the op it names the command on the wire, so the addon can tell that a receipt
// belongs to the command that it queued under an id. It is empty when the command has no valid subject.
func (c Command) Subject() string {
	text := func(name string) string {
		value, _ := c.Fields[name].(string)
		return value
	}
	switch c.Op {
	case OpSignup, OpWithdraw, OpEdit, OpReschedule, OpCancel:
		return text("event_id")
	case OpAway:
		return text("from") + ":" + text("to")
	case OpAwayRemove:
		return text("notice_id")
	case OpCreate:
		return text("kind") + ":" + text("date") + ":" + text("time")
	}
	return ""
}

// Outbox is the queued work of one game account.
type Outbox struct {
	// BindingID is the work order binding that the addon wrote when it queued the commands. The installer sends
	// nothing of a save whose binding is not the current one.
	BindingID string
	// Commands are the first MaxQueue commands in queue order.
	Commands []Command
	// IDs are every command id of the save. A receipt of an id that is still in a save is kept, so a settled command cannot be sent again.
	IDs []string
}

// Read decodes the calendar outbox of one saved addon file. A save without the table, or with another version, has no commands.
func Read(src []byte) (Outbox, error) {
	root, err := lua.Root(src, "TigerQuartermasterDB")
	if err != nil {
		return Outbox{}, err
	}
	return Decode(root)
}

// Decode reads the outbox from the fields of TigerQuartermasterDB that lua.Root indexed.
func Decode(root map[any]lua.Span) (Outbox, error) {
	table := root["calendar"].Fields()
	out := Outbox{}
	if v, _ := table["v"].Integer(); v != Version {
		return out, nil
	}
	if id, ok := table["binding_id"].String(); ok && ascii.LowerHex(id, 32) {
		out.BindingID = id
	}
	queue := table["queue"]
	entries := queue.Fields()
	if entries == nil && !queue.IsNil() {
		return out, errors.New("the calendar queue is not a table")
	}
	if len(entries) > maxScanned {
		return out, errors.New("the calendar outbox has too many entries")
	}
	// Every scanned entry counts for a duplicate id, not only the first MaxQueue.
	seen := map[string]int{}
	for _, span := range lua.SortedEntries(entries) {
		command := readCommand(span.Fields())
		seen[command.ID]++
		out.IDs = append(out.IDs, command.ID)
		if len(out.Commands) < MaxQueue {
			out.Commands = append(out.Commands, command)
		}
	}
	for i := range out.Commands {
		if seen[out.Commands[i].ID] > 1 {
			out.Commands[i].Problem = "duplicate_command_id"
		}
	}
	return out, nil
}

// readCommand decodes one queue entry. A field that is absent takes its default. A field of the wrong type, or with a
// value that breaks its rule, makes the whole command a problem: the command is then never sent.
func readCommand(fields map[any]lua.Span) Command {
	command := Command{Fields: map[string]any{}}
	command.ID, _ = fields["id"].String()
	op, _ := fields["op"].String()
	command.Op = Op(op)
	if !ValidCommandID(command.ID) {
		command.Problem = "invalid_command_id"
		return command
	}
	spec, ok := specs[command.Op]
	if !ok {
		command.Problem = "unknown_command"
		return command
	}
	for _, f := range spec {
		span := fields[f.name]
		if span.IsNil() {
			if f.required {
				command.Problem = "invalid_" + f.name
				return command
			}
			continue
		}
		value, ok := f.read(span)
		if !ok {
			command.Problem = "invalid_" + f.name
			return command
		}
		command.Fields[f.name] = value
	}
	if command.Op == OpEdit && len(command.Fields) == 2 {
		command.Problem = "nothing_to_edit"
	}
	if command.Op == OpCreate {
		command.Problem = createProblem(command.Fields)
	}
	return command
}

// createProblem names a create command that the server would refuse as invalid. The server stays the authority: this only keeps a damaged save from sending.
func createProblem(fields map[string]any) string {
	_, raidSize := fields["raid_size"]
	_, capacity := fields["capacity"]
	_, optional := fields["optional"]
	switch fields["kind"] {
	case "raid":
		if raidSize && fields["raid_size"] != int64(10) && fields["raid_size"] != int64(20) && fields["raid_size"] != int64(40) {
			return "invalid_raid_size"
		}
		if capacity {
			return "invalid_capacity"
		}
	default:
		if raidSize {
			return "invalid_raid_size"
		}
		if optional {
			return "invalid_optional"
		}
	}
	return ""
}

func (f field) read(span lua.Span) (any, bool) {
	switch f.kind {
	case kindEvent:
		value, ok := span.String()
		return value, ok && isEventID(value)
	case kindVersion:
		value, ok := span.Integer()
		return value, ok && value >= 1 && value <= 1<<31
	case kindText:
		value, ok := span.String()
		value = strings.TrimSpace(value)
		return value, ok && value != "" && plain(value, int(f.max), false)
	case kindNotes:
		value, ok := span.String()
		value = strings.TrimSpace(value)
		return value, ok && plain(value, int(f.max), true)
	case kindDate:
		value, ok := span.String()
		if !ok {
			return nil, false
		}
		_, err := time.Parse(time.DateOnly, value)
		return value, err == nil && len(value) == len(time.DateOnly)
	case kindClock:
		value, ok := span.String()
		return value, ok && ascii.Clock(value)
	case kindEnum:
		value, ok := span.String()
		if slices.Contains(f.values, value) {
			return value, ok
		}
		return nil, false
	case kindBool:
		return span.IsTrue(), span.IsTrue() || span.IsFalse()
	case kindInt:
		value, ok := span.Integer()
		return value, ok && value >= f.min && value <= f.max
	case kindLimit:
		// 0 means no limit. The server takes it as null.
		value, ok := span.Integer()
		if !ok || value < 0 || value > 500 {
			return nil, false
		}
		if value == 0 {
			return nil, true
		}
		return value, true
	}
	return nil, false
}

// plain reports whether text is valid UTF-8 with at most max bytes and no control character. A paragraph can hold line breaks.
func plain(text string, max int, paragraph bool) bool {
	if !utf8.ValidString(text) || len(text) > max {
		return false
	}
	for _, r := range text {
		if paragraph && (r == '\n' || r == '\r') {
			continue
		}
		if r < 0x20 || (r >= 0x7f && r <= 0x9f) || r == 0x2028 || r == 0x2029 {
			return false
		}
	}
	return true
}
