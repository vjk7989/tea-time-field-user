import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import manifest from "@/app/manifest";
import { config } from "@/middleware";

vi.mock("server-only", () => ({}));

const root = process.cwd();

describe("PWA manifest and icons (T2.6)", () => {
  const m = manifest();

  it("has the required fields", () => {
    expect(m.name).toBe("Tea Time Field Assist");
    expect(m.short_name).toBe("Field Assist");
    expect(m.start_url).toBe("/");
    expect(m.scope).toBe("/");
    expect(m.display).toBe("standalone");
    expect(m.theme_color).toBe("#14813a");
    expect(m.background_color).toBe("#ffffff");
  });

  it.each([192, 512])("icon %i exists, is a PNG of that size and is in the manifest", (size) => {
    const file = join(root, "public/icons", `icon-${size}.png`);
    expect(existsSync(file)).toBe(true);
    const b = readFileSync(file);
    expect(b.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(b.readUInt32BE(16)).toBe(size);
    expect(b.readUInt32BE(20)).toBe(size);
    expect(m.icons).toContainEqual({ src: `/icons/icon-${size}.png`, sizes: `${size}x${size}`, type: "image/png", purpose: "any" });
  });

  it("has no service worker", () => {
    for (const dir of [root, join(root, "public"), join(root, "app")]) {
      expect(readdirSync(dir).filter((f) => /^(sw|service-worker|serviceworker)\.(js|ts)$/i.test(f))).toEqual([]);
    }
  });

  it("manifest and icons bypass the session middleware", () => {
    const runs = (p: string) => (config.matcher as string[]).some((x) => new RegExp(`^${x}$`).test(p));
    expect(runs("/manifest.webmanifest")).toBe(false);
    expect(runs("/icons/icon-192.png")).toBe(false);
    expect(runs("/icons/icon-512.png")).toBe(false);
  });
});
