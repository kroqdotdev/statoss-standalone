import { env } from "./env";
import { pageUrl, type PageAddress } from "./pages";
import { eq } from "drizzle-orm";
import type { Db } from "@/db";
import { project, type StatusPage } from "@/db/schema";

/**
 * How on-call names and links the page an alert, a source or a rule is
 * on. A status page by its name and its dashboard; a project's on-call
 * page (src/lib/on-call-page.ts) by its project, since it is no status
 * page: "On-call for Shop" where a name stands alone, and its settings
 * under On-call, since /app/<its id> is no page to open.
 */

/** A page as on-call names it. */
export interface OnCallPlace {
  id: string;
  name: string;
  internal: boolean;
  projectId: string | null;
  /** The project's name, read with the page; needed for an on-call page. */
  projectName: string | null;
}

/** "On-call for Shop". */
export function onCallFor(projectName: string): string {
  return `On-call for ${projectName}`;
}

/** Where a project's on-call page is set up: who is told, who is paged. */
export function onCallSettingsPath(projectId: string): string {
  return `/app/on-call/projects/${encodeURIComponent(projectId)}`;
}

/**
 * The name in a sentence or a list beside other pages: a status page's
 * own, an on-call page's project's.
 */
export function placeName(p: OnCallPlace): string {
  return p.internal ? (p.projectName ?? p.name) : p.name;
}

/** The name standing alone, as a title or an option: "On-call for Shop". */
export function placeTitle(p: OnCallPlace): string {
  return p.internal ? onCallFor(p.projectName ?? p.name) : p.name;
}

/**
 * Where a rule's or a source's alerts open, as a list row says it: "On
 * Shop EU." or "On-call for Shop."
 */
export function placeLine(p: OnCallPlace): string {
  return p.internal ? `${placeTitle(p)}.` : `On ${p.name}.`;
}

/** Where a link to it goes: the status page, or the project's on-call. */
export function placeHref(p: OnCallPlace): string {
  return p.internal && p.projectId
    ? onCallSettingsPath(p.projectId)
    : `/app/${encodeURIComponent(p.id)}`;
}

/** A page already read, as on-call names it: its project read for an on-call page. */
export function placeOf(
  db: Pick<Db, "select">,
  page: Pick<StatusPage, "id" | "name" | "internal" | "projectId">,
): OnCallPlace {
  const projectName =
    page.internal && page.projectId
      ? (db
          .select({ name: project.name })
          .from(project)
          .where(eq(project.id, page.projectId))
          .get()?.name ?? null)
      : null;
  return {
    id: page.id,
    name: page.name,
    internal: page.internal,
    projectId: page.projectId,
    projectName,
  };
}

/** The alerts list of the page: a status page's own, an on-call page's project's. */
export function placeAlertsHref(p: OnCallPlace): string {
  return p.internal && p.projectId
    ? `/app/on-call?project=${encodeURIComponent(p.projectId)}`
    : `/app/on-call?page=${encodeURIComponent(p.id)}`;
}

/**
 * The page link an alert message carries: the public page, or for a
 * project's on-call (which has none) On-call filtered to the project,
 * called by that name instead of "Status page".
 */
export function alertPageLink(
  page: PageAddress & Pick<StatusPage, "internal" | "projectId">,
): { pageUrl: string; pageLabel?: string } {
  if (page.internal && page.projectId)
    return {
      pageUrl: `${env.appUrl.replace(/\/$/, "")}/app/on-call?project=${encodeURIComponent(page.projectId)}`,
      pageLabel: "On-call",
    };
  return { pageUrl: pageUrl(page) };
}
