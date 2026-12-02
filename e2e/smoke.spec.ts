// T1.10 AC4/AC5 smoke for the production run (`pnpm build && pnpm start -p 3100`): the home page
// renders, the helpers work on both projects, and §2.5 security headers are present.
import { expect, test } from "@playwright/test";
import { axeClean, noHorizontalScroll, shot } from "./helpers";

// Production-only assertions (fixtures 404, no unsafe-eval, caching); `next dev` differs by design.
test.skip(process.env.E2E_DEV === "1", "smoke.spec.ts targets the production server (pnpm build + start)");

test.describe("home page", () => {
  test("renders the brand heading", async ({ page }) => {
    const res = await page.goto("/"); // T1.5a: anonymous / redirects to the login screen
    expect(res?.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(/Sign in/);
    await expect(page.getByText("Field Assist", { exact: true })).toBeVisible();
    await shot(page, "home");
  });

  test("has no horizontal scroll (375 mobile and 1280 desktop projects)", async ({ page }) => {
    await page.goto("/");
    const width = page.viewportSize()?.width;
    expect([375, 1280]).toContain(width);
    await noHorizontalScroll(page);
  });

  test("is axe clean (no serious or critical violations)", async ({ page }) => {
    await page.goto("/");
    await axeClean(page);
  });

  test("logs no console errors (a CSP violation would show here)", async ({ page }) => {
    const errors: string[] = [];
    page.on("console", (m) => {
      // A missing favicon.ico is not a runtime or CSP error; everything else counts.
      if (m.type() === "error" && !m.location().url.endsWith("/favicon.ico")) errors.push(`${m.text()} @ ${m.location().url}`);
    });
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    expect(errors).toEqual([]);
  });
});

test.describe("security headers (§2.5)", () => {
  test("CSP carries a fresh nonce per request and the field directives", async ({ request }) => {
    const one = (await request.get("/")).headers()["content-security-policy"];
    const two = (await request.get("/")).headers()["content-security-policy"];
    expect(one, "Content-Security-Policy header").toBeTruthy();
    const nonce = (csp: string) => /'nonce-([A-Za-z0-9+/=_-]{16,})'/.exec(csp)?.[1];
    expect(nonce(one!)).toBeTruthy();
    expect(nonce(two!)).toBeTruthy();
    expect(nonce(one!)).not.toBe(nonce(two!));
    for (const d of [
      "default-src 'none'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "object-src 'none'",
      "form-action 'self'",
      "connect-src 'self'",
    ]) {
      expect(one).toContain(d);
    }
    expect(one).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic'/);
    expect(one).toMatch(/style-src 'self' 'nonce-[^']+'/);
    expect(one, "no unsafe-eval in production").not.toContain("unsafe-eval");
    expect(one).not.toContain("unsafe-inline");
  });

  test("every inline <script> on the page carries the CSP nonce", async ({ page }) => {
    const res = await page.goto("/");
    const csp = (await res?.allHeaders())?.["content-security-policy"] ?? "";
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce, "CSP nonce").toBeTruthy();
    const html = await res!.text();
    const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
    expect(scripts.length).toBeGreaterThan(0);
    for (const tag of scripts) expect(tag).toContain(`nonce="${nonce}"`);
  });

  test("static headers: HSTS, nosniff, X-Frame-Options, Referrer-Policy, Permissions-Policy, COOP", async ({ request }) => {
    const h = (await request.get("/")).headers();
    // HSTS is sent unconditionally from next.config.ts; browsers ignore it over plain http.
    expect(h["strict-transport-security"]).toMatch(/max-age=(\d+)/);
    expect(Number(/max-age=(\d+)/.exec(h["strict-transport-security"] ?? "")?.[1])).toBeGreaterThanOrEqual(31536000);
    expect(h["strict-transport-security"]).toContain("includeSubDomains");
    expect(h["x-content-type-options"]).toBe("nosniff");
    expect(h["x-frame-options"]).toBe("DENY");
    expect(h["referrer-policy"]).toBe("same-origin");
    const pp = h["permissions-policy"] ?? "";
    expect(pp).toContain("camera=(self)");
    expect(pp).toContain("microphone=(self)");
    expect(pp).toContain("geolocation=(self)");
    expect(h["cross-origin-opener-policy"]).toBe("same-origin");
  });

  test("no x-powered-by header", async ({ request }) => {
    expect((await request.get("/")).headers()["x-powered-by"]).toBeUndefined();
  });

  test("HTML is no-store, hashed static assets are not", async ({ page, request }) => {
    expect((await request.get("/")).headers()["cache-control"]).toContain("no-store");
    const assets: string[] = [];
    page.on("response", (r) => {
      if (r.url().includes("/_next/static/")) assets.push(r.url());
    });
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    expect(assets.length).toBeGreaterThan(0);
    const cc = (await request.get(assets[0]!)).headers()["cache-control"] ?? "";
    expect(cc).not.toContain("no-store");
  });

  test("headers are also present on a 404 page", async ({ request }) => {
    const res = await request.get("/definitely-not-a-page");
    expect(res.status()).toBe(404);
    const h = res.headers();
    expect(h["x-frame-options"]).toBe("DENY");
    expect(h["x-content-type-options"]).toBe("nosniff");
    expect(h["x-powered-by"]).toBeUndefined();
  });
});

test.describe("test-only fixtures are not served in production", () => {
  for (const path of ["/__ui-fixtures", "/%5F%5Fui-fixtures", "/%5f%5fui-fixtures", "/__ui-fixtures/"]) {
    test(`${path} → 404`, async ({ request }) => {
      const res = await request.get(path, { maxRedirects: 5 });
      expect(res.status()).toBe(404);
      expect(await res.text()).not.toContain("Open dialog");
    });
  }
});
