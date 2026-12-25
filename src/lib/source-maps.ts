import type { ZipEntry } from "./zip";

/**
 * Source maps as sentry-cli uploads them:
 * an artifact bundle's manifest names each file's type, URL and debug ID.
 * Each source map becomes a small index row for the errors box (the map
 * without sourcesContent) and one row per original source, so intake reads
 * only the sources whose lines it shows. Index maps are flattened here.
 */

export class SourceMapError extends Error {}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_VALUE = new Map([...B64].map((c, i) => [c, i]));

/** One segment of a mapping: generated column, then optionally where it came from. */
type Segment = number[];

/** A mappings string as lines of absolute segments. */
export function decodeMappings(mappings: string): Segment[][] {
  const lines: Segment[][] = [];
  let source = 0;
  let line = 0;
  let column = 0;
  let name = 0;
  for (const text of mappings.split(";")) {
    let genColumn = 0;
    const segments: Segment[] = [];
    for (const part of text.split(",")) {
      if (part === "") continue;
      const values: number[] = [];
      let value = 0;
      let shift = 0;
      for (const c of part) {
        const digit = B64_VALUE.get(c);
        if (digit === undefined) throw new SourceMapError("bad mappings");
        value += (digit & 31) << shift;
        if (digit & 32) shift += 5;
        else {
          values.push(value & 1 ? -(value >>> 1) : value >>> 1);
          value = 0;
          shift = 0;
        }
      }
      if (values.length === 0) continue;
      genColumn += values[0];
      const seg: Segment = [genColumn];
      if (values.length >= 4) {
        source += values[1];
        line += values[2];
        column += values[3];
        seg.push(source, line, column);
        if (values.length >= 5) {
          name += values[4];
          seg.push(name);
        }
      }
      segments.push(seg);
    }
    lines.push(segments);
  }
  return lines;
}

function encodeValue(n: number): string {
  let v = n < 0 ? (-n << 1) | 1 : n << 1;
  let out = "";
  do {
    let digit = v & 31;
    v >>>= 5;
    if (v > 0) digit |= 32;
    out += B64[digit];
  } while (v > 0);
  return out;
}

/** Lines of absolute segments back into a mappings string. */
export function encodeMappings(lines: Segment[][]): string {
  let source = 0;
  let line = 0;
  let column = 0;
  let name = 0;
  return lines
    .map((segments) => {
      let genColumn = 0;
      return segments
        .map((seg) => {
          let out = encodeValue(seg[0] - genColumn);
          genColumn = seg[0];
          if (seg.length >= 4) {
            out += encodeValue(seg[1] - source);
            out += encodeValue(seg[2] - line);
            out += encodeValue(seg[3] - column);
            source = seg[1];
            line = seg[2];
            column = seg[3];
            if (seg.length >= 5) {
              out += encodeValue(seg[4] - name);
              name = seg[4];
            }
          }
          return out;
        })
        .join(",");
    })
    .join(";");
}

/**
 * The most generated lines a map may have, as intake/sourcemap.ts reads
 * them: past it intake refuses the map, so it is not stored.
 */
export const LINES_MAX = 1_000_000;
/** An index map's section offsets and size, while it is flattened. */
const COLUMN_MAX = 10_000_000;
const SECTIONS_MAX = 1_000;
const SEGMENTS_MAX = 2_000_000;

export interface FlatMap {
  sources: string[];
  names: string[];
  mappings: string;
  sourceRoot: string;
  sourcesContent: Array<string | null>;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : "")) : [];
}

/** A map, flat: an index map's sections are merged into one. */
export function flatten(raw: unknown, depth = 0): FlatMap {
  if (!raw || typeof raw !== "object")
    throw new SourceMapError("not a source map");
  const m = raw as Record<string, unknown>;
  if (Array.isArray(m.sections)) {
    if (depth > 0) throw new SourceMapError("nested sections");
    const out: FlatMap = {
      sources: [],
      names: [],
      mappings: "",
      sourceRoot: "",
      sourcesContent: [],
    };
    const lines: Segment[][] = [];
    let segmentCount = 0;
    if (m.sections.length > SECTIONS_MAX)
      throw new SourceMapError("too many sections");
    for (const section of m.sections as Array<Record<string, unknown>>) {
      const offset = (section?.offset ?? {}) as {
        line?: number;
        column?: number;
      };
      const inner = flatten(section?.map, depth + 1);
      const root = inner.sourceRoot
        ? inner.sourceRoot.replace(/\/?$/, "/")
        : "";
      const sourceBase = out.sources.length;
      const nameBase = out.names.length;
      out.sources.push(
        ...inner.sources.map((s) =>
          root && !/^[a-z]+:/i.test(s) ? root + s : s,
        ),
      );
      out.sourcesContent.push(
        ...inner.sources.map((_, i) => inner.sourcesContent[i] ?? null),
      );
      out.names.push(...inner.names);
      const lineOffset = offset.line ?? 0;
      const columnOffset = offset.column ?? 0;
      if (
        !Number.isInteger(lineOffset) ||
        !Number.isInteger(columnOffset) ||
        lineOffset < 0 ||
        columnOffset < 0 ||
        lineOffset > LINES_MAX ||
        columnOffset > COLUMN_MAX
      )
        throw new SourceMapError("a section's offset is out of range");
      const decoded = decodeMappings(inner.mappings);
      segmentCount += decoded.reduce((n, l) => n + l.length, 0);
      if (segmentCount > SEGMENTS_MAX)
        throw new SourceMapError("too many segments to flatten");
      if (lineOffset + decoded.length > LINES_MAX)
        throw new SourceMapError("too many lines");
      decoded.forEach((segments, i) => {
        const at = lineOffset + i;
        while (lines.length <= at) lines.push([]);
        for (const seg of segments) {
          const moved: Segment = [seg[0] + (i === 0 ? columnOffset : 0)];
          if (seg.length >= 4) moved.push(seg[1] + sourceBase, seg[2], seg[3]);
          if (seg.length >= 5) moved.push(seg[4] + nameBase);
          lines[at].push(moved);
        }
      });
    }
    for (const segments of lines) segments.sort((a, b) => a[0] - b[0]);
    out.mappings = encodeMappings(lines);
    return out;
  }
  if (typeof m.mappings !== "string") throw new SourceMapError("no mappings");
  const sources = strings(m.sources);
  const content = Array.isArray(m.sourcesContent) ? m.sourcesContent : [];
  return {
    sources,
    names: strings(m.names),
    mappings: m.mappings,
    sourceRoot: typeof m.sourceRoot === "string" ? m.sourceRoot : "",
    sourcesContent: sources.map((_, i) =>
      typeof content[i] === "string" ? (content[i] as string) : null,
    ),
  };
}

/** A row of errors.source_files, before its app and debug ID. */
export interface FileRow {
  kind: "map" | "source";
  name: string;
  content: string;
}

/** The largest map row and source row intake reads (intake/symbolicate.ts). */
export const MAP_ROW_MAX = 16 * 1024 * 1024;
export const SOURCE_ROW_MAX = 4 * 1024 * 1024;

/**
 * A flat map as the rows the errors box reads. A map too large for intake
 * gives no rows, and a source too large for it is left out, its frames
 * mapped without context.
 */
export function mapRows(url: string, map: FlatMap): FileRow[] {
  const rows: FileRow[] = [
    {
      kind: "map",
      name: url,
      content: JSON.stringify({
        version: 3,
        sources: map.sources,
        names: map.names,
        mappings: map.mappings,
        sourceRoot: map.sourceRoot,
      }),
    },
  ];
  if (Buffer.byteLength(rows[0].content) > MAP_ROW_MAX) return [];
  let lineCount = 1;
  for (
    let i = map.mappings.indexOf(";");
    i !== -1;
    i = map.mappings.indexOf(";", i + 1)
  )
    if (++lineCount > LINES_MAX) return [];
  map.sourcesContent.forEach((text, i) => {
    if (text !== null && Buffer.byteLength(text) <= SOURCE_ROW_MAX)
      rows.push({ kind: "source", name: String(i), content: text });
  });
  return rows;
}

const UUID =
  /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** A debug ID as ClickHouse's UUID takes it, or null when it is not one. */
export function debugIdOf(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const id = v.trim().toLowerCase();
  if (!UUID.test(id)) return null;
  const hex = id.replace(/-/g, "");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface ManifestFile {
  type?: string;
  url?: string;
  headers?: Record<string, string>;
}

/** A source map found in a bundle, with its debug ID, read when asked. */
export interface BundleMap {
  debugId: string;
  url: string;
  /** What it unpacks to. */
  size: number;
  /** The map, flat; null when it is not a map that can be read. */
  load(): FlatMap | null;
}

function header(f: ManifestFile, name: string): string | undefined {
  for (const [k, v] of Object.entries(f.headers ?? {}))
    if (k.toLowerCase() === name) return v;
  return undefined;
}

/** The manifest's largest size: it only names the files. */
const MANIFEST_MAX = 8 * 1024 * 1024;

/**
 * What one source map may unpack to, as its zip entry says. A map is
 * unpacked and parsed whole, so past this it is refused before either:
 * the bundle's total (UNPACKED_MAX in sentry-api.ts) alone would let one
 * map take it all.
 */
export const MAP_UNPACKED_MAX = 64 * 1024 * 1024;

/**
 * The source maps of an artifact bundle, each unpacked only when loaded;
 * its minified files are never unpacked. A map takes the debug ID of its
 * own entry, else that of the minified file that points at it.
 */
export function bundleMaps(entries: Map<string, ZipEntry>): BundleMap[] {
  const manifestFile = entries.get("manifest.json");
  if (!manifestFile)
    throw new SourceMapError("the bundle has no manifest.json");
  if (manifestFile.size > MANIFEST_MAX)
    throw new SourceMapError("manifest.json is too large");
  let manifest: { files?: Record<string, ManifestFile> };
  try {
    manifest = JSON.parse(manifestFile.read().toString("utf8"));
  } catch {
    throw new SourceMapError("manifest.json is not JSON");
  }
  const files = Object.entries(manifest.files ?? {});
  // The debug IDs minified files give the maps they point at, by URL.
  const pointed = new Map<string, string>();
  for (const [, f] of files) {
    if (f.type !== "minified_source" || !f.url) continue;
    const id = debugIdOf(header(f, "debug-id"));
    const target = header(f, "sourcemap");
    if (!id || !target) continue;
    const base = f.url.slice(0, f.url.lastIndexOf("/") + 1);
    pointed.set(/^[a-z]+:|^~\//i.test(target) ? target : base + target, id);
  }
  const out: BundleMap[] = [];
  for (const [path, f] of files) {
    if (f.type !== "source_map") continue;
    const url = f.url ?? path;
    const id = debugIdOf(header(f, "debug-id")) ?? pointed.get(url) ?? null;
    const entry = entries.get(path);
    if (!id || !entry) continue;
    if (entry.size > MAP_UNPACKED_MAX)
      throw new SourceMapError(
        `the source map ${url.slice(0, 200)} unpacks to ${(entry.size / 1024 / 1024).toFixed(1)} MB; a map may unpack to ${MAP_UNPACKED_MAX / 1024 / 1024} MB`,
      );
    out.push({
      debugId: id,
      url,
      size: entry.size,
      load() {
        try {
          return flatten(JSON.parse(entry.read().toString("utf8")));
        } catch (err) {
          if (err instanceof SourceMapError || err instanceof SyntaxError)
            return null;
          throw err;
        }
      },
    });
  }
  return out;
}
