package api

import (
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func newClient(t *testing.T, h http.Handler) *Client {
	t.Helper()

	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)

	c, err := New(srv.URL, "tok", "test")
	if err != nil {
		t.Fatal(err)
	}

	c.Backoff = func(int) time.Duration { return time.Millisecond }

	return c
}

func TestLinkSendsCodeAndReturnsToken(t *testing.T) {
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]string

		_ = json.NewDecoder(r.Body).Decode(&body)

		if r.Method != "POST" || r.URL.Path != "/api/addon/link" || body["code"] != "ABCD-1234" || body["install_name"] != "Mel PC" {
			t.Errorf("bad request: %s %s %v", r.Method, r.URL.Path, body)
		}

		_, _ = w.Write([]byte(`{"token":"` + hex.EncodeToString(make([]byte, 32)) + `","member":"Alder"}`))
	}))

	got, err := c.Link(context.Background(), "ABCD-1234", "Mel PC")
	if err != nil || got.Member != "Alder" || len(got.Token) != 64 {
		t.Fatalf("got %+v err %v", got, err)
	}
}

func TestLinkIsNotRetried(t *testing.T) {
	var calls atomic.Int32

	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(500)
	}))

	if _, err := c.Link(context.Background(), "X", "n"); err == nil {
		t.Fatal("want an error")
	}

	if calls.Load() != 1 {
		t.Fatalf("link called %d times", calls.Load())
	}
}

func TestLinkBadCode(t *testing.T) {
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(400)
		_, _ = w.Write([]byte(`{"error":"bad_code"}`))
	}))

	_, err := c.Link(context.Background(), "X", "n")
	e, ok := err.(*Error)

	if !ok || e.Code != "bad_code" || e.Status != 400 || IsRevoked(err) {
		t.Fatalf("got %#v", err)
	}
}

func TestSyncSendsBearerAndEvents(t *testing.T) {
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			InstallID    string            `json:"install_id"`
			AddonVersion string            `json:"addon_version"`
			Events       []json.RawMessage `json:"events"`
		}

		_ = json.NewDecoder(r.Body).Decode(&body)

		if r.Header.Get("Authorization") != "Bearer tok" || body.InstallID != "abc" || body.AddonVersion != "0.14.16" || len(body.Events) != 2 {
			t.Errorf("bad request: %v %+v", r.Header, body)
		}

		_, _ = w.Write([]byte(`{"acked_seq":2,"state":{"schema":1}}`))
	}))

	got, err := c.Sync(context.Background(), "abc", []json.RawMessage{json.RawMessage(`{"seq":1}`), json.RawMessage(`{"seq":2}`)}, "0.14.16")
	if err != nil || got.AckedSeq != 2 || string(got.State) != `{"schema":1}` {
		t.Fatalf("got %+v err %v", got, err)
	}
}

func TestStateSendsLegendaryWriterBindingParameters(t *testing.T) {
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("install_id") != "synthetic-officer" || r.URL.Query().Get("addon_version") != "0.14.16" {
			t.Errorf("missing writer binding parameters: %s", r.URL.RawQuery)
		}
		_, _ = w.Write([]byte(`{"acked_seq":0,"state":{"schema":3}}`))
	}))
	if _, err := c.State(context.Background(), "synthetic-officer", "0.14.16"); err != nil {
		t.Fatal(err)
	}
}

func TestRevokedTokenFailsAtOnceWithoutRetry(t *testing.T) {
	var calls atomic.Int32

	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(401)
		_, _ = w.Write([]byte(`{"error":"unauthorized"}`))
	}))

	_, err := c.Sync(context.Background(), "abc", nil, "")

	if !IsRevoked(err) || calls.Load() != 1 {
		t.Fatalf("err %v calls %d", err, calls.Load())
	}
}

func TestTooLargeIsReported(t *testing.T) {
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(413)
		_, _ = w.Write([]byte(`{"error":"too_large"}`))
	}))

	_, err := c.Sync(context.Background(), "abc", nil, "")

	if !IsTooLarge(err) || !IsPermanent(err) {
		t.Fatalf("got %v", err)
	}
}

func TestServerErrorsAreRetried(t *testing.T) {
	var calls atomic.Int32

	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) < 3 {
			w.WriteHeader(503)

			return
		}

		_, _ = w.Write([]byte(`{"acked_seq":0,"state":{}}`))
	}))

	if _, err := c.State(context.Background(), "abc", ""); err != nil || calls.Load() != 3 {
		t.Fatalf("err %v calls %d", err, calls.Load())
	}
}

func TestRetriesGiveUp(t *testing.T) {
	var calls atomic.Int32

	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(502)
	}))

	err := func() error { _, e := c.State(context.Background(), "", ""); return e }()

	if err == nil || IsPermanent(err) || calls.Load() != 3 {
		t.Fatalf("err %v calls %d", err, calls.Load())
	}
}

func TestStateQueryAndLatest(t *testing.T) {
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/addon/state":
			if r.URL.Query().Get("install_id") != "abcdefghijklmnop" {
				t.Errorf("query: %s", r.URL.RawQuery)
			}

			_, _ = w.Write([]byte(`{"acked_seq":5,"state":{}}`))
		case "/api/addon/latest":
			_, _ = w.Write([]byte(`{"addon":{"version":"0.3.0","sha256":"aa","size":3,"path":"/downloads/a.zip"},
				"uploader":{"version":"0.1.0","linux-amd64":{"sha256":"bb","size":4,"path":"/downloads/u"}}}`))
		}
	}))

	if r, err := c.State(context.Background(), "abcdefghijklmnop", ""); err != nil || r.AckedSeq != 5 {
		t.Fatalf("%+v %v", r, err)
	}

	l, err := c.Latest(context.Background())
	if err != nil || l.Addon.Version != "0.3.0" || l.UploaderVersion != "0.1.0" || l.Uploader["linux-amd64"].Size != 4 || len(l.Uploader) != 1 {
		t.Fatalf("%+v %v", l, err)
	}
}

func asset(body []byte, path string) Asset {
	sum := sha256.Sum256(body)

	return Asset{SHA256: hex.EncodeToString(sum[:]), Size: int64(len(body)), Path: path}
}

func TestDownloadChecksSizeAndHash(t *testing.T) {
	body := []byte("hello zip bytes")

	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tok" {
			w.WriteHeader(401)

			return
		}

		_, _ = io.WriteString(w, string(body))
	}))

	got, err := c.Download(context.Background(), asset(body, "/downloads/a.zip"))
	if err != nil || string(got) != string(body) {
		t.Fatalf("%q %v", got, err)
	}

	bad := asset(body, "/downloads/a.zip")
	bad.SHA256 = asset([]byte("other"), "").SHA256

	if _, err := c.Download(context.Background(), bad); err == nil {
		t.Fatal("a hash mismatch must fail")
	}

	short := asset(body, "/downloads/a.zip")
	short.Size++

	if _, err := c.Download(context.Background(), short); err == nil {
		t.Fatal("a size mismatch must fail")
	}
}

func TestDownloadRefusesOddPaths(t *testing.T) {
	c := newClient(t, http.NotFoundHandler())

	for _, p := range []string{"/api/addon/state", "/downloads/../api", "https://evil.example/downloads/a", "//evil/downloads/a", "/downloads/a?x=1", "downloads/a"} {
		if _, err := c.Download(context.Background(), asset([]byte("x"), p)); err == nil {
			t.Errorf("path %q must be refused", p)
		}
	}
}

func TestNewRefusesPlainHTTPToARemoteHost(t *testing.T) {
	if _, err := New("http://tigerteam.gg", "t", ""); err == nil {
		t.Fatal("plain http to a remote host must be refused")
	}

	if _, err := New("https://tigerteam.gg", "t", ""); err != nil {
		t.Fatal(err)
	}
}

const (
	linkRequestID = "0123456789abcdef0123456789abcdef"
	linkSecret    = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
)

func startHandler(t *testing.T, address func(base string) string, base *string) http.HandlerFunc {
	t.Helper()

	return func(w http.ResponseWriter, r *http.Request) {
		var body map[string]string

		_ = json.NewDecoder(r.Body).Decode(&body)

		if r.Method != "POST" || r.URL.Path != "/api/addon/link/start" || body["install_name"] != "Mel PC" {
			t.Errorf("bad request: %s %s %v", r.Method, r.URL.Path, body)
		}

		_ = json.NewEncoder(w).Encode(map[string]any{"request_id": linkRequestID, "poll_secret": linkSecret, "url": address(*base), "expires_in": 600})
	}
}

func TestLinkStartReturnsTheLinkPageOfTheSameSite(t *testing.T) {
	var base string

	c := newClient(t, startHandler(t, func(b string) string { return b + "/officers/addon/link/" + linkRequestID }, &base))
	base = c.Base
	c.Token = ""

	got, err := c.LinkStart(context.Background(), "Mel PC")
	if err != nil || got.RequestID != linkRequestID || got.PollSecret != linkSecret || got.ExpiresIn != 600 || got.URL != base+"/officers/addon/link/"+linkRequestID {
		t.Fatalf("got %+v err %v", got, err)
	}
}

func TestLinkStartRefusesAddressesThatAreNotTheLinkPage(t *testing.T) {
	for name, address := range map[string]func(string) string{
		"another host":    func(string) string { return "https://evil.test/officers/addon/link/" + linkRequestID },
		"another path":    func(b string) string { return b + "/events" },
		"another request": func(b string) string { return b + "/officers/addon/link/" + strings.Repeat("0", 32) },
		"a query":         func(b string) string { return b + "/officers/addon/link/" + linkRequestID + "?x=1" },
		"a fragment":      func(b string) string { return b + "/officers/addon/link/" + linkRequestID + "#x" },
		"user info": func(b string) string {
			return "http://u:p@" + b[len("http://"):] + "/officers/addon/link/" + linkRequestID
		},
		"a file": func(string) string { return "file:///etc/passwd" },
		"empty":  func(string) string { return "" },
	} {
		var base string

		c := newClient(t, startHandler(t, address, &base))
		base = c.Base

		if _, err := c.LinkStart(context.Background(), "Mel PC"); err == nil {
			t.Errorf("%s must be refused", name)
		}
	}
}

func TestLinkPollAnswers(t *testing.T) {
	answers := map[string]string{
		"pending": `{"status":"pending"}`,
		"expired": `{"status":"expired"}`,
		"linked":  `{"status":"linked","token":"` + linkSecret + `","member":"Alder"}`,
	}

	for status, reply := range answers {
		c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var body map[string]string

			_ = json.NewDecoder(r.Body).Decode(&body)

			if r.URL.Path != "/api/addon/link/poll" || body["request_id"] != linkRequestID || body["poll_secret"] != linkSecret || r.Header.Get("Authorization") != "" {
				t.Errorf("bad request: %s %v", r.URL.Path, body)
			}

			_, _ = w.Write([]byte(reply))
		}))
		c.Token = ""

		got, err := c.LinkPoll(context.Background(), linkRequestID, linkSecret)
		if err != nil || got.Status != status || (status == "linked" && (got.Token != linkSecret || got.Member != "Alder")) {
			t.Errorf("%s: %+v %v", status, got, err)
		}
	}
}

func TestLinkPollRefusesOddAnswersAndIsNotRetried(t *testing.T) {
	for _, reply := range []string{`{"status":"linked"}`, `{"status":"linked","token":"short","member":"A"}`, `{"status":"linked","token":"` + linkSecret + `"}`, `{"status":"later"}`, `{}`} {
		c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(reply)) }))

		if _, err := c.LinkPoll(context.Background(), linkRequestID, linkSecret); err == nil {
			t.Errorf("%s must be refused", reply)
		}
	}

	var calls atomic.Int32

	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls.Add(1); w.WriteHeader(500) }))

	if _, err := c.LinkPoll(context.Background(), linkRequestID, linkSecret); err == nil || calls.Load() != 1 {
		t.Fatalf("a poll is asked once: calls %d err %v", calls.Load(), err)
	}
}

func TestInstallPollReturnsTheUpdateKeyAndDropsOneThatIsNotValid(t *testing.T) {
	for reply, want := range map[string]string{
		`{"status":"ready","grant":"` + linkSecret + `","expires_in":600,"update_key":"` + linkSecret + `"}`: linkSecret,
		`{"status":"ready","grant":"` + linkSecret + `","expires_in":600,"update_key":"short"}`:              "",
		`{"status":"ready","grant":"` + linkSecret + `","expires_in":600}`:                                   "",
	} {
		c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(reply)) }))
		got, err := c.InstallPoll(context.Background(), linkRequestID, linkSecret)

		if err != nil || got.Status != InstallReady || got.Grant != linkSecret || got.UpdateKey != want {
			t.Errorf("%s: %+v %v", reply, got, err)
		}
	}
}

func TestInstallForgetSendsTheKeyAsBearer(t *testing.T) {
	var seen string

	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/addon/install/forget" {
			t.Errorf("%s %s", r.Method, r.URL.Path)
		}

		seen = r.Header.Get("Authorization")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))

	if err := c.InstallForget(context.Background()); err != nil || seen != "Bearer tok" {
		t.Fatalf("%v %q", err, seen)
	}

	c = newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"unauthorized"}`))
	}))

	if err := c.InstallForget(context.Background()); !IsRevoked(err) {
		t.Fatalf("an unknown key is a 401: %v", err)
	}
}

func writeCached(w http.ResponseWriter, r *http.Request, tag, body string) {
	w.Header().Set("ETag", tag)
	if r.Header.Get("If-None-Match") == tag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	_, _ = w.Write([]byte(body))
}

func TestStateAndLatestUseETagAndSyncGzipsLargeBodies(t *testing.T) {
	var stateCalls, latestCalls int
	var gotGzip bool
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/addon/state":
			stateCalls++
			writeCached(w, r, `"abc"`, `{"acked_seq":7,"state":{"ok":true}}`)
		case "/api/addon/latest":
			latestCalls++
			writeCached(w, r, `"lat"`, `{"addon":{"version":"1.0.0","sha256":"`+strings.Repeat("0", 64)+`","size":10,"path":"/downloads/a.zip"},"uploader":{"version":"1.0.0"}}`)
		case "/api/addon/sync":
			if r.Header.Get("Content-Encoding") == "gzip" {
				gr, err := gzip.NewReader(r.Body)
				if err != nil {
					t.Fatalf("gzip reader: %v", err)
				}
				defer gr.Close()
				var body map[string]any
				if err := json.NewDecoder(gr).Decode(&body); err != nil {
					t.Fatalf("decode gzipped sync: %v", err)
				}
				gotGzip = true
			}
			_, _ = w.Write([]byte(`{"acked_seq":8,"state":{"ok":true}}`))
		}
	}))

	r1, err := c.State(context.Background(), "inst-1", "")
	if err != nil || r1.NotModified || r1.AckedSeq != 7 {
		t.Fatalf("first state: %+v %v", r1, err)
	}
	r2, err := c.State(context.Background(), "inst-1", "")
	if err != nil || !r2.NotModified {
		t.Fatalf("second state should be 304: %+v %v", r2, err)
	}

	l1, err := c.Latest(context.Background())
	if err != nil || l1.Addon.Version != "1.0.0" {
		t.Fatalf("first latest: %+v %v", l1, err)
	}
	l2, err := c.Latest(context.Background())
	if err != nil || l2.Addon.Version != "1.0.0" || latestCalls != 2 {
		t.Fatalf("second latest should reuse cache on 304: %+v %v calls=%d", l2, err, latestCalls)
	}

	bigEvent := json.RawMessage(`{"seq":1,"pad":"` + strings.Repeat("0", 2048) + `"}`)
	if _, err := c.Sync(context.Background(), "inst-1", []json.RawMessage{bigEvent}, ""); err != nil {
		t.Fatalf("gzip sync: %v", err)
	}
	if !gotGzip {
		t.Fatalf("expected gzip Content-Encoding for large sync payload")
	}
	// Sync clears cached state ETag, so the next State call gets a fresh 200.
	r3, err := c.State(context.Background(), "inst-1", "")
	if err != nil || r3.NotModified || stateCalls != 3 {
		t.Fatalf("state after sync should fetch fresh 200: %+v %v calls=%d", r3, err, stateCalls)
	}
}

func TestLatestDecodeFailureDoesNotPoisonCachedETag(t *testing.T) {
	step := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		step++
		inm := r.Header.Get("If-None-Match")
		switch step {
		case 1:
			w.Header().Set("ETag", `"v1"`)
			_, _ = w.Write([]byte(`{"addon":{"version":"1.0.0","url":"/a1.zip","sha256":"aa"}}`))
		case 2:
			w.Header().Set("ETag", `"v2"`)
			_, _ = w.Write([]byte(`{not valid json`))
		case 3:
			if inm == `"v2"` {
				w.Header().Set("ETag", `"v2"`)
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("ETag", `"v2"`)
			_, _ = w.Write([]byte(`{"addon":{"version":"2.0.0","url":"/a2.zip","sha256":"bb"}}`))
		}
	}))
	defer srv.Close()

	c, err := New(srv.URL, "tok", "test")
	if err != nil {
		t.Fatal(err)
	}
	c.Attempts = 1

	l1, err := c.Latest(context.Background())
	if err != nil || l1.Addon.Version != "1.0.0" {
		t.Fatalf("first latest: %+v %v", l1, err)
	}
	if _, err := c.Latest(context.Background()); err == nil {
		t.Fatal("expected decode error on invalid v2 body")
	}
	l3, err := c.Latest(context.Background())
	if err != nil || l3.Addon.Version != "2.0.0" {
		t.Fatalf("third latest should fetch v2, not return stale v1: %+v %v", l3, err)
	}
}

func TestRaiderLatestStrategiesCalendarETagAndSyncGzip(t *testing.T) {
	var raiderCalls, stratCalls, calCalls int
	var craftsGzip, talentsGzip bool

	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/addon/raider-latest":
			raiderCalls++
			writeCached(w, r, `"r1"`, `{"addon":{"version":"2.0.0","sha256":"`+strings.Repeat("0", 64)+`","size":10,"path":"/downloads/a.zip"},"installer":{"version":"2.0.0"}}`)
		case "/api/addon/strategies":
			stratCalls++
			writeCached(w, r, `"s1"`, `{"schema":1,"revision":"s1-abc","strategies":[]}`)
		case "/api/addon/calendar":
			calCalls++
			writeCached(w, r, `"k1"`, `{"schema":1,"revision":"k1-abc","events":[]}`)
		case "/api/addon/calendar/action":
			_, _ = w.Write([]byte(`{"outcome":"applied","reason":"","message":"Done.","event_id":"","result":"edited"}`))
		case "/api/addon/crafts/sync":
			if r.Header.Get("Content-Encoding") == "gzip" {
				gr, err := gzip.NewReader(r.Body)
				if err != nil {
					t.Fatalf("crafts gzip reader: %v", err)
				}
				defer gr.Close()
				var body map[string]any
				if err := json.NewDecoder(gr).Decode(&body); err != nil {
					t.Fatalf("decode gzipped crafts: %v", err)
				}
				craftsGzip = true
			}
			_, _ = w.Write([]byte(`{"changed":false,"etag":"c1","results":[{"index":0,"status":"duplicate","reason":""}]}`))
		case "/api/addon/talents/sync":
			if r.Header.Get("Content-Encoding") == "gzip" {
				gr, err := gzip.NewReader(r.Body)
				if err != nil {
					t.Fatalf("talents gzip reader: %v", err)
				}
				defer gr.Close()
				var body map[string]any
				if err := json.NewDecoder(gr).Decode(&body); err != nil {
					t.Fatalf("decode gzipped talents: %v", err)
				}
				talentsGzip = true
			}
			_, _ = w.Write([]byte(`{"results":[{"index":0,"status":"applied","reason":""}]}`))
		}
	}))

	rl1, err := c.RaiderLatest(context.Background())
	if err != nil || rl1.Addon.Version != "2.0.0" {
		t.Fatalf("first raider-latest: %+v %v", rl1, err)
	}
	rl2, err := c.RaiderLatest(context.Background())
	if err != nil || rl2.Addon.Version != "2.0.0" || raiderCalls != 2 {
		t.Fatalf("second raider-latest should reuse cache on 304: %+v %v calls=%d", rl2, err, raiderCalls)
	}

	s1, err := c.Strategies(context.Background())
	if err != nil || len(s1) == 0 {
		t.Fatalf("first strategies: %s %v", s1, err)
	}
	s2, err := c.Strategies(context.Background())
	if err != nil || string(s2) != string(s1) || stratCalls != 2 {
		t.Fatalf("second strategies should reuse cache on 304: %s %v calls=%d", s2, err, stratCalls)
	}

	k1, err := c.Calendar(context.Background())
	if err != nil || len(k1) == 0 {
		t.Fatalf("first calendar: %s %v", k1, err)
	}
	k2, err := c.Calendar(context.Background())
	if err != nil || string(k2) != string(k1) || calCalls != 2 {
		t.Fatalf("second calendar should reuse cache on 304: %s %v calls=%d", k2, err, calCalls)
	}
	if _, err := c.CalendarAction(context.Background(), []byte(`{"command_id":"cmd-1-aaaaaa"}`)); err != nil {
		t.Fatalf("calendar action: %v", err)
	}
	// Action clears cached ETag so the next read fetches a fresh 200.
	k3, err := c.Calendar(context.Background())
	if err != nil || string(k3) != string(k1) || calCalls != 3 {
		t.Fatalf("calendar after action: %s %v calls=%d", k3, err, calCalls)
	}

	bigOp := json.RawMessage(`{"pad":"` + strings.Repeat("0", 2048) + `"}`)
	if _, err := c.SyncCrafts(context.Background(), CraftRequest{KnownETag: "c1", Operations: []json.RawMessage{bigOp}}); err != nil {
		t.Fatalf("gzip crafts sync: %v", err)
	}
	if !craftsGzip {
		t.Fatal("expected gzip Content-Encoding for large crafts sync payload")
	}

	if _, err := c.SyncTalents(context.Background(), RowsRequest{Observations: []json.RawMessage{bigOp}}); err != nil {
		t.Fatalf("gzip talents sync: %v", err)
	}
	if !talentsGzip {
		t.Fatal("expected gzip Content-Encoding for large talents sync payload")
	}
}

func TestAnUnaskedNotModifiedIsAnErrorAndNotAPanic(t *testing.T) {
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNotModified)
	}))
	c.Attempts = 1

	if _, err := c.Latest(context.Background()); err == nil {
		t.Fatal("Latest accepted a 304 that it did not ask for")
	}
	if _, err := c.RaiderLatest(context.Background()); err == nil {
		t.Fatal("RaiderLatest accepted a 304 that it did not ask for")
	}
	if _, err := c.Strategies(context.Background()); err == nil {
		t.Fatal("Strategies accepted a 304 that it did not ask for")
	}
	if _, err := c.Calendar(context.Background()); err == nil {
		t.Fatal("Calendar accepted a 304 that it did not ask for")
	}
}

func writeTruncated409(t *testing.T, w http.ResponseWriter) {
	t.Helper()
	hj, ok := w.(http.Hijacker)
	if !ok {
		t.Fatal("response writer does not support hijacking")
	}
	conn, buf, err := hj.Hijack()
	if err != nil {
		t.Fatal(err)
	}
	_, _ = buf.WriteString("HTTP/1.1 409 Conflict\r\nContent-Length: 40\r\nContent-Type: application/json\r\n\r\n{\"error\":\"half")
	_ = buf.Flush()
	_ = conn.Close()
}

func TestTruncated409ReturnsUnexpectedEOFAndRetries(t *testing.T) {
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		writeTruncated409(t, w)
	}))

	outcome, err := c.FeedAction(context.Background(), "/api/addon/bench", []byte(`{}`))
	if !errors.Is(err, io.ErrUnexpectedEOF) || outcome != "" {
		t.Fatalf("FeedAction on truncated 409 = (%q, %v), want unexpected EOF", outcome, err)
	}

	var calls atomic.Int32
	c2 := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if calls.Add(1) == 1 {
			writeTruncated409(t, w)
			return
		}
		_, _ = w.Write([]byte(`{"acked_seq":1,"state":{}}`))
	}))

	got, err := c2.Sync(context.Background(), "abc", nil, "")
	if err != nil || got.AckedSeq != 1 || calls.Load() != 2 {
		t.Fatalf("Sync after truncated 409 = (%+v, %v) calls=%d, want retry success", got, err, calls.Load())
	}
}
