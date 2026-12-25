import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { Db } from "@/db";
import {
  alertSource,
  escalationPolicy,
  schedule,
  statusPage,
} from "@/db/schema";
import {
  createPolicy,
  deletePolicy,
  savePolicy,
  setSourcePaging,
  type Target,
} from "../escalation";
import { createSource, sourceKeyHash } from "../on-call";
import { addLayer, addOverride, createSchedule } from "../schedules";
import type { ImportPlan, SourceVia } from "./types";

/**
 * Making what a plan describes, all of it in one transaction. A preview
 * runs the very same steps and rolls them back, so what it shows is what
 * the import does. Things imported before (by the other tool's id, or a
 * source's key) are left as they are.
 */

export interface ImportOutcome {
  schedules: Array<{
    id: string;
    name: string;
    rotations: number;
    overrides: number;
  }>;
  policies: Array<{ id: string; name: string; levels: number }>;
  sources: Array<{
    id: string;
    name: string;
    via: SourceVia;
    from: string;
    /** The key to give the sender; the one it has when kept. */
    key: string;
    keptKey: boolean;
  }>;
  people: ImportPlan["people"];
  notes: string[];
}

class Rollback extends Error {}

export function applyPlan(
  db: Db,
  team: { id: string },
  page: { id: string; userId: string },
  plan: ImportPlan,
  now: number,
  preview: boolean,
): ImportOutcome {
  let outcome: ImportOutcome | undefined;
  try {
    db.transaction((tx) => {
      outcome = run(tx, team, page, plan, now);
      if (preview) throw new Rollback();
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
  if (!outcome) throw new Error("import made nothing");
  return outcome;
}

function run(
  db: Db,
  team: { id: string },
  page: { id: string; userId: string },
  plan: ImportPlan,
  now: number,
): ImportOutcome {
  const notes = [...plan.notes];
  const out: ImportOutcome = {
    schedules: [],
    policies: [],
    sources: [],
    people: plan.people,
    notes,
  };
  const tag = (ref: string) => `${plan.provider}:${ref}`;

  const scheduleIds = new Map<string, string>();
  /** Schedules this import makes, as against found from before. */
  const madeNow = new Set<string>();
  const before = new Map(
    db
      .select({ id: schedule.id, from: schedule.importedFrom })
      .from(schedule)
      .where(
        and(eq(schedule.teamId, team.id), isNotNull(schedule.importedFrom)),
      )
      .all()
      .map((r) => [r.from!, r.id]),
  );
  for (const ps of plan.schedules) {
    const earlier = before.get(tag(ps.ref));
    if (earlier) {
      scheduleIds.set(ps.ref, earlier);
      notes.push(
        `Schedule ${ps.name} was imported before, so it is left as it is.`,
      );
      continue;
    }
    const made = createSchedule(
      db,
      team.id,
      { name: ps.name, timeZone: ps.timeZone },
      now,
    );
    if ("error" in made) {
      notes.push(`Schedule ${ps.name}: ${made.error}`);
      continue;
    }
    db.update(schedule)
      .set({ importedFrom: tag(ps.ref) })
      .where(eq(schedule.id, made.schedule.id))
      .run();
    scheduleIds.set(ps.ref, made.schedule.id);
    madeNow.add(ps.ref);
    let rotations = 0;
    for (const layer of ps.layers) {
      const added = addLayer(db, made.schedule, layer);
      if ("error" in added)
        notes.push(`Schedule ${ps.name}, ${layer.name}: ${added.error}`);
      else rotations++;
    }
    let overrides = 0;
    for (const o of ps.overrides) {
      const added = addOverride(db, made.schedule, o, now);
      if ("error" in added)
        notes.push(
          `Schedule ${ps.name}: an override is left out. ${added.error}`,
        );
      else overrides++;
    }
    out.schedules.push({
      id: made.schedule.id,
      name: ps.name,
      rotations,
      overrides,
    });
  }

  const policyIds = new Map<string, string>();
  const policiesBefore = new Map(
    db
      .select({ id: escalationPolicy.id, from: escalationPolicy.importedFrom })
      .from(escalationPolicy)
      .where(
        and(
          eq(escalationPolicy.teamId, team.id),
          isNotNull(escalationPolicy.importedFrom),
        ),
      )
      .all()
      .map((r) => [r.from!, r.id]),
  );
  for (const pp of plan.policies) {
    const earlier = policiesBefore.get(tag(pp.ref));
    if (earlier) {
      policyIds.set(pp.ref, earlier);
      notes.push(
        `Policy ${pp.name} was imported before, so it is left as it is.`,
      );
      // A schedule made again (it was deleted) is not on the old policy.
      for (const ref of new Set(
        pp.levels.flatMap((l) =>
          l.targets.flatMap((t) => (t.kind === "schedule" ? [t.ref] : [])),
        ),
      ))
        if (madeNow.has(ref))
          notes.push(
            `Policy ${pp.name} does not name the new schedule ${plan.schedules.find((x) => x.ref === ref)?.name ?? ""}; add it there.`,
          );
      continue;
    }
    const levels = pp.levels
      .map((l) => ({
        delayMinutes: l.delayMinutes,
        targets: l.targets.flatMap((t): Target[] => {
          if (t.kind === "user") return [t];
          const id = scheduleIds.get(t.ref);
          return id ? [{ kind: "schedule", id }] : [];
        }),
      }))
      .filter((l) => l.targets.length > 0);
    if (levels.length === 0) {
      notes.push(
        `Policy ${pp.name}: none of its schedules came across, so it is left out.`,
      );
      continue;
    }
    const made = createPolicy(db, team.id, { name: pp.name }, now);
    if ("error" in made) {
      notes.push(`Policy ${pp.name}: ${made.error}`);
      continue;
    }
    const problem = savePolicy(db, made.policy, {
      name: pp.name,
      repeat: pp.repeat,
      levels,
    });
    if (problem) {
      deletePolicy(db, made.policy);
      notes.push(`Policy ${pp.name}: ${problem}`);
      continue;
    }
    db.update(escalationPolicy)
      .set({ importedFrom: tag(pp.ref) })
      .where(eq(escalationPolicy.id, made.policy.id))
      .run();
    policyIds.set(pp.ref, made.policy.id);
    out.policies.push({
      id: made.policy.id,
      name: pp.name,
      levels: levels.length,
    });
  }

  const teamPages = db
    .select({ id: statusPage.id })
    .from(statusPage)
    .where(eq(statusPage.userId, team.id))
    .all()
    .map((p) => p.id);
  const sourcesBefore = new Set(
    teamPages.length === 0
      ? []
      : db
          .select({ from: alertSource.importedFrom })
          .from(alertSource)
          .where(
            and(
              inArray(alertSource.pageId, teamPages),
              isNotNull(alertSource.importedFrom),
            ),
          )
          .all()
          .map((r) => r.from!),
  );
  let followers = 0;
  for (const ps of plan.sources) {
    if (sourcesBefore.has(tag(ps.ref))) {
      notes.push(
        `Source ${ps.name} was imported before, so it is left as it is.`,
      );
      continue;
    }
    let key = ps.key ?? undefined;
    if (key) {
      const holder = db
        .select({ pageId: alertSource.pageId })
        .from(alertSource)
        .where(eq(alertSource.keyHash, sourceKeyHash(key)))
        .get();
      if (holder && teamPages.includes(holder.pageId)) {
        notes.push(
          `Source ${ps.name} is already here with its key, so it is left as it is.`,
        );
        continue;
      }
      if (holder) {
        notes.push(
          `Source ${ps.name}: its key is already in use, so it gets a new one.`,
        );
        key = undefined;
      }
    }
    const made = createSource(db, page, { name: ps.name, key }, now);
    if ("error" in made) {
      notes.push(`Source ${ps.name}: ${made.error}`);
      continue;
    }
    db.update(alertSource)
      .set({ importedFrom: tag(ps.ref) })
      .where(eq(alertSource.id, made.source.id))
      .run();
    const policy = ps.policyRef ? policyIds.get(ps.policyRef) : undefined;
    if (policy) setSourcePaging(db, made.source, team.id, policy);
    else followers++;
    out.sources.push({
      id: made.source.id,
      name: ps.name,
      via: ps.via,
      from: ps.from,
      key: made.key,
      keptKey: key !== undefined,
    });
  }
  const target = db
    .select({ name: statusPage.name, policy: statusPage.escalationPolicyId })
    .from(statusPage)
    .where(eq(statusPage.id, page.id))
    .get();
  if (followers > 0 && target && !target.policy)
    notes.push(
      `${target.name} has no escalation policy, so sources that follow it page nobody.`,
    );
  return out;
}
