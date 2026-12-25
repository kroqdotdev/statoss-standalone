import type { IncomingHttpHeaders } from "node:http";

/**
 * Where an SDK puts its DSN's public key: the X-Sentry-Auth header (server
 * SDKs), the sentry_key query parameter (browsers, which cannot set
 * headers without a preflight), or the envelope header's dsn (envelopes
 * sent through a tunnel). Keys are compared in lower case, as the DSNs
 * StatOSS hands out are.
 */

/** `Sentry sentry_key=<key>, sentry_version=7, ...` */
export function keyFromAuthHeader(value: string | undefined): string | null {
  if (!value) return null;
  const m = /(?:^|[\s,])sentry_key\s*=\s*([^,\s]+)/i.exec(value);
  return m ? m[1].toLowerCase() : null;
}

/** The key from the headers, then the query; null when neither has one. */
export function requestKey(
  headers: IncomingHttpHeaders,
  query: URLSearchParams,
): string | null {
  const header = headers["x-sentry-auth"];
  const fromHeader = keyFromAuthHeader(
    Array.isArray(header) ? header[0] : header,
  );
  if (fromHeader) return fromHeader;
  // Some older SDKs used the Authorization header with the same words.
  const authorization = headers.authorization;
  if (authorization && /^\s*sentry\s/i.test(authorization)) {
    const key = keyFromAuthHeader(authorization);
    if (key) return key;
  }
  const fromQuery = query.get("sentry_key")?.trim();
  return fromQuery ? fromQuery.toLowerCase() : null;
}

/**
 * The key on the log paths, which name no app: the
 * app's DSN key as `Authorization: Bearer <key>`, `X-Statoss-Key: <key>`,
 * or the password of HTTP Basic (`https://statoss:<key>@...`, as Heroku's
 * drains send it; the user name when the password is empty).
 */
export function logKey(headers: IncomingHttpHeaders): string | null {
  const own = headers["x-statoss-key"];
  const given = (Array.isArray(own) ? own[0] : own)?.trim();
  if (given) return given.toLowerCase();
  const authorization = headers.authorization?.trim() ?? "";
  const bearer = /^bearer\s+(\S+)$/i.exec(authorization);
  if (bearer) return bearer[1].toLowerCase();
  const basic = /^basic\s+([A-Za-z0-9+/=]+)$/i.exec(authorization);
  if (basic) {
    const text = Buffer.from(basic[1], "base64").toString("utf8");
    const colon = text.indexOf(":");
    const user = colon === -1 ? text : text.slice(0, colon);
    const password = colon === -1 ? "" : text.slice(colon + 1);
    const key = (password || user).trim();
    return key ? key.toLowerCase() : null;
  }
  return null;
}

/** The public key in a DSN, `https://<key>@<host>/<app>`. */
export function keyFromDsn(dsn: unknown): string | null {
  if (typeof dsn !== "string") return null;
  try {
    const username = new URL(dsn).username;
    return username ? decodeURIComponent(username).toLowerCase() : null;
  } catch {
    return null;
  }
}
