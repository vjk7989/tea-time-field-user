import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { parseGeo } from "@/lib/geo-validate";
import { UploadRejected } from "@/lib/uploads";

const now = new Date("2026-03-01T10:00:00.000Z");
const iso = (msFromNow: number) => new Date(now.getTime() + msFromNow).toISOString();
const base: Record<string, string> = {
  p_lat: "12.97",
  p_lng: "77.59",
  p_acc: "20",
  p_taken_at: iso(-60_000),
  p_fix_at: iso(-90_000),
};
function fd(over: Record<string, string | null> = {}, prefix = "p"): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries({ ...base, ...over })) {
    if (v !== null) f.set(prefix === "p" ? k : k.replace(/^p_/, `${prefix}_`), v);
  }
  return f;
}
const parse = (over: Record<string, string | null> = {}, maxAge = 600, skew = 0) =>
  parseGeo(fd(over), "p", now, maxAge, skew);
function bad(over: Record<string, string | null>, maxAge = 600, skew = 0) {
  let e: unknown = null;
  try {
    parse(over, maxAge, skew);
  } catch (x) {
    e = x;
  }
  expect(e, JSON.stringify(over)).toBeInstanceOf(UploadRejected);
  expect((e as UploadRejected).reason).toBe("geo");
}
/** taken_at/fix_at relative to now, in ms */
const times = (taken: number, fix: number) => ({ p_taken_at: iso(taken), p_fix_at: iso(fix) });

describe("parseGeo accuracy (§2.9: > 0, ≤ 100 m)", () => {
  it("0 and -0 rejected; 0.0001 accepted", () => {
    bad({ p_acc: "0" });
    bad({ p_acc: "-0" });
    bad({ p_acc: "0.0" });
    expect(parse({ p_acc: "0.0001" }).acc).toBe(0.0001);
  });
  it("100 and 100.0 accepted; 100.0001 rejected", () => {
    expect(parse({ p_acc: "100" }).acc).toBe(100);
    expect(parse({ p_acc: "100.0" }).acc).toBe(100);
    bad({ p_acc: "100.0001" });
    bad({ p_acc: "100.000000000001" });
  });
});

describe("parseGeo fix age (fix_at ∈ [taken_at − 120 s, taken_at + 5 s])", () => {
  it("fix exactly 120 s before taken accepted; 120.001 s rejected; 121 s rejected", () => {
    expect(parse(times(-60_000, -180_000)).fixAt.toISOString()).toBe(iso(-180_000));
    bad(times(-60_000, -180_001));
    bad(times(-60_000, -181_000));
  });
  it("fix exactly 5 s after taken accepted; 5.001 s rejected", () => {
    expect(parse(times(-60_000, -55_000)).fixAt.toISOString()).toBe(iso(-55_000));
    bad(times(-60_000, -54_999));
  });
  it("fix equal to taken accepted", () => {
    parse(times(-60_000, -60_000));
  });
});

describe("parseGeo taken_at window", () => {
  it("future +60 s accepted; +60.001 s and +61 s rejected", () => {
    expect(parse(times(60_000, 60_000)).takenAt.toISOString()).toBe(iso(60_000));
    bad(times(60_001, 60_001));
    bad(times(61_000, 61_000));
  });
  it("age exactly maxAgeS accepted; 1 ms older rejected (600 s and 1800 s)", () => {
    parse(times(-600_000, -600_000), 600);
    bad(times(-600_001, -600_001), 600);
    parse(times(-1_800_000, -1_800_000), 1800);
    bad(times(-1_800_001, -1_800_001), 1800);
  });
  it("maxAgeS 0 accepts only taken_at ≥ now", () => {
    parse(times(0, 0), 0);
    bad(times(-1, -1), 0);
  });
});

describe("parseGeo skew application", () => {
  it("positive skew shifts both client times forward", () => {
    // device 3 min behind: client says now-4min, corrected to now-1min
    const g = parse(times(-240_000, -250_000), 600, 180_000);
    expect(g.takenAt.toISOString()).toBe(iso(-60_000));
    expect(g.fixAt.toISOString()).toBe(iso(-70_000));
  });
  it("negative skew shifts back; a client time in the 'future' becomes valid", () => {
    bad(times(180_000, 180_000));
    const g = parse(times(180_000, 180_000), 600, -180_000);
    expect(g.takenAt.toISOString()).toBe(now.toISOString());
  });
  it("skew is applied before the future / age windows (boundary stays exact)", () => {
    parse(times(0, 0), 600, 60_000); // corrected = +60 s, at the limit
    bad(times(1, 1), 600, 60_000); // corrected = +60.001 s
  });
  it("fix/taken relationship unaffected by skew", () => {
    bad(times(-60_000, -180_001), 600, 300_000);
  });
});

describe("parseGeo numeric parsing", () => {
  it("rejects non-decimal forms", () => {
    for (const v of ["NaN", "Infinity", "-Infinity", "1e2", "1E2", "0x10", "0b1", "0o7", "+12", "+12.5", "−12", "12,5", ".5", "5.", "12.5.1", "1_000", "١٢", "１２", "12 5", "", " ", "--1"]) {
      bad({ p_lat: v });
    }
  });
  it("surrounding whitespace is trimmed: '  12.5 ' -> 12.5", () => {
    expect(parse({ p_lat: "  12.5 " }).lat).toBe(12.5);
  });
  it("'-0' parses (lat -0 is fine when lng is not near 0)", () => {
    expect(Object.is(parse({ p_lat: "-0" }).lat, -0)).toBe(true);
  });
  it("15 decimal places accepted; 16 and 30 rejected", () => {
    expect(parse({ p_lat: "12.123456789012345" }).lat).toBeCloseTo(12.123456789012345, 12);
    bad({ p_lat: "12.1234567890123456" });
    bad({ p_lat: "12." + "1".repeat(30) });
  });
  it("leading zeros allowed but integer part capped at 15 digits", () => {
    expect(parse({ p_lat: "012.5" }).lat).toBe(12.5);
    bad({ p_lat: "0".repeat(16) + "1" });
  });
  it("File/Blob value instead of string rejected", () => {
    const f = fd();
    f.set("p_lat", new Blob(["12.97"]), "lat.txt");
    expect(() => parseGeo(f, "p", now, 600, 0)).toThrow(UploadRejected);
  });
  it("duplicate keys: first value wins (append)", () => {
    const f = fd();
    f.append("p_lat", "NaN");
    expect(parseGeo(f, "p", now, 600, 0).lat).toBe(12.97);
  });
});

describe("parseGeo coordinate bounds and null island", () => {
  it("lat ±90 and lng ±180 exact accepted; just over rejected", () => {
    expect(parse({ p_lat: "90" }).lat).toBe(90);
    expect(parse({ p_lat: "-90" }).lat).toBe(-90);
    expect(parse({ p_lng: "180" }).lng).toBe(180);
    expect(parse({ p_lng: "-180" }).lng).toBe(-180);
    expect(parse({ p_lat: "90.000000000000" }).lat).toBe(90);
    bad({ p_lat: "90.000000000001" });
    bad({ p_lat: "-90.000000000001" });
    bad({ p_lng: "180.000000000001" });
    bad({ p_lng: "-180.000000000001" });
  });
  it("null island: both |x| < 0.01 rejected", () => {
    bad({ p_lat: "0.0099", p_lng: "0.0099" });
    bad({ p_lat: "-0.0099", p_lng: "-0.0099" });
    bad({ p_lat: "0", p_lng: "-0" });
  });
  it("null island boundary: 0.01 on either axis accepted", () => {
    expect(parse({ p_lat: "0.01", p_lng: "0.0099" }).lat).toBe(0.01);
    expect(parse({ p_lat: "0.0099", p_lng: "0.01" }).lng).toBe(0.01);
    expect(parse({ p_lat: "-0.01", p_lng: "-0.01" }).lat).toBe(-0.01);
  });
  it("equator or prime meridian alone is not null island", () => {
    parse({ p_lat: "0", p_lng: "77.59" });
    parse({ p_lat: "12.97", p_lng: "0" });
  });
});

describe("parseGeo timestamps", () => {
  it("+05:30 offset is equivalent to Z", () => {
    const g = parse({ p_taken_at: "2026-03-01T15:29:00+05:30", p_fix_at: "2026-03-01T15:28:30+05:30" });
    expect(g.takenAt.toISOString()).toBe("2026-03-01T09:59:00.000Z");
  });
  it("minute precision and up to 6 fractional digits accepted", () => {
    parse({ p_taken_at: "2026-03-01T09:59Z", p_fix_at: "2026-03-01T09:59Z" });
    parse({ p_taken_at: "2026-03-01T09:59:00.123456Z", p_fix_at: "2026-03-01T09:59:00.1Z" });
  });
  it("rejects missing timezone, bad offsets, separators, 7 fraction digits, whitespace", () => {
    for (const v of [
      "2026-03-01T09:59:00",
      "2026-03-01T09:59:00.000",
      "2026-03-01 09:59:00Z",
      "2026-03-01T09:59:00+0530",
      "2026-03-01T09:59:00+05",
      "2026-03-01T09:59:00 +05:30",
      "2026-03-01T09:59:00.1234567Z",
      "2026-03-01T09:59:00z",
      " 2026-03-01T09:59:00Z",
      "2026-03-01T09:59:00Z ",
      "2026-03-01",
      "1772359140000",
      "Sun, 01 Mar 2026 09:59:00 GMT",
    ]) {
      bad({ p_taken_at: v, p_fix_at: v });
    }
  });
  it("rejects leap second 23:59:60 and out-of-range fields", () => {
    bad({ p_taken_at: "2026-02-28T23:59:60Z", p_fix_at: "2026-02-28T23:59:60Z" }, 86400 * 2);
    bad({ p_taken_at: "2026-03-01T09:60:00Z" });
    bad({ p_taken_at: "2026-13-01T09:59:00Z" });
    bad({ p_taken_at: "2026-03-01T09:59:00+24:00" });
  });
  // DEFECT probe: V8 Date.parse rolls 2026-02-30 to 2026-03-02 instead of returning NaN.
  it("rejects impossible calendar dates (2026-02-29 in a non-leap year, 2026-02-30)", () => {
    const later = new Date("2026-03-02T10:00:00Z");
    for (const v of ["2026-02-30T09:59:00Z", "2026-02-29T09:59:00Z", "2026-04-31T09:59:00Z"]) {
      expect(() => parseGeo(fd({ p_taken_at: v, p_fix_at: v }), "p", later, 86400 * 60, 0), v).toThrow(UploadRejected);
    }
  });
  it("leap day 2028-02-29 is a real date and accepted", () => {
    const t = new Date("2028-02-29T10:00:00Z");
    const g = parseGeo(fd({ p_taken_at: "2028-02-29T09:59:00Z", p_fix_at: "2028-02-29T09:59:00Z" }), "p", t, 600, 0);
    expect(g.takenAt.toISOString()).toBe("2028-02-29T09:59:00.000Z");
  });
});

describe("parseGeo field names and prefixes", () => {
  it("each field missing is rejected", () => {
    for (const k of Object.keys(base)) bad({ [k]: null });
  });
  it("other prefix's fields are not read (photo vs photo_2)", () => {
    const f = fd({}, "photo_2");
    expect(() => parseGeo(f, "photo", now, 600, 0)).toThrow(UploadRejected);
    const g = parseGeo(f, "photo_2", now, 600, 0);
    expect(g.lat).toBe(12.97);
  });
  it("with two prefixes present each reads only its own values", () => {
    const f = fd({}, "photo");
    for (const [k, v] of fd({ p_lat: "28.61", p_lng: "77.20" }, "photo_2").entries()) f.set(k, v as string);
    expect(parseGeo(f, "photo", now, 600, 0).lat).toBe(12.97);
    expect(parseGeo(f, "photo_2", now, 600, 0).lat).toBe(28.61);
  });
  it("unprefixed or wrongly-cased keys do not satisfy the prefix", () => {
    const f = new FormData();
    for (const [k, v] of Object.entries(base)) f.set(k.replace(/^p_/, ""), v);
    expect(() => parseGeo(f, "p", now, 600, 0)).toThrow(UploadRejected);
    const g = new FormData();
    for (const [k, v] of Object.entries(base)) g.set(k.toUpperCase(), v);
    expect(() => parseGeo(g, "p", now, 600, 0)).toThrow(UploadRejected);
  });
  it("empty FormData rejected", () => {
    expect(() => parseGeo(new FormData(), "p", now, 600, 0)).toThrow(UploadRejected);
  });
});

describe("parseGeo errors leak nothing", () => {
  it("error carries only the 'geo' reason and never echoes input", () => {
    const evil = "<script>/etc/passwd</script>";
    let e: unknown;
    try {
      parse({ p_lat: evil });
    } catch (x) {
      e = x;
    }
    const r = e as UploadRejected;
    expect(r).toBeInstanceOf(UploadRejected);
    expect(r.reason).toBe("geo");
    expect(r.message).toBe("geo");
    expect((r as Error & { cause?: unknown }).cause).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain("script");
    for (const k of Object.keys(r)) expect(["reason", "name"]).toContain(k);
  });
});
