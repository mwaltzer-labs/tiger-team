package app

import (
	"bufio"
	"net"
	"time"
)

// lockAddr is a loopback port that only one uploader can hold. It stops two
// copies from running, and it lets `uninstall` ask a running copy to stop.
type Control string

const (
	lockAddr              = "127.0.0.1:47629"
	MemberControl Control = "127.0.0.1:47630"
)

// Lock is the held single-instance lock.
type Lock struct {
	ln   net.Listener
	Quit chan struct{}
}

// Acquire takes the lock, waiting up to wait for a copy that is stopping.
func Acquire(wait time.Duration) (*Lock, bool) { return Control(lockAddr).Acquire(wait) }

func (control Control) Acquire(wait time.Duration) (*Lock, bool) {
	deadline := time.Now().Add(wait)

	for {
		ln, err := net.Listen("tcp", string(control))

		if err == nil {
			l := &Lock{ln: ln, Quit: make(chan struct{})}
			go l.serve()

			return l, true
		}

		if time.Now().After(deadline) {
			return nil, false
		}

		time.Sleep(300 * time.Millisecond)
	}
}

func (l *Lock) serve() {
	for {
		conn, err := l.ln.Accept()

		if err != nil {
			return
		}

		_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
		line, _ := bufio.NewReaderSize(conn, 32).ReadSlice('\n')
		if string(line) == "ping\n" {
			_, _ = conn.Write([]byte("pong\n"))
		}
		_ = conn.Close()

		if string(line) == "quit\n" {
			select {
			case <-l.Quit:
			default:
				close(l.Quit)
			}
		}
	}
}

// Release frees the lock.
func (l *Lock) Release() { _ = l.ln.Close() }

// Running reports whether the uploader answers on the control port.
func Running() bool { return Control(lockAddr).Running() }

func (control Control) Stop() {
	conn, err := net.DialTimeout("tcp", string(control), time.Second)

	if err != nil {
		return
	}

	_, _ = conn.Write([]byte("quit\n"))
	_ = conn.Close()
}

// Running checks that the listener responds to the control protocol.
func (control Control) Running() bool {
	conn, err := net.DialTimeout("tcp", string(control), 300*time.Millisecond)
	if err != nil {
		return false
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(300 * time.Millisecond))
	if _, err := conn.Write([]byte("ping\n")); err != nil {
		return false
	}
	line, err := bufio.NewReaderSize(conn, 32).ReadSlice('\n')
	return err == nil && string(line) == "pong\n"
}
