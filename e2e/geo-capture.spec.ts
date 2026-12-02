// T2.0b. Needs the Playwright harness (T1.10, lane B) and layout from main, so it
// can only run after merge, against `pnpm dev` (E2E_DEV=1). Harness page:
// app/%5F%5Fui-fixtures/capture (dev only).
import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";

const PAGE = "/__ui-fixtures/capture";
const photo = readFileSync("e2e/fixtures/photo.jpg");
const file = (buffer: Buffer) => ({ name: "p.jpg", mimeType: "image/jpeg", buffer });

test.use({ geolocation: { latitude: 12.9716, longitude: 77.5946, accuracy: 8 }, permissions: ["geolocation"] });

async function picked(page: Page) {
  return page.locator("input[type=file]").evaluate(async (el: HTMLInputElement) => {
    const f = el.files?.[0];
    if (!f) return null;
    const bmp = await createImageBitmap(f);
    const c = document.createElement("canvas");
    c.width = bmp.width;
    c.height = bmp.height;
    c.getContext("2d")!.drawImage(bmp, 0, 0);
    const band = c.getContext("2d")!.getImageData(0, c.height - 5, c.width, 1).data;
    const top = c.getContext("2d")!.getImageData(0, 2, c.width, 1).data;
    return { type: f.type, w: bmp.width, h: bmp.height, band: Array.from(band.slice(0, 12)), top: Array.from(top.slice(0, 12)) };
  });
}

test("granted: JPEG <= 1600 px, band differs from source, hidden fields filled", async ({ page }) => {
  const big = await sharp({ create: { width: 3200, height: 2000, channels: 3, background: { r: 60, g: 140, b: 70 } } }).jpeg().toBuffer();
  await page.goto(PAGE);
  const input = page.locator("input[type=file]");
  await expect(input).toBeEnabled();
  await input.setInputFiles(file(big));
  await expect(page.getByText("Geo-tagged")).toBeVisible();
  const r = await picked(page);
  expect(r!.type).toBe("image/jpeg");
  expect(Math.max(r!.w, r!.h)).toBeLessThanOrEqual(1600);
  expect(r!.band).not.toEqual(r!.top); // band is black, source is green
  for (const f of ["lat", "lng", "acc", "taken_at", "fix_at"]) {
    await expect(page.locator(`input[name=photo_front_${f}]`)).not.toHaveValue("");
  }
  expect(await page.locator("input[name=photo_front_taken_at]").inputValue()).toMatch(/Z$/);
  expect(await page.locator("input[name=photo_front_fix_at]").inputValue()).toMatch(/Z$/);
  expect(await page.locator("input[name=photo_front_lat]").inputValue()).toMatch(/^\d+\.\d{1,7}$/);
});

test("portrait image is resized by its longest side", async ({ page }) => {
  const tall = await sharp({ create: { width: 1000, height: 3000, channels: 3, background: { r: 200, g: 50, b: 50 } } }).jpeg().toBuffer();
  await page.goto(PAGE);
  await expect(page.locator("input[type=file]")).toBeEnabled();
  await page.locator("input[type=file]").setInputFiles(file(tall));
  await expect(page.getByText("Geo-tagged")).toBeVisible();
  const r = await picked(page);
  expect(r!.h).toBe(1600);
  expect(r!.w).toBeLessThan(1600);
});

test("sends client_now on submit", async ({ page }) => {
  await page.goto(PAGE);
  await expect(page.locator("input[type=file]")).toBeEnabled(); // hydrated
  // `new FormData(form)` fires the same formdata event a submit does, without navigating.
  const v = await page.locator("form").evaluate((f: HTMLFormElement) => new FormData(f).get("client_now") as string | null);
  expect(v).toMatch(/Z$/);
});

test("old lastModified is rejected", async ({ page }) => {
  await page.goto(PAGE);
  const input = page.locator("input[type=file]");
  await expect(input).toBeEnabled();
  await input.evaluate((el: HTMLInputElement, b64: string) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], "old.jpg", { type: "image/jpeg", lastModified: Date.now() - 600_000 }));
    el.files = dt.files;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }, photo.toString("base64"));
  await expect(page.getByText("Take a new photo with the camera")).toBeVisible();
  expect(await picked(page)).toBeNull();
});

test("fix ageing past 120 s disables input; button re-acquires", async ({ page }) => {
  await page.clock.install();
  await page.goto(PAGE);
  const input = page.locator("input[type=file]");
  await expect(input).toBeEnabled();
  await page.clock.fastForward(121_000);
  await expect(input).toBeDisabled();
  await page.getByRole("button", { name: "Refresh location" }).click();
  await expect(input).toBeEnabled();
});

test.describe("not granted", () => {
  test.use({ permissions: [] });
  test("input disabled with guidance", async ({ page, context }) => {
    await context.clearPermissions();
    await page.goto(PAGE);
    await expect(page.getByText("Location is off. Turn on location to take photos")).toBeVisible();
    await expect(page.locator("input[type=file]")).toBeDisabled();
  });
});

test.describe("poor accuracy", () => {
  test.use({ geolocation: { latitude: 12.9716, longitude: 77.5946, accuracy: 150 } });
  test("waits and stays disabled", async ({ page }) => {
    await page.goto(PAGE);
    await expect(page.getByText("Waiting for better GPS (±150 m)")).toBeVisible();
    await expect(page.locator("input[type=file]")).toBeDisabled();
  });
});
