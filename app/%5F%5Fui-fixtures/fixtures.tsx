"use client";

import { useEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { DataTable } from "@/components/ui/table";
import { Toaster, toast } from "@/components/ui/toast";

const rows = [
  { name: "Asha", route: "North" },
  { name: "Ravi", route: "South" },
];

export function Fixtures() {
  const [nested, setNested] = useState(false);
  // Hydration marker for e2e/ui-overlays.spec.ts: a click before hydration is lost on a cold dev start.
  const main = useRef<HTMLElement>(null);
  useEffect(() => {
    main.current?.setAttribute("data-hydrated", "");
  }, []);
  return (
    <main ref={main} className="grid gap-4 p-4">
      <Dialog>
        <DialogTrigger className="min-h-11 rounded-md border border-border px-4">Open dialog</DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Dialog title</DialogTitle>
            <DialogDescription>Dialog body</DialogDescription>
          </DialogHeader>
          <Dialog open={nested} onOpenChange={setNested}>
            <DialogTrigger className="min-h-11 rounded-md border border-border px-4">Open nested</DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Nested title</DialogTitle>
                <DialogDescription>Nested body</DialogDescription>
              </DialogHeader>
            </DialogContent>
          </Dialog>
        </DialogContent>
      </Dialog>
      <Sheet>
        <SheetTrigger className="min-h-11 rounded-md border border-border px-4">Open sheet</SheetTrigger>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>Sheet title</SheetTitle>
            <SheetDescription>Sheet body</SheetDescription>
          </SheetHeader>
        </SheetContent>
      </Sheet>
      <button type="button" className="min-h-11 rounded-md border border-border px-4" onClick={() => toast("Saved")}>
        Show toast
      </button>
      <button
        type="button"
        className="min-h-11 rounded-md border border-border px-4"
        onClick={() => toast("Failed", "error")}
      >
        Show error toast
      </button>
      <DataTable columns={[{ key: "name", header: "Name", cell: (r) => r.name }, { key: "route", header: "Route", cell: (r) => r.route }]} rows={rows} empty="No rows" />
      <Toaster />
    </main>
  );
}
