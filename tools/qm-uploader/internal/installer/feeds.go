package installer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
}{
	"calendar":   {"", "", []string{"events", "away"}},
	"orders":     {"", "", []string{"available", "mine", "requested"}},
	"ledger":     {ledgerdata.File, ledgerdata.Assignment, []string{"awards"}},
	"strategies": {strategyDataFile, strategydata.Assignment, []string{"strategies", "nights", "my_nights"}},
	"market":     {"MarketData.lua", "TigerQuartermasterMarketData", []string{"items", "disenchant"}},
	"news":       {"NewsData.lua", "TigerQuartermasterNewsData", []string{"news"}},
	"coach":      {"CoachData.lua", "TigerQuartermasterCoachData", []string{"member_goals", "trends"}},
	"bounties":   {"BountyData.lua", "TigerQuartermasterBountyData", []string{"runs", "goals", "my_goals"}},
	"lockouts":   {"LockoutData.lua", "TigerQuartermasterLockoutData", []string{"lockouts"}},
	"guild_bank": {"GuildBankData.lua", "TigerQuartermasterGuildBankData", []string{"banks"}},
}

type feedExport struct {
	files  map[string][]byte
	slices map[string]any
}

func renderBundle(b *api.Bundle, now time.Time) (feedExport, error) {
	out := feedExport{map[string][]byte{}, map[string]any{}}
	for name, raw := range b.Slices {
		spec, known := feedFiles[name]
		if !known {
			continue
		}
		if name == "calendar" && bytes.Equal(raw, []byte("null")) {
			continue
		}
		var value map[string]any
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()
		if decoder.Decode(&value) != nil || value == nil {
			return out, fmt.Errorf("invalid %s slice", name)
		}
		delete(value, "bench_nights_30d")
		delete(value, "bench_receipts")
		for _, field := range spec.lists {
			if _, ok := value[field].([]any); !ok {
				return out, fmt.Errorf("invalid %s list in %s", field, name)
			}
		}
		switch name {
		case "ledger":
			if err := lua.CheckWowText(value); err != nil {
				return out, err
			}
			if _, _, err := ledgerdata.Render(raw, now); err != nil {
				return out, err
			}
		case "strategies":
			if _, err := strategydata.Render(raw, now); err != nil {
				return out, err
			}
			value["generated_at"] = now.Unix()
		case "market", "news", "coach", "bounties", "guild_bank", "orders", "lockouts":
			if err := lua.CheckWowText(value); err != nil {
				return out, err
			}
		}
		out.slices[name] = value
		if spec.file != "" {
			data, err := lua.Marshal(spec.global, value)
			if err != nil {
				return out, err
			}
			out.files[spec.file] = data
		}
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
	out.files[calendarDataFile], err = prepared.Marshal(seq)
	if err != nil {
		return prepared, err
	}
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
		var refusal *api.Error
		if errors.As(err, &refusal) {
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
	_, hasCalendar := out.slices["calendar"]
	var prepared calendar.Prepared
	if hasCalendar {
		prepared, err = i.prepareFeedCalendar(cal, w.clients, b.Slices["calendar"], now, out)
		if err != nil {
			return true, err
		}
	}
	var orderClient string
	var document any
	if raw, ok := b.Slices["orders"]; ok {
		delete(out.slices, "orders")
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
	for name := range out.files {
		if !slices.Contains(state.Files, name) {
			state.Files = append(state.Files, name)
		}
	}
	state.Cursor, state.ETag, state.Clients, state.Pending = b.Seq, b.ETag, w.clients, false
	return hasCalendar || state.CalendarUnavailable, errors.Join(sendErr, i.Store.SaveFeeds(state))
}

func (i *Installer) clearFeeds(clients []string) error {
	prior, err := i.Store.LoadFeeds()
	floor := prior.Seq
	for _, client := range clients {
		seq, clearErr := update.ClearFeeds(client, []byte(calendarPlaceholder))
		floor = max(floor, seq)
		err = errors.Join(err, clearErr)
	}
	clean := config.FeedState{Seq: floor}
	if prior.KeyID != "" || floor != prior.Seq || err != nil {
		err = errors.Join(err, i.Store.SaveFeeds(clean))
	}
	return err
}

func (i *Installer) publishFeeds(clients []string, out feedExport, state *config.FeedState, serverSeq int64, orderClient string, document any, now time.Time) error {
	if len(out.slices) == 0 && document == nil && !state.Pending {
		return nil
	}
	receipts := map[string]any{}
	for id, r := range state.Receipts {
		if r.Outcome != "" && !strings.HasPrefix(id, "lockout:") {
			receipts[id] = r.Outcome
		}
	}
	for _, client := range clients {
		delete(out.slices, "orders")
		if client == orderClient {
			out.slices["orders"] = document
		}
		if len(out.slices) == 0 && !state.Pending {
			continue
		}
		if err := update.EnsureSyncSlots(client, []byte(calendarPlaceholder)); err != nil {
			return err
		}
		err := update.PublishSync(client, out.files, func(floor int64) ([]byte, error) {
			seq, err := calendar.NextSeq(max(state.Seq, floor), now)
			if err != nil {
				return nil, err
			}
			state.Seq = seq
			if err := i.Store.SaveFeeds(*state); err != nil {
				return nil, err
			}
			return lua.Marshal("TigerQuartermasterSync", map[string]any{
				"schema": 1, "seq": seq, "server_seq": serverSeq, "slices": out.slices, "binding_id": state.BindingID, "receipts": receipts,
			})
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
