import { Base64Url } from "effect/encoding";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { decodeBase64UrlStrict, hmacSha256VerifyHex } from "./crypto.ts";
import { Snowflake } from "./discord-id.ts";
import { positiveInt, strictFields } from "./schema.ts";
import { signRequestHook } from "./request-hooks.ts";

export const runClaims = Schema.Struct({
  v: Schema.Literal(1),
  requester: Snowflake,
  guild: Snowflake,
  channel: Snowflake,
  dm: Schema.Boolean,
  run: Snowflake,
  exp: positiveInt,
});

const decodeRunClaimsSync = Schema.decodeUnknownSync(runClaims, strictFields);

const decodeRunClaimsOption = Schema.decodeUnknownOption(runClaims, strictFields);

export type RunClaims = typeof runClaims.Type;

export const RUN_TOKEN_SECONDS = 15 * 60;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function fromBase64UrlUtf8(text: string): string | null {
  const bytes = decodeBase64UrlStrict(text);

  if (bytes === null) return null;

  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}

export async function signRunToken(secret: string, claims: RunClaims): Promise<string> {
  const json = JSON.stringify(decodeRunClaimsSync(claims));

  return `${Base64Url.encode(json)}.${await signRequestHook(secret, String(claims.exp), json)}`;
}

export async function verifyRunToken(secret: string, token: string, nowMs: number): Promise<RunClaims | null> {
  const match = /^([A-Za-z0-9_-]{20,2048})\.([a-f0-9]{64})$/u.exec(token);

  if (match === null) return null;
  const json = fromBase64UrlUtf8(match[1] ?? "");

  if (json === null) return null;

  const claims = decodeRunClaimsOption((() => { try { return JSON.parse(json); } catch { return null; } })());

  if (Option.isNone(claims) || claims.value.exp * 1_000 <= nowMs) return null;

  return (await hmacSha256VerifyHex(secret, `${claims.value.exp}.${json}`, match[2] ?? "")) ? claims.value : null;
}
