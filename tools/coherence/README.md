# Coherence

In a trusted checkout, run `npm run setup` at the repository root inside the project Nix shell. It installs the root packages, which supply the TypeScript compiler for the QA schema rule, and then this tool with its own lockfile:

```sh
npm ci --prefix tools/coherence --omit=optional --ignore-scripts --no-audit --no-fund
```

Start a new session. Review the project hooks if your host asks. Codex, Claude, Antigravity, OpenCode and Pi give advice after file edits. Antigravity delivers advice on the next model call. OpenCode ([`.opencode/plugins/coherence.ts`](../../.opencode/plugins/coherence.ts)) and Pi ([`.pi/extensions/coherence.ts`](../../.pi/extensions/coherence.ts), loaded after Pi trusts the project) add the advice to the result of the `edit` and `write` tools through [`advice.mjs`](advice.mjs). OpenCode `apply_patch` edits are not covered. Without the tool, or when a host cannot find the hook wrapper, every host tells the agent to run `npm run setup`, and the edit goes ahead.

A shell edit starts no hook. `npm run test:affected` checks that Coherence is installed and runs the affected Coherence checks (use `--full` or `npm run check:coherence` for every project), and that is the gate before a push. To print the advice by hand, run `node tools/coherence/related.mjs <path>...`.

## Quick check

Run `npm run quick` inside `nix develop` for a fast edit-time lint and suppression check on changed files:

```sh
npm run quick
npm run quick -- scripts/quick.ts
npm run quick -- --typecheck scripts/quick.ts
```

Without file arguments, `npm run quick` reads changed files from Jujutsu (`jj diff --summary -r main@origin..@`) and falls back to Git when Jujutsu is not present. Add `--typecheck` to also run incremental typechecking with a worktree-local cache under `node_modules/.cache/`.

To install opt-in local `pre-commit` and `pre-push` Git hooks (which work in Jujutsu colocated repositories and keep existing hook content intact), run:

```sh
npm run quick:install-hooks -- --dry-run
npm run quick:install-hooks
npm run quick:install-hooks -- --uninstall
```

## Edit advice

The hooks check rule syntax, declared lists and the use of the QA schema. They also list related checks. They do not run them. The list has up to five test paths, then up to three plan paths, and the number of other matches, in this order:

1. Tests with the name of the edited file, in the project `test`, `test/effect`, or `test/core` folder, or next to the file. Go and Python tests follow the language convention.
2. Tests with other names from the `covers` table in [`related.mjs`](related.mjs).
3. Tests that import the edited file, ordered with same-stem tests first and tests with fewer imports next.
4. Plans in `verify/` that name the edited file, one of its tests, or a `verify/tsconfig.*.json` file that includes it.
5. When no test and no direct plan match, plans that name a folder of the edited file.

Files outside the projects in `coherence.config.json`, such as `scripts`, get the same list in Codex and Claude. Antigravity gives advice only for files in a project. To link a new or moved file to its checks, name the file, its folder or its type-check config in a plan. Add a table row only for a test that imports and plans cannot link.

For projects with declared component boundaries, run the following command from the project folder to refresh the import checks after a boundary change.

```sh
COHERENCE_NO_UPDATE_CHECK=1 COHERENCE_TELEMETRY=0 node "$(jj root)/tools/coherence/node_modules/@posthog/coherence/dist/cli.js" boundaries
```

## Check

Run the same check as CI from the repository root inside `nix develop`. It needs Lua 5.1, jq, and Go.

```sh
sh tools/coherence/check.sh
```

`npm run check:coherence` runs the full command, and `npm run test:affected` runs the affected project, helper and hook checks (or the full check with `--full`).

The check runs the Node tests in this folder, sends sample edits through the configured host commands, and runs every rule across the project specs. A pass shows that the commands can deliver advice. Only a live session can confirm that its host trusts the hooks and runs them.

[`rules.txt`](rules.txt) lists each required rule once, sorted. The check fails when a rule is missing, extra, repeated, failed, skipped or not run. A batched Node rule also fails when two tests have its title. The QA scope rule must keep the QA schema private.

The TypeScript projects run their listed Node test files in one call each. The addon and the Go uploader run each rule on its own. For client tests, Coherence runs only the exact title in `via`. A missing or duplicate title fails the check. For the other named Lua suites, the [Lua runner](lua-test.sh) requires the full suite to succeed and the output to include a complete `PASS` line for the title. The check runs each suite once and checks each title in the saved output.

The scripts disable telemetry and update checks. Local records under `.coherence/` stay out of version control.

## Add a rule

For a repeated failure, add a synthetic case to a test suite that CI runs. For a change to raid sync, check the full sequence from confirmation to recorded attendance. For loot, check a repeated upload, a change during settlement and a replay of the saved awards.

1. Add the rule to the spec with the exact test title or performance scenario name in `via`. For a test with several cases, name each case that must run.
2. Add the test file or Go package to the project runner: `testJson` in the TypeScript project `coherence.config.json`, `test` in [`tools/qm-uploader/coherence.config.json`](../../tools/qm-uploader/coherence.config.json), or `tests` in [`addon/coherence.config.json`](../../addon/coherence.config.json).
3. Add the rule to `rules.txt` as `project: name (form)`.
4. Run the check. Confirm that the rule passes and that removing the test from the runner makes the check fail.

The performance checks enforce allocation, retained memory, frame creation and UI operation limits. CPU time is advisory.
