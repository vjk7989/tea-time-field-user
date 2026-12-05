import { clientIp, RateLimiter } from "@/lib/security";
import { bearerToken, json, parseBody, pingsBody, rpc, tokenHash, unavailable } from "@/lib/tracker";

export const dynamic = "force-dynamic";

const limiter = new RateLimiter(30, 60_000);

export async function POST(req: Request): Promise<Response> {
  const rl = limiter.hit(clientIp(req.headers));
  if (!rl.ok) return json(429, { error: "rate_limited" }, { "retry-after": String(rl.retryAfter) });
  const token = bearerToken(req);
  if (!token) return json(401, { error: "unauthorized" });
  const body = await parseBody(req, pingsBody);
  if (body instanceof Response) return body;

  const { data, error } = await rpc("tracker_add_pings", { p_token_hash: tokenHash(token), p_points: body.points });
  if (error) {
    if (error.code === "P0001" && error.message === "bad_token") return json(401, { error: "unauthorized" });
    return unavailable();
  }
  return json(200, data);
}
