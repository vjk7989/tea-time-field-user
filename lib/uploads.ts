import "server-only";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { istDate } from "@/lib/ist";

export const MAX_BYTES = 5 * 1024 * 1024;
const MAX_SIDE = 1680;
const MAX_SKEW_MS = 12 * 3600_000;
const SKEW_TOLERANCE_MS = 60_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/; // lowercase: must equal auth.uid()::text
const AUDIO_BRANDS = new Set(["M4A ", "mp42", "mp41", "isom", "iso5", "iso6", "dash"]);
const TZ_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

export class UploadRejected extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = "UploadRejected";
    this.reason = reason;
  }
}

export async function sanitizeJpeg(buf: Buffer): Promise<Buffer> {
  if (buf.length === 0) throw new UploadRejected("empty");
  if (buf.length > MAX_BYTES) throw new UploadRejected("too_large");
  if (buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) throw new UploadRejected("bad_image");
  try {
    const img = sharp(buf, { limitInputPixels: 4_000_000, failOn: "truncated" /* stricter than "error": truncated uploads must be rejected (AC1) */ });
    const meta = await img.metadata();
    if (meta.format !== "jpeg") throw new UploadRejected("bad_image");
    if (!meta.width || !meta.height || meta.width > MAX_SIDE || meta.height > MAX_SIDE) {
      throw new UploadRejected("bad_image");
    }
    // sharp drops EXIF/ICC/XMP/COM by default; rotate() bakes in orientation first.
    return await img.rotate().toColourspace("srgb").jpeg({ quality: 85 }).toBuffer();
  } catch (e) {
    if (e instanceof UploadRejected) throw e;
    throw new UploadRejected("bad_image");
  }
}

export function checkAudio(buf: Buffer): { contentType: "audio/webm" | "audio/mp4"; ext: "webm" | "m4a" } {
  if (buf.length === 0) throw new UploadRejected("empty");
  if (buf.length > MAX_BYTES) throw new UploadRejected("too_large");
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x1a45dfa3) {
    return { contentType: "audio/webm", ext: "webm" };
  }
  if (buf.length >= 12 && buf.toString("latin1", 4, 8) === "ftyp" && AUDIO_BRANDS.has(buf.toString("latin1", 8, 12))) {
    return { contentType: "audio/mp4", ext: "m4a" };
  }
  throw new UploadRejected("bad_audio");
}

export function storageName(uid: string, ext: string, now: Date = new Date()): string {
  if (!UUID_RE.test(uid)) throw new UploadRejected("bad_uid");
  if (ext !== "jpg" && ext !== "webm" && ext !== "m4a") throw new UploadRejected("bad_ext");
  return `${uid}/${istDate(now)}/${randomUUID()}.${ext}`;
}

/** serverNow − clientNow in ms. 0 within 60 s; rejects beyond 12 h. */
export function clockSkew(clientNow: string, serverNow: Date): number {
  const t = parseTzIso(clientNow);
  if (!Number.isFinite(t)) throw new UploadRejected("clock");
  const skew = serverNow.getTime() - t;
  if (Math.abs(skew) > MAX_SKEW_MS) throw new UploadRejected("clock");
  return Math.abs(skew) <= SKEW_TOLERANCE_MS ? 0 : skew;
}

/** Epoch ms of an ISO string that carries a timezone and a real calendar date; NaN otherwise. */
export function parseTzIso(v: unknown): number {
  if (typeof v !== "string") return NaN;
  const m = TZ_ISO_RE.exec(v);
  if (!m) return NaN;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const c = new Date(Date.UTC(y, mo - 1, d));
  if (c.getUTCFullYear() !== y || c.getUTCMonth() !== mo - 1 || c.getUTCDate() !== d) return NaN;
  return Date.parse(v);
}
