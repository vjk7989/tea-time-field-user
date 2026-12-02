// T1.7 AC 3: ESLint rejects dangerouslySetInnerHTML, style props and console.log.
// Fixtures are linted as strings under virtual paths inside the repo's lint scope,
// so no file is written to disk.
import path from "node:path";
import { ESLint } from "eslint";
import { beforeAll, describe, expect, test, vi } from "vitest";

// The first lint loads the Next/TS config, which can take more than 5 s under load.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const root = path.resolve(__dirname, "..");
let eslint: ESLint;

beforeAll(async () => {
  eslint = new ESLint({ cwd: root });
  // Warm-up: load and cache the config once so per-test timings stay small.
  await eslint.lintText("export {};\n", { filePath: path.join(root, "app/__warmup__.ts") });
});

async function lint(code: string, rel = "app/__fixture__.tsx") {
  const filePath = path.join(root, rel);
  expect(await eslint.isPathIgnored(filePath)).toBe(false);
  const [result] = await eslint.lintText(code, { filePath });
  if (!result) throw new Error("no lint result");
  return result.messages;
}

function errorRules(messages: { ruleId: string | null; severity: number }[]) {
  return messages.filter((m) => m.severity === 2).map((m) => m.ruleId);
}

describe("eslint security rules", () => {
  test("clean component has no errors (control)", async () => {
    const msgs = await lint(
      `export default function Page() {\n  return <div className="p-4">hi</div>;\n}\n`,
    );
    expect(errorRules(msgs)).toEqual([]);
  });

  test("dangerouslySetInnerHTML fails with react/no-danger", async () => {
    const msgs = await lint(
      `export default function Page() {\n  return <div dangerouslySetInnerHTML={{ __html: "<b>x</b>" }} />;\n}\n`,
    );
    expect(errorRules(msgs)).toContain("react/no-danger");
  });

  test("style prop on a DOM element fails with react/forbid-dom-props", async () => {
    const msgs = await lint(
      `export default function Page() {\n  return <div style={{ color: "red" }}>x</div>;\n}\n`,
    );
    expect(errorRules(msgs)).toContain("react/forbid-dom-props");
  });

  test("empty style object still fails", async () => {
    const msgs = await lint(
      `export default function Page() {\n  return <span style={{}} />;\n}\n`,
    );
    expect(errorRules(msgs)).toContain("react/forbid-dom-props");
  });

  test("console.log fails with no-console", async () => {
    const msgs = await lint(`export function f(): void {\n  console.log("x");\n}\n`, "lib/__fixture__.ts");
    expect(errorRules(msgs)).toContain("no-console");
  });

  test("console.error and console.warn also fail", async () => {
    const msgs = await lint(
      `export function f(): void {\n  console.error("x");\n  console.warn("y");\n}\n`,
      "lib/__fixture__.ts",
    );
    expect(errorRules(msgs).filter((r) => r === "no-console")).toHaveLength(2);
  });

  test("console is allowed only in lib/log.ts", async () => {
    const code = `export function log(): void {\n  console.log("x");\n}\n`;
    expect(errorRules(await lint(code, "lib/log.ts"))).not.toContain("no-console");
    expect(errorRules(await lint(code, "lib/logger.ts"))).toContain("no-console");
    expect(errorRules(await lint(code, "app/lib/log.ts"))).toContain("no-console");
  });

  test("rules apply in nested route groups and tests too", async () => {
    const msgs = await lint(
      `export default function Page() {\n  return <div style={{ color: "red" }} dangerouslySetInnerHTML={{ __html: "" }} />;\n}\n`,
      "app/(app)/today/page.tsx",
    );
    const rules = errorRules(msgs);
    expect(rules).toContain("react/no-danger");
    expect(rules).toContain("react/forbid-dom-props");
  });

  test("all three violations in one file are all reported", async () => {
    const msgs = await lint(
      `export default function Page() {\n  console.log("x");\n  return <div style={{ color: "red" }} dangerouslySetInnerHTML={{ __html: "" }} />;\n}\n`,
    );
    const rules = errorRules(msgs);
    expect(rules).toEqual(
      expect.arrayContaining(["no-console", "react/no-danger", "react/forbid-dom-props"]),
    );
  });
});
