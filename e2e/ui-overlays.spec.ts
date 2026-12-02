// T1.9b AC2 behaviour that needs a real browser: focus trap, Esc, focus return,
// aria-labelledby (Radix sets it from an effect, so server markup cannot show it),
// nested dialogs, and the Toaster DOM check for runtime <style> elements.
//
// All specs are test.fixme until T1.10 lands the Playwright harness (config,
// installed Chrome, both phone/desktop projects). T1.10 must also provide a page
// that mounts these components; FIXTURE below is a placeholder for that route.
import { expect, test } from "@playwright/test";

const FIXTURE = "/__ui-fixtures"; // placeholder: T1.10 provides the real fixture page

test.describe("Dialog", () => {
  test.fixme("has aria-labelledby pointing at its title", async ({ page }) => {
    await page.goto(FIXTURE);
    await page.getByRole("button", { name: "Open dialog" }).click();
    const dialog = page.getByRole("dialog");
    const id = await dialog.getAttribute("aria-labelledby");
    expect(id).toBeTruthy();
    await expect(page.locator(`[id="${id}"]`)).toHaveText(/.+/);
    await expect(dialog).toHaveAccessibleName(/.+/);
  });

  test.fixme("traps focus: Tab and Shift+Tab stay inside", async ({ page }) => {
    await page.goto(FIXTURE);
    await page.getByRole("button", { name: "Open dialog" }).click();
    const dialog = page.getByRole("dialog");
    for (let i = 0; i < 10; i++) {
      await page.keyboard.press("Tab");
      expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
    }
    for (let i = 0; i < 10; i++) {
      await page.keyboard.press("Shift+Tab");
      expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
    }
  });

  test.fixme("Esc closes and focus returns to the trigger", async ({ page }) => {
    await page.goto(FIXTURE);
    const trigger = page.getByRole("button", { name: "Open dialog" });
    await trigger.click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });

  test.fixme("close button closes, returns focus, and is at least 44x44 px", async ({ page }) => {
    await page.goto(FIXTURE);
    const trigger = page.getByRole("button", { name: "Open dialog" });
    await trigger.click();
    const close = page.getByRole("dialog").getByRole("button", { name: "Close" });
    const box = await close.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    await close.click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });

  test.fixme("nested dialogs: Esc closes only the top one", async ({ page }) => {
    await page.goto(FIXTURE);
    await page.getByRole("button", { name: "Open dialog" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Open nested" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(2);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Open nested" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
});

test.describe("Sheet", () => {
  test.fixme("traps focus, Esc closes, focus returns, aria-labelledby set", async ({ page }) => {
    await page.goto(FIXTURE);
    const trigger = page.getByRole("button", { name: "Open sheet" });
    await trigger.click();
    const sheet = page.getByRole("dialog");
    expect(await sheet.getAttribute("aria-labelledby")).toBeTruthy();
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press("Tab");
      expect(await sheet.evaluate((d) => d.contains(document.activeElement))).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });

  for (const [width, side] of [
    [600, "bottom"],
    [601, "right"],
    [1280, "right"],
    [360, "bottom"],
  ] as const) {
    test.fixme(`at ${width}px the sheet is a ${side} panel`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(FIXTURE);
      await page.getByRole("button", { name: "Open sheet" }).click();
      const box = await page.getByRole("dialog").boundingBox();
      if (!box) throw new Error("sheet not visible");
      if (side === "bottom") {
        expect(box.x).toBe(0);
        expect(Math.round(box.width)).toBe(width);
        expect(Math.round(box.y + box.height)).toBe(800);
      } else {
        expect(Math.round(box.x + box.width)).toBe(width);
        expect(box.y).toBe(0);
        expect(box.width).toBeLessThan(width);
      }
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
      expect(overflow).toBe(false);
    });
  }
});

test.describe("Toaster", () => {
  test.fixme("no <style> element is added at runtime when toasts show", async ({ page }) => {
    await page.goto(FIXTURE);
    const before = await page.locator("style").count();
    await page.getByRole("button", { name: "Show toast" }).click();
    await page.getByRole("button", { name: "Show error toast" }).click();
    await expect(page.getByRole("status")).toContainText(/.+/);
    expect(await page.locator("style").count()).toBe(before);
  });

  test.fixme("toast is announced in the polite live region and gone after 5 s", async ({ page }) => {
    await page.clock.install();
    await page.goto(FIXTURE);
    await page.getByRole("button", { name: "Show toast" }).click();
    const region = page.locator('[aria-live="polite"][role="status"]');
    await expect(region).not.toBeEmpty();
    await page.clock.runFor(5000);
    await expect(region).toBeEmpty();
  });
});

test.describe("DataTable stacking", () => {
  for (const [width, stacked] of [
    [639, true],
    [640, false],
  ] as const) {
    test.fixme(`at ${width}px the table is ${stacked ? "stacked" : "a grid"}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(FIXTURE);
      const td = page.locator("table td").first();
      const before = await td.evaluate((el) => getComputedStyle(el, "::before").content);
      if (stacked) expect(before).toBe(`"${await td.getAttribute("data-label")}"`);
      else expect(["none", "normal"]).toContain(before);
      const theadVisible = await page.locator("table thead").evaluate((el) => el.getBoundingClientRect().height > 1);
      expect(theadVisible).toBe(!stacked);
    });
  }
});
