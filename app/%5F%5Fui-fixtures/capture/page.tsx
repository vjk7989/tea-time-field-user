import { notFound } from "next/navigation";
import { GeoCapture } from "@/components/geo-capture";

// Dev-only harness for e2e/geo-capture.spec.ts (URL /__ui-fixtures/capture; the
// %5F folder name keeps it routable). 404 in production.
export default function CaptureHarness() {
  if (process.env.NODE_ENV === "production") notFound();
  return (
    <main className="p-4">
      <form>
        <GeoCapture name="photo_front" kind="shop_front" facing="environment" area="Jayanagar" label="Shop front" />
      </form>
    </main>
  );
}
