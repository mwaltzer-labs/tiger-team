import * as Predicate from "effect/Predicate";

export function readCopy(raw: string | undefined): Readonly<Record<string, string>> {
  try {
    const parsed: unknown = JSON.parse(raw ?? "{}");

    if (!Predicate.isReadonlyObject(parsed)) return {};

    const pairs: [string, string][] = [];

    for (const [key, value] of Object.entries(parsed)) {
      if (!Predicate.isString(value)) return {};
      pairs.push([key, value]);
    }

    return Object.fromEntries(pairs);
  } catch {
    return {};
  }
}
