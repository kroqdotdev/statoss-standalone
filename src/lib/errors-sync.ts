import { serverLimits } from "./server-limits";
import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { Db } from "@/db";
import {
  app,
  appEnvironment,
  appKey,
  errorsSync,
  issue,
  issueActivity,
  issueHash,
  type IssuePriority,
} from "@/db/schema";
import { SchemaLookup, appSchemas } from "./app-schema";
import { APP_RATE_PER_MINUTE, KEY_RATE_MAX } from "./dsn-protection";
import type { ChClient } from "./clickhouse";
import { newId } from "./ids";
import { logsSettingsOf } from "./logs-settings";
import { compareReleases, firstSeenOf } from "./releases";
import { OWN_CATEGORY, OWN_LEVEL } from "./schema-sql";

/**
 * The primary's half of error intake. The errors
 * box cannot reach this box, so this box does the talking: it pushes the
 * live keys into ClickHouse for intake to read, and pulls the groups that
 * received events back into SQLite as issues.
 */

export { takeKeyPush, wantKeyPush } from "./key-push";

/** How often the keys go to ClickHouse when nothing asked sooner. */
export const KEYS_PUSH_MS = 60_000;

/**
 * Events a minute one key may send before intake answers 429, at most and
 * for a key that has not set its own (src/lib/dsn-protection.ts).
 */
export const ERRORS_RATE_PER_MINUTE = KEY_RATE_MAX;

/** Events a minute one app may send over all its keys. */
export const ERRORS_APP_RATE_PER_MINUTE = APP_RATE_PER_MINUTE;

/**
 * How far behind now the pull reads, by ClickHouse's own write time
 * (events.inserted): longer than an insert takes to land, which intake
 * keeps small, so no row turns up behind the cursor.
 */
export const PULL_LAG_MS = 15_000;

/**
 * The longest span of inserted time one pull reads. After a long stall the
 * cursor catches up in pieces of this size, so no pull is an oversized
 * query that times out again and again.
 */
export const PULL_MAX_MS = 60 * 60_000;

/** New and regressed read ongoing this long after they began. */
export const FRESH_MS = 7 * 24 * 60 * 60_000;

export interface KeyRow {
  snapshot: number;
  key: string;
  app_num: number;
  app_id: string;
  team_id: string;
  monthly_quota: number;
  retention_days: number;
  /** Events a minute the key may send (10 to 1,200). */
  rate_per_minute: number;
  /**
   * The websites the key may be used from, host names with an optional
   * leading `*.`; empty for any. Intake refuses a request whose Origin or
   * Referer names another host.
   */
  allowed_origins: string[];
  /**
   * The percent (1 to 100) of the team's monthly quota the key's app may
   * use.
   */
  app_quota_share: number;
  /** 1 when the team has logs so intake takes lines from the key. */
  logs_on: 0 | 1;
  /** The team's daily cap for log bytes. */
  logs_daily_bytes: number;
  logs_retention_days: number;
}

/**
 * Every live key, with what intake decides with: the team's quota and
 * retention for errors, and its daily cap and retention for logs.
 */
export function keySnapshot(db: Db, snapshot: number): KeyRow[] {
  const rows = db
    .select({
      key: appKey.key,
      num: app.num,
      appId: app.id,
      teamId: app.teamId,
      allowedOrigins: appKey.allowedOrigins,
      ratePerMinute: appKey.ratePerMinute,
      errorsShare: app.errorsShare,
    })
    .from(appKey)
    .innerJoin(app, eq(app.id, appKey.appId))
    .where(isNull(appKey.revokedAt))
    .all();
  const teams = new Map<
    string,
    {
      on: boolean;
      quota: number;
      days: number;
      logs: boolean;
      logBytes: number;
      logDays: number;
    }
  >();
  const team = (id: string) => {
    let t = teams.get(id);
    if (!t) {
      const limits = serverLimits();
      const logs = logsSettingsOf(db, id);
      t = {
        on: true,
        quota: limits.errorsPerMonth,
        days: limits.errorRetentionDays,
        logs: true,
        logBytes: logs.dailyCapBytes,
        logDays: logs.retentionDays,
      };
      teams.set(id, t);
    }
    return t;
  };
  // An app's share only guards a team's other apps: a team whose keys all
  // belong to one app has nothing to guard, so that app may use it all.
  const appsOf = new Map<string, Set<string>>();
  for (const r of rows) {
    const set = appsOf.get(r.teamId) ?? new Set<string>();
    set.add(r.appId);
    appsOf.set(r.teamId, set);
  }
  const shareOf = (r: (typeof rows)[number]) =>
    (appsOf.get(r.teamId)?.size ?? 0) > 1 ? r.errorsShare : 100;
  return rows
    .filter((r) => team(r.teamId).on)
    .map((r) => ({
      snapshot,
      key: r.key,
      app_num: r.num,
      app_id: r.appId,
      team_id: r.teamId,
      monthly_quota: team(r.teamId).quota,
      retention_days: team(r.teamId).days,
      rate_per_minute: r.ratePerMinute,
      allowed_origins: r.allowedOrigins,
      app_quota_share: shareOf(r),
      logs_on: team(r.teamId).logs ? 1 : 0,
      logs_daily_bytes: team(r.teamId).logBytes,
      logs_retention_days: team(r.teamId).logDays,
    }));
}

/** The columns of errors.app_keys that protect a browser key (intake/schema.sql). */
export const PROTECTION_COLUMNS = ["allowed_origins", "app_quota_share"];

/** The box is looked at this often for the columns above. */
export const BOX_CHECK_EVERY_MS = 60 * 60_000;

let boxCheckedAt = 0;

/** Forgets that the box was looked at (for tests). */
export function forgetBoxCheck(): void {
  boxCheckedAt = 0;
}

/**
 * Says so when errors.app_keys lacks the columns that carry a key's
 * allowed websites and its app's share. ClickHouse skips the fields of
 * an insert that its table has no column for, so a box whose schema step
 * failed (the deploy only warns) takes the push and keeps no protection:
 * intake then behaves as it did before them. Looked at once an hour, and
 * never in the push's way.
 */
async function warnIfBoxBehind(ch: ChClient, now: number): Promise<void> {
  if (boxCheckedAt && now - boxCheckedAt < BOX_CHECK_EVERY_MS) return;
  boxCheckedAt = now;
  try {
    const [row] = await ch.query<{ n: string }>(
      "SELECT count() AS n FROM system.columns WHERE database = 'errors' AND table = 'app_keys' AND name IN ({names:Array(String)})",
      { names: PROTECTION_COLUMNS },
    );
    if (row && Number(row.n) < PROTECTION_COLUMNS.length)
      console.warn(
        "[errors-sync] errors.app_keys lacks the columns for allowed websites and the app's share, so intake keeps neither; restart the intake, which updates the tables",
      );
  } catch {
    // The push goes on; ClickHouse not answering shows there.
  }
}

function syncRow(db: Db) {
  return db.select().from(errorsSync).where(eq(errorsSync.id, 1)).get();
}

/**
 * Writes a new snapshot of the keys: the rows in one insert, then the
 * snapshot's own row, which is what intake looks for.
 */
export async function pushKeys(
  ch: ChClient,
  db: Db,
  now: number,
): Promise<number> {
  const rows = keySnapshot(db, now);
  await warnIfBoxBehind(ch, now);
  await ch.insert("errors.app_keys", rows);
  await ch.insert("errors.app_keys_snapshots", [
    { snapshot: now, rows: rows.length },
  ]);
  db.insert(errorsSync)
    .values({ id: 1, receivedUpTo: 0, keysPushedAt: now })
    .onConflictDoUpdate({
      target: errorsSync.id,
      set: { keysPushedAt: now },
    })
    .run();
  return rows.length;
}

/** One group's events since the last pull, as ClickHouse sums them up. */
export interface GroupRow {
  app_num: number;
  hash: string;
  first: number;
  last: number;
  /** The latest arrival at intake, by intake's clock rather than the SDK's. */
  received: number;
  count: number;
  title: string;
  culprit: string;
  level: string;
  type: string;
  platform: string;
  environments: string[];
  /** The release of the latest event, "" for none. */
  release: string;
  /** The release of the earliest event, "" for none. */
  firstRelease: string;
  /** Every release the events named, up to ten. */
  releases?: string[];
  /** The latest event's category, as sent or as the app's rules set it. */
  category?: string;
  /** The latest event's Sentry level, beside an app's own in `level`. */
  sentryLevel?: string;
}

/** The priority a level gives, until a person sets one. */
export function priorityOf(level: string): IssuePriority {
  if (level === "fatal" || level === "error") return "high";
  if (level === "warning") return "medium";
  if (level === "info" || level === "debug") return "low";
  return "high";
}

/** A group applied to an issue, for the issue alert rules that follow. */
export interface Touched {
  issueId: string;
  appId: string;
  appNum: number;
  hash: string;
  /** The group made the issue. */
  made: boolean;
  /** The group reopened the issue after a resolve. */
  regressed: boolean;
}

export interface ApplyResult {
  made: number;
  updated: number;
  regressed: number;
  touched: Touched[];
}

/**
 * Turns groups into issues in one transaction: a new hash makes an issue,
 * a known one moves its issue on, and an event after a resolve or after an
 * archive ran out opens the issue again.
 */
export function applyGroups(
  db: Db,
  groups: readonly GroupRow[],
  now: number,
): ApplyResult {
  const result: ApplyResult = {
    made: 0,
    updated: 0,
    regressed: 0,
    touched: [],
  };
  if (groups.length === 0) return result;
  const nums = [...new Set(groups.map((g) => g.app_num))];
  const rows = db
    .select({ id: app.id, num: app.num, schemaVersion: app.schemaVersion })
    .from(app)
    .where(inArray(app.num, nums))
    .all();
  const apps = new Map(rows.map((a) => [a.num, a.id]));
  // A level's priority comes from its severity in the app's schema.
  const lookups = new Map(
    [...appSchemas(db, rows)].map(([id, s]) => [id, new SchemaLookup(s)]),
  );
  db.transaction((tx) => {
    const seen = new Map<string, { first: number; last: number }>();
    for (const g of groups) {
      const appId = apps.get(g.app_num);
      // An app removed since its events came: they go with its retention.
      if (!appId) continue;
      const span = seen.get(appId);
      seen.set(appId, {
        first: Math.min(span?.first ?? g.first, g.first),
        last: Math.max(span?.last ?? g.last, g.last),
      });
      for (const name of g.environments)
        if (name !== "")
          tx.insert(appEnvironment)
            .values({ appId, name: name.slice(0, 64), firstSeenAt: g.first })
            .onConflictDoNothing()
            .run();
      const held = tx
        .select({ issueId: issueHash.issueId })
        .from(issueHash)
        .where(and(eq(issueHash.appId, appId), eq(issueHash.groupHash, g.hash)))
        .get();
      if (!held) {
        // From the app's own counter, never max + 1: a merge removes
        // issues, and their short ids must not come back on new ones.
        const num =
          (tx
            .select({ seq: app.issueSeq })
            .from(app)
            .where(eq(app.id, appId))
            .get()?.seq ?? 0) + 1;
        tx.update(app).set({ issueSeq: num }).where(eq(app.id, appId)).run();
        const id = newId();
        tx.insert(issue)
          .values({
            id,
            appId,
            num,
            title: g.title.slice(0, 500) || "<unlabeled event>",
            culprit: g.culprit.slice(0, 500),
            level: g.level,
            category: (g.category ?? "").slice(0, 64),
            type: g.type,
            platform: g.platform,
            status: "unresolved",
            substatus: "new",
            substatusAt: now,
            priority:
              lookups.get(appId)?.priority(g.level, g.sentryLevel) ??
              priorityOf(g.level),
            firstSeen: g.first,
            lastSeen: g.last,
            timesSeen: g.count,
            createdAt: now,
            firstRelease: (g.firstRelease || g.release).slice(0, 200),
            lastRelease: g.release.slice(0, 200),
          })
          .run();
        tx.insert(issueHash)
          .values({ appId, groupHash: g.hash, issueId: id })
          .run();
        tx.insert(issueActivity)
          .values({
            id: newId(),
            issueId: id,
            kind: "first-seen",
            createdAt: g.first,
          })
          .run();
        result.made++;
        result.touched.push({
          issueId: id,
          appId,
          appNum: g.app_num,
          hash: g.hash,
          made: true,
          regressed: false,
        });
        continue;
      }
      const it = tx
        .select()
        .from(issue)
        .where(eq(issue.id, held.issueId))
        .get();
      if (!it) continue;
      const newer = g.last >= it.lastSeen;
      // By arrival, not by the event's own time: an app whose clock runs
      // slow must still reopen what was resolved.
      // Resolved by a release, events that all name older releases (a
      // cached bundle, a server not yet rolled) do not bring it back.
      const resolvedIn = it.resolvedInRelease;
      const straggler =
        resolvedIn !== null &&
        (g.releases?.length ? g.releases : [g.release]).every((r) => {
          if (r === "" || r === resolvedIn) return false;
          const order = compareReleases(
            { version: r, firstSeen: firstSeenOf(tx, appId, r) },
            {
              version: resolvedIn,
              firstSeen: firstSeenOf(tx, appId, resolvedIn),
            },
          );
          return order !== null && order < 0;
        });
      const reopen =
        (it.status === "resolved" &&
          it.resolvedAt !== null &&
          g.received > it.resolvedAt &&
          !straggler) ||
        (it.status === "archived" &&
          it.archivedUntil !== null &&
          it.archivedUntil <= now);
      const regressed = reopen && it.status === "resolved";
      tx.update(issue)
        .set({
          firstSeen: Math.min(it.firstSeen, g.first),
          lastSeen: Math.max(it.lastSeen, g.last),
          timesSeen: it.timesSeen + g.count,
          ...(newer
            ? {
                title: g.title.slice(0, 500) || it.title,
                culprit: g.culprit.slice(0, 500),
                level: g.level,
                category: (g.category ?? "").slice(0, 64),
                ...(it.prioritySet
                  ? {}
                  : {
                      priority:
                        lookups.get(appId)?.priority(g.level, g.sentryLevel) ??
                        priorityOf(g.level),
                    }),
                ...(g.release ? { lastRelease: g.release.slice(0, 200) } : {}),
              }
            : {}),

          ...(reopen
            ? {
                status: "unresolved" as const,
                substatus: regressed ? "regressed" : "ongoing",
                substatusAt: now,
                resolvedAt: null,
                archivedUntil: null,
                reviewedAt: null,
                resolveAfter: null,
                resolveAfterAt: null,
                resolvedInRelease: null,
              }
            : {}),
        })
        .where(eq(issue.id, it.id))
        .run();
      if (reopen)
        tx.insert(issueActivity)
          .values({
            id: newId(),
            issueId: it.id,
            kind: regressed ? "regressed" : "unarchived",
            // A regression names the release that brought it back.
            body: regressed ? g.release.slice(0, 200) : "",
            createdAt: now,
          })
          .run();
      if (regressed) result.regressed++;
      result.updated++;
      result.touched.push({
        issueId: it.id,
        appId,
        appNum: g.app_num,
        hash: g.hash,
        made: false,
        regressed,
      });
    }
    for (const [appId, span] of seen) {
      tx.update(app)
        .set({
          firstEventAt: sql`coalesce(min(${app.firstEventAt}, ${span.first}), ${span.first})`,
          lastEventAt: sql`max(coalesce(${app.lastEventAt}, 0), ${span.last})`,
        })
        .where(eq(app.id, appId))
        .run();
    }
  });
  return result;
}

/** New and regressed become ongoing a week after they began. */
export function settleFresh(db: Db, now: number): number {
  return db
    .update(issue)
    .set({ substatus: "ongoing", substatusAt: now })
    .where(
      and(
        inArray(issue.substatus, ["new", "regressed"]),
        lt(issue.substatusAt, now - FRESH_MS),
      ),
    )
    .run().changes;
}

interface RawGroup {
  app_num: number;
  hash: string;
  first: string;
  last: string;
  rcv: string;
  n: string;
  title: string;
  culprit: string;
  /** Not "level": an alias named like a column replaces it in the query. */
  lvl: string;
  cat: string;
  slevel: string;
  type: string;
  platform: string;
  envs: string[];
  rel: string;
  rel0: string;
  rels: string[];
}

/**
 * The span the next pull reads, by events.inserted; null when nothing is
 * due. `chNow` is ClickHouse's clock, the one inserted is set by: this
 * box's own could be ahead of it and read past rows not yet written. The
 * span is at most PULL_MAX_MS (the first pull, from nothing, reads it all).
 */
export function pullWindow(
  db: Db,
  chNow: number,
): { from: number; to: number } | null {
  const from = syncRow(db)?.receivedUpTo ?? 0;
  const to = Math.min(
    chNow - PULL_LAG_MS,
    from > 0 ? from + PULL_MAX_MS : Infinity,
  );
  return to > from ? { from, to } : null;
}

/** Clocks further apart than this are worth a warning. */
export const CLOCK_SKEW_WARN_MS = 5_000;
/** And the warning comes once an hour at most. */
export const CLOCK_WARN_EVERY_MS = 60 * 60_000;

let clockWarnedAt = 0;

/** Forgets that a clock warning was given (for tests). */
export function forgetClockWarning(): void {
  clockWarnedAt = 0;
}

/**
 * What time ClickHouse thinks it is, in milliseconds. Its own columns
 * (inserted, observed, received) are set by its clock and the errors box's,
 * so the pull, the issue volume and the log alert windows are read by it
 * rather than by this box's. Warns when the two differ by more than
 * CLOCK_SKEW_WARN_MS, once an hour at most. `now` is this box's clock.
 */
export async function clickhouseNow(
  ch: ChClient,
  now: number,
): Promise<number> {
  const [row] = await ch.query<{ now: string }>(
    "SELECT toUnixTimestamp64Milli(now64(3)) AS now",
  );
  const at = Number(row?.now);
  if (!Number.isFinite(at)) throw new Error("ClickHouse did not tell the time");
  const skew = at - now;
  if (
    Math.abs(skew) > CLOCK_SKEW_WARN_MS &&
    now - clockWarnedAt >= CLOCK_WARN_EVERY_MS
  ) {
    clockWarnedAt = now;
    console.warn(
      `[errors-sync] ClickHouse's clock is ${Math.round(Math.abs(skew) / 1000)} s ${skew > 0 ? "ahead of" : "behind"} this box's; windows use ClickHouse's`,
    );
  }
  return at;
}

/** How the sync stands: when the keys last went to ClickHouse and how far the pull has read. Null before either. */
export function syncState(
  db: Db,
): { keysPushedAt: number | null; receivedUpTo: number } | null {
  const row = syncRow(db);
  return row
    ? { keysPushedAt: row.keysPushedAt, receivedUpTo: row.receivedUpTo }
    : null;
}

/** The groups that received events in a span, as ClickHouse sums them up. */
export async function readGroups(
  ch: ChClient,
  from: number,
  to: number,
): Promise<GroupRow[]> {
  const raw = await ch.query<RawGroup>(
    `SELECT app_num, toString(group_hash) AS hash,
       toUnixTimestamp64Milli(min(ts)) AS first,
       toUnixTimestamp64Milli(max(ts)) AS last,
       toUnixTimestamp64Milli(max(received)) AS rcv,
       count() AS n,
       argMax(title, ts) AS title, argMax(culprit, ts) AS culprit,
       argMax(${OWN_LEVEL}, ts) AS lvl,
       argMax(${OWN_CATEGORY}, ts) AS cat, argMax(level, ts) AS slevel,
       argMax(type, ts) AS type,
       argMax(platform, ts) AS platform,
       groupUniqArray(20)(environment) AS envs,
       argMax(release, ts) AS rel,
       argMin(release, ts) AS rel0,
       groupUniqArray(10)(release) AS rels
     FROM errors.events
     WHERE inserted > fromUnixTimestamp64Milli({from:Int64})
       AND inserted <= fromUnixTimestamp64Milli({to:Int64})
     GROUP BY app_num, group_hash`,
    { from, to },
  );
  return raw.map((r) => ({
    app_num: Number(r.app_num),
    hash: r.hash,
    first: Number(r.first),
    last: Number(r.last),
    received: Number(r.rcv),
    count: Number(r.n),
    title: r.title,
    culprit: r.culprit,
    level: r.lvl,
    category: r.cat ?? "",
    sentryLevel: r.slevel ?? "",
    type: r.type,
    platform: r.platform,
    environments: r.envs,
    release: r.rel ?? "",
    firstRelease: r.rel0 ?? "",
    releases: (r.rels ?? []).filter((x) => x !== ""),
  }));
}

/** Notes that the pull read up to `to`, and settles what is no longer new. */
export function finishPull(db: Db, to: number, now: number): void {
  db.insert(errorsSync)
    .values({ id: 1, receivedUpTo: to })
    .onConflictDoUpdate({ target: errorsSync.id, set: { receivedUpTo: to } })
    .run();
  settleFresh(db, now);
}

/**
 * Reads the groups that received events since the last pull, up to
 * PULL_LAG_MS ago by ClickHouse's clock (`chNow`, else `now`) and at most
 * PULL_MAX_MS on, applies them and moves the cursor. The scheduler runs
 * pullAndAlert (src/lib/issue-alerts.ts), which adds the alert rules.
 */
export async function pullGroups(
  ch: ChClient,
  db: Db,
  now: number,
  chNow: number = now,
): Promise<ApplyResult & { groups: number }> {
  const span = pullWindow(db, chNow);
  if (!span)
    return { made: 0, updated: 0, regressed: 0, touched: [], groups: 0 };
  const groups = await readGroups(ch, span.from, span.to);
  const result = applyGroups(db, groups, now);
  finishPull(db, span.to, now);
  return { ...result, groups: groups.length };
}
