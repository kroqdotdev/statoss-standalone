import { and, asc, eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { env } from "./env";
import { hostBase, type PageRouteContext } from "./page-routes";
import { visiblePage } from "./page-visibility";
import { setting } from "./settings";
import {
  findPageByHost,
  findPageBySlug,
  servedPageByHost,
  type PageWithMonitors,
} from "./status-data";

/**
 * The host the proxy names when a request came in on the app's own address
 * and asks for "/" or a path next to a page. It is not a hostname anyone can
 * own, so no custom domain can be mistaken for it.
 */
export const APP_HOST = "_app";

/**
 * The status page shown at the root of the app's own address: the page the
 * homePage setting names, or the only public page when there is exactly
 * one. None means "/" opens the dashboard.
 */
export function homePage(): PageWithMonitors | undefined {
  const chosen = setting("homePage").trim().toLowerCase();
  if (chosen === "dashboard") return undefined;
  if (chosen !== "") return findPageBySlug(chosen);
  const pages = getDrizzle()
    .select({ slug: statusPage.slug })
    .from(statusPage)
    .where(and(visiblePage, eq(statusPage.isPrivate, false)))
    .orderBy(asc(statusPage.createdAt))
    .limit(2)
    .all();
  return pages.length === 1 ? findPageBySlug(pages[0].slug) : undefined;
}

/** The page a host route serves: the front page on the app's own address. */
export function pageAtHost(host: string): PageWithMonitors | undefined {
  const name = host.toLowerCase();
  return name === APP_HOST ? homePage() : findPageByHost(name);
}

/** What the routes next to a page need: the page and where visitors see it. */
export function hostContext(host: string): PageRouteContext {
  const name = host.toLowerCase();
  if (name === APP_HOST) return { page: homePage(), base: env.appUrl };
  return { page: servedPageByHost(name), base: hostBase(name) };
}
