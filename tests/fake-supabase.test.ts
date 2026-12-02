// T1.10 edge cases: tests/fake-supabase (§2.13, §2.2). The fake must behave like Supabase wherever
// the app's security depends on it, so these tests drive it through a real supabase-js client
// (`global.fetch = fake.fetch`) and, for header-level cases, through raw fetch calls.
import type { AddressInfo } from "node:net";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFake, ownerPolicy, type Fake, type FakeOptions, type FakeUser, type Row } from "./fake-supabase/handler.ts";
import { startServer } from "./fake-supabase/server.ts";

const URL_ = "http://127.0.0.1:54329";
const ANON = "canary-anon-key";
const T0 = 1_800_000_000_000; // a whole second, so exp boundaries are exact

type World = { fake: Fake; a: FakeUser; b: FakeUser; admin: FakeUser };

function world(opts: FakeOptions = {}): World {
  const fake = createFake(opts);
  fake.setClock(() => T0);
  const a = fake.addUser({ email: "a@field.test", password: "pw-a", role: "officer" });
  const b = fake.addUser({ email: "b@field.test", password: "pw-b", role: "officer" });
  const admin = fake.addUser({ email: "admin@field.test", password: "pw-admin", role: "admin" });
  return { fake, a, b, admin };
}

/** supabase-js client against the fake; with `token` it acts as that user (Bearer header). */
function client(fake: Fake, token?: string): SupabaseClient {
  return createClient(URL_, ANON, {
    global: { fetch: fake.fetch, headers: token ? { Authorization: `Bearer ${token}` } : {} },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

/** Raw request to the fake with full control over apikey and Authorization. */
function raw(fake: Fake, path: string, headers: Record<string, string>, init: RequestInit = {}) {
  return fake.fetch(`${URL_}${path}`, { ...init, headers });
}

const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const HDR = b64u({ alg: "HS256", typ: "JWT" });

async function signIn(fake: Fake, email: string, password: string) {
  const sb = client(fake);
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  expect(error).toBeNull();
  return { sb, session: data.session! };
}

describe("AC1 happy path through supabase-js", () => {
  let w: World;
  beforeEach(() => {
    w = world();
    w.fake.state.tables.visits = [
      { id: 1, officer_id: w.a.id, shop: "Asha", visited_at: "2026-01-03" },
      { id: 2, officer_id: w.a.id, shop: "Ravi", visited_at: "2026-01-01" },
      { id: 3, officer_id: w.a.id, shop: "Mira", visited_at: "2026-01-02" },
      { id: 4, officer_id: w.b.id, shop: "Bela", visited_at: "2026-01-04" },
    ];
  });

  it("signInWithPassword returns a session whose JWT carries sub, exp, session_id and app_metadata.role", async () => {
    const { session } = await signIn(w.fake, "a@field.test", "pw-a");
    const [, payload = ""] = session.access_token.split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    expect(session.access_token.split(".")).toHaveLength(3);
    expect(claims.sub).toBe(w.a.id);
    expect(claims.exp).toBeGreaterThan(T0 / 1000);
    expect(typeof claims.session_id).toBe("string");
    expect(claims.app_metadata.role).toBe("officer");
  });

  it("signInWithPassword with a wrong password is rejected (400 invalid_credentials)", async () => {
    const { data, error } = await client(w.fake).auth.signInWithPassword({ email: "a@field.test", password: "nope" });
    expect(data.session).toBeNull();
    expect(error?.status).toBe(400);
    expect(error?.code).toBe("invalid_credentials");
  });

  it("signInWithPassword with an empty email and password is rejected", async () => {
    const { data, error } = await client(w.fake).auth.signInWithPassword({ email: "", password: "" });
    expect(data.session).toBeNull();
    expect(error).not.toBeNull();
  });

  it(".select().eq().order().limit() filters, sorts and limits", async () => {
    const { sb } = await signIn(w.fake, "a@field.test", "pw-a");
    const { data, error } = await sb
      .from("visits")
      .select("id,shop")
      .eq("officer_id", w.a.id)
      .order("visited_at", { ascending: false })
      .limit(2);
    expect(error).toBeNull();
    expect(data).toEqual([
      { id: 1, shop: "Asha" },
      { id: 3, shop: "Mira" },
    ]);
  });

  it("limit(0) returns an empty list, not everything", async () => {
    const { sb } = await signIn(w.fake, "a@field.test", "pw-a");
    const { data, error } = await sb.from("visits").select("*").limit(0);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it(".single() on exactly one row returns the object", async () => {
    const { sb } = await signIn(w.fake, "a@field.test", "pw-a");
    const { data, error } = await sb.from("visits").select("shop").eq("id", 4).single();
    expect(error).toBeNull();
    expect(data).toEqual({ shop: "Bela" });
  });

  it(".single() on 0 rows → 406 PGRST116", async () => {
    const { sb } = await signIn(w.fake, "a@field.test", "pw-a");
    const { data, error, status } = await sb.from("visits").select("*").eq("id", 999).single();
    expect(data).toBeNull();
    expect(status).toBe(406);
    expect(error?.code).toBe("PGRST116");
  });

  it(".single() on 2 rows → 406 PGRST116", async () => {
    const { sb } = await signIn(w.fake, "a@field.test", "pw-a");
    const { data, error, status } = await sb.from("visits").select("*").in("id", [1, 2]).single();
    expect(data).toBeNull();
    expect(status).toBe(406);
    expect(error?.code).toBe("PGRST116");
  });

  it(".maybeSingle() on 0 rows → data null, no error", async () => {
    const { sb } = await signIn(w.fake, "a@field.test", "pw-a");
    const { data, error } = await sb.from("visits").select("*").eq("id", 999).maybeSingle();
    expect(error).toBeNull();
    expect(data).toBeNull();
  });

  it("insert with return=representation echoes the row and stores it", async () => {
    const { sb } = await signIn(w.fake, "a@field.test", "pw-a");
    const { data, error } = await sb.from("visits").insert({ id: 5, officer_id: w.a.id, shop: "New" }).select().single();
    expect(error).toBeNull();
    expect(data).toMatchObject({ id: 5, shop: "New" });
    expect(w.fake.state.tables.visits).toHaveLength(5);
  });

  it(".rpc() calls the registered handler with args and the caller's user", async () => {
    let seen: { args: unknown; user: string | undefined } | null = null;
    w.fake.rpc("echo", (args, ctx) => {
      seen = { args, user: ctx.user?.id };
      return { ok: true };
    });
    const { sb } = await signIn(w.fake, "a@field.test", "pw-a");
    const { data, error } = await sb.rpc("echo", { n: 1, s: "a,b)" });
    expect(error).toBeNull();
    expect(data).toEqual({ ok: true });
    expect(seen).toEqual({ args: { n: 1, s: "a,b)" }, user: w.a.id });
  });

  it(".rpc() on an unknown function → 404 PGRST202", async () => {
    const { sb } = await signIn(w.fake, "a@field.test", "pw-a");
    const { data, error, status } = await sb.rpc("does_not_exist", {});
    expect(data).toBeNull();
    expect(status).toBe(404);
    expect(error?.code).toBe("PGRST202");
  });

  it(".rpc() whose handler throws → 400 P0001 with the message", async () => {
    w.fake.rpc("boom", () => {
      throw new Error("visit_closed");
    });
    const { sb } = await signIn(w.fake, "a@field.test", "pw-a");
    const { error, status } = await sb.rpc("boom", {});
    expect(status).toBe(400);
    expect(error?.code).toBe("P0001");
    expect(error?.message).toBe("visit_closed");
  });

  it(".rpc() without a user token → 401, handler never runs", async () => {
    let ran = false;
    w.fake.rpc("echo", () => {
      ran = true;
      return 1;
    });
    const { status } = await client(w.fake).rpc("echo", {});
    expect(status).toBe(401);
    expect(ran).toBe(false);
  });
});

describe("apikey", () => {
  let w: World;
  let token: string;
  beforeEach(() => {
    w = world();
    w.fake.state.tables.visits = [{ id: 1 }];
    token = w.fake.tokenFor(w.a);
  });

  it("missing apikey on /rest → 401", async () => {
    const res = await raw(w.fake, "/rest/v1/visits", { authorization: `Bearer ${token}` });
    expect(res.status).toBe(401);
  });

  it("empty apikey on /rest → 401", async () => {
    const res = await raw(w.fake, "/rest/v1/visits", { apikey: "", authorization: `Bearer ${token}` });
    expect(res.status).toBe(401);
  });

  it("missing apikey on /storage → 401", async () => {
    const res = await raw(w.fake, `/storage/v1/object/photos/${w.a.id}/x.jpg`, { authorization: `Bearer ${token}` }, { method: "POST", body: "x" });
    expect(res.status).toBe(401);
    expect(Object.keys(w.fake.state.storage)).toEqual([]);
  });

  it("anon apikey plus valid Bearer → 200", async () => {
    const res = await raw(w.fake, "/rest/v1/visits", { apikey: ANON, authorization: `Bearer ${token}` });
    expect(res.status).toBe(200);
  });

});

describe("apikey with createFake({ anonKey })", () => {
  let w: World;
  let token: string;
  beforeEach(() => {
    w = world({ anonKey: ANON });
    w.fake.state.tables.visits = [{ id: 1 }];
    token = w.fake.tokenFor(w.a);
  });
  const get = (apikey: string, bearer = token) => raw(w.fake, "/rest/v1/visits", { apikey, authorization: `Bearer ${bearer}` });

  it("the anon key plus a valid Bearer → 200", async () => {
    expect((await get(ANON)).status).toBe(200);
  });

  it.each([
    ["a different key", "not-the-anon-key"],
    ["the anon key with an extra character", `${ANON}x`],
    ["the anon key in another case", ANON.toUpperCase()],
    ["a prefix of the anon key", ANON.slice(0, -1)],
  ])("%s → 401 even with a valid Bearer", async (_n, key) => {
    expect((await get(key)).status).toBe(401);
  });

  it("a wrong apikey on /storage → 401 and nothing stored", async () => {
    const res = await raw(w.fake, `/storage/v1/object/photos/${w.a.id}/x.jpg`, { apikey: "nope", authorization: `Bearer ${token}` }, { method: "POST", body: "x" });
    expect(res.status).toBe(401);
    expect(Object.keys(w.fake.state.storage)).toEqual([]);
  });

  it("a wrong apikey on /rpc → 401 and the handler never runs", async () => {
    let ran = false;
    w.fake.rpc("echo", () => {
      ran = true;
      return 1;
    });
    const res = await raw(w.fake, "/rest/v1/rpc/echo", { apikey: "nope", authorization: `Bearer ${token}` }, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(ran).toBe(false);
  });

  it("supabase-js built with the wrong key gets 401 on reads", async () => {
    const sb = createClient(URL_, "wrong-key", {
      global: { fetch: w.fake.fetch, headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    expect((await sb.from("visits").select("*")).status).toBe(401);
  });

  // HOLE (handler.ts ~475: `apikey !== anonKey && apikey !== bearer`): a user's own JWT sent as
  // both apikey and Bearer is accepted. Only the anon key (and, in admin, the service key) are apikeys.
  it("an apikey equal to the caller's own user JWT → 401", async () => {
    expect((await get(token, token)).status).toBe(401);
  });

  it("an apikey equal to another user's JWT → 401", async () => {
    expect((await get(w.fake.tokenFor(w.b), token)).status).toBe(401);
  });

  // Field decision: the field app never holds a service role, so only the anon key is a valid apikey.
  it("a service-role JWT used as both apikey and Bearer → 401 (field accepts only the anon key)", async () => {
    const service = w.fake.tokenFor(w.admin, { role: "service_role" });
    expect((await get(service, service)).status).toBe(401);
  });
});

describe("Bearer token", () => {
  let w: World;
  beforeEach(() => {
    w = world();
    w.fake.state.tables.visits = [{ id: 1, officer_id: "x" }];
  });
  const get = (w: World, authorization?: string) =>
    raw(w.fake, "/rest/v1/visits", authorization === undefined ? { apikey: ANON } : { apikey: ANON, authorization });

  it("missing Authorization → 401", async () => {
    expect((await get(w)).status).toBe(401);
  });

  it("supabase-js without a session (Bearer <anon key>, not a JWT) → 401 and no rows", async () => {
    const { data, status } = await client(w.fake).from("visits").select("*");
    expect(status).toBe(401);
    expect(data).toBeNull();
  });

  it.each([
    ["empty Bearer", "Bearer "],
    ["non-JWT garbage", "Bearer garbage"],
    ["three garbage parts", "Bearer a.b.c"],
    ["payload is not JSON", `Bearer ${HDR}.${Buffer.from("not json").toString("base64url")}.sig`],
    ["wrong signature", `Bearer ${HDR}.${b64u({ sub: "x", exp: T0 / 1000 + 60 })}.forged`],
    ["no exp claim", `Bearer ${HDR}.${b64u({ sub: "x", session_id: "no-session" })}.sig`],
    ["Basic scheme", `Basic ${Buffer.from("a:b").toString("base64")}`],
  ])("%s → 401", async (_name, header) => {
    expect((await get(w, header)).status).toBe(401);
  });

  it("well-formed token for an unknown user → 401", async () => {
    const tok = `${HDR}.${b64u({ sub: "ghost", exp: T0 / 1000 + 60, session_id: "no-session" })}.sig`;
    expect((await get(w, `Bearer ${tok}`)).status).toBe(401);
  });

  it("expired token (exp in the past) → 401", async () => {
    expect((await get(w, `Bearer ${w.fake.tokenFor(w.a, { expiresInS: -1 })}`)).status).toBe(401);
  });

  it("boundary: exp == now → 401, exp == now + 1 s → 200", async () => {
    expect((await get(w, `Bearer ${w.fake.tokenFor(w.a, { expiresInS: 0 })}`)).status).toBe(401);
    expect((await get(w, `Bearer ${w.fake.tokenFor(w.a, { expiresInS: 1 })}`)).status).toBe(200);
  });

  it("a live token stops working once the clock passes exp", async () => {
    const tok = w.fake.tokenFor(w.a, { expiresInS: 60 });
    w.fake.setClock(() => T0 + 59_999);
    expect((await get(w, `Bearer ${tok}`)).status).toBe(200);
    w.fake.setClock(() => T0 + 60_000);
    expect((await get(w, `Bearer ${tok}`)).status).toBe(401);
  });

  it("expired token on /storage and /rpc → 401", async () => {
    const tok = w.fake.tokenFor(w.a, { expiresInS: -1 });
    w.fake.rpc("echo", () => 1);
    const rpc = await raw(w.fake, "/rest/v1/rpc/echo", { apikey: ANON, authorization: `Bearer ${tok}` }, { method: "POST", body: "{}" });
    const up = await raw(w.fake, `/storage/v1/object/photos/${w.a.id}/x.jpg`, { apikey: ANON, authorization: `Bearer ${tok}` }, { method: "POST", body: "x" });
    expect(rpc.status).toBe(401);
    expect(up.status).toBe(401);
  });

  it("expired token on GoTrue /user → rejected", async () => {
    const { data, error } = await client(w.fake).auth.getUser(w.fake.tokenFor(w.a, { expiresInS: -1 }));
    expect(data.user).toBeNull();
    expect(error?.status).toBe(401);
  });
});

describe("signOut revokes the session", () => {
  it("after signOut the old access token is rejected by GoTrue and PostgREST, and the refresh token is dead", async () => {
    const w = world();
    w.fake.state.tables.visits = [{ id: 1, officer_id: w.a.id }];
    const { sb, session } = await signIn(w.fake, "a@field.test", "pw-a");
    const asA = client(w.fake, session.access_token);
    expect((await asA.from("visits").select("*")).status).toBe(200);

    const { error: outErr } = await sb.auth.signOut();
    expect(outErr).toBeNull();

    const user = await client(w.fake).auth.getUser(session.access_token);
    expect(user.data.user).toBeNull();
    expect(user.error).not.toBeNull();

    // The fake answers 403 session_not_found (GoTrue's code); either 401 or 403 is a rejection.
    const after = await asA.from("visits").select("*");
    expect(after.data).toBeNull();
    expect([401, 403]).toContain(after.status);

    const refreshed = await client(w.fake).auth.refreshSession({ refresh_token: session.refresh_token });
    expect(refreshed.data.session).toBeNull();
    expect(refreshed.error).not.toBeNull();
  });

  it("signOut of one session leaves another user's session alive", async () => {
    const w = world();
    w.fake.state.tables.visits = [];
    const a = await signIn(w.fake, "a@field.test", "pw-a");
    const b = await signIn(w.fake, "b@field.test", "pw-b");
    await a.sb.auth.signOut();
    expect((await client(w.fake, b.session.access_token).from("visits").select("*")).status).toBe(200);
  });
});

describe("RLS emulation (createFake({ policies }), ownerPolicy)", () => {
  let w: World;
  beforeEach(() => {
    w = world({ anonKey: ANON, policies: { visits: ownerPolicy("officer_id") } });
    w.fake.state.tables.visits = [
      { id: 1, officer_id: w.a.id },
      { id: 2, officer_id: w.a.id },
      { id: 3, officer_id: w.b.id },
    ];
  });
  const as = (u: FakeUser) => client(w.fake, w.fake.tokenFor(u));
  const ids = (d: Row[] | null) => (d ?? []).map((r) => r.id as number).sort();

  it("officer select sees only own rows", async () => {
    const { data, status } = await as(w.a).from("visits").select("id");
    expect(status).toBe(200);
    expect(ids(data)).toEqual([1, 2]);
  });

  it("officer selecting another officer's rows gets [] with 200 (not 403)", async () => {
    const { data, status, error } = await as(w.a).from("visits").select("id").eq("officer_id", w.b.id);
    expect(error).toBeNull();
    expect(status).toBe(200);
    expect(data).toEqual([]);
  });

  it(".single() on another officer's row → 406 PGRST116 (invisible, not 403)", async () => {
    const { status, error } = await as(w.a).from("visits").select("id").eq("id", 3).single();
    expect(status).toBe(406);
    expect(error?.code).toBe("PGRST116");
  });

  it("an officer with no rows gets [] (empty, not an error)", async () => {
    const c = w.fake.addUser({ email: "c@field.test", password: "pw-c", role: "officer" });
    const { data, error } = await as(c).from("visits").select("id");
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("admin token (app_metadata.role = admin) selects every officer's rows", async () => {
    const { data } = await as(w.admin).from("visits").select("id");
    expect(ids(data)).toEqual([1, 2, 3]);
  });

  it("a role that is not exactly 'admin' (e.g. 'Admin') does not widen visibility", async () => {
    const odd = w.fake.addUser({ email: "o@field.test", password: "p", role: "Admin" });
    const { data } = await as(odd).from("visits").select("id");
    expect(data).toEqual([]);
  });

  it("service_role token bypasses the policy", async () => {
    const { data } = await client(w.fake, w.fake.tokenFor(w.admin, { role: "service_role" })).from("visits").select("id");
    expect(ids(data)).toEqual([1, 2, 3]);
  });

  it("officer insert of a row owned by another officer → 42501 and nothing stored", async () => {
    const { error, status } = await as(w.a).from("visits").insert({ id: 9, officer_id: w.b.id });
    expect(status).toBe(403);
    expect(error?.code).toBe("42501");
    expect(w.fake.state.tables.visits).toHaveLength(3);
  });

  it("a bulk insert with one foreign row is rejected as a whole", async () => {
    const { error } = await as(w.a).from("visits").insert([
      { id: 9, officer_id: w.a.id },
      { id: 10, officer_id: w.b.id },
    ]);
    expect(error?.code).toBe("42501");
    expect(w.fake.state.tables.visits).toHaveLength(3);
  });

  it("officer insert of an own row succeeds", async () => {
    const { error } = await as(w.a).from("visits").insert({ id: 9, officer_id: w.a.id });
    expect(error).toBeNull();
    expect(w.fake.state.tables.visits).toHaveLength(4);
  });

  it("officer update of another officer's row affects 0 rows", async () => {
    const { data, error } = await as(w.a).from("visits").update({ note: "x" }).eq("id", 3).select();
    expect(error).toBeNull();
    expect(data).toEqual([]);
    expect(w.fake.state.tables.visits!.find((r) => r.id === 3)).not.toHaveProperty("note");
  });

  it("officer delete of another officer's row affects 0 rows", async () => {
    await as(w.a).from("visits").delete().eq("id", 3);
    expect(w.fake.state.tables.visits!.map((r) => r.id)).toContain(3);
  });

  // Postgres uses the USING expression as WITH CHECK when none is given, so an update may not move
  // a row out of the caller's own visibility (reassign it to another officer).
  it("officer update that reassigns an own row to another officer → 42501, row unchanged", async () => {
    const { error } = await as(w.a).from("visits").update({ officer_id: w.b.id }).eq("id", 1);
    expect(error?.code).toBe("42501");
    expect(w.fake.state.tables.visits!.find((r) => r.id === 1)?.officer_id).toBe(w.a.id);
  });

  it("a table without a policy stays fully readable (policies are per table)", async () => {
    w.fake.state.tables.shops = [{ id: 1 }, { id: 2 }];
    const { data } = await as(w.a).from("shops").select("id");
    expect(data).toHaveLength(2);
  });
});

describe("PostgREST filter values are literals (no filter injection)", () => {
  let sb: SupabaseClient;
  let w: World;
  const names = ["a,b", "x)", "p&q=1", "v.w", "plain", "a", "b", "(c)", "not.eq.plain", "eq.plain", ""];
  beforeEach(() => {
    w = world();
    w.fake.state.tables.shops = names.map((name, i) => ({ id: i + 1, name, owner_id: i % 2 ? w.a.id : w.b.id }));
    sb = client(w.fake, w.fake.tokenFor(w.a));
  });
  const ids = (rows: Row[] | null) => (rows ?? []).map((r) => r.name).sort();

  it.each(["a,b", "x)", "p&q=1", "v.w", "(c)", "not.eq.plain", "eq.plain"])("eq(%j) matches exactly that row", async (v) => {
    const { data, error } = await sb.from("shops").select("name").eq("name", v);
    expect(error).toBeNull();
    expect(ids(data)).toEqual([v]);
  });

  it("eq with an empty string matches only the empty-name row", async () => {
    const { data } = await sb.from("shops").select("name").eq("name", "");
    expect(ids(data)).toEqual([""]);
  });

  it("a value trying to smuggle a second filter via & returns nothing and does not widen the result", async () => {
    const { data, error } = await sb.from("shops").select("name").eq("name", `zzz&owner_id=eq.${w.a.id}`);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("a value trying to close the operator and add an or() returns nothing", async () => {
    const { data, error } = await sb.from("shops").select("name").eq("name", "zzz,or=(name.eq.plain)");
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("neq with a comma value excludes only that row", async () => {
    const { data } = await sb.from("shops").select("name").neq("name", "a,b");
    expect(ids(data)).toEqual(names.filter((n) => n !== "a,b").sort());
  });

  it("in() with values containing , ) ( and . matches them as whole values", async () => {
    const { data, error } = await sb.from("shops").select("name").in("name", ["a,b", "x)", "(c)", "v.w"]);
    expect(error).toBeNull();
    expect(ids(data)).toEqual(["(c)", "a,b", "v.w", "x)"]);
  });

  it("in() with ['a','b'] does not also match 'a,b'", async () => {
    const { data } = await sb.from("shops").select("name").in("name", ["a", "b"]);
    expect(ids(data)).toEqual(["a", "b"]);
  });

  it("in() with an empty list matches nothing", async () => {
    const { data, error } = await sb.from("shops").select("name").in("name", []);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("the value reached the fake URL-encoded (supabase-js encoded, fake decoded)", async () => {
    await sb.from("shops").select("name").eq("name", "p&q=1");
    const last = w.fake.calls.at(-1)!;
    expect(last.search).toContain("p%26q%3D1");
    expect(last.search).not.toContain("p&q=1");
  });
});

describe("storage", () => {
  let w: World;
  let sb: SupabaseClient;
  beforeEach(() => {
    w = world();
    sb = client(w.fake, w.fake.tokenFor(w.a));
  });
  const bytes = (s: string) => new Uint8Array(Buffer.from(s));

  it("upload into the caller's own uid folder works", async () => {
    const { data, error } = await sb.storage.from("photos").upload(`${w.a.id}/shop.jpg`, bytes("one"), { contentType: "image/jpeg" });
    expect(error).toBeNull();
    expect(data?.path).toBe(`${w.a.id}/shop.jpg`);
    expect(w.fake.state.storage[`photos/${w.a.id}/shop.jpg`]?.size).toBe(3);
  });

  it("upload into a foreign uid folder → 403 and nothing stored", async () => {
    const { error } = await sb.storage.from("photos").upload(`${w.b.id}/shop.jpg`, bytes("x"));
    expect((error as { status?: number } | null)?.status).toBe(403);
    expect(Object.keys(w.fake.state.storage)).toEqual([]);
  });

  it("upload at the bucket root (no uid folder) → 403", async () => {
    const { error } = await sb.storage.from("photos").upload("shop.jpg", bytes("x"));
    expect((error as { status?: number } | null)?.status).toBe(403);
  });

  it.each([
    ["../ traversal", (a: string, b: string) => `${a}/../${b}/evil.jpg`],
    ["Windows backslash traversal", (a: string, b: string) => `${a}\\..\\${b}\\evil.jpg`],
  ])("%s out of the own folder into a foreign one → 403", async (_n, build) => {
    const { error } = await sb.storage.from("photos").upload(build(w.a.id, w.b.id), bytes("x"));
    expect((error as { status?: number } | null)?.status).toBe(403);
    expect(Object.keys(w.fake.state.storage).some((k) => k.includes(w.b.id))).toBe(false);
  });

  it("upload to an existing name → 409 and the original bytes are kept", async () => {
    await sb.storage.from("photos").upload(`${w.a.id}/shop.jpg`, bytes("original"));
    const { error } = await sb.storage.from("photos").upload(`${w.a.id}/shop.jpg`, bytes("overwrite"));
    expect((error as { status?: number } | null)?.status).toBe(409);
    const stored = w.fake.state.storage[`photos/${w.a.id}/shop.jpg`]!;
    expect(Buffer.from(stored.data, "base64").toString()).toBe("original");
  });

  it("the same name in a different bucket is not a conflict", async () => {
    await sb.storage.from("photos").upload(`${w.a.id}/x.bin`, bytes("1"));
    const { error } = await sb.storage.from("audio").upload(`${w.a.id}/x.bin`, bytes("2"));
    expect(error).toBeNull();
  });

  it("empty file uploads with size 0", async () => {
    const { error } = await sb.storage.from("photos").upload(`${w.a.id}/empty.bin`, new Uint8Array(0));
    expect(error).toBeNull();
    expect(w.fake.state.storage[`photos/${w.a.id}/empty.bin`]?.size).toBe(0);
  });

  it("createSignedUrl on a missing object → 404", async () => {
    const { data, error } = await sb.storage.from("photos").createSignedUrl(`${w.a.id}/none.jpg`, 60);
    expect(data).toBeNull();
    expect((error as { status?: number } | null)?.status).toBe(404);
  });

  // The signed URL must be usable without a Bearer (that is its purpose) until expiresIn passes.
  it("signed URL serves the object within expiresIn and is refused after it", async () => {
    await sb.storage.from("photos").upload(`${w.a.id}/shop.jpg`, bytes("jpeg"));
    const { data, error } = await sb.storage.from("photos").createSignedUrl(`${w.a.id}/shop.jpg`, 60);
    expect(error).toBeNull();
    const url = data!.signedUrl;
    w.fake.setClock(() => T0 + 59_000);
    const ok = await w.fake.fetch(url);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("jpeg");
    w.fake.setClock(() => T0 + 60_000);
    const late = await w.fake.fetch(url);
    expect(late.status).toBeGreaterThanOrEqual(400);
  });

  it("a signed URL with a tampered token is refused", async () => {
    await sb.storage.from("photos").upload(`${w.a.id}/shop.jpg`, bytes("jpeg"));
    const { data } = await sb.storage.from("photos").createSignedUrl(`${w.a.id}/shop.jpg`, 60);
    const res = await w.fake.fetch(data!.signedUrl.replace(/token=[^&]+/, "token=forged"));
    expect(res.status).toBeGreaterThanOrEqual(400);
  });
});

describe("failNext", () => {
  let w: World;
  let sb: SupabaseClient;
  beforeEach(() => {
    w = world();
    w.fake.state.tables.visits = [{ id: 1 }];
    sb = client(w.fake, w.fake.tokenFor(w.a));
  });

  it("{status} fails exactly the next matching call, then the path works again", async () => {
    w.fake.failNext("/rest/v1/visits", { status: 500 });
    expect((await sb.from("visits").select("*")).status).toBe(500);
    const second = await sb.from("visits").select("*");
    expect(second.status).toBe(200);
    expect(second.data).toEqual([{ id: 1 }]);
  });

  // postgrest-js 2.120 retries GET/HEAD on 503/520 and on fetch errors (1 s backoff, X-Retry-Count),
  // so a one-shot 503 or timeout on a read is invisible to the caller unless `.retry(false)` is used.
  it("a one-shot 503 on a read is absorbed by the postgrest-js retry (two calls recorded)", async () => {
    w.fake.failNext("/rest/v1/visits", { status: 503 });
    const res = await sb.from("visits").select("*");
    expect(res.status).toBe(200);
    expect(w.fake.calls.filter((c) => c.path === "/rest/v1/visits")).toHaveLength(2);
  });

  it("with .retry(false) the injected 503 reaches the caller", async () => {
    w.fake.failNext("/rest/v1/visits", { status: 503 });
    expect((await sb.from("visits").select("*").retry(false)).status).toBe(503);
  });

  it("{timeout:true} makes the next matching call reject, once", async () => {
    w.fake.failNext("/rest/v1/visits", { timeout: true });
    await expect(w.fake.fetch(`${URL_}/rest/v1/visits`, { headers: { apikey: ANON, authorization: `Bearer ${w.fake.tokenFor(w.a)}` } })).rejects.toMatchObject({ name: "TimeoutError" });
    expect((await sb.from("visits").select("*")).status).toBe(200);
  });

  it("{timeout:true} surfaces as an error through supabase-js with .retry(false), not a hang", async () => {
    w.fake.failNext("/rest/v1/visits", { timeout: true });
    const res = await sb.from("visits").select("*").retry(false);
    expect(res.error).not.toBeNull();
    expect(res.data).toBeNull();
  });

  it("{timeout:true} on a write (POST, never retried) surfaces as an error", async () => {
    w.fake.failNext("/rest/v1/visits", { timeout: true });
    const res = await sb.from("visits").insert({ id: 2 });
    expect(res.error).not.toBeNull();
    expect(w.fake.state.tables.visits).toHaveLength(1);
  });

  it("does not fire for a non-matching path and stays armed for the matching one", async () => {
    w.fake.state.tables.shops = [];
    w.fake.failNext("/rest/v1/visits", { status: 500 });
    expect((await sb.from("shops").select("*")).status).toBe(200);
    expect((await sb.from("visits").select("*")).status).toBe(500);
    expect((await sb.from("visits").select("*")).status).toBe(200);
  });

  it("two queued failures fire in order, one per call", async () => {
    w.fake.failNext("/rest/v1/visits", { status: 500 });
    w.fake.failNext("/rest/v1/visits", { status: 502 });
    expect((await sb.from("visits").select("*")).status).toBe(500);
    expect((await sb.from("visits").select("*")).status).toBe(502);
    expect((await sb.from("visits").select("*")).status).toBe(200);
  });

  it("injects into auth too (sign-in outage)", async () => {
    w.fake.failNext("/auth/v1/token", { status: 503 });
    const { error } = await client(w.fake).auth.signInWithPassword({ email: "a@field.test", password: "pw-a" });
    expect(error?.status).toBe(503);
    const { error: again } = await client(w.fake).auth.signInWithPassword({ email: "a@field.test", password: "pw-a" });
    expect(again).toBeNull();
  });

  it("reset() clears pending failures", async () => {
    w.fake.failNext("/rest/v1/visits", { status: 500 });
    w.fake.reset();
    w.fake.setClock(() => T0);
    const u = w.fake.addUser({ email: "c@field.test", password: "p" });
    w.fake.state.tables.visits = [];
    expect((await client(w.fake, w.fake.tokenFor(u)).from("visits").select("*")).status).toBe(200);
  });
});

describe("call recording", () => {
  it("records method, path, search, apikey and Authorization for every call, including rejected ones", async () => {
    const w = world();
    w.fake.state.tables.visits = [{ id: 1 }];
    const { session } = await signIn(w.fake, "a@field.test", "pw-a");
    const sb = client(w.fake, session.access_token);
    await sb.from("visits").select("id").eq("id", 1);
    await sb.storage.from("photos").upload(`${w.a.id}/r.bin`, new Uint8Array([1]));
    await raw(w.fake, "/rest/v1/visits", { authorization: `Bearer ${session.access_token}` }); // 401, no apikey
    w.fake.failNext("/rest/v1/visits", { status: 500 });
    await sb.from("visits").select("id"); // injected failure

    const c = w.fake.calls;
    expect(c).toHaveLength(5);
    expect(c.map((x) => [x.method, x.path])).toEqual([
      ["POST", "/auth/v1/token"],
      ["GET", "/rest/v1/visits"],
      ["POST", `/storage/v1/object/photos/${w.a.id}/r.bin`],
      ["GET", "/rest/v1/visits"],
      ["GET", "/rest/v1/visits"],
    ]);
    expect(c[0]!.apikey).toBe(ANON);
    expect(c[1]!.apikey).toBe(ANON);
    expect(c[1]!.authorization).toBe(`Bearer ${session.access_token}`);
    expect(c[1]!.search).toContain("id=eq.1");
    expect(c[2]!.authorization).toBe(`Bearer ${session.access_token}`);
    expect(c[3]!.apikey).toBeNull();
    expect(c[4]!.authorization).toBe(`Bearer ${session.access_token}`);
  });

  it("records the parsed JSON body of a sign-in", async () => {
    const w = world();
    await signIn(w.fake, "a@field.test", "pw-a");
    expect(w.fake.calls[0]!.body).toMatchObject({ email: "a@field.test", password: "pw-a" });
  });
});

describe("isolation and concurrency", () => {
  it("parallel sign-ins and reads by two users never see each other's identity", async () => {
    const w = world();
    w.fake.rpc("whoami", (_a, ctx) => ctx.user?.id ?? null);
    const run = async (email: string, pw: string, id: string) => {
      const { session } = await signIn(w.fake, email, pw);
      const sb = client(w.fake, session.access_token);
      const out = await Promise.all(Array.from({ length: 20 }, () => sb.rpc("whoami")));
      return out.every((r) => r.data === id);
    };
    const res = await Promise.all([run("a@field.test", "pw-a", w.a.id), run("b@field.test", "pw-b", w.b.id)]);
    expect(res).toEqual([true, true]);
  });

  it("50 parallel inserts all land", async () => {
    const w = world();
    w.fake.state.tables.visits = [];
    const sb = client(w.fake, w.fake.tokenFor(w.a));
    await Promise.all(Array.from({ length: 50 }, (_, i) => sb.from("visits").insert({ id: i })));
    expect(w.fake.state.tables.visits).toHaveLength(50);
  });

  it("one failNext under 10 parallel calls fails exactly one of them", async () => {
    const w = world();
    w.fake.state.tables.visits = [];
    const sb = client(w.fake, w.fake.tokenFor(w.a));
    w.fake.failNext("/rest/v1/visits", { status: 500 });
    const out = await Promise.all(Array.from({ length: 10 }, () => sb.from("visits").select("*")));
    expect(out.filter((r) => r.status === 500)).toHaveLength(1);
  });

  it("two fakes are independent (users, tables, calls)", async () => {
    const one = world();
    const two = world();
    one.fake.state.tables.visits = [{ id: 1 }];
    two.fake.state.tables.visits = [];
    await client(one.fake, one.fake.tokenFor(one.a)).from("visits").insert({ id: 2 });
    expect(two.fake.state.tables.visits).toEqual([]);
    expect(two.fake.calls).toHaveLength(0);
    // a token from fake one is unknown to fake two
    const { status } = await client(two.fake, one.fake.tokenFor(one.a)).from("visits").select("*");
    expect(status).toBe(401);
  });

  it("two fakes created from the same seed object do not share rows", async () => {
    const seedState = { tables: { visits: [] as Row[] } };
    const one = createFake(seedState);
    const two = createFake(seedState);
    const u = one.addUser({ email: "u@field.test", password: "p" });
    await client(one, one.tokenFor(u)).from("visits").insert({ id: 1 });
    expect(two.state.tables.visits).toEqual([]);
    expect(seedState.tables.visits).toEqual([]);
  });

  it("seed() does not alias the caller's object (later writes do not leak back into it)", async () => {
    const fake = createFake();
    const seedState = { tables: { visits: [] as Row[] } };
    fake.seed(seedState);
    const u = fake.addUser({ email: "u@field.test", password: "p" });
    await client(fake, fake.tokenFor(u)).from("visits").insert({ id: 1 });
    expect(seedState.tables.visits).toEqual([]);
  });
});

describe("server.ts (node:http wrapper, AC3)", () => {
  let srv: ReturnType<typeof startServer>;
  let base: string;
  beforeEach(async () => {
    srv = startServer(0);
    await new Promise<void>((r) => (srv.server.listening ? r() : srv.server.once("listening", () => r())));
    base = `http://127.0.0.1:${(srv.server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise<void>((r) => srv.server.close(() => r()));
  });

  it("/__fake/health answers 200", async () => {
    expect((await fetch(`${base}/__fake/health`)).status).toBe(200);
  });

  it("/__fake/seed replaces state; a seeded user can sign in over HTTP and read seeded rows", async () => {
    srv.fake.state.tables.old = [{ id: 0 }];
    const id = "11111111-1111-1111-1111-111111111111";
    const res = await fetch(`${base}/__fake/seed`, {
      method: "POST",
      body: JSON.stringify({
        users: [{ id, email: "s@field.test", password: "pw", app_metadata: { role: "officer" }, user_metadata: {} }],
        tables: { visits: [{ id: 7 }] },
      }),
    });
    expect(res.status).toBe(204);
    expect(srv.fake.state.tables.old).toBeUndefined();
    const sb = createClient(base, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
    const { error } = await sb.auth.signInWithPassword({ email: "s@field.test", password: "pw" });
    expect(error).toBeNull();
    const { data } = await sb.from("visits").select("id");
    expect(data).toEqual([{ id: 7 }]);
  });

  it("/__fake/reset empties state and calls", async () => {
    await fetch(`${base}/rest/v1/visits`);
    await fetch(`${base}/__fake/reset`, { method: "POST" });
    expect(srv.fake.calls).toHaveLength(0);
    expect(srv.fake.state.users).toEqual([]);
  });

  it("unknown control route → 404, and /rest without apikey → 401 over HTTP", async () => {
    expect((await fetch(`${base}/__fake/nope`)).status).toBe(404);
    expect((await fetch(`${base}/rest/v1/visits`)).status).toBe(401);
  });

  it("a timeout failure over HTTP becomes 504, once", async () => {
    srv.fake.failNext("/rest/v1/visits", { timeout: true });
    expect((await fetch(`${base}/rest/v1/visits`)).status).toBe(504);
    expect((await fetch(`${base}/rest/v1/visits`)).status).toBe(401);
  });
});
