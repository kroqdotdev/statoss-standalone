import type { MetadataRoute } from "next";
import { env } from "@/lib/env";

/**
 * The docs and the public status pages are open to crawlers; the dashboard
 * and the API are not. The sign-in forms carry a noindex tag instead of a
 * rule here, since a crawler blocked by robots.txt cannot see the tag and
 * may still list the address.
 */
export const dynamic = "force-dynamic";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: "*", allow: "/", disallow: ["/app", "/api"] }],
    sitemap: `${env.appUrl}/sitemap.xml`,
  };
}
