// T1.9b AC2 behaviour that needs a real browser: focus trap, Esc, focus return,
// aria-labelledby (Radix sets it from an effect, so server markup cannot show it),
// nested dialogs, and the Toaster DOM check for runtime <style> elements.
import { expect, test, type Page } from "@playwright/test";

const FIXTURE = "/__ui-fixtures"; // app/__ui-fixtures, dev server only (404 in production)

// On a cold `pnpm dev` start the first page compiles slowly and the server HTML is clickable
// before React hydrates, so an early click is lost. The fixtures set data-hydrated in an effect.
async function open(page: Page) {
  await page.goto(FIXTURE);
  await expect(page.locator("main[data-hydrated]")).toBeAttached({ timeout: 60_000 });
}

test.describe("Dialog", () => {
  test("has aria-labelledby pointing at its title", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Open dialog" }).click();
    const dialog = page.getByRole("dialog");
    const id = await dialog.getAttribute("aria-labelledby");
    expect(id).toBeTruthy();
    await expect(page.locator(`[id="${id}"]`)).toHaveText(/.+/);
    await expect(dialog).toHaveAccessibleName(/.+/);
  });

  test("traps focus: Tab and Shift+Tab stay inside", async ({ page }) => {
    await open(page);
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

  test("Esc closes and focus returns to the trigger", async ({ page }) => {
    await open(page);
    const trigger = page.getByRole("button", { name: "Open dialog" });
    await trigger.click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });

  test("close button closes, returns focus, and is at least 44x44 px", async ({ page }) => {
    await open(page);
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

  // Radix aria-hides everything outside the top-most dialog, so the accessibility tree exposes
  // exactly one dialog at a time. Count with includeHidden and assert which one is exposed.
  test("nested dialogs: the top one is the exposed dialog and Esc closes only it", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Open dialog" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Open nested" }).click();
    await expect(page.getByRole("dialog", { includeHidden: true })).toHaveCount(2);
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await expect(page.getByRole("dialog")).toHaveAccessibleName("Nested title");
    expect(await page.getByRole("dialog").evaluate((d) => d.contains(document.activeElement))).toBe(true);

    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { includeHidden: true })).toHaveCount(1);
    await expect(page.getByRole("dialog")).toHaveAccessibleName("Dialog title");
    await expect(page.getByRole("button", { name: "Open nested" })).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { includeHidden: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Open dialog" })).toBeFocused();
  });
});

test.describe("Sheet", () => {
  test("traps focus, Esc closes, focus returns, aria-labelledby set", async ({ page }) => {
    await open(page);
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
    // Width 600 fails until lane D fixes sheet.tsx (max-[600px] compiles to width < 600px in Tailwind v4).
    test(`at ${width}px the sheet is a ${side} panel`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await open(page);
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
  // The dev runtime injects its own <style> elements, so a global count is meaningless. Observe only
  // the Toaster's subtree (the polite status region) from before the first click.
  test("no <style> element or style attribute is added inside the Toaster when toasts show", async ({ page }) => {
    await open(page);
    const region = page.locator('[aria-live="polite"][role="status"]');
    await expect(region).toHaveCount(1);
    await region.evaluate((root) => {
      const added: string[] = [];
      (window as unknown as { __toastAdded: string[] }).__toastAdded = added;
      new MutationObserver((records) => {
        for (const r of records) {
          if (r.type === "attributes" && r.attributeName === "style") added.push(`style-attr on <${(r.target as Element).tagName}>`);
          r.addedNodes.forEach((n) => {
            if (!(n instanceof Element)) return;
            for (const el of [n, ...n.querySelectorAll("*")]) {
              if (el.tagName === "STYLE") added.push("<style>");
              if (el.hasAttribute("style")) added.push(`style-attr on <${el.tagName}>`);
            }
          });
        }
      }).observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["style"] });
    });
    await page.getByRole("button", { name: "Show toast" }).click();
    await page.getByRole("button", { name: "Show error toast" }).click();
    await expect(region).toContainText("Saved");
    await expect(region).toContainText("Failed");
    const added = await page.evaluate(() => (window as unknown as { __toastAdded: string[] }).__toastAdded);
    expect(added).toEqual([]);
  });

  test("toast is announced in the polite live region and gone after 5 s", async ({ page }) => {
    await page.clock.install();
    await open(page);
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
    test(`at ${width}px the table is ${stacked ? "stacked" : "a grid"}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await open(page);
      const td = page.locator("table td").first();
      const before = await td.evaluate((el) => getComputedStyle(el, "::before").content);
      if (stacked) expect(before).toBe(`"${await td.getAttribute("data-label")}"`);
      else expect(["none", "normal"]).toContain(before);
      const theadVisible = await page.locator("table thead").evaluate((el) => el.getBoundingClientRect().height > 1);
      expect(theadVisible).toBe(!stacked);
    });
  }
});
