import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type { Values } from "./args.ts";
import { appFor, connect, ORG, slugOf, type Io } from "./context.ts";
import { CliError } from "./errors.ts";
import {
  carriedDebugId,
  debugIdFromBytes,
  debugIdOf,
  injectCode,
  injectMap,
  sourceMappingUrl,
} from "./inject.ts";
import { MapError } from "./mappings.ts";
import { chunkOptions, uploadBundle } from "./upload.ts";
import {
  END_BYTES,
  entryBytes,
  packEntry,
  writeZip,
  type ZipEntry,
} from "./zip.ts";

/**
 * statoss sourcemaps upload: the minified files under a directory and
 * their source maps, each pair given a debug ID (inject.ts), bundled and
 * uploaded to the Sentry-compatible API, where the server stores each map
 * under its debug ID.
 */

/** What a bundle's maps may unpack to together, as the server reads them. */
export const UNPACKED_MAX = 192 * 1024 * 1024;
/** The largest map the errors box reads, without its sources. */
export const MAP_ROW_MAX = 16 * 1024 * 1024;
/** The most generated lines a map may have and still be read. */
export const LINES_MAX = 1_000_000;
/** A bundle's size when the server does not say. */
const BUNDLE_MAX = 64 * 1024 * 1024;

const SCRIPT = /\.(?:c|m)?js$/;

/** A minified file and its map, ready to write and upload. */
export interface Pair {
  /** The minified file, from the directory, with forward slashes. */
  file: string;
  /** The map's name in the bundle, from the directory. */
  map: string;
  debugId: string;
  /** False when the file carried a debug ID already and is left alone. */
  injected: boolean;
  /** The map as uploaded. */
  mapBytes: Buffer;
  /** Why the server would not read the map, or null. */
  unreadable: string | null;
  /** What to write, map first. */
  writes: Array<{ path: string; data: string }>;
}

export interface Scan {
  pairs: Pair[];
  /** Scripts with no map, from the directory. */
  noMap: string[];
  /** Files left alone, and why. */
  problems: string[];
}

/** Whether a real path is the root or under it. */
function inside(realRoot: string, path: string): boolean {
  const rel = relative(realRoot, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * The scripts under a directory, by their real paths, each once. Links are
 * followed while they stay inside it (pnpm and Bazel outputs are links);
 * one that leads outside is left alone, and named in `problems`.
 */
function scripts(root: string, problems: string[]): string[] {
  const realRoot = realpathSync(root);
  const out = new Set<string>();
  const seen = new Set<string>([realRoot]);
  const stack = [realRoot];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "node_modules") continue;
      let path = join(dir, e.name);
      let isDir = e.isDirectory();
      let isFile = e.isFile();
      if (e.isSymbolicLink()) {
        let real: string;
        try {
          real = realpathSync(path);
        } catch {
          continue;
        }
        if (!inside(realRoot, real)) {
          if (SCRIPT.test(e.name) || statSync(real).isDirectory())
            problems.push(
              `${slashes(relative(realRoot, path))}: a link outside the directory; left alone.`,
            );
          continue;
        }
        const st = statSync(real);
        path = real;
        isDir = st.isDirectory();
        isFile = st.isFile();
      }
      if (isDir) {
        if (!seen.has(path)) {
          seen.add(path);
          stack.push(path);
        }
      } else if (isFile && SCRIPT.test(basename(path))) out.add(path);
    }
  }
  return [...out].sort();
}

const slashes = (p: string) => p.split(sep).join("/");

/** A data: URL's bytes, or null when it is not JSON this can read. */
function dataUrl(url: string): { bytes: Buffer; prefix: string } | null {
  const comma = url.indexOf(",");
  if (comma === -1) return null;
  const head = url.slice(5, comma).toLowerCase();
  if (!head.startsWith("application/json")) return null;
  const payload = url.slice(comma + 1);
  try {
    return head.split(";").includes("base64")
      ? {
          bytes: Buffer.from(payload, "base64"),
          prefix: url.slice(0, comma + 1),
        }
      : {
          bytes: Buffer.from(decodeURIComponent(payload), "utf8"),
          prefix: "data:application/json;base64,",
        };
  } catch {
    return null;
  }
}

/** Where a sourceMappingURL points on disk, or null when it cannot say. */
function mapPathOf(url: string, file: string, root: string): string | null {
  const bare = url.replace(/[?#].*$/, "");
  let path = bare;
  try {
    path = decodeURIComponent(bare);
  } catch {
    // Kept as written.
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) {
    // A full URL: the map is looked for beside the file, by its name.
    try {
      const name = basename(new URL(bare).pathname);
      return name ? join(dirname(file), name) : null;
    } catch {
      return null;
    }
  }
  if (path.startsWith("/")) return join(root, path);
  return resolve(dirname(file), path);
}

/**
 * Whether a map has no mappings, so no frame of its file maps anywhere:
 * an index map counts when each of its sections does.
 */
export function mapsNothing(map: Record<string, unknown>): boolean {
  if (Array.isArray(map.sections))
    return map.sections.every((s) => {
      const inner = (s as { map?: unknown } | null)?.map;
      return (
        !!inner &&
        typeof inner === "object" &&
        !Array.isArray(inner) &&
        !Array.isArray((inner as Record<string, unknown>).sections) &&
        typeof (inner as Record<string, unknown>).mappings === "string" &&
        mapsNothing(inner as Record<string, unknown>)
      );
    });
  return /^[;,]*$/.test(String(map.mappings));
}

/** Why the errors box would not read a map, mirroring the server's limits; null when it would. */
export function unreadableMap(map: Record<string, unknown>): string | null {
  // An index map is flattened by the server, and checked there.
  if (Array.isArray(map.sections)) return null;
  const mappings = String(map.mappings);
  const row = JSON.stringify({
    version: 3,
    sources: map.sources,
    names: map.names,
    mappings,
    sourceRoot: map.sourceRoot ?? "",
  });
  if (Buffer.byteLength(row) > MAP_ROW_MAX)
    return "is over 16 MiB without its sources, more than StatOSS reads";
  let lines = 1;
  for (
    let i = mappings.indexOf(";");
    i !== -1;
    i = mappings.indexOf(";", i + 1)
  )
    if (++lines > LINES_MAX)
      return "has more than a million lines, more than StatOSS reads";
  return null;
}

/**
 * Finds every .js, .mjs and .cjs file under `root` (node_modules left out)
 * with a source map: the one its last sourceMappingURL names, inline or a
 * file, else the file's name with .map. A map with no mappings counts as
 * none. Works out what injecting writes, and with `write` writes it as it
 * goes, so no more than one file's new text is held at a time.
 */
export function scan(root: string, write = false): Scan {
  const out: Scan = { pairs: [], noMap: [], problems: [] };
  const claimed = new Map<string, string>();
  root = realpathSync(root);
  for (const path of scripts(root, out.problems)) {
    const file = slashes(relative(root, path));
    const code = readFileSync(path, "utf8");
    const ref = sourceMappingUrl(code);
    let mapPath: string | null = null;
    let inline: { bytes: Buffer; prefix: string } | null = null;
    if (ref?.url.startsWith("data:")) {
      inline = dataUrl(ref.url);
      if (!inline) {
        out.problems.push(
          `${file}: its inline source map is not JSON this reads.`,
        );
        continue;
      }
    } else {
      const named = ref ? mapPathOf(ref.url, path, root) : null;
      if (named && existsSync(named) && statSync(named).isFile())
        mapPath = realpathSync(named);
      else if (existsSync(`${path}.map`)) mapPath = realpathSync(`${path}.map`);
      else if (ref) {
        out.problems.push(`${file}: its map ${ref.url} is not there.`);
        continue;
      } else {
        out.noMap.push(file);
        continue;
      }
    }
    // A map is rewritten with its file, so only one under the directory.
    if (mapPath !== null && !inside(root, mapPath)) {
      out.problems.push(
        `${file}: its map is outside the directory; left alone. Point the upload at a directory holding both.`,
      );
      continue;
    }
    const mapName =
      mapPath === null
        ? `${file}.map`
        : relative(root, mapPath).startsWith("..")
          ? basename(mapPath)
          : slashes(relative(root, mapPath));
    const bytes = inline ? inline.bytes : readFileSync(mapPath!);
    let map: Record<string, unknown>;
    try {
      map = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    } catch {
      out.problems.push(`${file}: its map ${mapName} is not JSON.`);
      continue;
    }
    if (
      !map ||
      typeof map !== "object" ||
      Array.isArray(map) ||
      (typeof map.mappings !== "string" && !Array.isArray(map.sections))
    ) {
      out.problems.push(`${file}: ${mapName} is not a source map.`);
      continue;
    }
    // A map that maps nothing is no map: Turbopack points its small loader
    // chunks at one such map, shared.
    if (mapsNothing(map)) {
      out.noMap.push(file);
      continue;
    }
    if (mapPath !== null) {
      const other = claimed.get(mapPath);
      if (other !== undefined) {
        out.problems.push(
          `${file}: its map is ${other}'s map too; left to ${other}.`,
        );
        continue;
      }
      claimed.set(mapPath, file);
    }
    const carried = carriedDebugId(code);
    if (carried) {
      out.pairs.push({
        file,
        map: mapName,
        debugId: carried,
        injected: false,
        mapBytes: bytes,
        unreadable: unreadableMap(map),
        writes: [],
      });
      continue;
    }
    const debugId =
      debugIdOf(map.debug_id) ??
      debugIdOf(map.debugId) ??
      debugIdFromBytes(bytes);
    const done = injectCode(code, debugId);
    let newMap: Record<string, unknown>;
    try {
      newMap = injectMap(map, done.line, done.column, debugId);
    } catch (err) {
      if (!(err instanceof MapError)) throw err;
      out.problems.push(
        `${file}: its map ${mapName} could not be read: ${err.message}.`,
      );
      continue;
    }
    const mapText = JSON.stringify(newMap);
    let newCode = done.code;
    const writes: Pair["writes"] = [];
    if (inline) {
      const at = sourceMappingUrl(newCode)!;
      newCode = `${newCode.slice(0, at.start)}${inline.prefix}${Buffer.from(mapText).toString("base64")}${newCode.slice(at.end)}`;
    } else {
      writes.push({ path: mapPath!, data: mapText });
    }
    writes.push({ path, data: newCode });
    if (write)
      for (const w of writes.splice(0)) replaceFile(root, w.path, w.data);
    out.pairs.push({
      file,
      map: mapName,
      debugId,
      injected: true,
      mapBytes: Buffer.from(mapText),
      unreadable: unreadableMap(newMap),
      writes,
    });
  }
  return out;
}

/** Writes a file whole or not at all, keeping its mode. */
function replaceFile(root: string, path: string, data: string): void {
  const tmp = `${path}.statoss-${process.pid}.tmp`;
  try {
    writeFileSync(tmp, data);
    chmodSync(tmp, statSync(path).mode);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    const why = (err as { code?: string }).code ?? (err as Error).message;
    throw new CliError(
      `Could not write ${slashes(relative(root, path))}: ${why}`,
    );
  }
}

export interface Bundle {
  zip: Buffer;
  maps: number;
}

export interface BundleMeta {
  project: string | null;
  release?: string;
  dist?: string;
}

/**
 * The maps in as few bundles as fit the limits: zipped under `zipped`,
 * unpacked under UNPACKED_MAX. A bundle holds only maps, each named by
 * its debug ID in the manifest, which is all the server reads.
 */
export function bundles(
  pairs: Pair[],
  meta: BundleMeta,
  zipped: number,
): { bundles: Bundle[]; tooLarge: string[] } {
  const out: Bundle[] = [];
  const tooLarge: string[] = [];
  let entries: ZipEntry[] = [];
  let files: Record<string, unknown> = {};
  let ids: string[] = [];
  let size = 0;
  let unpacked = 0;
  let manifestSize = 0;
  const close = () => {
    if (entries.length === 0) return;
    const manifest = {
      files,
      debug_id: debugIdFromBytes(Buffer.from(ids.sort().join("\n"))),
      org: ORG,
      ...(meta.project ? { project: meta.project } : {}),
      ...(meta.release ? { release: meta.release } : {}),
      ...(meta.dist ? { dist: meta.dist } : {}),
    };
    const manifestEntry = packEntry(
      "manifest.json",
      Buffer.from(JSON.stringify(manifest)),
    );
    out.push({
      zip: writeZip([...entries, manifestEntry]),
      maps: entries.length,
    });
    entries = [];
    files = {};
    ids = [];
    size = 0;
    unpacked = 0;
    manifestSize = 0;
  };
  // The manifest's own entry, and its JSON around the files.
  const fixed = 30 + 46 + 2 * "manifest.json".length + END_BYTES + 1024;
  for (const p of pairs) {
    const name = `files/_/_/${p.map}`;
    const record = {
      type: "source_map",
      url: `~/${p.map}`,
      headers: { "debug-id": p.debugId },
    };
    const recordSize =
      Buffer.byteLength(JSON.stringify(name)) +
      Buffer.byteLength(JSON.stringify(record)) +
      2;
    const entry = packEntry(name, p.mapBytes);
    const adds = entryBytes(entry);
    if (fixed + adds + recordSize > zipped || entry.size > UNPACKED_MAX) {
      tooLarge.push(p.map);
      continue;
    }
    if (
      fixed + size + manifestSize + adds + recordSize > zipped ||
      unpacked + entry.size > UNPACKED_MAX
    )
      close();
    entries.push(entry);
    files[name] = record;
    ids.push(`${p.debugId} ${p.map}`);
    size += adds;
    unpacked += entry.size;
    manifestSize += recordSize;
  }
  close();
  return { bundles: out, tooLarge };
}

function sizeText(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

export async function sourcemapsUpload(
  dir: string,
  values: Values,
  io: Io,
): Promise<number> {
  const root = resolve(io.cwd, dir);
  if (!existsSync(root) || !statSync(root).isDirectory())
    throw new CliError(`There is no directory ${dir}.`);
  const dry = values["dry-run"] === true;
  const release = values.release?.trim() || undefined;
  const dist = values.dist?.trim() || undefined;
  const { app } = await appFor(values, io, !dry);

  // Before any file changes: the key, the app and the server's limits.
  let client: ReturnType<typeof connect> | null = null;
  let slug: string | null = app;
  let zipped = BUNDLE_MAX;
  let options: Awaited<ReturnType<typeof chunkOptions>> | null = null;
  if (!dry) {
    client = connect(values, io);
    slug = await slugOf(client, app!);
    options = await chunkOptions(client);
    zipped = options.maxFileSize;
  }

  if (dry) io.out("Dry run: nothing is changed or uploaded.");
  const found = scan(root, !dry);
  for (const p of found.problems) io.err(p);
  // What is left out makes the run fail at the end, so a build that
  // ships without its maps does not pass unnoticed.
  let left = found.problems.length;
  const { pairs } = found;
  const injected = pairs.filter((p) => p.injected);
  const carried = pairs.filter((p) => !p.injected);
  const readable = pairs.filter((p) => p.unreadable === null);
  for (const p of pairs)
    if (p.unreadable) {
      io.err(`${p.map} ${p.unreadable}; its frames stay minified.`);
      left++;
    }
  if (found.noMap.length > 0)
    io.out(
      `Left out ${plural(found.noMap.length, "file")} without a source map.`,
    );
  const packed = bundles(readable, { project: slug, release, dist }, zipped);
  for (const name of packed.tooLarge) {
    io.err(`${name} is too large to upload; its frames stay minified.`);
    left++;
  }
  const ending = (): number => {
    if (left === 0) return 0;
    io.err(`${plural(left, "file")} left out; see above.`);
    return 1;
  };
  const maps = packed.bundles.reduce((n, b) => n + b.maps, 0);
  const bytes = packed.bundles.reduce((n, b) => n + b.zip.length, 0);
  const where = [slug ? `to ${slug}` : "", release ? `release ${release}` : ""]
    .filter(Boolean)
    .join(", ");

  if (dry) {
    if (pairs.length === 0) {
      io.out(`No .js, .mjs or .cjs file in ${dir} has a source map.`);
      return 0;
    }
    if (injected.length > 0) {
      io.out(`Would add debug IDs to ${plural(injected.length, "file")}:`);
      for (const p of injected) io.out(`  ${p.file}  ${p.map}  ${p.debugId}`);
    }
    if (carried.length > 0) {
      io.out(`Have a debug ID already, left as they are:`);
      for (const p of carried) io.out(`  ${p.file}  ${p.map}  ${p.debugId}`);
    }
    io.out(
      `Would upload ${plural(maps, "source map")} in ${plural(packed.bundles.length, "bundle")} (${sizeText(bytes)})${where ? ` ${where}` : ""}.`,
    );
    return ending();
  }

  if (pairs.length === 0)
    throw new CliError(`No .js, .mjs or .cjs file in ${dir} has a source map.`);
  io.out(
    `Added debug IDs to ${plural(injected.length, "file")}${carried.length > 0 ? `; ${carried.length} had one already` : ""}.`,
  );
  if (maps === 0) throw new CliError("No source map is left to upload.");
  io.out(
    `Uploading ${plural(maps, "source map")} in ${plural(packed.bundles.length, "bundle")} (${sizeText(bytes)}) ${where}.`,
  );
  for (const b of packed.bundles)
    await uploadBundle(client!, options!, b.zip, {
      projects: [slug!],
      version: release,
      dist,
    });
  io.out(`Stored ${plural(maps, "source map")}.`);
  return ending();
}
