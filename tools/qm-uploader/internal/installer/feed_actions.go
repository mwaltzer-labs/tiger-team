package installer

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/ascii"
	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/membercraft"
)

const bankPath = "/api/addon/guild-bank"

func validFeedID(s string) bool { return ascii.Token(s, 1, 80, false) }

type feedCommand struct {
	id, binding, path         string
	body                      []byte
	shareOwner, withdrawOwner string
	priorShareRequired        bool
}

// Read only the queues. Inventory and local reagent tables have no wire form.
func feedCommands(root map[any]lua.Span) []feedCommand {
	var commands []feedCommand
	members := membercraft.ReadGuildMembership(root["guild_sync"])
	seen := map[string]bool{}
	for _, domain := range []string{"bounties", "strategies", "ledger", "guild_bank"} {
		table := root[domain].Fields()
		version, _ := table["v"].Integer()
		binding, _ := table["binding_id"].String()
		queue := table["queue"].Fields()
		if version != 1 || binding == "" || len(queue) > calendar.MaxQueue {
			continue
		}
		for _, entry := range lua.SortedEntries(queue) {
			row := entry.Fields()
			id, _ := row["id"].String()
			if !validFeedID(id) {
				continue
			}
			if seen[id] {
				return nil
			}
			seen[id] = true
			if domain == "guild_bank" {
				name, _ := row["character"].String()
				if _, ok := members.Character(name, row["realm"]); !ok {
					continue
				}
			}
			path, body := feedBody(domain, id, row)
			if path != "" {
				commands = append(commands, feedCommand{id: id, binding: binding, path: path, body: body})
			}
		}
	}
	return commands
}

func feedBody(domain, id string, row map[any]lua.Span) (string, []byte) {
	text := func(key string) string { s, _ := row[key].String(); return s }
	label := func(s string) bool {
		return s != "" && utf8.ValidString(s) && utf8.RuneCountInString(s) <= 60 && strings.TrimSpace(s) == s && !strings.ContainsFunc(s, unicode.IsControl)
	}
	op := text("op")
	body := map[string]any{"op": op, "command_id": id}
	var path string
	switch domain {
	case "bounties":
		path = "/api/addon/bounties/action"
		switch op {
		case "add_goal":
			if !label(text("goal")) {
				return "", nil
			}
			body["goal"] = text("goal")
		case "clear_goal":
		case "claim_spot", "complete_run":
			if !validFeedID(text("run_id")) {
				return "", nil
			}
			body["run_id"] = text("run_id")
			if op == "claim_spot" {
				role := text("role")
				if role != "tank" && role != "healer" {
					return "", nil
				}
				body["role"] = role
			}
		default:
			return "", nil
		}
	case "strategies":
		path = "/api/addon/strategies/ready"
		raid, _ := row["raid_id"].Integer()
		boss := text("boss")
		if op != "mark_boss_ready" || raid < 1 || raid > calendar.MaxSeq || boss == "" || !utf8.ValidString(boss) || utf8.RuneCountInString(boss) > 200 || lua.CheckWowText(boss) != nil {
			return "", nil
		}
		body["raid_id"], body["boss"] = raid, boss
	case "ledger":
		path = "/api/addon/ledger/spec"
		character, _ := row["character_id"].Integer()
		if op != "set_my_character_spec" || character < 1 || character > calendar.MaxSeq || !validFeedID(text("version")) || !label(text("spec")) {
			return "", nil
		}
		body["character_id"], body["version"], body["spec"] = character, text("version"), text("spec")
		if !row["role"].IsNil() {
			if !label(text("role")) {
				return "", nil
			}
			body["role"] = text("role")
		}
	case "guild_bank":
		path = bankPath
		if op != "stock" || !row["designated"].IsTrue() || !label(text("character")) || !row["reagents"].IsTable() {
			return "", nil
		}
		rows := row["reagents"].Fields()
		if len(rows) > 300 {
			return "", nil
		}
		items := make([]map[string]int64, 0, len(rows))
		seen := map[int64]bool{}
		for _, value := range lua.SortedEntries(rows) {
			fields := value.Fields()
			item, _ := fields["item_id"].Integer()
			count, _ := fields["count"].Integer()
			if item < 1 || item > calendar.MaxSeq || seen[item] || count < 1 || count > 100000 {
				return "", nil
			}
			seen[item] = true
			items = append(items, map[string]int64{"item_id": item, "count": count})
		}
		if len(items) != len(rows) {
			return "", nil
		}
		body = map[string]any{"character": text("character"), "designated": true, "reagents": items}
		if !row["source"].IsNil() {
			if text("source") != "vault" {
				return "", nil
			}
			body["source"] = "vault"
		}
		if !row["scanned_at"].IsNil() {
			scannedAt, ok := row["scanned_at"].Integer()
			if !ok || scannedAt < 1 || scannedAt > calendar.MaxSeq {
				return "", nil
			}
			body["scanned_at"] = scannedAt
		}
	default:
		return "", nil
	}
	raw, _ := json.Marshal(body)
	return path, raw
}

func (i *Installer) sendFeedCommands(ctx context.Context, c *api.Client, w *watcher, orders *config.OrdersState, state *config.FeedState, now time.Time) error {
	if c == nil || c.Token == "" || c.Unauthorized() || keyID(c.Token) != state.KeyID {
		return nil
	}
	if len(w.bound) == 0 || orders == nil || orders.Binding == nil || orders.OwnerPending || orders.Suspended || orders.KeyID != state.KeyID {
		return nil
	}
	binding := orders.Binding.BindingID
	if state.BindingID != binding || state.Receipts == nil {
		state.BindingID = binding
		state.Receipts = map[string]config.FeedReceipt{}
	}
	var sendErr error
	blocked := map[string]bool{}
	for _, path := range w.files {
		bound, ok := w.bound[path]
		if !ok || !boundTo(orders, bound) {
			continue
		}
		commands := w.installSeen[path].feeds
		queued := map[string]bool{}
		for _, cmd := range commands {
			queued[cmd.id] = true
		}
		pruneReceipts(state.Receipts, func(id string, r config.FeedReceipt) (time.Time, bool) { return r.At, !queued[id] })
		for _, cmd := range commands {
			if cmd.binding != binding {
				continue
			}
			receipt, known := state.Receipts[cmd.id]
			if cmd.priorShareRequired && (receipt.SharedOwner == "" || (cmd.withdrawOwner != "" && receipt.SharedOwner != cmd.withdrawOwner)) {
				continue
			}
			digest := keyID(cmd.path + string(cmd.body) + cmd.shareOwner)
			if known && receipt.Digest != digest && cmd.path == lockoutPath {
				receipt, known = config.FeedReceipt{SharedOwner: receipt.SharedOwner}, false
			}
			if known && receipt.Digest != digest && receipt.Outcome == "" {
				receipt.Outcome, receipt.At, receipt.RetryAt = "refused", now, time.Time{}
				state.Receipts[cmd.id], state.Pending = receipt, true
				if err := i.Store.SaveFeeds(*state); err != nil {
					return errors.Join(sendErr, err)
				}
			}
			if receipt.Outcome != "" || blocked[cmd.path] {
				continue
			}
			if now.Before(receipt.RetryAt) {
				if cmd.path != lockoutPath {
					blocked[cmd.path] = true
				}
				continue
			}
			sender := c
			if cmd.path == bankPath {
				if !w.allowBank {
					continue
				}
				cfg, err := i.Store.LoadConfig()
				if err != nil || cfg.Token == "" || cfg.Token == c.Token || !sameClient(cfg.WoWPath, w.wowPath) {
					continue
				}
				sender, err = i.NewClient(cfg.Token)
				if err != nil {
					return errors.Join(sendErr, err)
				}
				defer sender.HTTP.CloseIdleConnections()
				if sender.Token != cfg.Token {
					return errors.Join(sendErr, errors.New("invalid officer client"))
				}
			}
			if !w.savesUnchanged(map[string]config.FileSignature{path: w.previous[path]}) {
				return errors.Join(sendErr, errSaveChanged)
			}
			receipt.Digest, receipt.At = digest, now
			if !known {
				state.Receipts[cmd.id] = receipt
				if err := i.Store.SaveFeeds(*state); err != nil {
					return errors.Join(sendErr, err)
				}
			}
			result, err := sender.FeedAction(ctx, cmd.path, cmd.body)
			if err != nil {
				delay := time.Minute
				if refusal, ok := errors.AsType[*api.Error](err); ok {
					if refusal.Status == 401 && sender == c {
						return errors.Join(sendErr, errCalendarRevoked)
					}
					if cmd.path == lockoutPath {
						switch refusal.Status {
						case 403:
							delay = 15 * time.Minute
						case 429, 503:
							blocked[cmd.path] = true
						}
					}
					delay = max(delay, refusal.RetryAfter)
				}
				receipt.RetryAt = now.Add(delay)
			} else {
				receipt.Outcome, receipt.RetryAt = result, time.Time{}
				if cmd.path == lockoutPath {
					if result == "applied" {
						receipt.SharedOwner = cmd.shareOwner
					}
					w.nextFeed = time.Time{}
				} else {
					state.Pending = true
				}
			}
			state.Receipts[cmd.id] = receipt
			if saveErr := i.Store.SaveFeeds(*state); saveErr != nil {
				return errors.Join(sendErr, err, saveErr)
			}
			if err != nil {
				sendErr = errors.Join(sendErr, err)
				if cmd.path != lockoutPath {
					blocked[cmd.path] = true
				}
			}
		}
	}
	return sendErr
}
