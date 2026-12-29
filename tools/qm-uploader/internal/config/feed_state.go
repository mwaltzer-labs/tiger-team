package config

import (
	"errors"
	"os"
	"time"

	"tigerteam.gg/qm-uploader/internal/calendar"
)

const feedFile = "installer-feeds.json"

type FeedReceipt struct {
	SharedOwner string `json:",omitempty"`
	At          time.Time
	Digest      string
	Outcome     string
	RetryAt     time.Time `json:",omitzero"`
}

// Seq is the local courier floor. Cursor and ETag belong to the member on the server.
type FeedState struct {
	KeyID               string
	Seq                 int64
	Cursor              int64
	ETag                string
	Clients             []string
	Files               []string
	BindingID           string
	Receipts            map[string]FeedReceipt
	Pending             bool
	CalendarUnavailable bool
}

func (s *Store) LoadFeeds() (FeedState, error) {
	var f FeedState
	err := s.readJSON(feedFile, &f)
	if errors.Is(err, os.ErrNotExist) {
		return FeedState{}, nil
	}
	if err != nil || f.Seq < 0 || f.Seq > calendar.MaxSeq || f.Cursor < 0 || f.Cursor > calendar.MaxSeq {
		return FeedState{}, errors.New("the sync bundle state is invalid")
	}
	return f, nil
}

func (s *Store) SaveFeeds(f FeedState) error { return s.writeJSON(feedFile, f) }
