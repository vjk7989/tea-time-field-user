"use server";

import { redirect } from "next/navigation";
import { assertSameOrigin, requireOfficer } from "@/lib/auth";
import { checkIn, checkinError, checkinLimiter, loadCheckinContext, parseCheckinForm, MSG_GEO } from "@/lib/checkin";
import { MAX_BYTES, UploadRejected } from "@/lib/uploads";
import { createSupabase } from "@/lib/supabase/server";

export type CheckinState = { error: string } | undefined;

export async function checkin(fd: FormData): Promise<CheckinState> {
  const officer = await requireOfficer(); // actions guard themselves (middleware lets action POSTs through)
  await assertSameOrigin();
  const db = await createSupabase();
  if ((await loadCheckinContext(db, officer.id)).checkedIn) redirect("/today"); // nothing uploaded
  if (!checkinLimiter.hit(officer.id).ok) return { error: "Too many attempts, try again in a minute" };

  let input;
  try {
    input = parseCheckinForm(fd, new Date());
  } catch (e) {
    return { error: checkinError(e) };
  }
  const file = fd.get("selfie");
  if (!(file instanceof File) || file.size === 0) return { error: MSG_GEO };
  if (file.size > MAX_BYTES) return { error: checkinError(new UploadRejected("too_large")) }; // before buffering
  const r = await checkIn(db, officer.id, input, { selfie: Buffer.from(await file.arrayBuffer()) });
  if (r.ok || r.alreadyCheckedIn) redirect("/today");
  return { error: r.error };
}
