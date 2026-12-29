// Package app ties the parts together: the first-run setup, the background loop
// and the status report.
package app

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/autostart"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/syncer"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

// ErrRestart means the program replaced itself and must start again.
var ErrRestart = errors.New("restart after update")

// App holds what the commands share.
type App struct {
	Store   *config.Store
	Log     *config.Log
	Env     wow.Env
	Version string
	GOOS    string
	GOARCH  string
	Exe     string // the running program; the update replaces this file
	Now     func() time.Time

	// MemberPass runs with the installer lock held. It has its own credential.
	MemberPass func(ctx context.Context, path string, now time.Time, officerRefused bool) error

	// NewClient makes the API client. Tests replace it.
	NewClient func(cfg config.Config) (*api.Client, error)

	// Launchctl replaces the launchctl program on a Mac in tests. Answers replaces the check that the uploader answers.
	Launchctl func(args ...string) error
	Answers   func() bool

	// OpenURL opens a web address in the user's browser. Tests replace it.
	OpenURL func(address string) error

	PollEvery time.Duration // how often a browser link is polled (default 2s)
	Poll      time.Duration // how often the SavedVariables files are checked (default 3s)
	Refresh   time.Duration // how often the state is refreshed (default 15 min)
}

func (a *App) now() time.Time {
	if a.Now != nil {
		return a.Now()
	}

	return time.Now()
}

func apiBase(cfg config.Config) string {
	if cfg.APIBase == "" {
		return config.DefaultAPIBase
	}
	return cfg.APIBase
}

// NewClientFor makes the API client for a config.
func (a *App) NewClientFor(cfg config.Config) (*api.Client, error) {
	if a.NewClient != nil {
		return a.NewClient(cfg)
	}

	return api.New(apiBase(cfg), cfg.Token, "qm-uploader/"+a.Version)
}

func (a *App) RecordSyncFailure(err error) {
	if err == nil || errors.Is(err, context.Canceled) {
		return
	}
	if api.IsRevoked(err) {
		a.recordFailure(errors.New(relinkHelp), relinkHelp)
		return
	}
	a.recordFailure(err, "Officer sync failed. Run qm-uploader status for details.")
}

func (a *App) recordFailure(err error, notice string) {
	a.Store.Notice(config.OfficerNotice, notice)
	a.Log.Printf("error: %v", err)

	_ = a.Store.UpdateState(func(s *config.State) {
		s.LastError = err.Error()
		s.LastErrorAt = a.now()
	})
}

// UpdateAddon installs the addon when it is missing or broken, or when the latest version is newer.
func (a *App) UpdateAddon(ctx context.Context, c *api.Client, cfg config.Config, latest api.Latest) (bool, error) {
	if cfg.WoWPath == "" || latest.Addon.Version == "" {
		return false, nil
	}

	interfaceDir := filepath.Join(cfg.WoWPath, "Interface")
	if err := update.RecoverAddon(interfaceDir, update.UploaderSwap); err != nil {
		return false, err
	}
	if !update.NeedsAddon(wow.AddonDir(cfg.WoWPath), latest.Addon.Version) {
		_ = update.EnsureRecapSlots(cfg.WoWPath)
		return false, nil
	}

	data, err := c.Download(ctx, latest.Addon)

	if err != nil {
		return false, fmt.Errorf("addon download failed: %w", err)
	}

	changed, err := update.InstallVersion(interfaceDir, data, update.UploaderSwap, latest.Addon.Version)
	if err != nil {
		return false, fmt.Errorf("addon install failed: %w", err)
	}

	_ = update.EnsureRecapSlots(cfg.WoWPath)
	if changed {
		a.Log.Printf("addon %s installed", latest.Addon.Version)
	}
	return changed, nil
}

// UpdateSelf replaces the program when the server has a newer version for this OS.
// It returns true when the file was replaced and the program must restart.
func (a *App) UpdateSelf(ctx context.Context, c *api.Client, latest api.Latest) (bool, error) {
	if !update.Newer(latest.UploaderVersion, a.Version) {
		return false, nil
	}

	asset, ok := latest.Uploader[a.GOOS+"-"+a.GOARCH]

	if !ok {
		return false, nil
	}

	data, err := c.Download(ctx, asset)

	if err != nil {
		return false, fmt.Errorf("uploader download failed: %w", err)
	}

	if err := update.ReplaceBinary(a.Exe, data); err != nil {
		return false, err
	}

	if a.GOOS != "windows" {
		update.CleanupOld(a.Exe)
	}

	a.Log.Printf("uploader updated from %s to %s", a.Version, latest.UploaderVersion)

	return true, nil
}

// CheckUpdates updates the addon, then the program. A failed addon update does not stop the program update.
func (a *App) CheckUpdates(ctx context.Context, c *api.Client, cfg config.Config) (restart bool, err error) {
	latest, err := c.Latest(ctx)

	if err != nil {
		return false, fmt.Errorf("version check failed: %w", err)
	}

	_ = a.Store.UpdateState(func(s *config.State) {
		s.LatestAddon = latest.Addon.Version
		s.LatestUploader = latest.UploaderVersion
	})

	_, addonErr := a.UpdateAddon(ctx, c, cfg, latest)
	restart, selfErr := a.UpdateSelf(ctx, c, latest)

	return restart, errors.Join(addonErr, selfErr)
}

type fileSig struct {
	mod  int64
	size int64
}

func sigOf(path string) (fileSig, bool) {
	info, err := os.Stat(path)

	if err != nil {
		return fileSig{}, false
	}

	return fileSig{info.ModTime().UnixNano(), info.Size()}, true
}

func (a *App) syncer(c *api.Client, cfg config.Config) *syncer.Syncer {
	return &syncer.Syncer{API: c, Store: a.Store, Log: a.Log, AddonDir: wow.AddonDir(cfg.WoWPath)}
}

// SyncFiles syncs the given files, the oldest first so the newest state is written last.
// With no files it reads the state only. A damaged or failing account does not block later accounts.
func (a *App) SyncFiles(ctx context.Context, c *api.Client, cfg config.Config, files []string) (sent int, err error) {
	sent, _, err = a.syncFiles(ctx, c, cfg, files)

	return sent, err
}

func (a *App) syncFiles(ctx context.Context, c *api.Client, cfg config.Config, files []string) (sent int, synced []string, err error) {
	s := a.syncer(c, cfg)

	if len(files) == 0 {
		_, err = s.RefreshState(ctx)

		return 0, nil, err
	}

	slices.SortStableFunc(files, func(x, y string) int {
		a, _ := os.Stat(x)
		b, _ := os.Stat(y)
		if a == nil || b == nil {
			return 0
		}
		return a.ModTime().Compare(b.ModTime())
	})

	var errs []error

	for _, f := range files {
		res, fileErr := s.SyncFile(ctx, f)
		sent += res.Sent

		if fileErr == nil || errors.Is(fileErr, syncer.ErrNoAddon) || errors.Is(fileErr, syncer.ErrSequenceGap) {
			synced = append(synced, f)
		}

		if fileErr != nil {
			errs = append(errs, fmt.Errorf("%s: %w", filepath.Base(filepath.Dir(filepath.Dir(f))), fileErr))

			if api.IsRevoked(fileErr) {
				break
			}
		}
	}

	return sent, synced, errors.Join(errs...)
}

// SyncLedger writes LedgerData.lua for a manual sync, as a full pass does. The lists are optional: the caller shows the
// error and never lets it fail the sync.
func (a *App) SyncLedger(ctx context.Context, c *api.Client, cfg config.Config) error {
	if cfg.WoWPath == "" || a.memberLedger(cfg.WoWPath) {
		return nil
	}

	return syncer.SyncLedger(ctx, c, []string{cfg.WoWPath}, a.now())
}

// MarkSynced records a good sync in the state file.
func (a *App) MarkSynced(sent int, updateErr error) {
	if updateErr == nil {
		a.Store.Notice(config.OfficerNotice, "")
	}
	_ = a.Store.UpdateState(func(s *config.State) {
		s.LastSync = a.now()
		s.LastSyncEvents = sent
		if updateErr == nil {
			s.LastError = ""
			s.LastErrorAt = time.Time{}
		} else if s.LastError != updateErr.Error() {
			s.LastError = updateErr.Error()
			s.LastErrorAt = s.LastSync
		}
	})

	a.Log.Printf("sync ok: %d events sent", sent)
}

const relinkHelp = "Officer sync stopped. Run qm-uploader link and click Link this PC. Without a browser, get a code with /officer addon link and run qm-uploader link CODE. If you are no longer an officer, run qm-installer install."

// Status writes the status report. It never prints the token.
func (a *App) Status(out interface{ Write([]byte) (int, error) }, running bool) {
	cfg, err := a.Store.LoadConfig()
	st := a.Store.LoadState()

	line := func(format string, args ...any) { fmt.Fprintf(out, format+"\n", args...) }

	if err != nil {
		line("Linked:       no (run qm-uploader to set up)")
		line("Uploader:     %s", a.Version)

		return
	}

	line("Linked as:    %s (this PC: %s)", cfg.Member, cfg.InstallName)
	line("WoW folder:   %s", cfg.WoWPath)

	if v, found := update.InstalledVersion(wow.AddonDir(cfg.WoWPath)); !found {
		line("Addon:        not installed (latest: %s)", orNone(st.LatestAddon))
	} else {
		line("Addon:        %s installed (latest: %s)", orNone(v), orNone(st.LatestAddon))
	}

	line("Uploader:     %s (latest: %s)", a.Version, orNone(st.LatestUploader))

	if st.LastSync.IsZero() {
		line("Last sync:    never")
	} else {
		line("Last sync:    %s (%d events sent)", st.LastSync.Local().Format("2006-01-02 15:04"), st.LastSyncEvents)
	}

	if st.LastError == "" {
		line("Last error:   none")
	} else {
		line("Last error:   %s (%s)", st.LastError, st.LastErrorAt.Local().Format("2006-01-02 15:04"))
	}

	if target := a.autostartTarget(); target.GOOS == "darwin" {
		fmt.Fprint(out, autostart.MacStatus(target, running))
	} else {
		line("Running:      %s", map[bool]string{true: "yes", false: "no"}[running])
	}
	if !running {
		line("Run qm-uploader install to start the uploader.")
	}
	line("Run qm-uploader sync to refresh now.")
	line("Log file:     %s", filepath.Join(a.Store.Dir, "uploader.log"))
}

func orNone(s string) string {
	if strings.TrimSpace(s) == "" {
		return "unknown"
	}

	return s
}

// An officer refresh must not replace a member passport with public standings.
func (a *App) memberLedger(path string) bool {
	if a.Store == nil {
		return false
	}
	state, err := a.Store.LoadFeeds()
	if err != nil {
		return true
	}
	return slices.ContainsFunc(state.Clients, func(client string) bool { return samePath(path, client) })
}
