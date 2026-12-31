// Package diagnostics sends the diagnostic reports that the addon saves. The addon keeps at most 8 reports in
// TigerQuartermasterDB.diagnostics, each with a version, a code and a place in the code. A newer addon adds an optional
// detail for each report in TigerQuartermasterDB.diagnostic_details, and optional QA counters of a detail in
// TigerQuartermasterDB.diagnostic_qa. Nothing else of the file leaves the PC, and
// TigerQuartermasterDB.diagnostics_disabled stops the sending.
package diagnostics

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/ascii"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/version"
)

const (
	// MaxReports is the most reports of one file.
	MaxReports = 8
	// maxTries is how often one list of reports is sent when the server or the network fails.
	maxTries = 3
	// sendBudget is the most time that one Send call may take in total, so a slow server cannot hold up the pass
	// that follows the sync.
	sendBudget = 10 * time.Second
	// SentFile is the cache of the uploader (officer). InstallerSentFile is the cache of the member installer. Both
	// live in the same folder, so each has its own name.
	SentFile          = "diagnostics-sent.json"
	InstallerSentFile = "installer-diagnostics-sent.json"
)

const knownCode = "addon_action_failed"

// Reject unknown labels and files here so one bad entry cannot block a valid batch.
var labels = strings.Fields(`action slash minimap OnUpdate raid_tools_tick raid_tools_event ui_callback ui_setup startup
TRADE_TARGET_ITEM_CHANGED MAIL_SHOW MAIL_CLOSED MAIL_SEND_INFO_UPDATE MAIL_INBOX_UPDATE
BANKFRAME_OPENED BANKFRAME_CLOSED PLAYERBANKSLOTS_CHANGED UPDATE_INSTANCE_INFO
GUILDBANKFRAME_OPENED GUILDBANKFRAME_CLOSED GUILDBANKBAGSLOTS_CHANGED GUILDBANK_UPDATE_TABS
PLAYER_INTERACTION_MANAGER_FRAME_SHOW PLAYER_INTERACTION_MANAGER_FRAME_HIDE
PLAYER_CONTROL_LOST PLAYER_CONTROL_GAINED TAXIMAP_OPENED TAXIMAP_CLOSED
BOSS_KILL ENCOUNTER_START ENCOUNTER_END
ADDON_LOADED PLAYER_LOGIN PLAYER_ENTERING_WORLD PLAYER_LOGOUT GROUP_ROSTER_UPDATE
RAID_ROSTER_UPDATE ZONE_CHANGED_NEW_AREA UNIT_CONNECTION PARTY_LOOT_METHOD_CHANGED LOOT_OPENED
LOOT_SLOT_CLEARED LOOT_CLOSED CHAT_MSG_LOOT CHAT_MSG_WHISPER BAG_UPDATE_DELAYED TRADE_SHOW TRADE_PLAYER_ITEM_CHANGED
TRADE_CLOSED UI_INFO_MESSAGE UI_ERROR_MESSAGE CHAT_MSG_ADDON CHAT_MSG_SYSTEM GET_ITEM_INFO_RECEIVED
PLAYER_REGEN_DISABLED PLAYER_REGEN_ENABLED GUILD_ROSTER_UPDATE PLAYER_GUILD_UPDATE
GUILD_RANKS_UPDATE TRADE_SKILL_SHOW TRADE_SKILL_UPDATE TRADE_SKILL_CLOSE
TRADE_SKILL_DATA_SOURCE_CHANGED TRADE_SKILL_LIST_UPDATE CRAFT_SHOW CRAFT_UPDATE CRAFT_CLOSE
PLAYER_TALENT_UPDATE ACTIVE_TALENT_GROUP_CHANGED CHARACTER_POINTS_CHANGED PLAYER_EQUIPMENT_CHANGED UNIT_INVENTORY_CHANGED`)
var files = strings.Fields(`Rule.lua Crafts.lua Talents.lua Gear.lua WorkOrders.lua Calendar.lua Ledger.lua Strategy.lua Totems.lua
Store.lua SyncBus.lua Demo.lua ClientAdapter.lua GuideData.lua UI.lua RaidTools.lua
Courier.lua GuildOps.lua MemberPages.lua RaidPages.lua OrderChecks.lua HubPages.lua Data.lua
CraftsData.lua StrategyData.lua CalendarData.lua RecapData.lua LedgerData.lua
MarketData.lua CoachData.lua NewsData.lua BountyData.lua GuildBankData.lua LockoutData.lua Main.lua`)

func knownContext(value string) bool {
	if len(value) > 80 || !ascii.DiagContext(value) {
		return false
	}
	label, source, hasSource := strings.Cut(value, "@")
	file, _, _ := strings.Cut(source, ":")
	return slices.Contains(labels, label) && (!hasSource || slices.Contains(files, file))
}

// Read returns the valid reports of a saved file. It returns none for a file that has no reports, a file of an
// older addon, and a file whose owner opted out: any value of diagnostics_disabled but false counts as an opt-out.
// An entry that is not exactly a version, a code and a context is left out. The detail of an entry is joined by
// the exact key version|context and is kept only when it is exactly the fixed schema. The QA of a kept detail is
// joined the same way and is kept only when it is exactly the eleven counters.
func Read(src []byte) ([]api.DiagnosticReport, error) {
	root, err := lua.Root(src, "TigerQuartermasterDB")

	if err != nil {
		return nil, err
	}

	return Decode(root), nil
}

// Decode returns the valid reports from the fields of TigerQuartermasterDB that lua.Root indexed. Only the reports
// and their details are decoded.
func Decode(root map[any]lua.Span) []api.DiagnosticReport {
	if off := root["diagnostics_disabled"]; !off.IsNil() && !off.IsFalse() {
		return nil
	}

	list := root["diagnostics"].Table()

	if list == nil {
		return nil
	}

	var out []api.DiagnosticReport

	items := list.List()

	for _, item := range items[:min(len(items), MaxReports)] {
		if r, ok := entry(item); ok {
			out = append(out, r)
		}
	}

	joinDetails(root[detailsKey].Table(), out)
	joinQA(root[qaKey].Table(), out)

	return out
}

func entry(item any) (api.DiagnosticReport, bool) {
	t, ok := item.(*lua.Table)

	if !ok || len(t.Entries) != 3 {
		return api.DiagnosticReport{}, false
	}

	text := func(key string) string {
		v, _ := t.Get(key)
		s, _ := v.(string)

		return s
	}

	r := api.DiagnosticReport{Version: text("version"), Code: text("code"), Context: text("context")}

	return r, ascii.DottedVersion(r.Version, 3, true) && r.Code == knownCode && knownContext(r.Context)
}

// Sender is the part of the API client that the reporter uses.
type Sender interface {
	Diagnostics(ctx context.Context, reports []api.DiagnosticReport, uploader *api.DiagnosticUploader) error
}

// Reporter sends the reports of saved files. The zero value is ready. It is not safe for concurrent use.
type Reporter struct {
	// Dir keeps what was sent, so a restart does not send it again. With no folder it is kept in memory only.
	Dir string
	// File is the name of the cache inside Dir: SentFile or InstallerSentFile.
	File string
	// Load, when set, gives the reports of a changed file in place of reading it. It gets the size and the modification
	// time that the reporter took. It reports false for a file that cannot be read as it was seen, and no reports
	// for a file that is not valid, as Read does. The installer sets it for the saves that it has just read.
	Load func(path string, size, modNS int64) ([]api.DiagnosticReport, bool)

	budget       time.Duration // tests only: sendBudget when zero
	files        map[string]*fileState
	limitedUntil time.Time         // The server limits the member across all saved files.
	sent         map[string]string // hash of the saved file's path -> hash of the reports that the server took
}

type fileSig struct{ mod, size int64 }

type fileState struct {
	sig     fileSig
	hash    string
	pending []api.DiagnosticReport
	tries   int
	retryAt time.Time
}

// Send reads each saved file that changed and sends its reports once. The same reports are never sent again, a
// rate limit waits for Retry-After. Other temporary errors wait 1 minute, then 5, and end after 3 tries. All the sending
// of one call ends after 10 seconds: the files that are left wait for the next pass. The caller runs Send last and
// logs the error: a report never holds back a sync.
func (r *Reporter) Send(ctx context.Context, c Sender, paths []string, now time.Time) error {
	if r.files == nil {
		r.files, r.sent = map[string]*fileState{}, r.load()
	}

	budget := sendBudget

	if r.budget > 0 {
		budget = r.budget
	}

	ctx, cancel := context.WithTimeout(ctx, budget)

	defer cancel()

	var failed []error

	for _, path := range paths {
		if ctx.Err() != nil {
			break
		}

		if err := r.one(ctx, c, path, now); err != nil {
			failed = append(failed, err)
		}
	}

	return errors.Join(failed...)
}

func (r *Reporter) one(ctx context.Context, c Sender, path string, now time.Time) error {
	info, err := os.Stat(path)

	if err != nil || !info.Mode().IsRegular() || info.Size() > lua.MaxSource {
		delete(r.files, path)

		return nil
	}

	sig := fileSig{info.ModTime().UnixNano(), info.Size()}
	f := r.files[path]

	if f == nil || f.sig != sig {
		reports, ok := r.read(path, sig)

		// A file that cannot be read is no concern of the reporter: the sync reports it. It is not remembered, so
		// the next pass reads it again.
		if !ok {
			delete(r.files, path)

			return nil
		}

		f = &fileState{sig: sig}
		r.files[path] = f

		if len(reports) == 0 {
			return nil
		}

		f.hash = fingerprint(reports)

		if r.sent[pathKey(path)] == f.hash {
			return nil
		}

		f.pending = reports
	}

	if f.pending == nil || now.Before(f.retryAt) || now.Before(r.limitedUntil) {
		return nil
	}

	err = c.Diagnostics(ctx, f.pending, r.uploader(f.pending))
	var refusal *api.Error

	switch {
	case err == nil:
		f.pending = nil
		r.sent[pathKey(path)] = f.hash
		r.save()
	case errors.As(err, &refusal) && refusal.Status == 429 && refusal.RetryAfter > 0:
		r.limitedUntil = now.Add(refusal.RetryAfter)
	case api.IsPermanent(err) || f.tries+1 >= maxTries:
		f.pending = nil
	default:
		f.tries++
		f.retryAt = now.Add(time.Minute * time.Duration(1+4*(f.tries-1)))
	}

	return err
}

// read returns the reports of a changed file. A file that is not valid has none.
func (r *Reporter) read(path string, sig fileSig) ([]api.DiagnosticReport, bool) {
	if r.Load != nil {
		return r.Load(path, sig.size, sig.mod)
	}

	data, err := os.ReadFile(path)

	if err != nil {
		return nil, false
	}

	reports, _ := Read(data)

	return reports, true
}

// uploader names this program in the envelope of reports that carry detail: the officer uploader keeps SentFile, the
// member installer keeps InstallerSentFile. A build with no release version and a reporter with no cache stay out.
func (r *Reporter) uploader(reports []api.DiagnosticReport) *api.DiagnosticUploader {
	kind := map[string]string{SentFile: "officer", InstallerSentFile: "member"}[r.File]

	if kind == "" || !ascii.DottedVersion(version.Version, 3, true) || !slices.ContainsFunc(reports, func(x api.DiagnosticReport) bool { return x.Detail != nil }) {
		return nil
	}

	return &api.DiagnosticUploader{Kind: kind, Version: version.Version}
}

// A different game build, combat state or call path can change how to reproduce
// a failure. Ignore changing counters and activity trails.
func fingerprint(reports []api.DiagnosticReport) string {
	shapes := make([]string, len(reports))
	for i, r := range reports {
		if d := r.Detail; d != nil {
			r.Detail = &api.DiagnosticDetail{
				Schema: d.Schema, Category: d.Category, Site: d.Site, Trigger: d.Trigger, Stack: d.Stack,
				Build: d.Build, Interface: d.Interface, Combat: d.Combat, Encounter: d.Encounter,
				Hits: milestone(d.Hits),
			}
		}
		shape, _ := json.Marshal(r)
		shapes[i] = string(shape)
	}
	slices.Sort(shapes)
	raw := []byte("[" + strings.Join(shapes, ",") + "]")
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// milestone is the highest of 1, 5, 25 and 100 that the hits reached.
func milestone(hits int) int {
	for _, m := range []int{100, 25, 5, 1} {
		if hits >= m {
			return m
		}
	}

	return 0
}

// pathKey names a saved file in the cache by a hash, so the cache holds no path of the PC.
func pathKey(path string) string {
	sum := sha256.Sum256([]byte(path))

	return hex.EncodeToString(sum[:])
}

func (r *Reporter) load() map[string]string {
	sent := map[string]string{}

	if r.Dir != "" && r.File != "" {
		if data, err := os.ReadFile(r.path()); err == nil {
			_ = json.Unmarshal(data, &sent)
		}
	}

	if sent == nil {
		sent = map[string]string{}
	}

	return sent
}

// save is best effort: a lost file means the same reports go out once more after a restart.
func (r *Reporter) save() {
	if r.Dir == "" || r.File == "" {
		return
	}

	if data, err := json.Marshal(r.sent); err == nil {
		_ = config.WriteFileAtomic(r.path(), data, 0o600)
	}
}

func (r *Reporter) path() string { return filepath.Join(r.Dir, r.File) }

// Remove deletes one cache file of dir. A file that is not there is no error. Forget uses it, so a removed
// installer leaves no cache.
func Remove(dir, file string) error {
	if err := os.Remove(filepath.Join(dir, file)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}

	return nil
}
