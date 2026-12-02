"use client";

// Recorder: optional voice note. MediaRecorder -> one file in a named file input
// (via DataTransfer) plus `<name>_seconds`, inside the enclosing form.
//
// NOTE (N-27): the server (checkAudio in lib/uploads.ts) is the enforcement; the
// caps here are aids only.
//
// No innerHTML, no eval, no style props: text goes through React.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Mic, Pause, Play, Square, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";

const MAX_SECONDS = 180;
const MAX_BYTES = 5 * 1024 * 1024; // matches MAX_BYTES in lib/uploads.ts
const BITS_PER_SECOND = 32_000;
// Order matters: webm first, mp4 for Safari. Both pass checkAudio.
const MIMES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
const DELAYS = ["[animation-delay:0ms]", "[animation-delay:150ms]", "[animation-delay:300ms]", "[animation-delay:450ms]"];

type Phase = "idle" | "live" | "done";

const noop = () => () => {};
const supported = () => typeof MediaRecorder !== "undefined" && !!navigator.mediaDevices?.getUserMedia;

function pickMime(): string | undefined {
  return MIMES.find((m) => MediaRecorder.isTypeSupported(m));
}

function mmss(s: number): string {
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function Recorder({ name }: { name: string }) {
  const ok = useSyncExternalStore(noop, supported, () => false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [secs, setSecs] = useState(0);
  const [error, setError] = useState("");
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const refocus = useRef(false); // a state change we caused: move focus to the new primary control
  const secsRef = useRef<HTMLInputElement>(null);
  const recRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const urlRef = useRef<string | null>(null);

  function releaseMic() {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }
  function clearTimer() {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
  }
  function dropPlayback() {
    audioRef.current?.pause();
    audioRef.current = null;
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = null;
    setPlaying(false);
    setProgress(0);
  }

  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    rootRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [phase]);

  useEffect(
    () => () => {
      clearTimer();
      const r = recRef.current;
      if (r && r.state !== "inactive") {
        r.onstop = null;
        r.stop();
      }
      releaseMic();
      audioRef.current?.pause();
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    },
    [],
  );

  function setFile(file: File | null, seconds: number) {
    const dt = new DataTransfer();
    if (file) dt.items.add(file);
    if (fileRef.current) fileRef.current.files = dt.files;
    if (secsRef.current) secsRef.current.value = file ? String(seconds) : "";
  }

  async function start() {
    setError("");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setError("Microphone access is blocked. You can save the visit without a voice note.");
      return;
    }
    const mime = pickMime();
    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: BITS_PER_SECOND });
    } catch {
      stream.getTracks().forEach((t) => t.stop());
      setError("This device cannot record audio. You can save the visit without a voice note.");
      return;
    }
    streamRef.current = stream;
    recRef.current = rec;
    const chunks: Blob[] = [];
    const t0 = Date.now();
    rec.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    rec.onstop = () => {
      clearTimer();
      releaseMic();
      refocus.current = true;
      const seconds = Math.min(MAX_SECONDS, Math.max(1, Math.round((Date.now() - t0) / 1000)));
      const type = rec.mimeType || mime || "audio/webm";
      const blob = new Blob(chunks, { type });
      if (blob.size === 0 || blob.size > MAX_BYTES) {
        setError(blob.size === 0 ? "Nothing was recorded. Try again." : "Voice note is too large. Record a shorter one.");
        setPhase("idle");
        return;
      }
      const ext = type.includes("mp4") ? "m4a" : "webm";
      setFile(new File([blob], `voice.${ext}`, { type: type.split(";")[0] }), seconds);
      setSecs(seconds);
      setPhase("done");
    };
    setSecs(0);
    refocus.current = true;
    setPhase("live");
    rec.start();
    timerRef.current = setInterval(() => {
      const s = Math.floor((Date.now() - t0) / 1000);
      setSecs(Math.min(s, MAX_SECONDS));
      if (s >= MAX_SECONDS && rec.state !== "inactive") rec.stop();
    }, 250);
  }

  function stop() {
    if (recRef.current && recRef.current.state !== "inactive") recRef.current.stop();
  }

  function remove() {
    dropPlayback();
    setFile(null, 0);
    setSecs(0);
    setError("");
    refocus.current = true;
    setPhase("idle");
  }

  function togglePlay() {
    const file = fileRef.current?.files?.[0];
    if (!file) return;
    if (!audioRef.current) {
      urlRef.current = URL.createObjectURL(file);
      const a = new Audio(urlRef.current);
      a.ontimeupdate = () => setProgress(secs > 0 ? Math.min(100, (a.currentTime / secs) * 100) : 0);
      a.onended = () => {
        setPlaying(false);
        setProgress(0);
      };
      audioRef.current = a;
    }
    const a = audioRef.current;
    if (playing) {
      a.pause();
      setPlaying(false);
    } else {
      void a.play().then(
        () => setPlaying(true),
        () => setPlaying(false),
      );
    }
  }

  if (!ok) return null;

  return (
    <div ref={rootRef} className="space-y-2">
      <input ref={fileRef} type="file" name={name} hidden tabIndex={-1} aria-hidden="true" />
      <input ref={secsRef} type="hidden" name={`${name}_seconds`} />
      {phase === "idle" && (
        <div className="flex items-center gap-3">
          <Button type="button" variant="destructive" size="icon" aria-label="Record" onClick={start}>
            <Mic aria-hidden="true" className="size-5" />
          </Button>
          <span className="text-muted-foreground">Tap to record a voice note</span>
        </div>
      )}
      {phase === "live" && (
        <div className="flex items-center gap-3">
          <Button type="button" variant="destructive" size="icon" aria-label="Stop" onClick={stop}>
            <Square aria-hidden="true" className="size-5" />
          </Button>
          <div className="flex h-8 flex-1 items-center gap-1" aria-hidden="true">
            {Array.from({ length: 22 }, (_, i) => (
              <i key={i} className={`h-full w-1 animate-pulse rounded-full bg-destructive ${DELAYS[i % DELAYS.length]}`} />
            ))}
          </div>
          <b role="timer" aria-label="Recording time">
            {mmss(secs)}
          </b>
        </div>
      )}
      {phase === "done" && (
        <div className="flex items-center gap-3">
          <Button type="button" variant="secondary" size="icon" aria-label={playing ? "Pause" : "Play"} onClick={togglePlay}>
            {playing ? <Pause aria-hidden="true" className="size-5" /> : <Play aria-hidden="true" className="size-5" />}
          </Button>
          <progress className="h-2 flex-1" max={100} value={progress} aria-label="Playback progress" />
          <b>{mmss(secs)}</b>
          <Button type="button" variant="ghost" size="icon" aria-label="Delete voice note" onClick={remove}>
            <Trash2 aria-hidden="true" className="size-5" />
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
