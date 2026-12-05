"use server";

import { revalidatePath } from "next/cache";
import { assertSameOrigin, requireOfficer } from "@/lib/auth";
import { RateLimiter } from "@/lib/security";
import { createSupabase } from "@/lib/supabase/server";

export type FinishState = { error: string } | undefined;

const limiter = new RateLimiter(5, 60_000);
const MSG = {
  not_started: "You have not started work today",
  not_officer: "This account cannot finish work",
  unavailable: "Service unavailable. Please try again shortly",
  other: "Could not finish work. Please try again",
} as const;

/** finish_work builds and sends the daily report; a repeat call returns the same report, so a retry is safe. */
export async function finishWork(): Promise<FinishState> {
  const officer = await requireOfficer();
  await assertSameOrigin();
  if (!limiter.hit(officer.id).ok) return { error: "Too many attempts, try again in a minute" };
  try {
    const { error } = await (await createSupabase()).rpc("finish_work");
    if (error) {
      if (error.message === "not_started" || error.message === "not_officer") return { error: MSG[error.message] };
      return { error: /fetch|timeout|network/i.test(error.message) ? MSG.unavailable : MSG.other };
    }
  } catch {
    return { error: MSG.unavailable };
  }
  revalidatePath("/", "layout"); // the layout unmounts the tracker once the day is finished
  return undefined;
}
