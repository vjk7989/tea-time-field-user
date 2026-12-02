// T2.0b edge cases (GeoCapture). Dev server only (E2E_DEV=1); harness app/%5F%5Fui-fixtures/capture.
// Covers: accuracy boundary 100/101, prompt/unsupported/denied, fix age 119/121 s, stale fix at pick
// time, lastModified boundary, unreadable file, huge image, 1600 boundary, EXIF orientation, opaque
// band, hidden-field formats, client_now at real submit, no values before a photo, no style attrs,
// axe and horizontal scroll (both projects), and what happens to a taken photo when the fix ages.
import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import { axeClean, noHorizontalScroll } from "./helpers";

const PAGE = "/__ui-fixtures/capture";
const HERE = { latitude: 12.9716, longitude: 77.5946, accuracy: 8 };
const FIELDS = ["lat", "lng", "acc", "taken_at", "fix_at"] as const;
const file = (buffer: Buffer, name = "p.jpg") => ({ name, mimeType: "image/jpeg", buffer });
const solid = (width: number, height: number, v = 255) =>
  sharp({ create: { width, height, channels: 3, background: { r: v, g: v, b: v } } }).jpeg().toBuffer();

test.use({ geolocation: HERE, permissions: ["geolocation"] });

const input = (page: Page) => page.locator("input[type=file]");
const field = (page: Page, f: string) => page.locator(`input[name=photo_front_${f}]`);

async function ready(page: Page) {
  await page.goto(PAGE);
  await expect(input(page)).toBeEnabled();
}

async function take(page: Page, buf: Buffer) {
  await input(page).setInputFiles(file(buf));
  await expect(page.getByText("Geo-tagged")).toBeVisible();
}

/** Put a File with a chosen lastModified into the input and fire change (what a gallery pick does). */
async function pickWithLastModified(page: Page, buf: Buffer, lastModified: number) {
  await input(page).evaluate(
    (el: HTMLInputElement, a: { b64: string; lm: number }) => {
      const bytes = Uint8Array.from(atob(a.b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], "g.jpg", { type: "image/jpeg", lastModified: a.lm }));
      el.files = dt.files;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    },
    { b64: buf.toString("base64"), lm: lastModified },
  );
}

/** Decode the file now in the input; sample rows for band checks. */
async function decoded(page: Page) {
  return input(page).evaluate(async (el: HTMLInputElement) => {
    const f = el.files?.[0];
    if (!f) return null;
    const bmp = await createImageBitmap(f);
    const c = document.createElement("canvas");
    c.width = bmp.width;
    c.height = bmp.height;
    const ctx = c.getContext("2d")!;
    ctx.drawImage(bmp, 0, 0);
    const row = (y: number) => {
      const d = ctx.getImageData(0, y, c.width, 1).data;
      let dark = 0;
      let bright = 0;
      let opaque = 0;
      for (let i = 0; i < d.length; i += 4) {
        const m = Math.max(d[i]!, d[i + 1]!, d[i + 2]!);
        if (m < 60) dark++;
        if (m > 200) bright++;
        if (d[i + 3] === 255) opaque++;
      }
      const n = d.length / 4;
      return { dark: dark / n, bright: bright / n, opaque: opaque / n };
    };
    const font = Math.max(12, Math.round(c.width / 40));
    const band = Math.round(font * 2.2);
    return {
      type: f.type,
      size: f.size,
      w: c.width,
      h: c.height,
      band,
      bottom: row(c.height - 2),
      bandTop: row(c.height - band + 2),
      bandMid: row(Math.round(c.height - band / 2)),
      above: row(c.height - band - 8),
    };
  });
}

async function hiddenValues(page: Page) {
  const out = {} as Record<(typeof FIELDS)[number], string>;
  for (const f of FIELDS) out[f] = await field(page, f).inputValue();
  return out;
}

test.describe("fix gate", () => {
  test.describe("accuracy exactly 100 m", () => {
    test.use({ geolocation: { ...HERE, accuracy: 100 } });
    test("enables the input and shows ±100 m", async ({ page }) => {
      await ready(page);
      await expect(page.getByRole("status")).toHaveText("GPS on · ±100 m");
    });
  });

  test.describe("accuracy 101 m", () => {
    test.use({ geolocation: { ...HERE, accuracy: 101 } });
    test("keeps the input disabled, says waiting, offers Refresh location", async ({ page, context }) => {
      await page.goto(PAGE);
      await expect(page.getByText("Waiting for better GPS (±101 m)")).toBeVisible();
      await expect(input(page)).toBeDisabled();
      const refresh = page.getByRole("button", { name: "Refresh location" });
      await expect(refresh).toBeVisible();
      // GPS improves. One of the remaining automatic tries may already pick it up (and hide the
      // button); otherwise the user taps Refresh location. Either way the input unlocks.
      await context.setGeolocation({ ...HERE, accuracy: 30 });
      await refresh.click({ timeout: 2_000 }).catch(() => {});
      await expect(input(page)).toBeEnabled();
      await expect(page.getByRole("status")).toHaveText("GPS on · ±30 m");
    });
  });

  test("permission prompt never answered: stays disabled while locating", async ({ page }) => {
    await page.addInitScript(() => {
      // A prompt the user ignores: getCurrentPosition never calls back.
      Object.defineProperty(navigator.geolocation, "getCurrentPosition", { value: () => {} });
    });
    await page.goto(PAGE);
    await expect(page.getByText("Getting your location…")).toBeVisible();
    await expect(input(page)).toBeDisabled();
    for (const f of FIELDS) await expect(field(page, f)).toHaveValue("");
  });

  test("geolocation unsupported: disabled, error text, Refresh location offered", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, "geolocation", { get: () => undefined, configurable: true });
    });
    await page.goto(PAGE);
    await expect(page.getByText("Could not get your location. Try again")).toBeVisible();
    await expect(input(page)).toBeDisabled();
    await expect(page.getByRole("button", { name: "Refresh location" })).toBeVisible();
  });

  test.describe("permission denied", () => {
    test.use({ permissions: [] });
    test("disabled with guidance, no hidden values, no Geo-tagged badge", async ({ page, context }) => {
      await context.clearPermissions();
      await page.goto(PAGE);
      await expect(page.getByText("Location is off. Turn on location to take photos")).toBeVisible();
      await expect(input(page)).toBeDisabled();
      await expect(page.getByText("Geo-tagged")).toHaveCount(0);
      for (const f of FIELDS) await expect(field(page, f)).toHaveValue("");
    });
  });

  test("timeouts then success within 3 tries enables the input", async ({ page }) => {
    await page.addInitScript(() => {
      const real = navigator.geolocation.getCurrentPosition.bind(navigator.geolocation);
      let n = 0;
      Object.defineProperty(navigator.geolocation, "getCurrentPosition", {
        value: (ok: PositionCallback, err: PositionErrorCallback, o: PositionOptions) => {
          n += 1;
          if (n < 3) err({ code: 3, message: "timeout", PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 } as GeolocationPositionError);
          else real(ok, err, o);
        },
      });
    });
    await ready(page);
  });

  test("three timeouts give the error and a working Refresh location", async ({ page }) => {
    await page.addInitScript(() => {
      const real = navigator.geolocation.getCurrentPosition.bind(navigator.geolocation);
      let n = 0;
      Object.defineProperty(navigator.geolocation, "getCurrentPosition", {
        value: (ok: PositionCallback, err: PositionErrorCallback, o: PositionOptions) => {
          n += 1;
          if (n <= 3) err({ code: 3, message: "timeout", PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 } as GeolocationPositionError);
          else real(ok, err, o);
        },
      });
    });
    await page.goto(PAGE);
    await expect(page.getByText("Could not get your location. Try again")).toBeVisible();
    await expect(input(page)).toBeDisabled();
    await page.getByRole("button", { name: "Refresh location" }).click();
    await expect(input(page)).toBeEnabled();
  });
});

test.describe("fix age", () => {
  test("119 s old: still enabled; 121 s old: disabled with stale text", async ({ page }) => {
    await page.clock.install();
    await ready(page);
    await page.clock.fastForward(119_000);
    await expect(input(page)).toBeEnabled();
    await page.clock.fastForward(2_000);
    await expect(input(page)).toBeDisabled();
    await expect(page.getByText("Location is out of date. Refresh to take a photo")).toBeVisible();
  });

  test("a timer that never fired (throttled tab): a pick with a 121 s old fix is refused", async ({ page }) => {
    await page.clock.install();
    await ready(page);
    // setSystemTime moves Date.now without running timers, like a phone that froze the tab.
    await page.clock.setSystemTime((await page.evaluate(() => Date.now())) + 121_000);
    await input(page).setInputFiles(file(await solid(400, 300)));
    await expect(page.getByText("Location is out of date. Refresh to take a photo")).toBeVisible();
    expect(await decoded(page)).toBeNull();
    for (const f of FIELDS) await expect(field(page, f)).toHaveValue("");
  });
});

test.describe("picked file", () => {
  test("lastModified boundary: fix-120 s accepted, fix-120.001 s rejected (gallery pick)", async ({ page }) => {
    const img = await solid(400, 300);
    await ready(page);
    await take(page, img);
    const fixAt = Date.parse(await field(page, "fix_at").inputValue());

    await pickWithLastModified(page, img, fixAt - 120_000);
    await expect(page.getByText("Take a new photo with the camera")).toHaveCount(0);
    await expect(field(page, "lat")).not.toHaveValue("");

    await pickWithLastModified(page, img, fixAt - 120_001);
    await expect(page.getByText("Take a new photo with the camera")).toBeVisible();
    expect(await decoded(page)).toBeNull();
    // A rejected pick must not leave the earlier photo's geo fields behind.
    for (const f of FIELDS) await expect(field(page, f)).toHaveValue("");
    await expect(page.getByText("Geo-tagged")).toHaveCount(0);
  });

  test("an unreadable file shows an error and attaches nothing", async ({ page }) => {
    await ready(page);
    await input(page).setInputFiles({ name: "x.jpg", mimeType: "image/jpeg", buffer: Buffer.from("not a jpeg at all") });
    await expect(page.getByText("Could not read that photo. Try again")).toBeVisible();
    expect(await decoded(page)).toBeNull();
    for (const f of FIELDS) await expect(field(page, f)).toHaveValue("");
  });

  test("8000x6000 photo is resized to 1600x1200 JPEG with an opaque black band and a stamp", async ({ page }) => {
    test.setTimeout(90_000);
    const huge = await solid(8000, 6000);
    await ready(page);
    await take(page, huge);
    const r = (await decoded(page))!;
    expect(r.type).toBe("image/jpeg");
    expect([r.w, r.h]).toEqual([1600, 1200]);
    expect(r.size).toBeLessThanOrEqual(5 * 1024 * 1024); // visit-photos bucket cap
    // Band rows: almost all black and fully opaque; text row has white glyph pixels; row above is the white source.
    expect(r.bottom.dark).toBeGreaterThan(0.95);
    expect(r.bandTop.dark).toBeGreaterThan(0.95);
    expect(r.bottom.opaque).toBe(1);
    expect(r.bandMid.bright).toBeGreaterThan(0.01);
    expect(r.above.bright).toBeGreaterThan(0.95);
  });

  for (const [w, h, ew, eh] of [
    [1600, 1200, 1600, 1200],
    [1601, 1000, 1600, 999],
    [800, 600, 800, 600],
  ] as const) {
    test(`${w}x${h} becomes ${ew}x${eh} (longest side <= 1600, never upscaled)`, async ({ page }) => {
      await ready(page);
      await take(page, await solid(w, h));
      const r = (await decoded(page))!;
      expect([r.w, r.h]).toEqual([ew, eh]);
    });
  }

  test("EXIF orientation 6 (portrait phone shot stored landscape) comes out portrait, band at the visual bottom", async ({ page }) => {
    // Stored 1200x400 with orientation 6 = displayed 400x1200.
    const raw = await sharp({ create: { width: 1200, height: 400, channels: 3, background: { r: 255, g: 255, b: 255 } } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    await ready(page);
    await take(page, raw);
    const r = (await decoded(page))!;
    expect([r.w, r.h]).toEqual([400, 1200]);
    expect(r.bottom.dark).toBeGreaterThan(0.95);
    expect(r.above.bright).toBeGreaterThan(0.95);
  });
});

test.describe("hidden fields", () => {
  test("none has a value before a photo, even with a good fix", async ({ page }) => {
    await ready(page);
    for (const f of FIELDS) await expect(field(page, f)).toHaveValue("");
    const fd = await page.locator("form").evaluate((f: HTMLFormElement) => {
      const d = new FormData(f);
      return { lat: d.get("photo_front_lat"), file: (d.get("photo_front") as File | null)?.size ?? 0 };
    });
    expect(fd).toEqual({ lat: "", file: 0 });
  });

  test("formats: coords toFixed(7), acc as given, ISO Z times, fix_at within [taken_at-120 s, taken_at+5 s]", async ({ page }) => {
    await ready(page);
    await take(page, await solid(400, 300));
    const v = await hiddenValues(page);
    expect(v.lat).toBe("12.9716000");
    expect(v.lng).toBe("77.5946000");
    expect(v.acc).toBe("8");
    for (const k of ["taken_at", "fix_at"] as const) {
      expect(v[k]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(new Date(v[k]).toISOString()).toBe(v[k]);
    }
    const taken = Date.parse(v.taken_at);
    const fixAt = Date.parse(v.fix_at);
    expect(fixAt).toBeLessThanOrEqual(taken + 5_000);
    expect(fixAt).toBeGreaterThanOrEqual(taken - 120_000);
  });

  test("negative coordinates keep 7 decimals and the sign", async ({ page, context }) => {
    await context.setGeolocation({ latitude: -33.8688, longitude: -151.2093, accuracy: 5 });
    await ready(page);
    await take(page, await solid(200, 200));
    expect(await field(page, "lat").inputValue()).toBe("-33.8688000");
    expect(await field(page, "lng").inputValue()).toBe("-151.2093000");
  });

  test("client_now is set by a real submit, at submit time (not mount time)", async ({ page }) => {
    await page.clock.install();
    await ready(page);
    const mountedAt = await page.evaluate(() => Date.now());
    await page.clock.fastForward(30_000);
    const req = page.waitForRequest((r) => r.url().includes("client_now="));
    await page.locator("form").evaluate((f: HTMLFormElement) => f.requestSubmit());
    const url = new URL((await req).url());
    const v = url.searchParams.get("client_now")!;
    expect(v).toMatch(/Z$/);
    expect(url.searchParams.getAll("client_now")).toHaveLength(1);
    expect(Date.parse(v)).toBeGreaterThanOrEqual(mountedAt + 30_000);
  });

  // Field reality: the officer takes the photo, then spends 2+ minutes on the rest of the form.
  // The fix goes stale, the file input becomes disabled, and disabled controls are not submitted,
  // so the photo is silently dropped while its geo fields are still sent.
  test("a photo taken before the fix went stale is still submitted", async ({ page }) => {
    await page.clock.install();
    await ready(page);
    await take(page, await solid(400, 300));
    await page.clock.fastForward(121_000);
    const sent = await page.locator("form").evaluate((f: HTMLFormElement) => {
      const d = new FormData(f);
      return { size: (d.get("photo_front") as File | null)?.size ?? 0, lat: d.get("photo_front_lat") };
    });
    expect(sent.lat).not.toBe("");
    expect(sent.size).toBeGreaterThan(0);
  });

  // After a re-acquire the hidden fix fields describe the new fix, but the photo (and its burned-in
  // stamp and taken_at) came from the old one: fix_at ends up > taken_at + 5 s and the server rejects it.
  test("Refresh location after a photo keeps fix_at consistent with taken_at", async ({ page }) => {
    await page.clock.install();
    await ready(page);
    await take(page, await solid(400, 300));
    await page.clock.fastForward(121_000);
    await page.getByRole("button", { name: "Refresh location" }).click();
    await expect(input(page)).toBeEnabled();
    const v = await hiddenValues(page);
    if (v.taken_at !== "") {
      expect(Date.parse(v.fix_at)).toBeLessThanOrEqual(Date.parse(v.taken_at) + 5_000);
    }
  });
});

test.describe("markup and layout", () => {
  test("no style attributes inside the component, every state", async ({ page }) => {
    await ready(page);
    await take(page, await solid(400, 300));
    const styled = await page.locator("[data-kind]").evaluate((root) =>
      [root, ...root.querySelectorAll("*")].filter((e) => e.hasAttribute("style")).map((e) => e.tagName),
    );
    expect(styled).toEqual([]);
  });

  test("axe clean and no horizontal scroll: locating, ready and with a photo", async ({ page }) => {
    await ready(page);
    await axeClean(page);
    await noHorizontalScroll(page);
    await take(page, await solid(1600, 1200));
    await axeClean(page);
    await noHorizontalScroll(page);
  });

  test.describe("denied state", () => {
    test.use({ permissions: [] });
    test("axe clean and no horizontal scroll", async ({ page, context }) => {
      await context.clearPermissions();
      await page.goto(PAGE);
      await expect(page.getByText("Location is off. Turn on location to take photos")).toBeVisible();
      await axeClean(page);
      await noHorizontalScroll(page);
    });
  });
});
