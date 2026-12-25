import { LEVEL_DELAYS, MAX_REPEAT } from "../escalation";
import { isTimezone } from "../format";
import { inTurns, reader, type Reader } from "./http";
import {
  dailyGroup,
  restrictionGroups,
  weekdayIndex,
  type WeekWindow,
} from "./restrictions";
import {
  fitName,
  type ImportPlan,
  type PlanLayer,
  type PlanPolicy,
  type PlanSchedule,
  type PlanSource,
  type PlanTarget,
  snapDelay,
  turnsFor,
} from "./types";

/**
 * Reading an Opsgenie account through an API key with read access, and
 * mapping it onto StatOSS. Opsgenie pages everyone on call across a
 * schedule's rotations at once, so each rotation becomes a schedule of its
 * own and a policy that names the schedule pages all of them. Its rule
 * delays count from when the alert opened; StatOSS's count from the level
 * before, so they are turned into waits. Opsgenie does not hand out an
 * integration's key, so its integrations become sources with new keys.
 */

const DAY_MS = 24 * 60 * 60_000;
const WEEK_MIN = 7 * 1440;

interface OgUser {
  id: string;
  username: string;
  fullName?: string;
}

interface OgParticipant {
  type: string;
  id?: string;
  username?: string;
  name?: string;
}

interface OgRotation {
  id: string;
  name?: string;
  startDate: string;
  endDate?: string;
  type: string;
  length?: number;
  participants?: OgParticipant[];
  timeRestriction?: {
    type: string;
    restriction?: OgTime;
    restrictions?: Array<OgTime & { startDay: string; endDay: string }>;
  };
}

interface OgTime {
  startHour: number;
  startMin: number;
  endHour: number;
  endMin: number;
}

interface OgSchedule {
  id: string;
  name: string;
  timezone?: string;
  enabled?: boolean;
  rotations?: OgRotation[];
}

interface OgOverride {
  user?: OgParticipant;
  startDate: string;
  endDate: string;
  rotations?: Array<{ id?: string; name?: string }>;
}

interface OgEscalation {
  id: string;
  name: string;
  rules?: Array<{
    condition?: string;
    notifyType?: string;
    delay?: { timeAmount: number; timeUnit?: string };
    recipient: OgParticipant;
  }>;
  repeat?: { waitInterval?: number; count?: number };
}

interface OgIntegration {
  id: string;
  name: string;
  type: string;
  enabled?: boolean;
}

/** The integration types whose senders speak the Alert API StatOSS takes. */
const ALERT_API_TYPES = new Set(["API", "Prometheus", "Grafana"]);

async function pages<T>(r: Reader, path: string): Promise<T[]> {
  const out: T[] = [];
  const join = path.includes("?") ? "&" : "?";
  for (let offset = 0, page = 0; page < 20; page++) {
    const body = await r.get<{ data?: T[]; paging?: { next?: string } }>(
      `${path}${join}limit=100&offset=${offset}`,
    );
    const items = Array.isArray(body.data) ? body.data : [];
    out.push(...items);
    if (!body.paging?.next || items.length === 0) break;
    offset += items.length;
  }
  return out;
}

function minutes(amount: number, unit: string | undefined): number {
  if (unit === "hours") return amount * 60;
  if (unit === "days") return amount * 1440;
  return amount;
}

/** A rotation's limits as StatOSS groups: null for none, "unreadable" when they cannot be read. */
export function ogRestrictions(
  tr: OgRotation["timeRestriction"],
): ReturnType<typeof restrictionGroups> | "unreadable" {
  if (!tr) return null;
  const whole = (n: unknown, below: number) =>
    Number.isInteger(n) && (n as number) >= 0 && (n as number) < below;
  const ok = (t: OgTime) =>
    whole(t.startHour, 24) &&
    whole(t.startMin, 60) &&
    whole(t.endHour, 24) &&
    whole(t.endMin, 60);
  const at = (h: number, m: number) => h * 60 + m;
  if (tr.type === "time-of-day" && tr.restriction) {
    const r = tr.restriction;
    if (!ok(r)) return "unreadable";
    const start = at(r.startHour, r.startMin);
    const span = (at(r.endHour, r.endMin) - start + 1440) % 1440 || 1440;
    return dailyGroup(start, span);
  }
  if (tr.type === "weekday-and-time-of-day" && tr.restrictions) {
    const windows: WeekWindow[] = [];
    for (const r of tr.restrictions) {
      if (!ok(r)) return "unreadable";
      const s = weekdayIndex(r.startDay ?? "");
      const e = weekdayIndex(r.endDay ?? "");
      if (s < 0 || e < 0) return "unreadable";
      const start = s * 1440 + at(r.startHour, r.startMin);
      const end = e * 1440 + at(r.endHour, r.endMin);
      windows.push({
        start,
        minutes: (end - start + WEEK_MIN) % WEEK_MIN || WEEK_MIN,
      });
    }
    return restrictionGroups(windows);
  }
  return "unreadable";
}

export async function readOpsgenie(input: {
  key: string;
  eu: boolean;
  team: Array<{ userId: string; email: string }>;
  now: number;
  fetch: typeof fetch;
  base: string;
}): Promise<ImportPlan> {
  const r = reader(
    input.fetch,
    input.base,
    { authorization: `GenieKey ${input.key}` },
    "Opsgenie",
  );
  const { now } = input;
  const notes: string[] = [];
  const byEmail = new Map(
    input.team.map((m) => [m.email.toLowerCase(), m.userId]),
  );
  const users = await pages<OgUser>(r, "/v2/users");
  const missing = users
    .filter((u) => !byEmail.has(u.username.toLowerCase()))
    .map((u) => u.username);
  const person = (p: OgParticipant): string | null => {
    const username =
      p.username ?? users.find((u) => u.id === p.id)?.username ?? "";
    return byEmail.get(username.toLowerCase()) ?? null;
  };
  const label = (p: OgParticipant) =>
    p.username ??
    p.name ??
    users.find((u) => u.id === p.id)?.username ??
    "someone";

  // Each rotation is a schedule here; refs are "<schedule>:<rotation>".
  const schedules: PlanSchedule[] = [];
  const bySchedule = new Map<string, string[]>();
  const scheduleNames = new Map<string, string>();
  const { data: ogSchedules = [] } = await r.get<{ data?: OgSchedule[] }>(
    "/v2/schedules?expand=rotation",
  );
  if (ogSchedules.length > 60)
    notes.push(
      `Only the first 60 of ${ogSchedules.length} schedules are imported.`,
    );
  const listed = ogSchedules.slice(0, 60);
  // Overrides, a few schedules at a time.
  const overridesOf = await inTurns(listed, async (s) =>
    s.enabled === false
      ? []
      : ((
          await r.get<{ data?: OgOverride[] }>(
            `/v2/schedules/${encodeURIComponent(s.id)}/overrides`,
          )
        ).data ?? []),
  );
  for (const [n, s] of listed.entries()) {
    scheduleNames.set(s.name.toLowerCase(), s.id);
    if (s.enabled === false) {
      notes.push(
        `Schedule ${s.name} is turned off in Opsgenie, so it is left out.`,
      );
      continue;
    }
    const zone = s.timezone && isTimezone(s.timezone) ? s.timezone : "UTC";
    if (zone !== s.timezone)
      notes.push(
        `Schedule ${s.name}: time zone ${s.timezone ?? "(none)"} is not known here, so it is UTC.`,
      );
    const ogOverrides = overridesOf[n];
    const rotations = s.rotations ?? [];
    for (const rot of rotations) {
      const name = fitName(
        rotations.length > 1 ? `${s.name}, ${rot.name ?? "rotation"}` : s.name,
        "Schedule",
      );
      const tag = `Schedule ${s.name}, rotation ${rot.name ?? rot.id}`;
      if (rot.endDate && Date.parse(rot.endDate) <= now) continue;
      const unit: PlanLayer["unit"] | null =
        rot.type === "hourly"
          ? "hour"
          : rot.type === "daily"
            ? "day"
            : rot.type === "weekly"
              ? "week"
              : null;
      const length = rot.length ?? 1;
      const most = { hour: 336, day: 90, week: 12 } as const;
      if (!unit || !(length >= 1 && length <= most[unit])) {
        notes.push(`${tag}: its turns cannot be taken, so it is left out.`);
        continue;
      }
      const parts = rot.participants ?? [];
      if (parts.some((p) => p.type !== "user")) {
        notes.push(
          `${tag}: it has a turn for a team, an escalation or nobody, which StatOSS cannot take, so it is left out.`,
        );
        continue;
      }
      for (const p of parts)
        if (!person(p))
          notes.push(
            `${tag}: ${label(p)} is not in the team, so their turns go to the next person.`,
          );
      const members = turnsFor(parts.map((p) => person(p)));
      if (!members) {
        notes.push(`${tag}: nobody on it is in the team, so it is left out.`);
        continue;
      }
      if (members.length > 20) {
        notes.push(`${tag}: it has more than 20 turns, so it is left out.`);
        continue;
      }
      const groups = ogRestrictions(rot.timeRestriction);
      if (groups === "unreadable") {
        notes.push(
          `${tag}: its time restrictions could not be read, so it is left out.`,
        );
        continue;
      }
      const startsAt = Date.parse(rot.startDate);
      if (Number.isNaN(startsAt)) continue;
      const base = {
        unit,
        length,
        startsAt,
        endsAt: rot.endDate ? Date.parse(rot.endDate) : null,
        members,
      };
      const layers: PlanLayer[] =
        groups === null
          ? [
              {
                ...base,
                name: fitName(rot.name ?? "", "Rotation"),
                restriction: null,
              },
            ]
          : groups.map((g, n) => ({
              ...base,
              name: fitName(
                `${rot.name ?? "Rotation"}${groups.length > 1 ? ` ${n + 1}` : ""}`,
                "Rotation",
              ),
              restriction: g,
            }));
      if (layers.length === 0) continue;
      const overrides: PlanSchedule["overrides"] = [];
      for (const o of ogOverrides) {
        const names = (o.rotations ?? []).map((x) => x.id ?? x.name);
        if (
          names.length > 0 &&
          !names.includes(rot.id) &&
          !names.includes(rot.name)
        )
          continue;
        const startsAt = Date.parse(o.startDate);
        const endsAt = Date.parse(o.endDate);
        const id = o.user ? person(o.user) : null;
        if (!(endsAt > now)) continue;
        if (!id) {
          notes.push(
            `${tag}: an override for ${o.user ? label(o.user) : "someone"} is left out; they are not in the team.`,
          );
          continue;
        }
        if (endsAt - startsAt > 31 * DAY_MS) {
          notes.push(`${tag}: an override longer than a month is left out.`);
          continue;
        }
        overrides.push({ userId: id, startsAt, endsAt });
      }
      const ref = `${s.id}:${rot.id}`;
      schedules.push({ ref, name, timeZone: zone, layers, overrides });
      bySchedule.set(s.id, [...(bySchedule.get(s.id) ?? []), ref]);
    }
  }

  // Escalations: rules sorted by their delay, those at the same delay one level.
  const policies: PlanPolicy[] = [];
  const { data: escalations = [] } = await r.get<{ data?: OgEscalation[] }>(
    "/v2/escalations",
  );
  if (escalations.length > 60)
    notes.push(
      `Only the first 60 of ${escalations.length} escalation policies are imported.`,
    );
  for (const e of escalations.slice(0, 60)) {
    const rules = [...(e.rules ?? [])].sort(
      (a, b) =>
        minutes(a.delay?.timeAmount ?? 0, a.delay?.timeUnit) -
        minutes(b.delay?.timeAmount ?? 0, b.delay?.timeUnit),
    );
    const steps: Array<{ at: number; targets: PlanTarget[] }> = [];
    for (const rule of rules) {
      const at = minutes(rule.delay?.timeAmount ?? 0, rule.delay?.timeUnit);
      const targets: PlanTarget[] = [];
      const rc = rule.recipient;
      if (rc.type === "user") {
        const id = person(rc);
        if (id) targets.push({ kind: "user", id });
        else notes.push(`Policy ${e.name}: ${label(rc)} is not in the team.`);
      } else if (rc.type === "schedule") {
        const sid = rc.id ?? scheduleNames.get((rc.name ?? "").toLowerCase());
        const refs = sid ? (bySchedule.get(sid) ?? []) : [];
        if (refs.length === 0)
          notes.push(
            `Policy ${e.name}: schedule ${rc.name ?? ""} was left out, so it is left out here too.`,
          );
        for (const ref of refs) targets.push({ kind: "schedule", ref });
      } else
        notes.push(
          `Policy ${e.name}: a rule for a team is left out; name its people or schedule instead.`,
        );
      if (rule.notifyType && rule.notifyType !== "default")
        notes.push(
          `Policy ${e.name}: a rule that pages the ${rule.notifyType} person pages whoever is on call.`,
        );
      if (rule.condition === "if-not-closed")
        notes.push(
          `Policy ${e.name}: levels stop at acknowledgement, not at close.`,
        );
      if (targets.length === 0) continue;
      const step = steps.find((x) => x.at === at);
      if (step) step.targets.push(...targets);
      else steps.push({ at, targets });
    }
    if (steps.length === 0) {
      notes.push(
        `Policy ${e.name}: no rule has anyone in the team, so it is left out.`,
      );
      continue;
    }
    if (steps[0].at > 0)
      notes.push(
        `Policy ${e.name}: its first level is paged at once, not after ${steps[0].at} minutes.`,
      );
    // A wait interval of 0 turns Opsgenie's repeat off.
    const interval = e.repeat?.waitInterval ?? 0;
    const repeat =
      interval > 0
        ? Math.min(Math.max(0, e.repeat?.count ?? 1), MAX_REPEAT)
        : 0;
    if (steps.length > 10)
      notes.push(`Policy ${e.name}: only its first 10 levels are kept.`);
    if (interval > 0 && (e.repeat?.count ?? 1) > MAX_REPEAT)
      notes.push(
        `Policy ${e.name}: repeats ${MAX_REPEAT} times, not ${e.repeat?.count}.`,
      );
    const levels = steps.slice(0, 10).map((step, i) => {
      const wait =
        i + 1 < steps.length
          ? steps[i + 1].at - step.at
          : Math.max(1, interval || 15);
      const delay = snapDelay(wait, LEVEL_DELAYS);
      // The last level's wait only counts when the policy runs again.
      if (delay !== wait && (i + 1 < steps.length || repeat > 0))
        notes.push(
          `Policy ${e.name}, level ${i + 1}: waits ${delay} minutes, not ${wait}.`,
        );
      return { delayMinutes: delay, targets: step.targets };
    });
    policies.push({
      ref: e.id,
      name: fitName(e.name, "Policy"),
      repeat,
      levels,
    });
  }

  // Integrations that speak the Alert API become sources with new keys.
  const sources: PlanSource[] = [];
  const { data: integrations = [] } = await r.get<{ data?: OgIntegration[] }>(
    "/v2/integrations",
  );
  for (const i of integrations) {
    if (i.enabled === false) continue;
    if (!ALERT_API_TYPES.has(i.type)) {
      notes.push(
        `Integration ${i.name} (${i.type}) sends in a format of its own; give that tool a StatOSS source by hand.`,
      );
      continue;
    }
    sources.push({
      ref: i.id,
      name: fitName(i.name, "Integration"),
      key: null,
      via: "opsgenie",
      from: `${i.name}, ${i.type}`,
      policyRef: null,
    });
  }
  if (sources.length > 0) notes.push("Opsgenie sources get new keys.");

  return {
    provider: "opsgenie",
    people: { matched: users.length - missing.length, missing },
    schedules,
    policies,
    sources,
    notes: [
      ...notes,
      "Routing rules are not imported; sources page through their page's escalation policy.",
      "Phone, SMS and push contact methods are not imported.",
    ],
  };
}
