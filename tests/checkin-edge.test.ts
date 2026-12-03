// T2.1b edge cases: form parsing limits, geo and clock-skew boundaries, the upload path (IST midnight, input can
// never steer it), selfie sanitising (size, type, EXIF GPS), storage/RPC failures mapped to friendly text, the
// checkin Server Action (origin, rate limit, already checked in, double submit, inactive/admin/anonymous), the
// (app) layout csrf meta versus verifyCsrf, and the three middleware changes (next-action pass-through,
// non-officer /api 401 with cookies cleared, /api/ping 413 before the body is read).
import { randomBytes, randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import sharp from "sharp";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFake, type Fake } from "./fake-supabase/handler.ts";

vi.mock("server-only", () => ({}));

// Seams for the Server Action and the layout: the request headers and the user's Supabase client.
let currentDb: SupabaseClient;
let reqHeaders = new Headers();
class Redirect extends Error {
  constructor(readonly url: string) {
    super(`redirect:${url}`);
  }
}
vi.mock("next/headers", () => ({
  headers: async () => reqHeaders,
  cookies: async () => ({ getAll: () => [], set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirect(url);
  },
}));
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
const { checkIn, checkinError, parseCheckinForm, MSG_GEO } = await import("@/lib/checkin");
const { checkin } = await import("@/app/(app)/checkin/actions");
const { csrfToken, verifyCsrf } = await import("@/lib/security");

const NOW = new Date("2026-12-02T04:30:00Z"); // 10:00 IST
const FRIENDLY = new Set([
  MSG_GEO,
  "Check the details and try again",
  "This account cannot check in",
  "The selfie upload failed. Take it again",
  "Could not use that selfie. Take it again",
  "Your phone clock looks wrong. Fix the date and time",
  "Service unavailable. Please try again shortly",
  "Could not check in. Please try again",
  "Too many attempts, try again in a minute",
  "You are already checked in",
]);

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
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

// ------------------------------------------------------------------------------------------------ form parsing
describe("parseCheckinForm: day details", () => {
  it("empty, whitespace-only and missing beat/distributor are input errors", () => {
    for (const o of [{ beat: "" }, { beat: " \t\n " }, { beat: null }, { distributor: "   " }, { distributor: null }] as Record<string, string | null>[])
      expect(reason(() => parseCheckinForm(form(o), NOW)), JSON.stringify(o)).toBe("input");
  });
  it("80 characters after trimming is accepted on both fields; 81 is rejected", () => {
    const i = parseCheckinForm(form({ beat: `  ${"b".repeat(80)}  `, distributor: "d".repeat(80) }), NOW);
    expect(i.beat).toBe("b".repeat(80));
    expect(i.distributor).toHaveLength(80);
    expect(reason(() => parseCheckinForm(form({ distributor: "d".repeat(81) }), NOW))).toBe("input");
    expect(reason(() => parseCheckinForm(form({ beat: "b".repeat(81) }), NOW))).toBe("input");
  });
  it("a single character is the lower limit", () => {
    expect(parseCheckinForm(form({ beat: "B", distributor: "D" }), NOW)).toMatchObject({ beat: "B", distributor: "D" });
  });
  it("HTML in beat and distributor is kept verbatim as data (React escapes it)", () => {
    const i = parseCheckinForm(form({ beat: "<img src=x onerror=alert(1)>", distributor: "<script>alert(2)</script>" }), NOW);
    expect(i.beat).toBe("<img src=x onerror=alert(1)>");
    expect(i.distributor).toBe("<script>alert(2)</script>");
  });
  it("toggle off ignores any posted role and name, even invalid ones", () => {
    for (const o of [
      { joint_role: "TSM", joint_name: "Manju" },
      { joint_role: "CEO", joint_name: "x".repeat(500) },
      { joint_working: "0", joint_role: "SSO", joint_name: "A" },
    ] as Record<string, string>[]) {
      const i = parseCheckinForm(form(o), NOW);
      expect(i, JSON.stringify(o)).toMatchObject({ jointWorking: false, jointRole: null, jointName: null });
    }
  });
  it("toggle on: no name, whitespace name, missing name field are rejected", () => {
    for (const o of [
      { joint_working: "1", joint_role: "TSM", joint_name: "" },
      { joint_working: "1", joint_role: "TSM", joint_name: "\t " },
      { joint_working: "1", joint_role: "TSM", joint_name: null },
    ])
      expect(reason(() => parseCheckinForm(form(o), NOW)), JSON.stringify(o)).toBe("input");
  });
  it("toggle on: a role other than TSM/SSO (case, spacing, other values) is rejected", () => {
    for (const role of ["tsm", "Sso", " TSM", "ASM", "TSM,SSO", "", "null"])
      expect(reason(() => parseCheckinForm(form({ joint_working: "1", joint_role: role, joint_name: "Manju" }), NOW)), role).toBe("input");
  });
  it("toggle on: joint name 60 characters is accepted, 61 rejected", () => {
    expect(parseCheckinForm(form({ joint_working: "1", joint_role: "TSM", joint_name: "n".repeat(60) }), NOW).jointName).toHaveLength(60);
    expect(reason(() => parseCheckinForm(form({ joint_working: "1", joint_role: "TSM", joint_name: "n".repeat(61) }), NOW))).toBe("input");
  });
});

describe("parseCheckinForm: selfie geo (maxAge 600 s)", () => {
  const g = (taken: number, fix = taken - 1_000, extra: Record<string, string> = {}) =>
    form({ selfie_taken_at: at(taken), selfie_fix_at: at(fix), ...extra });
  it("taken exactly 600 s ago is accepted; 600 s + 1 ms is rejected", () => {
    expect(reason(() => parseCheckinForm(g(-600_000, -600_000), NOW))).toBe("none");
    expect(reason(() => parseCheckinForm(g(-600_001, -600_001), NOW))).toBe("geo");
  });
  it("accuracy 100 m is accepted; 100.01 m, 0 and negative are rejected", () => {
    expect(reason(() => parseCheckinForm(form({ selfie_acc: "100" }), NOW))).toBe("none");
    for (const acc of ["100.01", "0", "-5", "abc", ""]) expect(reason(() => parseCheckinForm(form({ selfie_acc: acc }), NOW)), acc).toBe("geo");
  });
  it("null island is rejected; just outside it is accepted", () => {
    expect(reason(() => parseCheckinForm(form({ selfie_lat: "0.009", selfie_lng: "-0.009" }), NOW))).toBe("geo");
    expect(reason(() => parseCheckinForm(form({ selfie_lat: "0.01", selfie_lng: "0" }), NOW))).toBe("none");
  });
  it("a future taken_at beyond 60 s is rejected; exactly +60 s is accepted", () => {
    expect(reason(() => parseCheckinForm(g(60_000, 59_000), NOW))).toBe("none");
    expect(reason(() => parseCheckinForm(g(60_001, 60_000), NOW))).toBe("geo");
  });
  it("a fix more than 120 s before the photo, or more than 5 s after, is rejected", () => {
    expect(reason(() => parseCheckinForm(g(-10_000, -130_000), NOW))).toBe("none");
    expect(reason(() => parseCheckinForm(g(-10_000, -130_001), NOW))).toBe("geo");
    expect(reason(() => parseCheckinForm(g(-10_000, -5_000), NOW))).toBe("none");
    expect(reason(() => parseCheckinForm(g(-10_000, -4_999), NOW))).toBe("geo");
  });
  it("partial geo (one field missing) is the location error", () => {
    for (const k of ["selfie_lat", "selfie_lng", "selfie_acc", "selfie_taken_at", "selfie_fix_at"])
      expect(reason(() => parseCheckinForm(form({ [k]: null }), NOW)), k).toBe("geo");
  });
  it("a taken_at without a timezone or with an impossible date is rejected", () => {
    expect(reason(() => parseCheckinForm(form({ selfie_taken_at: "2026-12-02T04:29:55" }), NOW))).toBe("geo");
    expect(reason(() => parseCheckinForm(form({ selfie_taken_at: "2026-02-30T04:29:55Z" }), NOW))).toBe("geo");
  });
});

describe("parseCheckinForm: clock skew", () => {
  const taken = (offset: number) => parseCheckinForm(form({}, NOW, offset), NOW).geo.takenAt.getTime();
  it("60 s is tolerated without correction; 61 s is corrected", () => {
    expect(taken(60_000)).toBe(NOW.getTime() - 60_000 - 5_000);
    expect(taken(61_000)).toBe(NOW.getTime() - 5_000);
    expect(taken(-61_000)).toBe(NOW.getTime() - 5_000);
  });
  it("12 h exactly is corrected (both directions); 12 h + 1 ms is a clock error", () => {
    const H12 = 12 * 3600_000;
    expect(taken(H12)).toBe(NOW.getTime() - 5_000);
    expect(taken(-H12)).toBe(NOW.getTime() - 5_000);
    expect(reason(() => parseCheckinForm(form({}, NOW, H12 + 1), NOW))).toBe("clock");
    expect(reason(() => parseCheckinForm(form({}, NOW, -H12 - 1), NOW))).toBe("clock");
  });
  it("a malformed or empty client_now is a clock error, checked before geo", () => {
    for (const v of ["", "yesterday", "2026-12-02T04:30:00", "2026-13-01T00:00:00Z"])
      expect(reason(() => parseCheckinForm(form({ client_now: v, selfie_lat: null }), NOW)), v).toBe("clock");
  });
});

describe("checkinError", () => {
  it("maps each rejection to friendly text and never echoes internals", () => {
    expect(checkinError(new UploadRejected("geo"))).toBe(MSG_GEO);
    expect(checkinError(new UploadRejected("clock"))).toMatch(/clock/);
    expect(checkinError(new UploadRejected("input"))).toBe("Check the details and try again");
    for (const r of ["too_large", "bad_image", "empty", "bad_uid"]) expect(checkinError(new UploadRejected(r))).toBe("Could not use that selfie. Take it again");
    expect(checkinError(new Error("ECONNREFUSED 10.0.0.1:5432"))).toBe("Could not check in. Please try again");
    expect(checkinError(null)).toBe("Could not check in. Please try again");
  });
});

// ------------------------------------------------------------------------------------------------ service
function world() {
  const fake = createFake({ anonKey: "k" });
  const u = fake.addUser({ email: `o${randomUUID().slice(0, 8)}@x.test`, password: "pw", role: "officer" });
  fake.state.tables.profiles = [{ id: u.id, username: "ravi", full_name: "Ravi Kumar", role: "officer", hq: "Bengaluru", active: true }];
  const db = createClient("http://127.0.0.1:54329", "k", {
    global: { fetch: fake.fetch },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  return { fake, u, db };
}
async function signedIn(w = world()) {
  const { error } = await w.db.auth.signInWithPassword({ email: w.u.email, password: "pw" });
  expect(error).toBeNull();
  return w;
}
const live = () => parseCheckinForm(form({}, new Date()), new Date());
const rpcCalls = (fake: Fake) => fake.calls.filter((c) => c.path.includes("/rest/v1/rpc/check_in"));
const uploads = (fake: Fake) => fake.calls.filter((c) => c.path.startsWith("/storage/v1/object/"));
const PATH_RE = (uid: string, date: string) => new RegExp(`^checkin-selfies/${uid}/${date}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.jpg$`);

describe("checkIn: upload path", () => {
  it("23:59:59.999 IST files under that day; 00:00 IST under the next", async () => {
    const { fake, u, db } = await signedIn();
    fake.rpc("check_in", () => "att");
    await checkIn(db, u.id, live(), { selfie: jpeg }, new Date("2026-12-02T18:29:59.999Z"));
    await checkIn(db, u.id, live(), { selfie: jpeg }, new Date("2026-12-02T18:30:00.000Z"));
    const paths = rpcCalls(fake).map((c) => (c.body as { p_selfie_path: string }).p_selfie_path);
    expect(paths[0]).toMatch(PATH_RE(u.id, "2026-12-02"));
    expect(paths[1]).toMatch(PATH_RE(u.id, "2026-12-03"));
    expect(Object.keys(fake.state.storage).sort()).toEqual([...paths].sort());
  });
  it("path-like beat, distributor and joint name never reach the path", async () => {
    const { fake, u, db } = await signedIn();
    fake.rpc("check_in", () => "att");
    const evil = "../../00000000-0000-4000-8000-000000000000/x";
    const i = parseCheckinForm(form({ beat: evil, distributor: "a/b\\c%2F..", joint_working: "1", joint_role: "SSO", joint_name: "../n" }, new Date()), new Date());
    expect((await checkIn(db, u.id, i, { selfie: jpeg })).ok).toBe(true);
    const [key] = Object.keys(fake.state.storage);
    expect(key).toMatch(PATH_RE(u.id, "\\d{4}-\\d{2}-\\d{2}"));
    expect(key).not.toContain("..");
  });
  it("two uploads in the same day get different names (no 409 on a retry)", async () => {
    const { fake, u, db } = await signedIn();
    fake.rpc("check_in", () => "att");
    await checkIn(db, u.id, live(), { selfie: jpeg });
    await checkIn(db, u.id, live(), { selfie: jpeg });
    expect(new Set(Object.keys(fake.state.storage)).size).toBe(2);
  });
  it("a malformed uid (uppercase, traversal) uploads nothing", async () => {
    const { fake, u, db } = await signedIn();
    fake.rpc("check_in", () => "att");
    for (const uid of [u.id.toUpperCase(), `../${u.id}`, ""]) {
      const r = await checkIn(db, uid, live(), { selfie: jpeg });
      expect(r).toMatchObject({ ok: false });
    }
    expect(uploads(fake)).toEqual([]);
    expect(rpcCalls(fake)).toEqual([]);
  });
  it("toggle off: the RPC gets null role and name even if the input carries them", async () => {
    const { fake, u, db } = await signedIn();
    fake.rpc("check_in", () => "att");
    await checkIn(db, u.id, { ...live(), jointWorking: false, jointRole: "TSM", jointName: "Sneaky" }, { selfie: jpeg });
    expect(rpcCalls(fake)[0]!.body).toMatchObject({ p_joint_working: false, p_joint_role: null, p_joint_name: null });
  });
});

describe("checkIn: selfie sanitising", () => {
  it("a file over 5 MB is rejected before any upload", async () => {
    const { fake, u, db } = await signedIn();
    fake.rpc("check_in", () => "att");
    const big = Buffer.concat([jpeg, Buffer.alloc(5 * 1024 * 1024 + 1 - jpeg.length)]);
    expect(big.length).toBe(5 * 1024 * 1024 + 1);
    expect(await checkIn(db, u.id, live(), { selfie: big })).toEqual({ ok: false, error: "Could not use that selfie. Take it again" });
    expect(uploads(fake)).toEqual([]);
  });
  it("a PNG renamed .jpg, a JPEG magic with garbage, and a truncated JPEG are rejected", async () => {
    const { fake, u, db } = await signedIn();
    fake.rpc("check_in", () => "att");
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#fff" } }).png().toBuffer();
    const fakeMagic = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(2000)]);
    const truncated = jpeg.subarray(0, Math.floor(jpeg.length / 2));
    for (const b of [png, fakeMagic, truncated]) expect((await checkIn(db, u.id, live(), { selfie: b })).ok).toBe(false);
    expect(uploads(fake)).toEqual([]);
  });
  it("EXIF (incl. GPS) is stripped and the stored type is image/jpeg", async () => {
    const { fake, u, db } = await signedIn();
    fake.rpc("check_in", () => "att");
    const tagged = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#808080" } })
      .withExif({ IFD0: { Copyright: "SECRET-EXIF-MARK" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "12/1 58/1 17/1" } })
      .jpeg()
      .toBuffer();
    expect((await sharp(tagged).metadata()).exif).toBeDefined(); // precondition
    expect((await checkIn(db, u.id, live(), { selfie: tagged })).ok).toBe(true);
    const obj = Object.values(fake.state.storage)[0]!;
    const stored = Buffer.from(obj.data, "base64");
    expect(obj.contentType).toBe("image/jpeg");
    expect((await sharp(stored).metadata()).exif).toBeUndefined();
    expect(stored.includes(Buffer.from("SECRET-EXIF-MARK"))).toBe(false);
    expect(stored.includes(Buffer.from("Exif\0\0"))).toBe(false);
  });
});

describe("checkIn: storage and RPC failures", () => {
  const LEAK = /Duplicate|exists|injected|P0001|PGRST|relation|stack|Error:|TimeoutError|\bat /;
  it("storage 409 and storage 500: friendly text, no RPC, no internals", async () => {
    for (const status of [409, 500, 403]) {
      const { fake, u, db } = await signedIn();
      fake.rpc("check_in", () => "att");
      fake.failNext("/storage/v1/", { status });
      const r = await checkIn(db, u.id, live(), { selfie: jpeg });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(FRIENDLY.has(r.error), r.error).toBe(true);
        expect(r.error).not.toMatch(LEAK);
      }
      expect(rpcCalls(fake)).toEqual([]);
    }
  });
  it("RPC errors map to their friendly text", async () => {
    const cases: [string, string][] = [
      ["bad_path", "The selfie upload failed. Take it again"],
      ["missing_object", "The selfie upload failed. Take it again"],
      ["not_officer", "This account cannot check in"],
      ["bad_input", "Check the details and try again"],
      ["permission denied for function check_in", "Could not check in. Please try again"],
      ["", "Could not check in. Please try again"],
    ];
    for (const [msg, text] of cases) {
      const { fake, u, db } = await signedIn();
      fake.rpc("check_in", () => {
        throw new Error(msg);
      });
      expect(await checkIn(db, u.id, live(), { selfie: jpeg }), msg).toEqual({ ok: false, error: text });
    }
  });
  it("an RPC error named like an Object.prototype member still yields a friendly string", async () => {
    for (const msg of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const { fake, u, db } = await signedIn();
      fake.rpc("check_in", () => {
        throw new Error(msg);
      });
      const r = await checkIn(db, u.id, live(), { selfie: jpeg });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(typeof r.error === "string" && FRIENDLY.has(r.error), `${msg} -> ${String(r.error)}`).toBe(true);
    }
  });
  it("RPC timeout after the upload: friendly text without internals, the orphan stays", async () => {
    const { fake, u, db } = await signedIn();
    fake.rpc("check_in", () => "att");
    fake.failNext("/rest/v1/rpc/check_in", { timeout: true });
    const r = await checkIn(db, u.id, live(), { selfie: jpeg });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(FRIENDLY.has(r.error) && !LEAK.test(r.error), r.error).toBe(true);
    expect(Object.keys(fake.state.storage)).toHaveLength(1);
  });
  it("an RPC that returns no id is not treated as success", async () => {
    const { fake, u, db } = await signedIn();
    fake.rpc("check_in", () => null);
    expect(await checkIn(db, u.id, live(), { selfie: jpeg })).toMatchObject({ ok: false, error: "Could not check in. Please try again" });
  });
});

// ------------------------------------------------------------------------------------------------ the action
type W = Awaited<ReturnType<typeof signedIn>>;
function actionForm(w: W, over: Record<string, string | null> = {}, selfie: File | null = new File([new Uint8Array(jpeg)], "s.jpg", { type: "image/jpeg" })) {
  const fd = form(over, new Date());
  if (selfie) fd.set("selfie", selfie);
  return fd;
}
async function act(fd: FormData): Promise<{ redirect?: string; error?: string; thrown?: string }> {
  try {
    const r = await checkin(fd);
    return { error: r?.error };
  } catch (e) {
    if (e instanceof Redirect) return { redirect: e.url };
    return { thrown: e instanceof Error ? e.message : String(e) };
  }
}
const sameOrigin = () => new Headers({ origin: ORIGIN, host: "field.test" });

describe("checkin action", () => {
  beforeEach(() => {
    reqHeaders = sameOrigin();
  });

  it("success redirects to /today with one upload and one RPC call", async () => {
    const w = await signedIn();
    currentDb = w.db;
    w.fake.rpc("check_in", () => "att-1");
    expect(await act(actionForm(w))).toEqual({ redirect: "/today" });
    expect(Object.keys(w.fake.state.storage)).toHaveLength(1);
    expect(rpcCalls(w.fake)).toHaveLength(1);
  });

  it("already checked in: redirect to /today, nothing uploaded, no RPC", async () => {
    const w = await signedIn();
    currentDb = w.db;
    w.fake.rpc("check_in", () => "att-1");
    const today = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    w.fake.state.tables.attendance = [{ id: "a", officer_id: w.u.id, work_date: today, beat: "B", distributor_name: "D" }];
    expect(await act(actionForm(w))).toEqual({ redirect: "/today" });
    expect(uploads(w.fake)).toEqual([]);
    expect(rpcCalls(w.fake)).toEqual([]);
  });

  it("double submit / two tabs: one wins, the other is redirected to /today; one attendance row", async () => {
    const w = await signedIn();
    currentDb = w.db;
    let n = 0;
    w.fake.rpc("check_in", () => {
      n += 1;
      if (n > 1) throw new Error("already_checked_in");
      return "att-1";
    });
    const [a, b] = await Promise.all([act(actionForm(w)), act(actionForm(w))]);
    expect(a).toEqual({ redirect: "/today" });
    expect(b).toEqual({ redirect: "/today" });
    expect(n).toBe(2);
  });

  it("the 6th attempt in a minute is rate-limited and uploads nothing", async () => {
    const w = await signedIn();
    currentDb = w.db;
    w.fake.rpc("check_in", () => "att-1");
    for (let i = 0; i < 5; i++) expect((await act(actionForm(w, { selfie_lat: null }))).error).toBe(MSG_GEO);
    expect(await act(actionForm(w))).toEqual({ error: "Too many attempts, try again in a minute" });
    expect(uploads(w.fake)).toEqual([]);
    expect(rpcCalls(w.fake)).toEqual([]);
  });

  it("missing selfie, empty selfie, non-JPEG and >5 MB selfie: friendly error, nothing uploaded", async () => {
    const w = await signedIn();
    currentDb = w.db;
    w.fake.rpc("check_in", () => "att-1");
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#fff" } }).png().toBuffer();
    const cases: (File | null)[] = [
      null,
      new File([], "s.jpg", { type: "image/jpeg" }),
      new File([png], "s.jpg", { type: "image/jpeg" }),
      new File([Buffer.concat([jpeg, Buffer.alloc(5 * 1024 * 1024)])], "s.jpg", { type: "image/jpeg" }),
    ];
    for (const f of cases) {
      const r = await act(actionForm(w, {}, f));
      expect(r.error && FRIENDLY.has(r.error), JSON.stringify(r)).toBe(true);
    }
    const asString = actionForm(w, {}, null);
    asString.set("selfie", "not-a-file");
    expect((await act(asString)).error).toBeTruthy();
    expect(uploads(w.fake)).toEqual([]);
  });

  it("a JPEG declared with a wrong MIME is sniffed, not trusted: stored as image/jpeg", async () => {
    const w = await signedIn();
    currentDb = w.db;
    w.fake.rpc("check_in", () => "att-1");
    expect(await act(actionForm(w, {}, new File([new Uint8Array(jpeg)], "s.png", { type: "text/html" })))).toEqual({ redirect: "/today" });
    expect(Object.values(w.fake.state.storage)[0]!.contentType).toBe("image/jpeg");
  });

  it("toggle off with a TSM name still posted: the RPC gets nulls", async () => {
    const w = await signedIn();
    currentDb = w.db;
    w.fake.rpc("check_in", () => "att-1");
    await act(actionForm(w, { joint_working: "", joint_role: "TSM", joint_name: "Manju" }));
    expect(rpcCalls(w.fake)[0]!.body).toMatchObject({ p_joint_working: false, p_joint_role: null, p_joint_name: null });
  });

  for (const [why, h] of [
    ["missing Origin", { host: "field.test" }],
    ["Origin: null", { origin: "null", host: "field.test" }],
    ["foreign Origin", { origin: "https://evil.test", host: "field.test" }],
    ["same Origin but Sec-Fetch-Site cross-site", { origin: ORIGIN, host: "field.test", "sec-fetch-site": "cross-site" }],
  ] as const) {
    it(`${why}: refused, nothing read, nothing uploaded`, async () => {
      const w = await signedIn();
      currentDb = w.db;
      w.fake.rpc("check_in", () => "att-1");
      reqHeaders = new Headers(h);
      const r = await act(actionForm(w));
      expect(r.redirect).toBeUndefined();
      expect(r.thrown ?? r.error).toBeTruthy();
      expect(uploads(w.fake)).toEqual([]);
      expect(rpcCalls(w.fake)).toEqual([]);
      expect(w.fake.calls.some((c) => c.path === "/rest/v1/attendance")).toBe(false);
    });
  }

  it("anonymous: redirected to /login, nothing uploaded", async () => {
    const w = world();
    currentDb = w.db;
    w.fake.rpc("check_in", () => "att-1");
    expect(await act(actionForm(w))).toEqual({ redirect: "/login" });
    expect(uploads(w.fake)).toEqual([]);
  });

  it("inactive officer: redirected to /login?e=inactive, nothing uploaded", async () => {
    const w = world();
    w.fake.state.tables.profiles![0]!.active = false;
    await signedIn(w);
    currentDb = w.db;
    w.fake.rpc("check_in", () => "att-1");
    expect(await act(actionForm(w))).toEqual({ redirect: "/login?e=inactive" });
    expect(uploads(w.fake)).toEqual([]);
  });

  it("admin session: redirected to /login?e=role, nothing uploaded", async () => {
    const w = world();
    const admin = w.fake.addUser({ email: "boss@x.test", password: "pw", role: "admin" });
    w.fake.state.tables.profiles!.push({ id: admin.id, username: "boss", full_name: "Boss", role: "admin", hq: null, active: true });
    expect((await w.db.auth.signInWithPassword({ email: "boss@x.test", password: "pw" })).error).toBeNull();
    currentDb = w.db;
    w.fake.rpc("check_in", () => "att-1");
    expect(await act(actionForm(w))).toEqual({ redirect: "/login?e=role" });
    expect(uploads(w.fake)).toEqual([]);
  });

  it("an unknown RPC failure is returned as friendly text only", async () => {
    const w = await signedIn();
    currentDb = w.db;
    w.fake.rpc("check_in", () => {
      throw new Error('duplicate key value violates unique constraint "attendance_pkey"');
    });
    expect(await act(actionForm(w))).toEqual({ error: "Could not check in. Please try again" });
  });
});

// ------------------------------------------------------------------------------------------------ layout csrf meta
describe("(app) layout csrf meta", () => {
  type El = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
  const find = (node: unknown, pred: (e: El) => boolean): El | undefined => {
    if (!node || typeof node !== "object") return undefined;
    if (Array.isArray(node)) {
      for (const n of node) {
        const hit = find(n, pred);
        if (hit) return hit;
      }
      return undefined;
    }
    const e = node as El;
    if (e.props && pred(e)) return e;
    return e.props ? find(e.props.children, pred) : undefined;
  };
  async function render() {
    const { default: AppLayout } = await import("@/app/(app)/layout");
    return AppLayout({ children: null });
  }
  const sessionIdOf = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")).session_id as string;

  it("the meta token is the one verifyCsrf accepts for this session on a same-origin POST", async () => {
    const w = await signedIn();
    currentDb = w.db;
    const meta = find(await render(), (e) => e.type === "meta" && e.props.name === "csrf-token");
    expect(meta).toBeDefined();
    const token = meta!.props.content as string;
    const sid = sessionIdOf((await w.db.auth.getSession()).data.session!.access_token);
    expect(token).toBe(csrfToken(sid));
    const req = (h: Record<string, string>) => new Request(`${ORIGIN}/api/ping`, { method: "POST", headers: h });
    expect(verifyCsrf(req({ origin: ORIGIN, "x-csrf-token": token }), sid)).toBe(true);
    expect(verifyCsrf(req({ origin: "https://evil.test", "x-csrf-token": token }), sid)).toBe(false);
    expect(verifyCsrf(req({ origin: ORIGIN, "x-csrf-token": token }), "another-session")).toBe(false);
  });

  it("a second session for the same officer gets a different token", async () => {
    const w = await signedIn();
    currentDb = w.db;
    const t1 = find(await render(), (e) => e.type === "meta")!.props.content;
    await w.db.auth.signInWithPassword({ email: w.u.email, password: "pw" });
    const t2 = find(await render(), (e) => e.type === "meta")!.props.content;
    expect(t1).not.toBe(t2);
  });
});

// ------------------------------------------------------------------------------------------------ middleware
describe("middleware changes", () => {
  async function load() {
    vi.resetModules();
    const { middleware } = await import("@/middleware");
    const { NextRequest } = await import("next/server");
    return (path: string, init: RequestInit = {}) => middleware(new NextRequest(`${ORIGIN}${path}`, init as never));
  }
  afterEach(() => vi.unstubAllGlobals());

  describe("1. anonymous next-action pass-through", () => {
    it("anonymous POST with next-action passes on /checkin, /today and / (no redirect, no 401)", async () => {
      const run = await load();
      for (const p of ["/checkin", "/today", "/"]) {
        const r = await run(p, { method: "POST", headers: { "next-action": "7f00aa" } });
        expect(r.status, p).toBe(200);
        expect(r.headers.get("location"), p).toBeNull();
        expect(r.headers.get("content-security-policy"), p).toContain("script-src");
      }
    });
    it("next-action does not open /api: anonymous POST /api/ping is still 401 JSON", async () => {
      const run = await load();
      const r = await run("/api/ping", { method: "POST", headers: { "next-action": "7f00aa", "content-length": "2" } });
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ error: "unauthorized" });
    });
    it("an empty next-action value on POST is still treated as an action (header presence)", async () => {
      const run = await load();
      const r = await run("/checkin", { method: "POST", headers: { "next-action": "" } });
      expect(r.headers.get("location")).toBeNull();
    });
    it("a GET carrying next-action is still redirected to /login (only POST is exempt)", async () => {
      const run = await load();
      const r = await run("/checkin", { method: "GET", headers: { "next-action": "7f00aa" } });
      expect(r.status).toBe(307);
      expect(r.headers.get("location")).toContain("/login");
    });
  });

  describe("2. signed-in non-officer on /api/*", () => {
    async function adminCookie(fake: Fake, role: string | null) {
      const u = fake.addUser({ email: `${randomUUID().slice(0, 6)}@x.test`, password: "pw", ...(role ? { role } : {}) });
      const r = await fake.fetch("http://127.0.0.1:54329/auth/v1/token?grant_type=password", {
        method: "POST",
        headers: { apikey: "k", "content-type": "application/json" },
        body: JSON.stringify({ email: u.email, password: "pw" }),
      });
      return `__Host-ff-auth=base64-${Buffer.from(JSON.stringify(await r.json())).toString("base64url")}`;
    }
    for (const [why, role] of [["admin", "admin"], ["no role", null]] as const) {
      it(`${why}: GET and POST /api/* get 401 JSON, no redirect, and the auth cookie is cleared`, async () => {
        const run = await load();
        const { fake } = world();
        vi.stubGlobal("fetch", fake.fetch);
        for (const [method, path] of [["POST", "/api/ping"], ["GET", "/api/anything/deep"], ["GET", "/api"]] as const) {
          const res = await run(path, { method, headers: { cookie: await adminCookie(fake, role) } });
          expect(res.status, path).toBe(401);
          expect(res.headers.get("location"), path).toBeNull();
          expect(res.headers.get("content-type"), path).toContain("application/json");
          expect(await res.json(), path).toEqual({ error: "unauthorized" });
          const cleared = res.cookies.getAll().filter((c) => c.name.startsWith("__Host-ff-auth"));
          expect(cleared.length, `${path}: Set-Cookie clearing the auth cookie`).toBeGreaterThan(0);
          for (const c of cleared) {
            expect(c.value).toBe("");
            expect(c.maxAge).toBe(0);
          }
        }
      });
    }
    it("an officer on /api/* is not refused by the middleware", async () => {
      const run = await load();
      const { fake, u } = world();
      vi.stubGlobal("fetch", fake.fetch);
      const r = await fake.fetch("http://127.0.0.1:54329/auth/v1/token?grant_type=password", {
        method: "POST",
        headers: { apikey: "k", "content-type": "application/json" },
        body: JSON.stringify({ email: u.email, password: "pw" }),
      });
      const cookie = `__Host-ff-auth=base64-${Buffer.from(JSON.stringify(await r.json())).toString("base64url")}`;
      const res = await run("/api/ping", { method: "POST", headers: { cookie } });
      expect(res.status).toBe(200);
    });
  });

  describe("3. POST /api/ping over 16384 bytes", () => {
    it("16384 passes, 16385 and much larger declared lengths are 413 JSON with CSP", async () => {
      const run = await load();
      for (const len of ["16385", "000016385", "1000000", "99999999999999999999999"]) {
        const r = await run("/api/ping", { method: "POST", headers: { "content-length": len } });
        expect(r.status, len).toBe(413);
        expect(r.headers.get("content-type")).toContain("application/json");
        expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
        expect(await r.json()).toEqual({ error: "too_large" });
      }
      expect((await run("/api/ping", { method: "POST", headers: { "content-length": "16384" } })).status).not.toBe(413);
      expect((await run("/api/ping", { method: "POST", headers: { "content-length": "0" } })).status).not.toBe(413);
    });
    it("413 is decided before the session is checked or the body is read", async () => {
      const run = await load();
      const spy = vi.fn(async () => {
        throw new Error("network must not be touched");
      });
      vi.stubGlobal("fetch", spy);
      const body = new ReadableStream({
        pull() {
          throw new Error("body must not be read");
        },
      });
      const r = await run("/api/ping", { method: "POST", headers: { "content-length": "20000", cookie: "__Host-ff-auth=base64-eyJ4IjoxfQ" }, body, duplex: "half" } as RequestInit);
      expect(r.status).toBe(413);
      expect(spy).not.toHaveBeenCalled();
    });
    it("only POST /api/ping is capped: GET/PUT on it and POST on other routes are not 413", async () => {
      const run = await load();
      expect((await run("/api/ping", { method: "PUT", headers: { "content-length": "99999" } })).status).not.toBe(413);
      expect((await run("/api/ping/x", { method: "POST", headers: { "content-length": "99999" } })).status).not.toBe(413);
      expect((await run("/checkin", { method: "POST", headers: { "content-length": "99999", "next-action": "a" } })).status).not.toBe(413);
    });
  });
});
