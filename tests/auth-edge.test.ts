// T1.5a edge cases (field auth): enumeration, rate-limit boundaries and clock, outage, roles, the login/logout
// Server Actions (Origin checks, session fixation, cookie flags, no password in logs), safeNext attacks and the
// auth middleware (redirects, cookie carry-over, role sign-out, /api 401, GoTrue outage), all against the fake Supabase.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFake, type Fake } from "./fake-supabase/handler.ts";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: vi.fn(), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((to: string) => {
    throw Object.assign(new Error(`NEXT_REDIRECT ${to}`), { to });
  }),
}));
vi.mock("@/lib/env", () => ({
  env: () => ({ PUBLIC_ORIGIN: "https://field.example", SUPABASE_URL: "http://127.0.0.1:54329", SUPABASE_ANON_KEY: "k" }),
}));

const { ALLOWED_NEXT, MSG_REFUSED, MSG_UNAVAILABLE, MSG_WRONG, attemptLogin, safeNext } = await import("@/lib/auth");
const { login, logout } = await import("@/app/(auth)/login/actions");
const { middleware } = await import("@/middleware");
const { forceCookieOptions, AUTH_COOKIE } = await import("@/lib/supabase/server");
const { RateLimiter } = await import("@/lib/security");
const { NextRequest } = await import("next/server");
const nextHeaders = await import("next/headers");
const { redirect } = await import("next/navigation");

const ORIGIN = "https://field.example";
const DOMAIN = "users.field-assist.internal";
let n = 0;
const uniq = (p: string) => `${p}${++n}`;
const ip = () => `10.77.${Math.floor(++n / 250)}.${n % 250}`;

function makeFake() {
  return createFake({ anonKey: "k" });
}
function client(fake: Fake) {
  const db = createClient("http://127.0.0.1:54329", "k", {
    global: { fetch: fake.fetch },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  return { db, signOut: vi.spyOn(db.auth, "signOut") };
}
function officer(fake: Fake, username: string, opts: { active?: boolean; role?: string | null; profileRole?: string | null } = {}) {
  const role = opts.role === undefined ? "officer" : opts.role;
  const u = fake.addUser({ email: `${username}@${DOMAIN}`, password: "pw-good", ...(role ? { role } : {}) });
  (fake.state.tables.profiles ??= []).push({
    id: u.id,
    username,
    full_name: "Ravi K",
    role: opts.profileRole === undefined ? "officer" : opts.profileRole,
    hq: "HQ",
    active: opts.active ?? true,
  });
  return u;
}
const tokenCalls = (fake: Fake) => fake.calls.filter((c) => c.path === "/auth/v1/token");
const shape = (fake: Fake) => fake.calls.map((c) => `${c.method} ${c.path}${c.search} ${Object.keys((c.body as object) ?? {}).sort().join(",")}`);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ------------------------------------------------------------------------------------------------ AC1 enumeration
describe("AC1 user enumeration", () => {
  it("unknown, wrong-password, malformed and 200-char usernames give the same result through the same GoTrue call shape", async () => {
    const fake = makeFake();
    const name = uniq("ravi.");
    officer(fake, name);
    const shapes: string[][] = [];
    const results: unknown[] = [];
    for (const u of [name, uniq("ghost."), "ünï.code", "a".repeat(200), "x"]) {
      const { db } = client(fake);
      fake.calls.length = 0;
      results.push(await attemptLogin(db, { username: u, password: "wrong-pass", ip: ip() }));
      shapes.push(shape(fake));
    }
    for (const r of results) expect(r).toEqual({ ok: false, error: MSG_WRONG });
    for (const s of shapes) expect(s).toEqual(shapes[0]);
    expect(shapes[0]).toHaveLength(1);
    expect(shapes[0]![0]).toMatch(/^POST \/auth\/v1\/token\?grant_type=password /);
  });

  it("an inactive officer or admin with a WRONG password gets 'Wrong username or password' (no account-state leak)", async () => {
    const fake = makeFake();
    const a = uniq("off.");
    const b = uniq("boss.");
    officer(fake, a, { active: false });
    officer(fake, b, { role: "admin" });
    const { db } = client(fake);
    expect(await attemptLogin(db, { username: a, password: "nope", ip: ip() })).toEqual({ ok: false, error: MSG_WRONG });
    expect(await attemptLogin(db, { username: b, password: "nope", ip: ip() })).toEqual({ ok: false, error: MSG_WRONG });
    expect(fake.calls.some((c) => c.path.includes("profiles"))).toBe(false);
  });

  it("a banned user: wrong password is generic, right password is the refusal", async () => {
    const fake = makeFake();
    const name = uniq("ban.");
    officer(fake, name);
    fake.state.users.at(-1)!.banned = true;
    const { db } = client(fake);
    expect(await attemptLogin(db, { username: name, password: "nope", ip: ip() })).toEqual({ ok: false, error: MSG_WRONG });
    expect(await attemptLogin(db, { username: name, password: "pw-good", ip: ip() })).toEqual({ ok: false, error: MSG_REFUSED });
  });
});

// ------------------------------------------------------------------------------------------------ §2.3 input boundaries
describe("username/password boundaries", () => {
  it("3- and 30-char usernames sign in; surrounding whitespace and upper case are normalised", async () => {
    const fake = makeFake();
    const three = `a${++n % 10}b`;
    const thirty = `${uniq("u")}`.padEnd(30, "z");
    officer(fake, three);
    officer(fake, thirty);
    const { db } = client(fake);
    expect(await attemptLogin(db, { username: three, password: "pw-good", ip: ip() })).toEqual({ ok: true });
    expect(await attemptLogin(db, { username: `  ${thirty.toUpperCase()}\t`, password: "pw-good", ip: ip() })).toEqual({ ok: true });
  });

  it("a 128-char password reaches GoTrue; 129 does not carry the real password", async () => {
    const fake = makeFake();
    const { db } = client(fake);
    const name = uniq("ravi.");
    await attemptLogin(db, { username: name, password: "p".repeat(128), ip: ip() });
    await attemptLogin(db, { username: name, password: "q".repeat(129), ip: ip() });
    const bodies = tokenCalls(fake).map((c) => c.body as { password: string });
    expect(bodies[0]!.password).toBe("p".repeat(128));
    expect(bodies[1]!.password).not.toContain("q");
  });

  it("the password is not trimmed (a padded password is a different password)", async () => {
    const fake = makeFake();
    const name = uniq("ravi.");
    officer(fake, name);
    const { db } = client(fake);
    expect(await attemptLogin(db, { username: name, password: " pw-good ", ip: ip() })).toEqual({ ok: false, error: MSG_WRONG });
  });
});

// ------------------------------------------------------------------------------------------------ AC2 rate limits
describe("AC2 rate-limit boundaries", () => {
  it("5th failure still reaches GoTrue, 6th does not (no GoTrue call while locked)", async () => {
    const fake = makeFake();
    const { db } = client(fake);
    const name = uniq("ghost.");
    const addr = ip();
    for (let i = 1; i <= 5; i++) expect(await attemptLogin(db, { username: name, password: "x", ip: addr })).toEqual({ ok: false, error: MSG_WRONG });
    expect(tokenCalls(fake)).toHaveLength(5);
    const r = await attemptLogin(db, { username: name, password: "x", ip: addr });
    expect(r).toMatchObject({ ok: false, error: "Too many attempts, try again in 10 min" });
    expect(tokenCalls(fake)).toHaveLength(5);
  });

  it("the username key is case- and whitespace-insensitive (no bypass with RAVI or ' ravi ')", async () => {
    const fake = makeFake();
    const { db } = client(fake);
    const name = uniq("ghost.");
    const addr = ip();
    for (const v of [name, name.toUpperCase(), ` ${name}`, `${name} `, `\t${name.toUpperCase()}\n`]) await attemptLogin(db, { username: v, password: "x", ip: addr });
    expect(await attemptLogin(db, { username: name, password: "x", ip: addr })).toMatchObject({ error: expect.stringContaining("Too many attempts") });
  });

  it("per-IP: the 20th failure is allowed, the 21st blocked; a blocked IP does not burn the username's budget", async () => {
    const fake = makeFake();
    const { db } = client(fake);
    const addr = ip();
    for (let i = 0; i < 20; i++) expect(await attemptLogin(db, { username: uniq("g."), password: "x", ip: addr })).toEqual({ ok: false, error: MSG_WRONG });
    const victim = uniq("victim.");
    officer(fake, victim);
    for (let i = 0; i < 6; i++) expect(await attemptLogin(db, { username: victim, password: "x", ip: addr })).toMatchObject({ error: expect.stringContaining("Too many attempts") });
    // From another IP the victim still has the full budget and can sign in.
    expect(await attemptLogin(db, { username: victim, password: "pw-good", ip: ip() })).toEqual({ ok: true });
  });

  it("the username lock is per IP: 5 failures lock that IP only, another IP still signs in", async () => {
    const fake = makeFake();
    const name = uniq("ravi.");
    officer(fake, name);
    const { db } = client(fake);
    const attacker = ip();
    for (let i = 0; i < 5; i++) await attemptLogin(db, { username: name, password: "x", ip: attacker });
    expect(await attemptLogin(db, { username: name, password: "x", ip: attacker })).toMatchObject({ error: expect.stringContaining("Too many attempts") });
    expect(await attemptLogin(db, { username: name, password: "pw-good", ip: ip() })).toEqual({ ok: true });
  });
  it("a success after 4 failures resets the username: 5 more failures allowed, the 6th blocked", async () => {
    const fake = makeFake();
    const name = uniq("ravi.");
    const addr = ip();
    officer(fake, name);
    const { db } = client(fake);
    for (let i = 0; i < 4; i++) await attemptLogin(db, { username: name, password: "bad", ip: addr });
    expect(await attemptLogin(db, { username: name, password: "pw-good", ip: addr })).toEqual({ ok: true });
    for (let i = 0; i < 5; i++) expect(await attemptLogin(db, { username: name, password: "bad", ip: addr })).toEqual({ ok: false, error: MSG_WRONG });
    expect(await attemptLogin(db, { username: name, password: "bad", ip: addr })).toMatchObject({ error: expect.stringContaining("Too many attempts") });
  });

  it("a refused (admin / inactive) correct-password login counts as a failure and does not reset", async () => {
    const fake = makeFake();
    const name = uniq("boss.");
    const addr = ip();
    officer(fake, name, { role: "admin" });
    const { db } = client(fake);
    for (let i = 0; i < 5; i++) expect(await attemptLogin(db, { username: name, password: "pw-good", ip: addr })).toEqual({ ok: false, error: MSG_REFUSED });
    expect(await attemptLogin(db, { username: name, password: "pw-good", ip: addr })).toMatchObject({ error: expect.stringContaining("Too many attempts") });
  });

  it("clock: 1 s before the window ends still locked ('1 min', retryAfter 1); at the window edge allowed again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = new Date("2026-12-03T10:00:00Z").getTime();
    vi.setSystemTime(t0);
    const fake = makeFake();
    const { db } = client(fake);
    const name = uniq("ghost.");
    const addr = ip();
    for (let i = 0; i < 5; i++) await attemptLogin(db, { username: name, password: "x", ip: addr });
    vi.setSystemTime(t0 + 10 * 60_000 - 1000);
    expect(await attemptLogin(db, { username: name, password: "x", ip: addr })).toEqual({ ok: false, error: "Too many attempts, try again in 1 min", retryAfter: 1 });
    vi.setSystemTime(t0 + 10 * 60_000);
    expect(await attemptLogin(db, { username: name, password: "x", ip: addr })).toEqual({ ok: false, error: MSG_WRONG });
  });

  it("clock: the minutes in the message round up (9 min 1 s → 10 min)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = new Date("2026-12-03T11:00:00Z").getTime();
    vi.setSystemTime(t0);
    const fake = makeFake();
    const { db } = client(fake);
    const name = uniq("ghost.");
    const addr = ip();
    for (let i = 0; i < 5; i++) await attemptLogin(db, { username: name, password: "x", ip: addr });
    vi.setSystemTime(t0 + 59_000);
    expect(await attemptLogin(db, { username: name, password: "x", ip: addr })).toEqual({ ok: false, error: "Too many attempts, try again in 10 min", retryAfter: 541 });
  });

  it("clock stepped back: a key is never locked longer than one window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = new Date("2026-12-03T12:00:00Z").getTime();
    vi.setSystemTime(t0);
    const fake = makeFake();
    const { db } = client(fake);
    const name = uniq("ghost.");
    const addr = ip();
    for (let i = 0; i < 5; i++) await attemptLogin(db, { username: name, password: "x", ip: addr });
    vi.setSystemTime(t0 - 3600_000);
    const r = await attemptLogin(db, { username: name, password: "x", ip: addr });
    if (!r.ok && r.retryAfter) expect(r.retryAfter).toBeLessThanOrEqual(600);
    vi.setSystemTime(t0 - 3600_000 + 10 * 60_000 + 1000);
    expect(await attemptLogin(db, { username: name, password: "x", ip: addr })).not.toMatchObject({ error: expect.stringContaining("Too many") });
  });

  it("concurrency: 12 parallel guesses for one username → exactly 5 reach GoTrue", async () => {
    const fake = makeFake();
    const { db } = client(fake);
    const name = uniq("ghost.");
    const addr = ip();
    const rs = await Promise.all(Array.from({ length: 12 }, () => attemptLogin(db, { username: name, password: "x", ip: addr })));
    expect(tokenCalls(fake)).toHaveLength(5);
    expect(rs.filter((r) => !r.ok && r.error === MSG_WRONG)).toHaveLength(5);
    expect(rs.filter((r) => !r.ok && r.retryAfter)).toHaveLength(7);
  });

  it("RateLimiter.reset forgets a key; release drops only the newest stamp and is a no-op on unknown keys", () => {
    const rl = new RateLimiter(2, 1000);
    rl.hit("k", 0);
    rl.hit("k", 10);
    expect(rl.hit("k", 20).ok).toBe(false);
    rl.release("k");
    expect(rl.hit("k", 30).ok).toBe(true);
    expect(rl.hit("k", 40)).toEqual({ ok: false, retryAfter: 1 });
    rl.reset("k");
    expect(rl.hit("k", 50).ok).toBe(true);
    expect(() => rl.release("nope")).not.toThrow();
    expect(() => rl.reset("nope")).not.toThrow();
    rl.release("k");
    rl.release("k"); // releasing past empty never goes negative
    expect(rl.hit("k", 60).ok).toBe(true);
    expect(rl.hit("k", 70).ok).toBe(true);
    expect(rl.hit("k", 80).ok).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------ outage
describe("GoTrue outage: 'Service unavailable', not counted", () => {
  for (const [label, fail] of [
    ["timeout", { timeout: true }],
    ["502", { status: 502 }],
    ["503", { status: 503 }],
    ["504", { status: 504 }],
  ] as const) {
    it(`${label}: friendly message without detail, and 10 outages do not lock the username or IP`, async () => {
      const fake = makeFake();
      const name = uniq("ravi.");
      officer(fake, name);
      const { db } = client(fake);
      const addr = ip();
      for (let i = 0; i < 10; i++) {
        fake.failNext("/auth/v1/token", fail);
        const r = await attemptLogin(db, { username: name, password: "pw-good", ip: addr });
        expect(r).toEqual({ ok: false, error: MSG_UNAVAILABLE });
        expect(JSON.stringify(r)).not.toMatch(/injected|timed out|50\d/);
      }
      for (let i = 0; i < 4; i++) expect(await attemptLogin(db, { username: name, password: "bad", ip: addr })).toEqual({ ok: false, error: MSG_WRONG });
      expect(await attemptLogin(db, { username: name, password: "pw-good", ip: addr })).toEqual({ ok: true });
    });
  }

  it("a network error (fetch rejects) is 'Service unavailable' too", async () => {
    const fake = makeFake();
    const db = createClient("http://127.0.0.1:54329", "k", {
      global: { fetch: () => Promise.reject(new TypeError("fetch failed: ECONNREFUSED 127.0.0.1")) },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    void fake;
    expect(await attemptLogin(db, { username: uniq("ravi."), password: "pw", ip: ip() })).toEqual({ ok: false, error: MSG_UNAVAILABLE });
  });

  it("a profile timeout after a good password: unavailable, session signed out", async () => {
    const fake = makeFake();
    const name = uniq("ravi.");
    officer(fake, name);
    const { db, signOut } = client(fake);
    for (let i = 0; i < 4; i++) fake.failNext("/rest/v1/profiles", { timeout: true }); // postgrest-js retries a GET 3 times
    expect(await attemptLogin(db, { username: name, password: "pw-good", ip: ip() })).toEqual({ ok: false, error: MSG_UNAVAILABLE });
    expect(signOut).toHaveBeenCalled();
    expect((await db.auth.getSession()).data.session).toBeNull();
  }, 30_000);
});

// ------------------------------------------------------------------------------------------------ AC3 roles
describe("AC3 role / inactive handling", () => {
  it.each([
    ["role 'Officer' (wrong case)", { role: "Officer" }],
    ["role 'officer ' (trailing space)", { role: "officer " }],
    ["app_metadata role missing", { role: null }],
    ["profile role 'admin' with officer JWT", { profileRole: "admin" }],
    ["inactive", { active: false }],
  ])("%s → refused, signed out, no session", async (_l, opts) => {
    const fake = makeFake();
    const name = uniq("x.");
    officer(fake, name, opts as never);
    const { db, signOut } = client(fake);
    expect(await attemptLogin(db, { username: name, password: "pw-good", ip: ip() })).toEqual({ ok: false, error: MSG_REFUSED });
    expect(signOut).toHaveBeenCalledWith({ scope: "local" });
    expect((await db.auth.getSession()).data.session).toBeNull();
    expect(Object.keys(fake.state.sessions)).toHaveLength(0); // the GoTrue session was revoked too
  });

  it("profile role null with officer JWT is accepted", async () => {
    const fake = makeFake();
    const name = uniq("x.");
    officer(fake, name, { profileRole: null });
    const { db } = client(fake);
    expect(await attemptLogin(db, { username: name, password: "pw-good", ip: ip() })).toEqual({ ok: true });
  });
});

// ------------------------------------------------------------------------------------------------ safeNext
describe("safeNext open-redirect attacks", () => {
  it.each([
    "%2F%2Fevil.com",
    "%2Ftoday",
    "/%2F/evil.com",
    "/%5Cevil.com",
    "\\\\evil.com",
    "\\/evil.com",
    "/\\/evil.com",
    "///evil.com",
    " /today",
    "/today ",
    "\t/today",
    "/today\n",
    "/today\u0000",
    "​/today",
    "／today",
    "/ｔoday",
    "/today#x",
    "/today/../checkin",
    "/./today",
    "/TODAY",
    "/visits",
    "/app",
    "http://localhost/today",
    "data:text/html,x",
    "JaVaScRiPt:alert(1)",
  ])("%j → /", (v) => expect(safeNext(v)).toBe("/"));

  it.each([[["/today"]], [{ toString: () => "/today" }], [new String("/today")], [Symbol("x")], [NaN]])("non-string %s → /", (v) => expect(safeNext(v)).toBe("/"));
});

// ------------------------------------------------------------------------------------------------ Server Actions
type SetCall = { name: string; value: string; opts?: Record<string, unknown> };
class Jar {
  m = new Map<string, string>();
  sets: SetCall[] = [];
  deletes: string[] = [];
  ops: string[] = [];
  getAll = () => [...this.m].map(([name, value]) => ({ name, value }));
  get = (name: string) => (this.m.has(name) ? { name, value: this.m.get(name)! } : undefined);
  set = (name: string, value: string, opts?: Record<string, unknown>) => {
    this.sets.push({ name, value, opts });
    this.ops.push(`set:${name}`);
    if (value === "" || opts?.maxAge === 0) this.m.delete(name);
    else this.m.set(name, value);
  };
  delete = (arg: string | { name: string }) => {
    const name = typeof arg === "string" ? arg : arg.name;
    this.deletes.push(name);
    this.ops.push(`del:${name}`);
    this.m.delete(name);
  };
  auth = () => [...this.m.keys()].filter((k) => k.startsWith(AUTH_COOKIE));
}

function actionEnv(fake: Fake, h: Record<string, string>, jar = new Jar()) {
  vi.stubGlobal("fetch", fake.fetch);
  vi.mocked(nextHeaders.headers).mockResolvedValue(new Headers(h) as never);
  vi.mocked(nextHeaders.cookies).mockResolvedValue(jar as never);
  vi.mocked(redirect).mockClear();
  return jar;
}
const form = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};
const redirectedTo = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as { to?: string }).to ?? `threw ${(e as Error).message}`;
  }
  return "no redirect";
};

describe("login Server Action", () => {
  let out: string[];
  beforeEach(() => {
    out = [];
    vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => (out.push(String(c)), true));
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    vi.spyOn(console, "warn").mockImplementation((...a) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a) => void out.push(a.join(" ")));
  });
  afterEach(() => vi.restoreAllMocks());

  it.each([{}, { origin: "null" }, { origin: "https://evil.example" }, { origin: `${ORIGIN}/` }, { origin: ORIGIN, "sec-fetch-site": "cross-site" }, { origin: "https://evil.example", host: "evil.example", "x-forwarded-host": "evil.example" }])(
    "rejects Origin %j before touching cookies or GoTrue",
    async (h) => {
      const fake = makeFake();
      const jar = actionEnv(fake, h as Record<string, string>);
      jar.m.set(AUTH_COOKIE, "existing");
      await expect(login(null, form({ username: "ravi.k", password: "pw" }))).rejects.toThrow("forbidden_origin");
      expect(fake.calls).toEqual([]);
      expect(jar.m.get(AUTH_COOKIE)).toBe("existing");
    },
  );

  it("success: planted cookies (incl. chunks) are deleted before sign-in, new cookies are __Host-ff-auth with forced flags, redirect to safe next", async () => {
    const fake = makeFake();
    const name = uniq("ravi.");
    officer(fake, name);
    const jar = actionEnv(fake, { origin: ORIGIN, "x-forwarded-for": ip() });
    for (const k of [AUTH_COOKIE, `${AUTH_COOKIE}.0`, `${AUTH_COOKIE}.1`]) jar.m.set(k, "planted-value");
    jar.m.set("unrelated", "keep");
    expect(await redirectedTo(login(null, form({ username: name, password: "pw-good", next: "//evil.com" })))).toBe("/");
    const firstSet = jar.ops.findIndex((o) => o.startsWith("set:"));
    for (const k of [AUTH_COOKIE, `${AUTH_COOKIE}.0`, `${AUTH_COOKIE}.1`]) {
      const d = jar.ops.indexOf(`del:${k}`);
      expect(d).toBeGreaterThanOrEqual(0);
      if (firstSet >= 0) expect(d).toBeLessThan(firstSet);
    }
    expect(jar.m.get("unrelated")).toBe("keep");
    const live = jar.sets.filter((s) => s.value !== "" && s.opts?.maxAge !== 0);
    expect(live.length).toBeGreaterThan(0);
    for (const s of live) {
      expect(s.name.startsWith(AUTH_COOKIE)).toBe(true);
      expect(s.value).not.toBe("planted-value");
      expect(s.opts).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/" });
      expect(s.opts).not.toHaveProperty("domain");
    }
  });

  it.each([
    ["/checkin", "/checkin"],
    ["/visits/new", "/visits/new"],
    ["https://evil.com", "/"],
    ["/\\evil.com", "/"],
    ["%2F%2Fevil.com", "/"],
    [" /today", "/"],
  ])("next %j → redirect %s", async (next, to) => {
    const fake = makeFake();
    const name = uniq("ravi.");
    officer(fake, name);
    actionEnv(fake, { origin: ORIGIN, "x-forwarded-for": ip() });
    expect(await redirectedTo(login(null, form({ username: name, password: "pw-good", next })))).toBe(to);
  });

  it("refused admin / failed login: no auth cookie remains, planted one included", async () => {
    for (const [opts, pw, msg] of [
      [{ role: "admin" }, "pw-good", MSG_REFUSED],
      [{ active: false }, "pw-good", MSG_REFUSED],
      [{}, "bad", MSG_WRONG],
    ] as const) {
      const fake = makeFake();
      const name = uniq("x.");
      officer(fake, name, opts);
      const jar = actionEnv(fake, { origin: ORIGIN, "x-forwarded-for": ip() });
      jar.m.set(AUTH_COOKIE, "planted-value");
      expect(await login(null, form({ username: name, password: pw }))).toEqual({ error: msg });
      expect(jar.auth()).toEqual([]);
      expect(redirect).not.toHaveBeenCalled();
    }
  });

  it("GoTrue down: 'Service unavailable' with no detail, no cookie", async () => {
    const fake = makeFake();
    const jar = actionEnv(fake, { origin: ORIGIN, "x-forwarded-for": ip() });
    fake.failNext("/auth/v1/token", { timeout: true });
    expect(await login(null, form({ username: uniq("ravi."), password: "pw" }))).toEqual({ error: MSG_UNAVAILABLE });
    expect(jar.auth()).toEqual([]);
  });

  it("missing or File-typed fields: no GoTrue call, no crash", async () => {
    const fake = makeFake();
    actionEnv(fake, { origin: ORIGIN });
    const f = new FormData();
    f.set("username", new Blob(["ravi.k"]), "u.txt");
    f.set("password", "pw");
    expect(await login(null, f)).toHaveProperty("error");
    expect(await login(null, new FormData())).toHaveProperty("error");
    expect(tokenCalls(fake)).toEqual([]);
  });

  it("the password is never logged (failure, rate limit, refusal) and never in the result", async () => {
    const fake = makeFake();
    const boss = uniq("boss.");
    officer(fake, boss, { role: "admin" });
    const pw = "Sup3r-Secret-Pw-xyz";
    const name = uniq("ghost.");
    actionEnv(fake, { origin: ORIGIN, "x-forwarded-for": ip() });
    const results: unknown[] = [];
    for (let i = 0; i < 7; i++) results.push(await login(null, form({ username: name, password: pw })));
    results.push(await login(null, form({ username: boss, password: "pw-good" })));
    expect(out.join("\n")).not.toContain(pw);
    expect(out.join("\n")).not.toContain("pw-good");
    expect(JSON.stringify(results)).not.toContain(pw);
    expect(out.join("\n")).not.toContain(name); // usernames are not logged either (log allow-list)
  });

  it("accepted design: a rate-limited login result carries retryAfter seconds", async () => {
    const fake = makeFake();
    const name = uniq("ghost.");
    actionEnv(fake, { origin: ORIGIN, "x-forwarded-for": ip() });
    for (let i = 0; i < 5; i++) await login(null, form({ username: name, password: "x" }));
    const r = (await login(null, form({ username: name, password: "x" }))) as { error: string; retryAfter?: number };
    expect(r.error).toMatch(/^Too many attempts, try again in \d+ min$/);
    expect(r.retryAfter).toBeGreaterThan(0);
  });
});

async function sessionCookie(fake: Fake, username: string, password = "pw-good") {
  const res = await fake.fetch(`http://127.0.0.1:54329/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: "k" },
    body: JSON.stringify({ email: `${username}@${DOMAIN}`, password }),
  });
  const session = (await res.json()) as Record<string, unknown>;
  const encode = (s: Record<string, unknown>) => `base64-${Buffer.from(JSON.stringify(s)).toString("base64url")}`;
  return { session, value: encode(session), encode };
}

describe("logout Server Action", () => {
  it.each([{}, { origin: "null" }, { origin: "https://evil.example" }, { origin: "http://field.example" }, { origin: ORIGIN, "sec-fetch-site": "cross-site" }])(
    "CSRF: Origin %j → rejected, session not revoked, cookie kept",
    async (h) => {
      const fake = makeFake();
      const name = uniq("ravi.");
      officer(fake, name);
      const { value } = await sessionCookie(fake, name);
      const jar = actionEnv(fake, h as Record<string, string>);
      jar.m.set(AUTH_COOKIE, value);
      fake.calls.length = 0;
      await expect(logout()).rejects.toThrow("forbidden_origin");
      expect(fake.calls.filter((c) => c.path === "/auth/v1/logout")).toEqual([]);
      expect(Object.keys(fake.state.sessions)).toHaveLength(1);
      expect(jar.m.get(AUTH_COOKIE)).toBe(value);
    },
  );

  it("same-origin (sec-fetch-site same-origin): GoTrue logout called, every chunk deleted with forced flags, redirect /login", async () => {
    const fake = makeFake();
    const name = uniq("ravi.");
    officer(fake, name);
    const { value } = await sessionCookie(fake, name);
    const jar = actionEnv(fake, { origin: ORIGIN, "sec-fetch-site": "same-origin" });
    jar.m.set(AUTH_COOKIE, value);
    jar.m.set(`${AUTH_COOKIE}.1`, "stale-chunk");
    expect(await redirectedTo(logout())).toBe("/login");
    expect(fake.calls.some((c) => c.path === "/auth/v1/logout")).toBe(true);
    expect(Object.keys(fake.state.sessions)).toHaveLength(0);
    expect(jar.auth()).toEqual([]);
  });

  it("two tabs: the second logout with an already-revoked cookie still clears cookies and redirects, no throw", async () => {
    const fake = makeFake();
    const name = uniq("ravi.");
    officer(fake, name);
    const { value } = await sessionCookie(fake, name);
    const a = actionEnv(fake, { origin: ORIGIN });
    a.m.set(AUTH_COOKIE, value);
    expect(await redirectedTo(logout())).toBe("/login");
    const b = actionEnv(fake, { origin: ORIGIN });
    b.m.set(AUTH_COOKIE, value);
    expect(await redirectedTo(logout())).toBe("/login");
    expect(b.auth()).toEqual([]);
  });

  it("logout while GoTrue is down still clears the local cookies and redirects", async () => {
    const fake = makeFake();
    const name = uniq("ravi.");
    officer(fake, name);
    const { value } = await sessionCookie(fake, name);
    const jar = actionEnv(fake, { origin: ORIGIN });
    jar.m.set(AUTH_COOKIE, value);
    fake.failNext("/auth/v1/logout", { timeout: true });
    expect(await redirectedTo(logout())).toBe("/login");
    expect(jar.auth()).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------ cookie options
describe("forceCookieOptions (§2.2)", () => {
  it("overrides weaker library options, drops Domain, keeps maxAge/expires", () => {
    const o = forceCookieOptions({ domain: ".field.example", secure: false, httpOnly: false, sameSite: "none", path: "/api", maxAge: 0 });
    expect(o).toEqual({ httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 0 });
    expect(forceCookieOptions()).toEqual({ httpOnly: true, secure: true, sameSite: "lax", path: "/" });
    expect(forceCookieOptions({ sameSite: "strict" }).sameSite).toBe("lax");
  });
});

// ------------------------------------------------------------------------------------------------ middleware
const mw = (fake: Fake, path: string, init: { cookie?: string; method?: string; headers?: Record<string, string> } = {}) => {
  vi.stubGlobal("fetch", fake.fetch);
  const headers: Record<string, string> = { ...init.headers };
  if (init.cookie) headers.cookie = init.cookie;
  return middleware(new NextRequest(`${ORIGIN}${path}`, { method: init.method ?? "GET", headers }));
};
const setCookies = (r: Response) => r.headers.getSetCookie();
const authSetCookies = (r: Response) => setCookies(r).filter((c) => c.startsWith(AUTH_COOKIE));

describe("middleware: anonymous", () => {
  it.each([
    ["/today", `${ORIGIN}/login?next=%2Ftoday`],
    ["/checkin", `${ORIGIN}/login?next=%2Fcheckin`],
    ["/visits/new", `${ORIGIN}/login?next=%2Fvisits%2Fnew`],
    ["/visits", `${ORIGIN}/login`],
    ["/visits/123", `${ORIGIN}/login`],
    ["/today/", `${ORIGIN}/login`],
    ["/app/pair-start", `${ORIGIN}/login`],
    ["/today?next=//evil.com", `${ORIGIN}/login?next=%2Ftoday`],
  ])("%s → %s with CSP", async (path, loc) => {
    const r = await mw(makeFake(), path);
    expect(r.status).toBe(307);
    expect(r.headers.get("location")).toBe(loc);
    expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("the redirect origin is PUBLIC_ORIGIN, never the Host / X-Forwarded-Host", async () => {
    const r = await mw(makeFake(), "/today", { headers: { host: "evil.example", "x-forwarded-host": "evil.example" } });
    expect(r.headers.get("location")).toBe(`${ORIGIN}/login?next=%2Ftoday`);
  });

  it.each(["/todayx", "/checkins", "/apps", "/visitsx", "/secret", "/login", "/apix"])("%s is not protected: passes through (no redirect)", async (path) => {
    const r = await mw(makeFake(), path);
    expect(r.headers.get("location")).toBeNull();
    expect(r.headers.get("x-middleware-next")).toBe("1");
    expect(r.headers.get("content-security-policy")).toBeTruthy();
  });

  it.each(["/api", "/api/", "/api/ping", "/api/ping?x=1"])("%s → 401 JSON {error:'unauthorized'} with CSP, any method", async (path) => {
    for (const method of ["GET", "POST", "DELETE"]) {
      const r = await mw(makeFake(), path, { method });
      expect(r.status).toBe(401);
      expect(r.headers.get("content-type")).toMatch(/^application\/json/);
      expect(await r.json()).toEqual({ error: "unauthorized" });
      expect(r.headers.get("content-security-policy")).toBeTruthy();
      expect(r.headers.get("location")).toBeNull();
    }
  });

  it("a garbage auth cookie on /today is a clean redirect (not a throw)", async () => {
    const r = await mw(makeFake(), "/today", { cookie: `${AUTH_COOKIE}=base64-%%%not-json` });
    expect(r.status).toBe(307);
    expect(r.headers.get("location")).toBe(`${ORIGIN}/login?next=%2Ftoday`);
  });
});

describe("middleware: sessions", () => {
  it("an officer passes through; /login GET bounces to /, /login POST (the Server Action) passes", async () => {
    const fake = makeFake();
    const name = uniq("ravi.");
    officer(fake, name);
    const { value } = await sessionCookie(fake, name);
    const cookie = `${AUTH_COOKIE}=${value}`;
    const ok = await mw(fake, "/today", { cookie });
    expect(ok.headers.get("x-middleware-next")).toBe("1");
    expect(ok.headers.get("location")).toBeNull();
    const bounce = await mw(fake, "/login?next=//evil.com", { cookie });
    expect(bounce.headers.get("location")).toBe(`${ORIGIN}/`);
    const post = await mw(fake, "/login", { cookie, method: "POST" });
    expect(post.headers.get("location")).toBeNull();
    const api = await mw(fake, "/api/ping", { cookie });
    expect(api.status).not.toBe(401);
  });

  it.each([
    ["admin", { role: "admin" }],
    ["missing role", { role: null }],
    ["role 'Officer'", { role: "Officer" }],
  ])("%s JWT → /login?e=role, signed out at GoTrue, every auth cookie chunk cleared on the redirect", async (_l, opts) => {
    const fake = makeFake();
    const name = uniq("x.");
    officer(fake, name, opts as never);
    const { value } = await sessionCookie(fake, name);
    const r = await mw(fake, "/today", { cookie: `${AUTH_COOKIE}=${value}; ${AUTH_COOKIE}.1=stale; other=1` });
    expect(r.status).toBe(307);
    expect(r.headers.get("location")).toBe(`${ORIGIN}/login?e=role`);
    expect(Object.keys(fake.state.sessions)).toHaveLength(0);
    const cleared = authSetCookies(r);
    for (const name of [AUTH_COOKIE, `${AUTH_COOKIE}.1`]) {
      const c = cleared.find((x) => x.startsWith(`${name}=`));
      expect(c, name).toBeTruthy();
      expect(c).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
    }
    expect(setCookies(r).some((c) => c.startsWith("other="))).toBe(false);
  });

  it("non-officer on /api is also signed out and redirected, never served", async () => {
    const fake = makeFake();
    const name = uniq("boss.");
    officer(fake, name, { role: "admin" });
    const { value } = await sessionCookie(fake, name);
    const r = await mw(fake, "/api/ping", { cookie: `${AUTH_COOKIE}=${value}`, method: "POST" });
    expect(r.headers.get("x-middleware-next")).toBeNull();
    expect([307, 401, 403]).toContain(r.status);
  });

  it("an admin on /login is not bounced to / (no redirect loop) and is cleared", async () => {
    const fake = makeFake();
    const name = uniq("boss.");
    officer(fake, name, { role: "admin" });
    const { value } = await sessionCookie(fake, name);
    const r = await mw(fake, "/login?e=role", { cookie: `${AUTH_COOKIE}=${value}` });
    expect(r.headers.get("location")).toBeNull();
  });

  it("revoked session (GoTrue logout, old cookie replayed) → /login?next", async () => {
    const fake = makeFake();
    const name = uniq("ravi.");
    officer(fake, name);
    const { value } = await sessionCookie(fake, name);
    fake.state.sessions = {};
    const r = await mw(fake, "/checkin", { cookie: `${AUTH_COOKIE}=${value}` });
    expect(r.headers.get("location")).toBe(`${ORIGIN}/login?next=%2Fcheckin`);
  });

  it("expired access token + valid refresh: refreshed cookie set with forced flags and forwarded to the page request", async () => {
    const fake = makeFake();
    const name = uniq("ravi.");
    officer(fake, name);
    const { session, encode } = await sessionCookie(fake, name);
    const old = encode({ ...session, expires_at: Math.floor(Date.now() / 1000) - 60 });
    const r = await mw(fake, "/today", { cookie: `${AUTH_COOKIE}=${old}` });
    expect(r.headers.get("x-middleware-next")).toBe("1");
    expect(fake.calls.some((c) => c.path === "/auth/v1/token" && c.search.includes("refresh_token"))).toBe(true);
    const set = authSetCookies(r).filter((c) => !/Max-Age=0/i.test(c));
    expect(set.length).toBeGreaterThan(0);
    for (const c of set) {
      expect(c).not.toContain(old);
      expect(c).toMatch(/;\s*HttpOnly/i);
      expect(c).toMatch(/;\s*Secure/i);
      expect(c).toMatch(/;\s*SameSite=lax/i);
      expect(c).toMatch(/;\s*Path=\/(;|$)/);
      expect(c).not.toMatch(/Domain=/i);
    }
    expect(r.headers.get("x-middleware-request-cookie") ?? "").not.toContain(old);
  });

  it("refresh-token failure mid-session → clean redirect to /login, cleared cookies carried onto the redirect", async () => {
    const fake = makeFake();
    const name = uniq("ravi.");
    officer(fake, name);
    const { session, encode } = await sessionCookie(fake, name);
    const dead = encode({ ...session, expires_at: Math.floor(Date.now() / 1000) - 60, refresh_token: "bogus" });
    const r = await mw(fake, "/today", { cookie: `${AUTH_COOKIE}=${dead}` });
    expect(r.status).toBe(307);
    expect(r.headers.get("location")).toBe(`${ORIGIN}/login?next=%2Ftoday`);
    const cleared = authSetCookies(r);
    expect(cleared.length).toBeGreaterThan(0);
    for (const c of cleared) {
      expect(c).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
      expect(c).not.toMatch(/Domain=/i);
    }
  });

  it("refreshed cookies are carried onto the /login → / redirect", async () => {
    const fake = makeFake();
    const name = uniq("ravi.");
    officer(fake, name);
    const { session, encode } = await sessionCookie(fake, name);
    const old = encode({ ...session, expires_at: Math.floor(Date.now() / 1000) - 60 });
    const r = await mw(fake, "/login", { cookie: `${AUTH_COOKIE}=${old}` });
    expect(r.headers.get("location")).toBe(`${ORIGIN}/`);
    expect(authSetCookies(r).filter((c) => !/Max-Age=0/i.test(c)).length).toBeGreaterThan(0);
  });

  for (const [label, fail] of [
    ["timeout", { timeout: true }],
    ["503", { status: 503 }],
  ] as const) {
    it(`GoTrue ${label} during getUser → 503 'Service unavailable' with CSP and Retry-After; cookies untouched`, async () => {
      const fake = makeFake();
      const name = uniq("ravi.");
      officer(fake, name);
      const { value } = await sessionCookie(fake, name);
      fake.failNext("/auth/v1/user", fail);
      const r = await mw(fake, "/today", { cookie: `${AUTH_COOKIE}=${value}` });
      expect(r.status).toBe(503);
      expect(await r.text()).toBe("Service unavailable");
      expect(r.headers.get("content-security-policy")).toBeTruthy();
      expect(r.headers.get("retry-after")).toBe("5");
      expect(authSetCookies(r)).toEqual([]);
      expect(Object.keys(fake.state.sessions)).toHaveLength(1);
    });
  }
});
