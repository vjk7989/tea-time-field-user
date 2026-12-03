import { redirect } from "next/navigation";
import { requireOfficer } from "@/lib/auth";
import { loadCheckinContext } from "@/lib/checkin";
import { istDate } from "@/lib/ist";
import { createSupabase } from "@/lib/supabase/server";
import { CheckinForm } from "./checkin-form";

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export default async function CheckinPage() {
  const officer = await requireOfficer();
  const ctx = await loadCheckinContext(await createSupabase(), officer.id);
  if (ctx.checkedIn) redirect("/today");
  const now = new Date();
  const ist = new Date(now.getTime() + 330 * 60_000);
  const hour = ist.getUTCHours();
  const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  const [y, m, d] = istDate(now).split("-").map(Number) as [number, number, number];
  const date = `${DAYS[ist.getUTCDay()]}, ${d} ${MONTHS[m - 1]} ${y}`;
  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-2xl font-bold">
          {greeting}, {officer.fullName.split(" ")[0]}
        </h1>
        <p className="text-muted-foreground">{date}</p>
      </div>
      <CheckinForm name={officer.fullName} hq={officer.hq ?? ""} beat={ctx.beat} distributor={ctx.distributor} />
    </div>
  );
}
