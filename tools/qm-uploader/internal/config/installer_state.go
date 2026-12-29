package config

import (
	"context"
	"encoding/json"
	"os"
	"time"

	"tigerteam.gg/qm-uploader/internal/filelock"
)

// FileSignature is the size and modification time of a file.
type FileSignature struct {
	Size    int64 `json:"size"`
	MTimeNS int64 `json:"mtime_ns"`
}

// FileIdentity also detects a replacement that kept the size and modification time.
type FileIdentity struct {
	FileSignature
	Volume uint64 `json:"volume"`
	File   uint64 `json:"file"`
}

type InstallerObservation struct {
	At        int64     `json:"scanned_at"`
	Hash      string    `json:"hash"`
	ContentID string    `json:"content_id,omitempty"`
	Reason    string    `json:"reason,omitempty"`
	RetryAt   time.Time `json:"retry_at,omitzero"`
	// Failures counts the failed talent requests of this row in a row. It sets the delay of the next retry.
	Failures int `json:"failures,omitempty"`
}

type InstallerSource struct {
	InstallID    string                          `json:"install_id"`
	Signature    FileSignature                   `json:"signature"`
	Observations map[string]InstallerObservation `json:"observations"`
}

type InstallerDestination struct {
	ETag     string       `json:"etag,omitempty"`
	File     FileIdentity `json:"file"`
	RetryAt  time.Time    `json:"retry_at,omitzero"`
	Failures int          `json:"failures,omitempty"`
}

type InstallerState struct {
	KeyID        string                          `json:"key_id,omitempty"`
	Sources      map[string]InstallerSource      `json:"sources"`
	Destinations map[string]InstallerDestination `json:"destinations"`
	Clients      []string                        `json:"clients"`
	LastSync     time.Time                       `json:"last_sync,omitzero"`
	LastError    string                          `json:"last_error,omitempty"`
	RetryAt      time.Time                       `json:"retry_at,omitzero"`
	Failures     int                             `json:"failures,omitempty"`
	Suspended    bool                            `json:"suspended,omitempty"`
}

const installerStateName = "installer-state.json"

func (s *Store) LoadInstallerState() InstallerState {
	var state InstallerState
	if data, err := os.ReadFile(s.path(installerStateName)); err == nil {
		if err := json.Unmarshal(data, &state); err != nil {
			state = InstallerState{}
		}
	}
	if state.Sources == nil {
		state.Sources = map[string]InstallerSource{}
	}
	if state.Destinations == nil {
		state.Destinations = map[string]InstallerDestination{}
	}
	return state
}

func (s *Store) SaveInstallerState(state InstallerState) error {
	return s.writeJSON(installerStateName, state)
}

func (s *Store) DeleteInstallerState() error {
	s.Notice(MemberNotice, "")
	return s.remove(installerStateName)
}

// LockInstaller serializes updates to the member config and state.
func (s *Store) LockInstaller(ctx context.Context) (func(), error) {
	if err := os.MkdirAll(s.Dir, 0o700); err != nil {
		return nil, err
	}
	return filelock.Acquire(ctx, s.path("installer-control.lock"))
}

func (s *Store) NewInstallerLog() *Log {
	return &Log{path: s.path("installer.log")}
}
