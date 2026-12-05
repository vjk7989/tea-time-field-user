import { clientIp, RateLimiter } from "@/lib/security";
import { bearerToken, json, rpc, tokenHash, unavailable } from "@/lib/tracker";

export const dynamic = "force-dynamic";

const limiter = new RateLimiter(30, 60_000);

export async function GET(req: Request): Promise<Response> {
  const rl = limiter.hit(clientIp(req.headers));
  if (!rl.ok) return json(429, { error: "rate_limited" }, { "retry-after": String(rl.retryAfter) });
  const token = bearerToken(req);
  if (!token) return json(401, { error: "unauthorized" });

  const { data, error } = await rpc("tracker_status", { p_token_hash: tokenHash(token) });
  if (error) return unavailable();
  if (data === null || typeof data !== "object") return json(401, { error: "unauthorized" });
  return json(200, data);
}
