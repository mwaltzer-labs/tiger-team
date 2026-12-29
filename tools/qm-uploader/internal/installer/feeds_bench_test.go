package installer

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
)

func buildLargeStrategiesValue(dutyCount int) map[string]any {
	duties := make([]any, dutyCount)
	for i := range dutyCount {
		duties[i] = map[string]any{
			"boss":         fmt.Sprintf("Boss %d", i%15),
			"marked_ready": i%2 == 0,
			"macro":        fmt.Sprintf("#showtooltip\n/target Boss%d\n/cast Kick", i%15),
			"categories":   []any{"interrupt", "positioning"},
			"position":     "Left camp || safe",
		}
	}
	return map[string]any{
		"schema":     json.Number("1"),
		"revision":   strategyRevision,
		"nights":     []any{map[string]any{"key": "wednesday", "label": "Wednesday"}},
		"my_nights":  []any{"wednesday"},
		"strategies": []any{},
		"duties":     duties,
	}
}

func BenchmarkCheckFeedText(b *testing.B) {
	val := buildLargeStrategiesValue(200)
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if err := checkFeedText("strategies", val); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkRenderBundle(b *testing.B) {
	raw := bundleBody()
	var bundle api.Bundle
	if err := json.Unmarshal([]byte(raw), &bundle); err != nil {
		b.Fatal(err)
	}
	now := time.Unix(1795651210, 0)
	b.SetBytes(int64(len(raw)))
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		out, err := renderBundle(&bundle, now)
		if err != nil || len(out) == 0 {
			b.Fatal(err)
		}
	}
}

func BenchmarkIdleLoadKnownSave(b *testing.B) {
	path := filepath.Join(b.TempDir(), "A.lua")
	content := syntheticSave(10000, goodOrders, "")
	stamp := writeSave(b, path, content)
	w, _ := stableWatcher(b, path)
	first, err := w.load(path, stamp, false)
	if err != nil {
		b.Fatal(err)
	}
	w.installSeen = map[string]installRead{path: first.read}
	b.SetBytes(stamp.Size)
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		w.endPass()
		s, err := w.load(path, stamp, false)
		if err != nil || s.parsed {
			b.Fatalf("unexpected load: parsed=%t err=%v", s != nil && s.parsed, err)
		}
	}
}

func BenchmarkRenderBundleWithLargeStrategies(b *testing.B) {
	var duties strings.Builder
	duties.WriteString(`,"duties":[`)
	for i := range 100 {
		if i > 0 {
			duties.WriteByte(',')
		}
		fmt.Fprintf(&duties, `{"boss":"Boss %d","marked_ready":false,"macro":"#showtooltip\n/cast Kick"}`, i%15)
	}
	duties.WriteByte(']')
	strategies := strings.TrimSuffix(strategyBody(strategyRevision, "Fire"), "}") + duties.String() + "}"
	bundle := api.Bundle{
		Schema: 1,
		Seq:    7,
		Slices: map[string]json.RawMessage{
			"strategies": []byte(strategies),
			"ledger":     []byte(releaseLedger),
		},
	}
	now := time.Unix(1795651210, 0)
	b.SetBytes(int64(len(strategies) + len(releaseLedger)))
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		out, err := renderBundle(&bundle, now)
		if err != nil || len(out) != 2 {
			b.Fatal(err)
		}
	}
}
