// T2.5b: finish work. The fake's finish_work stand-in (tests/fake-supabase/server.ts) writes daily_reports.
import { expect, test } from "@playwright/test";
import { axeClean, loginAs, noHorizontalScroll, reset, seed, shot } from "./helpers";

const DOMAIN = "users.field-assist.internal";
const ME = "00000000-0000-4000-8000-0000000000e7";
const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const user = (id: string, name: string) => ({ id, email: `${name}@${DOMAIN}`, password: "password", app_metadata: { role: "officer" }, user_metadata: {} });
const profile = (id: string, name: string) => ({ id, username: name, full_name: "Karthik Subramanian", role: "officer", hq: "Chennai", active: true });
const day = (id: string, over: Record<string, unknown> = {}) => ({
  id, full_name: "Karthik Subramanian", hq: "Chennai", beat: "B", distributor_name: "D", joint_working: false, joint_role: null, joint_name: null,
  checked_in_at: new Date().toISOString(), work_started_at: new Date(Date.now() - 3_600_000).toISOString(), work_ended_at: null, location_off_since: null, status: "working", ...over,
});
const visit = (n: number, over: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-00000000a${String(n).padStart(3, "0")}`, officer_id: ME, work_date: today, created_at: new Date(Date.now() - (10 - n) * 600_000).toISOString(),
  shop_name: `Shop ${n}`, shopkeeper_name: "Murugan", outcome: "order", order_value: 4250, ...over,
});
const dd = (page: import("@playwright/test").Page, k: string) => page.locator("dt", { hasText: k }).locator("xpath=following-sibling::dd[1]");

test.describe("finish work", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "stateful: one project"));
  test.afterAll(reset);
  test.use({ geolocation: { latitude: 13.0418, longitude: 80.2341, accuracy: 10 }, permissions: ["geolocation"] });

  test("Not yet closes the card, Confirm finishes once, the day-done card shows the report, no tracker, /visits/new goes to /today", async ({ page }) => {
    await seed({
      users: [user(ME, "karthik")],
      tables: {
        profiles: [profile(ME, "karthik")],
        employee_today_v: [day(ME)],
        visits_v: [visit(1), visit(2, { outcome: "not_converted", order_value: null })],
      },
    });
    await loginAs(page, "karthik");
    await page.waitForURL(/[/](checkin|today)$/);
    await page.goto("/today");
    await expect(page.getByRole("alertdialog", { includeHidden: true })).toHaveCount(1); // tracker mounted
    await page.getByRole("link", { name: "Finish work" }).click();
    await expect(page.getByText("Finish work for today?")).toBeVisible();
    for (const w of [375, 1280]) {
      await page.setViewportSize({ width: w, height: 900 });
      await noHorizontalScroll(page);
      await axeClean(page);
      await shot(page, `finish-confirm-${w}`);
    }
    await page.getByRole("button", { name: "Not yet" }).click();
    await expect(page.getByText("Finish work for today?")).toHaveCount(0);

    await page.getByRole("link", { name: "Finish work" }).click();
    await page.getByRole("button", { name: "Confirm" }).dblclick();
    await expect(page.getByText(/Day finished · report sent \d\d:\d\d/)).toBeVisible();
    await expect(dd(page, "Visits")).toHaveText("2");
    await expect(dd(page, "Orders")).toHaveText("1");
    await expect(dd(page, "Order value")).toHaveText("₹4,250");
    await expect(page.getByText("Auto-sent at")).toHaveCount(0);
    for (const w of [375, 1280]) {
      await page.setViewportSize({ width: w, height: 900 });
      await noHorizontalScroll(page);
      await axeClean(page);
      await shot(page, `day-done-${w}`);
    }
    await expect(page.getByRole("alertdialog", { includeHidden: true })).toHaveCount(0); // no tracker
    await page.goto("/visits/new");
    await expect(page).toHaveURL(/\/today$/);
  });

  test("an auto-sent report shows Auto-sent at HH:MM", async ({ page }) => {
    await seed({
      users: [user(ME, "karthik")],
      tables: {
        profiles: [profile(ME, "karthik")],
        employee_today_v: [day(ME, { work_ended_at: new Date().toISOString(), status: "finished" })],
        visits_v: [visit(1)],
        daily_reports: [
          {
            id: "r1", officer_id: ME, work_date: today, sent_via: "auto", sent_at: new Date().toISOString(),
            summary: { visits: 1, orders: 1, order_value: 4250, km: 12.3, first_visit_at: new Date().toISOString(), last_visit_at: new Date().toISOString() },
          },
        ],
      },
    });
    await loginAs(page, "karthik");
    await page.waitForURL(/[/](checkin|today)$/);
    await page.goto("/today");
    await expect(page.getByText(/Auto-sent at \d\d:\d\d/)).toBeVisible();
    await expect(page.getByText("12.3 km")).toBeVisible();
  });
});
