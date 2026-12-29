import { readStreamBytes } from "./bounded-stream.ts";
import { hmacSha256Hex, hmacSha256VerifyHex } from "./crypto.ts";

const utf8Encoder = new TextEncoder();

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export function signRequestHook(secret: string, timestamp: string, body: string): Promise<string> {
  return hmacSha256Hex(secret, `${timestamp}.${body}`);
}

export async function readRequestHook(request: Request, secret: string, now: string): Promise<string | null> {
  const timestamp = request.headers.get("x-hook-timestamp") ?? "";
  const signature = request.headers.get("x-hook-signature") ?? "";

  if (!/^\d{10}$/u.test(timestamp) || !/^[a-f0-9]{64}$/u.test(signature) || Math.abs(Date.parse(now) - Number(timestamp) * 1_000) > 300_000) return null;

  const bytes = await readStreamBytes(request.body, 32_768);

  if (bytes === null) return null;

  const prefix = utf8Encoder.encode(`${timestamp}.`);
  const data = new Uint8Array(prefix.length + bytes.byteLength);
  data.set(prefix);
  data.set(bytes, prefix.length);

  if (!await hmacSha256VerifyHex(secret, data, signature)) return null;

  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}
