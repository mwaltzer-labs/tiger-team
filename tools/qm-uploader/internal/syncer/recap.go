package syncer

import (
	"errors"
	"os"
	"slices"
	"time"

	"tigerteam.gg/qm-uploader/internal/combatlog"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

// RecapDataFile is the file that the recap writes in the addon folder.
const RecapDataFile = update.RecapDataFile

// Recap follows the combat log of each client and writes RecapData.lua. The member installer and the
// officer uploader both use it. The zero value is ready. It is not saved: a restart reads the end of the
// log again. It is not safe for concurrent use.
type Recap struct {
	clients map[string]*recapClient
	// newTail makes the tail of a client. Tests replace it.
	newTail func() logTail
}

// logTail is the part of combatlog.Tail that Recap uses.
type logTail interface {
	Poll(path string, now time.Time) (int, error)
	Pulls() []combatlog.Pull
}

type recapClient struct {
	// tails has one tail for each combat log file. The game starts a new file each time combat logging turns
	// on again, so the pulls of one night can be in several files.
	tails map[string]logTail
	// written is true when RecapData.lua of this client holds the pulls that the tail has.
	written bool
}

func (r *Recap) makeTail() logTail {
	if r.newTail != nil {
		return r.newTail()
	}

	return combatlog.NewTail(combatlog.Options{})
}

// Sync reads what the game added to the combat log of each client and writes RecapData.lua when a pull
// ended. The data stays on the PC. The companion prepares empty slots before the first pull.
// A client with no log gets no recap. An error never stops the pass, because the recap is optional. The caller must
// not let the error change the state of the loot upload.
func (r *Recap) Sync(clients []string, now time.Time) error {
	if r.clients == nil {
		r.clients = map[string]*recapClient{}
	}

	live := map[string]bool{}

	var failed []error

	for _, client := range clients {
		if client == "" {
			continue
		}

		live[client] = true
		if r.clients[client] == nil {
			if err := update.EnsureRecapSlots(client); err != nil {
				if !errors.Is(err, os.ErrNotExist) {
					failed = append(failed, err)
				}
				continue
			}
			r.clients[client] = &recapClient{tails: map[string]logTail{}}
		}
		paths := wow.CombatLogPaths(client)

		if len(paths) == 0 {
			continue
		}

		rc := r.clients[client]

		for path := range rc.tails {
			if !slices.Contains(paths, path) {
				delete(rc.tails, path)
			}
		}

		// Oldest first, so a pull that two files show keeps the older file.
		var pulls []combatlog.Pull

		for _, path := range slices.Backward(paths) {
			tail := rc.tails[path]

			if tail == nil {
				tail = r.makeTail()
				rc.tails[path] = tail
			}

			// A poll can return new pulls and an error together, so the pulls count first.
			added, err := tail.Poll(path, now)

			if added > 0 {
				rc.written = false
			}

			if err != nil {
				failed = append(failed, err)
			}

			pulls = appendNewPulls(pulls, tail.Pulls())
		}

		// A log that fails does not stop the others: the pulls that were read are written, and the error is still returned.
		if rc.written || len(pulls) == 0 {
			continue
		}

		err := update.PublishRecaps(client, combatlog.NewSummary(pulls, now))

		switch {
		case err == nil:
			rc.written = true
		case !errors.Is(err, update.ErrNoAddon):
			failed = append(failed, err)
		}
	}

	for client := range r.clients {
		if !live[client] {
			delete(r.clients, client)
		}
	}

	return errors.Join(failed...)
}

// appendNewPulls adds the pulls of one log to the list. A pull that the list already has is skipped.
func appendNewPulls(list, more []combatlog.Pull) []combatlog.Pull {
	for _, pull := range more {
		if !slices.ContainsFunc(list, pull.Same) {
			list = append(list, pull)
		}
	}

	return list
}
