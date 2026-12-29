package update

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/config"
)

const SyncSlotCount = 12
const syncPrefix = "TigerTeamSyncSlot"
const maxCourier = 32 << 20

func SyncSlotName(n int) string { return fmt.Sprintf("%s%d", syncPrefix, n) }

func syncFiles(client string, data []byte, create bool) []inboxFile {
	return courierFiles(client, data, create, SyncSlotCount, SyncSlotName, func(n int) string {
		return strings.NewReplacer("Calendar Sync", "Sync", " for the calendar", "").Replace(slotTOC(n))
	})
}

func EnsureSyncSlots(client string, placeholder []byte) error {
	return writeCouriers(client, placeholder, true, false, syncFiles)
}

func readGenerated(path string) ([]byte, error) {
	if err := checkFile(path); err != nil {
		return nil, err
	}
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxCourier+1))
	if len(data) > maxCourier {
		return nil, errors.New("the courier file is too large")
	}
	return data, err
}

// Empty slots come first. Once the ring is full, replace its oldest export.
func syncSlot(client string) (string, int64, error) {
	var next string
	var floor, oldest int64
	for _, file := range syncFiles(client, nil, false) {
		if err := safeFolder(client, filepath.Dir(file.path), false); err != nil {
			return "", 0, err
		}
		data, err := readGenerated(file.path)
		if err != nil {
			return "", 0, err
		}
		seq := calendar.FileSeq(data)
		if next == "" || seq < oldest {
			next, oldest = file.path, seq
		}
		floor = max(floor, seq)
	}
	return next, floor, nil
}

// PublishSync reserves the sequence under the client lock. The envelope is the
// last rename so a client cannot see it before its persistent files are ready.
func PublishSync(client string, files map[string][]byte, reserve func(int64) ([]byte, error)) error {
	release, err := lockClient(filepath.Join(client, "Interface"))
	if err != nil {
		return err
	}
	defer release()
	next, floor, err := syncSlot(client)
	if err != nil {
		return err
	}
	if next == "" {
		return errors.New("no sync slot is installed")
	}
	folder := filepath.Join(client, "Interface", "AddOns", addonFolder)
	if err := safeFolder(client, folder, false); err != nil {
		return err
	}
	var writes []inboxFile
	for name, data := range files {
		if !slices.Contains(dataFiles, name) || len(data) > maxCourier {
			return errors.New("invalid sync file")
		}
		writes = append(writes, inboxFile{filepath.Join(folder, name), data, 0o644})
	}
	envelope, err := reserve(floor)
	if err != nil {
		return err
	}
	if len(envelope) > maxCourier || calendar.FileSeq(envelope) <= floor {
		return errors.New("invalid sync envelope")
	}
	if data, ok := files["CalendarData.lua"]; ok {
		for _, slot := range slotFiles(client, data, true) {
			if err := safeFolder(client, filepath.Dir(slot.path), true); err != nil {
				return err
			}
			writes = append(writes, slot)
		}
	}
	writes = append(writes, inboxFile{next, envelope, 0o644})
	old := make([][]byte, len(writes))
	for idx, file := range writes {
		old[idx], err = readGenerated(file.path)
		if err != nil {
			return err
		}
	}
	var done []int
	for idx, file := range writes {
		if bytes.Equal(file.data, old[idx]) {
			continue
		}
		if err := replaceGenerated(client, file); err != nil {
			for _, j := range done {
				prior := writes[j]
				prior.data = old[j]
				err = errors.Join(err, replaceGenerated(client, prior))
			}
			return err
		}
		done = append(done, idx)
	}
	return nil
}

func replaceGenerated(client string, file inboxFile) error {
	if err := safeFolder(client, filepath.Dir(file.path), false); err != nil {
		return err
	}
	if err := checkFile(file.path); err != nil {
		return err
	}
	if file.data == nil {
		return os.Remove(file.path)
	}
	return config.WriteFileAtomic(file.path, file.data, file.mode)
}

// ClearFeeds also clears interrupted addon swaps. A later recovery must not
// restore the previous member's files. Continue after an unsafe path.
func ClearFeeds(client string, placeholder []byte) (int64, error) {
	base := filepath.Join(client, "Interface")
	if _, err := os.Lstat(client); errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	release, err := lockClient(base)
	if err != nil {
		return 0, err
	}
	defer release()
	var floor int64
	var failed []error
	clear := func(file inboxFile, slot bool) {
		if err := safeFolder(client, filepath.Dir(file.path), false); err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				failed = append(failed, err)
			}
			return
		}
		if missingFile(file.path) {
			return
		}
		if slot {
			if data, err := readGenerated(file.path); err == nil {
				floor = max(floor, calendar.FileSeq(data))
			}
		}
		if !file.matches() {
			failed = append(failed, replaceGenerated(client, file))
		}
	}
	for _, file := range syncFiles(client, placeholder, false) {
		clear(file, true)
	}
	for _, folder := range []string{filepath.Join("AddOns", addonFolder), InstallerSwap.Backup, InstallerSwap.Staged, UploaderSwap.Backup, UploaderSwap.Staged} {
		for _, name := range []string{"LockoutData.lua", "CoachData.lua", "LedgerData.lua", "BountyData.lua", "GuildBankData.lua", "StrategyData.lua", "CalendarData.lua"} {
			clear(inboxFile{filepath.Join(base, folder, name), placeholder, 0o644}, false)
		}
	}
	return floor, errors.Join(failed...)
}
