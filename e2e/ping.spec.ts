// T2.4c: POST /api/ping over HTTP against the production server and the fake Supabase.
// Users are added through the fake's admin API (no reseed), so this file does not wipe other specs' state.
import { expect, test, type BrowserContext } from "@playwright/test";
import { createHmac, randomUUID } from "node:crypto";
import { AUTH_COOKIE_NAME } from "./helpers";

test.skip(process.env.E2E_DEV === "1", "ping.spec.ts targets the production server");
test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "server output is viewport-independent"));

const APP_PORT = Number(process.env.E2E_APP_PORT) || 3100;
const FAKE = `http://127.0.0.1:${process.env.E2E_FAKE_PORT || 54329}`;
const ORIGIN = `http://localhost:${APP_PORT}`;
const DOMAIN = "users.field-assist.internal";
const LEAK = /\bat \S+ \(|node_modules|[A-Z]:\\|webpack-internal|SUPABASE_|CSRF_SECRET|FIELD_ASSIST_/;
const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const SERVICE = `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u({ role: "service_role", exp: 4102444800 })}.sig`;
const svc = { authorization: `Bearer ${SERVICE}`, apikey: "canary-anon-key", "content-type": "application/json" };

type Officer = { id: string; sid: string; csrf: string };

/** A fresh officer with work started, signed in on `ctx` (cookie minted straight from the fake). */
async function officer(ctx: BrowserContext, opts: { started?: boolean } = {}): Promise<Officer> {
  const name = `ping.${randomUUID().slice(0, 8)}`;
  const u = await fetch(`${FAKE}/auth/v1/admin/users`, {
    method: "POST",
    headers: svc,
    body: JSON.stringify({ email: `${name}@${DOMAIN}`, password: "password", app_metadata: { role: "officer" } }),
  });
  const { id } = (await u.json()) as { id: string };
  await fetch(`${FAKE}/rest/v1/profiles`, {
    method: "POST",
    headers: svc,
    body: JSON.stringify({ id, username: name, full_name: "Ping Person", role: "officer", hq: "HQ", active: true }),
  });
  if (opts.started !== false) {
    await fetch(`${FAKE}/rest/v1/attendance`, {
      method: "POST",
      headers: svc,
      body: JSON.stringify({ officer_id: id, work_started_at: new Date(Date.now() - 3600_000).toISOString(), work_ended_at: null }),
    });
  }
  const tok = await fetch(`${FAKE}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { "content-type": "application/json", apikey: "canary-anon-key" },
    body: JSON.stringify({ email: `${name}@${DOMAIN}`, password: "password" }),
  });
  const text = await tok.text();
  const access = (JSON.parse(text) as { access_token: string }).access_token;
  const sid = (JSON.parse(Buffer.from(access.split(".")[1]!, "base64url").toString()) as { session_id: string }).session_id;
  await ctx.addCookies([{ name: AUTH_COOKIE_NAME, value: `base64-${Buffer.from(text).toString("base64url")}`, domain: "localhost", path: "/", secure: true, httpOnly: true, sameSite: "Lax" }]);
  const csrf = createHmac("sha256", Buffer.from(process.env.E2E_CSRF_SECRET!, "base64")).update(sid).digest("base64url");
  return { id, sid, csrf };
}

const pt = (i = 0, extra: Record<string, unknown> = {}) => ({ lat: 12.97, lng: 77.59, acc: 10, t: new Date(Date.now() - 600_000 + i * 60_000).toISOString(), ...extra });
const body = (extra: Record<string, unknown> = {}) => ({ points: [pt()], client_now: new Date().toISOString(), ...extra });

test("anonymous: 401 JSON", async ({ request }) => {
  const res = await request.post("/api/ping", { headers: { origin: ORIGIN }, data: body(), maxRedirects: 0 });
  expect(res.status()).toBe(401);
  expect(await res.json()).toEqual({ error: "unauthorized" });
});

test("signed in: GET is 405, missing or wrong CSRF is 403, foreign origin is 403", async ({ context }) => {
  const o = await officer(context);
  const r = context.request;
  expect((await r.get("/api/ping", { maxRedirects: 0 })).status()).toBe(405);
  for (const headers of [{ origin: ORIGIN }, { origin: ORIGIN, "x-csrf-token": "A".repeat(43) }, { origin: "https://evil.test", "x-csrf-token": o.csrf }] as Record<string, string>[]) {
    const res = await r.post("/api/ping", { headers, data: body(), maxRedirects: 0 });
    expect(res.status()).toBe(403);
    expect(await res.text()).not.toMatch(LEAK);
  }
});

test("valid batch: 200 {accepted, rejected, tracking}; injected keys are ignored", async ({ context }) => {
  const o = await officer(context);
  const res = await context.request.post("/api/ping", {
    headers: { origin: ORIGIN, "x-csrf-token": o.csrf },
    data: { ...body(), officer_id: randomUUID(), device_id: randomUUID(), source: "app" },
    maxRedirects: 0,
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ accepted: 1, rejected: 0, tracking: true });
});

test("work not started: tracking:false so the tracker stops", async ({ context }) => {
  const o = await officer(context, { started: false });
  const res = await context.request.post("/api/ping", { headers: { origin: ORIGIN, "x-csrf-token": o.csrf }, data: body() });
  expect(res.status()).toBe(200);
  expect((await res.json()).tracking).toBe(false);
});

test("bad bodies: 400 (zod, clock skew), 413 (oversize); none leak internals", async ({ context }) => {
  const o = await officer(context);
  const post = (data: unknown) => context.request.post("/api/ping", { headers: { origin: ORIGIN, "x-csrf-token": o.csrf }, data });
  const cases: [unknown, number][] = [
    [body({ points: Array.from({ length: 61 }, (_, i) => pt(i)) }), 400],
    [{ points: [pt()] }, 400],
    [body({ points: [pt(0, { lat: "12.9" })] }), 400],
    [body({ client_now: new Date(Date.now() + 13 * 3600_000).toISOString() }), 400],
    [{ ...body(), pad: "x".repeat(20_000) }, 413],
  ];
  for (const [data, status] of cases) {
    const res = await post(data);
    expect(res.status()).toBe(status);
    expect(await res.text()).not.toMatch(LEAK);
  }
});

test("the 7th request in a minute is 429 with Retry-After", async ({ context }) => {
  const o = await officer(context);
  const post = () => context.request.post("/api/ping", { headers: { origin: ORIGIN, "x-csrf-token": o.csrf }, data: body() });
  for (let i = 0; i < 6; i++) expect((await post()).status()).toBe(200);
  const res = await post();
  expect(res.status()).toBe(429);
  expect(Number(res.headers()["retry-after"])).toBeGreaterThan(0);
});
