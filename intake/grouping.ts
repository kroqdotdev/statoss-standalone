import { createHash } from "node:crypto";
import type {
  GroupingRule,
  StoredException,
  StoredFrame,
  StoredGrouping,
} from "./event.ts";

/**
 * Which events are the same issue, and what an issue is called. Everything
 * here reads the event after
 * scrubbing, so no filtered value is hashed or shown.
 */

export interface GroupingInput {
  exceptions: StoredException[];
  fingerprint: string[];
  /** logentry.message, when the SDK sent a template. */
  template: string;
  /** The formatted message. */
  message: string;
  title: string;
}

const DEFAULT_VARIABLE = /^\{\{\s*default\s*\}\}$/i;

/** Parts a grouping keeps, each at most PART_MAX characters, all at most PARTS_BYTES. */
export const PARTS_MAX = 500;
export const PART_MAX = 512;
export const PARTS_BYTES = 64 * 1024;

export function groupingFor(input: GroupingInput): StoredGrouping {
  // Kept within bounds before they are stored or hashed, so a stack built
  // to be long cannot make the grouping, and the event, long.
  const fallback = defaultGrouping(input);
  const base = boundParts(fallback.parts);
  let rule: GroupingRule = fallback.rule;
  let parts = base;
  if (input.fingerprint.some((v) => !DEFAULT_VARIABLE.test(v))) {
    rule = "fingerprint";
    parts = boundParts(
      input.fingerprint.flatMap((v) => (DEFAULT_VARIABLE.test(v) ? base : [v])),
    );
  }
  return { rule, parts, hash: hashParts(parts) };
}

/**
 * The parts cut to what a grouping keeps: the first PARTS_MAX of them,
 * each cut to PART_MAX characters, stopping before the bytes pass
 * PARTS_BYTES. Parts within the bounds, which is every real event's, are
 * returned as they are.
 */
export function boundParts(parts: string[]): string[] {
  const out: string[] = [];
  let bytes = 0;
  for (const part of parts) {
    if (out.length >= PARTS_MAX) break;
    let p = part;
    if (p.length > PART_MAX) {
      p = p.slice(0, PART_MAX);
      if (/[\ud800-\udbff]$/.test(p)) p = p.slice(0, -1);
    }
    bytes += Buffer.byteLength(p);
    if (bytes > PARTS_BYTES) break;
    out.push(p);
  }
  return out;
}

function defaultGrouping(input: GroupingInput): {
  rule: GroupingRule;
  parts: string[];
} {
  const { exceptions } = input;
  if (exceptions.some((e) => e.frames.some((f) => f.inApp)))
    return {
      rule: "in_app_frames",
      parts: exceptions.flatMap((e) => [
        ...typePart(e),
        ...e.frames.filter((f) => f.inApp).map(framePart),
      ]),
    };
  if (exceptions.some((e) => e.frames.some(namesFunction)))
    return {
      rule: "frames",
      parts: exceptions.flatMap((e) => [
        ...typePart(e),
        ...e.frames.filter(namesFunction).map(framePart),
      ]),
    };
  if (exceptions.length)
    return {
      rule: "exception",
      parts: exceptions.flatMap((e) =>
        [e.type, stripValues(e.value)].filter(Boolean),
      ),
    };
  // A template has no values to take out; doing it anyway also covers
  // SDKs that send the formatted text as the template.
  const text = input.template || input.message;
  if (text) return { rule: "message", parts: [stripValues(text)] };
  return { rule: "title", parts: [input.title] };
}

function typePart(e: StoredException): string[] {
  return e.type ? [e.type] : [];
}

/** `<module or file> <function>`, without line numbers. */
function framePart(f: StoredFrame): string {
  const where = f.module
    ? stripHashParts(f.module)
    : normalizeFile(f.file || f.path);
  return `${where} ${groupingFunction(f)}`.trim();
}

function namesFunction(f: StoredFrame): boolean {
  const fn = groupingFunction(f);
  return !!fn && fn !== "?" && fn !== "<anonymous>";
}

/**
 * A frame's function, except one a minifier's map mapped but could not
 * name: that is still the minified name, which changes with each build.
 */
function groupingFunction(f: StoredFrame): string {
  return f.minified?.unnamed ? "" : f.function;
}

/** The first 8 bytes of the parts' SHA-256, as an unsigned 64-bit number. */
export function hashParts(parts: string[]): string {
  return createHash("sha256")
    .update(parts.join("\n"))
    .digest()
    .readBigUInt64BE(0)
    .toString();
}

/**
 * A file as it reads across builds and hosts: no query or fragment, no
 * origin (`https://cdn.example.com`, `app://`, `webpack://name`, `file://`),
 * and no build hashes or versions: `main.8f3a2b1c.js` reads `main.js`,
 * `/static/1.4.2/app.js` reads `/static/app.js`.
 */
export function normalizeFile(file: string): string {
  let f = file.split(/[?#]/)[0].replace(/\\/g, "/");
  f = f.replace(/^[a-z][a-z0-9+.-]{0,30}:\/\/[^/]*/i, "");
  const segments = f.split("/");
  const name = segments.pop() ?? "";
  const dirs = segments.filter((s) => !isHashDir(s));
  return [...dirs, stripHashParts(name)].join("/");
}

/** Drops the hash-like parts of a name split on dots and dashes. */
export function stripHashParts(name: string): string {
  const pieces = name.split(/([.-])/);
  let out = "";
  for (let i = 0; i < pieces.length; i += 2) {
    if (isHashPart(pieces[i])) continue;
    out += (out ? pieces[i - 1] : "") + pieces[i];
  }
  return out || name;
}

function isHashPart(part: string): boolean {
  if (part.length >= 7 && /^[0-9a-f]+$/i.test(part) && /\d/.test(part))
    return /[a-f]/i.test(part) || part.length >= 12;
  return (
    part.length >= 8 &&
    /^[A-Za-z0-9_]+$/.test(part) &&
    /\d/.test(part) &&
    /[a-z]/.test(part) &&
    /[A-Z]/.test(part)
  );
}

function isHashDir(segment: string): boolean {
  if (/^v?\d+(?:\.\d+)+$/.test(segment)) return true;
  if (isHashPart(segment)) return true;
  return (
    segment.length >= 16 &&
    /^[A-Za-z0-9_-]+$/.test(segment) &&
    /\d/.test(segment) &&
    /[a-z]/.test(segment) &&
    /[A-Z]/.test(segment)
  );
}

/**
 * Text with the values that differ between occurrences taken out: URLs,
 * emails, UUIDs, hex and numbers, each replaced by a placeholder. The
 * bounded repeats keep a long value from costing quadratic time.
 */
export function stripValues(text: string): string {
  let out = text;
  if (out.includes("://"))
    out = out.replace(/\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s"'<>()]+/gi, "<url>");
  if (out.includes("@"))
    out = out.replace(
      /[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,8}/g,
      "<email>",
    );
  return out
    .replace(
      /\b[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}\b/gi,
      "<uuid>",
    )
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    .replace(/\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{8,}\b/gi, "<hex>")
    .replace(/\d+(?:\.\d+)*/g, "<num>");
}

const TITLE_MAX = 200;

/**
 * `<type>: <first line of value>`, the type alone, the message's first
 * line, or `<unlabeled event>`.
 */
export function titleFor(
  exceptions: StoredException[],
  message: string,
): string {
  const main = exceptions.at(-1);
  if (main?.type) {
    const value = firstLine(main.value);
    return cutTitle(value ? `${main.type}: ${value}` : main.type);
  }
  const line = firstLine(message) || firstLine(main?.value ?? "");
  return line ? cutTitle(line) : "<unlabeled event>";
}

/**
 * The transaction when given, else the last in-app frame of the thrown
 * exception (else its last frame) as `<function> (<file or module>)`.
 */
export function culpritFor(
  transaction: string,
  exceptions: StoredException[],
  stacktrace: StoredFrame[],
): string {
  if (transaction) return transaction;
  const withFrames = [...exceptions].reverse().find((e) => e.frames.length);
  const frames = withFrames ? withFrames.frames : stacktrace;
  const frame = frames.findLast((f) => f.inApp) ?? frames.at(-1);
  if (!frame) return "";
  const where = displayFile(frame.file || frame.path) || frame.module;
  const fn = frame.function && frame.function !== "?" ? frame.function : "";
  if (fn && where) return `${fn} (${where})`;
  return fn || where;
}

/** A file for people to read: without its origin, query or fragment. */
function displayFile(file: string): string {
  return file.split(/[?#]/)[0].replace(/^(?:https?|file):\/\/[^/]*/i, "");
}

function firstLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t) return t;
  }
  return "";
}

function cutTitle(text: string): string {
  if (text.length <= TITLE_MAX) return text;
  let cut = text.slice(0, TITLE_MAX);
  // Do not leave half of a surrogate pair at the end.
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return cut;
}
