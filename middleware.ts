import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { ALLOWED_NEXT } from "@/lib/auth";
import { env } from "@/lib/env";
import { buildCsp, newNonce } from "@/lib/security";
import { AUTH_COOKIE, authCookieOptions, forceCookieOptions } from "@/lib/supabase/server";

// Node runtime because lib/security uses node:crypto.
export const config = {
  runtime: "nodejs",
  matcher: ["/((?!(?:_next/static|_next/image|icons|fonts)(?:/|$)|(?:favicon\\.ico|manifest\\.webmanifest)$).*)"],
};

const PING_MAX_BYTES = 16384;
const PROTECTED = ["/today", "/checkin", "/visits", "/app"];

export async function middleware(req: NextRequest) {
  const e = env();
  const nonce = newNonce();
  const csp = buildCsp(nonce, { dev: process.env.NODE_ENV === "development" });
  const origin = e.PUBLIC_ORIGIN ?? req.nextUrl.origin;
  const path = req.nextUrl.pathname;
  const isApi = path === "/api" || path.startsWith("/api/");
  const json = (status: number, error: string, cookies = false) => {
    const r = new NextResponse(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json", "Content-Security-Policy": csp } });
    if (cookies) for (const c of res.cookies.getAll()) r.cookies.set(c); // refreshed or cleared auth cookies travel with it
    return r;
  };

  // Early reject of a declared oversize body (Next 15.5 throws a 500 on a partly sent large body in the Node
  // runtime). A missing or invalid Content-Length passes through to the route's own streaming cap.
  if (req.method === "POST" && path === "/api/ping") {
    const len = req.headers.get("content-length");
    if (len !== null && /^[0-9]+$/.test(len) && Number(len) > PING_MAX_BYTES) return json(413, "too_large");
  }

  const forward = () => {
    const headers = new Headers(req.headers); // re-read: req.cookies.set updates the cookie header
    headers.set("x-nonce", nonce);
    headers.set("content-security-policy", csp);
    const r = NextResponse.next({ request: { headers } });
    r.headers.set("Content-Security-Policy", csp);
    return r;
  };
  let res = forward();

  const supabase = createServerClient(e.SUPABASE_URL, e.SUPABASE_ANON_KEY, {
    cookieOptions: authCookieOptions,
    cookies: {
      getAll: () => req.cookies.getAll(),
      setAll(list) {
        for (const { name, value } of list) req.cookies.set(name, value);
        res = forward();
        for (const { name, value, options } of list) res.cookies.set(name, value, forceCookieOptions(options));
      },
    },
  });

  // Carries the refreshed or cleared auth cookies onto a redirect.
  const go = (path: string) => {
    const r = NextResponse.redirect(new URL(path, origin));
    for (const c of res.cookies.getAll()) r.cookies.set(c);
    r.headers.set("Content-Security-Policy", csp);
    return r;
  };

  // Validates the session with GoTrue (a logged-out or revoked session fails here) and refreshes cookies.
  const { data, error } = await supabase.auth.getUser();
  if (error?.name === "AuthRetryableFetchError") {
    return new NextResponse("Service unavailable", { status: 503, headers: { "Content-Security-Policy": csp, "Retry-After": "5" } });
  }
  const user = data.user;

  if (path === "/login") return user && user.app_metadata?.role === "officer" && req.method === "GET" ? go("/") : res;
  if (!user) {
    if (isApi) return json(401, "unauthorized", true);
    // A Server Action POST cannot follow a redirect (Next shows an error page, e.g. an action fired after the session
    // expired or logout from a second tab), so it passes through: logout is a no-op without a session, and every
    // other action guards itself with requireOfficer().
    if (req.method === "POST" && req.headers.has("next-action")) return res;
    // Only app pages redirect; anything else falls through (an unknown path is a plain 404; "/" redirects itself).
    if (!PROTECTED.some((p) => path === p || path.startsWith(`${p}/`))) return res;
    return go(path !== "/" && ALLOWED_NEXT.has(path) ? `/login?next=${encodeURIComponent(path)}` : "/login");
  }
  if (user.app_metadata?.role !== "officer") {
    await supabase.auth.signOut({ scope: "local" }).catch(() => undefined);
    for (const c of req.cookies.getAll()) if (c.name.startsWith(AUTH_COOKIE)) res.cookies.set(c.name, "", forceCookieOptions({ maxAge: 0 }));
    return isApi ? json(401, "unauthorized", true) : go("/login?e=role"); // API callers never get a redirect
  }
  return res;
}
