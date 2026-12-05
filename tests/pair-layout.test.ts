// The (app) layout must not mount the web tracker and its location gate on /app/pair.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("pair page and the web tracker", () => {
  it("middleware passes the path and the (app) layout skips the tracker on /app/pair", () => {
    expect(readFileSync("middleware.ts", "utf8")).toContain('headers.set("x-pathname", path)');
    const layout = readFileSync("app/(app)/layout.tsx", "utf8");
    expect(layout).toContain('get("x-pathname") === "/app/pair"');
    expect(layout).toMatch(/onPair \? null : await loadDayCached/);
  });
});
