package installer

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/syncer"
	"tigerteam.gg/qm-uploader/internal/wow"
)

func recapLog(boss string, offset int, result int) string {
	stamp := func(sec int) string {
		return fmt.Sprintf("12/6 20:%02d:%02d.000", (offset+sec)/60, (offset+sec)%60)
	}

	return stamp(0) + `  ENCOUNTER_START,1,"` + boss + `",9,10,533` + "\n" +
		stamp(1) + `  SPELL_DAMAGE,Creature-0-1-1-1-1-1,"` + boss + `",0x10a48,0x0,Player-1-1,"Tank-R",0x514,0x0,5,"Smash",0x1,500,0,1,0,0,0,nil,nil,nil` + "\n" +
		stamp(9) + fmt.Sprintf(`  ENCOUNTER_END,1,"%s",9,10,%d,9000`, boss, result) + "\n"
}

func TestSyncRecapWritesAfterEachPull(t *testing.T) {
	client := filepath.Join(t.TempDir(), "_classic_beta_")
	addon := wow.AddonDir(client)
	logs := filepath.Join(client, "Logs")
	log := filepath.Join(logs, "WoWCombatLog.txt")

	for _, dir := range []string{addon, logs} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	w := &watcher{clients: []string{client}}
	now := time.Now()
	target := filepath.Join(addon, syncer.RecapDataFile)

	if err := w.recap.Sync(w.clients, now); err != nil {
		t.Fatalf("no log: %v", err)
	}

	if _, err := os.Stat(target); err == nil {
		t.Fatal("a client with no log got a file")
	}

	slot := func(n int) []byte {
		file := filepath.Join(filepath.Dir(addon), fmt.Sprintf("TigerTeamRecapSlot%d", n), "Data.lua")
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	if calendar.FileSeq(slot(20)) != 0 {
		t.Fatal("new slots must be empty")
	}
	if err := os.WriteFile(log, []byte(recapLog("First", 0, 0)), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := w.recap.Sync(w.clients, now); err != nil {
		t.Fatal(err)
	}

	first, err := os.ReadFile(target)

	if err != nil || !strings.Contains(string(first), `"First"`) {
		t.Fatalf("after the first pull: %v\n%s", err, first)
	}

	f, err := os.OpenFile(log, os.O_APPEND|os.O_WRONLY, 0o644)

	if err != nil {
		t.Fatal(err)
	}

	if _, err := f.WriteString(recapLog("Second", 20, 1)); err != nil {
		t.Fatal(err)
	}

	f.Close()

	if err := w.recap.Sync(w.clients, now.Add(sampleEvery)); err != nil {
		t.Fatal(err)
	}

	second, _ := os.ReadFile(target)
	parsed, err := lua.Parse(second)

	if err != nil || parsed["TigerQuartermasterRecapData"] == nil {
		t.Fatalf("not valid Lua: %v\n%s", err, second)
	}

	for n, name := range []string{"First", "Second"} {
		data := slot(n + 1)
		root, err := lua.Root(data, "TigerQuartermasterRecapSlot")
		pull := root["pull"].Fields()
		boss, _ := pull["boss"].String()
		if err != nil || boss != name || !pull["survival"].IsTable() || calendar.FileSeq(data) == 0 {
			t.Fatalf("missing slot diagnosis for %s: %v", name, err)
		}
	}
	if calendar.FileSeq(slot(2)) != calendar.FileSeq(second) || calendar.FileSeq(slot(3)) != 0 {
		t.Fatal("wrong slot sequence")
	}

	// The newest pull is the first of the list.
	if strings.Index(string(second), `"Second"`) > strings.Index(string(second), `"First"`) || !strings.Contains(string(second), `"kill"`) {
		t.Fatalf("second file:\n%s", second)
	}

	// A pass with no news writes nothing.
	stamp, _ := os.Stat(target)

	if err := w.recap.Sync(w.clients, now.Add(2*sampleEvery)); err != nil {
		t.Fatal(err)
	}

	if again, _ := os.Stat(target); !again.ModTime().Equal(stamp.ModTime()) {
		t.Fatal("a pass with no new pull wrote the file")
	}
}

func TestSyncRecapWaitsForTheAddonFolder(t *testing.T) {
	client := filepath.Join(t.TempDir(), "_classic_beta_")
	logs := filepath.Join(client, "Logs")

	if err := os.MkdirAll(logs, 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(logs, "WoWCombatLog.txt"), []byte(recapLog("Boss", 0, 0)), 0o644); err != nil {
		t.Fatal(err)
	}

	w := &watcher{clients: []string{client}}

	if err := w.recap.Sync(w.clients, time.Now()); err != nil {
		t.Fatalf("a missing addon folder is not an error: %v", err)
	}

	if err := os.MkdirAll(wow.AddonDir(client), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := w.recap.Sync(w.clients, time.Now()); err != nil {
		t.Fatal(err)
	}

	if _, err := os.Stat(filepath.Join(wow.AddonDir(client), syncer.RecapDataFile)); err != nil {
		t.Fatalf("the file must come once the addon is there: %v", err)
	}
}
