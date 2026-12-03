import { redirect } from "next/navigation";
import { requireOfficer } from "@/lib/auth";
import { loadCheckinContext } from "@/lib/checkin";
import { createSupabase } from "@/lib/supabase/server";

// "/" for a signed-in officer: check in first, then today. Anonymous visitors are sent to /login by requireOfficer.
export default async function HomePage() {
  const officer = await requireOfficer();
  const { checkedIn } = await loadCheckinContext(await createSupabase(), officer.id);
  redirect(checkedIn ? "/today" : "/checkin");
}
