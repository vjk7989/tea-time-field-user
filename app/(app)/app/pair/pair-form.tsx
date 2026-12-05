"use client";

import { useActionState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardTitle } from "@/components/ui/card";
import { pairDevice, type PairState } from "./actions";

export function PairForm({ device, challenge }: { device: string; challenge: string }) {
  const [state, action, pending] = useActionState<PairState, FormData>(pairDevice, null);
  if (state && "done" in state) {
    return (
      <Card className="flex flex-col gap-3">
        <CardTitle>Phone linked</CardTitle>
        <p>This phone is linked. Your location is shared while you are working, until 9 PM.</p>
        <Button asChild>
          <Link href="/today">Go to Today</Link>
        </Button>
      </Card>
    );
  }
  return (
    <Card className="flex flex-col gap-3">
      <CardTitle>Link this phone?</CardTitle>
      <p className="text-muted-foreground">The Tea Time Field Assist app on this phone will share your location while you are working.</p>
      <form action={action} className="flex flex-col gap-3">
        <input type="hidden" name="device" value={device} />
        <input type="hidden" name="challenge" value={challenge} />
        {state && "error" in state ? (
          <p role="alert" className="text-sm text-destructive">
            {state.error}
          </p>
        ) : null}
        <Button type="submit" disabled={pending}>
          {pending ? "Linking…" : "Confirm"}
        </Button>
      </form>
    </Card>
  );
}
