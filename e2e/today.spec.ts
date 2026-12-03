// T2.2: Today page. The fake has no employee_today_v / visits_v: rows are seeded as tables, and the
// server stub for start_work (tests/fake-supabase/server.ts) updates the seeded view row.
import { expect, test, type Page } from "@playwright/test";
import { axeClean, loginAs, noHorizontalScroll, reset, seed, shot } from "./helpers";

const DOMAIN = "users.field-assist.internal";
const id = (n: number) => `00000000-0000-4000-8000-0000000000c${n}`;
const KARTHIK = id(1);
const WORKING = id(2);
const OFF = id(3);
const DONE = id(4);
const OTHER = id(5);
const IDLE = id(6);
const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

const user = (uid: string, name: string) => ({ id: uid, email: `${name}@${DOMAIN}`, password: "password", app_metadata: { role: "officer" }, user_metadata: {} });
const profile = (uid: string, name: string) => ({ id: uid, username: name, full_name: "Karthik Subramanian", role: "officer", hq: "Chennai", active: true });
const day = (uid: string, over: Record<string, unknown> = {}) => ({
  id: uid,
  full_name: "Karthik Subramanian",
  hq: "Chennai",
  beat: "T. Nagar – Pondy Bazaar",
  distributor_name: "Sri Balaji Agencies",
  joint_working: false,
  joint_role: null,
  joint_name: null,
  checked_in_at: new Date().toISOString(),
  work_started_at: null,
  work_ended_at: null,
  location_off_since: null,
  status: "checked_in",
  ...over,
});
const visit = (n: number, officer: string, shop: string, over: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-00000000d${String(n).padStart(3, "0")}`,
  officer_id: officer,
  work_date: today,
  created_at: new Date(Date.now() - (10 - n) * 600_000).toISOString(),
  shop_name: shop,
  shopkeeper_name: "Murugan",
  outcome: "order",
  order_value: 100000,
  ...over,
});
const started = new Date(Date.now() - 3_600_000).toISOString();

test.describe("today", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "stateful: one project"));
  test.beforeAll(async () => {
    await seed({
      users: [user(KARTHIK, "karthik"), user(WORKING, "working"), user(OFF, "off"), user(DONE, "done"), user(OTHER, "other"), user(IDLE, "idle")],
      tables: {
        profiles: [profile(KARTHIK, "karthik"), profile(WORKING, "working"), profile(OFF, "off"), profile(DONE, "done"), profile(OTHER, "other"), profile(IDLE, "idle")],
        employee_today_v: [
          day(KARTHIK),
          day(IDLE),
          day(WORKING, { work_started_at: started, status: "working", joint_working: true, joint_role: "TSM", joint_name: "Manoj Pillai" }),
          day(OFF, { work_started_at: started, status: "working", location_off_since: started }),
          day(DONE, { work_started_at: started, work_ended_at: new Date().toISOString(), status: "finished" }),
          day(OTHER, { work_started_at: started, status: "working" }),
        ],
        visits_v: [
          visit(1, WORKING, "Sri Murugan Stores"),
          visit(2, WORKING, "Ananda Bhavan Provisions", { outcome: "not_converted", order_value: null }),
          visit(3, WORKING, "<b>Sri Lakshmi Traders</b>", { order_value: 25000 }),
          visit(4, OTHER, "Hidden Other Officer Shop"),
        ],
      },
    });
  });
  test.afterAll(reset);

  async function open(page: Page, name: string) {
    await loginAs(page, name);
    await page.waitForURL(/[/](checkin|today)$/);
    await page.goto("/today");
  }
  const alertdialogs = (page: Page) => page.getByRole("alertdialog", { includeHidden: true });

  test.describe("location granted", () => {
    test.use({ geolocation: { latitude: 13.0418, longitude: 80.2341, accuracy: 10 }, permissions: ["geolocation"] });

    test("not started: Start work enables with a fix, Add shop visit is disabled with a hint, no tracker; then start works", async ({ page }) => {
      await open(page, "karthik");
      for (const w of [375, 1280]) {
        await page.setViewportSize({ width: w, height: 900 });
        await expect(page.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();
        await expect(page.getByText("Sri Balaji Agencies")).toBeVisible();
        await expect(page.getByRole("button", { name: "Start work" })).toBeEnabled();
        await expect(page.getByRole("button", { name: "Add shop visit" })).toBeDisabled();
        await expect(page.getByText("Tap Start work to add visits")).toBeVisible();
        await expect(alertdialogs(page)).toHaveCount(0);
        await noHorizontalScroll(page);
        await axeClean(page);
        await shot(page, `today-not-started-${w}`);
      }
      await page.getByRole("button", { name: "Start work" }).click();
      await expect(page.getByText("Working · location on")).toBeVisible();
      await expect(page.getByRole("link", { name: "Add shop visit" })).toHaveAttribute("href", "/visits/new");
      await expect(page.getByRole("link", { name: "Finish work" })).toHaveAttribute("href", "/today#finish-confirm");
      await expect(alertdialogs(page)).toHaveCount(1); // tracker and banner mounted by the layout
    });

    test("working: pill, Finish link, Add visit link, KPIs equal the sums (en-IN), newest first, other officer hidden, HTML shown as text", async ({ page }) => {
      await open(page, "working");
      for (const w of [375, 1280]) {
        await page.setViewportSize({ width: w, height: 900 });
        await expect(page.getByText("Working · location on")).toBeVisible();
        await expect(page.getByText("TSM · Manoj Pillai")).toBeVisible();
        await expect(page.getByRole("link", { name: "Add shop visit" })).toBeEnabled();
        await expect(page.getByText("Today's visits (3)")).toBeVisible();
        await expect(page.getByText("₹1,25,000", { exact: true }).first()).toBeVisible(); // KPI
        await expect(page.getByText("Hidden Other Officer Shop")).toHaveCount(0);
        await noHorizontalScroll(page);
        await axeClean(page);
        await shot(page, `today-working-${w}`);
      }
      await expect(page.getByText("<b>Sri Lakshmi Traders</b>")).toBeVisible();
      const names = await page.locator("ul li b").allTextContents();
      expect(names).toEqual(["<b>Sri Lakshmi Traders</b>", "Ananda Bhavan Provisions", "Sri Murugan Stores"]);
      await expect(alertdialogs(page)).toHaveCount(1);
    });

    test("finished: report sent time, no Start or Add visit, no tracker", async ({ page }) => {
      await open(page, "done");
      for (const w of [375, 1280]) {
        await page.setViewportSize({ width: w, height: 900 });
        await expect(page.getByText(/Day finished · report sent \d\d:\d\d/)).toBeVisible();
        await expect(page.getByRole("button", { name: "Start work" })).toHaveCount(0);
        await expect(page.getByText("Add shop visit")).toHaveCount(0);
        await expect(page.getByText("Today's visits (0)")).toBeVisible(); // zero visits
        await expect(alertdialogs(page)).toHaveCount(0);
        await noHorizontalScroll(page);
        await axeClean(page);
        await shot(page, `today-finished-${w}`);
      }
    });
  });

  test.describe("location denied", () => {
    test.use({ geolocation: undefined, permissions: [] });

    test("Start work stays disabled", async ({ page, context }) => {
      await context.clearPermissions();
      await open(page, "idle");
      await expect(page.getByRole("heading", { level: 1, name: "Today" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Start work" })).toBeDisabled();
    });

    test("location_off_since set: blocking banner, Add shop visit disabled", async ({ page }) => {
      await open(page, "off");
      for (const w of [375, 1280]) {
        await page.setViewportSize({ width: w, height: 900 });
        await expect(page.getByRole("alertdialog", { name: "Turn on location" })).toBeVisible();
        await expect(page.getByRole("button", { name: "Add shop visit" })).toBeDisabled();
        await expect(page.getByRole("link", { name: "Finish work" }).first()).toHaveAttribute("href", "/today#finish-confirm");
        await shot(page, `today-location-off-${w}`);
      }
      await axeClean(page);
    });
  });
});
