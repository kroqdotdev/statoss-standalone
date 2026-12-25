import { eq } from "drizzle-orm";
import type { Db } from "@/db";
import { statusPage, type StatusPage } from "@/db/schema";
import { slugBase } from "./page-routes";
import { pageUrl, publicPageUrl } from "./pages";

/*
 * A private page's viewer signing in through the team's single sign-on. The sign-in happens on the app's own host, where the
 * identity provider answers; the page may be on another (its subdomain or
 * a custom domain), so a one-time token hands the viewer over to it
 * (src/app/api/viewers/sso).
 */

/** A private page by id. */
export function privatePageById(
  db: Db,
  id: string | null,
): StatusPage | undefined {
  if (!id) return undefined;
  const page = db.select().from(statusPage).where(eq(statusPage.id, id)).get();
  return page?.isPrivate ? page : undefined;
}

/**
 * The address a viewer came in on, when it is one of the page's own: its
 * /s/ path, its subdomain, or its custom domain. Anything else is not
 * handed a token.
 */
export function viewerBase(
  page: StatusPage,
  from: string | null,
): string | null {
  if (!from) return null;
  const given = from.replace(/\/$/, "");
  const own = [
    slugBase(page.slug),
    publicPageUrl(page.slug),
    pageUrl(page),
  ].map((b) => b.replace(/\/$/, ""));
  return own.includes(given) ? given : null;
}

export {
  newViewerSsoNonce,
  VIEWER_SSO_COOKIE,
  viewerSsoCookie,
  viewerSsoCookieCleared,
  viewerSsoNonceMatches,
} from "./page-viewers";
