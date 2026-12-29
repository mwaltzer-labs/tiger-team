// Package wow finds World of Warcraft installs and the folders inside them.
package wow

import (
	"bufio"
	"bytes"
	"cmp"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"tigerteam.gg/qm-uploader/internal/ascii"
)

// AddonName is the folder name of the addon.
const AddonName = "TigerQuartermaster"

// ForeverInterface is the Interface number that the Forever beta addons use.
const ForeverInterface = "16001"

// Install is one game client folder, for example `.../World of Warcraft/_classic_beta_`.
type Install struct {
	Root    string // the World of Warcraft folder; may be empty when the user gave the client folder
	Path    string // the client folder: it holds Interface and WTF
	Flavor  string // the client folder name, for example _classic_beta_
	Forever bool   // true when it looks like the Forever beta client
}

// Env is what detection reads from the machine. Tests give a fake one.
type Env struct {
	GOOS   string
	Home   string
	Getenv func(string) string
	// DriveExists reports whether a Windows drive root such as `D:\` exists.
	DriveExists func(root string) bool
	// Volumes overrides /Volumes on macOS or /run/media on Linux.
	Volumes string
	// ChooseFolder asks the member for the folder. Tests give a fake one.
	ChooseFolder func() (string, error)
}

// DefaultRoots lists the folders that can hold the game. It does not check that they exist.
func DefaultRoots(env Env) []string {
	var roots []string

	add := func(p string) {
		roots = append(roots, p)
	}

	glob := func(pattern string) {
		matches, _ := filepath.Glob(pattern)
		slices.Sort(matches)
		roots = append(roots, matches...)
	}

	switch env.GOOS {
	case "windows":
		for _, name := range []string{"ProgramFiles(x86)", "ProgramFiles", "ProgramW6432"} {
			if base := env.Getenv(name); base != "" {
				add(filepath.Join(base, "World of Warcraft"))
			}
		}

		if public := env.Getenv("PUBLIC"); public != "" {
			add(filepath.Join(public, "Games", "World of Warcraft"))
		}

		add(filepath.Join(env.Home, "Games", "World of Warcraft"))

		for letter := 'C'; letter <= 'Z'; letter++ {
			drive := string(letter) + `:\`

			if env.DriveExists != nil && !env.DriveExists(drive) {
				continue
			}

			for _, sub := range []string{
				`Program Files (x86)\World of Warcraft`, `Program Files\World of Warcraft`, `World of Warcraft`,
				`Games\World of Warcraft`, `Blizzard\World of Warcraft`, `Battle.net\World of Warcraft`,
				`Program Files (x86)\Battle.net\World of Warcraft`,
			} {
				add(drive + sub)
			}
		}
	case "darwin":
		add("/Applications/World of Warcraft")
		add(filepath.Join(env.Home, "Applications", "World of Warcraft"))
		add("/Users/Shared/Battle.net/World of Warcraft")
		add("/Users/Shared/World of Warcraft")

		volumes := env.Volumes

		if volumes == "" {
			volumes = "/Volumes"
		}

		glob(filepath.Join(volumes, "*", "World of Warcraft"))
		glob(filepath.Join(volumes, "*", "Games", "World of Warcraft"))
	default:
		add(filepath.Join(env.Home, "Games", "world-of-warcraft"))
		add(filepath.Join(env.Home, "Games", "World of Warcraft"))
		prefix := func(base string) {
			for _, dir := range []string{"Program Files (x86)", "Program Files", "Games", ""} {
				glob(filepath.Join(base, "drive_c", dir, "World of Warcraft"))
			}
		}
		for _, base := range []string{
			".wine", ".wine-*", "Games/*", "Games/Heroic/Prefixes/*/*", "Games/Heroic/Prefixes/*",
			".local/share/lutris/prefixes/*", ".var/app/net.lutris.Lutris/data/lutris/prefixes/*",
			".local/share/bottles/bottles/*", ".var/app/com.usebottles.bottles/data/bottles/bottles/*",
			".var/app/com.heroicgameslauncher.hgl/config/heroic/Prefixes/*",
			".var/app/com.heroicgameslauncher.hgl/config/heroic/Prefixes/*/*",
		} {
			prefix(filepath.Join(env.Home, base))
		}
		steam := func(library string) {
			glob(filepath.Join(library, "steamapps/common/World of Warcraft"))
			prefix(filepath.Join(library, "steamapps/compatdata/*/pfx"))
		}
		for _, base := range []string{
			".local/share/Steam", ".steam/steam",
			".var/app/com.valvesoftware.Steam/.local/share/Steam",
			".var/app/com.valvesoftware.Steam/data/Steam",
		} {
			steam(filepath.Join(env.Home, base))
		}
		for _, mount := range []string{"*", "deck/*"} {
			base := filepath.Join(cmp.Or(env.Volumes, "/run/media"), mount)
			glob(filepath.Join(base, "World of Warcraft"))
			glob(filepath.Join(base, "Games/World of Warcraft"))
			steam(base)
			steam(filepath.Join(base, "SteamLibrary"))
		}
	}

	return roots
}

// Scan returns every client folder under the given roots. A root can also be
// a client folder itself. The result has no repeats, in a stable order.
func Scan(roots []string) []Install {
	var found []Install

	seen := map[string]bool{}

	add := func(in Install) {
		key := in.Path

		if real, err := filepath.EvalSymlinks(in.Path); err == nil {
			key = real
		}

		if !seen[key] {
			seen[key] = true
			found = append(found, in)
		}
	}

	for _, root := range roots {
		if isClientDir(root) {
			add(describe("", root))

			continue
		}

		entries, err := os.ReadDir(root)

		if err != nil {
			continue
		}

		for _, e := range entries {
			name := e.Name()

			if !strings.HasPrefix(name, "_") || !strings.HasSuffix(name, "_") || len(name) < 3 {
				continue
			}

			dir := filepath.Join(root, name)

			if isClientDir(dir) {
				add(describe(root, dir))
			}
		}
	}

	return found
}

func isDir(p string) bool {
	info, err := os.Stat(p)

	return err == nil && info.IsDir()
}

func isClientDir(p string) bool {
	return isDir(filepath.Join(p, "Interface")) || isDir(filepath.Join(p, "WTF"))
}

func describe(root, path string) Install {
	in := Install{Root: root, Path: path, Flavor: filepath.Base(path)}
	in.Forever = in.Flavor == "_classic_beta_" || hasForeverMarker(path) || usesForeverInterface(path)

	return in
}

// hasForeverMarker reads the client folder's own .flavor.info. The root's
// .build.info lists every product, so it says nothing about one folder.
func hasForeverMarker(path string) bool {
	data, err := os.ReadFile(filepath.Join(path, ".flavor.info"))

	return err == nil && strings.Contains(string(data), "wow_classic_beta")
}

// usesForeverInterface looks at the addon manifests of the client for Interface 16001.
func usesForeverInterface(path string) bool {
	tocs, _ := filepath.Glob(filepath.Join(path, "Interface", "AddOns", "*", "*.toc"))

	for i, toc := range tocs {
		if i >= 60 {
			break
		}

		f, err := os.Open(toc)

		if err != nil {
			continue
		}

		found := false
		sc := bufio.NewScanner(f)

		for n := 0; n < 40 && sc.Scan(); n++ {
			line := bytes.TrimSpace(bytes.TrimPrefix(sc.Bytes(), []byte("\xef\xbb\xbf")))
			if val, ok := ascii.TOCDirective(line, "Interface", false); ok {
				for _, v := range bytes.Split(val, []byte(",")) {
					if string(bytes.TrimSpace(v)) == ForeverInterface {
						found = true
					}
				}

				break
			}
		}

		f.Close()

		if found {
			return true
		}
	}

	return false
}

// Pick chooses the Forever beta client. It returns false when there is no
// candidate or more than one, so the caller must ask.
func Pick(installs []Install) (Install, bool) {
	forever := Choices(installs)
	if len(forever) == 1 && forever[0].Forever {
		return forever[0], true
	}
	return Install{}, false
}

// Detect scans the usual places for this machine and picks a client when it is clear.
func Detect(env Env) (pick Install, ok bool, all []Install) {
	all = Scan(DefaultRoots(env))
	pick, ok = Pick(all)

	return pick, ok, all
}

// ChooseMacFolder opens the Mac folder chooser. It returns the folder with no trailing slash.
func ChooseMacFolder() (string, error) {
	out, err := exec.Command("osascript", "-e", `POSIX path of (choose folder with prompt "Choose your World of Warcraft folder")`).Output()

	if err != nil {
		return "", err
	}

	path := strings.TrimRight(strings.TrimSpace(string(out)), "/")

	if path == "" {
		return "", errors.New("no folder was chosen")
	}

	return path, nil
}

// Choose asks for the Forever client folder when Detect found nothing. The folder must pass the same Forever checks. It
// returns the absolute client folder.
func Choose(env Env) (string, error) {
	if env.ChooseFolder == nil {
		return "", errors.New("I did not find the WoW Forever client")
	}

	chosen, err := env.ChooseFolder()

	if err != nil {
		return "", fmt.Errorf("no World of Warcraft folder was chosen (%w)", err)
	}

	pick, ok := Pick(Scan([]string{chosen}))

	if !ok {
		return "", fmt.Errorf("the folder %q is not the WoW Forever client", chosen)
	}

	return filepath.Abs(pick.Path)
}

// Choices returns the clients to show the user: the Forever ones, or all when none is.
func Choices(all []Install) []Install {
	var forever []Install

	for _, in := range all {
		if in.Forever {
			forever = append(forever, in)
		}
	}

	if len(forever) > 0 {
		return forever
	}

	return all
}

// AddonDir is the addon folder of a client.
func AddonDir(clientPath string) string {
	return filepath.Join(clientPath, "Interface", "AddOns", AddonName)
}

// SavedVariablesFiles lists the addon's SavedVariables files of every account.
func SavedVariablesFiles(clientPath string) []string {
	var files []string
	for _, path := range AccountSavedVariablesPaths(clientPath) {
		if _, err := os.Stat(path); err == nil {
			files = append(files, path)
		}
	}

	return files
}

// AccountSavedVariablesPaths includes the addon save path for accounts with no save yet.
func AccountSavedVariablesPaths(clientPath string) []string {
	accountRoot := filepath.Join(clientPath, "WTF", "Account")
	accounts, _ := os.ReadDir(accountRoot)
	var paths []string
	for _, account := range accounts {
		dir := filepath.Join(accountRoot, account.Name())
		if account.IsDir() || (account.Type()&os.ModeSymlink != 0 && isDir(dir)) {
			paths = append(paths, filepath.Join(dir, "SavedVariables", AddonName+".lua"))
		}
	}
	return paths
}

// MaxCombatLogs is the most combat logs that CombatLogPaths returns for one client.
const MaxCombatLogs = 4

// combatLogWindow is how far back from the newest log another log can still be part of the same night.
const combatLogWindow = 12 * time.Hour

// CombatLogPaths finds the combat logs of a client, the newest first: Logs/WoWCombatLog.txt and the
// Logs/WoWCombatLog-*.txt files. The game starts a new file each time combat logging turns on again, so one
// night can have several. It keeps the logs that were written less than 12 hours before the newest one, at
// most MaxCombatLogs. It returns nothing when the folder has no log.
func CombatLogPaths(clientPath string) []string {
	logs := filepath.Join(clientPath, "Logs")

	type found struct {
		path string
		at   int64
	}

	var all []found

	// A name match and not a glob: the path of the client can have a character that a glob reads as a pattern.
	entries, _ := os.ReadDir(logs)

	for _, entry := range entries {
		name := entry.Name()

		if name != "WoWCombatLog.txt" && !(strings.HasPrefix(name, "WoWCombatLog-") && strings.HasSuffix(name, ".txt")) {
			continue
		}

		path := filepath.Join(logs, name)

		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
			all = append(all, found{path, info.ModTime().UnixNano()})
		}
	}

	// The path decides a tie, so the choice does not change from run to run.
	slices.SortFunc(all, func(x, y found) int {
		return cmp.Or(cmp.Compare(y.at, x.at), cmp.Compare(y.path, x.path))
	})

	var paths []string

	for _, f := range all {
		if len(paths) == MaxCombatLogs || f.at < all[0].at-int64(combatLogWindow) {
			break
		}

		paths = append(paths, f.path)
	}

	return paths
}
