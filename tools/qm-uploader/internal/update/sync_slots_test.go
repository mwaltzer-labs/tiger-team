package update

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/lua"
)

func syncClient(t *testing.T) string {
	t.Helper()
	client := inboxClient(t)
	if err := os.Mkdir(filepath.Join(client, "Interface", "AddOns", addonFolder), 0755); err != nil {
		t.Fatal(err)
	}
	if err := EnsureSyncSlots(client, []byte("-- empty\n")); err != nil {
		t.Fatal(err)
	}
	return client
}

func nextSync(files map[string][]byte) func(int64, int) (SyncPublication, error) {
	return func(floor int64, nextSlot int) (SyncPublication, error) {
		n, err := calendar.NextSeq(floor, time.Unix(0, 0))
		if err != nil {
			return SyncPublication{}, err
		}
		data, err := lua.Marshal("TigerQuartermasterSync", map[string]any{"seq": n, "next_slot": nextSlot})
		return SyncPublication{Files: files, Envelope: data}, err
	}
}

func TestSyncSlotsRotateUnderConcurrentWriters(t *testing.T) {
	client := syncClient(t)
	dir := filepath.Join(client, "Interface", "AddOns")
	results := make(chan error, 13)
	for range 13 {
		go func() { results <- PublishSync(client, nextSync(nil)) }()
	}
	for range 13 {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	for n := 1; n <= 12; n++ {
		name := SyncSlotName(n)
		manifest, err := os.ReadFile(filepath.Join(dir, name, name+".toc"))
		if err != nil || !strings.Contains(string(manifest), "## LoadOnDemand: 1") {
			t.Fatalf("slot %d manifest: %v", n, err)
		}
		data, err := os.ReadFile(filepath.Join(dir, name, "Data.lua"))
		want := int64(n)
		if n == 1 {
			want = 13
		}
		if err != nil || calendar.FileSeq(data) != want {
			t.Fatalf("slot %d: %s %v", n, data, err)
		}
	}
	last, _ := lua.Marshal("TigerQuartermasterSync", map[string]any{"seq": int64(calendar.MaxSeq)})
	if err := os.WriteFile(filepath.Join(dir, SyncSlotName(12), "Data.lua"), last, 0644); err != nil {
		t.Fatal(err)
	}
	if err := PublishSync(client, nextSync(nil)); !errors.Is(err, calendar.ErrSeqExhausted) {
		t.Fatalf("sequence wrapped: %v", err)
	}
}

func TestSyncSlotsRejectLinksAndKeepOldFiles(t *testing.T) {
	client := syncClient(t)
	dir := filepath.Join(client, "Interface", "AddOns")
	target := filepath.Join(dir, addonFolder, "CoachData.lua")
	if err := os.WriteFile(target, []byte("previous"), 0644); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "private")
	if err := os.WriteFile(outside, []byte("untouched"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, addonFolder, "BountyData.lua")); err != nil {
		t.Skip(err)
	}
	files := map[string][]byte{"CoachData.lua": []byte("new"), "BountyData.lua": []byte("new")}
	if err := PublishSync(client, nextSync(files)); !errors.Is(err, ErrUnsafeInbox) {
		t.Fatal(err)
	}
	if old, _ := os.ReadFile(target); string(old) != "previous" {
		t.Fatal("partial publication")
	}
	slot := filepath.Join(dir, SyncSlotName(3), "Data.lua")
	if err := os.Remove(slot); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, slot); err != nil {
		t.Fatal(err)
	}
	if err := PublishSync(client, nextSync(nil)); !errors.Is(err, ErrUnsafeInbox) {
		t.Fatal(err)
	}
	if _, err := ClearFeeds(client, []byte("-- clear")); !errors.Is(err, ErrUnsafeInbox) {
		t.Fatal(err)
	}
	if old, _ := os.ReadFile(outside); string(old) != "untouched" {
		t.Fatal("followed link")
	}
	if old, _ := os.ReadFile(target); string(old) != "-- clear" {
		t.Fatal("one bad path prevented cleanup")
	}
}

func TestPublishSyncRecoversInterruptedSwap(t *testing.T) {
	for _, swap := range []SwapNames{InstallerSwap, UploaderSwap} {
		iface, addon := newInterface(t)
		installed(t, iface, addon)
		client := filepath.Dir(iface)
		if err := EnsureSyncSlots(client, []byte("-- empty\n")); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(addon, filepath.Join(iface, swap.Backup)); err != nil {
			t.Fatal(err)
		}
		if err := PublishSync(client, nextSync(map[string][]byte{"LedgerData.lua": []byte("new")})); err != nil {
			t.Fatal(err)
		}
		if read(t, filepath.Join(addon, "Data.lua")) != realData || read(t, filepath.Join(addon, "LedgerData.lua")) != "new" {
			t.Fatal("missing data after recovery")
		}
	}
}

func TestPublishSyncFollowsOldestSequence(t *testing.T) {
	client := syncClient(t)
	path := func(n int) string {
		return filepath.Join(client, "Interface", "AddOns", SyncSlotName(n), "Data.lua")
	}
	for i, seq := range []int{3, 4, 5, 1, 6, 7, 8, 9, 2, 10, 11, 12} {
		data, err := lua.Marshal("TigerQuartermasterSync", map[string]any{"seq": seq})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path(i+1), data, 0644); err != nil {
			t.Fatal(err)
		}
	}
	for _, slot := range []int{4, 9} {
		if err := PublishSync(client, nextSync(nil)); err != nil {
			t.Fatal(err)
		}
		if calendar.FileSeq([]byte(read(t, path(slot)))) <= 12 {
			t.Fatalf("did not replace slot %d", slot)
		}
	}
	root, err := lua.Root([]byte(read(t, path(4))), "TigerQuartermasterSync")
	if next, _ := root["next_slot"].Integer(); err != nil || next != 9 {
		t.Fatalf("slot 4 points to %d, want 9 (%v)", next, err)
	}
}
