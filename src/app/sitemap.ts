import type { MetadataRoute } from "next";
import { DOCS_GROUPS } from "@/components/docs/sections";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { env } from "@/lib/env";
import { visiblePage } from "@/lib/page-visibility";
import { inSitemap, pageUrl } from "@/lib/pages";

export const dynamic = "force-dynamic";

/** The docs, and every public status page at its own address. */
export default function sitemap(): MetadataRoute.Sitemap {
  const base = env.appUrl;
  const docs: MetadataRoute.Sitemap = DOCS_GROUPS.flatMap(
    (g) => g.sections,
  ).map((s) => ({
    url: `${base}${s.href}`,
    changeFrequency: "monthly" as const,
    priority: s.href === "/docs" ? 0.7 : 0.6,
  }));
  const pages = getDrizzle()
    .select({
      slug: statusPage.slug,
      customDomain: statusPage.customDomain,
      createdAt: statusPage.createdAt,
      noindex: statusPage.noindex,
      passwordHash: statusPage.passwordHash,
      isPrivate: statusPage.isPrivate,
    })
    .from(statusPage)
    .where(visiblePage)
    .all()
    // Pages that asked to stay out, and pages behind a password or a
    // sign-in, are not listed.
    .filter(inSitemap)
    .map((p) => ({
      url: pageUrl(p),
      lastModified: p.createdAt,
      changeFrequency: "hourly" as const,
      priority: 0.5,
    }));
  return [...docs, ...pages];
}
