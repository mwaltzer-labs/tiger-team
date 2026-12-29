# Conformance specification

This specification maps conformance laws, fence layers, and architectural dimensions to Tiger Team checks. `tools/oxlint/tiger/baseline.json` enforces the zero-debt escape baseline.

## Conformance laws and evidence labels

Tiger Team tracks conformance against seven architectural laws.

| Law | Observable guarantee |
| --- | --- |
| L1. Authority and capability enforcement | A denied approval leaves protected handler execution at zero. Invocation rights never grant policy edit rights. |
| L2. Projection equivalence and explicit reachability | Permitted surfaces return equivalent domain outcomes for identical inputs and rights. Excluded surfaces have no execution path. |
| L3. Unknown stays distinct | Missing, failed, or late evidence remains distinct from zero, refusal, or pass through storage and replies. |
| L4. Single durable owner and replay safety | Each durable fact has one authoritative writer. Replaying a persisted decision causes no duplicate external effect. |
| L5. Owed work stays findable | Accepted background work stays discoverable for recovery, reconciliation, or explicit cancellation after crashes or restarts. |
| L6. Cartridge isolation and two-part removal | Removing a cartridge keeps retained dependencies working and removes the retired component from discovery, execution, and schedules. |
| L7. Honest verification | Every guard has a failing control that fails for the intended reason and a clean control that passes. Incomplete checks stay `not-checked`. |

Every conformance claim uses one of these evidence labels.

- `proved` means a deductive proof establishes the stated property under explicit model assumptions.
- `bounded-checked` means a model checker explored all states within declared bounds.
- `property-tested` means generated inputs or histories checked an independent invariant.
- `lint-fenced` means a static rule rejects a named source pattern within a declared scope.
- `review-only` means inspection supports the claim and no automated check enforces it yet.
- `not-checked` means no completed check supports the claim.
- `inapplicable` means the law condition is absent and the reason is stated.

## Six fence layers

Each fence layer maps to concrete checks in this repository with its current evidence label. Mechanisms marked **Active** run in automated checks today. Mechanisms marked **In progress** are planned gaps with no active gate yet.

| Layer | Evidence | Active mechanisms | In progress |
| --- | --- | --- | --- |
| 1. Governance and pins | `review-only` (docs content), `lint-fenced` (links and pins) | [SPEC.md](SPEC.md), [AGENTS.md](AGENTS.md), and [.github/SECURITY.md](.github/SECURITY.md) state rules and boundaries (`review-only`). `npm run check:docs` checks file references, script names, and addon versions (`lint-fenced`). `.github/scripts/ci_scope.py` includes `SPEC.md` in the doc-only set. `package.json`, `package-lock.json`, and `flake.lock` pin exact versions. `.github/workflows/ci.yml` checks `.github/reviewed-install-scripts.txt` and `npm audit signatures`. | Record owner decisions on vendored upstream references. |
| 2. Compiler and Effect diagnostics | `lint-fenced` (strict TS and Effect diagnostics), `not-checked` (five Effect rules) | `tsconfig.json` enforces `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, and `erasableSyntaxOnly`. CI runs `npm run typecheck`, workspace typechecks for `@tiger/site` and `@tiger/agent`, and Astro typechecks. `npm run typecheck:effect` runs the Effect-patched `tsrs` from `@effect/tsgo` on `tsconfig.json`, `apps/agent/tsconfig.json`, and `tools/oxlint/tiger/tsconfig.json` in CI. Error and warning diagnostics fail the job, except `globalErrorInEffectCatch`, `globalErrorInEffectFailure`, `multipleEffectProvide`, `unknownInEffectCatch`, and `unstableApiUsage`, which `tsconfig.json` turns off. `tools/oxlint/tiger/check-suppressions.ts` blocks workspace `tsconfig.json` files that extend root `tsconfig.json` from stripping `@effect/language-service` or disabling Effect rules. `apps/bot/test/effect-diagnostics.test.ts` is the must-fail and clean control. | Repair the sources of the five rules that are off, then turn each on. Run Effect diagnostics on the `@tiger/site` project. |
| 3. Oxlint plugins and ratchet | `lint-fenced` | `oxlint.config.ts`, `tools/oxlint/anti-slop/index.ts`, `tools/oxlint/tiger/config.ts`, `tools/oxlint/tiger/ratchet.ts`, `tools/oxlint/tiger/baseline.json`, and `tools/oxlint/tiger/check-suppressions.ts` enforce boundary, pattern, anti-slop, shadcn, native TypeScript and Unicorn type-escape and directive rules (`typescript/no-non-null-assertion`, `typescript/no-explicit-any`, `typescript/ban-ts-comment`, `unicorn/no-abusive-eslint-disable`), suppression, and Tiger Team domain rules. `verify/lint-fence.verify.json` verifies clean and failing fixtures. All nine `anti-slop-effect/*` rules and `anti-slop/max-ternary-depth` are `error` with no baseline debt. CI runs `tools/oxlint/anti-slop/**/*.test.ts`. `tools/oxlint/tiger/oxlint-plugin-effect-tests.ts` also rejects aliased runtime escapes in tests. | Align view boundary selectors with `apps/site/`. |
| 4. Hermetic commit and push gate | `lint-fenced` (CI candidate checkout), `not-checked` (local `jj` hook) | Hosted CI in `.github/workflows/ci.yml` checks the exact candidate commit in a clean checkout. CI selects jobs by changed path and reuses a passing job only when the tested merge tree and pull request base match the deployed commit. The `verify` job installs with `npm run setup`, the `lint` job installs with `npm ci`, and the deployed `e2e` job invokes Vitest directly. Jujutsu does not run Git commit hooks. | Add a clean-checkout local pre-push wrapper for Jujutsu and an unstaged-repair control test. |
| 5. Agent anti-bypass hooks | `lint-fenced` (pre-execution shell command policy), `review-only` (post-edit advice) | `scripts/vcs-command-policy.js` rejects shell commands that skip or disable a hook, such as `--no-verify` or `LEFTHOOK=0`, or that change a gate file. The pre-execution hooks in `.claude/settings.json`, `.codex/hooks.json`, `.pi/extensions/vcs-command-policy.ts`, and `.opencode/plugins/vcs-command-policy.ts` call it. `packages/core/test/vcs-command-policy.test.ts` has refused and allowed commands and runs each of the four hooks. `.claude/settings.json`, `.codex/hooks.json`, and `tools/coherence/` run advisory post-edit checks for related tests and plans (`review-only`). | The pre-execution hooks check shell commands only, not file edit tools. Add an Antigravity pre-execution hook. |
| 6. Runtime, protocol, and cartridge proofs | `proved`, `bounded-checked`, `property-tested`, `lint-fenced`, `not-checked` (mutation failure reason) | `npm run check:specs` checks and proves `spec/ReminderCancel.spock` (`proved`). `tools/lifecycle-models/run.ts` checks `spec/lifecycle/*.tla.ts` (`bounded-checked`; mutation controls check exit code `12` while the specific failed invariant remains `not-checked`). `tools/conformance/` verifies authority vectors and Tiger Team's profile (`property-tested`). `tools/infra-contract/check.ts` and `tools/architecture/check.ts` check bindings and AST boundaries (`lint-fenced`). `apps/bot/test/cartridge-removal.test.ts` removes one tool cartridge (`member_gear`) and its registrations from a temporary copy, type checks the copy, compares the tool lists, and has two failing controls (L6 for this cartridge only; schedule removal is `not-checked`). `apps/bot/test/infra-contract.test.ts` imports both Alchemy stack files under the Node permission model and fails on a file write, a network use, or a new process, with a failing control. CI runs `npm test`, `npm run test:effect`, `npm run test:tear`, deployed `e2e` via Vitest, and non-TS addon and uploader suites. | Extend the L6 removal test to a cartridge that owns a schedule. Expand real `workerd` and SQLite parity where Effect suites use fakes. |

## Six conformance dimensions

Each dimension maps to its active checks, laws, and remaining work.

### 1. Capability and interface braiding

- **Laws.** L1 and L2.
- **Enforced.** `apps/bot/src/capabilities/contract.ts` and `packages/capability/src/to-toolkit.ts` project shared capability contracts to Effect toolkits (`verify/capability-tools.verify.json`). `tools/architecture/rules.ts` rejects hand-rolled tool literals outside capabilities and isolates browser code from server modules. `tiger-boundaries/no-hand-rolled-surface`, `tiger-boundaries/no-browser-server-imports`, `tiger-boundaries/no-feature-transport`, and `tiger-patterns/contract-binding-matches-name` enforce contract and browser boundaries (`verify/lint-fence.verify.json`). `tools/conformance/` verifies chat and HTTP authority parity (`verify/conformance.verify.json`).
- **In progress.** Extract remaining approval gates and retry loops from domain handlers into contract and adapter boundaries. Consolidate hand-rolled HTTP and site client fetch paths onto typed operations.

### 2. Hexagonal core and removable cartridges

- **Laws.** L4 and L6.
- **Enforced.** `tools/architecture/check.ts` enforces workspace dependency direction, acyclic runtime imports, and core domain separation (`verify/architecture.verify.json`). `tiger-boundaries/no-core-adapters`, `tiger-boundaries/no-cross-layer-imports`, `tiger-d1/no-d1-outside-store`, `tiger-discord/no-direct-rest`, `tiger-runtime/no-core-import`, and `tiger-runtime/no-reexport` isolate D1 stores and Discord HTTP adapters from pure domain and capability modules (`verify/lint-fence.verify.json`).
- **In progress.** Separate remaining pure formatters and policy helpers from store modules under `apps/bot/src/stores/`. Extend the two-part removal test under L6 to more cartridges, including one with a schedule.

### 3. Lifecycle and durability

- **Laws.** L3, L4, and L5.
- **Enforced.** Pure `xstate/fsm` state tables live in `packages/core/src/lifecycle/` and are documented in [docs/lifecycles.md](docs/lifecycles.md). `tiger-lifecycle/single-writer`, `tiger-lifecycle/no-raw-state`, `tiger-lifecycle/ledger-writes`, `tiger-lifecycle/marker-scan`, and `tiger-lifecycle/fsm-only` enforce single-writer SQL tables, `postOnce` delivery custody, and pure FSM boundaries (`verify/lint-fence.verify.json`). `tiger-lifecycle/fsm-only` and `tools/architecture/rules.ts` permit the root `@xstate/effect` entry only in an `actors` folder under `packages/core/src/lifecycle/`, and table modules cannot import that folder. `apps/bot/test/effect/lifecycle-effect-actor.effect.test.ts` checks that the adapter runs with the pinned `effect` and `xstate` versions. `spec/ReminderCancel.spock` (`npm run check:specs`) and `spec/lifecycle/*.tla.ts` (`verify/lifecycle-models.verify.json`) verify invariants and weakened-model counterexamples.
- **In progress.** Preserve unexpected defects in remaining error handlers so crashes do not convert to terminal refusals. The static `xstate/fsm` tables plus Spock and TLA-ts models stay. No production actor uses `@xstate/effect`. Add `@tiger/capability/actor-watch` before the first production actor, because `tiger-patterns/watch-effect-actors` requires it.

### 4. Alchemy and runtime boundary

- **Laws.** L4, L5, and L7.
- **Enforced.** `apps/bot/alchemy.run.ts`, `apps/bot/production-secrets.ts`, `apps/bot/sentry-env.ts`, and `apps/agent/alchemy.run.ts` declare Worker resources, Durable Objects, Workflows, and inherited secret names. `tools/infra-contract/check.ts` verifies offline bindings, consumer `Env` types, cross-worker `PiBotService` RPC methods, secret inheritance, and production versus test stage isolation (`verify/infra-contract.verify.json`). `tiger-patterns/no-module-level-mutable-state` and `tiger-patterns/no-shared-pending-cache` guard Worker isolate hygiene. `apps/bot/test/infra-contract.test.ts` checks that an import of either stack file writes no file, uses no network, and starts no process.
- **In progress.** Consolidate scattered `process.env` reads in scripts and test helpers behind typed configuration boundaries.

### 5. Code, type, and test hygiene

- **Laws.** L3 and L7.
- **Enforced.** `tools/oxlint/anti-slop/index.ts`, `tiger-schema/no-zod`, `tiger-runtime/no-promise-entry`, `effect-tests/no-manual-effect-runtime-in-tests`, `no-comments/no-comments`, `no-comments/directive-reason`, and `tiger-debt/debt-ledger` block new type escapes, `zod` imports, manual Effect runtimes, module mocking, and unexplained comments. `tools/oxlint/tiger/check-suppressions.ts` rejects added or widened suppressions. `tools/oxlint/tiger/baseline.json` enforces the zero-debt escape baseline.
- **In progress.** Migrate remaining manual Effect runtime test helpers to `@effect/vitest` (`it.effect` and `it.layer`). Keep every count in `tools/oxlint/tiger/baseline.json` at zero when touching affected modules.

### 6. Harness and trust-fence integrity

- **Laws.** L7.
- **Enforced.** Exact dependency pins in `package.json`, `package-lock.json`, and `flake.lock`. CI signature verification (`npm audit signatures`), install-script allowlist checks (`.github/reviewed-install-scripts.txt`), Coherence checks (`npm run check:coherence`), documentation checks (`npm run check:docs`), and must-fail mutation controls in `verify/lint-fence.verify.json`, `verify/conformance.verify.json`, `verify/architecture.verify.json`, `verify/infra-contract.verify.json`, and `verify/lifecycle-models.verify.json`. Pre-execution agent hooks call `scripts/vcs-command-policy.js` (Layer 5 gives the limits). CI runs the vendored anti-slop unit tests.
- **In progress.** Add a Jujutsu candidate-commit pre-push wrapper.

## Non-TypeScript product surfaces

The Lua addon (`addon/`) and Go uploader and installer (`tools/qm-uploader/`) are outside the TypeScript stack. Their conformance rests on [addon/SYNC.md](addon/SYNC.md), [addon/QA.md](addon/QA.md), `npm run test:loot`, and the Go tests and release verification in [tools/qm-uploader/README.md](tools/qm-uploader/README.md).

## Verification commands

Run focused checks from the repository root inside `nix develop`. Hosted CI runs the full suites and deployed stage checks on `.github/workflows/ci.yml`.

- `npm run test:affected` runs Coherence and tests affected by changed files.
- `npm run lint -- --deny-warnings <files>` runs Oxlint and checks against `tools/oxlint/tiger/baseline.json`.
- `npm run check:docs` validates documentation paths, links, script names, and addon versions.
- `npm run check:specs` formats, model-checks, and proves `spec/ReminderCancel.spock`.
- `bash verify/run.sh lint-fence` runs the Oxlint and suppression fence checks.
- `bash verify/run.sh conformance` runs the Spock model, published vectors, and Tiger Team authority profile checks.
- `bash verify/run.sh architecture` runs the AST architecture fence and property tests.
- `bash verify/run.sh infra-contract` runs the offline Alchemy stack and RPC contract checks.
- `bash verify/run.sh lifecycle-models` runs the TLA-ts lifecycle models and mutation controls.
- `bash verify/run.sh capability-tools` runs the CLI and MCP capability projection checks.
