import "server-only";
import { cookies, headers } from "next/headers";
import { createServerClient, type CookieOptions } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
import { env } from "@/lib/env";

export const AUTH_COOKIE = "__Host-ff-auth";
const LOCAL_AUTH_COOKIE = "ff-auth";

const FORCED = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;

/**
 * `__Host-ff-auth` always, except outside production on http://localhost or http://127.0.0.1
 * (Android Chrome rejects the `__Host-` prefix there). `fallbackOrigin` is the request origin,
 * used only when PUBLIC_ORIGIN is unset.
 */
export function authCookieName(fallbackOrigin?: string): string {
  if (process.env.NODE_ENV === "production") return AUTH_COOKIE;
  const origin = env().PUBLIC_ORIGIN ?? fallbackOrigin ?? "";
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ? LOCAL_AUTH_COOKIE : AUTH_COOKIE;
}

/** `cookieOptions` for createServerClient (§2.2). */
export const authCookieOptions = (fallbackOrigin?: string) => ({ name: authCookieName(fallbackOrigin), ...FORCED });

export function isAuthCookie(name: string): boolean {
  return name.startsWith(AUTH_COOKIE) || name.startsWith(LOCAL_AUTH_COOKIE);
}

/** Forces the §2.2 attributes onto whatever the library asks for; `__Host-` forbids a Domain. */
export function forceCookieOptions(options: CookieOptions = {}): CookieOptions {
  const out: CookieOptions = { ...options, ...FORCED };
  delete out.domain;
  return out;
}

export async function createSupabase(): Promise<SupabaseClient> {
  const store = await cookies();
  const e = env();
  const h = await headers();
  const host = h.get("host");
  return createServerClient(e.SUPABASE_URL, e.SUPABASE_ANON_KEY, {
    cookieOptions: authCookieOptions(host ? `${h.get("x-forwarded-proto") ?? "http"}://${host}` : undefined),
    cookies: {
      getAll: () => store.getAll(),
      setAll(list) {
        try {
          for (const { name, value, options } of list) store.set(name, value, forceCookieOptions(options));
        } catch {
          // Server Component render: cookies are read-only there; middleware refreshes them.
        }
      },
    },
  });
}

/** Deletes every auth cookie chunk (Server Actions and Route Handlers only). */
export async function clearAuthCookies(): Promise<void> {
  const store = await cookies();
  for (const c of store.getAll()) if (isAuthCookie(c.name)) store.delete({ name: c.name, ...FORCED });
}
