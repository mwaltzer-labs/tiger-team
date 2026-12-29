import { sha256Hex } from "@tiger/core/crypto";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { LEDGERS } from "@tiger/core/quartermaster";
import { bearer, clientAddress, limited, refusal, replyWithRevision } from "./addon-http.ts";
import { escapeWowText } from "./addon-strategies.ts";
import { reportDefect } from "./background-failures.ts";
import {
  authenticateAddonDevice,
  authenticateAddonUpdateKey,
  countAddonAddress,
  countAddonMember,
} from "./domain/addon-sync.ts";
import { currentSeason } from "./domain/quartermaster.ts";
import { QuartermasterStore, type SeasonAward, type StandingRow } from "./stores/quartermaster-store.ts";
import { AddonSyncStore } from "./stores/addon-sync-store.ts";
import { D1Failed } from "./stores/d1.ts";
import type { ConfirmedCharacter } from "./stores/member-key-store.ts";
import { passport } from "./addon-passport.ts";

const SCHEMA_VERSION = 1;

export const LEDGER_AWARDS = 500;

const sha256 = (text: string): Effect.Effect<string, D1Failed> =>
  Effect.tryPromise({ try: () => sha256Hex(text), catch: cause => new D1Failed({ operation: "addon-ledger.sha256Hex", cause }) });

function row(entry: StandingRow) {
  return {
    member_id: entry.memberId,
    position: entry.position,
    name: escapeWowText(entry.name),
    class: entry.class,
    display_name: escapeWowText(entry.displayName),
    credit: entry.credit,
    credit_dec: entry.creditDecimal,
    turn: entry.turn,
    wins: entry.wins,
    qualified: entry.qualified,
    new: entry.isNew,
  };
}

function award(entry: SeasonAward) {
  return {
    id: entry.id,
    at: Math.floor(Date.parse(entry.at) / 1_000),
    raid: escapeWowText(entry.raid),
    boss: escapeWowText(entry.boss),
    item_id: entry.itemId,
    item_name: escapeWowText(entry.itemName),
    quality: entry.quality,
    winner_id: entry.winnerId,
    winner: escapeWowText(entry.winner),
    winner_class: entry.winnerClass,
    kind: entry.kind,
    ledger: entry.ledger,
    group: entry.group,
    n: entry.claimantCount,
    change: entry.change,
    change_dec: entry.changeDecimal,
    reason: escapeWowText(entry.reason),
    claimants: entry.claimants.map(claimant => ({
      member_id: claimant.memberId,
      name: escapeWowText(claimant.name),
      claim: claimant.claim,
      in_group: claimant.inGroup,
      credit_before: claimant.creditBefore,
      turn_before: claimant.turnBefore,
      reason: escapeWowText(claimant.reason),
    })),
  };
}

export function buildLedgerReply(memberId: string, now: string, snapshot?: readonly ConfirmedCharacter[]) {
  return Effect.gen(function* () {
    const store = yield* QuartermasterStore;

    for (let attempt = 0; attempt < 3; attempt++) {
      const [data, memberPassport] = yield* Effect.all([
        store.addonLedgerData(now, LEDGER_AWARDS),
        passport(memberId, now, snapshot, 0),
      ], { concurrency: "unbounded" });

      const { season, standings, awards, awardsTotal, bossKills, creditedCounts, activeMemberIds } = data;
      const credited = season !== null && activeMemberIds.has(memberId) ? creditedCounts.get(memberId) ?? 0 : 0;

      const content = {
        ...memberPassport,
        my_attendance: { ...memberPassport.my_attendance, credited_count: credited },
        schema: SCHEMA_VERSION,
        you: memberId,
        season: season === null ? null : { name: escapeWowText(season.name) },
        ledgers: Object.fromEntries(LEDGERS.map(ledger => [ledger, standings[ledger].map(row)])),
        boss_kills: Object.fromEntries(bossKills.map(entry => [escapeWowText(entry.boss), entry.kills])),
        awards: awards.map(award),
        awards_total: awardsTotal,
      };

      const after = yield* currentSeason();

      if (after?.id === season?.id && after?.ledger_revision === season?.ledger_revision) {
        const digest = yield* sha256(JSON.stringify(content));

        return { revision: `l1-${digest}`, generated_at: Math.floor(Date.parse(now) / 1_000), ...content };
      }
    }

    return yield* Effect.fail(new D1Failed({ operation: "addon-ledger.buildLedgerReply", cause: new Error("The season kept changing while the ledger was read.") }));
  });
}

type LedgerCredential =
  | { readonly memberId: string; readonly keyHash: string }
  | { readonly memberId: string; readonly keyHash: null; readonly token: string };

function credentialMember(request: Request, now: string): Effect.Effect<LedgerCredential | null, D1Failed, AddonSyncStore> {
  const key = bearer(request);

  if (key === null) return Effect.succeed(null);

  return Effect.gen(function* () {
    const member = yield* authenticateAddonUpdateKey(key, now);

    if (member !== null) return { memberId: member.memberId, keyHash: member.keyHash };
    const device = yield* authenticateAddonDevice(key);

    return device.outcome === "ok" ? { memberId: device.device.memberId, keyHash: null, token: key } : null;
  });
}

function credentialStillLive(credential: LedgerCredential): Effect.Effect<boolean, D1Failed, AddonSyncStore> {
  if (credential.keyHash !== null) {
    return Effect.map(
      Effect.flatMap(AddonSyncStore, store => store.readUpdateKey(credential.keyHash)),
      row => row?.member_id === credential.memberId,
    );
  }

  return Effect.map(authenticateAddonDevice(credential.token), device => device.outcome === "ok" && device.device.memberId === credential.memberId);
}

export function handleLedgerRequest(request: Request, now: string) {
  return Effect.gen(function* () {
    const addressRetry = yield* countAddonAddress("ledger", clientAddress(request), now);

    if (addressRetry !== null) return limited(addressRetry);
    const credential = yield* credentialMember(request, now);

    if (credential === null) return refusal("unauthorized", 401);
    const memberRetry = yield* countAddonMember("ledger", credential.memberId, now);

    if (memberRetry !== null) return limited(memberRetry);
    const body = yield* buildLedgerReply(credential.memberId, now);

    if (!(yield* credentialStillLive(credential))) return refusal("unauthorized", 401);

    return replyWithRevision(request, body, body.revision);
  }).pipe(Effect.catchCause(cause => Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.map(reportDefect("addon_ledger_request", cause), () =>
    refusal("retryable", 503),
  )));
}
