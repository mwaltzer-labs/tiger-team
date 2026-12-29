package syncer

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/lua"
)

const benchRow = `{["command_id"]="bench_7",["raid_id"]=512,["character_name"]="Alder",["from_minute"]=0,["to_minute"]=90,["survival"]="private"}`

func benchSave(rows string) []byte {
	return []byte(strings.TrimSuffix(savedVariables(0), "}\n") + `["bench"]={["v"]=1,["queue"]={` + rows + `}},["recap"]="private"}`)
}

func TestBenchOfficerOnlyReceiptsAndState(t *testing.T) {
	var posts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer officer" {
			t.Error("wrong officer credential")
		}
		switch r.URL.Path {
		case "/api/addon/bench":
			data, _ := io.ReadAll(r.Body)
			n := posts.Add(1)
			want := `{"command_id":"bench_7","raid_id":512,"character_name":"Alder","from_minute":0,"to_minute":90}`
			if n == 3 {
				want = `{"command_id":"bench_8","character_name":"Alder","from_minute":0,"to_minute":90}`
			}
			if r.Method != "POST" || string(data) != want {
				t.Errorf("wrong bench span: %s", data)
			}
			switch n {
			case 1:
				rw.WriteHeader(503)
			case 2:
				io.WriteString(rw, `{"ok":true,"message":"Bench mark saved."}`)
			case 3:
				rw.WriteHeader(409)
			default:
				t.Error("repeated a settled command")
			}
		case "/api/addon/state":
			io.WriteString(rw, `{"acked_seq":0,"state":{"schema":2,"bench_nights_30d":{"Alder":3}}}`)
		default:
			t.Errorf("unexpected upload to %s", r.URL.Path)
		}
	}))
	defer server.Close()
	officer, _ := api.New(server.URL, "officer", "test")
	s, path, addon := newSyncer(t, officer)
	rows := benchRow + "," + strings.Replace(strings.Replace(benchRow, "bench_7", "bench_8", 1), `["raid_id"]=512,`, "", 1)
	if err := os.WriteFile(path, benchSave(rows), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SyncFile(t.Context(), path); err == nil || posts.Load() != 0 {
		t.Fatal("posted without an officer link")
	}
	if err := s.Store.SaveConfig(config.Config{Token: "officer"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Store.SaveInstaller(config.InstallerConfig{UpdateKey: "member"}); err != nil {
		t.Fatal(err)
	}
	member, _ := api.New(server.URL, "member", "test")
	s.API = member
	if _, err := s.SyncFile(t.Context(), path); err == nil || posts.Load() != 0 {
		t.Fatal("posted using a member key")
	}
	s.API = officer
	if _, err := s.SyncFile(t.Context(), path); err == nil || posts.Load() != 1 {
		t.Fatalf("missing temporary failure %v", err)
	}
	for range 2 {
		if _, err := s.SyncFile(t.Context(), path); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(path, benchSave(strings.Replace(rows, "90", "95", 1)), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SyncFile(t.Context(), path); err != nil {
		t.Fatal(err)
	}
	receipts := s.Store.LoadState().BenchReceipts["q8f3k2abcdefghij"]
	if posts.Load() != 3 || receipts["bench_7"].Outcome != "applied" || receipts["bench_8"].Outcome != "refused" {
		t.Fatal("wrong bench receipts")
	}
	data, err := os.ReadFile(filepath.Join(addon, "Data.lua"))
	if err != nil {
		t.Fatal(err)
	}
	root, err := lua.Root(data, "TigerQuartermasterData")
	count, _ := root["bench_nights_30d"].Fields()["Alder"].Integer()
	outcomes := root["bench_receipts"].Fields()["q8f3k2abcdefghij"].Fields()
	applied, _ := outcomes["bench_7"].String()
	refused, _ := outcomes["bench_8"].String()
	if err != nil || count != 3 || applied != "applied" || refused != "refused" {
		t.Fatalf("officer state lost the count: %s", data)
	}
}

func TestBenchRejectsInvalidSpans(t *testing.T) {
	for _, change := range [][2]string{{"bench_7", "bad id"}, {"512", "0"}, {"Alder", " "}, {"=0,", "=-1,"}, {"=0,", "=90,"}, {"=0,", "=0.1,"}, {"90", "601"}, {`["from_minute"]=0,`, ""}} {
		out, err := ParseOutbox(benchSave(strings.Replace(benchRow, change[0], change[1], 1)))
		if err != nil || len(out.bench) != 0 {
			t.Fatalf("invalid span %v: %v", change, err)
		}
	}
}

func TestBenchFailureStillRefreshesOfficerState(t *testing.T) {
	for _, status := range []int{404, 503} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/addon/bench":
					rw.WriteHeader(status)
				case "/api/addon/state":
					io.WriteString(rw, `{"acked_seq":1,"state":{"schema":2,"bench_nights_30d":{"Alder":4}}}`)
				default:
					t.Error("unexpected request")
				}
			}))
			defer server.Close()
			c, _ := api.New(server.URL, "officer", "test")
			s, path, addon := newSyncer(t, c)
			if err := s.Store.SaveConfig(config.Config{Token: "officer"}); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, benchSave(benchRow), 0600); err != nil {
				t.Fatal(err)
			}
			res, err := s.SyncFile(t.Context(), path)
			var refusal *api.Error
			if !errors.As(err, &refusal) || refusal.Status != status {
				t.Fatalf("missing bench failure: %v", err)
			}
			data, err := os.ReadFile(filepath.Join(addon, "Data.lua"))
			if err != nil || !res.Wrote || res.Acked != 1 || !strings.Contains(string(data), "Alder") {
				t.Fatalf("missing officer refresh: %v, %v", res, err)
			}
		})
	}
}

func TestBenchStateFailureKeepsLootAckAndGap(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/addon/sync":
			io.WriteString(rw, `{"acked_seq":1,"state":{"schema":2}}`)
		case "/api/addon/bench":
			io.WriteString(rw, `{"ok":true}`)
		case "/api/addon/state":
			rw.WriteHeader(404)
		default:
			t.Error("unexpected request")
		}
	}))
	defer server.Close()
	c, _ := api.New(server.URL, "officer", "test")
	s, path, _ := newSyncer(t, c)
	if err := s.Store.SaveConfig(config.Config{Token: "officer"}); err != nil {
		t.Fatal(err)
	}
	save := strings.Replace(string(benchSave(benchRow)), strings.TrimSuffix(savedVariables(0), "}\n"), strings.TrimSuffix(savedVariables(0, 1, 3), "}\n"), 1)
	if err := os.WriteFile(path, []byte(save), 0600); err != nil {
		t.Fatal(err)
	}
	res, err := s.SyncFile(t.Context(), path)
	var refusal *api.Error
	if !errors.Is(err, ErrSequenceGap) || !errors.As(err, &refusal) || refusal.Status != 404 || res.Acked != 1 || s.Store.LoadState().Acked["q8f3k2abcdefghij"] != 1 {
		t.Fatalf("lost ack, gap or state error: %v, %v", res, err)
	}
}

func TestBenchSkipsExplicitNilEntriesBeforeQueueLimit(t *testing.T) {
	rows := strings.Repeat("nil,", 16) + benchRow
	out, err := ParseOutbox(benchSave(rows))
	if err != nil {
		t.Fatal(err)
	}
	if len(out.bench) != 1 || out.bench[0].ID != "bench_7" {
		t.Fatalf("bench queue with 16 nil entries before valid command = %+v, want [bench_7]", out.bench)
	}

	var over strings.Builder
	over.WriteString(strings.Repeat("nil,", 16))
	for i := range 17 {
		if i > 0 {
			over.WriteByte(',')
		}
		over.WriteString(strings.Replace(benchRow, "bench_7", "bench_"+string(rune('a'+i)), 1))
	}
	outOver, err := ParseOutbox(benchSave(over.String()))
	if err != nil {
		t.Fatal(err)
	}
	if len(outOver.bench) != 0 {
		t.Fatalf("bench queue with 17 non-nil commands should be discarded, got %d", len(outOver.bench))
	}
}
