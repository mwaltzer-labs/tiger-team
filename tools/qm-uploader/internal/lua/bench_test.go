package lua

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func buildBenchValue(rows int) map[string]any {
	items := make([]any, rows)
	for i := range rows {
		items[i] = map[string]any{
			"id":         json.Number(fmt.Sprintf("%d", 10000+i)),
			"name":       fmt.Sprintf("Player%03d", i%40),
			"class":      "paladin",
			"credit":     "+1/2",
			"credit_dec": json.Number("0.5"),
			"qualified":  i%2 == 0,
			"note":       `Double || pipe and "quote" text`,
			"tags":       []any{"main", "raid", "season1"},
		}
	}
	return map[string]any{
		"schema":       json.Number("1"),
		"seq":          int64(1795651210000),
		"next_slot":    2,
		"generated_at": int64(1795651210),
		"revision":     "l1-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		"rows":         items,
	}
}

func BenchmarkMarshal(b *testing.B) {
	val := buildBenchValue(400)
	sample, err := Marshal("TigerQuartermasterBench", val)
	if err != nil {
		b.Fatal(err)
	}
	b.SetBytes(int64(len(sample)))
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		out, err := Marshal("TigerQuartermasterBench", val)
		if err != nil || len(out) == 0 {
			b.Fatal(err)
		}
	}
}

func BenchmarkParse(b *testing.B) {
	src, err := Marshal("TigerQuartermasterBench", buildBenchValue(400))
	if err != nil {
		b.Fatal(err)
	}
	b.SetBytes(int64(len(src)))
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		got, err := Parse(src)
		if err != nil || len(got) != 1 {
			b.Fatal(err)
		}
	}
}

func BenchmarkRootSkipHistory(b *testing.B) {
	src := []byte(`TigerQuartermasterDB={["install_id"]="install123456789abc",["history"]={` +
		strings.Repeat(`{["item_id"]=10456,["count"]=3,["recorded_at"]=1782266000,["source"]="synthetic item record"},`, 5000) + `}}`)
	b.SetBytes(int64(len(src)))
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		root, err := Root(src, "TigerQuartermasterDB")
		if err != nil || len(root) != 2 {
			b.Fatal(err)
		}
	}
}

func BenchmarkCheckWowText(b *testing.B) {
	val := buildBenchValue(400)
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if err := CheckWowText(val); err != nil {
			b.Fatal(err)
		}
	}
}
