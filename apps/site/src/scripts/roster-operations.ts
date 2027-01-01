import * as Schema from "effect/Schema";
import { eventOperation, okSchema } from "./event-operations.ts";
import { raidSchema, rosterSchema, seatSchema } from "./roster-model.ts";

const proposedSeatSchema = Schema.Struct({
  ...seatSchema.fields,
  role: Schema.Literals(["tank", "healer", "melee", "ranged"]),
});

export const assistantReplySchema = Schema.Struct({
  sections: Schema.optional(Schema.Json),
  card: Schema.optional(Schema.Literals(["RaidReadiness", "GroupComparison"])),
  reply: Schema.String,
  seats: Schema.optional(Schema.Array(proposedSeatSchema)),
});

export const listSchema = Schema.Struct({
  raids: Schema.Array(raidSchema),
  initial: Schema.optional(Schema.NullOr(Schema.Struct({ raidId: Schema.Finite, roster: rosterSchema }))),
});

const decodeOk = Schema.decodeUnknownOption(okSchema);

const decodeRosterList = Schema.decodeUnknownOption(listSchema);

const decodeRoster = Schema.decodeUnknownOption(rosterSchema);

const decodeAssistantReply = Schema.decodeUnknownOption(assistantReplySchema);

export const rosterOperations = {
  rosters: eventOperation("GET", "rosters", decodeRosterList, "roster"),
  rostersForEvent: (eventId: string) => eventOperation("GET", `rosters?eventId=${encodeURIComponent(eventId)}`, decodeRosterList, "roster"),
  roster: (id: number) => eventOperation("GET", `rosters/${id}`, decodeRoster, "roster"),
  saveRoster: (id: number) => eventOperation("POST", `rosters/${id}`, decodeOk, "roster"),
  askRoster: (id: number) => eventOperation("POST", `rosters/${id}/assistant`, decodeAssistantReply, "roster", 90_000),
} as const;
