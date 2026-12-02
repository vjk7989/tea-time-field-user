import { defineConfig, devices } from "@playwright/test";
import { randomBytes } from "node:crypto";

const b64 = (n: number) => randomBytes(n).toString("base64");

// Production run (default): `pnpm build && pnpm start -p 3100`. The /__ui-fixtures page 404s there,
// so ui-overlays.spec.ts only runs with E2E_DEV=1, which serves `pnpm dev -p 3100` instead.
const dev = process.env.E2E_DEV === "1";

export default defineConfig({
  testDir: "e2e",
  testIgnore: dev ? [] : ["**/ui-overlays.spec.ts"],
  outputDir: "test-results/artifacts",
  fullyParallel: true,
  reporter: "list",
  use: {
    baseURL: "http://127.0.0.1:3100",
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
      url: "http://127.0.0.1:54329/__fake/health",
      reuseExistingServer: !process.env.CI,
    },
    {
      command: dev ? "pnpm dev -p 3100" : "pnpm build && pnpm start -p 3100",
      url: "http://127.0.0.1:3100",
      reuseExistingServer: !process.env.CI,
      timeout: 300_000,
      env: {
        SUPABASE_URL: "http://127.0.0.1:54329",
        SUPABASE_ANON_KEY: "canary-anon-key",
        CSRF_SECRET: b64(48),
        FIELD_ASSIST_DATA_KEY: b64(32),
        FIELD_ASSIST_HASH_KEY: b64(48),
      },
    },
  ],
});
