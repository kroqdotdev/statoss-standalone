import { onCallOn } from "./on-call";
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "@/db";
import { schedule, type Schedule } from "@/db/schema";
import { tellHandoff, type NoticeDeps } from "./on-call-notices";
import { whoIsOnCall } from "./schedules";
import { syncGroup } from "./slack-groups";

/**
 * Each tick, for every schedule of a team with escalation: when who is
 * on call changed, its Slack channel hears of it, and its Slack user group
 * is kept to whoever is on call. `onCallNow` holds who was seen last, ""
 * for nobody; null means never looked, which tells nobody the first time.
 */
export async function tendSchedules(
  db: Db,
  now: number,
  deps?: NoticeDeps,
): Promise<number> {
  const globals = globalThis as { __statossSchedules?: boolean };
  if (globals.__statossSchedules) return 0;
  globals.__statossSchedules = true;
  try {
    let handoffs = 0;
    const allowed = new Map<string, boolean>();
    for (const s of db.select().from(schedule).all()) {
      if (!allowed.has(s.teamId)) allowed.set(s.teamId, onCallOn() && true);
      if (!allowed.get(s.teamId)) continue;
      try {
        if (await tendOne(db, s, now, deps)) handoffs++;
      } catch (err) {
        console.error("[on-call] tending schedule failed", s.id, err);
      }
    }
    return handoffs;
  } finally {
    globals.__statossSchedules = false;
  }
}

async function tendOne(
  db: Db,
  s: Schedule,
  now: number,
  deps?: NoticeDeps,
): Promise<boolean> {
  const who = whoIsOnCall(db, s, now);
  const seen = who ?? "";
  let handoff = false;
  if (s.onCallNow !== seen) {
    // Claimed, so two boxes or runs tell it once.
    const claimed = db
      .update(schedule)
      .set({ onCallNow: seen })
      .where(
        and(
          eq(schedule.id, s.id),
          s.onCallNow === null
            ? isNull(schedule.onCallNow)
            : eq(schedule.onCallNow, s.onCallNow),
        ),
      )
      .run().changes;
    if (claimed === 1 && s.onCallNow !== null) {
      handoff = true;
      await tellHandoff(db, s, who, now, deps);
    }
  }
  await syncGroup(db, s, who, now, deps?.fetch);
  return handoff;
}
