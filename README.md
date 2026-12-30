# Tiger Team

Tools for the Tiger Team guild. One Cloudflare Worker serves the site, the public JSON feeds, the Discord bot and the application flow. The Tiger Quartermaster addon, its uploader and its installer run on members' PCs.

Design tokens live in `packages/ui/src/tokens.ts`, site copy lives in `apps/site/src/content/`, and feature docs live in `docs/`. [AGENTS.md](AGENTS.md) holds the rules for agents and contributors. [.github/SECURITY.md](.github/SECURITY.md) holds the security rules for member data, reports and dependencies. [SPEC.md](SPEC.md) maps conformance checks, and `tools/oxlint/tiger/baseline.json` tracks the zero-debt lint baseline.

## Where things are

| Path | What it holds |
| --- | --- |
| `apps/bot` | The Worker, the Discord bot, the Alchemy stack (`alchemy.run.ts`), the production settings (`prod-vars.ts`) and the secret names (`production-secrets.ts`). |
| `apps/site` | The Astro site. |
| `apps/agent` | The private Pi Worker that runs the chat agent. See [apps/agent/README.md](apps/agent/README.md). |
| `apps/relay` | The Discord mention relay. It runs on a VM, not on Cloudflare. |
| `packages/core` | Shared rules, lifecycle modules and the D1 migrations (`packages/core/migrations`). |
| `packages/ui`, `packages/capability` | The shared UI, and the code that turns capability contracts into Effect toolkits. |
| `addon` | The Lua addon. See [addon/README.md](addon/README.md). The contract between the addon, the uploader and the bot is [addon/SYNC.md](addon/SYNC.md). |
| `tools/qm-uploader` | The Go uploader and installer. See [tools/qm-uploader/README.md](tools/qm-uploader/README.md). |
| `tools/coherence` | Edit advice and the check that CI runs. See [tools/coherence/README.md](tools/coherence/README.md). |
| `tools/oxlint` | The lint rules and the lint baseline (`tools/oxlint/tiger/baseline.json`). |
| `tools/architecture`, `tools/infra-contract`, `tools/lifecycle-models`, `tools/capabilities`, `tools/conformance` | Checkers and local tools. See [docs/architecture-checks.md](docs/architecture-checks.md), [docs/lifecycles.md](docs/lifecycles.md) and [docs/capability-tools.md](docs/capability-tools.md). |
| `spec` | Spock protocol models. See [spec/README.md](spec/README.md). |
| `verify` | One verification plan for each feature (`verify/<family>.verify.json`). |
| `docs` | One note for each feature, and the operator runbooks ([docs/recovery.md](docs/recovery.md), [docs/production-secrets.md](docs/production-secrets.md)). |
| `scripts` | Repository scripts, such as `check-docs.ts`, `test-affected.ts` and `safe-worktree-cleanup.sh`. |

## Set up a checkout

1. Run `jj root` to confirm that the checkout is a Jujutsu repository. Use Jujutsu with colocated Git.
2. Enter the project shell with `nix develop`. It supplies Node, Go, Lua 5.1, Python, Bun, jq and the other tools.
3. Run `npm run setup`. It runs `npm ci` and installs Coherence with its own lockfile. Run it again after a lockfile change.

Do not put credentials in the repository.

## Run the checks

Run each command from the repository root inside `nix develop`.

| Command | What it does |
| --- | --- |
| `npm run test:affected` | Checks that Coherence is installed, runs affected Coherence and workflow checks, then runs each test file that imports a changed file. Run it before every push. |
| `npm run lint -- --deny-warnings <file>...` | Lints the named files and compares them with the lint baseline. |
| `npm run typecheck` | Type checks the root project. Use `--workspace @tiger/site` or `--workspace @tiger/agent` for a workspace. |
| `npm run check:docs` | Lints the Markdown docs: layout, paths, links, `npm run` names and addon versions. |
| `npm run garden:check` | Runs the self-tending garden hygiene checks in one pass. See [docs/garden.md](docs/garden.md). |
| `bash verify/run.sh <family>` | Runs the checks of one verification plan. `--dry-run` lists them. |
| `npm test`, `npm run test:effect`, `npm run test:tear`, `npm run check:specs` | The unit tests, the Effect tests, the Tear simulations and the Spock models. |
| `npm run test:loot` | The loot simulations. They need Lua 5.1. |
| `npm run check` | Lint, type checks, tests, specs and build in one run. CI runs the same work as separate jobs. |
| `npm run check:coherence` | The Coherence check alone. |

Addon and uploader checks run in the addon shell. See [addon/QA.md](addon/QA.md) and the uploader README.

`npm run e2e` deploys a real test stage on Cloudflare. It is not a local check. Run it only with an approved target and the recovery plan in [docs/recovery.md](docs/recovery.md). Test stage names are `pr-<number>`, `req-<number>`, `ci-main` or `e2e-<lowercase-id>`. The script refuses production. Keep `apps/bot/.alchemy` until the stage is destroyed.

## CI

`.github/workflows/ci.yml` runs on each non-draft pull request (including when marked ready for review) and each push to `main`. `.github/scripts/ci_scope.py` reads the changed paths and picks the jobs. Draft pull requests skip all jobs until marked ready for review.

- A change to a root document (`README.md`, `AGENTS.md`, `CLAUDE.md`, `.github/SECURITY.md`) or to a file in `docs/` runs the `docs` job only. `docs/discord-loot-guide-pin.md`, `docs/agent-tool-access.md`, `docs/garden.md`, `docs/legendary-chains-design.md` and each `*.spec.md` file are exceptions. A README in an app, package or tool folder counts as a change to that folder.
- A path that no rule names runs every job except `nix`.
- A pull request runs the jobs that its paths need.
- `uploader-macos` is skipped by `ci_scope.py` while hosted macOS minutes are disabled; `build-uploader` still runs Go vet, Go tests, and download bundling on GitHub-hosted `ubuntu-24.04`.
- A push to `main` compares the change with the last commit that reached production. Any code change turns on every job except `models` and `uploader-macos`, which keep their own paths. A job that already passed for the same files in the pull request does not run again.
- The `check` job fails unless every job ended as the scope asked. The deploy waits for `check` alone.

The jobs are `docs`, `lint`, `typecheck`, `test`, `models`, `build`, `build-uploader`, `verify`, `addon`, `uploader-macos`, `nix` and `e2e`. The `e2e` job deploys a test stage in each of three shards, and checks the Pi adoption in a fourth part. Every Linux job runs on GitHub-hosted `ubuntu-24.04`, and `uploader-macos` runs on the hosted macOS runner.

Design tokens (`packages/ui/src/tokens.ts`) and site copy (`apps/site/src/content/`) live in this repository, so every CI job builds from the same checkout.

`.github/workflows/quartermaster-qa.yml` is the nightly workflow. It runs longer raid simulations and every verification plan.

## Deploy

A push to `main` deploys production through the `deploy` job of the CI run, after `check` passes. A change that only touches the documents that run the `docs` job alone does not deploy. To deploy again, re-run all jobs of the CI run for the tip of `main`. If the tip is a docs-only push, that run does not deploy. Push a code change instead. No other workflow deploys.

To roll back, open a pull request that reverts the commit. See [docs/recovery.md](docs/recovery.md).

```sh
npm run ship --workspace @tiger/bot
```

`ship` runs the root check, the deployed end-to-end run and the deploy, and stops at the first failure. `npm run deploy --workspace @tiger/bot` skips the checks. `apps/bot/scripts/deploy.sh` refuses to run outside the GitHub Actions release job and an authorized local secret-manager proxy.

- The Worker secrets stay in Cloudflare. The deploy inherits them by name (`apps/bot/production-secrets.ts`). Never put a secret value in chat, a log, this repository or a report. See [docs/production-secrets.md](docs/production-secrets.md).
- The Alchemy state of production can hold secret values. It stays in the shared Cloudflare state service. Test state is local. Do not attach it to CI artifacts.
- Keep the production names and the Durable Object and Workflow identities unchanged. [docs/recovery.md](docs/recovery.md) lists the changes that stop a release.
- The deploy runs Alchemy twice. The second run rebuilds the site from the live Worker.
- The deploy does not publish the Discord mention relay. [docs/recovery.md](docs/recovery.md) describes the relay update.
- The live model settings are in `apps/bot/prod-vars.ts`.

## Health alerts

Each cron run checks the pipeline (`apps/bot/src/health-check.ts`) and logs one error for each problem. Workers Issues groups the errors. `apps/bot/alchemy.run.ts` creates the webhook, the notification policy and the issue automation that send them to `/hooks/cloudflare-alert` (`apps/bot/src/alert-webhook.ts`). The bot sends the GM a Discord DM, with #bot-log as the fallback. A short platform fault only logs a warning. The state of the tick is in `apps/bot/src/background-failures.ts`.

## Class and raid-role setup

The main character of a member sets the class and the raid role. The rank stays separate ([docs/ranks-and-roles.md](docs/ranks-and-roles.md)). Set the role maps in `apps/bot/prod-vars.ts`. The role sync stays off until the class map and the raid-role map are complete. The crew roles need `DISCORD_CREW_ROLE_IDS`.

To create the Discord roles and emoji, run the read-only check first. Add `-- --apply` after you read the report. The script reuses existing roles and emoji by name.

```bash
DISCORD_BOT_TOKEN=<token> nix develop path:. --command npm run member-roles --workspace @tiger/bot
```

The bot needs **Manage Roles**, a highest role above every class and raid role, and **Create Expressions** for emoji. The class and raid roles carry no permissions. A pending role delivery shows in `member_role_sync.last_error`:

- `discord_403` needs a permission or role-order fix.
- `member_not_in_server` waits for the member.
- `invalid_character` needs a valid main character.

## Changes from Discord

An officer or the GM can tag the bot to change Discord settings or the guild's own data. The bot never changes the website or its own code. It asks one question when a name is unclear. See [docs/bot-agent-loop.md](docs/bot-agent-loop.md).

#bot-log and #officers must stay officer-only. The log is an operating log, not a full audit.
