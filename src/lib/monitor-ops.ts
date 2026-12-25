import { pluralize } from "./format";
import type { ServerLimits } from "./server-limits";
import { recordComponentState } from "./component-history";
import { randomBytes } from "node:crypto";
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  max,
  ne,
} from "drizzle-orm";
import { getSqlite, type Db } from "@/db";
import {
  incident,
  incidentMonitor,
  monitor,
  type Monitor,
  type StatusPage,
} from "@/db/schema";
import { monitorAlert, resolveAlert } from "./alert-records";
import { alertChanged } from "./alert-paging";
import { bumpDataVersion } from "./data-version";
import { newId } from "./ids";
import { liveMonitor } from "./monitor-live";
import { forgetState, setState } from "./checks";
import { resolveAutoIncidentsForDeletedMonitor } from "./incidents";
import type { MonitorValues } from "./monitor-form";
import { accountMonitorCount } from "./limits";
import { fetchVendor, refreshVendorNow } from "./vendors";

/**
 * Creating, changing and removing monitors, shared by the dashboard
 * and the API. The server's monitor count is enforced here; components
 * never count against it.
 */

export { liveMonitor };

export function monitorCount(db: Db, pageId: string): number {
  return (
    db
      .select({ n: count() })
      .from(monitor)
      .where(
        and(
          eq(monitor.pageId, pageId),
          ne(monitor.type, "component"),
          liveMonitor,
        ),
      )
      .get()?.n ?? 0
  );
}

/**
 * How many more checked monitors this page can take: the page's own limit
 * and the account-wide one, whichever runs out first.
 */
export function monitorRoom(
  db: Db,
  page: StatusPage,
  limits: ServerLimits,
): number {
  return Math.max(
    0,
    Math.min(
      limits.monitorsPerPage - monitorCount(db, page.id),
      limits.monitors - accountMonitorCount(db, page.userId),
    ),
  );
}

/** Why a page cannot take another monitor, in the owner's terms. */
export function monitorRoomProblem(
  db: Db,
  page: StatusPage,
  limits: ServerLimits,
): string | null {
  if (monitorCount(db, page.id) >= limits.monitorsPerPage)
    return `This server allows ${pluralize(limits.monitorsPerPage, "monitor")} on a page.`;
  if (accountMonitorCount(db, page.userId) >= limits.monitors)
    return `This server allows a team ${pluralize(limits.monitors, "monitor")} across its pages.`;
  return null;
}

/** A component just pointed at a vendor should not wait for the next round. */
function readVendorSoon(db: Db, url: string): void {
  refreshVendorNow(
    { db, sqlite: getSqlite(), fetch: fetchVendor },
    url,
    Date.now(),
  ).catch((err: unknown) => console.error("[vendors] read failed", err));
}

export function createMonitor(
  db: Db,
  page: StatusPage,
  limits: ServerLimits,
  values: MonitorValues,
  now: number,
  /** The caller reads the vendor itself, once, after a batch. */
  opts: { readVendor?: boolean } = {},
): { monitor: Monitor } | { error: string } {
  if (values.type !== "component") {
    const problem = monitorRoomProblem(db, page, limits);
    if (problem) return { error: problem };
  }
  const last = db
    .select({ last: max(monitor.position) })
    .from(monitor)
    .where(eq(monitor.pageId, page.id))
    .get();
  const id = newId();
  db.insert(monitor)
    .values({
      id,
      pageId: page.id,
      ...values,
      heartbeatToken:
        values.type === "heartbeat"
          ? randomBytes(18).toString("base64url")
          : null,
      position: (last?.last ?? -1) + 1,
      createdAt: new Date(now),
    })
    .run();
  // A component starts up; there is nothing to wait for.
  if (values.type === "component") {
    setState(getSqlite(), {
      monitorId: id,
      status: "up",
      consecutiveFails: 0,
      consecutiveSlow: 0,
      since: now,
    });
    recordComponentState(db, id, "up", now);
  }
  bumpDataVersion();
  if (values.vendorUrl && opts.readVendor !== false)
    readVendorSoon(db, values.vendorUrl);
  const row = db.select().from(monitor).where(eq(monitor.id, id)).get();
  if (!row) throw new Error("monitor vanished");
  return { monitor: row };
}

/**
 * The type is fixed after creation: its history would not mean the same
 * thing.
 */
export function updateMonitorRow(
  db: Db,
  row: Monitor,
  values: MonitorValues,
): Monitor {
  const next = { ...values, type: row.type };
  // Let go of its vendor, the component is the owner's to set from here on.
  const released =
    row.vendorUrl !== null && !next.vendorUrl ? { vendorStateAt: null } : {};
  if (row.type === "component" || row.type === "heartbeat") next.url = "";
  // Pointed at another host or port, the date read from the old one is gone.
  const moved =
    next.url !== row.url || (next.port ?? null) !== (row.port ?? null)
      ? { expiresAt: null }
      : {};
  db.update(monitor)
    .set({ ...next, ...released, ...moved })
    .where(eq(monitor.id, row.id))
    .run();
  bumpDataVersion();
  if (
    next.vendorUrl &&
    (next.vendorUrl !== row.vendorUrl ||
      next.vendorComponent !== row.vendorComponent)
  )
    readVendorSoon(db, next.vendorUrl);
  const fresh = db.select().from(monitor).where(eq(monitor.id, row.id)).get();
  if (!fresh) throw new Error("monitor vanished");
  return fresh;
}

export function deleteMonitorRow(db: Db, row: Monitor): void {
  letGo(db, row, "removed", (tx) =>
    tx.delete(monitor).where(eq(monitor.id, row.id)).run(),
  );
}

/**
 * Ends what a monitor leaves open when it goes, then `change` it: its
 * automatic incidents and its outage's alert, which nothing else would
 * end. Bumps the data version.
 */
function letGo(
  db: Db,
  row: Monitor,
  became: "removed" | "archived",
  change: (tx: Parameters<Parameters<Db["transaction"]>[0]>[0]) => void,
): void {
  const now = Date.now();
  const resolved = db.transaction((tx) => {
    resolveAutoIncidentsForDeletedMonitor(tx, row.id, now, became);
    const open = monitorAlert(tx, row.id);
    const done = open
      ? resolveAlert(tx, open.id, { by: `The monitor was ${became}` }, now)
      : undefined;
    change(tx);
    return done;
  });
  bumpDataVersion();
  // Stops its escalation and the emergencies people were paged with.
  if (resolved)
    alertChanged(db, resolved, "resolved", now).catch((err: unknown) =>
      console.error("[escalation] stop failed", err),
    );
}

/**
 * Archives a monitor: off the page, unchecked, outside the server's counts,
 * its history kept. What it left open is resolved, as when it is removed.
 */
export function archiveMonitorRow(db: Db, row: Monitor, now: number): Monitor {
  if (row.archivedAt === null)
    letGo(db, row, "archived", (tx) => {
      // An automatic incident it shares with monitors still down stays
      // open; it must no longer wait on this one to come back. A removed
      // monitor's link goes with its row.
      const shared = tx
        .select({ id: incident.id })
        .from(incident)
        .innerJoin(incidentMonitor, eq(incidentMonitor.incidentId, incident.id))
        .where(
          and(
            eq(incidentMonitor.monitorId, row.id),
            eq(incident.auto, true),
            isNull(incident.resolvedAt),
          ),
        )
        .all()
        .map((r) => r.id);
      if (shared.length > 0)
        tx.delete(incidentMonitor)
          .where(
            and(
              eq(incidentMonitor.monitorId, row.id),
              inArray(incidentMonitor.incidentId, shared),
            ),
          )
          .run();
      tx.update(monitor)
        .set({ archivedAt: now })
        .where(eq(monitor.id, row.id))
        .run();
    });
  return db.select().from(monitor).where(eq(monitor.id, row.id)).get() ?? row;
}

/**
 * Brings an archived monitor back, last on its page, within the server's
 * monitor count as a new one would be.
 */
export function restoreMonitorRow(
  db: Db,
  page: StatusPage,
  limits: ServerLimits,
  row: Monitor,
): { monitor: Monitor } | { error: string } {
  if (row.archivedAt === null) return { monitor: row };
  if (row.type !== "component") {
    const problem = monitorRoomProblem(db, page, limits);
    if (problem) return { error: problem };
  }
  const last = db
    .select({ last: max(monitor.position) })
    .from(monitor)
    .where(and(eq(monitor.pageId, page.id), liveMonitor))
    .get();
  const now = Date.now();
  db.update(monitor)
    .set({
      archivedAt: null,
      position: (last?.last ?? -1) + 1,
      // A heartbeat's pings were not kept while it was archived: its clock
      // starts again now, not at the last ping before.
      ...(row.type === "heartbeat" ? { heartbeatLastAt: now } : {}),
    })
    .where(eq(monitor.id, row.id))
    .run();
  // Its state is from before it was archived: it starts again unchecked,
  // so no old outage carries on or ends. A component keeps the state
  // someone set.
  if (row.type !== "component") forgetState(getSqlite(), row.id);
  bumpDataVersion();
  const fresh = db.select().from(monitor).where(eq(monitor.id, row.id)).get();
  if (!fresh) throw new Error("monitor vanished");
  return { monitor: fresh };
}

export function pageMonitor(
  db: Db,
  pageId: string,
  id: string,
): Monitor | undefined {
  return db
    .select()
    .from(monitor)
    .where(and(eq(monitor.id, id), eq(monitor.pageId, pageId)))
    .get();
}

/** A page's live monitors in page order; archived ones are left out. */
export function listMonitors(db: Db, pageId: string): Monitor[] {
  return db
    .select()
    .from(monitor)
    .where(and(eq(monitor.pageId, pageId), liveMonitor))
    .orderBy(asc(monitor.position), asc(monitor.createdAt), asc(monitor.id))
    .all();
}

/** A page's archived monitors, the latest archived first. */
export function listArchivedMonitors(db: Db, pageId: string): Monitor[] {
  return db
    .select()
    .from(monitor)
    .where(and(eq(monitor.pageId, pageId), isNotNull(monitor.archivedAt)))
    .orderBy(desc(monitor.archivedAt), asc(monitor.id))
    .all();
}

// ---------------------------------------------------------------------------
// Order. A page shows its monitors by position, and a group where its first
// monitor stands, so the order of the groups follows from the monitors'.

/** A monitor's group as the page gathers it: its trimmed name, or null. */
export function groupKey(groupName: string | null): string | null {
  const name = groupName?.trim();
  return name ? name : null;
}

/**
 * Saves an order: each monitor's position becomes its place in the list.
 * Writes nothing when the page already stands so, and says whether it
 * wrote.
 */
function writeOrder(
  db: Db,
  rows: readonly Monitor[],
  ids: readonly string[],
): boolean {
  if (rows.every((m, i) => m.id === ids[i] && m.position === i)) return false;
  db.transaction((tx) => {
    ids.forEach((id, position) => {
      tx.update(monitor).set({ position }).where(eq(monitor.id, id)).run();
    });
  });
  bumpDataVersion();
  return true;
}

/**
 * Moves a monitor to a place in its page's order, from 0; a place past the
 * end is the end. The others keep their order around it.
 */
export function moveMonitorTo(
  db: Db,
  pageId: string,
  monitorId: string,
  to: number,
): void {
  const rows = listMonitors(db, pageId);
  const ids = rows.map((m) => m.id);
  const from = ids.indexOf(monitorId);
  if (from < 0) return;
  ids.splice(from, 1);
  ids.splice(Math.max(0, Math.min(to, ids.length)), 0, monitorId);
  writeOrder(db, rows, ids);
}

/** Moves a monitor one place up (-1) or down (1), for the dashboard's arrows. */
export function stepMonitor(
  db: Db,
  pageId: string,
  monitorId: string,
  direction: -1 | 1,
): void {
  const rows = listMonitors(db, pageId);
  const ids = rows.map((m) => m.id);
  const from = ids.indexOf(monitorId);
  const to = from + direction;
  if (from < 0 || to < 0 || to >= ids.length) return;
  [ids[from], ids[to]] = [ids[to], ids[from]];
  writeOrder(db, rows, ids);
}

/**
 * Sets a page's order, from either list:
 *
 * - monitorIds: every monitor on the page, each once, in the new order.
 * - groups: group names in the new order, null for the monitors in no
 *   group. Each group's monitors keep their order among themselves, and
 *   the groups left out follow in the order they had.
 *
 * Gives the monitors in their new order and whether anything moved, or
 * what is wrong with the list.
 */
export function orderMonitors(
  db: Db,
  pageId: string,
  input: {
    monitorIds?: readonly string[];
    groups?: readonly (string | null)[];
  },
): { monitors: Monitor[]; changed: boolean } | { error: string } {
  const rows = listMonitors(db, pageId);
  if ((input.monitorIds === undefined) === (input.groups === undefined))
    return { error: "Send monitorIds or groups, one of them." };
  let ids: string[];
  if (input.monitorIds !== undefined) {
    const given = input.monitorIds;
    const known = new Set(rows.map((m) => m.id));
    const unknown = given.find((id) => !known.has(id));
    if (unknown !== undefined)
      return { error: `No monitor ${unknown} on this page.` };
    if (new Set(given).size !== given.length)
      return { error: "monitorIds names a monitor more than once." };
    const missing = rows.filter((m) => !given.includes(m.id));
    if (missing.length > 0)
      return {
        error: `monitorIds has to name every monitor on the page; it leaves out ${missing
          .map((m) => m.id)
          .join(", ")}.`,
      };
    ids = [...given];
  } else {
    const wanted = (input.groups ?? []).map((g) => groupKey(g));
    const present = [...new Set(rows.map((m) => groupKey(m.groupName)))];
    const unknown = wanted.find((g) => !present.includes(g));
    if (unknown !== undefined)
      return {
        error:
          unknown === null
            ? "No monitor on this page is outside a group."
            : `No group named ${unknown} on this page.`,
      };
    if (new Set(wanted).size !== wanted.length)
      return { error: "groups names a group more than once." };
    const order = [...wanted, ...present.filter((g) => !wanted.includes(g))];
    ids = order.flatMap((g) =>
      rows.filter((m) => groupKey(m.groupName) === g).map((m) => m.id),
    );
  }
  const changed = writeOrder(db, rows, ids);
  return { monitors: listMonitors(db, pageId), changed };
}
