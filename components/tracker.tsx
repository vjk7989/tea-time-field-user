"use client";

// Tracker. mode="track": watchPosition + 60 s heartbeat + 50 m movement into a
// localStorage queue (ff_pings), flushed to POST /api/ping. mode="gate": gets
// one fix before Start work and enables [data-needs-geo] only with accuracy
// <= 100 m. The blocking banner lives in location-banner.tsx and is driven by
// a tiny module store (getLocation/subscribeLocation). `t` is always position.timestamp, never
// the current time. No innerHTML, no style props.

import { useRouter } from "next/navigation";
import { useEffect } from "react";

const HEARTBEAT_MS = 60_000;
const MOVE_M = 50;
const NO_FIX_MS = 300_000;
const QUEUE_MAX = 500;
const BATCH = 60;
const FLUSH_MS = 15_000;
const MIN_GAP_MS = 25_000; // the server rejects points closer than this
const FINISH_FLUSH_MS = 8_000;
const PING_ACC_M = 200;
const GATE_ACC_M = 100;
const KEY = "ff_pings"; // stored per officer as ff_pings:<uid>
export const RETRY_EVENT = "ff:location-retry";
export const PING_OK_EVENT = "ff:ping-ok"; // a ping batch was accepted by the server

type Ping = { lat: number; lng: number; acc: number; t: number };

function setNeedsGeo(disabled: boolean): void {
  for (const el of document.querySelectorAll<HTMLElement>("[data-needs-geo]")) {
    if (
      el instanceof HTMLButtonElement ||
      el instanceof HTMLInputElement ||
      el instanceof HTMLSelectElement ||
      el instanceof HTMLTextAreaElement
    ) {
      el.disabled = disabled;
    } else if (disabled) {
      el.setAttribute("aria-disabled", "true");
      el.setAttribute("tabindex", "-1");
    } else {
      el.removeAttribute("aria-disabled");
      el.removeAttribute("tabindex");
    }
  }
}

// Location state shared with the banner. off: null = nothing known yet (the banner then follows
// its server-driven `open` prop); blocked: [data-needs-geo] controls are disabled, including ones
// mounted later (MutationObserver while blocked).
type Loc = { off: boolean | null; blocked: boolean };
let loc: Loc = { off: null, blocked: false };
const listeners = new Set<() => void>();
let observer: MutationObserver | undefined;

export const getLocation = (): Loc => loc;
export function subscribeLocation(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function watchLateControls(on: boolean): void {
  observer?.disconnect();
  observer = undefined;
  if (!on || typeof MutationObserver === "undefined") return;
  observer = new MutationObserver((records) => {
    if (records.some((r) => r.addedNodes.length > 0)) setNeedsGeo(true);
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

export function setLocation(patch: Partial<Loc>): void {
  const prev = loc;
  loc = { ...loc, ...patch };
  if (patch.blocked !== undefined) {
    // Applied on every call, not only on change: controls rendered disabled by the page itself
    // (before any state change) must still be enabled by the first good fix.
    setNeedsGeo(loc.blocked);
    if (prev.blocked !== loc.blocked) watchLateControls(loc.blocked);
  }
  if (prev.off !== loc.off || prev.blocked !== loc.blocked) listeners.forEach((fn) => fn());
}

function resetLocation(): void {
  watchLateControls(false);
  loc = { off: null, blocked: false };
  listeners.forEach((fn) => fn());
}

const announce = (off: boolean) => setLocation(off ? { off: true, blocked: true } : { off: false });
const allow = () => setLocation({ off: false, blocked: false });

function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const r = (d: number) => (d * Math.PI) / 180;
  const h =
    Math.sin(r(b.lat - a.lat) / 2) ** 2 +
    Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 12_742_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const mem = new Map<string, Ping[]>(); // per-key copy: used when localStorage is unavailable

function readQueue(key: string): Ping[] {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (p): p is Ping => !!p && [p.lat, p.lng, p.acc, p.t].every((n) => typeof n === "number" && Number.isFinite(n)),
    );
  } catch {
    return mem.get(key) ?? [];
  }
}

// A previous officer's leftover queue on a shared phone must not linger.
export function purgeOtherQueues(key: string): void {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(`${KEY}:`) && k !== key) localStorage.removeItem(k);
  } catch {
    /* storage unavailable */
  }
}

function writeQueue(key: string, q: Ping[]): void {
  mem.set(key, q);
  try {
    if (q.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(q));
  } catch {
    /* storage unavailable or full: the in-memory copy carries on */
  }
}

// Dedupe by original t, sort by t, keep the newest QUEUE_MAX.
function normalise(q: Ping[]): Ping[] {
  const byT = new Map<number, Ping>();
  for (const p of q) if (!byT.has(p.t)) byT.set(p.t, p);
  const sorted = [...byT.values()].sort((a, b) => a.t - b.t);
  return sorted.length > QUEUE_MAX ? sorted.slice(sorted.length - QUEUE_MAX) : sorted;
}

function csrf(): string {
  return document.querySelector<HTMLMetaElement>('meta[name="csrf-token"]')?.content ?? "";
}

function toPing(pos: GeolocationPosition): Ping {
  return { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy, t: pos.timestamp };
}

const HIGH = { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 } as const;

function runGate(): () => void {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let status: PermissionStatus | undefined;
  setLocation({ blocked: true });

  const attempt = () => {
    if (done) return;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (done) return;
        if (pos.coords.accuracy <= GATE_ACC_M) {
          allow();
        } else {
          timer = setTimeout(attempt, 5000);
        }
      },
      (err) => {
        if (done) return;
        if (err.code === err.PERMISSION_DENIED) announce(true);
        else timer = setTimeout(attempt, 5000);
      },
      HIGH,
    );
  };
  const retry = () => {
    clearTimeout(timer);
    attempt();
  };
  window.addEventListener(RETRY_EVENT, retry);
  if (navigator.permissions?.query) {
    navigator.permissions
      .query({ name: "geolocation" })
      .then((s) => {
        if (done) return;
        status = s;
        s.onchange = () => (s.state === "denied" ? announce(true) : retry());
        if (s.state === "denied") announce(true);
      })
      .catch(() => {});
  }
  attempt();
  return () => {
    done = true;
    clearTimeout(timer);
    window.removeEventListener(RETRY_EVENT, retry);
    if (status) status.onchange = null;
  };
}

let flushNow: (() => Promise<void>) | undefined;

/** Sends what is queued (all batches) and waits, at most 8 s. Never rejects: callers finish anyway. */
export async function flushPings(): Promise<void> {
  if (!flushNow) return;
  const run = flushNow;
  await Promise.race([run().catch(() => {}), new Promise<void>((res) => setTimeout(res, FINISH_FLUSH_MS))]);
}

function runTrack(key: string, onFinished: () => void): () => void {
  let stopped = false;
  let watchId: number | undefined;
  let latest: Ping | undefined;
  let latestAt = 0; // arrival time of `latest`, for its age only (never used as `t`)
  let lastQueued: Ping | undefined;
  let lastQueuedAt = 0; // arrival time of the last queued point, for the 25 s spacing
  let anchor: Ping | undefined; // movement is measured from the last queued fix, or the first fix
  let lastFlushAt = 0;
  let blockedUntil = 0;
  const inFlight = new Set<number>(); // t of points in a request that has not answered yet
  let noFixTimer: ReturnType<typeof setTimeout> | undefined;
  let status: PermissionStatus | undefined;
  let lock: WakeLockSentinel | undefined;

  const armNoFix = () => {
    clearTimeout(noFixTimer);
    noFixTimer = setTimeout(() => announce(true), NO_FIX_MS + 1);
  };

  // Sends at most one batch per call, and calls are >= 15 s apart: a long buffer drains one batch
  // per tick. A batch still waiting for its answer is skipped by the next tick (inFlight).
  const flush = async (force = false): Promise<void> => {
    const now = Date.now();
    if (stopped || now < blockedUntil || (!force && now - lastFlushAt < FLUSH_MS)) return;
    const batch = normalise(readQueue(key))
      .filter((p) => !inFlight.has(p.t))
      .slice(0, BATCH);
    if (batch.length === 0) return;
    lastFlushAt = now;
    for (const p of batch) inFlight.add(p.t);
    try {
      let res: Response;
      try {
        res = await fetch("/api/ping", {
          method: "POST",
          headers: { "content-type": "application/json", "x-csrf-token": csrf() },
          body: JSON.stringify({
            points: batch.map((p) => ({ lat: p.lat, lng: p.lng, acc: p.acc, t: new Date(p.t).toISOString() })),
            client_now: new Date().toISOString(),
          }),
        });
      } catch {
        return; // offline: keep the queue, retry on a later tick
      }
      if (stopped) return;
      if (res.status === 401) return stop(true);
      if (res.status === 429) {
        const s = Number(res.headers.get("retry-after"));
        blockedUntil = Date.now() + (Number.isFinite(s) && s > 0 ? Math.min(s, 3600) : 15) * 1000;
        return;
      }
      // 400/413: the server will never accept this batch, so drop it rather than retry forever.
      const rejected = res.status === 400 || res.status === 413;
      if (!res.ok && !rejected) return;
      const body = rejected ? null : ((await res.json().catch(() => null)) as { tracking?: boolean } | null);
      if (body?.tracking === false) {
        stop(true);
        onFinished();
        return;
      }
      const sent = new Set(batch.map((p) => p.t));
      writeQueue(key, readQueue(key).filter((p) => !sent.has(p.t)));
      if (res.ok) window.dispatchEvent(new Event(PING_OK_EVENT));
    } finally {
      for (const p of batch) inFlight.delete(p.t);
    }
  };

  const enqueue = (p: Ping) => {
    if (Date.now() - lastQueuedAt < MIN_GAP_MS) return;
    lastQueuedAt = Date.now();
    lastQueued = p;
    anchor = p;
    writeQueue(key, normalise([...readQueue(key), p]));
    void flush();
  };

  const onFix = (pos: GeolocationPosition, force: boolean) => {
    if (stopped) return;
    const p = toPing(pos);
    if (!(p.acc > 0 && p.acc <= PING_ACC_M)) return;
    latest = p;
    latestAt = Date.now();
    armNoFix();
    allow();
    anchor ??= p;
    if (force || distanceM(anchor, p) >= MOVE_M) enqueue(p);
  };

  const onError = (err: GeolocationPositionError) => {
    if (err.code === err.PERMISSION_DENIED) announce(true);
  };

  const startWatch = () => {
    if (watchId !== undefined) navigator.geolocation.clearWatch(watchId);
    watchId = navigator.geolocation.watchPosition((pos) => onFix(pos, false), onError, {
      enableHighAccuracy: true,
      maximumAge: 30000,
    });
  };

  const poll = () => navigator.geolocation.getCurrentPosition((pos) => onFix(pos, true), onError, HIGH);

  const retry = () => {
    startWatch();
    poll();
  };

  const heartbeat = setInterval(() => {
    if (stopped) return;
    if (latest && latest.t !== lastQueued?.t && Date.now() - latestAt <= HEARTBEAT_MS) enqueue(latest);
    else poll();
  }, HEARTBEAT_MS);
  const flusher = setInterval(() => void flush(), FLUSH_MS);

  const acquireLock = () => {
    if (stopped || document.visibilityState !== "visible") return;
    navigator.wakeLock
      ?.request("screen")
      .then((l) => {
        if (stopped) void l.release().catch(() => {});
        else lock = l;
      })
      .catch(() => {});
  };

  // clear: the day is over (tracking:false / 401). Not on unmount: the queue survives for the next mount.
  function stop(clear = false) {
    stopped = true;
    if (flushNow === flushAll) flushNow = undefined;
    document.removeEventListener("visibilitychange", acquireLock);
    void lock?.release().catch(() => {});
    if (watchId !== undefined) navigator.geolocation.clearWatch(watchId);
    clearTimeout(noFixTimer);
    clearInterval(heartbeat);
    clearInterval(flusher);
    window.removeEventListener(RETRY_EVENT, retry);
    if (status) status.onchange = null;
    if (clear) writeQueue(key, []);
  }

  async function flushAll(): Promise<void> {
    for (let i = 0; i < Math.ceil(QUEUE_MAX / BATCH); i++) {
      const before = readQueue(key).length;
      await flush(true);
      if (readQueue(key).length >= before) return;
    }
  }
  flushNow = flushAll;
  document.addEventListener("visibilitychange", acquireLock);
  acquireLock();

  window.addEventListener(RETRY_EVENT, retry);
  if (navigator.permissions?.query) {
    navigator.permissions
      .query({ name: "geolocation" })
      .then((s) => {
        if (stopped) return;
        status = s;
        s.onchange = () => (s.state === "denied" ? announce(true) : retry());
      })
      .catch(() => {});
  }

  armNoFix();
  startWatch();
  void flush(); // send what an earlier session left behind
  return () => stop(false);
}

export function Tracker({ mode, uid }: { mode: "gate" | "track"; uid: string }) {
  const router = useRouter();
  useEffect(() => {
    if (!navigator.geolocation) {
      announce(true);
      return;
    }
    if (mode === "track") purgeOtherQueues(`${KEY}:${uid}`);
    const stop = mode === "gate" ? runGate() : runTrack(`${KEY}:${uid}`, () => router.refresh());
    return () => {
      stop();
      resetLocation();
    };
  }, [mode, uid, router]);
  return null;
}
