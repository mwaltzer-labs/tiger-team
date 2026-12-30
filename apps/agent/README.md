# Tiger Team Pi

This private Worker runs Pi Durable through the private model proxy. The default model is `MODEL_ID` in
`apps/agent/scripts/agent-config.ts`. A bot run can name `BOT_RUN_MODEL` in `packages/core/src/pi-bot.ts` instead.
Each conversation has its own SQLite Durable Object, and the Cloudflare lifecycle adapter restores stored work after an object restart.

```mermaid
flowchart LR
  Caller[Authorized Tiger Team Worker] -->|Private RPC| Pi[Pi Durable]
  Pi -->|VPC service| Tunnel[Cloudflare Tunnel]
  Tunnel --> Proxy[Model proxy]
  Proxy --> Vault[Secret manager]
  Vault --> Model[Model of the run]
```

- The Worker has no public HTTP route, no model credential, no Discord credential and no D1 binding. The private VPC service
  routes to the private model proxy, where the secret manager supplies the proxy's credential.
- Claude models on the proxy reject a forced tool choice, so Pi sends `auto` to them. The bot adds the web sources to the
  answer after the loop, from the `web_search` tool calls of that run.
- The model transport permits only POST requests to the chat completion path.
- The bot supplies its tools. Pi stores a tool request, the bot checks the arguments and the caller, runs the tool, and
  returns the result. Pi stores the result before it resumes. A read tool cannot approve or apply a change.
- The bot checks the caller's current Discord permissions and role order before each admin write, including Undo. The bot's
  Administrator role never grants those rights to the caller. An approval must belong to the requester.
- Use one conversation key per authorized user or channel, and never let user input select another user's key. No model tool
  can run an external write. Add tools only with explicit permissions and an interrupted-write recovery rule.

The RPC methods are in `apps/agent/src/worker.ts` and `bot-run.ts`: `ready`, `submit`, `result` and, for the bot,
`startBot`, `pollBot`, `completeBotTool` and `abortBot`. Use a stable event ID as the operation ID. A changed caller, prompt
or tool set for the same ID is refused. Each bot request uses its own `BotRun` SQLite object, and the original
`TigerConversation` objects stay in their original namespace. Reads are safe to repeat after an interrupted result delivery.
Limits on model calls, tool reads, result size and deadlines are constants in `apps/agent/src/`.

## Agent mode and code mode

`startBot` takes an optional `mode: "agent"` (`docs/bot-agent-loop.md`). In an agent run the model sees one `codemode` tool and
writes one script that calls many bot tools with `await tools.<name>(args)`. Pi Durable runs the script in QuickJS inside the
`BotRun` object and replays it from a journal after a restart. A Worker that cannot load the sandbox runs the same tools as
native tool calls.

- In code mode, Pi's `api()` shows tools and their inputs. The `searchSkills({ query, limit })` function finds skills for the
  caller. The bot serves the skill text through `read_skill`. A script can find a tool, read its skill, and call the tool in
  the same round. Use `read_skill({ references: [id] })` for a detail listed in `availableReferences`.
  Read any `deferred` entries in smaller groups. A reference has the same access rules as its parent guide.
- The native path gives the model the complete tool list and skill index.
- CLIProxyAPI marks the system prompt and the latest cacheable message. The user message holds the roster, emoji, time, and request data.

- Wrangler compiles QuickJS to a `.wasm` file. `scripts/build-output.ts` copies it into the Build Output artifact and stops
  when it is missing.
- With `toolApi: { url, token }`, the run calls the bot Worker's tool API itself. The runtime holds the run token and never
  the signing key. A read can retry once with the same `callId` after a network error or a 5xx response if time remains.
  The runtime records a write before it sends the request. If it loses the reply, it reports an unconfirmed change.
  A restart uses the saved result and does not repeat the write.
- The last model round offers no tools.

## Model fallback

The Worker has a Workers AI binding (`AI`). It is the only fallback for the private model route. It does not replace the
Discord Gateway relay: if the relay is down, no message reaches the bot.

When the private route fails before any answer starts, the same request goes once to `MODEL_FALLBACK_ID` through the
`default` AI Gateway. Every fallback call sets `skipCache`, `collectLog: false` and one gateway attempt, so the gateway stores
no prompt or answer. The fallback starts only on a network error, no response headers in `MODEL_FALLBACK_TIMEOUT_MS`, or
HTTP 408, 429 or 5xx. **It never starts after a caller abort, after the run deadline, or for 4xx errors, and a response that
has started is never replaced**, so a tool request is not made twice. No prompt, answer or provider text is stored or logged.

- A run that names a different model can retry on the default route. A run with `privateModelOnly: true` uses only the requested model on the private route.
- The fallback model is not Sonnet. It always reasons at the `low` level, so answers can be shorter or less careful.
- A private route that sends headers and then stalls is not replaced. The Pi stream limit ends it.
- To roll back, set `MODEL_FALLBACK_ID` to an empty string and redeploy. `ready()` returns `fallbackModel` and throws when
  the settings are not valid, so check it after a deploy.

## Bot run usage

The agent requests streamed usage on each text round. A caller can request final usage with `reportUsage: true`.
Pi adds provider counts from the completed model turns. A round with no usage adds zero tokens. The run also
returns the model rounds, accepted bot tool calls, elapsed time, and outcome. A skill read counts as a bot tool call.
Tool and skill searches run inside code mode. They do not use the bot tool limit. The default limits are 40 rounds and two minutes, with no default tool-call limit.

## Build and deploy

`npm run build --workspace @tiger/agent` makes the Cloudflare Build Output artifact in
`apps/agent/.cloudflare/output/v0/`. Alchemy uploads its JavaScript and QuickJS Wasm as prebuilt modules.
The production job checks private Pi RPC before it starts either bot deployment pass.

The CI adoption check deploys a separate Worker, writes one test record in each
SQLite namespace, and takes over the Worker with Alchemy. It checks both namespace IDs, both records, and private RPC.

Before Alchemy starts, the deploy waits up to ten minutes for pending, running, and
completing tasks and for queued and placed submissions in both SQLite namespaces.
If the wait expires, retry the deploy after this work finishes.
Callers stay available for normal code releases. A new run can start after the last check.

For a SQLite schema change in local Pi code, increase `schemaRevision` in
`scripts/agent-build-id.ts`. Pi Durable and Agents version changes update the schema
ID automatically. For a changed, missing, or unreadable schema ID, pause new Pi runs at their callers and set
the GitHub repository variable `TIGER_TEAM_PI_SCHEMA_REF` to the exact release commit.
Keep callers paused until private RPC accepts the release. Clear the variable after
the deploy. Class or migration changes also change the schema ID. This release path
requires the existing class mapping and SQLite namespaces. Use a separate migration
procedure for a change that modifies them.

### Roll back

Use Alchemy beta.88 and a known-good Pi release whose storage schema is compatible with the deployed namespaces. Check the exact dependency pins in the release manifest and lockfile.
The current pair (`@earendil-works/pi-durable` `1.11.0` and `agents` `0.38.1`) changes `PI_SCHEMA_ID` and requires the schema release procedure.
Keep the Worker name, VPC service, class names, and SQLite bindings. Keep the current Alchemy release scripts and
the release ID in the RPC readiness response. Apply the same schema check when you redeploy.
Pi 1.10 runs tool calls at a newer version, so rolling back to Pi 1.9 while a Pi 1.10 tool call is active leaves that
call blocked. Drain active runs first, or roll forward instead.
Agents 0.35 and 0.36 add `attempts` and `held_since` to `cf_agents_jobs`. Agents 0.34 and earlier cannot use that schema.
Cloudflare rollback can refuse a version from before the first change to Durable Object exports.
Restore the working source with the same class declarations in that case. Keep the shared state store on version 9.

## Connector

The host service configuration owns `tiger-team-pi-connector.service` and `cloudflared`. The unit runs `cf tunnels run` with the
saved Cloudflare login. Keep that login valid for restarts. The connector is a single host dependency. Check its systemd state
and `http://127.0.0.1:20241/ready`, and never inspect its process environment. To stop the connection, disable and stop only
that unit and keep its host configuration consistent. **Do not delete the Pi Durable Object namespace as a rollback: that
deletes sessions.**
