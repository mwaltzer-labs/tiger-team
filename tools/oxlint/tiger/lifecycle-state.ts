import path from "node:path";

import { definePlugin, defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";
import { Predicate } from "effect";
import { importVisitors, staticStringValue, unwrapExpression, workspacePath } from "./rule-helpers.ts";

interface RegisteredSingleWriterTable {
  readonly table: string;
  readonly ownerFile: string;
}

interface RegisteredLifecycleTable extends RegisteredSingleWriterTable {
  readonly stateColumn: string;
  readonly states: readonly string[];
  readonly lifecycleModule: string;
}

const LIFECYCLE_TABLES: readonly RegisteredLifecycleTable[] = [
  {
    table: "jobs",
    stateColumn: "state",
    states: ["created", "enqueued", "running", "posting", "done", "failed"],
    ownerFile: "apps/bot/src/stores/jobs-store.ts",
    lifecycleModule: "packages/core/src/lifecycle/job.ts",
  },
  {
    table: "guild_work_orders",
    stateColumn: "state",
    states: ["open", "claimed", "ready", "completed", "cancelled", "expired"],
    ownerFile: "apps/bot/src/stores/work-order-store.ts",
    lifecycleModule: "packages/core/src/lifecycle/work-order.ts",
  },
  {
    table: "event_deletion",
    stateColumn: "state",
    states: ["pending", "complete"],
    ownerFile: "apps/bot/src/events-store.ts",
    lifecycleModule: "packages/core/src/lifecycle/event-delivery.ts",
  },
  {
    table: "event_signup_obligations",
    stateColumn: "status",
    states: ["pending", "discharged"],
    ownerFile: "apps/bot/src/events-signup-owner.ts",
    lifecycleModule: "packages/core/src/lifecycle/signup-obligation.ts",
  },
  {
    table: "discord_admin_effects",
    stateColumn: "state",
    states: ["prepared", "sending", "applied", "failed", "uncertain"],
    ownerFile: "apps/bot/src/stores/operation-journal-store.ts",
    lifecycleModule: "packages/core/src/lifecycle/admin-operation.ts",
  },
  {
    table: "discord_admin_requests",
    stateColumn: "state",
    states: ["pending", "applying", "applied", "rejected", "expired", "failed", "cancelled"],
    ownerFile: "apps/bot/src/stores/admin-store.ts",
    lifecycleModule: "packages/core/src/lifecycle/admin-operation.ts",
  },
];

export const SINGLE_WRITER_TABLES: readonly RegisteredSingleWriterTable[] = [
  ...LIFECYCLE_TABLES,
  {
    table: "bot_requests",
    ownerFile: "apps/bot/src/stores/request-store.ts",
  },
  {
    table: "applications",
    ownerFile: "apps/bot/src/stores/application-store.ts",
  },
  {
    table: "bot_effects",
    ownerFile: "apps/bot/src/stores/effect-store.ts",
  },
];

export const EXEMPT_STATEFUL_TABLES: ReadonlyMap<string, string> = new Map([
  ["addon_awards", "Single-owner settlement record written by addon-settlement-store.ts under settlement lease."],
  ["addon_diagnostic_samples", "Single-owner retry mark written by addon-diagnostics-store.ts with retention pruning in bot-history-store.ts."],
  ["addon_diagnostics", "Single-owner retry mark written by addon-diagnostics-store.ts with retention pruning in bot-history-store.ts."],
  ["addon_raid_settlements", "Two-state settlement row guarded by lease, commit token, and generation (docs/lifecycles.md)."],
  ["addon_reports", "Single-owner retry mark written by addon-report-store.ts with retention pruning in bot-history-store.ts."],
  ["attendance", "Official attendance fact table recording per-raid status (present, late, bench, absent)."],
  ["bis_lists", "Read-only legacy schema retained for historical view queries with no active runtime writers."],
  ["boss_strategies", "Single-owner draft/live strategy table written only by strategy-store.ts with guarded transitions."],
  ["bot_runs", "Three-state run table guarded by lease_owner in run-store.ts and delivery-store.ts (docs/lifecycles.md)."],
  ["bounty_campaigns", "Two-state campaign record written only by bounty-store.ts."],
  ["bounty_runs", "Single-owner open/closed run table written only by bounty-store.ts."],
  ["channel_posts", "Single-owner draft/post table written only by channel-post-store.ts; delivery uses postOnce."],
  ["discord_admin_steps", "Two-state admin step record with single guarded statements (docs/lifecycles.md)."],
  ["discord_admin_undo_effects", "Single-owner undo effect record written only by discord-admin-snapshot-store.ts (docs/lifecycles.md)."],
  ["event_calendar_connections", "Two-state OAuth connection record written only by event-calendar-store.ts."],
  ["event_index", "D1 read projection mirrored from EventObject Durable Object authoritative state."],
  ["event_repeat_creates", "Single-owner repeat-create job written only by event-repeat-store.ts with lease and revision guards (docs/lifecycles.md)."],
  ["event_series", "Series status record updated via guarded transitions in event-series-store.ts and event-raid-store.ts."],
  ["gear_deliveries", "Single-owner three-state delivery record written only by gear-store.ts."],
  ["live_pulls", "Single-owner pull queue written only by pull-store.ts using job-queue claim lease (docs/lifecycles.md)."],
  ["member_goal_checks", "Single-owner goal-check retry record written by member-goal-store.ts with retention pruning in bot-history-store.ts."],
  ["member_goals", "Single-owner member goal table written by member-goal-store.ts with retention pruning in bot-history-store.ts."],
  ["member_live_pulls", "Single-owner member pull queue written only by pull-store.ts using job-queue claim lease (docs/lifecycles.md)."],
  ["member_reminders", "Reminder delivery record written by reminder-store.ts with departure cancellation in guild-sync-store.ts."],
  ["officer_dm_drafts", "Single-owner officer DM draft table written only by officer-dm-store.ts."],
  ["patchbot_items", "Single-owner three-state feed item table written only by patch-store.ts."],
  ["prep_ai_drafts", "Disjoint guarded phases across prep-draft-store.ts and approval-store.ts with attempt and revision guards (docs/lifecycles.md)."],
  ["preparation_actions", "Single-owner action record written only by preparation-store.ts."],
  ["profession_plans", "Two-state character profession plan written only by profession-store.ts with revision guard."],
  ["qm_chain_copy_states", "Append-only JSON snapshot log written only by legendary-reconciliation-store.ts."],
  ["qm_chain_report_states", "Append-only JSON snapshot log written only by legendary-reconciliation-store.ts."],
  ["qm_chain_reports", "Reconciled report projection rebuilt from append-only chain events (docs/lifecycles.md)."],
  ["qm_drops", "Single-owner loot drop record written only by addon-settlement-store.ts with revision and delivery token guards."],
  ["qm_items", "Single-owner three-state loot item classification written only by qm-items-store.ts."],
  ["qm_seasons", "Two-state loot season table written only by quartermaster-store.ts."],
  ["raid_bosses", "Two-state boss kill fact table written only by addon-settlement-store.ts."],
  ["raid_member_responses", "Sequenced projection table reconciled from explicit signups and EventObject decisions."],
  ["raid_roster_proposals", "Single-owner three-state roster proposal table written only by raid-store.ts (docs/lifecycles.md)."],
  ["raids", "Core raid catalog record whose status reflects scheduled, completed, or cancelled raid state."],
  ["review_role_deliveries", "Single-owner retry mark written only by trial-store.ts (docs/lifecycles.md)."],
  ["reviews", "Read-only legacy schema retained for historical view queries with no active runtime writers."],
  ["signup_nudges", "Single-owner nudge delivery ledger written only by signup-store.ts with claim generation guard."],
  ["signups", "Sequenced signup projection reconciled from EventObject and raid commands."],
  ["survey_campaigns", "Single-owner campaign table written only by survey-store.ts with version guard."],
  ["trial_reviews", "Two-state trial review record written only by trial-store.ts with guarded transition (docs/lifecycles.md)."],
]);

interface CompiledSingleWriterTable {
  readonly entry: RegisteredSingleWriterTable;
  readonly writePattern: RegExp;
}

interface CompiledLifecycleTable {
  readonly entry: RegisteredLifecycleTable;
  readonly stateSet: ReadonlySet<string>;
  readonly insertPattern: RegExp;
  readonly stateSqlPattern: RegExp;
  readonly caseAssignPattern: RegExp;
}

const SQL_CONFLICT_CLAUSE = "(?:\\s+OR\\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK))?";

const SQL_SCHEMA_QUALIFIER = "(?:(?:[a-z_][a-z0-9_]*|\"[^\"]+\"|'[^']+'|`[^`]+`|\\[[^\\]]+\\])\\s*\\.\\s*)?";

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/--[^\n]*/gu, " ");
}

function sqlTableRefPattern(table: string): string {
  return `(?:"${table}"|'${table}'|\`${table}\`|\\[${table}\\]|${table}\\b)`;
}

const compiledSingleWriterTables: readonly CompiledSingleWriterTable[] = SINGLE_WRITER_TABLES.map((entry) => ({
  entry,
  writePattern: new RegExp(
    `\\b(?:UPDATE${SQL_CONFLICT_CLAUSE}|(?:INSERT${SQL_CONFLICT_CLAUSE}|REPLACE)\\s+INTO|DELETE\\s+FROM)\\s+${SQL_SCHEMA_QUALIFIER}${sqlTableRefPattern(entry.table)}`,
    "giu",
  ),
}));

const compiledTables: readonly CompiledLifecycleTable[] = LIFECYCLE_TABLES.map((entry) => {
  const statesAlt = entry.states.join("|");

  return {
    entry,
    stateSet: new Set(entry.states.map((state) => state.toLowerCase())),
    insertPattern: new RegExp(
      `\\bINSERT(?:\\s+OR\\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK))?\\s+INTO\\s+${entry.table}\\b`,
      "giu",
    ),
    stateSqlPattern: new RegExp(
      `\\b(?:[a-z_]+\\.)?${entry.stateColumn}\\s*(?:=|<>|!=|\\bIN\\b|\\bNOT\\s+IN\\b)\\s*\\(?\\s*'(?:${statesAlt})'(?:\\s*,\\s*'(?:${statesAlt})')*`,
      "giu",
    ),
    caseAssignPattern: new RegExp(
      `\\b(?:[a-z_]+\\.)?${entry.stateColumn}\\s*=\\s*\\(?\\s*CASE\\b`,
      "giu",
    ),
  };
});

const runtimeSourcePattern = /^(?:apps|packages)\/[^/]+\/src\/.+/u;

const testFilePattern = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;

const declarationFilePattern = /\.d\.[cm]?ts$/u;

const workspacePattern = /(?:^|\/)(?<workspace>(?:apps|packages)\/.+)$/u;

const ddlPattern = /^\s*CREATE\s+(?:TABLE|(?:UNIQUE\s+)?INDEX)\b/iu;

const aliasClausePattern = /^AS\s+[a-z_][a-z0-9_]*\b/iu;

const valuesKeywordPattern = /^VALUES\b/iu;

const selectKeywordPattern = /^SELECT\b/iu;

const selectEndKeywordPattern =
  /^(?:FROM|WHERE|GROUP\s+BY|HAVING|WINDOW|ORDER\s+BY|LIMIT|ON\s+CONFLICT|RETURNING)\b/iu;

const identStartPattern = /^[a-z_]$/iu;

const identCharPattern = /^[a-z0-9_]$/iu;

const whitespacePattern = /^\s$/u;

const cardFlagKeyPattern = /(?:^|:)card-(?:attempt|nonce|unconfirmed|posted)(?=$|:|\b)/gu;

const lifecycleDirPrefix = "packages/core/src/lifecycle/";

const effectActorDirPrefix = `${lifecycleDirPrefix}actors/`;

const postOnceOwnerFile = "packages/core/src/discord/post-once.ts";

const postMarkerSymbol = "hasPostMarker";

const markerScanOwnerFile = "apps/bot/src/events-object.ts";

const ledgerWriteMethods = new Set([
  "setResultRef",
  "beginAttempt",
  "updateAttempt",
  "clearAttempt",
]);

function isRuntimeSourceFile(file: string): boolean {
  if (file.split("/").includes("node_modules")) {
    return false;
  }

  if (!runtimeSourcePattern.test(file)) {
    return false;
  }

  return !file.includes("/test/") && !testFilePattern.test(file) && !declarationFilePattern.test(file);
}

function memberPropertyName(node: ESTree.MemberExpression): string | null {
  if (!node.computed) {
    return node.property.type === "Identifier" ? node.property.name : null;
  }

  return staticStringValue(node.property);
}

function propertyKeyName(node: ESTree.Node, computed: boolean): string | null {
  if (!computed) {
    if (node.type === "Identifier") {
      return node.name;
    }

    return node.type === "Literal" && Predicate.isString(node.value) ? node.value : null;
  }

  return staticStringValue(node);
}

function bindingIdentifierName(node: ESTree.Node): string | null {
  if (node.type === "Identifier") {
    return node.name;
  }

  return node.type === "AssignmentPattern" && node.left.type === "Identifier" ? node.left.name : null;
}

interface TextSpan {
  readonly start: number;
  readonly end: number;
}

interface SqlStringLiteral extends TextSpan {
  readonly raw: string;
  readonly value: string;
}

function skipWhitespace(text: string, start: number): number {
  let index = start;

  while (index < text.length && whitespacePattern.test(text[index] ?? "")) {
    index += 1;
  }

  return index;
}

function skipSqlString(text: string, start: number, limit = text.length): number {
  let index = start + 1;

  while (index < limit) {
    if (text[index] === "'") {
      if (index + 1 < limit && text[index + 1] === "'") {
        index += 2;
        continue;
      }

      return index + 1;
    }

    index += 1;
  }

  return limit;
}

function skipBalancedParens(text: string, start: number): number {
  let depth = 0;
  let index = start;

  while (index < text.length) {
    const ch = text[index];

    if (ch === "'") {
      index = skipSqlString(text, index);
      continue;
    }

    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;

      if (depth === 0) {
        return index + 1;
      }
    }

    index += 1;
  }

  return text.length;
}

function findSqlStringLiterals(text: string, start: number, end: number): readonly SqlStringLiteral[] {
  const literals: SqlStringLiteral[] = [];
  let index = start;

  while (index < end) {
    if (text[index] !== "'") {
      index += 1;
      continue;
    }

    const literalStart = index;
    const literalEnd = skipSqlString(text, literalStart, end);

    if (literalEnd > literalStart + 1 && text[literalEnd - 1] === "'") {
      const raw = text.slice(literalStart, literalEnd);
      const value = raw.slice(1, -1).replaceAll("''", "'");
      literals.push({ end: literalEnd, raw, start: literalStart, value });
    }

    index = literalEnd;
  }

  return literals;
}

function findInsertSelectEnd(text: string, start: number): number {
  let depth = 0;
  let index = start;

  while (index < text.length) {
    const ch = text[index];

    if (ch === "'") {
      index = skipSqlString(text, index);
      continue;
    }

    if (ch === "(") {
      depth += 1;
      index += 1;
      continue;
    }

    if (ch === ")") {
      if (depth > 0) {
        depth -= 1;
      }

      index += 1;
      continue;
    }

    if (depth === 0) {
      if (ch === ";") {
        return index;
      }

      const prev = index > start ? (text[index - 1] ?? "") : "";

      if (!identCharPattern.test(prev) && selectEndKeywordPattern.test(text.slice(index))) {
        return index;
      }
    }

    index += 1;
  }

  return text.length;
}

function findInsertPayloadSpans(text: string, insertPattern: RegExp): readonly TextSpan[] {
  const spans: TextSpan[] = [];

  for (const match of text.matchAll(insertPattern)) {
    let pos = skipWhitespace(text, match.index + match[0].length);
    const aliasMatch = aliasClausePattern.exec(text.slice(pos));

    if (aliasMatch !== null) {
      pos = skipWhitespace(text, pos + aliasMatch[0].length);
    }

    if (text[pos] === "(") {
      pos = skipWhitespace(text, skipBalancedParens(text, pos));
    }

    const tail = text.slice(pos);

    if (valuesKeywordPattern.test(tail)) {
      pos = skipWhitespace(text, pos + 6);

      while (pos < text.length && text[pos] === "(") {
        const end = skipBalancedParens(text, pos);
        spans.push({ end, start: pos });
        pos = skipWhitespace(text, end);

        if (text[pos] !== ",") {
          break;
        }

        pos = skipWhitespace(text, pos + 1);
      }
    } else if (selectKeywordPattern.test(tail)) {
      const selectStart = pos + 6;
      spans.push({ end: findInsertSelectEnd(text, selectStart), start: selectStart });
    }
  }

  return spans;
}

function findCaseEnd(text: string, start: number): number {
  let depth = 1;
  let index = start;

  while (index < text.length) {
    const ch = text[index] ?? "";

    if (ch === "'") {
      index = skipSqlString(text, index);
      continue;
    }

    if (identStartPattern.test(ch)) {
      const wordStart = index;

      while (index < text.length && identCharPattern.test(text[index] ?? "")) {
        index += 1;
      }

      if (wordStart === start || text[wordStart - 1] !== ".") {
        const word = text.slice(wordStart, index).toLowerCase();

        if (word === "case") {
          depth += 1;
        } else if (word === "end") {
          depth -= 1;

          if (depth === 0) {
            return index;
          }
        }
      }

      continue;
    }

    index += 1;
  }

  return text.length;
}

function findCaseAssignSpans(text: string, caseAssignPattern: RegExp): readonly TextSpan[] {
  const spans: TextSpan[] = [];

  for (const match of text.matchAll(caseAssignPattern)) {
    const start = match.index + match[0].length;
    spans.push({ end: findCaseEnd(text, start), start });
  }

  return spans;
}

function templateStaticText(node: ESTree.TemplateLiteral): string {
  return node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join(" ");
}

function isLedgerReceiver(node: ESTree.Expression): boolean {
  const receiver = unwrapExpression(node);

  if (receiver.type === "Identifier") {
    return receiver.name === "ledger";
  }

  if (receiver.type === "MemberExpression") {
    return memberPropertyName(receiver) === "ledger";
  }

  return false;
}

function isDisallowedXstateSpecifier(specifier: string): boolean {
  if (specifier === "xstate" || specifier.startsWith("@xstate/")) {
    return true;
  }

  return specifier.startsWith("xstate/") && specifier !== "xstate/fsm";
}

const sqlWriteKeywordPrecheck = /\b(?:update|insert|replace|delete)\b/iu;

const singleWriter = defineRule({
  createOnce(context) {
    let forbidden: readonly CompiledSingleWriterTable[] = [];

    const checkText = (text: string, node: ESTree.Node) => {
      if (text.length < 11 || !sqlWriteKeywordPrecheck.test(text)) {
        return;
      }

      const normalized = stripSqlComments(text);

      for (const compiled of forbidden) {
        for (const _match of normalized.matchAll(compiled.writePattern)) {
          context.report({
            data: {
              owner: compiled.entry.ownerFile,
              table: compiled.entry.table,
            },
            messageId: "foreignTableWrite",
            node,
          });
        }
      }
    };

    return {
      before() {
        const file = workspacePath(path.resolve(context.cwd, context.filename), context.cwd, workspacePattern);

        if (!isRuntimeSourceFile(file)) {
          return false;
        }

        const sourceText = context.sourceCode.text;

        if (!sqlWriteKeywordPrecheck.test(sourceText) && !sourceText.includes("\\")) {
          return false;
        }

        forbidden = compiledSingleWriterTables.filter(({ entry }) => entry.ownerFile !== file);
      },
      Literal(node) {
        if (Predicate.isString(node.value)) {
          checkText(node.value, node);
        }
      },
      TemplateLiteral(node) {
        checkText(templateStaticText(node), node);
      },
    };
  },
  meta: {
    docs: {
      description: "Disallow SQL writes to registered lifecycle tables outside their single owner file.",
    },
    messages: {
      foreignTableWrite:
        "SQL write to `{{table}}` is outside its owner file `{{owner}}`. Each registered lifecycle table has one writer so transitions follow the lifecycle module. Fix: move this statement or call an exported statement builder from `{{owner}}`.",
    },
    type: "problem",
  },
});

const noRawState = defineRule({
  createOnce(context) {
    let ownedTables: readonly CompiledLifecycleTable[] = [];
    let checkCardKeys = false;

    const checkText = (text: string, node: ESTree.Node) => {
      if (ownedTables.length > 0 && !ddlPattern.test(text)) {
        for (const compiled of ownedTables) {
          const coveredSpans: TextSpan[] = [];

          const isCovered = (start: number, end: number): boolean =>
            coveredSpans.some((span) => start >= span.start && end <= span.end);

          const reportRawSql = (match: string, start: number, end: number) => {
            coveredSpans.push({ end, start });
            context.report({
              data: {
                lifecycle: compiled.entry.lifecycleModule,
                match,
                table: compiled.entry.table,
              },
              messageId: "rawSqlState",
              node,
            });
          };

          for (const match of text.matchAll(compiled.stateSqlPattern)) {
            reportRawSql(match[0], match.index, match.index + match[0].length);
          }

          for (const span of [
            ...findInsertPayloadSpans(text, compiled.insertPattern),
            ...findCaseAssignSpans(text, compiled.caseAssignPattern),
          ]) {
            for (const literal of findSqlStringLiterals(text, span.start, span.end)) {
              if (
                compiled.stateSet.has(literal.value.toLowerCase()) &&
                !isCovered(literal.start, literal.end)
              ) {
                reportRawSql(literal.raw, literal.start, literal.end);
              }
            }
          }
        }
      }

      if (checkCardKeys && text.includes("card-")) {
        for (const match of text.matchAll(cardFlagKeyPattern)) {
          context.report({
            data: { key: match[0].replace(/^:/u, "") },
            messageId: "rawCardFlagKey",
            node,
          });
        }
      }
    };

    return {
      before() {
        const file = workspacePath(path.resolve(context.cwd, context.filename), context.cwd, workspacePattern);

        if (!isRuntimeSourceFile(file)) {
          return false;
        }

        ownedTables = compiledTables.filter(({ entry }) => entry.ownerFile === file);
        checkCardKeys = !file.startsWith(lifecycleDirPrefix);

        if (ownedTables.length === 0) {
          if (!checkCardKeys) {
            return false;
          }

          const sourceText = context.sourceCode.text;

          if (!sourceText.includes("card-") && !sourceText.includes("\\")) {
            return false;
          }
        }
      },
      Literal(node) {
        if (Predicate.isString(node.value)) {
          checkText(node.value, node);
        }
      },
      TemplateLiteral(node) {
        checkText(templateStaticText(node), node);
      },
    };
  },
  meta: {
    docs: {
      description: "Disallow hardcoded lifecycle state names in owner SQL literals and raw card flag keys outside packages/core/src/lifecycle/.",
    },
    messages: {
      rawCardFlagKey:
        "Raw card flag key `{{key}}` is outside `packages/core/src/lifecycle/`. Event card flags belong in the lifecycle module so stored keys stay consistent. Fix: derive card key reads and writes from `@tiger/core/lifecycle/event-delivery`.",
      rawSqlState:
        "Raw lifecycle SQL state `{{match}}` for `{{table}}` is hardcoded. SQL state lists and targets must come from the lifecycle table. Fix: derive this SQL from `{{lifecycle}}` using `@tiger/core/lifecycle/table`.",
    },
    type: "problem",
  },
});

const ledgerWrites = defineRule({
  createOnce(context) {
    return {
      before() {
        const file = workspacePath(path.resolve(context.cwd, context.filename), context.cwd, workspacePattern);

        if (!isRuntimeSourceFile(file) || file === postOnceOwnerFile) {
          return false;
        }

        const sourceText = context.sourceCode.text;

        if (!sourceText.includes("ledger") && !sourceText.includes("\\")) {
          return false;
        }
      },
      CallExpression(node) {
        if (node.callee.type === "Super") {
          return;
        }

        const callee = unwrapExpression(node.callee);

        if (callee.type !== "MemberExpression" || callee.object.type === "Super") {
          return;
        }

        const method = memberPropertyName(callee);

        if (method === null || !ledgerWriteMethods.has(method)) {
          return;
        }

        if (!isLedgerReceiver(callee.object)) {
          return;
        }

        context.report({
          data: { method },
          messageId: "ledgerWrite",
          node,
        });
      },
    };
  },
  meta: {
    docs: {
      description: "Disallow direct post-once ledger write calls outside packages/core/src/discord/post-once.ts.",
    },
    messages: {
      ledgerWrite:
        "Direct ledger write `{{method}}` is outside `packages/core/src/discord/post-once.ts`. Only the post-once driver may write attempt and result records. Fix: route this write through `postOnce` or `recoverPostOnce`.",
    },
    type: "problem",
  },
});

const fsmOnly = defineRule({
  create(context) {
    const file = workspacePath(path.resolve(context.cwd, context.filename), context.cwd, workspacePattern);

    if (!isRuntimeSourceFile(file)) {
      return {};
    }

    const sourceText = context.sourceCode.text;

    if (!sourceText.includes("xstate") && !sourceText.includes("\\")) {
      return {};
    }

    const inLifecycleDir = file.startsWith(lifecycleDirPrefix);
    const inEffectActorDir = file.startsWith(effectActorDirPrefix);

    const checkSource = (node: ESTree.Node | null | undefined) => {
      if (node === null || node === undefined) {
        return;
      }

      const specifier = staticStringValue(node);

      if (specifier === null) {
        return;
      }

      if (isDisallowedXstateSpecifier(specifier) && !(inEffectActorDir && specifier === "@xstate/effect")) {
        context.report({
          data: { specifier },
          messageId: "disallowedXstate",
          node,
        });

        return;
      }

      if (specifier === "xstate/fsm" && !inLifecycleDir) {
        context.report({
          data: { specifier },
          messageId: "fsmOutsideLifecycle",
          node,
        });
      }
    };

    return importVisitors(checkSource, sourceText);
  },
  meta: {
    docs: {
      description: "Confine xstate/fsm to packages/core/src/lifecycle/ and @xstate/effect to its actors/ folder, and refuse other XState imports.",
    },
    messages: {
      disallowedXstate:
        "Import of `{{specifier}}` is not allowed in runtime source. Lifecycle tables use `xstate/fsm` with no actor runtime, and only the root `@xstate/effect` entry may run in process, from `packages/core/src/lifecycle/actors/`. Fix: use a table in `packages/core/src/lifecycle/`, or move the actor machine into its `actors/` folder.",
      fsmOutsideLifecycle:
        "Import of `{{specifier}}` is outside `packages/core/src/lifecycle/`. Keep finite state machine definitions in lifecycle modules so callers and models share one definition. Fix: move this machine into `packages/core/src/lifecycle/` and import it from `@tiger/core/lifecycle/<name>`.",
    },
    type: "problem",
  },
});

const markerScan = defineRule({
  createOnce(context) {
    const markerBindings = new Set([postMarkerSymbol]);

    const isMarkerTarget = (expr: ESTree.Expression): boolean =>
      (expr.type === "Identifier" && markerBindings.has(expr.name)) ||
      (expr.type === "MemberExpression" && memberPropertyName(expr) === postMarkerSymbol);

    return {
      before() {
        const file = workspacePath(path.resolve(context.cwd, context.filename), context.cwd, workspacePattern);

        if (!isRuntimeSourceFile(file) || file === postOnceOwnerFile || file === markerScanOwnerFile) {
          return false;
        }

        const sourceText = context.sourceCode.text;

        if (!sourceText.includes(postMarkerSymbol) && !sourceText.includes("\\")) {
          return false;
        }

        markerBindings.clear();
        markerBindings.add(postMarkerSymbol);
      },
      Program(node) {
        for (const statement of node.body) {
          if (statement.type !== "ImportDeclaration" || statement.importKind === "type") {
            continue;
          }

          for (const specifier of statement.specifiers) {
            if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") {
              continue;
            }

            if (propertyKeyName(specifier.imported, false) === postMarkerSymbol) {
              markerBindings.add(specifier.local.name);
            }
          }
        }
      },
      VariableDeclarator(node) {
        if (node.init === null || node.init === undefined) {
          return;
        }

        if (node.id.type === "Identifier") {
          if (isMarkerTarget(unwrapExpression(node.init))) {
            markerBindings.add(node.id.name);
          }

          return;
        }

        if (node.id.type === "ObjectPattern") {
          for (const property of node.id.properties) {
            if (property.type !== "Property") {
              continue;
            }

            if (propertyKeyName(property.key, property.computed) !== postMarkerSymbol) {
              continue;
            }

            const local = bindingIdentifierName(property.value);

            if (local !== null) {
              markerBindings.add(local);
            }
          }
        }
      },
      CallExpression(node) {
        if (node.callee.type === "Super") {
          return;
        }

        if (isMarkerTarget(unwrapExpression(node.callee))) {
          context.report({
            messageId: "markerScan",
            node,
          });
        }
      },
    };
  },
  meta: {
    docs: {
      description: "Disallow hasPostMarker calls outside packages/core/src/discord/post-once.ts and explicitly permitted files.",
    },
    messages: {
      markerScan:
        "Direct `hasPostMarker` call is outside `packages/core/src/discord/post-once.ts`. Every post that must not repeat uses the post-once protocol instead of a custom marker scan. Fix: route this post through `postOnce` or `recoverPostOnce`.",
    },
    type: "problem",
  },
});

export default definePlugin({
  meta: { name: "tiger-lifecycle" },
  rules: {
    "fsm-only": fsmOnly,
    "ledger-writes": ledgerWrites,
    "marker-scan": markerScan,
    "no-raw-state": noRawState,
    "single-writer": singleWriter,
  },
});
