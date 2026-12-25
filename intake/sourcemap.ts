/**
 * Source maps, version 3 (ECMA-426): where a place in a minified file came
 * from. A map keeps its `mappings` text and where each generated line
 * starts in it; a line is decoded only when a lookup first needs it, into
 * a small index (every STEP segments, where decoding can resume), so a big
 * map costs little more than its text. Index maps (`sections`) are not
 * read: the app flattens them on upload.
 */

export class SourceMapError extends Error {}

/** Where a generated place came from. */
export interface Original {
  /** The index into `sources`. */
  source: number;
  /**
   * From 1, as Sentry's frames count lines (`lineno`) and columns
   * (`colno`): the segment's own place, not moved by how far into it the
   * generated column was, as Sentry and Node's stack traces read it.
   */
  line: number;
  column: number;
  /** The index into `names`, or -1 when the mapping has none. */
  name: number;
}

/**
 * The most generated lines a map may have: each costs 8 bytes before any
 * is indexed, so this keeps a map's tables to 8 MB however its text looks.
 */
export const LINES_MAX = 1_000_000;

/** The index keeps one entry every this many segments of a line. */
const STEP = 32;
/** An entry: offset, column before, column at, then source, line, column and name before. */
const ENTRY = 7;
const COMMA = 44;

const BASE64 = new Int8Array(128).fill(-1);
for (const [i, c] of [
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/",
].entries())
  BASE64[c.charCodeAt(0)] = i;

export class SourceMap {
  /** With `sourceRoot` put in front; empty for a null source. */
  readonly sources: string[];
  readonly names: string[];
  private mappings: string;
  /** Where each generated line starts in `mappings`; the last is one past the end. */
  private lines: Int32Array;
  /** Per line, once indexed, its first entry; the last is the count. */
  private first: Int32Array;
  private entries = new Int32Array(ENTRY * 64);
  private count = 0;
  /** Lines indexed so far: 0 up to this one. */
  private known = 0;
  private broken = false;
  private fixed: number;
  // Where indexing left the fields, at the end of the last line indexed:
  // a lookup moves the decoder's own fields, so indexing keeps its own.
  private carrySrc = 0;
  private carryLine = 0;
  private carryColumn = 0;
  private carryName = 0;
  // The decoder's place and the fields in effect.
  private pos = 0;
  private col = 0;
  private src = 0;
  private line = 0;
  private column = 0;
  private name = 0;

  private constructor(mappings: string, sources: string[], names: string[]) {
    this.mappings = mappings;
    this.sources = sources;
    this.names = names;
    let n = 1;
    for (
      let i = mappings.indexOf(";");
      i !== -1;
      i = mappings.indexOf(";", i + 1)
    )
      n++;
    if (n > LINES_MAX) throw new SourceMapError("too many lines");
    this.lines = new Int32Array(n + 1);
    n = 1;
    for (
      let i = mappings.indexOf(";");
      i !== -1;
      i = mappings.indexOf(";", i + 1)
    )
      this.lines[n++] = i + 1;
    this.lines[n] = mappings.length + 1;
    this.first = new Int32Array(n + 1);
    this.fixed =
      mappings.length +
      this.lines.byteLength +
      this.first.byteLength +
      [...sources, ...names].reduce((sum, s) => sum + stringBytes(s), 0);
  }

  /** A map from its JSON text. */
  static parse(json: string): SourceMap {
    let raw: unknown;
    try {
      raw = JSON.parse(json);
    } catch {
      throw new SourceMapError("not JSON");
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw new SourceMapError("not an object");
    const map = raw as Record<string, unknown>;
    if (map.version !== 3) throw new SourceMapError("not version 3");
    if (map.sections !== undefined)
      throw new SourceMapError("an index map, not flattened");
    const { mappings, sources } = map;
    const names = map.names ?? [];
    if (
      typeof mappings !== "string" ||
      !Array.isArray(sources) ||
      !Array.isArray(names)
    )
      throw new SourceMapError("no mappings, sources or names");
    const root = typeof map.sourceRoot === "string" ? map.sourceRoot : "";
    return new SourceMap(
      mappings,
      sources.map((s) => withRoot(root, s)),
      names.map((s) => (typeof s === "string" ? s : "")),
    );
  }

  /** About what the map holds in memory, which grows as lines are indexed. */
  get bytes(): number {
    return this.fixed + this.entries.byteLength;
  }

  /**
   * Where the generated `lineno` and `colno` came from, both counted from
   * 1 as Sentry's frames count them (the spec counts from 0). The answer
   * is the segment that starts at or before the column on the same line;
   * null before a line's first segment, in a segment that maps to nothing,
   * and for a map that turned out broken.
   */
  lookup(lineno: number, colno: number): Original | null {
    const line = lineno - 1;
    const col = colno - 1;
    if (
      this.broken ||
      !Number.isInteger(line) ||
      !Number.isInteger(col) ||
      line < 0 ||
      col < 0 ||
      line >= this.first.length - 1
    )
      return null;
    try {
      while (this.known <= line) this.index(this.known++);
      return this.find(line, col);
    } catch (e) {
      if (!(e instanceof SourceMapError)) throw e;
      this.broken = true;
      return null;
    }
  }

  /**
   * Decodes a line once, keeping an entry every STEP segments. The other
   * fields carry over from where the line before ended, so lines are
   * indexed in order, whatever lookups did in between.
   */
  private index(line: number): void {
    const end = this.lines[line + 1] - 1;
    this.pos = this.lines[line];
    this.col = 0;
    this.src = this.carrySrc;
    this.line = this.carryLine;
    this.column = this.carryColumn;
    this.name = this.carryName;
    this.first[line] = this.count;
    let k = 0;
    while (this.pos < end) {
      if (this.mappings.charCodeAt(this.pos) === COMMA) {
        this.pos++;
        continue;
      }
      const at = this.pos;
      const before = this.col;
      const { src, line: l, column, name } = this;
      this.segment(end);
      if (k++ % STEP) continue;
      if ((this.count + 1) * ENTRY > this.entries.length) {
        const grown = new Int32Array(this.entries.length * 2);
        grown.set(this.entries);
        this.entries = grown;
      }
      const e = this.count++ * ENTRY;
      this.entries[e] = at;
      this.entries[e + 1] = before;
      this.entries[e + 2] = this.col;
      this.entries[e + 3] = src;
      this.entries[e + 4] = l;
      this.entries[e + 5] = column;
      this.entries[e + 6] = name;
    }
    this.first[line + 1] = this.count;
    this.carrySrc = this.src;
    this.carryLine = this.line;
    this.carryColumn = this.column;
    this.carryName = this.name;
  }

  /** The last segment at or before `col`: the index's last entry there, then on. */
  private find(line: number, col: number): Original | null {
    const e = this.entries;
    let lo = this.first[line];
    let hi = this.first[line + 1] - 1;
    if (hi < lo || e[lo * ENTRY + 2] > col) return null;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (e[mid * ENTRY + 2] <= col) lo = mid;
      else hi = mid - 1;
    }
    const at = lo * ENTRY;
    this.pos = e[at];
    this.col = e[at + 1];
    this.src = e[at + 3];
    this.line = e[at + 4];
    this.column = e[at + 5];
    this.name = e[at + 6];
    const end = this.lines[line + 1] - 1;
    let found: Original | null = null;
    while (this.pos < end) {
      if (this.mappings.charCodeAt(this.pos) === COMMA) {
        this.pos++;
        continue;
      }
      const fields = this.segment(end);
      if (this.col > col) break;
      found =
        fields === 1
          ? null
          : {
              source: this.src,
              line: this.line + 1,
              column: this.column + 1,
              name:
                fields === 5 && this.name >= 0 && this.name < this.names.length
                  ? this.name
                  : -1,
            };
    }
    if (
      found &&
      (found.source < 0 ||
        found.source >= this.sources.length ||
        found.line < 1 ||
        found.column < 1)
    )
      return null;
    return found;
  }

  /**
   * Decodes the segment at `pos`: 1, 4 or 5 fields, each relative to the
   * same field before it (the column to the line's previous segment).
   */
  private segment(end: number): number {
    this.col += this.vlq(end);
    if (!this.more(end)) return 1;
    this.src += this.vlq(end);
    this.line += this.vlq(end);
    this.column += this.vlq(end);
    if (!this.more(end)) return 4;
    this.name += this.vlq(end);
    // Fields past the fifth mean nothing yet.
    while (this.more(end)) this.vlq(end);
    return 5;
  }

  private more(end: number): boolean {
    return this.pos < end && this.mappings.charCodeAt(this.pos) !== COMMA;
  }

  /** One Base64 VLQ: 5 bits a digit, low bits first, the first bit the sign. */
  private vlq(end: number): number {
    let value = 0;
    let shift = 0;
    let digit: number;
    do {
      if (this.pos >= end) throw new SourceMapError("cut off segment");
      const c = this.mappings.charCodeAt(this.pos++);
      digit = c < 128 ? BASE64[c] : -1;
      if (digit < 0) throw new SourceMapError("not Base64 VLQ");
      value += (digit & 31) * 2 ** shift;
      shift += 5;
      if (shift > 35) throw new SourceMapError("VLQ too long");
    } while (digit & 32);
    const n = Math.floor(value / 2);
    return value % 2 ? -n : n;
  }
}

/**
 * A source with `sourceRoot` in front, as browsers and Sentry read it:
 * not in front of a URL or an absolute path.
 */
function withRoot(root: string, source: unknown): string {
  if (typeof source !== "string") return "";
  if (!root || /^[a-z][a-z0-9+.-]*:/i.test(source) || source.startsWith("/"))
    return source;
  return root.endsWith("/") ? root + source : `${root}/${source}`;
}

/** About what a string holds: one byte a character, two past Latin-1. */
export function stringBytes(s: string): number {
  return 16 + (/[Ā-￿]/.test(s) ? 2 : 1) * s.length;
}
