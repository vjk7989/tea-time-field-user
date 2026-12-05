// T1.7 scaffold checks: dependencies (§2.12), env (§2.1), headers (§2.5),
// tsconfig, .gitignore, Python removal, and the install/typecheck/lint gate.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import nextConfig from "../next.config";

// git check-ignore spawns can be slow under load; the pnpm gate tests set 300 s each.
vi.setConfig({ testTimeout: 30_000 });

const root = path.resolve(__dirname, "..");
const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");

type Pkg = {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};
const pkg = JSON.parse(read("package.json")) as Pkg;

function run(cmd: string, args: string[]) {
  const r = spawnSync(cmd, args, {
    cwd: root,
    encoding: "utf8",
    shell: process.platform === "win32",
    timeout: 300_000,
  });
  return { status: r.status, out: `${r.stdout ?? ""}\n${r.stderr ?? ""}` };
}

function walk(dir: string, skip: Set<string>, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (skip.has(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, skip, acc);
    else acc.push(full);
  }
  return acc;
}
const SKIP = new Set(["node_modules", ".git", ".next", "test-results", "playwright-report", "android"]);

// §2.12
const RUNTIME = [
  "next", "react", "react-dom", "@supabase/ssr", "@supabase/supabase-js", "zod",
  "server-only", "class-variance-authority", "clsx", "tailwind-merge", "lucide-react",
  "@radix-ui/react-slot", "@radix-ui/react-dialog", "@radix-ui/react-label",
  "@radix-ui/react-switch", "sharp",
];
const DEV = [
  "typescript", "@types/node", "@types/react", "@types/react-dom", "tailwindcss",
  "@tailwindcss/postcss", "eslint", "eslint-config-next", "eslint-plugin-react",
  "vitest", "@playwright/test", "@axe-core/playwright",
];
// Justified extra (orchestrator decision): FlatCompat in eslint.config.mjs needs it.
const DEV_EXTRA = ["@eslint/eslintrc"];
const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

describe("package.json (§2.12, AC 2)", () => {
  const all = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies };

  test("every dependency is an exact semver version", () => {
    const bad = Object.entries(all).filter(([, v]) => !EXACT.test(v));
    expect(bad).toEqual([]);
  });

  test("no range / tag / git / url / file / workspace specifiers", () => {
    for (const [name, v] of Object.entries(all)) {
      expect(v, name).not.toMatch(/[\^~*<>|xX]|latest|next|git|https?:|file:|link:|workspace:|npm:/);
    }
  });

  test("runtime dependencies are exactly the §2.12 field set", () => {
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual([...RUNTIME].sort());
  });

  test("dev dependencies are exactly the §2.12 dev set plus @eslint/eslintrc", () => {
    expect(Object.keys(pkg.devDependencies ?? {}).sort()).toEqual([...DEV, ...DEV_EXTRA].sort());
  });

  test("@eslint/eslintrc is an exact-pinned devDependency, not a runtime one", () => {
    expect(pkg.devDependencies?.["@eslint/eslintrc"]).toMatch(EXACT);
    expect(pkg.dependencies ?? {}).not.toHaveProperty("@eslint/eslintrc");
  });

  test("no admin-only or banned packages", () => {
    for (const banned of ["leaflet", "@types/leaflet", "sonner", "msw"]) {
      expect(all).not.toHaveProperty(banned);
    }
  });

  test("no package appears in both dependencies and devDependencies", () => {
    const dev = new Set(Object.keys(pkg.devDependencies ?? {}));
    expect(Object.keys(pkg.dependencies ?? {}).filter((d) => dev.has(d))).toEqual([]);
  });

  test("eslint-config-next matches the next version", () => {
    expect(pkg.devDependencies?.["eslint-config-next"]).toBe(pkg.dependencies?.next);
  });

  test("react and react-dom share a version", () => {
    expect(pkg.dependencies?.["react-dom"]).toBe(pkg.dependencies?.react);
  });

  test("scripts match the brief", () => {
    expect(pkg.scripts).toMatchObject({
      dev: "next dev",
      build: "next build",
      start: "next start",
      typecheck: "tsc --noEmit",
      test: "vitest run",
      e2e: "playwright test",
    });
    expect(pkg.scripts?.lint).toMatch(/^(eslint|next lint)\b/);
  });

  test("config files import only declared packages (no phantom deps)", () => {
    const declared = new Set(Object.keys(all));
    const missing: string[] = [];
    for (const f of ["eslint.config.mjs", "next.config.ts"]) {
      for (const m of read(f).matchAll(/from\s+["']([^"'.][^"']*)["']/g)) {
        const spec = m[1] ?? "";
        if (spec.startsWith("node:")) continue;
        const parts = spec.split("/");
        const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? "");
        if (!declared.has(name)) missing.push(`${f}: ${name}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe("pnpm-lock.yaml", () => {
  test("lockfile exists and is not ignored", () => {
    expect(existsSync(path.join(root, "pnpm-lock.yaml"))).toBe(true);
    expect(run("git", ["check-ignore", "--no-index", "-q", "pnpm-lock.yaml"]).status).toBe(1);
  });

  test("lockfile importer specifiers equal package.json versions", () => {
    const lock = read("pnpm-lock.yaml").replace(/\r\n/g, "\n");
    const all = { ...pkg.dependencies, ...pkg.devDependencies };
    const mismatches: string[] = [];
    for (const [name, v] of Object.entries(all)) {
      const key = name.startsWith("@") ? `'${name}'` : name;
      const re = new RegExp(`\\n {6}${key.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}:\\n {8}specifier: ([^\\n]+)`);
      const spec = lock.match(re)?.[1]?.trim().replace(/^'(.*)'$/, "$1");
      if (spec !== v) mismatches.push(`${name}: lock=${spec ?? "missing"} pkg=${v}`);
    }
    expect(mismatches).toEqual([]);
  });
});

describe("environment (§2.1)", () => {
  const FIELD_VARS = [
    "SUPABASE_URL", "SUPABASE_ANON_KEY", "CSRF_SECRET",
    "FIELD_ASSIST_DATA_KEY", "FIELD_ASSIST_HASH_KEY", "PUBLIC_ORIGIN",
  ];
  const lines = read(".env.example")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));

  test(".env.example lists exactly the field variables", () => {
    const keys = lines.map((l) => l.split("=")[0]);
    expect([...keys].sort()).toEqual([...FIELD_VARS].sort());
  });

  test("every value in .env.example is empty", () => {
    for (const l of lines) expect(l, l).toMatch(/^[A-Z0-9_]+=$/);
  });

  test("no service-role key, no retired Python vars", () => {
    const text = read(".env.example");
    expect(text).not.toMatch(/SERVICE_ROLE/i);
    expect(text).not.toMatch(/SESSION_SECRET|COOKIE_SECURE/);
  });

  test("no public-prefixed (NEXT_ PUBLIC_) env variables anywhere in the repo", () => {
    const needle = "NEXT_" + "PUBLIC_";
    const hits = walk(root, SKIP)
      .filter((f) => !/\.(png|jpe?g|webp|ico|tsbuildinfo)$/.test(f))
      .filter((f) => readFileSync(f, "utf8").includes(needle))
      .map((f) => path.relative(root, f));
    expect(hits).toEqual([]);
  });
});

describe(".gitignore", () => {
  const ignored = (p: string) => run("git", ["check-ignore", "--no-index", "-q", p]).status === 0;

  test.each([
    "node_modules/x/index.js",
    ".next/build-manifest.json",
    ".env",
    ".env.local",
    ".env.production",
    ".env.development.local",
    "release.jks",
    "android/upload.keystore",
    "test-results/screens/mobile/a.png",
    "playwright-report/index.html",
  ])("ignores %s", (p) => {
    expect(ignored(p)).toBe(true);
  });

  test.each([
    ".env.example",
    "package.json",
    "pnpm-lock.yaml",
    "tsconfig.json",
    "next.config.ts",
    "eslint.config.mjs",
    ".gitignore",
    "app/page.tsx",
    "tests/scaffold.test.ts",
  ])("does not ignore %s", (p) => {
    expect(ignored(p)).toBe(false);
  });
});

describe("Python retired (AC 4)", () => {
  test("no .py files or Python project files remain", () => {
    const hits = walk(root, SKIP)
      .map((f) => path.relative(root, f).split(path.sep).join("/"))
      .filter((f) => /\.py$|(^|\/)(pyproject\.toml|requirements\.txt|setup\.cfg|setup\.py)$/.test(f));
    expect(hits).toEqual([]);
  });

  test("Python app folders are gone", () => {
    for (const d of ["app/static", "app/templates", ".pytest_cache"]) {
      expect(existsSync(path.join(root, d)), d).toBe(false);
    }
  });
});

describe("tsconfig.json", () => {
  const ts = JSON.parse(read("tsconfig.json")) as {
    compilerOptions: Record<string, unknown> & { paths?: Record<string, string[]> };
  };

  test("strict and noUncheckedIndexedAccess are on", () => {
    expect(ts.compilerOptions.strict).toBe(true);
    expect(ts.compilerOptions.noUncheckedIndexedAccess).toBe(true);
  });

  test("@/* path alias maps to the repo root", () => {
    expect(ts.compilerOptions.paths?.["@/*"]).toEqual(["./*"]);
  });

  test("no strict sub-flag is switched off", () => {
    for (const f of [
      "noImplicitAny", "strictNullChecks", "strictFunctionTypes",
      "strictBindCallApply", "strictPropertyInitialization", "noImplicitThis",
      "alwaysStrict", "useUnknownInCatchVariables",
    ]) {
      expect(ts.compilerOptions[f], f).not.toBe(false);
    }
  });
});

describe("next.config.ts (§2.5)", () => {
  test("standalone output, no X-Powered-By, 22mb actions, no remote images", () => {
    expect(nextConfig.output).toBe("standalone");
    expect(nextConfig.poweredByHeader).toBe(false);
    expect(nextConfig.experimental?.serverActions?.bodySizeLimit).toBe("22mb");
    expect(nextConfig.images?.remotePatterns).toEqual([]);
    expect(nextConfig.experimental?.serverActions?.allowedOrigins).toBeUndefined();
  });

  async function headersFor(p: string) {
    const rules = (await nextConfig.headers?.()) ?? [];
    const out: Record<string, string> = {};
    for (const r of rules) {
      const src = r.source.replace(/:path\*/, ".*");
      if (new RegExp(`^${src}$`).test(p)) {
        for (const h of r.headers) out[h.key.toLowerCase()] = h.value;
      }
    }
    return out;
  }

  const STATIC: Record<string, string> = {
    "strict-transport-security": "max-age=31536000; includeSubDomains",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "same-origin",
    "permissions-policy": "camera=(self), microphone=(self), geolocation=(self)",
    "cross-origin-opener-policy": "same-origin",
  };

  test.each(["/", "/login", "/today", "/visits/new", "/_next/static/chunks/a.js", "/icons/192.png"])(
    "every §2.5 static header is set on %s",
    async (p) => {
      expect(await headersFor(p)).toMatchObject(STATIC);
    },
  );

  test.each(["/", "/login", "/today", "/api/ping", "/_next/image", "/_next/data/x.json"])(
    "Cache-Control no-store on %s",
    async (p) => {
      expect((await headersFor(p))["cache-control"]).toBe("no-store");
    },
  );

  test.each(["/_next/static/chunks/a.js", "/_next/static/css/b.css", "/icons/192.png"])(
    "no no-store on static asset %s",
    async (p) => {
      expect((await headersFor(p))["cache-control"]).toBeUndefined();
    },
  );

  test("no header key is declared twice within a rule", async () => {
    for (const r of (await nextConfig.headers?.()) ?? []) {
      const keys = r.headers.map((h) => h.key.toLowerCase());
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  test("CSP is not a static header (it lives in middleware with a nonce)", async () => {
    expect(await headersFor("/")).not.toHaveProperty("content-security-policy");
  });
});

describe("gate commands (AC 1), run in order", () => {
  test("pnpm install --frozen-lockfile --offline succeeds", { timeout: 300_000 }, () => {
    const r = run("pnpm", ["install", "--frozen-lockfile", "--offline"]);
    expect(r.status, r.out.slice(-2000)).toBe(0);
  });

  test("pnpm typecheck passes", { timeout: 300_000 }, () => {
    const r = run("pnpm", ["typecheck"]);
    expect(r.status, r.out.slice(-2000)).toBe(0);
  });

  test("pnpm lint passes", { timeout: 300_000 }, () => {
    const r = run("pnpm", ["lint"]);
    expect(r.status, r.out.slice(-2000)).toBe(0);
  });
});
