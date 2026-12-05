import { env } from "@/lib/env";

export const dynamic = "force-dynamic";

export function GET(): Response {
  const { ANDROID_PACKAGE_NAME: name, ANDROID_CERT_SHA256: certs } = env();
  if (!name || !certs) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  const body = [
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: { namespace: "android_app", package_name: name, sha256_cert_fingerprints: certs.split(",").map((s) => s.trim()) },
    },
  ];
  return Response.json(body, { headers: { "cache-control": "no-store" } });
}
