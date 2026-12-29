package update

import (
	"bytes"
	"cmp"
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

func readUpTo(f *os.File, maxBytes int64) ([]byte, bool, error) {
	info, err := f.Stat()
	if err != nil {
		return nil, false, err
	}
	size := info.Size()
	if size > maxBytes {
		return nil, true, nil
	}
	if size <= 0 {
		data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
		return data, int64(len(data)) > maxBytes, err
	}
	buf := make([]byte, size+1)
	n, err := io.ReadFull(f, buf)
	if err == nil {
		rem := maxBytes - int64(n) + 1
		if rem <= 0 {
			return nil, true, nil
		}
		tail, rerr := io.ReadAll(io.LimitReader(f, rem))
		if rerr != nil {
			return nil, false, rerr
		}
		buf = append(buf, tail...)
		return buf, int64(len(buf)) > maxBytes, nil
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return buf[:n], false, nil
	}
	return nil, false, err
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
	data, tooLarge, err := readUpTo(f, maxCourier)
	if tooLarge {
		return nil, errors.New("the courier file is too large")
	}
	return data, err
}

type courierSlot struct {
	number int
	path   string
	seq    int64
}

// Use empty slots first. Replace the oldest export when the ring is full.
func courierRing(client string, files []inboxFile, visit func([]byte)) ([]courierSlot, int64, error) {
	var slots []courierSlot
	var floor int64
	for index, file := range files {
		if err := safeFolder(client, filepath.Dir(file.path), false); err != nil {
			return nil, 0, err
		}
		data, err := readGenerated(file.path)
		if err != nil {
			return nil, 0, err
		}
		seq := calendar.FileSeq(data)
		if seq > 0 && visit != nil {
			visit(data)
		}
		slots = append(slots, courierSlot{index + 1, file.path, seq})
		floor = max(floor, seq)
	}
	slices.SortStableFunc(slots, func(a, b courierSlot) int { return cmp.Compare(a.seq, b.seq) })
	return slots, floor, nil
}

// The caller holds the client lock for recovery and publication.
func recoverCourierAddon(client, folder string) error {
	base := filepath.Join(client, "Interface")
	if err := safeFolder(client, folder, false); err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if err := recoverSwap(base, folder, filepath.Join(base, InstallerSwap.Backup)); err != nil {
			return err
		}
		if err := safeFolder(client, folder, false); err != nil {
			return ErrNoAddon
		}
	}
	return nil
}

type SyncPublication struct {
	Files    map[string][]byte
	Envelope []byte
}

// PublishSync reserves the sequence under the client lock. The envelope is the
// last rename so a client cannot see it before its persistent files are ready.
func PublishSync(client string, reserve func(floor int64, nextSlot int) (SyncPublication, error)) error {
	release, err := lockClient(filepath.Join(client, "Interface"))
	if err != nil {
		return err
	}
	defer release()
	slots, floor, err := courierRing(client, syncFiles(client, nil, false), nil)
	if err != nil {
		return err
	}
	if len(slots) != SyncSlotCount {
		return errors.New("missing sync slots")
	}
	folder := filepath.Join(client, "Interface", "AddOns", addonFolder)
	if err := recoverCourierAddon(client, folder); err != nil {
		return err
	}
	// The new sequence exceeds the floor, so the second oldest slot is next.
	publication, err := reserve(floor, slots[1].number)
	if err != nil {
		return err
	}
	envelope := publication.Envelope
	if len(envelope) > maxCourier || calendar.FileSeq(envelope) <= floor {
		return errors.New("invalid sync envelope")
	}
	var writes []inboxFile
	for name, data := range publication.Files {
		if !slices.Contains(dataFiles, name) || len(data) > maxCourier {
			return errors.New("invalid sync file")
		}
		writes = append(writes, inboxFile{filepath.Join(folder, name), data, 0o644})
	}
	if data, ok := publication.Files["CalendarData.lua"]; ok {
		for _, slot := range slotFiles(client, data, true) {
			if err := safeFolder(client, filepath.Dir(slot.path), true); err != nil {
				return err
			}
			writes = append(writes, slot)
		}
	}
	writes = append(writes, inboxFile{slots[0].path, envelope, 0o644})
	return replaceBatch(client, writes)
}

func replaceBatch(client string, writes []inboxFile) error {
	var err error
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
	return clearGenerated(client, placeholder, syncFiles, []string{"LockoutData.lua", "CoachData.lua", "LedgerData.lua", "BountyData.lua", "GuildBankData.lua", "StrategyData.lua", "CalendarData.lua"})
}

func clearGenerated(client string, placeholder []byte, list func(string, []byte, bool) []inboxFile, names []string) (int64, error) {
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
	for _, file := range list(client, placeholder, false) {
		clear(file, true)
	}
	for _, folder := range []string{filepath.Join("AddOns", addonFolder), InstallerSwap.Backup, InstallerSwap.Staged, UploaderSwap.Backup, UploaderSwap.Staged} {
		for _, name := range names {
			clear(inboxFile{filepath.Join(base, folder, name), placeholder, 0o644}, false)
		}
	}
	return floor, errors.Join(failed...)
}
