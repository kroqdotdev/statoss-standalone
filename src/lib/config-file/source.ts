import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  isMap,
  isSeq,
  Lexer,
  LineCounter,
  parseDocument,
  type Document,
} from "yaml";

/**
 * Finding config.yaml and reading it as text: the environment variables it
 * names, and where in the file a problem is. Imported by settings.ts, so it
 * imports nothing of the app.
 */

/** A problem with a file, in words for the person who wrote it. */
export class ConfigError extends Error {}

/** The container's folder, where every release has kept its files. */
const CONTAINER_DIR = "/data";

function databaseDir(): string | null {
  const db = process.env.DB_PATH || "./data/statoss.db";
  return db === ":memory:" ? null : dirname(db);
}

/**
 * Where config.yaml is: CONFIG_PATH when it is set, whether or not the file
 * is there yet, else the first of ./config.yaml, one beside the database
 * and /data/config.yaml. Null when there is none.
 */
export function findConfigPath(): string | null {
  if (process.env.CONFIG_PATH) return process.env.CONFIG_PATH;
  const dir = databaseDir();
  const places = [
    "./config.yaml",
    ...(dir === null
      ? []
      : [join(dir, "config.yaml"), join(CONTAINER_DIR, "config.yaml")]),
  ];
  return places.find((p) => existsSync(p)) ?? null;
}

/** The folder of incident files: INCIDENTS_DIR, or `incidents` next to config.yaml. */
export function incidentsDir(configPath: string): string {
  return process.env.INCIDENTS_DIR || resolve(dirname(configPath), "incidents");
}

export type Env = Record<string, string | undefined>;

/** Where the comments are, as [from, to) offsets into the text. */
function commentRanges(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let at = 0;
  let last = "";
  for (const token of new Lexer().lex(text)) {
    // Marks the lexer adds, which are not in the text.
    const mark = token === "\x02" || token === "\x18" || token === "\x1f";
    if (!mark) {
      // After a scalar's mark a # is text: a line of a block, say.
      if (token.startsWith("#") && last !== "\x1f")
        out.push([at, at + token.length]);
      at += token.length;
    }
    last = token;
  }
  return out;
}

/** The line a character of the text is on, from 1. */
function lineOf(text: string, offset: number): number {
  return text.slice(0, offset).split("\n").length;
}

/**
 * Replaces `${NAME}` with the environment variable NAME, so secrets can stay
 * out of the file. One that is not set is an error, not an empty string.
 * Comments are left alone.
 */
export function expandEnv(
  text: string,
  env: Env = process.env,
  name = "config.yaml",
): string {
  const comments = commentRanges(text);
  return text.replace(
    /\$\{([A-Z_][A-Z0-9_]*)\}/g,
    (whole, variable: string, offset: number) => {
      if (comments.some(([from, to]) => offset >= from && offset < to))
        return whole;
      const value = env[variable];
      if (value === undefined)
        throw new ConfigError(
          `${name}:${lineOf(text, offset)}: \${${variable}} is used, but the environment variable ${variable} is not set`,
        );
      return value;
    },
  );
}

/** A YAML file that has been read, with the lines its values are on. */
export interface Source {
  name: string;
  value: unknown;
  /** "config.yaml:12: sites.0.monitors.1.port", for messages. */
  at(path: readonly PropertyKey[]): string;
}

/** The nearest thing in the file to a path, which may lead past what is written. */
function nodeOffset(
  doc: Document,
  path: readonly PropertyKey[],
): number | undefined {
  let node: unknown = doc.contents;
  let offset = rangeStart(node);
  for (const step of path) {
    if (isMap(node)) {
      const pair = node.items.find(
        (p) => String((p.key as { value?: unknown })?.value ?? p.key) === step,
      );
      if (!pair) break;
      offset = rangeStart(pair.key) ?? offset;
      node = pair.value;
    } else if (isSeq(node)) {
      node = node.items[Number(step)];
      if (node === undefined) break;
      offset = rangeStart(node) ?? offset;
    } else break;
  }
  return offset;
}

function rangeStart(node: unknown): number | undefined {
  return (node as { range?: [number, number, number] } | null)?.range?.[0];
}

/** Reads YAML text. A mistake in it is a ConfigError that names the line. */
export function readYaml(text: string, name: string, firstLine = 1): Source {
  const lines = new LineCounter();
  // Without the pretty errors, which quote the line: it may hold a secret.
  const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false });
  const line = (offset: number) => lines.linePos(offset).line + firstLine - 1;
  const [error] = doc.errors;
  if (error)
    throw new ConfigError(
      `${name}:${line(error.pos[0])}: ${error.message.split("\n")[0]}`,
    );
  return {
    name,
    value: doc.toJS() as unknown,
    at(path) {
      const offset = nodeOffset(doc, path);
      const where = offset === undefined ? name : `${name}:${line(offset)}`;
      return path.length === 0
        ? where
        : `${where}: ${path.map(String).join(".")}`;
    },
  };
}

/**
 * `settings:` of config.yaml with its variables filled in, and the settings
 * that stood at the top of the file before there was a block for them.
 */
export function settingsIn(text: string): Record<string, unknown> {
  const { value } = readYaml(expandEnv(text), "config.yaml");
  if (typeof value !== "object" || value === null) return {};
  const file = value as Record<string, unknown>;
  const block = file.settings;
  const out: Record<string, unknown> = {};
  for (const key of ["checkIntervalSeconds", "retentionDays"])
    if (file[key] !== undefined && file[key] !== null) out[key] = file[key];
  return typeof block === "object" && block !== null && !Array.isArray(block)
    ? { ...out, ...block }
    : out;
}
