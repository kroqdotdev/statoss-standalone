/**
 * Source map mappings: base64 VLQ, one generated line at a time. A
 * segment is its generated column, then optionally the source, the
 * original line and column, then optionally the name. As written, the
 * column is relative to the segment before it on the line, and the rest
 * to the segment before it anywhere.
 */

export class MapError extends Error {}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const VALUE = new Int8Array(128).fill(-1);
for (let i = 0; i < B64.length; i++) VALUE[B64.charCodeAt(i)] = i;

export type Segment = number[];

/** One line's segments, each value as written (relative). */
export function decodeLine(text: string): Segment[] {
  const out: Segment[] = [];
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 44 /* , */) {
      i++;
      continue;
    }
    const seg: Segment = [];
    while (i < text.length && text.charCodeAt(i) !== 44) {
      let value = 0;
      let scale = 1;
      let digit: number;
      do {
        if (i >= text.length) throw new MapError("mappings end mid-value");
        const c = text.charCodeAt(i++);
        digit = c < 128 ? VALUE[c] : -1;
        if (digit < 0)
          throw new MapError("mappings hold a character that is not base64");
        value += (digit & 31) * scale;
        scale *= 32;
      } while (digit & 32);
      const half = Math.floor(value / 2);
      seg.push(value % 2 === 1 ? -half : half);
    }
    out.push(seg);
  }
  return out;
}

function encodeValue(n: number): string {
  let v = n < 0 ? -n * 2 + 1 : n * 2;
  let out = "";
  do {
    let digit = v % 32;
    v = Math.floor(v / 32);
    if (v > 0) digit += 32;
    out += B64[digit];
  } while (v > 0);
  return out;
}

/** One line's segments back to text, each value as given (relative). */
export function encodeLine(segments: Segment[]): string {
  return segments.map((seg) => seg.map(encodeValue).join("")).join(",");
}

/** Every line's segments with absolute values. */
export function decodeMappings(mappings: string): Segment[][] {
  const at = [0, 0, 0, 0];
  return mappings.split(";").map((text) => {
    let column = 0;
    return decodeLine(text).map((seg) => {
      column += seg[0];
      const abs: Segment = [column];
      for (let k = 1; k < seg.length && k < 5; k++) {
        at[k - 1] += seg[k];
        abs.push(at[k - 1]);
      }
      return abs;
    });
  });
}

/** Lines of absolute segments back to a mappings string. */
export function encodeMappings(lines: Segment[][]): string {
  const at = [0, 0, 0, 0];
  return lines
    .map((segments) => {
      let column = 0;
      return encodeLine(
        segments.map((seg) => {
          const rel: Segment = [seg[0] - column];
          column = seg[0];
          for (let k = 1; k < seg.length && k < 5; k++) {
            rel.push(seg[k] - at[k - 1]);
            at[k - 1] = seg[k];
          }
          return rel;
        }),
      );
    })
    .join(";");
}

/**
 * Mappings with two lines put in at a place of the generated file, as
 * "\n" + a line + "\n" written there: what stood on that line from the
 * place on moves two lines down, to the start of its line.
 */
export function insertTwoLines(
  mappings: string,
  line: number,
  column: number,
): string {
  const lines = mappings.split(";");
  // Nothing is mapped at or after the place.
  if (line >= lines.length) return mappings;
  if (column === 0) {
    lines.splice(line, 0, "", "");
    return lines.join(";");
  }
  const segments = decodeLine(lines[line]);
  let at = 0;
  let k = 0;
  for (; k < segments.length; k++) {
    if (at + segments[k][0] >= column) break;
    at += segments[k][0];
  }
  const before = segments.slice(0, k);
  const after = segments.slice(k);
  // Only the first moved segment's column changes: it now starts its line.
  // Every other value stays relative to the segment before it, which is
  // still the one before it.
  if (after.length > 0)
    after[0] = [at + after[0][0] - column, ...after[0].slice(1)];
  lines.splice(line, 1, encodeLine(before), "", encodeLine(after));
  return lines.join(";");
}

/** The most sections an index map may have, as the server flattens them. */
const SECTIONS_MAX = 1_000;

/**
 * An index map's sections made into one map, as StatOSS does on upload:
 * each section's sources, names and segments moved by its offset.
 */
export function flattenIndexMap(
  map: Record<string, unknown>,
): Record<string, unknown> {
  const sections = map.sections as unknown[];
  if (sections.length > SECTIONS_MAX) throw new MapError("too many sections");
  const sources: string[] = [];
  const sourcesContent: Array<string | null> = [];
  const names: string[] = [];
  const lines: Segment[][] = [];
  for (const raw of sections) {
    const section = (raw ?? {}) as {
      offset?: { line?: unknown; column?: unknown };
      map?: unknown;
    };
    const inner = section.map as Record<string, unknown> | undefined;
    if (!inner || typeof inner !== "object")
      throw new MapError("a section has no map of its own");
    if (Array.isArray(inner.sections)) throw new MapError("nested sections");
    if (typeof inner.mappings !== "string")
      throw new MapError("a section's map has no mappings");
    const lineOffset = Number(section.offset?.line ?? 0);
    const columnOffset = Number(section.offset?.column ?? 0);
    if (
      !Number.isInteger(lineOffset) ||
      !Number.isInteger(columnOffset) ||
      lineOffset < 0 ||
      columnOffset < 0
    )
      throw new MapError("a section's offset is not a place");
    const innerSources = Array.isArray(inner.sources) ? inner.sources : [];
    const innerContent = Array.isArray(inner.sourcesContent)
      ? inner.sourcesContent
      : [];
    const innerNames = Array.isArray(inner.names) ? inner.names : [];
    const root =
      typeof inner.sourceRoot === "string" && inner.sourceRoot !== ""
        ? inner.sourceRoot.replace(/\/?$/, "/")
        : "";
    const sourceBase = sources.length;
    const nameBase = names.length;
    innerSources.forEach((s, i) => {
      const source = typeof s === "string" ? s : "";
      sources.push(root && !/^[a-z]+:/i.test(source) ? root + source : source);
      const content = innerContent[i];
      sourcesContent.push(typeof content === "string" ? content : null);
    });
    for (const n of innerNames) names.push(typeof n === "string" ? n : "");
    decodeMappings(inner.mappings).forEach((segments, i) => {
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
  const out: Record<string, unknown> = { version: 3 };
  if (typeof map.file === "string") out.file = map.file;
  out.sources = sources;
  if (sourcesContent.some((c) => c !== null))
    out.sourcesContent = sourcesContent;
  out.names = names;
  out.mappings = encodeMappings(lines);
  return out;
}
