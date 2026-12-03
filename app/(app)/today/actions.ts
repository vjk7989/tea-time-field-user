"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { assertSameOrigin, requireOfficer } from "@/lib/auth";
import { parseStartForm, startError, startWork as callStartWork, startWorkLimiter } from "@/lib/today";
import { createSupabase } from "@/lib/supabase/server";

export type StartState = { error: string } | undefined;

export async function startWork(fd: FormData): Promise<StartState> {
  const officer = await requireOfficer();
  await assertSameOrigin();
  if (!startWorkLimiter.hit(officer.id).ok) return { error: "Too many attempts, try again in a minute" };
  let geo;
  try {
    geo = parseStartForm(fd, new Date());
  } catch (e) {
    return { error: startError(e) }; // no RPC without a valid fresh fix
  }
  const r = await callStartWork(await createSupabase(), geo);
  if (r.ok) {
    revalidatePath("/", "layout"); // the layout mounts the tracker once working
    return undefined;
  }
  if (r.notCheckedIn) redirect("/checkin");
  return { error: r.error };
}
