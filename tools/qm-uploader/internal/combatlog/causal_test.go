package combatlog

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func resist(sec float64, spell string) string {
	return line(sec, fmt.Sprintf(`SPELL_MISSED,%s,%s,1,"%s",0x1,RESIST,nil`, rogue, boss, spell))
}

func broken(sec float64, spell string) string {
	return line(sec, fmt.Sprintf(`SPELL_AURA_BROKEN_SPELL,%s,%s,1,"%s",0x1,2,"Multi-Shot",0x1,DEBUFF`, hunter, boss, spell))
}

func TestRecapControlEvents(t *testing.T) {
	text := start(0, 1, "Boss")
	for n, spell := range []string{"Growl", "Taunt", "Challenging Roar", "Challenging Shout", "Mocking Blow", "Kick", "Pummel", "Shield Bash", "Counterspell", "Earth Shock", "Rebuke"} {
		text += resist(float64(n+1), spell)
	}
	for n, spell := range []string{"Polymorph", "Sap", "Freezing Trap", "Hibernate", "Shackle Undead", "Banish", "Fear", "Seduction"} {
		text += broken(float64(n+12), spell)
	}
	text += resist(21, "Frostbolt") + strings.Replace(resist(22, "Kick"), "RESIST", "MISS", 1) + broken(23, "Renew") + end(24, 1, "Boss", 0)
	p := parse(t, text)[0]
	if len(p.Resists) != 11 || p.Resists[4].Kind != "taunt_resist" || p.Resists[5].Kind != "interrupt_resist" || len(p.Breaks) != 8 || p.Breaks[0].Extra != "Multi-Shot" || p.Breaks[0].Source != "Hunter" {
		t.Fatalf("wrong control events: %+v %+v", p.Resists, p.Breaks)
	}
	if p.Interrupts.Count != 0 || len(p.CausalChain) != 3 || p.CausalChain[2].T != 3000 {
		t.Fatal("incorrect chain or interrupt count")
	}
}

func TestRecapCausalChainAndSurvival(t *testing.T) {
	tick := func(sec float64, target string) string {
		return strings.Replace(dmg(sec, boss, target, 1, "Ground Fire", 40, -1), "SPELL_DAMAGE", "SPELL_PERIODIC_DAMAGE", 1)
	}
	advanced := "Player-4395-0004,0000000000000000,4000,4000,1,1,0,0,0,80,1000,0,100.5,200.5,1234,3.14,63"
	healMana := func(sec float64, block string) string {
		return line(sec, fmt.Sprintf(`SPELL_HEAL,%s,%s,1,"Heal",0x2,%s,120,0,0,nil`, priest, tank, block))
	}
	text := start(0, 1, "Boss") + resist(1, "Kick") + tick(2, tank) + tick(8, tank) + tick(8.5, mage) +
		tick(9, tank) + resist(10, "Growl") + tick(10, tank) + healMana(10.5, advanced) +
		swing(11, boss, tank, 800, 200) + died(11, tank) + broken(12, "Polymorph") + died(18, mage) + end(20, 1, "Boss", 0)
	p := parse(t, text)[0]
	c := p.CausalChain
	if len(c) != 3 || c[0].Kind != "taunt_resist" || c[1].Kind != "death" || c[2].Kind != "cc_break" || c[1].HealGapMS != 4500 || c[1].Amount != 800 || c[1].HealerMana["Priest"] != 8 || p.Deaths[0].HealerMana["Priest"] != 8 || len(p.Deaths[1].HealerMana) != 0 {
		t.Fatalf("wrong chain or mana: %+v %+v", c, p.Deaths)
	}
	card := p.Survival[0]
	if card.Name != "Tank" || card.ExtraGroundTicks != 2 || len(card.Trail) != 4 || card.Trail[0].T != 8000 || card.Trail[3].Spell != "Melee" || p.Survival[1].ExtraGroundTicks != 0 || p.Deaths[0].Last5s != 720 {
		t.Fatalf("wrong trail: %+v", p.Survival)
	}
	for _, pair := range [][2]string{{"0,80,1000", "1,80,1000"}, {"0,80,1000", "0,80,0"}, {"Player-4395-0004,0000", "Player-4395-0001,0000"}} {
		if len(parse(t, strings.Replace(text, pair[0], pair[1], 1))[0].Deaths[0].HealerMana) != 0 {
			t.Error("guessed mana from an invalid field")
		}
	}
}

func TestTailClosesAnEncounterAfterTwentyQuietSeconds(t *testing.T) {
	path := filepath.Join(t.TempDir(), "WoWCombatLog.txt")
	tail := NewTail(Options{Year: 2026, Location: loc})
	writeFile(t, path, start(0, 9, "Boss")+swing(2, boss, tank, 22, 0)+died(3, tank))
	now := time.Date(2026, 12, 6, 20, 0, 0, 0, loc)
	for _, step := range []struct{ sec, want int }{{22, 0}, {23, 1}, {24, 0}} {
		if got, err := tail.Poll(path, now.Add(time.Duration(step.sec)*time.Second)); err != nil || got != step.want {
			t.Fatalf("poll %d got %d: %v", step.sec, got, err)
		}
	}
	if p := tail.Pulls()[0]; p.DurationMS != 3000 || p.Result != ResultUnknown || p.CausalChain[0].Target != "Tank" {
		t.Fatalf("wrong idle pull %+v", p)
	}
}
