import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {

  decryptPhone,
  encryptPhone,
  normalizePhone,
  phoneHash,
} from "@/lib/crypto";
import { TEST_KEYS, VECTOR_HASH, VECTOR_PHONE, VECTOR_TOKEN } from "./crypto-vectors";

describe("normalizePhone", () => {
  it.each(["+91 98450 12345", "098450-12345", "919845012345", "9845012345"])("%s", (r) => {
    expect(normalizePhone(r)).toBe("9845012345");
  });
  it.each([
    "12345",
    "5845012345",
    "98450123456",
    "٩٨٤٥٠١٢٣٤٥",
    "９８４５０１２３４５",
    "",
    "9".repeat(65),
    "98450 12345".padEnd(65, " "),
  ])("rejects %s", (r) => {
    expect(normalizePhone(r)).toBeNull();
  });
  it("rejects non-strings", () => {
    for (const v of [null, undefined, 9845012345, {}, []]) expect(normalizePhone(v)).toBeNull();
  });
});

describe("encrypt/decrypt", () => {
  const k = TEST_KEYS.data;
  it("format, randomness, round trip", () => {
    const a = encryptPhone(VECTOR_PHONE, k);
    const b = encryptPhone(VECTOR_PHONE, k);
    expect(a).toMatch(/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/);
    expect(a).not.toBe(b);
    expect(decryptPhone(a, k)).toBe(VECTOR_PHONE);
    expect(decryptPhone(b, k)).toBe(VECTOR_PHONE);
  });
  it("returns null on any failure", () => {
    const t = encryptPhone(VECTOR_PHONE, k);
    const [v = "", iv = "", ct = ""] = t.split(".");
    const buf = Buffer.from(ct, "base64url");
    buf[0] = (buf[0] ?? 0) ^ 1;
    expect(decryptPhone(`${v}.${iv}.${buf.toString("base64url")}`, k)).toBeNull();
    expect(decryptPhone(t, TEST_KEYS.hash)).toBeNull();
    expect(decryptPhone(`v2.${iv}.${ct}`, k)).toBeNull();
    expect(decryptPhone(`v1.${iv}`, k)).toBeNull();
    expect(decryptPhone("", k)).toBeNull();
    expect(decryptPhone(`v1.${iv}.`, k)).toBeNull();
    expect(decryptPhone(t, Buffer.alloc(5))).toBeNull();
  });
  it("fixed vector decrypts", () => {
    expect(decryptPhone(VECTOR_TOKEN, k)).toBe(VECTOR_PHONE);
  });
});

describe("phoneHash", () => {
  it("deterministic, 64 hex, per key", () => {
    const h = phoneHash(VECTOR_PHONE, TEST_KEYS.hash);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(phoneHash(VECTOR_PHONE, TEST_KEYS.hash)).toBe(h);
    expect(phoneHash(VECTOR_PHONE, TEST_KEYS.data)).not.toBe(h);
    expect(h).toBe(VECTOR_HASH);
  });
});
