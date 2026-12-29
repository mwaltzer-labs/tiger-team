package installer

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"slices"
	"strings"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/app"
	"tigerteam.gg/qm-uploader/internal/autostart"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/diagnostics"
	"tigerteam.gg/qm-uploader/internal/orders"
	"tigerteam.gg/qm-uploader/internal/shortcut"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

var errSuspended = errors.New("member sync stopped because the server refused the key. Run qm-installer install to link again")

func relinkMessage(saved config.InstallerConfig) string {
	if saved.WithUploader {
		return "Member sync stopped. Run qm-uploader member link and click Install on this PC."
	}
	return errSuspended.Error()
}

func (i *Installer) controller() app.Control {
	if i.Control != "" {
		return i.Control
	}
	return app.MemberControl
}

func (i *Installer) autostartTarget() autostart.Target {
	home := i.Shortcut.Home
	if home == "" {
		home = i.Env.Home
	}
	getenv := i.Shortcut.Getenv
	if getenv == nil {
		getenv = func(string) string { return "" }
	}
	return autostart.Target{GOOS: i.Shortcut.GOOS, Home: home, Getenv: getenv, Member: true, Launchctl: i.Launchctl}
}

func (i *Installer) Lock(ctx context.Context) (func(), error) {
	if i.Store == nil {
		return nil, errors.New("the installer config folder is unavailable")
	}
	return i.Store.LockInstaller(ctx)
}

// migrateNames gives the start at login and the update shortcut of an older version the name that people
// see now. It adds nothing that the user removed. An error goes to the log and never stops the caller.
func (i *Installer) migrateNames(log *config.Log) {
	if i.Store == nil || i.Shortcut.Getenv == nil {
		return
	}
	if log == nil {
		log = i.Store.NewInstallerLog()
	}
	stable := shortcut.StableExe(i.Shortcut)
	if _, err := autostart.Migrate(i.autostartTarget(), stable); err != nil {
		log.Printf("could not rename the start at login: %v", err)
	}
	if _, err := shortcut.Migrate(i.Shortcut, stable); err != nil {
		log.Printf("could not rename the update shortcut: %v", err)
	}
}

// EnsureWatcher registers the stable installer and starts it when needed.
func (i *Installer) EnsureWatcher(ctx context.Context, restart bool) (registration, start error) {
	if i.Store == nil || i.savedKey() == "" {
		return nil, config.ErrNoKey
	}
	stable := shortcut.StableExe(i.Shortcut)
	if _, err := os.Stat(stable); errors.Is(err, os.ErrNotExist) {
		if err := i.copyExe(stable); err != nil {
			return nil, err
		}
	}
	registration = autostart.Install(i.autostartTarget(), stable)
	if registration == nil && i.autostartTarget().GOOS == "darwin" {
		return registration, i.ensureLaunchd(ctx, restart)
	}
	if restart {
		if err := i.stopWatcher(ctx); err != nil {
			return registration, err
		}
	}
	if i.controller().Running() {
		return registration, nil
	}
	return registration, i.startWatcher(ctx)
}

// ensureLaunchd lets launchd start the watcher on a Mac: no detached copy. A watcher that runs outside launchd stops first,
// so launchd does not start a second copy.
func (i *Installer) ensureLaunchd(ctx context.Context, restart bool) error {
	target := i.autostartTarget()

	if restart || !autostart.Loaded(target) || !i.controller().Running() {
		if err := i.stopWatcher(ctx); err != nil {
			return err
		}

		if err := autostart.Load(target); err != nil {
			return err
		}
	}

	return i.waitWatcher(ctx)
}

func (i *Installer) startWatcher(ctx context.Context) error {
	if i.autostartTarget().GOOS == "darwin" {
		if err := autostart.Restart(i.autostartTarget()); err != nil {
			return err
		}
		return i.waitWatcher(ctx)
	}
	start := i.Start
	if start == nil {
		start = app.StartBackground
	}
	if err := start(shortcut.StableExe(i.Shortcut)); err != nil {
		return err
	}
	return i.waitWatcher(ctx)
}

func (i *Installer) waitWatcher(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	for !i.controller().Running() {
		if err := wait(ctx, 100*time.Millisecond); err != nil {
			return errors.New("the craft watcher did not start")
		}
	}
	return nil
}

func (i *Installer) stopWatcher(ctx context.Context) error {
	control := i.controller()
	control.Stop()
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	for control.Running() {
		if err := wait(ctx, 100*time.Millisecond); err != nil {
			return errors.New("the craft watcher did not stop")
		}
	}
	return nil
}

// Stop removes login startup and waits for the member watcher to exit.
func (i *Installer) Stop(ctx context.Context) error {
	return errors.Join(autostart.Uninstall(i.autostartTarget()), i.stopWatcher(ctx))
}

func (i *Installer) selectedClients(saved config.InstallerConfig) ([]string, error) {
	selection := *i
	if selection.WoWPath == "" {
		selection.WoWPath = saved.WoWPath
	}
	return selection.clients()
}

func (i *Installer) memberClient(saved config.InstallerConfig) (*api.Client, error) {
	c, err := i.NewClient(saved.UpdateKey)
	if err != nil {
		return nil, err
	}
	c.Attempts = 1
	return c, nil
}

func (i *Installer) cachedMemberClient(w *watcher, saved config.InstallerConfig) (*api.Client, error) {
	if w.client != nil && w.clientKey == saved.UpdateKey {
		return w.client, nil
	}
	c, err := i.memberClient(saved)
	if err != nil {
		return nil, err
	}
	if w.client != nil && w.client.HTTP != nil {
		w.client.HTTP.CloseIdleConnections()
	}
	w.client, w.clientKey = c, saved.UpdateKey
	return c, nil
}

func ready(state config.InstallerState, now time.Time) error {
	if state.Suspended {
		return errSuspended
	}
	if now.Before(state.RetryAt) {
		return fmt.Errorf("craft sync retries after %s", state.RetryAt.Local().Format(time.RFC3339))
	}
	return nil
}

// Sync runs under the same lock as the watcher and waits for its result.
func (i *Installer) Sync(ctx context.Context) error {
	release, err := i.Lock(ctx)
	if err != nil {
		return err
	}
	defer release()
	return i.SyncLocked(ctx)
}

func (i *Installer) SyncLocked(ctx context.Context) (result error) {
	saved, err := i.Store.LoadInstaller()
	if err != nil {
		return err
	}
	if saved.WithUploader {
		i.WoWPath = saved.WoWPath
	}
	if err := i.clearPreviousKey(saved); err != nil {
		return err
	}
	state := i.stateFor(saved.UpdateKey)
	if err := ready(state, time.Now()); err != nil {
		if state.Suspended {
			// The key does not work any more, so the inbox must not keep orders.
			_, withdrawErr := i.withdrawSelected(saved, time.Now())
			err = errors.Join(errors.New(relinkMessage(saved)), withdrawErr)
		}
		return err
	}
	clients, err := i.selectedClients(saved)
	if err != nil {
		return err
	}
	w := watcher{badSaves: map[string]config.FileSignature{}, diag: diagnostics.Reporter{Dir: i.Store.Dir, File: diagnostics.InstallerSentFile}}
	w.discover(clients)
	w.wowPath = saved.WoWPath
	w.allowBank = saved.WithUploader
	defer w.endPass()
	w.sample()
	for path, stamp := range w.previous {
		source, known := state.Sources[path]
		if !known || source.Signature != stamp || hasDueObservation(source, time.Now()) {
			if err := wait(ctx, sampleEvery); err != nil {
				return err
			}
			break
		}
	}
	c, err := i.memberClient(saved)
	if err != nil {
		return err
	}
	defer i.checkMemberKey(c, &w, saved, &result)
	state.Clients = clients
	pruneState(&state, w.clients, w.files)
	stable := w.sample()
	if !saved.WithUploader {
		_ = w.recap.Sync(w.clients, time.Now())
	} else {
		i.ensureSlots(w.clients)
	}
	_, err = w.sync(ctx, c, &state, stable, time.Now(), true)
	if state.Suspended {
		i.Store.Notice(config.MemberNotice, relinkMessage(saved))
		_, clearErr := i.withdrawOrders(w.clients, time.Now())
		return errors.Join(err, errors.New(relinkMessage(saved)), i.Store.SaveInstallerState(state), clearErr)
	}
	orderErr := i.syncMemberOrders(ctx, c, &w, saved.UpdateKey, stable, time.Now(), true)
	i.legacyFeeds(ctx, c, &w, saved, time.Now())
	err = errors.Join(err, orderErr, i.Store.SaveInstallerState(state))
	// Last: the reports are optional, so a slow server never holds the sync, the calendar or the saved state back.
	if !saved.WithUploader && !c.Unauthorized() {
		w.sendDiagnostics(ctx, c, stable, time.Now())
	}
	return err
}

func pruneState(state *config.InstallerState, clients, files []string) {
	if len(clients) == 0 {
		return
	}
	keepFolders := map[string]bool{}
	for _, client := range clients {
		keepFolders[wow.AddonDir(client)] = true
	}
	for folder := range state.Destinations {
		if !keepFolders[folder] {
			delete(state.Destinations, folder)
		}
	}
	keepFiles := map[string]bool{}
	for _, path := range files {
		keepFiles[path] = true
	}
	for path := range state.Sources {
		if !keepFiles[path] {
			delete(state.Sources, path)
		}
	}
}

func wait(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// Watch checks saved files on each tick and rediscovers clients at each refresh.
func (i *Installer) Watch(ctx context.Context) error {
	if i.Store == nil {
		return config.ErrNoKey
	}
	if saved, err := i.Store.LoadInstaller(); err != nil {
		return err
	} else if saved.WithUploader {
		return errUploaderOwnsSync
	}

	lock, ok := i.controller().Acquire(time.Second)
	if !ok {
		if i.controller().Running() {
			return nil
		}
		return errors.New("cannot open the member watcher control port")
	}
	defer lock.Release()
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		select {
		case <-lock.Quit:
			cancel()
		case <-runCtx.Done():
		}
	}()
	log := i.Store.NewInstallerLog()
	log.Printf("watcher started")
	update.CleanupOld(shortcut.StableExe(i.Shortcut))
	// The rename runs under the installer lock, so stop, forget and update cannot change the same files at the same time.
	if release, err := i.Lock(runCtx); err == nil {
		if saved, err := i.Store.LoadInstaller(); err == nil && !saved.WithUploader && runCtx.Err() == nil {
			i.migrateNames(log)
			orders, orderErr := i.Store.LoadOrdersState()
			if orderErr == nil && !orders.Suspended && !i.Store.LoadInstallerState().Suspended {
				i.Store.Notice(config.MemberNotice, "")
			}
		}
		release()
	} else if runCtx.Err() == nil {
		return err
	}
	w := watcher{badSaves: map[string]config.FileSignature{}, diag: diagnostics.Reporter{Dir: i.Store.Dir, File: diagnostics.InstallerSentFile}}
	for runCtx.Err() == nil {
		release, err := i.Lock(runCtx)
		if err != nil {
			if runCtx.Err() != nil {
				break
			}
			return err
		}
		restart, err := i.watchStep(runCtx, &w, time.Now())
		if restart && runCtx.Err() == nil {
			lock.Release()
			startErr := i.startWatcher(runCtx)
			if startErr != nil {
				i.Store.Notice(config.MemberNotice, "The watcher did not restart after the update. Run qm-installer update.")
				log.Printf("restart failed. Run qm-installer update.")
			}
			release()
			return errors.Join(err, startErr)
		}
		release()
		if errors.Is(err, config.ErrNoKey) || errors.Is(err, errUploaderOwnsSync) {
			return nil
		}
		if err != nil && runCtx.Err() == nil {
			log.Printf("watcher check failed")
		}
		if waitForPass(runCtx, &w, time.Now()) != nil {
			break
		}
	}
	return nil
}

// waitForPass waits for the next pass of the watcher. It looks at the stamps of the saves every tick, which costs a stat of
// each save. It ends at once when a save moved, and it ends after sampleEvery in any case.
func waitForPass(ctx context.Context, w *watcher, started time.Time) error {
	for {
		if err := wait(ctx, tickEvery); err != nil {
			return err
		}
		if time.Since(started) >= sampleEvery || w.moved() {
			return nil
		}
	}
}

func (i *Installer) watchStep(ctx context.Context, w *watcher, now time.Time) (bool, error) {
	saved, err := i.Store.LoadInstaller()
	if err != nil {
		return false, err
	}
	if saved.WithUploader {
		return false, errUploaderOwnsSync
	}
	return i.watchSaved(ctx, w, now, saved, true)
}

func (i *Installer) watchSaved(ctx context.Context, w *watcher, now time.Time, saved config.InstallerConfig, updateAddon bool) (restart bool, result error) {
	defer w.endPass()
	w.allowBank = saved.WithUploader && !updateAddon
	state := i.stateFor(saved.UpdateKey)
	if w.key != state.KeyID || w.wowPath != saved.WoWPath {
		if err := i.clearPreviousKey(saved); err != nil {
			return false, err
		}
		w.nextRefresh, w.nextFeed, w.bundle = time.Time{}, time.Time{}, false
		w.key, w.wowPath = state.KeyID, saved.WoWPath
	}
	// The clients and the account saves are found again on every pass. A copy of
	// a save that appeared a minute ago must count when a command is sent, a
	// binding is made or an inbox is written. The order pass proves a save only
	// when it is stable, so a new file waits one more pass.
	clients, err := i.selectedClients(saved)
	if err != nil {
		first := state.LastError != "no_client" || len(w.clients) != 0 || len(state.Clients) != 0
		state.LastError = "no_client"
		w.discover(nil)
		state.Clients = nil
		if !first {
			return false, err
		}
		return false, errors.Join(err, i.Store.SaveInstallerState(state))
	}
	known := len(state.Sources) + len(state.Destinations)
	discovered := !slices.Equal(clients, w.clients) || !slices.Equal(clients, state.Clients)
	w.discover(clients)
	state.Clients = clients
	pruneState(&state, w.clients, w.files)
	discovered = discovered || known != len(state.Sources)+len(state.Destinations)
	stable := w.sample()
	// The recap is local, so a stopped key or a failed request does not hold it back.
	if !saved.WithUploader {
		_ = w.recap.Sync(w.clients, now)
	}
	if ready(state, now) != nil {
		// A key that does not work any more keeps no order data in the game.
		// The cache is compared on every tick, because the game can write an
		// older copy back.
		var clearErr error
		if state.Suspended {
			_, clearErr = i.withdrawOrders(w.clients, now)
		} else {
			clearErr = i.syncMemberOrders(ctx, nil, w, saved.UpdateKey, stable, now, false)
		}
		if discovered {
			return false, errors.Join(i.Store.SaveInstallerState(state), clearErr)
		}
		return false, clearErr
	}
	c, err := i.cachedMemberClient(w, saved)
	if err != nil {
		return false, err
	}
	defer i.checkMemberKey(c, w, saved, &result)
	full := !now.Before(w.nextRefresh)
	var installErr error
	if full && !updateAddon {
		i.ensureSlots(w.clients)
		w.nextRefresh = refreshTime(now)
	}
	if full && updateAddon {
		started := time.Now()
		outcome, err := i.apply(ctx, c, w.clients)
		received := now.Add(time.Since(started))
		retry := func(cause error) error {
			setRetry(&state, received, cause)
			var clearErr error
			if state.Suspended {
				i.Store.Notice(config.MemberNotice, relinkMessage(saved))
				_, clearErr = i.withdrawOrders(w.clients, now)
			}
			return errors.Join(cause, i.Store.SaveInstallerState(state), clearErr)
		}
		var folders addonFoldersError
		switch {
		case errors.Is(err, context.Canceled):
			return false, err
		case errors.As(err, &folders):
			installErr = err
		case err != nil:
			return outcome.Restart, retry(err)
		}
		if outcome.selfUpdateErr != nil {
			var refusal *api.Error
			if !errors.As(outcome.selfUpdateErr, &refusal) || refusal.Retryable() {
				return false, retry(outcome.selfUpdateErr)
			}
		}
		w.nextRefresh = refreshTime(now)
		if installErr != nil {
			w.nextRefresh = now.Add(time.Minute)
		}
		if outcome.Restart {
			return true, i.Store.SaveInstallerState(state)
		}
	}
	// On a pass that is not full the member pass (calendar included) runs before the craft sync, so a command that a reload
	// just saved goes out first. A full pass keeps the old order: the craft route proves the key before the member pass uses it.
	var memberErr error
	if !full {
		memberErr = i.syncMemberOrders(ctx, c, w, saved.UpdateKey, stable, now, false)
		if c.Unauthorized() {
			return false, memberErr
		}
	}
	changed, err := w.sync(ctx, c, &state, stable, now, full)
	if state.Suspended {
		// The craft route refused the key. The next passes send nothing, and the inbox and the calendar file are emptied.
		i.Store.Notice(config.MemberNotice, relinkMessage(saved))
		_, clearErr := i.withdrawOrders(w.clients, now)
		return false, errors.Join(err, memberErr, i.Store.SaveInstallerState(state), clearErr)
	}
	if installErr != nil && state.LastError == "" {
		state.LastError = "addon_install_failed"
	}
	if changed || full || discovered {
		err = errors.Join(err, i.Store.SaveInstallerState(state))
	}
	if full {
		memberErr = i.syncMemberOrders(ctx, c, w, saved.UpdateKey, stable, now, true)
		// Last: the loot lists are optional, so a slow reply never holds the calendar or the work orders back.
		i.legacyFeeds(ctx, c, w, saved, now)
	}
	// Last: the reports are optional, so a slow server never holds the craft sync, the calendar or the saved state back.
	if !saved.WithUploader && !c.Unauthorized() {
		w.sendDiagnostics(ctx, c, stable, now)
	}
	return false, errors.Join(installErr, err, memberErr)
}

// syncMemberOrders runs the work order pass of a member and saves its own
// private state. A nil client limits the pass to local checks and inbox writes.
func (i *Installer) syncMemberOrders(ctx context.Context, c *api.Client, w *watcher, key string, stable map[string]config.FileSignature, now time.Time, full bool) error {
	state, err := i.ordersStateFor(key, now)
	if err != nil {
		if c != nil {
			return errors.Join(err, i.runCalendar(ctx, c, w, nil, key, now, full))
		}
		return err
	}
	migrated := ensureBindingEpoch(&state, now)
	// What the saves say now needs no request, so it is read on every pass, also
	// while a retry time keeps the order pass and the questions to the server
	// waiting. A character that changed puts the binding in question until the
	// server answers, and the question is kept in the state.
	ev := w.evidence(stable, now)
	if !state.OwnerPending && ev.moved(&state, w.clients) {
		state.OwnerPending, migrated = true, true
	}
	changed := migrated
	w.bound = nil
	if c != nil {
		bound, bindErr := i.autoBind(ctx, c, w, &state, stable, now, full)
		if errors.Is(bindErr, errUnstableOrderIdentity) {
			// The save is not verified yet, so the inbox clears and no command goes out.
			// The calendar snapshot needs no binding, so it still refreshes.
			return errors.Join(publishInbox(&state, w.clients, inboxEvidence{}), i.runCalendar(ctx, c, w, &state, key, now, full))
		}
		// A new binding reads the lists at once, so the first open shows orders.
		synced, syncErr := i.syncOrders(ctx, c, w, &state, stable, now, full || (bound && state.Binding != nil))
		changed = changed || bound || synced
		err = errors.Join(bindErr, syncErr)
		if state.Suspended && state.Binding != nil {
			revokeOrders(&state, now)
			changed = true
		}
		if state.Suspended {
			if changed {
				i.memberRefused()
			}
			// The calendar holds signups and receipts of the member, so it goes at once.
			err = errors.Join(err, i.withdrawCalendar(w.clients, true))
		}
	}
	if changed || err != nil {
		if saveErr := i.Store.SaveOrdersState(state); saveErr != nil {
			if state.Suspended {
				// A refused key keeps no orders in the game, also when the state cannot be written.
				return errors.Join(err, saveErr, publishInbox(&state, w.clients, ev))
			}
			if c != nil {
				return errors.Join(err, saveErr, i.runCalendar(ctx, c, w, nil, key, now, full))
			}
			return errors.Join(err, saveErr)
		}
	}
	// The inbox is compared on every pass, also when nothing changed: the game
	// can write an older copy back after a reload. The retry time of a request
	// is about timing only: the gate asks about the files and the pending
	// question, never about the clock.
	err = errors.Join(err, publishInbox(&state, w.clients, ev))
	if c != nil && !state.Suspended {
		err = errors.Join(err, i.runCalendar(ctx, c, w, &state, key, now, full))
	}
	return err
}

func (i *Installer) runCalendar(ctx context.Context, c *api.Client, w *watcher, orders *config.OrdersState, key string, now time.Time, full bool) error {
	calendarErr := i.syncCalendar(ctx, c, w, orders, key, now, full)
	if errors.Is(calendarErr, errCalendarRevoked) {
		i.memberRefused()
		// The refusal of the key ends the work order import and clears CalendarData.lua, as it does on any other route.
		_, withdrawErr := i.withdrawOrders(w.clients, now)
		calendarErr = errors.Join(calendarErr, withdrawErr)
	}
	return calendarErr
}

func (i *Installer) memberRefused() {
	saved, _ := i.Store.LoadInstaller()
	i.Store.Notice(config.MemberNotice, relinkMessage(saved))
}

func refreshTime(now time.Time) time.Time {
	return now.Add(refreshEvery - time.Minute + time.Duration(rand.Int64N(int64(2*time.Minute))))
}

// Status reports the watcher and each sync without showing either credential.
func (i *Installer) Status() {
	if i.Store == nil {
		return
	}
	saved, _ := i.Store.LoadInstaller()
	if saved.WithUploader {
		fmt.Fprintln(i.Out, "Member sync uses the uploader. Run qm-uploader sync to refresh now.")
		if cfg, err := i.Store.LoadConfig(); err != nil || !sameClient(saved.WoWPath, cfg.WoWPath) {
			fmt.Fprintln(i.Out, "The member link needs the same WoW folder. Run qm-uploader member link.")
		}
	} else {
		running := i.controller().Running()
		if target := i.autostartTarget(); target.GOOS == "darwin" {
			fmt.Fprint(i.Out, autostart.MacStatus(target, running))
		} else {
			fmt.Fprintf(i.Out, "Watcher running: %t\nStart at login: %t\n", running, autostart.Registered(target))
		}
		if saved.UpdateKey == "" {
			fmt.Fprintln(i.Out, "Run qm-installer install to link this PC.")
		} else if !running {
			fmt.Fprintln(i.Out, "Run qm-installer update to start the watcher.")
		}
		fmt.Fprintln(i.Out, "Run qm-installer sync to refresh now.")
	}
	state := i.Store.LoadInstallerState()
	lastError := cmp.Or(state.LastError, "none")
	fmt.Fprintf(i.Out, "Last craft sync: %s\nLast error: %s\nNext retry: %s\n",
		timeLabel(state.LastSync), lastError, timeLabel(nextRetry(state)))
	var reasons []string
	for _, source := range state.Sources {
		for _, ob := range source.Observations {
			if ob.Reason != "" && !slices.Contains(reasons, ob.Reason) {
				reasons = append(reasons, ob.Reason)
			}
		}
	}
	if len(reasons) != 0 {
		slices.Sort(reasons)
		fmt.Fprintf(i.Out, "Observation errors: %s\n", strings.Join(reasons, ", "))
	}
	ordersSuspended := i.ordersStatus(saved.WithUploader)
	if state.Suspended || ordersSuspended {
		fmt.Fprintln(i.Out, relinkMessage(saved))
	}
	if calendar, err := i.Store.LoadCalendarState(); err != nil {
		fmt.Fprintln(i.Out, "The calendar state cannot be read.")
	} else if calendar.LastError != "" {
		fmt.Fprintf(i.Out, "Calendar error: %s\n", calendar.LastError)
	}
	for _, client := range state.Clients {
		fmt.Fprintf(i.Out, "WoW folder: %s\n", client)
	}
}

// ordersStatus shows the state of the work order pass. It prints counts and
// times only: no order, note or member data goes to the console.
func (i *Installer) ordersStatus(withUploader bool) bool {
	state, err := i.Store.LoadOrdersState()
	if err != nil {
		fmt.Fprintln(i.Out, "Work orders: the private state cannot be read, nothing is sent")
		return false
	}
	lastError := cmp.Or(state.LastError, "none")
	binding := "not bound. Run: qm-installer orders bind INSTALL_ID"
	if withUploader {
		binding = "not bound. Run qm-uploader orders bind INSTALL_ID"
	}
	if state.Binding != nil {
		binding = "bound to install " + state.Binding.InstallID
		if state.Binding.Auto {
			binding += " (automatic)"
		}
	}
	fmt.Fprintf(i.Out, "Work order import: %s\n", binding)
	outcomes := map[string]int{}
	for _, receipt := range state.Receipts {
		outcomes[cmp.Or(receipt.Outcome, "open")]++
	}
	fmt.Fprintf(i.Out, "Work order commands: %d open, %d applied, %d refused, %d unconfirmed\n",
		outcomes["open"], outcomes[orders.Applied], outcomes[orders.Refused], outcomes[orders.Unconfirmed])
	fmt.Fprintf(i.Out, "Work order last error: %s\nWork order next retry: %s\n", lastError, timeLabel(state.RetryAt))
	if state.Snapshot == nil {
		fmt.Fprintln(i.Out, "Work order lists: not read yet")
		return state.Suspended
	}
	fmt.Fprintf(i.Out, "Work order lists: %d available, %d mine, %d requested, refreshed %s\n",
		len(state.Snapshot.Available), len(state.Snapshot.Mine), len(state.Snapshot.Requested),
		timeLabel(state.Snapshot.RefreshedAt))
	return state.Suspended
}

func nextRetry(state config.InstallerState) time.Time {
	if state.Suspended || !state.RetryAt.IsZero() {
		return state.RetryAt
	}
	var next time.Time
	consider := func(at time.Time) {
		if !at.IsZero() && (next.IsZero() || at.Before(next)) {
			next = at
		}
	}
	for _, dest := range state.Destinations {
		consider(dest.RetryAt)
	}
	for _, source := range state.Sources {
		for _, ob := range source.Observations {
			consider(ob.RetryAt)
		}
	}
	return next
}

func timeLabel(t time.Time) string {
	if t.IsZero() {
		return "none"
	}
	return t.Local().Format(time.RFC3339)
}

func (i *Installer) checkMemberKey(c *api.Client, w *watcher, saved config.InstallerConfig, result *error) {
	if !c.Unauthorized() {
		return
	}
	w.installSeen, w.bound, w.client, w.clientKey = nil, nil, nil, ""
	w.identityAnswers, w.identitySeen = nil, nil
	c.HTTP.CloseIdleConnections()
	i.Store.Notice(config.MemberNotice, relinkMessage(saved))
	_, err := i.withdrawSelected(saved, time.Now())
	*result = errors.Join(*result, err)
}

func (i *Installer) legacyFeeds(ctx context.Context, c *api.Client, w *watcher, saved config.InstallerConfig, now time.Time) {
	if w.bundle || c.Unauthorized() {
		return
	}
	state, err := i.Store.LoadOrdersState()
	if err == nil && state.Suspended {
		return
	}
	_ = w.syncStrategies(ctx, c, now)
	if !saved.WithUploader && !c.Unauthorized() {
		w.refreshLedger(ctx, c, now)
	}
}

// Another companion can replace the saved key while this watcher is stopped.
func (i *Installer) clearPreviousKey(saved config.InstallerConfig) error {
	prior, err := i.Store.LoadFeeds()
	if err != nil {
		return err
	}
	if prior.KeyID == "" || prior.KeyID == keyID(saved.UpdateKey) {
		return nil
	}
	clients := appendUnique(i.knownClients(saved), prior.Clients)
	_, err = i.withdrawOrders(clients, time.Now())
	return err
}
