import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type { Db } from "@/db";
import {
  app,
  appRelease,
  artifactBundle,
  issue,
  type App,
  type AppRelease,
} from "@/db/schema";
import { ApiError, authenticate, requireWrite, type Caller } from "./api";
import { teamApps } from "./apps";
import type { ChClient } from "./clickhouse";
import { recordDeploy } from "./deploys";
import { env } from "./env";
import { newId } from "./ids";
import { ensureRelease, VERSION_MAX } from "./releases";
import {
  bundleMaps,
  mapRows,
  SourceMapError,
  type BundleMap,
} from "./source-maps";
import { readZip, ZipError } from "./zip";

/**
 * The part of Sentry's API that sentry-cli needs to upload source maps and
 * record releases and deploys. The key
 * is a StatOSS API key; `--org` is ignored, as the key names the team, and
 * `--project` is an app's slug. Errors answer as Sentry's do, {detail}.
 */

/** sentry-cli's chunks, before gzip. */
export const CHUNK_SIZE = 8 * 1024 * 1024;
/**
 * One chunk a request: Next's proxy reads a request body up to 10 MB
 * (proxyClientMaxBodySize) and passes on no more, so a request must stay
 * under it.
 */
export const CHUNKS_PER_REQUEST = 1;
/** One upload request, as sentry-cli is told: a chunk and its form around it. */
export const REQUEST_MAX = 9 * 1024 * 1024;
/** A whole bundle, zipped. */
export const BUNDLE_MAX = 64 * 1024 * 1024;
/** What a bundle's source maps may unpack to; its minified files are never unpacked. */
export const UNPACKED_MAX = 192 * 1024 * 1024;
/** Chunks one team may have waiting for their bundle. */
export const TEAM_CHUNKS_MAX = 256 * 1024 * 1024;
/** And every team's together, so many teams cannot fill the disk between them. */
export const CHUNKS_MAX = 5 * 1024 * 1024 * 1024;
/**
 * Bytes of source maps one team may have stored on the errors box, over
 * all its apps and as unpacked there (errors.source_files). The same on
 * every plan for now. Maps expire after 90 days.
 */
export const TEAM_SOURCE_FILES_MAX = 1024 * 1024 * 1024;
/** Bundles one team may store in a day, zipped. */
export const TEAM_BYTES_PER_DAY = 512 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60_000;
/** Chunks no bundle used are removed after this. */
export const CHUNK_TTL_MS = 60 * 60_000;
/** Rows written to ClickHouse in one insert, by bytes of content. */
const INSERT_BYTES = 8 * 1024 * 1024;

const SHA1 = /^[0-9a-f]{40}$/;

/** A Sentry-style error answer; `headers` are the ones it carries besides the usual, such as Retry-After. */
export function sentryError(
  status: number,
  detail: string,
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    { detail },
    { status, headers: { "cache-control": "no-store", ...headers } },
  );
}

export function sentryJson(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

/** Turns a thrown ApiError into Sentry's {detail}; anything else is a 500. */
export function handleSentry(
  fn: () => Promise<Response> | Response,
): Promise<Response> {
  return Promise.resolve()
    .then(fn)
    .catch((err: unknown) => {
      if (err instanceof ApiError)
        return sentryError(err.status, err.message, err.headers);
      console.error("[sentry-api] unhandled", err);
      return sentryError(500, "Something went wrong on our side.");
    });
}

/** The caller: a StatOSS key of a team with errors, with write access when asked. */
export function sentryCaller(request: Request, write: boolean): Caller {
  const caller = authenticate(request);
  if (write) requireWrite(caller);
  return caller;
}

/**
 * The caller's apps a key reaches: all of the team's, or those on the
 * key's page. An OAuth token held to one app reaches that one.
 */
export function callerApps(db: Db, caller: Caller): App[] {
  const only = caller.oauth?.appId ?? null;
  return teamApps(db, caller.userId).filter(
    (a) =>
      (caller.key.pageId === null || a.pageId === caller.key.pageId) &&
      (only === null || a.id === only),
  );
}

/** The app a project slug names, or a thrown 404. */
export function callerApp(db: Db, caller: Caller, slug: string): App {
  const found = callerApps(db, caller).find((a) => a.slug === slug);
  if (!found)
    throw new ApiError(
      404,
      `No app with the slug ${slug.slice(0, 80)} for this key.`,
      "not_found",
    );
  return found;
}

/** Where a team's chunks wait for their bundle. */
export function chunkDir(teamId: string): string {
  return join(
    dirname(env.dbPath),
    "upload-chunks",
    teamId.replace(/[^\w-]/g, ""),
  );
}

/** The upload options sentry-cli asks for first. */
export function chunkOptions(uploadUrl: string) {
  return {
    url: uploadUrl,
    chunkSize: CHUNK_SIZE,
    chunksPerRequest: CHUNKS_PER_REQUEST,
    maxFileSize: BUNDLE_MAX,
    maxRequestSize: REQUEST_MAX,
    concurrency: 1,
    hashAlgorithm: "sha1",
    compression: ["gzip"],
    accept: ["artifact_bundles", "release_files", "sources"],
  };
}

/** Removes a team's chunks older than CHUNK_TTL_MS; the bytes left. */
function sweep(dir: string, now: number): number {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  let left = 0;
  for (const name of names) {
    const path = join(dir, name);
    try {
      const st = statSync(path);
      if (now - st.mtimeMs > CHUNK_TTL_MS) rmSync(path);
      else left += st.size;
    } catch {
      // Gone already.
    }
  }
  return left;
}

/** Bytes of chunks waiting in every team's folder. */
function waitingAll(): number {
  const root = dirname(chunkDir("x"));
  let teams: string[];
  try {
    teams = readdirSync(root);
  } catch {
    return 0;
  }
  let bytes = 0;
  for (const team of teams)
    try {
      for (const name of readdirSync(join(root, team)))
        try {
          bytes += statSync(join(root, team, name)).size;
        } catch {
          // Gone already.
        }
    } catch {
      // Not a folder, or gone.
    }
  return bytes;
}

const swept = globalThis as { __statossChunksSwept?: number };

/**
 * Sweeps every team's chunks, at most once a minute, so a team that never
 * uploads again leaves nothing behind for long.
 */
function sweepAll(now: number): void {
  if (now - (swept.__statossChunksSwept ?? 0) < 60_000) return;
  swept.__statossChunksSwept = now;
  const root = dirname(chunkDir("x"));
  let teams: string[];
  try {
    teams = readdirSync(root);
  } catch {
    return;
  }
  for (const team of teams) sweep(join(root, team), now);
}

/**
 * Keeps uploaded chunks, each named by the sha1 of its bytes before gzip,
 * which must match. A team's waiting chunks stay under TEAM_CHUNKS_MAX and
 * all teams' together under CHUNKS_MAX. Returns how many were kept.
 */
export function keepChunks(
  teamId: string,
  files: Array<{ name: string; data: Buffer }>,
  now: number,
): number {
  const dir = chunkDir(teamId);
  mkdirSync(dir, { recursive: true });
  sweepAll(now);
  let waiting = sweep(dir, now);
  let everyone = waitingAll();
  let kept = 0;
  for (const f of files) {
    if (!SHA1.test(f.name))
      throw new ApiError(400, "A chunk is named by its sha1.", "bad_chunk");
    let raw: Buffer;
    try {
      raw =
        f.data[0] === 0x1f && f.data[1] === 0x8b
          ? gunzipSync(f.data, { maxOutputLength: CHUNK_SIZE })
          : f.data;
    } catch {
      throw new ApiError(400, "A chunk did not unpack.", "bad_chunk");
    }
    if (raw.length > CHUNK_SIZE)
      throw new ApiError(400, "A chunk is too large.", "bad_chunk");
    if (createHash("sha1").update(raw).digest("hex") !== f.name)
      throw new ApiError(400, "A chunk's sha1 does not match.", "bad_chunk");
    if (waiting + raw.length > TEAM_CHUNKS_MAX)
      throw new ApiError(
        429,
        `A team may have ${TEAM_CHUNKS_MAX / 1024 / 1024} MB of chunks waiting for their bundle. Try again in an hour.`,
        "too_many_chunks",
      );
    if (everyone + raw.length > CHUNKS_MAX)
      throw new ApiError(
        429,
        "Uploads are waiting for their bundles on every side right now. Try again in an hour.",
        "too_many_chunks",
      );
    writeFileSync(join(dir, f.name), raw);
    waiting += raw.length;
    everyone += raw.length;
    kept++;
  }
  return kept;
}

export interface AssembleInput {
  checksum: string;
  chunks: string[];
  projects: string[];
  version?: string | null;
  dist?: string | null;
}

export type AssembleAnswer =
  | { state: "not_found"; missingChunks: string[] }
  | { state: "ok"; missingChunks: [] }
  | { state: "error"; detail: string; missingChunks: [] };

/** The assemble call's body, or a thrown 400. */
export function assembleInput(body: Record<string, unknown>): AssembleInput {
  const checksum = String(body.checksum ?? "").toLowerCase();
  const chunks = Array.isArray(body.chunks)
    ? body.chunks.map((c) => String(c).toLowerCase())
    : [];
  const projects = Array.isArray(body.projects)
    ? body.projects.map((p) => String(p))
    : [];
  if (
    !SHA1.test(checksum) ||
    chunks.length === 0 ||
    chunks.some((c) => !SHA1.test(c))
  )
    throw new ApiError(
      400,
      "Send the bundle's sha1 and its chunks' sha1s.",
      "bad_request",
    );
  if (chunks.length * CHUNK_SIZE > BUNDLE_MAX + CHUNK_SIZE)
    throw new ApiError(400, "The bundle is too large.", "bad_request");
  if (projects.length === 0 || projects.length > 20)
    throw new ApiError(400, "Name the app with --project.", "bad_request");
  const text = (v: unknown) =>
    typeof v === "string" && v.trim() ? v.trim().slice(0, VERSION_MAX) : null;
  return {
    checksum,
    chunks,
    projects,
    version: text(body.version),
    dist: text(body.dist),
  };
}

/** Bytes of source map content the team's apps have on the errors box. */
export async function storedSourceBytes(
  db: Db,
  ch: ChClient,
  teamId: string,
): Promise<number> {
  const nums = teamApps(db, teamId).map((a) => a.num);
  if (nums.length === 0) return 0;
  // The materialized size column: the content is not read.
  const [row] = await ch.query<{ b: string }>(
    `SELECT sum(size) AS b FROM errors.source_files
     WHERE app_num IN {apps:Array(UInt32)}`,
    { apps: nums },
  );
  return Number(row?.b ?? 0);
}

/**
 * Puts a bundle together from its chunks and stores its source maps for
 * the apps it names: ClickHouse gets the maps, SQLite a row per app to
 * list. Answers not_found with the chunks still missing, until all are in.
 */
export async function assemble(
  db: Db,
  ch: ChClient,
  caller: Caller,
  input: AssembleInput,
  now: number,
): Promise<AssembleAnswer> {
  const apps = input.projects.map((slug) => callerApp(db, caller, slug));
  // A bundle already stored is not stored again.
  const known = db
    .select({ appId: artifactBundle.appId })
    .from(artifactBundle)
    .where(
      and(
        eq(artifactBundle.checksum, input.checksum),
        inArray(
          artifactBundle.appId,
          apps.map((a) => a.id),
        ),
      ),
    )
    .all()
    .map((r) => r.appId);
  if (known.length === apps.length) return { state: "ok", missingChunks: [] };
  const dir = chunkDir(caller.userId);
  const missing = input.chunks.filter((c) => {
    try {
      statSync(join(dir, c));
      return false;
    } catch {
      return true;
    }
  });
  if (missing.length > 0)
    return { state: "not_found", missingChunks: [...new Set(missing)] };
  const zip = Buffer.concat(
    input.chunks.map((c) => readFileSync(join(dir, c))),
  );
  if (zip.length > BUNDLE_MAX)
    return {
      state: "error",
      detail: "The bundle is too large.",
      missingChunks: [],
    };
  if (createHash("sha1").update(zip).digest("hex") !== input.checksum)
    return {
      state: "error",
      detail: "The bundle's sha1 does not match its chunks.",
      missingChunks: [],
    };
  // The team's uploads in a day are bounded, as its waiting chunks are.
  const since = now - DAY_MS;
  const today = db
    .select({ bytes: sql<number>`coalesce(sum(${artifactBundle.size}), 0)` })
    .from(artifactBundle)
    .innerJoin(app, eq(app.id, artifactBundle.appId))
    .where(
      and(eq(app.teamId, caller.userId), gte(artifactBundle.createdAt, since)),
    )
    .get();
  if (Number(today?.bytes ?? 0) + zip.length > TEAM_BYTES_PER_DAY)
    return {
      state: "error",
      detail: `A team uploads up to ${TEAM_BYTES_PER_DAY / 1024 / 1024} MB of bundles a day.`,
      missingChunks: [],
    };
  let maps: BundleMap[];
  try {
    maps = bundleMaps(readZip(zip));
  } catch (err) {
    if (err instanceof ZipError || err instanceof SourceMapError)
      return { state: "error", detail: err.message, missingChunks: [] };
    throw err;
  }
  const unpacked = maps.reduce((n, m) => n + m.size, 0);
  if (unpacked > UNPACKED_MAX)
    return {
      state: "error",
      detail: "The bundle's source maps unpack too large.",
      missingChunks: [],
    };
  // One map at a time, to every app the upload names, so only one map is
  // unpacked and parsed at once, with a breath for other requests between.
  const targets = apps.filter((x) => !known.includes(x.id));
  // What the team has stored, over all its apps, and what this adds: the
  // maps unpacked, once for each app. Maps an app uploaded again and the
  // older copy not yet merged away count twice for a while.
  const stored = await storedSourceBytes(db, ch, caller.userId);
  if (stored + unpacked * targets.length > TEAM_SOURCE_FILES_MAX)
    return {
      state: "error",
      detail: `A team may store ${TEAM_SOURCE_FILES_MAX / 1024 / 1024} MB of source maps. This team has ${Math.round(stored / 1024 / 1024)} MB; maps are removed after 90 days.`,
      missingChunks: [],
    };
  const ids = new Set<string>();
  let storedMaps = 0;
  let batch: object[] = [];
  let bytes = 0;
  for (const m of maps) {
    let flat;
    try {
      flat = m.load();
    } catch (err) {
      if (err instanceof ZipError) continue;
      throw err;
    }
    // A map too large for intake to read is not stored at all.
    const rows = flat ? mapRows(m.url, flat) : [];
    if (rows.length === 0) continue;
    storedMaps++;
    ids.add(m.debugId);
    for (const a of targets)
      for (const row of rows) {
        batch.push({
          app_num: a.num,
          debug_id: m.debugId,
          kind: row.kind,
          name: row.name,
          content: row.content,
        });
        bytes += row.content.length;
        if (bytes >= INSERT_BYTES) {
          await ch.insert("errors.source_files", batch);
          batch = [];
          bytes = 0;
        }
      }
    await new Promise((done) => setImmediate(done));
  }
  await ch.insert("errors.source_files", batch);
  for (const a of targets) {
    db.insert(artifactBundle)
      .values({
        id: newId(),
        appId: a.id,
        checksum: input.checksum,
        release: input.version ?? null,
        dist: input.dist ?? null,
        maps: storedMaps,
        debugIds: JSON.stringify([...ids]),
        size: zip.length,
        createdAt: now,
      })
      .onConflictDoNothing()
      .run();
    if (input.version) ensureRelease(db, a.id, input.version, now);
  }
  for (const c of new Set(input.chunks))
    try {
      rmSync(join(dir, c));
    } catch {
      // Another bundle used it.
    }
  return { state: "ok", missingChunks: [] };
}

/** The issues a release brought, which sentry-cli reads as newGroups. */
function newGroupsOf(db: Db, r: AppRelease): number {
  return db
    .select({ id: issue.id })
    .from(issue)
    .where(and(eq(issue.appId, r.appId), eq(issue.firstRelease, r.version)))
    .all().length;
}

/** A release as sentry-cli reads it back. */
export function releaseJson(
  db: Db,
  r: AppRelease,
  a: Pick<App, "slug" | "name">,
  newGroups: number = newGroupsOf(db, r),
) {
  const iso = (ms: number | null) =>
    ms === null ? null : new Date(ms).toISOString();
  return {
    version: r.version,
    shortVersion: r.version,
    ref: null,
    url: null,
    dateCreated: new Date(r.createdAt).toISOString(),
    dateReleased: iso(r.releasedAt),
    dateStarted: null,
    lastEvent: iso(r.lastSeen),
    firstEvent: iso(r.firstSeen),
    newGroups,
    projects: [{ slug: a.slug, name: a.name }],
  };
}

/** The apps a body's `projects` names (sentry-cli 3), or null when it names none. */
export function projectsOf(body: Record<string, unknown>): string[] | null {
  return Array.isArray(body.projects) && body.projects.length > 0
    ? body.projects.map(String).slice(0, 20)
    : null;
}

/**
 * The caller's releases of a version, with their apps, of the named apps
 * only when some are named; empty when none.
 */
export function callerReleases(
  db: Db,
  caller: Caller,
  version: string,
  projects: string[] | null = null,
): Array<{ release: AppRelease; app: App }> {
  const apps = callerApps(db, caller).filter(
    (a) => projects === null || projects.includes(a.slug),
  );
  if (apps.length === 0) return [];
  return db
    .select({ release: appRelease, app })
    .from(appRelease)
    .innerJoin(app, eq(app.id, appRelease.appId))
    .where(
      and(
        eq(appRelease.version, version.slice(0, VERSION_MAX)),
        inArray(
          appRelease.appId,
          apps.map((a) => a.id),
        ),
      ),
    )
    .all();
}

/** The most releases one list answers; sentry-cli reads one page. */
export const RELEASES_LISTED = 100;

/**
 * What GET /api/0/ answers (sentry-cli info): the API's version and what
 * the key may do. A key belongs to a team, not a person, so no user.
 */
export function authInfo(caller: Caller) {
  return {
    version: "0",
    auth: {
      scopes: caller.write
        ? ["org:read", "project:read", "project:releases"]
        : ["org:read", "project:read"],
    },
  };
}

/** An app's releases, newest first (sentry-cli releases list with a project). */
export function listReleases(db: Db, caller: Caller, slug: string) {
  const a = callerApp(db, caller, slug);
  const rows = db
    .select()
    .from(appRelease)
    .where(eq(appRelease.appId, a.id))
    .orderBy(desc(appRelease.createdAt), desc(appRelease.id))
    .limit(RELEASES_LISTED)
    .all();
  const groups = new Map<string, number>();
  if (rows.length > 0) {
    const counted = db
      .select({ release: issue.firstRelease, n: sql<number>`count(*)` })
      .from(issue)
      .where(
        and(
          eq(issue.appId, a.id),
          inArray(
            issue.firstRelease,
            rows.map((r) => r.version),
          ),
        ),
      )
      .groupBy(issue.firstRelease)
      .all();
    for (const g of counted) groups.set(g.release, g.n);
  }
  return rows.map((r) => releaseJson(db, r, a, groups.get(r.version) ?? 0));
}

/**
 * One release of the caller's, with every app of the caller's that has it
 * (sentry-cli releases info); of the named apps only when some are named.
 */
export function releaseDetail(
  db: Db,
  caller: Caller,
  version: string,
  projects: string[] | null = null,
) {
  const found = callerReleases(db, caller, version, projects);
  if (found.length === 0)
    throw new ApiError(
      404,
      `No release ${version.slice(0, 80)} for this key.`,
      "not_found",
    );
  const all = found.map((f) => releaseJson(db, f.release, f.app));
  return {
    ...all[0],
    newGroups: all.reduce((n, r) => n + r.newGroups, 0),
    projects: all.flatMap((r) => r.projects),
  };
}

function timeOf(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** Finalizes the caller's releases of a version: sentry-cli releases finalize. */
export function finalizeReleases(
  db: Db,
  caller: Caller,
  version: string,
  body: Record<string, unknown>,
  now: number,
  /** The app the path names (sentry-cli 2 with a project set). */
  projects: string[] | null = null,
) {
  const found = callerReleases(
    db,
    caller,
    version,
    projects ?? projectsOf(body),
  );
  if (found.length === 0)
    throw new ApiError(
      404,
      `No release ${version.slice(0, 80)} for this key.`,
      "not_found",
    );
  const at = Math.min(timeOf(body.dateReleased) ?? now, now);
  for (const f of found)
    db.update(appRelease)
      .set({ releasedAt: at })
      .where(eq(appRelease.id, f.release.id))
      .run();
  const first = found[0];
  return releaseJson(db, { ...first.release, releasedAt: at }, first.app);
}

/**
 * A deploy of a release: a deploy marker on the page of each of the
 * caller's apps with that release (sentry-cli deploys new).
 */
export function deployRelease(
  db: Db,
  caller: Caller,
  version: string,
  body: Record<string, unknown>,
  now: number,
) {
  const environment =
    typeof body.environment === "string" ? body.environment.trim() : "";
  if (!environment)
    throw new ApiError(
      400,
      "Name the deploy's environment with -e.",
      "bad_request",
    );
  const found = callerReleases(db, caller, version, projectsOf(body));
  if (found.length === 0)
    throw new ApiError(
      404,
      `No release ${version.slice(0, 80)} for this key.`,
      "not_found",
    );
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const url = typeof body.url === "string" ? body.url.trim() : "";
  const finished = timeOf(body.dateFinished) ?? now;
  let id: string | null = null;
  let problem: string | null = null;
  // One marker a page, however many of its apps have the release.
  const pages = new Set(
    found.flatMap((f) => (f.app.pageId ? [f.app.pageId] : [])),
  );
  for (const pageId of pages) {
    const made = recordDeploy(
      db,
      pageId,
      {
        version: version.slice(0, 80),
        url: url || null,
        note: [environment, name].filter(Boolean).join(", ").slice(0, 500),
        ts: Math.min(finished, now),
      },
      now,
    );
    if ("deploy" in made) id ??= made.deploy.id;
    else problem ??= made.error;
  }
  if (id === null && problem !== null)
    throw new ApiError(400, problem, "bad_request");
  return {
    id: id ?? newId(),
    environment,
    name: name || null,
    url: url || null,
    dateStarted: typeof body.dateStarted === "string" ? body.dateStarted : null,
    dateFinished: new Date(finished).toISOString(),
  };
}
