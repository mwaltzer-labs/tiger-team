package syncer

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func buildBenchSavedVariables(historyRows, outboxEvents int) []byte {
	var b strings.Builder
	b.Grow(historyRows*240 + outboxEvents*220 + 2048)
	b.WriteString("TigerQuartermasterDB = {\n")
	b.WriteString("\t[\"schema\"] = 2,\n")
	b.WriteString("\t[\"install_id\"] = \"q8f3k2abcdefghij\",\n")
	b.WriteString("\t[\"addon_version\"] = \"0.14.9\",\n")
	fmt.Fprintf(&b, "\t[\"next_seq\"] = %d,\n", outboxEvents+1)
	b.WriteString("\t[\"acked_seq\"] = 10,\n")
	b.WriteString("\t[\"history\"] = {\n")
	for i := 1; i <= historyRows; i++ {
		fmt.Fprintf(&b, "\t\t{\n\t\t\t[\"id\"] = %d,\n\t\t\t[\"winner\"] = \"Alder\",\n\t\t\t[\"item\"] = \"Thunderfury, Blessed Blade of the Windseeker\",\n\t\t\t[\"boss\"] = \"Garr\",\n\t\t\t[\"at\"] = %d,\n\t\t}, -- [%d]\n", i, 1795650000+i, i)
	}
	b.WriteString("\t},\n")
	b.WriteString("\t[\"outbox\"] = {\n")
	for i := 1; i <= outboxEvents; i++ {
		fmt.Fprintf(&b, "\t\t{\n\t\t\t[\"seq\"] = %d,\n\t\t\t[\"kind\"] = \"award\",\n\t\t\t[\"at\"] = %d,\n\t\t\t[\"winner\"] = \"Alder\",\n\t\t\t[\"item_id\"] = 19019,\n\t\t\t[\"item_name\"] = \"Bindings of the Windseeker\",\n\t\t}, -- [%d]\n", i, 1795651200+i, i)
	}
	b.WriteString("\t},\n")
	b.WriteString("}\n")
	return []byte(b.String())
}

func buildBenchOfficerState(rosterSize, awardCount int) json.RawMessage {
	roster := make([]map[string]any, rosterSize)
	for i := range roster {
		roster[i] = map[string]any{
			"id":        fmt.Sprintf("%018d", 1000000+i),
			"name":      fmt.Sprintf("Raider%03d", i),
			"class":     "WARRIOR",
			"role":      "dps",
			"qualified": i%2 == 0,
			"credit":    "+1/3",
			"turn":      i + 1,
		}
	}
	awards := make([]map[string]any, awardCount)
	for i := range awards {
		awards[i] = map[string]any{
			"id":        i + 1,
			"at":        1795650000 + i*60,
			"item_id":   19019 + (i % 50),
			"item_name": fmt.Sprintf("Raid Drop #%d", i+1),
			"winner":    fmt.Sprintf("Raider%03d", i%rosterSize),
			"kind":      "need",
		}
	}
	raw, _ := json.Marshal(map[string]any{
		"schema":       2,
		"generated_at": 1795651200,
		"acked":        map[string]int64{"q8f3k2abcdefghij": 42, "r9g4l3bcdefghijk": 17},
		"roster":       roster,
		"awards":       awards,
	})
	return raw
}

func BenchmarkParseOutboxWithHistory(b *testing.B) {
	raw := buildBenchSavedVariables(5000, 40)
	b.SetBytes(int64(len(raw)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		ob, err := ParseOutbox(raw)
		if err != nil || len(ob.Events) != 40 {
			b.Fatalf("ParseOutbox failed: ob=%+v err=%v", ob, err)
		}
	}
}

func BenchmarkRenderData(b *testing.B) {
	state := buildBenchOfficerState(80, 150)
	acked := map[string]int64{"q8f3k2abcdefghij": 42, "s0h5m4cdefghijkl": 9}
	b.SetBytes(int64(len(state)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		out, err := RenderData(state, acked)
		if err != nil || len(out) == 0 {
			b.Fatalf("RenderData failed: %v", err)
		}
	}
}

func BenchmarkWriteDataUnchanged(b *testing.B) {
	dir := b.TempDir()
	addonDir := filepath.Join(dir, "Interface", "AddOns", "TigerQuartermaster")
	if err := os.MkdirAll(addonDir, 0o755); err != nil {
		b.Fatal(err)
	}
	data, err := RenderData(buildBenchOfficerState(80, 150), map[string]int64{"q8f3k2abcdefghij": 42})
	if err != nil {
		b.Fatal(err)
	}
	if _, err := WriteData(addonDir, data); err != nil {
		b.Fatal(err)
	}
	b.SetBytes(int64(len(data)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		wrote, err := WriteData(addonDir, data)
		if err != nil || wrote {
			b.Fatalf("WriteData unchanged failed: wrote=%v err=%v", wrote, err)
		}
	}
}
