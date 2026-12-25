import { and, asc, eq, gt, inArray, lt } from "drizzle-orm";
import type { Db } from "@/db";
import {
  escalationLevel,
  escalationPolicy,
  member,
  schedule,
  scheduleLayer,
  scheduleOverride,
  type Schedule,
  type ScheduleLayer,
  type ScheduleOverride,
} from "@/db/schema";
import { clockParts, isTimezone } from "./format";
import { newId } from "./ids";
import { zonedTime } from "./repeats";

/**
 * Who is on call. A schedule has layers, each a rotation of people taking
 * turns; a later layer wins where it has someone, so a weekend layer can
 * sit over a weekday one. An override covers a stretch for someone else.
 * Turns of days and weeks follow the schedule's wall clock: a handoff at
 * Monday 09:00 stays at 09:00 across daylight saving.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export type Unit = "day" | "week" | "hour";

export interface Restriction {
  /** Monday is 1, Sunday 7. */
  days: number[];
  /** "HH:MM" in the zone; an end at or before the start runs past midnight. */
  start: string;
  end: string;
}

export interface Layer {
  id: string;
  position: number;
  name: string;
  unit: Unit;
  length: number;
  startsAt: number;
  endsAt: number | null;
  members: string[];
  restriction: Restriction | null;
}

export interface Override {
  id: string;
  userId: string;
  startsAt: number;
  endsAt: number;
  createdAt: number;
}

export interface Shift {
  userId: string;
  start: number;
  end: number;
  /** The layer it came from, or the override. */
  layerId: string | null;
  overrideId: string | null;
}

function minutesOf(hhmm: string): number {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!m) return NaN;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Monday 1 to Sunday 7, from JavaScript's Sunday 0. */
function isoWeekday(weekday: number): number {
  return weekday === 0 ? 7 : weekday;
}

/** When turn k of a layer starts. */
export function turnStart(layer: Layer, k: number, zone: string): number {
  if (layer.unit === "hour") return layer.startsAt + k * layer.length * HOUR_MS;
  const p = clockParts(layer.startsAt, zone);
  const days = k * layer.length * (layer.unit === "week" ? 7 : 1);
  return zonedTime(p.year, p.month, p.day + days, p.hours, p.minutes, zone);
}

/** The turn under way at `t`: the last one to have started. */
export function turnAt(layer: Layer, t: number, zone: string): number {
  const approx =
    layer.length *
    (layer.unit === "hour"
      ? HOUR_MS
      : layer.unit === "week"
        ? 7 * DAY_MS
        : DAY_MS);
  let k = Math.floor((t - layer.startsAt) / approx);
  while (turnStart(layer, k + 1, zone) <= t) k++;
  while (turnStart(layer, k, zone) > t) k--;
  return k;
}

/** Whether a layer's limit lets it page at `t`. */
export function restrictionCovers(
  r: Restriction | null,
  t: number,
  zone: string,
): boolean {
  if (!r) return true;
  const p = clockParts(t, zone);
  const day = isoWeekday(p.weekday);
  const prev = day === 1 ? 7 : day - 1;
  const now = p.hours * 60 + p.minutes;
  const start = minutesOf(r.start);
  const end = minutesOf(r.end);
  if (start < end) return r.days.includes(day) && now >= start && now < end;
  // Past midnight, or the whole day when they are equal.
  return (
    (r.days.includes(day) && now >= start) ||
    (r.days.includes(prev) && now < end)
  );
}

/** Who a layer has on call at `t`, or null. */
export function layerAt(layer: Layer, t: number, zone: string): string | null {
  if (t < layer.startsAt) return null;
  if (layer.endsAt !== null && t >= layer.endsAt) return null;
  if (layer.members.length === 0) return null;
  if (!restrictionCovers(layer.restriction, t, zone)) return null;
  const k = turnAt(layer, t, zone);
  const n = layer.members.length;
  return layer.members[((k % n) + n) % n];
}

/**
 * Who is on call at `t`, and why. Someone `eligible` says no to (a person
 * who left the team) is passed over, as if their turn or override had
 * nobody, so the rotation underneath has it.
 */
export function onCallAt(
  layers: Layer[],
  overrides: Override[],
  t: number,
  zone: string,
  eligible: (userId: string) => boolean = () => true,
): {
  userId: string;
  layerId: string | null;
  overrideId: string | null;
} | null {
  const covering = overrides
    .filter((o) => o.startsAt <= t && t < o.endsAt && eligible(o.userId))
    .sort((a, b) => b.createdAt - a.createdAt);
  if (covering.length > 0)
    return {
      userId: covering[0].userId,
      layerId: null,
      overrideId: covering[0].id,
    };
  for (const layer of [...layers].sort((a, b) => b.position - a.position)) {
    const who = layerAt(layer, t, zone);
    if (who && eligible(who))
      return { userId: who, layerId: layer.id, overrideId: null };
  }
  return null;
}

/** The moments in [from, to) where the zone's clocks change. */
function clockChanges(from: number, to: number, zone: string): number[] {
  const offset = (t: number) => {
    const p = clockParts(t, zone);
    return (
      Date.UTC(p.year, p.month, p.day, p.hours, p.minutes) -
      Math.floor(t / MINUTE_MS) * MINUTE_MS
    );
  };
  const out: number[] = [];
  // Clocks change at most once a day; each day is looked at once.
  for (let a = from; a < to; a += DAY_MS) {
    let lo = Math.floor(a / MINUTE_MS) * MINUTE_MS;
    let hi = Math.min(lo + DAY_MS, to);
    const before = offset(lo);
    if (offset(hi) === before) continue;
    while (hi - lo > MINUTE_MS) {
      const mid = lo + Math.floor((hi - lo) / 2 / MINUTE_MS) * MINUTE_MS;
      if (offset(mid) === before) lo = mid;
      else hi = mid;
    }
    out.push(hi);
  }
  return out;
}

/** The most turns one layer is walked through for one range. */
const MAX_TURNS = 5000;

/** Every moment in [from, to) where who is on call may change. */
function boundaries(
  layers: Layer[],
  overrides: Override[],
  from: number,
  to: number,
  zone: string,
): number[] {
  const out = new Set<number>([from, to]);
  const add = (t: number) => {
    if (t > from && t < to) out.add(t);
  };
  for (const o of overrides) {
    add(o.startsAt);
    add(o.endsAt);
  }
  for (const layer of layers) {
    add(layer.startsAt);
    if (layer.endsAt !== null) add(layer.endsAt);
    const first = Math.max(
      turnAt(layer, Math.max(from, layer.startsAt), zone),
      0,
    );
    for (let k = first, n = 0; n < MAX_TURNS; k++, n++) {
      const s = turnStart(layer, k, zone);
      if (s >= to) break;
      add(s);
    }
    const r = layer.restriction;
    // A limit's edge in the hour the clocks skip falls on the change itself.
    if (r) for (const c of clockChanges(from, to, zone)) add(c);
    if (r) {
      // Each day in range, the limit's start and end on the zone's clock.
      const p = clockParts(from - DAY_MS, zone);
      const start = minutesOf(r.start);
      const end = minutesOf(r.end);
      for (let d = 0; d < Math.ceil((to - from) / DAY_MS) + 2; d++) {
        add(
          zonedTime(
            p.year,
            p.month,
            p.day + d,
            Math.floor(start / 60),
            start % 60,
            zone,
          ),
        );
        add(
          zonedTime(
            p.year,
            p.month,
            p.day + d,
            Math.floor(end / 60),
            end % 60,
            zone,
          ),
        );
      }
    }
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Who is on call over [from, to), as shifts: the same person from the same
 * layer or override run together. Stretches with nobody are left out.
 */
export function shiftsBetween(
  layers: Layer[],
  overrides: Override[],
  from: number,
  to: number,
  zone: string,
  eligible?: (userId: string) => boolean,
): Shift[] {
  const marks = boundaries(layers, overrides, from, to, zone);
  const out: Shift[] = [];
  for (let i = 0; i < marks.length - 1; i++) {
    const at = onCallAt(layers, overrides, marks[i], zone, eligible);
    if (!at) continue;
    const last = out[out.length - 1];
    if (
      last &&
      last.end === marks[i] &&
      last.userId === at.userId &&
      last.layerId === at.layerId &&
      last.overrideId === at.overrideId
    ) {
      last.end = marks[i + 1];
      continue;
    }
    out.push({ ...at, start: marks[i], end: marks[i + 1] });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Stored schedules.

export function toLayer(row: ScheduleLayer): Layer {
  let members: string[] = [];
  let restriction: Restriction | null = null;
  try {
    const parsed = JSON.parse(row.members) as unknown;
    if (Array.isArray(parsed))
      members = parsed.filter((m): m is string => typeof m === "string");
  } catch {
    members = [];
  }
  if (row.restriction) {
    try {
      restriction = JSON.parse(row.restriction) as Restriction;
    } catch {
      restriction = null;
    }
  }
  return {
    id: row.id,
    position: row.position,
    name: row.name,
    unit: row.unit,
    length: row.length,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    members,
    restriction,
  };
}

export function teamSchedules(db: Db, teamId: string): Schedule[] {
  return db
    .select()
    .from(schedule)
    .where(eq(schedule.teamId, teamId))
    .orderBy(asc(schedule.createdAt), asc(schedule.id))
    .all();
}

export function teamSchedule(
  db: Db,
  teamId: string,
  id: string,
): Schedule | undefined {
  return db
    .select()
    .from(schedule)
    .where(and(eq(schedule.id, id), eq(schedule.teamId, teamId)))
    .get();
}

export function scheduleLayers(db: Db, scheduleId: string): Layer[] {
  return db
    .select()
    .from(scheduleLayer)
    .where(eq(scheduleLayer.scheduleId, scheduleId))
    .orderBy(asc(scheduleLayer.position))
    .all()
    .map(toLayer);
}

/** Overrides that are still to end after `since`, soonest first. */
export function scheduleOverrides(
  db: Db,
  scheduleId: string,
  since: number,
): Override[] {
  return db
    .select()
    .from(scheduleOverride)
    .where(
      and(
        eq(scheduleOverride.scheduleId, scheduleId),
        gt(scheduleOverride.endsAt, since),
      ),
    )
    .orderBy(asc(scheduleOverride.startsAt))
    .all()
    .map((o: ScheduleOverride) => ({
      id: o.id,
      userId: o.userId,
      startsAt: o.startsAt,
      endsAt: o.endsAt,
      createdAt: o.createdAt,
    }));
}

/** Everyone in a team now. */
export function teamMemberIds(db: Db, teamId: string): Set<string> {
  return new Set(
    db
      .select({ userId: member.userId })
      .from(member)
      .where(eq(member.organizationId, teamId))
      .all()
      .map((r) => r.userId),
  );
}

/**
 * Who a stored schedule has on call at `t`. Someone no longer in the team
 * is passed over for whoever is under them.
 */
export function whoIsOnCall(db: Db, s: Schedule, t: number): string | null {
  const team = teamMemberIds(db, s.teamId);
  return (
    onCallAt(
      scheduleLayers(db, s.id),
      scheduleOverrides(db, s.id, t - 1),
      t,
      s.timeZone,
      (id) => team.has(id),
    )?.userId ?? null
  );
}

/** Which of these people are in the team now. */
export function inTeam(db: Db, teamId: string, userIds: string[]): Set<string> {
  if (userIds.length === 0) return new Set();
  return new Set(
    db
      .select({ userId: member.userId })
      .from(member)
      .where(
        and(eq(member.organizationId, teamId), inArray(member.userId, userIds)),
      )
      .all()
      .map((r) => r.userId),
  );
}

export function scheduleShifts(
  db: Db,
  s: Schedule,
  from: number,
  to: number,
): Shift[] {
  const team = teamMemberIds(db, s.teamId);
  return shiftsBetween(
    scheduleLayers(db, s.id),
    scheduleOverrides(db, s.id, from),
    from,
    to,
    s.timeZone,
    (id) => team.has(id),
  );
}

export const SCHEDULE_NAME_MAX = 80;
export const MAX_SCHEDULES = 50;
export const MAX_LAYERS = 10;
export const MAX_MEMBERS = 20;

function nameProblem(name: string): string | null {
  if (name === "") return "Give it a name.";
  if (name.length > SCHEDULE_NAME_MAX)
    return `Keep the name to ${SCHEDULE_NAME_MAX} characters.`;
  return null;
}

export function createSchedule(
  db: Db,
  teamId: string,
  input: { name: string; timeZone: string },
  now: number,
): { schedule: Schedule } | { error: string } {
  const name = input.name.trim();
  const problem = nameProblem(name);
  if (problem) return { error: problem };
  if (!isTimezone(input.timeZone)) return { error: "Pick a time zone." };
  if (teamSchedules(db, teamId).length >= MAX_SCHEDULES)
    return { error: `Keep at most ${MAX_SCHEDULES} schedules.` };
  const id = newId();
  db.insert(schedule)
    .values({ id, teamId, name, timeZone: input.timeZone, createdAt: now })
    .run();
  return { schedule: teamSchedule(db, teamId, id)! };
}

export function updateSchedule(
  db: Db,
  s: Schedule,
  input: { name: string; timeZone: string },
): string | null {
  const name = input.name.trim();
  const problem = nameProblem(name);
  if (problem) return problem;
  if (!isTimezone(input.timeZone)) return "Pick a time zone.";
  db.update(schedule)
    .set({ name, timeZone: input.timeZone })
    .where(eq(schedule.id, s.id))
    .run();
  return null;
}

/** Removes a schedule, and takes it off the team's escalation levels. */
export function deleteSchedule(db: Db, s: Schedule): void {
  db.transaction((tx) => {
    const levels = tx
      .select({ id: escalationLevel.id, targets: escalationLevel.targets })
      .from(escalationLevel)
      .innerJoin(
        escalationPolicy,
        eq(escalationPolicy.id, escalationLevel.policyId),
      )
      .where(eq(escalationPolicy.teamId, s.teamId))
      .all();
    for (const l of levels) {
      let targets: unknown;
      try {
        targets = JSON.parse(l.targets);
      } catch {
        continue;
      }
      if (!Array.isArray(targets)) continue;
      const kept = targets.filter(
        (t: { kind?: string; id?: string }) =>
          !(t?.kind === "schedule" && t.id === s.id),
      );
      if (kept.length !== targets.length)
        tx.update(escalationLevel)
          .set({ targets: JSON.stringify(kept) })
          .where(eq(escalationLevel.id, l.id))
          .run();
    }
    tx.delete(schedule).where(eq(schedule.id, s.id)).run();
  });
}

/** The longest turn, in each unit. */
export const MAX_TURN: Record<Unit, number> = { hour: 336, day: 90, week: 12 };

export interface LayerInput {
  name: string;
  unit: string;
  length: number;
  startsAt: number;
  endsAt: number | null;
  members: string[];
  restriction: Restriction | null;
}

function layerProblem(db: Db, s: Schedule, input: LayerInput): string | null {
  if (input.name.trim() === "") return "Give the rotation a name.";
  if (input.name.trim().length > SCHEDULE_NAME_MAX)
    return `Keep the name to ${SCHEDULE_NAME_MAX} characters.`;
  if (input.unit !== "day" && input.unit !== "week" && input.unit !== "hour")
    return "Pick how long a turn is.";
  if (
    !Number.isInteger(input.length) ||
    input.length < 1 ||
    input.length > MAX_TURN[input.unit]
  )
    return "A turn is up to 336 hours, 90 days or 12 weeks.";
  if (!Number.isFinite(input.startsAt))
    return "Set when the first turn starts.";
  if (
    input.endsAt !== null &&
    (!Number.isFinite(input.endsAt) || input.endsAt <= input.startsAt)
  )
    return "It has to end after it starts.";
  if (input.members.length === 0) return "Pick who takes turns.";
  if (input.members.length > MAX_MEMBERS)
    return `Keep a rotation to ${MAX_MEMBERS} people.`;
  const team = inTeam(db, s.teamId, input.members);
  if (input.members.some((m) => !team.has(m)))
    return "Pick people in the team.";
  const r = input.restriction;
  if (r) {
    if (
      r.days.length === 0 ||
      r.days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)
    )
      return "Pick the days it is on.";
    if (
      Number.isNaN(minutesOf(r.start)) ||
      Number.isNaN(minutesOf(r.end)) ||
      minutesOf(r.start) >= 24 * 60 ||
      minutesOf(r.end) >= 24 * 60
    )
      return "Set the hours it is on.";
  }
  return null;
}

export function addLayer(
  db: Db,
  s: Schedule,
  input: LayerInput,
): { layer: Layer } | { error: string } {
  const problem = layerProblem(db, s, input);
  if (problem) return { error: problem };
  const existing = scheduleLayers(db, s.id);
  if (existing.length >= MAX_LAYERS)
    return { error: `Keep at most ${MAX_LAYERS} rotations.` };
  const id = newId();
  db.insert(scheduleLayer)
    .values({
      id,
      scheduleId: s.id,
      position: existing.reduce((n, l) => Math.max(n, l.position + 1), 0),
      name: input.name.trim(),
      unit: input.unit as Unit,
      length: input.length,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      members: JSON.stringify(input.members),
      restriction: input.restriction ? JSON.stringify(input.restriction) : null,
    })
    .run();
  return { layer: scheduleLayers(db, s.id).find((l) => l.id === id)! };
}

export function updateLayer(
  db: Db,
  s: Schedule,
  layerId: string,
  input: LayerInput,
): string | null {
  const problem = layerProblem(db, s, input);
  if (problem) return problem;
  const changed = db
    .update(scheduleLayer)
    .set({
      name: input.name.trim(),
      unit: input.unit as Unit,
      length: input.length,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      members: JSON.stringify(input.members),
      restriction: input.restriction ? JSON.stringify(input.restriction) : null,
    })
    .where(
      and(eq(scheduleLayer.id, layerId), eq(scheduleLayer.scheduleId, s.id)),
    )
    .run().changes;
  return changed === 0 ? "That rotation is gone." : null;
}

export function removeLayer(db: Db, s: Schedule, layerId: string): void {
  db.delete(scheduleLayer)
    .where(
      and(eq(scheduleLayer.id, layerId), eq(scheduleLayer.scheduleId, s.id)),
    )
    .run();
}

/** The longest override: a month. */
export const MAX_OVERRIDE_MS = 31 * DAY_MS;

export function addOverride(
  db: Db,
  s: Schedule,
  input: { userId: string; startsAt: number; endsAt: number },
  now: number,
): { override: Override } | { error: string } {
  if (!inTeam(db, s.teamId, [input.userId]).has(input.userId))
    return { error: "Pick someone in the team." };
  if (!Number.isFinite(input.startsAt) || !Number.isFinite(input.endsAt))
    return { error: "Set when it starts and ends." };
  if (input.endsAt <= input.startsAt)
    return { error: "It has to end after it starts." };
  if (input.endsAt <= now) return { error: "It has to end in the future." };
  if (input.endsAt - input.startsAt > MAX_OVERRIDE_MS)
    return { error: "Keep an override to a month." };
  const id = newId();
  db.insert(scheduleOverride)
    .values({
      id,
      scheduleId: s.id,
      userId: input.userId,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      createdAt: now,
    })
    .run();
  return {
    override: {
      id,
      userId: input.userId,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      createdAt: now,
    },
  };
}

export function findOverride(
  db: Db,
  s: Schedule,
  overrideId: string,
): ScheduleOverride | undefined {
  return db
    .select()
    .from(scheduleOverride)
    .where(
      and(
        eq(scheduleOverride.id, overrideId),
        eq(scheduleOverride.scheduleId, s.id),
      ),
    )
    .get();
}

export function removeOverride(db: Db, s: Schedule, overrideId: string): void {
  db.delete(scheduleOverride)
    .where(
      and(
        eq(scheduleOverride.id, overrideId),
        eq(scheduleOverride.scheduleId, s.id),
      ),
    )
    .run();
}

/** Overrides that ended a while ago are of no use: kept 90 days. */
export function pruneOverrides(db: Db, now: number): number {
  return db
    .delete(scheduleOverride)
    .where(lt(scheduleOverride.endsAt, now - 90 * DAY_MS))
    .run().changes;
}

/**
 * A person's shifts over [from, to) in every schedule of the teams they are
 * in.
 */
export function personShifts(
  db: Db,
  userId: string,
  from: number,
  to: number,
): Array<Shift & { schedule: Schedule }> {
  const mine = db
    .select({ teamId: member.organizationId })
    .from(member)
    .where(eq(member.userId, userId))
    .all()
    .map((r) => r.teamId);
  const out: Array<Shift & { schedule: Schedule }> = [];
  for (const teamId of mine)
    for (const s of teamSchedules(db, teamId))
      for (const shift of scheduleShifts(db, s, from, to))
        if (shift.userId === userId) out.push({ ...shift, schedule: s });
  return out.sort((a, b) => a.start - b.start);
}

/** "2026-10-06T09:00": a moment as a datetime-local field shows it in `zone`. */
export function wallField(ts: number, zone: string): string {
  const p = clockParts(ts, zone);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${two(p.month + 1)}-${two(p.day)}T${two(p.hours)}:${two(p.minutes)}`;
}

/** The moment a datetime-local field's "2026-10-06T09:00" names in `zone`; NaN when it is not one. */
export function parseWall(value: string, zone: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value.trim());
  if (!m) return NaN;
  const [year, month, day, hours, minutes] = m.slice(1).map(Number);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hours > 23 ||
    minutes > 59
  )
    return NaN;
  return zonedTime(year, month - 1, day, hours, minutes, zone);
}
