import { redirect } from "next/navigation";
import { createSupabase } from "@/lib/supabase/server";

export default async function HomePage() {
  const { data } = await (await createSupabase()).auth.getUser();
  redirect(data.user ? "/today" : "/login");
}
