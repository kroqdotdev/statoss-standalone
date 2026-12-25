import type { StackFrame } from "./types.js";

const MAX_FRAMES = 50;
const MAX_LINE = 1024;
const UNKNOWN_FUNCTION = "?";

const V8_LINE = /^\s*at /;

// Frames from dependencies, runtimes, browser extensions and this SDK.
const NOT_IN_APP = new RegExp(
  [
    String.raw`(?:^|[/\\])node_modules[/\\]`,
    String.raw`^(?:node|ext|internal|native|chrome|resource|bun):`,
    String.raw`^internal[/\\]`,
    String.raw`^(?:native|unknown|<anonymous>|\[native code\])$`,
    String.raw`^(?:chrome|moz|safari|safari-web|ms-browser)-extension:`,
    String.raw`^webkit-masked-url:`,
    String.raw`[/\\]@statoss[/\\]sdk(?:[/\\@]|$)`,
    String.raw`[/\\]registry\.npmjs\.org[/\\]`,
    String.raw`^https?:\/\/(?:jsr\.io|deno\.land|esm\.sh|unpkg\.com|cdn\.jsdelivr\.net|cdn\.skypack\.dev)\/`,
  ].join("|"),
  "i",
);

/**
 * Parses a stack string from V8 (Chrome, Edge, Node, Deno, Bun, workers),
 * SpiderMonkey (Firefox) or JavaScriptCore (Safari) into Sentry frames,
 * oldest first, keeping the 50 closest to the throw.
 */
export function parseStack(stack: unknown): StackFrame[] {
  if (typeof stack !== "string" || stack === "") return [];
  const lines = stack.split("\n");
  const v8 = lines.some((line) => V8_LINE.test(line));
  const frames: StackFrame[] = [];
  for (const line of lines) {
    if (frames.length >= MAX_FRAMES) break;
    if (line.length > MAX_LINE) continue;
    const frame = v8 ? parseV8Line(line) : parseGeckoLine(line);
    if (frame) frames.push(frame);
  }
  return frames.reverse();
}

// "    at fn (location)", "    at location", "    at async fn (location)"
function parseV8Line(line: string): StackFrame | undefined {
  const m = /^\s*at (?:async )?(.*)$/.exec(line);
  if (!m) return undefined;
  const rest = m[1].trim();
  let fn: string | undefined;
  let location = rest;
  if (rest.endsWith(")")) {
    const open = rest.indexOf(" (");
    if (open > 0) {
      fn = rest.slice(0, open);
      location = rest.slice(open + 2, -1);
    }
  }
  if (location.startsWith("eval at ")) {
    // The frame ran in eval'd code: point at the call site that made it.
    const origin = /\((\S+?):(\d+):(\d+)\)/.exec(location);
    if (origin) return makeFrame(fn, origin[1], origin[2], origin[3]);
  }
  const at = /^(.*?):(\d+)(?::(\d+))?$/.exec(location);
  return at ? makeFrame(fn, at[1], at[2], at[3]) : makeFrame(fn, location);
}

// "fn@location" (Firefox, Safari); "async*fn@...", "async fn@...", "@location"
function parseGeckoLine(line: string): StackFrame | undefined {
  const at = line.indexOf("@");
  if (at < 0) return undefined;
  let fn = line.slice(0, at).trim();
  const location = line.slice(at + 1).trim();
  if (!location) return undefined;
  const star = fn.lastIndexOf("*");
  if (star >= 0) fn = fn.slice(star + 1);
  if (fn.startsWith("async ")) fn = fn.slice(6);
  if (location === "[native code]") return makeFrame(fn, location);
  // "url line 28 > eval:1:29": code run by eval or new Function, at line 28 of url.
  const evalled = /^(\S+) line (\d+) > /.exec(location);
  if (evalled) return makeFrame(fn || "eval", evalled[1], evalled[2]);
  const m = /^(.*?):(\d+)(?::(\d+))?$/.exec(location);
  return m ? makeFrame(fn, m[1], m[2], m[3]) : undefined;
}

/** A frame for a bare location, such as a browser error event's file and line. */
export function frameAt(
  location: string,
  line?: number,
  column?: number,
): StackFrame | undefined {
  return makeFrame(undefined, location, line?.toString(), column?.toString());
}

function makeFrame(
  fn: string | undefined,
  location: string,
  line?: string,
  column?: string,
): StackFrame | undefined {
  if (!location) return undefined;
  let filename = location;
  let absPath = location;
  if (/^https?:\/\//i.test(location)) {
    filename =
      location.replace(/^https?:\/\/[^/]*/i, "").replace(/[?#].*$/, "") || "/";
  } else if (location.startsWith("file://")) {
    const path = location.replace(/^file:\/\//, "");
    filename = safeDecode(path);
    absPath = filename;
  }
  const lineno = line ? parseInt(line, 10) || undefined : undefined;
  const colno = column ? parseInt(column, 10) || undefined : undefined;
  const frame: StackFrame = {
    filename,
    abs_path: absPath,
    function: !fn || fn === "<anonymous>" ? UNKNOWN_FUNCTION : fn,
  };
  if (lineno !== undefined) frame.lineno = lineno;
  if (colno !== undefined) frame.colno = colno;
  frame.in_app = lineno !== undefined && !NOT_IN_APP.test(absPath);
  return frame;
}

function safeDecode(path: string): string {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}
