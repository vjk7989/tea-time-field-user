import { describe, expect, it, vi } from "vitest";
import sharp from "sharp";

vi.mock("server-only", () => ({}));

import { UploadRejected, checkAudio, clockSkew, sanitizeJpeg, storageName } from "@/lib/uploads";
import { istDate, istTime, istToday } from "@/lib/ist";

const MB5 = 5 * 1024 * 1024;
const REASONS = new Set(["empty", "too_large", "bad_image", "bad_audio", "bad_uid", "bad_ext", "clock", "geo"]);
const UID = "123e4567-e89b-42d3-a456-426614174000";

function noise(w: number, h: number, ch = 3): Buffer {
  const b = Buffer.alloc(w * h * ch);
  for (let i = 0; i < b.length; i++) b[i] = (i * 7919 + (i >> 3)) & 255;
  return b;
}
const solid = (w: number, h: number, rgb: [number, number, number] = [10, 120, 200]) =>
  sharp({ create: { width: w, height: h, channels: 3, background: { r: rgb[0], g: rgb[1], b: rgb[2] } } });
const jpeg = (w = 16, h = 16) => solid(w, h).jpeg().toBuffer();

async function caught(p: Promise<unknown> | (() => unknown)): Promise<unknown> {
  if (typeof p === "function") {
    try {
      p();
      return null;
    } catch (e) {
      return e;
    }
  }
  return p.then(
    () => null,
    (x: unknown) => x,
  );
}
async function rejects(p: Promise<unknown> | (() => unknown), reason: string) {
  const e = await caught(p);
  expect(e).toBeInstanceOf(UploadRejected);
  expect((e as UploadRejected).reason).toBe(reason);
}

/** Marker list up to SOS. */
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
function seg(marker: number, payload: Buffer): Buffer {
  const h = Buffer.from([0xff, marker, 0, 0]);
  h.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([h, payload]);
}
const afterSoi = (j: Buffer, ...parts: Buffer[]) => Buffer.concat([j.subarray(0, 2), ...parts, j.subarray(2)]);

/** Overwrites height/width in the first SOFn segment. */
function patchSof(j: Buffer, w: number, h: number): Buffer {
  const b = Buffer.from(j);
  let i = 2;
  while (i < b.length) {
    const m = b[i + 1]!;
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      b.writeUInt16BE(h, i + 5);
      b.writeUInt16BE(w, i + 7);
      return b;
    }
    i += 2 + b.readUInt16BE(i + 2);
  }
  throw new Error("no SOF");
}

const ALLOWED_OUT_MARKERS = new Set([0xe0, 0xdb, 0xc0, 0xc2, 0xc4, 0xdd, 0xda]);

describe("sanitizeJpeg: type confusion and polyglots (AC1)", () => {
  it("PNG/GIF/WebP/TIFF/AVIF bytes renamed .jpg are rejected by magic", async () => {
    const s = solid(8, 8);
    for (const b of [
      await s.clone().png().toBuffer(),
      await s.clone().gif().toBuffer(),
      await s.clone().webp().toBuffer(),
      await s.clone().tiff().toBuffer(),
    ]) {
      await rejects(sanitizeJpeg(b), "bad_image");
    }
  });

  it("HEIC (ftyp heic box) renamed .jpg is rejected", async () => {
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypheic"), Buffer.alloc(32)]);
    await rejects(sanitizeJpeg(heic), "bad_image");
  });

  it("plain SVG with script is rejected", async () => {
    await rejects(
      sanitizeJpeg(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')),
      "bad_image",
    );
  });

  it("JPEG magic followed by SVG/HTML (no real JPEG) is rejected", async () => {
    const head = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    await rejects(sanitizeJpeg(Buffer.concat([head, Buffer.from("<svg onload=alert(1)>")])), "bad_image");
  });

  it("valid JPEG + appended HTML/JS/zip: output is re-encoded and carries none of the trailer", async () => {
    const j = await jpeg(32, 32);
    const trailer = Buffer.concat([
      Buffer.from("<html><script>alert(document.cookie)</script></html>"),
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.from("payload.js"),
      Buffer.from([0x50, 0x4b, 0x05, 0x06]),
      Buffer.alloc(18),
    ]);
    const out = await sanitizeJpeg(Buffer.concat([j, trailer]));
    expect(out.includes(Buffer.from("<script"))).toBe(false);
    expect(out.includes(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(false);
    expect(out.includes(Buffer.from("payload.js"))).toBe(false);
    expect(out.subarray(-2)).toEqual(Buffer.from([0xff, 0xd9]));
  });

  it("HTML hidden in a COM segment is removed", async () => {
    const j = await jpeg();
    const out = await sanitizeJpeg(afterSoi(j, seg(0xfe, Buffer.from("<script>alert(1)</script>"))));
    expect(out.includes(Buffer.from("<script"))).toBe(false);
  });

  it("output is always a baseline JPEG with FF D8 FF and format jpeg", async () => {
    const prog = await solid(30, 20).jpeg({ progressive: true }).toBuffer();
    const out = await sanitizeJpeg(prog);
    expect([...out.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    expect((await sharp(out).metadata()).format).toBe("jpeg");
  });
});

describe("sanitizeJpeg: size limits (AC1)", () => {
  it("0 bytes -> empty", async () => {
    await rejects(sanitizeJpeg(Buffer.alloc(0)), "empty");
  });
  it("1, 2 and 3 bytes -> bad_image (no out-of-range read crash)", async () => {
    await rejects(sanitizeJpeg(Buffer.from([0xff])), "bad_image");
    await rejects(sanitizeJpeg(Buffer.from([0xff, 0xd8])), "bad_image");
    await rejects(sanitizeJpeg(Buffer.from([0xff, 0xd8, 0xff])), "bad_image");
  });
  it("exactly 5 MB is not too_large (valid JPEG padded after EOI is accepted)", async () => {
    const j = await jpeg();
    const buf = Buffer.concat([j, Buffer.alloc(MB5 - j.length)]);
    expect(buf.length).toBe(MB5);
    const out = await sanitizeJpeg(buf);
    expect(out.length).toBeLessThan(MB5);
  });
  it("5 MB + 1 byte -> too_large, before decoding", async () => {
    const j = await jpeg();
    const buf = Buffer.concat([j, Buffer.alloc(MB5 + 1 - j.length)]);
    await rejects(sanitizeJpeg(buf), "too_large");
  });
});

describe("sanitizeJpeg: dimensions and bombs (AC1)", () => {
  it("1680x1680 accepted; 1681 on either side rejected", async () => {
    const ok = await sanitizeJpeg(await solid(1680, 1680).jpeg().toBuffer());
    const m = await sharp(ok).metadata();
    expect([m.width, m.height]).toEqual([1680, 1680]);
    await rejects(sanitizeJpeg(await solid(1681, 8).jpeg().toBuffer()), "bad_image");
    await rejects(sanitizeJpeg(await solid(8, 1681).jpeg().toBuffer()), "bad_image");
  });

  it("tiny file declaring 50000x50000 is rejected fast", async () => {
    const bomb = patchSof(await jpeg(16, 16), 50000, 50000);
    expect(bomb.length).toBeLessThan(2000);
    const t = Date.now();
    await rejects(sanitizeJpeg(bomb), "bad_image");
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it("declared 65535x1 and 1x65535 rejected", async () => {
    await rejects(sanitizeJpeg(patchSof(await jpeg(16, 16), 65535, 1)), "bad_image");
    await rejects(sanitizeJpeg(patchSof(await jpeg(16, 16), 1, 65535)), "bad_image");
  });

  it("declared 0x0 rejected", async () => {
    await rejects(sanitizeJpeg(patchSof(await jpeg(16, 16), 0, 0)), "bad_image");
  });

  it("truncated JPEG (cut mid-scan, cut before SOS, EOI stripped) rejected", async () => {
    const full = await sharp(noise(400, 400), { raw: { width: 400, height: 400, channels: 3 } })
      .jpeg({ quality: 95 })
      .toBuffer();
    await rejects(sanitizeJpeg(full.subarray(0, Math.floor(full.length * 0.9))), "bad_image");
    const sos = full.indexOf(Buffer.from([0xff, 0xda]));
    await rejects(sanitizeJpeg(full.subarray(0, sos)), "bad_image");
    await rejects(sanitizeJpeg(full.subarray(0, full.length - 2)), "bad_image");
  });
});

describe("sanitizeJpeg: metadata stripping and colour (AC2)", () => {
  it("strips EXIF GPS, maker canary, XMP, ICC, COM, APP13, MPF thumbnail, APPn vendor blocks", async () => {
    const base = await solid(48, 48, [200, 30, 40])
      .withExif({
        IFD0: { Make: "MAKERCANARY", Model: "MODELCANARY", Copyright: "secret" },
        IFD3: { GPSLatitudeRef: "N", GPSLatitude: "12/1 58/1 0/1", GPSLongitudeRef: "E", GPSLongitude: "77/1 35/1 0/1" },
      })
      .withIccProfile("p3")
      .jpeg()
      .toBuffer();
    const thumb = await solid(8, 8).jpeg().toBuffer();
    const src = afterSoi(
      base,
      seg(0xe1, Buffer.concat([Buffer.from("http://ns.adobe.com/xap/1.0/\0"), Buffer.from("<x:xmpmeta>XMPCANARY</x:xmpmeta>")])),
      seg(0xed, Buffer.concat([Buffer.from("Photoshop 3.0\0"), Buffer.from("8BIM IPTCCANARY")])),
      seg(0xe2, Buffer.concat([Buffer.from("MPF\0"), thumb])),
      seg(0xef, Buffer.from("VENDORCANARY")),
      seg(0xfe, Buffer.from("COMCANARY")),
    );
    const before = await sharp(src).metadata();
    expect(before.exif).toBeDefined();
    expect(before.icc).toBeDefined();

    const out = await sanitizeJpeg(src);
    for (const m of segments(out)) expect(ALLOWED_OUT_MARKERS.has(m)).toBe(true);
    for (const c of ["MAKERCANARY", "MODELCANARY", "secret", "XMPCANARY", "IPTCCANARY", "VENDORCANARY", "COMCANARY", "Exif", "ICC_PROFILE", "MPF"]) {
      expect(out.includes(Buffer.from(c)), c).toBe(false);
    }
    // only one SOI: the embedded thumbnail is gone
    expect(out.indexOf(Buffer.from([0xff, 0xd8]), 2)).toBe(-1);
    const meta = await sharp(out).metadata();
    expect(meta.exif).toBeUndefined();
    expect(meta.icc).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(meta.iptc).toBeUndefined();
  });

  it("CMYK JPEG becomes 3-channel sRGB", async () => {
    const cmyk = await solid(32, 32, [0, 0, 255]).toColourspace("cmyk").jpeg().toBuffer();
    expect((await sharp(cmyk).metadata()).space).toBe("cmyk");
    const out = await sanitizeJpeg(cmyk);
    const m = await sharp(out).metadata();
    expect(m.space).toBe("srgb");
    expect(m.channels).toBe(3);
    const { data } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
    const p = (16 * 32 + 16) * 3;
    expect(data[p + 2]!).toBeGreaterThan(data[p]! + 60); // still blue-ish
  });

  it("greyscale JPEG accepted and output is JPEG", async () => {
    const g = await solid(20, 20).greyscale().jpeg().toBuffer();
    expect((await sharp(await sanitizeJpeg(g)).metadata()).format).toBe("jpeg");
  });

  it("EXIF orientation 6 is baked into pixels and the tag removed", async () => {
    // 20x10: left half red, right half blue
    const w = 20,
      h = 10;
    const px = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 3;
        if (x < w / 2) px[i] = 255;
        else px[i + 2] = 255;
      }
    const src = await sharp(px, { raw: { width: w, height: h, channels: 3 } })
      .withMetadata({ orientation: 6 })
      .jpeg({ quality: 95 })
      .toBuffer();
    expect((await sharp(src).metadata()).orientation).toBe(6);
    const out = await sanitizeJpeg(src);
    const m = await sharp(out).metadata();
    expect([m.width, m.height]).toEqual([10, 20]);
    expect(m.orientation).toBeUndefined();
    const { data } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
    const top = (2 * 10 + 5) * 3;
    const bottom = (17 * 10 + 5) * 3;
    expect(data[top]!).toBeGreaterThan(200); // red on top
    expect(data[bottom + 2]!).toBeGreaterThan(200); // blue at bottom
  });
});

describe("UploadRejected: no internals leak", () => {
  it("sharp failures surface only the reason key", async () => {
    const full = await sharp(noise(200, 200), { raw: { width: 200, height: 200, channels: 3 } }).jpeg().toBuffer();
    const inputs = [full.subarray(0, 300), patchSof(await jpeg(), 50000, 50000), Buffer.from([0xff, 0xd8, 0xff, 0, 1, 2])];
    for (const b of inputs) {
      const e = (await caught(sanitizeJpeg(b))) as UploadRejected;
      expect(e).toBeInstanceOf(UploadRejected);
      expect(REASONS.has(e.reason)).toBe(true);
      expect(e.message).toBe(e.reason);
      expect((e as Error & { cause?: unknown }).cause).toBeUndefined();
      const json = JSON.stringify(e);
      expect(json).not.toMatch(/vips|sharp|jpeg|\\\\|\/|stack|at /i);
      expect(Object.keys(e).sort()).toEqual(expect.arrayContaining(["reason"]));
      for (const k of Object.keys(e)) expect(["reason", "name"]).toContain(k);
    }
  });
});

describe("checkAudio (AC3)", () => {
  const webm = (n: number) => {
    const b = Buffer.alloc(n);
    b.set([0x1a, 0x45, 0xdf, 0xa3]);
    return b;
  };
  const mp4 = (brand = "M4A ", n = 32) => {
    const b = Buffer.alloc(n);
    b.write("ftyp" + brand, 4, "latin1");
    return b;
  };

  it("0 bytes -> empty", () => rejects(() => checkAudio(Buffer.alloc(0)), "empty"));
  it("1..3 bytes of webm magic -> bad_audio", async () => {
    await rejects(() => checkAudio(Buffer.from([0x1a])), "bad_audio");
    await rejects(() => checkAudio(Buffer.from([0x1a, 0x45, 0xdf])), "bad_audio");
  });
  it("exactly 4 bytes of EBML magic -> webm", () => {
    expect(checkAudio(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))).toEqual({ contentType: "audio/webm", ext: "webm" });
  });
  it("ftyp without a full major brand -> bad_audio; 12 bytes ftyp + allowed brand -> mp4", async () => {
    await rejects(() => checkAudio(Buffer.from("\0\0\0\0fty", "latin1")), "bad_audio");
    await rejects(() => checkAudio(Buffer.from("\0\0\0\0ftyp", "latin1")), "bad_audio");
    await rejects(() => checkAudio(Buffer.from("\0\0\0\0ftypM4A", "latin1")), "bad_audio");
    expect(checkAudio(Buffer.from("\0\0\0\0ftypM4A ", "latin1")).ext).toBe("m4a");
  });
  it("exactly 5 MB accepted, 5 MB + 1 too_large (both containers)", async () => {
    expect(checkAudio(webm(MB5)).ext).toBe("webm");
    expect(checkAudio(mp4("M4A ", MB5)).ext).toBe("m4a");
    await rejects(() => checkAudio(webm(MB5 + 1)), "too_large");
    await rejects(() => checkAudio(mp4("M4A ", MB5 + 1)), "too_large");
  });
  it("mislabelled audio: mp3/ogg/wav/flac/jpeg/html rejected", async () => {
    for (const b of [
      Buffer.from("ID3\x04\0\0\0\0\0\0", "latin1"),
      Buffer.from([0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0]),
      Buffer.from("OggS\0\x02\0\0\0\0", "latin1"),
      Buffer.from("RIFF\0\0\0\0WAVEfmt ", "latin1"),
      Buffer.from("fLaC\0\0\0\x22", "latin1"),
      await jpeg(),
      Buffer.from("<html><script>alert(1)</script></html>"),
    ]) {
      await rejects(() => checkAudio(b), "bad_audio");
    }
  });
  it("ftyp at the wrong offset rejected", async () => {
    await rejects(() => checkAudio(Buffer.from("ftypM4A \0\0\0\0", "latin1")), "bad_audio");
    await rejects(() => checkAudio(Buffer.from("\0\0\0\0\0ftypM4A ", "latin1")), "bad_audio");
  });
  it("EBML magic not at offset 0 rejected", async () => {
    await rejects(() => checkAudio(Buffer.concat([Buffer.from([0]), webm(8)])), "bad_audio");
  });
  it("content type is fixed by magic, never echoes anything from the payload", () => {
    const r = checkAudio(Buffer.concat([webm(4), Buffer.from("Content-Type: text/html")]));
    expect(r).toEqual({ contentType: "audio/webm", ext: "webm" });
  });
  it("each allow-listed ftyp major brand is accepted as audio/mp4", () => {
    for (const b of ["M4A ", "mp42", "mp41", "isom", "iso5", "iso6", "dash"]) {
      expect(checkAudio(mp4(b)), b).toEqual({ contentType: "audio/mp4", ext: "m4a" });
    }
  });
  it("non-audio ftyp brands (heic, heix, mif1, qt, avif, 3gp4, M4V, lowercase m4a) -> bad_audio", async () => {
    for (const b of ["heic", "heix", "mif1", "qt  ", "avif", "3gp4", "M4V ", "m4a ", "M4A\0", "    "]) {
      await rejects(() => checkAudio(mp4(b)), "bad_audio");
    }
  });
});

describe("storageName (AC4, §2.10)", () => {
  it("rejects traversal and encoded uids", async () => {
    for (const u of [
      "",
      "../",
      "..",
      "%2e%2e",
      "%2e%2e%2f",
      "..\\..\\x",
      `../${UID}`,
      `${UID}/..`,
      `${UID}\n`,
      `\n${UID}`,
      ` ${UID}`,
      `${UID} `,
      `{${UID}}`,
      UID.replace(/-/g, ""),
      `urn:uuid:${UID}`,
      UID.slice(0, -1) + "g",
      UID + "0",
    ]) {
      await rejects(() => storageName(u, "jpg"), "bad_uid");
    }
  });

  it("rejects non-string uid at runtime", async () => {
    await rejects(() => storageName(undefined as unknown as string, "jpg"), "bad_uid");
    await rejects(() => storageName(null as unknown as string, "jpg"), "bad_uid");
  });

  // auth.uid()::text is lowercase; the first folder must equal it exactly.
  it("uppercase or mixed-case uid -> bad_uid", async () => {
    await rejects(() => storageName(UID.toUpperCase(), "jpg"), "bad_uid");
    await rejects(() => storageName(UID.replace("e", "E"), "jpg"), "bad_uid");
  });

  it("ext allow-list is exact", async () => {
    for (const e of ["", "JPG", "jpeg", ".jpg", "jpg ", " jpg", "jpg\n", "jpg/../x", "png", "mp4", "m4a.php", "WEBM", "svg", "html"]) {
      await rejects(() => storageName(UID, e), "bad_ext");
    }
    for (const e of ["jpg", "webm", "m4a"]) expect(storageName(UID, e).endsWith(`.${e}`)).toBe(true);
  });

  it("uid is checked before ext", async () => {
    await rejects(() => storageName("../", "php"), "bad_uid");
  });

  it("date folder is IST: 18:29:59.999Z same day, 18:30:00Z next day", () => {
    expect(storageName(UID, "jpg", new Date("2026-03-01T18:29:59.999Z")).split("/")[1]).toBe("2026-03-01");
    expect(storageName(UID, "jpg", new Date("2026-03-01T18:30:00.000Z")).split("/")[1]).toBe("2026-03-02");
  });

  it("shape is exactly uid/YYYY-MM-DD/<v4 uuid>.ext and has no client-supplied part", () => {
    const n = storageName(UID, "webm", new Date("2026-06-15T06:00:00Z"));
    expect(n).toMatch(
      new RegExp(`^${UID}/2026-06-15/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.webm$`),
    );
    expect(n.split("/")).toHaveLength(3);
    expect(storageName.length).toBeLessThanOrEqual(3); // (uid, ext, now?) — no filename parameter
  });

  it("1000 names at the same instant are unique", () => {
    const now = new Date("2026-03-01T10:00:00Z");
    const set = new Set(Array.from({ length: 1000 }, () => storageName(UID, "jpg", now)));
    expect(set.size).toBe(1000);
  });
});

describe("clockSkew edges (§2.9)", () => {
  const server = new Date("2026-03-01T10:00:00.000Z");
  const at = (ms: number) => new Date(server.getTime() - ms).toISOString();

  it("exactly 60 s either way -> 0; 61 s -> corrected", () => {
    expect(clockSkew(at(60_000), server)).toBe(0);
    expect(clockSkew(at(-60_000), server)).toBe(0);
    expect(clockSkew(at(61_000), server)).toBe(61_000);
    expect(clockSkew(at(-61_000), server)).toBe(-61_000);
    expect(clockSkew(at(60_001), server)).toBe(60_001);
  });

  it("exactly 12 h accepted; 12 h + 1 ms rejected (both directions)", async () => {
    const h12 = 12 * 3600_000;
    expect(clockSkew(at(h12), server)).toBe(h12);
    expect(clockSkew(at(-h12), server)).toBe(-h12);
    await rejects(() => clockSkew(at(h12 + 1), server), "clock");
    await rejects(() => clockSkew(at(-h12 - 1), server), "clock");
  });

  it("accepts +05:30 offset equal to UTC", () => {
    expect(clockSkew("2026-03-01T15:30:00+05:30", server)).toBe(0);
    expect(clockSkew("2026-03-01T15:27:00+05:30", server)).toBe(180_000);
  });

  it("rejects malformed and non-string inputs", async () => {
    for (const v of [
      "",
      "2026-03-01T10:00:00",
      "2026-03-01 10:00:00Z",
      "2026-03-01T10:00:00+0530",
      "2026-03-01T10:00:00z",
      "2026-03-01T10:00:00.1234567Z",
      "1772359200000",
      "2026-03-01T10:00:00Z\n",
      " 2026-03-01T10:00:00Z",
      "2026-12-31T23:59:60Z",
      "2026-13-01T10:00:00Z",
    ]) {
      await rejects(() => clockSkew(v, server), "clock");
    }
    await rejects(() => clockSkew(1772359200000 as unknown as string, server), "clock");
    await rejects(() => clockSkew(null as unknown as string, server), "clock");
  });

  // DEFECT probe: V8 Date.parse rolls 2026-02-30 over to 2026-03-02 instead of NaN.
  it("rejects impossible calendar dates (2026-02-30, 2026-02-31)", async () => {
    const s = new Date("2026-03-02T10:00:00Z");
    await rejects(() => clockSkew("2026-02-30T10:00:00Z", s), "clock");
    await rejects(() => clockSkew("2026-02-31T10:00:00Z", s), "clock");
  });
});

describe("ist helpers vs UTC crossings", () => {
  it("18:29:59.999Z / 18:30:00Z boundary", () => {
    expect(istDate(new Date("2026-03-01T18:29:59.999Z"))).toBe("2026-03-01");
    expect(istTime(new Date("2026-03-01T18:29:59.999Z"))).toBe("23:59");
    expect(istDate(new Date("2026-03-01T18:30:00Z"))).toBe("2026-03-02");
    expect(istTime(new Date("2026-03-01T18:30:00Z"))).toBe("00:00");
  });
  it("UTC midnight is 05:30 IST the same date; 23:59Z is 05:29 next date", () => {
    expect(istDate(new Date("2026-03-01T00:00:00Z"))).toBe("2026-03-01");
    expect(istTime(new Date("2026-03-01T00:00:00Z"))).toBe("05:30");
    expect(istDate(new Date("2026-03-01T23:59:00Z"))).toBe("2026-03-02");
    expect(istTime(new Date("2026-03-01T23:59:00Z"))).toBe("05:29");
  });
  it("leap day and year end", () => {
    expect(istDate(new Date("2028-02-28T18:30:00Z"))).toBe("2028-02-29");
    expect(istDate(new Date("2028-02-29T18:30:00Z"))).toBe("2028-03-01");
    expect(istDate(new Date("2027-02-28T18:30:00Z"))).toBe("2027-03-01");
    expect(istDate(new Date("2026-12-31T18:30:00Z"))).toBe("2027-01-01");
    expect(istToday(new Date("2026-12-31T18:29:59Z"))).toBe("2026-12-31");
  });
  it("invalid Date -> UploadRejected('clock') from istDate, istTime, istToday and storageName", async () => {
    const nan = new Date(NaN);
    await rejects(() => istDate(nan), "clock");
    await rejects(() => istTime(nan), "clock");
    await rejects(() => istToday(nan), "clock");
    await rejects(() => storageName(UID, "jpg", nan), "clock");
  });
  it("istToday defaults to now", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-10T19:00:00Z"));
    try {
      expect(istToday()).toBe("2026-07-11");
    } finally {
      vi.useRealTimers();
    }
  });
  it("no DST: same offset in January and July", () => {
    expect(istTime(new Date("2026-01-15T12:00:00Z"))).toBe("17:30");
    expect(istTime(new Date("2026-07-15T12:00:00Z"))).toBe("17:30");
  });
});
