// T1.9b edge cases: DataTable, Dialog, Sheet, Toast.
// Same approach as ui-components.test.tsx: react-dom/server + createElement, no DOM
// library (§2.12). Two test-only seams via vi.mock (no production change):
//  - Radix Dialog's Portal renders nothing on the server, so it is replaced with a
//    pass-through to let the open Content (and its aria-* wiring) be rendered.
//  - Toaster's useSyncExternalStore serves an empty server snapshot, so the server
//    snapshot is pointed at the client snapshot to render live toasts.
// Focus trap / Esc / focus return / nested dialogs live in e2e/ui-overlays.spec.ts.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement as h, Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("@radix-ui/react-dialog", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@radix-ui/react-dialog")>();
  const Portal = ({ children }: { children?: ReactNode }) => h(Fragment, null, children);
  return { ...mod, Portal };
});

vi.mock("react", async (importOriginal) => {
  const mod = await importOriginal<typeof import("react")>();
  return {
    ...mod,
    useSyncExternalStore: <S>(sub: (cb: () => void) => () => void, get: () => S) =>
      mod.useSyncExternalStore(sub, get, get),
  };
});

import { DataTable, type Column } from "../components/ui/table";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "../components/ui/sheet";
import { Toaster, TOAST_MS, getToasts, toast } from "../components/ui/toast";

const root = path.resolve(__dirname, "..");
const src = (n: string) => readFileSync(path.join(root, "components/ui", n), "utf8");

// Minimal HTML entity decoder for attribute values produced by React.
const unescape = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

const labels = (html: string) =>
  [...html.matchAll(/<td data-label="([^"]*)"/g)].map((m) => unescape(m[1] ?? ""));

const classesOf = (html: string, tag: string) =>
  [...html.matchAll(new RegExp(`<${tag}\\b[^>]*?class="([^"]*)"`, "g"))].flatMap((m) =>
    (m[1] ?? "").split(/\s+/).filter(Boolean),
  );

// ---------------------------------------------------------------------------
// DataTable
// ---------------------------------------------------------------------------

type Row = { name: string; qty?: number | null; note?: string };
const cols: Column<Row>[] = [
  { key: "name", header: "Shop", cell: (r) => r.name },
  { key: "qty", header: "Quantity", cell: (r) => (r.qty == null ? null : String(r.qty)) },
  { key: "note", header: "Note", cell: (r) => r.note },
];
const table = (rows: Row[], columns: Column<Row>[] = cols, empty = "Nothing yet") =>
  renderToStaticMarkup(h(DataTable<Row>, { columns, rows, empty }));

describe("DataTable edge cases (AC1)", () => {
  test("0 rows: empty text only, no table/thead/td", () => {
    const html = table([]);
    expect(html).toContain("Nothing yet");
    expect(html).not.toMatch(/<table|<thead|<td/);
  });

  test("0 rows with empty-string empty text still renders the placeholder element", () => {
    const html = table([], cols, "");
    expect(html).toMatch(/^<p\b/);
    expect(html).not.toContain("<table");
  });

  test("0 rows: empty text is escaped", () => {
    const html = table([], cols, "<b>none</b>");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;b&gt;none&lt;/b&gt;");
  });

  test("1 row: one tr in tbody, one td per column, labels equal headers", () => {
    const html = table([{ name: "A", qty: 1, note: "n" }]);
    const body = html.slice(html.indexOf("<tbody"));
    expect(body.match(/<tr\b/g)).toHaveLength(1);
    expect(html.match(/<td\b/g)).toHaveLength(3);
    expect(labels(html)).toEqual(["Shop", "Quantity", "Note"]);
    expect(html.match(/<th\b/g)).toHaveLength(3);
  });

  test("many rows (250): every td has the header as data-label", () => {
    const rows = Array.from({ length: 250 }, (_, i) => ({ name: `S${i}`, qty: i, note: "x" }));
    const html = table(rows);
    const l = labels(html);
    expect(l).toHaveLength(750);
    expect(html.match(/<td\b/g)).toHaveLength(750);
    l.forEach((v, i) => expect(v).toBe(["Shop", "Quantity", "Note"][i % 3]));
  });

  test("missing / null / undefined cell values still render a labelled td", () => {
    const html = table([{ name: "A" }, { name: "B", qty: null }, { name: "C", qty: 0 }]);
    expect(html.match(/<td\b/g)).toHaveLength(9);
    expect(labels(html)).toEqual(Array(3).fill(["Shop", "Quantity", "Note"]).flat());
    expect(html).not.toMatch(/undefined|null/);
    // 0 is a real value and must be shown
    expect(html).toContain(">0</td>");
  });

  test("cell text with <script>, quotes and ampersand is escaped", () => {
    const evil = `<script>alert("x")</script>' & "q"`;
    const html = table([{ name: evil }]);
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain("&lt;script&gt;");
    expect(labels(html)).toEqual(["Shop", "Quantity", "Note"]);
  });

  test("RTL text is rendered verbatim and the label is unchanged", () => {
    const rtl = "متجر الشاي ‮abc";
    const html = table([{ name: rtl }]);
    expect(html).toContain(rtl);
    expect(labels(html)[0]).toBe("Shop");
  });

  test("500-char cell string is rendered in full (escaped)", () => {
    const long = "<".repeat(250) + "a".repeat(250);
    const html = table([{ name: long }]);
    expect(html).toContain("&lt;".repeat(250) + "a".repeat(250));
    expect(labels(html)[0]).toBe("Shop");
  });

  test("header with quotes, <, >, & is escaped in data-label and round-trips to the header", () => {
    const headers = [`Qty "units"`, `<b>Shop</b>`, `Tea & Co's`, "اسم المتجر", "x".repeat(500)];
    // Generated keys need a row type that declares them (Column<T>.key is keyof T).
    type WideRow = { name: string } & Record<`k${number}`, string>;
    const columns: Column<WideRow>[] = headers.map((header, i) => ({
      key: `k${i}` as const,
      header,
      cell: (r) => r.name,
    }));
    const html = renderToStaticMarkup(
      h(DataTable<WideRow>, { columns, rows: [{ name: "A" } as WideRow], empty: "" }),
    );
    // attribute never breaks out: no raw quote or tag inside data-label
    expect(html).not.toContain('data-label="Qty "');
    expect(html).not.toContain("<b>");
    expect(labels(html)).toEqual(headers);
  });

  test("th cells are scope=col so the hidden header row stays accessible", () => {
    const html = table([{ name: "A" }]);
    const th = html.match(/<th\b[^>]*>/g) ?? [];
    expect(th).toHaveLength(3);
    th.forEach((t) => expect(t).toContain('scope="col"'));
  });

  test("className prop is merged onto the table", () => {
    const html = renderToStaticMarkup(
      h(DataTable<Row>, { columns: cols, rows: [{ name: "A" }], empty: "", className: "mt-4" }),
    );
    expect(html).toMatch(/<table class="[^"]*\bmt-4\b/);
  });

  test("stacking classes (block/flex/sr-only/before:content) appear only under the max-sm breakpoint", () => {
    const html = table([{ name: "A" }]);
    const all = ["table", "thead", "tbody", "tr", "td", "th"].flatMap((t) => classesOf(html, t));
    const stacking = /^(block|flex|sr-only|before:|rounded-lg|mb-3|bg-card|p-3)/;
    const unprefixed = all.filter((c) => !c.includes(":"));
    expect(unprefixed.filter((c) => stacking.test(c))).toEqual([]);
    // and the stacking ones do exist under max-sm
    expect(classesOf(html, "thead")).toContain("max-sm:sr-only");
    expect(classesOf(html, "tbody")).toContain("max-sm:block");
    expect(classesOf(html, "td")).toContain("max-sm:flex");
    expect(classesOf(html, "td")).toContain("max-sm:before:content-[attr(data-label)]");
    // never a desktop (sm:/md:) override that would hide the header on wide screens
    expect(all.filter((c) => /^(sm|md|lg):(sr-only|block|hidden)/.test(c))).toEqual([]);
  });

  test("td tap height is at least 44 px (min-h-11)", () => {
    const td = table([{ name: "A" }]).match(/<td\b[^>]*class="([^"]*)"/)?.[1] ?? "";
    expect(td.split(" ")).toContain("min-h-11");
  });
});

// Compile-time check (run by `pnpm typecheck`, not by vitest): a column key that is
// not a key of T must be rejected. If Column<T>.key is plain `string` this directive
// is unused and tsc fails with TS2578, which is the intended signal.
export const _badColumn: Column<Row>[] = [
  // @ts-expect-error "price" is not a key of Row
  { key: "price", header: "Price", cell: (r) => r.name },
];
// A wrong row shape in cell() must also be rejected (this already holds today).
export const _badCell: Column<Row>[] = [
  // @ts-expect-error Row has no "price" field
  { key: "name", header: "Shop", cell: (r) => r.price },
];

// ---------------------------------------------------------------------------
// Dialog and Sheet (server-rendered open state; AC2 aria-labelledby part)
// ---------------------------------------------------------------------------

const openDialog = (title: ReactNode = "Edit shop") =>
  renderToStaticMarkup(
    h(Dialog, { open: true }, h(DialogContent, null, h(DialogTitle, null, title), h(DialogDescription, null, "Desc"))),
  );
const openSheet = (title: ReactNode = "Visit details") =>
  renderToStaticMarkup(
    h(Sheet, { open: true }, h(SheetContent, null, h(SheetTitle, null, title), h(SheetDescription, null, "Desc"))),
  );

describe.each([
  ["Dialog", openDialog],
  ["Sheet", openSheet],
])("%s overlay markup", (_name, render) => {
  test('content is role="dialog" and contains an h2 title with an id (aria-labelledby target)', () => {
    // Radix 1.3 wires aria-labelledby from an effect, so it is absent from server
    // markup; the attribute itself is asserted in e2e/ui-overlays.spec.ts.
    const html = render();
    const content = html.match(/<div[^>]*role="dialog"[^>]*>/)?.[0] ?? "";
    expect(content).not.toBe("");
    expect(content).toContain('tabindex="-1"');
    expect(html).toMatch(/<h2[^>]*id="[^"]+"[^>]*>(Edit shop|Visit details)<\/h2>/);
  });

  test("close button has an accessible name and a 44 px (size-11) target", () => {
    const html = render();
    const btn = html.match(/<button[^>]*aria-label="Close"[^>]*>/)?.[0] ?? "";
    expect(btn).not.toBe("");
    expect(btn).toContain('type="button"');
    expect(btn).toMatch(/\bsize-11\b/);
    expect(btn).toMatch(/focus-visible:ring-2/);
    // icon is decorative
    expect(html).toMatch(/<svg[^>]*aria-hidden="true"/);
  });

  test("title text with markup is escaped", () => {
    const html = render("<img src=x onerror=alert(1)>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  test("no <style>, no hex colour, and no style attribute except Radix's pointer-events", () => {
    const html = render();
    expect(html).not.toMatch(/<style/i);
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}/);
    const styles = [...html.matchAll(/\sstyle="([^"]*)"/g)].map((m) => m[1]);
    // Radix's DismissableLayer sets pointer-events at runtime (CSSOM, CSP-safe);
    // anything else would come from our components.
    styles.forEach((st) => expect(st).toMatch(/^pointer-events:(auto|none);?$/));
  });

  test("closed overlay renders nothing", () => {
    const Root = _name === "Dialog" ? Dialog : Sheet;
    const Content = _name === "Dialog" ? DialogContent : SheetContent;
    const Title = _name === "Dialog" ? DialogTitle : SheetTitle;
    const html = renderToStaticMarkup(h(Root, { open: false }, h(Content, null, h(Title, null, "T"))));
    expect(html).not.toContain('role="dialog"');
  });
});

describe("Sheet side switches at 600 px", () => {
  const content = () => {
    const html = openSheet();
    return (html.match(/<div[^>]*role="dialog"[^>]*class="([^"]*)"/)?.[1] ??
      html.match(/<div[^>]*class="([^"]*)"[^>]*role="dialog"/)?.[1] ??
      "").split(/\s+/);
  };

  test("desktop: right-hand panel (right-0, full height, max-w-md, left border)", () => {
    const c = content();
    for (const k of ["right-0", "inset-y-0", "h-full", "max-w-md", "border-l"]) expect(c).toContain(k);
    // no unprefixed bottom-sheet classes leak into desktop
    expect(c.filter((x) => /^(bottom-0|rounded-t-lg|border-t|inset-x-0)$/.test(x))).toEqual([]);
  });

  test("≤600 px: bottom, full width, rounded top, capped height", () => {
    const c = content();
    for (const k of [
      "max-[600.98px]:inset-x-0",
      "max-[600.98px]:bottom-0",
      "max-[600.98px]:top-auto",
      "max-[600.98px]:max-w-none",
      "max-[600.98px]:rounded-t-lg",
      "max-[600.98px]:max-h-[90dvh]",
    ])
      expect(c).toContain(k);
    // the breakpoint is exactly 600 px, not Tailwind's sm (640)
    expect(c.filter((x) => x.startsWith("max-sm:") || x.startsWith("sm:"))).toEqual([]);
  });

  test("Dialog has no side classes (centred)", () => {
    const html = openDialog();
    expect(html).toContain("left-1/2");
    expect(html).not.toContain("max-[600.98px]:");
  });
});

// ---------------------------------------------------------------------------
// Toast store and Toaster (AC3)
// ---------------------------------------------------------------------------

describe("Toast store", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    getToasts().forEach((t) => toast.dismiss(t.id));
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  test("ids are unique and increasing across many calls", () => {
    const ids = Array.from({ length: 100 }, (_, i) => toast(`m${i}`));
    expect(new Set(ids).size).toBe(100);
    ids.slice(1).forEach((id, i) => expect(id).toBeGreaterThan(ids[i] ?? Infinity));
    expect(getToasts().map((t) => t.id)).toEqual(ids);
  });

  test("ids are not reused after dismiss", () => {
    const a = toast("a");
    toast.dismiss(a);
    const b = toast("b");
    expect(b).not.toBe(a);
  });

  test("dismiss of an unknown id is a no-op (contents and snapshot identity)", () => {
    toast("keep");
    const before = getToasts();
    toast.dismiss(-1);
    toast.dismiss(999_999);
    expect(getToasts()).toEqual(before);
    // a no-op must not hand useSyncExternalStore a new snapshot (spurious re-render)
    expect(getToasts()).toBe(before);
  });

  test("double dismiss is harmless", () => {
    const id = toast("x");
    toast.dismiss(id);
    toast.dismiss(id);
    expect(getToasts()).toEqual([]);
  });

  test("manual dismiss before 5 s removes only that toast", () => {
    const a = toast("a");
    toast("b");
    toast.dismiss(a);
    expect(getToasts().map((t) => t.message)).toEqual(["b"]);
    vi.advanceTimersByTime(TOAST_MS);
    expect(getToasts()).toEqual([]);
  });

  test("auto-dismiss boundary: present at 4999 ms, gone at 5000 ms", () => {
    expect(TOAST_MS).toBe(5000);
    toast("t");
    vi.advanceTimersByTime(4999);
    expect(getToasts()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(getToasts()).toHaveLength(0);
  });

  test("each toast schedules exactly one timer, and auto-dismiss leaves none", () => {
    const base = vi.getTimerCount();
    toast("a");
    toast("b");
    expect(vi.getTimerCount()).toBe(base + 2);
    vi.advanceTimersByTime(TOAST_MS);
    expect(vi.getTimerCount()).toBe(base);
  });

  test("manual dismiss clears that toast's timer (no leak)", () => {
    const base = vi.getTimerCount();
    const ids = Array.from({ length: 10 }, (_, i) => toast(`m${i}`));
    ids.forEach((id) => toast.dismiss(id));
    expect(getToasts()).toEqual([]);
    expect(vi.getTimerCount()).toBe(base);
  });

  test("empty message is accepted and stored as-is", () => {
    const id = toast("");
    expect(getToasts()).toEqual([{ id, message: "", variant: "default" }]);
  });

  test("1000-char message is stored in full", () => {
    const m = "x".repeat(1000);
    toast(m);
    expect(getToasts()[0]?.message).toHaveLength(1000);
  });

  test("variant defaults to default; error is kept", () => {
    toast("a");
    toast("b", "error");
    expect(getToasts().map((t) => t.variant)).toEqual(["default", "error"]);
  });

  test("brief sets no max visible stack: 20 toasts all stay until expiry", () => {
    for (let i = 0; i < 20; i++) toast(`m${i}`);
    expect(getToasts()).toHaveLength(20);
  });
});

describe("Toaster rendering", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    getToasts().forEach((t) => toast.dismiss(t.id));
    vi.clearAllTimers();
    vi.useRealTimers();
  });
  const render = () => renderToStaticMarkup(h(Toaster));

  test('live region is role="status" + aria-live="polite" even when empty', () => {
    const html = render();
    const region = html.match(/^<div[^>]*>/)?.[0] ?? "";
    expect(region).toContain('aria-live="polite"');
    expect(region).toContain('role="status"');
    expect(region).not.toContain('aria-live="assertive"');
  });

  test("renders the current toasts in order", () => {
    toast("one");
    toast("two");
    const html = render();
    expect(html.indexOf("one")).toBeLessThan(html.indexOf("two"));
    expect(html.match(/<div/g)).toHaveLength(3);
  });

  test("message is rendered as text, never as HTML", () => {
    toast(`<img src=x onerror="alert(1)"><style>body{}</style>`);
    const html = render();
    expect(html).not.toMatch(/<img|<style/i);
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });

  test("never injects a <style> element or style attribute", () => {
    toast("a");
    toast("b", "error");
    const html = render();
    expect(html).not.toMatch(/<style/i);
    expect(html).not.toMatch(/\sstyle="/);
    expect(src("toast.tsx")).not.toMatch(/document\.(createElement|head)|insertRule|CSSStyleSheet/);
  });

  test("variant mapping: error uses destructive tokens, default uses card tokens", () => {
    toast("ok");
    toast("bad", "error");
    const html = render();
    const items = [...html.matchAll(/<div class="([^"]*)">([^<]*)<\/div>/g)];
    const ok = items.find((m) => m[2] === "ok")?.[1] ?? "";
    const bad = items.find((m) => m[2] === "bad")?.[1] ?? "";
    expect(ok).toContain("bg-card");
    expect(ok).not.toContain("destructive");
    expect(bad).toContain("bg-destructive");
    expect(bad).toContain("border-destructive");
  });

  test("empty and 1000-char messages render", () => {
    toast("");
    toast("y".repeat(1000));
    const html = render();
    expect(html).toContain("y".repeat(1000));
    expect(html.match(/<div/g)).toHaveLength(3);
  });

  test("toast disappears from the rendered region after 5 s", () => {
    toast("gone soon");
    expect(render()).toContain("gone soon");
    vi.advanceTimersByTime(TOAST_MS);
    expect(render()).not.toContain("gone soon");
  });
});
