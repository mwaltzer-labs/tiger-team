package combatlog

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/lua"
)

const (
	boss   = `Creature-0-4395-533-1-15956-0000A1,"Gluth, the Devourer",0x10a48,0x0`
	tank   = `Player-4395-0001,"Tank-Realm",0x514,0x0`
	mage   = `Player-4395-0002,"Mage-Realm",0x514,0x0`
	rogue  = `Player-4395-0003,"Rogue-Realm",0x514,0x0`
	priest = `Player-4395-0004,"Priest-Realm",0x514,0x0`
	druid  = `Player-4395-0005,"Druid-Realm",0x514,0x0`
	hunter = `Player-4395-0006,"Hunter-Realm",0x514,0x0`
	nobody = `0000000000000000,nil,0x80000000,0x80000000`
)

var loc = time.UTC

// at makes a log time on 6 December, from seconds after 20:00:00.
func at(sec float64) string {
	ms := int(sec * 1000)

	return fmt.Sprintf("12/6 %02d:%02d:%02d.%03d", 20+ms/3600000, ms/60000%60, ms/1000%60, ms%1000)
}

func line(sec float64, text string) string { return at(sec) + "  " + text + "\n" }

func dmg(sec float64, src, dst string, id int, spell string, amount, over int) string {
	return line(sec, fmt.Sprintf(`SPELL_DAMAGE,%s,%s,%d,"%s",0x1,%d,%d,1,0,0,0,nil,nil,nil`, src, dst, id, spell, amount, over))
}

func swing(sec float64, src, dst string, amount, over int) string {
	return line(sec, fmt.Sprintf(`SWING_DAMAGE,%s,%s,%d,%d,1,0,0,0,nil,nil,nil`, src, dst, amount, over))
}

func heal(sec float64, src, dst string, spell string, amount, over int) string {
	return line(sec, fmt.Sprintf(`SPELL_HEAL,%s,%s,2061,"%s",0x2,%d,%d,0,nil`, src, dst, spell, amount, over))
}

func died(sec float64, dst string) string {
	return line(sec, fmt.Sprintf(`UNIT_DIED,%s,%s`, nobody, dst))
}

func cast(sec float64, src, dst, spell string) string {
	return line(sec, fmt.Sprintf(`SPELL_CAST_SUCCESS,%s,%s,1,"%s",0x1`, src, dst, spell))
}

func start(sec float64, id int, name string) string {
	return line(sec, fmt.Sprintf(`ENCOUNTER_START,%d,"%s",9,10,533`, id, name))
}

func end(sec float64, id int, name string, ok int) string {
	return line(sec, fmt.Sprintf(`ENCOUNTER_END,%d,"%s",9,10,%d,40000`, id, name, ok))
}

// wipeLog is a pull of 40 seconds that ends in a wipe.
func wipeLog() string {
	var b strings.Builder

	b.WriteString(line(0, `COMBAT_LOG_VERSION,20,ADVANCED_LOG_ENABLED,0,BUILD_VERSION,1.15.0,PROJECT_ID,5`))
	b.WriteString(start(0, 1107, "Gluth, the Devourer"))
	b.WriteString(swing(1, boss, tank, 100, -1))
	b.WriteString(dmg(2, boss, tank, 28374, "Decimate", 5000, -1))
	b.WriteString(heal(3, priest, tank, "Greater Heal", 3000, 500))
	b.WriteString(dmg(5, rogue, boss, 1752, "Sinister Strike", 1000, 0))
	b.WriteString(dmg(6, rogue, boss, 1752, "Sinister Strike", 2000, 500))
	b.WriteString(dmg(7, mage, boss, 116, "Frostbolt", 3000, 0))
	b.WriteString(dmg(10, boss, mage, 29484, "Web Spray", 1500, -1))
	b.WriteString(dmg(11, boss, mage, 29484, "Web Spray", 2000, -1))
	b.WriteString(heal(11.5, priest, mage, "Flash Heal", 1000, 0))
	b.WriteString(dmg(12, boss, mage, 28785, "Locust Swarm", 4000, 800))
	b.WriteString(died(12, mage))
	b.WriteString(line(15, fmt.Sprintf(`SPELL_INTERRUPT,%s,%s,1766,"Kick",0x1,11660,"Shadow Bolt",0x20`, rogue, boss)))
	b.WriteString(line(16, fmt.Sprintf(`SPELL_DISPEL,%s,%s,527,"Dispel Magic",0x2,700,"Curse of Tongues",0x20,BUFF`, priest, tank)))
	b.WriteString(line(17, fmt.Sprintf(`SPELL_STOLEN,%s,%s,30449,"Spellsteal",0x40,48,"Power Word: Shield",0x2,BUFF`, mage, boss)))
	b.WriteString(line(20, fmt.Sprintf(`ENVIRONMENTAL_DAMAGE,%s,%s,Lava,700,0,4,0,0,0,nil,nil,nil`, nobody, tank)))
	b.WriteString(cast(30, druid, mage, "Rebirth"))
	b.WriteString(cast(31, hunter, hunter, "Frostbolt"))
	b.WriteString(cast(32, druid, druid, "Innervate"))
	b.WriteString(cast(33, druid, tank, "Soulstone Resurrection"))
	b.WriteString(cast(35, hunter, hunter, "Feign Death"))
	b.WriteString(died(35.2, hunter))
	b.WriteString(end(40, 1107, "Gluth, the Devourer", 0))

	return b.String()
}

func killLog() string {
	var b strings.Builder

	b.WriteString(start(120, 1118, "Patchwerk"))
	b.WriteString(dmg(121, rogue, boss, 1752, "Sinister Strike", 500, 0))
	b.WriteString(end(180, 1118, "Patchwerk", 1))

	return b.String()
}

func parse(t *testing.T, text string) []Pull {
	t.Helper()
	pulls, err := Parse(strings.NewReader(text), Options{Location: loc, Year: 2026})

	if err != nil {
		t.Fatal(err)
	}

	return pulls
}

func TestWipeAndKill(t *testing.T) {
	pulls := parse(t, wipeLog()+killLog())

	if len(pulls) != 2 {
		t.Fatalf("pulls = %d", len(pulls))
	}

	wipe, kill := pulls[0], pulls[1]

	if wipe.Boss != "Gluth, the Devourer" || wipe.EncounterID != 1107 || wipe.Difficulty != 9 || wipe.GroupSize != 10 {
		t.Fatalf("wipe header %+v", wipe)
	}

	if wipe.Result != ResultWipe || wipe.DurationMS != 40000 || wipe.Inferred {
		t.Fatalf("wipe result %q duration %d inferred %v", wipe.Result, wipe.DurationMS, wipe.Inferred)
	}

	if kill.Boss != "Patchwerk" || kill.Result != ResultKill || kill.DurationMS != 60000 {
		t.Fatalf("kill %+v", kill)
	}

	if want := time.Date(2026, 12, 6, 20, 0, 0, 0, loc).Unix(); wipe.StartedAt != want {
		t.Fatalf("started %d, want %d", wipe.StartedAt, want)
	}
}

func TestDeathsHaveTheKillingBlowAndTheTrail(t *testing.T) {
	wipe := parse(t, wipeLog())[0]

	if len(wipe.Deaths) != 1 {
		t.Fatalf("a Feign Death must not count: %+v", wipe.Deaths)
	}

	d := wipe.Deaths[0]

	if d.Name != "Mage" || d.T != 12000 || d.Spell != "Locust Swarm" || d.Source != "Gluth, the Devourer" || d.Amount != 4000 || d.Overkill != 800 {
		t.Fatalf("death %+v", d)
	}

	if d.Last5s != 1500+2000+3200 {
		t.Fatalf("last 5s = %d", d.Last5s)
	}

	var trail []string

	for _, e := range d.Trail {
		trail = append(trail, fmt.Sprintf("%d %s %s", e.T, e.Kind, e.Spell))
	}

	want := []string{"11000 damage Web Spray", "11500 heal Flash Heal", "12000 damage Locust Swarm"}

	if !reflect.DeepEqual(trail, want) {
		t.Fatalf("trail %v, want %v", trail, want)
	}
}

func TestPersonalTotalsIncludeAllFortyRaiders(t *testing.T) {
	a := newAcc(0)
	for i := 1; i <= 40; i++ {
		name := fmt.Sprintf("Raider%d", i)
		p := a.player(name, name)
		p.dealt = int64(i)
		p.healed = int64(2 * i)
	}

	pull := a.finish(10000, "kill")
	if len(pull.Damage) != 40 || len(pull.Healing) != 40 ||
		pull.Damage[39].Name != "Raider1" || pull.Healing[39].Total != 2 {
		t.Fatal("the recap omitted the last raider's damage or healing")
	}
}

func TestDamageTakenByAbilityAndPlayer(t *testing.T) {
	wipe := parse(t, wipeLog())[0]

	var names []string

	for _, a := range wipe.Taken {
		names = append(names, fmt.Sprintf("%s=%d/%d/%d", a.Spell, a.Total, a.Hits, a.Targets))
	}

	want := []string{
		"Decimate=5000/1/1", "Web Spray=3500/2/1", "Locust Swarm=3200/1/1",
		"Environment: Lava=700/1/1", "Melee=100/1/1",
	}

	if !reflect.DeepEqual(names, want) {
		t.Fatalf("taken %v, want %v", names, want)
	}

	if wipe.Taken[0].Source != "Gluth, the Devourer" || wipe.Taken[0].Max != 5000 {
		t.Fatalf("taken[0] %+v", wipe.Taken[0])
	}

	if len(wipe.Players) != 2 || wipe.Players[0].Name != "Mage" || wipe.Players[0].Taken != 6700 || wipe.Players[1].Taken != 5800 {
		t.Fatalf("players %+v", wipe.Players)
	}

	var hits []int64

	for _, h := range wipe.Players[0].Hits {
		hits = append(hits, h.Amount)
	}

	if !reflect.DeepEqual(hits, []int64{4000, 2000, 1500}) {
		t.Fatalf("heavy hits of the mage %v", hits)
	}
}

func TestInterruptsDispelsCooldownsAndSummaries(t *testing.T) {
	wipe := parse(t, wipeLog())[0]

	if wipe.Interrupts.Count != 1 || wipe.Interrupts.By[0] != (Count{Name: "Rogue", N: 1}) {
		t.Fatalf("interrupts %+v", wipe.Interrupts)
	}

	if got := wipe.Interrupts.Events[0]; got != (Action{T: 15000, Who: "Rogue", Spell: "Kick", Target: "Gluth, the Devourer", Extra: "Shadow Bolt"}) {
		t.Fatalf("interrupt event %+v", got)
	}

	if wipe.Dispels.Count != 2 || len(wipe.Dispels.By) != 2 || wipe.Dispels.Events[1].Extra != "Power Word: Shield" {
		t.Fatalf("dispels %+v", wipe.Dispels)
	}

	if wipe.Dispels.Events[0].Who != "Priest" || wipe.Dispels.Events[0].Target != "Tank" || wipe.Dispels.Events[0].Extra != "Curse of Tongues" {
		t.Fatalf("dispel event %+v", wipe.Dispels.Events[0])
	}

	var cds []string

	for _, c := range wipe.Cooldowns {
		cds = append(cds, fmt.Sprintf("%d %s %s %s", c.T, c.Who, c.Spell, c.Kind))
	}

	wantCds := []string{"30000 Druid Rebirth bres", "32000 Druid Innervate util", "33000 Druid Soulstone Resurrection bres"}

	if !reflect.DeepEqual(cds, wantCds) {
		t.Fatalf("cooldowns %v, want %v", cds, wantCds)
	}

	// 3000+1000 healed with 500 over: the total leaves out the overheal.
	if len(wipe.Healing) != 1 || wipe.Healing[0] != (Healer{Name: "Priest", Total: 3500, HPS: 87, OverPct: 12}) {
		t.Fatalf("healing %+v", wipe.Healing)
	}

	if wipe.RaidHealing != 3500 {
		t.Fatalf("raid healing %d", wipe.RaidHealing)
	}

	// Sinister Strike 1000 + 1500, and Frostbolt 3000. Overkill does not count.
	if len(wipe.Damage) != 2 || wipe.Damage[0] != (Dealer{Name: "Mage", Total: 3000, DPS: 75}) || wipe.Damage[1] != (Dealer{Name: "Rogue", Total: 2500, DPS: 62}) {
		t.Fatalf("damage %+v", wipe.Damage)
	}

	if wipe.RaidDamage != 5500 {
		t.Fatalf("raid damage %d", wipe.RaidDamage)
	}
}

func TestAdvancedLoggingAndNewerDamageFields(t *testing.T) {
	adv := "Creature-0-4395-533-1-15956-0000A1,Player-4395-0002,52000,60000,500,0,0,0,0,100,100,0,100.5,200.5,1234,3.14,63"
	src := strings.ReplaceAll(boss, "Gluth, the Devourer", "Boss")

	text := start(0, 9, "Boss") +
		// Classic with advanced logging: 17 extra fields before the damage fields.
		line(1, fmt.Sprintf(`SPELL_DAMAGE,%s,%s,1,"Fire",0x4,%s,900,100,4,0,0,0,nil,nil,nil`, src, mage, adv)) +
		// Newer client: baseAmount after the amount, and isOffHand at the end.
		line(2, fmt.Sprintf(`SPELL_DAMAGE,%s,%s,2,"Shadow",0x20,%s,700,650,50,32,0,0,0,nil,nil,nil,false`, src, mage, adv)) +
		line(3, fmt.Sprintf(`SWING_DAMAGE,%s,%s,%s,300,300,0,1,0,0,0,nil,nil,nil,false`, src, mage, adv)) +
		line(4, fmt.Sprintf(`SPELL_HEAL,%s,%s,1,"Renew",0x2,%s,400,400,100,0,nil`, priest, mage, adv)) +
		end(5, 9, "Boss", 0)

	pull := parse(t, text)[0]
	got := map[string]Ability{}

	for _, a := range pull.Taken {
		got[a.Spell] = a
	}

	if got["Fire"].Total != 800 || got["Shadow"].Total != 650 || got["Melee"].Total != 300 {
		t.Fatalf("taken %+v", pull.Taken)
	}

	if len(pull.Healing) != 1 || pull.Healing[0].Total != 300 || pull.Healing[0].OverPct != 25 {
		t.Fatalf("healing %+v", pull.Healing)
	}
}

func TestPullWithoutEncounterStartCleansUp(t *testing.T) {
	var b strings.Builder

	trash := `Creature-0-4395-533-1-1-0000B1,"Trash",0x10a48,0x0`
	big := `Creature-0-4395-533-1-2-0000B2,"Big Boss",0x10a48,0x0`

	// A short pull with no death: ignored.
	b.WriteString(swing(1, trash, tank, 100, -1))
	b.WriteString(swing(2, tank, trash, 50, 0))
	b.WriteString(dmg(60, mage, big, 116, "Frostbolt", 1, 0))
	b.WriteString(swing(60, tank, trash, 1000, 0))
	for n := 2; n < maxPlayers; n++ {
		b.WriteString(swing(60, tank, strings.Replace(trash, "Trash", fmt.Sprintf("Trash %d", n), 1), 1, 0))
	}
	// A long pull with a death: kept, named after the enemy that took the most damage.
	for sec := 60.0; sec < 110; sec += 5 {
		b.WriteString(swing(sec, big, tank, 300, -1))
		b.WriteString(dmg(sec, mage, big, 116, "Frostbolt", 2000, 0))
		b.WriteString(dmg(sec, rogue, trash, 1752, "Sinister Strike", 100, 0))
	}

	b.WriteString(dmg(108, big, mage, 5, "Crush", 6000, 1000))
	b.WriteString(died(108, mage))
	// Another pull later, with no end in the log.
	b.WriteString(swing(300, big, tank, 100, -1))

	pulls := parse(t, b.String())

	if len(pulls) != 1 {
		t.Fatalf("pulls %+v", pulls)
	}

	p := pulls[0]

	if !p.Inferred || p.Result != ResultUnknown || p.Boss != "Big Boss" || len(p.Deaths) != 1 || p.Deaths[0].Spell != "Crush" {
		t.Fatalf("pull %+v", p)
	}

	// A log with encounter lines does not use the fallback for its trash.
	if got := parse(t, b.String()+wipeLog()); len(got) != 1 || got[0].Inferred {
		t.Fatalf("pulls %+v", got)
	}
}

func TestBadLinesAreSkipped(t *testing.T) {
	long := strings.Repeat("x", 3*lineBuffer)

	text := "this is not a log line\n" +
		"\n" +
		"99/99 25:61:61.000  SPELL_DAMAGE,a,b\n" +
		start(0, 1, `Name, with "comma", and (brackets, [x])`) +
		dmg(1, boss, tank, 1, "Good", 100, -1) +
		line(2, `SPELL_DAMAGE,`+boss+`,`+tank) + // too short
		line(3, `SPELL_DAMAGE,`+boss+`,`+tank+`,1,"Odd",0x1,abc,def,1,0,0,0`) + // not numbers
		line(3.5, `UNIT_DIED,`+nobody) + // too short
		line(4, `SPELL_DAMAGE,`+boss+`,`+tank+`,1,"Cut`) + // cut in a quote
		"12/6 20:00:04.000  SPELL_DAMAGE," + long + "\n" + // a line that is far too long
		dmg(5, boss, tank, 2, "Also Good", 50, -1) +
		"12/6 20:00:06.000  ENCOUNTER_END,1,\"Name\"" + "\n" + // too short
		end(7, 1, "Name", 1) +
		"12/6 20:00:08.000  SPELL_DAMAGE,incomplete" // no end of line, and the file ends

	p := NewParser(Options{Location: loc, Year: 2026})

	if _, err := p.Feed(bufioReader(text), true); err != nil {
		t.Fatal(err)
	}

	p.Close()

	pulls := p.Take()

	if len(pulls) != 1 || pulls[0].Boss != `Name, with "comma", and (brackets, [x])` || pulls[0].Result != ResultKill {
		t.Fatalf("pulls %+v", pulls)
	}

	total := int64(0)

	for _, a := range pulls[0].Taken {
		total += a.Total
	}

	if total != 150 || p.Bad < 5 {
		t.Fatalf("taken %d, bad %d", total, p.Bad)
	}
}

func TestPullsAreCapped(t *testing.T) {
	var b strings.Builder

	for i := 0; i < MaxPulls+15; i++ {
		base := float64(i * 100)
		b.WriteString(start(base, 100+i, fmt.Sprintf("Boss %d", i)))
		b.WriteString(dmg(base+1, boss, tank, 1, "Hit", 10, -1))
		b.WriteString(end(base+50, 100+i, fmt.Sprintf("Boss %d", i), i%2))
	}

	pulls := parse(t, b.String())

	if len(pulls) != MaxPulls || pulls[0].Boss != "Boss 15" || pulls[MaxPulls-1].Boss != fmt.Sprintf("Boss %d", MaxPulls+14) {
		t.Fatalf("%d pulls from %q to %q", len(pulls), pulls[0].Boss, pulls[len(pulls)-1].Boss)
	}

	summary := NewSummary(pulls, time.Unix(1_700_000_000, 0))

	if summary.Pulls[0].Boss != fmt.Sprintf("Boss %d", MaxPulls+14) || summary.Schema != Schema || summary.GeneratedAt != 1_700_000_000 {
		t.Fatalf("summary %+v", summary)
	}
}

func TestEveryListStaysBounded(t *testing.T) {
	var b strings.Builder

	b.WriteString(start(0, 7, "Crowd"))

	for i := 0; i < 400; i++ {
		who := fmt.Sprintf(`Player-1-%04d,"Player%d-R",0x514,0x0`, i, i)
		b.WriteString(dmg(1+float64(i%50), boss, who, i, fmt.Sprintf("Spell %d", i), 100+i, -1))
		b.WriteString(line(2, fmt.Sprintf(`SPELL_INTERRUPT,%s,%s,1,"Kick",0x1,2,"Cast %d",0x1`, who, boss, i)))
		b.WriteString(cast(3, who, who, "Innervate"))
		b.WriteString(died(60, who))
	}

	b.WriteString(end(61, 7, "Crowd", 0))

	pull := parse(t, b.String())[0]

	if len(pull.Deaths) > maxDeaths || len(pull.Taken) > topAbilities || len(pull.Players) > topPlayers ||
		len(pull.Cooldowns) > maxCooldowns || len(pull.Interrupts.Events) > maxActions || len(pull.Interrupts.By) > topRanks ||
		pull.Interrupts.Count == 0 {
		t.Fatalf("not bounded: %d %d %d %d %d %d", len(pull.Deaths), len(pull.Taken), len(pull.Players), len(pull.Cooldowns), len(pull.Interrupts.Events), len(pull.Interrupts.By))
	}
}

func TestNewYearAndNewerTimestamps(t *testing.T) {
	text := `12/31 23:59:50.000  ENCOUNTER_START,1,"A",9,10,1` + "\n" +
		`1/1 00:00:10.500  ENCOUNTER_END,1,"A",9,10,1,20500` + "\n" +
		`1/1/2027 00:01:00.000-5  ENCOUNTER_START,2,"B",9,10,1` + "\n" +
		`1/1/2027 00:01:30.250-5  ENCOUNTER_END,2,"B",9,10,0` + "\n"

	pulls := parse(t, text)

	if len(pulls) != 2 || pulls[0].DurationMS != 20500 || pulls[1].DurationMS != 30250 {
		t.Fatalf("pulls %+v", pulls)
	}

	if pulls[0].StartedAt != time.Date(2026, 12, 31, 23, 59, 50, 0, loc).Unix() {
		t.Fatalf("start %d", pulls[0].StartedAt)
	}
}

func TestOnlyEndWithoutStartIsIgnoredAndOpenPullClosesUnknown(t *testing.T) {
	text := end(5, 1, "Old", 1) + start(10, 2, "Cut") + dmg(20, boss, tank, 1, "Hit", 10, -1)

	p := NewParser(Options{Location: loc, Year: 2026})

	if _, err := p.Feed(bufioReader(text), true); err != nil {
		t.Fatal(err)
	}

	if len(p.Take()) != 0 {
		t.Fatal("an open pull must not end by itself")
	}

	p.Close()

	pulls := p.Take()

	if len(pulls) != 1 || pulls[0].Boss != "Cut" || pulls[0].Result != ResultUnknown || pulls[0].DurationMS != 10000 {
		t.Fatalf("pulls %+v", pulls)
	}
}

func TestNamesAreCleanForTheGame(t *testing.T) {
	text := start(0, 1, "Boss") + dmg(1, boss, tank, 1, "Evil|cffff0000Spell\\x", 10, -1) + end(2, 1, "Boss", 1)
	pulls := parse(t, text)

	if got := pulls[0].Taken[0].Spell; got != `Evilcffff0000Spell\x` {
		t.Fatalf("spell %q", got)
	}

	data, err := RenderRecapData(NewSummary(pulls, time.Unix(5, 0)))

	if err != nil {
		t.Fatal(err)
	}

	if _, err := lua.Parse(data); err != nil {
		t.Fatalf("%v\n%s", err, data)
	}
}

func bufioReader(text string) *bufio.Reader {
	return bufio.NewReaderSize(strings.NewReader(text), lineBuffer)
}

func TestRenderIsValidDeterministicLua(t *testing.T) {
	pulls := parse(t, wipeLog()+killLog())
	summary := NewSummary(pulls, time.Unix(1_765_000_000, 0))

	first, err := RenderRecapData(summary)

	if err != nil {
		t.Fatal(err)
	}

	second, _ := RenderRecapData(summary)

	if !bytes.Equal(first, second) {
		t.Fatal("two renders differ")
	}

	text := string(first)

	if !strings.HasPrefix(text, "TigerQuartermasterRecapData = {\n") || !strings.Contains(text, `["schema"] = 1,`) ||
		!strings.Contains(text, `["generated_at"] = 1765000000,`) || !strings.Contains(text, `["boss"] = "Gluth, the Devourer",`) {
		t.Fatalf("unexpected text:\n%s", text[:min(len(text), 600)])
	}

	parsed, err := lua.Parse(first)

	if err != nil {
		t.Fatal(err)
	}

	if _, ok := parsed[Assignment].(*lua.Table); !ok {
		t.Fatalf("no table: %T", parsed[Assignment])
	}

	if empty, err := RenderRecapData(Summary{}); err != nil || !strings.Contains(string(empty), `["pulls"] = {}`) {
		t.Fatalf("empty summary: %v %s", err, empty)
	}

	checkWithLuac(t, first)
}

func checkWithLuac(t *testing.T, data []byte) {
	t.Helper()

	for _, name := range []string{"luac", "luac5.1", "luac5.4", "luac5.3"} {
		path, err := exec.LookPath(name)

		if err != nil {
			continue
		}

		file := filepath.Join(t.TempDir(), "RecapData.lua")

		if err := os.WriteFile(file, data, 0o644); err != nil {
			t.Fatal(err)
		}

		if out, err := exec.Command(path, "-p", file).CombinedOutput(); err != nil {
			t.Fatalf("%s -p: %v\n%s", name, err, out)
		}

		return
	}

	t.Log("luac is not installed: only the repository's Lua parser checked the file")
}

func TestSummaryJSONRoundTrip(t *testing.T) {
	summary := NewSummary(parse(t, wipeLog()+killLog()), time.Unix(1_765_000_000, 0))

	raw, err := json.Marshal(summary)

	if err != nil {
		t.Fatal(err)
	}

	var back Summary

	if err := json.Unmarshal(raw, &back); err != nil {
		t.Fatal(err)
	}

	if !reflect.DeepEqual(summary, back) {
		t.Fatal("JSON round trip changed the summary")
	}

	if !strings.Contains(string(raw), `"generated_at":1765000000`) || strings.Contains(string(raw), "null") {
		t.Fatalf("json %s", raw)
	}
}

func writeFile(t *testing.T, path, text string) {
	t.Helper()

	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func appendFile(t *testing.T, path, text string) {
	t.Helper()

	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o644)

	if err != nil {
		t.Fatal(err)
	}

	defer f.Close()

	if _, err := f.WriteString(text); err != nil {
		t.Fatal(err)
	}
}

func poll(t *testing.T, tail *Tail, path string) int {
	t.Helper()

	n, err := tail.Poll(path, time.Date(2026, 12, 6, 21, 0, 0, 0, loc))

	if err != nil {
		t.Fatal(err)
	}

	return n
}

func TestTailReadsOnlyWhatIsNew(t *testing.T) {
	path := filepath.Join(t.TempDir(), "WoWCombatLog.txt")
	tail := NewTail(Options{Location: loc, Year: 2026})

	if n := poll(t, tail, path); n != 0 {
		t.Fatalf("a missing file gave %d pulls", n)
	}

	writeFile(t, path, wipeLog())

	if n := poll(t, tail, path); n != 1 {
		t.Fatalf("first poll: %d pulls", n)
	}

	if tail.offset != int64(len(wipeLog())) {
		t.Fatalf("offset %d, size %d", tail.offset, len(wipeLog()))
	}

	if n := poll(t, tail, path); n != 0 {
		t.Fatalf("a poll with no news gave %d pulls", n)
	}

	kill := killLog()
	cut := strings.Index(kill, "Sinister") + 20

	// The game has written the start, one event and the first part of a line.
	appendFile(t, path, kill[:cut])

	if n := poll(t, tail, path); n != 0 {
		t.Fatalf("an open pull gave %d pulls", n)
	}

	before := tail.offset

	if n := poll(t, tail, path); n != 0 || tail.offset != before {
		t.Fatalf("the half line must wait: pulls %d, offset %d, before %d", n, tail.offset, before)
	}

	appendFile(t, path, kill[cut:])

	if n := poll(t, tail, path); n != 1 {
		t.Fatalf("the end of the pull gave %d pulls", n)
	}

	pulls := tail.Pulls()

	if len(pulls) != 2 || pulls[1].Boss != "Patchwerk" || pulls[1].Result != ResultKill || len(pulls[1].Damage) != 1 || pulls[1].Damage[0].Total != 500 {
		t.Fatalf("pulls %+v", pulls)
	}

	if NewSummary(tail.Pulls(), time.Unix(9, 0)).Pulls[0].Boss != "Patchwerk" {
		t.Fatal("the newest pull must be first")
	}
}

func TestTailFollowsRotationAndTruncation(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "WoWCombatLog.txt")
	tail := NewTail(Options{Location: loc, Year: 2026})

	writeFile(t, path, wipeLog())

	if poll(t, tail, path) != 1 {
		t.Fatal("first log")
	}

	// The game starts the log again in the same file: it is shorter than the offset.
	second := start(0, 5, "Second") + end(5, 5, "Second", 1)
	writeFile(t, path, second)

	if n := poll(t, tail, path); n != 1 || tail.Pulls()[1].Boss != "Second" {
		t.Fatalf("truncated file: %d, %+v", n, tail.Pulls())
	}

	// The file is rewritten with more bytes than before, so only its first bytes tell that it is new.
	third := line(0, `COMBAT_LOG_VERSION,20,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.15.0,PROJECT_ID,5`) +
		strings.Repeat(line(1, `SPELL_AURA_APPLIED,x`), 20) + start(10, 6, "Third") + end(20, 6, "Third", 0)
	writeFile(t, path, third)

	if n := poll(t, tail, path); n != 1 || tail.Pulls()[2].Boss != "Third" {
		t.Fatalf("rewritten file: %d, %+v", n, tail.Pulls())
	}

	// A new file name, as the client with a log for each session makes it.
	next := filepath.Join(dir, "WoWCombatLog-120626_210000.txt")
	writeFile(t, next, start(60, 8, "Fourth")+end(69, 8, "Fourth", 1))

	if n := poll(t, tail, next); n != 1 || len(tail.Pulls()) != 4 || tail.Pulls()[3].Boss != "Fourth" {
		t.Fatalf("new file: %d, %+v", n, tail.Pulls())
	}

	// The same log again is not counted twice.
	tail.reset()

	if n := poll(t, tail, next); n != 0 || len(tail.Pulls()) != 4 {
		t.Fatalf("a repeat gave %d pulls, %d kept", n, len(tail.Pulls()))
	}
}

func TestTailDetectsSameSizeRewriteWithPreservedModTime(t *testing.T) {
	path := filepath.Join(t.TempDir(), "WoWCombatLog.txt")
	tail := NewTail(Options{Location: loc, Year: 2026})

	first := start(0, 1, "Alpha") + end(5, 1, "Alpha", 1)
	second := start(0, 1, "Bravo") + end(5, 1, "Bravo", 1)
	if len(first) != len(second) {
		t.Fatalf("fixture sizes differ: %d vs %d", len(first), len(second))
	}

	writeFile(t, path, first)
	origInfo, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}

	if n := poll(t, tail, path); n != 1 || len(tail.Pulls()) != 1 || tail.Pulls()[0].Boss != "Alpha" {
		t.Fatalf("first poll: n=%d pulls=%+v", n, tail.Pulls())
	}

	writeFile(t, path, second)
	if err := os.Chtimes(path, origInfo.ModTime(), origInfo.ModTime()); err != nil {
		t.Fatal(err)
	}

	afterInfo, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if afterInfo.Size() != origInfo.Size() || !afterInfo.ModTime().Equal(origInfo.ModTime()) || !os.SameFile(origInfo, afterInfo) {
		t.Fatalf("rewrite did not preserve size, modtime, and file identity")
	}

	if n := poll(t, tail, path); n != 1 || len(tail.Pulls()) != 2 || tail.Pulls()[1].Boss != "Bravo" {
		t.Fatalf("same-size rewrite with preserved modtime was missed: n=%d pulls=%+v", n, tail.Pulls())
	}
}

func TestTailKeepsOnlyTheNewestPulls(t *testing.T) {
	path := filepath.Join(t.TempDir(), "WoWCombatLog.txt")
	tail := NewTail(Options{Location: loc, Year: 2026})

	var b strings.Builder

	for i := 0; i < MaxPulls+5; i++ {
		b.WriteString(start(float64(i*10), i, fmt.Sprintf("Boss %d", i)) + end(float64(i*10+5), i, fmt.Sprintf("Boss %d", i), 1))
	}

	writeFile(t, path, b.String())

	// The parser keeps only the newest MaxPulls pulls of one read.
	if n := poll(t, tail, path); n != MaxPulls {
		t.Fatalf("pulls %d", n)
	}

	if len(tail.Pulls()) != MaxPulls || tail.Pulls()[0].Boss != "Boss 5" {
		t.Fatalf("kept %d, first %q", len(tail.Pulls()), tail.Pulls()[0].Boss)
	}
}

func TestTailSkipsTheOldPartOfAHugeLog(t *testing.T) {
	if testing.Short() {
		t.Skip("writes a 66 MiB file")
	}

	path := filepath.Join(t.TempDir(), "WoWCombatLog.txt")
	filler := line(0, `SPELL_AURA_REFRESH,`+boss+`,`+tank+`,1,"Filler",0x1,BUFF`)

	f, err := os.Create(path)

	if err != nil {
		t.Fatal(err)
	}

	write := func(s string) {
		if _, err := f.WriteString(s); err != nil {
			t.Fatal(err)
		}
	}

	write(start(0, 1, "Too Old") + end(5, 1, "Too Old", 1))
	write(strings.Repeat(filler, (backlog+(2<<20))/len(filler)))
	write(start(10, 2, "Recent") + dmg(11, boss, tank, 1, "Hit", 10, -1) + end(15, 2, "Recent", 0))

	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	tail := NewTail(Options{Location: loc, Year: 2026})

	if n := poll(t, tail, path); n != 1 || tail.Pulls()[0].Boss != "Recent" {
		t.Fatalf("pulls %d %+v", n, tail.Pulls())
	}

	info, _ := os.Stat(path)

	if tail.offset != info.Size() {
		t.Fatalf("offset %d, size %d", tail.offset, info.Size())
	}
}

func TestTailClosesAnIdleFallbackPull(t *testing.T) {
	path := filepath.Join(t.TempDir(), "WoWCombatLog.txt")
	big := `Creature-0-4395-533-1-2-0000B2,"Big Boss",0x10a48,0x0`

	var b strings.Builder

	for sec := 0.0; sec <= 40; sec += 5 {
		b.WriteString(swing(sec, big, tank, 300, -1))
		b.WriteString(dmg(sec, mage, big, 116, "Frostbolt", 2000, 0))
	}

	b.WriteString(died(41, tank))
	writeFile(t, path, b.String())

	tail := NewTail(Options{Location: loc, Year: 2026})

	if n, _ := tail.Poll(path, time.Date(2026, 12, 6, 20, 0, 50, 0, loc)); n != 0 {
		t.Fatalf("a pull in combat ended: %d", n)
	}

	if n, _ := tail.Poll(path, time.Date(2026, 12, 6, 20, 2, 0, 0, loc)); n != 1 || tail.Pulls()[0].Boss != "Big Boss" {
		t.Fatalf("an idle pull did not end: %d %+v", n, tail.Pulls())
	}
}

func TestFightRecapExtendedDiagnostics(t *testing.T) {
	healer := `Player-4395-00000003,"Fern-Realm",0x514,0x0`
	log := strings.Join([]string{
		start(0, 1084, "Bandalar"),
		// Interruptible spell proven by SPELL_INTERRUPT, then one missed cast, plus an un-interruptible spell cast.
		line(10, `SPELL_INTERRUPT,`+tank+`,`+boss+`,6552,"Pummel",0x1,30001,"Ash Volley",0x4`),
		line(20, `SPELL_CAST_SUCCESS,`+boss+`,`+tank+`,30001,"Ash Volley",0x4`),
		line(21, `SPELL_CAST_SUCCESS,`+boss+`,`+tank+`,30002,"Scorch Aura",0x4`),
		// Debuff applied then dispelled 2.5s later.
		line(25, `SPELL_AURA_APPLIED,`+boss+`,`+mage+`,30003,"Cinder Brand",0x4,DEBUFF`),
		line(27.5, `SPELL_DISPEL,`+healer+`,`+mage+`,527,"Dispel Magic",0x2,30003,"Cinder Brand",0x4,DEBUFF`),
		// Healer sustain (mana potion + dark rune).
		line(30, `SPELL_CAST_SUCCESS,`+healer+`,`+healer+`,17531,"Major Mana Potion",0x1`),
		line(35, `SPELL_CAST_SUCCESS,`+healer+`,`+healer+`,27869,"Dark Rune",0x1`),
		// Melee parry followed by a fast boss swing 400ms later (crushing blow).
		line(40, `SWING_MISSED,`+mage+`,`+boss+`,PARRY,0`),
		line(40.4, `SWING_DAMAGE,`+boss+`,`+tank+`,4100,620,1,0,0,0,nil,nil,1,nil`),
		// Critical hit on tank.
		line(42, `SWING_DAMAGE,`+boss+`,`+tank+`,5200,0,1,0,0,0,1,nil,nil,nil`),
		// Heal at 41.0s then tank dies at 44.0s -> 3000ms heal gap.
		line(41, `SPELL_HEAL,`+healer+`,`+tank+`,2060,"Greater Heal",0x2,2800,0,0,nil`),
		died(44, tank),
		end(45, 1084, "Bandalar", 0),
	}, "")

	pulls, err := Parse(strings.NewReader(log), Options{Location: loc, Year: 2026})
	if err != nil {
		t.Fatal(err)
	}
	if len(pulls) != 1 {
		t.Fatalf("pulls %d", len(pulls))
	}
	p := pulls[0]

	if p.Interrupts.Count != 1 || p.Interrupts.Missed != 1 || len(p.Interrupts.MissedEvents) != 1 || p.Interrupts.MissedEvents[0].Spell != "Ash Volley" {
		t.Fatalf("unexpected interrupts: %+v", p.Interrupts)
	}
	if p.Dispels.Count != 1 || p.Dispels.AvgDelayMS != 2500 || p.Dispels.MaxDelayMS != 2500 || p.Dispels.Events[0].DelayMS != 2500 {
		t.Fatalf("unexpected dispels: %+v", p.Dispels)
	}
	if len(p.Sustain) != 2 || p.Sustain[0].Spell != "Mana Potion" || p.Sustain[1].Spell != "Dark Rune" {
		t.Fatalf("unexpected sustain: %+v", p.Sustain)
	}
	if len(p.TankSpikes) != 2 || p.TankSpikes[0].Kind != "crush" || p.TankSpikes[1].Kind != "crit" {
		t.Fatalf("unexpected tank spikes: %+v", p.TankSpikes)
	}
	if len(p.Parries) != 1 || p.Parries[0].FastSwingMS != 400 {
		t.Fatalf("unexpected parries: %+v", p.Parries)
	}
	if len(p.Deaths) != 1 || p.Deaths[0].HealGapMS != 3000 {
		t.Fatalf("unexpected death heal gap: %+v", p.Deaths)
	}
}

func TestSpaceBeforeQuotedBossNameAndCooldownKinds(t *testing.T) {
	loc := time.FixedZone("CDT", -5*3600)
	tank := `Player-1-0001,"Tank",0x514,0x0`
	healer := `Player-1-0002,"Healer",0x514,0x0`
	log := strings.Join([]string{
		"12/6/2026 20:00:00.000-5  ENCOUNTER_START,1, \"Boss, Jr\",9,10,533\n",
		line(5, `SPELL_CAST_SUCCESS,`+tank+`,`+tank+`,871,"Shield Wall",0x1`),
		line(7, `SPELL_CAST_SUCCESS,`+healer+`,`+healer+`,16190,"Mana Tide Totem",0x1`),
		line(8, `SPELL_CAST_SUCCESS,`+healer+`,`+healer+`,740,"Tranquility",0x8`),
		"12/6/2026 20:00:10.000-5  ENCOUNTER_END,1, \"Boss, Jr\",9,10,1,10000\n",
	}, "")

	pulls, err := Parse(strings.NewReader(log), Options{Location: loc, Year: 2026})
	if err != nil {
		t.Fatal(err)
	}
	if len(pulls) != 1 {
		t.Fatalf("pulls = %d", len(pulls))
	}
	p := pulls[0]
	if p.Boss != "Boss, Jr" || p.Difficulty != 9 || p.GroupSize != 10 || p.Result != ResultKill {
		t.Fatalf("got boss=%q diff=%d size=%d result=%q", p.Boss, p.Difficulty, p.GroupSize, p.Result)
	}
	want := []string{"Shield Wall:def", "Mana Tide Totem:util", "Tranquility:heal"}
	var got []string
	for _, c := range p.Cooldowns {
		got = append(got, c.Spell+":"+c.Kind)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("cooldowns = %v, want %v", got, want)
	}
}

func TestHealGapIgnoresTimeBeforeTheOldestRingEvent(t *testing.T) {
	healer := `Player-4395-0007,"Healer-Realm",0x514,0x0`
	parts := []string{start(0, 1084, "Bandalar")}

	// 11 events per second: the 32 event ring of the tank covers less than 3 seconds before the death.
	for ms := 5050; ms < 10000; ms += 100 {
		parts = append(parts, swing(float64(ms)/1000, boss, tank, 100, 0))

		if ms%1000 == 50 {
			parts = append(parts, heal(float64(ms+950)/1000, healer, tank, "Greater Heal", 500, 0))
		}
	}

	parts = append(parts, died(10, tank), end(11, 1084, "Bandalar", 0))

	p := parse(t, strings.Join(parts, ""))[0]
	if len(p.Deaths) != 1 {
		t.Fatalf("deaths = %+v", p.Deaths)
	}
	if gap := p.Deaths[0].HealGapMS; gap > 1200 {
		t.Fatalf("heal gap = %dms, the heals before the ring were not counted", gap)
	}
}

func TestMissedInterruptsCountAfterManyOtherEnemyCasts(t *testing.T) {
	parts := []string{
		start(0, 1084, "Bandalar"),
		line(1, `SPELL_INTERRUPT,`+tank+`,`+boss+`,6552,"Pummel",0x1,30001,"Ash Volley",0x4`),
	}

	for i := range 300 {
		parts = append(parts, cast(2+float64(i)/10, boss, tank, "Filler Bolt"))
	}

	for i := range 3 {
		parts = append(parts, cast(40+float64(i), boss, tank, "Ash Volley"))
	}

	parts = append(parts, end(50, 1084, "Bandalar", 0))

	p := parse(t, strings.Join(parts, ""))[0]
	if p.Interrupts.Missed != 3 || len(p.Interrupts.MissedEvents) != 3 {
		t.Fatalf("interrupts = %+v", p.Interrupts)
	}
}
