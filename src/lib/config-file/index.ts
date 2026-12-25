import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { getDrizzle, getSqlite, type Db } from "@/db";
import { bumpDataVersion } from "../data-version";
import { env } from "../env";
import { importLegacy, settleDbPath } from "../legacy";
import { applyOwner, readyAdmin, wantedAdmin } from "./account";
import { applyPages, type Apply, type AppliedPage } from "./apply";
import { applyAssets, assetPaths } from "./assets";
import { applyIncidents, incidentFiles } from "./incidents";
import { endFinishedSeries } from "./maintenance";
import { marksOf, putMarks, takeMarks } from "./marks";
import { checkConfig, type FileConfig } from "./schema";
import { applyServer } from "./server";
import {
  ConfigError,
  expandEnv,
  findConfigPath,
  incidentsDir,
  readYaml,
} from "./source";

/**
 * config.yaml and the incidents folder, applied to the database when the
 * server starts and when one of the files changes. A server without them
 * is set up in the dashboard alone; one with them may use both.
 *
 * A file with a mistake is reported, with its line, and changes nothing:
 * the server keeps running on what the last good one said.
 */

const POLL_MS = 3_000;
const HOUR_MS = 60 * 60 * 1000;
/** How long to wait after a failure that is not the file's, such as a full disk. */
const RETRY_MS = 60_000;

export interface ConfigFileStatus {
  path: string;
  /** When it was last applied; null while no version of it could be. */
  appliedAt: number | null;
  /** Why the file as it is now is not applied, a line for each mistake. */
  error: string | null;
  warnings: string[];
}

interface Watch {
  status: ConfigFileStatus | null;
  config: FileConfig | null;
  /** The files as they were when last looked at, and when last applied. */
  seen: string;
  applied: string;
  /** When to apply again without a change: an incident starts, or a retry. */
  wakeAt: number | null;
  busy: boolean;
  timer?: NodeJS.Timeout;
}

// On globalThis: the routes load their own copy of this module.
const globals = globalThis as { __statossConfigFile?: Watch };

function watch(): Watch {
  return (globals.__statossConfigFile ??= {
    status: null,
    config: null,
    seen: "",
    applied: "",
    wakeAt: null,
    busy: false,
  });
}

/** What the server's settings page says about the file; null without one. */
export function configFileStatus(): ConfigFileStatus | null {
  return watch().status;
}

/** Reads and checks a file, or throws a ConfigError. */
export function loadConfig(path: string): {
  config: FileConfig;
  warnings: string[];
} {
  let text: string;
  try {
    text = readFileSync(/* turbopackIgnore: true */ path, "utf8");
  } catch (err) {
    throw new ConfigError(
      `${path} could not be read: ${(err as NodeJS.ErrnoException).code ?? String(err)}`,
    );
  }
  return checkConfig(readYaml(expandEnv(text), "config.yaml"));
}

/**
 * Applies a checked configuration in one transaction. Exported for the
 * Uptime Kuma importer and the tests; the server goes through
 * applyConfigAtStart.
 */
export async function applyConfig(
  { db, sqlite }: { db: Db; sqlite: Database.Database },
  config: FileConfig | null,
  options: {
    /** The file, which logos and the incidents folder are found from. */
    path?: string;
    incidents?: string;
    now?: number;
    warn?: (message: string) => void;
    /**
     * An import: what it makes is the dashboard's from then on, beside
     * everything that is there, config.yaml's pages included.
     */
    once?: boolean;
  } = {},
): Promise<{ pages: AppliedPage[]; wakeAt: number | null }> {
  const now = options.now ?? Date.now();
  const warn = options.warn ?? (() => {});
  const jobs: Array<() => void | Promise<void>> = [];
  const admin = options.once
    ? null
    : await readyAdmin(db, wantedAdmin(config?.admin));
  if (config) applyServer(config, warn);
  const done = db.transaction(() => {
    const held = options.once ? takeMarks(db) : null;
    const hasPages = (config?.pages.length ?? 0) > 0;
    const teamId = applyOwner(db, admin, hasPages, now, warn);
    if (config === null || teamId === undefined)
      return { pages: [], wakeAt: null };
    const ctx: Apply = {
      db,
      sqlite,
      teamId,
      now,
      warn,
      later: (job) => jobs.push(job),
    };
    const pages = applyPages(ctx, config);
    for (const page of pages)
      if (options.path) applyAssets(ctx, page, options.path);
    const wakeAt = options.incidents
      ? applyIncidents(ctx, options.incidents, pages)
      : null;
    if (held) putMarks(db, held);
    return { pages, wakeAt };
  });
  bumpDataVersion();
  for (const job of jobs) await job();
  return done;
}

function stamp(path: string): string {
  try {
    const s = statSync(/* turbopackIgnore: true */ path);
    return `${path}:${s.size}:${s.mtimeMs}:${s.ino}`;
  } catch {
    return `${path}:-`;
  }
}

/** Changes when any of the files does. */
function filesNow(path: string, config: FileConfig | null): string {
  const dir = incidentsDir(path);
  const folder = (d: string) => (incidentFiles(d) ?? []).map((f) => join(d, f));
  return [
    path,
    ...folder(dir),
    ...folder(join(dir, "templates")),
    ...(config?.pages ?? []).flatMap((p) => assetPaths(p, path)),
  ]
    .map(stamp)
    .join("\n");
}

function log(message: string): void {
  console.log(`[config] ${message}`);
}

function complain(message: string): void {
  for (const line of message.split("\n")) console.warn(`[config] ${line}`);
}

/** Applies the files as they are now. Never throws. */
async function applyFiles(path: string | null): Promise<void> {
  const state = watch();
  const db = getDrizzle();
  const now = Date.now();
  state.wakeAt = null;
  if (path !== null && !existsSync(/* turbopackIgnore: true */ path)) {
    // Not the same as an empty file: a folder that is not mounted yet
    // must not take the pages away.
    if (marksOf(db, "page").size > 0)
      complain(`${path} is not there; what it made is kept as it is`);
    path = null;
  }
  const status = (state.status = path
    ? {
        path,
        appliedAt: state.status?.appliedAt ?? null,
        error: null as string | null,
        warnings: [] as string[],
      }
    : null);
  const warn = (message: string) => {
    status?.warnings.push(message);
    complain(message);
  };
  try {
    const read = path === null ? null : loadConfig(path);
    read?.warnings.forEach(warn);
    const { pages, wakeAt } = await applyConfig(
      { db, sqlite: getSqlite() },
      read?.config ?? null,
      path === null
        ? { now, warn }
        : { path, incidents: incidentsDir(path), now, warn },
    );
    state.config = read?.config ?? state.config;
    state.wakeAt = wakeAt;
    if (!status) return;
    status.appliedAt = now;
    const monitors = pages.reduce((sum, p) => sum + p.monitorIds.size, 0);
    log(
      `applied ${path}: ${pages.length} ${pages.length === 1 ? "page" : "pages"}, ${monitors} ${monitors === 1 ? "monitor" : "monitors"}`,
    );
  } catch (err) {
    const known = err instanceof ConfigError;
    const message = err instanceof Error ? err.message : String(err);
    if (status) status.error = message;
    complain(message);
    complain("nothing was changed; the last good configuration stays in place");
    // A mistake in the file waits for the file; anything else may pass.
    if (!known) state.wakeAt = now + RETRY_MS;
  }
}

/** Applies the files, and notes what they were like, to see the next change. */
async function applyAndNote(found: string | null, path: string): Promise<void> {
  const state = watch();
  const before = filesNow(path, null);
  await applyFiles(found);
  const files = filesNow(path, state.config);
  // One that changed in the meantime is applied again at the next look.
  state.seen = files;
  state.applied = filesNow(path, null) === before ? files : "";
  try {
    importLegacy(getDrizzle(), getSqlite(), Date.now());
  } catch (err) {
    console.error(
      "[legacy] the history was not brought over; the next start tries again",
      err,
    );
  }
}

/** Looks whether a file has changed, and applies them when one has. */
async function look(path: string): Promise<void> {
  const state = watch();
  if (state.busy) return;
  state.busy = true;
  try {
    const files = filesNow(path, state.config);
    // Applied once it has stayed the same for a look, so that a file
    // still being written is not read halfway.
    const settled = files === state.seen;
    state.seen = files;
    const due = state.wakeAt !== null && state.wakeAt <= Date.now();
    if (!due && (!settled || files === state.applied)) return;
    await applyAndNote(path, path);
  } catch (err) {
    console.error("[config] looking for changes failed", err);
  } finally {
    state.busy = false;
  }
}

/**
 * Called once when the server starts, before the scheduler: settles which
 * database file to use, applies config.yaml and the incidents folder,
 * brings over the history of a standalone release from before the
 * dashboard, and goes on watching the files.
 */
export async function applyConfigAtStart(): Promise<void> {
  if (env.readOnly) return;
  settleDbPath();
  const found = findConfigPath();
  // settings.ts reads the same file.
  if (found !== null) process.env.CONFIG_PATH ??= found;
  const path = found ?? "./config.yaml";
  await applyAndNote(found, path);
  const state = watch();
  clearInterval(state.timer);
  let seriesAt = 0;
  state.timer = setInterval(() => {
    void look(path);
    if (Date.now() - seriesAt < HOUR_MS) return;
    seriesAt = Date.now();
    try {
      endFinishedSeries(getDrizzle(), seriesAt);
    } catch (err) {
      console.error("[config] ending repeating maintenance failed", err);
    }
  }, POLL_MS);
  state.timer.unref();
}
