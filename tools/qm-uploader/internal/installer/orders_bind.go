package installer

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/orders"
)

// errNotBound means that the work order import has no binding for this member
// key. The member binds one account save first.
var errNotBound = errors.New("the work order import is not bound")

// errOrdersRevoked means that the server refused the member key. The import has
// ended: it binds nothing and exports nothing until a new key replaces the key.
var errOrdersRevoked = errors.New("the server refused the key, so the work order import has ended")

func ordersRefused(saved config.InstallerConfig) error {
	if saved.WithUploader {
		return fmt.Errorf("%w. Run qm-uploader member link", errOrdersRevoked)
	}
	return fmt.Errorf("%w. Run qm-installer install", errOrdersRevoked)
}

func bindHelp(saved config.InstallerConfig, cause error) error {
	program := "qm-installer"
	if saved.WithUploader {
		program = "qm-uploader"
	}
	return fmt.Errorf("%w. Run %s orders bind INSTALL_ID", cause, program)
}

// BindOrders binds the work order import to the one account save that holds
// installID, and prints the pairing text and nothing else. A repeat for the
// same account and the same member key prints the same pairing and changes
// nothing more. When the binding was automatic, it becomes the member's own.
// It keeps its binding id and its epoch, so a save that imported the pairing
// stays paired. The command removes the automatic inbox first, under the lock:
// the watcher writes the inbox of a manual binding when the save carries the
// pairing. When the inbox cannot be removed, the binding stays automatic and
// the command returns the error. Any other bind starts a new binding epoch:
// the snapshot goes, every open attempt and every queued command ends as
// unconfirmed, and a save sends nothing until it carries the new epoch.
func (i *Installer) BindOrders(ctx context.Context, installID string) error {
	if i.Store == nil {
		return config.ErrNoKey
	}
	if !orders.ValidInstallID(installID) {
		return fmt.Errorf("%q is not a valid install ID", installID)
	}
	release, err := i.Lock(ctx)
	if err != nil {
		return err
	}
	defer release()

	saved, err := i.Store.LoadInstaller()
	if err != nil {
		return err
	}
	if i.stateFor(saved.UpdateKey).Suspended {
		return ordersRefused(saved)
	}
	account, err := i.boundAccount(ctx, saved, installID)
	if err != nil {
		return err
	}
	now := time.Now()
	state, err := i.ordersStateFor(saved.UpdateKey, now)
	if err != nil {
		return err
	}
	if state.Suspended {
		return ordersRefused(saved)
	}
	binding := state.Binding
	switch {
	case binding == nil || binding.KeyID != state.KeyID ||
		binding.InstallID != installID || binding.AccountID != account:
		id, err := newBindingID()
		if err != nil {
			return err
		}
		binding = &config.Binding{
			InstallID: installID, AccountID: account, KeyID: state.KeyID, BindingID: id,
		}
		startBinding(&state, binding, now)
		if err := i.Store.SaveOrdersState(state); err != nil {
			return err
		}
		// The cache of the old binding goes now. The watcher writes the new
		// cache once the save is proved.
		if err := i.clearAllInboxes(saved, withdrawalOf(&state)); err != nil {
			return err
		}
	case binding.Auto:
		if err := i.clearAllInboxes(saved, withdrawalOf(&state)); err != nil {
			return err
		}
		// The member takes over the account that the installer bound itself. The
		// epoch stays, so a save that imported it stays paired, and the binding
		// is the member's from now on: nothing re-checks it.
		binding.Auto, binding.Character, state.OwnerPending = false, "", false
		if err := i.Store.SaveOrdersState(state); err != nil {
			return err
		}
	}
	fmt.Fprint(i.Out, pairingLine(binding.InstallID, binding.BindingID))
	return nil
}

// ExportOrders prints the results document of the current binding. It reads
// the private state only: it makes no request and writes no state.
func (i *Installer) ExportOrders() error {
	if i.Store == nil {
		return config.ErrNoKey
	}
	saved, err := i.Store.LoadInstaller()
	if err != nil {
		return err
	}
	state, err := i.Store.LoadOrdersState()
	if err != nil {
		return err
	}
	// A key that the server refused ends the import: the document of the last
	// snapshot is not printed any more.
	if state.Suspended || i.stateFor(saved.UpdateKey).Suspended {
		return ordersRefused(saved)
	}
	binding := state.Binding
	if binding == nil || binding.KeyID != keyID(saved.UpdateKey) {
		return bindHelp(saved, errNotBound)
	}
	if !orders.ValidInstallID(binding.InstallID) || !wireBindingID.MatchString(binding.BindingID) {
		return bindHelp(saved, errors.New("the saved work order binding is not valid"))
	}
	fmt.Fprint(i.Out, resultsDocument(state, binding))
	return nil
}

// boundAccount is the account folder of the one stable save that holds
// installID. A save that changed while it was sampled is not read, and two
// saves with the same install ID are refused.
func (i *Installer) boundAccount(ctx context.Context, saved config.InstallerConfig, installID string) (string, error) {
	clients, err := i.selectedClients(saved)
	if err != nil {
		return "", err
	}
	w := watcher{badSaves: map[string]config.FileSignature{}}
	w.discover(clients)
	w.sample()
	if err := wait(ctx, i.sampleWait()); err != nil {
		return "", err
	}
	var accounts []string
	for path, stamp := range w.sample() {
		raw, err := readSave(path, stamp)
		if err != nil {
			continue
		}
		outbox, err := orders.Read(raw)
		if err != nil || outbox.InstallID != installID {
			continue
		}
		if account := accountOfSave(path); account != "" {
			accounts = append(accounts, account)
		}
	}
	switch len(accounts) {
	case 1:
		return accounts[0], nil
	case 0:
		return "", fmt.Errorf("no stable account save of the selected client holds the install ID %q. Close the game and run the command again", installID)
	default:
		return "", fmt.Errorf("%d account saves hold the install ID %q. The import needs exactly one", len(accounts), installID)
	}
}

// plainSave reports whether the save and the two folders above it are real
// folders and a real file, not links.
func plainSave(path string) bool {
	for _, part := range []string{path, filepath.Dir(path), filepath.Dir(filepath.Dir(path))} {
		info, err := os.Lstat(part)
		if err != nil || info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			return false
		}
	}
	return true
}

// accountOfSave is the account folder of a SavedVariables path.
func accountOfSave(path string) string {
	parts := strings.Split(filepath.ToSlash(path), "/")
	for n, part := range parts {
		if part == "Account" && n+1 < len(parts) {
			return parts[n+1]
		}
	}
	return ""
}

// newBindingID is a new binding epoch: 32 lowercase hexadecimal characters.
func newBindingID() (string, error) {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw[:]), nil
}

func (i *Installer) sampleWait() time.Duration {
	if i.SampleWait > 0 {
		return i.SampleWait
	}
	return sampleEvery
}
