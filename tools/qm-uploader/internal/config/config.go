// Package config keeps the uploader's settings, its small state file and its log
// in the per-user config folder. Files are private to the user (mode 0600).
package config

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"time"
)

var (
	ioBufPool = sync.Pool{
		New: func() any {
			b := make([]byte, 32*1024)
			return &b
		},
	}
	sha256Pool = sync.Pool{
		New: func() any { return sha256.New() },
	}
)

// GetIOBuf returns a pooled 32 KiB scratch buffer for streaming I/O.
func GetIOBuf() *[]byte { return ioBufPool.Get().(*[]byte) }

// PutIOBuf returns a buffer obtained from GetIOBuf to the pool.
func PutIOBuf(bp *[]byte) {
	if bp != nil && cap(*bp) == 32*1024 {
		*bp = (*bp)[:32*1024]
		ioBufPool.Put(bp)
	}
}

// DefaultAPIBase is the Tiger Team site.
const DefaultAPIBase = "https://tigerteam.gg"

// Config is what the link step saves. The token is a secret: never print it.
type Config struct {
	Token       string `json:"token"`
	Member      string `json:"member"`
	InstallName string `json:"install_name"`
	WoWPath     string `json:"wow_path"`
	APIBase     string `json:"api_base,omitempty"`
}

// InstallerConfig is what the raider installer saves after the first install, in installer.json.
// Keep the update key private. It permits raider updates, craft sync, and revocation.
type InstallerConfig struct {
	WithUploader bool   `json:"with_uploader,omitempty"`
	UpdateKey    string `json:"update_key"`
	InstallName  string `json:"install_name,omitempty"`
	// WoWPath is the folder of --wow at the first install, so that the shortcut finds the same client.
	WoWPath string `json:"wow_path,omitempty"`
}

// State is what the uploader learns while it runs. It holds no secret.
type State struct {
	BenchReceipts  map[string]map[string]FeedReceipt `json:"bench_receipts,omitempty"`
	Acked          map[string]int64                  `json:"acked"`
	LastSync       time.Time                         `json:"last_sync,omitempty"`
	LastSyncEvents int                               `json:"last_sync_events"`
	LastError      string                            `json:"last_error,omitempty"`
	LastErrorAt    time.Time                         `json:"last_error_at,omitempty"`
	LatestAddon    string                            `json:"latest_addon,omitempty"`
	LatestUploader string                            `json:"latest_uploader,omitempty"`
}

// Dir is the config folder, such as ~/.config/TigerQuartermaster.
func Dir() (string, error) {
	base, err := os.UserConfigDir()

	if err != nil {
		return "", err
	}

	return filepath.Join(base, "TigerQuartermaster"), nil
}

// Store reads and writes the files of one config folder.
type Store struct {
	Dir string
	mu  sync.Mutex
}

// Open makes the folder (mode 0700) when it is missing.
func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}

	return &Store{Dir: dir}, nil
}

// ErrNotLinked means that no config file exists yet.
var ErrNotLinked = errors.New("not linked yet")

func (s *Store) path(name string) string { return filepath.Join(s.Dir, name) }

// LoadConfig reads the config. It returns ErrNotLinked when there is none or no token.
func (s *Store) LoadConfig() (Config, error) {
	var c Config

	data, err := os.ReadFile(s.path("config.json"))

	if errors.Is(err, os.ErrNotExist) {
		return c, ErrNotLinked
	}

	if err != nil {
		return c, err
	}

	if err := json.Unmarshal(data, &c); err != nil {
		return Config{}, fmt.Errorf("config.json is damaged: %w", err)
	}

	if c.Token == "" {
		return c, ErrNotLinked
	}

	return c, nil
}

// SaveConfig writes the config with mode 0600.
func (s *Store) SaveConfig(c Config) error {
	return s.writeJSON("config.json", c)
}

// ErrNoKey means that the installer has no saved update key.
var ErrNoKey = errors.New("no update key saved")

// LoadInstaller reads installer.json. It returns ErrNoKey when there is none or no key.
func (s *Store) LoadInstaller() (InstallerConfig, error) {
	var c InstallerConfig

	data, err := os.ReadFile(s.path("installer.json"))

	if errors.Is(err, os.ErrNotExist) {
		return c, ErrNoKey
	}

	if err != nil {
		return c, err
	}

	if err := json.Unmarshal(data, &c); err != nil {
		return InstallerConfig{}, fmt.Errorf("installer.json is damaged: %w", err)
	}

	if c.UpdateKey == "" {
		return c, ErrNoKey
	}

	return c, nil
}

// SaveInstaller writes installer.json with mode 0600 and makes the folder (mode 0700) when it is missing.
func (s *Store) SaveInstaller(c InstallerConfig) error {
	if err := os.MkdirAll(s.Dir, 0o700); err != nil {
		return err
	}

	return s.writeJSON("installer.json", c)
}

// DeleteInstaller removes installer.json. It is not an error when the file is missing.
func (s *Store) DeleteInstaller() error {
	return s.remove("installer.json")
}

func (s *Store) remove(name string) error {
	err := os.Remove(s.path(name))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func (s *Store) readJSON(name string, dest any) error {
	data, err := os.ReadFile(s.path(name))
	if err != nil {
		return err
	}
	return json.Unmarshal(data, dest)
}

// LoadState reads the state. A missing or damaged file gives an empty state.
func (s *Store) LoadState() State {
	st := State{Acked: map[string]int64{}}

	if data, err := os.ReadFile(s.path("state.json")); err == nil {
		_ = json.Unmarshal(data, &st)
	}

	if st.Acked == nil {
		st.Acked = map[string]int64{}
	}

	return st
}

// UpdateState reads the state, lets fn change it, and writes it back.
func (s *Store) UpdateState(fn func(*State)) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	st := s.LoadState()
	fn(&st)

	return s.writeJSON("state.json", st)
}

func (s *Store) writeJSON(name string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")

	if err != nil {
		return err
	}

	target := s.path(name)
	if FileMatchesMode(target, data, 0o600) {
		return nil
	}

	return WriteFileAtomic(target, data, 0o600)
}

// WriteFileAtomic writes to a temporary file in the same folder, then renames it over the target.
func WriteFileAtomic(path string, data []byte, mode os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".tmp-*")

	if err != nil {
		return err
	}

	name := tmp.Name()
	ok := false

	defer func() {
		if !ok {
			_ = tmp.Close()
			_ = os.Remove(name)
		}
	}()

	if runtime.GOOS != "windows" {
		if err := tmp.Chmod(mode); err != nil {
			return err
		}
	}

	if _, err := tmp.Write(data); err != nil {
		return err
	}

	if err := tmp.Sync(); err != nil {
		return err
	}

	if err := tmp.Close(); err != nil {
		return err
	}

	if err := os.Rename(name, path); err != nil {
		return err
	}

	ok = true

	return nil
}

const (
	MemberNotice  = "member-status.txt"
	OfficerNotice = "uploader-status.txt"
)

// Notices contain fixed recovery steps only. A notice must never delay a withdrawal.
func (s *Store) Notice(name, message string) {
	if message == "" {
		_ = s.remove(name)
		return
	}
	target := s.path(name)
	data := []byte(message + "\n")
	if FileMatchesMode(target, data, 0o600) {
		return
	}
	_ = WriteFileAtomic(target, data, 0o600)
}

// ReaderMatches reports whether r yields exactly data followed by EOF, using a pooled streaming buffer.
func ReaderMatches(r io.Reader, data []byte) bool {
	bp := GetIOBuf()
	buf := *bp
	defer PutIOBuf(bp)

	offset := 0
	for offset < len(data) {
		chunk := buf[:min(len(buf), len(data)-offset)]
		n, err := io.ReadFull(r, chunk)
		if err != nil || !bytes.Equal(chunk[:n], data[offset:offset+n]) {
			return false
		}
		offset += n
	}
	var more [1]byte
	n, err := io.ReadFull(r, more[:])
	return n == 0 && errors.Is(err, io.EOF)
}

// FileMatches reports whether path is an existing regular file with contents equal to data,
// using streaming comparison to avoid allocating a full-file copy.
func FileMatches(path string, data []byte) bool {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() != int64(len(data)) {
		return false
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	return ReaderMatches(f, data)
}

// FileMatchesMode is FileMatches plus a Unix permission check on non-Windows systems.
func FileMatchesMode(path string, data []byte, mode os.FileMode) bool {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() != int64(len(data)) ||
		(runtime.GOOS != "windows" && info.Mode().Perm() != mode) {
		return false
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	return ReaderMatches(f, data)
}

// ReadExact reads exactly size bytes from r and verifies EOF immediately after.
func ReadExact(r io.Reader, size int64, errChanged error) ([]byte, error) {
	return ReadExactInto(r, size, nil, errChanged)
}

// ReadExactInto reads exactly size bytes from r into buf (reusing its capacity when large enough)
// and verifies EOF immediately after.
func ReadExactInto(r io.Reader, size int64, buf []byte, errChanged error) ([]byte, error) {
	var raw []byte
	if int64(cap(buf)) >= size {
		raw = buf[:size]
	} else {
		raw = make([]byte, size)
	}
	if _, err := io.ReadFull(r, raw); err != nil {
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return nil, errChanged
		}
		return nil, err
	}
	var more [1]byte
	n, err := r.Read(more[:])
	if n != 0 {
		return nil, errChanged
	}
	if err == nil {
		return nil, io.ErrNoProgress
	}
	if !errors.Is(err, io.EOF) {
		return nil, err
	}
	return raw, nil
}

// HashExact hashes exactly size bytes from r into SHA-256 using a reusable scratch buffer,
// verifying EOF immediately after without allocating a full-file buffer.
func HashExact(r io.Reader, size int64, scratch *[]byte, errChanged error) ([sha256.Size]byte, error) {
	var buf []byte
	var pooled *[]byte
	if scratch != nil {
		if len(*scratch) < 32*1024 {
			*scratch = make([]byte, 32*1024)
		}
		buf = *scratch
	} else {
		pooled = GetIOBuf()
		buf = *pooled
		defer PutIOBuf(pooled)
	}

	h := sha256Pool.Get().(hash.Hash)
	h.Reset()
	defer sha256Pool.Put(h)

	rem := size
	for rem > 0 {
		n, err := r.Read(buf[:min(int64(len(buf)), rem)])
		if n > 0 {
			_, _ = h.Write(buf[:n])
			rem -= int64(n)
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				if rem == 0 {
					var sum [sha256.Size]byte
					h.Sum(sum[:0])
					return sum, nil
				}
				return [sha256.Size]byte{}, errChanged
			}
			return [sha256.Size]byte{}, err
		}
	}
	var more [1]byte
	n, err := r.Read(more[:])
	if n != 0 {
		return [sha256.Size]byte{}, errChanged
	}
	if err == nil {
		return [sha256.Size]byte{}, io.ErrNoProgress
	}
	if !errors.Is(err, io.EOF) {
		return [sha256.Size]byte{}, err
	}
	var sum [sha256.Size]byte
	h.Sum(sum[:0])
	return sum, nil
}
