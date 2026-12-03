// T2.3b: visit form parsing, saveVisit, lookupShop and the saved-page query, against the fake Supabase.
import { createClient } from "@supabase/supabase-js";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { createFake } from "./fake-supabase/handler.ts";

vi.mock("server-only", () => ({}));

const b64 = (n: number) => Buffer.alloc(n, 7).toString("base64");
vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:54329");
vi.stubEnv("SUPABASE_ANON_KEY", "k");
vi.stubEnv("CSRF_SECRET", b64(32));
vi.stubEnv("FIELD_ASSIST_DATA_KEY", b64(32));
vi.stubEnv("FIELD_ASSIST_HASH_KEY", b64(48));

const { UploadRejected } = await import("@/lib/uploads");
const { lookupShop, loadSaved, parseVisitForm, saveLimiter, lookupLimiter, saveVisit } = await import("@/lib/visits");

const NOW = new Date("2026-12-02T04:30:00Z");
const KEY = "11111111-1111-4111-8111-111111111111";
const VID = "22222222-2222-4222-8222-222222222222";

function form(over: Record<string, string | null> = {}): FormData {
  const iso = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
  const base: Record<string, string> = {
    client_key: KEY,
    shop: "Sri Murugan Stores",
    shopkeeper: "Murugan",
    phone: "98450 12345",
    area: "T. Nagar",
    lat: "13.0418",
    lng: "80.2341",
    outcome: "order",
    notes: "2 cases",
    value: "1,00,000",
    client_now: iso(0),
  };
  for (const n of [1, 2, 3]) {
    Object.assign(base, { [`photo${n}_lat`]: "13.0418", [`photo${n}_lng`]: "80.2341", [`photo${n}_acc`]: "12", [`photo${n}_taken_at`]: iso(-60_000), [`photo${n}_fix_at`]: iso(-60_000) });
  }
  const fd = new FormData();
  for (const [k, v] of Object.entries({ ...base, ...over })) if (v !== null) fd.set(k, v);
  return fd;
}
const msg = (fd: FormData) => {
  try {
    parseVisitForm(fd, NOW);
  } catch (e) {
    return e instanceof UploadRejected ? e.reason : "other";
  }
  return "ok";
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

describe("parseVisitForm", () => {
  it("accepts a valid order and normalises the phone", () => {
    const v = parseVisitForm(form(), NOW);
    expect(v).toMatchObject({ phone: "9845012345", outcome: "order", value: 100000, notes: "2 cases", reason: null });
  });
  it("rejects a bad phone and a missing photo fix", () => {
    expect(msg(form({ phone: "12345" }))).toBe("Enter a 10-digit mobile number.");
    expect(msg(form({ photo2_lat: null }))).toBe("Photo 2 has no location. Retake it with location on");
  });
  it("ignores order fields when not converted", () => {
    const v = parseVisitForm(form({ outcome: "not_converted", reason: "Price", notes: "", value: "junk" }), NOW);
    expect(v).toMatchObject({ outcome: "not_converted", reason: "Price", notes: null, value: null });
  });
  it("requires notes for an order and a valid audio length", () => {
    expect(msg(form({ notes: "" }))).not.toBe("ok");
    const fd = form();
    fd.set("audio", new File([new Uint8Array([1])], "a.webm"));
    fd.set("audio_seconds", "181");
    expect(msg(fd)).not.toBe("ok");
  });
});

describe("saveVisit", () => {
  const jpeg = () => sharp({ create: { width: 8, height: 8, channels: 3, background: "#888" } }).jpeg().toBuffer();

  it("uploads three photos and sends only phone_enc and phone_hash; duplicate comes back", async () => {
    const { fake, u, db } = await world();
    let args: Record<string, unknown> = {};
    fake.rpc("record_visit", (a) => {
      args = a;
      return { visit_id: VID, duplicate: true, seen_before: null };
    });
    const j = await jpeg();
    const r = await saveVisit(db, u.id, parseVisitForm(form(), NOW), { photos: [j, j, j], audio: null }, NOW);
    expect(r).toEqual({ ok: true, id: VID, duplicate: true });
    expect(Object.keys(fake.state.storage).filter((k) => k.startsWith("visit-photos/"))).toHaveLength(3);
    expect(JSON.stringify(args)).not.toContain("9845012345");
    expect(args.p_phone_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(String(args.p_phone_enc)).toMatch(/^v1\./);
    expect((args.p_photos as unknown[]).length).toBe(3);
  });

  it("not_started and day_finished ask for /today", async () => {
    for (const code of ["not_started", "day_finished"]) {
      const { fake, u, db } = await world();
      fake.rpc("record_visit", () => {
        throw new Error(code);
      });
      const j = await jpeg();
      const r = await saveVisit(db, u.id, parseVisitForm(form(), NOW), { photos: [j, j, j], audio: null }, NOW);
      expect(r).toMatchObject({ ok: false, goToday: true });
    }
  });

  it("uploads nothing when a photo is not a JPEG", async () => {
    const { fake, u, db } = await world();
    const j = await jpeg();
    const r = await saveVisit(db, u.id, parseVisitForm(form(), NOW), { photos: [j, j, Buffer.from("nope")], audio: null }, NOW);
    expect(r.ok).toBe(false);
    expect(Object.keys(fake.state.storage)).toHaveLength(0);
  });
});

describe("lookupShop and loadSaved", () => {
  it("lookupShop hashes the phone and returns the last visit; invalid phone gives null", async () => {
    const { fake, db } = await world();
    let hash = "";
    fake.rpc("shop_seen", (a) => {
      hash = String(a.p_phone_hash);
      return [{ last_visit_at: "2026-12-01T05:00:00Z", by_name: "Ravi", by_me: false }];
    });
    expect(await lookupShop(db, "+91 98450 12345")).toEqual({ at: "2026-12-01T05:00:00Z", byMe: false, byName: "Ravi" });
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await lookupShop(db, "123")).toBeNull();
  });

  it("loadSaved filters by id and officer; a non-UUID never queries", async () => {
    const { fake, u, db } = await world();
    fake.state.tables.visits_v = [{ id: VID, officer_id: u.id, shop_name: "S", outcome: "order", order_value: 4250, audio_path: null }];
    expect(await loadSaved(db, u.id, VID)).toMatchObject({ shop: "S", value: 4250, hasAudio: false });
    expect(await loadSaved(db, "someone-else", VID)).toBeNull();
    const before = fake.calls.length;
    expect(await loadSaved(db, u.id, "../x")).toBeNull();
    expect(fake.calls.length).toBe(before);
  });
});

describe("rate limits", () => {
  it("allows 10 saves and 30 lookups per minute", () => {
    for (let i = 0; i < 10; i++) expect(saveLimiter.hit("u", 1000).ok).toBe(true);
    expect(saveLimiter.hit("u", 1000).ok).toBe(false);
    for (let i = 0; i < 30; i++) expect(lookupLimiter.hit("u", 1000).ok).toBe(true);
    expect(lookupLimiter.hit("u", 1000).ok).toBe(false);
  });
});
