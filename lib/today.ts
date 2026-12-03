import "server-only";
import { cache } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { parseGeo, type Geo } from "@/lib/geo-validate";
import { istTime, istToday } from "@/lib/ist";
import { RateLimiter } from "@/lib/security";
import { createSupabase } from "@/lib/supabase/server";
import { UploadRejected, clockSkew } from "@/lib/uploads";

/** Start work is limited like check-in: 5 / min per user. */
export const startWorkLimiter = new RateLimiter(5, 60_000);

export const MSG_NO_LOCATION = "Turn on location to start work";
const MSG = {
  not_officer: "This account cannot start work",
  day_finished: "Your day is already finished",
  clock: "Your phone clock looks wrong. Fix the date and time",
  unavailable: "Service unavailable. Please try again shortly",
  other: "Could not start work. Please try again",
} as const;

const ts = z.string().nullable();
const dayRow = z.object({
  full_name: z.string(),
  hq: z.string().nullable(),
  beat: z.string().nullable(),
  distributor_name: z.string().nullable(),
  joint_working: z.boolean().nullable(),
  joint_role: z.string().nullable(),
  joint_name: z.string().nullable(),
  checked_in_at: ts,
  work_started_at: ts,
  work_ended_at: ts,
  location_off_since: ts,
});
const visitRow = z.object({
  id: z.string(),
  shop_name: z.string(),
  shopkeeper_name: z.string(),
  created_at: z.string(),
  outcome: z.string(),
  order_value: z.union([z.number(), z.string()]).nullable(),
});

export type DayState = "not_checked_in" | "not_started" | "working" | "finished";
export type Day = z.infer<typeof dayRow> & { state: DayState };
export type VisitItem = { id: string; shop: string; keeper: string; at: string; outcome: string; value: number };
export type Totals = { visits: number; orders: number; value: number };

function toDay(r: z.infer<typeof dayRow> | undefined): Day | null {
  if (!r) return null;
  const state: DayState = !r.checked_in_at ? "not_checked_in" : r.work_ended_at ? "finished" : r.work_started_at ? "working" : "not_started";
  return { ...r, state };
}

/** The officer's own row of employee_today_v (user JWT + id filter; null when the view has no row). Throws on a query error. */
export async function loadDay(db: SupabaseClient, uid: string): Promise<Day | null> {
  const { data, error } = await db
    .from("employee_today_v")
    .select("full_name,hq,beat,distributor_name,joint_working,joint_role,joint_name,checked_in_at,work_started_at,work_ended_at,location_off_since")
    .eq("id", uid)
    .limit(1);
  if (error) throw new Error("today_day");
  const p = z.array(dayRow).safeParse(data ?? []);
  if (!p.success) throw new Error("today_day");
  return toDay(p.data[0]);
}

/** Per-request memo for the layout (tracker mount) and the page. */
export const loadDayCached = cache(async (uid: string) => loadDay(await createSupabase(), uid));

/** Today's visits of this officer, newest first. Throws on a query error. */
export async function loadVisits(db: SupabaseClient, uid: string, now: Date = new Date()): Promise<VisitItem[]> {
  const { data, error } = await db
    .from("visits_v")
    .select("id,shop_name,shopkeeper_name,created_at,outcome,order_value")
    .eq("officer_id", uid)
    .eq("work_date", istToday(now))
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) throw new Error("today_visits");
  const p = z.array(visitRow).safeParse(data ?? []);
  if (!p.success) throw new Error("today_visits");
  return p.data
    .map((v) => ({ id: v.id, shop: v.shop_name, keeper: v.shopkeeper_name, at: v.created_at, outcome: v.outcome, value: Number(v.order_value ?? 0) || 0 }))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export function totals(list: VisitItem[]): Totals {
  const orders = list.filter((v) => v.outcome === "order");
  return { visits: list.length, orders: orders.length, value: Math.round(orders.reduce((s, v) => s + v.value, 0) * 100) / 100 };
}

/** ₹ with Indian digit grouping; paise=true always shows two decimals (used for the whole page when any value has paise). */
export const inr = (n: number, paise = false): string =>
  `₹${new Intl.NumberFormat("en-IN", { minimumFractionDigits: paise ? 2 : 0, maximumFractionDigits: 2 }).format(n)}`;

/** HH:MM in IST of an ISO timestamp; empty when missing or invalid. */
export const hhmm = (iso: string | null): string => {
  const t = iso ? new Date(iso) : null;
  return t && Number.isFinite(t.getTime()) ? istTime(t) : "";
};

export const jointText = (d: Day): string => (d.joint_working ? [d.joint_role, d.joint_name].filter(Boolean).join(" · ") || "Yes" : "None");

/** Reads the start-work form; the fix itself (not only the photo time) must be fresh: taken_at and the skew-corrected fix_at within 120 s. Throws UploadRejected. */
export function parseStartForm(fd: FormData, now: Date): Geo {
  const clientNow = fd.get("client_now");
  if (typeof clientNow !== "string") throw new UploadRejected("clock");
  const geo = parseGeo(fd, "fix", now, 120, clockSkew(clientNow, now));
  if (geo.fixAt.getTime() < now.getTime() - 120_000) throw new UploadRejected("geo");
  return geo;
}

export type StartResult = { ok: true } | { ok: false; error: string; notCheckedIn?: boolean };

export function startError(e: unknown): string {
  if (!(e instanceof UploadRejected)) return MSG.other;
  return e.reason === "clock" ? MSG.clock : MSG_NO_LOCATION;
}

/** start_work is idempotent in SQL: a second call returns the first start time. */
export async function startWork(db: SupabaseClient, geo: Geo): Promise<StartResult> {
  try {
    const { error } = await db.rpc("start_work", {
      p_lat: geo.lat,
      p_lng: geo.lng,
      p_accuracy: geo.acc,
      p_fix_at: geo.fixAt.toISOString(),
    });
    if (!error) return { ok: true };
    if (error.message === "not_checked_in") return { ok: false, error: "Check in first", notCheckedIn: true };
    if (error.message === "bad_input") return { ok: false, error: MSG_NO_LOCATION };
    if (Object.hasOwn(MSG, error.message)) return { ok: false, error: MSG[error.message as keyof typeof MSG] };
    return { ok: false, error: /fetch|timeout|network/i.test(error.message) ? MSG.unavailable : MSG.other };
  } catch {
    return { ok: false, error: MSG.unavailable };
  }
}
