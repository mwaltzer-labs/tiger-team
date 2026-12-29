import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface HygieneViolation {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly message: string;
}

export interface RepoTextEntry {
  readonly file: string;
  readonly text: string;
}

export interface ScanContext {
  readonly allowedGuildSnowflakes: ReadonlySet<string>;
  readonly overwritesChannelSnowflakes: ReadonlySet<string>;
  readonly blockedTermHashes?: ReadonlySet<string>;
}

export interface HygieneRule {
  readonly id: string;
  readonly description: string;
  readonly check: (
    file: string,
    lines: readonly string[],
    context: ScanContext,
  ) => readonly HygieneViolation[];
}

export interface CliOptions {
  readonly silent?: boolean;
}

interface SecretPattern {
  readonly kind: string;
  readonly pattern: RegExp;
}

const DEFAULT_ROOT = fileURLToPath(new URL("../", import.meta.url));

const LOCKFILE_PATTERN =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|flake\.lock|go\.sum|Cargo\.lock)$/u;

const BINARY_EXTENSION_PATTERN =
  /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|eot|otf|pdf|zip|gz|tar|tgz|7z|exe|dll|so|dylib|bin|blp|tga|ogg|mp3|wav|pe|icns|dmg|msi|sqlite|db)$/iu;

const TAILNET_HOST_PATTERN = /[a-z0-9-]+\.tail[0-9a-f]{4,}\.ts\.net/giu;

const HOME_PATH_PATTERN = /(?:\/home\/|\/Users\/)([a-zA-Z0-9._-]+)\//gu;

const PRIVATE_DESIGN_REPO_PATTERN = /\b(?:tiger-team-design|DESIGN_DEPLOY_KEY)\b/gu;

const IDENTIFIER_TOKEN_PATTERN = /[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/gu;

const BLOCKED_INTERNAL_TERM_HASHES: ReadonlySet<string> = new Set([
  "e3da19b853113b154539c506fed9fe37515cae767e4f91eef06e3d24772e86c6",
  "625d6dae2765e1dc6a6f9d8d4e4eded0634713f1bebef7a126a55dc475c0abd0",
  "d48f3e8ffa529ca70b61876199f34d5d5a035138e4741bb5443e509621211eff",
  "5fbfcaa3ddeb2abc9f7eb68dc8d05272b9c0223f671789c9e71effd8c09f23c1",
  "db9354cb70ac6bc3a88c6a3b08c0bfcce8cd56cdd17e1690fe0182a0875f93fb",
  "931ec37628ffad6b468c2e489c1621f777f00525eb33364da6f98b48242a9234",
  "84d9242e31a6ac9a6b626fee9493704f732c96434c35e07902cb29c59fce6772",
]);

const EDITORIAL_MODEL_NOTE_PATTERN = /\b(?:neon-audit|Fable|Astra|Neon|Codex|Claude)\b/gu;

const SNOWFLAKE_PATTERN = /(?<!\d)\d{17,19}(?!\d)/gu;

const SITE_CONTENT_PREFIX = "apps/site/src/content/";

const PRIVACY_POLICY_PATH = "apps/site/src/content/privacy.md";

const PRIVACY_DISCLOSURE_PHRASE = "the configured Claude model service";

const PROD_VARS_PATH = "apps/bot/prod-vars.ts";

const PROD_VARS_GUILD_INFRA_KEY_PATTERN =
  /^\s*DISCORD_(?:APPLICATION|GUILD|[A-Z_]*CHANNEL|[A-Z_]*FORUM|[A-Z_]*ROLE)S?_IDS?\s*:/u;

const PROD_VARS_PERSONAL_USER_KEY_PATTERN =
  /^\s*(?:DISCORD_PROFILE_CONTACT_ID|ALERT_DM_USER_ID)\s*:/u;

const OVERWRITES_SCRIPT_PATH = "apps/bot/scripts/discord-overwrites.ts";

const OVERWRITES_TEST_PATH = "apps/bot/test/discord-overwrites.test.ts";

const ALLOWED_HOME_PATH_PREFIXES: ReadonlySet<string> = new Set([
  "/home/runner/",
  "/home/user/",
  "/home/dev/",
  "/Users/example/",
  "/Users/Shared/",
]);

const ALLOWED_GO_TEST_HOME_USERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["tools/qm-uploader/cmd/qm-installer/main_test.go", new Set(["f"])],
  ["tools/qm-uploader/internal/app/macapp_test.go", new Set(["m"])],
  ["tools/qm-uploader/internal/autostart/autostart_test.go", new Set(["m"])],
  ["tools/qm-uploader/internal/shortcut/shortcut_test.go", new Set(["f", "fern"])],
]);

const SELF_RULE_EXEMPTIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["scripts/public-hygiene.ts", new Set(["no-private-design-repo"])],
  [
    "scripts/public-hygiene.test.ts",
    new Set([
      "no-tailnet-host",
      "no-personal-home-path",
      "no-private-design-repo",
      "no-real-snowflake-in-docs-or-tests",
    ]),
  ],
]);

const SECRET_PATTERNS: readonly SecretPattern[] = [
  { kind: "GitHub classic token", pattern: /\bghp_[A-Za-z0-9]{20,}\b/gu },
  { kind: "GitHub OAuth token", pattern: /\bgho_[A-Za-z0-9]{20,}\b/gu },
  { kind: "GitHub fine-grained token", pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/gu },
  { kind: "API secret key", pattern: /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9]{20,}\b/gu },
  { kind: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/gu },
  { kind: "Slack token", pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/gu },
  {
    kind: "PEM private key header",
    pattern: /-----BEGIN (?:RSA |OPENSSH |EC |PGP |DSA )?PRIVATE KEY-----/gu,
  },
  {
    kind: "Discord webhook URL",
    pattern:
      /https?:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/[A-Za-z0-9._-]{20,}/giu,
  },
];

export function isLockfilePath(file: string): boolean {
  return LOCKFILE_PATTERN.test(file);
}

export function isBinaryBuffer(file: string, content: Buffer): boolean {
  if (BINARY_EXTENSION_PATTERN.test(file)) return true;

  return content.includes(0);
}

export function isSyntheticSnowflake(id: string): boolean {
  if (/(\d)\1{5,}/u.test(id)) return true;

  return /^(?:[0-9]?123456789|[1-9]23456789|987654321)/u.test(id);
}

export function hashHygieneToken(token: string): string {
  return createHash("sha256").update(token.toLowerCase()).digest("hex");
}

export function extractIdentifierTokens(line: string): readonly string[] {
  return collectPatternMatches(IDENTIFIER_TOKEN_PATTERN, line);
}

function isSnowflakeScopedFile(file: string): boolean {
  if (/^[^/]+\.md$/u.test(file)) return true;

  if (file === ".github/SECURITY.md") return true;

  if (file.startsWith(SITE_CONTENT_PREFIX)) return true;

  if (file.startsWith("docs/")) return true;

  if (/^addon\/[^/]+\.md$/u.test(file)) return true;

  if (/(?:^|\/)[^/]+\.test\.(?:ts|lua)$/u.test(file)) return true;

  if (file.startsWith("apps/bot/test/")) return true;

  if (/^packages\/[^/]+\/test\//u.test(file)) return true;

  return file.startsWith("apps/relay/test/");
}

function isExemptFromRule(file: string, ruleId: string): boolean {
  return SELF_RULE_EXEMPTIONS.get(file)?.has(ruleId) ?? false;
}

const RAW_SECRET_PRECHECK_PATTERN =
  /ghp_|gho_|github_pat_|sk-|AIza|xox[baprs]-|PRIVATE KEY-----|webhooks\//iu;

interface BlockedTokenCache {
  readonly byLower: Map<string, boolean>;
  readonly byRaw: Map<string, boolean>;
}

function createBlockedTokenCache(): BlockedTokenCache {
  return {
    byLower: new Map<string, boolean>(),
    byRaw: new Map<string, boolean>(),
  };
}

function isBlockedInternalToken(
  token: string,
  blockedHashes: ReadonlySet<string>,
  cache: BlockedTokenCache,
): boolean {
  const cachedRaw = cache.byRaw.get(token);

  if (cachedRaw !== undefined) return cachedRaw;

  const lower = token.toLowerCase();
  let matched = cache.byLower.get(lower);

  if (matched === undefined) {
    matched = blockedHashes.has(hashHygieneToken(lower));
    cache.byLower.set(lower, matched);
  }

  cache.byRaw.set(token, matched);

  return matched;
}

function isAsciiAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function hasBlockedInternalToken(
  text: string,
  context: ScanContext,
  cache: BlockedTokenCache,
): boolean {
  const blockedHashes = context.blockedTermHashes ?? BLOCKED_INTERNAL_TERM_HASHES;
  const length = text.length;
  let index = 0;

  while (index < length) {
    if (!isAsciiAlnum(text.charCodeAt(index))) {
      index += 1;
      continue;
    }

    const start = index;
    index += 1;

    while (index < length) {
      const code = text.charCodeAt(index);

      if (isAsciiAlnum(code)) {
        index += 1;
      } else if (code === 45 && index + 1 < length && isAsciiAlnum(text.charCodeAt(index + 1))) {
        index += 2;
      } else {
        break;
      }
    }

    const token = text.slice(start, index);

    if (isBlockedInternalToken(token, blockedHashes, cache)) {
      return true;
    }
  }

  return false;
}

function collectPatternMatches(pattern: RegExp, line: string): readonly string[] {
  pattern.lastIndex = 0;
  const found: string[] = [];

  for (let match = pattern.exec(line); match !== null; match = pattern.exec(line)) {
    const value = match[0];

    if (value !== undefined && value.length > 0) found.push(value);

    if (value === undefined || value.length === 0) pattern.lastIndex += 1;
  }

  return found;
}

function checkTailnetHost(file: string, lines: readonly string[]): readonly HygieneViolation[] {
  const found: HygieneViolation[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    for (const match of collectPatternMatches(TAILNET_HOST_PATTERN, line)) {
      found.push({
        file,
        line: index + 1,
        rule: "no-tailnet-host",
        message: `Tailscale MagicDNS host "${match}" is not allowed in tracked files. Fix: replace it with a generic placeholder host (such as example.ts.net) or an environment variable.`,
      });
    }
  }

  return found;
}

function checkPersonalHomePath(file: string, lines: readonly string[]): readonly HygieneViolation[] {
  const found: HygieneViolation[] = [];
  const allowedGoUsers = ALLOWED_GO_TEST_HOME_USERS.get(file);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    HOME_PATH_PATTERN.lastIndex = 0;

    for (let match = HOME_PATH_PATTERN.exec(line); match !== null; match = HOME_PATH_PATTERN.exec(line)) {
      const fullPath = match[0];
      const username = match[1];

      if (fullPath === undefined || username === undefined) continue;

      if (ALLOWED_HOME_PATH_PREFIXES.has(fullPath)) continue;

      if (allowedGoUsers?.has(username) === true) continue;

      found.push({
        file,
        line: index + 1,
        rule: "no-personal-home-path",
        message: `Local home directory path "${fullPath}" is not allowed in tracked files. Fix: use a relative path, $HOME, or a standard placeholder (/home/user/, /home/dev/, /home/runner/, or /Users/example/).`,
      });
    }
  }

  return found;
}

function checkRawSecretPattern(file: string, lines: readonly string[]): readonly HygieneViolation[] {
  const found: HygieneViolation[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    if (!RAW_SECRET_PRECHECK_PATTERN.test(line)) continue;

    for (const entry of SECRET_PATTERNS) {
      entry.pattern.lastIndex = 0;

      if (!entry.pattern.test(line)) continue;

      found.push({
        file,
        line: index + 1,
        rule: "no-raw-secret-pattern",
        message: `Raw secret pattern (${entry.kind}) detected. Fix: revoke and rotate any real credential, remove the literal from the repository, and supply secrets through environment variables or secret bindings.`,
      });
    }
  }

  return found;
}

function checkPrivateDesignRepo(file: string, lines: readonly string[]): readonly HygieneViolation[] {
  const found: HygieneViolation[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    for (const match of collectPatternMatches(PRIVATE_DESIGN_REPO_PATTERN, line)) {
      found.push({
        file,
        line: index + 1,
        rule: "no-private-design-repo",
        message: `Vestigial private design-repository reference "${match}" is not allowed. Fix: remove the reference or link to public in-repo documentation.`,
      });
    }
  }

  return found;
}

function checkInternalHomelab(
  file: string,
  lines: readonly string[],
  context: ScanContext,
  cache: BlockedTokenCache = createBlockedTokenCache(),
): readonly HygieneViolation[] {
  const blockedHashes = context.blockedTermHashes ?? BLOCKED_INTERNAL_TERM_HASHES;
  const found: HygieneViolation[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    IDENTIFIER_TOKEN_PATTERN.lastIndex = 0;

    for (
      let match = IDENTIFIER_TOKEN_PATTERN.exec(line);
      match !== null;
      match = IDENTIFIER_TOKEN_PATTERN.exec(line)
    ) {
      const token = match[0];

      if (token === undefined || token.length === 0) {
        IDENTIFIER_TOKEN_PATTERN.lastIndex += 1;
        continue;
      }

      if (!isBlockedInternalToken(token, blockedHashes, cache)) continue;

      found.push({
        file,
        line: index + 1,
        rule: "no-internal-homelab",
        message: `Internal homelab or work-stack reference "${token}" is not allowed. Fix: replace it with generic public infrastructure terminology or remove the internal note.`,
      });
    }
  }

  return found;
}

function checkEditorialModelNotes(file: string, lines: readonly string[]): readonly HygieneViolation[] {
  if (!file.startsWith(SITE_CONTENT_PREFIX)) return [];

  const found: HygieneViolation[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";

    const line =
      file === PRIVACY_POLICY_PATH ? rawLine.replaceAll(PRIVACY_DISCLOSURE_PHRASE, "") : rawLine;

    for (const match of collectPatternMatches(EDITORIAL_MODEL_NOTE_PATTERN, line)) {
      found.push({
        file,
        line: index + 1,
        rule: "no-editorial-model-notes",
        message: `Internal AI editorial note "${match}" is not allowed in site content. Fix: rewrite the copy in guild-facing language without internal model or audit names.`,
      });
    }
  }

  return found;
}

function checkRealSnowflake(
  file: string,
  lines: readonly string[],
  context: ScanContext,
): readonly HygieneViolation[] {
  if (file === PROD_VARS_PATH) {
    const found: HygieneViolation[] = [];

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      const matches = collectPatternMatches(SNOWFLAKE_PATTERN, line);

      if (matches.length === 0) continue;

      if (PROD_VARS_PERSONAL_USER_KEY_PATTERN.test(line)) {
        for (const match of matches) {
          found.push({
            file,
            line: index + 1,
            rule: "no-real-snowflake-in-docs-or-tests",
            message: `Personal Discord user ID literal "${match}" is not allowed in ${PROD_VARS_PATH}. Fix: remove the literal from ${PROD_VARS_PATH} and supply it through GitHub Actions secrets and Cloudflare Worker secret bindings.`,
          });
        }

        continue;
      }

      if (PROD_VARS_GUILD_INFRA_KEY_PATTERN.test(line)) continue;

      for (const match of matches) {
        if (isSyntheticSnowflake(match)) continue;

        found.push({
          file,
          line: index + 1,
          rule: "no-real-snowflake-in-docs-or-tests",
          message: `Non-infrastructure Discord snowflake "${match}" is not allowed in ${PROD_VARS_PATH}. Fix: keep only guild infrastructure IDs in ${PROD_VARS_PATH} and supply personal IDs through GitHub Actions secrets.`,
        });
      }
    }

    return found;
  }

  if (!isSnowflakeScopedFile(file)) return [];

  const found: HygieneViolation[] = [];
  const allowGuildIds = file.startsWith("apps/bot/test/");
  const allowOverwritesIds = file === OVERWRITES_TEST_PATH;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    for (const match of collectPatternMatches(SNOWFLAKE_PATTERN, line)) {
      if (isSyntheticSnowflake(match)) continue;

      if (allowGuildIds && context.allowedGuildSnowflakes.has(match)) continue;

      if (allowOverwritesIds && context.overwritesChannelSnowflakes.has(match)) continue;

      found.push({
        file,
        line: index + 1,
        rule: "no-real-snowflake-in-docs-or-tests",
        message: `Real-looking Discord snowflake "${match}" is not allowed in documentation or tests. Fix: replace it with a clearly synthetic ID (such as 100000000000000001 or 123456789012345678).`,
      });
    }
  }

  return found;
}

export const PUBLIC_HYGIENE_RULES: readonly HygieneRule[] = [
  {
    id: "no-tailnet-host",
    description: "Reject Tailscale MagicDNS hostnames",
    check: (file, lines) => checkTailnetHost(file, lines),
  },
  {
    id: "no-personal-home-path",
    description: "Reject local personal home directory paths",
    check: (file, lines) => checkPersonalHomePath(file, lines),
  },
  {
    id: "no-raw-secret-pattern",
    description: "Reject raw tokens, private keys, and live Discord webhook URLs",
    check: (file, lines) => checkRawSecretPattern(file, lines),
  },
  {
    id: "no-private-design-repo",
    description: "Reject vestigial private design-repository references",
    check: (file, lines) => checkPrivateDesignRepo(file, lines),
  },
  {
    id: "no-internal-homelab",
    description: "Reject internal homelab, work-stack, and private-vault terms",
    check: (file, lines, context) => checkInternalHomelab(file, lines, context),
  },
  {
    id: "no-editorial-model-notes",
    description: "Reject internal AI editorial notes in apps/site/src/content/**",
    check: (file, lines) => checkEditorialModelNotes(file, lines),
  },
  {
    id: "no-real-snowflake-in-docs-or-tests",
    description: "Reject raw real-looking Discord snowflakes in docs and tests",
    check: (file, lines, context) => checkRealSnowflake(file, lines, context),
  },
];

export function loadScanContext(root: string): ScanContext {
  const allowedGuildSnowflakes = new Set<string>();
  const prodVarsFile = join(root, PROD_VARS_PATH);

  if (existsSync(prodVarsFile)) {
    const content = readFileSync(prodVarsFile, "utf8");

    for (const line of content.split(/\r?\n/u)) {
      if (!PROD_VARS_GUILD_INFRA_KEY_PATTERN.test(line)) continue;

      for (const id of collectPatternMatches(SNOWFLAKE_PATTERN, line)) {
        allowedGuildSnowflakes.add(id);
      }
    }
  }

  const overwritesChannelSnowflakes = new Set<string>();
  const overwritesFile = join(root, OVERWRITES_SCRIPT_PATH);

  if (existsSync(overwritesFile)) {
    const content = readFileSync(overwritesFile, "utf8");

    for (const id of collectPatternMatches(SNOWFLAKE_PATTERN, content)) {
      overwritesChannelSnowflakes.add(id);
    }
  }

  return { allowedGuildSnowflakes, overwritesChannelSnowflakes };
}

function mayMatchRule(
  ruleId: string,
  file: string,
  text: string,
  context: ScanContext,
  blockedTokenCache: BlockedTokenCache,
): boolean {
  if (ruleId === "no-tailnet-host") {
    TAILNET_HOST_PATTERN.lastIndex = 0;

    return TAILNET_HOST_PATTERN.test(text);
  }

  if (ruleId === "no-personal-home-path") {
    return text.includes("/home/") || text.includes("/Users/");
  }

  if (ruleId === "no-raw-secret-pattern") {
    return RAW_SECRET_PRECHECK_PATTERN.test(text);
  }

  if (ruleId === "no-private-design-repo") {
    return text.includes("tiger-team-design") || text.includes("DESIGN_DEPLOY_KEY");
  }

  if (ruleId === "no-internal-homelab") {
    return hasBlockedInternalToken(text, context, blockedTokenCache);
  }

  if (ruleId === "no-editorial-model-notes") {
    if (!file.startsWith(SITE_CONTENT_PREFIX)) return false;

    EDITORIAL_MODEL_NOTE_PATTERN.lastIndex = 0;

    return EDITORIAL_MODEL_NOTE_PATTERN.test(text);
  }

  if (ruleId === "no-real-snowflake-in-docs-or-tests") {
    if (file !== PROD_VARS_PATH && !isSnowflakeScopedFile(file)) return false;

    SNOWFLAKE_PATTERN.lastIndex = 0;

    return SNOWFLAKE_PATTERN.test(text);
  }

  return true;
}

export function scanEntries(
  entries: readonly RepoTextEntry[],
  context: ScanContext,
): readonly HygieneViolation[] {
  const violations: HygieneViolation[] = [];
  const blockedTokenCache = createBlockedTokenCache();

  for (const entry of entries) {
    let lines: readonly string[] | undefined;

    const getLines = (): readonly string[] => {
      lines ??= entry.text.split(/\r?\n/u);

      return lines;
    };

    for (const rule of PUBLIC_HYGIENE_RULES) {
      if (isExemptFromRule(entry.file, rule.id)) continue;

      if (!mayMatchRule(rule.id, entry.file, entry.text, context, blockedTokenCache)) continue;

      const ruleViolations = rule.id === "no-internal-homelab"
        ? checkInternalHomelab(entry.file, getLines(), context, blockedTokenCache)
        : rule.check(entry.file, getLines(), context);

      for (const violation of ruleViolations) {
        violations.push(violation);
      }
    }
  }

  return violations;
}

export function scanRepository(root: string = DEFAULT_ROOT): readonly HygieneViolation[] {
  const listed = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

  const files = listed.split("\0");
  const entries: RepoTextEntry[] = [];

  for (const file of files) {
    if (file === "" || isLockfilePath(file)) continue;

    const absPath = join(root, file);

    if (!existsSync(absPath)) continue;

    const buffer = readFileSync(absPath);

    if (isBinaryBuffer(file, buffer)) continue;

    entries.push({ file, text: buffer.toString("utf8") });
  }

  const context = loadScanContext(root);

  return scanEntries(entries, context);
}

export function formatViolations(violations: readonly HygieneViolation[]): string {
  const lines: string[] = [];

  for (const item of violations) {
    lines.push(`${item.file}:${item.line} [${item.rule}] ${item.message}`);
  }

  if (violations.length > 0) {
    const noun = violations.length === 1 ? "violation" : "violations";

    lines.push(`\npublic-hygiene failed (${violations.length} ${noun}).`);
  }

  return `${lines.join("\n")}\n`;
}

export function runCli(root: string = DEFAULT_ROOT, options: CliOptions = {}): number {
  const violations = scanRepository(root);

  if (violations.length > 0) {
    if (options.silent !== true) process.stderr.write(formatViolations(violations));

    return 1;
  }

  if (options.silent !== true) {
    process.stdout.write(`public-hygiene ok (${PUBLIC_HYGIENE_RULES.length} rules, 0 violations)\n`);
  }

  return 0;
}

const isEntryPoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  process.exitCode = runCli();
}
