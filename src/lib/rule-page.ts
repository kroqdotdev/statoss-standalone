import { and, asc, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { project, statusPage, type App } from "@/db/schema";
import { onCallPageFound, onCallPageOf } from "./on-call-page";
import { onCallFor } from "./on-call-place";
import { visiblePage } from "./page-visibility";

/**
 * Which page an issue or log alert rule opens its alerts on. Any of the
 * team's status pages, or the on-call of the app's own project: a project
 * with no status page has its on-call page (src/lib/on-call-page.ts) for
 * that, made when the first rule that needs it is saved, never on reading
 * a form. Until then the form and the API name it PROJECT_ON_CALL.
 *
 * An app in no project (from before projects) has no project's on-call to
 * offer: its rules need one of the team's status pages, as before.
 */

/** The project's on-call before its page is made, as forms and the API send it. */
export const PROJECT_ON_CALL = "project";

/** A page a rule can be on, as its form offers it. */
export interface RulePageChoice {
  /** The page's id, or PROJECT_ON_CALL for an on-call page not made yet. */
  id: string;
  /** A status page's name, or "On-call for Shop". */
  name: string;
  /** Whether the page sends alerts. */
  alertsOn: boolean;
  /** The project's on-call page rather than a status page. */
  internal: boolean;
}

function projectName(
  db: Pick<Db, "select">,
  teamId: string,
  projectId: string,
): string | undefined {
  return db
    .select({ name: project.name })
    .from(project)
    .where(and(eq(project.id, projectId), eq(project.teamId, teamId)))
    .get()?.name;
}

/** A page of the team, status page or on-call page. */
function teamPage(db: Pick<Db, "select">, teamId: string, pageId: string) {
  return db
    .select({
      id: statusPage.id,
      name: statusPage.name,
      alertsOn: statusPage.alertsEnabled,
      internal: statusPage.internal,
      projectId: statusPage.projectId,
    })
    .from(statusPage)
    .where(and(eq(statusPage.id, pageId), eq(statusPage.userId, teamId)))
    .get();
}

/**
 * The on-call of the app's project as a choice: its on-call page when it
 * has one, else the page that would be made when the project has no status
 * page. Undefined when the project's on-call is one of its status pages,
 * which are offered anyway, or the app is in no project.
 */
function projectChoice(
  db: Pick<Db, "select">,
  a: Pick<App, "teamId" | "projectId">,
): RulePageChoice | undefined {
  if (!a.projectId) return undefined;
  const name = projectName(db, a.teamId, a.projectId);
  if (name === undefined) return undefined;
  const found = onCallPageFound(db, a.teamId, a.projectId);
  if (found && !found.internal) return undefined;
  return {
    id: found?.id ?? PROJECT_ON_CALL,
    name: onCallFor(name),
    alertsOn: found?.alertsEnabled ?? true,
    internal: true,
  };
}

/**
 * The pages a rule of the app can open alerts on: the team's status pages
 * by name, then the on-call of the app's project. `current` is the page
 * the rule is on now, kept as a choice wherever it is.
 */
export function rulePageChoices(
  db: Pick<Db, "select">,
  a: Pick<App, "teamId" | "projectId">,
  current?: string,
): RulePageChoice[] {
  const pages: RulePageChoice[] = db
    .select({
      id: statusPage.id,
      name: statusPage.name,
      alertsOn: statusPage.alertsEnabled,
    })
    .from(statusPage)
    .where(and(eq(statusPage.userId, a.teamId), visiblePage))
    .orderBy(asc(statusPage.name))
    .all()
    .map((p) => ({ ...p, internal: false }));
  const own = projectChoice(db, a);
  if (own) pages.push(own);
  if (current && !pages.some((p) => p.id === current)) {
    const page = teamPage(db, a.teamId, current);
    if (page)
      pages.push({
        id: page.id,
        name: page.internal
          ? onCallFor(
              (page.projectId && projectName(db, a.teamId, page.projectId)) ||
                page.name,
            )
          : page.name,
        alertsOn: page.alertsOn,
        internal: page.internal,
      });
  }
  return pages;
}

/**
 * The page a new rule of the app starts on: the page the app shows on,
 * else its project's on-call, else the first of the team's pages.
 */
export function rulePageStart(
  db: Pick<Db, "select">,
  a: Pick<App, "teamId" | "projectId" | "pageId">,
  choices: readonly RulePageChoice[],
): string {
  if (a.pageId && choices.some((c) => c.id === a.pageId)) return a.pageId;
  if (a.projectId) {
    const found = onCallPageFound(db, a.teamId, a.projectId);
    if (found) return found.id;
    if (choices.some((c) => c.id === PROJECT_ON_CALL)) return PROJECT_ON_CALL;
  }
  return choices[0]?.id ?? "";
}

/**
 * Whether a rule of the app may name the page: one of the team's status
 * pages, its project's on-call (PROJECT_ON_CALL or the page), or `keep`,
 * the page the rule is on now. Reads only.
 */
export function rulePageAllowed(
  db: Pick<Db, "select">,
  a: Pick<App, "teamId" | "projectId">,
  pageId: string,
  keep?: string,
): boolean {
  if (pageId === PROJECT_ON_CALL)
    return (
      a.projectId !== null &&
      projectName(db, a.teamId, a.projectId) !== undefined
    );
  const page = teamPage(db, a.teamId, pageId);
  if (!page) return false;
  return !page.internal || page.projectId === a.projectId || page.id === keep;
}

/**
 * The page's id for the rule's source, making the project's on-call page
 * for PROJECT_ON_CALL. Call after rulePageAllowed and every other check,
 * so a refused rule makes nothing.
 */
export function rulePageId(
  db: Db,
  a: Pick<App, "teamId" | "projectId">,
  pageId: string,
): string | undefined {
  if (pageId !== PROJECT_ON_CALL) return pageId;
  if (!a.projectId) return undefined;
  return onCallPageOf(db, a.teamId, a.projectId)?.id;
}
