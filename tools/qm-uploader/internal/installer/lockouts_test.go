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
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

const lockoutRow = `{["character_name"]="Alder",["shared"]=true,["lockouts"]={{["instance_name"]="Cave",["lockout_id"]="a-1",["reset_at"]=1795654800,["max_players"]=10,["killed_bosses"]={"Bear"},["private"]="local"}},["survival"]="local"}`

func lockoutSave(rows string) string {
	return strings.TrimSuffix(orderSave(calInstall, testBinding, true), "}") + fmt.Sprintf(`,["lockouts"]={["v"]=1,["binding_id"]=%q,["queue"]={%s}}}`, testBinding, rows)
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
		if err != nil || len(lockoutCommands(root["lockouts"])) != 0 {
			t.Fatalf("invalid lockout: %v %v", change, err)
		}
	}
	now := time.Unix(1795651210, 0)
	var bundle api.Bundle
	if err := json.Unmarshal([]byte(strings.Replace(bundleBody(), `"awards":`, `"bench_nights_30d":{"Alder":1},"awards":`, 1)), &bundle); err != nil {
		t.Fatal(err)
	}
	export, err := renderBundle(&bundle, now)
	if err != nil || strings.Contains(string(export.files["LedgerData.lua"]), "bench_nights_30d") {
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
