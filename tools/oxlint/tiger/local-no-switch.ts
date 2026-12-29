import { definePlugin, defineRule } from "@oxlint/plugins";

const TEST_FILE_PATTERN = /(?:^|\/)tests?\/|\.(?:test|spec)\.[cm]?[jt]sx?$/u;

function isTestFile(filename: string): boolean {
  return TEST_FILE_PATTERN.test(filename.replaceAll("\\", "/"));
}

const noSwitch = defineRule({
  createOnce(context) {
    return {
      before() {
        if (isTestFile(context.filename)) {
          return false;
        }
      },
      SwitchStatement(node) {
        context.report({ messageId: "noSwitch", node });
      },
    };
  },
  meta: {
    docs: {
      description:
        "Disallow switch statements in runtime source; use Effect Match or a typed lookup table.",
    },
    messages: {
      noSwitch:
        "Switch statements are banned in runtime source. Use Effect Match (`Match.value(x).pipe(..., Match.exhaustive)` or `Match.orElse` for untrusted input) or a typed lookup table (`satisfies Record<Union, ...>`).",
    },
    type: "problem",
  },
});

export default definePlugin({
  meta: { name: "tiger-local" },
  rules: { "no-switch": noSwitch },
});
