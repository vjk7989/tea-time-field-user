"use client";

import { useState, type ReactNode } from "react";

// Test infra for e2e/*-edge.spec.ts: mounts or unmounts its children on a click, so a spec can
// check unmount cleanup (Recorder) or elements mounted after a state change (Tracker).
export function Toggle({ label, initial, children }: { label: string; initial: boolean; children: ReactNode }) {
  const [on, setOn] = useState(initial);
  return (
    <>
      {on && children}
      <button type="button" aria-pressed={on} className="min-h-11 rounded-md border border-border px-4" onClick={() => setOn((v) => !v)}>
        {label}
      </button>
    </>
  );
}
