import { posix } from "node:path";
import { MINIFIED, exceptionValues, listOf } from "./normalize.ts";
import { uuid } from "./rows.ts";
import {
  type Original,
  SourceMap,
  SourceMapError,
  stringBytes,
} from "./sourcemap.ts";

/**
 * Maps an event's minified JavaScript frames back to source with the maps
 * uploaded for its app (errors.source_files), before the event is
 * normalized and grouped, so issues group on source names.
 *
 * A frame is mapped when the event's `debug_meta.images` names a debug id
 * for its file, as Sentry's SDKs send after `sentry-cli sourcemaps inject`.
 * Maps and sources are cached by size. A frame that cannot be mapped stays
 * as it was.
 */

type Json = Record<string, unknown>;

/** What the caches may hold, in about the bytes of heap they take. */
export const MAP_CACHE_BYTES = 32 * 1024 * 1024;
export const SOURCE_CACHE_BYTES = 32 * 1024 * 1024;
/** A map or source over this is not read; its frames stay as they were. */
export const MAP_MAX = 16 * 1024 * 1024;
export const SOURCE_MAX = 4 * 1024 * 1024;
/** A map or source that is not there is not asked for again for this long. */
export const MISS_MS = 30_000;
/** Nor, for a shorter while, after ClickHouse did not answer. */
export const FAILED_MS = 5_000;
/** Misses remembered at most; the oldest are forgotten first. */
const MISSES_MAX = 10_000;
/** How long one read of a map or source may take. */
const LOAD_TIMEOUT_MS = 5_000;
/**
 * An event's frames and maps mapped at most; the rest stay as they were.
 * A map's first use parses it on the event loop, so an event cannot ask
 * for many.
 */
export const FRAMES_MAX = 250;
export const MAPS_MAX = 5;
const IMAGES_MAX = 100;
/** Source lines shown before and after the frame's line. */
const CONTEXT_LINES = 5;
const NODE_MODULES = /(?:^|[/\\])node_modules[/\\]/;
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i;

// Which frames

/** A stack, oldest frame first, and the debug id of each frame a map may cover. */
export interface Stack {
  frames: Json[];
  ids: (string | null)[];
}

/**
 * The stacks of a raw event (as the SDK sent it) with frames to map: in
 * its exceptions, its threads and its own `stacktrace`, each frame whose
 * file `debug_meta.images` names a source map for. The file is
 * `abs_path`, else `filename`, as the SDKs pick it for `code_file`. Null
 * when there is nothing to map.
 */
export function wanted(raw: Json): Stack[] | null {
  const images = imagesOf(raw);
  if (!images.size) return null;
  const stacks: Stack[] = [];
  let count = 0;
  const traces = [
    ...exceptionValues(raw).map((e) => e.stacktrace),
    ...listOf(raw.threads).map((t) => t.stacktrace),
    raw.stacktrace,
  ];
  for (const trace of traces) {
    const list = obj(trace)?.frames;
    if (!Array.isArray(list)) continue;
    const frames = list.map(obj).filter((f): f is Json => f !== null);
    const ids = frames.map((f) => {
      if (count >= FRAMES_MAX || !position(f.lineno) || !position(f.colno))
        return null;
      const id = images.get(placeOf(f)) ?? null;
      if (id) count++;
      return id;
    });
    if (ids.some(Boolean)) stacks.push({ frames, ids });
  }
  return stacks.length ? stacks : null;
}

/** Each file's debug id, from the images of type sourcemap. */
function imagesOf(raw: Json): Map<string, string> {
  const out = new Map<string, string>();
  const images = obj(raw.debug_meta)?.images;
  if (!Array.isArray(images)) return out;
  for (const image of images.slice(0, IMAGES_MAX)) {
    const i = obj(image);
    if (i?.type !== "sourcemap" || typeof i.code_file !== "string") continue;
    const id = debugId(i.debug_id);
    if (id && i.code_file) out.set(i.code_file, id);
  }
  return out;
}

/** A debug id as ClickHouse's UUID reads it, or null. */
export function debugId(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const hex = v.replace(/-/g, "").toLowerCase();
  return /^[0-9a-f]{32}$/.test(hex) ? uuid(hex) : null;
}

function placeOf(f: Json): string {
  if (typeof f.abs_path === "string" && f.abs_path) return f.abs_path;
  return typeof f.filename === "string" ? f.filename : "";
}

function position(v: unknown): boolean {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

function obj(v: unknown): Json | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
}

// Where maps and sources come from

/** What mapping reads of errors.source_files, so tests can stand in for it. */
export interface SourceFiles {
  /** The app's map with this debug id, as JSON; null when there is none or it is over `max` bytes. */
  map(app: number, debugId: string, max: number): Promise<string | null>;
  /** The original source at `index` in that map's sources, or null. */
  source(
    app: number,
    debugId: string,
    index: number,
    max: number,
  ): Promise<string | null>;
}

/** ClickHouse's answer as text, as clickhouse.ts gives it. */
interface TextQuery {
  text(
    sql: string,
    params: Record<string, string>,
    timeout?: number,
  ): Promise<string>;
}

/**
 * errors.source_files in ClickHouse. The newest row wins until merges
 * keep only it. RawBLOB sends the content as it is, and a row over `max`
 * comes back empty, so no answer is bigger than `max`.
 */
export class ClickHouseFiles implements SourceFiles {
  private ch: TextQuery;

  constructor(ch: TextQuery) {
    this.ch = ch;
  }

  map(app: number, debugId: string, max: number): Promise<string | null> {
    return this.content(app, debugId, "map", null, max);
  }

  source(
    app: number,
    debugId: string,
    index: number,
    max: number,
  ): Promise<string | null> {
    return this.content(app, debugId, "source", String(index), max);
  }

  private async content(
    app: number,
    debugId: string,
    kind: string,
    name: string | null,
    max: number,
  ): Promise<string | null> {
    const text = await this.ch.text(
      `SELECT if(length(content) <= {max:UInt64}, content, '') FROM errors.source_files WHERE app_num = {app:UInt32} AND debug_id = {id:UUID} AND kind = {kind:String}${name === null ? "" : " AND name = {name:String}"} ORDER BY uploaded DESC LIMIT 1 FORMAT RawBLOB`,
      {
        app: String(app),
        id: debugId,
        kind,
        max: String(max),
        ...(name === null ? {} : { name }),
      },
      LOAD_TIMEOUT_MS,
    );
    return text || null;
  }
}

// Caches

/**
 * Values by key, the least recently used dropped past `max` bytes. A key
 * is loaded once at a time however many ask for it, and one that loaded
 * nothing is not asked for again for a while. A value bigger than the
 * whole cache is used and not kept.
 */
export class Cache<V extends { bytes: number }> {
  private max: number;
  private now: () => number;
  // A Map keeps insertion order: the first entry is the least recently used.
  private values = new Map<string, { value: V; bytes: number }>();
  private loading = new Map<string, Promise<V | null>>();
  private misses = new Map<string, number>();
  bytes = 0;

  constructor(max: number, now: () => number = Date.now) {
    this.max = max;
    this.now = now;
  }

  get size(): number {
    return this.values.size;
  }

  /** Whether `key` is answered without a read: kept, or a miss still fresh. */
  has(key: string): boolean {
    if (this.values.has(key)) return true;
    const until = this.misses.get(key);
    return until !== undefined && this.now() < until;
  }

  async get(key: string, load: () => Promise<V | null>): Promise<V | null> {
    const entry = this.values.get(key);
    if (entry) {
      this.values.delete(key);
      this.values.set(key, entry);
      return entry.value;
    }
    const until = this.misses.get(key);
    if (until !== undefined) {
      if (this.now() < until) return null;
      this.misses.delete(key);
    }
    let pending = this.loading.get(key);
    if (!pending) {
      pending = load()
        .then(
          (value) => {
            if (value === null) this.miss(key, MISS_MS);
            else this.put(key, value);
            return value;
          },
          () => {
            this.miss(key, FAILED_MS);
            return null;
          },
        )
        .finally(() => this.loading.delete(key));
      this.loading.set(key, pending);
    }
    return pending;
  }

  /** Measures `key` again after its value grew. */
  measure(key: string): void {
    const entry = this.values.get(key);
    if (!entry) return;
    this.bytes += entry.value.bytes - entry.bytes;
    entry.bytes = entry.value.bytes;
    this.trim();
  }

  private put(key: string, value: V): void {
    const bytes = value.bytes;
    if (bytes > this.max) return;
    this.values.set(key, { value, bytes });
    this.bytes += bytes;
    this.trim();
  }

  private trim(): void {
    for (const [key, entry] of this.values) {
      if (this.bytes <= this.max) return;
      this.values.delete(key);
      this.bytes -= entry.bytes;
    }
  }

  private miss(key: string, ms: number): void {
    this.misses.delete(key);
    this.misses.set(key, this.now() + ms);
    if (this.misses.size > MISSES_MAX)
      this.misses.delete(this.misses.keys().next().value!);
  }
}

/** An original source, and where its lines start once asked. */
export class SourceText {
  readonly text: string;
  private textBytes: number;
  private starts: Int32Array | null = null;
  private count = 0;

  constructor(text: string) {
    this.text = text;
    this.textBytes = stringBytes(text);
  }

  get bytes(): number {
    return this.textBytes + (this.starts?.byteLength ?? 0);
  }

  /** Line `n`, from 1, without its line break; null past the last. */
  line(n: number): string | null {
    const starts = this.lineStarts();
    if (n < 1 || n > this.count) return null;
    const line = this.text.slice(starts[n - 1], starts[n] - 1);
    return line.endsWith("\r") ? line.slice(0, -1) : line;
  }

  private lineStarts(): Int32Array {
    if (this.starts) return this.starts;
    const t = this.text;
    let n = 1;
    for (let i = t.indexOf("\n"); i !== -1; i = t.indexOf("\n", i + 1)) n++;
    const starts = new Int32Array(n + 1);
    n = 1;
    for (let i = t.indexOf("\n"); i !== -1; i = t.indexOf("\n", i + 1))
      starts[n++] = i + 1;
    starts[n] = t.length + 1;
    // A last line break ends the last line; it does not start another.
    this.count = t.endsWith("\n") ? n - 1 : n;
    this.starts = starts;
    return starts;
  }
}

// Mapping

export interface SymbolicatorOptions {
  mapBytes?: number;
  sourceBytes?: number;
  now?: () => number;
}

interface Hit {
  map: SourceMap;
  at: Original;
  id: string;
}

export class Symbolicator {
  readonly maps: Cache<SourceMap>;
  readonly sources: Cache<SourceText>;
  private files: SourceFiles;
  private now: () => number;

  constructor(files: SourceFiles, options: SymbolicatorOptions = {}) {
    this.files = files;
    this.now = options.now ?? Date.now;
    this.maps = new Cache(options.mapBytes ?? MAP_CACHE_BYTES, this.now);
    this.sources = new Cache(
      options.sourceBytes ?? SOURCE_CACHE_BYTES,
      this.now,
    );
  }

  /**
   * Whether every map `stacks` names is answered without a read, so
   * mapping them reads at most sources the maps' first events read.
   */
  cached(app: number, stacks: Stack[]): boolean {
    for (const s of stacks)
      for (const id of s.ids)
        if (id && !this.maps.has(`${app}:${id}`)) return false;
    return true;
  }

  /**
   * Maps what it can of `stacks` in place; how many frames it mapped.
   * Maps, then the sources of the frames mapped, are read one at a time,
   * and none after `deadline`. The frames change only once every read is
   * done.
   */
  async map(app: number, stacks: Stack[], deadline: number): Promise<number> {
    const ids = new Set<string>();
    for (const s of stacks)
      for (const id of s.ids) if (id && ids.size < MAPS_MAX) ids.add(id);
    const maps = new Map<string, SourceMap>();
    for (const id of ids) {
      if (this.now() >= deadline) break;
      const map = await this.maps.get(`${app}:${id}`, async () => {
        const json = await this.files.map(app, id, MAP_MAX);
        return json === null ? null : parseOrNull(json);
      });
      if (map) maps.set(id, map);
    }
    if (!maps.size) return 0;

    const hits = stacks.map((s) =>
      s.frames.map((f, i): Hit | null => {
        const id = s.ids[i];
        const map = id ? maps.get(id) : undefined;
        if (!id || !map) return null;
        const at = map.lookup(f.lineno as number, f.colno as number);
        return at && map.sources[at.source] ? { map, at, id } : null;
      }),
    );
    // Lookups index lines, which the maps' sizes count.
    for (const id of maps.keys()) this.maps.measure(`${app}:${id}`);

    const texts = new Map<string, SourceText | null>();
    for (const hit of hits.flat())
      if (hit) texts.set(`${hit.id}:${hit.at.source}`, null);
    for (const key of texts.keys()) {
      if (this.now() >= deadline) break;
      const [id, index] = key.split(":");
      texts.set(
        key,
        await this.sources.get(`${app}:${key}`, async () => {
          const text = await this.files.source(
            app,
            id,
            Number(index),
            SOURCE_MAX,
          );
          return text === null ? null : new SourceText(text);
        }),
      );
    }

    let mapped = 0;
    stacks.forEach((s, k) =>
      s.frames.forEach((frame, i) => {
        const hit = hits[k][i];
        if (!hit) return;
        const text = texts.get(`${hit.id}:${hit.at.source}`) ?? null;
        rewrite(frame, hit, i > 0 ? hits[k][i - 1] : null, text);
        mapped++;
      }),
    );
    for (const key of texts.keys()) this.sources.measure(`${app}:${key}`);
    return mapped;
  }
}

/** A map that does not parse is as good as none. */
function parseOrNull(json: string): SourceMap | null {
  try {
    return SourceMap.parse(json);
  } catch (e) {
    if (e instanceof SourceMapError) return null;
    throw e;
  }
}

/**
 * The frame as its source has it: file, place, function, the lines
 * around it, and not in-app under node_modules. The minified place is
 * kept beside it for the event view.
 *
 * The function's name is the one the map gives where the frame before
 * (its caller) called it, as Sentry and Node do: a frame's own place
 * names whatever is written there, such as the value read when it threw.
 * A function the minified code calls anonymous stays so.
 */
function rewrite(
  frame: Json,
  hit: Hit,
  caller: Hit | null,
  text: SourceText | null,
): void {
  const { map, at } = hit;
  const place = placeOf(frame);
  const fn = typeof frame.function === "string" ? frame.function : "";
  (frame as Record<symbol, unknown>)[MINIFIED] = {
    path: place,
    line: frame.lineno,
    column: frame.colno,
    function: fn,
  };
  const file = map.sources[at.source];
  const path = resolveSource(place, file);
  frame.filename = file;
  frame.abs_path = path;
  // It named the minified file.
  delete frame.module;
  frame.lineno = at.line;
  frame.colno = at.column;
  const name =
    caller && caller.at.name >= 0 ? caller.map.names[caller.at.name] : "";
  if (name && !anonymous(fn)) frame.function = name;
  // A map that renames names (a minifier's) gave this frame none: its
  // function is the build's own, which changes with each build, so
  // grouping leaves it out. A map with no names (tsc, esbuild without
  // minify) leaves every name as written.
  if (map.names.length > 0 && !(name && !anonymous(fn)))
    (frame as Record<symbol, { unnamed?: boolean }>)[MINIFIED]!.unnamed = true;
  delete frame.pre_context;
  delete frame.context_line;
  delete frame.post_context;
  const line = text?.line(at.line) ?? null;
  if (text && line !== null) {
    const lines = (from: number, to: number) => {
      const out: string[] = [];
      for (let n = Math.max(1, from); n <= to; n++) {
        const l = text.line(n);
        if (l === null) break;
        out.push(trimLine(l, at.column));
      }
      return out;
    };
    frame.pre_context = lines(at.line - CONTEXT_LINES, at.line - 1);
    frame.context_line = trimLine(line, at.column);
    frame.post_context = lines(at.line + 1, at.line + CONTEXT_LINES);
  }
  if (NODE_MODULES.test(file) || NODE_MODULES.test(path)) frame.in_app = false;
}

function anonymous(fn: string): boolean {
  return !fn || fn === "?" || fn.endsWith("<anonymous>");
}

/**
 * Where a source is, from the minified file's place, as a browser
 * resolves a relative URL: maps sit next to the files they map. Sources
 * that are URLs (`webpack://`) stay as they are.
 */
export function resolveSource(place: string, source: string): string {
  if (!source || URL_LIKE.test(source)) return source;
  if (URL_LIKE.test(place)) {
    try {
      return new URL(source, place).href;
    } catch {
      return source;
    }
  }
  return posix.normalize(
    source.startsWith("/") ? source : `${posix.dirname(place)}/${source}`,
  );
}

/**
 * A line over 150 characters as 140 of them around `column` (from 1),
 * marked "..." where cut, as Sentry trims source context.
 */
export function trimLine(line: string, column: number): string {
  const n = line.length;
  if (n <= 150) return line;
  let start = Math.max(Math.min(column, n) - 60, 0);
  if (start < 5) start = 0;
  let end = Math.min(start + 140, n);
  if (end > n - 5) end = n;
  if (end === n) start = Math.max(end - 140, 0);
  return `${start > 0 ? "..." : ""}${line.slice(start, end)}${end < n ? "..." : ""}`;
}
