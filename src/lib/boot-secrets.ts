import { randomBytes } from "node:crypto";

/**
 * The server's own secrets. Each can be set in the environment; one that is
 * not is made on the first start and kept in secrets.json next to the
 * database, readable by the server alone, so a new installation needs no
 * setup and keeps its secrets across restarts. Imported by the schema, so
 * it imports nothing of the app.
 */
const NAMES = ["BETTER_AUTH_SECRET", "SECRETS_KEY", "PROBER_SECRET"] as const;
export type BootSecret = (typeof NAMES)[number];

/*
 * The schema's constants are used by forms in the browser too, and a bundle
 * for the browser cannot name node:fs. Asked for when it is needed instead.
 */
const fs = () => process.getBuiltinModule("node:fs");
const path = () => process.getBuiltinModule("node:path");

const globals = globalThis as {
  __statossSecrets?: { path: string; values: Partial<Record<string, string>> };
};

export function secretsPath(): string {
  const db = process.env.DB_PATH || "./data/statoss.db";
  const { dirname, join } = path();
  return join(dirname(db === ":memory:" ? "./data/x" : db), "secrets.json");
}

function make(name: BootSecret): string {
  return name === "SECRETS_KEY"
    ? randomBytes(32).toString("base64")
    : randomBytes(32).toString("hex");
}

/**
 * Whether nothing may be written: `next build`, whose database is thrown
 * away, tests, and a read-only copy.
 */
function throwaway(): boolean {
  return (
    process.env.NEXT_PHASE === "phase-production-build" ||
    process.env.VITEST !== undefined ||
    process.env.DB_PATH === ":memory:"
  );
}

function read(file: string): Partial<Record<string, string>> {
  let text: string;
  try {
    text = fs().readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  // A damaged file stops the server: new secrets would lock everything
  // sealed with the old ones.
  return JSON.parse(text) as Partial<Record<string, string>>;
}

export function bootSecret(name: BootSecret): string {
  const given = process.env[name];
  if (given) return given;
  if (throwaway())
    return name === "SECRETS_KEY"
      ? Buffer.alloc(32, "statoss").toString("base64")
      : `not-a-secret-${name}`;
  const file = secretsPath();
  if (globals.__statossSecrets?.path !== file)
    globals.__statossSecrets = { path: file, values: read(file) };
  const { values } = globals.__statossSecrets;
  const held = values[name];
  if (held) return held;
  if (process.env.READ_ONLY === "1")
    throw new Error(
      `${name} is not set, and a read-only server does not make one`,
    );
  // Read again before writing: another worker may have made it meanwhile.
  Object.assign(values, read(file));
  if (values[name]) return values[name];
  const fresh = make(name);
  values[name] = fresh;
  fs().mkdirSync(path().dirname(file), { recursive: true });
  fs().writeFileSync(file, `${JSON.stringify(values, null, 2)}\n`, {
    mode: 0o600,
  });
  fs().chmodSync(file, 0o600);
  console.log(`[start] made ${name} and kept it in ${file}`);
  return fresh;
}

/**
 * Makes the secrets that are missing, at the start rather than at their
 * first use, so a copy of secrets.json taken early has them all.
 */
export function makeBootSecrets(): void {
  for (const name of NAMES) bootSecret(name);
}
