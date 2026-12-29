package installer

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/orders"
)

const (
	// maxOrderSends bounds the commands of one pass. The order routes allow 60
	// requests of a member in each ten minutes, and a pass runs every five
	// seconds, so one pass sends two commands at most.
	maxOrderSends = 2
	// orderSnapshotAge is how long a snapshot counts as current.
	orderSnapshotAge = 30 * time.Minute
)

// queuedOrder is one command of one game account.
type queuedOrder struct {
	install string
	optIn   bool
	command orders.Command
}

// ordersStateFor reads the private work order state of one member key. The
// state of another key is moved to the new key without its pending commands:
// the commands of a member are never sent under the key of another member.
func (i *Installer) ordersStateFor(key string, now time.Time) (config.OrdersState, error) {
	state, err := i.Store.LoadOrdersState()
	if err != nil {
		return config.OrdersState{}, err
	}
	id := keyID(key)
	if state.KeyID == "" && !state.Suspended {
		state.KeyID = id
		return state, nil
	}
	if state.KeyID == id {
		return state, nil
	}
	state = rebindOrdersState(state, id, now)
	return state, i.Store.SaveOrdersState(state)
}

// rebindOrdersState moves the private state to another member key. The binding
// of the old key is dropped, so the new key needs a new binding. The epoch floor
// stays: the new binding of the new key is still newer than the old one.
func rebindOrdersState(state config.OrdersState, id string, now time.Time) config.OrdersState {
	endBinding(&state, "key_changed", now)
	state.KeyID = id
	return state
}

// settleOrdersState ends every open attempt and every queued command as an
// explicit unconfirmed outcome with the given reason, and drops the snapshot.
// The settled markers stay, so a command of the old key or of the old binding
// is never sent again.
func settleOrdersState(state *config.OrdersState, reason string, now time.Time) {
	for key, receipt := range state.Receipts {
		receipt.OrderID, receipt.Candidates = "", nil
		if receipt.Outcome == "" {
			receipt.Outcome, receipt.Reason, receipt.At = orders.Unconfirmed, reason, now
		}
		state.Receipts[key] = receipt
	}
	for key := range queuedOrderKeys(state) {
		if _, known := state.Receipts[key]; known {
			continue
		}
		state.Receipts[key] = orders.Receipt{Outcome: orders.Unconfirmed, Reason: reason, At: now}
	}
	state.Snapshot = nil
	state.RetryAt, state.Failures, state.Suspended, state.LastError = time.Time{}, 0, false, ""
}

// boundTo reports whether the save is the account of the current binding: the
// same install, the same member key, the marker of the account, and the
// binding epoch that the member imported into that save.
func boundTo(state *config.OrdersState, outbox orders.Outbox) bool {
	binding := state.Binding
	return binding != nil && binding.KeyID == state.KeyID && outbox.OptIn &&
		outbox.InstallID == binding.InstallID && outbox.BindingID == binding.BindingID
}

// syncOrders sends the queued work order commands of the member and, on a full
// pass, reads the three lists of the member. It keeps its own state and its own
// retry time, so a failure here changes nothing of the craft sync.
func (i *Installer) syncOrders(ctx context.Context, c *api.Client, w *watcher, state *config.OrdersState, stable map[string]config.FileSignature, now time.Time, full bool) (bool, error) {
	if !mayRequest(state, now) {
		// Nothing is read and nothing is sent until the member binds one account
		// save of this key, the key works, the retry time is over, and the server
		// has said that the member owns the character of the binding.
		return false, nil
	}
	// A copy of a save, in another folder or another client, holds the same
	// install and the same epoch. The installer sends only from a save that no
	// other save of any client shares. While it cannot tell, it reads no save,
	// sends nothing and settles nothing, and the lists still refresh.
	var (
		changed          bool
		outboxes         map[string]orders.Outbox
		installs, proved = w.installCounts(stable)
		// unreadable is a fact of this pass and not of the state: a save that
		// the pass read as a file, but whose outbox it could not read as a
		// whole. The state keeps the reason of the last pass, so it cannot
		// tell this pass from the one before.
		unreadable bool
	)
	if proved {
		changed, outboxes, unreadable = w.readOutboxes(state, stable, installs)
	}
	w.bound = outboxes
	pruneOrderSources(state, w.files)
	// A save whose outbox could not be read keeps the commands of its last
	// read in the state, so its open attempts are still queued here and are
	// not settled.
	if proved && len(w.files) != 0 && settleWithdrawn(state, now) {
		changed = true
	}
	pruneOrderReceipts(state)
	sends := 0
	// stopped ends the sends of this pass. The commands that follow still get
	// their decision, so a command that must not be sent is recorded even when
	// an earlier command of the pass failed.
	stopped, failed := false, false
	for _, queued := range queuedOrders(w.files, outboxes) {
		if !queued.optIn {
			continue
		}
		key := orders.Key(queued.install, queued.command.ID)
		prior, known := state.Receipts[key]
		digest := queued.command.Digest()
		switch {
		case known && prior.Digest != digest && (prior.Digest != "" || prior.Outcome == ""):
			// The save lists an id that was used before with other content. That
			// happens when the save changed a command, and when an older copy of
			// the save was restored and queued a new command under an id that the
			// first timeline already settled. The result of the old command is not
			// the result of this one, so this command is refused and never sent,
			// also when the old command was settled. The new content is surfaced as
			// a refusal and never as the old outcome.
			if prior.Outcome != orders.Refused || prior.Reason != "command_changed" {
				prior.Outcome, prior.Reason, prior.At = orders.Refused, "command_changed", now
				prior.OrderID, prior.Candidates = "", nil
				// The refusal belongs to the command that the save lists now, so the
				// addon can match it to that command and not to the old one.
				prior.Op, prior.Subject = queued.command.KnownOp(), queued.command.Subject()
				state.Receipts[key] = prior
				state.LastError, changed = "command_changed", true
			}
			continue
		case known && prior.Outcome != "":
			continue
		case known && prior.FirstAt.IsZero() && prior.Attempts > 0 && (prior.Attempts > 1 || prior.At.IsZero()):
			// A receipt of an older installer has no first attempt time. With one
			// attempt, its time is the first attempt (below). With more, the first
			// attempt is unknown, so the server may no longer hold its outcome.
			prior.Outcome, prior.Reason, prior.At = orders.Unconfirmed, "retry_expired", now
			state.Receipts[key] = prior
			changed = true
			continue
		case known && prior.FirstAt.IsZero() && prior.Attempts == 1 && now.Sub(prior.At) > orders.RetryHorizon,
			known && !prior.FirstAt.IsZero() && now.Sub(prior.FirstAt) > orders.RetryHorizon:
			// The server keeps the first outcome of a command for a limited time.
			// A command that is still open after the horizon is not sent again: a
			// retry could be judged as a new command.
			prior.Outcome, prior.Reason, prior.At = orders.Unconfirmed, "retry_expired", now
			state.Receipts[key] = prior
			changed = true
			continue
		case queued.command.Problem != "":
			state.Receipts[key] = orders.Receipt{
				Op: queued.command.KnownOp(), Subject: queued.command.Subject(), Digest: digest,
				Outcome: orders.Refused, Reason: queued.command.Problem, At: now,
			}
			changed = true
			continue
		}
		if stopped || sends == maxOrderSends {
			continue
		}
		sends++
		// The attempt is saved before the request: a reply that is lost must
		// leave evidence that the command was sent, or the next refusal could
		// not be told from a first try.
		attempt := prior
		attempt.Op, attempt.Subject, attempt.Digest, attempt.At = queued.command.KnownOp(), queued.command.Subject(), digest, now
		if attempt.FirstAt.IsZero() {
			attempt.FirstAt = now
			if prior.Attempts == 1 && !prior.At.IsZero() {
				attempt.FirstAt = prior.At
			}
		}
		attempt.Attempts++
		state.Receipts[key] = attempt
		if err := i.Store.SaveOrdersState(*state); err != nil {
			return true, err
		}
		started := time.Now()
		err := sendOrder(ctx, c, state, key, queued.command, attempt)
		if err != nil {
			// The outcome of this command is not known yet. The pass keeps its
			// own retry time and reports nothing to the craft sync.
			orderFailure(state, now.Add(time.Since(started)), err)
			stopped, failed = true, true
			continue
		}
		changed = true
	}
	if failed {
		return true, nil
	}
	if full {
		started := time.Now()
		snapshot, err := readOrderSnapshot(ctx, c, now.Add(time.Since(started)))
		if err != nil {
			// The last good snapshot stays, so a failed read never resets the
			// data that the member already has.
			orderFailure(state, now.Add(time.Since(started)), err)
			return true, nil
		}
		// The revision is saved and only grows, so the addon orders the snapshots
		// of one binding by it and never by the PC clock.
		state.SnapshotRevision++
		snapshot.Revision = state.SnapshotRevision
		state.Snapshot = snapshot
		changed = true
	}
	if unreadable {
		// The reason of this pass stays, and a retry time is not reset. The
		// next pass reads the save again, and clears both when it can.
		return true, nil
	}
	state.LastError, state.RetryAt, state.Failures = "", time.Time{}, 0
	return changed, nil
}

// readOutboxes reconciles the outboxes from the current stable save contents.
// It also reports whether a save has an outbox that could not be read as a
// whole.
func (w *watcher) readOutboxes(state *config.OrdersState, stable map[string]config.FileSignature, installs map[string]int) (bool, map[string]orders.Outbox, bool) {
	changed, unreadable := false, false
	out := map[string]orders.Outbox{}
	for _, path := range w.files {
		stamp, ok := stable[path]
		if !ok {
			continue
		}
		if install := state.Installs[path]; install != "" && installs[install] > 1 {
			// A copy of this save appeared. What proved the save is no longer true,
			// also when the save itself did not change, so nothing publishes from
			// it. Its last known commands stay.
			if _, proved := state.Sources[path]; proved {
				delete(state.Sources, path)
				changed = true
			}
			continue
		}
		read, ok := w.installSeen[path]
		if !ok {
			continue
		}
		outbox := read.outbox
		if read.err != nil {
			// The craft pass read the file, but the outbox of the save could not
			// be read as a whole, for example a queue above the bound of the
			// installer. This pass keeps its own reason, sends nothing of that
			// save, and keeps the commands of its last read where they are. An
			// open attempt of the save then stays open, and a settled receipt
			// stays protected from pruning, until the save can be read again.
			state.LastError, changed, unreadable = "orders_outbox_invalid", true, true
			continue
		}
		role := classifySave(state, path, outbox, installs[outbox.InstallID])
		switch role {
		case saveCopied:
			// A copy shares this install. Nothing of this save is sent or published.
			// The save is read again every pass, so it is not skipped as unchanged
			// once the copy is gone. Its last known commands stay, so an attempt
			// that is still open is not settled as withdrawn while the copy hides
			// the save, and it goes on when the save is alone again.
			if _, proved := state.Sources[path]; proved {
				delete(state.Sources, path)
				changed = true
			}
		case saveForeign, saveAwaitsPairing:
			// The save is not the bound account of this member key. Nothing of
			// it is queued, so an attempt of an old binding ends and no command
			// of it can be sent. The account of an automatic binding that has
			// not imported the epoch yet is remembered as the proven save, so
			// the inbox can hand it the pairing.
			install := ""
			if role == saveAwaitsPairing {
				install = outbox.InstallID
			}
			if state.Installs[path] != install || len(state.Queued[path]) != 0 {
				changed = true
			}
			state.Sources[path] = stamp
			delete(state.Installs, path)
			delete(state.Queued, path)
			if install != "" {
				state.Installs[path] = install
			}
		case saveBound:
			if state.Sources[path] != stamp || state.Installs[path] != outbox.InstallID || !slices.Equal(state.Queued[path], outbox.IDs) {
				changed = true
			}
			state.Sources[path], state.Installs[path], state.Queued[path] = stamp, outbox.InstallID, outbox.IDs
			out[path] = outbox
		}
	}
	return changed, out, unreadable
}

// queuedOrderKeys is the receipt key of every command that a save listed at
// its last read.
func queuedOrderKeys(state *config.OrdersState) map[string]bool {
	queued := map[string]bool{}
	for path, ids := range state.Queued {
		for _, id := range ids {
			queued[orders.Key(state.Installs[path], id)] = true
		}
	}
	return queued
}

// settleWithdrawn ends the attempts whose command no save lists any more. The
// outcome of such an attempt cannot be proved, so it becomes unconfirmed: the
// installer never sends it again and never calls it a success.
func settleWithdrawn(state *config.OrdersState, now time.Time) bool {
	queued := queuedOrderKeys(state)
	changed := false
	for key, receipt := range state.Receipts {
		if receipt.Outcome != "" || queued[key] {
			continue
		}
		receipt.Outcome, receipt.Reason, receipt.At = orders.Unconfirmed, "not_queued", now
		state.Receipts[key] = receipt
		changed = true
	}
	return changed
}

// installCounts counts the saves of the clients by install id. It reports false
// when a save is not stable, is reached through a link, or cannot be read as it
// was sampled: that save could be a copy of another. A save of another kind
// has no install id and is left out. The id of a save is kept until the save
// changes.
func (w *watcher) installCounts(stable map[string]config.FileSignature) (map[string]int, bool) {
	if w.installSeen == nil {
		w.installSeen = map[string]installRead{}
	}
	counts := map[string]int{}
	seen := map[string]installRead{}
	for _, path := range w.files {
		if _, exists := w.previous[path]; !exists {
			continue
		}
		stamp, ok := stable[path]
		if !ok || !plainSave(path) {
			return nil, false
		}
		s, err := w.load(path, stamp, false)
		if err != nil {
			return nil, false
		}
		read := s.read
		if prior, known := w.installSeen[path]; !known || prior.digest != read.digest {
			// A restored save can have the same size and modification time.
			if len(w.identitySeen) != 0 {
				w.identitySeen = map[string]config.FileSignature{}
			}
		}
		seen[path] = read
		if read.outbox.InstallID != "" {
			counts[read.outbox.InstallID]++
		}
	}
	w.installSeen = seen
	return counts, true
}

// queuedOrders lists the commands of the read saves in a stable order.
func queuedOrders(files []string, outboxes map[string]orders.Outbox) []queuedOrder {
	var queued []queuedOrder
	for _, path := range files {
		outbox, ok := outboxes[path]
		if !ok {
			continue
		}
		for _, command := range outbox.Commands {
			queued = append(queued, queuedOrder{install: outbox.InstallID, optIn: outbox.OptIn, command: command})
		}
	}
	return queued
}

// sendOrder makes one attempt of one command and records its outcome. It
// returns an error only when the outcome is not known yet. The server records
// the result of an action with the write, under the command id, and a create
// has its request key, so a retry of a lost reply returns the first result. A
// refusal of any attempt is therefore the real answer.
func sendOrder(ctx context.Context, c *api.Client, state *config.OrdersState, key string, command orders.Command, attempt orders.Receipt) error {
	var (
		order orders.Order
		err   error
	)
	if body, ok := command.CreateBody(); ok {
		order, err = c.CreateOrder(ctx, body)
	} else {
		order, err = c.OrderAction(ctx, command.Op, command.OrderID, command.ID)
	}
	var refusal *api.OrderRefusal
	switch {
	case err == nil:
		attempt.Outcome, attempt.Reason, attempt.OrderID = orders.Applied, "", order.ID
	case errors.As(err, &refusal):
		attempt.Outcome, attempt.Reason, attempt.Candidates = orders.Refused, refusal.Reason, refusal.Candidates
		// The order that the command named, so a result can name it.
		attempt.OrderID = command.OrderID
	default:
		state.Receipts[key] = attempt
		return err
	}
	state.Receipts[key] = attempt
	return nil
}

// readOrderSnapshot reads the three lists of the member. If the combined
// route returns 404, the installer uses the three old routes for 30 minutes.
func readOrderSnapshot(ctx context.Context, c *api.Client, now time.Time) (*orders.Snapshot, error) {
	snapshot := &orders.Snapshot{
		Version: orders.Version, RefreshedAt: now,
		MaxAgeSeconds: int(orderSnapshotAge / time.Second),
	}
	lists, err := c.ReadOrderLists(ctx, orders.MaxRead, now)
	if err == nil {
		snapshot.Available, snapshot.Mine, snapshot.Requested = lists.Available, lists.Mine, lists.Requested
		return snapshot, nil
	}
	if !errors.Is(err, api.ErrOrderListsUnsupported) {
		return nil, err
	}
	for _, list := range orders.Lists {
		got, err := c.ReadOrders(ctx, list, orders.MaxRead)
		if err != nil {
			return nil, err
		}
		switch list {
		case orders.ListAvailable:
			snapshot.Available = got
		case orders.ListMine:
			snapshot.Mine = got
		case orders.ListRequested:
			snapshot.Requested = got
		}
	}
	return snapshot, nil
}

// setOrdersRetry keeps the next attempt of the work order sync. A refusal of
// the key stops it; a business refusal of an order never reaches this.
func setOrdersRetry(state *config.OrdersState, now time.Time, err error) {
	state.LastError = "orders_sync_failed"
	if refusal, ok := errors.AsType[*api.Error](err); ok {
		switch refusal.Status {
		case 401:
			state.Suspended, state.LastError, state.RetryAt = true, "unauthorized", time.Time{}
			return
		case 429:
			state.LastError = "too_many_requests"
			if refusal.RetryAfter > 0 {
				state.Failures++
				state.RetryAt = now.Add(refusal.RetryAfter)
				return
			}
		}
	}
	state.Failures++
	state.RetryAt = now.Add(retryDelay(state.Failures))
}

// orderFailure records a failed request of the work order pass. An old backend
// has no work order route and answers an unknown path with 404 or 405: the
// pass then waits an hour instead of asking again on every tick.
func orderFailure(state *config.OrdersState, now time.Time, err error) {
	if refusal, ok := errors.AsType[*api.Error](err); ok && (refusal.Status == http.StatusNotFound || refusal.Status == http.StatusMethodNotAllowed) {
		state.LastError, state.RetryAt = "orders_unsupported", now.Add(time.Hour)
		return
	}
	setOrdersRetry(state, now, err)
}

func pruneOrderSources(state *config.OrdersState, files []string) {
	keep := map[string]bool{}
	for _, path := range files {
		keep[path] = true
	}
	for path := range state.Sources {
		if !keep[path] {
			delete(state.Sources, path)
			delete(state.Installs, path)
			delete(state.Queued, path)
		}
	}
}

func pruneOrderReceipts(state *config.OrdersState) {
	if len(state.Receipts) <= maxSettledReceipts {
		return
	}
	queued := map[string]bool{}
	for _, ids := range state.Queued {
		for _, id := range ids {
			queued[id] = true
		}
	}
	pruneReceipts(state.Receipts, func(key string, receipt orders.Receipt) (time.Time, bool) {
		_, id, _ := strings.Cut(key, "\t")
		return receipt.At, receipt.Outcome != "" && !queued[id]
	})
}
