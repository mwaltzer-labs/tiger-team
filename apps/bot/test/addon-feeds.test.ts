import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { CREDITED_MINUTES } from "@tiger/core/quartermaster";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { pruneBotHistory } from "../src/bot-history.ts";
import { prepareAddonRequest } from "../src/addon-api.ts";
import { stageAuctionSnapshot } from "../src/auction-snapshot.ts";
import { AuctionHouseOff } from "../src/cartridges/auction-house/off.ts";
import { WarcraftLogsOff } from "../src/cartridges/warcraftlogs/off.ts";
import { botOperationLayer } from "../src/operation-layer.ts";
import { processGuildRosters } from "../src/guild-roster.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { DEADLINE, EVERYONE, INSTALL_ONE, INSTALL_TWO, openFixture, roster as raidRoster, UPLOAD } from "./core/addon-fixture.ts";
import { run, runLayer } from "./run-effect.ts";
import { CODE, ENV_SECRETS } from "./warcraftlogs-fixture.ts";

const BEFORE = "2026-09-18T16:29:59.000Z";

const LOCK = "2026-09-18T16:30:00.000Z";

async function fixture(t: TestContext, mode: "live" | "off" = "live") {
  const f = await openFixture();
  const bucket = new MemoryAuctionBucket();

  const env = {
    ...ENV_SECRETS,
    BLIZZARD_CLIENT_ID: "synthetic-client", BLIZZARD_CLIENT_SECRET: "synthetic-secret",
    DB: f.d1, JOBS: { async send() {} }, AH_FILES: bucket, DISCORD_BOT_TOKEN: "fixture", FORM_SECRET: "fixture",
    DISCORD_LFG_CHANNEL_ID: "900000000000000001",
  };

  const layer = mode === "off" ? Layer.mergeAll(botOperationLayer(env), AuctionHouseOff, WarcraftLogsOff) : botOperationLayer(env);
  const posts: string[] = [];

  const transport = withDiscordGlobalLimit(async input => {
    posts.push(String(input));

    return Response.json({ id: "900000000000000002", channel_id: env.DISCORD_LFG_CHANNEL_ID });
  }, createDiscordGlobalLimit());

  const key = (await f.memberInstall("m1")).update_key;
  const other = (await f.memberInstall("m2")).update_key;

  t.after(() => f.database.close());

  async function call(path: string, options: { key?: string | null; now?: string; body?: Schema.Json; etag?: string | null; method?: string; onBody?: () => void } = {}) {
    const headers = new Headers({ "CF-Connecting-IP": "203.0.113.1" });

    if (options.key !== null) headers.set("authorization", `Bearer ${options.key ?? key}`);

    if (options.etag) headers.set("if-none-match", options.etag);
    const init = options.body === undefined ? { headers, method: options.method ?? "GET" } : { headers, method: "POST", body: JSON.stringify(options.body) };
    const request = new Request(`https://tigerteam.gg/api/addon/${path}`, init);
    const stream = request.body;

    if (stream && options.onBody) {
      const original = stream.getReader.bind(stream);

      t.mock.method(stream, "getReader", () => {
        options.onBody?.();

        return original();
      });
    }

    const prepared = await prepareAddonRequest(request, env, options.now ?? UPLOAD, undefined, transport);
    const response = prepared.kind === "response" ? prepared.response : await runLayer(layer, prepared.effect);

    assert.ok(response);

    return response;
  }

  async function roster(offset = -60, names = [...EVERYONE, "Ash Grove", "Oak Warden", "Stand In"]) {

    await f.data.storeEvents(await f.device("officer"), INSTALL_ONE, [{
      seq: 1, kind: "guild_roster", at: Date.parse(UPLOAD) / 1000 + offset, guild: "Tiger Team", count: names.length, names,
    }], UPLOAD);
    await run(env, processGuildRosters(env, UPLOAD));
  }

  function postNews() {
    const insert = f.database.prepare("INSERT INTO patchbot_items (id, title, summary, content, url, published_at, state, created_at) VALUES (?, ?, ?, '', '', ?, ?, ?)");

    insert.run("one|H", "Paladin|Ticon|t", "Mages\n|Hitem:1|h", "2026-09-18T10:00:00Z", "posted", UPLOAD);
    insert.run("two", "Private", "", UPLOAD, "pending", UPLOAD);
    insert.run("three", "Old", "", "2026-09-01T10:00:00Z", "posted", UPLOAD);
  }

  return { f, call, key, other, bucket, posts, roster, postNews };
}

test("each feed and command checks the key and active membership before it reads data or accepts input", async t => {
  const { f, call, key, other } = await fixture(t);

  f.database.exec("UPDATE members SET left_at = '2026-09-17' WHERE id = 'm1'; UPDATE members SET rank = 'guest' WHERE id = 'm2'");

  for (const path of ["ledger", "lockouts", "strategies", "market", "news", "coach", "bounties", "guild-bank", "sync-bundle"]) {
    for (const token of [null, key, other]) assert.equal((await call(path, { key: token })).status, 401, path);
  }

  for (const path of ["ledger/spec", "lockouts", "bench", "strategies/ready", "bounties/action", "guild-bank", "gear", "gear/sync"]) {
    for (const token of [null, key, other]) assert.equal((await call(path, { key: token, body: {} })).status, 401, path);
  }
});

test("published news covers seven days and escapes all WoW links, textures and control characters", async t => {
  const { call, postNews } = await fixture(t);

  postNews();
  const response = await call("news");

  assert.deepEqual(await response.json(), { news: [{
    id: "one||H", title: "Paladin||Ticon||t", summary: "Mages||Hitem:1||h", content: "", blocks: [], url: "",
    published_at: "2026-09-18T10:00:00Z", classes: ["paladin", "mage"],
  }] });
  assert.equal((await call("news", { etag: response.headers.get("etag") })).status, 304);
});

test("published news emits structured blocks up to 8000 chars with zero newlines, escapes pipes, validates https URLs, and preserves summary", async t => {
  const { call, f } = await fixture(t);

  const insert = f.database.prepare(
    "INSERT INTO patchbot_items (id, title, summary, content, url, published_at, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 'posted', ?)",
  );

  const sentence = "Warlock shadow bolts gain consistent scaling across every boss encounter in the tier. ";
  const fullMidArticle = sentence.repeat(35).trim();
  const longBody = sentence.repeat(110).trim();
  const pipeEdge = `${"a".repeat(7996)}|${"b".repeat(20)}`;
  const overlongUrl = `https://example.com/${"x".repeat(290)}`;
  const structuredBody = "## Hyjal Summit\n\n### Overall Damage 95th Percentile\n\n- Warlocks lead |Hitem:42|h\n- Shamans follow\n\nFirst paragraph.\n\n\tSecond   line |Hitem:42|h  ";

  insert.run("n1", "Class tuning", "Short summary.", structuredBody, "  https://www.wowhead.com/news=999  ", "2026-09-18T10:01:00Z", UPLOAD);
  insert.run("n2", "Long patch notes", "Patch summary.", longBody, "https://example.com/a|b", "2026-09-18T10:02:00Z", UPLOAD);
  insert.run("n3", "Pipe edge", "Pipe summary.", pipeEdge, "javascript:alert(1)", "2026-09-18T10:03:00Z", UPLOAD);
  insert.run("n4", "Http link", "Http summary.", "   \n\t  ", "http://www.wowhead.com/news=1", "2026-09-18T10:04:00Z", UPLOAD);
  insert.run("n5", "Whitespace link", "Space summary.", fullMidArticle, "https://example.com/bad url", "2026-09-18T10:05:00Z", UPLOAD);
  insert.run("n6", "Overlong link", "Long URL summary.", "Body text.", overlongUrl, "2026-09-18T10:06:00Z", UPLOAD);

  const decode = Schema.decodeUnknownSync(Schema.Struct({
    news: Schema.Array(Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      summary: Schema.String,
      content: Schema.String,
      blocks: Schema.Array(Schema.Struct({
        kind: Schema.Literals(["h2", "h3", "li", "p"]),
        text: Schema.String,
      })),
      url: Schema.String,
      published_at: Schema.String,
      classes: Schema.Array(Schema.String),
    })),
  }));

  const byId = new Map(decode(await (await call("news")).json()).news.map(item => [item.id, item]));

  const n1 = byId.get("n1");
  assert.ok(n1);
  assert.equal(n1.summary, "Short summary.");
  assert.deepEqual(n1.blocks, [
    { kind: "h2", text: "Hyjal Summit" },
    { kind: "h3", text: "Overall Damage 95th Percentile" },
    { kind: "li", text: "Warlocks lead ||Hitem:42||h" },
    { kind: "li", text: "Shamans follow" },
    { kind: "p", text: "First paragraph." },
    { kind: "p", text: "Second line ||Hitem:42||h" },
  ]);
  assert.equal(n1.content, "Hyjal Summit Overall Damage 95th Percentile Warlocks lead ||Hitem:42||h Shamans follow First paragraph. Second line ||Hitem:42||h");
  assert.equal(n1.blocks.every(block => !/[\r\n\p{Cc}]/u.test(block.text)), true);
  assert.equal(n1.url, "https://www.wowhead.com/news=999");

  const n2 = byId.get("n2");
  assert.ok(n2);
  assert.equal(n2.summary, "Patch summary.");
  assert.ok(n2.content.length > 1600 && n2.content.length <= 8000, `content length ${n2.content.length} must be in (1600, 8000]`);
  assert.ok(n2.content.endsWith("..."), "truncated content ends with ellipsis");
  assert.ok(!n2.content.endsWith("...."), "truncated content avoids four dots");
  assert.ok(!n2.content.endsWith(" ..."), "truncated content avoids trailing space before ellipsis");
  const n2BlockChars = n2.blocks.reduce((sum, block) => sum + block.text.length, 0);
  assert.ok(n2BlockChars > 1600 && n2BlockChars <= 8000, `blocks char total ${n2BlockChars} must be in (1600, 8000]`);
  assert.equal(n2.url, "https://example.com/a%7Cb");

  const n3 = byId.get("n3");
  assert.ok(n3);
  assert.ok(n3.content.length <= 8000, `pipe-edge content length ${n3.content.length} exceeds 8000`);
  assert.ok(n3.content.endsWith("..."));
  assert.equal(n3.content.replaceAll("||", "").includes("|"), false, "no lone pipe after truncation");
  assert.equal(n3.blocks.every(block => !block.text.replaceAll("||", "").includes("|")), true, "no lone pipe in truncated blocks");
  assert.equal(n3.url, "");

  assert.equal(byId.get("n4")?.content, "");
  assert.deepEqual(byId.get("n4")?.blocks, []);
  assert.equal(byId.get("n4")?.url, "");
  assert.equal(byId.get("n5")?.content, fullMidArticle, "3000-char article is no longer cut at 1600");
  assert.equal(byId.get("n5")?.url, "");
  assert.equal(byId.get("n6")?.url, "");
});

test("published news percent-encodes URL pipes, keeps valid UTF-16 on truncation, and aligns URL edge cases", async t => {
  const { call, f } = await fixture(t);

  const insert = f.database.prepare(
    "INSERT INTO patchbot_items (id, title, summary, content, url, published_at, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 'posted', ?)",
  );

  const surrogateEdge = `${"a".repeat(7996)}🐯aaaa`;
  const utf8Url = `https://example.org/${"é".repeat(150)}`;
  const overlongUtf8Url = `https://example.org/${"é".repeat(281)}`;
  const pipeBudgetOverflow = `https://example.org/${"a".repeat(279)}|`;

  insert.run("u1", "Pipe link", "Pipe URL summary.", "Body text.", "https://example.org/a|b", "2026-09-18T11:01:00Z", UPLOAD);
  insert.run("u2", "Surrogate edge", "Surrogate summary.", surrogateEdge, utf8Url, "2026-09-18T11:02:00Z", UPLOAD);
  insert.run("u3", "Query-only host", "Bad host.", "Body text.", "https://?", "2026-09-18T11:03:00Z", UPLOAD);
  insert.run("u4", "Credentials link", "Creds host.", "Body text.", "https://user:pass@host", "2026-09-18T11:04:00Z", UPLOAD);
  insert.run("u5", "Empty creds link", "At host.", "Body text.", "https://@host", "2026-09-18T11:05:00Z", UPLOAD);
  insert.run("u6", "Overlong UTF-8 link", "Too many codepoints.", "Body text.", overlongUtf8Url, "2026-09-18T11:06:00Z", UPLOAD);
  insert.run("u7", "Pipe budget overflow", "Encoded exceeds 300.", "Body text.", pipeBudgetOverflow, "2026-09-18T11:07:00Z", UPLOAD);
  insert.run("u8", "IPv6 link", "IPv6 host.", "Body text.", "https://[2001:db8::1]/news", "2026-09-18T11:08:00Z", UPLOAD);
  insert.run("u9", "IDN link", "IDN host.", "Body text.", "https://café.example/news", "2026-09-18T11:09:00Z", UPLOAD);
  insert.run("u10", "Trailing dot link", "FQDN host.", "Body text.", "https://example.org./news", "2026-09-18T11:10:00Z", UPLOAD);
  insert.run("u11", "Dot host", "Bad dot.", "Body text.", "https://./news", "2026-09-18T11:11:00Z", UPLOAD);
  insert.run("u12", "Dotdot host", "Bad dotdot.", "Body text.", "https://../news", "2026-09-18T11:12:00Z", UPLOAD);
  insert.run("u13", "Empty port", "Bad empty port.", "Body text.", "https://example.org:/news", "2026-09-18T11:13:00Z", UPLOAD);
  insert.run("u14", "Zero port", "Bad zero port.", "Body text.", "https://example.org:0/news", "2026-09-18T11:14:00Z", UPLOAD);
  insert.run("u15", "Short IPv6", "Bad IPv6.", "Body text.", "https://[1:2]/news", "2026-09-18T11:15:00Z", UPLOAD);
  insert.run("u16", "Triple colon IPv6", "Bad IPv6.", "Body text.", "https://[:::]/news", "2026-09-18T11:16:00Z", UPLOAD);

  const decode = Schema.decodeUnknownSync(Schema.Struct({
    news: Schema.Array(Schema.Struct({
      id: Schema.String,
      content: Schema.String,
      blocks: Schema.Array(Schema.Struct({ kind: Schema.String, text: Schema.String })),
      url: Schema.String,
    })),
  }));

  const byId = new Map(decode(await (await call("news")).json()).news.map(item => [item.id, item]));

  assert.equal(byId.get("u1")?.url, "https://example.org/a%7Cb");

  const u2 = byId.get("u2");

  assert.ok(u2);
  assert.ok(u2.content.length <= 8000, `surrogate-edge content length ${u2.content.length} exceeds 8000`);
  assert.ok(u2.content.endsWith("..."), "surrogate-edge content ends with ellipsis");
  let unpairedSurrogate = false;

  for (const text of [u2.content, ...u2.blocks.map(block => block.text)]) {
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);

      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(index + 1);

        if (next >= 0xdc00 && next <= 0xdfff) index += 1;
        else unpairedSurrogate = true;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        unpairedSurrogate = true;
      }
    }
  }

  assert.equal(unpairedSurrogate, false, "truncated content and blocks must never leave an unmatched UTF-16 surrogate");
  assert.equal(u2.content, `${"a".repeat(7996)}...`);
  assert.deepEqual(u2.blocks, [{ kind: "p", text: `${"a".repeat(7996)}...` }]);
  assert.equal(u2.url, utf8Url);

  assert.equal(byId.get("u3")?.url, "");
  assert.equal(byId.get("u4")?.url, "");
  assert.equal(byId.get("u5")?.url, "");
  assert.equal(byId.get("u6")?.url, "");
  assert.equal(byId.get("u7")?.url, "");
  assert.equal(byId.get("u8")?.url, "https://[2001:db8::1]/news");
  assert.equal(byId.get("u9")?.url, "https://café.example/news");
  assert.equal(byId.get("u10")?.url, "https://example.org./news");
  assert.equal(byId.get("u11")?.url, "");
  assert.equal(byId.get("u12")?.url, "");
  assert.equal(byId.get("u13")?.url, "");
  assert.equal(byId.get("u14")?.url, "");
  assert.equal(byId.get("u15")?.url, "");
  assert.equal(byId.get("u16")?.url, "");
});

test("a spec change belongs to the caller and freezes at exactly thirty minutes", async t => {
  const { call, f, other } = await fixture(t);
  const profile = Schema.decodeUnknownSync(Schema.Struct({ you_profile: Schema.Struct({ version: Schema.String }) }));
  const current = profile(await (await call("ledger", { now: BEFORE })).json());
  const body = { command_id: "spec1", op: "set_my_character_spec", character_id: 1, version: current.you_profile.version, spec: "fury" };

  assert.equal((await call("ledger/spec", { key: other, now: BEFORE, body })).status, 403);
  assert.equal((await call("ledger/spec", { now: BEFORE, body })).status, 200);
  assert.equal((await call("ledger/spec", { now: BEFORE, body })).status, 200);
  const updated = profile(await (await call("ledger", { now: LOCK })).json());
  const locked = await call("ledger/spec", { now: LOCK, body: { ...body, version: updated.you_profile.version, command_id: "spec2", spec: "arms" } });

  assert.equal(locked.status, 409);
  assert.deepEqual(await locked.json(), { error: "locked" });
  assert.equal(f.database.prepare("SELECT spec FROM characters WHERE id = 1").get()?.["spec"], "fury");
});

test("only the caller receives their official attendance, bench minutes and incidents", async t => {
  const { call, f, other } = await fixture(t);

  f.database.exec(`INSERT INTO attendance (raid_id,member_id,character_id,status,minutes,recorded_by,recorded_at)
      VALUES (1,'m1',1,'reserve_unused',0,'gm','${UPLOAD}');
    INSERT INTO raid_bench_marks VALUES (1,'m1',0,120,'gm','${UPLOAD}');
    INSERT INTO loot_incidents (kind,raid_id,item_name,to_member_id,summary,source,recorded_by,recorded_at)
      VALUES ('other',1,'Test Helmet','m1','Hidden note','officer','gm','${UPLOAD}')`);
  const mine = await (await call("ledger")).text();
  const theirs = await (await call("ledger", { key: other })).text();

  assert.match(mine, /"required_count":6/u);
  assert.match(mine, /"bench_minutes":120/u);
  assert.match(mine, /Test Helmet/u);
  assert.doesNotMatch(mine, /Hidden note/u);
  assert.doesNotMatch(theirs, /Test Helmet|reserve_unused|bench_minutes|Hidden note/u);
  f.database.exec("DELETE FROM attendance WHERE member_id = 'm1'");
  assert.match(await (await call("ledger")).text(), /"status":"bench".*"bench_minutes":120/u);
  f.database.exec("UPDATE raids SET held_until = '2026-09-19'");
  assert.doesNotMatch(await (await call("ledger")).text(), /Test Helmet|bench_minutes/u);
});

test("the caller sees only their own duties and cannot confirm a held raid", async t => {
  const { call, other, f } = await fixture(t);

  f.database.exec(`INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1,'Keeper',1,'progress');
    INSERT INTO signups (raid_id, member_id, state, updated_at) VALUES (1,'m1','in','${BEFORE}');
    INSERT INTO assignments (raid_id, boss, member_id, role_text) VALUES (1,'Keeper','m1','backup interrupts');
    UPDATE raids SET held_until='2026-09-19' WHERE id=1`);
  const body = { command_id: "ready1", op: "mark_boss_ready", raid_id: 1, boss: "Keeper" };

  assert.doesNotMatch(await (await call("strategies", { now: BEFORE })).text(), /Keeper/u);
  assert.equal((await call("strategies/ready", { now: BEFORE, body })).status, 403);
  f.database.exec("UPDATE raids SET held_until=NULL");
  assert.equal((await call("strategies/ready", { key: other, now: BEFORE, body })).status, 403);
  const duties = await (await call("strategies", { now: BEFORE })).text();

  assert.match(duties, /"position":"backup"/u);
  assert.match(duties, /#showtooltip.*\/cast \[@focus,harm,nodead\]\[harm,nodead\] Pummel/u);
  assert.equal((await call("strategies/ready", { now: BEFORE, body })).status, 200);
  assert.match(await (await call("strategies", { now: BEFORE })).text(), /"marked_ready":true/u);
});

test("coaching never returns another member's goal and respects the message opt-out", async t => {
  const { f, call, other } = await fixture(t);

  f.database.exec(`INSERT INTO member_goals (id,member_id,character_id,encounter_id,boss,role,metric,target,direction,value_then,source_raid_id,created_at)
    VALUES ('goal','m1',1,55,'Keeper','damage','parse',90,'at_least',81,1,'${UPLOAD}')`);
  assert.match(await (await call("coach")).text(), /Keeper/u);
  assert.deepEqual(await (await call("coach", { key: other })).json(), { member_goals: [], trends: [] });
  f.database.prepare("INSERT INTO member_goal_mutes VALUES ('m1', ?)").run(UPLOAD);
  assert.deepEqual(await (await call("coach")).json(), { member_goals: [], trends: [] });
});

test("any serving officer can upload the shared guild bank vault including consumables without double-counting", async t => {
  const { f, call, roster } = await fixture(t);
  const officerKey = (await f.memberInstall("officer")).update_key;
  const standinKey = (await f.memberInstall("standin")).update_key;

  const firstVault = {
    character: "Oak Warden",
    designated: true,
    source: "vault",
    scanned_at: 1_000,
    reagents: [
      { item_id: 13512, count: 14 },
      { item_id: 20520, count: 40 },
      { item_id: 10646, count: 25 },
      { item_id: 13468, count: 3 },
    ],
  };

  const observations = [{ character: "Alder Stone", scanned_at: Date.parse(UPLOAD) / 1000, rows: [],
    resistance_sets: [{ name: "Fire", fire: 100, nature: 0, frost: 5, shadow: 10 }] }];

  assert.equal((await call("guild-bank", { body: firstVault })).status, 403);
  assert.equal((await call("guild-bank", { key: officerKey, body: firstVault })).status, 403);
  assert.match(await (await call("gear", { body: { observations } })).text(), /applied/u);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM character_gear").get()?.["n"], 1);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'qm:resist:%'").get()?.["n"], 0);

  for (const observation of observations) observation.scanned_at++;
  await roster();
  assert.equal((await call("guild-bank", { key: officerKey, body: { ...firstVault, character: "Alder Stone" } })).status, 403);
  assert.equal((await call("guild-bank", { key: officerKey, body: { ...firstVault, bags: [] } })).status, 400);
  assert.equal((await call("guild-bank", { key: officerKey, body: { ...firstVault, reagents: [{ item_id: 0, count: 1 }] } })).status, 400);

  assert.equal((await call("guild-bank", { key: officerKey, body: firstVault })).status, 200);
  assert.equal(f.database.prepare("SELECT key FROM settings WHERE key = 'qm:bank:guild'").get()?.["key"], "qm:bank:guild");
  assert.deepEqual(await (await call("guild-bank")).json(), { banks: [{ character: "Guild Bank", reagents: firstVault.reagents }] });

  const updatedVault = {
    character: "Stand In",
    designated: true,
    source: "vault",
    scanned_at: 1_100,
    reagents: [
      { item_id: 13512, count: 18 },
      { item_id: 20520, count: 35 },
    ],
  };

  assert.equal((await call("guild-bank", { key: standinKey, body: updatedVault })).status, 200);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'qm:bank:%'").get()?.["n"], 1);
  assert.deepEqual(await (await call("guild-bank")).json(), { banks: [{ character: "Guild Bank", reagents: updatedVault.reagents }] });

  assert.match(await (await call("gear/sync", { body: { observations } })).text(), /applied/u);
  const text = await (await call("ledger")).text();

  assert.match(text, /"fire":100/u);
  assert.match(text, /"character":"Ash Grove","main":"Alder Stone"/u);

  f.database.exec("UPDATE members SET left_at='2026-09-18' WHERE id='standin'");
  assert.deepEqual(await (await call("guild-bank")).json(), { banks: [{ character: "Guild Bank", reagents: updatedVault.reagents }] });

  f.database.exec("DELETE FROM settings WHERE key = 'qm:bank:guild'");
  f.database.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('qm:bank:officer:20', ?, ?, 'officer')")
    .run(JSON.stringify({ character: "Oak Warden", designated: true, reagents: [{ item_id: 13468, count: 3 }] }), UPLOAD);
  assert.deepEqual(await (await call("guild-bank")).json(), { banks: [{ character: "Oak Warden", reagents: [{ item_id: 13468, count: 3 }] }] });
  f.database.exec("UPDATE members SET left_at='2026-09-18' WHERE id='officer'");
  assert.deepEqual(await (await call("guild-bank")).json(), { banks: [] });
});

test("legacy bank-alt uploads stay isolated from qm:bank:guild, stale vault retries do not roll back, and malformed qm:bank:guild never falls back", async t => {
  const { f, call, roster } = await fixture(t);
  const officerKey = (await f.memberInstall("officer")).update_key;
  const standinKey = (await f.memberInstall("standin")).update_key;

  await roster();

  const vaultNow = {
    character: "Oak Warden",
    designated: true,
    source: "vault",
    scanned_at: 2_000,
    reagents: [
      { item_id: 13512, count: 24 },
      { item_id: 20520, count: 50 },
    ],
  };

  assert.equal((await call("guild-bank", { key: officerKey, body: vaultNow })).status, 200);
  assert.deepEqual(await (await call("guild-bank")).json(), { banks: [{ character: "Guild Bank", reagents: vaultNow.reagents }] });

  assert.equal((await call("guild-bank", {
    key: standinKey,
    body: { character: "Stand In", designated: true, reagents: [{ item_id: 20520, count: 1 }] },
  })).status, 400);
  assert.equal((await call("guild-bank", {
    key: standinKey,
    body: { character: "Stand In", designated: true, reagents: [{ item_id: 13468, count: 9 }] },
  })).status, 200);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'qm:bank:standin:%'").get()?.["n"], 1);
  assert.deepEqual(await (await call("guild-bank")).json(), { banks: [{ character: "Guild Bank", reagents: vaultNow.reagents }] });

  assert.equal((await call("guild-bank", {
    key: standinKey,
    body: { character: "Stand In", designated: true, source: "vault", scanned_at: 1_500, reagents: [{ item_id: 13512, count: 1 }] },
  })).status, 200);
  assert.equal((await call("guild-bank", {
    key: standinKey,
    body: { character: "Stand In", designated: true, source: "vault", reagents: [{ item_id: 13512, count: 2 }] },
  })).status, 200);
  assert.deepEqual(await (await call("guild-bank")).json(), { banks: [{ character: "Guild Bank", reagents: vaultNow.reagents }] });

  const vaultNewer = {
    character: "Oak Warden",
    designated: true,
    source: "vault",
    scanned_at: 2_500,
    reagents: [{ item_id: 13512, count: 99 }],
  };

  const [staleRes, untimedRes, newerRes] = await Promise.all([
    call("guild-bank", { key: standinKey, body: { character: "Stand In", designated: true, source: "vault", scanned_at: 1_500, reagents: [{ item_id: 13512, count: 3 }] } }),
    call("guild-bank", { key: standinKey, body: { character: "Stand In", designated: true, source: "vault", reagents: [{ item_id: 13512, count: 4 }] } }),
    call("guild-bank", { key: officerKey, body: vaultNewer }),
  ]);

  assert.equal(staleRes.status, 200);
  assert.equal(untimedRes.status, 200);
  assert.equal(newerRes.status, 200);
  assert.deepEqual(await (await call("guild-bank")).json(), { banks: [{ character: "Guild Bank", reagents: vaultNewer.reagents }] });

  const malformedRows = [
    "{}",
    "{\"scanned_at\":9999}",
    JSON.stringify({ character: "Oak Warden", designated: true, source: "vault", scanned_at: 9_999 }),
    JSON.stringify({ character: "Oak Warden", designated: true, source: "vault", scanned_at: 9_999, reagents: [{ item_id: 13512, count: 0 }] }),
    JSON.stringify({ character: "Oak Warden", designated: 1, source: "vault", scanned_at: 9_999, reagents: [] }),
    JSON.stringify({ character: "Oak Warden", designated: true, source: "vault", scanned_at: 9_999, reagents: [], extra: true }),
  ];

  for (const malformed of malformedRows) {
    f.database.prepare("UPDATE settings SET value = ? WHERE key = 'qm:bank:guild'").run(malformed);
    assert.deepEqual(await (await call("guild-bank")).json(), { banks: [] }, `malformed row hides legacy fallback: ${malformed}`);
    assert.equal((await call("guild-bank", { key: officerKey, body: vaultNewer })).status, 200);
    assert.deepEqual(
      await (await call("guild-bank")).json(),
      { banks: [{ character: "Guild Bank", reagents: vaultNewer.reagents }] },
      `valid 2500 upload repairs malformed row: ${malformed}`,
    );
  }

  const corruptedForRace = JSON.stringify({ character: "Oak Warden", designated: true, source: "vault", scanned_at: 9_999, reagents: [{ item_id: 13512, count: 0 }] });

  f.database.prepare("UPDATE settings SET value = ? WHERE key = 'qm:bank:guild'").run(corruptedForRace);
  let releasePaused!: () => void;
  let pausedReached!: () => void;
  const pausedGate = new Promise<void>(resolve => { releasePaused = resolve; });
  const pausedReady = new Promise<void>(resolve => { pausedReached = resolve; });
  const origPrepare = f.d1.prepare.bind(f.d1);
  let readCount = 0;

  t.mock.method(f.d1, "prepare", (sql: string) => {
    const stmt = origPrepare(sql);

    if (sql === "SELECT value FROM settings WHERE key = ?") {
      const origBind = stmt.bind.bind(stmt);

      stmt.bind = (...values: Parameters<typeof origBind>) => {
        const bound = origBind(...values);

        if (values[0] === "qm:bank:guild" && ++readCount === 1) {
          const origFirst = bound.first.bind(bound);

          const pausedFirst: typeof bound.first = async <Row extends object>() => {
            const row = await origFirst<Row>();

            pausedReached();
            await pausedGate;

            return row;
          };

          bound.first = pausedFirst;
        }

        return bound;
      };
    }

    return stmt;
  });

  const race1500 = call("guild-bank", {
    key: standinKey,
    body: { character: "Stand In", designated: true, source: "vault", scanned_at: 1_500, reagents: [{ item_id: 13512, count: 15 }] },
  });

  await pausedReady;

  const race2000 = await call("guild-bank", {
    key: officerKey,
    body: { character: "Oak Warden", designated: true, source: "vault", scanned_at: 2_000, reagents: [{ item_id: 13512, count: 20 }] },
  });

  assert.equal(race2000.status, 200);
  releasePaused();
  assert.equal((await race1500).status, 200);
  assert.deepEqual(await (await call("guild-bank")).json(), { banks: [{ character: "Guild Bank", reagents: [{ item_id: 13512, count: 20 }] }] });
});

test("bounty commands use the caller, preserve the first receipt and reject a changed retry", async t => {
  const { call, other } = await fixture(t);
  const body = { op: "add_goal", command_id: "first", goal: "Hand of Justice" };

  assert.equal((await call("bounties/action", { body })).status, 200);
  assert.match(await (await call("bounties")).text(), /Hand of Justice/u);
  assert.equal((await call("bounties/action", { body: { ...body, goal: "Key" } })).status, 409);
  assert.equal((await call("bounties/action", { body: { ...body, member_id: "m2" } })).status, 400);
  assert.equal((await call("bounties/action", { body: { op: "clear_goal", command_id: "second" } })).status, 200);
  assert.equal((await call("bounties/action", { body })).status, 200);
  assert.doesNotMatch(await (await call("bounties", { key: other })).text(), /Hand of Justice/u);
});

test("AuctionHouseOff leaves the market and bundle empty without auction storage or network calls", async t => {
  const { call, bucket, f, posts } = await fixture(t, "off");
  const price = { kind: "commodity", minPrice: 125, medianPrice: 130, listings: 3, quantity: 20 } as const;
  const version = await stageAuctionSnapshot(bucket, null, "off", UPLOAD, new Set(["commodity"]), new Map([[13444, price]]));

  f.database.prepare("UPDATE ah_sync_state SET snapshot_version=?, last_synced_at=? WHERE id=1").run(version, UPLOAD);
  const reads = bucket.gets;
  const writes = bucket.puts;
  const list = t.mock.method(bucket, "list");
  const remove = t.mock.method(bucket, "delete");
  const empty = { synced_at: null, items: [], disenchant: [] };
  const market = await (await call("market")).json();
  const bundle = Schema.decodeUnknownSync(Schema.Struct({ slices: Schema.Struct({ market: Schema.Json }) }));

  const { slices } = bundle(await (await call("sync-bundle")).json());

  assert.deepEqual([bucket.gets - reads, bucket.puts - writes, list.mock.callCount(), remove.mock.callCount()], [0, 0, 0, 0]);
  assert.deepEqual(posts, []);
  assert.deepEqual(market, empty);
  assert.deepEqual(slices.market, empty);

  f.database.exec("DROP TABLE ah_sync_state");
  assert.deepEqual(await (await call("market")).json(), empty);
  assert.deepEqual(bundle(await (await call("sync-bundle")).json()).slices.market, empty);
});

test("WarcraftLogsOff keeps the caller's goals and skips log requests for coach and bundle", async t => {
  const { call, f, posts } = await fixture(t, "off");
  const now = "2026-09-19T00:00:00Z";

  f.database.exec(`INSERT INTO member_goals (id,member_id,character_id,encounter_id,boss,role,metric,target,direction,value_then,source_raid_id,created_at)
    VALUES ('goal','m1',1,55,'Keeper','damage','parse',90,'at_least',81,1,'${UPLOAD}');
    INSERT INTO attendance (raid_id,member_id,character_id,status,minutes,recorded_by,recorded_at) VALUES (1,'m1',1,'present',120,'officer','${UPLOAD}');
    INSERT INTO raid_wcl_reports VALUES (1,'${CODE}','manual','officer','${UPLOAD}')`);
  const coach = Schema.Struct({ member_goals: Schema.Array(Schema.Struct({ boss: Schema.String })), trends: Schema.Array(Schema.Json) });
  const direct = Schema.decodeUnknownSync(coach)(await (await call("coach", { now })).json());
  const bundle = Schema.decodeUnknownSync(Schema.Struct({ slices: Schema.Struct({ coach }) }))(await (await call("sync-bundle", { now })).json());

  assert.deepEqual(posts, []);
  assert.deepEqual(direct, { member_goals: [{ boss: "Keeper" }], trends: [] });
  assert.deepEqual(bundle.slices.coach, direct);
});

test("the market exports public snapshot prices, trends and disenchant values with a stable ETag", async t => {
  const { call, bucket, f } = await fixture(t);
  const price = { kind: "commodity", minPrice: 125, medianPrice: 130, listings: 3, quantity: 20 } as const;
  const version = await stageAuctionSnapshot(bucket, null, "market", UPLOAD, new Set(["commodity"]), new Map([[13444, price], [20725, price], [13463, { ...price, medianPrice: 10 }]]));

  f.database.prepare("UPDATE ah_sync_state SET snapshot_version=?, last_synced_at=? WHERE id=1").run(version, UPLOAD);
  f.database.prepare(`INSERT INTO addon_recipe_reagents (recipe_id, profession, recipe_name, item_name, reagents, observed_at, member_id)
    VALUES (17580, 'alchemy', 'Major Mana Potion', 'Major Mana Potion', ?, 1795651200, 'm1')`)
    .run(JSON.stringify([{ item_id: 13463, name: "Dreamfoil", count: 3 }]));
  const response = await call("market");
  const text = await response.text();

  assert.match(text, /"item_id":13444,"buyout":125,"average_7d":130/u);
  assert.match(text, /"item_id":252487,/u);
  assert.match(text, /"craft_cost":30,"savesByCrafting":95/u);
  assert.match(text, /"disenchant":\[\{/u);
  assert.doesNotMatch(text, /member|Alder|m1/u);
  const reads = bucket.gets;

  assert.equal((await call("market", { etag: response.headers.get("etag") })).status, 304);
  assert.equal(bucket.gets, reads);
  assert.equal((await call("market", { now: "2026-09-28T11:00:00Z", etag: response.headers.get("etag") })).status, 304);
  assert.equal((await call("sync-bundle")).status, 200);
  assert.equal(bucket.gets, reads);
  const next = await stageAuctionSnapshot(bucket, version, "next", "2026-09-18T20:00:00Z", new Set(["commodity"]), new Map([[13444, { ...price, minPrice: 190 }]]));

  f.database.prepare("UPDATE ah_sync_state SET snapshot_version=?, last_synced_at=? WHERE id=1").run(next, "2026-09-18T20:00:00Z");
  assert.match(await (await call("market", { etag: response.headers.get("etag") })).text(), /"item_id":13444,"buyout":190/u);
});

test("the market gives no craft cost for a recipe that waits on a cooldown", async t => {
  const { call, bucket, f } = await fixture(t);
  const price = (copper: number) => ({ kind: "commodity", minPrice: copper, medianPrice: copper, listings: 3, quantity: 20 }) as const;

  const listed = new Map([
    ...[7076, 7078, 7080, 7082, 12360, 12808].map(id => [id, price(10_000)] as const),
    ...[10620, 12359, 12363, 13452, 13465, 13466].map(id => [id, price(100)] as const),
  ]);

  const version = await stageAuctionSnapshot(bucket, null, "market-cooldowns", UPLOAD, new Set(["commodity"]), listed);

  f.database.prepare("UPDATE ah_sync_state SET snapshot_version=?, last_synced_at=? WHERE id=1").run(version, UPLOAD);

  const save = f.database.prepare(`INSERT INTO addon_recipe_reagents (recipe_id, profession, recipe_name, item_name, reagents, observed_at, member_id)
    VALUES (?, 'alchemy', ?, ?, ?, 1795651200, 'm1')`);

  for (const [recipeId, name, reagentIds] of [
    [17559, "Transmute: Air to Fire", [7082]],
    [17561, "Transmute: Earth to Water", [7076]],
    [17564, "Transmute: Water to Undeath", [7080]],
    [17187, "Transmute: Arcanite", [12359, 12363]],
    [16153, "Smelt Thorium", [10620]],
    [17571, "Elixir of the Mongoose", [13465, 13466]],
  ] as const) save.run(recipeId, name, name, JSON.stringify(reagentIds.map(id => ({ item_id: id, name: `Reagent ${id}`, count: 1 }))));

  const market = Schema.decodeUnknownSync(Schema.Struct({ items: Schema.Array(Schema.Struct({
    item_id: Schema.Finite, craft_cost: Schema.NullOr(Schema.Finite), savesByCrafting: Schema.NullOr(Schema.Finite),
  })) }))(await (await call("market")).json());

  const craft = (id: number) => {
    const item = market.items.find(row => row.item_id === id);

    return [item?.craft_cost, item?.savesByCrafting];
  };

  for (const id of [7078, 7080, 12808, 12360]) assert.deepEqual(craft(id), [null, null], `item ${id} comes only from a cooldown recipe`);
  assert.deepEqual(craft(12359), [100, 0], "a smelt with no cooldown keeps its cost");
  assert.deepEqual(craft(13452), [200, -100], "an elixir with no cooldown keeps its cost");
});

test("the bundle returns each changed domain once and gives each member their own sequence", async t => {
  const { call, postNews, other } = await fixture(t);
  const decode = Schema.decodeUnknownSync(Schema.Struct({ seq: Schema.Int, slices: Schema.Record(Schema.String, Schema.Unknown) }));
  const response = await call("sync-bundle");
  const first = decode(await response.json());
  const etag = response.headers.get("etag");

  assert.equal(first.seq, 1);
  assert.deepEqual(Object.keys(first.slices).sort(), ["bounties", "coach", "guild_bank", "ledger", "lockouts", "market", "news", "orders", "strategies"]);
  assert.equal((await call("sync-bundle", { etag })).status, 304);
  assert.deepEqual(decode(await (await call("sync-bundle?seq=1")).json()).slices, {});
  postNews();
  const second = decode(await (await call("sync-bundle?seq=1", { etag })).json());

  assert.equal(second.seq, 2);
  assert.deepEqual(Object.keys(second.slices), ["news"]);
  assert.equal(decode(await (await call("sync-bundle", { key: other, etag })).json()).seq, 1);
  assert.equal((await call("sync-bundle?seq=-1")).status, 400);
});

test("only eligible volunteers can claim or complete a bounty and retries leave the LFG card unchanged", async t => {
  const { f, call, posts, other, roster } = await fixture(t);

  await roster();

  f.database.exec(`INSERT INTO bounty_runs (id, need_key, label, channel_id, message_id, created_at, updated_at)
      VALUES ('run000000010','brd hand of justice','BRD','900000000000000001','900000000000000002','${UPLOAD}','${UPLOAD}');
    INSERT INTO bounty_needs VALUES ('m3',1,'brd hand of justice','Hand of Justice','${UPLOAD}'),('m4',1,'brd hand of justice','Hand of Justice','${UPLOAD}');
    INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at)
      VALUES ('run000000010','m3','recruit','brd hand of justice','${UPLOAD}'),('run000000010','m4','recruit','brd hand of justice','${UPLOAD}');
    UPDATE characters SET role='tank' WHERE member_id='m1' AND is_main=1`);
  const claim = { op: "claim_spot", command_id: "claim", role: "tank", run_id: "run000000010" };
  const finish = { op: "complete_run", command_id: "finish", run_id: claim.run_id };

  assert.equal((await call("bounties/action", { key: other, body: claim })).status, 409);
  assert.equal((await call("bounties/action", { key: other, body: finish })).status, 409);
  assert.equal((await call("bounties/action", { body: claim })).status, 200);
  const board = await (await call("bounties")).text();

  assert.match(board, /"my_role":"tank"/u);
  assert.match(board, /"name":"Cedar Moss","role":"recruit"/u);
  assert.match(board, /"name":"Alder Stone","role":"tank"/u);
  assert.equal((await call("bounties/action", { body: finish })).status, 200);
  assert.equal((await call("bounties/action", { body: finish })).status, 200);
  assert.doesNotMatch(await (await call("bounties")).text(), /run000000010/u);
  assert.equal(posts.length, 2);
});

test("only approved BiS items and confirmed game names appear in the guild directory", async t => {
  const { f, call, roster } = await fixture(t);

  f.database.exec(`UPDATE members SET display_name='DiscordOnly',crew='onyx' WHERE id='m1';
    INSERT INTO qm_items (item_id,name,status,first_seen_at,reviewed_by,reviewed_at)
      VALUES (100,'|Helm','prized','${UPLOAD}','gm','${UPLOAD}');
    INSERT INTO kb_docs (id,title,source,audience,body_r2_key,version) VALUES ('bis','List','upload','members','gear/bis.md',1);
    INSERT INTO bis_lists (id,class,spec,phase,version,status,kb_doc_id,approved_by,created_at)
      VALUES (1,'Warrior','arms','Forever',1,'approved','bis','gm','${UPLOAD}'),(2,'Warrior','arms','Forever',2,'draft','bis',NULL,'${UPLOAD}');
    INSERT INTO bis_items (list_id,slot,rank,item_id,item_name,source)
      VALUES (1,'head',1,100,'Helm','Boss'),(2,'head',1,101,'Draft Helm','Boss')`);
  await roster();
  const rows = [{ slot: 1, item_id: 100, item_name: "Helm", quality: 4, enchant_id: 0, enchant_name: null, can_enchant: true, missing_enchant: true }];

  await call("gear/sync", { body: { observations: [{ character: "Alder Stone", scanned_at: Date.parse(UPLOAD) / 1000, rows }] } });

  const read = Schema.decodeUnknownSync(Schema.Struct({
    bis_lists: Schema.Array(Schema.Struct({ item_name: Schema.String })),
    prized_items: Schema.Int, prized_catalog: Schema.Array(Schema.Unknown),
    main_alt: Schema.Array(Schema.Unknown), worn_items: Schema.Record(Schema.String, Schema.Array(Schema.String)),
    you_profile: Schema.Struct({ crew: Schema.String, missing_enchants: Schema.Array(Schema.Unknown) }),
  }));

  const reply = read(await (await call("ledger")).json());

  assert.deepEqual(reply.bis_lists, [{ item_name: "Helm" }]);
  assert.equal(reply.prized_items, 2);
  assert.deepEqual(reply.prized_catalog, [{ item_id: null, name: "Crown" }, { item_id: 100, name: "||Helm" }]);
  assert.deepEqual(reply.worn_items, { "100": ["Alder Stone"] });
  assert.equal(reply.you_profile.crew, "Onyx");
  assert.deepEqual(reply.you_profile.missing_enchants, [{ slot: 1, item_id: 100 }]);
  assert.doesNotMatch(JSON.stringify(reply.main_alt), /DiscordOnly/u);
  assert.match(JSON.stringify(reply.main_alt), /Birch Vale/u);
  f.database.exec("UPDATE members SET rank='guest' WHERE id='m2'; UPDATE kb_docs SET audience='officers' WHERE id='bis'");
  const restricted = read(await (await call("ledger")).json());

  assert.deepEqual(restricted.bis_lists, []);
  assert.doesNotMatch(JSON.stringify(restricted.main_alt), /Birch Vale/u);
});

test("a full sync never accepts the ETag of a delta and missing bindings preserve the calendar", async t => {
  const { call } = await fixture(t);
  const delta = await call("sync-bundle?seq=1");
  const full = await call("sync-bundle?seq=0", { etag: delta.headers.get("etag") });

  assert.equal(full.status, 200);
  assert.notEqual(full.headers.get("etag"), delta.headers.get("etag"));
  const text = await full.text();

  assert.match(text, /"unavailable":\["calendar"\]/u);
  assert.doesNotMatch(text, /"calendar":/u);
});

test("malformed saved resistance sets and sequence state do not block reads", async t => {
  const { f, call, roster } = await fixture(t);

  await roster();
  f.database.exec("INSERT INTO settings (key,value,updated_at,updated_by) VALUES ('qm:bundle:m1','{}','old','m1'),('qm:resist:m1:1','bad','old','m1')");
  assert.match(await (await call("ledger")).text(), /"resistance_sets":\[\]/u);
  assert.match(await (await call("sync-bundle?seq=9")).text(), /"seq":1/u);
});

test("an accepted scan tolerates a fast clock and remains visible after twelve hours", async t => {
  const { call, roster } = await fixture(t);

  await roster(120);

  for (const now of [UPLOAD, "2026-09-19T10:00:00Z"]) {
    assert.match(await (await call("ledger", { now })).text(), /"main":"Alder Stone"/u);
  }
});

test("duplicate full names and first names shared with a guest never confirm an owner", async t => {
  const { call, f, roster } = await fixture(t);

  await roster(-60, ["Alder Stone", "Birch", ...EVERYONE.slice(2), "Ash Grove", "Oak Warden", "Stand In"]);
  f.database.exec("UPDATE members SET rank='guest' WHERE id='m5'; UPDATE characters SET first_name='Birch' WHERE member_id='m5'; UPDATE characters SET first_name='Alder',last_name='Stone' WHERE id=3");
  const text = await (await call("ledger")).text();

  assert.match(text, /"main":"Dusk Fern"/u);
  assert.doesNotMatch(text, /"main":"(?:Alder Stone|Birch Vale)"/u);
});

test("a failed bounty write releases the claim and a stale claim permits one retry", async t => {
  const { f, call, roster } = await fixture(t);
  const body = { command_id: "save", op: "add_goal", goal: "Ring" };

  await roster();
  f.database.exec("CREATE TRIGGER fault BEFORE INSERT ON bounty_needs BEGIN SELECT RAISE(ABORT,'transient'); END");
  assert.equal((await call("bounties/action", { body })).status, 503);
  f.database.exec("DROP TRIGGER fault");
  assert.equal((await call("bounties/action", { body })).status, 200);
  f.database.exec("UPDATE addon_calendar_commands SET outcome='pending',reason='lost',created_at='2026-09-18T19:07:00Z'");
  assert.equal((await call("bounties/action", { body })).status, 200);
  const board = await (await call("bounties")).text();

  assert.match(board, /"waiting":\[\{"name":"Alder Stone","goal":"Ring"\}\]/u);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM bounty_needs").get()?.["n"], 1);
});

test("private responses disable storage and dual routes advertise both methods", async t => {
  const { call } = await fixture(t);

  for (const path of ["ledger", "strategies"]) {
    const reply = await call(path);

    assert.equal(reply.headers.get("cache-control"), "private, no-store");
    assert.equal((await call(path, { etag: reply.headers.get("etag") })).headers.get("cache-control"), "private, no-store");
  }

  assert.match(await (await call("strategies")).text(), /"duties":\[\]/u);

  for (const path of ["guild-bank", "lockouts"]) {
    assert.equal((await call(path, { method: "PUT" })).headers.get("allow"), "GET, POST");
  }
});

for (const path of ["ledger", "strategies"]) {
  test(path + " checks membership again after reading private rows", async t => {
    const { call, f } = await fixture(t);
    const prepare = f.d1.prepare.bind(f.d1);
    let reads = 0;

    t.mock.method(f.d1, "prepare", (sql: string) => {
      if (sql.includes("k.key_hash = ?") && ++reads === 2) f.database.exec("UPDATE members SET left_at='gone' WHERE id='m1'");

      return prepare(sql);
    });
    assert.equal((await call(path)).status, 401);
  });
}

test("member writes stop when the caller leaves during the body read", async t => {
  const { f, call } = await fixture(t);
  const body = { op: "add_goal", command_id: "gone", goal: "Ring" };
  const onBody = () => f.database.exec("UPDATE members SET left_at='gone' WHERE id='m1'");

  assert.equal((await call("bounties/action", { body, onBody })).status, 401);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM bounty_needs").get()?.["n"], 0);
});

test("departure cleanup removes only that member's feed settings and preserves shared qm:bank:guild", async t => {
  const { f } = await fixture(t);

  for (const key of ["qm:bundle:m1", "qm:resist:m1:1", "qm:bank:m1:1", "qm:bank:guild", "qm:lockouts:m1:1", "qm:bundle:m2", "other"]) {
    f.database.prepare("INSERT INTO settings (key,value,updated_at,updated_by) VALUES (?, 'saved', ?, ?)").run(key, UPLOAD, key.endsWith("m2") ? "m2" : "m1");
  }

  f.database.exec("UPDATE members SET left_at='gone' WHERE id='m1'");
  await run(f.d1, pruneBotHistory(UPLOAD));
  assert.deepEqual(f.database.prepare("SELECT key FROM settings WHERE value='saved' ORDER BY key").all().map(row => row["key"]), ["other", "qm:bank:guild", "qm:bundle:m2"]);
});

test("the officer passport excludes held bench credit", async t => {
  const { f, call } = await fixture(t);
  const key = await f.deviceToken("officer");

  f.database.exec("INSERT INTO raid_bench_marks VALUES (1,'officer',0,120,'gm','today')");
  assert.match(await (await call("ledger", { key })).text(), /"credited_count":1/u);
  f.database.exec("UPDATE raids SET held_until='2026-10-01'");
  assert.match(await (await call("ledger", { key })).text(), /"credited_count":0/u);
});

test("assigned Paladins and Shamans receive harmful Rebuke and Purge macros", async t => {
  const { f, call } = await fixture(t);

  f.database.exec("INSERT INTO raid_bosses (raid_id,boss,position,status) VALUES (1,'Keeper',1,'progress'); INSERT INTO signups (raid_id,member_id,state,updated_at) VALUES (1,'m1','in','today'); INSERT INTO assignments (raid_id,boss,member_id,role_text) VALUES (1,'Keeper','m1','interrupts'); UPDATE characters SET class='paladin' WHERE id=1");
  assert.match(await (await call("strategies", { now: BEFORE })).text(), /harm,nodead\] Rebuke/u);
  f.database.exec("UPDATE characters SET class='shaman' WHERE id=1; UPDATE assignments SET role_text='dispels'");
  assert.match(await (await call("strategies", { now: BEFORE })).text(), /harm,nodead\] Purge/u);
});

test("only current season settled official kills contribute to boss lore", async t => {
  const { f, call } = await fixture(t);
  const kills = async () => Schema.decodeUnknownSync(Schema.Struct({ boss_kills: Schema.Record(Schema.String, Schema.Int) }))(await (await call("ledger")).json()).boss_kills;

  f.database.exec("INSERT INTO raid_bosses (raid_id,boss,position,status) VALUES (1,'|Keeper',1,'killed'),(1,'Wipe',2,'progress')");
  assert.deepEqual(await kills(), {});
  f.database.exec("INSERT INTO addon_raid_settlements (raid_id,state,last_upload_at,updated_at) VALUES (1,'settled','today','today')");
  assert.deepEqual(await kills(), { "||Keeper": 1 });
  f.database.exec("UPDATE raids SET held_until='later'");
  assert.deepEqual(await kills(), {});
  f.database.exec("UPDATE raids SET held_until=NULL,is_optional=1");
  assert.deepEqual(await kills(), {});
  f.database.exec("UPDATE raids SET is_optional=0; UPDATE qm_seasons SET status='closed'; INSERT INTO qm_seasons (name,status,seed,started_by,started_at) VALUES ('Next','open','next','gm','2026-09-19')");
  assert.deepEqual(await kills(), {});
});

test("only confirmed owners share lockouts and unsharing removes the saved list", async t => {
  const { f, call, other, roster } = await fixture(t);
  const lock = { instance_name: "Barrow|T", lockout_id: 42, reset_at: Date.parse(UPLOAD) / 1000 + 600, max_players: 10, killed_bosses: ["|Keeper"] };
  const body = { character_name: "Alder Stone", shared: true, lockouts: [lock] };

  assert.equal((await call("lockouts", { body })).status, 403);
  await roster();
  assert.equal((await call("lockouts", { key: other, body })).status, 403);
  assert.equal((await call("lockouts", { body: { ...body, extra: true } })).status, 400);
  assert.equal((await call("lockouts", { body: { ...body, character_name: "x".repeat(33000) } })).status, 413);
  assert.equal((await call("lockouts", { body })).status, 200);
  const response = await call("lockouts", { key: other });

  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await response.json(), { lockouts: [{ ...lock, instance_name: "Barrow||T", killed_bosses: ["||Keeper"], character_name: "Alder Stone", class: "warrior", role: "melee" }] });
  assert.equal((await call("lockouts", { etag: response.headers.get("etag") })).status, 304);
  assert.match(await (await call("sync-bundle")).text(), /Barrow\|\|T/u);
  assert.deepEqual(await (await call("lockouts", { now: "2026-09-18T19:20:00Z" })).json(), { lockouts: [] });
  f.database.exec("UPDATE members SET left_at='gone' WHERE id='m1'");
  assert.deepEqual(await (await call("lockouts", { key: other })).json(), { lockouts: [] });
  f.database.exec("UPDATE members SET left_at=NULL WHERE id='m1'; UPDATE characters SET archived_at='gone' WHERE id=1");
  assert.deepEqual(await (await call("lockouts")).json(), { lockouts: [] });
  assert.equal((await call("lockouts", { body: { ...body, shared: false } })).status, 200);
  assert.equal(f.database.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'qm:lockouts:%'").get()?.["n"], 0);
});

test("bench spans require a live officer device, a confirmed full name and a unique command", async t => {
  const { f, call, roster } = await fixture(t);
  const key = await f.deviceToken("officer");
  const body = { command_id: "stamp", raid_id: 1, character_name: "Alder Stone", from_minute: 5, to_minute: 600 };

  assert.equal((await call("bench", { body })).status, 401);
  assert.equal((await call("bench", { body, key })).status, 403);
  await roster();
  assert.equal((await call("bench", { key, body: { ...body, character_name: "Alder" } })).status, 403);

  for (const span of [{ from_minute: -1 }, { to_minute: 5 }, { to_minute: 601 }]) {
    assert.equal((await call("bench", { key, body: { ...body, ...span } })).status, 400);
  }

  assert.equal((await call("bench", { key, body: { ...body, command_id: "x".repeat(33000) } })).status, 413);
  f.database.exec("CREATE TRIGGER unavailable BEFORE INSERT ON raid_bench_marks BEGIN SELECT RAISE(ABORT,'transient'); END");
  assert.equal((await call("bench", { key, body })).status, 503);
  f.database.exec("DROP TRIGGER unavailable");
  assert.equal((await call("bench", { key, body })).status, 200);
  assert.equal(f.database.prepare("SELECT to_minute FROM raid_bench_marks").get()?.["to_minute"], 600);
  assert.equal((await call("bench", { key, body: { ...body, to_minute: 20 } })).status, 409);
  assert.equal((await call("bench", { key, body: { ...body, command_id: "stamp2", to_minute: 60 } })).status, 200);
  assert.equal((await call("bench", { key, body })).status, 200);
  assert.equal(f.database.prepare("SELECT to_minute FROM raid_bench_marks").get()?.["to_minute"], 60);
  assert.match(await (await call("state", { key })).text(), /"bench_nights_30d":\{\}/u);
  f.database.exec("INSERT INTO addon_raid_settlements (raid_id,state,last_upload_at,updated_at) VALUES (1,'settled','today','today')");
  assert.match(await (await call("state", { key })).text(), /"bench_nights_30d":\{"Alder Stone":1\}/u);
  const sync = await call("sync", { key, body: { install_id: INSTALL_TWO, events: [] } });

  assert.match(await sync.text(), /"bench_nights_30d":\{"Alder Stone":1\}/u);
  assert.doesNotMatch(await (await call("ledger")).text(), /bench_nights_30d/u);
  f.database.exec("UPDATE raids SET held_until='later'");
  assert.match(await (await call("state", { key })).text(), /"bench_nights_30d":\{\}/u);
  const onBody = () => f.database.exec("UPDATE members SET rank='member' WHERE id='officer'");

  assert.equal((await call("bench", { key, body, onBody })).status, 403);
});

test("a bounty retry after a lost batch response cannot restore a goal the member later cleared", async t => {
  const { call, f } = await fixture(t);
  const body = { command_id: "save", op: "add_goal", goal: "Ring" };
  assert.ok(f.d1.batch);
  const batch = f.d1.batch.bind(f.d1);

  t.mock.method(f.d1, "batch", async (statements: Parameters<typeof batch>[0]) => {
    await batch(statements);
    throw new Error("Lost response");
  }, { times: 1 });
  assert.equal((await call("bounties/action", { body })).status, 503);
  assert.match(await (await call("bounties")).text(), /Ring/u);
  assert.equal((await call("bounties/action", { body: { command_id: "clear", op: "clear_goal" } })).status, 200);
  assert.equal((await call("bounties/action", { body })).status, 200);
  assert.doesNotMatch(await (await call("bounties")).text(), /Ring/u);
});

test("a live stamp can omit the raid only when one official raid is active", async t => {
  const { call, f, roster } = await fixture(t);
  const key = await f.deviceToken("officer");
  const span = { character_name: "Alder Stone", from_minute: 0, to_minute: 20 };

  await roster();
  assert.equal((await call("bench", { key, body: { ...span, command_id: "none" } })).status, 409);
  f.database.exec("UPDATE raids SET ends_at='2026-09-18T21:00:00Z', status='planned'");
  assert.equal((await call("bench", { key, body: { ...span, command_id: "one" } })).status, 200);
  f.database.exec("INSERT INTO raids (id,starts_at,ends_at,instance,size,status) VALUES (2,'2026-09-18T18:00:00Z','2026-09-18T20:30:00Z','Other',10,'planned')");
  assert.equal((await call("bench", { key, body: { ...span, command_id: "two" } })).status, 409);
});

const stamp = { command_id: "original", raid_id: 1, character_name: "Alder Stone", from_minute: 40, to_minute: 110 };

test("a settled bench correction recounts attendance and a failed recount permits retry", async t => {
  const { f, call, roster } = await fixture(t);
  const key = await f.deviceToken("officer");
  const minutes = () => f.database.prepare("SELECT minutes FROM attendance WHERE member_id='m1'").get()?.["minutes"];

  await roster();
  await f.store(await f.device("officer"), INSTALL_TWO, Array.from({ length: 8 }, (_, i) => raidRoster(i + 1, i * 300, ["Alder Stone"])));
  assert.equal((await call("bench", { key, body: stamp })).status, 200);
  assert.equal((await f.settle(DEADLINE)).outcome, "settled");
  assert.equal(minutes(), 110);
  assert.match(await (await call("ledger", { now: DEADLINE })).text(), /"credited_count":1/u);

  const body = { ...stamp, command_id: "correct", to_minute: 45 };

  f.database.exec("CREATE TRIGGER fault BEFORE UPDATE ON attendance BEGIN SELECT RAISE(ABORT,'transient'); END");
  assert.equal((await call("bench", { key, body, now: DEADLINE })).status, 503);
  assert.equal(minutes(), 110);
  f.database.exec("DROP TRIGGER fault");
  assert.equal((await call("bench", { key, body, now: DEADLINE })).status, 200);
  assert.equal(minutes(), 45);
  assert.match(await (await call("ledger", { now: DEADLINE })).text(), /"credited_count":0/u);
});

test("bench retries replay the receipt after the roster expires", async t => {
  const { f, call, roster } = await fixture(t);
  const key = await f.deviceToken("officer");
  const now = "2026-09-19T08:10:00.000Z";

  await roster();
  assert.equal((await call("bench", { key, body: stamp })).status, 200);
  assert.equal((await call("bench", { key, now, body: stamp })).status, 200);
  assert.equal((await call("bench", { key, now, body: { ...stamp, to_minute: 90 } })).status, 409);
  assert.equal((await call("bench", { key, now, body: { ...stamp, command_id: "new" } })).status, 403);
});

test("a withdrawal removes a renamed character's lockouts before the next roster scan", async t => {
  const { f, call, roster } = await fixture(t);

  await roster();
  assert.equal((await call("lockouts", { body: { character_name: "Alder Stone", shared: true, lockouts: [] } })).status, 200);
  f.database.exec("UPDATE characters SET last_name='Hill' WHERE id=1");
  assert.equal((await call("lockouts", { body: { character_name: "Alder Hill", shared: false, lockouts: [] } })).status, 200);
  assert.equal(f.count("SELECT count(*) AS n FROM settings WHERE key='qm:lockouts:m1:1'"), 0);
});

test("a bundle reads the confirmed roster once", async t => {
  const { f, call, roster } = await fixture(t);

  await roster();
  const prepare = t.mock.method(f.d1, "prepare");

  assert.equal((await call("sync-bundle")).status, 200);
  assert.equal(prepare.mock.calls.filter(({ arguments: [sql] }) => sql.includes("SELECT e.payload, s.scan_at")).length, 1);
});

const takeover = "2026-09-18T19:13:00.000Z";

function delayBatch(t: TestContext, f: Awaited<ReturnType<typeof openFixture>>, before: () => Promise<void>) {
  assert.ok(f.d1.batch);
  const batch = f.d1.batch.bind(f.d1);

  t.mock.method(f.d1, "batch", async (statements: Parameters<typeof batch>[0]) => {
    await before();

    return batch(statements);
  }, { times: 1 });
}

test("a delayed bench batch cannot overwrite a correction after takeover", async t => {
  const { f, call, roster } = await fixture(t);
  const key = await f.deviceToken("officer");

  await roster();
  delayBatch(t, f, async () => {
    assert.equal((await call("bench", { key, body: stamp, now: takeover })).status, 200);
    const body = { ...stamp, command_id: "later", to_minute: 45 };

    assert.equal((await call("bench", { key, body, now: takeover })).status, 200);
  });
  const response = await call("bench", { key, body: stamp });

  assert.equal(f.database.prepare("SELECT to_minute FROM raid_bench_marks").get()?.["to_minute"], 45);
  assert.equal(response.status, 200);
});

test("a delayed bounty batch cannot restore a goal after takeover and a clear", async t => {
  const { call, f } = await fixture(t);
  const body = { command_id: "save", op: "add_goal", goal: "Ring" };

  delayBatch(t, f, async () => {
    assert.equal((await call("bounties/action", { body, now: takeover })).status, 200);
    assert.equal((await call("bounties/action", { body: { command_id: "clear", op: "clear_goal" }, now: takeover })).status, 200);
  });
  assert.equal((await call("bounties/action", { body })).status, 200);
  assert.equal(f.count("SELECT count(*) AS n FROM bounty_needs"), 0);
});

test("a failed clear keeps the recruit and run until the retry succeeds", async t => {
  const { call, f } = await fixture(t);
  const body = { command_id: "clear", op: "clear_goal" };

  f.database.exec(`INSERT INTO bounty_runs (id, need_key, label, channel_id, message_id, created_at, updated_at)
      VALUES ('run000000010','ring','Ring','900000000000000001','900000000000000002','${UPLOAD}','${UPLOAD}');
    INSERT INTO bounty_needs VALUES ('m1',1,'ring','Ring','${UPLOAD}'),('m2',1,'ring','Ring','${UPLOAD}');
    INSERT INTO bounty_run_members (run_id, member_id, role, need_key, joined_at)
      VALUES ('run000000010','m1','recruit','ring','${UPLOAD}'),('run000000010','m2','recruit','ring','${UPLOAD}');
    CREATE TRIGGER fault BEFORE DELETE ON bounty_needs BEGIN SELECT RAISE(ABORT,'transient'); END`);
  assert.equal((await call("bounties/action", { body })).status, 503);
  assert.equal(f.count("SELECT count(*) AS n FROM bounty_run_members WHERE ended_at IS NULL"), 2);
  f.database.exec("DROP TRIGGER fault");
  assert.equal((await call("bounties/action", { body })).status, 200);
  assert.equal(f.count("SELECT count(*) AS n FROM bounty_run_members WHERE ended_at IS NULL"), 0);
  assert.equal(f.count("SELECT count(*) AS n FROM bounty_runs WHERE state='cancelled'"), 1);
});

test("rollback archives long bench spans and leaves only credit through minute 120", async t => {
  const { f } = await fixture(t);

  f.database.exec(`INSERT INTO raid_bench_marks VALUES (1,'m1',130,230,'gm','${UPLOAD}'),
    (1,'m2',70,200,'gm','${UPLOAD}'),(1,'m3',30,90,'gm','${UPLOAD}')`);
  const legacyCredits = () => f.count(`SELECT count(*) AS n FROM raid_bench_marks WHERE to_minute - from_minute >= ${CREDITED_MINUTES}`);

  assert.equal(legacyCredits(), 3);
  const rollback = readFileSync(new URL("../../../scripts/rollback-live-bench.sql", import.meta.url), "utf8");

  f.database.exec(rollback);
  f.database.exec(rollback);
  assert.equal(legacyCredits(), 1);
  assert.equal(f.count("SELECT count(*) AS n FROM raid_bench_marks WHERE to_minute > 120"), 0);
  assert.deepEqual(f.rows("SELECT to_minute FROM raid_bench_marks ORDER BY member_id").map(row => row["to_minute"]), [120, 90]);
  assert.deepEqual(f.rows("SELECT to_minute FROM raid_bench_archive ORDER BY member_id").map(row => row["to_minute"]), [230, 200]);
});

test("sync-bundle fails cleanly instead of returning HTTP 200 or advancing seq when a D1 batch fails or truncates", async t => {
  const modes = ["failed_statement", "truncated_batch"] as const;

  for (const mode of modes) {
    const { f, call } = await fixture(t);
    assert.ok(f.d1.batch);
    const batch = f.d1.batch.bind(f.d1);

    t.mock.method(f.d1, "batch", async (statements: Parameters<typeof batch>[0]) => {
      const results = await batch(statements);

      if (statements.length === 8) {
        return mode === "failed_statement"
          ? results.map((entry, index) => index === 1 ? { ...entry, success: false } : entry)
          : results.slice(0, 7);
      }

      return results;
    }, {});

    const response = await call("sync-bundle");

    assert.equal(response.status, 503, mode);
    assert.equal(f.count("SELECT count(*) AS n FROM settings WHERE key = 'qm:bundle:m1'"), 0, `${mode} must not advance seq`);
  }
});

for (const path of ["orders/lists", "orders/available", "orders/mine", "orders/requested"]) {
  test(`${path} returns 401 when the member departs mid-request`, async t => {
    const { f, call } = await fixture(t);
    const prepare = f.d1.prepare.bind(f.d1);
    let departed = false;

    t.mock.method(f.d1, "prepare", (sql: string) => {
      if (!departed && sql.includes("FROM guild_work_orders o")) {
        departed = true;
        f.database.exec("UPDATE members SET left_at='gone' WHERE id='m1'");
      }

      return prepare(sql);
    });

    assert.equal((await call(path)).status, 401, path);
  });
}

test("work order POST routes return 401 when the member departs during body read or owner lookup", async t => {
  {
    const { f, call } = await fixture(t);
    const onBody = () => f.database.exec("UPDATE members SET left_at='gone' WHERE id='m1'");

    assert.equal((await call("orders", {
      body: { request_key: "departed-1", recipe: "Runecloth Bag", quantity: 1, materials: "have" },
      onBody,
    })).status, 401);
    assert.equal(f.count("SELECT count(*) AS n FROM guild_work_orders"), 0);
  }

  {
    const { f, call } = await fixture(t);
    const onBody = () => f.database.exec("UPDATE members SET left_at='gone' WHERE id='m1'");

    assert.equal((await call("orders/claim", {
      body: { order_id: "wo_missing", command_id: "cmd-departed" },
      onBody,
    })).status, 401);
  }

  {
    const { f, call } = await fixture(t);
    const onBody = () => f.database.exec("UPDATE members SET left_at='gone' WHERE id='m1'");

    assert.equal((await call("orders/owner", {
      body: { character: "Alder Stone" },
      onBody,
    })).status, 401);
  }

  {
    const { f, call } = await fixture(t);
    const prepare = f.d1.prepare.bind(f.d1);
    let departed = false;

    t.mock.method(f.d1, "prepare", (sql: string) => {
      if (!departed && sql.includes("FROM characters")) {
        departed = true;
        f.database.exec("UPDATE members SET left_at='gone' WHERE id='m1'");
      }

      return prepare(sql);
    });

    assert.equal((await call("orders/owner", { body: { character: "Alder Stone" } })).status, 401);
  }
});
