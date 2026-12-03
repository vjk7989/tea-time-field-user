"use client";

// Blocking "Turn on location" banner. Shown by the "ff:location-off" window
// event (from Tracker) or by `open` (server state: location_off_since). It
// always offers Finish work. Visibility uses the `hidden` attribute only.

import { useRouter } from "next/navigation";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { getLocation, PING_OK_EVENT, RETRY_EVENT, setLocation, subscribeLocation } from "@/components/tracker";

export function LocationBanner({ open = false }: { open?: boolean }) {
  // The server is the source of truth: while `open` is set the banner stays open (client state can only open it).
  // After the first accepted ping while open, refresh once so the page state catches up with the server.
  const stored = useSyncExternalStore(subscribeLocation, () => getLocation().off, () => null);
  const off = open || (stored ?? false);
  const router = useRouter();
  const root = useRef<HTMLDivElement>(null);
  const retryBtn = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const refresh = () => router.refresh();
    window.addEventListener(PING_OK_EVENT, refresh, { once: true });
    return () => window.removeEventListener(PING_OK_EVENT, refresh);
  }, [open, router]);

  useEffect(() => {
    if (!off) return;
    setLocation({ blocked: true });
    retryBtn.current?.focus();
  }, [off]);

  // Keep Tab inside the dialog while it blocks the page.
  const trap = (e: React.KeyboardEvent) => {
    if (e.key !== "Tab") return;
    const items = root.current?.querySelectorAll<HTMLElement>("button, a[href]");
    if (!items || items.length === 0) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div
      ref={root}
      hidden={!off}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="loc-banner-title"
      aria-describedby="loc-banner-desc"
      onKeyDown={trap}
      className="fixed inset-0 z-50 flex items-end justify-center bg-foreground/60 p-4 sm:items-center"
    >
      <div className="w-full max-w-md rounded-2xl border border-border bg-background p-5">
        <h2 id="loc-banner-title" className="text-lg font-bold">
          Turn on location
        </h2>
        <p id="loc-banner-desc" className="mt-2 text-sm text-muted-foreground">
          Location is off, so your work is not being tracked. Turn it on in your phone settings, then tap Try again.
        </p>
        <div className="mt-4 flex flex-col gap-2">
          <Button ref={retryBtn} type="button" onClick={() => window.dispatchEvent(new Event(RETRY_EVENT))}>
            Try again
          </Button>
          <Button asChild variant="outline">
            <a href="/today#finish-confirm">Finish work</a>
          </Button>
        </div>
      </div>
    </div>
  );
}
