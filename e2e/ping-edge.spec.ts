// T2.4c edge cases over HTTP: POST /api/ping on the real Next server + the fake Supabase.
// Route cases run on the production server and on dev. The tracker cases need the dev-only harness
// /__ui-fixtures/tracker (E2E_DEV=1) and drive the real route: the harness meta token is swapped for a
// real one, so 400/401/403/200 come from the server, not from page.route (only the 503 is injected:
// the fake has no control route to fail an RPC).
// Covers: 16384 vs 16385 bytes, a Content-Length above the cap with a short body, a lying small
// Content-Length, chunked transfer both sides of the cap, empty / array / number bodies,
// PUT/PATCH/DELETE 405, a CSRF token for another session, an admin session, rate limit 6 vs 7 per user
// across X-Forwarded-For values, concurrent posts from two tabs, and the tracker on 400/503/401/403.
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { createHmac, randomUUID } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { AUTH_COOKIE_NAME } from "./helpers";

test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "server output is viewport-independent"));
test.describe.configure({ timeout: process.env.E2E_DEV === "1" ? 120_000 : 30_000 });

const DEV = process.env.E2E_DEV === "1";
const APP_PORT = Number(process.env.E2E_APP_PORT) || 3100;
const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT || 54329}`;
const ORIGIN = `http://localhost:${APP_PORT}`;
const DOMAIN = "users.field-assist.internal";
const CAP = 16 * 1024;
const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const SERVICE = `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u({ role: "service_role", exp: 4102444800 })}.sig`;
const svc = { authorization: `Bearer ${SERVICE}`, apikey: "canary-anon-key", "content-type": "application/json" };

type User = { id: string; sid: string; csrf: string; cookie: string };

const csrfFor = (sid: string) => createHmac("sha256", Buffer.from(process.env.E2E_CSRF_SECRET!, "base64")).update(sid).digest("base64url");

/** A fresh user (officer with work started by default), signed in on `ctx` with a cookie minted from the fake. */
async function user(ctx: BrowserContext, role: "officer" | "admin" = "officer"): Promise<User> {
  const name = `pinge.${randomUUID().slice(0, 8)}`;
  const u = await fetch(`${FAKE}/auth/v1/admin/users`, {
    method: "POST",
    headers: svc,
    body: JSON.stringify({ email: `${name}@${DOMAIN}`, password: "password", app_metadata: { role } }),
  });
  const { id } = (await u.json()) as { id: string };
  await fetch(`${FAKE}/rest/v1/profiles`, {
    method: "POST",
    headers: svc,
    body: JSON.stringify({ id, username: name, full_name: "Ping Edge", role, hq: "HQ", active: true }),
  });
  await fetch(`${FAKE}/rest/v1/attendance`, {
    method: "POST",
    headers: svc,
    body: JSON.stringify({ officer_id: id, work_started_at: new Date(Date.now() - 3600_000).toISOString(), work_ended_at: null }),
  });
  const tok = await fetch(`${FAKE}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: "canary-anon-key" },
    body: JSON.stringify({ email: `${name}@${DOMAIN}`, password: "password" }),
  });
  const text = await tok.text();
  const access = (JSON.parse(text) as { access_token: string }).access_token;
  const sid = (JSON.parse(Buffer.from(access.split(".")[1]!, "base64url").toString()) as { session_id: string }).session_id;
  const value = `base64-${Buffer.from(text).toString("base64url")}`;
  await ctx.addCookies([{ name: AUTH_COOKIE_NAME, value, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" }]);
  return { id, sid, csrf: csrfFor(sid), cookie: `${AUTH_COOKIE_NAME}=${value}` };
}

const pt = (i = 0, extra: Record<string, unknown> = {}) => ({ lat: 12.97, lng: 77.59, acc: 10, t: new Date(Date.now() - 600_000 + i * 60_000).toISOString(), ...extra });
const body = (extra: Record<string, unknown> = {}) => ({ points: [pt()], client_now: new Date().toISOString(), ...extra });

/** A valid body padded in a stripped key to exactly `bytes` bytes. */
function padded(bytes: number): string {
  const base = JSON.stringify({ ...body(), pad: "" });
  const out = JSON.stringify({ ...body(), pad: "x".repeat(bytes - Buffer.byteLength(base)) });
  expect(Buffer.byteLength(out)).toBe(bytes);
  return out;
}

/** Raw HTTP/1.1 exchange; returns the first status code the server sends (or 0 if the socket closes first). */
function rawStatus(head: string, payload: Buffer | string, waitMs = 10_000): Promise<number> {
  return new Promise((resolve) => {
    const sock = net.connect(APP_PORT, "127.0.0.1");
    let buf = "";
    const finish = (s: number) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(s);
    };
    const timer = setTimeout(() => finish(-1), waitMs);
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      const m = /^HTTP\/1\.1 (\d{3})/.exec(buf);
      if (m) finish(Number(m[1]));
    });
    sock.on("error", () => finish(0));
    sock.on("close", () => finish(0));
    sock.write(head);
    sock.write(payload);
  });
}

/** POST with Transfer-Encoding: chunked (no Content-Length), `parts` written separately. */
function chunkedPost(u: User, parts: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: APP_PORT, method: "POST", path: "/api/ping", headers: { host: `localhost:${APP_PORT}`, origin: ORIGIN, "content-type": "application/json", "x-csrf-token": u.csrf, cookie: u.cookie, "transfer-encoding": "chunked" } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", (e) => ((e as NodeJS.ErrnoException).code === "ECONNRESET" || (e as NodeJS.ErrnoException).code === "EPIPE" ? resolve(0) : reject(e)));
    for (const p of parts) req.write(p);
    req.end();
  });
}
const split = (s: string, n: number) => Array.from({ length: Math.ceil(s.length / n) }, (_, i) => s.slice(i * n, (i + 1) * n));

test.describe("route over HTTP", () => {
  test("16384 bytes is accepted; 16385 is 413", async ({ context }) => {
    const u = await user(context);
    const post = (data: string) => context.request.post("/api/ping", { headers: { origin: ORIGIN, "x-csrf-token": u.csrf, "content-type": "application/json" }, data });
    expect((await post(padded(CAP))).status()).toBe(200);
    const res = await post(padded(CAP + 1));
    expect(res.status()).toBe(413);
    expect(await res.json()).toEqual({ error: "too_large" });
  });

  test("Content-Length above the cap with a short body: 413 at once, without waiting for the body", async ({ context }) => {
    const u = await user(context);
    const head = `POST /api/ping HTTP/1.1\r\nHost: localhost:${APP_PORT}\r\nOrigin: ${ORIGIN}\r\nContent-Type: application/json\r\nX-CSRF-Token: ${u.csrf}\r\nCookie: ${u.cookie}\r\nContent-Length: ${CAP + 1}\r\n\r\n`;
    expect(await rawStatus(head, "{", 8_000)).toBe(413);
  });

  test("Content-Length above the cap with the full body sent: 413", async ({ context }) => {
    const u = await user(context);
    const full = padded(CAP + 1);
    const head = `POST /api/ping HTTP/1.1\r\nHost: localhost:${APP_PORT}\r\nOrigin: ${ORIGIN}\r\nContent-Type: application/json\r\nX-CSRF-Token: ${u.csrf}\r\nCookie: ${u.cookie}\r\nContent-Length: ${CAP + 1}\r\nConnection: close\r\n\r\n`;
    expect(await rawStatus(head, full)).toBe(413);
  });

  test("a lying small Content-Length: only that many bytes are read, so 400, never 200/413/500", async ({ context }) => {
    const u = await user(context);
    const full = padded(CAP + 4000);
    const head = `POST /api/ping HTTP/1.1\r\nHost: localhost:${APP_PORT}\r\nOrigin: ${ORIGIN}\r\nContent-Type: application/json\r\nX-CSRF-Token: ${u.csrf}\r\nCookie: ${u.cookie}\r\nContent-Length: 50\r\nConnection: close\r\n\r\n`;
    expect(await rawStatus(head, full)).toBe(400);
  });

  test("chunked transfer: a valid 16384-byte body in 97-byte chunks is 200; 16385 bytes is 413", async ({ context }) => {
    const u = await user(context);
    expect(await chunkedPost(u, split(padded(CAP), 97))).toBe(200);
    expect(await chunkedPost(u, split(padded(CAP + 1), 97))).toBe(413);
  });

  test("empty body, top-level array and top-level number: 400 bad_input", async ({ context }) => {
    const u = await user(context);
    for (const data of ["", JSON.stringify([body()]), "42"]) {
      const res = await context.request.post("/api/ping", { headers: { origin: ORIGIN, "x-csrf-token": u.csrf, "content-type": "application/json" }, data });
      expect(res.status()).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_input" });
    }
  });

  test("PUT, PATCH and DELETE are 405 for a signed-in officer", async ({ context }) => {
    const u = await user(context);
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      const res = await context.request.fetch("/api/ping", { method, headers: { origin: ORIGIN, "x-csrf-token": u.csrf, "content-type": "application/json" }, data: body(), maxRedirects: 0 });
      expect(res.status(), method).toBe(405);
    }
  });

  test("a CSRF token minted for another officer's session: 403", async ({ browser }) => {
    const a = await browser.newContext();
    const b = await browser.newContext();
    const ua = await user(a);
    const ub = await user(b);
    const res = await a.request.post("/api/ping", { headers: { origin: ORIGIN, "x-csrf-token": ub.csrf }, data: body() });
    expect(res.status()).toBe(403);
    expect((await a.request.post("/api/ping", { headers: { origin: ORIGIN, "x-csrf-token": ua.csrf }, data: body() })).status()).toBe(200);
    await a.close();
    await b.close();
  });

  test("an admin session with a valid CSRF token gets 401 JSON, not a redirect", async ({ context }) => {
    const u = await user(context, "admin");
    const res = await context.request.post("/api/ping", { headers: { origin: ORIGIN, "x-csrf-token": u.csrf }, data: body(), maxRedirects: 0 });
    expect(res.status()).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  test("rate limit is per user: 6 pass and the 7th is 429 even across X-Forwarded-For values", async ({ context, browser }) => {
    test.skip(process.env.E2E_DEV === "1", "dev recompiles the route and resets the in-memory limiter; production-only check");
    const u = await user(context);
    const post = (ip: string) => context.request.post("/api/ping", { headers: { origin: ORIGIN, "x-csrf-token": u.csrf, "x-forwarded-for": ip }, data: body() });
    for (let i = 0; i < 6; i++) expect((await post(`203.0.113.${i + 1}`)).status()).toBe(200);
    const r7 = await post("198.51.100.7");
    expect(r7.status()).toBe(429);
    const ra = Number(r7.headers()["retry-after"]);
    expect(ra).toBeGreaterThanOrEqual(1);
    expect(ra).toBeLessThanOrEqual(60);
    // Another officer from the same IP is unaffected.
    const other = await browser.newContext();
    const v = await user(other);
    expect((await other.request.post("/api/ping", { headers: { origin: ORIGIN, "x-csrf-token": v.csrf, "x-forwarded-for": "198.51.100.7" }, data: body() })).status()).toBe(200);
    await other.close();
  });

  test("two tabs posting at once: 7 concurrent browser fetches give exactly 6 x 200 and 1 x 429", async ({ context }) => {
    const u = await user(context);
    const tabs = [await context.newPage(), await context.newPage()];
    for (const p of tabs) await p.goto("/__ping-edge-blank", { waitUntil: "domcontentloaded" });
    const fire = (p: Page, k: number) =>
      p.evaluate(
        async ({ tok, k }) => {
          const now = Date.now();
          const res = await Promise.all(
            Array.from({ length: k }, (_, i) =>
              fetch("/api/ping", {
                method: "POST",
                headers: { "content-type": "application/json", "x-csrf-token": tok },
                body: JSON.stringify({ points: [{ lat: 12.97, lng: 77.59, acc: 10, t: new Date(now - 300_000 + i * 30_000).toISOString() }], client_now: new Date().toISOString() }),
              }).then((r) => r.status),
            ),
          );
          return res;
        },
        { tok: u.csrf, k },
      );
    const [s1, s2] = await Promise.all([fire(tabs[0]!, 4), fire(tabs[1]!, 3)]);
    const all = [...s1, ...s2];
    expect(all.filter((s) => s === 200)).toHaveLength(6);
    expect(all.filter((s) => s === 429)).toHaveLength(1);
  });
});

test.describe("tracker against the real route (dev harness)", () => {
  test.skip(!DEV, "the /__ui-fixtures/tracker harness only exists on the dev server");
  const HERE = { latitude: 12.9716, longitude: 77.5946, accuracy: 10 };
  test.use({ geolocation: HERE, permissions: ["geolocation"] });

  const queue = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("ff_pings:t") ?? "[]") as { t: number }[]);
  const addVisit = (page: Page) => page.getByRole("button", { name: "Add shop visit" });

  /** Opens the harness with the real CSRF token in place of "test-token"; records /api/ping statuses. */
  async function open(page: Page, u: User | null, clockAt?: number) {
    const statuses: number[] = [];
    page.on("response", (r) => {
      if (new URL(r.url()).pathname === "/api/ping") statuses.push(r.status());
    });
    await page.clock.install(clockAt === undefined ? undefined : { time: clockAt });
    await page.goto("/__ui-fixtures/tracker");
    await expect(addVisit(page)).toBeEnabled();
    if (u) await page.evaluate((tok) => document.querySelector('meta[name="csrf-token"]')!.setAttribute("content", tok), u.csrf);
    return statuses;
  }

  test("200 from the real route: the batch leaves the queue", async ({ page, context }) => {
    const u = await user(context);
    const statuses = await open(page, u);
    await page.clock.runFor(61_000);
    await expect.poll(() => statuses).toEqual([200]);
    await expect.poll(() => queue(page)).toEqual([]);
  });

  test("400 (device clock 13 h ahead): the batch is dropped and tracking goes on", async ({ page, context }) => {
    const u = await user(context);
    const statuses = await open(page, u, Date.now() + 13 * 3600_000);
    await page.clock.runFor(61_000);
    await expect.poll(() => statuses).toEqual([400]);
    await expect.poll(() => queue(page)).toEqual([]);
    await context.setGeolocation({ ...HERE, latitude: HERE.latitude + 0.000003 });
    await page.waitForTimeout(400);
    await page.clock.runFor(60_000);
    await expect.poll(() => statuses.length).toBe(2); // still tracking
  });

  test("503: the batch is kept and the next tick delivers it to the real route", async ({ page, context }) => {
    const u = await user(context);
    let n = 0;
    await page.route("**/api/ping", (route) => (++n === 1 ? route.fulfill({ status: 503, headers: { "retry-after": "5" }, json: { error: "unavailable" } }) : route.continue()));
    const statuses = await open(page, u);
    await page.clock.runFor(61_000);
    await expect.poll(() => statuses).toEqual([503]);
    const kept = await queue(page);
    expect(kept).toHaveLength(1);
    await page.clock.runFor(16_000);
    await expect.poll(() => statuses).toEqual([503, 200]);
    await expect.poll(() => queue(page)).toEqual([]);
  });

  test("401 (session cookie gone): tracking stops, the queue is cleared, nothing more is sent", async ({ page, context }) => {
    const u = await user(context);
    const statuses = await open(page, u);
    await context.clearCookies();
    await page.clock.runFor(61_000);
    await expect.poll(() => statuses).toEqual([401]);
    await expect.poll(() => queue(page)).toEqual([]);
    await context.setGeolocation({ ...HERE, latitude: HERE.latitude + 0.001 });
    await page.waitForTimeout(400);
    await page.clock.runFor(180_000);
    await page.waitForTimeout(400);
    expect(statuses).toEqual([401]);
  });

  test("403 (the harness's fake CSRF token): the batch is kept and retried", async ({ page, context }) => {
    await user(context);
    const statuses = await open(page, null);
    await page.clock.runFor(61_000);
    await expect.poll(() => statuses).toEqual([403]);
    expect(await queue(page)).toHaveLength(1);
    await page.clock.runFor(16_000);
    await expect.poll(() => statuses).toEqual([403, 403]);
    expect(await queue(page)).toHaveLength(1);
  });
});
