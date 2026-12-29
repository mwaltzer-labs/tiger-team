package syncer

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"

	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/update"
)

// ErrNoAddon means the addon folder is not there, so Data.lua has no place to go.
var ErrNoAddon = update.ErrNoAddon

// RenderData turns the JSON state of the server into the text of Data.lua.
// Data.lua has one acked seq for each install (game account) of this PC, in
// "acked": the installs that this uploader synced, with the server's value for
// each install that the state has. Each addon reads only its own install, so
// one account never drops the events of another (addon/SYNC.md). A single
// "acked_seq" of an older server is left out for the same reason.
func RenderData(state json.RawMessage, synced map[string]int64) ([]byte, error) {
	return renderOfficerData(state, config.State{Acked: synced})
}

func renderOfficerData(state json.RawMessage, local config.State) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(state))
	dec.UseNumber()

	var value any

	if err := dec.Decode(&value); err != nil {
		return nil, fmt.Errorf("the state is not valid JSON: %w", err)
	}

	obj, ok := value.(map[string]any)

	if !ok {
		return nil, errors.New("the state is not an object")
	}

	acked := map[string]any{}

	for install, seq := range local.Acked {
		acked[install] = json.Number(fmt.Sprint(seq))
	}

	if fromServer, ok := obj["acked"].(map[string]any); ok {
		for install, seq := range fromServer {
			acked[install] = seq
		}
	}

	obj["acked"] = acked
	receipts := map[string]any{}
	for install, commands := range local.BenchReceipts {
		outcomes := map[string]any{}
		for id, receipt := range commands {
			if receipt.Outcome != "" {
				outcomes[id] = receipt.Outcome
			}
		}
		if len(outcomes) > 0 {
			receipts[install] = outcomes
		}
	}
	if len(receipts) > 0 {
		obj["bench_receipts"] = receipts
	}
	delete(obj, "acked_seq")
	delete(obj, "assignments")

	return lua.Marshal("TigerQuartermasterData", obj)
}

// WriteData replaces Data.lua in the addon folder with one atomic rename.
// It does nothing when the file already has these bytes.
func WriteData(addonDir string, text []byte) (bool, error) {
	return update.WriteAddonData(addonDir, "Data.lua", text)
}
