// T2.3b edge cases: parseVisitForm limits (every length boundary, value formats, reason/order-field dropping, audio
// seconds, photo geo: missing, (0,0), stale, 5 km away), saveVisit (audio > 5 MB, PNG as audio, an RPC timeout after
// the uploads, the phone only as phone_enc/phone_hash), the two Server Actions (session officer id, cross-site POST,
// per-officer rate limits, redirects, the phone never in args/logs/redirects), loadSaved and the saved page (notFound
// for every bad id, the visits_v query, HTML escaped).
import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import sharp from "sharp";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFake, type Fake } from "./fake-supabase/handler.ts";

vi.mock("server-only", () => ({}));

// Seams: request headers, the user's Supabase client, redirect/notFound and revalidatePath.
let currentDb: SupabaseClient;
let reqHeaders = new Headers();
class Redirect extends Error {
  constructor(readonly url: string) {
    super(`redirect:${url}`);
  }
}
class NotFound extends Error {
  constructor() {
    super("NEXT_NOT_FOUND");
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
  notFound: () => {
    throw new NotFound();
  },
}));
const revalidated: unknown[][] = [];
vi.mock("next/cache", () => ({ revalidatePath: (...a: unknown[]) => void revalidated.push(a) }));
vi.mock("@/lib/supabase/server", async (orig) => ({ ...(await orig<typeof import("@/lib/supabase/server")>()), createSupabase: async () => currentDb }));
vi.mock("@/app/(auth)/login/actions", () => ({ logout: async () => undefined }));

const ORIGIN = "https://field.test";
const b64 = (n: number) => Buffer.alloc(n, 9).toString("base64");
vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:54329");
vi.stubEnv("SUPABASE_ANON_KEY", "k");
vi.stubEnv("CSRF_SECRET", b64(48));
vi.stubEnv("FIELD_ASSIST_DATA_KEY", b64(32));
vi.stubEnv("FIELD_ASSIST_HASH_KEY", b64(48));
vi.stubEnv("PUBLIC_ORIGIN", ORIGIN);

const { UploadRejected } = await import("@/lib/uploads");
const { lookupShop, loadSaved, parseVisitForm, saveVisit, MSG_PHONE } = await import("@/lib/visits");
const { saveVisitAction, lookupAction } = await import("@/app/(app)/visits/actions");
const { default: SavedPage } = await import("@/app/(app)/visits/[id]/saved/page");

const NOW = new Date("2026-12-02T04:30:00Z"); // 10:00 IST
const KEY = "11111111-1111-4111-8111-111111111111";
const VID = "22222222-2222-4222-8222-222222222222";
const PHONE_RAW = "+91 98450 12345";
const PHONE = "9845012345";
const INPUT = "Check the details and try again";
const AUDIO_MSG = "Could not use the voice note. Record it again";
const UNAVAILABLE = "Service unavailable. Please try again shortly";
const TOO_MANY = "Too many attempts, try again in a minute";
const noLoc = (n: number) => `Photo ${n} has no location. Retake it with location on`;
const MB5 = 5 * 1024 * 1024;
const WEBM = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

let jpeg: Buffer;
let png: Buffer;
beforeAll(async () => {
  jpeg = await sharp({ create: { width: 16, height: 12, channels: 3, background: "#808080" } }).jpeg().toBuffer();
  png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#fff" } }).png().toBuffer();
});

/** The FormData T2.3c posts; `now` is the server clock used for client_now and the photo times. */
function form(over: Record<string, string | null> = {}, now = NOW): FormData {
  const iso = (ms: number) => new Date(now.getTime() + ms).toISOString();
  const base: Record<string, string> = {
    client_key: KEY,
    shop: "Sri Murugan Stores",
    shopkeeper: "Murugan",
    phone: PHONE_RAW,
    area: "T. Nagar",
    lat: "13.0418",
    lng: "80.2341",
    outcome: "order",
    notes: "2 cases",
    value: "1,00,000",
    reason: "",
    audio_seconds: "",
    client_now: iso(0),
  };
  for (const n of [1, 2, 3]) {
    Object.assign(base, {
      [`photo${n}_lat`]: "13.0418",
      [`photo${n}_lng`]: "80.2341",
      [`photo${n}_acc`]: "12",
      [`photo${n}_taken_at`]: iso(-60_000),
      [`photo${n}_fix_at`]: iso(-61_000),
    });
  }
  const fd = new FormData();
  for (const [k, v] of Object.entries({ ...base, ...over })) if (v !== null) fd.set(k, v);
  return fd;
}
const parse = (fd: FormData) => parseVisitForm(fd, NOW);
const why = (fd: FormData): string => {
  try {
    parse(fd);
  } catch (e) {
    return e instanceof UploadRejected ? e.reason : `other:${String(e)}`;
  }
  return "ok";
};
const isoAt = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

// ------------------------------------------------------------------------------------------------ parseVisitForm
describe("parseVisitForm: lengths (0 / 1 / max / max+1)", () => {
  const cases: [string, number, Record<string, string>][] = [
    ["shop", 80, {}],
    ["shopkeeper", 60, {}],
    ["notes", 1000, { outcome: "order" }],
  ];
  for (const [field, max, extra] of cases) {
    it(`${field}: 0 and whitespace-only rejected, 1 and ${max} accepted, ${max + 1} rejected`, () => {
      expect(why(form({ ...extra, [field]: "" }))).toBe(INPUT);
      expect(why(form({ ...extra, [field]: "   " }))).toBe(INPUT);
      expect(why(form({ ...extra, [field]: "a" }))).toBe("ok");
      expect(why(form({ ...extra, [field]: "a".repeat(max) }))).toBe("ok");
      expect(why(form({ ...extra, [field]: "a".repeat(max + 1) }))).toBe(INPUT);
      // Surrounding spaces are trimmed before counting.
      expect(why(form({ ...extra, [field]: ` ${"a".repeat(max)} ` }))).toBe("ok");
    });
  }

  it("area: 0 (empty or missing) accepted, 1 and 120 accepted, 121 rejected", () => {
    expect(parse(form({ area: "" })).area).toBe("");
    expect(parse(form({ area: null })).area).toBe("");
    expect(why(form({ area: "a" }))).toBe("ok");
    expect(why(form({ area: "a".repeat(120) }))).toBe("ok");
    expect(why(form({ area: "a".repeat(121) }))).toBe(INPUT);
  });

  it("shop of 80 non-BMP characters is 80 characters (matches SQL char_length), accepted; 81 rejected", () => {
    expect(why(form({ shop: "😀".repeat(80) }))).toBe("ok");
    expect(why(form({ shop: "😀".repeat(81) }))).toBe(INPUT);
  });

  it("missing text fields (not posted at all) are rejected, not crashed on", () => {
    for (const k of ["shop", "shopkeeper", "client_key", "outcome"]) expect(why(form({ [k]: null })), k).toBe(INPUT);
    expect(why(form({ phone: null }))).toBe(MSG_PHONE);
  });
});

describe("parseVisitForm: client_key, phone, outcome", () => {
  it("client_key must be a UUID", () => {
    for (const k of ["", "not-a-uuid", "11111111-1111-4111-8111-11111111111", `${KEY}x`, `../${KEY}`]) expect(why(form({ client_key: k })), k).toBe(INPUT);
  });

  it('the phone "+91 98450 12345" normalises to 10 digits', () => {
    expect(parse(form({ phone: PHONE_RAW })).phone).toBe(PHONE);
    for (const p of ["98450-12345", "098450 12345", "919845012345", "9845012345"]) expect(parse(form({ phone: p })).phone, p).toBe(PHONE);
  });

  it("an invalid phone gets exactly the 10-digit message", () => {
    for (const p of ["", "12345", "5845012345", "98450123456", "+1 98450 12345", "98450 1234x", "9".repeat(65)]) expect(why(form({ phone: p })), p).toBe(MSG_PHONE);
  });

  it("outcome must be order or not_converted", () => {
    for (const o of ["", "ORDER", "converted", "order "]) expect(why(form({ outcome: o })), o).toBe(INPUT);
  });
});

describe("parseVisitForm: order value", () => {
  it('"1,00,000" is accepted as 100000', () => {
    expect(parse(form({ value: "1,00,000" })).value).toBe(100_000);
  });
  it('"-5" and "1e9" are rejected', () => {
    expect(why(form({ value: "-5" }))).toBe(INPUT);
    expect(why(form({ value: "1e9" }))).toBe(INPUT);
  });
  it("0 and 10,000,000 (both forms) accepted; 10,000,001 rejected", () => {
    expect(parse(form({ value: "0" })).value).toBe(0);
    expect(parse(form({ value: "10000000" })).value).toBe(10_000_000);
    expect(parse(form({ value: "1,00,00,000" })).value).toBe(10_000_000);
    expect(why(form({ value: "10000001" }))).toBe(INPUT);
    expect(why(form({ value: "1,00,00,001" }))).toBe(INPUT);
  });
  it("other malformed values are rejected", () => {
    for (const v of ["4250.50", "1,0,000", ",000", "1,00,000,", "₹4250", "0x10", "Infinity", "NaN", "१००", "12 345", "+5"]) expect(why(form({ value: v })), v).toBe(INPUT);
  });
});

describe("parseVisitForm: outcome-specific fields", () => {
  it("an order drops the posted reason", () => {
    const v = parse(form({ outcome: "order", reason: "Price" }));
    expect(v.reason).toBeNull();
    expect(v.notes).toBe("2 cases");
  });
  it("not_converted drops notes and value, even invalid ones", () => {
    const v = parse(form({ outcome: "not_converted", reason: "Stock full", notes: "x".repeat(5000), value: "1e9" }));
    expect(v).toMatchObject({ notes: null, value: null, reason: "Stock full" });
  });
  it("not_converted: each of the four reasons, or empty, accepted; anything else rejected", () => {
    for (const r of ["Price", "Stock full", "Owner absent", "Other"]) expect(parse(form({ outcome: "not_converted", reason: r })).reason).toBe(r);
    expect(parse(form({ outcome: "not_converted", reason: "" })).reason).toBeNull();
    expect(parse(form({ outcome: "not_converted", reason: null })).reason).toBeNull();
    for (const r of ["price", "Busy", "<b>Price</b>"]) expect(why(form({ outcome: "not_converted", reason: r })), r).toBe(INPUT);
  });
});

describe("parseVisitForm: audio_seconds", () => {
  const withAudio = (secs: string | null) => {
    const fd = form({ audio_seconds: secs });
    fd.set("audio", new File([WEBM], "a.webm", { type: "audio/webm" }));
    return fd;
  };
  it("1 and 180 accepted; 0, 181, missing, -1, 1.5 rejected", () => {
    expect(parse(withAudio("1")).audioSeconds).toBe(1);
    expect(parse(withAudio("180")).audioSeconds).toBe(180);
    for (const s of ["0", "181", null, "", "-1", "1.5", "1e2"]) expect(why(withAudio(s)), String(s)).toBe(INPUT);
  });
  it("no audio file (or an empty one): audio_seconds ignored", () => {
    expect(parse(form({ audio_seconds: "999" })).audioSeconds).toBeNull();
    const fd = form({ audio_seconds: "999" });
    fd.set("audio", new File([], "a.webm"));
    expect(parse(fd).audioSeconds).toBeNull();
  });
});

describe("parseVisitForm: photo geo", () => {
  it("one photo missing its fix: that photo's number is named", () => {
    for (const n of [1, 2, 3]) expect(why(form({ [`photo${n}_lat`]: null }))).toBe(noLoc(n));
    expect(why(form({ photo3_fix_at: null }))).toBe(noLoc(3));
    expect(why(form({ photo1_acc: "" }))).toBe(noLoc(1));
  });
  it("one photo at (0, 0) is treated as no location", () => {
    expect(why(form({ photo2_lat: "0", photo2_lng: "0" }))).toBe(noLoc(2));
    expect(why(form({ photo2_lat: "0.009", photo2_lng: "-0.009" }))).toBe(noLoc(2));
  });
  it("the visit's own lat/lng at (0, 0), out of range or missing is rejected", () => {
    for (const o of <Record<string, string | null>[]>[{ lat: "0", lng: "0" }, { lat: "91", lng: "80" }, { lat: "13", lng: "181" }, { lat: null }, { lng: "1e2" }]) expect(why(form(o)), JSON.stringify(o)).toBe(INPUT);
  });
  it("a stale photo: taken 1800 s ago accepted, 1801 s rejected", () => {
    expect(why(form({ photo1_taken_at: isoAt(-1_800_000), photo1_fix_at: isoAt(-1_800_000) }))).toBe("ok");
    expect(why(form({ photo1_taken_at: isoAt(-1_801_000), photo1_fix_at: isoAt(-1_801_000) }))).toBe(noLoc(1));
  });
  it("a stale fix: more than 120 s before the shot, or more than 5 s after, rejected", () => {
    expect(why(form({ photo2_taken_at: isoAt(-60_000), photo2_fix_at: isoAt(-180_000) }))).toBe("ok");
    expect(why(form({ photo2_taken_at: isoAt(-60_000), photo2_fix_at: isoAt(-181_000) }))).toBe(noLoc(2));
    expect(why(form({ photo2_taken_at: isoAt(-60_000), photo2_fix_at: isoAt(-55_000) }))).toBe("ok");
    expect(why(form({ photo2_taken_at: isoAt(-60_000), photo2_fix_at: isoAt(-54_000) }))).toBe(noLoc(2));
  });
  it("photo times are shifted by the client clock skew", () => {
    // Client clock 1 h behind: its times look 1 h old, but the skew corrects them.
    const fd = form({}, new Date(NOW.getTime() - 3_600_000));
    expect(why(fd)).toBe("ok");
  });
  it("client_now missing or more than 12 h off: the clock message, not a crash", () => {
    expect(why(form({ client_now: null }))).toBe("clock");
    expect(why(form({}, new Date(NOW.getTime() - 13 * 3_600_000)))).toBe("clock");
  });
  it("a photo 5 km from the shop is accepted with its own coordinates kept", () => {
    const v = parse(form({ photo3_lat: "13.0868", photo3_lng: "80.2341" })); // ~5 km north
    expect(v.photos[2]).toMatchObject({ lat: 13.0868, lng: 80.2341 });
    expect(v).toMatchObject({ lat: 13.0418, lng: 80.2341 });
  });
  it("accuracy 0 or over 100 m is no location", () => {
    expect(why(form({ photo1_acc: "0" }))).toBe(noLoc(1));
    expect(why(form({ photo1_acc: "100" }))).toBe("ok");
    expect(why(form({ photo1_acc: "101" }))).toBe(noLoc(1));
  });
});

// ------------------------------------------------------------------------------------------------ saveVisit
function world() {
  const fake = createFake({ anonKey: "k" });
  const u = fake.addUser({ email: `o${randomUUID().slice(0, 8)}@x.test`, password: "pw", role: "officer" });
  fake.state.tables.profiles = [{ id: u.id, username: "ravi", full_name: "Ravi Kumar", role: "officer", hq: "Chennai", active: true }];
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
type W = Awaited<ReturnType<typeof signedIn>>;
const rpcCalls = (fake: Fake, name = "record_visit") => fake.calls.filter((c) => c.path === `/rest/v1/rpc/${name}`);
const uploads = (fake: Fake) => fake.calls.filter((c) => c.path.startsWith("/storage/v1/object/"));
const okRpc = (w: W, dup = false) => {
  let args: Record<string, unknown> = {};
  w.fake.rpc("record_visit", (a) => {
    args = a;
    return { visit_id: VID, duplicate: dup, seen_before: null };
  });
  return () => args;
};

describe("saveVisit", () => {
  it("audio over 5 MB: the voice-note message, nothing uploaded, no RPC", async () => {
    const w = await signedIn();
    okRpc(w);
    const big = Buffer.concat([WEBM, Buffer.alloc(MB5 - 3)]);
    const r = await saveVisit(w.db, w.u.id, parse(form()), { photos: [jpeg, jpeg, jpeg], audio: big }, NOW);
    expect(r).toEqual({ ok: false, error: AUDIO_MSG });
    expect(uploads(w.fake)).toEqual([]);
    expect(rpcCalls(w.fake)).toEqual([]);
  });

  it("audio of exactly 5 MB is accepted and stored as audio/webm under visit-audio", async () => {
    const w = await signedIn();
    const args = okRpc(w);
    const exact = Buffer.concat([WEBM, Buffer.alloc(MB5 - 4)]);
    const r = await saveVisit(w.db, w.u.id, parse(form()), { photos: [jpeg, jpeg, jpeg], audio: exact }, NOW);
    expect(r.ok).toBe(true);
    const key = Object.keys(w.fake.state.storage).find((k) => k.startsWith("visit-audio/"))!;
    expect(key).toMatch(new RegExp(`^visit-audio/${w.u.id}/2026-12-02/[0-9a-f-]{36}\\.webm$`));
    expect(w.fake.state.storage[key]!.contentType).toBe("audio/webm");
    expect(args().p_audio_path).toBe(key);
  });

  it("PNG bytes posted as audio: rejected, nothing uploaded, no RPC", async () => {
    const w = await signedIn();
    okRpc(w);
    const r = await saveVisit(w.db, w.u.id, parse(form()), { photos: [jpeg, jpeg, jpeg], audio: png }, NOW);
    expect(r).toEqual({ ok: false, error: AUDIO_MSG });
    expect(uploads(w.fake)).toEqual([]);
    expect(rpcCalls(w.fake)).toEqual([]);
  });

  it("a PNG posted as a photo: nothing uploaded", async () => {
    const w = await signedIn();
    okRpc(w);
    const r = await saveVisit(w.db, w.u.id, parse(form()), { photos: [jpeg, png, jpeg], audio: null }, NOW);
    expect(r.ok).toBe(false);
    expect(uploads(w.fake)).toEqual([]);
  });

  it("an RPC timeout after the uploads: unavailable text; a retry with the same client_key yields one visit", async () => {
    const w = await signedIn();
    const visits = new Map<string, string>();
    w.fake.rpc("record_visit", (a) => {
      const k = String(a.p_client_key);
      const dup = visits.has(k);
      if (!dup) visits.set(k, VID);
      return { visit_id: visits.get(k), duplicate: dup, seen_before: null };
    });
    w.fake.failNext("/rest/v1/rpc/record_visit", { timeout: true });
    const input = parse(form());
    const r1 = await saveVisit(w.db, w.u.id, input, { photos: [jpeg, jpeg, jpeg], audio: null }, NOW);
    expect(r1).toEqual({ ok: false, error: UNAVAILABLE });
    expect(Object.keys(w.fake.state.storage).filter((k) => k.startsWith("visit-photos/"))).toHaveLength(3);
    expect(visits.size).toBe(0);
    const r2 = await saveVisit(w.db, w.u.id, input, { photos: [jpeg, jpeg, jpeg], audio: null }, NOW);
    expect(r2).toEqual({ ok: true, id: VID, duplicate: false });
    const r3 = await saveVisit(w.db, w.u.id, input, { photos: [jpeg, jpeg, jpeg], audio: null }, NOW);
    expect(r3).toEqual({ ok: true, id: VID, duplicate: true });
    expect(visits.size).toBe(1);
  });

  it("a 5xx on the RPC or a storage failure mid-upload: friendly text, no RPC after a failed upload", async () => {
    const w = await signedIn();
    okRpc(w);
    w.fake.failNext("/storage/v1/object/visit-photos", { status: 500 });
    const r = await saveVisit(w.db, w.u.id, parse(form()), { photos: [jpeg, jpeg, jpeg], audio: null }, NOW);
    expect(r.ok).toBe(false);
    expect(rpcCalls(w.fake)).toEqual([]);
  });

  it("the phone reaches the RPC only as phone_enc and phone_hash", async () => {
    const w = await signedIn();
    const args = okRpc(w);
    await saveVisit(w.db, w.u.id, parse(form({ phone: PHONE_RAW })), { photos: [jpeg, jpeg, jpeg], audio: null }, NOW);
    const s = JSON.stringify(args());
    for (const frag of [PHONE, "98450", "12345", PHONE_RAW]) expect(s).not.toContain(frag);
    expect(Object.keys(args()).filter((k) => /phone/.test(k)).sort()).toEqual(["p_phone_enc", "p_phone_hash"]);
    for (const c of w.fake.calls) expect(`${c.path}${c.search}${JSON.stringify(c.body)}`).not.toContain(PHONE);
  });

  it("a photo 5 km away is sent with its own coordinates (the RPC computes the distance)", async () => {
    const w = await signedIn();
    const args = okRpc(w);
    const r = await saveVisit(w.db, w.u.id, parse(form({ photo3_lat: "13.0868" })), { photos: [jpeg, jpeg, jpeg], audio: null }, NOW);
    expect(r.ok).toBe(true);
    const photos = args().p_photos as { kind: string; lat: number; lng: number; path: string }[];
    expect(photos.map((p) => p.kind)).toEqual(["shop_front", "shop_banner", "shop_selfie"]);
    expect(photos[2]).toMatchObject({ lat: 13.0868, lng: 80.2341 });
    expect(args()).toMatchObject({ p_lat: 13.0418, p_lng: 80.2341 });
  });

  it("order: p_reason null; not_converted: p_order_notes and p_order_value null", async () => {
    const w = await signedIn();
    const args = okRpc(w);
    await saveVisit(w.db, w.u.id, parse(form({ outcome: "order", reason: "Price" })), { photos: [jpeg, jpeg, jpeg], audio: null }, NOW);
    expect(args()).toMatchObject({ p_outcome: "order", p_order_notes: "2 cases", p_order_value: 100000, p_reason: null });
    await saveVisit(w.db, w.u.id, parse(form({ outcome: "not_converted", reason: "Price", notes: "x", value: "5" })), { photos: [jpeg, jpeg, jpeg], audio: null }, NOW);
    expect(args()).toMatchObject({ p_outcome: "not_converted", p_order_notes: null, p_order_value: null, p_reason: "Price" });
  });

  it("HTML in the shop name is passed through as text (escaping is the renderer's job)", async () => {
    const w = await signedIn();
    const args = okRpc(w);
    const shop = `<img src=x onerror="alert(1)">`;
    await saveVisit(w.db, w.u.id, parse(form({ shop })), { photos: [jpeg, jpeg, jpeg], audio: null }, NOW);
    expect(args().p_shop_name).toBe(shop);
  });

  it("a malformed RPC answer (non-UUID visit_id) is a failure, not a redirect target", async () => {
    const w = await signedIn();
    w.fake.rpc("record_visit", () => ({ visit_id: "../../today", duplicate: false }));
    const r = await saveVisit(w.db, w.u.id, parse(form()), { photos: [jpeg, jpeg, jpeg], audio: null }, NOW);
    expect(r.ok).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------ the actions
async function act<T>(fn: () => Promise<T>): Promise<{ value?: T; redirect?: string; thrown?: string }> {
  try {
    return { value: await fn() };
  } catch (e) {
    if (e instanceof Redirect) return { redirect: e.url };
    return { thrown: e instanceof Error ? e.message : String(e) };
  }
}
function actionForm(over: Record<string, string | null> = {}, photos: (File | string | null)[] = [0, 1, 2].map(() => new File([new Uint8Array(jpeg)], "p.jpg", { type: "image/jpeg" }))) {
  const fd = form(over, new Date());
  photos.forEach((p, i) => {
    if (p !== null) fd.set(`photo${i + 1}`, p);
  });
  return fd;
}
const sameOrigin = () => new Headers({ origin: ORIGIN, host: "field.test" });
const save = (fd: FormData) => act(() => saveVisitAction(fd));
const look = (phone: string | null) => {
  const fd = new FormData();
  if (phone !== null) fd.set("phone", phone);
  return act(() => lookupAction(fd));
};

/** Captures everything written to stdout/stderr/console while fn runs. */
async function captureLogs<T>(fn: () => Promise<T>): Promise<{ out: string; r: T }> {
  const chunks: string[] = [];
  const grab = (...a: unknown[]) => void chunks.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x) ?? String(x))).join(" "));
  const spies = [
    vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => (grab(String(c)), true)),
    vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => (grab(String(c)), true)),
    ...(["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(grab)),
  ];
  try {
    const r = await fn();
    return { out: chunks.join("\n"), r };
  } finally {
    for (const s of spies) s.mockRestore();
  }
}

describe("saveVisitAction", () => {
  beforeEach(() => {
    reqHeaders = sameOrigin();
    revalidated.length = 0;
  });
  afterEach(() => vi.restoreAllMocks());

  it("success: redirect to /visits/<id>/saved, /today revalidated", async () => {
    const w = await signedIn();
    currentDb = w.db;
    okRpc(w);
    expect(await save(actionForm())).toEqual({ redirect: `/visits/${VID}/saved` });
    expect(revalidated).toEqual([["/today"]]);
  });

  it("duplicate:true redirects to the same saved page", async () => {
    const w = await signedIn();
    currentDb = w.db;
    okRpc(w, true);
    expect(await save(actionForm())).toEqual({ redirect: `/visits/${VID}/saved` });
  });

  it("not_started and day_finished redirect to /today", async () => {
    for (const code of ["not_started", "day_finished"]) {
      const w = await signedIn();
      currentDb = w.db;
      w.fake.rpc("record_visit", () => {
        throw new Error(code);
      });
      expect(await save(actionForm())).toEqual({ redirect: "/today" });
    }
  });

  it("officer_id comes from the session; an injected officer_id / uid / p_officer_id is ignored", async () => {
    const w = await signedIn();
    currentDb = w.db;
    const args = okRpc(w);
    const evil = "33333333-3333-4333-8333-333333333333";
    const r = await save(actionForm({ officer_id: evil, uid: evil, p_officer_id: evil, user_id: evil }));
    expect(r.redirect).toBe(`/visits/${VID}/saved`);
    expect(JSON.stringify(args())).not.toContain(evil);
    const keys = Object.keys(w.fake.state.storage);
    expect(keys).toHaveLength(3);
    for (const k of keys) expect(k.startsWith(`visit-photos/${w.u.id}/`), k).toBe(true);
    for (const c of w.fake.calls) expect(`${c.path}${c.search}${JSON.stringify(c.body)}`).not.toContain(evil);
  });

  it("the phone never appears in RPC args, any request, logs, the redirect or the returned state", async () => {
    const w = await signedIn();
    currentDb = w.db;
    okRpc(w);
    const { out, r } = await captureLogs(() => save(actionForm({ phone: PHONE_RAW })));
    expect(r.redirect).toBe(`/visits/${VID}/saved`);
    for (const frag of [PHONE, PHONE_RAW, "98450"]) {
      expect(out).not.toContain(frag);
      expect(r.redirect).not.toContain(frag);
    }
    for (const c of w.fake.calls) expect(`${c.path}${c.search}${JSON.stringify(c.body)}`).not.toContain(PHONE);
    // Also on a failing RPC.
    const w2 = await signedIn();
    currentDb = w2.db;
    w2.fake.rpc("record_visit", () => {
      throw new Error(`bad_input ${PHONE}`);
    });
    const f = await captureLogs(() => save(actionForm({ client_key: randomUUID() })));
    expect(JSON.stringify(f.r)).not.toContain(PHONE);
    expect(f.out).not.toContain(PHONE);
  });

  it("one photo file missing, empty or a string: friendly text, nothing uploaded, no RPC", async () => {
    const f = () => new File([new Uint8Array(jpeg)], "p.jpg", { type: "image/jpeg" });
    for (const photos of [[f(), null, f()], [f(), f(), new File([], "p.jpg")], ["not-a-file", f(), f()]] as (File | string | null)[][]) {
      const w = await signedIn();
      currentDb = w.db;
      okRpc(w);
      const r = await save(actionForm({}, photos));
      expect(r.value?.error).toBeTruthy();
      expect(uploads(w.fake)).toEqual([]);
      expect(rpcCalls(w.fake)).toEqual([]);
    }
  });

  it("a photo missing its fix: the Photo N message and nothing uploaded", async () => {
    const w = await signedIn();
    currentDb = w.db;
    okRpc(w);
    expect(await save(actionForm({ photo2_lng: null }))).toEqual({ value: { error: noLoc(2) } });
    expect(uploads(w.fake)).toEqual([]);
    expect(rpcCalls(w.fake)).toEqual([]);
  });

  it("audio over 5 MB and PNG-as-audio through the action: voice-note message, nothing uploaded", async () => {
    for (const bytes of [Buffer.concat([WEBM, Buffer.alloc(MB5)]), png]) {
      const w = await signedIn();
      currentDb = w.db;
      okRpc(w);
      const fd = actionForm({ audio_seconds: "10" });
      fd.set("audio", new File([new Uint8Array(bytes)], "a.webm", { type: "audio/webm" }));
      expect(await save(fd)).toEqual({ value: { error: AUDIO_MSG } });
      expect(uploads(w.fake)).toEqual([]);
    }
  });

  it("an RPC timeout after the uploads: the unavailable text, no redirect, no revalidate", async () => {
    const w = await signedIn();
    currentDb = w.db;
    okRpc(w);
    w.fake.failNext("/rest/v1/rpc/record_visit", { timeout: true });
    expect(await save(actionForm())).toEqual({ value: { error: UNAVAILABLE } });
    expect(uploads(w.fake)).toHaveLength(3);
    expect(revalidated).toEqual([]);
  });

  for (const [label, h] of [
    ["missing Origin", { host: "field.test" }],
    ["Origin: null", { origin: "null", host: "field.test" }],
    ["foreign Origin", { origin: "https://evil.test", host: "field.test" }],
    ["same Origin but Sec-Fetch-Site cross-site", { origin: ORIGIN, host: "field.test", "sec-fetch-site": "cross-site" }],
  ] as const) {
    it(`cross-site POST (${label}): refused, nothing uploaded, no RPC`, async () => {
      const w = await signedIn();
      currentDb = w.db;
      okRpc(w);
      reqHeaders = new Headers(h);
      const r = await save(actionForm());
      expect(r.redirect).toBeUndefined();
      expect(r.thrown ?? r.value?.error).toBeTruthy();
      expect(uploads(w.fake)).toEqual([]);
      expect(rpcCalls(w.fake)).toEqual([]);
    });
  }

  it("anonymous: redirected to /login, nothing uploaded", async () => {
    const w = world();
    currentDb = w.db;
    okRpc(w);
    expect(await save(actionForm())).toEqual({ redirect: "/login" });
    expect(uploads(w.fake)).toEqual([]);
  });

  it("rate limit: 10 saves per minute per officer; the 11th uploads nothing; another officer is unaffected", async () => {
    const a = await signedIn();
    currentDb = a.db;
    okRpc(a);
    for (let i = 0; i < 10; i++) expect((await save(actionForm({ photo1_lat: null }))).value?.error, `attempt ${i + 1}`).toBe(noLoc(1));
    expect(await save(actionForm())).toEqual({ value: { error: TOO_MANY } });
    expect(uploads(a.fake)).toEqual([]);
    expect(rpcCalls(a.fake)).toEqual([]);
    const b = await signedIn();
    currentDb = b.db;
    okRpc(b);
    expect(await save(actionForm())).toEqual({ redirect: `/visits/${VID}/saved` });
  });
});

describe("lookupAction", () => {
  beforeEach(() => {
    reqHeaders = sameOrigin();
  });

  const seen = (w: W, row: Record<string, unknown> | null) => {
    const hashes: string[] = [];
    w.fake.rpc("shop_seen", (a) => {
      hashes.push(String(a.p_phone_hash));
      return row ? [row] : [];
    });
    return hashes;
  };

  it('"Visited before · <date> by you" and "by <name>", the date in IST', async () => {
    const w = await signedIn();
    currentDb = w.db;
    seen(w, { last_visit_at: "2026-11-30T19:00:00Z", by_name: "Ravi Kumar", by_me: true }); // 1 Dec 00:30 IST
    expect(await look(PHONE_RAW)).toEqual({ value: "Visited before · 1 Dec by you" });
    const w2 = await signedIn();
    currentDb = w2.db;
    seen(w2, { last_visit_at: "2026-11-30T18:29:00Z", by_name: "Priya", by_me: false }); // 30 Nov 23:59 IST
    expect(await look(PHONE)).toEqual({ value: "Visited before · 30 Nov by Priya" });
  });

  it("never visited, invalid or missing phone: empty, and an invalid phone makes no RPC", async () => {
    const w = await signedIn();
    currentDb = w.db;
    const hashes = seen(w, null);
    expect(await look(PHONE)).toEqual({ value: "" });
    expect(hashes).toHaveLength(1);
    for (const p of ["", "123", "5845012345", null]) expect(await look(p)).toEqual({ value: "" });
    expect(hashes).toHaveLength(1);
  });

  it("an RPC error, a malformed row or a bad date: empty", async () => {
    for (const fn of [
      () => {
        throw new Error("not_officer");
      },
      () => [{ last_visit_at: 5, by_name: "x", by_me: false }],
      () => [{ last_visit_at: "garbage", by_name: "x", by_me: false }],
    ]) {
      const w = await signedIn();
      currentDb = w.db;
      w.fake.rpc("shop_seen", fn);
      expect(await look(PHONE)).toEqual({ value: "" });
    }
  });

  it("the phone travels only as a hash in the RPC body, never in a URL or logs", async () => {
    const w = await signedIn();
    currentDb = w.db;
    seen(w, { last_visit_at: "2026-12-01T05:00:00Z", by_name: "Ravi", by_me: false });
    const { out } = await captureLogs(() => look(PHONE_RAW));
    const calls = rpcCalls(w.fake, "shop_seen");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.search).toBe("");
    expect((calls[0]!.body as Record<string, unknown>).p_phone_hash).toMatch(/^[0-9a-f]{64}$/);
    for (const c of w.fake.calls) expect(`${c.path}${c.search}${JSON.stringify(c.body)}`).not.toContain(PHONE);
    expect(out).not.toContain(PHONE);
  });

  it("the same phone in any format gives the same hash", async () => {
    const w = await signedIn();
    currentDb = w.db;
    const hashes = seen(w, null);
    for (const p of [PHONE_RAW, PHONE, "098450-12345", "919845012345"]) await look(p);
    expect(new Set(hashes).size).toBe(1);
    expect(hashes).toHaveLength(4);
  });

  it("cross-site POST refused: no RPC", async () => {
    const w = await signedIn();
    currentDb = w.db;
    const hashes = seen(w, { last_visit_at: "2026-12-01T05:00:00Z", by_name: "Ravi", by_me: false });
    reqHeaders = new Headers({ origin: "https://evil.test", host: "field.test" });
    const r = await look(PHONE);
    expect(r.value ?? "").toBe("");
    expect(r.thrown).toBeTruthy();
    expect(hashes).toEqual([]);
  });

  it("rate limit: 30 lookups per minute per officer; the 31st is empty with no RPC; another officer is unaffected", async () => {
    const a = await signedIn();
    currentDb = a.db;
    const hashes = seen(a, { last_visit_at: "2026-12-01T05:00:00Z", by_name: "Ravi", by_me: false });
    for (let i = 0; i < 30; i++) expect((await look(PHONE)).value, `lookup ${i + 1}`).toMatch(/^Visited before/);
    expect(await look(PHONE)).toEqual({ value: "" });
    expect(hashes).toHaveLength(30);
    const b = await signedIn();
    currentDb = b.db;
    seen(b, { last_visit_at: "2026-12-01T05:00:00Z", by_name: "Ravi", by_me: false });
    expect((await look(PHONE)).value).toMatch(/^Visited before/);
  });

  it("lookupShop directly: the edge phone formats", async () => {
    const w = await signedIn();
    const hashes = seen(w, null);
    expect(await lookupShop(w.db, PHONE_RAW)).toBeNull();
    expect(await lookupShop(w.db, "+91 58450 12345")).toBeNull();
    expect(hashes).toHaveLength(1);
  });
});

// ------------------------------------------------------------------------------------------------ saved page
describe("loadSaved and the saved page", () => {
  const OTHER_VID = "4444abcd-4444-4444-8444-44444444ef44";
  async function seeded() {
    const w = await signedIn();
    currentDb = w.db;
    w.fake.state.tables.visits_v = [
      { id: VID, officer_id: w.u.id, shop_name: `<script>alert(1)</script> & "Stores"`, outcome: "order", order_value: "4250.50", audio_path: null, phone_enc: "v1.SECRET", phone_hash: "f".repeat(64), phone: PHONE },
      { id: OTHER_VID, officer_id: "55555555-5555-4555-8555-555555555555", shop_name: "Their Shop", outcome: "order", order_value: 1, audio_path: null },
    ];
    return w;
  }
  const render = async (id: string) => {
    try {
      return { html: renderToStaticMarkup(await SavedPage({ params: Promise.resolve({ id }) })) };
    } catch (e) {
      return { thrown: e instanceof NotFound ? "notFound" : e instanceof Redirect ? `redirect:${e.url}` : String(e) };
    }
  };

  it("queries visits_v with id=eq and officer_id=eq.<session uid>, selecting no phone column", async () => {
    const w = await seeded();
    await loadSaved(w.db, w.u.id, VID);
    const c = w.fake.calls.find((x) => x.path === "/rest/v1/visits_v")!;
    const q = new URLSearchParams(c.search);
    expect(q.get("id")).toBe(`eq.${VID}`);
    expect(q.get("officer_id")).toBe(`eq.${w.u.id}`);
    expect(q.get("select") ?? "").not.toMatch(/phone/);
  });

  it("every bad id is notFound, and non-UUIDs never query", async () => {
    const w = await seeded();
    const ids = [OTHER_VID, OTHER_VID.toUpperCase(), "66666666-6666-4666-8666-666666666666", "../x", "..%2Fx", "", " ", `${VID} `, `${VID}/`, "not-a-uuid", `${VID}' or 1=1`];
    for (const id of ids) expect(await render(id), JSON.stringify(id)).toEqual({ thrown: "notFound" });
    const queried = w.fake.calls.filter((c) => c.path === "/rest/v1/visits_v").map((c) => new URLSearchParams(c.search).get("id"));
    expect(queried.sort()).toEqual([`eq.66666666-6666-4666-8666-666666666666`, `eq.${OTHER_VID}`].sort());
  });

  it("renders the summary: HTML in the shop name escaped, 3 photos, None, the order with paise, both links, no phone", async () => {
    await seeded();
    const r = await render(VID);
    const html = r.html!;
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;Stores&quot;");
    expect(html).toContain("3 photos");
    expect(html).toContain("None");
    expect(html).toContain("Order ₹4,250.50");
    expect(html).toContain('href="/visits/new"');
    expect(html).toContain('href="/today"');
    expect(html).toContain("Add next shop");
    expect(html).toContain("Back to today");
    for (const s of [PHONE, "v1.SECRET", "f".repeat(64)]) expect(html).not.toContain(s);
  });

  it("not_converted shows Not converted; audio shows Recorded; a large value is grouped Indian-style", async () => {
    const w = await signedIn();
    currentDb = w.db;
    w.fake.state.tables.visits_v = [
      { id: VID, officer_id: w.u.id, shop_name: "A", outcome: "not_converted", order_value: null, audio_path: "visit-audio/x/y.webm" },
      { id: KEY, officer_id: w.u.id, shop_name: "B", outcome: "order", order_value: 10_000_000, audio_path: null },
    ];
    const a = (await render(VID)).html!;
    expect(a).toContain("Not converted");
    expect(a).toContain("Recorded");
    expect((await render(KEY)).html).toContain("Order ₹1,00,00,000");
  });

  it("anonymous: redirected to /login, no visits_v query", async () => {
    const w = world();
    currentDb = w.db;
    expect(await render(VID)).toEqual({ thrown: "redirect:/login" });
    expect(w.fake.calls.some((c) => c.path === "/rest/v1/visits_v")).toBe(false);
  });
});
