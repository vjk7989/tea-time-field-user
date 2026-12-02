// T1.12 edge cases over HTTP and in the browser (production server): CSP on every response type (200, 404,
// 500, redirect, look-alike asset paths, non-GET), nonce freshness at volume, field-only connect-src, the
// Permissions-Policy, error-page leakage, and CSRF on /api/ping once that route exists (ADR-026 PUBLIC_ORIGIN).
import { expect, test, type APIResponse } from "@playwright/test";

test.skip(process.env.E2E_DEV === "1", "security-edge.spec.ts targets the production server (pnpm build + start)");

const APP_PORT = Number(process.env.E2E_APP_PORT) || 3100;
const FAKE_PORT = Number(process.env.E2E_FAKE_PORT) || 54329;
const ORIGIN = `http://localhost:${APP_PORT}`; // = PUBLIC_ORIGIN in playwright.config.ts
const LEAK = /\bat \S+ \(|node_modules|[A-Z]:\\|\/srv\/|webpack-internal|\.tsx?:\d+|could not be parsed|password|SUPABASE_|CSRF_SECRET|FIELD_ASSIST_/;

function directives(res: APIResponse) {
  const header = res.headers()["content-security-policy"];
  expect(header, `CSP on ${res.url()} (${res.status()})`).toBeTruthy();
  return new Map(
    header!
      .split(";")
      .map((p) => p.trim().split(/\s+/))
      .filter((p) => p[0])
      .map(([k, ...v]) => [k!, v] as const),
  );
}

function nonceOf(res: APIResponse): string {
  const v = (directives(res).get("script-src") ?? []).find((s) => s.startsWith("'nonce-"));
  return /^'nonce-(.+)'$/.exec(v ?? "")![1]!;
}

/** §2.5 field policy, production. */
function expectFieldCsp(res: APIResponse) {
  const d = directives(res);
  const all = [...d.values()].flat();
  expect(all).not.toContain("'unsafe-inline'");
  expect(all).not.toContain("'unsafe-eval'");
  expect(all).not.toContain("*");
  expect(d.get("default-src")).toEqual(["'none'"]);
  expect(d.get("img-src")).toEqual(["'self'", "blob:", "data:"]);
  expect(d.get("media-src")).toEqual(["'self'", "blob:"]);
  expect(d.get("connect-src")).toEqual(["'self'"]);
  expect(d.get("object-src")).toEqual(["'none'"]);
  expect(d.get("base-uri")).toEqual(["'none'"]);
  expect(d.get("form-action")).toEqual(["'self'"]);
  expect(d.get("frame-ancestors")).toEqual(["'none'"]);
  expect(res.headers()["content-security-policy"]).not.toContain(String(FAKE_PORT));
}

function expectStaticHeaders(res: APIResponse) {
  const h = res.headers();
  expect(h["x-frame-options"], `XFO on ${res.url()}`).toBe("DENY");
  expect(h["x-content-type-options"]).toBe("nosniff");
  expect(h["permissions-policy"]).toBe("camera=(self), microphone=(self), geolocation=(self)");
  expect(h["referrer-policy"]).toBe("same-origin");
  expect(h["x-powered-by"]).toBeUndefined();
}

// HTTP-level tests do not depend on the viewport; run them once.
test.describe("CSP and headers over HTTP", () => {
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "server output is viewport-independent"));

  test("harness: the app answers on E2E_APP_PORT and the fake on E2E_FAKE_PORT", async ({ request, baseURL }) => {
    expect(baseURL).toBe(ORIGIN);
    expect((await request.get("/")).status()).toBe(200);
    expect((await request.get(`http://127.0.0.1:${FAKE_PORT}/__fake/health`)).ok()).toBe(true);
  });

  test("1000 requests: every nonce is 16 random bytes, base64, and never repeats", async ({ request }) => {
    test.setTimeout(180_000);
    const seen = new Set<string>();
    for (let batch = 0; batch < 50; batch++) {
      const res = await Promise.all(Array.from({ length: 20 }, () => request.head("/")));
      for (const r of res) {
        const n = nonceOf(r);
        expect(n).toMatch(/^[A-Za-z0-9+/]{22}==$/);
        expect(seen.has(n), `nonce reused: ${n}`).toBe(false);
        seen.add(n);
      }
    }
    expect(seen.size).toBe(1000);
  });

  for (const path of ["/", "/this-page-does-not-exist"]) {
    test(`${path}: every <script> and <style> carries this response's nonce, no other nonce appears`, async ({ request }) => {
      const res = await request.get(path);
      const nonce = nonceOf(res);
      const html = await res.text();
      const scripts = html.match(/<script\b[^>]*>/g) ?? [];
      expect(scripts.length).toBeGreaterThan(0);
      for (const tag of scripts) expect(tag, tag).toContain(`nonce="${nonce}"`);
      for (const tag of html.match(/<style\b[^>]*>/g) ?? []) expect(tag, tag).toContain(`nonce="${nonce}"`);
      const other = [...html.matchAll(/nonce="([^"]*)"/g)].map((m) => m[1]).filter((n) => n !== nonce);
      expect(other).toEqual([]);
      expect(html).not.toMatch(/\son[a-z]+=["']/i); // no inline event handlers
    });
  }

  test("field directives on 200 and 404 (nested and encoded paths too)", async ({ request }) => {
    for (const path of ["/", "/nope", "/visits/does/not/exist", "/%2e%2e/%2e%2e/etc/passwd", "/__fake/health"]) {
      const res = await request.get(path);
      expectFieldCsp(res);
      expectStaticHeaders(res);
    }
  });

  test("CSP on non-GET methods (HEAD, POST, OPTIONS)", async ({ request }) => {
    expectFieldCsp(await request.head("/"));
    expectFieldCsp(await request.post("/", { data: "x", headers: { "content-type": "text/plain" }, maxRedirects: 0 }));
    expectFieldCsp(await request.fetch("/", { method: "OPTIONS", maxRedirects: 0 }));
  });

  test("CSP and headers on a redirect response (trailing-slash 308)", async ({ request }) => {
    test.fixme(true, "accepted: Next's built-in trailing-slash 308 skips middleware and headers(); it has no body (ADR-027)");
    const res = await request.get("/this-page-does-not-exist/", { maxRedirects: 0 });
    expect([301, 307, 308]).toContain(res.status());
    expectStaticHeaders(res);
    expectFieldCsp(res);
  });

  // The matcher excludes `_next/static|_next/image|favicon|icons|fonts` as bare prefixes, so an HTML route that
  // merely starts with those letters renders without a CSP. Only the real asset folders should be excluded.
  for (const path of ["/iconsx", "/fonts-and-more", "/favicons-x", "/_next/staticx"]) {
    test(`CSP on an HTML 404 whose path only starts with an excluded prefix: ${path}`, async ({ request }) => {
      const res = await request.get(path);
      expect(res.status()).toBe(404);
      expect(res.headers()["content-type"]).toContain("text/html");
      expectFieldCsp(res);
    });
  }

  test("a forced 500 (unparseable router-state header) leaks nothing and still carries CSP and headers", async ({ request }) => {
    const res = await request.get("/", { headers: { rsc: "1", "next-router-state-tree": "%%%not-json{{" }, maxRedirects: 0 });
    expect(res.status()).toBeGreaterThanOrEqual(400);
    expect(await res.text()).not.toMatch(LEAK);
    expectStaticHeaders(res);
    expect(res.headers()["cache-control"] ?? "").toContain("no-store");
    expectFieldCsp(res);
  });

  test("an unknown Server Action id from a foreign Origin leaks nothing and still sends the headers", async ({ request }) => {
    const res = await request.post("/", {
      headers: { "next-action": "0".repeat(40), "content-type": "text/plain;charset=UTF-8", origin: "https://evil.test" },
      data: "[]",
      maxRedirects: 0,
    });
    expect(res.status()).toBeGreaterThanOrEqual(400);
    expect(await res.text()).not.toMatch(LEAK);
    expectStaticHeaders(res);
    expectFieldCsp(res);
  });

  test("the 404 page shows only generic text and does not reflect the URL", async ({ request }) => {
    const res = await request.get("/this-page-does-not-exist?q=<script>alert(1)</script>&phone=9876543210");
    expect(res.status()).toBe(404);
    const body = await res.text();
    expect(body).toContain("Page not found");
    expect(body).not.toContain("<script>alert(1)</script>");
    expect(body).not.toMatch(LEAK);
  });

  test("the nonce is never exposed in a response header", async ({ request }) => {
    const h = (await request.get("/")).headers();
    expect(h["x-nonce"]).toBeUndefined();
    expect(h["x-middleware-request-x-nonce"]).toBeUndefined();
  });

  test("a client-supplied x-nonce or CSP request header cannot pin the nonce", async ({ request }) => {
    const res = await request.get("/", { headers: { "x-nonce": "AAAAAAAAAAAAAAAAAAAAAA==", "content-security-policy": "script-src *" } });
    expect(nonceOf(res)).not.toBe("AAAAAAAAAAAAAAAAAAAAAA==");
    expect(await res.text()).not.toContain('nonce="AAAAAAAAAAAAAAAAAAAAAA=="');
    expectFieldCsp(res);
  });

  test("a spoofed X-Forwarded-For or Host does not change the CSP or headers", async ({ request }) => {
    const res = await request.get("/", { headers: { "x-forwarded-for": "6.6.6.6, <script>", "x-forwarded-host": "evil.test" } });
    expect(res.status()).toBe(200);
    expectFieldCsp(res);
    expect(await res.text()).not.toContain("evil.test");
  });
});

// §2.4 + ADR-026 over HTTP. /api/ping arrives later; these activate by themselves once it exists.
test.describe("CSRF on /api/ping (ADR-026)", () => {
  test.beforeEach(async ({ request }, info) => {
    test.skip(info.project.name !== "desktop", "server output is viewport-independent");
    const probe = await request.post("/api/ping", { headers: { origin: ORIGIN }, maxRedirects: 0 });
    test.skip(probe.status() === 404, "/api/ping does not exist yet (T2.x)");
  });

  for (const [name, headers] of [
    ["no Origin", {}],
    ["Origin: null", { origin: "null" }],
    ["foreign Origin", { origin: "https://evil.test" }],
    ["scheme mismatch", { origin: ORIGIN.replace("http:", "https:") }],
    ["port mismatch", { origin: `http://localhost:${APP_PORT + 1}` }],
    ["uppercase host", { origin: ORIGIN.replace("localhost", "LOCALHOST") }],
    ["loopback IP instead of PUBLIC_ORIGIN host", { origin: `http://127.0.0.1:${APP_PORT}` }],
    ["Sec-Fetch-Site cross-site", { origin: ORIGIN, "sec-fetch-site": "cross-site" }],
    ["missing token", { origin: ORIGIN }],
    ["empty token", { origin: ORIGIN, "x-csrf-token": "" }],
    ["wrong token", { origin: ORIGIN, "x-csrf-token": "A".repeat(43) }],
  ] as const) {
    test(`${name} → 403 (or 401 without a session), never 2xx`, async ({ request }) => {
      const res = await request.post("/api/ping", { headers: { ...headers }, data: {}, maxRedirects: 0 });
      expect([401, 403]).toContain(res.status());
      expect(await res.text()).not.toMatch(LEAK);
    });
  }
});

test("the page loads only same-origin resources (never Supabase from the browser)", async ({ page }) => {
  const foreign: string[] = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.protocol.startsWith("http") && u.origin !== ORIGIN) foreign.push(r.url());
  });
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  expect(foreign).toEqual([]);
});

test("a fetch to the Supabase origin from the page is blocked by connect-src", async ({ page }) => {
  await page.goto("/");
  const outcome = await page.evaluate(async (port) => {
    try {
      await fetch(`http://127.0.0.1:${port}/__fake/health`);
      return "allowed";
    } catch {
      return "blocked";
    }
  }, FAKE_PORT);
  expect(outcome).toBe("blocked");
});

test("Permissions-Policy: camera, microphone, geolocation allowed for self only", async ({ page }) => {
  await page.goto("/");
  const r = await page.evaluate(() => {
    const fp = (document as unknown as { featurePolicy?: { allowsFeature(f: string, o?: string): boolean } }).featurePolicy;
    if (!fp) return null;
    return ["camera", "microphone", "geolocation"].map((f) => ({ f, self: fp.allowsFeature(f), other: fp.allowsFeature(f, "https://evil.test") }));
  });
  test.skip(r === null, "document.featurePolicy not available in this browser");
  for (const x of r!) expect(x, x.f).toEqual({ f: x.f, self: true, other: false });
});

test("the 404 page runs under its CSP with no violations", async ({ page }) => {
  const violations: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy|Refused to (load|execute|apply|connect)/i.test(m.text())) violations.push(m.text());
  });
  await page.goto("/this-page-does-not-exist");
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  expect(violations).toEqual([]);
});

// 'strict-dynamic' trusts scripts created by already-trusted script, so test what the policy must still block:
// inline event handlers and a nonce-less <script> parsed from markup.
test("inline event handlers and a nonce-less parsed <script> are blocked by the CSP", async ({ page }) => {
  await page.goto("/");
  const ran = await page.evaluate(async () => {
    const w = window as unknown as { __h?: boolean; __p?: boolean };
    w.__h = false;
    w.__p = false;
    const b = document.createElement("button");
    b.setAttribute("onclick", "window.__h = true");
    document.body.appendChild(b);
    b.click();
    const f = document.createElement("iframe");
    f.srcdoc = "<script>parent.__p = true</script>";
    document.body.appendChild(f);
    await new Promise((r) => setTimeout(r, 300));
    return { handler: w.__h, parsed: w.__p };
  });
  expect(ran).toEqual({ handler: false, parsed: false });
});

test("the app cannot be framed (frame-ancestors 'none' + XFO DENY)", async ({ page }) => {
  await page.goto("/this-page-does-not-exist");
  const framed = await page.evaluate(async (src) => {
    const f = document.createElement("iframe");
    f.src = src;
    document.body.appendChild(f);
    await new Promise((r) => setTimeout(r, 1000));
    try {
      return f.contentDocument?.body?.innerText?.includes("Field Assist") ?? false;
    } catch {
      return false;
    }
  }, `${ORIGIN}/`);
  expect(framed).toBe(false);
});
