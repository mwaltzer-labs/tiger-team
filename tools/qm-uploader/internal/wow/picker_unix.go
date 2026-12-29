//go:build !windows

package wow

import "os"

func terminalInput() bool {
	info, err := os.Stdin.Stat()
	null, _ := os.Stat(os.DevNull)
	return err == nil && info.Mode()&os.ModeCharDevice != 0 && !os.SameFile(info, null)
}
