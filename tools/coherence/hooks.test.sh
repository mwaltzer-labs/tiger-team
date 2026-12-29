#!/usr/bin/env sh
# Send a broken rule through each host command without editing the checkout.
set -eu
cd "$(dirname "$0")/../.."
source=$PWD
trial=$(mktemp -d)
trap 'rm -rf "$trial"' EXIT
mkdir -p "$trial/tools/coherence"
cp tools/coherence/hook.sh tools/coherence/hook.mjs tools/coherence/related.mjs tools/coherence/advice.mjs "$trial/tools/coherence/"
ln -s "$PWD/tools/coherence/node_modules" "$trial/tools/coherence/node_modules"
for file in .agents/hooks.json .claude/settings.json .codex/hooks.json .opencode/plugins/coherence.ts .pi/extensions/coherence.ts; do
    mkdir -p "$trial/$(dirname "$file")"
    cp "$file" "$trial/$file"
done
cp coherence.config.json "$trial/registry.json"
cd "$trial"
export CLAUDE_PROJECT_DIR="$PWD"
echo '{"telemetry":false}' > coherence.config.json
printf '# Example\n\nA test.\n\n## invariants\n- Broken: Check.\n  protects: foo\n' > Example.spec.md

send() {
    command=$(jq -er --arg event "$2" --arg tool "$3" '
        (.hooks // .coherence)[$event][] | .matcher as $m |
        select($m == null or ($tool | test($m))) | (.hooks[0] // .).command' "$1")
    printf '%s\n' "$4" | sh -c "$command"
}

patch='*** Begin Patch
*** Update File: Example.spec.md
@@
+  protects: foo
*** End Patch'
codex=$(jq -nc --arg patch "$patch" '{tool_name:"apply_patch",tool_input:{command:$patch}}')
claude=$(jq -nc --arg file "$PWD/Example.spec.md" '{tool_name:"Edit",tool_input:{file_path:$file}}')
agy=$(jq -nc --arg file "$PWD/Example.spec.md" --arg cwd "$PWD" '{cwd:$cwd,conversationId:"trial",toolCall:{name:"edit_file",args:{Path:$file}}}')
send .codex/hooks.json PostToolUse apply_patch "$codex" | jq -es 'length == 1 and (.[0].hookSpecificOutput.additionalContext | contains("Broken"))' >/dev/null
send .claude/settings.json PostToolUse Edit "$claude" | jq -es 'length == 1 and (.[0].hookSpecificOutput.additionalContext | contains("Broken"))' >/dev/null
namespaced=$(printf '%s' "$codex" | jq -c '.tool_name = "functions.apply_patch"')
send .codex/hooks.json PostToolUse functions.apply_patch "$namespaced" | jq -es 'length == 1 and (.[0].hookSpecificOutput.additionalContext | contains("Broken"))' >/dev/null
(
    cd .agents
    send hooks.json PostToolUse edit_file "$agy" >post.out
    test ! -s post.out
    send hooks.json PreInvocation "" '{"conversationId":"trial","invocationNum":1}'
) | jq -es 'length == 1 and (.[0].injectSteps | tostring | contains("Broken"))' >/dev/null

# OpenCode and Pi load a project adapter. Each one gives the same advice and no advice for other tools.
adapt() {
    node --input-type=module -e '
import { pathToFileURL } from "node:url";
const [kind, dir, file, tool, cwd = dir] = process.argv.slice(1);
if (kind === "opencode") {
  const { CoherencePlugin } = await import(pathToFileURL(`${dir}/.opencode/plugins/coherence.ts`));
  const hooks = await CoherencePlugin({ worktree: dir });
  const output = { output: "edited" };
  await hooks["tool.execute.after"]({ tool, args: { filePath: file } }, output);
  process.stdout.write(output.output);
} else {
  const { default: extension } = await import(pathToFileURL(`${dir}/.pi/extensions/coherence.ts`));
  let handler;
  extension({ on: (name, fn) => { if (name === "tool_result") handler = fn; } });
  const result = await handler({ toolName: tool, isError: false, input: { path: file }, content: [{ type: "text", text: "edited" }] }, { cwd });
  process.stdout.write(result ? result.content.map(part => part.text).join("\n") : "edited");
}' "$@"
}
for kind in opencode pi; do
    adapt "$kind" "$PWD" "$PWD/Example.spec.md" edit | grep -q Broken
    adapt "$kind" "$PWD" "$PWD/Example.spec.md" write | grep -q Broken
    test "$(adapt "$kind" "$PWD" "$PWD/Example.spec.md" read)" = edited
done

# Real list drift and related checks must reach the agent in the same edit.
mkdir -p test verify
echo "{" > verify/draft.verify.json
cat > Example.spec.md <<'SPEC'
# Example

Track message types.

## mirrors
- COPY in copy.ts: the message types
  mirrors: SOURCE in source.ts
SPEC
echo 'export const SOURCE = ["open", "close"]' > source.ts
echo 'export const COPY = ["open"]' > copy.ts
touch test/copy.test.ts
echo '{"checks":[["node","--test","test/copy.test.ts"]]}' > verify/example.verify.json
send .claude/settings.json PostToolUse Edit "$claude" >/dev/null
edit=$(jq -nc --arg file "$PWD/copy.ts" '{session_id:"lists",tool_name:"Edit",tool_input:{file_path:$file}}')
send .claude/settings.json PostToolUse Edit "$edit" | jq -es '
    length == 1 and (.[0].hookSpecificOutput.additionalContext |
    contains("close") and contains("SOURCE") and contains("test/copy.test.ts") and contains("verify/example.verify.json"))' >/dev/null

# A host can report a file relative to the checkout or to a project inside it.
mv registry.json coherence.config.json
git init -q
jq -r '.projects[]' coherence.config.json | while read -r project; do mkdir -p "$project"; done
mkdir -p apps/bot/src apps/bot/test addon/TigerQuartermaster addon/test
touch apps/bot/src/example.ts apps/bot/test/example.test.ts addon/TigerQuartermaster/Store.lua addon/test/store.test.lua
suggestion() {
    event=$(jq -nc --arg file "$PWD/$1" --arg cwd "$PWD" '{cwd:$cwd,tool_name:"Edit",tool_input:{file_path:$file}}')
    send .claude/settings.json PostToolUse Edit "$event" |
        jq -es --arg test "$2" 'length == 1 and (.[0].hookSpecificOutput.additionalContext | contains($test))' >/dev/null
}
suggestion apps/bot/src/example.ts apps/bot/test/example.test.ts
suggestion addon/TigerQuartermaster/Store.lua addon/test/store.test.lua
adapt pi "$PWD" src/example.ts edit "$PWD/apps/bot" | grep -q apps/bot/test/example.test.ts

# One patch can touch several projects. Each project must answer, in one reply.
mkdir -p packages/core
printf '# Example\n\nA test.\n\n## invariants\n- Broken: Check.\n  protects: foo\n' > packages/core/Example.spec.md
patch_of() {
    body=''
    for file in "$@"; do body="$body*** Update File: $file
@@
+x
"; done
    printf '*** Begin Patch\n%s*** End Patch' "$body"
}
multi() {
    tool=${4:-apply_patch}
    event=$(jq -nc --arg patch "$(patch_of "$2" "$3")" --arg cwd "$PWD" --arg tool "$tool" '{cwd:$cwd,tool_name:$tool,tool_input:{command:$patch}}')
    send .codex/hooks.json PostToolUse "$tool" "$event" |
        jq -es --arg want "$1" 'length == 1 and (.[0].hookSpecificOutput.additionalContext |
            . as $text | ($want | split(",") | all(. as $part | $text | contains($part))) and
            ([scan("apps/bot/test/example.test.ts")] | length <= 1))' >/dev/null
}
bot=apps/bot/src/example.ts
lua=addon/TigerQuartermaster/Store.lua
spec=packages/core/Example.spec.md
multi apps/bot/test/example.test.ts,addon/test/store.test.lua $bot $lua
multi apps/bot/test/example.test.ts,addon/test/store.test.lua $lua $bot
multi apps/bot/test/example.test.ts,Broken $bot $spec
multi apps/bot/test/example.test.ts,Broken $spec $bot
multi apps/bot/test/example.test.ts,Broken $spec $bot functions.apply_patch

# A file outside every project gets the plans that name it or its folder, alone or with a project file.
mkdir -p tools/architecture
touch tools/architecture/rules.ts
echo '{"checks":[["npm","run","lint","--","tools/architecture"]]}' > verify/architecture.verify.json
multi apps/bot/test/example.test.ts,verify/architecture.verify.json $bot tools/architecture/rules.ts
multi apps/bot/test/example.test.ts,verify/architecture.verify.json tools/architecture/rules.ts $bot
suggestion tools/architecture/rules.ts verify/architecture.verify.json

# Codex can send the patch itself as tool_input.
raw=$(jq -nc --arg patch "$(patch_of "$bot" "$spec")" '{tool_name:"apply_patch",tool_input:$patch}')
send .codex/hooks.json PostToolUse apply_patch "$raw" |
    jq -es 'length == 1 and (.[0].hookSpecificOutput.additionalContext |
        contains("Broken") and contains("apps/bot/test/example.test.ts"))' >/dev/null

# Mapping order and limits are in related.test.mjs. A file with no related check stays silent.
touch apps/bot/src/other-thing.ts
event=$(jq -nc --arg file "$PWD/apps/bot/src/other-thing.ts" --arg cwd "$PWD" '{cwd:$cwd,tool_name:"Edit",tool_input:{file_path:$file}}')
send .claude/settings.json PostToolUse Edit "$event" | jq -es 'length == 0' >/dev/null

# A checkout without the tool tells every host how to install it. A missing wrapper is reported too.
bare=$(mktemp -d)
mkdir -p "$bare/tools/coherence"
cp "$source/tools/coherence/hook.sh" "$source/tools/coherence/advice.mjs" "$bare/tools/coherence/"
for file in .agents/hooks.json .claude/settings.json .codex/hooks.json .opencode/plugins/coherence.ts .pi/extensions/coherence.ts; do
    mkdir -p "$bare/$(dirname "$file")"
    cp "$source/$file" "$bare/$file"
done
(
    cd "$bare"
    export CLAUDE_PROJECT_DIR="$PWD"
    send .claude/settings.json PostToolUse Edit "$claude" 2>/dev/null | jq -es 'length == 1 and (.[0].hookSpecificOutput.additionalContext | contains("npm run setup"))' >/dev/null
    send .codex/hooks.json PostToolUse apply_patch "$codex" 2>/dev/null | jq -es 'length == 1 and (.[0].hookSpecificOutput.additionalContext | contains("npm run setup"))' >/dev/null
    send .claude/settings.json PostToolUse Edit "$claude" 2>&1 >/dev/null | grep -q "npm run setup"
    cd .agents
    test -z "$(send hooks.json PostToolUse edit_file "$agy" 2>/dev/null)"
    send hooks.json PreInvocation "" '{"conversationId":"trial","invocationNum":1}' 2>/dev/null | jq -es 'length == 1 and (.[0].injectSteps | tostring | contains("npm run setup"))' >/dev/null
    cd ..
    for kind in opencode pi; do
        out=$(adapt "$kind" "$PWD" "$PWD/Example.spec.md" edit)
        printf '%s' "$out" | grep -Fq "Coherence cannot run in this checkout (the tool or Node is missing), so edit advice is off."
        printf '%s' "$out" | grep -Fq "npm run setup"
    done
    direct=$(node "$PWD/tools/coherence/advice.mjs" "$PWD/Example.spec.md")
    printf '%s' "$direct" | grep -Fq "Coherence cannot run in this checkout (the tool or Node is missing), so edit advice is off."
    printf '%s' "$direct" | grep -Fq "npm run setup"
)
rm -rf "$bare"

# A missing dependency keeps the legacy message; a missing or failing hook reports a hook failure.
for broken in missing-deps missing-hook failing-hook; do
    gone=$(mktemp -d)
    mkdir -p "$gone/tools/coherence"
    cp "$source/tools/coherence/advice.mjs" "$gone/tools/coherence/"
    if [ "$broken" != missing-deps ]; then
        ln -s "$source/tools/coherence/node_modules" "$gone/tools/coherence/node_modules"
    fi
    if [ "$broken" = failing-hook ]; then
        printf 'export async function answerHook() { throw new Error("boom"); }\n' > "$gone/tools/coherence/hook.mjs"
    fi
    out=$(node "$gone/tools/coherence/advice.mjs" "$gone/Example.spec.md")
    if [ "$broken" = missing-deps ]; then
        printf '%s' "$out" | grep -Fq "Coherence cannot run in this checkout (the tool or Node is missing), so edit advice is off."
    else
        printf '%s' "$out" | grep -Fq "Coherence advice is off: the hook is missing or failed."
    fi
    printf '%s' "$out" | grep -Fq "npm run setup"
    rm -rf "$gone"
done

# Scoped project runs reject unregistered directories and accept registered zero-rule projects.
for bad_project in docs /tmp/nonproject; do
    bad_rc=0
    bad_err=$(sh "$source/tools/coherence/check.sh" --projects "$bad_project" 2>&1) || bad_rc=$?
    test "$bad_rc" = 2
    printf '%s' "$bad_err" | grep -Fq "Unknown Coherence project"
done
sh "$source/tools/coherence/check.sh" --projects spec >/dev/null

lost=$(mktemp -d)
for file in .agents/hooks.json .claude/settings.json .codex/hooks.json; do
    mkdir -p "$lost/$(dirname "$file")"
    cp "$source/$file" "$lost/$file"
done
(
    cd "$lost"
    export CLAUDE_PROJECT_DIR="$PWD"
    send .claude/settings.json PostToolUse Edit "$claude" 2>/dev/null | jq -es 'length == 1 and (.[0].hookSpecificOutput.additionalContext | contains("not found"))' >/dev/null
    send .codex/hooks.json PostToolUse apply_patch "$codex" 2>/dev/null | jq -es 'length == 1 and (.[0].hookSpecificOutput.additionalContext | contains("not found"))' >/dev/null
    send .codex/hooks.json PostToolUse apply_patch "$codex" 2>&1 >/dev/null | grep -q "not found"
    cd .agents
    send hooks.json PreInvocation "" '{"conversationId":"trial","invocationNum":1}' 2>/dev/null | jq -es 'length == 1 and (.[0].injectSteps | tostring | contains("not found"))' >/dev/null
)
rm -rf "$lost"

# Readiness. Delivery is simulated above. Only a live host session shows that the host trusts these hooks.
version=$(jq -r '.version' "$source/tools/coherence/node_modules/@posthog/coherence/package.json")
test "$version" = "$(jq -r '.dependencies["@posthog/coherence"]' "$source/tools/coherence/package.json")"
echo "Coherence readiness: tool $version installed; Codex, Claude and Antigravity settings send edits to the hook; the OpenCode plugin and Pi extension call the same advice entry; simulated delivery passed; live host trust unverified."
