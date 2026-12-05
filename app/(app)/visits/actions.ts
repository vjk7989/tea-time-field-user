"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { assertSameOrigin, requireOfficer } from "@/lib/auth";
import { MAX_BYTES } from "@/lib/uploads";
import { createSupabase } from "@/lib/supabase/server";
import { lookupLimiter, lookupShop, parseVisitForm, saveLimiter, saveVisit, visitError } from "@/lib/visits";

export type SaveState = { error: string } | undefined;

export async function saveVisitAction(fd: FormData): Promise<SaveState> {
  const officer = await requireOfficer(); // the officer id always comes from the session
  await assertSameOrigin();
  if (!saveLimiter.hit(officer.id).ok) return { error: "Too many attempts, try again in a minute" };
  let input;
  try {
    input = parseVisitForm(fd, new Date());
  } catch (e) {
    return { error: visitError(e) }; // nothing uploaded
  }
  const files = [1, 2, 3].map((n) => fd.get(`photo${n}`));
  const audio = fd.get("audio");
  if (!files.every((f): f is File => f instanceof File && f.size > 0)) return { error: "Retake the photos" };
  if (files.some((f) => f.size > MAX_BYTES)) return { error: "Could not use a photo. Retake it" }; // before buffering
  if (audio instanceof File && audio.size > MAX_BYTES) return { error: "Could not use the voice note. Record it again" };
  const photos = (await Promise.all(files.map(async (f) => Buffer.from(await f.arrayBuffer())))) as [Buffer, Buffer, Buffer];
  const r = await saveVisit(await createSupabase(), officer.id, input, {
    photos,
    audio: audio instanceof File && audio.size > 0 ? Buffer.from(await audio.arrayBuffer()) : null,
  });
  if (r.ok) {
    revalidatePath("/today");
    redirect(`/visits/${r.id}/saved`);
  }
  if (r.goToday) redirect("/today");
  return { error: r.error };
}

const fmt = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });

/** The phone arrives in the action body only. Empty string = nothing to show. */
export async function lookupAction(fd: FormData): Promise<string> {
  const officer = await requireOfficer();
  await assertSameOrigin();
  if (!lookupLimiter.hit(officer.id).ok) return "";
  const phone = fd.get("phone");
  const seen = typeof phone === "string" ? await lookupShop(await createSupabase(), phone) : null;
  if (!seen) return "";
  const when = new Date(seen.at);
  if (!Number.isFinite(when.getTime())) return "";
  return `Visited before · ${fmt.format(when)} by ${seen.byMe ? "you" : seen.byName}`;
}
