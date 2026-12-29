package update

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/orders"
)

// InboxName is the folder, the manifest name and the SavedVariables file name of
// the work order inbox. It is a load-on-demand add-on of its own: the game
// loads it when the board opens, and it reads one account's cache file only.
const InboxName = "TigerTeamInbox"

// InboxGlobal is the account-wide SavedVariables global of the inbox.
const InboxGlobal = "TigerTeamInboxDB"

// inboxTOC and inboxHelper are fixed files. They hold no member data.
const inboxTOC = "## Interface: 16001\n" +
	"## AllowLoadGameType: camelot\n" +
	"## Title: Tiger Team Inbox\n" +
	"## Notes: Cache of Tiger Team work orders. The Tiger Team installer writes it. Safe to delete.\n" +
	"## LoadOnDemand: 1\n" +
	"## SavedVariables: " + InboxGlobal + "\n" +
	"\n" +
	InboxName + ".lua\n"

// InboxWithdrawnGlobal is the global that the helper file sets when the
// installer ended bindings. The game never saves it, because it is not a
// SavedVariables global, so an older copy of the cache cannot take it away.
const InboxWithdrawnGlobal = "TigerTeamInboxWithdrawn"

// AnyInstall is the key of a withdrawal that names no install: the installer
// lost its state, so every install of this PC is withdrawn.
const AnyInstall = "*"

const inboxHelperNote = "-- Written by the Tiger Team installer. It holds no order data, key or name.\n"

// Withdrawal is what the installer ended.
//
// Installs is the highest epoch of each install that had a binding that ended.
// It goes into the helper file, which only the installer writes. The game reads
// the helper each time that the inbox add-on loads, and the addon takes only
// the entry of its own install, so a later write of an older cache cannot undo
// it and an account of another install is not touched. The helper is the one
// durable authority of a named withdrawal.
//
// A zero Epoch and Scoped false is the older, unscoped call: the cache of every
// account is emptied, and with an Epoch above zero it also carries the marker
// of that epoch. The installer uses that only when it cannot name an install:
// it lost its state, or the state is from before the installs were recorded.
//
// With Scoped set the call changes only a cache that names an install that
// this withdrawal covers: an install in Installs, which gets the marker of its
// epoch, and Bound, the install that the installer publishes now, which gets an
// empty cache. A cache that names another install or holds only a marker
// stays as it is. A read error prevents scope selection for that cache.
type Withdrawal struct {
	Epoch    int64
	Installs map[string]int64
	Scoped   bool
	Bound    string
}

// covers reports what an unkept cache gets: whether this call may change it,
// and the epoch of the marker that it carries (zero is an empty cache).
func (w Withdrawal) covers(path string) (int64, bool, error) {
	if w.Epoch > 0 {
		held, err := cacheEpoch(path)
		if held > w.Epoch {
			return 0, false, &InboxEpochAdvanced{Epoch: held}
		}
		return w.Epoch, err == nil, err
	}
	if !w.Scoped {
		return w.Epoch, true, nil
	}
	ids, err := cacheInstalls(path)
	if err != nil {
		return 0, false, err
	}
	var epoch int64
	covered := false
	for _, install := range ids {
		if ended, ok := w.Installs[install]; ok && ended > 0 {
			epoch, covered = max(epoch, ended), true
		} else if install == w.Bound {
			covered = true
		}
	}
	return epoch, covered, nil
}

// cacheMax bounds a cache that is read to find its install. A valid cache is
// the payload limit of the addon plus its other fields.
const cacheMax = 64 << 10

// cacheInstalls is the install ids that the cache of one account names in its
// payload and in its pairing line. Both start with a version, a kind and the
// install id, separated by a tilde or, in an earlier document, by a tab. A cache
// that is missing, not a regular file, too large or not valid names none.
func cacheInstalls(path string) ([]string, error) {
	table, err := cacheTable(path)
	if err != nil || table == nil {
		return nil, err
	}
	var installs []string
	for _, name := range []string{"payload", "pairing"} {
		value, _ := table.Get(name)
		text, ok := value.(string)
		if !ok {
			continue
		}
		line, _, _ := strings.Cut(text, "\n")
		fields := strings.FieldsFunc(line, func(r rune) bool { return r == '~' || r == '\t' })
		if len(fields) >= 3 && orders.ValidInstallID(fields[2]) {
			installs = append(installs, fields[2])
		}
	}
	return installs, nil
}

// cacheTable is the saved table of the cache of one account. A cache that is
// missing, too large, not valid, or without the table has none.
func cacheTable(path string) (*lua.Table, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: %q", ErrUnsafeInbox, path)
	}
	if info.Size() > cacheMax {
		return nil, nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	globals, err := lua.Parse(raw)
	if err != nil {
		return nil, nil
	}
	table, _ := globals[InboxGlobal].(*lua.Table)
	return table, nil
}

// cacheEpoch is the highest epoch that the cache of one account names: its
// withdrawal marker, its binding epoch and its pairing epoch. A field that is
// not a positive whole number names none.
func cacheEpoch(path string) (int64, error) {
	table, err := cacheTable(path)
	if err != nil || table == nil {
		return 0, err
	}
	var epoch int64
	for _, name := range []string{"withdrawn_epoch", "binding_epoch", "pairing_epoch"} {
		value, _ := table.Get(name)
		number, isNumber := value.(lua.Number)
		if !isNumber {
			continue
		}
		if held, err := strconv.ParseInt(string(number), 10, 64); err == nil && held > 0 {
			epoch = max(epoch, held)
		}
	}
	return epoch, nil
}

// InboxEpoch is the highest epoch that the inbox files of one client name: an
// entry of the helper file, and the withdrawal, binding or pairing epoch of an
// account cache. The installer reads it when it lost its private state, so that
// it can withdraw and bind above an epoch that it cannot know otherwise. A
// client with no inbox file names zero. A file that cannot be read is an error.
// The other files are read all the same, and the epochs that they name come
// back with the error: the installer marks each cache that it could read with
// the epoch that it got, so an epoch that it does not return would be replaced
// by a lower one.
func InboxEpoch(client string) (int64, error) {
	var epoch int64
	var failed error
	helper := filepath.Join(client, "Interface", "AddOns", InboxName)
	if err := safeFolder(client, helper, false); err == nil {
		record, err := helperRecord(filepath.Join(helper, InboxName+".lua"))
		failed = err
		for _, held := range record {
			epoch = max(epoch, held)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		failed = err
	}
	root := filepath.Join(client, "WTF", "Account")
	if err := safeFolder(client, root, false); err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			failed = errors.Join(failed, err)
		}
		return epoch, failed
	}
	entries, err := os.ReadDir(root)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return epoch, errors.Join(failed, err)
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		folder := filepath.Join(root, entry.Name(), "SavedVariables")
		if err := safeFolder(client, folder, false); err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				failed = errors.Join(failed, err)
			}
			continue
		}
		held, err := cacheEpoch(filepath.Join(folder, InboxName+".lua"))
		epoch, failed = max(epoch, held), errors.Join(failed, err)
	}
	return epoch, failed
}

func isHelperKeyChar(c byte) bool {
	return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '*' || c == '-'
}

func scanHelperEntries(raw []byte, record map[string]int64) {
	var openPat = []byte(`["`)
	for pos := 0; pos < len(raw); {
		idx := bytes.Index(raw[pos:], openPat)
		if idx < 0 {
			return
		}
		kStart := pos + idx + 2
		kEnd := kStart
		for kEnd < len(raw) && kEnd-kStart < 128 && isHelperKeyChar(raw[kEnd]) {
			kEnd++
		}
		if kEnd == kStart || kEnd+5 > len(raw) || string(raw[kEnd:kEnd+5]) != `"] = ` {
			pos = kStart
			continue
		}
		dStart := kEnd + 5
		dEnd := dStart
		for dEnd < len(raw) && dEnd-dStart < 16 && raw[dEnd] >= '0' && raw[dEnd] <= '9' {
			dEnd++
		}
		if dEnd == dStart || dEnd >= len(raw) || raw[dEnd] != ',' {
			pos = kStart
			continue
		}
		var epoch int64
		for i := dStart; i < dEnd; i++ {
			epoch = epoch*10 + int64(raw[i]-'0')
		}
		if epoch > 0 {
			record[string(raw[kStart:kEnd])] = epoch
		}
		pos = dEnd + 1
	}
}

// helperRecord reads the withdrawals. A missing file does not prevent a merge.
func helperRecord(path string) (map[string]int64, error) {
	record := map[string]int64{}
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return record, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: %q", ErrUnsafeInbox, path)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	scanHelperEntries(raw, record)
	return record, nil
}

// inboxHelper is the text of the helper file: the withdrawals that were written
// before, raised by the ones that are named now. A withdrawal never goes down.
func inboxHelper(path string, withdrawal Withdrawal) ([]byte, error) {
	record, err := helperRecord(path)
	if err != nil {
		return nil, fmt.Errorf("read the inbox helper: %w", err)
	}
	for install, epoch := range withdrawal.Installs {
		if (install == AnyInstall || orders.ValidInstallID(install)) && epoch > record[install] {
			record[install] = epoch
		}
	}
	if len(record) == 0 {
		return []byte(inboxHelperNote), nil
	}
	installs := make([]string, 0, len(record))
	for install := range record {
		installs = append(installs, install)
	}
	slices.Sort(installs)
	var out strings.Builder
	out.WriteString(inboxHelperNote)
	out.WriteString(InboxWithdrawnGlobal + " = {\n")
	for _, install := range installs {
		fmt.Fprintf(&out, "  [%q] = %d,\n", install, record[install])
	}
	out.WriteString("}\n")
	return []byte(out.String()), nil
}

// ErrUnsafeInbox means that a folder or a file of the inbox is a link or is not
// the kind of file that the installer made. Nothing is written then.
var ErrUnsafeInbox = errors.New("the work order inbox path is not safe")

// InboxEpochAdvanced reports a cache newer than the proposed withdrawal.
// The cache stays because recovery still needs its epoch.
type InboxEpochAdvanced struct {
	Epoch int64
}

func (e *InboxEpochAdvanced) Error() string {
	return fmt.Sprintf("the work order inbox holds a newer epoch: %d", e.Epoch)
}

// WriteInbox keeps the fixed inbox files of one client and replaces the cache
// file of one account with data. It reports whether it wrote anything.
//
// The cache is expendable: the game may write its older copy back at any time,
// and the next call restores it. The call never writes outside the inbox
// folder of the client and the inbox file of the one account folder, and it
// writes nothing through a link.
func WriteInbox(client, account string, data []byte, withdrawal Withdrawal) (bool, error) {
	if account == "" || account == "." || account == ".." || filepath.Base(account) != account ||
		strings.ContainsAny(account, `/\`) {
		return false, fmt.Errorf("%w: account folder %q", ErrUnsafeInbox, account)
	}
	folder := filepath.Join(client, "Interface", "AddOns", InboxName)
	// The helper holds the withdrawals of every installer that shares this
	// client. Its text is built from the file that is on disk, so it is built
	// again under the lock: a merge from an earlier read would lose the entry
	// that another installer wrote in between.
	build := func() ([]inboxFile, error) {
		helper := filepath.Join(folder, InboxName+".lua")
		helperData, err := inboxHelper(helper, withdrawal)
		if err != nil {
			return nil, err
		}
		return []inboxFile{
			{filepath.Join(folder, InboxName+".toc"), []byte(inboxTOC), 0o644},
			{helper, helperData, 0o644},
			{filepath.Join(client, "WTF", "Account", account, "SavedVariables", InboxName+".lua"), data, 0o600},
		}, nil
	}
	if files, err := build(); err == nil && current(client, files) {
		return false, nil
	}
	release, err := lockClient(filepath.Join(client, "Interface"))
	if err != nil {
		return false, err
	}
	defer release()
	if err := safeFolder(client, folder, true); err != nil {
		return false, err
	}
	files, err := build()
	if err != nil {
		return false, err
	}
	changed := false
	for _, file := range files {
		if err := safeFolder(client, filepath.Dir(file.path), true); err != nil {
			return changed, err
		}
		if err := checkFile(file.path); err != nil {
			return changed, err
		}
		if file.matches() {
			continue
		}
		if err := config.WriteFileAtomic(file.path, file.data, file.mode); err != nil {
			return changed, err
		}
		changed = true
	}
	return changed, nil
}

// emptyInbox is the cache of an account that has nothing to show. The addon
// reads it as no payload and no pairing, and keeps what it holds.
const emptyInbox = InboxGlobal + " = {}\n"

// withdrawnInbox is the cache of an account whose orders the installer ended for
// good: a revoked key, a forgotten key, a new member key or a new binding. It
// names the highest epoch of a binding that ended. The addon drops the private
// orders of every binding up to that epoch, and refuses a pairing up to it. It
// holds no order data. A binding that starts later has a higher epoch.
func withdrawnInbox(epoch int64) string {
	if epoch < 1 {
		return emptyInbox
	}
	return fmt.Sprintf("%s = {\n  [\"withdrawn_epoch\"] = %d,\n}\n", InboxGlobal, epoch)
}

// ClearInbox empties the inbox cache of every account folder of one client
// except keep. A cache that the withdrawal covers (see Withdrawal) becomes the
// withdrawal marker of its epoch when that is above zero, so the addon drops its
// private orders and not only the cache, and an empty cache otherwise. It
// writes a cache only where one exists already, and never through a link. The
// helper file of the inbox add-on gets the withdrawals of the installs, when
// the add-on folder exists. A client with no cache, or with files that are the
// same already, is not touched. A cache is expendable, so an empty one loses
// nothing. Every account is tried: a folder that cannot be read or written is
// reported with the others, and a client that has no account folder yet is not
// an error.
//
// What to write is decided once without the client lock, to leave a client that
// needs nothing alone, and again under the lock before the write. A cache or a
// helper that another installer changed in between is read as it is then, so
// the merge of the helper and the choice of the caches never use an old read.
func ClearInbox(client, keep string, withdrawal Withdrawal) error {
	stale, failed := staleInbox(client, keep, withdrawal)
	if len(stale) == 0 {
		return failed
	}
	release, err := lockClient(filepath.Join(client, "Interface"))
	if err != nil {
		return errors.Join(failed, err)
	}
	defer release()
	stale, failed = staleInbox(client, keep, withdrawal)
	for _, file := range stale {
		if err := safeFolder(client, filepath.Dir(file.path), false); err != nil {
			failed = errors.Join(failed, err)
			continue
		}
		if err := checkFile(file.path); err != nil {
			failed = errors.Join(failed, err)
			continue
		}
		failed = errors.Join(failed, config.WriteFileAtomic(file.path, file.data, file.mode))
	}
	return failed
}

// staleInbox lists the files of one client that a withdrawal must write now,
// and the errors of the files that could not be checked.
func staleInbox(client, keep string, withdrawal Withdrawal) ([]inboxFile, error) {
	var failed error
	var stale []inboxFile
	root := filepath.Join(client, "WTF", "Account")
	entries, err := os.ReadDir(root)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		failed = fmt.Errorf("read the account folders of %q: %w", client, err)
	}
	for _, entry := range entries {
		if entry.Name() == keep || !entry.IsDir() {
			continue
		}
		path := filepath.Join(root, entry.Name(), "SavedVariables", InboxName+".lua")
		if err := safeFolder(client, filepath.Dir(path), false); err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				failed = errors.Join(failed, err)
			}
			continue
		}
		if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
			continue
		} else if err != nil {
			failed = errors.Join(failed, err)
			continue
		}
		if err := checkFile(path); err != nil {
			failed = errors.Join(failed, err)
			continue
		}
		epoch, covered, err := withdrawal.covers(path)
		if err != nil {
			failed = errors.Join(failed, err)
			continue
		}
		if !covered {
			continue
		}
		if file := (inboxFile{path, []byte(withdrawnInbox(epoch)), 0o600}); !file.matches() {
			stale = append(stale, file)
		}
	}
	folder := filepath.Join(client, "Interface", "AddOns", InboxName)
	if info, err := os.Lstat(folder); err == nil && info.IsDir() {
		helper := filepath.Join(folder, InboxName+".lua")
		data, err := inboxHelper(helper, withdrawal)
		file := inboxFile{helper, data, 0o644}
		if err != nil {
			failed = errors.Join(failed, err)
		} else if !file.matches() {
			stale = append(stale, file)
		}
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		failed = errors.Join(failed, err)
	}
	return stale, failed
}

type inboxFile struct {
	path string
	data []byte
	mode os.FileMode
}

func (file inboxFile) matches() bool {
	return config.FileMatchesMode(file.path, file.data, file.mode)
}

// current reports whether every file is already what it should be. Any doubt
// returns false, and the locked path then decides.
func current(client string, files []inboxFile) bool {
	for _, file := range files {
		if safeFolder(client, filepath.Dir(file.path), false) != nil || checkFile(file.path) != nil {
			return false
		}
		if !file.matches() {
			return false
		}
	}
	return true
}

// safeFolder makes sure that every folder from the client down to dir is a real
// folder. With create it also makes the inbox folder of the add-on when it is
// missing, and nothing else. The
// folders of the account must exist already: the game made them.
func safeFolder(client, dir string, create bool) error {
	rel, err := filepath.Rel(client, dir)
	if err != nil || rel == "." || strings.HasPrefix(rel, "..") {
		return fmt.Errorf("%w: %q", ErrUnsafeInbox, dir)
	}
	path := client
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		path = filepath.Join(path, part)
		info, err := os.Lstat(path)
		switch {
		case create && errors.Is(err, os.ErrNotExist) && (filepath.Base(path) == InboxName || strings.HasPrefix(filepath.Base(path), slotPrefix) || strings.HasPrefix(filepath.Base(path), syncPrefix) || strings.HasPrefix(filepath.Base(path), recapPrefix)):
			if err := os.Mkdir(path, 0o755); err != nil {
				return err
			}
		case err != nil:
			return err
		case !info.IsDir() || info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0:
			return fmt.Errorf("%w: %q", ErrUnsafeInbox, path)
		}
	}
	return nil
}

// checkFile accepts a missing file or a regular one. A link, a folder or a
// device in its place is refused.
func checkFile(path string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%w: %q", ErrUnsafeInbox, path)
	}
	return nil
}
