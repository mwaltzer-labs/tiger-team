package wow

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"tigerteam.gg/qm-uploader/internal/winpaths"
)

// DesktopPicker returns nil when the caller can ask in the terminal.
func DesktopPicker() func() (string, error) {
	if runtime.GOOS == "darwin" {
		return ChooseMacFolder
	}
	info, err := os.Stdin.Stat()
	null, _ := os.Stat(os.DevNull)
	if err == nil && info.Mode()&os.ModeCharDevice != 0 && !os.SameFile(info, null) {
		return nil
	}
	return func() (string, error) { return chooseDesktop(runtime.GOOS) }
}

func chooseDesktop(goos string) (string, error) {
	var cmd *exec.Cmd
	switch goos {
	case "linux":
		if os.Getenv("DISPLAY") != "" || os.Getenv("WAYLAND_DISPLAY") != "" {
			if path, err := exec.LookPath("zenity"); err == nil {
				cmd = exec.Command(path, "--file-selection", "--directory", "--title=Choose your World of Warcraft folder")
			} else if path, err := exec.LookPath("kdialog"); err == nil {
				cmd = exec.Command(path, "--getexistingdirectory", ".", "--title", "Choose your World of Warcraft folder")
			}
		}
	case "windows":
		if path := winpaths.ChooseFolder(); filepath.IsAbs(path) {
			return path, nil
		}
	}
	if cmd != nil {
		out, err := cmd.Output()
		if path := strings.TrimRight(string(out), "\r\n"); err == nil && filepath.IsAbs(path) {
			return path, nil
		}
	}
	return "", errors.New("open a terminal and run this program with --wow FOLDER. Use the path to your World of Warcraft folder")
}
