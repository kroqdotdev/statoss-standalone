import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { Db } from "@/db";
import { prober } from "@/db/schema";
import { env } from "@/lib/env";
import pkg from "../../../../package.json";

/**
 * What the Server screen says about the installation: its version, its
 * database, and which of the optional parts are set up. Only whether a
 * part is on and the variables that turn it on: never a value of one.
 */

/** A prober seen this recently counts as online. */
const ONLINE_MS = 5 * 60_000;

export interface ServerPart {
  name: string;
  on: boolean;
  /** What it does, or what is set up, in a few words. */
  detail: string;
  /** The environment variables that turn it on. */
  variables: string[];
}

export interface ServerStatus {
  version: string;
  databasePath: string;
  /** The database file with its write-ahead log, in bytes; null when unreadable. */
  databaseBytes: number | null;
  parts: ServerPart[];
}

function fileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

export function databaseSize(path: string): number | null {
  try {
    statSync(path);
  } catch {
    return null;
  }
  return fileBytes(path) + fileBytes(`${path}-wal`);
}

export function serverStatus(db: Db, now: number): ServerStatus {
  const probers = db
    .select({ lastSeenAt: prober.lastSeenAt })
    .from(prober)
    .all();
  const online = probers.filter(
    (p) => p.lastSeenAt !== null && now - p.lastSeenAt < ONLINE_MS,
  ).length;
  const providers = [
    env.google ? "Google" : null,
    env.github ? "GitHub" : null,
  ].filter((p): p is string => p !== null);
  const databasePath = resolve(env.dbPath);
  return {
    version: env.buildRelease ?? pkg.version,
    databasePath,
    databaseBytes: databaseSize(databasePath),
    parts: [
      {
        name: "Mail",
        on: env.smtp !== undefined,
        detail: env.smtp
          ? `Sent from ${env.mailFrom}.`
          : "No mail is sent. Invitations give a link to copy, and new accounts need no confirmation.",
        variables: [
          "SMTP_HOST",
          "SMTP_PORT",
          "SMTP_USER",
          "SMTP_PASS",
          "MAIL_FROM",
        ],
      },
      {
        name: "Errors and logs",
        on: env.clickhouseUrl !== undefined,
        detail: env.clickhouseUrl
          ? "Stored in ClickHouse."
          : "Off. Errors and logs need a ClickHouse database.",
        variables: ["CLICKHOUSE_URL", "CLICKHOUSE_USER", "CLICKHOUSE_PASSWORD"],
      },
      {
        name: "Probers",
        on: probers.length > 0,
        detail:
          probers.length === 0
            ? "None yet. Checks run from this server alone."
            : `${online} of ${probers.length} online.`,
        variables: ["PROBER_SECRET"],
      },
      {
        name: "Probers on Fly.io",
        on: env.flyApiToken !== undefined,
        detail: env.flyApiToken
          ? `Started in the Fly.io app ${env.flyProberApp}.`
          : "Off. Probers are started by hand.",
        variables: ["FLY_API_TOKEN", "FLY_ORG", "FLY_PROBER_APP"],
      },
      {
        name: "Turnstile",
        on: env.turnstile !== undefined,
        detail: env.turnstile
          ? "Sign-up, password reset and subscribe forms ask for a Cloudflare Turnstile check."
          : "Off. Forms take no bot check.",
        variables: ["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"],
      },
      {
        name: "Sign-in providers",
        on: providers.length > 0,
        detail:
          providers.length > 0
            ? `${providers.join(" and ")}, besides email and password.`
            : "Email and password only.",
        variables: [
          "GOOGLE_CLIENT_ID",
          "GOOGLE_CLIENT_SECRET",
          "GITHUB_CLIENT_ID",
          "GITHUB_CLIENT_SECRET",
        ],
      },
      {
        name: "Drafts",
        on: env.drafts !== undefined,
        detail: env.drafts
          ? "Incident updates and post-mortems can be drafted from the checks, through OpenRouter."
          : "Off. Incident updates and post-mortems are written by hand.",
        variables: ["OPENROUTER_API_KEY", "DRAFT_MODEL"],
      },
    ],
  };
}
