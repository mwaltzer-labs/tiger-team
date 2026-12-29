package installer

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

const testRoster = `,["guild_sync"]={["v"]=1,["guild"]="Tiger Team",["members"]={["alder-forever"]=true,["banker-forever"]=true}}`

const lockoutRow = `{["character_name"]="Alder",["shared"]=true,["lockouts"]={{["instance_name"]="Cave",["lockout_id"]="a-1",["reset_at"]=1795654800,["max_players"]=10,["killed_bosses"]={"Bear"},["private"]="local"}},["survival"]="local"}`

func lockoutSave(rows string) string {
	return strings.TrimSuffix(orderSave(calInstall, testBinding, true), "}") + testRoster + fmt.Sprintf(`,["lockouts"]={["v"]=1,["binding_id"]=%q,["queue"]={%s}}}`, testBinding, rows)
}

func TestLockoutMemberReceiptWithdrawalAndRevocation(t *testing.T) {
	i, clients, _, _, now := calendarPC(t)
	client := clients[0]
	i.ensureSlots(clients)
	path := savedFile(client, "owner")
	orders, err := i.ordersStateFor(testKey, now)
	if err != nil {
		t.Fatal(err)
	}
	read := func(row string) *watcher {
		writeTestFile(t, path, lockoutSave(row))
		w := setupWatcher()
		w.discover(clients)
		w.sample()
		stable := w.sample()
		counts, ok := w.installCounts(stable)
		if !ok {
			t.Fatal("unstable save")
		}
		_, w.bound, _ = w.readOutboxes(&orders, stable, counts)
		return w
	}
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/api/addon/lockouts" || r.Header.Get("Authorization") != "Bearer "+testKey {
			t.Error("wrong route or key")
			rw.WriteHeader(400)
			return
		}
		data, _ := io.ReadAll(r.Body)
		n := calls.Add(1)
		want := `{"character_name":"Alder","lockouts":[{"instance_name":"Cave","lockout_id":"a-1","reset_at":1795654800,"max_players":10,"killed_bosses":["Bear"]}],"shared":true}`
		switch n {
		case 2:
			want = strings.Replace(want, `"a-1"`, "8", 1)
		case 3:
			want = `{"character_name":"Alder","lockouts":[],"shared":false}`
		}
		if string(data) != want {
			t.Errorf("bad snapshot %d: %s", n, data)
		}
		switch n {
		case 2:
			rw.WriteHeader(429)
		case 4:
			rw.WriteHeader(401)
		default:
			io.WriteString(rw, `{"ok":true}`)
		}
	}))
	defer server.Close()
	c, _ := api.New(server.URL, testKey, "test")
	send := func(c *api.Client, w *watcher) error {
		state, err := i.Store.LoadFeeds()
		if err != nil {
			t.Fatal(err)
		}
		state.KeyID = keyID(testKey)
		return i.sendFeedCommands(t.Context(), c, w, &orders, &state, now)
	}
	w := read(lockoutRow)
	for _, token := range []string{"", "officer"} {
		wrong, _ := api.New(server.URL, token, "test")
		if err := send(wrong, w); err != nil {
			t.Fatal(err)
		}
	}
	if calls.Load() != 0 {
		t.Fatal("sent a lockout without the member key")
	}
	for range 2 {
		if err := send(c, read(lockoutRow)); err != nil {
			t.Fatal(err)
		}
	}
	if calls.Load() != 1 {
		t.Fatal("repeated a saved snapshot")
	}
	if err := send(c, read(strings.Replace(lockoutRow, `"a-1"`, "8", 1))); err == nil {
		t.Fatal("missing retry")
	}
	withdrawal := strings.Replace(lockoutRow, "true", "false", 1)
	for range 2 {
		if err := send(c, read(lockoutRow+","+withdrawal)); err != nil {
			t.Fatal(err)
		}
	}
	if calls.Load() != 3 {
		t.Fatal("withdrawal waited for a previous share or repeated")
	}
	cache := filepath.Join(wow.AddonDir(client), "LockoutData.lua")
	writeTestFile(t, cache, "private")
	writeTestFile(t, syncSlotFile(client, 12), "private")
	w = read(lockoutRow)
	if err := i.runCalendar(t.Context(), c, w, &orders, testKey, now, true); !errors.Is(err, errCalendarRevoked) {
		t.Fatalf("401: %v", err)
	}
	state, err := i.Store.LoadFeeds()
	if err != nil || len(state.Receipts) != 0 || state.KeyID != "" || readFeed(t, cache) != calendarPlaceholder || readFeed(t, syncSlotFile(client, 12)) != calendarPlaceholder {
		t.Fatal("401 left private data")
	}
	if err := send(c, w); err != nil || calls.Load() != 4 {
		t.Fatal("used a refused key")
	}
}

func TestLockoutValidationAndOfficerIsolation(t *testing.T) {
	for _, change := range [][2]string{{"true", "1"}, {"1795654800", "0"}, {`"a-1"`, "-1"}, {"=10", "=101"}, {`{"Bear"}`, `{""}`}, {`"Cave"`, `" "`}} {
		root, err := lua.Root([]byte(lockoutSave(strings.Replace(lockoutRow, change[0], change[1], 1))), saveVariable)
		if err != nil || len(lockoutCommands(root)) != 0 {
			t.Fatalf("invalid lockout: %v %v", change, err)
		}
	}
	now := time.Unix(1795651210, 0)
	var bundle api.Bundle
	if err := json.Unmarshal([]byte(strings.Replace(bundleBody(), `"awards":`, `"bench_nights_30d":{"Alder":1},"awards":`, 1)), &bundle); err != nil {
		t.Fatal(err)
	}
	export, err := renderBundle(&bundle, now)
	if err != nil {
		t.Fatal(err)
	}
	files, err := export.loginFiles(1, 2)
	if err != nil || strings.Contains(string(files["LedgerData.lua"]), "bench_nights_30d") {
		t.Fatal("officer counts in member data")
	}
}

func TestForgetClearsLocalRecapSlots(t *testing.T) {
	p := forgetPass(t, 0)
	i, clients := p.i, p.clients
	i.ensureSlots(clients)
	target := filepath.Join(wow.AddonDir(clients[0]), update.RecapDataFile)
	writeTestFile(t, target, "private")
	for n := 1; n <= 20; n++ {
		writeTestFile(t, filepath.Join(clients[0], "Interface", "AddOns", update.RecapSlotName(n), "Data.lua"), "private")
	}
	if err := i.Forget(t.Context()); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(readFeed(t, target), "private") {
		t.Fatal("forget kept the recap file")
	}
	for n := 1; n <= 20; n++ {
		if strings.Contains(readFeed(t, filepath.Join(clients[0], "Interface", "AddOns", update.RecapSlotName(n), "Data.lua")), "private") {
			t.Fatal("forget kept a local pull")
		}
	}
}

func runSavedFeeds(t *testing.T, i *Installer, clients []string, save string, now time.Time) error {
	t.Helper()
	writeTestFile(t, savedFile(clients[0], "owner"), save)
	w := setupWatcher()
	w.discover(clients)
	w.allowBank, w.wowPath = true, clients[0]
	w.sample()
	stable := w.sample()
	counts, ok := w.installCounts(stable)
	if !ok {
		t.Fatal("unstable save")
	}
	orders, err := i.ordersStateFor(testKey, now)
	if err != nil {
		t.Fatal(err)
	}
	_, w.bound, _ = w.readOutboxes(&orders, stable, counts)
	if len(w.bound) != 1 {
		t.Fatal("missing binding")
	}
	state, err := i.Store.LoadFeeds()
	if err != nil {
		t.Fatal(err)
	}
	state.KeyID = keyID(testKey)
	c, err := i.NewClient(testKey)
	if err != nil {
		t.Fatal(err)
	}
	defer c.HTTP.CloseIdleConnections()
	return i.sendFeedCommands(t.Context(), c, w, &orders, &state, now)
}

func TestFeedGuildRosterBeforeEachUpload(t *testing.T) {
	i, clients, _, _, now := calendarPC(t)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		if strings.Contains(string(data), "realm") || strings.Contains(string(data), "Other") {
			t.Error("sent private fields")
		}
		calls.Add(1)
		io.WriteString(rw, `{"ok":true}`)
	}))
	defer server.Close()
	i.NewClient = func(key string) (*api.Client, error) { return api.New(server.URL, key, "test") }
	if err := i.Store.SaveConfig(config.Config{Token: "officer", WoWPath: clients[0]}); err != nil {
		t.Fatal(err)
	}
	bank := feedSave(testBinding)
	bank = bank[:strings.Index(bank, `,["bounties"]`)] + bank[strings.Index(bank, `,["guild_bank"]`):]
	ambiguous := strings.Replace(testRoster, `["members"]={`, `["members"]={["alder-second"]=true,["banker-second"]=true,`, 1)
	for _, save := range []string{lockoutSave(lockoutRow), bank} {
		for n, bad := range []string{
			strings.Replace(save, testRoster, "", 1),
			strings.Replace(save, testRoster, strings.Replace(testRoster, "=1", "=0", 1), 1),
			strings.Replace(save, testRoster, ambiguous, 1),
			strings.Replace(save, `["queue"]={{`, `["queue"]={{["realm"]="Wrong",`, 1),
			strings.Replace(save, `["queue"]={{`, `["queue"]={{["realm"]=false,`, 1),
			strings.Replace(save, testRoster, `,["guild_sync"]={["v"]=1,["guild"]="Tiger Team",["members"]={["other-forever"]=true}}`, 1),
		} {
			if err := runSavedFeeds(t, i, clients, bad, now); err != nil {
				t.Fatal(err)
			}
			if calls.Swap(0) != 0 {
				t.Errorf("sent an unconfirmed character in case %d", n)
				if err := i.Store.SaveFeeds(config.FeedState{}); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	withdraw := strings.Replace(lockoutRow, "true", "false", 1)
	if err := runSavedFeeds(t, i, clients, strings.Replace(lockoutSave(withdraw), testRoster, "", 1), now); err != nil || calls.Load() != 0 {
		t.Fatal("sent a never-shared withdrawal")
	}
	other := strings.Replace(lockoutRow, "Alder", "Other", 1)
	if err := runSavedFeeds(t, i, clients, lockoutSave(lockoutRow+","+other), now); err != nil || calls.Load() != 1 {
		t.Fatal("wrong mixed-account uploads")
	}
	for _, save := range []string{bank, lockoutSave(strings.Replace(lockoutRow, "a-1", "a-2", 1))} {
		save = strings.Replace(save, testRoster, ambiguous, 1)
		save = strings.Replace(save, `["queue"]={{`, `["queue"]={{["realm"]="Forever",`, 1)
		if err := runSavedFeeds(t, i, clients, save, now); err != nil {
			t.Fatal(err)
		}
	}
	if calls.Load() != 3 {
		t.Fatal("did not accept exact realm matches")
	}
	departed := strings.Replace(lockoutSave(withdraw), testRoster, "", 1)
	wrong := strings.Replace(departed, `["character_name"]`, `["realm"]="Wrong",["character_name"]`, 1)
	if err := runSavedFeeds(t, i, clients, wrong, now); err != nil || calls.Load() != 3 {
		t.Fatal("withdrew another realm")
	}
	if err := runSavedFeeds(t, i, clients, departed, now); err != nil || calls.Load() != 4 {
		t.Fatal("failed to withdraw after departure")
	}
}

func TestFeedLockoutRetryChecksRoster(t *testing.T) {
	for _, status := range []int{403, 503} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			i, clients, _, _, now := calendarPC(t)
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
				if calls.Add(1) == 1 {
					rw.WriteHeader(status)
					return
				}
				io.WriteString(rw, `{"ok":true}`)
			}))
			defer server.Close()
			i.NewClient = func(key string) (*api.Client, error) { return api.New(server.URL, key, "test") }
			save := lockoutSave(lockoutRow)
			_ = runSavedFeeds(t, i, clients, save, now)
			if err := runSavedFeeds(t, i, clients, save, now.Add(time.Second)); err != nil || calls.Load() != 1 {
				t.Fatal("missing backoff")
			}
			if status == 403 {
				if err := runSavedFeeds(t, i, clients, save, now.Add(14*time.Minute)); err != nil || calls.Load() != 1 {
					t.Fatal("retried before the ownership delay")
				}
			}
			later := now.Add(15 * time.Minute)
			if err := runSavedFeeds(t, i, clients, strings.Replace(save, "alder-forever", "other-forever", 1), later); err != nil || calls.Load() != 1 {
				t.Error("retried after departure")
			}
			if err := runSavedFeeds(t, i, clients, save, later); err != nil || calls.Load() != 2 {
				t.Error("did not retry after membership returned")
			}
		})
	}
}

type bankTransport struct {
	http.RoundTripper
	closed bool
}

func (b *bankTransport) CloseIdleConnections() { b.closed = true }

func TestFeedRouteFailureAndBankClient(t *testing.T) {
	i, clients, _, _, now := calendarPC(t)
	if err := i.Store.SaveConfig(config.Config{Token: "officer", WoWPath: clients[0]}); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "bounties") {
			rw.WriteHeader(503)
			return
		}
		calls.Add(1)
		io.WriteString(rw, `{"ok":true}`)
	}))
	defer server.Close()
	transport := &bankTransport{RoundTripper: http.DefaultTransport}
	i.NewClient = func(key string) (*api.Client, error) {
		c, err := api.New(server.URL, key, "test")
		if key == "officer" {
			c.HTTP.Transport = transport
		}
		return c, err
	}
	if err := runSavedFeeds(t, i, clients, feedSave(testBinding), now); err == nil || calls.Load() != 3 {
		t.Error("bounty failure blocked another route or lost the error")
	}
	if err := runSavedFeeds(t, i, clients, feedSave(testBinding), now.Add(time.Second)); err != nil || calls.Load() != 3 {
		t.Error("unexpected retry during backoff")
	}
	if !transport.closed {
		t.Error("bank client stayed open")
	}
}

func TestLockoutSpacedRealm(t *testing.T) {
	save := strings.Replace(lockoutSave(lockoutRow), "alder-forever", "alder-oldrealm", 1)
	save = strings.Replace(save, `["character_name"]`, `["realm"]="Old Realm",["character_name"]`, 1)
	root, err := lua.Root([]byte(save), saveVariable)
	if err != nil {
		t.Fatal(err)
	}
	commands := lockoutCommands(root)
	if len(commands) != 1 || commands[0].shareOwner != keyID("alder-oldrealm") {
		t.Fatal("the spaced realm did not match the roster")
	}
}

func TestLockoutBusyRouteStopsThisPass(t *testing.T) {
	for _, status := range []int{403, 429, 503} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			i, clients, _, _, now := calendarPC(t)
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
				if calls.Add(1) == 1 {
					rw.WriteHeader(status)
					return
				}
				io.WriteString(rw, `{"ok":true}`)
			}))
			defer server.Close()
			i.NewClient = func(key string) (*api.Client, error) { return api.New(server.URL, key, "test") }
			save := lockoutSave(lockoutRow + "," + strings.Replace(lockoutRow, "Alder", "Banker", 1))
			want := int32(1)
			if status == 403 {
				want = 2
			}
			if err := runSavedFeeds(t, i, clients, save, now); err == nil || calls.Load() != want {
				t.Fatalf("got %d uploads, want %d after HTTP %d", calls.Load(), want, status)
			}
			if err := runSavedFeeds(t, i, clients, save, now.Add(time.Second)); err != nil || calls.Load() != 2 {
				t.Fatal("the other character could not upload on the next pass")
			}
		})
	}
}
