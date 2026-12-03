// T2.3b: the visit-saved page. The fake has no visits_v view: rows are seeded as a table.
import { expect, test } from "@playwright/test";
import { axeClean, loginAs, noHorizontalScroll, reset, seed, shot } from "./helpers";

const DOMAIN = "users.field-assist.internal";
const ME = "00000000-0000-4000-8000-0000000000e1";
const OTHER = "00000000-0000-4000-8000-0000000000e2";
const MINE = "00000000-0000-4000-8000-00000000f001";
const MINE_NONE = "00000000-0000-4000-8000-00000000f002";
const THEIRS = "00000000-0000-4000-8000-00000000f003";
const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

const user = (id: string, name: string) => ({ id, email: `${name}@${DOMAIN}`, password: "password", app_metadata: { role: "officer" }, user_metadata: {} });
const profile = (id: string, name: string) => ({ id, username: name, full_name: "Karthik Subramanian", role: "officer", hq: "Chennai", active: true });
const day = (id: string) => ({
  id, full_name: "Karthik Subramanian", hq: "Chennai", beat: "B", distributor_name: "D", joint_working: false, joint_role: null, joint_name: null,
  checked_in_at: new Date().toISOString(), work_started_at: new Date().toISOString(), work_ended_at: null, location_off_since: null, status: "working",
});
const visit = (id: string, officer: string, over: Record<string, unknown> = {}) => ({
  id, officer_id: officer, work_date: today, created_at: new Date().toISOString(), shop_name: "<b>Sri Murugan</b> Stores", shopkeeper_name: "Murugan",
  outcome: "order", order_value: 4250, audio_path: "visit-audio/x/y.webm", ...over,
});

test.describe("visit saved", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "stateful: one project"));
  test.beforeAll(async () => {
    await seed({
      users: [user(ME, "karthik"), user(OTHER, "other")],
      tables: {
        profiles: [profile(ME, "karthik"), profile(OTHER, "other")],
        employee_today_v: [day(ME), day(OTHER)],
        visits_v: [visit(MINE, ME), visit(MINE_NONE, ME, { outcome: "not_converted", order_value: null, audio_path: null }), visit(THEIRS, OTHER)],
      },
    });
  });
  test.afterAll(reset);

  test("shows the summary with escaped text, links, 375 and 1280, axe clean", async ({ page }) => {
    await loginAs(page, "karthik");
    await page.waitForURL(/[/](checkin|today)$/);
    for (const w of [375, 1280]) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.goto(`/visits/${MINE}/saved`);
      await expect(page.getByRole("heading", { level: 1, name: "Visit saved" })).toBeVisible();
      await expect(page.getByText("<b>Sri Murugan</b> Stores")).toBeVisible();
      await expect(page.getByText("3 photos")).toBeVisible();
      await expect(page.getByText("Recorded")).toBeVisible();
      await expect(page.getByText("Order ₹4,250")).toBeVisible();
      await expect(page.getByRole("link", { name: "Add next shop" })).toHaveAttribute("href", "/visits/new");
      await expect(page.getByRole("link", { name: "Back to today" })).toHaveAttribute("href", "/today");
      await noHorizontalScroll(page);
      await axeClean(page);
      await shot(page, `visit-saved-${w}`);
    }
    await page.goto(`/visits/${MINE_NONE}/saved`);
    await expect(page.getByText("None")).toBeVisible();
    await expect(page.getByText("Not converted")).toBeVisible();
  });

  test("a foreign, random or malformed id renders the identical not-found page", async ({ page }) => {
    await loginAs(page, "karthik");
    await page.waitForURL(/[/](checkin|today)$/);
    const bodies: string[] = [];
    for (const id of [THEIRS, "00000000-0000-4000-8000-00000000ffff", "not-a-uuid", "..%2Fx"]) {
      const res = await page.goto(`/visits/${id}/saved`);
      expect(res?.status()).toBe(404);
      bodies.push(await page.locator("body").innerText());
    }
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]).not.toContain("Murugan");
  });
});
