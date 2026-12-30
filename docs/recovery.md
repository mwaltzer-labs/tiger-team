# Recovery and release safety

Verify the backups before recovery. Get the owner's approval before you
restore data or remove resource protection.

Keep runtime, guild operations, data, and deployment controls on Cloudflare.
CI and the production deploy run on GitHub-hosted `ubuntu-24.04`, except the uploader
macOS tests, which run on the hosted macOS runner. The Discord mention relay on
the dedicated relay VM is the one remaining boundary exception; keep it
isolated from unrelated automation hosts.

The relay runs from `<relay-data-dir>/relay-source/current` on the
relay VM. The deploy job does not publish it. From the deployed main commit with
dependencies installed, run `sh apps/relay/stage.sh <new-directory>`.
The script prepares the files and checks the imports without starting the relay.
Copy the directory to the VM under `relay-source/releases`. Preserve the relative
link for `@tiger/core`. Switch the `current` link only after the checks below.
The path unit restarts the relay.

The service is `tiger-team-mention-relay.service` on the relay host. The path
unit is `tiger-team-mention-relay-restart.path`. Before rollout,
check the live restart service and save the previous release artifact outside
`relay-source/releases`. The host configuration removes all release directories
except the target of `current` after a restart. To roll back, copy the saved
artifact into a new release directory, then switch `current` to that directory.
Check service health and a read-only hook check after either operation. Keep the
spool state in `StateDirectory=tiger-team-mention-relay`; do not delete or replay
it by hand.

## Roll back a deploy

Open a pull request that reverts the bad commit. Merge it after review. The
push to `main` runs the required checks for the revert and can reuse verified
pull request results. The deployment starts after `check` passes. Do not start a
deploy by hand: no workflow does that, and the tip of `main` must pass CI first.
If the bad commit changed stored data, read the sections below first.

## When to stop a release

Stop on any of these conditions:

- A D1 replace or delete action, including delete-first replacement.
- A changed production resource name, DO namespace ID, class, or storage type.
- A Workflow replacement or physical name change.
- A missing, changed, or removed applied SQL migration.
- Unknown shared state version, missing key recovery, or a bootstrap prompt.
- A change to stored data that requires a restore procedure that has not been tested.
- No approved path to run the previous application through the new provider.
- An attempt to split the first DO protocol conversion across Worker versions.

## Legendary Quartermaster

Before migration 162, check for active assignments and raid snapshots with
assignments. A raid that was not cancelled blocks the change while it collects
uploads or until six hours after its end. If the check fails, stop the release.
Resolve active assignments with the existing officer tools and let the raids
settle. Keep all historical rows and snapshots.

After migration 162, the assignment table is read-only. A Worker rollback
cannot restore assignment writes. Use a Worker that can read both historical
snapshots and Legendary chains. Keep the chain inactive until officers verify
the current season's opening Prized Main Spec order, the published version, the notice and member messages,
and the linked officer addon versions. Record all four
[game checks](legendary-chains-design.md#1-goal) before activation.
Migration success alone does not activate a chain.

If Discord refuses a member message, ask the member to allow direct messages
from the server. Run `/officer loot legendary` with `check` again. This retries
refused messages and skips messages that Discord delivered. Activation needs
a Discord message ID for the channel notice and each required direct message.

If publication stops after the version is saved, retry the original request
with the same request ID and tool call ID. The bot uses the saved announcement
and the same job ID. Check the channel before the first eligible raid.

## Remove production deletion protection during recovery

Alchemy refuses to plan replacement or deletion of the production D1 database,
R2 bucket, bot Worker, and Pi Worker. It checks both the declaration and the
saved state. Removing the declaration or running `alchemy destroy` does not
clear the saved protection. The protection of the bot Worker also covers the
Workflows that it hosts. `RaidReviewWorkflow` has no work since December 2026.
Its empty class and binding stay because their removal needs this procedure.

1. Get approval for the exact resource and destructive action. Verify the
   backup and restore procedure for that resource.
2. Remove `.pipe(protectProduction)` from the target resource only. For Pi,
   remove only `protectProduction` from the existing pipe. Keep the resource
   declaration, name, and properties. Verify that the production plan has no
   replacement or deletion. Deploy this change first to clear the saved
   policy. Alchemy saves the policy even when the resource plan shows `noop`.
3. Review a new production plan for the approved recovery action before you
   apply it. When the resource is safe again, restore its protection in the
   declaration and deploy it.

For an in-place Worker update that removes a Durable Object class, the
provider checks the policy in the declaration during apply. Use the same
approval and backup steps before you remove protection. A plan can show an
update without detecting the class deletion. When the provider refuses the
class deletion, resources that come before the Worker, such as D1
migrations and queues, are already applied. Ship a class removal in a
release that has no D1 migration.

## Record evidence before a permitted remote test

Store only safe IDs, revisions, status, dates, and backup references in the
release record. Keep all payloads and keys in the approved secure backup
system. Never attach state exports, SQL data, object data, credentials, URLs
with OAuth codes, or Discord content to a PR, CI artifact, or tool report.

1. Record the application revision, both lock files, Nix pin,
   Worker version and deployment IDs, and the old application artifact.
2. Record D1 ID, production backend, recovery bookmark, entitlement, and the
   accessible recovery range. Record applied migration filenames and hashes
   through a separately approved bookkeeping-only read.
3. Record R2 bucket identity and the secure copy's date, completeness status,
   and restore-test reference. Include object metadata needed for restoration.
4. Record both DO namespace IDs, Worker/class map, storage backend, and the
   supported recovery method for each. Include alarm and external-effect risks.
5. Record both Workflow IDs, logical IDs, class names, physical names, and
   instance status counts. Do not read instance payloads for this record.
6. Record shared state contract version and health from an approved metadata
   check. The review's unauthenticated `/version` request returned 403. That
   result is not a version check and must not be treated as readiness.
7. Confirm secure recovery access for state, authentication, and encryption
   keys. Confirm the old Discord client-secret exposure was resolved without
   retrieving or printing the credential.
8. Review a redacted resource-action plan. Do not dump a secret-bearing plan.
   Verify production names, D1 preservation, DO map, and Workflow preservation.

## Isolated test stage

Non-production stages use local Alchemy state in `apps/bot/.alchemy/state`.
They do not use or upgrade the shared account state service. Keep this state
until remote cleanup is confirmed. Use the same checkout, state directory,
account, and exact stage for deploy and destroy. Never upload this directory
as a CI artifact. Local state can contain resource properties.

Use a separately approved test account/profile if possible. Prove credential
scope by safe readiness checks, not by printing values. A test stage name is
not an account-level permission boundary. Use a new canonical `e2e-<id>` name
for each drill. Do not select an old shared-state stage.

The old CI leftover cleanup cannot recover a stage whose state was lost or
whose state belongs to the former shared backend. Do not use adoption or
account-wide deletion to work around this. Recover the exact saved state with
separate approval. A cancelled runner can leave resources behind; do not erase
its state directory until the owner confirms cleanup.

All scenario AI of a test stage is fake. The stage uses no real model and needs no test AI gateway.

With explicit approval, test with synthetic data only:

- Deploy the new provider twice on the same isolated state. Keep the D1 ID, all migration hashes, both Durable Object
  namespace IDs, classes, storage types and alarms, and both Workflow names and IDs.
  Keep both distinct `034` migration files.
- Exercise queue retries, suffixed DLQ routing, ledger failures, attempt fencing, terminal failure and duplicate-post
  recovery with fake Discord.
- Check protected hooks, private R2, test and production AI separation, Issues enabled, and query-string redaction.
- Rebuild the prior application source through the current provider and test that recovery path. Clean up the exact test
  stage and confirm the test resources are gone. Keep the local state until that check succeeds.

Do not run `ship` for this drill: it includes production deployment.

## D1 recovery and schema-compatible application recovery

Before a bot rollback, check that the recovery build accepts
[manual trade notes](../addon/SYNC.md#record-a-trade-of-an-unclaimed-item)
(`given` events with `how = "manual_unclaimed"`) and reads stored notes without
booking a delivery. Older builds can mark these events invalid. If the recovery
build fails this check, keep the compatible reader and revert only the affected
change.

D1 Time Travel is an in-place destructive restore. It cancels in-flight queries
and overwrites data. Official retention is 30 days on Workers Paid and 7 days
on Free. Confirm entitlement and recovery range; do not infer it from a billing
claim or from one bookmark. A bookmark is not a complete disaster-recovery test.

Before an approved restore:

1. Stop new writes through an approved maintenance plan, including cron, queue,
   Workflow, and DO paths. A frontend-only stop is not sufficient.
2. Capture a current recovery bookmark and a secure export if the approved
   procedure requires it. Record the exact target and expected data loss.
3. Select the last compatible recovery point. Verify that the application
   artifact and migration bookkeeping agree with that schema.
4. Restore through the supported D1 interface with separate approval. Retain
   the pre-restore bookmark so that the restore itself can be reversed.
5. Check schema and migration hashes without applicant rows. Then use a
   separately approved synthetic flow to check functionality.
6. Reconcile effects already sent to Discord. Restoring D1 can restore an old
   unsent ledger state even when a message was delivered. Do not replay blindly.
   Preserve message-marker discovery and post-once recovery.
7. Resume writers only after the owner accepts the recovery result.

Alchemy owns D1 migrations. Keep `__alchemy_migrations`; foreign-table adoption
is one-way and leaves the old table frozen. Do not apply D1 migrations outside
Alchemy. Do not rename SQL files, edit applied SQL, remove history, or change
the bookkeeping table. A package revert does not reverse a database migration. Use expand/contract
schema changes with a documented old/new application compatibility window.

### Unused bot tables

[Migration 197](../packages/core/migrations/197_drop_unused_tables.sql)
permanently drops the retired bot tables and their rows. Keep migration 197 in
place when you roll back to a compatible Worker build (such as `ace7a7ae`) that
runs without those tables. A Worker rollback cannot restore the dropped tables
or their rows.

### Member attendance index

Migration 176 adds an index on member and status. Both the previous and
current Workers can read and write attendance with or without this index.
Keep it during a Worker rollback. The rollout requirements for migration
175 still apply.

### Away notice logs

Apply D1 migration 175 through Alchemy before you upload the new Worker.
Migration 175 adds the `away_log_intents` table, its index and the
`away_log_intent_clear` trigger on `bot_log_events`. It adds no trigger on
`absences`, so the previous Worker keeps confirming new away notices during
rollout and rollback. While the previous Worker runs, it writes
`bot_log_events` directly and does not add new `away_log_intents` rows. It
also does not have the repeated-tick guard that leaves new `bot_log_events`
lines unassigned when the current five-minute batch already has entries.

Keep the table, trigger and pending entries during rollback. After you restore
the new Worker, check that the scheduler processes the backlog.

If a saved notice has no log entry, check `away_log_intents` and
`bot_log_events` for its action ID. Scheduled log recovery uses the same
`away:` key as the original request. Keep pending entries even if the
member removes the notice. Recovery records the original action without
filing the notice again. It does not copy notices from before the migration.
For an installer retry, keep the original command ID and receipt.

### Post-once columns (migrations 188 to 193)

Migration 188 drops `head_before_post`, `scan_after` and `scan_match_id`
from `channel_posts`.
Migration 192 drops `create_started` from `survey_forum_pages` and
`profession_forum_pages`. Migration 193 refuses the retired Builder duty on
`members` and `applications`.

The previous Worker reads the dropped columns, so a rollback to it fails after
188 or 192. Roll back only to a Worker that includes these migrations. To run an
older Worker, first apply a new forward migration that adds the dropped columns
back with their old defaults. Check the `post_once_attempts` rows by hand
before the old Worker runs, because it ignores them and can post a page twice.

### Roster proposal cards

Apply D1 migration 174 through Alchemy before the Worker update. Keep the
columns and index during rollback. An older Worker cannot recover a saved
proposal that has no card job. It can also send a card for an obsolete draft.

For a missing card, check `card_intent_state` on the proposal. For a pending
card, check that scheduled raid maintenance runs and has the signing key.
Maintenance can create the job without the original request. A queued state
means a job exists. Check its delivery record before you retry. A skipped
card can belong to a draft that changed, expired or closed. For a failed
card, check the current draft, the job and the Discord delivery record
before an officer requests another card. Do not reset the job or send a
saved message by hand.

If a draft closes after a send attempt, let the Worker check Discord
history for the receipt. It can record the message ID without sending
another card. Keep the `post_once_attempts` row until recovery finishes.
A closed draft does not prove that Discord rejected the message.

### Weekly raid cancellation

Apply D1 migrations 172 and 173 before the Worker update. Keep both columns
during rollback. A stopped series with a non-null `cancel_due_at` still needs work.
Keep its `updated_at` value. It records when the officer stopped the series.
Keep `cancel_progress` with the due time. It records the next week to check
and the weeks that need a retry. A null value starts at the newest week.
Scheduled maintenance resumes the check. If retries fail,
check the event owner and D1 writes before you restore maintenance.
An older Worker cannot finish this work.

### Event signup recovery

Apply D1 migrations 170 and 171 through Alchemy before the Worker uses the
new columns. Keep both migrations during a Worker rollback. A null sequence
is valid for an older signup. Do not replace it with a timestamp.

The event object saves the decision and any pending withdrawal or character
change together. The alarm or scheduled maintenance can
finish pending work. Maintenance uses the event index to find it.
Keep the existing event namespace, receipts, sequence
tables and pending work. Do not clear `work_due_at` or send a new command
to repair a lost reply. A new command can reverse a later member choice.

Do not deploy `fc03a248` as a rollback target. It can read signup receipts,
but it ignores read-only requests, selected characters and website retry keys.
It can also clear the due time before it finishes pending work. Keep compatible
callers, the event owner and scheduled maintenance together. An older Worker
leaves no receipt for a change without a key. The current owner cannot use
receipts to recover the order of those changes.

An older Worker can remove the
index entry and alarm for a deleted event. Maintenance cannot find it.
Use the event ID from the approved recovery record to call
`EVENT_OBJECT.getByName(id).read()` on the current Worker. Opening the
object clears retained signup data after a completed removal. A missing
snapshot alone does not prove removal. If the ID is unknown, keep the
cleanup open until the operator can identify the object.

Before a rollback, check that the recovery build can read the saved receipts,
keep decision order and finish pending work. An older build can read a receipt
and still miss a pending character change. If the build cannot finish that
work, keep the current event owner and revert only the affected caller.
Use synthetic events to check a lost reply, a later withdrawal and a restart
with the [signup recovery tests](../apps/bot/test/events-signup-character.test.ts).

## R2 recovery

No independent R2 backup or restore drill is established by this change.
A private bucket, a retention rule, or a lifecycle rule is not a backup.
Before a change that can overwrite or remove R2 data, confirm a secure
independent copy, its retention, object
metadata, integrity checks, recovery permissions, and a synthetic restore drill.
Do not grant public access to enable recovery. Restore to a disposable private
bucket first; compare synthetic object content and metadata. Production object
restore requires an exact overwrite scope and separate approval. Keep D1 file
references consistent with the selected R2 recovery point.

## Durable Objects and Workflows

The beta.82+ provider uses declarative DO `exports` instead of `migrations`.
Cloudflare does not permit reversal to the old protocol. Beta.81 cannot redeploy
a converted Worker. Preserve `ProposalExecution` and `Clarification`, their
logical IDs, namespace IDs, class names, storage backends, and Worker name.
Do not rename, transfer, delete, or change storage in this update.

SQLite-backed DOs have supported per-object PITR APIs for the previous 30 days.
Confirm the actual backend and a secure object-ID inventory. PITR is not
available in local development and is not a namespace-wide backup. The current
project has no general production restore endpoint. Do not enable E2E hooks
in production as a recovery shortcut. If supported recovery access is missing,
stop changes that require it. Design a separately reviewed, authenticated recovery method.
Do not assume SQLite PITR for a legacy-KV object. Do not delete a namespace:
namespace deletion permanently deletes its data.

An object restore can repeat alarms and effects. Fence writers, select compatible
application code, record the pre-restore bookmark, restore through an approved
method, and check duplicate-effect protection before restarting. Busy objects
can run older code during a rollout; preserve compatible RPC methods.

Keep Workflow identities and public bindings unchanged. Termination, deletion,
and replay are effects that need approval. A code release cannot undo an
external message or automatically reconstruct Workflow history. Use the D1
ledger and idempotency strategy for a controlled retry after an approved review.

## Shared Alchemy state and key recovery

The production plan and release require Cloudflare State Store version 9
with Alchemy beta.88. The release stops before Alchemy starts if the shared
store serves a different version. The production state layer disables automatic upgrades.

### Export the shared store

Before a change to the store, stop all deployments that can write to it, including `tiger-team` and any sibling stacks sharing the state store.
Record the active Worker version ID, the `Store` DO namespace ID and its storage backend.

Send only `GET` requests to the `/state/stacks` routes of the store, with the cached profile URL and bearer token.
Do not use the CLI `state` commands for this: they can deploy.

Export every stage and resource, with the stage outputs. Record each resource path, file SHA-256, and resource count per stage in an index.
Keep the export outside the repository. Check the files and hashes against the index before approval. If the export is incomplete, stop.

### Re-adopt resources from the export

1. Keep all state writers stopped. Verify the export against the index. Use
   the saved resource paths and IDs to match each resource to its declaration
   and to the live Cloudflare resource. Use the original account, stage, and
   configuration for each stack. Stop if an ID differs or a match is missing.
2. For `CloudflareStateStore`, use the export to identify the existing Worker,
   DO namespace, and secret bindings. With approval, run
   `node node_modules/alchemy/bin/cli.js state bootstrap --backend cloudflare --name alchemy-state-store --profile <profile>`
   without `--force` to recover the state service. Check that the namespace and
   secret binding IDs match. The protocol 9 store does not need the legacy
   bootstrap records.
3. For `tiger-team` and every other stack sharing the state store, review
   each stack with `alchemy plan --adopt` using the exact stage, config, and
   profile. Review the provider's adoption behavior for each missing record.
   An empty state can show a create even when the provider can adopt the
   resource. Require a verified resource ID match and a tested adoption path
   before an approved `alchemy deploy --adopt`. Stop for any resource that
   requires a replace or delete, or that has no verified adoption path.
4. After a recovery, check that `/version` reports 9. Compare
   the resource paths and counts from `state list --recursive` with the index.
   The legacy `CloudflareStateStore` stack is the expected exception.
   Run `alchemy plan` for each application stack on the original
   stages. Require zero replace and delete actions before you resume writers.

### Recover a Pi release

Before Alchemy starts, the Pi release waits up to ten minutes for pending,
running, and completing tasks and for queued and placed submissions in
both namespaces. If the drain times out, wait for this work to finish and
retry the deploy. A normal code release leaves callers available. A schema
change needs the commit confirmation and caller pause in the Pi release
instructions. Private RPC must pass before the bot deployment starts. If this check fails
after the upload, the new Pi version stays active. Record the active and
previous version IDs. Check the storage schema and namespace IDs before you
select a recovery version. A Worker version rollback does not reverse
changes to stored data.
[Pi release instructions](../apps/agent/README.md#build-and-deploy)

## Application recovery after the provider conversion

Before remote change, the old source and lock files remain a valid local revert.
After conversion, use the provider version that matches the shared store with
the prior application source and unchanged class map. Keep the required explicit
Issues setting. Validate schema compatibility before a forward redeploy.

Cloudflare Worker rollback cannot cross a DO lifecycle change. Do not claim
that a stored old Worker version is always a usable rollback target. Prove the
supported path in the isolated drill first. If D1, R2, DO, Workflow, or shared
state data changed, application code recovery alone is insufficient. Do not
call this update reversible or rollback-safe until the owner has that proof.

## Zone WAF rule for scanner probes

The tigerteam.gg zone has a custom WAF rule in the
`http_request_firewall_custom` phase (ruleset `<waf-ruleset-id>`,
rule `<waf-rule-id>`). It blocks scanner probe paths before
the Worker runs, so these requests do not open Workers Issues. Alchemy does not
own this rule; it is managed externally through Cloudflare. The expression is:

```
(ends_with(lower(http.request.uri.path), ".env") or ends_with(lower(http.request.uri.path), ".php") or ends_with(lower(http.request.uri.path), ".log") or starts_with(lower(http.request.uri.path), "/.git") or starts_with(lower(http.request.uri.path), "/wp-") or lower(http.request.uri.path) contains "phpinfo" or starts_with(lower(http.request.uri.path), "/_profiler"))
```

Before you add a site route that matches this expression, change the rule
first. To remove the rule, delete it in the dashboard under Security, WAF,
Custom rules.

## Official references

- [Alchemy DO conversion](https://github.com/alchemy-run/alchemy/pull/2135)
- [Alchemy Issues semantics](https://github.com/alchemy-run/alchemy/pull/1992)
- [Alchemy D1 delete-first replacement](https://github.com/alchemy-run/alchemy/pull/1867)
- [Cloudflare DO class lifecycle](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/)
- [DO SQLite recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
- [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)
- [Cloudflare Worker rollback limits](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)

## Auction price storage

After you apply the migration that drops the D1 auction price tables, use only
Worker versions that read and write prices in R2. A Worker rollback cannot
restore the dropped tables.

To recover auction prices, stop the hourly auction writer and wait for the
active write to finish. Record the active R2 version and its row in
`ah_sync_state`. Copy the active version before you make a repair. The cleanup
job can remove inactive versions after 48 hours.

Before you resume the writer, check the current prices and all four history
windows against the selected R2 recovery point. Use the sync state for that
version to resume the writer.
