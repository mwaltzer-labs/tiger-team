package installer

import (
	"encoding/hex"
	"slices"
	"strconv"
	"strings"
	"time"

	"tigerteam.gg/qm-uploader/internal/ascii"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/orders"
)

// The shared contract of the manual work order import, version 1. A document
// is ASCII text of at most wireMax bytes. The game removes tabs from pasted
// text, so fields use a tilde. Every line ends with a newline. Text
// that can hold anything but ASCII goes on the wire as the lowercase
// hexadecimal of its UTF-8 bytes, and an empty optional field is an empty
// column.
const (
	wireVersion = "QMWO1"
	wireMax     = 16384
	wireEnd     = "END\n"
)

type stringMatcher func(string) bool

func (m stringMatcher) MatchString(s string) bool { return m(s) }

// wireBindingID is the binding epoch: 32 lowercase hexadecimal characters.
var wireBindingID = stringMatcher(func(s string) bool { return ascii.LowerHex(s, 32) })

// pairingLine is the one line that bind prints.
func pairingLine(installID, bindingID string) string {
	return record(wireVersion, "B", installID, bindingID)
}

// wireDocument is one results document. The header is written first, so the
// partial flag is one byte that the end of the build sets.
type wireDocument struct {
	buf       []byte
	partialAt int
	partial   bool
}

// newResultsDocument starts the results document of one bound export. The
// header ends with the partial flag and the revision of the snapshot. A
// revision of 0 means that the snapshot has none.
func newResultsDocument(installID, bindingID string, refreshed, revision int64) *wireDocument {
	head := strings.Join([]string{wireVersion, "S", installID, bindingID, strconv.FormatInt(refreshed, 10)}, "~") + "~"
	header := head + "0~" + strconv.FormatInt(revision, 10) + "\n"
	return &wireDocument{buf: []byte(header), partialAt: len(head)}
}

// add appends one record. It reports false when the record does not fit before
// the END line, and the document is then partial.
func (d *wireDocument) add(line string) bool {
	if len(d.buf)+len(line)+len(wireEnd) > wireMax {
		d.partial = true
		return false
	}
	d.buf = append(d.buf, line...)
	return true
}

// String ends the document with its END line.
func (d *wireDocument) String() string {
	if d.partial {
		d.buf[d.partialAt] = '1'
	}
	return string(d.buf) + wireEnd
}

func record(fields ...string) string { return strings.Join(fields, "~") + "\n" }

// resultsDocument is the bound export of the private state: the terminal
// receipts of the commands that a save of the bound install still queues, then
// the orders of the three lists. A record that cannot be written as the
// contract requires is left out and makes the document partial.
func resultsDocument(state config.OrdersState, binding *config.Binding) string {
	snapshot := usableSnapshot(state.Snapshot)
	refreshed, revision := int64(0), int64(0)
	if snapshot != nil {
		refreshed, revision = snapshot.RefreshedAt.Unix(), max(snapshot.Revision, 0)
	}
	doc := newResultsDocument(binding.InstallID, binding.BindingID, refreshed, revision)
	rows, incomplete := exportRows(state, binding.InstallID, snapshot)
	doc.partial = incomplete || (state.Snapshot != nil && snapshot == nil)
	for _, row := range rows {
		if !doc.add(row) {
			break
		}
	}
	return doc.String()
}

// usableSnapshot reports whether a snapshot can go on the wire: the current
// version, a refresh time, and all three lists read. An old or incomplete
// snapshot is not exported as data, so the addon keeps what it holds.
func usableSnapshot(snapshot *orders.Snapshot) *orders.Snapshot {
	if snapshot == nil || snapshot.Version != orders.Version || snapshot.RefreshedAt.IsZero() ||
		snapshot.Available == nil || snapshot.Mine == nil || snapshot.Requested == nil {
		return nil
	}
	return snapshot
}

// exportRows lists the records of one bound export in the order that they are
// written, and the document stops at its byte limit. The order is the order of
// need: the receipts, then the orders that the member is part of (the orders
// the member took, and the orders the member asked for that are still open,
// claimed or ready), then the orders that any crafter may take, then the closed
// orders that the member asked for. A full list of available orders can never
// push the member's own work out of the document. Each group is sorted by
// order id, so the document of one state is the same bytes every time.
func exportRows(state config.OrdersState, installID string, snapshot *orders.Snapshot) ([]string, bool) {
	var rows []string
	incomplete := false
	queued := queuedOrderKeys(&state)
	var receipts []string
	for key, receipt := range state.Receipts {
		install, id, _ := strings.Cut(key, "\t")
		if install != installID || receipt.Outcome == "" || !queued[key] {
			continue
		}
		if row, ok := receiptRow(id, receipt); ok {
			receipts = append(receipts, row)
			continue
		}
		incomplete = true
	}
	// Every receipt row starts with the same two bytes, so the order of the
	// lines is the order of the command ids.
	slices.Sort(receipts)
	rows = append(rows, receipts...)
	if snapshot == nil {
		return rows, incomplete
	}
	const (
		groupActive = iota
		groupAvailable
		groupClosed
		groups
	)
	var grouped [groups][]string
	for _, list := range orders.Lists {
		for _, order := range ordersOf(snapshot, list) {
			row, ok := orderRow(list, order)
			if !ok {
				incomplete = true
				continue
			}
			group := groupActive
			switch {
			case list == orders.ListAvailable:
				group = groupAvailable
			case list == orders.ListRequested && !orderIsActive(order.State):
				group = groupClosed
			}
			grouped[group] = append(grouped[group], row)
		}
	}
	for _, group := range grouped {
		slices.Sort(group)
		rows = append(rows, group...)
	}
	return rows, incomplete
}

// orderIsActive reports whether an order of the member still needs a move.
func orderIsActive(state string) bool {
	return state == "open" || state == "claimed" || state == "ready"
}

func ordersOf(snapshot *orders.Snapshot, list orders.List) []orders.Order {
	switch list {
	case orders.ListAvailable:
		return snapshot.Available
	case orders.ListMine:
		return snapshot.Mine
	case orders.ListRequested:
		return snapshot.Requested
	}
	return nil
}

// wireOp is the op of a receipt when the contract knows it, and empty otherwise.
func wireOp(op string) string {
	switch orders.Op(op) {
	case orders.OpCreate, orders.OpClaim, orders.OpReady, orders.OpComplete, orders.OpCancel, orders.OpRelease:
		return op
	}
	return ""
}

// wireSubject is the order id or the request key of a receipt, when it is valid.
func wireSubject(subject string) string {
	if orders.ValidOrderID(subject) || orders.ValidCommandID(subject) {
		return subject
	}
	return ""
}

// receiptRow is one R record. The command id, the outcome, the reason and the
// order id must be what the contract allows, or the record is not written. The
// op and the subject name the command that the receipt settled, so the addon
// removes only the command that it queued.
func receiptRow(commandID string, receipt orders.Receipt) (string, bool) {
	switch {
	case !orders.ValidCommandID(commandID),
		receipt.Outcome != orders.Applied && receipt.Outcome != orders.Refused && receipt.Outcome != orders.Unconfirmed,
		!ascii.LowerSnake(receipt.Reason, 0, len(receipt.Reason), true),
		receipt.OrderID != "" && !orders.ValidOrderID(receipt.OrderID):
		return "", false
	}
	return record("R", commandID, receipt.Outcome, receipt.Reason, receipt.OrderID, wireOp(receipt.Op), wireSubject(receipt.Subject)), true
}

// orderRow is one O record. The order must pass the boundary check of a server
// reply, so no field holds a control byte or text that is not UTF-8.
func orderRow(list orders.List, order orders.Order) (string, bool) {
	if err := order.Validate(); err != nil {
		return "", false
	}
	expires, err := time.Parse(time.RFC3339, order.ExpiresAt)
	if err != nil {
		return "", false
	}
	return record("O", string(list), order.ID, order.State, order.Profession,
		hexText(order.RecipeKey), hexText(order.RecipeName), hexText(pointerText(order.ItemName)),
		strconv.Itoa(order.Quantity), order.Materials, order.RequesterID,
		pointerText(order.TargetMemberID), pointerText(order.CrafterID), hexText(pointerText(order.Note)),
		strconv.FormatInt(expires.Unix(), 10),
		hexText(pointerText(order.RequesterName)), hexText(pointerText(order.TargetName)), hexText(pointerText(order.CrafterName)),
		numberText(order.ItemID), numberText(order.RecipeID)), true
}

// numberText is the decimal text of an id, or an empty column when the order has none.
func numberText(value *int64) string {
	if value == nil {
		return ""
	}
	return strconv.FormatInt(*value, 10)
}

func pointerText(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

// hexText is the lowercase hexadecimal of the UTF-8 bytes of text.
func hexText(text string) string {
	return hex.EncodeToString([]byte(text))
}
