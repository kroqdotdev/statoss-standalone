import { LEVEL_DELAYS, MAX_REPEAT } from "../escalation";
import { isTimezone } from "../format";
import { normalizeSourceKey } from "../on-call";
import { onCallAt, turnAt, turnStart, type Layer } from "../schedules";
import { inTurns, reader, type Reader } from "./http";
import {
  dailyGroup,
  minutesOfDay,
  restrictionGroups,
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
 * Reading a PagerDuty account through a read-only REST API key, and
 * mapping it onto StatOSS: users to the team's people by email, schedule
 * layers to rotations, escalation policies to policies, and each service's
 * Events API integrations to sources that keep their integration keys, so
 * a sender only changes the URL.
 */

const DAY_MS = 24 * 60 * 60_000;
const HOUR_S = 3600;
/** How far ahead a schedule is checked against PagerDuty's own view. */
const CHECK_MS = 14 * DAY_MS;
const CHECK_STEP_MS = 30 * 60_000;

interface PdRef {
  id: string;
  type?: string;
}

interface PdUser {
  id: string;
  name: string;
  email: string;
}

interface PdRestriction {
  type: string;
  start_time_of_day: string;
  duration_seconds: number;
  start_day_of_week?: number;
}

interface PdLayer {
  id: string;
  name?: string;
  start: string;
  end: string | null;
  rotation_virtual_start: string;
  rotation_turn_length_seconds: number;
  users: Array<{ user: PdRef }>;
  restrictions?: PdRestriction[];
}

interface PdEntry {
  start: string;
  end: string;
  user?: PdRef;
}

interface PdSchedule {
  id: string;
  name: string;
  time_zone: string;
  schedule_layers?: PdLayer[];
  final_schedule?: { rendered_schedule_entries?: PdEntry[] };
}

interface PdOverride {
  start: string;
  end: string;
  user: PdRef;
}

interface PdPolicy {
  id: string;
  name: string;
  num_loops?: number;
  escalation_rules: Array<{
    escalation_delay_in_minutes: number;
    targets: PdRef[];
  }>;
}

interface PdIntegration {
  id: string;
  type: string;
  summary?: string;
  name?: string;
  integration_key?: string;
  vendor?: { id: string; summary?: string } | null;
}

interface PdService {
  id: string;
  name: string;
  status?: string;
  escalation_policy?: PdRef;
  integrations?: PdIntegration[];
}

/** The integration types that send what StatOSS reads, and how. */
const READABLE: Record<string, { via: PlanSource["via"]; api: string }> = {
  events_api_v2_inbound_integration: {
    via: "pagerduty",
    api: "Events API v2",
  },
  generic_events_api_inbound_integration: {
    via: "pagerduty-v1",
    api: "Events API v1",
  },
};

async function list<T>(r: Reader, path: string, field: string): Promise<T[]> {
  const out: T[] = [];
  const join = path.includes("?") ? "&" : "?";
  for (let offset = 0, page = 0; page < 20; page++) {
    const body = await r.get<Record<string, unknown>>(
      `${path}${join}limit=100&offset=${offset}`,
    );
    const items = Array.isArray(body[field]) ? (body[field] as T[]) : [];
    out.push(...items);
    if (body.more !== true || items.length === 0) break;
    offset += items.length;
  }
  return out;
}

/** A turn length in seconds as StatOSS units, or null when it has none. */
export function turnUnit(
  seconds: number,
): { unit: PlanLayer["unit"]; length: number } | null {
  if (!Number.isInteger(seconds) || seconds <= 0) return null;
  if (seconds % (7 * 24 * HOUR_S) === 0 && seconds / (7 * 24 * HOUR_S) <= 12)
    return { unit: "week", length: seconds / (7 * 24 * HOUR_S) };
  if (seconds % (24 * HOUR_S) === 0 && seconds / (24 * HOUR_S) <= 90)
    return { unit: "day", length: seconds / (24 * HOUR_S) };
  if (seconds % HOUR_S === 0 && seconds / HOUR_S <= 336)
    return { unit: "hour", length: seconds / HOUR_S };
  return null;
}

/** A layer's limits as StatOSS groups: null for none, [] when it is never on. */
export function pdRestrictions(
  restrictions: PdRestriction[] | undefined,
): ReturnType<typeof restrictionGroups> | "unreadable" {
  if (!restrictions || restrictions.length === 0) return null;
  const daily = restrictions.filter((r) => r.type === "daily_restriction");
  if (
    daily.length === restrictions.length &&
    daily.every(
      (r) =>
        r.start_time_of_day === daily[0].start_time_of_day &&
        r.duration_seconds === daily[0].duration_seconds,
    )
  ) {
    const start = minutesOfDay(daily[0].start_time_of_day);
    if (Number.isNaN(start)) return "unreadable";
    return dailyGroup(start, Math.round(daily[0].duration_seconds / 60));
  }
  const windows: WeekWindow[] = [];
  for (const r of restrictions) {
    const start = minutesOfDay(r.start_time_of_day);
    const minutes = Math.round(r.duration_seconds / 60);
    if (Number.isNaN(start) || !(minutes > 0)) return "unreadable";
    if (r.type === "daily_restriction")
      for (let d = 0; d < 7; d++)
        windows.push({ start: d * 1440 + start, minutes });
    else if (r.type === "weekly_restriction") {
      const day = r.start_day_of_week ?? 0;
      if (!(day >= 1 && day <= 7)) return "unreadable";
      windows.push({ start: (day - 1) * 1440 + start, minutes });
    } else return "unreadable";
  }
  return restrictionGroups(windows);
}

/** How many sample points a schedule's layers and overrides disagree with PagerDuty's. */
function disagreements(
  layers: PlanLayer[],
  overrides: PlanSchedule["overrides"],
  entries: PdEntry[],
  userOf: (pdId: string) => string | null,
  zone: string,
  now: number,
): number {
  const asLayers: Layer[] = layers.map((l, position) => ({
    id: String(position),
    position,
    ...l,
  }));
  const asOverrides = overrides.map((o, i) => ({
    id: String(i),
    createdAt: i,
    ...o,
  }));
  // Their entries parsed once and walked in step with the samples.
  const theirs = entries
    .map((e) => ({
      start: Date.parse(e.start),
      end: Date.parse(e.end),
      user: e.user,
    }))
    .filter((e) => !Number.isNaN(e.start) && !Number.isNaN(e.end))
    .sort((a, b) => a.start - b.start);
  let differ = 0;
  let at = 0;
  for (let t = now; t < now + CHECK_MS; t += CHECK_STEP_MS) {
    while (at < theirs.length && theirs[at].end <= t) at++;
    const entry = theirs[at] && theirs[at].start <= t ? theirs[at] : undefined;
    const theirUser = entry?.user ? userOf(entry.user.id) : null;
    // Someone not in the team cannot be compared.
    if (entry?.user && theirUser === null) continue;
    const ours = onCallAt(asLayers, asOverrides, t, zone)?.userId ?? null;
    if (ours !== theirUser) differ++;
  }
  return differ;
}

export async function readPagerDuty(input: {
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
    {
      authorization: `Token token=${input.key}`,
      accept: "application/vnd.pagerduty+json;version=2",
    },
    "PagerDuty",
  );
  const { now } = input;
  const notes: string[] = [];
  const byEmail = new Map(
    input.team.map((m) => [m.email.toLowerCase(), m.userId]),
  );
  const users = await list<PdUser>(r, "/users", "users");
  const userOf = new Map<string, string | null>();
  const missing: string[] = [];
  for (const u of users) {
    const id = byEmail.get((u.email ?? "").toLowerCase()) ?? null;
    userOf.set(u.id, id);
    if (!id) missing.push(u.email);
  }
  const person = (pdId: string) => userOf.get(pdId) ?? null;
  const nameOf = (pdId: string) =>
    users.find((u) => u.id === pdId)?.email ?? "someone";

  // Schedules, with PagerDuty's own view of the next two weeks, and their
  // overrides, read a few at a time.
  const since = new Date(now).toISOString();
  const until = new Date(now + CHECK_MS).toISOString();
  const allSchedules = await list<{ id: string }>(r, "/schedules", "schedules");
  if (allSchedules.length > 60)
    notes.push(
      `Only the first 60 of ${allSchedules.length} schedules are imported.`,
    );
  const briefs = allSchedules.slice(0, 60);
  const read = await inTurns(briefs, async (brief) => {
    const id = encodeURIComponent(brief.id);
    const { schedule } = await r.get<{ schedule: PdSchedule }>(
      `/schedules/${id}?since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}`,
    );
    const { overrides = [] } = await r.get<{ overrides?: PdOverride[] }>(
      `/schedules/${id}/overrides?since=${encodeURIComponent(since)}&until=${encodeURIComponent(new Date(now + 90 * DAY_MS).toISOString())}`,
    );
    return { schedule, overrides };
  });
  const schedules: PlanSchedule[] = [];
  for (const { schedule: s, overrides: pdOverrides } of read) {
    // The checks below are work for the processor: other requests get a turn.
    await new Promise((done) => setImmediate(done));
    const zone = isTimezone(s.time_zone) ? s.time_zone : "UTC";
    if (zone !== s.time_zone)
      notes.push(
        `Schedule ${s.name}: time zone ${s.time_zone} is not known here, so it is UTC.`,
      );
    const layers: PlanLayer[] = [];
    for (const [i, l] of (s.schedule_layers ?? []).entries()) {
      const label = `Schedule ${s.name}, layer ${l.name || i + 1}`;
      if (l.end && Date.parse(l.end) <= now) continue;
      const turn = turnUnit(l.rotation_turn_length_seconds);
      if (!turn) {
        notes.push(
          `${label}: its turns of ${Math.round(l.rotation_turn_length_seconds / 60)} minutes are not whole hours, days or weeks, so it is left out.`,
        );
        continue;
      }
      const slots = l.users.map(({ user }) => person(user.id));
      for (const { user } of l.users)
        if (!person(user.id))
          notes.push(
            `${label}: ${nameOf(user.id)} is not in the team, so their turns go to the next person.`,
          );
      const members = turnsFor(slots);
      if (!members) {
        notes.push(`${label}: nobody on it is in the team, so it is left out.`);
        continue;
      }
      if (members.length > 20) {
        notes.push(`${label}: it has more than 20 turns, so it is left out.`);
        continue;
      }
      const groups = pdRestrictions(l.restrictions);
      if (groups === "unreadable") {
        notes.push(
          `${label}: its restrictions could not be read, so it is left out.`,
        );
        continue;
      }
      const virtualStart = Date.parse(l.rotation_virtual_start);
      const layerStart = Date.parse(l.start);
      if (Number.isNaN(virtualStart)) continue;
      // Turns are counted from the virtual start; a layer that starts later
      // begins at its first handoff on or after its start, with the person
      // whose turn that is.
      let startsAt = virtualStart;
      let turns = members;
      if (layerStart > virtualStart) {
        const probe: Layer = {
          id: "",
          position: 0,
          name: "",
          unit: turn.unit,
          length: turn.length,
          startsAt: virtualStart,
          endsAt: null,
          members,
          restriction: null,
        };
        let k = turnAt(probe, layerStart, zone);
        if (turnStart(probe, k, zone) < layerStart) k++;
        startsAt = turnStart(probe, k, zone);
        const n = members.length;
        turns = members.map((_, j) => members[(((j + k) % n) + n) % n]);
        if (startsAt > layerStart && startsAt > now)
          notes.push(
            `${label}: it starts at its first handoff, ${new Date(startsAt).toISOString().slice(0, 16).replace("T", " ")} UTC, not ${l.start.slice(0, 16).replace("T", " ")}.`,
          );
      }
      const made = groups === null ? 1 : groups.length;
      if (layers.length + made > 10) {
        notes.push(
          `${label}: a schedule takes 10 rotations, so it is left out.`,
        );
        continue;
      }
      const base = {
        unit: turn.unit,
        length: turn.length,
        startsAt,
        endsAt: l.end ? Date.parse(l.end) : null,
        members: turns,
      };
      const name = fitName(l.name ?? "", `Layer ${i + 1}`);
      if (groups === null) layers.push({ ...base, name, restriction: null });
      else
        groups.forEach((g, n) =>
          layers.push({
            ...base,
            name: groups.length > 1 ? fitName(`${name} ${n + 1}`, name) : name,
            restriction: g,
          }),
        );
    }
    const overrides: PlanSchedule["overrides"] = [];
    for (const o of pdOverrides) {
      const startsAt = Date.parse(o.start);
      const endsAt = Date.parse(o.end);
      if (!(endsAt > now)) continue;
      const id = person(o.user.id);
      if (!id) {
        notes.push(
          `Schedule ${s.name}: an override for ${nameOf(o.user.id)} is left out; they are not in the team.`,
        );
        continue;
      }
      if (endsAt - startsAt > 31 * DAY_MS) {
        notes.push(
          `Schedule ${s.name}: an override longer than a month is left out.`,
        );
        continue;
      }
      overrides.push({ userId: id, startsAt, endsAt });
    }
    // PagerDuty's docs leave which layer wins unsaid: the order that agrees
    // with its own final schedule is kept.
    const entries = s.final_schedule?.rendered_schedule_entries ?? [];
    if (layers.length > 0 && entries.length > 0) {
      const asGiven = disagreements(
        layers,
        overrides,
        entries,
        person,
        zone,
        now,
      );
      const reversed = [...layers].reverse();
      const flipped =
        layers.length > 1
          ? disagreements(reversed, overrides, entries, person, zone, now)
          : asGiven;
      const best = flipped < asGiven ? reversed : layers;
      const off = Math.min(asGiven, flipped);
      if (off > 0)
        notes.push(
          `Schedule ${s.name}: StatOSS differs from PagerDuty for about ${Math.max(1, Math.round((off * CHECK_STEP_MS) / 3_600_000))} hours in the next two weeks. Check it after the import.`,
        );
      layers.splice(0, layers.length, ...best);
    }
    if (layers.length === 0) {
      notes.push(
        `Schedule ${s.name}: nothing in it could be moved, so it is left out.`,
      );
      continue;
    }
    schedules.push({
      ref: s.id,
      name: fitName(s.name, "Schedule"),
      timeZone: zone,
      layers,
      overrides,
    });
  }
  const scheduleRefs = new Set(schedules.map((s) => s.ref));

  // Escalation policies. A level left out passes its wait to the one before,
  // so the levels after it are paged when they were.
  const policies: PlanPolicy[] = [];
  const allPolicies = await list<PdPolicy>(
    r,
    "/escalation_policies",
    "escalation_policies",
  );
  if (allPolicies.length > 60)
    notes.push(
      `Only the first 60 of ${allPolicies.length} escalation policies are imported.`,
    );
  for (const p of allPolicies.slice(0, 60)) {
    const kept: Array<{ wait: number; targets: PlanTarget[]; at: number }> = [];
    for (const [i, rule] of (p.escalation_rules ?? []).entries()) {
      const targets: PlanTarget[] = [];
      for (const t of rule.targets ?? []) {
        if (t.type?.startsWith("schedule")) {
          if (scheduleRefs.has(t.id))
            targets.push({ kind: "schedule", ref: t.id });
          else
            notes.push(
              `Policy ${p.name}, level ${i + 1}: a schedule that was left out is left out here too.`,
            );
        } else if (t.type?.startsWith("user")) {
          const id = person(t.id);
          if (id) targets.push({ kind: "user", id });
          else
            notes.push(
              `Policy ${p.name}, level ${i + 1}: ${nameOf(t.id)} is not in the team.`,
            );
        }
      }
      const wait = rule.escalation_delay_in_minutes ?? 30;
      if (targets.length === 0) {
        if (kept.length > 0) kept[kept.length - 1].wait += wait;
        notes.push(
          `Policy ${p.name}, level ${i + 1}: nobody on it is in the team, so it is left out.`,
        );
        continue;
      }
      kept.push({ wait, targets, at: i + 1 });
    }
    if (kept.length === 0) {
      notes.push(
        `Policy ${p.name}: no level has anyone in the team, so it is left out.`,
      );
      continue;
    }
    if (kept.length > 10)
      notes.push(`Policy ${p.name}: only its first 10 levels are kept.`);
    const levels = kept.slice(0, 10).map((k) => {
      const delay = snapDelay(k.wait, LEVEL_DELAYS);
      if (delay !== k.wait)
        notes.push(
          `Policy ${p.name}, level ${k.at}: waits ${delay} minutes, not ${k.wait}.`,
        );
      return { delayMinutes: delay, targets: k.targets };
    });
    const loops = p.num_loops ?? 0;
    if (loops > MAX_REPEAT)
      notes.push(
        `Policy ${p.name}: repeats ${MAX_REPEAT} times, not ${loops}.`,
      );
    policies.push({
      ref: p.id,
      name: fitName(p.name, "Policy"),
      repeat: Math.min(Math.max(0, loops), MAX_REPEAT),
      levels,
    });
  }
  const policyRefs = new Set(policies.map((p) => p.ref));

  // Services: each Events API integration becomes a source with its key.
  const sources: PlanSource[] = [];
  const typeOf = (i: PdIntegration) => i.type.replace(/_reference$/, "");
  for (const svc of await list<PdService>(
    r,
    "/services?include[]=integrations",
    "services",
  )) {
    if (svc.status === "disabled") {
      notes.push(
        `Service ${svc.name} is turned off in PagerDuty, so it is left out.`,
      );
      continue;
    }
    const readable = (svc.integrations ?? []).filter(
      (i) => READABLE[typeOf(i)],
    );
    for (const i of svc.integrations ?? [])
      if (!READABLE[typeOf(i)])
        notes.push(
          `Service ${svc.name}: ${i.summary || i.name || "an integration"} sends in a format of its own; give that tool a StatOSS source by hand.`,
        );
    const policy = svc.escalation_policy?.id ?? null;
    if (readable.length > 0 && policy && !policyRefs.has(policy))
      notes.push(
        `Service ${svc.name}: its escalation policy did not come across, so its sources page through the page's policy.`,
      );
    for (const i of readable) {
      const api = READABLE[typeOf(i)];
      let key = i.integration_key;
      let vendor = i.vendor?.summary;
      if (!key) {
        const detail = await r.get<{ integration?: PdIntegration }>(
          `/services/${encodeURIComponent(svc.id)}/integrations/${encodeURIComponent(i.id)}`,
        );
        key = detail.integration?.integration_key;
        vendor ??= detail.integration?.vendor?.summary;
      }
      const kept = key ? normalizeSourceKey(key) : null;
      const label = i.summary || i.name || api.api;
      if (!kept)
        notes.push(
          `Service ${svc.name}: ${label} gets a new key; its PagerDuty key is not one StatOSS can take.`,
        );
      if (vendor)
        notes.push(
          `Service ${svc.name}: check that ${vendor} can send to another URL.`,
        );
      sources.push({
        ref: i.id,
        name: fitName(
          readable.length > 1 ? `${svc.name}, ${label}` : svc.name,
          "Service",
        ),
        key: kept,
        via: api.via,
        from: `${svc.name}, ${api.api}`,
        policyRef: policy && policyRefs.has(policy) ? policy : null,
      });
    }
  }

  return {
    provider: "pagerduty",
    people: { matched: users.length - missing.length, missing },
    schedules,
    policies,
    sources,
    notes: [
      ...notes,
      "Overrides more than 90 days ahead are not imported.",
      "Phone, SMS and push contact methods are not imported.",
      "Maintenance windows are not imported.",
    ],
  };
}
