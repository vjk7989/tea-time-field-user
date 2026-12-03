// T2.3c: visit form. The fake's record_visit stand-in (tests/fake-supabase/server.ts) writes visits_v rows.
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { axeClean, loginAs, noHorizontalScroll, reset, seed, shot } from "./helpers";

const DOMAIN = "users.field-assist.internal";
const ME = "00000000-0000-4000-8000-0000000000e5";
const photo = readFileSync("e2e/fixtures/photo.jpg");
const jpeg = { name: "p.jpg", mimeType: "image/jpeg", buffer: photo };

const day = {
  id: ME, full_name: "Karthik Subramanian", hq: "Chennai", beat: "B", distributor_name: "D", joint_working: false, joint_role: null, joint_name: null,
  checked_in_at: new Date().toISOString(), work_started_at: new Date().toISOString(), work_ended_at: null, location_off_since: null, status: "working",
};

test.describe("visit form", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "stateful: one project"));
  test.beforeAll(async () => {
    await seed({
      users: [{ id: ME, email: `karthik@${DOMAIN}`, password: "password", app_metadata: { role: "officer" }, user_metadata: {} }],
      tables: {
        profiles: [{ id: ME, username: "karthik", full_name: "Karthik Subramanian", role: "officer", hq: "Chennai", active: true }],
        employee_today_v: [day],
      },
    });
  });
  test.afterAll(reset);

  test.describe("location granted", () => {
    test.use({ geolocation: { latitude: 13.0418, longitude: 80.2341, accuracy: 10 }, permissions: ["geolocation"] });

    test("layout at 375 and 1280, then a full visit saves once even after a double click", async ({ page }) => {
      await loginAs(page, "karthik");
      await page.waitForURL(/[/](checkin|today)$/);
      await page.goto("/visits/new");
      for (const w of [375, 1280]) {
        await page.setViewportSize({ width: w, height: 900 });
        await expect(page.getByRole("heading", { level: 1, name: "Shop visit" })).toBeVisible();
        await expect(page.getByText("0 of 3")).toBeVisible();
        await expect(page.getByRole("button", { name: "Save visit" })).toBeDisabled();
        await expect(page.getByRole("status").first()).toContainText("GPS on");
        await noHorizontalScroll(page);
        await axeClean(page);
        await shot(page, `visit-form-${w}`);
      }

      await page.getByLabel("Shop name").fill("Sri Murugan Provisions");
      await page.getByLabel("Shopkeeper name").fill("Murugan S");
      await page.getByLabel("Shopkeeper phone").fill("98450 12345");
      await page.getByRole("button", { name: "Order taken" }).click();
      await page.getByLabel("Order requirements").fill("20 cartons tea");
      await page.getByLabel("Order value").fill("4,250");
      await expect(page.getByRole("button", { name: "Save visit" })).toBeDisabled(); // photos missing
      for (const [i, id] of ["photo1", "photo2", "photo3"].entries()) {
        await page.locator(`#${id}-file`).setInputFiles(jpeg);
        await expect(page.getByText(`${i + 1} of 3`)).toBeVisible();
      }
      const save = page.getByRole("button", { name: "Save visit" });
      await expect(save).toBeEnabled();
      await save.dblclick();
      await page.waitForURL(/\/visits\/[0-9a-f-]{36}\/saved$/);
      await expect(page.getByText("Sri Murugan Provisions")).toBeVisible();
      await expect(page.getByText("Order ₹4,250")).toBeVisible();
      await page.goto("/today");
      await expect(page.getByRole("heading", { name: "Today's visits (1)" })).toBeVisible();
    });
  });

  test.describe("location denied", () => {
    test.use({ permissions: [] });
    test("photo inputs and Save are disabled", async ({ page }) => {
      await loginAs(page, "karthik");
      await page.waitForURL(/[/](checkin|today)$/);
      await page.goto("/visits/new");
      await expect(page.getByText("Location is off. Turn on location to take photos").first()).toBeVisible();
      for (const id of ["photo1", "photo2", "photo3"]) await expect(page.locator(`#${id}-file`)).toBeDisabled();
      await expect(page.getByRole("button", { name: "Save visit" })).toBeDisabled();
    });
  });
});
