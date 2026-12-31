import * as Schema from "effect/Schema";
import { positiveInt, strictFields } from "@tiger/core/schema";

export const SHARED_GUILD_BANK_KEY = "qm:bank:guild";

const bankLabel = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(60), Schema.isPattern(/^[^\p{Cc}]+$/u));

const lockoutName = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120), Schema.isPattern(/^[^\p{Cc}]+$/u));

export const bankStockSchema = Schema.Struct({
  character: bankLabel,
  designated: Schema.Literal(true),
  source: Schema.optional(Schema.Literal("vault")),
  scanned_at: Schema.optional(positiveInt),
  reagents: Schema.Array(Schema.Struct({
    item_id: positiveInt,
    count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100000 })),
  })).check(
    Schema.isMaxLength(300),
    Schema.makeFilter(rows => rows.length === new Set(rows.map(row => row.item_id)).size),
  ),
});

export type BankStock = typeof bankStockSchema.Type;

export const parseBankStock = Schema.decodeUnknownOption(bankStockSchema, strictFields);

export const parseStoredBankStock = Schema.decodeUnknownOption(Schema.fromJsonString(bankStockSchema), strictFields);

export const lockoutSharingSchema = Schema.Struct({
  character_name: lockoutName,
  shared: Schema.Boolean,
  lockouts: Schema.Array(Schema.Struct({
    instance_name: lockoutName,
    lockout_id: Schema.Union([positiveInt, lockoutName]),
    reset_at: positiveInt,
    max_players: positiveInt.check(Schema.isLessThanOrEqualTo(100)),
    killed_bosses: Schema.Array(lockoutName).check(Schema.isMaxLength(100)),
  })).check(Schema.isMaxLength(100)),
});

export type LockoutSharing = typeof lockoutSharingSchema.Type;

export const parseLockoutSharing = Schema.decodeUnknownOption(lockoutSharingSchema, strictFields);

export const parseStoredLockoutSharing = Schema.decodeUnknownOption(Schema.fromJsonString(lockoutSharingSchema), strictFields);
