package installer

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/app"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/shortcut"
	"tigerteam.gg/qm-uploader/internal/wow"
)

func TestUploaderMemberLinkUsesBrowserAndDoesNotInstallASecondProgram(t *testing.T) {
	s := newSite(t, "ready")
	p := newPC(t, s)
	i := p.installer
	i.Control = testControl(t)
	cfg := config.Config{Token: "officer", InstallName: "pc", WoWPath: p.client}
	if _, err := config.Open(i.Store.Dir); err != nil {
		t.Fatal(err)
	}
	if err := i.Store.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	if err := i.LinkUploader(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	saved, err := i.Store.LoadInstaller()
	if err != nil || !saved.WithUploader || saved.UpdateKey != testKey || len(p.opened) != 1 || s.auth["start"] != "" || s.downloads.Load() != 0 || exists(p.stable) {
		t.Fatal("the browser link must save only the member key and folder")
	}
	if _, err := i.watchStep(t.Context(), setupWatcher(), time.Now()); !errors.Is(err, errUploaderOwnsSync) {
		t.Fatal("standalone watcher still owns this folder")
	}
	if err := i.Forget(t.Context()); err != nil || s.forgets.Load() != 1 {
		t.Fatalf("forgot member link: %v", err)
	}
	if _, err := i.Store.LoadInstaller(); !errors.Is(err, config.ErrNoKey) {
		t.Fatal("the key remains after forget")
	}
}

func TestUploaderUsesTheMemberKeyForOneClientAndWithdrawsOn401(t *testing.T) {
	p := newAutoPass(t, "Alder")
	i, client := p.i, p.clients[0]
	i.Control = testControl(t)
	cfg := config.Config{WoWPath: client, Token: "officer"}
	p.save("owner", "valid-install-owner", "Alder")
	writeTestFile(t, savedFile(client, "talents"), talentSave("Alder", 1795651200, 1, 31))
	writeTestFile(t, savedFile(client, "gear"), gearSave("Alder", 1795651200, 0))
	writeTestFile(t, savedFile(client, "craft"), sourceFor("Alder", "craft", true, false))
	s := startCraftServer(t)
	scriptCalendar(t, p.s)
	proxy := func(base string) http.Handler {
		target, err := url.Parse(base)
		if err != nil {
			t.Fatal(err)
		}
		return httputil.NewSingleHostReverseProxy(target)
	}
	scans, orders := proxy(s.url), proxy(p.s.url)
	updates := newSite(t)
	updates.version = "0.9.0"
	updates.zip = addonZip(t, updates.version)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+testKey {
			t.Error("incorrect member credential")
			w.WriteHeader(401)
			return
		}
		switch path := r.URL.Path; {
		case path == "/api/addon/raider-latest", strings.HasPrefix(path, "/downloads/"):
			updates.srv.Config.Handler.ServeHTTP(w, r)
		case path == "/api/addon/sync-bundle":
			http.NotFound(w, r)
		case path == "/api/addon/strategies":
			_, _ = w.Write([]byte(strategyBody(strategyRevision, "Kael")))
		case strings.HasPrefix(path, "/api/addon/orders"), path == "/api/addon/calendar":
			orders.ServeHTTP(w, r)
		case path == "/api/addon/crafts/sync", path == "/api/addon/gear/sync", path == "/api/addon/talents/sync":
			scans.ServeHTTP(w, r)
		default:
			t.Errorf("member pass duplicated an officer request to %s", path)
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	i.NewClient = func(key string) (*api.Client, error) { return api.New(server.URL, key, "test") }
	pass := i.UploaderPass()
	if err := pass(t.Context(), client, p.now, false); err != nil || len(s.sent()) != 0 {
		t.Fatal("used a standalone key without consent")
	}
	if err := i.Store.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	if err := i.LinkUploader(t.Context(), true); err != nil {
		t.Fatal(err)
	}
	if err := pass(t.Context(), t.TempDir(), p.now, false); err == nil || len(s.sent()) != 0 {
		t.Fatal("used a key for a different folder")
	}
	for n := range 3 {
		if err := pass(t.Context(), client, p.now.Add(time.Duration(n)*sampleEvery), false); err != nil {
			t.Fatal(err)
		}
	}
	if len(sentGear(s)) != 1 || len(sentTalents(s)) != 1 || len(allSentCraftOps(s)) != 1 {
		t.Fatal("missing or repeated scans")
	}
	requireCalendarFiles(t, client, "Deadmines", true)
	for _, name := range []string{craftDataFile, strategyDataFile} {
		if !exists(filepath.Join(wow.AddonDir(client), name)) {
			t.Fatalf("missing %s", name)
		}
	}
	p.requirePayload("member link")
	if updates.downloads.Load() != 0 {
		t.Fatal("member sync duplicated the officer update")
	}
	if err := pass(t.Context(), client, p.now.Add(time.Minute), true); err != nil || updates.downloads.Load() != 1 {
		t.Fatalf("active member missed the update after an officer refusal: %v", err)
	}
	if calendar, err := i.Store.LoadCalendarState(); err != nil || len(calendar.Snapshot) == 0 {
		t.Fatal("no calendar snapshot before the refusal")
	}
	s.edit(func(s *craftServer) { s.status = 401 })
	if err := pass(t.Context(), client, p.now.Add(time.Hour), false); !api.IsRevoked(err) {
		t.Fatalf("401: %v", err)
	}
	requireCalendarFiles(t, client, "Deadmines", false)
	requireInboxEmpty(t, p.inbox("owner"), "member 401")
	if calendar, err := i.Store.LoadCalendarState(); err != nil || len(calendar.Snapshot) != 0 {
		t.Fatal("the craft refusal left a private calendar snapshot")
	}
	notice, err := os.ReadFile(filepath.Join(i.Store.Dir, config.MemberNotice))
	if err != nil || !strings.Contains(string(notice), "qm-uploader member link") || strings.Contains(string(notice), testKey) {
		t.Fatal("no safe re-link notice")
	}
	if err := i.SyncUploaderLocked(t.Context(), client); err == nil || !strings.Contains(err.Error(), "qm-uploader member link") {
		t.Fatalf("manual retry: %v", err)
	}
}

func TestWatcherReportsRestartFailure(t *testing.T) {
	s := startCraftServer(t)
	i, _ := craftPC(t, s)
	s.edit(func(s *craftServer) { s.newBuild = true })
	i.Control = testControl(t)
	i.Platform, i.Version = "linux-amd64", "0.4.0"
	writeTestFile(t, shortcut.StableExe(i.Shortcut), "old")
	i.Start = func(string) error { return errors.New("cannot start") }
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if err := i.Watch(ctx); err == nil {
		t.Fatal("restart failure was ignored")
	}
	msg, err := os.ReadFile(filepath.Join(i.Store.Dir, config.MemberNotice))
	if err != nil || !strings.Contains(string(msg), "qm-installer update") {
		t.Fatal("missing restart instructions")
	}
}

func TestMemberUpdatesAddonAfterOfficerRefusal(t *testing.T) {
	s := newSite(t)
	s.installerVersion = "0.9.0"
	p := newPC(t, s)
	i := p.installer
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/addon/latest":
			w.WriteHeader(http.StatusUnauthorized)
		case "/api/addon/crafts/sync":
			cancel()
		default:
			s.srv.Config.Handler.ServeHTTP(w, r)
		}
	}))
	defer server.Close()
	i.NewClient = func(key string) (*api.Client, error) { return api.New(server.URL, key, "test") }
	if err := p.store.SaveInstaller(config.InstallerConfig{WithUploader: true, UpdateKey: testKey, WoWPath: p.client}); err != nil {
		t.Fatal(err)
	}
	if err := p.store.SaveConfig(config.Config{APIBase: server.URL, Token: "officer", WoWPath: p.client}); err != nil {
		t.Fatal(err)
	}
	a := app.App{Store: p.store, Log: p.store.NewLog(), Exe: p.exe, MemberPass: i.UploaderPass()}
	if err := a.Run(ctx); err != nil || ctx.Err() == context.DeadlineExceeded {
		t.Fatalf("member sync did not run after refusal: %v", err)
	}
	if p.installedVersion() != s.version || s.auth["download"] != "Bearer "+testKey || exists(p.stable) {
		t.Fatal("member sync must update only the addon with the member key")
	}
}

func TestEnableRefreshesMemberNotice(t *testing.T) {
	for _, suspended := range []string{"none", "craft", "orders"} {
		t.Run(suspended, func(t *testing.T) {
			p := newPC(t, newSite(t))
			i := p.installer
			i.Control = testControl(t)
			saveKey(t, p.store, testKey, p.client)
			cfg := config.Config{WoWPath: p.client, Token: "officer"}
			if err := p.store.SaveConfig(cfg); err != nil {
				t.Fatal(err)
			}
			craft := i.stateFor(testKey)
			craft.Suspended = suspended == "craft"
			if err := p.store.SaveInstallerState(craft); err != nil {
				t.Fatal(err)
			}
			orders := config.NewOrdersState(keyID(testKey))
			orders.Suspended = suspended == "orders"
			if err := p.store.SaveOrdersState(orders); err != nil {
				t.Fatal(err)
			}
			p.store.Notice(config.MemberNotice, "Run qm-installer install.")
			if err := i.LinkUploader(t.Context(), true); err != nil {
				t.Fatal(err)
			}
			msg, err := os.ReadFile(filepath.Join(p.store.Dir, config.MemberNotice))
			if suspended == "none" {
				if !errors.Is(err, os.ErrNotExist) {
					t.Fatal("enable kept a stale notice")
				}
			} else if err != nil || !strings.Contains(string(msg), "qm-uploader member link") {
				t.Fatal("enable did not update the recovery command")
			}
		})
	}
}

func TestUploaderOrderRecoveryCommands(t *testing.T) {
	p := newAutoPass(t)
	i := p.i
	if err := i.Store.SaveInstaller(config.InstallerConfig{WithUploader: true, UpdateKey: testKey, WoWPath: p.clients[0]}); err != nil {
		t.Fatal(err)
	}
	check := func(err error, command string) {
		t.Helper()
		if err == nil || !strings.Contains(err.Error(), command) || strings.Contains(err.Error(), "qm-installer") {
			t.Errorf("want %s in %v", command, err)
		}
	}
	check(i.ExportOrders(), "qm-uploader orders bind INSTALL_ID")
	state := config.NewOrdersState(keyID(testKey))
	state.Binding = &config.Binding{KeyID: state.KeyID, InstallID: "valid-install-owner", BindingID: "invalid"}
	if err := i.Store.SaveOrdersState(state); err != nil {
		t.Fatal(err)
	}
	check(i.ExportOrders(), "qm-uploader orders bind INSTALL_ID")
	craft := i.stateFor(testKey)
	craft.Suspended = true
	if err := i.Store.SaveInstallerState(craft); err != nil {
		t.Fatal(err)
	}
	check(i.ExportOrders(), "qm-uploader member link")
	check(i.BindOrders(t.Context(), "valid-install-owner"), "qm-uploader member link")
}

func TestMemberGrantCannotMoveToAnotherClient(t *testing.T) {
	p := newPC(t, newSite(t, "ready"))
	i := p.installer
	i.Control = testControl(t)
	saveKey(t, p.store, testKey, p.client)
	cfg := config.Config{WoWPath: p.client, Token: "officer", InstallName: "pc"}
	if err := p.store.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(t.TempDir(), "_classic_beta_")
	writeTestFile(t, filepath.Join(other, "Interface", "test"), "")
	i.OpenURL = func(string) error {
		next := cfg
		next.WoWPath = other
		if err := p.store.SaveConfig(next); err != nil {
			t.Fatal(err)
		}
		return nil
	}
	if err := i.LinkUploader(t.Context(), false); err == nil {
		t.Fatal("link ignored a folder change during grant")
	}
	if saved, err := p.store.LoadInstaller(); err != nil || saved.WithUploader || saved.WoWPath != p.client {
		t.Fatal("link changed the standalone settings")
	}
}
