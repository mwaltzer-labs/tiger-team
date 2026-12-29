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
	if err := i.LinkUploader(t.Context(), cfg, false); err != nil {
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
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+testKey {
			t.Error("incorrect member credential")
			w.WriteHeader(401)
			return
		}
		switch path := r.URL.Path; {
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
	if err := pass(t.Context(), client, p.now); err != nil || len(s.sent()) != 0 {
		t.Fatal("used a standalone key without consent")
	}
	if err := i.LinkUploader(t.Context(), cfg, true); err != nil {
		t.Fatal(err)
	}
	if err := pass(t.Context(), t.TempDir(), p.now); err == nil || len(s.sent()) != 0 {
		t.Fatal("used a key for a different folder")
	}
	for n := range 3 {
		if err := pass(t.Context(), client, p.now.Add(time.Duration(n)*sampleEvery)); err != nil {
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
	s.edit(func(s *craftServer) { s.status = 401 })
	if err := pass(t.Context(), client, p.now.Add(time.Hour)); !api.IsRevoked(err) {
		t.Fatalf("401: %v", err)
	}
	requireCalendarFiles(t, client, "Deadmines", false)
	requireInboxEmpty(t, p.inbox("owner"), "member 401")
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
