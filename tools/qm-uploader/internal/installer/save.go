package installer

import (
	"crypto/sha256"
	"sync"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/diagnostics"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/membercraft"
	"tigerteam.gg/qm-uploader/internal/orders"
)

const (
	saveVariable  = "TigerQuartermasterDB"
	maxPooledSave = 2 << 20
)

var saveBufPool = sync.Pool{}

// save is what one pass took from one stable save: the work orders, the calendar, the craft observations and the
// diagnostic reports. They come from one read and one walk of the file, and the bytes are dropped after it. Each
// reader keeps its own error, as it did when it read the file on its own.
type save struct {
	stamp config.FileSignature
	read  installRead
	// source and reports are set when parsed is. A save whose content is already known is read without a walk, until
	// a reader needs these two.
	parsed    bool
	source    membercraft.Source
	sourceErr error
	reports   []api.DiagnosticReport
}

// load returns what this pass knows of a stable save, and reads the file only when it knows less than the caller needs.
// A save whose content hash is the one of the last pass keeps its work orders and calendar, so a pass that nothing
// changed in reads and hashes the file and does not walk it. A cached result is used only while the file still has the
// stamp.
func (w *watcher) load(path string, stamp config.FileSignature, parse bool) (*save, error) {
	if s := w.saves[path]; s != nil && s.stamp == stamp && (s.parsed || !parse) {
		if current, ok := sourceSignature(path); !ok || current != stamp {
			return nil, errSaveChanged
		}
		return s, nil
	}
	if !parse {
		if prior, known := w.installSeen[path]; known {
			digest, err := hashSave(path, stamp, nil)
			if err != nil {
				return nil, err
			}
			if digest == prior.digest {
				s := &save{stamp: stamp, read: prior}
				if w.saves == nil {
					w.saves = map[string]*save{}
				}
				w.saves[path] = s
				return s, nil
			}
		}
	}
	var pooled []byte
	if p, ok := saveBufPool.Get().(*[]byte); ok {
		pooled = *p
	}
	raw, err := readSaveInto(path, stamp, pooled)
	if err != nil {
		if cap(pooled) > 0 && cap(pooled) <= maxPooledSave {
			b := pooled[:0]
			saveBufPool.Put(&b)
		}
		return nil, err
	}
	defer func() {
		if cap(raw) > 0 && cap(raw) <= maxPooledSave {
			b := raw[:0]
			saveBufPool.Put(&b)
		}
	}()
	s := &save{stamp: stamp, read: installRead{digest: sha256.Sum256(raw)}}
	prior, known := w.installSeen[path]
	same := known && prior.digest == s.read.digest
	if same {
		s.read = prior
	}
	if !same || parse {
		root, err := lua.Root(raw, saveVariable)
		switch {
		case err != nil:
			if !same {
				s.read.err, s.read.calendarErr = err, err
			}
			s.sourceErr = err
		default:
			if !same {
				s.read.outbox, s.read.err = orders.Decode(root)
				s.read.feeds = append(lockoutCommands(root), feedCommands(root)...)
				s.read.calendar, s.read.calendarErr = calendar.Decode(root)
			}
			s.source, s.sourceErr = membercraft.Decode(root)
			s.reports = diagnostics.Decode(root)
		}
		s.parsed = true
	}
	if w.saves == nil {
		w.saves = map[string]*save{}
	}
	w.saves[path] = s
	return s, nil
}

// source is the craft observations of a stable save. A read error is the error of the file, a parse error is the error
// of the content.
func (w *watcher) source(path string, stamp config.FileSignature) (membercraft.Source, error) {
	s, err := w.load(path, stamp, true)
	if err != nil {
		return membercraft.Source{}, err
	}
	return s.source, s.sourceErr
}

// reports gives the diagnostics reporter the reports of the saves that this pass already read. A save that is not
// stable with the stamp that the reporter took is not read: the reporter forgets it and asks again on the next pass.
func (w *watcher) reports(stable map[string]config.FileSignature) func(string, int64, int64) ([]api.DiagnosticReport, bool) {
	return func(path string, size, modNS int64) ([]api.DiagnosticReport, bool) {
		stamp, ok := stable[path]
		if !ok || stamp.Size != size || stamp.MTimeNS != modNS {
			return nil, false
		}
		s, err := w.load(path, stamp, true)
		if err != nil {
			return nil, false
		}
		return s.reports, true
	}
}

// endPass drops what the pass took from the saves.
func (w *watcher) endPass() {
	w.saves = nil
	w.bound = nil
}
