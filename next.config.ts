import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // src/proxy.ts makes the trailing-slash redirect itself, except under
  // /api/0/, where sentry-cli posts to paths ending in a slash and follows
  // no redirect.
  skipTrailingSlashRedirect: true,
  serverExternalPackages: ["better-sqlite3"],
  // The oldest a prebuilt page may get: a CDN may serve it stale for this
  // long less its refresh time while it fetches a new one, and past it Next
  // renders afresh rather than serve it. Next's default is a year; a page
  // that old would point at scripts an earlier release removed.
  expireTime: 7200,
  // No page uses next/image, so the server needs no sharp, whose binary is
  // the only part of the build besides SQLite's that differs per platform.
  images: { unoptimized: true },
  // The migrations run on boot, so the standalone bundle must carry them.
  outputFileTracingIncludes: { "/**": ["./drizzle/**"] },
  // The server runs its compiled bundles and reads no file under src. The
  // image copies the Uptime Kuma importer's sources on its own.
  outputFileTracingExcludes: {
    "/**": ["./src/**"],
    "next-server": ["**/node_modules/{sharp,@img}{,/**}"],
  },
  // The dashboard, the sign-in pages and the OAuth consent page must not
  // be framed by another site (clickjacking on delete or Allow buttons).
  // Status pages stay embeddable.
  async headers() {
    const deny = [{ key: "X-Frame-Options", value: "DENY" }];
    return [
      "/app/:path*",
      "/login/:path*",
      "/signup",
      "/check-email",
      "/forgot-password",
      "/reset-password",
      "/invite/:path*",
      "/oauth/:path*",
      "/sso/:path*",
      "/alerts/:path*",
    ].map((source) => ({ source, headers: deny }));
  },
};

export default nextConfig;
