import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { parseGeo } from "@/lib/geo-validate";
import { UploadRejected, clockSkew } from "@/lib/uploads";

const now = new Date("2026-03-01T10:00:00Z");
const base: Record<string, string> = {
  p_lat: "12.97",
  p_lng: "77.59",
  p_acc: "20",
  p_taken_at: "2026-03-01T09:59:00Z",
  p_fix_at: "2026-03-01T09:58:30Z",
};
function fd(over: Record<string, string | null> = {}): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries({ ...base, ...over })) if (v !== null) f.set(k, v);
  return f;
}
const bad = (over: Record<string, string | null>, maxAge = 600, skew = 0) =>
  expect(() => parseGeo(fd(over), "p", now, maxAge, skew)).toThrow(UploadRejected);

describe("parseGeo", () => {
  it("accepts a valid fix", () => {
    const g = parseGeo(fd(), "p", now, 600, 0);
    expect(g.lat).toBe(12.97);
    expect(g.takenAt.toISOString()).toBe("2026-03-01T09:59:00.000Z");
  });
  it("rejects missing fields", () => {
    for (const k of Object.keys(base)) bad({ [k]: null });
  });
  it("rejects NaN, Infinity, 1e400, strings", () => {
    for (const v of ["NaN", "Infinity", "-Infinity", "1e400", "abc", ""]) bad({ p_lat: v });
    bad({ p_acc: "1e400" });
  });
  it("rejects out of range and null island", () => {
    bad({ p_lat: "90.1" });
    bad({ p_lng: "-180.5" });
    bad({ p_lat: "0", p_lng: "0" });
    bad({ p_lat: "0.005", p_lng: "-0.005" });
  });
  it("accuracy bounds", () => {
    bad({ p_acc: "0" });
    bad({ p_acc: "-1" });
    bad({ p_acc: "100.1" });
    expect(parseGeo(fd({ p_acc: "100" }), "p", now, 600, 0).acc).toBe(100);
  });
  it("fix age window", () => {
    bad({ p_fix_at: "2026-03-01T09:56:59Z" });
    parseGeo(fd({ p_fix_at: "2026-03-01T09:57:00Z" }), "p", now, 600, 0);
    bad({ p_fix_at: "2026-03-01T09:59:06Z" });
  });
  it("taken_at age and future", () => {
    bad({ p_taken_at: "2026-03-01T09:49:00Z", p_fix_at: "2026-03-01T09:49:00Z" }, 600);
    bad({ p_taken_at: "2026-03-01T10:02:00Z", p_fix_at: "2026-03-01T10:02:00Z" });
  });
  it("requires a timezone", () => {
    bad({ p_taken_at: "2026-03-01T09:59:00" });
    bad({ p_fix_at: "2026-03-01T09:58:30" });
  });
  it("corrects a device clock 3 min behind; rejects 13 h off", () => {
    const f = fd({ p_taken_at: "2026-03-01T09:56:00Z", p_fix_at: "2026-03-01T09:55:30Z" });
    const skew = clockSkew("2026-03-01T09:57:00Z", now);
    expect(skew).toBe(180_000);
    expect(parseGeo(f, "p", now, 600, skew).takenAt.toISOString()).toBe("2026-03-01T09:59:00.000Z");
    expect(() => clockSkew("2026-02-28T21:00:00Z", now)).toThrow(UploadRejected);
  });
});
