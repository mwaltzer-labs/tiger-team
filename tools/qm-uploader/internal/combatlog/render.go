package combatlog

import (
	"bytes"
	"cmp"
	"encoding/json"
	"slices"
	"time"

	"tigerteam.gg/qm-uploader/internal/lua"
)

// NewSummary makes the summary of the pulls. It keeps the newest MaxPulls pulls and puts the newest first.
// The input can be in any order.
func NewSummary(pulls []Pull, now time.Time) Summary {
	pulls = slices.Clone(pulls)
	slices.SortStableFunc(pulls, func(a, b Pull) int { return cmp.Compare(a.StartedAt, b.StartedAt) })
	pulls = capPulls(pulls)
	out := make([]Pull, len(pulls))

	for i, pull := range pulls {
		out[len(pulls)-1-i] = pull
	}

	return Summary{Schema: Schema, GeneratedAt: now.Unix(), Pulls: out}
}

// RenderRecapData returns the text of RecapData.lua. The file is the same for the same summary.
// It drops the oldest pulls until the file fits in MaxFile, and it keeps as many of the newest as fit.
func RenderRecapData(s Summary) ([]byte, error) {
	s.Schema = Schema

	if s.Pulls == nil {
		s.Pulls = []Pull{}
	}

	all := s.Pulls
	text, err := render(s)

	if err != nil || len(text) <= MaxFile || len(all) == 0 {
		return text, err
	}

	// A file with fewer pulls is never bigger, so a search finds the most pulls that fit.
	var best []byte

	lo, hi := 0, len(all)

	for hi-lo > 1 {
		mid := (lo + hi) / 2
		s.Pulls = all[:mid]

		text, err := render(s)

		if err != nil {
			return nil, err
		}

		if len(text) <= MaxFile {
			lo, best = mid, text
		} else {
			hi = mid
		}
	}

	if best == nil {
		s.Pulls = all[:lo]

		return render(s)
	}

	return best, nil
}

// render goes through JSON, so the Lua writer of the other data files writes every string and number.
func render(s Summary) ([]byte, error) {
	return renderLua(Assignment, s)
}

const SlotAssignment = "TigerQuartermasterRecapSlot"

func RenderSlot(pull Pull, seq int64, nextSlot int, now time.Time) ([]byte, error) {
	return renderLua(SlotAssignment, map[string]any{"schema": Schema, "seq": seq, "next_slot": nextSlot, "generated_at": now.Unix(), "pull": pull})
}

func renderLua(assignment string, valueToWrite any) ([]byte, error) {
	raw, err := json.Marshal(valueToWrite)

	if err != nil {
		return nil, err
	}

	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()

	var value any

	if err := dec.Decode(&value); err != nil {
		return nil, err
	}

	return lua.Marshal(assignment, value)
}
