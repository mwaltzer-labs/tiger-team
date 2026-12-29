#!/usr/bin/env sh
# The worn gear end to end: the addon on a fake client saves the scan -> the Go installer reads it and posts it ->
# the bot route keeps it -> the member_gear tool answers. Then a changed scan goes the same way.
set -eu
cd "$(dirname "$0")/../.."
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
trap 'exit 1' HUP INT TERM

cat > "$scratch/bridge-main.go" <<'GO'
package main

import (
	"context"
	"io"
	"os"
	"strings"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/installer"
)

func check(err error) {
	if err != nil {
		panic(err)
	}
}

// member-sync <config dir> <WoW dir> <server URL>, with the update key on stdin: one pass of the member installer.
func main() {
	store := &config.Store{Dir: os.Args[1]}
	secret, err := io.ReadAll(os.Stdin)
	check(err)
	key := strings.TrimSpace(string(secret))
	saved, _ := store.LoadInstaller()
	if saved.UpdateKey != key {
		check(store.SaveInstaller(config.InstallerConfig{UpdateKey: key, WoWPath: os.Args[2]}))
	}
	i := installer.Installer{Store: store, NewClient: func(token string) (*api.Client, error) {
		return api.New(os.Args[3], token, "gear-round-trip")
	}}
	check(i.Sync(context.Background()))
}
GO

printf '{"Replace":{"cmd/qm-installer/main.go":"%s"}}\n' "$scratch/bridge-main.go" > "$scratch/overlay.json"
(
    cd tools/qm-uploader
    go build -overlay="$scratch/overlay.json" -buildvcs=false -o "$scratch/gear-bridge" ./cmd/qm-installer
)

mkdir -p "$scratch/pc/Interface/AddOns/TigerQuartermaster"
save="$scratch/pc/WTF/Account/Owner/SavedVariables/TigerQuartermaster.lua"
mkdir -p "$(dirname "$save")"
lua addon/test/client.test.lua addon/TigerQuartermaster write-gear-fixture "$save"

node --input-type=module - "$scratch" "$save" <<'JS'
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { prepareAddonRequest } from "./apps/bot/src/addon-api.ts";
import { memberGearTool } from "./apps/bot/src/cartridges/member-gear/runtime.ts";
import { boundTool } from "./apps/bot/test/bound-tools.ts";
import { runPreparedAddon } from "./apps/bot/test/run-effect.ts";
import { openFixture } from "./apps/bot/test/core/addon-fixture.ts";

const [directory, save] = process.argv.slice(2);
const now = new Date(1795651500 * 1000).toISOString();
const f = await openFixture();
const owner = await f.memberInstall("m1", "Owner PC");
const gearRequests = [];
let fixtureError;
const env = {
  DB: f.d1,
  JOBS: { send() { assert.fail("Gear sync cannot queue a loot job"); } },
  DISCORD_OFFICERS_CHANNEL_ID: "500000000000000001",
  DISCORD_RAID_CHANNEL_ID: "500000000000000002",
};
const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, "https://tigerteam.gg").pathname;
    // Older servers do not expose the sync bundle yet; 404 falls back to the individual routes.
    if (req.method === "GET" && path === "/api/addon/sync-bundle") {
      res.writeHead(404, { "Content-Type": "application/json" }).end('{"error":"not_found"}');
      return;
    }
    // The member sync also asks for boss strategies, the guild calendar and the loot lists. They are not part of this test.
    if (req.method === "GET" && ["/api/addon/strategies", "/api/addon/calendar", "/api/addon/ledger"].includes(path)) {
      res.writeHead(503, { "Content-Type": "application/json" }).end('{"error":"retryable"}');
      return;
    }
    const known = ["/api/addon/gear/sync", "/api/addon/talents/sync", "/api/addon/crafts/sync", "/api/addon/orders/owner",
      "/api/addon/orders/lists", "/api/addon/orders/available", "/api/addon/orders/mine", "/api/addon/orders/requested"];
    assert.ok(known.includes(path), `Unexpected request: ${req.method} ${path}`);
    const chunks = [];

    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const response = await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg" + req.url, {
      method: req.method, headers: new Headers(Object.entries(req.headers)), body: body.length > 0 ? body : undefined,
    }), env, now));

    assert.equal(response?.status, 200);
    const payload = await response.json();

    if (path === "/api/addon/gear/sync") {
      const text = req.headers["content-encoding"] === "gzip" ? execFileSync("gzip", ["-dc"], { input: body }).toString("utf8") : body.toString("utf8");

      gearRequests.push({ request: JSON.parse(text), reply: payload });
    }
    res.writeHead(response.status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
  } catch (err) {
    fixtureError ??= err;
    res.writeHead(500).end();
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");

async function sync() {
  const child = spawn(directory + "/gear-bridge", [directory + "/config", directory + "/pc", "http://127.0.0.1:" + server.address().port], { stdio: ["pipe", "inherit", "inherit"] });

  child.stdin.end(owner.update_key);
  const [code] = await once(child, "close");

  assert.ifError(fixtureError);
  assert.equal(code, 0, "Go sync");
}

async function ask(character) {
  return JSON.parse(await boundTool(f.d1, memberGearTool("plain", now)).run(JSON.stringify({ character })));
}

try {
  await sync();
  assert.equal(gearRequests.length, 1, "one gear request");
  const [{ request, reply }] = gearRequests;

  assert.equal(request.observations.length, 1);
  assert.deepEqual(reply.results, [{ index: 0, status: "applied" }]);
  const first = request.observations[0];

  assert.equal(first.character, "Alder");
  assert.deepEqual(first.rows.map(row => [row.slot, row.can_enchant, row.missing_enchant, row.enchant_id]), [
    [1, true, true, 0], [2, false, false, 0], [5, true, false, 1891], [9, true, false, 77], [10, true, true, 0], [17, true, true, 0],
  ]);
  assert.deepEqual(first.rows.map(row => row.equip_loc), [undefined, undefined, undefined, undefined, undefined, "INVTYPE_SHIELD"], "the shield keeps its equip location");
  assert.ok(first.rows.every(row => row.enchant_name === null), "the fake client gives no enchant names");
  let answer = await ask("Alder Stone");

  assert.deepEqual(answer.missingEnchants.map(row => row.slot), ["Head", "Hands", "Off hand"]);
  assert.deepEqual(answer.missingEnchants.map(row => row.craftQueries), [[], ["Enchant Gloves"], ["Enchant Shield"]], "a shield gets the shield recipe only");
  assert.equal(answer.items.length, 6);
  assert.equal(answer.scanned, true);
  assert.equal(answer.gearChangedAt, new Date(first.scanned_at * 1000).toISOString());
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events"), 0);
  console.log("PASS the saved gear of the addon reaches the member_gear tool through Go and the gear route");

  await sync();
  assert.equal(gearRequests.length, 1, "an unchanged scan is not sent again");
  console.log("PASS the second sync sends no gear");

  execFileSync("lua", ["addon/test/client.test.lua", "addon/TigerQuartermaster", "change-gear-fixture", save], { stdio: "inherit" });
  await sync();
  assert.equal(gearRequests.length, 2, "the changed scan is sent");
  assert.deepEqual(gearRequests[1].reply.results, [{ index: 0, status: "applied" }]);
  assert.ok(gearRequests[1].request.observations[0].scanned_at > first.scanned_at);
  answer = await ask("Alder Stone");
  assert.deepEqual(answer.missingEnchants.map(row => row.slot), ["Off hand"], "the head has an enchant and the gloves are off; the shield has none");
  assert.deepEqual(answer.items.map(row => row.slot), ["Head", "Neck", "Chest", "Wrist", "Off hand"]);
  console.log("PASS a changed scan replaces the saved one");

  assert.deepEqual(await ask("Birch Vale"), { character: "Birch Vale", main: "Birch Vale", class: "warrior", spec: "arms", scanned: false, note: "No gear scan yet. They need the current addon and the Tiger app, then log out or type /reload once, so the game writes the file." });
  console.log("PASS a character with no scan says so");
} finally {
  server.close();
  await once(server, "close");
  f.database.close();
}
JS
