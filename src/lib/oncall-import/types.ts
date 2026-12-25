import type { Restriction } from "../schedules";

/**
 * What an import would make, in StatOSS's terms, read from PagerDuty or
 * Opsgenie. People are matched to the team by email before this is built,
 * so members and targets are user ids; schedules are named by the other
 * tool's id (`ref`) until they exist here.
 */

export type Provider = "pagerduty" | "opsgenie";

export interface PlanLayer {
  name: string;
  unit: "hour" | "day" | "week";
  length: number;
  startsAt: number;
  endsAt: number | null;
  members: string[];
  restriction: Restriction | null;
}

export interface PlanSchedule {
  ref: string;
  name: string;
  timeZone: string;
  /** Lowest priority first, as StatOSS stacks them. */
  layers: PlanLayer[];
  overrides: Array<{ userId: string; startsAt: number; endsAt: number }>;
}

export type PlanTarget =
  { kind: "user"; id: string } | { kind: "schedule"; ref: string };

export interface PlanPolicy {
  ref: string;
  name: string;
  repeat: number;
  levels: Array<{ delayMinutes: number; targets: PlanTarget[] }>;
}

/** How a sender reaches StatOSS: which API it speaks. */
export type SourceVia = "pagerduty" | "pagerduty-v1" | "opsgenie";

export interface PlanSource {
  /** The other tool's id for it: an integration's. */
  ref: string;
  name: string;
  /** The key its senders already use, kept; null for a new one. */
  key: string | null;
  via: SourceVia;
  /** Where it came from, for the checklist: "Payments, Events API v2". */
  from: string;
  /** The policy that pages for it, by the other tool's id. */
  policyRef: string | null;
}

export interface ImportPlan {
  provider: Provider;
  people: { matched: number; missing: string[] };
  schedules: PlanSchedule[];
  policies: PlanPolicy[];
  sources: PlanSource[];
  /** What is left out or changed on the way, one plain sentence each. */
  notes: string[];
}

/** A failure the person can act on: the key, the region, a rate limit. */
export class ImportError extends Error {}

/** The delays a level can wait, as escalation.ts has them. */
export function snapDelay(minutes: number, allowed: readonly number[]): number {
  return allowed.reduce((best, d) =>
    Math.abs(d - minutes) < Math.abs(best - minutes) ? d : best,
  );
}

/**
 * A rotation's turns as StatOSS members. Someone not in the team gives
 * their turn to the next person in the list who is, and repeats stay, so
 * the cycle keeps its length and everyone else's turns stay where they
 * were. Null when nobody in it is in the team.
 */
export function turnsFor(slots: Array<string | null>): string[] | null {
  if (!slots.some((s) => s !== null)) return null;
  return slots.map((s, i) => {
    if (s !== null) return s;
    for (let j = 1; j < slots.length; j++) {
      const next = slots[(i + j) % slots.length];
      if (next !== null) return next;
    }
    return "";
  });
}

/** A name cut to fit: StatOSS keeps 80 characters. */
export function fitName(name: string, fallback: string): string {
  const n = name.trim() || fallback;
  return n.length <= 80 ? n : `${n.slice(0, 79)}…`;
}
