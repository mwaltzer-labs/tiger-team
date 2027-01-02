# Dependency updates

This guide gives the setup and update steps for the rules in [SECURITY.md](../.github/SECURITY.md).
Read [recovery.md](recovery.md) before any remote action.

## One-time repository setup

Complete these settings in GitHub repository settings so Dependabot can open security updates and run CI checks.

1. Enable **Dependabot alerts** and **Dependabot security updates** under **Code security**.
2. Leave `CLOUDFLARE_API_TOKEN` out of Dependabot secrets. A pull request that Dependabot opened skips the stage run (`--no-stage` in `.github/scripts/ci_scope.py`), also when a maintainer pushes to it, and every other check must pass. The stage run happens on the merge commit: a push to `main` runs each job that the pull request skipped, and the deploy waits for it. A maintainer reads the lockfile diff before merging.

## Automated updates

`.github/dependabot.yml` runs weekly updates for root npm workspaces, `tools/coherence`, GitHub Actions, and Nix flake inputs.
GitHub applies the default three-day cooldown to version updates.
Dependabot security updates ignore the cooldown and open immediately.

Root npm groups `agents` and `@earendil-works/*` into the `pi-schema` group before `non-major`. Only `@earendil-works/pi-durable` and `agents` directly enter the `PI_SCHEMA_ID` calculation (`apps/agent/scripts/agent-build-id.ts`), while the other `@earendil-works/*` packages share the same update group.
Other minor and patch updates group into one pull request for each ecosystem.
Major updates open separate pull requests.

Dependabot does not move npm aliases (`typescript-compiler`), the Go and Bun CI pins, or jsign; these stay manual.

## Review procedure

1. Check that CI passed the install-script diff against `.github/reviewed-install-scripts.txt` and `npm audit signatures` for both the root tree and `tools/coherence`.
2. Run `npm ci --ignore-scripts` and `npm audit` locally when you inspect an update.
3. Verify new packages, install-script changes, and unattested owner or repository changes against [SECURITY.md](../.github/SECURITY.md).
4. Do not rely on a clean `npm audit` alone for security, production readiness, or recovery checks.

## Package constraints

- Keep `alchemy`, `@alchemy.run/cloudflare`, and `@alchemy.run/test` on `2.0.0-beta.x` until a stable 2.x release exists. Keep production names, class bindings, SQL filenames, and migration hashes unchanged.
- Keep root and site `typescript` on `6.x` for Astro and Volar. Keep `typescript-compiler` on `npm:typescript@7.x` and call it by name rather than `.bin/tsc`. Do not install TypeScript 7.1 development builds.
- Before you update `@effect/tsgo`, check that the release lists the installed TypeScript line and that `apps/bot/test/effect-diagnostics.test.ts` passes. The diagnostics need the `@effect/language-service` plugin entry in `tsconfig.json`. Without it, `effect-tsgo tsrs` passes with no Effect check.
- `@xstate/effect` is experimental. Check its `effect` and `xstate` peer ranges before an update.
- Keep `tla` on `0.0.x` (see [SECURITY.md](../.github/SECURITY.md)), currently held at `0.0.21` (see [spec/lifecycle/README.md](../spec/lifecycle/README.md)). The `package.json` version and the `package-lock.json` version must be equal, and the lockfile must resolve to the npm registry. CI checks this. The `tla` ignore rule in `.github/dependabot.yml` blocks newer versions. Change that rule and the held version together.
- Keep the `css-select` override on `7.x`. `svgo` still asks for `6.x`, which pulls in a `domutils` release with open advisories. Remove the override when `svgo` asks for `css-select` 7 or newer.
- Keep the `css-what` override on `8.1.0` or newer. `svgo` still asks for `7.x`, which has open advisories. Remove the override when `svgo` asks for `css-what` 8.1 or newer.
- Keep the `glob` override on `15.0.14` or newer. `@sentry/bundler-plugins` still asks for `^14.0.6`, which has open advisories. The `sourcemaps.assets` and `sourcemaps.ignore` options of that plugin fail with `glob` 15, so do not use the plugin while the override is present. `apps/bot/scripts/upload-sourcemaps.ts` uploads the source maps without it. Remove the override when the plugin asks for `glob` 15.0.14 or newer.
- Keep the `ws` override on `8.23.4` or newer. `miniflare` still pins `8.23.1`, which has open advisories. Remove the override when `miniflare` asks for `ws` 8.23.4 or newer.
- Keep the `zod` override of `@discord/embedded-app-sdk` on `4.6.6` or newer. The SDK still asks for `^3.9.8`, which has an open advisory. Its JavaScript uses its own bundled copy, so the override changes only the types. Its event callbacks become `any`, so write the parameter type at each `subscribe` call. Remove the override when the SDK asks for `zod` 4.6.6 or newer.
- Keep `workerd` parent-specific across Alchemy, `miniflare`, and `wrangler`. Do not force one version across them.
- Keep `sentry` on `0.50.x` while `@sentry/bundler-plugins` requires `^0.50.0` so the bundler plugin and `upload-sourcemaps.ts` share one copy. The `sentry` ignore rule in `.github/dependabot.yml` blocks `>=0.51.0` until `@sentry/bundler-plugins` upgrades.
- Keep `@anomaly/tear` and `@anomaly/tear-cloudflare` test-only. They have no install scripts and pick a native binary by platform or `TEAR_BIN`.

## Nix flake and CI toolchain updates

Dependabot opens weekly pull requests for `flake.lock`.
When `nixpkgs` changes the Go, Bun, or `rcodesign` version, update the matching CI pins so `.github/scripts/check-dev-shell.sh` passes.

1. Choose or review a `nixos-unstable` commit in `flake.lock` that is at least three days old.
2. Update the matching Go version and SHA-256 digest in `.github/scripts/install-go.sh`.
3. Update the matching Bun version and SHA-256 digest in `.github/workflows/ci.yml`.
4. Update the matching `rcodesign` version and SHA-256 digests in `.github/scripts/install-rcodesign.sh`.
5. Keep `nodejs_26` pinned through `nixpkgs-node` in `flake.nix`. Update `nixpkgs-node` manually when a newer Node 26 release in `nixpkgs` is at least three days old, or immediately for a Node security release.
6. Run `nix develop --command sh .github/scripts/check-dev-shell.sh` and `nix develop .#addon --command sh .github/scripts/check-dev-shell.sh addon`.
7. Hosted CI runs `nix flake check`, which builds and tests `.#qm-uploader` and `.#downloads` alongside ShellCheck and Actionlint. Locally you can build them with `nix build .#qm-uploader` and `nix build .#downloads`.
