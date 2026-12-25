/**
 * A small in-memory cache for answers that cost the errors box a scan:
 * each entry lives for a time given when it is asked for, the oldest go
 * first past `max`, and callers that ask for the same key while it loads
 * share the one load. A load that fails is not kept.
 */
export class TtlCache {
  private entries = new Map<
    string,
    { until: number; value: Promise<unknown> }
  >();

  constructor(readonly max: number) {}

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  /** The answer under `key` if it is younger than `ttlMs`, else `load()`'s, kept. */
  get<T>(
    key: string,
    ttlMs: number,
    load: () => Promise<T>,
    now = Date.now(),
  ): Promise<T> {
    const had = this.entries.get(key);
    if (had && had.until > now) return had.value as Promise<T>;
    this.entries.delete(key);
    // Whatever has expired goes first, then the oldest past the limit.
    for (const [k, e] of this.entries) {
      if (e.until > now) break;
      this.entries.delete(k);
    }
    while (this.entries.size >= this.max) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
    const value = load();
    const entry = { until: now + ttlMs, value };
    this.entries.set(key, entry);
    value.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    return value;
  }
}

const shared = globalThis as { __statossWidgetCache?: TtlCache };

/**
 * The widget results dashboards read: the app dashboard page and the
 * API's dashboards with data. A minute at most, 400 answers at most. One
 * per process, whichever bundle or reload asks for it.
 */
export const widgetCache = (shared.__statossWidgetCache ??= new TtlCache(400));

/** How long the app dashboard page keeps what it read. */
export const PAGE_CACHE_MS = 60_000;
/** And the API's dashboards with data, each widget. */
export const API_CACHE_MS = 30_000;
