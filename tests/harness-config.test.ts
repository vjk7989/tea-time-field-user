// T1.10 / §2.1, §2.13: the Playwright webServer for the field app gets exactly the field
// environment, with canary values, and never a service-role key.
import { describe, expect, it } from "vitest";
import config from "../playwright.config.ts";

const FIELD_ENV = ["CSRF_SECRET", "FIELD_ASSIST_DATA_KEY", "FIELD_ASSIST_HASH_KEY", "PUBLIC_ORIGIN", "SUPABASE_ANON_KEY", "SUPABASE_URL"];

const servers = Array.isArray(config.webServer) ? config.webServer : config.webServer ? [config.webServer] : [];
const app = servers.find((s) => /pnpm (dev|build|start)/.test(s.command ?? ""));

describe("playwright.config.ts webServer", () => {
  it("has the fake server first and the app second", () => {
    expect(servers).toHaveLength(2);
    expect(servers[0]?.command).toContain("tests/fake-supabase/server.ts");
    expect(servers[1]).toBe(app);
  });

  it("app env keys are exactly the field §2.1 set", () => {
    expect(Object.keys(app?.env ?? {}).sort()).toEqual(FIELD_ENV);
  });

  it("app env contains no SERVICE key name or value (the field app never holds a service-role key)", () => {
    const env = app?.env ?? {};
    for (const [k, v] of Object.entries(env)) {
      expect(k.toUpperCase()).not.toContain("SERVICE");
      expect(String(v).toUpperCase()).not.toContain("SERVICE");
    }
  });

  it("no public-prefixed (NEXT_ PUBLIC_) variable is passed", () => {
    const prefix = "NEXT_" + "PUBLIC_";
    expect(Object.keys(app?.env ?? {}).filter((k) => k.startsWith(prefix))).toEqual([]);
  });

  it("SUPABASE_URL points at the fake on 127.0.0.1:54329", () => {
    expect(app?.env?.SUPABASE_URL).toBe("http://127.0.0.1:54329");
  });

  it("key-sized secrets are base64 of the §2.1 lengths (32 bytes exactly for the data key, >= 32 otherwise)", () => {
    const len = (k: string) => {
      const v = app?.env?.[k] ?? "";
      expect(v, k).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
      return Buffer.from(v, "base64").length;
    };
    expect(len("FIELD_ASSIST_DATA_KEY")).toBe(32);
    expect(len("FIELD_ASSIST_HASH_KEY")).toBeGreaterThanOrEqual(32);
    expect(len("CSRF_SECRET")).toBeGreaterThanOrEqual(32);
  });
});
