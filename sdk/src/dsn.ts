import { SDK_NAME, SDK_VERSION } from "./version.js";

export interface Dsn {
  protocol: "http" | "https";
  publicKey: string;
  host: string;
  port: string;
  /** Anything between the host and the app number, without slashes at the ends. */
  path: string;
  /** The app number (Sentry's project id). */
  projectId: string;
}

export type DsnResult =
  { dsn: Dsn; error?: undefined } | { dsn?: undefined; error: string };

const DSN_RE =
  /^(https?):\/\/([^:@/?#\s]+)(?::[^@/?#\s]*)?@(\[[0-9a-fA-F:.]+\]|[^:/?#@\s[\]]+)(?::(\d{1,5}))?(\/[^?#\s]*)?$/;

/** Parses a DSN; a bad one comes back as a reason, never as an exception. */
export function parseDsn(input: unknown): DsnResult {
  if (typeof input !== "string" || input.trim() === "") {
    return { error: "The DSN is empty." };
  }
  const text = input.trim();
  if (!/^https?:\/\//.test(text)) {
    return { error: "The DSN must start with https:// (or http://)." };
  }
  const m = DSN_RE.exec(text);
  if (!m) {
    return {
      error:
        "The DSN should look like https://<key>@ingest.example.com/<app number>.",
    };
  }
  const segments = (m[5] ?? "").split("/").filter(Boolean);
  const projectId = segments.pop();
  if (!projectId) {
    return { error: "The DSN has no app number after the host." };
  }
  if (!/^\d+$/.test(projectId)) {
    return {
      error: `The DSN's app number must be digits, not "${projectId}".`,
    };
  }
  return {
    dsn: {
      protocol: m[1] as "http" | "https",
      publicKey: m[2],
      host: m[3],
      port: m[4] ?? "",
      path: segments.join("/"),
      projectId,
    },
  };
}

function origin(dsn: Dsn): string {
  return `${dsn.protocol}://${dsn.host}${dsn.port ? `:${dsn.port}` : ""}`;
}

/** The DSN without any secret part, as Sentry writes it in envelope headers. */
export function dsnToString(dsn: Dsn): string {
  return `${dsn.protocol}://${dsn.publicKey}@${dsn.host}${dsn.port ? `:${dsn.port}` : ""}/${
    dsn.path ? `${dsn.path}/` : ""
  }${dsn.projectId}`;
}

export function envelopeEndpoint(dsn: Dsn): string {
  return `${origin(dsn)}${dsn.path ? `/${dsn.path}` : ""}/api/${dsn.projectId}/envelope/`;
}

/** The endpoint with the key in the query, so browsers send without a CORS preflight. */
export function envelopeUrlWithQueryAuth(dsn: Dsn): string {
  return `${envelopeEndpoint(dsn)}?sentry_version=7&sentry_key=${encodeURIComponent(
    dsn.publicKey,
  )}&sentry_client=${encodeURIComponent(`${SDK_NAME}/${SDK_VERSION}`)}`;
}

export function authHeader(dsn: Dsn): string {
  return `Sentry sentry_version=7, sentry_key=${dsn.publicKey}, sentry_client=${SDK_NAME}/${SDK_VERSION}`;
}
