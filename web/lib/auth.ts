import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";

export const MAX_BODY_BYTES = 32 * 1024;
const MIN_TOKEN_LENGTH = 32; // `openssl rand -hex 32` gives 64 chars

const sha256 = (s: string) => createHash("sha256").update(s).digest();

/**
 * Constant-time token check. Hashing first makes both buffers 32 bytes, so length is not leaked.
 * Fails closed if DEVICE_TOKEN is missing or too short (misconfiguration).
 */
export function tokenOk(header: string | null, tag: string): boolean {
  const expected = process.env.DEVICE_TOKEN;
  if (!expected || expected.length < MIN_TOKEN_LENGTH) {
    console.error(`[${tag}] DEVICE_TOKEN missing or shorter than`, MIN_TOKEN_LENGTH, "chars — rejecting all requests");
    return false;
  }
  if (!header?.startsWith("Bearer ")) return false;
  const given = header.slice("Bearer ".length).trim();
  return timingSafeEqual(sha256(given), sha256(expected));
}

export const json = (status: number, body: object) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** Reads the body but stops as soon as it exceeds `limit` bytes (no unbounded buffering). */
export async function readLimited(request: Request, limit: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Shared front door for device endpoints: token → content-type → size → JSON parse.
 * Returns the parsed body, or a ready-made error Response.
 */
export async function readDeviceJson(
  request: Request,
  tag: string,
): Promise<{ ok: true; body: unknown } | { ok: false; res: Response }> {
  if (!tokenOk(request.headers.get("authorization"), tag)) {
    return { ok: false, res: json(401, { ok: false, error: "unauthorized" }) };
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return { ok: false, res: json(415, { ok: false, error: "content-type must be application/json" }) };
  }

  // cheap early reject from the header, then enforce the real size while reading
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return { ok: false, res: json(413, { ok: false, error: "payload too large" }) };
  const raw = await readLimited(request, MAX_BODY_BYTES);
  if (raw === null) return { ok: false, res: json(413, { ok: false, error: "payload too large" }) };

  try {
    return { ok: true, body: JSON.parse(raw) };
  } catch {
    return { ok: false, res: json(400, { ok: false, error: "invalid JSON" }) };
  }
}
