import type { Values } from "./args.ts";
import { findConfig, loadConfig, type Config } from "./config.ts";
import { CliError } from "./errors.ts";
import { baseUrl, Client, type Fetch } from "./http.ts";

/** What a command reaches of the world, so tests can stand in for each. */
export interface Io {
  env: Record<string, string | undefined>;
  cwd: string;
  /** A line to standard output. */
  out(line: string): void;
  /** A line to standard error. */
  err(line: string): void;
  /** Whether there is a terminal to ask a question on. */
  interactive: boolean;
  /** Asks on the terminal; the answer as typed. */
  ask(question: string): Promise<string>;
  fetch: Fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Whether standard output takes colours: a terminal, without NO_COLOR. */
  color?: boolean;
  /** Aborted on Ctrl-C, which ends a command that runs until then. */
  signal?: AbortSignal;
}

/** A client for the StatOSS the options and environment name, with the key. */
export function connect(
  values: Values,
  io: Io,
  kind: "write" | "any" = "write",
): Client {
  const key = (values.key ?? io.env.STATOSS_API_KEY ?? "").trim();
  if (!key)
    throw new CliError(
      `Set STATOSS_API_KEY to ${kind === "write" ? "a write API key" : "an API key"}, or pass --key.`,
    );
  const given = (values.url ?? io.env.STATOSS_URL ?? "").trim();
  if (!given)
    throw new CliError(
      "Set STATOSS_URL to your StatOSS server's address, such as https://status.example.com, or pass --url.",
    );
  const from = values.url !== undefined ? "--url" : "STATOSS_URL";
  const url = baseUrl(given, from);
  return new Client({ url, key, fetch: io.fetch, sleep: io.sleep });
}

/** The config file, loaded; null when there is none and none was named. */
export async function configOf(values: Values, io: Io): Promise<Config | null> {
  const file = findConfig(io.cwd, values.config);
  return file === null ? null : loadConfig(file);
}

/** The app the options or the config name, or null. */
export function appOf(values: Values, config: Config | null): string | null {
  const app = values.app?.trim() || config?.app || null;
  return app || null;
}

/** The app --app names, else the config's; the config is read only when needed. */
export async function appFor(
  values: Values,
  io: Io,
  required: boolean,
): Promise<{ app: string | null }> {
  const app = values.app?.trim()
    ? values.app.trim()
    : appOf(values, await configOf(values, io));
  if (!app && required)
    throw new CliError(
      'Name the app with --app, or in statoss.config.ts (app: "web").',
    );
  return { app };
}

/**
 * The organization in the Sentry-compatible API's paths: any name does,
 * as the key names the team.
 */
export const ORG = "statoss";

/**
 * The app's slug, which the Sentry-compatible API names apps by, from its
 * slug or id among the key's apps; so an app that is not there is known
 * before anything is changed or sent.
 */
export async function slugOf(client: Client, app: string): Promise<string> {
  const { apps } = await client.request<{
    apps: Array<{ id: string; slug: string }>;
  }>("GET", "/api/v1/apps", { idempotent: true });
  const found =
    apps.find((a) => a.id.toLowerCase() === app.toLowerCase()) ??
    apps.find((a) => a.slug === app);
  if (!found) throw new CliError(`No app ${app} for this key.`);
  return found.slug;
}
