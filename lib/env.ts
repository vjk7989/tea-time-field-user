import "server-only";
import { z } from "zod";

const b64Bytes = (min: number, exact = false) =>
  z
    .string()
    .trim()
    .min(1)
    .refine((v) => {
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(v) || v.length % 4 !== 0) return false;
      const n = Buffer.from(v, "base64").length;
      return exact ? n === min : n >= min;
    });

const text = z.string().trim().min(1);

/** Optional variable: unset or blank means absent; otherwise it must match. */
const optional = (re: RegExp) =>
  z.preprocess((v) => (typeof v === "string" ? v.trim() || undefined : v), z.string().regex(re).optional());

const schema = z.object({
  SUPABASE_URL: text.refine((v) => URL.canParse(v) && /^https?:$/.test(new URL(v).protocol)),
  SUPABASE_ANON_KEY: text,
  CSRF_SECRET: b64Bytes(32),
  FIELD_ASSIST_DATA_KEY: b64Bytes(32, true),
  FIELD_ASSIST_HASH_KEY: b64Bytes(32),
  PUBLIC_ORIGIN: z.string().trim().optional(),
  ANDROID_PACKAGE_NAME: optional(/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/).optional(),
  ANDROID_CERT_SHA256: optional(/^[0-9A-F]{2}(:[0-9A-F]{2}){31}(\s*,\s*[0-9A-F]{2}(:[0-9A-F]{2}){31})*$/i).optional(),
});

export type Env = z.infer<typeof schema>;

// An origin only (no path, query or userinfo). https, except http for localhost in tests.
function validOrigin(v: string): boolean {
  if (!URL.canParse(v)) return false;
  const u = new URL(v);
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  return u.origin === v && (u.protocol === "https:" || (u.protocol === "http:" && local));
}

/** Validates process.env. The error names the variables, never their values. */
export function env(source: Record<string, string | undefined> = process.env): Env {
  const r = schema.safeParse(source);
  const names = r.success ? [] : [...new Set(r.error.issues.map((i) => String(i.path[0])))];
  const origin = source.PUBLIC_ORIGIN?.trim() || undefined;
  if (origin ? !validOrigin(origin) : source.NODE_ENV === "production") names.push("PUBLIC_ORIGIN");
  if (r.success && !names.length) return { ...r.data, PUBLIC_ORIGIN: origin };
  throw new Error(`Missing or invalid env: ${names.join(", ")}`);
}
