import type { DiscordFetch } from "@tiger/core/discord";
import * as Effect from "effect/Effect";
import { applicationDigest } from "./application-security.ts";
import { eventSessionCookie, loadEventActorWithRank, loadEventMember, type EventAccessEnv } from "./events-access.ts";
import { tryD1, type D1Failed } from "./stores/d1.ts";
import { EventAccessStore } from "./stores/event-access-store.ts";

export type Audience = "officer" | "member";

export type Visitor =
  | { readonly kind: "allowed"; readonly memberId: string; readonly session: string }
  | { readonly kind: "signed_out" }
  | { readonly kind: "denied" }
  | { readonly kind: "failed"; readonly response: Response };

export function addonVisitor(request: Request, env: EventAccessEnv, transport: DiscordFetch, now: string, audience: Audience, cookie: string): Effect.Effect<Visitor, D1Failed, EventAccessStore> {
  const token = eventSessionCookie(request);

  if (token === null) return Effect.succeed({ kind: "signed_out" });

  return Effect.gen(function* () {
    const tokenHash = yield* tryD1("addon-visitor.digest", () => applicationDigest(token));
    const access = yield* Effect.flatMap(EventAccessStore, store => store.readSessionAccess(tokenHash, now));

    if (access === null) return { kind: "signed_out" };

    if (audience === "member") {
      const member = yield* loadEventMember(env, transport, access.memberId);

      if (member instanceof Response) {
        return member.status === 403 ? { kind: "denied" } : { kind: "failed", response: member };
      }

      return access.activeMember ? { kind: "allowed", memberId: access.memberId, session: cookie } : { kind: "denied" };
    }

    const actor = yield* loadEventActorWithRank(env, transport, access.memberId, access.rank);

    if (actor instanceof Response) {
      return actor.status === 403 ? { kind: "denied" } : { kind: "failed", response: actor };
    }

    const maySync = access.activeMember && (access.rank === "gm" || access.rank === "officer");

    return actor.canManage && maySync ? { kind: "allowed", memberId: actor.memberId, session: cookie } : { kind: "denied" };
  });
}
