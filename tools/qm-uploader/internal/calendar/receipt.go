package calendar

import (
	"bytes"
	"encoding/json"
	"errors"
	"regexp"
	"time"
	"unicode/utf8"

	"tigerteam.gg/qm-uploader/internal/lua"
)

// Outcomes of a command.
const (
	// Applied: the server ran the command, or returned the first result of this command.
	Applied = "applied"
	// Refused: the server named a reason and nothing changed.
	Refused = "refused"
	// Unconfirmed: the outcome is not known and no later attempt can prove it.
	Unconfirmed = "unconfirmed"
)

// Receipt is what the installer knows about one command of one game account. An empty Outcome is an
// attempt that has no outcome yet. The record is written before the request leaves.
type Receipt struct {
	Op       string `json:"op,omitempty"`
	Subject  string `json:"subject,omitempty"`
	Digest   string `json:"digest,omitempty"`
	Outcome  string `json:"outcome,omitempty"`
	Reason   string `json:"reason,omitempty"`
	Message  string `json:"message,omitempty"`
	Result   string `json:"result,omitempty"`
	EventID  string `json:"event_id,omitempty"`
	Attempts int    `json:"attempts,omitempty"`
	// Failures counts the attempts of this command that had no outcome, and RetryAt is the time of the next one.
	// The delay of one row grows with its own failures and never holds back another row.
	Failures int       `json:"failures,omitempty"`
	RetryAt  time.Time `json:"retry_at,omitzero"`
	// FirstAt is the time of the first attempt. A command that is still open RetryHorizon later is never sent again.
	FirstAt time.Time `json:"first_at,omitzero"`
	At      time.Time `json:"at,omitzero"`
}

// Key is the key of a receipt in the private state: the install of the save and the command id.
func Key(install, id string) string { return install + "\t" + id }

// Reply is the answer of the server to one command.
type Reply struct {
	Outcome string `json:"outcome"`
	Reason  string `json:"reason"`
	Message string `json:"message"`
	EventID string `json:"event_id"`
	Result  string `json:"result"`
}

var (
	reasonPattern = regexp.MustCompile(`^[a-z_]{0,40}$`)
	errReply      = errors.New("the server sent a calendar reply that is not valid")
)

// ParseReply checks the answer of the server. The message is text for the game, so it holds only doubled "|" signs.
func ParseReply(data []byte) (Reply, error) {
	var reply Reply
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&reply); err != nil || decoder.More() {
		return Reply{}, errReply
	}
	if (reply.Outcome != Applied && reply.Outcome != Refused) || !reasonPattern.MatchString(reply.Reason) || !reasonPattern.MatchString(reply.Result) ||
		(reply.Outcome == Refused && reply.Reason == "") || !gameText(reply.Message, 800) || (reply.EventID != "" && !eventID.MatchString(reply.EventID)) {
		return Reply{}, errReply
	}
	return reply, nil
}

// gameText accepts a text that holds only doubled "|" signs and no control character.
func gameText(text string, maxBytes int) bool {
	if len(text) > maxBytes || !utf8.ValidString(text) {
		return false
	}
	return lua.SafeWowString(text, false)
}
