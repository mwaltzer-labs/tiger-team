package installer

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

// errCalendarRevoked is returned when a calendar route refuses the key (401). The member pass then ends the
// work order import with the same withdrawal that every other refusal of the key uses.
var errCalendarRevoked = errors.New("the server refused the key on a calendar route")

// calendarPlaceholder is the content of CalendarData.lua when the game must hold no calendar data.
const calendarPlaceholder = "-- Cleared by the Tiger Team installer.\n"

const (
	calendarDataFile = "CalendarData.lua"
	// maxCalendarSends bounds the commands of one pass. The calendar routes allow 60 requests of a member in each ten
	// minutes, and a pass runs every five seconds, so one pass sends two commands at most.
	maxCalendarSends = 2
)

// calendarStateFor reads the private calendar state of one member key and one binding. The receipts of another key or
// another binding are dropped: a command carries the binding id in its save, and a command of an old binding is never sent.
func (i *Installer) calendarStateFor(key, bindingID string) (config.CalendarState, error) {
	state, err := i.calendarSnapshotStateFor(key)
	if err != nil {
		return config.CalendarState{}, err
	}
	if state.BindingID != bindingID {
		keep, seq := state.Snapshot, state.Seq
		state = config.NewCalendarState(state.KeyID)
		state.BindingID, state.Snapshot, state.Seq = bindingID, keep, seq
	}
	return state, nil
}

// calendarSources lists the calendar outbox of each save that the order pass proved to be the bound account, in a stable order.
func (w *watcher) calendarSources(binding *config.Binding) []calendarSource {
	var sources []calendarSource
	if binding == nil {
		return nil
	}
	for _, path := range w.files {
		bound, ok := w.bound[path]
		read := w.installSeen[path]
		// A save whose calendar table cannot be read as a whole sends nothing and keeps its last known commands.
		if !ok || read.calendarErr != nil || read.calendar.BindingID != binding.BindingID {
			continue
		}
		sources = append(sources, calendarSource{install: bound.InstallID, outbox: read.calendar})
	}
	return sources
}

type calendarSource struct {
	install string
	outbox  calendar.Outbox
}

// calendarSnapshotStateFor reads the private calendar state for a snapshot-only pass when the work order state is unavailable.
// The binding and receipts of the same member key stay intact; another key starts clean.
func (i *Installer) calendarSnapshotStateFor(key string) (config.CalendarState, error) {
	state, err := i.Store.LoadCalendarState()
	if err != nil {
		return config.CalendarState{}, err
	}
	if id := keyID(key); state.KeyID != id {
		next := config.NewCalendarState(id)
		next.Seq = state.Seq
		return next, nil
	}
	return state, nil
}

// syncCalendar sends the queued calendar commands of the member, keeps their receipts, and refreshes CalendarData.lua
// on a full pass and after a command settled. It keeps its own state and its own retry times, so a failure here
// changes nothing of the craft sync or of the work orders. A nil orders state runs a snapshot-only pass.
func (i *Installer) syncCalendar(ctx context.Context, c *api.Client, w *watcher, orders *config.OrdersState, key string, now time.Time, full bool) error {
	var (
		state config.CalendarState
		err   error
	)
	if orders == nil {
		state, err = i.calendarSnapshotStateFor(key)
	} else {
		bindingID := ""
		if orders.Binding != nil {
			bindingID = orders.Binding.BindingID
		}
		state, err = i.calendarStateFor(key, bindingID)
	}
	if err != nil {
		return err
	}
	var sources []calendarSource
	if orders != nil {
		sources = w.calendarSources(orders.Binding)
	}
	changed, settled, sendErr := i.calendarCommands(ctx, c, &state, sources, now)
	if errors.Is(sendErr, errCalendarRevoked) {
		return errors.Join(sendErr, i.dropCalendarSnapshot(&state))
	}
	// A read that waited for its retry time is asked for as soon as the time is due, also on a pass that is not full.
	if settled {
		// The send proved the server reachable, so an old backoff does not hold the read. The snapshot time is reset, so a
		// receipt waits for this read even when the clock went back.
		state.RetryAt, state.SnapshotAt = time.Time{}, time.Time{}
	}
	fromBundle, feedErr := i.syncFeeds(ctx, c, w, orders, &state, now, full || settled)
	if errors.Is(feedErr, errCalendarRevoked) {
		return errors.Join(feedErr, i.dropCalendarSnapshot(&state))
	}
	sendErr = errors.Join(sendErr, feedErr)
	retryDue := !state.RetryAt.IsZero() && !now.Before(state.RetryAt)
	// A state with no written revision (a new binding, or a failed write) writes the file and the slots again.
	if !fromBundle && (full || settled || retryDue || (len(state.Snapshot) != 0 && (changed || state.Revision == ""))) {
		refreshed, refreshErr := i.refreshCalendar(ctx, c, w, &state, now, full || settled || retryDue)
		changed = changed || refreshed
		sendErr = errors.Join(sendErr, refreshErr)
		if errors.Is(refreshErr, errCalendarRevoked) {
			return errors.Join(sendErr, i.dropCalendarSnapshot(&state))
		}
	}
	if changed {
		sendErr = errors.Join(sendErr, i.Store.SaveCalendarState(state))
	}
	return sendErr
}

// dropCalendarSnapshot forgets the snapshot after the server refused the key, so no later pass writes it again.
func (i *Installer) dropCalendarSnapshot(state *config.CalendarState) error {
	cleared := config.NewCalendarState(state.KeyID)
	cleared.Seq, cleared.LastError = state.Seq, "unauthorized"
	*state = cleared
	return i.Store.SaveCalendarState(*state)
}

// calendarCommands reconciles the saves with the receipts and sends the commands that have no outcome yet.
func (i *Installer) calendarCommands(ctx context.Context, c *api.Client, state *config.CalendarState, sources []calendarSource, now time.Time) (changed, settled bool, err error) {
	for _, source := range sources {
		if !slices.Equal(state.Queued[source.install], source.outbox.IDs) {
			state.Queued[source.install], changed = source.outbox.IDs, true
		}
		for key, receipt := range state.Receipts {
			install, id, _ := strings.Cut(key, "\t")
			if install != source.install || receipt.Outcome != "" || slices.Contains(source.outbox.IDs, id) {
				continue
			}
			// The save does not list the command any more, so its outcome cannot be proved.
			receipt.Outcome, receipt.Reason, receipt.At = calendar.Unconfirmed, "not_queued", now
			state.Receipts[key], changed, settled = receipt, true, true
		}
	}
	sends, stopped := 0, false
	for _, source := range sources {
		for _, command := range source.outbox.Commands {
			key := calendar.Key(source.install, command.ID)
			prior, known := state.Receipts[key]
			digest := command.Digest()
			switch {
			case known && prior.Digest != digest && (prior.Digest != "" || prior.Outcome == ""):
				// The id was used before with other content, for example by a save that was restored from an older copy.
				// The result of the old command is not the result of this one, so it is refused and never sent.
				if prior.Outcome != calendar.Refused || prior.Reason != "command_changed" {
					state.Receipts[key] = calendar.Receipt{Op: command.KnownOp(), Subject: command.Subject(), Digest: prior.Digest, Outcome: calendar.Refused, Reason: "command_changed", At: now}
					changed, settled = true, true
				}
				continue
			case known && prior.Outcome != "":
				continue
			case known && !prior.FirstAt.IsZero() && now.Sub(prior.FirstAt) > calendar.RetryHorizon:
				prior.Outcome, prior.Reason, prior.At = calendar.Unconfirmed, "retry_expired", now
				state.Receipts[key], changed, settled = prior, true, true
				continue
			case !calendar.ValidCommandID(command.ID):
				// An id that the file cannot carry gets no receipt: the game could not read it, and it must not block the others.
				continue
			case command.Problem != "":
				state.Receipts[key] = calendar.Receipt{Op: command.KnownOp(), Subject: command.Subject(), Digest: digest, Outcome: calendar.Refused, Reason: command.Problem, At: now}
				changed, settled = true, true
				continue
			case stopped || sends == maxCalendarSends || now.Before(prior.RetryAt):
				continue
			}
			body, bodyErr := command.Body()
			if bodyErr != nil {
				state.Receipts[key] = calendar.Receipt{Op: command.KnownOp(), Subject: command.Subject(), Digest: digest, Outcome: calendar.Refused, Reason: "command_too_large", At: now}
				changed, settled = true, true
				continue
			}
			sends++
			// The attempt is saved before the request: a reply that is lost must leave evidence that the command was sent.
			attempt := prior
			attempt.Op, attempt.Subject, attempt.Digest, attempt.At = command.KnownOp(), command.Subject(), digest, now
			if attempt.FirstAt.IsZero() {
				attempt.FirstAt = now
			}
			attempt.Attempts++
			state.Receipts[key] = attempt
			if saveErr := i.Store.SaveCalendarState(*state); saveErr != nil {
				return true, settled, saveErr
			}
			reply, sendErr := c.CalendarAction(ctx, body)
			var refusal *api.CalendarRefusal
			switch {
			case sendErr == nil:
				attempt.Outcome, attempt.Reason, attempt.Message, attempt.Result, attempt.EventID = reply.Outcome, reply.Reason, reply.Message, reply.Result, reply.EventID
				attempt.Failures, attempt.RetryAt = 0, time.Time{}
				attempt.At = now
				settled = true
			case errors.As(sendErr, &refusal):
				attempt.Outcome, attempt.Reason, attempt.At = calendar.Refused, refusal.Reason, now
				settled = true
			case calendarKeyRefused(sendErr):
				// The key does not work any more. The attempt stays open, and nothing more is sent.
				state.LastError = "unauthorized"
				stopped, err = true, errors.Join(err, errCalendarRevoked)
			default:
				// The outcome is not known yet. This row backs off by its own failures and holds back no other row.
				calendarFailure(&attempt, now, sendErr)
				state.LastError = "calendar_sync_failed"
				stopped = true
				if errors.Is(sendErr, context.Canceled) {
					err = sendErr
				}
			}
			state.Receipts[key], changed = attempt, true
		}
	}
	if changed {
		pruneCalendarReceipts(state)
	}
	return changed, settled, err
}

// calendarFailure sets the next attempt of one row. A 429 keeps its Retry-After. An old backend without the route answers 404 or 405, and the row waits an hour.
func calendarKeyRefused(err error) bool {
	refusal, ok := errors.AsType[*api.Error](err)
	return ok && refusal.Status == http.StatusUnauthorized
}

func calendarFailure(receipt *calendar.Receipt, now time.Time, err error) {
	receipt.Failures++
	if refusal, ok := errors.AsType[*api.Error](err); ok {
		switch {
		case refusal.Status == http.StatusNotFound || refusal.Status == http.StatusMethodNotAllowed:
			receipt.RetryAt = now.Add(time.Hour)
			return
		case refusal.Status == http.StatusTooManyRequests && refusal.RetryAfter > 0:
			receipt.RetryAt = now.Add(refusal.RetryAfter)
			return
		}
	}
	receipt.RetryAt = now.Add(retryDelay(receipt.Failures))
}

func pruneCalendarReceipts(state *config.CalendarState) {
	pruneReceipts(state.Receipts, func(key string, receipt calendar.Receipt) (time.Time, bool) {
		install, id, _ := strings.Cut(key, "\t")
		return receipt.At, receipt.Outcome != "" && !slices.Contains(state.Queued[install], id)
	})
}

// calendarExports are the receipts that the file hands to the game: the settled commands that a bound save still lists.
func calendarExports(state *config.CalendarState) []calendar.Export {
	var out []calendar.Export
	for key, receipt := range state.Receipts {
		install, id, _ := strings.Cut(key, "\t")
		// A receipt under an id that the file cannot carry would make every render fail.
		if receipt.Outcome == "" || !calendar.ValidCommandID(id) || !slices.Contains(state.Queued[install], id) {
			continue
		}
		out = append(out, calendar.Export{CommandID: id, Receipt: receipt})
	}
	slices.SortFunc(out, func(x, y calendar.Export) int {
		return cmp.Compare(x.CommandID, y.CommandID)
	})
	return out
}

// snapshotCovers is true when the snapshot was read at or after the newest receipt. A receipt never goes to the game without
// a snapshot that shows its result, because the game stops waiting for a command when it holds the receipt.
func snapshotCovers(readAt time.Time, receipts []calendar.Export) bool {
	return !slices.ContainsFunc(receipts, func(r calendar.Export) bool { return r.Receipt.At.After(readAt) })
}

// refreshCalendar reads the snapshot when asked to, and writes CalendarData.lua and the courier slots into each client when its
// revision or its receipts changed. A failed read keeps its retry time and writes nothing while a receipt waits for a newer snapshot.
func (i *Installer) refreshCalendar(ctx context.Context, c *api.Client, w *watcher, state *config.CalendarState, now time.Time, read bool) (bool, error) {
	changed := false
	if read && !now.Before(state.RetryAt) {
		raw, err := c.Calendar(ctx)
		if err == nil {
			// The reply is checked before it is kept: a reply that fails the check never reaches the file.
			if _, _, _, err = calendar.Render(raw, nil, now, calendar.MaxSeq); err == nil {
				state.Snapshot, state.SnapshotAt, state.RetryAt, state.Failures, changed = raw, now, time.Time{}, 0, true
				state.LastError = ""
				for _, receipt := range state.Receipts {
					if receipt.Outcome == "" && receipt.Failures > 0 {
						state.LastError = "calendar_sync_failed"
						break
					}
				}
			}
		}
		if err != nil {
			if calendarKeyRefused(err) {
				return changed, errCalendarRevoked
			}
			// A failed read is not an error of the pass. The state keeps the retry time and the old file stays.
			state.LastError = "calendar_read_failed"
			state.Failures++
			state.RetryAt = readRetry(w, now, state.Failures, err)
			changed = true
		}
	}
	receipts := calendarExports(state)
	if len(state.Snapshot) == 0 || len(w.clients) == 0 || !snapshotCovers(state.SnapshotAt, receipts) {
		return changed, nil
	}
	prepared, err := calendar.Prepare(state.Snapshot, receipts, now)
	if err != nil {
		return changed, err
	}
	type target struct {
		client string
		keep   []byte
		err    error
	}
	targets := make([]target, len(w.clients))
	floor := state.Seq
	needsWrite := false
	for idx, client := range w.clients {
		old, readErr := readCalendarData(filepath.Join(wow.AddonDir(client), calendarDataFile))
		if readErr != nil {
			targets[idx] = target{client: client, err: readErr}
			continue
		}
		floor = max(floor, calendarFloor(client, old))
		if oldRevision, oldReceipts := calendar.FileRevisions(old); old != nil && oldRevision == prepared.Revision && oldReceipts == prepared.ReceiptsRevision && lua.Whole(old) {
			targets[idx] = target{client: client, keep: old}
		} else {
			targets[idx] = target{client: client}
			needsWrite = true
		}
	}
	var file []byte
	if needsWrite {
		seq, seqErr := calendar.NextSeq(floor, now)
		if seqErr != nil {
			return changed, seqErr
		}
		file, err = prepared.Marshal(seq)
		if err != nil {
			return changed, err
		}
		floor = seq
	}
	// Even an unchanged export can replace the only slot with a higher sequence.
	// Save that sequence first. An empty revision makes a partial write retryable.
	if floor > state.Seq {
		state.Seq, state.Revision = floor, ""
		if err := i.Store.SaveCalendarState(*state); err != nil {
			return false, err
		}
		changed = false
	}
	var failed []error
	for _, t := range targets {
		switch {
		case t.err != nil:
			failed = append(failed, t.err)
		case t.keep != nil:
			failed = append(failed, update.WriteSlots(t.client, t.keep))
		default:
			if _, writeErr := update.WriteAddonData(wow.AddonDir(t.client), calendarDataFile, file); writeErr != nil {
				failed = append(failed, writeErr)
				continue
			}
			failed = append(failed, update.WriteSlots(t.client, file))
		}
	}
	err = errors.Join(failed...)
	revision := prepared.Revision
	if err != nil {
		// A pass that failed leaves no written revision, so the next pass writes again.
		revision = ""
	}
	if state.Revision != revision || state.ReceiptsRevision != prepared.ReceiptsRevision {
		state.Revision, state.ReceiptsRevision, changed = revision, prepared.ReceiptsRevision, true
	}
	return changed, err
}

func calendarFloor(client string, main []byte) int64 {
	floor := calendar.FileSeq(main)
	update.ReadSlotData(client, calendar.MaxFile, func(data []byte) {
		floor = max(floor, calendar.FileSeq(data))
	})
	return floor
}

// readCalendarData reads an existing regular CalendarData.lua up to calendar.MaxFile bytes without following a link.
// Missing and oversized regular files need replacement.
func readCalendarData(path string) ([]byte, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: %q", update.ErrUnsafeInbox, path)
	}
	if info.Size() > calendar.MaxFile {
		return nil, nil
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return readSized(f, info.Size())
}

// readRetry is the next time to read the snapshot after a failed read. A 429 keeps its Retry-After, and an old backend
// without the route waits an hour. Any other wait ends at the next full pass, so a backoff never makes a full pass skip the read.
func readRetry(w *watcher, now time.Time, failures int, err error) time.Time {
	if refusal, ok := errors.AsType[*api.Error](err); ok {
		if refusal.Status == http.StatusNotFound || refusal.Status == http.StatusMethodNotAllowed {
			return now.Add(time.Hour)
		}
		if refusal.Status == http.StatusTooManyRequests && refusal.RetryAfter > 0 {
			next := now.Add(refusal.RetryAfter)
			if !w.nextRefresh.IsZero() && next.After(w.nextRefresh) {
				next = w.nextRefresh
			}
			return next
		}
	}
	next := now.Add(retryDelay(failures))
	if !w.nextRefresh.IsZero() && next.After(w.nextRefresh) {
		next = w.nextRefresh
	}
	return next
}

// Older installers stored the sequence only in the game files. Save it before
// a key or folder change clears them. A state error must never prevent cleanup.
func (i *Installer) withdrawCalendar(clients []string, revoked bool, inboxErr error) error {
	if len(clients) == 0 && !revoked {
		return inboxErr
	}
	state, err := i.Store.LoadCalendarState()
	if err == nil {
		previous := state.Seq
		for _, client := range clients {
			old, _ := readCalendarData(filepath.Join(wow.AddonDir(client), calendarDataFile))
			state.Seq = max(state.Seq, calendarFloor(client, old))
		}
		if revoked && (len(state.Snapshot) != 0 || state.Revision != "" || state.ReceiptsRevision != "" || len(state.Receipts) > 0 || len(state.Queued) > 0) {
			err = i.dropCalendarSnapshot(&state)
		} else if state.Seq > previous {
			err = i.Store.SaveCalendarState(state)
		}
	}
	return i.clearFeeds(clients, revoked, errors.Join(inboxErr, err, clearCalendarClients(clients)))
}

// clearCalendarFiles replaces CalendarData.lua of each known client with comments only. The file holds the signups and
// the receipts of the member, so forget does not leave it in the game.
func (i *Installer) clearCalendarFiles(saved config.InstallerConfig) error {
	return clearCalendarClients(i.knownClients(saved))
}

// clearCalendarClients does the same for the given clients, and for the courier slots that exist. A file that is a placeholder
// already is not written again, because a suspended pass runs this on every tick. A file or a slot that cannot be read or
// is not safe is an error: it can still hold member data.
func clearCalendarClients(clients []string) error {
	var failed []error
	for _, client := range clients {
		folder := wow.AddonDir(client)
		old, err := os.ReadFile(filepath.Join(folder, calendarDataFile))
		switch {
		case errors.Is(err, fs.ErrNotExist):
			err = nil
		case err == nil && string(old) != calendarPlaceholder:
			_, err = update.WriteAddonData(folder, calendarDataFile, []byte(calendarPlaceholder))
		}
		failed = append(failed, err, update.ClearSlots(client, []byte(calendarPlaceholder)))
	}
	return errors.Join(failed...)
}
