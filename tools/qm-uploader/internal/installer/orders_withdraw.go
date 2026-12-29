package installer

import (
	"errors"
	"slices"
	"time"

	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/update"
)

// revokeOrdersState ends the work order import in the private state, and saves
// it, before anything else is cleaned. A restart or a failed step later cannot
// bring the snapshot, the binding or the queue back. A damaged state file cannot
// be trusted: it is replaced by a state that withdraws every binding, up to the
// epoch that the inbox files of this PC name or up to now. The caller holds the
// installer lock. It returns the state that it saved. When an inbox file cannot
// be read, it saves nothing and returns the state with the error: the state
// stays lost, so the next run reads the epochs again.
func (i *Installer) revokeOrdersState(now time.Time) (config.OrdersState, error) {
	state, err := i.Store.LoadOrdersState()
	saved, keyErr := i.Store.LoadInstaller()
	if errors.Is(err, config.ErrOrdersState) || (err == nil && keyErr == nil && noOrderState(state)) {
		state, err := i.lostOrderState(saved, now)
		if err != nil {
			return state, err
		}
		return state, i.Store.SaveOrdersState(state)
	}
	if err != nil {
		return state, err
	}
	if state.Binding == nil && state.Snapshot == nil && (state.Suspended || state.KeyID == "") {
		// Done earlier, or nothing of this PC was ever bound.
		return state, nil
	}
	revokeOrders(&state, now)
	return state, i.Store.SaveOrdersState(state)
}

func noOrderState(state config.OrdersState) bool {
	return state.KeyID == "" && state.Binding == nil && state.Snapshot == nil && state.Withdrawn == 0
}

// lostOrderState is the state for a private work order state that is lost: a
// damaged file, or no file on a PC that has a key. Every binding of the PC is
// withdrawn, and the installer stays suspended until the member installs again.
//
// The epoch of the withdrawal is now, or the highest epoch that the inbox
// files of the clients of this installer still name, when that is higher. The
// clock can have gone back since the last binding. The addon holds the epoch
// of that binding: it drops nothing for a withdrawal below it, and it refuses
// a pairing with an epoch that is not above it. The inbox files are the helper
// of the inbox add-on and the cache of each account. They hold numbers only.
//
// The limit: these files do not always name the epoch. The installer empties
// a cache when it cannot prove the bound save, and the helper names only
// bindings that ended. The save of the addon, which holds the epoch that the
// game holds, is not read. When no file names an epoch, the epoch is now, and
// the game keeps the orders of a binding above it until the clock passes it.
//
// When an inbox file cannot be read, the other files are read all the same.
// The state names the highest epoch that was read, and the error is returned.
// The caller must not save that state. A saved state ends the recovery, and
// the epoch of the file that was not read would be lost. The caller still
// marks each cache that it could read with the epoch of the state, and that
// replaces the numbers in the cache. So the epoch must be at least the epoch
// of each file that was read.
func (i *Installer) lostOrderState(saved config.InstallerConfig, now time.Time) (config.OrdersState, error) {
	epoch, err := recoverInboxEpoch(i.knownClients(saved), max(now.Unix(), 1))
	state := config.NewOrdersState("")
	if saved.UpdateKey != "" {
		state.KeyID = keyID(saved.UpdateKey)
	}
	state.Withdrawn = epoch
	state.EpochFloor = epoch
	state.Ended = map[string]int64{update.AnyInstall: epoch}
	state.Suspended, state.LastError = true, "unauthorized"
	return state, err
}

func recoverInboxEpoch(clients []string, floor int64) (int64, error) {
	var err error
	for _, client := range clients {
		held, readErr := update.InboxEpoch(client)
		floor, err = max(floor, held), errors.Join(err, readErr)
	}
	return floor, err
}

// withdrawOrders is the end of the work order import after a refused key, a key
// that is replaced, or forget. The private state ends first. Then every inbox
// cache of the clients carries the withdrawal marker, so the addon drops its
// private orders the next time that the board opens. The caller holds the
// installer lock. Both parts run, and both errors are returned.
func (i *Installer) withdrawOrders(clients []string, now time.Time) (config.OrdersState, error) {
	clients = i.withFeedClients(clients)
	state, err := i.revokeOrdersState(now)
	if err != nil && state.Withdrawn == 0 {
		// The state could not be read or saved, and no epoch of it is known.
		// The caches still go: every binding up to now is withdrawn, which no
		// binding of a later time is.
		state.Withdrawn = max(now.Unix(), 1)
		state.Ended = map[string]int64{update.AnyInstall: state.Withdrawn}
	}
	clearErr := i.clearOrderWithdrawals(clients, &state, withdrawalOf(&state), err == nil)
	// CalendarData.lua holds signups and receipts of the member, so it goes with the orders.
	return state, i.withdrawCalendar(clients, true, errors.Join(err, clearErr))
}

// clearOrderWithdrawals retries a wildcard withdrawal if cleanup finds a
// higher epoch than the first scan. The installer lock covers the state save
// and both cleanup attempts.
func (i *Installer) clearOrderWithdrawals(clients []string, state *config.OrdersState, withdrawal update.Withdrawal, saveFloor bool) error {
	err := clearInboxes(clients, "", "", withdrawal)
	var advanced *update.InboxEpochAdvanced
	if !errors.As(err, &advanced) {
		return err
	}

	epoch, scanErr := recoverInboxEpoch(clients, advanced.Epoch)
	state.Withdrawn = max(state.Withdrawn, epoch)
	state.EpochFloor = max(state.EpochFloor, epoch)
	if state.Ended == nil {
		state.Ended = map[string]int64{}
	}
	state.Ended[update.AnyInstall] = epoch
	if saveFloor {
		if err := i.Store.SaveOrdersState(*state); err != nil {
			return errors.Join(scanErr, err)
		}
	}
	withdrawal.Epoch, withdrawal.Installs = epoch, state.Ended
	return errors.Join(scanErr, clearInboxes(clients, "", "", withdrawal))
}

// withdrawSelected is withdrawOrders for the clients that the saved config
// selects, the clients that the run selects now, and the ones that the watcher
// last knew. A run that moves to another WoW folder must still end the orders
// in the old one. With no client there is no cache to mark.
func (i *Installer) withdrawSelected(saved config.InstallerConfig, now time.Time) (config.OrdersState, error) {
	return i.withdrawOrders(i.knownClients(saved), now)
}

func appendUnique(dst []string, lists ...[]string) []string {
	for _, list := range lists {
		for _, item := range list {
			if !slices.Contains(dst, item) {
				dst = append(dst, item)
			}
		}
	}
	return dst
}

// knownClients are the client folders of this installer, new and old: the
// ones that the run selects now, the ones that the saved folder selects, and the
// ones that the watcher recorded at its last pass. A folder that is gone or that
// holds no WoW client is not listed. The order is stable.
func (i *Installer) knownClients(saved config.InstallerConfig) []string {
	current, _ := i.selectedClients(saved)
	earlier := *i
	earlier.WoWPath = saved.WoWPath
	old, _ := earlier.clients()
	var recorded []string
	if i.Store != nil {
		recorded = i.Store.LoadInstallerState().Clients
	}
	return appendUnique(nil, current, old, recorded)
}

// clearPreviousInboxes ends the inbox of a client that the installer leaves: a
// run that selects another WoW folder. The binding cannot be proved there any
// more, so the cache of its install, and of each install that ended, is emptied
// and the helper file keeps the withdrawals. The inbox of a client that the run
// still selects is the watcher's.
func (i *Installer) clearPreviousInboxes(saved config.InstallerConfig, current []string) error {
	state, err := i.Store.LoadOrdersState()
	if err != nil {
		return err
	}
	var left []string
	for _, client := range i.withFeedClients(i.knownClients(saved)) {
		if !slices.Contains(current, client) {
			left = append(left, client)
		}
	}
	// CalendarData.lua and the courier slots of the abandoned folder hold signups and receipts too.
	return i.withdrawCalendar(left, false, clearInboxes(left, "", "", withdrawalOf(&state)))
}

// keepEpochFloor is the last step of forget. The private state goes, and only
// the epoch floor and the withdrawals stay: numbers and install ids, no order,
// key, name or receipt. A binding of a new key then gets a higher epoch than
// every withdrawal that a game account already holds, also in the same second
// and when the clock went back. A PC that never bound anything keeps nothing.
func (i *Installer) keepEpochFloor(state config.OrdersState) error {
	floor := config.NewOrdersState("")
	floor.EpochFloor = max(state.EpochFloor, state.Withdrawn)
	floor.Withdrawn, floor.Ended = state.Withdrawn, state.Ended
	if floor.EpochFloor == 0 {
		return i.Store.DeleteOrdersState()
	}
	return i.Store.SaveOrdersState(floor)
}
