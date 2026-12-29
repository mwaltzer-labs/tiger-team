# Source

Repository: https://github.com/joelhooks/rat-stack

Commit: `447836e4d314d622d459d059505e2116e822f452`

License: MIT (retained in `LICENSE`).

Owner: Tiger Team maintainers.

## Retained upstream files

Copied on 2026-12-17 from the pinned upstream snapshot:

- `LICENSE` (unchanged)
- `oxlint-plugin-debt-ledger.ts` (adapted)
- `oxlint-plugin-effect-tests.ts` (adapted)
- `oxlint-plugin-no-comments.ts` (unchanged)
- `check-suppressions.ts` (adapted)
- `oxlint-plugin-boundaries.ts` (adapted)
- `oxlint-plugin-patterns.ts` (adapted)

## Local changes

- `check-suppressions.ts`: changed the CLI fix hint from `scripts/check-suppressions.ts` to `tools/oxlint/ratstack/check-suppressions.ts`, made added or broadened suppressions exit 1 and comparison/git/ref failures exit 2 (including checking `git diff` and `git show` exit codes and rejecting flag-like or missing `--base`/`--head` values), updated report messages to match the failing behavior, excluded vendored paths matching `ratstackVendoredIgnorePatterns` via `isRatstackVendoredFile` in `./config.ts`, ignored `...ratstackVendoredIgnorePatterns` inside root `oxlint.config.ts` `ignorePatterns` only when imported without alias or shadowing from `./tools/oxlint/ratstack/config.ts`, and flagged removals from `jsPlugins` in root `oxlint.config.ts` and `ratstackJsPlugins` in `tools/oxlint/ratstack/config.ts`.
- `oxlint-plugin-effect-tests.ts`: the rule also finds runtime runners behind import aliases, namespace aliases, destructuring, assignments, TypeScript wrappers and references that are passed without a call. It reports the place where a test gets the runner. A local binding or an import from another module that has the name `Effect` or `ManagedRuntime` is not a runner, and neither is a computed variable key.
- `oxlint-plugin-boundaries.ts`:
  - Added a `stackImport` check to `no-cross-layer-imports`. Modules in `apps/relay/src` and `apps/site/src` cannot import a Stack file (`alchemy.run.ts`). Modules in `apps/bot` and `apps/agent` cannot either, except Stack files, root `*.config.*` files, `scripts/` and `test/`. A query or hash suffix on the specifier does not change the result.
  - Set `repoRoot` to three parent directories above this file (`../../..`).
  - Added `apps/site/src/scripts` to `isFeature` to match Tiger Team's browser script directory. `isBrowserZone` includes it through `isFeature`, and `no-feature-transport` refuses direct transport there. The scripts call `apps/site/src/client` instead. The `featureTransport` message names that directory in place of the upstream Foldkit command path.
  - Restricted scoped workspace lookup in `normalizeWorkspacePath` to `@tiger/*` and recognized reserved Rat Stack workspace names (`cli`, `infra`, `web` under `apps/`; `auth`, `capability`, `devtools` under `packages/`) in addition to directories present on disk.
  - Removed the upstream-only `packages/events/basin` check and the site cartridge seam checks (`code-mode`, `crash`, `events`, `flags`, `workshop`) from `no-cross-layer-imports`. Kept `packageApp`, `capabilityDomain`, and `infraOwner`.
  - Removed `no-code-snippets-in-runtime` because Tiger Team does not use `packages/code-snippets`, `packages/og`, `shiki`, `@shikijs/*`, `satori`, or `@resvg/resvg-js`.
  - Removed `no-devtools-in-production` because Tiger Team has no `packages/devtools`, `packages/auth/devtools`, `apps/cli`, or `apps/*/src/dev` directories.
  - Updated `@rat-stack/*` and adapter examples in diagnostic messages to `@tiger/*` and Tiger Team paths.
- `oxlint-plugin-patterns.ts`:
  - Set `repoRoot` to `../../..`.
  - Removed the imports of absent upstream files `source-regex-policy.ts` and `landmines/finding.ts`. Inlined the `<what>. <why>. Fix: <step>.` `budgetMessage` helper for `hoist-schema-compile`.
  - Removed `audited-content-regex` because it depends on the absent `source-regex-policy.ts` policy file and upstream `.svx` pipeline.
  - Removed `learn-snippet-idiom` because it matches only the absent `.brain/data/learn-cards/` directory.
  - Removed `flag-removal-date` because Tiger Team does not use `@tiger/flags`, `@tiger/core/flags`, or `defineFlag`.
  - Updated `isCapabilityWatcherModule` and its message from `@rat-stack/capability` to `@tiger/capability`.
  - Adapted `contract-binding-matches-name` to match `defineContract` from `@tiger/capability` or `apps/bot/src/capabilities/contract.ts`, accepting either a leading string literal or an object literal with a static `name` property.
  - Updated `effect-ui-view-boundaries` to match Tiger Team's `apps/site/src/(?:client|features|scripts)/` view directories in addition to `apps/web/src/(?:client|features)/`.
  - Updated `hoist-schema-compile` fix messages to point to `tools/oxlint/ratstack/baseline.json`.

## Enabled upstream package plugins

- `xstate-effect/no-inline-effect`: enabled at `"error"` in root `oxlint.config.ts` via `@xstate/effect/oxlint` with zero baseline debt.

## Upstream rules not included here

- `rat-stack-patterns/audited-content-regex`: omitted; depends on absent `source-regex-policy.ts`.
- `rat-stack-patterns/learn-snippet-idiom`: omitted; targets absent `.brain/data/learn-cards/`.
- `rat-stack-boundaries/no-code-snippets-in-runtime`: omitted; targets absent `code-snippets`, `og`, `shiki`, `satori`, and `@resvg/resvg-js`.
- `rat-stack-boundaries/no-devtools-in-production`: omitted; targets absent `packages/devtools`, `packages/auth/devtools`, `apps/cli`, and `apps/*/src/dev`.
- `rat-stack-patterns/flag-removal-date`: omitted; targets absent `@tiger/flags`, `@tiger/core/flags`, and `defineFlag`.
- `ultracite/oxlint/core` and `landmines/*`: not part of this vendored set. [The anti-slop record](../anti-slop/UPSTREAM.md) owns the `anti-slop/*` and `anti-slop-effect/*` rules.

## Updates and rollback

To update from upstream, diff the retained files against the new pinned commit of `joelhooks/rat-stack`, verify MIT license headers, and re-apply only the documented local changes above. To roll back, remove `tools/oxlint/tiger/` and `verify/lint-fence.verify.json`, and revert the wiring in `oxlint.config.ts`, `package.json`, and `.github/workflows/ci.yml`.
