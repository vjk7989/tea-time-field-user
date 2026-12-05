// Android tracker edge cases (from docs/android-contract.md): body cap boundaries (declared, streamed, multi-byte),
// bearer parsing, 401-before-400 ordering, per-route and per-IP rate limits, claim token-once semantics, RPC failure
// mapping without internal text, token never logged or echoed, points schema bounds, assetlinks shape and 404s,
// security headers config, the /app/pair page and the pair Server Action (input checks before the RPC, officer + origin).
import { beforeEach, describe, expect, it, vi } from "vitest";

const E = vi.hoisted(() => ({ src: {} as Record<string, string | undefined> }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async (orig) => {
  const m = await orig<typeof import("@/lib/env")>();
  return { ...m, env: (s?: Record<string, string | undefined>) => m.env(s ?? E.src) };
});
const rpcMock = vi.fn();
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({ rpc: (name: string, args: unknown) => ({ abortSignal: () => rpcMock(name, args) }) }),
}));
vi.mock("@/lib/auth", () => ({ requireOfficer: vi.fn(), assertSameOrigin: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createSupabase: vi.fn() }));

const t = await import("@/lib/tracker");
const claim = await import("@/app/api/tracker/claim/route");
const status = await import("@/app/api/tracker/status/route");
const pings = await import("@/app/api/tracker/pings/route");
const assetlinks = await import("@/app/.well-known/assetlinks.json/route");
const { pairDevice } = await import("@/app/(app)/app/pair/actions");
const PairPage = (await import("@/app/(app)/app/pair/page")).default;
const { PairForm } = await import("@/app/(app)/app/pair/pair-form");
const auth = await import("@/lib/auth");
const sb = await import("@/lib/supabase/server");

const BASE_ENV = {
  SUPABASE_URL: "http://127.0.0.1:54329",
  SUPABASE_ANON_KEY: "anon",
  CSRF_SECRET: Buffer.alloc(32, 1).toString("base64"),
  FIELD_ASSIST_DATA_KEY: Buffer.alloc(32, 2).toString("base64"),
  FIELD_ASSIST_HASH_KEY: Buffer.alloc(32, 3).toString("base64"),
};
const FP = Array.from({ length: 32 }, (_, i) => (i * 7).toString(16).padStart(2, "0").slice(-2).toUpperCase()).join(":");
const PKG = "com.desiteatime.fieldassist";

const SECRET = "s".repeat(43);
const TOKEN = "T0k-_".repeat(8) + "abc"; // 43 base64url chars
const DEVICE = "123e4567-e89b-42d3-a456-426614174000";
const URL_ = "https://field.example/api/tracker/";
let ipN = 0;
const freshIp = () => `10.${40 + Math.floor(++ipN / 60000)}.${Math.floor(ipN / 250) % 250}.${ipN % 250}`;
const xff = (ip = freshIp()) => ({ "x-forwarded-for": ip });

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(URL_ + path, { method: "POST", headers: { "content-type": "application/json", ...xff(), ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const get = (headers: Record<string, string> = {}) => new Request(URL_ + "status", { headers: { ...xff(), ...headers } });
const streamReq = (path: string, chunks: Uint8Array[], headers: Record<string, string> = {}) =>
  new Request(URL_ + path, {
    method: "POST",
    headers: { ...xff(), ...headers },
    body: new ReadableStream<Uint8Array>({
      start(c) {
        for (const ch of chunks) c.enqueue(ch);
        c.close();
      },
    }),
    duplex: "half",
  } as RequestInit);
const bearer = (tok = TOKEN) => ({ authorization: `Bearer ${tok}` });
const pt = { lat: 12.9, lng: 77.5, accuracy: 10, recorded_at: "2026-03-01T05:00:00Z" };
const claimBody = { device_id: DEVICE, secret: SECRET };

/** A claim JSON body padded with an ignored key to exactly `bytes` UTF-8 bytes. */
function claimOfSize(bytes: number, padChar = "x"): string {
  const head = JSON.stringify({ ...claimBody, pad: "" });
  const room = bytes - Buffer.byteLength(head);
  const per = Buffer.byteLength(padChar);
  const pad = padChar.repeat(Math.floor(room / per)) + "x".repeat(room % per);
  const s = JSON.stringify({ ...claimBody, pad });
  expect(Buffer.byteLength(s)).toBe(bytes);
  return s;
}

beforeEach(() => {
  rpcMock.mockReset();
  E.src = { ...BASE_ENV };
});

// ------------------------------------------------------------------------------------------------ body cap
describe("64 KB body cap (contract: request bodies are capped at 64 KB)", () => {
  it("MAX_BODY is exactly 64 KiB", () => {
    expect(t.MAX_BODY).toBe(65536);
  });

  it("a valid claim of exactly 65536 bytes is accepted; 65537 bytes is 413, RPC not called", async () => {
    rpcMock.mockResolvedValue({ data: false, error: null });
    expect((await claim.POST(post("claim", claimOfSize(65536)))).status).toBe(202);
    expect(rpcMock).toHaveBeenCalledTimes(1);
    rpcMock.mockClear();
    const res = await claim.POST(post("claim", claimOfSize(65537)));
    expect(res.status).toBe(413);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("declared Content-Length: 65536 passes to the read, 65537 is rejected before reading", async () => {
    rpcMock.mockResolvedValue({ data: false, error: null });
    const ok = claimOfSize(65536);
    expect((await claim.POST(post("claim", ok, { "content-length": "65536" }))).status).toBe(202);
    // A declared oversize length is rejected even if the actual body is tiny.
    expect((await claim.POST(post("claim", claimBody, { "content-length": "65537" }))).status).toBe(413);
  });

  it("chunked bodies without Content-Length: exactly 64 KiB across many chunks passes, one byte more is 413", async () => {
    rpcMock.mockResolvedValue({ data: false, error: null });
    const split = (s: string, n: number) => {
      const b = Buffer.from(s);
      const out: Uint8Array[] = [];
      for (let i = 0; i < b.length; i += n) out.push(new Uint8Array(b.subarray(i, i + n)));
      return out;
    };
    const exact = streamReq("claim", split(claimOfSize(65536), 1000));
    expect(exact.headers.get("content-length")).toBeNull();
    expect((await claim.POST(exact)).status).toBe(202);
    expect((await claim.POST(streamReq("claim", split(claimOfSize(65537), 1000)))).status).toBe(413);
    expect((await claim.POST(streamReq("claim", [new Uint8Array(65536), new Uint8Array(1)]))).status).toBe(413);
  });

  it("the cap counts bytes, not characters (multi-byte padding over 64 KiB is 413)", async () => {
    const body = claimOfSize(65538, "é");
    expect(body.length).toBeLessThan(65536);
    expect((await claim.POST(post("claim", body))).status).toBe(413);
  });

  it("a non-numeric Content-Length falls back to the streamed cap (no crash)", async () => {
    rpcMock.mockResolvedValue({ data: false, error: null });
    const small = streamReq("claim", [new Uint8Array(Buffer.from(JSON.stringify(claimBody)))], { "content-length": "abc" });
    expect((await claim.POST(small)).status).toBe(202);
  });

  it("pings: 413 over the cap with a valid bearer, and the RPC is never called", async () => {
    const pad = "x".repeat(65536);
    const res = await pings.POST(post("pings", { points: [pt], pad }, bearer()));
    expect(res.status).toBe(413);
    expect(rpcMock).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------------------------------------ bearer parsing
describe("bearer parsing", () => {
  const r = (v: string) => new Request("https://x/", { headers: { authorization: v } });
  it.each([
    ["exact", `Bearer ${TOKEN}`, TOKEN],
    ["BEARER upper-case scheme", `BEARER ${TOKEN}`, null],
    ["two spaces", `Bearer  ${TOKEN}`, null],
    ["tab separator", `Bearer\t${TOKEN}`, null],
    ["two tokens", `Bearer ${TOKEN} ${TOKEN}`, null],
    ["two tokens comma", `Bearer ${TOKEN}, Bearer ${TOKEN}`, null],
    ["42 chars", `Bearer ${TOKEN.slice(0, 42)}`, null],
    ["44 chars", `Bearer ${TOKEN}A`, null],
    ["43 chars with padding", `Bearer ${TOKEN.slice(0, 42)}=`, null],
    ["standard base64 chars", `Bearer ${"+".repeat(43)}`, null],
    ["Basic scheme", `Basic ${TOKEN}`, null],
    ["no scheme", TOKEN, null],
    ["scheme only", "Bearer", null],
    ["empty", "", null],
  ])("%s", (_l, header, want) => {
    expect(t.bearerToken(r(header))).toBe(want);
  });

  it("status and pings return 401 for each malformed bearer without calling the RPC", async () => {
    for (const a of [`bearer ${TOKEN}`, `Bearer  ${TOKEN}`, `Bearer ${TOKEN} x`, `Bearer ${TOKEN.slice(0, 42)}`, `Bearer ${TOKEN}A`]) {
      expect((await status.GET(get({ authorization: a }))).status).toBe(401);
      expect((await pings.POST(post("pings", { points: [pt] }, { authorization: a }))).status).toBe(401);
    }
    expect(rpcMock).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------------------------------------ ordering
describe("pings: 401 before 400/413", () => {
  it.each([
    ["malformed JSON", "{"],
    ["empty points", JSON.stringify({ points: [] })],
    ["51 points", JSON.stringify({ points: Array(51).fill(pt) })],
    ["oversize body", JSON.stringify({ points: [pt], pad: "x".repeat(70_000) })],
    ["empty body", ""],
  ])("no bearer + %s → 401", async (_l, body) => {
    const res = await pings.POST(post("pings", body));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(rpcMock).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------------------------------------ rate limits
describe("rate limits: per route, per IP", () => {
  it("claim: 60 allowed, 61st is 429; another IP is unaffected", async () => {
    rpcMock.mockResolvedValue({ data: false, error: null });
    const ip = freshIp();
    for (let i = 0; i < 60; i++) expect((await claim.POST(post("claim", claimBody, xff(ip)))).status).toBe(202);
    const r = await claim.POST(post("claim", claimBody, xff(ip)));
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await r.json()).toEqual({ error: "rate_limited" });
    expect((await claim.POST(post("claim", claimBody))).status).toBe(202);
  });

  it("exhausting status for an IP leaves pings and claim open for the same IP (independent limiters)", async () => {
    rpcMock.mockImplementation(async (name: string) =>
      name === "tracker_status" ? { data: { track: true }, error: null } : name === "tracker_add_pings" ? { data: { accepted: 1, track: true }, error: null } : { data: false, error: null },
    );
    const ip = freshIp();
    for (let i = 0; i < 30; i++) expect((await status.GET(get({ ...xff(ip), ...bearer() }))).status).toBe(200);
    expect((await status.GET(get({ ...xff(ip), ...bearer() }))).status).toBe(429);
    expect((await pings.POST(post("pings", { points: [pt] }, { ...xff(ip), ...bearer() }))).status).toBe(200);
    expect((await claim.POST(post("claim", claimBody, xff(ip)))).status).toBe(202);
  });

  it("pings: 30 allowed then 429; unauthenticated attempts count too (no free token guessing)", async () => {
    const ip = freshIp();
    for (let i = 0; i < 30; i++) expect((await pings.POST(post("pings", { points: [pt] }, xff(ip)))).status).toBe(401);
    const r = await pings.POST(post("pings", { points: [pt] }, { ...xff(ip), ...bearer() }));
    expect(r.status).toBe(429);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("a client-supplied left-hand X-Forwarded-For entry does not open a new bucket", async () => {
    rpcMock.mockResolvedValue({ data: false, error: null });
    const proxy = freshIp();
    for (let i = 0; i < 60; i++) await claim.POST(post("claim", claimBody, { "x-forwarded-for": `1.2.3.${i}, ${proxy}` }));
    expect((await claim.POST(post("claim", claimBody, { "x-forwarded-for": `9.9.9.9, ${proxy}` }))).status).toBe(429);
  });
});

// ------------------------------------------------------------------------------------------------ claim
describe("claim: token exactly once", () => {
  it("RPC true → 200 {token} only; the RPC never sees the plain token or the secret", async () => {
    rpcMock.mockResolvedValue({ data: true, error: null });
    const res = await claim.POST(post("claim", claimBody));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["token"]);
    const token = body.token as string;
    expect(token).toMatch(t.B64URL_43);
    const sent = JSON.stringify(rpcMock.mock.calls[0]);
    expect(sent).not.toContain(token);
    expect(sent).not.toContain(SECRET);
    expect(res.headers.get("set-cookie")).toBeNull();
    for (const [, v] of res.headers) expect(v).not.toContain(token);
  });

  it("two successful claims return different tokens (fresh per claim)", async () => {
    rpcMock.mockResolvedValue({ data: true, error: null });
    const a = ((await (await claim.POST(post("claim", claimBody))).json()) as { token: string }).token;
    const b = ((await (await claim.POST(post("claim", claimBody))).json()) as { token: string }).token;
    expect(a).not.toBe(b);
  });

  it.each([["false", false], ["null", null], ["string 'true'", "true"], ["1", 1], ["object", { ok: true }], ["array [true]", [true]]])(
    "RPC data %s → 202 {pending:true}, no token in the body",
    async (_l, data) => {
      rpcMock.mockResolvedValue({ data, error: null });
      const res = await claim.POST(post("claim", claimBody));
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ pending: true });
    },
  );

  it.each([
    ["error result", () => rpcMock.mockResolvedValue({ data: true, error: { code: "XX000", message: "relation tracker_devices internal" } })],
    ["rejected promise", () => rpcMock.mockRejectedValue(new Error("ECONNREFUSED 10.0.0.5:5432 internal"))],
    ["sync throw", () => rpcMock.mockImplementation(() => { throw new Error("internal stack detail"); })],
  ])("RPC %s → 503 {error:'unavailable'} with retry-after, no internal text, no token", async (_l, arrange) => {
    arrange();
    const res = await claim.POST(post("claim", claimBody));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "unavailable" });
    expect(text).not.toMatch(/internal|ECONNREFUSED|tracker_devices/);
  });

  it.each([
    ["empty body", ""],
    ["null", "null"],
    ["array", JSON.stringify([claimBody])],
    ["secret 42", JSON.stringify({ ...claimBody, secret: SECRET.slice(1) })],
    ["secret 44", JSON.stringify({ ...claimBody, secret: SECRET + "s" })],
    ["secret with +/", JSON.stringify({ ...claimBody, secret: "+/" + SECRET.slice(2) })],
    ["secret with surrounding space", JSON.stringify({ ...claimBody, secret: ` ${SECRET.slice(1)}` })],
    ["device not a uuid", JSON.stringify({ ...claimBody, device_id: "123e4567e89b42d3a456426614174000" })],
    ["device number", JSON.stringify({ ...claimBody, device_id: 1 })],
    ["missing secret", JSON.stringify({ device_id: DEVICE })],
  ])("400 on %s, RPC not called", async (_l, body) => {
    const res = await claim.POST(post("claim", body));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_input" });
    expect(rpcMock).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------------------------------------ status / pings mapping
describe("status and pings RPC mapping", () => {
  it.each([[false], ["yes"], [0], [null]])("status RPC data %j → 401", async (data) => {
    rpcMock.mockResolvedValue({ data, error: null });
    const res = await status.GET(get(bearer()));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("status RPC error / throw → 503 without internal text", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: "PGRST301", message: "JWT internal secret" } });
    let res = await status.GET(get(bearer()));
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("internal");
    rpcMock.mockRejectedValue(new Error("socket internal"));
    res = await status.GET(get(bearer()));
    expect(res.status).toBe(503);
  });

  it.each([
    ["P0001 bad_token", { code: "P0001", message: "bad_token" }, 401],
    ["P0001 other message", { code: "P0001", message: "bad_input" }, 503],
    ["bad_token message, other code", { code: "XX000", message: "bad_token" }, 503],
    ["no code", { message: "bad_token" }, 503],
  ])("pings RPC error %s → %i", async (_l, error, want) => {
    rpcMock.mockResolvedValue({ data: null, error });
    const res = await pings.POST(post("pings", { points: [pt] }, bearer()));
    expect(res.status).toBe(want);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("pings RPC rejected promise → 503", async () => {
    rpcMock.mockRejectedValue(new Error("boom internal"));
    const res = await pings.POST(post("pings", { points: [pt] }, bearer()));
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("internal");
  });
});

// ------------------------------------------------------------------------------------------------ points schema
describe("points schema bounds", () => {
  const send = (body: string) => pings.POST(post("pings", body, bearer()));
  beforeEach(() => rpcMock.mockResolvedValue({ data: { accepted: 0, track: true }, error: null }));

  it("0 points → 400, 1 and 50 → 200, 51 → 400", async () => {
    expect((await send(JSON.stringify({ points: [] }))).status).toBe(400);
    expect((await send(JSON.stringify({ points: [pt] }))).status).toBe(200);
    expect((await send(JSON.stringify({ points: Array(50).fill(pt) }))).status).toBe(200);
    expect((await send(JSON.stringify({ points: Array(51).fill(pt) }))).status).toBe(400);
    expect(rpcMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["NaN literal (invalid JSON)", `{"points":[{"lat":NaN,"lng":77.5,"accuracy":10,"recorded_at":"2026-03-01T05:00:00Z"}]}`],
    ["Infinity literal (invalid JSON)", `{"points":[{"lat":Infinity,"lng":77.5,"accuracy":10,"recorded_at":"2026-03-01T05:00:00Z"}]}`],
    ["1e999 overflow parses to Infinity", `{"points":[{"lat":1e999,"lng":77.5,"accuracy":10,"recorded_at":"2026-03-01T05:00:00Z"}]}`],
    ["-1e999 accuracy", `{"points":[{"lat":12.9,"lng":77.5,"accuracy":-1e999,"recorded_at":"2026-03-01T05:00:00Z"}]}`],
    ["lat as string", JSON.stringify({ points: [{ ...pt, lat: "12.9" }] })],
    ["lat null", JSON.stringify({ points: [{ ...pt, lat: null }] })],
    ["missing accuracy", JSON.stringify({ points: [{ lat: 1, lng: 2, recorded_at: pt.recorded_at }] })],
    ["point is null", JSON.stringify({ points: [null] })],
    ["points is an object", JSON.stringify({ points: { 0: pt } })],
    ["body is an array", JSON.stringify([pt])],
    ["recorded_at empty", JSON.stringify({ points: [{ ...pt, recorded_at: "" }] })],
    ["recorded_at garbage", JSON.stringify({ points: [{ ...pt, recorded_at: "yesterday" }] })],
    ["recorded_at number", JSON.stringify({ points: [{ ...pt, recorded_at: 1772341200000 }] })],
    ["recorded_at over 40 chars", JSON.stringify({ points: [{ ...pt, recorded_at: "2026-03-01T05:00:00.000Z" + " ".repeat(30) }] })],
  ])("400 on %s, RPC not called", async (_l, body) => {
    const res = await send(body);
    expect(res.status).toBe(400);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  // Contract: recorded_at is "<ISO>"; malformed input is 400. Date.parse also accepts non-ISO strings.
  it.each([["bare number string", "1"], ["English date", "March 1, 2026"], ["RFC 2822", "Sun, 01 Mar 2026 05:00:00 GMT"]])(
    "recorded_at non-ISO (%s) → 400, RPC not called",
    async (_l, recorded_at) => {
      const res = await send(JSON.stringify({ points: [{ ...pt, recorded_at }] }));
      expect(res.status).toBe(400);
      expect(rpcMock).not.toHaveBeenCalled();
    },
  );

  it("ISO with offset and fraction is accepted", async () => {
    expect((await send(JSON.stringify({ points: [{ ...pt, recorded_at: "2026-03-01T10:30:00.123+05:30" }] }))).status).toBe(200);
  });

  it("out-of-range coordinates (lat 90.0001) are forwarded unchanged: range/accuracy checks belong to the RPC (_insert_pings)", async () => {
    const p = { ...pt, lat: 90.0001, lng: -180.0001, accuracy: 100.5 };
    const res = await send(JSON.stringify({ points: [p] }));
    expect(res.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith("tracker_add_pings", { p_token_hash: t.tokenHash(TOKEN), p_points: [p] });
  });

  it("unknown keys inside points are stripped before the RPC (no officer_id/source/device_id injection)", async () => {
    const res = await send(JSON.stringify({ points: [{ ...pt, officer_id: "x", source: "web", device_id: DEVICE }] }));
    expect(res.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith("tracker_add_pings", { p_token_hash: t.tokenHash(TOKEN), p_points: [pt] });
  });
});

// ------------------------------------------------------------------------------------------------ secrets hygiene
describe("token and secret never logged or echoed", () => {
  it("across claim, status and pings (success, 401, 503) nothing logs the token, secret or hash", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    try {
      rpcMock.mockResolvedValue({ data: true, error: null });
      const tok = ((await (await claim.POST(post("claim", claimBody))).json()) as { token: string }).token;
      rpcMock.mockResolvedValue({ data: null, error: { code: "XX", message: "down" } });
      const bodies: string[] = [];
      bodies.push(await (await claim.POST(post("claim", claimBody))).text());
      bodies.push(await (await status.GET(get(bearer(tok)))).text());
      bodies.push(await (await pings.POST(post("pings", { points: [pt] }, bearer(tok)))).text());
      rpcMock.mockResolvedValue({ data: null, error: null });
      bodies.push(await (await status.GET(get(bearer(tok)))).text());
      rpcMock.mockResolvedValue({ data: null, error: { code: "P0001", message: "bad_token" } });
      bodies.push(await (await pings.POST(post("pings", { points: [pt] }, bearer(tok)))).text());
      const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
      for (const s of [tok, SECRET, t.tokenHash(tok)]) {
        expect(logged).not.toContain(s);
        for (const b of bodies) expect(b).not.toContain(s);
      }
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });

  it("route responses set no cookies and no CORS headers", async () => {
    rpcMock.mockResolvedValue({ data: { track: true }, error: null });
    for (const res of [await status.GET(get(bearer())), await status.GET(get()), await claim.POST(post("claim", "{"))]) {
      expect(res.headers.get("set-cookie")).toBeNull();
      for (const [k] of res.headers) expect(k).not.toMatch(/^access-control-/);
    }
    expect("OPTIONS" in claim || "OPTIONS" in status || "OPTIONS" in pings).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------ security headers config
describe("security headers apply to tracker routes and assetlinks (next.config)", () => {
  it("the catch-all security headers and no-store rule cover /api/tracker/* and /.well-known/assetlinks.json", async () => {
    const cfg = (await import("../next.config")).default;
    const rules = await cfg.headers!();
    const all = rules.find((r) => r.source === "/:path*")!;
    expect(all.headers.map((h) => h.key)).toEqual(expect.arrayContaining(["X-Content-Type-Options", "X-Frame-Options", "Strict-Transport-Security", "Referrer-Policy"]));
    const noStore = rules.find((r) => r.headers.some((h) => h.key === "Cache-Control" && h.value === "no-store"))!;
    const re = new RegExp(`^${noStore.source}$`);
    for (const p of ["/api/tracker/claim", "/api/tracker/status", "/api/tracker/pings", "/.well-known/assetlinks.json"]) expect(re.test(p), p).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------ assetlinks
describe("/.well-known/assetlinks.json", () => {
  it("serves the exact Digital Asset Links shape with trimmed values and no-store JSON", async () => {
    E.src = { ...BASE_ENV, ANDROID_PACKAGE_NAME: `  ${PKG}  `, ANDROID_CERT_SHA256: ` ${FP} ` };
    const res = assetlinks.GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.json()).toEqual([
      { relation: ["delegate_permission/common.handle_all_urls"], target: { namespace: "android_app", package_name: PKG, sha256_cert_fingerprints: [FP] } },
    ]);
  });

  it("multiple fingerprints with odd spacing become separate trimmed entries", async () => {
    E.src = { ...BASE_ENV, ANDROID_PACKAGE_NAME: PKG, ANDROID_CERT_SHA256: `${FP} ,  ${FP.replace(/^..../, "AB:C")}` };
    const body = (await assetlinks.GET().json()) as [{ target: { sha256_cert_fingerprints: string[] } }];
    const fps = body[0].target.sha256_cert_fingerprints;
    expect(fps).toHaveLength(2);
    for (const f of fps) expect(f).toMatch(/^[0-9A-F]{2}(:[0-9A-F]{2}){31}$/);
  });

  it.each([
    ["both unset", {}],
    ["only package", { ANDROID_PACKAGE_NAME: PKG }],
    ["only cert", { ANDROID_CERT_SHA256: FP }],
    ["package blank", { ANDROID_PACKAGE_NAME: "   ", ANDROID_CERT_SHA256: FP }],
    ["cert blank", { ANDROID_PACKAGE_NAME: PKG, ANDROID_CERT_SHA256: "" }],
  ])("404 when %s", (_l, extra) => {
    E.src = { ...BASE_ENV, ...extra };
    const res = assetlinks.GET();
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it.each([
    ["31-byte cert", FP.slice(3)],
    ["33-byte cert", `${FP}:AB`],
    ["no colons", FP.replace(/:/g, "")],
    ["trailing comma", `${FP},`],
    ["non-hex", FP.replace(/^../, "ZZ")],
    ["package without dot", "fieldassist"],
    ["package starting with digit", "1com.example"],
  ])("never serves a document for a malformed value (%s)", (label, value) => {
    E.src = label.startsWith("package") ? { ...BASE_ENV, ANDROID_PACKAGE_NAME: value, ANDROID_CERT_SHA256: FP } : { ...BASE_ENV, ANDROID_PACKAGE_NAME: PKG, ANDROID_CERT_SHA256: value };
    let res: Response | undefined;
    try {
      res = assetlinks.GET();
    } catch (e) {
      expect(String(e)).not.toContain(value); // env errors name variables, never values
      return;
    }
    expect(res.status).not.toBe(200);
  });
});

// ------------------------------------------------------------------------------------------------ /app/pair page
describe("/app/pair page", () => {
  const page = (q: Record<string, string | string[] | undefined>) => PairPage({ searchParams: Promise.resolve(q) });
  const CH = t.challengeOf(SECRET);
  it("valid query renders the confirm form with those exact values", async () => {
    const el = (await page({ device: DEVICE, challenge: CH })) as { type: unknown; props: Record<string, unknown> };
    expect(el.type).toBe(PairForm);
    expect(el.props).toMatchObject({ device: DEVICE, challenge: CH });
  });
  it.each([
    ["missing", {}],
    ["duplicate device (array)", { device: [DEVICE, DEVICE], challenge: CH }],
    ["challenge 44", { device: DEVICE, challenge: CH + "A" }],
    ["challenge 42", { device: DEVICE, challenge: CH.slice(1) }],
    ["challenge with slash", { device: DEVICE, challenge: "/" + CH.slice(1) }],
    ["device not uuid", { device: "../../etc", challenge: CH }],
  ])("%s → 'Link not valid', no form", async (_l, q) => {
    const el = (await page(q as never)) as { type: unknown };
    expect(el.type).not.toBe(PairForm);
  });
});

// ------------------------------------------------------------------------------------------------ pair action
describe("pairDevice Server Action", () => {
  const CH = t.challengeOf(SECRET);
  const pairRpc = vi.fn();
  const fd = (o: Record<string, string | string[]>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(o)) for (const x of [v].flat()) f.append(k, x);
    return f;
  };
  beforeEach(() => {
    pairRpc.mockReset().mockResolvedValue({ data: null, error: null });
    vi.mocked(auth.requireOfficer).mockReset().mockResolvedValue({ id: "u1", username: "ravi", fullName: "Ravi", hq: null });
    vi.mocked(auth.assertSameOrigin).mockReset().mockResolvedValue(undefined);
    vi.mocked(sb.createSupabase).mockReset().mockResolvedValue({ rpc: pairRpc } as never);
  });

  it("valid input → pair_device(p_device_id, p_challenge) with the session client, {done:true}", async () => {
    expect(await pairDevice(null, fd({ device: DEVICE, challenge: CH }))).toEqual({ done: true });
    expect(pairRpc).toHaveBeenCalledWith("pair_device", { p_device_id: DEVICE, p_challenge: CH });
    expect(auth.requireOfficer).toHaveBeenCalled();
    expect(auth.assertSameOrigin).toHaveBeenCalled();
  });

  it.each([
    ["missing both", {}],
    ["missing challenge", { device: DEVICE }],
    ["device not a uuid", { device: "not-a-uuid", challenge: CH }],
    ["device braces", { device: `{${DEVICE}}`, challenge: CH }],
    ["challenge 42", { device: DEVICE, challenge: CH.slice(1) }],
    ["challenge 44", { device: DEVICE, challenge: CH + "x" }],
    ["challenge padded", { device: DEVICE, challenge: CH.slice(1) + "=" }],
    ["challenge with newline", { device: DEVICE, challenge: CH.slice(1) + "\n" }],
    ["challenge empty", { device: DEVICE, challenge: "" }],
  ])("rejects %s before calling the RPC", async (_l, o) => {
    const r = await pairDevice(null, fd(o));
    expect(r).toEqual({ error: "This link is not valid. Close the app and open it again." });
    expect(pairRpc).not.toHaveBeenCalled();
    expect(sb.createSupabase).not.toHaveBeenCalled();
  });

  it("a file upload in place of the challenge is rejected before the RPC", async () => {
    const f = fd({ device: DEVICE });
    f.append("challenge", new Blob([CH]), "c.txt");
    expect(await pairDevice(null, f)).toHaveProperty("error");
    expect(pairRpc).not.toHaveBeenCalled();
  });

  it("not an officer (requireOfficer redirects/throws) → RPC never called", async () => {
    vi.mocked(auth.requireOfficer).mockRejectedValue(Object.assign(new Error("NEXT_REDIRECT /login"), { digest: "NEXT_REDIRECT" }));
    await expect(pairDevice(null, fd({ device: DEVICE, challenge: CH }))).rejects.toThrow("NEXT_REDIRECT");
    expect(pairRpc).not.toHaveBeenCalled();
  });

  it("cross-origin (assertSameOrigin throws) → RPC never called, error propagates", async () => {
    vi.mocked(auth.assertSameOrigin).mockRejectedValue(new Error("forbidden_origin"));
    await expect(pairDevice(null, fd({ device: DEVICE, challenge: CH }))).rejects.toThrow("forbidden_origin");
    expect(pairRpc).not.toHaveBeenCalled();
  });

  it.each([
    [{ message: "not_officer" }, "This account cannot link a phone."],
    [{ message: "bad_input" }, "This link is not valid. Close the app and open it again."],
    [{ message: "duplicate key value violates unique constraint tracker_devices_pkey" }, "Could not link the phone. Please try again."],
  ])("RPC error %j → user message without internal text", async (error, msg) => {
    pairRpc.mockResolvedValue({ data: null, error });
    const r = await pairDevice(null, fd({ device: DEVICE, challenge: CH }));
    expect(r).toEqual({ error: msg });
  });

  it("RPC throw → 'Service unavailable', never {done:true}", async () => {
    pairRpc.mockRejectedValue(new Error("fetch failed internal"));
    expect(await pairDevice(null, fd({ device: DEVICE, challenge: CH }))).toEqual({ error: "Service unavailable. Please try again shortly." });
  });
});
