package config

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestFileMatchesAndStreamingHelpers(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sample.lua")

	// Multi-chunk payload spanning several 64 KiB streaming buffers.
	data := bytes.Repeat([]byte("TigerQuartermasterData = { [\"k\"] = \"value\" }\n"), 4500)
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}

	if !FileMatches(path, data) {
		t.Fatal("FileMatches returned false for identical multi-chunk file")
	}
	if !FileMatchesMode(path, data, 0o644) {
		t.Fatal("FileMatchesMode returned false for identical file and mode")
	}
	if runtime.GOOS != "windows" && FileMatchesMode(path, data, 0o600) {
		t.Fatal("FileMatchesMode returned true for mismatched file mode")
	}

	// Mismatch at start, middle (past 64 KiB), and last byte.
	for _, pos := range []int{0, 70000, len(data) - 1} {
		alt := append([]byte(nil), data...)
		alt[pos] ^= 0xff
		if FileMatches(path, alt) {
			t.Fatalf("FileMatches returned true for mismatch at offset %d", pos)
		}
		if ReaderMatches(bytes.NewReader(data), alt) {
			t.Fatalf("ReaderMatches returned true for mismatch at offset %d", pos)
		}
	}

	// Size mismatch (shorter and longer).
	if FileMatches(path, data[:len(data)-1]) {
		t.Fatal("FileMatches returned true for shorter payload")
	}
	if FileMatches(path, append(append([]byte(nil), data...), '!')) {
		t.Fatal("FileMatches returned true for longer payload")
	}
	if FileMatches(filepath.Join(dir, "missing.lua"), data) {
		t.Fatal("FileMatches returned true for missing file")
	}

	// Empty file check.
	emptyPath := filepath.Join(dir, "empty.lua")
	if err := os.WriteFile(emptyPath, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if !FileMatches(emptyPath, nil) || FileMatches(emptyPath, []byte("x")) {
		t.Fatal("FileMatches failed on empty file")
	}

	// ReadExactInto & HashExact checks.
	errChanged := errors.New("changed")
	buf := make([]byte, 0, len(data)+16)
	got, err := ReadExactInto(bytes.NewReader(data), int64(len(data)), buf, errChanged)
	if err != nil || !bytes.Equal(got, data) {
		t.Fatalf("ReadExactInto exact match failed: err=%v len=%d", err, len(got))
	}
	if _, err := ReadExactInto(bytes.NewReader(data[:len(data)-1]), int64(len(data)), buf, errChanged); !errors.Is(err, errChanged) {
		t.Fatalf("ReadExactInto short read: got %v, want %v", err, errChanged)
	}
	if _, err := ReadExactInto(bytes.NewReader(append(append([]byte(nil), data...), 0)), int64(len(data)), buf, errChanged); !errors.Is(err, errChanged) {
		t.Fatalf("ReadExactInto long read: got %v, want %v", err, errChanged)
	}

	sum, err := HashExact(bytes.NewReader(data), int64(len(data)), nil, errChanged)
	if err != nil || sum != sha256.Sum256(data) {
		t.Fatalf("HashExact mismatch: err=%v", err)
	}
	if _, err := HashExact(bytes.NewReader(data[:10]), int64(len(data)), nil, errChanged); !errors.Is(err, errChanged) {
		t.Fatalf("HashExact short read: got %v, want %v", err, errChanged)
	}
}
