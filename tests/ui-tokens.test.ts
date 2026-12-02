import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(process.cwd(), "app/globals.css"), "utf8");
const rootBlock = /:root\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";

function token(name: string) {
  return new RegExp(`--${name}:\\s*([^;]+);`).exec(rootBlock)?.[1]?.trim();
}

describe("design tokens match the mockup", () => {
  const expected: Record<string, string> = {
    background: "#ffffff",
    foreground: "#333333",
    card: "#ffffff",
    muted: "#f6f6f6",
    "muted-foreground": "#666666",
    border: "#efefef",
    input: "#e2e2e2",
    primary: "#14813a",
    brand: "#1da94a",
    "primary-foreground": "#ffffff",
    accent: "#edf8f1",
    "accent-foreground": "#14813a",
    destructive: "#c8101a",
    ring: "#1da94a",
    radius: "16px",
    "brand-red": "#ec131e",
    "brand-deep": "#14813a",
    amber: "#a85a00",
    "amber-soft": "#fdf1dc",
    "red-soft": "#fde6e5",
    grey: "#8d8d8d",
  };
  for (const [name, value] of Object.entries(expected)) {
    it(`--${name} is ${value}`, () => expect(token(name)).toBe(value));
  }
  it("is light only", () => {
    expect(rootBlock).toContain("color-scheme: light");
    expect(css).not.toMatch(/prefers-color-scheme|\.dark|light-dark\(/);
  });
  it("maps radii and tabular figures", () => {
    expect(css).toMatch(/--radius-lg:\s*16px/);
    expect(css).toMatch(/--radius-md:\s*12px/);
    expect(css).toMatch(/\.data\s*\{[^}]*tabular-nums/);
  });
});

describe("components/ui", () => {
  const dir = join(process.cwd(), "components/ui");
  const files = readdirSync(dir).filter((f) => f.endsWith(".tsx"));
  for (const f of files) {
    const src = readFileSync(join(dir, f), "utf8");
    it(`${f} has no hex colours, style props or dangerouslySetInnerHTML`, () => {
      expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(src).not.toMatch(/\bstyle=/);
      expect(src).not.toContain("dangerouslySetInnerHTML");
    });
  }
  it("buttons are at least 44px tall by default", () => {
    const src = readFileSync(join(dir, "button.tsx"), "utf8");
    expect(src).toMatch(/default: "min-h-11/);
    expect(src).toMatch(/lg: "min-h-14/);
    expect(src).toContain("focus-visible:outline-ring");
    expect(src).toContain("disabled:pointer-events-none");
  });
});
