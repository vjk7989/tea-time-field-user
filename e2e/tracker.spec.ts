// T2.4b. Needs the Playwright harness (T1.10, lane B) and layout from main, so it
// can only run after merge, against `pnpm dev` (E2E_DEV=1). Harness page:
// app/%5F%5Fui-fixtures/tracker (dev only).
import { readFileSync } from "node:fs";
import { expect, test, type Page, type Route } from "@playwright/test";

const PAGE = "/__ui-fixtures/tracker";
const HERE = { latitude: 12.9716, longitude: 77.5946, accuracy: 10 };

test.use({ geolocation: HERE, permissions: ["geolocation"] });

type Body = { points: { t: string }[]; client_now: string };

// The harness button starts disabled; the tracker enables it on the first good fix (so it is hydrated and watching).
async function waitForFix(page: Page) {
  await expect(page.getByRole("button", { name: "Add shop visit" })).toBeEnabled();
}

async function setup(page: Page, respond?: (route: Route, n: number) => Promise<void> | void) {
  const bodies: Body[] = [];
  let n = 0;
  await page.route("**/api/ping", async (route) => {
    bodies.push(route.request().postDataJSON() as Body);
    n += 1;
    if (respond) return respond(route, n);
    return route.fulfill({ json: { accepted: 1, rejected: 0, tracking: true } });
  });
  await page.clock.install();
  await page.goto(PAGE);
  await waitForFix(page);
  return bodies;
}

test("ping at 60 s with no movement; 60 m move sends one immediately", async ({ page, context }) => {
  const bodies = await setup(page);
  await page.clock.runFor(58_000);
  expect(bodies.length).toBe(0); // the first fix is only the baseline
  await page.clock.runFor(3_000); // heartbeat at 60 s, no movement
  await expect.poll(() => bodies.length).toBe(1);
  await page.clock.runFor(26_000); // let the 15 s flush window and the 25 s spacing pass
  await context.setGeolocation({ ...HERE, latitude: HERE.latitude + 0.00054 }); // ~60 m
  await expect.poll(() => bodies.length).toBe(2);
  expect(bodies[1]!.points).toHaveLength(1);
});

test("offline 20 min grows the queue; online flushes ascending with original t", async ({ page, context }) => {
  // page.route answers before the network, so setOffline alone would not fail mocked requests.
  // Handlers can run late (real time), so "offline" is decided by the request's own client_now (fake time).
  let offlineFrom = Infinity;
  let onlineAt = Infinity;
  const bodies = await setup(page, (route) => {
    const at = Date.parse((route.request().postDataJSON() as Body).client_now);
    return at >= offlineFrom && at < onlineAt
      ? route.abort("internetdisconnected")
      : route.fulfill({ json: { accepted: 1, rejected: 0, tracking: true } });
  });
  await page.clock.runFor(61_000);
  await expect.poll(() => bodies.length).toBe(1);
  offlineFrom = await page.evaluate(() => Date.now());
  await context.setOffline(true);
  for (let i = 0; i < 20; i++) {
    // a fresh fix each minute (new timestamp, under 50 m of the last one)
    await context.setGeolocation({ ...HERE, latitude: HERE.latitude + (i + 1) * 0.000001 });
    await page.waitForTimeout(100);
    await page.clock.runFor(60_000);
  }
  const queued = await page.evaluate(() => JSON.parse(localStorage.getItem("ff_pings:t") ?? "[]") as { t: number }[]);
  expect(queued.length).toBeGreaterThanOrEqual(15);
  const ts = queued.map((p) => p.t);
  await page.waitForTimeout(1500); // let the late offline attempts fail before coming back
  await context.setOffline(false);
  // Aborted offline requests can reach the route handler late; only bodies stamped after this count.
  onlineAt = await page.evaluate(() => Date.now());
  const after = () => bodies.filter((b) => Date.parse(b.client_now) >= onlineAt);
  const left = () =>
    page.evaluate(
      (old) => (JSON.parse(localStorage.getItem("ff_pings:t") ?? "[]") as { t: number }[]).filter((p) => old.includes(p.t)).length,
      ts,
    );
  // One batch per 15 s tick; a batch whose offline attempt has not settled yet is skipped, so drain tick by tick.
  for (let i = 0; i < 10 && (await left()) > 0; i++) {
    await page.clock.runFor(16_000);
    await page.waitForTimeout(300);
  }
  expect(await left()).toBe(0);
  // bodies reach the route handler in real-time order; compare in send (client_now) order
  const sent = after()
    .sort((x, y) => Date.parse(x.client_now) - Date.parse(y.client_now))
    .flatMap((b) => b.points.map((p) => Date.parse(p.t)));
  expect(sent).toEqual([...sent].sort((a, b) => a - b));
  expect(sent).toEqual(expect.arrayContaining(ts));
});

test("permission revoked shows the banner and disables Add shop visit", async ({ page, context }) => {
  await setup(page);
  await expect(page.getByRole("button", { name: "Add shop visit" })).toBeEnabled();
  await context.clearPermissions();
  await page.clock.runFor(301_000);
  const banner = page.getByRole("alertdialog");
  await expect(banner).toBeVisible();
  await expect(banner.getByRole("link", { name: "Finish work" })).toBeVisible();
  await expect(banner.getByRole("button", { name: "Try again" })).toBeFocused();
  await expect(page.getByRole("button", { name: "Add shop visit" })).toBeDisabled();
});

test("tracking:false stops all requests and clears the queue", async ({ page }) => {
  const bodies = await setup(page, (route) => route.fulfill({ json: { accepted: 0, rejected: 1, tracking: false } }));
  await page.clock.runFor(61_000); // heartbeat sends the first ping
  await expect.poll(() => bodies.length).toBe(1);
  const before = bodies.length;
  await page.clock.runFor(180_000);
  expect(bodies.length).toBe(before);
  expect(await page.evaluate(() => localStorage.getItem("ff_pings:t"))).toBeNull();
});

test("401 clears the queue and stops", async ({ page }) => {
  const bodies = await setup(page, (route) => route.fulfill({ status: 401, json: { error: "unauthorized" } }));
  await page.clock.runFor(61_000); // heartbeat sends the first ping
  await expect.poll(() => bodies.length).toBe(1);
  await page.clock.runFor(120_000);
  expect(bodies.length).toBe(1);
  expect(await page.evaluate(() => localStorage.getItem("ff_pings:t"))).toBeNull();
});

test("429 Retry-After 20 backs off and keeps the points", async ({ page }) => {
  const bodies = await setup(page, (route, n) =>
    n === 1
      ? route.fulfill({ status: 429, headers: { "retry-after": "20" }, json: { error: "rate" } })
      : route.fulfill({ json: { accepted: 1, rejected: 0, tracking: true } }),
  );
  await page.clock.runFor(61_000); // heartbeat sends the first ping
  await expect.poll(() => bodies.length).toBe(1);
  await page.clock.runFor(16_000); // 15 s tick falls inside the 20 s back-off
  expect(bodies.length).toBe(1);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("ff_pings:t") ?? "[]").length)).toBeGreaterThan(0);
  await page.clock.runFor(15_000);
  await expect.poll(() => bodies.length).toBeGreaterThan(1);
});

test("queue caps at 500 (oldest dropped) and dedupes by t", async ({ page }) => {
  await page.route("**/api/ping", (route) => route.abort());
  await page.addInitScript(() => {
    const q = Array.from({ length: 501 }, (_, i) => ({ lat: 12.9, lng: 77.5, acc: 10, t: 1_000_000 + i * 1000 }));
    q.push({ ...q[5]! }); // duplicate t
    localStorage.setItem("ff_pings:t", JSON.stringify(q));
  });
  await page.clock.install();
  await page.goto(PAGE);
  await waitForFix(page);
  await page.clock.runFor(61_000); // heartbeat adds a fresh point and rewrites the queue
  const q = await page.evaluate(() => JSON.parse(localStorage.getItem("ff_pings:t") ?? "[]") as { t: number }[]);
  expect(q.length).toBe(500);
  expect(q.some((p) => p.t === 1_000_000)).toBe(false); // oldest dropped
  expect(new Set(q.map((p) => p.t)).size).toBe(q.length);
});

test("static: constants present, no innerHTML", () => {
  const src = readFileSync("components/tracker.tsx", "utf8") + readFileSync("components/location-banner.tsx", "utf8");
  const code = src.replace(/\/\/.*$/gm, "");
  for (const re of [
    /HEARTBEAT_MS = 60_000/,
    /MOVE_M = 50/,
    /NO_FIX_MS = 300_000/,
    /QUEUE_MAX = 500/,
    /BATCH = 60/,
    /FLUSH_MS = 15_000/,
  ])
    expect(code).toMatch(re);
  expect(code).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
  expect(code).not.toMatch(/\bstyle\s*=/);
  expect(code).not.toMatch(/t:\s*Date\.now\(\)/);
});
