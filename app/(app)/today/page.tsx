import Link from "next/link";
import { requireOfficer } from "@/lib/auth";
import { createSupabase } from "@/lib/supabase/server";
import { hhmm, inr, jointText, loadDayCached, loadVisits, totals } from "@/lib/today";
import { redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardTitle } from "@/components/ui/card";
import { StartWork } from "./start-work";

export default async function TodayPage() {
  const officer = await requireOfficer();
  const day = await loadDayCached(officer.id);
  if (!day) throw new Error("today_unavailable"); // an officer always has a view row; avoids a redirect loop with /checkin
  if (day.state === "not_checked_in") redirect("/checkin");
  const list = await loadVisits(await createSupabase(), officer.id);
  const t = totals(list);
  const paise = list.some((v) => !Number.isInteger(v.value)); // rows and KPI then all show two decimals, so they agree
  const off = day.state === "working" && day.location_off_since !== null;
  const canAdd = day.state === "working" && !off;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between gap-2">
        <h1 className="text-2xl font-bold">Today</h1>
        <span className="rounded-full bg-accent px-2.5 py-0.5 text-[13px] font-semibold text-accent-foreground">Checked in {hhmm(day.checked_in_at)}</span>
      </div>
      <div className="flex flex-wrap gap-x-3.5 gap-y-1 rounded-2xl bg-muted px-3.5 py-2.5 text-[13px] text-muted-foreground">
        <span>
          HQ <b className="font-medium text-foreground">{day.hq ?? ""}</b>
        </span>
        <span>
          Beat <b className="font-medium text-foreground">{day.beat ?? ""}</b>
        </span>
        <span>
          Distributor <b className="font-medium text-foreground">{day.distributor_name ?? ""}</b>
        </span>
        <span>
          Joint working <b className="font-medium text-foreground">{jointText(day)}</b>
        </span>
      </div>

      <div className="flex flex-col items-center gap-2">
        {day.state === "not_started" ? <div className="w-full"><StartWork /></div> : null}
        {day.state === "working" ? (
          <>
            <span className="inline-flex items-center gap-2 rounded-full bg-accent px-3 py-1 text-sm font-semibold text-accent-foreground">
              <span aria-hidden className="size-2 rounded-full bg-primary" />
              Working · {off ? "location off" : "location on"}
            </span>
            <Button asChild variant="ghost">
              <Link href="/today#finish-confirm">Finish work</Link>
            </Button>
          </>
        ) : null}
        {day.state === "finished" ? (
          <Card className="w-full">
            <CardTitle>Day finished · report sent {hhmm(day.work_ended_at)}</CardTitle>
            <p className="text-sm text-muted-foreground">Location sharing is off. See you tomorrow.</p>
          </Card>
        ) : null}
        <div id="finish-confirm" />
      </div>

      {day.state !== "finished" ? (
        <div>
          {canAdd ? (
            <Button asChild size="lg" className="w-full text-lg" data-needs-geo>
              <Link href="/visits/new">Add shop visit</Link>
            </Button>
          ) : (
            <Button size="lg" className="w-full text-lg" disabled>
              Add shop visit
            </Button>
          )}
          {day.state === "not_started" ? <p className="mt-2 text-center text-sm text-muted-foreground">Tap Start work to add visits</p> : null}
        </div>
      ) : null}

      <div className="grid grid-cols-3 gap-3">
        {[
          ["Visits", String(t.visits)],
          ["Orders", String(t.orders)],
          ["Order value", inr(t.value, paise)],
        ].map(([k, v]) => (
          <div key={k} className="rounded-2xl border border-border p-3.5">
            <span className="text-sm text-muted-foreground">{k}</span>
            <b className="block text-xl font-bold leading-tight">{v}</b>
          </div>
        ))}
      </div>

      <h2 className="text-lg font-semibold">Today&apos;s visits ({t.visits})</h2>
      <ul className="flex flex-col gap-2">
        {list.map((v) => (
          <li key={v.id} className="flex items-center justify-between gap-2 rounded-2xl border border-border p-3.5">
            <span className="min-w-0">
              <b className="block truncate">{v.shop}</b>
              <span className="text-sm text-muted-foreground">
                {v.keeper} · {hhmm(v.at)}
              </span>
            </span>
            <span className="shrink-0 rounded-full bg-muted px-2.5 py-0.5 text-[13px] font-semibold">
              {v.outcome === "order" ? `Order ${inr(v.value, paise)}` : "Not converted"}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
