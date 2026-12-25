import { and, eq, inArray, lt, sql } from "drizzle-orm";
import type { Db } from "@/db";
import {
  app,
  issue,
  issueHash,
  schemaRule,
  SCHEMA_KINDS,
  type SchemaKind,
  type SchemaRule,
} from "@/db/schema";
import {
  SchemaLookup,
  appSchema,
  recordSeen,
  type SeenValue,
} from "./app-schema";
import type { ChClient } from "./clickhouse";
import type { GroupRow } from "./errors-sync";
import { OWN_LEVEL, ruleBatches, schemaSql } from "./schema-sql";

/**
 * The schema's side of the pull from ClickHouse: the
 * apps' rules read into each group's level and category, the levels,
 * categories and tag keys events named noted as seen, and an app's issues
 * read again through its rules after they change.
 */

/** Values of one kind an app may note from one pull. */
const SEEN_PER_PULL = 300;
/** How far back a re-read through new rules looks. */
const REREAD_DAYS = 90;
/** Groups one re-read takes at most. */
const REREAD_GROUPS = 100_000;

const WINDOW = `inserted > fromUnixTimestamp64Milli({from:Int64})
       AND inserted <= fromUnixTimestamp64Milli({to:Int64})`;

/** Each app's rules, by app number, for the apps that have any. */
export function rulesByNum(db: Db, nums: number[]): Map<number, SchemaRule[]> {
  const out = new Map<number, SchemaRule[]>();
  if (nums.length === 0) return out;
  for (const { rule, num } of db
    .select({ rule: schemaRule, num: app.num })
    .from(schemaRule)
    .innerJoin(app, eq(app.id, schemaRule.appId))
    .where(inArray(app.num, nums))
    .all())
    out.set(num, [...(out.get(num) ?? []), rule]);
  return out;
}

/**
 * Sets each group's level and category as its app's rules read its latest
 * event. Groups of apps without rules keep what readGroups read.
 */
export async function applyRules(
  ch: ChClient,
  db: Db,
  groups: GroupRow[],
  span: { from: number; to: number },
): Promise<void> {
  const byApp = rulesByNum(db, [...new Set(groups.map((g) => g.app_num))]);
  if (byApp.size === 0) return;
  const read = new Map<string, { lvl: string; cat: string }>();
  for (const batch of ruleBatches(byApp)) {
    const s = schemaSql(batch);
    for (const r of await ch.query<{
      app_num: number;
      hash: string;
      lvl: string;
      cat: string;
    }>(
      `SELECT app_num, toString(group_hash) AS hash,
         argMax(${s.level}, ts) AS lvl, argMax(${s.category}, ts) AS cat
       FROM errors.events
       WHERE ${WINDOW} AND app_num IN {apps:Array(UInt32)}
       GROUP BY app_num, group_hash`,
      { ...s.params, from: span.from, to: span.to, apps: [...batch.keys()] },
    ))
      read.set(`${Number(r.app_num)}:${r.hash}`, r);
  }
  for (const g of groups) {
    const r = read.get(`${g.app_num}:${g.hash}`);
    if (!r) continue;
    g.level = r.lvl;
    g.category = r.cat;
  }
}

/** The levels, categories and tag keys each app's events named in a span. */
export async function readSeen(
  ch: ChClient,
  span: { from: number; to: number },
): Promise<SeenValue[]> {
  const rows = await ch.query<{
    app_num: number;
    kind: string;
    key: string;
    lk: string;
  }>(
    `SELECT app_num, k.1 AS kind, k.2 AS key, any(level) AS lk
     FROM errors.events
     ARRAY JOIN arrayConcat(
       [('level', ${OWN_LEVEL})],
       if(own_category != '', [('category', own_category)], []),
       arrayMap(x -> ('field', x),
         arrayFilter(x -> NOT startsWith(x, 'statoss.'), mapKeys(tags)))
     ) AS k
     WHERE ${WINDOW}
     GROUP BY app_num, kind, key
     ORDER BY app_num, kind, count() DESC
     LIMIT {per:UInt32} BY app_num, kind`,
    { from: span.from, to: span.to, per: SEEN_PER_PULL },
  );
  return rows
    .filter((r) => (SCHEMA_KINDS as readonly string[]).includes(r.kind))
    .map((r) => ({
      appNum: Number(r.app_num),
      kind: r.kind as SchemaKind,
      key: r.key,
      like: r.lk,
    }));
}

/**
 * applyRules for the pull: a failure leaves the groups as sent and marks
 * their apps for a re-read, so one app's rules never hold up the others.
 */
export async function applyRulesOrLater(
  ch: ChClient,
  db: Db,
  groups: GroupRow[],
  span: { from: number; to: number },
): Promise<void> {
  try {
    await applyRules(ch, db, groups, span);
  } catch (err) {
    console.error("[schema] rules not read for the pull", err);
    const nums = [
      ...rulesByNum(db, [...new Set(groups.map((g) => g.app_num))]).keys(),
    ];
    if (nums.length > 0)
      db.update(app)
        .set({ rulesRead: sql`${app.rulesVersion} - 1` })
        .where(inArray(app.num, nums))
        .run();
  }
}

/** Reads a span's seen values into the schema; a failure is logged, not thrown. */
export async function noteSeen(
  ch: ChClient,
  db: Db,
  span: { from: number; to: number },
  now: number,
): Promise<number> {
  try {
    return recordSeen(db, await readSeen(ch, span), now);
  } catch (err) {
    console.error("[schema] seen values not noted", err);
    return 0;
  }
}

/**
 * Reads an app's groups of the last 90 days through its rules as they are
 * now, and moves its issues' level, category and priority to match.
 * Returns the issues changed.
 */
export async function rereadApp(
  ch: ChClient,
  db: Db,
  appId: string,
): Promise<number> {
  const a = db.select().from(app).where(eq(app.id, appId)).get();
  if (!a) return 0;
  const version = a.rulesVersion;
  const s = schemaSql(
    new Map([[a.num, rulesByNum(db, [a.num]).get(a.num) ?? []]]),
  );
  const rows = await ch.query<{
    hash: string;
    lvl: string;
    cat: string;
    slevel: string;
    last: string;
  }>(
    // No alias named like a column: it would replace the column below.
    `SELECT toString(group_hash) AS hash,
       argMax(${s.level}, ts) AS lvl, argMax(${s.category}, ts) AS cat,
       argMax(level, ts) AS slevel,
       toUnixTimestamp64Milli(max(ts)) AS last
     FROM errors.events
     WHERE app_num = {num:UInt32}
       AND ts >= now64(3) - toIntervalDay({days:UInt32})
     GROUP BY group_hash
     LIMIT {groups:UInt32}`,
    { ...s.params, num: a.num, days: REREAD_DAYS, groups: REREAD_GROUPS },
  );
  const byHash = new Map(rows.map((r) => [r.hash, r]));
  const lookup = new SchemaLookup(appSchema(db, a));
  let changed = 0;
  db.transaction((tx) => {
    // An issue of several groups takes the one with the latest event.
    const latest = new Map<
      string,
      { level: string; cat: string; slevel: string; last: number }
    >();
    for (const h of tx
      .select({ issueId: issueHash.issueId, hash: issueHash.groupHash })
      .from(issueHash)
      .where(eq(issueHash.appId, a.id))
      .all()) {
      const r = byHash.get(h.hash);
      if (!r) continue;
      const last = Number(r.last);
      const had = latest.get(h.issueId);
      if (!had || last > had.last)
        latest.set(h.issueId, {
          level: r.lvl,
          cat: r.cat,
          slevel: r.slevel ?? "",
          last,
        });
    }
    for (const it of tx
      .select({
        id: issue.id,
        level: issue.level,
        category: issue.category,
        prioritySet: issue.prioritySet,
        priority: issue.priority,
      })
      .from(issue)
      .where(eq(issue.appId, a.id))
      .all()) {
      const r = latest.get(it.id);
      if (!r) continue;
      const category = r.cat.slice(0, 64);
      const priority = it.prioritySet
        ? it.priority
        : lookup.priority(r.level, r.slevel);
      if (
        r.level === it.level &&
        category === it.category &&
        priority === it.priority
      )
        continue;
      tx.update(issue)
        .set({ level: r.level, category, priority })
        .where(eq(issue.id, it.id))
        .run();
      changed++;
    }
    tx.update(app)
      .set({ rulesRead: version })
      .where(and(eq(app.id, a.id), lt(app.rulesRead, version)))
      .run();
  });
  return changed;
}

/** The least time between two re-reads of one app, however often its rules change. */
const REREAD_GAP_MS = 30_000;
/** After a failed re-read an app waits this long, doubling to REREAD_WAIT_MAX_MS. */
const REREAD_WAIT_MS = 60_000;
const REREAD_WAIT_MAX_MS = 30 * 60_000;
/** Apps looked at a tick for one that is due; plenty for a long outage. */
const REREAD_CANDIDATES = 5_000;

/** When each app was last re-read, and how it went; this process only. */
const rereads = new Map<string, { at: number; failures: number }>();

/**
 * Re-reads one app whose rules changed since its issues were read; the
 * scheduler's tick. An app is re-read at most every 30 seconds, and one
 * that failed waits longer each time, so it never holds up the others.
 */
export async function rereadChanged(
  ch: ChClient,
  db: Db,
  now = Date.now(),
): Promise<void> {
  // The one waiting longest goes first, never the same few by id.
  const due = db
    .select({ id: app.id })
    .from(app)
    .where(sql`${app.rulesRead} < ${app.rulesVersion}`)
    .orderBy(app.id)
    .limit(REREAD_CANDIDATES)
    .all()
    .sort((x, y) => (rereads.get(x.id)?.at ?? 0) - (rereads.get(y.id)?.at ?? 0))
    .find(({ id }) => {
      const last = rereads.get(id);
      if (!last) return true;
      const wait =
        last.failures === 0
          ? REREAD_GAP_MS
          : Math.min(
              REREAD_WAIT_MAX_MS,
              REREAD_WAIT_MS * 2 ** (last.failures - 1),
            );
      return now - last.at >= wait;
    });
  if (!due) return;
  try {
    await rereadApp(ch, db, due.id);
    rereads.set(due.id, { at: now, failures: 0 });
  } catch (err) {
    const failures = (rereads.get(due.id)?.failures ?? 0) + 1;
    rereads.set(due.id, { at: now, failures });
    console.error("[schema] issues not read again through new rules", err);
  }
}

/** Forgets past re-reads; for tests. */
export function forgetRereads(): void {
  rereads.clear();
}
