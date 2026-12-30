# Production secret bindings

The bot's application secrets live in Cloudflare. The release does not read them from a secret manager or copy them into the release
environment. A local secret manager supplies API authentication through its proxy. The names are in
`apps/bot/production-secrets.ts`. Non-production stages keep synthetic credentials and fake Discord.

## Keys the owner sets in Cloudflare

Set each one as a Worker secret on the production bot Worker **before** the release that adds its name. The release guard
stops a release while a name is missing. No key is in this repository.

- `AGENT_RUN_TOKEN_SECRET` signs the run tokens of the bot tool API (`docs/bot-agent-loop.md`). Use a random value of at
  least 32 bytes. No other Worker holds it.
- `GIPHY_API_KEY` and `KLIPY_API_KEY` serve the `post_gif` tool (`docs/flair.md`). The Klipy key is part of its request
  URL, so the bot never logs or returns a provider request URL.
- `WCL_CLIENT_ID` and `WCL_CLIENT_SECRET` serve the Warcraft Logs reads. Set both as Worker secrets. The production deploy
  workflow defaults `TIGER_TEAM_WARCRAFT_LOGS` to `1` so production keeps inheriting both secrets; set the repository variable
  `TIGER_TEAM_WARCRAFT_LOGS` to `0` to turn Warcraft Logs off (local releases opt in with `TIGER_TEAM_WARCRAFT_LOGS=1`).
  The guild ID is the plain variable `WCL_GUILD_ID` in `apps/bot/prod-vars.ts`.
- `BLIZZARD_CLIENT_ID` and `BLIZZARD_CLIENT_SECRET` serve the Forever Auction House prices (a free Battle.net API client with
  the client credentials flow). Set both as Worker secrets, then set the repository variable `TIGER_TEAM_BLIZZARD_AH` to `1`.
  Until then the release does not inherit them, and the price tools and `/ah` say that prices are not set up. Optional plain
  variables: `BLIZZARD_REGION` (default `us`), `BLIZZARD_FOREVER_RULESET_ID` (default `2`, Normal) and
  `BLIZZARD_FOREVER_AH_ID` (`114` for US Horde Normal in `apps/bot/prod-vars.ts`; `113` is Horde PvP).

## Optional deploy-supplied contact secrets

GitHub Actions supplies these optional personal Discord user IDs as repository secrets in `.github/workflows/deploy.yml`
(forwarded from `.github/workflows/ci.yml`), and `apps/bot/alchemy.run.ts` binds them as production Worker secrets when
non-empty. Both are optional in development and test stages (test stages bind a synthetic `DISCORD_PROFILE_CONTACT_ID`
and leave `ALERT_DM_USER_ID` unset).

- `DISCORD_PROFILE_CONTACT_ID` names the Discord user mentioned in the Guilds Forever acceptance DM. If unset in
  production, the Guilds Forever acceptance DM is skipped and its queued job fails closed without sending a message.
- `ALERT_DM_USER_ID` names the Discord user who receives Cloudflare health alert DMs from `/hooks/cloudflare-alert`.
  If unset in production, `/hooks/cloudflare-alert` returns HTTP 404 and alert DMs are skipped.

## Optional live agent eval

Put the same random value of at least 32 bytes in the production bot Worker secret `AGENT_EVAL_SECRET` and in
the GitHub Actions repository secret `AGENT_EVAL_SECRET`. Set repository variable `TIGER_TEAM_AGENT_EVAL` to `1`
after both secrets are ready. The release then inherits the Worker secret. The deploy signs the current commit SHA
and sends it to `POST /agent-eval` after the site check. The bot accepts only the SHA it is serving.

## Release guard and launcher

The release guard checks secret names, deployment IDs and version IDs only. Every name must be a `secret_text` binding. The
latest uploaded version must be the one version that serves all production traffic. The guard sets
`bindings_inherit=strict`, so Cloudflare refuses an inherited name it cannot resolve.

The script upload API inherits from the latest uploaded version and cannot pin an earlier one. Stop if an unpublished or
split deployment exists. Do not use this path to create a new Worker or rotate a secret; those are owner actions.

The launcher keeps the release-readiness gate and refuses CLI override flags. Two modes:

- The GitHub Actions release job on `ubuntu-24.04` holds `CLOUDFLARE_API_TOKEN`. The launcher refuses the proxy marker there.
  This is the normal release after a push to `main`. No CI or deploy runner runs on a local agent host.
- A local release runs through an operator secret-manager proxy wrapper. The token marker is for proxy authentication, not an
  application credential.

Run the read-only production plan from `apps/bot`, with credentials supplied by your secret manager:

```sh
nix develop ../.. --command \
  env CLOUDFLARE_API_TOKEN=<cloudflare-api-token> \
  CLOUDFLARE_ACCOUNT_ID=<cloudflare-account-id> \
  WORKERS_DEV_DOMAIN=<workers-dev-domain> \
  ALCHEMY_HOME="$HOME/.alchemy" CI=true ALCHEMY_TELEMETRY_DISABLED=1 \
  ASTRO_TELEMETRY_DISABLED=1 node scripts/plan-production.ts
```

The plan refuses remote writes, SQL, credential writes, and shared state bootstrap or upgrade. It can report adoption for an
explicitly marked resource. It does not save the adoption. Its output in
`.agent/production-plan/` holds only status, action summaries and IDs. A failed plan is a release stop. The rules in
`docs/recovery.md` still apply.
