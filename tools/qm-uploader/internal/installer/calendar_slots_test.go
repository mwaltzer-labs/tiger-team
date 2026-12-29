package installer

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/update"
)

func slotFile(client string, n int) string {
	return filepath.Join(client, "Interface", "AddOns", update.SlotName(n), "Data.lua")
}

// calendarFiles are CalendarData.lua and every courier slot of one client.
func calendarFiles(t *testing.T, client string) []string {
	t.Helper()
	files := []string{readCalendarFile(t, client)}
	for n := 1; n <= update.SlotCount; n++ {
		data, err := os.ReadFile(slotFile(client, n))
		if err != nil {
			t.Fatal(err)
		}
		files = append(files, string(data))
	}
	return files
}

// requireCalendarFiles checks that CalendarData.lua and every slot hold text, or that none of them does.
func requireCalendarFiles(t *testing.T, client, text string, want bool) {
	t.Helper()
	for index, got := range calendarFiles(t, client) {
		if strings.Contains(got, text) != want {
			t.Fatalf("file %d: %q is there %t, want %t", index, text, !want, want)
		}
	}
}

// calendarWithSlots runs two passes, so CalendarData.lua and every slot hold the signup of the member.
func calendarWithSlots(t *testing.T) (*Installer, []string, *watcher, time.Time) {
	t.Helper()
	i, clients, _, w, now := calendarPC(t, signupCommand(calSignup))
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	return i, clients, w, now
}

func TestCalendarSlotsAreAnExactCopyOfTheFileAfterACommandSettles(t *testing.T) {
	_, clients, _, _ := calendarWithSlots(t)
	files := calendarFiles(t, clients[0])
	if !strings.Contains(files[0], calSignup) || !strings.Contains(files[0], `["seq"] = `) {
		t.Fatalf("the file holds the receipt and its seq:\n%s", files[0])
	}
	for n, got := range files[1:] {
		if got != files[0] {
			t.Fatalf("slot %d is not a copy of CalendarData.lua:\n%s", n+1, got)
		}
	}
}

func TestCalendarReceiptWaitsForASnapshotThatWasReadAfterIt(t *testing.T) {
	i, clients, script, w, now := calendarPC(t, signupCommand(calSignup))
	step(t, i, w, now)
	script.snapshot = func() (int, string) { return http.StatusServiceUnavailable, `{"error":"retryable"}` }
	step(t, i, w, now.Add(sampleEvery))
	if len(script.sent()) != 1 {
		t.Fatalf("the command was not sent: %v", script.sent())
	}
	requireCalendarFiles(t, clients[0], calSignup, false)
	script.snapshot = func() (int, string) { return http.StatusOK, calSnapshot("Deadmines", "Ana") }
	step(t, i, w, calendarState(t, i).RetryAt.Add(time.Second))
	requireCalendarFiles(t, clients[0], calSignup, true)
}

func TestACalendarSlotThatFailsIsWrittenAgainOnTheNextPass(t *testing.T) {
	i, clients, script, w, now := calendarPC(t, signupCommand(calSignup))
	slot := filepath.Dir(slotFile(clients[0], 3))
	step(t, i, w, now)
	if err := os.RemoveAll(slot); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, slot, "not a folder")
	if err := watch(i, w, now.Add(sampleEvery)); !errors.Is(err, update.ErrUnsafeInbox) || len(script.sent()) != 1 {
		t.Fatalf("a slot that is a file must be an error, and the command goes out: %v", err)
	}
	if !strings.Contains(readCalendarFile(t, clients[0]), calSignup) {
		t.Fatal("a failed slot must not keep the file from the game")
	}
	if err := os.Remove(slot); err != nil {
		t.Fatal(err)
	}
	step(t, i, w, now.Add(2*sampleEvery))
	if files := calendarFiles(t, clients[0]); files[3] != files[0] {
		t.Fatal("the slot was not written again")
	}
}

func TestCalendarDataLeavesTheFileAndEverySlotWhenTheMemberLosesItsRight(t *testing.T) {
	for name, end := range map[string]func(*Installer, []string, *watcher, time.Time) error{
		"a new key": func(i *Installer, clients []string, _ *watcher, _ time.Time) error { return i.keep(otherKey, clients) },
		"a new WoW folder": func(i *Installer, _ []string, _ *watcher, _ time.Time) error {
			return i.clearPreviousInboxes(config.InstallerConfig{UpdateKey: testKey, WoWPath: i.WoWPath}, []string{addClient(t, t.TempDir())})
		},
		"forget": func(i *Installer, _ []string, _ *watcher, _ time.Time) error {
			return i.clearCalendarFiles(config.InstallerConfig{UpdateKey: testKey, WoWPath: i.WoWPath})
		},
		"a lost binding": func(i *Installer, _ []string, w *watcher, now time.Time) error {
			orders := orderState(t, i)
			orders.Binding = nil
			c, err := i.NewClient(testKey)
			if err != nil {
				return err
			}
			return i.syncCalendar(context.Background(), c, w, &orders, testKey, now.Add(2*sampleEvery), false)
		},
	} {
		t.Run(name, func(t *testing.T) {
			i, clients, w, now := calendarWithSlots(t)
			if err := end(i, clients, w, now); err != nil {
				t.Fatal(err)
			}
			requireCalendarFiles(t, clients[0], calSignup, false)
			if name != "a lost binding" {
				requireCalendarFiles(t, clients[0], "Deadmines", false)
			}
		})
	}
}

func TestARefusedKeyOnTheOrderRoutesClearsTheCalendarOnTheSamePass(t *testing.T) {
	i, clients, _, w, now, s := calendarServer(t, signupCommand(calSignup))
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	s.edit(func(s *orderServer) {
		inner := s.reply
		s.reply = func(method, path string, body []byte, count int) (int, string, bool) {
			if strings.HasPrefix(path, "/api/addon/orders") {
				return http.StatusUnauthorized, `{"error":"unauthorized"}`, true
			}
			return inner(method, path, body, count)
		}
	})
	w.nextRefresh = time.Time{}
	_ = watch(i, w, now.Add(time.Hour))
	requireCalendarFiles(t, clients[0], "Deadmines", false)
	if len(calendarState(t, i).Snapshot) != 0 {
		t.Fatal("the order refusal left a private calendar snapshot")
	}
}

func TestClearingReportsASlotThatIsALinkAndACalendarFileThatCannotBeRead(t *testing.T) {
	_, clients, _, _ := calendarWithSlots(t)
	slot := filepath.Dir(slotFile(clients[0], 4))
	if err := os.RemoveAll(slot); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(t.TempDir(), slot); err != nil {
		t.Skip("links are not possible here")
	}
	if err := clearCalendarClients(clients); !errors.Is(err, update.ErrUnsafeInbox) {
		t.Fatalf("a linked slot must be reported: %v", err)
	}
	file := calendarFile(clients[0])
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(file, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := clearCalendarClients(clients); err == nil {
		t.Fatal("a file that cannot be read must not count as cleared")
	}
}

func TestCalendarCommandIsSentBeforeTheCraftSyncOnAPassThatIsNotFull(t *testing.T) {
	s := startOrderServer(t)
	script := scriptCalendar(t, s)
	i, clients := orderPC(t, s)
	seedBinding(t, i, calInstall, "owner")
	save := savedFile(clients[0], "owner")
	writeTestFile(t, save, calendarSave(calInstall, testBinding, testBinding))
	w, now := setupWatcher(), time.Unix(1795651210, 0)
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	s.edit(func(s *orderServer) { s.craftStatus = http.StatusUnauthorized })
	writeTestFile(t, save, calendarSave(calInstall, testBinding, testBinding, signupCommand(calSignup)))
	step(t, i, w, now.Add(2*sampleEvery))
	_ = watch(i, w, now.Add(2*sampleEvery+tickEvery))
	if len(script.sent()) != 1 {
		t.Fatalf("a pass that is not full sends the calendar command before the craft sync: %v", script.sent())
	}
}

func TestWatcherStartsAPassAtOnceWhenASaveMovesAndOtherwiseOnlyStatsIt(t *testing.T) {
	i, clients, _, w, now := calendarPC(t)
	save := savedFile(clients[0], "owner")
	step(t, i, w, now)
	if !w.moved() {
		t.Fatal("the first sample of a save is not stable, so the next tick must sample again")
	}
	step(t, i, w, now.Add(tickEvery))
	if w.moved() {
		t.Fatal("a save that did not change is stable, and nothing moved")
	}
	future := now.Add(time.Hour)
	if err := os.Chtimes(save, future, future); err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	if err := waitForPass(context.Background(), w, started); err != nil || time.Since(started) > 2*tickEvery {
		t.Fatalf("a moved save ends the wait at the next tick, not after %v: %v", time.Since(started), err)
	}
}

func TestAFreshClientGetsAllSixSlotsWithTheAddonAndAFailedDownloadMakesNone(t *testing.T) {
	for _, failed := range []bool{false, true} {
		s := newSite(t, "ready")
		s.badHash = failed
		r := newRig(t, s, nil)
		addons := filepath.Join(r.client, "Interface", "AddOns")
		if err := os.RemoveAll(addons); err != nil {
			t.Fatal(err)
		}
		_, err := r.installer.Run(context.Background())
		if _, statErr := os.Stat(slotFile(r.client, 6)); failed != (statErr != nil) || failed != (err != nil) {
			t.Fatalf("failed download %t: run %v, slot 6 %v", failed, err, statErr)
		}
		if _, statErr := os.Stat(addons); failed && statErr == nil {
			t.Fatal("a failed download changes nothing")
		}
	}
}

func TestASettledCommandReadsAtOnceAfterAnOldBackoff(t *testing.T) {
	i, clients, script, w, now := calendarPC(t, signupCommand(calSignup))
	script.snapshot = func() (int, string) { return http.StatusServiceUnavailable, `{"error":"retryable"}` }
	step(t, i, w, now)
	if !calendarState(t, i).RetryAt.After(now.Add(sampleEvery)) {
		t.Fatal("the failed read set no backoff")
	}
	script.snapshot = func() (int, string) { return http.StatusOK, calSnapshot("Deadmines", "Ana") }
	step(t, i, w, now.Add(sampleEvery))
	requireCalendarFiles(t, clients[0], calSignup, true)
}

func TestAReceiptWaitsForARealReadWhenTheClockWentBack(t *testing.T) {
	i, clients, script, w, now := calendarPC(t, signupCommand(calSignup))
	step(t, i, w, now)
	state := calendarState(t, i)
	state.SnapshotAt = now.Add(time.Hour)
	if err := i.Store.SaveCalendarState(state); err != nil {
		t.Fatal(err)
	}
	script.snapshot = func() (int, string) { return http.StatusServiceUnavailable, `{"error":"retryable"}` }
	step(t, i, w, now.Add(sampleEvery))
	requireCalendarFiles(t, clients[0], calSignup, false)
}
