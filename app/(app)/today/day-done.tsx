import { z } from "zod";
import { Card, CardTitle } from "@/components/ui/card";
import { istToday } from "@/lib/ist";
import { createSupabase } from "@/lib/supabase/server";
import { hhmm, inr, totals, type Day, type VisitItem } from "@/lib/today";

const num = z.union([z.number(), z.string()]).nullable().optional();
const reportRow = z.object({
  sent_via: z.string(),
  sent_at: z.string(),
  summary: z.object({ visits: num, orders: num, order_value: num, km: num, first_visit_at: z.string().nullable().optional(), last_visit_at: z.string().nullable().optional() }),
});

/** Today's report of this officer (own-row RLS plus the id filter); null when there is none or the lookup fails. */
export async function loadReport(uid: string) {
  const { data, error } = await (await createSupabase()).from("daily_reports").select("sent_via,sent_at,summary").eq("officer_id", uid).eq("work_date", istToday()).limit(1);
  if (error) return null;
  const p = z.array(reportRow).safeParse(data ?? []);
  return p.success ? (p.data[0] ?? null) : null;
}

const n = (v: unknown) => Number(v ?? 0) || 0;

/** The finished-day card: the report's figures (visits_v totals when the report row is not readable). */
export function DayDone({ report: r, day, list }: { report: Awaited<ReturnType<typeof loadReport>>; day: Day; list: VisitItem[] }) {
  const t = totals(list);
  const times = list.map((v) => Date.parse(v.at)).filter(Number.isFinite);
  const s = r?.summary;
  const visits = s ? n(s.visits) : t.visits;
  const orders = s ? n(s.orders) : t.orders;
  const value = s ? n(s.order_value) : t.value;
  const first = s ? (s.first_visit_at ?? null) : times.length ? new Date(Math.min(...times)).toISOString() : null;
  const last = s ? (s.last_visit_at ?? null) : times.length ? new Date(Math.max(...times)).toISOString() : null;
  const rows: [string, string][] = [
    ["Visits", String(visits)],
    ["Orders", String(orders)],
    ["Order value", inr(value, !Number.isInteger(value))],
    ["Distance", s ? `${n(s.km).toFixed(1)} km` : "—"],
    ["First visit", hhmm(first) || "—"],
    ["Last visit", hhmm(last) || "—"],
  ];
  return (
    <Card className="w-full text-left">
      <CardTitle>Day finished · report sent {hhmm(day.work_ended_at)}</CardTitle>
      <p className="text-sm text-muted-foreground">Location sharing is off. See you tomorrow.</p>
      {r?.sent_via === "auto" ? <p className="mt-1 text-sm font-medium">Auto-sent at {hhmm(r.sent_at)}</p> : null}
      <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1 text-sm">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="text-right font-semibold">{v}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}
