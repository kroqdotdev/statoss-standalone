import { onCallOn } from "./on-call";
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
} from "drizzle-orm";
import type { Db } from "@/db";
import {
  alert as alertTable,
  alertEscalation,
  alertLog,
  alertPage,
  alertSource,
  escalationLevel,
  escalationPolicy,
  schedule,
  project,
  statusPage,
  user,
  type Alert,
  type EscalationPolicy,
} from "@/db/schema";
import { newId } from "./ids";
import { placeTitle } from "./on-call-place";
import { rulesOrDefault } from "./people";
import { inTeam, teamSchedule, whoIsOnCall } from "./schedules";

/**
 * Escalation: a policy's levels page people one after another until
 * someone acknowledges. Each level names people and schedules; a schedule
 * means whoever is on call when the level is paged. Paging a person sends
 * through their own rules (src/lib/people.ts). Every page and every next
 * level is a row with a due time, run by runEscalations, so a restart or
 * a failover in the middle carries on where it was.
 */

const MINUTE_MS = 60_000;

export interface Target {
  kind: "user" | "schedule";
  id: string;
}

export interface LevelView {
  id: string;
  position: number;
  delayMinutes: number;
  targets: Target[];
}

export const LEVEL_DELAYS = [1, 2, 3, 5, 10, 15, 20, 30, 45, 60] as const;
export const MAX_LEVELS = 10;
export const MAX_POLICIES = 50;
export const MAX_REPEAT = 9;
export const POLICY_NAME_MAX = 80;

function readTargets(json: string): Target[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (t): t is Target =>
        typeof t === "object" &&
        t !== null &&
        ((t as Target).kind === "user" || (t as Target).kind === "schedule") &&
        typeof (t as Target).id === "string",
    );
  } catch {
    return [];
  }
}

export function teamPolicies(db: Db, teamId: string): EscalationPolicy[] {
  return db
    .select()
    .from(escalationPolicy)
    .where(eq(escalationPolicy.teamId, teamId))
    .orderBy(asc(escalationPolicy.createdAt), asc(escalationPolicy.id))
    .all();
}

export function teamPolicy(
  db: Db,
  teamId: string,
  id: string,
): EscalationPolicy | undefined {
  return db
    .select()
    .from(escalationPolicy)
    .where(
      and(eq(escalationPolicy.id, id), eq(escalationPolicy.teamId, teamId)),
    )
    .get();
}

export function policyLevels(db: Db, policyId: string): LevelView[] {
  return db
    .select()
    .from(escalationLevel)
    .where(eq(escalationLevel.policyId, policyId))
    .orderBy(asc(escalationLevel.position))
    .all()
    .map((l) => ({
      id: l.id,
      position: l.position,
      delayMinutes: l.delayMinutes,
      targets: readTargets(l.targets),
    }));
}

function nameProblem(name: string): string | null {
  if (name === "") return "Give it a name.";
  if (name.length > POLICY_NAME_MAX)
    return `Keep the name to ${POLICY_NAME_MAX} characters.`;
  return null;
}

export function createPolicy(
  db: Db,
  teamId: string,
  input: { name: string },
  now: number,
): { policy: EscalationPolicy } | { error: string } {
  const name = input.name.trim();
  const problem = nameProblem(name);
  if (problem) return { error: problem };
  if (teamPolicies(db, teamId).length >= MAX_POLICIES)
    return { error: `Keep at most ${MAX_POLICIES} policies.` };
  const id = newId();
  db.insert(escalationPolicy)
    .values({ id, teamId, name, repeat: 0, createdAt: now })
    .run();
  return { policy: teamPolicy(db, teamId, id)! };
}

/**
 * A policy's name, how often it runs again from the top, and its levels
 * in order. Targets that are not the team's people or schedules are
 * refused; a level needs someone, and a policy at least one level.
 */
export function savePolicy(
  db: Db,
  policy: EscalationPolicy,
  input: {
    name: string;
    repeat: number;
    levels: Array<{ delayMinutes: number; targets: Target[] }>;
  },
): string | null {
  const name = input.name.trim();
  const problem = nameProblem(name);
  if (problem) return problem;
  if (
    !Number.isInteger(input.repeat) ||
    input.repeat < 0 ||
    input.repeat > MAX_REPEAT
  )
    return "Pick how many times it runs again.";
  if (input.levels.length === 0) return "Add a level with someone on it.";
  if (input.levels.length > MAX_LEVELS)
    return `Keep at most ${MAX_LEVELS} levels.`;
  const people = new Set(
    input.levels.flatMap((l) =>
      l.targets.filter((t) => t.kind === "user").map((t) => t.id),
    ),
  );
  const team = inTeam(db, policy.teamId, [...people]);
  for (const level of input.levels) {
    if (!(LEVEL_DELAYS as readonly number[]).includes(level.delayMinutes))
      return "Pick how long each level waits.";
    if (level.targets.length === 0) return "Each level needs someone on it.";
    for (const t of level.targets) {
      if (t.kind === "user" && !team.has(t.id))
        return "Pick people in the team.";
      if (t.kind === "schedule" && !teamSchedule(db, policy.teamId, t.id))
        return "Pick the team's schedules.";
    }
  }
  db.transaction((tx) => {
    tx.update(escalationPolicy)
      .set({ name, repeat: input.repeat })
      .where(eq(escalationPolicy.id, policy.id))
      .run();
    tx.delete(escalationLevel)
      .where(eq(escalationLevel.policyId, policy.id))
      .run();
    input.levels.forEach((level, position) =>
      tx
        .insert(escalationLevel)
        .values({
          id: newId(),
          policyId: policy.id,
          position,
          delayMinutes: level.delayMinutes,
          targets: JSON.stringify(level.targets),
        })
        .run(),
    );
  });
  return null;
}

/**
 * Removes a policy. Pages and sources that used it page nobody until they
 * pick another; escalations under way stop.
 */
export function deletePolicy(db: Db, policy: EscalationPolicy): void {
  db.transaction((tx) => {
    tx.update(statusPage)
      .set({ escalationPolicyId: null })
      .where(eq(statusPage.escalationPolicyId, policy.id))
      .run();
    tx.update(alertSource)
      .set({ escalationPolicyId: null })
      .where(eq(alertSource.escalationPolicyId, policy.id))
      .run();
    tx.update(alertEscalation)
      .set({ nextAt: null })
      .where(eq(alertEscalation.policyId, policy.id))
      .run();
    tx.delete(escalationPolicy).where(eq(escalationPolicy.id, policy.id)).run();
  });
}

/** What uses a policy, for the dashboard: pages and sources by name. */
export function policyUsers(
  db: Db,
  policyId: string,
): { pages: string[]; sources: string[] } {
  return {
    // A project's on-call page reads as "On-call for Shop".
    pages: db
      .select({
        id: statusPage.id,
        name: statusPage.name,
        internal: statusPage.internal,
        projectId: statusPage.projectId,
        projectName: project.name,
      })
      .from(statusPage)
      .leftJoin(project, eq(project.id, statusPage.projectId))
      .where(eq(statusPage.escalationPolicyId, policyId))
      .all()
      .map(placeTitle),
    sources: db
      .select({ name: alertSource.name })
      .from(alertSource)
      .where(
        and(
          eq(alertSource.escalationPolicyId, policyId),
          eq(alertSource.paging, "own"),
        ),
      )
      .all()
      .map((r) => r.name),
  };
}

/** Sets which policy pages people for a page's alerts; null for nobody. */
export function setPagePolicy(
  db: Db,
  page: { id: string; userId: string },
  policyId: string | null,
): string | null {
  if (policyId !== null && !teamPolicy(db, page.userId, policyId))
    return "Pick one of the team's policies.";
  db.update(statusPage)
    .set({ escalationPolicyId: policyId })
    .where(eq(statusPage.id, page.id))
    .run();
  return null;
}

/** Sets who a source pages: the page's policy, one of its own, or nobody. */
export function setSourcePaging(
  db: Db,
  source: { id: string },
  teamId: string,
  paging: string,
): string | null {
  if (paging === "page" || paging === "none") {
    db.update(alertSource)
      .set({ paging, escalationPolicyId: null })
      .where(eq(alertSource.id, source.id))
      .run();
    return null;
  }
  if (!teamPolicy(db, teamId, paging))
    return "Pick one of the team's policies.";
  db.update(alertSource)
    .set({ paging: "own", escalationPolicyId: paging })
    .where(eq(alertSource.id, source.id))
    .run();
  return null;
}

/** The policy that pages people for an alert, if any. */
export function policyFor(db: Db, a: Alert): EscalationPolicy | undefined {
  const page = db
    .select({
      userId: statusPage.userId,
      policyId: statusPage.escalationPolicyId,
    })
    .from(statusPage)
    .where(eq(statusPage.id, a.pageId))
    .get();
  if (!page || !onCallOn()) return undefined;
  let policyId = page.policyId;
  if (a.sourceId) {
    const source = db
      .select({
        paging: alertSource.paging,
        policyId: alertSource.escalationPolicyId,
      })
      .from(alertSource)
      .where(eq(alertSource.id, a.sourceId))
      .get();
    if (source?.paging === "none") return undefined;
    if (source?.paging === "own") policyId = source.policyId;
  }
  return policyId ? teamPolicy(db, page.userId, policyId) : undefined;
}

/** Whether a level is followed by another: a later level, or another run. */
function hasNext(level: number, loop: number, levels: number, repeat: number) {
  return level < levels - 1 || loop < repeat;
}

/** The people a level means now: its people, and whoever its schedules have on call. */
export function levelPeople(
  db: Db,
  teamId: string,
  targets: Target[],
  now: number,
): string[] {
  const out: string[] = [];
  const people = inTeam(
    db,
    teamId,
    targets.filter((t) => t.kind === "user").map((t) => t.id),
  );
  for (const t of targets) {
    let who: string | null = null;
    if (t.kind === "user") who = people.has(t.id) ? t.id : null;
    else {
      const s = db
        .select()
        .from(schedule)
        .where(and(eq(schedule.id, t.id), eq(schedule.teamId, teamId)))
        .get();
      who = s ? whoIsOnCall(db, s, now) : null;
    }
    if (who && !out.includes(who)) out.push(who);
  }
  return out;
}

function names(db: Db, ids: string[]): string {
  if (ids.length === 0) return "nobody";
  const rows = db
    .select({ id: user.id, name: user.name, email: user.email })
    .from(user)
    .where(inArray(user.id, ids))
    .all();
  return ids
    .map((id) => {
      const r = rows.find((x) => x.id === id);
      return r ? r.name || r.email : "someone";
    })
    .join(", ");
}

/**
 * Pages a level: a page row per person per rule, and a line on the
 * timeline. Says how many people it paged.
 */
function pageLevel(
  db: Db,
  a: Alert,
  policy: EscalationPolicy,
  levels: LevelView[],
  index: number,
  now: number,
): number {
  const people = levelPeople(db, policy.teamId, levels[index].targets, now);
  for (const userId of people)
    for (const rule of rulesOrDefault(db, userId))
      db.insert(alertPage)
        .values({
          alertId: a.id,
          userId,
          method: rule.method,
          level: index,
          dueAt: now + rule.delayMinutes * MINUTE_MS,
        })
        .run();
  db.insert(alertLog)
    .values({
      alertId: a.id,
      at: now,
      kind: "paged",
      by: policy.name,
      body: `Level ${index + 1} of ${levels.length}: ${names(db, people)}.`,
    })
    .run();
  return people.length;
}

/**
 * When the level after this one is paged: after this level's wait, or at
 * once when this level had nobody to page.
 */
function nextAtFor(
  paged: number,
  level: number,
  loop: number,
  levels: LevelView[],
  repeat: number,
  now: number,
): number | null {
  if (!hasNext(level, loop, levels.length, repeat)) return null;
  return paged === 0 ? now : now + levels[level].delayMinutes * MINUTE_MS;
}

/**
 * Starts paging people for a new alert, when a policy covers it. The first
 * level is paged at once; pages due now are sent by the next run, within
 * seconds.
 */
export function startEscalation(db: Db, a: Alert, now: number): boolean {
  const policy = policyFor(db, a);
  if (!policy) return false;
  const levels = policyLevels(db, policy.id);
  if (levels.length === 0) return false;
  return db.transaction((tx) => {
    const started = tx
      .insert(alertEscalation)
      .values({
        alertId: a.id,
        policyId: policy.id,
        level: 0,
        loop: 0,
        nextAt: null,
      })
      .onConflictDoNothing()
      .run().changes;
    // One escalation an alert: a second start finds it under way.
    if (started === 0) return false;
    const paged = pageLevel(tx, a, policy, levels, 0, now);
    tx.update(alertEscalation)
      .set({ nextAt: nextAtFor(paged, 0, 0, levels, policy.repeat, now) })
      .where(eq(alertEscalation.alertId, a.id))
      .run();
    return true;
  });
}

/** Stops an alert's escalation and the pages not yet sent: someone has it. */
export function stopEscalation(db: Db, alertId: string, now: number): void {
  db.update(alertEscalation)
    .set({ nextAt: null })
    .where(eq(alertEscalation.alertId, alertId))
    .run();
  db.update(alertPage)
    .set({ doneAt: now })
    .where(and(eq(alertPage.alertId, alertId), isNull(alertPage.doneAt)))
    .run();
}

/** Starts again from the first level, for an alert put back to triggered. */
export function restartEscalation(db: Db, a: Alert, now: number): boolean {
  stopEscalation(db, a.id, now);
  db.delete(alertEscalation).where(eq(alertEscalation.alertId, a.id)).run();
  return startEscalation(db, a, now);
}

/** The pages that went to people for an alert, for stopping their emergencies. */
export function sentPages(
  db: Db,
  alertId: string,
): Array<{ userId: string; method: string }> {
  return db
    .select({ userId: alertPage.userId, method: alertPage.method })
    .from(alertPage)
    .where(and(eq(alertPage.alertId, alertId), isNotNull(alertPage.doneAt)))
    .all();
}

/** Whether the person was paged this way for the alert before this page. */
export function pagedBefore(
  db: Db,
  p: { id: number; alert: { id: string }; userId: string; method: string },
): boolean {
  return (
    db
      .select({ id: alertPage.id })
      .from(alertPage)
      .where(
        and(
          eq(alertPage.alertId, p.alert.id),
          eq(alertPage.userId, p.userId),
          eq(alertPage.method, p.method),
          lt(alertPage.id, p.id),
        ),
      )
      .get() !== undefined
  );
}

export interface DuePage {
  id: number;
  alert: Alert;
  userId: string;
  method: string;
  level: number;
  policy: { name: string; levels: number } | null;
}

/** How long a run's claim on a page holds before another run may take it. */
export const CLAIM_MS = 2 * 60_000;

/** Moves one due escalation on to its next level. */
function advance(
  db: Db,
  esc: typeof alertEscalation.$inferSelect,
  status: Alert["status"],
  now: number,
): void {
  const stop = () =>
    db
      .update(alertEscalation)
      .set({ nextAt: null })
      .where(eq(alertEscalation.alertId, esc.alertId))
      .run();
  if (status !== "triggered") return void stop();
  const a = db
    .select()
    .from(alertTable)
    .where(eq(alertTable.id, esc.alertId))
    .get();
  const policy = a ? policyFor(db, a) : undefined;
  const levels =
    policy && policy.id === esc.policyId ? policyLevels(db, policy.id) : [];
  if (!a || !policy || levels.length === 0) return void stop();
  let level = esc.level + 1;
  let loop = esc.loop;
  if (level >= levels.length) {
    level = 0;
    loop += 1;
  }
  if (loop > policy.repeat) return void stop();
  db.transaction((tx) => {
    const claimed = tx
      .update(alertEscalation)
      .set({ level, loop, nextAt: null })
      .where(
        and(
          eq(alertEscalation.alertId, esc.alertId),
          eq(alertEscalation.level, esc.level),
          eq(alertEscalation.loop, esc.loop),
          lte(alertEscalation.nextAt, now),
        ),
      )
      .run().changes;
    if (claimed !== 1) return;
    const paged = pageLevel(tx, a, policy, levels, level, now);
    tx.update(alertEscalation)
      .set({
        nextAt: nextAtFor(paged, level, loop, levels, policy.repeat, now),
      })
      .where(eq(alertEscalation.alertId, esc.alertId))
      .run();
  });
}

/**
 * Moves escalations that are due on to their next level, and claims the
 * pages due now for this run to send; each is finished with finishPage
 * once sent. A claim is a conditional update, so two runs never take one
 * page at once, and a run that dies leaves its claims to be taken again
 * after CLAIM_MS. A row that fails is logged and left; the rest go on.
 */
export function dueWork(db: Db, now: number): DuePage[] {
  for (const e of db
    .select({ e: alertEscalation, status: alertTable.status })
    .from(alertEscalation)
    .innerJoin(alertTable, eq(alertTable.id, alertEscalation.alertId))
    .where(lte(alertEscalation.nextAt, now))
    .all()) {
    try {
      advance(db, e.e, e.status, now);
    } catch (err) {
      console.error("[escalation] could not move on", e.e.alertId, err);
    }
  }

  const out: DuePage[] = [];
  const policies = new Map<string, { name: string; levels: number } | null>();
  for (const row of db
    .select({ p: alertPage, a: alertTable })
    .from(alertPage)
    .innerJoin(alertTable, eq(alertTable.id, alertPage.alertId))
    .where(
      and(
        isNull(alertPage.doneAt),
        lte(alertPage.dueAt, now),
        or(
          isNull(alertPage.claimedAt),
          lt(alertPage.claimedAt, now - CLAIM_MS),
        ),
      ),
    )
    .orderBy(asc(alertPage.dueAt))
    .limit(200)
    .all()) {
    try {
      const claimed = db
        .update(alertPage)
        .set({ claimedAt: now })
        .where(
          and(
            eq(alertPage.id, row.p.id),
            isNull(alertPage.doneAt),
            row.p.claimedAt === null
              ? isNull(alertPage.claimedAt)
              : eq(alertPage.claimedAt, row.p.claimedAt),
          ),
        )
        .run().changes;
      if (claimed === 0) continue;
      if (row.a.status !== "triggered") {
        finishPage(db, row.p.id, now);
        continue;
      }
      if (!policies.has(row.a.id)) {
        const esc = db
          .select({ policyId: alertEscalation.policyId })
          .from(alertEscalation)
          .where(eq(alertEscalation.alertId, row.a.id))
          .get();
        const policy = esc
          ? db
              .select()
              .from(escalationPolicy)
              .where(eq(escalationPolicy.id, esc.policyId))
              .get()
          : undefined;
        policies.set(
          row.a.id,
          policy
            ? { name: policy.name, levels: policyLevels(db, policy.id).length }
            : null,
        );
      }
      out.push({
        id: row.p.id,
        alert: row.a,
        userId: row.p.userId,
        method: row.p.method,
        level: row.p.level,
        policy: policies.get(row.a.id) ?? null,
      });
    } catch (err) {
      console.error("[escalation] could not take a page", row.p.id, err);
    }
  }
  return out;
}

/** A page sent, or dropped: it is not taken again. */
export function finishPage(
  db: Db,
  id: number,
  now: number,
  sent = false,
): void {
  db.update(alertPage)
    .set({ doneAt: now, ...(sent ? { sentAt: now } : {}) })
    .where(and(eq(alertPage.id, id), isNull(alertPage.doneAt)))
    .run();
}

/** Where an alert's escalation stands, for its page in the dashboard. */
export function escalationState(
  db: Db,
  alertId: string,
): {
  policy: string;
  level: number;
  levels: number;
  nextAt: number | null;
} | null {
  const row = db
    .select({ e: alertEscalation, name: escalationPolicy.name })
    .from(alertEscalation)
    .innerJoin(
      escalationPolicy,
      eq(escalationPolicy.id, alertEscalation.policyId),
    )
    .where(eq(alertEscalation.alertId, alertId))
    .get();
  if (!row) return null;
  return {
    policy: row.name,
    level: row.e.level,
    levels: policyLevels(db, row.e.policyId).length,
    nextAt: row.e.nextAt,
  };
}
