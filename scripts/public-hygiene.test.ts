import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  extractIdentifierTokens,
  formatViolations,
  hashHygieneToken,
  isBinaryBuffer,
  isLockfilePath,
  isSyntheticSnowflake,
  PUBLIC_HYGIENE_RULES,
  runCli,
  scanEntries,
  scanRepository,
  type RepoTextEntry,
  type ScanContext,
} from "./public-hygiene.ts";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

const EMPTY_CONTEXT: ScanContext = {
  allowedGuildSnowflakes: new Set<string>(),
  overwritesChannelSnowflakes: new Set<string>(),
};

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "tiger-public-hygiene-"));

  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function initGitRepo(dir: string, files: Readonly<Record<string, string | Buffer>>): void {
  execFileSync("git", ["init", "-q"], { cwd: dir });

  for (const [relativePath, content] of Object.entries(files)) {
    const absPath = join(dir, relativePath);

    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content);
  }

  execFileSync("git", ["add", "."], { cwd: dir });
}

function scanSingle(file: string, text: string, context: ScanContext = EMPTY_CONTEXT) {
  const entries: readonly RepoTextEntry[] = [{ file, text }];

  return scanEntries(entries, context);
}

test("PUBLIC_HYGIENE_RULES exposes all seven required rules", () => {
  assert.deepEqual(
    PUBLIC_HYGIENE_RULES.map((rule) => rule.id),
    [
      "no-tailnet-host",
      "no-personal-home-path",
      "no-raw-secret-pattern",
      "no-private-design-repo",
      "no-internal-homelab",
      "no-editorial-model-notes",
      "no-real-snowflake-in-docs-or-tests",
    ],
  );
});

test("no-tailnet-host rejects MagicDNS domains and allows generic hostnames", () => {
  const bad = scanSingle("docs/deploy.md", "Preview at https://workstation.tail9a4c2.ts.net/app\n");

  assert.equal(bad.length, 1);
  assert.equal(bad[0]?.rule, "no-tailnet-host");
  assert.equal(bad[0]?.line, 1);
  assert.match(bad[0]?.message ?? "", /Fix:/u);

  const clean = scanSingle("docs/deploy.md", "Preview at https://preview.example.com/app\n");

  assert.deepEqual(clean, []);
});

test("no-personal-home-path rejects personal user paths and allows standard placeholders", () => {
  const badLinux = scanSingle("docs/setup.md", "Export from /home/alice/projects/repo\n");

  assert.equal(badLinux.length, 1);
  assert.equal(badLinux[0]?.rule, "no-personal-home-path");
  assert.match(badLinux[0]?.message ?? "", /Fix:/u);

  const badMac = scanSingle("scripts/example.ts", 'const dir = "/Users/jdoe/Library/Caches";\n');

  assert.equal(badMac.length, 1);
  assert.equal(badMac[0]?.rule, "no-personal-home-path");
  assert.match(badMac[0]?.message ?? "", /Fix:/u);

  const clean = scanSingle(
    "docs/setup.md",
    [
      "/home/runner/work/repo",
      "/home/user/projects/repo",
      "/home/dev/workspace",
      "/Users/example/Library",
      "/Users/Shared/Battle.net/World of Warcraft",
    ].join("\n"),
  );

  assert.deepEqual(clean, []);
});

test("no-personal-home-path still rejects real user paths inside Go uploader tests", () => {
  const bad = scanSingle(
    "tools/qm-uploader/internal/shortcut/shortcut_test.go",
    'exe := "/home/alice/.local/share/app"\n',
  );

  assert.equal(bad.length, 1);
  assert.equal(bad[0]?.rule, "no-personal-home-path");

  const allowedSynthetic = scanSingle(
    "tools/qm-uploader/internal/shortcut/shortcut_test.go",
    'exe := "/home/fern/.local/share/app"\n',
  );

  assert.deepEqual(allowedSynthetic, []);
});

test("no-raw-secret-pattern rejects tokens, private keys, and live Discord webhooks without echoing raw values", () => {
  const syntheticGhp = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
  const syntheticGho = ["gho", "B1c2D3e4F5g6H7i8J9k0L1m2N3o4P5q6R7s8"].join("_");
  const syntheticFinePat = ["github", "pat", "11AAAAAA00000000000000_BBBBBBBBBBBBBBBBBBBB"].join("_");
  const syntheticSk = ["sk", "AbCdEfGhIjKlMnOpQrStUvWxYz012345"].join("-");
  const syntheticGoogle = ["AIza", "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q"].join("");
  const syntheticSlack = ["xoxb", "10000000000", "20000000000", "AbCdEfGhIjKlMnOp"].join("-");
  const syntheticPem = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
  const syntheticOpenSshPem = ["-----BEGIN ", "OPENSSH PRIVATE KEY-----"].join("");

  const syntheticWebhook = [
    "https://discord.com/api/webhooks/",
    "100000000000000001/",
    "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_abc",
  ].join("");

  const cases: readonly string[] = [
    syntheticGhp,
    syntheticGho,
    syntheticFinePat,
    syntheticSk,
    syntheticGoogle,
    syntheticSlack,
    syntheticPem,
    syntheticOpenSshPem,
    syntheticWebhook,
  ];

  for (const sample of cases) {
    const violations = scanSingle("apps/bot/src/example.ts", `const token = "${sample}";\n`);

    assert.equal(violations.length, 1, `expected violation for secret kind sample`);
    assert.equal(violations[0]?.rule, "no-raw-secret-pattern");
    assert.match(violations[0]?.message ?? "", /Fix:/u);
    assert.equal(violations[0]?.message.includes(sample), false, "message must not echo raw secret");
  }

  const clean = scanSingle(
    "apps/bot/test/example.ts",
    [
      'const slug = "sk-waiting-thread";',
      'const recipe = "flask-of-the-titans";',
      'const url = "https://discord.com/api/v10/webhooks/${APPLICATION_ID}/interaction-token/messages/@original";',
    ].join("\n"),
  );

  assert.deepEqual(clean, []);
});

test("no-private-design-repo rejects vestigial design repo references", () => {
  const badRepo = scanSingle("docs/architecture.md", "Synced from tiger-team-design repo.\n");

  assert.equal(badRepo.length, 1);
  assert.equal(badRepo[0]?.rule, "no-private-design-repo");
  assert.match(badRepo[0]?.message ?? "", /Fix:/u);

  const badKey = scanSingle(".github/workflows/ci.yml", "token: ${{ secrets.DESIGN_DEPLOY_KEY }}\n");

  assert.equal(badKey.length, 1);
  assert.equal(badKey[0]?.rule, "no-private-design-repo");

  const clean = scanSingle("docs/architecture.md", "Uses in-repo design tokens.\n");

  assert.deepEqual(clean, []);
});

test("no-internal-homelab matches hashed lowercased identifier tokens while keeping hyphenated slugs intact", () => {
  const syntheticBlockedTokens = [
    "synthetic-homelab-box",
    "labnode99",
    "synthetic-stack-gate",
  ];

  const contextWithSyntheticHashes: ScanContext = {
    ...EMPTY_CONTEXT,
    blockedTermHashes: new Set(syntheticBlockedTokens.map((token) => hashHygieneToken(token))),
  };

  assert.deepEqual(
    extractIdentifierTokens("Runs on https://host.synthetic-homelab-box.example/path (LABNODE99, synthetic_stack_gate, synthetic-stack-gate)!"),
    ["Runs", "on", "https", "host", "synthetic-homelab-box", "example", "path", "LABNODE99", "synthetic", "stack", "gate", "synthetic-stack-gate"],
  );

  for (const sample of ["synthetic-homelab-box", "SYNTHETIC-HOMELAB-BOX", "LabNode99", "synthetic-stack-gate"]) {
    const violations = scanSingle("docs/ops.md", `Runs on (${sample}) host.\n`, contextWithSyntheticHashes);

    assert.equal(violations.length, 1, `expected violation for ${sample}`);
    assert.equal(violations[0]?.rule, "no-internal-homelab");
    assert.match(violations[0]?.message ?? "", /Fix:/u);
  }

  const partialSlugClean = scanSingle(
    "docs/ops.md",
    "Runs on synthetic-homelab-box-extra and synthetic-stack hosts.\n",
    contextWithSyntheticHashes,
  );

  assert.deepEqual(partialSlugClean, []);

  const clean = scanSingle("docs/ops.md", "Runs on hosted CI workers and Cloudflare Workers.\n", contextWithSyntheticHashes);

  assert.deepEqual(clean, []);
});

test("no-editorial-model-notes rejects internal AI notes in site content while keeping privacy disclosure clean", () => {
  const terms = ["neon-audit", "Fable", "Astra", "Neon", "Codex", "Claude"];

  for (const term of terms) {
    const violations = scanSingle("apps/site/src/content/site-copy.md", `Reviewed by ${term}.\n`);

    assert.equal(violations.length, 1, `expected violation for ${term}`);
    assert.equal(violations[0]?.rule, "no-editorial-model-notes");
    assert.match(violations[0]?.message ?? "", /Fix:/u);
  }

  const privacyDisclosure = scanSingle(
    "apps/site/src/content/privacy.md",
    "Enabled AI features can send your message to the configured Claude model service through a private gateway.\n",
  );

  assert.deepEqual(privacyDisclosure, []);

  const privacyEditorialNote = scanSingle(
    "apps/site/src/content/privacy.md",
    "Editorial note from Claude: tighten this paragraph.\n",
  );

  assert.equal(privacyEditorialNote.length, 1);
  assert.equal(privacyEditorialNote[0]?.rule, "no-editorial-model-notes");

  const outsideSiteContent = scanSingle("docs/agent.md", "Configured Claude model routing.\n");

  assert.deepEqual(outsideSiteContent, []);
});

test("no-real-snowflake-in-docs-or-tests rejects real-looking snowflakes and allows synthetic IDs", () => {
  const realLookingIdA = "482917364501928374";
  const realLookingIdB = "318492756104839261";

  const scopedFiles = [
    "README.md",
    "AGENTS.md",
    "SPEC.md",
    ".github/SECURITY.md",
    "apps/site/src/content/site-copy.md",
    "docs/guide.md",
    "addon/SYNC.md",
    "apps/bot/test/example.test.ts",
    "addon/test/example.test.lua",
    "apps/bot/test/helper.ts",
    "packages/core/test/helper.ts",
    "apps/relay/test/helper.ts",
  ];

  for (const file of scopedFiles) {
    const violations = scanSingle(file, `const userId = "${realLookingIdA}";\n`);

    assert.equal(violations.length, 1, `expected snowflake violation in ${file}`);
    assert.equal(violations[0]?.rule, "no-real-snowflake-in-docs-or-tests");
    assert.match(violations[0]?.message ?? "", /Fix:/u);
  }

  const cleanSynthetic = scanSingle(
    "apps/bot/test/example.test.ts",
    [
      'const a = "100000000000000001";',
      'const b = "999999999999999999";',
      'const c = "123456789012345678";',
      'const d = "223456789012345678";',
      'const e = "7019999999999999999";',
      'const f = "920000000000090000";',
      'const g = "911111111111111111";',
    ].join("\n"),
  );

  assert.deepEqual(cleanSynthetic, []);

  const contextWithGuildIds: ScanContext = {
    allowedGuildSnowflakes: new Set<string>([realLookingIdB]),
    overwritesChannelSnowflakes: new Set<string>(),
  };

  assert.deepEqual(scanSingle("apps/bot/test/example.test.ts", `const guild = "${realLookingIdB}";\n`, contextWithGuildIds), []);
  assert.equal(scanSingle("docs/guide.md", `Guild ${realLookingIdB}\n`, contextWithGuildIds).length, 1);

  assert.equal(isSyntheticSnowflake("100000000000000001"), true);
  assert.equal(isSyntheticSnowflake("123456789012345678"), true);
  assert.equal(isSyntheticSnowflake(realLookingIdA), false);
});

test("no-real-snowflake-in-docs-or-tests rejects personal user ID literals in apps/bot/prod-vars.ts", () => {
  const prodVarsWithPersonalIds = [
    "export const PROD_VARS = {",
    '  DISCORD_GUILD_ID: "1589273645102938471",',
    '  DISCORD_RAID_CHANNEL_ID: "1589273645102938472",',
    '  DISCORD_PROFILE_CONTACT_ID: "482917364501928374",',
    '  ALERT_DM_USER_ID: "100000000000000002",',
    '  CUSTOM_USER_ID: "318492756104839261",',
    "} as const;",
  ].join("\n");

  const violations = scanSingle("apps/bot/prod-vars.ts", prodVarsWithPersonalIds);

  assert.equal(violations.length, 3);
  assert.deepEqual(
    violations.map((item) => item.line),
    [4, 5, 6],
  );

  for (const item of violations) {
    assert.equal(item.rule, "no-real-snowflake-in-docs-or-tests");
    assert.match(item.message, /Fix:/u);
  }

  const cleanProdVars = [
    "export const PROD_VARS = {",
    '  DISCORD_GUILD_ID: "1589273645102938471",',
    '  DISCORD_RAID_CHANNEL_ID: "1589273645102938472",',
    '  DISCORD_RANK_ROLE_IDS: \'{"officer":"1589273645102938473"}\',',
    '  WCL_GUILD_ID: "835194",',
    "} as const;",
  ].join("\n");

  assert.deepEqual(scanSingle("apps/bot/prod-vars.ts", cleanProdVars), []);
});

test("scanRepository skips lockfiles and binary files and rejects personal user IDs in PROD_VARS and tests", () => {
  withTempDir((dir) => {
    const guildId = "1589273645102938471";
    const personalUserId = "482917364501928374";

    initGitRepo(dir, {
      "apps/bot/prod-vars.ts": [
        "export const PROD_VARS = {",
        `  DISCORD_GUILD_ID: "${guildId}",`,
        `  ALERT_DM_USER_ID: "${personalUserId}",`,
        "} as const;",
      ].join("\n"),
      "apps/bot/test/clean.test.ts": `export const id = "${guildId}";\n`,
      "apps/bot/test/leak.test.ts": `export const user = "${personalUserId}";\n`,
      "package-lock.json": `{"note": "box.tail12ab.ts.net"}\n`,
      "assets/logo.bin": Buffer.from([0x00, 0x01, 0x02, ...Buffer.from("box.tail12ab.ts.net")]),
    });

    const violations = scanRepository(dir);

    assert.equal(violations.length, 2);
    assert.deepEqual(
      violations.map((item) => item.file),
      ["apps/bot/prod-vars.ts", "apps/bot/test/leak.test.ts"],
    );
    assert.equal(violations[0]?.rule, "no-real-snowflake-in-docs-or-tests");
    assert.equal(violations[1]?.rule, "no-real-snowflake-in-docs-or-tests");

    const formatted = formatViolations(violations);

    assert.match(formatted, /apps\/bot\/prod-vars\.ts:3 \[no-real-snowflake-in-docs-or-tests\]/u);
    assert.match(formatted, /apps\/bot\/test\/leak\.test\.ts:1 \[no-real-snowflake-in-docs-or-tests\]/u);
    assert.match(formatted, /Fix:/u);
  });
});

test("isLockfilePath and isBinaryBuffer classify skipped files accurately", () => {
  assert.equal(isLockfilePath("package-lock.json"), true);
  assert.equal(isLockfilePath("tools/coherence/package-lock.json"), true);
  assert.equal(isLockfilePath("flake.lock"), true);
  assert.equal(isLockfilePath("tools/qm-uploader/go.sum"), true);
  assert.equal(isLockfilePath("package.json"), false);

  assert.equal(isBinaryBuffer("image.png", Buffer.from("text")), true);
  assert.equal(isBinaryBuffer("data.txt", Buffer.from([0x61, 0x00, 0x62])), true);
  assert.equal(isBinaryBuffer("docs/readme.md", Buffer.from("clean utf8 text")), false);
});

test("self-exemption applies only to expected pattern literals in public-hygiene files", () => {
  assert.deepEqual(scanSingle("scripts/public-hygiene.ts", 'const re = /\\btiger-team-design\\b/u;\n'), []);

  const contextWithSyntheticHash: ScanContext = {
    ...EMPTY_CONTEXT,
    blockedTermHashes: new Set([hashHygieneToken("synthetic-homelab-box")]),
  };

  const homelabInScript = scanSingle("scripts/public-hygiene.ts", 'const term = "synthetic-homelab-box";\n', contextWithSyntheticHash);

  assert.equal(homelabInScript.length, 1);
  assert.equal(homelabInScript[0]?.rule, "no-internal-homelab");

  const syntheticGhp = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
  const secretInScript = scanSingle("scripts/public-hygiene.ts", `const leak = "${syntheticGhp}";\n`);

  assert.equal(secretInScript.length, 1);
  assert.equal(secretInScript[0]?.rule, "no-raw-secret-pattern");
});

test("runCli returns 0 on the live repository with zero violations", () => {
  const exitCode = runCli(REPO_ROOT, { silent: true });

  assert.equal(exitCode, 0);
});

test("mutating context.blockedTermHashes in place between scanEntries calls detects newly blocked tokens", () => {
  const blockedTermHashes = new Set<string>();

  const context: ScanContext = {
    allowedGuildSnowflakes: new Set<string>(),
    overwritesChannelSnowflakes: new Set<string>(),
    blockedTermHashes,
  };

  const entry: readonly RepoTextEntry[] = [{ file: "docs/ops.md", text: "Runs on synthetic-mutated-host.\n" }];

  assert.deepEqual(scanEntries(entry, context), []);

  blockedTermHashes.add(hashHygieneToken("synthetic-mutated-host"));

  const afterMutation = scanEntries(entry, context);

  assert.equal(afterMutation.length, 1);
  assert.equal(afterMutation[0]?.rule, "no-internal-homelab");
});
