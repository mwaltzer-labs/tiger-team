// Package orders is the guild work order contract of the member installer: the
// commands that a member queues in the game, the orders that the server
// returns, and the private receipts and snapshot that the installer keeps.
//
// A command is immutable. The installer sends the same bytes for the same
// command id, records the outcome of each attempt, and never sends a command
// again once it has an outcome.
package orders

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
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
	MaxQueue = 32
	// maxScanned bounds the entries of one queue table.
	maxScanned = 256
	// MaxQuantity, MaxNote and MaxRecipe are the limits of the server.
	MaxQuantity = 20
	MaxNote     = 200
	MaxRecipe   = 200
	// MaxRead is the most orders that one read returns.
	MaxRead = 50
	// MaxBody allows up to six JSON bytes for each recipe or note byte.
	MaxBody = 4096
	// RetryHorizon is how long after its first attempt the installer still sends
	// a command whose outcome is not known. After it the command is unconfirmed
	// and is never sent again. The server keeps the first outcome of a command at
	// least a week longer than this (WORK_ORDER_RECEIPT_KEEP_MS in the Worker), so
	// a retry always finds it.
	RetryHorizon = 7 * 24 * time.Hour
)

// Op is one kind of command.
type Op string

const (
	OpCreate   Op = "create"
	OpClaim    Op = "claim"
	OpReady    Op = "ready"
	OpComplete Op = "complete"
	OpCancel   Op = "cancel"
	// OpRelease gives a claimed order back to the open list.
	OpRelease Op = "release"
)

// List is one read of the member's orders.
type List string

const (
	ListAvailable List = "available"
	ListMine      List = "mine"
	ListRequested List = "requested"
)

// Lists are the reads of one snapshot, in order.
var Lists = []List{ListAvailable, ListMine, ListRequested}

// ValidInstallID reports whether id is the install ID of a save.
func ValidInstallID(id string) bool { return ascii.Token(id, 16, 128, false) }

// ValidCommandID reports whether id is the local id of a queued command.
func ValidCommandID(id string) bool { return ascii.Token(id, 8, 120, true) }

// ValidOrderID reports whether id is an order ID of the server.
func ValidOrderID(id string) bool { return ascii.PrefixedLowerHex(id, "wo_", 32) }

func validRequestKey(s string) bool { return ascii.Token(s, 8, 120, true) }
func validSnowflake(s string) bool  { return ascii.Digits(s, 17, 20) }
func validProfession(s string) bool { return ascii.LowerSnake(s, 1, 64, false) }

// Command is one queued request of a member.
type Command struct {
	ID             string
	Op             Op
	OrderID        string
	RequestKey     string
	Recipe         string
	Quantity       int
	Materials      string
	TargetMemberID string
	Note           string
	// Problem is the reason the installer does not send this command.
	Problem string
	// malformed is the reason of the first field that is present with the wrong
	// type, or "" when every present field has its type.
	malformed string
}

// CreateBody is the create request of the server. Its fields are the fields
// that the server accepts, so a replay sends the same bytes.
type CreateBody struct {
	RequestKey     string `json:"request_key"`
	Recipe         string `json:"recipe"`
	Quantity       int    `json:"quantity"`
	Materials      string `json:"materials"`
	TargetMemberID string `json:"target_member_id,omitempty"`
	Note           string `json:"note,omitempty"`
}

// CreateBody returns the create request of a create command.
func (c Command) CreateBody() (CreateBody, bool) {
	if c.Op != OpCreate || c.Problem != "" {
		return CreateBody{}, false
	}
	return CreateBody{
		RequestKey: c.RequestKey, Recipe: c.Recipe, Quantity: c.Quantity,
		Materials: c.Materials, TargetMemberID: c.TargetMemberID, Note: c.Note,
	}, true
}

// Subject is what a command acts on: the order of an action, or the request key
// of a create with the content hash of the request (contentHash). It is empty when the command does not carry a valid one. Together
// with the op it names the command on the wire, so the addon can tell that a
// receipt belongs to the command that it queued under an id.
func (c Command) Subject() string {
	switch {
	case c.Op == OpCreate && validRequestKey(c.RequestKey):
		return c.RequestKey + ":" + c.contentHash()
	case c.Op != OpCreate && ValidOrderID(c.OrderID):
		return c.OrderID
	}
	return ""
}

// KnownOp is the op of a command when the contract has it, and empty otherwise.
func (c Command) KnownOp() string {
	switch c.Op {
	case OpCreate, OpClaim, OpReady, OpComplete, OpCancel, OpRelease:
		return string(c.Op)
	}
	return ""
}

// Digest identifies the content of a command. A command that keeps its id and
// changes its content is not the same command.
func (c Command) Digest() string {
	content, err := json.Marshal(struct {
		ID        string `json:"id"`
		Op        Op     `json:"op"`
		OrderID   string `json:"order_id,omitempty"`
		Key       string `json:"request_key,omitempty"`
		Recipe    string `json:"recipe,omitempty"`
		Quantity  int    `json:"quantity,omitempty"`
		Materials string `json:"materials,omitempty"`
		Target    string `json:"target_member_id,omitempty"`
		Note      string `json:"note,omitempty"`
	}{c.ID, c.Op, c.OrderID, c.RequestKey, c.Recipe, c.Quantity, c.Materials, c.TargetMemberID, c.Note})
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(content)
	return hex.EncodeToString(sum[:])
}

// Outbox is the queued work of one game account.
type Outbox struct {
	InstallID string
	// OptIn is the explicit marker of the account. Without it the installer
	// sends nothing, so an old save cannot start a request.
	OptIn bool
	// BindingID is the binding epoch that the account imported. The installer
	// sends nothing of a save whose binding is not the current one, so the
	// commands of an old binding cannot be replayed.
	BindingID string
	// Identity is the guild character that the addon last saw in the roster of
	// this account, or nil when the save has none or its record is not valid.
	Identity *Identity
	// Commands are the first MaxQueue commands in queue order.
	Commands []Command
	// IDs are every command id of the save. A receipt of an id that is still in
	// a save is kept, so a settled command cannot be sent again.
	IDs []string
}

// Read decodes the work order outbox of one saved addon file. A save without
// the table, with another version, or without the marker has no commands.
func Read(src []byte) (Outbox, error) {
	root, err := lua.Root(src, "TigerQuartermasterDB")
	if err != nil {
		return Outbox{}, err
	}
	return Decode(root)
}

// Decode reads the outbox from the fields of TigerQuartermasterDB that lua.Root indexed. Read is Root and Decode, so
// a caller that decodes several parts of one save walks the file once.
func Decode(root map[any]lua.Span) (Outbox, error) {
	id, _ := root["install_id"].String()
	if !ValidInstallID(id) {
		return Outbox{}, errors.New("the saved addon data has no valid install ID")
	}
	out := Outbox{InstallID: id, Identity: readIdentity(root["identity"].Fields())}
	table := root["orders"].Fields()
	out.BindingID = text(table["binding_id"])
	if v, _ := table["v"].Integer(); v != Version {
		return out, nil
	}
	out.OptIn = table["opt_in"].IsTrue()
	if !out.OptIn {
		// Without the marker the installer sends nothing, and the commands of
		// the save are not even queued in the private state.
		return out, nil
	}
	queue := table["queue"]
	entries := queue.Fields()
	if entries == nil && !queue.IsNil() {
		return out, errors.New("the work order queue is not a table")
	}
	if len(entries) > maxScanned {
		return out, errors.New("the work order outbox has too many entries")
	}
	// Every scanned entry counts for a duplicate id, not only the first
	// MaxQueue: a command in the window is refused when a later entry repeats
	// its id.
	seen := map[string]int{}
	for _, span := range lua.SortedEntries(entries) {
		command := readCommand(span.Fields())
		seen[command.ID]++
		out.IDs = append(out.IDs, command.ID)
		if len(out.Commands) < MaxQueue {
			out.Commands = append(out.Commands, command)
		}
	}
	markDuplicates(out.Commands, seen)
	return out, nil
}

// GuildName is the one guild whose roster proves a game identity.
const GuildName = "Tiger Team"

// Identity ages: a record from the future or older than IdentityMaxAge is not
// current.
const (
	IdentityMaxAge  = 30 * 24 * time.Hour
	identityMaxSkew = 5 * time.Minute
)

// Identity is the character that the addon saw in the guild roster of the game
// account, with the realm and the guild of that roster.
type Identity struct {
	Name  string
	Realm string
	Guild string
	At    time.Time
}

// Current reports whether the identity is the roster character of the guild and
// is neither older than IdentityMaxAge nor in the future.
func (id Identity) Current(now time.Time) bool {
	return id.Guild == GuildName && !id.At.After(now.Add(identityMaxSkew)) && now.Sub(id.At) <= IdentityMaxAge
}

// readIdentity decodes the identity record of a save. A record of another
// version, with a missing field, or with invalid name text is not an identity.
func readIdentity(fields map[any]lua.Span) *Identity {
	if v, _ := fields["v"].Integer(); v != 1 {
		return nil
	}
	id := Identity{Name: text(fields["name"]), Realm: text(fields["realm"]), Guild: text(fields["guild"])}
	at, ok := fields["at"].Integer()
	if !ok || at < 1 || !identityText(id.Name, true) || !identityText(id.Realm, false) || id.Guild != GuildName {
		return nil
	}
	id.At = time.Unix(at, 0)
	return &id
}

func identityText(s string, character bool) bool {
	if s == "" || len(s) > 48 || !utf8.ValidString(s) {
		return false
	}
	if character && (strings.TrimSpace(s) != s || strings.Contains(s, "  ")) {
		return false
	}
	for _, r := range s {
		if r < 0x20 || (r >= 0x7f && r <= 0xa0) || r == '~' || r == ':' || r == '"' || r == '\\' || (character && r == '-') || (!character && r == ' ') {
			return false
		}
	}
	return true
}

// readCommand decodes one queue entry. A field that is absent is not the same
// as a field of the wrong type: an absent optional field takes its default, and
// a present field of the wrong type makes the whole command a problem. The
// command is then never sent, so a damaged target can never turn a private
// order into a guild-wide one.
func readCommand(fields map[any]lua.Span) Command {
	var bad string
	str := func(name, reason string) string {
		span := fields[name]
		if span.IsNil() {
			return ""
		}
		value, ok := span.String()
		if !ok && bad == "" {
			bad = reason
		}
		return value
	}
	command := Command{Op: Op(str("op", "unknown_command"))}
	command.ID = str("id", "invalid_command_id")
	command.OrderID = str("order_id", "invalid_order_id")
	command.RequestKey = str("request_key", "invalid_request_key")
	command.Recipe = str("recipe", "invalid_recipe")
	command.Quantity = 1
	if span := fields["quantity"]; !span.IsNil() {
		quantity, ok := span.Integer()
		switch {
		case !ok:
			// A quantity of the wrong type is refused. It is never turned into
			// the default of one.
			command.Quantity = 0
			if bad == "" {
				bad = "invalid_quantity"
			}
		case quantity > MaxQuantity:
			command.Quantity = MaxQuantity + 1
		default:
			command.Quantity = int(max(quantity, -1))
		}
	}
	command.Materials = str("materials", "invalid_materials")
	command.TargetMemberID = str("target_member_id", "invalid_target")
	command.Note = str("note", "invalid_note")
	command.malformed = bad
	command.Problem = problem(command)
	return command
}

// problem names the reason a command cannot be sent, or "" when it can.
func problem(c Command) string {
	if !ValidCommandID(c.ID) {
		return "invalid_command_id"
	}
	if c.malformed != "" {
		return c.malformed
	}
	switch c.Op {
	case OpCreate:
		if !validRequestKey(c.RequestKey) {
			return "invalid_request_key"
		}
		if !plain(c.Recipe, MaxRecipe) || strings.TrimSpace(c.Recipe) == "" {
			return "invalid_recipe"
		}
		if c.Quantity < 1 || c.Quantity > MaxQuantity {
			return "invalid_quantity"
		}
		if !materials[c.Materials] {
			return "invalid_materials"
		}
		if c.TargetMemberID != "" && !validSnowflake(c.TargetMemberID) {
			return "invalid_target"
		}
		if !plain(c.Note, MaxNote) {
			return "invalid_note"
		}
	case OpClaim, OpReady, OpComplete, OpCancel, OpRelease:
		if !ValidOrderID(c.OrderID) {
			return "invalid_order_id"
		}
	default:
		return "unknown_command"
	}
	return ""
}

var materials = map[string]bool{"have": true, "partial": true, "none": true}

// markDuplicates refuses every command of an id that the save lists twice.
// seen counts the ids of every scanned entry, so a repeat outside the window of
// one pass still counts.
func markDuplicates(commands []Command, seen map[string]int) {
	for i := range commands {
		if seen[commands[i].ID] > 1 {
			commands[i].Problem = "duplicate_command_id"
		}
	}
}

func text(span lua.Span) string {
	value, _ := span.String()
	return value
}

// plain reports whether text has no control character and at most max bytes
// once the ends are trimmed, as the server checks it.
func plain(text string, max int) bool {
	if !utf8.ValidString(text) || len(strings.TrimSpace(text)) > max {
		return false
	}
	for _, r := range text {
		if r < 0x20 || (r >= 0x7f && r <= 0x9f) {
			return false
		}
	}
	return true
}

// Order is one order of the server.
type Order struct {
	ID             string  `json:"id"`
	State          string  `json:"state"`
	RequesterID    string  `json:"requester_id"`
	TargetMemberID *string `json:"target_member_id"`
	CrafterID      *string `json:"crafter_id"`
	Profession     string  `json:"profession"`
	RecipeKey      string  `json:"recipe_key"`
	RecipeName     string  `json:"recipe_name"`
	ItemName       *string `json:"item_name"`
	ItemID         *int64  `json:"item_id"`
	RecipeID       *int64  `json:"recipe_id"`
	Quantity       int     `json:"quantity"`
	Materials      string  `json:"materials"`
	Note           *string `json:"note"`
	CreatedAt      string  `json:"created_at"`
	UpdatedAt      string  `json:"updated_at"`
	ClaimedAt      *string `json:"claimed_at"`
	ReadyAt        *string `json:"ready_at"`
	ClosedAt       *string `json:"closed_at"`
	ExpiresAt      string  `json:"expires_at"`
	// The names are the in-game names that the server shows for the people of
	// the order: the main character, or the display name of the member.
	RequesterName *string `json:"requester_name"`
	TargetName    *string `json:"target_name"`
	CrafterName   *string `json:"crafter_name"`
}

// MaxName is the most bytes of the name of one person of an order.
const MaxName = 64

var states = map[string]bool{
	"open": true, "claimed": true, "ready": true,
	"completed": true, "cancelled": true, "expired": true,
}

// Validate checks one order of a server reply at the boundary.
func (o Order) Validate() error {
	switch {
	case !ValidOrderID(o.ID):
		return fmt.Errorf("the order id %q is not valid", o.ID)
	case !states[o.State]:
		return fmt.Errorf("the order state %q is not valid", o.State)
	case !validSnowflake(o.RequesterID):
		return errors.New("the order has no valid requester")
	case o.TargetMemberID != nil && !validSnowflake(*o.TargetMemberID):
		return errors.New("the order has a target that is not valid")
	case o.CrafterID != nil && !validSnowflake(*o.CrafterID):
		return errors.New("the order has a crafter that is not valid")
	case !validProfession(o.Profession):
		return errors.New("the order has no valid profession")
	case !plain(o.RecipeKey, 256) || o.RecipeKey == "":
		return errors.New("the order has no valid recipe key")
	case !plain(o.RecipeName, MaxRecipe) || o.RecipeName == "":
		return errors.New("the order has no valid recipe name")
	case o.ItemName != nil && !plain(*o.ItemName, MaxRecipe):
		return errors.New("the order has an item name that is not valid")
	case o.ItemID != nil && !positive(*o.ItemID):
		return errors.New("the order has an item id that is not valid")
	case o.RecipeID != nil && !positive(*o.RecipeID):
		return errors.New("the order has a recipe id that is not valid")
	case o.Quantity < 1 || o.Quantity > MaxQuantity:
		return errors.New("the order quantity is not valid")
	case !materials[o.Materials]:
		return errors.New("the order materials are not valid")
	case o.Note != nil && !plain(*o.Note, MaxNote):
		return errors.New("the order note is not valid")
	case !validName(o.RequesterName), !validName(o.TargetName), !validName(o.CrafterName):
		return errors.New("the order has a name that is not valid")
	}
	for _, at := range []struct {
		value *string
		name  string
	}{{&o.CreatedAt, "created_at"}, {&o.UpdatedAt, "updated_at"}, {&o.ExpiresAt, "expires_at"},
		{o.ClaimedAt, "claimed_at"}, {o.ReadyAt, "ready_at"}, {o.ClosedAt, "closed_at"}} {
		if at.value == nil {
			continue
		}
		if _, err := time.Parse(time.RFC3339, *at.value); err != nil {
			return fmt.Errorf("the order %s is not valid", at.name)
		}
	}
	return nil
}

// validName accepts no name, or a name of plain text that is not empty.
func validName(name *string) bool {
	return name == nil || (strings.TrimSpace(*name) != "" && plain(*name, MaxName))
}

func positive(n int64) bool { return n >= 1 && n <= 2147483647 }

// Recipe is one candidate of an unclear recipe reference.
type Recipe struct {
	Profession string `json:"profession"`
	RecipeKey  string `json:"recipe_key"`
	RecipeName string `json:"recipe_name"`
}

// Ref is the stable reference of a candidate.
func (r Recipe) Ref() string { return r.Profession + ":" + r.RecipeKey }

// Validate checks one candidate of a server reply at the boundary.
func (r Recipe) Validate() error {
	if !validProfession(r.Profession) || !plain(r.RecipeKey, 256) || r.RecipeKey == "" ||
		!plain(r.RecipeName, MaxRecipe) || r.RecipeName == "" {
		return errors.New("the recipe candidate is not valid")
	}
	return nil
}

// The outcomes of a command. An empty outcome is a command with no result yet.
const (
	// Applied means the server changed the order for this command, or an
	// authoritative read proved that this member holds the result.
	Applied = "applied"
	// Refused means the server named a reason and nothing changed.
	Refused = "refused"
	// Unconfirmed means the outcome is not known and no later attempt can prove it.
	Unconfirmed = "unconfirmed"
)

// Receipt is what the installer knows about one command of one account.
type Receipt struct {
	Op string `json:"op"`
	// Subject is the order or the request key of the command that this receipt
	// settled (Command.Subject). The results document carries it with the op.
	Subject    string    `json:"subject,omitempty"`
	Digest     string    `json:"digest"`
	Outcome    string    `json:"outcome,omitempty"`
	Reason     string    `json:"reason,omitempty"`
	OrderID    string    `json:"order_id,omitempty"`
	Candidates []string  `json:"candidates,omitempty"`
	Attempts   int       `json:"attempts,omitempty"`
	At         time.Time `json:"at,omitzero"`
	// FirstAt is the time of the first attempt. RetryHorizon counts from it.
	FirstAt time.Time `json:"first_at,omitzero"`
}

// Snapshot is the last successful read of the three lists of a member.
type Snapshot struct {
	Version int `json:"version"`
	// Revision orders the snapshots of one binding. It grows by one with every
	// read and is saved with the binding, so the addon takes the newest snapshot
	// also when the clock of the PC went back. A snapshot from before this field
	// has none.
	Revision      int64     `json:"revision,omitempty"`
	RefreshedAt   time.Time `json:"refreshed_at"`
	MaxAgeSeconds int       `json:"max_age_seconds"`
	Available     []Order   `json:"available"`
	Mine          []Order   `json:"mine"`
	Requested     []Order   `json:"requested"`
}

// Key is the receipt key of a command of one account.
func Key(installID, commandID string) string { return installID + "\t" + commandID }

// contentHash binds a create receipt to the request that it settled. It is the
// djb2 sum, modulo 2^32, of the recipe, quantity, materials, target and note
// joined by newlines, as 8 hex digits. The addon computes the same sum in Lua
// 5.1 number arithmetic (WorkOrders.lua content_hash), so it stays this simple.
func (c Command) contentHash() string {
	s := c.Recipe + "\n" + strconv.Itoa(c.Quantity) + "\n" + c.Materials + "\n" + c.TargetMemberID + "\n" + c.Note
	var h uint64 = 5381
	for i := 0; i < len(s); i++ {
		h = (h*33 + uint64(s[i])) % 4294967296
	}
	return fmt.Sprintf("%08x", h)
}
