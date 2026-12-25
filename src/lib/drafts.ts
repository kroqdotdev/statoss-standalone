import type Database from "better-sqlite3";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { draftUse, type Monitor } from "@/db/schema";
import { deploysBetween } from "./deploys";
import { env } from "./env";
import { complete } from "./openrouter";
import { formatDuration, joinPlaces } from "./format";
import {
  IMPACT_HINTS,
  IMPACT_LABELS,
  STATUS_LABELS,
  type IncidentView,
} from "./incidents";
import { locationLabel } from "./locations";
import { failureRuns, windowSummary } from "./queries";

/**
 * Drafts of incident updates and post-mortems, written from what the checks
 * recorded. A draft lands in the owner's text box and nowhere else: posting
 * it is the same button as before.
 */

export type DraftKind = "update" | "postmortem";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** Drafts one account can ask for in a UTC day. */
export const DRAFTS_PER_DAY = 20;

export function draftsEnabled(): boolean {
  return env.drafts !== undefined;
}

/** "2026-09-21 14:02 UTC" */
function stamp(ts: number): string {
  return `${new Date(ts).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * What a monitor checks, without what could be a secret: a URL loses its
 * query string and any credentials, and headers and bodies are never sent.
 */
export function publicTarget(monitor: Pick<Monitor, "type" | "url">): string {
  if (monitor.type !== "http") return monitor.url;
  try {
    const url = new URL(monitor.url);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return monitor.url;
  }
}

/** Words that hold a secret, whatever surrounds them. */
const SECRETS: RegExp[] = [
  /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{8,}/g,
  /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b(api[_-]?key|token|secret|password|passwd)\s*[=:]\s*\S+/gi,
];

/**
 * Free text on its way to the model, with what could be a secret taken out:
 * addresses lose their query string and any login, known key shapes and
 * long tokens become [hidden]. A commit hash, being hex, stays.
 */
export function redactText(text: string): string {
  let out = text.replace(/\bhttps?:\/\/[^\s"'<>()]+/gi, (found) => {
    try {
      const url = new URL(found);
      return `${url.protocol}//${url.host}${url.pathname}`;
    } catch {
      return found;
    }
  });
  for (const pattern of SECRETS)
    out = out.replace(pattern, (match, label: string) =>
      /^(Bearer|Basic|Token)$/i.test(label ?? "")
        ? `${label} [hidden]`
        : /^(api[_-]?key|token|secret|password|passwd)$/i.test(label ?? "")
          ? `${label}=[hidden]`
          : "[hidden]",
    );
  // Long runs of letters and digits mixed, as keys are; hex alone is a hash.
  return out.replace(/\b[A-Za-z0-9_-]{32,}\b/g, (word) =>
    /^[0-9a-f]+$/i.test(word) || !/\d/.test(word) || !/[A-Za-z]/.test(word)
      ? word
      : "[hidden]",
  );
}

/** What a draft was written from, by count, for the owner to see. */
export interface DraftEvidence {
  text: string;
  monitors: number;
  failedRuns: number;
  deploys: number;
  updates: number;
}

/**
 * Everything the checks know about an incident, as plain lines: the
 * incident itself, each monitor's failed runs and response times before
 * and during, the deploys just before it began, and the updates so far.
 */
export function incidentFacts(
  db: Db,
  sqlite: Database.Database,
  page: { id: string; name: string },
  view: IncidentView,
  monitors: Monitor[],
  now: number,
): string {
  return incidentEvidence(db, sqlite, page, view, monitors, now).text;
}

/** incidentFacts, with how many monitors, runs, deploys and updates it holds. */
export function incidentEvidence(
  db: Db,
  sqlite: Database.Database,
  page: { id: string; name: string },
  view: IncidentView,
  monitors: Monitor[],
  now: number,
): DraftEvidence {
  let failedRuns = 0;
  const end = view.resolvedAt ?? now;
  const lines: string[] = [
    `Service: ${page.name}`,
    `Incident title: ${view.title}`,
    `Impact: ${IMPACT_LABELS[view.impact]}. ${IMPACT_HINTS[view.impact]}`,
    `Status: ${STATUS_LABELS[view.status as keyof typeof STATUS_LABELS] ?? view.status}`,
    `Started: ${stamp(view.startedAt)}`,
    view.resolvedAt === null
      ? `Still open, ${formatDuration(now - view.startedAt)} so far. Now: ${stamp(now)}`
      : `Resolved: ${stamp(view.resolvedAt)}, after ${formatDuration(view.resolvedAt - view.startedAt)}`,
    view.auto
      ? "Opened automatically when a monitor went down."
      : "Opened by the owner.",
  ];
  const named = new Set(view.monitors.map((m) => m.id));
  const covered = monitors.filter(
    (m) => m.type !== "component" && (named.size === 0 || named.has(m.id)),
  );
  const components = monitors.filter(
    (m) => m.type === "component" && named.has(m.id),
  );
  if (components.length > 0)
    lines.push(
      `Components named, no checks: ${components.map((m) => m.name).join(", ")}`,
    );
  // A failure two checks before the incident opened belongs to it.
  const since = view.startedAt - 30 * MINUTE_MS;
  for (const m of covered) {
    lines.push("", `Monitor: ${m.name} (${m.type}, ${publicTarget(m)})`);
    // Newest first from the query: the latest dozen, then told in order.
    const runs = failureRuns(sqlite, m.id, since, end + 1)
      .slice(0, 12)
      .reverse();
    if (runs.length === 0) lines.push("  No failed checks in this period.");
    failedRuns += runs.length;
    for (const run of runs) {
      const seen =
        run.locations.length > 0
          ? ` Seen from ${joinPlaces(run.locations.map(locationLabel))}.`
          : "";
      const errors =
        run.errors.length > 0
          ? ` Errors: ${run.errors.map(redactText).join("; ")}.`
          : "";
      lines.push(
        `  Failed from ${stamp(run.startTs)} ${
          run.recoveredTs === null
            ? "and has not passed since"
            : `until a check passed at ${stamp(run.recoveredTs)}`
        }: ${run.checks} failed checks, ${run.timeouts} of them timeouts.${errors}${seen}`,
      );
    }
    const before = windowSummary(
      sqlite,
      m.id,
      view.startedAt - HOUR_MS - 30 * MINUTE_MS,
      since,
      m.slowThresholdMs,
    );
    const during = windowSummary(
      sqlite,
      m.id,
      since,
      end + 1,
      m.slowThresholdMs,
    );
    if (before.latencyMs !== null)
      lines.push(
        `  Mean response time in the hour before: ${before.latencyMs} ms.`,
      );
    if (during.latencyMs !== null)
      lines.push(
        `  During: ${during.total} checks, ${during.total - during.up} failed, ${during.slow} slow, mean response time of the ones that passed ${during.latencyMs} ms.`,
      );
    if (view.resolvedAt !== null) {
      const after = windowSummary(
        sqlite,
        m.id,
        end + 1,
        end + HOUR_MS,
        m.slowThresholdMs,
      );
      if (after.total > 0)
        lines.push(
          `  In the hour after: ${after.total} checks, ${after.total - after.up} failed.`,
        );
    }
  }
  const deploys = deploysBetween(
    db,
    page.id,
    view.startedAt - 2 * HOUR_MS,
    end,
  );
  if (deploys.length > 0) {
    lines.push("", "Deploys recorded around it:");
    for (const d of deploys)
      lines.push(
        `  ${d.version} at ${stamp(d.ts)}${d.note ? ` (${redactText(d.note)})` : ""}`,
      );
  }
  const updates = [...view.updates].reverse();
  if (updates.length > 0) {
    lines.push("", "Updates posted so far, oldest first:");
    for (const u of updates)
      lines.push(`  ${stamp(u.createdAt)} [${u.status}] ${redactText(u.body)}`);
  }
  return {
    text: lines.join("\n"),
    monitors: covered.length,
    failedRuns,
    deploys: deploys.length,
    updates: updates.length,
  };
}

/** "14:02 UTC" */
function clock(ts: number): string {
  return `${new Date(ts).toISOString().slice(11, 16)} UTC`;
}

/** "API", "API and Checkout", "API, Checkout and Search". */
function names(list: string[]): string {
  if (list.length <= 1) return list[0] ?? "";
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}

/**
 * A draft written without the model, from the incident's own times and
 * monitors, for when the model cannot be reached: plain, with the parts
 * only the owner knows left in square brackets.
 */
export function plainDraft(
  kind: DraftKind,
  view: IncidentView,
  now: number,
): string {
  const named = view.monitors.map((m) => m.name);
  const what = named.length > 0 ? names(named) : view.title;
  const plural = named.length > 1;
  const failing =
    view.impact === "major"
      ? "down"
      : view.impact === "none"
        ? "affected"
        : "degraded";
  const span =
    view.resolvedAt === null
      ? `${formatDuration(now - view.startedAt)} so far`
      : formatDuration(view.resolvedAt - view.startedAt);
  const line =
    view.resolvedAt === null
      ? `${what} ${plural ? "have" : "has"} been ${failing} since ${clock(view.startedAt)}, ${span}. [What customers see, and what we are doing.]`
      : `${what} ${plural ? "were" : "was"} ${failing} from ${clock(view.startedAt)} to ${clock(view.resolvedAt)}, ${span}. Service is back. [Cause, once known.]`;
  if (kind === "update") return line;
  const timeline = [
    `${clock(view.startedAt)} The incident began.`,
    ...[...view.updates]
      .reverse()
      .map((u) => `${clock(u.createdAt)} ${u.body.split(/(?<=\.)\s/)[0]}`),
    ...(view.resolvedAt === null
      ? []
      : [`${clock(view.resolvedAt)} Service was back.`]),
  ];
  return [
    "Summary",
    "",
    line,
    "",
    "Timeline",
    "",
    ...timeline,
    "",
    "Impact",
    "",
    `${what}, ${span}.`,
    "",
    "Cause",
    "",
    "[Cause]",
    "",
    "What we are changing",
    "",
    "[Changes]",
  ].join("\n");
}

const VOICE = `You write for the status page of a software service, on behalf of the team that runs it. The readers are its customers.

Write from the facts you are given and nothing else. The facts come from automated checks: what failed, when, with which error, from which locations, and when it passed again. They do not say why. Never state or guess a cause, a fix or a promise the facts do not contain; where the owner has to supply one, leave a placeholder in square brackets, such as [cause, once known].

Plain sentences. First person plural. Times in UTC. No greeting, no sign-off, no apology formula, no reassurance, no marketing words, no exclamation marks, no em dashes. Plain text only: no markdown, no bullet characters, no headings with symbols. Do not mention monitors, checks or probers by their internal names unless that is the name of the affected service; customers know the service, not the monitoring.

Reply with the text alone, ready to paste.`;

const TASKS: Record<DraftKind, string> = {
  update: `Write the next update for this incident: two to four sentences. Say what is affected and since when, what customers see (errors, timeouts, slow responses), and the current state. If the incident is resolved, say when service returned and how long it lasted. Do not repeat an update that was already posted; move on from it.`,
  postmortem: `Write a post-mortem for this incident, for customers. Use these five parts, each opened by its name on a line of its own followed by a blank line: Summary, Timeline, Impact, Cause, What we are changing. The timeline is one line per event, each starting with its UTC time, taken from the failed runs, the deploys and the posted updates. Impact states the duration and what customers saw. Cause and What we are changing hold what the posted updates say about them; where they say nothing, the part is a placeholder in square brackets and nothing else, with no remark about what is missing. Copy every figure exactly as the facts give it. Under 300 words.`,
};

/** The request body, apart from the key: what is asked, of which model. */
export function draftRequest(
  kind: DraftKind,
  facts: string,
  model: string,
): Record<string, unknown> {
  return {
    model,
    max_tokens: 4000,
    temperature: 0.3,
    // Only providers that do not train on what they are sent.
    provider: { data_collection: "deny" },
    messages: [
      { role: "system", content: VOICE },
      { role: "user", content: `${TASKS[kind]}\n\nThe facts:\n\n${facts}` },
    ],
  };
}

/** Counts a draft against the account's day. False when the day is used up. */
export function takeDraftSlot(db: Db, userId: string, now: number): boolean {
  const day = utcDay(now);
  db.delete(draftUse)
    .where(
      and(eq(draftUse.userId, userId), lt(draftUse.day, utcDay(now - DAY_MS))),
    )
    .run();
  const taken = db
    .insert(draftUse)
    .values({ userId, day, count: 1 })
    .onConflictDoUpdate({
      target: [draftUse.userId, draftUse.day],
      set: { count: sql`${draftUse.count} + 1` },
      setWhere: sql`${draftUse.count} < ${DRAFTS_PER_DAY}`,
    })
    .run();
  return taken.changes > 0;
}

/** Gives a slot back: a draft that never came must not cost one. */
export function returnDraftSlot(db: Db, userId: string, now: number): void {
  db.update(draftUse)
    .set({ count: sql`${draftUse.count} - 1` })
    .where(
      and(
        eq(draftUse.userId, userId),
        eq(draftUse.day, utcDay(now)),
        gt(draftUse.count, 0),
      ),
    )
    .run();
}

function utcDay(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

export type DraftResult =
  { text: string } | { error: string; unreachable?: boolean };

/** What the dashboard is handed: the draft, and how it came about. */
export type DraftReply =
  | {
      text: string;
      at: number;
      /** Written without the model, which could not be reached. */
      plain: boolean;
      from: Omit<DraftEvidence, "text">;
      facts: string;
    }
  | { error: string };

/** Asks the model for the draft. Every failure comes back as a sentence. */
export async function writeDraft(
  kind: DraftKind,
  facts: string,
  fetchFn: typeof fetch = fetch,
): Promise<DraftResult> {
  const config = env.drafts;
  if (!config) return { error: "Drafts are not set up on this server." };
  // Drafts are written by OpenRouter's chat completions, whichever model is set.
  const result = await complete(
    config.apiKey,
    draftRequest(kind, facts, config.model),
    { timeoutMs: 90_000, fetchFn },
  );
  if (!result.ok) {
    if (result.why === "unreachable") {
      console.error("[drafts] request failed", result.detail);
      return {
        error: "The drafting service could not be reached.",
        unreachable: true,
      };
    }
    if (result.why === "busy")
      return {
        error: "The drafting service is busy. Try again in a minute.",
        unreachable: true,
      };
    if (result.why === "refused") {
      console.error(
        `[drafts] the key was refused or is out of credit: ${result.detail}`,
      );
      return { error: "Drafts are not set up on this server." };
    }
    console.error(`[drafts] API error ${result.detail}`);
    return { error: "The draft could not be written.", unreachable: true };
  }
  const text = result.content
    .trim()
    // The voice asks for none, and the page's own copy has none either.
    .replaceAll(" \u2014 ", ", ")
    .replaceAll("\u2014", ", ");
  if (text === "") return { error: "No draft came back for this incident." };
  return { text };
}
