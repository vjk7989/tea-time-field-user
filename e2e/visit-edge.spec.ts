// T2.3c edge cases for the visit form (production server): redirects unless working, a fresh client_key per load
// (never from the URL, also after client-side navigation), Save gating per required field / 2 of 3 photos / no outcome,
// double click, Enter twice and three synchronous clicks → one visit, retry after a validation error and after an RPC
// error keeps the fields and photos, the error is in role=alert, the phone lookup (debounce at 599/600 ms with
// page.clock, never in a URL or GET, no call for an invalid phone, aria-live), geolocation denied then granted,
// fields of the other outcome are not posted, HTML stored and shown as text, layout at 375/1280 (no horizontal scroll,
// axe, 44 px targets, labels, step order of s-visit, screenshots), anonymous and admin access.
// Users and rows are added through the fake's service API (no reseed). Stateful: desktop project only, --workers=1.
// Seam gaps: the fake server registers no shop_seen RPC and has no control route to add one or to fail an RPC, so
// "Visited before" text cannot be produced here; an RPC error is provoked with a pre-existing visits_v row carrying the
// page's client_key and a non-UUID id (record_visit returns it as a duplicate, which saveVisit rejects).
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { expect, test, type BrowserContext, type Page, type Request } from "@playwright/test";
import { AUTH_COOKIE_NAME, axeClean, loginAs, noHorizontalScroll, shot } from "./helpers";

test.skip(process.env.E2E_DEV === "1", "targets the production server");

const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT || 54329}`;
const DOMAIN = "users.field-assist.internal";
const AUTH = AUTH_COOKIE_NAME;
const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const SERVICE = `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u({ role: "service_role", exp: 4102444800 })}.sig`;
const svc = { authorization: `Bearer ${SERVICE}`, apikey: "canary-anon-key", "content-type": "application/json" };
const GOOD = { latitude: 13.0418, longitude: 80.2341, accuracy: 10 };
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const jpeg = { name: "p.jpg", mimeType: "image/jpeg", buffer: readFileSync("e2e/fixtures/photo.jpg") };
const PHONE = "9845012345";

async function post(table: string, row: Record<string, unknown>) {
  const r = await fetch(`${FAKE}/rest/v1/${table}`, { method: "POST", headers: svc, body: JSON.stringify(row) });
  expect(r.status, table).toBe(201);
}
async function patch(table: string, filter: string, body: Record<string, unknown>) {
  const r = await fetch(`${FAKE}/rest/v1/${table}?${filter}`, { method: "PATCH", headers: svc, body: JSON.stringify(body) });
  expect(r.status, table).toBeLessThan(300);
}
async function del(table: string, filter: string) {
  await fetch(`${FAKE}/rest/v1/${table}?${filter}`, { method: "DELETE", headers: svc });
}
async function visitsOf(officerId: string) {
  const r = await fetch(`${FAKE}/rest/v1/visits_v?officer_id=eq.${officerId}&select=*`, { headers: svc });
  return (await r.json()) as Record<string, unknown>[];
}

type DayKind = "working" | "not_started" | "not_checked_in" | "finished";
function dayRow(id: string, kind: DayKind) {
  const h = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();
  return {
    id, full_name: "Karthik Subramanian", hq: "Chennai", beat: "B", distributor_name: "D", joint_working: false, joint_role: null, joint_name: null,
    checked_in_at: kind === "not_checked_in" ? null : h(3),
    work_started_at: kind === "working" || kind === "finished" ? h(2) : null,
    work_ended_at: kind === "finished" ? h(1) : null,
    location_off_since: null,
    status: kind === "working" ? "working" : kind === "finished" ? "finished" : kind === "not_started" ? "checked_in" : "not_checked_in",
  };
}

/** A new user (no reseed). Officers get a view row unless day === null. */
async function mkUser(prefix: string, opts: { role?: "officer" | "admin"; day?: DayKind | null } = {}) {
  const name = `${prefix}${randomUUID().slice(0, 8)}`;
  const role = opts.role ?? "officer";
  const res = await fetch(`${FAKE}/auth/v1/admin/users`, {
    method: "POST",
    headers: svc,
    body: JSON.stringify({ email: `${name}@${DOMAIN}`, password: "password", app_metadata: { role } }),
  });
  expect(res.status).toBe(200);
  const { id } = (await res.json()) as { id: string };
  await post("profiles", { id, username: name, full_name: "Karthik Subramanian", role, hq: "Chennai", active: true });
  const day = opts.day === undefined ? "working" : opts.day;
  if (role === "officer" && day) await post("employee_today_v", dayRow(id, day));
  return { name, id };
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

async function signIn(page: Page, name: string) {
  await loginAs(page, name);
  await page.waitForURL(/[/](checkin|today)$/);
}
async function openForm(page: Page, prefix: string) {
  const u = await mkUser(prefix);
  await recordActions(page);
  await signIn(page, u.name);
  await page.goto("/visits/new");
  await expect(page.getByRole("heading", { level: 1, name: "Shop visit" })).toBeVisible();
  return u;
}
const clientKey = (page: Page) => page.locator('input[type="hidden"][name="client_key"]').inputValue();
const saveBtn = (page: Page) => page.getByRole("button", { name: "Save visit" });

async function fillShop(page: Page, over: Partial<Record<"shop" | "keeper" | "phone" | "area", string>> = {}) {
  await page.getByLabel("Shop name").fill(over.shop ?? "Sri Murugan Provisions");
  await page.getByLabel("Shopkeeper name").fill(over.keeper ?? "Murugan S");
  await page.getByLabel("Shopkeeper phone").fill(over.phone ?? "98450 12345");
  if (over.area !== undefined) await page.getByLabel("Area / address (optional)").fill(over.area);
}
async function takePhotos(page: Page, n = 3) {
  for (let i = 1; i <= n; i++) {
    await expect(page.locator(`#photo${i}-file`)).toBeEnabled();
    await page.locator(`#photo${i}-file`).setInputFiles(jpeg);
    await expect(page.getByText(`${i} of 3`)).toBeVisible();
  }
}
async function order(page: Page, notes = "20 cartons tea", value = "", underBanner = false) {
  // underBanner: the location banner (a modal alertdialog) covers the page while location is off; click via the DOM.
  const btn = page.getByRole("button", { name: /^Order taken/ });
  await (underBanner ? btn.dispatchEvent("click") : btn.click());
  await page.getByLabel("Order requirements").fill(notes);
  if (value) await page.getByLabel(/^Order value/).fill(value);
}

// ---- Server Action requests --------------------------------------------------------------------------------------
// Playwright returns no post data for the multipart save body (it carries files), so the page's fetch is wrapped by an
// init script that logs each Server Action FormData (keys without React's "_<id>_" prefix; files as "<file:size>")
// into sessionStorage, which survives the action's redirect.
async function recordActions(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { fetch: typeof fetch; __rec?: boolean };
    if (w.__rec) return;
    w.__rec = true;
    const orig = w.fetch.bind(window);
    w.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      if (h.has("next-action") && init?.body instanceof FormData) {
        const f: Record<string, string> = {};
        for (const [k, v] of init.body.entries()) f[k.replace(/^_?\d+_/, "")] = typeof v === "string" ? v : `<file:${v.size}>`;
        const log = JSON.parse(sessionStorage.getItem("__acts") ?? "[]") as unknown[];
        log.push(f);
        sessionStorage.setItem("__acts", JSON.stringify(log));
      }
      return orig(input, init);
    };
  });
}
type Fields = Record<string, string>;
const actions = (page: Page) => page.evaluate(() => JSON.parse(sessionStorage.getItem("__acts") ?? "[]") as Record<string, string>[]);
const saves = async (page: Page) => (await actions(page)).filter((f) => "client_key" in f);
const lookups = async (page: Page) => (await actions(page)).filter((f) => !("client_key" in f) && "phone" in f);
const has = (f: Fields, k: string) => Object.prototype.hasOwnProperty.call(f, k);
/** Waits for the save to land on the saved page and returns the one save body. */
async function savedBody(page: Page): Promise<Fields> {
  await page.waitForURL(/\/visits\/[0-9a-f-]{36}\/saved$/);
  const s = await saves(page);
  expect(s).toHaveLength(1);
  return s[0]!;
}

test.describe("visit form: edges", () => {
  test.describe.configure({ mode: "default" }); // every test makes its own officer: one failure does not skip the rest
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "stateful: one project"));
  test.use({ geolocation: GOOD, permissions: ["geolocation"] });

  // ------------------------------------------------------------------------------------------- access and redirects
  for (const kind of ["not_checked_in", "not_started", "finished"] as const) {
    test(`day ${kind} → the page redirects to /today and renders no form`, async ({ page }) => {
      const u = await mkUser(`v.r.${kind.slice(0, 3)}.`, { day: kind });
      await signIn(page, u.name);
      const res = await page.request.get("/visits/new", { maxRedirects: 0 });
      expect([303, 307, 308]).toContain(res.status());
      expect(new URL(res.headers()["location"] ?? "", "http://x").pathname).toBe("/today");
      await page.goto("/visits/new");
      await expect(page).toHaveURL(kind === "not_checked_in" ? /\/checkin$/ : /\/today$/);
      await expect(page.getByRole("button", { name: "Save visit" })).toHaveCount(0);
      await expect(page.locator('input[name="client_key"]')).toHaveCount(0);
    });
  }

  test("a day finished while the form is open: Save → /today and no visit stored", async ({ page }) => {
    const u = await openForm(page, "v.fin.");
    await fillShop(page);
    await order(page);
    await takePhotos(page);
    await patch("employee_today_v", `id=eq.${u.id}`, { work_ended_at: new Date().toISOString(), status: "finished" });
    await saveBtn(page).click();
    await page.waitForURL(/\/today$/);
    expect(await visitsOf(u.id)).toEqual([]);
  });

  test("anonymous → /login, no form", async ({ browser }) => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto("/visits/new");
    await expect(page).toHaveURL(/\/login(\?|$)/);
    await expect(page.locator('input[name="client_key"]')).toHaveCount(0);
    await ctx.close();
  });

  test("admin session → /login?e=role, no form", async ({ page }) => {
    const u = await mkUser("v.adm.", { role: "admin" });
    await page.context().addCookies([cookie(AUTH, await mintCookie(u.name))]);
    await page.goto("/visits/new");
    await expect(page).toHaveURL(/\/login\?e=role$/);
    await expect(page.locator('input[name="client_key"]')).toHaveCount(0);
  });

  // ------------------------------------------------------------------------------------------- client_key
  test("client_key is a fresh UUID v4 on every load and never taken from the URL", async ({ page }) => {
    await openForm(page, "v.key.");
    const keys = [await clientKey(page)];
    await page.reload();
    keys.push(await clientKey(page));
    const forged = "11111111-1111-4111-8111-111111111111";
    await page.goto(`/visits/new?client_key=${forged}&p_client_key=${forged}#client_key=${forged}`);
    keys.push(await clientKey(page));
    for (const k of keys) expect(k).toMatch(UUID_V4);
    expect(new Set(keys).size).toBe(3);
    expect(keys).not.toContain(forged);
  });

  test("client-side navigation (Today → form → Today → form) also gets a fresh client_key", async ({ page }) => {
    await mkUser("v.nav.").then((u) => signIn(page, u.name));
    await page.goto("/today");
    await page.getByRole("link", { name: "Add shop visit" }).click();
    await page.waitForURL(/\/visits\/new$/);
    const a = await clientKey(page);
    await page.getByRole("link", { name: "Back to today" }).click();
    await page.waitForURL(/\/today$/);
    await page.getByRole("link", { name: "Add shop visit" }).click();
    await page.waitForURL(/\/visits\/new$/);
    const b = await clientKey(page);
    expect(a).toMatch(UUID_V4);
    expect(b).toMatch(UUID_V4);
    expect(b).not.toBe(a);
  });

  test("Add next shop after a save opens a form with a new client_key, and the second visit is stored too", async ({ page }) => {
    const u = await openForm(page, "v.next.");
    const first = await clientKey(page);
    await fillShop(page);
    await order(page);
    await takePhotos(page);
    await saveBtn(page).click();
    await page.waitForURL(/\/visits\/[0-9a-f-]{36}\/saved$/);
    const savedUrl = page.url();
    await page.getByRole("link", { name: "Add next shop" }).click();
    await page.waitForURL(/\/visits\/new$/);
    const second = await clientKey(page);
    expect(second).toMatch(UUID_V4);
    expect(second).not.toBe(first);
    // Second visit from a fresh load (photos after a client-side navigation are covered by their own test below).
    await page.goto("/visits/new");
    expect(await clientKey(page)).not.toBe(first);
    await fillShop(page, { shop: "Second Shop" });
    await order(page);
    await takePhotos(page);
    await saveBtn(page).click();
    await page.waitForURL(/\/visits\/[0-9a-f-]{36}\/saved$/);
    expect(page.url()).not.toBe(savedUrl);
    expect(await visitsOf(u.id)).toHaveLength(2);
  });

  test("photos can be taken after a client-side navigation from Today (Add shop visit)", async ({ page }) => {
    await mkUser("v.soft.").then((u) => signIn(page, u.name));
    await page.goto("/today");
    await page.getByRole("link", { name: "Add shop visit" }).click();
    await page.waitForURL(/\/visits\/new$/);
    for (const n of [1, 2, 3]) await expect(page.locator(`#photo${n}-file`), `photo${n}`).toBeEnabled({ timeout: 10_000 });
    await expect(page.getByRole("status").filter({ hasText: "GPS on" }).first()).toBeVisible();
  });

  // ------------------------------------------------------------------------------------------- Save gating
  test("Save gating: no outcome, each required field missing, whitespace-only, invalid phone, notes for an order", async ({ page }) => {
    await openForm(page, "v.gate.");
    const save = saveBtn(page);
    await fillShop(page);
    await takePhotos(page);
    await expect(save).toBeDisabled(); // no outcome yet

    await page.getByRole("button", { name: /^Not converted/ }).click();
    await expect(save).toBeEnabled(); // not_converted: no reason needed (server: reason optional)

    for (const [label, good] of [["Shop name", "Sri Murugan Provisions"], ["Shopkeeper name", "Murugan S"], ["Shopkeeper phone", "98450 12345"]] as const) {
      for (const bad of ["", "   "]) {
        await page.getByLabel(label).fill(bad);
        await expect(save, `${label}=${JSON.stringify(bad)}`).toBeDisabled();
      }
      await page.getByLabel(label).fill(good);
      await expect(save, label).toBeEnabled();
    }
    for (const bad of ["98450 1234", "58450 12345", "984501234567".slice(0, 11), "abcdefghijk"]) {
      await page.getByLabel("Shopkeeper phone").fill(bad);
      await expect(save, bad).toBeDisabled();
    }
    await page.getByLabel("Shopkeeper phone").fill("9845012345");
    await expect(save).toBeEnabled();
    await page.getByLabel("Area / address (optional)").fill("");
    await expect(save).toBeEnabled(); // area optional

    await page.getByRole("button", { name: /^Order taken/ }).click();
    await expect(save).toBeDisabled(); // order: notes required
    await page.getByLabel(/^Order value/).fill("4,250");
    await expect(save).toBeDisabled(); // value alone is not enough
    await page.getByLabel("Order requirements").fill(" \n ");
    await expect(save).toBeDisabled();
    await page.getByLabel("Order requirements").fill("2 cases");
    await expect(save).toBeEnabled();
    await page.getByLabel(/^Order value/).fill("");
    await expect(save).toBeEnabled(); // value optional
  });

  test("Save stays disabled with 2 of 3 photos and everything else set", async ({ page }) => {
    await openForm(page, "v.two.");
    await fillShop(page);
    await order(page);
    await takePhotos(page, 2);
    await expect(page.getByText("2 of 3")).toBeVisible();
    await expect(saveBtn(page)).toBeDisabled();
    // Pressing Enter in a field does not bypass the gate.
    await page.getByLabel("Shop name").press("Enter");
    await page.waitForTimeout(800);
    expect(await saves(page)).toHaveLength(0);
  });

  test("the inline phone error is announced (role=alert) after blur and cleared when fixed", async ({ page }) => {
    await openForm(page, "v.perr.");
    const phone = page.getByLabel("Shopkeeper phone");
    await phone.fill("12345");
    await phone.blur();
    await expect(page.getByRole("alert").filter({ hasText: "Enter a 10-digit mobile number." })).toBeVisible();
    await expect(phone).toHaveAttribute("aria-invalid", "true");
    await phone.fill("98450 12345");
    await expect(page.getByRole("alert").filter({ hasText: "Enter a 10-digit mobile number." })).toHaveCount(0);
    await expect(phone).toHaveAttribute("aria-invalid", "false");
  });

  // ------------------------------------------------------------------------------------------- one visit per tap
  test("Enter pressed twice in a field → exactly one save request and one visit", async ({ page }) => {
    const u = await openForm(page, "v.enter.");
    await fillShop(page);
    await order(page);
    await takePhotos(page);
    await page.getByLabel("Shopkeeper name").focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await savedBody(page);
    expect(await visitsOf(u.id)).toHaveLength(1);
  });

  test("three synchronous clicks on Save → exactly one save request and one visit", async ({ page }) => {
    const u = await openForm(page, "v.tri.");
    await fillShop(page);
    await order(page);
    await takePhotos(page);
    await saveBtn(page).evaluate((b: HTMLButtonElement) => {
      b.click();
      b.click();
      b.click();
    });
    await savedBody(page);
    expect(await visitsOf(u.id)).toHaveLength(1);
  });

  // ------------------------------------------------------------------------------------------- errors and retry
  test("a rejected value (-5) shows in role=alert; fixing it to 1,00,000 and saving again works with the same photos", async ({ page }) => {
    const u = await openForm(page, "v.val.");
    const key = await clientKey(page);
    await fillShop(page, { area: "T. Nagar" });
    await order(page, "20 cartons tea", "-5");
    await takePhotos(page);
    await saveBtn(page).click();
    const alert = page.getByRole("alert").filter({ hasText: "Check the details and try again" });
    await expect(alert).toBeVisible();
    await expect(page).toHaveURL(/\/visits\/new$/);
    expect(await visitsOf(u.id)).toEqual([]);
    // Everything entered is still there.
    await expect(page.getByLabel("Shop name")).toHaveValue("Sri Murugan Provisions");
    await expect(page.getByLabel("Shopkeeper name")).toHaveValue("Murugan S");
    await expect(page.getByLabel("Shopkeeper phone")).toHaveValue("98450 12345");
    await expect(page.getByLabel("Area / address (optional)")).toHaveValue("T. Nagar");
    await expect(page.getByLabel("Order requirements")).toHaveValue("20 cartons tea");
    await expect(page.getByText("3 of 3")).toBeVisible();
    expect(await clientKey(page)).toBe(key);
    await page.getByLabel(/^Order value/).fill("1,00,000");
    await expect(saveBtn(page)).toBeEnabled();
    await saveBtn(page).click();
    await page.waitForURL(/\/visits\/[0-9a-f-]{36}\/saved$/);
    await expect(page.getByText("Order ₹1,00,000")).toBeVisible();
    const rows = await visitsOf(u.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.order_value).toBe(100000);
  });

  test("an RPC error from the fake: role=alert shown and announced, fields and photos kept, Save again stores one visit", async ({ page }) => {
    const u = await openForm(page, "v.rpc.");
    const key = await clientKey(page);
    const BAD = "not-a-uuid-" + randomUUID().slice(0, 8);
    // record_visit returns this row as a duplicate; its id is not a UUID, so the save fails with a generic error.
    await post("visits_v", { id: BAD, client_key: key, officer_id: "00000000-0000-4000-8000-00000000dead", shop_name: "x", outcome: "order", order_value: null, audio_path: null });
    try {
      await fillShop(page);
      await order(page, "20 cartons tea", "4,250");
      await takePhotos(page);
      const alerts = page.getByRole("alert").filter({ hasText: /\S/ });
      const before = await alerts.allInnerTexts();
      await saveBtn(page).click();
      const alert = page.getByRole("alert").filter({ hasText: "Could not save the visit. Please try again" });
      await expect(alert).toBeVisible();
      expect(before.join("|")).not.toContain("Could not save the visit");
      // Announced: a role=alert region inserted after the submit (implicit aria-live=assertive), or focus inside it.
      const announced = await alert.evaluate((el) => el.getAttribute("role") === "alert" || el.contains(document.activeElement));
      expect(announced).toBe(true);
      await expect(page).toHaveURL(/\/visits\/new$/);
      await expect(page.getByLabel("Shop name")).toHaveValue("Sri Murugan Provisions");
      await expect(page.getByLabel("Order requirements")).toHaveValue("20 cartons tea");
      await expect(page.getByLabel(/^Order value/)).toHaveValue("4,250");
      await expect(page.getByText("3 of 3")).toBeVisible();
      await expect(page.getByAltText(/preview$/)).toHaveCount(3);
      await expect(saveBtn(page)).toBeEnabled();
      expect(await visitsOf(u.id)).toEqual([]);

      await patch("visits_v", `id=eq.${BAD}`, { client_key: "used-" + BAD });
      await saveBtn(page).click();
      await page.waitForURL(/\/visits\/[0-9a-f-]{36}\/saved$/);
      const rows = await visitsOf(u.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.client_key).toBe(key);
    } finally {
      await del("visits_v", `id=eq.${BAD}`);
    }
  });

  // ------------------------------------------------------------------------------------------- phone lookup
  test("lookup: one call 600 ms after the last change (none at 599 ms, none per keystroke)", async ({ page }) => {
    const u = await mkUser("v.deb.");
    await recordActions(page);
    await signIn(page, u.name);
    await page.clock.install();
    await page.goto("/visits/new");
    await expect(page.getByRole("heading", { level: 1, name: "Shop visit" })).toBeVisible();
    await page.clock.pauseAt(Date.now() + 1000);
    const phone = page.getByLabel("Shopkeeper phone");
    await phone.fill("9845012341");
    await page.clock.runFor(300);
    await phone.fill("9845012342");
    await page.clock.runFor(300);
    await phone.fill("9845012343");
    await page.clock.runFor(599);
    await page.waitForTimeout(400); // real time: any request that was sent would be seen
    expect(await lookups(page)).toHaveLength(0);
    await page.clock.runFor(1);
    await expect.poll(async () => (await lookups(page)).map((f) => f.phone)).toEqual(["9845012343"]);
    await page.clock.runFor(5000);
    await page.waitForTimeout(400);
    expect(await lookups(page)).toHaveLength(1);
  });

  test("lookup: typing a number key by key sends one call", async ({ page }) => {
    await openForm(page, "v.keys.");
    await page.getByLabel("Shopkeeper phone").pressSequentially("98450 12345", { delay: 80 });
    await page.waitForTimeout(1500);
    expect((await lookups(page)).map((f) => f.phone)).toEqual([PHONE]);
  });

  test("lookup: an invalid phone makes no call", async ({ page }) => {
    await openForm(page, "v.inv.");
    for (const bad of ["98450 1234", "58450 12345", "12345 67890", "abcdefghij", "0000000000"]) {
      await page.getByLabel("Shopkeeper phone").fill(bad);
      await page.waitForTimeout(900);
    }
    expect(await lookups(page)).toHaveLength(0);
  });

  test("the phone never appears in a URL or a GET request; it travels in POST bodies only", async ({ page }) => {
    const all: Request[] = [];
    page.on("request", (r) => all.push(r));
    await openForm(page, "v.priv.");
    await fillShop(page);
    await expect.poll(async () => (await lookups(page)).length).toBe(1);
    await order(page);
    await takePhotos(page);
    await saveBtn(page).click();
    await savedBody(page);
    const acts = await actions(page);
    await page.goto("/today");
    const forms = [PHONE, "98450 12345", "98450%2012345", "98450+12345", "98450%20", "+919845012345"];
    for (const r of all) {
      for (const f of forms) expect(r.url(), r.url()).not.toContain(f);
      if (r.method() === "GET") expect(r.postData() ?? "").not.toContain("98450");
    }
    for (const f of forms) expect(page.url()).not.toContain(f);
    // It is in the lookup body, as the phone field.
    const posted = all.filter((r) => r.method() === "POST" && !!r.headers()["next-action"]);
    expect(posted.length).toBe(acts.length);
    expect(acts.filter((f) => !("client_key" in f) && "phone" in f).map((f) => f.phone)).toEqual([PHONE]);
  });

  test("lookup result region is aria-live, tied to the phone field, and empty when the shop is unknown", async ({ page }) => {
    // Seam gap: no shop_seen RPC in the fake server, so the "Visited before" text itself cannot be produced here.
    await openForm(page, "v.live.");
    const phone = page.getByLabel("Shopkeeper phone");
    const describedBy = (await phone.getAttribute("aria-describedby")) ?? "";
    const live = page.locator("#v-seen");
    expect(describedBy.split(/\s+/)).toContain("v-seen");
    await expect(live).toHaveAttribute("aria-live", /polite|assertive/);
    await phone.fill("98450 12345");
    await expect.poll(async () => (await lookups(page)).length).toBe(1);
    await page.waitForTimeout(500);
    await expect(live).toHaveText("");
    await expect(page.getByText(/Visited before/)).toHaveCount(0);
  });

  // ------------------------------------------------------------------------------------------- outcome switching
  test("order → not_converted with no reason: notes and value are not posted; stored as not_converted, no value", async ({ page }) => {
    const u = await openForm(page, "v.sw1.");
    await fillShop(page);
    await order(page, "SHOULD-NOT-POST", "9,999");
    await page.getByRole("button", { name: /^Not converted/ }).click();
    await expect(page.getByLabel("Order requirements")).toHaveCount(0);
    await takePhotos(page);
    await saveBtn(page).click();
    const f = await savedBody(page);
    expect(f.outcome).toBe("not_converted");
    expect(has(f, "notes")).toBe(false);
    expect(has(f, "value")).toBe(false);
    expect(f.reason ?? "").toBe("");
    expect(Object.values(f).join("|")).not.toContain("SHOULD-NOT-POST");
    const rows = await visitsOf(u.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: "not_converted", order_value: null });
  });

  test("order → not_converted (reason Price) → order: the reason is not posted; notes and value are", async ({ page }) => {
    const u = await openForm(page, "v.sw2.");
    await fillShop(page);
    await order(page, "20 cartons tea", "4,250");
    await page.getByRole("button", { name: /^Not converted/ }).click();
    await page.getByRole("button", { name: "Price" }).click();
    await expect(page.getByRole("button", { name: "Price" })).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: /^Order taken/ }).click();
    await expect(page.getByRole("button", { name: "Price" })).toHaveCount(0);
    await expect(page.getByLabel("Order requirements")).toHaveValue("20 cartons tea");
    await takePhotos(page);
    await saveBtn(page).click();
    const f = await savedBody(page);
    expect(f.outcome).toBe("order");
    expect(has(f, "reason")).toBe(false);
    expect(f.notes).toBe("20 cartons tea");
    expect(f.value).toBe("4,250");
    expect((await visitsOf(u.id))[0]).toMatchObject({ outcome: "order", order_value: 4250 });
  });

  test("a reason chip toggles off when tapped again; the posted body carries the FormData contract", async ({ page }) => {
    await openForm(page, "v.chip.");
    await fillShop(page, { area: "T. Nagar" });
    await page.getByRole("button", { name: /^Not converted/ }).click();
    const other = page.getByRole("button", { name: "Other" });
    await other.click();
    await expect(other).toHaveAttribute("aria-pressed", "true");
    await other.click();
    await expect(other).toHaveAttribute("aria-pressed", "false");
    await page.getByRole("button", { name: "Stock full" }).click();
    await takePhotos(page);
    await saveBtn(page).click();
    const f = await savedBody(page);
    expect(f.reason).toBe("Stock full");
    for (const k of ["client_key", "shop", "shopkeeper", "phone", "area", "lat", "lng", "outcome", "client_now"]) expect(has(f, k), k).toBe(true);
    for (const n of [1, 2, 3]) for (const x of ["_lat", "_lng", "_acc", "_taken_at", "_fix_at"]) expect(f[`photo${n}${x}`], `photo${n}${x}`).toBeTruthy();
    for (const n of [1, 2, 3]) expect(f[`photo${n}`], `photo${n}`).toMatch(/^<file:[1-9]\d*>$/);
    expect(f.lat).toBe(f.photo1_lat);
    expect(f.lng).toBe(f.photo1_lng);
  });

  // ------------------------------------------------------------------------------------------- HTML as text
  test("HTML typed in the text fields is posted, stored and shown as text, and never runs", async ({ page }) => {
    const SHOP = `<img src=x onerror="window.__xss=1">`;
    const KEEPER = `<script>window.__xss=2</script>`;
    const NOTES = `<b>bold</b><svg onload="window.__xss=3">`;
    const u = await openForm(page, "v.xss.");
    await fillShop(page, { shop: SHOP, keeper: KEEPER, area: `"><i>area</i>` });
    await order(page, NOTES);
    await takePhotos(page);
    expect(await page.locator("img[src='x']").count()).toBe(0);
    await saveBtn(page).click();
    const f = await savedBody(page);
    expect(f.shop).toBe(SHOP);
    expect(f.notes).toBe(NOTES);
    await expect(page.getByText(SHOP)).toBeVisible();
    expect(await page.locator("img[src='x']").count()).toBe(0);
    const rows = await visitsOf(u.id);
    expect(rows[0]).toMatchObject({ shop_name: SHOP, shopkeeper_name: KEEPER });
    await page.goto("/today");
    await expect(page.getByText(SHOP).first()).toBeVisible();
    expect(await page.locator("img[src='x'], svg[onload]").count()).toBe(0);
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
  });

  // ------------------------------------------------------------------------------------------- layout
  test("layout at 375 and 1280: s-visit step order, no horizontal scroll, axe, 44 px targets, labels, screenshots", async ({ page }) => {
    await openForm(page, "v.lay.");
    // s-visit order: Back to today, h1, 1 Shop, 2 Photos (N of 3), 3 Shopkeeper comments, 4 Outcome, Save visit.
    const text = await page.locator("form").filter({ has: page.locator('input[name="client_key"]') }).innerText();
    const marks = ["Back to today", "Shop visit", "Shop name", "Shopkeeper name", "Shopkeeper phone", "Area / address (optional)", "Photos", "0 of 3", "Shopkeeper comments (optional)", "Outcome", "Order taken", "Not converted", "Save visit"];
    const at = marks.map((m) => text.indexOf(m));
    for (const [i, m] of marks.entries()) expect(at[i], m).toBeGreaterThanOrEqual(0);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    await expect(page.getByLabel("Shop name")).toHaveAttribute("placeholder", "e.g. Sri Murugan Provisions");
    await expect(page.getByLabel("Shopkeeper phone")).toHaveAttribute("placeholder", "98450 12345");

    for (const w of [375, 1280]) {
      await page.setViewportSize({ width: w, height: 900 });
      for (const outcome of ["Not converted", "Order taken"] as const) {
        const pick = page.getByRole("button", { name: new RegExp(`^${outcome}`) });
        await pick.click();
        await expect(pick).toHaveAttribute("aria-pressed", "true");
        await page.waitForTimeout(400); // let transition-colors finish so axe measures the final colours
        await noHorizontalScroll(page);
        await axeClean(page);
        const targets = page.getByRole("button", { name: /^(Order taken|Not converted)/ });
        if (outcome === "Not converted") {
          for (const r of ["Price", "Stock full", "Owner absent", "Other"]) {
            const box = await page.getByRole("button", { name: r, exact: true }).boundingBox();
            expect(box!.height, `${r} @${w}`).toBeGreaterThanOrEqual(44);
            expect(box!.width, `${r} @${w}`).toBeGreaterThanOrEqual(44);
          }
        }
        for (const b of await targets.all()) {
          const box = await b.boundingBox();
          expect(box!.height, `outcome @${w}`).toBeGreaterThanOrEqual(44);
          expect(box!.width, `outcome @${w}`).toBeGreaterThanOrEqual(44);
        }
        const back = await page.getByRole("link", { name: "Back to today" }).boundingBox();
        expect(back!.height).toBeGreaterThanOrEqual(44);
        const save = await saveBtn(page).boundingBox();
        expect(save!.height).toBeGreaterThanOrEqual(44);
        // Every visible control has a label tied to it.
        const unlabelled = await page.locator("form").filter({ has: page.locator('input[name="client_key"]') }).evaluate((form) =>
          [...form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select")]
            .filter((el) => el.type !== "hidden" && !el.hidden && el.getAttribute("aria-hidden") !== "true" && el.getClientRects().length > 0)
            .filter((el) => !(el.labels && el.labels.length > 0) && !el.getAttribute("aria-label") && !el.getAttribute("aria-labelledby"))
            .map((el) => el.outerHTML.slice(0, 80)),
        );
        expect(unlabelled, `@${w} ${outcome}`).toEqual([]);
        await shot(page, `visit-edge-${w}-${outcome === "Order taken" ? "order" : "not-converted"}`);
      }
    }
  });

  test("layout at 375: an 80-character unbroken shop name and long notes do not cause horizontal scroll", async ({ page }) => {
    await openForm(page, "v.long.");
    await page.setViewportSize({ width: 375, height: 900 });
    await fillShop(page, { shop: "W".repeat(90), keeper: "K".repeat(70) });
    await expect(page.getByLabel("Shop name")).toHaveValue("W".repeat(80));
    await expect(page.getByLabel("Shopkeeper name")).toHaveValue("K".repeat(60));
    await order(page, "N".repeat(1000), "1".repeat(20));
    await expect(page.getByLabel(/^Order value/)).toHaveValue("1".repeat(12));
    await noHorizontalScroll(page);
    await shot(page, "visit-edge-375-long");
  });
});

// ------------------------------------------------------------------------------------------- geolocation
test.describe("visit form: geolocation denied", () => {
  test.describe.configure({ mode: "default" }); // every test makes its own officer: one failure does not skip the rest
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "stateful: one project"));
  test.use({ permissions: [] });

  test("denied with every other field set: photo inputs and Save disabled, no save request on Enter", async ({ page }) => {
    await openForm(page, "v.geo1.");
    await expect(page.getByText("Location is off. Turn on location to take photos").first()).toBeVisible();
    await fillShop(page);
    await order(page, "20 cartons tea", "", true);
    for (const n of [1, 2, 3]) await expect(page.locator(`#photo${n}-file`)).toBeDisabled();
    await expect(page.getByText("0 of 3")).toBeVisible();
    await expect(saveBtn(page)).toBeDisabled();
    await page.getByLabel("Shop name").press("Enter");
    await page.waitForTimeout(800);
    expect(await saves(page)).toHaveLength(0);
  });

  test("permission granted later → photo inputs enabled (without losing what was typed), then Save enabled", async ({ page, context }) => {
    await openForm(page, "v.geo2.");
    await expect(page.getByText("Location is off. Turn on location to take photos").first()).toBeVisible();
    await fillShop(page);
    await order(page, "20 cartons tea", "", true);
    await grant(context);
    // Either the form notices on its own (permissions change) or it offers a retry control.
    const retry = page.getByRole("button", { name: /refresh location|try again|turn on|retry/i });
    await page.waitForTimeout(1000);
    if (await retry.count()) for (const b of await retry.all()) await b.click();
    for (const n of [1, 2, 3]) await expect(page.locator(`#photo${n}-file`)).toBeEnabled({ timeout: 10_000 });
    await expect(page.getByLabel("Shop name")).toHaveValue("Sri Murugan Provisions");
    await takePhotos(page);
    await expect(saveBtn(page)).toBeEnabled();
  });
});

async function grant(context: BrowserContext) {
  await context.setGeolocation(GOOD);
  await context.grantPermissions(["geolocation"]);
}
