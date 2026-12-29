import { definePlugin, defineRule } from "@oxlint/plugins";

type DebtKind = "oxlint" | "effect-diagnostics" | "typescript";

const debtPatterns = [
  { kind: "oxlint", pattern: /\b(?:oxlint|eslint)-disable(?:-[a-z-]+)?\b/gu },
  {
    kind: "effect-diagnostics",
    pattern: /@effect-diagnostics(?:-next-line)?\b/gu,
  },
  {
    kind: "typescript",
    pattern: /@ts-(?:expect-error|ignore|nocheck)\b/gu,
  },
] as const satisfies readonly {
  readonly kind: DebtKind;
  readonly pattern: RegExp;
}[];

const debtLedger = defineRule({
  createOnce(context) {
    return {
      before() {
        const source = context.sourceCode.text;

        if (
          !source.includes("disable") &&
          !source.includes("@effect-diagnostics") &&
          !source.includes("@ts-")
        ) {
          return false;
        }
      },
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (comment.type === "Shebang") {
            continue;
          }

          const matches: { readonly index: number; readonly kind: DebtKind }[] =
            [];

          for (const { kind, pattern } of debtPatterns) {
            for (const match of comment.value.matchAll(pattern)) {
              matches.push({ index: match.index ?? 0, kind });
            }
          }

          matches.sort((left, right) => left.index - right.index);

          for (let i = 0; i < matches.length; i += 1) {
            const current = matches[i];

            if (current === undefined) {
              continue;
            }

            const end = matches[i + 1]?.index ?? comment.value.length;
            const rawSlice = comment.value.slice(current.index, end);

            const normalized =
              comment.type === "Block"
                ? rawSlice
                    .split(/\r?\n/u)
                    .map((part, lineIndex) =>
                      lineIndex === 0
                        ? part.replace(/^\*+\s*/u, "").trim()
                        : part.replace(/^\s*(?:\*+\s*)?/u, "").trim()
                    )
                    .filter((part) => part !== "")
                    .join(" ")
                    .trim()
                : rawSlice
                    .split(/\r?\n/u, 1)[0]
                    ?.replace(/^\*+\s*/u, "")
                    .trim();

            if (normalized === undefined || normalized === "") {
              continue;
            }

            const reason = /\s--\s*(?<reason>.*)$/u
              .exec(normalized)
              ?.groups?.reason?.trim();

            const directive =
              normalized.split(" -- ", 1)[0]?.trim() ?? normalized;

            context.report({
              loc: context.sourceCode.getLocFromIndex(
                comment.start + 2 + current.index
              ),
              message: JSON.stringify({
                directive,
                kind: current.kind,
                reason: reason === "" ? undefined : reason,
              }),
            });
          }
        }
      },
    };
  },
  meta: {
    docs: {
      description: "Report source-comment directives for the debt ledger.",
    },
    messages: {},
    type: "problem",
  },
});

export default definePlugin({
  meta: { name: "tiger-debt" },
  rules: { "debt-ledger": debtLedger },
});
