import { notFound } from "next/navigation";
import { Fixtures } from "./fixtures";

// Test-only page for e2e/ui-overlays.spec.ts. Production builds answer 404.
export const dynamic = "force-dynamic";

export default function UiFixturesPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <Fixtures />;
}
