// T2.7 edge cases: lib/crypto.ts (§2.8 phone crypto, §2.1 key sizes).
// Vectors are declared here on purpose: per the orchestrator decision, TEST_KEYS and
// VECTOR_* belong in tests/crypto-vectors.ts, never in the production module. The
// "module surface" block fails while lib/crypto.ts still exports them.
// Note: the brief's "22-char iv" is a plan typo; a 12-byte IV is 16 base64url chars.
import { createCipheriv, createHash, createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import * as cryptoModule from "@/lib/crypto";
import { decryptPhone, encryptPhone, normalizePhone, phoneHash } from "@/lib/crypto";

const root = path.resolve(__dirname, "..");
const source = readFileSync(path.join(root, "lib/crypto.ts"), "utf8");

// Independent copies of the T2.7 vectors (§2.8). Test-only keys; not secrets.
const KEYS = { data: Buffer.alloc(32, 0x11), hash: Buffer.alloc(32, 0x22) };
const PHONE = "9845012345";
const V_TOKEN = "v1.MzMzMzMzMzMzMzMz.vbtmc_qjRx-GjYOMXvGYzUHzkGwF5E5Uwfo";
const V_HASH = "dbc6283f075eb0d009848b18541757ccb067cbba239eb3b180bfbdb06b7267c7";

const B64URL = /^[A-Za-z0-9_-]+$/;
const TOKEN_RE = /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/;

const parts = (tok: string) => {
  const [v = "", iv = "", ct = ""] = tok.split(".");
  return { v, iv, ct };
};
// Key whose bytes are all distinct, so a leak in any encoding is detectable.
const distinctKey = (n: number) => {
  const key = Buffer.alloc(n);
  for (let i = 0; i < n; i++) key[i] = (0xa0 + i) & 0xff;
  return key;
};
const thrown = (fn: () => unknown): Error => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(Error);
    return e as Error;
  }
  throw new Error("expected a throw");
};
const expectNoLeak = (err: Error, key: Buffer, phone: unknown) => {
  const msg = `${err.message} ${String(err.stack ?? "")}`;
  if (key.length > 0) {
    for (const enc of ["hex", "base64", "base64url"] as const) expect(msg).not.toContain(key.toString(enc));
  }
  const digits = typeof phone === "string" ? phone.replace(/\D/g, "") : "";
  if (digits.length >= 4) expect(msg).not.toContain(digits);
  if (typeof phone === "string" && phone.trim().length > 0) expect(err.message).not.toContain(phone);
  expect(msg).not.toContain(PHONE);
};
// Inputs that encryptPhone and phoneHash must refuse (only ^[6-9][0-9]{9}$ is allowed).
const BAD_PHONES: [unknown, string][] = [
  ["", "empty"],
  [" ", "space"],
  ["+91 98450 12345", "+91 formatted"],
  ["+919845012345", "+91 compact"],
  ["098450-12345", "leading 0 with dash"],
  ["09845012345", "leading 0"],
  ["919845012345", "12 digits with 91"],
  ["98450 12345", "internal space"],
  [" 9845012345", "leading space"],
  ["9845012345\n", "trailing newline"],
  ["984501234", "9 digits"],
  ["98450123456", "11 digits"],
  ["5845012345", "leading 5"],
  ["0845012345", "leading 0, 10 digits"],
  ["٩٨٤٥٠١٢٣٤٥", "Arabic-Indic digits"],
  ["९८४५०१२३४५", "Devanagari digits"],
  ["９８４５０１２３４５", "full-width digits"],
  ["98450a2345", "letter"],
  [null, "null"],
  [undefined, "undefined"],
  [9845012345, "number"],
  [{ toString: () => "9845012345" }, "object with toString"],
  [["9845012345"], "array"],
];

const flip = (b64: string, i: number, mask = 0x01) => {
  const buf = Buffer.from(b64, "base64url");
  buf[i] = (buf[i] ?? 0) ^ mask;
  return buf.toString("base64url");
};

describe("module surface (orchestrator decision: vectors live in tests/crypto-vectors.ts)", () => {
  it("lib/crypto.ts exports exactly the four §2.8 functions", () => {
    expect(Object.keys(cryptoModule).sort()).toEqual([
      "decryptPhone",
      "encryptPhone",
      "normalizePhone",
      "phoneHash",
    ]);
  });
  it.each(["TEST_KEYS", "VECTOR_PHONE", "VECTOR_TOKEN", "VECTOR_HASH"])(
    "lib/crypto.ts does not export or declare %s",
    (name) => {
      expect(name in cryptoModule).toBe(false);
      expect(source).not.toMatch(new RegExp(`\\b${name}\\b`));
    },
  );
  it("lib/crypto.ts holds no fixed key material (Buffer.alloc / literal vector strings)", () => {
    expect(source).not.toMatch(/Buffer\.alloc\(/);
    expect(source).not.toContain(V_TOKEN);
    expect(source).not.toContain(V_HASH);
  });
  it("tests/crypto-vectors.ts exists and holds the same vectors", async () => {
    const file = path.join(root, "tests/crypto-vectors.ts");
    expect(existsSync(file)).toBe(true);
    const vectors = (await import(/* @vite-ignore */ file)) as Record<string, unknown>;
    expect(vectors.VECTOR_PHONE).toBe(PHONE);
    expect(vectors.VECTOR_TOKEN).toBe(V_TOKEN);
    expect(vectors.VECTOR_HASH).toBe(V_HASH);
    const keys = vectors.TEST_KEYS as { data: Buffer; hash: Buffer };
    expect(Buffer.compare(keys.data, KEYS.data)).toBe(0);
    expect(Buffer.compare(keys.hash, KEYS.hash)).toBe(0);
  });
});

describe("module hygiene", () => {
  it('has import "server-only" as its first statement', () => {
    const firstCode = source
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith("//"));
    expect(firstCode).toMatch(/^import\s+["']server-only["'];?$/);
  });
  it("has no console usage", () => {
    expect(source).not.toMatch(/\bconsole\s*[.[]/);
  });
  it("reads no environment (process.env / import.meta.env / env())", () => {
    expect(source).not.toMatch(/process\s*\.\s*env/);
    expect(source).not.toMatch(/import\.meta\.env/);
    expect(source).not.toMatch(/from\s+["'](@\/lib\/env|\.\/env)["']/);
  });
});

describe("normalizePhone: accepted forms → 10 digits", () => {
  it.each([
    ["9845012345", "bare 10 digits"],
    ["+919845012345", "+91 no spaces"],
    ["+91 98450 12345", "+91 with spaces"],
    ["+91-98450-12345", "+91 with dashes"],
    ["+91 - 98450 - 12345", "mixed spaces and dashes"],
    ["919845012345", "12 digits with leading 91"],
    ["91 98450 12345", "91 with spaces"],
    ["09845012345", "leading 0"],
    ["098450-12345", "leading 0 with dash"],
    ["  9845012345  ", "surrounding spaces"],
    ["98450\t12345", "tab"],
    ["6000000000", "lowest first digit 6"],
    ["9999999999", "highest"],
    ["7845012345", "first digit 7"],
    ["8845012345", "first digit 8"],
    ["9198450123", "10 digits starting 91 are kept as-is"],
  ])("%s (%s)", (raw, _label) => {
    const out = normalizePhone(raw);
    expect(out).toMatch(/^[6-9]\d{9}$/);
    if (raw.replace(/[\s-]/g, "").endsWith("9845012345")) expect(out).toBe("9845012345");
  });
  it("10-digit number that begins with 91 is not stripped", () => {
    expect(normalizePhone("9198450123")).toBe("9198450123");
  });
  it("input of exactly 64 chars is accepted (length boundary)", () => {
    const raw = "9845012345".padEnd(64, " ");
    expect(raw).toHaveLength(64);
    expect(normalizePhone(raw)).toBe("9845012345");
  });
});

describe("normalizePhone: rejections → null", () => {
  it.each([
    ["٩٨٤٥٠١٢٣٤٥", "Arabic-Indic digits"],
    ["۹۸۴۵۰۱۲۳۴۵", "Extended Arabic-Indic (Persian) digits"],
    ["९८४५०१२३४५", "Devanagari digits"],
    ["９８４５０１２３４５", "full-width digits"],
    ["+91 ९८४५०१२३४५", "+91 then Devanagari"],
    ["984501234", "9 digits"],
    ["98450123456", "11 digits"],
    ["+91984501234", "+91 then 9 digits"],
    ["+9198450123456", "+91 then 11 digits"],
    ["0984501234", "leading 0 then 9 digits"],
    ["0000000000", "starts with 0 after normalisation"],
    ["1845012345", "starts with 1"],
    ["2845012345", "starts with 2"],
    ["3845012345", "starts with 3"],
    ["4845012345", "starts with 4"],
    ["5845012345", "starts with 5"],
    ["+91 5845012345", "+91 then leading 5"],
    ["915845012345", "91 then leading 5"],
    ["05845012345", "0 then leading 5"],
    ["98450a2345", "letter inside"],
    ["abcdefghij", "all letters"],
    ["9845O12345", "letter O for zero"],
    ["98450+12345", "internal +"],
    ["+91+9845012345", "double +91"],
    ["9845012345+", "trailing +"],
    ["+9845012345", "+ without country code"],
    ["+1 9845012345", "foreign country code"],
    ["(984) 501-2345", "parentheses"],
    ["9845.012345", "dot separator"],
    ["98450_12345", "underscore"],
    ["9845012345\u0000", "NUL byte"],
    ["", "empty"],
    [" ", "single space"],
    ["          ", "whitespace-only"],
    ["\t\n\r", "control whitespace only"],
    ["----------", "dashes only"],
    ["+91", "country code only"],
    ["9".repeat(65), "65 digits"],
    ["9845012345".padEnd(65, " "), "valid phone padded to 65 chars"],
    ["9845012345".padEnd(1000, " "), "valid phone padded to 1000 chars"],
  ])("%j (%s)", (raw, _label) => {
    expect(normalizePhone(raw)).toBeNull();
  });
  it.each([
    [null, "null"],
    [undefined, "undefined"],
    [9845012345, "number"],
    [9845012345n, "bigint"],
    [{}, "empty object"],
    [{ toString: () => "9845012345" }, "object with toString"],
    [["9845012345"], "array of a valid phone"],
    [new String("9845012345"), "String wrapper object"],
    [true, "boolean"],
    [Symbol("9845012345"), "symbol"],
  ])("non-string %s → null without throwing", (raw, _label) => {
    expect(() => normalizePhone(raw)).not.toThrow();
    expect(normalizePhone(raw)).toBeNull();
  });
});

describe("encryptPhone", () => {
  it("1000 encryptions of the same phone give 1000 distinct tokens and IVs", () => {
    const toks = new Set<string>();
    const ivs = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const t = encryptPhone(PHONE, KEYS.data);
      toks.add(t);
      ivs.add(parts(t).iv);
    }
    expect(toks.size).toBe(1000);
    expect(ivs.size).toBe(1000);
  });
  it("format is exactly v1.<16-char iv>.<ct+tag> with three parts", () => {
    const t = encryptPhone(PHONE, KEYS.data);
    expect(t).toMatch(TOKEN_RE);
    expect(t.split(".")).toHaveLength(3);
    const { v, iv, ct } = parts(t);
    expect(v).toBe("v1");
    expect(Buffer.from(iv, "base64url")).toHaveLength(12);
    // 10 bytes of plaintext + 16-byte tag
    expect(Buffer.from(ct, "base64url")).toHaveLength(PHONE.length + 16);
  });
  it("uses only the base64url charset (no + / = padding or whitespace)", () => {
    for (let i = 0; i < 200; i++) {
      const { v, iv, ct } = parts(encryptPhone(PHONE, KEYS.data));
      expect(v).toBe("v1");
      expect(iv).toMatch(B64URL);
      expect(ct).toMatch(B64URL);
    }
  });
  it("ciphertext does not contain the plaintext phone", () => {
    const t = encryptPhone(PHONE, KEYS.data);
    expect(t).not.toContain(PHONE);
    expect(Buffer.from(parts(t).ct, "base64url").toString("latin1")).not.toContain(PHONE);
  });
  it.each([0, 1, 16, 31, 33, 64])(
    'rejects a %i-byte data key with Error("invalid key length") that does not leak the key',
    (n) => {
      const key = distinctKey(n);
      const err = thrown(() => encryptPhone(PHONE, key));
      expect(err.message).toBe("invalid key length");
      expectNoLeak(err, key, PHONE);
    },
  );
  it("accepts a data key of exactly 32 bytes (boundary)", () => {
    expect(encryptPhone(PHONE, distinctKey(32))).toMatch(TOKEN_RE);
  });
  it.each(BAD_PHONES)('throws Error("phone must be normalised") for %j (%s)', (input, _label) => {
    const err = thrown(() => encryptPhone(input as string, KEYS.data));
    expect(err.message).toBe("phone must be normalised");
    expectNoLeak(err, KEYS.data, input);
  });
  it("accepts every normalised boundary phone (6000000000, 9999999999)", () => {
    for (const p of ["6000000000", "9999999999"]) {
      expect(decryptPhone(encryptPhone(p, KEYS.data), KEYS.data)).toBe(p);
    }
  });
});

describe("decryptPhone: returns null, never throws, never leaks", () => {
  const k = KEYS.data;
  const tok = encryptPhone(PHONE, k);
  const { v, iv, ct } = parts(tok);
  const ctLen = Buffer.from(ct, "base64url").length;
  const spies: ReturnType<typeof vi.spyOn>[] = [];
  const watchConsole = () => {
    for (const m of ["log", "info", "warn", "error", "debug", "trace"] as const) {
      spies.push(vi.spyOn(console, m).mockImplementation(() => {}));
    }
  };
  afterEach(() => {
    for (const s of spies) {
      expect(s).not.toHaveBeenCalled();
      s.mockRestore();
    }
    spies.length = 0;
  });
  const expectNull = (input: unknown, key: Buffer = k) => {
    let out: unknown = "unset";
    expect(() => {
      out = decryptPhone(input as string, key);
    }).not.toThrow();
    expect(out).toBeNull();
  };

  it("sanity: the untampered token round-trips", () => {
    watchConsole();
    expect(decryptPhone(tok, k)).toBe(PHONE);
  });
  it("tampered ciphertext: flipping each ciphertext byte → null", () => {
    watchConsole();
    for (let i = 0; i < ctLen - 16; i++) expectNull(`${v}.${iv}.${flip(ct, i)}`);
  });
  it("tampered tag: flipping each of the 16 tag bytes → null", () => {
    watchConsole();
    for (let i = ctLen - 16; i < ctLen; i++) expectNull(`${v}.${iv}.${flip(ct, i)}`);
  });
  it("tampered ciphertext with the high bit (0x80) at each position → null", () => {
    watchConsole();
    for (let i = 0; i < ctLen; i++) expectNull(`${v}.${iv}.${flip(ct, i, 0x80)}`);
  });
  it("tampered IV: flipping each of the 12 IV bytes → null", () => {
    watchConsole();
    for (let i = 0; i < 12; i++) expectNull(`${v}.${flip(iv, i)}.${ct}`);
  });
  it("truncated tag, dropped byte, appended byte → null", () => {
    watchConsole();
    const raw = Buffer.from(ct, "base64url");
    expectNull(`${v}.${iv}.${raw.subarray(0, raw.length - 1).toString("base64url")}`);
    expectNull(`${v}.${iv}.${raw.subarray(1).toString("base64url")}`);
    expectNull(`${v}.${iv}.${Buffer.concat([raw, Buffer.from([0])]).toString("base64url")}`);
    expectNull(`${v}.${iv}.${raw.subarray(0, 16).toString("base64url")}`);
    expectNull(`${v}.${iv}.${raw.subarray(0, 15).toString("base64url")}`);
  });
  it("IV of wrong length (11, 13, 16 bytes) → null", () => {
    watchConsole();
    for (const n of [0, 11, 13, 16]) expectNull(`${v}.${Buffer.alloc(n, 0x33).toString("base64url")}.${ct}`);
  });
  it("swapped IV and ciphertext parts → null", () => {
    watchConsole();
    expectNull(`${v}.${ct}.${iv}`);
  });
  it("splicing the IV from another token → null", () => {
    watchConsole();
    const other = parts(encryptPhone(PHONE, k));
    expectNull(`${v}.${other.iv}.${ct}`);
  });
  it("wrong key (other 32-byte key, hash key, one-bit-off key) → null", () => {
    watchConsole();
    expectNull(tok, KEYS.hash);
    expectNull(tok, Buffer.alloc(32, 0));
    const near = Buffer.from(k);
    near[31] = (near[31] ?? 0) ^ 1;
    expectNull(tok, near);
  });
  it("wrong-length key at decrypt (0, 31, 33 bytes) → null, not a throw", () => {
    watchConsole();
    for (const n of [0, 31, 33]) expectNull(tok, Buffer.alloc(n, 0x11));
  });
  it.each(["v2", "V1", "v0", "v", "", " v1", "v1 ", "v10", "1"])("wrong version prefix %j → null", (pre) => {
    watchConsole();
    expectNull(`${pre}.${iv}.${ct}`);
  });
  it.each([
    ["only version", "v1"],
    ["version and dot", "v1."],
    ["version and iv", `v1.${"A".repeat(16)}`],
    ["missing ct", `v1.${"A".repeat(16)}.`],
    ["missing iv", "v1..AAAA"],
    ["two dots only", ".."],
    ["one dot", "."],
  ])("missing parts (%s) → null", (_label, t) => {
    watchConsole();
    expectNull(t);
  });
  it("missing parts derived from a real token → null", () => {
    watchConsole();
    expectNull(`${v}.${iv}`);
    expectNull(`${v}.${iv}.`);
    expectNull(`${v}..${ct}`);
    expectNull(`.${iv}.${ct}`);
    expectNull(`${iv}.${ct}`);
  });
  it("extra parts (trailing dot, fourth segment, leading dot) → null", () => {
    watchConsole();
    expectNull(`${tok}.`);
    expectNull(`${tok}.AAAA`);
    expectNull(`${tok}.${ct}`);
    expectNull(`.${tok}`);
    expectNull(`${v}.${iv}..${ct}`);
  });
  it("empty and whitespace strings → null", () => {
    watchConsole();
    expectNull("");
    expectNull(" ");
    expectNull("\n");
  });
  it("surrounding whitespace on a valid token → null", () => {
    watchConsole();
    expectNull(` ${tok}`);
    expectNull(`${tok}\n`);
  });
  it("1 MB strings → null quickly", () => {
    watchConsole();
    const mb = 1024 * 1024;
    const t0 = Date.now();
    expectNull("A".repeat(mb));
    expectNull(`v1.${"A".repeat(mb)}.${ct}`);
    expectNull(`v1.${iv}.${"A".repeat(mb)}`);
    expectNull(".".repeat(mb));
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  it.each([
    [null, "null"],
    [undefined, "undefined"],
    [12345, "number"],
    [{}, "object"],
    [{ split: () => ["v1", iv, ct] }, "object with split"],
    [[tok], "array of a valid token"],
    [Buffer.from(tok), "Buffer of a valid token"],
    [true, "boolean"],
  ])("non-string token (%s) → null", (input, _label) => {
    watchConsole();
    expectNull(input);
  });
  it("non-base64url characters in a segment are rejected (strict decoding)", () => {
    watchConsole();
    // Node's base64url decoder silently skips invalid characters, so these decode to
    // the same bytes as the real token. A strict decoder must reject them.
    expectNull(`${v}.${iv.slice(0, 4)}!${iv.slice(4)}.${ct}`);
    expectNull(`${v}.${iv}.${ct.slice(0, 4)}*${ct.slice(4)}`);
    expectNull(`${v}.${iv}==.${ct}`);
    expectNull(`${v}.${iv.slice(0, 8)} ${iv.slice(8)}.${ct}`);
  });
  it("failure results never contain the plaintext or key", () => {
    watchConsole();
    const out = decryptPhone(`${v}.${iv}.${flip(ct, 0)}`, k);
    expect(String(out)).not.toContain(PHONE);
    expect(String(out)).not.toContain(k.toString("hex"));
  });
});

describe("phoneHash", () => {
  it("is deterministic", () => {
    const a = phoneHash(PHONE, KEYS.hash);
    for (let i = 0; i < 20; i++) expect(phoneHash(PHONE, KEYS.hash)).toBe(a);
  });
  it("is 64 lowercase hex characters", () => {
    for (const p of [PHONE, "6000000000", "9999999999"]) {
      expect(phoneHash(p, KEYS.hash)).toMatch(/^[0-9a-f]{64}$/);
    }
  });
  it("differs per key (including a one-bit key change)", () => {
    const a = phoneHash(PHONE, KEYS.hash);
    expect(phoneHash(PHONE, KEYS.data)).not.toBe(a);
    const near = Buffer.from(KEYS.hash);
    near[0] = (near[0] ?? 0) ^ 1;
    expect(phoneHash(PHONE, near)).not.toBe(a);
  });
  it("differs per phone", () => {
    expect(phoneHash(PHONE, KEYS.hash)).not.toBe(phoneHash("9845012346", KEYS.hash));
  });
  it("formatted variants hash equal once normalised", () => {
    const variants = ["+91 98450 12345", "098450-12345", "919845012345", "9845012345", "+91-98450-12345"];
    const hashes = new Set(variants.map((r) => phoneHash(normalizePhone(r) ?? "", KEYS.hash)));
    expect(hashes.size).toBe(1);
    expect([...hashes][0]).toBe(phoneHash(PHONE, KEYS.hash));
  });
  it("is HMAC-SHA256 of the normalised phone, not a plain SHA-256", () => {
    const h = phoneHash(PHONE, KEYS.hash);
    expect(h).toBe(createHmac("sha256", KEYS.hash).update(PHONE, "utf8").digest("hex"));
    expect(h).not.toBe(createHash("sha256").update(PHONE).digest("hex"));
    expect(h).not.toBe(createHash("sha256").update(Buffer.concat([KEYS.hash, Buffer.from(PHONE)])).digest("hex"));
    expect(h).not.toBe(createHash("sha256").update(Buffer.concat([Buffer.from(PHONE), KEYS.hash])).digest("hex"));
  });
  it.each([32, 33, 64])("accepts a %i-byte hash key (§2.1: hash key ≥ 32 bytes)", (n) => {
    expect(phoneHash(PHONE, distinctKey(n))).toMatch(/^[0-9a-f]{64}$/);
  });
  it.each([0, 1, 16, 31])(
    'rejects a %i-byte hash key with Error("invalid key length") that does not leak the key',
    (n) => {
      const key = distinctKey(n);
      const err = thrown(() => phoneHash(PHONE, key));
      expect(err.message).toBe("invalid key length");
      expectNoLeak(err, key, PHONE);
    },
  );
  it.each(BAD_PHONES)('throws Error("phone must be normalised") for %j (%s)', (input, _label) => {
    const err = thrown(() => phoneHash(input as string, KEYS.hash));
    expect(err.message).toBe("phone must be normalised");
    expectNoLeak(err, KEYS.hash, input);
  });
  it("formatted input cannot silently produce a different hash", () => {
    for (const raw of ["+91 98450 12345", "098450-12345", "919845012345"]) {
      expect(() => phoneHash(raw, KEYS.hash)).toThrow("phone must be normalised");
    }
  });
});

describe("fixed vectors (§2.8, copied into admin T3.0)", () => {
  it("VECTOR_TOKEN decrypts to VECTOR_PHONE with the data key", () => {
    expect(decryptPhone(V_TOKEN, KEYS.data)).toBe(PHONE);
  });
  it("VECTOR_TOKEN does not decrypt with the hash key", () => {
    expect(decryptPhone(V_TOKEN, KEYS.hash)).toBeNull();
  });
  it("VECTOR_TOKEN is reproducible from AES-256-GCM with IV 0x33×12", () => {
    const ivb = Buffer.alloc(12, 0x33);
    const c = createCipheriv("aes-256-gcm", KEYS.data, ivb);
    const body = Buffer.concat([c.update(PHONE, "utf8"), c.final(), c.getAuthTag()]);
    expect(`v1.${ivb.toString("base64url")}.${body.toString("base64url")}`).toBe(V_TOKEN);
    expect(V_TOKEN).toMatch(TOKEN_RE);
  });
  it("VECTOR_HASH is phoneHash(VECTOR_PHONE, hash key)", () => {
    expect(phoneHash(PHONE, KEYS.hash)).toBe(V_HASH);
  });
  it("round-trip: encrypt then decrypt with the vector key", () => {
    const t = encryptPhone(PHONE, KEYS.data);
    expect(t).not.toBe(V_TOKEN);
    expect(decryptPhone(t, KEYS.data)).toBe(PHONE);
  });
  it("round-trip: normalise → encrypt → decrypt for every accepted form", () => {
    for (const raw of ["+91 98450 12345", "098450-12345", "919845012345", "9845012345"]) {
      const p = normalizePhone(raw);
      expect(p).toBe(PHONE);
      expect(decryptPhone(encryptPhone(p as string, KEYS.data), KEYS.data)).toBe(PHONE);
    }
  });
});
