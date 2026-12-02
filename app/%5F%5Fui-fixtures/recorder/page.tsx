import { notFound } from "next/navigation";
import { Recorder } from "@/components/recorder";
import { Toggle } from "../toggle";

// Dev-only harness for e2e/recorder.spec.ts and e2e/recorder-edge.spec.ts (URL
// /__ui-fixtures/recorder; the %5F folder name keeps it routable). 404 in production.
// "Hide widget" unmounts the Recorder (its name avoids the Record/Stop/Play/Delete labels).
export default function RecorderHarness() {
  if (process.env.NODE_ENV === "production") notFound();
  return (
    <main className="p-4">
      <form>
        <Toggle label="Hide widget" initial>
          <Recorder name="audio" />
        </Toggle>
      </form>
    </main>
  );
}
