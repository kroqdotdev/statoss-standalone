import { existsSync, readFileSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CliError } from "./errors.ts";

/** Looked for in the working directory, in this order. */
export const CONFIG_FILES = [
  "statoss.config.ts",
  "statoss.config.mjs",
  "statoss.config.js",
  "statoss.config.json",
];

export interface Config {
  file: string;
  /** The app's slug or id. */
  app?: string;
  /** The schema as code declares it: what @statoss/sdk's defineSchema returns, or a plain object. */
  schema?: Record<string, unknown>;
}

/** The config file: the one given, else the first of CONFIG_FILES; null when there is none. */
export function findConfig(cwd: string, given?: string): string | null {
  if (given !== undefined) {
    const file = resolve(cwd, given);
    if (!existsSync(file)) throw new CliError(`There is no ${given}.`);
    return file;
  }
  for (const name of CONFIG_FILES) {
    const file = resolve(cwd, name);
    if (existsSync(file)) return file;
  }
  return null;
}

const TYPESCRIPT = [".ts", ".mts", ".cts"];

let loads = 0;

function cannotStrip(name: string): CliError {
  return new CliError(
    `Node ${process.version} cannot read ${name}. Use Node 22.18 or later (not 23.0 to 23.5), or name it ${name.replace(/\.[mc]?ts$/, ".mjs")}.`,
  );
}

/**
 * Loads a config: JSON as it is, anything else with import(), TypeScript
 * through Node's own type stripping. The default export is the config;
 * without one, the named exports app and schema.
 */
export async function loadConfig(
  file: string,
  features: { typescript?: unknown } = process.features as {
    typescript?: unknown;
  },
): Promise<Config> {
  const name = basename(file);
  const ext = extname(file);
  let raw: unknown;
  if (ext === ".json") {
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      throw new CliError(`${name} is not JSON: ${(err as Error).message}`);
    }
  } else {
    if (TYPESCRIPT.includes(ext) && !features.typescript)
      throw cannotStrip(name);
    let mod: Record<string, unknown>;
    // Each load reads the file as it is now, not as an earlier import kept it.
    const url = `${pathToFileURL(file).href}?load=${++loads}`;
    try {
      mod = (await import(url)) as Record<string, unknown>;
    } catch (err) {
      const code = (err as { code?: string }).code;
      const message = err instanceof Error ? err.message : String(err);
      if (code === "ERR_UNKNOWN_FILE_EXTENSION") throw cannotStrip(name);
      if (code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX")
        throw new CliError(
          `${name} uses TypeScript that Node cannot strip, such as an enum. ${message}`,
        );
      throw new CliError(`Could not load ${name}: ${message}`);
    }
    raw = mod.default !== undefined ? mod.default : { ...mod };
  }
  return readConfig(raw, name, file);
}

function readConfig(raw: unknown, name: string, file: string): Config {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new CliError(
      `${name} must export an object: export default { app: "web", schema }.`,
    );
  const c = raw as Record<string, unknown>;
  const out: Config = { file };
  if (c.app !== undefined) {
    if (typeof c.app !== "string" || c.app.trim() === "")
      throw new CliError(`${name}: app must be the app's slug or id.`);
    out.app = c.app.trim();
  }
  if (c.schema !== undefined) {
    if (!c.schema || typeof c.schema !== "object" || Array.isArray(c.schema))
      throw new CliError(
        `${name}: schema must be an object of levels, categories, fields and rules.`,
      );
    out.schema = c.schema as Record<string, unknown>;
  }
  return out;
}
