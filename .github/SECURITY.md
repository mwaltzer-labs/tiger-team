# Tiger Team security

## Reporting a vulnerability

Report security vulnerabilities through GitHub Private Vulnerability Reporting on this repository (open the **Security** tab, select **Advisories**, and click **Report a vulnerability**). Do not open a public GitHub issue, discussion, or pull request for a security bug. Include clear reproduction steps, the affected component, and the impact, using synthetic data rather than member records or credentials.

Tiger Team maintainers own the Discord bot, agent, and deployment configuration. Treat member data, message content, model inputs and outputs, authentication data, and service bindings as private. Keep them out of external telemetry. The owner permits cleaned descriptions from the dedicated addon bug channel in Sentry. The bot removes mentions, links, email addresses, and long IDs. Members can still include personal details in prose. Treat reports as untrusted evidence. Use separate Sentry projects for the two Workers. Test with synthetic data before rollout.

## Discord cards and reports

Tiger Team maintainers own the report viewer and Discord controls.
For structured replies the private Opus run receives the question and a
channel-safe draft. It gets no tools. Keep the draft if the run fails or
changes the set of source links. For auction and raid reports,
build rows only from validated results of the six read tools for that request.
Label model-written tables as chat summaries. Accept only bounded cells,
labels and layouts. A custom table cannot set a tool source or supply controls.
Treat public pages as data. Keep links in the answer and out of the image. Store the report with the existing answer. Check the
signed page control, channel and bot reply before opening private Discord pages.
The web viewer requires a current guild session and the original requester.
Check active membership again for Warcraft Logs. Do not cache report responses.
Send only escaped report HTML to Browser Run. Disable scripts and outside
resources. Attach a PNG to the same reply or send the text card alone.
Revert the report routes and delivery code to roll back. No migration is needed.

## Profession reports

Tiger Team maintainers own access to named profession plan gaps.
The bot signs the channel and direct message status in `agent-request.ts`.
Any current guild member (including social members) can run `guild_professions`
in a direct message or in a guild channel. The report query checks active
membership and refuses non-members and departed members.

Delivery follows the audience rule. In a direct message, a members-only channel,
or an officers-only channel, the bot replies in place. In a public channel, the
bot sends the member-private reply to the requester by direct message and leaves
a short note in the channel without names. If direct messages are closed, the
bot leaves a short note in the channel without names. Officer-private replies
never go to a channel wider than officers-only. The Discord slash command sends
an ephemeral summary without names.

Run `agent-tools-api.test.ts` and `agent-request.test.ts` before release. Keep
the active-membership and audience delivery checks during a rollback. If a check
is unavailable, disable the named report until access is verified.

## Officer roster assistant

Tiger Team maintainers own the Events roster editor and its bot route.
Send the selected raid, eligible characters, unsaved seats, recent chat
and the names of absent or withdrawn players only to the private model
service. Keep absence reasons and date ranges out of the request. Give the assistant no tools. Check the
officer role and roster revision before and after each request. Reject the
whole change if any seat is invalid. Only the officer can save a proposal.
Discord confirmation applies the roster. If the assistant fails, keep the
manual editor available.

## Guild character uploads

Tiger Team maintainers own the addon and installer checks. Treat account
characters outside Tiger Team as private. The addon checks a complete guild
roster. The installer checks the saved character and realm before it sends
talents, worn gear or shared craft data. It checks the save again before each request.
A member update key alone cannot establish character membership in the game.
Only confirmed guild characters can send craft withdrawals.

Check a mixed account, an old save and a departure during a retry before
release. Use synthetic names. A player must update both programs for full
protection. A rollback must keep the upload filter or disable these uploads.
Raid records still include raid participants. The change does not delete
existing records.

## Quartermaster member feeds

Tiger Team maintainers own the feed routes and the D1 records.
Check the update key after a private read and after reading a member command.
Keep personal duties, attendance and incident data in private, no-store replies.
Use only unique, confirmed guild characters for shared lockouts and bank stock.
A member can withdraw their own lockouts even after a scan expires. Remove the
member's feed settings during departure cleanup.

Only a current officer uploader can stamp bench minutes or read rotation counts.
Check access again after the request body. Test departures, duplicate names,
command retries and held raids with synthetic records in the addon feeds plan.
Verify live uploader delivery separately.

Before you restore Worker `841fe71f`, stop bench writes and let active requests
finish. Keep migration 204. Run [the rollback script](../scripts/rollback-live-bench.sql)
in the guild D1 database. It archives the full spans that end after minute 120.
It removes marks that start at or after minute 120 and limits the other marks
to minute 120. The old Worker can give credit for later minutes.
Check that `SELECT COUNT(*) FROM raid_bench_marks WHERE to_minute > 120`
returns zero. If a step fails, keep writes stopped and repeat the script.
Restore the old Worker only after the check passes. Then resume writes.

## Raid records and guild roster scans

Tiger Team maintainers own the officer upload and the bot's attendance tools.
Treat uploaded levels as observations. Only a complete, accepted officer scan
can supply them. Show scan levels to officers only in the officers channel or a direct message.
Do not use levels to change a character, a rank or attendance.
Keep individual attendance lookups within the existing raid lead and GM access
rules. Use synthetic records to test access, substitutions and incomplete scans.
If a lookup gives incorrect results, disable the lookup and keep the source
records for review. Check live delivery and channel access separately after release.

The bot can set a member’s server nickname to the confirmed full name of
their active main. Keep the member ID and character ID linked. Skip ambiguous
matches. Never use chat text or a model response as evidence for this update.
Test with a fake Discord service. Check permissions and role order separately
in the target server. To stop automatic updates, revert the nickname sync
change. Review earlier updates before restoring any nicknames.

## Quartermaster error reports

The addon, companion programs and Worker use fixed diagnostic fields. The saved
file and uploaded data are untrusted. Only known labels, addon file locations,
bounded counts and game state belong in reports. Never include raw errors,
chat, character names, local paths, device identifiers or command arguments.
Respect the saved opt-out. Use synthetic reports for checks. The maintainer
must check the stack format in the game before relying on it for a repair.
If detailed intake fails, keep the three-field report format available.
An automated issue triage investigation requires a reproducible failure before any change.

Quartermaster QA stays local by default. Only an explicit shared run can add bounded integer counters to a new report. The replay tool accepts one event and sends only a fixed test name to Lua. Keep all fixtures synthetic.

## Raid reviews and member goals

Tiger Team maintainers own the review tools and the goal notes. A member saves,
reads and drops only their own goals, and only after they say yes. The values
come from the guild's Warcraft Logs report, never from chat text. The note goes
to the member by direct message. The history cleanup removes the goals of a
member who left and closed goals older than 180 days. Members turn the notes off
with `set_my_settings`. Guide and game table data are public and hold no member
data. To stop the notes, remove the `goal checks` maintenance entry. Keep the
tables for a later release. Check delivery with a synthetic report before release.

## Dependency policy

Keep every dependency on the newest release that is at least three days old.
Apply security fixes immediately without waiting three days.
Use exact version pins in package manifests, lockfiles, `flake.lock`, and workflow files.
Never auto-merge dependency pull requests because a merge to `main` deploys production.

CI checks both lockfiles against `.github/reviewed-install-scripts.txt` and runs `npm audit signatures` on the root package tree and `tools/coherence` with `--omit=optional`.
`npm audit signatures` verifies registry signatures and published npm provenance attestations.
Before merge, a maintainer must review each new package, each new install script, and any package without provenance that changes owner or repository.
Do not grant `CLOUDFLARE_API_TOKEN` to Dependabot.
Follow [docs/dependency-update.md](../docs/dependency-update.md) for Dependabot setup, update procedures, and package constraints.

## Quartermaster development hooks

`tools/coherence` uses its own lockfile and installs with `npm ci --prefix tools/coherence --omit=optional --ignore-scripts --no-audit --no-fund`.
This command skips package scripts and excludes optional packages that lack registry attestations.
Coherence uses the root TypeScript installation for schema checks, and CI must fail if the compiler cannot check the schema.

Before you update `@posthog/coherence`, review `dist/lifecycle/antigravity.js` because it is outside the public exports.
Test delivery of pending advice from the Antigravity working directory.
Run hooks only in a trusted checkout.
Keep telemetry and update checks off, keep generated `.coherence` records out of commits, and send no hook input to external services.
To remove Coherence, revert the project hooks, checks, and `tools/coherence` together while keeping the addon tests and diagnostics round trip.

## Worker monitoring and agent dependencies

Keep `@sentry/cloudflare` bundler plugins and the Sentry CLI out of Worker runtime code.
Use `npm ci` for installs.
To stop Sentry reporting, remove the Worker DSN bindings and redeploy.
To remove the SDK, revert the Worker integration, manifests, and lockfile together, then rebuild.

An update to `@earendil-works/pi-durable` or `agents` changes `PI_SCHEMA_ID`.
Follow the schema release and rollback procedure in [apps/agent/README.md](../apps/agent/README.md).
Do not pass `tracing` to `PiHarness` unless model inputs and tool payloads are excluded from external telemetry.

## Lifecycle model checker

The npm name `tla` was donated.
Versions `1.x` and `3.x` from 2019 are unrelated code.
Pin only `0.0.x` releases from `aidenybai/tla-ts`.

`tla` ships a compiled runtime file whose npm attestation is its provenance record.
Run `tla` only in CI and trusted checkouts, keep proof mode off, and keep it out of Worker code.
To remove `tla`, delete the lifecycle models and verify family, then revert the root manifest and lockfile changes.

## Roster cards

Tiger Team validates data with `effect/Schema`, and the `tiger-schema/no-zod` lint rule blocks new `zod` imports.
`packages/ui/src/card-schema.ts` validates card props locally with `effect/Schema` and rejects expression objects.

The officer can see reply text while the private model runs.
The server checks access before the stream and again before it sends final seats or a card.
An access change cannot retract text already seen.
The client clears private data on access loss.
The stream carries no tool calls.
A swap preview requires an explicit choice to apply.
Saving and confirming a roster remain separate actions.

## Officer roster reports

Tiger Team maintainers own the Discord proposal and calendar receipt paths. Readiness and sync buttons use signed references to the proposal and check current officer access. The replies are private. A calendar cache tag is a client report. It never authorizes a roster change. Store only the proposal, member and first receipt time. Never infer attendance, file installation or in-game moves from the receipt. To roll back, restore the previous Worker and leave migration 159 in place.

The private model can order up to six report sections. It selects players, groups and metrics. The bot fills those values from the selected roster. Notes, options and checklist text are model advice. The model cannot supply controls. In Discord, Ask checks live officer access before and after the request and discards an answer if its proposal changed. It has no tools and cannot save or post a roster.

## Discord chat cards

Tiger Team maintainers own the answer renderer. The bot accepts only the components in the Discord catalog. It creates the controls and limits mentions. All card content, including details, must suit the original channel. A private response changes who sees the interaction, not who can request the details. The bot reads details by the original reply and channel. Checklist selections stay in the reader’s private Discord response.

Migration 160 stores the validated card with the request for retries. The bot keeps the readable answer for follow-up questions. If the answer checks change the text, the bot discards the card. To roll back, restore the previous Worker and leave the nullable column in place.

## Private model services

Tiger Team maintainers own the private tunnel, Claude proxy and Workers AI relay.
Use a dedicated VM. Local processes can send model requests without a client key.
Do not share the model ports through a web proxy or a public tunnel.
The two private VPC services must target separate loopback ports.
Keep Claude sign-in data in the proxy service account. Give the relay access only to
the default AI Gateway. Keep tunnel and gateway credentials separate.

Before routing member data, use synthetic requests to check each model, the gateway
log settings, the streaming response and the direct Pi fallback during an outage.
Check the active service IDs after deployment. To roll back, restore the old Pi
tunnel target and remove the relay service ID from the bot deployment.
See the [private relay setup](../tools/tiger-models/README.md).
