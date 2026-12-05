"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardTitle } from "@/components/ui/card";
import { flushPings } from "@/components/tracker";
import { finishWork } from "./finish-actions";

const HASH = "#finish-confirm";

/** The Confirm / Not yet card. It opens when the "Finish work" link (/today#finish-confirm) is followed. */
export function Finish() {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const sent = useRef(false);
  const ok = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (location.hash === HASH) setOpen(true);
    const onHash = () => setOpen(location.hash === HASH);
    // Next's Link changes the hash with pushState, which fires no hashchange: also follow the click.
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.("a");
      if (a && a.getAttribute("href") === `/today${HASH}`) setOpen(true);
    };
    window.addEventListener("hashchange", onHash);
    document.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("hashchange", onHash);
      document.removeEventListener("click", onClick);
    };
  }, []);

  useEffect(() => {
    if (open) ok.current?.focus();
  }, [open]);

  function confirm() {
    if (sent.current) return;
    sent.current = true;
    setError("");
    start(async () => {
      try {
        await flushPings(); // send the last points first; never blocks finishing
        const r = await finishWork();
        if (r?.error) setError(r.error);
      } catch {
        setError("Could not finish work. Please try again");
      } finally {
        sent.current = false;
      }
    });
  }

  function close() {
    setOpen(false);
    setError("");
    if (location.hash === HASH) history.replaceState(null, "", location.pathname + location.search);
  }

  return (
    <div id="finish-confirm" className="w-full">
      {open ? (
        <Card className="w-full text-left">
          <CardTitle>Finish work for today?</CardTitle>
          <p className="mb-3 mt-1 text-sm text-muted-foreground">Your daily report will be sent to admin.</p>
          {error ? (
            <p role="alert" className="mb-3 text-sm font-medium text-destructive">
              {error}
            </p>
          ) : null}
          <div className="flex gap-3">
            <Button ref={ok} type="button" onClick={confirm} disabled={pending}>
              Confirm
            </Button>
            <Button type="button" variant="outline" onClick={close} disabled={pending}>
              Not yet
            </Button>
          </div>
        </Card>
      ) : null}
    </div>
  );
}
