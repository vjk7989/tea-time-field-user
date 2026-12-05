import { notFound } from "next/navigation";
import { LocationBanner } from "@/components/location-banner";
import { Tracker } from "@/components/tracker";
import { Toggle } from "../toggle";

// Dev-only harness for e2e/tracker.spec.ts and e2e/tracker-edge.spec.ts (URL
// /__ui-fixtures/tracker, `?mode=gate` for the gate). 404 in production.
// "Mount late control" mounts a [data-needs-geo] button after the page has settled.
export default async function TrackerHarness({ searchParams }: { searchParams: Promise<{ mode?: string }> }) {
  if (process.env.NODE_ENV === "production") notFound();
  const mode = (await searchParams).mode === "gate" ? "gate" : "track";
  return (
    <main className="p-4">
      <meta name="csrf-token" content="test-token" />
      <button type="button" data-needs-geo disabled>
        Add shop visit
      </button>
      <Toggle label="Mount late control" initial={false}>
        <button type="button" data-needs-geo>
          Late action
        </button>
      </Toggle>
      <Tracker mode={mode} uid="t" />
      <LocationBanner />
    </main>
  );
}
