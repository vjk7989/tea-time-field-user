import "server-only";
import { UploadRejected, parseTzIso } from "@/lib/uploads";

export type Geo = { lat: number; lng: number; acc: number; takenAt: Date; fixAt: Date };

const NUM_RE = /^-?\d{1,15}(\.\d{1,15})?$/;
const FIX_BEFORE_MS = 120_000;
const FIX_AFTER_MS = 5_000;
const FUTURE_MS = 60_000;

function num(fd: FormData, key: string): number {
  const v = fd.get(key);
  if (typeof v !== "string" || !NUM_RE.test(v.trim())) throw new UploadRejected("geo");
  const n = Number(v);
  if (!Number.isFinite(n)) throw new UploadRejected("geo");
  return n;
}

function time(fd: FormData, key: string, skewMs: number): number {
  const v = fd.get(key);
  const t = parseTzIso(v);
  if (!Number.isFinite(t)) throw new UploadRejected("geo");
  return t + skewMs;
}

/** Reads `<prefix>_lat|_lng|_acc|_taken_at|_fix_at`; skewMs = serverNow − clientNow shifts client times. */
export function parseGeo(fd: FormData, prefix: string, now: Date, maxAgeS: number, skewMs: number): Geo {
  const lat = num(fd, `${prefix}_lat`);
  const lng = num(fd, `${prefix}_lng`);
  const acc = num(fd, `${prefix}_acc`);
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) throw new UploadRejected("geo");
  if (Math.abs(lat) < 0.01 && Math.abs(lng) < 0.01) throw new UploadRejected("geo");
  if (!(acc > 0) || acc > 100) throw new UploadRejected("geo");
  const taken = time(fd, `${prefix}_taken_at`, skewMs);
  const fix = time(fd, `${prefix}_fix_at`, skewMs);
  const n = now.getTime();
  if (taken < n - maxAgeS * 1000 || taken > n + FUTURE_MS) throw new UploadRejected("geo");
  if (fix < taken - FIX_BEFORE_MS || fix > taken + FIX_AFTER_MS) throw new UploadRejected("geo");
  return { lat, lng, acc, takenAt: new Date(taken), fixAt: new Date(fix) };
}
