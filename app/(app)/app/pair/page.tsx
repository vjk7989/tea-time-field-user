import { z } from "zod";
import { Card, CardTitle } from "@/components/ui/card";
import { B64URL_43 } from "@/lib/tracker";
import { PairForm } from "./pair-form";

const query = z.object({ device: z.string().uuid(), challenge: z.string().regex(B64URL_43) });

export default async function PairPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = query.safeParse(await searchParams);
  if (!q.success) {
    return (
      <Card className="flex flex-col gap-2">
        <CardTitle>Link not valid</CardTitle>
        <p className="text-muted-foreground">This link is not valid. Close the app and open it again.</p>
      </Card>
    );
  }
  return <PairForm device={q.data.device} challenge={q.data.challenge} />;
}
