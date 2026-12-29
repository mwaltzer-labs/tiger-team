package installer

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/ledgerdata"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/orders"
	"tigerteam.gg/qm-uploader/internal/strategydata"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

// Calendar and orders also have legacy readers with their own receipt formats.
var feedFiles = map[string]struct {
	file, global string
	lists        []string
	maxFile      int
}{
	"calendar":   {calendarDataFile, calendar.Assignment, []string{"events", "away"}, calendar.MaxFile},
	"orders":     {"", "", []string{"available", "mine", "requested"}, 0},
	"ledger":     {ledgerdata.File, ledgerdata.Assignment, []string{"awards"}, ledgerdata.MaxFile},
	"strategies": {strategyDataFile, strategydata.Assignment, []string{"strategies", "nights", "my_nights"}, strategydata.MaxFile},
	"market":     {"MarketData.lua", "TigerQuartermasterMarketData", []string{"items", "disenchant"}, 0},
	"news":       {"NewsData.lua", "TigerQuartermasterNewsData", []string{"news"}, 0},
	"coach":      {"CoachData.lua", "TigerQuartermasterCoachData", []string{"member_goals", "trends"}, 0},
	"bounties":   {"BountyData.lua", "TigerQuartermasterBountyData", []string{"runs", "goals", "my_goals"}, 0},
	"lockouts":   {"LockoutData.lua", "TigerQuartermasterLockoutData", []string{"lockouts"}, 0},
	"guild_bank": {"GuildBankData.lua", "TigerQuartermasterGuildBankData", []string{"banks"}, 0},
}

type feedExport map[string]map[string]any

func (out feedExport) loginFiles(seq int64, nextSlot int) (map[string][]byte, error) {
	files := make(map[string][]byte)
	for name, slice := range out {
		spec := feedFiles[name]
		if spec.file == "" {
			continue
		}
		value := maps.Clone(slice)
		value["sync_seq"], value["next_slot"] = seq, nextSlot
		data, err := lua.Marshal(spec.global, value)
		if err != nil {
			return nil, err
		}
		if spec.maxFile != 0 && len(data) > spec.maxFile {
			return nil, fmt.Errorf("%s is too large", spec.file)
		}
		files[spec.file] = data
	}
	return files, nil
}

// Only a duty macro can have line breaks. Keep each break between pipe
// characters so that two unsafe lines cannot form a valid pair.
func checkFeedText(name string, value map[string]any) error {
	if name != "strategies" {
		return lua.CheckWowText(value)
	}
	for key, item := range value {
		if !lua.SafeWowString(key, false) {
			return errors.New("lua: unsafe WoW text")
		}
		if key == "duties" {
			if duties, ok := item.([]any); ok {
				for _, duty := range duties {
					row, ok := duty.(map[string]any)
					if !ok {
						if err := lua.CheckWowText(duty); err != nil {
							return err
						}
						continue
					}
					for rk, rv := range row {
						if !lua.SafeWowString(rk, false) {
							return errors.New("lua: unsafe WoW text")
						}
						if rk == "macro" {
							if macro, ok := rv.(string); ok {
								if !lua.SafeWowString(macro, true) {
									return errors.New("lua: unsafe WoW text")
								}
								continue
							}
						}
						if err := lua.CheckWowText(rv); err != nil {
							return err
						}
					}
				}
				continue
			}
		}
		if err := lua.CheckWowText(item); err != nil {
			return err
		}
	}
	return nil
}

func renderBundle(b *api.Bundle, now time.Time) (feedExport, error) {
	out := feedExport{}
	for name, raw := range b.Slices {
		spec, known := feedFiles[name]
		if !known {
			continue
		}
		if name == "calendar" && bytes.Equal(raw, []byte("null")) {
			continue
		}
		value, meta, err := lua.DecodeJSONObjectMeta(raw)
		if err != nil {
			return out, fmt.Errorf("invalid %s slice", name)
		}
		if err := checkFeedText(name, value); err != nil {
			return out, err
		}
		delete(value, "bench_nights_30d")
		delete(value, "bench_receipts")
		for _, field := range spec.lists {
			if _, ok := value[field].([]any); !ok {
				return out, fmt.Errorf("invalid %s list in %s", field, name)
			}
		}
		switch name {
		case "calendar":
			// Only prepareFeedCalendar can add the calendar to a slot.
			continue
		case "ledger":
			if meta.InvalidUTF8 || meta.DuplicateKey || meta.NonLowerKey {
				if err := ledgerdata.Validate(raw); err != nil {
					return out, err
				}
			} else if err := ledgerdata.ValidateValue(value); err != nil {
				return out, err
			}
			value["generated_at"] = now.Unix()
		case "strategies":
			if meta.InvalidUTF8 || meta.DuplicateKey || meta.NonLowerKey {
				if err := strategydata.Validate(raw); err != nil {
					return out, err
				}
			} else if err := strategydata.ValidateValue(value); err != nil {
				return out, err
			}
			value["generated_at"] = now.Unix()
		}
		out[name] = value
	}
	return out, nil
}

// A work order may go only to the client with the current bound save.
// The existing inbox reader checks the binding and revision of this document.
func (i *Installer) feedOrders(w *watcher, state *config.OrdersState, raw []byte, now time.Time) (string, any, error) {
	if state == nil || !bindingCurrent(state) || state.OwnerPending || state.Suspended {
		return "", nil, nil
	}
	for path, box := range w.bound {
		if !boundTo(state, box) {
			continue
		}
		client, ok := boundClient(state, state.Binding, w.clients, path)
		if !ok {
			continue
		}
		lists, err := api.ParseOrderLists(raw)
		if err != nil {
			return "", nil, err
		}
		state.SnapshotRevision++
		state.Snapshot = &orders.Snapshot{
			Version: orders.Version, RefreshedAt: now, MaxAgeSeconds: int(orderSnapshotAge / time.Second),
			Revision: state.SnapshotRevision, Available: lists.Available, Mine: lists.Mine, Requested: lists.Requested,
		}
		if err := i.Store.SaveOrdersState(*state); err != nil {
			return "", nil, err
		}
		if err := publishInbox(state, w.clients, w.evidence(w.previous, now)); err != nil {
			return "", nil, err
		}
		return client, map[string]any{"payload": resultsDocument(*state, state.Binding), "binding_epoch": state.Binding.Epoch}, nil
	}
	return "", nil, nil
}

func (i *Installer) prepareFeedCalendar(cal *config.CalendarState, clients []string, raw []byte, now time.Time, out feedExport) (calendar.Prepared, error) {
	prepared, err := calendar.Prepare(raw, calendarExports(cal), now)
	if err != nil {
		return prepared, err
	}
	floor := cal.Seq
	for _, client := range clients {
		old, err := readCalendarData(filepath.Join(wow.AddonDir(client), calendarDataFile))
		if err != nil {
			return prepared, err
		}
		floor = max(floor, calendarFloor(client, old))
	}
	seq, err := calendar.NextSeq(floor, now)
	if err != nil {
		return prepared, err
	}
	prepared.Table()["seq"] = seq
	out["calendar"] = prepared.Table()
	cal.Seq = seq
	return prepared, i.Store.SaveCalendarState(*cal)
}

func (i *Installer) syncFeeds(ctx context.Context, c *api.Client, w *watcher, orders *config.OrdersState, cal *config.CalendarState, now time.Time, full bool) (bool, error) {
	if len(w.clients) == 0 || (!full && now.Before(w.nextFeed) && len(w.bound) == 0) {
		return false, nil
	}
	state, err := i.Store.LoadFeeds()
	if err != nil {
		return false, err
	}
	if state.KeyID != cal.KeyID {
		state = config.FeedState{KeyID: cal.KeyID, Seq: state.Seq}
	}
	if state.Cursor > 0 && orders != nil && bindingCurrent(orders) && len(w.bound) > 0 && orders.Binding.BindingID != state.BindingID {
		state.Cursor, state.ETag = 0, ""
		full = true
	}
	pending := state.Pending
	sendErr := i.sendFeedCommands(ctx, c, w, orders, &state, now)
	if errors.Is(sendErr, errCalendarRevoked) {
		return false, sendErr
	}
	if !full && now.Before(w.nextFeed) && (pending || !state.Pending) {
		return false, sendErr
	}
	w.nextFeed = now.Add(time.Minute)
	w.bundle = state.Cursor != 0
	if !slices.Equal(state.Clients, w.clients) || (full && !feedFilesPresent(w.clients, state)) {
		state.Cursor, state.ETag = 0, ""
	}
	b, err := c.SyncBundle(ctx, state.Cursor, state.ETag)
	if err != nil {
		if refusal, ok := errors.AsType[*api.Error](err); ok {
			switch refusal.Status {
			case 401:
				return false, errCalendarRevoked
			case 404, 405:
				w.nextFeed = now.Add(refreshEvery)
				w.bundle = false
				return false, sendErr
			case 429:
				w.nextFeed = now.Add(max(time.Minute, refusal.RetryAfter))
			}
		}
		return false, errors.Join(sendErr, err)
	}
	w.bundle = true
	if b == nil {
		if !state.Pending {
			return state.CalendarUnavailable, sendErr
		}
		b = &api.Bundle{Seq: state.Cursor, ETag: state.ETag}
	} else {
		state.CalendarUnavailable = slices.Contains(b.Unavailable, "calendar")
	}
	if b.Seq < state.Cursor {
		// A restored server can send a lower cursor only with a complete snapshot.
		for name := range feedFiles {
			if _, ok := b.Slices[name]; !ok && !slices.Contains(b.Unavailable, name) {
				return false, errors.New("incomplete sync bundle after server reset")
			}
		}
	}
	out, err := renderBundle(b, now)
	if err != nil {
		return false, err
	}
	rawCalendar, hasCalendar := b.Slices["calendar"]
	hasCalendar = hasCalendar && !bytes.Equal(rawCalendar, []byte("null"))
	var prepared calendar.Prepared
	if hasCalendar {
		prepared, err = i.prepareFeedCalendar(cal, w.clients, rawCalendar, now, out)
		if err != nil {
			return true, err
		}
	}
	var orderClient string
	var document any
	if raw, ok := b.Slices["orders"]; ok {
		delete(out, "orders")
		orderClient, document, err = i.feedOrders(w, orders, raw, now)
		if err != nil {
			return hasCalendar, err
		}
	}
	if err := i.publishFeeds(w.clients, out, &state, b.Seq, orderClient, document, now); err != nil {
		return hasCalendar, err
	}
	if hasCalendar {
		cal.Snapshot, cal.SnapshotAt, cal.RetryAt, cal.Failures = b.Slices["calendar"], now, time.Time{}, 0
		cal.Revision, cal.ReceiptsRevision = prepared.Revision, prepared.ReceiptsRevision
		if err := i.Store.SaveCalendarState(*cal); err != nil {
			return true, err
		}
	}
	for name := range out {
		if file := feedFiles[name].file; file != "" && !slices.Contains(state.Files, file) {
			state.Files = append(state.Files, file)
		}
	}
	state.Cursor, state.ETag, state.Clients, state.Pending = b.Seq, b.ETag, w.clients, false
	return hasCalendar || state.CalendarUnavailable, errors.Join(sendErr, i.Store.SaveFeeds(state))
}

// A previous pass can have published to a different client. clearFeeds
// reports a read error after it tries every known folder.
func (i *Installer) withFeedClients(clients []string) []string {
	prior, _ := i.Store.LoadFeeds()
	return appendUnique(slices.Clone(clients), prior.Clients)
}

func (i *Installer) clearFeeds(clients []string, revoked bool, err error) error {
	prior, loadErr := i.Store.LoadFeeds()
	err = errors.Join(err, loadErr)
	// Folder changes already exclude clients that the watcher still uses.
	if revoked {
		clients = appendUnique(slices.Clone(clients), prior.Clients)
	}
	floor := prior.Seq
	for _, client := range clients {
		seq, clearErr := update.ClearFeeds(client, []byte(calendarPlaceholder))
		floor = max(floor, seq)
		err = errors.Join(err, clearErr)
		if revoked {
			err = errors.Join(err, update.ClearRecaps(client))
		}
	}
	if loadErr != nil {
		return err
	}
	clean := config.FeedState{Seq: floor}
	if err != nil {
		// Keep the cleanup targets until all private files have been cleared.
		clean.KeyID, clean.Clients = prior.KeyID, clients
	}
	if prior.KeyID != "" || floor != prior.Seq || err != nil {
		err = errors.Join(err, i.Store.SaveFeeds(clean))
	}
	return err
}

func (i *Installer) publishFeeds(clients []string, out feedExport, state *config.FeedState, serverSeq int64, orderClient string, document any, now time.Time) error {
	if len(out) == 0 && document == nil && !state.Pending {
		return nil
	}
	receipts := map[string]any{}
	for id, r := range state.Receipts {
		if r.Outcome != "" && !strings.HasPrefix(id, "lockout:") {
			receipts[id] = r.Outcome
		}
	}
	live := make(map[string]any, len(out))
	for name, slice := range out {
		live[name] = slice
	}
	for _, client := range clients {
		delete(live, "orders")
		if client == orderClient {
			live["orders"] = document
		}
		if len(live) == 0 && !state.Pending {
			continue
		}
		if err := update.EnsureSyncSlots(client, []byte(calendarPlaceholder)); err != nil {
			return err
		}
		err := update.PublishSync(client, func(floor int64, nextSlot int) (update.SyncPublication, error) {
			var pub update.SyncPublication
			seq, err := calendar.NextSeq(max(state.Seq, floor), now)
			if err != nil {
				return pub, err
			}
			pub.Files, err = out.loginFiles(seq, nextSlot)
			if err != nil {
				return pub, err
			}
			pub.Envelope, err = lua.Marshal("TigerQuartermasterSync", map[string]any{
				"schema": 1, "seq": seq, "server_seq": serverSeq, "next_slot": nextSlot,
				"slices": live, "binding_id": state.BindingID, "receipts": receipts,
			})
			if err != nil {
				return pub, err
			}
			state.Seq = seq
			return pub, i.Store.SaveFeeds(*state)
		})
		if err != nil {
			return err
		}
	}
	return nil
}

// A 304 cannot repair a missing file after an addon reinstall.
func feedFilesPresent(clients []string, state config.FeedState) bool {
	for _, client := range clients {
		for _, file := range state.Files {
			if !filepath.IsLocal(file) || filepath.Base(file) != file {
				return false
			}
			info, err := os.Lstat(filepath.Join(wow.AddonDir(client), file))
			if err != nil || !info.Mode().IsRegular() || info.Size() <= int64(len(calendarPlaceholder)) {
				return false
			}
		}
	}
	return true
}
