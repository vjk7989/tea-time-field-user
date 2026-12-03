import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { parseGeo, type Geo } from "@/lib/geo-validate";
import { istToday } from "@/lib/ist";
import { RateLimiter } from "@/lib/security";
import { UploadRejected, clockSkew, sanitizeJpeg, storageName } from "@/lib/uploads";

export const BUCKET = "checkin-selfies";
/** §2.7: check-in is 5 / min per user. */
export const checkinLimiter = new RateLimiter(5, 60_000);

export const MSG_GEO = "Location is needed for the check-in selfie";
const MSG = {
  bad_input: "Check the details and try again",
  not_officer: "This account cannot check in",
  bad_path: "The selfie upload failed. Take it again",
  missing_object: "The selfie upload failed. Take it again",
  photo: "Could not use that selfie. Take it again",
  clock: "Your phone clock looks wrong. Fix the date and time",
  unavailable: "Service unavailable. Please try again shortly",
  other: "Could not check in. Please try again",
} as const;

export type CheckinInput = {
  beat: string;
  distributor: string;
  jointWorking: boolean;
  jointRole: "TSM" | "SSO" | null;
  jointName: string | null;
  geo: Geo;
};
export type CheckinResult = { ok: true; id: string } | { ok: false; error: string; alreadyCheckedIn?: boolean };

const text = (max: number) => z.string().trim().min(1).max(max);
const formSchema = z.object({
  beat: text(80),
  distributor: text(80),
  role: z.enum(["TSM", "SSO"]).nullable(),
  name: z.string().trim().max(60).nullable(),
});

/** Reads the form. Toggle off sends role and name as null whatever was posted. Throws UploadRejected. */
export function parseCheckinForm(fd: FormData, now: Date): CheckinInput {
  const s = (k: string) => {
    const v = fd.get(k);
    return typeof v === "string" ? v : "";
  };
  const clientNow = fd.get("client_now");
  if (typeof clientNow !== "string") throw new UploadRejected("clock");
  const skew = clockSkew(clientNow, now);
  const geo = parseGeo(fd, "selfie", now, 600, skew);
  const joint = s("joint_working") === "1";
  const p = formSchema.safeParse({
    beat: s("beat"),
    distributor: s("distributor"),
    role: joint && (s("joint_role") === "TSM" || s("joint_role") === "SSO") ? s("joint_role") : null,
    name: joint ? s("joint_name") : null,
  });
  if (!p.success || (joint && (!p.data.role || !p.data.name))) throw new UploadRejected("input");
  return { beat: p.data.beat, distributor: p.data.distributor, jointWorking: joint, jointRole: p.data.role, jointName: p.data.name || null, geo };
}

export function checkinError(e: unknown): string {
  if (!(e instanceof UploadRejected)) return MSG.other;
  if (e.reason === "geo") return MSG_GEO;
  if (e.reason === "clock") return MSG.clock;
  if (e.reason === "input") return MSG.bad_input;
  return MSG.photo;
}

/** Today's attendance (if any) and the latest earlier beat and distributor for prefill. */
export async function loadCheckinContext(db: SupabaseClient, uid: string, now: Date = new Date()) {
  const today = istToday(now);
  const { data: t, error: e1 } = await db.from("attendance").select("id").eq("officer_id", uid).eq("work_date", today).limit(1);
  if (e1) throw new Error("checkin_context");
  const { data: prev, error: e2 } = await db
    .from("attendance")
    .select("beat,distributor_name")
    .eq("officer_id", uid)
    .lt("work_date", today)
    .order("work_date", { ascending: false })
    .limit(1);
  if (e2) throw new Error("checkin_context");
  const p = z.array(z.object({ beat: z.string(), distributor_name: z.string() })).safeParse(prev ?? []);
  return {
    checkedIn: (t?.length ?? 0) > 0,
    beat: p.success ? (p.data[0]?.beat ?? "") : "",
    distributor: p.success ? (p.data[0]?.distributor_name ?? "") : "",
  };
}

/** Sanitise, upload with the user JWT, then call check_in. An RPC failure after the upload leaves an orphan (tolerated). */
export async function checkIn(db: SupabaseClient, uid: string, input: CheckinInput, files: { selfie: Buffer }, now: Date = new Date()): Promise<CheckinResult> {
  let name: string;
  let jpeg: Buffer;
  try {
    jpeg = await sanitizeJpeg(files.selfie);
    name = storageName(uid, "jpg", now);
  } catch (e) {
    return { ok: false, error: checkinError(e) };
  }
  try {
    const up = await db.storage.from(BUCKET).upload(name, jpeg, { contentType: "image/jpeg", upsert: false });
    if (up.error) return { ok: false, error: up.error.name === "StorageUnknownError" ? MSG.unavailable : MSG.bad_path }; // unknown = network/timeout
  } catch {
    return { ok: false, error: MSG.unavailable };
  }
  try {
    const { data, error } = await db.rpc("check_in", {
      p_beat: input.beat,
      p_distributor: input.distributor,
      p_joint_working: input.jointWorking,
      p_joint_role: input.jointWorking ? input.jointRole : null,
      p_joint_name: input.jointWorking ? input.jointName : null,
      p_lat: input.geo.lat,
      p_lng: input.geo.lng,
      p_accuracy: input.geo.acc,
      p_taken_at: input.geo.takenAt.toISOString(),
      p_selfie_path: `${BUCKET}/${name}`,
    });
    if (error) {
      if (error.message === "already_checked_in") return { ok: false, error: "You are already checked in", alreadyCheckedIn: true };
      const known = Object.hasOwn(MSG, error.message);
      return { ok: false, error: known ? MSG[error.message as keyof typeof MSG] : MSG.other };
    }
    return typeof data === "string" ? { ok: true, id: data } : { ok: false, error: MSG.other };
  } catch {
    return { ok: false, error: MSG.unavailable };
  }
}
