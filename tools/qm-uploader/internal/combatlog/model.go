// Package combatlog turns WoWCombatLog.txt into short fight recaps for the addon.
// The game blocks CombatLogGetCurrentEventInfo in the addon, so the uploader reads the log
// and writes RecapData.lua. This package has no game, network or addon dependency.
package combatlog

const (
	// Schema is the version of the recap data. The addon refuses a number that it does not know.
	Schema = 1
	// Assignment is the global that the addon reads.
	Assignment = "TigerQuartermasterRecapData"
	// MaxPulls is the number of pulls that the data keeps. The oldest pulls go first.
	MaxPulls = 40
	// MaxFile is the largest RecapData.lua that RenderRecapData writes.
	MaxFile = 512 * 1024
)

// Limits for one pull. They keep memory and file size bounded for any log.
const (
	maxPlayers     = 64
	maxAbilities   = 256
	maxDeaths      = 40
	maxActions     = 40
	maxCooldowns   = 24
	maxSustain     = 32
	maxSpikes      = 24
	maxParries     = 24
	maxEnemySpells = 64
	maxAuraTracks  = 256
	topAbilities   = 12
	topPlayers     = 15
	topRanks       = 10
	hitsPerPlayer  = 3
	trailLength    = 3
	ringLength     = 32
	nameLimit      = 40
)

// Pull results.
const (
	ResultKill    = "kill"
	ResultWipe    = "wipe"
	ResultUnknown = "unknown"
)

// Summary stays on this PC. Only the local Lua files use it.
// Pulls are sorted with the newest first.
type Summary struct {
	Schema      int    `json:"schema"`
	GeneratedAt int64  `json:"generated_at"`
	Seq         int64  `json:"seq,omitempty"`
	NextSlot    int    `json:"next_slot,omitempty"`
	Pulls       []Pull `json:"pulls"`
}

// Pull is one boss attempt. Times with a "t" are milliseconds from the start of the pull.
type Pull struct {
	Boss        string `json:"boss"`
	EncounterID int    `json:"encounter_id"`
	Difficulty  int    `json:"difficulty"`
	GroupSize   int    `json:"group_size"`
	// Result is kill, wipe or unknown. A pull that was found without ENCOUNTER_START is always unknown.
	Result string `json:"result"`
	// Inferred is true when the pull came from a gap in the combat and not from ENCOUNTER_START.
	Inferred    bool  `json:"inferred,omitempty"`
	StartedAt   int64 `json:"started_at"` // unix seconds
	DurationMS  int64 `json:"duration_ms"`
	RaidDamage  int64 `json:"raid_damage"`
	RaidHealing int64 `json:"raid_healing"`

	Deaths      []Death       `json:"deaths"`  // in the order of death
	Taken       []Ability     `json:"taken"`   // damage that players took, by ability
	Players     []PlayerTaken `json:"players"` // damage that players took, by player
	Interrupts  Actions       `json:"interrupts"`
	Dispels     Actions       `json:"dispels"` // SPELL_DISPEL and SPELL_STOLEN
	Healing     []Healer      `json:"healing"`
	Damage      []Dealer      `json:"damage"`
	Cooldowns   []Cooldown    `json:"cooldowns"`
	Sustain     []SustainUse  `json:"sustain,omitempty"`
	TankSpikes  []TankSpike   `json:"tank_spikes,omitempty"`
	CausalChain []Cause       `json:"causal_chain,omitempty"`
	Survival    []Survival    `json:"survival,omitempty"`
	Resists     []Cause       `json:"resists,omitempty"`
	Breaks      []Cause       `json:"cc_breaks,omitempty"`
	Parries     []ParryEvent  `json:"parries,omitempty"`
}

type Cause struct {
	T          int64          `json:"t"`
	Kind       string         `json:"kind"`
	Source     string         `json:"source"`
	Target     string         `json:"target"`
	Spell      string         `json:"spell"`
	Extra      string         `json:"extra,omitempty"`
	Amount     int64          `json:"amount,omitempty"`
	HealGapMS  int64          `json:"heal_gap_ms,omitempty"`
	HealerMana map[string]int `json:"healer_mana_pct,omitempty"`
}

type Survival struct {
	Name             string `json:"name"`
	Trail            []Hit  `json:"trail"`
	ExtraGroundTicks int    `json:"extra_ground_ticks"`
}

// Death is one death of a player.
type Death struct {
	T      int64  `json:"t"`
	Name   string `json:"name"`
	Spell  string `json:"spell"`  // the killing blow, or "" when no damage came before
	Source string `json:"source"` // the one who dealt it
	Amount int64  `json:"amount"`
	// Overkill is the damage above the health that was left.
	Overkill int64 `json:"overkill"`
	// Last5s is the damage that the player took in the 5 seconds before the death.
	Last5s int64 `json:"last_5s"`
	// HealGapMS is the longest gap in ms without a heal in the 5 seconds before the death.
	HealGapMS  int64          `json:"heal_gap_ms,omitempty"`
	HealerMana map[string]int `json:"healer_mana_pct,omitempty"`
	// Trail holds up to 3 events before the death, the oldest first. The last damage is the killing blow.
	Trail []Event `json:"trail"`
}

// Event is one damage or heal on a player.
type Event struct {
	T      int64  `json:"t"`
	Kind   string `json:"kind"` // damage or heal
	Spell  string `json:"spell"`
	Source string `json:"source"`
	Amount int64  `json:"amount"`
	// Over is the overkill of damage, or the overheal of a heal.
	Over int64 `json:"over"`
}

// Ability is damage that players took from one ability of one source.
type Ability struct {
	Spell   string `json:"spell"`
	Source  string `json:"source"`
	Total   int64  `json:"total"`
	Hits    int    `json:"hits"`
	Max     int64  `json:"max"`
	Targets int    `json:"targets"` // the number of players that it hit
}

// PlayerTaken is the damage that one player took and the biggest hits.
type PlayerTaken struct {
	Name  string `json:"name"`
	Taken int64  `json:"taken"`
	Hits  []Hit  `json:"hits"` // the heaviest hits, biggest first
}

// Hit is one hit on a player.
type Hit struct {
	T      int64  `json:"t"`
	Spell  string `json:"spell"`
	Source string `json:"source"`
	Amount int64  `json:"amount"`
}

// Actions counts interrupts or dispels. Events lists the first ones.
type Actions struct {
	Count        int          `json:"count"`
	By           []Count      `json:"by"`
	Events       []Action     `json:"events"`
	Missed       int          `json:"missed,omitempty"`
	MissedEvents []MissedCast `json:"missed_events,omitempty"`
	AvgDelayMS   int64        `json:"avg_delay_ms,omitempty"`
	MaxDelayMS   int64        `json:"max_delay_ms,omitempty"`
}

// MissedCast is an interruptible enemy spell cast that went through un-interrupted.
type MissedCast struct {
	T      int64  `json:"t"`
	Spell  string `json:"spell"`
	Source string `json:"source"`
}

// Count is a number for one player.
type Count struct {
	Name       string `json:"name"`
	N          int    `json:"n"`
	AvgDelayMS int64  `json:"avg_delay_ms,omitempty"`
	MaxDelayMS int64  `json:"max_delay_ms,omitempty"`
}

// Action is one interrupt or dispel.
type Action struct {
	T      int64  `json:"t"`
	Who    string `json:"who"`
	Spell  string `json:"spell"`
	Target string `json:"target"`
	// Extra is the spell that was interrupted, or the aura that was removed.
	Extra   string `json:"extra"`
	DelayMS int64  `json:"delay_ms,omitempty"`
}

// Healer is the healing of one player. Total does not include overheal.
type Healer struct {
	Name    string `json:"name"`
	Total   int64  `json:"total"`
	HPS     int64  `json:"hps"`
	OverPct int    `json:"over_pct"`
}

// Dealer is the damage of one player to enemies. Total does not include overkill.
type Dealer struct {
	Name  string `json:"name"`
	Total int64  `json:"total"`
	DPS   int64  `json:"dps"`
}

// Cooldown is a battle resurrection or a major raid cooldown.
type Cooldown struct {
	T     int64  `json:"t"`
	Who   string `json:"who"`
	Spell string `json:"spell"`
	Kind  string `json:"kind"` // bres, def, heal, util, or cd
}

// SustainUse is a mana potion or dark/demonic rune cast by a player.
type SustainUse struct {
	T     int64  `json:"t"`
	Who   string `json:"who"`
	Spell string `json:"spell"`
}

// TankSpike is a critical or crushing melee swing landed on a player.
type TankSpike struct {
	T      int64  `json:"t"`
	Target string `json:"target"`
	Source string `json:"source"`
	Amount int64  `json:"amount"`
	Kind   string `json:"kind"` // crit or crush
}

// ParryEvent is a melee attack by a player that an enemy parried (parry haste risk).
type ParryEvent struct {
	T           int64  `json:"t"`
	Who         string `json:"who"`
	Target      string `json:"target"`
	FastSwingMS int64  `json:"fast_swing_ms,omitempty"`
}
