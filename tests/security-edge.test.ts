// T1.12 edge cases (field security core): attacks on env/PUBLIC_ORIGIN (ADR-026), CSP/nonce, the middleware
// matcher, CSRF, the rate limiter, clientIp, log redaction, error pages, next.config headers, the bundle and
// the Playwright port harness. Companion to tests/security.test.ts.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
// Pass-through spy so we can prove the CSRF comparison goes through timingSafeEqual.
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, default: actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

import { timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { buildCsp, clientIp, csrfToken, log, newNonce, RateLimiter, verifyCsrf } from "@/lib/security";
import ErrorPage from "@/app/error";
import GlobalError from "@/app/global-error";
import NotFound from "@/app/not-found";
import { config as mwConfig } from "@/middleware";
import nextConfig from "@/next.config";

const ROOT = join(__dirname, "..");
const b64 = (n: number, fill = 7) => Buffer.alloc(n, fill).toString("base64");
const good = {
  SUPABASE_URL: "http://127.0.0.1:54329",
  SUPABASE_ANON_KEY: "anon",
  CSRF_SECRET: b64(48),
  FIELD_ASSIST_DATA_KEY: b64(32),
  FIELD_ASSIST_HASH_KEY: b64(48),
};
const REQUIRED = Object.keys(good) as (keyof typeof good)[];

const errOf = (fn: () => unknown): Error => {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a throw");
};

/** Parse a CSP header into directive -> sources. */
const parseCsp = (csp: string) =>
  new Map(
    csp
      .split(";")
      .map((p) => p.trim().split(/\s+/))
      .filter((p) => p[0])
      .map(([k, ...v]) => [k!, v] as const),
  );

// ------------------------------------------------------------------------------------------------ env §2.1
describe("env edge cases (§2.1)", () => {
  it("blank values (empty, space, tab, newline, CRLF) count as missing for every required var", () => {
    for (const k of REQUIRED) {
      for (const blank of ["", " ", "\t", "\n", " \r\n "]) {
        expect(() => env({ ...good, [k]: blank }), `${k}=${JSON.stringify(blank)}`).toThrow(`Missing or invalid env: ${k}`);
      }
    }
  });

  it("an absent (undefined) var is reported by name", () => {
    for (const k of REQUIRED) {
      const src: Record<string, string | undefined> = { ...good, [k]: undefined };
      expect(() => env(src), k).toThrow(`Missing or invalid env: ${k}`);
    }
  });

  it("the error names variables only: no value, no zod dump, no stack/cause carrying a value", () => {
    const bad = { ...good, SUPABASE_URL: "ftp://user:hunter2@evil.example/x", CSRF_SECRET: "c2hvcnQ=", PUBLIC_ORIGIN: "https://u:pw9@x.example/p" };
    const e = errOf(() => env(bad));
    expect(e.message).toBe("Missing or invalid env: SUPABASE_URL, CSRF_SECRET, PUBLIC_ORIGIN");
    const dump = `${e.message}\n${e.stack ?? ""}\n${JSON.stringify(e)}\n${String((e as { cause?: unknown }).cause ?? "")}`;
    for (const v of ["hunter2", "evil.example", "c2hvcnQ=", "pw9", "x.example", good.FIELD_ASSIST_DATA_KEY, good.FIELD_ASSIST_HASH_KEY]) {
      expect(dump, v).not.toContain(v);
    }
  });

  it("FIELD_ASSIST_DATA_KEY is exactly 32 bytes: 32 accepted; 0, 1, 31, 33, 48, 64 rejected", () => {
    expect(env({ ...good, FIELD_ASSIST_DATA_KEY: b64(32) }).FIELD_ASSIST_DATA_KEY).toBe(b64(32));
    for (const n of [1, 31, 33, 48, 64]) expect(() => env({ ...good, FIELD_ASSIST_DATA_KEY: b64(n) }), String(n)).toThrow("FIELD_ASSIST_DATA_KEY");
  });

  it("CSRF_SECRET and FIELD_ASSIST_HASH_KEY are >= 32 bytes: 32 accepted, 31 rejected", () => {
    for (const k of ["CSRF_SECRET", "FIELD_ASSIST_HASH_KEY"] as const) {
      expect(env({ ...good, [k]: b64(32) })[k]).toBe(b64(32));
      expect(() => env({ ...good, [k]: b64(31) }), k).toThrow(k);
    }
  });

  it("base64 keys: base64url alphabet, missing padding, embedded whitespace, over-padding and junk are rejected", () => {
    const std = Buffer.alloc(32, 0xfb).toString("base64"); // contains + and /
    const url = Buffer.alloc(32, 0xfb).toString("base64url"); // - and _, no padding
    expect(env({ ...good, FIELD_ASSIST_DATA_KEY: std }).FIELD_ASSIST_DATA_KEY).toBe(std);
    for (const v of [url, std.replace(/=+$/, ""), `${std.slice(0, 10)} ${std.slice(10)}`, `${std}===`, `${std}#`, "=".repeat(44), `${"A".repeat(43)}é`]) {
      expect(() => env({ ...good, FIELD_ASSIST_DATA_KEY: v }), v).toThrow("FIELD_ASSIST_DATA_KEY");
    }
  });

  it("SUPABASE_URL: only absolute http(s) URLs", () => {
    for (const v of ["proj.supabase.co", "//proj.supabase.co", "ftp://proj.supabase.co", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "ws://proj.supabase.co"]) {
      expect(() => env({ ...good, SUPABASE_URL: v }), v).toThrow("SUPABASE_URL");
    }
  });

  it("no service-role anything: a SUPABASE_SERVICE_ROLE_KEY in process env is neither required nor returned", () => {
    const out = env({ ...good, SUPABASE_SERVICE_ROLE_KEY: "service-SECRET" }) as Record<string, unknown>;
    expect(Object.keys(out).some((k) => /SERVICE/i.test(k))).toBe(false);
    expect(JSON.stringify(out)).not.toContain("service-SECRET");
    expect(readFileSync(join(ROOT, "lib/env.ts"), "utf8")).not.toMatch(/service.?role/i);
  });

  it("returns only the declared variables (no passthrough of unrelated process env)", () => {
    const out = env({ ...good, PATH: "/usr/bin", HOME: "/root", NODE_ENV: "test" });
    expect(Object.keys(out).sort()).toEqual([...REQUIRED, "PUBLIC_ORIGIN"].sort());
  });

  it("lib/env.ts starts with import \"server-only\"", () => {
    const first = readFileSync(join(ROOT, "lib/env.ts"), "utf8").split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith("//"));
    expect(first).toMatch(/^import\s+["']server-only["'];?$/);
  });
});

// ------------------------------------------------------------------------------------------------ PUBLIC_ORIGIN (ADR-026)
describe("PUBLIC_ORIGIN validation (ADR-026)", () => {
  const prod = { ...good, NODE_ENV: "production" };

  it.each([
    ["trailing slash", "https://field.example.com/"],
    ["path", "https://field.example.com/app"],
    ["query", "https://field.example.com?x=1"],
    ["empty query", "https://field.example.com?"],
    ["fragment", "https://field.example.com#a"],
    ["userinfo", "https://user:pw@field.example.com"],
    ["user only", "https://user@field.example.com"],
    ["http non-localhost", "http://field.example.com"],
    ["http IP non-loopback", "http://10.0.0.5:8080"],
    ["localhost look-alike", "http://localhost.evil.com"],
    ["localhost subdomain", "http://evil.localhost.example"],
    ["no scheme", "field.example.com"],
    ["protocol-relative", "//field.example.com"],
    ["ftp", "ftp://field.example.com"],
    ["javascript", "javascript:alert(1)"],
    ["literal null", "null"],
    ["uppercase host (not canonical)", "https://FIELD.example.com"],
    ["default port spelled out", "https://field.example.com:443"],
    ["two origins", "https://a.example.com https://b.example.com"],
    ["comma list", "https://a.example.com,https://b.example.com"],
  ])("rejects %s (%s)", (_n, v) => {
    expect(() => env({ ...good, PUBLIC_ORIGIN: v }), v).toThrow("Missing or invalid env: PUBLIC_ORIGIN");
    expect(() => env({ ...prod, PUBLIC_ORIGIN: v }), v).toThrow("PUBLIC_ORIGIN");
  });

  it.each([
    ["https", "https://field.example.com"],
    ["https with port", "https://field.example.com:8443"],
    ["http localhost (Playwright)", "http://localhost:3100"],
    ["http loopback IP", "http://127.0.0.1:3100"],
  ])("accepts %s (%s), also in production", (_n, v) => {
    expect(env({ ...good, PUBLIC_ORIGIN: v }).PUBLIC_ORIGIN).toBe(v);
    expect(env({ ...prod, PUBLIC_ORIGIN: v }).PUBLIC_ORIGIN).toBe(v);
  });

  it("surrounding whitespace is trimmed, the value is returned canonical", () => {
    expect(env({ ...good, PUBLIC_ORIGIN: "  https://field.example.com\n" }).PUBLIC_ORIGIN).toBe("https://field.example.com");
  });

  it("required in production: absent, empty and whitespace all fail naming PUBLIC_ORIGIN only", () => {
    for (const v of [undefined, "", "   ", "\t\n"]) {
      expect(errOf(() => env({ ...prod, PUBLIC_ORIGIN: v })).message, JSON.stringify(v)).toBe("Missing or invalid env: PUBLIC_ORIGIN");
    }
  });

  it("optional outside production: blank is treated as unset", () => {
    for (const nodeEnv of [undefined, "test", "development"]) {
      expect(env({ ...good, NODE_ENV: nodeEnv, PUBLIC_ORIGIN: "  " }).PUBLIC_ORIGIN).toBeUndefined();
    }
  });

  it("a bad PUBLIC_ORIGIN is listed together with other bad variables", () => {
    expect(errOf(() => env({ ...prod, CSRF_SECRET: "", PUBLIC_ORIGIN: "http://x.example" })).message).toBe("Missing or invalid env: CSRF_SECRET, PUBLIC_ORIGIN");
  });
});

// ------------------------------------------------------------------------------------------------ instrumentation
describe("instrumentation register() (§2.1 fail at startup)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });
  const stubGood = () => {
    for (const [k, v] of Object.entries(good)) vi.stubEnv(k, v);
    vi.stubEnv("PUBLIC_ORIGIN", "https://field.example.com");
  };

  it("throws naming FIELD_ASSIST_DATA_KEY (31 bytes) on the nodejs runtime, without the value", async () => {
    stubGood();
    vi.stubEnv("FIELD_ASSIST_DATA_KEY", b64(31, 0x41));
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    const { register } = await import("@/instrumentation");
    const p = register();
    await expect(p).rejects.toThrow("Missing or invalid env: FIELD_ASSIST_DATA_KEY");
    await p.catch((e: Error) => expect(e.message).not.toContain(b64(31, 0x41)));
  });

  it("throws in production when PUBLIC_ORIGIN is missing", async () => {
    stubGood();
    vi.stubEnv("PUBLIC_ORIGIN", "");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    const { register } = await import("@/instrumentation");
    await expect(register()).rejects.toThrow("Missing or invalid env: PUBLIC_ORIGIN");
  });

  it("passes with a valid env", async () => {
    stubGood();
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    const { register } = await import("@/instrumentation");
    await expect(register()).resolves.toBeUndefined();
  });
});

// ------------------------------------------------------------------------------------------------ CSP §2.5
describe("buildCsp / newNonce edge cases (§2.5 field)", () => {
  it("1000 nonces: all unique, base64, exactly 16 bytes (>= 128 bits)", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const n = newNonce();
      expect(n).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      expect(Buffer.from(n, "base64").length).toBeGreaterThanOrEqual(16);
      seen.add(n);
    }
    expect(seen.size).toBe(1000);
  });

  it("nonce bits look random, not a counter (byte coverage across 1000 nonces)", () => {
    const bytes = new Set<number>();
    for (let i = 0; i < 1000; i++) for (const b of Buffer.from(newNonce(), "base64")) bytes.add(b);
    expect(bytes.size).toBeGreaterThan(240);
  });

  it("production policy: exact field directives, nothing unsafe, no wildcard, no Supabase origin", () => {
    const csp = buildCsp("Tk9OQ0U=");
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval|unsafe-hashes|wasm-unsafe-eval|\*|https?:\/\//);
    const d = parseCsp(csp);
    expect([...d.keys()]).toEqual([
      "default-src", "script-src", "style-src", "img-src", "media-src", "font-src", "connect-src",
      "manifest-src", "form-action", "frame-ancestors", "base-uri", "object-src", "upgrade-insecure-requests",
    ]);
    expect(d.get("default-src")).toEqual(["'none'"]);
    expect(d.get("script-src")).toEqual(["'self'", "'nonce-Tk9OQ0U='", "'strict-dynamic'"]);
    expect(d.get("style-src")).toEqual(["'self'", "'nonce-Tk9OQ0U='"]);
    expect(d.get("img-src")).toEqual(["'self'", "blob:", "data:"]);
    expect(d.get("media-src")).toEqual(["'self'", "blob:"]);
    expect(d.get("connect-src")).toEqual(["'self'"]); // the field browser never talks to Supabase
    expect(d.get("frame-ancestors")).toEqual(["'none'"]);
    expect(d.get("base-uri")).toEqual(["'none'"]);
    expect(d.get("object-src")).toEqual(["'none'"]);
    expect(d.get("form-action")).toEqual(["'self'"]);
    expect(d.get("upgrade-insecure-requests")).toEqual([]);
  });

  it("dev adds unsafe-eval to script-src only, never unsafe-inline; dev:false equals the default", () => {
    const d = parseCsp(buildCsp("Tk9OQ0U=", { dev: true }));
    expect([...d.entries()].filter(([, v]) => v.includes("'unsafe-eval'")).map(([k]) => k)).toEqual(["script-src"]);
    expect([...d.values()].flat()).not.toContain("'unsafe-inline'");
    expect(buildCsp("x", { dev: false })).toBe(buildCsp("x"));
  });

  it("no duplicate directives", () => {
    const names = buildCsp("x").split(";").map((p) => p.trim().split(/\s+/)[0]);
    expect(new Set(names).size).toBe(names.length);
  });
});

// ------------------------------------------------------------------------------------------------ middleware §2.3/§2.5
describe("middleware CSP + x-nonce (§2.5)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function load(nodeEnv = "production") {
    vi.resetModules();
    for (const [k, v] of Object.entries(good)) vi.stubEnv(k, v);
    vi.stubEnv("NODE_ENV", nodeEnv);
    vi.stubEnv("PUBLIC_ORIGIN", "https://field.test"); // the auth middleware reads env()
    const { middleware } = await import("@/middleware");
    const { NextRequest } = await import("next/server");
    return (path = "/login", headers: Record<string, string> = {}) => middleware(new NextRequest(`https://field.test${path}`, { headers }));
  }

  it("1000 requests: fresh 128-bit nonce per response, never reused, x-nonce request header matches the CSP", async () => {
    const run = await load();
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const res = await run();
      const csp = res.headers.get("content-security-policy") ?? "";
      const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
      expect(nonce).toBeTruthy();
      expect(Buffer.from(nonce!, "base64")).toHaveLength(16);
      expect(csp.match(/'nonce-([^']+)'/g)!.every((m) => m === `'nonce-${nonce}'`)).toBe(true); // script + style share it
      expect(res.headers.get("x-middleware-request-x-nonce")).toBe(nonce);
      expect(seen.has(nonce!)).toBe(false);
      seen.add(nonce!);
    }
  });

  it("the CSP is exactly buildCsp(nonce) and never contains the Supabase origin", async () => {
    const res = await (await load())();
    const csp = res.headers.get("content-security-policy")!;
    const nonce = /'nonce-([^']+)'/.exec(csp)![1]!;
    expect(csp).toBe(buildCsp(nonce));
    expect(csp).not.toContain("127.0.0.1");
    expect(csp).not.toContain("54329");
  });

  it("the nonce is not exposed as a response header", async () => {
    expect((await (await load())()).headers.get("x-nonce")).toBeNull();
  });

  it("a client-supplied x-nonce / CSP request header cannot pin the nonce", async () => {
    const res = await (await load())("/login", { "x-nonce": "AAAAAAAAAAAAAAAAAAAAAA==", "content-security-policy": "script-src *" });
    expect(res.headers.get("x-middleware-request-x-nonce")).not.toBe("AAAAAAAAAAAAAAAAAAAAAA==");
    expect(res.headers.get("content-security-policy")).not.toContain("AAAAAAAAAAAAAAAAAAAAAA==");
    expect(res.headers.get("x-middleware-request-content-security-policy")).not.toContain("script-src *");
  });

  it("NODE_ENV production and test: no unsafe-eval; development: unsafe-eval", async () => {
    expect((await (await load("production"))()).headers.get("content-security-policy")).not.toContain("unsafe-eval");
    expect((await (await load("test"))()).headers.get("content-security-policy")).not.toContain("unsafe-eval");
    expect((await (await load("development"))()).headers.get("content-security-policy")).toContain("'unsafe-eval'");
  });
});

// ------------------------------------------------------------------------------------------------ middleware matcher §2.3
describe("middleware matcher exclusions are anchored (§2.3)", () => {
  // Next compiles each matcher as an anchored path regexp; the custom group is plain JS regex syntax.
  const matchers = (Array.isArray(mwConfig.matcher) ? mwConfig.matcher : [mwConfig.matcher]) as string[];
  const runs = (p: string) => matchers.some((m) => new RegExp(`^${m}$`).test(p));

  it.each(["/_next/static/chunks/app.js", "/_next/image", "/favicon.ico", "/icons/icon-192.png", "/manifest.webmanifest", "/fonts/poppins.woff2"])(
    "real asset path %s is excluded",
    (p) => expect(runs(p)).toBe(false),
  );

  it.each(["/", "/login", "/today", "/iconsx", "/icons-and-more", "/fonts-and-more", "/fontsx", "/favicons-x", "/faviconx", "/_next/staticx", "/_next/imagex", "/_next/static-evil"])(
    "page path %s still runs the middleware (gets CSP)",
    (p) => expect(runs(p)).toBe(true),
  );
});

// ------------------------------------------------------------------------------------------------ next.config headers §2.5
describe("next.config.ts static headers (§2.5 field)", () => {
  type Rule = { source: string; headers: { key: string; value: string }[] };
  const rules = async () => (await nextConfig.headers!()) as Rule[];
  const header = (rs: Rule[], key: string) => rs.flatMap((r) => r.headers.filter((h) => h.key.toLowerCase() === key.toLowerCase()).map((h) => ({ source: r.source, value: h.value })));

  it("Permissions-Policy is exactly camera/microphone/geolocation=(self) on every path", async () => {
    const pp = header(await rules(), "Permissions-Policy");
    expect(pp).toEqual([{ source: "/:path*", value: "camera=(self), microphone=(self), geolocation=(self)" }]);
    expect(pp[0]!.value).not.toMatch(/\*/);
  });

  it("Referrer-Policy same-origin, X-Frame-Options DENY, nosniff, COOP, HSTS 1y+subdomains; poweredByHeader off", async () => {
    const rs = await rules();
    const v = (k: string) => header(rs, k).map((h) => h.value);
    expect(v("Referrer-Policy")).toEqual(["same-origin"]);
    expect(v("X-Frame-Options")).toEqual(["DENY"]);
    expect(v("X-Content-Type-Options")).toEqual(["nosniff"]);
    expect(v("Cross-Origin-Opener-Policy")).toEqual(["same-origin"]);
    expect(v("Strict-Transport-Security")).toEqual(["max-age=31536000; includeSubDomains"]);
    expect(nextConfig.poweredByHeader).toBe(false);
    expect(nextConfig.images?.remotePatterns ?? []).toEqual([]);
  });

  it("no-store applies to look-alike paths (/iconsx, /_next/staticx) but not to /_next/static/ or /icons/", async () => {
    const [cc] = header(await rules(), "Cache-Control");
    expect(cc!.value).toBe("no-store");
    const re = new RegExp(`^${cc!.source}$`);
    for (const p of ["/", "/iconsx", "/icons-x", "/_next/staticx", "/fonts/a.woff2", "/favicon.ico"]) expect(re.test(p), p).toBe(true);
    for (const p of ["/_next/static/chunks/a.js", "/icons/a.png", "/icons"]) expect(re.test(p), p).toBe(false);
  });

  it("serverActions.allowedOrigins stays unset (§2.4)", () => {
    expect((nextConfig.experimental?.serverActions as { allowedOrigins?: unknown } | undefined)?.allowedOrigins).toBeUndefined();
  });
});

// ------------------------------------------------------------------------------------------------ CSRF §2.4 + ADR-026
describe("verifyCsrf edge cases (§2.4, ADR-026)", () => {
  const PUB = "https://field.example.com";
  beforeEach(() => {
    for (const [k, v] of Object.entries(good)) vi.stubEnv(k, v);
    vi.stubEnv("PUBLIC_ORIGIN", PUB);
    vi.mocked(timingSafeEqual).mockClear();
  });
  afterEach(() => vi.unstubAllEnvs());

  // The app sees its internal Cloud Run URL; the browser's Origin is the public one.
  const req = (h: Record<string, string>, method = "POST", url = "http://10.0.0.5:8080/api/ping") => new Request(url, { method, headers: h });
  const ok = (sid = "s1") => ({ origin: PUB, "x-csrf-token": csrfToken(sid) });

  it("baseline: valid token + Origin == PUBLIC_ORIGIN passes, via crypto.timingSafeEqual", () => {
    expect(verifyCsrf(req(ok()), "s1")).toBe(true);
    expect(timingSafeEqual).toHaveBeenCalled();
  });

  it("missing token header, empty token header, empty sessionId, empty Origin → false", () => {
    expect(verifyCsrf(req({ origin: PUB }), "s1")).toBe(false);
    expect(verifyCsrf(req({ ...ok(), "x-csrf-token": "" }), "s1")).toBe(false);
    expect(verifyCsrf(req({ origin: PUB, "x-csrf-token": csrfToken("") }), "")).toBe(false);
    expect(verifyCsrf(req({ ...ok(), origin: "" }), "s1")).toBe(false);
  });

  it("wrong tokens of the right length go through the timing-safe path (flipped char, other session, rotated secret)", () => {
    const t = csrfToken("s1");
    const flipped = (t[0] === "A" ? "B" : "A") + t.slice(1);
    vi.mocked(timingSafeEqual).mockClear();
    expect(verifyCsrf(req({ ...ok(), "x-csrf-token": flipped }), "s1")).toBe(false);
    expect(timingSafeEqual).toHaveBeenCalledTimes(1);
    expect(verifyCsrf(req({ ...ok(), "x-csrf-token": csrfToken("s2") }), "s1")).toBe(false);
    vi.stubEnv("CSRF_SECRET", b64(48, 9));
    expect(verifyCsrf(req({ ...ok(), "x-csrf-token": t }), "s1")).toBe(false); // minted under the old secret
  });

  it("the token is bound to the session: near-identical session ids give different tokens", () => {
    const ids = ["s1", "s1 ", "S1", "s10", "s1\u0000", "s"];
    expect(new Set(ids.map(csrfToken)).size).toBe(ids.length);
  });

  it("over-long, multi-byte, padded or truncated tokens are rejected without throwing", () => {
    const t = csrfToken("s1");
    for (const bad of [`${t}=`, `${t}A`, t.slice(0, -1), "é".repeat(43), `${"é".repeat(21)}a`, `${t.slice(0, 41)}é`, "A".repeat(10_000)]) {
      expect(() => verifyCsrf(req({ ...ok(), "x-csrf-token": bad }), "s1"), bad.slice(0, 50)).not.toThrow();
      expect(verifyCsrf(req({ ...ok(), "x-csrf-token": bad }), "s1"), bad.slice(0, 50)).toBe(false);
    }
  });

  it.each([
    ["other site", "https://evil.test"],
    ["internal request origin", "http://10.0.0.5:8080"],
    ["scheme mismatch", "http://field.example.com"],
    ["port mismatch", "https://field.example.com:8443"],
    ["default port spelled out", "https://field.example.com:443"],
    ["uppercase host", "https://FIELD.example.com"],
    ["uppercase scheme", "HTTPS://field.example.com"],
    ["subdomain", "https://x.field.example.com"],
    ["suffix attack", "https://field.example.com.evil.test"],
    ["trailing slash", "https://field.example.com/"],
    ["with path", "https://field.example.com/api/ping"],
    ["null", "null"],
    ["NULL upper", "NULL"],
    ["two origins", "https://field.example.com https://evil.test"],
  ])("Origin %s (%s) → false", (_n, origin) => {
    expect(verifyCsrf(req({ ...ok(), origin }), "s1")).toBe(false);
  });

  it("Origin equal to the request URL but not PUBLIC_ORIGIN → false (ADR-026)", () => {
    expect(verifyCsrf(req({ ...ok(), origin: "https://app.test" }, "POST", "https://app.test/api/ping"), "s1")).toBe(false);
  });

  it("unsafe methods in any case are checked (post, PUT, PATCH, DELETE, custom)", () => {
    for (const m of ["post", "PUT", "PATCH", "DELETE", "PROPFIND"]) {
      expect(verifyCsrf(req({ origin: PUB }, m), "s1"), m).toBe(false);
    }
  });

  it("Sec-Fetch-Site cross-site with no Origin → false", () => {
    expect(verifyCsrf(req({ "x-csrf-token": csrfToken("s1"), "sec-fetch-site": "cross-site" }), "s1")).toBe(false);
  });

  it("Sec-Fetch-Site cross-site is rejected even when Origin and token look right", () => {
    expect(verifyCsrf(req({ ...ok(), "sec-fetch-site": "cross-site" }), "s1")).toBe(false);
  });

  it("without PUBLIC_ORIGIN (non-production) it falls back to the request origin exactly", () => {
    vi.stubEnv("PUBLIC_ORIGIN", "");
    const url = "http://localhost:3100/api/ping";
    expect(verifyCsrf(req({ origin: "http://localhost:3100", "x-csrf-token": csrfToken("s1") }, "POST", url), "s1")).toBe(true);
    expect(verifyCsrf(req({ origin: "http://localhost:3101", "x-csrf-token": csrfToken("s1") }, "POST", url), "s1")).toBe(false);
  });

  it("fails closed when the env is broken (never returns true)", () => {
    vi.stubEnv("PUBLIC_ORIGIN", "https://field.example.com/path");
    let r: boolean | "threw" = "threw";
    try {
      r = verifyCsrf(req(ok()), "s1");
    } catch {
      r = "threw";
    }
    expect(r).not.toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------ RateLimiter §2.7
describe("RateLimiter edge cases (§2.7)", () => {
  it("window boundary: a hit exactly windowMs old has left the window, one ms younger has not", () => {
    const a = new RateLimiter(1, 1000);
    a.hit("k", 0);
    expect(a.hit("k", 999).ok).toBe(false);
    const b = new RateLimiter(1, 1000);
    b.hit("k", 0);
    expect(b.hit("k", 1000).ok).toBe(true);
  });

  it("limit boundary: limit-th hit allowed, limit+1-th blocked (/api/ping 6/min)", () => {
    const rl = new RateLimiter(6, 60_000);
    for (let i = 0; i < 6; i++) expect(rl.hit("u", i).ok, `hit ${i + 1}`).toBe(true);
    expect(rl.hit("u", 6).ok).toBe(false);
  });

  it("retryAfter counts down to the oldest hit's expiry, is >= 1 s and never above the window", () => {
    const rl = new RateLimiter(1, 600_000);
    rl.hit("k", 0);
    expect(rl.hit("k", 1).retryAfter).toBe(600);
    expect(rl.hit("k", 599_001).retryAfter).toBe(1);
    expect(rl.hit("k", 599_999).retryAfter).toBe(1);
  });

  it("blocked attempts are not recorded (a blocked flood does not extend the lockout)", () => {
    const rl = new RateLimiter(2, 1000);
    rl.hit("k", 0);
    rl.hit("k", 10);
    for (let t = 20; t < 1000; t += 10) expect(rl.hit("k", t).ok).toBe(false);
    expect(rl.hit("k", 1001).ok).toBe(true);
  });

  it("per-key isolation, including keys differing only by case or whitespace, and prototype-like keys", () => {
    const rl = new RateLimiter(1, 60_000);
    for (const k of ["user", "User", "user ", "", "user\u0000", "__proto__", "constructor"]) expect(rl.hit(k, 0).ok, JSON.stringify(k)).toBe(true);
    expect(rl.hit("user", 1).ok).toBe(false);
    expect(rl.hit("__proto__", 1).ok).toBe(false);
  });

  it("memory cap: never more than maxKeys; evicts the least recently used, not a recently blocked key", () => {
    const rl = new RateLimiter(1, 60_000, 3);
    rl.hit("a", 0);
    rl.hit("b", 0);
    rl.hit("c", 0);
    expect(rl.hit("a", 1).ok).toBe(false); // touch a -> most recent
    rl.hit("d", 2); // evicts b
    expect((rl as unknown as { hits: Map<string, unknown> }).hits.size).toBe(3);
    expect(rl.hit("a", 3).ok).toBe(false);
    expect(rl.hit("b", 3).ok).toBe(true);
  });

  it("default cap is 10 000 keys exactly: 10 000 kept, the 10 001st evicts one", () => {
    const rl = new RateLimiter(1, 60_000);
    for (let i = 0; i < 10_000; i++) rl.hit(`k${i}`, 0);
    const hits = (rl as unknown as { hits: Map<string, unknown> }).hits;
    expect(hits.size).toBe(10_000);
    expect(rl.hit("k0", 1).ok).toBe(false);
    rl.hit("k-new", 2);
    expect(hits.size).toBe(10_000);
    expect(rl.hit("k1", 3).ok).toBe(true);
  });

  it("clock going backwards: does not throw and still enforces the limit", () => {
    const rl = new RateLimiter(2, 10_000);
    rl.hit("k", 50_000);
    rl.hit("k", 50_001);
    const r = rl.hit("k", 1_000);
    expect(r.ok).toBe(false);
    expect(Number.isFinite(r.retryAfter)).toBe(true);
    expect(r.retryAfter).toBeGreaterThanOrEqual(1);
  });

  it("clock going backwards: retryAfter never exceeds the window length", () => {
    const rl = new RateLimiter(1, 10_000);
    rl.hit("k", 1_000_000); // recorded with a clock 1000 s ahead
    const r = rl.hit("k", 0); // NTP step back
    expect(r.ok).toBe(false);
    expect(r.retryAfter).toBeLessThanOrEqual(10);
  });

  it("clock going backwards: a key is not locked out for longer than the window", () => {
    const rl = new RateLimiter(1, 10_000);
    rl.hit("k", 1_000_000);
    expect(rl.hit("k", 20_001).ok).toBe(true);
  });

  it("concurrent bursts on many keys: exactly limit allowed per key", async () => {
    const rl = new RateLimiter(3, 60_000);
    const keys = ["a", "b", "c", "d"];
    const r = await Promise.all(Array.from({ length: 80 }, async (_, i) => ({ k: keys[i % 4]!, ok: rl.hit(keys[i % 4]!, 0).ok })));
    for (const k of keys) expect(r.filter((x) => x.k === k && x.ok)).toHaveLength(3);
  });
});

// ------------------------------------------------------------------------------------------------ clientIp §2.7 N-14
describe("clientIp edge cases (§2.7, N-14: right-most XFF, Cloud Run appends the real peer)", () => {
  const ip = (v: string) => clientIp(new Headers({ "x-forwarded-for": v }));

  it("a client-spoofed left part cannot change the key", () => {
    expect(ip("6.6.6.6, 203.0.113.9")).toBe("203.0.113.9");
    expect(ip("203.0.113.9, 6.6.6.6, 1.2.3.4, 203.0.113.9")).toBe("203.0.113.9");
    expect(ip("unknown, 203.0.113.9")).toBe("203.0.113.9");
  });

  it("malformed left entries (garbage, injection, empty) do not affect the result", () => {
    expect(ip("<script>, ;DROP TABLE, , 203.0.113.9")).toBe("203.0.113.9");
    expect(ip("not-an-ip,203.0.113.9")).toBe("203.0.113.9");
  });

  it("IPv6 and bracketed/ported forms are returned verbatim", () => {
    expect(ip("1.1.1.1, 2001:db8::1")).toBe("2001:db8::1");
    expect(ip("[2001:db8::1]:443")).toBe("[2001:db8::1]:443");
  });

  it("tabs and odd whitespace around entries are trimmed; the result never contains a comma or whitespace", () => {
    expect(ip("1.1.1.1,\t2.2.2.2\t")).toBe("2.2.2.2");
    for (const v of [" a , b ", "a,\tb", "x ,", "  ,  y"]) expect(ip(v)).not.toMatch(/[,\s]/);
  });

  it("only-commas or whitespace-only header is unknown", () => {
    expect(ip(",,,")).toBe("unknown");
    expect(ip("\t")).toBe("unknown");
    expect(ip("")).toBe("unknown");
  });

  it("only XFF is trusted (X-Real-IP / Forwarded / CF-Connecting-IP ignored)", () => {
    const h = new Headers({ "x-real-ip": "6.6.6.6", forwarded: "for=6.6.6.6", "cf-connecting-ip": "6.6.6.6" });
    expect(clientIp(h)).toBe("unknown");
  });

  it("a very long spoofed header is handled and still returns the right-most entry", () => {
    expect(ip(`${"9.9.9.9,".repeat(5000)}203.0.113.9`)).toBe("203.0.113.9");
  });
});

// ------------------------------------------------------------------------------------------------ log §2.6
describe("log edge cases (§2.6)", () => {
  const capture = (fn: () => void) => {
    const w = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      fn();
      return w.mock.calls.map((c) => String(c[0]));
    } finally {
      w.mockRestore();
    }
  };

  it("drops cookie, authorization, headers, email, input, sessionId, apikey, nested objects and case variants", () => {
    const [out] = capture(() =>
      log("warn", "m", {
        cookie: "__Host-ff-auth=abc",
        authorization: "Bearer eyJhbGciOi",
        Authorization: "Bearer eyJhbGciOi",
        headers: { cookie: "x" },
        email: "a@b.co",
        input: { phone: "9876543210" },
        sessionId: "sess-1",
        apikey: "anon",
        Route: "/caps",
        ROUTE: "/caps",
      }),
    );
    expect(JSON.parse(out!)).toEqual({ severity: "warn", msg: "m" });
  });

  it("keeps all six allow-listed keys with plain values unchanged", () => {
    const [out] = capture(() => log("info", "ok", { reqId: "r-1", route: "/visits/new", action: "save", status: 200, ms: 12, code: "not_found" }));
    expect(JSON.parse(out!)).toEqual({ severity: "info", msg: "ok", reqId: "r-1", route: "/visits/new", action: "save", status: 200, ms: 12, code: "not_found" });
  });

  it("writes exactly one newline-terminated JSON line even when msg contains newlines (no log injection)", () => {
    const out = capture(() => log("info", 'a\n{"severity":"error","msg":"forged"}', { route: "/x\n/y" }));
    expect(out).toHaveLength(1);
    expect(out[0]!.endsWith("\n")).toBe(true);
    expect(out[0]!.slice(0, -1)).not.toContain("\n");
    expect(JSON.parse(out[0]!).severity).toBe("info");
  });

  it("a field cannot override severity or msg", () => {
    const [out] = capture(() => log("info", "real", { severity: "error", msg: "fake" } as Record<string, unknown>));
    expect(JSON.parse(out!)).toEqual({ severity: "info", msg: "real" });
  });

  it("allow-listed fields carrying tokens, Authorization, cookies, phone numbers or emails are redacted", () => {
    const [out] = capture(() =>
      log("error", "fail", {
        route: "/today?phone=9876543210&email=alice@example.com",
        code: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig",
        action: "__Host-ff-auth=base64-eyJhY2Nlc3M",
        reqId: "Authorization: Basic dXNlcjpwYXNzd29yZA==",
      }),
    );
    for (const s of ["9876543210", "alice@example.com", "eyJhbGciOiJIUzI1NiJ9", "eyJhY2Nlc3M", "dXNlcjpwYXNzd29yZA=="]) expect(out, s).not.toContain(s);
  });

  it("msg carrying a phone number, email, bearer token or cookie is redacted", () => {
    const [out] = capture(() =>
      log("error", "lookup failed for +91 98765 43210 / bob@example.com, Bearer eyJhbGciOiJIUzI1NiJ9.x.y, cookie __Host-ff-auth=c2VjcmV0", {}),
    );
    expect(out).not.toMatch(/98765\s?43210/);
    for (const s of ["bob@example.com", "eyJhbGciOiJIUzI1NiJ9", "c2VjcmV0"]) expect(out, s).not.toContain(s);
  });

  it("never throws on unserialisable allow-listed values (BigInt, circular)", () => {
    const circ: Record<string, unknown> = {};
    circ.self = circ;
    capture(() => {
      expect(() => log("error", "x", { code: 10n })).not.toThrow();
      expect(() => log("error", "x", { code: circ })).not.toThrow();
    });
  });
});

// ------------------------------------------------------------------------------------------------ error pages §2.6
describe("error pages (§2.6, T1.12 AC8)", () => {
  const boom = () => {
    const e = new Error("db password=hunter2 at row 5");
    e.stack = "Error: db password=hunter2\n    at secretFn (G:\\srv\\app\\lib\\secret.ts:10:5)";
    return Object.assign(e, { digest: "DIGEST-1" });
  };

  it("app/error.tsx: digest shown; message, stack, Windows file path and error name absent", () => {
    const html = renderToStaticMarkup(createElement(ErrorPage, { error: boom(), reset: () => {} }));
    expect(html).toContain("DIGEST-1");
    for (const s of ["hunter2", "secretFn", "G:\\", "secret.ts", "Error:"]) expect(html, s).not.toContain(s);
  });

  it("app/error.tsx without a digest shows no 'Reference', 'undefined' or message", () => {
    const html = renderToStaticMarkup(createElement(ErrorPage, { error: new Error("x-secret"), reset: () => {} }));
    expect(html).not.toMatch(/Reference|undefined|null|x-secret/);
  });

  it("app/error.tsx escapes a hostile digest (no HTML injection)", () => {
    const e = Object.assign(new Error("m"), { digest: "<img src=x onerror=alert(1)>" });
    expect(renderToStaticMarkup(createElement(ErrorPage, { error: e, reset: () => {} }))).not.toContain("<img");
  });

  it("app/global-error.tsx: own <html lang>, digest only, no message/stack, no inline script/style", () => {
    const html = renderToStaticMarkup(createElement(GlobalError, { error: boom(), reset: () => {} }));
    expect(html).toMatch(/^<html lang="en">/);
    expect(html).toContain("DIGEST-1");
    for (const s of ["hunter2", "secretFn", "secret.ts"]) expect(html, s).not.toContain(s);
    expect(html).not.toMatch(/<script|<style|style=/);
  });

  it("app/global-error.tsx without a digest shows no 'Reference' or 'undefined'", () => {
    const html = renderToStaticMarkup(createElement(GlobalError, { error: new Error("x-secret"), reset: () => {} }));
    expect(html).not.toMatch(/Reference|undefined|x-secret/);
  });

  it("app/not-found.tsx: generic text, no inline script/style", () => {
    const html = renderToStaticMarkup(createElement(NotFound));
    expect(html).toContain("Page not found");
    expect(html).not.toMatch(/<script|<style|style=/);
  });

  it("each error page is at most 20 lines, has no style prop, dangerouslySetInnerHTML or error.message/stack", () => {
    for (const f of ["app/error.tsx", "app/global-error.tsx", "app/not-found.tsx"]) {
      const src = readFileSync(join(ROOT, f), "utf8");
      expect(src.trimEnd().split(/\r?\n/).length, f).toBeLessThanOrEqual(20);
      expect(src, f).not.toMatch(/dangerouslySetInnerHTML|style=\{|error\.(message|stack)|console\./);
    }
  });
});

// ------------------------------------------------------------------------------------------------ bundle §2.1
function walk(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

describe("bundle (§2.1, T1.12 AC7) after `pnpm build`", () => {
  const staticDir = join(ROOT, ".next", "static");
  const built = existsSync(staticDir);
  const NAMES = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "CSRF_SECRET", "FIELD_ASSIST_DATA_KEY", "FIELD_ASSIST_HASH_KEY", "PUBLIC_ORIGIN", "SUPABASE_SERVICE_ROLE_KEY", "COOKIE_KEY"];
  const clientFiles = () => {
    const files = walk(staticDir);
    const app = join(ROOT, ".next", "server", "app");
    if (existsSync(app)) files.push(...walk(app).filter((f) => /\.(html|rsc|body|meta)$/.test(f)));
    return files;
  };

  it.skipIf(!built)("no env name (incl. PUBLIC_ORIGIN, service role, COOKIE_KEY) in client chunks or prerendered output", () => {
    for (const f of clientFiles()) {
      const text = readFileSync(f, "latin1");
      for (const n of NAMES) expect(text.includes(n), `${n} in ${f}`).toBe(false);
    }
  });

  it.skipIf(!built)("server-only modules did not leak into client chunks (env/security internals, node:crypto use)", () => {
    for (const f of walk(staticDir).filter((p) => p.endsWith(".js"))) {
      const text = readFileSync(f, "latin1");
      for (const s of ["Missing or invalid env", "createHmac", "timingSafeEqual", "x-forwarded-for"]) expect(text.includes(s), `${s} in ${f}`).toBe(false);
    }
  });

  it.skipIf(!built)("no canary anon key or configured data key value in client chunks", () => {
    for (const f of walk(staticDir).filter((p) => p.endsWith(".js"))) {
      const text = readFileSync(f, "latin1");
      expect(text.includes("canary-anon-key"), f).toBe(false);
      const val = process.env.FIELD_ASSIST_DATA_KEY;
      if (val && val.length >= 8) expect(text.includes(val), f).toBe(false);
    }
  });

  it("source never references process.env from a client component", () => {
    const src = ["app", "components"].flatMap((p) => (existsSync(join(ROOT, p)) ? walk(join(ROOT, p)) : [])).filter((f) => /\.(ts|tsx)$/.test(f));
    for (const f of src) {
      const text = readFileSync(f, "utf8");
      if (/^\s*["']use client["']/.test(text)) expect(text, f).not.toMatch(/process\.env/);
    }
  });
});

// ------------------------------------------------------------------------------------------------ harness ports (ADR-026)
describe("Playwright harness ports (ADR-026)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  type Server = { command?: string; url?: string; env?: Record<string, string>; reuseExistingServer?: boolean };
  async function cfg() {
    vi.resetModules();
    const c = (await import("../playwright.config.ts")).default;
    const servers = (Array.isArray(c.webServer) ? c.webServer : [c.webServer]) as Server[];
    return { c, fake: servers.find((s) => /fake-supabase/.test(s.command ?? ""))!, app: servers.find((s) => /pnpm/.test(s.command ?? ""))! };
  }

  it("defaults are 3100 / 54329; PUBLIC_ORIGIN equals baseURL", async () => {
    vi.stubEnv("E2E_APP_PORT", "");
    vi.stubEnv("E2E_FAKE_PORT", "");
    const { c, fake, app } = await cfg();
    expect(c.use?.baseURL).toBe("http://localhost:3100");
    expect(app.env?.PUBLIC_ORIGIN).toBe(c.use?.baseURL);
    expect(app.command).toContain("-p 3100");
    expect(fake.url).toContain(":54329/");
    expect(app.env?.SUPABASE_URL).toContain(":54329");
  });

  it("E2E_APP_PORT / E2E_FAKE_PORT move every URL, command and env together", async () => {
    vi.stubEnv("E2E_APP_PORT", "3917");
    vi.stubEnv("E2E_FAKE_PORT", "54917");
    const { c, fake, app } = await cfg();
    expect(c.use?.baseURL).toBe("http://localhost:3917");
    expect(app.url).toBe("http://localhost:3917");
    expect(app.env?.PUBLIC_ORIGIN).toBe("http://localhost:3917");
    expect(app.command).toContain("-p 3917");
    expect(app.command).not.toContain("3100");
    expect(fake.url).toContain(":54917/");
    expect(app.env?.SUPABASE_URL).toBe("http://127.0.0.1:54917");
  });

  it("never reuses an existing server (would test another checkout's app)", async () => {
    const { fake, app } = await cfg();
    expect(fake.reuseExistingServer).toBe(false);
    expect(app.reuseExistingServer).toBe(false);
  });

  it("the canary env given to the app passes lib/env validation in production", async () => {
    const { app } = await cfg();
    expect(() => env({ ...app.env, NODE_ENV: "production" })).not.toThrow();
  });

  it("e2e helpers and the fake server read E2E_FAKE_PORT instead of a hard-coded port", () => {
    expect(readFileSync(join(ROOT, "e2e/helpers.ts"), "utf8")).toMatch(/process\.env\.E2E_FAKE_PORT/);
    expect(readFileSync(join(ROOT, "tests/fake-supabase/server.ts"), "utf8")).toMatch(/process\.env\.E2E_FAKE_PORT/);
  });
});
