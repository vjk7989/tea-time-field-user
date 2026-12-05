// T2.5b: the finishWork Server Action against the fake Supabase.
import { randomBytes, randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { createFake } from "./fake-supabase/handler.ts";

vi.mock("server-only", () => ({}));
let currentDb: SupabaseClient;
const revalidated: unknown[][] = [];
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ origin: "https://field.test", host: "field.test" }),
  cookies: async () => ({ getAll: () => [], set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: (...a: unknown[]) => void revalidated.push(a) }));
vi.mock("@/lib/supabase/server", async (orig) => ({ ...(await orig<typeof import("@/lib/supabase/server")>()), createSupabase: async () => currentDb }));

const b64 = (n: number) => randomBytes(n).toString("base64");
vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:54329");
vi.stubEnv("SUPABASE_ANON_KEY", "k");
vi.stubEnv("CSRF_SECRET", b64(48));
vi.stubEnv("FIELD_ASSIST_DATA_KEY", b64(32));
vi.stubEnv("FIELD_ASSIST_HASH_KEY", b64(48));
vi.stubEnv("PUBLIC_ORIGIN", "https://field.test");

const { finishWork } = await import("@/app/(app)/today/finish-actions");

async function world() {
  const fake = createFake({ anonKey: "k" });
  const u = fake.addUser({ email: `t${randomUUID().slice(0, 8)}@x.test`, password: "pw", role: "officer" });
  fake.state.tables.profiles = [{ id: u.id, username: "karthik", full_name: "Karthik", role: "officer", hq: "Chennai", active: true }];
  const db = createClient("http://127.0.0.1:54329", "k", { global: { fetch: fake.fetch }, auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  expect((await db.auth.signInWithPassword({ email: u.email, password: "pw" })).error).toBeNull();
  currentDb = db;
  let report: Record<string, unknown> | null = null;
  fake.rpc("finish_work", () => (report ??= { sent_at: "2026-12-02T12:00:00Z", sent_via: "finish" }));
  return { fake, u };
}
const finishCalls = (f: Awaited<ReturnType<typeof world>>["fake"]) => f.calls.filter((c) => c.path.endsWith("/rpc/finish_work"));

describe("finishWork", () => {
  it("calls finish_work once and refreshes the layout", async () => {
    const { fake } = await world();
    expect(await finishWork()).toBeUndefined();
    expect(finishCalls(fake)).toHaveLength(1);
    expect(revalidated.at(-1)).toEqual(["/", "layout"]);
  });

  it("a second call returns the same report and is not an error", async () => {
    const { fake } = await world();
    expect(await finishWork()).toBeUndefined();
    expect(await finishWork()).toBeUndefined();
    const a = await currentDb.rpc("finish_work");
    const b = await currentDb.rpc("finish_work");
    expect(a.data).toEqual(b.data);
    expect(finishCalls(fake)).toHaveLength(4);
  });

  it("not_started gives friendly text", async () => {
    const { fake } = await world();
    fake.rpc("finish_work", () => {
      throw new Error("not_started");
    });
    expect(await finishWork()).toEqual({ error: "You have not started work today" });
  });

  it("is limited to 5 per minute", async () => {
    await world();
    for (let i = 0; i < 5; i++) await finishWork();
    expect(await finishWork()).toEqual({ error: "Too many attempts, try again in a minute" });
  });
});
