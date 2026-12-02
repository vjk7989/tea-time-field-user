// T1.9a edge cases: tokens vs mockup, contrast, light-only, rendered UI kit (Button, Input,
// Textarea, Label, Card, Badge, Switch, TeaTimeMark), source hygiene, root layout, cn(),
// and the compiled Tailwind output (44px targets, 16px inputs, radius-md).
// Rendering uses react-dom/server only; no JSX here so no extra transform config is needed.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
import { cn } from "../lib/utils";

const h = React.createElement;
const root = path.resolve(__dirname, "..");

// ---- load the UI kit ------------------------------------------------------------------------
// Missing seam: there is no vitest.config yet (T1.10 owns the harness). Vite honours the
// tsconfig "jsx": "preserve" (so component JSX fails to parse) and does not resolve the "@/"
// alias. Until T1.10 lands, transpile the kit with the repo's own TypeScript (jsx: react-jsx)
// into node_modules/.cache (git-ignored) and import that. Delete this shim once T1.10 adds
// a config with JSX + tsconfig paths, and import "../components/ui/*" directly.
type Kit = typeof import("../components/ui/button") &
  typeof import("../components/ui/input") &
  typeof import("../components/ui/card") &
  typeof import("../components/tea-time-mark");
async function loadKit(): Promise<Kit> {
  const out = path.join(root, "node_modules/.cache/ui-kit-edge");
  const files = [
    "lib/utils.ts",
    "components/ui/button.tsx",
    "components/ui/input.tsx",
    "components/ui/card.tsx",
    "components/tea-time-mark.tsx",
  ];
  for (const rel of files) {
    const target = path.join(out, rel.replace(/\.tsx?$/, ".mjs"));
    mkdirSync(path.dirname(target), { recursive: true });
    const js = ts.transpileModule(readFileSync(path.join(root, rel), "utf8"), {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }).outputText;
    const utils = path.relative(path.dirname(target), path.join(out, "lib/utils.mjs")).replace(/\\/g, "/");
    writeFileSync(target, js.replace(/(["'])@\/lib\/utils\1/g, `"${utils.startsWith(".") ? utils : `./${utils}`}"`));
  }
  const load = (rel: string) => import(/* @vite-ignore */ pathToFileURL(path.join(out, rel)).href);
  return Object.assign(
    {},
    await load("components/ui/button.mjs"),
    await load("components/ui/input.mjs"),
    await load("components/ui/card.mjs"),
    await load("components/tea-time-mark.mjs"),
  ) as Kit;
}
let kit: Kit;
beforeAll(async () => {
  kit = await loadKit();
}, 60_000);
// Late-bound wrappers so the describe blocks below read naturally.
const Button: Kit["Button"] = (p) => kit.Button(p);
const buttonVariants: Kit["buttonVariants"] = (p) => kit.buttonVariants(p);
const Input: Kit["Input"] = (p) => kit.Input(p);
const Textarea: Kit["Textarea"] = (p) => kit.Textarea(p);
const Label: Kit["Label"] = (p) => kit.Label(p);
const Card: Kit["Card"] = (p) => kit.Card(p);
const CardHeader: Kit["CardHeader"] = (p) => kit.CardHeader(p);
const CardTitle: Kit["CardTitle"] = (p) => kit.CardTitle(p);
const CardContent: Kit["CardContent"] = (p) => kit.CardContent(p);
const Badge: Kit["Badge"] = (p) => kit.Badge(p);
const Switch: Kit["Switch"] = (p) => kit.Switch(p);
const TeaTimeMark: Kit["TeaTimeMark"] = (p) => kit.TeaTimeMark(p);
const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");
const html = (el: React.ReactElement) => renderToStaticMarkup(el);
const classOf = (markup: string) => /class="([^"]*)"/.exec(markup)?.[1]?.split(/\s+/) ?? [];

const css = read("app/globals.css");
const rootBlock = /:root\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
const token = (name: string) =>
  new RegExp(`--${name}:\\s*([^;]+);`).exec(rootBlock)?.[1]?.trim().toLowerCase();

// ---- mockup source of truth -------------------------------------------------------------
const mockup = readFileSync(path.resolve(root, "../mockup/index.html"), "utf8");
const mockRoot = /:root\{([^}]*)\}/.exec(mockup)?.[1] ?? "";
function expandHex(v: string) {
  const s = v.toLowerCase();
  return s.length === 4 ? `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}` : s;
}
/** Light value of a mockup `light-dark(light, dark)` token. */
function mockLight(name: string) {
  const m = new RegExp(`--${name}:light-dark\\((#[0-9a-fA-F]{3,6}),`).exec(mockRoot);
  return m?.[1] ? expandHex(m[1]) : undefined;
}

// ---- WCAG 2.x contrast --------------------------------------------------------------------
function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
/** sRGB hex -> CIE L*a*b* (D65). */
function lab(hex: string): [number, number, number] {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  const x = (r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047;
  const y = r * 0.2126 + g * 0.7152 + b * 0.0722;
  const z = (r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883;
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
}
function contrast(a: string, b: string) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

describe("AC1 tokens equal the approved mockup (light values, ADR-023)", () => {
  // implementation token -> mockup token. ADR-023: --primary is the deeper brand green (mockup
  // --brand-deep) so white button text passes AA; --brand keeps the mockup --brand for accents/ring.
  // --accent/--secondary are checked separately (tint may be lightened for contrast).
  const pairs: Array<[string, string]> = [
    ["background", "bg"],
    ["foreground", "text"],
    ["card", "bg"],
    ["muted", "surface"],
    ["muted-foreground", "muted"],
    ["border", "line"],
    ["primary", "brand-deep"],
    ["brand", "brand"],
    ["primary-foreground", "brand-ink"],
    ["accent-foreground", "brand-deep"],
    ["destructive", "red"],
    ["ring", "brand"],
    ["brand-red", "accent"],
    ["brand-deep", "brand-deep"],
    ["amber", "amber"],
    ["amber-soft", "amber-soft"],
    ["red-soft", "red-soft"],
    ["grey", "grey"],
  ];
  for (const [ours, theirs] of pairs) {
    it(`--${ours} equals mockup --${theirs}`, () => {
      const m = mockLight(theirs);
      expect(m, `mockup --${theirs} not found`).toMatch(/^#[0-9a-f]{6}$/);
      expect(token(ours)).toBe(m);
    });
  }

  it("brand red is #EC131E, --brand is #1DA94A and --primary is #14813A (ADR-023)", () => {
    expect(token("brand-red")).toBe("#ec131e");
    expect(token("brand")).toBe("#1da94a");
    expect(token("primary")).toBe("#14813a");
    expect(token("ring")).toBe(token("brand"));
  });

  it("--color-brand is exposed to Tailwind via @theme inline", () => {
    expect(css).toMatch(/--color-brand:\s*var\(--brand\)/);
  });

  for (const tint of ["accent", "secondary"]) {
    it(`--${tint} stays in the mockup brand-soft hue family (CIE76 dE <= 5, hue within 10deg, not darker)`, () => {
      const ours = token(tint)!;
      const mock = mockLight("brand-soft")!;
      expect(ours).toMatch(/^#[0-9a-f]{6}$/);
      const a = lab(ours);
      const b = lab(mock);
      expect(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])).toBeLessThanOrEqual(5);
      const hue = (l: number[]) => (Math.atan2(l[2]!, l[1]!) * 180) / Math.PI;
      expect(Math.abs(hue(a) - hue(b))).toBeLessThanOrEqual(10);
      expect(a[0]).toBeGreaterThanOrEqual(b[0]!);
    });
  }
  it("--secondary equals --accent (one soft tint)", () => {
    expect(token("secondary")).toBe(token("accent"));
  });

  it("amber pending is #a85a00 on #fdf1dc and error red is #c8101a on #fde6e5", () => {
    expect(token("amber")).toBe("#a85a00");
    expect(token("amber-soft")).toBe("#fdf1dc");
    expect(token("destructive")).toBe("#c8101a");
    expect(token("red-soft")).toBe("#fde6e5");
  });

  it("every :root colour token is a full 6-digit lowercase hex (no light-dark(), no named colours)", () => {
    const decls = [...rootBlock.matchAll(/--([\w-]+):\s*([^;]+);/g)];
    expect(decls.length).toBeGreaterThan(20);
    for (const [, name, value] of decls) {
      if (name === "radius") continue;
      expect(value?.trim(), `--${name}`).toMatch(/^#[0-9a-f]{6}$/);
    }
  });

  it("each @theme inline colour maps to an existing :root variable", () => {
    const theme = /@theme inline\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    const maps = [...theme.matchAll(/--color-([\w-]+):\s*var\(--([\w-]+)\)/g)];
    expect(maps.length).toBeGreaterThan(15);
    for (const [, colour, v] of maps) {
      expect(colour).toBe(v);
      expect(token(v!), `--${v} missing from :root`).toBeDefined();
    }
  });

  it("radius is 16px with radius-lg 16px and radius-md 12px (mockup inputs use 12px)", () => {
    expect(token("radius")).toBe("16px");
    expect(css).toMatch(/--radius-lg:\s*16px/);
    expect(css).toMatch(/--radius-md:\s*12px/);
    expect(mockup).toMatch(/input,select,textarea\{[^}]*border-radius:12px/);
  });
});

describe("contrast (WCAG AA 4.5:1 for normal text)", () => {
  it("deeper text green #14813a on white is >= 4.5:1", () => {
    expect(contrast(token("brand-deep")!, token("background")!)).toBeGreaterThanOrEqual(4.5);
  });
  it("brand-deep equals accent-foreground (link variant + success badge text)", () => {
    expect(token("brand-deep")).toBe(token("accent-foreground"));
  });
  it("body text and muted text on white and on muted are >= 4.5:1", () => {
    for (const bg of ["background", "muted"]) {
      expect(contrast(token("foreground")!, token(bg)!)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(token("muted-foreground")!, token(bg)!)).toBeGreaterThanOrEqual(4.5);
    }
  });
  it("pending badge: amber on amber-soft is >= 4.5:1", () => {
    expect(contrast(token("amber")!, token("amber-soft")!)).toBeGreaterThanOrEqual(4.5);
  });
  it("error badge: destructive on red-soft is >= 4.5:1", () => {
    expect(contrast(token("destructive")!, token("red-soft")!)).toBeGreaterThanOrEqual(4.5);
  });
  it("destructive button: destructive-foreground on destructive is >= 4.5:1", () => {
    expect(contrast(token("destructive-foreground")!, token("destructive")!)).toBeGreaterThanOrEqual(4.5);
  });
  it("success badge / secondary button: accent-foreground on accent and secondary-foreground on secondary are >= 4.5:1", () => {
    expect(contrast(token("accent-foreground")!, token("accent")!)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token("secondary-foreground")!, token("secondary")!)).toBeGreaterThanOrEqual(4.5);
  });
  it("primary button: primary-foreground on primary is >= 4.5:1 (16px semibold is not large text)", () => {
    expect(contrast(token("primary-foreground")!, token("primary")!)).toBeGreaterThanOrEqual(4.5);
  });
  it("primary as text on white (links, outline) is >= 4.5:1", () => {
    expect(contrast(token("primary")!, token("background")!)).toBeGreaterThanOrEqual(4.5);
  });
  it("focus ring (brand green) against white is >= 3:1 (non-text contrast)", () => {
    expect(contrast(token("ring")!, token("background")!)).toBeGreaterThanOrEqual(3);
  });
});

describe("light only (ADR-008)", () => {
  const uiDir = path.join(root, "components/ui");
  const sources = [
    ...readdirSync(uiDir).map((f) => [`components/ui/${f}`, read(`components/ui/${f}`)] as const),
    ["components/tea-time-mark.tsx", read("components/tea-time-mark.tsx")] as const,
    ["app/layout.tsx", read("app/layout.tsx")] as const,
    ["app/globals.css", css] as const,
  ];
  for (const [name, src] of sources) {
    it(`${name} has no dark: variants, prefers-color-scheme, .dark, light-dark() or @custom-variant dark`, () => {
      expect(src).not.toMatch(/\bdark:/);
      expect(src).not.toMatch(/prefers-color-scheme/);
      expect(src).not.toMatch(/\.dark\b|light-dark\(|@custom-variant\s+dark/);
    });
  }
  it("color-scheme: light is declared on :root", () => {
    expect(rootBlock).toMatch(/color-scheme:\s*light\s*;/);
  });
});

describe("Button", () => {
  const variants = ["default", "secondary", "outline", "ghost", "destructive", "link"] as const;
  const sizes = ["sm", "default", "lg", "icon"] as const;

  for (const variant of variants) {
    for (const size of sizes) {
      it(`renders a <button> for variant=${variant} size=${size}`, () => {
        const m = html(h(Button, { variant, size }, "Go"));
        expect(m).toMatch(/^<button[ >]/);
        expect(m).toContain(">Go</button>");
        const cls = classOf(m);
        expect(cls).toContain("focus-visible:outline-ring");
        expect(cls).toContain("focus-visible:outline-2");
      });
    }
  }

  it("default variant is the green primary fill", () => {
    const cls = classOf(html(h(Button, null, "x")));
    expect(cls).toContain("bg-primary");
    expect(cls).toContain("text-primary-foreground");
  });

  it("each variant has a distinct class set", () => {
    const sets = variants.map((v) => buttonVariants({ variant: v }));
    expect(new Set(sets).size).toBe(variants.length);
  });

  it("sizes sm/default are >= 44px (min-h-11), lg is 56px (min-h-14), icon is 44x44 (size-11)", () => {
    expect(classOf(html(h(Button, { size: "sm" }, "x")))).toContain("min-h-11");
    expect(classOf(html(h(Button, null, "x")))).toContain("min-h-11");
    expect(classOf(html(h(Button, { size: "lg" }, "x")))).toContain("min-h-14");
    expect(classOf(html(h(Button, { size: "icon", "aria-label": "Close" }, "x")))).toContain("size-11");
  });

  it("no size renders below min-h-11: no h-8/h-9/h-10/min-h-8..10 classes", () => {
    for (const size of sizes) {
      const cls = classOf(html(h(Button, { size }, "x")));
      for (const c of cls) expect(c, `size=${size}`).not.toMatch(/^(min-)?h-(\d|10)$|^size-(\d|10)$/);
    }
  });

  it("unknown variant/size from untyped callers falls back without crashing", () => {
    const m = html(h(Button as React.FC<Record<string, unknown>>, { variant: "nope", size: "huge" }, "x"));
    expect(m).toMatch(/^<button/);
  });

  it("null/undefined children and empty className render an empty button", () => {
    expect(html(h(Button, { className: "" }))).toMatch(/^<button[^>]*><\/button>$/);
    expect(html(h(Button, { className: undefined }, null))).toMatch(/^<button[^>]*><\/button>$/);
  });

  it("disabled sets the real disabled attribute, not aria-disabled", () => {
    const m = html(h(Button, { disabled: true }, "Save"));
    expect(m).toMatch(/<button[^>]*\sdisabled=""/);
    expect(m).not.toContain("aria-disabled");
    expect(m).not.toMatch(/tabindex=/i);
    const cls = classOf(m);
    expect(cls).toContain("disabled:pointer-events-none");
    expect(cls).toContain("disabled:opacity-45");
  });

  it("disabled=false does not emit disabled", () => {
    expect(html(h(Button, { disabled: false }, "Save"))).not.toContain("disabled=");
  });

  it("type attribute passes through (submit / button)", () => {
    expect(html(h(Button, { type: "submit" }, "x"))).toContain('type="submit"');
    expect(html(h(Button, { type: "button" }, "x"))).toContain('type="button"');
  });

  it("asChild with a link renders a single <a> with button classes and no nested <button>", () => {
    const m = html(h(Button, { asChild: true, variant: "outline" }, h("a", { href: "/visits" }, "Visits")));
    expect(m).toMatch(/^<a\s/);
    expect(m).not.toContain("<button");
    expect(m).toContain('href="/visits"');
    const cls = classOf(m);
    expect(cls).toContain("min-h-11");
    expect(cls).toContain("focus-visible:outline-ring");
    expect(cls).toContain("border-border");
  });

  it("asChild merges the child's className and lets caller classes win conflicts", () => {
    const m = html(
      h(Button, { asChild: true, className: "px-8" }, h("a", { href: "/x", className: "underline" }, "x")),
    );
    const cls = classOf(m);
    expect(cls).toContain("underline");
    expect(cls).toContain("px-8");
    expect(cls).not.toContain("px-5");
  });

  it("className override replaces the conflicting size class (cn/twMerge)", () => {
    const cls = classOf(html(h(Button, { className: "min-h-14 bg-destructive" }, "x")));
    expect(cls).toContain("min-h-14");
    expect(cls).not.toContain("min-h-11");
    expect(cls).toContain("bg-destructive");
    expect(cls).not.toContain("bg-primary");
  });

  it("aria-label and aria-* pass through for icon buttons", () => {
    const m = html(h(Button, { size: "icon", "aria-label": "Close", "aria-pressed": true }, "x"));
    expect(m).toContain('aria-label="Close"');
    expect(m).toContain('aria-pressed="true"');
  });
});

describe("Input / Textarea / Label", () => {
  it("Input uses 16px text (text-base), radius-md, >= 44px tall (min-h-12) and the focus ring", () => {
    const cls = classOf(html(h(Input, { id: "u" })));
    expect(cls).toContain("text-base");
    expect(cls).toContain("rounded-md");
    expect(cls).toContain("min-h-12");
    expect(cls).toContain("focus-visible:outline-ring");
    expect(cls.some((c) => /^text-(xs|sm|\[1[0-5]px\])$/.test(c))).toBe(false);
  });

  it("Textarea uses 16px text, radius-md, focus ring and min-h-24", () => {
    const m = html(h(Textarea, { id: "n" }));
    expect(m).toMatch(/^<textarea/);
    const cls = classOf(m);
    expect(cls).toContain("text-base");
    expect(cls).toContain("rounded-md");
    expect(cls).toContain("min-h-24");
    expect(cls).toContain("focus-visible:outline-ring");
  });

  it("caller text-sm on Input is a conflict that twMerge resolves to text-sm (iOS zoom risk is the caller's)", () => {
    const cls = classOf(html(h(Input, { className: "text-sm" })));
    expect(cls).toContain("text-sm");
    expect(cls).not.toContain("text-base");
  });

  it("aria-invalid renders and carries destructive styling classes", () => {
    const m = html(h(Input, { "aria-invalid": true }));
    expect(m).toContain('aria-invalid="true"');
    const cls = classOf(m);
    expect(cls).toContain("aria-invalid:border-destructive");
    expect(cls).toContain("aria-invalid:bg-red-soft");
    const t = html(h(Textarea, { "aria-invalid": true }));
    expect(t).toContain('aria-invalid="true"');
    expect(classOf(t)).toContain("aria-invalid:border-destructive");
  });

  it("aria-invalid=false renders false and the styling variant only matches true", () => {
    expect(html(h(Input, { "aria-invalid": false }))).toContain('aria-invalid="false"');
  });

  it("type omitted renders no type attribute; type=tel/password pass through", () => {
    expect(html(h(Input))).not.toContain("type=");
    expect(html(h(Input, { type: "tel" }))).toContain('type="tel"');
    expect(html(h(Input, { type: "password" }))).toContain('type="password"');
  });

  it("disabled Input sets the disabled attribute", () => {
    expect(html(h(Input, { disabled: true }))).toMatch(/\sdisabled=""/);
  });

  it("Label renders a <label> with for= matching the input id", () => {
    const m = html(
      h("div", null, h(Label, { htmlFor: "phone" }, "Phone"), h(Input, { id: "phone", type: "tel" })),
    );
    expect(m).toMatch(/<label[^>]*\sfor="phone"[^>]*>Phone<\/label>/);
    expect(m).toMatch(/<input[^>]*\sid="phone"/);
  });

  it("Label without htmlFor renders no for attribute and can wrap its control", () => {
    const m = html(h(Label, null, "Notes", h(Textarea)));
    expect(m).toMatch(/^<label/);
    expect(m).not.toContain("for=");
    expect(m).toContain("<textarea");
  });
});

describe("Card and Badge", () => {
  it("Card parts render with token classes and radius-lg", () => {
    const m = html(
      h(Card, null, h(CardHeader, null, h(CardTitle, null, "Today")), h(CardContent, null, "Body")),
    );
    expect(m).toMatch(/^<div[^>]*class="[^"]*rounded-lg/);
    expect(m).toContain("bg-card");
    expect(m).toMatch(/<h3[^>]*>Today<\/h3>/);
    expect(m).toContain("Body");
  });

  it("CardContent with no className renders an empty class or none, not 'undefined'", () => {
    expect(html(h(CardContent, null, "x"))).not.toContain("undefined");
  });

  const badgeCases: Array<[string, string[]]> = [
    ["default", ["bg-muted", "text-muted-foreground"]],
    ["success", ["bg-accent", "text-accent-foreground"]],
    ["pending", ["bg-amber-soft", "text-amber"]],
    ["error", ["bg-red-soft", "text-destructive"]],
  ];
  for (const [variant, expected] of badgeCases) {
    it(`Badge variant=${variant} renders a <span> with ${expected.join(" + ")}`, () => {
      const m = html(h(Badge, { variant: variant as "default" }, variant));
      expect(m).toMatch(/^<span/);
      const cls = classOf(m);
      for (const c of expected) expect(cls).toContain(c);
    });
  }

  it("Badge text is >= 13px (mockup minimum) and the default variant applies with no prop", () => {
    const cls = classOf(html(h(Badge, null, "x")));
    expect(cls).toContain("text-[13px]");
    expect(cls).toContain("bg-muted");
  });
});

describe("Switch", () => {
  it("renders role=switch with aria-checked=false by default", () => {
    const m = html(h(Switch, { "aria-label": "Offline mode" }));
    expect(m).toMatch(/<button[^>]*role="switch"/);
    expect(m).toContain('aria-checked="false"');
    expect(m).toContain('aria-label="Offline mode"');
  });

  it("defaultChecked renders aria-checked=true and data-state=checked", () => {
    const m = html(h(Switch, { defaultChecked: true, "aria-label": "x" }));
    expect(m).toContain('aria-checked="true"');
    expect(m).toContain('data-state="checked"');
  });

  it("supports a visible Label via id/htmlFor and aria-labelledby", () => {
    const m = html(h("div", null, h(Label, { htmlFor: "sw" }, "Sync"), h(Switch, { id: "sw" })));
    expect(m).toMatch(/<label[^>]*for="sw"/);
    expect(m).toMatch(/<button[^>]*id="sw"/);
    expect(html(h(Switch, { "aria-labelledby": "lbl" }))).toContain('aria-labelledby="lbl"');
  });

  it("root is the >= 44px tap target (h-11) and has the focus-visible ring", () => {
    const cls = classOf(html(h(Switch, { "aria-label": "x" })));
    expect(cls).toContain("h-11");
    expect(cls).toContain("focus-visible:outline-ring");
  });

  it("disabled sets the real disabled attribute", () => {
    expect(html(h(Switch, { disabled: true, "aria-label": "x" }))).toMatch(/<button[^>]*\sdisabled=""/);
  });

  it("type=button so it never submits an enclosing form", () => {
    expect(html(h(Switch, { "aria-label": "x" }))).toContain('type="button"');
  });
});

describe("TeaTimeMark", () => {
  const src = read("components/tea-time-mark.tsx");

  it("with a title renders inline <svg role=img aria-label> and is not aria-hidden", () => {
    const m = html(h(TeaTimeMark, { title: "Tea Time" }));
    expect(m).toMatch(/^<svg/);
    expect(m).toContain('role="img"');
    expect(m).toContain('aria-label="Tea Time"');
    expect(m).not.toContain("aria-hidden");
  });

  it("without a title it is decorative: aria-hidden, no role, no aria-label", () => {
    const m = html(h(TeaTimeMark));
    expect(m).toContain('aria-hidden="true"');
    expect(m).not.toContain("role=");
    expect(m).not.toContain("aria-label");
  });

  it("empty-string title is treated as decorative (no empty accessible name)", () => {
    const m = html(h(TeaTimeMark, { title: "" }));
    expect(m).not.toContain('aria-label=""');
    expect(m).toContain('aria-hidden="true"');
  });

  it("size defaults to 28 and is overridable", () => {
    expect(html(h(TeaTimeMark))).toMatch(/width="28"[^>]*height="28"/);
    expect(html(h(TeaTimeMark, { size: 64 }))).toMatch(/width="64"[^>]*height="64"/);
  });

  it("has no hex colours, no fill/stroke colour literals, no external href or <use>/<image>", () => {
    expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    const m = html(h(TeaTimeMark, { title: "t" }));
    expect(m).not.toMatch(/(fill|stroke)="(?!none)[^"]*"/);
    expect(m).not.toMatch(/href=|<use|<image|https?:/);
  });
});

describe("source hygiene (AC2, AC4, §2.14)", () => {
  const files = [
    ...readdirSync(path.join(root, "components/ui"))
      .filter((f) => f.endsWith(".tsx"))
      .map((f) => `components/ui/${f}`),
    "components/tea-time-mark.tsx",
  ];
  it("components/ui has the T1.9a files", () => {
    for (const f of ["button.tsx", "input.tsx", "card.tsx"]) expect(files).toContain(`components/ui/${f}`);
  });
  for (const f of files) {
    it(`${f}: no style=, dangerouslySetInnerHTML, string-valued on*= handlers, hex colours, rgb()/hsl() literals`, () => {
      const src = read(f);
      expect(src).not.toMatch(/\bstyle\s*=/);
      expect(src).not.toContain("dangerouslySetInnerHTML");
      // onClick={fn} is fine; a string-valued handler (onClick="..." / onclick="...") is not.
      expect(src).not.toMatch(/\bon[A-Z]\w*\s*=\s*["'`]/);
      expect(src).not.toMatch(/\bon[a-z]+\s*=\s*["'`]/);
      expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(src).not.toMatch(/\b(rgba?|hsla?|oklch)\(/);
      expect(src).not.toMatch(/\[(#|rgb|hsl)/);
    });
  }
  it("string handler regex allows onClick={fn} but rejects onClick=\"...\" (self-check)", () => {
    const re = /\bon[A-Z]\w*\s*=\s*["'`]/;
    expect(re.test("<button onClick={handle} />")).toBe(false);
    expect(re.test("<Comp {...props} onCheckedChange={fn} />")).toBe(false);
    expect(re.test('<button onClick="alert(1)" />')).toBe(true);
    expect(/\bon[a-z]+\s*=\s*["'`]/.test("<a onclick='x()'>")).toBe(true);
  });
  it("handlers passed as props never render as on*= attributes", () => {
    const noop = () => {};
    expect(html(h(Button, { onClick: noop }, "x"))).not.toMatch(/\son[a-z]+=/);
    expect(html(h(Input, { onChange: noop, onBlur: noop }))).not.toMatch(/\son[a-z]+=/);
    expect(html(h(Switch, { "aria-label": "x", onCheckedChange: noop, onClick: noop }))).not.toMatch(
      /\son[a-z]+=/,
    );
  });
  it("rendered components emit no style= or on*= attributes", () => {
    const all = [
      html(h(Button, null, "x")),
      html(h(Input)),
      html(h(Textarea)),
      html(h(Label, null, "x")),
      html(h(Card, null, "x")),
      html(h(Badge, null, "x")),
      html(h(TeaTimeMark, { title: "t" })),
    ].join("");
    expect(all).not.toMatch(/\sstyle="/);
    expect(all).not.toMatch(/\son[a-z]+="/);
  });
  // Radix Switch SSR emits a hidden form-bubble <input style="position:absolute;..."> (it assumes
  // a form until hydration). CSP style-src without 'unsafe-inline' blocks style attributes, so
  // inside a <form> the native checkbox would show unstyled next to the switch.
  it("Switch SSR markup (inside a form) emits no style= attribute (CSP §2.5, §2.14)", () => {
    const m = html(h("form", null, h(Switch, { "aria-label": "x", name: "sync" })));
    expect(m).not.toMatch(/\son[a-z]+="/);
    expect(m).not.toMatch(/\sstyle="/);
  });
});

describe("root layout (app/layout.tsx)", () => {
  const src = read("app/layout.tsx");
  it('sets <html lang="en">', () => {
    expect(src).toMatch(/<html[^>]*\slang="en"/);
  });
  it("loads Poppins 400/500/600/700 via next/font/google and applies its variable", () => {
    expect(src).toMatch(/import\s*\{\s*Poppins\s*\}\s*from\s*"next\/font\/google"/);
    for (const w of ["400", "500", "600", "700"]) expect(src).toContain(`"${w}"`);
    expect(src).toMatch(/variable:\s*"--font-poppins"/);
    expect(src).toMatch(/className=\{poppins\.variable\}/);
    expect(css).toMatch(/--font-sans:\s*var\(--font-poppins\)/);
  });
  it("has no Google Fonts <link>, no <link> or <head> markup, no external URLs", () => {
    expect(src).not.toMatch(/fonts\.googleapis|fonts\.gstatic/);
    expect(src).not.toMatch(/<link\b|<head\b/);
    expect(src).not.toMatch(/https?:\/\//);
    expect(css).not.toMatch(/@import\s+url\(|fonts\.googleapis/);
  });
  it("has no inline <script>, <style>, dangerouslySetInnerHTML or style=", () => {
    expect(src).not.toMatch(/<script\b|<style\b|<Script\b/);
    expect(src).not.toContain("dangerouslySetInnerHTML");
    expect(src).not.toMatch(/\bstyle\s*=/);
  });
  it("exports viewport metadata: device-width, initialScale 1, colorScheme light, no zoom lock", () => {
    expect(src).toMatch(/export const viewport:\s*Viewport/);
    expect(src).toMatch(/width:\s*"device-width"/);
    expect(src).toMatch(/initialScale:\s*1\b/);
    expect(src).toMatch(/colorScheme:\s*"light"/);
    expect(src).not.toMatch(/maximumScale|userScalable/);
  });
  it("reads x-nonce from headers() (keeps pages dynamic for the CSP nonce)", () => {
    expect(src).toMatch(/await headers\(\)\)\.get\("x-nonce"\)/);
  });
  it("has the Toaster placeholder comment (T1.9b not yet landed)", () => {
    expect(src).toMatch(/Toaster/);
  });
});

describe("cn()", () => {
  it("returns empty string for no / falsy input", () => {
    expect(cn()).toBe("");
    expect(cn(undefined, null, false, "", 0)).toBe("");
  });
  it("later conflicting Tailwind classes win", () => {
    expect(cn("px-4", "px-8")).toBe("px-8");
    expect(cn("min-h-11", "min-h-14")).toBe("min-h-14");
    expect(cn("text-base", "text-sm")).toBe("text-sm");
  });
  it("resolves conflicts between custom token colours", () => {
    expect(cn("bg-primary", "bg-destructive")).toBe("bg-destructive");
    expect(cn("text-amber", "text-brand-deep")).toBe("text-brand-deep");
    expect(cn("bg-amber-soft", "bg-red-soft")).toBe("bg-red-soft");
  });
  it("keeps a colour utility and an arbitrary font-size side by side (no false conflict)", () => {
    const out = cn("text-[15px]", "text-foreground").split(" ");
    expect(out).toEqual(expect.arrayContaining(["text-[15px]", "text-foreground"]));
  });
  it("keeps non-conflicting variants and handles arrays/objects", () => {
    expect(cn("px-4", ["py-2", { "font-semibold": true, hidden: false }])).toBe("px-4 py-2 font-semibold");
    expect(cn("hover:bg-muted", "bg-muted")).toBe("hover:bg-muted bg-muted");
    expect(cn("focus-visible:outline-2", "focus-visible:outline-4")).toBe("focus-visible:outline-4");
  });
  it("size-11 overrides earlier h-/w- and vice versa ordering is respected", () => {
    expect(cn("h-8 w-8", "size-11")).toBe("size-11");
  });
});

describe("compiled Tailwind CSS (real px values)", () => {
  let out = "";
  beforeAll(async () => {
    const req = createRequire(path.join(root, "package.json"));
    const twPath = req.resolve("@tailwindcss/postcss");
    const tw = req(twPath) as (o: { base: string }) => unknown;
    const postcss = createRequire(twPath)("postcss") as (p: unknown[]) => {
      process: (c: string, o: { from: string }) => Promise<{ css: string }>;
    };
    out = (await postcss([tw({ base: root })]).process(css, { from: path.join(root, "app/globals.css") })).css;
  }, 60_000);

  const rule = (sel: string) => {
    const i = out.indexOf(`${sel} {`);
    return i < 0 ? "" : out.slice(i, out.indexOf("}", i));
  };

  it("spacing unit is 0.25rem so min-h-11 = 44px, min-h-12 = 48px, min-h-14 = 56px", () => {
    expect(out).toMatch(/--spacing:\s*0\.25rem/);
    expect(rule(".min-h-11")).toContain("calc(var(--spacing) * 11)");
    expect(rule(".min-h-12")).toContain("calc(var(--spacing) * 12)");
    expect(rule(".min-h-14")).toContain("calc(var(--spacing) * 14)");
    expect(rule(".h-11")).toContain("calc(var(--spacing) * 11)");
    expect(rule(".size-11")).toContain("calc(var(--spacing) * 11)");
  });
  it("text-base is 1rem (16px) so inputs do not trigger iOS zoom", () => {
    expect(out).toMatch(/--text-base:\s*1rem/);
    expect(rule(".text-base")).toContain("font-size: var(--text-base)");
  });
  it("rounded-md compiles to 12px and rounded-lg to 16px", () => {
    expect(rule(".rounded-md")).toContain("border-radius: 12px");
    expect(rule(".rounded-lg")).toContain("border-radius: 16px");
  });
  it("token utilities compile to the CSS variables", () => {
    expect(rule(".bg-primary")).toContain("var(--primary)");
    expect(rule(".text-amber")).toContain("var(--amber)");
    expect(rule(".bg-red-soft")).toContain("var(--red-soft)");
    expect(out).toContain("outline-color: var(--ring)");
  });
  it("aria-invalid styling compiles to an [aria-invalid=true] selector", () => {
    expect(out).toMatch(/aria-invalid\\:border-destructive\[aria-invalid="true"\]/);
  });
  it("compiled output contains no dark-mode media query", () => {
    expect(out).not.toMatch(/prefers-color-scheme:\s*dark/);
  });
});
