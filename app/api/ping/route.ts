import { randomUUID } from "node:crypto";
import { z } from "zod";
import { clientIp, log, RateLimiter, verifyCsrf } from "@/lib/security";
import { createSupabase } from "@/lib/supabase/server";
import { UploadRejected, clockSkew, parseTzIso } from "@/lib/uploads";

export const dynamic = "force-dynamic";

const MAX_BODY = 16 * 1024; // 60 points are about 7 KB
const RPC_TIMEOUT_MS = 8000;
const perUser = new RateLimiter(6, 60_000);

const iso = z.string().refine((v) => Number.isFinite(parseTzIso(v)));
const body = z.object({
  points: z
    .array(
      z.object({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
        acc: z.number().min(0).max(10_000),
        t: iso,
      }),
    )
    .min(1)
    .max(60),
  client_now: iso,
});

// SQL P0001 message keys (006_pings.sql) to HTTP status. Unknown keys are a server fault.
const SQL_KEYS: Record<string, number> = { bad_input: 400, not_officer: 403 };

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { "cache-control": "no-store", ...headers } });

/** session_id claim of an access token that getUser() has already verified. */
function sessionIdOf(token: string | undefined): string {
  try {
    const p = JSON.parse(Buffer.from(token?.split(".")[1] ?? "", "base64url").toString("utf8")) as { session_id?: unknown };
    return typeof p.session_id === "string" ? p.session_id : "";
  } catch {
    return "";
  }
}

/** Reads at most MAX_BODY bytes; null when the body is larger. */
async function readCapped(req: Request): Promise<string | null> {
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

export async function POST(req: Request): Promise<Response> {
  const reqId = randomUUID();
  const t0 = Date.now();
  const done = (status: number, data: unknown, headers?: Record<string, string>, code?: string) => {
    if (status >= 400) log(status >= 500 ? "error" : "warn", "ping rejected", { reqId, route: "/api/ping", status, ms: Date.now() - t0, ...(code ? { code } : {}) });
    return json(status, data, headers);
  };

  const db = await createSupabase();
  const { data: auth, error: authError } = await db.auth.getUser();
  const user = auth.user;
  if (authError?.name === "AuthRetryableFetchError") return done(503, { error: "unavailable" }, { "retry-after": "5" });
  if (!user || user.app_metadata?.role !== "officer") return done(401, { error: "unauthorized" });

  const session = (await db.auth.getSession()).data.session;
  if (!verifyCsrf(req, sessionIdOf(session?.access_token))) return done(403, { error: "forbidden" });

  const rl = perUser.hit(user.id);
  if (!rl.ok) return done(429, { error: "rate_limited" }, { "retry-after": String(rl.retryAfter) });

  const text = await readCapped(req);
  if (text === null) return done(413, { error: "too_large" });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return done(400, { error: "bad_input" });
  }
  const parsed = body.safeParse(raw); // unknown keys (officer_id, device_id, source) are stripped
  if (!parsed.success) return done(400, { error: "bad_input" });

  let skew: number;
  try {
    skew = clockSkew(parsed.data.client_now, new Date());
  } catch (e) {
    if (e instanceof UploadRejected) return done(400, { error: "clock" });
    throw e;
  }
  const points = parsed.data.points.map((p) => ({ lat: p.lat, lng: p.lng, acc: p.acc, t: new Date(parseTzIso(p.t) + skew).toISOString() }));

  const { data, error } = await db.rpc("add_pings", { p_points: points }).abortSignal(AbortSignal.timeout(RPC_TIMEOUT_MS));
  if (error) {
    if (error.code === "P0001") {
      const status = SQL_KEYS[error.message];
      if (status) return done(status, { error: error.message }, undefined, error.message);
    } else if (error.code === "PGRST301" || error.code === "PGRST303") {
      return done(401, { error: "unauthorized" });
    }
    return done(503, { error: "unavailable" }, { "retry-after": "5" }, error.code || "rpc");
  }
  return json(200, data);
}
