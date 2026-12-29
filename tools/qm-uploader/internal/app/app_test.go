package app

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/wow"
)

const testToken = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

func zipBytes(t *testing.T, version string) []byte {
	t.Helper()

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)

	w, _ := zw.Create("TigerQuartermaster/TigerQuartermaster.toc")
	_, _ = w.Write([]byte("## Interface: 16001\n## Version: " + version + "\n"))
	_ = zw.Close()

	return buf.Bytes()
}

func sum(b []byte) string {
	s := sha256.Sum256(b)

	return hex.EncodeToString(s[:])
}

type fakeSite struct {
	addonVersion    string
	addonZip        []byte
	uploaderVersion string
	platform        string // the key of the uploader binary, "linux-amd64" when empty
	binary          []byte
	badHash         bool
	revoked         bool
	syncStatus      int
	syncCalls       atomic.Int32
	stateCalls      atomic.Int32
	downloads       atomic.Int32
}

func (f *fakeSite) handler(t *testing.T) http.Handler {
	mux := http.NewServeMux()

	auth := func(h http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if f.revoked || r.Header.Get("Authorization") != "Bearer "+testToken {
				w.WriteHeader(401)
				_, _ = w.Write([]byte(`{"error":"unauthorized"}`))

				return
			}

			h(w, r)
		}
	}

	mux.HandleFunc("/api/addon/latest", auth(func(w http.ResponseWriter, r *http.Request) {
		addonHash, binHash := sum(f.addonZip), sum(f.binary)

		if f.badHash {
			addonHash, binHash = strings.Repeat("0", 64), strings.Repeat("0", 64)
		}

		_ = json.NewEncoder(w).Encode(map[string]any{
			"addon": map[string]any{"version": f.addonVersion, "sha256": addonHash, "size": len(f.addonZip), "path": "/downloads/addon.zip"},
			"uploader": map[string]any{"version": f.uploaderVersion,
				f.platformKey(): map[string]any{"sha256": binHash, "size": len(f.binary), "path": "/downloads/uploader"}},
		})
	}))
	mux.HandleFunc("/downloads/addon.zip", auth(func(w http.ResponseWriter, r *http.Request) { f.downloads.Add(1); _, _ = w.Write(f.addonZip) }))
	mux.HandleFunc("/downloads/uploader", auth(func(w http.ResponseWriter, r *http.Request) { f.downloads.Add(1); _, _ = w.Write(f.binary) }))
	mux.HandleFunc("/api/addon/sync", auth(func(w http.ResponseWriter, r *http.Request) {
		f.syncCalls.Add(1)
		if f.syncStatus != 0 {
			w.WriteHeader(f.syncStatus)
			return
		}

		var body struct {
			Events []struct{ Seq int64 } `json:"events"`
		}

		_ = json.NewDecoder(r.Body).Decode(&body)

		acked := int64(0)
		for _, e := range body.Events {
			acked = max(acked, e.Seq)
		}

		_, _ = fmt.Fprintf(w, `{"acked_seq":%d,"state":{"schema":1,"acked_seq":%d,"guild":"Tiger Team"}}`, acked, acked)
	}))
	mux.HandleFunc("/api/addon/state", auth(func(w http.ResponseWriter, r *http.Request) {
		f.stateCalls.Add(1)
		_, _ = w.Write([]byte(`{"acked_seq":0,"state":{"schema":1,"acked_seq":0,"guild":"Tiger Team"}}`))
	}))

	return mux
}

func (f *fakeSite) platformKey() string {
	if f.platform == "" {
		return "linux-amd64"
	}

	return f.platform
}

type rig struct {
	app    *App
	site   *fakeSite
	cfg    config.Config
	client string
	exe    string
}

func newRig(t *testing.T, site *fakeSite) *rig {
	t.Helper()

	srv := httptest.NewServer(site.handler(t))
	t.Cleanup(srv.Close)

	store, err := config.Open(filepath.Join(t.TempDir(), "cfg"))
	if err != nil {
		t.Fatal(err)
	}

	client := filepath.Join(t.TempDir(), "_classic_beta_")
	_ = os.MkdirAll(filepath.Join(client, "Interface", "AddOns"), 0o755)

	exe := filepath.Join(t.TempDir(), "qm-uploader")
	_ = os.WriteFile(exe, []byte("old binary"), 0o755)

	cfg := config.Config{Token: testToken, Member: "Alder", InstallName: "pc", WoWPath: client, APIBase: srv.URL}
	_ = store.SaveConfig(cfg)

	a := &App{Store: store, Log: store.NewLog(), Version: "0.1.0", GOOS: "linux", GOARCH: "amd64", Exe: exe,
		Env: wow.Env{GOOS: "linux", Home: t.TempDir(), Getenv: func(string) string { return "" }}, Poll: 10 * time.Millisecond, Refresh: time.Hour}

	return &rig{app: a, site: site, cfg: cfg, client: client, exe: exe}
}

func addonVersion(t *testing.T, r *rig) string {
	data, err := os.ReadFile(filepath.Join(r.client, "Interface", "AddOns", "TigerQuartermaster", "TigerQuartermaster.toc"))
	if err != nil {
		return ""
	}

	return strings.TrimSpace(strings.TrimPrefix(strings.Split(strings.Split(string(data), "## Version:")[1], "\n")[0], " "))
}

func TestCheckUpdatesInstallsMissingAddon(t *testing.T) {
	site := &fakeSite{addonVersion: "0.3.0", addonZip: zipBytes(t, "0.3.0"), uploaderVersion: "0.1.0", binary: []byte("new binary")}
	r := newRig(t, site)
	c, _ := r.app.NewClientFor(r.cfg)

	restart, err := r.app.CheckUpdates(context.Background(), c, r.cfg)

	if err != nil || restart || addonVersion(t, r) != "0.3.0" {
		t.Fatalf("restart=%v err=%v version=%q", restart, err, addonVersion(t, r))
	}

	// The same version again downloads nothing.
	before := site.downloads.Load()

	if _, err := r.app.CheckUpdates(context.Background(), c, r.cfg); err != nil || site.downloads.Load() != before {
		t.Fatalf("same version must do nothing: err=%v downloads %d -> %d", err, before, site.downloads.Load())
	}
}

func TestCheckUpdatesHashMismatchKeepsOldAddonAndBinary(t *testing.T) {
	site := &fakeSite{addonVersion: "0.4.0", addonZip: zipBytes(t, "0.4.0"), uploaderVersion: "0.2.0", binary: []byte("new binary"), badHash: true}
	r := newRig(t, site)

	_ = os.MkdirAll(filepath.Join(r.client, "Interface", "AddOns", "TigerQuartermaster"), 0o755)
	_ = os.WriteFile(filepath.Join(r.client, "Interface", "AddOns", "TigerQuartermaster", "TigerQuartermaster.toc"), []byte("## Version: 0.3.0\n"), 0o644)

	c, _ := r.app.NewClientFor(r.cfg)
	restart, err := r.app.CheckUpdates(context.Background(), c, r.cfg)

	if err == nil || restart {
		t.Fatalf("a hash mismatch must fail: restart=%v err=%v", restart, err)
	}

	if addonVersion(t, r) != "0.3.0" {
		t.Fatalf("old addon changed to %q", addonVersion(t, r))
	}

	if data, _ := os.ReadFile(r.exe); string(data) != "old binary" {
		t.Fatal("the program must not change after a hash mismatch")
	}
}

func TestSelfUpdateWritesChecksAndSwapsBinary(t *testing.T) {
	site := &fakeSite{addonVersion: "0.3.0", addonZip: zipBytes(t, "0.3.0"), uploaderVersion: "0.2.0", binary: []byte("new binary")}
	r := newRig(t, site)
	c, _ := r.app.NewClientFor(r.cfg)

	restart, err := r.app.CheckUpdates(context.Background(), c, r.cfg)

	if err != nil || !restart {
		t.Fatalf("restart=%v err=%v", restart, err)
	}

	if data, _ := os.ReadFile(r.exe); string(data) != "new binary" {
		t.Fatalf("binary not replaced: %q", data)
	}

	if info, _ := os.Stat(r.exe); info.Mode().Perm()&0o100 == 0 {
		t.Fatal("new binary must be executable")
	}

	if addonVersion(t, r) != "0.3.0" {
		t.Fatal("the addon update must still happen")
	}
}

func TestNoSelfUpdateForSameOrDevVersion(t *testing.T) {
	site := &fakeSite{addonVersion: "0.3.0", addonZip: zipBytes(t, "0.3.0"), uploaderVersion: "0.1.0", binary: []byte("new binary")}
	r := newRig(t, site)
	c, _ := r.app.NewClientFor(r.cfg)

	if restart, err := r.app.CheckUpdates(context.Background(), c, r.cfg); err != nil || restart {
		t.Fatalf("same version: restart=%v err=%v", restart, err)
	}

	r.app.Version = "dev"
	site.uploaderVersion = "9.9.9"

	if restart, _ := r.app.CheckUpdates(context.Background(), c, r.cfg); restart {
		t.Fatal("a dev build must not update itself")
	}

	r.app.Version = "0.1.0"
	r.app.GOOS, r.app.GOARCH = "plan9", "mips"

	if restart, _ := r.app.CheckUpdates(context.Background(), c, r.cfg); restart {
		t.Fatal("no binary for this OS means no update")
	}
}

func TestSelfUpdateOnlyForANewerVersionOfThisSystem(t *testing.T) {
	site := &fakeSite{addonVersion: "0.4.0", addonZip: zipBytes(t, "0.4.0"), uploaderVersion: "0.3.0", binary: []byte("new binary")}
	r := newRig(t, site)
	c, _ := r.app.NewClientFor(r.cfg)

	// The server's build is older than this program: no downgrade.
	r.app.Version = "0.4.0"

	if restart, err := r.app.CheckUpdates(context.Background(), c, r.cfg); err != nil || restart {
		t.Fatalf("an older latest version: restart=%v err=%v", restart, err)
	}

	if data, _ := os.ReadFile(r.exe); string(data) != "old binary" {
		t.Fatal("the program must not change to an older version")
	}

	// The same binary is for this system only: a Mac reads its own key.
	r.app.Version = "0.2.0"
	r.app.GOOS, r.app.GOARCH = "darwin", "arm64"

	if restart, _ := r.app.CheckUpdates(context.Background(), c, r.cfg); restart {
		t.Fatal("the fake site has a binary for linux only")
	}
}

func TestSelfUpdateOnWindowsLeavesTheOldProgramForTheNextStart(t *testing.T) {
	site := &fakeSite{addonVersion: "0.4.0", addonZip: zipBytes(t, "0.4.0"), uploaderVersion: "0.2.0", platform: "windows-amd64", binary: []byte("new windows program")}
	r := newRig(t, site)
	r.app.GOOS = "windows"
	r.app.Exe = r.exe + ".exe"
	_ = os.Rename(r.exe, r.app.Exe)
	c, _ := r.app.NewClientFor(r.cfg)

	if restart, err := r.app.CheckUpdates(context.Background(), c, r.cfg); err != nil || !restart {
		t.Fatalf("restart=%v err=%v", restart, err)
	}

	// On Windows the running file cannot be deleted, so the old one waits until the next start removes it.
	if old, _ := os.ReadFile(r.app.Exe + ".old"); string(old) != "old binary" {
		t.Fatalf("old program not kept as .old: %q", old)
	}

	if data, _ := os.ReadFile(r.app.Exe); string(data) != "new windows program" {
		t.Fatalf("new program not in place: %q", data)
	}
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()

	for i := 0; i < 300; i++ {
		if ok() {
			return
		}

		time.Sleep(10 * time.Millisecond)
	}

	t.Fatalf("timed out waiting for %s", what)
}

func writeSV(t *testing.T, r *rig, seqs ...int) string {
	t.Helper()

	var b strings.Builder
	b.WriteString("TigerQuartermasterDB = {\n[\"install_id\"] = \"q8f3k2abcdefghij\",\n[\"acked_seq\"] = 0,\n[\"outbox\"] = {\n")

	for _, s := range seqs {
		fmt.Fprintf(&b, "{ [\"seq\"] = %d, [\"kind\"] = \"roster\", [\"at\"] = 1795651200, [\"members\"] = {}, },\n", s)
	}

	b.WriteString("},\n}\n")

	path := filepath.Join(r.client, "WTF", "Account", "ACC", "SavedVariables", "TigerQuartermaster.lua")
	_ = os.MkdirAll(filepath.Dir(path), 0o755)

	if err := os.WriteFile(path, []byte(b.String()), 0o644); err != nil {
		t.Fatal(err)
	}

	return path
}

func TestRunInstallsSyncsAndFollowsFileChanges(t *testing.T) {
	site := &fakeSite{addonVersion: "0.3.0", addonZip: zipBytes(t, "0.3.0"), uploaderVersion: "0.1.0", binary: []byte("b")}
	r := newRig(t, site)
	writeSV(t, r, 1, 2)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)

	go func() { done <- r.app.Run(ctx) }()

	dataPath := filepath.Join(r.client, "Interface", "AddOns", "TigerQuartermaster", "Data.lua")

	waitFor(t, "first sync and Data.lua", func() bool {
		_, err := os.Stat(dataPath)
		return err == nil && site.syncCalls.Load() == 1 && !r.app.Store.LoadState().LastSync.IsZero()
	})

	if st := r.app.Store.LoadState(); st.Acked["q8f3k2abcdefghij"] != 2 || st.LastError != "" || st.LastSyncEvents != 2 {
		t.Fatalf("state: %+v", st)
	}

	path := writeSV(t, r, 1, 2, 3, 4)
	future := time.Now().Add(time.Hour)
	_ = os.Chtimes(path, future, future)

	waitFor(t, "second sync after the file changed", func() bool { return site.syncCalls.Load() == 2 })

	time.Sleep(100 * time.Millisecond)

	if site.syncCalls.Load() != 2 {
		t.Fatalf("an unchanged file must not sync again: %d calls", site.syncCalls.Load())
	}

	cancel()

	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestTickWaitsForRefreshAfterARefusal(t *testing.T) {
	for _, status := range []int{401, 400} {
		site := &fakeSite{syncStatus: status}
		r := newRig(t, site)
		writeSV(t, r, 1)
		rs := &runState{synced: map[string]fileSig{}}
		now := time.Now()
		fullTick(t, r, rs, now)
		for _, elapsed := range []time.Duration{3 * time.Second, time.Hour} {
			r.app.Now = func() time.Time { return now.Add(elapsed) }
			if err := r.app.tick(t.Context(), rs, time.Hour); err != nil {
				t.Fatal(err)
			}
			want := int32(1)
			if elapsed == time.Hour {
				want = 2
			}
			if got := site.syncCalls.Load(); got != want {
				t.Errorf("status %d after %v: %d attempts, want %d", status, elapsed, got, want)
			}
		}
	}
}

func TestTickKeepsUpdateFailureAfterGoodSync(t *testing.T) {
	site := &fakeSite{uploaderVersion: "0.2.0", binary: []byte("new binary"), badHash: true}
	r := newRig(t, site)
	writeSV(t, r, 1)
	if err := os.MkdirAll(filepath.Join(r.client, "Interface", "AddOns", "TigerQuartermaster"), 0o755); err != nil {
		t.Fatal(err)
	}
	rs := &runState{synced: map[string]fileSig{}}
	fullTick(t, r, rs, time.Now())
	st := r.app.Store.LoadState()
	if st.LastSync.IsZero() || !strings.Contains(st.LastError, "uploader download failed") {
		t.Fatalf("sync %v, error %q", st.LastSync, st.LastError)
	}
}

func TestRunWithRevokedTokenRecordsHelpfulError(t *testing.T) {
	site := &fakeSite{addonVersion: "0.3.0", addonZip: zipBytes(t, "0.3.0"), uploaderVersion: "0.1.0", binary: []byte("b"), revoked: true}
	r := newRig(t, site)
	writeSV(t, r, 1)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)

	go func() { done <- r.app.Run(ctx) }()

	waitFor(t, "revoked error", func() bool { return strings.Contains(r.app.Store.LoadState().LastError, "qm-uploader link") })
	notice, err := os.ReadFile(filepath.Join(r.app.Store.Dir, config.OfficerNotice))
	if err != nil || !strings.Contains(string(notice), "qm-uploader link") || strings.Contains(string(notice), testToken) {
		t.Fatal("missing safe re-link instructions")
	}

	cancel()
	<-done
	var status bytes.Buffer
	r.app.Status(&status, true)
	if !strings.Contains(status.String(), "qm-installer install") || !strings.Contains(string(notice), "qm-installer install") {
		t.Fatal("a former officer has no recovery command")
	}

	if _, err := os.Stat(filepath.Join(r.client, "Interface", "AddOns", "TigerQuartermaster", "Data.lua")); err == nil {
		t.Fatal("Data.lua must not be written with a revoked token")
	}

	if st := r.app.Store.LoadState(); !st.LastSync.IsZero() {
		t.Fatal("a refused sync must not count as a sync")
	}
}

func TestRunRestartsAfterSelfUpdate(t *testing.T) {
	site := &fakeSite{addonVersion: "0.3.0", addonZip: zipBytes(t, "0.3.0"), uploaderVersion: "0.2.0", binary: []byte("new binary")}
	r := newRig(t, site)

	err := r.app.Run(context.Background())

	if err != ErrRestart {
		t.Fatalf("want ErrRestart, got %v", err)
	}
}

func TestStatusNeverPrintsToken(t *testing.T) {
	site := &fakeSite{addonVersion: "0.3.0", addonZip: zipBytes(t, "0.3.0"), uploaderVersion: "0.1.0", binary: []byte("b")}
	r := newRig(t, site)
	c, _ := r.app.NewClientFor(r.cfg)

	_, _ = r.app.CheckUpdates(context.Background(), c, r.cfg)
	r.app.MarkSynced(3, nil)

	var out bytes.Buffer

	r.app.Status(&out, true)
	text := out.String()

	for _, want := range []string{"Alder", "Addon:        0.3.0 installed (latest: 0.3.0)", "Uploader:     0.1.0", "3 events sent", "Running:      yes"} {
		if !strings.Contains(text, want) {
			t.Errorf("status lacks %q:\n%s", want, text)
		}
	}

	if strings.Contains(text, testToken) {
		t.Fatal("status printed the token")
	}
}

func TestBackoffGrowsAndStops(t *testing.T) {
	if backoff(1) != 15*time.Second || backoff(2) != 30*time.Second || backoff(20) != maxBackoff {
		t.Fatalf("%v %v %v", backoff(1), backoff(2), backoff(20))
	}
}

func TestSetupWithCodeLinksOnceAndInstallsAddon(t *testing.T) {
	site := &fakeSite{addonVersion: "0.3.0", addonZip: zipBytes(t, "0.3.0"), uploaderVersion: "0.1.0", binary: []byte("b")}

	var linkCalls atomic.Int32

	mux := http.NewServeMux()
	inner := site.handler(t)

	mux.HandleFunc("/api/addon/link", func(w http.ResponseWriter, r *http.Request) {
		linkCalls.Add(1)

		var body map[string]string

		_ = json.NewDecoder(r.Body).Decode(&body)

		if body["code"] != "ABCD-1234" {
			w.WriteHeader(400)
			_, _ = w.Write([]byte(`{"error":"bad_code"}`))

			return
		}

		_, _ = w.Write([]byte(`{"token":"` + testToken + `","member":"Alder"}`))
	})
	mux.Handle("/", inner)

	srv := httptest.NewServer(mux)
	defer srv.Close()

	store, _ := config.Open(filepath.Join(t.TempDir(), "cfg"))
	home := t.TempDir()
	client := filepath.Join(home, "Games", "world-of-warcraft", "_classic_beta_")
	_ = os.MkdirAll(filepath.Join(client, "Interface", "AddOns"), 0o755)

	a := &App{Store: store, Log: store.NewLog(), Version: "0.1.0", GOOS: "linux", GOARCH: "amd64", Exe: filepath.Join(t.TempDir(), "x"),
		Env:       wow.Env{GOOS: "linux", Home: home, Getenv: func(string) string { return "" }},
		NewClient: func(cfg config.Config) (*api.Client, error) { return newTestClient(srv.URL, cfg.Token) }}

	var out bytes.Buffer

	in := newReader("ABCD-1234\n")

	if err := a.Setup(context.Background(), in, &out, SetupOptions{NoStart: true, Code: "WRONG"}); err != nil {
		t.Fatalf("%v\n%s", err, out.String())
	}

	cfg, err := store.LoadConfig()
	if err != nil || cfg.Token != testToken || cfg.WoWPath != client || cfg.Member != "Alder" {
		t.Fatalf("%+v %v", cfg, err)
	}

	if linkCalls.Load() != 2 {
		t.Fatalf("a bad code is asked again: %d calls", linkCalls.Load())
	}

	if !strings.Contains(out.String(), "Addon 0.3.0 installed") || strings.Contains(out.String(), testToken) {
		t.Fatalf("output:\n%s", out.String())
	}

	// A second run asks for nothing.
	out.Reset()

	if err := a.Setup(context.Background(), newReader(""), &out, SetupOptions{NoStart: true}); err != nil || linkCalls.Load() != 2 {
		t.Fatalf("second setup: %v calls=%d\n%s", err, linkCalls.Load(), out.String())
	}
}

func TestRunRenamesAnOldStartAtLoginEntryAndAddsNone(t *testing.T) {
	site := &fakeSite{addonVersion: "0.3.0", addonZip: zipBytes(t, "0.3.0"), uploaderVersion: "0.2.0", binary: []byte("new binary")}
	r := newRig(t, site)
	r.app.GOOS = "linux"
	entry := filepath.Join(r.app.Env.Home, ".config", "autostart", "tiger-quartermaster-uploader.desktop")

	_ = r.app.Run(context.Background())
	if _, err := os.Stat(entry); !os.IsNotExist(err) {
		t.Fatalf("run made a start at login entry: %v", err)
	}

	if err := os.MkdirAll(filepath.Dir(entry), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entry, []byte("[Desktop Entry]\nName=Tiger Team Quartermaster uploader\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_ = r.app.Run(context.Background())

	if data, _ := os.ReadFile(entry); string(data) != "[Desktop Entry]\nName=Tiger Team uploader\n" {
		t.Fatalf("entry:\n%s", data)
	}
}

func TestTickWritesTheRecapForTheOfficerUploader(t *testing.T) {
	site := &fakeSite{addonVersion: "0.3.0", addonZip: zipBytes(t, "0.3.0"), uploaderVersion: "0.1.0", binary: []byte("b")}
	r := newRig(t, site)

	addon := filepath.Join(r.client, "Interface", "AddOns", "TigerQuartermaster")
	logs := filepath.Join(r.client, "Logs")

	for _, dir := range []string{addon, logs} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	log := "12/6/2026 20:00:00.000-5  ENCOUNTER_START,1,\"Gluth\",9,10,533\n" +
		"12/6/2026 20:00:10.000-5  ENCOUNTER_END,1,\"Gluth\",9,10,1,10000\n"

	if err := os.WriteFile(filepath.Join(logs, "WoWCombatLog.txt"), []byte(log), 0o644); err != nil {
		t.Fatal(err)
	}

	now := time.Now()
	r.app.Now = func() time.Time { return now }

	// Not a full refresh and no file change, so the tick has nothing to upload and returns early.
	rs := &runState{prev: map[string]fileSig{}, synced: map[string]fileSig{}, nextFull: now.Add(time.Hour)}

	if err := r.app.tick(context.Background(), rs, time.Hour); err != nil {
		t.Fatal(err)
	}

	data, err := os.ReadFile(filepath.Join(addon, "RecapData.lua"))

	if err != nil || !strings.Contains(string(data), `"Gluth"`) || !strings.Contains(string(data), "TigerQuartermasterRecapData") {
		t.Fatalf("RecapData.lua: %v\n%s", err, data)
	}

	if st := r.app.Store.LoadState(); st.LastError != "" {
		t.Fatalf("the recap set an error: %q", st.LastError)
	}

	if site.syncCalls.Load() != 0 {
		t.Fatal("the recap must not start an upload")
	}
}

func TestTickReusesClientAndETagsAcrossPollingCycles(t *testing.T) {
	var latestHits, latestNotMod atomic.Int32
	var createdClients atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/addon/latest":
			latestHits.Add(1)
			const etag = `"manifest-v1"`
			if r.Header.Get("If-None-Match") == etag {
				latestNotMod.Add(1)
				w.Header().Set("ETag", etag)
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("ETag", etag)
			_, _ = w.Write([]byte(`{"addon":{"version":"0.3.0","url":"/downloads/addon.zip","sha256":"` + strings.Repeat("a", 64) + `"},"uploader":{"version":"0.1.0"}}`))
		case "/api/addon/state":
			w.Header().Set("ETag", `"state-v1"`)
			if r.Header.Get("If-None-Match") == `"state-v1"` {
				w.WriteHeader(http.StatusNotModified)
				return
			}
			_, _ = w.Write([]byte(`{"acked_seq":0,"state":{"schema":2,"acked":{}}}`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	store, err := config.Open(filepath.Join(t.TempDir(), "cfg"))
	if err != nil {
		t.Fatal(err)
	}
	clientDir := filepath.Join(t.TempDir(), "_classic_beta_")
	addonDir := filepath.Join(clientDir, "Interface", "AddOns", "TigerQuartermaster")
	if err := os.MkdirAll(addonDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(addonDir, "TigerQuartermaster.toc"), []byte("## Version: 0.3.0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{APIBase: srv.URL, Token: testToken, Member: "Alder", WoWPath: clientDir}
	if err := store.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}

	now := time.Now()
	a := &App{
		Store: store, Log: store.NewLog(), Version: "0.1.0", GOOS: "linux", GOARCH: "amd64",
		Exe: filepath.Join(t.TempDir(), "qm"), Now: func() time.Time { return now },
		NewClient: func(c config.Config) (*api.Client, error) {
			createdClients.Add(1)
			return newTestClient(srv.URL, c.Token)
		},
	}

	rs := &runState{prev: map[string]fileSig{}, synced: map[string]fileSig{}, nextFull: now}
	if err := a.tick(context.Background(), rs, time.Minute); err != nil {
		t.Fatal(err)
	}
	now = now.Add(2 * time.Minute)
	if err := a.tick(context.Background(), rs, time.Minute); err != nil {
		t.Fatal(err)
	}

	if createdClients.Load() != 1 {
		t.Fatalf("expected 1 reused client across polling cycles, got %d", createdClients.Load())
	}
	if latestHits.Load() != 2 || latestNotMod.Load() != 1 {
		t.Fatalf("expected second manifest poll to send ETag and receive 304: hits=%d notMod=%d", latestHits.Load(), latestNotMod.Load())
	}

	// Changing token replaces the cached client.
	cfg.Token = "new-token-value"
	if err := store.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	now = now.Add(2 * time.Minute)
	if err := a.tick(context.Background(), rs, time.Minute); err != nil {
		t.Fatal(err)
	}
	if createdClients.Load() != 2 {
		t.Fatalf("expected new client after token change, got %d", createdClients.Load())
	}
}

func TestTickWaitsForAStableZeroSignatureSave(t *testing.T) {
	r := newRig(t, &fakeSite{})
	path := writeSV(t, r)
	if err := os.Truncate(path, 0); err != nil {
		t.Fatal(err)
	}
	epoch := time.Unix(0, 0)
	if err := os.Chtimes(path, epoch, epoch); err != nil {
		t.Fatal(err)
	}
	rs := &runState{synced: map[string]fileSig{"old.lua": {}}, nextFull: time.Now().Add(time.Hour)}
	for poll := 1; poll <= 2; poll++ {
		if err := r.app.tick(t.Context(), rs, time.Hour); err != nil {
			t.Fatal(err)
		}
		problem := r.app.Store.LoadState().LastError
		if poll == 1 && problem != "" {
			t.Fatalf("the first poll read an unstable save: %s", problem)
		}
		if poll == 2 && !strings.Contains(problem, "TigerQuartermasterDB is missing") {
			t.Fatalf("the second poll skipped the empty save, got error %q", problem)
		}
	}
}

func TestSyncFilesContinuesPastDamagedOlderAccount(t *testing.T) {
	site := &fakeSite{addonVersion: "0.3.0", addonZip: zipBytes(t, "0.3.0"), uploaderVersion: "0.1.0", binary: []byte("b")}
	r := newRig(t, site)
	if err := os.MkdirAll(filepath.Join(r.client, "Interface", "AddOns", "TigerQuartermaster"), 0o755); err != nil {
		t.Fatal(err)
	}

	older := filepath.Join(r.client, "WTF", "Account", "DAMAGED_ACC", "SavedVariables", "TigerQuartermaster.lua")
	newer := filepath.Join(r.client, "WTF", "Account", "HEALTHY_ACC", "SavedVariables", "TigerQuartermaster.lua")
	for _, p := range []string{older, newer} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	if err := os.WriteFile(older, []byte(`TigerQuartermasterDB = { ["install_id"] = "broken`), 0o644); err != nil {
		t.Fatal(err)
	}
	healthy := "TigerQuartermasterDB = {\n[\"install_id\"] = \"healthyacc000001\",\n[\"acked_seq\"] = 0,\n[\"outbox\"] = {\n" +
		"{ [\"seq\"] = 1, [\"kind\"] = \"roster\", [\"at\"] = 1795651200, [\"members\"] = {}, },\n" +
		"{ [\"seq\"] = 2, [\"kind\"] = \"roster\", [\"at\"] = 1795651260, [\"members\"] = {}, },\n" +
		"},\n}\n"
	if err := os.WriteFile(newer, []byte(healthy), 0o644); err != nil {
		t.Fatal(err)
	}

	past := time.Now().Add(-time.Hour)
	_ = os.Chtimes(older, past, past)

	c, err := r.app.NewClientFor(r.cfg)
	if err != nil {
		t.Fatal(err)
	}

	sent, err := r.app.SyncFiles(context.Background(), c, r.cfg, []string{older, newer})
	if err == nil || !strings.Contains(err.Error(), "DAMAGED_ACC") {
		t.Fatalf("expected aggregate error naming DAMAGED_ACC, got %v", err)
	}
	if sent != 2 || site.syncCalls.Load() != 1 {
		t.Fatalf("expected healthy account to sync 2 events despite older damaged save, got sent=%d calls=%d", sent, site.syncCalls.Load())
	}
	if _, statErr := os.Stat(filepath.Join(r.client, "Interface", "AddOns", "TigerQuartermaster", "Data.lua")); statErr != nil {
		t.Fatalf("expected Data.lua to be written from healthy account: %v", statErr)
	}
}

func TestTickReportsSequenceGapInsteadOfCleanSync(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/addon/latest":
			_, _ = w.Write([]byte(`{"addon":{"version":"","sha256":"","size":0,"path":""},"uploader":{"version":"0.1.0"}}`))
		case "/api/addon/sync":
			var body struct {
				Events []struct{ Seq int64 } `json:"events"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			acked := int64(0)
			for _, e := range body.Events {
				if e.Seq == acked+1 {
					acked = e.Seq
				}
			}
			_, _ = fmt.Fprintf(w, `{"acked_seq":%d,"state":{"schema":2,"acked":{"q8f3k2abcdefghij":%d},"guild":"Tiger Team"}}`, acked, acked)
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(srv.Close)

	store, err := config.Open(filepath.Join(t.TempDir(), "cfg"))
	if err != nil {
		t.Fatal(err)
	}
	client := filepath.Join(t.TempDir(), "_classic_beta_")
	if err := os.MkdirAll(filepath.Join(client, "Interface", "AddOns", "TigerQuartermaster"), 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{Token: testToken, Member: "Alder", InstallName: "pc", WoWPath: client, APIBase: srv.URL}
	if err := store.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	a := &App{Store: store, Log: store.NewLog(), Version: "0.1.0", GOOS: "linux", GOARCH: "amd64", Exe: filepath.Join(t.TempDir(), "qm")}
	r := &rig{app: a, cfg: cfg, client: client}
	writeSV(t, r, 2, 3)

	rs := &runState{synced: map[string]fileSig{}}
	fullTick(t, r, rs, time.Now())

	st := store.LoadState()
	if !st.LastSync.IsZero() {
		t.Fatalf("sequence gap must not record a clean LastSync: %+v", st)
	}
	if st.LastError == "" {
		t.Fatalf("sequence gap must record LastError: %+v", st)
	}
}

func TestMemberPassSharesTheInstallerLockAndSavesDoNotDelayRefresh(t *testing.T) {
	r := newRig(t, macSite(t))
	rs := &runState{synced: map[string]fileSig{}}
	now := time.Now()
	checks := 0
	r.app.MemberPass = func(ctx context.Context, path string, _ time.Time, _ bool) error {
		checks++
		if path != r.client {
			t.Fatal("wrong WoW folder")
		}
		short, cancel := context.WithTimeout(ctx, 5*time.Millisecond)
		defer cancel()
		if release, err := r.app.Store.LockInstaller(short); err == nil {
			release()
			t.Fatal("another watcher could write during sync")
		}
		return nil
	}
	fullTick(t, r, rs, now)
	due := rs.nextFull
	writeSV(t, r, 1)
	for n := range 2 {
		r.app.Now = func() time.Time { return now.Add(time.Duration(n+1) * time.Second) }
		if err := r.app.tick(t.Context(), rs, time.Hour); err != nil {
			t.Fatal(err)
		}
	}
	if checks != 3 || !rs.nextFull.Equal(due) || r.site.syncCalls.Load() != 1 {
		t.Fatal("a save postponed the refresh or the member pass did not run")
	}
}

func TestFailedUploaderRestartLeavesRecoveryInstructions(t *testing.T) {
	r := newRig(t, macSite(t))
	r.app.GOOS = "darwin"
	r.app.Launchctl = func(...string) error { return errors.New("start failed") }
	if err := r.app.Relaunch(r.exe); err == nil {
		t.Fatal("restart failed without an error")
	}
	if !strings.Contains(r.app.Store.LoadState().LastError, "qm-uploader install") {
		t.Fatal("restart failure has no recovery steps")
	}
	notice, err := os.ReadFile(filepath.Join(r.app.Store.Dir, config.OfficerNotice))
	if err != nil || !strings.Contains(string(notice), "qm-uploader install") {
		t.Fatal("the restart notice has no command")
	}
}

func TestUploaderKeepsTheLinkedMemberFolderUntilWithdrawal(t *testing.T) {
	r := newRig(t, macSite(t))
	if err := r.app.Store.SaveInstaller(config.InstallerConfig{WithUploader: true, WoWPath: r.client, UpdateKey: "member"}); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(t.TempDir(), "_classic_beta_")
	if err := os.MkdirAll(filepath.Join(other, "Interface"), 0755); err != nil {
		t.Fatal(err)
	}
	err := r.app.Setup(t.Context(), newReader(""), &bytes.Buffer{}, SetupOptions{WoWPath: other, NoStart: true})
	if err == nil || !strings.Contains(err.Error(), "member forget") {
		t.Fatal("the officer changed folders before withdrawal")
	}
	if cfg, err := r.app.Store.LoadConfig(); err != nil || cfg.WoWPath != r.client {
		t.Fatal("officer folder changed")
	}
}

func TestShutdownKeepsTheLastSyncStatus(t *testing.T) {
	r := newRig(t, macSite(t))
	r.app.RecordSyncFailure(fmt.Errorf("upload: %w", context.Canceled))
	if r.app.Store.LoadState().LastError != "" {
		t.Error("shutdown recorded a sync failure")
	}
	if _, err := os.Stat(filepath.Join(r.app.Store.Dir, config.OfficerNotice)); !errors.Is(err, os.ErrNotExist) {
		t.Error("shutdown wrote an officer notice")
	}
}
