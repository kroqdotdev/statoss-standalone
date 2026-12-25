import type { Values } from "./args.ts";
import { appFor, connect, type Io } from "./context.ts";
import { CliError } from "./errors.ts";
import type { Client } from "./http.ts";
import { jsonLine, printable } from "./logs.ts";

/**
 * statoss issues: list, read, change and comment on issues through the
 * REST API's /api/v1/issues, so a person or an
 * agent can work through them from a shell.
 */

/** An issue as the API answers it; only what the CLI prints is named. */
export interface Issue {
  id: string;
  shortId: string;
  app: { id: string; name: string; slug: string };
  title: string;
  culprit: string;
  status: string;
  substatus: string | null;
  priority: string;
  level: { key: string; label: string };
  category: { key: string; label: string } | null;
  assignee: { id: string; name: string; email: string } | null;
  firstSeen: string | null;
  lastSeen: string | null;
  firstRelease: string | null;
  lastRelease: string | null;
  timesSeen: number;
  counts: { events: number; users: number } | null;
  resolveInNextRelease: { after: string | null; since: string | null } | null;
  url: string;
}

interface Frame {
  file: string;
  function: string | null;
  line: number | null;
  column: number | null;
  inApp: boolean;
}

interface IssueDetail extends Issue {
  latestEvent: {
    exception: { type: string; value: string } | null;
    message: string | null;
    frames: Frame[];
  } | null;
  activity: Array<{
    at: string | null;
    kind: string;
    by: string | null;
    body: string;
  }>;
  eventsError: string | null;
}

export const TABS = [
  "unresolved",
  "review",
  "regressed",
  "archived",
  "resolved",
  "all",
];
export const SORTS = ["last", "first", "events", "users"];
/** What the issues list takes as a range. */
export const RANGES = ["1h", "24h", "7d", "14d", "30d", "90d"];
export const STATUSES = ["unresolved", "resolved", "archived"];
export const PRIORITIES = ["high", "medium", "low"];
export const LIMIT_DEFAULT = 25;
export const LIMIT_MAX = 1000;
/** The most one page asks for, and the most issues one change takes. */
const PAGE = 100;
/** Frames a stack trace shows at most, the newest. */
const FRAMES_SHOWN = 15;
/** Activity lines `get` shows at most, the newest. */
const ACTIVITY_SHOWN = 10;

function oneOf(
  name: string,
  raw: string | undefined,
  values: string[],
): string | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (!values.includes(v))
    throw new CliError(`--${name} is one of ${values.join(", ")}; not ${raw}.`);
  return v;
}

function limitOf(raw: string | undefined): number {
  if (raw === undefined) return LIMIT_DEFAULT;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 1 || n > LIMIT_MAX)
    throw new CliError(
      `--limit is a whole number from 1 to ${LIMIT_MAX}; not ${raw}.`,
    );
  return n;
}

/**
 * Text from the server as part of one line: printable, with line breaks
 * shown as \n and tabs as spaces, so a title or comment cannot make a row
 * of its own.
 */
export function oneLine(text: unknown): string {
  return printable(text).replace(/\n/g, "\\n").replace(/\t/g, " ");
}

/** A count from the server, as digits. */
function count(n: unknown): string {
  return String(Number.isFinite(Number(n)) ? Number(n) : 0);
}

/** To the minute: 2026-10-08T09:41Z. */
function minute(time: string | null): string {
  return time ? oneLine(time).replace(/:\d\d(\.\d+)?Z$/, "Z") : "-";
}

function issuesOf(page: unknown): Issue[] {
  const issues = (page as { issues?: unknown } | null)?.issues;
  if (!Array.isArray(issues))
    throw new CliError("StatOSS answered without a list of issues.");
  return issues.filter((i): i is Issue => typeof i === "object" && i !== null);
}

/** Its status as one word, or the wait for a release. */
function statusOf(it: Issue): string {
  if (it.resolveInNextRelease) return "next-release";
  if (it.status === "unresolved" && it.substatus === "regressed")
    return "regressed";
  return oneLine(it.status);
}

/** Issues as rows: short id, status, priority, events, last seen, title. */
export function formatIssues(issues: Issue[]): string[] {
  const idWidth = Math.max(0, ...issues.map((i) => oneLine(i.shortId).length));
  return issues.map((it) => {
    const events = count(it.counts?.events ?? it.timesSeen);
    return [
      oneLine(it.shortId).padEnd(idWidth),
      statusOf(it).padEnd(12),
      oneLine(it.priority).padEnd(6),
      events.padStart(7),
      minute(it.lastSeen),
      oneLine(it.title),
    ].join("  ");
  });
}

function print(io: Io, issues: Issue[], values: Values): void {
  if (values.json) for (const it of issues) io.out(jsonLine(it));
  else for (const row of formatIssues(issues)) io.out(row);
}

/** --app as an issue change's hold: only when given, as a short id names its app. */
function held(values: Values): { appId?: string } {
  const app = values.app?.trim();
  return app ? { appId: app } : {};
}

const path = (ref: string) => `/api/v1/issues/${encodeURIComponent(ref)}`;

/**
 * statoss issues list: the issues a tab, a sort and a search find, as the
 * dashboard lists them, following the API's cursor until --limit.
 */
export async function issuesList(
  query: string | undefined,
  values: Values,
  io: Io,
): Promise<number> {
  const limit = limitOf(values.limit);
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  const tab = oneOf("tab", values.tab, TABS);
  if (tab) params.set("tab", tab);
  const sort = oneOf("sort", values.sort, SORTS);
  if (sort) params.set("sort", sort);
  const range = oneOf("since", values.since, RANGES);
  if (range) params.set("range", range);
  const { app } = await appFor(values, io, false);
  if (app) params.set("apps", app);
  const env = values.env?.trim();
  if (env) params.set("environment", env);
  const client = connect(values, io, "any");
  let printed = 0;
  let cursor: string | null = null;
  do {
    params.set("limit", String(Math.min(PAGE, limit - printed)));
    if (cursor) params.set("cursor", cursor);
    const page: { issues: Issue[]; cursor: string | null; total?: number } =
      await client.request("GET", `/api/v1/issues?${params}`, {
        idempotent: true,
      });
    const issues = issuesOf(page).slice(0, limit - printed);
    print(io, issues, values);
    printed += issues.length;
    cursor =
      issues.length > 0 && typeof page.cursor === "string" ? page.cursor : null;
  } while (cursor && printed < limit);
  if (printed === 0 && !values.json) io.err("No issues found.");
  return 0;
}

/** A frame as a stack trace line: at function (file:line:column). */
function frameLine(f: Frame): string {
  const where = [f.file, f.line, f.column]
    .filter((x) => x !== null && x !== undefined && x !== "")
    .join(":");
  const fn = f.function ? `${oneLine(f.function)} ` : "";
  return `  at ${fn}(${oneLine(where)})${f.inApp ? "" : " [lib]"}`;
}

/** One issue as the terminal shows it. */
export function formatIssue(it: IssueDetail, range: string): string[] {
  const out: string[] = [`${oneLine(it.shortId)}  ${oneLine(it.title)}`];
  const status = [statusOf(it), `priority ${oneLine(it.priority)}`];
  if (it.assignee)
    status.push(
      `assigned to ${oneLine(it.assignee.name || it.assignee.email)}`,
    );
  if (it.resolveInNextRelease)
    status.push(
      `resolves in the release after ${oneLine(it.resolveInNextRelease.after ?? "none yet")}`,
    );
  out.push(`Status    ${status.join(", ")}`);
  out.push(
    `Level     ${oneLine(it.level.label)}${it.category ? `, ${oneLine(it.category.label)}` : ""}`,
  );
  out.push(
    `Seen      ${
      it.counts
        ? `${count(it.counts.events)} events, ${count(it.counts.users)} users in ${range}`
        : `${count(it.timesSeen)} times`
    }; first ${minute(it.firstSeen)}, last ${minute(it.lastSeen)}`,
  );
  if (it.firstRelease || it.lastRelease)
    out.push(
      `Releases  first ${oneLine(it.firstRelease ?? "-")}, last ${oneLine(it.lastRelease ?? "-")}`,
    );
  if (it.culprit) out.push(`Culprit   ${oneLine(it.culprit)}`);
  out.push(`Link      ${oneLine(it.url)}`);
  const e = it.latestEvent;
  if (e) {
    out.push("");
    out.push(
      e.exception
        ? `${oneLine(e.exception.type)}: ${oneLine(e.exception.value)}`
        : oneLine(e.message ?? it.title),
    );
    const frames = [...(e.frames ?? [])].reverse();
    for (const f of frames.slice(0, FRAMES_SHOWN)) out.push(frameLine(f));
    if (frames.length > FRAMES_SHOWN)
      out.push(`  ... ${frames.length - FRAMES_SHOWN} more`);
  } else if (it.eventsError) {
    out.push("", oneLine(it.eventsError));
  }
  const activity = (it.activity ?? []).slice(0, ACTIVITY_SHOWN);
  if (activity.length > 0) {
    out.push("", "Activity");
    for (const a of activity)
      out.push(
        `  ${minute(a.at)}  ${oneLine(a.by ?? "StatOSS")}  ${oneLine(a.kind)}${a.body ? `: ${oneLine(a.body)}` : ""}`,
      );
  }
  return out;
}

/** statoss issues get: one issue with its latest event and activity. */
export async function issuesGet(
  ref: string,
  values: Values,
  io: Io,
): Promise<number> {
  const params = new URLSearchParams();
  const range = oneOf("since", values.since, RANGES);
  if (range) params.set("range", range);
  const env = values.env?.trim();
  if (env) params.set("environment", env);
  const app = values.app?.trim();
  if (app) params.set("appId", app);
  const client = connect(values, io, "any");
  const qs = params.size > 0 ? `?${params}` : "";
  const it: IssueDetail = await client.request("GET", `${path(ref)}${qs}`, {
    idempotent: true,
  });
  if (values.json) io.out(jsonLine(it));
  else for (const line of formatIssue(it, range ?? "14d")) io.out(line);
  return 0;
}

/** The change an issues command asks for, as PATCH /issues takes it. */
export function changeOf(
  command: "resolve" | "reopen" | "archive" | "update",
  values: Values,
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (command === "resolve") {
    if (values["next-release"]) body.resolveInNextRelease = true;
    else body.status = "resolved";
    return body;
  }
  if (command === "reopen") return { status: "unresolved" };
  if (command === "archive") {
    body.status = "archived";
    if (values.until !== undefined) body.until = values.until.trim();
    return body;
  }
  const status = oneOf("status", values.status, STATUSES);
  if (status) body.status = status;
  if (values.until !== undefined) body.until = values.until.trim();
  if (values["next-release"]) body.resolveInNextRelease = true;
  const priority = oneOf("priority", values.priority, PRIORITIES);
  if (priority) body.priority = priority;
  if (values.assign !== undefined && values.unassign)
    throw new CliError("Pass --assign or --unassign, not both.");
  if (values.assign !== undefined) {
    const who = values.assign.trim();
    if (!who) throw new CliError("--assign takes a team member's email or id.");
    body.assignee = who;
  }
  if (values.unassign) body.assignee = null;
  if (values.reviewed) body.reviewed = true;
  if (Object.keys(body).length === 0)
    throw new CliError(
      "Nothing to change: pass --status, --next-release, --priority, --assign, --unassign or --reviewed.",
    );
  return body;
}

/**
 * Sends a change for some issues, 100 at a time, printing each request's
 * issues as it answers. A request that fails says how many were changed
 * by the ones before it.
 */
async function change(
  client: Client,
  refs: string[],
  body: Record<string, unknown>,
  values: Values,
  io: Io,
): Promise<void> {
  let changed = 0;
  for (let i = 0; i < refs.length; i += PAGE) {
    let page: { issues: Issue[] };
    try {
      page = await client.request("PATCH", "/api/v1/issues", {
        json: { issueIds: refs.slice(i, i + PAGE), ...held(values), ...body },
      });
    } catch (err) {
      if (changed === 0 || !(err instanceof CliError)) throw err;
      throw new CliError(
        `${err.message} The ${changed} issues above were changed; the ${refs.length - i} after them were not.`,
        err.exitCode,
        err.status,
      );
    }
    const issues = issuesOf(page);
    print(io, issues, values);
    changed += issues.length;
  }
}

/**
 * statoss issues resolve, reopen, archive and update: one change to the
 * issues named, 100 to a request; each request changes all of its issues
 * or none, and its issues are printed as it answers.
 */
export async function issuesChange(
  command: "resolve" | "reopen" | "archive" | "update",
  refs: string[],
  values: Values,
  io: Io,
): Promise<number> {
  const body = changeOf(command, values);
  const wanted = [...new Set(refs.map((r) => r.trim()).filter((r) => r))];
  if (wanted.length === 0) throw new CliError("Name at least one issue.");
  const client = connect(values, io, "write");
  await change(client, wanted, body, values, io);
  return 0;
}

/** statoss issues comment: adds a comment to an issue's activity. */
export async function issuesComment(
  ref: string,
  text: string | undefined,
  values: Values,
  io: Io,
): Promise<number> {
  const body = (text ?? "").trim();
  if (!body) throw new CliError("statoss issues comment needs <text>.");
  const client = connect(values, io, "write");
  const made: { id: string | null; at: string; by: string; body: string } =
    await client.request("POST", `${path(ref)}/comments`, {
      json: { body, ...held(values) },
    });
  if (values.json) io.out(jsonLine(made));
  else io.out(`Commented on ${oneLine(ref)}.`);
  return 0;
}
