// T2.2 edge cases (e2e, production server): Start work gating (denied, accuracy 100 vs 100.01), double click and two
// tabs (idempotent), a day finished in another tab, the 6th attempt in a minute, replayed actions with a foreign/null/
// missing Origin and without a session, location_off_since (banner, Add shop visit not clickable), tracker/banner only
// while working, exact state texts with IST times, totals versus rows (lakh/crore, null value, 100 visits), another
// officer's rows, escaping, no view row (error page, no loop), and layout at 375/1280 (axe, no style attributes, no CSP
// violations, screenshots). Users and view rows are added through the fake's service API (no reseed).
// Framework-owned inline styles (Next's route announcer, React's hidden $ACTION_ID_ input) and
// empty style="" left by the runtime on hidden inputs (no source sets it) are excluded.
// Seam gap: the fake server has no control route for failNext, so a PostgREST timeout is covered in
// tests/today-edge.test.ts; here a malformed view row stands in for a failed query.
import { expect, test, type Browser, type BrowserContext, type Page, type Request } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { axeClean, loginAs, noHorizontalScroll, shot } from "./helpers";

test.skip(process.env.E2E_DEV === "1", "targets the production server");

const APP_PORT = Number(process.env.E2E_APP_PORT) || 3100;
const ORIGIN = `http://localhost:${APP_PORT}`;
const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT || 54329}`;
const DOMAIN = "users.field-assist.internal";
const LEAK = /\bat \S+ \(|node_modules|[A-Z]:\\|webpack-internal|\.tsx?:\d+|PGRST|P0001|bad_input|day_finished|SUPABASE_|CSRF_SECRET/;
const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const SERVICE = `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u({ role: "service_role", exp: 4102444800 })}.sig`;
const svc = { authorization: `Bearer ${SERVICE}`, apikey: "canary-anon-key", "content-type": "application/json" };
const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const ist = (iso: string) => new Date(Date.parse(iso) + 330 * 60_000).toISOString().slice(11, 16);
const GOOD = { latitude: 13.0418, longitude: 80.2341, accuracy: 10 };
const OTHER_ID = "00000000-0000-4000-8000-0000000000e9";

async function post(table: string, row: Record<string, unknown>) {
  const r = await fetch(`${FAKE}/rest/v1/${table}`, { method: "POST", headers: svc, body: JSON.stringify(row) });
  expect(r.status, table).toBe(201);
}
async function patchDay(id: string, patch: Record<string, unknown>) {
  const r = await fetch(`${FAKE}/rest/v1/employee_today_v?id=eq.${id}`, { method: "PATCH", headers: svc, body: JSON.stringify(patch) });
  expect(r.status).toBeLessThan(300);
}
async function getDay(id: string) {
  const r = await fetch(`${FAKE}/rest/v1/employee_today_v?id=eq.${id}&select=*`, { headers: svc });
  return ((await r.json()) as Record<string, unknown>[])[0];
}
const started = () => new Date(Date.now() - 3_600_000).toISOString();
const WORKING = () => ({ work_started_at: started(), status: "working" });

/** A new officer with a view row (unless day === null). */
async function officer(prefix: string, day: Record<string, unknown> | null = {}) {
  const name = `${prefix}${randomUUID().slice(0, 8)}`;
  const res = await fetch(`${FAKE}/auth/v1/admin/users`, {
    method: "POST",
    headers: svc,
    body: JSON.stringify({ email: `${name}@${DOMAIN}`, password: "password", app_metadata: { role: "officer" } }),
  });
  expect(res.status).toBe(200);
  const { id } = (await res.json()) as { id: string };
  await post("profiles", { id, username: name, full_name: "Karthik Subramanian", role: "officer", hq: "Chennai", active: true });
  if (day)
    await post("employee_today_v", {
      id,
      full_name: "Karthik Subramanian",
      hq: "Chennai",
      beat: "T. Nagar – Pondy Bazaar",
      distributor_name: "Sri Balaji Agencies",
      joint_working: false,
      joint_role: null,
      joint_name: null,
      checked_in_at: new Date(Date.now() - 2 * 3_600_000).toISOString(),
      work_started_at: null,
      work_ended_at: null,
      location_off_since: null,
      status: "checked_in",
      ...day,
    });
  return { name, id };
}
let vseq = 0;
async function visit(officerId: string, over: Record<string, unknown> = {}) {
  vseq += 1;
  await post("visits_v", {
    id: randomUUID(),
    officer_id: officerId,
    work_date: today(),
    created_at: new Date(Date.now() - 3_000_000 + vseq * 1_000).toISOString(),
    shop_name: `Shop ${vseq}`,
    shopkeeper_name: "Murugan",
    outcome: "order",
    order_value: 1000,
    ...over,
  });
}

async function open(page: Page, name: string) {
  await loginAs(page, name);
  await page.waitForURL(/\/(checkin|today)$/);
  await page.goto("/today");
  await expect(page).toHaveURL(/\/today$/);
}
async function newCtx(browser: Browser, geo: typeof GOOD | null): Promise<BrowserContext> {
  return browser.newContext(geo ? { baseURL: ORIGIN, geolocation: geo, permissions: ["geolocation"] } : { baseURL: ORIGIN });
}
const startBtn = (p: Page) => p.getByRole("button", { name: "Start work" });
const banners = (p: Page) => p.getByRole("alertdialog", { includeHidden: true });
const kpi = (p: Page, k: string) => p.locator("div.grid > div").filter({ hasText: k }).locator("b");
const badges = (p: Page) => p.locator("ul li > span.shrink-0").allTextContents();
const rupees = (s: string) => Number(s.replace(/[^\d]/g, ""));
const isAction = (r: Request) => r.method() === "POST" && !!r.headers()["next-action"];

// Each test makes its own officer, so the tests are independent (one failure does not skip the rest).
test.describe("today edge (desktop)", () => {
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== "desktop", "stateful: one project");
    test.setTimeout(90_000);
  });

  // ---------------------------------------------------------------------------------------------- start gating
  test("geolocation denied: Start work stays disabled with the location text; nothing is posted", async ({ browser }) => {
    const u = await officer("td.den.");
    const ctx = await newCtx(browser, null);
    try {
      const page = await ctx.newPage();
      await open(page, u.name);
      let actions = 0; // counted after the login action
      page.on("request", (r) => void (isAction(r) && actions++));
      await expect(startBtn(page)).toBeDisabled();
      await expect(page.getByText("Turn on location to start work")).toBeVisible();
      await startBtn(page).click({ force: true });
      await page.waitForTimeout(500);
      expect(actions).toBe(0);
      expect((await getDay(u.id))!.work_started_at).toBeNull();
    } finally {
      await ctx.close();
    }
  });

  test("accuracy 100 m enables Start work; 100.01 m keeps it disabled", async ({ browser }) => {
    for (const [acc, enabled] of [
      [100, true],
      [100.01, false],
    ] as const) {
      const u = await officer("td.acc.");
      const ctx = await newCtx(browser, { ...GOOD, accuracy: acc });
      try {
        const page = await ctx.newPage();
        await open(page, u.name);
        await page.waitForTimeout(1_000); // let the watch deliver a fix
        if (enabled) await expect(startBtn(page)).toBeEnabled();
        else await expect(startBtn(page)).toBeDisabled();
      } finally {
        await ctx.close();
      }
    }
  });

  test("double click: one start, the page becomes Working, the start time does not move on a second start", async ({ browser }) => {
    const u = await officer("td.dbl.");
    const ctx = await newCtx(browser, GOOD);
    try {
      const page = await ctx.newPage();
      await open(page, u.name);
      await expect(startBtn(page)).toBeEnabled();
      await startBtn(page).dblclick();
      await expect(page.getByText("Working · location on")).toBeVisible();
      const first = (await getDay(u.id))!.work_started_at;
      expect(first).toBeTruthy();
      await expect(page.locator("p[role=alert]")).toHaveCount(0);
      // Two tabs: the second tab still shows Start work; clicking it is idempotent.
      const b = await ctx.newPage();
      await patchDay(u.id, { work_started_at: null }); // render tab B as not started
      await b.goto("/today");
      await patchDay(u.id, { work_started_at: first });
      await expect(startBtn(b)).toBeEnabled();
      await startBtn(b).click();
      await expect(b.getByText("Working · location on")).toBeVisible();
      expect((await getDay(u.id))!.work_started_at).toBe(first);
    } finally {
      await ctx.close();
    }
  });

  test("day finished in another tab: Start work shows the friendly text and starts nothing", async ({ browser }) => {
    const u = await officer("td.fin.");
    const ctx = await newCtx(browser, GOOD);
    try {
      const page = await ctx.newPage();
      await open(page, u.name);
      await expect(startBtn(page)).toBeEnabled();
      const ended = new Date().toISOString();
      await patchDay(u.id, { work_ended_at: ended, status: "finished" });
      await startBtn(page).click();
      const alert = page.locator("p[role=alert]");
      await expect(alert).toHaveText("Your day is already finished");
      expect(await alert.innerText()).not.toMatch(LEAK);
      expect((await getDay(u.id))!.work_started_at).toBeNull();
      await page.reload();
      await expect(page.getByText(`Day finished · report sent ${ist(ended)}`)).toBeVisible();
    } finally {
      await ctx.close();
    }
  });

  test("the 6th Start work in a minute is rate-limited", async ({ browser }) => {
    const u = await officer("td.rl.");
    const ctx = await newCtx(browser, GOOD);
    try {
      const page = await ctx.newPage();
      await open(page, u.name);
      await patchDay(u.id, { work_ended_at: new Date().toISOString() }); // every attempt fails in the RPC
      const alert = page.locator("p[role=alert]");
      for (let i = 0; i < 5; i++) {
        await expect(startBtn(page)).toBeEnabled();
        const done = page.waitForResponse((r) => isAction(r.request()));
        await startBtn(page).click();
        await done;
        await expect(alert).toHaveText("Your day is already finished");
      }
      await expect(startBtn(page)).toBeEnabled();
      await startBtn(page).click();
      await expect(alert).toHaveText("Too many attempts, try again in a minute");
    } finally {
      await ctx.close();
    }
  });

  test("a replayed start with a foreign, null or missing Origin starts nothing; same Origin does (control); anonymous goes to /login", async ({ browser }) => {
    const u = await officer("td.org.");
    const ctx = await newCtx(browser, GOOD);
    try {
      const page = await ctx.newPage();
      await open(page, u.name);
      await expect(startBtn(page)).toBeEnabled();
      const reqP = page.waitForRequest(isAction);
      await startBtn(page).click();
      const req = await reqP;
      await expect(page.getByText("Working · location on")).toBeVisible();
      const body = req.postDataBuffer()!;
      const base = await req.allHeaders();
      const headers = (origin?: string) => {
        const h: Record<string, string> = {};
        for (const [k, v] of Object.entries(base)) if (!k.startsWith(":") && !["origin", "cookie", "content-length", "host"].includes(k)) h[k] = v;
        if (origin) h.origin = origin;
        return h;
      };
      for (const origin of ["https://evil.test", "null", undefined]) {
        await patchDay(u.id, { work_started_at: null, status: "checked_in" });
        const r = await page.request.post("/today", { headers: headers(origin), data: body, maxRedirects: 0 });
        expect(await r.text()).not.toMatch(LEAK);
        expect((await getDay(u.id))!.work_started_at, `origin ${origin}`).toBeNull();
      }
      const ok = await page.request.post("/today", { headers: headers(ORIGIN), data: body, maxRedirects: 0 });
      expect(ok.status()).toBeLessThan(500);
      expect((await getDay(u.id))!.work_started_at).toBeTruthy(); // the replay itself is valid

      await patchDay(u.id, { work_started_at: null, status: "checked_in" });
      const anon = await browser.newContext();
      try {
        const r = await anon.request.post(`${ORIGIN}/today`, { headers: headers(ORIGIN), data: body, maxRedirects: 0 });
        expect(r.status()).toBeLessThan(500);
        expect(`${r.headers()["x-action-redirect"] ?? ""} ${r.headers()["location"] ?? ""}`).toContain("/login");
        expect((await getDay(u.id))!.work_started_at).toBeNull();
      } finally {
        await anon.close();
      }
    } finally {
      await ctx.close();
    }
  });

  // ---------------------------------------------------------------------------------------------- location off
  test("location_off_since set (location denied): banner, Add shop visit disabled and a click does nothing, Finish → /today#finish-confirm", async ({ browser }) => {
    const u = await officer("td.off.", { ...WORKING(), location_off_since: started() });
    const ctx = await newCtx(browser, null);
    try {
      const page = await ctx.newPage();
      await open(page, u.name);
      await expect(page.getByRole("alertdialog", { name: "Turn on location" })).toBeVisible();
      await expect(page.getByText("Working · location off")).toBeVisible();
      const add = page.getByRole("button", { name: "Add shop visit" });
      await expect(add).toBeDisabled();
      expect(await page.locator('a[href="/visits/new"]').count()).toBe(0);
      await add.click({ force: true });
      await add.dispatchEvent("click");
      await page.waitForTimeout(500);
      await expect(page).toHaveURL(/\/today$/);
      for (const l of await page.getByRole("link", { name: "Finish work", includeHidden: true }).all())
        expect(await l.getAttribute("href")).toBe("/today#finish-confirm");
    } finally {
      await ctx.close();
    }
  });

  test("location_off_since set while the phone has a good fix: the server-driven banner is still shown and Add stays disabled", async ({ browser }) => {
    const u = await officer("td.off2.", { ...WORKING(), location_off_since: started() });
    const ctx = await newCtx(browser, GOOD);
    try {
      const page = await ctx.newPage();
      await open(page, u.name);
      await page.waitForTimeout(3_000); // let the tracker get a fix
      await expect(page.getByRole("button", { name: "Add shop visit" })).toBeDisabled();
      await expect(page.getByRole("alertdialog", { name: "Turn on location" })).toBeVisible();
    } finally {
      await ctx.close();
    }
  });

  test("tracker/banner and csrf meta: mounted while working, absent when not started or finished", async ({ browser }) => {
    const ctx = await newCtx(browser, GOOD);
    try {
      for (const [day, n] of [
        [{}, 0],
        [WORKING(), 1],
        [{ ...WORKING(), work_ended_at: new Date().toISOString(), status: "finished", location_off_since: started() }, 0],
      ] as const) {
        const u = await officer("td.trk.", day);
        const page = await ctx.newPage();
        await ctx.clearCookies();
        await open(page, u.name);
        await expect(banners(page), JSON.stringify(day)).toHaveCount(n);
        expect(await page.locator('meta[name="csrf-token"]').getAttribute("content")).toMatch(/^[A-Za-z0-9_-]{43}$/);
        await page.close();
      }
    } finally {
      await ctx.close();
    }
  });

  // ---------------------------------------------------------------------------------------------- data
  test("times in IST regardless of the browser zone; other officer's visits never appear; newest first", async ({ browser }) => {
    const checkedIn = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const u = await officer("td.ist.", { ...WORKING(), checked_in_at: checkedIn });
    const base = Date.now();
    const t = (m: number) => new Date(base - m * 60_000).toISOString(); // fixed base: no minute-boundary flake
    await visit(u.id, { shop_name: "Oldest", created_at: t(50) });
    await visit(u.id, { shop_name: "Newest", created_at: t(5) });
    await visit(u.id, { shop_name: "Middle", created_at: t(20) });
    await visit(OTHER_ID, { shop_name: "Hidden Other Officer Shop" });
    const ctx = await browser.newContext({ baseURL: ORIGIN, geolocation: GOOD, permissions: ["geolocation"], timezoneId: "America/New_York" });
    try {
      const page = await ctx.newPage();
      await open(page, u.name);
      await expect(page.getByText(`Checked in ${ist(checkedIn)}`)).toBeVisible();
      await expect(page.getByText(`Murugan · ${ist(t(5))}`)).toBeVisible();
      expect(await page.locator("ul li b").allTextContents()).toEqual(["Newest", "Middle", "Oldest"]);
      await expect(page.getByText("Hidden Other Officer Shop")).toHaveCount(0);
      await expect(page.getByText("Today's visits (3)")).toBeVisible();
    } finally {
      await ctx.close();
    }
  });

  test("zero visits, a null order value, lakh and crore grouping; KPIs equal the row sums", async ({ browser }) => {
    const ctx = await newCtx(browser, GOOD);
    try {
      const zero = await officer("td.z.", WORKING());
      const page = await ctx.newPage();
      await open(page, zero.name);
      await expect(page.getByText("Today's visits (0)")).toBeVisible();
      await expect(kpi(page, "Order value")).toHaveText("₹0");
      expect(await page.locator("ul li").count()).toBe(0);

      const u = await officer("td.sum.", WORKING());
      await visit(u.id, { order_value: null });
      await visit(u.id, { outcome: "not_converted", order_value: null });
      await visit(u.id, { order_value: "9899999.00" });
      await visit(u.id, { order_value: 100000 });
      await visit(u.id, { order_value: 1 });
      await ctx.clearCookies();
      await open(page, u.name);
      const b = await badges(page);
      expect(b).toContain("Order ₹0");
      expect(b).toContain("Order ₹98,99,999");
      expect(b).toContain("Order ₹1,00,000");
      expect(b).toContain("Not converted");
      await expect(kpi(page, "Visits")).toHaveText("5");
      await expect(kpi(page, "Orders")).toHaveText("4");
      await expect(kpi(page, "Order value")).toHaveText("₹1,00,00,000");
      expect(rupees(await kpi(page, "Order value").innerText())).toBe(b.reduce((s, x) => s + (x.startsWith("Order") ? rupees(x) : 0), 0));
    } finally {
      await ctx.close();
    }
  });

  test("100 visits: all 100 cards, totals equal the sums, no horizontal scroll at 375", async ({ browser }) => {
    const u = await officer("td.100.", WORKING());
    await Promise.all(Array.from({ length: 100 }, (_, i) => visit(u.id, i % 4 === 0 ? { outcome: "not_converted", order_value: null } : { order_value: "2500.00" })));
    const ctx = await newCtx(browser, GOOD);
    try {
      const page = await ctx.newPage();
      await page.setViewportSize({ width: 375, height: 812 });
      await open(page, u.name);
      await expect(page.getByText("Today's visits (100)")).toBeVisible();
      expect(await page.locator("ul li").count()).toBe(100);
      await expect(kpi(page, "Orders")).toHaveText("75");
      await expect(kpi(page, "Order value")).toHaveText("₹1,87,500");
      await noHorizontalScroll(page);
    } finally {
      await ctx.close();
    }
  });

  test("HTML and script in shop names, beat and distributor render as text and never run", async ({ browser }) => {
    const u = await officer("td.xss.", { ...WORKING(), beat: `"><img src=x onerror="window.__p1=1">`, distributor_name: "<script>window.__p2=1</script>" });
    await visit(u.id, { shop_name: "<img src=x onerror=window.__p3=1>", shopkeeper_name: "<script>window.__p4=1</script>" });
    const ctx = await newCtx(browser, GOOD);
    try {
      const page = await ctx.newPage();
      await open(page, u.name);
      await expect(page.getByText(`"><img src=x onerror="window.__p1=1">`)).toBeVisible();
      await expect(page.getByText("<script>window.__p2=1</script>")).toBeVisible();
      await expect(page.getByText("<img src=x onerror=window.__p3=1>")).toBeVisible();
      expect(await page.locator("img[src=x]").count()).toBe(0);
      const flags = await page.evaluate(() => ["__p1", "__p2", "__p3", "__p4"].map((k) => (window as never as Record<string, unknown>)[k]));
      expect(flags).toEqual([undefined, undefined, undefined, undefined]);
    } finally {
      await ctx.close();
    }
  });

  test("no view row: the error page, not a redirect loop", async ({ browser }) => {
    const u = await officer("td.norow.", null);
    const ctx = await newCtx(browser, GOOD);
    try {
      const page = await ctx.newPage();
      const navs: string[] = [];
      page.on("framenavigated", (f) => f === page.mainFrame() && navs.push(f.url()));
      await open(page, u.name);
      navs.length = 0;
      await page.reload();
      await expect(page.getByText("Something went wrong")).toBeVisible();
      await expect(page).toHaveURL(/\/today$/);
      expect(navs.filter((n) => /checkin/.test(n))).toEqual([]);
      expect(await page.content()).not.toMatch(LEAK);
    } finally {
      await ctx.close();
    }
  });

  test("a malformed view row (a failed query stand-in): the error page without internals", async ({ browser }) => {
    const u = await officer("td.bad.", { full_name: null });
    const ctx = await newCtx(browser, GOOD);
    try {
      const page = await ctx.newPage();
      await open(page, u.name);
      await expect(page.getByText("Something went wrong")).toBeVisible();
      expect(await page.content()).not.toMatch(LEAK);
    } finally {
      await ctx.close();
    }
  });
});

// ------------------------------------------------------------------------------------------------ layout
test.describe("today edge layout (desktop)", () => {
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== "desktop", "viewport set explicitly; one project");
    test.setTimeout(120_000);
  });

  const states: [string, () => Record<string, unknown>, boolean][] = [
    ["not-started", () => ({}), true],
    ["working", () => WORKING(), true],
    ["location-off", () => ({ ...WORKING(), location_off_since: started() }), false],
    ["finished", () => ({ ...WORKING(), work_ended_at: new Date().toISOString(), status: "finished" }), true],
  ];
  for (const [state, day, geo] of states) {
    test(`${state}: 375 and 1280, axe clean, no style attributes, no CSP violations, screenshot`, async ({ browser }) => {
      const u = await officer(`td.l.${state.replace("-", "")}.`, day());
      await visit(u.id, { shop_name: "Sri Murugan Stores" });
      await visit(u.id, { shop_name: "Ananda Bhavan Provisions", outcome: "not_converted", order_value: null });
      const ctx = await newCtx(browser, geo ? GOOD : null);
      try {
        const page = await ctx.newPage();
        const csp: string[] = [];
        page.on("console", (m) => /Content Security Policy|Refused to/i.test(m.text()) && csp.push(m.text()));
        await page.addInitScript(() => {
          const w = window as unknown as { __csp: string[] };
          w.__csp = [];
          document.addEventListener("securitypolicyviolation", (e) => w.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
        });
        await open(page, u.name);
        for (const width of [375, 1280]) {
          await page.setViewportSize({ width, height: 900 });
          await expect(page.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();
          await page.waitForTimeout(300);
          await noHorizontalScroll(page);
          await axeClean(page);
          expect(await page.locator("body [style]").evaluateAll((els) => els.filter((e) => !e.closest("next-route-announcer") && e.id !== "__next-route-announcer__" && !(e.getAttribute("name") ?? "").startsWith("$ACTION_ID_") && e.getAttribute("style") !== "").map((e) => e.outerHTML.slice(0, 120)))).toEqual([]);
          await shot(page, `today-edge-${state}-${width}`);
        }
        expect(await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp)).toEqual([]);
        expect(csp).toEqual([]);
      } finally {
        await ctx.close();
      }
    });
  }
});
