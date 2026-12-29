package installer

import (
	"encoding/json"
	"slices"

	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/membercraft"
)

const lockoutPath = "/api/addon/lockouts"

type instanceLock struct {
	Instance   string   `json:"instance_name"`
	ID         any      `json:"lockout_id"`
	Reset      int64    `json:"reset_at"`
	MaxPlayers int64    `json:"max_players"`
	Kills      []string `json:"killed_bosses"`
}

func lockList(value lua.Span) ([]lua.Span, bool) {
	fields := value.Fields()
	if !value.IsTable() || len(fields) > 100 {
		return nil, false
	}
	list := lua.SortedEntries(fields)
	return list, len(list) == len(fields)
}

func sharedInstances(value lua.Span) ([]instanceLock, bool) {
	rows, ok := lockList(value)
	if !ok {
		return nil, false
	}
	locks := make([]instanceLock, 0, len(rows))
	for _, entry := range rows {
		row := entry.Fields()
		name, _ := row["instance_name"].String()
		reset, _ := row["reset_at"].Integer()
		size, _ := row["max_players"].Integer()
		bosses, valid := lockList(row["killed_bosses"])
		if !valid || !lua.RaidName(name) || reset < 1 || reset > calendar.MaxSeq || size < 1 || size > 100 {
			return nil, false
		}
		lock := instanceLock{Instance: name, Reset: reset, MaxPlayers: size, Kills: make([]string, 0, len(bosses))}
		if id, ok := row["lockout_id"].Integer(); ok && id > 0 && id <= calendar.MaxSeq {
			lock.ID = id
		} else if id, ok := row["lockout_id"].String(); ok && lua.RaidName(id) {
			lock.ID = id
		} else {
			return nil, false
		}
		for _, boss := range bosses {
			name, _ := boss.String()
			if !lua.RaidName(name) {
				return nil, false
			}
			lock.Kills = append(lock.Kills, name)
		}
		locks = append(locks, lock)
	}
	return locks, true
}

// A snapshot replaces the previous one for this character. The last saved choice wins.
func lockoutCommands(root map[any]lua.Span) []feedCommand {
	table := root["lockouts"].Fields()
	version, _ := table["v"].Integer()
	binding, _ := table["binding_id"].String()
	queue := table["queue"].Fields()
	if version != 1 || binding == "" || len(queue) > calendar.MaxQueue {
		return nil
	}
	members := membercraft.ReadGuildMembership(root["guild_sync"])
	var withdrawals, shares []feedCommand
	seen := map[string]bool{}
	for _, entry := range slices.Backward(lua.SortedEntries(queue)) {
		row := entry.Fields()
		name, _ := row["character_name"].String()
		if !lua.RaidName(name) || seen[name] {
			continue
		}
		seen[name] = true
		shared := row["shared"].IsTrue()
		owner, member := members.Character(name, row["realm"])
		if owner == "" || (shared && !member) {
			continue
		}
		locks := []instanceLock{}
		if shared {
			var ok bool
			locks, ok = sharedInstances(row["lockouts"])
			if !ok {
				continue
			}
		} else if !row["shared"].IsFalse() {
			continue
		}
		body, _ := json.Marshal(map[string]any{"character_name": name, "shared": shared, "lockouts": locks})
		if len(body) > 32<<10 {
			continue
		}
		cmd := feedCommand{id: "lockout:" + keyID(name), binding: binding, path: lockoutPath, body: body}
		if shared {
			cmd.shareOwner = keyID(owner)
			shares = append(shares, cmd)
			continue
		}
		if !member {
			cmd.priorShareRequired = true
			if !row["realm"].IsNil() {
				cmd.withdrawOwner = keyID(owner)
			}
		}
		withdrawals = append(withdrawals, cmd)
	}
	return append(withdrawals, shares...)
}
