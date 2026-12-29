package wow

import (
	"os"
	"testing"
)

func TestDesktopPickerUsesTheWindowsConsole(t *testing.T) {
	console, err := os.Open("CONIN$")
	if err != nil {
		t.Skip("no attached console")
	}
	defer console.Close()
	previous := os.Stdin
	defer func() { os.Stdin = previous }()
	os.Stdin = console
	if DesktopPicker() != nil {
		t.Fatal("the console must allow a text prompt")
	}
}
