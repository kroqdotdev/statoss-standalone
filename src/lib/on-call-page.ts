import { and, asc, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { alertSource, project, statusPage, type StatusPage } from "@/db/schema";
import { newId } from "./ids";
import { visiblePage } from "./page-visibility";

/**
 * A project's on-call page: where on-call opens a project's alerts when
 * the project has no status page of its own.
 *
 * On-call lives on a status page: its sources, alerts, numbers, escalation
 * policy, acknowledgement timeout, repeats and destinations are all the
 * page's. A project with apps but no status page gets one row of its own
 * for that, a status_page marked internal, made the first time something
 * in the project needs on-call. It has no monitors and is never served,
 * listed or counted as a status page (src/lib/page-visibility.ts).
 *
 * The rule, which onCallPageOf follows:
 * 1. A project whose on-call page already holds sources keeps using it,
 *    even once a status page has been added, so the keys senders were
 *    given keep working. Moving its sources and alerts is not done.
 * 2. Otherwise the project's oldest status page.
 * 3. Otherwise its on-call page, made on the first call.
 *
 * The on-call page belongs to its project for good: it never makes a
 * project of its own, is not moved with movePage, and goes only when its
 * project goes (src/lib/projects.ts).
 */

/** What a page's name may hold; the on-call page's is cut to fit. */
const NAME_MAX = 120;

/**
 * The on-call page's address. A public slug is lowercase letters, digits
 * and hyphens (SLUG_PATTERN in src/lib/pages.ts); the underscore keeps
 * this one out of their way, and the id keeps it unique.
 */
export function onCallSlug(pageId: string): string {
  return `oncall_${pageId}`;
}

/** A project's on-call page, without making one. */
export function projectOnCallPage(
  db: Pick<Db, "select">,
  projectId: string,
): StatusPage | undefined {
  return db
    .select()
    .from(statusPage)
    .where(
      and(eq(statusPage.projectId, projectId), eq(statusPage.internal, true)),
    )
    .orderBy(asc(statusPage.createdAt), asc(statusPage.id))
    .get();
}

/** Whether a page has any on-call source. */
function holdsSources(db: Pick<Db, "select">, pageId: string): boolean {
  return (
    db
      .select({ id: alertSource.id })
      .from(alertSource)
      .where(eq(alertSource.pageId, pageId))
      .get() !== undefined
  );
}

/** The project's oldest status page, never its on-call page. */
function oldestVisible(
  db: Pick<Db, "select">,
  teamId: string,
  projectId: string,
): StatusPage | undefined {
  return db
    .select()
    .from(statusPage)
    .where(
      and(
        eq(statusPage.projectId, projectId),
        eq(statusPage.userId, teamId),
        visiblePage,
      ),
    )
    .orderBy(asc(statusPage.createdAt), asc(statusPage.id))
    .get();
}

/**
 * The page the rule picks from what is there, without making one:
 * undefined when onCallPageOf would make the project's on-call page.
 */
export function onCallPageFound(
  db: Pick<Db, "select">,
  teamId: string,
  projectId: string,
): StatusPage | undefined {
  const own = projectOnCallPage(db, projectId);
  if (own && holdsSources(db, own.id)) return own;
  return oldestVisible(db, teamId, projectId) ?? own;
}

/**
 * Every on-call page's creation date: far later than any status page's.
 * Releases from before on-call pages pick the pages the server keeps checked
 * by age, oldest first; an on-call page made before a team's status page
 * would otherwise take the status page's place after a rollback.
 */
export const ON_CALL_CREATED = Date.UTC(9999, 0, 1);

/**
 * The page on-call of a project opens alerts on, by the rule above; the
 * on-call page is made when the project has none and no status page.
 * Undefined when the project is not the team's.
 */
export function onCallPageOf(
  db: Db,
  teamId: string,
  projectId: string,
): StatusPage | undefined {
  const owned = db
    .select({ id: project.id })
    .from(project)
    .where(and(eq(project.id, projectId), eq(project.teamId, teamId)))
    .get();
  if (!owned) return undefined;
  const found = onCallPageFound(db, teamId, projectId);
  if (found) return found;
  // Read again under the write lock, so two calls at once make one page.
  return db.transaction(
    (tx) => {
      const p = tx
        .select({ id: project.id, name: project.name })
        .from(project)
        .where(and(eq(project.id, projectId), eq(project.teamId, teamId)))
        .get();
      if (!p) return undefined;
      const there = onCallPageFound(tx, teamId, projectId);
      if (there) return there;
      const id = newId();
      tx.insert(statusPage)
        .values({
          id,
          userId: teamId,
          projectId: p.id,
          // Read as itself wherever a page name is said: mail, the audit log.
          name: `On-call for ${p.name}`.slice(0, NAME_MAX),
          slug: onCallSlug(id),
          internal: true,
          // Nothing of a status page applies: kept out of reports and
          // search engines should anything ever list it.
          monthlyReport: false,
          noindex: true,
          // A release from before on-call pages reads it as a status page:
          // private, it then asks for a viewer's sign-in rather than
          // showing the project's name to anyone.
          isPrivate: true,
          // Last of the team's pages by age: a release from before on-call
          // pages keeps the oldest pages up to the page limit checked,
          // and must never keep this one in place of a real status page.
          createdAt: new Date(ON_CALL_CREATED),
        })
        .run();
      return tx.select().from(statusPage).where(eq(statusPage.id, id)).get();
    },
    { behavior: "immediate" },
  );
}
