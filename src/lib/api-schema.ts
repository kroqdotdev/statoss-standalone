import { eq } from "drizzle-orm";
import type { Db } from "@/db";
import { app as appTable, type App, type SchemaChange } from "@/db/schema";
import { ApiError, requireWrite, type Caller } from "./api";
import {
  appSchema,
  applyPlan,
  effectsOf,
  planChanges,
  readChanges,
  readDesired,
  desiredChanges,
  DESIRED_CHANGES_MAX,
  schemaChanges,
  SchemaError,
  touchedOf,
  undoChange,
  type Actor,
  type Applied,
  type Plan,
} from "./app-schema";
import { auditKey, callerActor } from "./audit";
import { callerApps } from "./sentry-api";

/**
 * Apps and their schemas in the REST API and the keyed MCP endpoint, so
 * both answer the same.
 */

const iso = (ms: number | null) =>
  ms === null ? null : new Date(ms).toISOString();

/** The apps a key reaches, or a 404 when its team has no errors. */
export function keyApps(db: Db, caller: Caller): App[] {
  return callerApps(db, caller);
}

const noSuchApp = () =>
  new ApiError(404, "No such app for this key.", "not_found");

function findApp(db: Db, caller: Caller, ref: string): App {
  const apps = callerApps(db, caller);
  const found =
    apps.find((a) => a.id === ref) ?? apps.find((a) => a.slug === ref);
  if (!found) throw noSuchApp();
  return found;
}

/** The app an id or slug names among the key's, or a 404. */
export function keyApp(db: Db, caller: Caller, ref: string): App {
  return findApp(db, caller, ref);
}

/** keyApp for a change: a read key is refused first, as on every write route. */
export function writableApp(db: Db, caller: Caller, ref: string): App {
  requireWrite(caller);
  return findApp(db, caller, ref);
}

/** A SchemaError as the API answers it; anything else as thrown. */
function schemaCall<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof SchemaError)
      throw new ApiError(
        err.status,
        err.message,
        err.status === 400 ? "bad_request" : err.code,
      );
    throw err;
  }
}

function actorOf(caller: Caller, via: "api" | "mcp"): Actor {
  return { ...callerActor(caller), via };
}

// Resources

export function appResource(a: App) {
  return {
    id: a.id,
    name: a.name,
    slug: a.slug,
    num: a.num,
    platform: a.platform,
    pageId: a.pageId,
    projectId: a.projectId,
    errorsShare: a.errorsShare,
    repository: a.repository,
    createdAt: new Date(a.createdAt).toISOString(),
  };
}

/** An app's schema as it stands, built-in levels included. */
export function schemaResource(db: Db, a: App) {
  const s = appSchema(db, a);
  return {
    app: appResource(a),
    version: s.version,
    levels: s.levels.map((l) => ({
      key: l.key,
      label: l.label,
      color: l.color,
      severity: l.severity,
      like: l.like,
      kept: l.kept,
      builtIn: l.builtIn,
      mergedInto: l.mergedInto,
      firstSeen: iso(l.firstSeen),
      lastSeen: iso(l.lastSeen),
    })),
    categories: s.categories.map((c) => ({
      key: c.key,
      label: c.label,
      color: c.color,
      position: c.position,
      hidden: c.hidden,
      owner: c.owner ? { id: c.owner.id, email: c.owner.email } : null,
      kept: c.kept,
      mergedInto: c.mergedInto,
      firstSeen: iso(c.firstSeen),
      lastSeen: iso(c.lastSeen),
    })),
    fields: s.fields.map((f) => ({
      key: f.key,
      label: f.label,
      type: f.type,
      unit: f.unit,
      filterable: f.filterable,
      kept: f.kept,
      builtIn: f.builtIn,
      mergedInto: f.mergedInto,
      position: f.position,
      firstSeen: iso(f.firstSeen),
      lastSeen: iso(f.lastSeen),
    })),
    rules: s.rules.map((r) => ({
      id: r.id,
      position: r.position,
      subject: r.subject,
      tagKey: r.tagKey,
      match: r.match,
      value: r.value,
      level: r.level,
      category: r.category,
    })),
  };
}

export function planResource(p: Plan) {
  return {
    handle: p.handle,
    expiresAt: new Date(p.expiresAt).toISOString(),
    version: p.version,
    summary: p.summary,
    effects: p.effects,
    warnings: p.warnings,
    confirm: p.confirm,
  };
}

export function changeResource(c: SchemaChange) {
  return {
    id: c.id,
    at: new Date(c.at).toISOString(),
    actor: c.actor,
    via: c.via,
    summary: c.summary,
    undoOf: c.undoOf,
  };
}

/** A change in the history: what it did, and when it was undone. */
export function historyResource(c: SchemaChange) {
  return {
    ...changeResource(c),
    undoneAt: iso(c.undoneAt),
    effects: effectsOf(touchedOf(c)),
  };
}

// Plan, apply, undo

/**
 * Checks changes without making them; the plan's handle is the key's
 * alone. Takes a list of changes, or a whole schema as code declares it
 * (`desired`, with `prune` to remove what it leaves out), from which the
 * server works out the changes. A schema that changes nothing answers
 * with no handle.
 */
export function planSchema(
  db: Db,
  caller: Caller,
  a: App,
  body: { changes?: unknown; desired?: unknown; prune?: unknown },
  now: number,
) {
  return schemaCall(() => {
    if (body.desired !== undefined && body.changes !== undefined)
      throw new SchemaError("Send changes or desired, not both.");
    if (body.desired === undefined)
      return planResource(
        planChanges(db, a, readChanges(body.changes), caller.key.id, now),
      );
    if (body.prune !== undefined && typeof body.prune !== "boolean")
      throw new SchemaError("prune must be true or false.");
    const { changes, notes } = desiredChanges(
      db,
      a,
      readDesired(body.desired),
      body.prune === true,
    );
    if (changes.length === 0)
      return {
        handle: null,
        expiresAt: null,
        version: a.schemaVersion,
        summary: "No change",
        effects: [],
        warnings: notes,
        confirm: false,
        changes: [],
      };
    if (changes.length > DESIRED_CHANGES_MAX)
      throw new SchemaError(
        `That schema makes ${changes.length} changes; at most ${DESIRED_CHANGES_MAX} at a time.`,
      );
    const plan = planResource(planChanges(db, a, changes, caller.key.id, now));
    return { ...plan, warnings: [...notes, ...plan.warnings], changes };
  });
}

/**
 * What apply and undo answer. A change to the rules is not read into the
 * app's issues here: the scheduler's errors tick (rereadChanged) does it
 * within seconds, so the answer does not wait on ClickHouse.
 */
function answer(
  db: Db,
  caller: Caller,
  request: Request | null,
  a: App,
  done: Applied,
  action: "schema.changed" | "schema.undone",
) {
  auditKey(
    caller,
    request,
    action,
    { type: "app", id: a.id, label: a.name },
    done.change.summary,
  );
  const after = db.select().from(appTable).where(eq(appTable.id, a.id)).get();
  return {
    change: changeResource(done.change),
    effects: done.effects,
    schema: schemaResource(db, after ?? a),
  };
}

/** Applies a plan by its handle: the schema after, and what changed. */
export function applySchema(
  db: Db,
  caller: Caller,
  request: Request | null,
  a: App,
  handle: unknown,
  via: "api" | "mcp",
  now: number,
) {
  const done = schemaCall(() =>
    applyPlan(db, a, handle, caller.key.id, actorOf(caller, via), now),
  );
  return answer(db, caller, request, a, done, "schema.changed");
}

/** Undoes an applied change, if nothing it touched changed since. */
export function undoSchema(
  db: Db,
  caller: Caller,
  request: Request | null,
  a: App,
  changeId: string,
  via: "api" | "mcp",
  now: number,
) {
  const done = schemaCall(() =>
    undoChange(db, a, changeId, actorOf(caller, via), now),
  );
  return answer(db, caller, request, a, done, "schema.undone");
}

/** The history's `limit`: a whole number from 1 to 100, 20 when left out; anything else a 400, as in the other lists. */
function historyLimit(value: unknown): number {
  if (value === undefined || value === null || value === "") return 20;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 100)
    throw new ApiError(
      400,
      "limit is a whole number from 1 to 100.",
      "bad_request",
    );
  return n;
}

/**
 * An app's changes, newest first. `limit` from a query string or a tool's
 * argument, 1 to 100; 20 when left out.
 */
export function schemaHistory(db: Db, a: App, limit: unknown) {
  return schemaChanges(db, a.id, historyLimit(limit)).map(historyResource);
}
