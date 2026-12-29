// Package autostart adds and removes the per-user start at login.
package autostart

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/winlnk"
	"tigerteam.gg/qm-uploader/internal/winpaths"
)

var xmlEscaper = strings.NewReplacer(
	"&", "&amp;",
	"<", "&lt;",
	">", "&gt;",
	`"`, "&#34;",
	"'", "&#39;",
)

const (
	runName  = "TigerQuartermasterUploader"
	plistID  = "gg.tigerteam.qm-uploader"
	deskName = "tiger-quartermaster-uploader.desktop"
)

// Target says where and for which OS to write.
type Target struct {
	GOOS   string
	Home   string
	Getenv func(string) string
	Member bool
	// Launchctl runs launchctl with the given arguments. Empty is the real program. Tests give a fake one.
	Launchctl func(args ...string) error

	knownFolder func(winpaths.Folder) string
	legacy      legacyEntry
}

// Install registers `exe run --background` to start at login.
func Install(t Target, exe string) error {
	switch t.GOOS {
	case "windows":
		return t.installWindows(exe)
	case "darwin":
		return writeFile(t.plistPath(), []byte(t.plist(exe)))
	default:
		if strings.ContainsAny(exe, "\"`$\\\n") {
			return fmt.Errorf("the program path %q has a character that an autostart entry cannot hold", exe)
		}

		return writeFile(t.desktopPath(), []byte(t.desktop(exe)))
	}
}

// Uninstall removes the registration. It is not an error when none exists.
func Uninstall(t Target) error {
	switch t.GOOS {
	case "windows":
		var removeErr error
		for _, path := range t.startupPaths() {
			removeErr = errors.Join(removeErr, removeFile(path))
		}
		return errors.Join(removeErr, t.legacyRun().remove(t.runName()))
	case "darwin":
		_ = t.launchctl("bootout", t.agent())

		return removeFile(t.plistPath())
	default:
		return removeFile(t.desktopPath())
	}
}

func (t Target) agent() string { return fmt.Sprintf("gui/%d/%s", os.Getuid(), t.plistID()) }

func (t Target) launchctl(args ...string) error {
	if t.Launchctl != nil {
		return t.Launchctl(args...)
	}

	if out, err := exec.Command("launchctl", args...).CombinedOutput(); err != nil {
		return fmt.Errorf("launchctl %s: %w: %s", args[0], err, strings.TrimSpace(string(out)))
	}

	return nil
}

// pause waits between two checks of Load. Tests replace it.
var pause = time.Sleep

// Load registers the saved LaunchAgent with launchd, which starts the program. A "not loaded" answer of bootout is
// not an error. After a bootout that worked, launchd needs a moment to forget the agent: Load waits up to 5 seconds
// for that, because bootstrap fails while the agent is still known.
func Load(t Target) error {
	if t.launchctl("bootout", t.agent()) == nil {
		for range 50 {
			if !Loaded(t) {
				break
			}

			pause(100 * time.Millisecond)
		}
	}

	return t.launchctl("bootstrap", fmt.Sprintf("gui/%d", os.Getuid()), t.plistPath())
}

// Restart makes launchd start the program again, so the new copy stays under launchd. A loaded agent is kickstarted. An agent
// that launchd does not know is loaded.
func Restart(t Target) error {
	if Loaded(t) {
		return t.launchctl("kickstart", "-k", t.agent())
	}

	return Load(t)
}

// Loaded reports whether launchd knows the agent.
func Loaded(t Target) bool { return t.launchctl("print", t.agent()) == nil }

// MacStatus is the three separate facts for a Mac: the plist is saved, launchd loaded the agent, the program answers.
func MacStatus(t Target, answers bool) string {
	yes := func(ok bool) string { return map[bool]string{true: "yes", false: "no"}[ok] }

	return fmt.Sprintf("Start at login file saved: %s\nLaunchd agent loaded: %s\nProgram answers: %s\n", yes(registeredFile(t.plistPath())), yes(Loaded(t)), yes(answers))
}

func (t Target) plistPath() string {
	return filepath.Join(t.Home, "Library", "LaunchAgents", t.plistID()+".plist")
}

func (t Target) desktopPath() string {
	base := t.Getenv("XDG_CONFIG_HOME")

	if base == "" {
		base = filepath.Join(t.Home, ".config")
	}

	name := deskName
	if t.Member {
		name = "tiger-quartermaster-installer.desktop"
	}
	return filepath.Join(base, "autostart", name)
}

func (t Target) plist(exe string) string {
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>` + t.plistID() + `</string>
  <key>ProgramArguments</key>
  <array><string>` + xmlEscaper.Replace(exe) + `</string><string>run</string><string>--background</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>AbandonProcessGroup</key><true/>
  <key>ProcessType</key><string>Background</string>
</dict>
</plist>
`
}

func (t Target) desktop(exe string) string {
	quoted := `"` + exe + `"`

	name, description := "uploader", "Sends loot records to Tiger Team and keeps the addon current"
	if t.Member {
		name, description = "installer", "Syncs shared guild craft data and keeps the addon current"
	}
	return "[Desktop Entry]\nType=Application\nName=Tiger Team " + name + "\nComment=" + description + "\nExec=" +
		quoted + " run --background\nTerminal=false\nX-GNOME-Autostart-enabled=true\n"
}

func writeFile(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}

	return os.WriteFile(path, data, 0o644)
}

func removeFile(path string) error {
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return err
	}

	return nil
}

func (t Target) runName() string {
	if t.Member {
		return "TigerQuartermasterInstaller"
	}
	return runName
}

func (t Target) plistID() string {
	if t.Member {
		return "gg.tigerteam.qm-installer"
	}
	return plistID
}

// Registered reports whether the user has an autostart entry.
func Registered(t Target) bool {
	var file string
	switch t.GOOS {
	case "windows":
		for _, path := range t.startupPaths() {
			if registeredFile(path) {
				return true
			}
		}
		return t.legacyRun().exists(t.runName())
	case "darwin":
		file = t.plistPath()
	default:
		file = t.desktopPath()
	}
	return registeredFile(file)
}

func registeredFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

func (t Target) installWindows(exe string) error {
	path := t.startupPath()
	if path == "" {
		return errors.New("the Windows Startup folder is unavailable")
	}
	alreadyRegistered := registeredFile(path)
	if err := winlnk.WriteFile(path, startupLink(path, exe)); err != nil {
		return err
	}
	if err := t.legacyRun().remove(t.runName()); err != nil {
		if !alreadyRegistered {
			return errors.Join(err, removeFile(path))
		}
		return err
	}
	return errors.Join(removeFile(t.oldStartupPath()))
}

func startupLink(path, exe string) winlnk.Spec {
	return winlnk.Spec{
		Target: exe, Description: strings.TrimSuffix(filepath.Base(path), ".lnk"),
		Arguments: "run --background", Show: winlnk.ShowMinNoActivate,
	}
}

// oldLinuxName and newLinuxName are the visible Name= text of the Linux entry before and after the rename.
const oldLinuxName = "Name=Tiger Team Quartermaster "
const newLinuxName = "Name=Tiger Team "

// Migrate gives a start at login that an older version made the name that people see now. It never
// creates an entry: it acts only when an entry is registered already, so it cannot undo Uninstall.
// It reports whether it changed a file. When the entry has the new name already, it does nothing.
//
//   - Windows: when the Startup folder has the old file, it writes the file with the new name for exe,
//     then removes the old file. A Run value in the registry has no visible name, so it stays as it is.
//   - Linux: it changes the Name= line of the existing .desktop file and keeps the other lines.
//   - macOS: the plist has no visible text, so there is nothing to change.
func Migrate(t Target, exe string) (bool, error) {
	switch t.GOOS {
	case "windows":
		old := t.oldStartupPath()
		if !registeredFile(old) {
			return false, nil
		}
		path := t.startupPath()
		if !registeredFile(path) {
			if err := winlnk.WriteFile(path, startupLink(path, exe)); err != nil {
				return false, err
			}
		}
		return true, errors.Join(removeFile(old))
	case "darwin":
		return false, nil
	default:
		path := t.desktopPath()
		if !registeredFile(path) {
			return false, nil
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return false, err
		}
		text := string(data)
		migrated := strings.ReplaceAll(text, oldLinuxName, newLinuxName)
		if migrated == text {
			return false, nil
		}
		// An atomic write keeps the old entry whole if the write stops.
		if err := config.WriteFileAtomic(path, []byte(migrated), 0o644); err != nil {
			return false, err
		}
		return true, nil
	}
}

func (t Target) startupDir() string {
	resolve := t.knownFolder
	if resolve == nil {
		resolve = func(folder winpaths.Folder) string { return winpaths.Resolve(folder, t.Home, t.Getenv) }
	}
	return resolve(winpaths.Startup)
}

func (t Target) startupPath() string {
	dir := t.startupDir()
	if dir == "" {
		return ""
	}
	name := "Tiger Team Uploader.lnk"
	if t.Member {
		name = "Tiger Team Installer.lnk"
	}
	return filepath.Join(dir, name)
}

// oldStartupPath is the Startup file that older versions wrote. Install and Uninstall remove it,
// so a PC never has two startup entries.
func (t Target) oldStartupPath() string {
	dir := t.startupDir()
	if dir == "" {
		return ""
	}
	name := "Tiger Quartermaster Uploader.lnk"
	if t.Member {
		name = "Tiger Quartermaster Installer.lnk"
	}
	return filepath.Join(dir, name)
}

// startupPaths is the current Startup file and the old one.
func (t Target) startupPaths() []string {
	current := t.startupPath()
	if current == "" {
		return nil
	}
	return []string{current, t.oldStartupPath()}
}

type legacyEntry interface {
	exists(name string) bool
	remove(name string) error
}

func (t Target) legacyRun() legacyEntry {
	if t.legacy != nil {
		return t.legacy
	}
	return registryRun{}
}

type registryRun struct{}
