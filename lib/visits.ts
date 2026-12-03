import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { encryptPhone, normalizePhone, phoneHash } from "@/lib/crypto";
import { env } from "@/lib/env";
import { parseGeo, type Geo } from "@/lib/geo-validate";
import { RateLimiter } from "@/lib/security";
import { UploadRejected, checkAudio, clockSkew, sanitizeJpeg, storageName } from "@/lib/uploads";

/** §2.7: 10 saves / min and 30 lookups / min per user. */
export const saveLimiter = new RateLimiter(10, 60_000);
export const lookupLimiter = new RateLimiter(30, 60_000);

export const REASONS = ["Price", "Stock full", "Owner absent", "Other"] as const;
/** Fields that must be non-empty for any visit, and the extra one for an order. The page hands these to the client form. */
export const REQUIRED_FIELDS = ["shop", "shopkeeper", "phone", "outcome"] as const;
export const ORDER_REQUIRED_FIELDS = ["notes"] as const;
export const MSG_PHONE = "Enter a 10-digit mobile number.";
const MSG = {
  clock: "Your phone clock looks wrong. Fix the date and time",
  input: "Check the details and try again",
  photo: "Could not use a photo. Retake it",
  audio: "Could not use the voice note. Record it again",
  not_officer: "This account cannot save visits",
  bad_photos: "A photo upload failed. Retake the photos",
  unavailable: "Service unavailable. Please try again shortly",
  other: "Could not save the visit. Please try again",
} as const;
const KINDS = ["shop_front", "shop_banner", "shop_selfie"] as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VALUE_RE = /^(?:\d{1,2}(?:,\d{2})*,\d{3}|\d+)$/; // digits, optional Indian commas
const NUM_RE = /^-?\d{1,15}(\.\d{1,15})?$/;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

export type VisitInput = {
  clientKey: string;
  shop: string;
  shopkeeper: string;
  phone: string;
  area: string;
  lat: number;
  lng: number;
  outcome: "order" | "not_converted";
  notes: string | null;
  value: number | null;
  reason: string | null;
  audioSeconds: number | null;
  photos: [Geo, Geo, Geo];
};
export type VisitFiles = { photos: [Buffer, Buffer, Buffer]; audio: Buffer | null };
export type VisitResult = { ok: true; id: string; duplicate: boolean } | { ok: false; error: string; goToday?: boolean };

const text = (max: number) => z.string().trim().min(1).max(max);
const base = z.object({
  client_key: z.string().refine(isUuid),
  shop: text(80),
  shopkeeper: text(60),
  area: z.string().trim().max(120),
});

const fail = (m: string): never => {
  throw new UploadRejected(m);
};

/** Reads the visit form. Throws UploadRejected whose reason is the message to show (or "clock"). */
export function parseVisitForm(fd: FormData, now: Date): VisitInput {
  const s = (k: string) => {
    const v = fd.get(k);
    return typeof v === "string" ? v : "";
  };
  const p = base.safeParse({ client_key: s("client_key"), shop: s("shop"), shopkeeper: s("shopkeeper"), area: s("area") });
  if (!p.success) return fail(MSG.input);
  const phone = normalizePhone(s("phone"));
  if (!phone) return fail(MSG_PHONE);
  const outcome = s("outcome");
  if (outcome !== "order" && outcome !== "not_converted") return fail(MSG.input);
  const need = outcome === "order" ? [...REQUIRED_FIELDS, ...ORDER_REQUIRED_FIELDS] : REQUIRED_FIELDS;
  if (need.some((k) => !s(k).trim())) return fail(MSG.input);

  let notes: string | null = null;
  let value: number | null = null;
  let reason: string | null = null;
  if (outcome === "order") {
    notes = s("notes").trim();
    if (notes.length < 1 || notes.length > 1000) return fail(MSG.input);
    const v = s("value").trim();
    if (v) {
      if (!VALUE_RE.test(v)) return fail(MSG.input);
      value = Number(v.replace(/,/g, ""));
      if (value > 10_000_000) return fail(MSG.input);
    }
  } else {
    const r = s("reason").trim();
    if (r && !(REASONS as readonly string[]).includes(r)) return fail(MSG.input);
    reason = r || null;
  }

  let audioSeconds: number | null = null;
  const audio = fd.get("audio");
  if (audio instanceof File && audio.size > 0) {
    const n = s("audio_seconds");
    audioSeconds = /^\d{1,3}$/.test(n) ? Number(n) : 0;
    if (audioSeconds < 1 || audioSeconds > 180) return fail(MSG.input);
  }

  const clientNow = fd.get("client_now");
  if (typeof clientNow !== "string") return fail("clock");
  const skew = clockSkew(clientNow, now);
  const photos = [1, 2, 3].map((n) => {
    try {
      return parseGeo(fd, `photo${n}`, now, 1800, skew);
    } catch (e) {
      if (e instanceof UploadRejected && e.reason === "geo") return fail(`Photo ${n} has no location. Retake it with location on`);
      throw e;
    }
  }) as [Geo, Geo, Geo];
  if (!NUM_RE.test(s("lat").trim()) || !NUM_RE.test(s("lng").trim())) return fail(MSG.input);
  const lat = Number(s("lat"));
  const lng = Number(s("lng"));
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180 || (Math.abs(lat) < 0.01 && Math.abs(lng) < 0.01)) return fail(MSG.input);
  return { clientKey: p.data.client_key, shop: p.data.shop, shopkeeper: p.data.shopkeeper, phone, area: p.data.area, lat, lng, outcome, notes, value, reason, audioSeconds, photos };
}

export function visitError(e: unknown): string {
  if (!(e instanceof UploadRejected)) return MSG.other;
  return e.reason === "clock" ? MSG.clock : e.reason;
}

/** Sanitise everything first (nothing is uploaded if any file is bad), upload with the user JWT, then call record_visit. */
export async function saveVisit(db: SupabaseClient, uid: string, input: VisitInput, files: VisitFiles, now: Date = new Date()): Promise<VisitResult> {
  let jpegs: Buffer[];
  let audio: { buf: Buffer; ext: "webm" | "m4a"; contentType: string } | null = null;
  try {
    jpegs = await Promise.all(files.photos.map((b) => sanitizeJpeg(b)));
  } catch {
    return { ok: false, error: MSG.photo };
  }
  try {
    if (files.audio) audio = { buf: files.audio, ...checkAudio(files.audio) };
  } catch {
    return { ok: false, error: MSG.audio };
  }
  const e = env();
  const phoneEnc = encryptPhone(input.phone, Buffer.from(e.FIELD_ASSIST_DATA_KEY, "base64"));
  const hash = phoneHash(input.phone, Buffer.from(e.FIELD_ASSIST_HASH_KEY, "base64"));

  const photos: { kind: string; path: string; lat: number; lng: number; accuracy_m: number; taken_at: string }[] = [];
  let audioPath: string | null = null;
  try {
    for (const [i, jpeg] of jpegs.entries()) {
      const name = storageName(uid, "jpg", now);
      const up = await db.storage.from("visit-photos").upload(name, jpeg, { contentType: "image/jpeg", upsert: false });
      if (up.error) return { ok: false, error: up.error.name === "StorageUnknownError" ? MSG.unavailable : MSG.bad_photos };
      const g = input.photos[i]!;
      photos.push({ kind: KINDS[i]!, path: `visit-photos/${name}`, lat: g.lat, lng: g.lng, accuracy_m: g.acc, taken_at: g.takenAt.toISOString() });
    }
    if (audio) {
      const name = storageName(uid, audio.ext, now);
      const up = await db.storage.from("visit-audio").upload(name, audio.buf, { contentType: audio.contentType, upsert: false });
      if (up.error) return { ok: false, error: up.error.name === "StorageUnknownError" ? MSG.unavailable : MSG.bad_photos };
      audioPath = `visit-audio/${name}`;
    }
  } catch {
    return { ok: false, error: MSG.unavailable };
  }
  try {
    const { data, error } = await db.rpc("record_visit", {
      p_client_key: input.clientKey,
      p_shop_name: input.shop,
      p_shopkeeper_name: input.shopkeeper,
      p_area: input.area,
      p_phone_enc: phoneEnc,
      p_phone_hash: hash,
      p_lat: input.lat,
      p_lng: input.lng,
      p_outcome: input.outcome,
      p_order_notes: input.notes,
      p_order_value: input.value,
      p_reason: input.reason,
      p_audio_path: audioPath,
      p_photos: photos,
    });
    if (error) {
      if (error.message === "not_started" || error.message === "day_finished") return { ok: false, error: error.message, goToday: true };
      if (error.message === "not_officer" || error.message === "bad_photos") return { ok: false, error: MSG[error.message] };
      return { ok: false, error: /fetch|timeout|network/i.test(error.message) ? MSG.unavailable : MSG.other };
    }
    const r = z.object({ visit_id: z.string().refine(isUuid), duplicate: z.boolean() }).safeParse(data);
    return r.success ? { ok: true, id: r.data.visit_id, duplicate: r.data.duplicate } : { ok: false, error: MSG.other };
  } catch {
    return { ok: false, error: MSG.unavailable };
  }
}

export type ShopSeen = { at: string; byMe: boolean; byName: string };

/** Last visit to the shop with this phone, or null (also for an invalid phone or any failure). The phone is hashed here. */
export async function lookupShop(db: SupabaseClient, phone: string): Promise<ShopSeen | null> {
  const p = normalizePhone(phone);
  if (!p) return null;
  try {
    const { data, error } = await db.rpc("shop_seen", { p_phone_hash: phoneHash(p, Buffer.from(env().FIELD_ASSIST_HASH_KEY, "base64")) });
    if (error) return null;
    const r = z.array(z.object({ last_visit_at: z.string(), by_name: z.string(), by_me: z.boolean() })).safeParse(data);
    const row = r.success ? r.data[0] : undefined;
    return row ? { at: row.last_visit_at, byMe: row.by_me, byName: row.by_name } : null;
  } catch {
    return null;
  }
}

const savedRow = z.object({
  shop_name: z.string(),
  outcome: z.string(),
  order_value: z.union([z.number(), z.string()]).nullable(),
  audio_path: z.string().nullable(),
});
export type SavedVisit = { shop: string; outcome: string; value: number; hasAudio: boolean };

/** The officer's own visit, or null for any id that is not a UUID or not theirs. Throws on a query error. */
export async function loadSaved(db: SupabaseClient, uid: string, id: string): Promise<SavedVisit | null> {
  if (!isUuid(id)) return null;
  const { data, error } = await db.from("visits_v").select("shop_name,outcome,order_value,audio_path").eq("id", id).eq("officer_id", uid).limit(1);
  if (error) throw new Error("visit_saved");
  const p = z.array(savedRow).safeParse(data ?? []);
  if (!p.success) throw new Error("visit_saved");
  const r = p.data[0];
  return r ? { shop: r.shop_name, outcome: r.outcome, value: Number(r.order_value ?? 0) || 0, hasAudio: r.audio_path !== null } : null;
}
