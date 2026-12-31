package installer

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

func bundleBody() string {
	ledger := strings.TrimSuffix(releaseLedger, "}") + `,"generated_at":1795651210,"my_attendance":{"credited_count":2},"my_loot_incidents":[{"id":91}],"you_profile":{"character":"Ana"}}`
	strategies := strings.TrimSuffix(strategyBody(strategyRevision, "Fire"), "}") + `,"duties":[{"boss":"Fire","marked_ready":false,"macro":"#showtooltip\n/cast Kick"}]}`
	return fmt.Sprintf(`{"schema":1,"seq":7,"slices":{
 "calendar":%s,"strategies":%s,"ledger":%s,
 "orders":{"available":[],"mine":[],"requested":[]},
 "coach":{"member_goals":[{"target":4}],"trends":[]},
 "news":{"news":[{"title":"A \"quote\" ||c1234"}]},
 "market":{"items":[{"item_id":31,"buyout":null,"trend_pct":-1.5}],"disenchant":[]},
 "bounties":{"runs":[],"goals":[],"my_goals":["Caverns"]},
 "lockouts":{"lockouts":[{"instance_name":"Barrow||T","reset_at":1795651320}]},
 "guild_bank":{"banks":[{"character":"Banker","reagents":[]}]}
 }}`, calSnapshot("Caverns", "Ana"), strategies, ledger)
}

func readFeed(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func syncSlotFile(client string, n int) string {
	return filepath.Join(client, "Interface", "AddOns", update.SyncSlotName(n), "Data.lua")
}

func TestSyncSlotsRenderBundleAndResumeAfterRestart(t *testing.T) {
	i, clients, _, w, now := calendarPC(t)
	w.discover(clients)
	w.sample()
	stable := w.sample()
	stateOrders, err := i.ordersStateFor(testKey, now)
	if err != nil {
		t.Fatal(err)
	}
	counts, proved := w.installCounts(stable)
	if !proved {
		t.Fatal("the save was not stable")
	}
	_, w.bound, _ = w.readOutboxes(&stateOrders, stable, counts)
	client := clients[0]
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/api/addon/sync-bundle" || r.Header.Get("Authorization") != "Bearer "+testKey {
			t.Error("wrong bundle route or credential")
		}
		switch calls.Add(1) {
		case 1:
			if r.URL.RawQuery != "seq=0" || r.Header.Get("If-None-Match") != "" {
				t.Error("unexpected initial cursor")
			}
			rw.Header().Set("ETag", `"first"`)
			io.WriteString(rw, strings.Replace(bundleBody(), `"viewer":`, `"ignored":true,"viewer":`, 1))
		case 2:
			if r.URL.RawQuery != "seq=7" || r.Header.Get("If-None-Match") != "" {
				t.Error("reused a tag from another query")
			}
			rw.Header().Set("ETag", `"cursor7"`)
			io.WriteString(rw, `{"schema":1,"seq":7,"unavailable":[],"slices":{}}`)
		case 3, 4:
			if r.URL.RawQuery != "seq=7" || r.Header.Get("If-None-Match") != `"cursor7"` {
				t.Error("lost cursor or ETag")
			}
			if calls.Load() == 3 {
				rw.WriteHeader(304)
				return
			}
			rw.Header().Set("ETag", `"second"`)
			io.WriteString(rw, `{"schema":1,"seq":8,"slices":{"news":{"news":[{"title":"Second"}]}}}`)
		default:
			io.WriteString(rw, `{"schema":1,"seq":9,"slices":{"news":{"news":[{"title":"|Hunsafe"}]}}}`)
		}
	}))
	defer server.Close()
	cal := config.NewCalendarState(keyID(testKey))
	cal.Queued[calInstall] = []string{calSignup}
	cal.Receipts[calendar.Key(calInstall, calSignup)] = calendar.Receipt{Op: "signup", Outcome: "applied", At: now}
	sync := func(at time.Time) error {
		c, _ := api.New(server.URL, testKey, "test")
		_, err := i.syncFeeds(t.Context(), c, w, &stateOrders, &cal, at, true)
		return err
	}
	if err := sync(now); err != nil {
		t.Fatal(err)
	}
	first := readFeed(t, syncSlotFile(client, 1))
	root, err := lua.Root([]byte(first), "TigerQuartermasterSync")
	if err != nil || len(root["slices"].Fields()) != 10 {
		t.Fatalf("bad envelope: %v", err)
	}
	if !strings.Contains(first, "QMWO1~S~") {
		t.Fatal("missing bound work orders")
	}
	requireCalendarFiles(t, client, "Caverns", true)
	saved, err := lua.Root([]byte(readCalendarFile(t, client)), calendar.Assignment)
	live := root["slices"].Fields()["calendar"].Fields()
	if !live["ignored"].IsNil() {
		t.Error("unknown field in live calendar")
	}
	if err != nil || len(saved["receipts"].Fields()) != 1 || !reflect.DeepEqual(saved["receipts"].Table(), live["receipts"].Table()) {
		t.Error("the live calendar lost the signup receipt")
	}
	for _, key := range []string{"seq", "generated_at"} {
		got, _ := live[key].Integer()
		want, _ := saved[key].Integer()
		if got == 0 || got != want {
			t.Errorf("calendar %s = %d, want %d", key, got, want)
		}
	}
	revision, _ := live["receipts_revision"].String()
	if revision == "" || revision != cal.ReceiptsRevision {
		t.Error("wrong live receipt revision")
	}
	for file, field := range map[string]string{"LockoutData.lua": "Barrow||T", "MarketData.lua": "trend_pct", "CoachData.lua": "target", "NewsData.lua": "||c1234", "BountyData.lua": "Caverns", "GuildBankData.lua": "Banker", "LedgerData.lua": "my_loot_incidents", "StrategyData.lua": "marked_ready"} {
		data := readFeed(t, filepath.Join(wow.AddonDir(client), file))
		if _, err := lua.Parse([]byte(data)); err != nil || !strings.Contains(data, field) {
			t.Fatalf("bad %s: %v", file, err)
		}
	}
	if err := sync(now); err != nil || readFeed(t, syncSlotFile(client, 2)) != calendarPlaceholder {
		t.Fatalf("empty response used a slot: %v", err)
	}
	w = setupWatcher()
	w.clients = clients
	if err := sync(now); err != nil || readFeed(t, syncSlotFile(client, 2)) != calendarPlaceholder {
		t.Fatalf("304 used a slot: %v", err)
	}
	if err := sync(now.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	second := readFeed(t, syncSlotFile(client, 2))
	if calendar.FileSeq([]byte(second)) != calendar.FileSeq([]byte(first))+1 || strings.Contains(second, "Caverns") || !strings.Contains(second, "Second") {
		t.Fatal("wrong delta or floor after clock rollback")
	}
	if err := sync(now); err == nil {
		t.Fatal("accepted an unsafe link")
	}
	state, _ := i.Store.LoadFeeds()
	if state.Cursor != 8 || !strings.Contains(readFeed(t, filepath.Join(wow.AddonDir(client), "NewsData.lua")), "Second") {
		t.Fatal("invalid data replaced the last good snapshot")
	}
}

func feedSave(binding string) string {
	queue := func(domain, commands string) string {
		return fmt.Sprintf(`,["%s"]={["v"]=1,["binding_id"]=%q,["queue"]={%s}}`, domain, binding, commands)
	}
	return strings.TrimSuffix(orderSave(calInstall, testBinding, true), "}") +
		testRoster + queue("bounties", `{["id"]="a",["op"]="add_goal",["goal"]="Cave"},{["id"]="b",["op"]="clear_goal"},{["id"]="c",["op"]="claim_spot",["run_id"]="run",["role"]="tank"},{["id"]="d",["op"]="complete_run",["run_id"]="run"}`) +
		queue("strategies", `{["id"]="e",["op"]="mark_boss_ready",["raid_id"]=13,["boss"]="Fire"}`) +
		queue("ledger", `{["id"]="f",["op"]="set_my_character_spec",["character_id"]=4,["version"]="abc",["spec"]="Holy",["role"]="healer"}`) +
		queue("guild_bank", `{["id"]="g",["op"]="stock",["designated"]=true,["character"]="Banker",["reagents"]={{["item_id"]=7,["count"]=3}},["extra"]="private"}`) +
		`,["alt_reagents"]={["private"]={{["item_id"]=999,["count"]=90}}}}`
}

func TestSyncSlotsForwardBoundActionsWithSeparateKeys(t *testing.T) {
	i, clients, _, _, now, orders := calendarServer(t)
	client := clients[0]
	target, _ := url.Parse(orders.url)
	proxy := httputil.NewSingleHostReverseProxy(target)
	var mu sync.Mutex
	var bodies []string
	server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		if path == "/api/addon/sync-bundle" {
			io.WriteString(rw, `{"schema":1,"seq":1,"slices":{}}`)
			return
		}
		if path != "/api/addon/bounties/action" && path != "/api/addon/strategies/ready" && path != "/api/addon/ledger/spec" && path != bankPath {
			proxy.ServeHTTP(rw, r)
			return
		}
		token := testKey
		if path == bankPath {
			token = "officer"
		}
		if r.Method != "POST" || r.Header.Get("Authorization") != "Bearer "+token {
			t.Error("wrong command method or credential")
		}
		data, _ := io.ReadAll(r.Body)
		mu.Lock()
		bodies = append(bodies, path+" "+string(data))
		mu.Unlock()
		io.WriteString(rw, `{"ok":true}`)
	}))
	defer server.Close()
	i.NewClient = func(key string) (*api.Client, error) { return api.New(server.URL, key, "test") }
	path := savedFile(client, "owner")
	writeTestFile(t, path, feedSave(testBinding))
	if err := i.Store.SaveConfig(config.Config{Token: "officer", WoWPath: client}); err != nil {
		t.Fatal(err)
	}
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	mu.Lock()
	count := len(bodies)
	mu.Unlock()
	if count != 6 {
		t.Fatalf("standalone member sent %d commands", count)
	}
	if err := i.Store.SaveInstaller(config.InstallerConfig{UpdateKey: testKey, WithUploader: true, WoWPath: client}); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		pass := i.UploaderPass()
		for range 2 {
			now = now.Add(sampleEvery)
			if err := pass(t.Context(), client, now, false); err != nil {
				t.Fatal(err)
			}
		}
	}
	mu.Lock()
	defer mu.Unlock()
	want := []string{
		`/api/addon/bounties/action {"command_id":"a","goal":"Cave","op":"add_goal"}`,
		`/api/addon/bounties/action {"command_id":"b","op":"clear_goal"}`,
		`/api/addon/bounties/action {"command_id":"c","op":"claim_spot","role":"tank","run_id":"run"}`,
		`/api/addon/bounties/action {"command_id":"d","op":"complete_run","run_id":"run"}`,
		`/api/addon/strategies/ready {"boss":"Fire","command_id":"e","op":"mark_boss_ready","raid_id":13}`,
		`/api/addon/ledger/spec {"character_id":4,"command_id":"f","op":"set_my_character_spec","role":"healer","spec":"Holy","version":"abc"}`,
		`/api/addon/guild-bank {"character":"Banker","designated":true,"reagents":[{"count":3,"item_id":7}]}`,
	}
	if strings.Join(want, "\n") != strings.Join(bodies, "\n") {
		t.Fatalf("unexpected uploads: %v", bodies)
	}
	saved, err := i.Store.LoadFeeds()
	if err != nil || len(saved.Receipts) != 7 || saved.Receipts["g"].Outcome != "applied" {
		t.Fatalf("missing receipt: %v", err)
	}
}

func TestSyncSlotsRevokeAllPrivateFiles(t *testing.T) {
	for _, cause := range []string{"forget", "key change", "restart with new key", "401"} {
		t.Run(cause, func(t *testing.T) {
			p := forgetPass(t, 0)
			i, client := p.i, p.clients[0]
			i.ensureSlots(p.clients)
			recaps := []string{filepath.Join(wow.AddonDir(client), update.RecapDataFile)}
			for n := 1; n <= update.RecapSlotCount; n++ {
				recaps = append(recaps, filepath.Join(client, "Interface", "AddOns", update.RecapSlotName(n), "Data.lua"))
			}
			for _, path := range recaps {
				writeTestFile(t, path, "private")
			}
			var paths []string
			for _, name := range []string{"CalendarData.lua", "LedgerData.lua", "StrategyData.lua", "BountyData.lua", "LockoutData.lua", "CoachData.lua", "GuildBankData.lua"} {
				paths = append(paths, filepath.Join(wow.AddonDir(client), name))
			}
			for n := 1; n <= 12; n++ {
				paths = append(paths, syncSlotFile(client, n))
			}
			for n := 1; n <= 6; n++ {
				paths = append(paths, filepath.Join(client, "Interface", "AddOns", update.SlotName(n), "Data.lua"))
			}
			for _, path := range paths {
				writeTestFile(t, path, "private")
			}
			if err := i.Store.SaveFeeds(config.FeedState{KeyID: keyID(testKey), Seq: 42, Cursor: 8, Clients: p.clients, ETag: "private"}); err != nil {
				t.Fatal(err)
			}
			switch cause {
			case "forget":
				if err := i.Forget(t.Context()); err != nil {
					t.Fatal(err)
				}
			case "restart with new key":
				saveKey(t, i.Store, otherKey, i.WoWPath)
				step(t, i, setupWatcher(), p.now.Add(time.Hour))
			case "key change":
				if err := i.keepKey(otherKey, p.clients, false); err != nil {
					t.Fatal(err)
				}
			case "401":
				server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
					if r.URL.Path != "/api/addon/sync-bundle" {
						t.Error("unexpected route")
					}
					rw.WriteHeader(401)
				}))
				defer server.Close()
				c, _ := api.New(server.URL, testKey, "test")
				state := orderState(t, i)
				err := i.runCalendar(t.Context(), c, p.w, &state, testKey, p.now, true)
				if !errors.Is(err, errCalendarRevoked) {
					t.Fatalf("refusal: %v", err)
				}
			}
			for _, path := range paths {
				if readFeed(t, path) != calendarPlaceholder {
					t.Fatalf("data stayed in %s", path)
				}
			}
			for _, path := range recaps {
				if strings.Contains(readFeed(t, path), "private") {
					t.Fatalf("recap stayed in %s", path)
				}
			}
			f, err := i.Store.LoadFeeds()
			if err != nil || f.Seq != 42 || f.KeyID != "" || f.Cursor != 0 || f.ETag != "" || len(f.Receipts) != 0 {
				t.Fatal("private state survived")
			}
			if orderState(t, i).Snapshot != nil || len(calendarState(t, i).Snapshot) != 0 {
				t.Fatal("snapshot survived")
			}
			requireInboxEmpty(t, p.inbox("owner"), cause)
		})
	}
}

func TestSyncSlotsGearResistanceSets(t *testing.T) {
	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	w := setupWatcher()
	now := time.Unix(1795651210, 0)
	save := strings.Replace(gearSave("Alder", 1795651200, 0), `["rows"]=`, `["resistance_sets"]={{["name"]="Fire",["fire"]=210,["nature"]=0,["frost"]=2,["shadow"]=5,["private"]=900}},["rows"]=`, 1)
	writeTestFile(t, savedFile(clients[0], "one"), save)
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	sent := sentGear(s)
	if len(sent) != 1 || len(sent[0].Observations) != 1 {
		t.Fatal("missing gear")
	}
	var row struct {
		Sets []map[string]any `json:"resistance_sets"`
	}
	if json.Unmarshal(sent[0].Observations[0], &row) != nil || len(row.Sets) != 1 || len(row.Sets[0]) != 5 || row.Sets[0]["fire"] != float64(210) {
		t.Fatal("incorrect resistance snapshot")
	}
}

func TestSyncSlotsRetryOnlyTheOriginalBoundCommand(t *testing.T) {
	for _, conflict := range []bool{false, true} {
		t.Run(fmt.Sprintf("changed=%t", conflict), func(t *testing.T) { checkFeedRetry(t, conflict) })
	}
}

func checkFeedRetry(t *testing.T, conflict bool) {
	i, clients, _, w, now := calendarPC(t)
	path := savedFile(clients[0], "owner")
	writeTestFile(t, path, feedSave(testBinding))
	w.discover(clients)
	w.sample()
	stable := w.sample()
	orders, err := i.ordersStateFor(testKey, now)
	if err != nil {
		t.Fatal(err)
	}
	counts, ok := w.installCounts(stable)
	if !ok {
		t.Fatal("unstable save")
	}
	_, w.bound, _ = w.readOutboxes(&orders, stable, counts)
	read := w.installSeen[path]
	read.feeds = read.feeds[:1]
	w.installSeen[path] = read
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		if string(data) != `{"command_id":"a","goal":"Cave","op":"add_goal"}` {
			t.Error("changed retry body")
		}
		if calls.Add(1) == 1 {
			rw.Header().Set("Retry-After", "75")
			rw.WriteHeader(429)
			return
		}
		rw.WriteHeader(409)
		io.WriteString(rw, `{"ok":false,"message":"Closed"}`)
	}))
	defer server.Close()
	c, _ := api.New(server.URL, testKey, "test")
	state := config.FeedState{KeyID: keyID(testKey)}
	send := func(at time.Time) error { return i.sendFeedCommands(t.Context(), c, w, &orders, &state, at) }
	if send(now) == nil {
		t.Fatal("expected rate limit")
	}
	state, err = i.Store.LoadFeeds()
	if err != nil {
		t.Fatal(err)
	}
	if err := send(now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	read.feeds[0].binding = "another"
	if err := send(now.Add(2 * time.Minute)); err != nil {
		t.Fatal(err)
	}
	read.feeds[0].binding = testBinding
	wantCalls := int32(2)
	if conflict {
		wantCalls = 1
		original := read.feeds[0].body
		read.feeds[0].body = []byte(`{"command_id":"a","op":"clear_goal"}`)
		if err := send(now.Add(2 * time.Minute)); err != nil {
			t.Fatal(err)
		}
		if calls.Load() != 1 {
			t.Fatal("retried early or under another identity")
		}
		read.feeds[0].body = original
	}
	if err := send(now.Add(2 * time.Minute)); err != nil {
		t.Fatal(err)
	}
	if err := send(now.Add(3 * time.Minute)); err != nil {
		t.Fatal(err)
	}
	state, err = i.Store.LoadFeeds()
	if err != nil || calls.Load() != wantCalls || state.Receipts["a"].Outcome != "refused" || !state.Pending {
		t.Fatal("lost refusal")
	}
}

func TestSyncSlotsRejectPersonalOrMalformedStock(t *testing.T) {
	for _, bad := range []string{
		strings.Replace(feedSave(testBinding), `["designated"]=true`, `["designated"]=false`, 1),
		strings.Replace(feedSave(testBinding), `["count"]=3`, `["count"]=100001`, 1),
		strings.Replace(feedSave(testBinding), `["reagents"]`, `["alt_reagents"]`, 1),
		strings.Replace(feedSave(testBinding), `["item_id"]=7`, `["item_id"]=0`, 1),
		strings.Replace(feedSave(testBinding), `["designated"]=true`, `["designated"]=true,["source"]="bags"`, 1),
		strings.Replace(feedSave(testBinding), `["designated"]=true`, `["designated"]=true,["source"]="vault",["scanned_at"]=0`, 1),
	} {
		fields, err := lua.Root([]byte(bad), saveVariable)
		if err != nil {
			t.Fatal(err)
		}
		if len(feedCommands(fields)) != 6 {
			t.Fatal("invalid stock changed the list of permitted actions")
		}
		for _, command := range feedCommands(fields) {
			if command.path == bankPath {
				t.Fatal("accepted invalid bank stock")
			}
		}
	}
}

func TestFeedGuildBankForwardsOptionalVaultSourceAndScannedAt(t *testing.T) {
	src := strings.Replace(
		feedSave(testBinding),
		`["designated"]=true`,
		`["designated"]=true,["source"]="vault",["scanned_at"]=1795651234`,
		1,
	)
	fields, err := lua.Root([]byte(src), saveVariable)
	if err != nil {
		t.Fatal(err)
	}
	var got string
	for _, command := range feedCommands(fields) {
		if command.path == bankPath {
			got = string(command.body)
		}
	}
	want := `{"character":"Banker","designated":true,"reagents":[{"count":3,"item_id":7}],"scanned_at":1795651234,"source":"vault"}`
	if got != want {
		t.Fatalf("guild_bank body = %s, want %s", got, want)
	}
}

func TestSyncSlotsResetWithUnavailableCalendar(t *testing.T) {
	i, clients, _, w, now := calendarPC(t)
	w.discover(clients)
	var body api.Bundle
	if err := json.Unmarshal([]byte(bundleBody()), &body); err != nil {
		t.Fatal(err)
	}
	delete(body.Slices, "calendar")
	body.Unavailable = []string{"calendar"}
	body.Seq = 1
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/addon/sync-bundle" {
			t.Error("retried a calendar that the bundle marked unavailable")
		}
		switch calls.Add(1) {
		case 1:
			io.WriteString(rw, bundleBody())
		case 2:
			if r.URL.RawQuery != "seq=7" {
				t.Error("unexpected cursor before reset")
			}
			json.NewEncoder(rw).Encode(body)
		case 3:
			rw.Header().Set("ETag", `"empty"`)
			io.WriteString(rw, `{"schema":1,"seq":1,"unavailable":["calendar"],"slices":{}}`)
		default:
			rw.WriteHeader(304)
		}
	}))
	defer server.Close()
	c, _ := api.New(server.URL, testKey, "test")
	for n := range 4 {
		if err := i.syncCalendar(t.Context(), c, w, nil, testKey, now.Add(time.Duration(n)*time.Minute), true); err != nil {
			t.Fatal(err)
		}
		requireCalendarFiles(t, clients[0], "Caverns", true)
	}
	state, err := i.Store.LoadFeeds()
	if err != nil || state.Cursor != 1 || !state.CalendarUnavailable || calls.Load() != 4 {
		t.Fatalf("failed to reset the server cursor: %v", err)
	}
}

func TestFeedRejectsUnsafeSliceText(t *testing.T) {
	for _, test := range []struct{ field, value string }{
		{"duties", `[{"boss":"|Hx|h"}]`}, {"duties", `[{"text":"|Tfoo"}]`},
		{"duties", `[{"categories":["|cfff"]}]`}, {"duties", `[{"position":"|Kx"}]`},
		{"duties", `[{"macro":"one\n|Hx|h"}]`}, {"duties", `[{"macro":"|\n|"}]`},
		{"duties", `[{"macro":"one\rtwo"}]`}, {"duties", `[{"text":"bad\nline"}]`},
		{"other", `{"nested":["|Hx|h"]}`}, {"other", `{"macro":"bad\nline"}`},
		{"calendar", `"|Hx|h"`},
	} {
		name, raw := "strategies", strategyBody(strategyRevision, "Fire")
		if test.field == "calendar" {
			name, raw = "calendar", calSnapshot("Cave", "Ana")
		}
		raw = strings.TrimSuffix(raw, "}") + fmt.Sprintf(`,%q:%s}`, test.field, test.value)
		b := api.Bundle{Slices: map[string]json.RawMessage{name: []byte(raw)}}
		if _, err := renderBundle(&b, time.Now()); err == nil {
			t.Errorf("accepted %s %s", test.field, test.value)
		}
	}
}

func TestFeedFullFileLimitsAndLocalLedgerTime(t *testing.T) {
	now := time.Unix(1795651999, 0)
	var b api.Bundle
	if err := json.Unmarshal([]byte(bundleBody()), &b); err != nil {
		t.Fatal(err)
	}
	out, err := renderBundle(&b, now)
	if err != nil {
		t.Fatal(err)
	}
	files, err := out.loginFiles(1, 2)
	if err != nil {
		t.Fatal(err)
	}
	ledger, err := lua.Root(files["LedgerData.lua"], "TigerQuartermasterLedgerData")
	if got, _ := ledger["generated_at"].Integer(); err != nil || got != now.Unix() {
		t.Errorf("ledger time = %d, want %d (%v)", got, now.Unix(), err)
	}
	for _, test := range []struct {
		name, raw, extra string
		limit            int
	}{
		{"ledger", releaseLedger, `,"you_profile":{"character":"%s"}}`, 16 << 20},
		{"strategies", strategyBody(strategyRevision, "Fire"), `,"duties":[{"macro":"%s"}]}`, 512 << 10},
	} {
		raw := strings.TrimSuffix(test.raw, "}") + fmt.Sprintf(test.extra, strings.Repeat("a", test.limit))
		b.Slices = map[string]json.RawMessage{test.name: []byte(raw)}
		if out, err := renderBundle(&b, now); err == nil {
			if _, err := out.loginFiles(1, 2); err == nil {
				t.Errorf("accepted oversized %s", test.name)
			}
		}
	}
}

func TestFeedRetryCleanupAfterReadOnlyFolder(t *testing.T) {
	for _, name := range []string{"LockoutData.lua", update.RecapDataFile, "CalendarData.lua"} {
		t.Run(name, func(t *testing.T) {
			p := forgetPass(t, 0)
			i, client := p.i, p.clients[0]
			path := filepath.Join(wow.AddonDir(client), name)
			writeTestFile(t, path, "private")
			old := config.FeedState{KeyID: keyID(testKey), Seq: 41, Clients: p.clients}
			if err := i.Store.SaveFeeds(old); err != nil {
				t.Fatal(err)
			}
			saved := config.InstallerConfig{UpdateKey: otherKey}
			dir := filepath.Dir(path)
			if err := os.Chmod(dir, 0555); err != nil {
				t.Fatal(err)
			}
			if probe, err := os.CreateTemp(dir, "probe"); err == nil {
				probe.Close()
				os.Chmod(dir, 0755)
				t.Skip("this user can write to a read-only folder")
			}
			err := i.clearPreviousKey(saved)
			if e := os.Chmod(dir, 0755); e != nil {
				t.Fatal(e)
			}
			if err == nil {
				t.Fatal("cleanup succeeded in a read-only folder")
			}
			got, err := i.Store.LoadFeeds()
			if err != nil || got.KeyID != old.KeyID || !reflect.DeepEqual(got.Clients, old.Clients) {
				t.Error("cleanup lost the old key or clients")
			}
			if err := i.clearPreviousKey(saved); err != nil {
				t.Fatal(err)
			}
			got, err = i.Store.LoadFeeds()
			if err != nil || got.KeyID != "" || got.Seq < 41 || strings.Contains(readFeed(t, path), "private") {
				t.Error("second pass left private data")
			}
		})
	}
}

func TestSyncSlotsLoginFilesFollowPublication(t *testing.T) {
	i, clients, _, w, now := calendarPC(t)
	w.clients = clients
	client := clients[0]
	server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		io.WriteString(rw, bundleBody())
	}))
	defer server.Close()
	c, _ := api.New(server.URL, testKey, "test")
	cal := config.NewCalendarState(keyID(testKey))
	cal.Seq = now.UnixMilli() + 100
	var last int64
	for slot := 1; slot <= 4; slot++ {
		if _, err := i.syncFeeds(t.Context(), c, w, nil, &cal, now, true); err != nil {
			t.Fatal(err)
		}
		root, err := lua.Root([]byte(readFeed(t, syncSlotFile(client, slot))), "TigerQuartermasterSync")
		if err != nil {
			t.Fatal(err)
		}
		seq, _ := root["seq"].Integer()
		next, _ := root["next_slot"].Integer()
		if seq <= last || next != int64(slot+1) {
			t.Errorf("slot %d has seq %d and next slot %d", slot, seq, next)
		}
		last = seq
		for file, global := range map[string]string{
			"CalendarData.lua": calendar.Assignment, "LedgerData.lua": "TigerQuartermasterLedgerData",
			"StrategyData.lua": "TigerQuartermasterStrategies", "NewsData.lua": "TigerQuartermasterNewsData",
			"MarketData.lua": "TigerQuartermasterMarketData", "CoachData.lua": "TigerQuartermasterCoachData",
			"LockoutData.lua": "TigerQuartermasterLockoutData", "BountyData.lua": "TigerQuartermasterBountyData",
			"GuildBankData.lua": "TigerQuartermasterGuildBankData",
		} {
			saved, err := lua.Root([]byte(readFeed(t, filepath.Join(wow.AddonDir(client), file))), global)
			got, _ := saved["sync_seq"].Integer()
			target, _ := saved["next_slot"].Integer()
			if err != nil || got != seq || target != next {
				t.Errorf("%s has sync_seq %d and next_slot %d, want %d and %d (%v)", file, got, target, seq, next, err)
			}
			if file == calendarDataFile {
				if n, _ := saved["seq"].Integer(); n != now.UnixMilli()+100+int64(slot) {
					t.Errorf("calendar sequence changed to %d", n)
				}
			}
		}
	}
}

func TestFeedCleanupRetriesUndetectedClient(t *testing.T) {
	i, clients, _, _, _ := calendarPC(t)
	old := addClient(t, realTempDir(t))
	path := filepath.Join(wow.AddonDir(old), "LockoutData.lua")
	if err := os.Mkdir(path, 0755); err != nil {
		t.Fatal(err)
	}
	if err := i.Store.SaveFeeds(config.FeedState{KeyID: keyID(testKey), Clients: []string{old}}); err != nil {
		t.Fatal(err)
	}
	if err := i.clearFeeds(clients, true, nil); err == nil {
		t.Fatal("cleanup skipped the old client")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, path, "private")
	current := filepath.Join(wow.AddonDir(clients[0]), "CoachData.lua")
	writeTestFile(t, current, "private")
	if err := i.clearFeeds(nil, true, nil); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{path, current} {
		if readFeed(t, file) != calendarPlaceholder {
			t.Errorf("retry skipped %s", file)
		}
	}
}

func TestFeedFolderChangeKeepsSelectedClient(t *testing.T) {
	i, clients, _, _, _ := calendarPC(t)
	old := addClient(t, realTempDir(t))
	if err := i.Store.SaveFeeds(config.FeedState{KeyID: keyID(testKey), Clients: []string{old, clients[0]}}); err != nil {
		t.Fatal(err)
	}
	current := filepath.Join(wow.AddonDir(clients[0]), "CoachData.lua")
	previous := filepath.Join(wow.AddonDir(old), "CoachData.lua")
	writeTestFile(t, current, "current")
	writeTestFile(t, previous, "private")
	if err := i.clearPreviousInboxes(config.InstallerConfig{}, clients); err != nil {
		t.Fatal(err)
	}
	if readFeed(t, current) != "current" || readFeed(t, previous) != calendarPlaceholder {
		t.Fatal("folder change did not clear only the previous client")
	}
}

func TestFeedRejectsInvalidUTF8LedgerKeysAndConflictingDuplicateAwardsTotal(t *testing.T) {
	now := time.Unix(1795651999, 0)
	cases := []struct {
		name  string
		slice string
		raw   string
	}{
		{
			name:  "invalid UTF-8 ledger key",
			slice: "ledger",
			raw:   strings.TrimSuffix(releaseLedger, "}") + ",\"bad\xffkey\":1}",
		},
		{
			name:  "invalid UTF-8 nested ledger key",
			slice: "ledger",
			raw:   strings.Replace(releaseLedger, `"name":"Season 2"`, "\"name\":\"Season 2\",\"bad\xff\":1", 1),
		},
		{
			name:  "invalid UTF-8 ledger value",
			slice: "ledger",
			raw:   strings.Replace(releaseLedger, `"Season 2"`, "\"Season \xff2\"", 1),
		},
		{
			name:  "conflicting duplicate awards_total",
			slice: "ledger",
			raw:   strings.Replace(releaseLedger, `"awards_total":0`, `"awards_total":"bad","awards_total":0`, 1),
		},
		{
			name:  "conflicting case-folded duplicate awards_total",
			slice: "ledger",
			raw:   strings.Replace(releaseLedger, `"awards_total":0`, `"Awards_Total":"bad","awards_total":0`, 1),
		},
		{
			name:  "negative awards_total shadowed by case-folded Awards_Total",
			slice: "ledger",
			raw:   strings.Replace(releaseLedger, `"awards_total":0`, `"awards_total":-1,"Awards_Total":0`, 1),
		},
		{
			name:  "conflicting duplicate strategies schema",
			slice: "strategies",
			raw:   strings.Replace(strategyBody(strategyRevision, "Fire"), `"schema":1`, `"schema":"bad","schema":1`, 1),
		},
		{
			name:  "invalid strategies shadowed by case-folded Strategies",
			slice: "strategies",
			raw:   strings.Replace(strategyBody(strategyRevision, "Fire"), `"strategies":[{`, `"strategies":[{"id":0}],"Strategies":[{`, 1),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			b := api.Bundle{Slices: map[string]json.RawMessage{tc.slice: []byte(tc.raw)}}
			if _, err := renderBundle(&b, now); err == nil {
				t.Fatalf("renderBundle accepted %s", tc.name)
			}
		})
	}
}

func TestFeedNewsBlocksPassCheckWowTextAndRejectNewlines(t *testing.T) {
	now := time.Unix(1795651999, 0)
	good := `{"news":[{"id":"n1","title":"Class tuning","summary":"Short summary.","content":"Hyjal Summit Overall Damage","blocks":[{"kind":"h2","text":"Hyjal Summit"},{"kind":"h3","text":"Overall Damage 95th Percentile"},{"kind":"li","text":"Warlocks lead ||Hitem:42||h"},{"kind":"p","text":"Full article body."}],"url":"https://www.wowhead.com/news=1","published_at":"2026-12-30T12:00:00Z","classes":["warlock"]}]}`
	out, err := renderBundle(&api.Bundle{Slices: map[string]json.RawMessage{"news": []byte(good)}}, now)
	if err != nil {
		t.Fatalf("renderBundle rejected valid news blocks: %v", err)
	}
	files, err := out.loginFiles(1, 2)
	if err != nil {
		t.Fatalf("loginFiles failed for news blocks: %v", err)
	}
	newsLua := files["NewsData.lua"]
	if _, err := lua.Root(newsLua, "TigerQuartermasterNewsData"); err != nil {
		t.Fatalf("NewsData.lua failed to parse: %v", err)
	}
	if !strings.Contains(string(newsLua), "Hyjal Summit") || !strings.Contains(string(newsLua), `["kind"] = "h2"`) {
		t.Fatalf("NewsData.lua missing structured blocks: %s", string(newsLua))
	}

	badNewline := `{"news":[{"id":"n1","title":"Bad","blocks":[{"kind":"p","text":"Line 1\nLine 2"}]}]}`
	if _, err := renderBundle(&api.Bundle{Slices: map[string]json.RawMessage{"news": []byte(badNewline)}}, now); err == nil {
		t.Fatal("renderBundle accepted newline inside news block text")
	}
	badPipe := `{"news":[{"id":"n1","title":"Bad","blocks":[{"kind":"p","text":"Bad |Hitem:1|h"}]}]}`
	if _, err := renderBundle(&api.Bundle{Slices: map[string]json.RawMessage{"news": []byte(badPipe)}}, now); err == nil {
		t.Fatal("renderBundle accepted lone pipe inside news block text")
	}
}
