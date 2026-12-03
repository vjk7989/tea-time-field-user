// T2.4c: POST /api/ping against the fake Supabase (auth, CSRF, rate limit, body cap, zod, skew, SQL error mapping).
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { createFake, type Fake } from "./fake-supabase/handler.ts";

const ORIGIN = "https://field.example";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: vi.fn(), cookies: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createSupabase: vi.fn() }));
vi.mock("@/lib/env", () => ({ env: () => ({ PUBLIC_ORIGIN: "https://field.example", CSRF_SECRET: Buffer.alloc(48, 7).toString("base64") }) }));

const route = await import("@/app/api/ping/route");
const { POST } = route;
const { createSupabase } = await import("@/lib/supabase/server");
const { csrfToken } = await import("@/lib/security");

let n = 0;
type Ctx = { fake: Fake; db: SupabaseClient; sid: string; uid: string };

async function setup(role = "officer", opts: { signedIn?: boolean } = {}): Promise<Ctx> {
  const fake = createFake({ anonKey: "k" });
  const email = `u${++n}@users.field-assist.internal`;
  const u = fake.addUser({ email, password: "pw", role });
  const db = createClient("http://127.0.0.1:54329", "k", {
    global: { fetch: fake.fetch },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  let sid = "";
  if (opts.signedIn !== false) {
    const { data } = await db.auth.signInWithPassword({ email, password: "pw" });
    sid = JSON.parse(Buffer.from(data.session!.access_token.split(".")[1]!, "base64url").toString()).session_id;
  }
  vi.mocked(createSupabase).mockResolvedValue(db);
  fake.state.tables.attendance = [{ officer_id: u.id, work_started_at: "2026-03-01T04:00:00Z", work_ended_at: null }];
  return { fake, db, sid, uid: u.id };
}

const pt = (i = 0, extra: Record<string, unknown> = {}) => ({
  lat: 12.97,
  lng: 77.59,
  acc: 10,
  t: new Date(Date.now() - 600_000 + i * 60_000).toISOString(),
  ...extra,
});

function call(c: Ctx, payload: unknown, headers: Record<string, string> = {}, raw?: string) {
  return POST(
    new Request(`${ORIGIN}/api/ping`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", "x-csrf-token": csrfToken(c.sid), ...headers },
      body: raw ?? JSON.stringify(payload),
    }),
  );
}
const good = (extra: Record<string, unknown> = {}) => ({ points: [pt()], client_now: new Date().toISOString(), ...extra });
const rpcCalls = (c: Ctx) => c.fake.calls.filter((x) => x.path.endsWith("/rpc/add_pings"));
const sentPoints = (c: Ctx) => (rpcCalls(c)[0]!.body as { p_points: Record<string, unknown>[] }).p_points;

describe("auth, CSRF, rate limit", () => {
  it("anonymous gets 401 JSON and no RPC", async () => {
    const c = await setup("officer", { signedIn: false });
    const res = await call(c, good());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(rpcCalls(c)).toHaveLength(0);
  });

  it("a signed-in admin is not an officer: 401", async () => {
    const c = await setup("admin");
    expect((await call(c, good())).status).toBe(401);
  });

  it.each([
    ["no token", { "x-csrf-token": "" }],
    ["wrong token", { "x-csrf-token": "A".repeat(43) }],
    ["foreign origin", { origin: "https://evil.test" }],
    ["cross-site", { "sec-fetch-site": "cross-site" }],
  ])("%s: 403 and no RPC", async (_n, h) => {
    const c = await setup();
    expect((await call(c, good(), h)).status).toBe(403);
    expect(rpcCalls(c)).toHaveLength(0);
  });

  it("only POST is exported", () => {
    expect(Object.keys(route).filter((k) => /^(GET|PUT|PATCH|DELETE|HEAD)$/.test(k))).toEqual([]);
  });

  it("7th request in a minute: 429 with Retry-After; the limit is per user", async () => {
    const c = await setup();
    for (let i = 0; i < 6; i++) expect((await call(c, good())).status).toBe(200);
    const res = await call(c, good());
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    const other = await setup();
    expect((await call(other, good())).status).toBe(200);
  });
});

describe("body cap and zod", () => {
  it("oversize body: 413 and no RPC", async () => {
    const c = await setup();
    const res = await call(c, null, {}, JSON.stringify({ ...good(), pad: "x".repeat(20_000) }));
    expect(res.status).toBe(413);
    expect(rpcCalls(c)).toHaveLength(0);
  });

  it("an oversize streamed body without Content-Length is also stopped", async () => {
    const c = await setup();
    const stream = new ReadableStream({
      start(ctl) {
        ctl.enqueue(new TextEncoder().encode(JSON.stringify({ ...good(), pad: "x".repeat(20_000) })));
        ctl.close();
      },
    });
    const res = await POST(
      new Request(`${ORIGIN}/api/ping`, { method: "POST", headers: { origin: ORIGIN, "x-csrf-token": csrfToken(c.sid) }, body: stream, duplex: "half" } as RequestInit),
    );
    expect(res.status).toBe(413);
  });

  it.each([
    ["61 points", good({ points: Array.from({ length: 61 }, (_, i) => pt(i)) })],
    ["0 points", good({ points: [] })],
    ["lat 91", good({ points: [pt(0, { lat: 91 })] })],
    ["lng -181", good({ points: [pt(0, { lng: -181 })] })],
    ["acc -1", good({ points: [pt(0, { acc: -1 })] })],
    ["acc 10001", good({ points: [pt(0, { acc: 10_001 })] })],
    ["string number", good({ points: [pt(0, { lat: "12.9" })] })],
    ["null (what NaN becomes in JSON)", good({ points: [pt(0, { lat: null })] })],
    ["t without offset", good({ points: [pt(0, { t: "2026-03-01T10:00:00" })] })],
    ["t not a date", good({ points: [pt(0, { t: "yesterday" })] })],
    ["missing client_now", { points: [pt()] }],
    ["client_now without offset", good({ client_now: "2026-03-01T10:00:00" })],
    ["points not an array", good({ points: pt() })],
    ["array body", [good()]],
  ])("%s: 400 and no RPC", async (_n, payload) => {
    const c = await setup();
    const res = await call(c, payload);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_input" });
    expect(rpcCalls(c)).toHaveLength(0);
  });

  it("invalid JSON: 400", async () => {
    const c = await setup();
    expect((await call(c, null, {}, "{nope")).status).toBe(400);
  });

  it("accepts 60 points and the boundary values", async () => {
    const c = await setup();
    const points = Array.from({ length: 60 }, (_, i) => pt(i, { acc: 10_000 * (i % 2), lat: i % 2 ? 90 : -90, lng: i % 2 ? 180 : -180 }));
    expect((await call(c, good({ points }))).status).toBe(200);
  });

  it("strips injected officer_id, device_id and source", async () => {
    const c = await setup();
    const res = await call(c, { ...good({ points: [pt(0, { officer_id: "x", source: "app" })] }), officer_id: "y", device_id: "z", p_device_id: "z" });
    expect(res.status).toBe(200);
    expect(Object.keys(rpcCalls(c)[0]!.body as object)).toEqual(["p_points"]);
    expect(Object.keys(sentPoints(c)[0]!).sort()).toEqual(["acc", "lat", "lng", "t"]);
    expect(c.fake.state.tables.location_pings?.[0]).toMatchObject({ officer_id: c.uid, source: "web" });
  });
});

describe("clock skew and RPC", () => {
  it("a device clock 10 minutes ahead is corrected before the RPC", async () => {
    const c = await setup();
    const device = Date.now() + 600_000;
    const res = await call(c, { points: [{ ...pt(), t: new Date(device - 30_000).toISOString() }], client_now: new Date(device).toISOString() });
    expect(res.status).toBe(200);
    expect(Math.abs(Date.parse(sentPoints(c)[0]!.t as string) - (Date.now() - 30_000))).toBeLessThan(5_000);
  });

  it("skew within 60 s leaves times untouched", async () => {
    const c = await setup();
    const t = new Date(Date.now() - 100_000).toISOString();
    await call(c, { points: [{ ...pt(), t }], client_now: new Date(Date.now() + 30_000).toISOString() });
    expect(sentPoints(c)[0]!.t).toBe(t);
  });

  it.each([13 * 3600_000, -13 * 3600_000])("skew of %i ms: 400 clock, no RPC", async (d) => {
    const c = await setup();
    const res = await call(c, good({ client_now: new Date(Date.now() + d).toISOString() }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "clock" });
    expect(rpcCalls(c)).toHaveLength(0);
  });

  it("passes the JSON result through (a duplicate batch is rejected, not an error)", async () => {
    const c = await setup();
    c.fake.rpc("add_pings", () => ({ accepted: 0, rejected: 1, tracking: true }));
    const res = await call(c, good());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 0, rejected: 1, tracking: true });
  });

  it("work not started: 200 tracking:false", async () => {
    const c = await setup();
    c.fake.state.tables.attendance = [];
    expect(await (await call(c, good())).json()).toEqual({ accepted: 0, rejected: 1, tracking: false });
  });

  it("calls the RPC with the user's JWT", async () => {
    const c = await setup();
    await call(c, good());
    expect(rpcCalls(c)[0]!.authorization).toMatch(/^Bearer \S+\.\S+\.sig$/);
  });

  it.each([
    ["bad_input", 400],
    ["not_officer", 403],
  ])("SQL P0001 %s: %i", async (key, status) => {
    const c = await setup();
    c.fake.rpc("add_pings", () => {
      throw new Error(key);
    });
    const res = await call(c, good());
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: key });
  });

  it("an unknown P0001 key is a 503 and is not echoed", async () => {
    const c = await setup();
    c.fake.rpc("add_pings", () => {
      throw new Error("secret detail");
    });
    const res = await call(c, good());
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("secret");
  });

  it("RPC timeout: 503 with Retry-After", async () => {
    const c = await setup();
    c.fake.failNext("/rest/v1/rpc/add_pings", { timeout: true });
    const res = await call(c, good());
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBeTruthy();
  });

  it("never logs coordinates", async () => {
    const c = await setup();
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    c.fake.rpc("add_pings", () => {
      throw new Error("bad_input");
    });
    await call(c, good({ points: [pt(0, { lat: 12.34567, lng: 77.76543 })] }));
    const logged = out.mock.calls.map((x) => String(x[0])).join("");
    out.mockRestore();
    expect(logged).toContain("ping rejected");
    expect(logged).not.toMatch(/12\.3456|77\.7654/);
  });
});
