import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "@/db";
import {
  alert,
  app,
  incident,
  incidentAlert,
  incidentIssue,
  issue,
  statusPage,
  type Alert,
  type Incident,
  type Issue,
  type StatusPage,
} from "@/db/schema";
import {
  openIncident,
  type IncidentError,
  type OpenIncidentInput,
} from "./incident-ops";

/**
 * On-call: incidents and the alerts and issues behind them. An alert or
 * an issue opens an incident, internal by default, or is added to one
 * already open; several can share one. Neither resolves the other.
 */

/** Links an alert to an open incident on its page. False otherwise. */
export function linkAlert(
  db: Db,
  incidentId: string,
  alertId: string,
  now: number,
): boolean {
  const row = db
    .select({
      pageId: incident.pageId,
      kind: incident.kind,
      resolvedAt: incident.resolvedAt,
    })
    .from(incident)
    .where(eq(incident.id, incidentId))
    .get();
  const a = db
    .select({ pageId: alert.pageId })
    .from(alert)
    .where(eq(alert.id, alertId))
    .get();
  if (
    !row ||
    !a ||
    row.pageId !== a.pageId ||
    row.kind !== "incident" ||
    row.resolvedAt !== null
  )
    return false;
  db.insert(incidentAlert)
    .values({ incidentId, alertId, createdAt: now })
    .onConflictDoNothing()
    .run();
  return true;
}

export function unlinkAlert(db: Db, incidentId: string, alertId: string): void {
  db.delete(incidentAlert)
    .where(
      and(
        eq(incidentAlert.incidentId, incidentId),
        eq(incidentAlert.alertId, alertId),
      ),
    )
    .run();
}

/** The alerts linked to an incident, in the order they were added. */
export function incidentAlerts(db: Db, incidentId: string): Alert[] {
  return db
    .select({ a: alert })
    .from(incidentAlert)
    .innerJoin(alert, eq(alert.id, incidentAlert.alertId))
    .where(eq(incidentAlert.incidentId, incidentId))
    .orderBy(asc(incidentAlert.createdAt))
    .all()
    .map((r) => r.a);
}

/** The incidents an alert is linked to, newest first. */
export function alertIncidents(db: Db, alertId: string): Incident[] {
  return db
    .select({ i: incident })
    .from(incidentAlert)
    .innerJoin(incident, eq(incident.id, incidentAlert.incidentId))
    .where(eq(incidentAlert.alertId, alertId))
    .orderBy(desc(incident.startedAt))
    .all()
    .map((r) => r.i);
}

/** A page's open incidents an alert can be added to, newest first. */
export function openIncidentsOnPage(db: Db, pageId: string): Incident[] {
  return db
    .select()
    .from(incident)
    .where(
      and(
        eq(incident.pageId, pageId),
        eq(incident.kind, "incident"),
        isNull(incident.resolvedAt),
      ),
    )
    .orderBy(desc(incident.startedAt))
    .all();
}

/**
 * Opens an incident from an alert and links them. Internal unless asked
 * otherwise; a public one tells subscribers as any opened incident does.
 */
export function openIncidentFromAlert(
  db: Db,
  page: StatusPage,
  a: Alert,
  input: OpenIncidentInput,
  now: number,
): { incident: Incident } | IncidentError {
  if (a.pageId !== page.id) return { error: "That alert is on another page." };
  const made = openIncident(
    db,
    page,
    { ...input, internal: input.internal ?? true },
    now,
  );
  if ("error" in made) return made;
  linkAlert(db, made.incident.id, a.id, now);
  return { incident: made.incident };
}

/**
 * Links an issue to an open incident on one of its team's pages, with the
 * issue's open alerts on that page. False otherwise.
 */
export function linkIssue(
  db: Db,
  incidentId: string,
  it: Issue,
  now: number,
): boolean {
  const row = db
    .select({
      pageId: incident.pageId,
      kind: incident.kind,
      resolvedAt: incident.resolvedAt,
      teamId: statusPage.userId,
    })
    .from(incident)
    .innerJoin(statusPage, eq(statusPage.id, incident.pageId))
    .where(eq(incident.id, incidentId))
    .get();
  const owner = db
    .select({ teamId: app.teamId })
    .from(app)
    .where(eq(app.id, it.appId))
    .get();
  if (
    !row ||
    !owner ||
    row.teamId !== owner.teamId ||
    row.kind !== "incident" ||
    row.resolvedAt !== null
  )
    return false;
  db.insert(incidentIssue)
    .values({ incidentId, issueId: it.id, createdAt: now })
    .onConflictDoNothing()
    .run();
  for (const a of db
    .select({ id: alert.id })
    .from(alert)
    .where(
      and(
        eq(alert.via, "issue"),
        eq(alert.dedupKey, it.id),
        eq(alert.pageId, row.pageId),
        isNull(alert.resolvedAt),
      ),
    )
    .all())
    linkAlert(db, incidentId, a.id, now);
  return true;
}

/** The issues linked to an incident, in the order they were added. */
export function incidentIssues(
  db: Db,
  incidentId: string,
): Array<{ id: string; num: number; title: string; slug: string }> {
  return db
    .select({
      id: issue.id,
      num: issue.num,
      title: issue.title,
      slug: app.slug,
    })
    .from(incidentIssue)
    .innerJoin(issue, eq(issue.id, incidentIssue.issueId))
    .innerJoin(app, eq(app.id, issue.appId))
    .where(eq(incidentIssue.incidentId, incidentId))
    .orderBy(asc(incidentIssue.createdAt))
    .all();
}

/**
 * The incidents an issue is behind, newest first: those it was linked to,
 * and those its alerts were.
 */
export function issueIncidents(
  db: Db,
  issueId: string,
): Array<Incident & { pageName: string }> {
  const direct = db
    .select({ id: incidentIssue.incidentId })
    .from(incidentIssue)
    .where(eq(incidentIssue.issueId, issueId))
    .all()
    .map((r) => r.id);
  const viaAlerts = db
    .select({ id: incidentAlert.incidentId })
    .from(incidentAlert)
    .innerJoin(alert, eq(alert.id, incidentAlert.alertId))
    .where(and(eq(alert.via, "issue"), eq(alert.dedupKey, issueId)))
    .all()
    .map((r) => r.id);
  const ids = [...new Set([...direct, ...viaAlerts])];
  if (ids.length === 0) return [];
  return db
    .select({ i: incident, pageName: statusPage.name })
    .from(incident)
    .innerJoin(statusPage, eq(statusPage.id, incident.pageId))
    .where(inArray(incident.id, ids))
    .orderBy(desc(incident.startedAt))
    .all()
    .map((r) => ({ ...r.i, pageName: r.pageName }));
}

/** The open incidents on a team's pages, newest first, for adding an issue to. */
export function teamOpenIncidents(
  db: Db,
  teamId: string,
): Array<{ id: string; title: string; internal: boolean; pageName: string }> {
  return db
    .select({
      id: incident.id,
      title: incident.title,
      internal: incident.internal,
      pageName: statusPage.name,
    })
    .from(incident)
    .innerJoin(statusPage, eq(statusPage.id, incident.pageId))
    .where(
      and(
        eq(statusPage.userId, teamId),
        eq(incident.kind, "incident"),
        isNull(incident.resolvedAt),
      ),
    )
    .orderBy(desc(incident.startedAt))
    .all();
}

/**
 * Opens an incident on one of the team's pages from an issue and links
 * them, with the issue's open alerts on that page. Internal unless asked
 * otherwise.
 */
export function openIncidentFromIssue(
  db: Db,
  page: StatusPage,
  it: Issue,
  input: OpenIncidentInput,
  now: number,
): { incident: Incident } | IncidentError {
  const owner = db
    .select({ teamId: app.teamId })
    .from(app)
    .where(eq(app.id, it.appId))
    .get();
  if (!owner || owner.teamId !== page.userId)
    return { error: "Pick one of the team's pages." };
  const made = openIncident(
    db,
    page,
    { ...input, internal: input.internal ?? true },
    now,
  );
  if ("error" in made) return made;
  linkIssue(db, made.incident.id, it, now);
  return { incident: made.incident };
}
