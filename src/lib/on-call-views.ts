import { and, asc, count, eq, inArray, isNotNull } from "drizzle-orm";
import type { Db } from "@/db";
import {
  alert,
  alertSource,
  monitor,
  project,
  statusPage,
  type Alert,
  type AlertSeverity,
  type AlertStatus,
} from "@/db/schema";
import { onCallFor, placeHref, placeName, placeTitle } from "./on-call-place";
import { visiblePage } from "./page-visibility";
import {
  groupCounts,
  listAlerts,
  openCounts,
  unacknowledgedCount,
  type AlertFilter,
} from "./alert-records";
import { markOf, type AppMarkData } from "./app-mark";
import { ON_CALL_ITEMS } from "./app-nav";
import { env } from "./env";
import { clockParts } from "./format";
import { opsgenieKeyForm } from "./on-call";
import { zonedTime } from "./repeats";
import type { Shift } from "./schedules";
import { teamMembers } from "./teams";
import { liveMonitor } from "./monitor-live";

/** What the dashboard shows of alerts: the rows with their source's name. */

export interface AlertRow {
  id: string;
  pageId: string;
  number: number;
  status: AlertStatus;
  severity: AlertSeverity;
  summary: string;
  affected: string | null;
  /** The source's name, the monitor's for an outage, or that it was removed. */
  from: string;
  count: number;
  createdAt: number;
  acknowledgedAt: number | null;
  acknowledgedBy: string | null;
  resolvedAt: number | null;
  resolvedBy: string | null;
  /** When an acknowledgement or snooze runs out, and which it is. */
  ackUntil: number | null;
  snoozed: boolean;
  /** Waiting for a maintenance window over the whole page to end. */
  held: boolean;
  /**
   * A flood held it, and it is still triggered: "next" while it waits for
   * its source's next summary, "sent" once a summary has gone out with it.
   */
  inSummary: "next" | "sent" | null;
  /** The alert it joined, when it is in another's group. */
  groupedInto: string | null;
  /** How many open alerts joined it. */
  grouped: number;
}

/** Where alerts came from, by source and monitor id. */
function names(db: Db, rows: Alert[]): (a: Alert) => string {
  const sourceIds = [
    ...new Set(rows.flatMap((r) => (r.sourceId ? [r.sourceId] : []))),
  ];
  const monitorIds = [
    ...new Set(rows.flatMap((r) => (r.monitorId ? [r.monitorId] : []))),
  ];
  const sources = new Map(
    sourceIds.length === 0
      ? []
      : db
          .select({ id: alertSource.id, name: alertSource.name })
          .from(alertSource)
          .where(inArray(alertSource.id, sourceIds))
          .all()
          .map((s) => [s.id, s.name]),
  );
  const monitors = new Map(
    monitorIds.length === 0
      ? []
      : db
          .select({ id: monitor.id, name: monitor.name })
          .from(monitor)
          .where(inArray(monitor.id, monitorIds))
          .all()
          .map((m) => [m.id, m.name]),
  );
  return (a) =>
    a.sourceId
      ? (sources.get(a.sourceId) ?? "A removed source")
      : a.via === "monitor"
        ? `Monitor ${a.monitorId ? (monitors.get(a.monitorId) ?? "removed") : "removed"}`
        : "A removed source";
}

export function toRow(a: Alert, from: string, grouped = 0): AlertRow {
  return {
    id: a.id,
    pageId: a.pageId,
    number: a.number,
    status: a.status,
    severity: a.severity,
    summary: a.summary,
    affected: a.affected,
    from,
    count: a.count,
    createdAt: a.createdAt,
    acknowledgedAt: a.acknowledgedAt,
    acknowledgedBy: a.acknowledgedBy,
    resolvedAt: a.resolvedAt,
    resolvedBy: a.resolvedBy,
    ackUntil: a.status === "acknowledged" ? a.ackUntil : null,
    snoozed: a.status === "acknowledged" && a.snoozed,
    held: a.heldByMaintenance !== null && a.resolvedAt === null,
    inSummary:
      a.held && a.heldByMaintenance === null && a.status === "triggered"
        ? a.summarizedAt === null
          ? "next"
          : "sent"
        : null,
    groupedInto: a.groupedInto,
    grouped,
  };
}

export function alertRows(
  db: Db,
  pageIds: string[],
  filter: AlertFilter,
  limit = 100,
): AlertRow[] {
  const rows = listAlerts(db, pageIds, filter, limit);
  const from = names(db, rows);
  const grouped =
    filter === "open"
      ? groupCounts(
          db,
          rows.map((r) => r.id),
        )
      : new Map<string, number>();
  return rows.map((a) => toRow(a, from(a), grouped.get(a.id) ?? 0));
}

export function alertRow(db: Db, a: Alert): AlertRow {
  return toRow(a, names(db, [a])(a), groupCounts(db, [a.id]).get(a.id) ?? 0);
}

/**
 * A page as On-call's lists and filters take it: with the project it is
 * in. A status page, or a project's on-call page (internal), which is
 * named by its project (src/lib/on-call-place.ts).
 */
export interface OnCallPage {
  id: string;
  /** A status page's name; an on-call page's project's. */
  name: string;
  /** "On-call for Shop" for an on-call page; a status page's name. */
  title: string;
  /** A project's on-call page rather than a status page. */
  internal: boolean;
  /** Where a link to it goes: the status page, or the project's on-call. */
  href: string;
  /** Null for a page no project holds yet (until the next start). */
  project: { id: string; name: string; mark: AppMarkData } | null;
}

/**
 * The team's pages, status pages and on-call pages, oldest first, each
 * with its project: one statement, whatever the number of pages.
 */
export function onCallPages(db: Db, teamId: string): OnCallPage[] {
  return db
    .select({
      id: statusPage.id,
      name: statusPage.name,
      internal: statusPage.internal,
      projectId: project.id,
      projectName: project.name,
      projectHue: project.hue,
    })
    .from(statusPage)
    .leftJoin(
      project,
      and(eq(project.id, statusPage.projectId), eq(project.teamId, teamId)),
    )
    .where(eq(statusPage.userId, teamId))
    .orderBy(asc(statusPage.createdAt))
    .all()
    .map((p) => {
      const place = {
        id: p.id,
        name: p.name,
        internal: p.internal,
        projectId: p.projectId,
        projectName: p.projectName,
      };
      return {
        id: p.id,
        name: placeName(place),
        title: placeTitle(place),
        internal: p.internal,
        href: placeHref(place),
        project:
          p.projectId !== null &&
          p.projectName !== null &&
          p.projectHue !== null
            ? {
                id: p.projectId,
                name: p.projectName,
                mark: markOf(p.projectName, p.projectHue),
              }
            : null,
      };
    });
}

/** Where a source added from On-call goes, as its form offers it. */
export interface SourcePlace {
  /** A page's id, or "project:<id>" for a project with no page yet. */
  id: string;
  /** A status page's name, or "On-call for Shop". */
  name: string;
}

/** The address a source form sends for a project with no page yet. */
export const PROJECT_PLACE = "project:";

/**
 * Where a source can be added from On-call: each status page by name,
 * then each project's on-call by its name: its on-call page, or, for a
 * project with no page of either kind, PROJECT_PLACE and its id, the page
 * made with the source (src/lib/on-call-page.ts).
 */
export function sourcePlaces(
  db: Db,
  teamId: string,
  pages: readonly OnCallPage[],
): SourcePlace[] {
  const byName = (a: SourcePlace, b: SourcePlace) =>
    a.name.localeCompare(b.name);
  const held = new Set(pages.flatMap((p) => (p.project ? [p.project.id] : [])));
  const empty = db
    .select({ id: project.id, name: project.name })
    .from(project)
    .where(eq(project.teamId, teamId))
    .all()
    .filter((p) => !held.has(p.id))
    .map((p) => ({ id: `${PROJECT_PLACE}${p.id}`, name: onCallFor(p.name) }));
  return [
    ...pages
      .filter((p) => !p.internal)
      .map((p) => ({ id: p.id, name: p.name }))
      .sort(byName),
    ...[
      ...pages
        .filter((p) => p.internal)
        .map((p) => ({ id: p.id, name: p.title })),
      ...empty,
    ].sort(byName),
  ];
}

/** A project in On-call's filter: its mark and the status pages alerts come in on. */
export interface OnCallProject {
  id: string;
  name: string;
  mark: AppMarkData;
  /** Its status pages by name; never its on-call page, which is the project's own. */
  pages: Array<{ id: string; name: string }>;
}

/**
 * The projects that hold the pages, by name, each with its status pages
 * by name. A project with only its on-call page is listed with none.
 */
export function onCallProjects(pages: readonly OnCallPage[]): OnCallProject[] {
  const out = new Map<string, OnCallProject>();
  for (const p of pages) {
    if (!p.project) continue;
    const held = out.get(p.project.id) ?? { ...p.project, pages: [] };
    if (!p.internal) held.pages.push({ id: p.id, name: p.name });
    out.set(p.project.id, held);
  }
  const byName = (a: { name: string }, b: { name: string }) =>
    a.name.localeCompare(b.name);
  return [...out.values()]
    .map((p) => ({ ...p, pages: [...p.pages].sort(byName) }))
    .sort(byName);
}

/** Whose a row is, where the list holds several projects' rows. */
export interface RowProject {
  name: string;
  mark: AppMarkData;
}

/**
 * Says each page's project for a list's rows: its mark and name where the
 * team's pages are in more than one project, nothing where they are all in
 * one, since every row would say the same.
 */
export function rowProjects(
  pages: readonly OnCallPage[],
): (pageId: string) => RowProject | null {
  if (onCallProjects(pages).length < 2) return () => null;
  const byPage = new Map(pages.map((p) => [p.id, p.project]));
  return (pageId) => {
    const p = byPage.get(pageId);
    return p ? { name: p.name, mark: p.mark } : null;
  };
}

/** Which alerts the list shows. */
export interface AlertPick {
  /** The project picked, or "" for all; a picked page's own project. */
  project: string;
  /** The one page picked, or "". */
  page: string;
  /** The pages whose alerts are listed. */
  pageIds: string[];
}

/**
 * The pages an address picks among the team's: `page` one of them, else
 * `project` every page of one of its projects, else all. A page or a
 * project that is not the team's (another team's, a removed one, anything
 * typed) picks nothing, so the list shows every page. `page` wins over
 * `project`: older links and a page's own "All alerts" name the page alone.
 */
export function pickAlertPages(
  pages: readonly OnCallPage[],
  asked: { page?: unknown; project?: unknown },
): AlertPick {
  const one = pages.find((p) => p.id === asked.page);
  if (one)
    return { project: one.project?.id ?? "", page: one.id, pageIds: [one.id] };
  const within =
    typeof asked.project === "string" && asked.project !== ""
      ? pages.filter((p) => p.project?.id === asked.project)
      : [];
  if (within.length > 0)
    return {
      project: within[0].project!.id,
      page: "",
      pageIds: within.map((p) => p.id),
    };
  return { project: "", page: "", pageIds: pages.map((p) => p.id) };
}

/** The pick as the address carries it: the page alone, else the project. */
export function alertPickQuery(pick: Pick<AlertPick, "project" | "page">): {
  page?: string;
  project?: string;
} {
  if (pick.page) return { page: pick.page };
  return pick.project ? { project: pick.project } : {};
}

/** What the alerts list counts, over the pages its filter picks. */
export interface AlertCounts {
  /** Open, acknowledged or not; a group counts once. */
  open: number;
  /** The open ones somebody has acknowledged. */
  acknowledged: number;
  resolved: number;
  /** The open ones nobody has acknowledged, as the Alerts tab counts them. */
  waiting: number;
}

/**
 * Every count the alerts list shows, over the pages picked (pickAlertPages):
 * its three states and the Alerts tab's. The sidebar and the band count the
 * whole team, and are not read here.
 */
export function alertCounts(db: Db, pageIds: string[]): AlertCounts {
  let triggered = 0;
  let acknowledged = 0;
  for (const c of openCounts(db, pageIds).values()) {
    triggered += c.triggered;
    acknowledged += c.acknowledged;
  }
  const resolved =
    pageIds.length === 0
      ? 0
      : (db
          .select({ n: count() })
          .from(alert)
          .where(
            and(inArray(alert.pageId, pageIds), isNotNull(alert.resolvedAt)),
          )
          .get()?.n ?? 0);
  return {
    open: triggered + acknowledged,
    acknowledged,
    resolved,
    waiting: unacknowledgedCount(db, pageIds),
  };
}

/** On-call's tabs, the Alerts one with the alerts nobody has acknowledged. */
export function onCallTabs(
  waiting: number,
): Array<{ href: string; label: string; count?: number }> {
  return ON_CALL_ITEMS.map((item) => ({
    href: item.href,
    label: item.label,
    ...(item.label === "Alerts" ? { count: waiting } : {}),
  }));
}

/** One choice of the alerts list's filter. */
export interface AlertPickOption {
  /** "" for all, "project:<id>" or "page:<id>". */
  value: string;
  label: string;
  /** A status page listed under its project. */
  inner: boolean;
  /** That project's name, to tell the page from the project when read out. */
  project?: string;
}

/** The alerts list's filter: what it is called, its choices and the one in force. */
export interface AlertPicker {
  label: "Project" | "Page";
  options: AlertPickOption[];
  current: string;
}

/**
 * The filter over the alerts list. Pages in several projects: "All
 * projects", then each project by name, and under a project with several
 * status pages each of them, so one page can still be picked. Pages all in
 * one project: "All pages" and the pages, as before projects. Null with
 * fewer than two pages: there is nothing to pick.
 */
export function alertPicker(
  pages: readonly OnCallPage[],
  pick: Pick<AlertPick, "project" | "page">,
): AlertPicker | null {
  if (pages.length < 2) return null;
  const projects = onCallProjects(pages);
  const loose = pages.filter((p) => !p.project);
  if (projects.length + loose.length < 2 || projects.length === 0)
    return {
      label: "Page",
      options: [
        { value: "", label: "All pages", inner: false },
        ...pages.map((p) => ({
          value: `page:${p.id}`,
          label: p.title,
          inner: false,
        })),
      ],
      current: pick.page ? `page:${pick.page}` : "",
    };
  const options: AlertPickOption[] = [
    { value: "", label: "All projects", inner: false },
  ];
  for (const p of projects) {
    options.push({ value: `project:${p.id}`, label: p.name, inner: false });
    if (p.pages.length > 1)
      for (const page of p.pages)
        options.push({
          value: `page:${page.id}`,
          label: page.name,
          inner: true,
          project: p.name,
        });
  }
  for (const page of loose)
    options.push({ value: `page:${page.id}`, label: page.name, inner: false });
  // A page that is all of its project is that project's choice, and a
  // project's on-call page is always the project's.
  const alone =
    pick.page !== "" &&
    (pages.some((p) => p.id === pick.page && p.internal) ||
      projects.some(
        (p) => p.pages.length === 1 && p.pages[0].id === pick.page,
      ));
  return {
    label: "Project",
    options,
    current:
      pick.page && !alone
        ? `page:${pick.page}`
        : pick.project
          ? `project:${pick.project}`
          : "",
  };
}

/** The sender's details as the alert keeps them, for the detail page. */
export interface AlertDetails {
  description: string | null;
  fields: Array<[string, string]>;
  links: Array<{ href: string; text: string }>;
  tags: string[];
}

export function readDetails(details: string | null): AlertDetails {
  const out: AlertDetails = {
    description: null,
    fields: [],
    links: [],
    tags: [],
  };
  if (!details) return out;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(details) as Record<string, unknown>;
  } catch {
    return out;
  }
  if (typeof parsed.description === "string")
    out.description = parsed.description;
  if (typeof parsed.cut === "string") out.fields.push(["note", parsed.cut]);
  const fields = parsed.details;
  if (fields && typeof fields === "object" && !Array.isArray(fields))
    for (const [k, v] of Object.entries(fields as Record<string, unknown>))
      out.fields.push([k, typeof v === "string" ? v : JSON.stringify(v)]);
  for (const k of [
    "component",
    "group",
    "class",
    "priority",
    "source",
    "client",
  ])
    if (typeof parsed[k] === "string" && parsed[k] !== "")
      out.fields.push([k, parsed[k] as string]);
  if (Array.isArray(parsed.links))
    for (const l of parsed.links)
      if (
        l &&
        typeof l === "object" &&
        typeof (l as { href?: unknown }).href === "string" &&
        /^https?:\/\//i.test((l as { href: string }).href)
      )
        out.links.push({
          href: (l as { href: string }).href,
          text:
            typeof (l as { text?: unknown }).text === "string" &&
            (l as { text: string }).text !== ""
              ? (l as { text: string }).text
              : (l as { href: string }).href,
        });
  if (
    typeof parsed.client_url === "string" &&
    /^https?:\/\//i.test(parsed.client_url)
  )
    out.links.push({ href: parsed.client_url, text: "Open the sender" });
  if (Array.isArray(parsed.tags))
    out.tags = parsed.tags.filter((t): t is string => typeof t === "string");
  return out;
}

/**
 * Where senders send: api.<root> at PagerDuty's and Opsgenie's own paths,
 * or the app's /api/intake routes without a root domain (development).
 */
export interface IntakeUrls {
  /** The host alone, for SDKs that take one (PagerDuty's JavaScript SDK, Opsgenie's Go SDK). */
  host: string;
  /** PagerDuty's base, for SDKs that add /v2/enqueue themselves. */
  pagerdutyBase: string;
  pagerduty: string;
  pagerdutyChange: string;
  pagerdutyV1: string;
  /** Opsgenie's base, for senders that add /v2/alerts themselves. */
  opsgenieBase: string;
  opsgenieAlerts: string;
  /** With "<name>" where the heartbeat monitor's name goes. */
  heartbeat: string;
  sentry: (key: string) => string;
}

export function intakeUrls(): IntakeUrls {
  const root = env.rootDomain;
  if (root) {
    const base = `https://api.${root}`;
    return {
      host: `api.${root}`,
      pagerdutyBase: base,
      pagerduty: `${base}/v2/enqueue`,
      pagerdutyChange: `${base}/v2/change/enqueue`,
      pagerdutyV1: `${base}/generic/2010-04-15/create_event.json`,
      opsgenieBase: base,
      opsgenieAlerts: `${base}/v2/alerts`,
      heartbeat: `${base}/v2/heartbeats/<name>/ping`,
      sentry: (key) => `${base}/sentry/${key}`,
    };
  }
  const app = env.appUrl.replace(/\/$/, "");
  return {
    host: new URL(app).host,
    pagerdutyBase: `${app}/api/intake/pagerduty`,
    pagerduty: `${app}/api/intake/pagerduty/v2/enqueue`,
    pagerdutyChange: `${app}/api/intake/pagerduty/v2/change/enqueue`,
    pagerdutyV1: `${app}/api/intake/pagerduty/v1`,
    opsgenieBase: `${app}/api/intake/opsgenie`,
    opsgenieAlerts: `${app}/api/intake/opsgenie/v2/alerts`,
    heartbeat: `${app}/api/intake/opsgenie/v2/heartbeats/<name>/ping`,
    sentry: (key) => `${app}/api/intake/sentry/${key}`,
  };
}

/** The two forms of a source's key: PagerDuty's 32 characters and Opsgenie's UUID. */
export function keyForms(key: string): { pagerduty: string; opsgenie: string } {
  return { pagerduty: key, opsgenie: opsgenieKeyForm(key) };
}

/** A page's heartbeat monitors, which Opsgenie heartbeat pings can name. */
export function heartbeatNames(db: Db, pageId: string): string[] {
  return db
    .select({ name: monitor.name, type: monitor.type })
    .from(monitor)
    .where(and(eq(monitor.pageId, pageId), liveMonitor))
    .all()
    .filter((m) => m.type === "heartbeat")
    .map((m) => m.name);
}

/** A team's people for pickers: a name, or the address when there is none. */
export function teamPeople(
  db: Db,
  teamId: string,
): Array<{ userId: string; name: string }> {
  return teamMembers(db, teamId).map((m) => ({
    userId: m.userId,
    name: m.name || m.email,
  }));
}

/** The zone a new schedule suggests: the team's first status page's, else UTC. */
export function firstPageZone(db: Db, teamId: string): string {
  return (
    db
      .select({ timezone: statusPage.timezone })
      .from(statusPage)
      .where(and(eq(statusPage.userId, teamId), visiblePage))
      .orderBy(asc(statusPage.createdAt))
      .get()?.timezone ?? "UTC"
  );
}

export interface DayBar {
  /** Midnight to midnight on the zone's clock; 23 or 25 hours across a change. */
  start: number;
  end: number;
  /** The day's stretches, as fractions of it. */
  parts: Array<{ userId: string; from: number; to: number; override: boolean }>;
}

/** Shifts cut into the zone's days, `days` of them from the one holding `from`. */
export function dayBars(
  shifts: Shift[],
  from: number,
  days: number,
  zone: string,
): DayBar[] {
  const p = clockParts(from, zone);
  const out: DayBar[] = [];
  for (let d = 0; d < days; d++) {
    const start = zonedTime(p.year, p.month, p.day + d, 0, 0, zone);
    const end = zonedTime(p.year, p.month, p.day + d + 1, 0, 0, zone);
    const length = end - start;
    out.push({
      start,
      end,
      parts: shifts
        .filter((s) => s.start < end && s.end > start)
        .map((s) => ({
          userId: s.userId,
          from: (Math.max(s.start, start) - start) / length,
          to: (Math.min(s.end, end) - start) / length,
          override: s.overrideId !== null,
        })),
    });
  }
  return out;
}
