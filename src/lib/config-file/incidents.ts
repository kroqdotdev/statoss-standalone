import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq, like } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db";
import {
  incident,
  incidentMonitor,
  incidentTemplate,
  incidentUpdate,
  monitor,
  type IncidentUpdate,
  type Provisioned,
} from "@/db/schema";
import { notifySubscribers } from "../incident-ops";
import { IMPACTS, INCIDENT_STATUSES } from "../incidents";
import { newId } from "../ids";
import { liveMonitor } from "../monitor-live";
import type { Apply, AppliedPage } from "./apply";
import { freeId, incidentRow } from "./maintenance";
import { dropMark, marksOf, saveMark } from "./marks";
import {
  bareHost,
  describeIssues,
  monitorsFromCheckpoints,
  timestamp,
} from "./schema";
import { ConfigError, readYaml } from "./source";

/**
 * The incidents folder: one incident in each .md or .yaml file, and
 * templates in templates/. A file becomes an incident on its page with the
 * file's name as its id, so old addresses keep working. Its updates are the
 * file's; those posted in the dashboard stay beside them.
 *
 * A file is applied when it is new or has changed, so an incident resolved
 * in the dashboard stays resolved. One that cannot be read keeps what it
 * last said. One that is deleted takes its incident off the page, and the
 * incident is kept, internal, until the file is back.
 */

const INCIDENT_FILE = /\.(md|markdown|ya?ml)$/i;
const HOUR_MS = 60 * 60 * 1000;

const updateSchema = z.object({
  at: timestamp,
  status: z.enum(INCIDENT_STATUSES).default("investigating"),
  body: z.string().min(1),
});

const fileSchema = z.preprocess(
  monitorsFromCheckpoints,
  z.object({
    title: z.string().min(1),
    /** The page's name or host. Optional when there is only one page. */
    site: z.string().min(1).optional(),
    page: z.string().min(1).optional(),
    started: timestamp,
    resolved: timestamp.optional(),
    impact: z.enum(IMPACTS).default("none"),
    /** A name, or a name with the state the incident puts it in. */
    monitors: z
      .array(
        z.union([
          z.string().min(1),
          z.object({ name: z.string().min(1), state: z.enum(IMPACTS) }),
        ]),
      )
      .default([]),
    updates: z.array(updateSchema).default([]),
    postmortem: z.string().optional(),
  }),
);
type IncidentFile = z.output<typeof fileSchema>;

/**
 * Post-mortems are plain text: blank lines separate paragraphs, and a line
 * break inside a paragraph is only the file's wrapping, so it becomes a
 * space. A line that starts with # is a heading.
 */
function joinLines(text: string): string {
  return (
    text
      .trim()
      // A heading is a paragraph of its own, blank line after it or not.
      .replace(/^(#{1,6}[ \t].*)$/gm, "\n$1\n")
      .split(/\n[ \t]*\n/)
      .map((paragraph) => paragraph.replace(/\s*\n\s*/g, " ").trim())
      .filter((paragraph) => paragraph !== "")
      .join("\n\n")
  );
}

/** Reads one file, or throws a ConfigError that names it and the line. */
function readIncident(dir: string, name: string): IncidentFile {
  const text = readFileSync(join(dir, name), "utf8");
  const front = /\.(md|markdown)$/i.test(name)
    ? /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text)
    : null;
  const source = readYaml(front ? front[1] : text, name, front ? 2 : 1);
  const read = fileSchema.safeParse(source.value);
  if (!read.success) throw new ConfigError(describeIssues(source, read.error));
  return {
    ...read.data,
    postmortem: joinLines(read.data.postmortem ?? front?.[2] ?? ""),
  };
}

/** The names of the files in a folder, or null when there is no such folder. */
export function incidentFiles(dir: string): string[] | null {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(
        (f) =>
          !f.isDirectory() &&
          INCIDENT_FILE.test(f.name) &&
          !f.name.startsWith("."),
      )
      .map((f) => f.name)
      .sort();
  } catch {
    return null;
  }
}

/** The page a file names, by its name, its host or its slug. */
function pageOf(
  name: string,
  file: IncidentFile,
  pages: AppliedPage[],
): AppliedPage {
  const given = file.page ?? file.site;
  if (given === undefined) {
    if (pages.length === 1) return pages[0];
    throw new ConfigError(
      `${name}: name the page, since there is more than one`,
    );
  }
  const page = pages.find(
    ({ entry }) =>
      entry.name === given ||
      entry.slug === given ||
      (entry.host !== undefined && bareHost(entry.host) === bareHost(given)),
  );
  if (!page) throw new ConfigError(`${name}: no page is named "${given}"`);
  return page;
}

/** A page's monitors and components by name, those made in the dashboard too. */
function monitorNames(db: Db, page: AppliedPage): Map<string, string> {
  const rows = db
    .select({ id: monitor.id, name: monitor.name })
    .from(monitor)
    .where(and(eq(monitor.pageId, page.page.id), liveMonitor))
    .all();
  return new Map([
    ...rows.map((r) => [r.name, r.id] as const),
    ...page.monitorIds,
  ]);
}

/**
 * Applies the folder. Gives the time the next incident starts, for a file
 * written ahead, or null.
 */
export function applyIncidents(
  ctx: Apply,
  dir: string,
  pages: AppliedPage[],
): number | null {
  // An unmounted folder is not an empty one: nothing is taken off the page.
  const names = incidentFiles(dir);
  if (names === null || pages.length === 0) return null;
  const marks = marksOf(ctx.db, "incident");
  const seen = new Set<string>();
  let wakeAt: number | null = null;
  for (const name of names) {
    const key = name.replace(INCIDENT_FILE, "");
    if (seen.has(key)) {
      ctx.warn(
        `${name}: another file has the same name, so this one is not used`,
      );
      continue;
    }
    seen.add(key);
    try {
      const file = readIncident(dir, name);
      if (file.started > ctx.now)
        wakeAt = Math.min(wakeAt ?? Infinity, file.started);
      else applyIncident(ctx, name, key, file, pages, marks.get(key));
    } catch (err) {
      ctx.warn(problem(name, err));
    }
  }
  for (const [key, mark] of marks)
    if (!seen.has(key) && mark.goneAt === null) hideIncident(ctx, key, mark);
  applyTemplates(ctx, join(dir, "templates"), pages);
  return wakeAt;
}

/** What is wrong with a file. A database that failed is not the file's doing. */
function problem(name: string, err: unknown): string {
  if (err instanceof ConfigError) return err.message;
  if ((err as NodeJS.ErrnoException).syscall)
    return `${name} could not be read: ${(err as Error).message}`;
  throw err;
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url");
}

function applyIncident(
  ctx: Apply,
  name: string,
  key: string,
  file: IncidentFile,
  pages: AppliedPage[],
  mark: Provisioned | undefined,
): void {
  const { db, now } = ctx;
  const page = pageOf(name, file, pages);
  const known = monitorNames(db, page);
  const covers = new Map<string, (typeof IMPACTS)[number]>();
  for (const entry of file.monitors) {
    const monitorName = typeof entry === "string" ? entry : entry.name;
    const id = known.get(monitorName);
    if (id === undefined)
      throw new ConfigError(
        `${name}: "${monitorName}" is not a monitor or component of ${page.entry.name}`,
      );
    // A name without a state is only marked: its row stays with its checks.
    covers.set(id, typeof entry === "string" ? "none" : entry.state);
  }
  const updates = file.updates
    .map((u) => ({ ...u, body: u.body.trim() }))
    .sort((a, b) => a.at - b.at);
  const last = updates.at(-1);
  const resolvedAt =
    file.resolved ??
    updates.findLast((u) => u.status === "resolved")?.at ??
    null;
  const sign = hash([page.page.id, file, [...covers]]);
  if (mark && mark.goneAt === null && mark.detail.sign === sign) return;

  const before = mark && incidentRow(db, mark.itemId);
  // Moved to another page in the file: the id goes with it.
  const id = before?.id ?? freeId(db, page.page, key);
  const values = {
    pageId: page.page.id,
    title: file.title,
    status:
      resolvedAt !== null ? "resolved" : (last?.status ?? "investigating"),
    impact: file.impact,
    startedAt: file.started,
    resolvedAt,
    postmortem: file.postmortem || null,
    internal: false,
    updatedAt: new Date(now),
  };
  if (before) db.update(incident).set(values).where(eq(incident.id, id)).run();
  else
    db.insert(incident)
      .values({
        id,
        kind: "incident",
        ...values,
        createdAt: new Date(file.started),
      })
      .run();
  db.delete(incidentMonitor).where(eq(incidentMonitor.incidentId, id)).run();
  for (const [monitorId, impact] of covers)
    db.insert(incidentMonitor)
      .values({ incidentId: id, monitorId, impact })
      .run();
  const newest = writeUpdates(db, id, updates);
  saveMark(db, "incident", key, id, { sign, newest: last?.at ?? null }, now);

  // Only news is mailed: an old incident filed late, or a corrected word, is not.
  const told = typeof mark?.detail.newest === "number" ? mark.detail.newest : 0;
  if (newest && newest.createdAt > told && newest.createdAt > now - HOUR_MS)
    ctx.later(() => {
      const row = incidentRow(db, id);
      if (row) notifySubscribers(db, page.page, row, newest);
    });
}

const UPDATE_MARK = "file:";

/** Writes the file's updates over those it had; gives the newest. */
function writeUpdates(
  db: Db,
  incidentId: string,
  updates: Array<{ at: number; status: string; body: string }>,
): IncidentUpdate | undefined {
  db.delete(incidentUpdate)
    .where(
      and(
        eq(incidentUpdate.incidentId, incidentId),
        like(incidentUpdate.id, `${UPDATE_MARK}%`),
      ),
    )
    .run();
  const rows = updates.map((u, i) => ({
    id: `${UPDATE_MARK}${incidentId}:${i}`,
    incidentId,
    status: u.status,
    body: u.body,
    createdAt: u.at,
    authorId: null,
  }));
  for (const row of rows) db.insert(incidentUpdate).values(row).run();
  return rows.at(-1);
}

/** Takes the incident of a deleted file off the page. */
function hideIncident(ctx: Apply, key: string, mark: Provisioned): void {
  const row = incidentRow(ctx.db, mark.itemId);
  if (!row) return dropMark(ctx.db, "incident", key);
  ctx.db
    .update(incident)
    .set({
      internal: true,
      status: "resolved",
      resolvedAt: row.resolvedAt ?? ctx.now,
      updatedAt: new Date(ctx.now),
    })
    .where(eq(incident.id, row.id))
    .run();
  saveMark(ctx.db, "incident", key, row.id, mark.detail, ctx.now, ctx.now);
}

// ---------------------------------------------------------------------------
// Templates

/** Each template file, as a template of every page it can be for. */
function applyTemplates(ctx: Apply, dir: string, pages: AppliedPage[]): void {
  const names = incidentFiles(dir);
  if (names === null) return;
  const marks = marksOf(ctx.db, "template");
  const seen = new Set<string>();
  for (const name of names) {
    const label = name.replace(INCIDENT_FILE, "");
    try {
      const file = readIncident(dir, name);
      const named = file.page ?? file.site;
      const on = named ? [pageOf(name, file, pages)] : pages;
      for (const page of on) {
        const key = `${page.page.id}/${label}`;
        seen.add(key);
        applyTemplate(ctx, key, label, file, page, marks.get(key));
      }
    } catch (err) {
      ctx.warn(problem(`templates/${name}`, err));
      for (const key of marks.keys())
        if (key.endsWith(`/${label}`)) seen.add(key);
    }
  }
  for (const [key, mark] of marks) {
    if (seen.has(key)) continue;
    ctx.db
      .delete(incidentTemplate)
      .where(eq(incidentTemplate.id, mark.itemId))
      .run();
    dropMark(ctx.db, "template", key);
  }
}

function applyTemplate(
  ctx: Apply,
  key: string,
  name: string,
  file: IncidentFile,
  page: AppliedPage,
  mark: Provisioned | undefined,
): void {
  const { db, now } = ctx;
  const known = monitorNames(db, page);
  // A template is a starting point: a name this page does not have is left out.
  const monitorIds = file.monitors.flatMap(
    (m) => known.get(typeof m === "string" ? m : m.name) ?? [],
  );
  const first = [...file.updates].sort((a, b) => a.at - b.at)[0];
  const values = {
    pageId: page.page.id,
    name,
    kind: "incident" as const,
    title: file.title,
    status: first?.status ?? "investigating",
    impact: file.impact,
    body: first?.body.trim() ?? "",
    monitorIds: monitorIds.length > 0 ? JSON.stringify(monitorIds) : null,
  };
  const sign = hash(values);
  // Changed or deleted in the dashboard, it stays so until the file changes.
  if (mark?.detail.sign === sign) return;
  const id = mark?.itemId ?? newId();
  db.insert(incidentTemplate)
    .values({ id, ...values, createdAt: new Date(now) })
    .onConflictDoUpdate({ target: incidentTemplate.id, set: values })
    .run();
  saveMark(db, "template", key, id, { sign }, now);
}
