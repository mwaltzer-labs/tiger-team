package wow

import (
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func mkdir(t *testing.T, parts ...string) string {
	t.Helper()

	p := filepath.Join(parts...)

	if err := os.MkdirAll(p, 0o755); err != nil {
		t.Fatal(err)
	}

	return p
}

func write(t *testing.T, path, text string) {
	t.Helper()
	mkdir(t, filepath.Dir(path))

	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestDetectsForeverBetaOnLinuxPrefix(t *testing.T) {
	home := t.TempDir()
	root := filepath.Join(home, "Games", "battlenet", "drive_c", "Program Files (x86)", "World of Warcraft")

	mkdir(t, root, "_classic_beta_", "Interface", "AddOns")
	mkdir(t, root, "_retail_", "Interface", "AddOns")
	write(t, filepath.Join(root, ".build.info"), "Branch!STRING:0|Product!STRING:0\nwow_classic_beta|x\nwow|y\n")

	pick, ok, all := Detect(Env{GOOS: "linux", Home: home, Getenv: func(string) string { return "" }})

	if !ok || pick.Flavor != "_classic_beta_" || len(all) != 2 {
		t.Fatalf("pick=%+v ok=%v all=%d", pick, ok, len(all))
	}
}

func TestDetectsByInterface16001WhenFolderNameDiffers(t *testing.T) {
	root := t.TempDir()
	mkdir(t, root, "_classic_", "Interface", "AddOns")
	write(t, filepath.Join(root, "_classic_", "Interface", "AddOns", "Other", "Other.toc"), "## Title: x\n## Interface: 11500, 16001\n")
	write(t, filepath.Join(root, "_retail_", "Interface", "AddOns", "Other", "Other.toc"), "## Interface: 110000\n")

	pick, ok := Pick(Scan([]string{root}))

	if !ok || pick.Flavor != "_classic_" {
		t.Fatalf("pick=%+v ok=%v", pick, ok)
	}
}

func TestAsksWhenNoneOrSeveral(t *testing.T) {
	root := t.TempDir()

	if _, ok := Pick(Scan([]string{root})); ok {
		t.Fatal("nothing found must not pick")
	}

	mkdir(t, root, "_retail_", "Interface")

	if _, ok := Pick(Scan([]string{root})); ok {
		t.Fatal("a retail client alone must not be picked as Forever")
	}

	mkdir(t, root, "_classic_beta_", "Interface")
	mkdir(t, root, "_classic_ptr_beta_", "Interface")
	write(t, filepath.Join(root, "_classic_ptr_beta_", "Interface", "AddOns", "A", "A.toc"), "## Interface: 16001\n")

	if _, ok := Pick(Scan([]string{root})); ok {
		t.Fatal("two Forever clients must not be picked")
	}
}

func TestClientFolderGivenDirectly(t *testing.T) {
	root := t.TempDir()
	client := mkdir(t, root, "_classic_beta_")
	mkdir(t, client, "WTF")

	got := Scan([]string{client})

	if len(got) != 1 || got[0].Path != client || !got[0].Forever {
		t.Fatalf("got %+v", got)
	}
}

func TestWindowsRootsUseExistingDrivesOnly(t *testing.T) {
	roots := DefaultRoots(Env{GOOS: "windows", Home: `C:\Users\m`, Getenv: func(k string) string {
		if k == "ProgramFiles(x86)" {
			return `C:\Program Files (x86)`
		}

		return ""
	}, DriveExists: func(r string) bool { return r == `C:\` || r == `E:\` }})

	has := func(want string) bool {
		for _, r := range roots {
			if r == want {
				return true
			}
		}

		return false
	}

	if !has(`E:\Games\World of Warcraft`) || !has(`C:\Program Files\World of Warcraft`) || has(`D:\World of Warcraft`) {
		t.Fatalf("roots: %v", roots)
	}
}

func TestSavedVariablesFilesFindsEveryAccount(t *testing.T) {
	client := filepath.Join(t.TempDir(), "[Games]")
	write(t, filepath.Join(client, "WTF", "Account", "ONE", "SavedVariables", AddonName+".lua"), "x")
	write(t, filepath.Join(client, "WTF", "Account", "TWO", "SavedVariables", AddonName+".lua"), "x")
	write(t, filepath.Join(client, "WTF", "Account", "TWO", "SavedVariables", "Other.lua"), "x")

	if got := SavedVariablesFiles(client); len(got) != 2 {
		t.Fatalf("got %v", got)
	}
}

func TestFlavorInfoMarksForeverClient(t *testing.T) {
	root := t.TempDir()
	mkdir(t, root, "_classic_", "Interface")
	mkdir(t, root, "_retail_", "Interface")
	write(t, filepath.Join(root, "_classic_", ".flavor.info"), "Product Flavor!STRING:0\nwow_classic_beta\n")

	pick, ok := Pick(Scan([]string{root}))

	if !ok || pick.Flavor != "_classic_" {
		t.Fatalf("pick=%+v ok=%v", pick, ok)
	}
}

func TestCombatLogPathsListsTheLogsOfOneNight(t *testing.T) {
	client := filepath.Join(t.TempDir(), "_classic_beta_")

	if got := CombatLogPaths(client); len(got) != 0 {
		t.Fatalf("no Logs folder gave %v", got)
	}

	mkdir(t, client, "Logs")

	logs := filepath.Join(client, "Logs")
	plain := filepath.Join(logs, "WoWCombatLog.txt")
	a := filepath.Join(logs, "WoWCombatLog-120626_190000.txt")
	b := filepath.Join(logs, "WoWCombatLog-120626_200000.txt")
	c := filepath.Join(logs, "WoWCombatLog-120626_210000.txt")
	lastWeek := filepath.Join(logs, "WoWCombatLog-113026_200000.txt")

	for _, path := range []string{plain, a, b, c, lastWeek, filepath.Join(logs, "Notes.txt"), filepath.Join(logs, "WoWCombatLogs.txt")} {
		write(t, path, "log")
	}

	mkdir(t, client, "Logs", "WoWCombatLog-folder.txt")

	base := time.Now()

	for path, age := range map[string]time.Duration{
		lastWeek: 7 * 24 * time.Hour,
		plain:    3 * time.Hour,
		a:        2 * time.Hour,
		b:        90 * time.Minute,
		c:        time.Hour,
	} {
		if err := os.Chtimes(path, base.Add(-age), base.Add(-age)); err != nil {
			t.Fatal(err)
		}
	}

	// The newest first. The log of last week is too old. The limit is 4 logs.
	got := CombatLogPaths(client)

	if want := []string{c, b, a, plain}; !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}

	// A plain log that was written last comes first.
	if err := os.Chtimes(plain, base, base); err != nil {
		t.Fatal(err)
	}

	if got := CombatLogPaths(client); got[0] != plain || len(got) != MaxCombatLogs {
		t.Fatalf("a plain log written last: %v", got)
	}
}

func TestCombatLogPathWorksWithGlobCharactersInThePath(t *testing.T) {
	client := filepath.Join(t.TempDir(), "World [of] Warcraft*?", "_classic_beta_")
	logPath := filepath.Join(client, "Logs", "WoWCombatLog-120626_200000.txt")

	write(t, logPath, "log")

	if got := CombatLogPaths(client); !slices.Equal(got, []string{logPath}) {
		t.Fatalf("got %q, want %q", got, logPath)
	}
}

func TestLinuxGameLibraries(t *testing.T) {
	home := t.TempDir()
	media := filepath.Join(home, "media")
	for _, prefix := range []string{
		"media/deck/SD Card/steamapps/compatdata/100/pfx",
		"media/card/SteamLibrary/steamapps/compatdata/101/pfx",
		".var/app/com.valvesoftware.Steam/.local/share/Steam/steamapps/compatdata/102/pfx",
		".var/app/net.lutris.Lutris/data/lutris/prefixes/bnet",
		"Games/Heroic/Prefixes/default/bnet",
		".var/app/com.heroicgameslauncher.hgl/config/heroic/Prefixes/default/bnet",
		".var/app/com.usebottles.bottles/data/bottles/bottles/bnet",
	} {
		mkdir(t, home, prefix, "drive_c", "Program Files", "World of Warcraft", "_classic_beta_", "Interface")
	}
	mkdir(t, media, "deck", "second", "World of Warcraft", "_classic_beta_", "Interface")
	_, ok, all := Detect(Env{GOOS: "linux", Home: home, Volumes: media})
	if ok || len(all) != 8 {
		t.Fatalf("found %d clients, want eight choices", len(all))
	}
}

func TestDesktopPickerWithoutATerminal(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux desktop tools")
	}
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	t.Setenv("DISPLAY", "")
	t.Setenv("WAYLAND_DISPLAY", "")
	t.Setenv("GAME_PATH", filepath.Join(dir, "Games & More"))
	for _, tool := range []string{"kdialog", "zenity"} {
		if err := os.WriteFile(filepath.Join(dir, tool), []byte("#!/bin/sh\nprintf '%s\\n' \"$GAME_PATH\"\n"), 0755); err != nil {
			t.Fatal(err)
		}
		if _, err := chooseDesktop("linux"); err == nil || !strings.Contains(err.Error(), "--wow FOLDER") {
			t.Fatal("no headless instructions")
		}
		t.Setenv("WAYLAND_DISPLAY", "wayland-0")
		if path, err := chooseDesktop("linux"); err != nil || path != os.Getenv("GAME_PATH") {
			t.Fatalf("%s picker: %q, %v", tool, path, err)
		}
		t.Setenv("WAYLAND_DISPLAY", "")
	}
}

func TestDesktopPickerWithNullInput(t *testing.T) {
	null, err := os.Open(os.DevNull)
	if err != nil {
		t.Fatal(err)
	}
	defer null.Close()
	previous := os.Stdin
	defer func() { os.Stdin = previous }()
	os.Stdin = null
	if DesktopPicker() == nil {
		t.Fatal("a prompt cannot read from the null device")
	}
}
