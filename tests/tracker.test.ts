// Android tracker: lib/tracker helpers and the /api/tracker/* route handlers (Supabase mocked).
import { createHash, createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const HASH_KEY = Buffer.alloc(32, 9);
vi.mock("@/lib/env", () => ({ env: () => ({ SUPABASE_URL: "http://127.0.0.1:54329", SUPABASE_ANON_KEY: "anon", FIELD_ASSIST_HASH_KEY: Buffer.alloc(32, 9).toString("base64") }) }));

const rpcMock = vi.fn();
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({ rpc: (name: string, args: unknown) => ({ abortSignal: () => rpcMock(name, args) }) }),
}));

const t = await import("@/lib/tracker");
const claim = await import("@/app/api/tracker/claim/route");
const status = await import("@/app/api/tracker/status/route");
const pings = await import("@/app/api/tracker/pings/route");

const SECRET = "A".repeat(43);
const TOKEN = "B".repeat(43);
const DEVICE = "123e4567-e89b-42d3-a456-426614174000";
const URL_ = "https://field.example/api/tracker/";
let ipN = 0;
const ip = () => ({ "x-forwarded-for": `10.1.0.${++ipN}` });

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(URL_ + path, { method: "POST", headers: { "content-type": "application/json", ...ip(), ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const get = (headers: Record<string, string> = {}) => new Request(URL_ + "status", { headers: { ...ip(), ...headers } });
const bearer = { authorization: `Bearer ${TOKEN}` };
const pt = { lat: 12.9, lng: 77.5, accuracy: 10, recorded_at: "2026-03-01T05:00:00Z" };

beforeEach(() => rpcMock.mockReset());

describe("lib/tracker", () => {
  it("challenge is base64url(sha256(secret)) with a known vector", () => {
    // sha256("abc") = ba7816bf...15ad
    expect(t.challengeOf("abc")).toBe("ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0");
    const c = t.challengeOf(SECRET);
    expect(c).toBe(createHash("sha256").update(SECRET).digest("base64url"));
    expect(c).toMatch(t.B64URL_43);
  });
  it("token is 43 base64url chars and unique; hash is lowercase hex HMAC", () => {
    const a = t.newToken();
    expect(a).toMatch(t.B64URL_43);
    expect(t.newToken()).not.toBe(a);
    const h = t.tokenHash(TOKEN);
    expect(h).toBe(createHmac("sha256", HASH_KEY).update(TOKEN).digest("hex"));
    expect(h).toMatch(/^[0-9a-f]{64}$/);
  });
  it("claim schema", () => {
    expect(t.claimBody.safeParse({ device_id: DEVICE, secret: SECRET }).success).toBe(true);
    expect(t.claimBody.safeParse({ device_id: "x", secret: SECRET }).success).toBe(false);
    expect(t.claimBody.safeParse({ device_id: DEVICE, secret: "A".repeat(42) }).success).toBe(false);
    expect(t.claimBody.safeParse({ device_id: DEVICE, secret: "A".repeat(42) + "=" }).success).toBe(false);
  });
  it("pings schema: 1 to 50 points", () => {
    expect(t.pingsBody.safeParse({ points: [pt] }).success).toBe(true);
    expect(t.pingsBody.safeParse({ points: [] }).success).toBe(false);
    expect(t.pingsBody.safeParse({ points: Array(50).fill(pt) }).success).toBe(true);
    expect(t.pingsBody.safeParse({ points: Array(51).fill(pt) }).success).toBe(false);
    expect(t.pingsBody.safeParse({ points: [{ ...pt, lat: "1" }] }).success).toBe(false);
    expect(t.pingsBody.safeParse({ points: [{ ...pt, recorded_at: "nope" }] }).success).toBe(false);
  });
  it("bearer parsing", () => {
    const r = (v?: string) => new Request("https://x/", { headers: v ? { authorization: v } : {} });
    expect(t.bearerToken(r(`Bearer ${TOKEN}`))).toBe(TOKEN);
    expect(t.bearerToken(r())).toBeNull();
    expect(t.bearerToken(r(`bearer ${TOKEN}`))).toBeNull();
    expect(t.bearerToken(r(`Bearer ${TOKEN}x`))).toBeNull();
    expect(t.bearerToken(r("Bearer short"))).toBeNull();
  });
});

describe("POST /api/tracker/claim", () => {
  it("200 with a token whose hash was sent to the RPC", async () => {
    rpcMock.mockResolvedValue({ data: true, error: null });
    const res = await claim.POST(post("claim", { device_id: DEVICE, secret: SECRET }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { token } = (await res.json()) as { token: string };
    expect(token).toMatch(t.B64URL_43);
    expect(rpcMock).toHaveBeenCalledWith("claim_tracker", { p_device_id: DEVICE, p_challenge: t.challengeOf(SECRET), p_token_hash: t.tokenHash(token) });
  });
  it("202 pending when the RPC returns false", async () => {
    rpcMock.mockResolvedValue({ data: false, error: null });
    const res = await claim.POST(post("claim", { device_id: DEVICE, secret: SECRET }));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ pending: true });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
  it("400 on malformed input, without calling the RPC", async () => {
    for (const b of ["{", { device_id: "x", secret: SECRET }, {}]) {
      const res = await claim.POST(post("claim", b));
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(rpcMock).not.toHaveBeenCalled();
  });
  it("413 over 64 KB, by header and by streamed size", async () => {
    const big = JSON.stringify({ device_id: DEVICE, secret: SECRET, pad: "x".repeat(70_000) });
    expect((await claim.POST(post("claim", big))).status).toBe(413);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(40_000));
        c.enqueue(new Uint8Array(40_000));
        c.close();
      },
    });
    const req = new Request(URL_ + "claim", { method: "POST", headers: ip(), body: stream, duplex: "half" } as RequestInit);
    expect((await claim.POST(req)).status).toBe(413);
  });
  it("503 on RPC error without echoing its text", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "08006", message: "secret internal detail" } });
    const res = await claim.POST(post("claim", { device_id: DEVICE, secret: SECRET }));
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("secret internal detail");
  });
  it("429 after 60 requests per IP", async () => {
    rpcMock.mockResolvedValue({ data: false, error: null });
    const h = { "x-forwarded-for": "10.9.9.9" };
    for (let i = 0; i < 60; i++) expect((await claim.POST(post("claim", { device_id: DEVICE, secret: SECRET }, h))).status).toBe(202);
    const res = await claim.POST(post("claim", { device_id: DEVICE, secret: SECRET }, h));
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("GET /api/tracker/status", () => {
  it("200 passes the RPC json through", async () => {
    const body = { track: true, until: "2026-03-01T15:30:00Z", name: "A B" };
    rpcMock.mockResolvedValue({ data: body, error: null });
    const res = await status.GET(get(bearer));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(body);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(rpcMock).toHaveBeenCalledWith("tracker_status", { p_token_hash: t.tokenHash(TOKEN) });
  });
  it("401 without or with a malformed bearer, and when the RPC returns null", async () => {
    expect((await status.GET(get())).status).toBe(401);
    expect((await status.GET(get({ authorization: "Bearer x" }))).status).toBe(401);
    expect(rpcMock).not.toHaveBeenCalled();
    rpcMock.mockResolvedValue({ data: null, error: null });
    const res = await status.GET(get(bearer));
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
  it("503 on RPC error", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "PGRST000", message: "boom" } });
    expect((await status.GET(get(bearer))).status).toBe(503);
  });
  it("429 after 30 requests per IP", async () => {
    rpcMock.mockResolvedValue({ data: { track: false }, error: null });
    const h = { ...bearer, "x-forwarded-for": "10.8.8.8" };
    for (let i = 0; i < 30; i++) expect((await status.GET(get(h))).status).toBe(200);
    expect((await status.GET(get(h))).status).toBe(429);
  });
});

describe("POST /api/tracker/pings", () => {
  it("200 returns accepted and track", async () => {
    rpcMock.mockResolvedValue({ data: { accepted: 1, track: true }, error: null });
    const res = await pings.POST(post("pings", { points: [pt] }, bearer));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 1, track: true });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(rpcMock).toHaveBeenCalledWith("tracker_add_pings", { p_token_hash: t.tokenHash(TOKEN), p_points: [pt] });
  });
  it("401 without bearer and on bad_token", async () => {
    expect((await pings.POST(post("pings", { points: [pt] }))).status).toBe(401);
    rpcMock.mockResolvedValue({ data: null, error: { code: "P0001", message: "bad_token" } });
    const res = await pings.POST(post("pings", { points: [pt] }, bearer));
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
  it("400 on bad body and 413 over the cap", async () => {
    expect((await pings.POST(post("pings", { points: [] }, bearer))).status).toBe(400);
    expect((await pings.POST(post("pings", "nope", bearer))).status).toBe(400);
    expect((await pings.POST(post("pings", { points: [pt], pad: "x".repeat(70_000) }, bearer))).status).toBe(413);
    expect(rpcMock).not.toHaveBeenCalled();
  });
  it("503 on other RPC errors", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "57014", message: "timeout detail" } });
    const res = await pings.POST(post("pings", { points: [pt] }, bearer));
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("timeout detail");
  });
  it("429 after 30 requests per IP", async () => {
    rpcMock.mockResolvedValue({ data: { accepted: 1, track: true }, error: null });
    const h = { ...bearer, "x-forwarded-for": "10.7.7.7" };
    for (let i = 0; i < 30; i++) expect((await pings.POST(post("pings", { points: [pt] }, h))).status).toBe(200);
    expect((await pings.POST(post("pings", { points: [pt] }, h))).status).toBe(429);
  });
});
