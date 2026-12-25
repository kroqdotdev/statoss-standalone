import { recordComponentState } from "./component-history";
import type Database from "better-sqlite3";
import { and, eq, isNotNull } from "drizzle-orm";
import type { Db } from "@/db";
import { monitor, statusPage, vendorStatus } from "@/db/schema";
import { fetchPublic } from "./public-fetch";
import {
  isBetterStack,
  isHeroku,
  isInstatusSummary,
  isSlack,
  isSorryStatus,
  parseBetterStack,
  parseHeroku,
  parseInstatus,
  parseSlack,
  parseSorry,
  parseStatusIo,
  sorryOpenNotices,
  STATUS_IO_API,
  statusIoId,
  statusIoName,
} from "./vendor-formats";
import { getState, setState } from "./checks";
import { bumpCheckVersion } from "./data-version";
import { normalizeVendorUrl, vendorName } from "./vendor-catalog";

export {
  groupComponents,
  normalizeVendorUrl,
  vendorName,
  VENDORS,
} from "./vendor-catalog";
import { liveMonitor } from "./monitor-live";

/**
 * Vendor status. A component can stand for a vendor: it names the vendor's
 * public status page, and optionally one component on it. The scheduler
 * reads each such page every few minutes, keeps what the components need in
 * `vendor_status`, and sets the component's state from it, so the page says
 * "GitHub reports an incident" before the owner has typed anything.
 *
 * Atlassian Statuspage's /api/v2/summary.json is read, which incident.io
 * pages serve too, a StatOSS page's /status.json, and the platforms in
 * vendor-formats.ts: Instatus, Better Stack, status.io, Sorry, and Heroku's
 * and Slack's own pages.
 */

/** How often each vendor page is read. */
export const VENDOR_REFRESH_MS = 5 * 60_000;
/** A reading older than this no longer moves a component. */
export const VENDOR_STALE_MS = 30 * 60_000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 3;

export type VendorState = "up" | "slow" | "down";

export interface VendorComponent {
  name: string;
  state: VendorState;
  /** The vendor's own word for it, e.g. "partial_outage". */
  detail: string;
  /** The heading the vendor files it under, when its page has groups. */
  group?: string | null;
}

export interface VendorIncident {
  name: string;
  /** Where the vendor writes about it, or the vendor's page. */
  url: string;
  /** Names of the vendor's components it touches. Empty when the page does not say. */
  components: string[];
}

/** One reading of a vendor page. */
export interface VendorReading {
  name: string | null;
  /** The whole page's state. */
  state: VendorState;
  components: VendorComponent[];
  incidents: VendorIncident[];
}

const COMPONENT_STATES: Record<string, VendorState> = {
  operational: "up",
  under_maintenance: "up",
  degraded_performance: "slow",
  partial_outage: "slow",
  major_outage: "down",
};

const INDICATOR_STATES: Record<string, VendorState> = {
  none: "up",
  maintenance: "up",
  minor: "slow",
  major: "slow",
  critical: "down",
};

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null;
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * A link out of a vendor's JSON, kept only when it is a web address: the
 * value ends up in an href on our pages, and the vendor may be anyone.
 */
function webUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

/** Reads a Statuspage summary.json, or incident.io's version of one. */
export function parseStatuspage(body: unknown, pageUrl: string): VendorReading {
  if (!isObject(body) || !isObject(body.status))
    throw new Error("not a status page summary");
  const indicator = text(body.status.indicator);
  if (!(indicator in INDICATOR_STATES))
    throw new Error("not a status page summary");
  const rows = list(body.components).filter(isObject);
  const groups = new Map(
    rows.filter((c) => c.group === true).map((c) => [text(c.id), text(c.name)]),
  );
  const components = rows
    // A group row carries the worst of its members; the members say more.
    .filter((c) => c.group !== true)
    .map((c) => ({
      name: text(c.name),
      state: COMPONENT_STATES[text(c.status)] ?? "up",
      detail: text(c.status),
      group:
        (text(c.group_id) === "" ? undefined : groups.get(text(c.group_id))) ??
        null,
    }))
    .filter((c) => c.name !== "");
  const incidents = list(body.incidents)
    .filter(isObject)
    .filter((i) => !["resolved", "postmortem"].includes(text(i.status)))
    .map((i) => ({
      name: text(i.name),
      url: webUrl(i.shortlink) ?? pageUrl,
      components: list(i.components)
        .filter(isObject)
        .map((c) => text(c.name))
        .filter((n) => n !== ""),
    }))
    .filter((i) => i.name !== "");
  return {
    name: isObject(body.page) ? text(body.page.name) || null : null,
    state: INDICATOR_STATES[indicator],
    components,
    incidents,
  };
}

const STATOSS_STATES: Record<string, VendorState> = {
  operational: "up",
  unknown: "up",
  degraded: "slow",
  partial: "slow",
  major: "down",
};

/** Reads a StatOSS page's status.json. */
export function parseStatoss(body: unknown, pageUrl: string): VendorReading {
  if (!isObject(body) || !isObject(body.page) || !Array.isArray(body.monitors))
    throw new Error("not a status.json");
  const overall = text(body.page.status);
  if (!(overall in STATOSS_STATES)) throw new Error("not a status.json");
  return {
    name: text(body.page.name) || null,
    state: STATOSS_STATES[overall],
    components: body.monitors.filter(isObject).map((m) => ({
      name: text(m.name),
      state:
        text(m.status) === "down"
          ? "down"
          : text(m.status) === "slow"
            ? "slow"
            : "up",
      detail: text(m.status),
    })),
    incidents: list(body.incidents)
      .filter(isObject)
      .filter((i) => i.impact !== "none")
      .map((i) => ({
        name: text(i.title),
        url: webUrl((body.page as Json).url) ?? pageUrl,
        components: list(i.monitors)
          .filter(isObject)
          .map((m) => text(m.name)),
      })),
  };
}

/**
 * The body as text, given up on at the cap while it is still arriving: an
 * address anyone can type may answer with a stream that never ends.
 */
async function cappedText(res: Response): Promise<string> {
  if (Number(res.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    void res.body?.cancel().catch(() => {});
    throw new Error("answer too large");
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_BODY_BYTES) {
      void reader.cancel().catch(() => {});
      throw new Error("answer too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** A vendor's answer other than 404: the format may still be another. */
class Refused extends Error {}

/**
 * A GET that refuses private addresses on every hop and a body past the
 * cap. Null on 404; a Refused on any other answer that is not a success.
 */
async function guardedGet(
  start: string,
  accept = "application/json",
): Promise<{ headers: Headers; body: string } | null> {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // Resolved once, refused when private, and connected to that answer.
    const res = await fetchPublic(url, {
      redirect: "manual",
      headers: { accept, "user-agent": "StatOSS vendor status" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      void res.body?.cancel().catch(() => {});
      url = new URL(location, url).toString();
      continue;
    }
    if (res.status === 404 || !res.ok) {
      void res.body?.cancel().catch(() => {});
      if (res.status === 404) return null;
      throw new Refused(`answered ${res.status}`);
    }
    return { headers: res.headers, body: await cappedText(res) };
  }
  throw new Refused("too many redirects");
}

/** guardedGet's body as JSON, or null when there is none to read. */
async function guardedJson(url: string): Promise<unknown | null> {
  const got = await guardedGet(url);
  if (got === null) return null;
  try {
    return JSON.parse(got.body) as unknown;
  } catch {
    return null;
  }
}

type VendorFormat =
  | "statuspage"
  | "instatus"
  | "statoss"
  | "betterstack"
  | "statusio"
  | "sorry"
  | "heroku"
  | "slack";

/**
 * One reader per platform: the reading, or null when the address does not
 * serve that platform's feed. Each costs one request to rule out, Sorry
 * and status.io one or two more once recognised.
 */
const READERS: Record<
  VendorFormat,
  (url: string) => Promise<VendorReading | null>
> = {
  async statuspage(url) {
    const body = await guardedJson(`${url}/api/v2/summary.json`);
    // Instatus answers at the same address in its own shape.
    if (body === null || isInstatusSummary(body)) return null;
    return parseStatuspage(body, url);
  },
  async instatus(url) {
    const summary = await guardedJson(`${url}/summary.json`);
    if (!isInstatusSummary(summary)) return null;
    const parts = await guardedJson(`${url}/v2/components.json`).catch(
      () => null,
    );
    return parseInstatus(summary, parts, url);
  },
  async statoss(url) {
    const body = await guardedJson(`${url}/status.json`);
    return body === null ? null : parseStatoss(body, url);
  },
  async betterstack(url) {
    const body = await guardedJson(`${url}/index.json`);
    return isBetterStack(body) ? parseBetterStack(body, url) : null;
  },
  async statusio(url) {
    const page = await guardedGet(url, "text/html");
    const id = statusIoId(page?.headers.get("x-status-page-id") ?? null);
    if (page === null || id === null) return null;
    const body = await guardedJson(`${STATUS_IO_API}/${id}`);
    if (body === null) return null;
    return parseStatusIo(body, url, id, statusIoName(page.body));
  },
  async sorry(url) {
    const status = await guardedJson(`${url}/api/v1/status`);
    if (!isSorryStatus(status)) return null;
    const [parts, notices] = await Promise.all([
      guardedJson(`${url}/api/v1/components`),
      guardedJson(
        `${url}/api/v1/notices?filter%5Btimeline_state_eq%5D=present`,
      ),
    ]);
    // Only a notice read on its own says which components it touches.
    const open = sorryOpenNotices(notices).slice(0, 5);
    const details = await Promise.all(
      open.map((id) =>
        guardedJson(`${url}/api/v1/notices/${id}`).catch(() => null),
      ),
    );
    return parseSorry(status, parts, details, url);
  },
  async heroku(url) {
    const body = await guardedJson(`${url}/api/v4/current-status`);
    return isHeroku(body) ? parseHeroku(body, url) : null;
  },
  async slack(url) {
    const body = await guardedJson(`${url}/api/v2.0.0/current`);
    return isSlack(body) ? parseSlack(body, url) : null;
  },
};

/** The order an address no format is remembered for is tried in. */
const ORDER = Object.keys(READERS) as VendorFormat[];

const globals = globalThis as {
  __statossVendorFormats?: Map<string, VendorFormat>;
};

/**
 * Reads a vendor's page in whichever format it serves. The format that read
 * last time is asked first, so a page is not asked for feeds it does not
 * have at every refresh; when it fails in any way the others are tried, so
 * a vendor that changes platform is read again at once. An address that
 * cannot be reached at all ends the round; one that answers in a shape or
 * a status a reader does not take moves on to the next.
 */
export async function fetchVendor(url: string): Promise<VendorReading> {
  const formats = (globals.__statossVendorFormats ??= new Map<
    string,
    VendorFormat
  >());
  const known = formats.get(url);
  const order: VendorFormat[] = known
    ? [known, ...ORDER.filter((f) => f !== known)]
    : [...ORDER];
  let failure: unknown = null;
  for (const format of order) {
    try {
      const reading = await READERS[format](url);
      if (reading === null) continue;
      formats.set(url, format);
      return reading;
    } catch (err) {
      // A refusal or a body of another shape: perhaps another platform.
      if (!(err instanceof Refused) && !isShapeError(err)) {
        formats.delete(url);
        throw err;
      }
      failure ??= err;
    }
  }
  formats.delete(url);
  if (failure !== null) throw failure;
  throw new Error("no status feed at that address");
}

/** The parsers' "this is not my format", as against a failed connection. */
function isShapeError(err: unknown): boolean {
  return (
    err instanceof Error && /^not (a|an|Heroku's|Slack's) /.test(err.message)
  );
}

/** What the add-a-vendor form shows once a status page has been read. */
export interface VendorLookup {
  url: string;
  name: string;
  state: VendorState;
  components: Array<{ name: string; group: string | null; state: VendorState }>;
  incidents: Array<{ name: string; url: string }>;
}

/** The most components the form is handed; the largest vendor has about 730. */
const LOOKUP_COMPONENTS = 1000;

/** Reads a status page once, for the form: its name, its state, its parts. */
export async function lookupVendor(
  input: string,
  read: (url: string) => Promise<VendorReading> = fetchVendor,
): Promise<VendorLookup | { error: string }> {
  const url = normalizeVendorUrl(input);
  if (url === null)
    return { error: "Enter a status page address, such as status.acme.com." };
  try {
    const reading = await read(url);
    // A page may list a name twice under two groups; the first is followed.
    const seen = new Set<string>();
    return {
      url,
      name: vendorName(url, reading.name),
      state: reading.state,
      components: reading.components
        // Some pages list a pointer to themselves as a component.
        .filter((c) => !/^visit \S+ for more information$/i.test(c.name.trim()))
        .filter((c) => {
          const key = c.name.trim().toLowerCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .slice(0, LOOKUP_COMPONENTS)
        .map((c) => ({ name: c.name, group: c.group ?? null, state: c.state })),
      incidents: reading.incidents.map((i) => ({ name: i.name, url: i.url })),
    };
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return {
      error:
        why === "no status feed at that address"
          ? "No status feed at that address. Pages on Statuspage, incident.io, Instatus, Better Stack, status.io, Sorry and StatOSS can be followed, and Slack's and Heroku's."
          : `That page could not be read: ${why}.`,
    };
  }
}

const lookups = globalThis as {
  __statossVendorLookups?: Map<string, { at: number; found: VendorLookup }>;
};
/** How long a page read for the form is reused: an edit form opens it again and again. */
const LOOKUP_TTL_MS = 60_000;

/** lookupVendor, with a page read in the last minute answered from memory. */
export async function lookupVendorCached(
  input: string,
  now = Date.now(),
): Promise<VendorLookup | { error: string }> {
  const cache = (lookups.__statossVendorLookups ??= new Map());
  const url = normalizeVendorUrl(input);
  const hit = url === null ? undefined : cache.get(url);
  if (hit && now - hit.at < LOOKUP_TTL_MS) return hit.found;
  const found = await lookupVendor(input);
  if (!("error" in found)) {
    if (cache.size > 200) cache.clear();
    cache.set(found.url, { at: now, found });
  }
  return found;
}

/** Whether a monitor is a component that follows a vendor on this plan. */
export function followsVendor(m: {
  type: string;
  vendorUrl: string | null;
}): boolean {
  return m.type === "component" && m.vendorUrl !== null;
}

/** A vendor's component by name, the way an owner would type it. */
function findComponent(
  components: VendorComponent[],
  wanted: string,
): VendorComponent | undefined {
  const key = wanted.trim().toLowerCase();
  return components.find((c) => c.name.trim().toLowerCase() === key);
}

/** What a component on our side shows for its vendor. */
export interface VendorView {
  name: string;
  url: string;
  /** The vendor's component it follows, or null for the whole page. */
  component: string | null;
  /** Null until the vendor has been read, or when the named component is not there. */
  state: VendorState | null;
  incidents: Array<{ name: string; url: string }>;
  /** Why there is no state, for the dashboard. */
  problem: string | null;
}

interface StoredRow {
  url: string;
  name: string | null;
  components: string | null;
  incidents: string | null;
  fetchedAt: number | null;
  error: string | null;
}

interface Stored {
  state: VendorState;
  components: VendorComponent[];
}

/** The view of one vendor component from the stored reading. */
export function vendorView(
  row: StoredRow | undefined,
  url: string,
  component: string | null,
  now: number,
): VendorView {
  const base = {
    name: vendorName(url, row?.name),
    url,
    component,
    incidents: [] as Array<{ name: string; url: string }>,
  };
  if (!row || row.fetchedAt === null || row.components === null)
    return {
      ...base,
      state: null,
      problem: row?.error
        ? `Could not be read: ${row.error}.`
        : "Not read yet.",
    };
  if (now - row.fetchedAt > VENDOR_STALE_MS)
    return {
      ...base,
      state: null,
      problem: `Could not be read: ${row.error ?? "no answer"}.`,
    };
  const stored = JSON.parse(row.components) as Stored;
  const incidents = JSON.parse(row.incidents ?? "[]") as VendorIncident[];
  if (component === null)
    return {
      ...base,
      state: stored.state,
      incidents: incidents.map(({ name, url: link }) => ({ name, url: link })),
      problem: null,
    };
  const found = findComponent(stored.components, component);
  if (!found)
    return {
      ...base,
      state: null,
      problem: `No component named "${component}" on that page.`,
    };
  const key = found.name.trim().toLowerCase();
  return {
    ...base,
    state: found.state,
    // An incident that names no components is about the whole vendor.
    incidents: incidents
      .filter(
        (i) =>
          found.state !== "up" &&
          (i.components.length === 0 ||
            i.components.some((c) => c.trim().toLowerCase() === key)),
      )
      .map(({ name, url: link }) => ({ name, url: link })),
    problem: null,
  };
}

export function storedVendor(db: Db, url: string): StoredRow | undefined {
  return db.select().from(vendorStatus).where(eq(vendorStatus.url, url)).get();
}

/** One of our components that follows a vendor. */
export interface Follower {
  id: string;
  component: string | null;
  /** When the vendor last set its state, or null when it has not, or was let go. */
  stateAt: number | null;
}

/** Every component that follows a vendor, by the vendor's address. */
function vendorComponents(db: Db): Map<string, Follower[]> {
  const rows = db
    .select({
      id: monitor.id,
      vendorUrl: monitor.vendorUrl,
      vendorComponent: monitor.vendorComponent,
      vendorStateAt: monitor.vendorStateAt,
      userId: statusPage.userId,
    })
    .from(monitor)
    .innerJoin(statusPage, eq(monitor.pageId, statusPage.id))
    .where(
      and(
        eq(monitor.type, "component"),
        isNotNull(monitor.vendorUrl),
        liveMonitor,
      ),
    )
    .all();
  const byUrl = new Map<string, Follower[]>();
  for (const row of rows) {
    if (row.vendorUrl === null) continue;
    const list = byUrl.get(row.vendorUrl) ?? [];
    list.push({
      id: row.id,
      component: row.vendorComponent,
      stateAt: row.vendorStateAt,
    });
    byUrl.set(row.vendorUrl, list);
  }
  return byUrl;
}

/** Moves a component to the vendor's state, keeping `since` when nothing changed. */
function applyState(
  db: Db,
  sqlite: Database.Database,
  monitorId: string,
  status: VendorState,
  now: number,
): boolean {
  const prev = getState(sqlite, monitorId);
  if (prev?.status === status) return false;
  setState(sqlite, {
    monitorId,
    status,
    consecutiveFails: 0,
    consecutiveSlow: 0,
    since: now,
  });
  recordComponentState(db, monitorId, status, now);
  return true;
}

const inFlight = globalThis as { __statossVendorReads?: Set<string> };

export interface VendorDeps {
  db: Db;
  sqlite: Database.Database;
  fetch: (url: string) => Promise<VendorReading>;
  /** Told when components moved with their vendor, to alert the owners. */
  onChanges?: (changes: VendorChange[], now: number) => void;
}

/** A component that moved because its vendor's page did. */
export interface VendorChange {
  monitorId: string;
  view: VendorView;
  state: VendorState;
  /** When the state it left began. */
  since: number;
}

/**
 * Reads one vendor and moves the components that follow it. Only the
 * vendor's components that some component of ours names are kept: a page
 * with seven hundred of them would otherwise be rewritten every round.
 */
export async function refreshVendor(
  deps: VendorDeps,
  url: string,
  followers: Follower[],
  now: number,
): Promise<void> {
  const { db } = deps;
  let reading: VendorReading;
  try {
    reading = await deps.fetch(url);
  } catch (err) {
    const error = (err instanceof Error ? err.message : String(err)).slice(
      0,
      200,
    );
    db.insert(vendorStatus)
      .values({ url, triedAt: now, error })
      .onConflictDoUpdate({
        target: vendorStatus.url,
        set: { triedAt: now, error },
      })
      .run();
    // The last reading stands until it is stale; then the components are let go.
    follow(deps, url, followers, now);
    return;
  }
  const wanted = followers.flatMap((f) =>
    f.component === null ? [] : [f.component],
  );
  const kept = wanted.flatMap((name) => {
    const found = findComponent(reading.components, name);
    return found ? [found] : [];
  });
  const stored: Stored = {
    state: reading.state,
    components: [
      ...new Map(
        kept.map((c) => [
          c.name,
          { name: c.name, state: c.state, detail: c.detail },
        ]),
      ).values(),
    ],
  };
  const values = {
    name: reading.name,
    components: JSON.stringify(stored),
    incidents: JSON.stringify(reading.incidents.slice(0, 20)),
    fetchedAt: now,
    triedAt: now,
    error: null,
  };
  db.insert(vendorStatus)
    .values({ url, ...values })
    .onConflictDoUpdate({ target: vendorStatus.url, set: values })
    .run();
  follow(deps, url, followers, now);
}

/**
 * Moves each follower to what the stored reading says about it. A follower
 * the reading says nothing about any more (the vendor unreadable for too
 * long, the named component gone from its page) goes back to up, once, and
 * is the owner's to set by hand until the vendor speaks again: a component
 * must not sit at "down" on the word of a page nobody can read.
 */
function follow(
  deps: VendorDeps,
  url: string,
  followers: Follower[],
  now: number,
): void {
  const { db, sqlite } = deps;
  const row = storedVendor(db, url);
  let moved = false;
  const changes: VendorChange[] = [];
  for (const follower of followers) {
    const view = vendorView(row, url, follower.component, now);
    if (view.state !== null) {
      const since = getState(sqlite, follower.id)?.since ?? now;
      const changed = applyState(db, sqlite, follower.id, view.state, now);
      moved = changed || moved;
      // A first reading only catches the component up: the owner has just
      // pointed it at the vendor and is looking at it.
      if (changed && follower.stateAt !== null)
        changes.push({
          monitorId: follower.id,
          view,
          state: view.state,
          since,
        });
      if (follower.stateAt === null)
        db.update(monitor)
          .set({ vendorStateAt: now })
          .where(eq(monitor.id, follower.id))
          .run();
    } else if (follower.stateAt !== null) {
      moved = applyState(db, sqlite, follower.id, "up", now) || moved;
      db.update(monitor)
        .set({ vendorStateAt: null })
        .where(eq(monitor.id, follower.id))
        .run();
    }
  }
  if (moved) bumpCheckVersion();
  if (changes.length > 0) deps.onChanges?.(changes, now);
}

/**
 * One round: every vendor that is due, a few at a time, and the rows no
 * component points at any more dropped.
 */
export async function refreshVendors(
  deps: VendorDeps,
  now: number,
): Promise<number> {
  const { db } = deps;
  const byUrl = vendorComponents(db);
  const known = new Map(
    db
      .select({ url: vendorStatus.url, triedAt: vendorStatus.triedAt })
      .from(vendorStatus)
      .all()
      .map((r) => [r.url, r.triedAt]),
  );
  for (const url of known.keys())
    if (!byUrl.has(url))
      db.delete(vendorStatus).where(eq(vendorStatus.url, url)).run();
  // A vendor still being read by an earlier round is left to that round:
  // the rounds are not awaited, and a slow vendor can outlast a minute.
  const busy = (inFlight.__statossVendorReads ??= new Set<string>());
  const due = [...byUrl.keys()].filter(
    (url) =>
      !busy.has(url) && now - (known.get(url) ?? 0) >= VENDOR_REFRESH_MS - 5000,
  );
  const queue = [...due];
  for (const url of due) busy.add(url);
  const worker = async () => {
    for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
      try {
        await refreshVendor(deps, url, byUrl.get(url) ?? [], now);
      } finally {
        busy.delete(url);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
  return due.length;
}

/** Reads one vendor right away, after a component was pointed at it. */
export async function refreshVendorNow(
  deps: VendorDeps,
  url: string,
  now: number,
): Promise<void> {
  const followers = vendorComponents(deps.db).get(url) ?? [];
  if (followers.length > 0) await refreshVendor(deps, url, followers, now);
}
