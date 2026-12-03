// T2.4c edge cases: POST /api/ping against the fake Supabase.
// Covers: 16 KiB body cap on both sides (bytes, not chars), a lying or junk Content-Length, chunked
// and endless streams, empty / non-JSON / non-object bodies, deep nesting, __proto__ keys,
// NaN/Infinity/strings/types in lat/lng/acc/t, 0/1/60/61 points, duplicate t, skew boundaries
// (exactly 12 h passes, > 12 h is rejected; 60 s tolerance), CSRF for another session, a revoked,
// demoted or deactivated officer, an admin, rate limit 6 vs 7, the window edge, per user not per IP,
// CSRF before the rate limit, concurrent requests, GoTrue and RPC timeouts/5xx -> 503 + Retry-After,
// and logs without coordinates, tokens or session ids.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFake, type Fake, type Row } from "./fake-supabase/handler.ts";

const ORIGIN = "https://field.example";
const CAP = 16 * 1024;

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: vi.fn(), cookies: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createSupabase: vi.fn() }));
vi.mock("@/lib/env", () => ({ env: () => ({ PUBLIC_ORIGIN: "https://field.example", CSRF_SECRET: Buffer.alloc(48, 9).toString("base64") }) }));

const route = await import("@/app/api/ping/route");
const { POST } = route;
const { createSupabase } = await import("@/lib/supabase/server");
const { csrfToken } = await import("@/lib/security");

let n = 0;
type Ctx = { fake: Fake; db: SupabaseClient; sid: string; uid: string; access: string };
type SetupOpts = { signedIn?: boolean; fetch?: (fake: Fake) => typeof fetch };

async function setup(role = "officer", opts: SetupOpts = {}): Promise<Ctx> {
  const fake = createFake({ anonKey: "k" });
  const email = `edge${++n}@users.field-assist.internal`;
  const u = fake.addUser({ email, password: "pw", role });
  const db = createClient("http://127.0.0.1:54329", "k", {
    global: { fetch: opts.fetch ? opts.fetch(fake) : fake.fetch },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  let sid = "";
  let access = "";
  if (opts.signedIn !== false) {
    const { data } = await db.auth.signInWithPassword({ email, password: "pw" });
    access = data.session!.access_token;
    sid = JSON.parse(Buffer.from(access.split(".")[1]!, "base64url").toString()).session_id;
  }
  vi.mocked(createSupabase).mockResolvedValue(db);
  fake.state.tables.attendance = [{ officer_id: u.id, work_started_at: "2026-03-01T04:00:00Z", work_ended_at: null }];
  fake.state.tables.profiles = [{ id: u.id, role, active: true }];
  return { fake, db, sid, uid: u.id, access };
}

const pt = (i = 0, extra: Record<string, unknown> = {}) => ({
  lat: 12.97,
  lng: 77.59,
  acc: 10,
  t: new Date(Date.now() - 600_000 + i * 60_000).toISOString(),
  ...extra,
});
const good = (extra: Record<string, unknown> = {}) => ({ points: [pt()], client_now: new Date().toISOString(), ...extra });
const hdrs = (c: Ctx, extra: Record<string, string> = {}) => ({ origin: ORIGIN, "content-type": "application/json", "x-csrf-token": csrfToken(c.sid), ...extra });

function call(c: Ctx, payload: unknown, headers: Record<string, string> = {}, raw?: string) {
  return POST(new Request(`${ORIGIN}/api/ping`, { method: "POST", headers: hdrs(c, headers), body: raw ?? JSON.stringify(payload) }));
}
function callStream(c: Ctx, stream: ReadableStream<Uint8Array>, headers: Record<string, string> = {}) {
  return POST(new Request(`${ORIGIN}/api/ping`, { method: "POST", headers: hdrs(c, headers), body: stream, duplex: "half" } as RequestInit));
}
const rpcCalls = (c: Ctx) => c.fake.calls.filter((x) => x.path.endsWith("/rpc/add_pings"));
const sentPoints = (c: Ctx) => (rpcCalls(c)[0]!.body as { p_points: Record<string, unknown>[] }).p_points;

/** A valid body padded (in an unknown, stripped key) to exactly `bytes` UTF-8 bytes. */
function padded(bytes: number, unit = "x"): string {
  const base = JSON.stringify({ ...good(), pad: "" });
  const room = bytes - Buffer.byteLength(base);
  const unitBytes = Buffer.byteLength(unit);
  const s = unit.repeat(Math.floor(room / unitBytes)) + "x".repeat(room % unitBytes);
  const out = JSON.stringify({ ...good(), pad: s });
  expect(Buffer.byteLength(out)).toBe(bytes);
  return out;
}

/** Splits `text` into `size`-byte chunks of a stream; `pulled` counts chunks handed out, `cancelled` records cancel(). */
function chunked(text: string | null, size = 512) {
  const bytes = text === null ? null : new TextEncoder().encode(text);
  const state = { pulled: 0, cancelled: false };
  let off = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(ctl) {
      state.pulled += 1;
      if (bytes === null) return ctl.enqueue(new Uint8Array(size).fill(0x20)); // endless whitespace
      if (off >= bytes.length) return ctl.close();
      ctl.enqueue(bytes.slice(off, off + size));
      off += size;
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("body cap (16 KiB)", () => {
  it("exactly 16384 bytes is accepted; 16385 is 413 with no RPC", async () => {
    const a = await setup();
    expect((await call(a, null, {}, padded(CAP))).status).toBe(200);
    const b = await setup();
    const res = await call(b, null, {}, padded(CAP + 1));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "too_large" });
    expect(rpcCalls(b)).toHaveLength(0);
  });

  it("the cap counts UTF-8 bytes, not characters", async () => {
    const c = await setup();
    const body = padded(CAP + 1, "é");
    expect(body.length).toBeLessThan(CAP);
    expect((await call(c, null, {}, body)).status).toBe(413);
  });

  it("an honest Content-Length of 16384 passes, 16385 is refused before reading", async () => {
    const a = await setup();
    expect((await call(a, null, { "content-length": String(CAP) }, padded(CAP))).status).toBe(200);
    const b = await setup();
    const { stream, state } = chunked(padded(CAP + 1));
    expect((await callStream(b, stream, { "content-length": String(CAP + 1) })).status).toBe(413);
    expect(state.pulled).toBeLessThanOrEqual(1); // header check, not a full read
  });

  it.each([
    ["too small", "100"],
    ["zero", "0"],
    ["negative", "-1"],
    ["not a number", "abc"],
  ])("a lying Content-Length (%s) does not lift the cap", async (_n, len) => {
    const c = await setup();
    const { stream } = chunked(padded(CAP + 1));
    const res = await callStream(c, stream, { "content-length": len });
    expect(res.status).toBe(413);
    expect(rpcCalls(c)).toHaveLength(0);
  });

  it("a valid body streamed in many small chunks (chunked transfer) is accepted at exactly 16384", async () => {
    const c = await setup();
    const { stream } = chunked(padded(CAP), 97);
    expect((await callStream(c, stream)).status).toBe(200);
  });

  it("chunked 16385 bytes is 413 with no RPC", async () => {
    const c = await setup();
    const { stream } = chunked(padded(CAP + 1), 97);
    expect((await callStream(c, stream)).status).toBe(413);
    expect(rpcCalls(c)).toHaveLength(0);
  });

  it("an endless stream is cut off at the cap instead of hanging", async () => {
    const c = await setup();
    const { stream, state } = chunked(null, 1024);
    expect((await callStream(c, stream)).status).toBe(413);
    expect(state.pulled).toBeLessThanOrEqual(CAP / 1024 + 2);
    expect(state.cancelled).toBe(true);
  });

  it("a Content-Length that refuses before reading still answers JSON with no-store", async () => {
    const c = await setup();
    const res = await call(c, null, { "content-length": "999999999" }, "{}");
    expect(res.status).toBe(413);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
  });
});

describe("body shape", () => {
  it.each([
    ["empty body", ""],
    ["whitespace", "   \n"],
    ["not JSON", "lat=12&lng=77"],
    ["JSON null", "null"],
    ["JSON number", "42"],
    ["JSON string", '"points"'],
    ["JSON true", "true"],
    ["JSON array", JSON.stringify([good()])],
    ["NaN literal", `{"points":[{"lat":NaN,"lng":77.5,"acc":10,"t":"${new Date().toISOString()}"}],"client_now":"${new Date().toISOString()}"}`],
    ["Infinity literal", `{"points":[{"lat":12.9,"lng":Infinity,"acc":10,"t":"${new Date().toISOString()}"}],"client_now":"${new Date().toISOString()}"}`],
    ["trailing garbage", `${JSON.stringify(good())}x`],
    ["BOM prefix", `﻿${JSON.stringify(good())}`],
    ["unterminated deep nesting", "[".repeat(CAP - 10)],
  ])("%s: 400 bad_input, no RPC", async (_n, raw) => {
    const c = await setup();
    const res = await call(c, null, {}, raw);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_input" });
    expect(rpcCalls(c)).toHaveLength(0);
  });

  it("no body at all: 400", async () => {
    const c = await setup();
    const res = await POST(new Request(`${ORIGIN}/api/ping`, { method: "POST", headers: hdrs(c) }));
    expect(res.status).toBe(400);
  });

  it("deep but valid nesting in an unknown key is stripped and does not crash", async () => {
    const c = await setup();
    const depth = 5000;
    const base = JSON.stringify(good());
    const raw = `${base.slice(0, -1)},"deep":${"[".repeat(depth)}${"]".repeat(depth)}}`;
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(CAP);
    const res = await call(c, null, {}, raw);
    expect(res.status).toBe(200);
    expect(Object.keys(rpcCalls(c)[0]!.body as object)).toEqual(["p_points"]);
  });

  it("deep nesting inside points is 400, not 500", async () => {
    const c = await setup();
    const raw = `{"client_now":"${new Date().toISOString()}","points":${"[".repeat(4000)}${"]".repeat(4000)}}`;
    expect((await call(c, null, {}, raw)).status).toBe(400);
  });

  it("points and client_now hidden under a top-level __proto__ are not picked up", async () => {
    const c = await setup();
    const raw = `{"__proto__":${JSON.stringify(good())}}`;
    expect((await call(c, null, {}, raw)).status).toBe(400);
    expect(rpcCalls(c)).toHaveLength(0);
    expect(({} as Record<string, unknown>).points).toBeUndefined();
  });

  it("a point whose fields come from __proto__ is rejected", async () => {
    const c = await setup();
    const t = new Date().toISOString();
    const raw = `{"client_now":"${t}","points":[{"lat":12.9,"lng":77.5,"__proto__":{"acc":10,"t":"${t}"}}]}`;
    expect((await call(c, null, {}, raw)).status).toBe(400);
  });

  it("__proto__ / constructor keys are stripped, forwarded points carry only lat/lng/acc/t, no pollution", async () => {
    const c = await setup();
    const t = pt().t;
    const raw = `{"client_now":"${new Date().toISOString()}","constructor":{"prototype":{"polluted":1}},"__proto__":{"polluted":1},"points":[{"lat":12.9,"lng":77.5,"acc":10,"t":"${t}","__proto__":{"officer_id":"x"}}]}`;
    const res = await call(c, null, {}, raw);
    expect(res.status).toBe(200);
    expect(Object.keys(sentPoints(c)[0]!).sort()).toEqual(["acc", "lat", "lng", "t"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(c.fake.state.tables.location_pings?.[0]).toMatchObject({ officer_id: c.uid });
  });
});

describe("point values", () => {
  it.each([
    ["lat 1e999 (Infinity after parse)", { lat: "__INF__" }],
    ["acc -1e999", { acc: "__NINF__" }],
    ["lat string", { lat: "12.97" }],
    ["lng string", { lng: "77.59" }],
    ["acc string", { acc: "10" }],
    ["lat boolean", { lat: true }],
    ["lng array", { lng: [77.59] }],
    ["acc object", { acc: { v: 10 } }],
    ["t epoch number", { t: Date.now() }],
    ["t empty string", { t: "" }],
    ["t impossible date", { t: "2026-02-30T10:00:00Z" }],
    ["t date only", { t: "2026-03-01" }],
    ["lat 90.0000001", { lat: 90.0000001 }],
    ["lng 180.0000001", { lng: 180.0000001 }],
    ["acc 10000.001", { acc: 10_000.001 }],
    ["acc -0.0001", { acc: -0.0001 }],
  ])("%s: 400", async (_n, extra) => {
    const c = await setup();
    const raw = JSON.stringify(good({ points: [pt(0, extra)] })).replace('"__INF__"', "1e999").replace('"__NINF__"', "-1e999");
    const res = await call(c, null, {}, raw);
    expect(res.status).toBe(400);
    expect(rpcCalls(c)).toHaveLength(0);
  });

  it.each([
    ["client_now number", Date.now()],
    ["client_now null", null],
    ["client_now empty", ""],
    ["client_now no offset", "2026-03-01T10:00:00"],
  ])("%s: 400", async (_n, cn) => {
    const c = await setup();
    expect((await call(c, good({ client_now: cn }))).status).toBe(400);
  });

  it.each([
    [0, 400],
    [1, 200],
    [60, 200],
    [61, 400],
    [100, 400],
  ])("%i points: %i", async (count, status) => {
    const c = await setup();
    const points = Array.from({ length: count }, (_, i) => pt(i % 10, { t: new Date(Date.now() - 3600_000 + i * 1000).toISOString() }));
    expect((await call(c, good({ points }))).status).toBe(status);
    expect(rpcCalls(c)).toHaveLength(status === 200 ? 1 : 0);
  });

  it("points: null / object / string: 400", async () => {
    for (const points of [null, {}, "[]"]) {
      const c = await setup();
      expect((await call(c, good({ points }))).status).toBe(400);
    }
  });

  it("acc 0 and boundary coordinates pass zod; the SQL decides (acc < 0.01 rejected there)", async () => {
    const c = await setup();
    const res = await call(c, good({ points: [pt(0, { acc: 0, lat: -0, lng: 0 })] }));
    expect(res.status).toBe(200);
    expect(sentPoints(c)[0]).toMatchObject({ acc: 0 });
  });

  it("duplicate t values are forwarded as-is (dedupe is the SQL's job) and the result passes through", async () => {
    const c = await setup();
    const p = pt();
    const same = { ...p, t: p.t.replace("Z", "+00:00") };
    c.fake.rpc("add_pings", (args) => ({ accepted: 1, rejected: (args.p_points as unknown[]).length - 1, tracking: true }));
    const res = await call(c, good({ points: [p, p, same] }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 1, rejected: 2, tracking: true });
    expect(new Set(sentPoints(c).map((x) => x.t)).size).toBe(1); // all normalised to one ISO instant
  });

  it("t with a +05:30 offset is converted to the same instant in UTC", async () => {
    const c = await setup();
    const at = Date.now() - 120_000;
    const ist = new Date(at + 5.5 * 3600_000).toISOString().replace("Z", "+05:30");
    await call(c, good({ points: [pt(0, { t: ist })] }));
    expect(Date.parse(sentPoints(c)[0]!.t as string)).toBe(at);
    expect(sentPoints(c)[0]!.t).toMatch(/Z$/);
  });
});

describe("clock skew boundaries (server Date frozen)", () => {
  const frozen = () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now();
    vi.setSystemTime(now);
    return now;
  };

  it.each([
    ["client exactly 12 h ahead", 12 * 3600_000, 200],
    ["client exactly 12 h behind", -12 * 3600_000, 200],
    ["client 12 h + 1 ms ahead", 12 * 3600_000 + 1, 400],
    ["client 12 h + 1 ms behind", -(12 * 3600_000 + 1), 400],
  ])("%s: %i", async (_n, delta, status) => {
    const now = frozen();
    const c = await setup();
    const res = await call(c, { points: [pt()], client_now: new Date(now + delta).toISOString() });
    expect(res.status).toBe(status);
    if (status === 400) expect(await res.json()).toEqual({ error: "clock" });
  });

  it("60 s of skew is tolerated (times untouched); 60.001 s shifts every point by the skew", async () => {
    const now = frozen();
    const t = new Date(now - 300_000).toISOString();
    const a = await setup();
    await call(a, { points: [pt(0, { t })], client_now: new Date(now + 60_000).toISOString() });
    expect(sentPoints(a)[0]!.t).toBe(t);
    const b = await setup();
    await call(b, { points: [pt(0, { t }), pt(0, { t: new Date(now - 200_000).toISOString() })], client_now: new Date(now + 60_001).toISOString() });
    expect(sentPoints(b).map((p) => Date.parse(p.t as string))).toEqual([now - 300_000 - 60_001, now - 200_000 - 60_001]);
  });
});

describe("auth and CSRF", () => {
  it("a CSRF token minted for another user's session_id: 403, no RPC", async () => {
    const victim = await setup();
    const other = await setup();
    vi.mocked(createSupabase).mockResolvedValue(victim.db);
    const res = await call(victim, good(), { "x-csrf-token": csrfToken(other.sid) });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
    expect(rpcCalls(victim)).toHaveLength(0);
  });

  it("a CSRF token for the user id instead of the session id: 403", async () => {
    const c = await setup();
    expect((await call(c, good(), { "x-csrf-token": csrfToken(c.uid) })).status).toBe(403);
  });

  it("a truncated, re-cased or padded token: 403", async () => {
    const c = await setup();
    const tok = csrfToken(c.sid);
    // (Leading/trailing spaces are trimmed by Headers itself, so they are not a distinct case.)
    for (const bad of [tok.slice(0, -1), tok.toUpperCase() === tok ? tok.toLowerCase() : tok.toUpperCase(), `${tok}=`, `${tok} ${tok}`]) {
      expect((await call(c, good(), { "x-csrf-token": bad })).status).toBe(403);
    }
  });

  it("session revoked mid-shift (signed out elsewhere): 401, no RPC", async () => {
    const c = await setup();
    delete (c.fake.state.sessions as Record<string, unknown>)[c.sid];
    const res = await call(c, good());
    expect(res.status).toBe(401);
    expect(rpcCalls(c)).toHaveLength(0);
  });

  it("officer demoted to admin mid-session: 401", async () => {
    const c = await setup();
    c.fake.state.users.find((u) => u.id === c.uid)!.app_metadata.role = "admin";
    expect((await call(c, good())).status).toBe(401);
  });

  it("officer deactivated mid-session: the SQL's not_officer becomes 403 and nothing is stored", async () => {
    const c = await setup();
    // 006_pings.sql: add_pings raises not_officer unless is_active_officer(); mirror that here.
    c.fake.rpc("add_pings", (_args, { user }) => {
      const prof = (c.fake.state.tables.profiles ?? []).find((r: Row) => r.id === user?.id);
      if (!prof?.active) throw new Error("not_officer");
      return { accepted: 1, rejected: 0, tracking: true };
    });
    expect((await call(c, good())).status).toBe(200);
    c.fake.state.tables.profiles![0]!.active = false;
    const res = await call(c, good());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "not_officer" });
  });

  it("an admin with a valid CSRF token for its own session: 401, no RPC", async () => {
    const c = await setup("admin");
    const res = await call(c, good());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(rpcCalls(c)).toHaveLength(0);
  });

  it("a user with no role at all: 401", async () => {
    const c = await setup("");
    expect((await call(c, good())).status).toBe(401);
  });
});

describe("rate limit (6 / min per user)", () => {
  it("6 pass, the 7th is 429 with a Retry-After of 1..60 s; it reopens once the window slides", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    vi.setSystemTime(start);
    const c = await setup();
    for (let i = 0; i < 6; i++) expect((await call(c, good())).status).toBe(200);
    const r7 = await call(c, good());
    expect(r7.status).toBe(429);
    expect(await r7.json()).toEqual({ error: "rate_limited" });
    const ra = Number(r7.headers.get("retry-after"));
    expect(Number.isInteger(ra)).toBe(true);
    expect(ra).toBeGreaterThanOrEqual(1);
    expect(ra).toBeLessThanOrEqual(60);
    vi.setSystemTime(start + 59_999);
    expect((await call(c, good())).status).toBe(429);
    vi.setSystemTime(start + 60_001);
    expect((await call(c, good())).status).toBe(200);
    expect(rpcCalls(c)).toHaveLength(7);
  });

  it("per user, not per IP: rotating X-Forwarded-For does not reset it; two users on one IP each get 6", async () => {
    const a = await setup();
    for (let i = 0; i < 6; i++) expect((await call(a, good(), { "x-forwarded-for": `10.0.0.${i}` })).status).toBe(200);
    expect((await call(a, good(), { "x-forwarded-for": "10.9.9.9" })).status).toBe(429);
    const b = await setup();
    for (let i = 0; i < 6; i++) expect((await call(b, good(), { "x-forwarded-for": "10.0.0.1" })).status).toBe(200);
  });

  it("forged requests (bad CSRF) do not use up the officer's budget", async () => {
    const c = await setup();
    for (let i = 0; i < 10; i++) expect((await call(c, good(), { "x-csrf-token": "forged" })).status).toBe(403);
    for (let i = 0; i < 6; i++) expect((await call(c, good())).status).toBe(200);
  });

  it("concurrent posts from two tabs: exactly 6 of 10 succeed, 4 are 429", async () => {
    const c = await setup();
    const res = await Promise.all(Array.from({ length: 10 }, (_, i) => call(c, good({ points: [pt(i)] }))));
    const codes = res.map((r) => r.status).sort();
    expect(codes.filter((s) => s === 200)).toHaveLength(6);
    expect(codes.filter((s) => s === 429)).toHaveLength(4);
    expect(rpcCalls(c)).toHaveLength(6);
  });

  it("two tabs sending the same batch at once: both answered 200 with the RPC result", async () => {
    const c = await setup();
    const body = good();
    const [r1, r2] = await Promise.all([call(c, body), call(c, body)]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect(rpcCalls(c)).toHaveLength(2);
  });
});

describe("upstream failures -> 503 + Retry-After", () => {
  const expect503 = async (res: Response) => {
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "unavailable" });
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  };

  it("GoTrue times out on getUser: 503, not 401", async () => {
    const c = await setup();
    c.fake.failNext("/auth/v1/user", { timeout: true });
    await expect503(await call(c, good()));
    expect(rpcCalls(c)).toHaveLength(0);
  });

  it.each([500, 502, 504])("RPC answers HTTP %i: 503", async (status) => {
    const c = await setup();
    c.fake.failNext("/rest/v1/rpc/add_pings", { status });
    await expect503(await call(c, good()));
  });

  it("RPC hangs: the route gives up with 503 after its own timeout instead of hanging", { timeout: 20_000 }, async () => {
    // Test-side fetch that honours AbortSignal (the fake ignores it).
    const c = await setup("officer", {
      fetch: (fake) => (input, init) =>
        new URL(String(input instanceof Request ? input.url : input)).pathname.endsWith("/rpc/add_pings")
          ? new Promise<Response>((_, reject) => {
              const s = init?.signal ?? (input instanceof Request ? input.signal : undefined);
              s?.addEventListener("abort", () => reject(s.reason));
            })
          : fake.fetch(input, init),
    });
    const t0 = Date.now();
    await expect503(await call(c, good()));
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(7_000);
    expect(took).toBeLessThan(15_000);
  });

  it("JWT expired between getUser and the RPC (PGRST301): 401", async () => {
    // PostgREST answers 401 PGRST301 for the RPC only.
    const c = await setup("officer", {
      fetch: (fake) => async (input, init) => {
        const req = new Request(input, init);
        if (new URL(req.url).pathname.endsWith("/rpc/add_pings")) return Response.json({ code: "PGRST301", message: "JWT expired" }, { status: 401 });
        return fake.handle(req);
      },
    });
    const res = await call(c, good());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });
});

describe("logging", () => {
  it("rejections log status but never coordinates, tokens, session ids or the client clock", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const secrets: string[] = [];
    const lat = 12.345678;
    const lng = 77.876543;
    const p = [pt(0, { lat, lng })];

    const a = await setup();
    secrets.push(a.access, a.sid, csrfToken(a.sid));
    await call(a, good({ points: p }), { "x-csrf-token": csrfToken(`${a.sid}x`) }); // 403
    await call(a, { points: [pt(0, { lat: 91.123456 })], client_now: new Date().toISOString() }); // 400 zod
    const cn = new Date(Date.now() + 13 * 3600_000).toISOString();
    secrets.push(cn);
    await call(a, { points: p, client_now: cn }); // 400 clock
    await call(a, null, {}, padded(CAP + 1)); // 413
    a.fake.rpc("add_pings", () => {
      throw new Error("bad_input");
    });
    await call(a, good({ points: p })); // 400 from SQL
    a.fake.failNext("/rest/v1/rpc/add_pings", { timeout: true });
    await call(a, good({ points: p })); // 503 (5th counted hit: 400/413 count, the 403 does not)
    await call(a, good({ points: p })); // 200 (6th)
    await call(a, good({ points: p })); // 429 (7th)

    const logged = out.mock.calls.map((x) => String(x[0])).join("");
    out.mockRestore();
    for (const s of [403, 400, 413, 503, 429]) expect(logged).toContain(`"status":${s}`);
    expect(logged).not.toMatch(/12\.3456|77\.8765|91\.1234/);
    for (const s of secrets) expect(logged).not.toContain(s);
    for (const line of logged.trim().split("\n")) {
      const rec = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(rec).every((k) => ["severity", "msg", "reqId", "route", "status", "ms", "code"].includes(k))).toBe(true);
    }
  });

  it("a 200 writes nothing", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const c = await setup();
    expect((await call(c, good())).status).toBe(200);
    const logged = out.mock.calls.map((x) => String(x[0])).join("");
    out.mockRestore();
    expect(logged).toBe("");
  });
});

describe("methods", () => {
  it("only POST is exported, so Next answers GET/PUT/PATCH/DELETE with 405", () => {
    for (const m of ["GET", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) expect(route).not.toHaveProperty(m);
    expect(typeof POST).toBe("function");
  });
});
