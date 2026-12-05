import { clientIp, RateLimiter } from "@/lib/security";
import { challengeOf, claimBody, json, newToken, parseBody, rpc, tokenHash, unavailable } from "@/lib/tracker";

export const dynamic = "force-dynamic";

const limiter = new RateLimiter(60, 60_000);

export async function POST(req: Request): Promise<Response> {
  const rl = limiter.hit(clientIp(req.headers));
  if (!rl.ok) return json(429, { error: "rate_limited" }, { "retry-after": String(rl.retryAfter) });
  const body = await parseBody(req, claimBody);
  if (body instanceof Response) return body;

  const token = newToken();
  const { data, error } = await rpc("claim_tracker", { p_device_id: body.device_id, p_challenge: challengeOf(body.secret), p_token_hash: tokenHash(token) });
  if (error) return unavailable();
  return data === true ? json(200, { token }) : json(202, { pending: true });
}
