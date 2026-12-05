// Static rules for the T2.3d recorder and the T2.4b tracker/banner that a browser run cannot see
// (or sees only at a cost): §2.5/§2.14 code rules, §2.9 thresholds, and the brief's parameters.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (f: string) => readFileSync(f, "utf8");
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const files = {
  recorder: read("components/recorder.tsx"),
  tracker: read("components/tracker.tsx"),
  banner: read("components/location-banner.tsx"),
  capture: read("components/geo-capture.tsx"),
};

describe.each(Object.entries(files))("%s: §2.5 / §2.14 code rules", (_name, src) => {
  const code = strip(src);
  it("is a client component", () => {
    expect(src.startsWith('"use client"')).toBe(true);
  });
  it("has no innerHTML family, eval or Function constructor", () => {
    expect(code).not.toMatch(/innerHTML|dangerouslySetInnerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    expect(code).not.toMatch(/\beval\s*\(|new Function\s*\(/);
  });
  it("has no style props, style attributes or inline <style>/<script>", () => {
    expect(code).not.toMatch(/\bstyle\s*=\s*\{/);
    expect(code).not.toMatch(/setAttribute\(\s*["']style/);
    expect(code).not.toMatch(/\.style\.\w+\s*=/);
    expect(code).not.toMatch(/<style|<script/);
  });
  it("does not log", () => {
    expect(code).not.toMatch(/console\./);
  });
});

describe("recorder parameters (T2.3d)", () => {
  const code = strip(files.recorder);
  it("tries webm/opus first, falls back to mp4, in that order", () => {
    const m = code.match(/MIMES = \[([^\]]*)\]/);
    expect(m).not.toBeNull();
    const list = [...m![1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    expect(list[0]).toBe("audio/webm;codecs=opus");
    expect(list.at(-1)).toBe("audio/mp4");
    expect(list.indexOf("audio/webm;codecs=opus")).toBeLessThan(list.indexOf("audio/mp4"));
  });
  it("records at 32 kbps, stops at 180 s, caps at 5 MiB (the visit-audio bucket limit)", () => {
    expect(code).toMatch(/BITS_PER_SECOND = 32_000/);
    expect(code).toMatch(/MAX_SECONDS = 180\b/);
    expect(code).toMatch(/MAX_BYTES = 5 \* 1024 \* 1024/);
  });
  it("stops the mic tracks and revokes object URLs", () => {
    expect(code).toMatch(/getTracks\(\)\.forEach\(\(t\) => t\.stop\(\)\)/);
    expect(code).toMatch(/URL\.revokeObjectURL/);
  });
  it("puts the file in a named input via DataTransfer, plus <name>_seconds", () => {
    expect(code).toMatch(/new DataTransfer\(\)/);
    expect(code).toMatch(/name=\{`\$\{name\}_seconds`\}/);
  });
});

describe("tracker parameters (T2.4b, §2.9)", () => {
  const code = strip(files.tracker);
  it("uses the §2.9 accuracy limits: pings <= 200 m, gate <= 100 m", () => {
    expect(code).toMatch(/PING_ACC_M = 200\b/);
    expect(code).toMatch(/GATE_ACC_M = 100\b/);
    expect(code).toMatch(/p\.acc <= PING_ACC_M/);
    expect(code).toMatch(/accuracy <= GATE_ACC_M/);
  });
  it("watches with enableHighAccuracy and maximumAge 30000", () => {
    expect(code).toMatch(/watchPosition\([\s\S]{0,120}enableHighAccuracy: true,\s*maximumAge: 30000/);
  });
  it("uses the localStorage key ff_pings", () => {
    expect(code).toMatch(/KEY = "ff_pings"/);
  });
  it("keys the queue per officer, spaces points 25 s, clears only on end, holds a wake lock", () => {
    expect(code).toMatch(/`\$\{KEY\}:\$\{uid\}`/);
    expect(code).toMatch(/MIN_GAP_MS = 25_000/);
    expect(code).toMatch(/if \(clear\) writeQueue\(key, \[\]\)/);
    expect(code).toMatch(/wakeLock/);
    expect(code).toMatch(/router\.refresh\(\)/);
  });
  it("sends X-CSRF-Token from the meta tag and client_now", () => {
    expect(code).toMatch(/"x-csrf-token": csrf\(\)/i);
    expect(code).toMatch(/meta\[name="csrf-token"\]/);
    expect(code).toMatch(/client_now: new Date\(\)\.toISOString\(\)/);
  });
  it("t is position.timestamp, never the current time", () => {
    expect(code).toMatch(/t: pos\.timestamp/);
    expect(code).not.toMatch(/t:\s*(Date\.now\(\)|new Date\(\))/);
  });
  it("caps Retry-After so a hostile header cannot stop tracking for days", () => {
    expect(code).toMatch(/Math\.min\(s, \d+\)/);
  });
});

describe("banner (T2.4b)", () => {
  const code = strip(files.banner);
  it("is an alertdialog with a Try again button and a Finish work link, toggled by `hidden`", () => {
    expect(code).toMatch(/role="alertdialog"/);
    expect(code).toMatch(/aria-modal="true"/);
    expect(code).toMatch(/Try again/);
    expect(code).toMatch(/<a href="[^"]+">Finish work<\/a>/);
    expect(code).toMatch(/hidden=\{!off\}/);
  });
});
