import { Snowflake } from "./discord-id.ts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { strictFields } from "./contract.ts";
import { defineAgentContract } from "./agent.ts";

export const ADMIN_PERMISSIONS = [
  "create_instant_invite", "kick_members", "ban_members", "manage_channels", "manage_guild", "add_reactions", "view_audit_log", "priority_speaker", "stream",
  "view_channel", "send_messages", "send_tts_messages", "manage_messages", "embed_links", "attach_files", "read_message_history", "mention_everyone", "use_external_emojis",
  "view_guild_insights", "connect", "speak", "mute_members", "deafen_members", "move_members", "use_vad", "change_nickname", "manage_nicknames", "manage_roles",
  "manage_webhooks", "manage_guild_expressions", "use_application_commands", "request_to_speak", "manage_events", "manage_threads", "create_public_threads",
  "create_private_threads", "use_external_stickers", "send_messages_in_threads", "use_embedded_activities", "moderate_members", "view_creator_monetization_analytics",
  "use_soundboard", "create_guild_expressions", "create_events", "use_external_sounds", "send_voice_messages", "set_voice_channel_status", "send_polls", "use_external_apps",
  "pin_messages", "bypass_slowmode", "view", "send", "history", "reactions", "embeds", "attachments",
] as const;

export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

const trimmed = (...checks: Parameters<typeof Schema.String.check>) => Schema.String.pipe(Schema.decodeTo(Schema.String.check(...checks), SchemaTransformation.trim()));

const Name = trimmed(Schema.isMinLength(1), Schema.isMaxLength(100));

const Level = Schema.Literals(["see", "interact", "hide", "reset"]);

const Permission = Schema.Literals(ADMIN_PERMISSIONS);

const Permissions = Schema.Array(Permission).check(Schema.isMaxLength(60));

const IdList = Schema.Array(Snowflake).check(Schema.isMinLength(1), Schema.isMaxLength(20), Schema.makeFilter(ids => new Set(ids).size === ids.length));

const Color = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffffff }));

const Position = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));

export const CHANNEL_KINDS = ["text", "announcement", "voice", "stage", "forum", "category"] as const;

const ChannelCreateInput = Schema.Struct({
  name: Name,
  type: Schema.Literals(CHANNEL_KINDS),
  parentId: Schema.optionalKey(Schema.NullOr(Snowflake)),
  access: Schema.optionalKey(Schema.Array(Schema.Struct({ roleId: Snowflake, level: Schema.Literals(["see", "interact", "hide"]) })).check(Schema.isMaxLength(20), Schema.makeFilter(access => new Set(access.map(entry => `${entry.level}:${entry.roleId}`)).size === access.length))),
});

const ChannelUpdateInput = Schema.Struct({
  name: Schema.optionalKey(Name),
  topic: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024))),
  channelId: Snowflake,
  parentId: Schema.optionalKey(Schema.NullOr(Snowflake)),
  position: Schema.optionalKey(Position),
}).check(Schema.makeFilter(value => value.name !== undefined || value.topic !== undefined || value.parentId !== undefined || value.position !== undefined));

const ChannelPermissionsSetInput = Schema.Struct({
  channelIds: IdList,
  targets: Schema.Array(Schema.Struct({ type: Schema.Literals(["role", "member"]), id: Snowflake })).check(Schema.isMinLength(1), Schema.isMaxLength(20), Schema.makeFilter(targets => new Set(targets.map(target => target.id)).size === targets.length)),
  allow: Schema.optionalKey(Permissions),
  deny: Schema.optionalKey(Permissions),
  reset: Schema.optionalKey(Permissions),
}).check(Schema.makeFilter(value => (value.allow?.length ?? 0) + (value.deny?.length ?? 0) + (value.reset?.length ?? 0) > 0));

const RoleUpdateInput = Schema.Struct({
  roleId: Snowflake,
  name: Schema.optionalKey(Name),
  color: Schema.optionalKey(Color),
  hoist: Schema.optionalKey(Schema.Boolean),
  mentionable: Schema.optionalKey(Schema.Boolean),
  add: Schema.optionalKey(Permissions),
  remove: Schema.optionalKey(Permissions),
}).check(Schema.makeFilter(value => Object.keys(value).length > 1));

const GuildSettingsInput = Schema.Struct({
  name: Schema.optionalKey(Name),
  description: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(120)))),
  systemChannelId: Schema.optionalKey(Schema.NullOr(Snowflake)),
  afkChannelId: Schema.optionalKey(Schema.NullOr(Snowflake)),
  verificationLevel: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 }))),
  defaultNotifications: Schema.optionalKey(Schema.Union([Schema.Literal(0), Schema.Literal(1)])),
}).check(Schema.makeFilter(value => Object.keys(value).length > 0));

const PinInput = Schema.Struct({ channelId: Snowflake, messageId: Snowflake, action: Schema.optionalKey(Schema.Literals(["pin", "unpin"])) });

const Verified = Schema.Union([
  Schema.Struct({ memberRecordCreated: Schema.Boolean, rosterRank: Schema.optionalKey(Schema.String), discordRolePending: Schema.Literal(true) }),
  Schema.Struct({ messageId: Schema.String, pinned: Schema.Boolean }),
  Schema.Struct({ exists: Schema.Literal(true), id: Schema.String, name: Schema.String, type: Schema.Finite, parentId: Schema.NullOr(Schema.String) }),
  Schema.Struct({ exists: Schema.Literal(true), id: Schema.String, name: Schema.String, parentId: Schema.NullOr(Schema.String) }),
  Schema.Struct({ exists: Schema.Literal(true), id: Schema.String, name: Schema.String, permissions: Schema.Array(Schema.String) }),
  Schema.Struct({ exists: Schema.Literal(false) }),
  Schema.Struct({ overwrites: Schema.Array(Schema.Struct({ channelId: Schema.String, targetId: Schema.String, allow: Schema.Array(Schema.String), deny: Schema.Array(Schema.String) })) }),
  Schema.Struct({ stillExists: Schema.Boolean }),
  Schema.Struct({ applied: Schema.Literal(true) }),
  Schema.Record(Schema.String, Schema.Never),
]);

export type AdminVerified = typeof Verified.Type;

const Change = Schema.Struct({ change: Schema.String, created: Schema.optionalKey(Schema.String), verified: Verified });

const ChangeDone = Schema.Struct({
  ok: Schema.Literal(true),
  changeId: Schema.String,
  changes: Schema.Array(Change),
  undo: Schema.Literals(["available: undo with this changeId", "not available"]),
  lost: Schema.optionalKey(Schema.String),
  undoNote: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.String),
});

export type AdminChangeDone = typeof ChangeDone.Type;

const StepFailed = Schema.Struct({
  ok: Schema.Literal(false),
  changeId: Schema.String,
  applied: Schema.Array(Change),
  failedStep: Schema.String,
  error: Schema.String,
  uncertain: Schema.optionalKey(Schema.Literal(true)),
  note: Schema.String,
});

const Refused = Schema.Struct({ ok: Schema.Literal(false), error: Schema.String, note: Schema.String });

const ChangeRefusal = Schema.Union([StepFailed, Refused]);

export type AdminChangeRefusal = typeof ChangeRefusal.Type;

export const AdminChangeResult = Schema.Union([ChangeDone, ChangeRefusal]);

const UndoDone = Schema.Struct({ ok: Schema.Literal(true), changeId: Schema.String, result: Schema.optionalKey(Schema.String), state: Schema.Literal("applied") });

const UndoNotApplied = Schema.Struct({ ok: Schema.Literal(false), changeId: Schema.String, result: Schema.optionalKey(Schema.String), state: Schema.String });

const UndoRefusal = Schema.Union([UndoNotApplied, Refused]);

export type AdminUndoDone = typeof UndoDone.Type;

export type AdminUndoRefusal = typeof UndoRefusal.Type;

export const AdminUndoResult = Schema.Union([UndoDone, UndoRefusal]);

const CHANGE_NOTE = " Officer-only. Applies at once through the change journal; the result is verified against Discord.";

const write = { readOnly: false, destructive: false, idempotent: false, openWorld: true } as const;

const loss = { ...write, destructive: true } as const;

const change = <const N extends string>(name: N, description: string) => ({ name, decodeOptions: strictFields, description: `${description}${CHANGE_NOTE}`, output: ChangeDone, failure: ChangeRefusal });

export const channelCreateContract = defineAgentContract({
  ...change("channel_create", "Create a channel or category. parentId is the category ID (omit for none). access sets role access with a level: see (view and read history), interact (see, send, react, attach, and join and speak in voice), or hide. A channel with no access list inherits the overwrites of its category, so every role that sees the category can see it. When the officer says who the channel is for ('for Members to read', 'staff only'), that is its audience. A rank name usually means that rank and the ranks above it (list_roles with rank). Read channel_permissions of the category first. If the category lets @everyone or another role in that the request leaves out, hide the channel from that role. @everyone has the server ID as its role ID (list_roles shows it as everyoneRoleId). A read-only channel: give the audience see, and deny send_messages for @everyone with channel_permissions_set. After the change, read channel_permissions of the new channel and say who can see it and who can post. Do not hide a channel when the officer did not say who it is for."),
  input: ChannelCreateInput,
  annotations: write,
});

export const channelUpdateContract = defineAgentContract({
  ...change("channel_update", "Update a channel or category by ID. Give one or more of name, topic, parentId and position. An empty topic clears it. A null parentId removes the category. Omitted fields stay unchanged. Each change has its own journal step."),
  input: ChannelUpdateInput,
  annotations: write,
});

export const pinMessageContract = defineAgentContract({
  ...change("pin_message", "Pin or unpin a message in a text channel. Give channelId, messageId and action (pin by default, or unpin). Get the IDs from read_channel_messages, read_channel_context or a Discord message link. A channel holds at most 50 pins. Undo reverses the change."),
  input: PinInput,
  annotations: write,
});

export const channelAccessContract = defineAgentContract({
  ...change("channel_access", "Set one access level for roles on channels: see, interact, hide, or reset (remove the role's overwrite). Other overwrites stay."),
  input: Schema.Struct({ channelIds: IdList, roleIds: IdList, level: Level }),
  annotations: write,
});

export const channelPermissionsSetContract = defineAgentContract({
  ...change("channel_permissions_set", "Set exact permission overwrites for roles or members on channels: allow some permissions, deny some, and reset some (remove the overwrite bit). Administrator cannot be set."),
  input: ChannelPermissionsSetInput,
  annotations: write,
});

export const roleCreateContract = defineAgentContract({
  ...change("role_create", "Create a role. permissions are extra permissions (Administrator is refused)."),
  input: Schema.Struct({ name: Name, color: Schema.optionalKey(Color), hoist: Schema.optionalKey(Schema.Boolean), mentionable: Schema.optionalKey(Schema.Boolean), permissions: Schema.optionalKey(Permissions) }),
  annotations: write,
});

export const roleUpdateContract = defineAgentContract({
  ...change("role_update", "Change a role by ID: name, color, hoist (show separately), mentionable, and permissions to add or remove. Administrator is refused."),
  input: RoleUpdateInput,
  annotations: write,
});

export const memberRolesContract = defineAgentContract({
  ...change("member_roles", "Give or remove one role for one member. A rank, duty, class or raid role is owned by the roster: the change is saved there, and Discord matches within minutes. Giving the Member role to a current Discord member with no roster record creates a basic Member record without needing a character or application. The Onyx and Amber crew roles are refused here: use set_member_crew. Administrator roles are refused."),
  input: Schema.Struct({ memberId: Snowflake, roleId: Snowflake, mode: Schema.Literals(["give", "remove"]) }),
  annotations: write,
});

export const memberNicknameContract = defineAgentContract({
  ...change("member_nickname", "Set a member's nickname (null clears it)."),
  input: Schema.Struct({ memberId: Snowflake, nickname: Schema.NullOr(Schema.String.check(Schema.isMaxLength(32))) }),
  annotations: write,
});

export const memberTimeoutContract = defineAgentContract({
  ...change("member_timeout", "Time out a member for a number of minutes (0 removes the timeout, at most 40320). The end time is fixed when the change starts."),
  input: Schema.Struct({ memberId: Snowflake, minutes: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 40320 })) }),
  annotations: write,
});

export const guildSettingsContract = defineAgentContract({
  ...change("guild_settings", "Change server settings: name, description, system channel ID, AFK channel ID, verification level (0 to 4), default notifications (0 all messages, 1 mentions only)."),
  input: GuildSettingsInput,
  annotations: write,
});

export const channelDeleteContract = defineAgentContract({
  ...change("channel_delete", "Delete a channel or category for good. It applies at once. The channel and its messages cannot be restored, and Undo cannot bring it back. Say what was lost. expectedName is the channel name exactly as you read it: the tool refuses if the live name is different, so a channel that someone renamed is not deleted by mistake."),
  input: Schema.Struct({ channelId: Snowflake, expectedName: Name }),
  annotations: loss,
});

export const roleDeleteContract = defineAgentContract({
  ...change("role_delete", "Delete a role for good. It applies at once. Members lose it. A rank, duty, crew, class or raid role of the roster cannot be deleted. expectedName is the role name exactly as you read it: the tool refuses if the live name is different."),
  input: Schema.Struct({ roleId: Snowflake, expectedName: Name }),
  annotations: loss,
});

export const memberKickContract = defineAgentContract({
  ...change("member_kick", "Kick a member. It applies at once. They can join again with an invite. Say what happened."),
  input: Schema.Struct({ memberId: Snowflake }),
  annotations: loss,
});

export const memberBanContract = defineAgentContract({
  ...change("member_ban", "Ban a member and delete their recent messages (deleteMessageSeconds, at most 604800). It applies at once. Say what happened."),
  input: Schema.Struct({ memberId: Snowflake, deleteMessageSeconds: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 604800 })).annotate({ default: 0 }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))) }),
  annotations: loss,
});

export const undoContract = defineAgentContract({
  name: "undo",
  decodeOptions: strictFields,
  description: "Undo an earlier Discord change of the bot by its change ID (from recent_admin_changes). It restores the old values while they are unchanged. Deletes, kicks and bans cannot be undone. Officer-only.",
  input: Schema.Struct({ changeId: Snowflake }),
  output: UndoDone,
  failure: UndoRefusal,
  annotations: write,
});
