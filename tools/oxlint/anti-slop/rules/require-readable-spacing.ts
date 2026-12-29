import type { CreateRule, ESTree } from "@oxlint/plugins";

import createPaddingLineRule from "../vendor/eslint-stylistic/padding-line-between-statements.ts";

const isTopLevelNonImport = (node: ESTree.Node): boolean =>
  node.parent?.type === "Program" && node.type !== "ImportDeclaration";

const isOverloadDeclaration = (node: ESTree.Node): boolean =>
  node.type === "TSDeclareFunction" ||
  (node.type === "ExportNamedDeclaration" && node.declaration?.type === "TSDeclareFunction");

const isOverloadOrFunctionDeclaration = (node: ESTree.Node): boolean =>
  node.type === "TSDeclareFunction" ||
  node.type === "FunctionDeclaration" ||
  (node.type === "ExportNamedDeclaration" &&
    (node.declaration?.type === "TSDeclareFunction" ||
      node.declaration?.type === "FunctionDeclaration"));

const paddingRule = createPaddingLineRule([
  { blankLine: "always", prev: "import", next: "*" },
  { blankLine: "always", prev: "*", next: { test: isTopLevelNonImport } },
  { blankLine: "always", prev: { test: isTopLevelNonImport }, next: "*" },
  { blankLine: "always", prev: "*", next: ["function", "class", "interface", "type"] },
  { blankLine: "always", prev: ["function", "class", "interface", "type"], next: "*" },
  {
    blankLine: "always",
    prev: "*",
    next: ["multiline-const", "multiline-let", "multiline-var", "multiline-using"],
  },
  {
    blankLine: "always",
    prev: ["multiline-const", "multiline-let", "multiline-var", "multiline-using"],
    next: "*",
  },
  { blankLine: "always", prev: "*", next: ["return", "if", "switch", "try", "for", "while", "do"] },
  { blankLine: "always", prev: "block-like", next: "*" },
  { blankLine: "any", prev: "import", next: "import" },
  {
    blankLine: "any",
    prev: { test: isOverloadDeclaration },
    next: { test: isOverloadOrFunctionDeclaration },
  },
]);

/** Restore structural blank lines with whitespace-only fixes; keep local short bindings and overloads grouped. */
export const requireReadableSpacingRule: CreateRule = {
  ...paddingRule,
  meta: {
    ...paddingRule.meta,
    docs: {
      description: "Require readable spacing between declarations and logical statement groups.",
    },
    schema: [],
  },
};
