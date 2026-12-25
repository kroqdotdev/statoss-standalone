import { parseStack } from "./stack.js";
import type { DebugImage, Event } from "./types.js";
import { isObject } from "./utils.js";

const NONE: ReadonlyMap<string, string> = new Map();

// The file each stack string names, so each is parsed once.
const fileOfStack = new Map<string, string | undefined>();
let lastIds: unknown;
let lastCount = -1;
let lastMap = NONE;

/**
 * Debug ids by the abs_path of the bundle they belong to, as Sentry's
 * getFilenameToDebugIdMap reads them. `sentry-cli sourcemaps inject` and
 * Sentry's bundler plugins put a snippet in each bundle that sets
 * `globalThis._sentryDebugIds[new Error().stack] = "<debug id>"`, so the
 * newest frame of each key ran in that bundle. Read again only when the
 * number of entries changes (or the object is replaced).
 */
export function debugIdsByFile(): ReadonlyMap<string, string> {
  const ids = (globalThis as { _sentryDebugIds?: unknown })._sentryDebugIds;
  if (!isObject(ids) || Array.isArray(ids)) return NONE;
  const keys = Object.keys(ids);
  if (ids === lastIds && keys.length === lastCount) return lastMap;
  const map = new Map<string, string>();
  for (const key of keys) {
    const id = ids[key];
    if (typeof id !== "string" || id === "") continue;
    if (!fileOfStack.has(key)) fileOfStack.set(key, newestFile(key));
    const file = fileOfStack.get(key);
    if (file) map.set(file, id);
  }
  lastIds = ids;
  lastCount = keys.length;
  lastMap = map;
  return map;
}

// As Sentry does: walking from the newest frame, the first that names a file.
function newestFile(stack: string): string | undefined {
  const frames = parseStack(stack);
  for (let i = frames.length - 1; i >= 0; i--) {
    const file = frames[i].abs_path;
    if (file) return file;
  }
  return undefined;
}

// Sentry's schema allows { values: [...] } or a bare list.
function valuesOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (isObject(value) && Array.isArray(value.values)) return value.values;
  return [];
}

/** The abs_path of every frame in the event's exceptions and threads. */
function framePaths(event: Event): Set<string> {
  const paths = new Set<string>();
  const holders = [...valuesOf(event.exception), ...valuesOf(event.threads)];
  for (const holder of holders) {
    if (!isObject(holder) || !isObject(holder.stacktrace)) continue;
    const frames = holder.stacktrace.frames;
    if (!Array.isArray(frames)) continue;
    for (const frame of frames) {
      if (isObject(frame) && typeof frame.abs_path === "string")
        paths.add(frame.abs_path);
    }
  }
  return paths;
}

/**
 * Adds `{ type: "sourcemap", code_file, debug_id }` to event.debug_meta.images
 * for each file in the event's frames that has a debug id, after the images
 * already there, so the server can map those frames to source. Never throws.
 */
export function addDebugImages(event: Event): void {
  try {
    const ids = debugIdsByFile();
    if (!ids.size) return;
    const meta: Record<string, unknown> = isObject(event.debug_meta)
      ? event.debug_meta
      : {};
    const images: unknown[] = Array.isArray(meta.images)
      ? [...meta.images]
      : [];
    const named = new Set<unknown>();
    for (const image of images) {
      if (isObject(image) && image.type === "sourcemap")
        named.add(image.code_file);
    }
    const before = images.length;
    for (const path of framePaths(event)) {
      const id = ids.get(path);
      if (id !== undefined && !named.has(path))
        images.push({ type: "sourcemap", code_file: path, debug_id: id });
    }
    if (images.length > before)
      event.debug_meta = { ...meta, images: images as DebugImage[] };
  } catch {
    // A malformed _sentryDebugIds or event costs the images, nothing more.
  }
}
