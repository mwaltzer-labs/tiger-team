import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { looseStruct, nonNegativeInt, strictStruct } from "@tiger/core/schema";
import {
  DISCORD_BOOLEAN_OPTION_TYPE,
  DISCORD_CHANNEL_OPTION_TYPE,
  DISCORD_INTEGER_OPTION_TYPE,
  DISCORD_ROLE_OPTION_TYPE,
  DISCORD_STRING_OPTION_TYPE,
  DISCORD_SUBCOMMAND_GROUP_TYPE,
  DISCORD_SUBCOMMAND_TYPE,
  DISCORD_USER_OPTION_TYPE,
} from "./capabilities/command-types.ts";
import { Snowflake } from "./capabilities/discord-id.ts";
import { COMMAND_DEFINITIONS } from "./commands.ts";
import type { DiscordApplicationCommand, DiscordSubcommand, DiscordSubcommandGroup, PrimitiveOption } from "./capabilities/command-definition.ts";
import type { CommandComponentInput, CommandContext, CommandInput } from "./command-context.ts";

const user = looseStruct({ id: Snowflake });

const optionName = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,32}$/));

const primitiveOption = Schema.Union([
  strictStruct({ type: Schema.Literal(DISCORD_STRING_OPTION_TYPE), name: optionName, value: Schema.String.check(Schema.isMaxCodePoints(6_000)) }),
  strictStruct({ type: Schema.Literal(DISCORD_INTEGER_OPTION_TYPE), name: optionName, value: Schema.Int }),
  strictStruct({ type: Schema.Literal(DISCORD_BOOLEAN_OPTION_TYPE), name: optionName, value: Schema.Boolean }),
  strictStruct({ type: Schema.Literal(DISCORD_USER_OPTION_TYPE), name: optionName, value: Snowflake }),
  strictStruct({ type: Schema.Literal(DISCORD_CHANNEL_OPTION_TYPE), name: optionName, value: Snowflake }),
  strictStruct({ type: Schema.Literal(DISCORD_ROLE_OPTION_TYPE), name: optionName, value: Snowflake }),
]);

const subcommandOption = strictStruct({
  type: Schema.Literal(DISCORD_SUBCOMMAND_TYPE),
  name: optionName,
  options: Schema.optional(Schema.Array(primitiveOption).check(Schema.isMaxLength(25))),
});

const groupOption = strictStruct({
  type: Schema.Literal(DISCORD_SUBCOMMAND_GROUP_TYPE),
  name: optionName,
  options: Schema.Array(subcommandOption).check(Schema.isMinLength(1), Schema.isMaxLength(1)),
});

const interactionFields = {
  id: Snowflake,
  application_id: Snowflake,
  guild_id: Schema.optional(Snowflake),
  channel_id: Schema.optional(Snowflake),
  token: Schema.String.check(Schema.isMinLength(1)),
  member: Schema.optional(looseStruct({ user })),
  user: Schema.optional(user),
};

export const commandEnvelopeSchema = Schema.Struct({
  ...interactionFields,
  type: Schema.Literal(2),
  data: Schema.Struct({
    type: Schema.optional(Schema.Literals([1, 4])),
    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxCodePoints(32)),
    options: Schema.optional(Schema.Array(Schema.Union([primitiveOption, subcommandOption, groupOption])).check(Schema.isMaxLength(25))),
    resolved: Schema.optional(Schema.Struct({
      users: Schema.optional(Schema.Record(Snowflake, Schema.Struct({ id: Snowflake, username: Schema.String }))),
    })),
  }),
});

export const decodeCommandEnvelopeOption = Schema.decodeUnknownOption(commandEnvelopeSchema);

const modalField = Schema.Struct({ type: Schema.Literal(4), custom_id: optionName, value: Schema.String.check(Schema.isMaxCodePoints(4_000)) });

const modalSelect = Schema.Struct({ type: Schema.Literal(3), custom_id: optionName, values: Schema.Array(Schema.String.check(Schema.isMaxCodePoints(100))).check(Schema.isMaxLength(25)) });

const modalLabel = Schema.Struct({ type: Schema.Literal(18), component: Schema.Union([modalField, modalSelect]) });

const modalRow = Schema.Struct({ type: Schema.Literal(1), components: Schema.Array(modalField).check(Schema.isMaxLength(5)) });

export const commandComponentSchema = Schema.Struct({
  ...interactionFields,
  type: Schema.Literals([3, 5]),
  data: Schema.Struct({
    custom_id: Schema.String.check(Schema.isMaxCodePoints(100), Schema.isStartingWith("tiger-team:command:")),
    values: Schema.optional(Schema.Array(Schema.String.check(Schema.isMaxCodePoints(100))).check(Schema.isMaxLength(25))),
    components: Schema.optional(Schema.Array(Schema.Union([modalRow, modalLabel])).check(Schema.isMaxLength(5))),
  }),
  message: Schema.optional(Schema.Struct({
    id: Snowflake,
    flags: Schema.optional(nonNegativeInt),
    author: Schema.optional(Schema.Struct({ id: Snowflake })),
    embeds: Schema.optional(Schema.Array(Schema.Struct({
      title: Schema.optional(Schema.String.check(Schema.isMaxCodePoints(256))),
      description: Schema.optional(Schema.String.check(Schema.isMaxCodePoints(4_096))),
      fields: Schema.optional(Schema.Array(Schema.Struct({
        name: Schema.String.check(Schema.isMaxCodePoints(256)),
        value: Schema.String.check(Schema.isMaxCodePoints(1_024)),
      })).check(Schema.isMaxLength(25))),
    })).check(Schema.isMaxLength(10))),
  })),
});

export const decodeCommandComponentOption = Schema.decodeUnknownOption(commandComponentSchema);

export type CommandComponentMessage = (typeof commandComponentSchema.Type)["message"];

type DefinitionOption = PrimitiveOption | DiscordSubcommand | DiscordSubcommandGroup;

type SuppliedPrimitiveOption = typeof primitiveOption.Type;

type SuppliedOption = SuppliedPrimitiveOption | typeof subcommandOption.Type | typeof groupOption.Type;

function isDiscordBranchOption(option: DefinitionOption | SuppliedOption) {
  return option.type === DISCORD_SUBCOMMAND_TYPE || option.type === DISCORD_SUBCOMMAND_GROUP_TYPE;
}

type Envelope = typeof commandEnvelopeSchema.Type;

function validPrimitive(definition: PrimitiveOption, option: SuppliedPrimitiveOption): boolean {
  return Match.value(definition).pipe(
    Match.when({ type: DISCORD_STRING_OPTION_TYPE }, current =>
      option.type === DISCORD_STRING_OPTION_TYPE
      && (current.max_length === undefined || option.value.length <= current.max_length)
      && (current.choices === undefined || current.choices.some(choice => choice.value === option.value))),
    Match.when({ type: DISCORD_INTEGER_OPTION_TYPE }, current =>
      option.type === DISCORD_INTEGER_OPTION_TYPE
      && (current.min_value === undefined || option.value >= current.min_value)
      && (current.max_value === undefined || option.value <= current.max_value)),
    Match.whenOr(
      { type: DISCORD_BOOLEAN_OPTION_TYPE },
      { type: DISCORD_USER_OPTION_TYPE },
      { type: DISCORD_CHANNEL_OPTION_TYPE },
      { type: DISCORD_ROLE_OPTION_TYPE },
      current => option.type === current.type,
    ),
    Match.exhaustive,
  );
}

function normalizeCommand(envelope: Envelope, definition: DiscordApplicationCommand): CommandInput | null {
  const actorId = envelope.member?.user.id ?? envelope.user?.id;

  if (actorId === undefined || definition.name !== envelope.data.name) return null;

  const path = [definition.name];
  let expected: readonly DefinitionOption[] = definition.options ?? [];
  let supplied: readonly SuppliedOption[] = envelope.data.options ?? [];

  while (expected.some(isDiscordBranchOption)) {
    const selected = supplied[0];

    if (supplied.length !== 1 || selected === undefined || !isDiscordBranchOption(selected)) return null;

    const branch = expected.find(option => option.name === selected.name && option.type === selected.type);

    if (branch === undefined || !isDiscordBranchOption(branch)) return null;

    path.push(branch.name);
    expected = branch.options ?? [];
    supplied = selected.options ?? [];
  }

  const values = new Map<string, string | number | boolean>();

  for (const option of supplied) {
    if (isDiscordBranchOption(option) || values.has(option.name)) return null;

    const optionDefinition = expected.find(candidate => candidate.name === option.name);

    if (optionDefinition === undefined || isDiscordBranchOption(optionDefinition) || !validPrimitive(optionDefinition, option)) return null;

    values.set(option.name, option.value);
  }

  if (expected.some(option => !isDiscordBranchOption(option) && option.required && !values.has(option.name))) return null;

  return {
    id: envelope.id,
    actorId,
    token: envelope.token,
    channelId: envelope.channel_id ?? null,
    guildId: envelope.guild_id ?? null,
    name: definition.name,
    path,
    values,
    users: envelope.data.resolved?.users ?? {},
  };
}

export function commandDispatcher<Request = CommandContext>(handle: (input: CommandInput, request: Request) => Promise<Response>) {
  return async (envelope: Envelope, request: Request): Promise<Response | null> => {
    const definition = COMMAND_DEFINITIONS.find(candidate => candidate.name === envelope.data.name);
    const command = definition === undefined ? null : normalizeCommand(envelope, definition);

    return command === null ? null : handle(command, request);
  };
}

export function normalizeCommandComponent(envelope: typeof commandComponentSchema.Type): CommandComponentInput | null {
  const actorId = envelope.member?.user.id ?? envelope.user?.id;

  if (actorId === undefined) return null;

  const values = new Map<string, string>();
  const selected = new Map<string, readonly string[]>();
  const fields = (envelope.data.components ?? []).flatMap(row => row.type === 1 ? [...row.components] : [row.component]);

  for (const field of fields) {
    if (values.has(field.custom_id) || selected.has(field.custom_id)) return null;

    if (field.type === 4) values.set(field.custom_id, field.value);
    else selected.set(field.custom_id, field.values);
  }

  return {
    id: envelope.id,
    type: envelope.type,
    actorId,
    token: envelope.token,
    channelId: envelope.channel_id ?? null,
    guildId: envelope.guild_id ?? null,
    customId: envelope.data.custom_id,
    values,
    selectedValues: envelope.data.values ?? [],
    selected,
    messageId: envelope.message?.id ?? null,
    message: envelope.message,
  };
}
