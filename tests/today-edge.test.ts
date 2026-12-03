// T2.2 edge cases: start-work form limits (accuracy 100 / 100.01, 120 s freshness, future fix, clock skew 60/61 s
// and 12 h), the startWork Server Action (origin, anonymous/admin/inactive, rate limit, double submit, finished
// day, timeout, no RPC without a fresh fix), the Today page markup in each state (exact texts, disabled controls,
// IST times, totals versus rows, en-IN lakh/crore, escaping, no style attributes, error page instead of a
// redirect), and the (app) layout tracker/banner mount. The page is rendered with react-dom/server (no DOM lib).
import { randomBytes, randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFake, type Fake } from "./fake-supabase/handler.ts";

vi.mock("server-only", () => ({}));
vi.mock("react", async (orig) => ({ ...(await orig<typeof import("react")>()), cache: <T,>(f: T) => f }));

let currentDb: SupabaseClient;
let reqHeaders = new Headers();
class Redirect extends Error {
  constructor(readonly url: string) {
    super(`redirect:${url}`);
  }
}
const revalidated: unknown[][] = [];
vi.mock("next/headers", () => ({
  headers: async () => reqHeaders,
  cookies: async () => ({ getAll: () => [], set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirect(url);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: (...a: unknown[]) => void revalidated.push(a) }));
vi.mock("@/lib/supabase/server", async (orig) => ({ ...(await orig<typeof import("@/lib/supabase/server")>()), createSupabase: async () => currentDb }));
vi.mock("@/app/(auth)/login/actions", () => ({ logout: async () => undefined }));

const ORIGIN = "https://field.test";
const b64 = (n: number) => randomBytes(n).toString("base64");
vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:54329");
vi.stubEnv("SUPABASE_ANON_KEY", "k");
vi.stubEnv("CSRF_SECRET", b64(48));
vi.stubEnv("FIELD_ASSIST_DATA_KEY", b64(32));
vi.stubEnv("FIELD_ASSIST_HASH_KEY", b64(48));
vi.stubEnv("PUBLIC_ORIGIN", ORIGIN);

const { UploadRejected } = await import("@/lib/uploads");
const { istToday } = await import("@/lib/ist");
const { MSG_NO_LOCATION, parseStartForm } = await import("@/lib/today");
const { startWork } = await import("@/app/(app)/today/actions");
const { default: TodayPage } = await import("@/app/(app)/today/page");
const { default: AppLayout } = await import("@/app/(app)/layout");
const { Tracker } = await import("@/components/tracker");
const { LocationBanner } = await import("@/components/location-banner");

const NOW = new Date("2026-12-02T04:30:00Z"); // 10:00 IST
const H12 = 12 * 3600_000;
const UNAVAILABLE = "Service unavailable. Please try again shortly";
const LIMITED = "Too many attempts, try again in a minute";
const FINISHED = "Your day is already finished";

// ------------------------------------------------------------------------------------------------ helpers
function form(over: Record<string, string | null> = {}, now = NOW, clientOffsetMs = 0, fixAgeMs = 5_000): FormData {
  const client = now.getTime() - clientOffsetMs; // the phone's clock
  const iso = (ms: number) => new Date(ms).toISOString();
  const base: Record<string, string> = {
    fix_lat: "13.0418",
    fix_lng: "80.2341",
    fix_acc: "12",
    fix_taken_at: iso(client - fixAgeMs),
    fix_fix_at: iso(client - fixAgeMs),
    client_now: iso(client),
  };
  const fd = new FormData();
  for (const [k, v] of Object.entries({ ...base, ...over })) if (v !== null) fd.set(k, v);
  return fd;
}
const reason = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof UploadRejected ? e.reason : "other";
  }
  return "none";
};

function world(role = "officer", active = true) {
  const fake = createFake({ anonKey: "k" });
  const u = fake.addUser({ email: `t${randomUUID().slice(0, 8)}@x.test`, password: "pw", role });
  fake.state.tables.profiles = [{ id: u.id, username: "karthik", full_name: "Karthik Subramanian", role, hq: "Chennai", active }];
  const db = createClient("http://127.0.0.1:54329", "k", {
    global: { fetch: fake.fetch },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  return { fake, u, db };
}
async function signedIn(w = world()) {
  expect((await w.db.auth.signInWithPassword({ email: w.u.email, password: "pw" })).error).toBeNull();
  currentDb = w.db;
  return w;
}
type W = Awaited<ReturnType<typeof signedIn>>;
const OTHER = "00000000-0000-4000-8000-0000000000b2";
const day = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  full_name: "Karthik Subramanian",
  hq: "Chennai",
  beat: "T. Nagar – Pondy Bazaar",
  distributor_name: "Sri Balaji Agencies",
  joint_working: false,
  joint_role: null,
  joint_name: null,
  checked_in_at: "2026-12-02T03:42:00Z", // 09:12 IST
  work_started_at: null,
  work_ended_at: null,
  location_off_since: null,
  status: "checked_in",
  ...over,
});
const WORKING = { work_started_at: "2026-12-02T04:00:00Z", status: "working" };
const FINISHED_DAY = { work_started_at: "2026-12-02T04:00:00Z", work_ended_at: "2026-12-02T12:12:00Z", status: "finished" }; // 17:42 IST
let seq = 0;
const visit = (officer: string, over: Record<string, unknown> = {}) => {
  seq += 1;
  return {
    id: `v${String(seq).padStart(4, "0")}`,
    officer_id: officer,
    work_date: istToday(),
    created_at: new Date(Date.now() - 3_600_000 + seq * 1_000).toISOString(),
    shop_name: `Shop ${seq}`,
    shopkeeper_name: "Murugan",
    outcome: "order",
    order_value: 1000,
    ...over,
  };
};
/** A stateful start_work like the SQL: checked in, not finished, idempotent, input range/freshness checks. */
function sqlLikeStartWork(w: W) {
  w.fake.rpc("start_work", (a, { user }) => {
    const row = (w.fake.state.tables.employee_today_v ?? []).find((r) => r.id === user?.id);
    if (!row?.checked_in_at) throw new Error("not_checked_in");
    if (row.work_ended_at) throw new Error("day_finished");
    if (row.work_started_at) return row.work_started_at;
    const fix = Date.parse(String(a.p_fix_at));
    const acc = Number(a.p_accuracy);
    if (!(acc > 0 && acc <= 100) || !(fix >= Date.now() - 120_000 && fix <= Date.now() + 60_000)) throw new Error("bad_input");
    row.work_started_at = new Date().toISOString();
    return row.work_started_at;
  });
}
const rpcCalls = (f: Fake) => f.calls.filter((c) => c.path === "/rest/v1/rpc/start_work");
async function act(fd: FormData): Promise<{ redirect?: string; error?: string; thrown?: string; ok?: true }> {
  try {
    const r = await startWork(fd);
    return r ? { error: r.error } : { ok: true };
  } catch (e) {
    if (e instanceof Redirect) return { redirect: e.url };
    return { thrown: e instanceof Error ? e.message : String(e) };
  }
}
const liveForm = (over: Record<string, string | null> = {}, offset = 0, age = 5_000) => form(over, new Date(), offset, age);

async function page(): Promise<{ html: string; text: string } | { redirect: string } | { thrown: string }> {
  try {
    const html = renderToStaticMarkup((await TodayPage()) as ReactElement);
    const text = html
      .replace(/<[^>]+>/g, " ")
      .replace(/&#x27;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&")
      .replace(/\s+/g, " ");
    return { html, text };
  } catch (e) {
    if (e instanceof Redirect) return { redirect: e.url };
    return { thrown: e instanceof Error ? e.message : String(e) };
  }
}
async function rendered() {
  const p = await page();
  if (!("html" in p)) throw new Error(`page did not render: ${JSON.stringify(p)}`);
  return p;
}
/** The <li> cards' order badges, e.g. ["Order ₹1,000", "Not converted"]. */
const badges = (html: string) => [...html.matchAll(/<li[^>]*>.*?<\/li>/g)].map((m) => /<span class="shrink-0[^"]*">([^<]*)<\/span>/.exec(m[0])?.[1] ?? "");
const rupees = (s: string) => Number(s.replace(/[^\d]/g, ""));
const kpi = (text: string, k: string) => new RegExp(`${k} (\\S+)`).exec(text)?.[1];

beforeEach(() => {
  reqHeaders = new Headers({ origin: ORIGIN, host: "field.test" });
  revalidated.length = 0;
});

// ------------------------------------------------------------------------------------------------ form limits
describe("parseStartForm limits", () => {
  it("accuracy 100 m is accepted; 100.01, 0, negative, empty and NaN are rejected", () => {
    expect(parseStartForm(form({ fix_acc: "100" }), NOW).acc).toBe(100);
    for (const v of ["100.01", "0", "-5", "", "NaN", "1e2", "Infinity"]) expect(reason(() => parseStartForm(form({ fix_acc: v }), NOW)), v).toBe("geo");
  });
  it("a fix 120 s old is accepted; 120.001 s and 121 s are rejected", () => {
    expect(reason(() => parseStartForm(form({}, NOW, 0, 120_000), NOW))).toBe("none");
    expect(reason(() => parseStartForm(form({}, NOW, 0, 120_001), NOW))).toBe("geo");
    expect(reason(() => parseStartForm(form({}, NOW, 0, 121_000), NOW))).toBe("geo");
  });
  it("a fix in the future: +60 s accepted, +60.001 s rejected; fix_at more than 5 s after taken_at rejected", () => {
    expect(reason(() => parseStartForm(form({}, NOW, 0, -60_000), NOW))).toBe("none");
    expect(reason(() => parseStartForm(form({}, NOW, 0, -60_001), NOW))).toBe("geo");
    const t = NOW.getTime() - 5_000;
    expect(reason(() => parseStartForm(form({ fix_fix_at: new Date(t + 5_001).toISOString() }), NOW))).toBe("geo");
  });
  it("clock skew: 60 s is not corrected, 61 s is corrected, 12 h corrected both ways, 12 h + 1 ms is a clock error", () => {
    expect(parseStartForm(form({}, NOW, 60_000), NOW).fixAt.getTime()).toBe(NOW.getTime() - 65_000);
    expect(parseStartForm(form({}, NOW, 61_000), NOW).fixAt.getTime()).toBe(NOW.getTime() - 5_000);
    expect(parseStartForm(form({}, NOW, -61_000), NOW).fixAt.getTime()).toBe(NOW.getTime() - 5_000);
    expect(parseStartForm(form({}, NOW, H12), NOW).fixAt.getTime()).toBe(NOW.getTime() - 5_000);
    expect(parseStartForm(form({}, NOW, -H12), NOW).fixAt.getTime()).toBe(NOW.getTime() - 5_000);
    expect(reason(() => parseStartForm(form({}, NOW, H12 + 1), NOW))).toBe("clock");
    expect(reason(() => parseStartForm(form({}, NOW, -H12 - 1), NOW))).toBe("clock");
  });
  it("empty form, missing client_now, malformed timestamps and null island", () => {
    expect(reason(() => parseStartForm(new FormData(), NOW))).toBe("clock");
    expect(reason(() => parseStartForm(form({ client_now: "" }), NOW))).toBe("clock");
    expect(reason(() => parseStartForm(form({ fix_taken_at: "2026-12-02T04:29:55" }), NOW))).toBe("geo");
    expect(reason(() => parseStartForm(form({ fix_fix_at: "" }), NOW))).toBe("geo");
    expect(reason(() => parseStartForm(form({ fix_lat: "0.009", fix_lng: "-0.009" }), NOW))).toBe("geo");
    expect(reason(() => parseStartForm(form({ fix_lat: "0.01", fix_lng: "0" }), NOW))).toBe("none");
  });
});

// ------------------------------------------------------------------------------------------------ the action
describe("startWork action", () => {
  async function ready(over: Record<string, unknown> = {}) {
    const w = await signedIn();
    w.fake.state.tables.employee_today_v = [day(w.u.id, over), day(OTHER)];
    sqlLikeStartWork(w);
    return w;
  }

  it("success: one RPC with the fix, the layout is revalidated, the row is working", async () => {
    const w = await ready();
    expect(await act(liveForm())).toEqual({ ok: true });
    const c = rpcCalls(w.fake);
    expect(c).toHaveLength(1);
    expect(c[0]!.body).toMatchObject({ p_lat: 13.0418, p_lng: 80.2341, p_accuracy: 12 });
    expect(c[0]!.authorization).toMatch(/^Bearer ey/); // the user's JWT, not the anon key
    expect(revalidated).toEqual([["/", "layout"]]);
    expect(w.fake.state.tables.employee_today_v![0]!.work_started_at).toBeTruthy();
    expect(w.fake.state.tables.employee_today_v![1]!.work_started_at).toBeNull(); // the other officer is untouched
  });

  it("double click / two tabs: both succeed, the start time is set once (idempotent)", async () => {
    const w = await ready();
    const [a, b] = await Promise.all([act(liveForm()), act(liveForm())]);
    expect(a).toEqual({ ok: true });
    expect(b).toEqual({ ok: true });
    const first = w.fake.state.tables.employee_today_v![0]!.work_started_at;
    expect(await act(liveForm())).toEqual({ ok: true });
    expect(w.fake.state.tables.employee_today_v![0]!.work_started_at).toBe(first);
  });

  it("geolocation denied (no fix fields): location text, no RPC", async () => {
    const w = await ready();
    expect(await act(liveForm({ fix_lat: "", fix_lng: "", fix_acc: "", fix_taken_at: "", fix_fix_at: "" }))).toEqual({ error: MSG_NO_LOCATION });
    expect(rpcCalls(w.fake)).toEqual([]);
  });

  it("a 121 s old fix is rejected by the server: location text, no RPC", async () => {
    const w = await ready();
    expect(await act(liveForm({}, 0, 121_000))).toEqual({ error: MSG_NO_LOCATION });
    expect(rpcCalls(w.fake)).toEqual([]);
  });

  it("accuracy 100 starts; 100.01 is refused without an RPC", async () => {
    const w = await ready();
    expect(await act(liveForm({ fix_acc: "100.01" }))).toEqual({ error: MSG_NO_LOCATION });
    expect(rpcCalls(w.fake)).toEqual([]);
    expect(await act(liveForm({ fix_acc: "100" }))).toEqual({ ok: true });
  });

  it("a fix 61 s in the future is refused without an RPC", async () => {
    const w = await ready();
    expect(await act(liveForm({}, 0, -61_000))).toEqual({ error: MSG_NO_LOCATION });
    expect(rpcCalls(w.fake)).toEqual([]);
  });

  it("clock skew of 61 s and 12 h: corrected, the RPC gets a server-time fix and starts", async () => {
    for (const skew of [61_000, -61_000, H12 - 1_000, -H12 + 1_000]) {
      const w = await ready();
      expect(await act(liveForm({}, skew)), String(skew)).toEqual({ ok: true });
      const fixAt = Date.parse(String((rpcCalls(w.fake)[0]!.body as { p_fix_at: string }).p_fix_at));
      expect(Math.abs(Date.now() - 5_000 - fixAt), String(skew)).toBeLessThan(2_000);
    }
  });

  it("clock skew of 12 h + 1 s: clock text, no RPC", async () => {
    const w = await ready();
    expect(await act(liveForm({}, H12 + 1_000))).toEqual({ error: "Your phone clock looks wrong. Fix the date and time" });
    expect(rpcCalls(w.fake)).toEqual([]);
  });

  it("AC2: a stale fix_at (124 s) with a fresh taken_at is refused without an RPC call", async () => {
    const w = await ready();
    const n = Date.now();
    const r = await act(liveForm({ fix_taken_at: new Date(n - 5_000).toISOString(), fix_fix_at: new Date(n - 119_000 - 5_000).toISOString() }));
    expect(r).toEqual({ error: MSG_NO_LOCATION });
    expect(rpcCalls(w.fake)).toEqual([]); // the 120 s freshness must apply to the fix sent as p_fix_at
  });

  it("already finished: no start, friendly text, no revalidate", async () => {
    const w = await ready(FINISHED_DAY);
    expect(await act(liveForm())).toEqual({ error: FINISHED });
    expect(w.fake.state.tables.employee_today_v![0]!.work_started_at).toBe(FINISHED_DAY.work_started_at);
    expect(revalidated).toEqual([]);
  });

  it("not checked in: redirect to /checkin", async () => {
    await ready({ checked_in_at: null });
    expect(await act(liveForm())).toEqual({ redirect: "/checkin" });
  });

  it("the 6th attempt in a minute is rate-limited and makes no RPC; another officer is not affected", async () => {
    const w = await ready();
    for (let i = 0; i < 5; i++) expect(await act(liveForm({ fix_lat: null }))).toEqual({ error: MSG_NO_LOCATION });
    expect(await act(liveForm())).toEqual({ error: LIMITED });
    expect(rpcCalls(w.fake)).toEqual([]);
    const w2 = await ready();
    expect(await act(liveForm())).toEqual({ ok: true });
    expect(rpcCalls(w2.fake)).toHaveLength(1);
  });

  it("a PostgREST timeout on the RPC: the unavailable text, nothing revalidated", async () => {
    const w = await ready();
    w.fake.failNext("/rest/v1/rpc/start_work", { timeout: true });
    expect(await act(liveForm())).toEqual({ error: UNAVAILABLE });
    expect(revalidated).toEqual([]);
  });

  it("a 500 or an internal error message never leaks", async () => {
    const w = await ready();
    w.fake.failNext("/rest/v1/rpc/start_work", { status: 500 });
    const a = await act(liveForm());
    w.fake.rpc("start_work", () => {
      throw new Error('relation "public.attendance" does not exist');
    });
    const b = await act(liveForm());
    for (const r of [a, b]) {
      expect(r.error).toMatch(/^(Could not start work. Please try again|Service unavailable. Please try again shortly)$/);
    }
  });

  for (const [why, h] of [
    ["missing Origin", { host: "field.test" }],
    ["Origin: null", { origin: "null", host: "field.test" }],
    ["foreign Origin", { origin: "https://evil.test", host: "field.test" }],
    ["cross-site fetch", { origin: ORIGIN, host: "field.test", "sec-fetch-site": "cross-site" }],
  ] as const) {
    it(`${why}: refused, no RPC, not counted by the limiter`, async () => {
      const w = await ready();
      reqHeaders = new Headers(h);
      const r = await act(liveForm());
      expect(r.ok).toBeUndefined();
      expect(r.redirect).toBeUndefined();
      expect(r.thrown).toBe("forbidden_origin");
      expect(rpcCalls(w.fake)).toEqual([]);
    });
  }

  it("anonymous: /login, no RPC", async () => {
    const w = world();
    currentDb = w.db;
    sqlLikeStartWork(w as W);
    expect(await act(liveForm())).toEqual({ redirect: "/login" });
    expect(rpcCalls(w.fake)).toEqual([]);
  });

  it("admin session: /login?e=role, no RPC", async () => {
    const w = await signedIn(world("admin"));
    sqlLikeStartWork(w);
    expect(await act(liveForm())).toEqual({ redirect: "/login?e=role" });
    expect(rpcCalls(w.fake)).toEqual([]);
  });

  it("inactive officer: /login?e=inactive, no RPC", async () => {
    const w = await signedIn(world("officer", false));
    sqlLikeStartWork(w);
    expect(await act(liveForm())).toEqual({ redirect: "/login?e=inactive" });
    expect(rpcCalls(w.fake)).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------ page markup
describe("Today page: states", () => {
  async function at(over: Record<string, unknown>, visits: (uid: string) => Record<string, unknown>[] = () => []) {
    const w = await signedIn();
    w.fake.state.tables.employee_today_v = [day(OTHER, WORKING), day(w.u.id, over)];
    w.fake.state.tables.visits_v = [visit(OTHER, { shop_name: "Hidden Other Officer Shop", order_value: 99999 }), ...visits(w.u.id)];
    return w;
  }

  it("not started: Start work disabled (no fix yet), Add shop visit disabled button with the hint, check-in time in IST", async () => {
    await at({});
    const { html, text } = await rendered();
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Start work<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Add shop visit<\/button>/);
    expect(html).not.toContain('href="/visits/new"');
    expect(text).toContain("Tap Start work to add visits");
    expect(text).toContain("Checked in 09:12");
    expect(text).not.toContain("Working ·");
    expect(text).not.toContain("Finish work");
  });

  it("working: pill, Finish work → /today#finish-confirm, Add shop visit is a /visits/new link with data-needs-geo", async () => {
    await at(WORKING);
    const { html, text } = await rendered();
    expect(text).toContain("Working · location on");
    expect(html).toMatch(/<a[^>]*href="\/today#finish-confirm"[^>]*>Finish work<\/a>/);
    const add = /<a[^>]*>Add shop visit<\/a>/.exec(html)?.[0] ?? "";
    expect(add).toContain('href="/visits/new"');
    expect(add).toContain("data-needs-geo");
    expect(html).toContain('id="finish-confirm"');
    expect(text).not.toContain("Start work");
    expect(text).not.toContain("Tap Start work");
  });

  it("working with location_off_since set: 'location off', Add shop visit is a disabled button with no href or data-needs-geo", async () => {
    await at({ ...WORKING, location_off_since: "2026-12-02T04:10:00Z" });
    const { html, text } = await rendered();
    expect(text).toContain("Working · location off");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Add shop visit<\/button>/);
    expect(html).not.toContain('href="/visits/new"');
    expect(/<button[^>]*>Add shop visit/.exec(html)![0]).not.toContain("data-needs-geo");
    expect(html).toMatch(/href="\/today#finish-confirm"/); // Finish stays reachable
  });

  it("finished: 'Day finished · report sent 17:42' (IST), no Start, no Add shop visit", async () => {
    await at(FINISHED_DAY);
    const { text } = await rendered();
    expect(text).toContain("Day finished · report sent 17:42");
    expect(text).not.toContain("Start work");
    expect(text).not.toContain("Add shop visit");
    expect(text).not.toContain("Working ·");
  });

  it("finished wins over a stale location_off_since; not started ignores it", async () => {
    await at({ ...FINISHED_DAY, location_off_since: "2026-12-02T04:10:00Z" });
    expect((await rendered()).text).toContain("Day finished · report sent");
    await at({ location_off_since: "2026-12-02T04:10:00Z" });
    expect((await rendered()).text).toContain("Tap Start work to add visits");
  });

  it("not checked in (the real view's row with null attendance) redirects to /checkin", async () => {
    await at({ checked_in_at: null, status: "not_checked_in", beat: null, distributor_name: null, joint_working: null });
    expect(await page()).toEqual({ redirect: "/checkin" });
  });

  it("no view row: the error page (throws), never a redirect", async () => {
    const w = await signedIn();
    w.fake.state.tables.employee_today_v = [day(OTHER, WORKING)];
    expect(await page()).toEqual({ thrown: "today_unavailable" });
  });

  it("a PostgREST timeout on employee_today_v or visits_v: the error page, not a redirect", async () => {
    const w = await at(WORKING, (u) => [visit(u)]);
    for (let i = 0; i < 4; i++) w.fake.failNext("/rest/v1/employee_today_v", { timeout: true });
    const a = await page();
    expect("thrown" in a && !("redirect" in a)).toBe(true);
    for (let i = 0; i < 4; i++) w.fake.failNext("/rest/v1/visits_v", { timeout: true });
    const b = await page();
    expect("thrown" in b && !("redirect" in b)).toBe(true);
  }, 30_000);

  it("every query carries the user JWT and the officer filter", async () => {
    const w = await at(WORKING, (u) => [visit(u)]);
    await rendered();
    const q = w.fake.calls.filter((c) => c.path === "/rest/v1/employee_today_v" || c.path === "/rest/v1/visits_v");
    expect(q.length).toBeGreaterThanOrEqual(2);
    for (const c of q) {
      expect(c.authorization).toMatch(/^Bearer ey/);
      expect(c.authorization).not.toBe("Bearer k");
      expect(decodeURIComponent(c.search)).toContain(c.path.endsWith("visits_v") ? `officer_id=eq.${w.u.id}` : `id=eq.${w.u.id}`);
    }
  });
});

describe("Today page: visits and totals", () => {
  async function with_(rows: (uid: string) => Record<string, unknown>[], over: Record<string, unknown> = WORKING) {
    const w = await signedIn();
    w.fake.state.tables.employee_today_v = [day(w.u.id, over), day(OTHER, WORKING)];
    w.fake.state.tables.visits_v = [visit(OTHER, { shop_name: "Hidden Other Officer Shop", order_value: 777 }), ...rows(w.u.id)];
    return { w, ...(await rendered()) };
  }

  it("zero visits: 'Today's visits (0)', KPIs 0 / 0 / ₹0, no list items", async () => {
    const { html, text } = await with_(() => []);
    expect(text).toContain("Today's visits (0)");
    expect(kpi(text, "Visits")).toBe("0");
    expect(kpi(text, "Orders")).toBe("0");
    expect(kpi(text, "Order value")).toBe("₹0");
    expect(html).not.toContain("<li");
    expect(text).not.toContain("Hidden Other Officer Shop");
  });

  it("a null order value on an order shows 'Order ₹0' and counts as an order", async () => {
    const { html, text } = await with_((u) => [visit(u, { order_value: null }), visit(u, { outcome: "not_converted", order_value: null })]);
    expect(badges(html).sort()).toEqual(["Not converted", "Order ₹0"]);
    expect(kpi(text, "Orders")).toBe("1");
    expect(kpi(text, "Order value")).toBe("₹0");
  });

  it("newest first by instant, even with mixed UTC/+05:30 timestamps; other officer and yesterday absent", async () => {
    const { text } = await with_((u) => [
      visit(u, { shop_name: "Middle", created_at: "2026-12-02T09:30:00+05:30" }), // 04:00Z
      visit(u, { shop_name: "Newest", created_at: "2026-12-02T04:30:00Z" }),
      visit(u, { shop_name: "Oldest", created_at: "2026-12-02T03:50:00Z" }),
      visit(u, { shop_name: "Yesterday", work_date: "2000-01-01" }),
    ]);
    const order = ["Newest", "Middle", "Oldest"].map((s) => text.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text).not.toContain("Yesterday");
    expect(text).not.toContain("Hidden Other Officer Shop");
    expect(text).toContain("Today's visits (3)");
  });

  it("100 visits: 100 cards, KPIs equal the row sums", async () => {
    const { html, text } = await with_((u) => Array.from({ length: 100 }, (_, i) => visit(u, i % 4 === 0 ? { outcome: "not_converted", order_value: null } : { order_value: "2500.00" })));
    const b = badges(html);
    expect(b).toHaveLength(100);
    expect(text).toContain("Today's visits (100)");
    expect(kpi(text, "Visits")).toBe("100");
    expect(Number(kpi(text, "Orders"))).toBe(b.filter((x) => x.startsWith("Order")).length);
    expect(kpi(text, "Order value")).toBe("₹1,87,500");
    expect(rupees(kpi(text, "Order value")!)).toBe(b.filter((x) => x.startsWith("Order")).reduce((s, x) => s + rupees(x), 0));
  });

  it("en-IN grouping at a lakh and a crore", async () => {
    const lakh = await with_((u) => [visit(u, { order_value: 100000 })]);
    expect(badges(lakh.html)).toEqual(["Order ₹1,00,000"]);
    expect(kpi(lakh.text, "Order value")).toBe("₹1,00,000");
    const crore = await with_((u) => [visit(u, { order_value: "9999999.00" }), visit(u, { order_value: 1 })]);
    expect(kpi(crore.text, "Order value")).toBe("₹1,00,00,000");
    expect(badges(crore.html).sort()).toEqual(["Order ₹1", "Order ₹99,99,999"]);
  });

  it("AC4: with paise (numeric(12,2)) the shown order values still add up to the KPI", async () => {
    const { html, text } = await with_((u) => [visit(u, { order_value: "100.50" }), visit(u, { order_value: "100.50" })]);
    const rows = badges(html).reduce((s, x) => s + rupees(x), 0);
    expect(rupees(kpi(text, "Order value")!)).toBe(rows);
  });

  it("HTML/script in shop, shopkeeper, beat and distributor is escaped text", async () => {
    const evil = { beat: `"><img src=x onerror=alert(1)>`, distributor_name: "<script>alert(2)</script>", hq: "<b>HQ</b>" };
    const { html, text } = await with_((u) => [visit(u, { shop_name: "<script>alert(3)</script>", shopkeeper_name: "<iframe src=//evil>" })], { ...WORKING, ...evil });
    for (const raw of ["<script>alert(", "<img src=x", "<iframe", "<b>HQ</b>"]) expect(html).not.toContain(raw);
    for (const s of [evil.beat, evil.distributor_name, "<script>alert(3)</script>", "<iframe src=//evil>", "<b>HQ</b>"]) expect(text).toContain(s);
  });

  it("no inline style attributes in any state", async () => {
    for (const over of [{}, WORKING, { ...WORKING, location_off_since: "2026-12-02T04:10:00Z" }, FINISHED_DAY]) {
      const { html } = await with_((u) => [visit(u)], over);
      expect(html, JSON.stringify(over)).not.toMatch(/\sstyle=/);
    }
  });
});

// ------------------------------------------------------------------------------------------------ layout mount
describe("(app) layout: tracker and banner", () => {
  type El = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
  const all = (node: unknown, out: El[] = []): El[] => {
    if (Array.isArray(node)) node.forEach((n) => all(n, out));
    else if (isValidElement(node)) {
      const e = node as unknown as El;
      out.push(e);
      all(e.props.children, out);
    }
    return out;
  };
  async function mount(over: Record<string, unknown> | null, fail = false) {
    const w = await signedIn();
    w.fake.state.tables.employee_today_v = over ? [day(w.u.id, over), day(OTHER, WORKING)] : [day(OTHER, WORKING)];
    if (fail) for (let i = 0; i < 4; i++) w.fake.failNext("/rest/v1/employee_today_v", { timeout: true });
    const els = all(await AppLayout({ children: null }));
    return {
      tracker: els.filter((e) => e.type === Tracker),
      banner: els.filter((e) => e.type === LocationBanner),
      meta: els.find((e) => e.type === "meta" && e.props.name === "csrf-token"),
    };
  }

  it("working: one Tracker mode=track, one banner closed, csrf meta present", async () => {
    const m = await mount(WORKING);
    expect(m.tracker.map((e) => e.props.mode)).toEqual(["track"]);
    expect(m.banner.map((e) => e.props.open)).toEqual([false]);
    expect(String(m.meta?.props.content)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("working with location_off_since: the banner is open from server state", async () => {
    const m = await mount({ ...WORKING, location_off_since: "2026-12-02T04:10:00Z" });
    expect(m.tracker).toHaveLength(1);
    expect(m.banner.map((e) => e.props.open)).toEqual([true]);
  });

  it.each([
    ["not started", {}],
    ["finished", FINISHED_DAY],
    ["finished with stale location_off_since", { ...FINISHED_DAY, location_off_since: "2026-12-02T04:10:00Z" }],
    ["not checked in", { checked_in_at: null }],
  ])("%s: no tracker, no banner, csrf meta still present", async (_n, over) => {
    const m = await mount(over);
    expect(m.tracker).toEqual([]);
    expect(m.banner).toEqual([]);
    expect(m.meta).toBeDefined();
  });

  it("no view row or a view timeout: no tracker, and the layout itself does not throw", async () => {
    expect((await mount(null)).tracker).toEqual([]);
    const m = await mount(WORKING, true);
    expect(m.tracker).toEqual([]);
    expect(m.banner).toEqual([]);
  }, 30_000);
});
