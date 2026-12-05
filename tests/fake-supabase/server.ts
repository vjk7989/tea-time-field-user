// Runs the fake Supabase on 127.0.0.1:54329 for Playwright: `node tests/fake-supabase/server.ts`.
// /__fake/* are test-only control routes and never part of the app.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import path from "node:path";
import { createFake, type Fake } from "./handler.ts";

export const FAKE_PORT = Number(process.env.E2E_FAKE_PORT) || 54329;


/** Stand-ins for SQL functions the e2e app calls. Mirrors start_work (004_checkin.sql): range, accuracy and 120 s freshness checks, idempotent. */
function registerStubs(fake: Fake) {
  fake.rpc("start_work", (a, { user }) => {
    const rows = (fake.state.tables.employee_today_v ??= []);
    const row = rows.find((r) => r.id === user?.id);
    if (!row?.checked_in_at) throw new Error("not_checked_in");
    if (row.work_ended_at) throw new Error("day_finished");
    if (row.work_started_at) return row.work_started_at;
    const lat = Number(a.p_lat);
    const lng = Number(a.p_lng);
    const acc = Number(a.p_accuracy);
    const fix = Date.parse(String(a.p_fix_at));
    if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180) || (Math.abs(lat) < 0.01 && Math.abs(lng) < 0.01) || !(acc > 0 && acc <= 100) || !(fix >= Date.now() - 120_000 && fix <= Date.now() + 60_000)) throw new Error("bad_input");
    const started = new Date().toISOString();
    row.work_started_at = started;
    row.status = "working";
    return started;
  });
  // Stand-in for record_visit (005_record_visit.sql): working officers only, idempotent on client_key; the visit lands in visits_v.
  fake.rpc("record_visit", (a, { user }) => {
    const day = (fake.state.tables.employee_today_v ??= []).find((r) => r.id === user?.id);
    if (!day?.work_started_at) throw new Error("not_started");
    if (day.work_ended_at) throw new Error("day_finished");
    const rows = (fake.state.tables.visits_v ??= []);
    const dup = rows.find((r) => r.client_key === a.p_client_key);
    if (dup) return { visit_id: dup.id, duplicate: true, seen_before: null };
    if (!Array.isArray(a.p_photos) || a.p_photos.length !== 3) throw new Error("bad_photos");
    const id = randomUUID();
    rows.push({
      id,
      client_key: a.p_client_key,
      officer_id: user?.id,
      work_date: new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10),
      created_at: new Date().toISOString(),
      shop_name: a.p_shop_name,
      shopkeeper_name: a.p_shopkeeper_name,
      outcome: a.p_outcome,
      order_value: a.p_order_value,
      audio_path: a.p_audio_path,
    });
    return { visit_id: id, duplicate: false, seen_before: null };
  });
  // Stand-in for finish_work (007_daily_report.sql): ends a started day and writes one report; a repeat call returns it unchanged.
  fake.rpc("finish_work", (_a, { user }) => {
    const day = (fake.state.tables.employee_today_v ??= []).find((r) => r.id === user?.id);
    if (!day?.work_started_at) throw new Error("not_started");
    const date = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const reports = (fake.state.tables.daily_reports ??= []);
    const old = reports.find((r) => r.officer_id === user?.id && r.work_date === date);
    if (old) return old;
    day.work_ended_at ??= new Date().toISOString();
    day.status = "finished";
    const mine = (fake.state.tables.visits_v ??= []).filter((r) => r.officer_id === user?.id && r.work_date === date);
    const orders = mine.filter((r) => r.outcome === "order");
    const times = mine.map((r) => String(r.created_at)).sort();
    const row = {
      id: randomUUID(),
      officer_id: user?.id,
      work_date: date,
      sent_via: "finish",
      sent_at: new Date().toISOString(),
      summary: {
        visits: mine.length,
        orders: orders.length,
        order_value: orders.reduce((n, r) => n + Number(r.order_value ?? 0), 0),
        km: 0,
        first_visit_at: times[0] ?? null,
        last_visit_at: times.at(-1) ?? null,
      },
    };
    reports.push(row);
    return row;
  });
}

export function startServer(port = FAKE_PORT) {
  const fake = createFake();
  registerStubs(fake);
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      const url = `http://127.0.0.1:${port}${req.url ?? "/"}`;
      if (url.includes("/__fake/")) {
        const route = new URL(url).pathname;
        if (route === "/__fake/health") {
          res.writeHead(200).end("ok");
        } else if (route === "/__fake/seed" && req.method === "POST") {
          fake.seed(JSON.parse(body.toString("utf8") || "{}"));
          registerStubs(fake);
          res.writeHead(204).end();
        } else if (route === "/__fake/reset" && req.method === "POST") {
          fake.reset();
          registerStubs(fake);
          res.writeHead(204).end();
        } else {
          res.writeHead(404).end();
        }
        return;
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const out = await fake.handle(new Request(url, { method: req.method, headers, body: hasBody ? body : undefined }));
      res.writeHead(out.status, Object.fromEntries(out.headers));
      res.end(Buffer.from(await out.arrayBuffer()));
    } catch {
      res.writeHead(504).end();
    }
  });
  server.listen(port, "127.0.0.1");
  return { server, fake };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  startServer();
}
