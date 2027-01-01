import { SyntheticFault, TestDatabase, TestStoresLayer, expectD1Failure, measureEffect } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ApplicationStore } from "../../src/stores/application-store.ts";

const NOW = "2026-12-13T16:00:00.000Z";

const LATER = "2026-12-21T16:00:00.000Z";

const PURGE_AT = "2027-04-01T16:00:00.000Z";

const ACTOR = { member_id: "sys" } as const;

const REV = { member_id: "rev" } as const;

const SCORES = { role: 2, judgment: 2, reliability: 2, conduct: 2, fit: 2 } as const;

layer(TestStoresLayer, { buildPerTest: true })("ApplicationStore", suite => {
  suite.effect("reads own application status", () =>
    Effect.gen(function* () {
      const { database } = yield* TestDatabase;
      const store = yield* ApplicationStore;

      const empty = yield* store.getOwnApplicationStatus({ member_id: "u1" });
      assert.strictEqual(empty, null);

      database.prepare(`INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, thread_id)
        VALUES (1, 'u1', 'Applicant', '{}', 'Q?', 'fallback', 'v1', 'open', ?, 'thread-1')`).run(NOW);

      const status = yield* store.getOwnApplicationStatus({ member_id: "u1" });
      assert.deepStrictEqual(status, { id: 1, status: "open", created_at: NOW, decided_at: null, thread_id: "thread-1" });
    }));

  suite.effect("rolls back all 8 atomic batches on last-statement RAISE(ABORT) triggers and asserts batches: 1", () =>
    Effect.gen(function* () {
      const { database, d1 } = yield* TestDatabase;
      const store = yield* ApplicationStore;

      database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('rev', 'Rev', 'officer', '[\"recruitment\"]', ?)").run(NOW);

      const draft = yield* store.createDraft(ACTOR, { token: "t1", now: NOW, postingVersion: "2026-09-17" });

      yield* store.saveDraft(ACTOR, {
        draft: {
          ...draft,
          answers: { class: "warrior", role: "melee", character: "Alden Stone", source: "reddit" },
          followup: "What did you change?",
          followup_source: "fallback",
        },
        expectedRevision: 0,
        now: NOW,
      });

      database.exec("CREATE TRIGGER abort_oauth_insert BEFORE INSERT ON application_oauth_states BEGIN SELECT RAISE(ABORT, 'abort oauth'); END");

      const oauthAbort = yield* Effect.exit(store.beginOAuth(ACTOR, {
        stateHash: "sh1",
        token: "t1",
        revision: 1,
        now: NOW,
        consent: true,
        lootPolicyAgreement: true,
        lootPolicyVersion: "0.5",
        addonAgreement: true,
      }));

      expectD1Failure(oauthAbort, "application.beginOAuth");
      assert.strictEqual(database.prepare("SELECT consent_at FROM application_drafts WHERE token = 't1'").get()?.["consent_at"], null);
      database.exec("DROP TRIGGER abort_oauth_insert");

      const oauthOk = yield* store.beginOAuth(ACTOR, {
        stateHash: "sh1",
        token: "t1",
        revision: 1,
        now: NOW,
        consent: true,
        lootPolicyAgreement: true,
        lootPolicyVersion: "0.5",
        addonAgreement: true,
      });

      assert.strictEqual(oauthOk, true);

      database.exec("CREATE TRIGGER abort_receipt_insert BEFORE INSERT ON application_receipts BEGIN SELECT RAISE(ABORT, 'abort receipt'); END");

      const submitAbort = yield* Effect.exit(store.submitApplication(ACTOR, {
        token: "t1",
        revision: 1,
        discordUserId: "u1",
        discordUsername: "U1",
        receiptToken: "rc1",
        now: NOW,
      }));

      expectD1Failure(submitAbort, "application.submitApplication");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM applications").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM jobs").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM application_drafts WHERE token = 't1'").get()?.["n"], 1);
      database.exec("DROP TRIGGER abort_receipt_insert");

      const submitOk = yield* store.submitApplication(ACTOR, {
        token: "t1",
        revision: 1,
        discordUserId: "u1",
        discordUsername: "U1",
        receiptToken: "rc1",
        now: NOW,
      });

      assert.ok(submitOk !== null);

      const appId = submitOk.application.id;

      database.prepare("INSERT INTO application_questions (id, application_id, job_key, asked_by, question, asked_at) VALUES (1, ?, 'jk1', 'rev', 'Why?', ?)").run(appId, NOW);
      database.exec("CREATE TRIGGER abort_answer_job BEFORE INSERT ON jobs WHEN NEW.kind = 'application_answer_notify' BEGIN SELECT RAISE(ABORT, 'abort answer job'); END");

      const answerAbort = yield* Effect.exit(store.saveApplicantAnswer(ACTOR, { id: appId, questionIds: [1], answer: "Because", now: NOW }));
      expectD1Failure(answerAbort, "application.saveApplicantAnswer");
      assert.strictEqual(database.prepare("SELECT answered_at FROM application_questions WHERE id = 1").get()?.["answered_at"], null);
      database.exec("DROP TRIGGER abort_answer_job");

      const answerOk = yield* store.saveApplicantAnswer(ACTOR, { id: appId, questionIds: [1], answer: "Because", now: NOW });
      assert.strictEqual(answerOk, true);
      database.prepare("DELETE FROM application_questions WHERE application_id = ?").run(appId);

      database.exec("CREATE TRIGGER abort_review_job BEFORE INSERT ON jobs WHEN NEW.kind = 'application_refresh_card' BEGIN SELECT RAISE(ABORT, 'abort review job'); END");

      const reviewAbort = yield* Effect.exit(store.saveHumanReview(REV, { id: appId, scores: SCORES, reason: "solid", now: NOW }));
      expectD1Failure(reviewAbort, "application.saveHumanReview");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM application_human_reviews").get()?.["n"], 0);
      database.exec("DROP TRIGGER abort_review_job");

      yield* store.saveHumanReview(REV, { id: appId, scores: SCORES, reason: "solid", now: NOW });

      database.exec("CREATE TRIGGER abort_archive_second BEFORE UPDATE ON applications WHEN NEW.archived_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'abort archive'); END");

      const archiveAbort = yield* Effect.exit(store.archiveApplication(REV, { id: appId, reason: "withdrew", now: NOW }));
      expectD1Failure(archiveAbort, "application.archiveApplication");
      assert.strictEqual(database.prepare("SELECT status FROM applications WHERE id = ?").get(appId)?.["status"], "open");
      database.exec("DROP TRIGGER abort_archive_second");

      database.exec("CREATE TRIGGER abort_accept_char BEFORE INSERT ON characters BEGIN SELECT RAISE(ABORT, 'abort char'); END");

      const acceptAbort = yield* Effect.exit(store.decideApplication(REV, { id: appId, decision: "accepted", reason: "ok", message: "welcome", now: NOW }));
      expectD1Failure(acceptAbort, "application.decideApplication");
      assert.strictEqual(database.prepare("SELECT status FROM applications WHERE id = ?").get(appId)?.["status"], "open");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM members WHERE id = 'u1'").get()?.["n"], 0);
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'apply_decided'").get()?.["n"], 0);
      database.exec("DROP TRIGGER abort_accept_char");

      const acceptOk = yield* store.decideApplication(REV, { id: appId, decision: "accepted", reason: "ok", message: "welcome", now: NOW });
      assert.strictEqual(acceptOk, true);

      const archiveOk = yield* store.archiveApplication(REV, { id: appId, reason: null, now: NOW });
      assert.strictEqual(archiveOk, true);

      database.exec("CREATE TRIGGER abort_purge_jobs BEFORE DELETE ON jobs BEGIN SELECT RAISE(ABORT, 'abort purge jobs'); END");

      const purgeAbort = yield* Effect.exit(store.purgeApplication(ACTOR, { id: appId, now: PURGE_AT }));
      expectD1Failure(purgeAbort, "application.purgeApplication");
      assert.strictEqual(database.prepare("SELECT COUNT(*) AS n FROM applications WHERE id = ?").get(appId)?.["n"], 1);
      database.exec("DROP TRIGGER abort_purge_jobs");

      const purgeOk = yield* store.purgeApplication(ACTOR, { id: appId, now: PURGE_AT });
      assert.strictEqual(purgeOk, true);

      const d2 = yield* store.createDraft(ACTOR, { token: "t2", now: NOW, postingVersion: "2026-09-17" });
      yield* store.saveDraft(ACTOR, { draft: { ...d2, answers: { class: "mage" }, followup: "Q?", followup_source: "fallback" }, expectedRevision: 0, now: NOW });

      yield* store.beginOAuth(ACTOR, {
        stateHash: "sh2",
        token: "t2",
        revision: 1,
        now: NOW,
        consent: true,
        lootPolicyAgreement: true,
        lootPolicyVersion: "0.5",
        addonAgreement: true,
      });

      const sub2 = yield* store.submitApplication(ACTOR, { token: "t2", revision: 1, discordUserId: "u2", discordUsername: "U2", receiptToken: "rc2", now: NOW });
      assert.ok(sub2 !== null);

      const id2 = sub2.application.id;
      yield* store.saveHumanReview(REV, { id: id2, scores: SCORES, reason: "ok", now: NOW });

      database.exec("CREATE TRIGGER abort_decline_job BEFORE INSERT ON jobs WHEN NEW.kind = 'apply_decided' BEGIN SELECT RAISE(ABORT, 'abort decline job'); END");

      const declineAbort = yield* Effect.exit(store.decideApplication(REV, { id: id2, decision: "declined", reason: "no", message: "bye", now: NOW }));
      expectD1Failure(declineAbort, "application.decideApplication");
      assert.strictEqual(database.prepare("SELECT status FROM applications WHERE id = ?").get(id2)?.["status"], "open");
      database.exec("DROP TRIGGER abort_decline_job");

      const declineOk = yield* store.decideApplication(REV, { id: id2, decision: "declined", reason: "no", message: "bye", now: NOW });
      assert.strictEqual(declineOk, true);

      const d3 = yield* store.createDraft(ACTOR, { token: "t3", now: NOW, postingVersion: "2026-09-17" });
      yield* store.saveDraft(ACTOR, { draft: { ...d3, answers: { class: "mage" }, followup: "Q?", followup_source: "fallback" }, expectedRevision: 0, now: NOW });

      yield* store.beginOAuth(ACTOR, {
        stateHash: "sh3",
        token: "t3",
        revision: 1,
        now: NOW,
        consent: true,
        lootPolicyAgreement: true,
        lootPolicyVersion: "0.5",
        addonAgreement: true,
      });

      const sub3 = yield* store.submitApplication(ACTOR, { token: "t3", revision: 1, discordUserId: "u3", discordUsername: "U3", receiptToken: "rc3", now: NOW });
      assert.ok(sub3 !== null);

      const id3 = sub3.application.id;
      yield* store.setJoinState(ACTOR, { id: id3, status: "awaiting_join", now: NOW });

      database.exec("CREATE TRIGGER abort_unclaimed_job BEFORE INSERT ON jobs WHEN NEW.kind = 'application_unclaimed' BEGIN SELECT RAISE(ABORT, 'abort unclaimed job'); END");

      const unclaimedAbort = yield* Effect.exit(store.markUnclaimed(ACTOR, { id: id3, now: LATER }));
      expectD1Failure(unclaimedAbort, "application.markUnclaimed");
      assert.strictEqual(database.prepare("SELECT status FROM applications WHERE id = ?").get(id3)?.["status"], "awaiting_join");
      database.exec("DROP TRIGGER abort_unclaimed_job");

      const unclaimedOk = yield* store.markUnclaimed(ACTOR, { id: id3, now: LATER });
      assert.strictEqual(unclaimedOk, true);

      const noBatchLayer = ApplicationStore.layer({ prepare: query => d1.prepare(query) });
      const noBatchExit = yield* Effect.exit(Effect.flatMap(ApplicationStore, s => s.markUnclaimed(ACTOR, { id: id3, now: LATER })).pipe(Effect.provide(noBatchLayer)));
      assert.match(String(expectD1Failure(noBatchExit, "application.markUnclaimed").cause), /D1 batch support is required for application writes/u);

      const fault = new SyntheticFault({ stage: "prepare" });
      const syncExit = yield* Effect.exit(Effect.flatMap(ApplicationStore, s => s.listApplicationStaff(ACTOR)).pipe(Effect.provide(ApplicationStore.layer({ prepare() { throw fault; } }))));
      assert.strictEqual(expectD1Failure(syncExit, "application.listApplicationStaff").cause, fault);
    }));

  suite.effect("createDraft and saveDraft return the stored row via RETURNING in a single D1 statement", () =>
    Effect.gen(function* () {
      const { counted } = yield* TestDatabase;
      const store = yield* ApplicationStore;

      const created = yield* measureEffect(counted, store.createDraft(ACTOR, { token: "ret-1", now: NOW, postingVersion: "2026-09-17" }));
      assert.deepStrictEqual(created.counts, { statements: 1, batches: 0 });
      assert.strictEqual(created.value.token, "ret-1");
      assert.strictEqual(created.value.revision, 0);
      assert.deepStrictEqual(created.value.answers, {});
      assert.strictEqual(created.value.consent_at, null);
      assert.strictEqual(created.value.addon_agreed_at, null);

      const loaded = yield* store.getDraft(ACTOR, { token: "ret-1", now: NOW });
      assert.deepStrictEqual(created.value, loaded);

      const saved = yield* measureEffect(counted, store.saveDraft(ACTOR, {
        draft: {
          ...created.value,
          answers: { class: "warrior", role: "melee" },
          followup: "Tell us more.",
          followup_source: "fallback",
          history_rev: 1,
        },
        expectedRevision: 0,
        now: NOW,
      }));

      assert.deepStrictEqual(saved.counts, { statements: 1, batches: 0 });
      assert.ok(saved.value !== null);
      assert.strictEqual(saved.value.revision, 1);
      assert.deepStrictEqual(saved.value.answers, { class: "warrior", role: "melee" });
      assert.strictEqual(saved.value.followup, "Tell us more.");
      assert.strictEqual(saved.value.followup_source, "fallback");
      assert.strictEqual(saved.value.consent_at, null);
      assert.deepStrictEqual(saved.value, yield* store.getDraft(ACTOR, { token: "ret-1", now: NOW }));

      const stale = yield* measureEffect(counted, store.saveDraft(ACTOR, {
        draft: { ...created.value, revision: 0 },
        expectedRevision: 0,
        now: NOW,
      }));

      assert.strictEqual(stale.value, null);
      assert.deepStrictEqual(stale.counts, { statements: 1, batches: 0 });

      const expired = yield* measureEffect(counted, store.saveDraft(ACTOR, {
        draft: saved.value,
        expectedRevision: 1,
        now: LATER,
      }));

      assert.strictEqual(expired.value, null);
      assert.deepStrictEqual(expired.counts, { statements: 1, batches: 0 });
    }));
});
