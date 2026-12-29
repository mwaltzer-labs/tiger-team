#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/../.."
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
trap 'exit 1' HUP INT TERM

cat > "$scratch/bridge-main.go" <<'GO'
package main

import (
	"encoding/json"
    "context"
    "io"
    "strings"
	"fmt"
	"os"

	"tigerteam.gg/qm-uploader/internal/syncer"
    "tigerteam.gg/qm-uploader/internal/api"
    "tigerteam.gg/qm-uploader/internal/config"
    "tigerteam.gg/qm-uploader/internal/installer"
)

func check(err error) {
	if err != nil {
		panic(err)
	}
}

func main() {
    if os.Args[1] == "member-sync" {
        store := &config.Store{Dir: os.Args[2]}
        secret, err := io.ReadAll(os.Stdin)
        check(err)
        key := strings.TrimSpace(string(secret))
        saved, _ := store.LoadInstaller()
        if saved.UpdateKey != key {
            check(store.SaveInstaller(config.InstallerConfig{UpdateKey: key, WoWPath: os.Args[3]}))
        }
        i := installer.Installer{Store: store, NewClient: func(token string) (*api.Client, error) {
            return api.New(os.Args[4], token, "round-trip")
        }}
        check(i.Sync(context.Background()))
        return
    }
	raw, err := os.ReadFile(os.Args[2])
	check(err)

	if os.Args[1] == "parse" {
		outbox, err := syncer.ParseOutbox(raw)
		check(err)
		if outbox.Skipped != 0 || len(outbox.Events) != 6 {
			panic("Expected five craft events, one roster scan and zero skipped events")
		}
		events := make([]json.RawMessage, len(outbox.Events))
		for i, event := range outbox.Events {
			events[i] = event.Raw
		}
		check(json.NewEncoder(os.Stdout).Encode(map[string]any{"install_id": outbox.InstallID, "events": events}))
		return
	}

	text, err := syncer.RenderData(raw, nil)
	check(err)
	check(os.WriteFile(os.Args[3], text, 0600))

	var state map[string]json.RawMessage
	check(json.Unmarshal(raw, &state))
	if crafts, present := state["crafts"]; present {
		delete(state, "crafts")
		base, err := json.Marshal(state)
		check(err)
		baseLua, err := syncer.RenderData(base, nil)
		check(err)

		luaBytes := len(text) - len(baseLua)
		if len(crafts) > 256*1024 || luaBytes > 512*1024 {
			panic("Craft state exceeds the JSON or Lua budget")
		}
		fmt.Printf("%s: %d craft JSON bytes, %d craft Lua bytes\n", os.Args[2], len(crafts), luaBytes)
	}
}
GO

printf '{"Replace":{"cmd/qm-installer/main.go":"%s"}}\n' "$scratch/bridge-main.go" > "$scratch/overlay.json"
(
    cd tools/qm-uploader
    go build -overlay="$scratch/overlay.json" -buildvcs=false -o "$scratch/craft-bridge" ./cmd/qm-installer
)
lua addon/test/client.test.lua addon/TigerQuartermaster write-craft-fixture "$scratch/SavedVariables.lua"
"$scratch/craft-bridge" parse "$scratch/SavedVariables.lua" > "$scratch/upload.json"

node --input-type=module - "$scratch" <<'JS'
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { prepareAddonRequest } from "./apps/bot/src/addon-api.ts";
import { guildCraftsTool } from "./apps/bot/src/cartridges/guild-crafts/runtime.ts";
import { boundTool } from "./apps/bot/test/bound-tools.ts";
import { runPreparedAddon } from "./apps/bot/test/run-effect.ts";
import { openFixture, seedCraftBooks, UPLOAD } from "./apps/bot/test/core/addon-fixture.ts";

const directory = process.argv[2];
const now = new Date(1795651500 * 1000).toISOString();
const f = await openFixture();

try {
  const issued = await f.data.issueLinkCode("officer", now);

  assert.equal(issued.outcome, "ok");
  const linked = await f.data.redeemLinkCode(issued.code, "Craft fixture", now);

  assert.equal(linked.outcome, "ok");
  const syncEnv = {
    DB: f.d1,
    JOBS: { send() { assert.fail("Craft uploads cannot queue a loot job"); } },
    DISCORD_OFFICERS_CHANNEL_ID: "500000000000000001",
    DISCORD_RAID_CHANNEL_ID: "500000000000000002",
  };
  const response = await runPreparedAddon(syncEnv, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/sync", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + linked.token },
    body: await readFile(directory + "/upload.json", "utf8"),
  }), syncEnv, now));

  assert.equal(response?.status, 200);
  const reply = await response.json();

  assert.equal(reply.acked_seq, 6);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events WHERE valid = 1 AND raid_id IS NULL AND kind = 'crafts'"), 5);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events WHERE valid = 1 AND raid_id IS NULL AND kind = 'guild_roster'"), 1);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM guild_roster_events WHERE outcome = 'incomplete'"), 1);
  const scan = JSON.parse(f.rows("SELECT payload FROM addon_events WHERE kind = 'guild_roster'")[0].payload);

  assert.deepEqual([scan.names, scan.levels], [["Alder", "Birch", "Blair", "Oak"], [52, 0, 60, 58]]);
  assert.equal(reply.state.crafts.complete, true);
  const lookup = JSON.parse(await boundTool(f.d1, guildCraftsTool("plain", now)).run('{"query":"item:14046"}'));

  assert.deepEqual(lookup.matches.map(row => [row.character, row.recipe_name, row.skill, row.max_skill]),
    [["Alder Stone", "Stitch Runecloth Bag", 275, 300]]);
  await writeFile(directory + "/state.json", JSON.stringify(reply.state));
  console.log("PASS Go outbox reaches the sync API and Discord guild_crafts");
} finally {
  f.database.close();
}

for (const [name, overlap] of [["25k-shared", true], ["25k-low-overlap", false]]) {
  const scale = await openFixture();

  try {
    seedCraftBooks(scale, 100, 250, overlap);
    assert.equal(scale.count("SELECT COUNT(*) AS n FROM addon_learned_recipes"), 25000);
    const device = await scale.device("officer");
    const state = await scale.data.state(device.id, UPLOAD);
    const books = state.crafts.rows.filter(row => row[9] !== "-");

    assert.equal(state.crafts.complete, overlap);
    assert.ok(overlap ? books.length === 100 : books.length > 0 && books.length < 100);
    assert.ok(books.every(row => row[9].split(",").length === 250));
    await writeFile(directory + "/" + name + ".json", JSON.stringify(state));
    console.log(name + " retains " + books.length + " complete books");
  } finally {
    scale.database.close();
  }
}
JS

"$scratch/craft-bridge" render "$scratch/state.json" "$scratch/Data.lua"
lua addon/test/client.test.lua addon/TigerQuartermaster read-craft-fixture "$scratch/Data.lua"

for fixture in 25k-shared 25k-low-overlap; do
    "$scratch/craft-bridge" render "$scratch/$fixture.json" "$scratch/$fixture.lua"
done

for pc in owner reader; do
    mkdir -p "$scratch/$pc/Interface/AddOns/TigerQuartermaster"
done
owner_save="$scratch/owner/WTF/Account/Owner/SavedVariables/TigerQuartermaster.lua"
mkdir -p "$(dirname "$owner_save")"
lua addon/test/client.test.lua addon/TigerQuartermaster write-member-craft-fixture "$owner_save"

node --input-type=module - "$scratch" "$owner_save" <<'JS'
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { prepareAddonRequest } from "./apps/bot/src/addon-api.ts";
import { guildCraftsTool } from "./apps/bot/src/cartridges/guild-crafts/runtime.ts";
import { boundTool } from "./apps/bot/test/bound-tools.ts";
import { runPreparedAddon } from "./apps/bot/test/run-effect.ts";
import { openFixture } from "./apps/bot/test/core/addon-fixture.ts";

const [directory, ownerSave] = process.argv.slice(2);
const now = new Date(1795651500 * 1000).toISOString();
const f = await openFixture();
const owner = await f.memberInstall("m1", "Owner PC");
const reader = await f.memberInstall("m2", "Reader PC");
const output = pc => directory + "/" + pc + "/Interface/AddOns/TigerQuartermaster/CraftsData.lua";
const readerSave = directory + "/reader-saved.lua";
const messages = [];
let fixtureError;
const env = {
  DB: f.d1,
  JOBS: { send() { assert.fail("Member craft sync cannot queue a loot job"); } },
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
    // The member sync also asks for boss strategies, the guild calendar and the loot ledger. They are not part of this test,
    // and the sync ignores a failed fetch of each.
    if (req.method === "GET" && (path === "/api/addon/strategies" || path === "/api/addon/calendar" || path === "/api/addon/ledger")) {
      res.writeHead(503, { "Content-Type": "application/json" }).end('{"error":"retryable"}');
      return;
    }
    const craft = req.method === "POST" && path === "/api/addon/crafts/sync";
    const ownership = req.method === "POST" && path === "/api/addon/orders/owner";
    const orders = req.method === "GET" && ["/api/addon/orders/lists", "/api/addon/orders/available", "/api/addon/orders/mine", "/api/addon/orders/requested"].includes(path);
    assert.ok(craft || ownership || orders, `Unexpected request: ${req.method} ${path}`);
    const chunks = [];

    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    const response = await runPreparedAddon(env, prepareAddonRequest(new Request("https://tigerteam.gg" + req.url, {
      method: req.method, headers: new Headers(Object.entries(req.headers)), body: body || undefined,
    }), env, now));

    assert.equal(response?.status, 200);
    const payload = await response.json();

    if (craft) messages.push({ request: JSON.parse(body), reply: payload });
    res.writeHead(response.status, { "Content-Type": "application/json" }).end(JSON.stringify(payload));
  } catch (err) {
    fixtureError ??= err;
    res.writeHead(500).end();
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");

async function sync(pc, login) {
  const child = spawn(directory + "/craft-bridge", [
    "member-sync", directory + "/" + pc + "-config", directory + "/" + pc,
    "http://127.0.0.1:" + server.address().port,
  ], { stdio: ["pipe", "inherit", "inherit"] });

  child.stdin.end(login.update_key);
  const [code] = await once(child, "close");

  assert.ifError(fixtureError);
  assert.equal(code, 0, pc + " Go sync");
  return messages.at(-1);
}

function lua(...args) {
  execFileSync("lua", ["addon/test/client.test.lua", "addon/TigerQuartermaster", ...args], { stdio: "inherit" });
}

async function search() {
  const reply = JSON.parse(await boundTool(f.d1, guildCraftsTool("plain", now)).run('{"query":"item:14046"}'));

  return reply.matches
    .map(row => [row.character, row.recipe_name, row.skill, row.max_skill]);
}

try {
  const sent = await sync("owner", owner);

  assert.equal(sent.reply.changed, true);
  assert.ok(sent.request.operations.some(op => op.op === "book"));
  assert.ok(sent.request.operations.every(op => op.character === "Alder" &&
    !("kind" in op || "seq" in op || "at" in op || "source" in op || "payload_bytes" in op)));
  assert.ok(sent.reply.results.every(result => result.status === "applied"));
  assert.deepEqual(await search(), [["Alder Stone", "Stitch Runecloth Bag", 275, 300]]);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events"), 0);
  console.log("PASS a member's real SavedVariables reach Discord through Go and the member craft route");

  const received = await sync("reader", reader);

  assert.deepEqual(received.request.operations, []);
  assert.equal(received.reply.changed, true);
  lua("read-member-craft-fixture", output("reader"), readerSave);

  const before = await stat(output("owner"), { bigint: true });
  const idle = await sync("owner", owner);

  assert.deepEqual(idle.request.operations, []);
  assert.equal(idle.request.known_etag, sent.reply.etag);
  assert.equal(idle.reply.changed, false);
  assert.equal(Object.hasOwn(idle.reply, "crafts"), false);
  assert.equal((await stat(output("owner"), { bigint: true })).mtimeNs, before.mtimeNs);
  console.log("PASS the second sync sends zero operations and leaves CraftsData.lua unchanged");

  lua("withdraw-member-craft-fixture", ownerSave);
  const withdrawn = await sync("owner", owner);

  assert.ok(withdrawn.request.operations.length > 0);
  assert.ok(withdrawn.request.operations.every(op => op.op === "remove" && op.character === "Alder"));
  assert.ok(withdrawn.reply.results.every(result => result.status === "applied"));
  assert.deepEqual(await search(), []);
  await sync("reader", reader);
  lua("read-member-withdrawal", output("reader"), readerSave);
  assert.equal(f.count("SELECT COUNT(*) AS n FROM addon_events"), 0);
} finally {
  server.close();
  await once(server, "close");
  f.database.close();
}
JS
