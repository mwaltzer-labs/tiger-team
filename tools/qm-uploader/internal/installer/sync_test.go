package installer

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/app"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/membercraft"
	"tigerteam.gg/qm-uploader/internal/shortcut"
	"tigerteam.gg/qm-uploader/internal/wow"
)

type craftServer struct {
	mu          sync.Mutex
	url         string
	requests    []api.CraftRequest
	status      int
	failRequest int
	lost        bool
	result      string
	tag         string
	newBuild    bool
	binary      []byte
	// The talent route: the requests, the status of a refusal, and the reason of a rejection.
	talents      []api.RowsRequest
	talentStatus int
	talentReason string
	// talentRetryAfter is the Retry-After header of a refusal, in seconds.
	talentRetryAfter string
	// The gear route: the requests, the status of a refusal, and the reason of a rejection.
	gear       []api.RowsRequest
	gearStatus int
	gearReason string
	onCraft    func(int)
	onTalent   func(int)
}

func (s *craftServer) edit(fn func(*craftServer)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	fn(s)
}

func (s *craftServer) sent() []api.CraftRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.requests)
}

func replyRows(w http.ResponseWriter, req api.RowsRequest, reason string) {
	results := []map[string]any{}
	for idx := range req.Observations {
		result := map[string]any{"index": idx, "status": "applied"}
		if reason != "" {
			result["status"], result["reason"] = "rejected", reason
		}
		results = append(results, result)
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"results": results})
}

func startCraftServer(t *testing.T) *craftServer {
	t.Helper()
	s := &craftServer{tag: "first-tag", binary: []byte("new stable process")}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/addon/raider-latest", func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		defer s.mu.Unlock()
		reply := map[string]any{"addon": map[string]string{"version": "0.8.0"}}
		if s.newBuild {
			reply["installer"] = map[string]any{"version": "0.5.0", "linux-amd64": api.Asset{
				Path: "/downloads/installer", SHA256: hexSum(s.binary), Size: int64(len(s.binary)),
			}}
		}
		_ = json.NewEncoder(w).Encode(reply)
	})
	mux.HandleFunc("/downloads/installer", func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		defer s.mu.Unlock()
		_, _ = w.Write(s.binary)
	})
	decodeJSON := func(r *http.Request, out any) error {
		body := io.Reader(r.Body)
		if r.Header.Get("Content-Encoding") == "gzip" {
			gr, err := gzip.NewReader(r.Body)
			if err != nil {
				return err
			}
			defer gr.Close()
			body = gr
		}
		return json.NewDecoder(body).Decode(out)
	}
	mux.HandleFunc("/api/addon/crafts/sync", func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		defer s.mu.Unlock()
		var req api.CraftRequest
		if r.Method != "POST" || !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") ||
			decodeJSON(r, &req) != nil || req.Operations == nil {
			t.Error("invalid request from the watcher")
		}
		s.requests = append(s.requests, req)
		if s.onCraft != nil {
			s.onCraft(len(s.requests))
		}
		if s.lost {
			s.lost = false
			conn, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			_ = conn.Close()
			return
		}
		if len(s.requests) == s.failRequest {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if s.status != 0 {
			body := `{"error":"test_refusal"}`
			if s.status == 429 {
				w.Header().Set("Retry-After", "42")
			} else if s.status == http.StatusServiceUnavailable {
				body = `{"error":"retryable"}`
			}
			w.WriteHeader(s.status)
			_, _ = io.WriteString(w, body)
			return
		}
		results := []map[string]any{}
		for idx := range req.Operations {
			result := map[string]any{"index": idx, "status": "duplicate"}
			if s.result != "" {
				result["status"] = "rejected"
				result["reason"] = s.result
			}
			results = append(results, result)
		}
		changed := req.KnownETag != s.tag
		reply := map[string]any{"etag": s.tag, "changed": changed, "results": results}
		if changed {
			reply["crafts"] = json.RawMessage(`{"v":1,"complete":true,"dictionary":[],"rows":[]}`)
		}
		_ = json.NewEncoder(w).Encode(reply)
	})
	mux.HandleFunc("/api/addon/talents/sync", func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		defer s.mu.Unlock()
		var req api.RowsRequest
		if r.Method != "POST" || !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") || decodeJSON(r, &req) != nil {
			t.Error("invalid talent request from the watcher")
		}
		s.talents = append(s.talents, req)
		if s.onTalent != nil {
			s.onTalent(len(s.talents))
		}
		if s.talentStatus != 0 {
			if s.talentRetryAfter != "" {
				w.Header().Set("Retry-After", s.talentRetryAfter)
			}
			w.WriteHeader(s.talentStatus)
			return
		}
		replyRows(w, req, s.talentReason)
	})
	mux.HandleFunc("/api/addon/gear/sync", func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		defer s.mu.Unlock()
		var req api.RowsRequest
		if r.Method != "POST" || !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") || decodeJSON(r, &req) != nil {
			t.Error("invalid gear request from the watcher")
		}
		s.gear = append(s.gear, req)
		if s.gearStatus != 0 {
			w.WriteHeader(s.gearStatus)
			return
		}
		replyRows(w, req, s.gearReason)
	})
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	s.url = server.URL
	return s
}

func craftPC(t *testing.T, s *craftServer) (*Installer, []string) {
	t.Helper()
	root := realTempDir(t)
	clients := []string{filepath.Join(root, "_classic_beta_"), filepath.Join(root, "_second_")}
	for _, path := range clients {
		writeTestFile(t, filepath.Join(wow.AddonDir(path), "TigerQuartermaster.toc"), "## Interface: 16001\n## Version: 0.8.0\n")
	}
	store := &config.Store{Dir: filepath.Join(t.TempDir(), "config")}
	saveKey(t, store, testKey, root)
	return &Installer{
		Store: store, WoWPath: root, Out: io.Discard,
		NewClient: func(token string) (*api.Client, error) { return api.New(s.url, token, "test") },
		Shortcut:  shortcut.Target{GOOS: "linux", Home: t.TempDir(), Getenv: func(string) string { return "" }},
	}, clients
}

// realTempDir is a temporary folder without links in its path. The installer
// resolves the links of a WoW folder, so a test that compares a client path
// with a path of the installer needs the same form. On macOS the system
// temporary folder is a link.
func realTempDir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

func writeTestFile(t *testing.T, path, data string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
}

func saveKey(t *testing.T, store *config.Store, key, path string) {
	t.Helper()
	if err := store.SaveInstaller(config.InstallerConfig{UpdateKey: key, WoWPath: path}); err != nil {
		t.Fatal(err)
	}
}

func savedFile(client, account string) string {
	return filepath.Join(client, "WTF", "Account", account, "SavedVariables", "TigerQuartermaster.lua")
}

func sourceFor(owner, account string, share, withdraw bool) string {
	key := strings.ToLower(owner) + "-forever"
	event := fmt.Sprintf(`["character"]=%q,["profession"]="tailoring",["op"]="book",["source"]="self",
		["scanned_at"]=1795651200,["hash"]="12345678",["recipes"]={{["recipe_name"]="Craft record"}}`,
		owner+"-Forever")
	removal := ""
	if withdraw {
		removal = fmt.Sprintf(`["withdrawals"]={["forever:tiger team"]={["tailoring"]={
			["character"]=%q,["profession"]="tailoring",["op"]="remove",["scanned_at"]=1795651200,["hash"]="ffffffff",
		}}},`, owner+"-Forever")
	}
	return fmt.Sprintf(`TigerQuartermasterDB={["install_id"]=%q,["guild_sync"]={["v"]=1,["guild"]="Tiger Team",["members"]={[%q]=true}},["crafts"]={["v"]=1,
		["guilds"]={["forever:tiger team"]={[%q]={["tailoring"]={["book"]={%s}}}}},
		["own"]={[%q]={["share_crafts"]=%t,%s
			["shared"]={["forever:tiger team"]={["tailoring"]=1795651200}},
			["scans"]={[%q]={["tailoring"]={["book"]={%s}}}},
		}}
	}}`, "valid-install-"+account, key, key, event, key, share, removal, key, event)
}

func withReagents(save string) string {
	save = strings.Replace(save, `["crafts"]={["v"]=1,`,
		`["crafts"]={["v"]=1,["reagents"]={[18405]={{["item_id"]=14048,["name"]="Test bolt",["count"]=12},{["name"]="Test thread",["count"]=2}}},`, 1)
	return strings.ReplaceAll(save, `["recipe_name"]="Craft record"`, `["recipe_name"]="Craft record",["recipe_id"]=18405`)
}

func setupWatcher() *watcher {
	return &watcher{badSaves: map[string]config.FileSignature{}}
}

func step(t *testing.T, i *Installer, w *watcher, at time.Time) {
	t.Helper()
	if restart, err := i.watchStep(context.Background(), w, at); err != nil || restart {
		t.Fatalf("watch step: restart %t err %v", restart, err)
	}
}

func TestWatcherCoalescesAccountsAndChecksEveryDestination(t *testing.T) {
	server := startCraftServer(t)
	i, clients := craftPC(t, server)
	w := setupWatcher()
	now := time.Unix(1795651210, 0)
	writeTestFile(t, savedFile(clients[0], "one"), sourceFor("Alder", "one", true, false))
	writeTestFile(t, savedFile(clients[0], "two"), sourceFor("Cedar", "two", false, false))
	writeTestFile(t, savedFile(clients[1], "three"), sourceFor("Birch", "three", false, true))
	out := filepath.Join(wow.AddonDir(clients[0]), craftDataFile)
	writeTestFile(t, out, "-- package placeholder\n")

	step(t, i, w, now)
	if len(server.sent()) != 1 || len(server.sent()[0].Operations) != 0 || server.sent()[0].KnownETag != "" {
		t.Fatalf("startup used an unstable save or a placeholder tag: %v", server.sent())
	}
	step(t, i, w, now.Add(sampleEvery))
	last := server.sent()[1].Operations
	if len(last) != 2 || !strings.Contains(string(last[0]), `"op":"remove","character":"Birch"`) ||
		!strings.Contains(string(last[1]), `"op":"book","character":"Alder"`) {
		t.Fatalf("second request: %s", last)
	}
	state := i.Store.LoadInstallerState()
	if len(state.Sources) != 3 || len(state.Destinations) != 2 {
		t.Fatalf("client or account state missing: %+v", state)
	}
	data, err := os.ReadFile(filepath.Join(i.Store.Dir, "installer-state.json"))
	if err != nil || strings.Contains(string(data), "Craft record") || strings.Contains(string(data), "recipes") ||
		strings.Contains(string(data), testKey) {
		t.Fatal("installer state exposes saved content or the key")
	}

	original, err := os.Stat(out)
	if err != nil {
		t.Fatal(err)
	}
	step(t, i, w, now.Add(2*sampleEvery))
	if len(server.sent()) != 2 {
		t.Fatal("idle stat tick made an HTTP request")
	}
	step(t, i, w, now.Add(20*time.Minute))
	info, err := os.Stat(out)
	if err != nil || info.ModTime() != original.ModTime() || !os.SameFile(info, original) ||
		len(server.sent()[2].Operations) != 0 || server.sent()[2].KnownETag != server.tag {
		t.Fatal("idle refresh sent uploads or replaced the output")
	}

	other := filepath.Join(wow.AddonDir(clients[1]), craftDataFile)
	if err := os.Remove(other); err != nil {
		t.Fatal(err)
	}
	step(t, i, w, now.Add(20*time.Minute+sampleEvery))
	if !exists(other) || server.sent()[3].KnownETag != "" {
		t.Fatal("a missing destination did not get an unconditional fetch")
	}
	// Replace with the same length and modification time. The file ID still changes.
	replacement := out + ".replacement"
	writeTestFile(t, replacement, strings.Repeat("-", int(original.Size())))
	if err := os.Chtimes(replacement, original.ModTime(), original.ModTime()); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(replacement, out); err != nil {
		t.Fatal(err)
	}
	step(t, i, w, now.Add(20*time.Minute+2*sampleEvery))
	if len(server.sent()) != 5 || server.sent()[4].KnownETag != "" {
		t.Fatal("an external replacement did not force a download")
	}
}

func TestWatcherPersists429AndSuspends401AcrossRestarts(t *testing.T) {
	s := startCraftServer(t)
	i, _ := craftPC(t, s)
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	s.edit(func(s *craftServer) { s.status = 429 })
	if _, err := i.watchStep(context.Background(), w, now); err == nil || len(s.sent()) != 1 {
		t.Fatal("429 must end the attempt")
	}
	state := i.Store.LoadInstallerState()
	if state.RetryAt.Sub(now) < 42*time.Second || state.RetryAt.Sub(now) > 43*time.Second || state.LastError != "too_many_requests" {
		t.Fatalf("retry state %+v", state)
	}
	w = setupWatcher()
	step(t, i, w, now.Add(41*time.Second))
	if len(s.sent()) != 1 {
		t.Fatal("restart bypassed Retry-After")
	}
	s.edit(func(s *craftServer) { s.status = 401 })
	if _, err := i.watchStep(context.Background(), w, state.RetryAt.Add(time.Second)); !api.IsRevoked(err) {
		t.Fatalf("expected key rejection, got %v", err)
	}
	s.edit(func(s *craftServer) { s.status = 0 })
	w = setupWatcher()
	step(t, i, w, now.Add(time.Hour))
	if len(s.sent()) != 2 || !i.Store.LoadInstallerState().Suspended {
		t.Fatal("a restart ignored suspension")
	}
	var status strings.Builder
	i.Out = &status
	i.Status()
	if !strings.Contains(status.String(), "qm-installer install") || strings.Contains(status.String(), testKey) {
		t.Fatal("status must explain how to replace a refused key without printing it")
	}
	saveKey(t, i.Store, otherKey, i.WoWPath)
	step(t, i, w, now.Add(time.Hour+sampleEvery))
	if len(s.sent()) != 3 || i.Store.LoadInstallerState().Suspended {
		t.Fatal("the replacement key did not resume sync")
	}
}

func checkCraftOperation(t *testing.T, request api.CraftRequest, want string) {
	t.Helper()
	if len(request.Operations) != 1 {
		t.Fatalf("expected one craft operation, got %d", len(request.Operations))
	}
	var actual, expected map[string]any
	if err := json.Unmarshal(request.Operations[0], &actual); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(want), &expected); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(actual, expected) {
		t.Fatalf("got craft operation %s, want %s", request.Operations[0], want)
	}
}

func TestLostReplyRetriesOnlyCurrentConsent(t *testing.T) {
	const (
		wantBook   = `{"op":"book","character":"Alder","profession":"tailoring","scanned_at":1795651200,"hash":"12345678","recipes":[{"recipe_name":"Craft record","recipe_id":18405,"reagents":[{"item_id":14048,"name":"Test bolt","count":12},{"name":"Test thread","count":2}]}]}`
		wantRemove = `{"op":"remove","character":"Alder","profession":"tailoring","scanned_at":1795651200,"hash":"ffffffff"}`
	)
	cases := []struct {
		name        string
		fail503     bool
		keepConsent bool
	}{
		{name: "lost-reply/keep-consent", keepConsent: true},
		{name: "lost-reply/withdraw"},
		{name: "reagent-503/keep-consent", fail503: true, keepConsent: true},
		{name: "reagent-503/withdraw", fail503: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := startCraftServer(t)
			i, clients := craftPC(t, s)
			file := savedFile(clients[0], "owner")
			writeTestFile(t, file, withReagents(sourceFor("Alder", "owner", true, false)))
			now := time.Unix(1795651210, 0)
			w := setupWatcher()
			step(t, i, w, now)
			s.edit(func(s *craftServer) {
				if tc.fail503 {
					s.status = http.StatusServiceUnavailable
				} else {
					s.lost = true
				}
			})
			_, err := i.watchStep(context.Background(), w, now.Add(sampleEvery))
			sent := s.sent()
			if err == nil || len(sent) != 2 {
				t.Fatalf("failed upload must make one attempt with the reagent book: err=%v sent=%v", err, sent)
			}
			checkCraftOperation(t, sent[1], wantBook)
			wantErr, wantTag := "sync_failed", "first-tag"
			if tc.fail503 {
				var refusal *api.Error
				if !errors.As(err, &refusal) || refusal.Status != http.StatusServiceUnavailable || refusal.Code != "retryable" {
					t.Fatalf("expected 503 retryable error, got %v", err)
				}
				wantErr, wantTag = "retryable", "after-book-tag"
				// Advance the tag to match a server that saved the book before its reagent write failed.
				s.edit(func(s *craftServer) { s.status, s.tag = 0, wantTag })
			}
			state := i.Store.LoadInstallerState()
			if state.LastError != wantErr || state.Failures != 1 || state.RetryAt.Before(now.Add(sampleEvery+15*time.Second)) ||
				state.Sources[file].Signature != (config.FileSignature{}) || len(state.Sources[file].Observations) != 0 {
				t.Fatalf("unexpected failure state: %+v", state)
			}
			rawState, readErr := os.ReadFile(filepath.Join(i.Store.Dir, "installer-state.json"))
			if readErr != nil || strings.Contains(string(rawState), "Test bolt") || strings.Contains(string(rawState), "Test thread") {
				t.Fatalf("installer state read failed or leaked reagents: %v", readErr)
			}
			if !tc.keepConsent {
				writeTestFile(t, file, withReagents(sourceFor("Alder", "owner", false, true)))
			}
			retry := state.RetryAt
			step(t, i, setupWatcher(), retry.Add(-time.Second))
			if len(s.sent()) != 2 {
				t.Fatalf("restart retried before RetryAt: %d requests", len(s.sent()))
			}
			w = setupWatcher()
			step(t, i, w, retry)
			step(t, i, w, retry.Add(sampleEvery))
			step(t, i, w, retry.Add(2*sampleEvery))
			sent = s.sent()
			if len(sent) != 4 || len(sent[2].Operations) != 0 || sent[2].KnownETag != "first-tag" ||
				sent[3].KnownETag != wantTag {
				t.Fatalf("retry behavior: %v", sent)
			}
			wantOp, wantSlot := wantBook, "alder-forever\ttailoring\tbook"
			if !tc.keepConsent {
				wantOp, wantSlot = wantRemove, "alder-forever\ttailoring\tremove"
			}
			checkCraftOperation(t, sent[3], wantOp)
			state = i.Store.LoadInstallerState()
			ob, settled := state.Sources[file].Observations[wantSlot]
			if state.LastError != "" || state.Failures != 0 || !state.RetryAt.IsZero() ||
				state.Sources[file].Signature == (config.FileSignature{}) ||
				len(state.Sources[file].Observations) != 1 || !settled || ob.Reason != "" || !ob.RetryAt.IsZero() {
				t.Fatalf("unexpected settled state: %+v", state)
			}
			for _, client := range clients {
				if got := state.Destinations[wow.AddonDir(client)].ETag; got != wantTag {
					t.Fatalf("destination %s tag=%q, want %q", client, got, wantTag)
				}
			}
			info, statErr := os.Stat(file)
			if statErr != nil {
				t.Fatal(statErr)
			}
			bumped := info.ModTime().Add(2 * time.Second)
			if err := os.Chtimes(file, bumped, bumped); err != nil {
				t.Fatal(err)
			}
			step(t, i, w, retry.Add(3*sampleEvery))
			step(t, i, w, retry.Add(4*sampleEvery))
			sent = s.sent()
			if len(sent) != 5 || len(sent[4].Operations) != 0 || sent[4].KnownETag != wantTag {
				t.Fatalf("unchanged save was uploaded again after duplicate settlement: %v", sent)
			}
		})
	}
}

func TestWatcherKeepsGoodStateThroughTornSaveAndFailedDestination(t *testing.T) {
	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	file := savedFile(clients[0], "owner")
	writeTestFile(t, file, sourceFor("Alder", "owner", true, false))
	badOut := filepath.Join(wow.AddonDir(clients[1]), craftDataFile)
	if err := os.Mkdir(badOut, 0o700); err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	if _, err := i.watchStep(context.Background(), w, now); err == nil {
		t.Fatal("expected destination write error")
	}
	state := i.Store.LoadInstallerState()
	if state.Destinations[wow.AddonDir(clients[0])].ETag != s.tag || state.Destinations[wow.AddonDir(clients[1])].ETag != "" {
		t.Fatal("a broken destination erased a successful acknowledgement or received one")
	}
	writeTestFile(t, file, "TigerQuartermasterDB={")
	step(t, i, w, now.Add(sampleEvery))
	step(t, i, w, now.Add(2*sampleEvery))
	if len(s.sent()) != 1 || i.Store.LoadInstallerState().Sources[file].Signature.MTimeNS != 0 {
		t.Fatalf("torn save was delivered: %v", s.sent())
	}
	if err := os.Remove(badOut); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, file, sourceFor("Alder", "owner", true, false))
	retry := state.Destinations[wow.AddonDir(clients[1])].RetryAt.Add(time.Second)
	step(t, i, w, retry)
	step(t, i, w, retry.Add(sampleEvery))
	if len(s.sent()) != 3 || s.sent()[1].KnownETag != "" || len(s.sent()[2].Operations) != 1 ||
		i.Store.LoadInstallerState().Destinations[wow.AddonDir(clients[1])].ETag != s.tag {
		t.Fatalf("retry did not restore destinations and upload the finished save: %v", s.sent())
	}
}

func TestOwnershipRetryInterval(t *testing.T) {
	received := time.Date(2026, 9, 18, 23, 45, 16, 123, time.UTC)
	want := received.Add(30 * time.Minute)
	for _, reason := range []string{"not_owned", "unregistered"} {
		if got := replyRetryAt(reason, received); !got.Equal(want) {
			t.Errorf("%s retry delay = %v, want 30 minutes", reason, got.Sub(received))
		}
	}
}

func TestWatcherRetriesOwnershipAndSuppressesConflicts(t *testing.T) {
	for _, reason := range []string{"not_owned", "unregistered", "observation_conflict", "invalid_content"} {
		t.Run(reason, func(t *testing.T) {
			s := startCraftServer(t)
			i, clients := craftPC(t, s)
			writeTestFile(t, savedFile(clients[0], "owner"), sourceFor("Alder", "owner", true, false))
			now := time.Unix(1795651210, 0)
			w := setupWatcher()
			step(t, i, w, now)
			s.edit(func(s *craftServer) { s.result = reason })
			step(t, i, w, now.Add(sampleEvery))
			if i.Store.LoadInstallerState().LastError != reason {
				t.Fatal("the reason was lost")
			}
			w = setupWatcher()
			step(t, i, w, now.Add(20*time.Minute))
			step(t, i, w, now.Add(20*time.Minute+sampleEvery))
			if len(s.sent()) != 3 || len(s.sent()[2].Operations) != 0 {
				t.Fatal("restart immediately retried a rejected observation")
			}
			s.edit(func(s *craftServer) { s.result = "" })
			step(t, i, w, now.Add(40*time.Minute))
			want := 0
			if reason == "not_owned" || reason == "unregistered" {
				want = 1
			}
			if len(s.sent()[3].Operations) != want {
				t.Fatalf("unexpected later retry: %v", s.sent()[3])
			}
		})
	}
}

func TestPartialBatchFailurePreservesDeliveredObservations(t *testing.T) {
	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	for index := range 17 {
		owner := fmt.Sprintf("Crafter%c", 'A'+index)
		account := fmt.Sprintf("account-%02d", index)
		writeTestFile(t, savedFile(clients[0], account), sourceFor(owner, account, true, false))
	}
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	s.edit(func(s *craftServer) { s.failRequest = 3 })
	if _, err := i.watchStep(context.Background(), w, now.Add(sampleEvery)); err == nil ||
		len(s.sent()) != 3 || len(s.sent()[1].Operations) != 16 || len(s.sent()[2].Operations) != 1 {
		t.Fatal("expected a successful batch followed by a failed batch")
	}
	retry := i.Store.LoadInstallerState().RetryAt
	w = setupWatcher()
	step(t, i, w, retry)
	step(t, i, w, retry.Add(sampleEvery))
	if len(s.sent()) != 5 || len(s.sent()[3].Operations) != 0 || len(s.sent()[4].Operations) != 1 ||
		string(s.sent()[4].Operations[0]) != string(s.sent()[2].Operations[0]) {
		t.Fatal("restart did not retry exactly the failed observation")
	}
}

func TestWatcherFindsFirstSaveForKnownAccount(t *testing.T) {
	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	file := savedFile(clients[0], "owner")
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1795651210, 0)
	w := setupWatcher()
	step(t, i, w, now)
	writeTestFile(t, file, sourceFor("Alder", "owner", true, false))
	step(t, i, w, now.Add(sampleEvery))
	if len(s.sent()) != 1 {
		t.Fatal("first sample should not be uploaded")
	}
	step(t, i, w, now.Add(2*sampleEvery))
	if len(s.sent()) != 2 || len(s.sent()[1].Operations) != 1 {
		t.Fatal("first save for a known account missed sync")
	}
}

func TestRequestBatchesRespectEncodedLimits(t *testing.T) {
	escaped, err := json.Marshal(strings.Repeat("<", 13_000))
	if err != nil {
		t.Fatal(err)
	}
	items := make([]candidate, 40)
	for n := range items {
		items[n].Raw = escaped
	}
	batch := requestBatch("tag", items)
	encoded, _ := json.Marshal(batch)
	if len(batch.Operations) != 3 || len(encoded) > api.MaxCraftBody {
		t.Fatalf("escaped request has %d operations and %d bytes", len(batch.Operations), len(encoded))
	}
	for n := range items {
		items[n].Observation = membercraft.Observation{Raw: json.RawMessage(`{}`)}
	}
	if batch = requestBatch("", items); len(batch.Operations) != api.MaxCraftOperations {
		t.Fatal("operation count not bounded")
	}
}

func testControl(t *testing.T) app.Control {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return app.Control(ln.Addr().String())
}

func TestWatcherReleasesControlBeforeRestartingTheStableCopy(t *testing.T) {
	s := startCraftServer(t)
	i, _ := craftPC(t, s)
	s.edit(func(s *craftServer) { s.newBuild = true })
	i.Control = testControl(t)
	i.Platform, i.Version = "linux-amd64", "0.4.0"
	writeTestFile(t, shortcut.StableExe(i.Shortcut), "old stable process")
	var successor *app.Lock
	starts := 0
	i.Start = func(path string) error {
		starts++
		data, err := os.ReadFile(path)
		if err != nil || string(data) != string(s.binary) {
			return errors.New("the new stable process is missing")
		}
		var ok bool
		successor, ok = i.Control.Acquire(0)
		if !ok {
			return errors.New("the old watcher still holds the control port")
		}
		t.Cleanup(successor.Release)
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := i.Watch(ctx); err != nil || starts != 1 || !i.Control.Running() {
		t.Fatalf("restart: starts %d, err %v", starts, err)
	}
}

func TestPruneStateDropsRemovedClientsAndSources(t *testing.T) {
	oldDir := wow.AddonDir("/wow/old")
	newDir := wow.AddonDir("/wow/new")
	state := config.InstallerState{
		Destinations: map[string]config.InstallerDestination{
			oldDir: {RetryAt: time.Now().Add(-time.Minute)},
			newDir: {ETag: "c1-ok"},
		},
		Sources: map[string]config.InstallerSource{
			"/wow/old/SavedVariables/TigerQuartermaster.lua": {Observations: map[string]config.InstallerObservation{"k": {Reason: "invalid_content"}}},
			"/wow/new/SavedVariables/TigerQuartermaster.lua": {},
		},
	}
	pruneState(&state, []string{"/wow/new"}, []string{"/wow/new/SavedVariables/TigerQuartermaster.lua"})
	if _, ok := state.Destinations[oldDir]; ok {
		t.Fatal("stale destination was not pruned")
	}
	if _, ok := state.Sources["/wow/old/SavedVariables/TigerQuartermaster.lua"]; ok {
		t.Fatal("stale source was not pruned")
	}
	if state.Destinations[newDir].ETag != "c1-ok" {
		t.Fatal("active destination was lost")
	}
}
