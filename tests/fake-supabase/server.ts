// Runs the fake Supabase on 127.0.0.1:54329 for Playwright: `node tests/fake-supabase/server.ts`.
// /__fake/* are test-only control routes and never part of the app.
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
