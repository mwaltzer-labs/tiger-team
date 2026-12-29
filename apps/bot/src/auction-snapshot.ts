import { AuctionSnapshotError, type AuctionPrice, type Observation } from "./capabilities/auction.ts";
import { strictFields } from "./capabilities/contract.ts";
import { groupBy } from "effect/Array";
import * as Schema from "effect/Schema";
import { gzipSync, gunzipSync } from "node:zlib";
import { Buffer } from "node:buffer";

export interface AuctionBucket {
  get(key: string, options?: { range: { offset: number; length: number } }): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  put(key: string, value: Uint8Array): Promise<object | void>;
  list(options: { prefix: string; limit: number }): Promise<{ objects: { key: string; uploaded: Date }[] }>;
  delete(keys: string[]): Promise<void>;
}

const HOUR = 3_600_000;

const DAY = 24 * HOUR;

const MAX_UTC_MS = Date.UTC(9_999, 11, 31, 23, 59, 59, 999);

const MAX_HOUR_BUCKET = Math.floor(MAX_UTC_MS / HOUR);

const MAX_DAY_BUCKET = Math.floor(MAX_UTC_MS / DAY);

export const AUCTION_SNAPSHOT_PACKS = 16;

const PACKS = AUCTION_SNAPSHOT_PACKS;

const PARTS = 32;

const HEADER = (PARTS + 1) * 4;

const PREFIX = "auction/v1/";

interface StoredPrice extends AuctionPrice {
  item_id: number;
  updated_at: string;
  last_seen_at: string;
}

type CurrentTuple = [number, AuctionPrice["kind"], number, number, number, number, string, string];

type History = { hourly: Observation[]; daily: Observation[] };

const PositivePrice = Schema.Finite.check(Schema.isGreaterThan(0));

const NonNegativeCount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

const CurrentTupleSchema = Schema.Tuple([
  Schema.Int.check(Schema.isGreaterThan(0)),
  Schema.Literals(["commodity", "item"]),
  PositivePrice,
  PositivePrice,
  NonNegativeCount,
  NonNegativeCount,
  Schema.String,
  Schema.String,
]);

const decodeCurrentJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(CurrentTupleSchema)));

const HourlyObservationSchema = Schema.Tuple([
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_HOUR_BUCKET })),
  PositivePrice,
  PositivePrice,
  NonNegativeCount,
]);

const DailyObservationSchema = Schema.Tuple([
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_DAY_BUCKET })),
  PositivePrice,
  PositivePrice,
  NonNegativeCount,
]);

const HistorySchema = Schema.Struct({
  hourly: Schema.Array(HourlyObservationSchema),
  daily: Schema.Array(DailyObservationSchema),
});

const decodePartJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, HistorySchema)), strictFields);

async function bytes(bucket: AuctionBucket, key: string, range?: { offset: number; length: number }): Promise<Buffer> {
  let object: { arrayBuffer(): Promise<ArrayBuffer> } | null;

  try {
    object = await bucket.get(key, range && { range });
  } catch {
    throw new AuctionSnapshotError({ reason: "unavailable", key });
  }

  if (object === null) throw new AuctionSnapshotError({ reason: "missing", key });

  try {
    return Buffer.from(await object.arrayBuffer());
  } catch {
    throw new AuctionSnapshotError({ reason: "unavailable", key });
  }
}

function gunzipText(data: Buffer, key: string): string {
  try {
    return gunzipSync(data).toString("utf8");
  } catch {
    throw new AuctionSnapshotError({ reason: "corrupt", key });
  }
}

export async function snapshotCurrent(bucket: AuctionBucket, version: string): Promise<Map<number, StoredPrice>> {
  const key = version + "/current";
  const text = gunzipText(await bytes(bucket, key), key);
  let rows: readonly (typeof CurrentTupleSchema.Type)[];

  try {
    rows = decodeCurrentJson(text);
  } catch {
    throw new AuctionSnapshotError({ reason: "corrupt", key });
  }

  return new Map(rows.map(([item_id, kind, minPrice, medianPrice, quantity, listings, updated_at, last_seen_at]) => [item_id, { item_id, kind, minPrice, medianPrice, quantity, listings, updated_at, last_seen_at }]));
}

function bounds(header: Buffer, part: number, key: string) {
  if (header.length < HEADER) throw new AuctionSnapshotError({ reason: "corrupt", key });
  const offset = header.readUInt32LE(part * 4);
  const end = header.readUInt32LE((part + 1) * 4);

  if (offset < HEADER || end < offset) throw new AuctionSnapshotError({ reason: "corrupt", key });

  return { offset, length: end - offset };
}

function decodePart(data: Buffer, key: string): Map<string, History> {
  if (!data.length) return new Map();
  const text = gunzipText(data, key);
  let parsed: Record<string, typeof HistorySchema.Type>;

  try {
    parsed = decodePartJson(text);
  } catch {
    throw new AuctionSnapshotError({ reason: "corrupt", key });
  }

  const part = new Map<string, History>();

  for (const [id, history] of Object.entries(parsed)) {
    part.set(id, {
      hourly: history.hourly.map(([bucket, minimum, median, quantity]) => [bucket, minimum, median, quantity]),
      daily: history.daily.map(([bucket, minimum, median, quantity]) => [bucket, minimum, median, quantity]),
    });
  }

  return part;
}

export async function snapshotHistories(bucket: AuctionBucket, version: string, ids: readonly number[], granularity: keyof History) {
  const rows = new Map<number, Observation[]>();

  for (const [pack, members] of Object.entries(groupBy(ids, id => String(id % PACKS)))) {
    const key = version + "/" + pack;
    const header = await bytes(bucket, key, { offset: 0, length: HEADER });

    for (const [part, items] of Object.entries(groupBy(members, id => String(Math.floor(id / PACKS) % PARTS)))) {
      const range = bounds(header, Number(part), key);
      const payload = range.length ? await bytes(bucket, key, range) : Buffer.alloc(0);

      if (payload.length !== range.length) throw new AuctionSnapshotError({ reason: "corrupt", key });
      const histories = decodePart(payload, key);

      for (const id of items) rows.set(id, histories.get(String(id))?.[granularity] ?? []);
    }
  }

  return rows;
}

export async function snapshotHistory(bucket: AuctionBucket, version: string, id: number, granularity: keyof History): Promise<Observation[]> {
  return (await snapshotHistories(bucket, version, [id], granularity)).get(id) ?? [];
}

export async function stageAuctionSnapshot(bucket: AuctionBucket, previous: string | null, token: string, now: string, fresh: ReadonlySet<AuctionPrice["kind"]>, prices: ReadonlyMap<number, AuctionPrice>): Promise<string> {
  const time = Date.parse(now);
  const hour = Math.floor(time / HOUR);
  const day = Math.floor(hour / 24);
  const version = PREFIX + now + "/" + token;

  const rows = previous === null ? new Map<number, StoredPrice>() : await snapshotCurrent(bucket, previous);
  const changed = new Map<number, AuctionPrice>();

  for (const [id, price] of prices) {
    const old = rows.get(id);

    if (old?.kind === "commodity" && price.kind === "item" && !fresh.has("commodity")) continue;

    const priceChanged = !old || old.minPrice !== price.minPrice || old.medianPrice !== price.medianPrice || old.quantity !== price.quantity;

    if (priceChanged) changed.set(id, price);
    else if (old.kind === price.kind && old.listings === price.listings) continue;
    rows.set(id, {
      item_id: id, kind: price.kind, minPrice: price.minPrice, medianPrice: price.medianPrice,
      quantity: price.quantity, listings: price.listings, updated_at: priceChanged ? now : old.updated_at, last_seen_at: now,
    });
  }

  for (const [id, row] of rows) {
    if (fresh.has(row.kind) && !prices.has(id)) rows.delete(id);
  }

  const tuples: CurrentTuple[] = Array.from(rows.values(), row => [row.item_id, row.kind, row.minPrice, row.medianPrice, row.quantity, row.listings, row.updated_at, row.last_seen_at]);
  await bucket.put(version + "/current", gzipSync(JSON.stringify(tuples), { level: 1 }));

  for (let pack = 0; pack < PACKS; pack++) {
    const previousKey = previous === null ? null : previous + "/" + pack;
    const previousBytes = previousKey === null ? null : await bytes(bucket, previousKey);
    const header = Buffer.alloc(HEADER);
    const chunks: Buffer[] = [header];
    let offset = HEADER;
    const changes = Array.from({ length: PARTS }, () => new Map<number, AuctionPrice>());

    for (const [id, price] of changed) {
      if (id % PACKS === pack) changes[Math.floor(id / PACKS) % PARTS]?.set(id, price);
    }

    for (const [index, updates] of changes.entries()) {
      header.writeUInt32LE(offset, index * 4);
      let part = new Map<string, History>();

      if (previousBytes !== null && previousKey !== null) {
        const range = bounds(previousBytes, index, previousKey);

        if (range.offset + range.length > previousBytes.length) throw new AuctionSnapshotError({ reason: "corrupt", key: previousKey });
        part = decodePart(previousBytes.subarray(range.offset, range.offset + range.length), previousKey);
      }

      for (const [id, price] of updates) {
        const itemKey = String(id);
        let history = part.get(itemKey);

        if (history === undefined) {
          history = { hourly: [], daily: [] };
          part.set(itemKey, history);
        }

        history.hourly.push([hour, price.minPrice, price.medianPrice, price.quantity]);
        const last = history.daily.at(-1);

        if (last?.[0] === day) {
          last[1] = Math.min(last[1], price.minPrice);
          last[2] = price.medianPrice;
          last[3] = price.quantity;
        } else {
          history.daily.push([day, price.minPrice, price.medianPrice, price.quantity]);
        }
      }

      for (const [id, history] of part) {
        history.hourly = history.hourly.filter(point => point[0] >= time / HOUR - 14 * 24);
        history.daily = history.daily.filter(point => point[0] >= day - 90);

        if (!history.hourly.length && !history.daily.length) part.delete(id);
      }

      if (part.size) {
        const chunk = gzipSync(JSON.stringify(Object.fromEntries(part)), { level: 1 });
        chunks.push(chunk);
        offset += chunk.length;
      }
    }

    header.writeUInt32LE(offset, PARTS * 4);
    await bucket.put(version + "/" + pack, Buffer.concat(chunks));
  }

  return version;
}

export async function cleanAuctionSnapshots(bucket: AuctionBucket, active: string | null, now: string): Promise<void> {
  const page = await bucket.list({ prefix: PREFIX, limit: 150 });
  const cutoff = Date.parse(now) - 48 * HOUR;
  const keys = page.objects.filter(object => object.uploaded.getTime() < cutoff && !object.key.startsWith(active + "/")).slice(0, 128).map(object => object.key);

  if (keys.length) await bucket.delete(keys);
}
