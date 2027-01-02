# Lifecycle TLA-ts models

Six bounded TLA-ts models check `packages/core/src/lifecycle/` directly with relative `.ts` imports. Worker runtime modules never import `tla` or this directory.

## Models and state-count floors

Each check runs `tla` 0.0.21 with `-noGenerateSpecTE`, stays below 100,000 distinct states, and finishes within 120 seconds. `job.tla.ts` and its `job-retryBound` mutation run alone, because they can reach the limit when another check shares the CPUs.

| Model | Rules | State floor |
| --- | --- | ---: |
| `post-once.tla.ts` | `noDoublePost`, `refMeansPosted`, `refusalLeavesNoAttempt` | 2600 |
| `job.tla.ts` | `oneLiveLease`, `staleWriteRefused`, `retryBound`, `endStateNeedsReopen`, `fenceMonotonic`, `terminalSettles` | 11000 |
| `work-order.tla.ts` | `oneCrafter`, `endStatesFinal`, `crafterMatchesState` | 20 |
| `event-delivery.tla.ts` | `noSecondCard`, `removedIsFinal`, `wakeNotLost`, `pendingWorkHasAlarm` | 1100 |
| `signup-obligation.tla.ts` | `dischargedOnce`, `outcomeStable` | 35 |
| `admin-operation.tla.ts` | `appliedIsFinal`, `oneSender`, `noSecondChange`, `cancelOrConfirm`, `settledStateStable`, `doneMeansLiveAfter` | 2900 |

## `post-once.tla.ts`

Bounds cover one job key, two runners, 0 to 2 marked messages, and two recovery pages (`PAGE_OFFSET`). One runner scanning an attempt at a time is a model bound, not a fact. The model does not cover attempts with the `legacy` origin.

| Action | Source symbols |
| --- | --- |
| `startRunner` | `packages/core/src/discord/post-once.ts` (`postOnce`, `recoverPostOnce`) |
| `resetRunner`, `crashRunner`, `stepRunner` | `packages/core/src/discord/post-once.ts` (`runPostOnceMachine`, `PostOnceLedger`) |
| `createMessage`, `verifyHistory` | `packages/core/src/discord/post-once.ts` (`DiscordMessageTransport.createMessage`, `DiscordMessageTransport.verifyHistoryReadable`) |
| `scanRecoveryPage` | `packages/core/src/discord/post-once.ts` (`scanPageMatches`) |

## `job.tla.ts`

Bounds cover one job key with one `discard` that deletes the row and makes a new row with a new ID, two consumers, `MAX_JOB_ATTEMPTS` (`6`), one `attempt_base` shift (`defer`, `reopen`, or `reopenDone`), and `REOPENED_ATTEMPT_CAP` (`2`) claims after a shift. Every lease guard compares `leaseFence(attempts, attemptBase)` (`attempt_base + attempts`). A consumer that deferred the job, or whose row was discarded, stays in the model as a superseded writer, so the model refuses its later writes. Every consumer write checks the row ID first. A consumer that released its own claim must still be able to fail the job on a terminal error (`terminalSettles`). The bound of `7` counts claims per cycle. A dead-letter `JobsStore.fail` with `countUnclaimedDelivery` can add one more, and the model does not cover it. It also leaves out `releaseDispatch`, `releaseRunning`, `renew` and `setPostingResult`.

| Action | Source symbols |
| --- | --- |
| `enqueue`, `recover` | `apps/bot/src/stores/jobs-store.ts` (`JobsStore.markEnqueued`, `JobsStore.markCreatedEnqueued`, `JobsStore.reserveDispatch`) |
| `deliver`, `failAtLimit`, `failOrRetry` | `apps/bot/src/index.ts` (`consumeJobs`), `apps/bot/src/stores/jobs-store.ts` (`JobsStore.retry`, `JobsStore.fail`) |
| `claim`, `leaseExpire` | `apps/bot/src/stores/jobs-store.ts` (`JobsStore.claim`, `CLAIMABLE_JOB_SQL`), `packages/core/src/lifecycle/job.ts` (`afterMissedClaim`) |
| `startPosting`, `complete`, `defer` | `apps/bot/src/stores/jobs-store.ts` (`JobsStore.startPosting`, `JobsStore.complete`, `JobsStore.deferRunningWithWakeAt`) |
| `discard` | `apps/bot/src/stores/jobs-store.ts` (`prepareClaimPreparationPostStatement`) |
| `reopen` | `apps/bot/src/stores/jobs-store.ts` (`JobsStore.reopen`, `JobsStore.resetDone`, `JobsStore.reopenDone`, `JobsStore.upsertRetryDirectMessage`) |

## `work-order.tla.ts`

Bounds cover one order at `WORK_ORDER_INITIAL_STATE` (`open`), one requester, two crafters, and one expiry flag.

| Action | Source symbols |
| --- | --- |
| `claim`, `ready`, `complete`, `cancel`, `release` | `apps/bot/src/stores/work-order-store.ts` (`actionSpec`, `WorkOrderStore`) |
| `markExpired`, `expireOrder` | `apps/bot/src/stores/work-order-store.ts` (`runExpireOrders`) |

## `event-delivery.tla.ts`

Bounds cover one event Durable Object, five card slots, `hasPostAttempt`, one delivery run, one alarm flag, pending signup work, and 0 to 2 Discord cards. `wakeNotLost` and `pendingWorkHasAlarm` check a copy of the alarm logic from `apps/bot/src/events-object.ts`, and `crash` clears `wakePending`. `officerRepostCard` and `officerConfirmCard` assume the officer is right, and `noSecondCard` depends on that assumption.

| Action | Source symbols |
| --- | --- |
| `publishEvent`, `cancelEvent`, `beginRemoval` | `apps/bot/src/events-object.ts` (`EventObject.transition`, `EventObject.remove`), `apps/bot/src/events-store.ts` (`EventStore.transition`, `EventStore.beginRemoval`) |
| `addSignupWork`, `wake`, `fireAlarm` | `apps/bot/src/events-object.ts` (`EventObject.signup`, `EventObject.hasPendingSignupWork`, `EventObject.joinDelivery`, `EventObject.wake`, `EventObject.alarm`) |
| `settleStale`, `flushRemoval` | `apps/bot/src/events-object.ts` (`EventObject.settleStaleAttempt`, `EventObject.flushRemoval`) |
| `startCardPost`, `finishCardPost` | `apps/bot/src/events-object.ts` (`EventObject.post`, `EventObject.postCard`, `EventObject.noteUnconfirmed`) |
| `flushNoPost`, `finishPass`, `failPass`, `crash` | `apps/bot/src/events-object.ts` (`EventObject.flush`, `EventObject.wakeWith`) |
| `officerConfirmCard`, `officerRepostCard`, `officerMoveCard` | `apps/bot/src/events-object.ts` (`EventObject.confirmCard`, `EventObject.repostCard`, `EventObject.moveCard`) |

## `signup-obligation.tla.ts`

Bounds cover one obligation row, boolean `hadPlace` and `keepOutcome` flags, and two concurrent drains.

| Action | Source symbols |
| --- | --- |
| `createObligation`, `readPending`, `discharge` | `apps/bot/src/events-signup-owner.ts` (`applySignupDecision`, `listPendingSignupObligations`, `dischargeSignupObligation`), `apps/bot/src/events-signup-projection.ts` (`drainPendingSignupObligations`) |

## `admin-operation.tla.ts`

Bounds cover one request, one step, one effect, `"fields"` and `"create"` snapshots, and two runners (`"r1"`, `"r2"`). `sendDiscord` does the lock check and the Discord change in one step. The model leaves out calls that apply at once (`insertApplying`, `append`), undo requests (`insertUndo`) and owner writes (`ownerPrepare`, `ownerCommit`).

| Action | Source symbols |
| --- | --- |
| `createPending`, `confirmRequest`, `expireRequest` | `apps/bot/src/stores/admin-store.ts` (`AdminStore.approvePlan`, `AdminStore.expirePendingRequests`) |
| `cancelRequest` | `packages/core/migrations/041_bot_request_cancel.sql` (`cancel_discord_admin_request`) |
| `acquireLock`, `expireLock` | `apps/bot/src/stores/admin-store.ts` (`AdminStore.acquireLock`, `AdminStore.renewOfficerLock`) |
| `prepareOrInspect`, `resolveProbed` | `apps/bot/src/discord-admin-snapshots.ts` (`recordedAdminDiscord`, `resolveOpen`), `apps/bot/src/stores/operation-journal-store.ts` (`OperationJournalStore.prepareEntry`, `OperationJournalStore.takeEntry`) |
| `beginSend`, `sendDiscord`, `finishAccepted`, `finishRefused` | `apps/bot/src/discord-admin-snapshots.ts` (`recordedAdminDiscord`), `apps/bot/src/stores/operation-journal-store.ts` (`OperationJournalStore.beginSending`, `OperationJournalStore.reopenEntry`, `OperationJournalStore.completeEntry`, `OperationJournalStore.closeEntry`) |
| `settleApplied`, `settleFailed`, `maintenanceFailApplying` | `apps/bot/src/discord-admin.ts` (`applyPlan`, `settleFailed`, `runDiscordAdminMaintenance`), `apps/bot/src/stores/admin-store.ts` (`AdminStore.settleApplied`, `AdminStore.settleFailed`), `apps/bot/src/stores/operation-journal-store.ts` (`prepareRequestFailureEffectStatements`) |
