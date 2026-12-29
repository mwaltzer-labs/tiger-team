package combatlog

import (
	"bufio"
	"bytes"
	"cmp"
	"errors"
	"io"
	"io/fs"
	"os"
	"slices"
	"time"
)

const (
	// backlog is how much of the end of a log the first read uses. The older part is not read.
	backlog = 64 << 20
	// headSize is the number of bytes at the start of the log that tell a new log from the old one.
	headSize = 64
	// readBurst is the most that one call reads before it gives the caller a turn.
	readBurst = 8
)

// burstBytes is the most that one read of a burst takes from the file. Tests make it small.
var burstBytes int64 = 32 << 20

// Tail follows one combat log and keeps the newest pulls. It reads only the bytes that are new
// since the last call. It is not safe for concurrent use.
type Tail struct {
	opts   Options
	path   string
	info   os.FileInfo
	offset int64
	head   []byte
	parser *Parser
	reader *bufio.Reader
	pulls  []Pull
}

// NewTail makes a tail with no file yet.
func NewTail(opts Options) *Tail { return &Tail{opts: opts} }

// Pulls returns the kept pulls, the oldest first.
func (t *Tail) Pulls() []Pull { return t.pulls }

// Poll reads what the game added to the log at path and returns the number of pulls that ended since the
// last call. A log that is missing is not an error. A new path, a smaller file, a file that is not the
// same or a changed start of the file means a new log: Poll then reads the new log from its start and
// keeps the pulls that it already has. The first call reads the last part of a big log only.
func (t *Tail) Poll(path string, now time.Time) (int, error) {
	// A file that is not a regular file can block Open, so it is checked before. The file that Open
	// returns is the one that the rest of the call uses.
	if first, err := os.Stat(path); errors.Is(err, fs.ErrNotExist) {
		return 0, nil
	} else if err != nil {
		return 0, err
	} else if !first.Mode().IsRegular() {
		return 0, errors.New("the combat log is not a regular file")
	} else if t.parser != nil && t.path == path && first.Size() == t.offset &&
		first.ModTime().Equal(t.info.ModTime()) && os.SameFile(t.info, first) {
		t.parser.CloseIdle(now)
		if len(t.parser.done) == 0 {
			return 0, nil
		}
		return t.collect(), nil
	}

	f, err := os.Open(path)

	if errors.Is(err, fs.ErrNotExist) {
		return 0, nil
	}

	if err != nil {
		return 0, err
	}

	defer f.Close()

	info, err := f.Stat()

	if err != nil {
		return 0, err
	}

	if !info.Mode().IsRegular() {
		return 0, errors.New("the combat log is not a regular file")
	}

	if t.parser != nil && (t.path != path || info.Size() < t.offset || !os.SameFile(t.info, info) || !t.sameStart(f)) {
		t.reset()
	}

	if t.parser == nil {
		opts := t.opts

		if opts.Year == 0 && opts.Reference.IsZero() {
			opts.Reference = info.ModTime()
		}

		t.parser, t.path, t.offset = NewParser(opts), path, 0

		if info.Size() > backlog {
			// The read starts in the middle of a line, and the parser skips the rest of that line.
			t.offset = info.Size() - backlog
			t.parser.SkipPartialLine()
		}
	}

	t.info = info
	t.rememberStart(f)

	atEnd := false

	if info.Size() == t.offset {
		atEnd = true
	} else {
		for burst := 0; burst < readBurst; burst++ {
			used, err := t.read(f)

			if err != nil {
				return t.collect(), err
			}

			if used == 0 {
				atEnd = true

				break
			}
		}
	}

	// A pull is idle only when the whole log was read. Unread lines can still be part of it.
	if atEnd && t.offset == info.Size() {
		t.parser.CloseIdle(now)
	}

	return t.collect(), nil
}

func (t *Tail) reset() {
	t.parser, t.info, t.offset, t.head = nil, nil, 0, nil
}

// read reads one burst from the offset. It moves the offset only past whole lines, or past the parts of a
// line that is too long. The parser remembers that it is inside of such a line.
func (t *Tail) read(f *os.File) (int64, error) {
	if _, err := f.Seek(t.offset, io.SeekStart); err != nil {
		return 0, err
	}

	lr := io.LimitReader(f, burstBytes)
	if t.reader == nil {
		t.reader = bufio.NewReaderSize(lr, lineBuffer)
	} else {
		t.reader.Reset(lr)
	}

	used, err := t.parser.Feed(t.reader, false)
	t.offset += used

	return used, err
}

// sameStart is false when the first bytes of the file are not the bytes that Poll saw before.
func (t *Tail) sameStart(f *os.File) bool {
	if len(t.head) == 0 {
		return true
	}

	var buf [headSize]byte
	slice := buf[:len(t.head)]

	if _, err := f.ReadAt(slice, 0); err != nil {
		return false
	}

	return bytes.Equal(slice, t.head)
}

func (t *Tail) rememberStart(f *os.File) {
	if len(t.head) != 0 {
		return
	}

	buf := make([]byte, headSize)

	if n, _ := f.ReadAt(buf, 0); n == headSize {
		t.head = buf
	}
}

// collect moves the finished pulls into the kept list, the oldest first. A pull that is already there
// is skipped.
func (t *Tail) collect() int {
	added := 0

	for _, pull := range t.parser.Take() {
		if !pull.Inferred {
			t.pulls = dropInferred(t.pulls)
		}

		if slices.ContainsFunc(t.pulls, pull.Same) || (pull.Inferred && slices.ContainsFunc(t.pulls, func(kept Pull) bool { return !kept.Inferred })) {
			continue
		}

		t.pulls = append(t.pulls, pull)
		added++
	}

	// A new log can be older than the pulls that the tail has.
	slices.SortStableFunc(t.pulls, func(a, b Pull) int { return cmp.Compare(a.StartedAt, b.StartedAt) })

	if len(t.pulls) > MaxPulls {
		t.pulls = append([]Pull(nil), t.pulls[len(t.pulls)-MaxPulls:]...)
	}

	return added
}

// Same identifies a pull that occurs in more than one log.
func (p Pull) Same(other Pull) bool {
	return p.StartedAt == other.StartedAt && p.Boss == other.Boss && p.DurationMS == other.DurationMS
}
