import { NextResponse, type NextRequest } from "next/server";
import { buildCsp, newNonce } from "@/lib/security";

// CSP and nonce only; T1.5a adds auth. Node runtime because lib/security uses node:crypto.
export const config = {
  runtime: "nodejs",
  matcher: ["/((?!(?:_next/static|_next/image|icons|fonts)(?:/|$)|favicon\\.ico$).*)"],
};

export function middleware(req: NextRequest) {
  const nonce = newNonce();
  const csp = buildCsp(nonce, { dev: process.env.NODE_ENV === "development" });
  const headers = new Headers(req.headers);
  headers.set("x-nonce", nonce);
  headers.set("content-security-policy", csp);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set("Content-Security-Policy", csp);
  return res;
}
