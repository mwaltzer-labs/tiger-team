const SIGNATURE_HEADER = "X-Signature-Ed25519";

const TIMESTAMP_HEADER = "X-Signature-Timestamp";

const PUBLIC_KEY_BYTES = 32;

const SIGNATURE_BYTES = 64;

export const DISCORD_SIGNATURE_WINDOW_SECONDS = 5 * 60;

export interface DiscordSignatureHeaders {
  get(name: string): string | null;
}

export interface DiscordSignatureInput {
  readonly rawBody: string;
  readonly headers: DiscordSignatureHeaders;
  readonly publicKey: string;
  readonly nowSeconds?: number;
}

function decodeHex(value: string, byteLength: number): Uint8Array<ArrayBuffer> | null {
  if (value.length !== byteLength * 2 || !/^[0-9a-fA-F]+$/u.test(value)) {
    return null;
  }

  const bytes = new Uint8Array(byteLength);

  for (let byte = 0; byte < byteLength; byte += 1) {
    const offset = byte * 2;
    bytes[byte] = Number.parseInt(value.slice(offset, offset + 2), 16);
  }

  return bytes;
}

function parseTimestamp(value: string): number | null {
  if (!/^\d+$/u.test(value)) {
    return null;
  }

  const timestamp = Number(value);

  return Number.isSafeInteger(timestamp) ? timestamp : null;
}

const encoder = new TextEncoder();

export async function verifyDiscordSignature(
  input: DiscordSignatureInput,
): Promise<boolean> {
  const signatureHeader = input.headers.get(SIGNATURE_HEADER);
  const timestampHeader = input.headers.get(TIMESTAMP_HEADER);

  if (signatureHeader === null || timestampHeader === null) {
    return false;
  }

  const signature = decodeHex(signatureHeader, SIGNATURE_BYTES);
  const publicKey = decodeHex(input.publicKey, PUBLIC_KEY_BYTES);
  const timestamp = parseTimestamp(timestampHeader);

  if (signature === null || publicKey === null || timestamp === null) {
    return false;
  }

  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);

  if (!Number.isSafeInteger(nowSeconds)) {
    return false;
  }

  if (Math.abs(nowSeconds - timestamp) > DISCORD_SIGNATURE_WINDOW_SECONDS) {
    return false;
  }

  const message = encoder.encode(`${timestampHeader}${input.rawBody}`);

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      publicKey,
      { name: "Ed25519" },
      false,
      ["verify"],
    );

    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      signature,
      message,
    );
  } catch {
    return false;
  }
}
