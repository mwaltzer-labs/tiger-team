package diagnostics

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
)

const goodEntry = `{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="CHAT_MSG_SYSTEM@ClientAdapter.lua:1084"},`

func save(extra string) []byte {
	return []byte(`TigerQuartermasterDB = {["install_id"]="q8f3k2abcdefghij",` + extra + `}`)
}

func list(entries ...string) string {
	return `["diagnostics"]={` + strings.Join(entries, "") + `},`
}

func TestReadKeepsOnlyTheThreeFieldsOfValidReports(t *testing.T) {
	got, err := Read(save(list(
		goodEntry,
		`{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="slash"},`,
		`{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="OnUpdate@Main.lua:12"},`,
	)))

	if err != nil || len(got) != 3 {
		t.Fatalf("reports %v err %v", got, err)
	}

	if got[0] != (api.DiagnosticReport{Version: "0.14.9", Code: "addon_action_failed", Context: "CHAT_MSG_SYSTEM@ClientAdapter.lua:1084"}) {
		t.Fatalf("first report: %+v", got[0])
	}
}

func TestReadAddonFailures(t *testing.T) {
	for _, label := range labels {
		context := label + "@ClientAdapter.lua:2274"
		got, err := Read(save(list(strings.Replace(goodEntry, "CHAT_MSG_SYSTEM@ClientAdapter.lua:1084", context, 1))))
		if err != nil || len(got) != 1 || got[0].Context != context {
			t.Fatalf("%s: reports %v, error %v", label, got, err)
		}
	}
	for _, required := range []string{"GUILDBANKFRAME_CLOSED", "PLAYER_INTERACTION_MANAGER_FRAME_HIDE", "TAXIMAP_OPENED"} {
		context := required + "@ClientAdapter.lua:2274"
		got, err := Read(save(list(strings.Replace(goodEntry, "CHAT_MSG_SYSTEM@ClientAdapter.lua:1084", context, 1))))
		if err != nil || len(got) != 1 || got[0].Context != context {
			t.Fatalf("required label %s was rejected: reports %v, error %v", required, got, err)
		}
	}
}

func TestReadIgnoresOldFilesAndOptOuts(t *testing.T) {
	for name, src := range map[string][]byte{
		"no field (older addon)": save(``),
		"empty list":             save(list()),
		"opt out":                save(`["diagnostics_disabled"]=true,` + list(goodEntry)),
		"opt out as text":        save(`["diagnostics_disabled"]="true",` + list(goodEntry)),
		"opt out as number":      save(`["diagnostics_disabled"]=1,` + list(goodEntry)),
		"list is not a table":    save(`["diagnostics"]="x",`),
		"opt out as table":       save(`["diagnostics_disabled"]={},` + list(goodEntry)),
		"not a table":            []byte(`TigerQuartermasterDB = 5`),
		"no variable":            []byte(`Other = {}`),
	} {
		if got, err := Read(src); err != nil || len(got) != 0 {
			t.Errorf("%s: %v %v", name, got, err)
		}
	}

	if got, _ := Read(save(`["diagnostics_disabled"]=false,` + list(goodEntry))); len(got) != 1 {
		t.Fatalf("diagnostics_disabled=false must send: %v", got)
	}
}

func TestReadRefusesAnythingOutsideTheExactSchema(t *testing.T) {
	bad := []string{
		strings.Replace(goodEntry, "ClientAdapter.lua", "Player.lua", 1),
		strings.Replace(goodEntry, "CHAT_MSG_SYSTEM", "UNKNOWN", 1),
		`{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="slash",["error"]="raw message"},`,
		`{["version"]="0.14.9",["code"]="addon_action_failed"},`,
		`{["version"]="0.14",["code"]="addon_action_failed",["context"]="slash"},`,
		`{["version"]="0.014.9",["code"]="addon_action_failed",["context"]="slash"},`,
		`{["version"]="0.14.9",["code"]="other_code",["context"]="slash"},`,
		`{["version"]=14,["code"]="addon_action_failed",["context"]="slash"},`,
		`{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="chat_msg_system"},`,
		`{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="Alder Stone"},`,
		`{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="slash@Main.lua:0"},`,
		`{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="slash@Main.lua:123456"},`,
		`{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="slash@C:\\Users\\Alder\\Main.lua:5"},`,
		`{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="slash@Main.lua:5\n"},`,
		`{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="` + strings.Repeat("A", 41) + `"},`,
		`"text",`,
	}

	for _, entry := range bad {
		if got, err := Read(save(list(entry, goodEntry))); err != nil || len(got) != 1 {
			t.Errorf("%s: kept %v err %v", entry, got, err)
		}
	}
}

func TestReadTakesAtMostEightEntries(t *testing.T) {
	entries := make([]string, 12)

	for i := range entries {
		entries[i] = fmt.Sprintf(`{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="slash@Main.lua:%d"},`, i+1)
	}

	got, err := Read(save(list(entries...)))

	if err != nil || len(got) != MaxReports || got[7].Context != "slash@Main.lua:8" {
		t.Fatalf("%d reports, err %v", len(got), err)
	}
}

func TestReadRejectsATextThatIsNotAnAddonSave(t *testing.T) {
	if _, err := Read([]byte("not lua {")); err == nil {
		t.Fatal("a broken file must be an error")
	}
}

type fakeSender struct {
	calls     [][]api.DiagnosticReport
	uploaders []*api.DiagnosticUploader
	errs      []error
}

func (f *fakeSender) Diagnostics(_ context.Context, reports []api.DiagnosticReport, uploader *api.DiagnosticUploader) error {
	f.calls = append(f.calls, reports)
	f.uploaders = append(f.uploaders, uploader)

	if len(f.errs) >= len(f.calls) {
		return f.errs[len(f.calls)-1]
	}

	return nil
}

func write(t *testing.T, path string, src []byte, mod time.Time) {
	t.Helper()

	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(path, src, 0o600); err != nil {
		t.Fatal(err)
	}

	if err := os.Chtimes(path, mod, mod); err != nil {
		t.Fatal(err)
	}
}

func TestSendDeduplicatesUnchangedReportsAndSendsNewOnes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "TigerQuartermaster.lua")
	now := time.Unix(1_800_000_000, 0)
	c := &fakeSender{}
	r := &Reporter{}

	write(t, path, save(list(goodEntry)), now)

	for range 3 {
		if err := r.Send(context.Background(), c, []string{path}, now); err != nil {
			t.Fatal(err)
		}
	}

	if len(c.calls) != 1 {
		t.Fatalf("the same file was sent %d times", len(c.calls))
	}

	// The game saves the file again with the same reports: a new stamp, the same content.
	write(t, path, save(list(goodEntry)), now.Add(time.Minute))
	_ = r.Send(context.Background(), c, []string{path}, now)

	if len(c.calls) != 1 {
		t.Fatalf("unchanged reports went out again: %d calls", len(c.calls))
	}

	write(t, path, save(list(goodEntry, `{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="minimap"},`)), now.Add(2*time.Minute))
	_ = r.Send(context.Background(), c, []string{path}, now)

	if len(c.calls) != 2 || len(c.calls[1]) != 2 {
		t.Fatalf("a changed list must be sent whole: %v", c.calls)
	}
}

func TestSendNeverSendsAnOptOutOrAnOldFile(t *testing.T) {
	dir := t.TempDir()
	now := time.Unix(1_800_000_000, 0)
	c := &fakeSender{}
	off, old, broken := filepath.Join(dir, "a.lua"), filepath.Join(dir, "b.lua"), filepath.Join(dir, "c.lua")

	write(t, off, save(`["diagnostics_disabled"]=true,`+list(goodEntry)), now)
	write(t, old, save(``), now)
	write(t, broken, []byte("{{"), now)

	if err := (&Reporter{}).Send(context.Background(), c, []string{off, old, broken, filepath.Join(dir, "missing.lua")}, now); err != nil || len(c.calls) != 0 {
		t.Fatalf("calls %v err %v", c.calls, err)
	}
}

func TestSendRetriesAreBoundedAndWaitForTheirTime(t *testing.T) {
	path := filepath.Join(t.TempDir(), "TigerQuartermaster.lua")
	now := time.Unix(1_800_000_000, 0)
	down := &api.Error{Status: 503, Code: "retryable"}
	c := &fakeSender{errs: []error{down, down, down, down, down}}
	r := &Reporter{}

	write(t, path, save(list(goodEntry)), now)

	if err := r.Send(context.Background(), c, []string{path}, now); !errors.Is(err, down) {
		t.Fatalf("err %v", err)
	}

	_ = r.Send(context.Background(), c, []string{path}, now.Add(30*time.Second))

	if len(c.calls) != 1 {
		t.Fatal("a retry came before its time")
	}

	_ = r.Send(context.Background(), c, []string{path}, now.Add(time.Minute))
	_ = r.Send(context.Background(), c, []string{path}, now.Add(2*time.Minute))

	if len(c.calls) != 2 {
		t.Fatal("the second wait is longer than the first")
	}

	_ = r.Send(context.Background(), c, []string{path}, now.Add(6*time.Minute))
	_ = r.Send(context.Background(), c, []string{path}, now.Add(24*time.Hour))

	if len(c.calls) != 3 {
		t.Fatalf("%d tries: the retries must end after 3", len(c.calls))
	}

	// A new list starts again.
	write(t, path, save(list(goodEntry, `{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="slash"},`)), now.Add(48*time.Hour))
	c.errs = nil
	_ = r.Send(context.Background(), c, []string{path}, now.Add(48*time.Hour))

	if len(c.calls) != 4 {
		t.Fatalf("a new list was not sent: %d calls", len(c.calls))
	}
}

func TestSendStopsAtOnceOnARefusal(t *testing.T) {
	path := filepath.Join(t.TempDir(), "TigerQuartermaster.lua")
	now := time.Unix(1_800_000_000, 0)
	c := &fakeSender{errs: []error{&api.Error{Status: 400, Code: "bad_request"}}}
	r := &Reporter{}

	write(t, path, save(list(goodEntry)), now)

	if err := r.Send(context.Background(), c, []string{path}, now); err == nil {
		t.Fatal("the refusal must come back")
	}

	_ = r.Send(context.Background(), c, []string{path}, now.Add(time.Hour))

	if len(c.calls) != 1 {
		t.Fatalf("a refusal was sent again: %d calls", len(c.calls))
	}
}

func TestSentReportsSurviveARestart(t *testing.T) {
	dir, path := t.TempDir(), filepath.Join(t.TempDir(), "TigerQuartermaster.lua")
	now := time.Unix(1_800_000_000, 0)
	c := &fakeSender{}

	write(t, path, save(list(goodEntry)), now)
	_ = (&Reporter{Dir: dir, File: SentFile}).Send(context.Background(), c, []string{path}, now)
	_ = (&Reporter{Dir: dir, File: SentFile}).Send(context.Background(), c, []string{path}, now)

	if len(c.calls) != 1 {
		t.Fatalf("a restarted reporter sent the same reports again: %d calls", len(c.calls))
	}

	if info, err := os.Stat(filepath.Join(dir, SentFile)); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("sent file: %v %v", info, err)
	}

	// The cache holds a hash of the path, never the path.
	cache, _ := os.ReadFile(filepath.Join(dir, SentFile))

	if strings.Contains(string(cache), filepath.Base(path)) || strings.Contains(string(cache), filepath.Dir(path)) {
		t.Fatalf("the cache holds a path: %s", cache)
	}

	// A reporter with no folder keeps nothing.
	_ = (&Reporter{}).Send(context.Background(), c, []string{path}, now)

	if len(c.calls) != 2 {
		t.Fatalf("%d calls", len(c.calls))
	}
}

func TestTheOfficerAndTheInstallerKeepSeparateCachesAndRemoveOnlyTheirOwn(t *testing.T) {
	dir, path := t.TempDir(), filepath.Join(t.TempDir(), "TigerQuartermaster.lua")
	now := time.Unix(1_800_000_000, 0)
	c := &fakeSender{}

	write(t, path, save(list(goodEntry)), now)
	_ = (&Reporter{Dir: dir, File: SentFile}).Send(context.Background(), c, []string{path}, now)
	_ = (&Reporter{Dir: dir, File: InstallerSentFile}).Send(context.Background(), c, []string{path}, now)

	if len(c.calls) != 2 {
		t.Fatalf("one cache hid the reports from the other: %d calls", len(c.calls))
	}

	if err := Remove(dir, InstallerSentFile); err != nil {
		t.Fatal(err)
	}

	if _, err := os.Stat(filepath.Join(dir, InstallerSentFile)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the installer cache stayed: %v", err)
	}

	if _, err := os.Stat(filepath.Join(dir, SentFile)); err != nil {
		t.Fatalf("the officer cache went too: %v", err)
	}

	if err := Remove(dir, InstallerSentFile); err != nil {
		t.Fatalf("a cache that is not there is no error: %v", err)
	}
}

func TestAFileThatCannotBeReadIsReadAgainOnTheNextPass(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can read any file")
	}

	path := filepath.Join(t.TempDir(), "TigerQuartermaster.lua")
	now := time.Unix(1_800_000_000, 0)
	c := &fakeSender{}
	r := &Reporter{}

	write(t, path, save(list(goodEntry)), now)

	if err := os.Chmod(path, 0); err != nil {
		t.Fatal(err)
	}

	_ = r.Send(context.Background(), c, []string{path}, now)

	if len(c.calls) != 0 {
		t.Fatal("an unreadable file was sent")
	}

	// The same size and time: only a new read can find the reports.
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}

	_ = r.Send(context.Background(), c, []string{path}, now)

	if len(c.calls) != 1 {
		t.Fatalf("the failed read was remembered: %d calls", len(c.calls))
	}
}

func TestAnOptOutEndsTheRetryOfOlderReports(t *testing.T) {
	path := filepath.Join(t.TempDir(), "TigerQuartermaster.lua")
	now := time.Unix(1_800_000_000, 0)
	c := &fakeSender{errs: []error{&api.Error{Status: 503, Code: "retryable"}}}
	r := &Reporter{}

	write(t, path, save(list(goodEntry)), now)
	_ = r.Send(context.Background(), c, []string{path}, now)

	// The owner opts out while the retry waits.
	write(t, path, save(`["diagnostics_disabled"]=true,`+list(goodEntry)), now.Add(time.Second))
	_ = r.Send(context.Background(), c, []string{path}, now.Add(2*time.Minute))
	_ = r.Send(context.Background(), c, []string{path}, now.Add(time.Hour))

	if len(c.calls) != 1 {
		t.Fatalf("reports of an opted-out file were sent again: %d calls", len(c.calls))
	}
}

type slowSender struct{ calls int }

func (s *slowSender) Diagnostics(ctx context.Context, _ []api.DiagnosticReport, _ *api.DiagnosticUploader) error {
	s.calls++
	<-ctx.Done()

	return ctx.Err()
}

func TestOneSendCallEndsAfterTheBudgetForAllFilesTogether(t *testing.T) {
	dir := t.TempDir()
	now := time.Unix(1_800_000_000, 0)
	c := &slowSender{}
	r := &Reporter{budget: 50 * time.Millisecond}
	var paths []string

	for _, name := range []string{"a.lua", "b.lua", "c.lua"} {
		path := filepath.Join(dir, name)
		write(t, path, save(list(goodEntry)), now)
		paths = append(paths, path)
	}

	started := time.Now()

	if err := r.Send(context.Background(), c, paths, now); err == nil {
		t.Fatal("a send that ran out of time must return its error")
	}

	if took := time.Since(started); took > 2*time.Second {
		t.Fatalf("the call took %v", took)
	}

	if c.calls != 1 {
		t.Fatalf("%d requests: the budget is for all files together", c.calls)
	}
}

func TestRateLimitWaitsForTheWorkerWindow(t *testing.T) {
	path := filepath.Join(t.TempDir(), "TigerQuartermaster.lua")
	now := time.Unix(1_800_000_000, 0)
	limited := &api.Error{Status: 429, RetryAfter: 10 * time.Minute}
	c := &fakeSender{errs: []error{limited}}
	r := &Reporter{}
	write(t, path, save(list(goodEntry)), now)

	for _, minute := range []int{0, 1, 6, 9} {
		_ = r.Send(context.Background(), c, []string{path}, now.Add(time.Duration(minute)*time.Minute))
	}
	if len(c.calls) != 1 {
		t.Fatalf("sent before Retry-After expired: %d calls", len(c.calls))
	}
	if err := r.Send(context.Background(), c, []string{path}, now.Add(10*time.Minute)); err != nil {
		t.Fatal(err)
	}
	_ = r.Send(context.Background(), c, []string{path}, now.Add(20*time.Minute))
	if len(c.calls) != 2 {
		t.Fatalf("expected one retry of the unchanged file, got %d total calls", len(c.calls))
	}
}

func TestReadWithOptionalDiagnosticFields(t *testing.T) {
	if got, err := Read(save(`["diagnostic_details"]="x",` + list(goodEntry))); err != nil || len(got) != 1 || got[0].Detail != nil {
		t.Fatalf("a non-table detail must leave the report intact: %v %v", got, err)
	}
	if got, err := Read(save(`["diagnostics_disabled"]=nil,` + list(goodEntry))); err != nil || len(got) != 1 {
		t.Fatalf("a nil opt-out is not an opt-out: %v", got)
	}
	if got, err := Read(save(`["diagnostic_details"]={["0.14.9|CHAT_MSG_SYSTEM@ClientAdapter.lua:1084"]={["schema"]=2,["site"]="other",["category"]="unknown",["hits"]=1,["sessions"]=1}},` + list(goodEntry))); err != nil || len(got) != 1 || got[0].Detail == nil {
		t.Fatalf("the detail is joined: %v", got)
	}
}

func TestLoadTakesTheReadOfAChangedFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "A.lua")
	write(t, path, []byte("this is not read"), time.Unix(1795651200, 0))
	sender := &fakeSender{}
	reports := []api.DiagnosticReport{{Version: "0.14.11", Code: knownCode, Context: "action"}}
	var asked []string
	available := false
	r := &Reporter{Load: func(path string, size, modNS int64) ([]api.DiagnosticReport, bool) {
		asked = append(asked, fmt.Sprintf("%d %d", size, modNS))
		return reports, available
	}}
	now := time.Unix(1795651300, 0)

	// A file that the loader cannot give is forgotten, so the next pass asks again.
	if err := r.Send(context.Background(), sender, []string{path}, now); err != nil || len(sender.calls) != 0 || len(asked) != 1 {
		t.Fatalf("unread: %v %d %v", err, len(sender.calls), asked)
	}
	available = true
	if err := r.Send(context.Background(), sender, []string{path}, now); err != nil || len(sender.calls) != 1 || len(asked) != 2 {
		t.Fatalf("read: %v %d %v", err, len(sender.calls), asked)
	}
	// The same file is not asked for or sent again.
	if err := r.Send(context.Background(), sender, []string{path}, now); err != nil || len(sender.calls) != 1 || len(asked) != 2 {
		t.Fatalf("unchanged: %v %d %v", err, len(sender.calls), asked)
	}
}
