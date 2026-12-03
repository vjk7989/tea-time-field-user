import { defineConfig, devices } from "@playwright/test";
import { randomBytes } from "node:crypto";

const appPort = Number(process.env.E2E_APP_PORT) || 3100;
const fakePort = Number(process.env.E2E_FAKE_PORT) || 54329;

const ORIGIN = `http://localhost:${appPort}`;

const b64 = (n: number) => randomBytes(n).toString("base64");
// Shared with the test workers (they inherit this env), so specs can mint valid CSRF tokens.
process.env.E2E_CSRF_SECRET ??= b64(48);

// Production run (default): `pnpm build && pnpm start -p 3100`. The /__ui-fixtures page 404s there,
// so ui-overlays.spec.ts only runs with E2E_DEV=1, which serves `pnpm dev -p 3100` instead.
const dev = process.env.E2E_DEV === "1";

export default defineConfig({
  testDir: "e2e",
  // Dev-only specs (they drive /__ui-fixtures pages that 404 in production).
  testIgnore: dev ? [] : ["**/ui-overlays.spec.ts", "**/geo-capture*.spec.ts", "**/recorder*.spec.ts", "**/tracker*.spec.ts"],
  outputDir: "test-results/artifacts",
  fullyParallel: true,
  reporter: "list",
  use: {
    baseURL: ORIGIN,
    channel: "chrome",
    launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
  },
  projects: [
    { name: "mobile", use: { ...devices["Pixel 7"], channel: "chrome", viewport: { width: 375, height: 812 }, hasTouch: true } },
    { name: "desktop", use: { viewport: { width: 1280, height: 800 } } },
  ],
  webServer: [
    {
      command: "node tests/fake-supabase/server.ts",
      url: `http://127.0.0.1:${fakePort}/__fake/health`,
      reuseExistingServer: false,
    },
    {
      command: dev ? `pnpm dev -p ${appPort}` : `pnpm build && pnpm start -p ${appPort}`,
      url: ORIGIN,
      reuseExistingServer: false,
      timeout: 300_000,
      env: {
        SUPABASE_URL: `http://127.0.0.1:${fakePort}`,
        PUBLIC_ORIGIN: ORIGIN,
        SUPABASE_ANON_KEY: "canary-anon-key",
        CSRF_SECRET: process.env.E2E_CSRF_SECRET,
        FIELD_ASSIST_DATA_KEY: b64(32),
        FIELD_ASSIST_HASH_KEY: b64(48),
      },
    },
  ],
});
