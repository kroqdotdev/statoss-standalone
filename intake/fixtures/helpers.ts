import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import type { InsertResult, Row, Store } from "../clickhouse.ts";
import { parseEnvelope } from "../envelope.ts";
import type { AppKey } from "../keys.ts";
import type { SourceFiles } from "../symbolicate.ts";

/**
 * For the tests: the envelopes captured from the real SDKs, keys, a ClickHouse stand-in, and
 * minified bundles with their source maps.
 */

export function envelopeFixture(name: string): Buffer {
  return readFileSync(new URL(`./${name}.envelope`, import.meta.url));
}

/** The first event item of a fixture, parsed. */
export function eventFixture(name: string): Record<string, unknown> {
  const item = parseEnvelope(envelopeFixture(name)).items.find(
    (i) => i.type === "event" || i.type === "feedback",
  );
  if (!item) throw new Error(`${name} has no event`);
  return JSON.parse(item.payload.toString("utf8")) as Record<string, unknown>;
}

export const NODE_KEY = "0123456789abcdef0123456789abcdef";
export const PYTHON_KEY = "fedcba9876543210fedcba9876543210";

export function appKey(overrides: Partial<AppKey> = {}): AppKey {
  return {
    key: NODE_KEY,
    appNum: 7,
    appId: "app_checkout",
    teamId: "team_a",
    monthlyQuota: 0,
    retentionDays: 30,
    ratePerMinute: 0,
    allowedOrigins: [],
    appShare: 100,
    logsOn: true,
    logsDailyBytes: 0,
    logsRetentionDays: 14,
    ...overrides,
  };
}

/** Keeps inserted lines per table and answers SELECTs from `rows`. */
export class MemoryStore implements Store {
  inserted = new Map<string, string[]>();
  selects: string[] = [];
  rows: (sql: string, params: Record<string, string>) => Row[] = () => [];
  fail = 0;

  async select(
    sql: string,
    params: Record<string, string> = {},
  ): Promise<Row[]> {
    this.selects.push(sql);
    return this.rows(sql, params);
  }

  async insert(table: string, lines: string[]): Promise<InsertResult> {
    if (this.fail > 0) {
      this.fail--;
      throw new Error("clickhouse unreachable (TypeError)");
    }
    this.inserted.set(table, [...(this.inserted.get(table) ?? []), ...lines]);
    return { written: lines.length };
  }

  lines(table: string): Record<string, unknown>[] {
    return (this.inserted.get(table) ?? []).map(
      (l) => JSON.parse(l) as Record<string, unknown>,
    );
  }
}

/**
 * Bundles built with esbuild 0.25 (`--bundle --minify --sourcemap`), as
 * `<name>.min.js.txt` (so ESLint leaves them alone) and its map:
 *
 * - `app`: then `sentry-cli sourcemaps inject` (2.58.6), which put the
 *   debug id snippet on the second line and the id in the map;
 * - `orders-v1` and `orders-v2`: one app in two releases, the second
 *   with one more module, so every minified name differs.
 */
export function bundleFixture(name: string): { code: string; map: string } {
  const read = (file: string) =>
    readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
  return { code: read(`${name}.min.js.txt`), map: read(`${name}.min.js.map`) };
}

export const APP_DEBUG_ID = "bbb8bab9-824b-5f4e-af82-f7e6f537216e";

/**
 * A map as the app keeps it in errors.source_files: the map without
 * sourcesContent (kind map), and each source that had content by its
 * index in sources (kind source).
 */
export function sourceFileRows(json: string): {
  map: string;
  sources: Map<number, string>;
} {
  const { sourcesContent, ...map } = JSON.parse(json) as Record<
    string,
    unknown
  >;
  const sources = new Map<number, string>();
  if (Array.isArray(sourcesContent))
    sourcesContent.forEach((text, i) => {
      if (typeof text === "string") sources.set(i, text);
    });
  return { map: JSON.stringify(map), sources };
}

/**
 * The frames of what `code` throws when run as the file `filename` (and
 * then `call`ed), as Sentry's Node SDK sends them: oldest first, from
 * V8's own stack, the bundle's frames only.
 */
export function thrownFrames(
  code: string,
  filename: string,
  call?: (context: Record<string, unknown>) => void,
): Record<string, unknown>[] {
  const context: Record<string, unknown> = {};
  let stack = "";
  try {
    runInNewContext(code, context, { filename });
    call?.(context);
  } catch (e) {
    stack = (e as Error).stack ?? "";
  }
  if (!stack) throw new Error("nothing was thrown");
  const frames: Record<string, unknown>[] = [];
  for (const line of stack.split("\n")) {
    const m = /^\s*at (?:(.+?) \()?(.+):(\d+):(\d+)\)?$/.exec(line);
    if (!m || m[2] !== filename) continue;
    frames.push({
      filename: m[2],
      module: filename.replace(/^.*\//, "").replace(/\.js$/, ""),
      function: m[1] ?? "?",
      lineno: Number(m[3]),
      colno: Number(m[4]),
      in_app: true,
    });
  }
  return frames.reverse();
}

/**
 * errors.source_files in memory, by app and debug id. Reads are listed;
 * `fail` makes them throw, as when ClickHouse does not answer, and `gate`
 * holds them until it settles.
 */
export class MemoryFiles implements SourceFiles {
  maps = new Map<string, string>();
  sources = new Map<string, string>();
  reads: string[] = [];
  fail = false;
  gate: Promise<void> | null = null;

  /** A map with its sourcesContent, stored as the app stores it. */
  add(app: number, debugId: string, json: string): this {
    const rows = sourceFileRows(json);
    this.maps.set(`${app}:${debugId}`, rows.map);
    for (const [i, text] of rows.sources)
      this.sources.set(`${app}:${debugId}:${i}`, text);
    return this;
  }

  async map(app: number, debugId: string, max: number) {
    return this.read(`${app}:${debugId}`, this.maps, max);
  }

  async source(app: number, debugId: string, index: number, max: number) {
    return this.read(`${app}:${debugId}:${index}`, this.sources, max);
  }

  private async read(key: string, from: Map<string, string>, max: number) {
    this.reads.push(key);
    await this.gate;
    if (this.fail) throw new Error("clickhouse unreachable (TimeoutError)");
    const content = from.get(key);
    return content !== undefined && Buffer.byteLength(content) <= max
      ? content
      : null;
  }
}

/** Waits until `done` holds, a few milliseconds at a time. */
export async function until(done: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
}
