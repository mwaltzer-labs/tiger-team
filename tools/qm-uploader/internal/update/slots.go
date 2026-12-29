package update

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"tigerteam.gg/qm-uploader/internal/config"
)

// SlotCount is the number of courier add-ons. The game loads a slot at most once in a session, so each read needs a new one.
const SlotCount = 6

const slotPrefix = "TigerTeamCalSlot"

// SlotName is the folder name of courier slot n (1 to SlotCount).
func SlotName(n int) string { return fmt.Sprintf("%s%d", slotPrefix, n) }

// slotTOC is fixed and holds no member data. TigerQuartermaster loads first, because the slot only sets a global.
func slotTOC(n int) string {
	return fmt.Sprintf("## Interface: 16001\n## AllowLoadGameType: camelot\n## Title: Tiger Team Calendar Sync %d\n"+
		"## Notes: Courier of the Tiger Team installer for the calendar. Safe to delete.\n"+
		"## Dependencies: TigerQuartermaster\n## LoadOnDemand: 1\n\nData.lua\n", n)
}

// WriteSlots puts data, the exact bytes of CalendarData.lua, into every courier slot of one client and makes the folders that
// are missing. It takes the lock of the client and writes nothing through a link, as the inbox does.
func WriteSlots(client string, data []byte) error { return writeSlots(client, data, true, true) }

// EnsureSlots makes missing courier slot folders, manifests and Data.lua files seeded with data without overwriting existing
// slot files. Existing slots keep their content and seq floor until WriteSlots or ClearSlots replaces them.
func EnsureSlots(client string, data []byte) error { return writeSlots(client, data, true, false) }

// ClearSlots puts the placeholder into the slots that exist. A link or a file at a slot path is ErrUnsafeInbox.
func ClearSlots(client string, placeholder []byte) error {
	return writeSlots(client, placeholder, false, true)
}

// ReadSlotData calls fn with the bytes of each safe, regular courier slot Data.lua up to maxBytes without following links.
// Missing, unsafe, oversized or unreadable slots are skipped; WriteSlots reports slot errors when publishing.
func ReadSlotData(client string, maxBytes int64, fn func([]byte)) {
	for n := 1; n <= SlotCount; n++ {
		folder := filepath.Join(client, "Interface", "AddOns", SlotName(n))
		path := filepath.Join(folder, "Data.lua")
		if safeFolder(client, folder, false) != nil || checkFile(path) != nil {
			continue
		}
		f, err := os.Open(path)
		if err != nil {
			continue
		}
		data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
		_ = f.Close()
		if err == nil && int64(len(data)) <= maxBytes {
			fn(data)
		}
	}
}

// slotFiles lists the files of the slots to write. A clear (create false) takes only the slots that exist, and only their data file.
func slotFiles(client string, data []byte, create bool) []inboxFile {
	return courierFiles(client, data, create, SlotCount, SlotName, slotTOC)
}

func courierFiles(client string, data []byte, create bool, count int, name func(int) string, toc func(int) string) []inboxFile {
	var files []inboxFile
	for n := 1; n <= count; n++ {
		folder := filepath.Join(client, "Interface", "AddOns", name(n))
		if create {
			files = append(files, inboxFile{filepath.Join(folder, name(n)+".toc"), []byte(toc(n)), 0o644})
		} else if _, err := os.Lstat(folder); errors.Is(err, os.ErrNotExist) {
			continue
		}
		files = append(files, inboxFile{filepath.Join(folder, "Data.lua"), data, 0o644})
	}
	return files
}

func writeSlots(client string, data []byte, create, overwrite bool) error {
	return writeCouriers(client, data, create, overwrite, slotFiles)
}

func writeCouriers(client string, data []byte, create, overwrite bool, list func(string, []byte, bool) []inboxFile) error {
	files := list(client, data, create)
	if len(files) == 0 || (overwrite && current(client, files)) || (!overwrite && slotsPresent(client, files)) {
		return nil
	}
	release, err := lockClient(filepath.Join(client, "Interface"))
	if err != nil {
		return err
	}
	defer release()
	var failed []error
	// The list is made again under the lock, so a slot made or removed in the meantime is seen.
	for _, file := range list(client, data, create) {
		if err := safeFolder(client, filepath.Dir(file.path), create); err != nil {
			failed = append(failed, err)
		} else if err := checkFile(file.path); err != nil {
			failed = append(failed, err)
		} else if !file.matches() && (overwrite || missingFile(file.path)) {
			failed = append(failed, config.WriteFileAtomic(file.path, file.data, file.mode))
		}
	}
	return errors.Join(failed...)
}

func slotsPresent(client string, files []inboxFile) bool {
	for _, file := range files {
		if safeFolder(client, filepath.Dir(file.path), false) != nil || checkFile(file.path) != nil || missingFile(file.path) {
			return false
		}
	}
	return true
}

func missingFile(path string) bool {
	_, err := os.Lstat(path)
	return errors.Is(err, os.ErrNotExist)
}
