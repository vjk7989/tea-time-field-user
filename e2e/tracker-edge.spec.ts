// T2.4b edge cases (Tracker + LocationBanner). Dev server only (E2E_DEV=1); harness
// app/%5F%5Fui-fixtures/tracker (`?mode=gate` for the gate; "Mount late control" mounts a
// [data-needs-geo] button on demand).
// Covers: gate 100/101 m, movement 49/52 m, ping accuracy 200/201 m, heartbeat poll path, sorted
// batches <= 60, flush spacing, 2xx-only removal, 429 Retry-After cap and fallback, 401 and
// tracking:false stop the watch and timers, a point queued during an in-flight flush, banner at
// 300 s / on denial / recovery / focus trap / Finish work, late-mounted [data-needs-geo], storage
// that throws, a corrupt queue, CSRF header, unsupported geolocation, axe and layout.
import { expect, test, type BrowserContext, type Page, type Route } from "@playwright/test";
import { axeClean, noHorizontalScroll } from "./helpers";

const PAGE = "/__ui-fixtures/tracker";
const HERE = { latitude: 12.9716, longitude: 77.5946, accuracy: 10 };
const M_PER_DEG_LAT = 111_195; // R = 6 371 000 m, as in distanceM (12 742 000 / 2)

test.use({ geolocation: HERE, permissions: ["geolocation"] });

type Point = { lat: number; lng: number; acc: number; t: string };
type Body = { points: Point[]; client_now: string };
type Sent = { body: Body; headers: Record<string, string> };
type Respond = (route: Route, n: number) => Promise<void> | void;

const ok = (route: Route) => route.fulfill({ json: { accepted: 1, rejected: 0, tracking: true } });
const addVisit = (page: Page) => page.getByRole("button", { name: "Add shop visit" });
const banner = (page: Page) => page.getByRole("alertdialog");
const queue = (page: Page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem("ff_pings:t") ?? "[]") as { t: number }[]);
const north = (m: number) => ({ ...HERE, latitude: HERE.latitude + m / M_PER_DEG_LAT });

async function capture(page: Page, respond: Respond = ok) {
  const sent: Sent[] = [];
  let n = 0;
  await page.route("**/api/ping", async (route) => {
    sent.push({ body: route.request().postDataJSON() as Body, headers: route.request().headers() });
    n += 1;
    return respond(route, n);
  });
  return sent;
}

async function setup(page: Page, respond?: Respond, url = PAGE) {
  const sent = await capture(page, respond);
  await page.clock.install();
  await page.goto(url);
  await expect(addVisit(page)).toBeEnabled();
  return sent;
}

/** Seed ff_pings before the page loads. */
async function seedQueue(page: Page, raw: unknown) {
  await page.addInitScript((v) => localStorage.setItem("ff_pings:t", typeof v === "string" ? v : JSON.stringify(v)), raw);
}

/** Wait a little real time so async geolocation callbacks and fetches can land. */
const settle = (page: Page) => page.waitForTimeout(400);

test.describe("request shape", () => {
  test("POST /api/ping carries the CSRF meta token, JSON, ISO t and client_now", async ({ page }) => {
    const sent = await setup(page);
    await page.clock.runFor(61_000);
    await expect.poll(() => sent.length).toBe(1);
    const { body, headers } = sent[0]!;
    expect(headers["x-csrf-token"]).toBe("test-token");
    expect(headers["content-type"]).toBe("application/json");
    expect(body.client_now).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(body.points).toHaveLength(1);
    expect(body.points[0]).toEqual({ lat: HERE.latitude, lng: HERE.longitude, acc: 10, t: expect.stringMatching(/Z$/) });
  });
});

test.describe("what gets queued", () => {
  test("49 m move is not sent; 52 m from the first fix is sent at once", async ({ page, context }) => {
    const sent = await setup(page);
    await context.setGeolocation(north(49));
    await settle(page);
    expect(sent.length).toBe(0);
    expect(await queue(page)).toEqual([]);
    await context.setGeolocation(north(52));
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]!.body.points[0]!.lat).toBeCloseTo(north(52).latitude, 7);
  });

  test("a 1 km jump at ±201 m is ignored; at ±200 m it is sent", async ({ page, context }) => {
    const sent = await setup(page);
    await context.setGeolocation({ ...north(1000), accuracy: 201 });
    await settle(page);
    expect(sent.length).toBe(0);
    expect(await queue(page)).toEqual([]);
    await context.setGeolocation({ ...north(1001), accuracy: 200 });
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]!.body.points[0]!.acc).toBe(200);
  });

  // Chrome's emulated provider only reports a new position when the override changes (an unchanged
  // override answers neither the watch nor getCurrentPosition again), so each minute brings a
  // sub-metre jitter, as a real GPS does. The getCurrentPosition fallback cannot be isolated here.
  test("standing still for 3 minutes: one request per heartbeat", async ({ page, context }) => {
    const sent = await setup(page);
    for (let i = 1; i <= 3; i++) {
      await context.setGeolocation(north(i * 0.3));
      await settle(page);
      await page.clock.runFor(60_000);
      await expect.poll(() => sent.length).toBe(i);
    }
    const at = sent.map((s) => Date.parse(s.body.client_now));
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(59_000);
    expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(59_000);
  });
});

test.describe("flush", () => {
  const T0 = Date.UTC(2026, 11, 1, 4, 0, 0);
  const seeded = Array.from({ length: 130 }, (_, i) => ({ lat: 12.97, lng: 77.59, acc: 10, t: T0 + i * 60_000 }));
  // Shuffle deterministically and add duplicate t values.
  const messy = [...seeded].sort((a, b) => ((a.t * 7919) % 131) - ((b.t * 7919) % 131));
  messy.push({ ...seeded[3]!, lat: 1 }, { ...seeded[77]! });

  test("batches are <= 60 points, each sorted, all ascending, every seeded t sent exactly once", async ({ page }) => {
    await seedQueue(page, messy);
    const sent = await setup(page);
    await page.clock.runFor(50_000);
    await expect.poll(() => page.evaluate(() => localStorage.getItem("ff_pings:t"))).toBeNull();
    const want = new Set(seeded.map((p) => p.t));
    const ts = sent.flatMap((s) => s.body.points.map((p) => Date.parse(p.t))).filter((t) => want.has(t));
    for (const s of sent) expect(s.body.points.length).toBeLessThanOrEqual(60);
    expect(ts).toEqual(seeded.map((p) => p.t));
    // The duplicate with lat 1 lost to the first entry with that t.
    expect(sent.flatMap((s) => s.body.points).some((p) => p.lat === 1)).toBe(false);
  });

  // §2.7 limits /api/ping to 6 per minute; the brief says flush at most every 15 s. The flush loop
  // sends all batches back to back, so a long offline buffer bursts into 429s.
  test("consecutive POSTs are at least 15 s apart (fake time)", async ({ page }) => {
    await seedQueue(page, messy);
    const sent = await setup(page);
    await page.clock.runFor(50_000);
    await expect.poll(() => sent.length).toBeGreaterThanOrEqual(3);
    const at = sent.map((s) => Date.parse(s.body.client_now));
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(15_000);
  });

  test("a 500 keeps the points; they are sent on a later tick", async ({ page }) => {
    const sent = await setup(page, (route, n) => (n === 1 ? route.fulfill({ status: 500, body: "boom" }) : ok(route)));
    await page.clock.runFor(61_000);
    await expect.poll(() => sent.length).toBe(1);
    const t = sent[0]!.body.points[0]!.t;
    expect((await queue(page)).map((p) => new Date(p.t).toISOString())).toContain(t);
    await page.clock.runFor(16_000);
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1]!.body.points.map((p) => p.t)).toContain(t);
    await expect.poll(() => page.evaluate(() => localStorage.getItem("ff_pings:t"))).toBeNull();
  });

  test("a point queued while a flush is in flight is kept and sent next", async ({ page, context }) => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const sent = await setup(page, async (route, n) => {
      if (n === 1) await held;
      return ok(route);
    });
    await page.clock.runFor(61_000);
    await expect.poll(() => sent.length).toBe(1);
    await page.clock.runFor(26_000); // points are at least 25 s apart, so the move must come after that gap
    await context.setGeolocation(north(120));
    await expect.poll(async () => (await queue(page)).length).toBe(2);
    release();
    await page.clock.runFor(16_000);
    await expect.poll(() => sent.flatMap((s) => s.body.points).length).toBe(2);
    await expect.poll(() => page.evaluate(() => localStorage.getItem("ff_pings:t"))).toBeNull();
  });

  test("429 with a huge Retry-After is capped at 3600 s", async ({ page }) => {
    test.setTimeout(180_000);
    const sent = await setup(page, (route, n) =>
      n === 1 ? route.fulfill({ status: 429, headers: { "retry-after": "999999" }, body: "" }) : ok(route),
    );
    await page.clock.runFor(61_000);
    await expect.poll(() => sent.length).toBe(1);
    await page.clock.runFor(3_590_000);
    await settle(page);
    expect(sent.length).toBe(1);
    await page.clock.runFor(30_000);
    await expect.poll(() => sent.length).toBeGreaterThan(1);
  });

  test("429 with an HTTP-date Retry-After falls back to 15 s", async ({ page }) => {
    const sent = await setup(page, (route, n) =>
      n === 1 ? route.fulfill({ status: 429, headers: { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }, body: "" }) : ok(route),
    );
    await page.clock.runFor(61_000);
    await expect.poll(() => sent.length).toBe(1);
    await page.clock.runFor(10_000);
    await settle(page);
    expect(sent.length).toBe(1);
    await page.clock.runFor(21_000);
    await expect.poll(() => sent.length).toBeGreaterThan(1);
  });
});

test.describe("stop", () => {
  for (const [name, respond] of [
    ["401", (r: Route) => r.fulfill({ status: 401, json: { error: "unauthorized" } })],
    ["tracking:false", (r: Route) => r.fulfill({ json: { accepted: 0, rejected: 1, tracking: false } })],
  ] as const) {
    test(`${name}: watch and timers stop; later moves queue nothing; no banner after 300 s`, async ({ page, context }) => {
      const sent = await setup(page, respond);
      await page.clock.runFor(61_000);
      await expect.poll(() => sent.length).toBe(1);
      await context.setGeolocation(north(500));
      await settle(page);
      expect(await page.evaluate(() => localStorage.getItem("ff_pings:t"))).toBeNull();
      await page.clock.runFor(301_000);
      await settle(page);
      expect(sent.length).toBe(1);
      await expect(banner(page)).toBeHidden();
    });
  }
});

test.describe("banner", () => {
  test("no good fix: hidden at 295 s, shown by 305 s; next good fix hides it and re-enables", async ({ page, context }) => {
    await setup(page);
    await context.setGeolocation({ ...HERE, accuracy: 500 }); // fixes keep coming, all too poor
    await page.clock.runFor(295_000);
    await expect(banner(page)).toBeHidden();
    await page.clock.runFor(10_000);
    await expect(banner(page)).toBeVisible();
    await expect(banner(page).getByRole("button", { name: "Try again" })).toBeFocused();
    await expect(addVisit(page)).toBeDisabled();
    await context.setGeolocation(HERE);
    await expect(banner(page)).toBeHidden();
    await expect(addVisit(page)).toBeEnabled();
  });

  test.describe("permission denied from the start", () => {
    test.use({ permissions: [] });

    test("shows at once (no 300 s wait), focus inside, Finish work link, Tab trapped", async ({ page, context }) => {
      await context.clearPermissions();
      await page.goto(PAGE);
      const b = banner(page);
      await expect(b).toBeVisible();
      await expect(b).toHaveAccessibleName("Turn on location");
      await expect(b).toHaveAttribute("aria-modal", "true");
      const retry = b.getByRole("button", { name: "Try again" });
      const finish = b.getByRole("link", { name: "Finish work" });
      await expect(retry).toBeFocused();
      await expect(finish).toHaveAttribute("href", "/today#finish-confirm");
      await expect(finish).toBeEnabled();
      await expect(addVisit(page)).toBeDisabled();
      await page.keyboard.press("Tab");
      await expect(finish).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(retry).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(finish).toBeFocused();
      await page.keyboard.press("Escape"); // blocking: Esc does not dismiss it
      await expect(b).toBeVisible();
    });

    test("granting permission (permissions.onchange, or Try again) hides the banner and re-enables", async ({ page, context }) => {
      await context.clearPermissions();
      await page.goto(PAGE);
      await expect(banner(page)).toBeVisible();
      await context.grantPermissions(["geolocation"]);
      // permissions.onchange usually re-acquires first and hides the banner; Try again is the fallback.
      await banner(page).getByRole("button", { name: "Try again" }).click({ timeout: 2_000 }).catch(() => {});
      await expect(banner(page)).toBeHidden();
      await expect(addVisit(page)).toBeEnabled();
    });

    // setNeedsGeo only touches elements present at the moment of the state change. A
    // [data-needs-geo] control React mounts later (e.g. a list row, a re-rendered form) stays enabled.
    test("a [data-needs-geo] control mounted while the banner is up is disabled too", async ({ page, context }) => {
      await context.clearPermissions();
      await page.goto(PAGE);
      await expect(banner(page)).toBeVisible();
      await page.getByRole("button", { name: "Mount late control" }).dispatchEvent("click"); // the overlay covers it
      const late = page.getByRole("button", { name: "Late action", includeHidden: true });
      await expect(late).toHaveCount(1);
      await expect(late).toBeDisabled();
    });

    test("axe clean and no horizontal scroll with the banner open", async ({ page, context }) => {
      await context.clearPermissions();
      await page.goto(PAGE);
      await expect(banner(page)).toBeVisible();
      await axeClean(page);
      await noHorizontalScroll(page);
    });
  });

  test("Finish work link is in the DOM even while the banner is hidden", async ({ page }) => {
    await setup(page);
    await expect(page.getByRole("link", { name: "Finish work", includeHidden: true })).toHaveAttribute(
      "href",
      "/today#finish-confirm",
    );
  });

  test("geolocation unsupported: banner shows and Add shop visit stays disabled", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, "geolocation", { get: () => undefined, configurable: true });
    });
    await page.goto(PAGE);
    await expect(banner(page)).toBeVisible();
    await expect(addVisit(page)).toBeDisabled();
  });
});

test.describe("gate mode", () => {
  const GATE = `${PAGE}?mode=gate`;

  async function gate(page: Page, context: BrowserContext, accuracy: number) {
    await context.setGeolocation({ ...HERE, accuracy });
    await capture(page);
    await page.clock.install();
    await page.goto(GATE);
  }

  test("±100 m enables [data-needs-geo]", async ({ page, context }) => {
    await gate(page, context, 100);
    await expect(addVisit(page)).toBeEnabled();
  });

  test("±101 m keeps it disabled; improving to ±100 m enables it on the 5 s retry", async ({ page, context }) => {
    await gate(page, context, 101);
    await settle(page);
    await expect(addVisit(page)).toBeDisabled();
    await page.clock.runFor(5_000);
    await settle(page);
    await expect(addVisit(page)).toBeDisabled();
    await context.setGeolocation({ ...HERE, accuracy: 100 });
    await page.clock.runFor(5_000);
    await expect(addVisit(page)).toBeEnabled();
  });

  test("gate never posts pings", async ({ page, context }) => {
    const sent = await capture(page);
    await context.setGeolocation(HERE);
    await page.clock.install();
    await page.goto(GATE);
    await expect(addVisit(page)).toBeEnabled();
    await page.clock.runFor(120_000);
    await settle(page);
    expect(sent.length).toBe(0);
  });

  test("a [data-needs-geo] control mounted before the first good fix is disabled", async ({ page, context }) => {
    await gate(page, context, 500);
    await settle(page);
    await page.getByRole("button", { name: "Mount late control" }).click();
    await expect(page.getByRole("button", { name: "Late action" })).toBeDisabled();
  });

  test.describe("denied", () => {
    test.use({ permissions: [] });
    test("shows the banner and keeps the control disabled", async ({ page, context }) => {
      await context.clearPermissions();
      await page.goto(GATE);
      await expect(banner(page)).toBeVisible();
      await expect(addVisit(page)).toBeDisabled();
    });
  });
});

test.describe("storage", () => {
  for (const [name, script] of [
    [
      "Storage methods throw",
      () => {
        for (const m of ["getItem", "setItem", "removeItem"] as const)
          Object.defineProperty(Storage.prototype, m, {
            value: () => {
              throw new DOMException("blocked", "SecurityError");
            },
          });
      },
    ],
    [
      "window.localStorage getter throws",
      () => {
        Object.defineProperty(window, "localStorage", {
          get: () => {
            throw new DOMException("blocked", "SecurityError");
          },
        });
      },
    ],
  ] as const) {
    test(`${name}: no page error, gate and banner still work`, async ({ page, context }) => {
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.addInitScript(script);
      await setup(page);
      await page.clock.runFor(61_000);
      await settle(page);
      await context.setGeolocation({ ...HERE, accuracy: 500 });
      await page.clock.runFor(305_000);
      await expect(banner(page)).toBeVisible();
      expect(errors).toEqual([]);
    });
  }

  // Field reality, beyond the brief's letter: with storage blocked every point is dropped before it
  // is sent, so the server sees the officer as "location off" all day. An in-memory fallback fixes it.
  test("with storage blocked, heartbeat pings still reach the server", async ({ page }) => {
    await page.addInitScript(() => {
      for (const m of ["getItem", "setItem", "removeItem"] as const)
        Object.defineProperty(Storage.prototype, m, {
          value: () => {
            throw new DOMException("blocked", "SecurityError");
          },
        });
    });
    const sent = await setup(page);
    await page.clock.runFor(61_000);
    await expect.poll(() => sent.length, { timeout: 3_000 }).toBeGreaterThan(0);
  });

  test("a corrupt queue (bad JSON) is dropped without an error", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await seedQueue(page, "{not json");
    const sent = await setup(page);
    await page.clock.runFor(61_000);
    await expect.poll(() => sent.length).toBe(1);
    expect(errors).toEqual([]);
  });

  test("garbage entries are skipped; valid ones are sent", async ({ page }) => {
    await seedQueue(page, [
      null,
      "x",
      { lat: "12", lng: 77, acc: 10, t: 1 },
      { lat: 12.9, lng: 77.5, acc: 10, t: Number.NaN },
      { lat: 12.9, lng: 77.5, acc: 10 },
      { lat: 12.9, lng: 77.5, acc: 10, t: Date.UTC(2026, 11, 1) },
    ]);
    const sent = await setup(page);
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]!.body.points).toEqual([{ lat: 12.9, lng: 77.5, acc: 10, t: new Date(Date.UTC(2026, 11, 1)).toISOString() }]);
  });
});

test("tracker page: axe clean and no horizontal scroll with the banner hidden", async ({ page }) => {
  await setup(page);
  await axeClean(page);
  await noHorizontalScroll(page);
});
