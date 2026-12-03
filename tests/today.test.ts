// T2.2: Today page data (day view, visits, totals), start-work form parsing and service.
import { createClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { createFake, type Fake } from "./fake-supabase/handler.ts";

vi.mock("server-only", () => ({}));
vi.mock("react", async (orig) => ({ ...(await orig<typeof import("react")>()), cache: <T,>(f: T) => f }));
vi.mock("@/lib/supabase/server", () => ({ createSupabase: async () => ({}) }));

const { UploadRejected } = await import("@/lib/uploads");
const { MSG_NO_LOCATION, hhmm, inr, jointText, loadDay, loadVisits, parseStartForm, startError, startWork, totals } = await import("@/lib/today");

const NOW = new Date("2026-12-02T04:30:00Z"); // 10:00 IST
const OTHER = "00000000-0000-4000-8000-0000000000b2";

function form(over: Record<string, string | null> = {}, offsetMs = 0, at: Date = NOW): FormData {
  const c = new Date(at.getTime() - offsetMs);
  const iso = (ms: number) => new Date(c.getTime() + ms).toISOString();
  const base: Record<string, string> = {
    fix_lat: "13.0418",
    fix_lng: "80.2341",
    fix_acc: "12",
    fix_taken_at: iso(-5_000),
    fix_fix_at: iso(-5_000),
    client_now: iso(0),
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

async function world() {
  const fake = createFake({ anonKey: "k" });
  const u = fake.addUser({ email: "a@x.test", password: "pw", role: "officer" });
  const db = createClient("http://127.0.0.1:54329", "k", {
    global: { fetch: fake.fetch },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  expect((await db.auth.signInWithPassword({ email: "a@x.test", password: "pw" })).error).toBeNull();
  return { fake, u, db };
}
const dayRow = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  full_name: "Karthik Subramanian",
  hq: "Chennai",
  beat: "T. Nagar – Pondy Bazaar",
  distributor_name: "Sri Balaji Agencies",
  joint_working: false,
  joint_role: null,
  joint_name: null,
  checked_in_at: "2026-12-02T03:42:00Z",
  work_started_at: null,
  work_ended_at: null,
  location_off_since: null,
  ...over,
});
const visit = (i: number, officer: string, over: Record<string, unknown> = {}) => ({
  id: `v${i}`,
  officer_id: officer,
  work_date: "2026-12-02",
  created_at: new Date(Date.UTC(2026, 11, 2, 4, 0, 0) + i * 60_000).toISOString(),
  shop_name: i % 2 ? "Sri Murugan Stores" : "Ananda Bhavan Provisions",
  shopkeeper_name: "Murugan",
  outcome: "order",
  order_value: 1000,
  ...over,
});

describe("parseStartForm", () => {
  it("accepts a fresh fix", () => {
    expect(parseStartForm(form(), NOW).lat).toBeCloseTo(13.0418);
  });
  it("rejects missing geo, a 121 s old fix, bad coordinates, poor accuracy and a missing clock", () => {
    const old = new Date(NOW.getTime() - 121_000).toISOString();
    expect(reason(() => parseStartForm(form({ fix_lat: null }), NOW))).toBe("geo");
    expect(reason(() => parseStartForm(form({ fix_taken_at: old, fix_fix_at: old }), NOW))).toBe("geo");
    expect(reason(() => parseStartForm(form({ fix_lat: "91" }), NOW))).toBe("geo");
    expect(reason(() => parseStartForm(form({ fix_lat: "0", fix_lng: "0" }), NOW))).toBe("geo");
    expect(reason(() => parseStartForm(form({ fix_acc: "101" }), NOW))).toBe("geo");
    expect(reason(() => parseStartForm(form({ client_now: null }), NOW))).toBe("clock");
  });
  it("corrects a 5 minute phone clock skew", () => {
    expect(reason(() => parseStartForm(form({}, 300_000), NOW))).toBe("none");
  });
  it("maps errors to friendly text", () => {
    expect(startError(new UploadRejected("geo"))).toBe(MSG_NO_LOCATION);
    expect(startError(new UploadRejected("clock"))).toMatch(/clock/);
    expect(startError(new Error("x"))).toMatch(/Could not start work/);
  });
});

describe("startWork service", () => {
  const geo = () => {
    const n = new Date();
    return parseStartForm(form({}, 0, n), n);
  };
  const calls = (f: Fake) => f.calls.filter((c) => c.path.includes("/rpc/start_work"));
  it("calls the RPC with the fix", async () => {
    const { fake, db } = await world();
    fake.rpc("start_work", () => "2026-12-02T04:30:00Z");
    expect(await startWork(db, geo())).toEqual({ ok: true });
    expect(calls(fake)).toHaveLength(1);
  });
  it("is idempotent: a second call also succeeds", async () => {
    const { fake, db } = await world();
    fake.rpc("start_work", () => "2026-12-02T04:30:00Z");
    expect((await startWork(db, geo())).ok).toBe(true);
    expect((await startWork(db, geo())).ok).toBe(true);
  });
  it.each([
    ["bad_input", MSG_NO_LOCATION],
    ["day_finished", "Your day is already finished"],
    ["not_officer", "This account cannot start work"],
    ["weird_key", "Could not start work. Please try again"],
    ["toString", "Could not start work. Please try again"],
  ])("RPC error %s", async (key, text) => {
    const { fake, db } = await world();
    fake.rpc("start_work", () => {
      throw new Error(key);
    });
    expect(await startWork(db, geo())).toMatchObject({ ok: false, error: text });
  });
  it("not_checked_in is flagged for a redirect", async () => {
    const { fake, db } = await world();
    fake.rpc("start_work", () => {
      throw new Error("not_checked_in");
    });
    expect(await startWork(db, geo())).toMatchObject({ ok: false, notCheckedIn: true });
  });
  it("a timeout gives the unavailable text", async () => {
    const { fake, db } = await world();
    fake.failNext("/rest/v1/rpc/start_work", { timeout: true });
    const r = await startWork(db, geo());
    expect(r).toMatchObject({ ok: false });
    expect((r as { error: string }).error).toMatch(/unavailable|Could not start/i);
  });
});

describe("loadDay", () => {
  const states: [Record<string, unknown>, string][] = [
    [{}, "not_started"],
    [{ work_started_at: "2026-12-02T04:00:00Z" }, "working"],
    [{ work_started_at: "2026-12-02T04:00:00Z", work_ended_at: "2026-12-02T12:00:00Z" }, "finished"],
    [{ checked_in_at: null }, "not_checked_in"],
  ];
  it.each(states)("%j is %s", async (over, state) => {
    const { fake, u, db } = await world();
    fake.state.tables.employee_today_v = [dayRow(u.id, over), dayRow(OTHER, { work_started_at: "2026-12-02T04:00:00Z" })];
    expect((await loadDay(db, u.id))?.state).toBe(state);
  });
  it("filters by id and returns null without a row", async () => {
    const { fake, u, db } = await world();
    fake.state.tables.employee_today_v = [dayRow(OTHER)];
    expect(await loadDay(db, u.id)).toBeNull();
    expect(fake.calls.some((c) => c.path.includes("employee_today_v") && c.search.includes(`id=eq.${u.id}`))).toBe(true);
  });
  it("keeps location_off_since", async () => {
    const { fake, u, db } = await world();
    fake.state.tables.employee_today_v = [dayRow(u.id, { work_started_at: "2026-12-02T04:00:00Z", location_off_since: "2026-12-02T04:10:00Z" })];
    expect((await loadDay(db, u.id))?.location_off_since).toBe("2026-12-02T04:10:00Z");
  });
  it("a PostgREST timeout throws", async () => {
    const { fake, u, db } = await world();
    for (let i = 0; i < 4; i++) fake.failNext("/rest/v1/employee_today_v", { timeout: true }); // postgrest-js retries a GET
    await expect(loadDay(db, u.id)).rejects.toThrow();
  }, 20_000);
  it("joint text", async () => {
    const { fake, u, db } = await world();
    fake.state.tables.employee_today_v = [dayRow(u.id, { joint_working: true, joint_role: "TSM", joint_name: "Manoj Pillai" })];
    expect(jointText((await loadDay(db, u.id))!)).toBe("TSM · Manoj Pillai");
  });
});

describe("loadVisits and totals", () => {
  it("lists newest first, only this officer, and the totals equal the sums", async () => {
    const { fake, u, db } = await world();
    fake.state.tables.visits_v = [
      visit(1, u.id),
      visit(2, u.id, { outcome: "not_converted", order_value: null }),
      visit(3, u.id, { order_value: 125000.5 }),
      visit(9, OTHER, { shop_name: "Not Mine" }),
      visit(8, u.id, { work_date: "2026-12-01" }),
    ];
    const list = await loadVisits(db, u.id, NOW);
    expect(list.map((v) => v.id)).toEqual(["v3", "v2", "v1"]);
    expect(list.some((v) => v.shop === "Not Mine")).toBe(false);
    expect(totals(list)).toEqual({ visits: 3, orders: 2, value: 126000.5 });
  });
  it("zero visits and a null order value on an order", async () => {
    const { fake, u, db } = await world();
    expect(totals(await loadVisits(db, u.id, NOW))).toEqual({ visits: 0, orders: 0, value: 0 });
    fake.state.tables.visits_v = [visit(1, u.id, { order_value: null })];
    expect(totals(await loadVisits(db, u.id, NOW))).toEqual({ visits: 1, orders: 1, value: 0 });
  });
  it("100 visits", async () => {
    const { fake, u, db } = await world();
    fake.state.tables.visits_v = Array.from({ length: 100 }, (_, i) => visit(i, u.id, { order_value: "2500.00" }));
    const list = await loadVisits(db, u.id, NOW);
    expect(list).toHaveLength(100);
    expect(list[0]!.id).toBe("v99");
    expect(totals(list).value).toBe(250000);
  });
  it("a timeout throws; a shop name with HTML stays a plain string", async () => {
    const { fake, u, db } = await world();
    fake.state.tables.visits_v = [visit(1, u.id, { shop_name: "<script>x</script>" })];
    expect((await loadVisits(db, u.id, NOW))[0]!.shop).toBe("<script>x</script>");
    for (let i = 0; i < 4; i++) fake.failNext("/rest/v1/visits_v", { timeout: true });
    await expect(loadVisits(db, u.id, NOW)).rejects.toThrow();
  }, 20_000);
});

describe("formatting", () => {
  it("en-IN grouping", () => {
    expect(inr(0)).toBe("₹0");
    expect(inr(125000)).toBe("₹1,25,000");
    expect(inr(10000000)).toBe("₹1,00,00,000");
  });
  it("IST HH:MM", () => {
    expect(hhmm("2026-12-02T12:12:00Z")).toBe("17:42");
    expect(hhmm(null)).toBe("");
    expect(hhmm("junk")).toBe("");
  });
});
