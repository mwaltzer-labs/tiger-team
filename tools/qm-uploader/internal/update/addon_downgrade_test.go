package update

import (
	"os"
	"path/filepath"
	"testing"
)

func TestALateOlderManifestNeverReplacesANewerAddon(t *testing.T) {
	iface, addon := newInterface(t)

	if err := InstallAddon(iface, addonZip(t, "0.14.0")); err != nil {
		t.Fatal(err)
	}

	for _, offered := range []string{"0.13.1", "0.9.9", "0.14"} {
		if NeedsAddon(addon, offered) {
			t.Fatalf("%s is not newer than 0.14.0", offered)
		}

		changed, err := InstallVersion(iface, addonZip(t, offered), InstallerSwap, offered)

		if err != nil || changed {
			t.Fatalf("%s: changed %v err %v", offered, changed, err)
		}
	}

	if v, _ := InstalledVersion(addon); v != "0.14.0" {
		t.Fatalf("the addon is %q", v)
	}

	if !NeedsAddon(addon, "0.14.1") || !NeedsAddon(addon, "0.15.0") || !NeedsAddon(addon, "1.0.0") {
		t.Fatal("a newer version needs an install")
	}
}

func TestAMissingOrBrokenAddonStillNeedsTheInstall(t *testing.T) {
	iface, addon := newInterface(t)

	if !NeedsAddon(addon, "0.14.0") {
		t.Fatal("a missing addon needs an install")
	}

	if err := os.MkdirAll(addon, 0o755); err != nil {
		t.Fatal(err)
	}

	if !NeedsAddon(addon, "0.14.0") {
		t.Fatal("a folder with no TOC needs an install")
	}

	for name, toc := range map[string]string{"no version": "## Interface: 16001\n", "a version that is no number": "## Version: dev\n", "an empty version": "## Version:\n"} {
		if err := os.WriteFile(filepath.Join(addon, "TigerQuartermaster.toc"), []byte(toc), 0o644); err != nil {
			t.Fatal(err)
		}

		if !NeedsAddon(addon, "0.14.0") {
			t.Fatalf("a TOC with %s needs an install", name)
		}
	}

	changed, err := InstallVersion(iface, addonZip(t, "0.14.0"), InstallerSwap, "0.14.0")

	if err != nil || !changed {
		t.Fatalf("changed %v err %v", changed, err)
	}

	if v, _ := InstalledVersion(addon); v != "0.14.0" {
		t.Fatalf("the addon is %q", v)
	}
}

func TestInstalledVersionReadsVersionAfterNewlineAndRefusesDowngrade(t *testing.T) {
	_, addon := newInterface(t)
	if err := os.MkdirAll(addon, 0o755); err != nil {
		t.Fatal(err)
	}
	toc := "## Interface: 16001\n## Version:\n9.0.0\n"
	if err := os.WriteFile(filepath.Join(addon, "TigerQuartermaster.toc"), []byte(toc), 0o644); err != nil {
		t.Fatal(err)
	}

	got, found := InstalledVersion(addon)
	if !found || got != "9.0.0" {
		t.Fatalf("InstalledVersion = (%q, %v), want (%q, true)", got, found, "9.0.0")
	}
	if NeedsAddon(addon, "0.14.0") {
		t.Fatal("NeedsAddon accepted an older candidate when TOC had version after newline")
	}
	if !NeedsAddon(addon, "9.0.1") {
		t.Fatal("NeedsAddon refused a newer candidate")
	}
}
