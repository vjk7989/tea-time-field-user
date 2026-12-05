// Android tracker edge cases for auth and middleware: open-redirect attempts through the pairing `next` link,
// the login redirect keeping only a well-formed pair query, and the tracker/assetlinks session bypass (no GoTrue
// call, no cookies, CSP kept) without widening it to other /api paths by prefix or path tricks.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFake, type Fake } from "./fake-supabase/handler.ts";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: vi.fn(), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/env", () => ({
  env: () => ({ PUBLIC_ORIGIN: "https://field.example", SUPABASE_URL: "http://127.0.0.1:54329", SUPABASE_ANON_KEY: "k" }),
}));

const { safeNext, isAllowedNext } = await import("@/lib/auth");
const { middleware } = await import("@/middleware");
const { AUTH_COOKIE } = await import("@/lib/supabase/server");
const { claimBody } = await import("@/lib/tracker");
const { NextRequest } = await import("next/server");

const ORIGIN = "https://field.example";
const DOMAIN = "users.field-assist.internal";
const DEVICE = "123e4567-e89b-42d3-a456-426614174000";
const CH = "Ab9_-".repeat(8) + "xyz"; // 43 base64url chars
const LINK = `/app/pair?device=${DEVICE}&challenge=${CH}`;
let n = 0;

afterEach(() => vi.unstubAllGlobals());

// ------------------------------------------------------------------------------------------------ safeNext
describe("safeNext / isAllowedNext: pairing link", () => {
  it("accepts the canonical link, and the existing exact paths still work", () => {
    expect(safeNext(LINK)).toBe(LINK);
    expect(isAllowedNext(LINK)).toBe(true);
    for (const p of ["/", "/today", "/checkin", "/visits/new"]) expect(safeNext(p)).toBe(p);
  });

  it("accepts an upper-case uuid (hex is case-insensitive)", () => {
    const l = LINK.replace(DEVICE, DEVICE.toUpperCase());
    expect(safeNext(l)).toBe(l);
  });

  it.each([
    ["extra param after", `${LINK}&x=1`],
    ["extra param before", `/app/pair?x=1&device=${DEVICE}&challenge=${CH}`],
    ["next param smuggled", `${LINK}&next=//evil.com`],
    ["duplicate challenge", `${LINK}&challenge=${CH}`],
    ["duplicate device", `/app/pair?device=${DEVICE}&device=${DEVICE}&challenge=${CH}`],
    ["reordered params", `/app/pair?challenge=${CH}&device=${DEVICE}`],
    ["fragment", `${LINK}#x`],
    ["fragment with host", `${LINK}#//evil.com`],
    ["protocol-relative", `//evil.com${LINK}`],
    ["absolute https", `https://evil.com${LINK}`],
    ["absolute same origin", `${ORIGIN}${LINK}`],
    ["backslash host", `/\\evil.com${LINK}`],
    ["backslash path", LINK.replace("/app/pair", "\\app\\pair")],
    ["leading double slash path", `/${LINK}`],
    ["encoded slash in challenge", LINK.replace(`challenge=${CH.slice(0, 3)}`, "challenge=%2F")],
    ["encoded slash in path", LINK.replace("/app/pair", "/app%2Fpair")],
    ["encoded ampersand", LINK.replace("&challenge", "%26challenge")],
    ["encoded question mark", LINK.replace("?device", "%3Fdevice")],
    ["trailing slash on path", LINK.replace("/app/pair?", "/app/pair/?")],
    ["path traversal", LINK.replace("/app/pair", "/app/pair/../../evil")],
    ["semicolon separator", LINK.replace("&challenge", ";challenge")],
    ["challenge 42", LINK.replace(CH, CH.slice(1))],
    ["challenge 44", LINK.replace(CH, CH + "A")],
    ["challenge 1000", LINK.replace(CH, "A".repeat(1000))],
    ["challenge with =", LINK.replace(CH, CH.slice(1) + "=")],
    ["challenge with +", LINK.replace(CH, CH.slice(1) + "+")],
    ["challenge with /", LINK.replace(CH, CH.slice(1) + "/")],
    ["trailing newline", `${LINK}\n`],
    ["CRLF header injection", `${LINK}\r\nSet-Cookie: x=1`],
    ["leading space", ` ${LINK}`],
    ["trailing space", `${LINK} `],
    ["uuid without dashes", LINK.replace(DEVICE, DEVICE.replace(/-/g, ""))],
    ["uuid with braces", LINK.replace(DEVICE, `{${DEVICE}}`)],
    ["uuid one char short", LINK.replace(DEVICE, DEVICE.slice(1))],
    ["uuid non-hex", LINK.replace(DEVICE, DEVICE.replace(/^1/, "g"))],
    ["empty values", "/app/pair?device=&challenge="],
    ["bare /app/pair", "/app/pair"],
    ["bare /app", "/app"],
  ])("rejects %s", (_l, v) => {
    expect(safeNext(v)).toBe("/");
    expect(isAllowedNext(v)).toBe(false);
  });

  it.each([[null], [undefined], [123], [[LINK]], [{ toString: () => LINK }]])("non-string %j → /", (v) => {
    expect(safeNext(v)).toBe("/");
  });

  // Next.js routes are case-sensitive: /APP/PAIR is not the pairing page. Accepting it is harmless (same-origin
  // relative path) but means the allow-list is looser than the one page it exists for.
  it.each([
    ["upper-case path", LINK.replace("/app/pair", "/APP/PAIR")],
    ["upper-case param names", LINK.replace("device=", "DEVICE=").replace("challenge=", "CHALLENGE=")],
  ])("rejects %s (exact path and param names)", (_l, v) => {
    expect(safeNext(v)).toBe("/");
  });

  // Contract: device_id is a UUID v4. Whatever safeNext lets through should also pass the page/claim uuid check,
  // otherwise login lands the officer on "Link not valid".
  it("a uuid with an invalid variant nibble is treated the same by safeNext and the device schema", () => {
    const bad = "123e4567-e89b-42d3-c456-426614174000";
    const pageOk = claimBody.shape.device_id.safeParse(bad).success;
    expect(isAllowedNext(LINK.replace(DEVICE, bad))).toBe(pageOk);
  });
});

// ------------------------------------------------------------------------------------------------ middleware helpers
const mw = (fake: Fake, path: string, init: { cookie?: string; method?: string; headers?: Record<string, string> } = {}) => {
  vi.stubGlobal("fetch", fake.fetch);
  const headers: Record<string, string> = { ...init.headers };
  if (init.cookie) headers.cookie = init.cookie;
  return middleware(new NextRequest(`${ORIGIN}${path}`, { method: init.method ?? "GET", headers }));
};
function officer(fake: Fake, username: string, role = "officer") {
  const u = fake.addUser({ email: `${username}@${DOMAIN}`, password: "pw-good", role });
  (fake.state.tables.profiles ??= []).push({ id: u.id, username, full_name: "Ravi K", role, hq: "HQ", active: true });
  return u;
}
async function sessionCookie(fake: Fake, username: string) {
  const res = await fake.fetch(`http://127.0.0.1:54329/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: "k" },
    body: JSON.stringify({ email: `${username}@${DOMAIN}`, password: "pw-good" }),
  });
  const session = (await res.json()) as Record<string, unknown>;
  return `${AUTH_COOKIE}=base64-${Buffer.from(JSON.stringify(session)).toString("base64url")}`;
}
const nextParam = (r: Response) => new URL(r.headers.get("location")!).searchParams.get("next");

// ------------------------------------------------------------------------------------------------ login redirect
describe("middleware: anonymous /app/pair keeps only a well-formed pair query in next", () => {
  it("the pairing link → /login?next=<encoded link>, which round-trips through safeNext", async () => {
    const r = await mw(createFake({ anonKey: "k" }), LINK);
    expect(r.status).toBe(307);
    expect(r.headers.get("location")).toBe(`${ORIGIN}/login?next=${encodeURIComponent(LINK)}`);
    expect(safeNext(nextParam(r))).toBe(LINK);
    expect(r.headers.get("content-security-policy")).toBeTruthy();
  });

  it("the redirect origin ignores Host / X-Forwarded-Host", async () => {
    const r = await mw(createFake({ anonKey: "k" }), LINK, { headers: { host: "evil.example", "x-forwarded-host": "evil.example" } });
    expect(r.headers.get("location")!.startsWith(`${ORIGIN}/login?`)).toBe(true);
  });

  it.each([
    ["extra param", `${LINK}&x=1`],
    ["next smuggled", `${LINK}&next=%2F%2Fevil.com`],
    ["duplicate challenge", `${LINK}&challenge=${CH}`],
    ["challenge 44", LINK.replace(CH, CH + "A")],
    ["challenge 42", LINK.replace(CH, CH.slice(1))],
    ["percent-encoded challenge char", LINK.replace(`challenge=${CH[0]}`, `challenge=%${CH.charCodeAt(0).toString(16)}`)],
    ["trailing slash", LINK.replace("/app/pair?", "/app/pair/?")],
    ["no query", "/app/pair"],
    ["only next", "/app/pair?next=//evil.com"],
    ["subpath", `/app/pair/x?device=${DEVICE}&challenge=${CH}`],
  ])("%s → plain /login (no next)", async (_l, path) => {
    const r = await mw(createFake({ anonKey: "k" }), path);
    expect(r.status).toBe(307);
    expect(r.headers.get("location")).toBe(`${ORIGIN}/login`);
  });

  it("an existing allowed path still drops its query (no query smuggling via /today)", async () => {
    const r = await mw(createFake({ anonKey: "k" }), `/today?device=${DEVICE}&challenge=${CH}`);
    expect(r.headers.get("location")).toBe(`${ORIGIN}/login?next=%2Ftoday`);
  });

  it("a signed-in officer reaches /app/pair (no redirect)", async () => {
    const fake = createFake({ anonKey: "k" });
    const name = `ravi.${++n}`;
    officer(fake, name);
    const r = await mw(fake, LINK, { cookie: await sessionCookie(fake, name) });
    expect(r.headers.get("location")).toBeNull();
    expect(r.headers.get("x-middleware-next")).toBe("1");
  });
});

// ------------------------------------------------------------------------------------------------ tracker bypass
const BYPASS: [string, string][] = [
  ["POST", "/api/tracker/claim"],
  ["GET", "/api/tracker/status"],
  ["POST", "/api/tracker/pings"],
  ["GET", "/api/tracker/status?x=1"],
  ["GET", "/.well-known/assetlinks.json"],
];

describe("middleware: tracker routes and assetlinks bypass the session", () => {
  it.each(BYPASS)("%s %s anonymous → passes through with CSP, no GoTrue call, no cookies, no CORS", async (method, path) => {
    const fake = createFake({ anonKey: "k" });
    const r = await mw(fake, path, { method });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-middleware-next")).toBe("1");
    expect(r.headers.get("location")).toBeNull();
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(r.headers.getSetCookie()).toEqual([]);
    for (const [k] of r.headers) expect(k).not.toMatch(/^access-control-/);
    expect(fake.calls).toEqual([]);
  });

  it.each(BYPASS)("%s %s with a valid officer cookie → no session refresh, no cookie written or cleared", async (method, path) => {
    const fake = createFake({ anonKey: "k" });
    const name = `ravi.${++n}`;
    officer(fake, name);
    const cookie = await sessionCookie(fake, name);
    fake.calls.length = 0;
    const r = await mw(fake, path, { method, cookie: `${cookie}; ${AUTH_COOKIE}.1=stale` });
    expect(r.headers.get("x-middleware-next")).toBe("1");
    expect(r.headers.getSetCookie()).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it("an admin (non-officer) session on a tracker route is not signed out or cleared there", async () => {
    const fake = createFake({ anonKey: "k" });
    const name = `boss.${++n}`;
    officer(fake, name, "admin");
    const cookie = await sessionCookie(fake, name);
    const before = Object.keys(fake.state.sessions).length;
    const r = await mw(fake, "/api/tracker/status", { cookie });
    expect(r.headers.get("x-middleware-next")).toBe("1");
    expect(r.headers.getSetCookie()).toEqual([]);
    expect(Object.keys(fake.state.sessions)).toHaveLength(before);
  });

  it("GoTrue being down does not affect tracker routes (no 503 from the middleware)", async () => {
    const fake = createFake({ anonKey: "k" });
    fake.failNext("/auth/v1", { timeout: true });
    const r = await mw(fake, "/api/tracker/status", { cookie: `${AUTH_COOKIE}=base64-xxx` });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-middleware-next")).toBe("1");
  });

  it.each([
    "/api/tracker",
    "/api/trackerX",
    "/api/tracker-claim",
    "/api/tracker../ping",
    "/api/tracker/../ping",
    "/api/tracker/%2e%2e/ping",
    "/api/tracker/./../ping",
    "/api/tracker%2fclaim",
    "/api/tracker%2Fclaim",
    "/api/Tracker/claim",
    "/api/ping?x=/api/tracker/claim",
    "/api/ping#/api/tracker/claim",
  ])("%s is NOT bypassed: anonymous → 401 JSON from the middleware", async (path) => {
    const r = await mw(createFake({ anonKey: "k" }), path, { method: "POST" });
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: "unauthorized" });
  });

  it.each(["/.well-known/assetlinks.json/", "/.well-known/assetlinks.jsonx", "/.well-known/assetlinks.json.bak", "/.well-known/x/../assetlinks.jsonx"])(
    "%s is not the assetlinks bypass (session is checked)",
    async (path) => {
      const fake = createFake({ anonKey: "k" });
      const name = `ravi.${++n}`;
      officer(fake, name);
      const cookie = await sessionCookie(fake, name);
      fake.calls.length = 0;
      const r = await mw(fake, path, { cookie });
      expect(r.headers.get("location")).toBeNull();
      expect(fake.calls.some((c) => c.path.startsWith("/auth/v1/user"))).toBe(true); // the normal session check ran
    },
  );

  it("/app/pair itself is still protected (not part of the bypass)", async () => {
    const r = await mw(createFake({ anonKey: "k" }), LINK);
    expect(r.status).toBe(307);
  });
});
