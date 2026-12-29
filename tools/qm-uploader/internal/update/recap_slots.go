package update

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/combatlog"
	"tigerteam.gg/qm-uploader/internal/lua"
)

const (
	RecapSlotCount   = 20
	RecapDataFile    = "RecapData.lua"
	recapPrefix      = "TigerTeamRecapSlot"
	recapPlaceholder = "-- No local pull.\n"
)

func RecapSlotName(n int) string { return fmt.Sprintf("%s%d", recapPrefix, n) }

func recapFiles(client string, data []byte, create bool) []inboxFile {
	return courierFiles(client, data, create, RecapSlotCount, RecapSlotName, func(n int) string {
		return strings.NewReplacer("Calendar Sync", "Recap", "for the calendar", "for local pulls").Replace(slotTOC(n))
	})
}

func EnsureRecapSlots(client string) error {
	return writeCouriers(client, []byte(recapPlaceholder), true, false, recapFiles)
}

func ClearRecaps(client string) error {
	_, err := clearGenerated(client, []byte(recapPlaceholder), recapFiles, []string{RecapDataFile})
	return err
}

// The tail reads old pulls again after a restart. Match the same three fields as Pull.Same.
func PublishRecaps(client string, summary combatlog.Summary) error {
	if err := EnsureRecapSlots(client); err != nil {
		return err
	}
	base := filepath.Join(client, "Interface")
	release, err := lockClient(base)
	if err != nil {
		return err
	}
	defer release()
	folder := filepath.Join(base, "AddOns", addonFolder)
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
	var existing []combatlog.Pull
	slots, floor, err := courierRing(client, recapFiles(client, nil, false), func(data []byte) {
		root, err := lua.Root(data, combatlog.SlotAssignment)
		if err != nil {
			return
		}
		fields := root["pull"].Fields()
		boss, _ := fields["boss"].String()
		start, _ := fields["started_at"].Integer()
		duration, _ := fields["duration_ms"].Integer()
		existing = append(existing, combatlog.Pull{Boss: boss, StartedAt: start, DurationMS: duration})
	})
	if err != nil {
		return err
	}
	if len(slots) != RecapSlotCount {
		return errors.New("missing recap slots")
	}
	target := filepath.Join(folder, RecapDataFile)
	old, err := readGenerated(target)
	if err != nil {
		return err
	}
	floor = max(floor, calendar.FileSeq(old))
	writes := []inboxFile{{path: target, mode: 0644}}
	next := 0
	summary.Seq, summary.NextSlot = floor, slots[next].number
	pulls := summary.Pulls[:min(len(summary.Pulls), RecapSlotCount)]
	now := time.Unix(summary.GeneratedAt, 0)
	for _, pull := range slices.Backward(pulls) {
		if slices.ContainsFunc(existing, pull.Same) {
			continue
		}
		floor, err = calendar.NextSeq(floor, now)
		if err != nil {
			return err
		}
		slot := slots[next]
		next = (next + 1) % len(slots)
		summary.Seq, summary.NextSlot = floor, slots[next].number
		envelope, err := combatlog.RenderSlot(pull, floor, summary.NextSlot, now)
		if err != nil {
			return err
		}
		writes = append(writes, inboxFile{slot.path, envelope, 0644})
	}
	writes[0].data, err = combatlog.RenderRecapData(summary)
	if err != nil {
		return err
	}
	return replaceBatch(client, writes)
}
