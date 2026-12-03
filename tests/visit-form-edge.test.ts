// T2.3c edge cases that need no browser: the client form's required set is the server's (AC 3), every required
// field blank or whitespace-only is rejected by the server, the optional fields stay optional, and the client's
// phone rule never blocks a phone the server accepts (within the field's maxLength of 11).
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const b64 = (n: number) => Buffer.alloc(n, 7).toString("base64");
vi.stubEnv("SUPABASE_URL", "http://127.0.0.1:54329");
vi.stubEnv("SUPABASE_ANON_KEY", "k");
vi.stubEnv("CSRF_SECRET", b64(32));
vi.stubEnv("FIELD_ASSIST_DATA_KEY", b64(32));
vi.stubEnv("FIELD_ASSIST_HASH_KEY", b64(48));

const { UploadRejected } = await import("@/lib/uploads");
const { ORDER_REQUIRED_FIELDS, REQUIRED_FIELDS, parseVisitForm } = await import("@/lib/visits");
const { normalizePhone } = await import("@/lib/crypto");

const strip = (s: string) => s.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
const page = strip(readFileSync("app/(app)/visits/new/page.tsx", "utf8"));
const form = strip(readFileSync("app/(app)/visits/new/visit-form.tsx", "utf8"));

const NOW = new Date("2026-12-02T04:30:00Z");
function fd(over: Record<string, string | null> = {}): FormData {
  const iso = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
  const base: Record<string, string> = {
    client_key: "11111111-1111-4111-8111-111111111111",
    shop: "Sri Murugan Stores",
    shopkeeper: "Murugan",
    phone: "98450 12345",
    area: "",
    lat: "13.0418",
    lng: "80.2341",
    outcome: "order",
    notes: "2 cases",
    value: "",
    client_now: iso(0),
  };
  for (const n of [1, 2, 3]) {
    Object.assign(base, { [`photo${n}_lat`]: "13.0418", [`photo${n}_lng`]: "80.2341", [`photo${n}_acc`]: "12", [`photo${n}_taken_at`]: iso(-60_000), [`photo${n}_fix_at`]: iso(-60_000) });
  }
  const f = new FormData();
  for (const [k, v] of Object.entries({ ...base, ...over })) if (v !== null) f.set(k, v);
  return f;
}
const verdict = (f: FormData) => {
  try {
    parseVisitForm(f, NOW);
    return "ok";
  } catch (e) {
    return e instanceof UploadRejected ? "rejected" : "other";
  }
};

describe("AC 3: one required set, shared by the client and the server", () => {
  it("the constants name real form fields", () => {
    const names = new Set(["client_key", "shop", "shopkeeper", "phone", "area", "lat", "lng", "outcome", "notes", "value", "reason", "audio", "audio_seconds", "client_now"]);
    for (const k of [...REQUIRED_FIELDS, ...ORDER_REQUIRED_FIELDS]) expect(names.has(k), k).toBe(true);
    expect(REQUIRED_FIELDS).toEqual(expect.arrayContaining(["shop", "shopkeeper", "phone", "outcome"]));
    expect(ORDER_REQUIRED_FIELDS).toEqual(expect.arrayContaining(["notes"]));
    for (const optional of ["area", "value", "reason", "audio"]) {
      expect([...REQUIRED_FIELDS, ...ORDER_REQUIRED_FIELDS], optional).not.toContain(optional);
    }
  });

  it("the page imports both constants from lib/visits and hands them to the form", () => {
    expect(page).toMatch(/import\s*\{[^}]*\bREQUIRED_FIELDS\b[^}]*\}\s*from\s*"@\/lib\/visits"/);
    expect(page).toMatch(/import\s*\{[^}]*\bORDER_REQUIRED_FIELDS\b[^}]*\}\s*from\s*"@\/lib\/visits"/);
    expect(page).toMatch(/required=\{[^}]*REQUIRED_FIELDS[^}]*\}/);
    expect(page).toMatch(/orderRequired=\{[^}]*ORDER_REQUIRED_FIELDS[^}]*\}/);
  });

  it("the form derives its gate from the props, not from a list of its own", () => {
    expect(form).toMatch(/need\s*=\s*outcome === "order"\s*\?\s*\[\.\.\.required,\s*\.\.\.orderRequired\]\s*:\s*required/);
    expect(form).toMatch(/need\.every\(/);
    // No hard-coded copy of the field list in the client.
    expect(form).not.toMatch(/\[\s*"shop",\s*"shopkeeper"/);
  });

  it("the form knows how to check every field in both constants (no field silently counts as missing)", () => {
    const block = /const filled[^=]*=\s*\{([\s\S]*?)\};/.exec(form)?.[1] ?? "";
    const keys = [...block.matchAll(/^\s*(\w+)\s*:/gm)].map((m) => m[1]);
    for (const k of [...REQUIRED_FIELDS, ...ORDER_REQUIRED_FIELDS]) expect(keys, k).toContain(k);
  });
});

describe("server rule for each required field", () => {
  it("a complete order and a not_converted visit without reason or value pass", () => {
    expect(verdict(fd())).toBe("ok");
    expect(verdict(fd({ outcome: "not_converted", notes: null, value: null, reason: null }))).toBe("ok");
    expect(verdict(fd({ outcome: "not_converted", reason: "" }))).toBe("ok");
    expect(verdict(fd({ area: null }))).toBe("ok");
  });

  for (const outcome of ["order", "not_converted"] as const) {
    for (const k of REQUIRED_FIELDS) {
      for (const [why, v] of [["missing", null], ["empty", ""], ["whitespace", "   "]] as const) {
        it(`${outcome}: ${k} ${why} → rejected`, () => {
          expect(verdict(fd({ outcome, [k]: v }))).toBe("rejected");
        });
      }
    }
  }

  for (const k of ORDER_REQUIRED_FIELDS) {
    for (const [why, v] of [["missing", null], ["empty", ""], ["whitespace", " \n "]] as const) {
      it(`order: ${k} ${why} → rejected; not_converted: ${k} ${why} → accepted`, () => {
        expect(verdict(fd({ outcome: "order", [k]: v }))).toBe("rejected");
        expect(verdict(fd({ outcome: "not_converted", [k]: v }))).toBe("ok");
      });
    }
  }

  it("notes at 1000 characters pass, 1001 are rejected (the textarea maxLength is 1000)", () => {
    expect(verdict(fd({ notes: "n".repeat(1000) }))).toBe("ok");
    expect(verdict(fd({ notes: "n".repeat(1001) }))).toBe("rejected");
    expect(form).toMatch(/name="notes".*maxLength=\{1000\}/);
  });
});

describe("client phone rule versus the server's", () => {
  // The client uses the server's own normalisation (lib/phone.ts, re-exported by lib/crypto.ts), not a copy.
  const max = Number(/id="v-phone"[\s\S]*?maxLength=\{(\d+)\}/.exec(form)?.[1]);
  let clientNormalize: (p: string) => string | null = () => null;

  it("the form imports the shared rule, has no regex copy of its own, and the field limit is 11", async () => {
    expect(form).toMatch(/import\s*\{[^}]*\bnormalizePhone\b[^}]*\}\s*from\s*"@\/lib\/phone"/);
    expect(form).toMatch(/phoneOk\s*=\s*digits\s*!==\s*""/);
    expect(form).not.toMatch(/\/\^\[6-9\]/);
    expect(max).toBe(11);
    clientNormalize = (await import("@/lib/phone")).normalizePhone;
    expect(clientNormalize).toBe(normalizePhone); // the server re-exports the very same function
  });
  const clientOk = (p: string) => clientNormalize(p) !== null;

  it("everything the client accepts, the server accepts", () => {
    for (const p of ["9845012345", "98450 12345", "6000000000", "9999999999", " 9845012345"]) {
      expect(clientOk(p), p).toBe(true);
      expect(normalizePhone(p), p).not.toBeNull();
    }
  });

  it("both reject: 9 digits, 11 digits, a leading 5, letters", () => {
    for (const p of ["984501234", "98450123456", "5845012345", "98450abcde"]) {
      expect(clientOk(p), p).toBe(false);
      expect(normalizePhone(p), p).toBeNull();
    }
  });

  it("a phone the server accepts that fits the field is not blocked by the client", () => {
    // Typable within maxLength 11 and accepted by normalizePhone.
    const typable = ["09845012345", "98450-12345"].filter((p) => p.length <= max && normalizePhone(p) !== null);
    expect(typable.length).toBe(2);
    for (const p of typable) expect(clientOk(p), p).toBe(true);
  });
});
