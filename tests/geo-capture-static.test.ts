import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const src = readFileSync("components/geo-capture.tsx", "utf8");
const code = src.replace(/\/\/.*$/gm, "");

describe("geo-capture static rules", () => {
  it("is a client component", () => {
    expect(src.startsWith('"use client"')).toBe(true);
  });
  it("has no innerHTML, eval or Function constructor", () => {
    expect(code).not.toMatch(/innerHTML|dangerouslySetInnerHTML|outerHTML|insertAdjacentHTML/);
    expect(code).not.toMatch(/\beval\s*\(|new Function\s*\(/);
  });
  it("has no style props or style attributes", () => {
    expect(code).not.toMatch(/\bstyle\s*=/);
    expect(code).not.toMatch(/\.setAttribute\(\s*["']style/);
    expect(code).not.toMatch(/\.style\./);
  });
  it("states that server checks are the enforcement (N-27)", () => {
    expect(src).toMatch(/server-side fix checks .*are the enforcement/s);
    expect(src).toMatch(/`capture` and\s+\/\/\s+`lastModified` are aids/);
  });
  it("uses the specified capture parameters", () => {
    expect(code).toMatch(/enableHighAccuracy: true/);
    expect(code).toMatch(/maximumAge: fresh \? 0 : 30000/);
    expect(code).toMatch(/timeout: 10000/);
    expect(code).toMatch(/"image\/jpeg", 0\.85/);
    expect(code).toMatch(/toFixed\(7\)/);
  });
});
