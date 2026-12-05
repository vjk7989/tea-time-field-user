"use client";

// GeoCapture: camera capture that needs a fresh GPS fix and burns a geo stamp
// band into a resized JPEG.
//
// NOTE (N-27): server-side fix checks (parseGeo in lib/geo-validate.ts and
// sanitizeJpeg in lib/uploads.ts) are the enforcement; `capture` and
// `lastModified` are aids only. A user can bypass every check in this file.
//
// No innerHTML, no eval, no style props: text goes through React, the stamp is
// drawn on a canvas.

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/card";
import { Label } from "@/components/ui/input";

const MAX_ACC_M = 100;
const MAX_FIX_AGE_MS = 120_000;
const MAX_SIDE = 1600;
const TRIES = 3;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

type Fix = { lat: number; lng: number; acc: number; at: number };
type Phase = "locating" | "waiting" | "ready" | "denied" | "error" | "stale";

export type GeoCaptureProps = {
  name: string;
  kind: string;
  facing: "environment" | "user";
  area: string;
  label: string;
  onReady?: (ok: boolean) => void;
};

function stampText(fix: Fix, at: Date, area: string): string {
  const d = new Date(at.getTime() + 330 * 60_000); // IST, fixed +05:30
  const p = (n: number) => String(n).padStart(2, "0");
  const when = `${p(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
  return `${fix.lat.toFixed(5)}, ${fix.lng.toFixed(5)} ±${Math.round(fix.acc)} m · ${when} IST · ${area}`;
}

function getPosition(fresh: boolean): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) =>
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: true,
      maximumAge: fresh ? 0 : 30000, // a recent fix is fine (the Tracker keeps one warm); the photo rule is 120 s
      timeout: 10000,
    }),
  );
}

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("image"));
    };
    img.src = url;
  });
}

async function stampAndResize(file: File, text: string): Promise<Blob> {
  const img = await loadImage(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas");
  ctx.drawImage(img, 0, 0, w, h);
  const font = Math.max(12, Math.round(w / 40));
  const band = Math.round(font * 2.2);
  ctx.fillStyle = "#000000"; // opaque band
  ctx.fillRect(0, h - band, w, band);
  ctx.fillStyle = "#ffffff";
  ctx.font = `${font}px sans-serif`;
  ctx.textBaseline = "middle";
  ctx.fillText(text, Math.round(font / 2), h - band / 2, w - font);
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("encode"))), "image/jpeg", 0.85),
  );
}

export function GeoCapture({ name, kind, facing, area, label, onReady }: GeoCaptureProps) {
  const [fix, setFix] = useState<Fix | null>(null);
  const [phase, setPhase] = useState<Phase>("locating");
  const [badAcc, setBadAcc] = useState<number | null>(null);
  const [msg, setMsg] = useState("");
  // The photo and the fix it was stamped with travel together (retake replaces both).
  const [photo, setPhoto] = useState<{ file: File; preview: string; fix: Fix; takenAt: string } | null>(null);
  const photoRef = useRef<File | null>(null);
  photoRef.current = photo?.file ?? null;
  const inputRef = useRef<HTMLInputElement>(null);
  const runId = useRef(0);
  const readyCb = useRef(onReady);
  useEffect(() => {
    readyCb.current = onReady;
  });
  const inputId = `${name}-file`;

  const acquire = useCallback(async (force = false) => {
    const id = ++runId.current;
    setPhase("locating");
    setMsg("");
    setBadAcc(null);
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      setPhase("error");
      return;
    }
    for (let i = 0; i < TRIES; i++) {
      try {
        const pos = await getPosition(force || i > 0);
        if (id !== runId.current) return;
        const acc = pos.coords.accuracy;
        if (acc <= MAX_ACC_M) {
          setFix({ lat: pos.coords.latitude, lng: pos.coords.longitude, acc, at: Date.now() });
          setPhase("ready");
          return;
        }
        setBadAcc(Math.round(acc));
        setPhase("waiting");
      } catch (e) {
        if (id !== runId.current) return;
        if ((e as GeolocationPositionError).code === 1) {
          setPhase("denied");
          return;
        }
        if (i === TRIES - 1) {
          setPhase("error");
          return;
        }
      }
    }
    // Still inaccurate after all tries: keep the waiting message, allow a retry.
  }, []);

  useEffect(() => {
    const run = runId;
    void acquire();
    return () => {
      run.current++;
    };
  }, [acquire]);

  // A fix older than 120 s is stale: disable the input and offer re-acquire.
  useEffect(() => {
    if (!fix || phase !== "ready") return;
    const wait = Math.max(0, fix.at + MAX_FIX_AGE_MS - Date.now());
    const t = setTimeout(() => setPhase("stale"), wait);
    return () => clearTimeout(t);
  }, [fix, phase]);

  // A permission switched on later (browser settings) re-acquires without a remount.
  useEffect(() => {
    let status: PermissionStatus | null = null;
    let gone = false;
    const onChange = () => {
      if (status?.state === "granted") void acquire();
    };
    navigator.permissions?.query({ name: "geolocation" }).then(
      (s) => {
        if (gone) return;
        status = s;
        s.addEventListener("change", onChange);
      },
      () => undefined,
    );
    return () => {
      gone = true;
      status?.removeEventListener("change", onChange);
    };
  }, [acquire]);

  const ok = phase === "ready" && fix !== null;
  useEffect(() => {
    readyCb.current?.(ok);
  }, [ok]);

  const preview = photo?.preview ?? null;
  useEffect(() => {
    return () => {
      if (preview) URL.revokeObjectURL(preview);
    };
  }, [preview]);

  // The server corrects clock skew from `client_now`; stamp it at submit time. The processed JPEG is
  // added here too: the picker is disabled when the fix goes stale and disabled controls are not
  // submitted, but a photo that was already taken must always be sent.
  useEffect(() => {
    const form = inputRef.current?.form;
    if (!form) return;
    const onFormData = (e: FormDataEvent) => {
      e.formData.set("client_now", new Date().toISOString());
      if (photoRef.current) e.formData.set(name, photoRef.current);
    };
    form.addEventListener("formdata", onFormData);
    return () => form.removeEventListener("formdata", onFormData);
  }, [name]);

  async function onPick(e: React.ChangeEvent<HTMLInputElement>) {
    const input = e.currentTarget;
    const file = input.files?.[0];
    if (!file || !fix) return;
    if (Date.now() - fix.at > MAX_FIX_AGE_MS) {
      input.value = "";
      setPhoto(null);
      setPhase("stale");
      return;
    }
    if (file.lastModified < fix.at - MAX_FIX_AGE_MS) {
      input.value = "";
      setPhoto(null);
      setMsg("Take a new photo with the camera");
      return;
    }
    try {
      const now = new Date();
      const blob = await stampAndResize(file, stampText(fix, now, area));
      const out = new File([blob], `${name}.jpg`, { type: "image/jpeg", lastModified: now.getTime() });
      const dt = new DataTransfer();
      dt.items.add(out);
      input.files = dt.files;
      setPhoto({ file: out, preview: URL.createObjectURL(blob), fix, takenAt: now.toISOString() });
      setMsg("");
    } catch {
      input.value = "";
      setPhoto(null);
      setMsg("Could not read that photo. Try again");
    }
  }

  let status: string;
  if (msg) status = msg;
  else if (phase === "denied") status = "Location is off. Turn on location to take photos";
  else if (phase === "error") status = "Could not get your location. Try again";
  else if (phase === "stale") status = "Location is out of date. Refresh to take a photo";
  else if (phase === "waiting" && badAcc !== null) status = `Waiting for better GPS (±${badAcc} m)`;
  else if (phase === "locating") status = "Getting your location…";
  else if (fix) status = `GPS on · ±${Math.round(fix.acc)} m`;
  else status = "";

  const canRetry = phase === "stale" || phase === "error" || phase === "waiting" || phase === "denied";
  const shot = photo; // snapshot: lat/lng/acc/fix_at below are the fix used for THIS photo

  return (
    <div className="flex flex-col gap-2" data-kind={kind}>
      <Label htmlFor={inputId}>{label}</Label>
      <input
        ref={inputRef}
        id={inputId}
        type="file"
        accept="image/jpeg,image/*"
        capture={facing}
        disabled={!ok}
        onChange={onPick}
        className="block min-h-11 w-full text-sm disabled:opacity-50"
      />
      {shot && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={shot.preview} alt={`${label} preview`} className="w-full rounded-md" />
      )}
      {shot && (
        <Badge className="w-fit">Geo-tagged</Badge>
      )}
      <p role="status" aria-live="polite" className="text-sm">
        {status}
      </p>
      {canRetry && (
        <Button type="button" variant="outline" size="sm" className="w-fit" onClick={() => void acquire(true)}>
          Refresh location
        </Button>
      )}
      <input type="hidden" name={`${name}_lat`} value={shot ? shot.fix.lat.toFixed(7) : ""} />
      <input type="hidden" name={`${name}_lng`} value={shot ? shot.fix.lng.toFixed(7) : ""} />
      <input type="hidden" name={`${name}_acc`} value={shot ? String(shot.fix.acc) : ""} />
      <input type="hidden" name={`${name}_taken_at`} value={shot ? shot.takenAt : ""} />
      <input type="hidden" name={`${name}_fix_at`} value={shot ? new Date(shot.fix.at).toISOString() : ""} />
    </div>
  );
}
