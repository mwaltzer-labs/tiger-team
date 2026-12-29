import { classSpecs } from "@tiger/core/character-classes";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { nameIncludes } from "@tiger/core/name-fold";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import { looseStruct } from "@tiger/core/schema";
import { Snowflake } from "./capabilities/discord-id.ts";
import { mayInstallMember } from "./domain/addon-sync.ts";
import { specClassLabel, titleLabel } from "./labels.ts";
import { copyLine } from "./loot-records-ops.ts";
import { AddonSyncStore } from "./stores/addon-sync-store.ts";
import { recoverCauseWith } from "./background-failures.ts";
import { AutocompleteStore } from "./stores/autocomplete-store.ts";
import { D1Failed } from "./stores/d1.ts";
import { LootRecordsStore } from "./stores/loot-records-store.ts";
import { WorkOrderStore } from "./stores/work-order-store.ts";
import { workOrderRecipeRef } from "./stores/work-order-policy.ts";

export type AutocompleteStores = AutocompleteStore | LootRecordsStore | AddonSyncStore | WorkOrderStore;

interface SuppliedOption {
  readonly type: number;
  readonly name: string;
  readonly value?: string | number | boolean | undefined;
  readonly focused?: boolean | undefined;
  readonly options?: readonly SuppliedOption[] | undefined;
}

const suppliedOption: Schema.Codec<SuppliedOption> = Schema.suspend(() => Schema.Struct({
  type: Schema.Int,
  name: Schema.String.check(Schema.isMaxCodePoints(32)),
  value: Schema.optional(Schema.Union([Schema.String.check(Schema.isMaxCodePoints(6_000)), Schema.Finite, Schema.Boolean])),
  focused: Schema.optional(Schema.Boolean),
  options: Schema.optional(Schema.Array(suppliedOption).check(Schema.isMaxLength(25))),
}));

export const autocompleteSchema = Schema.Struct({
  id: Snowflake,
  type: Schema.Literal(4),
  application_id: Snowflake,
  guild_id: Schema.optional(Snowflake),
  member: Schema.optional(looseStruct({ user: looseStruct({ id: Snowflake }) })),
  user: Schema.optional(looseStruct({ id: Snowflake })),
  data: Schema.Struct({ name: Schema.String.check(Schema.isMaxCodePoints(32)), options: Schema.optional(Schema.Array(suppliedOption).check(Schema.isMaxLength(25))) }),
});

export const decodeAutocompleteOption = Schema.decodeUnknownOption(autocompleteSchema);

export interface Choice {
  readonly name: string;
  readonly value: string | number;
}

export interface AutocompleteRequest {
  readonly actorId: string;
  readonly path: readonly string[];
  readonly option: string;
  readonly query: string;
  readonly values: ReadonlyMap<string, string>;
}

const MAX_CHOICES = 25;

export function autocompleteRequest(envelope: typeof autocompleteSchema.Type): AutocompleteRequest | null {
  const actorId = envelope.member?.user.id ?? envelope.user?.id;

  if (actorId === undefined) return null;
  const path = [envelope.data.name];
  let options: readonly SuppliedOption[] = envelope.data.options ?? [];

  while (options.length === 1 && options[0]?.options !== undefined) {
    path.push(options[0].name);
    options = options[0].options;
  }

  const focused = options.find(option => option.focused === true);

  if (focused === undefined) return null;
  const values = new Map<string, string>();

  for (const option of options) {
    if (option !== focused && option.value !== undefined) values.set(option.name, String(option.value));
  }

  return { actorId, path, option: focused.name, query: String(focused.value ?? "").trim().toLowerCase(), values };
}

function matches(query: string, ...texts: readonly string[]): boolean {
  return query === "" || texts.some(text => nameIncludes(text, query));
}

function choice(name: string, value: string): Choice {
  return { name: name.slice(0, 100), value: value.slice(0, 100) };
}

function integerChoice(name: string, value: number): Choice {
  return { name: name.slice(0, 100), value };
}

const DAY = new Intl.DateTimeFormat("en-US", { timeZone: GUILD_TIME_ZONE, weekday: "short", month: "short", day: "numeric" });

const TIME = new Intl.DateTimeFormat("en-US", { timeZone: GUILD_TIME_ZONE, hour: "numeric", minute: "2-digit" });

export function raidChoiceLabel(startsAt: string, title: string, id?: number): string {
  const start = new Date(startsAt);

  return id === undefined
    ? `${DAY.format(start)} · ${TIME.format(start)} · ${title}`
    : `${DAY.format(start)} · ${TIME.format(start)} · #${id} ${title}`;
}

function raidChoices(request: AutocompleteRequest, now: string): Effect.Effect<Choice[], D1Failed, AutocompleteStore> {
  return Effect.gen(function* () {
    const officer = request.path[0] === "officer";
    const path = request.path.join(" ");
    const legendary = path === "loot legendary" || path === "officer loot legendary";

    if (
      legendary
      || path === "raid log"
      || path === "officer raid log"
      || path === "officer raid attendance"
      || path === "officer raid bench"
    ) {
      const past = yield* Effect.flatMap(AutocompleteStore, store => store.readPastRaids(now, officer ? request.actorId : ""));

      return past
        .flatMap(row => {
          if (legendary && (!Number.isSafeInteger(row.id) || row.id < 1)) return [];
          const label = raidChoiceLabel(row.starts_at, row.title, row.id);
          const item = legendary ? integerChoice(label, row.id) : choice(label, String(row.id));

          return matches(request.query, item.name) || (legendary && String(row.id).startsWith(request.query)) ? [item] : [];
        });
    }

    const from = officer ? new Date(Date.parse(now) - 14 * 86_400_000).toISOString() : now;
    const rows = yield* Effect.flatMap(AutocompleteStore, store => store.readUpcomingRaids(from, officer ? request.actorId : ""));

    return rows
      .map(row => choice(raidChoiceLabel(row.starts_at, row.held === 1 ? `${row.title} (held)` : row.title, row.id), String(row.id)))
      .filter(raid => matches(request.query, raid.name));
  });
}

function bossChoices(request: AutocompleteRequest): Effect.Effect<Choice[], D1Failed, AutocompleteStore> {
  return Effect.flatMap(AutocompleteStore, store => store.readBossNames()).pipe(
    Effect.map(rows => rows.flatMap(row => matches(request.query, row.boss) ? [choice(row.boss, row.boss)] : [])),
  );
}

function characterChoices(request: AutocompleteRequest): Effect.Effect<Choice[], D1Failed, AutocompleteStore> {
  return Effect.flatMap(AutocompleteStore, store => store.readMemberCharacters(request.actorId)).pipe(
    Effect.map(rows => rows.flatMap(row => matches(request.query, row.name)
      ? [choice(`${row.name} · ${specClassLabel(row.spec, row.class)}${row.is_main === 1 ? " · Main" : ""}`, row.name)]
      : [])),
  );
}

function pureSpecChoices(request: AutocompleteRequest): Choice[] {
  const specs = classSpecs(request.values.get("class") ?? "")
    .flatMap(spec => spec === "feral" ? ["feral (tank)", "feral (melee)"] : [spec]);

  return specs.flatMap(spec => matches(request.query, spec) ? [choice(titleLabel(spec).replace("(tank)", "(Tank)").replace("(melee)", "(Melee)"), spec)] : []);
}

function bisSpecChoices(request: AutocompleteRequest): Effect.Effect<Choice[], D1Failed, AutocompleteStore> {
  return Effect.flatMap(AutocompleteStore, store => store.readApprovedBisSpecs()).pipe(
    Effect.map(rows => rows.flatMap(row => matches(request.query, row.class, row.spec) ? [choice(specClassLabel(row.spec, row.class), `${row.class}:${row.spec}`)] : [])),
  );
}

function itemChoices(request: AutocompleteRequest): Effect.Effect<Choice[], D1Failed, AutocompleteStore> {
  const pattern = `%${request.query.replace(/[\\%_]/gu, "\\$&")}%`;

  return Effect.flatMap(AutocompleteStore, store => store.readBisItems(pattern)).pipe(
    Effect.map(rows => rows.map(row => choice(row.item_name, row.item_name))),
  );
}

function ahItemChoices(request: AutocompleteRequest): Effect.Effect<Choice[], D1Failed, AutocompleteStore> {
  const pattern = `%${request.query.replace(/[\\%_]/gu, "\\$&")}%`;

  return Effect.flatMap(AutocompleteStore, store => store.readAuctionItems(pattern)).pipe(
    Effect.map(rows => rows.map(row => choice(row.name, row.name))),
  );
}

function copyChoices(request: AutocompleteRequest): Effect.Effect<Choice[], D1Failed, LootRecordsStore> {
  const raid = Number(request.values.get("raid"));

  return Effect.flatMap(LootRecordsStore, store =>
    store.recentCopies({ member_id: request.actorId }, { raidId: Number.isSafeInteger(raid) ? raid : null, limit: 100 }),
  ).pipe(
    Effect.map(copies => (copies ?? []).flatMap(copy => matches(request.query, copyLine(copy)) ? [choice(copyLine(copy), copy.slotKey)] : [])),
  );
}

const COMMON_ZONES = [
  "America/New_York", "America/Chicago", "America/Denver", "America/Phoenix", "America/Los_Angeles",
  "America/Anchorage", "Pacific/Honolulu", "America/Toronto", "America/Halifax", "Europe/London",
  "Europe/Berlin", "Australia/Sydney",
];

function timezoneChoices(request: AutocompleteRequest): Choice[] {
  try {
    const query = request.query.replaceAll(" ", "_");
    const zones = [...new Set([...COMMON_ZONES, ...Intl.supportedValuesOf("timeZone")])];

    return zones.flatMap(zone => matches(query, zone) ? [choice(zone.replaceAll("_", " "), zone)] : []);
  } catch {
    return [];
  }
}

function recipeChoices(request: AutocompleteRequest, now: string): Effect.Effect<Choice[], D1Failed, AddonSyncStore | WorkOrderStore> {
  return Effect.gen(function* () {
    if (!(yield* mayInstallMember(request.actorId))) return [];

    const recipes = yield* Effect.flatMap(WorkOrderStore, store =>
      store.catalogRecipes(request.query, Math.floor(Date.parse(now) / 1000), MAX_CHOICES),
    );

    return recipes.flatMap(recipe => {
      const value = workOrderRecipeRef(recipe);
      const item = recipe.item_name === null || recipe.item_name === recipe.recipe_name ? "" : ` -> ${recipe.item_name}`;
      const name = `${recipe.recipe_name}${item} · ${recipe.profession}`;

      return value.length <= 100 ? [choice(name, value)] : [];
    });
  });
}

function reply(choices: readonly Choice[]): Response {
  return Response.json({ type: 8, data: { choices: choices.slice(0, MAX_CHOICES) } });
}

function pureSuggestions(request: AutocompleteRequest): Choice[] | null {
  return Match.value(request.option).pipe(
    Match.when("name", () => request.path.join(" ") === "me character set" ? null : []),
    Match.when("spec", () => request.path.join(" ") === "loot bis" ? null : pureSpecChoices(request)),
    Match.when("timezone", () => timezoneChoices(request)),
    Match.when("recipe", () => request.path.join(" ") === "craft order" ? null : []),
    Match.whenOr("raid", "boss", "character", "item", "copy", () => null),
    Match.orElse(() => []),
  );
}

function suggestions(request: AutocompleteRequest, now: string): Effect.Effect<Choice[], D1Failed, AutocompleteStores> {
  return Match.value(request.option).pipe(
    Match.when("raid", () => raidChoices(request, now)),
    Match.when("boss", () => bossChoices(request)),
    Match.when("character", () => characterChoices(request)),
    Match.when("name", () => characterChoices(request)),
    Match.when("spec", () => bisSpecChoices(request)),
    Match.when("item", () => request.path[0] === "ah" ? ahItemChoices(request) : itemChoices(request)),
    Match.when("copy", () => copyChoices(request)),
    Match.when("recipe", () => recipeChoices(request, now)),
    Match.orElse(() => Effect.succeed([])),
  );
}

const AUTOCOMPLETE_DEADLINE_MS = 2_000;

export function handleAutocomplete(
  envelope: typeof autocompleteSchema.Type,
  now: string,
): Effect.Effect<Response, never, AutocompleteStores> {
  const request = autocompleteRequest(envelope);

  if (request === null) return Effect.succeed(reply([]));
  const pure = pureSuggestions(request);

  if (pure !== null) return Effect.succeed(reply(pure));

  return recoverCauseWith(
    "autocomplete_recovery",
    "suggestions",
    (): Choice[] => [],
    suggestions(request, now).pipe(
      Effect.timeoutOption(Duration.millis(AUTOCOMPLETE_DEADLINE_MS)),
      Effect.map(Option.getOrElse((): Choice[] => [])),
    ),
  ).pipe(
    Effect.map(reply),
  );
}
