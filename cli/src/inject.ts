import { createHash } from "node:crypto";
import { flattenIndexMap, insertTwoLines, MapError } from "./mappings.ts";

/**
 * Debug IDs as sentry-cli's `sourcemaps inject` gives them (checked
 * against 2.58.4): a snippet that files the ID under the bundle's stack
 * in globalThis._sentryDebugIds, which @statoss/sdk and Sentry's SDKs
 * read, a `//# debugId=` comment at the end, and debug_id in the map. The
 * snippet goes on a line of its own after any hashbang, leading comments
 * and directives such as "use client", and the map moves with it.
 */

const SNIPPET =
  '!function(){try{var e="undefined"!=typeof window?window:"undefined"!=typeof global?global:"undefined"!=typeof globalThis?globalThis:"undefined"!=typeof self?self:{},n=(new e.Error).stack;n&&(e._sentryDebugIds=e._sentryDebugIds||{},e._sentryDebugIds[n]="__SENTRY_DEBUG_ID__")}catch(e){}}();';

export function snippet(debugId: string): string {
  return SNIPPET.replace("__SENTRY_DEBUG_ID__", debugId);
}

const UUID =
  /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** A debug ID, lower case with dashes; null when it is not one. */
export function debugIdOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim().toLowerCase();
  if (!UUID.test(id)) return null;
  const hex = id.replace(/-/g, "");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The debug ID sentry-cli derives from bytes (the map's, or the file's
 * when it has none): the first 16 bytes of their SHA-1 as a version 5
 * UUID, so the same build gets the same ID.
 */
export function debugIdFromBytes(bytes: Uint8Array): string {
  const b = createHash("sha1").update(bytes).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  return debugIdOf(b.toString("hex"))!;
}

const DEBUG_ID_LINE = /^\/\/# debugId=(\S+)\s*$/;
const MAP_LINE = /^\/\/[#@] sourceMappingURL=(\S*)\s*$/;

/** The lines from the end, with where each starts, until `stop` says so. */
function lastLine<T>(
  code: string,
  read: (line: string, start: number) => T | null,
): T | null {
  let end = code.length;
  while (end > 0) {
    const start = code.lastIndexOf("\n", end - 1) + 1;
    const found = read(code.slice(start, end), start);
    if (found !== null) return found;
    end = start - 1;
  }
  return null;
}

/** The debug ID a file carries in its `//# debugId=` comment, or null. */
export function carriedDebugId(code: string): string | null {
  return lastLine(code, (line) => {
    const m = DEBUG_ID_LINE.exec(line);
    return m ? debugIdOf(m[1]) : null;
  });
}

export interface MapReference {
  url: string;
  /** Where the URL stands in the code. */
  start: number;
  end: number;
}

/** The file's last sourceMappingURL comment, or null. */
export function sourceMappingUrl(code: string): MapReference | null {
  return lastLine(code, (line, start) => {
    const m = MAP_LINE.exec(line);
    if (!m || m[1] === "") return null;
    const at = start + line.indexOf("=") + 1;
    return { url: m[1], start: at, end: at + m[1].length };
  });
}

const DIRECTIVE = /^(["'])use [\w-]+\1[ \t]*(;|(?=\r?\n|$))/;

/**
 * Where the snippet goes: after a hashbang line, then whitespace and
 * comments, then directives ("use strict", 'use client') with the
 * whitespace after them, as sentry-cli places it.
 */
export function injectionPoint(code: string): number {
  let i = 0;
  if (code.startsWith("#!")) {
    const nl = code.indexOf("\n");
    i = nl === -1 ? code.length : nl + 1;
  }
  const skipSpace = () => {
    while (i < code.length && /\s/.test(code[i])) i++;
  };
  for (;;) {
    skipSpace();
    if (code.startsWith("//", i)) {
      const nl = code.indexOf("\n", i);
      i = nl === -1 ? code.length : nl + 1;
    } else if (code.startsWith("/*", i)) {
      const close = code.indexOf("*/", i + 2);
      if (close === -1) break;
      i = close + 2;
    } else break;
  }
  for (;;) {
    const m = DIRECTIVE.exec(code.slice(i, i + 200));
    if (!m) break;
    i += m[0].length;
    skipSpace();
  }
  return i;
}

export interface Injected {
  code: string;
  /** The place the two lines went in, as the map counts it (from 0). */
  line: number;
  column: number;
}

/**
 * The file with the snippet put in and the debugId comment added. Lines
 * are counted by "\n", and columns in UTF-16 units, as maps count them.
 */
export function injectCode(code: string, debugId: string): Injected {
  const at = injectionPoint(code);
  const head = code.slice(0, at);
  let line = 0;
  for (let k = head.indexOf("\n"); k !== -1; k = head.indexOf("\n", k + 1))
    line++;
  const column = at - (head.lastIndexOf("\n") + 1);
  return {
    code: `${head}\n${snippet(debugId)}\n${code.slice(at)}\n//# debugId=${debugId}\n`,
    line,
    column,
  };
}

const placeOf = (o: unknown): [number, number] => {
  const offset = (o ?? {}) as { line?: unknown; column?: unknown };
  return [Number(offset.line ?? 0), Number(offset.column ?? 0)];
};

/**
 * The map of an injected file: its mappings moved by the two lines put
 * in at (line, column), and its debug_id set. An index map keeps its
 * sections when they all start at or after the place, and is flattened
 * into one map otherwise.
 */
export function injectMap(
  map: Record<string, unknown>,
  line: number,
  column: number,
  debugId: string,
): Record<string, unknown> {
  let out: Record<string, unknown>;
  if (Array.isArray(map.sections)) {
    const after = map.sections.every((s) => {
      const [l, c] = placeOf((s as { offset?: unknown })?.offset);
      return l > line || (l === line && c >= column);
    });
    if (after) {
      out = {
        ...map,
        sections: map.sections.map((s) => {
          const section = s as Record<string, unknown>;
          const [l, c] = placeOf(section.offset);
          return {
            ...section,
            offset:
              l > line
                ? { line: l + 2, column: c }
                : { line: l + 2, column: c - column },
          };
        }),
      };
    } else {
      const flat = flattenIndexMap(map);
      out = {
        ...flat,
        mappings: insertTwoLines(flat.mappings as string, line, column),
      };
    }
  } else {
    if (typeof map.mappings !== "string") throw new MapError("no mappings");
    out = { ...map, mappings: insertTwoLines(map.mappings, line, column) };
  }
  out.debug_id = debugId;
  return out;
}
