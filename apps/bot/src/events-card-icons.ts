import type { DiscordFetch } from "@tiger/core/discord";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { EventRosterStore, type CardCharacterRow } from "./stores/event-roster-store.ts";
import type { AttendeeIcons, AttendeeSeats } from "./events-card.ts";

import type { GuildEvent } from "./events-domain.ts";
import { signupCharacter } from "./events-raid-record.ts";
import { classEmoji, guildEmojiSchema, type ClassEmoji } from "./seat-board-message.ts";
import { adminDiscord } from "./discord-admin-http.ts";
import { decoded } from "./discord-calls.ts";
import { recoverEffectWith } from "./background-failures.ts";

const CACHE_MS = 600_000;

interface CachedClassEmoji {
  readonly at: number;
  readonly emoji: ClassEmoji;
}

export class ClassEmojiCache extends Context.Service<ClassEmojiCache, Ref.Ref<CachedClassEmoji | null>>()(
  "@tiger/bot/ClassEmojiCache",
) {
  static readonly layer: Layer.Layer<ClassEmojiCache> = Layer.effect(ClassEmojiCache, Ref.make<CachedClassEmoji | null>(null));
}

export function createClassEmojiCache(): Ref.Ref<CachedClassEmoji | null> {
  return Ref.makeUnsafe<CachedClassEmoji | null>(null);
}

const decodeGuildEmojis = Schema.decodeUnknownSync(guildEmojiSchema);

type CardEmojiEnv = { readonly DISCORD_BOT_TOKEN: string; readonly DISCORD_GUILD_ID: string };

function guildClassEmoji(env: CardEmojiEnv, transport: DiscordFetch): Effect.Effect<ClassEmoji, never, ClassEmojiCache> {
  return Effect.gen(function* () {
    const cache = yield* ClassEmojiCache;
    const cached = yield* Ref.get(cache);

    if (cached !== null && Date.now() - cached.at < CACHE_MS) return cached.emoji;

    return yield* adminDiscord(env, transport, `/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/emojis`).pipe(
      Effect.flatMap(decoded(value => classEmoji(decodeGuildEmojis(value)))),
      Effect.tap(emoji => Ref.set(cache, { at: Date.now(), emoji })),
      Effect.catch(() => Effect.succeed<ClassEmoji>(new Map())),
    );
  });
}

const characterLabel = (row: { readonly first_name: string; readonly last_name: string }): string => `${row.first_name} ${row.last_name}`;

export type AttendeeNames = ReadonlyMap<string, string>;

export function withCharacterNames(event: GuildEvent, names: AttendeeNames): GuildEvent {
  return { ...event, attendees: event.attendees.map(attendee => ({ ...attendee, displayName: names.get(attendee.memberId) ?? attendee.displayName })) };
}

type CardCharacters = ReadonlyMap<string, CardCharacterRow>;

export type AttendeeDetailsResult = {
  readonly icons: AttendeeIcons;
  readonly seats: AttendeeSeats;
  readonly names: AttendeeNames;
};

export function readCardCharacters(event: GuildEvent): Effect.Effect<CardCharacters | null, never, EventRosterStore> {
  const attendees = event.attendees;
  const characters = new Map<string, CardCharacterRow>();

  if (attendees.length === 0) return Effect.succeed(characters);

  return Effect.gen(function* () {
    const memberIdsJson = JSON.stringify(attendees.map(attendee => attendee.memberId));
    const rows = yield* Effect.flatMap(EventRosterStore, store => store.listCardCharacters(event.id, memberIdsJson));

    for (const attendee of attendees) {
      const own = rows.filter(row => row.member_id === attendee.memberId);
      const id = signupCharacter(own, own[0]?.saved_id ?? null, attendee.optionId);
      const chosen = own.find(row => row.id === id);

      if (chosen !== undefined) characters.set(attendee.memberId, chosen);
    }

    return characters;
  }).pipe(program => recoverEffectWith("events_card_icons_recovery", "read_attendee_characters", () => null, program));
}

export function attendeeDetails(
  env: CardEmojiEnv,
  event: GuildEvent,
  transport: DiscordFetch,
  current?: CardCharacters | null,
): Effect.Effect<AttendeeDetailsResult, never, EventRosterStore | ClassEmojiCache> {
  const attendees = event.attendees;
  const icons = new Map<string, string>();
  const seats = new Map<string, "melee" | "ranged">();
  const names = new Map<string, string>();

  if (attendees.length === 0 || current === null) return Effect.succeed({ icons, seats, names });

  return Effect.gen(function* () {
    const characters = current === undefined ? yield* readCardCharacters(event) : current;

    if (!characters) return { icons, seats, names };
    const emoji = yield* guildClassEmoji(env, transport);

    for (const attendee of attendees) {
      const chosen = characters.get(attendee.memberId);

      if (!chosen) continue;
      names.set(attendee.memberId, characterLabel(chosen));
      const icon = [...emoji].find(([slug]) => slug === chosen.class.toLowerCase())?.[1];

      if (icon !== undefined) icons.set(attendee.memberId, icon);

      if (attendee.status === "confirmed" && attendee.optionId === "dps" && (chosen.role === "melee" || chosen.role === "ranged")) seats.set(attendee.memberId, chosen.role);
    }

    return { icons, seats, names };
  });
}

export interface RosterDetail {
  readonly class: string;
  readonly seat: "melee" | "ranged" | "";
  readonly group?: number;
  readonly character?: string;
}

export interface RosterEntry {
  readonly eventId: string;
  readonly memberId: string;
  readonly optionId: string;
}

export function rosterDetails(entries: readonly RosterEntry[]): Effect.Effect<ReadonlyMap<string, RosterDetail>, never, EventRosterStore> {
  const details = new Map<string, RosterDetail>();

  if (entries.length === 0) return Effect.succeed(details);

  return Effect.gen(function* () {
    const store = yield* EventRosterStore;
    const members = JSON.stringify([...new Set(entries.map(entry => entry.memberId))]);
    const events = JSON.stringify([...new Set(entries.map(entry => entry.eventId))]);

    const [characters, saved] = yield* Effect.all([
      store.listRosterCharacters(members),
      store.listRosterSavedSignups(events, members),
    ], { concurrency: "unbounded" });

    for (const entry of entries) {
      const own = characters.filter(row => row.member_id === entry.memberId);
      const signup = saved.find(row => row.event_id === entry.eventId && row.member_id === entry.memberId);
      const savedId = signup?.character_id ?? null;
      const assigned = signup?.assigned_role ? own.find(row => row.id === savedId) : undefined;

      const chosen = assigned && signup?.assigned_role ? { ...assigned, role: signup.assigned_role }
        : own.find(row => row.id === signupCharacter(own, savedId, entry.optionId));

      const group = signup?.raid_group == null ? {} : { group: signup.raid_group };

      if (chosen === undefined) {
        if ("group" in group) details.set(`${entry.eventId}\t${entry.memberId}`, { class: "", seat: "", ...group });
        continue;
      }

      const seat = entry.optionId === "dps" && (chosen.role === "melee" || chosen.role === "ranged") ? chosen.role : "";

      details.set(`${entry.eventId}\t${entry.memberId}`, { class: chosen.class.toLowerCase().replace(/[^a-z]/gu, "").slice(0, 20), seat, character: characterLabel(chosen), ...group });
    }

    return details;
  }).pipe(Effect.catch(() => Effect.succeed<ReadonlyMap<string, RosterDetail>>(new Map())));
}
