package installer

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/diagnostics"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/membercraft"
	"tigerteam.gg/qm-uploader/internal/orders"
	"tigerteam.gg/qm-uploader/internal/syncer"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

const (
	sampleEvery = 5 * time.Second
	// tickEvery is how often the watcher looks at the stamps of the saves. A save that moved starts a pass at once, and the
	// pass one tick later is the second sample that proves it is stable.
	tickEvery      = time.Second
	refreshEvery   = 15 * time.Minute
	ownershipRetry = 30 * time.Minute
	craftDataFile  = "CraftsData.lua"
)

var errSaveChanged = errors.New("the saved addon file changed during sync")

type watcher struct {
	nextFeed          time.Time
	bundle, allowBank bool
	key               string
	wowPath           string
	clients           []string
	files             []string
	previous          map[string]config.FileSignature
	badSaves          map[string]config.FileSignature
	nextRefresh       time.Time
	// identitySeen is the save that the automatic binding last checked, and
	// identityAnswers what the server last said about each character, owned or
	// not. Both belong to the member key in identityKey. None is saved: a
	// restart checks again once.
	identityKey     string
	identitySeen    map[string]config.FileSignature
	identityAnswers map[string]identityAnswer
	// identityRetry is set while a question about a character has no answer,
	// because the request failed. The binding is asked again on the next pass
	// that is not within the retry time, with or without a change of the save.
	identityRetry bool
	// installSeen is the install id that each save held when it was last read.
	// It is not saved.
	installSeen map[string]installRead
	// bound is the saves that the order pass proved to be the account of the binding in this pass. The calendar
	// sends commands only from them. It is nil when the order pass did not run or proved nothing.
	bound map[string]orders.Outbox
	// diag sends the diagnostic reports of the saves. It remembers what it sent.
	diag diagnostics.Reporter
	// recap follows the combat log of each client. It is not saved: a restart reads the end of the log again.
	recap syncer.Recap
	// unsettled is set when the last sample saw a save that was new or had moved. The next tick samples again.
	unsettled bool
	// saves is what this pass took from each stable save. A sample starts a pass and ends the one before, and endPass
	// ends the last one, so no result of a read outlives its pass.
	saves map[string]*save
	// client is reused across watcher passes so HTTP connections and ETag caches persist.
	client    *api.Client
	clientKey string
}

// installRead is what one save held at one content hash. An empty id is a save
// that is not an account of the addon. err is set when the outbox could not be
// read as a whole; the outbox then holds what came before the part that failed.
type installRead struct {
	feeds  []feedCommand
	digest [sha256.Size]byte
	outbox orders.Outbox
	err    error
	// calendar is the calendar outbox of the same save, read from the same bytes.
	calendar    calendar.Outbox
	calendarErr error
}

// sendDiagnostics sends the diagnostic reports of the stable saves. The reports are optional, so an error is dropped: it
// never reaches the state or the retry timers of the craft sync.
func (w *watcher) sendDiagnostics(ctx context.Context, c *api.Client, stable map[string]config.FileSignature, now time.Time) {
	var paths []string
	for _, path := range w.files {
		if _, ok := stable[path]; ok {
			paths = append(paths, path)
		}
	}
	w.diag.Load = w.reports(stable)
	defer func() { w.diag.Load = nil }()
	_ = w.diag.Send(ctx, c, paths, now)
}

func (w *watcher) discover(clients []string) {
	w.clients = clients
	w.files = nil
	for _, client := range clients {
		w.files = append(w.files, wow.AccountSavedVariablesPaths(client)...)
	}
}

func signature(info os.FileInfo) config.FileSignature {
	return config.FileSignature{Size: info.Size(), MTimeNS: info.ModTime().UnixNano()}
}

func sourceSignature(path string) (config.FileSignature, bool) {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return config.FileSignature{}, false
	}
	return signature(info), true
}

func (w *watcher) sample() map[string]config.FileSignature {
	next := map[string]config.FileSignature{}
	stable := map[string]config.FileSignature{}
	w.unsettled = false
	w.saves = nil
	for _, path := range w.files {
		if stamp, ok := sourceSignature(path); ok {
			next[path] = stamp
			if old, seen := w.previous[path]; seen && old == stamp {
				stable[path] = stamp
			} else {
				w.unsettled = true
			}
		}
	}
	w.previous = next
	return stable
}

// moved reports whether the next pass must not wait: a save differs from the last sample, or the last sample saw one move and
// needs a second equal sample. It only reads stamps.
func (w *watcher) moved() bool {
	if w.unsettled {
		return true
	}
	for _, path := range w.files {
		stamp, ok := sourceSignature(path)
		old, seen := w.previous[path]
		if ok != seen || (ok && stamp != old) {
			return true
		}
	}
	return false
}

// readSized reads exactly size bytes. A reader that has fewer bytes or more bytes than that is a file that changed.
func readSized(r io.Reader, size int64) ([]byte, error) {
	return config.ReadExact(r, size, errSaveChanged)
}

// hashSave computes the SHA-256 digest of a saved file that stayed unchanged before and after the read,
// using a reusable scratch buffer to avoid allocating the full file size on idle passes.
func hashSave(path string, stamp config.FileSignature, scratch *[]byte) ([sha256.Size]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return [sha256.Size]byte{}, err
	}
	defer f.Close()
	before, err := f.Stat()
	if err != nil || signature(before) != stamp {
		return [sha256.Size]byte{}, errSaveChanged
	}
	if stamp.Size > lua.MaxSource {
		return [sha256.Size]byte{}, errors.New("the saved addon file is too large")
	}
	digest, err := config.HashExact(f, stamp.Size, scratch, errSaveChanged)
	if err != nil {
		return [sha256.Size]byte{}, err
	}
	after, statErr := os.Stat(path)
	if statErr != nil || signature(after) != stamp || !os.SameFile(before, after) {
		return [sha256.Size]byte{}, errSaveChanged
	}
	return digest, nil
}

// readSave reads one saved file that stayed the same before and after the read. The buffer has the size of the stamp,
// so the read allocates once. A file that is shorter or longer than the stamp changed, and so does one that is
// replaced during the read.
func readSave(path string, stamp config.FileSignature) ([]byte, error) {
	return readSaveInto(path, stamp, nil)
}

func readSaveInto(path string, stamp config.FileSignature, buf []byte) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	before, err := f.Stat()
	if err != nil || signature(before) != stamp {
		return nil, errSaveChanged
	}
	if stamp.Size > lua.MaxSource {
		return nil, errors.New("the saved addon file is too large")
	}
	raw, err := config.ReadExactInto(f, stamp.Size, buf, errSaveChanged)
	if err != nil {
		return nil, err
	}
	after, statErr := os.Stat(path)
	if statErr != nil || signature(after) != stamp || !os.SameFile(before, after) {
		return nil, errSaveChanged
	}
	return raw, nil
}

type candidate struct {
	membercraft.Observation
	path string
}

func (w *watcher) collect(state *config.InstallerState, stable map[string]config.FileSignature, now time.Time, full bool) ([]candidate, map[string]config.FileSignature, string) {
	var pending []candidate
	parsed := map[string]config.FileSignature{}
	problem := ""
	for _, path := range w.files {
		stamp, ok := stable[path]
		if !ok {
			continue
		}
		old, known := state.Sources[path]
		if known && old.Signature == stamp && !hasDueObservation(old, now) {
			continue
		}
		if previous, bad := w.badSaves[path]; bad && previous == stamp && !full {
			continue
		}
		source, err := w.source(path, stamp)
		if err != nil {
			if errors.Is(err, errSaveChanged) {
				delete(w.previous, path)
			} else {
				w.badSaves[path] = stamp
				problem = "saved_variables_invalid"
			}
			continue
		}
		delete(w.badSaves, path)
		if old.InstallID != source.InstallID {
			old = config.InstallerSource{InstallID: source.InstallID}
		}
		if old.Observations == nil {
			old.Observations = map[string]config.InstallerObservation{}
		}
		// Keep watermarks for slots still in the save. A withdrawn or replaced slot
		// cannot keep a retry pending after the corresponding observation disappears.
		seen := map[string]bool{}
		for _, item := range source.Observations {
			key := item.Key()
			seen[key] = true
			previous, found := old.Observations[key]
			if found && previous.At == item.At && previous.Hash == item.Hash &&
				(previous.Reason == "" || previous.ContentID == contentID(item.Raw)) &&
				(previous.RetryAt.IsZero() || now.Before(previous.RetryAt)) {
				continue
			}
			if item.Problem != "" {
				old.Observations[key] = config.InstallerObservation{At: item.At, Hash: item.Hash, Reason: item.Problem}
				problem = item.Problem
				continue
			}
			pending = append(pending, candidate{Observation: item, path: path})
		}
		for key := range old.Observations {
			if !seen[key] {
				delete(old.Observations, key)
			}
		}
		state.Sources[path] = old
		parsed[path] = stamp
	}
	// Remove cutoffs apply across account copies too. Keep all withdrawals ahead of scans.
	cutoffs := map[string]int64{}
	for _, source := range state.Sources {
		for key, observation := range source.Observations {
			if prefix, ok := strings.CutSuffix(key, "\tremove"); ok && observation.At > now.Add(-31*24*time.Hour).Unix() {
				cutoffs[prefix] = max(cutoffs[prefix], observation.At)
			}
		}
	}
	for _, item := range pending {
		if item.Op == "remove" {
			key := item.Owner + "\t" + item.Profession
			cutoffs[key] = max(cutoffs[key], item.At)
		}
	}
	filtered := pending[:0]
	for _, item := range pending {
		if item.Op == "remove" || item.At > cutoffs[item.Owner+"\t"+item.Profession] {
			filtered = append(filtered, item)
		} else {
			recordResult(state, item, "", time.Time{})
		}
	}
	slices.SortFunc(filtered, func(x, y candidate) int {
		if x.Op == "remove" && y.Op != "remove" {
			return -1
		}
		if y.Op == "remove" && x.Op != "remove" {
			return 1
		}
		return cmp.Or(cmp.Compare(x.Key(), y.Key()), cmp.Compare(y.At, x.At), cmp.Compare(x.path, y.path))
	})
	return filtered, parsed, problem
}

func hasDueObservation(source config.InstallerSource, now time.Time) bool {
	for _, ob := range source.Observations {
		if !ob.RetryAt.IsZero() && !now.Before(ob.RetryAt) {
			return true
		}
	}
	return false
}

func recordResult(state *config.InstallerState, item candidate, reason string, retryAt time.Time) {
	observation := config.InstallerObservation{At: item.At, Hash: item.Hash, Reason: reason, RetryAt: retryAt}
	if reason != "" {
		observation.ContentID = contentID(item.Raw)
	}
	state.Sources[item.path].Observations[item.Key()] = observation
}

func replyRetryAt(reason string, received time.Time) time.Time {
	if reason == "not_owned" || reason == "unregistered" {
		return received.Add(ownershipRetry)
	}
	return time.Time{}
}

func contentID(data []byte) string {
	if len(data) == 0 {
		return ""
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func outputIdentity(path string, contents []byte) (config.FileIdentity, error) {
	f, err := os.Open(path)
	if err != nil {
		return config.FileIdentity{}, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return config.FileIdentity{}, err
	}
	if !info.Mode().IsRegular() {
		return config.FileIdentity{}, errors.New("craft data must be a regular file")
	}
	if contents != nil {
		matched := info.Size() == int64(len(contents)) && config.ReaderMatches(f, contents)
		after, statErr := os.Stat(path)
		if !matched || statErr != nil ||
			signature(after) != signature(info) || !os.SameFile(info, after) {
			return config.FileIdentity{}, errors.New("craft data changed during replacement")
		}
	}
	volume, number, err := fileNumber(f, info)
	return config.FileIdentity{FileSignature: signature(info), Volume: volume, File: number}, err
}

func destinations(state *config.InstallerState, clients []string, now time.Time) (paths []string, etag string, needsFile bool) {
	for _, client := range clients {
		folder := wow.AddonDir(client)
		prior := state.Destinations[folder]
		if now.Before(prior.RetryAt) {
			continue
		}
		identity, err := outputIdentity(filepath.Join(folder, craftDataFile), nil)
		if err != nil || identity != prior.File || prior.ETag == "" || !prior.RetryAt.IsZero() {
			needsFile = true
		}
		if len(paths) == 0 {
			etag = prior.ETag
		} else if etag != prior.ETag {
			needsFile = true
		}
		paths = append(paths, folder)
	}
	if needsFile {
		etag = ""
	}
	return paths, etag, needsFile
}

func requestBatch(etag string, items []candidate) api.CraftRequest {
	req := api.CraftRequest{KnownETag: etag, Operations: []json.RawMessage{}}
	empty, _ := json.Marshal(req)
	size := len(empty)
	for _, item := range items {
		n := len(item.Raw)
		if len(req.Operations) != 0 {
			n++
		}
		if len(req.Operations) == api.MaxCraftOperations || size+n > api.MaxCraftBody {
			break
		}
		size += n
		req.Operations = append(req.Operations, item.Raw)
	}
	return req
}

func retryDelay(failures int) time.Duration {
	delay := min(15*time.Second*(1<<min(failures-1, 6)), 15*time.Minute)
	return delay + time.Duration(rand.Int64N(int64(delay/5)))
}

func setRetry(state *config.InstallerState, now time.Time, err error) {
	state.LastError = "sync_failed"
	if refusal, ok := errors.AsType[*api.Error](err); ok {
		switch refusal.Status {
		case 401:
			state.Suspended = true
			state.LastError = "unauthorized"
			state.RetryAt = time.Time{}
			return
		case 429:
			state.LastError = "too_many_requests"
			if refusal.RetryAfter > 0 {
				state.RetryAt = now.Add(refusal.RetryAfter)
				return
			}
		case 400:
			state.LastError = "bad_request"
		case 413:
			state.LastError = "too_large"
		case 503:
			state.LastError = "retryable"
		}
	}
	state.Failures++
	state.RetryAt = now.Add(retryDelay(state.Failures))
}

func keyID(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

func (i *Installer) stateFor(key string) config.InstallerState {
	state := i.Store.LoadInstallerState()
	id := keyID(key)
	if state.KeyID != id {
		state = config.InstallerState{
			KeyID: id, Sources: map[string]config.InstallerSource{},
			Destinations: map[string]config.InstallerDestination{},
		}
	}
	return state
}

func (w *watcher) sync(ctx context.Context, c *api.Client, state *config.InstallerState, stable map[string]config.FileSignature, now time.Time, full bool) (bool, error) {
	paths, etag, needsFile := destinations(state, w.clients, now)
	pending, parsed, problem := w.collect(state, stable, now, full)
	talents, pending := splitRows(pending, "talents")
	gear, pending := splitRows(pending, "gear")
	changed := problem != ""
	if changed {
		state.LastError = problem
	}
	if !full && !needsFile && len(parsed) == 0 && state.RetryAt.IsZero() {
		return changed, nil
	}

	if err := w.syncRows(ctx, c, state, talents, parsed, now, sendTalents); err != nil {
		return true, err
	}
	if err := w.syncRows(ctx, c, state, gear, parsed, now, sendGear); err != nil {
		return true, err
	}

	// A pass that ran only because talent or gear rows were new or due has no craft work. It sends no empty craft
	// request: that request would use the rate limit of the craft route for nothing.
	rowsOnly := len(talents)+len(gear) > 0 && len(pending) == 0 && !full && !needsFile && state.RetryAt.IsZero()

	for !rowsOnly {
		if !w.savesUnchanged(parsed) {
			return true, errSaveChanged
		}
		req := requestBatch(etag, pending)
		started := time.Now()
		reply, err := c.SyncCrafts(ctx, req)
		received := now.Add(time.Since(started))
		if err != nil {
			setRetry(state, received, err)
			return true, err
		}

		var file []byte
		if *reply.Changed {
			file, err = membercraft.Render(reply.Crafts)
			if err != nil {
				setRetry(state, now, err)
				return true, err
			}
		}
		for index, result := range reply.Results {
			if result.Reason != "" {
				problem = result.Reason
			}
			recordResult(state, pending[index], result.Reason, replyRetryAt(result.Reason, received))
		}

		if file != nil {
			for _, folder := range paths {
				output, saveErr := writeCraftFile(folder, file)
				if saveErr != nil {
					prior := state.Destinations[folder]
					prior.Failures++
					prior.RetryAt = now.Add(retryDelay(prior.Failures))
					state.Destinations[folder] = prior
					problem = "craft_file_write_failed"
					continue
				}
				state.Destinations[folder] = config.InstallerDestination{ETag: reply.ETag, File: output}
			}
		}
		state.LastSync = received
		state.LastError = problem
		state.RetryAt, state.Failures = time.Time{}, 0
		pending = pending[len(req.Operations):]
		if len(pending) == 0 {
			break
		}
		// The next request may condition on this reply only for destinations that received it.
		paths, etag, _ = destinations(state, w.clients, now)
	}
	if rowsOnly && !w.savesUnchanged(parsed) {
		return true, errSaveChanged
	}
	for path, stamp := range parsed {
		source := state.Sources[path]
		source.Signature = stamp
		state.Sources[path] = source
	}
	if problem == "" {
		state.LastError = retainedProblem(state)
	}
	if problem == "craft_file_write_failed" || problem == "saved_variables_invalid" {
		return true, errors.New(problem)
	}
	return true, nil
}

func retainedProblem(state *config.InstallerState) string {
	for _, dest := range state.Destinations {
		if !dest.RetryAt.IsZero() {
			return "craft_file_write_failed"
		}
	}
	problem := ""
	for _, source := range state.Sources {
		for _, ob := range source.Observations {
			if ob.Reason != "" && (problem == "" || ob.Reason < problem) {
				problem = ob.Reason
			}
		}
	}
	return problem
}

func writeCraftFile(folder string, data []byte) (config.FileIdentity, error) {
	if _, err := update.WriteAddonData(folder, craftDataFile, data); err != nil {
		return config.FileIdentity{}, err
	}
	return outputIdentity(filepath.Join(folder, craftDataFile), data)
}

// splitRows takes the rows of one saved value (talents or gear) out of the observations. They go to their own route.
func splitRows(items []candidate, op string) (rows, rest []candidate) {
	rest = items[:0]
	for _, item := range items {
		if item.Op == op {
			rows = append(rows, item)
		} else {
			rest = append(rest, item)
		}
	}
	return rows, rest
}

// recordFailure keeps a saved row pending after a failed request. The delay grows with each failure of the same
// row, up to 15 minutes. A row with another time or content starts again.
func recordFailure(state *config.InstallerState, item candidate, retryAt time.Time, failures int) {
	recordResult(state, item, "sync_failed", retryAt)
	observation := state.Sources[item.path].Observations[item.Key()]
	observation.Failures = failures
	state.Sources[item.path].Observations[item.Key()] = observation
}

func failuresOf(state *config.InstallerState, item candidate) int {
	previous, found := state.Sources[item.path].Observations[item.Key()]
	if !found || previous.At != item.At || previous.Hash != item.Hash {
		return 0
	}
	return previous.Failures
}

func (w *watcher) savesUnchanged(parsed map[string]config.FileSignature) bool {
	unchanged := true
	for path, stamp := range parsed {
		if current, ok := sourceSignature(path); !ok || current != stamp {
			delete(w.previous, path)
			unchanged = false
		}
	}
	return unchanged
}

// rowBatchBytes is the size at which a batch of saved rows stops growing.
const rowBatchBytes = 30 * 1024

// rowSender posts one batch of saved rows to their route and gives one result for each row.
type rowSender func(ctx context.Context, c *api.Client, batch []json.RawMessage) ([]api.CraftResult, error)

func sendTalents(ctx context.Context, c *api.Client, batch []json.RawMessage) ([]api.CraftResult, error) {
	reply, err := c.SyncTalents(ctx, api.RowsRequest{Observations: batch})
	return reply.Results, err
}

func sendGear(ctx context.Context, c *api.Client, batch []json.RawMessage) ([]api.CraftResult, error) {
	reply, err := c.SyncGear(ctx, api.RowsRequest{Observations: batch})
	return reply.Results, err
}

// syncRows sends the changed rows of one saved value (addon/SYNC.md, "Talent sync" and "Gear sync"). A failed
// request keeps each row pending with a retry time that backs off, and never stops the craft sync that follows.
// A key that the server refuses (401), a changed save and a stop of the program end the pass: the error is
// returned and unsent rows wait.
func (w *watcher) syncRows(ctx context.Context, c *api.Client, state *config.InstallerState, items []candidate, parsed map[string]config.FileSignature, now time.Time, send rowSender) error {
	for len(items) > 0 {
		if !w.savesUnchanged(parsed) {
			return errSaveChanged
		}
		// Ten rows at most, and about 30 KiB: a talent row is small, but a gear row can hold long names.
		size, count := 0, 0
		for count < min(len(items), api.MaxTalentObservations) && (count == 0 || size+len(items[count].Raw)+1 <= rowBatchBytes) {
			size += len(items[count].Raw) + 1
			count++
		}
		batch := items[:count]
		raw := make([]json.RawMessage, len(batch))
		for index, item := range batch {
			raw[index] = item.Raw
		}
		started := time.Now()
		results, err := send(ctx, c, raw)
		received := now.Add(time.Since(started))
		if err != nil {
			refusal, isRefusal := errors.AsType[*api.Error](err)
			switch {
			case errors.Is(err, context.Canceled):
				// A stop is not a failure of the server. Nothing is recorded and the pass ends with the error, so the
				// signature of the save is not kept and the rows are read and sent again on the next pass.
				return err
			case isRefusal && refusal.Status == 401:
				setRetry(state, received, err)
				return err
			case isRefusal && refusal.Status == 429 && refusal.RetryAfter > 0:
				for _, item := range items {
					recordFailure(state, item, received.Add(refusal.RetryAfter), failuresOf(state, item))
				}
			default:
				for _, item := range items {
					failures := failuresOf(state, item) + 1
					recordFailure(state, item, received.Add(retryDelay(failures)), failures)
				}
			}
			return nil
		}
		for index, result := range results {
			recordResult(state, batch[index], result.Reason, replyRetryAt(result.Reason, received))
		}
		items = items[len(batch):]
	}
	return nil
}
