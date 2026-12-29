package wow

import (
	"os"
	"syscall"
)

func terminalInput() bool {
	var mode uint32
	return syscall.GetConsoleMode(syscall.Handle(os.Stdin.Fd()), &mode) == nil
}
