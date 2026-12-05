"use client";

import { useEffect, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { startWork } from "./actions";

const GATE_ACC_M = 100;
const STALE_MS = 90_000; // the server accepts a fix up to 120 s old

type Fix = { lat: number; lng: number; acc: number; t: number };

export function StartWork() {
  const [fix, setFix] = useState<Fix | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [denied, setDenied] = useState(false);
  const [error, setError] = useState("");
  const [pending, start] = useTransition();

  useEffect(() => {
    if (!navigator.geolocation) {
      setDenied(true);
      return;
    }
    const id = navigator.geolocation.watchPosition(
      (p) => {
        setDenied(false);
        setFix({ lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, t: p.timestamp });
      },
      (e) => {
        if (e.code === e.PERMISSION_DENIED) setDenied(true);
      },
      { enableHighAccuracy: true, maximumAge: 0 },
    );
    const tick = setInterval(() => setNow(Date.now()), 10_000);
    return () => {
      navigator.geolocation.clearWatch(id);
      clearInterval(tick);
    };
  }, []);

  const ready = !denied && fix !== null && fix.acc > 0 && fix.acc <= GATE_ACC_M && now - fix.t <= STALE_MS;

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    fd.set("client_now", new Date().toISOString());
    setError("");
    start(async () => {
      try {
        const r = await startWork(fd);
        if (r?.error) setError(r.error);
      } catch {
        setError("No connection. Tap Start work again.");
      }
    });
  }

  const iso = fix ? new Date(fix.t).toISOString() : "";
  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-2">
      <input type="hidden" name="fix_lat" value={fix?.lat ?? ""} />
      <input type="hidden" name="fix_lng" value={fix?.lng ?? ""} />
      <input type="hidden" name="fix_acc" value={fix?.acc ?? ""} />
      <input type="hidden" name="fix_taken_at" value={iso} />
      <input type="hidden" name="fix_fix_at" value={iso} />
      <Button type="submit" size="lg" className="w-full" disabled={!ready || pending}>
        Start work
      </Button>
      {denied ? (
        <p className="text-center text-sm text-muted-foreground">Turn on location to start work</p>
      ) : !ready ? (
        <p role="status" className="text-center text-sm text-muted-foreground">
          Getting your location...
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-center text-sm font-medium text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  );
}
