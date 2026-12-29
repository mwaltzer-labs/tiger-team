// Package update installs and updates the addon, and replaces the uploader binary.
package update

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"tigerteam.gg/qm-uploader/internal/ascii"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/filelock"
)

const (
	addonFolder    = "TigerQuartermaster"
	maxZipFiles    = 500
	maxZipUnpacked = 32 << 20
)

// InstalledVersion reads `## Version` of the installed addon's TOC.
func InstalledVersion(addonDir string) (string, bool) {
	data, err := os.ReadFile(filepath.Join(addonDir, addonFolder+".toc"))

	if err != nil {
		return "", false
	}

	trimmed := bytes.TrimPrefix(data, []byte("\xef\xbb\xbf"))
	for pos := 0; pos <= len(trimmed); {
		end := bytes.IndexByte(trimmed[pos:], '\n')
		var line []byte
		if end < 0 {
			line = trimmed[pos:]
		} else {
			line = trimmed[pos : pos+end]
		}
		if val, ok := ascii.TOCDirective(line, "Version", true); ok {
			return string(val), true
		}
		if end < 0 {
			break
		}
		pos += end + 1
	}

	return "", true
}

// NeedsAddon is true when the addon is missing or broken (no readable version), or when the latest version is newer.
// A late manifest with an older version never replaces a newer addon.
func NeedsAddon(addonDir, latest string) bool {
	if latest == "" {
		return false
	}

	installed, found := InstalledVersion(addonDir)

	if !found {
		return true
	}

	if _, ok := parseVersion(installed); !ok {
		return true
	}

	return Newer(latest, installed)
}

// SwapNames are the two folders next to AddOns that one program uses for an
// install: the new addon while it is unpacked, and the old addon while the new
// one moves in. The uploader and the installer have their own names, so one
// never removes a folder that the other works with.
type SwapNames struct {
	Staged string
	Backup string
}

var (
	// UploaderSwap is for the officer uploader.
	UploaderSwap = SwapNames{Staged: addonFolder + ".new", Backup: addonFolder + ".old"}
	// InstallerSwap is for the raider installer.
	InstallerSwap = SwapNames{Staged: addonFolder + ".install-new", Backup: addonFolder + ".install-old"}
)

// InstallAddon installs the ZIP with the uploader's swap folders. See InstallAddonWith.
func InstallAddon(interfaceDir string, zipData []byte) error {
	return InstallAddonWith(interfaceDir, zipData, UploaderSwap)
}

// InstallAddonWith replaces an addon while it holds the client lock.
func InstallAddonWith(interfaceDir string, zipData []byte, names SwapNames) error {
	_, err := InstallVersion(interfaceDir, zipData, names, "")
	return err
}

// InstallVersion checks the version again under the lock before it replaces the addon.
func InstallVersion(interfaceDir string, zipData []byte, names SwapNames, version string) (bool, error) {
	release, err := lockClient(interfaceDir)
	if err != nil {
		return false, err
	}
	defer release()
	return swapAddon(interfaceDir, zipData, names, version)
}

// lockClient uses the canonical WoW client folder. The lock stays outside the addon folders.
func lockClient(interfaceDir string) (func(), error) {
	client, err := filepath.EvalSymlinks(filepath.Dir(interfaceDir))
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return filelock.Acquire(ctx, filepath.Join(client, ".tiger-quartermaster.lock"))
}

// RecoverAddon restores an interrupted swap before the caller checks the installed version.
func RecoverAddon(interfaceDir string, names SwapNames) error {
	release, err := lockClient(interfaceDir)
	if err != nil {
		return err
	}
	defer release()
	return recoverSwap(interfaceDir, filepath.Join(interfaceDir, "AddOns", addonFolder), filepath.Join(interfaceDir, names.Backup))
}

func swapAddon(interfaceDir string, zipData []byte, names SwapNames, version string) (bool, error) {
	addons := filepath.Join(interfaceDir, "AddOns")

	if err := os.MkdirAll(addons, 0o755); err != nil {
		return false, fmt.Errorf("could not create the folder %s: %w", addons, err)
	}

	live := filepath.Join(addons, addonFolder)
	staged := filepath.Join(interfaceDir, names.Staged)
	backup := filepath.Join(interfaceDir, names.Backup)

	if err := recoverSwap(interfaceDir, live, backup); err != nil {
		return false, err
	}

	if version != "" && !NeedsAddon(live, version) {
		return false, nil
	}

	// A prior run can leave a staging folder if it stopped before the swap.
	_ = os.RemoveAll(staged)

	if err := unpack(zipData, staged); err != nil {
		_ = os.RemoveAll(staged)

		return false, fmt.Errorf("could not unpack the addon into %s: %w", staged, err)
	}

	if installed, _ := InstalledVersion(staged); version != "" && installed != version {
		_ = os.RemoveAll(staged)

		return false, fmt.Errorf("the addon ZIP holds version %q, but the release is %q", installed, version)
	}

	for _, file := range dataFiles {
		if err := copyData(live, staged, file); err != nil {
			_ = os.RemoveAll(staged)
			return false, err
		}
	}

	hadOld := false

	if _, err := os.Stat(live); err == nil {
		if err := os.Rename(live, backup); err != nil {
			_ = os.RemoveAll(staged)

			return false, fmt.Errorf("the old addon in %s cannot move (is the game open?): %w", live, err)
		}

		hadOld = true
	}

	if err := os.Rename(staged, live); err != nil {
		if hadOld {
			_ = os.Rename(backup, live)
		}

		_ = os.RemoveAll(staged)

		return false, fmt.Errorf("the new addon cannot move into %s: %w", live, err)
	}

	_ = os.RemoveAll(backup)

	return true, nil
}

// complete is true when a folder holds an addon with its TOC: a folder that a rename put in place whole.
func complete(dir string) bool {
	_, err := os.Stat(filepath.Join(dir, addonFolder+".toc"))

	return err == nil
}

// recoverSwap finishes what an interrupted swap left. A missing addon folder
// gets the backup back: this program's first, then the other program's.
func recoverSwap(interfaceDir, live, ownBackup string) error {
	if _, err := os.Stat(live); err == nil {
		if complete(live) {
			_ = os.RemoveAll(ownBackup)
		}
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	for _, name := range []string{filepath.Base(ownBackup), UploaderSwap.Backup, InstallerSwap.Backup} {
		backup := filepath.Join(interfaceDir, name)

		if !complete(backup) {
			continue
		}

		if err := os.Rename(backup, live); err != nil {
			return fmt.Errorf("the addon of an interrupted update cannot move back (is the game open?): %w", err)
		}

		return nil
	}

	return nil
}

func copyData(live, staged, file string) error {
	data, err := os.ReadFile(filepath.Join(live, file))

	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		return err
	}

	target := filepath.Join(staged, file)

	if err := os.WriteFile(target, data, 0o644); err != nil {
		return err
	}

	if !config.FileMatches(target, data) {
		return fmt.Errorf("the copy of %s in the new addon folder is not complete", file)
	}

	return nil
}

func hasDriveLetter(name string) bool {
	return len(name) >= 2 && ((name[0] >= 'A' && name[0] <= 'Z') || (name[0] >= 'a' && name[0] <= 'z')) && name[1] == ':'
}

// entryPath checks a ZIP entry name and returns its path under the addon folder.
func entryPath(name string) (rel string, isDir bool, err error) {
	if name == "" || strings.ContainsAny(name, "\\\x00") || strings.HasPrefix(name, "/") || hasDriveLetter(name) {
		return "", false, fmt.Errorf("the ZIP has an entry that is not allowed: %q", name)
	}

	isDir = strings.HasSuffix(name, "/")

	for _, part := range strings.Split(strings.TrimSuffix(name, "/"), "/") {
		if part == "" || part == "." || part == ".." || strings.Contains(part, ":") {
			return "", false, fmt.Errorf("the ZIP has an entry that is not allowed: %q", name)
		}
	}

	clean := path.Clean(strings.TrimSuffix(name, "/"))

	if clean == addonFolder {
		return "", isDir, nil
	}

	if !strings.HasPrefix(clean, addonFolder+"/") {
		return "", false, fmt.Errorf("the ZIP has an entry outside %s/: %q", addonFolder, name)
	}

	return strings.TrimPrefix(clean, addonFolder+"/"), isDir, nil
}

func unpack(data []byte, dest string) error {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))

	if err != nil {
		return fmt.Errorf("the addon ZIP cannot be read: %w", err)
	}

	if len(zr.File) == 0 || len(zr.File) > maxZipFiles {
		return errors.New("the addon ZIP has no files or too many")
	}

	// Check every entry before any file is written and cache parsed paths.
	type parsedEntry struct {
		rel   string
		isDir bool
	}
	parsed := make([]parsedEntry, len(zr.File))
	var total uint64

	for idx, f := range zr.File {
		rel, isDir, err := entryPath(f.Name)
		if err != nil {
			return err
		}
		parsed[idx] = parsedEntry{rel: rel, isDir: isDir}

		if f.Mode()&os.ModeSymlink != 0 || (!f.FileInfo().IsDir() && !f.Mode().IsRegular()) {
			return fmt.Errorf("the ZIP has an entry that is not a plain file: %q", f.Name)
		}

		if f.UncompressedSize64 > maxZipUnpacked-total {
			return errors.New("the addon ZIP is too large when unpacked")
		}
		total += f.UncompressedSize64
	}

	if err := os.Mkdir(dest, 0o755); err != nil {
		return err
	}

	root, err := os.OpenRoot(dest)
	if err != nil {
		return err
	}
	defer root.Close()

	bp := config.GetIOBuf()
	copyBuf := *bp
	defer config.PutIOBuf(bp)

	for idx, f := range zr.File {
		rel, isDir := parsed[idx].rel, parsed[idx].isDir
		target := filepath.Clean(filepath.FromSlash(rel))

		if isDir || f.FileInfo().IsDir() {
			if err := root.MkdirAll(target, 0o755); err != nil {
				return err
			}

			continue
		}

		if rel == "" {
			return fmt.Errorf("the ZIP has a file named like the addon folder: %q", f.Name)
		}

		if err := root.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}

		if err := writeEntryBuffered(root, f, target, copyBuf); err != nil {
			return err
		}
	}

	if _, err := root.Stat(addonFolder + ".toc"); err != nil {
		return fmt.Errorf("the addon ZIP has no %s.toc", addonFolder)
	}

	return nil
}

func writeEntry(root *os.Root, f *zip.File, target string) error {
	bp := config.GetIOBuf()
	defer config.PutIOBuf(bp)
	return writeEntryBuffered(root, f, target, *bp)
}

func writeEntryBuffered(root *os.Root, f *zip.File, target string, copyBuf []byte) error {
	rc, err := f.Open()

	if err != nil {
		return err
	}

	defer rc.Close()

	out, err := root.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)

	if err != nil {
		return err
	}

	lr := io.LimitedReader{R: rc, N: int64(f.UncompressedSize64) + 1}
	n, err := io.CopyBuffer(out, &lr, copyBuf)

	if cerr := out.Close(); err == nil {
		err = cerr
	}

	if err == nil && uint64(n) != f.UncompressedSize64 {
		err = fmt.Errorf("the ZIP entry %q has the wrong size", f.Name)
	}

	return err
}
