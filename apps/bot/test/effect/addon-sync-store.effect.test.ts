import { AddonTestContext, TestStoresLayer } from "./addon-store-fixture.ts";
import { expectD1Failure, expectFailure, measureEffect, SyntheticFault } from "./store-fixture.ts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { authenticateAddonUpdateKey } from "../../src/domain/addon-sync.ts";
import { AddonSyncStore, AddonSyncStoreError, ChainRaidConflict } from "../../src/stores/addon-sync-store.ts";
import { botStoresLayer } from "../../src/stores/layers.ts";
import { run as runEffect } from "../run-effect.ts";
import { ackedSeq, allowInstallForget, allowInstallPoll, allowInstallStart, allowLinkAttempt, allowLinkPoll, allowLinkStart, allowUpdateKeyUse, assignAmbiguousEvents, authenticateAddonDevice, authenticateGrant, confirmInstallRequest, confirmLinkRequest, countAddonAddress, countAddonMember, forgetUpdateKey, heldEvents, installOwner, issueLinkCode, latestInstall, mayInstallMember, maySyncMember, pollInstallRequest, pollLinkRequest, readAddonState, readAgentOfficerUploadStatus, readInstallRequest, readLinkRequest, readOfficerUploadStatus, recordLinkDelivery, redeemLinkCode, revokeDevices, startInstallRequest, startLinkRequest, storeAddonEvents } from "../../src/domain/addon-sync.ts";
import type { D1Database, D1PreparedStatement } from "@tiger/core/d1-types";
import { D1Failed } from "../../src/stores/d1.ts";
import { beforeFirstBatch, INSTALL_ONE, lootSeen, NAMES, roster, UPLOAD } from "../core/addon-fixture.ts";

const TRIO = [NAMES.m1, NAMES.m2, NAMES.m3] as const;

const CLIENT_IP = "203.0.113.10";

const ADDON_VERSION = "0.14.16";

layer(TestStoresLayer, { buildPerTest: true })("AddonSyncStore", suite => {
  suite.effect("runs all 41 sync paths", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* AddonTestContext;

      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, maySyncMember("officer"))), true);
      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, mayInstallMember("m1"))), true);
      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, allowLinkAttempt(CLIENT_IP, UPLOAD))), true);

      const issued = yield* Effect.promise(() => runEffect(counted, issueLinkCode("officer", UPLOAD, "call-1")));

      assert.strictEqual(issued.outcome, "ok");

      const repeat = yield* Effect.promise(() => runEffect(counted, issueLinkCode("officer", UPLOAD, "call-1")));

      assert.strictEqual(repeat.outcome, "repeat");
      yield* Effect.promise(() => runEffect(counted, recordLinkDelivery("officer", "call-1", true)));

      if (issued.outcome !== "ok") assert.fail("Expected link code.");
      const redeemed = yield* Effect.promise(() => runEffect(counted, redeemLinkCode(issued.code, "PC One", UPLOAD)));

      assert.strictEqual(redeemed.outcome, "ok");

      if (redeemed.outcome !== "ok") assert.fail("Expected device token.");
      const authOk = yield* Effect.promise(() => runEffect(counted, authenticateAddonDevice(redeemed.token)));

      assert.strictEqual(authOk.outcome, "ok");
      assert.strictEqual((yield* Effect.promise(() => runEffect(counted, authenticateAddonDevice("not-hex")))).outcome, "unknown");

      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, allowInstallStart(CLIENT_IP, UPLOAD))), true);
      const installStarted = yield* Effect.promise(() => runEffect(counted, startInstallRequest("PC One", UPLOAD)));
      const installView = yield* Effect.promise(() => runEffect(counted, readInstallRequest(installStarted.requestId, "m1", UPLOAD)));

      assert.strictEqual(installView?.state, "open");
      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, confirmInstallRequest(installStarted.requestId, "m1", UPLOAD))), "ok");
      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, allowInstallPoll(CLIENT_IP, installStarted.requestId, UPLOAD))), true);
      const installPolled = yield* Effect.promise(() => runEffect(counted, pollInstallRequest(installStarted.requestId, installStarted.pollSecret, UPLOAD)));

      assert.strictEqual(installPolled.status, "ready");

      if (installPolled.status !== "ready") assert.fail("Expected ready install poll.");
      assert.strictEqual((yield* Effect.promise(() => runEffect(counted, authenticateGrant(installPolled.grant, UPLOAD))))?.memberId, "m1");
      assert.strictEqual((yield* Effect.promise(() => runEffect(counted, authenticateAddonUpdateKey(installPolled.update_key, UPLOAD))))?.memberId, "m1");
      assert.strictEqual((yield* Effect.promise(() => runEffect(counted, authenticateAddonUpdateKey(installPolled.update_key, UPLOAD))))?.memberId, "m1");
      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, countAddonAddress("craft", CLIENT_IP, UPLOAD))), null);
      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, countAddonMember("craft", "m1", UPLOAD))), null);
      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, allowUpdateKeyUse(CLIENT_IP, UPLOAD))), true);
      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, allowInstallForget(CLIENT_IP, UPLOAD))), true);
      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, forgetUpdateKey(installPolled.update_key))), true);

      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, allowLinkStart(CLIENT_IP, UPLOAD))), true);
      const linkStarted = yield* Effect.promise(() => runEffect(counted, startLinkRequest("PC Two", UPLOAD)));
      const linkView = yield* Effect.promise(() => runEffect(counted, readLinkRequest(linkStarted.requestId, "officer", UPLOAD)));

      assert.strictEqual(linkView?.state, "open");
      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, confirmLinkRequest(linkStarted.requestId, "officer", UPLOAD))), "ok");
      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, allowLinkPoll(CLIENT_IP, linkStarted.requestId, UPLOAD))), true);
      const linkPolled = yield* Effect.promise(() => runEffect(counted, pollLinkRequest(linkStarted.requestId, linkStarted.pollSecret, UPLOAD)));

      assert.strictEqual(linkPolled.status, "linked");

      if (authOk.outcome !== "ok") assert.fail("Expected device.");
      const device = authOk.device;

      assert.deepStrictEqual((yield* Effect.promise(() => runEffect(counted, readAddonState(null, UPLOAD)))).raid?.id, 1);
      assert.deepStrictEqual((yield* Effect.promise(() => runEffect(counted, readAddonState(device.id, UPLOAD, { installId: INSTALL_ONE, addonVersion: ADDON_VERSION })))).raid?.id, 1);

      const rosterEvents = [
        roster(1, 300, TRIO),
        roster(2, 600, TRIO),
        roster(3, 900, TRIO),
      ];

      assert.strictEqual((yield* Effect.promise(() => runEffect(counted, storeAddonEvents(device, INSTALL_ONE, rosterEvents, UPLOAD)))).stored, 3);
      assert.strictEqual((yield* Effect.promise(() => runEffect(counted, storeAddonEvents(device, INSTALL_ONE, rosterEvents, UPLOAD)))).stored, 0);
      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, installOwner(INSTALL_ONE))), device.id);
      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, ackedSeq(INSTALL_ONE))), 3);
      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, latestInstall(device.id))), INSTALL_ONE);
      assert.deepStrictEqual(yield* Effect.promise(() => runEffect(counted, heldEvents("officer"))), []);

      fixture.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-18T17:00:00Z', '2026-09-18T19:00:00Z', 'Overlap', 10, 'done')").run();
      assert.strictEqual((yield* Effect.promise(() => runEffect(counted, storeAddonEvents(device, INSTALL_ONE, [roster(4, 1200, TRIO)], UPLOAD)))).ambiguous, 1);
      assert.strictEqual((yield* Effect.promise(() => runEffect(counted, heldEvents("officer")))).length, 1);
      assert.strictEqual((yield* Effect.promise(() => runEffect(counted, assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: [4], raidId: 1, actorId: "officer", now: UPLOAD })))).outcome, "ok");
      assert.strictEqual(yield* Effect.promise(() => runEffect(counted, revokeDevices("officer", UPLOAD))), 2);
    }));

  suite.effect("rolls back commitStoreEvents when addon_devices update aborts", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* AddonTestContext;
      const store = yield* AddonSyncStore;

      fixture.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-1', 'officer', 'h1', 'PC', ?)").run(UPLOAD);
      fixture.database.exec(`CREATE TRIGGER fail_device_touch BEFORE UPDATE ON addon_devices
        BEGIN SELECT RAISE(ABORT, 'Synthetic store events abort'); END`);

      const measured = yield* measureEffect(
        counted,
        Effect.exit(store.commitStoreEvents({
          installId: INSTALL_ONE,
          deviceId: "dev-1",
          memberId: "officer",
          now: UPLOAD,
          importedBy: null,
          receiveBatch: "batch-1",
          actorRank: "officer",
          actorValid: 1,
          eventsJson: JSON.stringify([{ seq: 1, kind: "roster", at: 100, payload: "{}", valid: 1, raid_id: 1, qm_members_by_name: "{}" }]),
          raids: [1],
          seenSequencesJson: "[]",
          plans: [],
          sequenceIncidents: [],
          raidlessHolders: [],
          recordedRaidlessHolder: false,
        })),
      );

      assert.strictEqual(expectFailure(measured.value) instanceof D1Failed, true);
      assert.strictEqual(measured.counts.batches, 1);
      assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM addon_installs"), 0);
      assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM addon_events"), 0);
      assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM addon_raid_settlements"), 0);
    }));

  suite.effect("rolls back commitAssignAmbiguousEvents when settlement upsert aborts", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* AddonTestContext;
      const store = yield* AddonSyncStore;
      const eventAt = Date.parse("2026-09-18T17:30:00Z") / 1000;

      fixture.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-1', 'officer', 'h1', 'PC', ?)").run(UPLOAD);
      fixture.database.prepare("INSERT INTO addon_installs (install_id, device_id, created_at) VALUES (?, 'dev-1', ?)").run(INSTALL_ONE, UPLOAD);
      fixture.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous) VALUES (?, 'dev-1', ?, 1, 'roster', ?, '{}', 1, NULL, ?, 1)")
        .run(`${INSTALL_ONE}:1`, INSTALL_ONE, eventAt, UPLOAD);
      fixture.database.exec(`CREATE TRIGGER fail_assign_settlement BEFORE INSERT ON addon_raid_settlements
        BEGIN SELECT RAISE(ABORT, 'Synthetic assign abort'); END`);

      const measured = yield* measureEffect(
        counted,
        Effect.exit(store.commitAssignAmbiguousEvents({
          renamedJson: "{}",
          installId: INSTALL_ONE,
          targetSeqsJson: "[1]",
          actorId: "officer",
          raidId: 1,
          now: UPLOAD,
          rewrites: [],
        })),
      );

      assert.strictEqual(expectFailure(measured.value) instanceof D1Failed, true);
      assert.strictEqual(measured.counts.batches, 1);
      const row = fixture.database.prepare("SELECT raid_id, ambiguous FROM addon_events WHERE seq = 1").get();

      assert.strictEqual(row?.["raid_id"], null);
      assert.strictEqual(row?.["ambiguous"], 1);
    }));

  suite.effect("does not move held events to a raid that is cancelled or optional after the officer check", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* AddonTestContext;
      const eventAt = Date.parse("2026-09-18T17:30:00Z") / 1000;

      fixture.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-1', 'officer', 'h1', 'PC', ?)").run(UPLOAD);
      fixture.database.prepare("INSERT INTO addon_installs (install_id, device_id, created_at) VALUES (?, 'dev-1', ?)").run(INSTALL_ONE, UPLOAD);
      fixture.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous) VALUES (?, 'dev-1', ?, 1, 'roster', ?, '{}', 1, NULL, ?, 1)")
        .run(`${INSTALL_ONE}:1`, INSTALL_ONE, eventAt, UPLOAD);

      for (const change of ["status = 'cancelled'", "is_optional = 1"]) {
        fixture.database.exec("UPDATE raids SET status = 'done', is_optional = 0 WHERE id = 1");
        const racing = beforeFirstBatch(counted, () => { fixture.database.exec(`UPDATE raids SET ${change} WHERE id = 1`); });
        const result = yield* Effect.promise(() => runEffect(racing, assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: "all", raidId: 1, actorId: "officer", now: UPLOAD })));

        assert.deepStrictEqual(result, { outcome: "no_raid" });
        const row = fixture.database.prepare("SELECT raid_id, ambiguous FROM addon_events WHERE seq = 1").get();

        assert.deepStrictEqual([row?.["raid_id"], row?.["ambiguous"]], [null, 1]);
        assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM addon_raid_settlements"), 0);
      }
    }));

  suite.effect("rolls back consumeInstallRequest when addon_update_keys insert aborts", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* AddonTestContext;
      const store = yield* AddonSyncStore;

      fixture.database.prepare("INSERT INTO addon_install_requests (request_id, secret_hash, install_name, created_at, expires_at, member_id, confirmed_at) VALUES ('req-1', 'sh', 'PC', ?, '2026-09-18T22:00:00.000Z', 'm1', ?)").run(UPLOAD, UPLOAD);
      fixture.database.exec(`CREATE TRIGGER fail_update_key BEFORE INSERT ON addon_update_keys
        BEGIN SELECT RAISE(ABORT, 'Synthetic consume install abort'); END`);

      const measured = yield* measureEffect(
        counted,
        Effect.exit(store.consumeInstallRequest({
          now: UPLOAD,
          grantHash: "gh",
          grantExpiresAt: "2026-09-18T22:00:00.000Z",
          requestId: "req-1",
          keyHash: "kh",
        })),
      );

      assert.strictEqual(expectFailure(measured.value) instanceof D1Failed, true);
      assert.strictEqual(measured.counts.batches, 1);
      assert.strictEqual(fixture.database.prepare("SELECT consumed_at FROM addon_install_requests WHERE request_id = 'req-1'").get()?.["consumed_at"], null);
    }));

  suite.effect("rolls back bindState when qm_chain_packages insert aborts", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* AddonTestContext;
      const store = yield* AddonSyncStore;

      fixture.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-1', 'officer', 'h1', 'PC', ?)").run(UPLOAD);
      fixture.database.exec(`CREATE TRIGGER fail_chain_package BEFORE INSERT ON qm_chain_packages
        BEGIN SELECT RAISE(ABORT, 'Synthetic bind abort'); END`);

      const measured = yield* measureEffect(
        counted,
        Effect.exit(store.bindState({
          deviceId: "dev-1",
          installId: INSTALL_ONE,
          version: ADDON_VERSION,
          now: UPLOAD,
          pkg: { raidId: 1, packageId: "p1-1", snapshotId: "snap-1", dataSchema: 3 },
        })),
      );

      assert.strictEqual(expectFailure(measured.value) instanceof D1Failed, true);
      assert.strictEqual(measured.counts.batches, 1);
      assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM addon_installs"), 0);
      assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM qm_chain_installs"), 0);
    }));

  suite.effect("rolls back insertLinkCode when superseding old code aborts", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* AddonTestContext;
      const store = yield* AddonSyncStore;

      fixture.database.prepare("INSERT INTO addon_link_codes (code_hash, member_id, created_at, expires_at) VALUES ('old-hash', 'officer', '2026-09-10T00:00:00.000Z', '2026-09-18T22:00:00.000Z')").run();
      fixture.database.exec(`CREATE TRIGGER fail_link_code_update BEFORE UPDATE ON addon_link_codes
        BEGIN SELECT RAISE(ABORT, 'Synthetic link code abort'); END`);

      const measured = yield* measureEffect(
        counted,
        Effect.exit(store.insertLinkCode({
          dayAgo: "2026-09-17T19:10:00.000Z",
          codeHash: "new-hash",
          memberId: "officer",
          now: UPLOAD,
          expiresAt: "2026-09-18T19:20:00.000Z",
          callKey: "call-abort",
        })),
      );

      assert.strictEqual(expectFailure(measured.value) instanceof D1Failed, true);
      assert.strictEqual(measured.counts.batches, 1);
      assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM addon_link_codes WHERE code_hash = 'new-hash'"), 0);
      assert.strictEqual(fixture.database.prepare("SELECT used_at FROM addon_link_codes WHERE code_hash = 'old-hash'").get()?.["used_at"], null);
    }));

  suite.effect("rolls back revokeDevices when link request revocation aborts", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* AddonTestContext;
      const store = yield* AddonSyncStore;

      fixture.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-1', 'officer', 'h1', 'PC', ?)").run(UPLOAD);
      fixture.database.prepare("INSERT INTO addon_link_codes (code_hash, member_id, created_at, expires_at) VALUES ('ch-1', 'officer', ?, '2026-09-18T22:00:00.000Z')").run(UPLOAD);
      fixture.database.prepare("INSERT INTO addon_link_requests (request_id, secret_hash, install_name, created_at, expires_at, member_id, confirmed_at) VALUES ('lr-1', 'sh', 'PC', ?, '2026-09-18T22:00:00.000Z', 'officer', ?)").run(UPLOAD, UPLOAD);
      fixture.database.exec(`CREATE TRIGGER fail_revoke_request BEFORE UPDATE ON addon_link_requests
        BEGIN SELECT RAISE(ABORT, 'Synthetic revoke abort'); END`);

      const measured = yield* measureEffect(
        counted,
        Effect.exit(store.revokeDevices("officer", UPLOAD)),
      );

      assert.strictEqual(expectFailure(measured.value) instanceof D1Failed, true);
      assert.strictEqual(measured.counts.batches, 1);
      assert.strictEqual(fixture.database.prepare("SELECT revoked_at FROM addon_devices WHERE id = 'dev-1'").get()?.["revoked_at"], null);
      assert.strictEqual(fixture.database.prepare("SELECT used_at FROM addon_link_codes WHERE code_hash = 'ch-1'").get()?.["used_at"], null);
    }));

  suite.effect("surfaces tagged AddonSyncStoreError in Effect and plain Error at Promise boundary when db.batch is absent", () =>
    Effect.gen(function* () {
      const { raw } = yield* AddonTestContext;
      const noBatch: D1Database = { prepare: (query: string): D1PreparedStatement => raw.prepare(query) };

      const effectExit = yield* Effect.exit(
        Effect.flatMap(AddonSyncStore, store => store.revokeDevices("officer", UPLOAD)).pipe(
          Effect.provide(AddonSyncStore.layer(noBatch)),
        ),
      );

      const failure = expectFailure(effectExit);

      assert.strictEqual(failure.cause instanceof AddonSyncStoreError, true);

      if (failure.cause instanceof AddonSyncStoreError) {
        assert.strictEqual(failure.cause.code, "batch_required");
      }

      const promiseExit = yield* Effect.exit(Effect.tryPromise({
        try: () => runEffect(noBatch, issueLinkCode("officer", UPLOAD)),
        catch: cause => new D1Failed({ operation: "test", cause }),
      }));

      const thrown = expectFailure(promiseExit).cause;

      if (!(thrown instanceof Error)) assert.fail("Expected Error instance.");
      assert.strictEqual(Object.getPrototypeOf(thrown), Error.prototype);
      assert.strictEqual(thrown.message, "D1 batch is required for the addon sync");
    }));

  suite.effect("replays duplicate uploads with identical state bytes", () =>
    Effect.gen(function* () {
      const { fixture, raw } = yield* AddonTestContext;

      yield* Effect.promise(async () => {
        const device = await fixture.device("officer");

        const upload = [
          roster(1, 600, TRIO),
          lootSeen(2, 1200, "One", [{ slot: "Creature-0-1:1", item: "Shield", itemId: 5001 }]),
        ];

        const firstStore = await runEffect(raw, storeAddonEvents(device, INSTALL_ONE, upload, UPLOAD));

        assert.strictEqual(firstStore.stored, 2);
        const firstState = await runEffect(raw, readAddonState(device.id, UPLOAD, { installId: INSTALL_ONE, addonVersion: ADDON_VERSION }));
        const firstBytes = Buffer.from(JSON.stringify(firstState), "utf8");

        const replayStore = await runEffect(raw, storeAddonEvents(device, INSTALL_ONE, upload, UPLOAD));

        assert.strictEqual(replayStore.stored, 0);
        const replayState = await runEffect(raw, readAddonState(device.id, UPLOAD, { installId: INSTALL_ONE, addonVersion: ADDON_VERSION }));
        const replayBytes = Buffer.from(JSON.stringify(replayState), "utf8");

        assert.strictEqual(Buffer.compare(firstBytes, replayBytes), 0);
      });
    }));

  suite.effect("decodes commitStoreEvents generations with guard offsets, multiple raids, chain conflicts, and post-commit decode separation", () =>
    Effect.gen(function* () {
      const { fixture, raw } = yield* AddonTestContext;
      const store = yield* AddonSyncStore;

      fixture.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (2, '2026-09-19T17:00:00Z', '2026-09-19T19:00:00Z', 'Second', 10, 'done')").run();
      fixture.database.prepare("INSERT INTO raid_loot_snapshots (raid_id, payload, taken_at) VALUES (1, '{}', ?)").run(UPLOAD);
      fixture.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-gen', 'officer', 'h-gen', 'PC', ?)").run(UPLOAD);

      const multiRaid = yield* store.commitStoreEvents({
        installId: INSTALL_ONE,
        deviceId: "dev-gen",
        memberId: "officer",
        now: UPLOAD,
        importedBy: null,
        receiveBatch: "batch-multi",
        actorRank: "officer",
        actorValid: 1,
        eventsJson: JSON.stringify([
          { seq: 1, kind: "roster", at: 100, payload: "{}", valid: 1, raid_id: 1, qm_members_by_name: "{}" },
          { seq: 2, kind: "roster", at: 200, payload: "{}", valid: 1, raid_id: 2, qm_members_by_name: "{}" },
        ]),
        raids: [1, 2],
        seenSequencesJson: "[]",
        plans: [],
        sequenceIncidents: [],
        raidlessHolders: [],
        recordedRaidlessHolder: false,
      });

      assert.strictEqual(multiRaid.stored, 2);
      assert.deepStrictEqual(yield* multiRaid.generations, [
        { raid_id: 1, upload_generation: 1 },
        { raid_id: 2, upload_generation: 1 },
      ]);

      const emptyPlan = {
        raidId: 1,
        revision: 0,
        now: UPLOAD,
        disputed: [],
        chains: [],
        incidents: [],
        copyKeys: [],
        holderKeys: [],
        transferIds: [],
        incidentKeys: [],
        noticeKeys: [],
        report: { kind: "incomplete", historyJson: "[]", gapsJson: "[]" },
      };

      const withGuard = yield* store.commitStoreEvents({
        installId: INSTALL_ONE,
        deviceId: "dev-gen",
        memberId: "officer",
        now: UPLOAD,
        importedBy: null,
        receiveBatch: "batch-guard",
        actorRank: "officer",
        actorValid: 1,
        eventsJson: JSON.stringify([
          { seq: 3, kind: "roster", at: 300, payload: "{}", valid: 1, raid_id: 1, qm_members_by_name: "{}" },
        ]),
        raids: [1],
        seenSequencesJson: "[]",
        plans: [emptyPlan],
        sequenceIncidents: [],
        raidlessHolders: [],
        recordedRaidlessHolder: false,
      });

      assert.strictEqual(withGuard.stored, 1);
      assert.deepStrictEqual(yield* withGuard.generations, [{ raid_id: 1, upload_generation: 2 }]);

      const conflictExit = yield* Effect.exit(store.commitStoreEvents({
        installId: INSTALL_ONE,
        deviceId: "dev-gen",
        memberId: "officer",
        now: UPLOAD,
        importedBy: null,
        receiveBatch: "batch-conflict",
        actorRank: "officer",
        actorValid: 1,
        eventsJson: JSON.stringify([
          { seq: 4, kind: "roster", at: 400, payload: "{}", valid: 1, raid_id: 1, qm_members_by_name: "{}" },
        ]),
        raids: [1],
        seenSequencesJson: "[]",
        plans: [emptyPlan],
        sequenceIncidents: [],
        raidlessHolders: [],
        recordedRaidlessHolder: false,
      }));

      const conflictFailure = expectD1Failure(conflictExit, "addon-sync.commitStoreEvents");

      assert.strictEqual(conflictFailure.cause instanceof ChainRaidConflict, true);

      const rawBatch = raw.batch?.bind(raw);

      if (rawBatch === undefined) assert.fail("Expected batch support on test D1.");

      let batchCalls = 0;

      const malformedGenDb: D1Database = {
        prepare: query => raw.prepare(query),
        batch: async statements => {
          batchCalls += 1;
          const realResults = await rawBatch(statements);

          return realResults.map((entry, index) => index === 2 ? { ...entry, results: [{ raid_id: "bad", upload_generation: 1 }] } : entry);
        },
      };

      const committed = yield* Effect.flatMap(AddonSyncStore, target => target.commitStoreEvents({
        installId: INSTALL_ONE,
        deviceId: "dev-gen",
        memberId: "officer",
        now: UPLOAD,
        importedBy: null,
        receiveBatch: "batch-malformed",
        actorRank: "officer",
        actorValid: 1,
        eventsJson: JSON.stringify([
          { seq: 5, kind: "roster", at: 500, payload: "{}", valid: 1, raid_id: 1, qm_members_by_name: "{}" },
        ]),
        raids: [1],
        seenSequencesJson: "[]",
        plans: [],
        sequenceIncidents: [],
        raidlessHolders: [],
        recordedRaidlessHolder: false,
      })).pipe(Effect.provide(AddonSyncStore.layer(malformedGenDb)));

      assert.strictEqual(committed.stored, 1);
      assert.strictEqual(batchCalls, 1);
      assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM addon_events WHERE seq = 5"), 1);

      const decodeExit = yield* Effect.exit(committed.generations);

      expectD1Failure(decodeExit, "addon-sync.decodeGenerations");
      assert.strictEqual(batchCalls, 1);

      const absentResultsDb: D1Database = {
        prepare: query => raw.prepare(query),
        batch: async () => [],
      };

      const absentCommit = yield* Effect.flatMap(AddonSyncStore, target => target.commitStoreEvents({
        installId: INSTALL_ONE,
        deviceId: "dev-gen",
        memberId: "officer",
        now: UPLOAD,
        importedBy: null,
        receiveBatch: "batch-absent",
        actorRank: "officer",
        actorValid: 1,
        eventsJson: "[]",
        raids: [1],
        seenSequencesJson: "[]",
        plans: [],
        sequenceIncidents: [],
        raidlessHolders: [],
        recordedRaidlessHolder: false,
      })).pipe(Effect.provide(AddonSyncStore.layer(absentResultsDb)));

      assert.strictEqual(absentCommit.stored, 0);
      assert.deepStrictEqual(yield* absentCommit.generations, []);

      const noBatchDb: D1Database = { prepare: query => raw.prepare(query) };

      const noBatchExit = yield* Effect.exit(
        Effect.flatMap(AddonSyncStore, target => target.commitStoreEvents({
          installId: INSTALL_ONE,
          deviceId: "dev-gen",
          memberId: "officer",
          now: UPLOAD,
          importedBy: null,
          receiveBatch: "batch-nobatch",
          actorRank: "officer",
          actorValid: 1,
          eventsJson: "[]",
          raids: [],
          seenSequencesJson: "[]",
          plans: [],
          sequenceIncidents: [],
          raidlessHolders: [],
          recordedRaidlessHolder: false,
        })).pipe(Effect.provide(AddonSyncStore.layer(noBatchDb))),
      );

      const noBatchFailure = expectD1Failure(noBatchExit, "addon-sync.commitStoreEvents");

      assert.strictEqual(noBatchFailure.cause instanceof AddonSyncStoreError, true);
    }));

  suite.effect("preserves replay-before-decode order, replay failure precedence, and nullable closed awards in commitAssignAmbiguousEvents", () =>
    Effect.gen(function* () {
      const { fixture, raw } = yield* AddonTestContext;
      const eventAt = Date.parse("2026-09-18T17:30:00Z") / 1000;

      fixture.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at) VALUES ('dev-asgn', 'officer', 'h-asgn', 'PC', ?)").run(UPLOAD);
      fixture.database.prepare("INSERT INTO addon_installs (install_id, device_id, created_at) VALUES (?, 'dev-asgn', ?)").run(INSTALL_ONE, UPLOAD);
      fixture.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous) VALUES (?, 'dev-asgn', ?, 1, 'roster', ?, '{}', 1, NULL, ?, 1)")
        .run(`${INSTALL_ONE}:1`, INSTALL_ONE, eventAt, UPLOAD);
      fixture.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous) VALUES (?, 'dev-asgn', ?, 2, 'award', ?, '{}', 1, NULL, ?, 1)")
        .run(`${INSTALL_ONE}:2`, INSTALL_ONE, eventAt + 10, UPLOAD);

      const rawBatch = raw.batch?.bind(raw);

      if (rawBatch === undefined) assert.fail("Expected batch support on test D1.");

      let assignBatches = 0;
      let replayReads = 0;

      const malformedAssignDb: D1Database = {
        prepare: query => {
          if (query.includes("FROM raid_loot_snapshots")) replayReads += 1;

          return raw.prepare(query);
        },
        batch: async statements => {
          assignBatches += 1;
          const realResults = await rawBatch(statements);

          return realResults.map((entry, index) => index === 0 ? { ...entry, results: [{ closed_award_seq: "bad" }] } : entry);
        },
      };

      const malformedExit = yield* Effect.exit(
        assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: [1], raidId: 1, actorId: "officer", now: UPLOAD }).pipe(
          Effect.provide(botStoresLayer({ DB: malformedAssignDb })),
        ),
      );

      expectD1Failure(malformedExit, "addon-sync.decodeClosedAwardRows");
      assert.strictEqual(assignBatches, 1);
      assert.strictEqual(replayReads, 1);
      assert.strictEqual(fixture.count("SELECT COUNT(*) AS n FROM addon_events WHERE seq = 1 AND raid_id = 1 AND ambiguous = 0"), 1);

      const replayFault = new SyntheticFault({ stage: "replay" });
      let secondBatches = 0;

      const replayFailDb: D1Database = {
        prepare: query => {
          if (query.includes("FROM raid_loot_snapshots")) throw replayFault;

          return raw.prepare(query);
        },
        batch: async statements => {
          secondBatches += 1;
          const realResults = await rawBatch(statements);

          return realResults.map((entry, index) => index === 0 ? { ...entry, results: [{ closed_award_seq: "bad" }] } : entry);
        },
      };

      const replayFailExit = yield* Effect.exit(
        assignAmbiguousEvents({ installId: INSTALL_ONE, seqs: [2], raidId: 1, actorId: "officer", now: UPLOAD }).pipe(
          Effect.provide(botStoresLayer({ DB: replayFailDb })),
        ),
      );

      assert.strictEqual(expectFailure(replayFailExit).cause, replayFault);
      assert.strictEqual(secondBatches, 1);

      const nullableDb: D1Database = {
        prepare: query => raw.prepare(query),
        batch: async () => [{ results: [{ closed_award_seq: null }, { closed_award_seq: 9 }], success: true, meta: { changes: 2, last_row_id: 0 } }],
      };

      const nullableCommitted = yield* Effect.flatMap(AddonSyncStore, target => target.commitAssignAmbiguousEvents({
        renamedJson: "{}",
        installId: INSTALL_ONE,
        targetSeqsJson: "[1,2]",
        actorId: "officer",
        raidId: 1,
        now: UPLOAD,
        rewrites: [],
      })).pipe(Effect.provide(AddonSyncStore.layer(nullableDb)));

      assert.strictEqual(nullableCommitted.moved, 2);
      assert.deepStrictEqual(yield* nullableCommitted.closedAwards, [{ closed_award_seq: null }, { closed_award_seq: 9 }]);

      const emptyDb: D1Database = {
        prepare: query => raw.prepare(query),
        batch: async () => [],
      };

      const emptyCommitted = yield* Effect.flatMap(AddonSyncStore, target => target.commitAssignAmbiguousEvents({
        renamedJson: "{}",
        installId: INSTALL_ONE,
        targetSeqsJson: "[1]",
        actorId: "officer",
        raidId: 1,
        now: UPLOAD,
        rewrites: [],
      })).pipe(Effect.provide(AddonSyncStore.layer(emptyDb)));

      assert.strictEqual(emptyCommitted.moved, 0);
      assert.deepStrictEqual(yield* emptyCommitted.closedAwards, []);
    }));

  suite.effect("readOfficerUploadStatus returns only own active devices, true last upload, own held count, and latest official raid settlement", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* AddonTestContext;
      const now = "2026-09-20T18:00:00.000Z";

      fixture.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('other-officer', 'Other Officer', 'officer', '[]', ?)").run(UPLOAD);
      fixture.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (2, '2026-09-19T01:00:00Z', '2026-09-19T03:00:00Z', 'Karazhan', 'Karazhan Optional', 10, 1, 'done')").run();
      fixture.database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, title, size, is_optional, status) VALUES (3, '2026-09-20T01:00:00Z', '2026-09-20T03:00:00Z', 'Sunwell', 'Cancelled Raid', 25, 0, 'cancelled')").run();
      fixture.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, settled_at, updated_at) VALUES (1, 'settled', '2026-09-18T21:15:00.000Z', '2026-09-18T21:30:00.000Z', '2026-09-18T21:30:00.000Z')").run();

      fixture.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES ('dev-a', 'officer', 'ha', 'PC-A', '2026-09-01T12:00:00.000Z', '2026-09-20T17:00:00.000Z', NULL)").run();
      fixture.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES ('dev-b', 'officer', 'hb', 'PC-SYNC', '2026-09-05T12:00:00.000Z', '2026-09-20T16:00:00.000Z', NULL)").run();
      fixture.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES ('dev-c', 'officer', 'hc', 'PC-UNUSED', '2026-09-10T12:00:00.000Z', NULL, NULL)").run();
      fixture.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES ('dev-rev', 'officer', 'hr', 'PC-REVOKED', '2026-09-01T12:00:00.000Z', NULL, '2026-09-15T12:00:00.000Z')").run();
      fixture.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES ('dev-other', 'other-officer', 'ho', 'PC-OTHER', '2026-09-01T12:00:00.000Z', '2026-09-20T17:30:00.000Z', NULL)").run();

      fixture.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous) VALUES ('i-a:1', 'dev-a', 'i-a', 1, 'roster', 100, '{}', 1, 1, '2026-09-18T21:10:00.000Z', 0)").run();
      fixture.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous) VALUES ('i-a:2', 'dev-a', 'i-a', 2, 'award', 200, '{}', 1, NULL, '2026-09-18T21:15:00.000Z', 1)").run();
      fixture.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous) VALUES ('i-o:1', 'dev-other', 'i-o', 1, 'award', 200, '{}', 1, NULL, '2026-09-18T21:20:00.000Z', 1)").run();
      fixture.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous) VALUES ('i-r:1', 'dev-rev', 'i-r', 1, 'award', 200, '{}', 1, NULL, '2026-09-18T21:25:00.000Z', 1)").run();

      const measured = yield* measureEffect(counted, readOfficerUploadStatus("officer", now));
      const status = measured.value;

      assert.deepStrictEqual(measured.counts, { statements: 4, batches: 1 });
      assert.strictEqual(status.heldCount, 1);
      assert.deepStrictEqual(status.personal, {
        kind: "uploaded",
        deviceName: "PC-A",
        lastUploadAt: "2026-09-18T21:15:00.000Z",
        staleDays: null,
      });
      assert.deepStrictEqual(status.devices.map(device => [device.installName, device.lastUploadAt, device.state]), [
        ["PC-A", "2026-09-18T21:15:00.000Z", { kind: "working" }],
        ["PC-SYNC", null, { kind: "no_uploads_yet" }],
        ["PC-UNUSED", null, { kind: "not_used_yet" }],
      ]);
      assert.deepStrictEqual(status.latestRaid, {
        kind: "settled",
        raidId: 1,
        title: "Synthetic test",
        startsAt: "2026-09-18T17:00:00Z",
        settledAt: "2026-09-18T21:30:00.000Z",
      });
    }));

  suite.effect("readOfficerUploadStatus does not expose another officer's collecting upload timestamp", () =>
    Effect.gen(function* () {
      const { fixture, counted } = yield* AddonTestContext;
      const now = "2026-09-18T22:00:00.000Z";

      fixture.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('other-officer', 'Other Officer', 'officer', '[]', ?)").run(UPLOAD);
      fixture.database.prepare("INSERT INTO addon_raid_settlements (raid_id, state, last_upload_at, settled_at, updated_at) VALUES (1, 'collecting', '2026-09-18T16:42:00.000Z', NULL, '2026-09-18T16:42:00.000Z')").run();
      fixture.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES ('dev-a', 'officer', 'ha', 'PC-A', '2026-09-01T12:00:00.000Z', NULL, NULL)").run();
      fixture.database.prepare("INSERT INTO addon_devices (id, member_id, token_hash, install_name, created_at, last_seen_at, revoked_at) VALUES ('dev-other', 'other-officer', 'ho', 'PC-OTHER', '2026-09-01T12:00:00.000Z', '2026-09-18T16:42:00.000Z', NULL)").run();
      fixture.database.prepare("INSERT INTO addon_events (event_id, device_id, install_id, seq, kind, at, payload, valid, raid_id, received_at, ambiguous) VALUES ('i-o:1', 'dev-other', 'i-o', 1, 'roster', 100, '{}', 1, 1, '2026-09-18T16:42:00.000Z', 0)").run();

      const status = yield* Effect.promise(() => runEffect(counted, readOfficerUploadStatus("officer", now)));

      assert.deepStrictEqual(status.personal, {
        kind: "no_uploads_yet",
        primaryDeviceName: "PC-A",
      });
      assert.strictEqual(status.devices.length, 1);
      assert.strictEqual(status.devices[0]?.lastUploadAt, null);
      assert.deepStrictEqual(status.latestRaid, {
        kind: "collecting",
        raidId: 1,
        title: "Synthetic test",
        startsAt: "2026-09-18T17:00:00Z",
      });
      assert.strictEqual(JSON.stringify(status).includes("16:42"), false, "other officer upload timestamp must not appear in status");

      const agentMeasured = yield* measureEffect(counted, readAgentOfficerUploadStatus("officer", now));
      assert.deepStrictEqual(agentMeasured.counts, { statements: 4, batches: 1 });
      assert.deepStrictEqual(agentMeasured.value, {
        status: "ok",
        kind: "no_uploads_yet",
        lastUploadAt: null,
        staleDays: null,
        heldCount: 0,
        totalActiveDevices: 1,
        truncated: false,
        devices: [{
          state: "not_used_yet",
          linkedAt: "2026-09-01T12:00:00.000Z",
          lastSeenAt: null,
          lastUploadAt: null,
          staleDays: null,
        }],
      });
      assert.strictEqual(JSON.stringify(agentMeasured.value).includes("PC-A"), false, "install name omitted from agent upload status");
      assert.strictEqual(JSON.stringify(agentMeasured.value).includes("16:42"), false, "other officer upload timestamp omitted from agent upload status");

      fixture.database.prepare("UPDATE members SET rank = 'raider' WHERE id = 'officer'").run();
      const demoted = yield* readAgentOfficerUploadStatus("officer", now);
      assert.deepStrictEqual(demoted, { status: "not_officer" });
    }));

  suite.effect("readOfficerUploadStatus and readAgentOfficerUploadStatus fail with D1Failed when the batch is truncated or returns success: false", () =>
    Effect.gen(function* () {
      const { raw } = yield* AddonTestContext;

      for (const mode of ["truncated", "failed-entry"] as const) {
        const brokenDb: D1Database = {
          prepare: query => raw.prepare(query),
          batch: async statements => mode === "truncated"
            ? statements.slice(0, -1).map(() => ({ success: true, results: [], meta: { changes: 0, last_row_id: 0 } }))
            : statements.map((_, index) => ({ success: index !== statements.length - 1, results: [], meta: { changes: 0, last_row_id: 0 } })),
        };

        const webExit = yield* Effect.exit(
          readOfficerUploadStatus("officer", UPLOAD).pipe(Effect.provide(AddonSyncStore.layer(brokenDb))),
        );

        expectD1Failure(webExit, "addon-sync.readOfficerUploadStatus");

        const agentExit = yield* Effect.exit(
          readAgentOfficerUploadStatus("officer", UPLOAD).pipe(Effect.provide(AddonSyncStore.layer(brokenDb))),
        );

        expectD1Failure(agentExit, "addon-sync.readAgentOfficerUploadStatus");
      }
    }));
});
