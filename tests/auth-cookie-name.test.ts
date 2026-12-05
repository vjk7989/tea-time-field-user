import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: vi.fn(), cookies: vi.fn() }));
const envMock = vi.fn();
vi.mock("@/lib/env", () => ({ env: () => envMock() }));
const { authCookieName } = await import("@/lib/supabase/server");

const run = (nodeEnv: string, origin?: string, fallback?: string) => {
  vi.stubEnv("NODE_ENV", nodeEnv);
  envMock.mockReturnValue({ PUBLIC_ORIGIN: origin });
  return authCookieName(fallback);
};

describe("authCookieName", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("production + https origin is __Host-", () => {
    expect(run("production", "https://app.example.com")).toBe("__Host-ff-auth");
  });
  it("production is __Host- even for localhost", () => {
    expect(run("production", "http://localhost:3000")).toBe("__Host-ff-auth");
  });
  it("http non-localhost never gets the unprefixed name", () => {
    for (const o of ["http://example.com", "http://localhost.evil.com", "http://192.168.1.5:3000", "http://127.0.0.1.evil.com"]) {
      expect(run("development", o)).toBe("__Host-ff-auth");
      expect(run("development", undefined, o)).toBe("__Host-ff-auth");
    }
  });
  it("dev on http localhost / 127.0.0.1 is unprefixed", () => {
    expect(run("development", "http://localhost:3000")).toBe("ff-auth");
    expect(run("development", "http://127.0.0.1:3000")).toBe("ff-auth");
    expect(run("development", undefined, "http://localhost:3000")).toBe("ff-auth");
  });
  it("dev https stays __Host-", () => {
    expect(run("development", "https://x.example.com", "http://localhost:3000")).toBe("__Host-ff-auth");
  });
});
