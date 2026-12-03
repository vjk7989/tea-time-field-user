// T2.1b: check-in form parsing, service (sanitise, upload, RPC), context and middleware action pass-through.
import { randomBytes } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import sharp from "sharp";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createFake, type Fake } from "./fake-supabase/handler.ts";

vi.mock("server-only", () => ({}));

const { UploadRejected } = await import("@/lib/uploads");
const { checkIn, checkinLimiter, loadCheckinContext, parseCheckinForm, MSG_GEO } = await import("@/lib/checkin");

const NOW = new Date("2026-12-02T04:30:00Z"); // 10:00 IST
let jpeg: Buffer;
beforeAll(async () => {
  jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#808080" } }).jpeg().toBuffer();
});

function form(over: Record<string, string | null> = {}, now = NOW, clientOffsetMs = 0): FormData {
  const client = new Date(now.getTime() - clientOffsetMs);
  const iso = (d: Date) => d.toISOString();
  const base: Record<string, string> = {
    beat: "Jayanagar",
    distributor: "Sri Agencies",
    joint_working: "",
    joint_role: "",
    joint_name: "",
    client_now: iso(client),
    selfie_lat: "12.9716000",
    selfie_lng: "77.5946000",
    selfie_acc: "12",
    selfie_taken_at: iso(new Date(client.getTime() - 5_000)),
    selfie_fix_at: iso(new Date(client.getTime() - 6_000)),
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

describe("parseCheckinForm", () => {
  it("parses a valid form; toggle off gives null role and name even if posted", () => {
    const i = parseCheckinForm(form({ joint_role: "TSM", joint_name: "Manju" }), NOW);
    expect(i).toMatchObject({ beat: "Jayanagar", distributor: "Sri Agencies", jointWorking: false, jointRole: null, jointName: null });
    expect(i.geo.lat).toBeCloseTo(12.9716);
  });
  it("toggle on needs a role and a name of 1-60 chars", () => {
    const ok = parseCheckinForm(form({ joint_working: "1", joint_role: "SSO", joint_name: " Manjunath R " }), NOW);
    expect(ok).toMatchObject({ jointWorking: true, jointRole: "SSO", jointName: "Manjunath R" });
    for (const o of [
      { joint_working: "1", joint_role: "SSO", joint_name: "" },
      { joint_working: "1", joint_role: "SSO", joint_name: "   " },
      { joint_working: "1", joint_role: "", joint_name: "X" },
      { joint_working: "1", joint_role: "CEO", joint_name: "X" },
      { joint_working: "1", joint_role: "TSM", joint_name: "x".repeat(61) },
    ])
      expect(reason(() => parseCheckinForm(form(o), NOW))).toBe("input");
  });
  it("beat and distributor are required, 1-80 chars", () => {
    expect(reason(() => parseCheckinForm(form({ beat: "  " }), NOW))).toBe("input");
    expect(reason(() => parseCheckinForm(form({ distributor: "" }), NOW))).toBe("input");
    expect(reason(() => parseCheckinForm(form({ beat: "b".repeat(81) }), NOW))).toBe("input");
    expect(parseCheckinForm(form({ beat: "b".repeat(80) }), NOW).beat).toHaveLength(80);
  });
  it("a beat with <script> is kept as plain text", () => {
    expect(parseCheckinForm(form({ beat: "<script>alert(1)</script>" }), NOW).beat).toBe("<script>alert(1)</script>");
  });
  it("no geo fields (permission denied) is the location error", () => {
    const fd = form();
    for (const k of ["selfie_lat", "selfie_lng", "selfie_acc", "selfie_taken_at", "selfie_fix_at"]) fd.delete(k);
    expect(reason(() => parseCheckinForm(fd, NOW))).toBe("geo");
    expect(MSG_GEO).toBe("Location is needed for the check-in selfie");
  });
  it("a stale photo (older than 10 min) and out-of-range coordinates are rejected", () => {
    const old = new Date(NOW.getTime() - 11 * 60_000).toISOString();
    expect(reason(() => parseCheckinForm(form({ selfie_taken_at: old, selfie_fix_at: old }), NOW))).toBe("geo");
    expect(reason(() => parseCheckinForm(form({ selfie_lat: "91" }), NOW))).toBe("geo");
    expect(reason(() => parseCheckinForm(form({ selfie_lng: "181" }), NOW))).toBe("geo");
    expect(reason(() => parseCheckinForm(form({ selfie_lat: "0", selfie_lng: "0" }), NOW))).toBe("geo");
    expect(reason(() => parseCheckinForm(form({ selfie_acc: "101" }), NOW))).toBe("geo");
  });
  it("a phone clock 5 minutes slow is corrected", () => {
    const i = parseCheckinForm(form({}, NOW, 5 * 60_000), NOW);
    expect(Math.abs(i.geo.takenAt.getTime() - (NOW.getTime() - 5_000))).toBeLessThan(1000);
  });
  it("client_now is required; a 13 h skew is rejected", () => {
    expect(reason(() => parseCheckinForm(form({ client_now: null }), NOW))).toBe("clock");
    expect(reason(() => parseCheckinForm(form({}, NOW, 13 * 3600_000), NOW))).toBe("clock");
  });
});

function world() {
  const fake = createFake({ anonKey: "k" });
  const u = fake.addUser({ email: "a@x.test", password: "pw", role: "officer" });
  const db = createClient("http://127.0.0.1:54329", "k", {
    global: { fetch: fake.fetch },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  return { fake, u, db };
}
async function signedIn() {
  const w = world();
  const { error } = await w.db.auth.signInWithPassword({ email: "a@x.test", password: "pw" });
  expect(error).toBeNull();
  return w;
}
const input = () => parseCheckinForm(form({}, new Date()), new Date());
const rpcCalls = (fake: Fake) => fake.calls.filter((c) => c.path.includes("/rest/v1/rpc/check_in"));
const withRpc = (fake: Fake, id = "att-1") => fake.rpc("check_in", () => id);
const run = (db: SupabaseClient, uid: string, buf: Buffer = jpeg) => checkIn(db, uid, input(), { selfie: buf });

describe("checkIn service", () => {
  it("uploads the sanitised selfie to today's folder with the user JWT, then calls the RPC", async () => {
    const { fake, u, db } = await signedIn();
    withRpc(fake);
    expect(await run(db, u.id)).toEqual({ ok: true, id: "att-1" });
    const keys = Object.keys(fake.state.storage);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(new RegExp(`^checkin-selfies/${u.id}/\\d{4}-\\d{2}-\\d{2}/[0-9a-f-]{36}\\.jpg$`));
    const up = fake.calls.find((c) => c.path.includes("/storage/v1/object/"))!;
    expect(up.authorization).toMatch(/^Bearer ey/);
    const rpc = rpcCalls(fake)[0]!;
    expect(rpc.authorization).toMatch(/^Bearer ey/);
    expect(rpc.body).toMatchObject({ p_beat: "Jayanagar", p_joint_working: false, p_joint_role: null, p_joint_name: null, p_selfie_path: keys[0] });
    expect(fake.state.storage[keys[0]!]!.contentType).toBe("image/jpeg");
  });
  it("a non-JPEG or empty file uploads nothing", async () => {
    const { fake, u, db } = await signedIn();
    withRpc(fake);
    expect((await run(db, u.id, Buffer.from("not a jpeg"))).ok).toBe(false);
    expect((await run(db, u.id, Buffer.alloc(0))).ok).toBe(false);
    expect(Object.keys(fake.state.storage)).toEqual([]);
    expect(rpcCalls(fake)).toEqual([]);
  });
  it("storage 409: friendly error, no RPC", async () => {
    const { fake, u, db } = await signedIn();
    withRpc(fake);
    fake.failNext("/storage/v1/", { status: 409 });
    const r = await run(db, u.id);
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("upload failed") });
    expect(rpcCalls(fake)).toEqual([]);
  });
  it("storage timeout: friendly error, no RPC", async () => {
    const { fake, u, db } = await signedIn();
    withRpc(fake);
    fake.failNext("/storage/v1/", { timeout: true });
    const r = await run(db, u.id);
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("unavailable") });
    expect(rpcCalls(fake)).toEqual([]);
  });
  it("RPC failure after the upload: friendly text, orphan tolerated", async () => {
    const { fake, u, db } = await signedIn();
    fake.rpc("check_in", () => {
      throw new Error("bad_input");
    });
    const r = await run(db, u.id);
    expect(r).toEqual({ ok: false, error: "Check the details and try again" });
    expect(Object.keys(fake.state.storage)).toHaveLength(1);
  });
  it("an unknown RPC error shows generic text with no detail", async () => {
    const { fake, u, db } = await signedIn();
    fake.rpc("check_in", () => {
      throw new Error("relation public.secret does not exist");
    });
    const r = await run(db, u.id);
    expect(r).toEqual({ ok: false, error: "Could not check in. Please try again" });
  });
  it("already_checked_in is flagged so the action can redirect", async () => {
    const { fake, u, db } = await signedIn();
    fake.rpc("check_in", () => {
      throw new Error("already_checked_in");
    });
    expect(await run(db, u.id)).toMatchObject({ ok: false, alreadyCheckedIn: true });
  });
  it("toggle on sends role and name", async () => {
    const { fake, u, db } = await signedIn();
    withRpc(fake);
    const i = parseCheckinForm(form({ joint_working: "1", joint_role: "TSM", joint_name: "Manju" }, new Date()), new Date());
    await checkIn(db, u.id, i, { selfie: jpeg });
    expect(rpcCalls(fake)[0]!.body).toMatchObject({ p_joint_working: true, p_joint_role: "TSM", p_joint_name: "Manju" });
  });
});

describe("loadCheckinContext", () => {
  it("reports today's attendance and prefills from the latest earlier day", async () => {
    const { fake, u, db } = await signedIn();
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    fake.state.tables.attendance = [
      { id: "1", officer_id: u.id, work_date: "2026-11-01", beat: "Old beat", distributor_name: "Old dist" },
      { id: "2", officer_id: u.id, work_date: "2026-11-20", beat: "Newer beat", distributor_name: "Newer dist" },
      { id: "3", officer_id: "other", work_date: "2026-11-25", beat: "Not mine", distributor_name: "x" },
    ];
    expect(await loadCheckinContext(db, u.id)).toEqual({ checkedIn: false, beat: "Newer beat", distributor: "Newer dist" });
    fake.state.tables.attendance!.push({ id: "4", officer_id: u.id, work_date: today, beat: "B", distributor_name: "D" });
    expect((await loadCheckinContext(db, u.id)).checkedIn).toBe(true);
  });
  it("no history gives empty prefill", async () => {
    const { u, db } = await signedIn();
    expect(await loadCheckinContext(db, u.id)).toEqual({ checkedIn: false, beat: "", distributor: "" });
  });
});

describe("rate limit", () => {
  it("allows 5 per minute per user", () => {
    const id = `u-${Math.random()}`;
    for (let i = 0; i < 5; i++) expect(checkinLimiter.hit(id).ok).toBe(true);
    expect(checkinLimiter.hit(id).ok).toBe(false);
  });
});

describe("middleware: Server Action POSTs from anonymous callers pass through", () => {
  const b64 = (n: number) => randomBytes(n).toString("base64");
  async function load() {
    vi.resetModules();
    vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:54329");
    vi.stubEnv("SUPABASE_ANON_KEY", "anon");
    vi.stubEnv("CSRF_SECRET", b64(48));
    vi.stubEnv("FIELD_ASSIST_DATA_KEY", b64(32));
    vi.stubEnv("FIELD_ASSIST_HASH_KEY", b64(48));
    vi.stubEnv("PUBLIC_ORIGIN", "https://field.test");
    const { middleware } = await import("@/middleware");
    const { NextRequest } = await import("next/server");
    return (path: string, init: RequestInit) => middleware(new NextRequest(`https://field.test${path}`, init as never));
  }
  it("anonymous POST with next-action is not redirected; without it, it is", async () => {
    const run = await load();
    const act = await run("/checkin", { method: "POST", headers: { "next-action": "abc" } });
    expect(act.status).toBe(200);
    expect(act.headers.get("location")).toBeNull();
    const plain = await run("/checkin", { method: "POST" });
    expect(plain.status).toBe(307);
    expect(plain.headers.get("location")).toContain("/login");
    const page = await run("/checkin", { method: "GET" });
    expect(page.status).toBe(307);
  });

  it("an API call from a signed-in non-officer gets 401 JSON, never a redirect; pages still redirect", async () => {
    const run = await load();
    const { fake } = world();
    const admin = fake.addUser({ email: "boss@x.test", password: "pw", role: "admin" });
    const cookieFor = async () => {
      const r = await fake.fetch("http://127.0.0.1:54329/auth/v1/token?grant_type=password", {
        method: "POST",
        headers: { apikey: "k", "content-type": "application/json" },
        body: JSON.stringify({ email: admin.email, password: "pw" }),
      });
      return "__Host-ff-auth=base64-" + Buffer.from(JSON.stringify(await r.json())).toString("base64url");
    };
    const cookie = await cookieFor();
    vi.stubGlobal("fetch", fake.fetch);
    try {
      const api = await run("/api/ping", { method: "POST", headers: { cookie } });
      expect(api.status).toBe(401);
      expect(api.headers.get("location")).toBeNull();
      expect(await api.json()).toEqual({ error: "unauthorized" });
      expect(api.headers.getSetCookie().filter((c) => c.startsWith("__Host-ff-auth") && /Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(c)).length).toBeGreaterThan(0);
      const get = await run("/checkin", { method: "GET", headers: { "next-action": "x" } });
      expect(get.status).toBe(307);
      const page = await run("/checkin", { method: "GET", headers: { cookie: await cookieFor() } }); // a new session: the first was signed out
      expect(page.status).toBe(307);
      expect(page.headers.get("location")).toContain("/login?e=role");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("POST /api/ping with a declared body over 16384 bytes is 413 JSON before anything else", async () => {
    const run = await load();
    const big = await run("/api/ping", { method: "POST", headers: { "content-length": "16385" } });
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: "too_large" });
    for (const len of ["16384", "abc", "-5", ""]) {
      const ok = await run("/api/ping", { method: "POST", headers: len ? { "content-length": len } : {} });
      expect(ok.status).not.toBe(413);
    }
    const other = await run("/api/other", { method: "POST", headers: { "content-length": "99999" } });
    expect(other.status).not.toBe(413);
  });
});
