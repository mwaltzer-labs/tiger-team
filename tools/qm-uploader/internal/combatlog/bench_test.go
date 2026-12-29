package combatlog

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/lua"
)

func buildLargeCombatLog(pulls int, linesPerPull int) []byte {
	var b strings.Builder
	b.Grow(pulls * linesPerPull * 160)
	b.WriteString(line(0, `COMBAT_LOG_VERSION,20,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.15.0,PROJECT_ID,5`))
	sec := 1.0
	for p := 0; p < pulls; p++ {
		// Trash lines between pulls (ignored once ENCOUNTER_START seen)
		for i := 0; i < 100; i++ {
			sec += 0.05
			b.WriteString(dmg(sec, mage, boss, 116, "Frostbolt", 1200, 0))
		}
		b.WriteString(start(sec, 1107+p, "Gluth, the Devourer"))
		for i := 0; i < linesPerPull; i++ {
			sec += 0.02
			switch i % 10 {
			case 0, 1:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_DAMAGE,%s,%s,116,"Frostbolt",0x10,%s,0000000000000000,10000,10000,0,0,0,0,0,0,100,100,123.45,678.90,533,1.23,60,1850,0,16,0,0,0,nil,nil,nil`, mage, boss, mage)))
			case 2, 3:
				b.WriteString(line(sec, fmt.Sprintf(`SWING_DAMAGE,%s,%s,%s,0000000000000000,500000,500000,0,0,0,0,0,0,0,0,100.00,200.00,533,0.50,63,1400,-1,1,0,0,0,nil,nil,nil`, boss, tank, boss)))
			case 4, 5:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_HEAL,%s,%s,2061,"Flash Heal",0x2,%s,0000000000000000,8000,10000,0,0,0,0,0,0,100,100,123.45,678.90,533,1.23,60,2100,300,0,nil`, priest, tank, priest)))
			case 6:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_AURA_APPLIED,%s,%s,29484,"Web Spray",0x8,DEBUFF`, boss, mage)))
			case 7:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_DISPEL,%s,%s,527,"Dispel Magic",0x2,29484,"Web Spray",0x8,DEBUFF`, priest, mage)))
			case 8:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_CAST_SUCCESS,%s,%s,116,"Frostbolt",0x10`, mage, boss)))
			case 9:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_AURA_REMOVED,%s,%s,29484,"Web Spray",0x8,DEBUFF`, boss, mage)))
			}
		}
		b.WriteString(died(sec, mage))
		b.WriteString(end(sec+1, 1107+p, "Gluth, the Devourer", p%2))
		sec += 5
	}
	return []byte(b.String())
}

func BenchmarkParse50kLines(b *testing.B) {
	data := buildLargeCombatLog(10, 5000)
	opts := Options{Location: loc, Year: 2026}
	b.SetBytes(int64(len(data)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		pulls, err := Parse(bytes.NewReader(data), opts)
		if err != nil || len(pulls) != 10 {
			b.Fatalf("Parse failed: pulls=%d err=%v", len(pulls), err)
		}
	}
}

func BenchmarkRenderRecapData(b *testing.B) {
	data := buildLargeCombatLog(20, 500)
	pulls, err := Parse(bytes.NewReader(data), Options{Location: loc, Year: 2026})
	if err != nil {
		b.Fatal(err)
	}
	summary := NewSummary(pulls, time.Unix(1765000000, 0))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		out, err := RenderRecapData(summary)
		if err != nil || len(out) == 0 {
			b.Fatalf("RenderRecapData failed: %v", err)
		}
	}
}

func BenchmarkTailIdlePoll(b *testing.B) {
	dir := b.TempDir()
	path := filepath.Join(dir, "WoWCombatLog.txt")
	if err := os.WriteFile(path, []byte(wipeLog()), 0o644); err != nil {
		b.Fatal(err)
	}
	tail := NewTail(Options{Location: loc, Year: 2026})
	now := time.Date(2026, 12, 6, 20, 5, 0, 0, loc)
	if _, err := tail.Poll(path, now); err != nil {
		b.Fatal(err)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := tail.Poll(path, now); err != nil {
			b.Fatal(err)
		}
	}
}

func buildCausalMultiMBLog(pulls, linesPerPull int) []byte {
	var b strings.Builder
	b.Grow(pulls * linesPerPull * 170)
	b.WriteString(line(0, `COMBAT_LOG_VERSION,20,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.15.0,PROJECT_ID,5`))
	sec := 1.0
	for p := 0; p < pulls; p++ {
		b.WriteString(start(sec, 1107+p, "Patchwerk, the Abomination"))
		for i := 0; i < linesPerPull; i++ {
			sec += 0.02
			switch i % 16 {
			case 0, 1:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_DAMAGE,%s,%s,116,"Frostbolt",0x10,%s,0000000000000000,10000,10000,0,0,0,0,0,0,3200,8000,123.45,678.90,533,1.23,60,1850,0,16,0,0,0,nil,nil,nil`, mage, boss, mage)))
			case 2, 3:
				b.WriteString(line(sec, fmt.Sprintf(`SWING_DAMAGE,%s,%s,%s,0000000000000000,500000,500000,0,0,0,0,0,0,1,100,100,100.00,200.00,533,0.50,63,1400,-1,1,0,0,0,nil,nil,nil`, boss, tank, boss)))
			case 4, 5:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_HEAL,%s,%s,2061,"Flash Heal",0x2,%s,0000000000000000,8000,10000,0,0,0,0,0,0,4200,10000,123.45,678.90,533,1.23,60,2100,300,0,nil`, priest, tank, priest)))
			case 6:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_PERIODIC_DAMAGE,%s,%s,29204,"Slime Pool",0x8,%s,0000000000000000,10000,10000,0,0,0,0,0,0,3200,8000,123.45,678.90,533,1.23,60,420,0,8,0,0,0,nil,nil,nil`, boss, mage, mage)))
			case 7:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_MISSED,%s,%s,6795,"Growl",0x1,RESIST,nil`, tank, boss)))
			case 8:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_AURA_BROKEN_SPELL,%s,%s,118,"Polymorph",0x40,116,"Frostbolt",0x10`, mage, boss)))
			case 9:
				b.WriteString(line(sec, fmt.Sprintf(`SWING_MISSED,%s,%s,PARRY,nil`, tank, boss)))
			case 10:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_AURA_APPLIED,%s,%s,29484,"Web Spray",0x8,DEBUFF`, boss, mage)))
			case 11:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_DISPEL,%s,%s,527,"Dispel Magic",0x2,29484,"Web Spray",0x8,DEBUFF`, priest, mage)))
			case 12:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_INTERRUPT,%s,%s,1766,"Kick",0x1,29213,"Curse of the Plaguebringer",0x20`, tank, boss)))
			case 13:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_CAST_SUCCESS,%s,%s,29213,"Curse of the Plaguebringer",0x20`, boss, tank)))
			case 14:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_CAST_SUCCESS,%s,%s,17531,"Major Mana Potion",0x1`, priest, priest)))
			case 15:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_AURA_REMOVED,%s,%s,29484,"Web Spray",0x8,DEBUFF`, boss, mage)))
			}
		}
		b.WriteString(died(sec, mage))
		b.WriteString(end(sec+1, 1107+p, "Patchwerk, the Abomination", p%2))
		sec += 5
	}
	return []byte(b.String())
}

func TestDirectRenderMatchesJSONLuaMarshalByteForByte(t *testing.T) {
	data := buildCausalMultiMBLog(2, 50)
	pulls, err := Parse(bytes.NewReader(data), Options{Location: loc, Year: 2026})
	if err != nil || len(pulls) != 2 {
		t.Fatalf("Parse failed: pulls=%d err=%v", len(pulls), err)
	}
	pulls[0].Inferred = true
	pulls[0].TankSpikes = []TankSpike{{T: 500, Target: "Tank", Source: `Boss "1"`, Amount: 4200, Kind: "crush"}}
	pulls[0].Cooldowns = []Cooldown{{T: 900, Who: "Healer", Spell: "Innervate", Kind: "util"}}
	now := time.Unix(1795651210, 0)
	summary := NewSummary(pulls, now)
	summary.Seq = 1795651210000
	summary.NextSlot = 4

	referenceMarshal := func(assignment string, valueToWrite any) []byte {
		t.Helper()
		raw, err := json.Marshal(valueToWrite)
		if err != nil {
			t.Fatal(err)
		}
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		var value any
		if err := dec.Decode(&value); err != nil {
			t.Fatal(err)
		}
		out, err := lua.Marshal(assignment, value)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}

	gotSummary, err := RenderRecapData(summary)
	if err != nil {
		t.Fatal(err)
	}
	wantSummary := referenceMarshal(Assignment, summary)
	if !bytes.Equal(gotSummary, wantSummary) {
		t.Fatalf("RenderRecapData differs from reference lua.Marshal:\ngot:\n%s\nwant:\n%s", gotSummary, wantSummary)
	}

	gotSlot, err := RenderSlot(pulls[0], 1795651210001, 5, now)
	if err != nil {
		t.Fatal(err)
	}
	wantSlot := referenceMarshal(SlotAssignment, map[string]any{
		"schema": Schema, "seq": int64(1795651210001), "next_slot": 5, "generated_at": now.Unix(), "pull": pulls[0],
	})
	if !bytes.Equal(gotSlot, wantSlot) {
		t.Fatalf("RenderSlot differs from reference lua.Marshal:\ngot:\n%s\nwant:\n%s", gotSlot, wantSlot)
	}

	emptySummary := Summary{Schema: Schema, GeneratedAt: now.Unix(), Pulls: []Pull{}}
	gotEmpty, err := RenderRecapData(emptySummary)
	if err != nil {
		t.Fatal(err)
	}
	if wantEmpty := referenceMarshal(Assignment, emptySummary); !bytes.Equal(gotEmpty, wantEmpty) {
		t.Fatalf("empty RenderRecapData differs:\ngot:\n%s\nwant:\n%s", gotEmpty, wantEmpty)
	}
}

func TestRenderMalformedUTF8MatchesJSONParity(t *testing.T) {
	now := time.Unix(1795651210, 0)
	pull := Pull{
		Boss:       "Boss\xffName",
		Result:     ResultWipe,
		StartedAt:  1795651200,
		DurationMS: 10000,
		Deaths: []Death{{
			T:          9000,
			Name:       "Tank\xe2\x82",
			Source:     "Source\xff\xfeOne",
			Spell:      "Spell\x80Bolt",
			HealerMana: map[string]int{"Priest\xff": 42},
			Trail:      []Event{},
		}},
		Taken:     []Ability{},
		Players:   []PlayerTaken{},
		Healing:   []Healer{},
		Damage:    []Dealer{},
		Cooldowns: []Cooldown{},
	}
	summary := NewSummary([]Pull{pull}, now)

	referenceMarshal := func(assignment string, valueToWrite any) []byte {
		t.Helper()
		raw, err := json.Marshal(valueToWrite)
		if err != nil {
			t.Fatal(err)
		}
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		var value any
		if err := dec.Decode(&value); err != nil {
			t.Fatal(err)
		}
		out, err := lua.Marshal(assignment, value)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}

	gotSummary, err := RenderRecapData(summary)
	if err != nil {
		t.Fatalf("RenderRecapData failed on malformed UTF-8: %v", err)
	}
	wantSummary := referenceMarshal(Assignment, summary)
	if !bytes.Equal(gotSummary, wantSummary) {
		t.Fatalf("RenderRecapData malformed UTF-8 differs:\ngot:\n%s\nwant:\n%s", gotSummary, wantSummary)
	}
	if _, err := lua.Parse(gotSummary); err != nil {
		t.Fatalf("RenderRecapData output is not valid Lua: %v", err)
	}

	gotSlot, err := RenderSlot(pull, 1795651210001, 2, now)
	if err != nil {
		t.Fatalf("RenderSlot failed on malformed UTF-8: %v", err)
	}
	wantSlot := referenceMarshal(SlotAssignment, map[string]any{
		"schema": Schema, "seq": int64(1795651210001), "next_slot": 2, "generated_at": now.Unix(), "pull": pull,
	})
	if !bytes.Equal(gotSlot, wantSlot) {
		t.Fatalf("RenderSlot malformed UTF-8 differs:\ngot:\n%s\nwant:\n%s", gotSlot, wantSlot)
	}
	if _, err := lua.Parse(gotSlot); err != nil {
		t.Fatalf("RenderSlot output is not valid Lua: %v", err)
	}
}

func TestRenderCollidingInvalidUTF8MapKeysMatchesJSONParity(t *testing.T) {
	now := time.Unix(1795651210, 0)
	collidingMana := map[string]int{
		"A\xfe":             11,
		"A\xff":             22,
		"A\xf0\x9f\x98\x80": 33,
		"B":                 44,
	}
	pull := Pull{
		Boss:       "Patchwerk",
		Result:     ResultWipe,
		StartedAt:  1795651200,
		DurationMS: 10000,
		CausalChain: []Cause{{
			T:          8500,
			Kind:       "death",
			Source:     "Patchwerk",
			Target:     "Tank",
			Spell:      "Hateful Strike",
			HealerMana: collidingMana,
		}},
		Deaths: []Death{{
			T:          9000,
			Name:       "Tank",
			Source:     "Patchwerk",
			Spell:      "Hateful Strike",
			HealerMana: collidingMana,
			Trail:      []Event{},
		}},
		Taken:     []Ability{},
		Players:   []PlayerTaken{},
		Healing:   []Healer{},
		Damage:    []Dealer{},
		Cooldowns: []Cooldown{},
	}
	summary := NewSummary([]Pull{pull}, now)

	referenceMarshal := func(assignment string, valueToWrite any) []byte {
		t.Helper()
		raw, err := json.Marshal(valueToWrite)
		if err != nil {
			t.Fatal(err)
		}
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		var value any
		if err := dec.Decode(&value); err != nil {
			t.Fatal(err)
		}
		out, err := lua.Marshal(assignment, value)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}

	gotSummary, err := RenderRecapData(summary)
	if err != nil {
		t.Fatalf("RenderRecapData failed on colliding invalid UTF-8 keys: %v", err)
	}
	wantSummary := referenceMarshal(Assignment, summary)
	if !bytes.Equal(gotSummary, wantSummary) {
		t.Fatalf("RenderRecapData colliding invalid UTF-8 keys differs:\ngot:\n%s\nwant:\n%s", gotSummary, wantSummary)
	}

	gotSlot, err := RenderSlot(pull, 1795651210001, 2, now)
	if err != nil {
		t.Fatalf("RenderSlot failed on colliding invalid UTF-8 keys: %v", err)
	}
	wantSlot := referenceMarshal(SlotAssignment, map[string]any{
		"schema": Schema, "seq": int64(1795651210001), "next_slot": 2, "generated_at": now.Unix(), "pull": pull,
	})
	if !bytes.Equal(gotSlot, wantSlot) {
		t.Fatalf("RenderSlot colliding invalid UTF-8 keys differs:\ngot:\n%s\nwant:\n%s", gotSlot, wantSlot)
	}
}

func BenchmarkParseCausalMultiMB(b *testing.B) {
	data := buildCausalMultiMBLog(10, 3000)
	opts := Options{Location: loc, Year: 2026}
	b.SetBytes(int64(len(data)))
	b.ResetTimer()
	for b.Loop() {
		pulls, err := Parse(bytes.NewReader(data), opts)
		if err != nil || len(pulls) != 10 || len(pulls[0].CausalChain) == 0 {
			b.Fatalf("Parse failed: pulls=%d err=%v", len(pulls), err)
		}
	}
}
