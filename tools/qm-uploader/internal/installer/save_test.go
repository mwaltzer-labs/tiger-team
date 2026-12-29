package installer

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"testing/iotest"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/diagnostics"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/membercraft"
	"tigerteam.gg/qm-uploader/internal/orders"
)

// syntheticSave is a save with one work order, one calendar signup, one talent observation and one diagnostic report with
// detail, and rows of history that no reader decodes. orders is the value of the orders queue.
func syntheticSave(rows int, ordersQueue, extra string) string {
	return `TigerQuartermasterDB={["install_id"]="install123456789abc",["guild_sync"]={["v"]=1,["guild"]="Tiger Team",["members"]={["alder-forever"]=true}},["talents"]={["v"]=2,["own"]={["alder-forever"]={["character"]="Alder-Forever",["class"]="paladin",["scanned_at"]=1795651200,["active_group"]=1,["groups"]={{["group"]=1,["trees"]={{["name"]="Holy",["points"]=31},{["name"]="Protection",["points"]=0},{["name"]="Retribution",["points"]=20}}}}}}},` +
		`["calendar"]={["v"]=1,["binding_id"]="0123456789abcdef0123456789abcdef",["queue"]={{["id"]="cmd-1-aaaaaa",["op"]="signup",["event_id"]="abcdef0123456789",["option"]="tank"}}},` +
		`["orders"]={["v"]=1,["opt_in"]=true,["queue"]=` + ordersQueue + `},` +
		`["diagnostics"]={{["version"]="0.14.11",["code"]="addon_action_failed",["context"]="action"}},` +
		`["diagnostic_details"]={["0.14.11|action"]={["schema"]=2,["site"]="other",["category"]="unknown",["hits"]=1,["sessions"]=1}},` +
		extra + `["history"]={` + strings.Repeat(`{["item_id"]=10456,["count"]=3,["recorded_at"]=1782266000,["source"]="synthetic item record"},`, rows) + `}}`
}

const goodOrders = `{{["id"]="cmd-create-0001",["op"]="create",["request_key"]="request-key-0001",["recipe"]="Flask",["quantity"]=1,["materials"]="have",["note"]=""}}`

func writeSave(t testing.TB, path, content string) config.FileSignature {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	stamp, ok := sourceSignature(path)
	if !ok {
		t.Fatal("no stamp")
	}
	return stamp
}

// stableWatcher is a watcher with one save that two samples proved stable.
func stableWatcher(t testing.TB, path string) (*watcher, map[string]config.FileSignature) {
	t.Helper()
	w := &watcher{files: []string{path}, badSaves: map[string]config.FileSignature{}}
	w.sample()
	return w, w.sample()
}

// readAll takes everything that the readers take from a save in one pass.
func readAll(t testing.TB, w *watcher, path string, stamp config.FileSignature) (*save, membercraft.Source, error, []api.DiagnosticReport) {
	t.Helper()
	s, err := w.load(path, stamp, false)
	if err != nil {
		t.Fatal(err)
	}
	source, sourceErr := w.source(path, stamp)
	reports, ok := w.reports(map[string]config.FileSignature{path: stamp})(path, stamp.Size, stamp.MTimeNS)
	if !ok {
		t.Fatal("reports not read")
	}
	return s, source, sourceErr, reports
}

func TestOnePassReadsAStableSaveOnceForEveryReader(t *testing.T) {
	path := filepath.Join(t.TempDir(), "WTF", "Account", "A", "SavedVariables", "TigerQuartermaster.lua")
	first := syntheticSave(50, goodOrders, "")
	stamp := writeSave(t, path, first)
	w, stable := stableWatcher(t, path)
	if stable[path] != stamp {
		t.Fatalf("save not stable: %v", stable)
	}

	s, source, sourceErr, reports := readAll(t, w, path, stamp)
	want := []byte(first)
	if outbox, err := orders.Read(want); !reflect.DeepEqual(s.read.outbox, outbox) || !errors.Is(s.read.err, err) || len(outbox.Commands) != 1 {
		t.Fatalf("orders differ: %+v %v", s.read.outbox, s.read.err)
	}
	if outbox, err := calendar.Read(want); !reflect.DeepEqual(s.read.calendar, outbox) || !errors.Is(s.read.calendarErr, err) || len(outbox.Commands) != 1 {
		t.Fatalf("calendar differs: %+v %v", s.read.calendar, s.read.calendarErr)
	}
	if direct, err := membercraft.Read(want); !reflect.DeepEqual(source, direct) || !errors.Is(sourceErr, err) || len(direct.Observations) != 1 {
		t.Fatalf("source differs: %+v %v", source, sourceErr)
	}
	if direct, _ := diagnostics.Read(want); !reflect.DeepEqual(reports, direct) || len(direct) != 1 || direct[0].Detail == nil {
		t.Fatalf("reports differ: %+v", reports)
	}

	// The file now holds other content with the same size and the same time. A reader that read the file again in this
	// pass would see it. The pass keeps what it read.
	second := strings.Replace(first, "Flask", "Flasl", 1)
	if len(second) != len(first) {
		t.Fatal("test bug: size changed")
	}
	rewrite(t, path, second, stamp)
	again, againSource, _, againReports := readAll(t, w, path, stamp)
	if again != s || !reflect.DeepEqual(againSource, source) || !reflect.DeepEqual(againReports, reports) {
		t.Fatal("the pass read the save again")
	}

	// The next pass hashes the file again, so a save that was restored with the same stamp is read as new.
	w.installSeen = map[string]installRead{path: s.read}
	w.sample()
	next, _, _, _ := readAll(t, w, path, stamp)
	if next.read.digest == s.read.digest || next.read.outbox.Commands[0].Recipe != "Flasl" {
		t.Fatalf("a restored save with the same stamp was not read as new: %+v", next.read.outbox.Commands)
	}
}

func rewrite(t testing.TB, path, content string, stamp config.FileSignature) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, time.Time{}.Add(0), time.Unix(0, stamp.MTimeNS)); err != nil {
		t.Fatal(err)
	}
}

func TestAKnownSaveIsHashedAndNotWalked(t *testing.T) {
	path := filepath.Join(t.TempDir(), "Account", "A", "SavedVariables", "TigerQuartermaster.lua")
	stamp := writeSave(t, path, syntheticSave(5, goodOrders, ""))
	w, _ := stableWatcher(t, path)
	first, err := w.load(path, stamp, false)
	if err != nil || !first.parsed {
		t.Fatalf("a new save is parsed: %v", err)
	}
	w.installSeen = map[string]installRead{path: first.read}
	w.sample()
	known, err := w.load(path, stamp, false)
	if err != nil || known.parsed || known.read.outbox.InstallID == "" {
		t.Fatalf("a save with a known hash needs no walk: parsed %t err %v", known.parsed, err)
	}
	needed, err := w.load(path, stamp, true)
	if err != nil || !needed.parsed || len(needed.source.Observations) != 1 || needed.read.digest != first.read.digest {
		t.Fatalf("a reader of the craft part walks the save: %+v %v", needed, err)
	}
}

func TestReadersKeepTheirOwnErrors(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "A.lua")
	// The work order queue is a string: the orders reader refuses it. The others read their parts.
	stamp := writeSave(t, path, syntheticSave(1, `"x"`, ""))
	w, _ := stableWatcher(t, path)
	s, source, sourceErr, reports := readAll(t, w, path, stamp)
	if s.read.err == nil || s.read.calendarErr != nil || sourceErr != nil || len(source.Observations) != 1 || len(reports) != 1 {
		t.Fatalf("orders %v calendar %v source %v/%d reports %d", s.read.err, s.read.calendarErr, sourceErr, len(source.Observations), len(reports))
	}
	if s.read.outbox.InstallID == "" {
		t.Fatal("the orders reader keeps what came before the failure")
	}

	// A save that is not valid Lua is refused by every reader, and no report is invented.
	bad := filepath.Join(dir, "B.lua")
	badStamp := writeSave(t, bad, `TigerQuartermasterDB={["install_id"]="install123456789abc",`)
	w2, _ := stableWatcher(t, bad)
	s, source, sourceErr, reports = readAll(t, w2, bad, badStamp)
	if s.read.err == nil || s.read.calendarErr == nil || sourceErr == nil || len(source.Observations) != 0 || reports != nil {
		t.Fatalf("a broken save: %v %v %v %v", s.read.err, s.read.calendarErr, sourceErr, reports)
	}
}

func TestAnOptOutKeepsTheReportsButNotTheOtherParts(t *testing.T) {
	path := filepath.Join(t.TempDir(), "A.lua")
	stamp := writeSave(t, path, syntheticSave(1, goodOrders, `["diagnostics_disabled"]=true,`))
	w, _ := stableWatcher(t, path)
	s, source, _, reports := readAll(t, w, path, stamp)
	if len(reports) != 0 || len(s.read.outbox.Commands) != 1 || len(s.read.calendar.Commands) != 1 || len(source.Observations) != 1 {
		t.Fatalf("an opt-out only stops the reports: %d %+v", len(reports), s.read)
	}
}

func TestAChangedSaveIsNeverServedFromThePass(t *testing.T) {
	path := filepath.Join(t.TempDir(), "A.lua")
	stamp := writeSave(t, path, syntheticSave(1, goodOrders, ""))
	w, _ := stableWatcher(t, path)
	if _, err := w.load(path, stamp, false); err != nil {
		t.Fatal(err)
	}
	writeSave(t, path, syntheticSave(2, goodOrders, ""))
	if _, err := w.load(path, stamp, false); !errors.Is(err, errSaveChanged) {
		t.Fatalf("a save that moved after it was read must not be used: %v", err)
	}
	if _, err := w.load(path, stamp, true); !errors.Is(err, errSaveChanged) {
		t.Fatalf("a save that moved is not read as it was sampled: %v", err)
	}
	reports := w.reports(map[string]config.FileSignature{path: stamp})
	if _, ok := reports(path, stamp.Size, stamp.MTimeNS); ok {
		t.Fatal("the reporter must forget a save that is not as sampled")
	}
	if _, ok := reports(path, stamp.Size+1, stamp.MTimeNS); ok {
		t.Fatal("the reporter must not read a save with another stamp")
	}
	if _, ok := reports(path+"x", stamp.Size, stamp.MTimeNS); ok {
		t.Fatal("the reporter must not read a save that is not stable")
	}
}

func TestAPassKeepsNothingAfterItEnds(t *testing.T) {
	path := filepath.Join(t.TempDir(), "A.lua")
	stamp := writeSave(t, path, syntheticSave(1, goodOrders, ""))
	w, _ := stableWatcher(t, path)
	readAll(t, w, path, stamp)
	if len(w.saves) != 1 {
		t.Fatal("the pass has not read the save")
	}
	w.sample()
	if w.saves != nil {
		t.Fatal("a sample starts a new pass")
	}
	readAll(t, w, path, stamp)
	w.endPass()
	if w.saves != nil {
		t.Fatal("endPass keeps results")
	}
}

func TestReadSizedRefusesAShortOrALongFile(t *testing.T) {
	for name, tc := range map[string]struct {
		content string
		size    int64
		want    error
	}{
		"exact":           {"abcd", 4, nil},
		"empty":           {"", 0, nil},
		"truncated":       {"abc", 4, errSaveChanged},
		"empty now":       {"", 1, errSaveChanged},
		"grew":            {"abcde", 4, errSaveChanged},
		"grew from empty": {"a", 0, errSaveChanged},
	} {
		raw, err := readSized(strings.NewReader(tc.content), tc.size)
		if !errors.Is(err, tc.want) || (err == nil && string(raw) != tc.content) {
			t.Errorf("%s: %q %v", name, raw, err)
		}
	}
}

func TestReadSizedRequiresEOF(t *testing.T) {
	failure := errors.New("read failed")
	input := io.MultiReader(strings.NewReader("abcd"), iotest.ErrReader(failure))
	if raw, err := readSized(input, 4); raw != nil || !errors.Is(err, failure) {
		t.Fatalf("expected the final read error, got %q %v", raw, err)
	}
}

func TestHashExactGuards(t *testing.T) {
	var scratch []byte
	for name, tc := range map[string]struct {
		content string
		size    int64
		wantErr error
	}{
		"exact":           {"abcd", 4, nil},
		"empty":           {"", 0, nil},
		"truncated":       {"abc", 4, errSaveChanged},
		"empty now":       {"", 1, errSaveChanged},
		"grew":            {"abcde", 4, errSaveChanged},
		"grew from empty": {"a", 0, errSaveChanged},
	} {
		sum, err := config.HashExact(strings.NewReader(tc.content), tc.size, &scratch, errSaveChanged)
		if !errors.Is(err, tc.wantErr) {
			t.Errorf("%s: err=%v want=%v", name, err, tc.wantErr)
		}
		if err == nil && sum != sha256.Sum256([]byte(tc.content)) {
			t.Errorf("%s: digest mismatch", name)
		}
	}
	failure := errors.New("read failed")
	input := io.MultiReader(strings.NewReader("abcd"), iotest.ErrReader(failure))
	if _, err := config.HashExact(input, 4, &scratch, errSaveChanged); !errors.Is(err, failure) {
		t.Fatalf("expected final read error, got %v", err)
	}
}

func TestReadSaveGuards(t *testing.T) {
	path := filepath.Join(t.TempDir(), "A.lua")
	stamp := writeSave(t, path, "TigerQuartermasterDB={}")
	if raw, err := readSave(path, stamp); err != nil || string(raw) != "TigerQuartermasterDB={}" {
		t.Fatalf("stable read: %q %v", raw, err)
	}
	moved := stamp
	moved.Size++
	if _, err := readSave(path, moved); !errors.Is(err, errSaveChanged) {
		t.Fatalf("a stamp that is not the file: %v", err)
	}
	large := filepath.Join(t.TempDir(), "large.lua")
	f, err := os.Create(large)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(lua.MaxSource + 1); err != nil {
		t.Skip("no sparse files here")
	}
	f.Close()
	largeStamp, _ := sourceSignature(large)
	if _, err := readSave(large, largeStamp); err == nil || errors.Is(err, errSaveChanged) {
		t.Fatalf("a save above the bound is too large, not changed: %v", err)
	}
}

// TestPassAllocationsStayNearTheFileSize bounds the bytes that one pass allocates for a save that all four readers need.
// The same pass allocated about 35 times the file size when each reader read and decoded the file on its own.
func TestPassAllocationsStayNearTheFileSize(t *testing.T) {
	path := filepath.Join(t.TempDir(), "A.lua")
	stamp := writeSave(t, path, syntheticSave(10000, goodOrders, ""))
	w, _ := stableWatcher(t, path)
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	readAll(t, w, path, stamp)
	runtime.ReadMemStats(&after)
	used := after.TotalAlloc - before.TotalAlloc
	if limit := 4 * uint64(stamp.Size); used > limit {
		t.Fatalf("one pass allocated %d bytes for a %d byte save, above %d", used, stamp.Size, limit)
	}
}

func BenchmarkSavePass(b *testing.B) {
	for _, rows := range []int{100, 10000} {
		path := filepath.Join(b.TempDir(), "A.lua")
		stamp := writeSave(b, path, syntheticSave(rows, goodOrders, ""))
		b.Run(fmt.Sprintf("rows%d/separate", rows), func(b *testing.B) {
			b.ReportAllocs()
			b.SetBytes(stamp.Size)
			for b.Loop() {
				separatePass(b, path, stamp)
			}
		})
		b.Run(fmt.Sprintf("rows%d/shared", rows), func(b *testing.B) {
			b.ReportAllocs()
			b.SetBytes(stamp.Size)
			for b.Loop() {
				w := &watcher{}
				readAll(b, w, path, stamp)
				// The autoBind check of the same pass.
				if _, err := w.load(path, stamp, false); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

// separatePass is the pass as it was before the readers shared one read: the order count, the craft pass, the reporter and
// the identity check each read the file and parsed it.
func separatePass(b testing.TB, path string, stamp config.FileSignature) {
	read := func() []byte {
		raw, err := readSave(path, stamp)
		if err != nil {
			b.Fatal(err)
		}
		return raw
	}
	raw := read()
	if _, err := orders.Read(raw); err != nil {
		b.Fatal(err)
	}
	if _, err := calendar.Read(raw); err != nil {
		b.Fatal(err)
	}
	if _, err := membercraft.Read(read()); err != nil {
		b.Fatal(err)
	}
	if _, err := diagnostics.Read(read()); err != nil {
		b.Fatal(err)
	}
	if _, err := orders.Read(read()); err != nil {
		b.Fatal(err)
	}
}

func TestRenamedZeroSignatureSave(t *testing.T) {
	path := filepath.Join(t.TempDir(), "new.lua")
	writeSave(t, path, "")
	epoch := time.Unix(0, 0)
	if err := os.Chtimes(path, epoch, epoch); err != nil {
		t.Fatal(err)
	}
	w, stable := stableWatcher(t, path)
	if stamp, ok := stable[path]; !ok || stamp != (config.FileSignature{}) {
		t.Fatal("the empty save at the Unix epoch was not stable")
	}
	w.identitySeen = map[string]config.FileSignature{"old.lua": {}}
	w.identityAnswers = map[string]identityAnswer{}
	ordersState := config.OrdersState{Binding: &config.Binding{Auto: true}}
	if _, err := (&Installer{}).autoBind(t.Context(), nil, w, &ordersState, stable, time.Now(), false); err != nil {
		t.Fatal(err)
	}
	if ordersState.Binding != nil {
		t.Error("the installer kept the binding of the missing save")
	}
	state := config.InstallerState{Sources: map[string]config.InstallerSource{"old.lua": {}}}
	if _, _, problem := w.collect(&state, stable, time.Now(), false); problem != "saved_variables_invalid" {
		t.Errorf("the installer skipped the empty save, got problem %q", problem)
	}
}
