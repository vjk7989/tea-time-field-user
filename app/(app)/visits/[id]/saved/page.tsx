import Link from "next/link";
import { notFound } from "next/navigation";
import { Button } from "@/components/ui/button";
import { requireOfficer } from "@/lib/auth";
import { createSupabase } from "@/lib/supabase/server";
import { inr } from "@/lib/today";
import { loadSaved } from "@/lib/visits";

export default async function SavedPage({ params }: { params: Promise<{ id: string }> }) {
  const officer = await requireOfficer();
  const { id } = await params;
  const v = await loadSaved(await createSupabase(), officer.id, id);
  if (!v) notFound(); // the same page for a bad, foreign or unknown id
  const rows = [
    ["Shop", v.shop],
    ["Photos", "3 photos"],
    ["Voice note", v.hasAudio ? "Recorded" : "None"],
    ["Outcome", v.outcome === "order" ? `Order ${inr(v.value, !Number.isInteger(v.value))}` : "Not converted"],
  ];
  return (
    <div className="flex flex-col items-center gap-4 text-center">
      <h1 className="text-2xl font-bold">Visit saved</h1>
      <div className="w-full rounded-2xl border border-border p-3.5 text-left">
        {rows.map(([k, val]) => (
          <div key={k} className="flex justify-between gap-2 py-1">
            <span className="text-muted-foreground">{k}</span>
            <b className="min-w-0 break-words text-right">{val}</b>
          </div>
        ))}
      </div>
      <Button asChild size="lg" className="w-full" data-needs-geo>
        <Link href="/visits/new">Add next shop</Link>
      </Button>
      <Button asChild variant="outline" size="lg" className="w-full">
        <Link href="/today">Back to today</Link>
      </Button>
    </div>
  );
}
