import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { refusal, reply } from "./addon-http.ts";
import { escapeWowText } from "./addon-strategies.ts";
import { sha256Hex } from "@tiger/core/crypto";
import { AddonCalendarStore, type AddonClaim } from "./stores/addon-calendar-store.ts";
import { tryD1, type D1Failed } from "./stores/d1.ts";

export const commandId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,80}$/u));

const receipt = Schema.decodeUnknownOption(Schema.Struct({
  digest: Schema.String, outcome: Schema.Literals(["pending", "applied", "refused"]), message: Schema.String,
  reason: Schema.String, created_at: Schema.String,
}));

function commandReply(applied: boolean, message: string) {
  return reply({ ok: applied, message: escapeWowText(message) }, applied ? 200 : 409);
}

export function runAddonCommand<R>(
  member: string, commandId: string, op: string, command: Readonly<Record<string, string | number>>, now: string,
  apply: (claim: AddonClaim) => Effect.Effect<{ applied: boolean | "claim_lost"; message: string } | Response, D1Failed, R>,
) {
  return Effect.gen(function* () {
    const store = yield* AddonCalendarStore;
    const token = crypto.randomUUID();
    const digest = yield* tryD1("addon.command.digest", () => sha256Hex(JSON.stringify(command)));
    const inserted = yield* store.insertCommandClaim(member, commandId, op, digest, token, now);

    if (!inserted) {
      const saved = receipt(yield* store.readCommand(member, commandId));

      if (Option.isNone(saved) || saved.value.digest !== digest) return refusal("key_conflict", 409);
      const prior = saved.value;

      if (prior.outcome !== "pending") return commandReply(prior.outcome === "applied", prior.message);

      if (Date.parse(now) - Date.parse(prior.created_at) < 120_000) return refusal("retryable", 503);

      if (!(yield* store.takeoverCommandClaim(token, now, member, commandId, digest, prior.reason, prior.created_at))) return refusal("retryable", 503);
    }

    const claim = { memberId: member, commandId, digest, token, claimedAt: now };

    const release = store.releaseCommandClaim(false, member, commandId, digest, token, now);

    const replay = Effect.gen(function* () {
      const saved = receipt(yield* store.readCommand(member, commandId));

      if (Option.isNone(saved) || saved.value.outcome === "pending") return refusal("retryable", 503);

      if (saved.value.digest !== digest) return refusal("key_conflict", 409);

      return commandReply(saved.value.outcome === "applied", saved.value.message);
    });

    return yield* Effect.gen(function* () {
      const decision = yield* apply(claim);

      if (decision instanceof Response) return yield* Effect.as(release, decision);

      if (decision.applied === "claim_lost") return yield* Effect.andThen(release, replay);

      if (decision.applied) return commandReply(true, decision.message);

      const settled = yield* store.settleCommand({
        ...claim, outcome: "refused", reason: op, message: decision.message, eventId: "", result: "",
      });

      return settled ? commandReply(false, decision.message) : yield* replay;
    }).pipe(Effect.catchCause(cause => Effect.andThen(
      release, Effect.failCause(cause),
    )));
  });
}
