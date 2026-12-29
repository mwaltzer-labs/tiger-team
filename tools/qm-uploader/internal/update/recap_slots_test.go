package update

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/combatlog"
	"tigerteam.gg/qm-uploader/internal/lua"
)

func TestRecapSlotsRotateOncePerPullAcrossRestarts(t *testing.T) {
	client := syncClient(t)
	addons := filepath.Join(client, "Interface", "AddOns")
	var pulls []combatlog.Pull
	for n := 1; n <= 20; n++ {
		pulls = append(pulls, combatlog.Pull{StartedAt: int64(n), Boss: fmt.Sprintf("Boss %d", n)})
	}
	now := time.Unix(2, 0)
	if err := PublishRecaps(client, combatlog.NewSummary(pulls, now)); err != nil {
		t.Fatal(err)
	}
	pulls = append(pulls, combatlog.Pull{StartedAt: 21, Boss: "Boss 21"})
	results := make(chan error, 3)
	for range 3 {
		go func() { results <- PublishRecaps(client, combatlog.NewSummary(pulls, time.Unix(1, 0))) }()
	}
	for range 3 {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	data, err := os.ReadFile(filepath.Join(addons, addonFolder, RecapDataFile))
	if err != nil {
		t.Fatal(err)
	}
	history, err := lua.Root(data, combatlog.Assignment)
	next, _ := history["next_slot"].Integer()
	if err != nil || next != 2 || calendar.FileSeq(data) != 2020 {
		t.Fatal("the history lost the next slot or sequence")
	}
	for n := 1; n <= 20; n++ {
		name := fmt.Sprintf("TigerTeamRecapSlot%d", n)
		dir := filepath.Join(addons, name)
		toc, err := os.ReadFile(filepath.Join(dir, name+".toc"))
		if err != nil || !strings.Contains(string(toc), "## LoadOnDemand: 1") || strings.Contains(string(toc), "SavedVariables") {
			t.Fatalf("manifest %d: %v", n, err)
		}
		body, err := os.ReadFile(filepath.Join(dir, "Data.lua"))
		want := n
		if n == 1 {
			want = 21
		}
		root, parseErr := lua.Root(body, "TigerQuartermasterRecapSlot")
		boss, _ := root["pull"].Fields()["boss"].String()
		following, _ := root["next_slot"].Integer()
		if err != nil || parseErr != nil || following != int64(n%20+1) || calendar.FileSeq(body) != 1999+int64(want) || boss != fmt.Sprintf("Boss %d", want) {
			t.Fatalf("slot %d: %v %v %s", n, err, parseErr, body)
		}
	}
}

func TestRecapSlotRejectsLinkBeforePublication(t *testing.T) {
	client := syncClient(t)
	if err := EnsureRecapSlots(client); err != nil {
		t.Fatal(err)
	}
	addons := filepath.Join(client, "Interface", "AddOns")
	target := filepath.Join(addons, addonFolder, RecapDataFile)
	if err := os.WriteFile(target, []byte("prior"), 0644); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(addons, RecapSlotName(20), "Data.lua")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, path); err != nil {
		t.Skip(err)
	}
	summary := combatlog.NewSummary([]combatlog.Pull{{Boss: "New"}}, time.Now())
	if err := PublishRecaps(client, summary); !errors.Is(err, ErrUnsafeInbox) {
		t.Fatal(err)
	}
	if prior, _ := os.ReadFile(target); string(prior) != "prior" {
		t.Fatal("replaced a file through a link")
	}
}
