// Android tracker site pieces: env validation, assetlinks route, safeNext for the pairing link.
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: vi.fn(), cookies: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createSupabase: vi.fn() }));

const { env } = await import("@/lib/env");
const { safeNext } = await import("@/lib/auth");

const FP = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0").toUpperCase()).join(":");
const base = {
  SUPABASE_URL: "http://127.0.0.1:54329",
  SUPABASE_ANON_KEY: "k",
  CSRF_SECRET: Buffer.alloc(32, 1).toString("base64"),
  FIELD_ASSIST_DATA_KEY: Buffer.alloc(32, 2).toString("base64"),
  FIELD_ASSIST_HASH_KEY: Buffer.alloc(32, 3).toString("base64"),
};

describe("env: Android variables", () => {
  it("are optional, blank means unset", () => {
    expect(env(base).ANDROID_PACKAGE_NAME).toBeUndefined();
    expect(env({ ...base, ANDROID_PACKAGE_NAME: " ", ANDROID_CERT_SHA256: "" }).ANDROID_CERT_SHA256).toBeUndefined();
  });
  it("accept valid values and reject bad formats", () => {
    const ok = env({ ...base, ANDROID_PACKAGE_NAME: "com.desiteatime.fieldassist", ANDROID_CERT_SHA256: `${FP},${FP}` });
    expect(ok.ANDROID_PACKAGE_NAME).toBe("com.desiteatime.fieldassist");
    expect(() => env({ ...base, ANDROID_PACKAGE_NAME: "nodots" })).toThrow(/ANDROID_PACKAGE_NAME/);
    expect(() => env({ ...base, ANDROID_CERT_SHA256: "abc" })).toThrow(/ANDROID_CERT_SHA256/);
  });
});

describe("assetlinks route", () => {
  it("404 when unset, Digital Asset Links JSON when set", async () => {
    const { GET } = await import("@/app/.well-known/assetlinks.json/route");
    const prev = { ...process.env };
    Object.assign(process.env, base);
    delete process.env.ANDROID_PACKAGE_NAME;
    delete process.env.ANDROID_CERT_SHA256;
    process.env.PUBLIC_ORIGIN = "";
    try {
      expect(GET().status).toBe(404);
      process.env.ANDROID_PACKAGE_NAME = "com.desiteatime.fieldassist";
      process.env.ANDROID_CERT_SHA256 = `${FP}, ${FP}`;
      const res = GET();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([
        { relation: ["delegate_permission/common.handle_all_urls"], target: { namespace: "android_app", package_name: "com.desiteatime.fieldassist", sha256_cert_fingerprints: [FP, FP] } },
      ]);
    } finally {
      process.env = prev;
    }
  });
});

describe("safeNext for the pairing link", () => {
  const link = `/app/pair?device=123e4567-e89b-42d3-a456-426614174000&challenge=${"A".repeat(43)}`;
  it("accepts the full pair URL with its query", () => {
    expect(safeNext(link)).toBe(link);
  });
  it("rejects variants", () => {
    expect(safeNext("/app/pair")).toBe("/");
    expect(safeNext(link + "&x=1")).toBe("/");
    expect(safeNext(link.replace("&challenge=A", "&challenge=%2F"))).toBe("/");
    expect(safeNext("//evil.com" + link)).toBe("/");
  });
});
