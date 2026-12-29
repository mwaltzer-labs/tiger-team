import { strictFields } from "@tiger/core/schema";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ATTENDED_STATUSES, Span } from "./attendance-spans.ts";

export type AddonJson = Schema.Json;

export const MAX_EVENTS = 500;

export const RAID_BEFORE_SECONDS = 1_800;

export const RAID_OVERTIME_SECONDS = 6 * 3_600;

export const sequenceSchema = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_000_000_000 }));

export const installIdSchema = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{16,64}$/u));

export const unixSchema = Schema.Int.check(Schema.isBetween({ minimum: 1_000_000_000, maximum: 4_000_000_000 }));

export const MAX_SCAN_OBSERVATIONS = 10;

const scanBodySchema = Schema.Struct({ observations: Schema.Array(Schema.Unknown).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_SCAN_OBSERVATIONS)) });

const decodeScanBody = Schema.decodeUnknownOption(scanBodySchema, strictFields);

export function parseScanBody(raw: AddonJson): readonly unknown[] | null {
  const parsed = decodeScanBody(raw);

  return Option.isSome(parsed) ? parsed.value.observations : null;
}

export function foldName(name: string): string {
  return name.trim().toLowerCase();
}

export interface CharacterRef {
  readonly id: number;
  readonly memberId: string;
  readonly main: boolean;
  readonly name: string;
}

export interface AttendanceDraft {
  readonly memberId: string;
  readonly characterId: number | null;
  readonly status: (typeof ATTENDED_STATUSES)[number] | "reserve_unused";
  readonly minutes: number;
  readonly spans: readonly Span[];
}

const fnvEncoder = new TextEncoder();

export function fnv1a32(text: string): number {
  let hash = 0x81_1c_9d_c5;

  for (const byte of fnvEncoder.encode(text)) hash = Math.imul(hash ^ byte, 0x01_00_01_93) >>> 0;

  return hash;
}
