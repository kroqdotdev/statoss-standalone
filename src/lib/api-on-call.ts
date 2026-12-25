import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { Db } from "@/db";
import { alertSource, user, type EscalationPolicy } from "@/db/schema";
import { ApiError, callerPage, type Caller } from "./api";
import { levelPeople, policyLevels, teamPolicy } from "./escalation";
import { onCallOn } from "./on-call";
import {
  inTeam,
  scheduleShifts,
  teamSchedules,
  whoIsOnCall,
} from "./schedules";

/**
 * Who is on call, for the REST API and the keyed MCP endpoint: each of the
 * team's schedules with whoever is on call now and until when, and each
 * policy that pages for a page's alerts (the page's own, and those its
 * sources page through), level by level, with who it would page now.
 * Only while on-call is on.
 */

const DAY_MS = 24 * 60 * 60_000;
/** How far ahead a shift's end is looked for; past it, "until" is null. */
const AHEAD_MS = 31 * DAY_MS;

type Person = { id: string; name: string; email: string };

/** The team's people among these ids; anyone who left is not named. */
function people(db: Db, teamId: string, ids: string[]): Map<string, Person> {
  const members = [...inTeam(db, teamId, [...new Set(ids)])];
  if (members.length === 0) return new Map();
  return new Map(
    db
      .select({ id: user.id, name: user.name, email: user.email })
      .from(user)
      .where(inArray(user.id, members))
      .all()
      .map((p) => [p.id, { ...p, name: p.name || p.email }]),
  );
}

/** The policies that page for a page's alerts, the page's own first. */
function pagePolicies(
  db: Db,
  teamId: string,
  page: { id: string; escalationPolicyId: string | null },
): Array<{
  policy: EscalationPolicy;
  page: boolean;
  sources: Array<{ id: string; name: string }>;
}> {
  const out = new Map<
    string,
    {
      policy: EscalationPolicy;
      page: boolean;
      sources: Array<{ id: string; name: string }>;
    }
  >();
  const own = page.escalationPolicyId
    ? teamPolicy(db, teamId, page.escalationPolicyId)
    : undefined;
  if (own) out.set(own.id, { policy: own, page: true, sources: [] });
  for (const s of db
    .select({
      id: alertSource.id,
      name: alertSource.name,
      policyId: alertSource.escalationPolicyId,
    })
    .from(alertSource)
    .where(
      and(
        eq(alertSource.pageId, page.id),
        eq(alertSource.paging, "own"),
        isNotNull(alertSource.escalationPolicyId),
      ),
    )
    .all()) {
    const policy =
      out.get(s.policyId!)?.policy ?? teamPolicy(db, teamId, s.policyId!);
    if (!policy) continue;
    const entry = out.get(policy.id) ?? { policy, page: false, sources: [] };
    entry.sources.push({ id: s.id, name: s.name });
    out.set(policy.id, entry);
  }
  return [...out.values()];
}

/** Who is on call now for a page: by schedule, and by policy level. */
export function onCallNow(db: Db, caller: Caller, pageId: string, now: number) {
  if (!onCallOn())
    throw new ApiError(404, "On-call is not on for this account.", "not_found");
  const page = callerPage(caller, pageId, true);
  const at = new Date(now).toISOString();
  if (!onCallOn()) return { pageId: page.id, at, schedules: [], policies: [] };
  const teamId = caller.userId;
  const schedules = teamSchedules(db, teamId).map((s) => {
    const shift = scheduleShifts(db, s, now, now + AHEAD_MS).find(
      (x) => x.start <= now && now < x.end,
    );
    return {
      schedule: s,
      userId: shift?.userId ?? whoIsOnCall(db, s, now),
      until: shift && shift.end < now + AHEAD_MS ? shift.end : null,
    };
  });
  const policies = pagePolicies(db, teamId, page).map((p) => ({
    ...p,
    levels: policyLevels(db, p.policy.id).map((l) => ({
      level: l,
      paged: levelPeople(db, teamId, l.targets, now),
    })),
  }));
  const named = people(db, teamId, [
    ...schedules.flatMap((s) => (s.userId ? [s.userId] : [])),
    ...policies.flatMap((p) =>
      p.levels.flatMap((l) => [
        ...l.paged,
        ...l.level.targets.filter((t) => t.kind === "user").map((t) => t.id),
      ]),
    ),
  ]);
  const person = (id: string): Person =>
    named.get(id) ?? { id, name: "Someone no longer in the team", email: "" };
  const scheduleNames = new Map(
    schedules.map((s) => [s.schedule.id, s.schedule.name]),
  );
  return {
    pageId: page.id,
    at,
    schedules: schedules.map((s) => ({
      id: s.schedule.id,
      name: s.schedule.name,
      timeZone: s.schedule.timeZone,
      onCall: s.userId ? person(s.userId) : null,
      until: s.until === null ? null : new Date(s.until).toISOString(),
    })),
    policies: policies.map((p) => ({
      id: p.policy.id,
      name: p.policy.name,
      repeat: p.policy.repeat,
      forPage: p.page,
      sources: p.sources,
      levels: p.levels.map(({ level, paged }) => ({
        level: level.position + 1,
        delayMinutes: level.delayMinutes,
        targets: level.targets.map((t) => ({
          kind: t.kind,
          id: t.id,
          name:
            t.kind === "user"
              ? person(t.id).name
              : (scheduleNames.get(t.id) ?? "A removed schedule"),
        })),
        pages: paged.map(person),
      })),
    })),
  };
}
