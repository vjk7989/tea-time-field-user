import type { NextConfig } from "next";

const staticHeaders = [
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "same-origin" },
  { key: "Permissions-Policy", value: "camera=(self), microphone=(self), geolocation=(self)" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
];

const nextConfig: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: process.cwd(),
  poweredByHeader: false,
  experimental: { serverActions: { bodySizeLimit: "22mb" } },
  images: { remotePatterns: [] },
  async headers() {
    return [
      { source: "/:path*", headers: staticHeaders },
      {
        // no-store everywhere except static assets and icons
        source: "/((?!_next/static/|icons(?:/|$)).*)",
        headers: [{ key: "Cache-Control", value: "no-store" }],
      },
    ];
  },
};

export default nextConfig;
