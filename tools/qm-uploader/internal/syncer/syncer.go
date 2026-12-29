package syncer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/config"
)

// ErrSequenceGap means pending outbox events remain unacknowledged because of a missing sequence number.
var ErrSequenceGap = errors.New("outbox has an unresolved sequence gap")

// Server is the part of the API client that the syncer uses.
type Server interface {
	Sync(ctx context.Context, installID string, events []json.RawMessage, addonVersion string) (api.SyncReply, error)
	State(ctx context.Context, installID, addonVersion string) (api.SyncReply, error)
}

// Syncer sends events and writes Data.lua.
type Syncer struct {
	API      Server
	Store    *config.Store
	Log      *config.Log
	AddonDir string
}

// Result says what one run did.
type Result struct {
	Sent  int
	Acked int64
	Wrote bool
}

// SyncFile uploads the pending events of one SavedVariables file and writes the
// returned state. When nothing is pending it only reads the state.
func (s *Syncer) SyncFile(ctx context.Context, path string) (Result, error) {
	ob, err := ReadOutbox(path)

	if err != nil {
		return Result{}, err
	}

	var officer *api.Client
	if len(ob.bench) > 0 {
		officer, err = s.benchClient()
		if err != nil {
			return Result{}, err
		}
	}
	var res Result
	source := stateSource{ob.InstallID, ob.AddonVersion}

	if ob.Skipped > 0 {
		s.Log.Printf("skipped %d outbox entries that are not valid events", ob.Skipped)
	}

	acked := max(ob.AckedSeq, s.Store.LoadState().Acked[ob.InstallID])
	limit := MaxBatchEvents

	var reply *api.SyncReply
	var gapErr error

	for {
		pending, err := Pending(ob.Events, acked)
		if err != nil {
			return res, err
		}

		if len(pending) == 0 {
			break
		}

		batch := FirstBatch(pending, limit, MaxBatchBytes)
		r, err := s.API.Sync(ctx, ob.InstallID, Raws(batch), ob.AddonVersion)

		if api.IsTooLarge(err) && len(batch) > 1 {
			limit = len(batch) / 2

			continue
		}

		if err != nil {
			return res, err
		}

		res.Sent += len(batch)
		reply = &r
		s.logArchive(s.archive().Events(ob.InstallID, batch, r.State, time.Now()))

		if r.AckedSeq <= acked {
			s.Log.Printf("the server did not move acked_seq past %d; some events are not accepted yet", acked)
			gapErr = fmt.Errorf("%w: server acked through %d, pending events remain through %d", ErrSequenceGap, r.AckedSeq, batch[len(batch)-1].Seq)

			break
		}

		acked = r.AckedSeq
	}

	saveAck := func(seq int64) error {
		res.Acked = seq
		err := s.Store.UpdateState(func(st *config.State) { st.Acked[ob.InstallID] = seq })
		if err != nil {
			s.clearStateETags()
		}
		return err
	}
	if reply != nil {
		if err := saveAck(reply.AckedSeq); err != nil {
			return res, errors.Join(gapErr, err)
		}
	}
	benchChanged, benchErr := s.sendBench(ctx, officer, ob)
	if reply == nil || benchChanged || benchErr != nil {
		s.ensureDataFileForConditional(source)
		r, err := s.API.State(ctx, ob.InstallID, ob.AddonVersion)
		if err != nil {
			return res, errors.Join(gapErr, benchErr, err)
		}
		if r.NotModified {
			res.Acked = acked
			return res, errors.Join(gapErr, benchErr)
		}
		if reply == nil || r.AckedSeq > res.Acked {
			if err := saveAck(r.AckedSeq); err != nil {
				return res, errors.Join(gapErr, benchErr, err)
			}
		}
		reply = &r
	}

	res.Wrote, err = s.writeState(*reply, source)
	if err != nil {
		s.clearStateETags()
	}

	return res, errors.Join(gapErr, benchErr, err)
}

// RefreshState reads the state for this token and writes Data.lua. It is for a
// PC that has no SavedVariables file yet.
func (s *Syncer) RefreshState(ctx context.Context) (Result, error) {
	s.ensureDataFileForConditional(stateSource{})
	r, err := s.API.State(ctx, "", "")

	if err != nil {
		return Result{}, err
	}

	if r.NotModified {
		return Result{}, nil
	}

	res := Result{Acked: r.AckedSeq}
	res.Wrote, err = s.writeState(r, stateSource{})
	if err != nil {
		s.clearStateETags()
	}

	return res, err
}

func (s *Syncer) clearStateETags() {
	if c, ok := s.API.(interface{ ClearStateETags() }); ok {
		c.ClearStateETags()
	}
}

// written holds the size and mtime of each Data.lua that an uploader wrote. A syncer lives for one
// run, but the API client and its state ETags live longer, so this must outlive the syncer.
var written sync.Map // Data.lua path -> fileSig

// All accounts share one Data.lua. Only the request that wrote it can reuse its ETag.
type stateSource struct {
	installID, addonVersion string
}

type fileSig struct {
	source stateSource
	mod    int64
	size   int64
}

func dataSig(path string, source stateSource) (fileSig, bool) {
	info, err := os.Stat(path)
	if err != nil {
		return fileSig{}, false
	}

	return fileSig{source, info.ModTime().UnixNano(), info.Size()}, true
}

// ensureDataFileForConditional drops the state ETags when Data.lua is not the file that was last
// written. The server would answer 304 and the stale or missing file would stay.
func (s *Syncer) ensureDataFileForConditional(source stateSource) {
	path := filepath.Join(s.AddonDir, "Data.lua")
	sig, ok := dataSig(path, source)

	if last, had := written.Load(path); !ok || !had || last != sig {
		s.clearStateETags()
	}
}

// archive is the local archive in the config folder (loot policy rule 24).
func (s *Syncer) archive() Archive {
	return Archive{Dir: filepath.Join(s.Store.Dir, "archive")}
}

// logArchive logs a failed archive write. The upload goes on: D1 is the
// official record. The records come again with each state, so a later run
// adds them; the events of a failed write are only in D1 and in the addon.
func (s *Syncer) logArchive(err error) {
	if err != nil {
		s.Log.Printf("the local archive was not updated: %v", err)
	}
}

func (s *Syncer) writeState(r api.SyncReply, source stateSource) (bool, error) {
	s.logArchive(s.archive().Records(r.State, time.Now()))
	text, err := renderOfficerData(r.State, s.Store.LoadState())

	if err != nil {
		return false, err
	}

	wrote, err := WriteData(s.AddonDir, text)

	if errors.Is(err, ErrNoAddon) {
		s.Log.Printf("Data.lua not written: the addon folder is missing")
	}

	if err == nil {
		path := filepath.Join(s.AddonDir, "Data.lua")

		if sig, ok := dataSig(path, source); ok {
			written.Store(path, sig)
		}
	}

	return wrote, err
}
