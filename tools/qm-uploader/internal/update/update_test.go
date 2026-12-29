package update

import (
	"archive/zip"
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func makeZip(t *testing.T, files map[string]string) []byte {
	t.Helper()

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)

	for name, body := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}

		_, _ = w.Write([]byte(body))
	}

	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}

	return buf.Bytes()
}

func addonZip(t *testing.T, version string) []byte {
	return makeZip(t, map[string]string{
		"TigerQuartermaster/TigerQuartermaster.toc": "## Interface: 16001\n## Version: " + version + "\n## SavedVariables: TigerQuartermasterDB\nData.lua\nMain.lua\n",
		"TigerQuartermaster/Main.lua":               "-- main " + version + "\n",
		"TigerQuartermaster/Data.lua":               "TigerQuartermasterData = nil -- from zip\n",
		"TigerQuartermaster/sub/Extra.lua":          "x\n",
	})
}

func newInterface(t *testing.T) (iface, addon string) {
	t.Helper()

	iface = filepath.Join(t.TempDir(), "Interface")
	addon = filepath.Join(iface, "AddOns", "TigerQuartermaster")

	if err := os.MkdirAll(filepath.Join(iface, "AddOns"), 0o755); err != nil {
		t.Fatal(err)
	}

	return iface, addon
}

func read(t *testing.T, path string) string {
	t.Helper()

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	return string(data)
}

func TestInstallWhenAddonIsMissing(t *testing.T) {
	iface, addon := newInterface(t)

	if !NeedsAddon(addon, "0.3.0") {
		t.Fatal("a missing addon needs an install")
	}

	if err := InstallAddon(iface, addonZip(t, "0.3.0")); err != nil {
		t.Fatal(err)
	}

	if v, ok := InstalledVersion(addon); !ok || v != "0.3.0" {
		t.Fatalf("version %q %v", v, ok)
	}

	if read(t, filepath.Join(addon, "sub", "Extra.lua")) != "x\n" {
		t.Fatal("nested file missing")
	}

	for _, leftover := range []string{"TigerQuartermaster.new", "TigerQuartermaster.old"} {
		if _, err := os.Stat(filepath.Join(iface, leftover)); err == nil {
			t.Fatalf("%s left behind", leftover)
		}
	}
}

func TestUpdateKeepsDataLua(t *testing.T) {
	iface, addon := newInterface(t)

	if err := InstallAddon(iface, addonZip(t, "0.3.0")); err != nil {
		t.Fatal(err)
	}

	_ = os.WriteFile(filepath.Join(addon, "Data.lua"), []byte("TigerQuartermasterData = { real = true }\n"), 0o644)

	if !NeedsAddon(addon, "0.4.0") {
		t.Fatal("a new version needs an update")
	}

	if err := InstallAddon(iface, addonZip(t, "0.4.0")); err != nil {
		t.Fatal(err)
	}

	if v, _ := InstalledVersion(addon); v != "0.4.0" || !strings.Contains(read(t, filepath.Join(addon, "Main.lua")), "0.4.0") {
		t.Fatalf("not updated: %q", v)
	}

	if got := read(t, filepath.Join(addon, "Data.lua")); got != "TigerQuartermasterData = { real = true }\n" {
		t.Fatalf("Data.lua changed: %q", got)
	}
}

func TestSameVersionDoesNothing(t *testing.T) {
	iface, addon := newInterface(t)
	_ = InstallAddon(iface, addonZip(t, "0.3.0"))

	if NeedsAddon(addon, "0.3.0") {
		t.Fatal("the same version needs no update")
	}

	if NeedsAddon(addon, "") {
		t.Fatal("an empty latest version needs no update")
	}
}

func TestZipSlipIsRefusedAndOldAddonStays(t *testing.T) {
	iface, addon := newInterface(t)
	_ = InstallAddon(iface, addonZip(t, "0.3.0"))

	root := filepath.Dir(iface)

	bad := map[string]map[string]string{
		"nested drive": {"TigerQuartermaster/TigerQuartermaster.toc": "## Version: 9\n", "TigerQuartermaster/C:/outside.lua": "x"},
		"dot dot":      {"TigerQuartermaster/TigerQuartermaster.toc": "## Version: 9\n", "TigerQuartermaster/../../evil.lua": "x"},
		"leading dots": {"../evil.lua": "x", "TigerQuartermaster/TigerQuartermaster.toc": "## Version: 9\n"},
		"absolute":     {"/tmp/evil.lua": "x", "TigerQuartermaster/TigerQuartermaster.toc": "## Version: 9\n"},
		"drive":        {"C:/evil.lua": "x", "TigerQuartermaster/TigerQuartermaster.toc": "## Version: 9\n"},
		"backslash":    {`TigerQuartermaster\..\..\evil.lua`: "x", "TigerQuartermaster/TigerQuartermaster.toc": "## Version: 9\n"},
		"other folder": {"OtherAddon/Main.lua": "x", "TigerQuartermaster/TigerQuartermaster.toc": "## Version: 9\n"},
		"prefix trick": {"TigerQuartermasterEvil/Main.lua": "x", "TigerQuartermaster/TigerQuartermaster.toc": "## Version: 9\n"},
		"no toc":       {"TigerQuartermaster/Main.lua": "x"},
		"empty":        {},
	}

	for name, files := range bad {
		if err := InstallAddon(iface, makeZip(t, files)); err == nil {
			t.Errorf("%s: must be refused", name)
		}

		if v, _ := InstalledVersion(addon); v != "0.3.0" {
			t.Fatalf("%s: old addon changed to %q", name, v)
		}

		for _, p := range []string{filepath.Join(root, "evil.lua"), filepath.Join(filepath.Dir(root), "evil.lua"), filepath.Join(iface, "evil.lua"), filepath.Join(iface, "AddOns", "evil.lua"), filepath.Join(iface, "AddOns", "OtherAddon")} {
			if _, err := os.Stat(p); err == nil {
				t.Fatalf("%s: wrote %s", name, p)
			}
		}

		if _, err := os.Stat(filepath.Join(iface, "TigerQuartermaster.new")); err == nil {
			t.Fatalf("%s: staged folder left behind", name)
		}
	}
}

func TestSymlinkEntryIsRefused(t *testing.T) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	h := &zip.FileHeader{Name: "TigerQuartermaster/link"}
	h.SetMode(os.ModeSymlink | 0o777)
	w, _ := zw.CreateHeader(h)
	_, _ = w.Write([]byte("/etc/passwd"))
	_ = zw.Close()

	iface, _ := newInterface(t)

	if err := InstallAddon(iface, buf.Bytes()); err == nil {
		t.Fatal("a symlink entry must be refused")
	}
}

func TestInstallCreatesTheAddOnsFolder(t *testing.T) {
	iface := filepath.Join(t.TempDir(), "Interface")

	if err := InstallAddon(iface, addonZip(t, "1")); err != nil {
		t.Fatal(err)
	}

	if _, found := InstalledVersion(filepath.Join(iface, "AddOns", addonFolder)); !found {
		t.Fatal("the addon is not in the new AddOns folder")
	}
}

func TestInstallNamesTheFolderThatFailed(t *testing.T) {
	client := t.TempDir()
	iface := filepath.Join(client, "Interface")

	if err := os.WriteFile(iface, []byte("a file"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := InstallAddon(iface, addonZip(t, "1")); err == nil || !strings.Contains(err.Error(), filepath.Join(iface, "AddOns")) {
		t.Fatalf("the error must name the folder: %v", err)
	}
}

func TestCorruptZipLeavesOldAddon(t *testing.T) {
	iface, addon := newInterface(t)
	_ = InstallAddon(iface, addonZip(t, "0.3.0"))

	if err := InstallAddon(iface, []byte("not a zip")); err == nil {
		t.Fatal("want an error")
	}

	if v, _ := InstalledVersion(addon); v != "0.3.0" {
		t.Fatalf("version %q", v)
	}
}

func TestInstalledVersionReadsBOMAndCRLF(t *testing.T) {
	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, "TigerQuartermaster.toc"), []byte("\xef\xbb\xbf## Interface: 16001\r\n## Version: 1.2.3\r\n"), 0o644)

	if v, ok := InstalledVersion(dir); !ok || v != "1.2.3" {
		t.Fatalf("%q %v", v, ok)
	}
}

func TestNewer(t *testing.T) {
	cases := []struct {
		latest, current string
		want            bool
	}{
		{"0.2.0", "0.1.0", true}, {"0.1.0", "0.1.0", false}, {"0.1.0", "0.2.0", false}, {"1.0", "0.9.9", true},
		{"0.10.0", "0.9.0", true}, {"0.1.0", "dev", false}, {"dev", "0.1.0", false}, {"", "0.1.0", false}, {"v0.2.0", "0.1.0", true}, {"0.1.0.1", "0.1.0", true},
	}

	for _, c := range cases {
		if Newer(c.latest, c.current) != c.want {
			t.Errorf("Newer(%q, %q) should be %v", c.latest, c.current, c.want)
		}
	}
}

func TestReplaceBinarySwapsAndKeepsOld(t *testing.T) {
	exe := filepath.Join(t.TempDir(), "qm-uploader.exe")
	_ = os.WriteFile(exe, []byte("old program"), 0o755)

	if err := ReplaceBinary(exe, []byte("new program")); err != nil {
		t.Fatal(err)
	}

	if OldPath(exe) != exe+".old" || read(t, exe) != "new program" || read(t, OldPath(exe)) != "old program" {
		t.Fatal("files not swapped")
	}

	if _, err := os.Stat(exe + ".new"); err == nil {
		t.Fatal(".new left behind")
	}

	if info, _ := os.Stat(exe); info.Mode().Perm()&0o100 == 0 {
		t.Fatal("new program is not executable")
	}

	CleanupOld(exe)

	if _, err := os.Stat(OldPath(exe)); err == nil {
		t.Fatal(".old not removed")
	}
}

func TestReplaceBinaryFailsForMissingFileAndEmptyData(t *testing.T) {
	dir := t.TempDir()

	if err := ReplaceBinary(filepath.Join(dir, "none"), []byte("x")); err == nil {
		t.Fatal("a missing program must fail")
	}

	exe := filepath.Join(dir, "p")
	_ = os.WriteFile(exe, []byte("old"), 0o755)

	if err := ReplaceBinary(exe, nil); err == nil || read(t, exe) != "old" {
		t.Fatal("empty data must fail and keep the program")
	}
}

func TestReplaceBinaryIgnoresLeftoversOfAnEarlierUpdate(t *testing.T) {
	exe := filepath.Join(t.TempDir(), "qm-uploader")
	_ = os.WriteFile(exe, []byte("old program"), 0o755)
	_ = os.WriteFile(exe+".new", []byte("half written"), 0o644)
	_ = os.WriteFile(exe+".old", []byte("two updates ago"), 0o755)

	if err := ReplaceBinary(exe, []byte("new program")); err != nil {
		t.Fatal(err)
	}

	if read(t, exe) != "new program" || read(t, OldPath(exe)) != "old program" {
		t.Fatal("leftovers must not block or leak into the new files")
	}

	if _, err := os.Stat(exe + ".new"); err == nil {
		t.Fatal(".new left behind")
	}
}

func TestReplaceBinaryKeepsTheProgramWhenItCannotMoveIt(t *testing.T) {
	exe := filepath.Join(t.TempDir(), "qm-uploader")
	_ = os.WriteFile(exe, []byte("old program"), 0o755)

	// A folder that is not empty at the .old place makes the first rename fail.
	_ = os.MkdirAll(filepath.Join(OldPath(exe), "inside"), 0o755)

	if err := ReplaceBinary(exe, []byte("new program")); err == nil {
		t.Fatal("the swap must fail")
	}

	if read(t, exe) != "old program" {
		t.Fatal("the running program must stay in place after a failed swap")
	}

	if _, err := os.Stat(exe + ".new"); err == nil {
		t.Fatal(".new left behind")
	}
}

func TestCleanupOldRemovesOnlyTheLeftover(t *testing.T) {
	exe := filepath.Join(t.TempDir(), "qm-uploader")
	_ = os.WriteFile(exe, []byte("program"), 0o755)

	CleanupOld(exe) // nothing to remove: no error, no change

	_ = os.WriteFile(OldPath(exe), []byte("old"), 0o755)
	CleanupOld(exe)

	if _, err := os.Stat(OldPath(exe)); err == nil || read(t, exe) != "program" {
		t.Fatal("the leftover goes and the program stays")
	}
}

// crashState is what one interrupted install left next to AddOns: the folders that exist, with their files.
type crashState struct {
	name  string
	setup func(t *testing.T, iface, addon string)
}

const realData = "TigerQuartermasterData = { real = true }\n"
const realCrafts = "TigerQuartermasterCraftsData = { real = true }\n"

// installed puts version 0.3.0 with a real Data.lua in place, as before the interrupted update.
func installed(t *testing.T, iface, addon string) {
	t.Helper()

	if err := InstallAddon(iface, addonZip(t, "0.3.0")); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(addon, "Data.lua"), []byte(realData), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(addon, "CraftsData.lua"), []byte(realCrafts), 0o644); err != nil {
		t.Fatal(err)
	}
}

// unpacked is a staging folder with the files of a version, as unpack leaves it; the Data.lua copy is optional.
func unpacked(t *testing.T, dir, version string, data string) {
	t.Helper()

	if err := unpack(addonZip(t, version), dir); err != nil {
		t.Fatal(err)
	}

	if data != "" {
		if err := os.WriteFile(filepath.Join(dir, "Data.lua"), []byte(data), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "CraftsData.lua"), []byte(realCrafts), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// The states that a crash (power loss, a killed process) leaves after each step of an update from 0.3.0 to 0.4.0.
func crashStates(staged, backup string) []crashState {
	return []crashState{
		{"during the unpack", func(t *testing.T, iface, addon string) {
			installed(t, iface, addon)
			_ = os.MkdirAll(filepath.Join(iface, staged, "sub"), 0o755)
			_ = os.WriteFile(filepath.Join(iface, staged, "Main.lua"), []byte("-- half"), 0o644)
		}},
		{"after the unpack", func(t *testing.T, iface, addon string) {
			installed(t, iface, addon)
			unpacked(t, filepath.Join(iface, staged), "0.4.0", "")
		}},
		{"after the Data.lua copy", func(t *testing.T, iface, addon string) {
			installed(t, iface, addon)
			unpacked(t, filepath.Join(iface, staged), "0.4.0", realData)
		}},
		{"after the old addon moved away", func(t *testing.T, iface, addon string) {
			installed(t, iface, addon)
			unpacked(t, filepath.Join(iface, staged), "0.4.0", realData)

			if err := os.Rename(addon, filepath.Join(iface, backup)); err != nil {
				t.Fatal(err)
			}
		}},
		{"after the new addon moved in", func(t *testing.T, iface, addon string) {
			installed(t, iface, addon)
			unpacked(t, filepath.Join(iface, staged), "0.4.0", realData)

			if err := os.Rename(addon, filepath.Join(iface, backup)); err != nil {
				t.Fatal(err)
			}

			if err := os.Rename(filepath.Join(iface, staged), addon); err != nil {
				t.Fatal(err)
			}
		}},
	}
}

func TestAnInterruptedUpdateKeepsBothDataFiles(t *testing.T) {
	for _, tool := range []struct {
		name    string
		install func(iface string, data []byte) error
		swap    SwapNames
	}{
		{"uploader", func(iface string, data []byte) error { return InstallAddon(iface, data) }, UploaderSwap},
		{"installer", func(iface string, data []byte) error { return InstallAddonWith(iface, data, InstallerSwap) }, InstallerSwap},
	} {
		for _, state := range crashStates(tool.swap.Staged, tool.swap.Backup) {
			t.Run(tool.name+" "+state.name, func(t *testing.T) {
				iface, addon := newInterface(t)
				state.setup(t, iface, addon)

				// The next run of the same program installs 0.4.0 and keeps the real Data.lua.
				if err := tool.install(iface, addonZip(t, "0.4.0")); err != nil {
					t.Fatal(err)
				}

				if v, _ := InstalledVersion(addon); v != "0.4.0" {
					t.Fatalf("version %q", v)
				}

				if got := read(t, filepath.Join(addon, "Data.lua")); got != realData {
					t.Fatalf("Data.lua lost: %q", got)
				}

				if got := read(t, filepath.Join(addon, "CraftsData.lua")); got != realCrafts {
					t.Fatalf("CraftsData.lua lost: %q", got)
				}

				for _, leftover := range []string{tool.swap.Staged, tool.swap.Backup} {
					if _, err := os.Stat(filepath.Join(iface, leftover)); err == nil {
						t.Fatalf("%s left behind", leftover)
					}
				}
			})
		}
	}
}

func TestTheOtherProgramRecoversTheOldAddonAndKeepsItsStaging(t *testing.T) {
	iface, addon := newInterface(t)

	// The installer stopped after it moved the old addon away; its staging is still there.
	installed(t, iface, addon)
	unpacked(t, filepath.Join(iface, InstallerSwap.Staged), "0.4.0", realData)

	if err := os.Rename(addon, filepath.Join(iface, InstallerSwap.Backup)); err != nil {
		t.Fatal(err)
	}

	// The uploader runs next with another version.
	if err := InstallAddon(iface, addonZip(t, "0.5.0")); err != nil {
		t.Fatal(err)
	}

	if v, _ := InstalledVersion(addon); v != "0.5.0" {
		t.Fatalf("version %q", v)
	}

	if got := read(t, filepath.Join(addon, "Data.lua")); got != realData {
		t.Fatalf("Data.lua lost: %q", got)
	}

	if _, err := os.Stat(filepath.Join(iface, InstallerSwap.Staged, "TigerQuartermaster.toc")); err != nil {
		t.Fatal("the uploader must not remove the staging folder of the installer")
	}

	if UploaderSwap == InstallerSwap {
		t.Fatal("the two programs need their own staging and backup names")
	}
}

func TestWriteAfterEitherInterruptedSwapRecoversBothFiles(t *testing.T) {
	for _, test := range []struct {
		parent SwapNames
		file   string
		other  string
		want   string
	}{
		{UploaderSwap, "CraftsData.lua", "Data.lua", realData},
		{InstallerSwap, "Data.lua", "CraftsData.lua", realCrafts},
	} {
		t.Run(test.file, func(t *testing.T) {
			iface, addon := newInterface(t)
			installed(t, iface, addon)
			if err := os.Rename(addon, filepath.Join(iface, test.parent.Backup)); err != nil {
				t.Fatal(err)
			}
			if changed, err := WriteAddonData(addon, test.file, []byte("replacement")); err != nil || !changed {
				t.Fatalf("could not recover and write: %v", err)
			}
			if read(t, filepath.Join(addon, test.file)) != "replacement" ||
				read(t, filepath.Join(addon, test.other)) != test.want {
				t.Fatal("recovery lost one of the data files")
			}
		})
	}
}

func TestCannotSwapUntilBothDataFilesCanBeCopied(t *testing.T) {
	iface, addon := newInterface(t)
	installed(t, iface, addon)
	crafts := filepath.Join(addon, "CraftsData.lua")
	if err := os.Remove(crafts); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(crafts, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := InstallAddonWith(iface, addonZip(t, "0.4.0"), InstallerSwap); err == nil {
		t.Fatal("impossible copy allowed the old addon to move")
	}
	if v, _ := InstalledVersion(addon); v != "0.3.0" || read(t, filepath.Join(addon, "Data.lua")) != realData {
		t.Fatal("the old addon changed despite a failed copy")
	}
}

func TestConcurrentAddonSwapAndSeparateWriterProcesses(t *testing.T) {
	iface, addon := newInterface(t)
	installed(t, iface, addon)
	names := []string{"Data.lua", "CraftsData.lua"}
	commands := make([]*exec.Cmd, 0, len(names))
	for _, name := range names {
		cmd := exec.Command(os.Args[0], "-test.run=^TestAddonWriterProcess$")
		cmd.Env = append(os.Environ(), "QM_TEST_ADDON_FOLDER="+addon, "QM_TEST_DATA_FILE="+name)
		var output bytes.Buffer
		cmd.Stdout, cmd.Stderr = &output, &output
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		commands = append(commands, cmd)
	}
	for n := range 12 {
		version := fmt.Sprintf("0.4.%d", n)
		names := UploaderSwap
		if n%2 == 1 {
			names = InstallerSwap
		}
		if err := InstallAddonWith(iface, addonZip(t, version), names); err != nil {
			t.Error(err)
		}
	}
	for _, cmd := range commands {
		if err := cmd.Wait(); err != nil {
			t.Fatalf("file writer failed: %v\n%s", err, cmd.Stdout)
		}
	}
	for _, name := range names {
		if got := read(t, filepath.Join(addon, name)); got != "write 11 "+name {
			t.Fatalf("%s ended with stale data %q", name, got)
		}
	}
}

func TestAddonWriterProcess(t *testing.T) {
	addon := os.Getenv("QM_TEST_ADDON_FOLDER")
	if addon == "" {
		return
	}
	name := os.Getenv("QM_TEST_DATA_FILE")
	for n := range 12 {
		if _, err := WriteAddonData(addon, name, []byte(fmt.Sprintf("write %d %s", n, name))); err != nil {
			t.Fatal(err)
		}
	}
}

func TestAnAddonUpdateKeepsStrategyDataAndOnlyKnownFilesAreWritten(t *testing.T) {
	iface := t.TempDir()
	addons := filepath.Join(iface, "AddOns")
	addon := filepath.Join(addons, addonFolder)
	if err := os.MkdirAll(addons, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := InstallAddon(iface, addonZip(t, "0.3.0")); err != nil {
		t.Fatal(err)
	}
	const strategies = "TigerQuartermasterStrategies = { schema = 1 }\n"
	if changed, err := WriteAddonData(addon, "StrategyData.lua", []byte(strategies)); err != nil || !changed {
		t.Fatalf("write: %v %v", changed, err)
	}
	if changed, err := WriteAddonData(addon, "StrategyData.lua", []byte(strategies)); err != nil || changed {
		t.Fatalf("a second write of the same text: %v %v", changed, err)
	}
	if _, err := WriteAddonData(addon, "Main.lua", []byte("x")); err == nil {
		t.Fatal("a file that is not generated was written")
	}
	others := map[string]string{
		"LedgerData.lua":   "TigerQuartermasterLedgerData = { schema = 1 }\n",
		"CalendarData.lua": "TigerQuartermasterCalendar = { schema = 1 }\n",
		"RecapData.lua":    "TigerQuartermasterRecapData = { schema = 1 }\n",
	}
	for name, text := range others {
		if changed, err := WriteAddonData(addon, name, []byte(text)); err != nil || !changed {
			t.Fatalf("write %s: %v %v", name, changed, err)
		}
	}
	if err := InstallAddon(iface, addonZip(t, "0.4.0")); err != nil {
		t.Fatal(err)
	}
	if got := read(t, filepath.Join(addon, "StrategyData.lua")); got != strategies {
		t.Fatalf("StrategyData.lua lost: %q", got)
	}
	for name, text := range others {
		if got := read(t, filepath.Join(addon, name)); got != text {
			t.Fatalf("%s lost: %q", name, got)
		}
	}
}

func TestZipWriterCannotFollowAReplacedDirectoryOutsideStaging(t *testing.T) {
	dest, outside := t.TempDir(), t.TempDir()
	root, err := os.OpenRoot(dest)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err := os.Symlink(outside, filepath.Join(dest, "sub")); err != nil {
		t.Skip(err)
	}
	data := makeZip(t, map[string]string{"TigerQuartermaster/sub/Main.lua": "x"})
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	if err := writeEntry(root, zr.File[0], "sub/Main.lua"); err == nil {
		t.Fatal("wrote through a directory link")
	}
	if _, err := os.Stat(filepath.Join(outside, "Main.lua")); !os.IsNotExist(err) {
		t.Fatal("file outside staging changed")
	}
}
