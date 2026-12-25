import { and, asc, eq, isNotNull, isNull, ne } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Db } from "@/db";
import { alert as alertTable, statusPage, type Alert } from "@/db/schema";
import { holdIfFlooding } from "./alert-flood";
import {
  alertById,
  expiredAcknowledgements,
  logAlert,
  unacknowledgeAlert,
} from "./alert-records";
import {
  alertChanged,
  alertContext,
  repeatOne,
  type PagingDeps,
} from "./alert-paging";
import { wholePageMaintenance } from "./incidents";
import { followGroup, handOnGroup, pageNewLeader } from "./intake";
import { onCallOn } from "./on-call";

/**
 * The scheduler's on-call work on alerts that waited: acknowledgements and
 * snoozes that ran out, alerts held while their page was in maintenance,
 * and groups left without their first alert. Each run does what is due
 * and nothing twice.
 */

/** Whether a team's alerts still page: on-call is on. */
function teamPages(db: Db, a: Alert, seen: Map<string, boolean>): boolean {
  const ctx = alertContext(db, a);
  if (!ctx) return false;
  const team = ctx.page.userId;
  if (!seen.has(team)) seen.set(team, onCallOn() && true);
  return seen.get(team) ?? false;
}

/** One run at a time in this process, as with the repeats. */
async function once(
  flag: "__statossExpiring" | "__statossReleasing" | "__statossMending",
  run: () => Promise<number>,
): Promise<number> {
  const globals = globalThis as {
    __statossExpiring?: boolean;
    __statossReleasing?: boolean;
    __statossMending?: boolean;
  };
  if (globals[flag]) return 0;
  globals[flag] = true;
  try {
    return await run();
  } finally {
    globals[flag] = false;
  }
}

const HOUR_MS = 60 * 60_000;

/**
 * Puts alerts back to triggered once their acknowledgement or snooze ran
 * out: they page from the first level again, and a source's alert goes
 * to its destinations at once. Their groups come back with them. One
 * acknowledged or snoozed again meanwhile is left as it is. A held alert
 * that never went out on its own waits for the next summary instead.
 */
export function expireAcknowledgements(
  db: Db,
  now: number,
  deps?: PagingDeps,
): Promise<number> {
  return once("__statossExpiring", async () => {
    const seen = new Map<string, boolean>();
    let done = 0;
    for (const a of expiredAcknowledgements(db, now)) {
      // A team without on-call is looked at again in an hour, so its
      // alerts do not hold up everyone else's.
      if (!teamPages(db, a, seen)) {
        db.update(alertTable)
          .set({ ackUntil: now + HOUR_MS })
          .where(
            and(eq(alertTable.id, a.id), eq(alertTable.status, "acknowledged")),
          )
          .run();
        continue;
      }
      const actor = {
        by: a.snoozed ? "The snooze ran out" : "The acknowledgement ran out",
      };
      const back = unacknowledgeAlert(db, a.id, actor, now, now);
      if (!back) continue;
      done++;
      try {
        followGroup(db, back, actor, now);
        // One a flood held was never paged on its own: it goes in the next
        // summary, not out one by one with an escalation of its own. Put
        // back as it was, since putting back marks it as sent just now.
        if (a.held && a.notifiedAt === null) {
          db.update(alertTable)
            .set({ notifiedAt: null, summarizedAt: null })
            .where(eq(alertTable.id, a.id))
            .run();
          continue;
        }
        await alertChanged(db, back, "unacknowledged", now, deps);
        const ctx = back.sourceId ? alertContext(db, back) : null;
        if (ctx)
          await repeatOne(
            db,
            back,
            ctx,
            now,
            deps,
            a.snoozed ? "snooze" : "acknowledgement",
          );
      } catch (err) {
        console.error("[alerts] putting back failed", a.id, err);
      }
    }
    return done;
  });
}

/**
 * Lets alerts held by maintenance go once no window covers their page:
 * one still triggered pages then, unless a flood holds it, counting the
 * others let go with it (a team's count by `more`; a rule's is of what
 * went out in the hour, which these have by the time it is asked again).
 * One opened during a window that another follows stays held under the
 * next.
 */
export function releaseMaintenanceHolds(
  db: Db,
  now: number,
  deps?: PagingDeps,
): Promise<number> {
  return once("__statossReleasing", async () => {
    // Read through the partial index on held alerts, deduped here.
    const pages = [
      ...new Map(
        db
          .select({ pageId: alertTable.pageId, teamId: statusPage.userId })
          .from(alertTable)
          .innerJoin(statusPage, eq(statusPage.id, alertTable.pageId))
          .where(isNotNull(alertTable.heldByMaintenance))
          .all()
          .map((r) => [r.pageId, r]),
      ).values(),
    ];
    const seen = new Map<string, boolean>();
    const paged = new Map<string, number>();
    let released = 0;
    for (const { pageId, teamId } of pages) {
      const window = wholePageMaintenance(db, pageId, now);
      if (window) {
        db.update(alertTable)
          .set({ heldByMaintenance: window.id })
          .where(
            and(
              eq(alertTable.pageId, pageId),
              isNotNull(alertTable.heldByMaintenance),
              ne(alertTable.heldByMaintenance, window.id),
            ),
          )
          .run();
        continue;
      }
      for (const a of db
        .select()
        .from(alertTable)
        .where(
          and(
            eq(alertTable.pageId, pageId),
            isNotNull(alertTable.heldByMaintenance),
          ),
        )
        .orderBy(asc(alertTable.createdAt))
        .limit(500)
        .all()) {
        const claimed = db
          .update(alertTable)
          .set({ heldByMaintenance: null })
          .where(
            and(
              eq(alertTable.id, a.id),
              eq(alertTable.heldByMaintenance, a.heldByMaintenance ?? ""),
            ),
          )
          .run().changes;
        if (claimed === 0 || a.resolvedAt !== null) continue;
        released++;
        logAlert(db, a.id, "note", null, now, "The maintenance window ended.");
        const row = alertById(db, a.id);
        if (
          !row ||
          row.status !== "triggered" ||
          row.groupedInto ||
          !teamPages(db, row, seen) ||
          holdIfFlooding(db, row, now, paged.get(teamId) ?? 0)
        )
          continue;
        paged.set(teamId, (paged.get(teamId) ?? 0) + 1);
        await alertChanged(db, row, "created", now, deps).catch(
          (err: unknown) =>
            console.error(
              "[alerts] paging after maintenance failed",
              a.id,
              err,
            ),
        );
      }
    }
    return released;
  });
}

/**
 * Hands on groups whose first alert was resolved but whose alerts still
 * point at it: what a restart between the two would leave. The next
 * alert leads, and pages if nobody has acknowledged it.
 */
export function mendGroups(
  db: Db,
  now: number,
  deps?: PagingDeps,
): Promise<number> {
  return once("__statossMending", async () => {
    const leader = alias(alertTable, "leader");
    const stranded = db
      .selectDistinct({ id: leader.id })
      .from(alertTable)
      .innerJoin(leader, eq(leader.id, alertTable.groupedInto))
      .where(
        and(
          isNotNull(alertTable.groupedInto),
          isNull(alertTable.resolvedAt),
          isNotNull(leader.resolvedAt),
        ),
      )
      .limit(100)
      .all();
    const seen = new Map<string, boolean>();
    let mended = 0;
    for (const { id } of stranded) {
      const old = alertById(db, id);
      if (!old) continue;
      mended++;
      const next = handOnGroup(db, old, now);
      if (next && teamPages(db, next, seen))
        await pageNewLeader(db, next, now, deps).catch((err: unknown) =>
          console.error(
            "[alerts] paging a group's new first alert failed",
            err,
          ),
        );
    }
    return mended;
  });
}
