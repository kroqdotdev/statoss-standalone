import { and, asc, eq, gt, isNull } from "drizzle-orm";
import type { Db } from "@/db";
import {
  coverRequest,
  scheduleOverride,
  type CoverRequest,
  type Schedule,
} from "@/db/schema";
import { newId } from "./ids";
import { addOverride, inTeam, MAX_OVERRIDE_MS } from "./schedules";

/**
 * Cover requests: someone on a schedule asks the others to take part of
 * their time. Anyone else in the team may take it; the first to do so gets
 * an override for it, and the rest find it taken. Telling people is
 * src/lib/on-call-notices.ts.
 */

export const COVER_NOTE_MAX = 500;
/** Open requests a schedule may have at once. */
export const MAX_OPEN_COVER = 20;

/** A schedule's requests nobody took or withdrew that have not ended, soonest first. */
export function openCoverRequests(
  db: Db,
  scheduleId: string,
  now: number,
): CoverRequest[] {
  return db
    .select()
    .from(coverRequest)
    .where(
      and(
        eq(coverRequest.scheduleId, scheduleId),
        isNull(coverRequest.takenBy),
        isNull(coverRequest.cancelledAt),
        gt(coverRequest.endsAt, now),
      ),
    )
    .orderBy(asc(coverRequest.startsAt))
    .all();
}

export function scheduleCoverRequest(
  db: Db,
  s: Schedule,
  id: string,
): CoverRequest | undefined {
  return db
    .select()
    .from(coverRequest)
    .where(and(eq(coverRequest.id, id), eq(coverRequest.scheduleId, s.id)))
    .get();
}

/** Asks the schedule's people to cover a stretch of the requester's time. */
export function requestCover(
  db: Db,
  s: Schedule,
  requesterId: string,
  input: { startsAt: number; endsAt: number; note?: string | null },
  now: number,
): { request: CoverRequest } | { error: string } {
  if (!inTeam(db, s.teamId, [requesterId]).has(requesterId))
    return { error: "Only people in the team can ask for cover." };
  if (!Number.isFinite(input.startsAt) || !Number.isFinite(input.endsAt))
    return { error: "Set when it starts and ends." };
  if (input.endsAt <= input.startsAt)
    return { error: "It has to end after it starts." };
  if (input.endsAt <= now) return { error: "It has to end in the future." };
  if (input.endsAt - input.startsAt > MAX_OVERRIDE_MS)
    return { error: "Keep a request to a month." };
  if (openCoverRequests(db, s.id, now).length >= MAX_OPEN_COVER)
    return { error: `Keep at most ${MAX_OPEN_COVER} requests open.` };
  const note = input.note?.trim() ?? "";
  if (note.length > COVER_NOTE_MAX)
    return { error: `Keep the note to ${COVER_NOTE_MAX} characters.` };
  const id = newId();
  db.insert(coverRequest)
    .values({
      id,
      scheduleId: s.id,
      requesterId,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      note: note === "" ? null : note,
      createdAt: now,
    })
    .run();
  return { request: scheduleCoverRequest(db, s, id)! };
}

/**
 * Takes a request: the first to take it gets an override for what is left
 * of it. Refused when it was taken or withdrawn already, has ended, or
 * the taker is the one who asked.
 */
export function takeCover(
  db: Db,
  s: Schedule,
  requestId: string,
  takerId: string,
  now: number,
): { request: CoverRequest } | { error: string } {
  if (!inTeam(db, s.teamId, [takerId]).has(takerId))
    return { error: "Only people in the team can take a shift." };
  try {
    return claimCover(db, s, requestId, takerId, now);
  } catch (err) {
    if (err instanceof CoverRefused) return { error: err.message };
    throw err;
  }
}

/** An override the request could not become, which undoes the claim. */
class CoverRefused extends Error {}

function claimCover(
  db: Db,
  s: Schedule,
  requestId: string,
  takerId: string,
  now: number,
): { request: CoverRequest } | { error: string } {
  return db.transaction((tx) => {
    const r = scheduleCoverRequest(tx, s, requestId);
    if (!r || r.cancelledAt !== null)
      return { error: "That request was withdrawn." };
    if (r.takenBy !== null) return { error: "Someone took it already." };
    if (r.endsAt <= now) return { error: "That stretch is over." };
    if (r.requesterId === takerId)
      return { error: "You asked for this one. Withdraw it instead." };
    const claimed = tx
      .update(coverRequest)
      .set({ takenBy: takerId, takenAt: now })
      .where(and(eq(coverRequest.id, r.id), isNull(coverRequest.takenBy)))
      .run().changes;
    if (claimed !== 1) return { error: "Someone took it already." };
    const made = addOverride(
      tx,
      s,
      {
        userId: takerId,
        startsAt: Math.max(r.startsAt, now),
        endsAt: r.endsAt,
      },
      now,
    );
    // Thrown, so the claim above is rolled back with it.
    if ("error" in made) throw new CoverRefused(made.error);
    tx.update(coverRequest)
      .set({ overrideId: made.override.id })
      .where(eq(coverRequest.id, r.id))
      .run();
    return { request: scheduleCoverRequest(tx, s, r.id)! };
  });
}

/**
 * Withdraws a request nobody took: by the person who asked, or an owner
 * or admin. A taken request is undone by removing its override.
 */
export function cancelCover(
  db: Db,
  s: Schedule,
  requestId: string,
  by: { userId: string; manager: boolean },
  now: number,
): string | null {
  const r = scheduleCoverRequest(db, s, requestId);
  if (!r || r.cancelledAt !== null) return "That request was withdrawn.";
  if (r.requesterId !== by.userId && !by.manager)
    return "Only the person who asked can withdraw it.";
  if (r.takenBy !== null)
    return "Someone took it already. Remove their override instead.";
  db.update(coverRequest)
    .set({ cancelledAt: now })
    .where(and(eq(coverRequest.id, r.id), isNull(coverRequest.takenBy)))
    .run();
  return null;
}

/** Whether an override came from a taken request, for its row on the page. */
export function overrideFromCover(
  db: Db,
  overrideId: string,
): CoverRequest | undefined {
  return db
    .select()
    .from(coverRequest)
    .innerJoin(
      scheduleOverride,
      eq(scheduleOverride.id, coverRequest.overrideId),
    )
    .where(eq(coverRequest.overrideId, overrideId))
    .get()?.cover_request;
}
