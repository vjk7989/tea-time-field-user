"use server";

import { z } from "zod";
import { assertSameOrigin, requireOfficer } from "@/lib/auth";
import { B64URL_43 } from "@/lib/tracker";
import { createSupabase } from "@/lib/supabase/server";

export type PairState = { error: string } | { done: true } | null;

const input = z.object({ device: z.string().uuid(), challenge: z.string().regex(B64URL_43) });

export async function pairDevice(_prev: PairState, form: FormData): Promise<PairState> {
  await requireOfficer();
  await assertSameOrigin();
  const p = input.safeParse({ device: form.get("device"), challenge: form.get("challenge") });
  if (!p.success) return { error: "This link is not valid. Close the app and open it again." };
  try {
    const { error } = await (await createSupabase()).rpc("pair_device", { p_device_id: p.data.device, p_challenge: p.data.challenge });
    if (error) {
      if (error.message === "not_officer") return { error: "This account cannot link a phone." };
      if (error.message === "bad_input") return { error: "This link is not valid. Close the app and open it again." };
      return { error: "Could not link the phone. Please try again." };
    }
  } catch {
    return { error: "Service unavailable. Please try again shortly." };
  }
  return { done: true };
}
