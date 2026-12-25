import type Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import type { Db } from "@/db";
import {
  componentState,
  deploy,
  incident,
  incidentMonitor,
  incidentUpdate,
  monitor,
  statusPage,
  type Monitor,
} from "@/db/schema";
import { saveSetting } from "@/db/settings";
import { getState, rollUpOldHours, setState } from "../checks";
import { marksOf, saveMark } from "../config-file/marks";
import { bumpDataVersion } from "../data-version";
import { describeError, formatDuration } from "../format";
import { homeLocation } from "../prober";
import { resolveSetting } from "../settings";
import { columnsOf, findLegacyDb, openReadOnly, say } from "./files";

export { isLegacyDb, settleDbPath } from "./files";

/**
 * Brings over what a standalone release from before the dashboard (0.5 and
 * older) kept in its own database: every check, the hourly totals, the
 * state each monitor was in, deploys, the outages it recorded and the
 * states of components. Its pages and monitors were in config.yaml, so the
 * rows find theirs by the names the file has.
 *
 * Runs once, in one transaction with the note that it ran: stopped halfway
 * it has done nothing, and the next start does it all. Checks this version
 * has made since are left alone; only what is older than them comes in.
 */

const HOUR_MS = 60 * 60 * 1000;
/** How long the old release kept every check when its file did not say. */
const OLD_RETENTION_DAYS = 90;

export interface LegacyCounts {
  checks: number;
  hours: number;
  deploys: number;
  incidents: number;
  /** Pages and monitors of the old database that config.yaml does not name. */
  unmatched: string[];
}

/** The mark that says a database has been brought over. */
const DONE = "database";

export function importLegacy(
  db: Db,
  sqlite: Database.Database,
  now: number,
  log: (message: string) => void = say,
): LegacyCounts | null {
  if (marksOf(db, "legacy").has(DONE)) return null;
  const path = findLegacyDb();
  if (path === null) return null;
  const pages = pagesByOldName(db);
  if (pages.size === 0) {
    log(
      `found ${path}, the database of an older release. Its history is brought over once config.yaml, with the names it had then, is in place.`,
    );
    return null;
  }
  log(`bringing over ${path}; a year of checks takes some seconds`);
  const started = Date.now();
  const old = openReadOnly(path);
  try {
    const counts = db.transaction(() => {
      const done = bringOver(db, sqlite, old.db, pages, now);
      if (done === null) return null;
      // Kept as long as before, unless this server was told otherwise.
      if (resolveSetting("retentionDays").origin === "default")
        saveSetting(db, "retentionDays", OLD_RETENTION_DAYS, null, now);
      saveMark(db, "legacy", DONE, path, { ...done }, now);
      return done;
    });
    if (counts === null) {
      log(
        `found ${path}, but none of its pages and monitors have the names config.yaml gives them now, so nothing was brought over`,
      );
      return null;
    }
    rollUpOldHours(sqlite, now);
    bumpDataVersion();
    log(
      `brought over ${path} in ${((Date.now() - started) / 1000).toFixed(1)} s: ${counts.checks} checks, ${counts.hours} hours, ${counts.incidents} outages, ${counts.deploys} deploys. The old file is as it was.`,
    );
    if (counts.unmatched.length > 0)
      log(`not in config.yaml, so left behind: ${counts.unmatched.join(", ")}`);
    return counts;
  } finally {
    old.close();
  }
}

/** The pages config.yaml made, by the name the old database files them under. */
function pagesByOldName(db: Db): Map<string, string> {
  return new Map(
    [...marksOf(db, "page").values()].flatMap((m) =>
      typeof m.detail.name === "string" ? [[m.detail.name, m.itemId]] : [],
    ),
  );
}

type Row = Record<string, string | number | null>;

/** A page or monitor of the old database, with what it is now. */
interface Item {
  site: string;
  name: string;
  row: Monitor;
}

function bringOver(
  db: Db,
  sqlite: Database.Database,
  old: Database.Database,
  pages: Map<string, string>,
  now: number,
): LegacyCounts | null {
  const read = reader(old);
  const monitors = new Map(
    db
      .select()
      .from(monitor)
      .all()
      .map((m) => [m.id, m]),
  );
  const byName = new Map<string, Monitor>();
  for (const [key, mark] of marksOf(db, "monitor")) {
    const row = monitors.get(mark.itemId);
    if (row) byName.set(key, row);
  }
  const unmatched = new Set<string>();
  const find = (site: string, name: string): Monitor | undefined => {
    const pageId = pages.get(site);
    const row = pageId ? byName.get(`${pageId}/${name}`) : undefined;
    if (!row) unmatched.add(pageId ? `${site}: ${name}` : site);
    return row;
  };
  const items: Item[] = [];
  for (const { site, name } of read.names()) {
    const row = find(site, name);
    if (row) items.push({ site, name, row });
  }
  const counts: LegacyCounts = {
    checks: 0,
    hours: 0,
    deploys: 0,
    incidents: 0,
    unmatched: [],
  };
  const location = homeLocation();
  for (const item of items) {
    const until = firstCheck(sqlite, item.row);
    counts.checks += bringChecks(sqlite, read, item, location, until);
    counts.hours += bringHours(sqlite, read, item, location, until);
    bringState(db, sqlite, read, item);
    bringComponent(db, sqlite, read, item, now);
    counts.incidents += bringOutages(db, read, item);
  }
  for (const site of read.sites()) {
    const pageId = pages.get(site);
    if (pageId) counts.deploys += bringDeploys(db, read, site, pageId);
    else unmatched.add(site);
  }
  counts.unmatched = [...unmatched].sort();
  // Everything was called something else: a file that is not its own yet.
  return items.length === 0 && counts.deploys === 0 ? null : counts;
}

/** Reads the old tables, whichever of its releases wrote them last. */
function reader(old: Database.Database) {
  const columns = new Map<string, Set<string>>();
  const has = (table: string) => {
    const held = columns.get(table) ?? columnsOf(old, table);
    columns.set(table, held);
    return held;
  };
  /** The first releases called monitors checkpoints, in their tables too. */
  const nameOf = (table: string) =>
    has(table).has("checkpoint") ? "checkpoint" : "monitor";
  const pick = (table: string, wanted: string[]) =>
    wanted.map((c) => (has(table).has(c) ? c : `NULL AS ${c}`)).join(", ");
  const stateTable =
    has("monitor_state").size > 0 ? "monitor_state" : "checkpoint_state";
  const rows = (
    table: string,
    wanted: string[],
    item: Pick<Item, "site" | "name">,
    order: string,
    name = nameOf(table),
  ): Iterable<Row> =>
    has(table).size === 0
      ? []
      : (old
          .prepare(
            `SELECT ${pick(table, wanted)} FROM ${table}
             WHERE site = ? AND ${name} = ? ORDER BY ${order}`,
          )
          .iterate(item.site, item.name) as Iterable<Row>);
  const distinct = (sql: string[]) =>
    sql.length === 0 ? [] : old.prepare(sql.join(" UNION ")).all();
  return {
    rows,
    stateTable,
    /** Each monitor and component any table has something about. */
    names(): Array<{ site: string; name: string }> {
      const named: Array<[string, string]> = [
        ["checks", nameOf("checks")],
        ["check_hour", nameOf("check_hour")],
        [stateTable, nameOf(stateTable)],
        ["heartbeat", nameOf("heartbeat")],
        ["component_state", "component"],
        ["vendor_state", "component"],
      ];
      return distinct(
        named
          .filter(([table]) => has(table).size > 0)
          .map(([t, c]) => `SELECT DISTINCT site, ${c} AS name FROM ${t}`),
      ) as Array<{ site: string; name: string }>;
    },
    sites(): string[] {
      return (
        distinct(
          has("deploy").size > 0 ? ["SELECT DISTINCT site FROM deploy"] : [],
        ) as Array<{ site: string }>
      ).map((r) => r.site);
    },
    deploys(site: string): Row[] {
      return old
        .prepare(
          `SELECT id, version, note, url, at FROM deploy WHERE site = ? ORDER BY at`,
        )
        .all(site) as Row[];
    },
  };
}
type Reader = ReturnType<typeof reader>;

/** When this version first checked a monitor: what is older comes from the old one. */
function firstCheck(sqlite: Database.Database, row: Monitor): number {
  const ts = sqlite
    .prepare("SELECT MIN(ts) FROM check_result WHERE monitor_num = ?")
    .pluck()
    .get(row.num) as number | null;
  return ts ?? Infinity;
}

const CHECK_COLUMNS = [
  "ts",
  "ok",
  "status_code",
  "latency_ms",
  "error",
  "maintenance",
  "dns_ms",
  "connect_ms",
  "tls_ms",
  "first_byte_ms",
];

function bringChecks(
  sqlite: Database.Database,
  read: Reader,
  { site, name, row }: Item,
  location: string,
  until: number,
): number {
  // Without `slow` and `outage`: neither was kept for a single check, and
  // the scheduler works the outages out when it starts.
  const insert = sqlite.prepare(
    `INSERT INTO check_result (monitor_num, location, ts, ok, status_code, latency_ms, error, maintenance, dns_ms, connect_ms, tls_ms, first_byte_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let count = 0;
  let last = -Infinity;
  for (const c of read.rows("checks", CHECK_COLUMNS, { site, name }, "ts")) {
    // Two checks could share a millisecond there; here they cannot.
    const ts = Math.max(Number(c.ts), last + 1);
    if (ts >= until) break;
    last = ts;
    insert.run(
      row.num,
      location,
      ts,
      c.ok,
      c.status_code,
      c.latency_ms,
      c.error,
      c.maintenance ?? 0,
      c.dns_ms,
      c.connect_ms,
      c.tls_ms,
      c.first_byte_ms,
    );
    count++;
  }
  return count;
}

const HOUR_COLUMNS = [
  "ts",
  "total",
  "up",
  "timeouts",
  "slow",
  "maintenance",
  "latency_sum",
  "latency_n",
  "latency_p50",
  "latency_p95",
];

function bringHours(
  sqlite: Database.Database,
  read: Reader,
  { site, name, row }: Item,
  location: string,
  until: number,
): number {
  // The slowest reading of each hour was not kept; the checks have it for
  // as long as they go back, and the 95th percentile stands in before that.
  const slowest = new Map(
    sqlite
      .prepare(
        `SELECT (ts / ${HOUR_MS}) * ${HOUR_MS}, MAX(latency_ms) FROM check_result
         WHERE monitor_num = ? AND ok = 1 AND maintenance = 0 GROUP BY 1`,
      )
      .raw()
      .all(row.num) as Array<[number, number | null]>,
  );
  const hour = sqlite.prepare(
    `INSERT INTO check_hour (monitor_id, ts, total, up, timeouts, slow, maintenance, latency_sum, latency_max, latency_n)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(monitor_id, ts) DO UPDATE SET
       total = total + excluded.total, up = up + excluded.up,
       timeouts = timeouts + excluded.timeouts, slow = slow + excluded.slow,
       maintenance = maintenance + excluded.maintenance,
       latency_sum = latency_sum + excluded.latency_sum,
       latency_max = MAX(latency_max, excluded.latency_max),
       latency_n = latency_n + excluded.latency_n`,
  );
  const place = sqlite.prepare(
    `INSERT INTO check_location_hour (monitor_id, ts, location, up, latency_sum, down, latency_p50, latency_p95)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(monitor_id, ts, location) DO UPDATE SET
       up = up + excluded.up, latency_sum = latency_sum + excluded.latency_sum,
       down = down + excluded.down, latency_p50 = NULL, latency_p95 = NULL`,
  );
  let count = 0;
  for (const h of read.rows("check_hour", HOUR_COLUMNS, { site, name }, "ts")) {
    const ts = Number(h.ts);
    if (ts >= until) break;
    const total = Number(h.total);
    const up = Number(h.up);
    const sum = Number(h.latency_sum);
    const n = Number(h.latency_n);
    const mean = n > 0 ? Math.round(sum / n) : 0;
    const max = slowest.get(ts) ?? h.latency_p95 ?? mean;
    hour.run(
      row.id,
      ts,
      total,
      up,
      h.timeouts,
      h.slow,
      h.maintenance,
      sum,
      max,
      n,
    );
    // Components and heartbeats aside, every reading was taken here.
    if (total > 0 && row.type !== "heartbeat")
      place.run(
        row.id,
        ts,
        location,
        up,
        sum,
        total - up,
        n > 0 ? h.latency_p50 : null,
        n > 0 ? h.latency_p95 : null,
      );
    count++;
  }
  return count || hoursFromChecks(sqlite, row, location, until);
}

/** The totals of a release from before it kept any, from its checks. */
function hoursFromChecks(
  sqlite: Database.Database,
  row: Monitor,
  location: string,
  until: number,
): number {
  const upTo = Math.min(until, Number.MAX_SAFE_INTEGER);
  const done = sqlite
    .prepare(
      `INSERT INTO check_hour (monitor_id, ts, total, up, timeouts, slow, maintenance, latency_sum, latency_max, latency_n)
       SELECT ?, (ts / ${HOUR_MS}) * ${HOUR_MS},
              SUM(maintenance = 0), SUM(ok = 1 AND maintenance = 0),
              SUM(ok = 0 AND maintenance = 0 AND error = 'timeout'),
              SUM(ok = 1 AND maintenance = 0 AND latency_ms > ?),
              SUM(maintenance = 1),
              COALESCE(SUM(CASE WHEN ok = 1 AND maintenance = 0 THEN latency_ms END), 0),
              COALESCE(MAX(CASE WHEN ok = 1 AND maintenance = 0 THEN latency_ms END), 0),
              SUM(ok = 1 AND maintenance = 0 AND latency_ms IS NOT NULL)
       FROM check_result WHERE monitor_num = ? AND ts < ? GROUP BY 2
       ON CONFLICT(monitor_id, ts) DO NOTHING`,
    )
    .run(
      row.id,
      row.slowThresholdMs ?? Number.MAX_SAFE_INTEGER,
      row.num,
      upTo,
    ).changes;
  if (row.type !== "heartbeat")
    sqlite
      .prepare(
        `INSERT INTO check_location_hour (monitor_id, ts, location, up, latency_sum, down)
         SELECT ?, (ts / ${HOUR_MS}) * ${HOUR_MS}, location, SUM(ok = 1),
                COALESCE(SUM(CASE WHEN ok = 1 THEN latency_ms END), 0), SUM(ok = 0)
         FROM check_result
         WHERE monitor_num = ? AND ts < ? AND maintenance = 0 AND location = ?
         GROUP BY 2
         ON CONFLICT(monitor_id, ts, location) DO NOTHING`,
      )
      .run(row.id, row.num, upTo, location);
  return done;
}

const STATUSES = ["up", "slow", "down"] as const;

/** The state a monitor was in, so that an outage going on is not new again. */
function bringState(
  db: Db,
  sqlite: Database.Database,
  read: Reader,
  item: Item,
): void {
  const { row } = item;
  const [state] = read.rows(
    read.stateTable,
    [
      "status",
      "consecutive_fails",
      "consecutive_slow",
      "since",
      "last_alert_at",
      "expires_at",
    ],
    item,
    "since",
  );
  const status = STATUSES.find((s) => s === state?.status);
  if (state && status && !getState(sqlite, row.id))
    setState(sqlite, {
      monitorId: row.id,
      status,
      consecutiveFails: Number(state.consecutive_fails),
      consecutiveSlow: Number(state.consecutive_slow ?? 0),
      since: Number(state.since),
      lastAlertAt:
        state.last_alert_at === null ? null : Number(state.last_alert_at),
      scope: null,
    });
  const [beat] = read.rows("heartbeat", ["last_ping_at"], item, "last_ping_at");
  const expiresAt = row.expiresAt ?? state?.expires_at ?? null;
  const heartbeatLastAt = row.heartbeatLastAt ?? beat?.last_ping_at ?? null;
  if (expiresAt !== row.expiresAt || heartbeatLastAt !== row.heartbeatLastAt)
    db.update(monitor)
      .set({
        expiresAt: expiresAt === null ? null : Number(expiresAt),
        heartbeatLastAt:
          heartbeatLastAt === null ? null : Number(heartbeatLastAt),
      })
      .where(eq(monitor.id, row.id))
      .run();
}

const COMPONENT_STATUS: Record<string, "up" | "slow" | "down"> = {
  operational: "up",
  degraded: "slow",
  partial: "down",
  major: "down",
};

function bringComponent(
  db: Db,
  sqlite: Database.Database,
  read: Reader,
  item: Item,
  now: number,
): void {
  const { row } = item;
  if (row.type !== "component") return;
  let last: { status: "up" | "slow" | "down"; at: number } | undefined;
  for (const s of read.rows(
    "component_state",
    ["state", "at"],
    item,
    "at",
    "component",
  )) {
    const status = COMPONENT_STATUS[String(s.state)];
    if (!status) continue;
    last = { status, at: Number(s.at) };
    db.insert(componentState)
      .values({ monitorId: row.id, ...last })
      .onConflictDoNothing()
      .run();
  }
  const [vendor] = row.vendorUrl
    ? read.rows("vendor_state", ["state", "since"], item, "since", "component")
    : [];
  const status = vendor && COMPONENT_STATUS[String(vendor.state)];
  if (status) {
    last = { status, at: Number(vendor.since) };
    db.update(monitor)
      .set({ vendorStateAt: now })
      .where(eq(monitor.id, row.id))
      .run();
  }
  const held = getState(sqlite, row.id);
  // In the state it was left in, it has been so since then, not since today.
  if (last && (status || held?.status === last.status))
    setState(sqlite, {
      monitorId: row.id,
      status: last.status,
      consecutiveFails: 0,
      consecutiveSlow: 0,
      since: last.at,
      lastAlertAt: null,
      scope: null,
    });
}

/** The outages the old version recorded, under the ids their pages had. */
function bringOutages(db: Db, read: Reader, item: Item): number {
  const { name, row } = item;
  let count = 0;
  for (const o of read.rows(
    "auto_incident",
    ["id", "started_at", "resolved_at", "error"],
    item,
    "started_at",
  )) {
    const id = `auto-${o.id}`;
    const startedAt = Number(o.started_at);
    const resolvedAt = o.resolved_at === null ? null : Number(o.resolved_at);
    const made = db
      .insert(incident)
      .values({
        id,
        pageId: row.pageId,
        kind: "incident",
        title: `${name} is down`,
        status: resolvedAt === null ? "investigating" : "resolved",
        startedAt,
        resolvedAt,
        auto: true,
        // Nobody is mailed about an outage from before the upgrade.
        notifiedAt: startedAt,
        createdAt: new Date(startedAt),
        updatedAt: new Date(resolvedAt ?? startedAt),
      })
      .onConflictDoNothing()
      .run().changes;
    if (made === 0) continue;
    count++;
    db.insert(incidentMonitor)
      .values({ incidentId: id, monitorId: row.id })
      .run();
    const why = o.error === null ? "" : ` (${describeError(String(o.error))})`;
    db.insert(incidentUpdate)
      .values({
        id: `${id}-opened`,
        incidentId: id,
        status: "investigating",
        body: `${name} stopped responding to checks${why}. Opened automatically.`,
        createdAt: startedAt,
      })
      .run();
    if (resolvedAt !== null)
      db.insert(incidentUpdate)
        .values({
          id: `${id}-resolved`,
          incidentId: id,
          status: "resolved",
          body: `Recovered after ${formatDuration(resolvedAt - startedAt)}. Resolved automatically.`,
          createdAt: resolvedAt,
        })
        .run();
  }
  return count;
}

function bringDeploys(
  db: Db,
  read: Reader,
  site: string,
  pageId: string,
): number {
  const page = db
    .select({ id: statusPage.id })
    .from(statusPage)
    .where(eq(statusPage.id, pageId))
    .get();
  if (!page) return 0;
  let count = 0;
  for (const d of read.deploys(site))
    count += db
      .insert(deploy)
      .values({
        id: `deploy-${d.id}`,
        pageId,
        version: String(d.version),
        note: d.note === null ? null : String(d.note),
        url: d.url === null ? null : String(d.url),
        ts: Number(d.at),
        createdAt: new Date(Number(d.at)),
      })
      .onConflictDoNothing()
      .run().changes;
  return count;
}
