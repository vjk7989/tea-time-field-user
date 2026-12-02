import { describe, expect, it, vi } from "vitest";
import sharp from "sharp";

vi.mock("server-only", () => ({}));

import { UploadRejected, checkAudio, clockSkew, sanitizeJpeg, storageName } from "@/lib/uploads";
import { istDate, istTime, istToday } from "@/lib/ist";

const raw = (w: number, h: number, channels: 3 | 4 = 3) => ({
  raw: { width: w, height: h, channels },
});
function noise(w: number, h: number, ch = 3): Buffer {
  const b = Buffer.alloc(w * h * ch);
  for (let i = 0; i < b.length; i++) b[i] = (i * 7919 + (i >> 3)) & 255;
  return b;
}
const solid = (w: number, h: number, rgb: [number, number, number]) =>
  sharp({ create: { width: w, height: h, channels: 3, background: { r: rgb[0], g: rgb[1], b: rgb[2] } } });

async function rejects(p: Promise<unknown>, reason?: string) {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(UploadRejected);
  if (reason) expect((e as UploadRejected).reason).toBe(reason);
}

function segments(buf: Buffer): number[] {
  const out: number[] = [];
  let i = 2;
  while (i < buf.length && buf[i] === 0xff) {
    const m = buf[i + 1]!;
    out.push(m);
    if (m === 0xda) break;
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return out;
}

describe("sanitizeJpeg", () => {
  it("rejects PNG, GIF, empty, html-after-jpeg-header, svg-after-header", async () => {
    await rejects(sanitizeJpeg(await solid(10, 10, [1, 2, 3]).png().toBuffer()), "bad_image");
    await rejects(sanitizeJpeg(await solid(10, 10, [1, 2, 3]).gif().toBuffer()), "bad_image");
    await rejects(sanitizeJpeg(Buffer.alloc(0)), "empty");
    const head = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    await rejects(sanitizeJpeg(Buffer.concat([head, Buffer.from("<html><script>alert(1)</script></html>")])));
    await rejects(sanitizeJpeg(Buffer.concat([head, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')])));
  });

  it("rejects over 5 MB", async () => {
    const big = Buffer.alloc(5 * 1024 * 1024 + 1);
    big.set([0xff, 0xd8, 0xff]);
    await rejects(sanitizeJpeg(big), "too_large");
  });

  it("rejects decompression bombs and sides over 1680", async () => {
    const bomb = await sharp({ create: { width: 3000, height: 3000, channels: 3, background: "#fff" } })
      .jpeg()
      .toBuffer();
    await rejects(sanitizeJpeg(bomb));
    const wide = await solid(1681, 10, [9, 9, 9]).jpeg().toBuffer();
    await rejects(sanitizeJpeg(wide));
    const ok = await solid(1680, 10, [9, 9, 9]).jpeg().toBuffer();
    expect((await sharp(await sanitizeJpeg(ok)).metadata()).width).toBe(1680);
  });

  it("rejects truncated", async () => {
    const full = await sharp(noise(800, 800), raw(800, 800)).jpeg({ quality: 95 }).toBuffer();
    await rejects(sanitizeJpeg(full.subarray(0, Math.floor(full.length / 2))));
  });

  it("strips EXIF/GPS/ICC/COM and keeps pixels", async () => {
    const base = await solid(64, 64, [200, 30, 40])
      .withExif({ IFD0: { Copyright: "secret" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "12/1 30/1 0/1" } })
      .withIccProfile("srgb")
      .jpeg()
      .toBuffer();
    const com = Buffer.from([0xff, 0xfe, 0x00, 0x08, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x21]);
    const src = Buffer.concat([base.subarray(0, 2), com, base.subarray(2)]);
    const srcSegs = segments(src);
    expect(srcSegs).toContain(0xe1);
    expect(srcSegs).toContain(0xe2);
    expect(srcSegs).toContain(0xfe);
    const out = await sanitizeJpeg(src);
    const segs = segments(out);
    expect(segs).not.toContain(0xe1);
    expect(segs).not.toContain(0xe2);
    expect(segs).not.toContain(0xfe);
    expect(out.includes(Buffer.from("secret"))).toBe(false);
    const meta = await sharp(out).metadata();
    expect(meta.exif).toBeUndefined();
    expect(meta.icc).toBeUndefined();
    const { data } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
    const mid = (32 * 64 + 32) * 3;
    expect(Math.abs(data[mid]! - 200)).toBeLessThan(12);
    expect(Math.abs(data[mid + 1]! - 30)).toBeLessThan(12);
    expect(Math.abs(data[mid + 2]! - 40)).toBeLessThan(12);
  });

  it("accepts CMYK and progressive inputs", async () => {
    const cmyk = await sharp(noise(32, 32, 4), raw(32, 32, 4)).toColourspace("cmyk").jpeg().toBuffer();
    expect((await sharp(await sanitizeJpeg(cmyk)).metadata()).format).toBe("jpeg");
    const prog = await solid(40, 40, [5, 100, 5]).jpeg({ progressive: true }).toBuffer();
    expect((await sharp(await sanitizeJpeg(prog)).metadata()).format).toBe("jpeg");
  });
});

describe("checkAudio", () => {
  it("detects by magic bytes only", () => {
    expect(checkAudio(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(16)]))).toEqual({
      contentType: "audio/webm",
      ext: "webm",
    });
    expect(checkAudio(Buffer.concat([Buffer.alloc(4), Buffer.from("ftypM4A "), Buffer.alloc(8)]))).toEqual({
      contentType: "audio/mp4",
      ext: "m4a",
    });
  });
  it("rejects wrong magic, empty, over 5 MB", () => {
    expect(() => checkAudio(Buffer.from("RIFFxxxxWAVE"))).toThrow(UploadRejected);
    expect(() => checkAudio(Buffer.alloc(0))).toThrow(UploadRejected);
    const big = Buffer.alloc(5 * 1024 * 1024 + 1);
    big.set([0x1a, 0x45, 0xdf, 0xa3]);
    expect(() => checkAudio(big)).toThrow(UploadRejected);
  });
});

describe("storageName", () => {
  const uid = "123e4567-e89b-42d3-a456-426614174000";
  it("builds uid/IST-date/uuid.ext and never collides", () => {
    const now = new Date("2026-03-01T20:00:00Z"); // 01:30 IST next day
    const a = storageName(uid, "jpg", now);
    expect(a).toMatch(new RegExp(`^${uid}/2026-03-02/[0-9a-f-]{36}\\.jpg$`));
    expect(storageName(uid, "jpg", now)).not.toBe(a);
  });
  it("rejects non-uuid uid and odd ext", () => {
    expect(() => storageName("../x", "jpg")).toThrow(UploadRejected);
    expect(() => storageName(uid, "php")).toThrow(UploadRejected);
  });
});

describe("clockSkew", () => {
  const server = new Date("2026-03-01T10:00:00Z");
  it("0 within 60 s, corrected beyond, rejects > 12 h", () => {
    expect(clockSkew("2026-03-01T09:59:30Z", server)).toBe(0);
    expect(clockSkew("2026-03-01T09:57:00Z", server)).toBe(180_000);
    expect(clockSkew("2026-03-01T10:03:00Z", server)).toBe(-180_000);
    expect(() => clockSkew("2026-02-28T20:59:00Z", server)).toThrow(UploadRejected);
    expect(() => clockSkew("2026-03-01T10:00:00", server)).toThrow(UploadRejected);
    expect(() => clockSkew("garbage", server)).toThrow(UploadRejected);
  });
});

describe("ist", () => {
  it("uses +05:30", () => {
    const d = new Date("2026-03-01T20:00:00Z");
    expect(istDate(d)).toBe("2026-03-02");
    expect(istTime(d)).toBe("01:30");
    expect(istToday(d)).toBe("2026-03-02");
  });
});
