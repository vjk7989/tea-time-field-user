import { randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import { requireOfficer } from "@/lib/auth";
import { loadDayCached } from "@/lib/today";
import { ORDER_REQUIRED_FIELDS, REQUIRED_FIELDS } from "@/lib/visits";
import { VisitForm } from "./visit-form";

export default async function NewVisitPage() {
  const officer = await requireOfficer();
  const day = await loadDayCached(officer.id);
  if (day?.state !== "working") redirect("/today");
  // client_key is minted per page load: a retry or double tap of this form is one visit.
  return <VisitForm clientKey={randomUUID()} required={[...REQUIRED_FIELDS]} orderRequired={[...ORDER_REQUIRED_FIELDS]} />;
}
