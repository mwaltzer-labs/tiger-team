package syncer

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/lua"
)

var benchID = regexp.MustCompile("^[A-Za-z0-9_-]{1,80}$")

type benchSpan struct {
	ID        string `json:"command_id"`
	Raid      int64  `json:"raid_id,omitempty"`
	Character string `json:"character_name"`
	From      int64  `json:"from_minute"`
	To        int64  `json:"to_minute"`
}

func benchQueue(db *lua.Table) []benchSpan {
	value, _ := db.Get("bench")
	box, ok := value.(*lua.Table)
	if !ok {
		return nil
	}
	version, _ := box.Get("v")
	value, _ = box.Get("queue")
	queue, ok := value.(*lua.Table)
	if version != lua.Number("1") || !ok || len(queue.Entries) > calendar.MaxQueue {
		return nil
	}
	var spans []benchSpan
	seen := map[string]bool{}
	for _, value := range queue.List() {
		row, ok := value.(*lua.Table)
		if !ok {
			continue
		}
		text := func(k string) string {
			v, _ := row.Get(k)
			s, _ := v.(string)
			return s
		}
		id, name := text("command_id"), text("character_name")
		start, _ := row.Get("from_minute")
		end, _ := row.Get("to_minute")
		from, startOK := toInt(start)
		to, endOK := toInt(end)
		if !benchID.MatchString(id) || !lua.RaidName(name) || !startOK || !endOK || from < 0 || from >= to || to > 600 {
			continue
		}
		if seen[id] {
			return nil
		}
		seen[id] = true
		span := benchSpan{ID: id, Character: name, From: from, To: to}
		if raw, present := row.Get("raid_id"); present {
			raid, ok := toInt(raw)
			if !ok || raid < 1 || raid > calendar.MaxSeq {
				continue
			}
			span.Raid = raid
		}
		spans = append(spans, span)
	}
	return spans
}

func (s *Syncer) benchClient() (*api.Client, error) {
	c, ok := s.API.(*api.Client)
	cfg, err := s.Store.LoadConfig()
	if err != nil {
		return nil, err
	}
	member, err := s.Store.LoadInstaller()
	if err != nil && !errors.Is(err, config.ErrNoKey) {
		return nil, err
	}
	if !ok || c == nil || c.Token != cfg.Token || c.Token == member.UpdateKey || c.Unauthorized() {
		return nil, errors.New("bench commands need an active officer link")
	}
	return c, nil
}

func (s *Syncer) sendBench(ctx context.Context, c *api.Client, ob *Outbox) (bool, error) {
	if len(ob.bench) == 0 {
		return false, nil
	}
	changed := false
	receipts := s.Store.LoadState().BenchReceipts[ob.InstallID]
	if receipts == nil {
		receipts = map[string]config.FeedReceipt{}
	}
	if len(receipts) > 256 {
		queued := map[string]bool{}
		for _, span := range ob.bench {
			queued[span.ID] = true
		}
		maps.DeleteFunc(receipts, func(id string, _ config.FeedReceipt) bool { return !queued[id] })
	}
	for _, span := range ob.bench {
		body, err := json.Marshal(span)
		if err != nil {
			return changed, err
		}
		digest := fmt.Sprintf("%x", sha256.Sum256(body))
		receipt, known := receipts[span.ID]
		if known && (receipt.Digest != digest || receipt.Outcome != "") {
			continue
		}
		save := func() error {
			receipts[span.ID] = receipt
			return s.Store.UpdateState(func(st *config.State) {
				if st.BenchReceipts == nil {
					st.BenchReceipts = map[string]map[string]config.FeedReceipt{}
				}
				st.BenchReceipts[ob.InstallID] = receipts
			})
		}
		if !known {
			receipt = config.FeedReceipt{At: time.Now(), Digest: digest}
			if err := save(); err != nil {
				return changed, err
			}
		}
		outcome, err := c.FeedAction(ctx, "/api/addon/bench", body)
		if err != nil {
			return changed, err
		}
		receipt.Outcome = outcome
		if err := save(); err != nil {
			return changed, err
		}
		changed = true
		s.clearStateETags()
	}
	return changed, nil
}
