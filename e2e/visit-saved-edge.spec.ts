// T2.3b edge cases for the visit-saved page: notFound identical for every bad id (incl. an uppercase UUID of another
// officer's visit), HTML in the shop name rendered as inert text, no phone data on the page, an 80-character
// unbroken shop name and the largest value at 375 and 1280 (no horizontal scroll, axe clean), anonymous access.
// Stateful (seeds the fake): desktop project only, run with --workers=1.
import { expect, test } from "@playwright/test";
import { axeClean, loginAs, noHorizontalScroll, reset, seed, shot } from "./helpers";

const DOMAIN = "users.field-assist.internal";
const ME = "00000000-0000-4000-8000-0000000000d1";
const OTHER = "00000000-0000-4000-8000-0000000000d2";
const XSS = "0000abcd-0000-4000-8000-00000000e001";
const LONG = "0000abcd-0000-4000-8000-00000000e002";
const NONE = "0000abcd-0000-4000-8000-00000000e003";
const THEIRS = "0000abcd-0000-4000-8000-00000000e0ff";
const PHONE = "9845012345";
const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const XSS_NAME = `<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>`;
const LONG_NAME = "W".repeat(80);

const user = (id: string, name: string) => ({ id, email: `${name}@${DOMAIN}`, password: "password", app_metadata: { role: "officer" }, user_metadata: {} });
const profile = (id: string, name: string) => ({ id, username: name, full_name: "Karthik Subramanian", role: "officer", hq: "Chennai", active: true });
const day = (id: string) => ({
  id, full_name: "Karthik Subramanian", hq: "Chennai", beat: "B", distributor_name: "D", joint_working: false, joint_role: null, joint_name: null,
  checked_in_at: new Date().toISOString(), work_started_at: new Date().toISOString(), work_ended_at: null, location_off_since: null, status: "working",
});
const visit = (id: string, officer: string, over: Record<string, unknown> = {}) => ({
  id, officer_id: officer, work_date: today, created_at: new Date().toISOString(), shop_name: "Shop", shopkeeper_name: "Murugan",
  outcome: "order", order_value: 4250, audio_path: null, phone_enc: "v1.SECRETPHONEENC", phone_hash: "e".repeat(64), phone: PHONE, ...over,
});

test.describe("visit saved: edges", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "stateful: one project"));
  test.beforeAll(async () => {
    await seed({
      users: [user(ME, "deepa"), user(OTHER, "suresh")],
      tables: {
        profiles: [profile(ME, "deepa"), profile(OTHER, "suresh")],
        employee_today_v: [day(ME), day(OTHER)],
        visits_v: [
          visit(XSS, ME, { shop_name: XSS_NAME }),
          visit(LONG, ME, { shop_name: LONG_NAME, order_value: 10_000_000, audio_path: "visit-audio/x/y.webm" }),
          visit(NONE, ME, { outcome: "not_converted", order_value: null }),
          visit(THEIRS, OTHER, { shop_name: "Their Secret Shop" }),
        ],
      },
    });
  });
  test.afterAll(reset);

  async function signIn(page: import("@playwright/test").Page) {
    await loginAs(page, "deepa");
    await page.waitForURL(/[/](checkin|today)$/);
  }

  test("notFound is identical for every bad id, including another officer's id in uppercase", async ({ page }) => {
    await signIn(page);
    const ids = [THEIRS, THEIRS.toUpperCase(), "0000abcd-0000-4000-8000-00000000ffff", "not-a-uuid", "..%2Fx", "%2E%2E%2Fx", `${XSS}x`, `${XSS.slice(0, -1)}`, "%20"];
    const bodies: string[] = [];
    for (const id of ids) {
      const res = await page.goto(`/visits/${id}/saved`);
      expect(res?.status(), id).toBe(404);
      bodies.push(await page.locator("body").innerText());
    }
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]).not.toContain("Their Secret Shop");
    expect(bodies[0]).not.toContain("Visit saved");
  });

  test("HTML in the shop name is shown as text and never executes", async ({ page }) => {
    await signIn(page);
    await page.goto(`/visits/${XSS}/saved`);
    await expect(page.getByRole("heading", { level: 1, name: "Visit saved" })).toBeVisible();
    await expect(page.getByText(XSS_NAME)).toBeVisible();
    expect(await page.locator("main img[src='x'], body img[src='x']").count()).toBe(0);
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
  });

  test("no phone data reaches the page", async ({ page }) => {
    await signIn(page);
    for (const id of [XSS, LONG, NONE]) {
      await page.goto(`/visits/${id}/saved`);
      const html = await page.content();
      for (const s of [PHONE, "98450", "SECRETPHONEENC", "e".repeat(64)]) expect(html, `${id} ${s}`).not.toContain(s);
    }
  });

  test("375 and 1280: an 80-char unbroken name and the largest value fit, axe clean; not_converted too", async ({ page }) => {
    await signIn(page);
    for (const w of [375, 1280]) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.goto(`/visits/${LONG}/saved`);
      await expect(page.getByText(LONG_NAME)).toBeVisible();
      await expect(page.getByText("Order ₹1,00,00,000")).toBeVisible();
      await expect(page.getByText("Recorded")).toBeVisible();
      await expect(page.getByText("3 photos")).toBeVisible();
      await noHorizontalScroll(page);
      await axeClean(page);
      const card = await page.getByText(LONG_NAME).boundingBox();
      expect(card && card.x + card.width).toBeLessThanOrEqual(w);
      for (const name of ["Add next shop", "Back to today"]) {
        const b = await page.getByRole("link", { name }).boundingBox();
        expect(b && b.height, name).toBeGreaterThanOrEqual(44);
      }
      await shot(page, `visit-saved-edge-long-${w}`);

      await page.goto(`/visits/${NONE}/saved`);
      await expect(page.getByText("Not converted")).toBeVisible();
      await expect(page.getByText("None")).toBeVisible();
      await noHorizontalScroll(page);
      await axeClean(page);
      await shot(page, `visit-saved-edge-none-${w}`);
    }
  });

  test("anonymous: redirected to /login", async ({ page }) => {
    await page.goto(`/visits/${XSS}/saved`);
    await expect(page).toHaveURL(/[/]login/);
    expect(await page.content()).not.toContain("onerror");
  });
});
