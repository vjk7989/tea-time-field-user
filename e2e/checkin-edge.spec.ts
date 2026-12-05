// T2.1b edge cases (e2e, production server): routing of / and /checkin by session and attendance, day-details
// limits and escaping in the browser, joint toggle hidden fields, friendly errors in role=alert, rate limit on the
// 6th attempt, origin refusal on a replayed action, anonymous action POSTs, sign out from two tabs, the csrf meta,
// non-officer /api 401 with cookies cleared, /api/ping 413, layout at 375/1280 (no scroll, axe, focus order, 19px
// lock-up). Users are added through the fake's admin API (no reseed), so this file does not wipe other specs' state.
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { AUTH_COOKIE_NAME, axeClean, loginAs, noHorizontalScroll, shot } from "./helpers";

test.skip(process.env.E2E_DEV === "1", "targets the production server");
test.use({ geolocation: { latitude: 12.9716, longitude: 77.5946, accuracy: 10 }, permissions: ["geolocation"] });

const APP_PORT = Number(process.env.E2E_APP_PORT) || 3100;
const ORIGIN = `http://localhost:${APP_PORT}`;
const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT || 54329}`;
const DOMAIN = "users.field-assist.internal";
const AUTH = AUTH_COOKIE_NAME;
const LEAK = /\bat \S+ \(|node_modules|[A-Z]:\\|webpack-internal|\.tsx?:\d+|PGRST|P0001|Could not find the function|injected|SUPABASE_|CSRF_SECRET/;
const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const SERVICE = `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u({ role: "service_role", exp: 4102444800 })}.sig`;
const svc = { authorization: `Bearer ${SERVICE}`, apikey: "canary-anon-key", "content-type": "application/json" };
const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

async function mkUser(prefix: string, opts: { role?: string | null; active?: boolean } = {}) {
  const name = `${prefix}${randomUUID().slice(0, 8)}`;
  const role = opts.role === undefined ? "officer" : opts.role;
  const res = await fetch(`${FAKE}/auth/v1/admin/users`, {
    method: "POST",
    headers: svc,
    body: JSON.stringify({ email: `${name}@${DOMAIN}`, password: "password", app_metadata: role ? { role } : {} }),
  });
  expect(res.status).toBe(200);
  const { id } = (await res.json()) as { id: string };
  const p = await fetch(`${FAKE}/rest/v1/profiles`, {
    method: "POST",
    headers: svc,
    body: JSON.stringify({ id, username: name, full_name: "Edge Person", role: role || null, hq: "Mysuru", active: opts.active ?? true }),
  });
  expect(p.status).toBe(201);
  return { name, id };
}
async function addAttendance(officerId: string, workDate: string, beat = "B", distributor = "D") {
  const r = await fetch(`${FAKE}/rest/v1/attendance`, {
    method: "POST",
    headers: svc,
    body: JSON.stringify({ id: randomUUID(), officer_id: officerId, work_date: workDate, beat, distributor_name: distributor }),
  });
  expect(r.status).toBe(201);
}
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

async function signIn(page: Page, name: string) {
  await loginAs(page, name);
  await page.waitForURL(/\/(checkin|today)$/);
  await page.goto("/checkin");
  await expect(page).toHaveURL(/\/checkin$/);
}
async function takeSelfie(page: Page) {
  await expect(page.getByLabel("Take selfie")).toBeEnabled();
  const jpg = await sharp({ create: { width: 320, height: 240, channels: 3, background: "#808080" } }).jpeg().toBuffer();
  await page.getByLabel("Take selfie").setInputFiles({ name: "s.jpg", mimeType: "image/jpeg", buffer: jpg });
  await expect(page.getByText("Geo-tagged")).toBeVisible();
}
type Entry = [string, string | { name: string; type: string; b64: string }];
/** Clicks Check in; returns the action id, the FormData entries the client sent (recorded in the page), and the response text. */
async function submit(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __rec?: boolean; __last?: unknown; fetch: typeof fetch };
    if (w.__rec) return;
    w.__rec = true;
    const orig = w.fetch.bind(window);
    w.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body instanceof FormData) {
        const out: unknown[] = [];
        for (const [k, v] of init.body.entries()) {
          if (typeof v === "string") out.push([k, v]);
          else {
            const bytes = new Uint8Array(await v.arrayBuffer());
            let bin = "";
            for (const b of bytes) bin += String.fromCharCode(b);
            out.push([k, { name: v.name, type: v.type, b64: btoa(bin) }]);
          }
        }
        w.__last = out;
      }
      return orig(input, init);
    };
  });
  const res = page.waitForResponse((r) => r.request().method() === "POST" && !!r.request().headers()["next-action"]);
  await page.getByRole("button", { name: "Check in" }).click();
  const rs = await res;
  const entries = (await page.evaluate(() => (window as unknown as { __last: unknown }).__last)) as Entry[];
  return { action: rs.request().headers()["next-action"]!, entries, text: await rs.text(), status: rs.status() };
}
const multipart = (entries: Entry[]) =>
  Object.fromEntries(entries.map(([k, v]) => [k, typeof v === "string" ? v : { name: v.name, mimeType: v.type, buffer: Buffer.from(v.b64, "base64") }]));
const fieldOf = (entries: Entry[], name: string) => entries.find(([k]) => k === name || k.endsWith(`_${name}`))?.[1];

// ------------------------------------------------------------------------------------------------ routing
test.describe("routing (desktop, serial)", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "stateful: one project"));

  test("anonymous GET / and GET /checkin go to /login", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveURL(/\/login$/);
    await page.goto("/checkin");
    await expect(page).toHaveURL(/\/login\?next=%2Fcheckin$/);
  });

  test("already checked in: / and /checkin both land on /today", async ({ page }) => {
    const u = await mkUser("ci.done.");
    await addAttendance(u.id, today());
    await loginAs(page, u.name);
    await expect(page).toHaveURL(/\/today$/);
    await page.goto("/checkin");
    await expect(page).toHaveURL(/\/today$/);
    await page.goto("/");
    await expect(page).toHaveURL(/\/today$/);
  });

  test("an attendance row from yesterday does not count as checked in", async ({ page }) => {
    const u = await mkUser("ci.y.");
    const y = new Date(Date.now() + 330 * 60_000 - 86_400_000).toISOString().slice(0, 10);
    await addAttendance(u.id, y, "Yesterday beat", "Yesterday dist");
    await signIn(page, u.name);
    await expect(page.getByLabel(/beat/i)).toHaveValue("Yesterday beat");
  });

  test("officer made inactive mid-session: /checkin → /login?e=inactive", async ({ page }) => {
    const u = await mkUser("ci.in.");
    await signIn(page, u.name);
    const r = await fetch(`${FAKE}/rest/v1/profiles?id=eq.${u.id}`, { method: "PATCH", headers: svc, body: JSON.stringify({ active: false }) });
    expect(r.status).toBeLessThan(300);
    await page.goto("/checkin");
    await expect(page).toHaveURL(/\/login\?e=inactive$/);
  });

  test("admin session cookie on /checkin → /login?e=role and no auth cookie left", async ({ page }) => {
    const u = await mkUser("ci.adm.", { role: "admin" });
    await page.context().addCookies([cookie(AUTH, await mintCookie(u.name))]);
    await page.goto("/checkin");
    await expect(page).toHaveURL(/\/login\?e=role$/);
    expect(await authCookies(page.context())).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------ form
test.describe("form (desktop, serial)", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "stateful: one project"));

  test("prefilled HTML in beat and distributor renders as text and never runs", async ({ page }) => {
    const u = await mkUser("ci.x.");
    await addAttendance(u.id, "2026-01-05", `"><img src=x onerror="window.__p1=1">`, "<script>window.__p2=1</script>");
    await signIn(page, u.name);
    await expect(page.getByLabel(/beat/i)).toHaveValue(`"><img src=x onerror="window.__p1=1">`);
    await expect(page.getByLabel("Distributor name")).toHaveValue("<script>window.__p2=1</script>");
    expect(await page.locator("img[src=x]").count()).toBe(0);
    expect(await page.evaluate(() => [(window as never as Record<string, unknown>).__p1, (window as never as Record<string, unknown>).__p2])).toEqual([undefined, undefined]);
  });

  test("whitespace-only fields keep Check in disabled; input is capped at 80 / 60 characters", async ({ page }) => {
    const u = await mkUser("ci.w.");
    await signIn(page, u.name);
    await takeSelfie(page);
    const btn = page.getByRole("button", { name: "Check in" });
    await page.getByLabel(/beat/i).fill("   ");
    await page.getByLabel("Distributor name").fill("Dist");
    await expect(btn).toBeDisabled();
    await page.getByLabel(/beat/i).fill("b".repeat(100));
    await expect(page.getByLabel(/beat/i)).toHaveValue("b".repeat(80));
    await expect(btn).toBeEnabled();
    await page.getByLabel("Distributor name").fill("\t ");
    await expect(btn).toBeDisabled();
    await page.getByLabel("Distributor name").fill("Dist");
    await page.getByRole("switch", { name: "Joint working" }).check();
    await expect(btn).toBeDisabled(); // toggle on, no role and no name
    await page.getByRole("button", { name: "TSM" }).click();
    await expect(btn).toBeDisabled(); // role but no name
    await page.getByLabel("TSM / SSO name").fill("   ");
    await expect(btn).toBeDisabled();
    await page.getByLabel("TSM / SSO name").fill("n".repeat(70));
    await expect(page.getByLabel("TSM / SSO name")).toHaveValue("n".repeat(60));
    await expect(btn).toBeEnabled();
  });

  test("toggle off after typing a TSM name posts empty joint fields; the error is announced in role=alert without internals", async ({ page }) => {
    const u = await mkUser("ci.j.");
    await signIn(page, u.name);
    await page.getByLabel(/beat/i).fill("<b>Jayanagar</b>");
    await page.getByLabel("Distributor name").fill("Sri Agencies");
    await page.getByRole("switch", { name: "Joint working" }).check();
    await page.getByRole("button", { name: "SSO" }).click();
    await page.getByLabel("TSM / SSO name").fill("Manjunath R");
    await page.getByRole("switch", { name: "Joint working" }).uncheck();
    await takeSelfie(page);
    const s = await submit(page);
    expect(fieldOf(s.entries, "beat")).toBe("<b>Jayanagar</b>"); // the recorder saw the real action body
    expect(fieldOf(s.entries, "joint_working")).toBe("");
    expect(fieldOf(s.entries, "joint_role")).toBe("");
    expect(fieldOf(s.entries, "joint_name")).toBe("");
    expect(JSON.stringify(s.entries)).not.toContain("Manjunath");
    const alert = page.locator("[role=alert]").filter({ hasText: /\S/ });
    await expect(alert).toHaveText(/Could not check in|upload failed|unavailable/);
    expect(await alert.innerText()).not.toMatch(LEAK);
    expect(s.text).not.toMatch(LEAK);
    expect(await page.locator("b", { hasText: "Jayanagar" }).count()).toBe(0);
  });

  test("the 6th attempt within a minute is rate-limited", async ({ page }) => {
    const u = await mkUser("ci.rl.");
    await signIn(page, u.name);
    await page.getByLabel(/beat/i).fill("Jayanagar");
    await page.getByLabel("Distributor name").fill("Sri Agencies");
    await takeSelfie(page);
    const alert = page.locator("p[role=alert]");
    for (let i = 0; i < 5; i++) {
      await expect(page.getByRole("button", { name: "Check in" })).toBeEnabled();
      await submit(page);
      await expect(alert).toHaveText(/Could not check in|upload failed|unavailable/);
    }
    await expect(page.getByRole("button", { name: "Check in" })).toBeEnabled();
    await submit(page);
    await expect(alert).toHaveText("Too many attempts, try again in a minute");
  });

  test("a replayed action with a foreign, null or missing Origin is refused without a redirect or leak", async ({ page }) => {
    const u = await mkUser("ci.o.");
    await signIn(page, u.name);
    await page.getByLabel(/beat/i).fill("Jayanagar");
    await page.getByLabel("Distributor name").fill("Sri Agencies");
    await takeSelfie(page);
    const s = await submit(page);
    for (const origin of ["https://evil.test", "null", undefined]) {
      const headers: Record<string, string> = { "next-action": s.action, accept: "text/x-component" };
      if (origin) headers.origin = origin;
      const r = await page.request.post("/checkin", { headers, multipart: multipart(s.entries), maxRedirects: 0 });
      const text = await r.text();
      expect(r.status(), `origin ${origin}`).not.toBe(303);
      expect(r.headers()["x-action-redirect"] ?? "", `origin ${origin}`).not.toContain("/today");
      expect(text).not.toContain("Could not check in"); // the action body never ran to the RPC
      expect(text).not.toMatch(LEAK);
    }
  });

  test("an anonymous action POST (session gone) is not a 5xx and sends the caller to /login", async ({ page, browser }) => {
    const u = await mkUser("ci.an.");
    await signIn(page, u.name);
    await page.getByLabel(/beat/i).fill("Jayanagar");
    await page.getByLabel("Distributor name").fill("Sri Agencies");
    await takeSelfie(page);
    const s = await submit(page);
    const anon = await browser.newContext();
    try {
      const r = await anon.request.post(`${ORIGIN}/checkin`, {
        headers: { "next-action": s.action, origin: ORIGIN, accept: "text/x-component" },
        multipart: multipart(s.entries),
        maxRedirects: 0,
      });
      expect(r.status()).toBeLessThan(500);
      const loc = `${r.headers()["x-action-redirect"] ?? ""} ${r.headers()["location"] ?? ""}`;
      expect(loc).toContain("/login");
    } finally {
      await anon.close();
    }
  });
});

// ------------------------------------------------------------------------------------------------ header, sign out, csrf
test.describe("header and session (desktop, serial)", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "stateful: one project"));

  test("Sign out from two tabs: both end on /login, no error page", async ({ page }) => {
    const u = await mkUser("ci.so.");
    await signIn(page, u.name);
    const b = await page.context().newPage();
    await b.goto("/checkin");
    await expect(b).toHaveURL(/\/checkin$/);
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login$/);
    await b.getByRole("button", { name: "Sign out" }).click();
    await expect(b).toHaveURL(/\/login$/);
    await expect(b.getByText("Something went wrong")).toHaveCount(0);
    expect(await authCookies(page.context())).toEqual([]);
  });

  test("the csrf meta is a 43-char HMAC, stable within a session, new after re-login", async ({ page }) => {
    const u = await mkUser("ci.cs.");
    await signIn(page, u.name);
    const meta = () => page.locator('meta[name="csrf-token"]').getAttribute("content");
    const t1 = await meta();
    expect(t1).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await page.reload();
    expect(await meta()).toBe(t1);
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login$/);
    await signIn(page, u.name);
    const t2 = await meta();
    expect(t2).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(t2).not.toBe(t1);
    const probe = await page.request.post("/api/ping", { headers: { origin: ORIGIN, "x-csrf-token": t2! }, data: {}, maxRedirects: 0 });
    test.skip(probe.status() === 404, "/api/ping does not exist yet (T2.x)");
    expect(probe.status()).not.toBe(403);
    const wrong = await page.request.post("/api/ping", { headers: { origin: ORIGIN, "x-csrf-token": t1! }, data: {}, maxRedirects: 0 });
    expect(wrong.status()).toBe(403);
  });

  test("header lock-up is 19px with Sign out reachable", async ({ page }) => {
    const u = await mkUser("ci.h.");
    await signIn(page, u.name);
    const lock = page.locator("header > span").first();
    expect(await lock.evaluate((e) => getComputedStyle(e).fontSize)).toBe("19px");
    await expect(lock).toContainText("TEA");
    await expect(lock).toContainText("Field Assist");
  });
});

// ------------------------------------------------------------------------------------------------ middleware over HTTP
test.describe("middleware over HTTP", () => {
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "server output is viewport-independent"));

  test("POST /api/ping with a 20000-byte body is 413 JSON; 16384 is not 413", async ({ request }) => {
    const big = await request.post("/api/ping", { headers: { origin: ORIGIN, "content-type": "application/json" }, data: Buffer.alloc(20000, 0x78), maxRedirects: 0 });
    expect(big.status()).toBe(413);
    expect(await big.json()).toEqual({ error: "too_large" });
    expect(big.headers()["content-security-policy"]).toContain("default-src 'none'");
    const ok = await request.post("/api/ping", { headers: { origin: ORIGIN, "content-type": "application/json" }, data: Buffer.alloc(16384, 0x78), maxRedirects: 0 });
    expect(ok.status()).not.toBe(413);
  });

  test("an admin session on /api/* gets 401 JSON and its auth cookie is cleared", async ({ playwright }) => {
    const u = await mkUser("ci.api.", { role: "admin" });
    const ctx = await playwright.request.newContext({ baseURL: ORIGIN });
    try {
      const res = await ctx.post("/api/ping", { headers: { origin: ORIGIN, cookie: `${AUTH}=${await mintCookie(u.name)}` }, data: {}, maxRedirects: 0 });
      expect(res.status()).toBe(401);
      expect(res.headers()["location"]).toBeUndefined();
      expect(await res.json()).toEqual({ error: "unauthorized" });
      const set = (await res.headersArray()).filter((h) => h.name.toLowerCase() === "set-cookie").map((h) => h.value);
      expect(set.some((v) => v.startsWith(`${AUTH}=;`) && /Max-Age=0/i.test(v)), set.join(" | ")).toBe(true);
    } finally {
      await ctx.dispose();
    }
  });

  test("anonymous POST with next-action to /checkin is not redirected by the middleware", async ({ request }) => {
    const r = await request.post("/checkin", { headers: { "next-action": "0".repeat(40), origin: ORIGIN }, data: "[]", maxRedirects: 0 });
    expect([301, 302, 307, 308]).not.toContain(r.status());
    expect(r.status()).toBeLessThan(500);
    expect(await r.text()).not.toMatch(LEAK);
  });
});

// ------------------------------------------------------------------------------------------------ layout
test.describe("layout and a11y", () => {
  for (const width of [375, 1280]) {
    test(`${width}: no horizontal scroll, axe clean, focus order, error in role=alert`, async ({ page }, info) => {
      test.skip(info.project.name !== "desktop", "viewport set explicitly; one project");
      const u = await mkUser(`ci.l${width}.`);
      await page.setViewportSize({ width, height: 900 });
      await signIn(page, u.name);
      await expect(page.getByRole("status")).toContainText("GPS on");
      await noHorizontalScroll(page);
      await axeClean(page);

      // Focus order follows the visual order: Sign out, Take selfie, Name, HQ, beat, distributor, joint switch.
      await page.locator("body").click({ position: { x: 1, y: 1 } });
      const seen: string[] = [];
      for (let i = 0; i < 12; i++) {
        await page.keyboard.press("Tab");
        seen.push(await page.evaluate(() => {
          const el = document.activeElement as HTMLElement | null;
          if (!el) return "";
          const id = el.id ? (document.querySelector(`label[for="${el.id}"]`)?.textContent ?? "") : "";
          return (el.getAttribute("aria-label") || id || el.textContent || el.tagName).trim();
        }));
      }
      const idx = (re: RegExp) => seen.findIndex((s) => re.test(s));
      const order = [/Sign out/, /Take selfie/, /^Name$/, /^HQ$/, /beat/i, /Distributor/, /Joint working/].map(idx);
      expect(order.every((n) => n >= 0), seen.join(" > ")).toBe(true);
      expect([...order].sort((a, b) => a - b), seen.join(" > ")).toEqual(order);

      await page.getByLabel(/beat/i).fill("Jayanagar");
      await page.getByLabel("Distributor name").fill("Sri Agencies");
      await takeSelfie(page);
      await submit(page);
      await expect(page.locator("p[role=alert]")).toBeVisible();
      await noHorizontalScroll(page);
      await page.mouse.move(0, 0);
      await axeClean(page);
      await shot(page, `checkin-edge-error-${width}`);
    });
  }
});
