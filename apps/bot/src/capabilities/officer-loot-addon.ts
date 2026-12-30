import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Chat } from "./chat-tool.ts";
import { INTERNAL_READ_ANNOTATIONS, defineContract, implement, Refusal, refuse, strictFields, type Operation } from "./contract.ts";
import { effectParameters, emptyParameters, jsonInputWithMessage, orderParameters, ownAction } from "./effect-parameters.ts";
import { LOOT_GEAR_OFFICER_ACCESS } from "./loot-access.ts";
import { NO_RAID, OFFICERS_ONLY, type OfficerCheck, RaidId, requireOfficer } from "./raid-common.ts";

const WRITE = { readOnly: false } as const;

const ADDON_ACTIONS = ["link", "unlink", "held"] as const;

const INVALID_ADDON_ACTION = "Give action link, unlink or held. Nothing was changed.";

const INVALID_ADDON_LINK = "Give no other arguments for link. Nothing was changed.";

const INVALID_ADDON_UNLINK = "Give no other arguments for unlink. Nothing was changed.";

const INVALID_ADDON_HELD = "Give no argument to list your held events, or raid (the raid id) to put them in that raid, with uploader (the code from the list) when two uploaders have held events. Nothing was changed.";

const UploaderId = Schema.String.check(Schema.isMaxCodePoints(64));

function manageLootAddonInvalidMessage(value: Schema.Json): string {
  return Match.value(ownAction(value)).pipe(
    Match.when("link", () => INVALID_ADDON_LINK),
    Match.when("unlink", () => INVALID_ADDON_UNLINK),
    Match.when("held", () => INVALID_ADDON_HELD),
    Match.orElse(() => INVALID_ADDON_ACTION),
  );
}

const ManageLootAddonInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal("link") }),
  Schema.Struct({ action: Schema.Literal("unlink") }),
  Schema.Struct({
    action: Schema.Literal("held"),
    raid: Schema.optionalKey(RaidId),
    uploader: Schema.optionalKey(UploaderId),
  }),
]);

const ManageLootAddonParameters = Schema.Struct({
  raid: Schema.optionalKey(RaidId),
  uploader: Schema.optionalKey(UploaderId),
  action: Schema.Literals(ADDON_ACTIONS),
});

const ManageLootAddonOutput = Schema.Union([
  Schema.Struct({ outcome: Schema.Literals(["sent", "listed"]), message: Schema.String }),
  Schema.Struct({ outcome: Schema.Literals(["unchanged", "unlinked"]), count: Schema.Int, message: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("assigned"), moved: Schema.Int, message: Schema.String }),
]);

export interface HeldRaid {
  readonly id: number;
  readonly label: string;
}

export type LinkCodeIssue =
  | { readonly outcome: "repeat"; readonly sent: boolean | null }
  | { readonly outcome: "ok"; readonly code: string }
  | { readonly outcome: "refused"; readonly text: string };

export interface LootAddonJobs extends OfficerCheck {
  readonly callKey: () => Operation<string>;
  readonly issueCode: (key: string) => Operation<LinkCodeIssue>;
  readonly sendCode: (code: string, key: string) => Operation<boolean | null>;
  readonly revoke: () => Operation<number>;
  readonly unlinked: (count: number) => string;
  readonly held: () => Operation<string>;
  readonly heldRaid: (id: number) => Operation<HeldRaid | null>;
  readonly moveHeld: (raid: HeldRaid, uploader: string | undefined) => Operation<{ readonly moved: number; readonly text: string }>;
}

export class LootAddon extends Context.Service<LootAddon, LootAddonJobs>()("tiger/capabilities/LootAddon") {}

const manageLootAddonContract = defineContract({
  name: "manage_loot_addon",
  description: "Link, unlink, or recover held loot addon uploads. Actions: link (DM one-time code), unlink (revoke devices), held (list held events, or assign with raid and optional uploader). Officers and GM.",
  access: LOOT_GEAR_OFFICER_ACCESS.manage_loot_addon,
  parameters: orderParameters(effectParameters(ManageLootAddonParameters, strictFields)),
  chat: { arguments: "required", invalid: manageLootAddonInvalidMessage } as const satisfies Chat,
  input: ManageLootAddonInput,
  decodeOptions: strictFields,
  output: ManageLootAddonOutput,
  failure: Refusal,
  annotations: WRITE,
});

export const manageLootAddonAction = implement(manageLootAddonContract, args => Effect.gen(function*() {
  const jobs = yield* LootAddon;

  yield* requireOfficer(jobs);

  return yield* Match.value(args).pipe(
    Match.discriminatorsExhaustive("action")({
      link: () => Effect.gen(function*() {
        const key = yield* jobs.callKey();
        const issued = yield* jobs.issueCode(key);

        if (issued.outcome === "refused") return yield* refuse(`${issued.text} Nothing was changed.`);

        const sent = issued.outcome === "repeat" ? issued.sent : yield* jobs.sendCode(issued.code, key);

        if (sent === null) return yield* refuse("I could not confirm delivery. Check your direct messages before you ask for another code.");

        if (!sent) return yield* refuse("I could not send you a direct message. Open your DMs from this server and ask again. The code was not shown.");

        return { outcome: "sent", message: "I sent the link code to you in a direct message. It works once for 10 minutes. Do not post it here." } as const;
      }),
      unlink: () => jobs.revoke().pipe(
        Effect.map(count => ({ outcome: count === 0 ? "unchanged" : "unlinked", count, message: jobs.unlinked(count) }) as const),
      ),
      held: current => Effect.gen(function*() {
        if (current.raid === undefined) return { outcome: "listed", message: yield* jobs.held() } as const;
        const raid = yield* jobs.heldRaid(current.raid);

        if (raid === null) return yield* refuse(NO_RAID);
        const result = yield* jobs.moveHeld(raid, current.uploader);

        return result.moved === 0 ? yield* refuse(result.text) : { outcome: "assigned", moved: result.moved, message: result.text } as const;
      }),
    }),
  );
}));

export const MY_ADDON_UPLOADS_INVALID_MESSAGE = "my_addon_uploads takes no arguments.";

const MyAddonUploadsFields = Schema.Record(Schema.String, Schema.Never);

const MyAddonUploadsInput = jsonInputWithMessage(MyAddonUploadsFields, MY_ADDON_UPLOADS_INVALID_MESSAGE);

const AgentOfficerDeviceSummary = Schema.Struct({
  state: Schema.Literals(["working", "stale", "no_uploads_yet", "not_used_yet"]),
  linkedAt: Schema.String,
  lastSeenAt: Schema.NullOr(Schema.String),
  lastUploadAt: Schema.NullOr(Schema.String),
  staleDays: Schema.NullOr(Schema.Int),
});

export const MyAddonUploadsOutput = Schema.Struct({
  status: Schema.Literals(["no_devices", "no_uploads_yet", "uploaded"]),
  lastUploadAt: Schema.NullOr(Schema.String),
  staleDays: Schema.NullOr(Schema.Int),
  heldCount: Schema.Int,
  totalActiveDevices: Schema.Int,
  truncated: Schema.Boolean,
  devices: Schema.Array(AgentOfficerDeviceSummary),
});

export type MyAddonUploadsOutput = typeof MyAddonUploadsOutput.Type;

export type OfficerUploadStatusRead =
  | { readonly status: "not_officer" }
  | {
      readonly status: "ok";
      readonly kind: "no_devices" | "no_uploads_yet" | "uploaded";
      readonly lastUploadAt: string | null;
      readonly staleDays: number | null;
      readonly heldCount: number;
      readonly totalActiveDevices: number;
      readonly truncated: boolean;
      readonly devices: readonly (typeof AgentOfficerDeviceSummary.Type)[];
    };

export class OfficerUploadStatusReads extends Context.Service<OfficerUploadStatusReads, {
  readonly read: () => Operation<OfficerUploadStatusRead>;
}>()("tiger/capabilities/OfficerUploadStatusReads") {}

export const myAddonUploadsContract = defineContract({
  name: "my_addon_uploads",
  description: "Check my Quartermaster uploads and held events.",
  access: LOOT_GEAR_OFFICER_ACCESS.my_addon_uploads,
  parameters: emptyParameters(),
  chat: { arguments: "required", json: "plain", invalid: MY_ADDON_UPLOADS_INVALID_MESSAGE } as const satisfies Chat,
  input: MyAddonUploadsInput,
  decodeOptions: strictFields,
  output: MyAddonUploadsOutput,
  failure: Refusal,
  annotations: INTERNAL_READ_ANNOTATIONS,
});

export const myAddonUploadsAction = implement(myAddonUploadsContract, () =>
  Effect.flatMap(OfficerUploadStatusReads, reads => reads.read()).pipe(
    Effect.flatMap(result =>
      result.status === "not_officer"
        ? Effect.fail(OFFICERS_ONLY)
        : Effect.succeed({
            status: result.kind,
            lastUploadAt: result.lastUploadAt,
            staleDays: result.staleDays,
            heldCount: result.heldCount,
            totalActiveDevices: result.totalActiveDevices,
            truncated: result.truncated,
            devices: result.devices,
          }),
    ),
  ));
