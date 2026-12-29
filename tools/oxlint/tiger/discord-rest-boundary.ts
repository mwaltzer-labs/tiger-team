import path from "node:path";

import { definePlugin, defineRule } from "@oxlint/plugins";
import type { Context, ESTree } from "@oxlint/plugins";
import { Predicate } from "effect";

import { findVariable } from "./rule-helpers.ts";

const repoRoot = path.resolve(import.meta.dirname, "../../..");

const runtimeSourcePattern = /^(?:apps|packages)\/[^/]+\/src\/.+\.[cm]?[jt]sx?$/u;

const allowedPrefixes = ["packages/core/src/discord/"] as const;

const transportFiles = new Set(["apps/bot/src/discord-rest.ts", "apps/bot/src/discord-admin-http.ts"]);

const oauthCalls = [
  { method: "POST", url: "https://discord.com/api/v10/oauth2/token" },
  { method: "GET", url: "https://discord.com/api/v10/users/@me" },
] as const;

const gatewayCalls = [{ method: "GET", url: "https://discord.com/api/v10/gateway/bot" }] as const;

const allowedCalls = new Map<string, readonly { readonly method: string; readonly url: string }[]>([
  ["apps/bot/src/events-access.ts", oauthCalls],
  ["apps/bot/src/events-activity.ts", oauthCalls],
  ["apps/bot/src/application.ts", oauthCalls],
  ["apps/bot/src/discord-standby.ts", gatewayCalls],
  ["apps/relay/src/main.ts", gatewayCalls],
]);

const stringTests = new Set(["startsWith", "endsWith", "includes"]);

const baseConstantNames = new Set(["DISCORD_API", "DISCORD_API_ORIGIN", "API_ORIGIN"]);

const workspacePathCache = new Map<string, string>();

function workspacePath(filename: string): string {
  const cached = workspacePathCache.get(filename);

  if (cached !== undefined) {
    return cached;
  }

  const resolved = path.relative(repoRoot, path.resolve(filename)).split(path.sep).join("/");
  workspacePathCache.set(filename, resolved);

  return resolved;
}

function isCheckedFile(file: string): boolean {
  if (!runtimeSourcePattern.test(file) || /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file) || file.endsWith(".d.ts")) return false;

  return !transportFiles.has(file) && !allowedPrefixes.some(prefix => file.startsWith(prefix));
}

function calleeName(callee: ESTree.Node): string | null {
  if (callee.type === "Identifier") return callee.name;

  if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") return callee.property.name;

  return null;
}

function unwrap(node: ESTree.Node): ESTree.Node {
  if (node.type === "ParenthesizedExpression" || node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression" || node.type === "TSNonNullExpression") return unwrap(node.expression);

  return node;
}

function bindingTarget(context: Context, node: ESTree.Node & { readonly name: string }): { readonly init: ESTree.Node | null; readonly name: string } | null {
  const variable = findVariable(context.sourceCode.getScope(node), node.name);

  if (variable === null) return { init: null, name: node.name };

  const definition = variable.defs[0];

  if (definition?.type === "ImportBinding" && definition.node.type === "ImportSpecifier") {
    return { init: null, name: definition.node.imported.type === "Identifier" ? definition.node.imported.name : node.name };
  }

  if (definition?.type === "Variable" && definition.node.type === "VariableDeclarator" && definition.node.id.type === "Identifier") {
    return { init: definition.node.init ?? null, name: "" };
  }

  return null;
}

function staticText(context: Context, node: ESTree.Node, seen: ReadonlySet<ESTree.Node> = new Set()): string | null {
  const expression = unwrap(node);

  if (expression.type === "Literal") return Predicate.isString(expression.value) ? expression.value : null;

  if (expression.type === "TemplateLiteral" && expression.expressions.length === 0) return expression.quasis[0]?.value.cooked ?? null;

  if (expression.type === "Identifier" && !seen.has(expression)) {
    const target = bindingTarget(context, expression);

    return target?.init === null || target === null ? null : staticText(context, target.init, new Set([...seen, expression]));
  }

  return null;
}

function isDiscordUrl(context: Context, node: ESTree.Node, seen: ReadonlySet<ESTree.Node> = new Set()): boolean {
  const expression = unwrap(node);

  if (expression.type === "Identifier") {
    if (seen.has(expression)) return false;

    const target = bindingTarget(context, expression);

    if (target === null) return false;

    if (target.init === null) return baseConstantNames.has(target.name);

    return isDiscordUrl(context, target.init, new Set([...seen, expression]));
  }

  if (expression.type === "Literal") return Predicate.isString(expression.value) && expression.value.includes("discord.com/api");

  if (expression.type === "TemplateLiteral") {
    const first = expression.expressions[0];

    return expression.quasis.some(quasi => (quasi.value.cooked ?? quasi.value.raw).includes("discord.com/api"))
      || (first !== undefined && expression.quasis[0]?.value.raw === "" && isDiscordUrl(context, first, seen));
  }

  return expression.type === "BinaryExpression" && expression.operator === "+" && isDiscordUrl(context, expression.left, seen);
}

function requestMethod(context: Context, options: ESTree.Node | undefined): string | null {
  if (options === undefined) return "GET";

  const object = unwrap(options);

  if (object.type !== "ObjectExpression") return null;

  let method = "GET";

  for (const property of object.properties) {
    if (property.type !== "Property") return null;

    const key = property.key.type === "Identifier" && !property.computed ? property.key.name : staticText(context, property.key);

    if (key !== "method") continue;

    const text = staticText(context, property.value);

    if (text === null) return null;

    method = text.toUpperCase();
  }

  return method;
}

const noDirectRest = defineRule({
  createOnce(context) {
    let calls: readonly { readonly method: string; readonly url: string }[] = [];

    return {
      before() {
        const file = workspacePath(context.filename);

        if (!isCheckedFile(file)) {
          return false;
        }

        const sourceText = context.sourceCode.text;

        if (
          !sourceText.includes("discord.com/api") &&
          !sourceText.includes("DISCORD_API") &&
          !sourceText.includes("API_ORIGIN") &&
          !sourceText.includes("\\")
        ) {
          return false;
        }

        calls = allowedCalls.get(file) ?? [];
      },
      CallExpression(node) {
        const first = node.arguments[0];

        if (first === undefined || first.type === "SpreadElement" || !isDiscordUrl(context, first)) return;

        const text = staticText(context, first);
        const options = node.arguments[1];
        const method = options?.type === "SpreadElement" ? null : requestMethod(context, options);

        if (text !== null && method !== null && calls.some(call => call.url === text && call.method === method)) return;

        if (first.type === "Identifier" && stringTests.has(calleeName(node.callee) ?? "")) return;

        context.report({ data: { name: calleeName(node.callee) ?? "A call" }, messageId: "directRest", node });
      },
    };
  },
  meta: {
    docs: {
      description: "Disallow direct Discord REST calls outside the Discord transport modules.",
    },
    messages: {
      directRest:
        "`{{name}}` sends a Discord REST request without the Discord transport, so it skips the retry and the guard hooks. Fix: call `discordFetchWithRetry`, `adminDiscord` or `discordRequest` with a `DiscordFetch`.",
    },
    type: "problem",
  },
});

const noOriginLiteral = defineRule({
  createOnce(context) {
    const check = (node: ESTree.Node, text: string) => {
      if (text.includes("discord.com/api")) context.report({ messageId: "originLiteral", node });
    };

    return {
      before() {
        const file = workspacePath(context.filename);

        if (!isCheckedFile(file) || allowedCalls.has(file)) {
          return false;
        }

        const sourceText = context.sourceCode.text;

        if (!sourceText.includes("discord.com/api") && !sourceText.includes("\\")) {
          return false;
        }
      },
      Literal(node) {
        if (Predicate.isString(node.value)) check(node, node.value);
      },
      TemplateElement(node) {
        check(node, node.value.cooked ?? node.value.raw);
      },
    };
  },
  meta: {
    docs: {
      description: "Disallow the Discord API origin outside its shared definition and the OAuth and gateway calls.",
    },
    messages: {
      originLiteral: "The Discord API origin is written out here. Fix: use `DISCORD_API` from `@tiger/core/discord`.",
    },
    type: "problem",
  },
});

export default definePlugin({
  meta: { name: "tiger-discord" },
  rules: { "no-direct-rest": noDirectRest, "no-origin-literal": noOriginLiteral },
});
