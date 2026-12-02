// T2.3d. Needs the Playwright harness (T1.10, lane B); run after merge against
// `pnpm dev` (E2E_DEV=1). Harness page: app/%5F%5Fui-fixtures/recorder (dev only).
import { expect, test, type Page } from "@playwright/test";

const PAGE = "/__ui-fixtures/recorder";

test.use({
  permissions: ["microphone"],
  launchOptions: { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] },
});

const attached = (page: Page) =>
  page.locator("input[name=audio]").evaluate((el: HTMLInputElement) => ({
    n: el.files?.length ?? 0,
    size: el.files?.[0]?.size ?? 0,
    type: el.files?.[0]?.type ?? "",
  }));
const seconds = (page: Page) => page.locator("input[name=audio_seconds]").inputValue();

test("record 2 s attaches a file with audio_seconds 2 (+-1); delete clears", async ({ page }) => {
  await page.goto(PAGE);
  await page.getByRole("button", { name: "Record" }).click();
  await page.waitForTimeout(2000);
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(page.getByRole("button", { name: "Delete voice note" })).toBeVisible();
  const f = await attached(page);
  expect(f.n).toBe(1);
  expect(f.size).toBeGreaterThan(0);
  expect(f.type).toMatch(/^audio\/(webm|mp4)$/);
  expect(Math.abs(Number(await seconds(page)) - 2)).toBeLessThanOrEqual(1);
  await page.getByRole("button", { name: "Delete voice note" }).click();
  expect((await attached(page)).n).toBe(0);
  expect(await seconds(page)).toBe("");
});

test("auto-stops at 180 s", async ({ page }) => {
  await page.clock.install();
  await page.goto(PAGE);
  await page.getByRole("button", { name: "Record" }).click();
  await expect(page.getByRole("button", { name: "Stop" })).toBeVisible();
  await page.clock.runFor(181_000);
  await expect(page.getByRole("button", { name: "Delete voice note" })).toBeVisible();
  expect(await seconds(page)).toBe("180");
});

test("mic denied shows a message and no file", async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("denied", "NotAllowedError"));
  });
  await page.goto(PAGE);
  await page.getByRole("button", { name: "Record" }).click();
  await expect(page.locator("p[role=alert]")).toContainText("Microphone access is blocked");
  expect((await attached(page)).n).toBe(0);
});
