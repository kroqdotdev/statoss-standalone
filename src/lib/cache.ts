import { getDataVersion, getEditVersion } from "./data-version";

interface Entry<T> {
  /** The data version it was computed at, or for a timed entry the edit version. */
  version: number;
  timed: boolean;
  /** When a timed entry goes stale. */
  expires: number;
  value: T;
}

const globals = globalThis as {
  __statusCache?: Map<string, Entry<unknown>>;
  __statusCacheSwept?: string;
};

function store(): Map<string, Entry<unknown>> {
  globals.__statusCache ??= new Map();
  return globals.__statusCache;
}

function servable(
  entry: Entry<unknown>,
  version: number,
  edit: number,
  now: number,
): boolean {
  return entry.timed
    ? entry.version === edit && now < entry.expires
    : entry.version === version;
}

/**
 * Each time a version moves, drops every entry that can no longer be
 * served: a per-tick entry is dead once the next tick lands, and one for a
 * monitor since deleted would otherwise stay for the life of the process.
 * What is left is at most one entry per live key.
 */
function sweep(
  map: Map<string, Entry<unknown>>,
  version: number,
  edit: number,
  now: number,
): void {
  const mark = `${version}:${edit}`;
  if (globals.__statusCacheSwept === mark) return;
  globals.__statusCacheSwept = mark;
  for (const [key, entry] of map)
    if (!servable(entry, version, edit, now)) map.delete(key);
}

/**
 * Returns the cached value for `key` unless the data version has moved since
 * it was computed, which it does with every tick.
 */
export function cached<T>(
  key: string,
  compute: () => T,
  version = getDataVersion(),
): T {
  const map = store();
  const edit = getEditVersion();
  const now = Date.now();
  sweep(map, version, edit, now);
  const entry = map.get(key) as Entry<T> | undefined;
  if (entry !== undefined && !entry.timed && entry.version === version)
    return entry.value;
  const value = compute();
  map.set(key, { version, timed: false, expires: Infinity, value });
  return value;
}

/**
 * Returns the value cached for `key` for up to `ttlMs`, and never past
 * `until`, whatever ticks land in between; an edit still clears it.
 */
export function cachedFor<T>(
  key: string,
  ttlMs: number,
  compute: () => T,
  until = Infinity,
): T {
  const map = store();
  const edit = getEditVersion();
  const now = Date.now();
  sweep(map, getDataVersion(), edit, now);
  const entry = map.get(key) as Entry<T> | undefined;
  if (
    entry !== undefined &&
    entry.timed &&
    entry.version === edit &&
    now < entry.expires
  )
    return entry.value;
  const value = compute();
  map.set(key, {
    version: edit,
    timed: true,
    expires: Math.min(now + ttlMs, until),
    value,
  });
  return value;
}

/** For tests. */
export function clearCache(): void {
  store().clear();
}

/** For tests: how many entries are held. */
export function cacheSize(): number {
  return store().size;
}
