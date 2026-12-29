package update

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"tigerteam.gg/qm-uploader/internal/config"
)

var ErrNoAddon = errors.New("the addon folder is missing")

var dataFiles = []string{"Data.lua", "CraftsData.lua", "StrategyData.lua", "CalendarData.lua", "RecapData.lua", "LedgerData.lua", "MarketData.lua", "LockoutData.lua", "CoachData.lua", "NewsData.lua", "BountyData.lua", "GuildBankData.lua"}

// WriteAddonData recovers interrupted swaps and replaces a generated file under the client lock.
func WriteAddonData(addonDir, name string, data []byte) (bool, error) {
	return WriteAddonDataUnless(addonDir, name, data, nil)
}

// WriteAddonDataUnless is WriteAddonData with one more check: skip gets the file that is on disk, read under the client
// lock, and a true answer keeps that file. Two programs on one WoW folder use this to keep a newer file.
func WriteAddonDataUnless(addonDir, name string, data []byte, skip func(old []byte) bool) (bool, error) {
	if !slices.Contains(dataFiles, name) {
		return false, errors.New("unknown addon data file")
	}
	addonsDir := filepath.Dir(addonDir)
	inInterface := strings.EqualFold(filepath.Base(addonsDir), "AddOns")
	interfaceDir := filepath.Dir(addonsDir)
	lockDir := addonDir
	if inInterface {
		lockDir = interfaceDir
	}
	release, err := lockClient(lockDir)
	if err != nil {
		return false, err
	}
	defer release()

	if inInterface {
		if err := safeFolder(filepath.Dir(interfaceDir), addonsDir, false); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return false, ErrNoAddon
			}
			return false, err
		}
		if err := safeFolder(filepath.Dir(interfaceDir), addonDir, false); err != nil && !errors.Is(err, os.ErrNotExist) {
			return false, err
		}
		names := UploaderSwap
		if name != "Data.lua" {
			names = InstallerSwap
		}
		if err := recoverSwap(interfaceDir, addonDir, filepath.Join(interfaceDir, names.Backup)); err != nil {
			return false, err
		}
	}
	if info, err := os.Stat(addonDir); err != nil || !info.IsDir() {
		return false, ErrNoAddon
	}

	target := filepath.Join(addonDir, name)
	if err := checkFile(target); err != nil {
		return false, err
	}
	if config.FileMatches(target, data) {
		return false, nil
	}
	if skip != nil {
		if old, err := os.ReadFile(target); err == nil && (bytes.Equal(old, data) || skip(old)) {
			return false, nil
		}
	}
	if err := config.WriteFileAtomic(target, data, 0o644); err != nil {
		return false, err
	}
	return true, nil
}
