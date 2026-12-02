// T2.3d edge cases (Recorder). Dev server only (E2E_DEV=1); harness app/%5F%5Fui-fixtures/recorder,
// which wraps the Recorder in a "Hide widget" toggle so unmount cleanup can be observed.
// Covers: mime fallback order and 32 kbps, constructor failure, 179/180 s auto-stop, empty and
// 5 MiB boundary blobs, delete then re-record, mic denied (alert + form still submits), unsupported
// browser hides the widget, mic tracks ended after stop/unmount, blob URLs revoked, keyboard, axe.
import { expect, test, type Page } from "@playwright/test";
import { axeClean, noHorizontalScroll } from "./helpers";

const PAGE = "/__ui-fixtures/recorder";
const MAX_BYTES = 5 * 1024 * 1024;

test.use({ permissions: ["microphone"] });

type Spy = {
  streams: MediaStream[];
  opts: (MediaRecorderOptions | undefined)[];
  created: string[];
  revoked: string[];
};

/**
 * Install spies before any page script runs.
 * - supported: which mime types MediaRecorder.isTypeSupported answers true for (null = real answer)
 * - data: replace the recorded data with an empty stream ("empty") or a blob of N bytes
 * - ctorThrows: make `new MediaRecorder` throw
 */
async function spy(
  page: Page,
  o: { supported?: string[] | null; data?: "empty" | number; ctorThrows?: boolean } = {},
) {
  await page.addInitScript((o) => {
    const s: Spy = { streams: [], opts: [], created: [], revoked: [] };
    (window as unknown as { __spy: Spy }).__spy = s;
    const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      const st = await gum(c);
      s.streams.push(st);
      return st;
    };
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = (b: Blob | MediaSource) => {
      const u = create(b);
      s.created.push(u);
      return u;
    };
    URL.revokeObjectURL = (u: string) => {
      s.revoked.push(u);
      revoke(u);
    };
    const Real = window.MediaRecorder;
    class Spied extends Real {
      constructor(stream: MediaStream, opts?: MediaRecorderOptions) {
        s.opts.push(opts);
        if (o.ctorThrows) throw new DOMException("no encoder", "NotSupportedError");
        // Record with the browser default so an unsupported requested mime cannot break the run.
        super(stream, { audioBitsPerSecond: opts?.audioBitsPerSecond });
      }
      static override isTypeSupported(m: string) {
        return o.supported ? o.supported.includes(m) : Real.isTypeSupported(m);
      }
      override set ondataavailable(fn: ((e: BlobEvent) => void) | null) {
        if (o.data === undefined || !fn) super.ondataavailable = fn;
        else if (o.data === "empty") super.ondataavailable = null;
        else {
          const n = o.data;
          super.ondataavailable = () => fn({ data: new Blob([new Uint8Array(n)], { type: "audio/webm" }) } as BlobEvent);
        }
      }
      override get ondataavailable() {
        return super.ondataavailable;
      }
    }
    window.MediaRecorder = Spied;
  }, o);
}

const state = (page: Page) => page.evaluate(() => (window as unknown as { __spy: Spy }).__spy);
const trackStates = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __spy: Spy }).__spy.streams.flatMap((s) => s.getTracks().map((t) => t.readyState)),
  );
const attached = (page: Page) =>
  page.locator("input[name=audio]").evaluate((el: HTMLInputElement) => ({
    n: el.files?.length ?? 0,
    size: el.files?.[0]?.size ?? 0,
    name: el.files?.[0]?.name ?? "",
  }));
const seconds = (page: Page) => page.locator("input[name=audio_seconds]").inputValue();
// Next.js renders its own empty role="alert" route announcer, so target the recorder's message.
const alert = (page: Page) => page.locator("p[role=alert]");
const btn = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

/** The harness toggle is a client component: once React has attached to it, the page is hydrated. */
async function hydrated(page: Page) {
  await expect
    .poll(() => page.getByRole("button", { name: "Hide widget" }).evaluate((el) => Object.keys(el).some((k) => k.startsWith("__react"))))
    .toBe(true);
}

async function recordFor(page: Page, ms: number) {
  await page.goto(PAGE);
  await btn(page, "Record").click();
  await expect(btn(page, "Stop")).toBeVisible();
  await page.waitForTimeout(ms);
  await btn(page, "Stop").click();
}

test.describe("mime choice", () => {
  for (const [supported, want] of [
    [["audio/webm;codecs=opus", "audio/webm", "audio/mp4"], "audio/webm;codecs=opus"],
    [["audio/webm", "audio/mp4"], "audio/webm"],
    [["audio/mp4"], "audio/mp4"],
  ] as const) {
    test(`supported ${supported.join(" | ")} -> asks for ${want} at 32 kbps`, async ({ page }) => {
      await spy(page, { supported: [...supported] });
      await page.goto(PAGE);
      await btn(page, "Record").click();
      await expect(btn(page, "Stop")).toBeVisible();
      const { opts } = await state(page);
      expect(opts).toEqual([{ mimeType: want, audioBitsPerSecond: 32_000 }]);
    });
  }

  test("nothing supported -> no mimeType option, still records", async ({ page }) => {
    await spy(page, { supported: [] });
    await recordFor(page, 1200);
    await expect(btn(page, "Delete voice note")).toBeVisible();
    expect((await state(page)).opts).toEqual([{ audioBitsPerSecond: 32_000 }]);
    expect((await attached(page)).n).toBe(1);
  });

  test("MediaRecorder constructor throws -> alert, mic released, no file", async ({ page }) => {
    await spy(page, { ctorThrows: true });
    await page.goto(PAGE);
    await btn(page, "Record").click();
    await expect(alert(page)).toContainText("This device cannot record audio");
    await expect.poll(() => trackStates(page)).toEqual(["ended"]);
    expect((await attached(page)).n).toBe(0);
    await expect(btn(page, "Record")).toBeVisible();
  });
});

test.describe("180 s cap", () => {
  test("still live at 179 s (2:59), stopped at exactly 180 s with audio_seconds 180", async ({ page }) => {
    await spy(page);
    await page.clock.install();
    await page.goto(PAGE);
    await btn(page, "Record").click();
    await expect(btn(page, "Stop")).toBeVisible();
    await page.clock.runFor(179_000);
    await expect(btn(page, "Stop")).toBeVisible();
    await expect(page.getByRole("timer")).toHaveText("2:59");
    await page.clock.runFor(1_000);
    await expect(btn(page, "Delete voice note")).toBeVisible();
    expect(await seconds(page)).toBe("180");
    await expect(page.getByText("3:00")).toBeVisible();
    await expect.poll(() => trackStates(page)).toEqual(["ended"]);
  });

  test("never reports more than 180 even when the clock overshoots", async ({ page }) => {
    await page.clock.install();
    await page.goto(PAGE);
    await btn(page, "Record").click();
    await expect(btn(page, "Stop")).toBeVisible();
    await page.clock.fastForward(400_000); // one jump, as after a frozen tab
    await expect(btn(page, "Delete voice note")).toBeVisible();
    expect(await seconds(page)).toBe("180");
  });
});

test.describe("size limits", () => {
  test("empty recording is blocked: alert, no file, back to idle", async ({ page }) => {
    await spy(page, { data: "empty" });
    await recordFor(page, 500);
    await expect(alert(page)).toHaveText("Nothing was recorded. Try again.");
    expect(await attached(page)).toEqual({ n: 0, size: 0, name: "" });
    expect(await seconds(page)).toBe("");
    await expect(btn(page, "Record")).toBeVisible();
  });

  test("exactly 5 MiB is accepted", async ({ page }) => {
    await spy(page, { data: MAX_BYTES });
    await recordFor(page, 500);
    await expect(btn(page, "Delete voice note")).toBeVisible();
    expect((await attached(page)).size).toBe(MAX_BYTES);
  });

  test("5 MiB + 1 byte is blocked", async ({ page }) => {
    await spy(page, { data: MAX_BYTES + 1 });
    await recordFor(page, 500);
    await expect(alert(page)).toHaveText("Voice note is too large. Record a shorter one.");
    expect((await attached(page)).n).toBe(0);
    expect(await seconds(page)).toBe("");
  });
});

test("delete clears file and seconds, then a new recording works", async ({ page }) => {
  await recordFor(page, 1200);
  await expect(btn(page, "Delete voice note")).toBeVisible();
  await btn(page, "Delete voice note").click();
  expect(await attached(page)).toEqual({ n: 0, size: 0, name: "" });
  expect(await seconds(page)).toBe("");
  await expect(alert(page)).toHaveCount(0);
  await btn(page, "Record").click();
  await page.waitForTimeout(1200);
  await btn(page, "Stop").click();
  await expect(btn(page, "Delete voice note")).toBeVisible();
  const f = await attached(page);
  expect(f.n).toBe(1);
  expect(f.name).toMatch(/^voice\.(webm|m4a)$/);
  expect(Number(await seconds(page))).toBeGreaterThanOrEqual(1);
});

test.describe("mic denied", () => {
  test("alert shown, Record stays available, the form still submits without audio", async ({ page }) => {
    await page.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("denied", "NotAllowedError"));
    });
    await page.goto(PAGE);
    await btn(page, "Record").click();
    await expect(alert(page)).toContainText("You can save the visit without a voice note");
    await expect(btn(page, "Record")).toBeEnabled();
    const req = page.waitForRequest((r) => r.url().includes("audio_seconds="));
    await page.locator("form").evaluate((f: HTMLFormElement) => f.requestSubmit());
    const url = new URL((await req).url());
    expect(url.searchParams.get("audio_seconds")).toBe("");
    expect(url.searchParams.get("audio")).toBe("");
  });
});

test.describe("unsupported browser hides the widget", () => {
  test("no MediaRecorder", async ({ page }) => {
    await page.addInitScript(() => {
      // @ts-expect-error simulate a browser without MediaRecorder
      delete window.MediaRecorder;
    });
    await page.goto(PAGE);
    await hydrated(page);
    await expect(btn(page, "Record")).toHaveCount(0);
    await expect(page.locator("input[name=audio]")).toHaveCount(0);
  });

  test("no navigator.mediaDevices (http, old WebView)", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, "mediaDevices", { get: () => undefined, configurable: true });
    });
    await page.goto(PAGE);
    await hydrated(page);
    await expect(btn(page, "Record")).toHaveCount(0);
  });
});

test.describe("mic release", () => {
  test("tracks are ended after Stop (no lingering mic indicator)", async ({ page }) => {
    await spy(page);
    await page.goto(PAGE);
    await btn(page, "Record").click();
    await expect(btn(page, "Stop")).toBeVisible();
    expect(await trackStates(page)).toEqual(["live"]);
    await btn(page, "Stop").click();
    await expect(btn(page, "Delete voice note")).toBeVisible();
    expect(await trackStates(page)).toEqual(["ended"]);
  });

  test("tracks are ended when the component unmounts mid-recording, and nothing is attached later", async ({ page }) => {
    await spy(page);
    await page.goto(PAGE);
    await btn(page, "Record").click();
    await expect(btn(page, "Stop")).toBeVisible();
    await page.getByRole("button", { name: "Hide widget" }).click();
    await expect(btn(page, "Stop")).toHaveCount(0);
    await expect.poll(() => trackStates(page)).toEqual(["ended"]);
  });
});

test.describe("blob URLs", () => {
  test("play then delete revokes every URL it created", async ({ page }) => {
    await spy(page);
    await recordFor(page, 1200);
    await expect(btn(page, "Play")).toBeVisible();
    await page.evaluate(() => {
      const s = (window as unknown as { __spy: Spy }).__spy;
      s.created.length = 0;
      s.revoked.length = 0;
    });
    await btn(page, "Play").click();
    await expect.poll(async () => (await state(page)).created.length).toBe(1);
    await btn(page, "Delete voice note").click();
    const s = await state(page);
    expect(s.revoked).toEqual(expect.arrayContaining(s.created));
  });

  test("play then unmount revokes the URL", async ({ page }) => {
    await spy(page);
    await recordFor(page, 1200);
    await page.evaluate(() => {
      const s = (window as unknown as { __spy: Spy }).__spy;
      s.created.length = 0;
      s.revoked.length = 0;
    });
    await btn(page, "Play").click();
    await expect.poll(async () => (await state(page)).created.length).toBe(1);
    await page.getByRole("button", { name: "Hide widget" }).click();
    const s = await state(page);
    expect(s.revoked).toEqual(expect.arrayContaining(s.created));
  });
});

test.describe("keyboard", () => {
  test("record, stop, play and delete all work from the keyboard", async ({ page }) => {
    await page.goto(PAGE);
    await btn(page, "Record").focus();
    await page.keyboard.press("Enter");
    await expect(btn(page, "Stop")).toBeVisible();
    await page.waitForTimeout(1200);
    await btn(page, "Stop").focus();
    await page.keyboard.press("Space");
    await expect(btn(page, "Delete voice note")).toBeVisible();
    await btn(page, "Play").focus();
    await page.keyboard.press("Enter");
    await btn(page, "Delete voice note").focus();
    await page.keyboard.press("Enter");
    await expect(btn(page, "Record")).toBeVisible();
    expect((await attached(page)).n).toBe(0);
  });

  test("the hidden file input is not a tab stop", async ({ page }) => {
    await page.goto(PAGE);
    const f = page.locator("input[name=audio]");
    await expect(f).toHaveAttribute("tabindex", "-1");
    await expect(f).toBeHidden();
  });

  // The button the user pressed is unmounted on each state change; focus falls back to <body>,
  // so a keyboard or screen-reader user has to find the next control again (WCAG 2.4.3).
  test("focus stays on the recorder's control after Record and after Stop", async ({ page }) => {
    await page.goto(PAGE);
    await btn(page, "Record").focus();
    await page.keyboard.press("Enter");
    await expect(btn(page, "Stop")).toBeVisible();
    await expect(btn(page, "Stop")).toBeFocused();
    await page.waitForTimeout(1200);
    await page.keyboard.press("Enter");
    await expect(btn(page, "Delete voice note")).toBeVisible();
    await expect(btn(page, "Play")).toBeFocused();
  });
});

test.describe("accessibility and layout", () => {
  test("axe clean and no horizontal scroll in idle, live and done", async ({ page }) => {
    await page.goto(PAGE);
    await expect(btn(page, "Record")).toBeVisible();
    await axeClean(page);
    await noHorizontalScroll(page);
    await btn(page, "Record").click();
    await expect(btn(page, "Stop")).toBeVisible();
    await axeClean(page);
    await noHorizontalScroll(page);
    await page.waitForTimeout(1200);
    await btn(page, "Stop").click();
    await expect(btn(page, "Delete voice note")).toBeVisible();
    await axeClean(page);
    await noHorizontalScroll(page);
  });

  test("tap targets are at least 44 px", async ({ page }) => {
    await page.goto(PAGE);
    const box = await btn(page, "Record").boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(44);
    expect(box!.height).toBeGreaterThanOrEqual(44);
  });

  test("no style attributes inside the recorder in any state", async ({ page }) => {
    await page.goto(PAGE);
    await btn(page, "Record").click();
    await expect(btn(page, "Stop")).toBeVisible();
    const styled = await page.locator("form").evaluate((root) =>
      [...root.querySelectorAll("*")].filter((e) => e.hasAttribute("style")).map((e) => e.tagName),
    );
    expect(styled).toEqual([]);
  });
});
