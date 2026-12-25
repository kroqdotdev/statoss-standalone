import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { and, eq, inArray, ne } from "drizzle-orm";
import type { Db } from "@/db";
import {
  alertDestination,
  monitor,
  pageAlertDestination,
  statusPage,
  type Monitor,
  type Provisioned,
  type StatusPage,
} from "@/db/schema";
import {
  addDestination,
  findDestination,
  type NewDestination,
} from "../alert-destinations";
import { forgetState, getState, setState } from "../checks";
import { recordComponentState } from "../component-history";
import { env } from "../env";
import { newId } from "../ids";
import { archiveMonitorRow } from "../monitor-ops";
import {
  DEFAULT_CERTIFICATE_WARN_DAYS,
  DEFAULT_DOMAIN_WARN_DAYS,
} from "../monitor-types";
import { hashPassword, verifyPassword } from "../page-access";
import { createStatusPage } from "../page-ops";
import { normalizeSlug, slugProblem } from "../slug";
import { registerRegion } from "../regions";
import { serverLimits } from "../server-limits";
import { applyMaintenance, removePageMaintenance } from "./maintenance";
import { dropMark, marksOf, saveMark } from "./marks";
import {
  bareHost,
  pageDestinationsIn,
  type Destination,
  type FileComponent,
  type FileConfig,
  type FileMonitor,
  type FilePage,
} from "./schema";
import { ConfigError } from "./source";

/**
 * Makes the database say what config.yaml says: its pages with their
 * monitors, alerts and maintenance. All of it happens in one transaction,
 * so a mistake found halfway leaves everything as it was.
 *
 * What the file says wins over an edit in the dashboard, each time it is
 * applied. A page key the file leaves out is the dashboard's, and one taken
 * out of the file goes back to its default. What is no longer in the file
 * is put away, not deleted: a monitor is archived, a page is closed to
 * visitors, and both come back with their history when the file names them
 * again. Nothing made in the dashboard is touched.
 */

export interface Apply {
  db: Db;
  sqlite: Database.Database;
  /** The team new pages go in. */
  teamId: string;
  now: number;
  warn(message: string): void;
  /** Runs once everything is saved: mail, and fetching a logo. */
  later(job: () => void | Promise<void>): void;
}

/** A page of the file and the row it stands for. */
export interface AppliedPage {
  entry: FilePage;
  page: StatusPage;
  /** Its live monitors by the name the file gives them. */
  monitorIds: Map<string, string>;
}

type PageColumns = Partial<typeof statusPage.$inferInsert>;

/** What a page has when the file does not say, and when it no longer does. */
const PAGE_DEFAULTS = {
  description: null,
  supportUrl: null,
  accent: null,
  theme: "auto",
  timezone: "UTC",
  noindex: false,
  defaultRange: "24h",
  showDeploys: true,
  showLocations: true,
  foldGroups: false,
  overview: true,
  vendorsCount: false,
  poweredBy: true,
  customCss: null,
  footerLinks: [],
  uptimeTarget: null,
  passwordHash: null,
  embedKey: null,
  customDomain: null,
  alertsEnabled: true,
  repeatAlertMinutes: 0,
  subscriberOutageMinutes: 5,
} satisfies PageColumns;
type PageKey = keyof typeof PAGE_DEFAULTS;

/** The columns named the same in the file. */
const SAME_NAME = [
  "description",
  "supportUrl",
  "accent",
  "theme",
  "timezone",
  "noindex",
  "defaultRange",
  "showDeploys",
  "showLocations",
  "foldGroups",
  "overview",
  "vendorsCount",
  "poweredBy",
  "customCss",
  "footerLinks",
  "uptimeTarget",
  "embedKey",
] as const satisfies readonly PageKey[];

export function applyPages(ctx: Apply, config: FileConfig): AppliedPage[] {
  if (config.alerts) alertsNotCarried(ctx, config.alerts);
  const marks = marksOf(ctx.db, "page");
  const found = matchPages(config.pages, marks);
  // Put away first, so that a hostname moves from one page to another.
  for (const [key, mark] of marks)
    if (![...found.values()].includes(mark)) closePage(ctx, key, mark);
  freeDomains(ctx, config.pages, found);
  const applied = config.pages.map((entry) =>
    applyPage(ctx, config, entry, found.get(entry)),
  );
  applyDestinations(ctx, config, applied);
  for (const page of applied) applyMaintenance(ctx, page);
  return applied;
}

/** What a page is known by between applies. */
function pageKey(entry: FilePage): string {
  return entry.slug ?? (entry.host ? bareHost(entry.host) : entry.name);
}

/**
 * The page each entry was before: by its key, else, so that a page keeps
 * its history when its hostname changes, by its name.
 */
function matchPages(
  entries: FilePage[],
  marks: Map<string, Provisioned>,
): Map<FilePage, Provisioned> {
  const out = new Map<FilePage, Provisioned>();
  const taken = new Set<Provisioned>();
  const keys = new Set(entries.map(pageKey));
  const take = (entry: FilePage, mark: Provisioned | undefined) => {
    if (!mark || taken.has(mark)) return;
    out.set(entry, mark);
    taken.add(mark);
  };
  for (const entry of entries) take(entry, marks.get(pageKey(entry)));
  for (const entry of entries) {
    if (out.has(entry)) continue;
    const alike = [...marks.values()].filter(
      (m) =>
        !keys.has(m.key) &&
        (m.detail.name === entry.name ||
          (entry.host !== undefined && m.detail.host === bareHost(entry.host))),
    );
    if (alike.length === 1) take(entry, alike[0]);
  }
  return out;
}

function pageRow(ctx: Apply, id: string): StatusPage | undefined {
  return ctx.db.select().from(statusPage).where(eq(statusPage.id, id)).get();
}

/**
 * The hostname a page is served at, when that is one of its own: null for
 * the server's own address, where the page is found by its address name,
 * and for an IP address or localhost.
 */
function ownDomain(entry: FilePage): string | null {
  if (!entry.host) return null;
  const host = bareHost(entry.host);
  const own =
    host === bareHost(env.appHost) ||
    host === "localhost" ||
    /^\d+(\.\d+){3}$/.test(host) ||
    slugUnderRoot(host) !== null;
  return own ? null : host;
}

/** <slug>.<root domain> is where the page with that slug already is. */
function slugUnderRoot(host: string): string | null {
  const root = env.rootDomain;
  if (!root || !host.endsWith(`.${root}`)) return null;
  const label = host.slice(0, -(root.length + 1));
  return slugProblem(label) === null ? label : null;
}

/** Lets go of domains that change pages, so none is on two at once. */
function freeDomains(
  ctx: Apply,
  entries: FilePage[],
  found: Map<FilePage, Provisioned>,
): void {
  for (const entry of entries) {
    const mark = found.get(entry);
    const page = mark && pageRow(ctx, mark.itemId);
    if (page?.customDomain && page.customDomain !== ownDomain(entry))
      ctx.db
        .update(statusPage)
        .set({ customDomain: null })
        .where(eq(statusPage.id, page.id))
        .run();
  }
}

function applyPage(
  ctx: Apply,
  config: FileConfig,
  entry: FilePage,
  mark: Provisioned | undefined,
): AppliedPage {
  const { db } = ctx;
  const before = mark && pageRow(ctx, mark.itemId);
  const page = before ?? makePage(ctx, entry);
  const given = pageColumns(ctx, config, entry, page);
  const were = before ? ((mark?.detail.given ?? []) as string[]) : [];
  const set: PageColumns = {
    ...(before
      ? {}
      : // Alerts go where the file says, not to the account it was made with.
        { ...PAGE_DEFAULTS, alertOwnerEmail: false, ...pageSetUp(ctx.now) }),
    ...Object.fromEntries(
      were
        .filter((key) => !(key in given) && key in PAGE_DEFAULTS)
        .map((key) => [key, PAGE_DEFAULTS[key as PageKey]]),
    ),
    ...given,
    name: entry.name,
    ...(mark?.goneAt && mark.detail.closed === true
      ? { isPrivate: false }
      : {}),
  };
  if (entry.slug && entry.slug !== page.slug)
    set.slug = givenSlug(ctx, entry, entry.slug);
  // A page is open, or has a password, or names its people: never two.
  if (page.isPrivate && set.passwordHash) set.isPrivate = false;
  db.update(statusPage).set(set).where(eq(statusPage.id, page.id)).run();
  const key = pageKey(entry);
  if (mark && mark.key !== key) dropMark(db, "page", mark.key);
  saveMark(
    db,
    "page",
    key,
    page.id,
    {
      name: entry.name,
      host: entry.host ? bareHost(entry.host) : null,
      given: Object.keys(given),
      ticks: before ? (mark?.detail.ticks ?? []) : [],
      assets: before ? (mark?.detail.assets ?? {}) : {},
    },
    ctx.now,
  );
  const monitorIds = applyMonitors(ctx, config, entry, page.id);
  return { entry, page: pageRow(ctx, page.id) ?? page, monitorIds };
}

/** The setup guide is for pages made by hand. */
function pageSetUp(now: number): PageColumns {
  return { setupDoneAt: new Date(now), alertStepDoneAt: new Date(now) };
}

function slugOwner(ctx: Apply, slug: string): string | undefined {
  return ctx.db
    .select({ id: statusPage.id })
    .from(statusPage)
    .where(eq(statusPage.slug, slug))
    .get()?.id;
}

/** The slug the file gives a page, which nothing else may have. */
function givenSlug(ctx: Apply, entry: FilePage, slug: string): string {
  if (slugOwner(ctx, slug))
    throw new ConfigError(
      `page "${entry.name}": the slug "${slug}" is taken by another page`,
    );
  return slug;
}

/** The address name of a new page: the file's, else one made of its host or name. */
function newSlug(ctx: Apply, entry: FilePage): string {
  if (entry.slug) return givenSlug(ctx, entry, entry.slug);
  const host = entry.host ? bareHost(entry.host) : null;
  const wanted =
    (host && slugUnderRoot(host)) || normalizeSlug(host ?? entry.name);
  const base = slugProblem(wanted) === null ? wanted : `page-${wanted}`;
  for (let n = 1; ; n++) {
    const slug = n === 1 ? base : `${base.slice(0, 36)}-${n}`;
    if (!slugOwner(ctx, slug)) return slug;
  }
}

function makePage(ctx: Apply, entry: FilePage): StatusPage {
  const made = createStatusPage(
    ctx.db,
    ctx.teamId,
    serverLimits(),
    { name: entry.name.slice(0, 80), slug: newSlug(ctx, entry) },
    ctx.now,
  );
  if ("error" in made)
    throw new ConfigError(`page "${entry.name}": ${made.error}`);
  return made.page;
}

/** The columns the file decides for a page: only what it says. */
function pageColumns(
  ctx: Apply,
  config: FileConfig,
  entry: FilePage,
  page: StatusPage,
): Partial<Pick<PageColumns, PageKey>> {
  const out: Record<string, unknown> = {};
  for (const key of SAME_NAME)
    if (entry[key] !== undefined) out[key] = entry[key];
  if (entry.host) out.customDomain = domainFor(ctx, entry, page);
  if (entry.password !== undefined)
    // The hash is in visitors' cookies: a new one for the same password
    // would ask them all for it again.
    out.passwordHash =
      page.passwordHash && verifyPassword(entry.password, page.passwordHash)
        ? page.passwordHash
        : hashPassword(entry.password);
  const outage = entry.subscribers?.outageMinutes;
  if (outage !== undefined)
    out.subscriberOutageMinutes = outage === false ? -1 : outage;
  const alerts = entry.alerts;
  if (alerts === false) out.alertsEnabled = false;
  else if (pageDestinationsIn(config, entry).length > 0)
    out.alertsEnabled = true;
  const repeat =
    (alerts ? alerts.repeatMinutes : undefined) ?? config.alerts?.repeatMinutes;
  if (repeat !== undefined && alerts !== false) out.repeatAlertMinutes = repeat;
  notCarried(ctx, entry);
  return out;
}

function domainFor(
  ctx: Apply,
  entry: FilePage,
  page: StatusPage,
): string | null {
  const domain = ownDomain(entry);
  if (domain === null) return null;
  const other = ctx.db
    .select({ name: statusPage.name })
    .from(statusPage)
    .where(and(eq(statusPage.customDomain, domain), ne(statusPage.id, page.id)))
    .get();
  if (!other) return domain;
  ctx.warn(
    `page "${entry.name}": ${domain} is the domain of the page "${other.name}", made in the dashboard, so it stays there`,
  );
  return null;
}

/** The two switches of `alerts` that chose what else went to its destinations. */
function alertsNotCarried(
  ctx: Apply,
  alerts: { updates?: boolean; vendors?: boolean },
  at = "",
): void {
  if (alerts.updates === true)
    ctx.warn(
      `${at}alerts.updates is not used; incident updates and maintenance notices go to a page's subscribers`,
    );
  if (alerts.vendors === false)
    ctx.warn(
      `${at}alerts.vendors is not used; vendor changes go to a page's email and chat destinations`,
    );
}

/** Says by name what the file asks for that this version does not do. */
function notCarried(ctx: Apply, entry: FilePage): void {
  const at = `page "${entry.name}"`;
  if (entry.url) {
    const url = new URL(entry.url);
    if (!entry.host || url.host.toLowerCase() !== entry.host.toLowerCase())
      ctx.warn(
        `${at}: url is not used; links go to the page's host, or to APP_URL when it has none`,
      );
  }
  if (entry.alerts) alertsNotCarried(ctx, entry.alerts, `${at}: `);
  for (const c of entry.components)
    if (c.description)
      ctx.warn(`${at}: the description of "${c.name}" is not shown`);
}

/**
 * A page that has left the file: closed to visitors, off its domain, its
 * monitors archived and its alerts off. Nothing is deleted.
 */
function closePage(ctx: Apply, key: string, mark: Provisioned): void {
  const page = pageRow(ctx, mark.itemId);
  if (!page) return dropMark(ctx.db, "page", key);
  if (mark.goneAt !== null) return;
  for (const [k, m] of marksOf(ctx.db, "monitor"))
    if (k.startsWith(`${page.id}/`)) putAway(ctx, k, m);
  removePageMaintenance(ctx, page.id);
  untick(ctx, page.id, (mark.detail.ticks ?? []) as string[]);
  ctx.db
    .update(statusPage)
    .set({ customDomain: null, isPrivate: true, alertsEnabled: false })
    .where(eq(statusPage.id, page.id))
    .run();
  ctx.warn(
    `page "${page.name}" is no longer in the file: its monitors are archived and only the team can open it`,
  );
  saveMark(
    ctx.db,
    "page",
    key,
    page.id,
    {
      ...mark.detail,
      // Both come from the file, so both are set again with it.
      given: [
        ...new Set([
          ...((mark.detail.given ?? []) as string[]),
          "customDomain",
          "alertsEnabled",
        ]),
      ],
      ticks: [],
      closed: !page.isPrivate,
    },
    ctx.now,
    ctx.now,
  );
}

// ---------------------------------------------------------------------------
// Monitors and components

type MonitorColumns = Omit<
  typeof monitor.$inferInsert,
  "id" | "pageId" | "createdAt" | "position"
>;

/** A heartbeat of the file is down after two intervals without a ping: one is its grace. */
function heartbeatGrace(intervalSeconds: number): number {
  return Math.min(Math.max(60, intervalSeconds), 7 * 24 * 60 * 60);
}

function monitorColumns(
  ctx: Apply,
  m: FileMonitor,
  everySeconds: number,
): MonitorColumns {
  const beat = m.type === "heartbeat";
  const headers = Object.keys(m.headers ?? {}).length > 0 ? m.headers : null;
  const warnDays =
    m.type === "certificate"
      ? (m.warnDays ?? DEFAULT_CERTIFICATE_WARN_DAYS)
      : m.type === "domain"
        ? (m.warnDays ?? DEFAULT_DOMAIN_WARN_DAYS)
        : null;
  const period = m.intervalSeconds ?? everySeconds;
  return {
    name: m.name,
    type: m.type,
    url: m.type === "http" ? (m.url ?? "") : (m.host ?? "").toLowerCase(),
    port: m.type === "certificate" ? (m.port ?? 443) : (m.port ?? null),
    dnsType: m.type === "dns" ? (m.record ?? "A") : null,
    dnsExpect: m.expect ?? null,
    warnDays,
    heartbeatToken: m.token ?? null,
    heartbeatPeriodSeconds: beat ? period : null,
    heartbeatGraceSeconds: beat ? heartbeatGrace(period) : null,
    expectStatus: m.expectStatus ?? null,
    groupName: m.group ?? null,
    method: m.method ?? "GET",
    headers: headers ? JSON.stringify(headers) : null,
    body: m.body || null,
    keyword: m.keyword ?? null,
    keywordMode: m.keywordMode ?? "present",
    slowThresholdMs: m.slowThresholdMs ?? null,
    vendorUrl: null,
    vendorComponent: null,
    intervalSeconds: beat ? null : (m.intervalSeconds ?? null),
    ...(m.region !== undefined
      ? { pinnedRegion: registerRegion(m.region) }
      : {}),
  };
}

function componentColumns(c: FileComponent): MonitorColumns {
  return {
    name: c.name,
    type: "component",
    url: "",
    groupName: c.group ?? null,
    vendorUrl: c.vendor ?? null,
    vendorComponent: c.part ?? null,
  };
}

/** What a monitor checks, which it keeps when only its name changes. */
function targetKey(m: MonitorColumns): string | null {
  // A component with no vendor is its name and nothing else.
  if (m.type === "component" && !m.vendorUrl) return null;
  return JSON.stringify([
    m.type,
    m.url,
    m.port ?? null,
    m.dnsType ?? null,
    m.heartbeatToken ?? null,
    m.vendorUrl ?? null,
    m.vendorComponent ?? null,
  ]);
}

/** Gives the monitors' ids by name, in the file's order. */
function applyMonitors(
  ctx: Apply,
  config: FileConfig,
  entry: FilePage,
  pageId: string,
): Map<string, string> {
  const { db, now } = ctx;
  const every = serverLimits().intervalSeconds;
  const wanted = [
    ...entry.monitors.map((m) => ({
      columns: monitorColumns(ctx, m, every),
      state: undefined,
    })),
    ...entry.components.map((c) => ({
      columns: componentColumns(c),
      state: c.vendor ? undefined : c.state,
    })),
  ];
  const prefix = `${pageId}/`;
  const marks = new Map(
    [...marksOf(db, "monitor")].filter(([key]) => key.startsWith(prefix)),
  );
  const rows = new Map(
    db
      .select()
      .from(monitor)
      .where(eq(monitor.pageId, pageId))
      .all()
      .map((r) => [r.id, r]),
  );
  // By name, else a monitor renamed in the file: one left over that checks
  // the same thing, when there is just one.
  const names = new Set(wanted.map((w) => `${prefix}${w.columns.name}`));
  const spare = [...marks.values()].filter(
    (m) => !names.has(m.key) && rows.has(m.itemId),
  );
  const matched = wanted.map(({ columns }) => {
    const mark = marks.get(`${prefix}${columns.name}`);
    if (mark && rows.has(mark.itemId)) return mark;
    const target = targetKey(columns);
    const alike =
      target === null
        ? []
        : spare.filter((m) => targetKey(rows.get(m.itemId)!) === target);
    if (alike.length !== 1) return undefined;
    spare.splice(spare.indexOf(alike[0]), 1);
    return alike[0];
  });
  for (const [key, mark] of marks)
    if (!matched.includes(mark)) putAway(ctx, key, mark);
  freeTokens(
    ctx,
    wanted.map((w, i) => ({
      id: matched[i]?.itemId,
      name: w.columns.name,
      token: w.columns.heartbeatToken ?? null,
    })),
  );
  const ids = new Map<string, string>();
  wanted.forEach(({ columns, state }, position) => {
    const mark = matched[position];
    const row = mark && rows.get(mark.itemId);
    const id = row
      ? updateMonitor(ctx, row, columns, position)
      : makeMonitor(ctx, pageId, columns, position);
    if (columns.type === "component") setFileState(ctx, id, state);
    const key = `${prefix}${columns.name}`;
    if (mark && mark.key !== key) dropMark(db, "monitor", mark.key);
    saveMark(db, "monitor", key, id, {}, now);
    ids.set(columns.name, id);
  });
  return ids;
}

/** Heartbeat tokens are unique: those that move between monitors are let go first. */
function freeTokens(
  ctx: Apply,
  wanted: Array<{ id?: string; name: string; token: string | null }>,
): void {
  const ids = wanted.flatMap((w) => (w.id ? [w.id] : []));
  if (ids.length > 0)
    ctx.db
      .update(monitor)
      .set({ heartbeatToken: null })
      .where(inArray(monitor.id, ids))
      .run();
  for (const { name, token } of wanted) {
    if (token === null) continue;
    const other = ctx.db
      .select({ id: monitor.id, name: monitor.name })
      .from(monitor)
      .where(eq(monitor.heartbeatToken, token))
      .get();
    if (other)
      throw new ConfigError(
        `monitor "${name}": its token is already the token of "${other.name}"`,
      );
  }
}

function makeMonitor(
  ctx: Apply,
  pageId: string,
  columns: MonitorColumns,
  position: number,
): string {
  const id = newId();
  ctx.db
    .insert(monitor)
    .values({
      id,
      pageId,
      ...columns,
      position,
      createdAt: new Date(ctx.now),
    })
    .run();
  return id;
}

function updateMonitor(
  ctx: Apply,
  row: Monitor,
  columns: MonitorColumns,
  position: number,
): string {
  const back = row.archivedAt !== null;
  const moved = columns.url !== row.url || (columns.port ?? null) !== row.port;
  ctx.db
    .update(monitor)
    .set({
      ...columns,
      position,
      archivedAt: null,
      ...(moved ? { expiresAt: null } : {}),
      ...(row.vendorUrl && !columns.vendorUrl ? { vendorStateAt: null } : {}),
      // Its pings were not kept while it was away: the clock starts again.
      ...(back && row.type === "heartbeat" ? { heartbeatLastAt: ctx.now } : {}),
    })
    .where(eq(monitor.id, row.id))
    .run();
  if ((back && row.type !== "component") || columns.type !== row.type)
    forgetState(ctx.sqlite, row.id);
  return row.id;
}

const FILE_STATES = {
  operational: "up",
  degraded: "slow",
  partial: "down",
  major: "down",
} as const;

/** A component is what the file says, or without a word operational from the start. */
function setFileState(
  ctx: Apply,
  id: string,
  state: FileComponent["state"],
): void {
  const held = getState(ctx.sqlite, id);
  if (held && state === undefined) return;
  const status = FILE_STATES[state ?? "operational"];
  if (held?.status === status) return;
  setState(ctx.sqlite, {
    monitorId: id,
    status,
    consecutiveFails: 0,
    consecutiveSlow: 0,
    since: ctx.now,
    lastAlertAt: null,
    scope: null,
  });
  recordComponentState(ctx.db, id, status, ctx.now);
}

/** Archives a monitor that has left the file, with its history kept. */
function putAway(ctx: Apply, key: string, mark: Provisioned): void {
  if (mark.goneAt !== null) return;
  const row = ctx.db
    .select()
    .from(monitor)
    .where(eq(monitor.id, mark.itemId))
    .get();
  if (!row) return dropMark(ctx.db, "monitor", key);
  archiveMonitorRow(ctx.db, row, ctx.now);
  saveMark(ctx.db, "monitor", key, row.id, mark.detail, ctx.now, ctx.now);
}

// ---------------------------------------------------------------------------
// Alert destinations

function newDestination(d: Destination): NewDestination {
  if ("email" in d) return { kind: "email", target: d.email };
  if ("slack" in d) return { kind: "slack", target: d.slack };
  if ("discord" in d) return { kind: "discord", target: d.discord };
  if ("webhook" in d)
    return { kind: "webhook", target: d.webhook, secret: d.secret };
  if ("pagerduty" in d) return { kind: "pagerduty", target: d.pagerduty };
  if ("opsgenie" in d)
    return { kind: "opsgenie", target: d.opsgenie, eu: d.region === "eu" };
  if ("ntfy" in d)
    return { kind: "ntfy", target: d.ntfy, secret: d.token ?? null };
  if ("telegram" in d)
    return { kind: "telegram", target: d.telegram, secret: d.token };
  if ("pushover" in d)
    return {
      kind: "pushover",
      target: d.pushover,
      secret: d.token,
      emergency: d.emergency ?? false,
    };
  return { kind: "teams", target: d.teams };
}

/** A destination's key: a hash, since most of what tells them apart is secret. */
function destinationKey(teamId: string, d: NewDestination): string {
  const tokenCounts = d.kind === "telegram" || d.kind === "pushover";
  return createHash("sha256")
    .update(
      JSON.stringify([teamId, d.kind, d.target, tokenCounts ? d.secret : null]),
    )
    .digest("base64url");
}

/**
 * The destinations every page of the file sends to, and the pages' ticks.
 * One the file no longer names is removed when the file made it.
 */
function applyDestinations(
  ctx: Apply,
  config: FileConfig,
  pages: AppliedPage[],
): void {
  const { db, now } = ctx;
  const marks = marksOf(db, "destination");
  const pageMarks = marksOf(db, "page");
  const used = new Set<string>();
  for (const { entry, page } of pages) {
    const ids = pageDestinationsIn(config, entry).map((d) => {
      const wanted = newDestination(d);
      const key = destinationKey(page.userId, wanted);
      const held = marks.get(key);
      const there = held && destinationExists(ctx, held.itemId);
      if (held && there) {
        used.add(key);
        db.update(alertDestination)
          .set({
            secret: wanted.secret ?? null,
            eu: wanted.eu ?? false,
            emergency: wanted.emergency ?? false,
          })
          .where(eq(alertDestination.id, held.itemId))
          .run();
        return held.itemId;
      }
      const own = findDestination(db, page.userId, wanted);
      if (own && !used.has(key) && !held) return own.id;
      const { row } = addDestination(db, page.userId, wanted, now);
      // An address in the file is the operator's word; it needs no link.
      db.update(alertDestination)
        .set({ confirmedAt: new Date(now), token: null })
        .where(eq(alertDestination.id, row.id))
        .run();
      saveMark(db, "destination", key, row.id, {}, now);
      marks.set(key, marksOf(db, "destination").get(key)!);
      used.add(key);
      return row.id;
    });
    const mark = pageMarks.get(pageKey(entry));
    const were = (mark?.detail.ticks ?? []) as string[];
    untick(
      ctx,
      page.id,
      were.filter((id) => !ids.includes(id)),
    );
    const already = new Set(
      db
        .select({ id: pageAlertDestination.destinationId })
        .from(pageAlertDestination)
        .where(eq(pageAlertDestination.pageId, page.id))
        .all()
        .map((r) => r.id),
    );
    for (const destinationId of new Set(ids))
      if (!already.has(destinationId))
        db.insert(pageAlertDestination)
          .values({ pageId: page.id, destinationId })
          .run();
    if (mark)
      saveMark(
        db,
        "page",
        mark.key,
        page.id,
        { ...mark.detail, ticks: [...new Set(ids)] },
        now,
      );
  }
  for (const [key, mark] of marks) {
    if (used.has(key)) continue;
    db.delete(alertDestination)
      .where(eq(alertDestination.id, mark.itemId))
      .run();
    dropMark(db, "destination", key);
  }
}

function destinationExists(ctx: Apply, id: string): boolean {
  return (
    ctx.db
      .select({ id: alertDestination.id })
      .from(alertDestination)
      .where(eq(alertDestination.id, id))
      .get() !== undefined
  );
}

function untick(ctx: Apply, pageId: string, destinationIds: string[]): void {
  if (destinationIds.length === 0) return;
  ctx.db
    .delete(pageAlertDestination)
    .where(
      and(
        eq(pageAlertDestination.pageId, pageId),
        inArray(pageAlertDestination.destinationId, destinationIds),
      ),
    )
    .run();
}
