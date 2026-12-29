// Package installer installs the addon and syncs shared craft data for guild members.
package installer

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/app"
	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/diagnostics"
	"tigerteam.gg/qm-uploader/internal/shortcut"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

// pollEvery is the wait between two polls of an install request. The server's limit allows this rate.
const pollEvery = 2 * time.Second

// Installer holds what one run needs. Tests replace NewClient, OpenURL and PollEvery.
type Installer struct {
	Env         wow.Env
	InstallName string
	// WoWPath is the World of Warcraft folder (or a client folder) from --wow, or "" to search.
	WoWPath string
	// NewClient makes the API client. token is "" for the install request, the grant or the update key after it.
	NewClient func(token string) (*api.Client, error)
	// OpenURL opens a web address in the user's browser.
	OpenURL   func(address string) error
	PollEvery time.Duration
	// SampleWait is the pause between the two samples that prove a save is
	// stable. Tests shorten it.
	SampleWait time.Duration
	Out        io.Writer

	// Store keeps the update key. With no Store, the installer keeps no file and adds no shortcut.
	Store *config.Store
	// Shortcut says where the stable copy and the shortcut go.
	Shortcut shortcut.Target
	// Exe is the program that runs now (os.Executable), the source of the stable copy.
	Exe string
	// Version is the version of this installer, and Platform its build ("windows-amd64"), to find a newer installer in the manifest.
	Version  string
	Platform string
	// Start replaces detached process creation in tests.
	Start func(string) error
	// Control is the address of the member watcher. Empty is the real one. A
	// test sets its own, so it never stops the watcher of the person who runs it.
	Control app.Control
	// Launchctl replaces the launchctl program on a Mac in tests.
	Launchctl func(args ...string) error
}

// Outcome is what a run did, for the last line.
type Outcome struct {
	Version string
	// KeySaved is true when the install saved the update key, also when the addon install failed after it.
	KeySaved bool
	// Installed is true after the first install (the browser flow), false after an update with the saved key.
	Installed bool
	// Changed is true when the addon version of at least one client changed.
	Changed       bool
	Restart       bool
	selfUpdateErr error
}

// Run is the plain run of the program: an update with the saved key when there is one, otherwise the first install.
func (i *Installer) Run(ctx context.Context) (Outcome, error) {
	if i.savedKey() == "" {
		return i.Install(ctx)
	}

	// A member opened the program, so it can ask for a WoW folder that moved. The watcher calls Update and never asks.
	if saved, err := i.Store.LoadInstaller(); err == nil && i.WoWPath == "" {
		i.WoWPath = saved.WoWPath
	}

	if _, err := i.clientsOrChoose(); err != nil {
		return Outcome{}, err
	}

	// The Mac shortcut runs the installed copy, so a newer app that a member opens must replace it first.
	if i.Env.GOOS == "darwin" {
		if err := i.copyExe(shortcut.StableExe(i.Shortcut)); err != nil {
			fmt.Fprintf(i.Out, "I could not update the installed copy (%v).\n", err)
		}
	}

	return i.Update(ctx)
}

// clientsOrChoose is clients, and it asks the member for the folder when there is none.
func (i *Installer) clientsOrChoose() ([]string, error) {
	clients, err := i.clients()

	if err == nil {
		return clients, err
	}

	chosen, err := wow.Choose(i.Env)

	if err != nil {
		return nil, fmt.Errorf("%w. Open the installer again and choose your World of Warcraft folder", err)
	}

	i.WoWPath = chosen

	return i.clients()
}

// savedKey is the update key on disk, or "" when there is none.
func (i *Installer) savedKey() string {
	if i.Store == nil {
		return ""
	}

	c, err := i.Store.LoadInstaller()

	if err != nil {
		return ""
	}

	return c.UpdateKey
}

// Install is the first install: the browser flow, then the saved key, the stable copy and the shortcut.
func (i *Installer) Install(ctx context.Context) (Outcome, error) {
	clients, err := i.clientsOrChoose()

	if err != nil {
		return Outcome{}, err
	}

	for _, client := range clients {
		fmt.Fprintf(i.Out, "WoW folder: %s\n", client)
	}

	grant, key, err := i.grant(ctx)

	if err != nil {
		return Outcome{}, err
	}

	c, err := i.NewClient(grant)

	if err != nil {
		return Outcome{}, err
	}

	// Keep the key and the stable copy first: apply can then replace that copy with a newer installer, and nothing
	// copies the older running program over it after.
	if err := i.keep(key, clients); err != nil {
		return Outcome{}, err
	}
	outcome, err := i.apply(ctx, c, clients)
	outcome.Installed = err == nil
	outcome.KeySaved = i.Store != nil && i.savedKey() != ""
	return outcome, err
}

// Update updates the addon with the saved key and opens no browser. A key that the server refuses is deleted,
// the work order data of that key is withdrawn, and the browser flow runs once. Other errors (no network, a
// server error) keep the key. The caller holds the installer lock: Update never takes it.
func (i *Installer) Update(ctx context.Context) (Outcome, error) {
	if i.Store == nil {
		return i.Install(ctx)
	}

	saved, err := i.Store.LoadInstaller()

	if err != nil {
		return i.Install(ctx)
	}

	if i.WoWPath == "" {
		i.WoWPath = saved.WoWPath
	}

	clients, err := i.clients()

	if err != nil {
		return Outcome{}, err
	}

	c, err := i.NewClient(saved.UpdateKey)

	if err != nil {
		return Outcome{}, err
	}

	update.CleanupOld(shortcut.StableExe(i.Shortcut))
	i.migrateNames(nil)
	outcome, err := i.apply(ctx, c, clients)

	if api.IsRevoked(err) {
		i.Store.Notice(config.MemberNotice, relinkMessage(saved))
		// Keep the old folder in the configuration until its inbox is withdrawn.
		if _, err := i.withdrawSelected(saved, time.Now()); err != nil {
			return outcome, fmt.Errorf("could not withdraw the old work order inboxes: %w", err)
		}
		if err := i.Store.DeleteInstaller(); err != nil {
			return outcome, fmt.Errorf("could not remove the refused update key: %w", err)
		}

		fmt.Fprintln(i.Out, "The server does not accept the saved key any more. I opened it once more in your browser to log in.")

		return i.Install(ctx)
	}

	if err != nil {
		return Outcome{}, err
	}

	if saved.WoWPath != i.WoWPath {
		// The binding was proved in the old folder. Its inbox cannot be kept
		// there: nothing publishes to it again.
		if err := i.clearPreviousInboxes(saved, clients); err != nil {
			return outcome, fmt.Errorf("could not clear the old WoW folder's work order inboxes: %w", err)
		}
		saved.WoWPath = i.WoWPath
		if err := i.Store.SaveInstaller(saved); err != nil {
			return outcome, fmt.Errorf("could not save the selected WoW folder: %w", err)
		}
	}
	return outcome, nil
}

// apply downloads one ZIP only when a selected client needs the addon.
type addonFoldersError struct{ error }

func (i *Installer) apply(ctx context.Context, c *api.Client, clients []string) (Outcome, error) {
	latest, err := c.RaiderLatest(ctx)
	if err != nil {
		return Outcome{}, fmt.Errorf("could not read the addon version: %w", err)
	}
	if latest.Addon.Version == "" {
		return Outcome{}, errors.New("the site has no addon version yet. Try again later")
	}

	outcome := Outcome{Version: latest.Addon.Version}
	outcome.Restart, err = i.selfUpdate(ctx, c, latest)
	if err != nil {
		var refusal *api.Error
		if errors.As(err, &refusal) && (refusal.Status == 401 || refusal.Status == 429) {
			return outcome, err
		}
		fmt.Fprintln(i.Out, err)
		outcome.selfUpdateErr = err
	}
	var installErr error
	var folders []string
	for _, client := range clients {
		interfaceDir := filepath.Join(client, "Interface")
		if err := update.RecoverAddon(interfaceDir, update.InstallerSwap); err != nil {
			installErr = errors.Join(installErr, err)
			continue
		}
		if update.NeedsAddon(wow.AddonDir(client), latest.Addon.Version) {
			folders = append(folders, interfaceDir)
		}
	}
	if len(folders) == 0 {
		i.ensureSlots(clients)
		return outcome, folderError(installErr)
	}
	data, err := c.Download(ctx, latest.Addon)
	if err != nil {
		return outcome, fmt.Errorf("the addon download failed (%w). Nothing was changed in the addon folders", err)
	}
	for _, folder := range folders {
		changed, err := update.InstallVersion(folder, data, update.InstallerSwap, latest.Addon.Version)
		outcome.Changed = outcome.Changed || changed
		installErr = errors.Join(installErr, err)
	}
	i.ensureSlots(clients)
	return outcome, folderError(installErr)
}

// ensureSlots makes the courier slots after the add-on is in place, so a failed download changes nothing. The game lists a new
// folder only when it starts, so the slots come with the add-on. A failed slot is reported again when the calendar is written.
func (i *Installer) ensureSlots(clients []string) {
	for _, client := range clients {
		if _, err := os.Stat(filepath.Join(client, "Interface", "AddOns")); err == nil {
			_ = update.EnsureSlots(client, slotSeed(client))
			_ = update.EnsureSyncSlots(client, []byte(calendarPlaceholder))
			_ = update.EnsureRecapSlots(client)
		}
	}
}

// slotSeed is the content of a new slot: CalendarData.lua when it is a regular file of a sane size, else the placeholder.
func slotSeed(client string) []byte {
	path := filepath.Join(wow.AddonDir(client), calendarDataFile)
	if info, err := os.Lstat(path); err == nil && info.Mode().IsRegular() && info.Size() <= calendar.MaxFile {
		if data, err := os.ReadFile(path); err == nil {
			return data
		}
	}
	return []byte(calendarPlaceholder)
}

func folderError(err error) error {
	if err != nil {
		return addonFoldersError{err}
	}
	return nil
}

func (i *Installer) selfUpdate(ctx context.Context, c *api.Client, latest api.RaiderLatest) (bool, error) {
	if i.Store == nil || i.Platform == "" || !update.Newer(latest.InstallerVersion, i.Version) {
		return false, nil
	}
	asset, ok := latest.Installer[i.Platform]
	if !ok {
		return false, nil
	}
	data, err := c.Download(ctx, asset)
	if err != nil {
		return false, fmt.Errorf("I could not download the new installer: %w", err)
	}
	stable := shortcut.StableExe(i.Shortcut)
	if prior, err := os.ReadFile(stable); err != nil || !bytes.Equal(prior, data) {
		if err := placeProgram(stable, data); err != nil {
			return false, fmt.Errorf("could not replace the installer: %w", err)
		}
	}
	fmt.Fprintf(i.Out, "The installer is now v%s.\n", latest.InstallerVersion)
	return true, nil
}

// keep saves the update key, copies the installer to its stable folder, and adds the shortcut.
func (i *Installer) keep(key string, clients []string) error {
	if i.Store == nil {
		return nil
	}

	if key == "" {
		fmt.Fprintln(i.Out, "The server sent no update key. The next update opens your browser again.")

		return nil
	}

	if err := i.keepKey(key, clients, false); err != nil {
		return err
	}
	stable := shortcut.StableExe(i.Shortcut)

	if err := i.copyExe(stable); err != nil {
		fmt.Fprintf(i.Out, "I could not copy the installer (%v). To update later, run this installer again.\n", err)

		return nil
	}

	place, err := shortcut.Add(i.Shortcut, stable)

	if err != nil {
		fmt.Fprintf(i.Out, "I could not add the shortcut (%v). To update later, open this installer again.\n", err)

		return nil
	}

	fmt.Fprintf(i.Out, "To update later, double-click %q in %s. It needs no browser and no login.\n", shortcut.Name, place)
	return nil
}

func (i *Installer) keepKey(key string, clients []string, withUploader bool) error {
	previous, err := i.Store.LoadInstaller()
	if err != nil && !errors.Is(err, config.ErrNoKey) {
		return err
	}
	now := time.Now()
	if previous.UpdateKey != "" && previous.UpdateKey != key {
		prior, err := i.Store.LoadOrdersState()
		if errors.Is(err, config.ErrOrdersState) || (err == nil && noOrderState(prior)) {
			// This must run before the caches of the old key go, below: the
			// caches name the epochs when the state is lost.
			lost, err := i.lostOrderState(previous, now)
			if err != nil {
				return fmt.Errorf("could not read the epochs of the old work order inboxes: %w", err)
			}
			if err := i.Store.SaveOrdersState(lost); err != nil {
				return err
			}
		}
	}
	state, err := i.ordersStateFor(key, now)
	if err != nil {
		return fmt.Errorf("could not update work order state: %w", err)
	}
	// A new key ends the binding of the old key. Its cache goes now, not when a
	// watcher runs: the install can still fail after this, and no watcher then
	// starts. The old key may have run in another WoW folder than this install
	// selects, so the folder that the saved config names and the folders that the
	// watcher knew are cleared as well.
	withdrawal := withdrawalOf(&state)
	// The binding of the same key is not ended here, so it is not named.
	withdrawal.Bound = ""
	targets := appendUnique(slices.Clone(clients), i.knownClients(previous))
	clearErr := i.clearOrderWithdrawals(targets, &state, withdrawal, true)
	if previous.UpdateKey != "" && previous.UpdateKey != key {
		// The calendar file and the courier slots hold signups and receipts of the old key.
		clearErr = errors.Join(clearErr, i.withdrawCalendar(targets, true))
	}
	if clearErr != nil {
		return fmt.Errorf("could not withdraw the old member files: %w", clearErr)
	}
	if err := i.Store.SaveInstaller(config.InstallerConfig{WithUploader: withUploader, UpdateKey: key, InstallName: i.InstallName, WoWPath: i.WoWPath}); err != nil {
		return fmt.Errorf("could not save the update key: %w", err)
	}
	if err := i.Store.DeleteInstallerState(); err != nil {
		return fmt.Errorf("could not reset craft sync state: %w", err)
	}
	return nil
}

// copyExe copies the running program to dst.
func (i *Installer) copyExe(dst string) error {
	if i.Exe == "" {
		return errors.New("the program path is not known")
	}

	if same, _ := sameFile(i.Exe, dst); same {
		return nil
	}

	data, err := os.ReadFile(i.Exe)

	if err != nil {
		return err
	}

	return placeProgram(dst, data)
}

// placeProgram writes a program file. A copy that exists, and that can run now (Windows), is moved aside first, as an update does.
func placeProgram(dst string, data []byte) error {
	if _, err := os.Stat(dst); err == nil {
		return update.ReplaceBinary(dst, data)
	}

	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}

	return config.WriteFileAtomic(dst, data, 0o755)
}

func sameFile(a, b string) (bool, error) {
	x, err := os.Stat(a)

	if err != nil {
		return false, err
	}

	y, err := os.Stat(b)

	if err != nil {
		return false, err
	}

	return os.SameFile(x, y), nil
}

// Forget removes the key on the server, then everything that the first install left on this PC. When the server
// cannot delete the key, Forget changes nothing, so that a later run can try again with the same key. The caller
// holds the installer lock: Forget never takes it. The lock keeps a command of the same installer from writing an
// inbox while the caches are marked and the private state goes.
func (i *Installer) Forget(ctx context.Context) error {
	var saved config.InstallerConfig
	if i.Store != nil {
		var err error
		saved, err = i.Store.LoadInstaller()
		if err != nil && !errors.Is(err, config.ErrNoKey) {
			return err
		}
		if err == nil {
			c, revokeErr := i.NewClient(saved.UpdateKey)
			if revokeErr == nil {
				revokeErr = c.InstallForget(ctx)
			}
			var refusal *api.Error
			if revokeErr != nil && !(errors.As(revokeErr, &refusal) && refusal.Status == 401) {
				return fmt.Errorf("I could not delete the key on the server (%w). Nothing was changed. Run forget again when you have a connection", revokeErr)
			}
		}
	}
	var err error
	var ended config.OrdersState
	if i.Store != nil {
		// The server has dropped the key. The private state ends first and the inbox
		// caches carry the withdrawal marker, before anything that can fail: a
		// watcher that does not stop, or a startup entry that stays, cannot keep the
		// export or the cache alive. The lock that the caller holds keeps the watcher
		// from writing in the meantime.
		clients := i.knownClients(saved)
		ended, err = i.withdrawOrders(clients, time.Now())
		for _, client := range clients {
			err = errors.Join(err, update.ClearRecaps(client))
		}
	}
	err = errors.Join(err, i.Stop(ctx))
	if i.Store != nil {
		// A failed step does not keep the files of this PC, and its error is
		// returned. Only the epoch floor stays: it is numbers, and it keeps the
		// next binding above every withdrawal.
		err = errors.Join(err, i.Store.DeleteInstaller(), i.Store.DeleteInstallerState(), i.keepEpochFloor(ended), i.Store.DeleteCalendarState(), i.clearCalendarFiles(saved), diagnostics.Remove(i.Store.Dir, diagnostics.InstallerSentFile))
	}
	stable := shortcut.StableExe(i.Shortcut)
	err = errors.Join(err, shortcut.Remove(i.Shortcut), removeProgram(stable))
	_ = os.Remove(shortcut.StableDir(i.Shortcut))
	return err
}

// removeProgram deletes a program file. Windows does not delete a program that runs, but it can rename it: the leftover
// has the name of an update leftover.
func removeProgram(path string) error {
	err := os.Remove(path)

	if err == nil || errors.Is(err, os.ErrNotExist) {
		_ = os.Remove(update.OldPath(path))

		return nil
	}

	if rerr := os.Rename(path, update.OldPath(path)); rerr != nil {
		return err
	}

	_ = os.Remove(update.OldPath(path))

	return nil
}

// clients are the Forever client folders to install in: the one that --wow names, or every
// Forever client that the uploader's finder sees. No prompt: a raider types nothing.
func (i *Installer) clients() ([]string, error) {
	var found []wow.Install

	if i.WoWPath != "" {
		found = wow.Scan([]string{i.WoWPath})
	} else {
		_, _, found = wow.Detect(i.Env)
	}

	var paths []string

	for _, in := range found {
		if in.Forever || (i.WoWPath != "" && len(found) == 1) {
			path, err := filepath.EvalSymlinks(in.Path)
			if err == nil {
				path, err = filepath.Abs(path)
			}
			if err == nil {
				paths = append(paths, path)
			}
		}
	}

	if len(paths) == 0 {
		return nil, errors.New("I did not find the WoW Forever client. Open the installer again and choose your World of Warcraft folder")
	}

	return paths, nil
}

// grant gets a download grant and an update key with no typing: it opens the install page, and the member
// clicks one button there. The page can also be opened on another device, so a PC with no browser works.
func (i *Installer) grant(ctx context.Context) (string, string, error) {
	c, err := i.NewClient("")

	if err != nil {
		return "", "", err
	}

	started, err := c.InstallStart(ctx, i.InstallName)

	if err != nil {
		return "", "", fmt.Errorf("the install did not start (%w). Try again later", err)
	}

	fmt.Fprintln(i.Out, "Your browser opens a page of tigerteam.gg. Log in with Discord if it asks, then click Install on this PC.")

	if err := i.OpenURL(started.URL); err != nil {
		fmt.Fprintf(i.Out, "I could not open a browser (%v). Open this address in any browser:\n  %s\n", err, started.URL)
	} else {
		fmt.Fprintf(i.Out, "If the page did not open, use this address:\n  %s\n", started.URL)
	}

	fmt.Fprintln(i.Out, "Waiting for you to click the button...")

	every := i.PollEvery

	if every <= 0 {
		every = pollEvery
	}

	deadline := time.Now().Add(time.Duration(started.ExpiresIn) * time.Second)
	ticker := time.NewTicker(every)

	defer ticker.Stop()

	for {
		reply, err := c.InstallPoll(ctx, started.RequestID, started.PollSecret)

		switch {
		case err == nil && reply.Status == api.InstallReady:
			return reply.Grant, reply.UpdateKey, nil
		case err == nil && reply.Status == api.LinkExpired:
			return "", "", errors.New("the install request ran out of time. Run the installer again")
		case err != nil && api.IsPermanent(err):
			return "", "", fmt.Errorf("the install did not work (%w)", err)
		}

		// pending, or an error that can go away (network, 429, 5xx): wait and ask again until the request ends.
		if time.Now().After(deadline) {
			return "", "", errors.New("the install request ran out of time. Run the installer again")
		}

		select {
		case <-ctx.Done():
			return "", "", ctx.Err()
		case <-ticker.C:
		}
	}
}
