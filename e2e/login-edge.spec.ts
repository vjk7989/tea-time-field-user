// T1.5a edge cases (e2e): open redirect via next, raw Set-Cookie flags, session fixation with chunks,
// refresh failure / refresh carry-over, role sign-out from middleware, cross-IP username lockout,
// /api 401 JSON, Host-header redirects, 404 CSP, layout at 375/1280 and axe on /login states.
// Users are added through the fake's admin API (no reseed), so this file does not wipe other specs' state.
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { AUTH_COOKIE_NAME, axeClean, noHorizontalScroll } from "./helpers";

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT || 54329}`;
const DOMAIN = "users.field-assist.internal";
const AUTH = AUTH_COOKIE_NAME;
const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const SERVICE = `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u({ role: "service_role", exp: 4102444800 })}.sig`;
const svcHeaders = { authorization: `Bearer ${SERVICE}`, apikey: "canary-anon-key", "content-type": "application/json" };

async function mkUser(prefix: string, opts: { role?: string | null; active?: boolean } = {}) {
  const name = `${prefix}${randomUUID().slice(0, 8)}`;
  const role = opts.role === undefined ? "officer" : opts.role;
  const res = await fetch(`${FAKE}/auth/v1/admin/users`, {
    method: "POST",
    headers: svcHeaders,
    body: JSON.stringify({ email: `${name}@${DOMAIN}`, password: "password", app_metadata: role ? { role } : {} }),
  });
  expect(res.status).toBe(200);
  const { id } = (await res.json()) as { id: string };
  const p = await fetch(`${FAKE}/rest/v1/profiles`, {
    method: "POST",
    headers: svcHeaders,
    body: JSON.stringify({ id, username: name, full_name: "Edge Person", role: role || null, hq: "HQ", active: opts.active ?? true }),
  });
  expect(p.status).toBe(201);
  return name;
}

/** A session cookie value minted straight from the fake (as @supabase/ssr stores it). */
async function mintCookie(name: string) {
  const res = await fetch(`${FAKE}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: "canary-anon-key" },
    body: JSON.stringify({ email: `${name}@${DOMAIN}`, password: "password" }),
  });
  return `base64-${Buffer.from(await res.text()).toString("base64url")}`;
}

const cookie = (name: string, value: string) => ({ name, value, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" as const });
const authCookies = (ctx: BrowserContext) => ctx.cookies().then((c) => c.filter((x) => x.name.startsWith(AUTH)));
const readSession = async (ctx: BrowserContext) => {
  const joined = (await authCookies(ctx)).sort((a, b) => a.name.localeCompare(b.name)).map((c) => c.value).join("");
  return JSON.parse(Buffer.from(joined.replace(/^base64-/, ""), "base64url").toString("utf8")) as Record<string, unknown>;
};
async function replaceSession(ctx: BrowserContext, s: Record<string, unknown>) {
  await ctx.clearCookies();
  await ctx.addCookies([cookie(AUTH, `base64-${Buffer.from(JSON.stringify(s)).toString("base64url")}`)]);
}
async function submit(page: Page, username: string, password: string) {
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

// ------------------------------------------------------------------------------------------------ stateless
test.describe("next sanitising on /login (hidden field)", () => {
  for (const [q, expected] of [
    ["next=%2Fcheckin", "/checkin"],
    ["next=%2Fvisits%2Fnew", "/visits/new"],
    ["next=%252F%252Fevil.com", "/"],
    ["next=%2F%2Fevil.com", "/"],
    ["next=%2F%5Cevil.com", "/"],
    ["next=%5C%5Cevil.com", "/"],
    ["next=%2F%2F%2Fevil.com", "/"],
    ["next=%20%2Ftoday", "/"],
    ["next=%2Ftoday%20", "/"],
    ["next=%09%2Ftoday", "/"],
    ["next=%2Ftoday%0A", "/"],
    ["next=%EF%BC%8Ftoday", "/"],
    ["next=%2Ftoday%23x", "/"],
    ["next=javascript%3Aalert(1)", "/"],
    ["next=%2Ftoday&next=%2F%2Fevil.com", "/"],
    ["next=", "/"],
  ] as const) {
    test(`?${q} → ${expected}`, async ({ page }) => {
      await page.goto(`/login?${q}`);
      await expect(page.locator("input[name=next]")).toHaveValue(expected);
    });
  }
});

test.describe("middleware responses (anonymous)", () => {
  test("/today redirect uses PUBLIC_ORIGIN even with a spoofed X-Forwarded-Host", async ({ request, baseURL }) => {
    const r = await request.get("/today", { maxRedirects: 0, headers: { "x-forwarded-host": "evil.example", "x-forwarded-proto": "https" } });
    expect(r.status()).toBe(307);
    expect(r.headers()["location"]).toBe(`${baseURL}/login?next=%2Ftoday`);
    expect(r.headers()["content-security-policy"]).toContain("default-src 'none'");
  });

  test("/visits (not allow-listed) redirects without next; /todayx is a 404 with CSP", async ({ request, baseURL }) => {
    const v = await request.get("/visits", { maxRedirects: 0 });
    expect(new URL(v.headers()["location"]!, baseURL).href).toBe(`${baseURL}/login`); // Next relativises same-origin Locations
    const x = await request.get("/todayx", { maxRedirects: 0 });
    expect(x.status()).toBe(404);
    expect(x.headers()["content-security-policy"]).toContain("default-src 'none'");
  });

  for (const method of ["GET", "POST"] as const) {
    test(`${method} /api/* anonymous → 401 JSON with CSP, no redirect`, async ({ request }) => {
      for (const p of ["/api/ping", "/api/does-not-exist"]) {
        const r = await request.fetch(p, { method, maxRedirects: 0 });
        expect(r.status()).toBe(401);
        expect(r.headers()["content-type"]).toMatch(/^application\/json/);
        expect(await r.json()).toEqual({ error: "unauthorized" });
        expect(r.headers()["content-security-policy"]).toBeTruthy();
      }
    });
  }

  test("an anonymous GET /login sets no auth cookie", async ({ request }) => {
    const r = await request.get("/login");
    expect(r.headersArray().filter((h) => h.name.toLowerCase() === "set-cookie" && h.value.startsWith(AUTH))).toEqual([]);
  });
});

test.describe("layout and a11y", () => {
  test("375: single column; 1280: centred card ≤ 420; green full-width button", async ({ page }) => {
    await page.goto("/login");
    const width = page.viewportSize()!.width;
    const u = (await page.getByLabel("Username").boundingBox())!;
    const p = (await page.getByLabel("Password").boundingBox())!;
    const btn = page.getByRole("button", { name: "Sign in" });
    const b = (await btn.boundingBox())!;
    expect(Math.abs(u.x - p.x)).toBeLessThan(1);
    expect(p.y).toBeGreaterThan(u.y + u.height - 1);
    expect(Math.abs(b.width - u.width)).toBeLessThan(2);
    const main = (await page.locator("main").boundingBox())!;
    if (width >= 1280) {
      expect(main.width).toBeLessThanOrEqual(420);
      expect(Math.abs(main.x - (width - main.x - main.width))).toBeLessThan(2);
    } else {
      expect(width).toBe(375);
      expect(main.x).toBeLessThan(1);
    }
    const bg = await btn.evaluate((e) => getComputedStyle(e).backgroundColor);
    const [r, g, bl] = (bg.match(/[\d.]+/g) ?? []).map(Number);
    expect(g!).toBeGreaterThan(r!);
    expect(g!).toBeGreaterThan(bl!);
    await expect(page.locator("main svg, main img").first()).toBeVisible(); // lock-up mark
    await noHorizontalScroll(page);
  });

  test("axe clean with the refusal notice shown", async ({ page }) => {
    await page.goto("/login?e=inactive");
    await expect(page.locator("p[role=alert]")).toHaveText("This account cannot sign in here.");
    await axeClean(page);
  });

  test("axe clean with the pointer resting on the Sign in button (hover state)", async ({ page }) => {
    await page.goto("/login");
    await page.getByRole("button", { name: "Sign in" }).hover();
    await axeClean(page);
  });
});

// ------------------------------------------------------------------------------------------------ stateful
test.describe("sessions (desktop only, serial)", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "stateful: one project"));

  test("raw Set-Cookie on login: auth cookie*, HttpOnly, Secure, SameSite=Lax, Path=/, no Domain", async ({ page }) => {
    const name = await mkUser("edge.c.");
    await page.goto("/login");
    const post = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/login");
    await submit(page, name, "password");
    const res = await post;
    const set = (await res.headersArray()).filter((h) => h.name.toLowerCase() === "set-cookie").map((h) => h.value);
    const auth = set.filter((v) => v.startsWith(AUTH));
    expect(auth.length).toBeGreaterThan(0);
    for (const v of auth) {
      expect(v).toMatch(/;\s*HttpOnly/i);
      expect(v).toMatch(/;\s*Secure/i);
      expect(v).toMatch(/;\s*SameSite=Lax/i);
      expect(v).toMatch(/;\s*Path=\/(;|$)/i);
      expect(v).not.toMatch(/;\s*Domain=/i);
    }
    await expect(page).toHaveURL(/\/(today|checkin)$/);
  });

  test("session fixation: planted base cookie and chunk cookies are all gone after login", async ({ page }) => {
    const name = await mkUser("edge.f.");
    await page.context().addCookies([cookie(AUTH, "planted-0"), cookie(`${AUTH}.0`, "planted-1"), cookie(`${AUTH}.1`, "planted-2")]);
    await page.goto("/login");
    await submit(page, name, "password");
    await expect(page).toHaveURL(/\/(today|checkin)$/);
    const values = (await authCookies(page.context())).map((c) => c.value);
    expect(values.length).toBeGreaterThan(0);
    for (const v of values) expect(v).not.toMatch(/^planted/);
    expect((await readSession(page.context())).access_token).toBeTruthy();
  });

  test("signed in: /login?next=//evil.com goes to the app, not off-site", async ({ page }) => {
    const name = await mkUser("edge.n.");
    await page.goto("/login");
    await submit(page, name, "password");
    await expect(page).toHaveURL(/\/(today|checkin)$/);
    await page.goto("/login?next=%2F%2Fevil.com");
    await expect(page).toHaveURL(/^http:\/\/localhost:\d+\/(today|checkin)$/);
  });

  test("refresh-token failure mid-session → clean redirect to /login and the auth cookie is cleared", async ({ page }) => {
    const name = await mkUser("edge.r.");
    await page.goto("/login");
    await submit(page, name, "password");
    await expect(page).toHaveURL(/\/(today|checkin)$/);
    const s = await readSession(page.context());
    await replaceSession(page.context(), { ...s, expires_at: Math.floor(Date.now() / 1000) - 60, refresh_token: "bogus" });
    const res = await page.goto("/today");
    expect(res?.status()).toBeLessThan(500);
    await expect(page).toHaveURL(/\/login\?next=%2Ftoday$/);
    expect(await authCookies(page.context())).toEqual([]);
  });

  test("expired access token with a good refresh: refreshed and carried across the /login → / redirect", async ({ page }) => {
    const name = await mkUser("edge.k.");
    await page.goto("/login");
    await submit(page, name, "password");
    await expect(page).toHaveURL(/\/(today|checkin)$/);
    const s = await readSession(page.context());
    await replaceSession(page.context(), { ...s, expires_at: Math.floor(Date.now() / 1000) - 60 });
    await page.goto("/login");
    await expect(page).toHaveURL(/\/(today|checkin)$/);
    const after = await readSession(page.context());
    expect(after.refresh_token).not.toBe(s.refresh_token);
  });

  for (const [why, role] of [["admin", "admin"], ["missing role", null]] as const) {
    test(`${why} session cookie on /today → /login?e=role, refusal shown, no auth cookie`, async ({ page }) => {
      const name = await mkUser("edge.a.", { role });
      await page.context().addCookies([cookie(AUTH, await mintCookie(name))]);
      await page.goto("/today");
      await expect(page).toHaveURL(/\/login\?e=role$/);
      await expect(page.locator("p[role=alert]")).toHaveText("This account cannot sign in here.");
      expect(await authCookies(page.context())).toEqual([]);
    });
  }

  test("username lock is per client IP; error state is axe clean; password not echoed", async ({ page }) => {
    const ghost = `edge.ghost.${randomUUID().slice(0, 6)}`;
    await page.goto("/login");
    for (let i = 0; i < 5; i++) {
      await page.context().setExtraHTTPHeaders({ "x-forwarded-for": "198.51.100.10" });
      await submit(page, ghost, `bad-pass-${i}`);
      await expect(page.locator("p[role=alert]")).toHaveText("Wrong username or password.");
      if (i === 0) {
        expect(await page.getByLabel("Password").inputValue()).toBe("");
        expect(await page.content()).not.toContain("bad-pass-0");
        await page.mouse.move(0, 0); // hover contrast is checked separately
        await axeClean(page);
      }
      await page.goto("/login");
    }
    await submit(page, ghost, "bad-pass-6");
    await expect(page.locator("p[role=alert]")).toHaveText(/^Too many attempts, try again in \d+ min$/);
    await page.goto("/login");
    await page.context().setExtraHTTPHeaders({ "x-forwarded-for": "203.0.113.99" });
    await submit(page, ghost, "bad-pass-7");
    await expect(page.locator("p[role=alert]")).toHaveText("Wrong username or password.");
  });
});
