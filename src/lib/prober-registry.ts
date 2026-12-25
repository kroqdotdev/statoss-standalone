import { eq } from "drizzle-orm";
import type { Db } from "@/db";
import { prober, type Prober, type ProberSource } from "@/db/schema";
import { env } from "./env";
import {
  FLY_PLACES,
  forgetPlace,
  overridePlace,
  registerPlace,
  registerRegion,
  setHomeRegion,
  type Region,
} from "./regions";

/*
 * The probers this server knows, kept in the `prober` table so that a
 * prober that is offline keeps its label and region, and so the region of
 * every reading is known from the first tick after a start. A prober says
 * who it is when it polls (its name, PROBER_REGION, PROBER_LABEL, and on
 * Fly.io its region code); the dashboard can rename it or move it; and
 * LOCATION_LABELS, LOCATION_REGIONS and config.yaml beat both.
 *
 * What a prober says counts when it first polls and when it says something
 * new while this server runs. After a restart of this server its first
 * poll is taken as nothing new, so a name or region set on the Probers
 * screen stays.
 */

/** How often a polling prober's last-seen time is written. */
export const SEEN_WRITE_MS = 60_000;

/** What a prober says about itself when it polls. */
export interface ProberSays {
  region?: string | null;
  label?: string | null;
  /** The Fly.io region code it runs in, when it runs there. */
  fly?: string | null;
}

interface Held {
  row: Prober;
  /** What it said on its last poll in this process. */
  said: { region: string | null; label: string | null } | null;
}

const globals = globalThis as {
  __statossProberRows?: Map<string, Held>;
};

function held(): Map<string, Held> {
  return (globals.__statossProberRows ??= new Map());
}

const FLY = new Map(FLY_PLACES.map((p) => [p.code, p]));

/**
 * `name=value` pairs as LOCATION_LABELS has them: a pair starts at a comma
 * only when a `name=` follows it, so a value may hold a comma.
 */
export function namedPairs(raw: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const pair of (raw ?? "").split(/,(?=[^,=]*=)/)) {
    const i = pair.indexOf("=");
    if (i <= 0) continue;
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    if (name && value) out.set(name, value);
  }
  return out;
}

/** The place in the registry for a stored prober. */
function register(row: Prober): void {
  const region = registerRegion(row.region) ?? registerRegion(env.homeRegion);
  registerPlace({
    code: row.name,
    label: row.label?.trim() || FLY.get(row.name)?.label || row.name,
    region: region ?? "europe",
  });
}

/**
 * What the environment says about this server and about places, noted in
 * the registry: the home region, this server's own label, and the labels
 * and regions of LOCATION_LABELS and LOCATION_REGIONS.
 */
export function applyEnvironment(): void {
  const home = registerRegion(env.homeRegion);
  if (home) setHomeRegion(home);
  const self = env.proberName ?? "primary";
  registerPlace({ code: self, label: env.homeLabel, region: home ?? "europe" });
  for (const [name, label] of env.locationLabels)
    overridePlace(name, { label });
  for (const [name, region] of namedPairs(process.env.LOCATION_REGIONS)) {
    const key = registerRegion(region);
    if (key) overridePlace(name, { region: key });
  }
}

/** Reads the stored probers into the registry. Safe to call again. */
export function loadProbers(db: Db): void {
  applyEnvironment();
  const rows = held();
  for (const row of db.select().from(prober).all()) {
    rows.set(row.name, { row, said: rows.get(row.name)?.said ?? null });
    register(row);
  }
}

/** Once per process: the routes and the scheduler each call it. */
export function ensureProbers(db: Db): void {
  const g = globalThis as { __statossProbersLoaded?: boolean };
  if (g.__statossProbersLoaded) return;
  g.__statossProbersLoaded = true;
  loadProbers(db);
}

/** The region a prober that says nothing is put in. */
function defaultRegion(name: string, fly: string | null): string {
  const code = FLY.has(name) ? name : fly && FLY.has(fly) ? fly : null;
  return code ? FLY.get(code)!.region : env.homeRegion;
}

function clean(text: string | null | undefined, max: number): string | null {
  const t = (text ?? "").trim().slice(0, max);
  return t === "" ? null : t;
}

/**
 * Notes a poll: a new prober is stored, one that says something new is
 * updated, and the last-seen time is written about once a minute.
 */
export function noteProber(
  db: Db,
  name: string,
  says: ProberSays,
  now: number,
): void {
  const rows = held();
  const said = {
    region: clean(says.region, 60),
    label: clean(says.label, 80),
  };
  const fly = clean(says.fly, 8);
  const known = rows.get(name);
  if (!known) {
    const fromFly = fly && FLY.has(fly) ? FLY.get(fly) : undefined;
    const row: Prober = {
      name,
      label: said.label ?? (fromFly && name !== fly ? fromFly.label : null),
      region: said.region ?? defaultRegion(name, fly),
      source: "self",
      flyMachineId: null,
      firstSeenAt: now,
      lastSeenAt: now,
    };
    db.insert(prober)
      .values(row)
      .onConflictDoUpdate({
        target: prober.name,
        set: { lastSeenAt: now },
      })
      .run();
    // Another process may have stored it first: read back what stands.
    const stored =
      db.select().from(prober).where(eq(prober.name, name)).get() ?? row;
    rows.set(name, { row: stored, said });
    register(stored);
    return;
  }
  const changes: Partial<Prober> = {};
  const before = known.said;
  known.said = said;
  // The first poll since this server started: only what was never set.
  if (before === null) {
    if (known.row.label === null && said.label) changes.label = said.label;
  } else {
    if (said.label !== before.label && said.label) changes.label = said.label;
    if (said.region !== before.region && said.region)
      changes.region = said.region;
  }
  if (
    known.row.lastSeenAt === null ||
    now - known.row.lastSeenAt >= SEEN_WRITE_MS ||
    Object.keys(changes).length > 0
  )
    changes.lastSeenAt = now;
  if (Object.keys(changes).length === 0) return;
  db.update(prober).set(changes).where(eq(prober.name, name)).run();
  known.row = { ...known.row, ...changes };
  register(known.row);
}

/** Every stored prober, as last written. */
export function storedProbers(db: Db): Prober[] {
  ensureProbers(db);
  return db.select().from(prober).all();
}

export function storedProber(db: Db, name: string): Prober | undefined {
  return db.select().from(prober).where(eq(prober.name, name)).get();
}

function update(db: Db, name: string, set: Partial<Prober>): boolean {
  const changed = db
    .update(prober)
    .set(set)
    .where(eq(prober.name, name))
    .run().changes;
  const row = storedProber(db, name);
  if (!row) return false;
  const known = held().get(name);
  held().set(name, { row, said: known?.said ?? null });
  register(row);
  return changed > 0;
}

/** What people see a prober called; empty goes back to its own name. */
export function renameProber(
  db: Db,
  name: string,
  label: string | null,
): boolean {
  return update(db, name, { label: clean(label, 80) });
}

/** Moves a prober to a region, by the name the region goes by. */
export function setProberRegion(
  db: Db,
  name: string,
  region: string,
): Region | null {
  const given = clean(region, 60);
  const key = given === null ? null : registerRegion(given);
  if (given === null || key === null || !storedProber(db, name)) return null;
  update(db, name, { region: given });
  return key;
}

/**
 * Forgets a prober: its row and its place in the registry. Its readings
 * keep its name. One that is still polling comes back on its next poll.
 */
export function removeProber(db: Db, name: string): void {
  db.delete(prober).where(eq(prober.name, name)).run();
  held().delete(name);
  forgetPlace(name);
}

/**
 * Stores a prober the dashboard started, before it first polls, so the
 * screen shows it as starting and knows the machine to stop.
 */
export function addStartedProber(
  db: Db,
  input: {
    name: string;
    region: string;
    label: string | null;
    source: ProberSource;
    flyMachineId: string | null;
  },
  now: number,
): void {
  const row: Prober = {
    name: input.name,
    label: input.label,
    region: input.region,
    source: input.source,
    flyMachineId: input.flyMachineId,
    firstSeenAt: now,
    lastSeenAt: null,
  };
  db.insert(prober)
    .values(row)
    .onConflictDoUpdate({
      target: prober.name,
      set: {
        source: input.source,
        flyMachineId: input.flyMachineId,
        region: input.region,
        label: input.label,
      },
    })
    .run();
  const stored = storedProber(db, input.name) ?? row;
  held().set(input.name, { row: stored, said: null });
  register(stored);
}

/** For tests. */
export function resetProberRows(): void {
  delete globals.__statossProberRows;
  delete (globalThis as { __statossProbersLoaded?: boolean })
    .__statossProbersLoaded;
}
