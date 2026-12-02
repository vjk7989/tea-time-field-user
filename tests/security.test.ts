import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { env } from "@/lib/env";
import { buildCsp, clientIp, csrfToken, log, newNonce, RateLimiter, verifyCsrf } from "@/lib/security";
import ErrorPage from "@/app/error";

const b64 = (n: number) => Buffer.alloc(n, 7).toString("base64");
const good = {
  SUPABASE_URL: "http://127.0.0.1:54329",
  SUPABASE_ANON_KEY: "anon",
  CSRF_SECRET: b64(48),
  FIELD_ASSIST_DATA_KEY: b64(32),
  FIELD_ASSIST_HASH_KEY: b64(48),
};

describe("env", () => {
  it("accepts a valid environment", () => expect(env(good).SUPABASE_URL).toBe(good.SUPABASE_URL));
  it("names the variable, never the value", () => {
    const bad = { ...good, FIELD_ASSIST_DATA_KEY: b64(31) };
    expect(() => env(bad)).toThrow("Missing or invalid env: FIELD_ASSIST_DATA_KEY");
    try {
      env(bad);
    } catch (e) {
      expect(String(e)).not.toContain(bad.FIELD_ASSIST_DATA_KEY);
    }
  });
  it("rejects a 33-byte data key and short secrets", () => {
    expect(() => env({ ...good, FIELD_ASSIST_DATA_KEY: b64(33) })).toThrow("FIELD_ASSIST_DATA_KEY");
    expect(() => env({ ...good, CSRF_SECRET: b64(31) })).toThrow("CSRF_SECRET");
    expect(() => env({ ...good, FIELD_ASSIST_HASH_KEY: b64(31) })).toThrow("FIELD_ASSIST_HASH_KEY");
  });
  it("treats empty and whitespace as missing", () => {
    expect(() => env({ ...good, SUPABASE_ANON_KEY: "   " })).toThrow("Missing or invalid env: SUPABASE_ANON_KEY");
    expect(() => env({ ...good, SUPABASE_URL: "" })).toThrow("SUPABASE_URL");
  });
  it("tolerates surrounding whitespace on a valid value and rejects non-base64", () => {
    expect(env({ ...good, FIELD_ASSIST_DATA_KEY: ` ${b64(32)}\n` }).FIELD_ASSIST_DATA_KEY).toBe(b64(32));
    expect(() => env({ ...good, CSRF_SECRET: "!".repeat(64) })).toThrow("CSRF_SECRET");
  });
  it("lists every bad variable", () => {
    expect(() => env({})).toThrow(/SUPABASE_URL.*SUPABASE_ANON_KEY.*CSRF_SECRET.*FIELD_ASSIST_DATA_KEY.*FIELD_ASSIST_HASH_KEY/);
  });
});

describe("PUBLIC_ORIGIN", () => {
  const prod = { ...good, NODE_ENV: "production" };
  it("is required in production, optional otherwise", () => {
    expect(() => env(prod)).toThrow("Missing or invalid env: PUBLIC_ORIGIN");
    expect(env(good).PUBLIC_ORIGIN).toBeUndefined();
    expect(env({ ...prod, PUBLIC_ORIGIN: "https://field.example.com" }).PUBLIC_ORIGIN).toBe("https://field.example.com");
    expect(() => env({ ...prod, PUBLIC_ORIGIN: "  " })).toThrow("PUBLIC_ORIGIN");
  });
  it("accepts only an https origin (http for localhost)", () => {
    for (const bad of ["https://a.com/", "https://a.com/x", "https://a.com?q=1", "https://u:p@a.com", "http://a.com", "ftp://a.com", "a.com", "https://a.com#x"]) {
      expect(() => env({ ...good, PUBLIC_ORIGIN: bad }), bad).toThrow("Missing or invalid env: PUBLIC_ORIGIN");
    }
    expect(env({ ...good, PUBLIC_ORIGIN: "http://localhost:3100" }).PUBLIC_ORIGIN).toBe("http://localhost:3100");
    expect(env({ ...good, PUBLIC_ORIGIN: "https://a.com:8443" }).PUBLIC_ORIGIN).toBe("https://a.com:8443");
  });
  it("does not echo the value", () => {
    expect(() => env({ ...good, PUBLIC_ORIGIN: "https://u:secretpw@a.com" })).not.toThrow(/secretpw/);
  });
});

describe("buildCsp", () => {
  const n = "AAAAAAAAAAAAAAAAAAAAAA==";
  it("is exactly the §2.5 field policy", () => {
    expect(buildCsp(n)).toBe(
      `default-src 'none'; script-src 'self' 'nonce-${n}' 'strict-dynamic'; style-src 'self' 'nonce-${n}'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; upgrade-insecure-requests`,
    );
  });
  it("adds unsafe-eval only in development", () => {
    expect(buildCsp(n)).not.toContain("unsafe-eval");
    expect(buildCsp(n, { dev: true })).toContain(`script-src 'self' 'nonce-${n}' 'strict-dynamic' 'unsafe-eval'`);
  });
  it("nonce is 128-bit base64 and fresh", () => {
    const a = newNonce();
    expect(Buffer.from(a, "base64")).toHaveLength(16);
    expect(newNonce()).not.toBe(a);
  });
});

describe("csrf", () => {
  beforeEach(() => {
    Object.assign(process.env, good);
  });
  const req = (init: { method?: string; origin?: string | null; token?: string }) => {
    const h = new Headers();
    if (init.origin !== null) h.set("origin", init.origin ?? "https://app.test");
    if (init.token) h.set("x-csrf-token", init.token);
    return new Request("https://app.test/api/ping", { method: init.method ?? "POST", headers: h });
  };
  it("accepts a valid token and origin", () => {
    expect(verifyCsrf(req({ token: csrfToken("s1") }), "s1")).toBe(true);
  });
  it("rejects missing token, other session, wrong or null origin, missing origin", () => {
    expect(verifyCsrf(req({}), "s1")).toBe(false);
    expect(verifyCsrf(req({ token: csrfToken("s2") }), "s1")).toBe(false);
    expect(verifyCsrf(req({ token: csrfToken("s1"), origin: "https://evil.test" }), "s1")).toBe(false);
    expect(verifyCsrf(req({ token: csrfToken("s1"), origin: "null" }), "s1")).toBe(false);
    expect(verifyCsrf(req({ token: csrfToken("s1"), origin: null }), "s1")).toBe(false);
    expect(verifyCsrf(req({ token: "short" }), "s1")).toBe(false);
  });
  it("compares Origin to PUBLIC_ORIGIN, not the internal request URL", () => {
    process.env.PUBLIC_ORIGIN = "https://field.example.com";
    try {
      const mk = (origin: string) =>
        new Request("http://10.0.0.5:8080/api/ping", { method: "POST", headers: { origin, "x-csrf-token": csrfToken("s1") } });
      expect(verifyCsrf(mk("https://field.example.com"), "s1")).toBe(true);
      expect(verifyCsrf(mk("http://10.0.0.5:8080"), "s1")).toBe(false);
      expect(verifyCsrf(mk("https://evil.test"), "s1")).toBe(false);
    } finally {
      delete process.env.PUBLIC_ORIGIN;
    }
  });
  it("skips HEAD and OPTIONS (and GET)", () => {
    for (const method of ["HEAD", "OPTIONS", "GET"]) expect(verifyCsrf(req({ method, origin: null }), "s1")).toBe(true);
  });
  it("token is base64url and deterministic", () => {
    expect(csrfToken("s1")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(csrfToken("s1")).toBe(csrfToken("s1"));
  });
});

describe("RateLimiter", () => {
  it("blocks past the limit and reports retryAfter in seconds", () => {
    const rl = new RateLimiter(2, 10_000);
    expect(rl.hit("a", 0).ok).toBe(true);
    expect(rl.hit("a", 1000).ok).toBe(true);
    expect(rl.hit("a", 2000)).toEqual({ ok: false, retryAfter: 8 });
    expect(rl.hit("b", 2000).ok).toBe(true);
  });
  it("slides: allows again once the oldest hit leaves the window", () => {
    const rl = new RateLimiter(1, 1000);
    expect(rl.hit("a", 0).ok).toBe(true);
    expect(rl.hit("a", 999).ok).toBe(false);
    expect(rl.hit("a", 1001).ok).toBe(true);
  });
  it("evicts above 10k keys", () => {
    const rl = new RateLimiter(1, 60_000);
    for (let i = 0; i < 10_001; i++) rl.hit(`k${i}`, 0);
    expect(rl.hit("k0", 1).ok).toBe(true); // evicted, so fresh
    expect(rl.hit("k10000", 1).ok).toBe(false); // newest kept
  });
  it("is consistent under concurrent calls", async () => {
    const rl = new RateLimiter(5, 60_000);
    const r = await Promise.all(Array.from({ length: 50 }, async () => rl.hit("x", 0)));
    expect(r.filter((x) => x.ok)).toHaveLength(5);
  });
});

describe("clientIp", () => {
  const ip = (v?: string) => clientIp(new Headers(v === undefined ? {} : { "x-forwarded-for": v }));
  it("returns the right-most entry", () => expect(ip("1.1.1.1, 2.2.2.2,3.3.3.3")).toBe("3.3.3.3"));
  it("ignores spaces and empty entries", () => {
    expect(ip(" 1.1.1.1 ,  , ")).toBe("1.1.1.1");
    expect(ip("1.1.1.1,,")).toBe("1.1.1.1");
  });
  it("is unknown when absent or blank", () => {
    expect(ip()).toBe("unknown");
    expect(ip(" , ")).toBe("unknown");
  });
});

describe("log", () => {
  it("drops non-allow-listed keys", () => {
    const w = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    log("info", "hello", { route: "/x", status: 200, phone: "9999999999", token: "t0k", password: "pw" });
    const out = String(w.mock.calls[0]![0]);
    w.mockRestore();
    expect(JSON.parse(out)).toEqual({ severity: "info", msg: "hello", route: "/x", status: 200 });
    for (const s of ["9999999999", "t0k", "pw"]) expect(out).not.toContain(s);
  });
});

describe("error page", () => {
  it("shows the digest only, no stack or message", () => {
    const e = Object.assign(new Error("secret internals"), { digest: "abc123" });
    const html = renderToStaticMarkup(createElement(ErrorPage, { error: e, reset: () => {} }));
    expect(html).toContain("abc123");
    expect(html).not.toContain("secret internals");
    expect(html).not.toMatch(/\bat \w+.*\(/);
  });
});
