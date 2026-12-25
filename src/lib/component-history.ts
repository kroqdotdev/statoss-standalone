import { and, asc, desc, eq, gte, lt, lte } from "drizzle-orm";
import type { Db } from "@/db";
import { componentState } from "@/db/schema";
import type { RangeSpec } from "./ranges";
import { EMPTY_BUCKET, rangeWindow, type Bucket } from "./queries";

/**
 * A component's states over time, so its row can draw a strip. Every place
 * that moves a component's state records the move here: the owner by hand,
 * the vendor's page, an import, a component made. A component has no
 * checks, so a bucket stands for the state it was in: operational, degraded
 * or down, the worst of the bucket's span.
 */

type ComponentStatus = "up" | "slow" | "down";

/** Kept a little over the longest range a page shows. */
const KEEP_MS = 400 * 24 * 60 * 60 * 1000;

/** Notes that a component is in this state from `at` on. */
export function recordComponentState(
  db: Db,
  monitorId: string,
  status: ComponentStatus,
  at: number,
): void {
  db.insert(componentState)
    .values({ monitorId, status, at })
    .onConflictDoUpdate({
      target: [componentState.monitorId, componentState.at],
      set: { status },
    })
    .run();
}

const WORSE: Record<ComponentStatus, number> = { up: 0, slow: 1, down: 2 };

/**
 * The component's strip over a range: in each bucket the worst state it
 * was in, as a bucket of one check that passed (up), passed slowly
 * (degraded) or failed (down); before its history begins, empty.
 */
export function componentBuckets(
  db: Db,
  monitorId: string,
  spec: RangeSpec,
  now: number,
): Bucket[] {
  const { start } = rangeWindow(spec, now);
  // The state it was in when the range began, then every change in it.
  const before = db
    .select()
    .from(componentState)
    .where(
      and(
        eq(componentState.monitorId, monitorId),
        lt(componentState.at, start),
      ),
    )
    .orderBy(desc(componentState.at))
    .limit(1)
    .get();
  const changes = db
    .select()
    .from(componentState)
    .where(
      and(
        eq(componentState.monitorId, monitorId),
        gte(componentState.at, start),
        lte(componentState.at, now),
      ),
    )
    .orderBy(asc(componentState.at))
    .all();
  const buckets: Bucket[] = [];
  let state: ComponentStatus | null = before?.status ?? null;
  let next = 0;
  for (let i = 0; i < spec.buckets; i++) {
    const ts = start + i * spec.bucketMs;
    const endTs = ts + spec.bucketMs;
    // A change right at the bucket's start is the state it begins in.
    while (next < changes.length && changes[next].at <= ts) {
      state = changes[next].status;
      next++;
    }
    let worst = ts <= now ? state : null;
    while (next < changes.length && changes[next].at < endTs) {
      state = changes[next].status;
      if (worst === null || WORSE[state] > WORSE[worst]) worst = state;
      next++;
    }
    buckets.push(
      worst === null
        ? { ts, ...EMPTY_BUCKET }
        : {
            ts,
            ...EMPTY_BUCKET,
            total: 1,
            up: worst === "down" ? 0 : 1,
            slow: worst === "slow" ? 1 : 0,
          },
    );
  }
  return buckets;
}

/** Forgets states older than any range can show, keeping each component's last one. */
export function pruneComponentStates(db: Db, now: number): number {
  const cutoff = now - KEEP_MS;
  const old = db
    .select()
    .from(componentState)
    .where(lt(componentState.at, cutoff))
    .orderBy(asc(componentState.monitorId), desc(componentState.at))
    .all();
  let removed = 0;
  let last: string | null = null;
  for (const row of old) {
    // The newest old row still says what state the range begins in.
    if (row.monitorId !== last) {
      last = row.monitorId;
      continue;
    }
    removed += db
      .delete(componentState)
      .where(
        and(
          eq(componentState.monitorId, row.monitorId),
          eq(componentState.at, row.at),
        ),
      )
      .run().changes;
  }
  return removed;
}
