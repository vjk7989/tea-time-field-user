// T1.9b: DataTable, Dialog, Sheet, Toast.
// No DOM library (jsdom/happy-dom) is a dependency in this repo (§2.12), so the
// tests use react-dom/server and the toast store; focus/Esc behaviour is Radix's
// and is covered by the Playwright specs. createElement is used because
// tsconfig has jsx: preserve and there is no vitest config.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DataTable, type Column } from "../components/ui/table";
import { Toaster, TOAST_MS, getToasts, toast } from "../components/ui/toast";

const root = path.resolve(__dirname, "..");
const src = (n: string) => readFileSync(path.join(root, "components/ui", n), "utf8");

type Row = { name: string; qty: number | string };
const columns: Column<Row>[] = [
  { key: "name", header: "Shop", cell: (r: Row) => r.name },
  { key: "qty", header: "Quantity", cell: (r: Row) => String(r.qty) },
];
const render = (rows: Row[]) =>
  renderToStaticMarkup(h(DataTable<Row>, { columns, rows, empty: "Nothing yet" }));

describe("DataTable", () => {
  test("every td carries data-label equal to its header", () => {
    const html = render([
      { name: "A", qty: 1 },
      { name: "B", qty: 2 },
    ]);
    const tds = [...html.matchAll(/<td data-label="([^"]*)"/g)].map((m) => m[1]);
    expect(tds).toEqual(["Shop", "Quantity", "Shop", "Quantity"]);
    expect(html.match(/<td/g)).toHaveLength(4);
  });

  test("0 rows shows the empty text and no table", () => {
    const html = render([]);
    expect(html).toContain("Nothing yet");
    expect(html).not.toContain("<table");
  });

  test("a cell containing <script> text is escaped", () => {
    const html = render([{ name: "<script>alert(1)</script>", qty: 1 }]);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  test("stacks under 640 px through CSS classes", () => {
    expect(render([{ name: "A", qty: 1 }])).toContain("max-sm:");
  });
});

describe("Dialog and Sheet", () => {
  test("are Radix dialogs with Title (aria-labelledby), no style props", () => {
    for (const f of ["dialog.tsx", "sheet.tsx"]) {
      const s = src(f);
      expect(s).toContain('from "@radix-ui/react-dialog"');
      expect(s).toContain("DialogPrimitive.Title");
      expect(s).toContain("DialogPrimitive.Close");
      expect(s).toContain("focus-visible:ring");
    }
  });

  test("Sheet is a right panel that becomes a bottom sheet at 600 px", () => {
    const s = src("sheet.tsx");
    expect(s).toContain("right-0");
    expect(s).toContain("max-[600.98px]:bottom-0");
  });
});

describe("Toast", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    getToasts().forEach((t) => toast.dismiss(t.id));
    vi.useRealTimers();
  });

  test("Toaster renders an aria-live polite region", () => {
    const html = renderToStaticMarkup(h(Toaster));
    expect(html).toContain('aria-live="polite"');
  });

  test("auto-dismisses after 5 s", () => {
    toast("Saved");
    expect(getToasts().map((t) => t.message)).toEqual(["Saved"]);
    vi.advanceTimersByTime(TOAST_MS - 1);
    expect(getToasts()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(getToasts()).toHaveLength(0);
  });

  test("3 toasts stack in order and expire independently", () => {
    toast("one");
    vi.advanceTimersByTime(1000);
    toast("two");
    vi.advanceTimersByTime(1000);
    toast("three");
    expect(getToasts().map((t) => t.message)).toEqual(["one", "two", "three"]);
    vi.advanceTimersByTime(3000);
    expect(getToasts().map((t) => t.message)).toEqual(["two", "three"]);
    vi.advanceTimersByTime(1999);
    expect(getToasts().map((t) => t.message)).toEqual(["three"]);
    vi.advanceTimersByTime(1);
    expect(getToasts()).toHaveLength(0);
  });
});

describe("CSP and token rules", () => {
  const files = ["table.tsx", "dialog.tsx", "sheet.tsx", "toast.tsx"];
  test("no style prop, no <style>, no dangerouslySetInnerHTML, no hex colours", () => {
    for (const f of files) {
      const s = src(f);
      expect(s, f).not.toMatch(/\sstyle=/);
      expect(s, f).not.toMatch(/createElement\(\s*["']style["']/);
      expect(s, f).not.toContain("<style");
      expect(s, f).not.toContain("dangerouslySetInnerHTML");
      expect(s, f).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    }
  });
});
