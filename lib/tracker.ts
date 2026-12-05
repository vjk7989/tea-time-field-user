import "server-only";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { env } from "@/lib/env";

export const MAX_BODY = 64 * 1024;
const RPC_TIMEOUT_MS = 8000;

export const B64URL_43 = /^[A-Za-z0-9_-]{43}$/;

export const b64url = (b: Buffer): string => b.toString("base64url");

/** challenge = base64url(sha256(secret)); the secret is hashed as its 43-character text. */
export const challengeOf = (secret: string): string => b64url(createHash("sha256").update(secret, "utf8").digest());

export const newToken = (): string => b64url(randomBytes(32));

/** token_hash = lowercase hex HMAC-SHA256(FIELD_ASSIST_HASH_KEY, token). */
export function tokenHash(token: string, key: Buffer = Buffer.from(env().FIELD_ASSIST_HASH_KEY, "base64")): string {
  return createHmac("sha256", key).update(token, "utf8").digest("hex");
}

export const claimBody = z.object({ device_id: z.string().uuid(), secret: z.string().regex(B64URL_43) });

const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const iso = z.string().refine((v) => ISO_8601.test(v) && Number.isFinite(Date.parse(v)));
export const pingsBody = z.object({
  points: z
    .array(z.object({ lat: z.number(), lng: z.number(), accuracy: z.number(), recorded_at: iso }))
    .min(1)
    .max(50),
});

/** The token of an `Authorization: Bearer <token>` header, or null. */
export function bearerToken(req: Request): string | null {
  const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.get("authorization") ?? "");
  return m ? m[1]! : null;
}

/** Supabase client with the anon key and no session or cookies. */
export function anonClient(): SupabaseClient {
  const e = env();
  return createClient(e.SUPABASE_URL, e.SUPABASE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
}

export type Rpc = { data: unknown; error: { code?: string; message?: string } | null };

/** Calls an RPC with a timeout; a thrown fetch error is reported as an error result. */
export async function rpc(name: string, args: Record<string, unknown>): Promise<Rpc> {
  try {
    const r = await anonClient().rpc(name, args).abortSignal(AbortSignal.timeout(RPC_TIMEOUT_MS));
    return { data: r.data, error: r.error };
  } catch {
    return { data: null, error: { code: "fetch" } };
  }
}

export const json = (status: number, data: unknown, headers: Record<string, string> = {}): Response =>
  Response.json(data, { status, headers: { "cache-control": "no-store", ...headers } });

export const unavailable = (): Response => json(503, { error: "unavailable" }, { "retry-after": "5" });

/** Reads at most MAX_BODY bytes; null when the body is larger. */
export async function readCapped(req: Request): Promise<string | null> {
  const len = Number(req.headers.get("content-length"));
  if (Number.isFinite(len) && len > MAX_BODY) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Capped read, JSON parse and schema check. A Response on failure (413 or 400), else the parsed body. */
export async function parseBody<T>(req: Request, schema: z.ZodType<T>): Promise<T | Response> {
  const text = await readCapped(req);
  if (text === null) return json(413, { error: "too_large" });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return json(400, { error: "bad_input" });
  }
  const p = schema.safeParse(raw);
  return p.success ? p.data : json(400, { error: "bad_input" });
}
