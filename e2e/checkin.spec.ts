// T2.1b: check-in page. Stateful tests share the fake Supabase, so they run on the desktop project only, serially.
import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import { axeClean, loginAs, noHorizontalScroll, reset, seed, shot } from "./helpers";

test.use({ geolocation: { latitude: 12.9716, longitude: 77.5946, accuracy: 10 }, permissions: ["geolocation"] });

const DOMAIN = "users.field-assist.internal";
const RAVI = "00000000-0000-4000-8000-0000000000a1";
const DONE = "00000000-0000-4000-8000-0000000000a2";
const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const SCRIPT_BEAT = "<script>window.__pwned=1</script>";

const user = (id: string, name: string) => ({ id, email: `${name}@${DOMAIN}`, password: "password", app_metadata: { role: "officer" }, user_metadata: {} });
const profile = (id: string, name: string) => ({ id, username: name, full_name: `${name[0]!.toUpperCase()}${name.slice(1)} Kumar`, role: "officer", hq: "Bengaluru", active: true });

test.describe("check-in", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "stateful: one project"));
  test.beforeAll(async () => {
    await seed({
      users: [user(RAVI, "ravi"), user(DONE, "done.off")],
      tables: {
        profiles: [profile(RAVI, "ravi"), profile(DONE, "done.off")],
        attendance: [
          { id: "a1", officer_id: RAVI, work_date: "2026-11-01", beat: "Old beat", distributor_name: "Old dist" },
          { id: "a2", officer_id: RAVI, work_date: "2026-11-20", beat: SCRIPT_BEAT, distributor_name: "Sri Venkateshwara Agencies" },
          { id: "a3", officer_id: DONE, work_date: today, beat: "B", distributor_name: "D" },
        ],
      },
    });
  });
  test.afterAll(reset);

  async function layout(page: Page, width: number) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByRole("heading", { level: 1 })).toContainText(/Good (morning|afternoon|evening), Ravi/);
    await expect(page.getByLabel("Take selfie")).toBeVisible();
    await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Ravi Kumar");
    await expect(page.getByLabel("HQ")).toHaveValue("Bengaluru");
    await expect(page.getByRole("button", { name: "Check in" })).toBeDisabled();
    await expect(page.getByRole("status")).toContainText("GPS on"); // settle the camera control before axe
    await noHorizontalScroll(page);
    await axeClean(page);
    await shot(page, `checkin-${width}`);
  }

  test("signed-in home goes to /checkin; layout at 375 and 1280, no scroll, axe clean", async ({ page }) => {
    await loginAs(page, "ravi");
    await page.waitForURL(/[/](checkin|today)$/);
    await expect(page).toHaveURL(/\/today$|\/checkin$/); // login lands on "/", which routes by attendance
    await page.goto("/");
    await expect(page).toHaveURL(/\/checkin$/);
    await layout(page, 375);
    await layout(page, 1280);
  });

  test("beat and distributor are prefilled from the latest earlier day; a <script> beat stays text", async ({ page }) => {
    await loginAs(page, "ravi");
    await page.waitForURL(/[/](checkin|today)$/);
    await page.goto("/checkin");
    await expect(page.getByLabel(/beat/i)).toHaveValue(SCRIPT_BEAT);
    await expect(page.getByLabel("Distributor name")).toHaveValue("Sri Venkateshwara Agencies");
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  });

  test("joint working toggle shows TSM/SSO chips and a name field; axe clean", async ({ page }) => {
    await loginAs(page, "ravi");
    await page.waitForURL(/[/](checkin|today)$/);
    await page.goto("/checkin");
    await expect(page.getByLabel("TSM / SSO name")).toHaveCount(0);
    await page.getByRole("switch", { name: "Joint working" }).check();
    await expect(page.getByRole("button", { name: "TSM" })).toBeVisible();
    await page.getByRole("button", { name: "SSO" }).click();
    await expect(page.getByRole("button", { name: "SSO" })).toHaveAttribute("aria-pressed", "true");
    await page.getByLabel("TSM / SSO name").fill("Manjunath R");
    await axeClean(page);
  });

  test("selfie plus fields enables Check in; the action reaches the server and shows a friendly error (fake has no check_in RPC)", async ({ page }) => {
    await loginAs(page, "ravi");
    await page.waitForURL(/[/](checkin|today)$/);
    await page.goto("/checkin");
    await page.getByLabel(/beat/i).fill("Jayanagar");
    await expect(page.getByRole("button", { name: "Check in" })).toBeDisabled(); // no selfie yet
    await expect(page.getByLabel("Take selfie")).toBeEnabled();
    const jpg = await sharp({ create: { width: 320, height: 240, channels: 3, background: "#808080" } }).jpeg().toBuffer();
    await page.getByLabel("Take selfie").setInputFiles({ name: "s.jpg", mimeType: "image/jpeg", buffer: jpg });
    await expect(page.getByText("Geo-tagged")).toBeVisible();
    const btn = page.getByRole("button", { name: "Check in" });
    await expect(btn).toBeEnabled();
    await page.getByLabel(/beat/i).fill(""); // a required field cleared disables it again
    await expect(btn).toBeDisabled();
    await page.getByLabel(/beat/i).fill("Jayanagar");
    await btn.click();
    await expect(page.locator("p[role=alert]")).toHaveText(/Could not check in|upload failed|unavailable/);
    await expect(page.getByLabel(/beat/i)).toHaveValue("Jayanagar"); // typed values survive an error
    await expect(page.getByText("Geo-tagged")).toBeVisible();
  });

  test("already checked in: /checkin redirects to /today", async ({ page }) => {
    await loginAs(page, "done.off");
    await page.waitForURL(/[/](checkin|today)$/);
    await page.goto("/checkin");
    await expect(page).toHaveURL(/\/today$/);
  });

  test("Sign out returns to /login and /checkin then redirects there", async ({ page }) => {
    await loginAs(page, "ravi");
    await page.waitForURL(/[/](checkin|today)$/);
    await page.goto("/checkin");
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/login$/);
    await page.goto("/checkin");
    await expect(page).toHaveURL(/\/login\?next=%2Fcheckin$/);
  });
});
